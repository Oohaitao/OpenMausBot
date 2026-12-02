"""Native LIVE execution preflight: internal only, no model or API write entry."""
import os
import time

from sqlalchemy import text

from services.canonical_market.realtime_cache import read_cache
from services.evidence_hash import digest
from services.entry_candidate_service import validate_selection
from services.strategy_schema import MatchSettings
from services.trading_approval import approved_evidence
from services.trading_risk_policy import configured_limits
from services.trading_engines.live_identity_evidence import scope
from services.trading_engines.live_mandate import LiveLimits
from services.trading_engines.live_risk_observation import frozen_context,heartbeat_key
from services.trading_engines.live_journal import UNRESOLVED


def dispatch_enabled():
    return os.getenv('QUANT_LIVE_EXECUTION_OWNER')=='openmausbot' and os.getenv('QUANT_LIVE_EXECUTION_ENABLED')=='true'


def gate(connection,owner,account,version_id,symbol,*,closing,lease,exclude_id=None,expected_binding=None):
    if not dispatch_enabled() or not lease.owned():
        raise ValueError('LIVE_EXECUTION_DISABLED_OR_LEASE_LOST')
    binding,wallet=scope(connection,owner,account,lock=True)
    if expected_binding is not None and binding!=expected_binding:
        raise ValueError('LIVE_CAPITAL_BINDING_CHANGED')
    row=connection.execute(text("""
        SELECT a.execution_mode,a.is_active,a.max_leverage,m.enabled,m.limits,b.write_enabled,s.values,s.revision
        FROM accounts a JOIN adaptive_live_mandates m ON m.account_id=a.id AND m.owner_id=a.user_id
        JOIN exchange_account_bindings b ON b.id=m.identity_binding_id
        JOIN adaptive_account_settings s ON s.account_id=a.id
        WHERE a.id=:account AND a.user_id=:owner
    """),{'account':account,'owner':owner}).mappings().one()
    if row['execution_mode']!='LIVE' or not row['write_enabled'] or (not closing and (not row['enabled'] or row['is_active']!='true')):
        raise ValueError('LIVE_EXECUTION_SCOPE_DISABLED')
    if digest(row['limits'])!=binding['policy_hash'] or set(LiveLimits.model_fields)-set(row['limits']):
        raise ValueError('LIVE_MANDATE_POLICY_HASH_INVALID')
    limits=LiveLimits.model_validate(row['limits'])
    settings=MatchSettings.model_validate(row['values'])
    if symbol not in settings.symbols or symbol not in limits.symbols:
        raise ValueError('LIVE_SYMBOL_NOT_AUTHORIZED')
    version=connection.execute(text("""
        SELECT id,definition,definition_hash,state,deleted_at,evaluation_id
        FROM adaptive_strategy_versions WHERE id=:version AND owner_id=:owner FOR SHARE
    """),{'owner':owner,'version':version_id}).mappings().one_or_none()
    if not version or digest(version['definition'])!=version['definition_hash']:
        raise ValueError('LIVE_STRATEGY_HASH_INVALID')
    if not closing:
        proof=approved_evidence(connection,owner,account,version_id)
        admission=connection.execute(text("""
            SELECT state,evidence FROM adaptive_execution_admissions WHERE account_id=:account AND strategy_version_id=:version
        """),{'account':account,'version':version_id}).mappings().one_or_none()
        risk_hash=digest(configured_limits(connection,account,binding['exchange'],row['max_leverage']).model_dump())
        if (proof['blockers'] or (proof['report'] or {}).get('risk_policy_version')!=risk_hash
                or version['state']!='APPROVED' or version['deleted_at']
                or not admission or admission['state']!='LIVE_ELIGIBLE'
                or admission['evidence'].get('evaluation_id')!=proof['evaluation_id']
                or admission['evidence'].get('approval_review_id')!=proof['review_id']
                or admission['evidence'].get('risk_policy_version')!=risk_hash):
            raise ValueError('LIVE_APPROVAL_OR_ADMISSION_INVALID')
        if connection.execute(text("""
            SELECT EXISTS(SELECT 1 FROM adaptive_execution_journal WHERE account_id=:account
              AND state=ANY(:states) AND id<>COALESCE(:exclude,''))
        """),{'account':account,'states':list(UNRESOLVED),'exclude':exclude_id}).scalar_one():
            raise ValueError('LIVE_UNRESOLVED_ORDER')
    return binding,wallet,dict(row),dict(version),limits,settings


def current_risk(connection,owner,account):
    context=frozen_context(connection,owner,account)
    evidence=read_cache(heartbeat_key(account))
    rules=context['rules']
    if (os.getenv('QUANT_LIVE_RISK_OBSERVATION_OWNER')!='openmausbot'
            or evidence.get('scope')!='NATIVE_LIVE_OBSERVATION'
            or evidence.get('account_id')!=account or evidence.get('checks_passed') is not True
            or evidence.get('context_identity')!=context['identity']
            or not 0<=time.time()-evidence.get('completed_at',0)<=rules.risk_heartbeat_timeout_seconds):
        raise ValueError('LIVE_RISK_OBSERVATION_NOT_CURRENT')
    return context,evidence


def require_selection(pool,selection,version_id,account,symbol,settings,revision):
    if (pool['execution_mode']!='LIVE' or pool['account_id']!=account or pool['symbol']!=symbol
            or pool['market_source']!=settings.market_source or pool['configuration_revision']!=str(revision)):
        raise ValueError('LIVE_ENTRY_POOL_SCOPE_CHANGED')
    coverage=validate_selection(pool,selection)
    if coverage['status']!='COMPLETE' or coverage['selected_strategy_version_id']!=version_id:
        raise ValueError('LIVE_POOL_SELECTION_INCOMPLETE')
    return next(c for c in pool['candidates'] if c['strategy_version_id']==version_id)
