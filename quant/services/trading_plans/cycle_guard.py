"""Shadow cycle identity and post-inference freshness on the existing account schema."""
import time
from sqlalchemy import text

from services.evidence_hash import digest
from services.account_scope import require_owned_account
from services.strategy_schema import MatchSettings, TIMEFRAMES
from services.trading_risk_policy import configured_limits, runtime_policy

OPEN_STATES = ('ENTRY_PENDING','PARTIALLY_FILLED','POSITION_OPEN','POSITION_MANAGING','EXIT_PENDING','RECONCILIATION_REQUIRED')


def account_scope(connection, owner, account, *, lock=False):
    require_owned_account(account,owner,connection=connection)
    query = """
        SELECT a.id,a.initial_capital,a.max_leverage,a.ledger_currency,s.revision,s.values,s.effective_at
        FROM accounts a JOIN adaptive_account_settings s ON s.account_id=a.id
        WHERE a.id=:account AND a.user_id=:owner AND a.is_deleted IS FALSE
          AND a.is_active='true' AND a.engine_type='FACTOR_DRIVEN' AND a.execution_mode='SHADOW'
          AND NOT EXISTS (SELECT 1 FROM adaptive_live_mandates m WHERE m.account_id=a.id AND m.enabled IS TRUE)
    """
    row=connection.execute(text(query+(' FOR UPDATE OF a,s' if lock else '')),
                           {'account':account,'owner':owner}).mappings().one_or_none()
    if row is None:
        raise ValueError('SHADOW_ACCOUNT_SCOPE_CHANGED')
    return dict(row)


def owned_plan(connection, account, symbol, *, lock=False):
    query="""
        SELECT * FROM adaptive_trading_plans WHERE account_id=:account AND symbol=:symbol
          AND execution_mode='SHADOW' AND state=ANY(:states)
    """
    plans=connection.execute(text(query+(' FOR UPDATE' if lock else '')),
        {'account':account,'symbol':symbol,'states':list(OPEN_STATES)}).mappings().all()
    if len(plans)>1:
        raise ValueError('SHADOW_DUPLICATE_POSITION')
    return dict(plans[0]) if plans else None


def runtime_identity(connection, account, source, scope):
    args={'account':account}
    roles=[dict(row) for row in connection.execute(text("""
        SELECT id,agent_key,enabled,prompt_version,prompt_source_mode,soul_prompt_template_id,
            timeout_seconds,memory_read_enabled
        FROM account_agent_configs WHERE account_id=:account AND agent_key IN ('analysis','decision')
        ORDER BY agent_key
    """),args).mappings()]
    models=[dict(row) for row in connection.execute(text("""
        SELECT c.agent_key,b.model_id,b.priority,b.enabled,m.enabled AS model_enabled,
            m.model_key,b.temperature,b.reasoning_effort,b.max_output_tokens
        FROM account_agent_model_bindings b JOIN account_agent_configs c ON c.id=b.agent_config_id
        JOIN llm_models m ON m.id=b.model_id
        WHERE c.account_id=:account AND c.agent_key IN ('analysis','decision')
        ORDER BY c.agent_key,b.priority,b.id
    """),args).mappings()]
    settings=[list(row) for row in connection.execute(text("""
        SELECT key,value FROM system_configs WHERE key IN (:risk,:approval,:research,:market) OR key LIKE :profiles
        ORDER BY key
    """),{'risk':f'agent_risk.{account}','approval':f'adaptive.ecosystem.{account}',
          'research':f'adaptive.research.v25.{account}',
          'market':f'market_context.{account}.FACTOR_DRIVEN','profiles':f'market_context.{account}.FACTOR_DRIVEN.%'})]
    limits=configured_limits(connection,account,source,scope['max_leverage'])
    policy=runtime_policy(limits,scope['max_leverage'])
    return digest({'limits':limits.model_dump(),'risk':policy.model_dump(),'roles':roles,
        'models':models,'settings':settings,'initial_capital':str(scope['initial_capital'])})


def freeze(connection,owner,account,symbol,source,snapshot_id,pool,position=None,*,as_of=None):
    scope=account_scope(connection,owner,account)
    config=MatchSettings.model_validate(scope['values'])
    if symbol not in config.symbols or source!=config.market_source:
        raise ValueError('CYCLE_CONFIGURATION_CHANGED')
    at=int(time.time() if as_of is None else as_of)
    width=TIMEFRAMES[config.execution_timeframe]
    evidence={candidate['strategy_version_id']:{
        'definition_hash':candidate['definition_hash'],'evaluation_id':candidate['evaluation_id']}
        for candidate in pool['candidates'] if 'definition_hash' in candidate}
    if position:
        version=connection.execute(text("""
            SELECT definition_hash,evaluation_id FROM adaptive_strategy_versions
            WHERE id=:version AND owner_id=:owner
        """),{'version':position['origin_strategy_version_id'],'owner':owner}).mappings().one()
        evidence[position['origin_strategy_version_id']]=dict(version)
    value={'account_id':account,'owner_id':owner,'symbol':symbol,'execution_exchange':source,
        'execution_mode':'SHADOW','capital_identity':f'SHADOW:{account}','snapshot_id':snapshot_id,
        'market_asof':at,'width':width,'deadline':(at//width+1)*width,'configuration_revision':str(scope['revision']),
        'runtime_identity':runtime_identity(connection,account,source,scope),
        'position_id':position['id'] if position else None,'position_revision':position['revision'] if position else 0,
        'position_hash':digest({k:v for k,v in position['payload'].items() if k!='last_reconciled_at'}) if position else None,'pool_hash':pool['pool_hash'],
        'strategy_evidence':evidence}
    return {**value,'cycle_id':digest(value)}


def remaining_deadline(envelope):
    return time.monotonic()+max(0,envelope['deadline']-time.time())


def check(connection,envelope,*,lock=False):
    if time.time()>=envelope['deadline']:
        raise ValueError('CYCLE_EXPIRED')
    owner,account=envelope['owner_id'],envelope['account_id']
    scope=account_scope(connection,owner,account,lock=lock)
    if str(scope['revision'])!=envelope['configuration_revision']:
        raise ValueError('CYCLE_CONFIGURATION_CHANGED')
    if runtime_identity(connection,account,envelope['execution_exchange'],scope)!=envelope['runtime_identity']:
        raise ValueError('CYCLE_MODEL_OR_POLICY_CHANGED')
    for version_id,evidence in envelope['strategy_evidence'].items():
        version=connection.execute(text("""
            SELECT definition,definition_hash,evaluation_id FROM adaptive_strategy_versions
            WHERE id=:version AND owner_id=:owner AND deleted_at IS NULL
        """+(' FOR SHARE' if lock else '')),{'version':version_id,'owner':owner}).mappings().one_or_none()
        if (not version or version['definition_hash']!=evidence['definition_hash']
                or digest(version['definition'])!=evidence['definition_hash']
                or version['evaluation_id']!=evidence['evaluation_id']):
            raise ValueError('CYCLE_STRATEGY_EVIDENCE_CHANGED')
    plan=owned_plan(connection,account,envelope['symbol'],lock=lock)
    if ((plan['id'] if plan else None)!=envelope['position_id']
            or (plan['revision'] if plan else 0)!=envelope['position_revision']
            or (digest({k:v for k,v in plan['payload'].items() if k!='last_reconciled_at'}) if plan else None)!=envelope['position_hash']):
        raise ValueError('CYCLE_POSITION_REVISION_CHANGED')
    return scope,plan
