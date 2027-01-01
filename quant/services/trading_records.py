"""Read the original cycle, including incomplete windows, without replaying a decision."""
import json
import os
import time
from collections import Counter
from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy import text

from database.connection import read_engine
from services.account_scope import require_owned_account
from services.strategy_schema import TIMEFRAMES
from services.research_math import summary as research_summary
from services.validation_exposure import EQUITY_RESERVATION, REFLECTION_RESERVATION
from services.trading_plans.cycle_evidence import classify_cycle, decision_capital
from services.trading_plans.position_kernel import decimal
from services.trading_plans.portfolio_risk import rule_comparison
from services.strategy_research_history import execution_outcome
from services.trading_plans.account_market_profile import default_profile, account_profile, effective_profile
from services.evidence_hash import digest
from services.entry_candidate_service import attach_wait_pool, wait_pool_hash, wait_pools

# The original Alpha X default can be identified exactly even when no configuration was persisted.
LEGACY_DEFAULT = '8a839341b6c0dd0582586744fe2cf3bbe97817482ac3886c056281fdb30ba429'
EVENTS = ('SHADOW_CYCLE_STARTED','SHADOW_CYCLE_COMPLETED','SHADOW_CYCLE_FINISHED',
          'LIVE_CYCLE_STARTED','LIVE_CYCLE_COMPLETED','DECISION_COMPLETED','RISK_EVALUATED')
FILTERS = ('observed','entry','rejected','unknown','missing','gap','factor_gap','stale','no_input','capital_gap','failed','shifted','unmatched')


def _utc(value):
    if value is None:
        return None
    return int((value if value.tzinfo else value.replace(tzinfo=timezone.utc)).timestamp() * 1000)


def _legacy_width(index, occurred):
    return next((w for w in TIMEFRAMES.values() if index*w <= occurred < (index+2)*w), None)


def _window(mode, source, symbol, at, width):
    return f'{mode}:{source}:{symbol}:{at}:{width}'


def _run_window(env, account, snapshot, market, interval):
    if not isinstance(env, dict) or env.get('snapshot_id') != snapshot:
        return None
    if market == 'US_EQUITY':
        return 'equity:' + str(snapshot)
    mode = env.get('execution_mode')
    at, until = env.get('market_asof'), env.get('deadline')
    source, symbol = env.get('market_source') or env.get('execution_exchange'), env.get('symbol')
    if (env.get('account_id') != account or mode not in ('SHADOW','LIVE')
            or type(at) is not int or type(until) is not int or not source or not symbol):
        return None
    width = env.get('width') or interval
    if not width or (at//width+1)*width != until:
        width = next((w for w in TIMEFRAMES.values() if (at//w+1)*w == until), None)
    if not width:
        return None
    if mode == 'SHADOW' and env.get('cycle_id') != digest({k:v for k,v in env.items() if k != 'cycle_id'}):
        return None
    return _window(mode, source, symbol, until-width, width)


def _index(conn, owner, account, market, start, end):
    settings = conn.execute(text("""
        SELECT a.execution_mode,a.is_active,s.values,s.revision,s.effective_at FROM accounts a
        LEFT JOIN adaptive_account_settings s ON s.account_id=a.id WHERE a.id=:account
    """), {'account':account}).mappings().one()
    config = settings['values'] or {}
    width = TIMEFRAMES.get(config.get('execution_timeframe'))
    pad = width or 60
    # Keep a neighboring slot on either side for legacy completions filed under the previous key.
    params = dict(owner=owner,account=account,start=start-pad,end=end+pad,types=list(EVENTS))
    events = conn.execute(text("""
        SELECT id,event_key,event_type,target_id,symbol,occurred_at,available_at,payload
        FROM adaptive_engine_events WHERE account_id=:account AND owner_id=:owner
        AND occurred_at>=:start AND occurred_at<:end AND event_type=ANY(:types)
        ORDER BY occurred_at,id
    """), params).mappings().all()
    records, run_keys, decisions, risks = {}, {}, {}, {}

    def entry(key, at, source, symbol, mode, seconds):
        return records.setdefault(key,dict(key=key,at=at,source=source,symbol=symbol,mode=mode,width=seconds,
                                           attempts=[],events=[],flags=[]))

    if (market == 'CRYPTO' and width and config.get('auto_match')
            and settings.is_active == 'true' and settings.execution_mode == 'SHADOW'):
        effective = datetime.fromisoformat(settings.effective_at).timestamp()
        first = max(start, int(effective))
        # A current configuration is not proof that a scheduler actually ran.
        last = min(end, int(time.time())+1)
        for symbol in config.get('symbols', []):
            source = config['market_source']
            for at in range((first+width-1)//width*width, last, width):
                key = _window(settings.execution_mode,source,symbol,at,width)
                row = entry(key,at,source,symbol,settings.execution_mode,width)
                row['theoretical'] = True

    # Extract a narrow summary in PostgreSQL. Full provider bodies stay in the original run.
    attempts = conn.execute(text("""
        WITH src AS MATERIALIZED (
            SELECT run_id,agent_key,snapshot_id,status,started_at,error_code,
                CASE WHEN prompt_metadata->'request_facts' IS NOT NULL THEN prompt_metadata->'request_facts'
                     WHEN (prompt_metadata #>> '{provider_requests,0,payload,messages,1,content}') IS JSON OBJECT
                     THEN CAST(prompt_metadata #>> '{provider_requests,0,payload,messages,1,content}' AS json)->'context'
                     WHEN status='failed' AND prompt_metadata->>'execution_mode'='SHADOW'
                          AND prompt_metadata #> '{provider_requests,0}' IS NULL
                          AND prompt_metadata #>> '{request_messages,1,role}'='user'
                          AND (prompt_metadata #>> '{request_messages,1,content}') IS JSON OBJECT
                     THEN CAST(prompt_metadata #>> '{request_messages,1,content}' AS json)->'context' END AS facts,
                prompt_metadata->>'cycle_id' AS native_id,prompt_metadata->'cycle_envelope' AS native_envelope,
                coalesce(prompt_metadata #>> '{result,plan_action}',prompt_metadata #>> '{result,action}') AS action,
                prompt_metadata #>> '{provider_requests,0,error_code}' AS request_error
            FROM agent_runs WHERE account_id=:account AND agent_key IN ('analysis','decision')
            AND started_at>=to_timestamp(:start) AT TIME ZONE 'UTC'
            AND started_at<to_timestamp(:end) AT TIME ZONE 'UTC'
            AND prompt_metadata->>'engine_type'='FACTOR_DRIVEN'
        ), projected AS MATERIALIZED (
            SELECT run_id,agent_key,snapshot_id,status,started_at,error_code,request_error,native_id,action,
                coalesce(facts->'cycle_envelope',native_envelope) AS envelope, facts->'portfolio' AS portfolio,
                facts->>'capital_status' AS capital_status,
                COALESCE(facts #> '{market,market_context}',facts->'market') AS market
            FROM src
        )
        SELECT run_id,agent_key,snapshot_id,status,started_at,coalesce(request_error,error_code) AS error,
            native_id,action,envelope,portfolio,capital_status,
            market #>> '{liquidation,freshness,status}'='STALE' AS stale,
            EXISTS (SELECT FROM json_each(market->'timeframes') t WHERE
               COALESCE(t.value #>> '{gaps,data}', t.value->>'gaps','[]') NOT IN ('[]','null','{}')) AS gap
        FROM projected ORDER BY started_at,run_id
    """), params).mappings()
    unmatched = []
    for run in attempts:
        env = run.envelope
        key = _run_window(env, account, run.snapshot_id, market, width)
        if market == 'US_EQUITY' and run.native_id:
            key = 'equity:' + run.native_id
        if not key:
            if start*1000 <= _utc(run.started_at) < end*1000:
                attempt = dict(id=run.run_id, role=run.agent_key, status=run.status, error=run.error,
                               snapshot=run.snapshot_id)
                unmatched.append(dict(key='run:'+run.run_id, at=_utc(run.started_at)//1000,
                    source=(env or {}).get('market_source'),symbol=(env or {}).get('symbol'),
                    mode=(env or {}).get('execution_mode'),width=None,kind='UNMATCHED_ATTEMPT',
                    attempts=[attempt],event_ids=[],terminal_id=None,flags=['unmatched']+
                    (['failed'] if run.status=='failed' else [])))
            continue
        if market == 'US_EQUITY':
            row = entry(key, _utc(run.started_at)//1000, (env or {}).get('source'), (env or {}).get('symbol'), 'SHADOW', 60)
        else:
            mode, source, symbol, at, seconds = key.split(':')
            row = entry(key,int(at),source,symbol,mode,int(seconds))
        run_keys[run.run_id] = key
        item = dict(id=run.run_id, role=run.agent_key, status=run.status, error=run.error, snapshot=run.snapshot_id,
                    input_at=(env or {}).get('market_asof'), origin='native' if run.native_id else 'legacy')
        if run.agent_key == 'decision':
            item['capital'] = run.capital_status or decision_capital(run.portfolio, row['symbol'], 'WAIT')
            if run.action:
                item['action'] = run.action
        row['attempts'].append(item)
        if run.stale:
            row['flags'].append('stale')
        if run.gap:
            row['flags'].append('gap')

    for event in events:
        kind, data = event.event_type, event.payload or {}
        if kind in ('DECISION_COMPLETED', 'RISK_EVALUATED'):
            (decisions if kind == 'DECISION_COMPLETED' else risks)[event.target_id] = event
            continue
        if market == 'US_EQUITY':
            if data.get('market_type') != market:
                continue
            key = 'equity:' + event.target_id
            row = entry(key, data.get('cutoff') or event.occurred_at,None,event.symbol,'SHADOW',60)
            row.update(symbol=event.symbol,instrument_id=data.get('instrument_id'))
            row['source'] = data.get('market_source') or row['source']
            if kind.endswith(('_FINISHED','_COMPLETED')):
                row['completion_key'] = event.event_key
            if data.get('cutoff'):
                row['at'] = data['cutoff']
            if not row['source'] and row.get('instrument_id'):
                row['source'] = row['instrument_id'].partition('/')[2].partition('/')[0] or None
        else:
            parts = event.event_key.split(':')
            if len(parts)<5 or parts[0] not in ('live-cycle','shadow-cycle') or not parts[4].isdigit():
                continue
            mode, source, symbol = parts[0].split('-')[0].upper(), parts[2], parts[3]
            num = int(parts[4])
            native = len(parts)>5 or kind.endswith('_STARTED')
            seconds = (data.get('width') or width) if native else _legacy_width(num,event.occurred_at)
            if not seconds:
                continue
            at = num if native else num*seconds
            original = _window(mode,source,symbol,at,seconds)
            linked = {run_keys[r] for r in data.get('agent_run_ids',[]) if r in run_keys}
            if len(linked)>1:
                entry(original,at,source,symbol,mode,seconds)['conflict'] = True
                continue
            key = next(iter(linked),original)
            row = entry(key,at,source,symbol,mode,seconds)
            if kind.endswith(('_COMPLETED','_FINISHED')):
                raw = entry(original,at,source,symbol,mode,seconds)
                raw['completion_key'] = event.event_key
                if key != original:
                    raw['linked_key'] = key
                    raw['linked_at'] = row['at']
                    raw['flags'].append('shifted')
            if key != original:
                row['linked_key'] = original
                row['linked_at'] = at
                row['original_at'] = at
                row['flags'].append('shifted')
        row['events'].append(event)
    for event in decisions.values():
        if event.target_id in run_keys:
            row = records[run_keys[event.target_id]]
            for attempt in row['attempts']:
                if attempt['id'] == event.target_id:
                    attempt['action'] = (event.payload.get('result') or {}).get('plan_action')
    in_range = [row for row in records.values() if start <= row['at'] < end]
    pools = wait_pools(conn, owner, account, (
        wait_pool_hash(event.payload) for row in in_range if not row['attempts'] for event in row['events']
        if event.event_type == 'SHADOW_CYCLE_COMPLETED'
    ))
    return [_summary(row, risks, pools) for row in in_range], unmatched


def _summary(row, risks, pools):
    attempts = row['attempts']
    flags = set(row['flags'])
    events = row.pop('events')
    completed = [e for e in events if not e.event_type.endswith('_STARTED')]
    if len(completed)>1:
        row['conflict'] = True
    terminal = completed[0] if len(completed)==1 and not row.get('conflict') else None
    payload = dict(terminal.payload) if terminal else {}
    if terminal and terminal.event_type == 'SHADOW_CYCLE_COMPLETED':
        row['review_due'] = (terminal.available_at + 59) // 60 * 60 + 86400
        row.update(_pick(payload, 'strategy_match risk_check'))
        counts = payload.get('candidate_counts') or {}
        if 'OOS_SUPPORTED' in counts:
            row['validation'] = {'ready': len(payload['ready_ids']), 'oos_supported': counts['OOS_SUPPORTED']}
        if payload.get('venue_capital'):
            row['venue_capital'] = _pick(payload['venue_capital'], 'venue scope status observed_at received_at currency')
    if payload.get('risk'):
        row['risk'] = _pick(payload['risk'], 'approved reason reference_price observed_at')
    if payload.get('capital_status') == 'CAPITAL_GAP':
        flags.add('capital_gap')
    row['event_ids'] = [e.id for e in events]
    row['terminal_id'] = terminal.id if terminal else None
    row['origin'] = next((a['origin'] for a in attempts),None)
    if not row['origin'] and events:
        row['origin'] = 'native' if events[0].event_key.startswith('equity-cycle:') or len(events[0].target_id)==36 else 'legacy'
    if attempts or events:
        flags.add('observed')
    if not attempts:
        flags.add('no_input')
        if terminal:
            payload = attach_wait_pool(payload, row['symbol'], terminal.available_at, pools)
            candidates = payload.get('candidates')
            if isinstance(candidates, list) and isinstance(payload.get('ready_ids'), list):
                counts = payload.get('candidate_counts') or {}
                missing = sorted({f"{item['period']} {item['name']}" for c in candidates for item in c.get('missing', [])
                                  if item.get('period') and item.get('name')})
                if counts.get('DATA_GAP'):
                    flags.add('factor_gap')
                row['screening'] = {'total': len(candidates), 'ready': len(payload['ready_ids']),
                                    'counts': counts, 'missing': missing, 'as_of': payload.get('market_asof'),
                                    'capital_status': payload.get('capital_status')}
                row['screening_evidence'] = _pick(payload, 'pool_event_id pool_available_at pool_hash candidates '
                    'market_asof matching_timeframe configuration_revision snapshot_id market_fingerprint market_check portfolio_hash')
    if any(a['status']=='failed' for a in attempts):
        flags.add('failed')
    decisions = [a for a in attempts if a['role']=='decision' and a['status']=='completed']
    for a in decisions:
        if a.get('capital')=='CAPITAL_GAP':
            flags.add('capital_gap')
        if a.get('action')=='PROPOSE_ENTRY':
            flags.add('entry')
        if a['id'] in risks:
            risk = risks[a['id']].payload
            if risk.get('approved') is False:
                flags.add('rejected')
            row['risk'] = _pick(risk, 'approved reason reference_price observed_at')
    if len(decisions)==1:
        chosen = decisions[0]
        row['action'] = chosen.get('action') or payload.get('plan_action')
        if chosen['id'] in (payload.get('agent_run_ids') or []):
            payload.setdefault('capital_status', chosen.get('capital'))
    if payload.get('plan') and not payload.get('plan_id'):
        payload['plan_id'] = payload['plan'].get('id')
    if row.get('risk'):
        payload['risk'] = row['risk']
    kind = classify_cycle(payload)['kind']
    if row['key'].startswith('equity:') and kind == 'UNKNOWN':
        kind = {'EQUITY_SIGNAL_NOT_READY':'NO_CANDIDATE', 'ANALYSIS_WAIT':'NO_SELECTION',
                'EQUITY_AUTO_CAPITAL_UNAVAILABLE':('CAPITAL_GAP' if 'capital_gap' in flags else 'NO_FREE_CAPITAL'),
                'EQUITY_MANAGEMENT_SIGNAL_NOT_READY':'POSITION_HELD',
                'EQUITY_AUTO_MARKET_EVIDENCE_UNAVAILABLE':'DATA_GAP'}.get(payload.get('reason'), kind)
    if kind=='RISK_REJECTED':
        flags.add('rejected')
    expired = row['at'] + row['width'] <= time.time()
    if expired and (attempts or events) and not row.get('completion_key') and (not terminal or 'original_at' in row):
        flags.add('missing')
    if not terminal:
        if not expired:
            kind = 'IN_PROGRESS' if attempts or events else 'OPEN_WINDOW'
        else:
            if 'entry' in flags or row.get('conflict') or events:
                flags.add('unknown')
                kind = 'RECEIPT_UNKNOWN'
            elif attempts:
                kind = 'AGENT_FAILURE' if all(a['status']=='failed' for a in attempts) else 'RECEIPT_UNKNOWN'
                if kind=='RECEIPT_UNKNOWN':
                    flags.add('unknown')
            else:
                kind = 'SHIFTED' if row.get('linked_key') else 'NOT_RECORDED'
    if kind in ('RECEIPT_UNKNOWN','INTERRUPTED'):
        flags.add('unknown')
    row.update(kind=kind,status=payload.get('status'),flags=sorted(flags),
               reason=payload.get('agent_error') or payload.get('reason'),
               orders=payload.get('orders_submitted') if terminal else None,
               action=row.get('action') or payload.get('plan_action'),plan_id=payload.get('plan_id'))
    return row


def _brief(row):
    attempts = row['attempts']
    return {**{k:v for k,v in row.items() if k not in ('attempts','event_ids','screening_evidence')},
            'attempt_count':len(attempts),'failed_count':sum(a['status']=='failed' for a in attempts),
            'latest_error':next((a['error'] for a in reversed(attempts) if a['error']), None)}


def trading_records(owner, account, market, start, end, *, source=None, symbol=None, flags=(), keyword='',
                    limit=20, offset=0, key=None, reference=None):
    if not 0 < end-start <= 86400 or set(flags)-set(FILTERS):
        raise HTTPException(422, 'INVALID_TRADING_RECORD_RANGE_OR_FILTER')
    with read_engine().connect() as conn:
        require_owned_account(account, owner, connection=conn, market_type=market)
        if key and market=='CRYPTO' and not key.startswith('run:'):
            parts = key.split(':')
            if len(parts)!=5 or not parts[3].isdigit() or not start<=int(parts[3])<end:
                raise HTTPException(404, 'TRADING_RECORD_NOT_FOUND')
            at = int(parts[3])
            if parts[4].isdigit() and int(parts[4]) in TIMEFRAMES.values():
                # Read the neighboring key too, including completions filed one slot early.
                width = int(parts[4])
                start,end = at-width,at+2*width
        records, unmatched = _index(conn,owner,account,market,start,end)
        if key:
            record = next((row for row in records+unmatched if row['key']==key), None)
            if not record:
                raise HTTPException(404, 'TRADING_RECORD_NOT_FOUND')
            return _detail(conn,owner,account,market,record)
        if reference:
            records.extend(unmatched)
        elif 'unmatched' in flags:
            records = unmatched
        selected = [r for r in records if (not source or r['source']==source)
                    and (not symbol or (r['symbol'] or '').upper()==symbol.upper())]
        if reference:
            selected = [r for r in selected if reference in r['event_ids']
                        or any(attempt['id']==reference for attempt in r['attempts'])]
        previous = None
        if not selected or not any('observed' in r['flags'] for r in selected):
            if not (keyword or reference or source or symbol or 'unmatched' in flags):
                previous = conn.execute(text("""
                    SELECT max(occurred_at) FROM adaptive_engine_events
                    WHERE owner_id=:owner AND account_id=:account AND occurred_at<:start
                      AND event_type IN ('LIVE_CYCLE_COMPLETED','SHADOW_CYCLE_COMPLETED','SHADOW_CYCLE_FINISHED')
                """),dict(owner=owner,account=account,start=start)).scalar()
        if keyword:
            needle = keyword.casefold()
            selected = [r for r in selected if needle in json.dumps(r, ensure_ascii=False, default=str).casefold()]
        counts = Counter(flag for row in selected for flag in row['flags'])
        matched = [r for r in selected if set(flags)<=set(r['flags'])]
        matched.sort(key=lambda row:(row['at'],row['key']),reverse=True)
        return {'items':[_brief(r) for r in matched[offset:offset+limit]], 'total':len(matched),
                'attempts_only':'unmatched' in flags or bool(reference and selected and selected[0]['kind']=='UNMATCHED_ATTEMPT'),
                'previous_completed_at':previous,
                'window_count':len(selected),'counts':counts,
                'completion_count':sum(bool(r.get('completion_key')) for r in selected),
                'unobserved':sum(not r['event_ids'] and not r['attempts'] and not r.get('completion_key') for r in selected),'unmatched_attempts':len(unmatched),'unmatched_roles':Counter(r['attempts'][0]['role'] for r in unmatched),
                'last_observed_at':max((r['at'] for r in selected if 'observed' in r['flags']),default=None),
                'start':start,'end':end,'limit':limit,'offset':offset}


def _points(selection):
    if selection.get('data_points'):
        return selection['data_points']
    normal = default_profile()
    if selection.get('hash') == digest(normal):
        return normal['data_points']
    if selection.get('hash') == LEGACY_DEFAULT:
        return sorted(set(normal['data_points'])-{'events'}|{'derivatives.liquidation'})
    return None


def _selection(source):
    selection = source.get('context_selection') or {}
    result = {**selection, 'data_points': _points(selection)}
    if not result.get('source') and selection.get('hash') == LEGACY_DEFAULT:
        result['source'] = 'legacy_default'
    if 'timeframes' not in result and selection.get('hash') in (LEGACY_DEFAULT, digest(default_profile())):
        result['timeframes'] = {period: cfg['kline_count'] for period,cfg in default_profile()['timeframes'].items()
                                if cfg['enabled']}
    return result


def _facts(meta, *, prepared=False):
    if 'request_facts' in meta:
        return meta['request_facts']
    req = (meta.get('provider_requests') or [{}])[0]
    messages = meta.get('request_messages') if prepared else (req.get('payload') or {}).get('messages')
    for message in messages or []:
        if message.get('role')!='user':
            continue
        try:
            return json.loads(message['content']).get('context') or {}
        except (ValueError,AttributeError,TypeError):
            return {}
    return {}


def _pick(obj, fields):
    return {k:obj[k] for k in fields.split() if isinstance(obj,dict) and k in obj}


def _memory_trace(facts, meta, result, completed):
    memory = facts.get('memory')
    if memory is None:
        return None
    if isinstance(memory, list):
        memory = {'items':memory}
    if not isinstance(memory, dict):
        return None
    supplied = {item['memory_id']:item for item in memory.get('items',[]) if isinstance(item,dict) and item.get('memory_id')}
    trace = {**_pick(memory,'status eligible_sources knowledge_asof'), 'supplied':len(supplied)}
    if not completed or not isinstance(result,dict):
        return trace
    cited = set(result.get('supporting_evidence') or [])
    cited.update((result.get('intent') or {}).get('memory_refs') or [])
    usage = {row['memory_id']:row['use'] for row in (meta.get('memory_usage') or [])
             if row.get('memory_id') in supplied and row.get('use')}
    trace['cited'] = len((cited & supplied.keys()) | {key for key,value in usage.items() if value=='cited'})
    if 'memory_usage' in meta:
        trace.update(adopted=sum(use=='adopted' for use in usage.values()),
                     rejected=sum(use=='rejected' for use in usage.values()))
    return trace


def _attempt(run, output):
    meta = run.prompt_metadata or {}
    request = (meta.get('provider_requests') or [{}])[0]
    receipt = meta.get('professional_receipt') or request.get('receipt') or {}
    prepared = (run.status == 'failed' and meta.get('execution_mode') == 'SHADOW'
                and 'request_facts' not in meta and not meta.get('provider_requests') and bool(meta.get('request_messages')))
    facts = _facts(meta, prepared=prepared)
    source = facts.get('market') or {}
    data = source.get('market_context') or source
    if 'market_context' in source:
        data = {**_pick(source, 'market_source symbol environment instrument_type quote_currency'), **data}
        if source.get('data_quality'):
            data['data_quality'] = source['data_quality']
    result = meta.get('result') or output or receipt.get('result')
    if run.status != 'completed':
        result = None
    usage = receipt.get('usage') or request.get('usage')
    if usage and receipt.get('provider_turn_count') != 0 and not any(usage.get(k) for k in ('input_tokens','output_tokens','prompt_tokens','completion_tokens','input','output')):
        usage = None
    if usage and 'prompt_tokens' in usage:
        usage = {'input_tokens': usage['prompt_tokens'], 'output_tokens': usage.get('completion_tokens'),
                 'cached_input_tokens': (usage.get('prompt_tokens_details') or {}).get('cached_tokens')}
    elif usage and 'input' in usage:
        usage = {'input_tokens':usage['input'], 'output_tokens':usage.get('output'),
                 'cached_input_tokens':usage.get('cachedInput')}
    role = run.agent_key
    task = receipt.get('task_id') or request.get('task_id') or (request.get('payload') or {}).get('task_id')
    env = facts.get('cycle_envelope') or meta.get('cycle_envelope') or {}
    if not task and meta.get('cycle_id'):
        task = 'quant-cycle-' + run.run_id
    if not task and run.status=='completed' and role=='analysis' and env.get('execution_mode')=='SHADOW' and env.get('deadline'):
        task = f"shadow-{env['execution_exchange']}-{env['symbol']}-{env['deadline']}"
    return dict(id=run.run_id,role=role,snapshot=run.snapshot_id,status=run.status,
                started_at=_utc(run.started_at),finished_at=_utc(run.finished_at),latency_ms=run.latency_ms,
                error=receipt.get('error_code') or receipt.get('error') or request.get('error_code') or run.error_code,
                origin='native' if 'request_facts' in meta else 'legacy',
                receipt={**_pick(receipt,'state selected_model routed_model actual_model execution_mode usage_scope timing provider_turn_count omitted_stale_liquidation'),
                         'task_id':task,'usage':usage,'sent':request.get('sent'),'prepared_only':prepared},
                selection=_selection(source),market=data,
                envelope=_pick(env,'cycle_id market_asof configuration_revision deadline execution_exchange pool_hash snapshot_id position_revision strategy_evidence'),
                input=_pick(facts,'symbol instrument_id position_management_context factor_snapshot_id previous_thesis prior_plan plan account_risk_constraints entry_candidate_pool allowed_evidence_refs cycle_envelope portfolio venue_capital strategy_match risk_check strategy_version_id strategy factor_evidence factor_snapshot_ids position memory analysis entry_allowed allowed_actions entry_types entry_margin_limit cost_basis capital_status risk_state market_reference signal candidate evidence_round_remaining evidence_requests evidence_responses previous_run_id supplement_summary'),
                output=result,memory_usage=meta.get('memory_usage'),
                memory_trace=_memory_trace(facts,meta,result,run.status=='completed'))


def _order_progress(state, payload):
    """A root's reconciled position includes child fills. Its original order does not."""
    native = payload.get('native_reconciliation') or {}
    exchange = payload.get('exchange_result') or {}
    reconciliation = payload.get('reconciliation') or {}
    assessment = native.get('assessment') or {}
    filled = native.get('filled_quantity')
    if filled is None:
        filled = exchange.get('filled_quantity')
    if filled is None and payload.get('parent_id'):
        filled = reconciliation.get('filled_quantity')
    requested = payload.get('quantity')
    terminal = assessment.get('terminal',exchange.get('terminal'))
    progress = {'filled':filled,'terminal':terminal}
    if filled is not None and requested is not None and not assessment.get('blockers'):
        remaining = decimal(requested) - decimal(filled)
        if remaining >= 0 and terminal is not None:
            progress['pending'] = '0' if terminal else str(remaining)
            progress['unfilled'] = str(remaining)
    if not payload.get('parent_id'):
        size = reconciliation.get('filled_quantity')
        if state=='PROTECTED' and size is not None and reconciliation.get('protected') is True:
            progress.update(net_size=size, covered=size, uncovered='0')
        elif state=='RECONCILED' and size is not None and decimal(size)==0:
            progress.update(net_size='0', covered='0', uncovered='0')
        elif size is not None:
            progress['last_reconciled_size'] = size
    return progress


def _detail(conn,owner,account,market,row):
    ids = [a['id'] for a in row['attempts']]
    payload = {}
    events = []
    outputs = {}
    params = {'account':account,'owner':owner,'ids':ids,'events':row['event_ids']}
    for event in conn.execute(text("""
        SELECT id,event_type,event_key,occurred_at,target_id,payload
        FROM adaptive_engine_events WHERE account_id=:account AND owner_id=:owner
        AND (id=ANY(:events) OR (target_id=ANY(:ids) AND target_type='agent_run'
             AND event_type IN ('ANALYSIS_COMPLETED','POOL_ANALYSIS_COMPLETED','DECISION_COMPLETED','RISK_EVALUATED')))
        ORDER BY occurred_at,id
    """),params).mappings():
        data = event.payload or {}
        if event.id == row['terminal_id']:
            payload = data
        if data.get('result'):
            outputs[event.target_id] = data['result']
        events.append({**_pick(dict(event),'id event_type event_key occurred_at target_id'),
                       'data':_pick(data,'status reason approved reference_price observed_at orders_submitted risk_policy_hash portfolio_hash capital_status venue_capital strategy_match risk_check risk evidence_request_run_id evidence_responses strategy_version_id match_run_id plan_id journal_id agent_error candidate_counts assessment trigger snapshot_id market_asof pool_hash ready_ids candidates signal')})
    attempts = [_attempt(run,outputs.get(run.run_id)) for run in conn.execute(text("""
        SELECT run_id,agent_key,status,snapshot_id,prompt_metadata,started_at,finished_at,error_code,latency_ms
        FROM agent_runs WHERE account_id=:account AND run_id=ANY(:ids) ORDER BY started_at,run_id
    """),params).mappings()]
    decisions = [a for a in attempts if a['role']=='decision' and a['status']=='completed']
    chosen = next((a for a in decisions if a['id'] in (payload.get('agent_run_ids') or [])), None)
    if not chosen and len(decisions)==1:
        chosen = decisions[0]
    if not chosen and not decisions:
        chosen = next((a for a in attempts if a['id'] in (payload.get('agent_run_ids') or [])), None)
    facts = chosen['input'] if chosen else {}
    strategy = facts.get('strategy_version_id') or payload.get('selected_version_id') or payload.get('strategy_version_id')
    evidence = (facts.get('cycle_envelope') or {}).get('strategy_evidence') or (chosen or {}).get('envelope',{}).get('strategy_evidence')
    frozen = (evidence or {}).get(strategy) or {}
    pool = facts.get('entry_candidate_pool') or {}
    candidates = pool.get('candidates') or []
    if isinstance(candidates,dict):
        candidates = [dict(zip(candidates['columns'], values)) for values in candidates.get('data',[])]
    baseline = None
    if facts and (pool or facts.get('instrument_id')):
        baseline = rule_comparison({**facts,'entry_candidate_pool':{**pool, 'candidates':candidates}})
    candidate = next((item for item in candidates if item.get('strategy_version_id')==strategy),None)
    if candidate and not frozen:
        frozen = _pick(candidate,'definition_hash evaluation_id')
    evaluation = frozen.get('evaluation_id')
    research = None
    if strategy:
        info = conn.execute(text("""
            SELECT v.id,v.version,v.state,v.approved_at,v.definition_hash,v.evaluation_id AS current_evaluation_id,
                r.id AS evaluation_id,
                r.state AS validation_state,r.dataset_hash,r.cost_model_hash,r.evaluator_version,r.report,
                j.id AS job_id,j.state AS job_state,j.kind AS job_kind,j.error_code AS job_error
            FROM adaptive_strategy_versions v
            LEFT JOIN adaptive_strategy_validation_runs r ON r.id=:evaluation AND r.owner_id=v.owner_id
                AND r.strategy_version_id=v.id AND r.strategy_hash=:definition
            LEFT JOIN adaptive_strategy_research_jobs j ON j.id=r.report->>'research_job_id'
                AND j.account_id=:account AND j.owner_id=:owner
            WHERE v.id=:strategy AND v.owner_id=:owner
        """), dict(strategy=strategy,owner=owner,account=account,evaluation=evaluation,
                   definition=frozen.get('definition_hash'))).mappings().first()
        if info:
            research = dict(info)
            research['frozen'] = _pick(frozen,'evaluation_id definition_hash')
            research['signal'] = _pick(candidate,'signal_id signal_timeframe signal_closed_at signal_valid_until eligibility readiness eligibility_reasons readiness_reasons')
            if research['evaluation_id'] and chosen:
                review = conn.execute(text("""
                    SELECT id,state,created_at,closed_at,round_count,policy_version FROM strategy_review_sessions
                    WHERE account_id=:account AND owner_id=:owner AND strategy_version_id=:version
                      AND evaluation_id=:evaluation AND definition_hash=:definition
                      AND CAST(closed_at AS timestamptz)<=to_timestamp(:as_of)
                    ORDER BY closed_at DESC,id DESC LIMIT 1
                """),dict(account=account,owner=owner,version=strategy,evaluation=evaluation,
                          definition=frozen['definition_hash'],as_of=chosen['started_at']/1000)).mappings().first()
                research['review']=dict(review) if review else None
            next_check = conn.execute(text('''
                SELECT x.id,x.window_start,x.window_end,
                       coalesce(j.state,CASE WHEN x.window_end<=extract(epoch from now()) THEN 'DUE' ELSE 'PENDING' END) AS state,
                       j.id AS job_id, j.report_state, j.unavailable_reason, j.holdout_report,
                       x.payload->>'training_dataset_hash' AS training_dataset_hash,
                       coalesce(x.payload->>'cost_model_hash',x.payload->>'training_cost_model_hash') AS cost_model_hash,
                       x.payload->>'training_cutoff' AS training_cutoff,
                       x.payload->>'validation_plan_hash' AS validation_plan_hash,
                       x.payload->>'reserved_at' AS reserved_at
                FROM adaptive_validation_exposures x
                LEFT JOIN LATERAL (
                    SELECT id,state,result #>> '{report,state}' AS report_state,result->'report' AS holdout_report,
                           coalesce(result #>> '{report,holdout_unavailable}',result #>> '{report,reason}',error_code) AS unavailable_reason
                    FROM adaptive_strategy_research_jobs WHERE owner_id=x.owner_id AND account_id=:account
                      AND result #>> '{holdout,holdout_id}'=x.id
                    ORDER BY created_at DESC,id DESC LIMIT 1
                ) j ON true
                WHERE x.owner_id=:owner AND x.strategy_version_id=:version
                  AND x.payload->>'account_id'=CAST(:account AS text) AND x.payload->>'exposure_reason'=ANY(:reasons)
                ORDER BY x.window_start DESC,x.id DESC LIMIT 1
            '''),dict(owner=owner,version=strategy,account=account,
                       reasons=[EQUITY_RESERVATION,REFLECTION_RESERVATION])).mappings().first()
            research['holdout'] = dict(next_check) if next_check else None
            if next_check:
                research['holdout_math_evidence'] = research_summary(research['holdout'].pop('holdout_report') or {})
            admission = conn.execute(text('''
                SELECT state,updated_at FROM adaptive_execution_admissions
                WHERE account_id=:account AND strategy_version_id=:version ORDER BY updated_at DESC LIMIT 1
            '''), dict(account=account,version=strategy)).mappings().first()
            research['admission']=dict(admission) if admission else None
            report = research.pop('report')
            research['math_evidence'] = research_summary(report or {})
            research['evidence'] = _pick(report,'validation_independence out_of_sample cost_basis validation_cost_policy cost_evidence funding_status funding_source fee_source funding_coverage_verified configured_funding_rate train_gate risk_policy_version rejection_reasons selection_bias experiment_ids windows')
            if research['job_id']:
                research['experiments'] = [dict(row) for row in conn.execute(text(
                    'SELECT id,state,error_code FROM adaptive_research_experiments WHERE job_id=:job AND account_id=:account ORDER BY created_at,id'
                ),dict(job=research['job_id'],account=account)).mappings()]
    plan = None
    plan_id = payload.get('plan_id') or (payload.get('plan') or {}).get('id')
    if plan_id:
        saved = conn.execute(text('''
            SELECT id,symbol,state,execution_mode,revision,origin_strategy_version_id,payload
            FROM adaptive_trading_plans WHERE account_id=:account AND id=:plan AND market_type=:market
        '''),dict(account=account,plan=plan_id,market=market)).mappings().first()
        if saved:
            plan = {**_pick(dict(saved),'id symbol state execution_mode revision origin_strategy_version_id'),
                    **_pick(saved.payload,'fill_ledger entry_price filled_quantity fee funding protection reconciliation')}
    orders = []
    if row['mode']=='LIVE':
        intents = [e['target_id'] for e in events if e['event_type'].startswith('LIVE_CYCLE_')]
        intents.extend(a['envelope']['cycle_id'] for a in attempts if a['envelope'].get('cycle_id'))
        for order in conn.execute(text("""
            WITH original AS (
                SELECT id,coalesce(payload->>'parent_id',id) AS root FROM adaptive_execution_journal
                WHERE account_id=:account AND (id=:journal OR intent_id=ANY(:intents))
            )
            SELECT id,intent_id,strategy_version_id,client_order_id,state,updated_at,payload,id IN (SELECT id FROM original) AS direct
            FROM adaptive_execution_journal
            WHERE account_id=:account AND (id IN (SELECT root FROM original)
                OR payload->>'parent_id' IN (SELECT root FROM original))
            ORDER BY direct DESC,updated_at,id
        """),dict(account=account,journal=payload.get('journal_id'),intents=intents)).mappings():
            outcome = execution_outcome({**dict(order), 'symbol':row['symbol'], 'source':order.payload.get('exchange'),
                'ledger':order.payload.get('native_fill_ledger'), 'settlement':order.payload.get('native_closed_result')})
            orders.append({**_pick(dict(order),'id intent_id client_order_id state updated_at direct'),
                           'outcome':outcome, 'progress':_order_progress(order.state,order.payload),
                           **_pick(order.payload,'exchange quantity exchange_result reconciliation parent_id protection protection_result native_closed_result management_action position_action reference_price fill_cost_status fill_receipts native_fill_ledger native_protection_exit_receipts ledger_status reconcile_error'),
                           'native_reconciliation':_pick(order.payload.get('native_reconciliation'),
                               'status observed_at order_id filled_quantity fill_receipts fill_cost_status blockers assessment')})
    targets = row['event_ids'] + ([plan['id']] if plan else [])
    outcomes = [dict(o) for o in conn.execute(text("""
        SELECT o.id,o.target_id,o.horizon_seconds,o.cutoff,o.state,
               o.report->>'interpretation' AS interpretation, o.report->>'price_change' AS price_change,
               o.report->>'sample_count' AS sample_count, o.report->'fetched_at' AS fetched_at,
               o.report->>'unit' AS unit,o.report->'window_start' AS window_start,o.report->'window_end' AS window_end,
               o.report->>'reason' AS observation_reason,o.report->>'outcome_kind' AS outcome_kind,
               r.event_type AS review_status,r.available_at AS reviewed_at,r.payload->>'reason' AS reason,
               o.report #>> '{assessment,kind}' AS assessment_kind,
               EXISTS(SELECT 1 FROM adaptive_memory_records m
                      WHERE m.account_id=o.account_id AND m.evidence_ref='outcome:'||o.id
                        AND m.gbrain_id IS NOT NULL AND m.revoked_at IS NULL) AS memory_delivered,
               r.payload->>'representative_id' AS representative_id,
               r.payload #>> '{reflection,lesson}' AS lesson,
               r.payload #> '{reflection,counter_evidence}' AS counter_evidence,
               r.payload->>'verification_status' AS verification_status
        FROM adaptive_outcome_evaluations o
        LEFT JOIN LATERAL (
            SELECT event_type,available_at,payload FROM adaptive_engine_events
            WHERE account_id=o.account_id AND owner_id=:owner AND target_type='outcome' AND target_id=o.id
              AND event_type IN ('REFLECTION_COMPLETED','REFLECTION_UNAVAILABLE')
            ORDER BY occurred_at DESC,id DESC LIMIT 1
        ) r ON true
        WHERE o.account_id=:account AND o.target_id=ANY(:targets) ORDER BY o.horizon_seconds,o.id
    """),dict(account=account,owner=owner,targets=targets)).mappings()]
    return dict(record=_brief(row), market_type=market, attempts=attempts, events=events, orders=orders,plan=plan,
                screening_evidence=row.get('screening_evidence'), research=research, rules=baseline, outcomes=outcomes, memory_usage=payload.get('memory_usage',[]))


def latest_inputs(owner,account):
    with read_engine().connect() as conn:
        require_owned_account(account, owner, connection=conn)
        rows = conn.execute(text("""
            SELECT k.role,r.run_id,r.status,r.started_at,r.prompt_metadata
            FROM (VALUES ('analysis'),('decision')) k(role)
            CROSS JOIN LATERAL (
                WITH recent AS MATERIALIZED (
                    SELECT run_id,status,started_at,prompt_metadata FROM agent_runs
                    WHERE account_id=:account AND agent_key=k.role ORDER BY started_at DESC,run_id DESC
                )
                SELECT * FROM recent WHERE prompt_metadata->>'engine_type'='FACTOR_DRIVEN' LIMIT 1
            ) r
        """),{'account':account}).mappings()
        from services.canonical_market.realtime_cache import read_cache
        from services.trading_account_views import risk_heartbeat, _worker_heartbeat
        from services.trading_risk_policy import RiskConfigurationError, configured_limits, runtime_policy
        scope = conn.execute(text('''
            SELECT a.execution_mode,a.max_leverage,s.revision,s.values,s.effective_at FROM accounts a
            LEFT JOIN adaptive_account_settings s ON s.account_id=a.id WHERE a.id=:account
        '''),{'account':account}).mappings().one()
        mode = scope.execution_mode
        settings = scope['values'] or {}
        source = settings.get('market_source')
        last = conn.execute(text("""
            WITH recent AS MATERIALIZED (
                SELECT event_type,occurred_at,payload FROM adaptive_engine_events
                WHERE owner_id=:owner AND account_id=:account AND symbol=ANY(:symbols)
                  AND occurred_at>=:effective
                  AND event_type IN ('ENTRY_POOL_REFRESHED','SHADOW_CYCLE_COMPLETED','LIVE_CYCLE_COMPLETED',
                                     'SHADOW_CYCLE_STARTED','LIVE_CYCLE_STARTED')
                ORDER BY occurred_at DESC
            )
            SELECT (SELECT (payload->>'market_asof')::bigint FROM recent
                    WHERE event_type IN ('ENTRY_POOL_REFRESHED','SHADOW_CYCLE_COMPLETED','LIVE_CYCLE_COMPLETED')
                      AND payload->>'market_source'=:source
                      AND payload->>'configuration_revision'=CAST(:revision AS text)
                      AND payload->>'pool_hash' IS NOT NULL AND payload->>'market_asof' IS NOT NULL
                    LIMIT 1) AS pool_at,
                   (SELECT occurred_at FROM recent WHERE event_type IN ('SHADOW_CYCLE_COMPLETED','LIVE_CYCLE_COMPLETED')
                    LIMIT 1) AS completed_at,
                   (SELECT occurred_at FROM recent WHERE event_type IN ('SHADOW_CYCLE_STARTED','LIVE_CYCLE_STARTED')
                    LIMIT 1) AS started_at
        """),dict(account=account,owner=owner,source=source,revision=scope.revision,
                  symbols=settings.get('symbols',[]),
                  effective=int(datetime.fromisoformat(scope.effective_at).timestamp()) if scope.effective_at else 0)).mappings().one()
        # Matching continues when the model is on hold. Its timestamp is not a pool refresh.
        latest_match = conn.execute(text('''
            SELECT market_source,symbol,matching_timeframe,state,bar_closed_at,available_at
            FROM adaptive_strategy_match_runs
            WHERE account_id=:account AND market_source=:source AND settings_revision=:revision
              AND symbol=ANY(:symbols) AND available_at<=:now
            ORDER BY available_at DESC,bar_closed_at DESC,symbol LIMIT 1
        '''),dict(account=account,source=source,revision=scope.revision,symbols=settings.get('symbols',[]),
                  now=int(time.time()))).mappings().first() if source else None
        dispatch = 'QUANT_SHADOW_DISPATCH_OWNER' if mode == 'SHADOW' else 'QUANT_LIVE_EXECUTION_OWNER'
        risk_native = os.getenv('QUANT_SHADOW_RISK_DISPATCH_OWNER')=='openmausbot'
        risk = {}
        if mode == 'SHADOW' and source:
            try:
                limits = configured_limits(conn, account)
                risk = risk_heartbeat(account, runtime_policy(limits, scope.max_leverage), scope, risk_native) or {}
            except RiskConfigurationError as error:
                risk = {'reported_ready': False, 'risk_error': str(error)}
        latest_factor = conn.execute(text('''
            SELECT exchange,symbol,period,timestamp FROM factor_values
            WHERE exchange=:source AND symbol=ANY(:symbols) AND period=:period AND value IS NOT NULL
            ORDER BY id DESC LIMIT 1
        '''),dict(source=source,symbols=settings.get('symbols',[]),period=settings.get('execution_timeframe'))).mappings().first() if source else None
        factor_worker = read_cache('quant:worker:factor')
        matching_worker = read_cache('quant:worker:matching')
        cycle = read_cache('quant:worker:shadow-cycle') if mode == 'SHADOW' and os.getenv(dispatch)=='openmausbot' else None
        inputs = {'dispatch':{**dict(last), 'mode':mode, 'native': os.getenv(dispatch)=='openmausbot',
                              'active':settings.get('auto_match'),
                              'cycle_heartbeat': cycle.get('observed_at') if cycle is not None else _worker_heartbeat(mode),
                              'usage_limit':cycle.get('usage_limit') if cycle and settings.get('auto_match') else None,
                              'factor':dict(latest_factor) if latest_factor else None,
                              'latest_match':dict(latest_match) if latest_match else None,
                              'factor_heartbeat':factor_worker.get('observed_at'), 'factor_error':bool(factor_worker.get('error')),
                              'matching_heartbeat':matching_worker.get('observed_at'), 'matching_error':bool(matching_worker.get('error')),
                              'matching_native':os.getenv('QUANT_MATCHING_DISPATCH_OWNER')=='openmausbot',
                              'risk_native':risk_native, 'risk_at':risk.get('completed_at'),
                              'risk_ready': risk.get('reported_ready')}}
        common = account_profile(conn,account)
        resets = dict(conn.execute(text('''
            SELECT split_part(key,'.',5),extract(epoch FROM updated_at)*1000
            FROM system_configs WHERE key LIKE :prefix AND value IS NULL
        '''),dict(prefix=f'market_context.{account}.FACTOR_DRIVEN.role.%')).all())
        inputs['profiles'] = {}
        for role in ('analysis','decision'):
            current = effective_profile(account_profile(conn,account,role),common)
            config = current['config']
            inputs['profiles'][role] = {
                **_pick(current,'hash source revision account_revision'),
                'saved_at':max(current.get('saved_at') or 0,int(resets.get(role) or 0)),
                'data_points':config['data_points'],
                'timeframes':{tf:w['kline_count'] for tf,w in config['timeframes'].items() if w['enabled']}}
        from services.trading_plans.shadow_cycle import evidence_loop_enabled
        inputs['evidence_loop_enabled'] = evidence_loop_enabled()
        for run in rows:
            meta = run.prompt_metadata or {}
            market = _facts(meta).get('market') or {}
            data = market.get('market_context') or market
            counts = {tf:len(bars.get('candles') or bars.get('data') or [])
                      for tf,bars in (data.get('timeframes') or {}).items()}
            inputs[run.role] = {'status':run.status,'at':_utc(run.started_at),'run_id':run.run_id,
                                'origin':'native' if 'request_facts' in meta else 'legacy',
                                'selection':_selection(market),'counts':counts}
    return inputs
