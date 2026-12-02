"""Join persisted news and market activity to a common closed UTC hour."""
import time

from sqlalchemy import text

from database.connection import read_engine
from services.canonical_market.repository import MarketDataRepository


HOUR = 3600


def load_market_context(symbol, source, hours):
    symbol = symbol.upper()
    end = int(time.time()) // HOUR * HOUR
    start = end - hours * HOUR
    buckets = {}
    repository = MarketDataRepository(source)
    flow = repository.client.query('''
        SELECT intDiv(toUnixTimestamp(ts), 3600) * 3600 AS hour,
            sum(taker_buy_notional) AS taker_buy_notional, sum(taker_sell_notional) AS taker_sell_notional,
            count() AS minutes
        FROM market_flow_1m FINAL
        WHERE source = {source:String} AND symbol = {symbol:String}
            AND ts >= fromUnixTimestamp({start:Int64}) AND ts < fromUnixTimestamp({end:Int64})
            AND isFinite(taker_buy_notional) AND isFinite(taker_sell_notional)
            AND taker_buy_notional >= 0 AND taker_sell_notional >= 0 AND modulo(toUnixTimestamp(ts), 60) = 0
        GROUP BY hour ORDER BY hour
    ''', parameters={'source': source, 'symbol': symbol, 'start': start, 'end': end})
    for row in flow.named_results():
        buckets[row['hour']] = {'hour': row['hour'], 'flow': dict(row), 'large_orders': None, 'news': []}
    with read_engine().connect() as connection:
        zones = connection.execute(text('''
            SELECT (timestamp / 3600000) * 3600 AS hour, sum(large_buy_notional) AS large_buy_notional,
                   sum(large_sell_notional) AS large_sell_notional, sum(large_buy_count) AS large_buy_count,
                   sum(large_sell_count) AS large_sell_count, count(*) AS sample_count
            FROM market_trades_aggregated WHERE exchange = :source AND symbol = :symbol
                AND timestamp >= :start AND timestamp < :end GROUP BY 1 ORDER BY 1
        '''), {'source': source, 'symbol': symbol, 'start': start * 1000, 'end': end * 1000}).mappings().all()
        for row in zones:
            bucket = buckets.setdefault(row['hour'], {'hour': row['hour'], 'flow': None, 'news': []})
            bucket['large_orders'] = {**dict(row), 'large_order_net': float(row['large_buy_notional'] - row['large_sell_notional']),
                'large_buy_notional': float(row['large_buy_notional']), 'large_sell_notional': float(row['large_sell_notional'])}
        news = connection.execute(text('''
            SELECT id, title, source_url, source_domain,
                FLOOR(EXTRACT(EPOCH FROM published_at) / 3600)::bigint * 3600 AS hour
            FROM news_articles
            WHERE published_at >= to_timestamp(:start) AT TIME ZONE 'UTC' AND published_at < to_timestamp(:end) AT TIME ZONE 'UTC'
              AND (POSITION(:symbol_key IN symbols) > 0 OR POSITION('"_MACRO"' IN symbols) > 0)
            ORDER BY published_at DESC, id DESC LIMIT 100
        '''), {'start': start, 'end': end, 'symbol_key': f'"{symbol}"'}).mappings().all()
        for row in news:
            bucket = buckets.setdefault(row['hour'], {'hour': row['hour'], 'flow': None, 'large_orders': None, 'news': []})
            bucket['news'].append(dict(row))
    return {'symbol': symbol, 'source': source, 'window_start': start, 'window_end': end, 'bucket_seconds': HOUR,
            'items': [buckets[hour] for hour in sorted(buckets, reverse=True)]}
