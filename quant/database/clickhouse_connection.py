"""Lazy, bounded ClickHouse connections; never connect during import."""
import os
import re
import threading

_client = None
_lock = threading.Lock()


def get_clickhouse_client():
    global _client
    with _lock:
        if _client is None:
            import clickhouse_connect
            database = os.getenv('CLICKHOUSE_DATABASE', 'alpha_market')
            if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', database):
                raise ValueError('Invalid ClickHouse database name')
            _client = clickhouse_connect.get_client(
                host=os.getenv('CLICKHOUSE_HOST', 'clickhouse'),
                port=int(os.getenv('CLICKHOUSE_PORT', '8123')),
                username=os.getenv('CLICKHOUSE_USER', 'default'),
                password=os.getenv('CLICKHOUSE_PASSWORD', ''),
                database=database,
                secure=os.getenv('CLICKHOUSE_SECURE', 'false').lower() == 'true',
                connect_timeout=int(os.getenv('CLICKHOUSE_CONNECT_TIMEOUT', '5')),
                send_receive_timeout=int(os.getenv('CLICKHOUSE_SEND_RECEIVE_TIMEOUT', '30')),
                autogenerate_session_id=False,
                http_proxy=os.getenv('CLICKHOUSE_HTTP_PROXY') or None,
                https_proxy=os.getenv('CLICKHOUSE_HTTPS_PROXY') or None,
            )
        return _client
