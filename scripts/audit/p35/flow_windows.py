"""Timestamp-only schedule for the next untouched historical trial. UTC internally."""
from hashlib import sha256
import json
from inventory import query, get_clickhouse_client, create_engine, env, iso
from reserve import PROMOTION, split
from verify import stamp, digest, load, root, verify

TICKS=480
BEG=stamp("2026-12-13T08:00:00Z")
END=stamp("2026-12-15T00:00:00Z")


def calendar():
    verify(digest(root/"promotion.json")==PROMOTION and
           stamp(load(root/"promotion.json")["protectedInterval"][-1])<BEG and
           END<stamp(load(root/"partition.json")["book"]["earliestLookback"]),"overlap")
    return list(range(BEG,END,4*3600))


def bounds(t,i):
    verify(i in (0,1),"outside review")
    close=t+(90+30*i)*60
    return close,close+30,close+150,t+230*60,t+239*60


def choose(t,flow,book):
    missing=[]
    for i in (0,1):
        close,cutoff,*_=bounds(t,i)
        missing.append(sum(not j<=flow.get(j,0)<=cutoff for j in range(t+15,close+1,15)))
    q=sum(j not in book for j in range(t+74*60,t+240*60,60))
    return dict(start=iso(t),missingFlow=missing,missingBook=q,selected=not(q or any(missing)))


def pg_read(sql):
    conn=create_engine(env["DATABASE_URL"],connect_args={"connect_timeout":5})
    try:
        with conn.connect() as c:
            c.exec_driver_sql("SET TRANSACTION READ ONLY")
            c.exec_driver_sql("SET LOCAL TIME ZONE 'UTC'")
            return list(map(tuple,c.exec_driver_sql(sql)))
    finally:
        conn.dispose()


def clock_rows(a,b):
    return pg_read(f"""SELECT timestamp,ceil(extract(epoch from created_at)*1000)::bigint
        FROM market_trades_aggregated WHERE symbol='BTC' AND exchange='binance'
        AND timestamp>{a*1000} AND timestamp<={b*1000} ORDER BY timestamp""")


def book_rows(a,b):
    db=get_clickhouse_client()
    return query(db,f"""SELECT toUnixTimestamp(ts),toUnixTimestamp64Milli(last_observed_at),
        toUnixTimestamp64Milli(ingested_at),toString(version),sample_count FROM market_orderbook_1m FINAL
        WHERE symbol='BTC' AND source='binance' AND ts>=fromUnixTimestamp({a}) AND ts<fromUnixTimestamp({b})
        ORDER BY ts""")


def schedule():
    rows=clock_rows(BEG,END)
    f={t//1000:(u+999)//1000 for t,u in rows if t%15000==0 and t<=u}
    verify(len(f)==len(rows),"off-grid or duplicate flow")
    values=book_rows(BEG,END)
    q={t for t,u,v,ver,n in values if n==1 and t*1000<=u<(t+60)*1000 and u<=v<=u+60000
       and max(v,(int(ver)+999999)//1000000)<=(t+120)*1000 and int(ver)>0}
    data=[choose(t,f,q) for t in calendar()]
    starts=[stamp(r["start"]) for r in data if r["selected"]]
    return dict(row="P3.5-06",prior=PROMOTION,previous=digest(root/"reserve-1-score.json"),
        data="Binance BTCUSDT perpetual 15s observed trade aggregates and one quote per minute. Clock data only.",
        interval="All 4h UTC blocks after the first eligible 8h opening following the previous study and before first mandate lookback. Complete 15-second inputs through minute 90 and 120 at +30s, complete quote clocks from minute 74 through 239. No price or outcome selection.",
        earlierInputCheck="The only overlapping time tags in 8370 accessible tool/model records describe the end and admin timestamps of one backfill job, not observations, forecasts or outcomes. Earliest regular mandate bar 2026-12-15 07:00 UTC.",
        clockHash=sha256(json.dumps([rows,values],separators=(",",":")).encode()).hexdigest(),
        candidates=data,starts=starts,blocks=split(len(starts)))


if __name__=="__main__":
    print(json.dumps(schedule(),indent=2))
