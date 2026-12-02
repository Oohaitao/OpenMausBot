"""Project the proven, bounded learning fields from an existing closed episode."""
from datetime import timezone

from services.evidence_hash import digest


def candidate_payload(row, episode_id):
    result, context = row.reflection, row.context
    if not isinstance(result, dict) or not isinstance(context, dict) or result.get('memory_candidate') is not True:
        return None
    if (result.get('agent') != 'reflection' or result.get('trade_id') != row.trade_id
            or result.get('verification_status', 'unverified') not in ('unverified', 'supported')
            or context.get('trade_id') != row.trade_id or context.get('snapshot_id') != row.snapshot_id
            or context.get('symbol') != row.symbol or context.get('market_source') != row.market_source):
        return None
    evidence = {key: context.get(key) for key in ('decision_id', 'snapshot_id', 'analysis_run_id', 'decision_run_id')}
    if not all(isinstance(value, str) and 0 < len(value) <= 100 for value in evidence.values()):
        return None
    fields = {'lesson': 360, 'pattern': 240, 'future_rule': 360}
    if any(not isinstance(result.get(key), str) or not result[key].strip() for key in fields):
        return None
    confidence = result.get('memory_confidence')
    if type(confidence) not in (int, float) or not 0 <= confidence <= 1:
        return None
    return {'finding': result['lesson'][:fields['lesson']], 'episode_id': episode_id, 'trade_id': row.trade_id,
            'reflection_run_id': row.run_id, 'closed_at': row.closed_at.replace(tzinfo=timezone.utc).isoformat(),
            'confidence': confidence, 'reflection_hash': digest(result), 'scope': 'ACCOUNT_PRIVATE',
            **{key: result[key][:length] for key, length in fields.items()}, **evidence}
