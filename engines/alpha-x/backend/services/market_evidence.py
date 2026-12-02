"""Read saved market snapshots and model output projections for owned accounts."""
import json
from datetime import timezone

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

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


def list_market_snapshots(account_id, symbol, source):
    rows = get_clickhouse_client().query(
        f'''SELECT snapshot_id, max(ts) FROM decision_context_snapshots FINAL
        WHERE {_CONTEXT_FILTER}
        GROUP BY snapshot_id ORDER BY max(ts) DESC, snapshot_id DESC LIMIT 50''',
        parameters={'account': account_id, 'symbol': symbol, 'source': source},
    ).result_rows
    return [{'snapshot_id': snapshot_id, 'observed_at': int(utc_seconds(ts))} for snapshot_id, ts in rows]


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
    return [{'snapshot_id': snapshot_id, 'symbol': symbol, 'observed_at': int(utc_seconds(ts)),
             'cycle_status': status or None} for snapshot_id, symbol, ts, status in rows]


def _run_time(value):
    return int(value.replace(tzinfo=value.tzinfo or timezone.utc).timestamp()) if value else None


def read_account_timeline(account_id, symbol, source, snapshot_id):
    result = read_market_evidence(account_id, symbol, source, snapshot_id)
    reflection, _ = _latest_result(get_clickhouse_client(), 'trade_reflections',
                                   {'account': account_id, 'symbol': symbol, 'snapshot': snapshot_id})
    result.update(reflection=reflection, runs=None, events=[])
    try:
        with read_engine().connect() as connection:
            rows = connection.execute(text('''
                SELECT run_id, agent_key, status, latency_ms, error_code, prompt_metadata,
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
    fields = ('run_id', 'agent_key', 'status', 'latency_ms', 'error_code')
    result['runs'] = [{**{key: row[key] for key in fields}, 'started_at': _run_time(row['started_at']),
                       'finished_at': _run_time(row['finished_at'])} for row in rows]
    return result
