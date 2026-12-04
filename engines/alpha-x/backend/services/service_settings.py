"""Saved service connections, adapted from the Alpha-X workspace settings contract."""
import os
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit, quote, unquote

from dotenv import dotenv_values, set_key
from fastapi import HTTPException
from sqlalchemy.engine import make_url


_SETTINGS_LOCK = threading.Lock()
_SERVICE_KEYS = {
    'clickhouse': {'host':'CLICKHOUSE_HOST', 'port':'CLICKHOUSE_PORT', 'database':'CLICKHOUSE_DATABASE',
                   'user':'CLICKHOUSE_USER', 'password':'CLICKHOUSE_PASSWORD', 'secure':'CLICKHOUSE_SECURE'},
    'gbrain': {'endpoint':'GBRAIN_MCP_URL', 'token_url':'GBRAIN_OAUTH_TOKEN_URL', 'client_id':'GBRAIN_CLIENT_ID',
               'client_secret':'GBRAIN_CLIENT_SECRET','timeout':'GBRAIN_TIMEOUT_SECONDS'},
    'features': {'memory_enabled':'GBRAIN_ENABLED','adaptive_memory_enabled':'ADAPTIVE_MEMORY_ENABLED'},
}
_SECRET_FIELDS = {'password', 'client_secret'}

def settings_env_path():
    path = os.getenv('QUANT_SETTINGS_ENV_FILE', '').strip()
    return Path(path) if path and Path(path).is_absolute() else None

def settings_environment():
    values = dict(os.environ)
    path = settings_env_path()
    if path is not None and path.is_file():
        values.update({k:v for k,v in dotenv_values(path, interpolate=False).items() if v is not None})
    return values

def settings_public(values):
    pg = make_url(values.get('DATABASE_URL') or 'postgresql://localhost/alpha_arena')
    rd = urlsplit(values.get('REDIS_URL') or 'redis://localhost:6379/0')
    result = {
        'postgresql': {'host':pg.host or '', 'port':pg.port or 5432, 'database':pg.database or '',
                       'user':pg.username or '', 'password_configured':bool(pg.password)},
        'redis': {'host':rd.hostname or '', 'port':rd.port or 6379, 'database':rd.path.lstrip('/') or '0',
                  'user':unquote(rd.username or ''), 'password_configured':bool(rd.password), 'secure':rd.scheme == 'rediss'},
    }
    defaults = {'CLICKHOUSE_HOST':'clickhouse', 'CLICKHOUSE_PORT':'8123', 'CLICKHOUSE_DATABASE':'alpha_market',
                'CLICKHOUSE_USER':'default', 'GBRAIN_CLIENT_ID':'','GBRAIN_TIMEOUT_SECONDS':'120'}
    for service, keys in _SERVICE_KEYS.items():
        result[service] = {}
        for field, key in keys.items():
            value = values.get(key) or (values.get('GBRAIN_TOKEN_URL') if key == 'GBRAIN_OAUTH_TOKEN_URL' else None) or defaults.get(key, '')
            if field in _SECRET_FIELDS:
                result[service][field+'_configured'] = bool(value or (service=='gbrain' and values.get('GBRAIN_CREDENTIAL_FILE')))
            elif field in ('secure','memory_enabled','adaptive_memory_enabled'):
                result[service][field] = str(value).lower() in ('true','1','yes','on') if field != 'secure' else str(value).lower() == 'true'
            elif field in ('port','timeout'):
                result[service][field] = int(value)
            elif service == 'gbrain' and field in {'endpoint','token_url'}:
                parsed = urlsplit(value)
                result[service][field] = value if not (parsed.username or parsed.password or parsed.query or parsed.fragment) else ''
            else:
                result[service][field] = value
    return result

def settings_changes(groups, values):
    changes = {}
    allowed = {'postgresql': {'host','port','database','user','password'},
               'redis': {'host','port','database','user','password','secure'},
               **{k:set(v) for k,v in _SERVICE_KEYS.items()}}
    for service, fields in groups.items():
        if service not in allowed or not isinstance(fields, dict) or set(fields)-allowed[service]:
            raise HTTPException(422, '不支持的配置项')
        for field, value in fields.items():
            if field in ('secure','memory_enabled','adaptive_memory_enabled'):
                if not isinstance(value, bool):
                    raise HTTPException(422, '开关必须为布尔值')
            elif field in ('port','timeout'):
                if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= (300 if field == 'timeout' else 65535):
                    raise HTTPException(422, '端口或超时超出范围')
            elif not isinstance(value, str) or len(value) > 2048 or any(c in value for c in ('\n','\r','\0')):
                raise HTTPException(422, '配置格式不正确')
        if 'host' in fields and (not fields['host'] or any(c.isspace() or c in '/?#@' for c in fields['host'])):
            raise HTTPException(422, 'Invalid service host')
        if service == 'postgresql':
            url = make_url(values.get('DATABASE_URL') or 'postgresql://localhost/alpha_arena')
            parts = {('username' if k == 'user' else k):v for k,v in fields.items() if k != 'password' or v}
            if any(not parts[k] for k in ('host','database') if k in parts):
                raise HTTPException(422, '主机和数据库不能为空')
            changes['DATABASE_URL'] = url.set(**parts).render_as_string(hide_password=False)
        elif service == 'redis':
            old = urlsplit(values.get('REDIS_URL') or 'redis://localhost:6379/0')
            merged = {**settings_public(values)['redis'], **fields}
            if not merged['host'] or not merged['database'].isdigit():
                raise HTTPException(422, 'Redis 主机或数据库编号不正确')
            password = fields.get('password') or unquote(old.password or '')
            user = quote(merged['user'], safe='')
            auth = (user + ':' + quote(password, safe='') + '@') if user or password else ''
            host = merged['host']
            if ':' in host and not host.startswith('['): host = '[' + host + ']'
            changes['REDIS_URL'] = urlunsplit(('rediss' if merged['secure'] else 'redis',
                auth + host + ':' + str(merged['port']), '/' + merged['database'], old.query, ''))
        else:
            for field, value in fields.items():
                if field in _SECRET_FIELDS and not value: continue
                if service == 'gbrain' and field in {'endpoint','token_url'}:
                    url = urlsplit(value)
                    hosts = {'localhost','127.0.0.1','::1', *[host.strip().lower() for host in values.get('GBRAIN_HTTP_ALLOWED_HOSTS','').split(',')]}
                    if not url.hostname or url.username or url.password or url.query or url.fragment or not (url.scheme == 'https' or (url.scheme == 'http' and url.hostname in hosts)):
                        raise HTTPException(422, 'Invalid GBrain endpoint')
                changes[_SERVICE_KEYS[service][field]] = str(value).lower() if isinstance(value, bool) else str(value)
    return changes

def writer_compatibility(values):
    keys = ('QUANT_COLLECTION_WRITE_DATABASE_URL','QUANT_FACTOR_WRITE_DATABASE_URL',
            'QUANT_STRATEGY_WRITE_DATABASE_URL','QUANT_TRADING_WRITE_DATABASE_URL',
            'QUANT_MEMORY_WRITE_DATABASE_URL','QUANT_NEWS_WRITE_DATABASE_URL','QUANT_SIGNAL_WRITE_DATABASE_URL')
    def location(raw):
        url = make_url(raw)
        return (url.get_backend_name(), url.host, url.port or 5432, url.database)
    from sqlalchemy.exc import ArgumentError
    def configured(raw):
        try:
            return location(raw) if raw else None
        except (ArgumentError, ValueError):
            return None
    primary = configured(values.get('DATABASE_URL'))
    return {key: ('sameConfiguredLocation' if primary and key=='QUANT_MEMORY_WRITE_DATABASE_URL' and values.get(key)=='@primary'
                  else 'notConfigured' if not values.get(key) else 'unknown' if not configured(values[key])
                  else 'sameConfiguredLocation' if configured(values[key]) == primary else 'differentConfiguredLocation')
            for key in keys}


def read_service_settings():
    path = settings_env_path()
    values = settings_environment()
    keys = {'DATABASE_URL','REDIS_URL', *[key for fields in _SERVICE_KEYS.values() for key in fields.values()]}
    return {'config': settings_public(values), 'writer_compatibility': writer_compatibility(values),
            'pending_restart': any(values.get(key,'') != os.getenv(key,'') for key in keys),
            'editable': bool(path is not None and path.is_file() and os.access(path, os.W_OK)
                             and os.access(path.parent, os.W_OK))}


def save_service_settings(config):
    with _SETTINGS_LOCK:
        path = settings_env_path()
        if not read_service_settings()['editable']:
            raise HTTPException(409, 'Settings file is not editable')
        try:
            changes = settings_changes(config, settings_environment())
        except ValueError:
            raise HTTPException(422, "Invalid service settings") from None
        if not changes:
            return read_service_settings()
        temp_name = None
        try:
            with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
                temp_name = temp.name
                temp.write(path.read_bytes())
            for key, value in changes.items():
                set_key(temp_name, key, value, quote_mode='always')
            os.chmod(temp_name, 0o600)
            os.replace(temp_name, path)
        except OSError:
            raise HTTPException(503, 'Unable to save service settings') from None
        finally:
            if temp_name:
                Path(temp_name).unlink(missing_ok=True)
        return read_service_settings()

def probe_service_settings(service, config):
    from sqlalchemy import create_engine, text
    from sqlalchemy.exc import SQLAlchemyError
    from clickhouse_connect import get_client
    from clickhouse_connect.driver.exceptions import ClickHouseError
    from redis import Redis
    from redis.exceptions import RedisError
    from services.gbrain_client import call_memory_tool, MemoryUnavailable

    values = settings_environment()
    try:
        if config:
            values.update(settings_changes({service: config}, values))
    except ValueError:
        raise HTTPException(422, 'Invalid service settings') from None
    started = time.monotonic()
    client = None
    try:
        if service == 'postgresql':
            client = create_engine(values['DATABASE_URL'], connect_args={'connect_timeout': 5})
            with client.connect() as connection, connection.begin():
                connection.execute(text('SET TRANSACTION READ ONLY'))
                connection.execute(text("SET LOCAL statement_timeout = '5000ms'"))
                version, size = connection.execute(text("SELECT current_setting('server_version'), pg_database_size(current_database())")).one()
                tables = connection.execute(text("SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') AND table_type='BASE TABLE'")).scalar_one()
            details = {'version': version, 'bytes': size, 'tables': tables}
        elif service == 'clickhouse':
            client = get_client(host=values['CLICKHOUSE_HOST'], port=int(values.get('CLICKHOUSE_PORT','8123')),
                database=values.get('CLICKHOUSE_DATABASE','alpha_market'), username=values.get('CLICKHOUSE_USER','default'),
                password=values.get('CLICKHOUSE_PASSWORD',''), secure=values.get('CLICKHOUSE_SECURE','false').lower()=='true',
                connect_timeout=5, send_receive_timeout=10, autogenerate_session_id=False)
            version = client.query('SELECT version()', settings={'readonly':1}).first_row[0]
            size = client.query('SELECT sum(bytes_on_disk) FROM system.parts WHERE active AND database = currentDatabase()',settings={'readonly':1}).first_row[0]
            tables = client.query('SELECT count() FROM system.tables WHERE database = currentDatabase()',settings={'readonly':1}).first_row[0]
            details = {'version':version,'bytes':int(size or 0),'tables':tables}
        elif service == 'redis':
            client = Redis.from_url(values['REDIS_URL'], socket_timeout=5, socket_connect_timeout=5)
            client.ping()
            info = client.info()
            details = {'version':info.get('redis_version'),'bytes':info.get('used_memory'),
                       'max_bytes':info.get('maxmemory') or None,'keys':client.dbsize()}
        elif service == 'gbrain':
            details = call_memory_tool(None, {}, configuration=values)
        else:
            raise HTTPException(404, 'Unknown service')
        return {'status':'connected', 'latency_ms':round((time.monotonic()-started)*1000), **details}
    except (SQLAlchemyError, ClickHouseError, RedisError, MemoryUnavailable, OSError, ValueError, KeyError):
        return {'status':'unavailable'}
    finally:
        if client is not None:
            if service == 'postgresql':
                client.dispose()
            else:
                client.close()
