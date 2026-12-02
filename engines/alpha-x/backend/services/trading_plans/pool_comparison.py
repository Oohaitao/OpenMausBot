"""Durable comparison coverage; interrupted batches cannot claim full-pool best."""
from services.evidence_hash import digest


def initialize(pool, batch_size):
    if type(batch_size) is not int or batch_size < 1:
        raise ValueError('POOL_BATCH_SIZE_REQUIRED')
    ids = pool['ready_ids']
    return {'pool_hash':pool['pool_hash'], 'total_ready':len(ids),
        'batches':[{'ids':ids[i:i+batch_size], 'status':'PENDING', 'run_id':None}
                   for i in range(0,len(ids),batch_size)],
        'excluded':[{'strategy_version_id':c['strategy_version_id'],
                     'reasons':c['eligibility_reasons']+c['readiness_reasons']}
                    for c in pool['candidates'] if c['strategy_version_id'] not in ids],
        'status':'PENDING', 'selected_strategy_version_id':None}


def record(state, pool, index, run_id, compared_ids, ranking):
    if state['pool_hash'] != pool['pool_hash']:
        raise ValueError('POOL_COMPARISON_REVISION_CHANGED')
    batches = [dict(b) for b in state['batches']]
    if index < 0 or index >= len(batches):
        raise ValueError('POOL_COMPARISON_BATCH_INVALID')
    batch = batches[index]
    if set(compared_ids)!=set(batch['ids']) or len(compared_ids)!=len(batch['ids']):
        raise ValueError('POOL_COMPARISON_INCOMPLETE')
    if set(ranking)!=set(batch['ids']) or len(ranking)!=len(batch['ids']):
        raise ValueError('POOL_RANKING_MEMBERSHIP_INVALID')
    result = {**batch, 'status':'COMPLETED','run_id':run_id,'ranking':ranking}
    if batch['status']=='COMPLETED' and batch!=result:
        raise ValueError('POOL_COMPARISON_BATCH_IMMUTABLE')
    batches[index] = result
    return {**state,'batches':batches,'status':'AWAITING_FINAL_COMPARISON' if all(
        b['status']=='COMPLETED' for b in batches) else 'PARTIAL'}


def finalize(state, pool, compared_ids, selected_id, run_id):
    if state['pool_hash']!=pool['pool_hash'] or any(b['status']!='COMPLETED' for b in state['batches']):
        raise ValueError('POOL_COMPARISON_INCOMPLETE')
    if set(compared_ids)!=set(pool['ready_ids']) or len(compared_ids)!=len(pool['ready_ids']):
        raise ValueError('POOL_FINAL_COMPARISON_INCOMPLETE')
    if selected_id is not None and selected_id not in compared_ids:
        raise ValueError('POOL_SELECTION_OUTSIDE_ELIGIBLE_SCOPE')
    value = {**state,'status':'COMPLETE','final_run_id':run_id,
             'selected_strategy_version_id':selected_id,'final_compared_ids':compared_ids}
    return {**value,'evidence_hash':digest(value)}
