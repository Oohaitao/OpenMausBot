"""Read only retained Binance minutes. Exclude replacements received after T."""
import hashlib
import json
import math
import os
import sys
from datetime import datetime

from dotenv import dotenv_values


def client():
    os.environ.update({k: v for k, v in dotenv_values("/etc/openmausbot/quant.env").items()
                       if k.startswith("CLICKHOUSE_") and v is not None})
    from database.clickhouse_connection import get_clickhouse_client
    return get_clickhouse_client()


def stamp(x):
    return int(datetime.fromisoformat(x.replace("Z", "+00:00")).timestamp())


def check(valid, why):
    if not valid:
        raise ValueError(why)


def minute_rows(db, kind, start, end, cutoff):
    fields = {"klines": "open, high, low, close, volume, quote_volume, is_closed",
              "flow": "taker_buy_volume, taker_sell_volume"}
    rows = db.query(f"""SELECT toUnixTimestamp64Milli(ts),toUnixTimestamp64Milli(ingested_at),
                             toString(version),{fields[kind]}
                         FROM market_{kind}_1m FINAL
                         WHERE source='binance' AND symbol='BTC' AND ts>=fromUnixTimestamp({{a:Int64}})
                           AND ts<fromUnixTimestamp({{b:Int64}})
                         ORDER BY ts""", parameters={"a": start, "b": end},
                    settings={"readonly": 1}).result_rows
    check(len(rows) * 60 == end-start, "missing minute")
    for i, (ts, ingested, version, *numbers) in enumerate(rows):
        check(ts == (start + 60*i)*1000 and ts+60000 <= ingested <= cutoff*1000,
              "duplicate, early or late minute")
        check(0 < int(version) <= cutoff * 10**9, "unverified version")
        check(all(math.isfinite(v) and v >= 0 for v in numbers), "invalid value")
        if kind == "klines":
            o, h, low, c, _, _, closed = numbers
            check(closed == 1 and 0 < low <= min(o, c) and max(o, c) <= h, "invalid candle")
    return rows


def aggregate(db, start, end, cutoff, width=900):
    check(width in (900, 180) and start % width == end % width == 0 and
          end <= cutoff and end-start in (width, 30*width), "invalid range")
    k = minute_rows(db, "klines", start, end, cutoff)
    f = minute_rows(db, "flow", start, end, cutoff)
    digest = hashlib.sha256(json.dumps([k, f], separators=(",", ":")).encode()).hexdigest()
    bars = []
    n = width//60
    for p in range(0, len(k), n):
        price, flow = k[p:p+n], f[p:p+n]
        v = math.fsum(x[7] for x in price)
        buy = math.fsum(x[3] for x in flow)
        sell = math.fsum(x[4] for x in flow)
        check(v > 0 and math.isclose(buy+sell, v, rel_tol=1e-9, abs_tol=1e-8), "unbound flow")
        bars.append(dict(t=price[0][0]//1000, close_at=price[-1][0]//1000+60, o=price[0][3],
                         h=max(x[4] for x in price), l=min(x[5] for x in price), c=price[-1][6],
                         v=v, q=math.fsum(x[8] for x in price), available_at=(max(x[1] for x in price)+999)//1000,
                         flow_available_at=(max(x[1] for x in flow)+999)//1000, taker_buy_volume=buy,
                         taker_sell_volume=sell, taker_buy_ratio=buy/v, source="binance", quote_unit="USDT",
                         session="CONTINUOUS"))
    return dict(digest=digest, minutes=len(k), bars=bars)


if __name__ == "__main__":
    print(json.dumps(aggregate(client(), *map(int, sys.argv[1:])), separators=(",", ":"), allow_nan=False))
