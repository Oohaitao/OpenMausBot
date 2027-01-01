"""Deterministic OpenMausBot Quant trade-intent checks without an exchange writer."""
import json
import math
from decimal import Decimal, InvalidOperation

from pydantic import BaseModel, Field


class RiskResult(BaseModel):
    approved: bool
    reason: str
    decision: dict = Field(default_factory=dict)


def take_profit_check(entry, target, is_long, minimum, *, quantity=None, position=None):
    """Directional price return, independently for a new tranche and blended cost.
    Decimal comparisons include the exact boundary without a permissive float epsilon.
    This function is also used after fills as an audit; callers must not discard
    protection or close a filled position solely because the audit is negative.
    """
    result = {'approved': False, 'reason': 'take_profit_distance',
              'entry_reference': entry, 'take_profit_price': target, 'minimum': minimum}
    try:
        entry, target, floor = (Decimal(str(value)) for value in (entry, target, minimum))
        if not all(v.is_finite() and v > 0 for v in (entry, target, floor)):
            raise ValueError('invalid_price_or_minimum')
        sign = Decimal(1 if is_long else -1)
        ratio = sign * (target - entry) / entry
        result['distance'] = float(ratio)
        passes = ratio >= floor
        if position:
            old_qty = Decimal(str(position.get('quantity', position.get('szi', position.get('size', 0)))))
            old_entry = Decimal(str(next((position[k] for k in
                ('avg_cost', 'entry_px', 'entryPx', 'entry_price') if position.get(k) is not None), 0)))
            qty = Decimal(str(quantity))
            if not all(v.is_finite() for v in (old_qty, old_entry, qty)) or old_entry <= 0 or qty <= 0:
                raise ValueError('position_cost_unavailable')
            if old_qty == 0 or (old_qty > 0) != is_long:
                raise ValueError('position_direction_mismatch')
            blended = (abs(old_qty) * old_entry + qty * entry) / (abs(old_qty) + qty)
            blended_ratio = sign * (target - blended) / blended
            result.update(combined_entry_reference=float(blended), combined_distance=float(blended_ratio))
            passes = passes and blended_ratio >= floor
        result.update(approved=bool(passes), reason='approved' if passes else 'take_profit_distance')
    except (InvalidOperation, ValueError, TypeError, ZeroDivisionError) as exc:
        result['reason'] = 'take_profit_reference_unavailable'
        result['detail'] = str(exc)[:100]
    return result


def require_take_profit_distance(*args, **kwargs):
    check = take_profit_check(*args, **kwargs)
    if not check['approved']:
        raise ValueError(json.dumps(check, allow_nan=False, default=str))
    return check


class RiskEngine:
    def validate_and_normalize(self, intent, snapshot, portfolio, max_leverage, risk_state=None, execution_price=None):
        risk_state = risk_state or {}
        reject = lambda reason: RiskResult(approved=False, reason=reason)
        if intent.snapshot_id != snapshot.snapshot_id or intent.symbol != snapshot.symbol:
            return reject('snapshot_mismatch')
        decision = {'symbol': intent.symbol, 'operation': intent.operation, 'reason': intent.thesis,
                    'snapshot_id': snapshot.snapshot_id, 'target_portion_of_balance': 0,
                    'leverage': intent.requested_risk.leverage}
        if intent.operation == 'hold':
            return RiskResult(approved=True, reason='hold', decision=decision)
        if intent.operation == 'cancel':
            return reject('cancel_requires_explicit_order_and_protection_validation')
        if intent.operation == 'close':
            if intent.operation == 'close' and not portfolio.get('positions', {}).get(intent.symbol):
                return reject('no_position_to_close')
            decision.update(target_portion_of_balance=1.0, reduce_only=True)
            return RiskResult(approved=True, reason='reduce_risk', decision=decision)
        if (intent.operation == 'buy' and intent.direction != 'long') or (intent.operation == 'sell' and intent.direction != 'short'):
            return reject('direction_mismatch')
        if snapshot.data.get('data_quality', {}).get('block_new_trade', True):
            return reject('market_data_quality')
        if risk_state.get('frozen') or risk_state.get('loss_lockout'):
            return reject('risk_frozen')
        from services.trading_risk_policy import RiskLimits
        try:
            limits = RiskLimits(max_leverage=max_leverage, margin_per_entry=risk_state['margin_per_entry'],
                margin_total=risk_state['margin_total'], position_portion_tolerance=risk_state['position_portion_tolerance'],
                stop_risk=risk_state['stop_risk'], stop_min=risk_state['min_stop_distance'],
                take_profit_min=risk_state['min_take_profit_distance'], entry_deviation=risk_state['entry_deviation'])
        except (KeyError, ValueError, TypeError):
            return reject('account_risk_unavailable')
        if not 1 <= decision['leverage'] <= limits.max_leverage:
            return reject('account_leverage_limit')
        position = portfolio.get('positions', {}).get(intent.symbol)
        if position:
            try:
                quantity = float(position['quantity'])
            except (KeyError, TypeError, ValueError):
                return reject('existing_position_direction_unknown')
            if not math.isfinite(quantity) or quantity == 0:
                return reject('existing_position_direction_unknown')
            if (quantity > 0) != (intent.operation == 'buy'):
                return reject('opposite_position_requires_close')
        equity = float(portfolio.get('total_assets', 0) or 0)
        available = float(portfolio.get('cash', 0) or 0)
        used = float(portfolio.get('frozen_cash', 0) or 0)
        price = float(execution_price or snapshot.data.get('realtime', {}).get('price', 0) or 0)
        if not all(math.isfinite(x) for x in (equity, available, used, price)) or min(equity, available, price) <= 0 or used < 0:
            return reject('insufficient_balance_or_quote')
        leverage = decision['leverage']
        binance = risk_state.get('execution_exchange') == 'binance'
        margin = min((equity if binance else available) * intent.requested_risk.target_portion,
                     available, equity * float(limits.entry_margin_ratio), max(0, equity * limits.margin_total - used))
        minimum = risk_state.get('min_notional')
        if margin <= 0 or minimum is not None and margin * leverage < float(minimum):
            return reject('margin_or_minimum_order')
        stop, take = intent.stop_loss.price, intent.take_profit.price
        if stop is None:
            return reject('stop_loss_required')
        long = intent.operation == 'buy'
        reference = Decimal(str(price))
        distance = (reference - Decimal(str(stop))) * (1 if long else -1)
        if (distance < reference * Decimal(str(limits.stop_min)) or
                distance * leverage > reference * Decimal(str(limits.stop_risk))):
            return reject('stop_loss_boundary')
        if take is not None and ((long and take <= price) or (not long and take >= price)):
            return reject('take_profit_boundary')
        if binance and take is None:
            return reject('binance_requires_take_profit')
        entry = intent.entry_plan.price or price
        if abs(Decimal(str(entry)) - reference) > reference * Decimal(str(limits.entry_deviation)):
            return reject('entry_price_deviation')
        check = take_profit_check(entry, take, long, limits.take_profit_min,
                                  quantity=margin * leverage / entry, position=position)
        if not check['approved']:
            return RiskResult(approved=False, reason=check['reason'], decision={'take_profit_check': check})
        decision.update(target_portion_of_balance=margin / (equity if binance else available),
                        stop_loss_price=stop, take_profit_price=take,
                        time_in_force='Gtc' if intent.entry_plan.type == 'limit' else 'Ioc',
                        max_price=entry if long else None, min_price=None if long else entry,
                        sl_execution='market', tp_execution='market' if binance else 'limit')
        decision['take_profit_check'] = check
        return RiskResult(approved=True, reason='approved_with_limits', decision=decision)
