"""Read closed minutes only. The feed cannot prefetch the next decision's data."""
import ast
import math
import operator
import statistics
from collections import Counter
from decimal import Decimal as D

from sqlalchemy import text
from guard import stamp
from engine import require

START = stamp("2026-12-21T00:00:00Z")
WARM = START - 7 * 86400
TRIAL, END = START + 72 * 3600, START + 11 * 86400
INTERVALS = {"1m": 60, "5m": 300, "15m": 900, "1h": 3600, "4h": 14400, "1d": 86400}
SOURCES = {
    "klines": ("market_klines_1m", "open high low close volume quote_volume trade_count", "open high low close volume quote trades"),
    "flow": ("market_flow_1m", "taker_buy_volume taker_sell_volume taker_buy_notional taker_sell_notional cvd_delta",
             "buy sell buy_quote sell_quote delta"),
    "book": ("market_orderbook_1m", "best_bid_avg best_ask_avg spread_avg spread_max bid_depth_avg ask_depth_avg imbalance_avg",
             "bid ask spread spread_max bid_depth ask_depth imbalance"),
    "metrics": ("market_asset_metrics", "open_interest funding_rate mark_price oracle_price", "oi funding_rate mark oracle"),
}
KEYS = {k: v[2].split() for k, v in SOURCES.items()}


def read_minutes(start, until):
    from database.clickhouse_connection import get_clickhouse_client
    require(WARM <= start < until <= END and start % 60 == until % 60 == 0, "OUTSIDE_GRID")
    minutes = {t: {"t": t} for t in range(start, until, 60)}
    client = get_clickhouse_client()
    for name, (table, columns, _) in SOURCES.items():
        sql = f"""SELECT toUnixTimestamp(toStartOfMinute(ts)), {', '.join(columns.split())}
                  FROM {table} WHERE source='binance' AND symbol='BTC'
                  AND ts >= toDateTime({start}, 'UTC') AND ts < toDateTime({until}, 'UTC')
                  {'AND is_closed=1' if name == 'klines' else ''} ORDER BY ts, version"""
        for ts, *values in client.query(sql, settings={"readonly": 1, "max_threads": 2}).result_rows:
            require(ts in minutes, "FUTURE_OR_OFF_GRID")
            for key, v in zip(KEYS[name], values, strict=True):
                n = None if v is None else D(str(v))
                minutes[ts][key] = n if n is not None and n.is_finite() else None
    for row in minutes.values():
        row["missing"] = [k for k, fields in KEYS.items() if any(row.get(f) is None for f in fields)]
        if "klines" not in row["missing"]:
            require(0 < row["low"] <= min(row["open"], row["close"]) <= max(row["open"], row["close"])
                    <= row["high"], "INVALID_OHLC")
        if "flow" not in row["missing"]:
            row["net_quote"] = row["buy_quote"] - row["sell_quote"]
    return minutes


def news_and_signals(now, minutes, limit):
    from database.connection import read_engine
    require(START <= now < END and now % 60 == 0, "OUTSIDE_GRID")
    args = dict(start=max(START, now - minutes * 60), end=now, n=limit)
    with read_engine().connect() as conn:
        conn.exec_driver_sql("SET TRANSACTION READ ONLY")
        news = conn.execute(text("""
          SELECT extract(epoch from created_at) AS ts, source_domain, title, sentiment,
                 relevance_score, left(coalesce(ai_summary,summary,''),240) AS summary
          FROM news_articles WHERE created_at >= to_timestamp(:start) AND created_at <= to_timestamp(:end)
          ORDER BY created_at DESC,id DESC LIMIT :n"""), args)
        signals = conn.execute(text("""
          SELECT extract(epoch from triggered_at) AS ts, signal_id, cast(trigger_value as jsonb)->>'metric' AS metric,
                 cast(trigger_value as jsonb)->>'time_window' AS window, cast(trigger_value as jsonb)->>'value' AS value,
                 cast(market_regime as jsonb)->>'regime' AS regime
          FROM signal_trigger_logs WHERE symbol='BTC' AND triggered_at >= to_timestamp(:start)
          AND triggered_at <= to_timestamp(:end) ORDER BY triggered_at DESC,id DESC LIMIT :n"""), args)
        rows = {k: [dict(r) for r in stream.mappings()] for k, stream in (("news", news), ("signals", signals))}
        require(all(args["start"] <= r["ts"] <= now for stream in rows.values() for r in stream), "NEWS_CUTOFF")
        return rows


def aggregate(rows):
    missing = Counter(k for row in rows for k in row["missing"])
    out = dict(t=rows[0]["t"], close_at=rows[-1]["t"] + 60, missing=dict(missing))
    if not missing["klines"]:
        out.update(open=rows[0]["open"], close=rows[-1]["close"],
                   high=max(r["high"] for r in rows), low=min(r["low"] for r in rows))
    for key in ("volume", "quote", "trades", *KEYS["flow"], "net_quote"):
        out[key] = sum(r[key] for r in rows) if all(r.get(key) is not None for r in rows) else None
    for key in KEYS["book"]:
        values = [r[key] for r in rows if r.get(key) is not None]
        out[key] = (max(values) if key == "spread_max" else sum(values) / len(values)) if values else None
    out.update({key: rows[-1].get(key) for key in KEYS["metrics"]})
    first, last = rows[0].get("oi"), out["oi"]
    out["oi_change"] = last - first if first is not None and last is not None else None
    return out


# Interpret a bounded subset of Python expressions. No eval, attribute access,
# imports, mutation, strings, user-defined calls, filesystem or process handles.
OPS = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv,
       ast.Gt: operator.gt, ast.Lt: operator.lt, ast.GtE: operator.ge, ast.LtE: operator.le}
FUNCS = dict(mean=statistics.mean, stdev=statistics.pstdev, corr=statistics.correlation,
             median=statistics.median, sqrt=math.sqrt, abs=abs, min=min, max=max, sum=sum, len=len)


def calculate(code, rows, constants):
    require(isinstance(code, str) and len(code) <= 1200 and rows, "BAD_EXPRESSION")
    tree = ast.parse(code, mode="eval")
    require(len(list(ast.walk(tree))) <= 600, "EXPRESSION_SIZE")
    names = {k: [float(r[k]) if r.get(k) is not None else None for r in rows]
             for k in rows[0] if k != "missing"}
    names.update({k: float(v) for k, v in constants.items()})

    def visit(n):
        if isinstance(n, ast.Name):
            return names[n.id]
        if isinstance(n, ast.Constant) and type(n.value) in (int, float):
            return float(n.value)
        if isinstance(n, ast.UnaryOp) and isinstance(n.op, ast.USub):
            return -float(visit(n.operand))
        if isinstance(n, ast.Subscript):
            seq = visit(n.value)
            require(isinstance(seq, list), "EXPECTED_SERIES")
            if isinstance(n.slice, ast.Slice):
                return seq[slice(*(int(visit(v)) if v else None for v in (n.slice.lower, n.slice.upper, n.slice.step)))]
            index = visit(n.slice)
            if isinstance(index, list):
                require(len(index)==len(seq) and all(v in (0, 1) for v in index), "INVALID_MASK")
                return [x for x, keep in zip(seq, index, strict=True) if keep]
            require(int(index)==index, "INTEGER_INDEX")
            return seq[int(index)]
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and not n.keywords:
            args = [visit(a) for a in n.args]
            if n.func.id=="abs" and len(args)==1 and isinstance(args[0], list):
                return [abs(v) for v in args[0]]
            return FUNCS[n.func.id](*args)
        if isinstance(n, ast.Tuple):
            return tuple(visit(x) for x in n.elts)
        if isinstance(n, (ast.BinOp, ast.Compare)):
            if isinstance(n, ast.Compare):
                require(len(n.ops) == 1, "ONE_COMPARISON")
                op, right = n.ops[0], n.comparators[0]
            else:
                op, right = n.op, n.right
            left, right = visit(n.left), visit(right)
            fn = OPS[type(op)]
            if isinstance(left, list) or isinstance(right, list):
                length = len(left) if isinstance(left, list) else len(right)
                return [fn(float(a), float(b)) for a, b in zip(left if isinstance(left, list) else [left]*length,
                                                               right if isinstance(right, list) else [right]*length, strict=True)]
            return fn(float(left), float(right))
        raise ValueError("DENIED_PYTHON")

    result = visit(tree.body)
    size = 0
    for v in result if isinstance(result, tuple) else (result,):
        cells = v if isinstance(v, list) else [v]
        size += len(cells)
        require(size <= 240 and all(x is None or type(x) in (bool, int, float) and math.isfinite(x) for x in cells),
                "NUMERIC_OUTPUT_ONLY")
    return result


class Feed:
    def __init__(self):
        self.now = START
        self.rows = read_minutes(WARM, START)
        self.missing = Counter()

    def advance(self):
        t = self.now
        row = read_minutes(t, t+60)[t]
        self.rows[t] = row
        self.missing.update(row["missing"])
        require("klines" not in row["missing"], "MATCHING_BAR_MISSING")
        self.now += 60
        return row

    def bars(self, interval, limit):
        width = INTERVALS[interval]
        end = self.now // width * width
        start = max(WARM if width >= 3600 else START, end - width * limit)
        result = [aggregate([self.rows[t] for t in range(a, a + width, 60)]) for a in range(start, end, width)]
        for row in result:
            if width == 60:
                prior = self.rows.get(row["t"]-60, {}).get("oi") if row["t"] > START else None
                row["oi_change"] = row["oi"]-prior if prior is not None and row["oi"] is not None else None
        return result

    def tool(self, name, args, equity):
        limit = args["limit"]
        require(type(limit) is int and 1 <= limit <= (10080 if name == "run_python" else 120), "LIMIT")
        if name == "news_and_signals":
            require(type(args["minutes"]) is int and args["minutes"] > 0, "WINDOW")
            return news_and_signals(self.now, args["minutes"], limit)
        if name == "orderbook_and_derivatives":
            keys = ["t", *KEYS["book"], *KEYS["metrics"], "missing"]
            rows = [{k: self.rows[t].get(k) for k in keys} for t in range(max(START, self.now-limit*60), self.now, 60)]
            return dict(rows=rows, missing={k: sum(k in r["missing"] for r in rows) for k in ("book", "metrics")})
        bars = self.bars(args["interval"], limit)
        if name == "market_bars":
            return bars
        require(name == "run_python", "UNKNOWN_TOOL")
        return dict(result=calculate(args["code"], bars, {"equity": equity}), samples=len(bars),
                    start=bars[0]["t"], end=bars[-1]["close_at"])
