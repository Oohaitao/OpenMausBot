"""Cancel a pending SHADOW entry using the Alpha-X plan and event contracts."""
import json
import time
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import text

from services.account_scope import require_owned_account
from services.trading_settings import trading_write_engine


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
            SELECT state, revision, execution_mode, payload, symbol
            FROM adaptive_trading_plans WHERE id = :id AND account_id = :account FOR UPDATE
        '''), scope).mappings().one_or_none()
        if plan is None:
            raise HTTPException(404, 'Trading plan not found')
        if plan['revision'] != request.expected_revision:
            raise HTTPException(409, 'Trading plan revision conflict')
        if (plan['state'] != 'ENTRY_PENDING' or plan['execution_mode'] != 'SHADOW'
                or plan['payload'].get('position') or plan['payload'].get('fill_ledger')):
            raise HTTPException(409, 'Unfilled pending shadow entry required')
        previous = plan['revision']
        revision = previous + 1
        now = int(time.time())
        changes = {'margin_budget': 0, 'cancelled_at': now, 'cancellation_reason': request.reason}
        updated = connection.execute(text('''
            UPDATE adaptive_trading_plans SET state = 'CANCELLED', revision = :revision,
                payload = CAST(:payload AS json)
            WHERE id = :id AND account_id = :account AND revision = :previous
        '''), {**scope, 'previous': previous, 'revision': revision,
               'payload': json.dumps({**plan['payload'], **changes})})
        if updated.rowcount != 1:
            raise HTTPException(409, 'Trading plan revision conflict')
        connection.execute(text('''
            INSERT INTO adaptive_engine_events (
                id, owner_id, account_id, symbol, event_type, target_type, target_id, event_key,
                occurred_at, available_at, payload
            ) VALUES (
                :event, :owner, :account, :symbol, 'PENDING_ENTRY_CANCELLED', 'plan', :id, :key,
                :now, :now, CAST(:payload AS json)
            )
        '''), {**scope, 'event': str(uuid4()), 'symbol': plan['symbol'], 'key': f"plan:{scope['id']}:{revision}",
               'now': now, 'payload': json.dumps({'old_state': plan['state'], 'new_state': 'CANCELLED',
                                                 'prior_revision': previous, 'revision': revision, **changes})})
    return {'id': scope['id'], 'revision': revision, 'state': 'CANCELLED'}
