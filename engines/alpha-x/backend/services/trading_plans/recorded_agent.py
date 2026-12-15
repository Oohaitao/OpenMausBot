"""Original agent-run records backed by the Bot's professional task receipt."""
from datetime import datetime, timezone
from uuid import NAMESPACE_URL, uuid5
import time

from sqlalchemy import text

from services.evidence_hash import canonical_json, digest
from services.professional_quant import ResearchTerminalFailure, run_professional
from services.research_budget import deadline
from services.quant_memory import _permission
from services.trading_settings import trading_write_engine
from .cycle_guard import remaining_deadline


def recorded_agent(owner,account,role,envelope,facts,schema,*,token_budget):
    if role not in ('analysis','decision'):
        raise ValueError('CYCLE_ROLE_INVALID')
    run_id=str(uuid5(NAMESPACE_URL,f"openmausbot:quant-cycle:{envelope['cycle_id']}:{role}"))
    mode=envelope['execution_mode']
    if mode not in ('SHADOW','LIVE'):
        raise ValueError('CYCLE_EXECUTION_MODE_INVALID')
    args={'run':run_id,'account':account,'owner':owner,'role':role,'snapshot':envelope['snapshot_id'],'mode':mode}
    metadata={'engine_type':'FACTOR_DRIVEN','execution_mode':mode,'cycle_id':envelope['cycle_id'],
              **({'market_type':'US_EQUITY','instrument_id':envelope['instrument_id']} if envelope.get('market_type')=='US_EQUITY' else {}),
              'snapshot_hash':digest(facts),'request_facts':facts}
    started=time.monotonic()
    with trading_write_engine().begin() as connection:
        timeout=connection.execute(text("""
            SELECT c.timeout_seconds FROM account_agent_configs c JOIN accounts a ON a.id=c.account_id
            WHERE c.account_id=:account AND a.user_id=:owner AND a.execution_mode=:mode
              AND a.is_deleted IS FALSE AND c.agent_key=:role AND c.enabled IS TRUE
        """),args).scalar_one_or_none()
        if timeout is None or timeout<=0:
            raise ValueError('CYCLE_AGENT_DISABLED')
        write = _permission(connection, account, role, 'write', market_type=envelope.get('market_type', 'CRYPTO'))
        metadata['memory_write_enabled'] = write
        inserted=connection.execute(text("""
            INSERT INTO agent_runs (run_id,account_id,agent_key,snapshot_id,status,started_at,prompt_metadata)
            VALUES (:run,:account,:role,:snapshot,'running',:started,CAST(:metadata AS json))
            ON CONFLICT(run_id) DO NOTHING
        """),{**args,'started':datetime.now(timezone.utc),'metadata':canonical_json(metadata)}).rowcount
        if not inserted:
            previous=connection.execute(text("""
                SELECT status,prompt_metadata FROM agent_runs
                WHERE run_id=:run AND account_id=:account AND agent_key=:role
            """),args).mappings().one()
            saved=previous['prompt_metadata']
            if previous['status']=='completed' and saved['snapshot_hash']==metadata['snapshot_hash']:
                return schema.model_validate(saved['result']),run_id
            raise ValueError('CYCLE_AGENT_RECEIPT_UNRESOLVED')
    status,error='failed','CYCLE_AGENT_INTERRUPTED'
    clock=deadline.set(min(remaining_deadline(envelope),time.monotonic()+timeout))
    try:
        result,receipt=run_professional(role,f'quant-cycle-{run_id}',
            'Return the original adaptive structured contract. Use only supplied evidence and approved strategy rules. '
            f'This is a {mode} account. The platform alone evaluates intents and controls execution. '
            'Return WAIT or no selection when evidence is insufficient. For any material memory use, '
            'report memory_usage with the exact supplied memory_id, effect and reason including rejection. '
            'Provisional observations are hypotheses only. review_after is UTC epoch seconds. '
            + ('Only propose a new observation if you can identify counter-evidence and invalidation.'
               if role == 'analysis' and write else 'Do not propose new observations.'),
            facts,schema.model_json_schema(),token_budget,
            business_ref={'module':'quant','kind':'trading_cycle','id':run_id},
            **({'owner_id':owner,'account_id':account,'instrument_id':envelope['instrument_id']}
               if envelope.get('market_type')=='US_EQUITY' else {}))
        parsed=schema.model_validate(result)
        from .role_memory import memory_usage
        metadata['memory_usage']=memory_usage(facts.get('memory') or {},parsed,role)
        if write:
            observation = getattr(parsed, 'observation', None)
            used = [entry for entry in metadata['memory_usage'] if entry['use'] in ('adopted', 'rejected')]
            if observation or role == 'decision' and used:
                pool = facts.get('entry_candidate_pool') or {}
                candidate = observation.model_dump() if observation else {
                    'finding': parsed.reason[:360], 'memory_usage': used, 'action': getattr(parsed, 'plan_action', None)
                    or getattr(parsed, 'action', None)}
                metadata['memory_candidate'] = {**candidate, 'role': role, 'snapshot_id': envelope['snapshot_id'],
                    'market_type': envelope.get('market_type', 'CRYPTO'), 'instrument_id': envelope.get('instrument_id'),
                    'symbol': facts.get('symbol') or envelope.get('symbol'), 'source': pool.get('market_source') or envelope.get('source'),
                    'market_asof': envelope['market_asof'], 'pool_hash': pool.get('pool_hash'),
                    'scope': 'ACCOUNT_PRIVATE', 'memory_layer': 'MEDIUM_TERM', 'execution_mode': mode,
                    'observation_kind': 'ROLE_HYPOTHESIS', 'input_hash': metadata['snapshot_hash'],
                    'limitation': 'NOT_INDEPENDENT_VALIDATION', 'run_id': run_id}
        status,error='completed',None
        metadata.update(result=parsed.model_dump(),professional_receipt=receipt)
    except (ValueError,KeyError,TypeError) as exc:
        if isinstance(exc, ResearchTerminalFailure):
            metadata['professional_receipt'] = exc.receipt
        status,error='failed',str(exc)[:100]
        metadata['error_code']=error
        raise CycleAgentFailure(run_id, error) from exc
    finally:
        deadline.reset(clock)
        # Keep the original role/run identifier; the Bot receipt contains the real
        # selected and actual model. Do not invent a legacy provider/model id.
        with trading_write_engine().begin() as connection:
            connection.execute(text("""
                UPDATE agent_runs SET status=:status,error_code=:error,finished_at=:finished,
                    latency_ms=:latency,prompt_metadata=CAST(:metadata AS json)
                WHERE run_id=:run AND account_id=:account AND agent_key=:role AND status='running'
            """),{**args,'status':status,'error':error,'finished':datetime.now(timezone.utc),
                    'latency':int((time.monotonic()-started)*1000),'metadata':canonical_json(metadata)})
    return parsed,run_id


class CycleAgentFailure(ValueError):
    def __init__(self, run_id, reason):
        super().__init__('CYCLE_AGENT_FAILED')
        self.run_id = run_id
        self.reason = reason if reason.isascii() and reason.replace('_','').isalnum() else 'CYCLE_INVALID_RESPONSE'
