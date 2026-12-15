"""GBrain native memory verbs on a source-scoped Streamable HTTP MCP session."""
import json
import hashlib
from threading import Lock
from email.utils import parsedate_to_datetime
import os
import time
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import requests


SOURCE = 'default'
PROTOCOL = '2025-03-26'
MAX_RESPONSE = 1024 * 1024
RECALL_BUDGET = 8192
RECALL_WINDOW = 1


def recall_arguments(arguments):
    """Only semantic queries use the evidence budget; entity-only inventory
    and withdrawal checks must not lose records to the delivery budget."""
    args = dict(arguments or {})
    if isinstance(args.get('query'), str) and args['query'].strip():
        args.setdefault('return_unit', 'window')
        args.setdefault('return_window', RECALL_WINDOW)
        args.setdefault('budget_tokens', RECALL_BUDGET)
        args.setdefault('budget_policy', 'query_first')
    return args


class MemoryUnavailable(ValueError):
    pass


class MemoryRateLimited(MemoryUnavailable):
    def __init__(self, retry_after):
        super().__init__('GBRAIN_RATE_LIMITED')
        self.retry_after = retry_after


# One short-lived grant per process. Changing a credential, endpoint or scope invalidates reuse.
_grant_lock = Lock()
_grant = None
_cooldown = None


def _rate_limit(response, key):
    global _cooldown
    if response.status_code != 429:
        return
    hint = response.headers.get('Retry-After', '').strip()
    try:
        seconds = int(hint) if hint.isdecimal() else int(parsedate_to_datetime(hint).timestamp() - time.time()) + 1
    except (ValueError, TypeError, OverflowError):
        seconds = 60
    seconds = max(1, seconds)
    _cooldown = (key, time.monotonic() + seconds)
    raise MemoryRateLimited(seconds)


def _access_token(session, key, token_url, client_id, secret, scope, timeout, deadline):
    global _grant
    with _grant_lock:
        now = time.monotonic()
        if _cooldown and _cooldown[0] == key and _cooldown[1] > now:
            raise MemoryRateLimited(int(_cooldown[1] - now) + 1)
        if _grant and _grant[0] == key and now < _grant[1]:
            return _grant[2]
        remaining = min(timeout, deadline - now)
        if remaining <= 0:
            raise MemoryUnavailable('GBRAIN_RESPONSE_TIMED_OUT')
        with session.post(token_url, data={'grant_type': 'client_credentials', 'scope': scope},
                          auth=(client_id, secret), timeout=(min(4, remaining), min(8, remaining)), stream=True,
                          allow_redirects=False) as response:
            _rate_limit(response, key)
            if not 200 <= response.status_code < 300:
                raise MemoryUnavailable('GBRAIN_OAUTH_UNAVAILABLE')
            data = json.loads(_read(response, deadline))
        token = data.get('access_token') if isinstance(data, dict) else None
        if not isinstance(token, str) or not token or any(char.isspace() for char in token):
            raise MemoryUnavailable('GBRAIN_OAUTH_INVALID')
        ttl = str(data.get('expires_in', ''))
        if ttl.isdecimal() and int(ttl) > 30:
            _grant = (key, now + min(600, int(ttl) - 30), token)
        return token


def _invalidate_grant(key, token):
    global _grant
    with _grant_lock:
        if _grant and _grant[0] == key and _grant[2] == token:
            _grant = None


def committed_fact_receipt(result):
    """Keep the native fact identity and report embedding degradation explicitly."""
    source = result.get('source_id') or result.get('sourceId')
    fact_id = result.get('id')
    if (source not in (None, SOURCE) or result.get('state') != 'committed'
            or result.get('status') not in ('inserted', 'duplicate', 'superseded')
            or type(fact_id) not in (str, int) or not 0 < len(str(fact_id)) <= 100):
        raise MemoryUnavailable('GBRAIN_WRITE_NOT_COMMITTED')
    receipt = {'memory_id': str(fact_id), 'source_id': SOURCE, 'status': result['status']}
    if isinstance(result.get('degraded_dedup'), bool):
        receipt['degraded_dedup'] = result['degraded_dedup']
    if result.get('superseded_fact_id') is not None:
        receipt['superseded_fact_id'] = str(result['superseded_fact_id'])
    contested = result.get('contested')
    if isinstance(contested, dict) and isinstance(contested.get('proposal_ref'), str):
        receipt['conflict_proposal_ref'] = contested['proposal_ref']
    return receipt


def _configuration(values=None):
    get = os.getenv if values is None else values.get
    endpoint = get('GBRAIN_MCP_URL', '').strip()
    token_url = get('GBRAIN_OAUTH_TOKEN_URL', '').strip() or get('GBRAIN_TOKEN_URL', '').strip()
    client_id = get('GBRAIN_CLIENT_ID', '').strip()
    secret = get('GBRAIN_CLIENT_SECRET', '').strip()
    scope = get('GBRAIN_OAUTH_SCOPE', '').strip() or 'read'
    credential_file = get('GBRAIN_CREDENTIAL_FILE', '').strip()
    if credential_file:
        try:
            credential = json.loads(Path(credential_file).read_text(encoding='utf-8'))
            if credential.get('source_id') != SOURCE:
                raise ValueError('Unexpected source')
            client_id, secret = credential['client_id'], credential['client_secret']
            if not isinstance(client_id, str) or not isinstance(secret, str):
                raise ValueError('Invalid credential')
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            raise MemoryUnavailable('GBRAIN_CREDENTIAL_FILE_INVALID') from None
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
            body = _extract_error_body(result)
            if tool_name == 'forget':
                if body.get('code') == 'forget_requires_owner' or body.get('canonical') == 'forget_requires_owner':
                    raise MemoryUnavailable('GBRAIN_NATIVE_OWNER_REVIEW_REQUIRED')
                if body.get('code') == 'not_found':
                    return {'state': 'committed', 'expired': True, 'already_absent': True,
                            'id': (arguments or {}).get('fact_id', (arguments or {}).get('id')), 'confirmation': 'REMOTE_NOT_FOUND'}
            # Keep only stable, non-sensitive protocol classifications; never persist remote text or payload.
            if body.get('reason') == 'entity_not_entity':
                raise MemoryUnavailable('GBRAIN_ENTITY_NOT_ENTITY')
            code = body.get('code')
            if tool_name == 'get_page' and code == 'page_not_found':
                raise MemoryUnavailable('GBRAIN_NOT_FOUND')
            if code in ('permission_denied', 'scope_denied', 'invalid_params', 'not_found', 'page_body_segmented', 'revision_conflict'):
                raise MemoryUnavailable('GBRAIN_' + code.upper())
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
        if name in ('remember', 'forget', 'put_page', 'get_write_request') and 'write' not in scope.split():
            raise MemoryUnavailable('GBRAIN_WRITE_SCOPE_REQUIRED')
        values = os.environ if configuration is None else configuration
        timeout = int(values.get('GBRAIN_TIMEOUT_SECONDS') or '120')
        if not 1 <= timeout <= 300:
            raise MemoryUnavailable('GBRAIN_INVALID_TIMEOUT')
        deadline = time.monotonic() + timeout
        with requests.Session() as session:
            key = (endpoint, token_url, client_id, hashlib.sha256(secret.encode()).digest(), scope, source_id)
            token = _access_token(session, key, token_url, client_id, secret, scope, timeout, deadline)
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
                    _rate_limit(response, key)
                    if response.status_code == 401:
                        _invalidate_grant(key, token)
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
            args = recall_arguments(arguments) if name == 'recall' else dict(arguments or {})
            # The default GBrain forget tool binds the fact to the caller's source and rejects source_id.
            if name == 'forget' and source_id == SOURCE:
                args['fact_id'] = str(args.pop('id'))
            elif source_id is not None and name not in ('whoami', 'sources_list', 'get_write_request'):
                args['source_id'] = source_id
            return _tool_data(rpc('tools/call', {'name': name, 'arguments': args}), tool_name=name, arguments=args)
    except MemoryUnavailable:
        raise
    except (requests.RequestException, ValueError, UnicodeError):
        raise MemoryUnavailable('GBRAIN_TRANSPORT_UNAVAILABLE') from None

# Optional owner-provisioned, read-only native inventory, not an MCP visibility bypass.
# Upstream v0.60.411.0: facts, sources and persistence_requests.
def native_account_inventory(identities, mappings, other_macro_ids, *, include_withdrawals=False):
    from sqlalchemy import create_engine, text
    from sqlalchemy.exc import SQLAlchemyError
    from uuid import UUID
    url = os.getenv('GBRAIN_INVENTORY_DATABASE_URL', '').strip()
    incarnation = os.getenv('GBRAIN_INVENTORY_DEFAULT_INCARNATION', '').strip()
    if not url or not incarnation:
        raise MemoryUnavailable('GBRAIN_NATIVE_INVENTORY_NOT_CONFIGURED')
    try:
        incarnation = str(UUID(incarnation))
        engine = create_engine(url, pool_pre_ping=True, connect_args={'connect_timeout': 5,
            'options': '-c default_transaction_read_only=on -c statement_timeout=8000'})
    except (ValueError, SQLAlchemyError):
        raise MemoryUnavailable('GBRAIN_NATIVE_INVENTORY_CONFIG_INVALID') from None
    try:
        with engine.connect().execution_options(isolation_level='REPEATABLE READ') as conn:
            role = conn.execute(text("""
                SELECT current_setting('transaction_read_only')='on' AS readonly,
                       NOT rolsuper AND NOT rolbypassrls AS restricted,
                       NOT EXISTS (
                           SELECT 1 FROM (VALUES ('public.facts'),('public.sources'),('public.persistence_requests')) t(name)
                           WHERE has_table_privilege(current_user,t.name,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
                              OR has_any_column_privilege(current_user,t.name,'INSERT,UPDATE,REFERENCES')
                       ) AS no_write,
                       NOT row_security_active('public.facts') AND NOT row_security_active('public.sources')
                           AND NOT row_security_active('public.persistence_requests') AS complete_view
                FROM pg_roles WHERE rolname=current_user
            """)).mappings().one()
            if not all(role.values()):
                raise MemoryUnavailable('GBRAIN_NATIVE_INVENTORY_ROLE_INVALID')
            source = conn.execute(text("""
                SELECT incarnation::text FROM public.sources WHERE id='default' AND NOT archived
            """)).scalar_one_or_none()
            if source != incarnation:
                raise MemoryUnavailable('GBRAIN_NATIVE_INVENTORY_SOURCE_MISMATCH')
            retired_pin = os.getenv('GBRAIN_INVENTORY_RETIRED_INCARNATION', '').strip()
            retired_source = conn.execute(text("""
                SELECT incarnation::text FROM public.sources WHERE id='alpha-x-research-index'
            """)).scalar_one_or_none()
            retired_identity_verified = retired_source is None or bool(retired_pin and retired_source==retired_pin)
            dedicated = {identities['adaptive_entity'], identities['classic_entity']}
            retired = {identities['retired_index_entity']}
            macro = set(identities['ecosystem_entities'])
            ids = set()
            known = set()
            for item in mappings:
                entity = item['original_entity']
                if item['origin_family'] == 'ecosystem_macro':
                    if entity: macro.add(entity)
                elif item['origin_family'] == 'retired_research_index':
                    if entity: retired.add(entity)
                elif entity:
                    dedicated.add(entity)
                if item.get('remote_id') is not None:
                    ids.add(str(item['remote_id']))
                    if item.get('original_source') in (SOURCE,'alpha-x-research-index'):
                        known.add((item['original_source'],str(item['remote_id']),entity))
            args = {'dedicated': sorted(dedicated), 'retired': sorted(retired),
                    'macro': sorted(macro), 'ids': sorted(ids)}
            rows = conn.execute(text("""
                SELECT id::text AS id, source_id, entity_slug, source_markdown_slug, visibility
                FROM public.facts
                WHERE source_id IN ('default','alpha-x-research-index')
                  AND expired_at IS NULL AND (valid_until IS NULL OR valid_until>now())
                  AND (entity_slug=ANY(:dedicated) OR source_markdown_slug=ANY(:dedicated)
                    OR entity_slug=ANY(:retired) OR source_markdown_slug=ANY(:retired)
                    OR entity_slug=ANY(:macro) OR source_markdown_slug=ANY(:macro)
                    OR id::text=ANY(:ids))
            """), args).mappings().all()
            active, private, retired_active, unknown_macro = 0, 0, 0, 0
            owner_review = []
            for row in rows:
                slugs = {row['entity_slug'],row['source_markdown_slug']}
                if slugs & macro and not slugs & (dedicated|retired) and row['id'] not in ids:
                    if row['source_id']==SOURCE and row['id'] in other_macro_ids:
                        continue
                    unknown_macro += 1
                    continue
                active += row['source_id'] == SOURCE
                private += row['visibility'] == 'private'
                retired_active += row['source_id'] == 'alpha-x-research-index'
                identity = (row['source_id'],row['id'],row['entity_slug'])
                if row['visibility']=='private' and identity in known and row['id'] not in other_macro_ids and (
                        row['source_id']==SOURCE or retired_identity_verified):
                    owner_review.append({'source_id':row['source_id'],'fact_id':row['id'],
                                         'entity':row['entity_slug'],'status':'NATIVE_OWNER_REVIEW_REQUIRED'})
            pending = conn.execute(text("""
                SELECT count(*) FROM public.persistence_requests
                WHERE source_id IN ('default','alpha-x-research-index')
                  AND state IN ('queued','running','recovering')
                  AND (slug=ANY(:dedicated) OR slug=ANY(:retired) OR slug=ANY(:macro)
                    OR operation IN ('remember','forget','forget_fact'))
            """), args).scalar_one()
            report = {'default_active': active, 'private_active': private,
                      'retired_active': retired_active, 'unattributed_owner_facts': unknown_macro,
                      'pending_native_writes': pending,
                      'retired_identity_verified': retired_identity_verified,
                      'owner_review': sorted(owner_review,key=lambda row:(row['source_id'],row['fact_id']))}
            if include_withdrawals:
                # Only consume a real native committed owner withdrawal and its
                # existing fact identity; absence, TTL and supersession aren't proof.
                proofs = conn.execute(text("""
                    SELECT DISTINCT ON (f.id) f.id::text AS id, f.source_id, f.entity_slug,
                           r.request_id::text AS request_id
                    FROM public.facts f
                    JOIN public.sources s ON s.id=f.source_id
                    JOIN public.persistence_requests r ON r.source_id=f.source_id
                        AND r.source_incarnation=s.incarnation
                        AND r.slug=COALESCE(f.source_markdown_slug,f.entity_slug,'memory/unattributed')
                        AND r.outcome->>'id'=f.id::text
                    WHERE f.id::text=ANY(:ids) AND f.source_id IN ('default','alpha-x-research-index')
                      AND f.expired_at IS NOT NULL
                      AND r.principal_kind='local_cli'
                      AND r.operation IN ('forget','forget_fact') AND r.state='committed'
                      AND r.outcome->>'expired'='true'
                    ORDER BY f.id,r.completed_at DESC,r.request_id
                """),args).mappings().all()
                report['withdrawals'] = [dict(row) for row in proofs
                    if (row['source_id'],row['id'],row['entity_slug']) in known
                    and (row['source_id']==SOURCE or retired_identity_verified)]
            return report
    except SQLAlchemyError:
        raise MemoryUnavailable('GBRAIN_NATIVE_INVENTORY_UNAVAILABLE') from None
    finally:
        engine.dispose()
