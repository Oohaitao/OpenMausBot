"""Professional research capability extraction, composition, quality evaluation and governance."""
import json
import re
from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy import text

from database.connection import read_engine, strategy_write_engine
from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json, digest
from services.research_workflow_contract import CapabilitySpec


CAPABILITY_SCHEMAS = frozenset({'research_capability_v1', 'research_capability_v2'})
GOVERNANCE_PREFIX = 'adaptive.capability.governance.'
GOVERNANCE_ACTIONS = frozenset({'deprecate', 'mark_needs_revision', 'merge', 'restore'})
SENSITIVE_RE = re.compile(
    r'(api[_-]?key|secret[_-]?key|private[_-]?key|bearer\s+[a-z0-9._-]+|sk-[a-z0-9]{16,})',
    re.IGNORECASE,
)


def _utc():
    return datetime.now(timezone.utc).isoformat()


def _clean_text(value, limit=500):
    text_value = str(value or '').strip()
    if SENSITIVE_RE.search(text_value):
        raise ValueError('CAPABILITY_SENSITIVE_CONTENT_FORBIDDEN')
    return text_value[:limit]


def validate_composition_steps(steps):
    """Validate step IDs, dependencies and acyclicity; return topologically ordered step dicts."""
    if not isinstance(steps, list) or not steps:
        raise ValueError('CAPABILITY_STEPS_REQUIRED')
    by_id = {}
    ordered_input = []
    for raw in steps:
        item = raw.model_dump() if hasattr(raw, 'model_dump') else dict(raw)
        sid = _clean_text(item.get('step_id'), 60)
        if not sid or sid in by_id:
            raise ValueError('CAPABILITY_STEP_ID_INVALID')
        normalized = {
            'step_id': sid,
            'kind': str(item.get('kind') or 'custom_method'),
            'name': _clean_text(item.get('name'), 120),
            'depends_on': [_clean_text(dep, 60) for dep in (item.get('depends_on') or [])],
            'capability_ref': _clean_text(item['capability_ref'], 120) if item.get('capability_ref') else None,
            'inputs': [_clean_text(v, 80) for v in (item.get('inputs') or [])],
            'outputs': [_clean_text(v, 80) for v in (item.get('outputs') or [])],
        }
        by_id[sid] = normalized
        ordered_input.append(normalized)
    for step in ordered_input:
        for dep in step['depends_on']:
            if dep == step['step_id'] or dep not in by_id:
                raise ValueError('CAPABILITY_STEP_DEPENDENCY_INVALID')
    visiting, visited, topo = set(), set(), []

    def dfs(sid):
        if sid in visited:
            return
        if sid in visiting:
            raise ValueError('CAPABILITY_STEP_CYCLE_DETECTED')
        visiting.add(sid)
        for dep in by_id[sid]['depends_on']:
            dfs(dep)
        visiting.remove(sid)
        visited.add(sid)
        topo.append(by_id[sid])

    for step in ordered_input:
        dfs(step['step_id'])
    return topo


def _default_steps(market_type, *, reused_experiment_id=None, repair_experiment_id=None):
    exp_ref = reused_experiment_id or repair_experiment_id
    return [
        {
            'step_id': 'prepare_frozen_dataset',
            'kind': 'data_prepare',
            'name': f'{market_type} 历史冻结数据准备',
            'depends_on': [],
            'capability_ref': None,
            'inputs': ['start', 'end', 'symbol_or_instrument', 'factor_scope'],
            'outputs': ['dataset_id', 'data_hash', 'factor_snapshot_hash'],
        },
        {
            'step_id': 'screen_causal_features',
            'kind': 'feature_screen',
            'name': '因果因子显著性与冗余筛选',
            'depends_on': ['prepare_frozen_dataset'],
            'capability_ref': None,
            'inputs': ['dataset_id', 'factor_catalog', 'training_cutoff'],
            'outputs': ['screening_statistics', 'selected_factors'],
        },
        {
            'step_id': 'execute_python_experiment',
            'kind': 'python_experiment',
            'name': '隔离 Python 研究实验执行',
            'depends_on': ['screen_causal_features'],
            'capability_ref': exp_ref,
            'inputs': ['dataset_id', 'research_plan', 'source_revision'],
            'outputs': ['experiment_id', 'code_hash', 'python_result'],
        },
        {
            'step_id': 'platform_canonical_replay',
            'kind': 'platform_replay',
            'name': '平台统一费用与滑点独立回放',
            'depends_on': ['execute_python_experiment'],
            'capability_ref': None,
            'inputs': ['dataset_id', 'candidate_dsl', 'cost_model'],
            'outputs': ['replay_hash', 'train_gate', 'strategy_version_id'],
        },
    ]


def capability_identity(market_type, input_signature, method_name):
    normalized = re.sub(r'[^a-z0-9\u4e00-\u9fff]+', '-', str(method_name or '').casefold()).strip('-') or 'research'
    return 'cap_' + digest({'market_type': market_type, 'input_signature': input_signature, 'method': normalized})[:16]


def build_capability_record(request, snapshot, dataset, market_type, plan, input_signature, *,
                            reused_experiment_id=None, repair_experiment_id=None):
    """Build research_capability_v2 record, preserving v1 keys for full backward compatibility."""
    req = request if isinstance(request, dict) else request.model_dump()
    plan_dict = plan.model_dump() if hasattr(plan, 'model_dump') else (dict(plan) if isinstance(plan, dict) else {})
    raw_spec = plan_dict.get('capability_spec')
    spec = CapabilitySpec.model_validate(raw_spec).model_dump() if isinstance(raw_spec, dict) else None

    topic = req.get('topic_key') or req.get('family') or 'RESEARCH'
    target = req.get('instrument_id') or req.get('symbol') or market_type
    name = _clean_text((spec or {}).get('name') or f'{market_type}_{topic}_research_method', 120)
    purpose = _clean_text(
        (spec or {}).get('purpose')
        or plan_dict.get('thesis')
        or req.get('research_goal')
        or f'Parameterized offline {topic} research workflow',
        500,
    )
    applicability = [
        _clean_text(item, 160)
        for item in ((spec or {}).get('applicability') or [f'market={market_type}', f'topic={topic}', f'target={target}'])
        if str(item).strip()
    ]
    parameterized_inputs = list(dict.fromkeys(
        [_clean_text(v, 80) for v in ((spec or {}).get('parameterized_inputs') or []) if str(v).strip()]
        + (['start', 'end', 'instrument_id', 'names', 'fee_rate', 'slippage']
           if market_type == 'US_EQUITY'
           else ['start', 'end', 'symbol', 'market_source', 'matching_timeframe', 'factor_combinations'])
    ))
    steps = validate_composition_steps(
        spec['steps'] if spec and spec.get('steps')
        else _default_steps(market_type, reused_experiment_id=reused_experiment_id, repair_experiment_id=repair_experiment_id)
    )
    if reused_experiment_id and not any(s.get('capability_ref') for s in steps):
        for s in steps:
            if s['kind'] == 'python_experiment':
                s['capability_ref'] = reused_experiment_id
                break
    output_contract = _clean_text(
        (spec or {}).get('output_contract')
        or 'PythonResult(experiment_kind,status,observations,limitations) + canonical platform replay train_gate',
        500,
    )
    verification_method = _clean_text(
        (spec or {}).get('verification_method')
        or 'Recompute Python experiment on frozen window and evaluate candidate DSL via canonical platform replay; independent OOS required for maturity',
        500,
    )
    limitations = [
        _clean_text(v, 240)
        for v in ((spec or {}).get('limitations') or [
            'Training-window replay only; does not establish independent out-of-sample profitability.',
            'Account-private offline research capability; no live order authority.',
        ])
        if str(v).strip()
    ]
    cap_id = capability_identity(market_type, input_signature, name)
    return {
        'schema_version': 'research_capability_v2',
        'capability_id': cap_id,
        'market_type': market_type,
        'input_signature': input_signature,
        'name': name,
        'purpose': purpose,
        'applicability': applicability,
        'parameterized_inputs': parameterized_inputs,
        'steps': steps,
        'composition_mode': 'COMPOSITE' if len(steps) >= 2 and any(s['depends_on'] for s in steps) else 'SINGLE_STEP',
        'output_contract': output_contract,
        'verification_method': verification_method,
        'limitations': limitations,
        'author_declared_spec': bool(spec),
        'composed_from_experiment_ids': sorted({s['capability_ref'] for s in steps if s.get('capability_ref')}),
        'plan': plan_dict,
    }


def research_quality_reference(dataset, screening, context_ref):
    """Compact reference to completed descriptive diagnostics, not a method result."""
    audit = screening.get('observation_audit') or {}
    grid = screening.get('stability_grid') or {}
    if (audit.get('schema_version') != 'frozen_observation_audit_v1'
            or grid.get('schema_version') != 'factor_stability_grid_v1'
            or audit.get('dataset_hash') != dataset.get('data_hash')
            or audit.get('training_cutoff') != dataset.get('training_cutoff')
            or any(not item.get('evidence_hash') or item['evidence_hash'] != digest({k:v for k,v in item.items() if k!='evidence_hash'}) for item in (audit,grid))):
        return None
    family = grid.get('nominal_multiple_comparison') or {}
    ref = {'schema_version':'research_quality_reference_v1','dataset_hash':dataset['data_hash'],
           'dataset_id':dataset['dataset_id'],'training_cutoff':dataset['training_cutoff'],
           'context_hash':context_ref['sha256'],'observation_audit_hash':audit['evidence_hash'],
           'stability_grid_hash':grid['evidence_hash'],'observation_status':audit['status'],
           'provenance_status':audit['provenance_status'],'planned_cells':family.get('planned_cells'),
           'computed_cells':family.get('computed_cells'),'scope':'DESCRIPTIVE_TRAIN_ONLY',
           'independent_oos':False,'strategy_profitability_corrected':False,
           'limitations':['Historical reconstruction is not contemporaneous observation.',
                          'Conditional grid correction does not establish time-series inference or strategy validity.']}
    return {**ref,'reference_hash':digest(ref)}


def research_quality_evidence(result):
    """Read a reference recorded in the existing hash-bound workflow checkpoint."""
    dataset = result.get('dataset') or {}
    workflow = result.get('python_workflow') or {}
    ref = workflow.get('quality_evidence')
    if not isinstance(ref,dict) or ref.get('schema_version')!='research_quality_reference_v1':
        return None
    if (not ref.get('reference_hash') or ref['reference_hash']!=digest({k:v for k,v in ref.items() if k!='reference_hash'})
            or not ref.get('context_hash') or ref['context_hash']!=(workflow.get('context') or {}).get('sha256')
            or any(ref.get(key)!=dataset.get(key) or ref.get(key) is None for key in ('dataset_id','training_cutoff'))
            or not ref.get('dataset_hash') or ref['dataset_hash']!=dataset.get('data_hash')
            or ref.get('scope')!='DESCRIPTIVE_TRAIN_ONLY' or ref.get('independent_oos') is not False
            or ref.get('strategy_profitability_corrected') is not False):
        return None
    return ref


def step_receipts_for_job(job_result, *, market_type='CRYPTO'):
    """Derive actual per-step receipts from persisted job outputs; never fabricate missing steps."""
    result = job_result or {}
    receipts = []
    dataset = result.get('python_dataset') or result.get('dataset') or {}
    if dataset.get('data_hash'):
        receipts.append({
            'step_id': 'prepare_frozen_dataset',
            'kind': 'data_prepare',
            'status': 'COMPLETED',
            'evidence_ref': dataset.get('dataset_id') or dataset.get('data_hash'),
            'artifact_hash': dataset.get('data_hash'),
        })
    quality = research_quality_evidence(result) if market_type == 'CRYPTO' else None
    if quality:
        receipts.append({'step_id':'screen_causal_features','kind':'feature_screen',
                         'status':'COMPLETED','evidence_ref':quality['dataset_id'],
                         'artifact_hash':quality['context_hash'],'quality_evidence':quality})
    experiments = ([result.get('report', {}).get('experiment')] if market_type == 'US_EQUITY'
                   else result.get('experiments', []))
    experiments = [e for e in experiments if isinstance(e, dict) and e.get('experiment_id')]
    for exp in experiments:
        receipts.append({
            'step_id': 'execute_python_experiment',
            'kind': 'python_experiment',
            'status': exp.get('state') or 'UNKNOWN',
            'evidence_ref': exp.get('experiment_id'),
            'version_ref': exp.get('source_experiment_id') or exp.get('previous_failed_experiment_id'),
            'artifact_hash': exp.get('code_hash'),
            'source_mode': exp.get('source_mode'),
            'execution_level': exp.get('execution_level'),
            **({'error_code': exp['error_code']} if exp.get('error_code') else {}),
        })
    if market_type == 'US_EQUITY':
        report = result.get('report') or {}
        if report.get('state'):
            receipts.append({
                'step_id': 'platform_canonical_replay',
                'kind': 'platform_replay',
                'status': 'COMPLETED' if report.get('state') == 'REPLAYED' else report.get('state'),
                'evidence_ref': report.get('evaluation_id') or report.get('strategy_version_id'),
                'artifact_hash': report.get('replay_hash') or report.get('dataset_hash'),
                'train_gate': (report.get('train_gate') or {}).get('state'),
            })
    else:
        matrix = result.get('combination_matrix') or []
        if matrix:
            completed = [r for r in matrix if r.get('state') == 'COMPLETED']
            passed = [r for r in completed if (r.get('gate') or {}).get('state') == 'PASSED']
            receipts.append({
                'step_id': 'platform_canonical_replay',
                'kind': 'platform_replay',
                'status': 'COMPLETED' if completed else 'FAILED',
                'evidence_ref': f'combinations:{len(matrix)}/passed:{len(passed)}',
                'artifact_hash': completed[-1].get('replay_hash') if completed else None,
            })
    return receipts


def _governance_key(owner_id, account_id, experiment_id):
    return f'{GOVERNANCE_PREFIX}{owner_id}.{account_id}.{experiment_id}'


def load_governance_map(connection, owner_id, account_id):
    prefix = f'{GOVERNANCE_PREFIX}{owner_id}.{account_id}.'
    rows = connection.execute(
        text('SELECT key, value FROM system_configs WHERE key LIKE :prefix'),
        {'prefix': prefix + '%'},
    ).all()
    out = {}
    for key, raw in rows:
        exp_id = key[len(prefix):]
        try:
            out[exp_id] = json.loads(raw)
        except (TypeError, ValueError):
            continue
    return out


def lifecycle_state(experiment_state, *, platform_replayed=False, train_gate_passed=False,
                    independent_oos_verified=False, has_unresolved_failure=False, governance=None):
    gov_state = (governance or {}).get('state')
    if gov_state == 'DEPRECATED':
        return 'DEPRECATED'
    if gov_state == 'NEEDS_REVISION':
        return 'NEEDS_REVISION'
    if experiment_state in ('QUEUED', 'REQUESTED', 'RUNNING'):
        return 'CANDIDATE'
    if experiment_state != 'COMPLETED' or has_unresolved_failure:
        return 'NEEDS_REVISION'
    if independent_oos_verified or (platform_replayed and train_gate_passed):
        return 'VERIFIED'
    return 'EXECUTED'


def _row_train_gate_passed(row, market_type):
    job_result = row.get('job_result') or {}
    if market_type == 'US_EQUITY':
        report = job_result.get('report') or {}
        return report.get('state') == 'REPLAYED' and (report.get('train_gate') or {}).get('state') == 'PASSED'
    matrix = job_result.get('combination_matrix') or []
    return any(
        item.get('experiment_id') == row['id']
        and item.get('state') == 'COMPLETED'
        and (item.get('gate') or {}).get('state') == 'PASSED'
        for item in matrix
    )


def _row_platform_replayed(row, market_type):
    job_result = row.get('job_result') or {}
    if market_type == 'US_EQUITY':
        report = job_result.get('report') or {}
        return report.get('state') == 'REPLAYED' and (report.get('experiment') or {}).get('experiment_id') == row['id']
    matrix = job_result.get('combination_matrix') or []
    return any(item.get('experiment_id') == row['id'] and item.get('state') == 'COMPLETED' for item in matrix)


def _row_independent_oos(row):
    return bool(row.get('oos_verified_count', 0) > 0)


def list_capabilities(owner_id, account_id, *, market_type=None, topic_key=None,
                      include_deprecated=False, limit=40):
    """Aggregate real capability versions, lineage, execution quality and business validation."""
    with read_engine().connect() as connection:
        account_market = require_owned_account(account_id, owner_id, connection=connection, market_type=market_type)
        governance_map = load_governance_map(connection, owner_id, account_id)
        rows = connection.execute(text("""
            SELECT e.id, e.job_id, e.account_id, e.parent_experiment_id,
                   e.code_sha256, e.dataset_sha256, e.state, e.error_code,
                   e.wall_seconds, e.created_at, e.finished_at,
                   e.result_summary_json, e.artifact_manifest_json,
                   j.state AS job_state, j.request AS job_request, j.result AS job_result,
                   (SELECT count(*) FROM adaptive_strategy_validation_runs v
                    WHERE v.owner_id = j.owner_id AND v.state = 'SUPPORTED'
                      AND v.report->>'research_job_id' = j.id
                      AND v.report->>'out_of_sample' = 'true'
                      AND v.report->'validation_independence'->>'independent' = 'true'
                      AND v.report->'validation_independence'->>'selection_consumed' = 'false') AS oos_verified_count
            FROM adaptive_research_experiments e
            JOIN adaptive_strategy_research_jobs j ON j.id = e.job_id AND j.account_id = e.account_id
            WHERE j.owner_id = :owner AND j.account_id = :account
              AND COALESCE(j.request->>'market_type', 'CRYPTO') = :market
              AND NOT EXISTS (SELECT 1 FROM system_configs c
                WHERE c.key = 'adaptive.python.history.deleted.' || CAST(:owner AS text) || '.' || CAST(:account AS text) || '.' || e.id)
            ORDER BY e.created_at DESC, e.id DESC
            LIMIT :scan_limit
        """), {'owner': owner_id, 'account': account_id, 'market': account_market, 'scan_limit': max(100, limit * 4)}).mappings().all()

    failed_by_code = {}
    for row in rows:
        if row['state'] == 'FAILED' and row['error_code'] in ('PYTHON_CODE_INVALID', 'PYTHON_CODE_POLICY_REJECTED', 'PYTHON_INVALID_RESULT'):
            ts = str(row['finished_at'] or row['created_at'] or '')
            prev = failed_by_code.get(row['code_sha256'])
            if prev is None or ts > prev['ts']:
                failed_by_code[row['code_sha256']] = {'id': row['id'], 'error_code': row['error_code'], 'ts': ts}

    versions = []
    family_stats = {}
    for raw in rows:
        row = dict(raw)
        req = row.get('job_request') or {}
        row_topic = req.get('topic_key') or req.get('family')
        if topic_key and row_topic != topic_key:
            continue
        manifest = row.get('artifact_manifest_json') or {}
        cap = manifest.get('capability') or {}
        if cap.get('schema_version') not in CAPABILITY_SCHEMAS:
            continue
        cap_id = cap.get('capability_id') or capability_identity(
            account_market, cap.get('input_signature') or '', cap.get('name') or row_topic or 'legacy'
        )
        gov = governance_map.get(row['id'])
        replayed = _row_platform_replayed(row, account_market)
        gate_passed = _row_train_gate_passed(row, account_market)
        oos_verified = _row_independent_oos(row)
        latest_fail = failed_by_code.get(row['code_sha256'])
        has_unresolved = bool(
            latest_fail and latest_fail['id'] != row['id']
            and latest_fail['ts'] > str(row['finished_at'] or row['created_at'] or '')
        )
        lstate = lifecycle_state(
            row['state'],
            platform_replayed=replayed,
            train_gate_passed=gate_passed,
            independent_oos_verified=oos_verified,
            has_unresolved_failure=has_unresolved,
            governance=gov,
        )
        if not include_deprecated and lstate == 'DEPRECATED':
            continue
        job_result = row.get('job_result') or {}
        usage = job_result.get('usage') or {}
        charged_tokens = usage.get('budget_tokens_charged')
        if charged_tokens is None:
            charged_tokens = (job_result.get('professional_receipt') or {}).get('charged_tokens') or 0
        summary = row.get('result_summary_json') or {}
        output_complete = bool(
            row['state'] == 'COMPLETED'
            and summary.get('experiment_kind')
            and summary.get('status') in ('SUPPORTED', 'REFUTED', 'INSUFFICIENT_DATA')
            and summary.get('limitations')
        )
        entry = {
            'capability_id': cap_id,
            'schema_version': cap.get('schema_version'),
            'experiment_id': row['id'],
            'source_job_id': row['job_id'],
            'account_id': account_id,
            'market_type': account_market,
            'topic_key': row_topic,
            'symbol': req.get('symbol'),
            'instrument_id': req.get('instrument_id'),
            'name': cap.get('name') or f'{account_market}_{row_topic}_research_method',
            'purpose': cap.get('purpose') or (cap.get('plan') or {}).get('thesis') or req.get('research_goal'),
            'applicability': cap.get('applicability') or [],
            'parameterized_inputs': cap.get('parameterized_inputs') or [],
            'steps': cap.get('steps') or [],
            'composition_mode': cap.get('composition_mode') or 'SINGLE_STEP',
            'output_contract': cap.get('output_contract'),
            'verification_method': cap.get('verification_method'),
            'limitations': cap.get('limitations') or [],
            'input_signature': cap.get('input_signature'),
            'code_hash': row['code_sha256'],
            'dataset_hash': row['dataset_sha256'],
            'parent_experiment_id': row['parent_experiment_id'],
            'lifecycle_state': lstate,
            'maturity': 'INDEPENDENTLY_VERIFIED' if oos_verified else 'PROVISIONAL_TRAINING',
            'execution': {
                'state': row['state'],
                'error_code': row['error_code'],
                'wall_seconds': round(float(row['wall_seconds']), 3) if row['wall_seconds'] is not None else None,
                'charged_tokens': int(charged_tokens or 0),
                'output_complete': output_complete,
                'step_receipts': step_receipts_for_job(job_result, market_type=account_market),
            },
            'business_validation': {
                'source_status': summary.get('status'),
                'platform_replayed': replayed,
                'train_gate_passed': gate_passed,
                'independent_oos_verified': oos_verified,
                'oos_verified_count': int(row.get('oos_verified_count') or 0),
            },
            'governance': gov,
            'created_at': row['created_at'],
            'finished_at': row['finished_at'],
        }
        versions.append(entry)
        st = family_stats.setdefault(cap_id, {
            'capability_id': cap_id, 'name': entry['name'], 'runs': 0, 'completed_runs': 0,
            'failed_runs': 0, 'wall_sum': 0.0, 'wall_count': 0, 'total_charged_tokens': 0,
            'output_complete_runs': 0, 'platform_replayed_runs': 0, 'train_gate_passed_runs': 0,
            'independent_oos_verified_runs': 0, 'version_ids': [],
        })
        st['runs'] += 1
        st['completed_runs'] += int(row['state'] == 'COMPLETED')
        st['failed_runs'] += int(row['state'] != 'COMPLETED')
        if row['wall_seconds'] is not None:
            st['wall_sum'] += float(row['wall_seconds'])
            st['wall_count'] += 1
        st['total_charged_tokens'] += int(charged_tokens or 0)
        st['output_complete_runs'] += int(output_complete)
        st['platform_replayed_runs'] += int(replayed)
        st['train_gate_passed_runs'] += int(gate_passed)
        st['independent_oos_verified_runs'] += int(oos_verified)
        st['version_ids'].append(row['id'])

    families = []
    for st in family_stats.values():
        runs = max(1, st['runs'])
        families.append({
            'capability_id': st['capability_id'],
            'name': st['name'],
            'version_count': len(st['version_ids']),
            'latest_experiment_id': st['version_ids'][0],
            'version_ids': st['version_ids'][:10],
            'execution_quality': {
                'runs': st['runs'],
                'completed_runs': st['completed_runs'],
                'failed_runs': st['failed_runs'],
                'success_rate': round(st['completed_runs'] / runs, 4),
                'avg_wall_seconds': round(st['wall_sum'] / st['wall_count'], 3) if st['wall_count'] else None,
                'total_charged_tokens': st['total_charged_tokens'],
                'output_completeness_rate': round(st['output_complete_runs'] / runs, 4),
            },
            'business_validation': {
                'platform_replayed_runs': st['platform_replayed_runs'],
                'train_gate_passed_runs': st['train_gate_passed_runs'],
                'independent_oos_verified_runs': st['independent_oos_verified_runs'],
                'maturity': 'INDEPENDENTLY_VERIFIED' if st['independent_oos_verified_runs'] > 0 else 'PROVISIONAL_TRAINING',
            },
        })
    return {
        'account_id': account_id,
        'market_type': account_market,
        'items': versions[:limit],
        'families': families[:limit],
        'total_versions': len(versions),
    }


def apply_capability_governance(owner_id, account_id, experiment_id, action, *, reason,
                                evidence_refs=(), target_experiment_id=None, actor_role='research'):
    """Record auditable capability lifecycle governance (deprecate/merge/needs_revision/restore) without deleting history."""
    if action not in GOVERNANCE_ACTIONS:
        raise ValueError('CAPABILITY_GOVERNANCE_ACTION_INVALID')
    clean_reason = _clean_text(reason, 500)
    if not clean_reason:
        raise ValueError('CAPABILITY_GOVERNANCE_REASON_REQUIRED')
    refs = [_clean_text(r, 120) for r in (evidence_refs or ()) if str(r).strip()][:16]
    if action == 'merge' and (not target_experiment_id or target_experiment_id == experiment_id):
        raise ValueError('CAPABILITY_MERGE_TARGET_REQUIRED')
    with strategy_write_engine().begin() as connection:
        require_owned_account(account_id, owner_id, connection=connection, market_type=None)
        exists = connection.execute(text("""
            SELECT e.id, e.code_sha256, e.state FROM adaptive_research_experiments e
            JOIN adaptive_strategy_research_jobs j ON j.id = e.job_id AND j.account_id = e.account_id
            WHERE e.id = :exp AND j.owner_id = :owner AND j.account_id = :account
        """), {'exp': experiment_id, 'owner': owner_id, 'account': account_id}).mappings().one_or_none()
        if exists is None:
            raise HTTPException(404, 'Research capability experiment not found')
        if target_experiment_id:
            target = connection.execute(text("""
                SELECT e.id FROM adaptive_research_experiments e
                JOIN adaptive_strategy_research_jobs j ON j.id = e.job_id AND j.account_id = e.account_id
                WHERE e.id = :exp AND j.owner_id = :owner AND j.account_id = :account
            """), {'exp': target_experiment_id, 'owner': owner_id, 'account': account_id}).scalar_one_or_none()
            if target is None:
                raise ValueError('CAPABILITY_MERGE_TARGET_NOT_FOUND')
        key = _governance_key(owner_id, account_id, experiment_id)
        prior_raw = connection.execute(text('SELECT value FROM system_configs WHERE key = :key'), {'key': key}).scalar_one_or_none()
        prior = json.loads(prior_raw) if prior_raw else {}
        next_state = (
            'DEPRECATED' if action in ('deprecate', 'merge')
            else 'NEEDS_REVISION' if action == 'mark_needs_revision'
            else 'ACTIVE'
        )
        event = {
            'action': action,
            'state': next_state,
            'reason': clean_reason,
            'evidence_refs': refs,
            'merged_into_experiment_id': target_experiment_id if action == 'merge' else None,
            'actor_role': _clean_text(actor_role, 40) or 'research',
            'at': _utc(),
        }
        record = {
            'experiment_id': experiment_id,
            'state': next_state,
            'reason': clean_reason,
            'evidence_refs': refs,
            'merged_into_experiment_id': target_experiment_id if action == 'merge' else prior.get('merged_into_experiment_id'),
            'updated_by_role': event['actor_role'],
            'updated_at': event['at'],
            'history': [*(prior.get('history') or []), event][-20:],
        }
        connection.execute(text("""
            INSERT INTO system_configs (key, value) VALUES (:key, :value)
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP
        """), {'key': key, 'value': canonical_json(record)})
    return record
