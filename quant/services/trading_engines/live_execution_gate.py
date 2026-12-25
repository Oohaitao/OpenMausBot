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
from services.trading_engines.live_mandate import scope,LiveLimits
from services.trading_engines.live_risk_observation import frozen_context,heartbeat_key
from services.trading_engines.live_journal import UNRESOLVED


def dispatch_enabled():
    return os.getenv('QUANT_LIVE_EXECUTION_OWNER')=='openmausbot' and os.getenv('QUANT_LIVE_EXECUTION_ENABLED')=='true'


def gate(connection,owner,account,version_id,symbol,*,closing,lease,exclude_id=None,expected_binding=None,instrument=None):
    if not dispatch_enabled() or not lease.owned():
        raise ValueError('LIVE_EXECUTION_DISABLED_OR_LEASE_LOST')
    native=instrument is not None
    binding,wallet=scope(connection,owner,account,lock=True,market_type='US_EQUITY' if native else 'CRYPTO')
    if expected_binding is not None and binding!=expected_binding:
        raise ValueError('LIVE_CAPITAL_BINDING_CHANGED')
    row=connection.execute(text("""
        SELECT a.execution_mode,a.is_active,a.max_leverage,m.enabled,m.limits,b.write_enabled,s.values,s.revision
        FROM accounts a JOIN adaptive_live_mandates m ON m.account_id=a.id AND m.owner_id=a.user_id
        JOIN exchange_account_bindings b ON b.id=m.identity_binding_id
        LEFT JOIN adaptive_account_settings s ON s.account_id=a.id
        WHERE a.id=:account AND a.user_id=:owner
    """),{'account':account,'owner':owner}).mappings().one()
    if row['execution_mode']!='LIVE' or not row['write_enabled'] or (not closing and (not row['enabled'] or row['is_active']!='true')):
        raise ValueError('LIVE_EXECUTION_SCOPE_DISABLED')
    if not native and digest(row['limits'])!=binding['policy_hash']:
        raise ValueError('LIVE_MANDATE_POLICY_HASH_INVALID')
    limits=LiveLimits.model_validate(row['limits'])
    settings=None if native else MatchSettings.model_validate(row['values'])
    if not native and (symbol not in settings.symbols or symbol not in limits.symbols):
        raise ValueError('LIVE_SYMBOL_NOT_AUTHORIZED')
    version=connection.execute(text("""
        SELECT id,definition,definition_hash,state,deleted_at,evaluation_id
        FROM adaptive_strategy_versions WHERE id=:version AND owner_id=:owner FOR SHARE
    """),{'owner':owner,'version':version_id}).mappings().one_or_none()
    if not version or digest(version['definition'])!=version['definition_hash']:
        raise ValueError('LIVE_STRATEGY_HASH_INVALID')
    if native:
        definition=version['definition']
        if (definition.get('market_type')!='US_EQUITY' or str(definition.get('account_id'))!=str(account)
                or definition.get('instrument_id')!=instrument['instrument_id']
                or instrument['venue']!=binding['exchange'] or instrument['venue_symbol']!=symbol):
            raise ValueError('LIVE_POSITION_LINEAGE_CHANGED')
        if not closing:
            raise ValueError('EQUITY_LIVE_DISPATCH_NOT_ENABLED')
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

def equity_mandate_evidence(connection,owner,account,version_id,instrument,*,lock=False):
    """Read the existing account switch and approved strategy, without dispatch."""
    from services.account_scope import require_owned_account
    from services.canonical_market.source import require_market_instrument,equity_baseline
    require_owned_account(account,owner,connection=connection,market_type='US_EQUITY')
    item=require_market_instrument('US_EQUITY',instrument,connection=connection)
    row=connection.execute(text("""
        SELECT a.execution_mode,a.is_active,a.engine_type,a.ledger_currency,a.max_leverage,
            m.enabled,m.revision,m.exchange,m.identity_binding_id,m.policy_hash,
            cfg.value::jsonb->>'venue' AS configured_venue,
            b.status AS binding_status,b.write_enabled,b.verified_at,b.canonical_identity_digest,
            b.engine_type AS binding_engine
        FROM accounts a LEFT JOIN adaptive_live_mandates m ON m.account_id=a.id AND m.owner_id=a.user_id
        LEFT JOIN exchange_account_bindings b ON b.id=m.identity_binding_id AND b.account_id=a.id
            AND b.exchange=m.exchange AND b.environment='mainnet'
        LEFT JOIN system_configs cfg ON cfg.key='equity.shadow.' || a.id::text
        WHERE a.id=:account AND a.user_id=:owner AND NOT a.is_deleted
    """+(' FOR UPDATE OF a' if lock else '')),{'account':account,'owner':owner}).mappings().one()
    blockers=[]
    if (row['execution_mode']!='LIVE' or row['is_active']!='true'
            or row['engine_type']!='FACTOR_DRIVEN' or row['ledger_currency']!='USD'):
        blockers.append('EQUITY_LIVE_ACCOUNT_REQUIRED')
    if not row['enabled'] or row['exchange']!=item['venue'] or row['configured_venue']!=item['venue']:
        blockers.append('EQUITY_LIVE_ACCOUNT_CONFIGURATION_REQUIRED')
    if (row['binding_status']!='ACTIVE' or not row['write_enabled'] or not row['verified_at']
            or row['binding_engine']!='FACTOR_DRIVEN' or not row['canonical_identity_digest']):
        blockers.append('LIVE_IDENTITY_NOT_OWNED')
    if item['instrument_type']!='PERPETUAL' or item.get('contract_multiplier')!=1:
        blockers.append('EQUITY_CONTRACT_UNIT_UNCONFIRMED')
    version=connection.execute(text("""
        SELECT v.definition,v.definition_hash,v.state,v.evaluation_id,e.report,
               d.state AS admission_state,d.evidence
        FROM adaptive_strategy_versions v
        LEFT JOIN adaptive_strategy_validation_runs e ON e.id=v.evaluation_id
            AND e.strategy_version_id=v.id AND e.owner_id=v.owner_id
        LEFT JOIN adaptive_execution_admissions d ON d.account_id=:account AND d.strategy_version_id=v.id
        WHERE v.id=:version AND v.owner_id=:owner AND v.deleted_at IS NULL
          AND v.definition->>'market_type'='US_EQUITY'
          AND v.definition->>'account_id'=CAST(:account AS text)
    """+(' FOR SHARE OF v' if lock else '')),{'account':account,'owner':owner,'version':version_id}).mappings().one_or_none()
    baseline=equity_baseline(item,connection=connection)
    if (not version or version['state']!='APPROVED' or digest(version['definition'])!=version['definition_hash']
            or version['definition'].get('instrument_id')!=instrument):
        blockers.append('EQUITY_APPROVED_STRATEGY_REQUIRED')
    else:
        report=version['report'] or {}; admission=version['evidence'] or {}
        if not baseline or report.get('baseline')!=baseline:
            blockers.append('EQUITY_REPLAY_BASELINE_REVALIDATION_REQUIRED')
        receipt=admission.get('equity_live_review') or {}
        if (version['admission_state']!='LIVE_ELIGIBLE' or
                admission.get('evaluation_id')!=version['evaluation_id'] or not admission.get('review_id')
                or receipt.get('instrument_id')!=instrument or receipt.get('baseline')!=report.get('baseline')):
            blockers.append('EQUITY_LIVE_ADMISSION_REQUIRED')
        else:
            risk=configured_limits(connection,account,item['venue'],row['max_leverage'])
            if receipt.get('risk_policy_version')!=digest(risk.model_dump()):
                blockers.append('RISK_POLICY_VERSION_CHANGED_REVALIDATION_REQUIRED')
            benchmark=report.get('benchmark_baseline')
            if benchmark:
                try:
                    reference=require_market_instrument('US_EQUITY',benchmark['instrument_id'],connection=connection)
                    current=equity_baseline(reference,connection=connection)
                except ValueError:
                    current=None
                if current!=benchmark:
                    blockers.append('EQUITY_REPLAY_BASELINE_REVALIDATION_REQUIRED')
    return {'market_type':'US_EQUITY','account_id':account,'instrument_id':instrument,
        'strategy_version_id':version_id,'baseline':baseline,'mandate_revision':row['revision'],
        'identity_binding_id':row['identity_binding_id'],'policy_hash':row['policy_hash'],
        'capital_identity_digest':row['canonical_identity_digest'],
        'local_blockers':sorted(set(blockers)),'orders_authorized':False,
        'remaining_gates':['AUTHENTICATED_CAPITAL_IDENTITY','COMPLETE_NATIVE_RISK_PROOF',
                           'EXPLICIT_LIVE_RUNTIME_HANDOFF']}
