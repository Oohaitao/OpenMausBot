"""Read current perpetual positions using existing venue identity bindings."""
import hmac
import logging
import os
import re
import time
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from urllib.parse import urlencode

import requests
from cryptography.fernet import Fernet, InvalidToken
from eth_account import Account as EthereumAccount

from services.evidence_hash import digest

log = logging.getLogger(__name__)
BINANCE_POSITION_RISK = 'https://papi.binance.com/papi/v1/um/positionRisk'
BINANCE_PORTFOLIO_URL = 'https://papi.binance.com'
BINANCE_FUTURES_URL = 'https://fapi.binance.com'
BINANCE_SPOT_URL = 'https://api.binance.com'
BINANCE_TIME_URL = 'https://fapi.binance.com/fapi/v1/time'
HYPERLIQUID_INFO = 'https://api.hyperliquid.xyz/info'
REQUEST_TIMEOUT = (5, 12)


def existing_cipher():
    key = os.getenv('QUANT_CREDENTIAL_ENCRYPTION_KEY', '').strip().encode()
    if not key:
        for key_file in (Path('/etc/openmausbot/quant-credentials.key'), Path('/app/data/.encryption_key')):
            if key_file.is_file():
                key = key_file.read_bytes().strip()
                if key:
                    break
    key = key or os.getenv('HYPERLIQUID_ENCRYPTION_KEY', '').strip().encode()
    if not key:
        raise ValueError('QUANT_CREDENTIAL_ENCRYPTION_KEY_MISSING: restore original exchange credential encryption key')
    return Fernet(key)


def _payload(response):
    if response.status_code != 200:
        detail = ''
        try:
            err_body = response.json()
            if isinstance(err_body, dict):
                code = err_body.get('code')
                msg = err_body.get('msg') or err_body.get('error') or ''
                detail = f'code={code} {msg}'.strip() if code is not None else str(msg)
        except Exception:
            detail = (response.text or '')[:120]
        raise ValueError(f'EXCHANGE_HTTP_{response.status_code}:{detail}'.rstrip(':'))
    return response.json()


def _number(value):
    if value is None:
        return None
    amount = Decimal(str(value))
    if not amount.is_finite():
        raise ValueError('EXCHANGE_POSITION_INVALID')
    return amount


def _position(source, identifier, symbol, quantity, entry, mark, pnl, liquidation, leverage, observed_at):
    return {'id': identifier, 'symbol': symbol, 'source': source, 'basis': 'exchange_observation',
            'side': 'long' if quantity > 0 else 'short', 'quantity': str(quantity),
            'entry_price': entry, 'mark_price': mark, 'unrealized_pnl': pnl,
            'liquidation_price': liquidation, 'leverage': leverage, 'observed_at': observed_at}


def _binance_reader(wallet, *, synchronize=False, timeout=REQUEST_TIMEOUT):
    cipher = existing_cipher()
    key = cipher.decrypt(wallet['api_key_encrypted'].encode()).decode()
    secret = cipher.decrypt(wallet['secret_key_encrypted'].encode())
    offset = 0
    if synchronize:
        started = time.time_ns() // 1_000_000
        reply = _payload(requests.get(BINANCE_TIME_URL, timeout=timeout, allow_redirects=False))
        offset = int(reply['serverTime']) - (started + time.time_ns() // 1_000_000) // 2

    def get(url, **parameters):
        query = urlencode({**parameters, 'timestamp': time.time_ns() // 1_000_000 + offset, 'recvWindow': 5000})
        signature = hmac.digest(secret, query.encode(), 'sha256').hex()
        return _payload(requests.get(url, params=query + '&signature=' + signature,
                                    headers={'X-MBX-APIKEY': key}, timeout=timeout, allow_redirects=False))

    return get


def _hyperliquid_info(kind, address, dex=''):
    request = {'type': kind, 'user': address}
    if dex:
        request['dex'] = dex
    return _payload(requests.post(HYPERLIQUID_INFO, json=request, timeout=REQUEST_TIMEOUT, allow_redirects=False))


def _hyperliquid_address(wallet):
    address = wallet['master_wallet_address'] or wallet['wallet_address']
    if not address or not re.fullmatch(r'0x[0-9a-fA-F]{40}', address):
        raise ValueError('HYPERLIQUID_ADDRESS_INVALID')
    return address


def _binance_positions(wallet,*,native=False):
    data = _binance_reader(wallet, synchronize=True)(BINANCE_POSITION_RISK)
    if not isinstance(data, list):
        raise ValueError('BINANCE_POSITION_RESPONSE_INVALID')
    observed_at = datetime.now(timezone.utc).isoformat()
    result = []
    for value in data:
        quantity = _number(value['positionAmt'])
        if quantity:
            symbol = value['symbol'] if native else value['symbol'].removesuffix('USDT')
            result.append(_position(
                'binance', value['symbol'] + ':' + value.get('positionSide', 'BOTH'), symbol, quantity,
                _number(value.get('entryPrice')), _number(value.get('markPrice')),
                _number(value.get('unRealizedProfit')), _number(value.get('liquidationPrice')),
                _number(value.get('leverage')), observed_at,
            ))
    return {'status': 'available', 'items': result}


def _hyperliquid_positions(wallet,*,native=False,dexes=('','xyz')):
    address = _hyperliquid_address(wallet)
    result = []
    status = 'available'
    for dex in dexes:
        try:
            data = _hyperliquid_info('clearinghouseState', address, dex)
            observed_at = datetime.now(timezone.utc).isoformat()
            for asset in data['assetPositions']:
                value = asset['position']
                quantity = _number(value['szi'])
                if quantity and abs(quantity) >= Decimal('0.00000001'):
                    notional = _number(value.get('positionValue'))
                    mark = abs(notional / quantity) if notional is not None else None
                    coin = value['coin']
                    symbol = coin if native else (coin.split(':', 1)[-1].upper() if coin.lower().startswith('xyz:') else coin)
                    result.append(_position(
                        'hyperliquid', dex + ':' + coin, symbol, quantity, _number(value.get('entryPx')),
                        mark, _number(value.get('unrealizedPnl')), _number(value.get('liquidationPx')),
                        _number((value.get('leverage') or {}).get('value')), observed_at,
                    ))
        except (requests.RequestException, ValueError, KeyError, TypeError, InvalidOperation):
            if not dex:
                raise
            status = 'partial'
    return {'status': status, 'items': result}


def observe_positions(source, wallet, *, native=False, dexes=('','xyz')):
    if wallet is None:
        return {'status': 'not_configured', 'items': []}
    try:
        return (_hyperliquid_positions(wallet,native=native,dexes=dexes) if source == 'hyperliquid'
                else _binance_positions(wallet,native=native))
    except (requests.RequestException, OSError, KeyError, TypeError, ValueError, InvalidToken, InvalidOperation) as error:
        log.warning('Position observation unavailable for %s: %s', source, type(error).__name__)
        return {'status': 'unavailable', 'items': []}


def _open_order(source, group, identifier, symbol, side, kind, quantity, price, trigger,
                reduce_only, timestamp, client_id):
    return {'id': f'{source}:{group}:{identifier}', 'order_id': str(identifier), 'source': source,
            'symbol': symbol, 'side': side, 'order_type': kind, 'quantity': _number(quantity),
            'price': _number(price), 'trigger_price': _number(trigger), 'reduce_only': reduce_only,
            'client_order_id': client_id,
            'observed_at': datetime.fromtimestamp(int(timestamp) / 1_000, tz=timezone.utc).isoformat() if timestamp else None}


def _binance_open_orders(wallet,*,native=False):
    get = _binance_reader(wallet, synchronize=True)
    regular = get(BINANCE_PORTFOLIO_URL + '/papi/v1/um/openOrders')
    if not isinstance(regular, list):
        raise ValueError('BINANCE_OPEN_ORDERS_INVALID')
    items = [_open_order('binance', 'regular', order['orderId'], (order['symbol'] if native else order['symbol'].removesuffix('USDT')),
                         order['side'].lower(), order['type'], order['origQty'], order['price'],
                         order.get('stopPrice'), order.get('reduceOnly') is True, order.get('time'),
                         order.get('clientOrderId'))
             for order in regular]
    try:
        reply = get(BINANCE_PORTFOLIO_URL + '/papi/v1/um/algo/openAlgoOrders')
        orders = reply['orders'] if isinstance(reply, dict) else reply
        if not isinstance(orders, list):
            raise ValueError('BINANCE_OPEN_ALGO_ORDERS_INVALID')
        items.extend([_open_order('binance', 'algo', order['algoId'], (order['symbol'] if native else order['symbol'].removesuffix('USDT')),
                                  order['side'].lower(), order.get('orderType') or order['algoType'],
                                  order.get('quantity'), order.get('price'), order.get('triggerPrice'),
                                  order.get('reduceOnly') is True, order.get('createTime'),
                                  order.get('clientAlgoId')) for order in orders])
    except (requests.RequestException, ValueError, KeyError, TypeError, InvalidOperation):
        return {'status': 'partial', 'items': items}
    return {'status': 'available', 'items': items}


def _hyperliquid_open_orders(wallet,*,native=False,dexes=('','xyz')):
    address = _hyperliquid_address(wallet)
    items = []
    for dex in dexes:
        try:
            orders = _hyperliquid_info('frontendOpenOrders', address, dex)
            items.extend([_open_order(
                'hyperliquid', dex, order['oid'], (order['coin'] if native else order['coin'].removeprefix('xyz:').upper()),
                'buy' if order['side'] == 'B' else 'sell', order['orderType'], order['sz'],
                order.get('limitPx'), order.get('triggerPx') if order.get('isTrigger') else None,
                order.get('reduceOnly') is True, order.get('timestamp'), order.get('cloid'),
            ) for order in orders])
        except (requests.RequestException, ValueError, KeyError, TypeError, InvalidOperation):
            if not dex:
                raise
            return {'status': 'partial', 'items': items}
    return {'status': 'available', 'items': items}


def observe_open_orders(source, wallet, *, native=False, dexes=('','xyz')):
    if wallet is None:
        return {'status': 'not_configured', 'items': []}
    try:
        return (_hyperliquid_open_orders(wallet,native=native,dexes=dexes) if source == 'hyperliquid'
                else _binance_open_orders(wallet,native=native))
    except (requests.RequestException, OSError, KeyError, TypeError, ValueError, InvalidToken, InvalidOperation) as error:
        log.warning('Open order observation unavailable for %s: %s', source, type(error).__name__)
        return {'status': 'unavailable', 'items': []}


def canonical_identity(source, wallet):
    if source == 'binance':
        get = _binance_reader(wallet, synchronize=True)
        identifier = str(get(BINANCE_SPOT_URL + '/sapi/v1/account/info').get('uid', ''))
        if not identifier.isascii() or not identifier.isdecimal():
            raise ValueError('BINANCE_EXECUTION_IDENTITY_INVALID')
        return 'uid:' + identifier
    private_key = existing_cipher().decrypt(wallet['private_key_encrypted'].encode()).decode()
    signer = EthereumAccount.from_key(private_key).address.lower()
    role = _hyperliquid_info('userRole', signer)
    if role.get('role') == 'agent':
        identifier = role.get('data', {}).get('user', '').lower()
    elif role.get('role') in {'user', 'vault', 'subAccount'}:
        identifier = signer
    else:
        raise ValueError('HYPERLIQUID_EXECUTION_IDENTITY_UNVERIFIED')
    if not re.fullmatch(r'0x[0-9a-f]{40}', identifier) or identifier != _hyperliquid_address(wallet).lower():
        raise ValueError('HYPERLIQUID_EXECUTION_IDENTITY_INVALID')
    return identifier


def observe_order(source, wallet, symbol, client_id, *, native=False):
    if source == 'binance':
        get = _binance_reader(wallet, synchronize=True)
        symbol = symbol.upper()
        pair = symbol if native or symbol.endswith('USDT') else symbol + 'USDT'
        order = get(BINANCE_PORTFOLIO_URL + '/papi/v1/um/order', symbol=pair, origClientOrderId=client_id)
        if order['clientOrderId'] != client_id or order['symbol'] != pair:
            raise ValueError('BINANCE_ORDER_IDENTITY_MISMATCH')
        identifier, status = str(order['orderId']), order['status']
        filled = _number(order['executedQty'])
    else:
        cloid = '0x' + digest(client_id)[:32]
        request = {'type': 'orderStatus', 'user': _hyperliquid_address(wallet), 'oid': cloid}
        reply = _payload(requests.post(HYPERLIQUID_INFO, json=request, timeout=REQUEST_TIMEOUT, allow_redirects=False))
        if reply.get('status') == 'unknownOid':
            return {'status': 'unknownOid', 'order_id': None, 'filled_quantity': None}
        result = reply['order']
        order = result['order']
        if order['coin'] != symbol or (order.get('cloid') and order['cloid'] != cloid):
            raise ValueError('HYPERLIQUID_ORDER_IDENTITY_MISMATCH')
        identifier, status = str(order['oid']), result['status']
        size = _number(order['origSz'])
        if native:
            remaining=_number(order['sz'])
            if size is None or remaining is None or not 0<=remaining<=size or (status=='filled' and remaining!=0):
                raise ValueError('HYPERLIQUID_ORDER_QUANTITY_INVALID')
            filled=size-remaining
        else:
            filled = size if status == 'filled' else max(Decimal(0), size - _number(order['sz']))
    return {'status': status, 'order_id': identifier, 'filled_quantity': str(filled)}


def observe_connection(source, credentials, *, dex=None):
    if source == 'binance':
        get = _binance_reader({'api_key_encrypted': credentials['api_key'],
                               'secret_key_encrypted': credentials['secret_key']}, synchronize=True)
        try:
            permissions = get(BINANCE_SPOT_URL + '/sapi/v1/account/apiRestrictions')
        except (requests.RequestException, ValueError):
            permissions = {}
        try:
            account = get(BINANCE_PORTFOLIO_URL + '/papi/v1/account')
            futures = get(BINANCE_PORTFOLIO_URL + '/papi/v1/um/accountConfig')
            from services.trading_market_capital import binance_account_summary
            summary = binance_account_summary(account, int(time.time()))
            equity, available, margin = (_number(summary[key]) for key in
                ('venue_reported_equity', 'venue_reported_available', 'venue_reported_margin'))
            budget_complete = all(v is not None for v in (equity, available, margin))
            currency, scope = 'USD', 'BINANCE_PORTFOLIO_MARGIN_ACCOUNT'
            capable = (permissions.get('enableReading') is True
                       and permissions.get('enablePortfolioMarginTrading') is True
                       and account.get('accountStatus') in (None, 'NORMAL')
                       and futures.get('canTrade') is True)
        except (requests.RequestException, ValueError):
            # Fall back to standard Binance USD-M Futures account when Portfolio Margin is not enabled.
            fapi = get(BINANCE_FUTURES_URL + '/fapi/v2/account')
            equity = _number(fapi.get('totalMarginBalance'))
            available = _number(fapi.get('availableBalance'))
            margin = _number(fapi.get('totalInitialMargin'))
            budget_complete = all(v is not None for v in (equity, available, margin))
            currency, scope = 'USDT', 'BINANCE_USDM_FUTURES_ACCOUNT'
            capable = bool(fapi.get('canTrade') is True and (permissions.get('enableReading', True) is True))
    else:
        private_key = existing_cipher().decrypt(credentials['private_key'].encode()).decode()
        signer = EthereumAccount.from_key(private_key).address.lower()
        address = (credentials.get('master_wallet_address') or signer).lower()
        if not re.fullmatch(r'0x[0-9a-f]{40}', address):
            raise ValueError('HYPERLIQUID_ADDRESS_INVALID')
        mode=_hyperliquid_info('userAbstraction', address)
        currency='USDC'
        scope='HYPERLIQUID_DEFAULT_DEX'
        if dex is not None and mode in ('disabled','standard'):
            state=_hyperliquid_info('clearinghouseState',address,dex)
            summary=state['marginSummary']
            equity,margin,available=(_number(summary['accountValue']),_number(summary['totalMarginUsed']),
                                     _number(state['withdrawable']))
            scope='HYPERLIQUID_STANDARD_DEX:'+dex
            budget_complete=all(v is not None for v in (equity,margin,available))
        elif dex is not None:
            # Shared collateral needs all participating markets, not a DEX subtotal.
            equity=margin=available=None
            scope='HYPERLIQUID_SHARED_COLLATERAL'
            budget_complete=False
        elif mode in ('unifiedAccount','portfolioMargin'):
            # The spot clearinghouse is the actual balance source; do not
            # add the per-DEX summary on top of a shared token balance.
            spot = _hyperliquid_info('spotClearinghouseState', address)
            usdc = next((asset for asset in spot['balances'] if asset['coin'] == 'USDC'), None)
            equity = _number(usdc['total']) if usdc else Decimal(0)
            margin = _number(usdc['hold']) if usdc else Decimal(0)
            available = max(Decimal(0),equity-margin)
            scope='HYPERLIQUID_USDC_COLLATERAL'
            # Portfolio margin permits borrowing against other tokens. A USDC
            # subtotal is not a complete portfolio risk budget.
            budget_complete=mode=='unifiedAccount'
        else:
            state = _hyperliquid_info('clearinghouseState', address)
            summary = state['marginSummary']
            equity = _number(summary['accountValue'])
            margin = _number(summary['totalMarginUsed'])
            available = _number(state['withdrawable'])
            budget_complete=mode in ('disabled','standard') and all(v is not None for v in (equity,available,margin))
        role = _hyperliquid_info('userRole', signer)
        capable = (role.get('data', {}).get('user', '').lower() == address if role.get('role') == 'agent'
                   else role.get('role') in {'user', 'vault', 'subAccount'} and signer == address)
    return {'equity': str(equity) if equity is not None else None,
            'available_balance': str(available) if available is not None else None,
            'used_margin': str(margin) if margin is not None else None,
            'balance_currency':currency,'balance_scope':scope,'budget_complete':budget_complete,
            'venue_capable': capable, 'observed_at': datetime.now(timezone.utc).isoformat()}
