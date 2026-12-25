"""Account-scoped campaigns on the original campaign records and native research queue."""
import json
import logging
import time
from datetime import datetime, timezone
from uuid import NAMESPACE_URL, uuid5

from fastapi import HTTPException
from pydantic import Field
from sqlalchemy import text

from database.connection import read_engine, strategy_write_engine
from services.account_scope import require_owned_account
from services.campaign_planning import BRIEFS, plan_batch, planning_evidence, topics_for_training
from services.campaign_selection import TERMINAL, rank_evaluations, select_training
from services.evidence_hash import canonical_json, digest
from services.native_initialization import _account, saved_submissions
from services.research_budget import deadline
from services.research_configuration import projection
from services.research_jobs import ACTIVE_INITIALIZATION, DISPATCHER, account_research_fenced, insert_job, prepare_job, require_research_dispatch_owner
from services.strategy_schema import Strict
from services.validation_batches import group_for_campaign, reserve

PREFIX = 'adaptive.research.campaign.'
LOG = logging.getLogger(__name__)


class CampaignOrigin(Strict):
    bot_id: str = Field(min_length=1, max_length=128)
    thread_id: str = Field(min_length=1, max_length=128)


class CampaignStart(Strict):
    account_id: int = Field(gt=0, le=2147483647)
    request_key: str = Field(min_length=1, max_length=100, pattern=r'^[A-Za-z0-9_-]+$')
    origin: CampaignOrigin | None = None


class CampaignFinalize(Strict):
    account_id: int = Field(gt=0, le=2147483647)
    campaign_id: str = Field(min_length=1, max_length=70)
    accept_interrupted: bool = False


def _now():
    return datetime.now(timezone.utc).isoformat()


def _load(connection, owner, account, campaign_id, lock=False):
    row = connection.execute(text('SELECT value FROM system_configs WHERE key=:key' + (' FOR UPDATE' if lock else '')),
                             {'key': PREFIX + campaign_id}).scalar_one_or_none()
    value = json.loads(row) if row else {}
    if value.get('owner_id') != owner or value.get('account_id') != account:
        raise ValueError('RESEARCH_CAMPAIGN_NOT_FOUND')
    return value


def _save(connection, value):
    connection.execute(text("""
        INSERT INTO system_configs(key,value) VALUES (:key,:value)
        ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=CURRENT_TIMESTAMP
    """), {'key': PREFIX + value['campaign_id'], 'value': canonical_json(value)})


def _reply(value):
    return {'campaign_id': value['campaign_id'], 'state': value['state']}


def _admission(connection, owner, account):
    row = _account(connection, account, owner)
    if account_research_fenced(connection, account):
        raise ValueError('RESEARCH_ACCOUNT_FENCED')
    if connection.execute(text(f"""
        SELECT EXISTS (SELECT 1 FROM adaptive_strategy_initializations WHERE account_id=:account
            AND status IN ({ACTIVE_INITIALIZATION}))
    """), {'account': account}).scalar_one():
        raise ValueError('STRATEGY_INITIALIZATION_IN_PROGRESS')
    return row


def start_campaign(owner, payload):
    require_research_dispatch_owner()
    account = payload.account_id
    identifier = str(uuid5(NAMESPACE_URL, f'openmausbot:campaign:{owner}:{account}:{payload.request_key}'))
    with strategy_write_engine().begin() as connection:
        row = _account(connection, account, owner)
        existing = connection.execute(text('SELECT value FROM system_configs WHERE key=:key'),
                                      {'key': PREFIX + identifier}).scalar_one_or_none()
        if existing:
            saved = _load(connection, owner, account, identifier)
            if saved.get('bot_origin') != (payload.origin.model_dump() if payload.origin else None):
                raise ValueError('RESEARCH_CAMPAIGN_ORIGIN_CONFLICT')
            return _reply(saved)
        _admission(connection, owner, account)
        view = projection(connection, owner, account)
        groups = view['groups']
        preset, resources = groups['research'], groups['resources']
        if not preset or not resources['enabled'] or not resources['python_enabled']:
            raise ValueError('CAMPAIGN_PYTHON_RESEARCH_PRESET_REQUIRED')
        bases, catalog, evidence = {}, {}, []
        for submission in saved_submissions(account, preset, groups['topics'], factor_pool=groups['factor_pool'], config=resources):
            request, window, snapshot = prepare_job(connection, owner, row, submission)
            bases[request.symbol] = {'request': request.model_dump(), 'window': window, 'snapshot': snapshot}
            catalog.update(snapshot['factor_definitions'])
            evidence.append(planning_evidence(connection, request, window, snapshot))
        if not bases:
            raise ValueError('CAMPAIGN_CONFIG_SCOPE_REQUIRED')
        if preset['selection'] == 'MANUAL':
            allowed = {name.strip() for name in preset['factors'].split(',')}
            catalog = {name: item for name, item in catalog.items() if name in allowed}
        current = int(time.time())
        macro = connection.execute(text("""
            SELECT id AS digest_id,available_at,evidence_hash,summary FROM macro_digest_versions
            WHERE owner_id=:owner AND available_at<=:asof ORDER BY available_at DESC,id DESC LIMIT 1
        """), {'owner': owner, 'asof': current}).mappings().one_or_none()
        value = {'schema_version': 'campaign_v3', 'dispatcher': DISPATCHER, 'owner_id': owner,
            'account_id': account, 'campaign_id': identifier, 'state': 'PLANNING', 'created_at': _now(),
            'bot_origin': payload.origin.model_dump() if payload.origin else None,
            'knowledge_asof': current, 'macro_latest': {**dict(macro or {}), 'usage': 'RESEARCH_TOPIC_ONLY',
                'status': 'AVAILABLE_CURRENT' if macro else 'NO_PUBLISHED_VERSION'},
            'scope': [{'symbol': symbol, 'timeframe': base['request']['matching_timeframe']} for symbol, base in bases.items()],
            'resources': resources, 'preset': preset, 'configuration_revision': view['revision'], 'catalog': catalog,
            'bases': bases, 'data_evidence': evidence, 'planning_batches': [], 'topics': [], 'jobs': [],
            'validation_jobs': {}, 'freeze': None, 'evaluations': [], 'top10': []}
        _save(connection, value)
        return _reply(value)


def _queue_training(connection, value):
    owner, account = value['owner_id'], value['account_id']
    if projection(connection, owner, account)['revision'] != value['configuration_revision']:
        raise ValueError('LAB_CONFIGURATION_REVISION_CONFLICT')
    available = {r['symbol'] for r in value['data_evidence'] if r['state'] == 'AVAILABLE'}
    topics = topics_for_training(value)
    for index, topic in enumerate(topics, 1):
        base = value['bases'][topic['symbol']]
        topic_id = f'topic-{index:02d}'
        request = {**base['request'], 'research_goal': canonical_json({
            'account_goal': base['request']['research_goal'], 'campaign_topic': topic})[:4500]}
        result = {'dispatcher': DISPATCHER, 'operation': 'CANDIDATE_RESEARCH', 'phase': 'QUEUED',
            'research_only': True, 'campaign_phase': 'TRAINING', 'campaign_id': value['campaign_id'],
            'campaign_topic_id': topic_id, 'campaign_topic': topic, 'configuration_snapshot': base['snapshot'],
            'bot_origin': value.get('bot_origin'),
            'window_resolution': base['window'], 'macro_latest': value['macro_latest'],
            'knowledge_asof': value['knowledge_asof'], 'strategy': None, 'trigger': 'CAMPAIGN_AI_PLAN'}
        job = insert_job(connection, owner, account, 'RESEARCH', request, result, f"campaign:{value['campaign_id']}:{topic_id}")
        if topic['symbol'] not in available:
            connection.execute(text("""
                UPDATE adaptive_strategy_research_jobs SET state='FAILED',error_code='FACTOR_SNAPSHOT_INCOMPLETE',
                    finished_at=:now WHERE id=:job
            """), {'now': _now(), 'job': job})
        value['jobs'].append(job)
    value.update(state='TRAINING', topics=topics)


def _training_jobs(connection, value):
    rows = connection.execute(text("""
        SELECT id,owner_id,account_id,state,error_code,request,result FROM adaptive_strategy_research_jobs
        WHERE owner_id=:owner AND account_id=:account AND id=ANY(:jobs) ORDER BY id FOR UPDATE
    """), {'jobs': value['jobs'], 'owner': value['owner_id'], 'account': value['account_id']}).mappings()
    by_id = {row['id']: row for row in rows}
    if (not value['jobs'] or len(by_id) != len(value['jobs'])
            or any(row['result'].get('campaign_id') != value['campaign_id'] for row in by_id.values())):
        raise ValueError('CAMPAIGN_TRAINING_LINEAGE_INVALID')
    return [by_id[job] for job in value['jobs']]


def _version_id(value, item):
    return str(uuid5(NAMESPACE_URL, f"openmausbot:campaign:{value['campaign_id']}:{item['job_id']}:{item['definition_hash']}"))


def _queue_validations(connection, value, jobs, selected):
    owner, account = value['owner_id'], value['account_id']
    parents = {job['id']: job for job in jobs}
    members = []
    for item in selected:
        parent = parents[item['job_id']]
        request = parent['request']
        members.append({'job_id': parent['id'], 'strategy_version_id': _version_id(value, item),
            'definition_hash': item['definition_hash'], 'symbol': request['symbol'], 'market_source': request['market_source'],
            'window_start': request['start'], 'window_end': request['end']})
    group = group_for_campaign(value, members)
    reserve(connection, group)
    for item in selected:
        version = _version_id(value, item)
        template = str(uuid5(NAMESPACE_URL, 'openmausbot:campaign-template:' + version))
        parent = parents[item['job_id']]
        definition = item['definition']
        values = {'owner': owner, 'template': template, 'version': version, 'hash': item['definition_hash'],
                  'code': 'omb_' + version, 'family': definition['family'], 'name': definition['name'],
                  'definition': canonical_json(definition), 'now': _now()}
        connection.execute(text("""
            INSERT INTO adaptive_strategy_templates(id,owner_id,code,name,family,source_type,created_at)
            VALUES (:template,:owner,:code,:name,:family,'research',:now)
        """), values)
        connection.execute(text("""
            INSERT INTO adaptive_strategy_versions(id,template_id,owner_id,version,definition,definition_hash,state,created_at)
            VALUES (:version,:template,:owner,1,CAST(:definition AS json),:hash,'DRAFT',:now)
        """), values)
        result = {'dispatcher': DISPATCHER, 'operation': 'CONFIGURED_REPLAY', 'phase': 'QUEUED',
            'formal_validation': True, 'research_only': True, 'campaign_id': value['campaign_id'],
            'global_freeze_hash': value['freeze']['hash'], 'global_candidate_count': len(selected),
            'bot_origin': value.get('bot_origin'),
            'trial_family': (parent['result'].get('candidate_batch') or {}).get('trial_family'),
            'validation_group': group, 'revision_parent_job_id': parent['id'],
            'configuration_snapshot': parent['result']['configuration_snapshot'],
            'window_resolution': parent['result']['window_resolution'], 'frozen_dataset': parent['result']['dataset'],
            'strategy': {'id': version, 'definition': definition, 'definition_hash': item['definition_hash'],
                         'state': 'DRAFT', 'evaluation_id': None}, 'trigger': 'CAMPAIGN_FORMAL_VALIDATION'}
        value['validation_jobs'][version] = insert_job(connection, owner, account, 'VALIDATION', parent['request'], result,
                                                      'omb:campaign-validation:' + version)
    value['validation_group_id'] = group['group_id']


def _close_training(connection, jobs, freeze, phase, outcomes=None):
    for job in jobs:
        result = dict(job['result'])
        if result.get('continuation_available'):
            result.update(continuation_available=False, pending_receipt_available=False,
                          continuation_closed_reason='CAMPAIGN_GLOBAL_FROZEN')
        result.update(campaign_phase=phase, global_freeze_hash=freeze['hash'])
        if outcomes is not None and result.get('candidate_batch'):
            batch = dict(result['candidate_batch'])
            completed = []
            for candidate in batch['candidates']:
                row = outcomes.get((job['id'], candidate['definition_hash']))
                state = ('COMPLETED' if row.get('evaluation_id') else 'FAILED') if row else 'SKIPPED'
                completed.append({**candidate, 'state': state, 'evaluation_id': row.get('evaluation_id') if row else None,
                    'error_code': row.get('error_code') if row else 'NOT_SELECTED_BY_GLOBAL_TRAINING_RULE'})
            result.update(candidate_batch={**batch, 'candidates': completed}, phase='BATCH_COMPLETE')
        connection.execute(text('UPDATE adaptive_strategy_research_jobs SET result=CAST(:result AS json) WHERE id=:id'),
                           {'id': job['id'], 'result': canonical_json(result)})


def _freeze(connection, value, jobs, accept_interrupted):
    selected, rejected = select_training(jobs, accept_interrupted)
    value['freeze'] = {'candidates': selected, 'rejected': rejected, 'frozen_at': _now(), 'hash': digest(selected),
        'selection_rule': 'PASSED_TRAIN_COST_SAMPLE_BASELINE_GAIN_SEMANTIC_DEDUP_DIVERSITY_EXPECTANCY',
        'multiple_testing_adjusted': False, 'oos_viewed_before_freeze': False, 'accepted_interrupted_topics': accept_interrupted}
    value['state'] = 'GLOBAL_FROZEN'
    _close_training(connection, jobs, value['freeze'], 'GLOBAL_FROZEN')
    if selected:
        _queue_validations(connection, value, jobs, selected)
    else:
        _complete(connection, value)


def finalize_campaign(owner, payload):
    require_research_dispatch_owner()
    with strategy_write_engine().begin() as connection:
        _admission(connection, owner, payload.account_id)
        value = _load(connection, owner, payload.account_id, payload.campaign_id, True)
        if value['state'] == 'COMPLETE':
            return _reply(value)
        if value.get('dispatcher') != DISPATCHER:
            raise ValueError('CAMPAIGN_LEGACY_READ_ONLY')
        if value['state'] in ('TRAINING', 'WAITING_CONTINUATION'):
            _freeze(connection, value, _training_jobs(connection, value), payload.accept_interrupted)
        elif value['state'] == 'GLOBAL_FROZEN':
            _complete(connection, value)
        else:
            raise ValueError('CAMPAIGN_TRAINING_INCOMPLETE')
        _save(connection, value)
        return _reply(value)


def _complete(connection, value):
    frozen = value['freeze']
    if digest(frozen['candidates']) != frozen['hash']:
        raise ValueError('CAMPAIGN_FREEZE_CHANGED')
    evaluations = []
    for item in frozen['candidates']:
        version = _version_id(value, item)
        job = value['validation_jobs'][version]
        child = connection.execute(text("""
            SELECT state,error_code,result FROM adaptive_strategy_research_jobs
            WHERE id=:job AND account_id=:account AND owner_id=:owner
        """), {'job': job, 'owner': value['owner_id'], 'account': value['account_id']}).mappings().one()
        if child['state'] not in TERMINAL:
            continue
        output = child['result']
        report = output.get('report') or {}
        evidence = {'job_id': item['job_id'], 'validation_job_id': job, 'strategy_version_id': version,
                    'definition_hash': item['definition_hash'], 'training_evidence': item}
        if child['state'] != 'COMPLETED':
            evaluations.append({**evidence, 'state': child['state'], 'error_code': child['error_code'] or child['state']})
            continue
        if (report.get('global_freeze_hash') != frozen['hash'] or report.get('campaign_id') != value['campaign_id']
                or report.get('strategy_hash') != item['definition_hash'] or report.get('dataset_hash') != item['dataset_hash']
                or report.get('validation_independence', {}).get('validation_group_id') != value['validation_group_id']
                or not report.get('evaluation_id')):
            raise ValueError('CAMPAIGN_FORMAL_EVIDENCE_MISMATCH')
        evaluations.append({**evidence, 'evaluation_id': report['evaluation_id'], 'state': report['state'],
            'rejection_reasons': report.get('rejection_reasons', report['train_gate'].get('reasons', [])),
            'cost_model_hash': report['cost_model_hash'], 'dataset_hash': report['dataset_hash'],
            'validation_independence': report['validation_independence'], 'windows': report['windows'],
            'segments': {name: segment['metrics'] for name, segment in report['segments'].items()}})
    value['evaluations'] = evaluations
    if len(evaluations) != len(frozen['candidates']):
        return
    value.update(state='COMPLETE', completed_at=_now(),
                 qualified_count=sum(row['state'] == 'SUPPORTED' for row in evaluations),
                 top10=rank_evaluations(evaluations), ranking_claim='EXPLORATORY_SAME_WINDOW_RANKING_NOT_INDEPENDENT_VALIDATION')
    _close_training(connection, _training_jobs(connection, value), frozen, 'COMPLETE',
                    {(r['job_id'], r['definition_hash']): r for r in evaluations})


def require_public_replay(connection, owner, version_id):
    pending = connection.execute(text("""
        SELECT EXISTS (
            SELECT 1 FROM adaptive_strategy_research_jobs j
            LEFT JOIN system_configs c ON c.key=:prefix || (j.result->>'campaign_id')
            WHERE j.owner_id=:owner AND j.result->'strategy'->>'id'=:version
              AND j.result->>'trigger'='CAMPAIGN_FORMAL_VALIDATION'
              AND COALESCE(CAST(c.value AS json)->>'state','') <> 'COMPLETE')
    """), {'prefix': PREFIX, 'owner': owner, 'version': version_id}).scalar_one()
    if pending:
        raise ValueError('CAMPAIGN_GLOBAL_REPLAY_IN_PROGRESS')


def reviewable(connection, owner, account, campaign_id, version_id, evaluation_id, strategy_hash, report):
    value = _load(connection, owner, account, campaign_id)
    freeze = value.get('freeze') or {}
    if (value['state'] != 'COMPLETE' or digest(freeze.get('candidates', [])) != freeze.get('hash')
            or report.get('global_freeze_hash') != freeze.get('hash')):
        return False
    members = {(i['job_id'], i['definition_hash']) for i in freeze['candidates']}
    return any(row.get('state') == 'SUPPORTED' and row.get('strategy_version_id') == version_id
               and row.get('evaluation_id') == evaluation_id and (row['job_id'], strategy_hash) in members
               for row in value.get('evaluations', []))


def _advance(identity):
    owner, account, identifier = identity['owner_id'], identity['account_id'], identity['campaign_id']
    with strategy_write_engine().begin() as connection:
        _admission(connection, owner, account)
        value = _load(connection, owner, account, identifier, True)
        if value['state'] == 'GLOBAL_FROZEN':
            _complete(connection, value)
            _save(connection, value)
            return
        if value['state'] in ('TRAINING', 'WAITING_CONTINUATION'):
            jobs = _training_jobs(connection, value)
            if any(job['state'] not in TERMINAL for job in jobs):
                return
            if any(job['state'] != 'COMPLETED' and job['result'].get('continuation_available') for job in jobs):
                if value['state'] != 'WAITING_CONTINUATION':
                    value['state'] = 'WAITING_CONTINUATION'
                    _save(connection, value)
                return
            _freeze(connection, value, jobs, False)
            _save(connection, value)
            return
        if value['state'] != 'PLANNING':
            return
        if value.get('planning_inflight'):
            if time.time() > value['planning_inflight']['expires_at']:
                value.update(state='FAILED', error_code='CAMPAIGN_UNCERTAIN_PLANNING_NOT_RESUMABLE')
                _save(connection, value)
            return
        number = len(value['planning_batches'])
        if number == len(BRIEFS):
            _queue_training(connection, value)
            _save(connection, value)
            return
        now = time.time()
        left = value['resources']['max_runtime_seconds'] - value.get('planning_seconds', 0)
        if left <= 0:
            raise ValueError('RESEARCH_RUNTIME_BUDGET_EXCEEDED')
        value['planning_inflight'] = {'batch': number + 1, 'started_at': now, 'expires_at': now + left + 30}
        _save(connection, value)
    clock = deadline.set(time.monotonic() + left)
    try:
        batch = plan_batch(value, number)
    finally:
        deadline.reset(clock)
    with strategy_write_engine().begin() as connection:
        current = _load(connection, owner, account, identifier, True)
        if current['state'] != 'PLANNING' or current.get('planning_inflight') != value['planning_inflight']:
            raise ValueError('CAMPAIGN_PLANNING_RECEIPT_CONFLICT')
        current['planning_batches'].append(batch)
        current['planning_seconds'] = current.get('planning_seconds', 0) + max(0., time.time() - now)
        current.pop('planning_inflight')
        _save(connection, current)


def dispatch_campaigns():
    with read_engine().connect() as connection:
        rows = connection.execute(text("""
            SELECT a.user_id AS owner_id,a.id AS account_id,CAST(c.value AS json)->>'campaign_id' AS campaign_id
            FROM accounts a JOIN system_configs c ON c.key LIKE :prefix
              AND CAST(c.value AS json)->>'account_id'=CAST(a.id AS text)
              AND CAST(c.value AS json)->>'owner_id'=CAST(a.user_id AS text)
            WHERE NOT a.is_deleted AND a.engine_type='FACTOR_DRIVEN'
              AND CAST(c.value AS json)->>'dispatcher'=:dispatcher
              AND CAST(c.value AS json)->>'state' IN ('PLANNING','TRAINING','WAITING_CONTINUATION','GLOBAL_FROZEN')
            ORDER BY c.created_at,c.key
        """), {'dispatcher': DISPATCHER, 'prefix': PREFIX + '%'}).mappings().all()
    for identity in rows:
        try:
            _advance(identity)
        except (ValueError, HTTPException) as error:
            reason = str(error) if isinstance(error, ValueError) else str(error.detail)
            if reason in ('STRATEGY_INITIALIZATION_IN_PROGRESS', 'RESEARCH_ACCOUNT_FENCED'):
                continue
            if not reason.replace('_', '').isalnum():
                reason = 'CAMPAIGN_INVALID_EVIDENCE'
            with strategy_write_engine().begin() as connection:
                value = _load(connection, identity['owner_id'], identity['account_id'], identity['campaign_id'], True)
                if value['state'] != 'COMPLETE':
                    value.update(state='FAILED', error_code=reason)
                    _save(connection, value)
            LOG.warning('Research campaign %s stopped (%s)', identity['campaign_id'], reason)


def list_campaigns(owner, account, limit=30, offset=0):
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        require_owned_account(account, owner, connection=connection)
        stored = connection.execute(text("""
            SELECT value FROM system_configs WHERE key LIKE :prefix AND CAST(value AS json)->>'owner_id'=:owner
              AND CAST(value AS json)->>'account_id'=:account ORDER BY created_at DESC,key DESC LIMIT :limit OFFSET :offset
        """), {'prefix': PREFIX + '%', 'owner': str(owner), 'account': str(account),'limit':limit+1,'offset':offset}).scalars().all()
        items = []
        for raw in stored[:limit]:
            value = json.loads(raw)
            freeze = value.get('freeze') or {}
            reviews = {}
            evaluations = value.get('evaluations', [])
            evaluation_ids = [r['evaluation_id'] for r in evaluations if r.get('evaluation_id')]
            if evaluation_ids:
                sessions = connection.execute(text("""
                    SELECT id,state,evaluation_id FROM strategy_review_sessions
                    WHERE account_id=:account AND owner_id=:owner AND evaluation_id=ANY(:ids)
                    ORDER BY created_at,id
                """), {'account': account, 'owner': owner, 'ids': evaluation_ids}).mappings()
                reviews = {r['evaluation_id']: {'review_id': r['id'], 'state': r['state']} for r in sessions}
            ranks = {r['evaluation_id']: r['rank'] for r in value.get('top10', []) if r.get('evaluation_id')}
            outcomes = [{**{key: r.get(key) for key in ('job_id', 'validation_job_id', 'strategy_version_id', 'evaluation_id',
                          'state', 'error_code', 'rejection_reasons')},
                         'name': (r.get('training_evidence', {}).get('definition') or {}).get('name'),
                         'rank': ranks.get(r.get('evaluation_id')), 'review': reviews.get(r.get('evaluation_id'))}
                        for r in evaluations]
            items.append({**_reply(value), 'native': value.get('dispatcher') == DISPATCHER,
                'created_at': value.get('created_at'), 'error_code': value.get('error_code'), 'bot_origin': value.get('bot_origin'),
                'planning_batches': len(value.get('planning_batches', [])) or value.get('planning_batches_completed', 0),
                'training_jobs': value.get('jobs', []),
                'topics': [{'job_id': job, 'symbol': topic['symbol'], 'hypothesis': topic['hypothesis']}
                           for job, topic in zip(value.get('jobs', []), value.get('topics', []))],
                'freeze_hash': freeze.get('hash'),
                'frozen_count': len(freeze.get('candidates', [])), 'excluded': freeze.get('rejected', []),
                'evaluations': outcomes, 'ranking_claim': value.get('ranking_claim'), 'independent': False})
    return {'items': items, 'has_more': len(stored)>limit}
