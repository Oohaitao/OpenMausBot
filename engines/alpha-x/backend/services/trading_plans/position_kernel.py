"""Pure holding rules shared by replay, Shadow and Live adapters.

No exchange, database or model dependency. Quantities are signed Decimal strings
at the boundary; fills, rather than model intentions, change the ledger.
"""
from decimal import Decimal, InvalidOperation
from math import isfinite, ulp
from typing import Literal
from pydantic import Field, model_validator
from services.strategy_schema import Strict, TIMEFRAMES, digest
from services.holding_schema import HoldingPolicy


def decimal(value):
    try:
        number = Decimal(str(value))
    except (InvalidOperation, TypeError) as exc:
        raise ValueError('INVALID_POSITION_NUMBER') from exc
    if not number.is_finite():
        raise ValueError('NON_FINITE_POSITION_VALUE')
    return number


def legacy_policy(definition, risk_policy=None):
    """Build a legacy holding policy from the frozen AI-trader risk snapshot."""
    risk = definition['risk']
    if risk_policy is None:
        raise ValueError('TRADER_RISK_CONSTRAINTS_REQUIRED')
    return HoldingPolicy(max_holding_seconds=risk['max_holding_bars'] * TIMEFRAMES[definition['execution_timeframe']],
        max_additions=0, min_action_interval_seconds=0,
        max_position_portion=risk_policy['margin_per_entry'], leverage_cap=risk_policy['max_leverage'],
        allow_reduce=True).model_dump()


def evaluated_policy(definition, risk_policy=None):
    # Every active strategy must carry the policy evaluated from the frozen
    # AI-trader risk snapshot.  A missing policy is a stale/invalid strategy,
    # never an invitation to rebuild account limits from the DSL.
    if not definition.get('holding_policy'):
        raise ValueError('TRADER_HOLDING_POLICY_REQUIRED')
    return HoldingPolicy.model_validate(definition['holding_policy']).model_dump()


def policy_identity(definition, policy=None):
    return digest(HoldingPolicy.model_validate(policy or evaluated_policy(definition)).model_dump())


class CycleEnvelope(Strict):
    account_id: int = Field(gt=0)
    symbol: str
    execution_exchange: str
    execution_mode: Literal['SHADOW', 'LIVE']
    capital_identity: str = Field(min_length=1)
    cycle_id: str = Field(min_length=1)
    snapshot_id: str = Field(min_length=1)
    market_asof: int = Field(gt=0)
    pool_hash: str
    configuration_revision: str
    position_revision: int = Field(ge=0)
    deadline: float = Field(gt=0)

    @model_validator(mode='after')
    def expiry(self):
        if self.deadline <= self.market_asof:
            raise ValueError('CYCLE_DEADLINE_BEFORE_SNAPSHOT')
        return self


def validate_cycle(frozen, current, observed_at):
    frozen = CycleEnvelope.model_validate(frozen).model_dump()
    current = CycleEnvelope.model_validate(current).model_dump()
    if observed_at >= frozen['deadline']:
        raise ValueError('CYCLE_EXPIRED')
    if frozen != current:
        raise ValueError('CYCLE_REVISION_CHANGED')


def authorize_action(position, action, source_id, policy, at, *, entry_ready=False):
    rules = HoldingPolicy.model_validate(policy)
    quantity = decimal(position.get('quantity', 0))
    if action == 'OPEN':
        if quantity or not entry_ready:
            raise ValueError('ENTRY_NOT_READY_OR_POSITION_EXISTS')
        return
    if not quantity:
        raise ValueError('OWNED_POSITION_REQUIRED')
    if position.get('origin_strategy_version_id') != source_id:
        raise ValueError('POSITION_SOURCE_MISMATCH')
    if action in {'CLOSE', 'HOLD', 'MOVE_STOP', 'ADJUST_TAKE_PROFIT'}:
        return
    if action == 'REDUCE' and rules.allow_reduce:
        return
    if action != 'ADD':
        raise ValueError('HOLDING_ACTION_NOT_ALLOWED')
    if not entry_ready:
        raise ValueError('ADD_REQUIRES_CURRENT_ENTRY_ELIGIBILITY')
    if position.get('additions', 0) >= rules.max_additions:
        raise ValueError('HOLDING_ADDITION_LIMIT')
    if at - position.get('last_action_at', position['opened_at']) < rules.min_action_interval_seconds:
        raise ValueError('HOLDING_ACTION_COOLDOWN')


def portion_upper_bound(limit, relative_tolerance=0):
    """Expand the nominal ratio once by the account's relative tolerance."""
    tolerance = decimal(relative_tolerance)
    if tolerance < 0 or tolerance > 1:
        raise ValueError('INVALID_POSITION_PORTION_TOLERANCE')
    return decimal(limit) * (1 + tolerance)


def exceeds_portion_limit(portion, limit, relative_tolerance=0):
    """Inclusive configured cap plus the explicit relative tolerance.

    Quantity/notional conversions cross float boundaries in replay and exchange
    adapters. Four representable float steps at the configured cap cover that
    arithmetic noise at the final boundary. Business tolerance comes only from
    the account risk configuration, not a hard-coded percentage here.
    """
    actual, maximum = decimal(portion), portion_upper_bound(limit, relative_tolerance)
    if actual <= maximum:
        return False
    boundary = float(maximum)
    if maximum <= 0 or not isfinite(boundary):
        return True
    rounding_error = decimal(ulp(boundary)) * 4
    return actual - maximum > rounding_error


def validate_management_intent(definition,action,portion,*,entry_ready,relative_tolerance=0):
    rules=definition.get('management_rules')
    if not rules:return
    if action=='OPEN' and exceeds_portion_limit(portion,rules['initial_position_portion'],relative_tolerance):
        raise ValueError('INITIAL_ENTRY_EXCEEDS_VALIDATED_POLICY')
    if action=='ADD' and (not rules['add_on_new_signal'] or exceeds_portion_limit(portion,rules['addition_portion'],relative_tolerance) or not entry_ready):
        raise ValueError('ADD_OUTSIDE_VALIDATED_POLICY')
    if action=='REDUCE' and exceeds_portion_limit(portion,rules['reduction_fraction'],relative_tolerance):
        raise ValueError('REDUCE_OUTSIDE_VALIDATED_POLICY')


def apply_fill(position, *, action, quantity, price, fee, at, fill_id, source_id, action_id=None,
               reference_price=None):
    """Idempotent net-position accounting; REDUCE/CLOSE never cross zero."""
    state = dict(position)
    fills = list(state.get('fills', []))
    prior = next((f for f in fills if f['fill_id'] == fill_id), None)
    q, px, cost = decimal(quantity), decimal(price), decimal(fee)
    if q <= 0 or px <= 0:
        raise ValueError('INVALID_FILL')
    identity = dict(fill_id=fill_id, action=action, quantity=str(q), price=str(px), fee=str(cost), at=at)
    if reference_price is not None:
        reference = decimal(reference_price)
        if reference <= 0:
            raise ValueError('INVALID_FILL_REFERENCE_PRICE')
        identity['reference_price'] = str(reference)
    if action_id is not None:
        identity['action_id'] = action_id
    if prior:
        if prior != identity:
            raise ValueError('FILL_IDEMPOTENCY_CONFLICT')
        return state
    old = decimal(state.get('quantity', 0))
    avg = decimal(state.get('avg_cost', 0))
    realized = decimal(state.get('realized_gross_pnl', 0))
    if old and state.get('origin_strategy_version_id') != source_id:
        raise ValueError('POSITION_SOURCE_MISMATCH')
    sign = decimal(state.get('direction', 1)) if not old else (Decimal(1) if old > 0 else Decimal(-1))
    if sign not in (Decimal(1), Decimal(-1)):
        raise ValueError('INVALID_POSITION_DIRECTION')
    if action in {'OPEN', 'ADD'}:
        if (action == 'OPEN' and old) or (action == 'ADD' and not old):
            raise ValueError('INVALID_POSITION_ACTION')
        total = abs(old) + q
        avg = (abs(old) * avg + q * px) / total
        new = sign * total
        if not old:
            state.update(opened_at=at, origin_strategy_version_id=source_id)
        if action == 'ADD' and (action_id is None or not any(f.get('action_id')==action_id for f in fills)):
            state['additions'] = state.get('additions', 0) + 1
    elif action in {'REDUCE', 'CLOSE'}:
        if not old or q > abs(old) or (action == 'CLOSE' and q != abs(old)):
            raise ValueError('REDUCTION_CROSSES_ZERO_OR_INCOMPLETE_CLOSE')
        new = old - sign * q
        realized += (px - avg) * sign * q
    else:
        raise ValueError('INVALID_FILL_ACTION')
    fees = decimal(state.get('fees', 0)) + cost
    state.update(quantity=str(new), avg_cost=str(avg), realized_gross_pnl=str(realized),
        fees=str(fees), realized_net_pnl=str(realized-fees-decimal(state.get('funding_paid', 0))),
        revision=state.get('revision', 0)+1, last_action_at=at,
        state='CLOSED' if not new else 'POSITION_MANAGING', fills=[*fills, identity])
    return state


def apply_funding(position, *, amount, at, receipt_id, evidence_source):
    """Idempotent signed funding paid, allocated to exposure at settlement.

    Average-cost reductions shrink each entry lot proportionally. Attribution
    is accounting allocation, not a claim that one entry caused the funding.
    Fills exactly at settlement are excluded: settlement precedes new orders.
    """
    receipts = list(position.get('funding_receipts', []))
    identity = {'receipt_id': receipt_id, 'amount': str(decimal(amount)), 'at': at,
        'evidence_source': evidence_source}
    old = next((r for r in receipts if r['receipt_id']==receipt_id),None)
    if old:
        if any(old[k]!=v for k,v in identity.items()):
            raise ValueError('FUNDING_RECEIPT_CHANGED')
        return position
    lots = {}
    for fill in sorted(position.get('fills', []),key=lambda f:(f['at'],f['fill_id'])):
        if fill['at']>=at:
            continue
        size=decimal(fill['quantity'])
        if fill['action'] in {'OPEN','ADD'}:
            lots[fill['fill_id']]={'quantity':size,'action':fill['action']}
        else:
            total=sum((lot['quantity'] for lot in lots.values()),decimal(0))
            if size>total:
                raise ValueError('FUNDING_EXPOSURE_LEDGER_INVALID')
            if total:
                for lot in lots.values():lot['quantity']*=1-size/total
    total=sum((lot['quantity'] for lot in lots.values()),decimal(0))
    if not total and decimal(amount):
        raise ValueError('FUNDING_WITHOUT_SETTLEMENT_EXPOSURE')
    allocations={}
    remaining=decimal(amount)
    active=[(key,lot) for key,lot in lots.items() if lot['quantity']]
    for index,(key,lot) in enumerate(active):
        share=remaining if index==len(active)-1 else decimal(amount)*lot['quantity']/total
        remaining-=share
        allocations[key]={'action':lot['action'],'amount':str(share)}
    paid=decimal(position.get('funding_paid',0))+decimal(amount)
    return {**position,'funding_receipts':[*receipts,{**identity,'allocations':allocations}],
        'funding_paid':str(paid),'realized_net_pnl':str(decimal(position.get('realized_gross_pnl',0))
            -decimal(position.get('fees',0))-paid)}


def attribute(state, mark_price=None):
    """Cash-flow attribution sums exactly to marked net PnL, not causal alpha."""
    groups = {}
    direction = decimal(state.get('direction', 1))
    for fill in state.get('fills', []):
        item = groups.setdefault(fill['action'], {'cash_flow': Decimal(0), 'fees': Decimal(0),
            'funding_paid':Decimal(0),'measured_slippage_cost':Decimal(0)})
        flow = decimal(fill['quantity']) * decimal(fill['price']) * direction
        item['cash_flow'] += -flow if fill['action'] in {'OPEN', 'ADD'} else flow
        item['fees'] += decimal(fill['fee'])
        if fill.get('reference_price') is not None:
            side=direction if fill['action'] in {'OPEN','ADD'} else -direction
            item['measured_slippage_cost']+=(decimal(fill['price'])-decimal(fill['reference_price']))*decimal(fill['quantity'])*side
    allocated_funding=decimal(0)
    for receipt in state.get('funding_receipts',[]):
        for allocation in receipt['allocations'].values():
            amount=decimal(allocation['amount'])
            groups[allocation['action']]['funding_paid']+=amount
            allocated_funding+=amount
    quantity=decimal(state.get('quantity',0))
    cash_flow=sum((g['cash_flow'] for g in groups.values()),decimal(0))
    fees=sum((g['fees'] for g in groups.values()),decimal(0))
    funding=decimal(state.get('funding_paid',0))
    marked_net=cash_flow-fees-funding+(quantity*decimal(mark_price) if mark_price is not None else decimal(0)) if not quantity or mark_price is not None else None
    ledger_net=decimal(state.get('realized_net_pnl',0))
    if quantity and mark_price is not None:
        ledger_net+=(decimal(mark_price)-decimal(state['avg_cost']))*quantity
    return {'method': 'SIGNED_CASH_FLOW_NOT_CAUSAL_ALPHA',
        'actions': {k: {f: str(v) for f, v in item.items()} for k, item in groups.items()},
        'funding_paid': str(decimal(state.get('funding_paid', 0))),
        'unallocated_funding_paid':str(funding-allocated_funding),
        'slippage_measurement_status':('NO_FILLS' if not state.get('fills') else
            'COMPLETE' if all(f.get('reference_price') is not None for f in state['fills']) else 'REFERENCE_PRICE_MISSING'),
        'slippage_interpretation':'ALREADY_INCLUDED_IN_FILL_PNL; DO_NOT_SUBTRACT_AGAIN',
        'remaining_quantity': str(quantity), 'mark_price':str(mark_price) if mark_price is not None else None,
        'attributed_net_pnl':str(marked_net) if marked_net is not None else None,
        'ledger_net_pnl':str(ledger_net) if marked_net is not None else None,
        'reconciliation_difference':str(marked_net-ledger_net) if marked_net is not None else None,
        'status':'RECONCILED' if marked_net is not None and marked_net==ledger_net else 'MARK_REQUIRED' if marked_net is None else 'MISMATCH'}
