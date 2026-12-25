"""Read the original review lineage from durable review and research records."""
from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy import text

from database.connection import read_engine
from services.account_scope import require_owned_account


def discussion_thread(owner, account, selected, *, market_type='CRYPTO'):
    scope = {'owner': owner, 'account': account}
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        require_owned_account(account, owner, connection=connection, market_type=market_type)
        reviews = {row['id']: dict(row) for row in connection.execute(text("""
            SELECT r.id,r.strategy_version_id,r.state,r.turns,r.decision,r.created_at,r.closed_at,
                e.report->>'research_job_id' AS research_job_id
            FROM strategy_review_sessions r
            LEFT JOIN adaptive_strategy_validation_runs e ON e.id=r.evaluation_id
                AND e.owner_id=r.owner_id AND e.strategy_version_id=r.strategy_version_id
            WHERE r.owner_id=:owner AND r.account_id=:account
        """), scope).mappings()}
        if selected not in reviews:
            raise HTTPException(404, 'Review not found')
        jobs = {row['id']: dict(row) for row in connection.execute(text("""
            SELECT id,state,error_code,created_at,finished_at,result->>'review_revision_of' AS source_review_id,
                result->>'revision_parent_job_id' AS parent_job_id,result->'started_at' AS started_at,
                result->'review_research' AS followup,result->>'conclusion' AS conclusion
            FROM adaptive_strategy_research_jobs WHERE owner_id=:owner AND account_id=:account
                AND result->>'review_revision_of' IS NOT NULL
        """), scope).mappings()}
    def parent(review_id):
        job = jobs.get(reviews[review_id]['research_job_id'])
        return job['source_review_id'] if job else None

    root, visited = selected, set()
    while root not in visited:
        visited.add(root)
        ancestor = parent(root)
        if ancestor not in reviews or ancestor in visited:
            break
        root = ancestor
    related = {root, selected}
    while True:
        additions = {review_id for review_id in reviews if parent(review_id) in related}
        if additions <= related:
            break
        related |= additions
    linked = [job for job in jobs.values() if job['source_review_id'] in related]
    events = []
    for review_id in sorted(related):
        row = reviews[review_id]
        base = {'review_id': review_id, 'strategy_version_id': row['strategy_version_id']}
        events.append({**base, 'id': f'submit:{review_id}', 'type': 'SUBMITTED' if review_id == root else 'RESUBMITTED',
            'at': row['created_at'], 'state': row['state']})
        for index, turn in enumerate(row['turns'] or []):
            events.append({**turn, **base, 'id': f'turn:{review_id}:{index}', 'type': 'DISCUSSION'})
        if row['closed_at']:
            events.append({**base, 'id': f'decision:{review_id}', 'type': 'DECIDED',
                'at': row['closed_at'], 'state': row['state'], 'decision': row['decision']})
    for job in linked:
        base = {'job_id': job['id'], 'source_review_id': job['source_review_id'],
                'parent_job_id': job['parent_job_id'], 'state': job['state'], 'error_code': job['error_code']}
        kind = 'VALIDATION' if job['parent_job_id'] else 'RESEARCH'
        events.append({**base, 'id': f'queued:{job["id"]}', 'type': kind+'_QUEUED', 'at': job['created_at']})
        if job['started_at']:
            started = job['started_at']
            if isinstance(started, (int, float)):
                started = datetime.fromtimestamp(started, timezone.utc).isoformat()
            events.append({**base, 'id': f'started:{job["id"]}', 'type': kind+'_STARTED', 'at': started})
        if job['finished_at']:
            events.append({**base, 'id': f'finished:{job["id"]}', 'type': kind+'_FINISHED',
                'at': job['finished_at'], 'outcome': job['followup'], 'conclusion': job['conclusion']})
    def order(event):
        try:
            return datetime.fromisoformat(event['at'].replace('Z', '+00:00')).timestamp(), event['id']
        except (ValueError, TypeError, AttributeError, KeyError):
            return 0, event['id']
    events.sort(key=order)
    active = next((job['id'] for job in linked if job['state'] in ('REQUESTED', 'RUNNING')), None)
    pending = any(job['state']=='COMPLETED' and job['followup'] and job['followup'].get('auto_submit')
                  and job['followup']['state'] in ('QUEUED', 'VALIDATING') for job in linked)
    return {'root_review_id': root, 'events': events, 'active_research_id': active,
            'has_active_followups': bool(active or pending or any(reviews[key]['state'] in ('REQUESTED', 'REVIEWING')
                                                               for key in related))}
