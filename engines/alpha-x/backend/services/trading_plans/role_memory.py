"""Original role-scoped supported strategy lessons, using the existing GBrain source."""
import os
import time

from sqlalchemy import text

from database.connection import read_engine
from services.account_scope import require_owned_account
from services.quant_memory import MEMORY_TYPES,_permission,_proof
from services.gbrain_client import SOURCE,MemoryUnavailable,call_memory_tool


def recall_role_memory(owner,account,role,symbol,source,versions,*,as_of,limit=3,fingerprint=None):
    if role not in ('analysis','decision'):
        raise ValueError('CYCLE_MEMORY_ROLE_INVALID')
    empty={'purpose':role,'source':SOURCE,'items':[],'status':'DISABLED',
           'usage':'HISTORICAL_LESSONS_NOT_TRADE_AUTHORITY'}
    at=min(int(as_of),int(time.time()))
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        require_owned_account(account,owner,connection=connection)
        if not _permission(connection,account,role,'read'):
            return empty
        if not versions:
            return {**empty,'status':'EMPTY'}
        records=connection.execute(text("""
            SELECT m.*,e.state AS evaluation_state,e.created_at AS evaluation_created,
                   e.strategy_hash,e.dataset_hash,e.cost_model_hash,
                   NULL AS research_state
            FROM adaptive_memory_records m
            JOIN adaptive_strategy_validation_runs e
                ON m.evidence_ref='evaluation:'||e.id AND e.owner_id=:owner
                AND e.strategy_version_id=m.strategy_version_id
            WHERE m.account_id=:account AND m.engine_type='FACTOR_DRIVEN' AND m.scope='ACCOUNT_PRIVATE'
              AND m.entity=:entity AND m.symbol=:symbol AND m.market_source=:source
              AND m.strategy_version_id=ANY(:versions) AND m.verification_status='SUPPORTED'
              AND m.created_at<=:at AND m.verified_at<=:at
              AND m.revoked_at IS NULL AND (m.expires_at IS NULL OR m.expires_at>:at)
            ORDER BY m.created_at DESC,m.id LIMIT 200
        """),{'owner':owner,'account':account,'symbol':symbol,'source':source,'versions':list(versions),
              'entity':os.getenv('ADAPTIVE_NAMESPACE','alpha:adaptive').replace(':','-')+f'-account-{account}',
              'at':at}).mappings().all()
    records=[row for row in records if row.memory_type in MEMORY_TYPES and _proof(row,at,at)]
    if fingerprint and fingerprint.get('status')=='available':
        def matches(row):
            known=row.payload.get('fingerprint')
            return not (isinstance(known,dict) and known.get('status')=='available' and any(
                fingerprint.get(key) is not None and known.get(key) is not None and fingerprint[key]!=known[key]
                for key in ('symbol','timeframe','regime')))
        records=[row for row in records if matches(row)]
    if not records:
        return {**empty,'status':'EMPTY'}
    remote='LOCAL_PROOF_ONLY'
    ranks={}
    if any(row.gbrain_id for row in records):
        try:
            response=call_memory_tool('recall',{'query':f'{symbol} {source} supported strategy lessons',
                'question':f'{symbol} {source} supported strategy lessons',
                'entity':records[0].entity,'limit':8,'budget_policy':'facts_first'})
            facts=response.get('facts')
            if not isinstance(facts,list):
                raise MemoryUnavailable('GBRAIN_RECALL_INVALID')
            visible={str(row.gbrain_id) for row in records if row.gbrain_id}
            for fact in facts:
                if (isinstance(fact,dict) and (fact.get('source_id') or fact.get('sourceId'))==SOURCE
                        and not (fact.get('expired_at') or fact.get('superseded_by'))
                        and str(fact.get('id')) in visible):
                    ranks.setdefault(str(fact['id']),len(ranks))
            remote='DEGRADED' if response.get('facts_degraded') or response.get('search_degraded') else 'AVAILABLE' if ranks else 'NO_VISIBLE_MATCHES'
        except MemoryUnavailable:
            remote='UNAVAILABLE'
    items=[]
    seen=set()
    for row in sorted(records,key=lambda r:(ranks.get(str(r.gbrain_id),len(ranks)),-r.created_at,r.id)):
        identity=(row.content_hash,row.evidence_ref)
        if identity in seen:
            continue
        seen.add(identity)
        items.append({'memory_id':row.id,'gbrain_id':row.gbrain_id,'type':row.memory_type,
            'strategy_version_id':row.strategy_version_id,'finding':row.payload['finding'][:600],
            'verification_status':'SUPPORTED','evidence_ref':row.evidence_ref,
            'content_hash':row.content_hash,'knowledge_available_at':row.created_at})
        if len(items)>=min(3,max(1,limit)):
            break
    return {**empty,'status':'AVAILABLE','remote':remote,'items':items,'knowledge_asof':at}
