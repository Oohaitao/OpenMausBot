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
from services.research_capabilities import (
    CAPABILITY_SCHEMAS, build_capability_record, lifecycle_state,
)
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



def capability_signature(request, snapshot, dataset, market_type):
    """Stable method inputs; the time window is a parameter, not old evidence."""
    req = request if isinstance(request, dict) else request.model_dump()
    keys = ('instrument_id','topic_key','names','reference_instrument_id','benchmark_instrument_id',
            'crypto_reference_symbol','crypto_reference_source','research_goal','fee_rate','slippage','roster_id') if market_type == 'US_EQUITY' else (
            'symbol','market_source','topic_key','matching_timeframe','factor_combinations','factor_selection',
            'factors','research_goal','training_costs','fee_rate','slippage','funding_rate','initial_equity','execution_exchange')
    values = {key:req.get(key) for key in keys}
    if market_type == 'US_EQUITY':
        values['names'] = sorted(values['names'] or [])
        values['resources'] = {key:snapshot.get(key) for key in ('risk','initial_equity','baseline','benchmark_baseline')}
    else:
        values['factor_combinations'] = sorted(
            [{'period':row['period'],'factors':sorted(row['factors'])} for row in (values['factor_combinations'] or [])],
            key=lambda row:row['period'])
        values['factors'] = sorted(values['factors'] or [])
        values['resources'] = {key:snapshot.get(key) for key in ('trader_risk_constraints','factor_definitions','market_execution_timeframe')}
    return digest({'market':market_type,'schema':dataset['schema_version'],'parameters':values})


def research_capability(request, snapshot, dataset, market_type, plan, *,
                        reused_experiment_id=None, repair_experiment_id=None):
    return build_capability_record(
        request, snapshot, dataset, market_type, plan,
        capability_signature(request, snapshot, dataset, market_type),
        reused_experiment_id=reused_experiment_id,
        repair_experiment_id=repair_experiment_id,
    )


CONFIRMED_SOURCE_DEFECTS = frozenset({'PYTHON_CODE_INVALID','PYTHON_CODE_POLICY_REJECTED','PYTHON_INVALID_RESULT'})


def planning_scripts(scripts):
    # The full plan and governance history stay with the stored capability.
    return [{**{key: value for key, value in row.items() if key not in ('capability', 'governance')},
             'capability': {key: value for key, value in (row.get('capability') or {}).items()
                            if key in ('capability_id', 'input_signature', 'name', 'purpose', 'applicability')}}
            for row in scripts if not row.get('unresolved_source_failure')]


def prior_job_lesson(connection, job, request, market_type, source):
    """Use the last comparable job available at the cutoff, never a future result."""
    from services.strategy_research_history import failure_hint
    row = connection.execute(text("""
        SELECT id, error_code FROM adaptive_strategy_research_jobs
        WHERE owner_id=:owner AND account_id=:account AND id<>:job AND kind='RESEARCH'
          AND state IN ('COMPLETED','FAILED') AND CAST(finished_at AS timestamptz)<=to_timestamp(:cutoff)
          AND COALESCE(request->>'market_type','CRYPTO')=:market
          AND COALESCE(request->>'topic_key',request->>'family')=:topic
          AND COALESCE(request->>'instrument_id', request->>'symbol')=:instrument
          AND request->>'market_source'=:source
        ORDER BY finished_at DESC, id DESC LIMIT 1
    """), {'owner':job['owner_id'], 'account':job['account_id'], 'job':job['id'], 'market':market_type,
           'cutoff':request.end, 'topic':request.topic_key, 'instrument':getattr(request,'instrument_id',None) or request.symbol,
           'source':source}).mappings().first()
    if row and (hint := failure_hint(row['error_code'])):
        return {'job_id':row['id'], 'error':row['error_code'], 'next_action':hint}
    return None


def source_failure_evidence(connection, job, request, market_type):
    # Completed receipts in the same account and research scope, available before the new input cutoff.
    equity = market_type == 'US_EQUITY'
    scope = ("j.request->>'instrument_id'=:instrument" if equity else
             "j.request->>'symbol'=:symbol AND j.request->>'market_source'=:source")
    params = {'owner':job['owner_id'],'account':job['account_id'],'job':job['id'],
              'market':market_type,'topic':request.topic_key,'cutoff':request.end}
    if equity:
        params['instrument'] = request.instrument_id
    else:
        params.update(symbol=request.symbol,source=request.market_source)
    rows = connection.execute(text(f"""
        SELECT e.id,e.parent_experiment_id,e.code_sha256,e.dataset_sha256,e.error_code,
               e.artifact_manifest_json->'diagnostic'->>'reason' AS diagnostic,
               e.artifact_manifest_json->'capability'->>'input_signature' AS input_signature,
               EXTRACT(EPOCH FROM CAST(e.finished_at AS timestamptz))::bigint AS finished_epoch
        FROM adaptive_research_experiments e JOIN adaptive_strategy_research_jobs j
          ON j.id=e.job_id AND j.account_id=e.account_id
        LEFT JOIN system_configs gov
          ON gov.key='adaptive.capability.governance.' || CAST(:owner AS text) || '.' || CAST(:account AS text) || '.' || e.id
        WHERE j.owner_id=:owner AND j.account_id=:account AND j.id<>:job
          AND j.state IN ('COMPLETED','FAILED') AND e.state='FAILED'
          AND e.error_code IN ('PYTHON_CODE_INVALID','PYTHON_CODE_POLICY_REJECTED','PYTHON_INVALID_RESULT')
          AND COALESCE(j.request->>'market_type','CRYPTO')=:market
          AND COALESCE(j.request->>'topic_key',j.request->>'family')=:topic AND {scope}
          AND CAST(j.finished_at AS timestamptz)<=to_timestamp(:cutoff)
          AND CAST(e.finished_at AS timestamptz)<=to_timestamp(:cutoff)
          AND NOT EXISTS (SELECT 1 FROM system_configs c
            WHERE c.key='adaptive.python.history.deleted.' || CAST(:owner AS text) || '.' || CAST(:account AS text) || '.' || e.id)
        ORDER BY e.finished_at DESC,e.id DESC
    """),params).mappings()
    return [{**row,'diagnostic':(row['diagnostic'] or '')[:500]} for row in rows]


def selected_capability(request, snapshot, dataset, index, market_type, *, autonomous=False):
    identifier = getattr(request,'capability_experiment_id',None)
    if not identifier and not autonomous:
        return None
    signature = capability_signature(request,snapshot,dataset,market_type)

    def compatible(row):
        capability = row.get('capability') or {}
        if row.get('unresolved_source_failure') or (row.get('governance') or {}).get('state') == 'DEPRECATED' or row.get('lifecycle_state') == 'DEPRECATED':
            return False
        return (capability.get('schema_version') in CAPABILITY_SCHEMAS
                and capability.get('market_type') == market_type
                and capability.get('input_signature') == signature
                and isinstance(capability.get('plan'), dict))

    if identifier:
        row = next((row for row in index if row['experiment_id']==identifier),None)
        if not row or not compatible(row):
            raise ValueError('RESEARCH_CAPABILITY_INPUT_MISMATCH')
        return {**row,'selection_mode':'EXPLICIT_VERSION'}
    # An autonomous repeat is deterministic only when one supported method is
    # applicable. Multiple methods or missing evidence still require judgment.
    matches = [row for row in index if row.get('source_status')=='SUPPORTED'
               and row.get('platform_replayed') and compatible(row)]
    if len(matches)==1:
        return {**matches[0],'selection_mode':'AUTONOMOUS_EXACT_MATCH'}
    return None


def reusable_scripts(connection, job, request, *, market_type='CRYPTO', store=None, input_signature=None, failures=()):
    """List causally available, verified source revisions; never reuse old results."""
    equity = market_type == 'US_EQUITY'
    dataset = ("j.result -> 'report' -> 'experiment' -> 'dataset'" if equity
               else "j.result -> 'dataset'")
    # Equity replay and Python evidence have different hashes. Use the original
    # experiment manifest, not the final strategy-replay dataset.
    scope = """
          AND j.request ->> 'market_type'='US_EQUITY'
          AND j.request ->> 'instrument_id'=:instrument
          AND j.request ->> 'topic_key'=:topic
          AND CAST(j.request -> 'names' AS jsonb) @> CAST(:names AS jsonb)
          AND CAST(:names AS jsonb) @> CAST(j.request -> 'names' AS jsonb)
          AND COALESCE(j.request ->> 'reference_instrument_id','')=:reference
          AND COALESCE(j.request ->> 'benchmark_instrument_id','')=:benchmark
          AND COALESCE(j.request ->> 'crypto_reference_symbol','')=:crypto_symbol
          AND COALESCE(j.request ->> 'crypto_reference_source','')=:crypto_source
    """ if equity else """
          AND COALESCE(j.request ->> 'market_type','CRYPTO')='CRYPTO'
          AND j.request ->> 'symbol'=:symbol AND j.request ->> 'market_source'=:source
          AND COALESCE(j.request ->> 'topic_key', j.request ->> 'family')=:topic
    """
    params = {'job':job['id'],'owner':job['owner_id'],'account':job['account_id'],
              'topic':request.topic_key,'cutoff':request.end}
    if equity:
        params.update(instrument=request.instrument_id,names=json.dumps(request.names),
            reference=request.reference_instrument_id or '',benchmark=request.benchmark_instrument_id or '',
            crypto_symbol=request.crypto_reference_symbol or '',crypto_source=request.crypto_reference_source or '')
    else:
        params.update(symbol=request.symbol,source=request.market_source)
    selected = getattr(request,'capability_experiment_id',None)
    params['selected'] = selected
    replayed = """j.result->'report'->>'state'='REPLAYED'
        AND j.result->'report'->'experiment'->>'experiment_id'=e.id""" if equity else """
        CAST(j.result->'combination_matrix' AS jsonb) @>
          jsonb_build_array(jsonb_build_object('experiment_id',e.id,'state','COMPLETED'))"""
    rows = connection.execute(text(f"""
        SELECT e.id,e.code_sha256,e.job_id,e.finished_at, e.parent_experiment_id,
            EXTRACT(EPOCH FROM CAST(e.finished_at AS timestamptz))::bigint AS finished_epoch,
            e.artifact_manifest_json, e.result_summary_json, j.request AS prior_request,
            (j.state='COMPLETED' AND ({replayed})) AS platform_replayed,
            gov.value AS governance_json
        FROM adaptive_research_experiments e JOIN adaptive_strategy_research_jobs j
          ON j.id=e.job_id AND j.account_id=e.account_id
        LEFT JOIN system_configs gov
          ON gov.key='adaptive.capability.governance.' || CAST(:owner AS text) || '.' || CAST(:account AS text) || '.' || e.id
        WHERE e.account_id=:account AND j.owner_id=:owner AND j.state IN ('COMPLETED','FAILED')
          AND j.id<>:job AND e.state='COMPLETED'
          AND (CAST(:selected AS text) IS NULL OR e.id=CAST(:selected AS text))
          {scope}
          AND CAST(j.finished_at AS timestamptz)<=to_timestamp(:cutoff)
          AND CAST(e.finished_at AS timestamptz)<=to_timestamp(:cutoff)
          AND CAST({dataset} ->> 'training_cutoff' AS bigint)<=:cutoff
          AND e.dataset_sha256={dataset} ->> 'data_hash'
          AND {dataset} ->> 'oos_included'='false'
          AND e.result_summary_json -> 'platform_evidence' ->> 'oos_included'='false'
          AND e.result_summary_json -> 'platform_evidence' ->> 'dataset_hash'=e.dataset_sha256
          AND e.result_summary_json -> 'platform_evidence' ->> 'code_hash'=e.code_sha256
          AND e.result_summary_json -> 'platform_evidence' ->> 'training_cutoff'={dataset} ->> 'training_cutoff'
          AND NOT EXISTS (SELECT 1 FROM system_configs c
            WHERE c.key='adaptive.python.history.deleted.' || CAST(:owner AS text) || '.' || CAST(:account AS text) || '.' || e.id)
        ORDER BY e.finished_at DESC
    """), params).mappings()
    def order(row):
        capability = (row['artifact_manifest_json'] or {}).get('capability') or {}
        exact = input_signature is not None and capability.get('input_signature')==input_signature
        proven = bool(row.get('platform_replayed')) and row['result_summary_json'].get('status')=='SUPPORTED'
        return (exact,proven,row['finished_at'],row['id'])
    ordered = sorted(rows,key=order,reverse=True)
    if store is None:
        from services.research_artifacts import ArtifactStore
        store = ArtifactStore()
    from types import SimpleNamespace
    from services.research_python_policy import check_code
    verified, seen = [], set()
    for row in ordered:
        check_budget()
        capability = (row['artifact_manifest_json'] or {}).get('capability') or {}
        version_key = (row['code_sha256'],capability.get('input_signature'),
                       digest(capability.get('plan')) if capability else None)
        if version_key in seen:
            continue
        try:
            code = load_verified_source(SimpleNamespace(**dict(row)),store)
            check_code(code)
        except (OSError, ValueError):
            continue
        seen.add(version_key)
        prior = row['prior_request']
        failure = next((f for f in failures if f['code_sha256']==row['code_sha256']
            and f['finished_epoch'] > row.get('finished_epoch', 0)
            and (not f.get('input_signature') or f['input_signature']==capability.get('input_signature'))),None)
        raw_gov = row.get('governance_json')
        gov = json.loads(raw_gov) if isinstance(raw_gov, str) and raw_gov else (raw_gov if isinstance(raw_gov, dict) else None)
        if (gov or {}).get('state') == 'DEPRECATED' and selected != row['id']:
            continue
        lstate = lifecycle_state(
            'COMPLETED',
            platform_replayed=bool(row.get('platform_replayed')),
            train_gate_passed=bool(row.get('platform_replayed')) and row['result_summary_json'].get('status') == 'SUPPORTED',
            has_unresolved_failure=bool(failure),
            governance=gov,
        )
        # Expose provenance and applicability, not old performance as a fresh result.
        verified.append({'experiment_id':row['id'],'code_hash':row['code_sha256'],
            'source_job_id':row['job_id'],'research_goal':prior.get('research_goal'),
            'factor_scope':prior.get('names') if equity else prior.get('factor_combinations'),
            'matching_timeframe':'1m' if equity else prior.get('matching_timeframe'),
            'experiment_kind':row['result_summary_json'].get('experiment_kind'),
            'source_status':row['result_summary_json'].get('status'),
            'platform_replayed':bool(row.get('platform_replayed')),
            'parent_experiment_id':row.get('parent_experiment_id'),
            'lifecycle_state': lstate,
            **({'governance': gov} if gov else {}),
            **({'unresolved_source_failure':failure} if failure else {}),
            **({'capability':row['artifact_manifest_json']['capability']} if (row['artifact_manifest_json'] or {}).get('capability') else {})})
        if len(verified) == 8:
            break
    return verified


def verified_script(connection, store, job, identifier, index):
    original = next((r for r in index if r['experiment_id'] == identifier), None)
    if not original or original.get('unresolved_source_failure'):
        raise ValueError('PYTHON_REUSE_EXPERIMENT_NOT_FOUND')
    row = connection.execute(text("""
        SELECT e.id,e.code_sha256,e.artifact_manifest_json FROM adaptive_research_experiments e
        JOIN adaptive_strategy_research_jobs j ON j.id=e.job_id AND j.account_id=e.account_id
        WHERE e.id=:id AND e.job_id=:origin AND e.account_id=:account AND j.owner_id=:owner
            AND e.state='COMPLETED' AND e.code_sha256=:code
            AND NOT EXISTS (SELECT 1 FROM system_configs c
                WHERE c.key='adaptive.python.history.deleted.' || CAST(:owner AS text) || '.' || CAST(:account AS text) || '.' || e.id)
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
    ordered = {k:sorted(v) for k,v in points.items()}
    screening = screen_features(ordered, bars, request.end,
        TIMEFRAMES[request.matching_timeframe], redundancy_threshold=snapshot['research_resources']['factor_redundancy_threshold'])
    from services.research_factor_stability import factor_stability_grid, frozen_observation_audit
    screening['observation_audit'] = frozen_observation_audit(dataset,inputs)
    screening['stability_grid'] = factor_stability_grid(ordered,bars,request.start,request.end,TIMEFRAMES[request.matching_timeframe])
    memory = recall_research_memory(job['owner_id'], job['account_id'],request.symbol,request.market_source,
        as_of=request.end,training_cutoff=request.end,exclude_job_id=job['id'],topic=request.topic_key,
        factors=sorted(snapshot['factor_definitions']))
    memory['short_term'] = {'research_job_id':job['id'],'dataset_id':dataset['dataset_id'],
                            'data_hash':dataset['data_hash'],'source':'WORKFLOW_JOURNAL'}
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
    failures = source_failure_evidence(connection,job,request,'CRYPTO')
    scripts = reusable_scripts(connection,job,request,store=store,
        input_signature=capability_signature(request,snapshot,dataset,'CRYPTO'),failures=failures)
    chosen = selected_capability(request,snapshot,dataset,scripts,'CRYPTO',
        autonomous=saved.get('trigger')=='AUTONOMOUS_PLAN' and not feedback)
    scripts = planning_scripts(scripts)
    lesson = prior_job_lesson(connection, job, request, 'CRYPTO', request.market_source)
    context = {**({'prior_job_lesson': lesson} if lesson else {}), 'dataset':{k: dataset[k] for k in ('dataset_id','data_hash','start','end','training_cutoff','oos_included',
                    'factor_snapshot_hash','funding_coverage','evidence_kind','bars_period','period_rows')},
               'factor_catalog':snapshot['factor_definitions'], 'screening':screening, 'memory':memory,
               'reusable_scripts':scripts, 'prior_source_failures':failures[:8], 'script_selection_contract':6, 'compact_source_contract':4, **({'selected_capability':chosen} if chosen else {}), 'review_source_training':baseline,
               'request': request.model_dump(), 'account_risk':snapshot['trader_risk_constraints'],
               'resources':snapshot['effective_budget'], 'current_research_job_id':job['id'],
               'origin': {k:saved[k] for k in ('campaign_id','campaign_topic','initialization_exploration','trigger',
                       'review_feedback','review_revision_of','bot_origin','reflection_input') if k in saved}}
    from services.research_market_context import build_research_market_context,model_market_context
    from services.strategy_backtester import aggregate
    from services.strategy_schema import MatchSettings
    execution=snapshot.get('market_execution_timeframe')
    if execution is None:
        # Old accepted jobs did not yet freeze this original account setting.
        settings=connection.execute(text('SELECT values FROM adaptive_account_settings WHERE account_id=:account'),
                                    {'account':job['account_id']}).scalar_one_or_none()
        if settings is None:
            raise ValueError('ACCOUNT_EXECUTION_CONFIGURATION_REQUIRED')
        execution=MatchSettings.model_validate(settings).execution_timeframe
    periods=list(dict.fromkeys(request.factor_periods))
    analysis=max(periods,key=lambda period:TIMEFRAMES[period])
    selected={(combo.period,name) for combo in request.factor_combinations for name in combo.factors}
    rows={period:[row for row in factors['rows'] if (row['period'],row['factor_name']) in selected and row['period']==period]
          for period in ('4h','1h')}
    macro=connection.execute(text("""
        SELECT id,summary,facts,evidence_hash,available_at,window_end FROM macro_digest_versions
        WHERE owner_id=:owner AND available_at<=:cutoff AND window_end<=:cutoff
        ORDER BY available_at DESC,window_end DESC,id DESC LIMIT 1
    """),{'owner':job['owner_id'],'cutoff':request.end}).mappings().one_or_none()
    market=build_research_market_context(context={'dataset':{**dataset,'bars':aggregate(bars,execution)},
        'macro_latest':dict(macro) if macro else {'status':'EMPTY'},
        'research_conclusions':[baseline] if baseline else []},
        as_of=request.end,symbol=request.symbol,venue=request.market_source,
        matching_timeframe=request.matching_timeframe,factor_combinations=periods,
        factor_snapshot_hash=dataset['factor_snapshot_hash'],factor_rows=rows,
        analysis_timeframe=analysis,execution_timeframe=execution)
    context['market_context']=model_market_context(market)
    context['market_context_audit']={'context_hash':market['context_hash'],'provenance':market['provenance'],
                                    'data_cutoff':request.end,'factor_snapshot_hash':dataset['factor_snapshot_hash']}
    reference = store.write(dataset['dataset_id'],'continuation.json',context)
    from services.research_capabilities import research_quality_reference
    quality = research_quality_reference(dataset,screening,reference)
    return reference, baseline, quality


def load_context(store, dataset, reference):
    raw = store.read(dataset['dataset_id'], 'continuation.json')
    if sha(raw) != reference['sha256'] or len(raw) != reference['bytes']:
        raise ValueError('RESEARCH_CONTINUATION_INPUT_HASH_MISMATCH')
    return json.loads(raw)
