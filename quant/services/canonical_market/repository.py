"""One closed crypto timeline per asset. Source identifies the writer only."""
from contextlib import nullcontext
from datetime import datetime, timezone
import math
import time


# Validate the timestamp pair at the native millisecond precision. Rounding
# either side to seconds can turn a premature receipt into a closed candle.
MINUTE_RECEIPT = "modulo(toUnixTimestamp64Milli(ts),60000)=0 AND ts+INTERVAL 1 MINUTE<=ingested_at"
METRIC_CLOCK_TOLERANCE_MS = 60_000


def utc_seconds(value):
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.timestamp()
    value = float(value)
    return value / 1000 if value > 100_000_000_000 else value


def utc_millis(value):
    return round(utc_seconds(value) * 1000)


def metric_times_match(observed_ms, received_ms):
    """Derivative samples and receipts use independent clocks. Visibility is checked separately."""
    return abs(observed_ms - received_ms) <= METRIC_CLOCK_TOLERANCE_MS


def metric_clock_ok(row):
    return (row.get("ts") is not None and row.get("ingested_at") is not None
            and metric_times_match(utc_millis(row["ts"]), utc_millis(row["ingested_at"])))


def book_issue(minute_ms, observed_ms, received_ms, samples):
    if not samples:
        return "BOOK_NO_SAMPLES"
    if minute_ms % 60000 or not minute_ms <= observed_ms < minute_ms + 60000 or observed_ms > received_ms:
        return "BOOK_CLOCK_UNVERIFIED"
    return None


class MarketDataRepository:
    def __init__(self, source, *, write_guard=None):
        from .source import validate_source
        from database.clickhouse_connection import get_clickhouse_client

        self.source = validate_source(source)
        self.client = get_clickhouse_client()
        self.batch_size = 1000
        self.write_guard = write_guard

    def write_klines(self, symbol, klines, period="1m", source=None, environment="mainnet", now=None):
        source = source or self.source
        if source != self.source or environment != "mainnet" or period != "1m":
            raise ValueError("Canonical candle writes must match the repository source, environment and interval")
        cutoff = time.time() if now is None else utc_seconds(now)
        rows = {}
        version = time.time_ns()
        for candle in klines:
            if "timestamp" not in candle and "ts" not in candle:
                raise ValueError("Minute candle requires a timestamp")
            instant = utc_seconds(candle.get("timestamp", candle.get("ts", 0)))
            if instant % 60 or instant + 60 > cutoff or not candle.get("is_closed", candle.get("closed", True)):
                continue
            ts = int(instant)
            values = [float(candle.get(name, candle.get(name + "_price"))) for name in ("open", "high", "low", "close")]
            volume = float(candle.get("volume") or 0)
            quote_volume = float(candle.get("quote_volume", candle.get("amount")) or 0)
            trade_count = int(candle.get("trade_count") or 0)
            if not all(math.isfinite(x) for x in values + [volume, quote_volume]) or min(values) <= 0 or volume < 0 or quote_volume < 0 or not 0 <= trade_count <= 2**64 - 1 or trade_count != float(candle.get('trade_count') or 0):
                raise ValueError("Invalid OHLCV values")
            if values[1] < max(values[0], values[2], values[3]) or values[2] > min(values[0], values[1], values[3]):
                raise ValueError("Invalid OHLC price range")
            rows[ts] = [source, symbol, datetime.fromtimestamp(ts, timezone.utc), *values, volume,
                        quote_volume, trade_count, 1,
                        int(candle.get("version") or version)]
        columns = ["source", "symbol", "ts", "open", "high", "low", "close", "volume", "quote_volume", "trade_count", "is_closed", "version"]
        self._insert("market_klines_1m", list(rows.values()), columns)
        return len(rows)

    def _insert(self, table, rows, columns):
        if not rows:
            return
        if table in ("market_klines_1m", "market_flow_1m"):
            if "ingested_at" in columns:
                raise ValueError("Minute receipts must use the database clock")
            index = columns.index("ts")
            starts = [utc_seconds(row[index]) for row in rows]
            if any(not math.isfinite(t) or t % 60 for t in starts):
                raise ValueError("Expected aligned minute timestamps")
            self.await_metric_clock(datetime.fromtimestamp(max(starts) + 60, timezone.utc))
        with self.write_guard(self.source) if self.write_guard else nullcontext():
            self._insert_batches(table, rows, columns)

    def _insert_batches(self, table, rows, columns):
        for offset in range(0, len(rows), self.batch_size):
            batch = rows[offset:offset + self.batch_size]
            import os
            if os.getenv('CLICKHOUSE_BUFFERED_INSERT', 'false').lower() == 'true' and callable(getattr(type(self.client), 'raw_insert', None)):
                # Some HTTP proxies reject chunked uploads. A bounded byte body
                # also makes a transport retry replayable instead of consuming a generator.
                import json
                def encode(value):
                    if isinstance(value, datetime):
                        return value.astimezone(timezone.utc).strftime('%Y-%m-%d %H:%M:%S.%f')
                    raise TypeError(f'Unsupported ClickHouse value: {type(value).__name__}')
                body = '\n'.join(json.dumps(dict(zip(columns, row)), default=encode, allow_nan=False) for row in batch).encode()
                self.client.raw_insert(table, column_names=columns, insert_block=body, fmt='JSONEachRow')
            else:
                self.client.insert(table, batch, column_names=columns)


    def read_1m(self, symbol, start_ts, end_ts):
        result = self.client.query("""SELECT toUnixTimestamp(ts) AS timestamp, open, high, low, close,
            volume, quote_volume, trade_count, version, source FROM market_klines_1m FINAL
            WHERE symbol = {symbol:String} AND is_closed = 1 AND """ + MINUTE_RECEIPT + """
            AND ts >= fromUnixTimestamp({start:Int64}) AND ts < fromUnixTimestamp({end:Int64}) ORDER BY ts""",
            parameters={"symbol": symbol, "start": int(start_ts), "end": int(end_ts)})
        return list(result.named_results())

    def list_symbols(self):
        return [row['symbol'] for row in self.client.query("SELECT DISTINCT symbol FROM market_klines_1m FINAL ORDER BY symbol").named_results()]

    def latest_closed_end(self, symbol, asof):
        """Use the last persisted closed candle, never an uncollected wall-clock bar."""
        rows = self.client.query("""SELECT toUnixTimestamp(ts), """ + MINUTE_RECEIPT + """ AS verified
            FROM market_klines_1m FINAL
            WHERE symbol={symbol:String} AND is_closed=1
            AND ts+INTERVAL 1 MINUTE<=fromUnixTimestamp({asof:Int64}) ORDER BY ts DESC LIMIT 1""",
            parameters={'symbol': symbol, 'asof': int(asof)}).result_rows
        return int(rows[0][0]) + 60 if rows and rows[0][1] else None

    def present_minutes(self, symbol, start_ts, end_ts, *, flow=False):
        table = "market_flow_1m" if flow else "market_klines_1m"
        closed = "" if flow else "AND is_closed=1"
        rows = self.client.query(f"""SELECT toUnixTimestamp(ts) FROM {table} FINAL
            WHERE symbol={{symbol:String}} {closed}
              AND ts>=fromUnixTimestamp({{start:Int64}}) AND ts<fromUnixTimestamp({{end:Int64}})""",
            parameters={"symbol":symbol,"start":start_ts,"end":end_ts}).result_rows
        return {int(row[0]) for row in rows}

    def missing_ranges(self, symbol, start_ts, end_ts, *, include_flow=False):
        start_ts = (int(start_ts) + 59) // 60 * 60
        end_ts = min(int(end_ts), int(time.time()) // 60 * 60)
        present = self.present_minutes(symbol, start_ts, end_ts)
        if include_flow:
            present &= self.present_minutes(symbol, start_ts, end_ts, flow=True)
        ranges, beginning = [], None
        for ts in range(start_ts, end_ts, 60):
            if ts not in present and beginning is None:
                beginning = ts
            if ts in present and beginning is not None:
                ranges.append((beginning, ts))
                beginning = None
        if beginning is not None:
            ranges.append((beginning, end_ts))
        return ranges

    def await_metric_clock(self, observed, *, derivative=False):
        """Check the database clock, without inventing a receipt timestamp.

        The server assigns ingested_at. A successful probe only permits the
        write; readers must still check the actual stored pair. The driver's
        transport timeout applies to a stalled network request.
        """
        if not isinstance(observed, datetime) or observed.utcoffset() is None:
            raise ValueError("Expected an aware observation time")
        elapsed = observed - datetime(1970, 1, 1, tzinfo=timezone.utc)
        target = (elapsed.days * 86400 + elapsed.seconds) * 1000 + (elapsed.microseconds + 999) // 1000
        deadline = time.monotonic() + 0.250
        for attempt in range(1, 4):
            if time.monotonic() >= deadline:
                break
            rows = self.client.query("SELECT toUnixTimestamp64Milli(now64(3))",
                                     settings={"use_query_cache": 0, "max_execution_time": 0.250}).result_rows
            if (not isinstance(rows, (tuple, list)) or len(rows) != 1
                    or not isinstance(rows[0], (tuple, list)) or len(rows[0]) != 1
                    or type(rows[0][0]) is not int or rows[0][0] <= 0):
                raise ValueError("Invalid market receipt clock")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            if derivative:
                # DateTime64(3) stores the sample at millisecond precision.
                sample_ms = (elapsed.days * 86400 + elapsed.seconds) * 1000 + elapsed.microseconds // 1000
                if metric_times_match(sample_ms, rows[0][0]):
                    return attempt
                break
            # Candles and flow must still be closed on the database clock.
            lag = target - rows[0][0]
            if lag <= 0:
                return attempt
            if attempt == 3 or lag / 1000 >= remaining:
                break
            time.sleep(lag / 1000)
        raise TimeoutError("Market receipt clock not confirmed")

    def write_records(self, table, records):
        """Allowlisted structured market/context writes, not arbitrary SQL."""
        allowed = {"market_flow_1m", "market_asset_metrics", "market_orderbook_1m"}
        if table not in allowed:
            raise ValueError("Unsupported canonical table")
        records = list(records)
        if not records:
            return 0
        columns = list(records[0])
        rows = []
        for record in records:
            if set(record) != set(columns):
                raise ValueError("Batch records must have identical fields")
            if record.get("source") != self.source:
                raise ValueError("Unsupported canonical market source")
            rows.append([record[c] for c in columns])
        self._insert(table, rows, columns)
        return len(rows)

    def recent_records(self, table, symbol, start_ts=None, end_ts=None, limit=100):
        if table not in {"market_flow_1m", "market_asset_metrics", "market_orderbook_1m", "market_news"}:
            raise ValueError("Unsupported metrics table")
        if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 1000000:
            raise ValueError('Record limit must be between 1 and 1000000')
        end_ts = time.time() if end_ts is None else utc_seconds(end_ts)
        start_ts = end_ts - 86400 if start_ts is None else utc_seconds(start_ts)
        if table == "market_news":
            condition = "(has(symbols, {symbol:String}) OR has(symbols, '_MACRO') OR empty(symbols))"
            timestamp = "published_at"
        else:
            condition = "symbol={symbol:String}"
            if table == "market_flow_1m":
                condition += " AND " + MINUTE_RECEIPT
            timestamp = "ts"
        return list(self.client.query(f"SELECT * FROM {table} FINAL WHERE {condition} AND {timestamp}>=fromUnixTimestamp({{start:Int64}}) AND {timestamp}<fromUnixTimestamp({{end:Int64}}) ORDER BY {timestamp} DESC LIMIT {{limit:UInt32}}", parameters={"symbol": symbol, "start": int(start_ts), "end": int(end_ts), "limit": limit}).named_results())

    def orderbook_depth_records(self, symbol, start_ts, end_ts, *, limit=60, closing_width=60):
        """Keep canonical FINAL semantics. Both predicates reference only the sorting key."""
        if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 1000000:
            raise ValueError('Record limit must be between 1 and 1000000')
        if type(closing_width) is not int or not 60 <= closing_width <= 86400 or closing_width % 60:
            raise ValueError("Invalid closing width")
        start = int(utc_seconds(start_ts))
        end = int(utc_seconds(end_ts))
        closing = ("AND modulo(toUnixTimestamp(ts)+60,{width:UInt32})=0" if closing_width > 60 else "")
        sql = """SELECT source, ts, last_observed_at, ingested_at, sample_count,
                        bid_depth_avg, ask_depth_avg, version
                 FROM market_orderbook_1m FINAL
                 PREWHERE symbol={symbol:String}
                    AND ts>=fromUnixTimestamp({start:Int64}) AND ts<fromUnixTimestamp({end:Int64})
                 """ + closing + " ORDER BY ts DESC LIMIT {limit:UInt32}"
        return list(self.client.query(sql, parameters={
            "symbol": symbol, "start": start, "end": end, "limit": limit, "width":closing_width,
        }).named_results())

    def klines_history_revision(self, symbol, end_ts):
        """Return a compact version digest of all closed 1m candles strictly before end_ts."""
        rows = self.client.query("""SELECT count() AS bar_count,
            minOrNull(toUnixTimestamp(ts)) AS first_ts,
            maxOrNull(toUnixTimestamp(ts)) AS last_ts,
            maxOrNull(version) AS max_version,
            groupBitXor(version) AS xor_version
            FROM market_klines_1m FINAL
            WHERE symbol={symbol:String} AND is_closed=1
              AND ts<fromUnixTimestamp({end:Int64})""",
            parameters={"symbol": symbol, "end": int(end_ts)}).named_results()
        items = list(rows)
        if not items:
            return None
        row = items[0]
        return {
            'bar_count': int(row['bar_count'] or 0),
            'first_ts': int(row['first_ts']) if row['first_ts'] is not None else None,
            'last_ts': int(row['last_ts']) if row['last_ts'] is not None else None,
            'max_version': int(row['max_version']) if row['max_version'] is not None else None,
            'xor_version': int(row['xor_version']) if row['xor_version'] is not None else None,
        }

    def microstructure_window_revision(self, symbol, start_ts, end_ts):
        """Return compact version digests for flow, OI/funding boundary, and last-minute orderbook."""
        # A latest-bar observation reads one full flow window, at most 60 seconds
        # before either OI boundary, and only the last book minute. One round-trip.
        sql = """
            SELECT 'flow', count(), maxOrNull(version), groupBitXor(version) FROM market_flow_1m FINAL
            WHERE symbol={symbol:String} AND ts>=fromUnixTimestamp({start:Int64}) AND ts<fromUnixTimestamp({end:Int64})
            UNION ALL
            SELECT 'asset', count(), maxOrNull(version), groupBitXor(version) FROM market_asset_metrics FINAL
            WHERE symbol={symbol:String} AND (
                ts BETWEEN fromUnixTimestamp({start:Int64}-60) AND fromUnixTimestamp({start:Int64})
                OR ts BETWEEN fromUnixTimestamp({end:Int64}-60) AND fromUnixTimestamp({end:Int64}))
            UNION ALL
            SELECT 'orderbook', count(), maxOrNull(version), groupBitXor(version) FROM market_orderbook_1m FINAL
            WHERE symbol={symbol:String} AND ts>=fromUnixTimestamp({end:Int64}-60) AND ts<fromUnixTimestamp({end:Int64})
        """
        rows = self.client.query(sql, parameters={"symbol": symbol, "start": int(start_ts), "end": int(end_ts)})
        return {key: {"count": count, "max_version": maximum, "xor_version": combined}
                for key, count, maximum, combined in rows.result_rows}

    def latest_closed_minute_ready(self, symbols, bar_end):
        """Return the set of symbols with both closed 1m candle and 1m flow at bar_end - 60."""
        items = [s for s in dict.fromkeys(symbols) if isinstance(s, str) and s]
        if not items:
            return set()
        minute_ts = int(bar_end) - 60
        kline_rows = self.client.query(
            """SELECT DISTINCT symbol FROM market_klines_1m FINAL
               WHERE symbol IN {symbols:Array(String)} AND is_closed=1
                 AND ts=fromUnixTimestamp({ts:Int64}) AND """ + MINUTE_RECEIPT,
            parameters={"symbols": items, "ts": minute_ts},
        ).result_rows
        kline_ready = {row[0] for row in kline_rows}
        if not kline_ready:
            return set()
        flow_rows = self.client.query(
            """SELECT DISTINCT symbol FROM market_flow_1m FINAL
               WHERE symbol IN {symbols:Array(String)}
                 AND ts=fromUnixTimestamp({ts:Int64}) AND """ + MINUTE_RECEIPT,
            parameters={"symbols": sorted(kline_ready), "ts": minute_ts},
        ).result_rows
        return {row[0] for row in flow_rows}

    def aggregate_flow_range(self, symbol, interval, start_ts, end_ts):
        """Aggregate base quantities, never averages of minute ratios or cumulative CVD."""
        from .timeframe_aggregation_service import interval_minutes
        seconds = interval_minutes(interval)*60
        return list(self.client.query("""SELECT intDiv(toUnixTimestamp(ts),{width:UInt64})*{width:UInt64} AS timestamp,
            groupUniqArray(source) AS sources, sum(taker_buy_volume) AS buy_volume, sum(taker_sell_volume) AS sell_volume,
            max(toUnixTimestamp64Milli(ingested_at)) AS latest_ingested_ms,
            count() AS actual_count,
            countIf(isFinite(taker_buy_volume) AND isFinite(taker_sell_volume)
                AND taker_buy_volume>=0 AND taker_sell_volume>=0 AND modulo(toUnixTimestamp64Milli(ts),60000)=0
                AND ts+INTERVAL 1 MINUTE<=ingested_at) AS valid_count
            FROM market_flow_1m FINAL WHERE symbol={symbol:String}
            AND ts>=fromUnixTimestamp({start:Int64}) AND ts<fromUnixTimestamp({end:Int64})
            AND toUnixTimestamp(ts)+60<={end:Int64} GROUP BY timestamp ORDER BY timestamp""",
            parameters={'symbol':symbol,'width':seconds,'start':int(start_ts),'end':int(end_ts)}).named_results())

    def oi_boundary_records(self, symbol, boundaries, max_age_seconds=60):
        """Read only observations at/before requested boundaries; bounded to 60 seconds."""
        if not boundaries: return []
        age = min(60, max(0, int(max_age_seconds)))
        times = sorted({int(b) for b in boundaries})
        params = {'symbol': symbol, 'age': age,
                  'start': times[0] - age, 'end': times[-1]}
        step = times[1] - times[0] if len(times) > 1 else 0
        # Full histories exceed ClickHouse's HTTP field limit. On a regular grid,
        # distance to the next close is the remainder measured back from the last close.
        if step and all(t == times[0] + i * step for i, t in enumerate(times)):
            params['step'] = step
            boundary = "modulo({end:Int64}*1000-toUnixTimestamp64Milli(ts), {step:Int64}*1000)<={age:Int64}*1000"
        else:
            params['boundaries'] = times
            boundary = """arrayExists(b -> toUnixTimestamp64Milli(ts)<=b*1000
                AND toUnixTimestamp64Milli(ts)>=(b-{age:Int64})*1000, {boundaries:Array(Int64)})"""
        sql = """SELECT ts, source, open_interest, funding_rate, ingested_at FROM market_asset_metrics FINAL
            WHERE symbol={symbol:String}
              AND ts>=fromUnixTimestamp({start:Int64}) AND ts<=fromUnixTimestamp({end:Int64})
              AND """ + boundary + " ORDER BY ts"
        return list(self.client.query(sql, parameters=params).named_results())

    def aggregate_range(self, symbol, interval, start_ts=0, end_ts=None, include_forming=False):
        """Aggregate in ClickHouse; incomplete buckets are exposed only for quality/UI."""
        from .timeframe_aggregation_service import interval_minutes
        minutes = interval_minutes(interval)
        end_ts = min(time.time(), utc_seconds(end_ts) if end_ts is not None else time.time())
        seconds = minutes * 60
        sql = """SELECT intDiv(toUnixTimestamp(ts), {seconds:UInt64}) * {seconds:UInt64} AS timestamp,
            argMax(source, ts) AS last_source, groupUniqArray(source) AS sources,
            argMin(open, ts) AS open, max(high) AS high, min(low) AS low, argMax(close, ts) AS close,
            sum(volume) AS volume, sum(quote_volume) AS quote_volume, sum(trade_count) AS trade_count,
            count() AS actual_1m_count, {minutes:UInt64} AS expected_1m_count,
            count() AS actual_bar_count, {minutes:UInt64} AS expected_bar_count,
            count()={minutes:UInt64} AS complete, timestamp+{seconds:UInt64}<={end:Int64} AS closed
            FROM market_klines_1m FINAL WHERE symbol={symbol:String} AND is_closed=1
            AND ts>=fromUnixTimestamp({start:Int64}) AND ts<fromUnixTimestamp({end:Int64})
            AND """ + MINUTE_RECEIPT + """ AND toUnixTimestamp(ts)+60<={end:Int64}
            GROUP BY timestamp"""
        if not include_forming:
            sql += " HAVING actual_1m_count={minutes:UInt64} AND timestamp+{seconds:UInt64}<={end:Int64}"
        sql += " ORDER BY timestamp"
        rows = self.client.query(sql, parameters={"symbol": symbol, "start": int(start_ts), "end": int(end_ts), "seconds": seconds, "minutes": minutes}).named_results()
        # ClickHouse comparisons arrive as UInt8; strict closed-evidence checks require booleans.
        return [{**row, **{key: bool(row[key]) for key in ('closed', 'complete') if key in row},
                 'source': row.get('last_source'), 'interval': interval} for row in rows]
