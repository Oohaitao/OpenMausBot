"""Causal minute replay. Signals use closed bars; fills occur on the next bar."""
import math
from bisect import bisect_right
from .strategy_schema import StrategyDSL, TIMEFRAMES, digest, satisfied
from .research_budget import check_budget

EVALUATOR_VERSION = 'adaptive_minute_v13_strict_margin'
VALIDATION_COST_POLICY = {'policy': 'REQUIRE_ENTRY_FEE_V2',
    'fee_rate_source': 'FROZEN_ACCOUNT_RESEARCH_CONFIGURATION',
    'slippage_source': 'FROZEN_ACCOUNT_RESEARCH_CONFIGURATION',
    'funding_source': 'FROZEN_ACCOUNT_RESEARCH_CONFIGURATION',
    'missing_cost_behavior': 'REJECT_NEW_EXPOSURE_WITHOUT_FEE_REPORT_OTHER_MISSING_COMPONENTS',
    'cost_basis': 'POSITION_MARGIN', 'scope': ['configured_window_replay', 'ablation']}


def metrics(curve, trades, initial, seconds):
    equity = [p['equity'] for p in curve]
    final = equity[-1] if equity else initial
    peak, drawdown = initial, 0.
    for value in equity:
        peak = max(peak, value)
        drawdown = min(drawdown, value / peak - 1)
    pnl = [t['net_pnl'] for t in trades]
    profit, loss = sum(x for x in pnl if x > 0), -sum(x for x in pnl if x < 0)
    daily = {}
    for point in curve:
        daily[point['timestamp'] // 86400] = point['equity']
    days = list(daily.values())
    returns = [b / a - 1 for a, b in zip(days, days[1:]) if a > 0]
    mean = sum(returns) / len(returns) if returns else 0
    sd = math.sqrt(sum((r - mean) ** 2 for r in returns) / (len(returns) - 1)) if len(returns) > 1 else 0
    exponent = math.log(final / initial) * (365.25 * 86400 / seconds) if seconds >= 86400 and final > 0 else None
    cagr = math.expm1(exponent) if exponent is not None and -700 < exponent < 700 else None
    return {'net_return': final / initial - 1, 'net_pnl': final - initial,
            'max_drawdown': drawdown, 'trade_count': len(trades),
            'win_rate': sum(x > 0 for x in pnl) / len(pnl) if pnl else None,
            'profit_factor': profit / loss if loss else None,
            'sharpe': mean / sd * math.sqrt(365.25) if sd else None,
            'cagr': cagr, 'calmar': cagr / abs(drawdown) if cagr is not None and drawdown else None,
            'annualized_from_less_than_one_year': seconds < 365 * 86400,
            'fees': sum(t['fees'] for t in trades), 'funding': sum(t.get('funding', 0) for t in trades)}


def verify_minutes(bars, *, allow_session_gaps=False):
    check_budget()
    # Replay slices can be shorter than the research window. Validate actual
    # continuity/OHLC here; indicator warm-up and trade evidence are checked by
    # their own consumers, rather than imposing a second hidden two-hour floor.
    if not bars:
        raise ValueError('INSUFFICIENT_HISTORY')
    for i, b in enumerate(bars):
        t = int(b['timestamp'])
        minimum = int(bars[i - 1]['timestamp']) + 60 if i else t
        if t % 60 or t < minimum or (not allow_session_gaps and t != minimum):
            raise ValueError('INCOMPLETE_MINUTE_HISTORY')
        if not all(math.isfinite(float(b[k])) and float(b[k]) > 0 for k in ['open', 'high', 'low', 'close']):
            raise ValueError('INVALID_OHLC')
        if float(b['low']) > min(float(b['open']), float(b['close'])) or float(b['high']) < max(float(b['open']), float(b['close'])):
            raise ValueError('INVALID_OHLC')


def aggregate(bars, period, *, allow_missing_volume=False):
    from .research_period_data import period_rows
    frozen = period_rows(bars, period)
    if frozen is not None:
        return frozen
    width = TIMEFRAMES[period]
    groups = {}
    for bar in bars:
        key = int(bar['timestamp']) // width * width
        groups.setdefault(key, []).append(bar)
    candles = []
    for at, rows in sorted(groups.items()):
        if len(rows) != width // 60:
            continue
        volumes = [bar.get('volume', 0) for bar in rows]
        volume = None if allow_missing_volume and any(value is None for value in volumes) else sum(map(float, volumes))
        candles.append(dict(timestamp=at, open=rows[0]['open'], high=max(bar['high'] for bar in rows),
                            low=min(bar['low'] for bar in rows), close=rows[-1]['close'],
                            volume=volume, complete=True, closed=True))
    return candles


class FactorSeries(list):
    """Causal values and the exact provenance rows in the same index order."""
    def __init__(self, samples):
        super().__init__((ready_at, value) for ready_at, value, _ in samples)
        self.provenance = [proof for _, _, proof in samples]


def replay(dsl, bars, features, *, fee_rate=None, slippage=None, initial=None,
           start=None, end=None, funding=None, strategy_selector=None, risk_policy=None,
           trade_cooldown_minutes=0):
    """Bounded market-entry/stop/take-profit DSL. No fabricated limit fills."""
    if initial is None:
        raise ValueError('TRAINING_INITIAL_EQUITY_REQUIRED')
    dsl = StrategyDSL.model_validate(dsl) if isinstance(dsl, dict) else dsl
    raw_fee_rate, raw_slippage = fee_rate, slippage
    fee_available, slippage_available, funding_available = fee_rate is not None, slippage is not None, bool(funding)
    fee_rate = 0. if fee_rate is None else float(fee_rate)
    slippage = 0. if slippage is None else float(slippage)
    risk_policy = risk_policy or {}
    if dsl.holding_policy is not None:
        if strategy_selector is not None:
            raise ValueError('VERSIONED_POLICY_REQUIRES_PORTFOLIO_REPLAY')
        from .policy_replay import replay as policy_replay
        return policy_replay(dsl,bars,features,fee_rate=raw_fee_rate,slippage=raw_slippage,initial=initial,
            start=start or int(bars[0]['timestamp']),end=end or int(bars[-1]['timestamp'])+60,
            funding=funding, risk_policy=risk_policy,
            trade_cooldown_minutes=trade_cooldown_minutes)
    from services.trading_plans.position_kernel import apply_fill, decimal
    from services.trading_risk_policy import RiskLimits
    from investment.risk import verify_exit_prices
    limits = RiskLimits.model_validate(risk_policy)
    from services.trading_plans.simulation_costs import fill_price, fee_amount, funding_amount
    verify_minutes(bars)
    start = start or int(bars[0]['timestamp'])
    end = end or int(bars[-1]['timestamp']) + 60
    timestamps = {key: [x[0] for x in values] for key, values in features.items()}
    balance, position, pending = float(initial), None, False
    curve, trades, ambiguous = [], [], 0
    last_signal_bucket = None
    last_trade_at = None
    cooldown_skips = 0
    sign = 1 if dsl.direction == 'long' else -1
    funding = funding or {}
    funding_checks = []
    atr_cache = {}
    def atr_series(period):
        if period not in atr_cache:
            candles = aggregate(bars, period)
            points, tr = [], []
            for i, candle in enumerate(candles):
                prior = float(candles[i-1]['close']) if i else float(candle['open'])
                tr.append(max(float(candle['high']) - float(candle['low']), abs(float(candle['high']) - prior), abs(float(candle['low']) - prior)))
                if i >= 13:
                    points.append((int(candle['timestamp']) + TIMEFRAMES[period], sum(tr[-14:]) / 14))
            atr_cache[period] = (points, [p[0] for p in points])
        return atr_cache[period]

    def close(at, price, reason):
        nonlocal position, balance, last_trade_at
        raw_price = price
        price = float(fill_price(price, sign, slippage, position['leverage'], opening=False))
        gross = (price - position['price']) * position['size'] * sign
        fees = float(fee_amount(position['size'], price, fee_rate, position['leverage'])) + position['entry_fee']
        net = gross - fees - position['funding']
        ledger = apply_fill({**position['ledger'], 'funding_paid': str(position['funding'])},
            action='CLOSE', quantity=position['size'], price=price,
            fee=fee_amount(position['size'], price, fee_rate, position['leverage']), at=at, fill_id=f'close:{at}',
            source_id=position['source_id'])
        balance += net
        slippage_cost = abs(position['price'] - position.get('entry_reference_price', position['price'])) * position['size'] + abs(price - raw_price) * position['size']
        trades.append(dict(entry_at=position['at'], exit_at=at, entry_price=position['price'],
            exit_price=price, size=position['size'], side=dsl.direction, gross_pnl=gross,
            net_pnl=net, fees=fees, funding=position['funding'], slippage_cost=slippage_cost,
            balance_after=balance, reason=reason, fill_ledger=ledger))
        position = None
        last_trade_at = at

    active_bars = [b for b in bars if start <= int(b['timestamp']) < end]
    for index, bar in enumerate(active_bars):
        if index % 1000 == 0:
            check_budget()
        at = int(bar['timestamp'])
        if at in funding:
            amount = float(funding_amount(position['size']*sign, bar['open'], funding[at], position['leverage'])) if position else 0.
            if position:
                position['funding'] += amount
            funding_checks.append({'settlement_at': at, 'amount': amount, 'rate': funding[at],
                                   'status': 'SETTLED' if position else 'NO_POSITION'})
        atr_points, atr_times = atr_series(dsl.execution_timeframe)
        if pending and not position:
            atr_idx = bisect_right(atr_times, at) - 1
            if atr_idx < 0 or atr_points[atr_idx][1] <= 0:
                pending = False
                curve.append({'timestamp': at + 60, 'equity': balance})
                continue
            atr = atr_points[atr_idx][1]
            stop_distance = atr * dsl.risk.stop_loss_atr
            portion = limits.margin_per_entry
            leverage = limits.max_leverage
            price = float(fill_price(bar['open'], sign, slippage, leverage, opening=True))
            size = balance * portion * leverage / price
            position = dict(price=price, entry_reference_price=float(bar['open']), size=size, at=at, stop=price - sign * stop_distance,
                take=price + sign * atr * dsl.risk.take_profit_atr, funding=0., leverage=leverage,
                entry_fee=float(fee_amount(size, price, fee_rate, leverage)))
            ref, stop, take = map(decimal, (price, position['stop'], position['take']))
            verify_exit_prices(sign, stop, take, ref, leverage=leverage, entry_limits=limits)
            if abs(ref-stop)*leverage + (ref+stop)*decimal(fee_rate) > ref*limits.stop_risk_cap:
                raise ValueError('REPLAY_STOP_RISK_LIMIT')
            position['source_id'] = digest(dsl.model_dump())
            position['ledger'] = apply_fill({'direction': sign, 'leverage':str(leverage)}, action='OPEN', quantity=size, price=price,
                fee=fee_amount(size, price, fee_rate, leverage), at=at, fill_id=f'open:{at}', source_id=position['source_id'])
            pending = False
            last_trade_at = at
        if position:
            stop_hit = float(bar['low']) <= position['stop'] if sign == 1 else float(bar['high']) >= position['stop']
            take_hit = float(bar['high']) >= position['take'] if sign == 1 else float(bar['low']) <= position['take']
            if stop_hit and take_hit:
                ambiguous += 1
            if stop_hit:
                stop_price = min(float(bar['open']), position['stop']) if sign == 1 else max(float(bar['open']), position['stop'])
                close(at, stop_price, 'AMBIGUOUS_STOP_FIRST' if take_hit else 'STOP')
            elif take_hit:
                close(at, position['take'], 'TAKE_PROFIT')
            elif at - position['at'] >= dsl.risk.max_holding_bars * TIMEFRAMES[dsl.execution_timeframe]:
                close(at, float(bar['close']), 'TIME_EXIT')
        signal_at = at + 60
        selector_ready = True
        if strategy_selector and not position and not pending:
            choice = strategy_selector(signal_at)
            selector_ready = choice is not None
            if choice is not None:
                dsl = choice
                sign = 1 if dsl.direction == 'long' else -1
        width = TIMEFRAMES[dsl.signal_timeframe or dsl.execution_timeframe]
        cooldown_ready = last_trade_at is None or signal_at >= last_trade_at + max(0, int(trade_cooldown_minutes)) * 60
        if selector_ready and signal_at % width == 0 and signal_at != last_signal_bucket and not position and dsl.direction != 'observe' and cooldown_ready:
            last_signal_bucket = signal_at
            hits = []
            facts = []
            for rule in dsl.factor_requirements:
                key = (rule.name, rule.period)
                idx = bisect_right(timestamps.get(key, []), signal_at) - 1
                value = features[key][idx][1] if idx >= 0 else None
                if idx >= 0 and features[key][idx][0] < signal_at // TIMEFRAMES[rule.period] * TIMEFRAMES[rule.period]:
                    value = None
                hits.append(satisfied(rule, value) or not rule.required)
                facts.append({'name': rule.name, 'period': rule.period, 'value': value})
            from .research_regime import classify_regime
            pending = all(hits) and classify_regime(facts) in dsl.regime_allow and balance > 0
        elif selector_ready and signal_at % width == 0 and signal_at != last_signal_bucket and not position and dsl.direction != 'observe' and not cooldown_ready:
            cooldown_skips += 1
        unrealized = ((float(bar['close']) - position['price']) * position['size'] * sign
            - position['entry_fee'] - position['funding']) if position else 0.
        curve.append({'timestamp': at + 60, 'equity': balance + unrealized})
    if position and active_bars:
        close(int(active_bars[-1]['timestamp']) + 60, float(active_bars[-1]['close']), 'WINDOW_END')
        curve[-1]['equity'] = balance
    result = metrics(curve, trades, initial, end - start)
    from .research_math import daily_evidence
    return dict(math_evidence=daily_evidence(curve, initial, start, end), funding_settlement_checks=funding_checks,
        cost_basis='POSITION_MARGIN', metrics=result, curve=curve[::max(1, len(curve)//600)], trades=trades,
        capital_ledger={'cost_basis':'POSITION_MARGIN', 'initial_equity':float(initial), 'ending_equity':float(balance),
            'gross_pnl':sum(t['gross_pnl'] for t in trades), 'fees':sum(t['fees'] for t in trades),
            'slippage_cost':sum(t.get('slippage_cost',0) for t in trades), 'funding':sum(t.get('funding',0) for t in trades),
            'net_pnl':sum(t['net_pnl'] for t in trades),
            'cost_availability':{'fee_available':fee_available, 'slippage_available':slippage_available,
                'funding_available':funding_available, 'fee_applied':fee_available, 'slippage_applied':slippage_available,
                'funding_applied':any(c['status'] == 'SETTLED' for c in funding_checks)}},
        ambiguous_bars=ambiguous, cooldown_skips=cooldown_skips, execution_assumptions={
            'signal': 'closed_bar', 'fill': 'next_minute_open', 'intrabar_conflict': 'pessimistic_stop_first',
            'supported_entry': 'market_only', 'liquidity_capacity': 'NOT_MODELED',
            'protection_distance': 'ATR14_CLOSED_EXECUTION_BARS'})


def validation_window_error(bars, begin, finish):
    """Require real closed replay data, without a fixed minimum duration."""
    if finish <= begin:
        return 'REPLAY_WINDOW_EMPTY'
    if not any(begin <= int(bar['timestamp']) and int(bar['timestamp']) + 60 <= finish for bar in bars):
        return 'VALIDATION_WINDOW_NO_CLOSED_MINUTES'
    return None
