"""Research history from OpenMausBot Quant durable jobs, steps and experiments."""
import time

from fastapi import HTTPException
from sqlalchemy import text

from database.connection import read_engine
from services.account_scope import require_owned_account
from services.trading_plans.cycle_evidence import classify_cycle, missing_shadow_receipts, with_decision_capital


JOB_FIELDS = """
    id, account_id, kind, state, error_code, created_at, finished_at,
    request ->> 'symbol' AS symbol, request ->> 'market_source' AS market_source,
    request ->> 'research_mode' AS research_mode, result ->> 'trigger' AS trigger,
    result ->> 'phase' AS phase, result ->> 'conclusion' AS conclusion,
    result ->> 'dispatcher' = 'openmausbot' AS native
"""


def failure_hint(code):
    if not code:
        return None
    if code in ('RESEARCH_TOKEN_BUDGET_EXCEEDED', 'RESEARCH_BUDGET_EXHAUSTED', 'QUANT_PROFESSIONAL_HTTP_413'):
        return 'Reduce the input scope or reuse a verified script. Keep the configured budget.'
    if code == 'RESEARCH_NO_PROGRESS':
        return 'Change the hypothesis or stop. Do not repeat the same experiment.'
    if code in ('PROFESSIONAL_RESEARCH_SOURCE_MISSING', 'PROFESSIONAL_NATIVE_EXECUTION_FAILED'):
        return 'Inspect the original CLI receipt and repair the source in its working directory before reuse.'
    if code == 'RESEARCH_CAPABILITY_INPUT_MISMATCH':
        return 'Select a capability matching the current market, factors and input signature.'
    if code in ('RESEARCH_MODEL_TIMEOUT', 'RESEARCH_MODEL_FAILED', 'QUANT_PROFESSIONAL_FAILED'):
        return 'Check the original model receipt before retrying. This is not a strategy rejection.'
    return None


def execution_outcome(row):
    """Expose the reconciler's result without re-pricing fills or assuming missing costs."""
    if not row:
        return None
    ledger = row['ledger'] or {}
    settlement = row['settlement'] or ledger.get('native_settlement') or {}
    complete = settlement.get('status') == 'COMPLETE'
    net = settlement.get('realized_net_pnl') if complete else None
    if complete and net is None:
        net = settlement.get('net_pnl_usd')
    return {k: row[k] for k in ('id','symbol','state','updated_at','strategy_version_id','source')} | {
        'fill_count': ledger.get('fill_count'), 'receipt_status': ledger.get('status'),
        'settlement': settlement.get('status'), 'fees': ledger.get('fees'),
        'slippage': ledger.get('slippage'), 'funding': settlement.get('funding_coverage') or ledger.get('funding_coverage'),
        'realized_net_pnl': net, 'unit': 'USD' if settlement.get('net_pnl_usd') is not None else ledger.get('currency')}


def later_candidate_pool(connection, owner, account, cycle, candidates):
    """Describe a later refresh separately. Credit only identical definitions and closed bars."""
    from services.entry_candidate_service import pool_diagnostics
    pool = connection.execute(text("""
        SELECT available_at, payload FROM adaptive_engine_events
        WHERE owner_id=:owner AND account_id=:account AND symbol=:symbol AND event_type='ENTRY_POOL_REFRESHED'
          AND payload->>'market_source'=:source AND available_at > :after
          AND available_at <= extract(epoch from now())
        ORDER BY available_at DESC, id DESC LIMIT 1
    """), {'owner':owner, 'account':account, 'symbol':cycle.symbol, 'source':cycle.source,
           'after':cycle.available_at}).mappings().first()
    if not pool or not pool.payload.get('candidates') or 'ready_ids' not in pool.payload:
        return None
    diagnostics = pool_diagnostics(pool.payload)
    def identity(candidate, factor):
        return (candidate['strategy_version_id'], candidate.get('definition_hash'),
                candidate.get('signal_closed_at'), factor.get('period'), factor.get('name'))
    missing = {identity(c, f) for c in candidates if c.get('definition_hash') and c.get('signal_closed_at')
               for f in c.get('missing', [])}
    recovered = {identity(c, f) for c in diagnostics['candidates'] for f in c['factors']
                 if f.get('available_at') and cycle.available_at < f['available_at'] <= pool.available_at}
    return {'available_at': pool.available_at, 'counts': diagnostics['candidate_counts'],
            'total': len(diagnostics['candidates']),
            'arrived': sorted({' · '.join(key[-2:]) for key in missing & recovered})}


def _lab_context(connection, owner, account):
    params = {'owner':owner, 'account':account}
    cycle = connection.execute(text("""
        SELECT id, symbol, available_at, payload->>'status' AS status, payload->>'reason' AS reason,
               payload->>'market_source' AS source, payload->>'pool_hash' AS pool_hash,
               payload->'candidate_counts' AS counts, payload->'candidates' AS candidates,
               payload->'agent_run_ids' AS agent_run_ids, payload->>'agent_error' AS agent_error,
               payload->>'journal_id' AS journal_id, payload->>'plan_id' AS plan_id, payload->>'capital_status' AS capital_status, event_type,
               payload->'memory_usage' AS memory_usage, payload->'memory_status' AS memory_status
        FROM adaptive_engine_events
        WHERE account_id=:account AND owner_id=:owner
          AND event_type IN ('SHADOW_CYCLE_COMPLETED','LIVE_CYCLE_COMPLETED','SHADOW_CYCLE_FINISHED')
        ORDER BY available_at DESC,id DESC LIMIT 1
    """),params).mappings().first()
    schedule = connection.execute(text("""
        SELECT enabled,next_run_at,values->>'status' AS status FROM adaptive_research_schedules
        WHERE account_id=:account AND owner_id=:owner
    """),params).mappings().first()
    observation = connection.execute(text("""
        SELECT r.symbol, r.available_at, r.payload->'review_windows'->'count' AS windows,
               r.payload->'reflection'->>'lesson' AS lesson, r.payload->'reflection'->>'proposed_research' AS question,
               j.id AS job_id, j.state AS job_state, j.result->'reflection_result'->>'next' AS next_step
        FROM adaptive_engine_events r
        LEFT JOIN adaptive_strategy_research_jobs j ON j.account_id=:account AND j.owner_id=:owner
            AND j.result->'reflection_input'->>'event_id'=r.id
        WHERE r.account_id=:account AND r.owner_id=:owner AND r.event_type='REFLECTION_COMPLETED'
          AND r.payload->'reflection'->>'lesson' IS NOT NULL
        ORDER BY r.available_at DESC,r.id DESC LIMIT 1
    """),params).mappings().first()
    execution = connection.execute(text("""
        SELECT j.id,j.strategy_version_id,j.state,j.updated_at,j.payload->'intent'->>'symbol' AS symbol,
               j.payload->>'exchange' AS source,j.payload->'native_closed_result' AS settlement,
               j.payload->'native_fill_ledger' AS ledger
        FROM adaptive_execution_journal j JOIN accounts a ON a.id=j.account_id AND a.user_id=:owner
        WHERE j.account_id=:account AND j.payload->>'parent_id' IS NULL
        ORDER BY j.updated_at DESC,j.id DESC LIMIT 1
    """),params).mappings().first()
    context = {'schedule': dict(schedule) if schedule else None, 'execution': execution_outcome(execution),
               'observation': dict(observation) if observation else None, 'cycle': None}
    context['missing_receipts'] = missing_shadow_receipts(connection, owner, account, int(time.time()))
    if cycle:
        summary = dict(cycle)
        candidates = summary.pop('candidates') or []
        if not candidates and summary['pool_hash']:
            from services.entry_candidate_service import with_wait_evidence
            enriched = with_wait_evidence(connection, owner, account, cycle.symbol, cycle.available_at,
                                          {**summary, 'market_source': summary['source']})
            candidates = enriched.get('candidates') or []
            if 'candidate_counts' in enriched:
                summary['counts'] = enriched['candidate_counts']
        missing = {(f.get('period'), f.get('name'), f.get('reason')) for candidate in candidates
                   for f in candidate.get('missing', [])}
        if summary['counts'] is None and candidates:
            from services.entry_candidate_service import pool_diagnostics
            rows = [row for row in candidates if row.get('strategy_version_id')]
            summary['counts'] = pool_diagnostics({'candidates':rows,'ready_ids':[
                row['strategy_version_id'] for row in rows if row.get('eligibility') and row.get('readiness')
            ]})['candidate_counts']
        summary['missing'] = sorted(' · '.join(str(v) for v in entry if v) for entry in missing)[:10]
        if missing and cycle.source:
            summary['refresh'] = later_candidate_pool(connection, owner, account, cycle, candidates)
        mode = 'LIVE' if summary.pop('event_type') == 'LIVE_CYCLE_COMPLETED' else 'SHADOW'
        evidence = with_decision_capital(connection, owner, account, cycle.symbol, cycle.available_at,
                                         {**summary, 'market_source': summary['source']}, mode)
        summary['assessment'] = classify_cycle(evidence)
        summary.pop('capital_status')
        if summary.get('journal_id'):
            summary['journal_state'] = connection.execute(text(
                'SELECT state FROM adaptive_execution_journal WHERE account_id=:account AND id=:journal'
            ),dict(account=account,journal=summary['journal_id'])).scalar_one_or_none()
        summary.pop('agent_error')
        context['cycle'] = summary
    return context


def list_research_jobs(owner_id, account_id, *, limit=30, offset=0, summary=False, overview=False,
                       state=None, mode=None, symbol=None, keyword=None, since=None, until=None, equity=False):
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner_id, connection=connection, market_type='US_EQUITY' if equity else None)
        context = _lab_context(connection,owner_id,account_id) if overview else None
        condition = 'owner_id=:owner AND account_id=:account'
        params = dict(owner=owner_id, account=account_id, limit=limit, offset=offset)
        if equity:
            condition += " AND request->>'market_type'='US_EQUITY'"
        scope = condition
        if state=='active':
            condition += " AND state IN ('REQUESTED','RUNNING','QUEUED')"
        elif state:
            condition += ' AND state=:state'
            params['state']=state
        if mode:
            condition += " AND (request->>'research_mode'=:mode OR kind=:mode)"
            params['mode']=mode
        if symbol:
            condition += " AND upper(request->>'symbol')=:symbol"
            params['symbol']=symbol.upper()
        if keyword:
            condition += " AND concat_ws(' ',id,kind,error_code,request->>'topic_key',request->>'symbol',result->>'conclusion') ILIKE :keyword"
            params['keyword']='%'+keyword+'%'
        if since:
            condition += ' AND created_at>=to_timestamp(:since)'
            params['since']=since
        if until:
            condition += ' AND created_at<to_timestamp(:until)'
            params['until']=until
        stats = connection.execute(text(f'''
            SELECT COUNT(*) FILTER (WHERE {condition}) AS total,
                   COUNT(*) FILTER (WHERE state='FAILED' AND {condition}) AS failed,
                   array_agg(DISTINCT COALESCE(request->>'research_mode',kind)) AS modes,
                   array_agg(DISTINCT error_code ORDER BY error_code)
                       FILTER (WHERE state='FAILED' AND error_code IS NOT NULL) AS errors
            FROM adaptive_strategy_research_jobs WHERE {scope}
        '''),params).mappings().one()
        extra = """ ,request->>'topic_key' AS topic, request->>'instrument_id' AS instrument_id,
            result->'qualified_count' AS qualified_count, result->'continuation_available' AS resumable,
            request->>'training_costs' AS training_costs, result->'report'->'out_of_sample' AS out_of_sample,
            result->'report'->'validation_independence' AS independence,
            result->'report'->'funding_status' AS funding_status,
            result->'reflection_input'->>'question' AS question""" if overview else ''
        rows = connection.execute(text(f'''
            SELECT {JOB_FIELDS} {extra}, request->>'topic_key' AS topic_key, result->'report'->>'state' AS report_state,
                   result->'report'->'qualified' AS holdout_qualified,
                   result->'report'->'train_gate'->>'state' AS training_state
            FROM adaptive_strategy_research_jobs WHERE {condition}
            ORDER BY created_at DESC, id DESC LIMIT :limit OFFSET :offset
        '''), params).mappings().all()
    items = [dict(row) for row in rows]
    has_more = offset+len(items)<stats.total
    for item in items:
        if hint := failure_hint(item.get('error_code')):
            item['next_action'] = hint
    if summary:
        for item in items:
            conclusion = item.get('conclusion') or ''
            item['conclusion'] = conclusion[:320]
            item['conclusion_truncated'] = len(conclusion) > 320
    return {**({'lab':context} if overview else {}), 'items': items, 'offset': offset, 'limit': limit, 'has_more': has_more,
            'total':stats.total, 'failed':stats.failed, 'modes':stats.modes or [], 'errors':stats.errors or [],
            'next_offset': offset + limit if has_more else None}


def research_efficiency(usage, completed, capabilities):
    charged = (usage or {}).get('budget_tokens_charged')
    known = charged is not None and (usage or {}).get('unconfirmed') is False
    return {'completed_experiments':completed,'executed_capabilities':capabilities,
        'accounted_tokens':charged,'usage_confirmed':known,
        'tokens_per_completed_experiment':round(charged/completed) if known and completed else None,
        'tokens_per_executed_capability':round(charged/capabilities) if known and capabilities else None}


def research_job_status(owner_id, account_id, job_id):
    """Bounded progress and evidence references for agent polling; full history remains available."""
    params = {'owner': owner_id, 'account': account_id, 'job': job_id}
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner_id, connection=connection, market_type=None)
        job = connection.execute(text(f"""
            SELECT {JOB_FIELDS}, result -> 'usage' AS usage,
                   result -> 'configuration_snapshot' -> 'effective_budget' -> 'token_budget' AS token_budget,
                   result -> 'dataset' ->> 'data_hash' AS dataset_hash,
                   result -> 'dataset' ->> 'dataset_id' AS quality_dataset_id,
                   result -> 'dataset' -> 'training_cutoff' AS quality_cutoff,
                   result -> 'python_workflow' -> 'quality_evidence' AS quality_reference,
                   result -> 'python_workflow' -> 'context' ->> 'sha256' AS quality_context_hash,
                   result -> 'python_workflow' -> 'pending' -> 'dispatch' ->> 'task_id' AS pending_task_id,
                   result -> 'continuation_available' AS continuation_available
            FROM adaptive_strategy_research_jobs
            WHERE id=:job AND owner_id=:owner AND account_id=:account
        """), params).mappings().one_or_none()
        if job is None:
            raise HTTPException(404, 'Research job not found')
        steps = connection.execute(text("""
            SELECT status, count(*) AS count FROM adaptive_research_steps
            WHERE job_id=:job AND account_id=:account GROUP BY status ORDER BY status
        """), params).mappings().all()
        recent = connection.execute(text("""
            SELECT seq, step_type, status, error_code, output_ref->>'task_id' AS task_id,
                   output_ref->>'experiment_id' AS experiment_id
            FROM adaptive_research_steps WHERE job_id=:job AND account_id=:account
            ORDER BY seq DESC LIMIT 3
        """), params).mappings().all()
        experiments = connection.execute(text("""
            SELECT id, state, error_code, parent_experiment_id, code_sha256, dataset_sha256,
                   artifact_manifest_json->'capability'->>'capability_id' AS capability_id,
                   artifact_manifest_json->'capability'->>'schema_version' AS capability_version
            FROM adaptive_research_experiments WHERE job_id=:job AND account_id=:account
            ORDER BY created_at DESC,id DESC LIMIT 9
        """), params).mappings().all()
        efficiency = connection.execute(text("""
            SELECT count(*) FILTER (WHERE state='COMPLETED') AS completed_experiments,
                   count(DISTINCT artifact_manifest_json->'capability'->>'capability_id')
                       FILTER (WHERE state='COMPLETED') AS executed_capabilities
            FROM adaptive_research_experiments WHERE job_id=:job AND account_id=:account
        """), params).mappings().one()
    item = dict(job)
    item['research_efficiency'] = research_efficiency(item.get('usage'), efficiency['completed_experiments'], efficiency['executed_capabilities'])
    from services.research_capabilities import research_quality_evidence
    quality = research_quality_evidence({
        'dataset': {'dataset_id': item.pop('quality_dataset_id'), 'training_cutoff': item.pop('quality_cutoff'),
                    'data_hash': item['dataset_hash']},
        'python_workflow': {'quality_evidence': item.pop('quality_reference'),
                            'context': {'sha256': item.pop('quality_context_hash')}}})
    item['quality_linked'] = quality is not None
    if quality:
        item['quality_coverage'] = {key: quality[key] for key in ('reference_hash', 'scope', 'planned_cells',
            'computed_cells', 'provenance_status', 'observation_status', 'independent_oos')}
        planned, computed = quality['planned_cells'], quality['computed_cells']
        item['quality_coverage']['status'] = ('UNAVAILABLE' if planned is None or computed is None else
            'INSUFFICIENT_OBSERVATIONS' if computed == 0 else 'PARTIAL' if computed < planned else 'COMPUTED')
    if hint := failure_hint(item['error_code']):
        item['next_action'] = hint
    if item['error_code'] == 'QUANT_PROFESSIONAL_NEEDS_APPROVAL' and item['pending_task_id']:
        item['approval_blocker'] = {'task_id': item['pending_task_id'], 'state': 'APPROVAL_REQUIRED_AT_LAST_CHECK',
            'next_action': 'Inspect the original professional task and resolve its actual approval card if appropriate. '
                           'Use the existing research_resume on the original job only when eligible; do not submit a duplicate.'}
    conclusion = item.get('conclusion') or ''
    item['conclusion'] = conclusion[:320]
    return {**item, 'view': 'status', 'conclusion_truncated': len(conclusion)>320,
            'step_counts': [dict(row) for row in steps], 'recent_steps': [dict(row) for row in recent],
            'experiments': [dict(row) for row in experiments[:8]], 'more_experiments': len(experiments)>8,
            'detail': 'Use view=full once when original evidence is required; status is not acceptance proof.'}


def reflection_evidence(connection, job):
    """Link later evaluations when reading the original question. Preserve the original training receipt."""
    from services.quant_memory import independent_research_report
    saved = job['result'] or {}
    question = saved.get('reflection_input')
    if not question:
        return None
    result = {**(saved.get('reflection_result') or {}), 'question': question['question'],
              'counter_evidence': question.get('counter_evidence'), 'event_id': question['event_id'],
              'training_cutoff': question['training_cutoff'], 'source_hash': question['evidence_hash'],
              'experiment_key': question['experiment_key'], 'evidence': []}
    holdout = result.get('holdout') or {}
    if holdout.get('holdout_id'):
        attempt = connection.execute(text("""
            SELECT id AS job_id, state, COALESCE(error_code,result->'report'->>'holdout_unavailable') AS reason
            FROM adaptive_strategy_research_jobs WHERE owner_id=:owner AND account_id=:account
                AND result->'holdout'->>'holdout_id'=:id ORDER BY created_at DESC LIMIT 1
        """), {'owner': job['owner_id'], 'account': job['account_id'], 'id': holdout['holdout_id']}).mappings().first()
        if attempt:
            result['holdout'] = {**holdout, **attempt}
    versions = [c['strategy_version_id'] for c in saved.get('candidates') or [] if c.get('strategy_version_id')]
    if not versions:
        return result
    rows = connection.execute(text("""
        SELECT v.id,v.strategy_version_id,v.state,v.report,v.dataset_hash,v.cost_model_hash,
               later.id AS job_id,later.finished_at
        FROM adaptive_strategy_validation_runs v
        JOIN adaptive_strategy_versions s ON s.owner_id=v.owner_id AND s.id=v.strategy_version_id
             AND s.definition_hash=v.strategy_hash
        JOIN adaptive_strategy_research_jobs later ON later.owner_id=v.owner_id AND later.account_id=:account
             AND later.id=v.report->>'research_job_id' AND later.state='COMPLETED'
        JOIN adaptive_strategy_validation_runs original ON original.owner_id=v.owner_id
             AND original.strategy_version_id=v.strategy_version_id AND original.strategy_hash=v.strategy_hash
             AND original.report->>'research_job_id'=:job AND original.created_at<v.created_at
             AND original.cost_model_hash=v.cost_model_hash AND original.dataset_hash<>v.dataset_hash
        WHERE v.owner_id=:owner AND v.strategy_version_id=ANY(:versions)
          AND later.id<>:job AND later.finished_at<=timezone('UTC',now())
        ORDER BY v.created_at DESC,v.id
    """), {'account': job['account_id'], 'owner': job['owner_id'], 'job': job['id'], 'versions':versions}).mappings()
    for row in rows:
        report = row.report or {}
        window = (report.get('windows') or {}).get('oos')
        if not (independent_research_report(report) and isinstance(window,list) and len(window)==2
                and all(type(v) is int for v in window) and question['training_cutoff'] <= window[0] < window[1]
                and row.state in ('SUPPORTED','REJECTED')):
            continue
        result['evidence'].append({'job_id': row.job_id, 'evaluation_id': row.id, 'window': window,
                                   'strategy_version_id':row.strategy_version_id, 'state':row.state,
                                   'dataset_hash':row.dataset_hash,'cost_model_hash':row.cost_model_hash})
    if result['evidence']:
        result.update(independent_validation=True, next='REVIEW_COUNTER_EVIDENCE' if
                      any(item['state']=='REJECTED' for item in result['evidence']) else 'REVIEW_SUPPORTED_EVIDENCE')
    return result


def research_job_detail(owner_id, account_id, job_id):
    parameters = {'owner': owner_id, 'account': account_id, 'job': job_id}
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner_id, connection=connection, market_type=None)
        job = connection.execute(text(f'''
            SELECT {JOB_FIELDS}, owner_id, request, result, result -> 'candidates' AS candidates,
                   COALESCE(result -> 'report' -> 'segments' -> 'oos' -> 'metrics',
                            result -> 'report' -> 'segments' -> 'rolling_replay' -> 'metrics') AS metrics,
                   result -> 'report' -> 'train_gate' -> 'reasons' AS gate_reasons,
                   result -> 'report' -> 'windows' AS evaluation_windows,
                   result -> 'report' -> 'out_of_sample' AS out_of_sample,
                   result -> 'report' -> 'validation_independence' AS validation_independence,
                   result -> 'report' ->> 'replay_hash' AS replay_hash,
                   result -> 'report' ->> 'funding_status' AS funding_status,
                   result -> 'bot_origin' AS bot_origin, result -> 'professional_receipt' AS professional_receipt,
                   result -> 'usage' AS usage, result -> 'configuration_snapshot' -> 'effective_budget' -> 'token_budget' AS token_budget,
                   result -> 'dataset' ->> 'data_hash' AS dataset_hash,
                   result ->> 'initialization_id' AS initialization_id, result ->> 'campaign_id' AS campaign_id,
                   result -> 'review_research' AS review_research, result ->> 'revision_parent_job_id' AS revision_parent_job_id,
                   result -> 'classic_backtest' AS classic_backtest
            FROM adaptive_strategy_research_jobs
            WHERE id = :job AND owner_id = :owner AND account_id = :account
        '''), parameters).mappings().one_or_none()
        if job is None:
            raise HTTPException(404, 'Research job not found')
        followup = reflection_evidence(connection, job)
        refs = [r['evaluation_id'] for r in job['candidates'] or [] if r.get('evaluation_id') and not r.get('report')]
        prior = dict(connection.execute(text("""
            SELECT id, report FROM adaptive_strategy_validation_runs
            WHERE owner_id=:owner AND id=ANY(:refs)
        """), {'owner': owner_id, 'refs': refs}).all()) if refs else {}
        resume = None
        if (job['native'] and job['research_mode'] == 'AI_PYTHON' and job['state'] == 'FAILED'
                and job['request'].get('market_type','CRYPTO') == 'CRYPTO'):
            from services.research_python_workflow import resume_status

            resume = resume_status(connection, job)
        steps = connection.execute(text('''
            SELECT id, seq, step_type, status, agent_run_id, error_code, started_at, finished_at,
                   output_ref ->> 'task_id' AS task_id, output_ref ->> 'experiment_id' AS experiment_id,
                   output_ref ->> 'selected_model' AS selected_model, output_ref ->> 'charged_tokens' AS charged_tokens
            FROM adaptive_research_steps WHERE job_id = :job AND account_id = :account
            ORDER BY seq
        '''), parameters).mappings().all()
        experiments = connection.execute(text('''
            SELECT id, strategy_version_id, state, error_code, code_sha256, parent_experiment_id,
                   dataset_sha256, wall_seconds, created_at, finished_at,
                   artifact_manifest_json -> 'capability' ->> 'capability_id' AS capability_id,
                   artifact_manifest_json -> 'capability' ->> 'schema_version' AS capability_version
            FROM adaptive_research_experiments WHERE job_id = :job AND account_id = :account
            ORDER BY created_at, id
        '''), parameters).mappings().all()
    from services.research_math import summary
    candidates = job['candidates']
    records = ([{key: row.get(key) for key in ('strategy_version_id', 'evaluation_id', 'status', 'state')}
                for row in candidates if isinstance(row, dict)] if isinstance(candidates, list) else [])
    item = {key: value for key, value in job.items() if key not in {'owner_id', 'request', 'result'}}
    saved = job['result'] or {}
    report = saved.get('report') or {}
    executed = {row['experiment_id']:row for row in (saved.get('experiments') or []) if isinstance(row,dict) and row.get('experiment_id')}
    for record, candidate in zip(records, (row for row in (candidates or []) if isinstance(row, dict))):
        record['math_evidence'] = summary(candidate.get('report') or prior.get(candidate.get('evaluation_id')) or {})
    item['next_action'] = failure_hint(item.get('error_code'))
    item['math_evidence'] = summary(report)
    item['training_comparisons'] = [
        {'combination_id': row.get('combination_id'), 'kind': row.get('kind'),
         'state': row.get('state'), 'gate_state': (row.get('gate') or {}).get('state'),
         'error_code': row.get('error_code'),
         'math_evidence': summary({'math_evidence': row['math_evidence'],
             'dataset_hash': row.get('dataset_hash'), 'strategy_hash': row.get('definition_hash'),
             'market_source': job['market_source'], 'symbol': job['symbol']})
             if row.get('math_evidence') else None}
        for row in (saved.get('combination_matrix') or []) if isinstance(row, dict)
    ]
    equity = report.get('experiment') or {}
    if equity.get('experiment_id'):
        executed[equity['experiment_id']] = equity
    projected = []
    for row in experiments:
        evidence = executed.get(row['id'],{})
        receipt = evidence.get('source_execution') or {}
        plan = receipt.get('execution_plan') or {}
        selection = plan.get('selection') or {}
        projected.append({**dict(row),
            'execution_level':evidence.get('execution_level'),
            'source_mode':evidence.get('source_mode'),
            'source_experiment_id':evidence.get('source_experiment_id'),
            'source_execution':{'engine':plan.get('engine'),'difficulty':plan.get('difficulty'),
                'selected_model':receipt.get('selected_model'),'actual_model':receipt.get('actual_model'),
                'effort':selection.get('variant') or selection.get('effort'),
                'charged_tokens':receipt.get('charged_tokens'),'usage_accounting':receipt.get('usage_accounting')} if receipt else None})
    completed = [row for row in experiments if row['state']=='COMPLETED']
    item['research_efficiency'] = research_efficiency(item.get('usage'), len(completed), len({row['capability_id'] for row in completed if row['capability_id']}))
    from services.research_training_statistics import observed_comparisons
    return {**item, 'reflection': followup, 'research_quality': observed_comparisons(saved.get('combination_matrix') or []), 'resume': resume, 'candidates': records, 'steps': [dict(row) for row in steps],
            'experiments': projected}
