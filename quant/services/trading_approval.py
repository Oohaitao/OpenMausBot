"""Account approval proof shared by the entry pool and execution admission."""
import time
from datetime import datetime

from sqlalchemy import text

from services.evidence_hash import digest
from services.strategy_review import _evidence


def approved_evidence(connection,owner,account,version,*,as_of=None):
    at=int(time.time()) if as_of is None else as_of
    proof=_evidence(connection,owner,account,version,approved=True)
    reasons=set(proof['blockers'])
    review=connection.execute(text("""
        SELECT id,definition_hash,evaluation_id,evaluation_hash,policy_version,closed_at
        FROM strategy_review_sessions
        WHERE owner_id=:owner AND account_id=:account AND strategy_version_id=:version AND state='APPROVED'
        ORDER BY closed_at DESC,id DESC LIMIT 1
    """),{'owner':owner,'account':account,'version':version}).mappings().one_or_none()
    if not review:
        reasons.add('ACCOUNT_APPROVAL_REQUIRED')
    elif (review['definition_hash']!=proof['definition_hash']
          or review['evaluation_id']!=proof['evaluation_id']
          or review['evaluation_hash']!=digest(proof['report'])
          or review['policy_version']!=proof['bundle_hash']):
        reasons.add('APPROVAL_POLICY_OR_EVIDENCE_CHANGED')
    elif not review['closed_at'] or datetime.fromisoformat(review['closed_at']).timestamp()>at:
        reasons.add('APPROVAL_NOT_AVAILABLE_ASOF')
    return {**proof,'review_id':review['id'] if review else None,'blockers':sorted(reasons)}
