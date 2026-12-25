"""Cancel a pending SHADOW entry using the OpenMausBot Quant plan and event contracts."""
import time

from fastapi import HTTPException
from sqlalchemy import text

from services.account_scope import require_owned_account
from services.trading_settings import trading_write_engine
from services.trading_plans.plan_state import transition


def cancel_pending_entry(owner, request):
    scope = {'account': request.account_id, 'id': str(request.id), 'owner': owner}
    with trading_write_engine().begin() as connection:
        require_owned_account(request.account_id, owner, connection=connection)
        engine = connection.execute(text('''
            SELECT engine_type FROM accounts WHERE id = :account AND user_id = :owner
                AND NOT is_deleted AND is_active = 'true' FOR UPDATE
        '''), scope).scalar_one_or_none()
        if engine != 'FACTOR_DRIVEN':
            raise HTTPException(409, 'Adaptive account required')
        plan = connection.execute(text('''
            SELECT id,account_id,state, revision, execution_mode, payload, symbol
            FROM adaptive_trading_plans WHERE id = :id AND account_id = :account FOR UPDATE
        '''), scope).mappings().one_or_none()
        if plan is None:
            raise HTTPException(404, 'Trading plan not found')
        if plan['revision'] != request.expected_revision:
            raise HTTPException(409, 'Trading plan revision conflict')
        if (plan['state'] != 'ENTRY_PENDING' or plan['execution_mode'] != 'SHADOW'
                or plan['payload'].get('position') or plan['payload'].get('fill_ledger')):
            raise HTTPException(409, 'Unfilled pending shadow entry required')
        try:
            updated = transition(connection,owner,request.account_id,dict(plan),'CANCELLED','PENDING_ENTRY_CANCELLED',
                {'margin_budget':0,'cancelled_at':int(time.time()),'cancellation_reason':request.reason},
                expected_revision=request.expected_revision)
        except ValueError as error:
            raise HTTPException(409,str(error)) from None
    return {'id':updated['id'],'revision':updated['revision'],'state':updated['state']}
