"""Existing reconciliation worker; formal native recovery requires explicit writer ownership."""
import logging
import os
import time

from cryptography.fernet import InvalidToken
from redis.exceptions import RedisError
from requests.exceptions import RequestException
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.connection import read_engine
from services.canonical_market.realtime_cache import market_redis,write_cache
from services.trading_engines.live_reconciliation import owns_dispatch,reconcile_family,reconcile_equity_family
from services.trading_engines.live_execution_gate import dispatch_enabled
from services.trading_engines.live_recovery import recover_native_family,close_expired_position

log=logging.getLogger(__name__)
HEARTBEAT='quant:worker:live-reconciliation'
FAILURES=(ValueError,KeyError,TypeError,InvalidToken,RequestException,SQLAlchemyError,RedisError,OSError)


def tick():
    if not owns_dispatch():
        raise ValueError('NATIVE_LIVE_RECONCILIATION_DISABLED')
    client=market_redis()
    if client is None:
        raise ValueError('LIVE_RECONCILIATION_LEASE_UNAVAILABLE')
    with read_engine().connect() as connection:
        roots=connection.execute(text("""
            SELECT a.user_id,a.id AS account_id,a.market_type,j.id,j.state,
                (j.payload->>'position_closed_observed_at' IS NOT NULL
                 AND j.payload->'native_closed_result' IS NOT NULL
                 AND COALESCE(j.payload->>'capital_outcome_status','')<>'RECORDED') AS capital_pending
            FROM adaptive_execution_journal j JOIN accounts a ON a.id=j.account_id
            JOIN adaptive_live_mandates m ON m.account_id=a.id AND m.owner_id=a.user_id
            WHERE a.engine_type='FACTOR_DRIVEN' AND NOT a.is_deleted
              AND j.payload->>'parent_id' IS NULL AND j.payload->>'management_action' IS NULL
              AND j.payload->>'closing' IS DISTINCT FROM 'true'
              AND j.payload->>'exchange'=m.exchange
              AND (j.state IN ('SUBMITTED','UNKNOWN','RECONCILIATION_REQUIRED','PROTECTED')
                OR (j.payload->'native_closed_result' IS NOT NULL AND j.state='RECONCILED'
                    AND j.payload->>'position_closed_observed_at' IS NOT NULL
                    AND COALESCE(j.payload->>'capital_outcome_status','')<>'RECORDED')
                OR EXISTS (SELECT 1 FROM adaptive_execution_journal child
                   WHERE child.account_id=j.account_id AND
                    (child.id=j.id OR child.payload->>'parent_id'=j.id)
                    AND child.payload->>'management_action' IS NULL
                    AND child.state IN ('SUBMITTED','UNKNOWN','RECONCILIATION_REQUIRED','PROTECTED','RECONCILED','CANCELLED')
                    AND (COALESCE(child.payload->'native_reconciliation'->>'fill_cost_status','')<>'COMPLETE'
                      OR COALESCE(child.payload->'native_reconciliation'->'assessment'->>'terminal','false')<>'true')))
            ORDER BY a.id,j.id
        """)).mappings().all()
    namespace=os.getenv('ADAPTIVE_NAMESPACE','alpha:adaptive')
    processed=failed=incomplete=recovered=0
    for root in roots:
        if not owns_dispatch():
            break
        try:
            # Reuse original account risk lane lock instead of inventing a
            # competing capital writer. Release on expiry without retrying writes.
            lease=client.lock(f"{namespace}:cycle:risk:{root['account_id']}",timeout=120,blocking_timeout=0)
            if not lease.acquire(blocking=False):
                continue
            try:
                pending = False
                if dispatch_enabled() and (root['state'] in ('SUBMITTED','UNKNOWN','RECONCILIATION_REQUIRED','PROTECTED') or root['capital_pending']):
                    result=recover_native_family(root['user_id'],root['account_id'],root['id'],lease=lease,market_type=root['market_type'])
                    pending = result['state'] == 'RECONCILIATION_REQUIRED'
                    recovered += int(not pending)
                    if result['state']=='PROTECTED':
                        close_expired_position(root['user_id'],root['account_id'],root['id'],lease=lease,market_type=root['market_type'])
                else:
                    reconcile=reconcile_equity_family if root['market_type']=='US_EQUITY' else reconcile_family
                    result=reconcile(root['user_id'],root['account_id'],root['id'],lease=lease)
                processed+=1
                incomplete += int(pending or result['receipt_status'] not in ('ACTUAL_FILL_LEDGER_FUNDING_SEPARATE','NO_CONFIRMED_FILLS','NATIVE_RECEIPTS_COMPLETE'))
            finally:
                if lease.owned():
                    lease.release()
        except FAILURES as error:
            failed+=1
            log.warning('Live receipt observation failed for journal %s (%s)',root['id'],type(error).__name__)
    return {'eligible_families':len(roots),'observed_families':processed,
            'failed_families':failed,'incomplete_families':incomplete,
            'recovered_native_families':recovered,
            'authority':'NATIVE_RECOVERY' if dispatch_enabled() else 'OBSERVATION_ONLY'}


def main():
    logging.basicConfig(level=logging.INFO)
    from services.quant_diagnostics import install_system_logging
    install_system_logging("live_reconciliation_worker")
    from services.service_health import worker_stop_event
    stopped = worker_stop_event()
    if not owns_dispatch() or not os.getenv('QUANT_TRADING_WRITE_DATABASE_URL') or market_redis() is None:
        raise SystemExit('Native live receipt observation dispatcher is not configured')
    while not stopped.is_set() and owns_dispatch():
        started=time.monotonic()
        try:
            result=tick()
            write_cache(HEARTBEAT,{'observed_at':int(time.time()),**result,
                'error':'LIVE_RECEIPT_OBSERVATION_INCOMPLETE' if result['failed_families'] or result['incomplete_families'] else None},90)
        except FAILURES as error:
            write_cache(HEARTBEAT,{'observed_at':int(time.time()),'error':type(error).__name__},90)
        stopped.wait(max(1,15-(time.monotonic()-started)))


if __name__=='__main__':
    main()
