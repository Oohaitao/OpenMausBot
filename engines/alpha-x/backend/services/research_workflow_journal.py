"""Lease-fenced research boundaries in the existing job and step tables."""
import time
from datetime import datetime, timezone
from uuid import NAMESPACE_URL, uuid5

from sqlalchemy import text

from database.connection import strategy_write_engine
from services.evidence_hash import canonical_json, digest
from services.research_artifacts import sha
from services.research_budget import deadline

BOUND_FIELDS = ('configuration_snapshot', 'review_feedback', 'review_feedback_hash', 'campaign_id',
    'campaign_phase', 'campaign_topic_id', 'initialization_id', 'initialization_exploration',
    'review_revision_of', 'parent_version_id', 'trigger', 'dataset', 'research_plan', 'usage',
    'experiments', 'combination_matrix', 'candidate_batch', 'trials', 'training_conclusion',
    'professional_dispatch', 'professional_receipt', 'review_source_training')


def _proof(job, result, workflow):
    return digest({'job': job['id'], 'account': job['account_id'], 'owner': job['owner_id'],
        'request': job['request'], 'bound': {key: result.get(key) for key in BOUND_FIELDS},
        'workflow': {k: v for k, v in workflow.items() if k != 'checkpoint_hash'}})


def experiment_receipt(connection, job, pending):
    rows = connection.execute(text("""
        SELECT id,state,error_code,result_summary_json,wall_seconds,artifact_manifest_json FROM adaptive_research_experiments
        WHERE job_id=:id AND account_id=:account AND code_sha256=:code AND dataset_sha256=:dataset
          AND python_runtime_hash=:runtime ORDER BY created_at DESC LIMIT 2
    """), {'id': job['id'], 'account': job['account_id'], 'code': pending['code_hash'],
           'dataset': pending['data_hash'], 'runtime': pending['runtime_hash']}).mappings().all()
    if len(rows) != 1 or rows[0]['state'] not in ('FAILED', 'TIMED_OUT', 'COMPLETED'):
        return None
    row = rows[0]
    return {'experiment_id': row['id'], 'state': row['state'], 'error_code': row['error_code'],
            'result': row['result_summary_json'], 'wall_seconds': row['wall_seconds'], 'reused': True,
            **({'diagnostic':(row['artifact_manifest_json'] or {}).get('diagnostic',{})} if row['error_code'] else {})}


def resume_status(connection, job):
    result = job['result']
    wf = result.get('python_workflow') or {}
    reason = None
    if result.get('continuation_closed_reason'):
        reason = result['continuation_closed_reason']
    elif (job.get('state') != 'FAILED' or job['request'].get('research_mode') != 'AI_PYTHON'
            or result.get('cancel_requested') or result.get('initialization_id')
            or result.get('initialization_exploration') or not result.get('dataset')
            or not wf or wf.get('version') != 1 or wf.get('phase') == 'COMPLETE'
            or _proof(job, result, wf) != wf.get('checkpoint_hash')):
        reason = 'RESEARCH_CONTINUATION_NOT_CONFIRMED'
    else:
        step = connection.execute(text("""
            SELECT input_hash,output_ref,status FROM adaptive_research_steps
            WHERE id=:step AND job_id=:job AND account_id=:account
        """), {'step': wf['last_step'], 'job': job['id'], 'account': job['account_id']}).mappings().one_or_none()
        pending = wf.get('pending') or {}
        if not step or step['status'] != 'COMPLETED' or digest(dict(step)) != wf['step_hash']:
            reason = 'RESEARCH_CONTINUATION_STEP_CHANGED'
        elif connection.execute(text("""
            SELECT EXISTS (SELECT 1 FROM adaptive_research_experiments
            WHERE job_id=:job AND account_id=:account AND state IN ('QUEUED','RUNNING'))
        """), {'job': job['id'], 'account': job['account_id']}).scalar_one():
            reason = 'RESEARCH_EXPERIMENT_STILL_RUNNING'
        elif pending.get('kind') == 'experiment' and not experiment_receipt(connection, job, pending):
            reason = 'RESEARCH_EXPERIMENT_RECEIPT_UNCONFIRMED'
        elif (wf['remaining_runtime_seconds'] <= 0
                or (result.get('usage') or {}).get('budget_tokens_charged', 0)
                >= result['configuration_snapshot']['effective_budget']['token_budget']):
            reason = 'RESEARCH_CONTINUATION_BUDGET_EXHAUSTED'
        elif result.get('campaign_id'):
            import json
            raw = connection.execute(text('SELECT value FROM system_configs WHERE key=:key'),
                                     {'key': 'adaptive.research.campaign.' + result['campaign_id']}).scalar_one_or_none()
            parent = json.loads(raw) if raw else {}
            if (parent.get('owner_id') != job['owner_id'] or parent.get('account_id') != job['account_id']
                    or parent.get('state') not in ('TRAINING', 'WAITING_CONTINUATION') or parent.get('freeze')
                    or result.get('campaign_phase') != 'TRAINING' or job['id'] not in parent.get('jobs', [])):
                reason = 'RESEARCH_CAMPAIGN_ALREADY_FROZEN'
    remaining = wf.get('remaining_runtime_seconds', 0) if reason is None else 0
    return {'available': reason is None, 'reason': reason, 'remaining_runtime_seconds': remaining}


def reconcile_failed_model_receipts():
    """Settle late terminal usage in the original failed job, without further model execution."""
    import logging
    from requests.exceptions import RequestException
    from services.research_workflow_model import late_failed_receipt
    log = logging.getLogger(__name__)
    with strategy_write_engine().connect() as db:
        rows = db.execute(text("""
            SELECT id,account_id,owner_id,request,result,state FROM adaptive_strategy_research_jobs
            WHERE state='FAILED' AND error_code='QUANT_PROFESSIONAL_NEEDS_APPROVAL'
              AND result->>'dispatcher'='openmausbot' AND result->'usage'->>'unconfirmed'='true'
              AND result->'python_workflow'->'pending'->>'kind'='model'
              AND result->'python_workflow'->'pending'->'dispatch'->>'research_input' IS NOT NULL
            ORDER BY finished_at DESC LIMIT 8
        """)).mappings().all()
    settled = 0
    for job in rows:
        result = job['result']; wf = result['python_workflow']; pending = wf['pending']
        if _proof(job,result,wf) != wf.get('checkpoint_hash'):
            continue
        try:
            receipt = late_failed_receipt(pending['dispatch'], {'module':'quant','kind':'research_job','id':job['id']})
        except (ValueError,RequestException) as exc:
            log.warning('Late research receipt unavailable for %s (%s)', job['id'], type(exc).__name__)
            continue
        if not receipt:
            continue
        with strategy_write_engine().begin() as db:
            current = db.execute(text("""
                SELECT state,error_code,result FROM adaptive_strategy_research_jobs
                WHERE id=:id AND owner_id=:owner AND account_id=:account FOR UPDATE
            """), {'id':job['id'],'owner':job['owner_id'],'account':job['account_id']}).mappings().one_or_none()
            if not current or current['state']!='FAILED' or current['error_code']!='QUANT_PROFESSIONAL_NEEDS_APPROVAL':
                continue
            saved=current['result']; state=saved.get('python_workflow') or {}
            if not saved.get('usage',{}).get('unconfirmed') or state.get('pending')!=pending or _proof(job,saved,state)!=state.get('checkpoint_hash'):
                continue
            previous_hash=state['checkpoint_hash']
            previous_usage=saved['usage']
            usage={**previous_usage,'unconfirmed':False,
                   'budget_tokens_charged':previous_usage['budget_tokens_charged']+receipt['charged_tokens']}
            state={**state,'pending':None,'answer':None,'turn':state['turn']+1,'serial':state['serial']+1}
            event='MODEL_TERMINAL_FAILURE'
            step=str(uuid5(NAMESPACE_URL,f"quant:{job['id']}:{state['serial']}:{event}"))
            ref={'action_id':step,'phase':event,'task_id':receipt['task_id'],'error_code':receipt['error_code'],
                 'charged_tokens':receipt['charged_tokens'],'late_receipt':True,'previous_checkpoint_hash':previous_hash}
            input_hash=digest({'parent':previous_hash,'request':job['request'],'event':event})
            state.update(last_step=step,step_hash=digest({'status':'COMPLETED','output_ref':ref,'input_hash':input_hash}))
            saved={**saved,'usage':usage,'professional_receipt':receipt,'continuation_available':False,
                   'continuation_closed_reason':receipt['error_code'],
                   'late_terminal_reconciliation':{'previous_error_code':current['error_code'],
                       'previous_usage':previous_usage,'previous_checkpoint_hash':previous_hash}}
            state['checkpoint_hash']=_proof(job,saved,state)
            saved['python_workflow']=state
            seq=db.execute(text('SELECT COALESCE(MAX(seq),0)+1 FROM adaptive_research_steps WHERE job_id=:job'),{'job':job['id']}).scalar_one()
            now=datetime.now(timezone.utc).isoformat()
            db.execute(text("""
                INSERT INTO adaptive_research_steps
                    (id,job_id,account_id,seq,step_type,status,input_hash,output_ref,started_at,finished_at,usage_json)
                VALUES (:step,:job,:account,:seq,:event,'COMPLETED',:hash,CAST(:ref AS json),:now,:now,CAST(:usage AS json))
            """), {'step':step,'job':job['id'],'account':job['account_id'],'seq':seq,'event':event,
                   'hash':input_hash,'ref':canonical_json(ref),'now':now,'usage':canonical_json(usage)})
            db.execute(text('UPDATE adaptive_strategy_research_jobs SET result=CAST(:result AS json),error_code=:error WHERE id=:id'),
                       {'id':job['id'],'result':canonical_json(saved),'error':receipt['error_code']})
            settled+=1
        # The existing private research publisher enforces write permissions and deduplicates by job.
        from services.quant_memory import publish_research_memory
        from fastapi import HTTPException
        from sqlalchemy.exc import SQLAlchemyError
        try:
            publish_research_memory(job['owner_id'],job['account_id'],job['id'],market_type=job['request'].get('market_type','CRYPTO'))
        except (SQLAlchemyError,HTTPException) as exc:
            log.warning('Research memory staging failed for %s (%s)',job['id'],type(exc).__name__)
    return settled


class WorkflowJournal:
    def __init__(self, job):
        self.job = job
        self.result = dict(job['result'])
        self.workflow = dict(self.result.get('python_workflow') or {'version': 1, 'phase': 'DATA_FREEZE',
            'turn': 0, 'serial': 0, 'pending': None})

    def save(self, event, output, *, phase=None, workflow=None, updates=None, allow_cancel=False):
        job = self.job
        with strategy_write_engine().begin() as db:
            row = db.execute(text("""
                SELECT state,result FROM adaptive_strategy_research_jobs
                WHERE id=:id AND account_id=:account AND owner_id=:owner FOR UPDATE
            """), {'id': job['id'], 'account': job['account_id'], 'owner': job['owner_id']}).mappings().one()
            saved = row['result']
            if row['state'] != 'RUNNING' or saved.get('lease_token') != job['result']['lease_token']:
                raise ValueError('RESEARCH_LEASE_LOST')
            if saved.get('cancel_requested') and not allow_cancel:
                raise ValueError('RESEARCH_CANCELLED')
            state = {**self.workflow, **(workflow or {})}
            state['serial'] += 1
            state['phase'] = phase or state['phase']
            step = str(uuid5(NAMESPACE_URL, f"quant:{job['id']}:{state['serial']}:{event}"))
            ref = {'action_id': step, 'phase': event, **output}
            seq = db.execute(text('SELECT COALESCE(MAX(seq),0)+1 FROM adaptive_research_steps WHERE job_id=:job'),
                             {'job': job['id']}).scalar_one()
            state['remaining_runtime_seconds'] = max(0., deadline.get() - time.monotonic())
            input_hash = digest({'parent': self.workflow.get('checkpoint_hash'), 'request': job['request'], 'event': event})
            state.update(last_step=step, step_hash=digest({'status':'COMPLETED', 'output_ref':ref,'input_hash':input_hash}))
            saved = {**saved, **(updates or {}), 'phase': state['phase']}
            state['checkpoint_hash'] = _proof(job, saved, state)
            saved['python_workflow'] = state
            now = datetime.now(timezone.utc).isoformat()
            db.execute(text("""
                INSERT INTO adaptive_research_steps
                    (id,job_id,account_id,seq,step_type,status,input_hash,output_ref,started_at,finished_at,usage_json)
                VALUES (:step,:job,:account,:seq,:event,'COMPLETED',:hash,CAST(:ref AS json),:now,:now,CAST(:usage AS json))
            """), {'step': step, 'job': job['id'], 'account': job['account_id'], 'seq': seq, 'event': event,
                   'hash': input_hash, 'ref': canonical_json(ref), 'now': now, 'usage': canonical_json(saved.get('usage', {}))})
            db.execute(text('UPDATE adaptive_strategy_research_jobs SET result=CAST(:result AS json) WHERE id=:id'),
                       {'id': job['id'], 'result': canonical_json(saved)})
        self.workflow = state
        self.result = saved
