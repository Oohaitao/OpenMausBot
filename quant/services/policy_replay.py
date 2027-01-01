"""Versioned rule-policy replay through the production signed-position kernel."""
from bisect import bisect_right
from collections import Counter
from .strategy_schema import TIMEFRAMES,digest,satisfied


def replay(dsl,bars,features,*,fee_rate,slippage,initial,start,end,funding,risk_policy=None,
           trade_cooldown_minutes=0,equity_costs=None,size_at_fill=True,point_in_time_signals=False):
    from .strategy_backtester import aggregate
    from .research_regime import classify_regime
    from services.trading_plans.portfolio_replay import replay as portfolio_replay, quantity_for_portion
    from services.trading_plans.position_kernel import decimal
    from .strategy_backtester import verify_minutes
    verify_minutes(bars, allow_session_gaps=equity_costs is not None)
    policy=dsl.holding_policy.model_dump();rules=dsl.management_rules
    if not risk_policy:
        # Versioned holding policies are evaluated only against the frozen
        # AI-trader risk snapshot.  Falling back to DSL/account defaults would
        # create a second, un-audited risk authority.
        raise ValueError('TRADER_RISK_CONSTRAINTS_REQUIRED')
    from services.trading_risk_policy import RiskLimits
    limits = RiskLimits.model_validate(risk_policy)
    if policy['leverage_cap'] > limits.max_leverage or policy['max_position_portion'] > limits.margin_total:
        raise ValueError('HOLDING_POLICY_EXCEEDS_TRADER_RISK')
    identity=digest(dsl.model_dump())
    width=TIMEFRAMES[dsl.signal_timeframe or dsl.execution_timeframe]
    stamps={key:[r[0] for r in rows] for key,rows in features.items()}
    candles=aggregate(bars,dsl.execution_timeframe,allow_missing_volume=equity_costs is not None)
    atr_points=[];ranges=[]
    candle_ready_at = {}
    execution_width = TIMEFRAMES[dsl.execution_timeframe]
    if equity_costs is not None:
        for bar in bars:
            bucket = int(bar['timestamp']) // execution_width * execution_width
            ready_at = max(bucket + execution_width, (max(bar['observed_at_ms'], bar['received_at_ms']) + 999) // 1000)
            candle_ready_at[bucket] = max(ready_at, candle_ready_at.get(bucket, 0))
    for i,row in enumerate(candles):
        previous=candles[i-1]['close'] if i else row['open']
        ranges.append(max(row['high']-row['low'],abs(row['high']-previous),abs(row['low']-previous)))
        if i >= 13:
            closed_at = row['timestamp'] + execution_width
            ready_at = max((candle_ready_at[candle['timestamp']] for candle in candles[max(0, i-14):i+1]),
                           default=closed_at) if equity_costs is not None else closed_at
            atr_points.append((closed_at, sum(ranges[-14:])/14, ready_at))
    atr_times=[r[0] for r in atr_points]
    prices={int(b['timestamp'])+60:float(b['close']) for b in bars}

    last_trade_at = None
    cooldown_skips = 0
    signal_diagnostics = Counter()
    cooldown_seconds = max(0, int(trade_cooldown_minutes)) * 60

    def filled(at, action):
        nonlocal last_trade_at
        last_trade_at = at

    def signal(at,position,equity):
        nonlocal last_trade_at, cooldown_skips
        if at%width or at>=end:return None
        signal_diagnostics['decision_opportunities'] += 1
        facts=[];hits=[]
        for rule in dsl.factor_requirements:
            key=(rule.name,rule.period);index=bisect_right(stamps.get(key,[]),at)-1
            value=None
            proof = None
            if index>=0:
                provenance = getattr(features[key], 'provenance', None)
                if provenance is not None:
                    proof = provenance[index]
                if point_in_time_signals:
                    fresh = proof and 0 <= at - (proof['timestamp'] + TIMEFRAMES[rule.period]) <= 120
                else:
                    fresh = features[key][index][0]>=at//TIMEFRAMES[rule.period]*TIMEFRAMES[rule.period]
                if fresh:
                    value=features[key][index][1]
                else:
                    proof=None
            hits.append(not rule.required or satisfied(rule,value))
            facts.append({'name': rule.name, 'period': rule.period, 'value': value,
                          'satisfied': hits[-1], 'snapshot': proof})
        regime = classify_regime(facts)
        if not all(hits):
            signal_diagnostics['required_rule_not_met'] += 1
            if any(rule.required and fact['value'] is None for rule, fact in zip(dsl.factor_requirements, facts)):
                signal_diagnostics['required_factor_unavailable'] += 1
        if regime not in dsl.regime_allow:
            signal_diagnostics['regime_not_allowed'] += 1
        ready=all(hits) and regime in dsl.regime_allow and dsl.direction!='observe'
        if ready:
            signal_diagnostics['signal_ready'] += 1
        if not position:
            if not ready:return None
            if last_trade_at is not None and at < last_trade_at + cooldown_seconds:
                cooldown_skips += 1
                return None
            action='OPEN';portion=rules.initial_position_portion
        elif ready and rules.add_on_new_signal:
            if position.get('additions',0)>=policy['max_additions']:return None
            if at-position['last_action_at']<policy['min_action_interval_seconds']:return None
            if last_trade_at is not None and at < last_trade_at + cooldown_seconds:
                cooldown_skips += 1
                return None
            action='ADD';portion=rules.addition_portion
        elif not ready and rules.reduce_on_signal_loss and policy['allow_reduce']:
            if point_in_time_signals and any(rule.required and fact['value'] is None
                                             for rule, fact in zip(dsl.factor_requirements, facts)):
                return None
            action='REDUCE';portion=rules.reduction_fraction
        else:return None
        price=prices[at];sign=1 if dsl.direction=='long' else -1
        index=bisect_right(atr_times,at)-1
        if point_in_time_signals:
            while index >= 0 and atr_points[index][2] > at and at - atr_times[index] <= 120:
                index -= 1
            if index >= 0 and at - atr_times[index] <= 120:
                price = prices[atr_times[index]]
            else:
                index = -1
        if index<0 or atr_points[index][1]<=0 or atr_points[index][2]>at:
            signal_diagnostics['risk_atr_unavailable'] += 1
            return None
        atr=atr_points[index][1]
        stop=price-sign*atr*dsl.risk.stop_loss_atr
        take=price+sign*atr*dsl.risk.take_profit_atr
        if position:
            stop=max(stop,float(position['stop_loss'])) if sign>0 else min(stop,float(position['stop_loss']))
        if action == 'REDUCE':
            size = abs(float(position['quantity'])) * portion
        elif size_at_fill:
            size = None
        else:
            upper = decimal(price) * (1 + decimal(limits.entry_deviation))
            if upper <= 0:
                return None
            size = str(quantity_for_portion(equity, portion, policy['leverage_cap'], upper))
        return {'strategy_version_id':identity,'action':action,
             **({'entry_portion': portion} if size is None else {'quantity': size}),
             'stop_loss':stop,'take_profit':take,
            'leverage':policy['leverage_cap'],'entry_ready':ready,'position_revision':position['revision'] if position else 0,
            'signal_evidence': {'decision_at': at, 'signal_timeframe': dsl.signal_timeframe or dsl.execution_timeframe,
                'factors': facts, 'protection': {'reference_price': price, 'atr': atr, 'atr_closed_at': atr_times[index],
                    'atr_period': dsl.execution_timeframe, 'atr_method': 'SMA14_TRUE_RANGE',
                    'stop_loss_atr': dsl.risk.stop_loss_atr, 'take_profit_atr': dsl.risk.take_profit_atr,
                    'requested_stop_loss': stop, 'requested_take_profit': take}},
            'available_at':at,'deadline':at+60,'action_id':f'{identity}:{at}:{action}'}

    active=[b for b in bars if start<=int(b['timestamp'])<end]
    report=portfolio_replay(bars=active,strategies={identity:{'definition':dsl.model_dump(),
        'definition_hash':identity,'holding_policy':policy}},decisions=[],initial_equity=initial,
        fee_rate=fee_rate,slippage=slippage,funding=funding,evidence_kind='DETERMINISTIC_REPLAY',
        signal_provider=signal,close_at_end=True,on_fill=filled,
        trader_risk_constraints=limits.model_dump(),
        equity_costs=equity_costs, window_seconds=end-start if equity_costs is not None else None)
    ledger_by_exit={int(row.get('exit_at')):row for row in report.get('trades', [])}
    trades=[{'entry_at':p['opened_at'],'exit_at':p['last_action_at'],
        'exit_reason':p['fills'][-1].get('exit_reason'),
        'entry_price':sum(float(f['quantity'])*float(f['price']) for f in p['fills'] if f['action'] in {'OPEN','ADD'})
            /sum(float(f['quantity']) for f in p['fills'] if f['action'] in {'OPEN','ADD'}),
        'exit_price':float(p['fills'][-1]['price']),
        'size':sum(float(f['quantity']) for f in p['fills'] if f['action'] in {'OPEN','ADD'}),
        'return_denominator':'TOTAL_OPEN_AND_ADD_FILL_NOTIONAL',
        'side':dsl.direction,'gross_pnl':float(p['realized_gross_pnl']),
        'net_pnl':float(p['realized_net_pnl']),'fees':float(p['fees']),
        'funding':float(p.get('funding_paid',0)),'slippage_cost':float(p.get('slippage_cost',0)),
        'balance_after':ledger_by_exit.get(int(p['last_action_at']),{}).get('balance_after'),
        'fill_ledger':p} for p in report['positions'] if p['state']=='CLOSED']
    from .research_math import daily_evidence
    evidence = daily_evidence(report['curve'], initial, start, end, sessions=equity_costs is not None)
    return {**report,'math_evidence':evidence,'trades':trades, 'cooldown_skips': cooldown_skips,
        'signal_diagnostics': dict(signal_diagnostics),
        'execution_assumptions':{'signal':'closed_versioned_signal_bar','fill':'next_minute_open',
            'intrabar_conflict':'pessimistic_stop_first','policy':'FROZEN_DETERMINISTIC_RULES',
            'settlement_order':'PREVIOUS_MINUTE_CLOSE_THEN_FUNDING_ON_OPEN_EXPOSURE_THEN_NEW_MINUTE_ORDERS',
            'ai_behavior':'NOT_HISTORICAL_MODEL_BEHAVIOR'}}
