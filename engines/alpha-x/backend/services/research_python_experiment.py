"""Persist one original Python experiment within the native research job lease."""
import os
import time
from datetime import datetime, timezone
from uuid import uuid4

from sqlalchemy import text

from database.connection import strategy_write_engine
from services.evidence_hash import canonical_json
from services.research_artifacts import ArtifactStore, freeze_equity_experiment_dataset, sha
from services.research_budget import check_budget, deadline
from services.research_process_runner import ResearchProcessRunner, runtime_status
from services.research_python_contract import PythonInput, PythonRuntimeConfig, deployment_enabled


def _utc():
    return datetime.now(timezone.utc).isoformat()


def _require_lease(connection, job):
    row = connection.execute(text("""
        SELECT state, result FROM adaptive_strategy_research_jobs
        WHERE id=:job AND owner_id=:owner AND account_id=:account FOR UPDATE
    """), {'job':job['id'],'owner':job['owner_id'],'account':job['account_id']}).mappings().one()
    if row['state'] != 'RUNNING' or row['result'].get('lease_token') != job['result']['lease_token']:
        raise ValueError('RESEARCH_LEASE_LOST')
    if row['result'].get('cancel_requested'):
        raise ValueError('RESEARCH_CANCELLED')


def execute_experiment(job, dataset, values, config, *, store=None, parent_id=None, capability=None):
    config = PythonRuntimeConfig.model_validate(config)
    action = PythonInput.model_validate(values)
    if job['request']['research_mode'] != 'AI_PYTHON' or action.dataset_id != dataset['dataset_id']:
        raise ValueError('RESEARCH_SCOPE_INVALID')
    market = job['request'].get('market_type', 'CRYPTO')
    if dataset.get('market_type', 'CRYPTO') != market:
        raise ValueError('RESEARCH_SCOPE_INVALID')
    if market == 'US_EQUITY' and (
        dataset['instrument_id'] != job['request'].get('instrument_id')
        or dataset['owner_id'] != job['owner_id'] or dataset['account_id'] != job['account_id']
    ):
        raise ValueError('RESEARCH_SCOPE_INVALID')
    if len(action.code.encode()) > 30000:
        raise ValueError('PYTHON_CODE_TOO_LARGE')
    status = runtime_status(config)
    if not status['python_sandbox_enabled']:
        raise ValueError(status['error_code'])
    store = store or ArtifactStore()
    check_budget()
    params = {'job':job['id'],'account':job['account_id'],'code':sha(action.code.encode()),
              'dataset':dataset['data_hash'],'runtime':status['runtime_hash']}
    with strategy_write_engine().begin() as connection:
        _require_lease(connection, job)
        previous = connection.execute(text("""
            SELECT id,state,result_summary_json,error_code,artifact_manifest_json
            FROM adaptive_research_experiments WHERE job_id=:job AND account_id=:account
              AND code_sha256=:code AND dataset_sha256=:dataset AND python_runtime_hash=:runtime
              AND state IN ('COMPLETED','FAILED','TIMED_OUT')
            ORDER BY created_at DESC LIMIT 1
        """),params).mappings().one_or_none()
        if previous:
            return {'experiment_id':previous['id'],'state':previous['state'],'reused':True,
                    'result':previous['result_summary_json'],'error_code':previous['error_code'],
                    'diagnostic':(previous['artifact_manifest_json'] or {}).get('diagnostic',{})}
        if parent_id is not None:
            parent = connection.execute(text("""
                SELECT e.id FROM adaptive_research_experiments e
                JOIN adaptive_strategy_research_jobs j ON j.id=e.job_id AND j.account_id=e.account_id
                WHERE e.id=:parent AND j.owner_id=:owner AND e.account_id=:account
            """), {'parent':parent_id,'owner':job['owner_id'],'account':job['account_id']}).scalar_one_or_none()
            if parent is None:
                raise ValueError('RESEARCH_SCOPE_INVALID')
        params.update(id=str(uuid4()),parent=parent_id,created=_utc())
        connection.execute(text("""
            INSERT INTO adaptive_research_experiments
              (id,job_id,account_id,parent_experiment_id,code_sha256,dataset_sha256,python_runtime_hash,
               state,result_summary_json,artifact_manifest_json,created_at)
            VALUES (:id,:job,:account,:parent,:code,:dataset,:runtime,'QUEUED','{}','{}',:created)
        """),params)

    def running(metadata):
        with strategy_write_engine().begin() as connection:
            _require_lease(connection,job)
            connection.execute(text("""
                UPDATE adaptive_research_experiments SET state='RUNNING',artifact_manifest_json=CAST(:manifest AS json)
                WHERE id=:id
            """),{'id':params['id'],'manifest':canonical_json(metadata)})

    def cancelled():
        try:
            check_budget()
        except ValueError as error:
            if str(error) in ('RESEARCH_CANCELLED','RESEARCH_LEASE_LOST'):
                return True
            raise
        return False

    started = time.monotonic()
    try:
        execution = ResearchProcessRunner(store).run(params['id'],job['id'],job['account_id'],
            action.code,dataset,config,cancelled=cancelled,deadline=deadline.get(),on_started=running)
        check_budget()
        result = execution['result']
        result['platform_evidence'] = {'code_hash':params['code'],'dataset_hash':params['dataset'],
            'training_cutoff':dataset['training_cutoff'],'oos_included':False,'status_is_self_reported':True}
        if market == 'US_EQUITY':
            result['platform_evidence'].update({key: dataset[key]
                                               for key in ('market_type', 'instrument_id', 'account_id', 'as_of')})
        manifest = {'manifest':execution['manifest'],'artifacts':execution['artifacts'],
                    'execution_identity':execution['execution_identity'],
                    **({'capability':capability} if capability else {}),
                    'source_archive':{'schema_version':1,'code':action.code,'sha256':params['code'],
                                      'origin':{'kind':'COMPLETED_EXECUTION', **({'parent_experiment_id':parent_id} if parent_id else {})}}}
        state,error,exit_code = 'COMPLETED',None,execution['exit_code']
    except (ValueError, OSError) as exc:
        error = str(exc) if isinstance(exc,ValueError) and str(exc).isupper() and len(str(exc))<=100 else 'PYTHON_PROCESS_FAILED'
        state = 'CANCELLED' if error in ('RESEARCH_CANCELLED','RESEARCH_LEASE_LOST') else 'TIMED_OUT' if error=='PYTHON_TIMEOUT' else 'FAILED'
        result,manifest,exit_code = {},{'diagnostic':getattr(exc,'diagnostic',{}),
            **({'capability':capability} if capability else {})},None
    with strategy_write_engine().begin() as connection:
        connection.execute(text("""
            UPDATE adaptive_research_experiments SET state=:state,error_code=:error,exit_code=:exit_code,
                result_summary_json=CAST(:result AS json),artifact_manifest_json=CAST(:manifest AS json),
                wall_seconds=:wall,finished_at=:finished WHERE id=:id
        """), {'id':params['id'],'state':state,'error':error,'exit_code':exit_code,
              'result':canonical_json(result),'manifest':canonical_json(manifest),
              'wall':time.monotonic()-started,'finished':_utc()})
    return {'experiment_id':params['id'],'state':state,'result':result,'error_code':error,
            **({'diagnostic':manifest.get('diagnostic',{})} if error else {})}


def prepare_equity_experiment(job, request, snapshot, features, prepared, *, store):
    product = snapshot['product']
    if (job['account_id'] != request.account_id or job['request'].get('market_type') != 'US_EQUITY'
            or job['request'].get('instrument_id') != request.instrument_id
            or product['instrument_id'] != request.instrument_id or product['market_type'] != 'US_EQUITY'
            or prepared['instrument_id'] != request.instrument_id or prepared['market_type'] != 'US_EQUITY'
            or (prepared['start'], prepared['end']) != (request.start, request.end)
            or job['request'].get('research_mode') != 'AI_PYTHON'):
        raise ValueError('RESEARCH_SCOPE_INVALID')
    if prepared['status'] != 'available':
        raise ValueError(prepared['reason'])
    budget = snapshot['effective_budget']
    config = PythonRuntimeConfig.model_validate({key: budget[key] for key in PythonRuntimeConfig.model_fields})
    if not deployment_enabled('RESEARCH_PYTHON_ENABLED') or not config.python_enabled:
        raise ValueError('PYTHON_RUNNER_DISABLED')
    if not os.getenv('RESEARCH_PYTHON_UID') or not os.getenv('RESEARCH_PYTHON_GID'):
        raise ValueError('PYTHON_UID_CONFIGURATION_INVALID')
    status = runtime_status(config)
    if not status['python_sandbox_enabled']:
        raise ValueError(status['error_code'])
    check_budget()
    dataset = freeze_equity_experiment_dataset(store, job, request, product, features, prepared,
                                               initial_equity=snapshot['initial_equity'])
    return dataset, config


def run_equity_experiment(job, request, snapshot, features, prepared, code, *, parent_id=None,
                          frozen=None, store=None, capability=None):
    store = store or ArtifactStore()
    dataset, config = frozen or prepare_equity_experiment(job, request, snapshot, features, prepared, store=store)
    receipt = execute_experiment(job, dataset, {'code': code, 'dataset_id': dataset['dataset_id']},
                                 config, store=store,parent_id=parent_id,capability=capability)
    return {**receipt, 'dataset': dataset, 'code_hash':sha(code.encode()),
            'source_mode':'VERIFIED_PRIOR_SCRIPT' if parent_id else 'MODEL_GENERATED',
            'source_experiment_id':parent_id}
