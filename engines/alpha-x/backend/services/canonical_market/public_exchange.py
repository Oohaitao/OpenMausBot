"""Public mainnet endpoints used by Alpha-X's canonical market collectors."""
from dataclasses import dataclass
from decimal import Decimal

from requests import Session


HYPERLIQUID_INFO = 'https://api.hyperliquid.xyz/info'
BINANCE_FUTURES = 'https://fapi.binance.com'


@dataclass(frozen=True)
class BinanceCandle:
    exchange: str
    symbol: str
    interval: str
    timestamp: int
    open_price: Decimal
    high_price: Decimal
    low_price: Decimal
    close_price: Decimal
    volume: Decimal
    quote_volume: Decimal
    taker_buy_volume: Decimal
    taker_sell_volume: Decimal
    taker_buy_notional: Decimal
    taker_sell_notional: Decimal
    trade_count: int


def parse_binance_klines(rows, symbol):
    if not isinstance(rows, list):
        raise ValueError('BINANCE_CANDLE_RESPONSE_INVALID')
    candles = []
    for row in rows:
        timestamp, closed_at = int(row[0]), int(row[6])
        if timestamp % 60_000 or closed_at != timestamp + 59_999:
            raise ValueError('BINANCE_CANDLE_GRID_INVALID')
        o, h, l, c, volume, quote, buy, buy_quote = (Decimal(str(row[index])) for index in (1, 2, 3, 4, 5, 7, 9, 10))
        if not all(value.is_finite() for value in (o, h, l, c, volume, quote, buy, buy_quote)):
            raise ValueError('BINANCE_CANDLE_VALUES_INVALID')
        candles.append(BinanceCandle('binance', symbol, '1m', timestamp // 1000, o, h, l, c,
                                     volume, quote, buy, volume - buy, buy_quote, quote - buy_quote, int(row[8])))
    return candles


class BinancePublic:
    environment = 'mainnet'

    def __init__(self):
        self.session = Session()

    def _get(self, path, params=None):
        response = self.session.get(BINANCE_FUTURES + path, params=params, timeout=10, allow_redirects=False)
        response.raise_for_status()
        if response.status_code != 200:
            raise ValueError('BINANCE_UNEXPECTED_HTTP_STATUS')
        return response.json()

    def available_symbols(self):
        rows = self._get('/fapi/v1/exchangeInfo')['symbols']
        return {row['symbol'][:-4]: row['symbol'] for row in rows if row['status'] == 'TRADING'
                and row['contractType'] == 'PERPETUAL' and row['quoteAsset'] == 'USDT' and row['symbol'].endswith('USDT')}

    def fetch_ticker(self, symbol):
        raw = self._get('/fapi/v1/ticker/24hr', {'symbol': symbol + 'USDT'})
        premium = self.fetch_premium_index(symbol)
        price = float(raw['lastPrice'])
        oi = float(self.fetch_open_interest(symbol))
        return {'price': price, 'price_kind': 'LAST_TRADE',
                'mark_price': float(premium['mark_price']), 'oracle_price': float(premium['index_price']),
                'change24h': float(raw['priceChange']), 'percentage24h': float(raw['priceChangePercent']),
                'volume24h': float(raw['quoteVolume']), 'open_interest': oi,
                'open_interest_notional': oi * price, 'funding_rate': float(premium['funding_rate']),
                'exchange_observed_at': int(raw['closeTime']) / 1000}

    def fetch_klines(self, symbol, interval, *, limit, start_time, end_time):
        rows = self._get('/fapi/v1/klines', {'symbol': symbol + 'USDT', 'interval': interval,
                                            'limit': min(limit, 1500), 'startTime': start_time, 'endTime': end_time})
        return parse_binance_klines(rows, symbol)

    def fetch_open_interest(self, symbol):
        return Decimal(self._get('/fapi/v1/openInterest', {'symbol': symbol + 'USDT'})['openInterest'])

    def fetch_premium_index(self, symbol):
        raw = self._get('/fapi/v1/premiumIndex', {'symbol': symbol + 'USDT'})
        return {'funding_rate': raw['lastFundingRate'], 'mark_price': raw['markPrice'], 'index_price': raw['indexPrice']}

    def fetch_orderbook(self, symbol):
        return self._get('/fapi/v1/depth', {'symbol': symbol + 'USDT', 'limit': 10})


class HyperliquidPublic:
    environment = 'mainnet'

    def __init__(self, symbol_map=None):
        self.symbol_map = symbol_map if symbol_map is not None else {}
        self.session = Session()

    def _info(self, payload):
        response = self.session.post(HYPERLIQUID_INFO, json=payload, timeout=15, allow_redirects=False)
        response.raise_for_status()
        if response.status_code != 200:
            raise ValueError('HYPERLIQUID_UNEXPECTED_HTTP_STATUS')
        return response.json()

    def available_symbols(self):
        primary = self._info({'type': 'meta'})['universe']
        hip3 = self._info({'type': 'meta', 'dex': 'xyz'})['universe']
        symbols = {row['name'].split(':', 1)[-1].upper(): row['name'] for row in hip3 if not row.get('isDelisted')}
        symbols.update({row['name'].upper(): row['name'] for row in primary if not row.get('isDelisted')})
        return symbols

    def fetch_ticker(self, symbol):
        # The canonical symbol registry uses the primary perpetual before a
        # matching xyz symbol, exactly as the original collector.
        for dex in (None, 'xyz'):
            query = {'type': 'metaAndAssetCtxs'}
            if dex:
                query['dex'] = dex
            meta, contexts = self._info(query)
            for index, row in enumerate(meta['universe']):
                name = row['name']
                if name.split(':', 1)[-1].upper() != symbol or row.get('isDelisted'):
                    continue
                raw = contexts[index]
                price, previous = float(raw['markPx']), float(raw['prevDayPx'])
                oi = float(raw['openInterest'])
                change = price - previous if previous > 0 else None
                return {'price':price,'price_kind':'MARK_PRICE','mark_price':price,
                        'oracle_price':float(raw['oraclePx']),'change24h':change,
                        'percentage24h':change / previous * 100 if change is not None else None,
                        'volume24h':float(raw['dayNtlVlm']),'open_interest':oi,
                        'open_interest_notional':oi*price,'funding_rate':float(raw['funding']),
                        'exchange_observed_at':None,'venue_symbol':name}
        raise ValueError('MARKET_SYMBOL_NOT_FOUND')

    def fetch_klines(self, symbol, start_ms, end_ms):
        remote_symbol = self.symbol_map.get(symbol, symbol)
        rows = self._info({'type': 'candleSnapshot', 'req': {
            'coin': remote_symbol, 'interval': '1m', 'startTime': start_ms, 'endTime': end_ms,
        }})
        if not isinstance(rows, list):
            raise ValueError('HYPERLIQUID_CANDLE_RESPONSE_INVALID')
        candles = []
        for row in rows:
            opened = int(row['t'])
            if row.get('s', remote_symbol) != remote_symbol or row.get('i', '1m') != '1m' or opened % 60_000:
                raise ValueError('HYPERLIQUID_CANDLE_GRID_INVALID')
            close, volume = float(row['c']), float(row['v'])
            candles.append({'timestamp': opened // 1000, 'open': float(row['o']), 'high': float(row['h']),
                            'low': float(row['l']), 'close': close, 'volume': volume, 'quote_volume': volume * close,
                            'trade_count': int(row.get('n', 0))})
        return candles
