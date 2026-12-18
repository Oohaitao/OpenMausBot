"""Role-scoped recall from the same proven evidence as the research worker."""
import time

from sqlalchemy.exc import SQLAlchemyError

from database.connection import read_engine
from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json
from services.gbrain_client import SOURCE
from services.quant_memory import (MEMORY_TYPES, _evidence_rows, _permission, _proof, current_findings, distinct_observations, evidence_context,
                                   recall_linked_evidence, research_memory_layer)
from .account_market_profile import project_market


def market_fingerprint(market):
    from services.market_snapshot_factors import finite
    data=project_market(market,'analysis').get('market_context') or {}
    regime=data.get('regime') or {}
    tf=regime.get('timeframe')
    if tf not in ('3m','15m','1h','4h'):tf=None
    allowed={'ema20_deviation','ema50_deviation','rsi14','atr14','macd_histogram',
             'price_atr','price_range_atr','volume_ratio_20','return_10','cvd_ratio','oi_delta'}
    factors={key:value for key,value in ((data.get('factors') or {}).get(tf) or {}).items() if key in allowed and finite(value)}
    label=regime.get('regime') if regime.get('status')=='available' else None
    if not isinstance(label,str) or not 0<len(label)<=80:label=None
    if regime.get('status')=='unavailable' or not (data.get('technical') or {}).get(tf):
        factors={};label=None
    result={'version':'market_fingerprint_v1','symbol':market['symbol'],'timeframe':tf,
            'regime':label,'factors':factors,'status':'available' if label or factors else 'unavailable',
            'reason':None if label or factors else 'original_factors_and_regime_unavailable'}
    if len(canonical_json(result).encode())>1600:
        result.update(factors={},status='unavailable',reason='fingerprint_size_limit')
    return result


def memory_usage(memory, output, role):
    """Bind claims to the frozen revision. A retrieved item alone is never an adoption."""
    shown = {item['memory_id']: item for item in memory.get('items', [])}
    refs = set(getattr(output, 'supporting_evidence', []))
    refs.update(getattr(getattr(output, 'intent', None) or output, 'memory_refs', []))
    claims = {entry.memory_id: entry for entry in getattr(output, 'memory_usage', [])}
    if claims.keys() - shown.keys() or len(claims) != len(getattr(output, 'memory_usage', [])):
        raise ValueError('MEMORY_USE_NOT_FROZEN')
    items = []
    for key, item in shown.items():
        entry = claims.get(key)
        items.append({'role': role, 'memory_id': key, 'content_hash': item.get('content_hash'),
                      'memory_layer': item.get('memory_layer'), 'knowledge_available_at': item.get('knowledge_available_at'),
                      'evidence_ref': item.get('evidence_ref'),
                      'use': 'cited' if key in refs else 'seen',
                      **(entry.model_dump() if entry else {})})
    return items


def recall_role_memory(owner, account, role, symbol, source, versions, *, as_of, limit=3, fingerprint=None):
    if role not in ('analysis', 'decision'):
        raise ValueError('CYCLE_MEMORY_ROLE_INVALID')
    empty = {'purpose': role, 'source': SOURCE, 'items': [], 'status': 'DISABLED',
             'usage': 'HISTORICAL_LESSONS_NOT_TRADE_AUTHORITY'}
    at = min(int(as_of), int(time.time()))
    try:
        with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
            require_owned_account(account, owner, connection=connection)
            if not _permission(connection, account, role, 'read'):
                return empty
            records = _evidence_rows(connection, {'owner': owner, 'account': account, 'symbol': symbol,
                                     'source': source, 'as_of': at, 'exclude': ''}, versions=versions or [])
    except SQLAlchemyError:
        return {**empty, 'status': 'UNAVAILABLE', 'reason': 'MEMORY_SOURCE_UNAVAILABLE'}

    def relevant(row):
        if row.memory_type not in MEMORY_TYPES or not _proof(row, at, at):
            return False
        if row.payload.get('execution_failure'):
            return False
        known = row.payload.get('fingerprint') or {}
        if known.get('status') == 'available' and (fingerprint or {}).get('status') == 'available':
            return all(not known.get(key) or not fingerprint.get(key) or fingerprint[key] == known[key]
                       for key in ('symbol', 'timeframe', 'regime'))
        return True

    records = current_findings([row for row in records if relevant(row)])
    if not records:
        return {**empty, 'status': 'EMPTY', 'eligible_sources': 0}
    ranks, remote, visibility = recall_linked_evidence(records, f'{symbol} {source} lessons and counter-evidence', limit=8)
    ranked = sorted(records, key=lambda r: (not bool(r.strategy_version_id),
                    ranks.get(str(r.gbrain_id), len(ranks)), -r.created_at, r.id))
    # Reserve one place within the same budget for the most recent counterexample.
    contrary = max((r for r in ranked if r.payload.get('counter_evidence') or
                    r.memory_type == 'strategy_failure_pattern'), key=lambda r: r.created_at, default=None)
    if contrary is not None and ranked[0].id != contrary.id:
        ranked.insert(1, contrary)
    items, seen = [], set()
    for row in distinct_observations(ranked):
        if row.evidence_ref in seen:
            continue
        seen.add(row.evidence_ref)
        items.append({'memory_id': row.id, 'gbrain_id': row.gbrain_id, 'type': row.memory_type,
                      'strategy_version_id': row.strategy_version_id, 'finding': row.payload['finding'][:500],
                      'verification_status': row.verification_status, 'evidence_ref': row.evidence_ref,
                      'memory_layer': research_memory_layer(row), 'evidence': evidence_context(row),
                      'content_hash': row.content_hash, 'knowledge_available_at': max(row.created_at, row.verified_at or 0)})
        if len(items) >= min(3, max(1, limit)):
            break
    return {**empty, 'status': 'AVAILABLE', 'remote': remote, 'items': items, 'knowledge_asof': at,
            'remote_visibility': visibility, 'eligible_sources': len({row.evidence_ref for row in records}),
            'evidence_source': 'LOCAL_VERIFIED_EVIDENCE'}
