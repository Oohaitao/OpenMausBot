"""Coverage at a fixed UTC horizon. No return, price, direction, outcome or signal value is read."""
from datetime import datetime, timezone
from pathlib import Path
import json
import os
import sqlite3

from dotenv import dotenv_values
from sqlalchemy import create_engine, text

env = dotenv_values("/etc/openmausbot/quant.env")
os.environ.update({k: v for k, v in env.items() if k.startswith('CLICKHOUSE_') and v is not None})
from database.clickhouse_connection import get_clickhouse_client

HORIZON = 1798725600  # 2026-12-31T14:00:00Z
RAW = ['market_klines_1m', 'market_flow_1m', 'market_orderbook_1m', 'market_asset_metrics']
SUFFIX = ['', '_before_30d_20261221', '_before_source_upgrade']
DURATIONS = {'1m':60,'3m':180,'5m':300,'15m':900,'1h':3600,'4h':14400,'1d':86400}


def iso(t):
    return datetime.fromtimestamp(t, timezone.utc).isoformat(timespec='seconds').replace('+00:00', 'Z')


def query(db, sql):
    return db.query(sql, settings={'readonly': 1, 'max_threads': 3}).result_rows


def source(table, suffix):
    # Apply the separate visibility and clock constraints, including the current retained version.
    ms = "toInt64(toUnixTimestamp64Milli(ts))"
    ing = "toInt64(toUnixTimestamp64Milli(ingested_at))"
    seen = f"greatest({ing}, toInt64(intDiv(version+999999,1000000)))"
    if table == RAW[2]:
        observed = 'toUnixTimestamp64Milli(last_observed_at)'
        ok = f"sample_count>0 AND {ms}<={observed} AND {observed}<{ms}+60000 AND {observed}<={ing}"
    elif table == RAW[3]:
        ok = f'abs({ing}-{ms})<=60000'
        seen = f'greatest({seen},{ms})'
    else:
        ok = f"{ms}%60000=0 AND {ing}>={ms}+60000"
        if table == RAW[0]:
            ok += ' AND is_closed=1'
    return f"""SELECT source,symbol,intDiv({ms},60000)*60 AS t, {seen} AS available,
             ({ok}) AND version>0 AS ok
             FROM {table}{suffix} FINAL
             WHERE ts < fromUnixTimestamp({HORIZON}) AND ingested_at < fromUnixTimestamp({HORIZON})
             AND version < {HORIZON}000000000"""


def minutes(db):
    inventory = []
    for table in RAW:
        union = ' UNION ALL '.join(source(table, s) for s in SUFFIX)
        # For coverage count each bucket once. Never splice or reconstruct a hidden price series.
        sql = f"""SELECT source,symbol,min(t),max(t),sum(n),count(),countIf(first>0),
           countIf(first>0 AND first<=(t+120)*1000),countIf(first>0 AND first<=(t+600)*1000),
           minIf(first,first>0),max(first),quantileExactIf(0.95)(intDiv(first,1000)-t,first>0)
           FROM (SELECT source,symbol,t,count() AS n,minIf(available,ok) AS first
           FROM ({union}) GROUP BY source,symbol,t)
           GROUP BY source,symbol ORDER BY source,symbol"""
        for venue, symbol, a, b, rows, buckets, valid, quick, ten, start, last, p95 in query(db, sql):
            inventory.append(dict(series=table, venue=venue, symbol=symbol, first=iso(a), last=iso(b),
                                  rows=rows, minutes=buckets, absent=(b-a)//60+1-buckets, verified=valid,
                                  within120sOfMinuteStart=quick, within600sOfMinuteStart=ten,
                                  earliestVisible=iso(start/1000) if valid else None,
                                  latestVisible=iso(last/1000) if valid else None,
                                  p95SecondsFromMinuteStart=p95 if valid else None))
    return inventory


def other_markets(db):
    rows = []
    for t in [*RAW,'market_funding_history','market_basis_1m']:
        for venue, series, a, b, n, uniq, btc in query(db,f"""SELECT splitByChar('/',instrument_id)[2],
            uniqExact(instrument_id),min(toUnixTimestamp(ts)),max(toUnixTimestamp(ts)),count(),
            uniqExact(instrument_id,toStartOfMinute(ts)),countIf(instrument_id LIKE '%BTC%')
            FROM equity_market.{t} FINAL WHERE ts<fromUnixTimestamp({HORIZON})
            AND received_at<fromUnixTimestamp({HORIZON}) GROUP BY 1 ORDER BY 1"""):
            rows.append(dict(series=t,venue=venue,products=series,first=iso(a),last=iso(b),rows=n,
                             productMinutes=uniq,btcRows=btc))
    return rows


def factors(conn):
    # The online timestamp is the observed database write. A historical value or its synthetic
    # availability cannot substitute for it. No factor value is returned.
    sql = """SELECT exchange, symbol, period, count(*), count(distinct factor_name),min(timestamp),
        max(timestamp),count(distinct timestamp),min(extract(epoch from created_at)),
        max(extract(epoch from created_at)),count(available_at),count(value),
        count(*) filter(where value is not null and extract(epoch from created_at)
        between timestamp+d and timestamp+d+60)
        FROM factor_values JOIN (VALUES """ + ','.join(f"('{k}',{v})" for k,v in DURATIONS.items()) + """
        ) AS durations(p,d) ON period=p
        WHERE timestamp<:cut AND created_at<to_timestamp(:cut) AT TIME ZONE 'UTC'
        GROUP BY 1,2,3 ORDER BY 1,2,3"""
    return [dict(venue=v,symbol=s,period=p,rows=n,names=names,first=iso(a),last=iso(b),periods=k,
                 missingPeriods=(b-a)//DURATIONS[p]+1-k,firstWrite=iso(float(x)),lastWrite=iso(float(y)),
                 withAvailability=hist,withValue=values,within60sOfClose=on_time)
            for v,s,p,n,names,a,b,k,x,y,hist,values,on_time in conn.execute(text(sql),dict(cut=HORIZON))]


def postgres():
    engine = create_engine(env['DATABASE_URL'], connect_args={'connect_timeout':5})
    with engine.connect() as conn:
        conn.exec_driver_sql("SET TRANSACTION READ ONLY")
        conn.exec_driver_sql("SET LOCAL TIME ZONE 'UTC'")
        res = {'factors': factors(conn)}
        used = {}
        for table in ['crypto_klines','market_asset_metrics','market_orderbook_snapshots','perp_funding',
                      'ai_decision_logs','kline_ai_analysis_logs','backtest_results','prompt_backtest_tasks',
                      'adaptive_research_experiments','adaptive_strategy_research_jobs','adaptive_strategy_validation_runs']:
            used[table] = conn.exec_driver_sql("select count(*) from public."+table).scalar_one()
        res['legacyCounts'] = used
        for t, field, divisor in [('market_trades_aggregated','timestamp',1000),('adaptive_funding_settlements','settlement_time',1)]:
            res[t]=[dict(venue=v,symbol=s,rows=n,first=iso(a/divisor),last=iso(b/divisor),uniqueEvents=k,
                         firstWrite=iso(float(x)),lastWrite=iso(float(y))) for v,s,n,a,b,k,x,y in conn.exec_driver_sql(
                             f"""SELECT exchange,symbol,count(*),min({field}),max({field}),count(distinct {field}),
                             min(extract(epoch from created_at::timestamptz)),max(extract(epoch from created_at::timestamptz))
                             FROM {t} WHERE {field}<{HORIZON*divisor} AND created_at::timestamptz<to_timestamp({HORIZON})
                             GROUP BY 1,2 ORDER BY 1,2""")]
        res['unboundCommissionConfigs'] = conn.exec_driver_sql('select count(commission_rate) from trading_configs').scalar_one()
        return res


def fees():
    path=Path.home()/'.local/state/openmausbot/investment.sqlite'
    with sqlite3.connect(path.as_uri()+'?mode=ro',uri=True) as c:
        c.execute("pragma query_only=on")
        row=c.execute("""SELECT count(*),count(json_extract(detail,'$.fees')),count(json_extract(detail,'$.stopFill.fees')),
          count(json_extract(detail,'$.takerCommissionRate')),min(json_extract(detail,'$.filledAt')),
          max(json_extract(detail,'$.filledAt')) FROM orders WHERE updated<?""",(HORIZON*1000,)).fetchone()
        return dict(rows=row[0],feesRecorded=row[1],protectionFeesRecorded=row[2],rateSchedules=row[3],
                    earliestFill=iso(row[4]/1000),lastFill=iso(row[5]/1000))


def main():
    db=get_clickhouse_client()
    assert iso(HORIZON)=='2026-12-31T14:00:00Z'
    return dict(before=iso(HORIZON),utc=True,archiveSuffixes=SUFFIX,minutes=minutes(db),
                otherMarkets=other_markets(db),postgres=postgres(),settlementReceipts=fees())


if __name__ == '__main__':
    print(json.dumps(main(), indent=2, allow_nan=False))
