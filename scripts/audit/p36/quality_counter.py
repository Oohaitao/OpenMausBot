"""Second audit from the original columns, without using the binary64 predicates."""
from guard import ROOT, load, stamp


def independent(*, admitted_only=False):
    from database.clickhouse_connection import get_clickhouse_client
    from services.canonical_market.repository import MINUTE_RECEIPT
    c = load(ROOT/"clock.json")
    start, end = (stamp(c[k]) * 1000 for k in ("startInclusive", "endExclusive"))
    scope = "AND ts != toDateTime('2026-12-26 11:50:00','UTC')" if admitted_only else ""
    def table(name, fields, gate):
        return f"""(SELECT toUnixTimestamp64Milli(ts) AS ms, {fields}, ({MINUTE_RECEIPT} {gate}) AS verified FROM {name} FINAL
          WHERE symbol='BTC' AND source='binance' AND toUnixTimestamp64Milli(ts)
          BETWEEN {start} AND {end-1} {scope})"""
    bars = table("market_klines_1m", "open,close,high,low,volume,quote_volume", "AND is_closed=1")
    flows = table("market_flow_1m", "taker_buy_volume AS x,taker_sell_volume AS y,"
                  "taker_buy_notional AS p,taker_sell_notional AS q,cvd_delta AS d", "")
    def error(z, u, v, op):
        # Compare the residual against both parts of the tolerance by integer scaling.
        residual = f"abs(toDecimal256(toString({z}),20)-toDecimal256(toString({u}),20){op}toDecimal256(toString({v}),20))"
        scale = f"toDecimal256(toString(arrayMax([abs({u}),abs({v}),abs({z})])),20)"
        return f"countIf({residual}>toDecimal256('0.00000001',20) AND {residual} * 562949953421312 > {scale})"
    rows = get_clickhouse_client().query(f"""SELECT toString(toDate(fromUnixTimestamp64Milli(k.ms),'UTC')),
        uniqExact(k.ms), countIf(k.verified), countIf(f.verified), countIf(k.verified AND f.verified),
        countIf(low<=0 OR low>open OR low>close OR open>high OR close>high
            OR NOT isFinite(open+low+high+close)),
        countIf(least(volume,quote_volume,x,y,p,q)<0 OR NOT isFinite(volume+quote_volume+x+y+p+q+d)),
        {error("volume","x","y","-")}, {error("quote_volume","p","q","-")}, {error("d","x","y","+")}
        FROM {bars} k INNER JOIN {flows} f ON k.ms=f.ms GROUP BY 1 ORDER BY 1""",
        settings={"readonly": 1, "max_threads": 3}).result_rows
    return {date: counts for date, *counts in rows}
