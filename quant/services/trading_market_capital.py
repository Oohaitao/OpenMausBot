"""Read-only physical-wallet evidence; never an execution authorization.

One observation per verified venue identity, separate from the USD shadow ledger.
Incomplete scopes are explicit instead of assigning an unknown balance to zero.
"""
import hmac
import json
import re
from decimal import InvalidOperation
from hashlib import sha256
from time import monotonic, sleep, time, time_ns
from urllib.parse import urlencode

from cryptography.fernet import InvalidToken
from requests.exceptions import (
    ConnectionError as RequestsConnectionError,
    InvalidJSONError as RequestsInvalidJSONError,
    JSONDecodeError as RequestsJSONDecodeError,
    RequestException,
    Timeout as RequestsTimeout,
)
from sqlalchemy import text

from database.connection import read_engine
from services.account_scope import require_owned_account
from services.trading_execution_identity import _wallet
from services.trading_venue_positions import (
    _binance_reader, _hyperliquid_info, _hyperliquid_address, _payload,
    BINANCE_PORTFOLIO_URL, BINANCE_POSITION_RISK, BINANCE_SPOT_URL, BINANCE_TIME_URL,
    HYPERLIQUID_INFO, REQUEST_TIMEOUT, canonical_identity, existing_cipher,
)

_DEFAULT_BINANCE_READER = _binance_reader
_HTTP_ERROR_RE = re.compile(r'^EXCHANGE_HTTP_(\d{3})(?::code=(-?\d+))?')
CAPITAL_READ_TOTAL_BUDGET_SEC = 18.0
from services.trading_plans.position_kernel import decimal
from services.canonical_market.source import instrument_catalog, instrument_id
from services.canonical_market.equity_market import conversion_at
import requests


def _scope(connection,owner):
    rows=connection.execute(text("""
        SELECT b.account_id,b.exchange,b.canonical_identity_digest,a.market_type
        FROM exchange_account_bindings b JOIN accounts a ON a.id=b.account_id
        JOIN users u ON u.id=a.user_id
        WHERE a.user_id=:owner AND NOT a.is_deleted AND u.is_active='true'
          AND b.environment='mainnet' AND b.status='ACTIVE'
        ORDER BY b.exchange,b.account_id
    """),{'owner':owner}).mappings().all()
    groups={}
    for row in rows:
        key=(row['exchange'],row['canonical_identity_digest'])
        group=groups.setdefault(key,{'accounts':{},'wallets':{}})
        group['accounts'][row['account_id']]=row['market_type']
        wallet=_wallet(connection,row['exchange'],{'account':row['account_id']})
        if wallet:
            group['wallets'][row['account_id']]=wallet
    return groups


def native_position(venue,symbol,quantity,mark,observed_at,*,dex=None):
    return {'venue':venue,'venue_symbol':symbol,'dex':dex,'quantity':str(decimal(quantity)),
            'mark_price':None if mark is None else str(decimal(mark)),'observed_at':observed_at}


def native_order(venue,symbol,order_id,quantity,price,reduce_only,*,dex=None,price_kind='LIMIT',order_scope='REGULAR',
                 side=None,position_side=None,order_type=None,trigger_price=None,close_position=None):
    close=close_position in (True,'true') if close_position is not None else None
    # A close-all trigger has no fixed quantity. Zero is also a venue sentinel for an unset price.
    limit=decimal(price) if price not in (None,'') else None
    trigger=decimal(trigger_price) if trigger_price not in (None,'') else None
    return {'venue':venue,'venue_symbol':symbol,'dex':dex,'order_id':str(order_id),
            'quantity':None if close else optional_decimal(quantity),
            'price':str(limit) if limit and limit>0 else None,
            'trigger_price':str(trigger) if trigger and trigger>0 else None,
            'side':side,'position_side':position_side,'order_type':order_type,'close_position':close,
            'reduce_only':reduce_only in (True,'true'),'price_kind':price_kind,'order_scope':order_scope,'observed_at':int(time())}


def optional_decimal(value):
    return None if value is None or value=='' else str(decimal(value))


def binance_account_summary(account,received):
    """Official PAPI USD equity is already collateral-adjusted; do not add assets again."""
    at=int(account['updateTime'])//1000 if account.get('updateTime') else None
    return {'venue_reported_equity':optional_decimal(account.get('accountEquity')),
            'venue_reported_actual_equity':optional_decimal(account.get('actualEquity')),
            'venue_reported_available':optional_decimal(account.get('totalAvailableBalance')),
            'venue_reported_margin':optional_decimal(account.get('accountInitialMargin')),
            'venue_reported_maintenance_margin':optional_decimal(account.get('accountMaintMargin')),
            'venue_reported_unrealized_pnl':optional_decimal(account.get('totalUnrealizedProfit')),
            'account_status':account.get('accountStatus'),'balance_currency':'USD',
            'balance_observed_at':at,'balance_received_at':received,
            'balance_equity_semantics':'COLLATERAL_ADJUSTED_PORTFOLIO_EQUITY'}


def cycle_venue_capital(connection, owner, account, source):
    """Observe the bound Binance account once. The plan ledger alone sizes SHADOW positions."""
    if source != 'binance':
        return None
    info = {'venue': source, 'environment': 'mainnet', 'scope': 'BINANCE_PORTFOLIO_MARGIN_ACCOUNT',
            'orders_authorized': False, 'used_for_sizing': False}
    credentials = connection.execute(text("""
        SELECT e.credential_encrypted FROM trader_exchange_bindings b
        JOIN exchange_connections e ON e.id=b.connection_id
        WHERE b.account_id=:account AND b.role='execution' AND e.user_id=:owner
          AND e.exchange=:source AND e.environment='mainnet' AND e.is_active
    """), {'account': account, 'owner': owner, 'source': source}).scalar_one_or_none()
    if not credentials:
        return {**info, 'status': 'NOT_CONFIGURED'}
    try:
        wallet = json.loads(credentials)
        get = _binance_reader({'api_key_encrypted': wallet['api_key'],
                               'secret_key_encrypted': wallet['secret_key']}, synchronize=True)
        report = get(BINANCE_PORTFOLIO_URL + '/papi/v1/account')
        balance = binance_account_summary(report, int(time()))
    except (RequestException, InvalidToken, ValueError, KeyError, TypeError, OSError):
        return {**info, 'status': 'UNAVAILABLE'}
    at, received = balance['balance_observed_at'], balance['balance_received_at']
    info.update(currency=balance['balance_currency'], observed_at=at, received_at=received)
    if at is None or not 0 <= received - at <= 120:
        return {**info, 'status': 'STALE' if at else 'INCOMPLETE'}
    if balance['account_status'] != 'NORMAL':
        return {**info, 'status': 'RESTRICTED'}
    equity, available, margin = (balance['venue_reported_' + key] for key in ('equity', 'available', 'margin'))
    if None in (equity, available, margin):
        return {**info, 'status': 'INCOMPLETE'}
    return {**info, 'status': 'AVAILABLE' if min(decimal(equity), decimal(available)) > 0 else 'NO_FREE_CAPITAL',
            'equity': equity, 'available': available, 'initial_margin': margin}


def hyperliquid_collateral_buckets(abstraction,dex_balances,spot):
    """Expose shared collateral once per token, without assuming a USD peg.

    Per-DEX margin summaries are diagnostic in unified/portfolio mode, not
    additional balances. The standard mode retains separate DEX scopes.
    """
    mode={'unifiedAccount':'UNIFIED','portfolioMargin':'PORTFOLIO',
          'disabled':'STANDARD','standard':'STANDARD','dexAbstraction':'DEX_ABSTRACTION'}.get(abstraction) if isinstance(abstraction,str) else None
    result={'mode':mode or 'UNKNOWN','shared':True if mode in ('UNIFIED','PORTFOLIO') else False if mode=='STANDARD' else None,
            'buckets':[],'coverage_complete':False,'available_usd':None}
    if mode in ('UNIFIED','PORTFOLIO'):
        if spot is None:
            return result
        seen=set()
        for row in spot:
            token=row.get('token')
            if token is None or token in seen:
                raise ValueError('HYPERLIQUID_COLLATERAL_IDENTITY_AMBIGUOUS')
            seen.add(token)
            result['buckets'].append({'scope':'SHARED_SPOT_TOKEN','token':token,'coin':row['coin'],
                'total':row['total'],'hold':row['hold'],'dex':None,
                'available':str(max(decimal(0),decimal(row['total'])-decimal(row['hold']))) if mode=='UNIFIED' else None})
    elif mode=='STANDARD':
        for row in dex_balances:
            result['buckets'].append({'scope':'DEX_ACCOUNT_VALUE','token':row.get('collateral_token'),
                'coin':None,'total':row['account_value'],'hold':None,'dex':row['dex'],
                'available':row.get('withdrawable')})
        for row in spot or []:
            result['buckets'].append({'scope':'SEPARATE_SPOT_TOKEN','token':row['token'],'coin':row['coin'],
                'total':row['total'],'hold':row['hold'],'dex':None})
    return result


def unified_collateral_risk(dex_balances,spot):
    """Official unified-account maintenance ratio, grouped by collateral token."""
    if spot is None or any(d.get('collateral_token') is None or
            d.get('cross_maintenance_margin') is None or d.get('isolated_margin') is None
            for d in dex_balances):
        return None
    balances={r['token']:decimal(r['total']) for r in spot}
    groups={}
    for dex in dex_balances:
        token=dex['collateral_token']
        cross,isolated=groups.get(token,(decimal(0),decimal(0)))
        groups[token]=(cross+decimal(dex['cross_maintenance_margin']),
                       isolated+decimal(dex['isolated_margin']))
    rows=[]
    for token,(cross,isolated) in groups.items():
        balance=balances.get(token)
        available=balance-isolated if balance is not None else None
        ratio=cross/available if available is not None and available>0 else None
        rows.append({'token':token,'cross_maintenance_margin':str(cross),
                     'isolated_margin':str(isolated),'balance':str(balance) if balance is not None else None,
                     'maintenance_ratio':str(ratio) if ratio is not None else None})
    return {'by_token':rows,'maximum_ratio':str(max((decimal(r['maintenance_ratio']) for r in rows),default=decimal(0)))
            if rows and all(r['maintenance_ratio'] is not None for r in rows) else None}


def observed_physical_capital(identities,now):
    """Aggregate comparable official USD account equity once per verified physical scope.

    This is a subtotal of PAPI accounts, not a wallet net worth or trade budget.
    The caller has already deduplicated (venue, canonical identity).
    """
    observed=[r for r in identities if r['status']=='partial' and r.get('venue')=='binance'
              and r.get('balance_currency')=='USD' and r.get('balance_equity_semantics')=='COLLATERAL_ADJUSTED_PORTFOLIO_EQUITY'
              and r.get('venue_reported_equity') is not None
              and all(r.get(k) is not None and 0<=now-r[k]<=120 for k in ('balance_observed_at','balance_received_at'))]
    available=[r for r in observed if r.get('account_status')=='NORMAL' and r.get('venue_reported_available') is not None]
    margins=[r for r in observed if r.get('venue_reported_margin') is not None]
    dex_values=[]
    for identity in identities:
        if identity.get('status')!='partial' or identity.get('venue')!='hyperliquid':
            continue
        if identity.get('collateral',{}).get('mode')!='STANDARD':
            continue
        seen=set()
        for dex in identity.get('dex_balances',[]):
            if dex['dex'] in seen or dex.get('collateral_token')!=0 or dex.get('observed_at') is None:
                continue
            seen.add(dex['dex'])
            at=dex['observed_at']
            if not 0<=now-at<=120:
                continue
            _,_,fx,fx_at=conversion_at({'quote_currency':'USDC','instrument_type':'PERPETUAL',
                'contract_multiplier':None},at,now)
            if fx is None or fx_at is None or not 0<=at-fx_at<=120 or decimal(fx)<=0:
                continue
            rate=decimal(fx)
            dex_values.append({'account_ids':identity.get('account_ids',[]),'dex':dex['dex'],
                'equity_usd':str(decimal(dex['account_value'])*rate),
                'margin_usd':str(decimal(dex['used_margin'])*rate),
                'available_usd':str(decimal(dex['withdrawable'])*rate) if dex.get('withdrawable') is not None else None,
                'fx_observed_at':fx_at,'observed_at':at})
    shared_values=[]
    for identity in identities:
        if identity.get('status')!='partial' or identity.get('venue')!='hyperliquid':
            continue
        collateral=identity.get('collateral',{})
        at=identity.get('observed_at')
        if collateral.get('mode') not in ('UNIFIED','PORTFOLIO') or at is None or not 0<=now-at<=120:
            continue
        for bucket in collateral.get('buckets',[]):
            coin=bucket['coin']
            if coin not in ('USDC','USDT'):
                continue
            _,_,fx,fx_at=conversion_at({'quote_currency':coin,'instrument_type':'PERPETUAL'},at,now)
            if fx is None or fx_at is None or not 0<=at-fx_at<=120 or decimal(fx)<=0:
                continue
            rate=decimal(fx)
            shared_values.append({'account_ids':identity.get('account_ids',[]),'token':bucket['token'],
                'coin':coin,'mode':collateral['mode'],'total_usd':str(decimal(bucket['total'])*rate),
                'held_usd':str(decimal(bucket['hold'])*rate),'fx_observed_at':fx_at,'observed_at':at})
    return {'status':'partial' if observed or dex_values or shared_values else 'unavailable',
            'observed_shared_token_balances':shared_values,
            'observed_standard_dex_balances':dex_values,
            'observed_standard_dex_equity_usd':str(sum((decimal(d['equity_usd']) for d in dex_values),decimal(0))) if dex_values else None,
            'observed_collateral_adjusted_equity_usd':str(sum((decimal(r['venue_reported_equity']) for r in observed),decimal(0))) if observed else None,
            'observed_available_usd':str(sum((decimal(r['venue_reported_available']) for r in available),decimal(0))) if available else None,
            'observed_initial_margin_usd':str(sum((decimal(r['venue_reported_margin']) for r in margins),decimal(0))) if margins else None,
            'available_identity_scopes':len(available),
            'valued_identity_scopes':len(observed),'unvalued_identity_scopes':len(identities)-len(observed),
            'coverage_complete':False,'available_usd':None,'orders_authorized':False}


def _um_pnl_by_currency(positions):
    totals={}
    for position in positions:
        currency=position['pnl_currency']
        pnl=position['venue_reported_unrealized_pnl']
        if currency is None or pnl is None:
            return None
        totals[currency]=totals.get(currency,decimal(0))+decimal(pnl)
    return {currency:str(value) for currency,value in totals.items()} or None


def binance_other_exposure(wallet, usdt_usd):
    """Read only before a risk increase. Spot is not spendable UM margin."""
    deadline = monotonic() + CAPITAL_READ_TOTAL_BUDGET_SEC
    read, sync, close = _binance_session_reader(wallet, deadline=deadline, recv_window=5000)
    try:
        _read_with_retry(sync, stage='cross_time', max_attempts=2, deadline=deadline)

        def get(url, **params):
            result, _ = _read_with_retry(lambda: read(url, **params), stage='cross_market',
                                         max_attempts=2, on_timestamp_drift=sync, deadline=deadline)
            return result

        return _other_exposure(get, usdt_usd, deadline)
    finally:
        close()


def _other_exposure(get, usdt_usd, deadline):
    papi = BINANCE_PORTFOLIO_URL + '/papi/v1/'
    if any(decimal(row['positionAmt']) for row in get(papi+'cm/positionRisk')):
        raise ValueError('COIN_M_PROTECTION_UNCONFIRMED')
    try:
        conditional = get(papi+'cm/algo/openAlgoOrders')
    except CapitalReadError as exc:
        # Some portfolio accounts still expose only the legacy COIN-M endpoint.
        if (exc.http_status, exc.venue_code) != (405, -4084):
            raise
        conditional = get(papi+'cm/conditional/openOrders')
    if isinstance(conditional, dict):
        conditional = conditional['orders']
    for orders in (conditional, get(papi+'cm/openOrders'), get(papi+'margin/openOrders'),
                   get(BINANCE_SPOT_URL+'/api/v3/openOrders')):
        if not isinstance(orders, list):
            raise ValueError('CROSS_MARKET_READ_INCOMPLETE')
        if orders:
            raise ValueError('CROSS_MARKET_PENDING_ORDER')

    quantities = {}
    def add(asset, amount):
        if amount < 0:
            raise ValueError('MARGIN_LIABILITY_UNCONFIRMED')
        if amount and asset not in ('USD', 'USDT', 'USDC'):
            quantities[asset] = quantities.get(asset, 0) + amount

    balances = get(papi+'balance')
    if not isinstance(balances, list) or not balances:
        raise ValueError('CROSS_MARKET_READ_INCOMPLETE')
    for row in balances:
        if any(decimal(row[k]) for k in ('crossMarginBorrowed', 'crossMarginInterest', 'negativeBalance')):
            raise ValueError('MARGIN_LIABILITY_UNCONFIRMED')
        add(row['asset'], decimal(row['totalWalletBalance']))
    for row in get(BINANCE_SPOT_URL+'/api/v3/account', omitZeroBalances='true')['balances']:
        add(row['asset'], decimal(row['free']) + decimal(row['locked']))

    holdings = {}
    for asset, amount in quantities.items():
        symbol = asset+'USDT'
        ticker = _payload(requests.get(BINANCE_SPOT_URL+'/api/v3/ticker/24hr',
            params={'symbol': symbol, 'type': 'MINI'}, timeout=_clamped_timeout(REQUEST_TIMEOUT, deadline),
            allow_redirects=False))
        price = decimal(ticker['lastPrice'])
        if ticker['symbol'] != symbol or price <= 0 or not -2 <= time()-int(ticker['closeTime'])/1000 <= 120:
            raise ValueError('SPOT_VALUATION_UNAVAILABLE')
        holdings[symbol] = amount * price * usdt_usd
    return holdings


class CapitalReadError(ValueError):
    """Sanitized capital read failure carrying classification and retry telemetry."""

    def __init__(self, category, *, stage=None, retryable=False, http_status=None,
                 venue_code=None, attempts=1, elapsed_ms=0.0, budget_exhausted=False,
                 rejected_after_budget=False, blocking_elapsed_ms=None):
        super().__init__(f'CAPITAL_READ_{category}:{stage or "unknown"}')
        self.category = category
        self.stage = stage
        self.retryable = bool(retryable)
        self.http_status = http_status
        self.venue_code = venue_code
        self.attempts = int(attempts)
        self.elapsed_ms = round(float(elapsed_ms), 1)
        self.budget_exhausted = bool(budget_exhausted)
        self.rejected_after_budget = bool(rejected_after_budget)
        self.blocking_elapsed_ms = (
            None if blocking_elapsed_ms is None else round(float(blocking_elapsed_ms), 1)
        )

    def to_dict(self):
        return {
            'category': self.category,
            'retryable': self.retryable,
            'stage': self.stage,
            'http_status': self.http_status,
            'venue_code': self.venue_code,
        }


def classify_capital_error(exc, *, stage=None):
    """Classify a read failure safely without exposing secrets, URLs or raw payloads."""
    if isinstance(exc, CapitalReadError):
        info = exc.to_dict()
        if stage is not None and not info.get('stage'):
            info['stage'] = stage
        return info

    http_status = None
    venue_code = None
    category = 'UNKNOWN'
    retryable = False
    message = str(exc)

    if isinstance(exc, (RequestsTimeout, TimeoutError)):
        category, retryable = 'TIMEOUT', True
    elif isinstance(exc, InvalidToken) or 'QUANT_CREDENTIAL_ENCRYPTION_KEY_MISSING' in message:
        category, retryable = 'AUTH', False
    elif isinstance(exc, (RequestsJSONDecodeError, RequestsInvalidJSONError, json.JSONDecodeError, UnicodeDecodeError, KeyError, TypeError, InvalidOperation)):
        category, retryable = 'DECODE', False
    elif isinstance(exc, (RequestsConnectionError, OSError)):
        category, retryable = 'NETWORK', True
    else:
        match = _HTTP_ERROR_RE.match(message)
        if match:
            http_status = int(match.group(1))
            if match.group(2) is not None:
                venue_code = int(match.group(2))
            if http_status in (429, 418) or venue_code in (-1003, -1015):
                category, retryable = 'RATE_LIMITED', True
            elif venue_code == -1021:
                category, retryable = 'TIMESTAMP_DRIFT', True
            elif http_status in (401, 403) or venue_code in (-2014, -2015, -1022):
                category, retryable = 'AUTH', False
            elif 500 <= http_status < 600 or venue_code == -1001:
                category, retryable = 'UPSTREAM_5XX', True
            elif 400 <= http_status < 500:
                category, retryable = 'VENUE_REJECTED', False
        elif isinstance(exc, ValueError) and (
            'INVALID' in message or 'DECODE' in message or 'SHAPE' in message
        ):
            category, retryable = 'DECODE', False

    return {
        'category': category,
        'retryable': retryable,
        'stage': stage,
        'http_status': http_status,
        'venue_code': venue_code,
    }


def _read_with_retry(fn, *, stage, max_attempts=3, delays=(0.25, 0.75),
                     on_timestamp_drift=None, sleep_fn=sleep, deadline=None):
    """Execute a read-only exchange call with bounded retries and a shared deadline."""
    started = monotonic()
    attempts = 0
    last_info = None
    while attempts < max_attempts:
        if deadline is not None and monotonic() >= deadline:
            elapsed = round((monotonic() - started) * 1000.0, 1)
            raise CapitalReadError(
                'TIMEOUT',
                stage=stage,
                retryable=True,
                attempts=attempts,
                elapsed_ms=elapsed,
                budget_exhausted=True,
            )
        attempts += 1
        call_started = monotonic()
        try:
            value = fn()
        except (CapitalReadError, RequestException, InvalidToken, ValueError, KeyError, TypeError, OSError, InvalidOperation) as exc:
            finished = monotonic()
            blocking_ms = round((finished - call_started) * 1000.0, 1)
            info = classify_capital_error(exc, stage=stage)
            last_info = info
            budget_out = deadline is not None and finished >= deadline
            if not info['retryable'] or attempts >= max_attempts or budget_out:
                elapsed = round((finished - started) * 1000.0, 1)
                raise CapitalReadError(
                    'TIMEOUT' if budget_out and info['retryable'] else info['category'],
                    stage=stage,
                    retryable=info['retryable'],
                    http_status=info['http_status'],
                    venue_code=info['venue_code'],
                    attempts=attempts,
                    elapsed_ms=elapsed,
                    budget_exhausted=budget_out,
                    rejected_after_budget=False,
                    blocking_elapsed_ms=blocking_ms,
                ) from None
            if info['category'] == 'TIMESTAMP_DRIFT' and on_timestamp_drift is not None:
                if deadline is None or monotonic() < deadline:
                    try:
                        on_timestamp_drift()
                    except (RequestException, ValueError, KeyError, TypeError, OSError):
                        pass
            delay = delays[min(attempts - 1, len(delays) - 1)] if delays else 0.0
            if deadline is not None:
                remaining = deadline - monotonic()
                if remaining <= 0 or delay >= remaining:
                    elapsed = round((monotonic() - started) * 1000.0, 1)
                    raise CapitalReadError(
                        'TIMEOUT',
                        stage=stage,
                        retryable=True,
                        http_status=info['http_status'],
                        venue_code=info['venue_code'],
                        attempts=attempts,
                        elapsed_ms=elapsed,
                        budget_exhausted=True,
                    ) from None
            if delay > 0:
                sleep_fn(delay)
        else:
            finished = monotonic()
            elapsed = round((finished - started) * 1000.0, 1)
            blocking_ms = round((finished - call_started) * 1000.0, 1)
            if deadline is not None and finished >= deadline:
                raise CapitalReadError(
                    'TIMEOUT',
                    stage=stage,
                    retryable=True,
                    attempts=attempts,
                    elapsed_ms=elapsed,
                    budget_exhausted=True,
                    rejected_after_budget=True,
                    blocking_elapsed_ms=blocking_ms,
                )
            return value, {
                'status': 'OK',
                'attempts': attempts,
                'retries': attempts - 1,
                'elapsed_ms': elapsed,
                'blocking_elapsed_ms': blocking_ms,
                'rejected_after_budget': False,
            }
    elapsed = round((monotonic() - started) * 1000.0, 1)
    raise CapitalReadError(
        (last_info or {}).get('category', 'UNKNOWN'),
        stage=stage,
        retryable=bool((last_info or {}).get('retryable')),
        http_status=(last_info or {}).get('http_status'),
        venue_code=(last_info or {}).get('venue_code'),
        attempts=attempts,
        elapsed_ms=elapsed,
        budget_exhausted=deadline is not None and monotonic() >= deadline,
    )


def _clamped_timeout(timeout, deadline):
    if deadline is None:
        return timeout
    remaining = deadline - monotonic()
    if remaining <= 0:
        raise TimeoutError('CAPITAL_READ_BUDGET_EXHAUSTED')
    if isinstance(timeout, tuple):
        conn_t, read_t = timeout
        return (min(conn_t, remaining), min(read_t, remaining))
    return min(float(timeout), remaining)


def _binance_session_reader(wallet, *, timeout=REQUEST_TIMEOUT, recv_window=10000, deadline=None):
    """Connection-pooled Binance read-only helper with explicit timestamp resync."""
    cipher = existing_cipher()
    key = cipher.decrypt(wallet['api_key_encrypted'].encode()).decode()
    secret = cipher.decrypt(wallet['secret_key_encrypted'].encode())
    session = requests.Session()
    state = {'offset': 0}

    def sync():
        started = time_ns() // 1_000_000
        eff_timeout = _clamped_timeout(timeout, deadline)
        reply = _payload(session.get(BINANCE_TIME_URL, timeout=eff_timeout, allow_redirects=False))
        state['offset'] = int(reply['serverTime']) - (started + time_ns() // 1_000_000) // 2
        return state['offset']

    def get(url, **parameters):
        eff_timeout = _clamped_timeout(timeout, deadline)
        query = urlencode({
            **parameters,
            'timestamp': time_ns() // 1_000_000 + state['offset'],
            'recvWindow': recv_window,
        })
        signature = hmac.digest(secret, query.encode(), 'sha256').hex()
        return _payload(session.get(
            url,
            params=query + '&signature=' + signature,
            headers={'X-MBX-APIKEY': key},
            timeout=eff_timeout,
            allow_redirects=False,
        ))

    def close():
        session.close()

    return get, sync, close


def observe_binance(wallet, *, _sleep_fn=sleep, total_budget_sec=CAPITAL_READ_TOTAL_BUDGET_SEC, leverage_symbols=()):
    overall_start = monotonic()
    budget_sec = float(total_budget_sec) if total_budget_sec is not None else None
    deadline = (overall_start + budget_sec) if budget_sec is not None else None
    stages = {}
    session_close = None
    resync_fn = None
    budget_exhausted = False
    rejected_after_budget = False

    try:
        if _binance_reader is not _DEFAULT_BINANCE_READER:
            get, stages['time_sync'] = _read_with_retry(
                lambda: _binance_reader(wallet, synchronize=True),
                stage='time_sync',
                max_attempts=3,
                sleep_fn=_sleep_fn,
                deadline=deadline,
            )
        else:
            try:
                get, resync_fn, session_close = _binance_session_reader(wallet, deadline=deadline)
            except TypeError:
                get, resync_fn, session_close = _binance_session_reader(wallet)
            _, stages['time_sync'] = _read_with_retry(
                resync_fn,
                stage='time_sync',
                max_attempts=3,
                sleep_fn=_sleep_fn,
                deadline=deadline,
            )

        def fetch_account():
            reply = get(BINANCE_PORTFOLIO_URL + '/papi/v1/account')
            if not isinstance(reply, dict):
                raise ValueError('BINANCE_ACCOUNT_SHAPE_INVALID')
            return reply

        account, stages['account'] = _read_with_retry(
            fetch_account,
            stage='account',
            max_attempts=3,
            on_timestamp_drift=resync_fn,
            sleep_fn=_sleep_fn,
            deadline=deadline,
        )
        observed = int(time())
        balance = binance_account_summary(account, observed)

        def fetch_positions():
            reply = get(BINANCE_POSITION_RISK)
            if not isinstance(reply, list):
                raise ValueError('BINANCE_POSITION_SHAPE_INVALID')
            return reply

        pos_rows, stages['um_positions'] = _read_with_retry(
            fetch_positions,
            stage='um_positions',
            max_attempts=3,
            on_timestamp_drift=resync_fn,
            sleep_fn=_sleep_fn,
            deadline=deadline,
        )
        pos_observed = int(time())
        positions = []
        for row in pos_rows:
            if not isinstance(row, dict):
                raise ValueError('BINANCE_POSITION_ROW_INVALID')
            q = decimal(row['positionAmt'])
            if q:
                positions.append({**native_position('binance', row['symbol'], q, row.get('markPrice'), pos_observed),
                                  'position_side': row.get('positionSide'),
                                  'entry_price': optional_decimal(row.get('entryPrice')),
                                  'venue_reported_notional': optional_decimal(row.get('notional')),
                                  'venue_reported_unrealized_pnl': optional_decimal(row.get('unRealizedProfit')),
                                  'venue_reported_margin': optional_decimal(row.get('initialMargin')),
                                  'pnl_currency': next((c for c in ('USDT', 'USDC') if row['symbol'].endswith(c)), None)})

        def fetch_open_orders():
            reply = get(BINANCE_PORTFOLIO_URL + '/papi/v1/um/openOrders')
            if not isinstance(reply, list):
                raise ValueError('BINANCE_OPEN_ORDERS_SHAPE_INVALID')
            return reply

        open_rows, stages['um_open_orders'] = _read_with_retry(
            fetch_open_orders,
            stage='um_open_orders',
            max_attempts=3,
            on_timestamp_drift=resync_fn,
            sleep_fn=_sleep_fn,
            deadline=deadline,
        )
        open_observed = int(time())
        orders = []
        for row in open_rows:
            if not isinstance(row, dict):
                raise ValueError('BINANCE_OPEN_ORDER_ROW_INVALID')
            remaining = max(decimal(0), decimal(row['origQty']) - decimal(row.get('executedQty', '0')))
            orders.append(native_order('binance', row['symbol'], row['orderId'], remaining, row.get('price'), row.get('reduceOnly'),
                side=row.get('side'), position_side=row.get('positionSide'), order_type=row.get('type'),
                trigger_price=row.get('stopPrice'), close_position=row.get('closePosition'),
                price_kind='LIMIT' if row.get('type') == 'LIMIT' else 'OTHER'))

        errors = []
        algo_count = None
        algo_observed = None
        algo_err = None
        try:
            def fetch_algo_orders():
                reply = get(BINANCE_PORTFOLIO_URL + '/papi/v1/um/algo/openAlgoOrders')
                rows = reply['orders'] if isinstance(reply, dict) else reply
                if not isinstance(rows, list):
                    raise ValueError('BINANCE_ALGO_ORDERS_SHAPE_INVALID')
                return rows

            algo_rows, stages['um_algo_orders'] = _read_with_retry(
                fetch_algo_orders,
                stage='um_algo_orders',
                max_attempts=2,
                on_timestamp_drift=resync_fn,
                sleep_fn=_sleep_fn,
                deadline=deadline,
            )
            parsed_algo = []
            for row in algo_rows:
                if not isinstance(row, dict):
                    raise ValueError('BINANCE_ALGO_ORDER_ROW_INVALID')
                parsed_algo.append(native_order('binance', row['symbol'], row['algoId'], row.get('quantity'),
                                                row.get('price'), row.get('reduceOnly'),
                                                side=row.get('side'), position_side=row.get('positionSide'),
                                                order_type=row.get('orderType') or row.get('type'),
                                                trigger_price=row.get('triggerPrice') or row.get('stopPrice'),
                                                close_position=row.get('closePosition'),
                                                price_kind='CONDITIONAL', order_scope='ALGO'))
            orders.extend(parsed_algo)
            algo_count = len(parsed_algo)
            algo_observed = int(time())
        except (CapitalReadError, RequestException, ValueError, KeyError, TypeError, OSError) as exc:
            if isinstance(exc, CapitalReadError):
                if exc.budget_exhausted:
                    budget_exhausted = True
                if exc.rejected_after_budget:
                    rejected_after_budget = True
                algo_err = exc.to_dict()
                stages['um_algo_orders'] = {
                    'status': 'UNAVAILABLE',
                    'attempts': exc.attempts,
                    'retries': max(0, exc.attempts - 1),
                    'elapsed_ms': exc.elapsed_ms,
                    'blocking_elapsed_ms': exc.blocking_elapsed_ms,
                    'budget_exhausted': exc.budget_exhausted,
                    'rejected_after_budget': exc.rejected_after_budget,
                    'error': algo_err,
                }
            else:
                algo_budget_out = bool(deadline is not None and monotonic() >= deadline)
                if algo_budget_out:
                    budget_exhausted = True
                algo_err = classify_capital_error(exc, stage='um_algo_orders')
                stages['um_algo_orders'] = {
                    'status': 'UNAVAILABLE',
                    'attempts': 1,
                    'retries': 0,
                    'elapsed_ms': 0.0,
                    'blocking_elapsed_ms': None,
                    'budget_exhausted': algo_budget_out,
                    'rejected_after_budget': False,
                    'error': algo_err,
                }
            errors.append('BINANCE_UM_ALGO_ORDERS_UNAVAILABLE')

        leverage = {}
        if leverage_symbols:
            params = {'symbol': next(iter(leverage_symbols))} if len(leverage_symbols) == 1 else {}
            try:
                rows, stages['um_leverage'] = _read_with_retry(
                    lambda: get(BINANCE_PORTFOLIO_URL + '/papi/v1/um/symbolConfig', **params),
                    stage='um_leverage', max_attempts=1, deadline=deadline)
                if not isinstance(rows, list):
                    raise ValueError('BINANCE_SYMBOL_CONFIG_INVALID')
                stamp = int(time())
                leverage = {row['symbol']: {'venue_leverage': int(row['leverage']), 'leverage_at': stamp}
                            for row in rows if row['symbol'] in leverage_symbols and int(row['leverage']) > 0}
            except (CapitalReadError, KeyError, TypeError, ValueError, OverflowError):
                stages['um_leverage'] = {'status': 'UNAVAILABLE', 'attempts': 1, 'retries': 0}

        total_attempts = sum(int(s.get('attempts', 0)) for s in stages.values())
        total_retries = sum(int(s.get('retries', 0)) for s in stages.values())
        unobserved_markets = ['BINANCE_SPOT', 'BINANCE_COIN_M', 'BINANCE_CROSS_MARGIN']
        if algo_err is not None:
            unobserved_markets.append('BINANCE_UM_ALGO_ORDERS')
        market_coverage = {
            'account_equity': {
                'status': 'AVAILABLE',
                'scope': 'BINANCE_PORTFOLIO_MARGIN_ACCOUNT',
                'observed_at': balance.get('balance_observed_at'),
                'received_at': balance.get('balance_received_at'),
            },
            'binance_um_positions': {
                'status': 'AVAILABLE',
                'count': len(positions),
                'observed_at': pos_observed,
            },
            'binance_um_regular_orders': {
                'status': 'AVAILABLE',
                'count': len(open_rows),
                'observed_at': open_observed,
            },
            'binance_um_algo_orders': (
                {'status': 'AVAILABLE', 'count': algo_count, 'observed_at': algo_observed}
                if algo_err is None
                else {'status': 'UNAVAILABLE', 'count': None, 'observed_at': None, 'error': algo_err}
            ),
            'binance_spot': {'status': 'UNCOVERED', 'reason': 'SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED'},
            'binance_coin_m': {'status': 'UNCOVERED', 'reason': 'SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED'},
            'binance_cross_margin': {'status': 'UNCOVERED', 'reason': 'SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED'},
        }
        overall_finished = monotonic()
        if deadline is not None and overall_finished >= deadline:
            budget_exhausted = True
        # UM is not the complete portfolio: do not count omitted spot holdings,
        # COIN-M positions, or cash/margin commitments as zero.
        return {'balance_scope': 'BINANCE_PORTFOLIO_MARGIN_ACCOUNT',
                **balance, **({'um_leverage': leverage} if leverage_symbols else {}),
                'positions': positions, 'orders': orders, 'position_scope': 'BINANCE_UM',
                'um_unrealized_pnl_by_currency': _um_pnl_by_currency(positions),
                'coverage_complete': False,
                'observed_markets': ['BINANCE_UM'],
                'unobserved_markets': unobserved_markets,
                'market_coverage': market_coverage,
                'read_diagnostics': {
                    'elapsed_ms': round((overall_finished - overall_start) * 1000.0, 1),
                    'budget_ms': round(budget_sec * 1000.0, 1) if budget_sec is not None else None,
                    'budget_exhausted': budget_exhausted,
                    'rejected_after_budget': rejected_after_budget,
                    'attempts': total_attempts,
                    'retries': total_retries,
                    'stages': stages,
                    'time_unit': 'UTC_SECONDS',
                },
                'blockers': ['SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED', *errors]}
    finally:
        if session_close is not None:
            session_close()


def observe_hyperliquid(wallet,dexes,collateral_tokens=None):
    address=_hyperliquid_address(wallet)
    abstraction=_hyperliquid_info('userAbstraction',address)
    positions=[];orders=[];balances=[];blockers=[]
    for dex in dexes:
        try:
            state=_hyperliquid_info('clearinghouseState',address,dex)
            summary=state['marginSummary']
            balances.append({'dex':dex,'collateral_token':(collateral_tokens or {}).get(dex),
                             'observed_at':int(time()),
                             'account_value':str(decimal(summary['accountValue'])),
                             'used_margin':str(decimal(summary['totalMarginUsed'])),
                             'cross_maintenance_margin':optional_decimal(state.get('crossMaintenanceMarginUsed')),
                             'isolated_margin':str(sum((decimal(a['position']['marginUsed'])
                                for a in state['assetPositions'] if a['position'].get('leverage',{}).get('type')=='isolated'),decimal(0))),
                             'withdrawable':optional_decimal(state.get('withdrawable'))})
            for asset in state['assetPositions']:
                row=asset['position'];q=decimal(row['szi'])
                if q:
                    mark=abs(decimal(row['positionValue'])/q) if row.get('positionValue') is not None else None
                    symbol=row['coin']
                    if dex and ':' not in symbol: symbol=dex+':'+symbol
                    positions.append({**native_position('hyperliquid',symbol,q,mark,int(time()),dex=dex),
                        'entry_price':optional_decimal(row.get('entryPx')),
                        'venue_reported_notional':optional_decimal(row.get('positionValue')),
                        'venue_reported_unrealized_pnl':optional_decimal(row.get('unrealizedPnl')),
                        'pnl_currency':'USDC' if (collateral_tokens or {}).get(dex)==0 else None,
                        'venue_reported_margin':optional_decimal(row.get('marginUsed'))})
            for row in _hyperliquid_info('frontendOpenOrders',address,dex):
                symbol=row['coin']
                if dex and ':' not in symbol and not symbol.startswith('@'): symbol=dex+':'+symbol
                orders.append(native_order('hyperliquid',symbol,row['oid'],row['sz'],row.get('limitPx'),
                                           row.get('reduceOnly'),dex=dex,
                                           price_kind='LIMIT' if row.get('isTrigger') is False and row.get('orderType')=='Limit' else 'OTHER'))
        except (RequestException,ValueError,KeyError,TypeError):
            blockers.append('HYPERLIQUID_DEX_SCOPE_UNAVAILABLE:'+dex)
    spot=None
    try:
        spot=[{'coin':r['coin'],'token':r.get('token'),'total':str(decimal(r['total'])),
               'hold':str(decimal(r['hold']))} for r in _hyperliquid_info('spotClearinghouseState',address)['balances']]
    except (RequestException,ValueError,KeyError,TypeError):
        blockers.append('HYPERLIQUID_SPOT_BALANCE_UNAVAILABLE')
    # Do not add DEX margin summaries and spot USDC: unified/portfolio modes
    # can share collateral, and separate modes may have other quote currencies.
    collateral=hyperliquid_collateral_buckets(abstraction,balances,spot)
    if collateral['mode']=='UNIFIED' and len(balances)==len(dexes) and not blockers:
        collateral['unified_risk']=unified_collateral_risk(balances,spot)
    return {'balance_scope':'HYPERLIQUID_NATIVE_COLLATERAL','abstraction':abstraction,
            'dex_balances':balances,'spot_balances':spot,'positions':positions,'orders':orders,
            'collateral':collateral,
            'position_scope':'HYPERLIQUID_REQUESTED_DEXES','coverage_complete':False,
            'blockers':['SHARED_COLLATERAL_AND_SPOT_VALUATION_UNCONFIRMED',*blockers]}


def equity_position_marks(report,catalog,now,*,rates=None):
    """Value only catalog-confirmed units, never classify by stripped ticker."""
    rates={} if rates is None else rates
    def quote_rate(item):
        currency=item.get('quote_currency')
        if currency not in rates:
            _,_,fx,at=conversion_at(item,now,now)
            rates[currency]=(decimal(fx),at) if fx is not None and at is not None and 0<=now-at<=120 and decimal(fx)>0 else (None,None)
        return rates[currency]

    for position in report['positions']:
        item=catalog.get((position['venue'],position['venue_symbol']))
        position.update(instrument_id=None,market_type=None,underlying_id=None,gross_notional_usd=None)
        if not item:
            continue
        position.update(instrument_id=item['instrument_id'],market_type=item['market_type'],underlying_id=item.get('underlying_id'))
        native=position.get('venue_reported_notional')
        if native is not None:
            notional=abs(decimal(native))
        elif item['instrument_type']=='PERPETUAL' and item['contract_multiplier']==1 and position['mark_price'] is not None and decimal(position['mark_price'])>0:
            notional=abs(decimal(position['quantity']))*decimal(position['mark_price'])
        else:
            continue
        fx,fx_at=quote_rate(item)
        if fx is not None:
            position['gross_notional_usd']=str(notional*fx)
            position.update(valuation_at=now,fx_observed_at=fx_at)
    for order in report['orders']:
        item=catalog.get((order['venue'],order['venue_symbol']))
        order.update(instrument_id=item['instrument_id'] if item else None,
                     market_type=item['market_type'] if item else None,underlying_id=item.get('underlying_id') if item else None,indicative_notional_usd=None)
        # Only actual remaining limit-order quantity and limit price, not a
        # trigger price, market price approximation or an execution guarantee.
        if (not item or item['contract_multiplier']!=1 or order['reduce_only']
                or order.get('price_kind')!='LIMIT' or order['quantity'] is None or order['price'] is None):
            continue
        quantity,price=map(decimal,(order['quantity'],order['price']))
        if quantity<=0 or price<=0:
            continue
        fx,fx_at=quote_rate(item)
        if fx is not None:
            order.update(indicative_notional_usd=str(quantity*price*fx),
                         valuation_at=now,fx_observed_at=fx_at)
    return report


def observed_equity_exposure(identities,now):
    """Subtotal only: fresh, classified USD marks from verified identity scopes.

    Count hedge legs separately for gross exposure; do not net them or sum
    collateral balances. Unknown products and unobserved scopes stay unknown.
    """
    positions=[p for identity in identities if identity['status']=='partial'
               for p in identity.get('positions',[])]
    equity=[p for p in positions if p.get('market_type')=='US_EQUITY']
    valued=[]
    for p in equity:
        stamps=(p.get('observed_at'),p.get('valuation_at'),p.get('fx_observed_at'))
        value=p.get('gross_notional_usd')
        if value is not None and all(t is not None and 0<=now-t<=120 for t in stamps):
            valued.append(decimal(value))
    orders=[o for identity in identities if identity['status']=='partial'
            for o in identity.get('orders',[]) if not o.get('reduce_only')]
    equity_orders=[o for o in orders if o.get('market_type')=='US_EQUITY']
    valued_orders=[decimal(o['indicative_notional_usd']) for o in equity_orders
                   if o.get('indicative_notional_usd') is not None
                   and all(o.get(k) is not None and 0<=now-o[k]<=120
                           for k in ('observed_at','valuation_at','fx_observed_at'))]
    groups={}
    for records,field,kind in ((equity,'gross_notional_usd','position'),(equity_orders,'indicative_notional_usd','order')):
        for row in records:
            underlying=row.get('underlying_id')
            if not underlying:
                continue
            g=groups.setdefault(underlying,{'underlying_id':underlying,'position_count':0,'order_count':0,
                'valued_positions':0,'valued_orders':0,'gross':decimal(0),'orders':decimal(0)})
            g[kind+'_count']+=1
            if row.get(field) is not None and all(row.get(k) is not None and 0<=now-row[k]<=120 for k in ('observed_at','valuation_at','fx_observed_at')):
                g['valued_'+kind+'s']+=1
                g['gross' if kind=='position' else 'orders']+=decimal(row[field])
    underlying_exposure=[{'underlying_id':g['underlying_id'],'position_count':g['position_count'],
        'order_count':g['order_count'],'valued_positions':g['valued_positions'],'valued_orders':g['valued_orders'],
        'observed_gross_usd':str(g['gross']) if g['valued_positions'] else None,
        'observed_limit_order_notional_usd':str(g['orders']) if g['valued_orders'] else None,
        'coverage_complete':False} for g in sorted(groups.values(),key=lambda x:x['underlying_id'])]
    by_market=[]
    for market in ('CRYPTO','US_EQUITY'):
        market_positions=[p for p in positions if p.get('market_type')==market]
        market_orders=[o for o in orders if o.get('market_type')==market]
        def amounts(records,field):
            return [decimal(r[field]) for r in records if r.get(field) is not None and
                    all(r.get(k) is not None and 0<=now-r[k]<=120 for k in ('observed_at','valuation_at','fx_observed_at'))]
        gross=amounts(market_positions,'gross_notional_usd')
        pending=amounts(market_orders,'indicative_notional_usd')
        pnl_by_currency={}
        for position in market_positions:
            currency=position.get('pnl_currency')
            pnl=position.get('venue_reported_unrealized_pnl')
            at=position.get('observed_at')
            if currency and pnl is not None and at is not None and 0<=now-at<=120:
                pnl_by_currency[currency]=pnl_by_currency.get(currency,decimal(0))+decimal(pnl)
        by_market.append({'market_type':market,'position_count':len(market_positions),'order_count':len(market_orders),
            'valued_positions':len(gross),'valued_orders':len(pending),
            'observed_unrealized_pnl_by_currency':{currency:str(amount) for currency,amount in pnl_by_currency.items()},
            'observed_gross_usd':str(sum(gross,decimal(0))) if gross else None,
            'observed_limit_order_notional_usd':str(sum(pending,decimal(0))) if pending else None})
    return {'status':'partial' if any(row['valued_positions'] or row['valued_orders']
            or row['observed_unrealized_pnl_by_currency'] for row in by_market) else 'unavailable',
            'by_market':by_market,'by_underlying':underlying_exposure,
            'observed_limit_order_notional_usd':str(sum(valued_orders,decimal(0))) if valued_orders else None,
            'identified_equity_orders':len(equity_orders),'valued_equity_orders':len(valued_orders),
            'unvalued_equity_orders':len(equity_orders)-len(valued_orders),
            'unclassified_non_reduce_only_orders':sum(o.get('market_type') is None for o in orders),
            'observed_gross_usd':str(sum(valued,decimal(0))) if valued else None,
            'observed_positions':len(positions),'identified_equity_positions':len(equity),
            'valued_equity_positions':len(valued),'unvalued_equity_positions':len(equity)-len(valued),
            'unclassified_positions':sum(p.get('market_type') is None for p in positions),
            'unavailable_identity_scopes':sum(r['status']!='partial' for r in identities),
            'observed_non_reduce_only_orders':sum(not o.get('reduce_only')
                for r in identities if r['status']=='partial' for o in r.get('orders',[])),
            'coverage_complete':False}


def observe_market_capital(owner,account_id=None):
    recent_fills = []
    recent_funding = []
    with read_engine().connect() as connection:
        if account_id is not None:
            market = require_owned_account(account_id,owner,connection=connection,market_type=None)
            if market == 'US_EQUITY':
                recent_fills = [dict(row) for row in connection.execute(text("""
                    SELECT DISTINCT ON (fill->>'fill_id')
                        fill->>'fill_id' AS fill_id, payload->'intent'->>'symbol' AS symbol,
                        CAST(fill->>'at' AS double precision) AS at,
                        fill->>'quantity' AS quantity, fill->>'price' AS price,
                        fill->>'fee' AS fee, fill->>'fee_currency' AS fee_currency,
                        fill->>'venue_realized_pnl' AS venue_realized_pnl,
                        fill->>'venue_closed_pnl' AS venue_closed_pnl,
                        j.payload->>'reference_price' AS reference_price, j.payload->>'native_side' AS side,
                        i.contract_multiplier, i.quote_currency,
                        CASE WHEN fill->>'fill_id' LIKE 'hyperliquid:%' THEN 'USDC'
                             WHEN fill->>'fill_id' LIKE 'binance:%' THEN i.quote_currency END AS pnl_currency
                    FROM adaptive_execution_journal j
                    JOIN quant_market_instruments i ON i.instrument_id=j.payload->>'instrument_id'
                        AND i.market_type='US_EQUITY'
                    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(
                        j.payload::jsonb->'native_reconciliation'->'fill_receipts',
                        j.payload::jsonb->'fill_receipts', '[]'::jsonb
                    )) fill
                    WHERE j.account_id=:account AND fill->>'fill_id' IS NOT NULL
                    ORDER BY fill->>'fill_id', j.updated_at DESC
                """), {'account': account_id}).mappings()]
                recent_funding = [dict(row) for row in connection.execute(text("""
                    SELECT DISTINCT i.venue, i.venue_symbol AS symbol, receipt->>'transaction_id' AS transaction_id,
                        CAST(receipt->>'at_ms' AS bigint) AS at_ms,
                        receipt->>'currency' AS currency, receipt->>'amount' AS amount
                    FROM adaptive_execution_journal j
                    JOIN quant_market_instruments i ON i.instrument_id=j.payload->>'instrument_id'
                        AND i.market_type='US_EQUITY'
                    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(
                        j.payload::jsonb->'native_fill_ledger'->'venue_cashflows'->'funding_receipts'
                    )='array' THEN j.payload::jsonb->'native_fill_ledger'->'venue_cashflows'->'funding_receipts'
                        ELSE '[]'::jsonb END) receipt
                    WHERE j.account_id=:account
                    ORDER BY at_ms DESC LIMIT 50
                """), {'account': account_id}).mappings()]
        groups=_scope(connection,owner)
        catalog={(r['venue'],r['venue_symbol']):r for r in instrument_catalog(
            'US_EQUITY',connection=connection)['instruments'] if r['instrument_type']=='PERPETUAL'}
        # Reuse the original Crypto symbol registry, not another instrument store.
        rows=connection.execute(text("SELECT key,value FROM system_configs WHERE key IN ('binance_available_symbols','hyperliquid_available_symbols')")).all()
        now=int(time())
        for key,value in rows:
            venue=key.split('_',1)[0]
            for entry in json.loads(value):
                symbol=entry.get('name')
                if not symbol or entry.get('type',entry.get('category')) not in (None,'crypto','CRYPTO'):
                    continue
                if venue=='binance' and symbol.endswith('USDT'):
                    currency='USDT'
                elif venue=='hyperliquid' and ':' not in symbol and not symbol.startswith('@'):
                    currency='USDC'
                else:
                    continue
                catalog.setdefault((venue,symbol),{'instrument_id':instrument_id('CRYPTO',venue,'PERPETUAL',symbol),
                    'market_type':'CRYPTO','instrument_type':'PERPETUAL','venue':venue,'venue_symbol':symbol,
                    'quote_currency':currency,'contract_multiplier':1,'received_at':now,
                    'underlying_id':None})
    results=[];dexes=None;collateral_tokens=None;rates={}
    for (venue,identity),group in groups.items():
        if account_id is not None and account_id not in group['accounts']:
            continue
        result={'venue':venue,'account_ids':sorted(group['accounts']),
                'markets':sorted(set(group['accounts'].values())),'status':'unavailable',
                'orders_authorized':False}
        if venue not in ('binance','hyperliquid'):
            results.append({**result,'reason':'VENUE_UNSUPPORTED'});continue
        # Verify the current read identity before using its response. A stale
        # binding is not permission to merge unrelated accounts.
        wallet=None
        verified_accounts=[]
        for aid,candidate in group['wallets'].items():
            try:
                canonical=canonical_identity(venue,candidate)
                if sha256(f'{venue}:mainnet:{canonical}'.encode()).hexdigest()==identity:
                    verified_accounts.append(aid)
                    if wallet is None:
                        wallet=candidate
            except (RequestException,InvalidToken,ValueError,KeyError,TypeError,OSError):
                continue
        result['verified_account_ids']=sorted(verified_accounts)
        if wallet is None or (account_id is not None and account_id not in verified_accounts):
            results.append({**result,'reason':'CURRENT_IDENTITY_UNVERIFIED'});continue
        try:
            if venue=='hyperliquid' and dexes is None:
                data=_payload(requests.post(HYPERLIQUID_INFO,json={'type':'perpDexs'},
                                            timeout=REQUEST_TIMEOUT,allow_redirects=False))
                dexes=['',*sorted({d['name'] for d in data if d and d.get('name')})]
                try:
                    metas=_payload(requests.post(HYPERLIQUID_INFO,json={'type':'allPerpMetas'},
                                                timeout=REQUEST_TIMEOUT,allow_redirects=False))
                    if len(metas)==len(data):
                        collateral_tokens={'':metas[0].get('collateralToken')}
                        for index,dex in enumerate(data):
                            if index and dex and dex.get('name'):
                                collateral_tokens[dex['name']]=metas[index].get('collateralToken')
                except (RequestException,ValueError,KeyError,TypeError,OSError):
                    collateral_tokens=None
            observed=observe_binance(wallet) if venue=='binance' else observe_hyperliquid(wallet,dexes,collateral_tokens)
            observed=equity_position_marks(observed,catalog,now,rates=rates)
            result.update(status='partial',observed_at=int(time()),**observed)
        except (RequestException,InvalidToken,ValueError,KeyError,TypeError,OSError) as error:
            result['reason']=type(error).__name__
        results.append(result)
    from services.research_math import native_fill_shortfall
    recent_fills = sorted(recent_fills, key=lambda fill: fill['at'], reverse=True)[:50]
    for fill in recent_fills:
        fill['shortfall'] = native_fill_shortfall(fill)
    now=int(time())
    return {'as_of':now,'scope':'VERIFIED_PHYSICAL_IDENTITIES',
            'recent_fills':recent_fills,
            'recent_funding':recent_funding,
            'observed_equity_exposure':observed_equity_exposure(results,now),
            'observed_physical_capital':observed_physical_capital(results,now),
            'status':'partial' if any(r['status']=='partial' for r in results) else 'unavailable',
            'identities':results,'physical_equity_usd':None,'global_gross_exposure_usd':None,
            'orders_authorized':False,'manual_orders':'observe_only'}
