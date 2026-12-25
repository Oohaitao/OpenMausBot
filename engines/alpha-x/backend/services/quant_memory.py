"""GBrain access with Alpha-X account, provenance and delivery fences."""
import json
import os
import re
import time
from datetime import datetime, timezone
from functools import cache
from services.memory_epoch import MEMORY_SINCE, MEMORY_START, HISTORICAL_MEMORY
from uuid import NAMESPACE_URL, uuid5

from fastapi import HTTPException
from sqlalchemy import create_engine, text

from database.connection import read_engine, source_pool_options
from services.account_scope import require_owned_account
from services.canonical_market.source import require_market_instrument
from services.evidence_hash import canonical_json, digest
from services.gbrain_client import SOURCE, MemoryRateLimited, MemoryUnavailable, call_memory_tool, native_account_inventory, committed_fact_receipt
from services.reflection_evidence import candidate_payload, current_equity_reflection_report


MEMORY_TYPES = ('factor_regime_insight', 'strategy_research_finding', 'strategy_failure_pattern',
                'strategy_lifecycle_lesson')
RESEARCH_STATES = ('COMPLETED', 'FAILED')
RETIRED_INDEX_SOURCE = 'alpha-x-research-index'
CLASSIC_OPERATIONS = ('remember_trade_lesson', 'remember_pattern', 'correct_memory', 'withdraw_memory')
CLEANUP_STATUS_CONFIRMED = 'CONFIRMED'
CLEANUP_STATUS_PENDING_CONFIRMATION = 'PENDING_CONFIRMATION'
CLEANUP_STATUS_FAILED = 'FAILED'


def _adaptive_entity(account_id):
    return os.getenv('ADAPTIVE_NAMESPACE', 'alpha:adaptive').replace(':', '-') + f'-account-{account_id}'


def _classic_entity(account_id):
    return f'alpha-arena-account-{account_id}'


def _retired_index_entity(account_id):
    return f'alpha-x/research-index/account-{account_id}'


def _ecosystem_entities(owner_id):
    scope = os.getenv('ADAPTIVE_NAMESPACE', 'alpha:adaptive')
    legacy_slug = f'alpha-x-{scope.replace(":", "-")}-owner-{owner_id}'
    return list(dict.fromkeys([
        f'alpha-x-openmausbot-owner-{owner_id}',
        f'alpha-x-{scope}-owner-{owner_id}',
        legacy_slug,
    ]))


def account_memory_identities(owner_id, account_id):
    return {
        'adaptive_entity': _adaptive_entity(account_id),
        'classic_entity': _classic_entity(account_id),
        'retired_index_entity': _retired_index_entity(account_id),
        'ecosystem_entities': _ecosystem_entities(owner_id),
        'canonical_source': SOURCE,
        'retired_sources': [RETIRED_INDEX_SOURCE],
    }


@cache
def _memory_write_engine():
    config = os.getenv('QUANT_MEMORY_WRITE_DATABASE_URL', '').strip()
    primary = config == '@primary'
    if primary:
        config = os.getenv('DATABASE_URL', '').strip()
    if not config:
        raise MemoryUnavailable('QUANT_MEMORY_WRITER_NOT_CONFIGURED')
    # Explicit opt-in: the primary read DSN can have a read-only session default.
    # Open a read/write transaction for this memory writer only; keep read_engine unchanged.
    return create_engine(config, pool_pre_ping=True, connect_args={'connect_timeout': 5},
                         execution_options={'postgresql_readonly': False} if primary else {},
                         **source_pool_options())


def role_memory_access(agent, market_type):
    classic = agent['engine_type'] == 'CONFIG_DRIVEN'
    flag = 'GBRAIN_ENABLED' if classic else 'ADAPTIVE_MEMORY_ENABLED'
    reason = None
    if classic and agent['agent_key'] != 'reflection':
        reason = 'unsupported'
    elif not agent['enabled']:
        reason = 'role_off'
    elif os.getenv(flag, '').strip().lower() not in {'1', 'true', 'yes', 'on'}:
        reason = 'service_off'
    elif not classic and market_type == 'CRYPTO' and agent.get('account_memory') != 'true':
        reason = 'account_off'
    return {'reason': reason, 'read': not reason and bool(agent['memory_read_enabled']),
            'write': not reason and bool(agent['memory_write_enabled'])}


def _permission(connection, account_id, agent_key, capability, *, market_type="CRYPTO"):
    agent = connection.execute(text("""
        SELECT a.engine_type, c.agent_key, c.enabled, c.memory_read_enabled, c.memory_write_enabled,
               s.values->>'memory_enabled' AS account_memory
        FROM account_agent_configs c JOIN accounts a ON a.id=c.account_id
        LEFT JOIN adaptive_account_settings s ON s.account_id=a.id
        WHERE c.account_id=:account AND c.agent_key=:agent AND a.market_type=:market
    """), {'account': account_id, 'agent': agent_key, 'market': market_type}).mappings().one_or_none()
    return bool(agent and role_memory_access(agent, market_type).get(capability))



def _epoch(value):
    if value is None:
        return None
    try:
        moment = value if isinstance(value, datetime) else datetime.fromisoformat(value)
    except (TypeError, ValueError):
        return None
    return int(moment.replace(tzinfo=moment.tzinfo or timezone.utc).timestamp())


def _compact_finding(payload):
    finding = payload.get('finding')
    if not isinstance(finding, str):
        return ''
    prefix = '研究结论（未构成策略发布证明）：'
    if finding.startswith(prefix):
        try:
            result = json.loads(finding[len(prefix):])
        except ValueError:
            result = None
        if isinstance(result, dict):
            finding = str(result.get('summary') or result.get('conclusion') or finding)
    return re.sub(r'[-+]?\d+(?:\.\d+)?%?', '[historical metric]', finding[:600])


def independent_research_report(report):
    independence = report.get('validation_independence') or {}
    return (report.get('out_of_sample') is True and independence.get('independent') is True
            and independence.get('selection_consumed') is False)


def equity_holdout_memory_proof(result, request):
    report, reservation = result.get('report') or {}, result.get('holdout') or {}
    if (result.get('operation') != 'EQUITY_HOLDOUT' or report.get('state') != 'REPLAYED'
            or report.get('qualified') is not True or not independent_research_report(report)):
        return None
    window = (report.get('windows') or {}).get('oos')
    proof = report.get('holdout') or {}
    if (window != [request.get('start'),request.get('end')]
            or not all(type(v) is int for v in window or [])
            or not 0 < reservation.get('training_cutoff',0) <= reservation.get('reserved_at',0) < window[0] < window[1]
            or any(proof.get(key) != reservation.get(key) or not proof.get(key)
                   for key in ('holdout_id','training_dataset_hash','validation_plan_hash','reserved_at','training_cutoff'))
            or report.get('strategy_hash') != reservation.get('definition_hash')
            or report.get('instrument_id') != request.get('instrument_id')
            or not all(isinstance(report.get(key),str) and report[key] for key in ('strategy_hash','dataset_hash','cost_model_hash'))):
        return None
    return {'holdout_report_hash':digest(report),'holdout_id':proof['holdout_id'],
            'strategy_hash':report['strategy_hash'],'dataset_hash':report['dataset_hash'],
            'cost_model_hash':report['cost_model_hash'],'windows':{'oos':window},
            'training_cutoff':window[1]}


def crypto_holdout_memory(result, request):
    proof = result.get('holdout') or {}
    report = result.get('report') or {}
    if (proof.get('exposure_reason') != 'CRYPTO_REFLECTION_HOLDOUT' or not independent_research_report(report)
            or report.get('state') not in ('SUPPORTED', 'REJECTED') or not report.get('evaluation_id')
            or report.get('validation_independence') != {**proof, 'state': 'EVALUATED', 'independent': True}
            or report.get('windows', {}).get('oos') != [request.get('start'), request.get('end')]
            or not proof.get('strategy_version_id') or not proof.get('validation_plan_hash')
            or proof.get('definition_hash') != report.get('strategy_hash')
            or proof.get('cost_model_hash') != report.get('cost_model_hash')
            or proof.get('training_dataset_hash') == report.get('dataset_hash')
            or any(report.get(key) != request.get(key) for key in ('symbol', 'market_source'))):
        return None
    metrics = report['segments']['oos']['metrics']
    supported = report['state'] == 'SUPPORTED'
    summary = (f"{request['symbol']} {report['state']}: {metrics['trade_count']} independent replay trades, "
               f"net return {metrics['net_return']:.2%}, drawdown {metrics['max_drawdown']:.2%}, "
               f"funding {report['funding_status']}. Simulated result only.")
    return {'finding': summary, 'memory_layer': 'LONG_TERM' if supported else 'MEDIUM_TERM',
            'strategy_hash': report['strategy_hash'], 'windows': report['windows'],
            'cost_model_hash': report['cost_model_hash'], 'dataset_hash': report['dataset_hash'],
            'evaluation_id': report['evaluation_id'], 'training_cutoff': request['end'],
            'outcome': report['state'], 'counter_evidence': [] if supported else [summary]}


def same_wait_window(first, first_move, cutoff, move, horizon):
    """Keep the original reference point so consecutive short overlaps cannot extend it."""
    return 0 <= cutoff - first < horizon // 4 and abs(first_move - move) < .0025


def distinct_observations(rows):
    """Rank one example per overlapping WAIT. Do not edit receipts or collapse independent evidence."""
    seen = {}
    for row in rows:
        if row.payload.get('observation_kind') == 'NO_SELECTION':
            group = (row.get('outcome_reflection') or {}).get('review_group')
            move = (row.get('outcome_report') or {}).get('price_change')
            horizon = row.payload.get('horizon_seconds')
            if group and move is not None and horizon and not (row.payload.get('candidate_counts') or {}).get('ADMISSION_OR_RISK'):
                cutoff = row.outcome_cutoff
                previous = seen.setdefault((group, horizon), [])
                if any(same_wait_window(min(start, cutoff), change, max(start, cutoff), move, horizon)
                       for start, change in previous):
                    continue
                previous.append((cutoff, move))
        yield row


def current_findings(rows):
    """At the requested time, a newer failed holdout supersedes earlier support for this definition."""
    rejected = {}
    def scope(row):
        return (row.get('account_id'), row.get('market_source'), row.get('symbol'), row.payload.get('strategy_hash'))
    def window(row):
        pair = (row.payload.get('windows') or {}).get('oos')
        if isinstance(pair,list) and len(pair)==2 and all(type(v) is int for v in pair) and pair[0]<pair[1]:
            return pair
        return [0, row.created_at]
    for row in rows:
        key = scope(row)
        if key[-1] and row.payload.get('outcome') == 'REJECTED':
            rejected[key] = max(rejected.get(key, 0), window(row)[1])
    return [row for row in rows if row.payload.get('outcome') == 'REJECTED'
            or scope(row) not in rejected or (window(row)[0] >= rejected[scope(row)]
                and research_memory_layer(row) == 'LONG_TERM')]


def _proof(row, as_of, cutoff):
    payload = row.payload
    if not isinstance(payload, dict) or digest(payload) != row.content_hash or not _compact_finding(payload):
        return False
    if payload.get('observation_kind') == 'ROLE_HYPOTHESIS':
        finished = _epoch(row.get('cycle_finished'))
        return (row.verification_status == 'PROVISIONAL' and row.strategy_version_id is None
                and row.get('cycle_candidate') == payload and row.get('cycle_role') == payload.get('role')
                and row.get('cycle_snapshot') == payload.get('snapshot_id')
                and row.evidence_ref == 'cycle:' + str(payload.get('run_id'))
                and row.market_source == payload.get('source') and row.symbol == payload.get('symbol')
                and type(payload.get('market_asof')) is int and finished is not None
                and payload['market_asof'] <= finished <= min(as_of, cutoff) and row.created_at <= cutoff
                and payload.get('limitation') == 'NOT_INDEPENDENT_VALIDATION')
    if payload.get('observation_kind') in ('NO_SELECTION', 'SHADOW_STRATEGY'):
        report = row.get('outcome_report') or {}
        receipt = row.get('outcome_reflection') or {}
        reflection = receipt.get('reflection') or {}
        return (row.verification_status == 'PROVISIONAL' and receipt.get('verification_status') == 'PROVISIONAL'
                and bool(row.strategy_version_id) == (payload['observation_kind'] == 'SHADOW_STRATEGY')
                and report.get('strategy_version_id') == row.strategy_version_id
                and row.get('outcome_cutoff') is not None and row.get('reflected_at') is not None
                and row.outcome_cutoff <= row.reflected_at <= row.created_at <= min(as_of, cutoff)
                and report.get('market_source') == row.market_source and report.get('symbol') == row.symbol
                and (report.get('event_id') or report.get('plan_id')) == payload.get('target_id')
                and report.get('window_end') == row.outcome_cutoff // 60 * 60
                and receipt.get('outcome_hash') == payload.get('outcome_hash') == digest(report)
                and reflection.get('evidence_origin') == 'SHADOW' and reflection.get('lesson') == payload.get('finding')
                and digest(reflection) == payload.get('reflection_hash'))
    if row.research_state:
        dataset = (row.research_result or {}).get('dataset') or (row.research_result or {}).get('python_dataset') or {}
        closed = _epoch(row.research_finished)
        request = row.research_request or {}
        if payload.get('observation_kind') == 'CRYPTO_HOLDOUT':
            evidence = crypto_holdout_memory(row.research_result, request)
            return (row.research_state == 'COMPLETED' and closed is not None and closed <= as_of
                    and request.get('market_source') == row.market_source and request.get('symbol') == row.symbol
                    and evidence is not None and evidence['training_cutoff'] <= cutoff
                    and all(payload.get(key) == value for key, value in evidence.items())
                    and row.strategy_version_id == row.research_result['holdout']['strategy_version_id']
                    and ((evidence['outcome'] == 'REJECTED' and row.verification_status == 'PROVISIONAL')
                         or (evidence['outcome'] == 'SUPPORTED' and row.verification_status == 'SUPPORTED'
                             and row.verified_at is not None and row.verified_at <= as_of)))
        if payload.get('memory_layer') == 'LONG_TERM' and payload.get('market_type') == 'US_EQUITY':
            evidence = equity_holdout_memory_proof(row.research_result or {},request)
            return (row.research_state == 'COMPLETED' and closed is not None and closed <= as_of
                    and row.verification_status == 'SUPPORTED' and row.verified_at is not None and row.verified_at <= as_of
                    and evidence is not None and evidence['training_cutoff'] <= cutoff
                    and request.get('instrument_id') == payload.get('instrument_id')
                    and all(payload.get(key)==value for key,value in evidence.items()))
        if payload.get('research_quality'):
            from services.research_capabilities import research_quality_evidence
            if payload['research_quality'] != research_quality_evidence(row.research_result or {}):
                return False
        known_cutoff = dataset.get('training_cutoff')
        return (row.research_state in RESEARCH_STATES and closed is not None and closed <= as_of
                and request.get('market_source') == row.market_source and request.get('symbol') == row.symbol
                and isinstance(dataset.get('data_hash'), str) and dataset['data_hash'] == payload.get('dataset_hash')
                and type(known_cutoff) is int and known_cutoff <= cutoff and known_cutoff == payload.get('training_cutoff')
                and row.verification_status == 'PROVISIONAL')
    if row.evaluation_state:
        created = _epoch(row.evaluation_created)
        windows = payload.get('windows')
        ends = [window[-1] for window in windows.values() if isinstance(window, list) and len(window) == 2
                and type(window[-1]) is int] if isinstance(windows, dict) else []
        return (row.evaluation_state == 'SUPPORTED' and row.verification_status == 'SUPPORTED'
                and row.verified_at is not None and row.verified_at <= as_of
                and created is not None and created <= as_of and ends and max(ends) <= cutoff
                and all(payload.get(key) == row[key] for key in ('strategy_hash', 'dataset_hash', 'cost_model_hash')))
    return False


def research_memory_layer(row):
    """Only an independently supported validation record can enter long-term research memory."""
    if row.get('verification_status') == 'SUPPORTED':
        if row.get('evaluation_state') == 'SUPPORTED' and independent_research_report(row.get('evaluation_report') or {}):
            return 'LONG_TERM'
        crypto = crypto_holdout_memory(row.get('research_result') or {}, row.get('research_request') or {})
        if crypto and crypto['outcome'] == 'SUPPORTED':
            return 'LONG_TERM'
        if equity_holdout_memory_proof(row.get('research_result') or {},row.get('research_request') or {}):
            return 'LONG_TERM'
    # An executed training experiment or observed reflection is evidence, not an independently validated rule.
    return 'MEDIUM_TERM'


def _row_capability_ids(payload):
    ids = []
    for ref in (payload.get('capability_refs') or []):
        if isinstance(ref, dict) and ref.get('capability_id'):
            ids.append(ref['capability_id'])
    return list(dict.fromkeys(ids))


def research_memory_layers(items, proven_rows=()):
    groups = {}
    selected = {item['memory_id'] for item in items}
    selected_keys = set()
    for row in proven_rows:
        if row.id in selected and research_memory_layer(row) == 'LONG_TERM':
            if row.payload.get('strategy_hash'):
                selected_keys.add(('strategy_hash', row.payload['strategy_hash']))
            for cid in _row_capability_ids(row.payload):
                selected_keys.add(('capability_id', cid))
    for row in proven_rows:
        if research_memory_layer(row) != 'LONG_TERM':
            continue
        payload = row.payload
        window = (payload.get('windows') or {}).get('oos')
        if not isinstance(window, list) or len(window) != 2 or not all(type(v) is int for v in window) or window[0] >= window[1]:
            continue
        row_keys = []
        if payload.get('strategy_hash'):
            row_keys.append(('strategy_hash', payload['strategy_hash']))
        for cid in _row_capability_ids(payload):
            row_keys.append(('capability_id', cid))
        for key in row_keys:
            if key in selected_keys:
                groups.setdefault(key, []).append({'memory_id': row.id, 'evidence_ref': row.evidence_ref,
                    'content_hash': row.content_hash, 'window': window, 'gbrain_id': row.gbrain_id})
    distant = []
    for (kind, value), refs in groups.items():
        independent = []
        sources = set()
        for ref in sorted(refs, key=lambda item: (item['window'][1], item['window'][0])):
            if not ref['evidence_ref'] or ref['evidence_ref'] in sources:
                continue
            if not independent or ref['window'][0] >= independent[-1]['window'][1]:
                independent.append(ref)
                sources.add(ref['evidence_ref'])
        if len(independent) > 1:
            distant.append({'memory_layer': 'DISTANT_TERM', kind: value,
                'evidence_refs': independent, 'finding': 'Same method has multiple non-overlapping independently verified observation windows; review the individual outcomes before drawing conclusions.',
                'scope': 'REFERENCE_SYNTHESIS_ONLY', 'profitability_claim': False})
    return {'medium_term': [item['memory_id'] for item in items if item['memory_layer'] == 'MEDIUM_TERM'],
            'long_term': [item['memory_id'] for item in items if item['memory_layer'] == 'LONG_TERM'],
            'distant_term': distant}


def recall_linked_evidence(records, question, *, limit=16):
    """Rank only existing, proof-checked local evidence using visible remote facts.

    GBrain >= 0.60.623 can return private facts to its owner; newer releases
    also support a source-scoped private-facts grant. Trust returned visibility,
    not the server version or an old write receipt. Never widen visibility.
    """
    entities = {}
    for row in records:
        if row.gbrain_id and row.created_at >= MEMORY_SINCE:
            entities.setdefault(row.entity,set()).add(str(row.gbrain_id))
    if not entities:
        return {}, 'LOCAL_PROOF_ONLY', 'NOT_QUERIED'
    ranks = {}
    private_matches = False
    degraded = unavailable = False
    for entity, ids in entities.items():
        try:
            data = call_memory_tool('recall', {'query':question,'entity':entity,'limit':limit,
                                               'budget_policy':'facts_first'})
            facts = data.get('facts')
            if not isinstance(facts,list):
                raise MemoryUnavailable('GBRAIN_RECALL_INVALID')
            degraded = degraded or bool(data.get('facts_degraded') or data.get('search_degraded'))
            for fact in facts:
                if (isinstance(fact,dict) and (fact.get('source_id') or fact.get('sourceId'))==SOURCE
                        and fact.get('entity_slug')==entity and not (fact.get('expired_at') or fact.get('superseded_by'))
                        and type(fact.get('id')) in (str,int) and str(fact['id']) in ids):
                    ranks.setdefault(str(fact['id']),len(ranks))
                    private_matches |= fact.get('visibility') == 'private'
        except MemoryUnavailable:
            unavailable = True
    visibility = 'PRIVATE_MATCHED' if private_matches else 'NO_PRIVATE_MATCH_OBSERVED'
    if unavailable:
        return ranks, 'DEGRADED' if ranks else 'UNAVAILABLE', visibility
    if degraded:
        return ranks, 'DEGRADED', visibility
    # Do not claim that the remote record is missing or deleted: the private
    # fact may exist but the remote tool cannot return it.
    return ranks, 'AVAILABLE' if ranks else 'NO_VISIBLE_MATCHES', visibility


# Model-facing recall keeps complete evidence entries, never cuts a JSON object or source proof.
# UTF-8 serialized bytes are a deliberately conservative proxy, not provider-measured tokens.
def bounded_recall(result, proof, budget_tokens=7000):
    budget = min(9000, max(1000, int(budget_tokens)))
    items = result['items']
    macro = result.get('shared_macro', [])
    output = {**result, 'items': [], 'layers': {'medium_term': [], 'long_term': [], 'distant_term': []},
              **({'shared_macro': []} if 'shared_macro' in result else {}),
              'recall_budget': {'requested_tokens': budget, 'basis': 'CONSERVATIVE_SERIALIZED_UTF8_BYTES',
                                'omitted_items': len(items), 'omitted_macro': len(macro), 'omitted_syntheses': 0}}
    def fits():
        return len(json.dumps(output, ensure_ascii=False, separators=(',', ':'), default=str).encode()) <= budget - 64
    for item in items:
        layer = {'MEDIUM_TERM': 'medium_term', 'LONG_TERM': 'long_term'}.get(item.get('memory_layer'))
        output['items'].append(item)
        if layer:
            output['layers'][layer].append(item['memory_id'])
        if not fits():
            output['items'].pop()
            if layer:
                output['layers'][layer].pop()
    distant = research_memory_layers(output['items'], proof)['distant_term']
    for synthesis in distant:
        output['layers']['distant_term'].append(synthesis)
        if not fits():
            output['layers']['distant_term'].pop()
    for fact in macro:
        output['shared_macro'].append(fact)
        if not fits():
            output['shared_macro'].pop()
    output['recall_budget'].update(omitted_items=len(items)-len(output['items']),
        omitted_macro=len(macro)-len(output.get('shared_macro', [])),
        omitted_syntheses=len(result.get('layers', {}).get('distant_term', []))-len(output['layers']['distant_term']))
    if (items or macro) and not (output['items'] or output.get('shared_macro')):
        output['status'] = 'BUDGET_LIMITED'
    return output


def _evidence_rows(connection, params, versions=None):
    """One point-in-time scope for research and trading role recall."""
    return connection.execute(text('''
            SELECT memory.*, cycle.agent_key AS cycle_role, cycle.finished_at AS cycle_finished,
                   cycle.prompt_metadata->'memory_candidate' AS cycle_candidate, cycle.snapshot_id AS cycle_snapshot,
                   outcome.report AS outcome_report, outcome.cutoff AS outcome_cutoff,
                   reflection.payload AS outcome_reflection, reflection.available_at AS reflected_at, job.state AS research_state, job.finished_at AS research_finished,
                   job.request AS research_request, job.result AS research_result,
                   evaluation.state AS evaluation_state, evaluation.created_at AS evaluation_created, evaluation.report AS evaluation_report,
                   evaluation.strategy_hash, evaluation.dataset_hash, evaluation.cost_model_hash
            FROM adaptive_memory_records AS memory
            LEFT JOIN adaptive_strategy_research_jobs AS job
                ON memory.evidence_ref = 'research:' || job.id AND job.owner_id = :owner AND job.account_id = :account
            LEFT JOIN adaptive_strategy_validation_runs AS evaluation
                ON memory.evidence_ref = 'evaluation:' || evaluation.id AND evaluation.owner_id = :owner
                   AND evaluation.strategy_version_id = memory.strategy_version_id
            LEFT JOIN agent_runs cycle ON memory.evidence_ref LIKE 'cycle:%'
                AND cycle.run_id=substr(memory.evidence_ref,7) AND cycle.account_id=memory.account_id
                AND cycle.status='completed' AND cycle.prompt_metadata->>'memory_write_enabled'='true'
            LEFT JOIN adaptive_outcome_evaluations outcome ON memory.evidence_ref='outcome:'||outcome.id
                AND outcome.account_id=:account AND outcome.state='MATURED'
            LEFT JOIN adaptive_engine_events reflection ON reflection.event_key='outcome-reflection:'||outcome.id
                AND reflection.account_id=:account AND reflection.owner_id=:owner AND reflection.target_id=outcome.id
                AND reflection.event_type='REFLECTION_COMPLETED' AND reflection.symbol=memory.symbol
            WHERE memory.account_id = :account AND memory.engine_type = 'FACTOR_DRIVEN'
                AND memory.scope = 'ACCOUNT_PRIVATE' AND memory.symbol = :symbol AND memory.market_source = :source
                AND memory.created_at BETWEEN :memory_since AND :as_of AND (memory.revoked_at IS NULL OR memory.revoked_at > :as_of)
                AND (memory.expires_at IS NULL OR memory.expires_at > :as_of)
                AND memory.entity=:entity AND memory.evidence_ref <> :exclude
                AND (:research OR memory.strategy_version_id=ANY(:versions)
                     OR (memory.strategy_version_id IS NULL AND (outcome.id IS NOT NULL OR job.id IS NOT NULL)))
            ORDER BY memory.created_at DESC, memory.id
        '''), dict(params, memory_since=MEMORY_SINCE, research=versions is None, versions=list(versions or ()),
                      entity=_adaptive_entity(params['account']))).mappings().all()

def evidence_context(row):
    report = row.get('evaluation_report') or (row.get('research_result') or {}).get('report') or {}
    independence = report.get('validation_independence') or {}
    return {'origin': row.get('evidence_origin'), 'out_of_sample': report.get('out_of_sample'),
            'independent': independence.get('independent'), 'selection_consumed': independence.get('selection_consumed'),
            'scope': row.get('scope'), 'available_at': max(row.created_at, row.verified_at or 0),
            'counter_evidence': [str(value)[:180] for value in (row.payload.get('counter_evidence') or [])[:3]],
            'review_condition': (row.payload.get('proposed_research') or row.payload.get('invalidation') or '')[:300],
            **({'usage': 'MARKET_OBSERVATION_ONLY', 'independent': False, 'window': row.payload.get('window'),
                'limitation': row.payload.get('limitation')} if row.evidence_ref.startswith('outcome:') else {}),
            **({'usage': 'RESEARCH_HYPOTHESIS_ONLY', 'independent': False, 'role': row.payload.get('role'),
                'source_decision': row.payload.get('memory_usage', [])} if row.evidence_ref.startswith('cycle:') else {})}


def recall_research_memory(owner_id, account_id, symbol, source, *, as_of, training_cutoff,
                           exclude_job_id=None, limit=5, topic=None, factors=(), question=None, budget_tokens=7000):
    as_of = min(as_of, int(time.time()))
    training_cutoff = min(training_cutoff, as_of)
    params = {'owner': owner_id, 'account': account_id, 'symbol': symbol, 'source': source, 'as_of': as_of,
              'exclude': f'research:{exclude_job_id}' if exclude_job_id else ''}
    empty = {'purpose': 'research', 'knowledge_asof': as_of, 'training_cutoff': training_cutoff,
             'items': [], 'remote': 'DISABLED', 'source': SOURCE, 'usage': 'NON_TRADING_EVIDENCE'}
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        require_owned_account(account_id, owner_id, connection=connection)
        if not _permission(connection, account_id, 'research', 'read'):
            return {**empty, 'status': 'DISABLED'}
        rows = _evidence_rows(connection, params)
    proof = current_findings([row for row in rows if row.memory_type in MEMORY_TYPES and _proof(row, as_of, training_cutoff)])
    if not proof:
        return {**empty, 'remote': 'LOCAL_PROOF_REQUIRED', 'status': 'EMPTY'}
    question = ' '.join(filter(None, (symbol, source, topic or '', *tuple(factors), question or '', 'research evidence findings')))
    ranks, remote, visibility = recall_linked_evidence(proof,question)
    names = {str(name).casefold() for name in factors}
    def rank(row):
        request = row.research_request or {}
        saved_topic = request.get('topic_key') or request.get('family') or row.payload.get('topic_key')
        overlap = len(names & {str(name).casefold() for name in (request.get('factors') or [])})
        return (-int(bool(topic and topic == saved_topic)), -overlap, ranks.get(str(row.gbrain_id), len(ranks)),
                -row.created_at, row.id)
    items = []
    identities = set()
    for row in distinct_observations(sorted(proof, key=rank)):
        failure = row.payload.get('execution_failure') or {}
        identity = (('execution_failure',failure.get('kind'),failure.get('error_code')) if failure
                    else (row.content_hash, row.evidence_ref))
        if identity in identities:
            continue
        identities.add(identity)
        items.append({'memory_id': row.id, 'gbrain_id': row.gbrain_id, 'type': row.memory_type,
                      'finding': _compact_finding(row.payload), 'verification_status': row.verification_status,
                      'memory_layer': research_memory_layer(row), 'evidence': evidence_context(row),
                      'evidence_ref': row.evidence_ref, 'content_hash': row.content_hash,
                      'knowledge_available_at': row.created_at,
                      **({key:row.payload[key] for key in ('script_versions','source_failures','capability_refs','research_quality','execution_failure') if row.payload.get(key)})})
        if len(items) >= min(8, max(1, limit)):
            break
    return bounded_recall({**empty, 'status': 'AVAILABLE', 'items': items, 'remote': remote,
            'layers': research_memory_layers(items,proof),
            'remote_visibility':visibility, 'evidence_source':'LOCAL_VERIFIED_EVIDENCE'}, proof, budget_tokens)


def _equity_memory_entity(owner_id, account_id, role, instrument_id):
    return f'quant/equity/owner-{owner_id}/account-{account_id}/{role}/{digest(instrument_id)[:24]}'


def recall_equity_memory(owner_id, account_id, role, instrument_id, *, as_of, training_cutoff, limit=5, question=None, budget_tokens=7000):
    as_of = min(as_of, int(time.time()))
    training_cutoff = min(training_cutoff, as_of)
    roles = ['research', 'reflection'] if role in ('analysis', 'decision') else [role]
    if role == 'research':
        roles.extend(['analysis', 'decision'])
    entities = [_equity_memory_entity(owner_id, account_id, key, instrument_id) for key in roles]
    args = {'owner': owner_id, 'account': account_id, 'roles': roles, 'entities': entities, 'asof': as_of,
            'instrument': instrument_id, 'role': role}
    empty = {'market_type': 'US_EQUITY', 'account_id': account_id, 'role': role, 'instrument_id': instrument_id,
             'knowledge_asof': as_of, 'training_cutoff': training_cutoff, 'items': [], 'shared_macro': []}
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        require_owned_account(account_id, owner_id, connection=connection, market_type='US_EQUITY')
        require_market_instrument('US_EQUITY', instrument_id, connection=connection)
        if not _permission(connection, account_id, role, 'read', market_type='US_EQUITY'):
            return {**empty, 'status': 'DISABLED'}
        rows = connection.execute(text("""
            SELECT m.*, cycle.agent_key AS cycle_role, cycle.finished_at AS cycle_finished,
                   cycle.prompt_metadata->'memory_candidate' AS cycle_candidate, cycle.snapshot_id AS cycle_snapshot,
                   j.state AS research_state, j.finished_at AS research_finished,
                   j.request AS research_request, j.result AS research_result, NULL AS evaluation_state,
                   e.payload AS reflection_evidence, e.available_at AS reflection_available_at,
                   row_to_json(p) AS reflection_plan
            FROM adaptive_memory_records m
            LEFT JOIN agent_runs cycle ON m.evidence_ref LIKE 'cycle:%'
                AND cycle.run_id=substr(m.evidence_ref,7) AND cycle.account_id=m.account_id
                AND cycle.status='completed' AND cycle.prompt_metadata->>'memory_write_enabled'='true'
            LEFT JOIN adaptive_strategy_research_jobs j ON m.evidence_ref = 'research:' || j.id
                AND j.account_id = :account AND j.owner_id = :owner
            LEFT JOIN adaptive_engine_events e ON m.evidence_ref = 'equity-reflection:' || e.id
                AND e.account_id = :account AND e.owner_id = :owner
                AND e.event_type = 'REFLECTION_COMPLETED' AND e.event_key LIKE 'equity-shadow-reflection:%'
                AND e.target_type = 'plan'
            LEFT JOIN adaptive_trading_plans p ON p.id = e.target_id AND p.account_id = e.account_id
                AND p.market_type = 'US_EQUITY' AND p.execution_mode = 'SHADOW' AND p.state = 'CLOSED'
            WHERE m.account_id = :account AND m.entity = ANY(:entities) AND m.scope = 'ACCOUNT_PRIVATE'
                AND m.payload->>'instrument_id' = :instrument AND m.payload->>'market_type' = 'US_EQUITY'
                AND m.payload->>'role' = ANY(:roles) AND (j.id IS NOT NULL OR e.id IS NOT NULL OR cycle.run_id IS NOT NULL)
                AND m.created_at BETWEEN :memory_since AND :asof AND (m.revoked_at IS NULL OR m.revoked_at > :asof)
                AND (m.expires_at IS NULL OR m.expires_at > :asof)
            ORDER BY m.created_at DESC, m.id
        """), dict(args, memory_since=MEMORY_SINCE)).mappings().all()
        macro = connection.execute(text("""
            SELECT id, available_at, facts FROM macro_digest_versions
            WHERE owner_id = :owner AND available_at BETWEEN :memory_since AND :asof
            ORDER BY available_at DESC, id DESC LIMIT 1
        """), dict(args, memory_since=MEMORY_SINCE)).mappings().one_or_none()
    if macro:
        empty['shared_macro'] = [{'digest_id': macro.id, **fact} for fact in macro.facts
                                 if fact.get('symbols') == ['_MACRO']
                                 and fact.get('available_at') is not None and fact['available_at'] <= as_of]
    proof = [row for row in rows if
             (row.payload.get('role') == 'research' and (row.research_request or {}).get('instrument_id') == instrument_id
              and _proof(row, as_of, training_cutoff))
             or (role == 'research' and row.evidence_ref.startswith('cycle:') and _proof(row, as_of, training_cutoff))
             or (row.payload.get('role') == 'reflection' and row.reflection_available_at is not None
                 and row.reflection_available_at <= training_cutoff
                 and _equity_reflection_proof(row.payload, row.reflection_evidence, instrument_id, row.reflection_plan)
                 and digest(row.payload) == row.content_hash)]
    ranks, remote, visibility = recall_linked_evidence(proof,question or 'Prior evidence for this equity instrument')
    ordered = sorted(proof, key=lambda row: (ranks.get(str(row.gbrain_id), len(ranks)), -row.created_at, row.id))
    items = [{'memory_id': row.id, 'gbrain_id': row.gbrain_id, 'type': row.memory_type,
              'finding': row.payload['finding'][:600], 'evidence_ref': row.evidence_ref,
              'content_hash': row.content_hash, 'evidence': evidence_context(row),
              'verification_status': row.verification_status, 'knowledge_available_at': row.created_at,
              'memory_layer': research_memory_layer(row),
              **({key:row.payload[key] for key in ('script_versions','source_failures','capability_refs') if row.payload.get(key)})}
             for row in ordered[:limit]]
    return bounded_recall({**empty, 'status': 'AVAILABLE' if items or empty['shared_macro'] else 'EMPTY',
            'remote': remote, 'items': items, 'layers':research_memory_layers(items,proof),
            'remote_visibility':visibility, 'evidence_source':'LOCAL_VERIFIED_EVIDENCE'}, proof, budget_tokens)


def _legacy_mappings_in_connection(connection, owner_id, account_id, *, limit=200):
    args = {'owner': owner_id, 'account': account_id, 'limit': limit}
    identities = account_memory_identities(owner_id, account_id)
    now = int(time.time())
    mappings = []

    adaptive_rows = connection.execute(text('''
        SELECT m.id, m.entity, m.engine_type, m.evidence_ref, m.content_hash, m.gbrain_id,
               m.revoked_at, m.expires_at,
               rem.id AS remember_id, rem.status AS remember_status, rem.attempts AS remember_attempts,
               rem.payload ->> 'source_id' AS remember_source_id,
               rem.payload -> 'delivery_receipt' ->> 'memory_id' AS remember_remote_id,
               fgt.id AS forget_id, fgt.status AS forget_status, fgt.error_code AS forget_error,
               fgt.payload ->> 'identity_proof' AS forget_identity_proof,
               fgt.payload -> 'delivery_receipt' ->> 'confirmation' AS forget_confirmation
        FROM adaptive_memory_records AS m
        LEFT JOIN LATERAL (
            SELECT id, status, attempts, payload FROM pending_memory_receipts
            WHERE account_id = :account AND operation = 'adaptive_remember'
              AND payload ->> 'adaptive_memory_id' = m.id
            ORDER BY updated_at DESC, id DESC LIMIT 1
        ) AS rem ON true
        LEFT JOIN LATERAL (
            SELECT id, status, error_code, payload FROM pending_memory_receipts
            WHERE account_id = :account AND operation = 'adaptive_forget'
              AND payload ->> 'adaptive_memory_id' = m.id
            ORDER BY updated_at DESC, id DESC LIMIT 1
        ) AS fgt ON true
        WHERE m.account_id = :account
        ORDER BY m.created_at DESC, m.id LIMIT :limit
    '''), args).mappings().all()
    for row in adaptive_rows:
        remote_id = row['gbrain_id'] or row['remember_remote_id']
        recorded_source = row['remember_source_id']
        if row['forget_status'] == 'succeeded' and row['forget_confirmation'] in (
                'REMOTE_FORGET_COMMITTED', 'LOCAL_ONLY_NO_DELIVERY_ATTEMPT'):
            identity_status = 'revoked_confirmed'
            action = 'revoked_confirmed'
        elif not remote_id:
            if (row['remember_attempts'] or 0) > 0:
                identity_status = 'remote_id_unverified'
                action = 'reconcile_before_cleanup'
            else:
                identity_status = 'local_only'
                action = 'local_only'
        elif recorded_source == SOURCE or row['forget_identity_proof'] == 'DEFAULT_RECALL_MATCHED_LEGACY_FACT':
            identity_status = 'recorded_default'
            action = 'verify_then_revoke' if row['revoked_at'] is not None else 'retain_in_default'
        elif recorded_source and recorded_source != SOURCE:
            identity_status = 'retired_source'
            action = 'retire_only'
        else:
            identity_status = 'legacy_default_requires_content_proof'
            action = 'verify_then_revoke' if row['revoked_at'] is not None else 'retain_in_default'
        local_status = 'revoked' if row['revoked_at'] is not None else (
            'expired' if row['expires_at'] is not None and row['expires_at'] <= now else 'verified_present')
        mappings.append({
            'mapping_id': f'adaptive:{row["id"]}',
            'origin_family': 'adaptive_private',
            'original_source': recorded_source,
            'original_entity': row['entity'],
            'remote_id': remote_id,
            'local_record_id': row['id'],
            'local_evidence_ref': row['evidence_ref'],
            'local_evidence_status': local_status,
            'receipt_id': row['forget_id'] or row['remember_id'],
            'receipt_operation': 'adaptive_forget' if row['forget_id'] else ('adaptive_remember' if row['remember_id'] else None),
            'receipt_status': row['forget_status'] or row['remember_status'],
            'receipt_confirmation': row['forget_confirmation'] or row['forget_identity_proof'],
            'receipt_error': row['forget_error'],
            'identity_status': identity_status,
            'consolidation_target': {'source_id': SOURCE, 'entity': row['entity'], 'action': action},
        })

    retired_rows = connection.execute(text('''
        SELECT pub.id, pub.idempotency_key, pub.status, pub.attempts, pub.error_code,
               pub.payload ->> 'adaptive_memory_id' AS local_memory_id,
               COALESCE(pub.payload ->> 'index_source', pub.payload ->> 'source_id') AS index_source,
               pub.payload -> 'delivery_receipt' ->> 'memory_id' AS remote_id,
               m.entity AS local_entity, m.evidence_ref, m.revoked_at,
               w.id AS withdraw_id, w.status AS withdraw_status, w.error_code AS withdraw_error,
               w.payload ->> 'fact_id' AS withdraw_fact_id,
               w.payload -> 'delivery_receipt' ->> 'confirmation' AS withdraw_confirmation
        FROM pending_memory_receipts AS pub
        LEFT JOIN adaptive_memory_records AS m
            ON m.account_id = pub.account_id AND m.id = pub.payload ->> 'adaptive_memory_id'
        LEFT JOIN pending_memory_receipts AS w
            ON w.account_id = pub.account_id AND w.operation = 'adaptive_index_forget'
           AND w.idempotency_key = 'adaptive-index-forget:' || (pub.payload ->> 'adaptive_memory_id')
        WHERE pub.account_id = :account AND pub.operation = 'adaptive_index_remember'
        ORDER BY pub.updated_at DESC, pub.id DESC LIMIT :limit
    '''), args).mappings().all()
    for row in retired_rows:
        remote_id = row['remote_id'] or row['withdraw_fact_id']
        if row['withdraw_status'] == 'succeeded' and row['withdraw_confirmation'] == 'RETIRED_INDEX_FORGET_COMMITTED':
            identity_status = 'retired_source_confirmed_withdrawn'
            action = 'retired_withdrawn'
        elif row['status'] == 'succeeded' and remote_id:
            identity_status = 'retired_source_published'
            action = 'retire_index_only'
        elif row['status'] == 'cancelled' and (row['attempts'] or 0) == 0:
            identity_status = 'retired_source_cancelled'
            action = 'local_only'
        elif (row['attempts'] or 0) > 0 and not remote_id:
            identity_status = 'retired_source_unverified'
            action = 'reconcile_before_cleanup'
        else:
            identity_status = 'retired_source_pending'
            action = 'retire_index_only'
        local_status = ('local_record_missing' if row['evidence_ref'] is None else
                        'linked_revoked' if row['revoked_at'] is not None else 'linked_active')
        mappings.append({
            'mapping_id': f'retired_index:{row["id"]}',
            'origin_family': 'retired_research_index',
            'original_source': row['index_source'] or RETIRED_INDEX_SOURCE,
            'original_entity': identities['retired_index_entity'],
            'remote_id': remote_id,
            'local_record_id': row['local_memory_id'],
            'local_evidence_ref': row['evidence_ref'] or row['idempotency_key'],
            'local_evidence_status': local_status,
            'receipt_id': row['withdraw_id'] or row['id'],
            'receipt_operation': 'adaptive_index_forget' if row['withdraw_id'] else 'adaptive_index_remember',
            'receipt_status': row['withdraw_status'] or row['status'],
            'receipt_confirmation': row['withdraw_confirmation'],
            'receipt_error': row['withdraw_error'] or row['error_code'],
            'identity_status': identity_status,
            'consolidation_target': {
                'source_id': SOURCE,
                'entity': row['local_entity'] or identities['adaptive_entity'],
                'action': action,
            },
        })

    classic_rows = connection.execute(text('''
        SELECT p.id, p.idempotency_key, p.operation, p.status, p.attempts, p.error_code,
               p.payload ->> 'source_id' AS source_id,
               COALESCE(p.payload -> 'delivery_receipt' ->> 'memory_id', p.payload ->> 'memory_id') AS remote_id,
               p.payload -> 'provenance' ->> 'trade_id' AS trade_id,
               p.payload -> 'provenance' ->> 'reflection_run_id' AS reflection_run_id,
               p.payload -> 'provenance' ->> 'source' AS provenance_source,
               p.payload -> 'verification' ->> 'task_id' AS validation_task_id,
               e.id AS episode_id,
               fgt.id AS forget_id, fgt.status AS forget_status, fgt.error_code AS forget_error,
               fgt.payload -> 'delivery_receipt' ->> 'confirmation' AS forget_confirmation
        FROM pending_memory_receipts AS p
        LEFT JOIN reflection_episodes AS e
            ON e.account_id = p.account_id AND e.trade_id = p.payload -> 'provenance' ->> 'trade_id'
           AND (p.payload -> 'provenance' ->> 'reflection_run_id' IS NULL
                OR e.reflection_run_id = p.payload -> 'provenance' ->> 'reflection_run_id')
        LEFT JOIN pending_memory_receipts AS fgt
            ON fgt.account_id = p.account_id AND fgt.operation = 'adaptive_forget'
           AND fgt.idempotency_key = 'classic-forget:' || p.account_id || ':' ||
               COALESCE(p.payload -> 'delivery_receipt' ->> 'memory_id', p.payload ->> 'memory_id', '')
        WHERE p.account_id = :account
          AND p.operation IN ('remember_trade_lesson', 'remember_pattern', 'correct_memory', 'withdraw_memory')
        ORDER BY p.updated_at DESC, p.id DESC LIMIT :limit
    '''), args).mappings().all()
    for row in classic_rows:
        remote_id = row['remote_id']
        if row['forget_status'] == 'succeeded' and row['forget_confirmation'] == 'REMOTE_FORGET_COMMITTED':
            identity_status = 'revoked_confirmed'
            action = 'revoked_confirmed'
        elif not remote_id:
            if (row['attempts'] or 0) > 0:
                identity_status = 'remote_id_unverified'
                action = 'reconcile_before_cleanup'
            else:
                identity_status = 'local_only'
                action = 'local_only'
        elif row['source_id'] == SOURCE:
            identity_status = 'recorded_default'
            action = 'retain_in_default'
        else:
            identity_status = 'legacy_default_requires_content_proof'
            action = 'retain_in_default'
        if row['episode_id']:
            local_record_id = row['episode_id']
            local_evidence_ref = f'trade:{row["trade_id"]}' if row['trade_id'] else row['idempotency_key']
            local_status = 'episode_linked'
        elif row['validation_task_id']:
            local_record_id = row['validation_task_id']
            local_evidence_ref = f'validation:{row["validation_task_id"]}'
            local_status = 'validation_linked'
        elif row['provenance_source'] == 'manual':
            local_record_id = row['id']
            local_evidence_ref = row['idempotency_key']
            local_status = 'manual_entry'
        else:
            local_record_id = row['id']
            local_evidence_ref = row['idempotency_key']
            local_status = 'receipt_only'
        mappings.append({
            'mapping_id': f'classic:{row["id"]}',
            'origin_family': 'classic_reflection',
            'original_source': row['source_id'],
            'original_entity': identities['classic_entity'],
            'remote_id': remote_id,
            'local_record_id': local_record_id,
            'local_evidence_ref': local_evidence_ref,
            'local_evidence_status': local_status,
            'receipt_id': row['forget_id'] or row['id'],
            'receipt_operation': 'adaptive_forget' if row['forget_id'] else row['operation'],
            'receipt_status': row['forget_status'] or row['status'],
            'receipt_confirmation': row['forget_confirmation'],
            'receipt_error': row['forget_error'] or row['error_code'],
            'identity_status': identity_status,
            'consolidation_target': {'source_id': SOURCE, 'entity': identities['classic_entity'], 'action': action},
        })

    ecosystem_rows = connection.execute(text('''
        SELECT o.id, o.fact_key, o.state, o.attempts,
               o.payload ->> 'digest_id' AS digest_id,
               o.receipt ->> 'memory_id' AS remote_id,
               o.receipt ->> 'source_id' AS source_id,
               o.receipt ->> 'entity' AS entity,
               o.receipt ->> 'producer' AS producer,
               o.receipt ->> 'confirmation' AS confirmation,
               o.receipt ->> 'error_code' AS error_code,
               d.id AS matched_digest_id
        FROM ecosystem_memory_outbox AS o
        LEFT JOIN macro_digest_versions AS d
            ON d.id = o.payload ->> 'digest_id' AND d.owner_id = o.owner_id
        WHERE o.owner_id = :owner AND o.account_id = :account
        ORDER BY o.id DESC LIMIT :limit
    '''), args).mappings().all()
    for row in ecosystem_rows:
        remote_id = row['remote_id']
        origin_entity = row['entity'] or (
            identities['ecosystem_entities'][0] if row['producer'] == 'OpenMausBot'
            else identities['ecosystem_entities'][1]
        )
        if row['state'] == 'FORGOTTEN' and row['confirmation'] == 'REMOTE_FORGET_COMMITTED':
            identity_status = 'revoked_confirmed'
            action = 'revoked_confirmed'
        elif row['state'] == 'CANCELLED' and (row['attempts'] or 0) == 0 and not remote_id:
            identity_status = 'local_only'
            action = 'local_only'
        elif not remote_id:
            if (row['attempts'] or 0) > 0:
                identity_status = 'remote_id_unverified'
                action = 'reconcile_before_cleanup'
            else:
                identity_status = 'local_only'
                action = 'local_only'
        elif row['source_id'] == SOURCE:
            identity_status = 'recorded_default'
            action = 'retain_in_default'
        else:
            identity_status = 'legacy_default_requires_content_proof'
            action = 'retain_in_default'
        mappings.append({
            'mapping_id': f'ecosystem:{row["id"]}',
            'origin_family': 'ecosystem_macro',
            'original_source': row['source_id'],
            'original_entity': origin_entity,
            'remote_id': remote_id,
            'local_record_id': row['id'],
            'local_evidence_ref': row['fact_key'],
            'local_evidence_status': 'digest_linked' if row['matched_digest_id'] else 'outbox_only',
            'receipt_id': row['id'],
            'receipt_operation': 'ecosystem_macro_outbox',
            'receipt_status': row['state'],
            'receipt_confirmation': row['confirmation'],
            'receipt_error': row['error_code'],
            'identity_status': identity_status,
            'consolidation_target': {'source_id': SOURCE, 'entity': identities['ecosystem_entities'][0], 'action': action},
        })

    by_family = {}
    by_status = {}
    for item in mappings:
        by_family[item['origin_family']] = by_family.get(item['origin_family'], 0) + 1
        by_status[item['identity_status']] = by_status.get(item['identity_status'], 0) + 1
    summary = {
        'total': len(mappings),
        'by_family': by_family,
        'by_identity_status': by_status,
        'retired_index_published': by_status.get('retired_source_published', 0),
        'unverified_remote_ids': by_status.get('remote_id_unverified', 0) + by_status.get('retired_source_unverified', 0),
    }
    return {'identities': identities, 'summary': summary, 'items': mappings}


def read_legacy_memory_mappings(owner_id, account_id, *, connection=None, limit=200):
    """Map legacy sources, remote IDs, entities, local evidence and default consolidation targets."""
    if connection is not None:
        require_owned_account(account_id, owner_id, connection=connection)
        return _legacy_mappings_in_connection(connection, owner_id, account_id, limit=limit)
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as conn:
        require_owned_account(account_id, owner_id, connection=conn)
        return _legacy_mappings_in_connection(conn, owner_id, account_id, limit=limit)


def history_memory_classification(row, now):
    """History classification is evidence metadata, not a trading eligibility decision."""
    if row.created_at < MEMORY_SINCE:
        return None, 'BEFORE_MEMORY_RESET'
    if row.revoked_at is not None:
        return None, 'REVOKED'
    if row.expires_at is not None and row.expires_at <= now:
        return None, 'EXPIRED'
    if row.created_at > now:
        return None, 'NOT_YET_AVAILABLE'
    if row.research_state or row.evaluation_state or (row.payload or {}).get('observation_kind') in ('NO_SELECTION', 'SHADOW_STRATEGY', 'ROLE_HYPOTHESIS'):
        if row.memory_type in MEMORY_TYPES and _proof(row, now, now):
            return research_memory_layer(row), 'CURRENT'
        return None, 'EVIDENCE_UNCONFIRMED'
    # Reflection/outcome history is retained with original source and receipt. It is
    # not promoted by a label; the specific reflection recall path proves eligibility.
    return None, 'HISTORICAL_OBSERVATION' if row.evidence_ref.startswith(('outcome:', 'reflection:', 'equity-reflection:')) else 'EVIDENCE_UNCONFIRMED'


def read_quant_memory_history(owner_id, account_id, *, memory_id=None, limit=60, offset=0, records_only=False):
    now = int(time.time())
    params = {'account': account_id, 'owner': owner_id, 'memory_id': memory_id or '', 'limit': limit + int(records_only), 'offset': offset, 'now': now}
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        market = require_owned_account(account_id, owner_id, connection=connection, market_type=None)
        records = connection.execute(text('''
            SELECT memory.id, memory.entity, memory.scope, memory.strategy_version_id, cycle.agent_key AS cycle_role, cycle.finished_at AS cycle_finished,
                   cycle.prompt_metadata->'memory_candidate' AS cycle_candidate, cycle.snapshot_id AS cycle_snapshot,
                   outcome.report AS outcome_report, outcome.cutoff AS outcome_cutoff,
                   reflection.payload AS outcome_reflection, reflection.available_at AS reflected_at,
                   memory.engine_type, memory.memory_type, memory.symbol, memory.market_source,
                   memory.evidence_ref, memory.evidence_origin, memory.verification_status, memory.content_hash,
                   memory.created_at, memory.verified_at, memory.revoked_at, memory.expires_at, memory.gbrain_id,
                   memory.payload ->> 'finding' AS finding, receipt.id AS receipt_id,
                   memory.payload, job.state AS research_state, job.finished_at AS research_finished,
                   job.request AS research_request, job.result AS research_result,
                   evaluation.state AS evaluation_state, evaluation.created_at AS evaluation_created,
                   evaluation.report AS evaluation_report, evaluation.strategy_hash, evaluation.dataset_hash, evaluation.cost_model_hash,
                   receipt.status AS receipt_status, receipt.error_code AS receipt_error,receipt.operation AS receipt_operation,
                   receipt.payload -> 'delivery_receipt' ->> 'received_at' AS receipt_delivered_at
            FROM adaptive_memory_records AS memory
            LEFT JOIN agent_runs cycle ON memory.evidence_ref LIKE 'cycle:%'
                AND cycle.run_id=substr(memory.evidence_ref,7) AND cycle.account_id=memory.account_id
                AND cycle.status='completed' AND cycle.prompt_metadata->>'memory_write_enabled'='true'
            LEFT JOIN adaptive_outcome_evaluations outcome ON memory.evidence_ref='outcome:'||outcome.id
                AND outcome.account_id=:account AND outcome.state='MATURED'
            LEFT JOIN adaptive_engine_events reflection ON reflection.event_key='outcome-reflection:'||outcome.id
                AND reflection.account_id=:account AND reflection.owner_id=:owner AND reflection.target_id=outcome.id
                AND reflection.event_type='REFLECTION_COMPLETED' AND reflection.symbol=memory.symbol
            LEFT JOIN adaptive_strategy_research_jobs job ON memory.evidence_ref='research:'||job.id
                AND job.account_id=:account AND job.owner_id=:owner
            LEFT JOIN adaptive_strategy_validation_runs evaluation ON memory.evidence_ref='evaluation:'||evaluation.id
                AND evaluation.owner_id=:owner AND evaluation.strategy_version_id=memory.strategy_version_id
            LEFT JOIN LATERAL (
                SELECT id, status, error_code, payload, operation FROM pending_memory_receipts
                WHERE account_id = :account AND payload ->> 'adaptive_memory_id' = memory.id
                ORDER BY (operation='adaptive_forget') DESC,updated_at DESC, id DESC LIMIT 1
            ) AS receipt ON true
            WHERE memory.account_id = :account AND (:memory_id = '' OR memory.id = :memory_id)
            ORDER BY memory.created_at DESC, memory.id LIMIT :limit OFFSET :offset
        '''), params).mappings().all()
        if records_only:
            items = []
            for row in records[:limit]:
                layer, lifecycle = history_memory_classification(row, now)
                finding = row.finding or ''
                item = {key: row[key] for key in ('id', 'memory_type', 'symbol', 'market_source',
                    'evidence_ref', 'verification_status', 'created_at', 'gbrain_id', 'receipt_status')}
                item.update(memory_layer=layer, lifecycle_status=lifecycle, finding=finding[:400],
                            finding_truncated=len(finding) > 400)
                items.append(item)
            return {'market_type': market, 'view': 'records', 'items': items, 'limit': limit, 'offset': offset,
                    'has_more': len(records) > limit, 'next_offset': offset + limit if len(records) > limit else None,
                    'detail': 'Use memory_id for original record and evidence. This is an inventory, not recall.'}
        episodes = connection.execute(text('''
            SELECT e.id, e.trade_id, e.symbol, e.market_source, e.status, e.reflection_run_id, e.created_at, e.closed_at, e.error_code,
                   e.reflection->>'memory_candidate' AS memory_candidate, r.status AS run_status,
                   COALESCE(native_receipt.id,classic_receipt.id) AS memory_receipt_id,
                   COALESCE(native_receipt.status,classic_receipt.status) AS memory_receipt_status,
                   COALESCE(native_receipt.remote_id,classic_receipt.remote_id) AS memory_remote_id
            FROM reflection_episodes e
            LEFT JOIN agent_runs r ON r.run_id=e.reflection_run_id AND r.account_id=e.account_id AND r.agent_key='reflection'
            LEFT JOIN LATERAL (
                SELECT p.id,p.status,m.gbrain_id AS remote_id
                FROM adaptive_memory_records m JOIN pending_memory_receipts p
                    ON p.account_id=m.account_id AND p.payload->>'adaptive_memory_id'=m.id AND p.operation='adaptive_remember'
                WHERE m.account_id=e.account_id AND m.evidence_ref='reflection:'||e.id
                ORDER BY p.updated_at DESC,p.id DESC LIMIT 1
            ) native_receipt ON true
            LEFT JOIN LATERAL (
                SELECT p.id,p.status,COALESCE(p.payload->'delivery_receipt'->>'memory_id',p.payload->>'memory_id') AS remote_id
                FROM pending_memory_receipts p WHERE p.account_id=e.account_id AND p.operation='remember_trade_lesson'
                    AND p.idempotency_key=e.account_id||':'||e.trade_id||':'||e.reflection_run_id||':'||'remember_trade_lesson'
                ORDER BY p.updated_at DESC,p.id DESC LIMIT 1
            ) classic_receipt ON true
            WHERE e.account_id=:account ORDER BY e.created_at DESC,e.id DESC LIMIT :limit
        '''), params).mappings().all() if memory_id is None else []
        old_receipts = connection.execute(text('''
            SELECT id, operation, status, error_code, updated_at,
                   COALESCE(payload -> 'delivery_receipt' ->> 'memory_id', payload ->> 'memory_id') AS memory_id,
                   payload -> 'delivery_receipt' ->> 'received_at' AS delivered_at,
                   payload -> 'provenance' ->> 'trade_id' AS trade_id,
                   COALESCE(payload->>'source_id',payload->>'index_source') AS source_id,
                   payload->>'adaptive_memory_id' AS local_memory_id,
                   payload->'delivery_receipt'->>'confirmation' AS confirmation,
                   CASE WHEN payload->>'legacy_receipt_adopted'='true' AND payload->>'identity_proof' IS NULL THEN 'source_unverified'
                        WHEN COALESCE(payload->>'source_id',payload->>'index_source')='default' THEN 'recorded_default'
                        WHEN COALESCE(payload->>'source_id',payload->>'index_source') IS NOT NULL THEN 'retired_source'
                        ELSE 'source_unverified' END AS identity_status
            FROM pending_memory_receipts WHERE account_id = :account AND operation IN ('remember_trade_lesson','remember_pattern','adaptive_forget','adaptive_index_remember','adaptive_index_forget')
            ORDER BY updated_at DESC, id DESC LIMIT :limit
        '''), params).mappings().all() if memory_id is None else []
        outcomes = connection.execute(text('''
            SELECT outcome.id, outcome.target_id, outcome.cutoff, outcome.horizon_seconds,
                   event.symbol, event.available_at, outcome.report->>'interpretation' AS interpretation
            FROM adaptive_outcome_evaluations AS outcome
            JOIN adaptive_engine_events AS event ON event.target_id = outcome.id
                AND event.account_id = outcome.account_id AND event.owner_id = :owner
                AND event.target_type = 'outcome' AND event.event_type IN ('OUTCOME_MATURED', 'COUNTERFACTUAL_OUTCOME_MATURED')
                AND event.available_at >= outcome.cutoff AND event.payload::jsonb = outcome.report::jsonb
            WHERE outcome.account_id = :account AND outcome.state = 'MATURED' AND outcome.report->>'evidence_origin' = 'SHADOW'
                AND event.available_at <= :now
            ORDER BY event.available_at DESC, outcome.id LIMIT :limit
        '''), {**params, 'owner': owner_id, 'now': int(time.time())}).mappings().all() if memory_id is None else []
        legacy = _legacy_mappings_in_connection(connection, owner_id, account_id, limit=limit) if memory_id is None else None
    # Classify against current, owned source evidence rather than legacy SUPPORTED labels.
    # Do not return the full research reports or use these history summaries as trading instructions.
    items, groups = [], {}
    hidden = {'payload','research_state','research_finished','research_request','research_result',
              'evaluation_state','evaluation_created','evaluation_report','strategy_hash','dataset_hash','cost_model_hash'}
    for row in records:
        item = {key:value for key,value in row.items() if key not in hidden}
        layer, lifecycle = history_memory_classification(row, now)
        item.update(memory_layer=layer, lifecycle_status=lifecycle)
        items.append(item)
        if layer and lifecycle == 'CURRENT':
            scope = (row.entity,row.symbol,row.market_source)
            group = groups.setdefault(scope,([],[]))
            group[0].append({'memory_id':row.id,'memory_layer':layer})
            group[1].append(row)
    layers = {'medium_term':[], 'long_term':[], 'distant_term':[]}
    for selected, proof in groups.values():
        result = research_memory_layers(selected,proof)
        for key in layers:
            layers[key].extend(result[key])
    return {
        'market_type': market,
        'items': items,
        'layers': layers,
        'layer_basis': 'CURRENT_EVIDENCE_IN_RETURNED_HISTORY',
        'short_term': 'EXISTING_TASK_CONTEXT',
        'episodes': [dict(row) for row in episodes],
        'legacy_receipts': [dict(row) for row in old_receipts],
        'matured_outcomes': [dict(row) for row in outcomes],
        'legacy_mappings': legacy['items'] if legacy else [],
        'mapping_summary': legacy['summary'] if legacy else None,
        'identities': legacy['identities'] if legacy else None,
    }


def publish_research_memory(owner_id, account_id, job_id, *, market_type="CRYPTO"):
    try:
        writer = _memory_write_engine()
    except MemoryUnavailable as error:
        return {'status': 'UNAVAILABLE', 'reason': str(error)}
    params = {'owner': owner_id, 'account': account_id, 'job': str(job_id)}
    with writer.begin() as connection:
        market = require_owned_account(account_id, owner_id, connection=connection, market_type=market_type)
        if not _permission(connection, account_id, 'research', 'write', market_type=market):
            return {'status': 'DISABLED'}
        connection.execute(text('SELECT pg_advisory_xact_lock(hashtextextended(:operation, 0))'),
                           {'operation': f'openmausbot:research-memory:{account_id}:{job_id}'})
        row = connection.execute(text('''
            SELECT request, result, state, error_code, finished_at FROM adaptive_strategy_research_jobs
            WHERE id = :job AND owner_id = :owner AND account_id = :account
        '''), params).mappings().one_or_none()
        if row is None or row.state not in RESEARCH_STATES or row.finished_at is None:
            return {'status': 'UNAVAILABLE', 'reason': 'RESEARCH_NOT_MATURE'}
        if (_epoch(row.finished_at) or 0) < MEMORY_SINCE:
            return HISTORICAL_MEMORY
        result, request = row.result or {}, row.request or {}
        if market == 'CRYPTO' and row.state == 'COMPLETED' and (evidence := crypto_holdout_memory(result, request)):
            supported = evidence['outcome'] == 'SUPPORTED'
            return _stage_memory(connection, owner_id, account_id, 'research:' + str(job_id),
                'strategy_research_finding' if supported else 'strategy_failure_pattern', 'RESEARCH_EXPERIMENT',
                request['symbol'], request['market_source'], {**evidence, 'research_job_id': str(job_id),
                'observation_kind': 'CRYPTO_HOLDOUT', 'scope': 'ACCOUNT_PRIVATE', 'topic_key': request.get('topic_key')},
                strategy_version_id=result['holdout']['strategy_version_id'],
                verification_status='SUPPORTED' if supported else 'PROVISIONAL')
        dataset, conclusion = result.get('dataset') or result.get('python_dataset') or {}, result.get('conclusion')
        dataset_hash, cutoff = dataset.get('data_hash'), dataset.get('training_cutoff')
        summary = (conclusion.get('summary') or conclusion.get('conclusion')) if isinstance(conclusion, dict) else conclusion
        if row.state == 'FAILED':
            if not isinstance(dataset_hash,str) or not dataset_hash or type(cutoff) is not int or cutoff != request.get('end'):
                return {'status':'UNAVAILABLE','reason':'RESEARCH_PROOF_MISSING'}
            failures = connection.execute(text("""
                SELECT id AS experiment_id,code_sha256 AS code_hash,dataset_sha256 AS dataset_hash,
                       parent_experiment_id,error_code,
                       artifact_manifest_json->'diagnostic'->>'reason' AS diagnostic
                FROM adaptive_research_experiments
                WHERE job_id=:job AND account_id=:account AND dataset_sha256=:dataset
                  AND state='FAILED'
                  AND error_code IN ('PYTHON_CODE_INVALID','PYTHON_CODE_POLICY_REJECTED','PYTHON_INVALID_RESULT')
                ORDER BY finished_at DESC,id DESC LIMIT 8
            """),{**params,'dataset':dataset_hash}).mappings().all()
            payload = {'research_job_id':str(job_id),'dataset_hash':dataset_hash,'training_cutoff':cutoff,
                       'topic_key':request.get('topic_key'),'scope':'ACCOUNT_PRIVATE','memory_layer':'MEDIUM_TERM'}
            if failures:
                evidence = [{**failure,'diagnostic':(failure['diagnostic'] or '')[:500]} for failure in failures]
                payload.update(finding='Research source execution failed: ' + '; '.join(
                    dict.fromkeys(failure['error_code'] + ': ' + failure['diagnostic'] for failure in evidence))
                    + '. Correct the source contract before reuse. This does not disprove the research hypothesis.',
                    source_failures=evidence)
            else:
                receipt = result.get('professional_receipt') or {}
                native = receipt.get('research_input') or {}
                error = 'PROFESSIONAL_RESEARCH_SOURCE_MISSING'
                if (row.error_code != error or receipt.get('state') != 'failed' or receipt.get('error_code') != error
                        or native.get('account_id') != account_id or native.get('data_hash') != dataset_hash
                        or native.get('training_cutoff') != cutoff or native.get('dataset_id') != dataset.get('dataset_id')
                        or result.get('usage',{}).get('unconfirmed') is not False):
                    return {'status':'UNAVAILABLE','reason':'RESEARCH_SOURCE_FAILURE_PROOF_MISSING'}
                step = connection.execute(text("""
                    SELECT id FROM adaptive_research_steps WHERE job_id=:job AND account_id=:account
                    AND step_type='MODEL_TERMINAL_FAILURE' AND status='COMPLETED'
                    AND output_ref->>'task_id'=:task AND output_ref->>'error_code'=:error
                    ORDER BY seq DESC LIMIT 1
                """),{**params,'task':receipt.get('task_id'),'error':error}).scalar_one_or_none()
                if not step:
                    return {'status':'UNAVAILABLE','reason':'RESEARCH_SOURCE_FAILURE_PROOF_MISSING'}
                payload.update(finding='Native source delivery failed: required research.py was missing in the terminal receipt. '
                    'This source-delivery stage produced no Python experiment or market finding. Preserve the original failure; '
                    'respect any denial, and do not retry or substitute chat code. Before a future independently authorized '
                    'research task, confirm the normal execution environment and artifact contract. This is an operational lesson only.',
                    execution_failure={'kind':'NATIVE_SOURCE_DELIVERY','error_code':error,'task_id':receipt['task_id'],
                        'step_id':step,'charged_tokens':receipt['charged_tokens'],'usage_accounting':receipt['usage_accounting']})
            entity = None
            if market == 'US_EQUITY':
                instrument = request.get('instrument_id')
                if not instrument or dataset.get('instrument_id') != instrument:
                    return {'status':'UNAVAILABLE','reason':'EQUITY_RESEARCH_SCOPE_MISSING'}
                product = require_market_instrument(market,instrument,connection=connection)
                if request.get('market_source') != product['venue'] or request.get('symbol') != product['venue_symbol']:
                    return {'status':'UNAVAILABLE','reason':'EQUITY_RESEARCH_SCOPE_MISMATCH'}
                entity = _equity_memory_entity(owner_id,account_id,'research',instrument)
                payload.update(market_type=market,role='research',instrument_id=instrument)
            return _stage_memory(connection,owner_id,account_id,'research:'+str(job_id),
                'strategy_failure_pattern','RESEARCH_EXPERIMENT',request.get('symbol'),
                request.get('market_source'),payload,ttl=2592000,entity=entity)
        if market == 'US_EQUITY' and result.get('operation') == 'EQUITY_HOLDOUT':
            evidence = equity_holdout_memory_proof(result,request)
            if row.state != 'COMPLETED' or evidence is None:
                return {'status':'UNAVAILABLE','reason':'INDEPENDENT_HOLDOUT_PROOF_REQUIRED'}
            instrument = request['instrument_id']
            product = require_market_instrument(market,instrument,connection=connection)
            if request.get('market_source') != product['venue'] or request.get('symbol') != product['venue_symbol']:
                return {'status':'UNAVAILABLE','reason':'EQUITY_RESEARCH_SCOPE_MISMATCH'}
            payload = {**evidence,'finding':'Independent future holdout was replayed with qualified evidence coverage. This records a verified test, not proof of profitable trading.',
                'research_job_id':str(job_id),'market_type':market,'instrument_id':instrument,'role':'research',
                'scope':'ACCOUNT_PRIVATE','memory_layer':'LONG_TERM',
                'observed_metrics':result['report']['segments']['oos']['metrics']}
            return _stage_memory(connection,owner_id,account_id,'research:'+str(job_id),
                'strategy_research_finding','RESEARCH_EXPERIMENT',request['symbol'],request['market_source'],payload,
                entity=_equity_memory_entity(owner_id,account_id,'research',instrument),verification_status='SUPPORTED')
        if market == 'US_EQUITY':
            report = result.get('report') or {}
            if result.get('operation') == 'EQUITY_HOLDOUT' or report.get('state') != 'REPLAYED':
                return {'status': 'UNAVAILABLE', 'reason': 'EQUITY_TRAINING_REPLAY_REQUIRED'}
            segment = report['segments']['rolling_replay']
            ledger = segment['capital_ledger']
            gate = report['train_gate']
            summary = (
                f"{request['topic_key']}: {request['research_goal'][:400]}. "
                f"Training replay {request['start']}–{cutoff}, {segment['metrics']['trade_count']} trades, "
                f"net PnL {ledger['net_pnl']:.4g} {ledger.get('currency') or request['market_source'] + ' quote'}, "
                f"after fees and observed funding. Training gate: {gate['state']}. "
                'Independent OOS was not included in this replay.'
            )
        if not isinstance(dataset_hash, str) or not dataset_hash or type(cutoff) is not int or not isinstance(summary, str) or not summary:
            return {'status': 'UNAVAILABLE', 'reason': 'RESEARCH_PROOF_MISSING'}
        training = result.get('training_conclusion') or {}
        if market == 'CRYPTO' and isinstance(training.get('summary'),str) and training['summary']:
            summary = training['summary']
        payload = {'finding': summary, 'research_job_id': str(job_id), 'dataset_hash': dataset_hash,
                   'training_cutoff': cutoff, 'topic_key': request.get('topic_key'), 'scope': 'ACCOUNT_PRIVATE',
                   'memory_layer': 'MEDIUM_TERM'}
        if market == 'CRYPTO':
            from services.research_capabilities import research_quality_evidence
            from services.research_math import summary as math_summary
            reports = [result.get('report')] + [c.get('report') for c in result.get('candidates') or [] if isinstance(c, dict)]
            diagnostics = [item for source in reports if source and (item := math_summary(source))]
            if diagnostics:
                payload['math_evidence'] = diagnostics
            quality = research_quality_evidence(result)
            if quality:
                payload['research_quality'] = quality
        experiments = ([result.get('report', {}).get('experiment')] if market == 'US_EQUITY'
                       else result.get('experiments', []))
        versions = []
        for experiment in experiments:
            if not experiment or experiment.get('state') != 'COMPLETED':
                continue
            proof = (experiment.get('result') or {}).get('platform_evidence') or {}
            if (proof.get('oos_included') is False and proof.get('training_cutoff') == cutoff
                    and proof.get('code_hash') == experiment.get('code_hash')
                    and isinstance(proof.get('code_hash'), str) and isinstance(proof.get('dataset_hash'), str)):
                versions.append({'experiment_id':experiment['experiment_id'],'code_hash':proof['code_hash'],
                    'dataset_hash':proof['dataset_hash'],'source_experiment_id':experiment.get('source_experiment_id'),
                    'execution_level':experiment.get('execution_level'),
                    'previous_failed_experiment_id':experiment.get('previous_failed_experiment_id')})
        if versions:
            payload['script_versions'] = versions
        cap_rows = connection.execute(text("""
            SELECT id, parent_experiment_id, code_sha256, state, artifact_manifest_json->'capability' AS capability
            FROM adaptive_research_experiments
            WHERE job_id = :job AND account_id = :account
              AND artifact_manifest_json->'capability'->>'capability_id' IS NOT NULL
            ORDER BY created_at DESC, id DESC LIMIT 8
        """), params).mappings().all()
        if cap_rows:
            payload['capability_refs'] = [{
                'capability_id': r['capability']['capability_id'],
                'name': r['capability'].get('name'),
                'schema_version': r['capability'].get('schema_version'),
                'composition_mode': r['capability'].get('composition_mode'),
                'step_count': len(r['capability'].get('steps') or []),
                'experiment_id': r['id'],
                'parent_experiment_id': r['parent_experiment_id'],
                'code_hash': r['code_sha256'],
                'state': r['state'],
            } for r in cap_rows]
        entity = None
        if market == 'US_EQUITY':
            instrument = request.get('instrument_id')
            if request.get('market_type') != market or not instrument or dataset.get('instrument_id') != instrument:
                return {'status': 'UNAVAILABLE', 'reason': 'EQUITY_RESEARCH_SCOPE_MISSING'}
            product = require_market_instrument(market, instrument, connection=connection)
            if request.get('market_source') != product['venue'] or request.get('symbol') != product['venue_symbol']:
                return {'status': 'UNAVAILABLE', 'reason': 'EQUITY_RESEARCH_SCOPE_MISMATCH'}
            entity = _equity_memory_entity(owner_id, account_id, 'research', instrument)
            payload.update(market_type=market, role='research', instrument_id=instrument)
        return _stage_memory(connection, owner_id, account_id, 'research:' + str(job_id),
                             'strategy_research_finding', 'RESEARCH_EXPERIMENT', request.get('symbol'),
                             request.get('market_source'), payload, ttl=2592000, entity=entity)


def publish_outcome_memory(owner_id, account_id, outcome_id):
    try:
        writer = _memory_write_engine()
    except MemoryUnavailable as error:
        return {'status': 'UNAVAILABLE', 'reason': str(error)}
    now = int(time.time())
    params = {'owner': owner_id, 'account': account_id, 'outcome': str(outcome_id), 'now': now}
    with writer.begin() as connection:
        require_owned_account(account_id, owner_id, connection=connection)
        if not _permission(connection, account_id, 'reflection', 'write'):
            return {'status': 'DISABLED'}
        connection.execute(text('SELECT pg_advisory_xact_lock(hashtextextended(:operation, 0))'),
                           {'operation': f'openmausbot:outcome-memory:{account_id}:{outcome_id}'})
        row = connection.execute(text('''
            SELECT outcome.target_id, outcome.cutoff, outcome.horizon_seconds, outcome.report, e.symbol,
                   source_event.event_type AS source_type, source_event.payload AS decision,
                   reflection.payload AS receipt, reflection.available_at AS reflected_at,
                   COALESCE(plan.payload->>'market_source', source_event.payload->>'market_source') AS market_source,
                   COALESCE(plan.origin_strategy_version_id, source_event.payload->>'selected_version_id') AS version_id
            FROM adaptive_outcome_evaluations AS outcome
            JOIN adaptive_engine_events AS e ON e.target_id = outcome.id AND e.account_id = outcome.account_id
                AND e.owner_id = :owner AND e.target_type = 'outcome'
                AND e.event_type IN ('OUTCOME_MATURED', 'COUNTERFACTUAL_OUTCOME_MATURED')
                AND e.available_at BETWEEN outcome.cutoff AND :now AND e.payload::jsonb = outcome.report::jsonb
            LEFT JOIN adaptive_trading_plans AS plan ON e.event_type = 'OUTCOME_MATURED'
                AND plan.id = outcome.target_id AND plan.account_id = outcome.account_id AND plan.symbol = e.symbol
                AND plan.execution_mode = 'SHADOW'
            LEFT JOIN adaptive_engine_events AS source_event ON e.event_type = 'COUNTERFACTUAL_OUTCOME_MATURED'
                AND source_event.id = outcome.target_id AND source_event.account_id = outcome.account_id
                AND source_event.owner_id = :owner AND source_event.symbol = e.symbol
                AND source_event.available_at < outcome.cutoff
            LEFT JOIN adaptive_engine_events reflection ON reflection.event_key='outcome-reflection:'||outcome.id
                AND reflection.owner_id=:owner AND reflection.account_id=:account AND reflection.symbol=e.symbol
                AND reflection.target_id=outcome.id AND reflection.event_type='REFLECTION_COMPLETED'
                AND reflection.available_at BETWEEN e.available_at AND :now
            WHERE outcome.id = :outcome AND outcome.account_id = :account AND outcome.state = 'MATURED'
                AND outcome.horizon_seconds > 0 AND outcome.report->>'evidence_origin' = 'SHADOW'
            ORDER BY e.available_at, e.id LIMIT 1
        '''), params).mappings().one_or_none()
        if row is None or row.report.get('interpretation') not in (
                'OBSERVED_MARKET_MOVE_NOT_EXECUTABLE_PROFIT', 'COUNTERFACTUAL_MARKET_MOVE_NOT_EXECUTABLE_PROFIT'):
            return {'status': 'UNAVAILABLE', 'reason': 'OUTCOME_PROOF_MISSING'}
        if row.cutoff < MEMORY_SINCE or row.reflected_at < MEMORY_SINCE:
            return HISTORICAL_MEMORY
        if row.source_type == 'SHADOW_CYCLE_COMPLETED':
            from services.trading_plans.cycle_evidence import reviewable_cycle
            if not reviewable_cycle(row.decision or {}, row.report):
                return {'status': 'UNAVAILABLE', 'reason': 'NO_MARKET_JUDGMENT'}
        receipt, decision = row.receipt or {}, row.decision or {}
        reflection = receipt.get('reflection') or {}
        outcome_hash = digest(row.report)
        if not (receipt.get('verification_status') == 'PROVISIONAL'
                and receipt.get('outcome_hash') == outcome_hash
                and reflection.get('evidence_origin') == 'SHADOW' and reflection.get('lesson')
                and row.report.get('strategy_version_id') == row.version_id
                and row.report.get('symbol') == row.symbol and row.report.get('market_source') == row.market_source
                and (row.report.get('event_id') or row.report.get('plan_id')) == row.target_id
                and row.report.get('window_end') == row.cutoff // 60 * 60):
            return {'status': 'UNAVAILABLE', 'reason': 'OBSERVATION_PROOF_MISSING'}
        if row.version_id is None and not (row.source_type == 'SHADOW_CYCLE_COMPLETED'
                and decision.get('reason') in ('NO_SELECTION', 'NO_READY_OPPORTUNITY')
                and decision.get('status') == 'WAIT'):
            return {'status': 'UNAVAILABLE', 'reason': 'OBSERVATION_PROOF_MISSING'}
        payload = dict(finding=reflection['lesson'], outcome_id=str(outcome_id), target_id=row.target_id,
                       observation_kind='SHADOW_STRATEGY' if row.version_id else 'NO_SELECTION',
                       matured_at=row.cutoff, horizon_seconds=row.horizon_seconds, outcome_hash=outcome_hash,
                       interpretation=row.report['interpretation'], scope='ACCOUNT_PRIVATE',
                       reflection_hash=digest(reflection), available_at=row.reflected_at, review_group=receipt.get('review_group'),
                       counter_evidence=reflection.get('counter_evidence', []), proposed_research=reflection.get('proposed_research'),
                       fingerprint=decision.get('market_fingerprint'), pool_hash=decision.get('pool_hash'),
                       market_type='CRYPTO', timeframe=decision.get('matching_timeframe') or receipt.get('review_timeframe'),
                       candidate_counts=decision.get('candidate_counts') or receipt.get('candidate_counts'),
                       window=[row.report.get('window_start'), row.report['window_end']], unit='return_ratio',
                       limitation='MARKET_MOVEMENT_NOT_EXECUTABLE_PROFIT' if row.version_id else 'NO_FILL_NOT_EXECUTABLE_PROFIT',
                       memory_layer='MEDIUM_TERM')
        return _stage_memory(connection, owner_id, account_id, 'outcome:' + str(outcome_id),
                             'strategy_lifecycle_lesson' if row.version_id else 'factor_regime_insight',
                             'SHADOW', row.symbol, row.market_source, payload, ttl=2592000,
                             strategy_version_id=row.version_id)


def publish_reflection_memory(owner_id, account_id, episode_id):
    try:
        writer = _memory_write_engine()
    except MemoryUnavailable as error:
        return {'status': 'UNAVAILABLE', 'reason': str(error)}
    params = {'account': account_id, 'episode': str(episode_id)}
    with writer.begin() as connection:
        require_owned_account(account_id, owner_id, connection=connection)
        if not _permission(connection, account_id, 'reflection', 'write'):
            return {'status': 'DISABLED'}
        connection.execute(text('SELECT pg_advisory_xact_lock(hashtextextended(:operation, 0))'),
                           {'operation': f'openmausbot:reflection-memory:{account_id}:{episode_id}'})
        row = connection.execute(text('''
            SELECT episode.trade_id, episode.symbol, episode.market_source, episode.closed_at,
                   account.engine_type,
                   episode.context, episode.reflection, run.run_id, run.snapshot_id, run.finished_at
            FROM reflection_episodes AS episode
            JOIN accounts AS account ON account.id=episode.account_id
            JOIN agent_runs AS run ON run.run_id = episode.reflection_run_id AND run.account_id = episode.account_id
                AND run.agent_key = 'reflection' AND run.status = 'succeeded' AND run.finished_at >= episode.closed_at
                AND run.finished_at <= timezone('UTC', now())
            WHERE episode.id = :episode AND episode.account_id = :account AND episode.status = 'completed'
        '''), params).mappings().one_or_none()
        if row is None:
            return {'status': 'UNAVAILABLE', 'reason': 'REFLECTION_PROOF_MISSING'}
        if (_epoch(row.closed_at) or 0) < MEMORY_SINCE:
            return HISTORICAL_MEMORY
        payload = candidate_payload(row, str(episode_id))
        if payload is None:
            return {'status': 'UNAVAILABLE', 'reason': 'REFLECTION_CANDIDATE_INELIGIBLE'}
        existing = connection.execute(text('''
            SELECT id, status, COALESCE(payload -> 'delivery_receipt' ->> 'memory_id', payload ->> 'memory_id') AS remote_id
            FROM pending_memory_receipts WHERE account_id = :account AND idempotency_key = :key
        '''), {**params, 'key': f'{account_id}:{row.trade_id}:{row.run_id}:remember_trade_lesson'}).mappings().one_or_none()
        if existing is not None:
            return {'status': 'RECORDED', 'receipt_id': existing.id, 'receipt_status': existing.status,
                    'gbrain_id': existing.remote_id}
        return _stage_memory(connection, owner_id, account_id, 'reflection:' + str(episode_id),
                             'strategy_lifecycle_lesson', 'TRADE_REFLECTION', row.symbol, row.market_source, payload,engine_type=row.engine_type)


def _stage_memory(connection, owner_id, account_id, evidence_ref, memory_type, origin, symbol, source,
                  payload, *, ttl=None, strategy_version_id=None,engine_type='FACTOR_DRIVEN', entity=None, verification_status='PROVISIONAL'):
    if not symbol or not source or (entity is None and source not in ('binance', 'hyperliquid')):
        return {'status': 'UNAVAILABLE', 'reason': 'MEMORY_SOURCE_MISSING'}
    content_hash = digest(payload)
    identity = f'adaptive:{account_id}:{evidence_ref}:{content_hash}'
    now = int(time.time())
    record = {'id': str(uuid5(NAMESPACE_URL, identity)), 'account': account_id,
              'entity': entity or (_classic_entity(account_id) if engine_type == 'CONFIG_DRIVEN' else _adaptive_entity(account_id)),
              'engine_type':engine_type,
              'type': memory_type, 'symbol': symbol, 'source': source, 'origin': origin, 'version': strategy_version_id,
              'evidence_ref': evidence_ref, 'hash': content_hash, 'payload': canonical_json(payload), 'now': now,
              'expires_at': now + ttl if ttl is not None else None,
              'verification_status':verification_status,'verified_at':now if verification_status=='SUPPORTED' else None}
    existing = connection.execute(text('''
            SELECT id, gbrain_id, revoked_at FROM adaptive_memory_records
            WHERE account_id = :account AND evidence_ref = :evidence_ref ORDER BY created_at, id LIMIT 1
    '''), record).mappings().one_or_none()
    if existing is not None:
        return {'status': 'REVOKED' if existing.revoked_at else 'RECORDED', 'memory_id': existing.id, 'gbrain_id': existing.gbrain_id}
    connection.execute(text('''
            INSERT INTO adaptive_memory_records (
                id, account_id, engine_type, scope, entity, memory_type, symbol, market_source, evidence_ref,
                content_hash, evidence_origin, verification_status, verified_at, payload, created_at, expires_at, strategy_version_id
            ) VALUES (:id, :account, :engine_type, 'ACCOUNT_PRIVATE', :entity, :type, :symbol, :source,
                :evidence_ref, :hash, :origin, :verification_status, :verified_at, CAST(:payload AS json), :now, :expires_at, :version)
            ON CONFLICT (account_id, memory_type, evidence_ref, content_hash) DO NOTHING
    '''), record)
    receipt_id = str(uuid5(NAMESPACE_URL, 'openmausbot:memory-receipt:' + identity))
    connection.execute(text('''
            INSERT INTO pending_memory_receipts (
                id, account_id, idempotency_key, operation, payload, status, attempts, max_attempts, next_attempt_at, created_at, updated_at
            ) VALUES (:id, :account, :key, 'adaptive_remember', CAST(:payload AS json), 'pending', 0, 3,
                timezone('UTC', now()), timezone('UTC', now()), timezone('UTC', now()))
            ON CONFLICT (idempotency_key) DO NOTHING
    '''), {'id': receipt_id, 'account': account_id, 'key': identity,
           'payload': canonical_json({'adaptive_memory_id': record['id'], 'source_id': SOURCE, 'memory_epoch': MEMORY_SINCE,
                                      'owner_id': owner_id, 'producer': 'OpenMausBot'})})
    return {'status': 'QUEUED', 'memory_id': record['id'], 'receipt_id': receipt_id}


def _equity_reflection_proof(candidate, event, instrument_id, plan):
    return bool(plan and candidate.get('plan_id') == plan['id']
                and event and event.get('instrument_id') == instrument_id
                and event.get('verification_status') == 'PROVISIONAL'
                and candidate.get('evidence_hash') == event.get('evidence_hash')
                and (event.get('reflection') or {}).get('evidence_origin') == 'SHADOW'
                and candidate.get('finding') == event['reflection'].get('lesson')
                and current_equity_reflection_report(plan, event) is not None)


def _queued_equity_reflection_is_current(connection, item):
    evidence = connection.execute(text("""
        SELECT e.payload AS event, row_to_json(p) AS plan
        FROM adaptive_engine_events e
        JOIN adaptive_trading_plans p ON p.id=e.target_id AND p.account_id=e.account_id
            AND p.market_type='US_EQUITY' AND p.execution_mode='SHADOW' AND p.state='CLOSED'
        WHERE e.id=:event AND e.owner_id=:owner AND e.account_id=:account
          AND e.target_type='plan' AND e.event_type='REFLECTION_COMPLETED'
          AND e.event_key LIKE 'equity-shadow-reflection:%'
    """), {'event': item.evidence_ref.split(':', 1)[1], 'owner': item.current_owner_id,
           'account': item.account_id}).mappings().one_or_none()
    return evidence is not None and _equity_reflection_proof(
        item.payload, evidence['event'], item.payload['instrument_id'], evidence['plan'])


def recover_equity_reflection_memory():
    if os.getenv('ADAPTIVE_MEMORY_ENABLED', '').strip().lower() not in {'1', 'true', 'yes', 'on'}:
        return False
    with _memory_write_engine().begin() as connection:
        rows = connection.execute(text("""
            SELECT p.*, e.id AS reflection_id, e.payload AS reflection_event, a.user_id AS owner
            FROM adaptive_engine_events e
            JOIN adaptive_trading_plans p ON p.id=e.target_id AND p.account_id=e.account_id
                AND p.market_type='US_EQUITY' AND p.execution_mode='SHADOW' AND p.state='CLOSED'
            JOIN accounts a ON a.id=e.account_id AND a.user_id=e.owner_id AND a.market_type='US_EQUITY'
                AND a.execution_mode='SHADOW' AND a.engine_type='FACTOR_DRIVEN' AND NOT a.is_deleted AND a.is_active='true'
            JOIN users u ON u.id=a.user_id AND u.is_active='true'
            JOIN account_agent_configs c ON c.account_id=a.id AND c.agent_key='reflection'
                AND c.enabled AND c.memory_write_enabled
            WHERE e.available_at >= :memory_since AND e.event_type='REFLECTION_COMPLETED' AND e.event_key LIKE 'equity-shadow-reflection:%'
                AND e.target_type='plan' AND e.payload->>'plan_revision'=CAST(p.revision AS text)
                AND p.payload->>'funding_status' IN ('COMPLETE','NOT_APPLICABLE')
                AND NOT EXISTS (SELECT 1 FROM adaptive_memory_records m WHERE m.account_id=e.account_id
                               AND m.evidence_ref='equity-reflection:' || e.id)
            ORDER BY e.available_at,e.id
        """), {"memory_since": MEMORY_SINCE}).mappings()
        for row in rows:
            event = row['reflection_event']
            report = current_equity_reflection_report(row, event)
            if report is None:
                continue
            reflection = event.get('reflection') or {}
            candidate = {'market_type': 'US_EQUITY', 'role': 'reflection', 'instrument_id': report['instrument_id'],
                         'plan_id': report['plan_id'], 'closed_at': report['closed_at'],
                         'evidence_hash': report['evidence_hash'], 'evidence_origin': 'SHADOW',
                         'finding': reflection.get('lesson'), 'counter_evidence': reflection.get('counter_evidence'),
                         'proposed_research': reflection.get('proposed_research')}
            if not _equity_reflection_proof(candidate, event, report['instrument_id'], row):
                continue
            result = _stage_memory(connection, row['owner'], row['account_id'], 'equity-reflection:' + row['reflection_id'],
                'strategy_lifecycle_lesson', 'SHADOW', row['symbol'], row['payload']['market_source'], candidate,
                ttl=2592000, strategy_version_id=row['origin_strategy_version_id'],
                entity=_equity_memory_entity(row['owner'], row['account_id'], 'reflection', report['instrument_id']))
            if result['status'] == 'QUEUED':
                return True
        return False


_ANCHORED_ENTITIES = set()


def _ensure_entity_anchor_page(entity):
    """Ensure a non-sensitive entity page exists so GBrain attaches private facts to its fence for native private_facts recall."""
    if not entity or entity in _ANCHORED_ENTITIES:
        return
    try:
        page = call_memory_tool('get_page', {'slug': entity})
        if page.get('type') == 'note' and '/' not in entity:
            raise MemoryUnavailable('GBRAIN_ENTITY_NOT_ENTITY')
        _ANCHORED_ENTITIES.add(entity)
        return
    except MemoryUnavailable as error:
        if str(error) not in ('GBRAIN_NOT_FOUND',):
            raise
    created = call_memory_tool('put_page', {
        'slug': entity,
        'visibility': 'private',
        'content': f'---\ntype: entity\nvisibility: private\ntitle: Scoped Memory Anchor ({entity})\n---\n\n# Scoped Memory Anchor\n\nAccount-scoped anchor page for native private facts.\n',
        'request_id': str(uuid5(NAMESPACE_URL, f'openmausbot:quant-entity-page:{entity}')),
        'content_origin': 'inferred',
        'reason': 'Anchor scoped quant memory entity for native private_facts authorization',
    })
    if created.get('state') != 'committed':
        raise MemoryUnavailable('GBRAIN_ANCHOR_NOT_COMMITTED')
    _ANCHORED_ENTITIES.add(entity)


def _remember_fact(entity,key,fact,provenance,*,reconcile=True):
    _ensure_entity_anchor_page(entity)
    args={
        'entity':entity,'infer_entity':False,'kind':'belief','visibility':'private',
        'content_origin':'inferred','provenance':provenance,
        'request_id':str(uuid5(NAMESPACE_URL,key)),'fact':canonical_json(fact)}
    if reconcile is False:
        args['reconcile']=False
    result=call_memory_tool('remember',args)
    return committed_fact_receipt(result)


def _finish_receipt(connection, item, status, error, payload):
    connection.execute(text("""
        UPDATE pending_memory_receipts SET status=:status,error_code=:error,attempts=attempts+1,
            payload=CAST(:payload AS json),updated_at=timezone('UTC',now()),
            next_attempt_at=timezone('UTC',now())+:delay*interval '1 second' WHERE id=:id
    """), {'status': status, 'error': error, 'payload': canonical_json(payload),
           'delay': min(300, 15 * 2 ** item['attempts']), 'id': item['id']})


def _delivery_receipt(payload,remote_id, *, native=None):
    return {**payload,'delivery_receipt':{**(native or {}),'memory_id':remote_id,
        'received_at':datetime.now(timezone.utc).isoformat().replace('+00:00','Z')}}


def _deliver_classic_pending(connection):
    # The original Classic consumer and this worker cannot own the same queue at once.
    if os.getenv('QUANT_CLASSIC_REFLECTION_OWNER')!='openmausbot' or os.getenv('GBRAIN_ENABLED','').lower() not in ('1','true','yes','on'):
        return False
    item=connection.execute(text("""
        SELECT p.id,p.account_id,p.idempotency_key,p.operation,p.payload,p.attempts,p.max_attempts
        FROM pending_memory_receipts p JOIN accounts a ON a.id=p.account_id
        JOIN users u ON u.id=a.user_id
        WHERE p.operation IN ('remember_trade_lesson','remember_pattern') AND p.status IN ('pending','delivering')
          AND p.payload->>'memory_epoch' = :epoch
          AND p.next_attempt_at<=timezone('UTC',now()) AND p.attempts<p.max_attempts
          AND a.engine_type='CONFIG_DRIVEN' AND NOT a.is_deleted AND u.is_active='true'
          AND EXISTS(SELECT 1 FROM account_agent_configs c WHERE c.account_id=a.id AND c.agent_key='reflection'
              AND c.enabled AND c.memory_write_enabled)
        ORDER BY p.next_attempt_at,p.id LIMIT 1 FOR UPDATE OF p SKIP LOCKED
    """), {"epoch": str(MEMORY_SINCE)}).mappings().one_or_none()
    if item is None:
        return False
    payload=item.payload
    if not _permission(connection,item.account_id,'reflection','write'):
        return False
    fact={**{k:v for k,v in payload.items() if k!='delivery_receipt'},'account_id':item.account_id}
    status,error='succeeded',None
    try:
        if fact.get('verification_status')=='supported':
            from services.experience_validation import ExperienceValidationService
            proof=fact['verification']
            task=ExperienceValidationService().get(connection,item.account_id,proof['task_id'])
            if task.get('receipt_id')!=item.id or task['status']!='supported' or any(
                    proof[key]!=task[key] for key in ('frozen_rule_hash','dataset_digest','result_digest')):
                raise ValueError('VALIDATED_PATTERN_PROOF_MISMATCH')
        native=_remember_fact(f'alpha-arena-account-{item.account_id}',item.idempotency_key,fact,
            'Alpha-Arena structured reflection; '+fact['provenance']['trade_id'][:200],reconcile=False)
        payload=_delivery_receipt(payload,native['memory_id'],native=native)
    except MemoryUnavailable as failure:
        status='pending' if item.attempts+1<item.max_attempts else 'exhausted'
        error=str(failure)
    except (KeyError,ValueError,TypeError):
        status,error='exhausted','CLASSIC_MEMORY_RECEIPT_INVALID'
    _finish_receipt(connection,item,status,error,payload)
    return True


def _retired_index_configuration():
    internal_url = os.getenv('GBRAIN_INTERNAL_URL', '').strip()
    internal_socket = os.getenv('GBRAIN_INTERNAL_SOCKET', '').strip()
    if not internal_url and not internal_socket:
        raise MemoryUnavailable('RETIRED_INDEX_CREDENTIALS_NOT_CONFIGURED')
    return {
        'GBRAIN_INTERNAL_URL': internal_url,
        'GBRAIN_INTERNAL_SOCKET': internal_socket,
        'GBRAIN_TIMEOUT_SECONDS': os.getenv('GBRAIN_TIMEOUT_SECONDS', '120'),
    }


def _stage_retired_index_withdrawal(connection, owner, account, memory_id, *, cleanup_scope=None, request_id=None):
    args = {'account': account, 'id': memory_id}
    connection.execute(text("""
        UPDATE pending_memory_receipts SET status='cancelled', updated_at=timezone('UTC', now())
        WHERE account_id=:account AND payload->>'adaptive_memory_id'=:id
          AND operation='adaptive_index_remember' AND status<>'succeeded' AND attempts=0
    """), args)
    published = connection.execute(text("""
        SELECT id, payload -> 'delivery_receipt' ->> 'memory_id' AS fact_id,
               COALESCE(payload ->> 'index_source', :source) AS index_source
        FROM pending_memory_receipts
        WHERE account_id=:account AND operation='adaptive_index_remember' AND status='succeeded'
          AND payload ->> 'adaptive_memory_id' = :id
          AND payload -> 'delivery_receipt' ->> 'memory_id' IS NOT NULL
        ORDER BY updated_at DESC, id DESC LIMIT 1
    """), {**args, 'source': RETIRED_INDEX_SOURCE}).mappings().one_or_none()
    if published is None:
        return None
    key = 'adaptive-index-forget:' + memory_id
    base_payload = {
        'adaptive_memory_id': memory_id,
        'index_source': published['index_source'] or RETIRED_INDEX_SOURCE,
        'fact_id': str(published['fact_id']),
        'owner_id': owner,
        'producer': 'OpenMausBot',
        'retire_only': True,
    }
    if cleanup_scope:
        base_payload['cleanup_scope'] = cleanup_scope
    if request_id:
        base_payload['cleanup_request_id'] = str(request_id)
    connection.execute(text("""
        INSERT INTO pending_memory_receipts(
            id, account_id, idempotency_key, operation, payload, status, attempts, max_attempts,
            next_attempt_at, created_at, updated_at
        ) VALUES (
            :receipt, :account, :key, 'adaptive_index_forget', CAST(:payload AS json), 'pending', 0, 10,
            timezone('UTC', now()), timezone('UTC', now()), timezone('UTC', now())
        ) ON CONFLICT(idempotency_key) DO NOTHING
    """), {
        'receipt': str(uuid5(NAMESPACE_URL, key)), 'account': account, 'key': key,
        'payload': canonical_json(base_payload),
    })
    connection.execute(text("""
        UPDATE pending_memory_receipts
        SET payload = CAST(CAST(payload AS jsonb) || CAST(:payload AS jsonb) AS json),
            status = 'pending', error_code = NULL,
            next_attempt_at = timezone('UTC', now()), updated_at = timezone('UTC', now())
        WHERE account_id=:account AND idempotency_key=:key AND operation='adaptive_index_forget'
          AND status IN ('pending', 'cancelled', 'exhausted') AND attempts < max_attempts
          AND payload ->> 'adaptive_memory_id' = :id
          AND COALESCE(payload ->> 'index_source', :source) = :source
    """), {
        'account': account, 'key': key, 'id': memory_id, 'source': RETIRED_INDEX_SOURCE,
        'payload': canonical_json({**base_payload, 'legacy_receipt_adopted': True}),
    })
    row = connection.execute(text("""
        SELECT id, operation, status, error_code, payload -> 'delivery_receipt' ->> 'confirmation' AS confirmation
        FROM pending_memory_receipts WHERE account_id=:account AND idempotency_key=:key
    """), {'account': account, 'key': key}).mappings().one()
    return dict(row)


def _revoke_memory_in_connection(connection, owner, account, memory_id, *, cleanup_scope=None, request_id=None):
    now = int(time.time())
    args = {'account': account, 'id': memory_id, 'now': now}
    row = connection.execute(text("""
        SELECT id, symbol, entity, engine_type, scope, revoked_at, gbrain_id FROM adaptive_memory_records
        WHERE account_id=:account AND id=:id FOR UPDATE
    """), args).mappings().one_or_none()
    if row is None or row['scope'] != 'ACCOUNT_PRIVATE':
        raise ValueError('MEMORY_NOT_OWNED')
    expected_entity = _classic_entity(account) if row['engine_type'] == 'CONFIG_DRIVEN' else _adaptive_entity(account)
    if row['engine_type'] not in ('FACTOR_DRIVEN', 'CONFIG_DRIVEN') or row['entity'] != expected_entity:
        raise ValueError('MEMORY_SCOPE_MISMATCH')
    if row['revoked_at'] is None:
        connection.execute(text('UPDATE adaptive_memory_records SET revoked_at=:now WHERE account_id=:account AND id=:id'), args)
        connection.execute(text("""
            INSERT INTO adaptive_engine_events(id,owner_id,account_id,symbol,event_type,target_type,target_id,event_key,occurred_at,available_at,payload)
            VALUES(:event,:owner,:account,:symbol,'MEMORY_REVOKED','memory',:id,:key,:now,:now,CAST(:payload AS json))
            ON CONFLICT(event_key) DO NOTHING
        """), {**args, 'event': str(uuid5(NAMESPACE_URL, 'memory-revoked:' + memory_id)),
               'owner': owner, 'symbol': row['symbol'], 'key': 'memory-revoked:' + memory_id,
               'payload': canonical_json({'reason': cleanup_scope or 'user_revoked'})})
    connection.execute(text("""
        UPDATE pending_memory_receipts SET status='cancelled', updated_at=timezone('UTC', now())
        WHERE account_id=:account AND payload->>'adaptive_memory_id'=:id
          AND operation='adaptive_remember' AND status<>'succeeded' AND attempts=0
    """), args)
    key = 'adaptive-forget:' + memory_id
    forget_payload = {'adaptive_memory_id': memory_id, 'source_id': SOURCE, 'owner_id': owner, 'producer': 'OpenMausBot'}
    if cleanup_scope:
        forget_payload['cleanup_scope'] = cleanup_scope
    if request_id:
        forget_payload['cleanup_request_id'] = str(request_id)
    connection.execute(text("""
        INSERT INTO pending_memory_receipts(id,account_id,idempotency_key,operation,payload,status,attempts,max_attempts,next_attempt_at,created_at,updated_at)
        VALUES(:receipt,:account,:key,'adaptive_forget',CAST(:payload AS json),'pending',0,100,timezone('UTC',now()),timezone('UTC',now()),timezone('UTC',now()))
        ON CONFLICT(idempotency_key) DO NOTHING
    """), {**args, 'receipt': str(uuid5(NAMESPACE_URL, key)), 'key': key, 'payload': canonical_json(forget_payload)})
    connection.execute(text("""
        UPDATE pending_memory_receipts SET payload=CAST(CAST(payload AS jsonb)||CAST(:payload AS jsonb) AS json), status='pending',
            error_code=NULL,next_attempt_at=timezone('UTC',now()),updated_at=timezone('UTC',now())
        WHERE account_id=:account AND idempotency_key=:key AND operation='adaptive_forget'
          AND status IN ('pending','cancelled','exhausted') AND attempts<max_attempts
          AND payload->>'adaptive_memory_id'=:id AND COALESCE(payload->>'producer','')=''
          AND COALESCE(payload->>'source_id',payload->>'index_source','default')='default'
    """), {**args, 'key': key, 'payload': canonical_json({**forget_payload, 'legacy_receipt_adopted': True})})
    receipt = connection.execute(text("SELECT id,status,error_code FROM pending_memory_receipts WHERE account_id=:account AND idempotency_key=:key"),
                                 {'account': account, 'key': key}).mappings().one()
    retired_receipt = _stage_retired_index_withdrawal(
        connection, owner, account, memory_id, cleanup_scope=cleanup_scope, request_id=request_id)
    return {'memory_id': memory_id, 'revoked_at': row['revoked_at'] or now,
            'receipt': dict(receipt), 'retired_index_receipt': retired_receipt}


def revoke_memory(owner, account, memory_id):
    with _memory_write_engine().begin() as connection:
        require_owned_account(account, owner, connection=connection)
        return _revoke_memory_in_connection(connection, owner, account, memory_id)


def retire_legacy_index_memories(owner, account, *, request_id=None):
    """Stage withdrawal receipts for retired alpha-x-research-index entries without restoring multi-source writes."""
    with _memory_write_engine().begin() as connection:
        require_owned_account(account, owner, connection=connection)
        rows = connection.execute(text("""
            SELECT id, status, attempts, payload ->> 'adaptive_memory_id' AS memory_id,
                   payload -> 'delivery_receipt' ->> 'memory_id' AS fact_id
            FROM pending_memory_receipts
            WHERE account_id=:account AND operation='adaptive_index_remember'
            ORDER BY updated_at DESC, id DESC
        """), {'account': account}).mappings().all()
        staged = []
        unverified = 0
        for row in rows:
            memory_id = row['memory_id']
            if not memory_id:
                if (row['attempts'] or 0) > 0:
                    unverified += 1
                continue
            if row['status'] == 'succeeded' and row['fact_id']:
                receipt = _stage_retired_index_withdrawal(
                    connection, owner, account, memory_id,
                    cleanup_scope='retired_index_retirement', request_id=request_id)
                if receipt is not None:
                    staged.append(receipt)
            elif (row['attempts'] or 0) == 0 and row['status'] != 'succeeded':
                connection.execute(text("""
                    UPDATE pending_memory_receipts SET status='cancelled', updated_at=timezone('UTC', now())
                    WHERE id=:id AND account_id=:account AND status<>'succeeded' AND attempts=0
                """), {'id': row['id'], 'account': account})
            elif not row['fact_id']:
                unverified += 1
    if unverified:
        status = CLEANUP_STATUS_FAILED
    elif any(item['status'] != 'succeeded' for item in staged):
        status = CLEANUP_STATUS_PENDING_CONFIRMATION
    else:
        status = CLEANUP_STATUS_CONFIRMED
    return {'account_id': account, 'source': RETIRED_INDEX_SOURCE, 'status': status,
            'staged': staged, 'unverified_count': unverified}


def _verify_legacy_default_fact(entity, remote_id, predicate):
    reply = call_memory_tool('recall', {'entity': entity, 'limit': 100})
    facts = reply.get('facts')
    if not isinstance(facts, list):
        raise MemoryUnavailable('GBRAIN_RECALL_INVALID')
    for fact in facts:
        if (not isinstance(fact, dict) or (fact.get('source_id') or fact.get('sourceId')) != SOURCE
                or str(fact.get('id')) != str(remote_id) or fact.get('entity_slug') != entity
                or fact.get('superseded_by') or fact.get('expired_at')):
            continue
        raw = fact.get('fact')
        try:
            body = json.loads(raw) if isinstance(raw, str) else raw
        except ValueError:
            continue
        if isinstance(body, dict) and predicate(body):
            return True
    return False


def _deliver_revoked_memory(connection, *, account_id=None):
    where_account = 'AND p.account_id = :account' if account_id is not None else ''
    item = connection.execute(text(f"""
        SELECT p.id, p.account_id, p.idempotency_key, p.payload, p.attempts, p.max_attempts,
               m.id AS linked_memory_id, m.gbrain_id, m.revoked_at, m.entity, m.engine_type,
               m.evidence_ref, m.content_hash, m.payload AS memory_payload, a.user_id AS owner
        FROM pending_memory_receipts p
        LEFT JOIN adaptive_memory_records m
            ON m.id = p.payload ->> 'adaptive_memory_id' AND m.account_id = p.account_id
        JOIN accounts a ON a.id = p.account_id
        JOIN users u ON u.id = a.user_id
        WHERE p.operation = 'adaptive_forget' AND p.status = 'pending'
          AND (m.created_at >= {MEMORY_SINCE} OR EXISTS (
              SELECT 1 FROM pending_memory_receipts original
              WHERE original.id=p.payload->>'classic_receipt_id' AND original.account_id=p.account_id
                AND original.payload->>'memory_epoch'='{MEMORY_SINCE}'))
          AND p.payload ->> 'producer' = 'OpenMausBot' AND p.payload ->> 'source_id' = 'default'
          AND p.attempts < p.max_attempts AND p.next_attempt_at <= timezone('UTC', now())
          AND NOT a.is_deleted AND u.is_active = 'true' {where_account}
        ORDER BY p.next_attempt_at, p.id LIMIT 1 FOR UPDATE OF p SKIP LOCKED
    """), {'account': account_id} if account_id is not None else {}).mappings().one_or_none()
    if item is None:
        return False
    payload = dict(item['payload'])
    status, error = 'succeeded', None
    classic_receipt_id = payload.get('classic_receipt_id')
    if payload.get('owner_id') != item['owner']:
        status, error = 'cancelled', 'MEMORY_REVOCATION_SCOPE_CHANGED'
    elif classic_receipt_id:
        try:
            remote_id = payload.get('memory_id')
            if not remote_id:
                raise MemoryUnavailable('MEMORY_REMOTE_ID_UNVERIFIED')
            origin = connection.execute(text("""
                SELECT payload, status FROM pending_memory_receipts
                WHERE id = :id AND account_id = :account AND operation IN ('remember_trade_lesson', 'remember_pattern')
            """), {'id': classic_receipt_id, 'account': item['account_id']}).mappings().one_or_none()
            if origin is None:
                raise MemoryUnavailable('MEMORY_DEFAULT_SOURCE_IDENTITY_UNVERIFIED')
            origin_payload = origin['payload'] or {}
            proven = (origin['status'] == 'succeeded' and origin_payload.get('source_id') == SOURCE
                      and str((origin_payload.get('delivery_receipt') or {}).get('memory_id') or '') == str(remote_id))
            if not proven:
                entity = payload.get('entity') or _classic_entity(item['account_id'])
                trade_id = (origin_payload.get('provenance') or {}).get('trade_id')
                lesson = origin_payload.get('lesson')
                matched = _verify_legacy_default_fact(
                    entity, remote_id,
                    lambda body: (
                        body.get('account_id') == item['account_id']
                        and (lesson is None or body.get('lesson') == lesson)
                        and (trade_id is None or (body.get('provenance') or {}).get('trade_id') == trade_id)
                    ),
                )
                if not matched:
                    raise MemoryUnavailable('MEMORY_DEFAULT_SOURCE_IDENTITY_UNVERIFIED')
                payload['identity_proof'] = 'DEFAULT_RECALL_MATCHED_LEGACY_FACT'
            result = call_memory_tool('forget', {
                'id': str(remote_id),
                'entity': payload.get('entity') or _classic_entity(item['account_id']),
                'visibility': 'private',
                'request_id': str(uuid5(NAMESPACE_URL, item['idempotency_key'])),
                'reason': payload.get('reason') or 'Account memory cleanup',
                'semantic_review': False,
            })
            source = result.get('source_id') or result.get('sourceId')
            if source not in (None, SOURCE) or result.get('state') != 'committed' or result.get('expired') is not True or result.get('already_absent'):
                raise MemoryUnavailable('MEMORY_REMOTE_REVOCATION_UNVERIFIED')
            payload = _delivery_receipt(payload, str(remote_id))
            payload['delivery_receipt']['confirmation'] = 'REMOTE_FORGET_COMMITTED'
        except MemoryUnavailable as failure:
            status = 'pending' if item['attempts'] + 1 < item['max_attempts'] else 'exhausted'
            error = str(failure)
    elif not item['linked_memory_id'] or not item['revoked_at']:
        status, error = 'cancelled', 'MEMORY_REVOCATION_SCOPE_CHANGED'
    else:
        try:
            if item['gbrain_id']:
                proven = connection.execute(text("""
                    SELECT EXISTS(SELECT 1 FROM pending_memory_receipts WHERE account_id=:account
                      AND operation='adaptive_remember' AND status='succeeded'
                      AND payload->>'adaptive_memory_id'=:id AND payload->>'source_id'='default'
                      AND payload->'delivery_receipt'->>'memory_id'=:remote)
                """), {'account': item['account_id'], 'id': payload['adaptive_memory_id'], 'remote': item['gbrain_id']}).scalar_one()
                if not proven:
                    if item['engine_type'] == 'CONFIG_DRIVEN':
                        mem = item['memory_payload'] or {}
                        matched = _verify_legacy_default_fact(
                            item['entity'], item['gbrain_id'],
                            lambda body: (
                                body.get('account_id') == item['account_id']
                                and body.get('lesson') == mem.get('lesson')
                                and (body.get('provenance') or {}).get('trade_id') == mem.get('trade_id')
                            ),
                        )
                    else:
                        matched = _verify_legacy_default_fact(
                            item['entity'], item['gbrain_id'],
                            lambda body: (
                                body.get('schema_version') == 'adaptive_memory_v2'
                                and body.get('memory_id') == payload['adaptive_memory_id']
                                and body.get('account_id') == item['account_id']
                                and body.get('evidence_ref') == item['evidence_ref']
                                and all(body.get(k) == v for k, v in (item['memory_payload'] or {}).items())
                            ),
                        )
                    if not matched:
                        raise MemoryUnavailable('MEMORY_DEFAULT_SOURCE_IDENTITY_UNVERIFIED')
                    payload['identity_proof'] = 'DEFAULT_RECALL_MATCHED_LEGACY_FACT'
                result = call_memory_tool('forget', {
                    'id': item['gbrain_id'],
                    'entity': item['entity'],
                    'visibility': 'private',
                    'request_id': str(uuid5(NAMESPACE_URL, item['idempotency_key'])),
                    'reason': 'User revoked account-private research memory',
                    'semantic_review': False,
                })
                source = result.get('source_id') or result.get('sourceId')
                if source not in (None, SOURCE) or result.get('state') != 'committed' or result.get('expired') is not True or result.get('already_absent'):
                    raise MemoryUnavailable('MEMORY_REMOTE_REVOCATION_UNVERIFIED')
                payload = _delivery_receipt(payload, item['gbrain_id'])
                payload['delivery_receipt']['confirmation'] = 'REMOTE_FORGET_COMMITTED'
            else:
                attempted = connection.execute(text("""
                    SELECT EXISTS(SELECT 1 FROM pending_memory_receipts WHERE account_id=:account
                    AND operation='adaptive_remember' AND payload->>'adaptive_memory_id'=:id AND attempts>0)
                """), {'account': item['account_id'], 'id': payload['adaptive_memory_id']}).scalar_one()
                if attempted:
                    raise MemoryUnavailable('MEMORY_REMOTE_ID_UNVERIFIED')
                payload = _delivery_receipt(payload, payload['adaptive_memory_id'])
                payload['delivery_receipt']['confirmation'] = 'LOCAL_ONLY_NO_DELIVERY_ATTEMPT'
        except MemoryUnavailable as failure:
            status = 'pending' if item['attempts'] + 1 < item['max_attempts'] else 'exhausted'
            error = str(failure)
    _finish_receipt(connection, item, status, error, payload)
    return True


def _deliver_retired_index_withdrawal(connection, *, account_id=None):
    where_account = 'AND p.account_id = :account' if account_id is not None else ''
    item = connection.execute(text(f"""
        SELECT p.id, p.account_id, p.idempotency_key, p.payload, p.attempts, p.max_attempts,
               m.revoked_at, a.user_id AS owner
        FROM pending_memory_receipts p
        LEFT JOIN adaptive_memory_records m
            ON m.id = p.payload ->> 'adaptive_memory_id' AND m.account_id = p.account_id
        JOIN accounts a ON a.id = p.account_id
        JOIN users u ON u.id = a.user_id
        WHERE p.operation = 'adaptive_index_forget' AND p.status = 'pending' AND m.created_at >= {MEMORY_SINCE}
          AND p.payload ->> 'producer' = 'OpenMausBot'
          AND p.payload ->> 'index_source' = :source
          AND p.attempts < p.max_attempts AND p.next_attempt_at <= timezone('UTC', now())
          AND NOT a.is_deleted AND u.is_active = 'true' {where_account}
        ORDER BY p.next_attempt_at, p.id LIMIT 1 FOR UPDATE OF p SKIP LOCKED
    """), {'source': RETIRED_INDEX_SOURCE, **({'account': account_id} if account_id is not None else {})}).mappings().one_or_none()
    if item is None:
        return False
    payload = dict(item['payload'])
    status, error = 'succeeded', None
    cleanup_allowed = payload.get('cleanup_scope') in ('account_cleanup', 'retired_index_retirement')
    if payload.get('owner_id') != item['owner'] or (item['revoked_at'] is None and not cleanup_allowed):
        status, error = 'cancelled', 'RETIRED_INDEX_WITHDRAWAL_SCOPE_CHANGED'
    else:
        try:
            fact_id = str(payload.get('fact_id') or '')
            memory_id = str(payload.get('adaptive_memory_id') or '')
            published = connection.execute(text("""
                SELECT EXISTS(SELECT 1 FROM pending_memory_receipts
                  WHERE account_id=:account AND operation='adaptive_index_remember' AND status='succeeded'
                    AND payload ->> 'adaptive_memory_id' = :memory_id
                    AND payload -> 'delivery_receipt' ->> 'memory_id' = :fact_id)
            """), {'account': item['account_id'], 'memory_id': memory_id, 'fact_id': fact_id}).scalar_one()
            if not fact_id or not published:
                raise MemoryUnavailable('RETIRED_INDEX_RECEIPT_UNVERIFIED')
            index_config = _retired_index_configuration()
            identity = call_memory_tool('whoami', {}, configuration=index_config, source_id=RETIRED_INDEX_SOURCE)
            scopes = set(identity.get('scopes') or []) if isinstance(identity, dict) else set()
            if (not isinstance(identity, dict) or identity.get('transport') != 'internal_direct'
                    or identity.get('source_id') != RETIRED_INDEX_SOURCE
                    or not {'read', 'write'} <= scopes):
                raise MemoryUnavailable('RETIRED_INDEX_SCOPE_INVALID')
            result = call_memory_tool('forget', {
                'id': fact_id,
                'entity': payload.get('entity') or f'alpha-x-research-index-account-{item["account_id"]}',
                'visibility': 'private',
                'request_id': str(uuid5(NAMESPACE_URL, item['idempotency_key'])),
                'reason': 'OpenMausBot retired legacy research reference index',
                'semantic_review': False,
            }, configuration=index_config, source_id=RETIRED_INDEX_SOURCE)
            source = result.get('source_id') or result.get('sourceId')
            if (source not in (None, RETIRED_INDEX_SOURCE) or result.get('state') != 'committed'
                    or result.get('expired') is not True or result.get('already_absent')):
                raise MemoryUnavailable('RETIRED_INDEX_REMOTE_FORGET_UNVERIFIED')
            payload = _delivery_receipt(payload, fact_id)
            payload['delivery_receipt']['source_id'] = RETIRED_INDEX_SOURCE
            payload['delivery_receipt']['confirmation'] = 'RETIRED_INDEX_FORGET_COMMITTED'
        except MemoryUnavailable as failure:
            status = 'pending' if item['attempts'] + 1 < item['max_attempts'] else 'exhausted'
            error = str(failure)
    _finish_receipt(connection, item, status, error, payload)
    return True


def _deliver_ecosystem_forget(connection, *, account_id=None):
    where_account = 'AND o.account_id = :account' if account_id is not None else ''
    now = int(time.time())
    row = connection.execute(text(f"""
        SELECT o.id, o.owner_id, o.account_id, o.fact_key, o.attempts, o.payload, o.receipt
        FROM ecosystem_memory_outbox o
        JOIN accounts a ON a.id = o.account_id AND a.user_id = o.owner_id
        JOIN users u ON u.id = a.user_id
        WHERE o.state = 'DELETION_PENDING' AND o.next_attempt_at <= :now
          AND o.receipt->>'memory_epoch'='{MEMORY_SINCE}'
          AND COALESCE(o.receipt ->> 'memory_id', '') <> ''
          AND NOT a.is_deleted AND u.is_active = 'true' {where_account}
        ORDER BY o.next_attempt_at, o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED
    """), {'now': now, **({'account': account_id} if account_id is not None else {})}).mappings().one_or_none()
    if row is None:
        return False
    receipt = dict(row['receipt'] or {})
    remote_id = str(receipt['memory_id'])
    state, due = 'FORGOTTEN', now
    try:
        if connection.execute(text("""
            SELECT EXISTS(SELECT 1 FROM ecosystem_memory_outbox
              WHERE owner_id=:owner AND account_id<>:account
                AND receipt->>'memory_id'=:remote AND state NOT IN ('FORGOTTEN','CANCELLED'))
        """),{'owner':row['owner_id'],'account':row['account_id'],'remote':remote_id}).scalar_one():
            raise MemoryUnavailable('GBRAIN_SHARED_MACRO_REFERENCE_PRESENT')
        if receipt.get('source_id') != SOURCE:
            entities = [receipt['entity']] if receipt.get('entity') else _ecosystem_entities(row['owner_id'])
            digest_id = (row['payload'] or {}).get('digest_id')
            evidence_hash = (row['payload'] or {}).get('evidence_hash')
            matched = False
            for entity in entities:
                if _verify_legacy_default_fact(
                    entity, remote_id,
                    lambda body: (
                        body.get('type') == 'macro_digest'
                        and (digest_id is None or body.get('digest_id') == digest_id)
                        and (evidence_hash is None or body.get('evidence_hash') == evidence_hash)
                    ),
                ):
                    matched = True
                    receipt['entity'] = entity
                    receipt['identity_proof'] = 'DEFAULT_RECALL_MATCHED_LEGACY_FACT'
                    break
            if not matched:
                raise MemoryUnavailable('ECOSYSTEM_MEMORY_DEFAULT_IDENTITY_UNVERIFIED')
        eco_entity = receipt.get('entity')
        result = call_memory_tool('forget', {
            'id': remote_id,
            **({'entity': eco_entity} if eco_entity else {}),
            'visibility': 'world' if (eco_entity and not str(eco_entity).startswith('alpha-x-openmausbot-owner-')) else 'private',
            'request_id': str(uuid5(NAMESPACE_URL, 'delete-ecosystem:' + row['id'])),
            'reason': 'Account ecosystem memory cleanup',
            'semantic_review': False,
        })
        source = result.get('source_id') or result.get('sourceId')
        if source not in (None, SOURCE) or result.get('state') != 'committed' or result.get('expired') is not True or result.get('already_absent'):
            raise MemoryUnavailable('ECOSYSTEM_MEMORY_REMOTE_FORGET_UNVERIFIED')
        receipt['source_id'] = SOURCE
        receipt['confirmation'] = 'REMOTE_FORGET_COMMITTED'
        receipt['forgotten_at'] = datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')
        receipt.pop('error_code', None)
    except MemoryUnavailable as failure:
        state = 'DELETION_PENDING'
        due = now + min(300, 15 * 2 ** min(row['attempts'], 5))
        receipt['error_code'] = str(failure)
    connection.execute(text("""
        UPDATE ecosystem_memory_outbox
        SET state = :state, attempts = attempts + 1, next_attempt_at = :due, receipt = CAST(:receipt AS json)
        WHERE id = :id
    """), {'state': state, 'due': due, 'receipt': canonical_json(receipt), 'id': row['id']})
    return True


def inspect_account_memory_cleanup(owner_id, account_id, *, connection=None, check_remote=True):
    """Unified read-only account memory cleanup inspection shared with M04 DeletionPlan."""
    def _inspect(conn):
        require_owned_account(account_id, owner_id, connection=conn)
        legacy = _legacy_mappings_in_connection(conn, owner_id, account_id, limit=None)
        running = conn.execute(text("""
            SELECT EXISTS(
                SELECT 1 FROM pending_memory_receipts
                WHERE account_id = :account AND upper(status) IN ('DELIVERING', 'PROCESSING', 'RUNNING')
            )
        """), {'account': account_id}).scalar_one()
        cleanup_receipts = conn.execute(text("""
            SELECT id, operation, status, error_code, updated_at,
                   COALESCE(payload ->> 'source_id', payload ->> 'index_source') AS source_id,
                   COALESCE(payload -> 'delivery_receipt' ->> 'memory_id', payload ->> 'fact_id', payload ->> 'memory_id') AS remote_id,
                   payload -> 'delivery_receipt' ->> 'confirmation' AS confirmation
            FROM pending_memory_receipts
            WHERE account_id = :account AND operation IN ('adaptive_forget', 'adaptive_index_forget')
            ORDER BY updated_at DESC, id DESC
        """), {'account': account_id}).mappings().all()
        ecosystem_receipts = conn.execute(text("""
            SELECT id, state AS status, receipt ->> 'error_code' AS error_code,
                   receipt ->> 'source_id' AS source_id, receipt ->> 'memory_id' AS remote_id,
                   receipt ->> 'confirmation' AS confirmation
            FROM ecosystem_memory_outbox
            WHERE owner_id = :owner AND account_id = :account
              AND state IN ('DELETION_PENDING', 'FORGOTTEN', 'CANCELLED')
            ORDER BY id DESC
        """), {'owner': owner_id, 'account': account_id}).mappings().all()
        outstanding = conn.execute(text("""
            SELECT EXISTS(
                SELECT 1 FROM pending_memory_receipts
                WHERE account_id=:account AND operation IN ('adaptive_remember','adaptive_index_remember',
                    'remember_trade_lesson','remember_pattern','correct_memory','withdraw_memory')
                  AND lower(status) NOT IN ('succeeded','cancelled')
                UNION ALL
                SELECT 1 FROM ecosystem_memory_outbox
                WHERE owner_id=:owner AND account_id=:account
                  AND state NOT IN ('FORGOTTEN','CANCELLED')
            )
        """), {'owner':owner_id,'account':account_id}).scalar_one()
        other_macro_ids = set(conn.execute(text("""
            SELECT DISTINCT receipt->>'memory_id' FROM ecosystem_memory_outbox
            WHERE owner_id=:owner AND account_id<>:account
              AND receipt->>'source_id'='default' AND receipt->>'memory_id' IS NOT NULL
        """), {'owner':owner_id,'account':account_id}).scalars())
        return legacy, running, outstanding, other_macro_ids, [dict(r) for r in cleanup_receipts], [
            {'operation': 'ecosystem_macro_forget', **dict(r)} for r in ecosystem_receipts
        ]

    if connection is not None:
        legacy, running, outstanding, other_macro_ids, cleanup_receipts, ecosystem_receipts = _inspect(connection)
    else:
        with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as conn:
            legacy, running, outstanding, other_macro_ids, cleanup_receipts, ecosystem_receipts = _inspect(conn)

    identities = legacy['identities']
    items = legacy['items']
    counts = {
        'adaptive_active': 0,
        'adaptive_pending_forget': 0,
        'retired_index_published': 0,
        'retired_index_pending_forget': 0,
        'classic_recorded_remote': 0,
        'classic_unverified_remote': 0,
        'ecosystem_delivered': 0,
        'ecosystem_pending_forget': 0,
        'ecosystem_unverified_remote': 0,
        'remote_default_active_facts': None,
    }
    blockers = []
    pending_items = []
    if running:
        blockers.append('MEMORY_DELIVERY_RUNNING')
    if outstanding:
        blockers.append('MEMORY_PUBLICATION_OR_CLEANUP_PENDING')

    for entry in items:
        family = entry['origin_family']
        status = entry['identity_status']
        if family == 'adaptive_private':
            if status in ('revoked_confirmed', 'local_only'):
                continue
            if entry['receipt_operation'] == 'adaptive_forget' and entry['receipt_status'] != 'succeeded':
                counts['adaptive_pending_forget'] += 1
            else:
                counts['adaptive_active'] += 1
            if status == 'remote_id_unverified' and 'MEMORY_REMOTE_ID_UNVERIFIED' not in blockers:
                blockers.append('MEMORY_REMOTE_ID_UNVERIFIED')
            pending_items.append(entry)
        elif family == 'retired_research_index':
            if status in ('retired_source_confirmed_withdrawn', 'retired_source_cancelled'):
                continue
            if entry['receipt_operation'] == 'adaptive_index_forget' and entry['receipt_status'] != 'succeeded':
                counts['retired_index_pending_forget'] += 1
            elif status == 'retired_source_published':
                counts['retired_index_published'] += 1
            if status == 'retired_source_unverified' and 'RETIRED_INDEX_REMOTE_ID_UNVERIFIED' not in blockers:
                blockers.append('RETIRED_INDEX_REMOTE_ID_UNVERIFIED')
            pending_items.append(entry)
        elif family == 'classic_reflection':
            if status in ('revoked_confirmed', 'local_only'):
                continue
            if status == 'remote_id_unverified':
                counts['classic_unverified_remote'] += 1
            else:
                counts['classic_recorded_remote'] += 1
            pending_items.append(entry)
        elif family == 'ecosystem_macro':
            if status in ('revoked_confirmed', 'local_only'):
                continue
            if status == 'remote_id_unverified':
                counts['ecosystem_unverified_remote'] += 1
            elif entry['receipt_status'] == 'DELETION_PENDING':
                counts['ecosystem_pending_forget'] += 1
            else:
                counts['ecosystem_delivered'] += 1
            pending_items.append(entry)

    if counts['adaptive_pending_forget']:
        blockers.append('MEMORY_REVOCATION_UNCONFIRMED')
    if counts['retired_index_published'] or counts['retired_index_pending_forget']:
        blockers.append('RETIRED_INDEX_HISTORY_REQUIRES_RECONCILIATION')
    if counts['classic_unverified_remote']:
        blockers.append('CLASSIC_MEMORY_REMOTE_ID_UNVERIFIED')
    if counts['ecosystem_unverified_remote']:
        blockers.append('ECOSYSTEM_MEMORY_DELIVERY_ID_UNVERIFIED')
    if counts['ecosystem_pending_forget']:
        blockers.append('ECOSYSTEM_MEMORY_REVOCATION_UNCONFIRMED')

    # Native MCP recall is world-only and capped. An owner-provisioned
    # read-only inventory uses the verified upstream SQL schema instead.
    coverage_complete = False
    native_inventory = None
    remote_error = False
    if check_remote:
        try:
            native_inventory = native_account_inventory(identities, items, other_macro_ids)
            coverage_complete = (native_inventory['retired_identity_verified']
                and not native_inventory['unattributed_owner_facts'] and not any(
                item.get('original_source') not in (SOURCE,RETIRED_INDEX_SOURCE)
                for item in items if item.get('remote_id')))
            if not native_inventory['retired_identity_verified']:
                blockers.append('GBRAIN_RETIRED_SOURCE_IDENTITY_UNVERIFIED')
            if any(item.get('remote_id') and not item.get('original_source') for item in items):
                blockers.append('GBRAIN_LEGACY_SOURCE_IDENTITY_UNVERIFIED')
            counts['remote_default_active_facts'] = native_inventory['default_active']
            if native_inventory['default_active']:
                blockers.append('GBRAIN_ACCOUNT_MEMORY_PRESENT')
            if native_inventory['private_active']:
                blockers.append('GBRAIN_PRIVATE_FACTS_REQUIRE_NATIVE_OWNER_SURFACE')
            if native_inventory['retired_active']:
                blockers.append('GBRAIN_RETIRED_INDEX_FACTS_PRESENT')
            if native_inventory['unattributed_owner_facts']:
                blockers.append('GBRAIN_OWNER_SHARED_FACT_ATTRIBUTION_UNVERIFIED')
            if native_inventory['pending_native_writes']:
                blockers.append('GBRAIN_NATIVE_WRITE_PENDING')
            if any(item.get('original_source') not in (None,SOURCE,RETIRED_INDEX_SOURCE) for item in items):
                blockers.append('GBRAIN_LEGACY_SOURCE_OUTSIDE_INVENTORY')
        except MemoryUnavailable as failure:
            remote_error = True
            blockers.append(str(failure))
            blockers.append('GBRAIN_REMOTE_ENUMERATION_UNVERIFIED')
            blockers.append('GBRAIN_PRIVATE_FACTS_REQUIRE_NATIVE_OWNER_SURFACE')
            # Diagnostic retrieval only, never authoritative coverage.
            try:
                observed = 0
                for entity in sorted({identities['adaptive_entity'], identities['classic_entity']}):
                    result = call_memory_tool('recall', {'entity':entity,'limit':100})
                    facts = result.get('facts')
                    if not isinstance(facts,list):
                        raise MemoryUnavailable('GBRAIN_RECALL_INVALID')
                    observed += sum(1 for fact in facts if isinstance(fact,dict)
                        and fact.get('entity_slug')==entity
                        and (fact.get('source_id') or fact.get('sourceId'))==SOURCE
                        and not (fact.get('expired_at') or fact.get('superseded_by')))
                counts['remote_default_active_facts'] = observed
            except MemoryUnavailable:
                blockers.append('GBRAIN_DEPENDENCIES_UNVERIFIED')

    if not check_remote:
        blockers.append('GBRAIN_REMOTE_COVERAGE_NOT_CHECKED')
    receipts = cleanup_receipts + ecosystem_receipts
    has_exhausted = any(str(r.get('status')).lower() == 'exhausted' for r in receipts)
    if any(str(r.get('status')).lower() not in ('succeeded','forgotten','cancelled') for r in receipts):
        blockers.append('MEMORY_CLEANUP_RECEIPTS_UNCONFIRMED')
    if (remote_error or has_exhausted or running
            or counts['classic_unverified_remote'] or counts['ecosystem_unverified_remote']
            or 'MEMORY_REMOTE_ID_UNVERIFIED' in blockers or 'RETIRED_INDEX_REMOTE_ID_UNVERIFIED' in blockers):
        cleanup_status = CLEANUP_STATUS_FAILED
    elif blockers or pending_items or (not check_remote and (
            counts['adaptive_active'] or counts['classic_recorded_remote'] or counts['ecosystem_delivered'])):
        cleanup_status = CLEANUP_STATUS_PENDING_CONFIRMATION
    else:
        cleanup_status = CLEANUP_STATUS_CONFIRMED if coverage_complete else CLEANUP_STATUS_PENDING_CONFIRMATION

    return {
        'owner_id': owner_id,
        'account_id': account_id,
        'status': cleanup_status,
        'coverage_complete': coverage_complete,
        'local_history_enumerated': True,
        'remote_coverage': 'native_inventory' if native_inventory is not None else 'unverified' if check_remote else 'not_checked',
        'remote_contract_version': '0.60.411.0',
        'remote_visibility': 'all_fact_metadata' if native_inventory is not None else 'world_only',
        'native_inventory': native_inventory,
        'identities': identities,
        'counts': counts,
        'blockers': blockers,
        'receipts': receipts,
        'mappings': pending_items,
    }


def _reconcile_native_owner_withdrawals(owner_id, account_id):
    """Reconcile only already-requested local cleanup against durable native owner receipts."""
    with _memory_write_engine().begin() as connection:
        require_owned_account(account_id, owner_id, connection=connection)
        legacy = _legacy_mappings_in_connection(connection, owner_id, account_id, limit=None)
        items = legacy['items']
        try:
            other_macro_ids = set(connection.execute(text("""
                SELECT DISTINCT receipt->>'memory_id' FROM ecosystem_memory_outbox
                WHERE owner_id=:owner AND account_id<>:account
                  AND state NOT IN ('FORGOTTEN','CANCELLED')
                  AND receipt->>'memory_id' IS NOT NULL
            """),{'owner':owner_id,'account':account_id}).scalars())
            inventory = native_account_inventory(legacy['identities'], items, other_macro_ids, include_withdrawals=True)
        except MemoryUnavailable:
            return
        proofs = {(row['source_id'],row['id'],row['entity_slug']):row['request_id']
                  for row in inventory['withdrawals']}
        for item in items:
            source, remote, entity = item['original_source'],item['remote_id'],item['original_entity']
            # Unknown historical source/content cannot be inferred from an ID.
            if not remote or source not in (SOURCE,RETIRED_INDEX_SOURCE):
                continue
            native_request = proofs.get((source,str(remote),entity))
            if not native_request or not item['receipt_id']:
                continue
            confirmation = ('RETIRED_INDEX_FORGET_COMMITTED' if source==RETIRED_INDEX_SOURCE
                            else 'REMOTE_FORGET_COMMITTED')
            proof = {'memory_id':str(remote),'source_id':source,'confirmation':confirmation,
                     'native_owner_request_id':native_request,
                     'received_at':datetime.now(timezone.utc).isoformat()}
            if item['origin_family']=='ecosystem_macro' and source==SOURCE:
                if str(remote) in other_macro_ids:
                    continue
                connection.execute(text("""
                    UPDATE ecosystem_memory_outbox SET state='FORGOTTEN',
                      receipt=CAST(CAST(receipt AS jsonb)||CAST(:proof AS jsonb) AS json)
                    WHERE id=:id AND owner_id=:owner AND account_id=:account AND state='DELETION_PENDING'
                      AND receipt->>'memory_id'=:remote AND receipt->>'source_id'=:source
                      AND receipt->>'cleanup_request_id' IS NOT NULL
                """),{'id':item['receipt_id'],'owner':owner_id,'account':account_id,
                      'remote':str(remote),'source':source,'proof':canonical_json(proof)})
            elif item['receipt_operation'] in ('adaptive_forget','adaptive_index_forget'):
                # Preserve original local request identity and don't touch unrelated
                # or cancelled requests. The account cleanup fence already exists.
                if item['origin_family']=='adaptive_private' and item['local_evidence_status']!='revoked':
                    continue
                connection.execute(text("""
                    UPDATE pending_memory_receipts SET status='succeeded',error_code=NULL,
                      payload=CAST(CAST(payload AS jsonb)||CAST(:proof AS jsonb) AS json),
                      updated_at=timezone('UTC',now())
                    WHERE id=:id AND account_id=:account AND status IN ('pending','exhausted')
                      AND operation=:operation AND payload->>'owner_id'=:owner
                      AND payload->>'cleanup_scope' IN ('account_cleanup','retired_index_retirement')
                      AND payload->>'producer'='OpenMausBot'
                      AND COALESCE(payload->>'index_source',payload->>'source_id')=:source
                      AND (payload->>'adaptive_memory_id'=:local_id
                        OR payload->>'classic_receipt_id'=:local_id
                        OR payload->>'memory_id'=:remote OR payload->>'fact_id'=:remote)
                """),{'id':item['receipt_id'],'account':account_id,'owner':str(owner_id),
                      'source':source,'operation':item['receipt_operation'],'local_id':item['local_record_id'],'remote':str(remote),
                      'proof':canonical_json({'delivery_receipt':proof})})


def cleanup_account_memories(owner_id, account_id, *, request_id=None, reason='Account memory cleanup',
                             execute_remote=False, include_retired_index=True,
                             include_ecosystem=True, include_classic=True):
    """Unified account-level memory cleanup contract shared with M04 DeletionPlan.

    Stage 1 persists durable local revocation/deletion fences and receipts before
    any remote call. Stage 2 (when execute_remote=True) attempts confirmed remote
    forget calls and never reports CONFIRMED for unverified remote outcomes.
    """
    resolved_request = str(request_id or uuid5(NAMESPACE_URL, f'account-memory-cleanup:{owner_id}:{account_id}'))
    with _memory_write_engine().begin() as connection:
        require_owned_account(account_id, owner_id, connection=connection)
        running = connection.execute(text("""
            SELECT EXISTS(
                SELECT 1 FROM pending_memory_receipts
                WHERE account_id = :account AND upper(status) IN ('DELIVERING', 'PROCESSING', 'RUNNING')
            )
        """), {'account': account_id}).scalar_one()
        if running:
            report = inspect_account_memory_cleanup(owner_id, account_id, connection=connection, check_remote=False)
            return {**report, 'request_id': resolved_request, 'execute_remote': execute_remote,
                    'status': CLEANUP_STATUS_FAILED}

        memory_ids = connection.execute(text("""
            SELECT id FROM adaptive_memory_records
            WHERE account_id = :account AND scope = 'ACCOUNT_PRIVATE'
            ORDER BY created_at, id
        """), {'account': account_id}).scalars().all()
        for memory_id in memory_ids:
            _revoke_memory_in_connection(
                connection, owner_id, account_id, memory_id,
                cleanup_scope='account_cleanup', request_id=resolved_request)

        if include_retired_index:
            index_rows = connection.execute(text("""
                SELECT id, status, attempts, payload ->> 'adaptive_memory_id' AS memory_id,
                       payload -> 'delivery_receipt' ->> 'memory_id' AS fact_id
                FROM pending_memory_receipts
                WHERE account_id = :account AND operation = 'adaptive_index_remember'
            """), {'account': account_id}).mappings().all()
            for row in index_rows:
                if row['status'] == 'succeeded' and row['fact_id'] and row['memory_id']:
                    _stage_retired_index_withdrawal(
                        connection, owner_id, account_id, row['memory_id'],
                        cleanup_scope='account_cleanup', request_id=resolved_request)
                elif row['status'] != 'succeeded' and (row['attempts'] or 0) == 0:
                    connection.execute(text("""
                        UPDATE pending_memory_receipts SET status='cancelled', updated_at=timezone('UTC', now())
                        WHERE id=:id AND account_id=:account AND attempts=0
                    """), {'id': row['id'], 'account': account_id})

        if include_classic:
            classic_rows = connection.execute(text("""
                SELECT id, status, attempts,
                       COALESCE(payload -> 'delivery_receipt' ->> 'memory_id', payload ->> 'memory_id') AS remote_id
                FROM pending_memory_receipts
                WHERE account_id = :account AND operation IN ('remember_trade_lesson', 'remember_pattern')
            """), {'account': account_id}).mappings().all()
            for row in classic_rows:
                if row['status'] != 'succeeded' and (row['attempts'] or 0) == 0:
                    connection.execute(text("""
                        UPDATE pending_memory_receipts SET status='cancelled', updated_at=timezone('UTC', now())
                        WHERE id=:id AND account_id=:account AND attempts=0
                    """), {'id': row['id'], 'account': account_id})
                    continue
                if row['remote_id']:
                    key = f'classic-forget:{account_id}:{row["remote_id"]}'
                    connection.execute(text("""
                        INSERT INTO pending_memory_receipts(
                            id, account_id, idempotency_key, operation, payload, status, attempts, max_attempts,
                            next_attempt_at, created_at, updated_at
                        ) VALUES (
                            :receipt, :account, :key, 'adaptive_forget', CAST(:payload AS json), 'pending', 0, 20,
                            timezone('UTC', now()), timezone('UTC', now()), timezone('UTC', now())
                        ) ON CONFLICT(idempotency_key) DO NOTHING
                    """), {
                        'receipt': str(uuid5(NAMESPACE_URL, key)),
                        'account': account_id,
                        'key': key,
                        'payload': canonical_json({
                            'classic_receipt_id': row['id'],
                            'memory_id': str(row['remote_id']),
                            'entity': _classic_entity(account_id),
                            'source_id': SOURCE,
                            'owner_id': owner_id,
                            'producer': 'OpenMausBot',
                            'cleanup_scope': 'account_cleanup',
                            'cleanup_request_id': resolved_request,
                            'reason': reason,
                        }),
                    })

        if include_ecosystem:
            outbox_rows = connection.execute(text("""
                SELECT id, state, attempts, receipt FROM ecosystem_memory_outbox
                WHERE owner_id = :owner AND account_id = :account
                  AND state NOT IN ('FORGOTTEN', 'CANCELLED')
                FOR UPDATE
            """), {'owner': owner_id, 'account': account_id}).mappings().all()
            now = int(time.time())
            for row in outbox_rows:
                receipt = dict(row['receipt'] or {})
                if receipt.get('memory_id') and connection.execute(text("""
                    SELECT EXISTS(SELECT 1 FROM ecosystem_memory_outbox
                      WHERE owner_id=:owner AND account_id<>:account
                        AND receipt->>'memory_id'=:remote AND state NOT IN ('FORGOTTEN','CANCELLED'))
                """),{'owner':owner_id,'account':account_id,'remote':str(receipt['memory_id'])}).scalar_one():
                    continue
                if (row['attempts'] or 0) == 0 and not receipt.get('memory_id'):
                    receipt['confirmation'] = 'LOCAL_ONLY_NO_DELIVERY_ATTEMPT'
                    connection.execute(text("""
                        UPDATE ecosystem_memory_outbox
                        SET state = 'CANCELLED', receipt = CAST(:receipt AS json)
                        WHERE id = :id
                    """), {'id': row['id'], 'receipt': canonical_json(receipt)})
                else:
                    receipt['cleanup_request_id'] = resolved_request
                    connection.execute(text("""
                        UPDATE ecosystem_memory_outbox
                        SET state = 'DELETION_PENDING', next_attempt_at = :now, receipt = CAST(:receipt AS json)
                        WHERE id = :id
                    """), {'id': row['id'], 'now': now, 'receipt': canonical_json(receipt)})

    if execute_remote:
        _reconcile_native_owner_withdrawals(owner_id, account_id)
        for _ in range(200):
            with _memory_write_engine().begin() as connection:
                progressed = _deliver_revoked_memory(connection, account_id=account_id)
                if not progressed and include_retired_index:
                    progressed = _deliver_retired_index_withdrawal(connection, account_id=account_id)
                if not progressed and include_ecosystem:
                    progressed = _deliver_ecosystem_forget(connection, account_id=account_id)
                if not progressed:
                    break

    report = inspect_account_memory_cleanup(owner_id, account_id, check_remote=execute_remote)
    return {**report, 'request_id': resolved_request, 'execute_remote': execute_remote}


def deliver_pending_memory():
    writer = _memory_write_engine()
    with writer.begin() as connection:
        if _deliver_revoked_memory(connection):
            return True
        if _deliver_retired_index_withdrawal(connection):
            return True
        if _deliver_ecosystem_forget(connection):
            return True
        item = connection.execute(text('''
            SELECT receipt.id, receipt.account_id, receipt.idempotency_key, receipt.attempts, receipt.max_attempts,
                   receipt.payload AS receipt_payload, account.user_id AS current_owner_id,
                   owner.is_active AS owner_active, account.is_deleted AS account_deleted,
                   memory.id AS memory_id, memory.entity, memory.engine_type,memory.memory_type, memory.evidence_ref, memory.payload,
                   memory.content_hash, memory.revoked_at, memory.expires_at, memory.gbrain_id,memory.symbol,memory.market_source,memory.verification_status
            FROM pending_memory_receipts AS receipt
            JOIN adaptive_memory_records AS memory ON memory.id = (receipt.payload ->> 'adaptive_memory_id')
                AND memory.account_id = receipt.account_id
            JOIN accounts AS account ON account.id = memory.account_id
            JOIN users AS owner ON owner.id = account.user_id
            WHERE receipt.operation = 'adaptive_remember' AND receipt.status = 'pending'
                AND memory.created_at >= :since AND receipt.payload->>'memory_epoch' = :epoch
                AND receipt.payload ->> 'source_id' = 'default' AND receipt.payload ->> 'producer' = 'OpenMausBot'
                AND receipt.next_attempt_at <= timezone('UTC', now())
            ORDER BY receipt.next_attempt_at, receipt.id LIMIT 1 FOR UPDATE OF receipt, memory SKIP LOCKED
        '''), {'since': MEMORY_SINCE, 'epoch': str(MEMORY_SINCE)}).mappings().one_or_none()
        if item is None:
            return _deliver_classic_pending(connection)
        status, error = 'succeeded', None
        receipt_payload = item.receipt_payload
        remote_id = item.gbrain_id
        native = None
        agent = 'reflection' if item.evidence_ref.startswith(('outcome:', 'reflection:', 'equity-reflection:')) else 'research'
        if item.evidence_ref.startswith('cycle:'):
            agent = item.payload['role']
        if item.account_deleted or item.owner_active != 'true' or receipt_payload.get('owner_id') != item.current_owner_id:
            status, error = 'cancelled', 'MEMORY_OWNER_CHANGED'
        elif item.revoked_at is not None or item.expires_at is not None and item.expires_at <= int(time.time()):
            status, error = 'cancelled', 'MEMORY_NOT_CURRENT'
        elif not _permission(connection, item.account_id, agent, 'write',
                             market_type=item.payload.get('market_type', 'CRYPTO')):
            status, error = 'cancelled', 'MEMORY_WRITE_DISABLED'
        elif digest(item.payload) != item.content_hash:
            status, error = 'exhausted', 'MEMORY_HASH_MISMATCH'
        elif item.evidence_ref.startswith('equity-reflection:') and not _queued_equity_reflection_is_current(connection, item):
            status, error = 'cancelled', 'EQUITY_REFLECTION_EVIDENCE_CHANGED'
        elif not remote_id:
            try:
                if item.engine_type=='CONFIG_DRIVEN':
                    data=item.payload
                    fact={'account_id':item.account_id,'type':'trade_lesson','lesson':data['lesson'],
                        'pattern':data['pattern'],'future_rule':data['future_rule'],'confidence':data['confidence'],
                        'verification_status':'unverified','sample_support':{},'source_type':'episode_observation',
                        'provenance':{**{key:data[key] for key in ('trade_id','decision_id','snapshot_id','analysis_run_id','decision_run_id','reflection_run_id')},
                            'symbol':item.symbol,'market_source':item.market_source,'timestamp':data['closed_at'],'fingerprint':None}}
                else:
                    fact={**item.payload,'schema_version':'adaptive_memory_v2','memory_id':item.memory_id,
                        'account_id':item.account_id,'engine_type':item.engine_type,'type':item.memory_type,
                        'verification_status':item.verification_status,'evidence_ref':item.evidence_ref}
                native=_remember_fact(item.entity,item.idempotency_key,fact,item.evidence_ref,reconcile=False)
                remote_id=native['memory_id']
                connection.execute(text('UPDATE adaptive_memory_records SET gbrain_id = :id WHERE id = :memory_id'),
                                   {'id': remote_id, 'memory_id': item.memory_id})
            except MemoryRateLimited:
                # Leave this receipt in its original state. The worker observes Retry-After before another claim.
                raise
            except MemoryUnavailable as failure:
                error = str(failure)
                permanent = error in ('GBRAIN_ENTITY_NOT_ENTITY','GBRAIN_PERMISSION_DENIED','GBRAIN_SCOPE_DENIED','GBRAIN_INVALID_PARAMS')
                status = 'pending' if not permanent and item.attempts + 1 < item.max_attempts else 'exhausted'
            except (KeyError,TypeError):
                status,error='exhausted','MEMORY_PAYLOAD_INVALID'
        if status == 'succeeded' and remote_id and 'delivery_receipt' not in receipt_payload:
            receipt_payload=_delivery_receipt(receipt_payload,remote_id,native=native)
        _finish_receipt(connection,item,status,error,receipt_payload)
    return True

def recover_cycle_memory():
    """Consume opt-in observations after the agent run commits, outside the order transaction."""
    if os.getenv('ADAPTIVE_MEMORY_ENABLED','').lower() not in ('1','true','yes','on'):
        return False
    with _memory_write_engine().begin() as connection:
        rows = connection.execute(text("""
            SELECT a.id AS account_id, a.user_id AS owner, a.market_type, r.agent_key, r.run_id,
                   r.prompt_metadata->'memory_candidate' AS candidate
            FROM agent_runs r JOIN accounts a ON a.id=r.account_id AND NOT a.is_deleted
            JOIN users u ON u.id=a.user_id AND u.is_active='true'
            JOIN account_agent_configs c ON c.account_id=a.id AND c.agent_key=r.agent_key
                 AND c.enabled AND c.memory_write_enabled
            WHERE r.status='completed' AND r.agent_key IN ('analysis','decision')
              AND r.finished_at >= :since AND r.finished_at BETWEEN timezone('UTC',now()) - interval '7 days' AND timezone('UTC',now())
              AND r.prompt_metadata->>'memory_write_enabled'='true'
              AND r.prompt_metadata->'memory_candidate'->>'execution_mode' IN ('LIVE','SHADOW')
              AND r.prompt_metadata->'memory_candidate'->>'source' IS NOT NULL
              AND r.prompt_metadata->'memory_candidate'->>'symbol' IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM adaptive_memory_records m
                 WHERE m.account_id=r.account_id AND m.evidence_ref='cycle:'||r.run_id)
            ORDER BY r.finished_at DESC LIMIT 12
        """), {"since": MEMORY_START}).mappings().all()
        for row in rows:
            candidate = row.candidate
            if (candidate.get('role') != row.agent_key or candidate.get('market_type') != row.market_type
                    or not _permission(connection,row.account_id,row.agent_key,'write',market_type=row.market_type)):
                continue
            entity = (_equity_memory_entity(row.owner,row.account_id,row.agent_key,candidate['instrument_id'])
                      if row.market_type == 'US_EQUITY' else None)
            result = _stage_memory(connection,row.owner,row.account_id,'cycle:'+row.run_id,
                'factor_regime_insight' if row.agent_key == 'analysis' else 'strategy_lifecycle_lesson',
                candidate['execution_mode'],candidate['symbol'],candidate['source'],candidate,ttl=604800,entity=entity)
            if result.get('status') == 'QUEUED':
                return True
    return False


def recover_research_memory():
    """Recover the commit-to-memory gap without rerunning a research job or reviving revoked records."""
    if os.getenv('ADAPTIVE_MEMORY_ENABLED', '').strip().lower() not in {'1', 'true', 'yes', 'on'}:
        return False
    now = int(time.time())
    # Use the existing 30-day training-memory lifetime for recovery of recent completed jobs.
    since = datetime.fromtimestamp(max(now - 2592000, MEMORY_SINCE), timezone.utc).isoformat()
    with read_engine().connect() as connection:
        rows = connection.execute(text("""
            SELECT j.id, j.owner_id, j.account_id, a.market_type, j.finished_at
            FROM adaptive_strategy_research_jobs j
            JOIN accounts a ON a.id=j.account_id AND a.user_id=j.owner_id
                AND a.engine_type='FACTOR_DRIVEN' AND NOT a.is_deleted
            JOIN users u ON u.id=j.owner_id AND u.is_active='true'
            JOIN account_agent_configs c ON c.account_id=a.id AND c.agent_key='research'
                AND c.enabled AND c.memory_write_enabled
            WHERE (j.state='COMPLETED' OR (j.state='FAILED' AND EXISTS (
                    SELECT 1 FROM adaptive_research_experiments e WHERE e.job_id=j.id AND e.account_id=j.account_id
                      AND e.state='FAILED' AND e.error_code IN ('PYTHON_CODE_INVALID','PYTHON_CODE_POLICY_REJECTED','PYTHON_INVALID_RESULT')
                      AND e.dataset_sha256=COALESCE(j.result->'dataset'->>'data_hash',j.result->'python_dataset'->>'data_hash')
                )) OR (j.state='FAILED' AND j.error_code='PROFESSIONAL_RESEARCH_SOURCE_MISSING'
                    AND j.result->'professional_receipt'->>'state'='failed'
                    AND j.result->'usage'->>'unconfirmed'='false')) AND j.finished_at >= :since
                AND a.market_type=COALESCE(j.request->>'market_type','CRYPTO')
                AND COALESCE(j.result->'dataset'->>'data_hash',j.result->'python_dataset'->>'data_hash') IS NOT NULL
                AND NOT EXISTS (
                    SELECT 1 FROM adaptive_memory_records m
                    WHERE m.account_id=j.account_id AND m.evidence_ref='research:'||j.id
                )
            ORDER BY j.finished_at,j.id
        """), {'since': since}).mappings().all()
    for row in rows:
        finished = _epoch(row['finished_at'])
        if finished is None or not now - 2592000 <= finished <= now:
            continue
        # The same publisher checks account/market authorization, maturity, proof and idempotency.
        try:
            result = publish_research_memory(row['owner_id'], row['account_id'], row['id'], market_type=row['market_type'])
        except HTTPException as error:
            if error.status_code != 404:
                raise
            continue  # Account/instrument disappeared after the candidate read.
        if result.get('status') == 'QUEUED':
            return True
    return False


def recover_reflection_memory():
    """Restage one proven eligible result if the completion preceded its outbox transaction."""
    with read_engine().connect() as connection:
        records=connection.execute(text("""
            SELECT e.id,e.account_id,a.user_id AS owner FROM reflection_episodes e
            JOIN accounts a ON a.id=e.account_id
            JOIN users u ON u.id=a.user_id
            JOIN agent_runs r ON r.run_id=e.reflection_run_id AND r.account_id=e.account_id
                AND r.agent_key='reflection' AND r.status='succeeded'
            JOIN account_agent_configs c ON c.account_id=e.account_id AND c.agent_key='reflection'
                AND c.enabled AND c.memory_write_enabled
            WHERE e.closed_at >= :since AND e.status='completed' AND e.reflection->>'memory_candidate'='true'
              AND NOT a.is_deleted AND u.is_active='true'
              AND r.prompt_metadata->>'engine_type'='CONFIG_DRIVEN'
              AND NOT EXISTS(SELECT 1 FROM adaptive_memory_records m WHERE m.account_id=e.account_id
                             AND m.evidence_ref='reflection:'||e.id)
              AND NOT EXISTS(SELECT 1 FROM pending_memory_receipts p WHERE p.account_id=e.account_id
                             AND p.idempotency_key=e.account_id||':'||e.trade_id||':'||r.run_id||':'||'remember_trade_lesson')
            ORDER BY e.closed_at,e.id LIMIT 20
        """), {"since": MEMORY_START}).mappings().all()
    for record in records:
        result=publish_reflection_memory(record['owner'],record['account_id'],record['id'])
        if result.get('status')=='QUEUED':
            return True
    return False

def recover_outcome_memory():
    if os.getenv('ADAPTIVE_MEMORY_ENABLED','').lower() not in ('1','true','yes','on'):
        return False
    with read_engine().connect() as connection:
        rows=connection.execute(text("""
            SELECT o.id,o.account_id,a.user_id AS owner
            FROM adaptive_outcome_evaluations o
            JOIN accounts a ON a.id=o.account_id AND NOT a.is_deleted AND a.engine_type='FACTOR_DRIVEN'
            JOIN users u ON u.id=a.user_id AND u.is_active='true'
            JOIN adaptive_account_settings s ON s.account_id=a.id AND s.values->>'memory_enabled'='true'
            JOIN account_agent_configs c ON c.account_id=a.id AND c.agent_key='reflection' AND c.enabled AND c.memory_write_enabled
            JOIN adaptive_engine_events e ON e.target_id=o.id AND e.account_id=o.account_id AND e.owner_id=a.user_id
              AND e.target_type='outcome' AND e.event_type IN ('OUTCOME_MATURED','COUNTERFACTUAL_OUTCOME_MATURED')
              AND e.payload::jsonb=o.report::jsonb
            LEFT JOIN adaptive_trading_plans plan ON e.event_type='OUTCOME_MATURED' AND plan.id=o.target_id AND plan.account_id=o.account_id
            LEFT JOIN adaptive_engine_events origin ON e.event_type='COUNTERFACTUAL_OUTCOME_MATURED' AND origin.id=o.target_id AND origin.account_id=o.account_id
            WHERE o.state='MATURED' AND o.cutoff BETWEEN :since AND :now AND o.report->>'evidence_origin'='SHADOW'
              AND EXISTS (SELECT 1 FROM adaptive_engine_events r WHERE r.event_key='outcome-reflection:'||o.id
                  AND r.owner_id=a.user_id AND r.account_id=o.account_id AND r.event_type='REFLECTION_COMPLETED'
                  AND r.payload->'reflection'->>'lesson' IS NOT NULL AND r.available_at BETWEEN :now - 2592000 AND :now
                  AND (o.report->>'strategy_version_id'=COALESCE(plan.origin_strategy_version_id,origin.payload->>'selected_version_id')
                    OR (origin.event_type='SHADOW_CYCLE_COMPLETED' AND origin.payload->>'reason' IN ('NO_SELECTION','NO_READY_OPPORTUNITY')
                        AND origin.payload->>'status'='WAIT' AND r.payload->>'review_group' IS NOT NULL)))
              AND NOT EXISTS(SELECT 1 FROM adaptive_memory_records m WHERE m.account_id=o.account_id AND m.evidence_ref='outcome:'||o.id)
            ORDER BY o.cutoff DESC,o.id LIMIT 20
        """),{'now':int(time.time()), 'since': MEMORY_SINCE}).mappings().all()
    for row in rows:
        if publish_outcome_memory(row['owner'],row['account_id'],row['id']).get('status')=='QUEUED':
            return True
    return False
