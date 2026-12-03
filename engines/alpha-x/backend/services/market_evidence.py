"""Read saved market snapshots and model output projections for owned accounts."""
import json
from datetime import datetime,timezone

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from clickhouse_connect.driver.exceptions import ClickHouseError

from database.clickhouse_connection import get_clickhouse_client
from database.connection import read_engine
from services.canonical_market.repository import utc_seconds


_CONTEXT_FILTER = '''
    account_id={account:UInt64} AND symbol={symbol:String}
    AND JSONExtractString(payload, 'environment')='mainnet'
    AND JSONExtractString(payload, 'market_source')={source:String}
'''
TIMELINE_EVENTS = {
    'ANALYSIS_STARTED', 'HYPOTHESIS_CREATED', 'EVIDENCE_REQUESTED', 'EVIDENCE_RESOLVED', 'ANALYSIS_FINALIZED',
    'CANDIDATES_GENERATED', 'WAIT_CONDITION_SET', 'DECISION_SELECTED', 'STATE_RECALLED',
    'WAIT_CONDITION_EVALUATED', 'MEMORY_RECALLED', 'RISK_EVALUATED', 'RISK_SKIPPED', 'STATE_UPDATED', 'AGENT_FAILED',
}


def _native_snapshots(account_id,source,symbol=None):
    with read_engine().connect() as connection:
        rows=connection.execute(text("""
            SELECT * FROM (SELECT DISTINCT ON (snapshot_id) snapshot_id,
              prompt_metadata->'request_facts'->>'symbol' AS symbol,
              prompt_metadata->'request_facts'->'cycle_envelope'->>'market_asof' AS asof,
              COALESCE(started_at,created_at) AS started_at
            FROM agent_runs WHERE account_id=:account AND snapshot_id IS NOT NULL
              AND prompt_metadata->>'engine_type'='FACTOR_DRIVEN'
              AND prompt_metadata->'request_facts'->'market'->>'market_source'=:source
              AND (CAST(:symbol AS text) IS NULL OR prompt_metadata->'request_facts'->>'symbol'=:symbol)
            ORDER BY snapshot_id,COALESCE(started_at,created_at),run_id) AS snapshots
            ORDER BY started_at DESC,snapshot_id DESC LIMIT 50
        """),{'account':account_id,'source':source,'symbol':symbol}).mappings().all()
    return sorted([{'snapshot_id':r['snapshot_id'],'symbol':r['symbol'],
                    'observed_at':int(r['asof']) if r['asof'] else _run_time(r['started_at']),
                    'cycle_status':None,'basis':'native_receipt'} for r in rows],
                  key=lambda r:(r['observed_at'],r['snapshot_id']),reverse=True)[:50]


def _native_evidence(account_id,symbol,source,snapshot_id):
    with read_engine().connect() as connection:
        rows=connection.execute(text("""
            SELECT run_id,agent_key,status,latency_ms,error_code,prompt_metadata,input_tokens,output_tokens,
                   COALESCE(started_at,created_at) AS started_at,finished_at
            FROM agent_runs WHERE account_id=:account AND snapshot_id=:snapshot
              AND prompt_metadata->>'engine_type'='FACTOR_DRIVEN'
              AND prompt_metadata->'request_facts'->>'symbol'=:symbol
              AND prompt_metadata->'request_facts'->'market'->>'market_source'=:source
            ORDER BY COALESCE(started_at,created_at),run_id LIMIT 100
        """),{'account':account_id,'snapshot':snapshot_id,'symbol':symbol,'source':source}).mappings().all()
        cycle_events=connection.execute(text("""
            SELECT id,event_type,occurred_at,payload FROM adaptive_engine_events
            WHERE account_id=:account AND symbol=:symbol
              AND event_type IN ('LIVE_CYCLE_COMPLETED','SHADOW_CYCLE_COMPLETED')
              AND payload->>'market_source'=:source
              AND jsonb_exists_any(COALESCE(payload::jsonb->'agent_run_ids','[]'::jsonb),CAST(:ids AS text[]))
            ORDER BY occurred_at,id
        """),{'account':account_id,'symbol':symbol,'source':source,
              'ids':[row['run_id'] for row in rows]}).mappings().all() if rows else []
    if not rows:
        return None
    first=rows[0]['prompt_metadata']['request_facts']
    result={'snapshot_id':snapshot_id,'observed_at':int(first['cycle_envelope']['market_asof']),
            'basis':'native_receipt','analysis':None,'decision':None,'reflection':None,'runs':[],'events':[]}
    for row in rows:
        at=_run_time(row['started_at'])
        finished=_run_time(row['finished_at'])
        fields=('run_id','agent_key','status','latency_ms','error_code','input_tokens','output_tokens')
        receipt=(row['prompt_metadata'] or {}).get('professional_receipt') or {}
        result['runs'].append({**{key:row[key] for key in fields},'started_at':at,'finished_at':finished,
            'actual_model':receipt.get('actual_model'),'task_id':receipt.get('task_id'),'thread':receipt.get('thread')})
        role=row['agent_key']
        meta=row['prompt_metadata']
        result['events'].append({'run_id':row['run_id'],'type':role.upper()+'_STARTED',
            'timestamp':row['started_at'].replace(tzinfo=row['started_at'].tzinfo or timezone.utc).isoformat(),'approved':None})
        if finished is not None:
            value=meta.get('result') or {}
            result['events'].append({'run_id':row['run_id'],'type':role.upper()+'_'+row['status'].upper(),
                'timestamp':row['finished_at'].replace(tzinfo=row['finished_at'].tzinfo or timezone.utc).isoformat(),
                'approved':None,'result':value if row['status']=='completed' else None})
            if row['status']=='completed':
                ref={'run_id':row['run_id'],'observed_at':finished}
                if role=='analysis' and value.get('status')!='needs_evidence':
                    result['analysis']={**ref,'summary':value.get('summary'),'direction':value.get('directional_bias'),'confidence':value.get('confidence')}
                elif role=='decision':
                    intent=value.get('intent') or (value if meta.get('preview_only') else {})
                    result['decision']={**ref,'operation':intent.get('operation') or value.get('plan_action'),
                        'direction':intent.get('direction'),'confidence':intent.get('confidence'),
                        'entry':_price(intent,'entry_plan'),'stop_loss':_price(intent,'stop_loss'),
                        'take_profit':_price(intent,'take_profit'),'shadow':meta.get('execution_mode')=='SHADOW' or bool(meta.get('preview_only')),'preview_only':bool(meta.get('preview_only'))}
                elif role=='reflection':
                    result['reflection']=ref
    for event in cycle_events:
        result['events'].append({'run_id':event['id'],'type':event['event_type'],
            'timestamp':datetime.fromtimestamp(event['occurred_at'],timezone.utc).isoformat(),
            'approved':None,'result':event['payload']})
    result['events'].sort(key=lambda event:(int(datetime.fromisoformat(event['timestamp']).timestamp()),
        event['type'].endswith('CYCLE_COMPLETED'),event['timestamp'],event['run_id']))
    return result


def _combine_snapshots(legacy,native):
    by_id={item['snapshot_id']:item for item in legacy}
    by_id.update({item['snapshot_id']:item for item in native})
    return sorted(by_id.values(),key=lambda item:(item['observed_at'],item['snapshot_id']),reverse=True)[:50]


def list_market_snapshots(account_id, symbol, source):
    rows = get_clickhouse_client().query(
        f'''SELECT snapshot_id, max(ts) FROM decision_context_snapshots FINAL
        WHERE {_CONTEXT_FILTER}
        GROUP BY snapshot_id ORDER BY max(ts) DESC, snapshot_id DESC LIMIT 50''',
        parameters={'account': account_id, 'symbol': symbol, 'source': source},
    ).result_rows
    return _combine_snapshots([{'snapshot_id': snapshot_id, 'observed_at': int(utc_seconds(ts))} for snapshot_id, ts in rows],
                              _native_snapshots(account_id,source,symbol))


def _latest_result(client, table, parameters):
    rows = client.query(
        f'''SELECT run_id, ts, payload FROM {table} FINAL
        WHERE account_id={{account:UInt64}} AND snapshot_id={{snapshot:String}} AND symbol={{symbol:String}}
        ORDER BY ts DESC, run_id DESC LIMIT 1''', parameters=parameters,
    ).result_rows
    if not rows:
        return None, {}
    run_id, observed_at, payload = rows[0]
    return {'run_id': run_id, 'observed_at': int(utc_seconds(observed_at))}, json.loads(payload)


def _price(intent, key):
    value = (intent.get(key) or {}).get('price')
    return value if isinstance(value, (int, float)) else None


def read_market_evidence(account_id, symbol, source, snapshot_id):
    native=_native_evidence(account_id,symbol,source,snapshot_id)
    if native is not None:
        return {key:value for key,value in native.items() if key not in ('runs','events','reflection')}
    client = get_clickhouse_client()
    parameters = {'account': account_id, 'symbol': symbol, 'source': source, 'snapshot': snapshot_id}
    rows = client.query(
        f'''SELECT ts FROM decision_context_snapshots FINAL
        WHERE {_CONTEXT_FILTER} AND snapshot_id={{snapshot:String}}
        ORDER BY ts DESC LIMIT 1''', parameters=parameters,
    ).result_rows
    if not rows:
        raise HTTPException(404, 'Market snapshot not found')

    analysis_ref, analysis = _latest_result(client, 'analysis_results', parameters)
    decision_ref, decision = _latest_result(client, 'trade_decisions', parameters)
    intent = decision.get('intent') or {}
    return {
        'snapshot_id': snapshot_id,
        'observed_at': int(utc_seconds(rows[0][0])),
        'analysis': {**analysis_ref, 'summary': analysis.get('summary'),
                     'direction': analysis.get('directional_bias'), 'confidence': analysis.get('confidence')}
        if analysis_ref else None,
        'decision': {**decision_ref, 'operation': intent.get('operation'), 'direction': intent.get('direction'),
                     'confidence': intent.get('confidence'), 'entry': _price(intent, 'entry_plan'),
                     'stop_loss': _price(intent, 'stop_loss'), 'take_profit': _price(intent, 'take_profit'),
                     'shadow': decision.get('shadow') is True}
        if decision_ref else None,
    }


def list_account_timeline(account_id, source):
    rows = get_clickhouse_client().query('''
        SELECT snapshot_id, argMax(symbol, ts), max(ts),
               argMax(if(JSONExtractString(payload, 'cycle_result', 'status') != '',
                         JSONExtractString(payload, 'cycle_result', 'status'),
                         if(JSONExtractBool(payload, 'data_quality', 'block_new_trade'), 'quality_blocked', '')), ts)
        FROM decision_context_snapshots FINAL
        WHERE account_id = {account:UInt64}
          AND JSONExtractString(payload, 'environment') = 'mainnet'
          AND JSONExtractString(payload, 'market_source') = {source:String}
        GROUP BY snapshot_id ORDER BY max(ts) DESC, snapshot_id DESC LIMIT 50
    ''', parameters={'account': account_id, 'source': source}).result_rows
    return _combine_snapshots([{'snapshot_id': snapshot_id, 'symbol': symbol, 'observed_at': int(utc_seconds(ts)),
             'cycle_status': status or None} for snapshot_id, symbol, ts, status in rows],_native_snapshots(account_id,source))


def _run_time(value):
    return int(value.replace(tzinfo=value.tzinfo or timezone.utc).timestamp()) if value else None


def _append_business_events(result,account,symbol,source,snapshot):
    args={'account':account,'symbol':symbol,'source':source,'snapshot':snapshot}
    with read_engine().connect() as connection:
        journals=connection.execute(text("""
            SELECT id,state,updated_at,payload->>'error_code' AS error_code,
                payload->'exchange_result' AS exchange_result,payload->'intent'->>'position_action' AS action
            FROM adaptive_execution_journal
            WHERE account_id=:account AND payload->>'exchange'=:source
              AND payload->'intent'->>'symbol'=:symbol AND payload->'intent'->>'snapshot_id'=:snapshot
            ORDER BY updated_at,id
        """),args).mappings().all()
        receipts=connection.execute(text("""
            SELECT p.id,p.operation,p.status,p.error_code,p.updated_at,
                p.payload->'delivery_receipt'->>'memory_id' AS memory_id
            FROM pending_memory_receipts p
            LEFT JOIN adaptive_memory_records m ON m.id=p.payload->>'adaptive_memory_id' AND m.account_id=p.account_id
            WHERE p.account_id=:account AND (
                (p.payload->'provenance'->>'snapshot_id'=:snapshot AND p.payload->'provenance'->>'market_source'=:source)
                OR (m.payload->>'snapshot_id'=:snapshot AND m.market_source=:source AND m.symbol=:symbol))
            ORDER BY p.updated_at,p.id
        """),args).mappings().all()
    for item in journals:
        # Display the recorded latest execution state, not invented order transitions.
        at=datetime.fromisoformat(item['updated_at'].replace('Z','+00:00'))
        result['events'].append({'run_id':item['id'],'type':'EXECUTION_JOURNAL_'+item['state'],
            'timestamp':at.replace(tzinfo=at.tzinfo or timezone.utc).isoformat(),'approved':None,
            'result':{'journal_id':item['id'],'action':item['action'],'state':item['state'],'error_code':item['error_code'],
                'exchange_result':{k:v for k,v in (item['exchange_result'] or {}).items()
                    if k in ('order_id','filled_quantity','average_price','status')}}})
    for item in receipts:
        at=item['updated_at']
        result['events'].append({'run_id':item['id'],'type':'MEMORY_RECEIPT_'+item['status'].upper(),
            'timestamp':at.replace(tzinfo=at.tzinfo or timezone.utc).isoformat(),'approved':None,
            'result':{'receipt_id':item['id'],'operation':item['operation'],'state':item['status'],
                'memory_id':item['memory_id'],'error_code':item['error_code']}})
    def order(event):
        at=datetime.fromisoformat(event['timestamp'].replace('Z','+00:00'))
        return _run_time(at),event['run_id']
    result['events'].sort(key=order)
    return result


def read_account_timeline(account_id, symbol, source, snapshot_id):
    native=_native_evidence(account_id,symbol,source,snapshot_id)
    if native is not None:
        return _append_business_events(native,account_id,symbol,source,snapshot_id)
    result = read_market_evidence(account_id, symbol, source, snapshot_id)
    reflection, _ = _latest_result(get_clickhouse_client(), 'trade_reflections',
                                   {'account': account_id, 'symbol': symbol, 'snapshot': snapshot_id})
    result.update(reflection=reflection, runs=None, events=[])
    try:
        with read_engine().connect() as connection:
            rows = connection.execute(text('''
                SELECT run_id, agent_key, status, latency_ms, error_code, prompt_metadata,input_tokens,output_tokens,
                       COALESCE(started_at, created_at) AS started_at, finished_at
                FROM agent_runs
                WHERE account_id = :account AND snapshot_id = :snapshot
                ORDER BY COALESCE(started_at, created_at), run_id LIMIT 100
            '''), {'account': account_id, 'snapshot': snapshot_id}).mappings().all()
    except SQLAlchemyError:
        return result
    for row in rows:
        metadata = row['prompt_metadata'] or {}
        for event in (metadata.get('flow_events') or ()):
            kind = event.get('type')
            at = event.get('timestamp')
            data = event.get('data') or {}
            if kind not in TIMELINE_EVENTS or not isinstance(at, str) or data.get('snapshot_id') not in (None, snapshot_id):
                continue
            result['events'].append({'run_id': row['run_id'], 'type': kind, 'timestamp': at,
                                     'approved': data.get('approved') if isinstance(data.get('approved'), bool) else None})
    result['events'].sort(key=lambda event: (event['timestamp'], event['run_id']))
    fields = ('run_id', 'agent_key', 'status', 'latency_ms', 'error_code','input_tokens','output_tokens')
    result['runs'] = [{**{key: row[key] for key in fields}, 'started_at': _run_time(row['started_at']),
                       'finished_at': _run_time(row['finished_at'])} for row in rows]
    return _append_business_events(result,account_id,symbol,source,snapshot_id)

def _safe_evidence(value):
    # Original historical evidence contract: omit credential-bearing fields and transport headers.
    blocked={'api_key','api_key_encrypted','private_key','private_key_encrypted','secret','client_secret',
        'authorization','access_token','refresh_token','api_secret','password','headers','default_headers_json'}
    if isinstance(value,dict):
        return {key:_safe_evidence(item) for key,item in value.items()
            if key.lower() not in blocked and not key.lower().endswith('_private_key')}
    if isinstance(value,list):
        return [_safe_evidence(item) for item in value]
    return value


def timeline_snapshot(account,symbol,source,snapshot):
    native=_native_evidence(account,symbol,source,snapshot)
    if native is not None:
        with read_engine().connect() as connection:
            rows=connection.execute(text("""
                SELECT run_id,agent_key,prompt_metadata,COALESCE(started_at,created_at) AS started_at,finished_at
                FROM agent_runs WHERE account_id=:account AND snapshot_id=:snapshot
                  AND prompt_metadata->>'engine_type'='FACTOR_DRIVEN'
                  AND prompt_metadata->'request_facts'->>'symbol'=:symbol
                  AND prompt_metadata->'request_facts'->'market'->>'market_source'=:source
                ORDER BY COALESCE(started_at,created_at),run_id LIMIT 100
            """),{'account':account,'snapshot':snapshot,'symbol':symbol,'source':source}).mappings().all()
        first=rows[0]['prompt_metadata']['request_facts']
        return {'basis':'native_receipt','observed_at':native['observed_at'],
            'snapshot':_safe_evidence(first.get('market')),
            'runs':[{'run_id':r['run_id'],'role':r['agent_key'],'started_at':_run_time(r['started_at']),
                     'finished_at':_run_time(r['finished_at'])} for r in rows]}
    client=get_clickhouse_client()
    rows=client.query(f"""
        SELECT payload,ts FROM decision_context_snapshots FINAL
        WHERE {_CONTEXT_FILTER} AND snapshot_id={{snapshot:String}}
        ORDER BY ts DESC LIMIT 1
    """,parameters={'account':account,'symbol':symbol,'source':source,'snapshot':snapshot}).result_rows
    if not rows:
        raise HTTPException(404,'Market snapshot not found')
    payload,at=rows[0]
    return {'basis':'legacy_snapshot','observed_at':int(utc_seconds(at)),'snapshot':_safe_evidence(json.loads(payload))}


def _saved_requests(trace):
    records=trace.get('requests') or []
    basis='saved_final_request'
    if not records and trace.get('prompt_snapshot'):
        records=[{'payload':{'messages':trace['prompt_snapshot']}}]
        basis='legacy_prompt_snapshot'
    output=[]
    for record in records:
        payload=record.get('payload') or {}
        contexts=[]
        for message in payload.get('messages',[]):
            if message.get('role')!='user':
                continue
            try:
                value=json.loads(message.get('content',''))
            except (ValueError,TypeError):
                continue
            if isinstance(value,dict) and isinstance(value.get('context'),dict):
                contexts.append(_safe_evidence(value['context']))
        metrics=record.get('metrics') or {}
        usage=record.get('usage') or {}
        output.append({'context':contexts[-1] if contexts else None,'model':payload.get('model'),
            'sent':record.get('sent'),'context_bytes':metrics.get('context_bytes'),
            'request_bytes':metrics.get('request_bytes'),'estimated_tokens':metrics.get('estimated_tokens'),
            'estimate_method':metrics.get('estimate_method'),'actual_input_tokens':usage.get('prompt_tokens'),
            'actual_output_tokens':usage.get('completion_tokens'),'usage_status':record.get('usage_status','unknown')})
    return {'basis':basis,'requests':output}


def run_evidence(account,run_id):
    with read_engine().connect() as connection:
        row=connection.execute(text("""
            SELECT run_id,agent_key,status,snapshot_id,latency_ms,input_tokens,output_tokens,
                COALESCE(started_at,created_at) AS started_at,finished_at,prompt_metadata
            FROM agent_runs WHERE account_id=:account AND run_id=:run
        """),{'account':account,'run':run_id}).mappings().one_or_none()
    if row is None:
        raise HTTPException(404,'Agent run not found')
    metadata=row['prompt_metadata'] or {}
    result={key:row[key] for key in ('run_id','agent_key','status','snapshot_id','latency_ms','input_tokens','output_tokens')}
    result.update(started_at=_run_time(row['started_at']),finished_at=_run_time(row['finished_at']))
    if 'request_facts' in metadata:
        result.update(basis='native_receipt',availability='available',input=_safe_evidence(metadata['request_facts']),
            output=_safe_evidence(metadata.get('result')),receipt=_safe_evidence(metadata.get('professional_receipt')))
        return result
    try:
        client=get_clickhouse_client()
        for key,table in (('trace','agent_llm_traces'),('analysis','analysis_results'),('decision','trade_decisions'),('reflection','trade_reflections')):
            rows=client.query(f"""
                SELECT payload,ts FROM {table} FINAL WHERE account_id={{account:UInt64}}
                    AND run_id={{run:String}} ORDER BY ts DESC LIMIT 1
            """,parameters={'account':account,'run':run_id}).result_rows
            if rows:
                data=json.loads(rows[0][0])
                result[key]={'observed_at':int(utc_seconds(rows[0][1])),
                    'payload':_saved_requests(data) if key=='trace' else _safe_evidence(data)}
            else:
                result[key]=None
    except ClickHouseError:
        return {**result,'availability':'unavailable','basis':'legacy_trace','error_code':'TRACE_STORAGE_UNAVAILABLE'}
    result.update(basis='legacy_trace',availability='available' if any(result[k] for k in ('trace','analysis','decision','reflection')) else 'not_recorded')
    return result

def locate_snapshot(account,snapshot):
    with read_engine().connect() as connection:
        native=connection.execute(text("""
            SELECT DISTINCT prompt_metadata->'request_facts'->>'symbol' AS symbol,
                prompt_metadata->'request_facts'->'market'->>'market_source' AS source
            FROM agent_runs WHERE account_id=:account AND snapshot_id=:snapshot
                AND prompt_metadata->>'engine_type'='FACTOR_DRIVEN'
        """),{'account':account,'snapshot':snapshot}).mappings().all()
    identities={(r['source'],r['symbol']) for r in native if r['source'] in ('binance','hyperliquid') and r['symbol']}
    if not identities:
        rows=get_clickhouse_client().query("""
            SELECT DISTINCT JSONExtractString(payload,'market_source'),symbol
            FROM decision_context_snapshots FINAL
            WHERE account_id={account:UInt64} AND snapshot_id={snapshot:String}
              AND JSONExtractString(payload,'environment')='mainnet'
              AND JSONExtractString(payload,'market_source') IN ('binance','hyperliquid')
        """,parameters={'account':account,'snapshot':snapshot}).result_rows
        identities=set(rows)
    if len(identities)!=1:
        raise HTTPException(404 if not identities else 409,'Snapshot identity unavailable')
    source,symbol=identities.pop()
    return {'snapshot_id':snapshot,'source':source,'symbol':symbol}
