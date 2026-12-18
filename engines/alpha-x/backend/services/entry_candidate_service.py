"""Original formal-seat entry pool: readiness is separate from matching rank."""
import time
from datetime import datetime
from uuid import NAMESPACE_URL,uuid4,uuid5

from sqlalchemy import text

from database.connection import read_engine
from services.account_scope import require_owned_account
from services.evidence_hash import canonical_json,digest
from services.factor_reads import factor_catalog,lock_factor_catalog
from services.factor_snapshot import collect_evidence
from services.strategy_match_preview import score_strategy
from services.trading_approval import approved_evidence
from services.trading_risk_policy import configured_limits
from services.strategy_schema import MatchSettings,StrategyDSL,TIMEFRAMES,registered_names

READINESS_REASONS={'MISSING_REQUIRED_FACTOR','FACTOR_CONDITION_FAILED','REGIME_NOT_ALLOWED'}


def _evaluation_sample(report):
    """Keep only the already published out-of-sample evidence with the candidate."""
    proof = report.get('validation_independence') or {}
    segment = (report.get('segments') or {}).get('oos') or {}
    metrics = segment.get('metrics') or {}
    costs = (segment.get('capital_ledger') or {}).get('cost_availability') or {}
    independent = (report.get('out_of_sample') is True and proof.get('independent') is True
                   and proof.get('selection_consumed') is False)
    return {'independent': independent, 'window': (report.get('windows') or {}).get('oos'),
            'dataset_hash': report.get('dataset_hash'), 'cost_model_hash': report.get('cost_model_hash'),
            'cost_parameters_hash': proof.get('cost_parameters_hash'), 'funding': report.get('funding_status'),
            'costs_available': all(costs.get(k) is True for k in ('fee_available','slippage_available','funding_available')),
            'trade_count': metrics.get('trade_count'), 'net_return': metrics.get('net_return')}


def build_entry_pool(connection,owner,account,symbol,source,*,observed_at=None,execution_mode="SHADOW"):
    at=int(time.time()) if observed_at is None else int(observed_at)
    require_owned_account(account,owner,connection=connection)
    if execution_mode not in ('SHADOW','LIVE'):
        raise ValueError('ENTRY_EXECUTION_MODE_INVALID')
    args={'owner':owner,'account':account,'source':source,'symbol':symbol,'mode':execution_mode}
    config=connection.execute(text("""
        SELECT s.revision,s.values,s.effective_at,a.max_leverage,m.exchange AS execution_exchange FROM adaptive_account_settings s
        JOIN accounts a ON a.id=s.account_id
        LEFT JOIN adaptive_live_mandates m ON m.account_id=a.id AND m.owner_id=a.user_id AND m.enabled IS TRUE
        WHERE a.id=:account AND a.user_id=:owner AND a.engine_type='FACTOR_DRIVEN'
          AND a.execution_mode=:mode AND a.is_deleted IS FALSE
          AND a.is_active='true' AND ((:mode='SHADOW' AND m.account_id IS NULL)
              OR (:mode='LIVE' AND m.account_id IS NOT NULL))
    """),args).mappings().one_or_none()
    if not config:
        raise ValueError('ACCOUNT_EXECUTION_CONFIGURATION_REQUIRED')
    settings=MatchSettings.model_validate(config['values'])
    if symbol not in settings.symbols or source!=settings.market_source:
        raise ValueError('POOL_OUTSIDE_ACCOUNT_CONFIGURATION')
    venue=config['execution_exchange'] if execution_mode=='LIVE' else source
    limits=configured_limits(connection,account,venue,config['max_leverage'])
    risk_hash=digest(limits.model_dump())
    timeframe=settings.symbol_overrides.get(symbol,settings.default_timeframe)
    lock_factor_catalog(connection)
    versions=connection.execute(text("""
        SELECT v.id,v.definition,v.definition_hash,v.state,v.approved_at,v.evaluation_id,
            e.state AS evaluation_state,e.strategy_hash,e.report
        FROM adaptive_strategy_versions v
        LEFT JOIN adaptive_strategy_validation_runs e ON e.id=v.evaluation_id AND e.owner_id=v.owner_id
            AND e.strategy_version_id=v.id
        WHERE v.owner_id=:owner AND v.deleted_at IS NULL
          AND EXISTS (SELECT 1 FROM adaptive_strategy_pool_seats s WHERE s.account_id=:account
              AND s.owner_id=:owner AND s.strategy_version_id=v.id)
        ORDER BY v.id
    """),args).mappings().all()
    names={row['name'] for row in factor_catalog(owner,connection=connection)['factors']}
    token=registered_names.set(frozenset(names))
    candidates=[]
    snapshots={}
    try:
        for version in versions:
            definition=version['definition']
            if symbol not in definition['symbols'] or source not in definition['market_sources']:
                continue
            try:
                dsl=StrategyDSL.model_validate(definition)
            except ValueError:
                candidates.append({'strategy_version_id':version['id'],'eligibility':False,'readiness':False,
                    'eligibility_reasons':['CURRENT_STRATEGY_DEFINITION_INVALID'],'readiness_reasons':[]})
                continue
            period=dsl.signal_timeframe or timeframe
            width=TIMEFRAMES[period]
            bucket=at//width*width
            requirements=tuple(sorted({(rule.name,rule.period) for rule in dsl.factor_requirements}))
            key=(period,bucket,requirements)
            if key not in snapshots:
                snapshots[key]=collect_evidence(connection,{**args,'owner_id':owner,'bar_end':bucket,
                    'observed_at':at},requirements)
            facts=snapshots[key]
            scored=score_strategy(version,dsl,facts,0)
            eligibility=set(scored['reject_reasons'])-READINESS_REASONS
            readiness=set(scored['reject_reasons']) & READINESS_REASONS
            if timeframe not in dsl.compatible_matching_timeframes:
                eligibility.add('MATCHING_TIMEFRAME_INCOMPATIBLE')
            if not version['approved_at'] or datetime.fromisoformat(version['approved_at']).timestamp()>at:
                eligibility.add('APPROVAL_NOT_AVAILABLE_ASOF')
            if datetime.fromisoformat(config['effective_at']).timestamp()>bucket:
                readiness.add('CONFIGURATION_NOT_EFFECTIVE_FOR_BUCKET')
            proof=approved_evidence(connection,owner,account,version['id'],as_of=at)
            eligibility.update(proof['blockers'])
            if execution_mode=='LIVE':
                admission=connection.execute(text("""
                    SELECT state,evidence FROM adaptive_execution_admissions
                    WHERE account_id=:account AND strategy_version_id=:version
                """),{**args,'version':version['id']}).mappings().one_or_none()
                if (not admission or admission['state']!='LIVE_ELIGIBLE'
                        or admission['evidence'].get('evaluation_id')!=proof['evaluation_id']
                        or admission['evidence'].get('approval_review_id')!=proof['review_id']
                        or admission['evidence'].get('risk_policy_version')!=risk_hash):
                    eligibility.add('LIVE_ADMISSION_EVIDENCE_CHANGED')
            if (version['report'] or {}).get('risk_policy_version')!=risk_hash:
                eligibility.add('RISK_POLICY_VERSION_CHANGED_REVALIDATION_REQUIRED')
            if dsl.direction=='observe':
                readiness.add('OBSERVATION_ONLY')
            signal_id=digest([account,source,symbol,execution_mode,version['id'],bucket])
            if connection.execute(text('SELECT EXISTS (SELECT 1 FROM adaptive_engine_events WHERE event_key=:key)'),
                    {'key':'entry-signal:'+signal_id}).scalar_one():
                readiness.add('ENTRY_SIGNAL_ALREADY_RESERVED')
            candidates.append({'strategy_version_id':version['id'],'definition_hash':version['definition_hash'],
                'definition':definition,'evaluation_id':version['evaluation_id'],
                'holding_policy':(version['report'] or {}).get('holding_policy'),
                'evaluation_sample':_evaluation_sample(version['report'] or {}),
                'factor_evidence':facts,'factor_evidence_hash':digest(facts),
                'signal_id':signal_id,'signal_closed_at':bucket,'signal_timeframe':period,
                'signal_valid_until':bucket+width,'eligibility':not eligibility,'readiness':not readiness,
                'eligibility_reasons':sorted(eligibility),'readiness_reasons':sorted(readiness)})
    finally:
        registered_names.reset(token)
    result={'account_id':account,'symbol':symbol,'market_source':source,'execution_mode':execution_mode,
        'matching_timeframe':timeframe,'configuration_revision':str(config['revision']),
        'candidates':candidates,'total_count':len(candidates),
        'ready_ids':[c['strategy_version_id'] for c in candidates if c['eligibility'] and c['readiness']]}
    identity=digest(result)
    return {**result,'market_asof':at,'comparison_identity':identity,'pool_hash':digest({**result,'market_asof':at}),
            'orders_submitted':0}


def preview(owner,account,symbol,source,execution_mode="SHADOW"):
    with read_engine().connect().execution_options(isolation_level='REPEATABLE READ') as connection:
        return build_entry_pool(connection,owner,account,symbol,source,execution_mode=execution_mode)


def wait_pool_hash(cycle):
    if (cycle.get('status') == 'WAIT' and cycle.get('reason') in ('NO_SELECTION', 'NO_READY_OPPORTUNITY')
            and not cycle.get('candidates') and cycle.get('market_source')):
        return cycle.get('pool_hash')


def wait_pools(connection, owner, account, hashes):
    """旧候选池用完整摘要作事件键。一次读取查询窗口所需的原记录，不为每次等待重查历史。"""
    keys = ['POOL_NO_READY_OPPORTUNITY:' + value for value in set(hashes) if value]
    if not keys:
        return {}
    rows = connection.execute(text("""
        SELECT id, symbol, available_at, payload FROM adaptive_engine_events
        WHERE owner_id=:owner AND account_id=:account AND event_type='POOL_NO_READY_OPPORTUNITY'
          AND event_key=ANY(:keys) AND event_key='POOL_NO_READY_OPPORTUNITY:' || (payload->>'pool_hash')
    """), {'owner':owner, 'account':account, 'keys':keys}).mappings()
    return {row.payload['pool_hash']: row for row in rows}


def attach_wait_pool(cycle, symbol, observed_at, pools):
    row = pools.get(wait_pool_hash(cycle))
    if not row or row.symbol != symbol or row.available_at > observed_at:
        return cycle
    pool = row.payload
    if (pool.get('market_source') != cycle['market_source'] or not 0 < (pool.get('market_asof') or 0) <= observed_at
            or pool.get('ready_ids') != [] or not pool.get('candidates')):
        return cycle
    return {**cycle, **pool_diagnostics(pool), 'pool_event_id': row.id, 'pool_available_at': row.available_at}


def with_wait_evidence(connection, owner, account, symbol, observed_at, cycle):
    """Older WAIT events only retain the hash. Never substitute today's candidate pool."""
    pools = wait_pools(connection, owner, account, [wait_pool_hash(cycle)])
    return attach_wait_pool(cycle, symbol, observed_at, pools)


def pool_diagnostics(pool):
    """Count each reason group once per candidate, keeping mixed causes visible."""
    counts = {}
    candidates = []
    for item in pool['candidates']:
        evidence = item.get('factor_evidence') or {}
        missing = evidence.get('missing', [])
        readiness = set(item.get('readiness_reasons', []))
        groups = set()
        if missing or 'MISSING_REQUIRED_FACTOR' in readiness:
            groups.add('DATA_GAP')
        if readiness & {'FACTOR_CONDITION_FAILED', 'REGIME_NOT_ALLOWED'}:
            groups.add('CONDITION_WAIT')
        if readiness - READINESS_REASONS:
            groups.add('SIGNAL_WAIT')
        if item.get('eligibility_reasons'):
            groups.add('ADMISSION_OR_RISK')
        if item['strategy_version_id'] in pool['ready_ids']:
            groups.add('READY')
        for group in groups:
            counts[group] = counts.get(group, 0) + 1
        summary = {key: item.get(key) for key in (
            'strategy_version_id', 'definition_hash', 'evaluation_id', 'signal_id', 'signal_timeframe', 'signal_closed_at', 'signal_valid_until',
            'factor_evidence_hash', 'eligibility', 'readiness', 'eligibility_reasons', 'readiness_reasons')}
        definition = item.get('definition') or {}
        summary.update(name=definition.get('name'), direction=definition.get('direction'),
                       factor_requirements=definition.get('factor_requirements'), missing=missing,
                       groups=sorted(groups), factors=[{key: fact.get(key) for key in (
                           'name', 'period', 'value', 'unit', 'source_bar_closed_at', 'available_at', 'factor_value_id',
                           'definition_hash')} for fact in evidence.get('factors', [])])
        candidates.append(summary)
    return {**{key: pool.get(key) for key in ('pool_hash', 'ready_ids', 'matching_timeframe',
            'configuration_revision', 'market_asof')}, 'candidates': candidates, 'candidate_counts': counts}


def validate_selection(pool,selection):
    expected=set(pool['ready_ids'])
    compared=selection['compared_strategy_version_ids']
    if len(compared)!=len(set(compared)) or not set(compared)<=expected:
        raise ValueError('POOL_COMPARISON_SCOPE_INVALID')
    complete=set(compared)==expected
    selected=selection['selected_strategy_version_id']
    if selected is not None and (selected not in expected or selected not in compared):
        raise ValueError('POOL_SELECTION_OUTSIDE_ELIGIBLE_SCOPE')
    if selected is not None and not complete:
        raise ValueError('POOL_COMPARISON_INCOMPLETE')
    return {'status':'COMPLETE' if complete else 'PARTIAL','total_ready':len(expected),
        'compared_ids':compared,'unexamined_ids':sorted(expected-set(compared)),
        'selected_strategy_version_id':selected,'pool_hash':pool['pool_hash']}



def persist_pool_evidence(connection,owner,account,pool):
    """Persist the exact already-compared factor evidence in the caller's transaction."""
    if pool['account_id']!=account or pool['execution_mode'] not in ('SHADOW','LIVE'):
        raise ValueError('ENTRY_SIGNAL_SCOPE_CHANGED')
    require_owned_account(account,owner,connection=connection)
    by_strategy={}
    for candidate in pool['candidates']:
        facts=candidate.get('factor_evidence')
        if facts is None:
            continue
        content_hash=digest(facts)
        if content_hash!=candidate['factor_evidence_hash']:
            raise ValueError('ENTRY_FACTOR_EVIDENCE_CHANGED')
        identity=digest([account,pool['symbol'],pool['market_source'],candidate['signal_timeframe'],
                         candidate['signal_closed_at'],pool['market_asof'],content_hash])
        snapshot_id=str(uuid5(NAMESPACE_URL,'openmausbot:entry-factor:'+identity))
        values={'id':snapshot_id,'account':account,'symbol':pool['symbol'],'source':pool['market_source'],
            'period':candidate['signal_timeframe'],'closed':candidate['signal_closed_at'],
            'asof':pool['market_asof'],'hash':content_hash,'evidence':canonical_json(facts)}
        connection.execute(text("""
            INSERT INTO adaptive_factor_snapshots
              (id,account_id,symbol,market_source,matching_timeframe,bar_closed_at,asof_at,available_at,evidence,value_hash)
            VALUES (:id,:account,:symbol,:source,:period,:closed,:asof,:asof,CAST(:evidence AS json),:hash)
            ON CONFLICT(id) DO NOTHING
        """),values)
        stored=connection.execute(text("""
            SELECT account_id,symbol,market_source,matching_timeframe,bar_closed_at,asof_at,value_hash
            FROM adaptive_factor_snapshots WHERE id=:id
        """),values).one()
        if tuple(stored)!=(account,pool['symbol'],pool['market_source'],candidate['signal_timeframe'],
                           candidate['signal_closed_at'],pool['market_asof'],content_hash):
            raise ValueError('ENTRY_FACTOR_SNAPSHOT_CONFLICT')
        by_strategy[candidate['strategy_version_id']]=snapshot_id
    return by_strategy

def reserve_signal(connection,owner,account,symbol,source,version_id,*,pool):
    """Internal only: same account transaction as the future shadow-plan creation."""
    mode=pool['execution_mode']
    args={'owner':owner,'account':account,'symbol':symbol,'source':source,'version':version_id,'mode':mode}
    locked=connection.execute(text("""
        SELECT a.id FROM accounts a WHERE a.id=:account AND a.user_id=:owner
          AND a.is_deleted IS FALSE AND a.execution_mode=:mode AND a.engine_type='FACTOR_DRIVEN'
          AND ((:mode='SHADOW' AND NOT EXISTS (SELECT 1 FROM adaptive_live_mandates m WHERE m.account_id=a.id AND m.enabled IS TRUE))
            OR (:mode='LIVE' AND EXISTS (SELECT 1 FROM adaptive_live_mandates m WHERE m.account_id=a.id AND m.owner_id=:owner AND m.enabled IS TRUE)))
        FOR UPDATE
    """),args).scalar_one_or_none()
    if locked is None or pool['account_id']!=account or pool['symbol']!=symbol or pool['market_source']!=source:
        raise ValueError('ENTRY_SIGNAL_SCOPE_CHANGED')
    current=build_entry_pool(connection,owner,account,symbol,source,execution_mode=mode)
    if current['comparison_identity']!=pool['comparison_identity']:
        raise ValueError('ENTRY_POOL_CHANGED')
    if version_id not in current['ready_ids']:
        raise ValueError('ENTRY_SIGNAL_NOT_READY')
    candidate=next(c for c in current['candidates'] if c['strategy_version_id']==version_id)
    now=int(time.time())
    if now>=candidate['signal_valid_until']:
        raise ValueError('ENTRY_SIGNAL_EXPIRED')
    snapshots=persist_pool_evidence(connection,owner,account,pool)
    changed=connection.execute(text("""
        INSERT INTO adaptive_engine_events (id,owner_id,account_id,symbol,event_type,target_type,target_id,
            event_key,occurred_at,available_at,payload)
        VALUES (:id,:owner,:account,:symbol,'ENTRY_SIGNAL_RESERVED','strategy',:version,:key,:now,:now,CAST(:payload AS json))
        ON CONFLICT(event_key) DO NOTHING
    """),{**args,'id':str(uuid4()),'key':'entry-signal:'+candidate['signal_id'],'now':now,
           'payload':canonical_json({'signal_id':candidate['signal_id'],'signal_closed_at':candidate['signal_closed_at'],
                'market_source':source,'execution_mode':mode,'factor_evidence_hash':candidate['factor_evidence_hash'],
                'pool_hash':pool['pool_hash'],'factor_snapshot_id':snapshots[version_id],
                'factor_snapshot_ids':sorted(set(snapshots.values())),
                'compared_pool_identity':pool['comparison_identity']})}).rowcount
    if changed!=1:
        raise ValueError('ENTRY_SIGNAL_ALREADY_RESERVED')
    return candidate['signal_id']
