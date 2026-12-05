"""Account-scoped simulated capital and reservations; no exchange writer."""
from sqlalchemy import text

from .portfolio_risk import check_limits


def plans_for_account(connection,account_id):
    return [dict(row) for row in connection.execute(text("""
        SELECT id,account_id,symbol,state,execution_mode,revision,payload,origin_strategy_version_id
        FROM adaptive_trading_plans WHERE account_id=:account AND execution_mode='SHADOW'
    """),{'account':account_id}).mappings()]


def portfolio(plans,initial_capital):
    realized=sum(float(plan['payload'].get('realized_pnl',0)) for plan in plans)
    positions={}
    margin=0.
    for plan in plans:
        payload=plan['payload']
        position=payload.get('position')
        if position:
            if plan['symbol'] in positions:
                raise ValueError('SHADOW_DUPLICATE_POSITION')
            positions[plan['symbol']]=position
            margin+=abs(position['quantity'])*position['entry_price']/position['leverage']
        elif plan['state']=='ENTRY_PENDING':
            margin+=float(payload['margin_budget'])
    equity=max(0.,float(initial_capital)+realized)
    return {'total_assets':equity,'cash':max(0.,equity-margin),'frozen_cash':margin,'positions':positions}


def check_new_risk(plans,initial_capital,rules,*,symbol,quantity,price,stop,leverage,exclude_plan_id=None):
    assets=portfolio(plans,initial_capital)
    if not 1<=leverage<=rules.leverage_cap:
        raise ValueError('ACCOUNT_LEVERAGE_LIMIT')
    positions,reservations,margin=[],[],0.
    for plan in plans:
        payload=plan['payload']
        position=payload.get('position')
        if position:
            used=abs(position['quantity'])*position['entry_price']/position['leverage']
            positions.append({'symbol':plan['symbol'],'quantity':position['quantity'],
              'reference_price':price if plan['symbol']==symbol else position['entry_price'],
              'stop_loss':position['stop_loss'],'margin':used})
            margin+=used
        elif plan['state']=='ENTRY_PENDING' and plan['id']!=exclude_plan_id:
            intent=payload['intent']
            reserved=payload['margin_budget']
            reference=float(payload.get('reservation_price') or 0)
            if reference<=0:
                raise ValueError('SHADOW_RESERVATION_PRICE_UNCONFIRMED')
            reservations.append({'symbol':plan['symbol'],'quantity':reserved*intent['requested_risk']['leverage']/reference,
                'reference_price':reference,'stop_loss':intent['stop_loss']['price'],'margin':reserved})
    return check_limits(rules,equity=assets['total_assets'],margin_used=margin,
        positions=positions,reservations=reservations,
        proposed={'symbol':symbol,'quantity':quantity,'reference_price':price,'stop_loss':stop,'margin':abs(quantity)*price/leverage})


def equity_shadow_assets(plans, initial_capital, marks, *, as_of=None):
    """Project the existing plan/fill ledger in USD, without a second cash ledger.

    marks is keyed by registered instrument ID and contains a current USD unit
    price. Missing marks or unconfirmed funding keep net equity unavailable.
    """
    from .position_kernel import decimal
    realized=decimal(0)
    unrealized=decimal(0)
    used=decimal(0)
    reserved=decimal(0)
    positions=[]
    orders=[]
    fills=[]
    reservations=[]
    blockers=[]
    funding_pending=[]
    funding_cutoffs=[]
    for plan in plans:
        payload=plan['payload']
        instrument=payload.get('instrument_id')
        if payload.get('market_type')!='US_EQUITY' or not instrument:
            raise ValueError('EQUITY_PLAN_SCOPE_UNCONFIRMED')
        ledger=payload.get('fill_ledger')
        position=payload.get('position')
        mark=marks.get(instrument)
        state=plan['state']
        if ledger:
            if ledger.get('currency')!='USD':
                raise ValueError('EQUITY_LEDGER_CURRENCY_UNCONFIRMED')
            realized+=decimal(ledger['realized_net_pnl'])
            fills.extend({**f,'plan_id':plan['id'],'instrument_id':instrument,
                          'market_type':'US_EQUITY','execution_mode':'SHADOW','currency':'USD'}
                         for f in ledger['fills'])
            funding_complete=payload.get('funding_status')=='COMPLETE'
            if position and as_of is not None:
                # A paper ledger is valued at the current reconciled minute,
                # not a historical funding snapshot. A known missing event
                # or an unreconciled closed bar invalidates the budget.
                cutoff=as_of//60*60-1
                verified=payload.get('funding_verified_through')
                evidence=payload.get('funding_evidence_as_of')
                funding_complete=(payload.get('funding_status')=='COVERED_THROUGH'
                    and verified is not None and cutoff<=verified<=as_of
                    and evidence is not None and verified<=evidence<=as_of
                    and 0<=as_of-evidence<=120
                    and (payload.get('next_bar_at') or 0)>=cutoff+1
                    and not payload.get('funding_missing_observations'))
            if position and payload.get('instrument_type')=='PERPETUAL':
                funding_cutoffs.append(payload.get('funding_verified_through') if funding_complete else None)
            if payload.get('instrument_type')=='PERPETUAL' and not funding_complete:
                blockers.append('FUNDING_SETTLEMENT_UNCONFIRMED')
                funding_pending.append({'plan_id':plan['id'],'instrument_id':instrument,
                    'funding_status':payload.get('funding_status'),'verified_through':payload.get('funding_verified_through'),
                    'evidence_as_of':payload.get('funding_evidence_as_of'),'missing_observations':payload.get('funding_missing_observations',[])})
        elif position or state=='CLOSED':
            raise ValueError('EQUITY_FILL_LEDGER_UNAVAILABLE')
        if state=='ENTRY_PENDING':
            budget=decimal(payload['margin_budget'])
            fee=decimal(payload['fee_reserve_usd'])
            if budget<=0 or fee<0:
                raise ValueError('EQUITY_RESERVATION_INVALID')
            reserved+=budget+fee
            reservations.append({'plan_id':plan['id'],'instrument_id':instrument,
                'market_type':'US_EQUITY','underlying_id':payload['underlying_id'],
                'quantity':payload['reserved_quantity'],'reference_price':payload['reservation_price_usd'],
                'stop_loss':payload['stop_loss_usd'],'margin':str(budget),'fee_reserve_usd':str(fee)})
        pending=payload.get('pending_position_action')
        if pending and pending['action']=='ADD':
            reservation=pending['reservation']
            budget,fee=decimal(reservation['margin']),decimal(reservation['fee_reserve_usd'])
            if budget<=0 or fee<0:
                raise ValueError('EQUITY_RESERVATION_INVALID')
            reserved+=budget+fee
            reservations.append({'plan_id':plan['id'],'instrument_id':instrument,
                'market_type':'US_EQUITY','underlying_id':payload['underlying_id'],**reservation})
        if position:
            q=decimal(ledger['quantity'])
            entry=decimal(ledger['avg_cost'])
            leverage=decimal(position['leverage'])
            if not q or entry<=0 or leverage<1:
                raise ValueError('EQUITY_POSITION_LEDGER_INVALID')
            margin=abs(q)*entry/leverage
            used+=margin
            pnl=None if mark is None else q*(decimal(mark)-entry)
            if pnl is None:
                blockers.append('EQUITY_MARK_UNAVAILABLE')
            else:
                unrealized+=pnl
            positions.append({'plan_id':plan['id'],'instrument_id':instrument,'market_type':'US_EQUITY',
                'instrument_type':payload['instrument_type'],'underlying_id':payload['underlying_id'],
                'quantity':str(q),'entry_price_usd':str(entry),'mark_price_usd':None if mark is None else str(mark),
                'unrealized_pnl_usd':None if pnl is None else str(pnl),'margin_usd':str(margin),
                'gross_notional_usd':None if mark is None else str(abs(q)*decimal(mark)),
                'leverage':position['leverage'],'stop_loss':position['stop_loss'],'take_profit':position['take_profit']})
        orders.append({'id':plan['id'],'instrument_id':instrument,'market_type':'US_EQUITY',
            'instrument_type':payload.get('instrument_type'),'state':state,'execution_mode':'SHADOW',
            'strategy_version_id':plan['origin_strategy_version_id'],'revision':plan['revision'],
            'created_at':payload.get('created_at_epoch'),'orders_authorized':False,
            'next_bar_at':payload.get('next_bar_at'),'reconciliation_blocker':payload.get('reconciliation_blocker'),
            'funding_status':payload.get('funding_status'),'funding_missing_observations':payload.get('funding_missing_observations',[]),
            'pending_position_action':payload.get('pending_position_action'),
            'pending_protection':payload.get('pending_protection'),
            'funding_verified_through':payload.get('funding_verified_through'),
            'funding_evidence_as_of':payload.get('funding_evidence_as_of')})
    equity=decimal(initial_capital)+realized+unrealized
    # Unrealized gains are not spendable cash; unrealized losses reduce
    # available margin immediately, even before the position closes.
    cash=max(decimal(0),min(decimal(initial_capital)+realized,equity)-used-reserved)
    return {'currency':'USD','initial_capital':str(decimal(initial_capital)),
            'cash':str(cash) if not blockers else None,'frozen_cash':str(used+reserved),
            'position_margin_usd':str(used),'pending_reserved_usd':str(reserved),
            'realized_pnl_usd':str(realized) if not blockers else None,
            'unrealized_pnl_usd':str(unrealized) if 'EQUITY_MARK_UNAVAILABLE' not in blockers else None,
            'equity':str(equity) if not blockers else None,
            'observed_ledger_equity_usd':str(equity) if 'EQUITY_MARK_UNAVAILABLE' not in blockers else None,
            'observed_ledger_equity_complete':not blockers and (not funding_cutoffs or
                as_of is not None and all(c is not None and c>=as_of for c in funding_cutoffs)),
            'status':'partial' if blockers else 'available','blockers':sorted(set(blockers)),
            'funding_pending':funding_pending,
            'funding_accounting_as_of':min(funding_cutoffs) if funding_cutoffs and all(c is not None for c in funding_cutoffs) else None,
            'positions':positions,'reservations':reservations,'orders':orders,'fills':fills}


def verified_funding_snapshot(connection,plans,initial_capital,now):
    """A settled historical valuation, never the current order budget.

    Align all remaining holdings to a common covered second using the
    native mark observed by that second; use only actual receipt/FX evidence.
    If a subsequent fill or settlement already changed the ledger, do not
    rewind it by assumption.
    """
    from services.canonical_market.equity_market import EquityRepository,conversion_at
    from services.canonical_market.source import require_market_instrument
    from .position_kernel import decimal
    unavailable={'status':'unavailable','as_of':None,'equity_usd':None,'orders_authorized':False}
    open_perps=[p for p in plans if p['payload'].get('instrument_type')=='PERPETUAL'
                and p['payload'].get('position')]
    if not open_perps:
        return {**unavailable,'reason':'NO_OPEN_PERPETUAL'}
    cutoffs=[p['payload'].get('funding_verified_through') for p in open_perps]
    if any(c is None for c in cutoffs):
        return {**unavailable,'reason':'FUNDING_COVERAGE_UNAVAILABLE'}
    cutoff=min(cutoffs)
    if not 0<=now-cutoff<=120 or any(p['payload'].get('funding_status')!='COVERED_THROUGH' or
            not cutoff<=(p['payload'].get('funding_evidence_as_of') or 0)<=now for p in open_perps):
        return {**unavailable,'reason':'FUNDING_COVERAGE_STALE_OR_INCOMPLETE'}
    realized=decimal(0);unrealized=decimal(0);repo=EquityRepository()
    for plan in plans:
        p=plan['payload'];ledger=p.get('fill_ledger')
        if not ledger:
            continue
        if (ledger.get('currency')!='USD' or any(f['at']>cutoff for f in ledger['fills'])
                or any(r['at']>cutoff for r in ledger.get('funding_receipts',[]))
                or (p.get('instrument_type')=='PERPETUAL' and not p.get('position') and p.get('funding_status')!='COMPLETE')):
            return {**unavailable,'reason':'LEDGER_NOT_ALIGNED_WITH_CUTOFF'}
        realized+=decimal(ledger['realized_net_pnl'])
        if not p.get('position'):
            continue
        item=require_market_instrument('US_EQUITY',p['instrument_id'],connection=connection)
        if item['instrument_type']!='PERPETUAL':
            # No historical native spot ticker is stored in the common metrics
            # table; do not substitute a baseline from another venue.
            return {**unavailable,'reason':'NATIVE_MARK_AT_CUTOFF_UNAVAILABLE'}
        metric=repo.latest('market_asset_metrics',item['instrument_id'],cutoff)
        if (not metric or metric.get('mark_price') is None or metric.get('observed_at') is None
                or not 0<=cutoff-metric['observed_at']<=120 or decimal(metric['mark_price'])<=0):
            return {**unavailable,'reason':'NATIVE_MARK_AT_CUTOFF_UNAVAILABLE'}
        _,_,fx,fx_at=conversion_at(item,metric['observed_at'],cutoff)
        if fx is None or fx_at is None or not 0<=metric['observed_at']-fx_at<=120 or decimal(fx)<=0:
            return {**unavailable,'reason':'FX_AT_CUTOFF_UNAVAILABLE'}
        unrealized+=decimal(ledger['quantity'])*(decimal(metric['mark_price'])*decimal(fx)-decimal(ledger['avg_cost']))
    return {'status':'available','as_of':cutoff,'equity_usd':str(decimal(initial_capital)+realized+unrealized),
            'orders_authorized':False,'reason':None}


def read_equity_shadow_portfolio(owner, account_id):
    import time
    from database.connection import read_engine
    from services.account_scope import require_owned_account
    from services.trading_risk_policy import configured_limits
    now=int(time.time())
    with read_engine().connect() as connection:
        require_owned_account(account_id,owner,connection=connection,market_type='US_EQUITY')
        account=dict(connection.execute(text("""
            SELECT id,name,execution_mode,ledger_currency,initial_capital,max_leverage,is_active
            FROM accounts WHERE id=:id
        """),{'id':account_id}).mappings().one())
        if account['execution_mode']!='SHADOW' or account['ledger_currency']!='USD':
            raise ValueError('EQUITY_SHADOW_ACCOUNT_REQUIRED')
        plans=plans_for_account(connection,account_id)
        import json
        raw=connection.execute(text('SELECT value FROM system_configs WHERE key=:key'),
                               {'key':f'equity.shadow.{account_id}'}).scalar_one_or_none()
        settings=json.loads(raw) if raw else None
        limits=configured_limits(connection,account_id,settings['venue'],account['max_leverage']).model_dump() if settings else None
        marks=equity_marks(connection,plans,now)
        assets=equity_shadow_assets(plans,account['initial_capital'],marks,as_of=now)
        snapshot=verified_funding_snapshot(connection,plans,account['initial_capital'],now)
    return {'market_type':'US_EQUITY','account':{**account,'initial_capital':str(account['initial_capital'])},
            'as_of':now,'execution_mode':'SHADOW','orders_authorized':False,
            'physical_equity_usd':None,'settings':settings,'limits':limits,'verified_funding_snapshot':snapshot,**assets}


def equity_marks(connection,plans,now,*,fx_evidence=None):
    from services.canonical_market.equity_market import conversion_at
    from services.canonical_market.source import require_market_instrument
    from services.canonical_market.realtime_cache import instrument_cache_key,read_cache
    from .position_kernel import decimal
    marks={}
    for plan in plans:
        if not plan['payload'].get('position'):
            continue
        identifier=plan['payload']['instrument_id']
        if identifier in marks:
            continue
        item=require_market_instrument('US_EQUITY',identifier,connection=connection)
        quote=read_cache(instrument_cache_key('US_EQUITY',identifier,'ticker'))
        perpetual=item['instrument_type']=='PERPETUAL'
        if perpetual and item.get('contract_multiplier')!=1:
            continue
        price=quote.get('mark_price') if perpetual else quote.get('price')
        at=(quote.get('metrics_observed_at') or quote.get('observed_at')) if perpetual else quote.get('observed_at')
        received=quote.get('received_at')
        if at is None or received is None or not 0<=now-at<=120 or not 0<=now-received<=120 or price is None:
            continue
        _,_,fx,fx_at=conversion_at(item,now,now)
        if fx is not None and fx_at is not None and 0<=now-fx_at<=120 and decimal(price)>0 and decimal(fx)>0:
            marks[identifier]=str(decimal(price)*decimal(fx))
            if fx_evidence is not None:
                fx_evidence[identifier]={'quote_to_usd':str(decimal(fx)),'fx_observed_at':fx_at}
    return marks

def equity_review_evidence(plan):
    """Reproduce account-private simulated cash-flow attribution, not strategy alpha."""
    from services.evidence_hash import digest
    from .position_kernel import attribute, decimal
    p=plan['payload']
    if p.get('market_type')!='US_EQUITY' or plan['execution_mode']!='SHADOW':
        raise ValueError('EQUITY_REVIEW_SCOPE_MISMATCH')
    ledger=p.get('fill_ledger')
    complete=bool(plan['state']=='CLOSED' and ledger and not decimal(ledger['quantity'])
                  and p.get('funding_status') in ('COMPLETE','NOT_APPLICABLE'))
    attribution=attribute(ledger) if ledger else None
    reconciled=bool(complete and attribution and attribution['status']=='RECONCILED'
                    and decimal(attribution['unallocated_funding_paid'])==0)
    facts={'plan_id':plan['id'],'strategy_version_id':plan['origin_strategy_version_id'],
           'revision':plan['revision'],'instrument_id':p['instrument_id'],'origin':p.get('origin'),
           'state':plan['state'],'opened_at':ledger.get('opened_at') if ledger else None,
           'closed_at':p.get('closed_at'),'exit_reason':p.get('exit_reason'),
           'review_id':p.get('review_id'),'evaluation_id':p.get('evaluation_id'),
           'definition_hash':p.get('definition_hash'),'funding_status':p.get('funding_status'),
           'fills':ledger.get('fills',[]) if ledger else [],
           'funding_receipts':ledger.get('funding_receipts',[]) if ledger else [],
           'decision_evidence':p.get('decision_evidence'),
           'attribution':attribution,'net_pnl_usd':ledger['realized_net_pnl'] if reconciled else None}
    return {'market_type':'US_EQUITY','execution_mode':'SHADOW','status':'available' if reconciled else 'partial',
            'interpretation':'SIMULATED_CASH_FLOW_NOT_CAUSAL_ALPHA','evidence_hash':digest(facts),
            'performance_eligible':False,'memory_write_authorized':False,'orders_authorized':False,**facts}


def read_equity_review(owner,account_id,plan_id):
    from database.connection import read_engine
    from services.account_scope import require_owned_account
    with read_engine().connect() as connection:
        require_owned_account(account_id,owner,connection=connection,market_type='US_EQUITY')
        plan=connection.execute(text("""
            SELECT * FROM adaptive_trading_plans WHERE id=:id AND account_id=:account
              AND market_type='US_EQUITY' AND execution_mode='SHADOW'
        """),{'id':str(plan_id),'account':account_id}).mappings().one_or_none()
        if plan is None:
            raise ValueError('EQUITY_REVIEW_PLAN_UNAVAILABLE')
        report=equity_review_evidence(plan)
        events=[dict(r) for r in connection.execute(text("""
            SELECT event_type,occurred_at,available_at,payload
            FROM adaptive_engine_events WHERE owner_id=:owner AND account_id=:account
              AND target_type='plan' AND target_id=:id
              AND payload->>'market_type'='US_EQUITY'
            ORDER BY occurred_at,id
        """),{'owner':owner,'account':account_id,'id':str(plan_id)}).mappings()]
    return {**report,'account_id':account_id,'events':events}
