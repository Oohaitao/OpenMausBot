"""Deterministic OpenMausBot Quant trade-intent checks without an exchange writer."""
import math
from decimal import Decimal, InvalidOperation

from pydantic import BaseModel, Field

from services.trading_risk_policy import meets_margin_floor


class RiskResult(BaseModel):
    approved: bool
    reason: str
    decision: dict = Field(default_factory=dict)


def take_profit_check(entry, target, is_long, *, minimum, leverage, quantity=None, position=None):
    """Check the account floor on entry and, on adds, the blended cost."""
    result = {'approved': False, 'reason': 'take_profit_direction',
              'entry_reference': entry, 'take_profit_price': target}
    try:
        entry, target = (Decimal(str(value)) for value in (entry, target))
        if not all(v.is_finite() and v > 0 for v in (entry, target)):
            raise ValueError('invalid_price')
        sign = Decimal(1 if is_long else -1)
        floor = Decimal(str(minimum))
        if not floor.is_finite() or floor <= 0:
            raise ValueError('missing_take_profit_minimum')
        passes = meets_margin_floor(sign * (target - entry), entry, leverage, floor)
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
            result['combined_entry_reference'] = float(blended)
            passes = passes and meets_margin_floor(sign * (target - blended), blended, leverage, floor)
        result.update(approved=passes, reason='approved' if passes else 'take_profit_distance')
    except (InvalidOperation, ValueError, TypeError, ZeroDivisionError) as exc:
        result['reason'] = 'take_profit_reference_unavailable'
        result['detail'] = str(exc)[:100]
    return result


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
            limits = RiskLimits(max_leverage=max_leverage, **{k:risk_state[k] for k in RiskLimits.model_fields
                                                            if k != 'max_leverage'})
        except (KeyError, ValueError, TypeError):
            return reject('account_risk_unavailable')
        if not limits.min_leverage <= decision['leverage'] <= limits.max_leverage:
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
        portion = Decimal(str(intent.requested_risk.target_portion))
        if not 0 < portion <= limits.entry_margin_cap:
            return reject('entry_margin_limit')
        # Size from total margin equity on every venue. Free funds constrain, never define, the allocation.
        capital = Decimal(str(equity))
        margin = capital * portion
        if margin + Decimal(str(used)) > capital * min(Decimal(1), limits.total_margin_cap):
            return reject('total_margin_limit')
        if margin > Decimal(str(available)):
            return reject('insufficient_balance_or_quote')
        margin = float(margin)
        minimum = risk_state.get('min_notional')
        if margin <= 0 or minimum is not None and margin * leverage < float(minimum):
            return reject('margin_or_minimum_order')
        stop, take = intent.stop_loss.price, intent.take_profit.price
        if stop is None:
            return reject('stop_loss_required')
        long = intent.operation == 'buy'
        entry = (intent.entry_plan.price if intent.entry_plan.type == 'limit'
                 and intent.entry_plan.price is not None else price)
        if not all(math.isfinite(v) and v > 0 for v in (stop, entry)):
            return reject('stop_loss_boundary')
        reference = Decimal(str(entry))
        distance = (reference - Decimal(str(stop))) * (1 if long else -1)
        if (not meets_margin_floor(distance, reference, leverage, limits.stop_min)
                or distance * leverage > reference * limits.stop_risk_cap):
            return reject('stop_loss_boundary')
        check = None if take is None else take_profit_check(
            entry, take, long, minimum=limits.take_profit_min, leverage=leverage, quantity=margin * leverage / entry, position=position)
        if check is not None and not check['approved']:
            return RiskResult(approved=False, reason=check['reason'], decision={'take_profit_check': check})
        decision.update(target_portion_of_balance=float(portion),
                        stop_loss_price=stop, take_profit_price=take,
                        time_in_force='Gtc' if intent.entry_plan.type == 'limit' else 'Ioc',
                        max_price=entry if long else None, min_price=None if long else entry,
                        sl_execution='market', tp_execution='market' if binance else 'limit')
        decision['take_profit_check'] = check
        return RiskResult(approved=True, reason='approved_with_limits', decision=decision)
