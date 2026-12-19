"""Independent shadow strategy matching on the original closed-bar cycle."""
import logging
import os
import time

from clickhouse_connect.driver.exceptions import ClickHouseError
from sqlalchemy import text
from fastapi import HTTPException
from sqlalchemy.exc import SQLAlchemyError

from database.connection import read_engine
from services.canonical_market.realtime_cache import write_cache
from services.strategy_match_preview import publish_match
from services.strategy_schema import MatchSettings
from services.shadow_admission import sync_revalidation


log = logging.getLogger(__name__)
HEARTBEAT = 'quant:worker:matching'


def tick():
    with read_engine().connect() as connection:
        accounts = connection.execute(text("""
            SELECT account.id,account.user_id,account.execution_mode,settings.values
            FROM adaptive_account_settings AS settings
            JOIN accounts AS account ON account.id=settings.account_id
            JOIN users AS owner ON owner.id=account.user_id
            WHERE account.market_type='CRYPTO' AND account.engine_type='FACTOR_DRIVEN'
              AND account.execution_mode IN ('SHADOW','LIVE')
              AND account.is_active='true'
              AND account.is_deleted IS FALSE
              AND owner.is_active='true'
            ORDER BY account.id
        """)).mappings().all()
    failures = 0
    published = 0
    for account in accounts:
        try:
            values = MatchSettings.model_validate(account['values'])
        except ValueError as error:
            failures += 1
            log.warning('Matching settings unavailable for account %s (%s)', account['id'], type(error).__name__)
            continue
        if not values.auto_match:
            continue
        try:
            sync_revalidation(account['user_id'],account['id'])
        except (ValueError,HTTPException,SQLAlchemyError,ClickHouseError) as error:
            failures+=1
            log.warning('Revalidation unavailable for account %s (%s)',account['id'],type(error).__name__)
        if account['execution_mode']!='SHADOW':
            continue
        for symbol in values.symbols:
            try:
                match = publish_match(account['user_id'], account['id'], values.market_source, symbol, skip_busy=True)
                published += int(match is not None and not match.get('reused'))
            except (ValueError, SQLAlchemyError, ClickHouseError) as error:
                failures += 1
                log.warning('Matching unavailable for account %s/%s (%s)', account['id'], symbol, str(error) if isinstance(error, ValueError) else type(error).__name__)
    return {'accounts': len(accounts), 'processed': published, 'failures': failures}


def main():
    logging.basicConfig(level=logging.INFO)
    from services.quant_diagnostics import install_system_logging
    install_system_logging("matching_worker")
    from services.service_health import worker_stop_event
    stopped = worker_stop_event()
    if os.getenv('QUANT_MATCHING_DISPATCH_OWNER') != 'openmausbot':
        raise SystemExit('Native matching dispatcher does not own the schedule')
    if not os.getenv('QUANT_STRATEGY_WRITE_DATABASE_URL'):
        raise SystemExit('Strategy writer is not configured')
    while not stopped.is_set():
        started = time.monotonic()
        try:
            result = tick()
            write_cache(HEARTBEAT, {'observed_at': int(time.time()), **result,
                                   'error': 'MATCHING_PARTIAL_FAILURE' if result['failures'] else None}, 90)
        except SQLAlchemyError as error:
            log.warning('Matching account directory unavailable (%s)', type(error).__name__)
            write_cache(HEARTBEAT, {'observed_at': int(time.time()), 'error': type(error).__name__}, 90)
        stopped.wait(max(1, 15 - (time.monotonic() - started)))


if __name__ == '__main__':
    main()
