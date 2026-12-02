"""Read an owner-scoped, published news factor at a historical instant."""
import time
from bisect import bisect_right
from types import SimpleNamespace

from sqlalchemy import text

from database.connection import read_engine
from services.evidence_hash import digest


def factor_evidence_key(definition, source):
    field = definition.parameters['field']
    if field == 'quality':
        inputs = sorted({fact['source'] for fact in source.facts})
    elif field in {'count', 'age'}:
        inputs = sorted(fact['available_at'] for fact in source.facts if fact.get('available_at') is not None)
    else:
        inputs = source.evidence_hash
    return digest([definition.owner_id, definition.definition_hash, inputs, source.evidence_hash,
                   source.available_at, 'GLOBAL', definition.algorithm_version])


def news_factor_asof(conn, owner_id, name, asof):
    lookup = {'owner_id': owner_id, 'name': name, 'asof': asof}
    definition = conn.execute(text('''
        SELECT id, owner_id, definition_hash, algorithm_version, parameters
        FROM news_factor_definitions
        WHERE owner_id = :owner_id AND name = :name AND active = true
    '''), lookup).mappings().one_or_none()
    if definition is None:
        return None
    latest = conn.execute(text('''
        SELECT id, evidence_hash, available_at, facts
        FROM macro_digest_versions WHERE owner_id = :owner_id AND available_at <= :asof
        ORDER BY available_at DESC, window_end DESC, id DESC LIMIT 1
    '''), lookup).mappings().one_or_none()
    row = conn.execute(text('''
        SELECT id, value, digest_id, digest_evidence_hash, definition_hash, available_at, expires_at
        FROM news_factor_snapshots
        WHERE owner_id = :owner_id AND factor_id = :factor_id AND definition_hash = :definition_hash
            AND available_at <= :asof
        ORDER BY CASE WHEN digest_evidence_hash = :preferred_hash THEN 0 ELSE 1 END,
            available_at DESC, id DESC LIMIT 1
    '''), {**lookup, 'factor_id': definition.id, 'definition_hash': definition.definition_hash,
           'preferred_hash': latest.evidence_hash if latest is not None else None}).mappings().one_or_none()
    if row is None:
        return None
    source = latest if latest is not None and latest.id == row.digest_id else conn.execute(text('''
        SELECT id, evidence_hash, available_at, facts
        FROM macro_digest_versions WHERE owner_id = :owner_id AND available_at <= :asof AND id = :digest_id
    '''), {**lookup, 'digest_id': row.digest_id}).mappings().one_or_none()
    return _factor_at(definition, latest, source, row, name, asof)


def _factor_at(definition, latest, source, row, name, asof):
    changed = latest is not None and latest.id != row.digest_id and (
        source is None or factor_evidence_key(definition, latest) != factor_evidence_key(definition, source)
    )
    field = definition.parameters['field']
    value = row.value
    if field in {'age', 'count'}:
        facts = source.facts if source is not None else []
        available = [fact['available_at'] for fact in facts if fact.get('available_at') is not None and fact['available_at'] <= asof]
        value = (asof - max(available)) / 3600 if field == 'age' and available else sum(t > asof - 86400 for t in available)
    reason = ('SOURCE_CHANGED_CACHE_PENDING' if changed else 'TTL_EXPIRED' if asof >= row.expires_at else None)
    return {'name': name, 'value': value, 'snapshot_id': row.id, 'definition_hash': row.definition_hash,
            'digest_id': row.digest_id, 'evidence_hash': row.digest_evidence_hash,
            'available_at': row.available_at, 'expires_at': row.expires_at,
            'state': 'FRESH' if reason is None else 'STALE', 'reason': reason}


def replay_news_factor(conn, owner_id, name, definition_hash, decisions):
    if not decisions:
        return
    lookup = {'owner': owner_id, 'name': name, 'hash': definition_hash, 'start': decisions[0], 'end': decisions[-1]}
    definition = conn.execute(text('''
        SELECT id, owner_id, definition_hash, algorithm_version, parameters
        FROM news_factor_definitions WHERE owner_id = :owner AND name = :name AND definition_hash = :hash
    '''), lookup).mappings().one_or_none()
    if definition is None:
        return
    digests = conn.execute(text('''
        SELECT id, owner_id, evidence_hash, available_at, facts FROM macro_digest_versions
        WHERE owner_id = :owner AND available_at <= :end AND (
            available_at > :start OR id = (SELECT id FROM macro_digest_versions
                WHERE owner_id = :owner AND available_at <= :start ORDER BY available_at DESC, id DESC LIMIT 1))
        ORDER BY available_at, id
    '''), lookup).mappings().all()
    snapshots = conn.execute(text('''
        SELECT s.id, s.value, s.digest_id, s.digest_evidence_hash, s.definition_hash, s.available_at, s.expires_at,
               d.available_at AS digest_available_at, d.facts AS digest_facts
        FROM news_factor_snapshots AS s
        JOIN macro_digest_versions AS d ON d.id = s.digest_id AND d.owner_id = s.owner_id
            AND d.evidence_hash = s.digest_evidence_hash AND d.available_at <= s.available_at
        WHERE s.owner_id = :owner AND s.factor_id = :id AND s.definition_hash = :hash AND s.available_at <= :end
        ORDER BY s.available_at, s.id
    '''), {**lookup, 'id': definition.id}).mappings().all()
    digest_times = [row.available_at for row in digests]
    available = iter(snapshots)
    pending = next(available, None)
    previous = None
    by_hash = {}
    for at in decisions:
        while pending is not None and pending.available_at <= at:
            previous = pending
            by_hash[pending.digest_evidence_hash] = pending
            pending = next(available, None)
        latest_index = bisect_right(digest_times, at) - 1
        latest = digests[latest_index] if latest_index >= 0 else None
        row = by_hash.get(latest.evidence_hash, previous) if latest is not None else previous
        if row is None:
            yield at, None
            continue
        if latest is not None and latest.id == row.digest_id:
            source = latest
        else:
            source = SimpleNamespace(facts=row.digest_facts, evidence_hash=row.digest_evidence_hash,
                                     available_at=row.digest_available_at)
        yield at, _factor_at(definition, latest, source, row, name, at)


def news_factor_history(owner_id, name, cutoff=None):
    now = int(time.time())
    cutoff = min(cutoff, now) if cutoff is not None else now
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as conn:
        active = conn.execute(text('''
            SELECT id FROM users WHERE id = :owner_id AND is_active = 'true'
        '''), {'owner_id': owner_id}).scalar_one_or_none()
        if active is None:
            return None
        rows = conn.execute(text('''
            SELECT s.id, s.value, s.digest_id, s.digest_evidence_hash AS evidence_hash,
                s.definition_hash, s.available_at, s.expires_at
            FROM news_factor_definitions AS d JOIN news_factor_snapshots AS s ON s.factor_id = d.id
            WHERE d.owner_id = :owner_id AND s.owner_id = :owner_id AND d.name = :name AND s.available_at <= :cutoff
            ORDER BY s.available_at DESC, s.id DESC LIMIT 30
        '''), {'owner_id': owner_id, 'name': name, 'cutoff': cutoff}).mappings().all()
        current = news_factor_asof(conn, owner_id, name, cutoff)
    return {'name': name, 'cutoff': cutoff, 'current': current, 'items': [dict(row) for row in rows]}
