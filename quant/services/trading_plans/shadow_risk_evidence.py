"""Completed-check proof for the native SHADOW risk lane, never for live orders."""
import os
import time

from services.canonical_market.realtime_cache import read_cache
from services.evidence_hash import digest
from services.live_market import live_market
from .portfolio_risk import check_limits
from .position_kernel import decimal
from .shadow_portfolio import portfolio


def heartbeat_key(account):
    return f"{os.getenv('ADAPTIVE_NAMESPACE','alpha:adaptive')}:omb:shadow:risk:{account}"


def current_assessment(account, rules, *, configuration_revision):
    proof = read_cache(heartbeat_key(account))
    current = (os.getenv('QUANT_SHADOW_RISK_DISPATCH_OWNER')=='openmausbot'
            and proof.get('scope')=='NATIVE_SHADOW' and proof.get('account_id')==account
            and proof.get('configuration_revision')==str(configuration_revision)
            and proof.get('ready') is True and proof.get('policy_hash')==digest(rules.model_dump())
            and 0<=time.time()-proof.get('completed_at',0)<=rules.risk_heartbeat_timeout_seconds)
    return proof if current else None


def risk_observation(account, rules, *, configuration_revision):
    proof = current_assessment(account, rules, configuration_revision=configuration_revision)
    if not proof:
        return {'ready': False}
    return {'ready': True, 'completed_at': proof['completed_at'], 'policy_hash': proof['policy_hash']}


def ready(account, rules, *, configuration_revision):
    return current_assessment(account, rules, configuration_revision=configuration_revision) is not None


def assess(plans,initial_capital,rules):
    positions,reservations=[],[]
    assets=portfolio(plans,initial_capital)
    equity=decimal(assets['total_assets'])
    margin=decimal(0)
    quotes={}
    for plan in plans:
        state,payload=plan['state'],plan['payload']
        if state in ('RECONCILIATION_REQUIRED','DRAFT','WAITING_ENTRY'):
            raise ValueError('SHADOW_RECONCILIATION_REQUIRED')
        position=payload.get('position')
        if not position and state!='ENTRY_PENDING':
            if state in ('POSITION_OPEN','PARTIALLY_FILLED','POSITION_MANAGING','EXIT_PENDING'):
                raise ValueError('SHADOW_OWNED_POSITION_UNAVAILABLE')
            continue
        if position and state not in ('POSITION_OPEN','PARTIALLY_FILLED','POSITION_MANAGING','EXIT_PENDING'):
            raise ValueError('SHADOW_POSITION_STATE_CONFLICT')
        symbol,source=plan['symbol'],payload['market_source']
        key=(symbol,source)
        if key not in quotes:
            quotes[key]=live_market(symbol,source)['trade']
        quote=quotes[key]
        if not quote:
            raise ValueError('SHADOW_RISK_QUOTE_UNAVAILABLE')
        mark=decimal(quote['price'])
        if position:
            q=decimal(position['quantity'])
            entry=decimal(position['entry_price'])
            leverage=decimal(position['leverage'])
            if q==0 or entry<=0 or not 1<=leverage<=rules.leverage_cap:
                raise ValueError('SHADOW_POSITION_RISK_UNCONFIRMED')
            equity+=min(decimal(0),(mark-entry)*q)
            used=abs(q)*entry/leverage
            margin+=used
            positions.append({'symbol':symbol,'quantity':str(q),'reference_price':str(mark),
                              'stop_loss':position['stop_loss'],'margin':str(used)})
        else:
            intent=payload['intent']
            used=decimal(payload['margin_budget'])
            reference=decimal(payload['reservation_price'])
            leverage=decimal(intent['requested_risk']['leverage'])
            if used<=0 or reference<=0 or not rules.leverage_floor<=leverage<=rules.leverage_cap:
                raise ValueError('SHADOW_RESERVATION_RISK_UNCONFIRMED')
            reservations.append({'symbol':symbol,'quantity':str(used*leverage/reference),
                                 'reference_price':str(mark),'stop_loss':intent['stop_loss']['price'],
                                 'margin':str(used)})
    result=check_limits(rules,equity=equity,margin_used=margin,positions=positions,reservations=reservations,
        proposed={'symbol':'','quantity':0,'reference_price':0,'stop_loss':None,'margin':0})
    ledger = {k: str(assets[k]) for k in ('cash', 'frozen_cash', 'total_assets')}
    ledger['positions'] = [{'symbol': p['symbol'], 'quantity': p['quantity'],
                            'gross_notional_usd': None, 'instrument_id': None} for p in positions]
    return {**result,'equity':str(equity),'positions':len(positions),'reservations':len(reservations),
            'ledger':ledger, 'scope':'NATIVE_SHADOW'}
