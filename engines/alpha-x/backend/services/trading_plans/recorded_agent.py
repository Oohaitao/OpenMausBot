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
from .decision_contract import PlanDecision, PoolSelection, SelectionTurn, ThesisUpdate


def analyze_pool(owner, account, envelope, facts, market, result, token_budget):
    if not market.get('frozen_evidence'):
        return recorded_agent(owner, account, 'analysis', envelope, facts, PoolSelection, token_budget=token_budget)
    from .delegated_cognition import _resolve_evidence
    budget = {'remaining': token_budget}
    turn, first = recorded_agent(owner, account, 'analysis', envelope, {**facts, 'evidence_round_remaining': 1},
                                 SelectionTurn, token_budget=token_budget, turn_budget=budget)
    if turn.final_result:
        return turn.final_result, first
    result['evidence_request_run_id'] = first
    responses = _resolve_evidence(market, turn.evidence_requests)
    result['evidence_responses'] = [{k:v for k,v in item.items() if k != 'data'} for item in responses]
    if time.monotonic() >= budget['end']:
        raise ValueError('ANALYSIS_SNAPSHOT_EXPIRED')
    return recorded_agent(owner, account, 'analysis', envelope, {
        **facts, 'evidence_round_remaining': 0, 'previous_run_id': first,
        'evidence_requests': [item.model_dump() for item in turn.evidence_requests], 'evidence_responses': responses,
    }, PoolSelection, token_budget=budget['remaining'], turn_budget=budget)


def response_schema(schema, facts):
    spec = schema.model_json_schema()
    if schema not in (PoolSelection, SelectionTurn, ThesisUpdate, PlanDecision):
        return spec
    # Use the same frozen identifiers as the post-inference checks. Evidence
    # identifiers and memory references have different scopes.
    fields = (spec['$defs']['PoolSelection'] if schema is SelectionTurn else spec)['properties']
    memory_ids = [item['memory_id'] for item in facts.get('memory', {}).get('items', [])]
    if memory_ids:
        spec['$defs']['MemoryUse']['properties']['memory_id']['enum'] = memory_ids
    elif 'memory' in facts:
        fields['memory_usage']['maxItems'] = 0
    if schema is PlanDecision:
        fields['strategy_version_id']['enum'] = [facts['strategy_version_id']]
        fields['plan_action']['enum'] = facts['allowed_actions']
        intent = spec['$defs']['TradeIntentOutput']['properties']
        for key in ('snapshot_id', 'symbol'):
            intent[key]['enum'] = [facts[key]]
        if memory_ids:
            intent['memory_refs']['items']['enum'] = memory_ids
        else:
            intent['memory_refs']['maxItems'] = 0
        return spec
    if facts.get('allowed_evidence_refs'):
        fields['supporting_evidence']['items']['enum'] = facts['allowed_evidence_refs']
    ready = (facts.get('entry_candidate_pool') or {}).get('ready_ids')
    if ready and schema in (PoolSelection, SelectionTurn):
        compared = fields['compared_strategy_version_ids']
        compared.update(minItems=len(ready), maxItems=len(ready))
        compared['items']['enum'] = ready
        fields['selected_strategy_version_id']['anyOf'] = [{'type':'string','enum':ready}, {'type':'null'}]
    return spec


def recorded_agent(owner,account,role,envelope,facts,schema,*,token_budget,turn_budget=None):
    if role not in ('analysis','decision'):
        raise ValueError('CYCLE_ROLE_INVALID')
    suffix = ':supplement' if facts.get('previous_run_id') else ''
    run_id=str(uuid5(NAMESPACE_URL,f"openmausbot:quant-cycle:{envelope['cycle_id']}:{role}{suffix}"))
    mode=envelope['execution_mode']
    if mode not in ('SHADOW','LIVE'):
        raise ValueError('CYCLE_EXECUTION_MODE_INVALID')
    args={'run':run_id,'account':account,'owner':owner,'role':role,'snapshot':envelope['snapshot_id'],'mode':mode}
    metadata={'engine_type':'FACTOR_DRIVEN','execution_mode':mode,'cycle_id':envelope['cycle_id'],
              **({'market_type':'US_EQUITY','instrument_id':envelope['instrument_id']} if envelope.get('market_type')=='US_EQUITY' else {}),
              'snapshot_hash':digest(facts),'request_facts':facts}
    if envelope.get('market_type')=='US_EQUITY':
        metadata['cycle_envelope']=envelope
    started=time.monotonic()
    with trading_write_engine().begin() as connection:
        timeout=connection.execute(text("""
            SELECT c.timeout_seconds FROM account_agent_configs c JOIN accounts a ON a.id=c.account_id
            WHERE c.account_id=:account AND a.user_id=:owner AND a.execution_mode=:mode
              AND a.is_deleted IS FALSE AND c.agent_key=:role AND c.enabled IS TRUE
        """),args).scalar_one_or_none()
        if timeout is None or timeout<=0:
            raise ValueError('CYCLE_AGENT_DISABLED')
        end=min(remaining_deadline(envelope), started+timeout)
        if turn_budget is not None:
            end=turn_budget.setdefault('end', end)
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
                if turn_budget is not None:
                    turn_budget['remaining'] -= saved['professional_receipt']['charged_tokens']
                    turn_budget['end'] = min(end, remaining_deadline(envelope))
                return schema.model_validate(saved.get('turn_output') or saved['result']),run_id
            raise ValueError('CYCLE_AGENT_RECEIPT_UNRESOLVED')
    status,error='failed','CYCLE_AGENT_INTERRUPTED'
    clock=deadline.set(end)
    try:
        result,receipt=run_professional(role,f'quant-cycle-{run_id}',
            'Return the original adaptive structured contract. Use only supplied evidence and approved strategy rules. '
            f'This is a {mode} account. The platform alone evaluates intents and controls execution. '
            'Return WAIT or no selection when evidence is insufficient. For any material memory use, '
            'report memory_usage with the exact supplied memory_id, effect and reason including rejection. '
            'Provisional observations are hypotheses only. review_after is UTC epoch seconds. '
            + ('Return final_result with no requests, or request up to 3 missing items from the same snapshot '
               'with reasons and a null final_result. ' if schema is SelectionTurn else '')
            + ('The evidence round is over. Choose no strategy if required data is still missing. ' if suffix else '')
            + ('The portfolio is the plan ledger. Venue capital is a separate read-only observation, never add it '
               'to the ledger or treat it as order authority. Use the ledger for simulated sizing. '
               if mode=='SHADOW' and facts.get('venue_capital') else '')
            + ('Compare only entry_candidate_pool.ready_ids. Return exactly those IDs once each in '
               'compared_strategy_version_ids, even when selecting none. Exclude all non-ready candidates. '
               'Select the strongest supported ready strategy or null if none is justified. '
               'Only copy identifiers from allowed_evidence_refs into supporting_evidence. Put the explanation '
               'in summary. Do not invent IDs or use field paths or descriptions as IDs. The matching rank is advisory. '
               if schema in (PoolSelection, SelectionTurn) else '')
            + ('Respect allowed_actions. For new exposure use only market entry with an explicit stop. ' if role=='decision' else '')
            + ('Only propose a new observation if you can identify counter-evidence and invalidation.'
               if role == 'analysis' and write else 'Do not propose new observations.'),
            facts,response_schema(schema, facts),token_budget,
            business_ref={'module':'quant','kind':'trading_cycle','id':run_id},
            **({'owner_id':owner,'account_id':account,'instrument_id':envelope['instrument_id']}
               if envelope.get('market_type')=='US_EQUITY' else {}))
        metadata['professional_receipt']=receipt
        if turn_budget is not None:
            turn_budget['remaining'] -= receipt['charged_tokens']
        parsed=schema.model_validate(result)
        if schema is SelectionTurn:
            metadata['turn_output']=parsed.model_dump()
        answer=parsed.final_result if schema is SelectionTurn and parsed.final_result else parsed
        from .role_memory import memory_usage
        metadata['memory_usage']=memory_usage(facts.get('memory') or {},answer,role)
        if write:
            observation = getattr(answer, 'observation', None)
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
        metadata['result']=answer.model_dump()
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
