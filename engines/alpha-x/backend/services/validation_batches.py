"""Frozen formal-replay reservations for a completed native candidate batch.

A batch reserves windows before formal replay, not before training. All members
remain exploratory same-window evidence.
"""
import json
from datetime import datetime, timezone
from uuid import NAMESPACE_URL, uuid5

from sqlalchemy import text

from services.evidence_hash import canonical_json, digest


def group_for_parent(parent, candidates):
    request = parent['request']
    members = []
    for version_id, candidate in sorted(candidates.items()):
        if (digest(candidate['definition']) != candidate['definition_hash']
                or candidate['report']['train_gate']['state'] != 'PASSED'):
            raise ValueError('VALIDATION_BATCH_MEMBERSHIP_INVALID')
        members.append({'job_id': parent['id'], 'strategy_version_id': version_id,
            'definition_hash': candidate['definition_hash'], 'symbol': request['symbol'],
            'market_source': request['market_source'], 'window_start': request['start'], 'window_end': request['end']})
    identity = ['research', parent['id'], digest(members)]
    manifest = {'owner_id': parent['owner_id'], 'account_id': parent['account_id'],
                'identity': identity, 'members': members}
    return {**manifest, 'group_id': digest(identity), 'manifest_hash': digest(manifest)}


def _verify(group):
    manifest = {key: value for key, value in group.items() if key not in ('group_id', 'manifest_hash')}
    if digest(manifest) != group['manifest_hash'] or digest(group['identity']) != group['group_id']:
        raise ValueError('VALIDATION_BATCH_MANIFEST_CHANGED')


def _reservation_id(group, member):
    return str(uuid5(NAMESPACE_URL, 'openmausbot:validation-group:' + digest([group['group_id'], member])))


def reserve(connection, group):
    _verify(group)
    owner = group['owner_id']
    connection.execute(text('SELECT pg_advisory_xact_lock(:owner,263)'), {'owner': owner})
    key = 'research.validation.group.' + group['group_id']
    saved = connection.execute(text('SELECT value FROM system_configs WHERE key=:key'),
        {'key': key}).scalar_one_or_none()
    if saved is not None:
        if json.loads(saved) != group:
            raise ValueError('VALIDATION_BATCH_MANIFEST_CHANGED')
        for member in group['members']:
            actual = connection.execute(text("""
                SELECT payload FROM adaptive_validation_exposures WHERE id=:id AND owner_id=:owner
            """), {'id': _reservation_id(group, member), 'owner': owner}).scalar_one_or_none()
            if not actual or actual.get('manifest_hash') != group['manifest_hash'] or actual.get('member') != member:
                raise ValueError('VALIDATION_BATCH_RESERVATION_MISSING')
        return
    # Do not relabel completed formal replays as pre-reserved after the fact.
    for member in group['members']:
        if connection.execute(text("""
            SELECT EXISTS (SELECT 1 FROM adaptive_strategy_research_jobs
                WHERE owner_id=:owner AND account_id=:account
                    AND result->>'revision_parent_job_id'=:job
                    AND result->'strategy'->>'id'=:version)
        """), {'owner': owner, 'account': group['account_id'],
              'job': member['job_id'], 'version': member['strategy_version_id']}).scalar_one():
            raise ValueError('VALIDATION_BATCH_ALREADY_EXPOSED')
        payload = {'validation_group_id': group['group_id'], 'manifest_hash': group['manifest_hash'],
                   'definition_hash': member['definition_hash'], 'member': member,
                   'exposure_reason': 'FROZEN_GROUP_RESERVATION', 'out_of_sample': False}
        connection.execute(text("""
            INSERT INTO adaptive_validation_exposures
              (id,owner_id,strategy_version_id,symbol,market_source,window_start,window_end,family_hash,payload,created_at)
            VALUES (:id,:owner,:version,:symbol,:source,:start,:end,:family,CAST(:payload AS json),:created)
        """), {'id': _reservation_id(group, member), 'owner': owner, 'version': 'reserved:'+digest(member)[:26],
               'symbol': member['symbol'], 'source': member['market_source'],
               'start': member['window_start'], 'end': member['window_end'], 'family': group['manifest_hash'],
               'payload': canonical_json(payload), 'created': datetime.now(timezone.utc).isoformat()})
    connection.execute(text('INSERT INTO system_configs(key,value) VALUES (:key,:value)'),
                       {'key': key, 'value': canonical_json(group)})


def require_member(connection, group, job, request, version):
    if group['owner_id'] != job['owner_id'] or group['account_id'] != job['account_id']:
        raise ValueError('VALIDATION_BATCH_SCOPE_INVALID')
    expected = {'job_id': job['result']['revision_parent_job_id'], 'strategy_version_id': version['id'],
        'definition_hash': version['definition_hash'], 'symbol': request.symbol, 'market_source': request.market_source,
        'window_start': request.start, 'window_end': request.end}
    if expected not in group['members']:
        raise ValueError('VALIDATION_BATCH_MEMBERSHIP_INVALID')
    # The parent must have reserved every member before the first child was admitted.
    saved = connection.execute(text('SELECT value FROM system_configs WHERE key=:key'),
        {'key': 'research.validation.group.'+group['group_id']}).scalar_one_or_none()
    if saved is None:
        raise ValueError('VALIDATION_BATCH_RESERVATION_MISSING')
    reserve(connection, group)
    return {'validation_group_id': group['group_id'], 'manifest_hash': group['manifest_hash'],
            'joint_test_member_count': len(group['members']), 'reservation_id': _reservation_id(group, expected)}


def group_for_campaign(value, members):
    freeze = value['freeze']
    selected = freeze['candidates']
    if (digest(selected) != freeze['hash'] or not selected
            or [(item['job_id'], item['definition_hash']) for item in selected]
            != [(item['job_id'], item['definition_hash']) for item in members]):
        raise ValueError('CAMPAIGN_GLOBAL_MEMBERSHIP_REQUIRED')
    identity = ['campaign', value['campaign_id'], freeze['hash']]
    manifest = {'owner_id': value['owner_id'], 'account_id': value['account_id'], 'identity': identity,
                'members': sorted(members, key=lambda item: (item['job_id'], item['definition_hash']))}
    return {**manifest, 'group_id': digest(identity), 'manifest_hash': digest(manifest)}
