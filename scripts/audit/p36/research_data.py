"""One reconstructed, paired public instrument at the research cutoff."""
import json
import sys
from guard import digest,mandate_file,reading,require
from replay import DEV,load_window,replay_guard

PRODUCT="CRYPTO/binance/PERPETUAL/BTCUSDT"


def data(policy,index,n):
    require(type(index) is int and 3<=index<len(DEV) and type(n) is int and n in (60,240),"UNREGISTERED_RESEARCH")
    tape=load_window(DEV[index])
    at=tape.start+n*60
    with reading(mandate_file()) as db:
        agent,memory,pool=db.execute("""select json_extract(value,'$[#-1].profile.agent'),
                json_extract(value,'$[#-1].profile.memory'),json_extract(value,'$[#-1].profile.market.pool')
                from state where name='revisions'""").fetchone()
    require(memory==1 and pool==policy.pool and agent.startswith("4cdd601e"),"SCOPE_UNAVAILABLE")
    key=digest([policy.pool,policy.version])
    bars=[dict(t=m.t,close_at=m.t+60,available_at=m.t+60,flow_available_at=m.t+60,session="UTC",source="binance",
               o=float(m.open),h=float(m.high),l=float(m.low),c=float(m.close),v=float(m.volume),q=float(m.quote),
               taker_buy_volume=float(m.buy),taker_sell_volume=float(m.sell)) for m in tape.rows[:n]]
    instrument=dict(product=dict(id=PRODUCT,market="CRYPTO",venue="binance",kind="PERPETUAL",symbol="BTCUSDT",currency="USDT"),
              closed=n,requested=n,gaps=0,missing=[],fx=None,units=dict(time="s",price="USDT",volume="BTC"),data=dict(bars=bars))
    obs=dict(as_of=at,fetched_at=at,origin="reconstructed_closed_bar",instruments=[instrument],
             scope=dict(pool=key,products=[PRODUCT],interval=60,lookback=n,include=["bars"],required=["bars"],
                        feeBps=5,slippageBps=4),
             portfolio=dict(status="UNAVAILABLE",accounts=[],blockers=["READ_ONLY_REPLAY"]))
    obs["id"]=digest(obs)
    access=dict(agent=agent,domain="investment",owner=digest([policy.owner,policy.version]),pool=key,
                memory=True,replay=digest(["P3.6-09",policy.version,DEV]))
    return dict(observation=obs,scope=access,version=policy.version)


if __name__=="__main__":
    with replay_guard() as account:
        out=data(account,**json.load(sys.stdin))
    print(json.dumps(out,allow_nan=False,separators=(",",":")))
