"""Import completed UTC days from Binance's official public USD-M archive.

Shared historical source for the existing backfill task and manual audit tool.
Never synthesize gaps or silently replace rows. Verify the publisher checksum and
complete minute grid before inserting any row from an archive.
"""
import csv
import hashlib
import io
import math
import re
import time
import zipfile
from dataclasses import asdict
from datetime import date, datetime, timezone
from decimal import Decimal
from pathlib import Path
import json

import requests

from .repository import MarketDataRepository
from .public_exchange import parse_binance_klines


ARCHIVE = "https://data.binance.vision/data/futures/um/daily/klines"
HEADER = ["open_time", "open", "high", "low", "close", "volume", "close_time",
          "quote_volume", "count", "taker_buy_volume", "taker_buy_quote_volume", "ignore"]


def day_start(day: date) -> int:
    return int(datetime(day.year, day.month, day.day, tzinfo=timezone.utc).timestamp())


def decode_day(symbol: str, day: date, payload: bytes, checksum: str):
    filename = f"{symbol}USDT-1m-{day.isoformat()}"
    parts = checksum.split()
    if len(parts) != 2 or parts[1].lstrip("*") != filename + ".zip" or not re.fullmatch(r"[0-9a-fA-F]{64}", parts[0]):
        raise ValueError("BINANCE_ARCHIVE_CHECKSUM_INVALID")
    if hashlib.sha256(payload).hexdigest() != parts[0].lower():
        raise ValueError("BINANCE_ARCHIVE_CHECKSUM_MISMATCH")
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        if archive.namelist() != [filename + ".csv"]:
            raise ValueError("BINANCE_ARCHIVE_MEMBER_INVALID")
        with archive.open(filename + ".csv") as raw:
            rows = list(csv.reader(io.TextIOWrapper(raw, encoding="utf-8", newline="")))
    if rows and rows[0] == HEADER:
        rows.pop(0)
    if len(rows) != 1440:
        raise ValueError("BINANCE_ARCHIVE_DAY_INCOMPLETE")
    start = day_start(day)
    for index, row in enumerate(rows):
        if len(row) != 12:
            raise ValueError("BINANCE_ARCHIVE_ROW_INVALID")
        expected = (start + index * 60) * 1000
        if int(row[0]) != expected or int(row[6]) != expected + 59999:
            raise ValueError("BINANCE_ARCHIVE_MINUTE_GRID_INVALID")
        row[0] = int(row[0])
        values = [Decimal(row[i]) for i in (1, 2, 3, 4, 5, 7, 9, 10)]
        o, h, l, c, vol, quote, buy, buy_quote = values
        if (not all(x.is_finite() for x in values) or min(o,h,l,c) <= 0
                or h < max(o,l,c) or l > min(o,h,c) or not 0 <= buy <= vol
                or not 0 <= buy_quote <= quote or int(row[8]) < 0):
            raise ValueError("BINANCE_ARCHIVE_VALUE_INVALID")
    return parse_binance_klines(rows, symbol), parts[0].lower()


def repair_day(symbol: str, day: date, *, repository=None, http=requests, apply=False, correct_conflicts=False, evidence_dir=None, start_ts=None, end_ts=None, missing_only=False):
    if not re.fullmatch(r"[A-Z0-9]{1,20}", symbol) or day >= datetime.now(timezone.utc).date():
        raise ValueError("BINANCE_ARCHIVE_COMPLETED_DAY_REQUIRED")
    repo = repository or MarketDataRepository(source="binance")
    start = day_start(day)
    end = start + 86400
    start = max(start, int(start_ts)) if start_ts is not None else start
    end = min(end, int(end_ts)) if end_ts is not None else end
    if start >= end or start % 60 or end % 60:
        raise ValueError("BINANCE_ARCHIVE_RANGE_INVALID")
    # Inventory is deliberately independent of the version of read_1m loaded by
    # the worker. A rejected receipt still occupies its minute in the archive.
    params = {"symbol": symbol, "start": start, "end": end}
    existing = {int(r["timestamp"]): r for r in repo.client.query("""
        SELECT toUnixTimestamp(ts) AS timestamp, open, high, low, close, volume,
               quote_volume, trade_count, version, source
        FROM market_klines_1m FINAL WHERE symbol={symbol:String} AND is_closed=1
          AND ts>=fromUnixTimestamp({start:Int64}) AND ts<fromUnixTimestamp({end:Int64})
    """, parameters=params).named_results()}
    flow_fields = ("taker_buy_volume","taker_sell_volume","taker_buy_notional","taker_sell_notional","cvd_delta")
    existing_flow = {int(row[0]):dict(zip((*flow_fields,"source"),row[1:])) for row in repo.client.query(
        "SELECT toUnixTimestamp(ts),"+",".join(flow_fields)+",source FROM market_flow_1m FINAL WHERE "
        "symbol={symbol:String} AND ts>=fromUnixTimestamp({start:Int64}) "
        "AND ts<fromUnixTimestamp({end:Int64})",
        parameters=params).result_rows}
    expected_minutes = (end-start)//60
    if missing_only and len(existing)==len(existing_flow)==expected_minutes:
        return dict(day=day.isoformat(), missing_klines=0, missing_flow=0,
                    written_klines=0, written_flow=0, remaining_klines=0)
    url = f"{ARCHIVE}/{symbol}USDT/1m/{symbol}USDT-1m-{day.isoformat()}.zip"
    proof = http.get(url + ".CHECKSUM", timeout=15, allow_redirects=False)
    proof.raise_for_status()
    data = http.get(url, timeout=30, allow_redirects=False)
    data.raise_for_status()
    if proof.status_code != 200 or data.status_code != 200:
        raise ValueError("BINANCE_ARCHIVE_HTTP_NOT_OK")
    candles, sha = decode_day(symbol, day, data.content, proof.text)
    candles = [c for c in candles if start <= c.timestamp < end]
    def differs(old, expected):
        return any(old[k] is None or not math.isclose(float(old[k]),float(v),rel_tol=1e-9,abs_tol=1e-8)
                   for k,v in expected.items())

    klines, flow, conflicts = [], [], []
    for c in candles:
        ts = c.timestamp
        row = existing.get(ts)
        expected = dict(open=c.open_price,high=c.high_price,low=c.low_price,close=c.close_price,
                        volume=c.volume,quote_volume=c.quote_volume,trade_count=c.trade_count)
        kconflict = row is not None and row.get("source","binance")=="binance" and differs(row, expected)
        if kconflict:
            conflicts.append({"table":"market_klines_1m","timestamp":ts,"old":row,"official":expected})
        if row is None or (kconflict and correct_conflicts):
            klines.append(asdict(c))
        buy,sell,bq,sq=map(float,(c.taker_buy_volume,c.taker_sell_volume,
                                 c.taker_buy_notional,c.taker_sell_notional))
        expected_flow=dict(taker_buy_volume=buy,taker_sell_volume=sell,taker_buy_notional=bq,
                           taker_sell_notional=sq,cvd_delta=buy-sell)
        prior = existing_flow.get(ts)
        fconflict = prior is not None and prior.get("source","binance")=="binance" and differs(prior,expected_flow)
        if fconflict:
            conflicts.append({"table":"market_flow_1m","timestamp":ts,"old":prior,"official":expected_flow})
        if prior is None or (fconflict and correct_conflicts):
            flow.append(dict(source="binance",symbol=symbol,ts=datetime.fromtimestamp(ts,timezone.utc),
                             **expected_flow,buy_trade_count=None,sell_trade_count=None,version=time.time_ns()))
    result={"day":day.isoformat(),"source_url":url,"sha256":sha,"archive_minutes":len(candles),
            "missing_klines":expected_minutes-len(existing),"missing_flow":expected_minutes-len(existing_flow),
            "conflict_klines":sum(c["table"]=="market_klines_1m" for c in conflicts),
            "conflict_flow":sum(c["table"]=="market_flow_1m" for c in conflicts),
            "written_klines":0,"written_flow":0}
    if apply:
        if conflicts and not correct_conflicts:
            raise ValueError("BINANCE_ARCHIVE_EXISTING_CONFLICT")
        if not klines and not flow:
            return {**result, "remaining_klines":0}
        if not evidence_dir:
            raise ValueError("BINANCE_ARCHIVE_EVIDENCE_REQUIRED")
        directory=Path(evidence_dir)
        directory.mkdir(mode=0o700,parents=True,exist_ok=True)
        # Preserve the checksum, original differing values and authoritative
        # replacements before writing. Each attempt has its own immutable file.
        name=f"{symbol}-{day.isoformat()}-{time.time_ns()}.json"
        with (directory/name).open("x",encoding="utf-8") as out:
            json.dump({**result,"conflicts":conflicts},out,default=str,ensure_ascii=False)
        result["evidence_file"]=name
        result["written_klines"]=repo.write_klines(symbol,klines,source="binance")
        result["written_flow"]=repo.write_records("market_flow_1m",flow)
        result["remaining_klines"]=sum((b-a)//60 for a,b in repo.missing_ranges(symbol,start,end))
        if result["remaining_klines"] or result["written_klines"]!=len(klines) or result["written_flow"]!=len(flow):
            raise ValueError("BINANCE_ARCHIVE_WRITE_NOT_VERIFIED")
    return result


METRICS_ARCHIVE = "https://data.binance.vision/data/futures/um/daily/metrics"


def decode_oi_day(symbol, day, payload, checksum):
    filename = f"{symbol}USDT-metrics-{day.isoformat()}"
    parts = checksum.split()
    if len(parts) != 2 or parts[1].lstrip("*") != filename+".zip" or hashlib.sha256(payload).hexdigest() != parts[0].lower():
        raise ValueError("BINANCE_ARCHIVE_CHECKSUM_MISMATCH")
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        if archive.namelist() != [filename+".csv"]:
            raise ValueError("BINANCE_ARCHIVE_MEMBER_INVALID")
        with archive.open(filename+".csv") as raw:
            rows = list(csv.DictReader(io.TextIOWrapper(raw,encoding="utf-8",newline="")))
    values = {}
    for row in rows:
        at = datetime.strptime(row["create_time"],"%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
        if row["symbol"] != symbol+"USDT" or at.date()!=day:
            raise ValueError("BINANCE_ARCHIVE_METRIC_SCOPE_MISMATCH")
        raw = Decimal(row["sum_open_interest"])
        if not raw.is_finite() or raw <= 0:
            raise ValueError("BINANCE_ARCHIVE_OI_INVALID")
        ts=int(at.timestamp())
        value=float(raw)
        if ts in values and values[ts]!=value:
            raise ValueError("BINANCE_ARCHIVE_OI_CONFLICT")
        values[ts]=value
    return values,parts[0].lower()


def repair_oi_day(symbol, day, *, repository=None, http=requests, apply=False, evidence_dir=None, start_ts=None, end_ts=None):
    """Only exact hourly archive observations missing from the existing
    <=60s boundary contract; never synthesize/upsample 1m OI or funding."""
    if not re.fullmatch(r"[A-Z0-9]{1,20}",symbol) or day>=datetime.now(timezone.utc).date():
        raise ValueError("BINANCE_ARCHIVE_COMPLETED_DAY_REQUIRED")
    repo=repository or MarketDataRepository(source="binance")
    start=day_start(day)
    bounds=[t for t in range(start,start+86400,3600)
            if (start_ts is None or t>=start_ts) and (end_ts is None or t<end_ts)]
    from .repository import utc_seconds
    existing=repo.oi_boundary_records(symbol,bounds)
    missing={t for t in bounds if not any(r.get("open_interest") is not None
             and t-60<=utc_seconds(r["ts"])<=t for r in existing)}
    if not missing:
        return dict(day=day.isoformat(), missing_boundaries=0, recoverable=0, remaining=0, written=0)
    url=f"{METRICS_ARCHIVE}/{symbol}USDT/{symbol}USDT-metrics-{day.isoformat()}.zip"
    proof=http.get(url+".CHECKSUM",timeout=15,allow_redirects=False)
    data=http.get(url,timeout=30,allow_redirects=False)
    proof.raise_for_status();data.raise_for_status()
    if proof.status_code!=200 or data.status_code!=200:
        raise ValueError("BINANCE_ARCHIVE_HTTP_NOT_OK")
    values,sha=decode_oi_day(symbol,day,data.content,proof.text)
    found=sorted(missing & values.keys())
    # Never replace a later observed sample in the same minute with an hourly archive point.
    prior={int(utc_seconds(r["ts"]))//60*60:r for r in repo.client.query(
        "SELECT ts,source,open_interest,funding_rate,mark_price,oracle_price FROM market_asset_metrics FINAL "
        "WHERE symbol={symbol:String} AND toUnixTimestamp64Milli(toDateTime64(toStartOfMinute(ts),3)) IN {times:Array(Int64)}",
        parameters={"symbol":symbol,"times":[t*1000 for t in found]}).named_results()} if found else {}
    found=[t for t in found if t not in prior or (
        utc_seconds(prior[t]["ts"])==t and prior[t].get("source","binance")=="binance")]
    rows=[dict(source="binance",symbol=symbol,ts=datetime.fromtimestamp(t,timezone.utc),
               open_interest=values[t],**{k:prior.get(t,{}).get(k) for k in ("funding_rate","mark_price","oracle_price")},
               version=time.time_ns()) for t in found]
    result=dict(day=day.isoformat(),source_url=url,sha256=sha,archive_observations=len(values),
                missing_boundaries=len(missing),recoverable=len(found),remaining=len(missing)-len(found),written=0)
    if apply and rows:
        if not evidence_dir:raise ValueError("BINANCE_ARCHIVE_EVIDENCE_REQUIRED")
        directory=Path(evidence_dir);directory.mkdir(mode=0o700,parents=True,exist_ok=True)
        with (directory/f"{symbol}-oi-{day.isoformat()}-{time.time_ns()}.json").open("x",encoding="utf-8") as out:
            json.dump({**result,"old":prior,"observations":rows},out,default=str,ensure_ascii=False)
        result["written"]=repo.write_records("market_asset_metrics",rows)
        readback=repo.oi_boundary_records(symbol,found)
        if result["written"]!=len(found) or any(not any(
                utc_seconds(r["ts"])==t and r.get("open_interest") is not None and
                math.isclose(float(r["open_interest"]),values[t],rel_tol=1e-9)
                for r in readback) for t in found):
            raise ValueError("BINANCE_ARCHIVE_OI_WRITE_NOT_VERIFIED")
    return result
