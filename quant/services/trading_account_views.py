"""Read existing trader settings, exchange bindings and risk evidence."""
import json
import math
import os
import time
from datetime import datetime, timezone
from functools import cache
from uuid import UUID
from sqlalchemy import create_engine
from sqlalchemy.exc import SQLAlchemyError
from decimal import Decimal, InvalidOperation

from cryptography.fernet import InvalidToken
from fastapi import HTTPException
from redis.exceptions import RedisError
from requests.exceptions import RequestException

from database.connection import read_engine
from services.account_scope import require_owned_account
from services.canonical_market.realtime_cache import market_redis, read_cache
from services.evidence_hash import digest
from services.trading_portfolio import _wallets, equity_series, row, rows
from services.trading_risk_policy import RiskConfigurationError, configured_limits, runtime_policy
from services.shadow_admission import evaluate_shadow_gate
from services.trading_plans.shadow_risk_evidence import heartbeat_key as shadow_heartbeat_key
from services.strategy_review import _policy as review_policy
from services.trading_venue_positions import observe_connection, observe_open_orders, observe_positions
from services.trading_engines.live_mandate import authorization_evidence
from services.trading_engines.live_risk_observation import heartbeat_key as live_observation_key, frozen_context as live_context
from services.trading_engines.live_risk_observation import protection_evidence


def _worker_heartbeat(execution_mode):
    if (execution_mode == 'SHADOW' and os.getenv('QUANT_SHADOW_DISPATCH_OWNER') == 'openmausbot') or (execution_mode == 'LIVE' and os.getenv('QUANT_LIVE_EXECUTION_OWNER') == 'openmausbot'):
        return read_cache('quant:worker:shadow-cycle').get('observed_at')
    client = market_redis()
    if client is None:
        return None
    namespace = os.environ.get('ADAPTIVE_NAMESPACE', 'alpha:adaptive')
    try:
        raw = client.get(f'{namespace}:worker:heartbeat')
        return int(raw) if raw else None
    except (RedisError, ValueError):
        return None


def role_settings(connection, account_id, market_type):
    from services.quant_memory import role_memory_access
    agents = rows(connection, '''
        SELECT a.engine_type, s.values->>'memory_enabled' AS account_memory, agent.id, agent.agent_key, agent.enabled, agent.timeout_seconds, agent.max_retries,
            agent.memory_read_enabled, agent.memory_write_enabled,
            COALESCE((
                SELECT json_agg(json_build_object('model_key', model.model_key,
                    'display_name', model.display_name, 'enabled', binding.enabled AND model.enabled)
                    ORDER BY binding.priority)
                FROM account_agent_model_bindings AS binding
                JOIN llm_models AS model ON model.id = binding.model_id
                WHERE binding.agent_config_id = agent.id
            ), '[]'::json) AS model_bindings
        FROM account_agent_configs AS agent
        JOIN accounts a ON a.id=agent.account_id
        LEFT JOIN adaptive_account_settings s ON s.account_id=a.id
        WHERE agent.account_id = :account ORDER BY agent.agent_key
    ''', {'account':account_id})
    for agent in agents:
        agent['memory_access'] = role_memory_access(agent, market_type)
    return agents


def read_role_settings(owner, account_id, market_type):
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner, connection=connection, market_type=market_type)
        return {'account_id': account_id, 'market_type': market_type,
                'agents': role_settings(connection, account_id, market_type)}


def trader(owner, account_id):
    scope = {'account': account_id, 'owner': owner}
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner, connection=connection)
        account = row(connection, '''
            SELECT id, name, account_type, engine_type, execution_mode, is_active = 'true' AS is_active,
                auto_trading_enabled = 'true' AS auto_trading_enabled, max_leverage, default_leverage, show_on_dashboard
            FROM accounts WHERE id = :account
        ''', scope)
        legacy = row(connection, '''
            SELECT exchange, enabled = 'true' AS enabled, trigger_interval, price_threshold,
                scheduled_trigger_enabled, signal_pool_id, signal_pool_ids, last_trigger_at
            FROM account_strategy_configs WHERE account_id = :account
        ''', scope)
        signal_pools=rows(connection,"""
            SELECT id,pool_name,exchange,enabled FROM signal_pools WHERE NOT is_deleted ORDER BY pool_name,id
        """,scope) if account['engine_type']=='CONFIG_DRIVEN' else []
        legacy_profiles=rows(connection,"""
            SELECT key,value FROM system_configs
            WHERE key=:legacy OR key LIKE :prefix ORDER BY key
        """,{**scope,'legacy':f'market_context.{account_id}',
              'prefix':f'market_context.{account_id}.'})
        for profile in legacy_profiles:
            try:
                profile['value']=json.loads(profile['value'])
            except (TypeError,ValueError):
                profile['value']=None
        adaptive = row(connection, '''
            SELECT revision, effective_at, values->'symbols' AS symbols, values->>'market_source' AS market_source,
                values->>'execution_exchange' AS execution_exchange, values->'auto_match' AS auto_match,
                values->'memory_enabled' AS memory_enabled, values->'symbol_overrides' AS symbol_overrides,
                values->>'default_timeframe' AS default_timeframe, values->>'execution_timeframe' AS execution_timeframe,
                values->'max_wait_seconds' AS max_wait_seconds, values->'min_score' AS min_score,
                values->'min_improvement' AS min_improvement, values->'cooldown_seconds' AS cooldown_seconds
            FROM adaptive_account_settings WHERE account_id = :account
        ''', scope)
        agents = role_settings(connection, account_id, 'CRYPTO')
        bindings = _execution_bindings(connection, scope)
        strategies = rows(connection, '''
            SELECT active.id, active.symbol, active.market_source, active.revision, active.activated_at,
                version.id AS strategy_version_id, version.version, version.definition->>'name' AS strategy_name,
                version.state
            FROM adaptive_account_active_strategies AS active
            LEFT JOIN adaptive_strategy_versions AS version
                ON version.id = active.strategy_version_id AND version.owner_id = :owner AND version.deleted_at IS NULL
            WHERE active.account_id = :account ORDER BY active.symbol, active.market_source
        ''', scope)
        runs=rows(connection, """
            WITH recent AS MATERIALIZED (
                SELECT run_id,agent_key,status,started_at,finished_at,latency_ms,error_code,prompt_metadata
                FROM agent_runs WHERE account_id=:account
                ORDER BY started_at DESC NULLS LAST,run_id LIMIT 100
            )
            SELECT r.run_id,r.agent_key,r.status,r.started_at,r.finished_at,r.latency_ms,r.error_code,
                COALESCE(r.prompt_metadata->'professional_receipt'->>'actual_model',
                         r.prompt_metadata #>> '{provider_requests,0,receipt,actual_model}') AS actual_model,
                r.prompt_metadata->'professional_receipt'->>'task_id' AS task_id,
                r.prompt_metadata->'result' AS result
            FROM recent r ORDER BY r.started_at DESC NULLS LAST,r.run_id
        """,scope)
        cycles = rows(connection, '''
            SELECT id, symbol, occurred_at, event_type, payload->>'status' AS status,
                payload->>'reason' AS reason, payload->>'market_source' AS market_source,
                COALESCE((cycle.payload#>>'{risk,approved}')::boolean,
                (SELECT (risk.payload->>'approved')::boolean FROM adaptive_engine_events risk
                 WHERE risk.account_id=:account AND risk.owner_id=:owner AND risk.event_type='RISK_EVALUATED'
                   AND risk.target_id=(cycle.payload->'agent_run_ids'->>1)
                   AND risk.available_at<=cycle.available_at
                 ORDER BY risk.available_at DESC,risk.id DESC LIMIT 1)) AS risk_approved
            FROM adaptive_engine_events cycle WHERE account_id = :account AND owner_id = :owner
                AND event_type IN ('LIVE_CYCLE_COMPLETED', 'SHADOW_CYCLE_COMPLETED', 'SHADOW_CYCLE_FINISHED')
            ORDER BY occurred_at DESC, id DESC LIMIT 40
        ''', scope)
    return {'account': account, 'classic_strategy': legacy, 'adaptive_settings': adaptive,
            'agents': agents, 'bindings': bindings, 'active_strategies': strategies,
            'cycles': cycles,'runs':runs,'signal_pools':signal_pools,'legacy_profiles':legacy_profiles, 'worker_heartbeat_at': _worker_heartbeat(account['execution_mode']) if account['engine_type'] == 'FACTOR_DRIVEN' else None}


@cache
def legacy_xbrain_engine():
    return create_engine(os.environ['QUANT_LEGACY_XBRAIN_DATABASE_URL'],
        pool_pre_ping=True,connect_args={'connect_timeout':5,'options':'-c default_transaction_read_only=on -c statement_timeout=5000'})


def _legacy_handoffs(items):
    project=os.getenv('QUANT_LEGACY_XBRAIN_PROJECT_ID','').strip()
    if not project or not os.getenv('QUANT_LEGACY_XBRAIN_DATABASE_URL'):
        return 'not_configured'
    keys={}
    for item in items:
        if item['kind'] not in ('research_job','ecosystem_job','strategy_review','reflection_episode'):
            continue
        try:
            identifier=str(UUID(item['legacy_key'].split(':',1)[0]))
        except (ValueError,AttributeError):
            continue
        keys.setdefault(identifier,[]).append(item)
    if not keys:
        return 'no_linked_ids'
    try:
        with legacy_xbrain_engine().connect() as connection:
            handoffs=rows(connection,"""
                SELECT h.id::text AS id,h.thread_id,h.target_agent_id,h.target_instance_id::text AS instance_id,
                       h.initial_target_instance_id::text AS initial_instance_id,
                       h.state,h.version,h.created_at,h.finished_at,NULL::text AS role
                FROM agent_collaboration_handoffs h
                WHERE h.project_id=:project AND CAST(h.id AS text)=ANY(:ids)
            """,{'project':project,'ids':list(keys)})
            for handoff in handoffs:
                transitions=rows(connection,"""
                    SELECT version,action,from_state,to_state,created_at,
                           from_instance_id::text AS from_instance_id,to_instance_id::text AS to_instance_id
                    FROM agent_collaboration_handoff_history WHERE handoff_id=CAST(:id AS uuid)
                    ORDER BY version
                """,{'id':handoff['id']})
                instances={handoff['instance_id'],handoff['initial_instance_id']}
                instances.update(event[key] for event in transitions for key in ('from_instance_id','to_instance_id') if event[key])
                for item in keys[handoff['id']]:
                    local=item.get('legacy_identity') or {}
                    if local:
                        verified=local['thread_id']==handoff['thread_id'] and local['instance_id'] in instances
                        basis='original_inbox_identity'
                    else:
                        verified=item['role']==handoff['role']
                        basis='current_exact_binding'
                    if verified:
                        item['xbrain_handoff']={**handoff,'role':item['role'],'history':transitions,'identity_basis':basis}
        matched=sum(1 for group in keys.values() for item in group if item.get('xbrain_handoff'))
        expected=sum(len(group) for group in keys.values())
        return 'available' if matched==expected else 'partial' if matched else 'no_verified_matches'
    except (SQLAlchemyError,ValueError,OSError):
        return 'unavailable'


def legacy_bridge_history(owner, account, offset=0, limit=50):
    with read_engine().connect() as connection:
        require_owned_account(account,owner,connection=connection)
        args={'owner':owner,'account':account,'limit':limit,'offset':offset,
              'research_prefix':f'saved:{account}:xbrain-handoff:'}
        jobs=rows(connection,"""
            SELECT id AS business_id,'research_job' AS kind,'research' AS role,state,error_code,
                   substring(idempotency_key from :research_prefix_length) AS legacy_key,created_at,finished_at
            FROM adaptive_strategy_research_jobs
            WHERE owner_id=:owner AND account_id=:account
              AND left(idempotency_key,length(:research_prefix))=:research_prefix
            ORDER BY created_at DESC,id DESC OFFSET :offset LIMIT :limit
        """,{**args,'research_prefix_length':len(args['research_prefix'])+1})
        ecosystem=rows(connection,"""
            SELECT id AS business_id,'ecosystem_job' AS kind,agent_key AS role,state,error_code,
                   substring(idempotency_key from 17) AS legacy_key,created_at,finished_at
            FROM ecosystem_agent_jobs WHERE owner_id=:owner AND account_id=:account
              AND left(idempotency_key,16)='xbrain-business:'
            ORDER BY created_at DESC,id DESC OFFSET :offset LIMIT :limit
        """,args)
        # Original review-binding inbox can be scoped through the review record.
        has_inbox=connection.execute(text("SELECT to_regclass('xbrain_bridge_inbox') IS NOT NULL")).scalar_one()
        reviews=rows(connection,"""
            SELECT r.id AS business_id,'strategy_review' AS kind,'approval' AS role,r.state,
                   i.event_id AS legacy_key,i.received_at AS created_at,r.closed_at AS finished_at,
                   i.instance_id,i.thread_id
            FROM xbrain_bridge_inbox i JOIN strategy_review_sessions r ON r.id=i.summary
            WHERE r.owner_id=:owner AND r.account_id=:account AND i.kind='approval_job_binding'
            ORDER BY i.received_at DESC,i.event_key DESC OFFSET :offset LIMIT :limit
        """,args) if has_inbox else []
        has_outbox=connection.execute(text("SELECT to_regclass('xbrain_bridge_outbox') IS NOT NULL")).scalar_one()
        outbox=rows(connection,"""
            SELECT o.run_id AS business_id,'agent_run' AS kind,o.agent_key AS role,o.state,
                   o.request_id AS legacy_key,o.ack_event_id,o.last_error AS error_code,
                   o.created_at,o.delivered_at AS finished_at
            FROM xbrain_bridge_outbox o JOIN agent_runs r ON r.run_id=o.run_id AND r.agent_key=o.agent_key
            WHERE r.account_id=:account ORDER BY o.created_at DESC,o.run_id DESC OFFSET :offset LIMIT :limit
        """,args) if has_outbox else []
        items=jobs+ecosystem+reviews+outbox
        for item in reviews:
            item['legacy_identity']={'instance_id':item.pop('instance_id'),'thread_id':item.pop('thread_id')}
        if has_inbox:
            for item in jobs+ecosystem:
                task=item['legacy_key'].split(':',1)[0]
                identity=row(connection,"""
                    SELECT instance_id,thread_id FROM xbrain_bridge_inbox WHERE event_key=:key
                      AND event_id=:task AND agent_key=:role
                      AND kind IN ('research_handoff_reported','business_handoff_reported')
                """,{'key':'work:'+task,'task':task,'role':item['role']})
                if identity:item['legacy_identity']=identity
            # Reflection has no original ecosystem job. The original receipt carries
            # the exact episode UUID; link through account ownership and role.
            # Read-only compatibility parser for historical xbrain_bridge_inbox receipt rows.
            reflections=rows(connection,"""
                SELECT e.id AS business_id,'reflection_episode' AS kind,'reflection' AS role,
                       e.status AS state,e.error_code,i.event_id AS legacy_key,i.received_at AS created_at,
                       i.instance_id,i.thread_id
                FROM xbrain_bridge_inbox i JOIN reflection_episodes e
                  ON e.id=substring(i.summary from '^Alpha-X reflection business receipt: id=([0-9a-f-]{36}) state=')
                WHERE e.account_id=:account AND i.agent_key='reflection'
                  AND i.kind='business_handoff_reported' AND i.event_key='work:'||i.event_id
                ORDER BY i.received_at DESC,i.event_key DESC OFFSET :offset LIMIT :limit
            """,args)
            for item in reflections:
                item['legacy_identity']={'instance_id':item.pop('instance_id'),'thread_id':item.pop('thread_id')}
            items+=reflections
        else:
            reflections=[]
    remote_coverage=_legacy_handoffs(items)
    return {'items':items,'coverage':{'research':'available','ecosystem':'available','xbrain_handoffs':remote_coverage,
            'inbox':'available' if has_inbox else 'not_present','outbox':'available' if has_outbox else 'not_present'},
            'next_offset':offset+limit if any(len(group)==limit for group in (jobs,ecosystem,reviews,outbox,reflections)) else None}


def _execution_bindings(connection, scope):
    return rows(connection, '''
        SELECT id, exchange, environment, engine_type, write_enabled, status, verified_at
        FROM exchange_account_bindings WHERE account_id = :account ORDER BY exchange, id
    ''', scope)


def connections(owner, source=None):
    with read_engine().connect() as connection:
        items = rows(connection, '''
            SELECT settings.id, settings.name, settings.exchange, settings.environment,
                settings.is_active, settings.max_leverage, settings.default_leverage,
                CASE WHEN settings.exchange = 'hyperliquid' THEN settings.credential_masked END AS public_address,
                CASE WHEN settings.exchange = 'hyperliquid' THEN
                    CAST(settings.credential_encrypted AS json)->>'master_wallet_address' END AS master_wallet_address,
                COALESCE((
                    SELECT json_agg(json_build_object('id', account.id, 'name', account.name, 'role', binding.role, 'market_type', account.market_type)
                        ORDER BY account.id, binding.role)
                    FROM trader_exchange_bindings AS binding JOIN accounts AS account ON account.id = binding.account_id
                    WHERE binding.connection_id = settings.id AND account.user_id = :owner AND NOT account.is_deleted
                ), '[]'::json) AS bound_traders
            FROM exchange_connections AS settings JOIN users ON users.id = settings.user_id
            WHERE settings.user_id = :owner AND users.is_active = 'true'
              AND (CAST(:source AS text) IS NULL OR settings.exchange = :source)
            ORDER BY settings.exchange, settings.id DESC
        ''', {'owner': owner, 'source': source})
    return {'items': items}


def connection_probe(owner, identifier):
    with read_engine().connect() as connection:
        saved = row(connection, '''
            SELECT c.exchange, c.credential_encrypted
            FROM exchange_connections c JOIN users u ON u.id = c.user_id
            WHERE c.id = :id AND c.user_id = :owner AND u.is_active = 'true'
                AND c.is_active AND c.environment = 'mainnet'
        ''', {'id': identifier, 'owner': owner})
    if saved is None:
        raise HTTPException(404, 'Exchange connection not found')
    try:
        result = observe_connection(saved['exchange'], json.loads(saved['credential_encrypted']))
        return {**result, 'probe_status': 'ok', 'probe_error': None}
    except (RequestException, InvalidToken, KeyError, OSError, TypeError, ValueError, InvalidOperation) as error:
        return {
            'equity': None,
            'available_balance': None,
            'used_margin': None,
            'balance_currency': 'USD',
            'balance_scope': None,
            'budget_complete': False,
            'venue_capable': False,
            'probe_status': 'failed',
            'probe_error': ('EXCHANGE_CREDENTIAL_DECRYPTION_FAILED: original encryption key does not match saved credentials'
                            if isinstance(error, InvalidToken) else f'{type(error).__name__}: {str(error)[:220]}'),
            'observed_at': datetime.now(timezone.utc).isoformat(),
        }


def _protection_observations(mandate, wallet, journals):
    source = mandate['exchange']
    orders = observe_open_orders(source, wallet)
    positions=observe_positions(source,wallet)
    checked_at=int(time.time())
    for journal in journals:
        if journal['state']!='PROTECTED':
            continue
        matches=[item for item in positions['items'] if item['symbol']==journal['symbol']]
        position=matches[0] if len(matches)==1 and positions['status']=='available' else None
        journal['observed_protection']={**protection_evidence({**journal,'source':source},orders,position),
            'checked_at':checked_at,'position_coverage':positions['status']}


def risk_heartbeat(account_id, policy, adaptive, native_shadow):
    heartbeat = read_cache(f'{os.environ.get("ADAPTIVE_NAMESPACE", "alpha:adaptive")}:risk:heartbeat:{account_id}') if policy else {}
    if native_shadow:
        heartbeat = read_cache(shadow_heartbeat_key(account_id))
    completed = heartbeat.get('completed_at')
    if policy and isinstance(completed, (int, float)) and math.isfinite(completed):
        age = time.time() - completed
        verified = (heartbeat.get('ready') is True and heartbeat.get('policy_hash') == digest(policy.model_dump())
                    and 0 <= age <= policy.risk_heartbeat_timeout_seconds
                    and (not native_shadow or (adaptive is not None and heartbeat.get('scope') == 'NATIVE_SHADOW'
                         and heartbeat.get('account_id') == account_id
                         and heartbeat.get('configuration_revision') == str(adaptive['revision']))))
        return {'reported_ready': verified, 'completed_at': completed, 'age_seconds': age,
                  'policy_hash': heartbeat.get('policy_hash')}
    return None


def risk(owner, account_id):
    from services.trading_engines.live_execution_gate import dispatch_enabled
    scope = {'account': account_id, 'owner': owner}
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner, connection=connection)
        mandate = row(connection, '''
            SELECT mandate.enabled, mandate.revision, mandate.exchange, mandate.identity_binding_id,
                mandate.policy_hash, mandate.updated_at, mandate.limits, binding.status AS identity_status,
                COALESCE(binding.write_enabled, false) AS identity_write_enabled,
                binding.verified_at AS identity_verified_at,
                mandate.limits->'max_positions' AS max_positions,
                mandate.limits->'max_daily_loss' AS max_daily_loss_ratio,
                mandate.limits->'max_drawdown' AS max_drawdown_ratio
            FROM adaptive_live_mandates mandate LEFT JOIN exchange_account_bindings binding
                ON binding.id = mandate.identity_binding_id AND binding.account_id = mandate.account_id
                AND binding.exchange = mandate.exchange AND binding.environment = 'mainnet'
            WHERE mandate.account_id = :account AND mandate.owner_id = :owner
        ''', scope)
        account = row(connection, 'SELECT engine_type, execution_mode, max_leverage, initial_capital FROM accounts WHERE id = :account', scope)
        try:
            local_authorization=authorization_evidence(connection,owner,account_id) if account['engine_type']=='FACTOR_DRIVEN' else None
        except RiskConfigurationError:
            # Historical mandate evidence cannot supply missing limits. Keep the settings page accessible.
            local_authorization=None
        live_observation=None
        if account['execution_mode']=='LIVE' and mandate and os.getenv('QUANT_LIVE_RISK_OBSERVATION_OWNER')=='openmausbot':
            observed=read_cache(live_observation_key(account_id))
            if observed:
                live_observation={**observed,'current':False}
                try:
                    context=live_context(connection,owner,account_id)
                    age=time.time()-observed['completed_at']
                    live_observation['current']=(observed.get('scope')=='NATIVE_LIVE_OBSERVATION'
                        and observed.get('account_id')==account_id
                        and observed.get('context_identity')==context['identity']
                        and 0<=age<=context['rules'].risk_heartbeat_timeout_seconds)
                except (ValueError,KeyError,TypeError):
                    pass
                live_observation['orders_authorized']=False
        if local_authorization is not None:
            # A current observation can explain the remaining risk prerequisite,
            # but never satisfy an execution fence that is not migrated yet.
            local_authorization['native_risk_observation']={
                'current':bool(live_observation and live_observation['current']),
                'checks_passed':bool(live_observation and live_observation['current']
                                    and live_observation['checks_passed']),
                'orders_authorized':False,
                'blockers':live_observation['blockers'] if live_observation else ['LIVE_RISK_OBSERVATION_UNAVAILABLE']}


        native_shadow = account['execution_mode'] == 'SHADOW' and os.getenv('QUANT_SHADOW_RISK_DISPATCH_OWNER') == 'openmausbot'
        adaptive = row(connection, """
            SELECT revision, values->>'market_source' AS source, values->'symbols' AS symbols
            FROM adaptive_account_settings WHERE account_id = :account
        """, scope) if account['engine_type']=='FACTOR_DRIVEN' else None
        classic = row(connection, 'SELECT exchange FROM account_strategy_configs WHERE account_id = :account', scope)
        venue = mandate['exchange'] if account['execution_mode']=='LIVE' and mandate else adaptive['source'] if adaptive else classic['exchange'] if classic else 'hyperliquid'
        risk_error = None
        try:
            limits = configured_limits(connection, account_id)
        except RiskConfigurationError as error:
            limits, risk_error = None, str(error)
        capital = row(connection, '''
            SELECT peak_equity, day_start_equity, last_equity, consecutive_losses, cooldown_until, updated_at
            FROM adaptive_live_capital_states WHERE account_id = :account
        ''', scope)
        admissions = rows(connection, '''
            SELECT admission.id, strategy.id AS strategy_version_id, strategy.definition->>'name' AS strategy_name,
                admission.state, admission.updated_at, admission.evidence AS gate_evidence, admission.evidence->>'reason' AS reason,
                admission.evidence->'shadow_gate_blockers' AS shadow_blockers,
                admission.evidence->'observed_seconds' AS observed_seconds,
                admission.evidence->'last_observed_at' AS last_observed_at,
                admission.evidence->'closed_trades' AS closed_trades,
                admission.evidence->'checked_at' AS checked_at
            FROM adaptive_execution_admissions AS admission JOIN adaptive_strategy_versions AS strategy
                ON strategy.id = admission.strategy_version_id AND strategy.owner_id = :owner
            WHERE admission.account_id = :account ORDER BY admission.updated_at DESC, admission.id LIMIT 100
        ''', scope)
        if admissions:
            approval_rules=review_policy(connection,account_id)
            shadow_plans=rows(connection, """
                SELECT origin_strategy_version_id,state,payload FROM adaptive_trading_plans
                WHERE account_id=:account AND execution_mode='SHADOW'
            """,scope)
            for admission in admissions:
                version_plans=[plan for plan in shadow_plans if plan['origin_strategy_version_id']==admission['strategy_version_id']]
                gate_evidence=admission.pop('gate_evidence')
                admission['revalidation_job']=gate_evidence.get('revalidation_job')
                admission['revalidation_required']=gate_evidence.get('revalidation_required',False)
                admission['shadow_gate_preview']=evaluate_shadow_gate(gate_evidence,version_plans,approval_rules,
                    account['initial_capital'],max_drawdown=mandate.get('max_drawdown_ratio') if mandate else None)
        events = rows(connection, '''
            SELECT id, symbol, event_type, target_type, target_id, occurred_at,
                payload->>'reason' AS reason, payload->>'error_code' AS error_code
            FROM adaptive_engine_events WHERE owner_id = :owner AND account_id = :account
            AND (event_type LIKE '%RISK%' OR event_type LIKE '%PROTECT%' OR event_type LIKE '%RECONCIL%')
            ORDER BY occurred_at DESC, id DESC LIMIT 100
        ''', scope)
        journals = rows(connection, '''
            SELECT j.id, j.strategy_version_id, j.state, j.updated_at, j.client_order_id,
                revision.client_order_id AS protection_client_id,
                j.payload->'intent'->>'symbol' AS symbol,
                COALESCE(CAST(j.payload->>'position_revision' AS integer),0) AS position_revision,
                (j.state='PROTECTED' AND j.payload->>'parent_id' IS NULL) AS can_manage_protection,
                COALESCE(j.payload->>'position_action', j.payload->>'management_action') AS position_action,
                COALESCE(revision.payload->'protection_result'->>'stop_loss_trigger',
                    j.payload->'protection_result'->>'stop_loss_trigger',j.payload->'intent'->>'stop_loss') AS stop_loss,
                COALESCE(revision.payload->'protection_result'->>'take_profit_trigger',
                    j.payload->'protection_result'->>'take_profit_trigger',j.payload->'intent'->>'take_profit') AS take_profit,
                COALESCE(j.payload->'reconciliation'->>'order_id', j.payload->'exchange_result'->>'order_id') AS order_id,
                COALESCE(j.payload->'reconciliation'->>'filled_quantity',
                    j.payload->'exchange_result'->>'filled_quantity') AS filled_quantity,
                COALESCE(j.payload->'reconciliation'->>'protected',
                    j.payload->'exchange_result'->>'protected') AS protection_status,
                COALESCE(revision.payload->'protection_result'->>'sl_order_id', j.payload->'protection_result'->>'sl_order_id',
                    j.payload->'reconciliation'->'protection'->>'sl_order_id',
                    j.payload->'exchange_result'->'protection'->>'sl_order_id') AS stop_order_id,
                COALESCE(revision.payload->'protection_result'->>'tp_order_id', j.payload->'protection_result'->>'tp_order_id',
                    j.payload->'reconciliation'->'protection'->>'tp_order_id',
                    j.payload->'exchange_result'->'protection'->>'tp_order_id') AS take_profit_order_id,
                j.payload->>'ledger_status' AS ledger_status, j.payload->>'fill_cost_status' AS fill_cost_status,
                j.payload->>'reconcile_error' AS reconcile_error,
                j.payload->'native_reconciliation'->>'fill_cost_status' AS native_receipt_status,
                j.payload->'native_reconciliation'->>'observed_at' AS native_receipt_observed_at,
                j.payload->'native_reconciliation'->'historical_binding_recorded' AS native_historical_binding_recorded,
                j.payload->'native_reconciliation'->'assessment' AS native_order_assessment,
                j.payload->'native_fill_ledger'->>'status' AS native_ledger_status,
                j.payload->'native_fill_ledger'->>'funding_coverage' AS native_funding_coverage,
                j.payload->>'management_action' IS NULL AND COALESCE(j.payload->>'exchange', '') IN ('binance', 'hyperliquid')
                    AS can_review_order
            FROM adaptive_execution_journal j LEFT JOIN adaptive_execution_journal revision
                ON revision.id = j.payload->>'protection_revision' AND revision.account_id = j.account_id
            WHERE j.account_id = :account
            ORDER BY j.updated_at DESC, j.id DESC LIMIT 100
        ''', scope)
        bindings = _execution_bindings(connection, scope)
        wallets = (_wallets(connection, account_id, (mandate['exchange'],))
                   if mandate and any(journal['state'] == 'PROTECTED' for journal in journals) else {})
        review_snapshots = rows(connection, '''
            SELECT snapshot_id, symbol, source, observed_at FROM (
                SELECT DISTINCT ON (e.context->>'snapshot_id') e.context->>'snapshot_id' AS snapshot_id,
                    e.symbol, e.market_source AS source, e.context->'original_snapshot'->>'timestamp' AS observed_at,
                    e.created_at
                FROM reflection_episodes e WHERE e.account_id = :account
                    AND e.context->>'snapshot_id' IS NOT NULL
                    AND e.context->'original_snapshot'->>'environment' = 'mainnet'
                    AND json_typeof(e.context->'original_snapshot'->'portfolio') = 'object'
                    AND json_typeof(e.context->'original_snapshot'->'risk_state') = 'object'
                    AND json_typeof(e.context->'decision') = 'object'
                    AND e.market_source IN ('binance', 'hyperliquid')
                ORDER BY e.context->>'snapshot_id', e.created_at DESC, e.id DESC
            ) AS evidence ORDER BY created_at DESC, snapshot_id DESC LIMIT 100
        ''', scope)
    if wallets:
        _protection_observations(mandate, wallets[mandate['exchange']], journals)
    for journal in journals:
        journal.pop('protection_client_id', None)
    policy = runtime_policy(limits, account['max_leverage']) if limits and account['engine_type'] == 'FACTOR_DRIVEN' else None
    report = risk_heartbeat(account_id, policy, adaptive, native_shadow)
    return {'engine_type': account['engine_type'], 'execution_mode':account['execution_mode'], 'limits': limits.model_dump() if limits else None,
            'risk_error': risk_error, 'mandate': mandate, 'capital': capital,
            'admissions': admissions, 'events': events, 'journals': journals, 'bindings': bindings, 'heartbeat': report,
            'review_snapshots': review_snapshots,'local_authorization':local_authorization,
            'native_live_observation':live_observation,'risk_source':venue,
            'live_dispatch_enabled':dispatch_enabled(), 'configured_symbols':adaptive['symbols'] if adaptive else [],
            'runtime_policy':policy.model_dump() if policy else None}


def _observed_hourly_distribution(values, times):
    """Descriptive raw equity changes between adjacent UTC hour-end observations.

    Do not interpolate missing observations, annualize partial history, or
    interpret wallet transfers as strategy returns.
    """
    from statistics import median, stdev
    hourly = {}
    for value, at in zip(values, times):
        stamp = at.timestamp()
        hour = int(stamp // 3600)
        if stamp >= (hour + 1) * 3600 - 600:
            hourly[hour] = value
    changes = [float(hourly[hour] / hourly[hour-1] - 1)
               for hour in sorted(hourly) if hour-1 in hourly and hourly[hour-1] > 0]
    if not changes:
        return {'sample_count': 0, 'status': 'INSUFFICIENT_ADJACENT_HOUR_END_OBSERVATIONS'}
    ordered = sorted(changes)
    tail_count = len(ordered) // 20
    return {'sample_count': len(ordered), 'status': 'OBSERVED',
            'median_change': median(ordered), 'sample_stddev': stdev(ordered) if len(ordered) >= 2 else None,
            'worst_change': ordered[0], 'best_change': ordered[-1],
            'lower_tail_mean': sum(ordered[:tail_count])/tail_count if tail_count >= 2 else None,
            'lower_tail_count': tail_count if tail_count >= 2 else 0,
            'lower_tail_status': 'OBSERVED' if tail_count >= 2 else 'INSUFFICIENT_TAIL_OBSERVATIONS',
            'basis': 'ADJACENT_UTC_HOURS_LAST_OBSERVATION_WITHIN_10_MINUTES_OF_END'}


def _performance(history):
    observations = [item for item in reversed(history) if item['equity'] is not None]
    values = [Decimal(item['equity']) for item in observations]
    if len(values) < 2:
        return None
    first, last = values[0], values[-1]
    peak = first
    drawdown = None
    peak_at = 0
    longest = 0
    times = [datetime.fromisoformat(str(item['observed_at']).replace('Z','+00:00')) for item in observations]
    times = [at if at.tzinfo else at.replace(tzinfo=timezone.utc) for at in times]
    episodes = []
    trough_at = None
    def episode(end, recovered):
        return {'peak_at': observations[peak_at]['observed_at'], 'trough_at': observations[trough_at]['observed_at'],
                'end_at': observations[end]['observed_at'], 'recovered': recovered,
                'depth_ratio': str((values[peak_at]-values[trough_at])/values[peak_at]),
                'duration_seconds': int((times[end]-times[peak_at]).total_seconds())}
    for i, value in enumerate(values):
        if value >= peak:
            if i > peak_at + 1:
                longest = max(longest, int((times[i]-times[peak_at]).total_seconds()))
            if trough_at is not None:
                episodes.append(episode(i,True))
                trough_at = None
            peak, peak_at = value, i
        elif peak > 0 and (trough_at is None or value < values[trough_at]):
            trough_at = i
        if peak > 0:
            drawdown = max(drawdown or 0, (peak - value) / peak)
    underwater = int((times[-1]-times[peak_at]).total_seconds()) if last < peak else 0
    if trough_at is not None:
        episodes.append(episode(len(values)-1,False))
    deepest = max(episodes,key=lambda x: Decimal(x['depth_ratio'])) if episodes else None
    return {'change': str(last - first), 'return_ratio': str((last - first) / first) if first > 0 else None,
            'max_drawdown_ratio': str(drawdown) if drawdown is not None else None,
            'observations': len(values), 'from': observations[0]['observed_at'], 'to': observations[-1]['observed_at'],
            'longest_observed_drawdown_seconds': max(longest, underwater) if first > 0 else None,
            'current_observed_drawdown_seconds': underwater if first > 0 else None,
            'performance_basis': 'RAW_EQUITY_SNAPSHOTS_NOT_CASH_FLOW_ADJUSTED',
            'observed_drawdown_episode_count': len(episodes), 'deepest_observed_drawdown': deepest,
            'observed_hourly_distribution': _observed_hourly_distribution(values,times)}


def _strategy_performance(plans, live_ledgers):
    groups = {}
    for entries, execution_mode in ((plans, None), (live_ledgers, 'LIVE')):
        for record in entries:
            evidence = record['attribution']
            if evidence is None or evidence['status'] != 'RECONCILED':
                continue
            strategy_id = record['origin_strategy_version_id']
            mode = execution_mode or record['execution_mode']
            result = groups.setdefault((strategy_id, mode), {
                'strategy_version_id': strategy_id, 'execution_mode': mode,
                'ledger_count': 0, 'net_pnl': Decimal(0),
            })
            result['net_pnl'] += Decimal(evidence['ledger_net_pnl'])
            result['ledger_count'] += 1
    return [{**value, 'net_pnl': str(value['net_pnl'])} for value in groups.values()]


def attribution(owner, account_id):
    scope = {'account': account_id, 'owner': owner}
    with read_engine().connect() as connection:
        require_owned_account(account_id, owner, connection=connection)
        history, snapshot_status = equity_series(connection, account_id)
        from services.trading_portfolio import hourly_equity_risk
        risk_observations = hourly_equity_risk(connection, account_id)
        decisions = rows(connection, '''
            SELECT id, symbol, operation, executed = 'true' AS executed, realized_pnl, pnl_updated_at,
                CASE WHEN hyperliquid_environment = 'mainnet' THEN COALESCE(exchange, 'hyperliquid') END AS source,
                decision_source_type, decision_time AS observed_at, prompt_template_id, order_id,
                hyperliquid_order_id AS exchange_order_id, tp_order_id, sl_order_id
            FROM ai_decision_logs WHERE account_id = :account ORDER BY decision_time DESC, id DESC LIMIT 100
        ''', scope)
        reflections = rows(connection, '''
            SELECT id, trade_id, symbol, market_source, status, reflection_run_id, error_code,
                created_at, closed_at, reflection, COALESCE(reflection->>'summary',reflection->>'lesson') AS summary
            FROM reflection_episodes WHERE account_id = :account ORDER BY created_at DESC, id DESC LIMIT 100
        ''', scope)
        plans = rows(connection, '''
            SELECT id, symbol, state, execution_mode, revision, origin_strategy_version_id,
                created_at, payload->'fill_ledger' AS fill_ledger,
                payload->'position'->>'quantity' AS remaining_quantity,
                payload->'position'->>'avg_cost' AS average_cost,
                payload->'position'->>'stop_loss' AS stop_loss, payload->'position'->>'take_profit' AS take_profit,
                payload->'expires_at' AS expires_at,
                state = 'ENTRY_PENDING' AND execution_mode = 'SHADOW'
                    AND COALESCE(payload->>'position', '{}') = '{}'
                    AND COALESCE(payload->>'fill_ledger', '{}') = '{}' AS can_cancel
            FROM adaptive_trading_plans WHERE account_id = :account ORDER BY created_at DESC, id DESC LIMIT 100
        ''', scope)
        plan_events = rows(connection, '''
            SELECT e.id, e.target_id AS plan_id, e.event_type, e.occurred_at,
                e.payload->>'old_state' AS old_state, e.payload->>'new_state' AS new_state,
                COALESCE(e.payload->>'cancellation_reason', e.payload->>'reason') AS reason,
                e.payload->>'revision' AS revision
            FROM adaptive_engine_events e JOIN (
                SELECT id FROM adaptive_trading_plans WHERE account_id = :account
                ORDER BY created_at DESC, id DESC LIMIT 100
            ) selected ON selected.id = e.target_id
            WHERE e.account_id = :account AND e.owner_id = :owner AND e.target_type = 'plan'
            ORDER BY e.occurred_at DESC, e.id DESC LIMIT 500
        ''', scope)
        live_ledgers = rows(connection, '''
            SELECT id, payload->'intent'->>'symbol' AS symbol, state,
                strategy_version_id AS origin_strategy_version_id, updated_at,
                payload->>'ledger_status' AS ledger_status, payload->'fill_ledger' AS fill_ledger
            FROM adaptive_execution_journal
            WHERE account_id = :account AND payload->>'parent_id' IS NULL
            ORDER BY updated_at DESC, id DESC LIMIT 100
        ''', scope)
    from services.trading_plans.position_kernel import attribute

    from services.research_math import fill_shortfall
    for record in plans + live_ledgers:
        ledger = record.pop('fill_ledger')
        record['attribution'] = {**attribute(ledger), 'shortfall': fill_shortfall(ledger)} if ledger else None
    return {'decisions': decisions, 'reflections': reflections, 'plans': plans, 'live_ledgers': live_ledgers,
            'plan_events': plan_events,
            'hyperliquid_equity': snapshot_status,
            'risk_observations': risk_observations,
            'strategy_performance': _strategy_performance(plans, live_ledgers),
            'performance': {source: _performance(items) for source, items in history.items()}}

def plan_evidence(owner,account_id):
    with read_engine().connect() as connection:
        require_owned_account(account_id,owner,connection=connection)
        params={'account':account_id}
        plans=rows(connection, """SELECT id,symbol,origin_strategy_version_id,state,revision,execution_mode,
            created_at,payload FROM adaptive_trading_plans
            WHERE account_id=:account ORDER BY created_at DESC,id DESC LIMIT 100""",params)
        journals=rows(connection, """SELECT id,strategy_version_id,intent_id,client_order_id,state,
            updated_at,payload FROM adaptive_execution_journal
            WHERE account_id=:account ORDER BY updated_at DESC,id DESC LIMIT 100""",params)
    return {'plans':plans,'execution_journal':journals,'limit_per_collection':100,
            'authority':'READ_ONLY','orders_authorized':False}


def classic_decision_evidence(owner,account_id,source,days=30,outcome='all'):
    """Original attribution decision chain, scoped to the actual owner's account."""
    from sqlalchemy.exc import SQLAlchemyError
    from services.trading_portfolio import snapshot_engine
    args={'owner':owner,'account':account_id,'source':source,'days':days,'outcome':outcome}
    with read_engine().connect() as connection:
        require_owned_account(account_id,owner,connection=connection)
        records=rows(connection,"""
            SELECT id,symbol,operation,realized_pnl,decision_time AS observed_at,
                reason,decision_snapshot,decision_source_type,prompt_template_id,signal_trigger_id,
                hyperliquid_order_id AS exchange_order_id,tp_order_id,sl_order_id
            FROM ai_decision_logs
            WHERE account_id=:account AND COALESCE(exchange,'hyperliquid')=:source
              AND hyperliquid_environment='mainnet' AND executed='true' AND realized_pnl IS NOT NULL
              AND operation IN ('buy','sell','close') AND realized_pnl<>0
              AND created_at>=timezone('UTC',now())-CAST(:days AS integer)*interval '1 day'
              AND (:outcome='all' OR (:outcome='wins' AND realized_pnl>0) OR (:outcome='losses' AND realized_pnl<0))
            ORDER BY decision_time DESC,id DESC
        """,args)
        bindings=rows(connection,"""
            SELECT c.exchange,c.price_threshold,c.trigger_interval,c.scheduled_trigger_enabled,
                c.signal_pool_id,c.signal_pool_ids,c.enabled
            FROM account_strategy_configs c WHERE c.account_id=:account
        """,args)
        ids=list({r['signal_trigger_id'] for r in records if r['signal_trigger_id'] is not None})
        triggers=rows(connection,"""
            SELECT l.id,l.symbol,l.triggered_at,l.trigger_type,l.trigger_value,l.market_regime,p.pool_name,d.signal_name
            FROM signal_trigger_logs l LEFT JOIN signal_pools p ON p.id=l.pool_id
            LEFT JOIN signal_definitions d ON d.id=l.signal_id WHERE l.id=ANY(:ids)
        """,{'ids':ids}) if ids else []
    by_trigger={r['id']:r for r in triggers}
    fees={}
    order_ids=sorted({str(r[k]) for r in records for k in ('exchange_order_id','tp_order_id','sl_order_id') if r[k]})
    fee_status='no_original_binance_fee_source' if source=='binance' else 'not_configured'
    if source=='hyperliquid' and os.getenv('SNAPSHOT_DATABASE_URL') and order_ids:
        try:
            with snapshot_engine().connect() as connection:
                fees={str(r['order_id']):Decimal(r['fee']) for r in rows(connection,"""
                    SELECT order_id,sum(fee) AS fee FROM hyperliquid_trades
                    WHERE account_id=:account AND environment='mainnet' AND order_status='filled'
                      AND order_id=ANY(:ids) GROUP BY order_id HAVING count(*)=count(fee)
                """,{'account':account_id,'ids':order_ids})}
            fee_status='observed'
        except SQLAlchemyError:
            fee_status='unavailable'
    order_owners={}
    for r in records:
        for order in {str(r[k]) for k in ('exchange_order_id','tp_order_id','sl_order_id') if r[k]}:
            order_owners[order]=order_owners.get(order,0)+1
    groups={}
    for record in records:
        orders={str(record[k]) for k in ('exchange_order_id','tp_order_id','sl_order_id') if record[k]}
        fee=sum((fees[oid] for oid in orders),Decimal(0)) if orders and all(oid in fees and order_owners[oid]==1 for oid in orders) else None
        raw=record.pop('decision_snapshot')
        try:
            snapshot=json.loads(raw) if isinstance(raw,str) else raw or {}
        except json.JSONDecodeError:
            snapshot={}
        if not isinstance(snapshot,dict):
            snapshot={}
        record.update(entry_price=snapshot.get('max_price',snapshot.get('entry_price')),
            take_profit=snapshot.get('take_profit_price',snapshot.get('tp_price')),
            stop_loss=snapshot.get('stop_loss_price',snapshot.get('sl_price')),
            observed_fees=str(fee) if fee is not None else None,
            signal=by_trigger.get(record['signal_trigger_id']))
        pnl=Decimal(record['realized_pnl'])
        if not pnl:
            continue
        dimensions=[('total','all'),('symbol',record['symbol'] or 'UNKNOWN'),('operation',record['operation'])]
        trigger=record['signal']
        if trigger and (trigger.get('trigger_type') or '').startswith('factor:'):
            dimensions.append(('factor',trigger['trigger_type'].split(':',1)[1]))
        for kind,key in dimensions:
            group=groups.setdefault((kind,key),{'kind':kind,'key':key,'count':0,'wins':0,'gross_pnl':Decimal(0),'observed_fees':Decimal(0),'fee_covered':0})
            group['count']+=1
            group['wins']+=int(pnl>0)
            group['gross_pnl']+=pnl
            if fee is not None:
                group['observed_fees']+=fee
                group['fee_covered']+=1
    summaries=[{**g,'gross_pnl':str(g['gross_pnl']),'observed_fees':str(g['observed_fees']) if g['fee_covered'] else None,
                'win_rate':g['wins']/g['count'],
                'net_pnl':str(g['gross_pnl']-g['observed_fees']) if g['fee_covered']==g['count'] else None}
               for g in groups.values()]
    return {'items':records[:100],'total':len(records),'groups':summaries,'fee_status':fee_status,
            'bindings':bindings,'days':days,'source':source,'pnl_basis':'original_decision_log_nonzero_realized_pnl',
            'limit':100}
