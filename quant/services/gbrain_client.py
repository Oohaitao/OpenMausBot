"""GBrain native memory client over the private-network internal direct HTTP/JSON API.

Eliminates internal OAuth token exchange, MCP JSON-RPC ceremony, hidden-tool
unlocking, and text-fence unwrapping. Connects over private-network HTTP
(`GBRAIN_INTERNAL_URL` — loopback, RFC1918 LAN, CGNAT/Tailscale, IPv6 ULA/link-local,
`*.local`, or internal container hostnames; public IPs/domains are refused) or an
optional local Unix domain socket (`GBRAIN_INTERNAL_SOCKET`).
"""
import http.client
import ipaddress
import json
import os
import re
import socket
import time
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import requests


SOURCE = 'default'
MAX_RESPONSE = 2 * 1024 * 1024
RECALL_BUDGET = 8192
RECALL_WINDOW = 1

_PRIVATE_V4_NETS = (
    ipaddress.ip_network('127.0.0.0/8'),
    ipaddress.ip_network('10.0.0.0/8'),
    ipaddress.ip_network('172.16.0.0/12'),
    ipaddress.ip_network('192.168.0.0/16'),
    ipaddress.ip_network('100.64.0.0/10'),
)
_PRIVATE_V6_NETS = (
    ipaddress.ip_network('::1/128'),
    ipaddress.ip_network('fc00::/7'),
    ipaddress.ip_network('fe80::/10'),
)
_SINGLE_LABEL_HOST_RE = re.compile(r'^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$', re.IGNORECASE)
_LOCAL_DOMAIN_RE = re.compile(r'^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:local|internal)$', re.IGNORECASE)

_AGENT_PRIVATE_RE = re.compile(r'^openmausbot-self-', re.IGNORECASE)
# Read-only compatibility guard for historical private facts already persisted in GBrain
# (e.g. 48 active alpha-adaptive-account-* facts). Do not narrow or remove without dual-read migration.
LEGACY_PRIVATE_ENTITY_PATTERNS = re.compile(
    r'(?:^|[/-])account-(\d+)(?:/|$)|^quant/equity/owner-(\d+)(?:/account-(\d+))?|^alpha-x-.*-owner-(\d+)$|^openmausbot-[a-f0-9]{28}$',
    re.IGNORECASE,
)
_ACCOUNT_PRIVATE_RE = LEGACY_PRIVATE_ENTITY_PATTERNS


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


def committed_fact_receipt(result):
    """Keep the native fact identity and report embedding/reconciliation metadata explicitly."""
    source = result.get('source_id') or result.get('sourceId')
    fact_id = result.get('id') if result.get('id') is not None else result.get('fact_id')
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
    if result.get('reconcile_action') in ('ADD', 'UPDATE', 'SUPERSEDE', 'NOOP'):
        receipt['reconcile_action'] = result['reconcile_action']
    if isinstance(result.get('superseded_ids'), list):
        receipt['superseded_ids'] = [str(v) for v in result['superseded_ids']]
    if isinstance(result.get('degraded_reconcile'), bool):
        receipt['degraded_reconcile'] = result['degraded_reconcile']
    return receipt


def is_allowed_internal_host(raw_host):
    """Allow loopback, RFC1918, CGNAT/Tailscale, IPv6 ULA/link-local, IPv4-mapped IPv6,
    *.local, *.internal (incl. host.docker.internal), and single-label container hostnames;
    refuse public IPs and public domains."""
    if not isinstance(raw_host, str):
        return False
    host = raw_host.strip().lower()
    if host.startswith('[') and host.endswith(']'):
        host = host[1:-1]
    host = host.rstrip('.')
    if not host:
        return False
    zone_stripped = host.split('%', 1)[0]
    try:
        ip = ipaddress.ip_address(zone_stripped)
    except ValueError:
        ip = None
    if ip is not None:
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        if ip.is_unspecified or ip.is_multicast:
            return False
        if isinstance(ip, ipaddress.IPv4Address):
            return any(ip in net for net in _PRIVATE_V4_NETS)
        return any(ip in net for net in _PRIVATE_V6_NETS)
    if host in ('localhost', 'host.docker.internal'):
        return True
    if _LOCAL_DOMAIN_RE.match(host):
        return True
    if '.' not in host and _SINGLE_LABEL_HOST_RE.match(host):
        return True
    return False


def is_allowed_internal_url(endpoint):
    if not isinstance(endpoint, str) or not endpoint.strip():
        return False
    parsed = urlsplit(endpoint.strip())
    if not parsed.hostname or parsed.username or parsed.password or parsed.fragment or parsed.query:
        return False
    if parsed.scheme not in ('http', 'https'):
        return False
    return is_allowed_internal_host(parsed.hostname)


def is_internal_configured(values=None):
    """Return True when either GBRAIN_INTERNAL_SOCKET or GBRAIN_INTERNAL_URL is set."""
    get = os.getenv if values is None else values.get
    return bool((get('GBRAIN_INTERNAL_SOCKET') or '').strip() or (get('GBRAIN_INTERNAL_URL') or '').strip())


def _configuration(values=None):
    get = os.getenv if values is None else values.get
    read_only = (get('GBRAIN_INTERNAL_READ_ONLY') or '').strip().lower() == 'true'
    socket_path = (get('GBRAIN_INTERNAL_SOCKET') or '').strip()
    if socket_path:
        if any(c in socket_path for c in ('\0', '\n', '\r')):
            raise MemoryUnavailable('GBRAIN_INVALID_URL')
        return ('unix_socket', socket_path, read_only)
    endpoint = (get('GBRAIN_INTERNAL_URL') or '').strip()
    if not endpoint:
        raise MemoryUnavailable('GBRAIN_NOT_CONFIGURED')
    parsed = urlsplit(endpoint)
    if not parsed.hostname or parsed.username or parsed.password or parsed.fragment or parsed.query:
        raise MemoryUnavailable('GBRAIN_INVALID_URL')
    if parsed.scheme not in ('http', 'https') or not is_allowed_internal_host(parsed.hostname):
        raise MemoryUnavailable('GBRAIN_PRIVATE_NETWORK_REQUIRED')
    return ('private_tcp', endpoint.rstrip('/'), read_only)


def _extract_account_id(entity):
    if not isinstance(entity, str):
        return None
    m = re.search(r'(?:^|[/-])account-(\d+)(?:/|$)', entity, re.IGNORECASE)
    return m.group(1) if m else None


def _is_agent_private(entity):
    return isinstance(entity, str) and bool(_AGENT_PRIVATE_RE.search(entity.strip()))


def _is_account_private(entity):
    return isinstance(entity, str) and bool(_ACCOUNT_PRIVATE_RE.search(entity.strip()))


def build_internal_scope(*, entity=None, visibility=None, source_id=SOURCE, account_id=None, subject_id=None, domain=None, peer_id=None):
    """Build the mandatory 5-dimension logical isolation scope envelope."""
    src = source_id or SOURCE
    ent = entity.strip() if isinstance(entity, str) and entity.strip() else None

    # Peer links are authored by verified host collaboration, never a Quant account or a public page.
    if ent and ent.lower().startswith("openmausbot-link-"):
        raise ValueError("GBRAIN_SCOPE_DENIED")
    if domain is not None:
        if domain not in ("agent_private", "account_private", "user_fact", "peer_relation", "shared_knowledge"):
            raise ValueError("GBRAIN_SCOPE_DENIED")
        if domain != "shared_knowledge" and (visibility == "world" or not (subject_id or ent)):
            raise ValueError("GBRAIN_SCOPE_DENIED")
        if domain == "peer_relation" and (not peer_id or peer_id == subject_id):
            raise ValueError("GBRAIN_SCOPE_DENIED")
        if domain == "shared_knowledge" and (visibility == "private" or _is_agent_private(ent) or _is_account_private(ent)):
            raise ValueError("GBRAIN_SCOPE_DENIED")
        vis = visibility or ('world' if domain == 'shared_knowledge' else 'private')
        scope = {'subject_id': subject_id or ent or 'quant', 'domain': domain, 'visibility': vis, 'source_id': src}
        if domain == 'account_private':
            scope['account_id'] = str(account_id or _extract_account_id(ent) or subject_id or ent or 'quant')
        if domain == 'peer_relation' and peer_id is not None:
            scope['peer_id'] = str(peer_id)
        if ent:
            scope['entity'] = ent
        return scope

    if _is_agent_private(ent):
        return {'subject_id': subject_id or ent, 'domain': 'agent_private', 'visibility': 'private', 'source_id': src, 'entity': ent}

    if visibility == 'private' and not (ent or subject_id or account_id):
        raise ValueError("GBRAIN_SCOPE_DENIED")
    if _is_account_private(ent) or visibility == 'private':
        acct = str(account_id or _extract_account_id(ent) or subject_id or ent or 'quant')
        scope = {'subject_id': subject_id or ent or f'account-{acct}', 'account_id': acct, 'domain': 'account_private', 'visibility': 'private', 'source_id': src}
        if ent:
            scope['entity'] = ent
        return scope

    scope = {'subject_id': subject_id or 'shared', 'domain': 'shared_knowledge', 'visibility': 'world', 'source_id': src}
    if ent:
        scope['entity'] = ent
    return scope


class _UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, socket_path, timeout):
        super().__init__('localhost', timeout=timeout)
        self._socket_path = socket_path

    def connect(self):
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self._socket_path)
        self.sock = sock


def _parse_retry_after(header_val):
    hint = (header_val or '').strip()
    try:
        seconds = int(hint) if hint.isdecimal() else int(parsedate_to_datetime(hint).timestamp() - time.time()) + 1
    except (ValueError, TypeError, OverflowError):
        seconds = 1
    return max(1, seconds)


def _http_request(transport, method, path, payload, timeout):
    kind, target, _read_only = transport
    raw_body = json.dumps(payload).encode('utf-8') if payload is not None else None
    headers = {
        'Accept': 'application/json',
        'X-Gbrain-Internal-Caller': 'openmausbot-quant',
    }
    if raw_body is not None:
        headers['Content-Type'] = 'application/json'

    if kind == 'unix_socket':
        conn = _UnixHTTPConnection(target, timeout=timeout)
        try:
            conn.request(method, path, body=raw_body, headers=headers)
            resp = conn.getresponse()
            data = resp.read(MAX_RESPONSE + 1)
            if len(data) > MAX_RESPONSE:
                raise MemoryUnavailable('GBRAIN_RESPONSE_TOO_LARGE')
            status = resp.status
            retry_after = resp.getheader('Retry-After')
            text = data.decode('utf-8')
        finally:
            conn.close()
    else:
        url = target + path
        deadline = time.monotonic() + timeout
        with requests.Session() as session:
            with session.request(
                method, url, data=raw_body, headers=headers,
                timeout=(min(4, timeout), timeout), stream=True, allow_redirects=False,
            ) as response:
                chunks = bytearray()
                for chunk in response.iter_content(16_384):
                    if time.monotonic() >= deadline:
                        raise MemoryUnavailable('GBRAIN_RESPONSE_TIMED_OUT')
                    chunks.extend(chunk)
                    if len(chunks) > MAX_RESPONSE:
                        raise MemoryUnavailable('GBRAIN_RESPONSE_TOO_LARGE')
                status = response.status_code
                retry_after = response.headers.get('Retry-After')
                text = chunks.decode('utf-8')

    if status == 429:
        raise MemoryRateLimited(_parse_retry_after(retry_after))

    try:
        decoded = json.loads(text)
    except ValueError:
        raise MemoryUnavailable('GBRAIN_TOOL_REPLY_INVALID') from None
    if not isinstance(decoded, dict):
        raise MemoryUnavailable('GBRAIN_TOOL_REPLY_INVALID')
    return status, decoded


def _handle_error_response(status, body, *, tool_name=None, arguments=None):
    code = body.get('code') or body.get('error')
    # A missing target cannot prove either ownership or withdrawal. Only the
    # committed response of the correct scope may report already_absent.
    if body.get('reason') == 'entity_not_entity':
        raise MemoryUnavailable('GBRAIN_ENTITY_NOT_ENTITY')
    if tool_name == 'get_page' and code == 'page_not_found':
        raise MemoryUnavailable('GBRAIN_NOT_FOUND')
    if code in ('permission_denied', 'scope_denied', 'invalid_params', 'not_found', 'page_body_segmented', 'revision_conflict', 'secret_in_write'):
        raise MemoryUnavailable('GBRAIN_' + code.upper())
    raise MemoryUnavailable('GBRAIN_TOOL_FAILED')


def _unwrap_internal_reply(status, body, *, tool_name=None, arguments=None):
    if 200 <= status < 300 and body.get('ok') is not False:
        return body
    return _handle_error_response(status, body, tool_name=tool_name, arguments=arguments)


def call_memory_tool(name, arguments, *, configuration=None, source_id=SOURCE):
    """Execute a native GBrain memory operation over the internal direct JSON API."""
    try:
        transport = _configuration(configuration)
        _kind, _target, read_only = transport
        if read_only and name not in (None, 'whoami', 'get_write_request', 'recall', 'get_page', 'list_pages',
                                      'index_memories', 'expand_memories', 'mental_model_get', 'mental_model_list',
                                      'consolidation_status', 'utility_stats', 'peer_profile_get', 'peer_profile_list',
                                      'dialectic_recall'):
            raise MemoryUnavailable('GBRAIN_WRITE_SCOPE_REQUIRED')
        values = os.environ if configuration is None else configuration
        timeout = int(values.get('GBRAIN_TIMEOUT_SECONDS') or '120')
        if not 1 <= timeout <= 300:
            raise MemoryUnavailable('GBRAIN_INVALID_TIMEOUT')

        if name is None:
            status, body = _http_request(transport, 'GET', '/internal/v1/health', None, timeout)
            data = _unwrap_internal_reply(status, body, tool_name=None)
            tools = data.get('supported_tools') if isinstance(data.get('supported_tools'), list) else []
            return {
                'tools': len(tools),
                'names': sorted(set(t for t in tools if isinstance(t, str))),
                'complete': True,
                'protocol': f"internal-v{data.get('api_version', 1)}",
                'transport': data.get('transport'),
                'degraded': bool(data.get('degraded')),
            }

        args = recall_arguments(arguments) if name == 'recall' else dict(arguments or {})
        effective_source = source_id or SOURCE
        explicit_scope = args.pop('scope', None) if isinstance(args.get('scope'), dict) else None

        if name == 'remember':
            entity = args.get('entity')
            visibility = args.get('visibility')
            scope = explicit_scope or build_internal_scope(entity=entity, visibility=visibility, source_id=effective_source)
            payload = {
                'scope': scope,
                'kind': 'fact',
                'request_id': args.get('request_id') or str(uuid4()),
                'fact': args.get('fact'),
                'provenance': args.get('provenance'),
                'visibility': scope['visibility'],
                'fact_kind': args.get('kind', 'belief'),
                'infer_entity': bool(args.get('infer_entity', False)),
                'content_origin': args.get('content_origin', 'inferred'),
            }
            if entity:
                payload['entity'] = entity
            for key in (
                'valid_from', 'ttl', 'replaces', 'session_id', 'ingested_at',
                'reconcile', 'trigger_cue', 'lesson_summary', 'memory_category', 'category',
                'require_three_elements', 'is_counterexample', 'evidence_strength', 'evidence_refs',
                'authority_category', 'authority_whitelist', 'parent_fact_ids', 'parent_slugs',
                'temporal_edges', 'topic', 'claim_metric', 'claim_value', 'claim_unit', 'claim_period',
            ):
                if args.get(key) is not None:
                    payload[key] = args[key]
            status, body = _http_request(transport, 'POST', '/internal/v1/memories/write', payload, timeout)
            return _unwrap_internal_reply(status, body, tool_name=name, arguments=args)

        if name == 'put_page':
            slug = args.get('slug')
            scope = explicit_scope or build_internal_scope(entity=slug, visibility=args.get('visibility'), source_id=effective_source)
            payload = {
                'scope': scope,
                'kind': 'document',
                'slug': slug,
                'visibility': scope['visibility'],
                'content': args.get('content'),
                'request_id': args.get('request_id') or str(uuid4()),
                'content_origin': args.get('content_origin', 'inferred'),
                'wait_ms': args.get('wait_ms', 30_000),
            }
            status, body = _http_request(transport, 'POST', '/internal/v1/memories/write', payload, timeout)
            return _unwrap_internal_reply(status, body, tool_name=name, arguments=args)

        if name == 'get_write_request':
            entity = args.get('entity')
            scope = explicit_scope or build_internal_scope(entity=entity, visibility=args.get('visibility'), source_id=effective_source)
            payload = {'scope': scope, 'request_id': args.get('request_id')}
            status, body = _http_request(transport, 'POST', '/internal/v1/memories/writes/check', payload, timeout)
            return _unwrap_internal_reply(status, body, tool_name=name, arguments=args)

        if name == 'forget':
            if args.get('slug') is not None:
                if 'fact_id' in args or 'id' in args:
                    raise MemoryUnavailable('GBRAIN_AMBIGUOUS_TARGET')
                scope = explicit_scope or build_internal_scope(entity=args['slug'], visibility=args.get('visibility'), source_id=effective_source)
                payload = dict(scope=scope, slug=args['slug'], request_id=args.get('request_id') or str(uuid4()), reason=args.get('reason') or 'withdrawn')
                status, body = _http_request(transport, 'POST', '/internal/v1/memories/withdraw', payload, timeout)
                result = _unwrap_internal_reply(status, body, tool_name=name, arguments=args)
                if (result.get('state') != 'committed' or result.get('expired') is not True
                        or result.get('slug') != args['slug'] or result.get('request_id') != payload['request_id']
                        or result.get('source_id') != scope['source_id'] or result.get('domain') != scope['domain']):
                    raise MemoryUnavailable('GBRAIN_DOCUMENT_WITHDRAW_UNCONFIRMED')
                return result
            fact_id = str(args.get('fact_id') if args.get('fact_id') is not None else args.get('id', ''))
            entity = args.get('entity')
            visibility = args.get('visibility')
            scope = explicit_scope or build_internal_scope(entity=entity, visibility=visibility, source_id=effective_source)
            payload = {
                'scope': scope,
                'fact_id': fact_id,
                'request_id': args.get('request_id') or str(uuid4()),
                'reason': args.get('reason') or 'withdrawn',
                'semantic_review': bool(args.get('semantic_review', False)),
            }
            status, body = _http_request(transport, 'POST', '/internal/v1/memories/withdraw', payload, timeout)
            return _unwrap_internal_reply(status, body, tool_name=name, arguments=args)

        if name == 'recall':
            entity = args.get('entity')
            visibility = args.get('visibility')
            scope = explicit_scope or build_internal_scope(entity=entity, visibility=visibility, source_id=effective_source)
            payload = {'scope': scope, **args}
            if isinstance(payload.get('query'), str) and payload['query'].strip():
                payload.setdefault('relational', True)
                payload.setdefault('crag', True)
            status, body = _http_request(transport, 'POST', '/internal/v1/memories/recall', payload, timeout)
            return _unwrap_internal_reply(status, body, tool_name=name, arguments=args)

        if name == 'get_page':
            slug = args.get('slug')
            scope = explicit_scope or build_internal_scope(entity=slug, visibility=args.get('visibility'), source_id=effective_source)
            payload = {'scope': scope, **args}
            status, body = _http_request(transport, 'POST', '/internal/v1/pages/get', payload, timeout)
            return _unwrap_internal_reply(status, body, tool_name=name, arguments=args)

        if name == 'list_pages':
            scope = explicit_scope or build_internal_scope(entity=args.get('slug_prefix'), visibility=args.get('visibility'), source_id=effective_source)
            payload = {'scope': scope, **args}
            status, body = _http_request(transport, 'POST', '/internal/v1/pages/list', payload, timeout)
            return _unwrap_internal_reply(status, body, tool_name=name, arguments=args)

        _PHASE2_PATHS = {
            'index_memories': '/internal/v1/memories/index',
            'expand_memories': '/internal/v1/memories/expand',
            'mental_model_get': '/internal/v1/mental-models/get',
            'mental_model_list': '/internal/v1/mental-models/list',
            'mental_model_refresh': '/internal/v1/mental-models/refresh',
            'consolidation_run': '/internal/v1/consolidation/run',
            'consolidation_status': '/internal/v1/consolidation/status',
            'utility_report': '/internal/v1/memories/utility/report',
            'utility_stats': '/internal/v1/memories/utility/stats',
            'consolidation_triage': '/internal/v1/consolidation/triage',
            'peer_profile_upsert': '/internal/v1/peers/profile/upsert',
            'peer_profile_get': '/internal/v1/peers/profile/get',
            'peer_profile_list': '/internal/v1/peers/profile/list',
            'dialectic_recall': '/internal/v1/memories/dialectic',
        }
        if name in _PHASE2_PATHS:
            entity = args.get('entity')
            scope = explicit_scope or build_internal_scope(entity=entity, visibility=args.get('visibility'), source_id=effective_source)
            payload = {'scope': scope, **args}
            status, body = _http_request(transport, 'POST', _PHASE2_PATHS[name], payload, timeout)
            return _unwrap_internal_reply(status, body, tool_name=name, arguments=args)

        if name == 'whoami':
            status, body = _http_request(transport, 'GET', '/internal/v1/health', None, timeout)
            data = _unwrap_internal_reply(status, body, tool_name=name)
            return {
                'transport': 'internal_direct',
                'source_id': effective_source,
                'scopes': ['read'] if read_only else ['read', 'write'],
                'version': data.get('version'),
            }

        # Allowlisted read-only ops bridge (e.g. sources_list, entity, context_pack, delta)
        scope = explicit_scope or build_internal_scope(source_id=effective_source)
        status, body = _http_request(transport, 'POST', '/internal/v1/ops/call', {
            'scope': scope,
            'operation': name,
            'arguments': args,
        }, timeout)
        data = _unwrap_internal_reply(status, body, tool_name=name, arguments=args)
        return data.get('result', data)
    except MemoryUnavailable:
        raise
    except (requests.RequestException, http.client.HTTPException, OSError, ValueError, UnicodeError):
        raise MemoryUnavailable('GBRAIN_TRANSPORT_UNAVAILABLE') from None


def index_memories(arguments, *, configuration=None, source_id=SOURCE):
    return call_memory_tool('index_memories', arguments, configuration=configuration, source_id=source_id)


def expand_memories(arguments, *, configuration=None, source_id=SOURCE):
    return call_memory_tool('expand_memories', arguments, configuration=configuration, source_id=source_id)


def get_mental_model(arguments, *, configuration=None, source_id=SOURCE):
    return call_memory_tool('mental_model_get', arguments, configuration=configuration, source_id=source_id)


def list_mental_models(arguments, *, configuration=None, source_id=SOURCE):
    return call_memory_tool('mental_model_list', arguments, configuration=configuration, source_id=source_id)


def refresh_mental_model(arguments, *, configuration=None, source_id=SOURCE):
    return call_memory_tool('mental_model_refresh', arguments, configuration=configuration, source_id=source_id)


def run_consolidation(arguments, *, configuration=None, source_id=SOURCE):
    return call_memory_tool('consolidation_run', arguments, configuration=configuration, source_id=source_id)


def consolidation_status(arguments, *, configuration=None, source_id=SOURCE):
    return call_memory_tool('consolidation_status', arguments, configuration=configuration, source_id=source_id)


def report_memory_utility(arguments, *, configuration=None, source_id=SOURCE):
    return call_memory_tool('utility_report', arguments, configuration=configuration, source_id=source_id)


def get_memory_utility_stats(arguments, *, configuration=None, source_id=SOURCE):
    return call_memory_tool('utility_stats', arguments, configuration=configuration, source_id=source_id)


def triage_consolidation(arguments, *, configuration=None, source_id=SOURCE):
    return call_memory_tool('consolidation_triage', arguments, configuration=configuration, source_id=source_id)


def upsert_peer_profile(arguments, *, configuration=None, source_id=SOURCE):
    return call_memory_tool('peer_profile_upsert', arguments, configuration=configuration, source_id=source_id)


def get_peer_profile(arguments, *, configuration=None, source_id=SOURCE):
    return call_memory_tool('peer_profile_get', arguments, configuration=configuration, source_id=source_id)


def list_peer_profiles(arguments, *, configuration=None, source_id=SOURCE):
    return call_memory_tool('peer_profile_list', arguments, configuration=configuration, source_id=source_id)


def dialectic_recall(arguments, *, configuration=None, source_id=SOURCE):
    return call_memory_tool('dialectic_recall', arguments, configuration=configuration, source_id=source_id)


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
            dedicated = {identities['adaptive_entity'], identities['classic_entity']}
            macro = set(identities['ecosystem_entities'])
            ids = set()
            known = set()
            for item in mappings:
                entity = item['original_entity']
                if item['origin_family'] == 'ecosystem_macro':
                    if entity:
                        macro.add(entity)
                elif item['origin_family'] == 'retired_research_index':
                    continue
                elif entity:
                    dedicated.add(entity)
                if item.get('remote_id') is not None:
                    ids.add(str(item['remote_id']))
                    if item.get('original_source') == SOURCE:
                        known.add((item['original_source'], str(item['remote_id']), entity))
            args = {'dedicated': sorted(dedicated), 'macro': sorted(macro), 'ids': sorted(ids)}
            rows = conn.execute(text("""
                SELECT id::text AS id, source_id, entity_slug, source_markdown_slug, visibility
                FROM public.facts
                WHERE source_id = 'default'
                  AND expired_at IS NULL AND (valid_until IS NULL OR valid_until>now())
                  AND (entity_slug=ANY(:dedicated) OR source_markdown_slug=ANY(:dedicated)
                    OR entity_slug=ANY(:macro) OR source_markdown_slug=ANY(:macro)
                    OR id::text=ANY(:ids))
            """), args).mappings().all()
            active, private, unknown_macro = 0, 0, 0
            owner_review = []
            for row in rows:
                slugs = {row['entity_slug'], row['source_markdown_slug']}
                if slugs & macro and not slugs & dedicated and row['id'] not in ids:
                    if row['id'] in other_macro_ids:
                        continue
                    unknown_macro += 1
                    continue
                active += 1
                private += row['visibility'] == 'private'
                identity = (row['source_id'], row['id'], row['entity_slug'])
                if row['visibility'] == 'private' and identity in known and row['id'] not in other_macro_ids:
                    owner_review.append({'source_id': row['source_id'], 'fact_id': row['id'],
                                         'entity': row['entity_slug'], 'status': 'NATIVE_OWNER_REVIEW_REQUIRED'})
            pending = conn.execute(text("""
                SELECT count(*) FROM public.persistence_requests
                WHERE source_id = 'default'
                  AND state IN ('queued','running','recovering')
                  AND (slug=ANY(:dedicated) OR slug=ANY(:macro)
                    OR operation IN ('remember','forget','forget_fact'))
            """), args).scalar_one()
            report = {'default_active': active, 'private_active': private,
                      'retired_active': 0, 'unattributed_owner_facts': unknown_macro,
                      'pending_native_writes': pending,
                      'retired_identity_verified': True,
                      'owner_review': sorted(owner_review, key=lambda row: (row['source_id'], row['fact_id']))}
            if include_withdrawals:
                proofs = conn.execute(text("""
                    SELECT DISTINCT ON (f.id) f.id::text AS id, f.source_id, f.entity_slug,
                           r.request_id::text AS request_id
                    FROM public.facts f
                    JOIN public.sources s ON s.id=f.source_id
                    JOIN public.persistence_requests r ON r.source_id=f.source_id
                        AND r.source_incarnation=s.incarnation
                        AND r.slug=COALESCE(f.source_markdown_slug,f.entity_slug,'memory/unattributed')
                        AND r.outcome->>'id'=f.id::text
                    WHERE f.id::text=ANY(:ids) AND f.source_id = 'default'
                      AND f.expired_at IS NOT NULL
                      AND r.principal_kind='local_cli'
                      AND r.operation IN ('forget','forget_fact') AND r.state='committed'
                      AND r.outcome->>'expired'='true'
                    ORDER BY f.id,r.completed_at DESC,r.request_id
                """), args).mappings().all()
                report['withdrawals'] = [dict(row) for row in proofs
                    if (row['source_id'], row['id'], row['entity_slug']) in known]
            return report
    except SQLAlchemyError:
        raise MemoryUnavailable('GBRAIN_NATIVE_INVENTORY_UNAVAILABLE') from None
    finally:
        engine.dispose()
