"""Frozen model context and causal, reusable Python source references."""
import json
import math

from sqlalchemy import text

from services.evidence_hash import digest
from services.quant_memory import recall_research_memory
from services.research_artifacts import sha
from services.research_budget import check_budget
from services.research_experiment_source import load_verified_source
from services.research_frozen_replay import replay_candidate
from services.research_request import TIMEFRAMES


def correlation(a, b):
    if len(a) < 3:
        return None
    ma, mb = sum(a) / len(a), sum(b) / len(b)
    va, vb = sum((v - ma) ** 2 for v in a), sum((v - mb) ** 2 for v in b)
    return sum((x - ma) * (y - mb) for x, y in zip(a, b)) / math.sqrt(va * vb) if va and vb else None


def screen_features(features, bars, cutoff, horizon, *, redundancy_threshold):
    prices = {int(b['timestamp']) + 60: float(b['close']) for b in bars}
    rows, samples = [], {}
    for key, points in features.items():
        # Non-overlapping labels avoid treating overlapping forward returns as
        # independent observations for the significance calculation.
        pairs = [(at, value, prices[at + horizon] / prices[at] - 1) for at, value in points
            if at + horizon <= cutoff and at in prices and at + horizon in prices]
        independent, last = [], -float('inf')
        for point in pairs:
            if point[0] >= last + horizon:
                independent.append(point)
                last = point[0]
        pairs = independent
        ic = correlation([p[1] for p in pairs], [p[2] for p in pairs])
        rows.append({'factor': key[0], 'period': key[1], 'ic': ic, 'sample_count': len(pairs),
            'labels_matured_through': cutoff, 'status': 'AVAILABLE' if any(at <= cutoff for at, _ in points) else 'UNAVAILABLE',
            'ic_status': 'COMPUTED' if ic is not None else 'INSUFFICIENT_VARIATION_OR_LABELS'})
        samples[key] = {p[0]: p[1] for p in pairs}
    valid = [r for r in rows if r['ic'] is not None and r['sample_count'] > 3]
    for row in valid:
        # Fisher transformation: approximate, explicitly not a profitability claim.
        z = abs(math.atanh(max(-.999999, min(.999999, row['ic']))))*math.sqrt(row['sample_count']-3)
        row['p_value'] = math.erfc(z/math.sqrt(2))
    previous = 0.
    for rank, row in enumerate(sorted(valid, key=lambda r:r['p_value'])):
        previous = max(previous, min(1., row['p_value']*(len(valid)-rank)))
        row['holm_adjusted_p_value'] = previous
        row['significant_after_correction'] = previous < .05
    selected, redundancy = [], []
    for row in sorted(rows, key=lambda r: -(abs(r['ic']) if r['ic'] is not None else -1)):
        key = (row['factor'], row['period'])
        duplicate = None
        for prior in selected:
            shared = sorted(set(samples[key]) & set(samples[prior]))
            corr = correlation([samples[key][t] for t in shared], [samples[prior][t] for t in shared])
            if corr is not None and abs(corr) >= redundancy_threshold:
                duplicate = {'factor': key[0], 'period': key[1], 'correlated_with': list(prior), 'correlation': corr}
                break
        if duplicate:
            redundancy.append(duplicate)
        elif row['status'] == 'AVAILABLE':
            selected.append(key)
    redundant = {(r['factor'],r['period']) for r in redundancy}
    for row in rows:
        row['evidence_tier'] = ('INSUFFICIENT_SAMPLE' if row['status'] != 'AVAILABLE' else
            'REDUNDANT' if (row['factor'],row['period']) in redundant else
            'STATISTICALLY_SUPPORTED' if row.get('significant_after_correction') else 'EXPLORATORY')
    return {'statistics': rows, 'selected': [list(key) for key in selected], 'redundancy': redundancy,
        'multiple_testing': {'method':'HOLM_FISHER_APPROXIMATION', 'hypotheses':len(valid),
            'non_overlapping_labels':True, 'scope':'TRAIN_FACTOR_IC_ONLY', 'profitability_significance':False},
        'training_cutoff': cutoff, 'horizon_seconds': horizon, 'statistic': 'PEARSON_IC',
        'publication_policy': 'RESEARCH_ONLY_NOT_HISTORICAL_MATCH_INPUT'}



def reusable_scripts(connection, job, request):
    rows = connection.execute(text("""
        SELECT DISTINCT ON (e.code_sha256) e.id,e.code_sha256,e.job_id,e.finished_at
        FROM adaptive_research_experiments e JOIN adaptive_strategy_research_jobs j
          ON j.id=e.job_id AND j.account_id=e.account_id
        WHERE e.account_id=:account AND j.owner_id=:owner AND j.state IN ('COMPLETED','FAILED')
          AND j.id<>:job AND j.request ->> 'symbol'=:symbol AND j.request ->> 'market_source'=:source
          AND COALESCE(j.request ->> 'topic_key', j.request ->> 'family')=:topic
          AND e.state='COMPLETED'
          AND CAST(j.finished_at AS timestamptz)<=to_timestamp(:cutoff)
          AND CAST(e.finished_at AS timestamptz)<=to_timestamp(:cutoff)
          AND CAST(j.result -> 'dataset' ->> 'training_cutoff' AS bigint)<=:cutoff
          AND e.dataset_sha256=j.result -> 'dataset' ->> 'data_hash'
          AND j.result -> 'dataset' ->> 'oos_included'='false'
          AND e.result_summary_json -> 'platform_evidence' ->> 'oos_included'='false'
          AND e.result_summary_json -> 'platform_evidence' ->> 'dataset_hash'=e.dataset_sha256
          AND e.result_summary_json -> 'platform_evidence' ->> 'code_hash'=e.code_sha256
          AND e.result_summary_json -> 'platform_evidence' ->> 'training_cutoff'=j.result -> 'dataset' ->> 'training_cutoff'
        ORDER BY e.code_sha256,e.finished_at DESC
    """), {'job': job['id'], 'owner': job['owner_id'], 'account': job['account_id'],
           'symbol': request.symbol, 'source': request.market_source, 'topic': request.topic_key,
           'cutoff': request.end}).mappings()
    ordered = sorted(rows, key=lambda row: (row['finished_at'],row['id']), reverse=True)
    return [{'experiment_id': r['id'], 'code_hash': r['code_sha256'], 'source_job_id': r['job_id']} for r in ordered[:8]]


def verified_script(connection, store, job, identifier, index):
    original = next((r for r in index if r['experiment_id'] == identifier), None)
    if not original:
        raise ValueError('PYTHON_REUSE_EXPERIMENT_NOT_FOUND')
    row = connection.execute(text("""
        SELECT e.id,e.code_sha256,e.artifact_manifest_json FROM adaptive_research_experiments e
        JOIN adaptive_strategy_research_jobs j ON j.id=e.job_id AND j.account_id=e.account_id
        WHERE e.id=:id AND e.job_id=:origin AND e.account_id=:account AND j.owner_id=:owner
            AND e.state='COMPLETED' AND e.code_sha256=:code
    """), {'id':identifier,'origin':original['source_job_id'],'account':job['account_id'],
           'owner':job['owner_id'],'code':original['code_hash']}).one_or_none()
    if not row:
        raise ValueError('PYTHON_REUSE_EXPERIMENT_NOT_FOUND')
    return load_verified_source(row, store)


def build_context(connection, store, job, request, snapshot, dataset, inputs):
    bars, _, factors = inputs
    keys = {(name, combo.period) for combo in request.factor_combinations for name in combo.factors}
    points = {key: [] for key in sorted(keys)}
    for index, row in enumerate(factors['rows']):
        if index % 1000 == 0:
            check_budget()
        key = row['factor_name'], row['period']
        width = TIMEFRAMES[key[1]]
        if (key in points and row['value'] is not None and request.start <= row['available_at'] < request.end
                and row['timestamp'] + width <= row['available_at'] < row['timestamp'] + 2 * width):
            points[key].append((row['available_at'],row['value']))
    screening = screen_features({k:sorted(v) for k,v in points.items()}, bars, request.end,
        TIMEFRAMES[request.matching_timeframe], redundancy_threshold=snapshot['research_resources']['factor_redundancy_threshold'])
    memory = recall_research_memory(job['owner_id'], job['account_id'],request.symbol,request.market_source,
        as_of=request.end,training_cutoff=request.end,exclude_job_id=job['id'],topic=request.topic_key,
        factors=sorted(snapshot['factor_definitions']))
    saved = job['result']
    feedback = saved.get('review_feedback')
    baseline = None
    if feedback:
        if digest(feedback) != saved['review_feedback_hash']:
            raise ValueError('REVIEW_FEEDBACK_HASH_MISMATCH')
        try:
            report = replay_candidate(request, snapshot, dataset, {'definition':feedback['source_definition'],
                'definition_hash':feedback['source_definition_hash']}, inputs=inputs)
            baseline = {'state':report['state'], 'train_gate':report['train_gate'], 'dataset_hash':report['dataset_hash']}
        except ValueError as error:
            if str(error) in {'RESEARCH_CANCELLED','RESEARCH_LEASE_LOST','RESEARCH_RUNTIME_BUDGET_EXCEEDED'}:
                raise
            baseline = {'error_code':str(error)}
    context = {'dataset':{k: dataset[k] for k in ('dataset_id','data_hash','start','end','training_cutoff','oos_included',
                    'factor_snapshot_hash','funding_coverage','evidence_kind','bars_period','period_rows')},
               'factor_catalog':snapshot['factor_definitions'], 'screening':screening, 'memory':memory,
               'reusable_scripts':reusable_scripts(connection,job,request), 'review_source_training':baseline,
               'request': request.model_dump(), 'account_risk':snapshot['trader_risk_constraints'],
               'resources':snapshot['effective_budget'], 'current_research_job_id':job['id'],
               'origin': {k:saved[k] for k in ('campaign_id','campaign_topic','initialization_exploration','trigger',
                       'review_feedback','review_revision_of','bot_origin') if k in saved}}
    return store.write(dataset['dataset_id'],'continuation.json',context), baseline


def load_context(store, dataset, reference):
    raw = store.read(dataset['dataset_id'], 'continuation.json')
    if sha(raw) != reference['sha256'] or len(raw) != reference['bytes']:
        raise ValueError('RESEARCH_CONTINUATION_INPUT_HASH_MISMATCH')
    return json.loads(raw)
