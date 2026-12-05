"""Collect minute Hyperliquid trade and L2 facts with actual observation timestamps."""
import json
import logging
import math
import time
from contextlib import closing
from datetime import datetime, timezone
from decimal import InvalidOperation

from clickhouse_connect.driver.exceptions import ClickHouseError
from sqlalchemy.exc import SQLAlchemyError
from websocket import WebSocketException, WebSocketTimeoutException, create_connection

from .book_features import book_sample
from .realtime_cache import write_cache, instrument_cache_key
from .trade_flow import TradeFlowWriter


log = logging.getLogger(__name__)
WEBSOCKET = 'wss://api.hyperliquid.xyz/ws'
BINANCE_WEBSOCKET = 'wss://fstream.binance.com/market/ws'
STREAM_ERRORS = (WebSocketException, OSError, ValueError, TypeError, KeyError, InvalidOperation)


class CanonicalFlowWriter:
    def __init__(self, repository):
        self.repository = repository
        self.trade_since = {}
        self.book_since = {}
        self.minutes = {}
        self.seen_trades = {}
        self.book_history = {}
        self.last_book = {}
        self.last_asset = {}

    def subscribed(self, symbol, channel, now):
        eligible_since = self.trade_since if channel == 'trades' else self.book_since
        eligible_since.setdefault(symbol, (int(now) // 60 + 1) * 60)

    def _state(self, symbol, minute):
        return self.minutes.setdefault((symbol, minute), {
            'buy_volume': 0., 'sell_volume': 0., 'buy_notional': 0., 'sell_notional': 0.,
            'buy_count': 0, 'sell_count': 0, 'books': [], 'dirty': True,
        })

    def trade(self, symbol, trade, now):
        observed = int(trade['time']) // 1000
        minute = observed // 60 * 60
        current = int(now) // 60 * 60
        if symbol not in self.trade_since or not max(self.trade_since[symbol], current - 300) <= minute <= current:
            return
        identity = (symbol, trade.get('tid'), trade.get('hash'), trade['time'], trade['side'], trade['px'], trade['sz'])
        if identity in self.seen_trades:
            return
        size, price = float(trade['sz']), float(trade['px'])
        if trade['side'] not in {'A', 'B'} or not (math.isfinite(price) and math.isfinite(size) and price > 0 and size > 0):
            raise ValueError('HYPERLIQUID_TRADE_INVALID')
        self.seen_trades[identity] = minute
        state = self._state(symbol, minute)
        side = 'buy' if trade['side'] == 'B' else 'sell'
        state[side + '_volume'] += size
        state[side + '_notional'] += size * price
        state[side + '_count'] += 1
        state['dirty'] = True

    def book(self, symbol, data, now):
        observed = float(data['time']) / 1000
        if not 0 <= now - observed <= 30 or self.last_book.get(symbol, 0) >= observed:
            return
        sample = book_sample(data, observed)
        if sample is None:
            return
        bid, ask = (float(level[0]['px']) for level in data['levels'])
        bd, ad = sample['bid_depth'], sample['ask_depth']
        minute = int(observed) // 60 * 60
        if symbol in self.book_since and minute >= self.book_since[symbol]:
            state = self._state(symbol, minute)
            state['books'].append((bid, ask, ask - bid, bd, ad, (bd - ad) / (bd + ad) if bd + ad else 0., observed))
            state['dirty'] = True
        self.last_book[symbol] = observed
        history = [item for item in self.book_history.get(symbol, ()) if item['timestamp'] >= now - 150]
        self.book_history[symbol] = (history + [sample])[-32:]

    def asset(self, symbol, data, now):
        observed = float(data['time']) / 1000 if data.get('time') is not None else now
        if not 0 <= now - observed <= 30 or self.last_asset.get(symbol, 0) + 10 > observed:
            return
        ctx = data['ctx']
        fields = {'open_interest': 'openInterest', 'funding_rate': 'funding', 'mark_price': 'markPx', 'oracle_price': 'oraclePx'}
        values = {key: float(ctx[field]) if ctx.get(field) is not None else None for key, field in fields.items()}
        if not any(value is not None for value in values.values()) or any(value is not None and not math.isfinite(value) for value in values.values()):
            return
        self.repository.write_records('market_asset_metrics', [{
            'source': 'hyperliquid', 'symbol': symbol, 'ts': datetime.fromtimestamp(observed, timezone.utc),
            'version': time.time_ns(), **values,
        }])
        self.last_asset[symbol] = observed
        write_cache(f'market:latest:{symbol}', {'source': 'hyperliquid', 'environment': 'mainnet', 'symbol': symbol,
                    'timestamp': observed, 'received_at': now, 'price': values['mark_price'], **values}, 120)

    def flush(self, now):
        current = int(now) // 60 * 60
        for (symbol, minute), state in self.minutes.items():
            if minute >= current - 60 or not state['dirty']:
                continue
            base = {'source': 'hyperliquid', 'symbol': symbol, 'ts': datetime.fromtimestamp(minute, timezone.utc),
                    'version': time.time_ns()}
            if state['buy_count'] + state['sell_count']:
                self.repository.write_records('market_flow_1m', [{
                    **base, 'taker_buy_volume': state['buy_volume'], 'taker_sell_volume': state['sell_volume'],
                    'taker_buy_notional': state['buy_notional'], 'taker_sell_notional': state['sell_notional'],
                    'cvd_delta': state['buy_volume'] - state['sell_volume'],
                    'buy_trade_count': state['buy_count'], 'sell_trade_count': state['sell_count'],
                }])
            books = state['books']
            if books:
                averages = [sum(row[index] for row in books) / len(books) for index in range(6)]
                self.repository.write_records('market_orderbook_1m', [{
                    **base, **dict(zip(('best_bid_avg', 'best_ask_avg', 'spread_avg', 'bid_depth_avg',
                                       'ask_depth_avg', 'imbalance_avg'), averages)),
                    'spread_max': max(row[2] for row in books), 'imbalance_max': max(row[5] for row in books),
                    'imbalance_min': min(row[5] for row in books), 'sample_count': len(books),
                    'last_observed_at': datetime.fromtimestamp(max(row[6] for row in books), timezone.utc),
                }])
            state['dirty'] = False
        self.minutes = {key: state for key, state in self.minutes.items() if key[1] >= current - 300 or state['dirty']}
        self.seen_trades = {key: minute for key, minute in self.seen_trades.items() if minute >= current - 300}
        for symbol, samples in self.book_history.items():
            if samples and now - samples[-1]['timestamp'] <= 30:
                write_cache(f'market:book:mainnet:{symbol}', {'source': 'hyperliquid', 'environment': 'mainnet',
                            'symbol': symbol, 'samples': samples}, 180)


def watch_hyperliquid(repository, coin_symbols, stop, *, equity=False):
    retry = 1
    writer = None if equity else CanonicalFlowWriter(repository)
    trades = None if equity else TradeFlowWriter('hyperliquid', coin_symbols.values())
    equity_minutes = {}
    channels = ('trades',) if equity else ('trades', 'l2Book', 'activeAssetCtx')
    while not stop.is_set():
        if writer is not None:
            writer.trade_since.clear()
            writer.book_since.clear()
            writer.book_history.clear()
        try:
            with closing(create_connection(WEBSOCKET, timeout=4, redirect_limit=0)) as socket:
                for coin in coin_symbols:
                    for channel in channels:
                        subscription = {'type': channel, 'coin': coin}
                        socket.send(json.dumps({'method': 'subscribe', 'subscription': subscription}))
                maintenance = time.monotonic()
                last_received = last_ping = maintenance
                while not stop.is_set():
                    try:
                        raw = socket.recv()
                    except WebSocketTimeoutException:
                        raw = None
                    if raw == '':
                        raise WebSocketException('Hyperliquid closed the stream')
                    now = time.time()
                    monotonic = time.monotonic()
                    if raw is not None:
                        last_received = monotonic
                        retry = 1
                        try:
                            message=json.loads(raw)
                            if equity:
                                if message.get('channel')=='trades':
                                    for trade in message['data']:
                                        native=coin_symbols.get(trade['coin'])
                                        minute=int(trade['time'])//60000*60
                                        if native and int(now)//60*60-300<=minute<=int(now)//60*60:
                                            equity_minutes.setdefault((native,minute),{})[(trade['time'],trade['tid'])]={k:trade[k] for k in ('coin','time','tid','side','px','sz')}
                            else:
                                _handle(writer, trades, coin_symbols, message, now)
                        except ClickHouseError as error:
                            log.warning('Hyperliquid asset persistence unavailable: %s', type(error).__name__)
                    if monotonic - last_received >= 55:
                        raise WebSocketException('Hyperliquid stream is stale')
                    if monotonic - last_ping >= 20:
                        socket.send('{"method":"ping"}')
                        last_ping = monotonic
                    if monotonic - maintenance >= 5:
                        if equity:
                            cutoff=int(now)//60*60
                            equity_minutes={key:rows for key,rows in equity_minutes.items() if key[1]>=cutoff-300}
                            for (native,minute),rows in equity_minutes.items():
                                if minute<cutoff:
                                    write_cache(instrument_cache_key('US_EQUITY',native,'trades:'+str(minute)),
                                                {'trades':list(rows.values())},360)
                        else:
                            try:
                                writer.flush(now)
                            except ClickHouseError as error:
                                log.warning('Hyperliquid minute persistence unavailable: %s', type(error).__name__)
                            _flush_trade_buckets(trades, now)
                            write_cache('market:stream:mainnet:hyperliquid', {
                                'observed_at': int(now),
                                'subscribed_symbols': sorted(writer.trade_since.keys() & writer.book_since.keys()),
                            }, 90)
                        maintenance = monotonic
        except STREAM_ERRORS as error:
            now = time.time()
            if not equity:
                trades.disconnected(now)
                cutoff = int(now - 2) // 60 * 60
                writer.minutes = {key: state for key, state in writer.minutes.items() if key[1] < cutoff}
                write_cache('market:stream:mainnet:hyperliquid',
                            {'observed_at': int(now), 'subscribed_symbols': []}, 90)
            log.warning('Hyperliquid market stream reconnecting: %s', type(error).__name__)
            if stop.wait(retry):
                return
            retry = min(retry * 2, 30)


def _handle(writer, trades, coin_symbols, message, now):
    channel, data = message.get('channel'), message.get('data')
    if channel == 'subscriptionResponse':
        subscription = data['subscription']
        coin = subscription['coin']
        if coin in coin_symbols and subscription['type'] in {'trades', 'l2Book'}:
            symbol = coin_symbols[coin]
            writer.subscribed(symbol, subscription['type'], now)
            if subscription['type'] == 'trades':
                trades.subscribed(symbol, now)
    elif channel == 'trades':
        for trade in data:
            symbol = coin_symbols.get(trade['coin'])
            if symbol is not None:
                writer.trade(symbol, trade, now)
                side = {'B': 'buy', 'A': 'sell'}[trade['side']]
                identity = (trade.get('tid'), trade.get('hash'), trade['time'], trade['side'], trade['px'], trade['sz'])
                trades.trade(symbol, identity, side, trade['px'], trade['sz'], int(trade['time']), now)
    elif channel in {'l2Book', 'activeAssetCtx'} and isinstance(data, dict):
        symbol = coin_symbols.get(data.get('coin'))
        if symbol is not None:
            if channel == 'l2Book':
                writer.book(symbol, data, now)
            else:
                writer.asset(symbol, data, now)


def _flush_trade_buckets(trades, now):
    trades.publish_latest(now)
    try:
        trades.flush(now)
    except SQLAlchemyError as error:
        log.warning('%s trade bucket persistence unavailable: %s', trades.source, type(error).__name__)


def watch_binance(tickers, stop):
    trades = TradeFlowWriter('binance', tickers.values())
    streams = [ticker.lower() + '@aggTrade' for ticker in tickers]
    retry = 1
    while not stop.is_set():
        try:
            with closing(create_connection(BINANCE_WEBSOCKET, timeout=4, redirect_limit=0)) as socket:
                socket.send(json.dumps({'method': 'SUBSCRIBE', 'params': streams, 'id': 1}))
                maintenance = last_received = time.monotonic()
                while not stop.is_set():
                    try:
                        raw = socket.recv()
                    except WebSocketTimeoutException:
                        raw = None
                    now = time.time()
                    monotonic = time.monotonic()
                    if raw == '' or monotonic - last_received >= 55:
                        raise WebSocketException('Binance market stream is stale')
                    if raw is not None:
                        last_received = monotonic
                        message = json.loads(raw)
                        if message.get('id') == 1:
                            if 'result' not in message or message['result'] is not None:
                                raise ValueError('BINANCE_TRADE_SUBSCRIPTION_REJECTED')
                            retry = 1
                            for symbol in tickers.values():
                                trades.subscribed(symbol, now)
                        elif message.get('e') == 'aggTrade':
                            symbol = tickers.get(message['s'])
                            if symbol is not None:
                                trades.trade(symbol, message['a'], 'sell' if message['m'] else 'buy',
                                             message['p'], message['q'], int(message['T']), now)
                    if monotonic - maintenance >= 5:
                        _flush_trade_buckets(trades, now)
                        write_cache('market:stream:mainnet:binance', {
                            'observed_at': int(now), 'subscribed_symbols': sorted(trades.eligible),
                        }, 90)
                        maintenance = monotonic
        except STREAM_ERRORS as error:
            now = time.time()
            trades.disconnected(now)
            write_cache('market:stream:mainnet:binance',
                        {'observed_at': int(now), 'subscribed_symbols': []}, 90)
            log.warning('Binance trade stream reconnecting: %s', type(error).__name__)
            if stop.wait(retry):
                return
            retry = min(retry * 2, 30)
