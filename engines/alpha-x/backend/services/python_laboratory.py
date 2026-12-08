"""Native read-only laboratory history using the original research evidence tables."""
from base64 import b64encode
from types import SimpleNamespace

from fastapi import HTTPException
from sqlalchemy import text

from database.connection import read_engine, strategy_write_engine
from services.account_scope import require_owned_account
from services.research_artifacts import ArtifactStore, MAX_ARTIFACT, sha
from services.research_experiment_source import load_verified_source


ACTIVE = {'QUEUED', 'REQUESTED', 'RUNNING'}
HISTORY = """
    FROM adaptive_research_experiments AS e
    JOIN adaptive_strategy_research_jobs AS j ON j.id=e.job_id AND j.account_id=e.account_id
    WHERE j.owner_id=:owner AND j.account_id=:account
      AND NOT EXISTS (SELECT 1 FROM system_configs AS config WHERE
          config.key='adaptive.python.history.deleted.' || CAST(:owner AS text) || '.' || CAST(:account AS text) || '.' || e.id)
"""
STATE = {
    'ALL': '',
    'RUNNING': " AND e.state IN ('QUEUED','REQUESTED','RUNNING')",
    'COMPLETED': " AND e.state='COMPLETED'",
    'FAILED': " AND e.state NOT IN ('QUEUED','REQUESTED','RUNNING','COMPLETED')",
}


def listing(owner, account, offset, limit, query, state):
    args = {'owner': owner, 'account': account, 'offset': offset, 'limit': limit}
    scope = HISTORY
    if query:
        args['query'] = '%' + query.replace('!', '!!').replace('%', '!%').replace('_', '!_') + '%'
        scope += """
          AND (e.id ILIKE :query ESCAPE '!'
              OR j.result -> 'research_topic' ->> 'hypothesis' ILIKE :query ESCAPE '!'
              OR j.result -> 'campaign_topic' ->> 'hypothesis' ILIKE :query ESCAPE '!'
              OR j.result -> 'research_plan' ->> 'thesis' ILIKE :query ESCAPE '!'
              OR j.result -> 'research_topic' ->> 'reason' ILIKE :query ESCAPE '!'
              OR j.result -> 'research_plan' ->> 'experiment_intent' ILIKE :query ESCAPE '!'
              OR j.request ->> 'symbol' ILIKE :query ESCAPE '!')
        """
    with read_engine().connect() as connection:
        require_owned_account(account, owner, connection=connection, market_type=None)
        counts = {key: connection.execute(text('SELECT count(*) ' + HISTORY + condition), args).scalar_one()
                  for key, condition in STATE.items()}
        scope += STATE[state]
        total = connection.execute(text('SELECT count(*) ' + scope), args).scalar_one()
        rows = connection.execute(text("""
            SELECT e.id,e.job_id,e.state,e.created_at,e.wall_seconds,e.error_code,j.state AS job_state,
                   j.request ->> 'symbol' AS symbol,
                   COALESCE(j.result -> 'research_topic' ->> 'hypothesis',
                            j.result -> 'campaign_topic' ->> 'hypothesis',
                            j.result -> 'research_plan' ->> 'thesis',
                            j.request ->> 'symbol') AS title,
                   COALESCE(j.result -> 'research_topic' ->> 'reason',
                            j.result -> 'campaign_topic' ->> 'mechanism',
                            j.result -> 'research_plan' ->> 'experiment_intent') AS description
        """ + scope + ' ORDER BY e.created_at DESC,e.id DESC OFFSET :offset LIMIT :limit'), args).mappings().all()
        pending = connection.execute(text("""
            SELECT count(*) FROM adaptive_strategy_research_jobs
            WHERE owner_id=:owner AND account_id=:account AND state IN ('QUEUED','REQUESTED','RUNNING')
              AND request ->> 'research_mode'='AI_PYTHON'
        """), args).scalar_one()
    return {'items': [dict(row) for row in rows], 'total': total, 'counts': counts,
            'next_offset': offset + len(rows) if offset + len(rows) < total else None,
            'pending_research_count': pending}


def experiment_detail(owner, account, experiment):
    with read_engine().connect() as connection:
        require_owned_account(account, owner, connection=connection, market_type=None)
        row = connection.execute(text("""
            SELECT e.id,e.job_id,e.account_id,e.strategy_version_id,e.parent_experiment_id,
                e.code_sha256,e.dataset_sha256,e.python_runtime_hash,e.state,e.result_summary_json,
                e.artifact_manifest_json,e.exit_code,e.error_code,e.wall_seconds,e.created_at,e.finished_at,
                j.request,j.result AS job_result
            FROM adaptive_research_experiments AS e
            JOIN adaptive_strategy_research_jobs AS j ON j.id=e.job_id AND j.account_id=e.account_id
            WHERE e.id=:experiment AND j.owner_id=:owner AND j.account_id=:account
        """), {'experiment': experiment, 'owner': owner, 'account': account}).mappings().one_or_none()
    if row is None:
        raise HTTPException(404, 'Research experiment not found')
    result = dict(row)
    job = result.pop('job_result')
    manifest = result['artifact_manifest_json']
    files = {item['name']: item for item in manifest.get('artifacts', [])}
    previews = {}
    store = None
    try:
        store = ArtifactStore()
        previews['research.py'] = load_verified_source(SimpleNamespace(**result), store)
    except (OSError, ValueError):
        previews['research.py'] = None
    for name in ('stdout.log', 'stderr.log', 'diagnostics.json'):
        try:
            raw = store.read(experiment, name, 262144) if store is not None else None
            previews[name] = raw.decode('utf-8', errors='replace') if raw is not None and name in files and sha(raw) == files[name]['sha256'] else None
        except (OSError, ValueError):
            previews[name] = None
    result['artifact_manifest_json'] = {**manifest, 'source_archive': {k: v for k, v in manifest.get('source_archive', {}).items() if k != 'code'}}
    result['previews'] = previews
    dataset = job.get('python_dataset') or job.get('dataset') or {}
    matrix = [{**{k: v for k, v in item.items() if k != 'statistics'},
               'statistics': {k: v for k, v in (item.get('statistics') or {}).items() if k != 'events'}}
              for item in job.get('combination_matrix', [])]
    result['context'] = {
        'research_topic': job.get('research_topic') or job.get('campaign_topic'),
        'research_plan': job.get('research_plan'),
        'combination_matrix': matrix,
        'effective_budget': (job.get('configuration_snapshot') or {}).get('effective_budget') or job.get('effective_budget'),
        'candidates': job.get('candidates', []),
        'trials': job.get('trials', []),
        'dataset': {key: dataset[key] for key in ('dataset_id', 'data_hash', 'training_cutoff', 'start', 'end',
                     'bars_period', 'period_rows', 'rows', 'oos_included', 'aggregation_engine') if key in dataset},
    }
    return result


def hide_experiment_history(owner, account, experiment):
    from services.research_jobs import require_research_dispatch_owner

    require_research_dispatch_owner()
    with strategy_write_engine().begin() as connection:
        require_owned_account(account, owner, connection=connection, market_type=None)
        row = connection.execute(text("""
            SELECT e.id, e.state AS experiment_state, j.state AS job_state
            FROM adaptive_research_experiments AS e
            JOIN adaptive_strategy_research_jobs AS j ON j.id=e.job_id AND j.account_id=e.account_id
            WHERE e.id=:experiment AND j.owner_id=:owner AND j.account_id=:account
            FOR UPDATE OF j
        """), {'experiment': experiment, 'owner': owner, 'account': account}).mappings().one_or_none()
        if row is None:
            raise HTTPException(404, 'Research experiment not found')
        if row['experiment_state'] in ACTIVE or row['job_state'] in ACTIVE:
            raise ValueError('PYTHON_EXPERIMENT_RUNNING')
        connection.execute(text("""
            INSERT INTO system_configs (key, value) VALUES (:key, '{"hidden":true}')
            ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=CURRENT_TIMESTAMP
        """), {'key': f'adaptive.python.history.deleted.{owner}.{account}.{experiment}'})
    return {'id': experiment, 'deleted': True}


def list_experiment_artifacts(owner, account, experiment):
    with read_engine().connect() as connection:
        require_owned_account(account, owner, connection=connection, market_type=None)
        row = connection.execute(text("""
            SELECT e.id,e.job_id,e.code_sha256,e.artifact_manifest_json
            FROM adaptive_research_experiments e JOIN adaptive_strategy_research_jobs j
              ON j.id=e.job_id AND j.account_id=e.account_id
            WHERE e.id=:experiment AND j.owner_id=:owner AND j.account_id=:account
        """), {'experiment':experiment,'owner':owner,'account':account}).mappings().one_or_none()
    if row is None:
        raise HTTPException(404, 'Research experiment not found')
    manifest = row['artifact_manifest_json'] or {}
    downloadable = {'research.py','manifest.json','result.json','stdout.log','stderr.log','done.json','diagnostics.json'}
    items = [{'name':item['name'],'sha256':item['sha256'],'bytes':item.get('bytes'),
              'downloadable':item['name'] in downloadable} for item in manifest.get('artifacts',[])]
    if manifest.get('source_archive') and not any(item['name']=='research.py' for item in items):
        items.append({'name':'research.py','sha256':row['code_sha256'],'bytes':None,'downloadable':True})
    return {'experiment_id':experiment,'job_id':row['job_id'],'items':items}


def read_experiment_artifact(owner, account, experiment, name, *, preview=False):
    with read_engine().connect() as connection:
        require_owned_account(account, owner, connection=connection, market_type=None)
        row = connection.execute(text("""
            SELECT e.id,e.code_sha256,e.artifact_manifest_json FROM adaptive_research_experiments AS e
            JOIN adaptive_strategy_research_jobs AS j ON j.id=e.job_id AND j.account_id=e.account_id
            WHERE e.id=:experiment AND j.owner_id=:owner AND j.account_id=:account
        """), {'experiment':experiment,'owner':owner,'account':account}).mappings().one_or_none()
    if row is None:
        raise HTTPException(404, 'Research experiment not found')
    manifest = row['artifact_manifest_json']
    files = {item['name']: item for item in manifest.get('artifacts', [])}
    if name not in files and not (name == 'research.py' and manifest.get('source_archive')):
        raise HTTPException(404, 'Artifact not found')
    try:
        store = ArtifactStore()
        if name == 'research.py':
            raw = load_verified_source(SimpleNamespace(**dict(row)), store).encode()
            expected = row['code_sha256']
        else:
            raw = store.read(experiment, name, MAX_ARTIFACT)
            expected = files[name]['sha256']
        if sha(raw) != expected:
            raise ValueError('PYTHON_ARTIFACT_HASH_MISMATCH')
    except (ValueError, OSError) as error:
        raise HTTPException(409, 'Artifact unavailable or hash mismatch') from error
    if preview:
        limit = 65536
        return {'name':name,'sha256':expected,'bytes':len(raw),
                'text':raw[:limit].decode('utf-8',errors='replace'),'truncated':len(raw)>limit}
    return {'name':name,'sha256':expected,'bytes':len(raw),'content_base64':b64encode(raw).decode('ascii')}
