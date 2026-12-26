import unittest
from unittest.mock import patch
from services.gbrain_client import (
    recall_arguments,
    committed_fact_receipt,
    MemoryUnavailable,
    MemoryRateLimited,
    build_internal_scope,
    call_memory_tool,
    _configuration,
    _unwrap_internal_reply,
)


class GBrainContractTests(unittest.TestCase):
    def test_full_query_and_native_window(self):
        query = '完整研究上下文' * 4000
        args = recall_arguments({'query': query, 'question': 'BTC research', 'budget_policy': 'facts_first'})
        self.assertEqual(args['query'], query)
        self.assertEqual(args['return_unit'], 'window')
        self.assertEqual(args['return_window'], 1)
        self.assertEqual(args['budget_tokens'], 8192)
        self.assertEqual(args['budget_policy'], 'facts_first')

    def test_inventory_not_budgeted(self):
        args = {'entity': 'account', 'limit': 100}
        self.assertEqual(recall_arguments(args), args)

    def test_receipt_retains_native_degradation(self):
        result = {'id': 42, 'source_id': 'default', 'state': 'committed',
                  'status': 'inserted', 'degraded_dedup': True}
        self.assertEqual(committed_fact_receipt(result),
                         {'memory_id': '42', 'source_id': 'default', 'status': 'inserted', 'degraded_dedup': True})
        for change in ({'state': 'queued'}, {'source_id': 'other'}):
            with self.assertRaises(MemoryUnavailable):
                committed_fact_receipt({**result, **change})

    def test_private_network_and_socket_configuration_only(self):
        for allowed in (
            'http://127.0.0.1:30083',
            'http://localhost:30083',
            'http://[::1]:30083',
            'http://192.168.1.50:30083',
            'http://10.0.0.5:30083',
            'http://172.17.0.2:30083',
            'http://100.64.1.9:30083',
            'http://[fd00::1]:30083',
            'http://[fe80::1]:30083',
            'http://home-intel.local:30083',
            'http://gbrain:30083',
            'http://host.docker.internal:30083',
        ):
            self.assertEqual(
                _configuration({'GBRAIN_INTERNAL_URL': allowed}),
                ('private_tcp', allowed, False),
            )
        self.assertEqual(
            _configuration({'GBRAIN_INTERNAL_SOCKET': '/app/gbrain/gbrain_data/internal.sock'}),
            ('unix_socket', '/app/gbrain/gbrain_data/internal.sock', False),
        )
        for refused in (
            'http://8.8.8.8:30083',
            'http://203.0.113.5:30083',
            'http://172.32.0.1:30083',
            'http://100.128.0.1:30083',
            'http://0.0.0.0:30083',
            'http://[2606:4700:4700::1111]:30083',
            'https://brain.example.com',
            'http://gbrain.oohaitao.com:30083',
        ):
            with self.assertRaisesRegex(MemoryUnavailable, '^GBRAIN_PRIVATE_NETWORK_REQUIRED$'):
                _configuration({'GBRAIN_INTERNAL_URL': refused})
        with self.assertRaisesRegex(MemoryUnavailable, '^GBRAIN_NOT_CONFIGURED$'):
            _configuration({})

    def test_five_dimension_scope_derivation(self):
        self.assertEqual(
            build_internal_scope(entity='alpha-adaptive-account-7'),
            {'subject_id': 'alpha-adaptive-account-7', 'account_id': '7', 'domain': 'account_private',
             'visibility': 'private', 'source_id': 'default', 'entity': 'alpha-adaptive-account-7'},
        )
        self.assertEqual(
            build_internal_scope(entity='openmausbot-self-chief-0'),
            {'subject_id': 'openmausbot-self-chief-0', 'domain': 'agent_private',
             'visibility': 'private', 'source_id': 'default', 'entity': 'openmausbot-self-chief-0'},
        )
        self.assertEqual(
            build_internal_scope(entity='openmausbot/memory/medium-term/macro-1'),
            {'subject_id': 'shared', 'domain': 'shared_knowledge',
             'visibility': 'world', 'source_id': 'default', 'entity': 'openmausbot/memory/medium-term/macro-1'},
        )

    def test_native_error_code_without_payload(self):
        for body, expected in [
            ({'ok': False, 'code': 'invalid_params', 'reason': 'entity_not_entity'}, 'GBRAIN_ENTITY_NOT_ENTITY'),
            ({'ok': False, 'code': 'permission_denied'}, 'GBRAIN_PERMISSION_DENIED'),
            ({'ok': False, 'code': 'scope_denied'}, 'GBRAIN_SCOPE_DENIED'),
            ({'ok': False, 'code': 'not_found'}, 'GBRAIN_NOT_FOUND'),
        ]:
            with self.assertRaisesRegex(MemoryUnavailable, '^' + expected + '$'):
                _unwrap_internal_reply(400, {**body, 'message': 'private body'}, tool_name='remember')

    def test_direct_http_routing_without_oauth_or_mcp(self):
        calls = []

        def fake_req(transport, method, path, payload, timeout):
            calls.append((method, path, payload))
            if path == '/internal/v1/health':
                return 200, {'ok': True, 'api_version': 1, 'supported_tools': ['recall', 'remember', 'forget']}
            if path == '/internal/v1/memories/withdraw':
                return 200, {'ok': True, 'state': 'committed', 'expired': True, 'id': payload['fact_id'], 'confirmation': 'INTERNAL_FORGET_COMMITTED'}
            return 200, {'ok': True, 'facts': [], 'results': []}

        cfg = {'GBRAIN_INTERNAL_URL': 'http://127.0.0.1:30083'}
        with patch('services.gbrain_client._http_request', side_effect=fake_req):
            probe = call_memory_tool(None, {}, configuration=cfg)
            self.assertEqual(probe['protocol'], 'internal-v1')
            self.assertEqual(probe['tools'], 3)

            recall = call_memory_tool('recall', {'entity': 'alpha-adaptive-account-3', 'query': 'BTC funding'}, configuration=cfg)
            self.assertEqual(recall['facts'], [])

            withdraw = call_memory_tool('forget', {'id': '99', 'entity': 'alpha-adaptive-account-3', 'reason': 'revoked'}, configuration=cfg)
            self.assertTrue(withdraw['expired'])

        self.assertEqual([c[1] for c in calls], [
            '/internal/v1/health',
            '/internal/v1/memories/recall',
            '/internal/v1/memories/withdraw',
        ])
        self.assertEqual(calls[1][2]['scope']['domain'], 'account_private')
        self.assertEqual(calls[1][2]['scope']['account_id'], '3')
        self.assertTrue(calls[1][2]['relational'])
        self.assertTrue(calls[1][2]['crag'])
        self.assertEqual(calls[2][2]['scope']['domain'], 'account_private')
        self.assertEqual(calls[2][2]['fact_id'], '99')

    def test_phase2_receipt_and_endpoints_routing(self):
        receipt = committed_fact_receipt({
            'id': 88,
            'source_id': 'default',
            'state': 'committed',
            'status': 'superseded',
            'superseded_fact_id': 77,
            'reconcile_action': 'SUPERSEDE',
            'superseded_ids': [77],
            'degraded_reconcile': True,
        })
        self.assertEqual(receipt['reconcile_action'], 'SUPERSEDE')
        self.assertEqual(receipt['superseded_ids'], ['77'])
        self.assertTrue(receipt['degraded_reconcile'])

        calls = []

        def fake_req(transport, method, path, payload, timeout):
            calls.append((path, payload))
            return 200, {'ok': True, 'api_version': 1, 'items': [], 'skills': [], 'models': [], 'segments': []}

        cfg = {'GBRAIN_INTERNAL_URL': 'http://192.168.1.50:30083'}
        with patch('services.gbrain_client._http_request', side_effect=fake_req):
            call_memory_tool('index_memories', {'entity': 'alpha-adaptive-account-5', 'query': '昨天BTC复盘', 'budget_tokens': 500}, configuration=cfg)
            call_memory_tool('expand_memories', {'entity': 'alpha-adaptive-account-5', 'ids': ['fact:88'], 'level': 'L1'}, configuration=cfg)
            call_memory_tool('mental_model_refresh', {'entity': 'alpha-adaptive-account-5', 'topic': 'btc-leverage'}, configuration=cfg)
            call_memory_tool('mental_model_get', {'entity': 'alpha-adaptive-account-5', 'topic': 'btc-leverage'}, configuration=cfg)
            call_memory_tool('mental_model_list', {'entity': 'alpha-adaptive-account-5'}, configuration=cfg)
            call_memory_tool('consolidation_run', {'entity': 'alpha-adaptive-account-5', 'timezone': 'Asia/Shanghai'}, configuration=cfg)
            call_memory_tool('consolidation_status', {'entity': 'alpha-adaptive-account-5'}, configuration=cfg)

        self.assertEqual([c[0] for c in calls], [
            '/internal/v1/memories/index',
            '/internal/v1/memories/expand',
            '/internal/v1/mental-models/refresh',
            '/internal/v1/mental-models/get',
            '/internal/v1/mental-models/list',
            '/internal/v1/consolidation/run',
            '/internal/v1/consolidation/status',
        ])
        for _path, payload in calls:
            self.assertEqual(payload['scope']['domain'], 'account_private')
            self.assertEqual(payload['scope']['account_id'], '5')

    def test_remember_fact_reconcile_false_passthrough(self):
        from services import quant_memory

        calls = []

        def fake_call(tool, args, **kwargs):
            calls.append((tool, args))
            return {'id': '101', 'source_id': 'default', 'state': 'committed', 'status': 'inserted'}

        with (
            patch.object(quant_memory, '_ensure_entity_anchor_page'),
            patch.object(quant_memory, 'call_memory_tool', side_effect=fake_call),
        ):
            receipt = quant_memory._remember_fact(
                'alpha-adaptive-account-5',
                'k-no-reconcile',
                {'text': 'independent json record'},
                'ev-5',
                reconcile=False,
            )
            self.assertEqual(receipt['memory_id'], '101')
            self.assertEqual(calls[0][0], 'remember')
            self.assertIs(calls[0][1].get('reconcile'), False)

    def test_phase3_endpoints_routing_and_peer_scope(self):
        from services import gbrain_client

        peer_scope = gbrain_client.build_internal_scope(
            domain='peer_relation',
            subject_id='quant',
            peer_id='chief-agent',
            visibility='private',
        )
        self.assertEqual(peer_scope['domain'], 'peer_relation')
        self.assertEqual(peer_scope['peer_id'], 'chief-agent')
        self.assertEqual(peer_scope['visibility'], 'private')

        calls = []

        def fake_req(transport, method, path, payload, timeout):
            calls.append((path, payload))
            return 200, {'ok': True, 'api_version': 1}

        cfg = {'GBRAIN_INTERNAL_URL': 'http://192.168.1.50:30083'}
        with patch('services.gbrain_client._http_request', side_effect=fake_req):
            gbrain_client.report_memory_utility({'entity': 'alpha-adaptive-account-5', 'task_id': 't1', 'events': [{'fact_id': '1', 'event_type': 'shown'}]}, configuration=cfg)
            gbrain_client.get_memory_utility_stats({'entity': 'alpha-adaptive-account-5'}, configuration=cfg)
            gbrain_client.triage_consolidation({'entity': 'alpha-adaptive-account-5'}, configuration=cfg)
            gbrain_client.upsert_peer_profile({'scope': peer_scope, 'peer_role': 'peer', 'peer_id': 'chief-agent', 'summary': 'ok'}, configuration=cfg)
            gbrain_client.get_peer_profile({'scope': peer_scope, 'peer_role': 'peer', 'peer_id': 'chief-agent'}, configuration=cfg)
            gbrain_client.list_peer_profiles({'scope': peer_scope}, configuration=cfg)
            gbrain_client.dialectic_recall({'entity': 'alpha-adaptive-account-5', 'query': '今年复盘'}, configuration=cfg)

        self.assertEqual([c[0] for c in calls], [
            '/internal/v1/memories/utility/report',
            '/internal/v1/memories/utility/stats',
            '/internal/v1/consolidation/triage',
            '/internal/v1/peers/profile/upsert',
            '/internal/v1/peers/profile/get',
            '/internal/v1/peers/profile/list',
            '/internal/v1/memories/dialectic',
        ])
        self.assertEqual(calls[3][1]['scope']['domain'], 'peer_relation')
        self.assertEqual(calls[3][1]['scope']['peer_id'], 'chief-agent')

    def test_quant_caller_identity_and_legacy_private_redlines(self):
        from services import gbrain_client
        import quant_api, market_worker, factor_worker, signal_worker, news_worker, memory_worker  # noqa: F401

        with self.assertRaisesRegex(ValueError, 'GBRAIN_SCOPE_DENIED'):
            gbrain_client.build_internal_scope(domain='agent_private')
        self.assertEqual(
            gbrain_client.build_internal_scope(domain='agent_private', subject_id='quant')['subject_id'],
            'quant',
        )
        for entity in (
            'alpha-adaptive-account-1',
            'alpha-arena-account-2',
            'alpha-x-openmausbot-owner-3',
        ):
            scope = gbrain_client.build_internal_scope(entity=entity)
            self.assertEqual(scope['domain'], 'account_private', entity)
            self.assertEqual(scope['visibility'], 'private', entity)

        captured_headers = {}

        class FakeResp:
            status_code = 200
            headers = {}

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def iter_content(self, _size):
                yield b'{"ok":true}'

        class FakeSession:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def request(self, _method, _url, **kwargs):
                captured_headers.update(kwargs.get('headers') or {})
                return FakeResp()

        with patch('services.gbrain_client.requests.Session', FakeSession):
            gbrain_client._http_request(('private_tcp', 'http://127.0.0.1:30083', False), 'GET', '/internal/v1/health', None, 5)
        self.assertEqual(captured_headers.get('X-Gbrain-Internal-Caller'), 'openmausbot-quant')
