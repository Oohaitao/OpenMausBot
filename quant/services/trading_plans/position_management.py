"""Original owned-position management, without an exchange writer."""
import time

from .plan_state import transition
from .position_kernel import authorize_action, exceeds_portion_limit, policy_identity, validate_management_intent
from services.evidence_hash import digest
from services.trading_risk_engine import take_profit_check
from services.trading_risk_policy import RETIRED_RISK_FIELDS


def management_context(version, plan):
    payload=plan['payload']
    policy=payload.get('holding_policy')
    pending=payload.get('pending_position_action')
    if pending:
        pending={k:v for k,v in pending.items() if k not in RETIRED_RISK_FIELDS}
    return {'position_id':plan['id'],'execution_mode':'SHADOW','position_revision':plan['revision'],
        'origin_strategy_version_id':version['id'],'origin_definition_hash':version['definition_hash'],
        'holding_policy':policy,'holding_policy_hash':digest(policy),'position':payload.get('position'),
        'opened_at':payload.get('filled_at'),'last_action_at':payload.get('last_action_at'),
        'additions':payload.get('additions',0),'fill_ledger':payload.get('fill_ledger'),
        'pending_position_action':pending,
        'pending_protection':payload.get('pending_protection'),
        'authority':'OWNED_POSITION_MANAGEMENT',
        'rules':'HOLD, REDUCE, CLOSE and tighter protection do not require new-entry eligibility. '
                'ADD requires current entry evidence. A different strategy cannot take over this position.'}


def apply_management(connection,owner,account,plan,version,decision,limits,*,snapshot_id,price,entry_ready,decision_id):
    action=decision.plan_action
    payload=plan['payload']
    position=payload.get('position')
    if decision.strategy_version_id!=plan['origin_strategy_version_id'] or version['id']!=plan['origin_strategy_version_id']:
        raise ValueError('POSITION_SOURCE_MISMATCH')
    def move(state,event,changes):
        return transition(connection,owner,account,plan,state,event,{**changes,'decision_id':decision_id},
                          expected_revision=plan['revision'])
    if action in ('WAIT','KEEP_POSITION'):
        return plan
    if action=='CANCEL_PENDING_ENTRY':
        if plan['state']!='ENTRY_PENDING' or position or payload.get('fill_ledger'):
            raise ValueError('UNFILLED_PENDING_ENTRY_REQUIRED')
        return move('CANCELLED','PENDING_ENTRY_CANCELLED',{'margin_budget':0,
            'cancelled_at':int(time.time()),'cancellation_reason':decision.reason})
    if plan['state'] not in ('POSITION_OPEN','POSITION_MANAGING','PARTIALLY_FILLED') or not position:
        raise ValueError('MANAGEMENT_REQUIRES_OWNED_POSITION')
    intent=decision.intent
    if intent is None or intent.snapshot_id!=snapshot_id or intent.symbol!=plan['symbol']:
        raise ValueError('DECISION_SNAPSHOT_SCOPE_MISMATCH')
    sign=1 if position['quantity']>0 else -1
    now=int(time.time())
    if action=='EXIT_POSITION':
        if intent.operation!='close':
            raise ValueError('EXIT_REQUIRES_CLOSE_OPERATION')
        return move('EXIT_PENDING','PLAN_ACTION_APPROVED',{'exit_intent':intent.model_dump(),
                    'exit_requested_at':now,'pending_position_action':None,'pending_protection':None})
    if action in ('MOVE_STOP','ADJUST_TAKE_PROFIT'):
        if payload.get('pending_protection') or payload.get('pending_position_action'):
            raise ValueError('POSITION_ACTION_ALREADY_PENDING')
        updated=dict(position)
        if not price or price<=0:
            raise ValueError('MANAGEMENT_PRICE_UNAVAILABLE')
        if action=='MOVE_STOP':
            stop=intent.stop_loss.price
            if stop is None or (stop-position['stop_loss'])*sign<0 or (price-stop)*sign<=0:
                raise ValueError('STOP_MUST_REDUCE_RISK')
            updated['stop_loss']=stop
        else:
            take=intent.take_profit.price
            if take is None or (take-price)*sign<=0:
                raise ValueError('INVALID_TAKE_PROFIT')
            result=take_profit_check(position['entry_price'],take,sign>0,minimum=limits.take_profit_min,leverage=position['leverage'])
            if not result['approved']:
                raise ValueError(result['reason'])
            updated['take_profit']=take
        return move('POSITION_MANAGING','PLAN_PROTECTION_PENDING',{'pending_protection':{
            'stop_loss':updated['stop_loss'],'take_profit':updated['take_profit'],
            'effective_from':(now//60+1)*60,'decision_id':decision_id}})
    if action not in ('ADD_POSITION','REDUCE_POSITION'):
        raise ValueError('UNSUPPORTED_POSITION_ACTION')
    if payload.get('pending_position_action') or payload.get('pending_protection'):
        raise ValueError('POSITION_ACTION_ALREADY_PENDING')
    policy=payload.get('holding_policy')
    if not policy or policy_identity(version['definition'],policy)!=policy_identity(version['definition']):
        raise ValueError('HOLDING_POLICY_CHANGED')
    ledger=payload.get('fill_ledger')
    if not ledger:
        raise ValueError('POSITION_LEDGER_MIGRATION_REQUIRED')
    kind='ADD' if action=='ADD_POSITION' else 'REDUCE'
    authorize_action(ledger,kind,version['id'],policy,now,entry_ready=entry_ready)
    portion=intent.requested_risk.target_portion
    if kind=='ADD':
        if (intent.operation!=('buy' if sign>0 else 'sell') or intent.entry_plan.type!='market'
                or intent.requested_risk.leverage!=position['leverage']
                or not limits.min_leverage<=intent.requested_risk.leverage<=min(policy['leverage_cap'],limits.max_leverage)):
            raise ValueError('ADD_DIRECTION_OR_LEVERAGE_INVALID')
        if version['report'].get('risk_policy_version')!=digest(limits.model_dump()):
            raise ValueError('RISK_POLICY_VERSION_CHANGED_REVALIDATION_REQUIRED')
        if intent.stop_loss.price is None:
            raise ValueError('ADD_PROTECTION_REQUIRED')
        from investment.risk import verify_exit_prices, dec
        take = intent.take_profit.price if intent.take_profit.price is not None else position.get('take_profit')
        verify_exit_prices(sign, dec(intent.stop_loss.price), dec(take) if take is not None else None,
                           dec(price), leverage=position['leverage'], entry_limits=limits)
        if exceeds_portion_limit(portion,limits.entry_margin_cap):
            raise ValueError('ENTRY_MARGIN_LIMIT')
    elif intent.operation!='close':
        raise ValueError('REDUCE_REQUIRES_CLOSE_OPERATION')
    if portion<=0 or exceeds_portion_limit(portion,policy['max_position_portion'] if kind=='ADD' else 1):
        raise ValueError('POSITION_ACTION_SIZE_INVALID')
    validate_management_intent(version['definition'],kind,portion,entry_ready=entry_ready)
    return move('POSITION_MANAGING','POSITION_ACTION_PENDING',{'pending_position_action':{
        'action':kind,'intent':intent.model_dump(),'at':now,'id':decision_id,'policy':policy}})
