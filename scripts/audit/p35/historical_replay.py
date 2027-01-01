"""Current-capability research on exposed BTC windows. No production clocks, writers or schedulers."""
import math

from feed import bounds, minute_rows, derivatives, query
from prospect_read import candles, market_quotes, signature
from verify import verify


def validate_flow(ks,flows,start,end,cut):
    verify(len(ks)==len(flows)==(end-start)//60 and start<end<=cut,"missing minute")
    for i,(k,f) in enumerate(zip(ks,flows,strict=True)):
        t=(start+i*60)*1000
        verify(all(r[0]==t and t+60000<=r[1]<=cut*1000 and 0<int(r[2])<=cut*10**9 for r in (k,f)),
               "late or off-grid version")
        buy,sell,bq,sq,delta=f[3:]
        verify(all(math.isfinite(v) for v in f[3:]) and min(buy,sell,bq,sq)>=0 and
               math.isclose(buy+sell,k[7],rel_tol=1e-9,abs_tol=1e-8) and
               math.isclose(bq+sq,k[8],rel_tol=1e-9,abs_tol=1e-5) and
               math.isclose(buy-sell,delta,rel_tol=1e-9,abs_tol=1e-8),"unbound flow")


def minutes(db,start,end,cut):
    verify(all(type(i)==int for i in (start,end,cut)) and start<end<=cut,"invalid range")
    ks=minute_rows(db,"klines",start,end,cut)
    flows=query(db,f"""SELECT toUnixTimestamp64Milli(ts),toUnixTimestamp64Milli(ingested_at),toString(version),
        taker_buy_volume,taker_sell_volume,taker_buy_notional,taker_sell_notional,cvd_delta
        FROM market_flow_1m FINAL WHERE source='binance' AND symbol='BTC'
        AND ts>=fromUnixTimestamp({start}) AND ts<fromUnixTimestamp({end}) ORDER BY ts""")
    validate_flow(ks,flows,start,end,cut)
    return ks,flows


def display(ks,flows,period,cut,n):
    width=period//60
    length=len(ks)//width*width
    completed=candles(ks[:length],flows[:length],period,cut)
    out=[]
    for j,b in enumerate(completed):
        part=flows[j*width:(j+1)*width]
        buy,sell,delta=(math.fsum(x[i] for x in part) for i in (5,6,7))
        ratio=(20*b["v"]/math.fsum(r["v"] for r in completed[j-20:j])) if j>=20 else None
        out.append(dict(end=b["close_at"],available=max(b["available_at"],b["flow_available_at"]),
            open=b["o"],high=b["h"],low=b["l"],close=b["c"],volumeBTC=round(b["v"],8),
            turnoverUSDT=round(b["q"],6),buyBTC=round(b["taker_buy_volume"],8),
            sellBTC=round(b["taker_sell_volume"],8),buyShare=round(b["taker_buy_ratio"],6),
            deltaBTC=round(delta,8),netTakerUSDT=round(buy-sell,6),volumeVsPrior20=round(ratio,6) if ratio else None))
    return out[-n:]


def development_frame(db,window,elapsed):
    """Only complete closes and observed, ingested, versioned inputs up to this decision."""
    start,anchor,_=bounds(window,0)
    verify(type(elapsed)==int and 0<=elapsed<=45 and elapsed%3==0,"off decision grid")
    end=anchor+elapsed*60
    cut=end+60
    ks,flows=minutes(db,start,end,cut)
    qs=market_quotes(db,end-960,end,cut)
    metrics=derivatives(db,start,end,cut)
    verify(all(not m or start<=m["t"]<=m["available"]<=cut for m in metrics),"unavailable metric")
    return dict(at=cut,market="binance/BTCUSDT/PERPETUAL",grade="A_as_of",
        bars15=display(ks,flows,900,cut,30),bars3=display(ks,flows,180,cut,20),metrics=metrics,
        book=[dict(observedMs=q.observed_ms,visibleMs=q.visible_ms,bid=float(q.bid),ask=float(q.ask),
                   depthBidBTC=float(q.bid_depth),depthAskBTC=float(q.ask_depth)) for q in qs],
        source=signature([ks,flows,metrics,[q.model_dump(mode="json") for q in qs]]))
