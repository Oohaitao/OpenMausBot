"""GBrain access with Alpha-X account, provenance and delivery fences."""
import json
import os
import re
import time
from datetime import datetime, timezone
from functools import cache
from uuid import NAMESPACE_URL, uuid5

from sqlalchemy import create_engine, text

from database.connection import read_engine, source_pool_options
from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json, digest
from services.gbrain_client import SOURCE, MemoryUnavailable, call_memory_tool
from services.reflection_evidence import candidate_payload


MEMORY_TYPES = ('factor_regime_insight', 'strategy_research_finding', 'strategy_failure_pattern',
                'strategy_lifecycle_lesson')
RESEARCH_STATES = ('COMPLETED', 'FAILED')
RETIRED_INDEX_SOURCE = 'alpha-x-research-index'
CLASSIC_OPERATIONS = ('remember_trade_lesson', 'remember_pattern', 'correct_memory', 'withdraw_memory')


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
    if not config:
        raise MemoryUnavailable('QUANT_MEMORY_WRITER_NOT_CONFIGURED')
    return create_engine(config, pool_pre_ping=True, connect_args={'connect_timeout': 5}, **source_pool_options())


def _permission(connection, account_id, agent_key, capability):
    engine=connection.execute(text('SELECT engine_type FROM accounts WHERE id=:account'),
                              {'account':account_id}).scalar_one_or_none()
    if engine=='CONFIG_DRIVEN':
        if agent_key!='reflection' or os.getenv('GBRAIN_ENABLED','').lower() not in {'1','true','yes','on'}:
            return False
        return connection.execute(text(f"""
            SELECT EXISTS(SELECT 1 FROM account_agent_configs
              WHERE account_id=:account AND agent_key=:agent AND enabled AND memory_{capability}_enabled)
        """),{'account':account_id,'agent':agent_key}).scalar_one()
    if os.getenv('ADAPTIVE_MEMORY_ENABLED', '').strip().lower() not in {'1', 'true', 'yes', 'on'}:
        return False
    return connection.execute(text(f'''
        SELECT EXISTS (
            SELECT 1 FROM adaptive_account_settings AS settings
            JOIN account_agent_configs AS agent ON agent.account_id = settings.account_id
            WHERE settings.account_id = :account_id AND settings.values ->> 'memory_enabled' = 'true'
              AND agent.agent_key = :agent AND agent.enabled AND agent.memory_{capability}_enabled
        )
    '''), {'account_id': account_id, 'agent': agent_key}).scalar_one()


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


def _proof(row, as_of, cutoff):
    payload = row.payload
    if not isinstance(payload, dict) or digest(payload) != row.content_hash or not _compact_finding(payload):
        return False
    if row.research_state:
        dataset = (row.research_result or {}).get('dataset') or {}
        closed = _epoch(row.research_finished)
        request = row.research_request or {}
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


def recall_research_memory(owner_id, account_id, symbol, source, *, as_of, training_cutoff,
                           exclude_job_id=None, limit=5, topic=None, factors=()):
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
        rows = connection.execute(text('''
            SELECT memory.*, job.state AS research_state, job.finished_at AS research_finished,
                   job.request AS research_request, job.result AS research_result,
                   evaluation.state AS evaluation_state, evaluation.created_at AS evaluation_created,
                   evaluation.strategy_hash, evaluation.dataset_hash, evaluation.cost_model_hash
            FROM adaptive_memory_records AS memory
            LEFT JOIN adaptive_strategy_research_jobs AS job
                ON memory.evidence_ref = 'research:' || job.id AND job.owner_id = :owner AND job.account_id = :account
            LEFT JOIN adaptive_strategy_validation_runs AS evaluation
                ON memory.evidence_ref = 'evaluation:' || evaluation.id AND evaluation.owner_id = :owner
                   AND evaluation.strategy_version_id = memory.strategy_version_id
            WHERE memory.account_id = :account AND memory.engine_type = 'FACTOR_DRIVEN'
                AND memory.scope = 'ACCOUNT_PRIVATE' AND memory.symbol = :symbol AND memory.market_source = :source
                AND memory.created_at <= :as_of AND memory.revoked_at IS NULL
                AND (memory.expires_at IS NULL OR memory.expires_at > :as_of)
                AND memory.evidence_ref <> :exclude
            ORDER BY memory.created_at DESC, memory.id
        '''), params).mappings().all()
    proof = [row for row in rows if row.memory_type in MEMORY_TYPES and _proof(row, as_of, training_cutoff)]
    if not proof:
        return {**empty, 'remote': 'LOCAL_PROOF_REQUIRED', 'status': 'EMPTY'}
    ranks = {}
    try:
        question = ' '.join(filter(None, (symbol, source, topic or '', *tuple(factors)[:24], 'research evidence findings')))
        data = call_memory_tool('recall', {'query': question, 'question': question, 'limit': 16,
                                           'budget_tokens': 4_000, 'budget_policy': 'query_first', 'return_unit': 'chunk'})
        facts = data.get('facts')
        if not isinstance(facts, list):
            raise MemoryUnavailable('GBRAIN_RECALL_INVALID')
        visible_ids = {str(row.gbrain_id) for row in proof if row.gbrain_id}
        for fact in facts:
            if isinstance(fact, dict) and (fact.get('source_id') or fact.get('sourceId')) == SOURCE and not (
                    fact.get('expired_at') or fact.get('superseded_by')):
                identity = fact.get('id')
                if type(identity) in (str, int) and str(identity) in visible_ids:
                    ranks.setdefault(str(identity), len(ranks))
        remote = 'AVAILABLE' if ranks else 'NO_VISIBLE_MATCHES'
    except MemoryUnavailable:
        remote = 'UNAVAILABLE'
    names = {str(name).casefold() for name in factors}
    def rank(row):
        request = row.research_request or {}
        saved_topic = request.get('topic_key') or request.get('family') or row.payload.get('topic_key')
        overlap = len(names & {str(name).casefold() for name in (request.get('factors') or [])})
        return (-int(bool(topic and topic == saved_topic)), -overlap, ranks.get(row.gbrain_id, len(ranks)),
                -row.created_at, row.id)
    items = []
    identities = set()
    for row in sorted(proof, key=rank):
        identity = (row.content_hash, row.evidence_ref)
        if identity in identities:
            continue
        identities.add(identity)
        items.append({'memory_id': row.id, 'gbrain_id': row.gbrain_id, 'type': row.memory_type,
                      'finding': _compact_finding(row.payload), 'verification_status': row.verification_status,
                      'evidence_ref': row.evidence_ref, 'content_hash': row.content_hash,
                      'knowledge_available_at': row.created_at})
        if len(items) >= min(8, max(1, limit)):
            break
    return {**empty, 'status': 'AVAILABLE', 'items': items, 'remote': remote}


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


def read_quant_memory_history(owner_id, account_id, *, memory_id=None, limit=60):
    params = {'account': account_id, 'memory_id': memory_id or '', 'limit': limit}
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        require_owned_account(account_id, owner_id, connection=connection)
        records = connection.execute(text('''
            SELECT memory.id, memory.entity, memory.scope, memory.engine_type, memory.memory_type, memory.symbol, memory.market_source,
                   memory.evidence_ref, memory.evidence_origin, memory.verification_status, memory.content_hash,
                   memory.created_at, memory.verified_at, memory.revoked_at, memory.expires_at, memory.gbrain_id,
                   memory.payload ->> 'finding' AS finding, receipt.id AS receipt_id,
                   receipt.status AS receipt_status, receipt.error_code AS receipt_error,receipt.operation AS receipt_operation,
                   receipt.payload -> 'delivery_receipt' ->> 'received_at' AS receipt_delivered_at
            FROM adaptive_memory_records AS memory
            LEFT JOIN LATERAL (
                SELECT id, status, error_code, payload, operation FROM pending_memory_receipts
                WHERE account_id = :account AND payload ->> 'adaptive_memory_id' = memory.id
                ORDER BY (operation='adaptive_forget') DESC,updated_at DESC, id DESC LIMIT 1
            ) AS receipt ON true
            WHERE memory.account_id = :account AND (:memory_id = '' OR memory.id = :memory_id)
            ORDER BY memory.created_at DESC, memory.id LIMIT :limit
        '''), params).mappings().all()
        episodes = connection.execute(text('''
            SELECT id, trade_id, symbol, market_source, status, reflection_run_id, created_at, closed_at, error_code
            FROM reflection_episodes WHERE account_id = :account ORDER BY created_at DESC, id DESC LIMIT :limit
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
    return {
        'items': [dict(row) for row in records],
        'episodes': [dict(row) for row in episodes],
        'legacy_receipts': [dict(row) for row in old_receipts],
        'matured_outcomes': [dict(row) for row in outcomes],
        'legacy_mappings': legacy['items'] if legacy else [],
        'mapping_summary': legacy['summary'] if legacy else None,
        'identities': legacy['identities'] if legacy else None,
    }


def publish_research_memory(owner_id, account_id, job_id):
    try:
        writer = _memory_write_engine()
    except MemoryUnavailable as error:
        return {'status': 'UNAVAILABLE', 'reason': str(error)}
    params = {'owner': owner_id, 'account': account_id, 'job': str(job_id)}
    with writer.begin() as connection:
        require_owned_account(account_id, owner_id, connection=connection)
        if not _permission(connection, account_id, 'research', 'write'):
            return {'status': 'DISABLED'}
        connection.execute(text('SELECT pg_advisory_xact_lock(hashtextextended(:operation, 0))'),
                           {'operation': f'openmausbot:research-memory:{account_id}:{job_id}'})
        row = connection.execute(text('''
            SELECT request, result, state, finished_at FROM adaptive_strategy_research_jobs
            WHERE id = :job AND owner_id = :owner AND account_id = :account
        '''), params).mappings().one_or_none()
        if row is None or row.state not in RESEARCH_STATES or row.finished_at is None:
            return {'status': 'UNAVAILABLE', 'reason': 'RESEARCH_NOT_MATURE'}
        result, request = row.result or {}, row.request or {}
        dataset, conclusion = result.get('dataset') or {}, result.get('conclusion')
        dataset_hash, cutoff = dataset.get('data_hash'), dataset.get('training_cutoff')
        summary = (conclusion.get('summary') or conclusion.get('conclusion')) if isinstance(conclusion, dict) else conclusion
        if not isinstance(dataset_hash, str) or not dataset_hash or type(cutoff) is not int or not isinstance(summary, str) or not summary:
            return {'status': 'UNAVAILABLE', 'reason': 'RESEARCH_PROOF_MISSING'}
        payload = {'finding': summary[:600], 'research_job_id': str(job_id), 'dataset_hash': dataset_hash,
                   'training_cutoff': cutoff, 'topic_key': request.get('topic_key'), 'scope': 'ACCOUNT_PRIVATE'}
        return _stage_memory(connection, owner_id, account_id, 'research:' + str(job_id),
                             'strategy_research_finding', 'RESEARCH_EXPERIMENT', request.get('symbol'),
                             request.get('market_source'), payload, ttl=2592000)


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
            WHERE outcome.id = :outcome AND outcome.account_id = :account AND outcome.state = 'MATURED'
                AND outcome.horizon_seconds > 0 AND outcome.report->>'evidence_origin' = 'SHADOW'
            ORDER BY e.available_at, e.id LIMIT 1
        '''), params).mappings().one_or_none()
        if row is None or row.version_id is None or row.report.get('interpretation') not in (
                'OBSERVED_MARKET_MOVE_NOT_EXECUTABLE_PROFIT', 'COUNTERFACTUAL_MARKET_MOVE_NOT_EXECUTABLE_PROFIT'):
            return {'status': 'UNAVAILABLE', 'reason': 'OUTCOME_PROOF_MISSING'}
        payload = {'finding': '成熟影子任务的市场观察，仅供研究复盘。', 'outcome_id': str(outcome_id),
                   'target_id': row.target_id, 'matured_at': row.cutoff, 'horizon_seconds': row.horizon_seconds,
                   'interpretation': row.report['interpretation'], 'outcome_hash': digest(row.report),
                   'scope': 'ACCOUNT_PRIVATE'}
        return _stage_memory(connection, owner_id, account_id, 'outcome:' + str(outcome_id),
                             'strategy_lifecycle_lesson', 'SHADOW', row.symbol, row.market_source, payload,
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
                  payload, *, ttl=None, strategy_version_id=None,engine_type='FACTOR_DRIVEN'):
    if not symbol or source not in ('binance', 'hyperliquid'):
        return {'status': 'UNAVAILABLE', 'reason': 'MEMORY_SOURCE_MISSING'}
    content_hash = digest(payload)
    identity = f'adaptive:{account_id}:{evidence_ref}:{content_hash}'
    now = int(time.time())
    record = {'id': str(uuid5(NAMESPACE_URL, identity)), 'account': account_id,
              'entity': f'alpha-arena-account-{account_id}' if engine_type=='CONFIG_DRIVEN' else os.getenv('ADAPTIVE_NAMESPACE', 'alpha:adaptive').replace(':', '-') + f'-account-{account_id}',
              'engine_type':engine_type,
              'type': memory_type, 'symbol': symbol, 'source': source, 'origin': origin, 'version': strategy_version_id,
              'evidence_ref': evidence_ref, 'hash': content_hash, 'payload': canonical_json(payload), 'now': now,
              'expires_at': now + ttl if ttl is not None else None}
    existing = connection.execute(text('''
            SELECT id, gbrain_id, revoked_at FROM adaptive_memory_records
            WHERE account_id = :account AND evidence_ref = :evidence_ref ORDER BY created_at, id LIMIT 1
    '''), record).mappings().one_or_none()
    if existing is not None:
        return {'status': 'REVOKED' if existing.revoked_at else 'RECORDED', 'memory_id': existing.id, 'gbrain_id': existing.gbrain_id}
    connection.execute(text('''
            INSERT INTO adaptive_memory_records (
                id, account_id, engine_type, scope, entity, memory_type, symbol, market_source, evidence_ref,
                content_hash, evidence_origin, verification_status, payload, created_at, expires_at, strategy_version_id
            ) VALUES (:id, :account, :engine_type, 'ACCOUNT_PRIVATE', :entity, :type, :symbol, :source,
                :evidence_ref, :hash, :origin, 'PROVISIONAL', CAST(:payload AS json), :now, :expires_at, :version)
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
           'payload': canonical_json({'adaptive_memory_id': record['id'], 'source_id': SOURCE,
                                      'owner_id': owner_id, 'producer': 'OpenMausBot'})})
    return {'status': 'QUEUED', 'memory_id': record['id'], 'receipt_id': receipt_id}


def _remember_fact(entity,key,fact,provenance):
    result=call_memory_tool('remember',{
        'entity':entity,'infer_entity':False,'kind':'belief','visibility':'private',
        'content_origin':'inferred','provenance':provenance,
        'request_id':str(uuid5(NAMESPACE_URL,key)),'fact':canonical_json(fact)})
    response_source=result.get('source_id') or result.get('sourceId')
    response_id=result.get('id')
    if (response_source is not None and response_source!=SOURCE
            or result.get('state') not in (None,'committed')
            or result.get('status') not in ('inserted','duplicate','superseded')
            or type(response_id) not in (str,int) or not 0<len(str(response_id))<=100):
        raise MemoryUnavailable('GBRAIN_WRITE_NOT_COMMITTED')
    return str(response_id)


def _finish_receipt(connection,item,status,error,payload):
    connection.execute(text("""
        UPDATE pending_memory_receipts SET status=:status,error_code=:error,attempts=attempts+1,
            payload=CAST(:payload AS json),updated_at=timezone('UTC',now()),
            next_attempt_at=timezone('UTC',now())+:delay*interval '1 second' WHERE id=:id
    """),{'status':status,'error':error,'payload':canonical_json(payload),
          'delay':min(300,15*2**item.attempts),'id':item.id})


def _delivery_receipt(payload,remote_id):
    return {**payload,'delivery_receipt':{'memory_id':remote_id,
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
          AND p.next_attempt_at<=timezone('UTC',now()) AND p.attempts<p.max_attempts
          AND a.engine_type='CONFIG_DRIVEN' AND NOT a.is_deleted AND u.is_active='true'
          AND EXISTS(SELECT 1 FROM account_agent_configs c WHERE c.account_id=a.id AND c.agent_key='reflection'
              AND c.enabled AND c.memory_write_enabled)
        ORDER BY p.next_attempt_at,p.id LIMIT 1 FOR UPDATE OF p SKIP LOCKED
    """)).mappings().one_or_none()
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
        remote_id=_remember_fact(f'alpha-arena-account-{item.account_id}',item.idempotency_key,fact,
            'Alpha-Arena structured reflection; '+fact['provenance']['trade_id'][:200])
        payload=_delivery_receipt(payload,remote_id)
    except MemoryUnavailable as failure:
        status='pending' if item.attempts+1<item.max_attempts else 'exhausted'
        error=str(failure)
    except (KeyError,ValueError,TypeError):
        status,error='exhausted','CLASSIC_MEMORY_RECEIPT_INVALID'
    _finish_receipt(connection,item,status,error,payload)
    return True


def revoke_memory(owner,account,memory_id):
    now=int(time.time())
    with _memory_write_engine().begin() as connection:
        require_owned_account(account,owner,connection=connection)
        args={'account':account,'id':memory_id,'now':now}
        row=connection.execute(text("""
            SELECT id,symbol,entity,engine_type,scope,revoked_at,gbrain_id FROM adaptive_memory_records
            WHERE account_id=:account AND id=:id FOR UPDATE
        """),args).mappings().one_or_none()
        if row is None or row['scope']!='ACCOUNT_PRIVATE':
            raise ValueError('MEMORY_NOT_OWNED')
        entity=os.getenv('ADAPTIVE_NAMESPACE','alpha:adaptive').replace(':','-')+f'-account-{account}'
        if row['engine_type']!='FACTOR_DRIVEN' or row['entity']!=entity:
            raise ValueError('MEMORY_SCOPE_MISMATCH')
        if row['revoked_at'] is None:
            connection.execute(text('UPDATE adaptive_memory_records SET revoked_at=:now WHERE account_id=:account AND id=:id'),args)
            connection.execute(text("""
                INSERT INTO adaptive_engine_events(id,owner_id,account_id,symbol,event_type,target_type,target_id,event_key,occurred_at,available_at,payload)
                VALUES(:event,:owner,:account,:symbol,'MEMORY_REVOKED','memory',:id,:key,:now,:now,CAST(:payload AS json))
                ON CONFLICT(event_key) DO NOTHING
            """),{**args,'event':str(uuid5(NAMESPACE_URL,'memory-revoked:'+memory_id)),
                'owner':owner,'symbol':row['symbol'],'key':'memory-revoked:'+memory_id,'payload':canonical_json({'reason':'user_revoked'})})
        connection.execute(text("""
            UPDATE pending_memory_receipts SET status='cancelled',updated_at=timezone('UTC',now())
            WHERE account_id=:account AND payload->>'adaptive_memory_id'=:id
              AND operation IN ('adaptive_remember','adaptive_index_remember') AND status!='succeeded'
        """),args)
        key='adaptive-forget:'+memory_id
        connection.execute(text("""
            INSERT INTO pending_memory_receipts(id,account_id,idempotency_key,operation,payload,status,attempts,max_attempts,next_attempt_at,created_at,updated_at)
            VALUES(:receipt,:account,:key,'adaptive_forget',CAST(:payload AS json),'pending',0,100,timezone('UTC',now()),timezone('UTC',now()),timezone('UTC',now()))
            ON CONFLICT(idempotency_key) DO NOTHING
        """),{**args,'receipt':str(uuid5(NAMESPACE_URL,key)),'key':key,
            'payload':canonical_json({'adaptive_memory_id':memory_id,'source_id':SOURCE,'owner_id':owner,'producer':'OpenMausBot'})})
        connection.execute(text("""
            UPDATE pending_memory_receipts SET payload=CAST(CAST(payload AS jsonb)||CAST(:payload AS jsonb) AS json), status='pending',
                error_code=NULL,next_attempt_at=timezone('UTC',now()),updated_at=timezone('UTC',now())
            WHERE account_id=:account AND idempotency_key=:key AND operation='adaptive_forget'
              AND status IN ('pending','cancelled','exhausted') AND attempts<max_attempts
              AND payload->>'adaptive_memory_id'=:id AND COALESCE(payload->>'producer','')=''
              AND COALESCE(payload->>'source_id',payload->>'index_source','default')='default'
        """),{**args,'key':key,'payload':canonical_json({'adaptive_memory_id':memory_id,'source_id':SOURCE,
            'owner_id':owner,'producer':'OpenMausBot','legacy_receipt_adopted':True})})
        receipt=connection.execute(text("SELECT id,status,error_code FROM pending_memory_receipts WHERE account_id=:account AND idempotency_key=:key"),
            {'account':account,'key':key}).mappings().one()
        return {'memory_id':memory_id,'revoked_at':row['revoked_at'] or now,'receipt':dict(receipt)}


def _deliver_revoked_memory(connection):
    item=connection.execute(text("""
        SELECT p.id,p.account_id,p.idempotency_key,p.payload,p.attempts,p.max_attempts,m.gbrain_id,
            m.revoked_at,m.entity,m.evidence_ref,m.content_hash,m.payload AS memory_payload,a.user_id AS owner
        FROM pending_memory_receipts p JOIN adaptive_memory_records m
            ON m.id=p.payload->>'adaptive_memory_id' AND m.account_id=p.account_id
        JOIN accounts a ON a.id=m.account_id JOIN users u ON u.id=a.user_id
        WHERE p.operation='adaptive_forget' AND p.status='pending'
          AND p.payload->>'producer'='OpenMausBot' AND p.payload->>'source_id'='default'
          AND p.attempts<p.max_attempts AND p.next_attempt_at<=timezone('UTC',now())
          AND NOT a.is_deleted AND u.is_active='true'
        ORDER BY p.next_attempt_at,p.id LIMIT 1 FOR UPDATE OF p,m SKIP LOCKED
    """)).mappings().one_or_none()
    if item is None:
        return False
    payload=item.payload
    status,error='succeeded',None
    if not item.revoked_at or payload.get('owner_id')!=item.owner:
        status,error='cancelled','MEMORY_REVOCATION_SCOPE_CHANGED'
    else:
        try:
            if item.gbrain_id:
                proven=connection.execute(text("""
                    SELECT EXISTS(SELECT 1 FROM pending_memory_receipts WHERE account_id=:account
                      AND operation='adaptive_remember' AND status='succeeded'
                      AND payload->>'adaptive_memory_id'=:id AND payload->>'source_id'='default'
                      AND payload->'delivery_receipt'->>'memory_id'=:remote)
                """),{'account':item.account_id,'id':payload['adaptive_memory_id'],'remote':item.gbrain_id}).scalar_one()
                if not proven:
                    # Historical Alpha-X receipts omit source_id. Verify the actual default
                    # fact, not merely a reused remote numeric identifier.
                    reply=call_memory_tool('recall',{'entity':item.entity,'limit':100})
                    facts=reply.get('facts')
                    if not isinstance(facts,list):
                        raise MemoryUnavailable('GBRAIN_RECALL_INVALID')
                    for fact in facts:
                        if (not isinstance(fact,dict) or (fact.get('source_id') or fact.get('sourceId'))!=SOURCE
                            or str(fact.get('id'))!=str(item.gbrain_id) or fact.get('entity_slug')!=item.entity
                            or fact.get('superseded_by') or fact.get('expired_at')):
                            continue
                        raw=fact.get('fact')
                        try:
                            body=json.loads(raw) if isinstance(raw,str) else raw
                        except ValueError:
                            continue
                        if (isinstance(body,dict) and body.get('schema_version')=='adaptive_memory_v2'
                            and body.get('memory_id')==payload['adaptive_memory_id']
                            and body.get('account_id')==item.account_id and body.get('evidence_ref')==item.evidence_ref
                            and all(body.get(key)==value for key,value in item.memory_payload.items())):
                            proven=True
                            payload={**payload,'identity_proof':'DEFAULT_RECALL_MATCHED_LEGACY_FACT'}
                            break
                    if not proven:
                        raise MemoryUnavailable('MEMORY_DEFAULT_SOURCE_IDENTITY_UNVERIFIED')
                result=call_memory_tool('forget',{'id':item.gbrain_id,
                    'request_id':str(uuid5(NAMESPACE_URL,item.idempotency_key)),
                    'reason':'User revoked account-private research memory','semantic_review':False})
                source=result.get('source_id') or result.get('sourceId')
                if source not in (None,SOURCE) or result.get('state')!='committed' or result.get('expired') is not True or result.get('already_absent'):
                    raise MemoryUnavailable('MEMORY_REMOTE_REVOCATION_UNVERIFIED')
                payload=_delivery_receipt(payload,item.gbrain_id)
                payload['delivery_receipt']['confirmation']='REMOTE_FORGET_COMMITTED'
            else:
                # No stored remote ID does not establish remote absence after an uncertain write.
                attempted=connection.execute(text("""
                    SELECT EXISTS(SELECT 1 FROM pending_memory_receipts WHERE account_id=:account
                    AND operation='adaptive_remember' AND payload->>'adaptive_memory_id'=:id AND attempts>0)
                """),{'account':item.account_id,'id':payload['adaptive_memory_id']}).scalar_one()
                if attempted:
                    raise MemoryUnavailable('MEMORY_REMOTE_ID_UNVERIFIED')
                payload=_delivery_receipt(payload,payload['adaptive_memory_id'])
                payload['delivery_receipt']['confirmation']='LOCAL_ONLY_NO_DELIVERY_ATTEMPT'
        except MemoryUnavailable as failure:
            status='pending' if item.attempts+1<item.max_attempts else 'exhausted'
            error=str(failure)
    _finish_receipt(connection,item,status,error,payload)
    return True


def deliver_pending_memory():
    writer = _memory_write_engine()
    with writer.begin() as connection:
        if _deliver_revoked_memory(connection):
            return True
        item = connection.execute(text('''
            SELECT receipt.id, receipt.account_id, receipt.idempotency_key, receipt.attempts, receipt.max_attempts,
                   receipt.payload AS receipt_payload, account.user_id AS current_owner_id,
                   owner.is_active AS owner_active, account.is_deleted AS account_deleted,
                   memory.id AS memory_id, memory.entity, memory.engine_type,memory.memory_type, memory.evidence_ref, memory.payload,
                   memory.content_hash, memory.revoked_at, memory.expires_at, memory.gbrain_id,memory.symbol,memory.market_source
            FROM pending_memory_receipts AS receipt
            JOIN adaptive_memory_records AS memory ON memory.id = (receipt.payload ->> 'adaptive_memory_id')
                AND memory.account_id = receipt.account_id
            JOIN accounts AS account ON account.id = memory.account_id
            JOIN users AS owner ON owner.id = account.user_id
            WHERE receipt.operation = 'adaptive_remember' AND receipt.status = 'pending'
                AND receipt.payload ->> 'source_id' = 'default' AND receipt.payload ->> 'producer' = 'OpenMausBot'
                AND receipt.next_attempt_at <= timezone('UTC', now())
            ORDER BY receipt.next_attempt_at, receipt.id LIMIT 1 FOR UPDATE OF receipt, memory SKIP LOCKED
        ''')).mappings().one_or_none()
        if item is None:
            return _deliver_classic_pending(connection)
        status, error = 'succeeded', None
        receipt_payload = item.receipt_payload
        remote_id = item.gbrain_id
        agent = 'reflection' if item.evidence_ref.startswith(('outcome:', 'reflection:')) else 'research'
        if item.account_deleted or item.owner_active != 'true' or receipt_payload.get('owner_id') != item.current_owner_id:
            status, error = 'cancelled', 'MEMORY_OWNER_CHANGED'
        elif item.revoked_at is not None or item.expires_at is not None and item.expires_at <= int(time.time()):
            status, error = 'cancelled', 'MEMORY_NOT_CURRENT'
        elif not _permission(connection, item.account_id, agent, 'write'):
            status, error = 'cancelled', 'MEMORY_WRITE_DISABLED'
        elif digest(item.payload) != item.content_hash:
            status, error = 'exhausted', 'MEMORY_HASH_MISMATCH'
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
                        'verification_status':'PROVISIONAL','evidence_ref':item.evidence_ref}
                remote_id=_remember_fact(item.entity,item.idempotency_key,fact,item.evidence_ref)
                connection.execute(text('UPDATE adaptive_memory_records SET gbrain_id = :id WHERE id = :memory_id'),
                                   {'id': remote_id, 'memory_id': item.memory_id})
            except MemoryUnavailable as failure:
                error = str(failure)
                status = 'pending' if item.attempts + 1 < item.max_attempts else 'exhausted'
            except (KeyError,TypeError):
                status,error='exhausted','MEMORY_PAYLOAD_INVALID'
        if status == 'succeeded' and remote_id and 'delivery_receipt' not in receipt_payload:
            receipt_payload=_delivery_receipt(receipt_payload,remote_id)
        _finish_receipt(connection,item,status,error,receipt_payload)
    return True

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
            WHERE e.status='completed' AND e.reflection->>'memory_candidate'='true'
              AND NOT a.is_deleted AND u.is_active='true'
              AND r.prompt_metadata->>'engine_type'='CONFIG_DRIVEN'
              AND NOT EXISTS(SELECT 1 FROM adaptive_memory_records m WHERE m.account_id=e.account_id
                             AND m.evidence_ref='reflection:'||e.id)
              AND NOT EXISTS(SELECT 1 FROM pending_memory_receipts p WHERE p.account_id=e.account_id
                             AND p.idempotency_key=e.account_id||':'||e.trade_id||':'||r.run_id||':remember_trade_lesson')
            ORDER BY e.closed_at,e.id LIMIT 20
        """)).mappings().all()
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
            WHERE o.state='MATURED' AND o.cutoff<=:now AND o.report->>'evidence_origin'='SHADOW'
              AND COALESCE(plan.origin_strategy_version_id,origin.payload->>'selected_version_id') IS NOT NULL
              AND NOT EXISTS(SELECT 1 FROM adaptive_memory_records m WHERE m.account_id=o.account_id AND m.evidence_ref='outcome:'||o.id)
            ORDER BY o.cutoff,o.id LIMIT 20
        """),{'now':int(time.time())}).mappings().all()
    for row in rows:
        if publish_outcome_memory(row['owner'],row['account_id'],row['id']).get('status')=='QUEUED':
            return True
    return False
