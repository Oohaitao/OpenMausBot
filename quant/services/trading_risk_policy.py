"""OpenMausBot Quant trader risk limits and timing policy used by the completed-check heartbeat."""
import json
import os
from decimal import Decimal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from services.trading_portfolio import row


# Old rows and archived evidence can be read without reviving discarded controls.
RETIRED_RISK_FIELDS = frozenset({
    'margin_per_day', 'position_portion_tolerance', 'entry_deviation',
    'min_stop_distance', 'min_take_profit_distance',
})


# One relative tolerance on the five account percentages. Never apply to leverage,
# cash, explicit order terms, venue precision or existing protection.
RELATIVE_TOLERANCE = Decimal("0.01")


def upper_bound(ratio):
    return Decimal(str(ratio)) * (1 + RELATIVE_TOLERANCE)


def lower_bound(ratio):
    return Decimal(str(ratio)) * (1 - RELATIVE_TOLERANCE)


def meets_margin_floor(move, entry, leverage, minimum):
    """Signed favorable move (or adverse stop move) / initial margin per unit.
    Cross multiply to preserve an inclusive boundary even at e.g. 3x leverage.
    Fees belong to the separate loss cap, never to the minimum trigger distance.
    """
    move, entry, multiple, floor = (Decimal(str(v)) for v in (move, entry, leverage, minimum))
    return (all(v.is_finite() for v in (move, entry, multiple, floor))
            and min(entry, multiple, floor) > 0 and move * multiple >= entry * lower_bound(floor))


class RiskConfigurationError(ValueError):
    """A missing or invalid account policy is never a trading default."""


class RiskLimits(BaseModel):
    """Account margin fractions and position returns on margin. Leverage is a multiple."""
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False, strict=True)

    min_leverage: int = Field(ge=1, le=100)
    max_leverage: int = Field(ge=1, le=100)
    stop_min: float = Field(gt=0, le=.4)
    take_profit_min: float = Field(gt=0)
    margin_per_entry: float = Field(gt=0, le=1)
    margin_total: float = Field(gt=0, le=1)
    stop_risk: float = Field(gt=0, le=.4)

    @model_validator(mode='after')
    def check_budget(self):
        if self.stop_min > self.stop_risk:
            raise ValueError('STOP_MIN_EXCEEDS_RISK')
        if self.min_leverage > self.max_leverage:
            raise ValueError('ACCOUNT_LEVERAGE_RANGE')
        if self.margin_per_entry > self.margin_total:
            raise ValueError('ENTRY_MARGIN_EXCEEDS_TOTAL_MARGIN')
        return self

    @property
    def entry_margin_cap(self) -> Decimal:
        return upper_bound(self.margin_per_entry)

    @property
    def total_margin_cap(self) -> Decimal:
        return upper_bound(self.margin_total)

    @property
    def stop_risk_cap(self) -> Decimal:
        return upper_bound(self.stop_risk)


# Storage metadata only. Old price fractions cannot be converted without the original leverage.
RISK_BASIS = "margin_return_v1"


def stored_fields(connection, account_id):
    """Read one current account and its settings in one statement.

    Only the settings editor can display incomplete values.
    The only inherited field is the same account's own leverage on older rows.
    """
    if type(account_id) is not int or account_id <= 0:
        raise RiskConfigurationError('ACCOUNT_RISK_INVALID')
    saved = row(connection, """
        SELECT a.max_leverage, c.value
        FROM accounts a
        LEFT JOIN system_configs c ON c.key = :key
        WHERE a.id = :account AND NOT a.is_deleted AND a.is_active = 'true'
    """, {'account': account_id, 'key': f'agent_risk.{account_id}'})
    if not saved or saved['value'] is None:
        raise RiskConfigurationError('ACCOUNT_RISK_NOT_CONFIGURED')
    try:
        values = json.loads(saved['value'])
        if not isinstance(values, dict):
            raise ValueError('Invalid account risk object')
        if values.pop("basis", None) != RISK_BASIS:
            values.pop("stop_min", None)
            values.pop("take_profit_min", None)
        for field in RETIRED_RISK_FIELDS:
            values.pop(field, None)
        if 'max_leverage' not in values:
            values['max_leverage'] = saved['max_leverage']
        return values
    except (TypeError, KeyError, ValueError):
        raise RiskConfigurationError('ACCOUNT_RISK_INVALID') from None


def configured_limits(connection, account_id, source=None, account_leverage=None):
    try:
        return RiskLimits.model_validate(stored_fields(connection, account_id))
    except RiskConfigurationError:
        raise
    except (TypeError, ValueError):
        raise RiskConfigurationError('ACCOUNT_RISK_INVALID') from None


class RiskRuntimePolicy(BaseModel):
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False, strict=True)

    risk_tick_interval_seconds: float = Field(gt=0)
    risk_max_delay_seconds: float = Field(gt=0)
    risk_heartbeat_timeout_seconds: float = Field(gt=0)
    reconcile_interval_seconds: float = Field(gt=0)
    exchange_request_timeout_seconds: float = Field(gt=0, le=3600)
    recovery_retry_limit: int = Field(ge=0)
    max_gross_exposure_ratio: float = Field(gt=0)
    max_margin_ratio: float = Field(gt=0, le=1.01)
    max_stop_risk_ratio: float = Field(gt=0, le=1)
    max_symbol_exposure_ratio: float = Field(gt=0)
    leverage_floor: int = Field(ge=1)
    leverage_cap: int = Field(ge=1)

    @model_validator(mode='after')
    def deadlines(self):
        if self.risk_tick_interval_seconds >= self.risk_max_delay_seconds:
            raise ValueError('RISK_TICK_MUST_PRECEDE_MAX_DELAY')
        if self.risk_heartbeat_timeout_seconds <= self.risk_tick_interval_seconds:
            raise ValueError('RISK_HEARTBEAT_MUST_EXCEED_TICK')
        if self.exchange_request_timeout_seconds > self.risk_max_delay_seconds:
            raise ValueError('EXCHANGE_TIMEOUT_EXCEEDS_RISK_DELAY')
        return self


def runtime_policy(limits, account_leverage=None):
    # Legacy callers still pass accounts.max_leverage. configured_limits already
    # resolved this field. Only the venue can further restrict actual execution.
    leverage = limits.max_leverage
    return RiskRuntimePolicy(
        risk_tick_interval_seconds=float(os.getenv('ADAPTIVE_RISK_TICK_SECONDS', '1')),
        risk_max_delay_seconds=float(os.getenv('ADAPTIVE_RISK_MAX_DELAY_SECONDS', '30')),
        risk_heartbeat_timeout_seconds=float(os.getenv('ADAPTIVE_RISK_HEARTBEAT_SECONDS', '60')),
        reconcile_interval_seconds=float(os.getenv('ADAPTIVE_RECONCILE_SECONDS', '10')),
        exchange_request_timeout_seconds=float(os.getenv('ADAPTIVE_EXCHANGE_TIMEOUT_SECONDS', '10')),
        recovery_retry_limit=int(os.getenv('ADAPTIVE_RISK_RECOVERY_RETRIES', '1')),
        max_gross_exposure_ratio=float(limits.total_margin_cap * leverage), max_margin_ratio=float(limits.total_margin_cap),
        max_stop_risk_ratio=float(limits.total_margin_cap * limits.stop_risk_cap),
        max_symbol_exposure_ratio=float(limits.total_margin_cap * leverage), leverage_floor=limits.min_leverage, leverage_cap=leverage,
    )

def equity_entry_limits(connection, account_id, instrument, *, equity, cash, margin_used,
                        positions, reservations, quantity, price, stop, take, leverage,
                        quote_to_usd, session_status, stale, basis_status, entry_fee_usd):
    """Shared deterministic check for a future EQ-15 shadow entry.

    Values supplied by the server-side ledger and market reader, not by an
    untrusted agent. USD ledger; quantities are native product units.
    Existing positions/reservations must already be USD-normalized.
    This does not authorize or submit orders.
    """
    from services.trading_plans.portfolio_risk import check_limits
    from services.trading_plans.position_kernel import decimal
    from services.canonical_market.equity_market import OPEN_SESSIONS
    account=row(connection, """
        SELECT market_type,ledger_currency,execution_mode,max_leverage,is_active
        FROM accounts WHERE id=:id AND NOT is_deleted
    """,{'id':account_id})
    if not account or account['market_type']!='US_EQUITY' or account['ledger_currency']!='USD':
        raise ValueError('EQUITY_ACCOUNT_CURRENCY_OR_MARKET')
    if account['execution_mode']!='SHADOW' or account['is_active']!='true':
        raise ValueError('EQUITY_SHADOW_ACCOUNT_REQUIRED')
    if instrument['market_type']!='US_EQUITY' or instrument['instrument_type'] not in ('TOKENIZED_EQUITY','PERPETUAL'):
        raise ValueError('EQUITY_INSTRUMENT_NOT_TRADABLE')
    if not instrument['underlying_id'] or stale or session_status not in OPEN_SESSIONS or basis_status not in ('available','not_required'):
        raise ValueError('EQUITY_MARKET_EVIDENCE_UNAVAILABLE')
    kind=instrument['instrument_type']
    limits=configured_limits(connection,account_id,instrument['venue'],account['max_leverage'])
    policy=runtime_policy(limits,account['max_leverage'])
    q,p,sl,fx=(decimal(v) for v in (quantity,price,stop,quote_to_usd))
    if not all(v.is_finite() for v in (q,p,sl,fx)) or not q or min(p,sl,fx)<=0:
        raise ValueError('EQUITY_PRICE_OR_SIZE_INVALID')
    if kind=='TOKENIZED_EQUITY' and (q<=0 or leverage!=1):
        raise ValueError('EQUITY_SPOT_LONG_ONLY')
    if leverage<limits.min_leverage or leverage>policy.leverage_cap:
        raise ValueError('ACCOUNT_LEVERAGE_LIMIT')
    if (q>0 and sl>=p) or (q<0 and sl<=p):
        raise ValueError('EQUITY_STOP_DIRECTION')
    if take is not None and (decimal(take)<=0 or not meets_margin_floor(
            (decimal(take)-p)*(1 if q>0 else -1), p, leverage, limits.take_profit_min)):
        raise ValueError('EQUITY_TAKE_PROFIT_INVALID')
    # Products accepted here are priced per native unit. Do not interpret
    # token redemption ratio as an additional multiplier of traded notional.
    if kind=='PERPETUAL' and instrument.get('contract_multiplier')!=1:
        raise ValueError('EQUITY_CONTRACT_UNIT_UNCONFIRMED')
    margin=abs(q)*p*fx/decimal(leverage)
    if margin>decimal(cash) or margin>decimal(equity)*limits.entry_margin_cap:
        raise ValueError('ACCOUNT_ENTRY_MARGIN_LIMIT')
    # Equity fees use traded notional. Apply the same rate at the stop.
    fee = decimal(entry_fee_usd)
    if not fee.is_finite() or fee < 0:
        raise ValueError('EQUITY_FEE_INVALID')
    loss = abs(q)*abs(p-sl)*fx + fee*(1+sl/p)
    if (not meets_margin_floor(abs(p-sl), p, leverage, limits.stop_min)
            or loss > margin*limits.stop_risk_cap):
        raise ValueError('ACCOUNT_ENTRY_STOP_LIMIT')
    # Aggregate by verified underlying across venues, not by ticker aliases.
    key=instrument['underlying_id']
    facts=[*positions,*reservations]
    if any(f.get('market_type')!='US_EQUITY' or not f.get('underlying_id') for f in facts):
        raise ValueError('EQUITY_POSITION_SCOPE_UNCONFIRMED')
    normalized=lambda f:{**f,'symbol':f['underlying_id']}
    exposure=check_limits(policy,equity=equity,margin_used=margin_used,
        positions=[normalized(f) for f in positions],
        reservations=[normalized(f) for f in reservations],
        proposed={'symbol':key,'quantity':q,'reference_price':p*fx,'stop_loss':sl*fx,'margin':margin})
    return {'checks_passed':True,'orders_authorized':False,'execution_mode':'SHADOW',
            'market_type':'US_EQUITY','instrument_id':instrument['instrument_id'],**exposure}


def market_risk_overview(owner, market_type=None, account_id=None):
    """Read existing ledgers and verified capital identities; never sum exchange wallets twice."""
    import time
    from datetime import timezone
    from sqlalchemy import text
    from database.connection import read_engine
    from services.account_scope import require_owned_account
    from services.canonical_market.equity_market import conversion_at
    from services.canonical_market.realtime_cache import instrument_cache_key,read_cache
    from services.canonical_market.source import instrument_catalog
    from services.trading_plans.position_kernel import decimal
    from services.trading_engines.live_journal import UNRESOLVED
    from services.trading_plans.shadow_risk_evidence import current_assessment

    now=int(time.time())
    with read_engine().connect() as connection:
        if account_id is not None:
            require_owned_account(account_id,owner,connection=connection,market_type=market_type)
        accounts=[dict(r) for r in connection.execute(text("""
            SELECT a.id,a.name,a.market_type,a.execution_mode,a.ledger_currency,
                a.current_cash,a.frozen_cash,a.initial_capital,a.max_leverage,a.is_active,
                s.total_assets,s.event_time, cfg.revision, cfg.values->>'market_source' AS source
            FROM accounts a JOIN users u ON u.id=a.user_id
            LEFT JOIN adaptive_account_settings cfg ON cfg.account_id=a.id AND a.engine_type='FACTOR_DRIVEN'
            LEFT JOIN LATERAL (
                SELECT total_assets,event_time FROM account_asset_snapshots
                WHERE account_id=a.id ORDER BY event_time DESC,id DESC LIMIT 1
            ) s ON true
            WHERE a.user_id=:owner AND NOT a.is_deleted AND u.is_active='true'
            ORDER BY a.id
        """),{'owner':owner}).mappings()]
        for a in accounts:
            if (a['market_type']=='CRYPTO' and a['execution_mode']=='SHADOW' and a['source']
                    and os.getenv('QUANT_SHADOW_RISK_DISPATCH_OWNER')=='openmausbot'):
                try:
                    limits = configured_limits(connection, a['id'])
                except RiskConfigurationError as error:
                    a['risk_error'] = str(error)
                    continue
                a['assessment'] = current_assessment(a['id'], runtime_policy(limits, a['max_leverage']),
                                                     configuration_revision=a['revision'])
        ids=[a['id'] for a in accounts]
        if not ids:
            return {'market_type':market_type,'as_of':now,'accounts':[],'shared_collateral':[],
                    'physical_equity_usd':None,'global_gross_exposure_usd':None,'status':'unavailable','orders_authorized':False}
        bindings=[dict(r) for r in connection.execute(text("""
            SELECT account_id,exchange,canonical_identity_digest
            FROM exchange_account_bindings WHERE account_id=ANY(:ids)
                AND environment='mainnet' AND status='ACTIVE'
        """),{'ids':ids}).mappings()]
        wallets=connection.execute(text("""
            SELECT account_id,'hyperliquid' AS exchange FROM hyperliquid_wallets
            WHERE account_id=ANY(:ids) AND environment='mainnet' AND is_active='true'
            UNION SELECT account_id,'binance' FROM binance_wallets
            WHERE account_id=ANY(:ids) AND environment='mainnet' AND is_active='true'
        """),{'ids':ids}).mappings().all()
        positions=[dict(r) for r in connection.execute(text("""
            SELECT account_id,id,symbol,instrument_id,quantity,avg_cost
            FROM positions WHERE account_id=ANY(:ids) AND quantity<>0 ORDER BY account_id,id
        """),{'ids':ids}).mappings()]
        outstanding = {r.account_id:r for r in connection.execute(text("""
            SELECT account_id, count(*) AS unresolved,
                count(*) FILTER (WHERE payload->>'parent_id' IS NULL
                    AND coalesce(payload#>>'{reconciliation,protected}',payload#>>'{exchange_result,protected}','') <> 'true'
                    AND CAST(coalesce(payload#>>'{reconciliation,filled_quantity}',
                        payload#>>'{exchange_result,filled_quantity}') AS numeric)>0) AS protection_to_check
            FROM adaptive_execution_journal
            WHERE account_id=ANY(:ids) AND state=ANY(:states) GROUP BY account_id
        """),{'ids':ids,'states':sorted(UNRESOLVED)}).mappings()}
    by_id={a['id']:a for a in accounts}
    identities={}
    for b in bindings:
        identities.setdefault((b['exchange'],b['canonical_identity_digest']),set()).add(b['account_id'])
    groups=[{'venue':key[0],'account_ids':sorted(members),
             'markets':sorted({by_id[i]['market_type'] for i in members}),
             'shared_collateral':True,'physical_equity_usd':None}
            for key,members in identities.items() if len(members)>1]
    unknown=[{'account_id':w['account_id'],'venue':w['exchange']}
             for w in wallets if not any(b['account_id']==w['account_id'] and b['exchange']==w['exchange'] for b in bindings)]
    catalog={i['instrument_id']:i for i in instrument_catalog('US_EQUITY')['instruments']}
    output=[]
    for a in accounts:
        own=[p for p in positions if p['account_id']==a['id']]
        observed=a['event_time']
        ts=int(observed.replace(tzinfo=observed.tzinfo or timezone.utc).timestamp()) if observed else None
        # Only the simulated ledger is valued here. Venue balance/risk and legacy
        # adaptive plan reservations are separate evidence, not assumed zero.
        facts=[]
        for p in own:
            item=catalog.get(p['instrument_id'])
            usd=None
            if a['market_type']=='US_EQUITY' and item and item['market_type']==a['market_type']:
                sample=read_cache(instrument_cache_key('US_EQUITY',item['instrument_id'],'ticker'))
                perpetual=item['instrument_type']=='PERPETUAL'
                at=(sample.get('metrics_observed_at') or sample.get('observed_at')) if perpetual else sample.get('observed_at')
                received=sample.get('received_at')
                price=sample.get('mark_price') if perpetual else sample.get('price')
                if (at is not None and received is not None and 0<=now-at<=120 and 0<=now-received<=120
                        and price is not None and decimal(price)>0):
                    _,_,fx,fx_at=conversion_at(item,now,now)
                    if fx is not None and fx_at is not None and 0<=now-fx_at<=120 and decimal(fx)>0 and (not perpetual or item['contract_multiplier']==1):
                        usd=str(abs(decimal(p['quantity']))*decimal(price)*decimal(fx))
            facts.append({'instrument_id':p['instrument_id'],'symbol':p['symbol'],
                          'quantity':str(p['quantity']),'gross_notional_usd':usd})
        pending = outstanding.get(a['id'])
        result={'account_id':a['id'],'name':a['name'],'market_type':a['market_type'],
                'unresolved_intents':pending.unresolved if pending else 0,
                'protection_to_check':pending.protection_to_check if pending else 0,
                'execution_mode':a['execution_mode'],'ledger_currency':a['ledger_currency'],
                'ledger_cash':str(a['current_cash']) if a['market_type']=='CRYPTO' and a['current_cash'] is not None else None,
                'ledger_frozen_cash':str(a['frozen_cash']) if a['market_type']=='CRYPTO' and a['frozen_cash'] is not None else None,
                'ledger_equity':str(a['total_assets']) if a['market_type']=='CRYPTO' and a['total_assets'] is not None else None,
                'ledger_observed_at':ts,'ledger_stale':ts is None or not 0<=now-ts<=120,
                'ledger_positions':facts,
                'ledger_position_notional_usd':str(sum((decimal(f['gross_notional_usd']) for f in facts),decimal(0))) if facts and all(f['gross_notional_usd'] is not None for f in facts) else None,
                'shared_collateral':any(a['id'] in g['account_ids'] for g in groups),
                'unverified_collateral':any(a['id']==w['account_id'] for w in unknown),
                'orders_authorized':False}
        proof = a.get('assessment') or {}
        ledger = (proof.get('capital') or {}).get('ledger')
        if ledger:
            result.update(ledger_source='PLAN_LEDGER', ledger_observed_at=int(proof['completed_at']),
                          ledger_stale=False, ledger_equity=ledger['total_assets'], ledger_cash=ledger['cash'],
                          ledger_frozen_cash=ledger['frozen_cash'], ledger_positions=ledger['positions'],
                          ledger_position_notional_usd=None)
        if (market_type is None or a['market_type']==market_type) and (account_id is None or a['id']==account_id):
            output.append(result)
    return {'market_type':market_type,'as_of':now,'accounts':output,'shared_collateral':groups,
            'unverified_collateral':unknown,'physical_equity_usd':None,'global_gross_exposure_usd':None,
            'status':'partial','orders_authorized':False,
            'manual_orders':'observe_only','reason':'PHYSICAL_BALANCE_AND_RESERVATIONS_NOT_RECONCILED'}
