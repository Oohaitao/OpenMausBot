"""Causal event replay of frozen policies and decisions; no exchange side effects."""
from decimal import ROUND_DOWN, localcontext
from services.evidence_hash import digest
from .position_kernel import (apply_fill, apply_funding, authorize_action, decimal, attribute, HoldingPolicy,
                              exceeds_portion_limit, validate_management_intent)
from .portfolio_risk import check_limits
from .simulation_costs import COST_BASIS, checked_leverage, fill_price, fee_amount, funding_amount

KINDS = {'DETERMINISTIC_REPLAY', 'AI_HISTORICAL_SIMULATION', 'FORWARD_SHADOW'}


def quantity_for_portion(equity, portion, leverage, upper):
    """Convert an intended margin fraction at the adverse price without rounding above it."""
    with localcontext(rounding=ROUND_DOWN):
        return decimal(equity) * decimal(portion) * decimal(leverage) / upper


def replay(*, bars, strategies, decisions, initial_equity, fee_rate, slippage, funding, evidence_kind,
           trader_risk_constraints, signal_provider=None, close_at_end=False, on_fill=None,
           equity_costs=None, window_seconds=None):
    """Fill frozen closed-bar decisions on the next minute, protect before AI.

    strategies maps immutable version IDs to definition/policy/hash. decisions
    are generated or loaded by an external as-of evidence adapter; this function
    never pretends it has reproduced an unrecorded historical model decision.
    """
    from services.strategy_backtester import verify_minutes, metrics
    from services.trading_risk_policy import RiskLimits, runtime_policy
    from investment.risk import Refused, verify_exit_prices
    limits = RiskLimits.model_validate(trader_risk_constraints)
    risk_policy = runtime_policy(limits, limits.max_leverage)
    portion_tolerance = limits.position_portion_tolerance
    if evidence_kind not in KINDS:
        raise ValueError('REPLAY_EVIDENCE_KIND_REQUIRED')
    verify_minutes(bars, allow_session_gaps=equity_costs is not None)
    if not bars:
        raise ValueError('REPLAY_MARKET_EVIDENCE_REQUIRED')
    fee_available, slippage_available, funding_available = fee_rate is not None, slippage is not None, bool(funding)
    funding = funding or {}
    cost_basis = COST_BASIS
    if equity_costs is not None:
        cost_basis = 'QUOTE_NOTIONAL'
        funding = {at: row['rate'] for at, row in equity_costs.settlements.items()}
        funding_available = bool(funding) or equity_costs.funding_status == 'OFFICIAL_SETTLEMENT_HISTORY'
    fee_rate, slippage = (0 if fee_rate is None else fee_rate), (0 if slippage is None else slippage)
    initial, fees, slip = decimal(initial_equity), decimal(fee_rate), decimal(slippage)
    if initial <= 0 or fees < 0 or slip < 0 or slip >= 1:
        raise ValueError('REPLAY_COSTS_INVALID')
    for key, strategy in strategies.items():
        if digest(strategy['definition']) != strategy['definition_hash']:
            raise ValueError('REPLAY_STRATEGY_HASH_MISMATCH')
        HoldingPolicy.model_validate(strategy['holding_policy'])
    ordered = sorted(decisions, key=lambda d: (d['available_at'], d['action_id']))
    if ordered and signal_provider is not None:
        raise ValueError('REPLAY_DECISIONS_AND_SIGNAL_PROVIDER_EXCLUSIVE')
    if len({d['action_id'] for d in ordered}) != len(ordered):
        raise ValueError('REPLAY_DUPLICATE_ACTION_ID')
    cursor, position, completed = 0, None, []
    curve, events, rejected = [], [], []
    funding_checks = []
    checked_settlements = set()
    ambiguous=0
    realized = decimal(0)

    def price_for(at, reference, direction, leverage, *, opening):
        if equity_costs is not None:
            return equity_costs.fill(at, reference, direction, slip, opening=opening)
        return fill_price(reference, direction, slip, leverage, opening=opening)

    def fee_for(quantity, price, leverage):
        return fee_amount(quantity, price, fees, 1 if equity_costs is not None else leverage)

    def equity_at(mark):
        balance = initial + realized
        if position:
            balance += ((decimal(mark) - decimal(position['avg_cost'])) * decimal(position['quantity'])
                        + decimal(position['realized_gross_pnl']) - decimal(position['fees'])
                        - decimal(position.get('funding_paid', 0)))
        return balance

    def execute(action, at, raw_price, quantity, *, source, event_id, leverage=None,
                exit_reason=None, signal_evidence=None):
        nonlocal position, realized
        direction = decimal(position['direction']) if position else decimal(1 if strategies[source]['definition']['direction']=='long' else -1)
        actual_leverage = checked_leverage(position['leverage'] if position else leverage)
        price = price_for(at, raw_price, direction, actual_leverage, opening=action in {'OPEN','ADD'})
        if price <= 0:
            raise ValueError('REPLAY_FILL_PRICE_INVALID')
        state = position or {'direction': int(direction), 'leverage': str(actual_leverage)}
        slip_cost = abs(price - decimal(raw_price)) * decimal(quantity)
        position = apply_fill(state, action=action, quantity=quantity, price=price,
            fee=fee_for(quantity, price, actual_leverage), at=at, fill_id=event_id, source_id=source,
            reference_price=raw_price)
        position['fills'][-1].update(leverage=str(actual_leverage), cost_basis=cost_basis,
            margin_basis=str(abs(decimal(quantity))*price/actual_leverage))
        if equity_costs is not None:
            position['fills'][-1]['contract_quantity'] = str(decimal(quantity) / decimal(equity_costs.contract_multiplier))
        if not decimal(position['quantity']):
            position['fills'][-1]['exit_reason'] = exit_reason or 'STRATEGY_REDUCTION'
        if signal_evidence is not None:
            position['fills'][-1]['signal_evidence'] = signal_evidence
        position['slippage_cost'] = str(decimal(position.get('slippage_cost', 0)) + slip_cost)
        if on_fill is not None:
            on_fill(at, action)
        if not decimal(position['quantity']):
            realized += decimal(position['realized_net_pnl'])
            completed.append(position)
            position = None

    for index,bar in enumerate(bars):
        if index%1000==0:
            from services.research_budget import check_budget
            check_budget()
        at = int(bar['timestamp'])
        # Funding uses exposure present at the actual settlement, before this
        # bar's new orders. Empty supplied history is not treated as proof of coverage.
        if at in funding:
            checked_settlements.add(at)
            amount = decimal(0)
            evidence_source = 'FROZEN_RATE_WITH_MINUTE_OPEN_MARGIN_PROXY'
            if position:
                if equity_costs is None:
                    amount = funding_amount(position['quantity'], bar['open'], funding[at], position['leverage'])
                else:
                    amount = equity_costs.funding(at, position['quantity'])
                    evidence_source = equity_costs.settlements[at]['source']
            funding_checks.append({'settlement_at': at, 'rate': funding[at], 'amount': str(amount),
                'position_opened_at': position['opened_at'] if position else None,
                'status': 'SETTLED' if position else 'NO_POSITION'})
            if position:
                position = apply_funding(position, amount=amount, at=at, receipt_id=f'funding:{at}',
                    evidence_source=evidence_source)
        if position:
            sign = position['direction']
            opening = decimal(bar['open'])
            old_stop, old_take = decimal(position['stop_loss']), decimal(position['take_profit'])
            stop_gap = (opening-old_stop)*sign <= 0
            take_gap = (old_take-opening)*sign <= 0
            expired = at >= position['opened_at']+position['holding_policy']['max_holding_seconds']
            if stop_gap or take_gap or expired:
                execute('CLOSE', at, opening, abs(decimal(position['quantity'])),
                    source=position['origin_strategy_version_id'], event_id=f'opening-protection:{at}',
                    exit_reason='STOP_LOSS_GAP' if stop_gap else 'TAKE_PROFIT_GAP' if take_gap else 'HOLDING_EXPIRED')
        while cursor < len(ordered) and ordered[cursor]['available_at'] <= at:
            decision = ordered[cursor]; cursor += 1
            try:
                source, action = decision['strategy_version_id'], decision['action']
                if source not in strategies:
                    raise ValueError('REPLAY_SELECTION_OUTSIDE_POOL')
                if at >= decision['deadline']:
                    raise ValueError('REPLAY_DECISION_EXPIRED')
                revision = position.get('revision',0) if position else 0
                if decision['position_revision'] != revision:
                    raise ValueError('REPLAY_POSITION_REVISION_CHANGED')
                policy = strategies[source]['holding_policy']
                authorize_action(position or {}, action, source, policy, at,
                    entry_ready=decision['entry_ready'])
                if action == 'HOLD':
                    events.append({'action':'HOLD','at':at,'action_id':decision['action_id']})
                    continue
                if action not in {'OPEN','ADD','REDUCE','CLOSE'}:
                    raise ValueError('REPLAY_UNSUPPORTED_ACTION')
                if action == 'CLOSE':
                    size = abs(decimal(position['quantity']))
                elif action == 'REDUCE':
                    size = decimal(decision['quantity'])
                if action=='REDUCE':
                    validate_management_intent(strategies[source]['definition'],action,
                        float(size/abs(decimal(position['quantity']))),entry_ready=False,
                        relative_tolerance=portion_tolerance)
                if action in {'OPEN','ADD'}:
                    if strategies[source]['definition']['direction']=='observe':
                        raise ValueError('REPLAY_OBSERVATION_ONLY')
                    if not fee_available:
                        raise ValueError('REPLAY_ENTRY_FEE_UNAVAILABLE')
                    sign = 1 if strategies[source]['definition']['direction']=='long' else -1
                    stop, take = decimal(decision['stop_loss']), decimal(decision['take_profit'])
                    leverage = checked_leverage(decision['leverage'])
                    if position and leverage != checked_leverage(position['leverage']):
                        raise ValueError('REPLAY_POSITION_LEVERAGE_CHANGED')
                    price = price_for(at, bar['open'], sign, leverage, opening=True)
                    if price <= 0:
                        raise ValueError('REPLAY_FILL_PRICE_INVALID')
                    if (price-stop)*sign <= 0 or (take-price)*sign <= 0:
                        raise ValueError('REPLAY_PROTECTION_INVALID')
                    reference = decimal((decision.get('signal_evidence') or {}).get('protection', {}).get('reference_price'))
                    delta = reference * decimal(limits.entry_deviation)
                    upper, lower = reference + delta, reference - delta
                    if reference <= 0 or not lower <= price <= upper:
                        raise ValueError('REPLAY_ENTRY_DEVIATION_LIMIT')
                    try:
                        worst = verify_exit_prices(sign, stop, take, upper, lower, limits)
                    except Refused as exc:
                        reason = {'STOP_DIRECTION_OR_DISTANCE_INVALID': 'REPLAY_STOP_MIN_DISTANCE',
                                  'TAKE_PROFIT_DIRECTION_OR_DISTANCE_INVALID': 'REPLAY_TAKE_PROFIT_MIN_DISTANCE'}
                        raise ValueError(reason.get(str(exc), str(exc))) from exc
                    if position and (stop-decimal(position['stop_loss']))*sign < 0:
                        raise ValueError('REPLAY_STOP_WIDENING')
                    old_size = abs(decimal(position['quantity'])) if position else decimal(0)
                    balance = equity_at(bar['open'])
                    if balance<=0:
                        raise ValueError('REPLAY_EQUITY_EXHAUSTED')
                    if signal_provider is not None and 'entry_portion' in decision:
                        size = quantity_for_portion(balance, decision['entry_portion'], leverage, upper)
                    else:
                        size = decimal(decision['quantity'])
                    if size <= 0:
                        raise ValueError('INVALID_FILL')
                    increment = size * upper / leverage
                    target = old_size + size
                    margin = target * upper / leverage
                    validate_management_intent(strategies[source]['definition'],action,
                        increment/balance,entry_ready=decision['entry_ready'],
                        relative_tolerance=portion_tolerance)
                    if (not 1 <= leverage <= min(policy['leverage_cap'], limits.max_leverage)
                            or exceeds_portion_limit(margin/balance, policy['max_position_portion'], portion_tolerance)
                            or increment > balance * limits.entry_margin_ratio
                            or margin > balance * decimal(limits.margin_total)):
                        raise ValueError('REPLAY_POSITION_RISK_EXCEEDED')
                    loss = (abs(worst-stop)*target + fee_for(target, worst, leverage)
                            + fee_for(target, stop, leverage))
                    if loss > margin * decimal(limits.stop_risk):
                        raise ValueError('REPLAY_STOP_RISK_LIMIT')
                    check_limits(risk_policy,equity=balance,margin_used=0,positions=[],reservations=[],
                        proposed={'symbol':strategies[source]['definition']['symbols'][0],
                            'quantity':target,'reference_price':upper,'stop_loss':stop,'margin':margin})
                execute(action, at, bar['open'], size, source=source, event_id=decision['action_id'],
                    leverage=decision.get('leverage'), signal_evidence=decision.get('signal_evidence'),
                    exit_reason='STRATEGY_CLOSE' if action == 'CLOSE' else None)
                if position and action in {'OPEN','ADD'}:
                    position = {**position, 'stop_loss':str(stop), 'take_profit':str(take), 'holding_policy':policy}
                events.append({'action':action,'at':at,'action_id':decision['action_id']})
            except ValueError as exc:
                rejected.append({'action_id':decision['action_id'],'reason':str(exc),'at':at})
        if position:
            sign = position['direction']
            stop, take = decimal(position['stop_loss']), decimal(position['take_profit'])
            stop_hit = decimal(bar['low']) <= stop if sign>0 else decimal(bar['high']) >= stop
            take_hit = decimal(bar['high']) >= take if sign>0 else decimal(bar['low']) <= take
            if stop_hit and take_hit:ambiguous+=1
            expiry = at+60 >= position['opened_at']+position['holding_policy']['max_holding_seconds']
            if stop_hit or take_hit or expiry:
                source = position['origin_strategy_version_id']
                raw = min(decimal(bar['open']),stop) if sign>0 else max(decimal(bar['open']),stop)
                if not stop_hit:
                    raw = take if take_hit else decimal(bar['close'])
                execute('CLOSE', at+60, raw, abs(decimal(position['quantity'])), source=source,
                    event_id=f'protection:{at}', exit_reason='STOP_LOSS' if stop_hit else 'TAKE_PROFIT' if take_hit else 'HOLDING_EXPIRED')
        value = equity_at(bar['close'])
        curve.append({'timestamp':at+60,'equity':float(value)})
        if signal_provider is not None:
            decision=signal_provider(at+60,position,float(value))
            if decision is not None:
                ordered.append(decision)
    if position and close_at_end:
        execute('CLOSE',int(bars[-1]['timestamp'])+60,bars[-1]['close'],abs(decimal(position['quantity'])),
            source=position['origin_strategy_version_id'],event_id='window-end', exit_reason='WINDOW_END')
        curve[-1]['equity']=float(initial+realized)
    running_balance = float(initial)
    trades = [{'net_pnl':float(p['realized_net_pnl']), 'gross_pnl':float(p['realized_gross_pnl']),
               'fees':float(p['fees']), 'funding':float(p.get('funding_paid',0)),
               'slippage_cost':float(p.get('slippage_cost', 0)),
               'entry_at':p['opened_at'], 'exit_at':p['last_action_at'],
               'exit_reason':p['fills'][-1]['exit_reason'],
               'balance_after': (running_balance := running_balance + float(p['realized_net_pnl'])),
               'fill_ledger':p.get('fills', [])} for p in completed]
    gross_pnl = sum(row['gross_pnl'] for row in trades)
    fee_total = sum(row['fees'] for row in trades)
    funding_total = sum(row['funding'] for row in trades)
    net_pnl = sum(row['net_pnl'] for row in trades)
    return {'evidence_kind':evidence_kind,'cost_basis':cost_basis,'position_portion_tolerance':portion_tolerance,
        'metrics':metrics(curve,trades,float(initial),window_seconds if window_seconds is not None else len(bars)*60),
        'curve':curve,'trades':trades,'actions':events,'rejected_actions':rejected,'pending_decisions':ordered[cursor:],
        'ambiguous_bars':ambiguous,
        'capital_ledger': {'cost_basis':cost_basis, 'initial_equity':float(initial), 'ending_equity':float(initial)+net_pnl,
            'gross_pnl':gross_pnl, 'fees':fee_total, 'slippage_cost':sum(row['slippage_cost'] for row in trades),
            'funding':funding_total, 'net_pnl':net_pnl,
            'cost_availability': {'fee_available':fee_available, 'slippage_available':slippage_available,
                'funding_available':funding_available, 'fee_applied':fee_available, 'slippage_applied':slippage_available,
                'funding_applied':any(check['status'] == 'SETTLED' for check in funding_checks)}},
        'funding_settlement_checks': funding_checks + [
            {'settlement_at': at, 'rate': funding[at], 'amount': None, 'position_opened_at': None,
             'status': 'NO_EXACT_MINUTE_MARK'} for at in sorted(set(funding) - checked_settlements)
            if int(bars[0]['timestamp']) <= at < int(bars[-1]['timestamp']) + 60],
        'funding_valuation': (equity_costs.evidence()['funding_valuation'] if equity_costs is not None
                              else 'FROZEN_SETTLEMENT_RATE_TIMES_POSITION_MARGIN_PROXY; NOT_EXCHANGE_INCOME_RECEIPT'),
        'positions':completed+([position] if position else []),
        'attribution':[attribute(p) for p in completed+([position] if position else [])],
        'freeze_hash':digest({'strategies':strategies,'decisions':ordered,'fee_rate':fee_rate if fee_available else None,
            'slippage':slippage if slippage_available else None,
            'funding':funding,'initial_equity':initial_equity,'cost_basis':cost_basis,
            **({'equity_costs': equity_costs.evidence(), 'half_spreads': equity_costs.half_spreads,
                'settlements': equity_costs.settlements, 'window_seconds': window_seconds} if equity_costs is not None else {}),
            'trader_risk_constraints':trader_risk_constraints,
            'position_portion_tolerance':portion_tolerance}),
        'limitations':['Minute OHLC cannot establish real liquidity or partial fills.',
            'AI historical simulation does not remove model future knowledge.',
            'Forward Shadow decisions still use simulated fills.'], 'orders_submitted':0}
