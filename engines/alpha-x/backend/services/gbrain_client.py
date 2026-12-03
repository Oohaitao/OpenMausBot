"""GBrain native memory verbs on a source-scoped Streamable HTTP MCP session."""
import json
import os
import time
from urllib.parse import urlsplit
from uuid import uuid4

import requests


SOURCE = 'default'
PROTOCOL = '2025-03-26'
MAX_RESPONSE = 1024 * 1024


class MemoryUnavailable(ValueError):
    pass


def _configuration(values=None):
    get = os.getenv if values is None else values.get
    endpoint = get('GBRAIN_MCP_URL', '').strip()
    token_url = get('GBRAIN_OAUTH_TOKEN_URL', '').strip() or get('GBRAIN_TOKEN_URL', '').strip()
    client_id = get('GBRAIN_CLIENT_ID', '').strip()
    secret = get('GBRAIN_CLIENT_SECRET', '').strip()
    scope = get('GBRAIN_OAUTH_SCOPE', '').strip() or 'read'
    if not all((endpoint, token_url, client_id, secret)):
        raise MemoryUnavailable('GBRAIN_NOT_CONFIGURED')
    hosts = {'localhost', '127.0.0.1', '::1'}
    hosts.update(host.strip().lower() for host in get('GBRAIN_HTTP_ALLOWED_HOSTS', '').split(','))
    for url in (endpoint, token_url):
        parsed = urlsplit(url)
        if not parsed.hostname or parsed.username or parsed.password or parsed.fragment:
            raise MemoryUnavailable('GBRAIN_INVALID_URL')
        if not (parsed.scheme == 'https' or (parsed.scheme == 'http' and parsed.hostname in hosts)):
            raise MemoryUnavailable('GBRAIN_HTTPS_REQUIRED')
    return endpoint, token_url, client_id, secret, scope


def _read(response, deadline):
    chunks = bytearray()
    for chunk in response.iter_content(16_384):
        if time.monotonic() >= deadline:
            raise MemoryUnavailable('GBRAIN_RESPONSE_TIMED_OUT')
        chunks.extend(chunk)
        if len(chunks) > MAX_RESPONSE:
            raise MemoryUnavailable('GBRAIN_RESPONSE_TOO_LARGE')
    return chunks.decode('utf-8')


def _rpc_body(response, request_id, deadline):
    if 'text/event-stream' not in response.headers.get('Content-Type', ''):
        return json.loads(_read(response, deadline))
    pending, size = [], 0
    for raw in response.iter_lines(chunk_size=512):
        size += len(raw) + 1
        if size > MAX_RESPONSE:
            raise MemoryUnavailable('GBRAIN_RESPONSE_TOO_LARGE')
        if time.monotonic() >= deadline:
            raise MemoryUnavailable('GBRAIN_RESPONSE_TIMED_OUT')
        if raw.startswith(b'data:'):
            pending.append(raw[5:].lstrip())
        elif not raw and pending:
            value = json.loads(b'\n'.join(pending))
            pending.clear()
            if isinstance(value, dict) and value.get('id') == request_id:
                return value
    if pending:
        return json.loads(b'\n'.join(pending))
    return None


def _extract_error_body(result):
    if not isinstance(result, dict):
        return {}
    body = result.get('structuredContent')
    if isinstance(body, dict):
        return body
    if isinstance(result.get('content'), list):
        part = next((item for item in result['content'] if isinstance(item, dict)
                     and item.get('type') == 'text' and isinstance(item.get('text'), str)), None)
        if part is not None:
            try:
                parsed = json.loads(part['text'])
                if isinstance(parsed, dict):
                    return parsed
            except ValueError:
                pass
    return {}


def _tool_data(result, *, tool_name=None, arguments=None):
    for _ in range(5):
        if not isinstance(result, dict):
            break
        if result.get('isError'):
            if tool_name == 'forget':
                body = _extract_error_body(result)
                if body.get('code') == 'not_found':
                    return {'state': 'committed', 'expired': True, 'already_absent': True,
                            'id': (arguments or {}).get('id'), 'confirmation': 'REMOTE_NOT_FOUND'}
            raise MemoryUnavailable('GBRAIN_TOOL_FAILED')
        if 'structuredContent' in result:
            result = result['structuredContent']
        elif 'result' in result:
            result = result['result']
        elif isinstance(result.get('content'), list):
            part = next((item for item in result['content'] if isinstance(item, dict)
                         and item.get('type') == 'text' and isinstance(item.get('text'), str)), None)
            if part is None:
                break
            result = json.loads(part['text'])
        else:
            return result
    raise MemoryUnavailable('GBRAIN_TOOL_REPLY_INVALID')


def call_memory_tool(name, arguments, *, configuration=None, source_id=SOURCE):
    try:
        endpoint, token_url, client_id, secret, scope = _configuration(configuration)
        if name in ('remember', 'forget') and 'write' not in scope.split():
            raise MemoryUnavailable('GBRAIN_WRITE_SCOPE_REQUIRED')
        values = os.environ if configuration is None else configuration
        timeout = int(values.get('GBRAIN_TIMEOUT_SECONDS') or '20')
        if not 1 <= timeout <= 300:
            raise MemoryUnavailable('GBRAIN_INVALID_TIMEOUT')
        deadline = time.monotonic() + timeout
        with requests.Session() as session:
            with session.post(token_url, data={'grant_type': 'client_credentials', 'scope': scope},
                              auth=(client_id, secret), timeout=(min(4, timeout), min(8, timeout)), stream=True,
                              allow_redirects=False) as response:
                if not 200 <= response.status_code < 300:
                    raise MemoryUnavailable('GBRAIN_OAUTH_UNAVAILABLE')
                authorization = json.loads(_read(response, deadline))
            token = authorization.get('access_token') if isinstance(authorization, dict) else None
            if not isinstance(token, str) or not token or any(char.isspace() for char in token):
                raise MemoryUnavailable('GBRAIN_OAUTH_INVALID')
            headers = {'Authorization': f'Bearer {token}', 'Accept': 'application/json, text/event-stream',
                       'MCP-Protocol-Version': PROTOCOL}

            def rpc(method, params, *, notification=False):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise MemoryUnavailable('GBRAIN_RESPONSE_TIMED_OUT')
                request_id = str(uuid4())
                payload = {'jsonrpc': '2.0', 'method': method, 'params': params}
                if not notification:
                    payload['id'] = request_id
                with session.post(endpoint, json=payload, headers=headers, timeout=(min(4, remaining), remaining),
                                  stream=True, allow_redirects=False) as response:
                    if not 200 <= response.status_code < 300:
                        raise MemoryUnavailable('GBRAIN_MCP_UNAVAILABLE')
                    if response.headers.get('Mcp-Session-Id'):
                        headers['Mcp-Session-Id'] = response.headers['Mcp-Session-Id']
                    if notification:
                        return None
                    body = _rpc_body(response, request_id, deadline)
                    if not isinstance(body, dict) or body.get('id') != request_id or 'error' in body:
                        raise MemoryUnavailable('GBRAIN_RPC_INVALID')
                    return body.get('result')

            initialized = rpc('initialize', {'protocolVersion': PROTOCOL, 'capabilities': {},
                              'clientInfo': {'name': 'OpenMausBot Alpha-X', 'version': '1'}})
            if not isinstance(initialized, dict) or not isinstance(initialized.get('protocolVersion'), str):
                raise MemoryUnavailable('GBRAIN_INITIALIZE_INVALID')
            headers['MCP-Protocol-Version'] = initialized['protocolVersion']
            rpc('notifications/initialized', {}, notification=True)
            if name is None:
                tools = []
                cursor = None
                while len(tools) < 1000:
                    listing = rpc('tools/list', {'cursor': cursor} if cursor else {})
                    if not isinstance(listing, dict) or not isinstance(listing.get('tools'), list):
                        raise MemoryUnavailable('GBRAIN_TOOL_REPLY_INVALID')
                    tools.extend(tool['name'] for tool in listing['tools'] if isinstance(tool, dict) and isinstance(tool.get('name'), str))
                    cursor = listing.get('nextCursor')
                    if not isinstance(cursor, str) or not cursor:
                        cursor = None
                        break
                names = sorted(set(tools))
                return {'tools': len(names), 'names': names, 'complete': cursor is None,
                        'protocol': initialized['protocolVersion']}
            args = dict(arguments or {})
            if source_id is not None and name not in ('whoami', 'sources_list'):
                args['source_id'] = source_id
            return _tool_data(rpc('tools/call', {'name': name, 'arguments': args}), tool_name=name, arguments=args)
    except MemoryUnavailable:
        raise
    except (requests.RequestException, ValueError, UnicodeError):
        raise MemoryUnavailable('GBRAIN_TRANSPORT_UNAVAILABLE') from None
