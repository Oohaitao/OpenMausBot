"""Public mainnet endpoints used by OpenMausBot Quant canonical market collectors."""
from dataclasses import dataclass
from decimal import Decimal
from time import time
from datetime import datetime, timezone
import os

from requests import Session


HYPERLIQUID_INFO = 'https://api.hyperliquid.xyz/info'
BINANCE_FUTURES = 'https://fapi.binance.com'
BINANCE_SPOT = 'https://api.binance.com'

# Reviewed trade.xyz product specifications (not a listing assumption).
# TSM and ARM refer to their US-listed ADS; ASML to its US registry share.
XYZ_EQUITY_SPECS = {
    'xyz:' + ticker: (ticker, 'USD', 1)
    for ticker in 'SMH NVDA AAPL MSFT GOOGL AMZN META TSLA AMD MU AVGO TSM ASML INTC ARM PLTR COIN MSTR HOOD'.split()
}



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

    # The listed contracts' official specifications express trade quantity in units of the stock.
    # Other instruments retain unknown multipliers until their specifications are verified.
    EQUITY_UNIT_CONTRACTS = frozenset(('METAUSDT','NVDAUSDT','GOOGLUSDT','MSTRUSDT','AMZNUSDT','COINUSDT','PLTRUSDT'))

    def equity_perpetual_catalog(self, verified_underlyings=None):
        from .source import US_EQUITY_CANDIDATES, equity_instrument, equity_underlying_id
        underlyings = verified_underlyings
        rows = self._get('/fapi/v1/exchangeInfo')['symbols']
        observed = int(time())
        items = []
        for row in rows:
            if (row['status'] != 'TRADING' or row['contractType'] != 'TRADIFI_PERPETUAL'
                    or row.get('underlyingType') != 'EQUITY' or row.get('baseAsset') not in US_EQUITY_CANDIDATES):
                continue
            ticker = (underlyings.get(row['symbol']) if underlyings is not None else
                      row['baseAsset'] if row['symbol']==row['baseAsset']+row['quoteAsset'] else None)
            items.append(equity_instrument('binance','PERPETUAL',row['symbol'], observed_at=observed,
                venue_asset_id=row['symbol'],quote_currency=row['quoteAsset'],
                underlying_id=equity_underlying_id(ticker) if ticker in US_EQUITY_CANDIDATES else None,
                contract_multiplier=1 if row['symbol'] in self.EQUITY_UNIT_CONTRACTS and ticker==row['baseAsset'] else None,
                venue_metadata={k:row[k] for k in ('baseAsset','marginAsset','contractType','underlyingType',
                    'underlyingSubType','status','filters','pricePrecision','quantityPrecision','onboardDate') if k in row}))
        return items

    def equity_token_catalog(self, api_key):
        from .source import US_EQUITY_CANDIDATES, equity_instrument, equity_underlying_id
        if not api_key:
            raise ValueError('BINANCE_EQUITY_MARKET_DATA_KEY_REQUIRED')
        response = self.session.get(BINANCE_SPOT + '/sapi/v1/equity/market/tokenized-assets',
                                    headers={'X-MBX-APIKEY': api_key},timeout=10,allow_redirects=False)
        response.raise_for_status()
        assets = {row['assetCode']: row for row in response.json()
                  if row.get('underlyingEquitySymbol') in US_EQUITY_CANDIDATES}
        response = self.session.get(BINANCE_SPOT + '/api/v3/exchangeInfo', timeout=10,allow_redirects=False)
        response.raise_for_status()
        observed = int(time())
        items = []
        matched = set()
        for row in response.json()['symbols']:
            asset = assets.get(row['baseAsset'])
            if not asset or row['status'] != 'TRADING' or not row.get('isSpotTradingAllowed'):
                continue
            matched.add(row['baseAsset'])
            items.append(equity_instrument('binance','TOKENIZED_EQUITY',row['symbol'],observed_at=observed,
                venue_asset_id=row['symbol'], underlying_id=equity_underlying_id(asset['underlyingEquitySymbol']),
                quote_currency=row['quoteAsset'],
                venue_metadata={'tokenized_asset':asset,'filters':row.get('filters',[]),'status':row['status']}))
        return {'instruments':items,'unpaired_assets':sorted(set(assets)-matched)}

    def equity_get(self, instrument, endpoint, params=None):
        spot = instrument['instrument_type'] == 'TOKENIZED_EQUITY'
        root = BINANCE_SPOT if spot else BINANCE_FUTURES
        prefix = '/api/v3/' if spot else '/fapi/v1/'
        response = self.session.get(root + prefix + endpoint,
            params={'symbol': instrument['venue_symbol'], **(params or {})},
            timeout=10, allow_redirects=False)
        response.raise_for_status()
        return response.json()

    def equity_candles(self, instrument, start, end):
        spot = instrument['instrument_type'] == 'TOKENIZED_EQUITY'
        rows = self.equity_get(instrument, 'klines',
            {'interval':'1m','startTime':start*1000,'endTime':end*1000-1,'limit':1000 if spot else 1500})
        return parse_binance_klines(rows, instrument['venue_symbol'])

    def equity_historical_metrics(self,instrument,start,end):
        """Native close observations, not additional trade candle series."""
        if instrument['instrument_type']!='PERPETUAL':
            return []
        native=instrument['venue_symbol']
        params={'interval':'1m','startTime':start*1000,'endTime':end*1000-1,'limit':1000}
        data={}
        for endpoint,key,identity in (('markPriceKlines','mark_price','symbol'),
                                      ('indexPriceKlines','oracle_price','pair')):
            rows=self._get('/fapi/v1/'+endpoint,{identity:native,**params})
            if not isinstance(rows,list):
                raise ValueError('BINANCE_HISTORICAL_METRICS_INVALID')
            seen=set()
            for r in rows:
                ts=int(r[0])
                if ts%60000 or int(r[6])!=ts+59999 or ts in seen or not start*1000<=ts<end*1000:
                    raise ValueError('BINANCE_HISTORICAL_METRICS_GRID_INVALID')
                seen.add(ts)
                px=Decimal(str(r[4]))
                if not px.is_finite() or px<=0:
                    raise ValueError('BINANCE_HISTORICAL_PRICE_INVALID')
                data.setdefault(ts//1000,{'timestamp':ts//1000,'observed_at':ts//1000+60})[key]=float(px)
        # Public OI statistics only retain recent 5m-or-longer observations.
        # Do not request older history or fill missing minutes with a stale value.
        earliest=max(start,(int(time())-29*86400+299)//300*300)
        if earliest<end:
            rows=self._get('/futures/data/openInterestHist',{'symbol':native,'period':'5m',
                'startTime':earliest*1000,'endTime':end*1000-1,'limit':500})
            if not isinstance(rows,list):
                raise ValueError('BINANCE_HISTORICAL_OI_INVALID')
            seen=set()
            for r in rows:
                ms=int(r['timestamp'])
                if r['symbol']!=native or ms%300000 or ms in seen or not earliest*1000<=ms<end*1000:
                    raise ValueError('BINANCE_HISTORICAL_OI_IDENTITY_INVALID')
                seen.add(ms)
                oi=Decimal(str(r['sumOpenInterest']))
                if not oi.is_finite() or oi<0:
                    raise ValueError('BINANCE_HISTORICAL_OI_INVALID')
                # OI timestamp is actual observation time. When sharing a key
                # with closed-minute prices, use the later availability.
                data.setdefault(ms//1000,{'timestamp':ms//1000,'observed_at':ms//1000})['open_interest']=float(oi)
        return [data[k] for k in sorted(data)]


    def equity_observations(self, instrument):
        ticker = self.equity_get(instrument, 'ticker/24hr')
        book = self.equity_get(instrument, 'depth', {'limit':10})
        perp = instrument['instrument_type'] == 'PERPETUAL'
        metrics = {}
        if perp:
            premium = self.equity_get(instrument,'premiumIndex')
            oi = self.equity_get(instrument,'openInterest')
            metrics = {'mark_price':float(premium['markPrice']),'oracle_price':float(premium['indexPrice']),
                       'funding_rate':float(premium['lastFundingRate']),'open_interest':float(oi['openInterest'])}
        at = int(time())
        return {'price':float(ticker['lastPrice']), 'price_kind':'LAST_TRADE',
                'observed_at':int(ticker['closeTime'])/1000, 'received_at':at,
                'quote_volume_24h':float(ticker['quoteVolume']), 'metrics':metrics,
                'metrics_observed_at':max(int(premium['time']),int(oi.get('time',premium['time'])))/1000 if perp else None,
                'oracle_observed_at':int(premium['time'])/1000 if perp else None,
                'book':{'levels':[[{'px':x[0],'sz':x[1]} for x in book[k]] for k in ('bids','asks')]},
                'book_observed_at':int(book.get('T',book.get('E',at*1000)))/1000}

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

    def equity_perpetual_catalog(self, verified_specs=None):
        from .source import US_EQUITY_CANDIDATES, equity_instrument, equity_underlying_id
        specs = XYZ_EQUITY_SPECS if verified_specs is None else verified_specs
        dexes = self._info({'type':'perpDexs'})
        metas = self._info({'type':'allPerpMetas'})
        observed = int(time())
        items = []
        for dex_index, dex in enumerate(dexes):
            if not dex or dex_index == 0:
                continue
            name = dex['name']
            meta = metas[dex_index]
            for index, row in enumerate(meta['universe']):
                native = row['name']
                spec = specs.get(native)
                if not spec or row.get('isDelisted') or not native.startswith(name + ':'):
                    continue
                ticker, quote_currency, multiplier = spec
                if ticker not in US_EQUITY_CANDIDATES:
                    continue
                items.append(equity_instrument('hyperliquid','PERPETUAL',native,observed_at=observed,
                    venue_asset_id=str(100000 + dex_index * 10000 + index), dex=name,
                    underlying_id=equity_underlying_id(ticker), quote_currency=quote_currency,
                    contract_multiplier=multiplier,
                    venue_metadata={'dex_index':dex_index,'index_in_meta':index,
                                    'collateral_token_index':meta.get('collateralToken'),
                                    'szDecimals':row.get('szDecimals'),'maxLeverage':row.get('maxLeverage')}))
        return items

    def equity_spot_catalog(self, verified_tokens):
        from .source import US_EQUITY_CANDIDATES, equity_instrument, equity_underlying_id
        meta = self._info({'type':'spotMeta'})
        observed = int(time())
        tokens = {token['index']:token for token in meta['tokens']}
        items = []
        for pair in meta['universe']:
            base, quote = (tokens[index] for index in pair['tokens'])
            spec = verified_tokens.get(base['tokenId'])
            if not spec or spec['ticker'] not in US_EQUITY_CANDIDATES:
                continue
            index = pair['index']
            native = pair['name'] if index == 0 else '@' + str(index)
            items.append(equity_instrument('hyperliquid','TOKENIZED_EQUITY',native,observed_at=observed,
                venue_asset_id=str(10000 + index), underlying_id=equity_underlying_id(spec['ticker']),
                quote_currency=quote['name'],token_ratio=spec.get('token_ratio'),
                effective_at=spec.get('effective_at'),
                venue_metadata={'pair':pair['name'],'spot_index':index,'base_token_id':base['tokenId'],
                                'quote_token_id':quote['tokenId'],'szDecimals':base.get('szDecimals')}))
        return items

    def equity_candles(self, instrument, start, end):
        # The native symbol already includes the DEX or spot @index.
        rows = self._info({'type':'candleSnapshot','req':{'coin':instrument['venue_symbol'],
            'interval':'1m','startTime':start*1000,'endTime':end*1000-1}})
        return [{'timestamp':int(r['t'])//1000,'open':float(r['o']),'high':float(r['h']),
                 'low':float(r['l']),'close':float(r['c']),'volume':float(r['v']),
                 'quote_volume':None,'trade_count':int(r['n']) if 'n' in r else None}
                for r in rows if r['s']==instrument['venue_symbol'] and r['i']=='1m'
                and int(r['t'])%60000==0 and int(r['T'])==int(r['t'])+59999]

    def equity_recent_trades(self, instrument):
        return self._info({'type':'recentTrades','coin':instrument['venue_symbol']})

    def equity_observations(self, instrument):
        native = instrument['venue_symbol']
        perp = instrument['instrument_type']=='PERPETUAL'
        if perp:
            meta, contexts = self._info({'type':'metaAndAssetCtxs','dex':instrument['dex']})
            index = next(i for i,r in enumerate(meta['universe']) if r['name']==native and not r.get('isDelisted'))
            raw = contexts[index]
        else:
            meta, contexts = self._info({'type':'spotMetaAndAssetCtxs'})
            raw = next(r for r in contexts if r['coin']==native)
        book = self._info({'type':'l2Book','coin':native})
        at = int(time())
        return {'price':float(raw['markPx']), 'price_kind':'MARK_PRICE',
                'observed_at':at,'received_at':at,
                'quote_volume_24h':float(raw['dayNtlVlm']),
                'metrics':{k:float(raw[v]) for k,v in
                    [('mark_price','markPx'),('oracle_price','oraclePx'),('open_interest','openInterest'),('funding_rate','funding')]
                    if perp and raw.get(v) is not None},
                'book':book,'book_observed_at':int(book['time'])/1000}

    def equity_funding_history(self, instrument, start, end):
        if instrument['instrument_type'] != 'PERPETUAL':
            return []
        return self._info({'type':'fundingHistory','coin':instrument['venue_symbol'],
                           'startTime':start*1000,'endTime':end*1000-1})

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

class AlpacaEquityPublic:
    """US stock data only. Feed selection remains explicit, never fallback to another feed."""
    def __init__(self, feed):
        if feed not in ('iex','sip','boats','overnight','delayed_sip'):
            raise ValueError('Unsupported Alpaca stock feed')
        self.feed = feed
        self.session = Session()
        key, secret = os.getenv('ALPACA_DATA_KEY_ID'), os.getenv('ALPACA_DATA_SECRET_KEY')
        if not key or not secret:
            raise ValueError('ALPACA_DATA_NOT_CONFIGURED')
        self.session.headers.update({'APCA-API-KEY-ID':key,'APCA-API-SECRET-KEY':secret})

    def _get(self, path, params=None, *, calendar=False):
        base = 'https://paper-api.alpaca.markets' if calendar else 'https://data.alpaca.markets'
        r = self.session.get(base+path,params=params,timeout=15,allow_redirects=False)
        r.raise_for_status()
        return r.json()

    def equity_catalog(self):
        from .source import US_EQUITY_CANDIDATES, equity_instrument, equity_underlying_id
        rows = self._get('/v2/assets',{'status':'active','asset_class':'us_equity'},calendar=True)
        at=int(time())
        return [equity_instrument('alpaca-'+self.feed,'EQUITY_REFERENCE',r['symbol'],
                    observed_at=at,venue_asset_id=r['id'],underlying_id=equity_underlying_id(r['symbol']),
                    quote_currency='USD',venue_metadata={'feed':self.feed,'exchange':r['exchange'],
                    'overnight_tradable':'overnight_tradable' in r.get('attributes',[])})
                for r in rows if r['symbol'] in US_EQUITY_CANDIDATES]

    def equity_candles(self, instrument, start, end):
        def iso(t):return datetime.fromtimestamp(t,timezone.utc).isoformat()
        params={'timeframe':'1Min','start':iso(start),'end':iso(end),'feed':self.feed,
                'adjustment':'raw','limit':10000}
        rows=[]
        while True:
            page=self._get('/v2/stocks/'+instrument['venue_symbol']+'/bars',params)
            rows.extend({'timestamp':int(datetime.fromisoformat(r['t'].replace('Z','+00:00')).timestamp()),
                'open':r['o'],'high':r['h'],'low':r['l'],'close':r['c'],'volume':r.get('v'),
                'quote_volume':None,'trade_count':r.get('n')} for r in page.get('bars') or [])
            if not page.get('next_page_token'):return rows
            params['page_token']=page['next_page_token']

    def regular_calendar(self,start,end):
        return self._get('/v2/calendar',{'start':start,'end':end},calendar=True)

    def equity_observations(self,instrument):
        raw=self._get('/v2/stocks/'+instrument['venue_symbol']+'/snapshot',{'feed':self.feed})
        trade=raw.get('latestTrade')
        if not trade:
            return None
        at=int(datetime.fromisoformat(trade['t'].replace('Z','+00:00')).timestamp())
        return {'price':float(trade['p']),'price_kind':'LAST_TRADE','observed_at':at,
                'received_at':int(time()),'quote_volume_24h':None,'metrics':{}}
