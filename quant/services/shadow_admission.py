"""Compute original shadow gate evidence without granting capital execution."""
import math
import time


def observation_evidence(evidence,observed_at):
    """Only a successful shadow reconciliation caller may accrue intervals."""
    current=int(observed_at)
    previous=evidence.get('last_observed_at') or current
    gap=current-previous
    return {**evidence,'last_observed_at':current,
            'observed_seconds':evidence.get('observed_seconds',0)+(gap if 0<gap<=120 else 0)}


def evaluate_shadow_gate(evidence,plans,policy,initial_capital,*,max_drawdown=None,as_of=None):
    now=int(time.time()) if as_of is None else int(as_of)
    closed=[plan for plan in plans if plan['state']=='CLOSED']
    blockers=[]
    balance=float(initial_capital or 0)
    peak,drawdown=balance,0.
    pnl=sum(float(plan['payload'].get('realized_pnl',0)) for plan in closed)
    for plan in sorted(closed,key=lambda plan:plan['payload'].get('closed_at',0)):
        balance+=float(plan['payload'].get('realized_pnl',0))
        peak=max(peak,balance)
        drawdown=max(drawdown,1-balance/peak) if peak>0 else 1.
    if policy.shadow_required:
        if evidence.get('observed_seconds',0)<policy.minimum_shadow_seconds:
            blockers.append('SHADOW_OBSERVATION_TOO_SHORT')
        if not 0<=now-(evidence.get('last_observed_at') or 0)<=120:
            blockers.append('SHADOW_OBSERVATION_NOT_CURRENT')
        if len(closed)<policy.minimum_shadow_trades:
            blockers.append('SHADOW_TRADES_INSUFFICIENT')
        if any(plan['state']=='RECONCILIATION_REQUIRED' for plan in plans):
            blockers.append('SHADOW_RECONCILIATION_REQUIRED')
        if not closed or pnl<=0:
            blockers.append('SHADOW_NET_RETURN_NOT_POSITIVE')
        if any(not plan['payload'].get('performance_eligible') for plan in closed):
            blockers.append('SHADOW_COST_PROOF_INCOMPLETE')
        if max_drawdown is None or not math.isfinite(float(max_drawdown)) or not 0<float(max_drawdown)<=1:
            blockers.append('SHADOW_DRAWDOWN_POLICY_UNCONFIGURED')
        elif drawdown>float(max_drawdown):
            blockers.append('SHADOW_DRAWDOWN_LIMIT')
    return {'state':'SHADOW_PROBATION' if blockers else 'SHADOW_GATE_PASSED',
            'shadow_required':policy.shadow_required,'shadow_gate_blockers':blockers,
            'shadow_policy':'REQUIRED_BY_ACCOUNT_POLICY' if policy.shadow_required else 'NOT_REQUIRED_BY_EXPLICIT_ACCOUNT_POLICY',
            'closed_trades':len(closed),'realized_net_pnl':pnl,'max_drawdown':drawdown,
            'max_drawdown_limit':max_drawdown,'checked_at':now,
            'observed_seconds':evidence.get('observed_seconds',0),'last_observed_at':evidence.get('last_observed_at'),
            'orders_authorized':False}


def record_observation(connection,owner,account,*,observed_at,continuous,expected_revision,expected_policy_hash):
    """Accrue only completed native observations, preserving the existing approval proof."""
    from datetime import datetime,timezone
    from sqlalchemy import text
    from services.evidence_hash import canonical_json,digest
    from services.strategy_review import _policy
    from services.trading_approval import approved_evidence
    from services.trading_risk_policy import configured_limits,runtime_policy
    from services.trading_plans.shadow_portfolio import plans_for_account

    args={'owner':owner,'account':account}
    scope=connection.execute(text("""
        SELECT a.initial_capital,a.max_leverage,s.values,s.revision,m.limits,m.policy_hash
        FROM accounts a JOIN adaptive_account_settings s ON s.account_id=a.id
        LEFT JOIN adaptive_live_mandates m ON m.account_id=a.id AND m.owner_id=a.user_id
        WHERE a.id=:account AND a.user_id=:owner AND a.is_deleted IS FALSE
          AND a.is_active='true' AND a.execution_mode='SHADOW' AND a.engine_type='FACTOR_DRIVEN'
          AND (m.enabled IS NULL OR m.enabled IS FALSE)
        FOR UPDATE OF a,s
    """),args).mappings().one_or_none()
    if not scope or not scope['values'].get('auto_match'):
        return 0
    policy=_policy(connection,account)
    limits=configured_limits(connection,account,scope['values']['market_source'],scope['max_leverage'])
    if str(scope['revision'])!=str(expected_revision) or digest(runtime_policy(limits,scope['max_leverage']).model_dump())!=expected_policy_hash:
        raise ValueError('SHADOW_OBSERVATION_CONFIGURATION_CHANGED')
    risk_hash=digest(limits.model_dump())
    mandate=scope['limits']
    max_drawdown=mandate.get('max_drawdown') if mandate and digest(mandate)==scope['policy_hash'] else None
    plans=plans_for_account(connection,account)
    admissions=connection.execute(text("""
        SELECT d.id,d.strategy_version_id,d.state,d.evidence,v.state AS version_state,v.evaluation_id
        FROM adaptive_execution_admissions d JOIN adaptive_strategy_versions v ON v.id=d.strategy_version_id
        WHERE d.account_id=:account AND v.owner_id=:owner AND v.deleted_at IS NULL
          AND (EXISTS (SELECT 1 FROM adaptive_account_active_strategies a
              WHERE a.account_id=:account AND a.strategy_version_id=v.id)
            OR EXISTS (SELECT 1 FROM adaptive_strategy_pool_seats p
              WHERE p.account_id=:account AND p.owner_id=:owner AND p.strategy_version_id=v.id))
        FOR UPDATE OF d
    """),args).mappings().all()
    changed=0
    for admission in admissions:
        version=admission['strategy_version_id']
        saved=admission['evidence']
        proof=approved_evidence(connection,owner,account,version,as_of=observed_at)
        blockers=list(proof['blockers'])
        if (proof['report'] or {}).get('risk_policy_version')!=risk_hash:
            blockers.append('RISK_POLICY_VERSION_CHANGED_REVALIDATION_REQUIRED')
        identity=digest([proof['definition_hash'],proof['evaluation_id'],proof['bundle_hash'],risk_hash,scope['revision']])
        prior=saved if saved.get('observation_identity')==identity else {
            **saved,'observed_seconds':0,'last_observed_at':None}
        previous=prior.get('last_observed_at')
        observation={**prior,'observation_identity':identity}
        if not blockers:
            observation=observation_evidence(observation,observed_at) if continuous and previous is not None else {
                **observation,'last_observed_at':int(observed_at)}
        else:
            observation['last_observed_at']=None
        version_plans=[plan for plan in plans if plan['origin_strategy_version_id']==version]
        result=evaluate_shadow_gate(observation,version_plans,policy,scope['initial_capital'],
                                    max_drawdown=max_drawdown,as_of=observed_at)
        all_blockers=sorted(set(blockers+result['shadow_gate_blockers']))
        # A waived observation period does not promote an observation-only approval.
        state = 'SHADOW_PROBATION' if all_blockers else admission['state']
        if policy.shadow_required and not all_blockers:
            state = 'LIVE_ELIGIBLE'
        evidence={**observation,**{key:value for key,value in result.items() if key!='state'},
                  'shadow_gate_blockers':all_blockers,'evaluation_id':proof['evaluation_id'],
                  'approval_review_id':proof['review_id'],'risk_policy_version':risk_hash,
                  'revalidation_required':'RISK_POLICY_VERSION_CHANGED_REVALIDATION_REQUIRED' in blockers,
                  'observation_scope':'NATIVE_SHADOW','orders_authorized':False}
        connection.execute(text("""
            UPDATE adaptive_execution_admissions SET state=:state,evidence=CAST(:evidence AS json),updated_at=:stamp
            WHERE id=:id AND account_id=:account
        """),{**args,'id':admission['id'],'state':state,'evidence':canonical_json(evidence),
             'stamp':datetime.fromtimestamp(observed_at,timezone.utc).isoformat()})
        changed+=1
    return changed

def sync_revalidation(owner,account):
    """Use the research-owned XT02 contract, then consume the current approval.

    Called by the existing matching scheduler, outside the risk heartbeat.
    """
    from datetime import datetime,timezone
    from sqlalchemy import text
    from database.connection import read_engine
    from services.evidence_hash import canonical_json,digest
    from services.research_jobs import submit_revalidation,revalidation_status
    from services.strategy_review import _policy
    from services.trading_approval import approved_evidence
    from services.trading_risk_policy import configured_limits
    from services.trading_settings import trading_write_engine

    args={'owner':owner,'account':account}
    with read_engine().connect() as connection:
        scope=connection.execute(text("""
            SELECT a.execution_mode,a.max_leverage,s.values,m.exchange,m.enabled
            FROM accounts a JOIN adaptive_account_settings s ON s.account_id=a.id
            LEFT JOIN adaptive_live_mandates m ON m.account_id=a.id AND m.owner_id=a.user_id
            WHERE a.id=:account AND a.user_id=:owner AND a.is_active='true'
              AND a.engine_type='FACTOR_DRIVEN' AND NOT a.is_deleted
        """),args).mappings().one_or_none()
        if not scope:
            return []
        venue=scope['exchange'] if scope['execution_mode']=='LIVE' and scope['exchange'] else scope['values']['market_source']
        risk_version=digest(configured_limits(connection,account,venue,scope['max_leverage']).model_dump())
        versions=connection.execute(text("""
            SELECT v.id,v.state,v.evaluation_id,e.report
            FROM adaptive_strategy_versions v
            LEFT JOIN adaptive_strategy_validation_runs e ON e.id=v.evaluation_id AND e.owner_id=v.owner_id
            WHERE v.owner_id=:owner AND v.deleted_at IS NULL AND v.state IN ('APPROVED','SUSPENDED','SHADOW_VALIDATED')
              AND EXISTS (SELECT 1 FROM adaptive_strategy_pool_seats p WHERE p.strategy_version_id=v.id
                          AND p.owner_id=:owner AND p.account_id=:account)
        """),args).mappings().all()
    results=[]
    for version in versions:
        status=revalidation_status(owner,account,version['id'])
        job=status['job']
        active=job and job['state'] in ('REQUESTED','RUNNING','WAITING')
        stale=(version['report'] or {}).get('risk_policy_version')!=risk_version
        if stale and version['state'] in ('APPROVED','SUSPENDED') and not active:
            key=digest([account,version['id'],version['evaluation_id'],risk_version])
            # An identical failed job is returned by the original idempotent
            # research API; no automatic retry under a new request ID.
            submitted=submit_revalidation(owner,account,version['id'],key,
                expected_evaluation_id=version['evaluation_id'],expected_risk_policy_version=risk_version)
            job={**(job or {}),**submitted}
        # The research branch owns state and approval renewal. Here we record
        # its actual receipt and update only the execution admission.
        with trading_write_engine().begin() as connection:
            current=connection.execute(text("""
                SELECT d.id,d.state,d.evidence,v.state AS version_state,v.evaluation_id
                FROM adaptive_execution_admissions d JOIN adaptive_strategy_versions v ON v.id=d.strategy_version_id
                WHERE d.account_id=:account AND v.owner_id=:owner AND v.id=:version
                FOR UPDATE OF d
            """),{**args,'version':version['id']}).mappings().one_or_none()
            if not current:
                continue
            evidence={**current['evidence'],'revalidation_job':job,'revalidation_required':stale}
            state=current['state']
            if stale or active or current['version_state']!='APPROVED' or not status['approval_current']:
                state='SHADOW_PROBATION'
            elif (scope['execution_mode'] == 'LIVE' and scope['enabled'] is True
                  and status['evaluation_id'] == current['evaluation_id']):
                proof=approved_evidence(connection,owner,account,version['id'])
                if not proof['blockers'] and (proof['report'] or {}).get('risk_policy_version')==risk_version:
                    if not _policy(connection,account).shadow_required:
                        state='LIVE_ELIGIBLE'
                        evidence.update(evaluation_id=proof['evaluation_id'],approval_review_id=proof['review_id'],
                            risk_policy_version=risk_version,shadow_gate_blockers=[],revalidation_required=False)
            if state!=current['state'] or evidence!=current['evidence']:
                connection.execute(text("""
                    UPDATE adaptive_execution_admissions SET state=:state,evidence=CAST(:evidence AS json),updated_at=:stamp
                    WHERE id=:id AND account_id=:account
                """),{**args,'id':current['id'],'state':state,'evidence':canonical_json(evidence),
                      'stamp':datetime.now(timezone.utc).isoformat()})
            results.append({'strategy_version_id':version['id'],'state':state,'job':job})
    return results
