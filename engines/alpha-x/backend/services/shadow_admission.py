"""Compute original shadow gate evidence without granting capital execution."""
import math
import time


def observation_evidence(evidence,observed_at):
    """Only a successful shadow reconciliation caller may accrue intervals."""
    current=int(observed_at)
    previous=evidence.get('last_observed_at',current)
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
        if not 0<=now-evidence.get('last_observed_at',0)<=120:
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
