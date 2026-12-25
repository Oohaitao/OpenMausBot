"""Translate Hyper Insight wallet events into the existing signal event log."""
import json
import logging
import os
import time
from datetime import datetime, timezone
from urllib.parse import urlencode

from sqlalchemy import text
from websocket import WebSocketTimeoutException, create_connection

from services.canonical_market.realtime_cache import read_cache, write_cache
from services.evidence_hash import digest
from services.signal_workbench import _lock_catalog, write_engine


logger = logging.getLogger(__name__)
STATUS_KEY = 'quant:worker:signal:wallet'
ENDPOINT = 'wss://hyper.akooi.com/ws/events'


def wallet_status():
    return read_cache(STATUS_KEY) or {'state': 'unknown'}


def _record_wallet_event(event):
    address = event.get('address')
    event_type = event.get('event_type')
    timestamp = event.get('timestamp')
    if (event.get('version') != 1 or not isinstance(address, str)
            or not isinstance(event_type, str) or not event_type or len(event_type) > 80
            or type(timestamp) is not int or not 0 < timestamp <= int(time.time() * 1000) + 60_000):
        return None
    address = address.strip().lower()
    when = datetime.fromtimestamp(timestamp / 1000, timezone.utc).replace(tzinfo=None)
    symbol = event.get('symbol')
    symbol = symbol.strip().upper()[:20] if isinstance(symbol, str) and symbol.strip() else 'WALLET'
    detail = event.get('detail')
    tx_hash = detail.get('hash') if isinstance(detail, dict) else None
    evidence = {key: event.get(key) for key in ('event_level', 'tier', 'summary', 'detail')}
    evidence.update({'source': 'hyper_insight', 'source_type': 'wallet_tracking', 'trigger_type': 'wallet_signal',
                     'address': address, 'event_type': event_type, 'event_timestamp': timestamp,
                     'event_key': digest([address, event_type, timestamp, tx_hash])})
    serialized = json.dumps(evidence, ensure_ascii=False, allow_nan=False)
    with write_engine().begin() as connection:
        _lock_catalog(connection)
        pools = connection.execute(text('''
            SELECT id, source_config FROM signal_pools
            WHERE is_deleted IS NOT TRUE AND enabled IS TRUE AND source_type = 'wallet_tracking'
              AND COALESCE(exchange, 'hyperliquid') = 'hyperliquid'
        ''')).all()
        for pool in pools:
            try:
                config = json.loads(pool.source_config or '{}')
            except (TypeError, ValueError):
                continue
            if not isinstance(config, dict):
                continue
            addresses = config.get('addresses')
            event_types = config.get('event_types')
            if not isinstance(addresses, list) or address not in {
                item.strip().lower() for item in addresses if isinstance(item, str)
            }:
                continue
            if isinstance(event_types, list) and event_types and event_type not in event_types and not (
                event_type == 'position_change' and 'fill' in event_types
            ):
                continue
            connection.execute(text('''
                INSERT INTO signal_trigger_logs (pool_id, symbol, trigger_value, triggered_at)
                SELECT :pool, :symbol, :payload, :when
                WHERE NOT EXISTS (
                    SELECT 1 FROM signal_trigger_logs WHERE pool_id = :pool AND triggered_at = :when
                       AND POSITION(:event_key IN trigger_value) > 0
                )
            '''), {'pool': pool.id, 'symbol': symbol, 'payload': serialized, 'when': when,
                   'event_key': evidence['event_key']})
    return timestamp // 1000


def watch_wallet_events(stop):
    enabled = os.getenv('QUANT_WALLET_TRACKING_ENABLED', 'false').strip().lower() == 'true'
    if not enabled:
        while not stop.is_set():
            write_cache(STATUS_KEY, {'state': 'disabled'}, 120)
            stop.wait(60)
        return
    token = os.getenv('QUANT_WALLET_TRACKING_TOKEN', '').strip()
    if not token:
        while not stop.is_set():
            write_cache(STATUS_KEY, {'state': 'waiting_for_token'}, 120)
            stop.wait(60)
        return
    delay = 1
    last_event = None
    while not stop.is_set():
        socket = None
        try:
            write_cache(STATUS_KEY, {'state': 'connecting', 'last_event_at': last_event}, 120)
            socket = create_connection(ENDPOINT + '?' + urlencode({'token': token}), timeout=15, redirect_limit=0)
            delay = 1
            while not stop.is_set():
                write_cache(STATUS_KEY, {'state': 'connected', 'last_event_at': last_event}, 120)
                try:
                    raw = socket.recv()
                except WebSocketTimeoutException:
                    socket.ping()
                    continue
                if not raw:
                    raise ConnectionError('Wallet event stream closed')
                if len(raw) > 131_072:
                    continue
                try:
                    event = json.loads(raw)
                    if not isinstance(event, dict):
                        continue
                    if event.get('type') == 'ping':
                        socket.send('{"type":"pong"}')
                        continue
                    if event.get('type') == 'error':
                        raise ConnectionError('Wallet provider returned an error')
                    last_event = _record_wallet_event(event) or last_event
                except (TypeError, ValueError, OverflowError):
                    logger.warning('Wallet event format is invalid')
        except Exception as error:
            logger.warning('Wallet stream unavailable: %s', type(error).__name__)
            write_cache(STATUS_KEY, {'state': 'unavailable', 'last_event_at': last_event}, 120)
        finally:
            if socket is not None:
                socket.close(timeout=1)
        stop.wait(delay)
        delay = min(delay * 2, 60)
