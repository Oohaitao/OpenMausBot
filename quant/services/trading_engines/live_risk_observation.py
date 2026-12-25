"""Independent LIVE account risk evidence; no execution or protection writer."""

import os
import time
from sqlalchemy import text
from database.connection import read_engine
from services.evidence_hash import digest
from services.trading_engines.live_mandate import scope,verify,LiveLimits
from services.trading_engines.live_journal import capital_execution_fingerprint, UNRESOLVED,same_quantity
from services.trading_plans.portfolio_risk import check_limits
from services.trading_plans.position_kernel import decimal
from services.trading_risk_policy import configured_limits, runtime_policy
from services.trading_venue_positions import observe_connection, observe_open_orders, observe_positions

def heartbeat_key(account):
    return f"{os.getenv('ADAPTIVE_NAMESPACE','alpha:adaptive')}:omb:live:risk-observation:{account}"


def frozen_context(connection, owner, account, *, market_type='CRYPTO'):
    binding, wallet = scope(connection,owner,account,market_type=market_type)
    args={'owner':owner,'account':account}
    saved=connection.execute(text("""
        SELECT a.execution_mode,a.max_leverage,s.revision,s.values,m.limits,m.enabled
        FROM accounts a LEFT JOIN adaptive_account_settings s ON s.account_id=a.id
        JOIN adaptive_live_mandates m ON m.account_id=a.id AND m.owner_id=a.user_id
        WHERE a.id=:account AND a.user_id=:owner AND NOT a.is_deleted
    """),args).mappings().one()
    limits=configured_limits(connection,account,binding['exchange'],saved['max_leverage'])
    rules=runtime_policy(limits,saved['max_leverage'])
    capital=connection.execute(text("""
        SELECT peak_equity,day_bucket,day_start_equity,last_equity,consecutive_losses,cooldown_until
        FROM adaptive_live_capital_states WHERE account_id=:account
    """),args).mappings().one_or_none()
    journals=[dict(row) for row in connection.execute(text("""
        SELECT id,client_order_id,state,strategy_version_id,payload
        FROM adaptive_execution_journal WHERE account_id=:account ORDER BY id
    """),args).mappings()]
    identity=digest({'binding':binding,'revision':saved['revision'],'policy':rules.model_dump(),
                     'enabled':saved['enabled'],'activity':capital_execution_fingerprint(journals)})
    return {'binding':binding,'wallet':wallet,'settings':dict(saved),'rules':rules,
            'capital':dict(capital) if capital else None,'journals':journals,'identity':identity}


def _balance(source,wallet,*,instrument=None,contract=None):
    if source=='binance':
        credentials={'api_key':wallet['api_key_encrypted'],'secret_key':wallet['secret_key_encrypted']}
    else:
        credentials={'private_key':wallet['private_key_encrypted'],
                     'master_wallet_address':wallet['master_wallet_address'] or wallet['wallet_address']}
    if instrument is None:
        return observe_connection(source,credentials)
    # XYZ is the registered USD-quoted linear stock universe. Its actual
    # collateral token must be USDC (spot token 0).
    if (source!='hyperliquid' or contract['dex']!='xyz' or contract.get('collateral_token')!=0
            or instrument['quote_currency']!='USD' or contract.get('contract_multiplier')!=1):
        raise ValueError('LIVE_CAPITAL_BUDGET_UNAVAILABLE')
    balance=observe_connection(source,credentials,dex=contract['dex'])
    if not balance['budget_complete'] or not balance['venue_capable']:
        raise ValueError('LIVE_CAPITAL_BUDGET_UNAVAILABLE')
    from services.canonical_market.equity_market import conversion_at
    now=int(time.time())
    _,_,fx,at=conversion_at({**instrument,'quote_currency':'USDC'},now,now)
    if fx is None or at is None or not 0<=now-at<=120 or decimal(fx)<=0:
        raise ValueError('LIVE_CAPITAL_FX_UNAVAILABLE')
    fx=decimal(fx)
    # Convert balances and monetary risk together; never alter native prices.
    return {**balance,**{k:str(decimal(balance[k])*fx) for k in
            ('equity','used_margin','available_balance')},
            'balance_currency':'USD','collateral_currency':'USDC','price_to_usd':str(fx),
            'fx_observed_at':at}


def capital_blockers(capital,equity,limits,now):
    if not capital:
        return ['LIVE_CAPITAL_BASELINE_REQUIRED']
    peak=decimal(capital['peak_equity'])
    daily=decimal(capital['day_start_equity'])
    reasons=[]
    if peak<=0 or daily<=0:
        return ['LIVE_CAPITAL_BASELINE_INVALID']
    if equity<peak*(1-decimal(limits.max_drawdown)):
        reasons.append('LIVE_DRAWDOWN_LIMIT')
    if capital['day_bucket']!=now//86400:
        reasons.append('LIVE_CAPITAL_DAY_BASELINE_REQUIRED')
    elif equity<daily*(1-decimal(limits.max_daily_loss)):
        reasons.append('LIVE_DAILY_LOSS_LIMIT')
    if now<capital['cooldown_until']:
        reasons.append('LIVE_LOSS_COOLDOWN_ACTIVE')
    if capital['consecutive_losses']>=limits.max_consecutive_losses:
        reasons.append('LIVE_CONSECUTIVE_LOSS_LIMIT')
    return reasons


def _protection_record(root,journals,source):
    payload=root['payload']
    revision=next((r for r in journals if r['id']==payload.get('protection_revision')
                   and r['payload'].get('parent_id')==root['id']),None)
    protection=((revision or {}).get('payload',{}).get('protection_result')
                or payload.get('protection_result')
                or (payload.get('reconciliation') or {}).get('protection')
                or (payload.get('exchange_result') or {}).get('protection') or {})
    return {'source':source,'symbol':payload['intent']['symbol'],
            'client_order_id':root['client_order_id'],
            'protection_client_id':revision['client_order_id'] if revision else None,
            'stop_order_id':protection.get('sl_order_id'),'take_profit_order_id':protection.get('tp_order_id'),
            'stop_loss':protection.get('stop_loss_trigger',payload['intent'].get('stop_loss')),
            'take_profit':protection.get('take_profit_trigger',payload['intent'].get('take_profit'))}


def assess(context,balance,positions,orders,now):
    binding,settings,rules,journals=(context[k] for k in ('binding','settings','rules','journals'))
    reasons=[]
    protections=[]
    if any(balance.get(k) is None for k in ('equity','used_margin','available_balance')):
        return {'scope':'NATIVE_LIVE_OBSERVATION','account_risk':None,
                'equity':balance['equity'],'available_balance':balance['available_balance'],
                'used_margin':balance['used_margin'],'protections':[],
                'blockers':['LIVE_CAPITAL_BUDGET_UNAVAILABLE'],'checks_passed':False,'orders_authorized':False}
    equity=decimal(balance['equity'])
    margin=decimal(balance['used_margin'])
    cash=decimal(balance['available_balance'])
    if balance.get('budget_complete') is False:
        reasons.append('LIVE_CAPITAL_BUDGET_UNAVAILABLE')
    if not balance['venue_capable'] or equity<=0 or cash<=0:
        reasons.append('LIVE_BALANCE_OR_CAPABILITY_UNAVAILABLE')
    raw=settings['limits']
    if digest(raw)!=binding['policy_hash']:
        raise ValueError('LIVE_MANDATE_POLICY_HASH_INVALID')
    limits=LiveLimits.model_validate(raw)
    reasons.extend(capital_blockers(context['capital'],equity,limits,now))
    if positions['status']!='available' or orders['status']!='available':
        reasons.append('LIVE_POSITION_OR_ORDER_COVERAGE_INCOMPLETE')
    if any(row['state'] in UNRESOLVED for row in journals):
        reasons.append('LIVE_UNRESOLVED_ORDER')
    if any(row['state']=='RECONCILED' and not row['payload'].get('parent_id')
           and row['payload'].get('position_closed_observed_at')
           and (row['payload'].get('native_submission_request_hash') or row['payload'].get('native_closed_result'))
           and row['payload'].get('capital_outcome_status')!='RECORDED' for row in journals):
        reasons.append('LIVE_CLOSED_CAPITAL_OUTCOME_PENDING')
    if sum((row['payload'].get('submitted_at') or 0)>now-3600 for row in journals)>=limits.max_orders_per_hour:
        reasons.append('LIVE_ORDER_RATE_LIMIT')
    if len(positions['items'])>limits.max_positions:
        reasons.append('LIVE_POSITION_COUNT_LIMIT')
    actual=[]
    fx=decimal(balance.get('price_to_usd',1))
    claimed=set()
    confirmed_protection_ids=set()
    for position in positions['items']:
        symbol=position['symbol']
        quantity=decimal(position['quantity'])
        if symbol in claimed:
            reasons.append('LIVE_POSITION_IDENTITY_AMBIGUOUS')
            continue
        claimed.add(symbol)
        roots=[row for row in journals if row['state']=='PROTECTED'
               and not row['payload'].get('parent_id')
               and row['payload'].get('exchange')==binding['exchange']
               and row['payload'].get('intent',{}).get('symbol')==symbol]
        if len(roots)!=1:
            reasons.append('LIVE_POSITION_LINEAGE_REQUIRED')
            continue
        root=roots[0]
        payload=root['payload']
        known=(payload.get('reconciliation') or payload.get('exchange_result') or {}).get('filled_quantity')
        direction=payload['intent'].get('operation')
        if (known is None or not same_quantity(abs(quantity),known)
                or direction!=('buy' if quantity>0 else 'sell')):
            reasons.append('LIVE_POSITION_CHANGED_OUTSIDE_EXECUTOR')
            continue
        record=_protection_record(root,journals,binding['exchange'])
        proof=protection_evidence(record,orders,position)
        if proof['fully_confirmed']:
            confirmed_protection_ids.update(str(item['order_id']) for item in proof['details'].values())
        protections.append({'journal_id':root['id'],'symbol':symbol,**proof})
        if not proof['fully_confirmed']:
            reasons.append('LIVE_PROTECTION_NOT_CONFIRMED')
        if position['leverage'] is None or decimal(position['leverage'])>rules.leverage_cap:
            reasons.append('LIVE_LEVERAGE_UNCONFIRMED_OR_EXCEEDED')
        if position['mark_price'] is None:
            reasons.append('LIVE_POSITION_MARK_UNAVAILABLE')
            continue
        actual.append({'symbol':symbol,'quantity':str(quantity),'reference_price':str(decimal(position['mark_price'])*fx),
                       'stop_loss':str(decimal(record['stop_loss'])*fx) if record['stop_loss'] is not None else None})
    for root in journals:
        if root['state']=='PROTECTED' and not root['payload'].get('parent_id'):
            if root['payload'].get('intent',{}).get('symbol') not in claimed:
                reasons.append('LIVE_CLOSED_POSITION_RECONCILIATION_REQUIRED')
    if any(str(order['order_id']) not in confirmed_protection_ids for order in orders['items']):
        reasons.append('LIVE_UNRECONCILED_OPEN_ORDER')
    result=None
    if not reasons:
        try:
            result=check_limits(rules,equity=equity,margin_used=margin,positions=actual,reservations=[],
                proposed={'symbol':'','quantity':0,'reference_price':0,'stop_loss':None,'margin':0})
        except ValueError as error:
            reasons.append(str(error))
    return {'scope':'NATIVE_LIVE_OBSERVATION','account_risk':result,'equity':str(equity),
            'available_balance':str(cash),'used_margin':str(margin),'protections':protections,
            'blockers':sorted(set(reasons)),'checks_passed':not reasons,'orders_authorized':False}


def observe_account(owner,account):
    started=time.monotonic()
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        context=frozen_context(connection,owner,account)
    binding,wallet=context['binding'],context['wallet']
    verify(binding,wallet)
    source=binding['exchange']
    balance=_balance(source,wallet)
    positions=observe_positions(source,wallet)
    orders=observe_open_orders(source,wallet)
    report=assess(context,balance,positions,orders,int(time.time()))
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        current=frozen_context(connection,owner,account)
    if current['identity']!=context['identity'] or current['wallet']!=wallet:
        raise ValueError('LIVE_RISK_OBSERVATION_SCOPE_CHANGED')
    elapsed=time.monotonic()-started
    if elapsed>context['rules'].risk_max_delay_seconds:
        report['blockers']=sorted(set(report['blockers']+['LIVE_RISK_OBSERVATION_EXPIRED']))
        report['checks_passed']=False
    return {**report,'account_id':account,'completed_at':time.time(),'duration_seconds':elapsed,
            'configuration_revision':str(context['settings']['revision']),
            'mandate_revision':binding['revision'],'identity_binding_id':binding['identity_binding_id'],
            'policy_hash':digest(context['rules'].model_dump()),'mandate_policy_hash':binding['policy_hash'],
            'activity_fingerprint':capital_execution_fingerprint(context['journals']),
            'context_identity':context['identity']}



def protection_evidence(journal, orders, position):
    source=journal['source']
    symbol=journal['symbol']
    client_id=journal['protection_client_id'] or journal['client_order_id']
    candidates=[order for order in orders['items'] if order['symbol']==symbol
                and order['reduce_only'] and order['trigger_price'] is not None]
    result={}
    for kind,field,target in (('sl','stop_order_id','stop_loss'),('tp','take_profit_order_id','take_profit')):
        identifier=journal[field]
        cloid='0x'+digest(client_id+':'+kind)[:32] if source=='hyperliquid' else None
        matches=[order for order in candidates if
                 (identifier is not None and order['order_id']==str(identifier))
                 or (cloid is not None and order['client_order_id']==cloid)]
        if not matches:
            result[kind]={'present':False if orders['status']=='available' and (identifier or cloid) else None,
                          'quantity_matches':None,'trigger_matches':None,'side_matches':None}
            continue
        if len(matches)!=1:
            result[kind]={'present':True,'quantity_matches':None,'trigger_matches':None,'side_matches':None,
                          'reason':'PROTECTION_ORDER_IDENTITY_AMBIGUOUS'}
            continue
        order=matches[0]
        quantity=decimal(position['quantity']) if position else None
        expected=journal[target]
        result[kind]={'present':True,
            'quantity_matches':abs(decimal(order['quantity']))==abs(quantity) if quantity is not None and order['quantity'] is not None else None,
            'trigger_matches':decimal(order['trigger_price'])==decimal(expected) if expected is not None else None,
            'side_matches':order['side']==('sell' if quantity>0 else 'buy') if quantity is not None and quantity!=0 else None,
            'order_id':order['order_id']}
    return {'stop_loss':result['sl']['present'],'take_profit':result['tp']['present'],
            'coverage':orders['status'],'details':result,
            'fully_confirmed':bool(position and orders['status']=='available' and all(
                item['present'] is True and item['quantity_matches'] is True and
                item['trigger_matches'] is True and item['side_matches'] is True for item in result.values())),
            'authority':'OBSERVATION_ONLY'}
