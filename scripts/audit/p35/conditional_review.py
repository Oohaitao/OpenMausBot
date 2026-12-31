"""Read only. Compare the development commitments with the Quant projection.
No arbitrary dates, live intents, collected responses, simulator writes or notification APIs.
"""
from collections import Counter
from decimal import Decimal as D
import json
import subprocess
import sys
from urllib.request import Request, build_opener, ProxyHandler, HTTPRedirectHandler

from dotenv import dotenv_values
from feed import bounds, query, book, get_clickhouse_client, slice_at, minute_rows
from verify import verify, near, digest, root, load
from investment.conditional import ConditionalBook, Scope, Trace, Plan, project
from services.evidence_hash import digest as signature

SEALED = {"commitment":"881fdd3949bea9d9ae6ebb6d3342d6512203d9b103660b5e61bf229b6a7e626f",
          "alternatives":"ab4e35c3f6968fcd5bc4a7f32bdaf220a0ccde18c99cff54472a67d7e35cd7aa"}
MARKET = dict(venue="binance", product="BTC")


class LocalOnly(HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("No redirects")


def deployed(owner, endpoint, data):
    verify(endpoint in ("conditional-review","scenario-review"), "read-only API required")
    token = dotenv_values("/etc/openmausbot/quant.env")["QUANT_ENGINE_TOKEN"]
    headers = {"X-Quant-User-Id":str(owner), "Authorization":"Bearer "+token, "Content-Type":"application/json"}
    req = Request("http://127.0.0.1:8165/investment/"+endpoint, data=data, headers=headers)
    with build_opener(ProxyHandler({}), LocalOnly()).open(req, timeout=15) as response:
        return json.load(response)


def history():
    # Get only the original signed observation condition and its first hit. No past trade details.
    script = """
    import {original} from './scripts/audit/p35/context.ts';
    import {historicalAction} from './scripts/audit/p35/commitment-history.ts';
    const h=historicalAction(),{book:{m}}=original(),v=m.views[400],w=m.work.find(x=>x.id===m.views[408].work);
    if(!h.validGate || !h.precheck || !h.shownBefore || h.realDispatchInReplay) throw Error('original not proven');
    console.log(JSON.stringify({owner:m.owner,start:Math.ceil(v.at/1000),price:v.next.rule.threshold,
      factors:v.next.and,close:w.hit.close_at,visible:w.hit.available_at,values:w.hit.observations}));
    """
    return json.loads(subprocess.check_output(["node", "--input-type=module", "-e", script],
                                              cwd=root.parents[2], timeout=20))


def ideas():
    windows = {}
    for study, seal in SEALED.items():
        path = root/(study+"-1-results.json")
        verify(digest(path)==seal, "development seal changed")
        for row in load(path)["rows"]:
            windows.setdefault(row["id"], []).append(row)
    return dict(sorted(windows.items()))


def trigger(condition):
    factors = []
    for key, metric, op in [("volumeOver","volume_ratio","gt"),("buyerAbove","taker_buy_ratio","gt"),
                            ("buyerBelow","taker_buy_ratio","lt")]:
        if key in condition:
            factors.append(dict(metric=metric, window=20 if key=="volumeOver" else 1,
                                operator=op, threshold=condition[key]))
    return dict(source="close",direction=condition["direction"],price=condition["price"],factors=factors)


def alternative(item, start, qualified=False):
    """Normalize the exposure in weight units for a logic test only, with a separate 90s test TTL."""
    b = item["terms"]
    return Plan(idea=item["id"],version=item["version"],start=start,until=b["until"],
                ttl=90, grant=1,approved=start if qualified else None, trigger=trigger(b["condition"]),
                intent="open",target=D(str(b["weight"])) * (1 if b["side"]=="long" else -1),
                limit=b["entry"],stop=b["stop"],take=b["target"])


def bars_at(db, window, step):
    start, close, cutoff = bounds(window, step)
    frame = slice_at(db, window, step)
    bars = frame["bars"]
    for kind, key in [("klines", "available_at"), ("flow", "flow_available_at")]:
        raw = minute_rows(db, kind, start, close, cutoff)
        for idx, bar in enumerate(bars):
            block = raw[idx*15:idx*15+15]
            at = max(max((r[1]+999)//1000,(int(r[2])+999999999)//1000000000) for r in block)
            verify(bar[key] <= at <= cutoff and bar["source"]=="binance", "visibility")
            bar[key] = at
            bar["sources"] = ["binance"]  # both minute queries restricted to one venue and BTC
    return frame


def close_event(bars):
    q = bars[-1]
    at = max(q["flow_available_at"],max(r["available_at"] for r in bars[-21:]))
    return dict(at=at, source="close", observed=q["close_at"], visible=at, price=q["c"], bars=bars[-21:], **MARKET)


def next_quote(db, observed, latest, venue="binance"):
    verify(venue=="binance" and latest-observed<=120, "only a bounded next quote")
    floor = observed//60*60
    quotes = book(db, floor, latest, latest)
    times = query(db, f"""SELECT toUnixTimestamp(ts),toUnixTimestamp64Milli(last_observed_at)
        FROM market_orderbook_1m FINAL WHERE source='binance' AND symbol='BTC'
        AND ts>=fromUnixTimestamp({floor}) AND ts<fromUnixTimestamp({latest}) ORDER BY ts""")
    for minute, seen in times:
        if minute in quotes and seen>=observed*1000:
            bid, ask, *_, count, visible = quotes[minute]
            if visible<latest*1000 and count==1:
                return dict(bid=bid,ask=ask,at=(visible+999)//1000,observed=seen//1000)


class Review:
    def __init__(self, owner=None, mode="replay", position="0", stop=None):
        scope = Scope(account="normalized", environment=mode, **MARKET)
        self.book = ConditionalBook(scope, position, stop)
        self.owner = owner
        self.start, self.stop = position, stop
        self.events, self.steps = [], []

    def push(self, kind, at, **details):
        e = dict(event=str(len(self.events)),kind=kind,at=at,**details)
        self.events.append(e)
        state = self.book.accept(e)
        self.steps.append(state)
        return state

    def check(self, quote, **overrides):
        at = quote["at"]
        gate = dict(program=self.book.program,grant=1, authorized=True,risk=True,valid_until=at+5,checked=at,
                    position=str(self.book.position),bound="0.20",bid=quote["bid"],ask=quote["ask"],
                    clear=True,protection_ok=True,other_entry=False)
        return self.push("check",at,**{**gate,**overrides})

    def finish(self):
        trace = Trace(scope=self.book.scope,position=self.start,stop=self.stop,events=self.events)
        response = project(trace)
        verify(response["read_only"] and response["results"]==self.steps,"reconstruction differs")
        if self.owner:
            remote = deployed(self.owner,"conditional-review",trace.model_dump_json().encode())
            verify(remote==response,"deployed output differs")
        return dict(trace=signature(trace.model_dump(mode="json")), output=signature(response),
                    events=len(self.events), effects=dict(Counter(q["effect"] for q in self.steps)))


def planned(db, window, rows, owner):
    observed = Review(owner, "observation")
    hypothetical = Review(owner)
    tests, positions = [], []
    for i, row in enumerate(rows):
        item = row["result"][0]
        if i:
            frame = bars_at(db,window,i)
            e = close_event(frame["bars"])
            active = hypothetical.book.plan
            a = observed.push("market",**e)
            b = hypothetical.push("market",**e)
            verify(a["reason"]==b["reason"],"divergent trigger")
            facts = dict(close=e["observed"], price=e["price"], visible=e["visible"], version=active.version,
                         digest=frame["digest"], outcome=b["reason"])
            if b["reason"]=="triggered":
                hit = item["previousHit" if item["decision"]=="update" else "firstHit"]
                verify(near(hit["close"],e["price"]) and hit["closeAt"]==e["observed"] and
                       hit["visibleAt"]==a["triggered"]==e["visible"],"original close or availability")
                cutoff = min(b["deadline"], row["at"]) if item["decision"]=="update" else b["deadline"]
                quote = next_quote(db,b["triggered"],cutoff)
                if quote:
                    no = observed.check(quote)
                    price = hypothetical.check(quote)
                    verify(no["reason"]=="unapproved" and price["reason"]=="price_outside","unexpected admission")
                    facts.update(earliestQuoteSec=quote["at"], bid=quote["bid"], ask=quote["ask"],
                                 limit=float(active.limit),observation=no["reason"], assumedGrant=price["reason"])
                else:
                    verify(item["decision"]=="update","no quote in active TTL")
                    facts.update(limit=float(active.limit),quote="none_after_trigger_before_revision",until=cutoff)
                for case in [observed, hypothetical]:
                    t = case.book.deadline
                    if t<=cutoff:
                        verify(case.push("tick",t)["reason"]=="execution_expired","wrong TTL")
                        facts["executionExpired"]=t
            if item["decision"]=="invalidate":
                for case in [observed, hypothetical]:
                    if row["at"]>=active.until:
                        status=case.push("tick",active.until)
                    else:
                        status = case.push("invalidate", row["at"], program=case.book.program)
                    verify(status["state"]=="terminated","invalidated plan")
                    facts["withdrawal"] = status["reason"]
            tests.append(facts)
        if item["decision"]=="update" or not i:
            verify(item["decision"] in ("wait","update"),"not an alternative")
            for n, case in enumerate([observed, hypothetical]):
                plan = alternative(item,row["at"],bool(n))
                verify(case.push("prepare",row["at"],plan=plan)["reason"]=="prepared","frozen plan failed")
                verify(case.push("prepare",row["at"],plan=plan)["reason"]=="kept","changed on duplicate")
            positions.append(item["version"])
    for case in [observed,hypothetical]:
        if case.book.state=="prepared" and case.book.deadline:
            case.push("tick",case.book.deadline)
        verify(not case.book.position and all(r["effect"] not in ("submit","cancel") for r in case.steps),"false dispatch")
    return dict(window=window,versions=positions,closes=tests,observation=observed.finish(),
                hypothetical=hypothetical.finish())


def original_gate(db, h, owner):
    bars=bars_at(db,"W10",2)["bars"]
    # Only a read-only condition existed at the first date. Sizing/exit fields here are inert branch inputs.
    plan = Plan(idea="historical-observation",version=1,start=h["start"],until=h["close"]+900,
                ttl=90,grant=1,trigger=dict(source="close",direction="above",price=h["price"],factors=h["factors"]),
                intent="open",target=".1",limit=h["price"],stop=D(str(h["price"]))*D(".995"))
    review=Review(owner,"observation")
    review.push("prepare",h["start"],plan=plan)
    checks=[]
    for i, bar in enumerate(bars):
        if bar["close_at"]<=h["start"]:
            continue
        e = close_event(bars[:i+1])
        result=review.push("market",**e)
        checks.append(result["reason"])
    v=bars[-1]
    verify(checks==["not_met"]*8+["triggered"] and result["triggered"]==h["visible"] and
           v["close_at"]==h["close"] and all(near(a,b) for a,b in zip(h["values"],
               [v["c"],v["v"]*20/sum(x["v"] for x in bars[-21:-1]),v["taker_buy_ratio"]],strict=True)),
           "original observation mismatch")
    return dict(prior=len(checks)-1,hit=h["close"],visible=h["visible"],values=h["values"],**review.finish())


def source_cases(db, owner):
    # Source selection is a software branch test using real readings, not four lead decisions.
    frame=bars_at(db,"W03",1)
    bar,mark=frame["bars"][-1],frame["metrics"][-1]
    q=next_quote(db,bar["close_at"],bar["close_at"]+90)
    observations = {"mark":(mark["t"],mark["available"],mark["mark"]),
                    "last":(bar["close_at"],bar["available_at"],bar["c"]),
                    **{s:(q["observed"],q["at"],q[s]) for s in ["bid","ask"]}}
    summaries = {}
    for name,(t,u,p) in observations.items():
        case=Review(owner,"observation")
        base=bounds("W03",0)[2]
        plan=Plan(idea="source",version=1,start=base,until=base+1800,ttl=90,grant=1,
                  trigger=dict(source=name,direction="below",price="49562.2"),
                  intent="open",target="-.2",limit="49500",stop="49786",take="49060")
        case.push("prepare",base,plan=plan)
        other="mark" if name!="mark" else "last"
        details=dict(observed=t,visible=u,price=p,**MARKET)
        verify(case.push("market",u,source=other,**details)["reason"]=="source_mismatch","wrong quote")
        verify(case.push("market",u,source=name,**details)["triggered"]==u,"right quote")
        verify(case.push("market",u,source=name,**details)["reason"]=="unavailable_or_old","duplicate")
        summaries[name]=dict(at=u,price=p,**case.finish())
    return summaries


def races(db, h, owner):
    """Injected receipts for coverage only, on actual W10 prices. No historical order events."""
    e = close_event(bars_at(db,"W10",2)["bars"])
    q = next_quote(db,h["visible"],h["visible"]+90)
    t = q["at"]
    second = next_quote(db,t+1,t+90)
    outcome={}
    for branch in ("alerts_and_replace","unknown_and_expiry","filled_during_cancel","reverse"):
        reversing=branch=="reverse"
        case=Review(owner,position="-.1" if reversing else "0",stop="49000" if reversing else None)
        p=Plan(idea="conditional-branch",version=1,start=h["start"],until=h["close"]+600,
               ttl=150,grant=1,approved=h["start"],intent="reverse" if reversing else "open",
               trigger=dict(source="close",price=h["price"],direction="above",factors=h["factors"]),
               limit="48600",stop="48300",target=".2")
        case.push("prepare",p.start,plan=p)
        verify(case.push("market",**e)["reason"]=="triggered","wrong source")
        if branch=="alerts_and_replace":
            for kind in ("alert","clear"):
                for i, alert in enumerate(("high_news","risk")):
                    status = case.push(kind,h["visible"]+1+2*(kind=="clear")+i,product="BTC",alert=alert)
                    verify(status["effect"]==("wake_lead" if kind=="alert" else "none"),"alert")
                    if kind=="alert" or not i:
                        verify(case.check(dict(at=case.book.at,bid=e["price"],ask=e["price"]))["reason"]=="paused","pause")
        cmd=case.check(q)
        verify(cmd["effect"]=="submit" and cmd["reduce_only"]==reversing,"primary")
        active=cmd["client"]
        def report(now, status, amount="0", pos="0", client=active):
            return case.push("receipt",now,client=client,status=status,cumulative=amount,position=pos)
        if reversing:
            report(t+1,"filled",".1","0")
            verify(case.check({**q,"at":t+2},checked=t)["effect"]!="submit","stale exit")
            new=case.check(second)
            verify(new["effect"]=="submit" and not new["reduce_only"] and new["delta"]=="0.2" and
                   new["client"]!=active,"missing second review")
            report(second["at"]+1,"expired",client=new["client"])
        else:
            report(t,"sent")
            if branch=="unknown_and_expiry":
                report(t+1,"unknown")
                verify(case.check({**q,"at":t+1})["effect"]=="reconcile","resend")
                verify(case.push("tick",case.book.deadline)["effect"]=="reconcile","unconfirmed cancel")
                settled=report(case.book.at+1,"ack")
                verify(settled["effect"]=="cancel" and settled["client"]==active,"withdraw on recovery")
                report(case.book.at+1,"cancelled")
            else:
                report(t+1,"ack")
                report(t+2,"partial",".04",".04")
                p2=Plan.model_validate({**p.model_dump(),"version":2,"start":t+3,"approved":t+3,
                    "trigger":dict(source="bid",price=h["price"],direction="above"),"limit":"48590"})
                withdraw=case.push("prepare",t+3,plan=p2)
                verify(withdraw["effect"]=="cancel" and withdraw["client"]==active,"wrong cancel")
                verify(case.push("prepare",t+3,plan=p2)["effect"]=="none","repeated cancel")
                verify(report(t+3,"cancelled",client="unrelated-protection")["reason"]=="not_active_primary",
                       "wrong primary")
                if branch=="filled_during_cancel":
                    report(t+4,"filled",".2",".2")
                    verify(case.book.replacement is None and case.book.position==D(".2"),"double open")
                    case.push("protected",t+5,position=".2",stop=p.stop)
                else:
                    report(t+4,"partial",".08",".08")
                    report(t+5,"cancelled",".09",".09")
                    case.push("protected",t+6,position=".09",stop=p.stop)
                    case.push("market",second["at"],source="bid",observed=second["observed"],visible=second["at"],
                              price=second["bid"],**MARKET)
                    new=case.check(second)
                    verify(new["effect"]=="submit" and new["delta"]=="0.11" and new["client"]!=active,"residual")
                    report(second["at"]+1,"filled",".11",".2",new["client"])
                    case.push("protected",second["at"]+2,position=".2",stop=p.stop)
        verify(case.book.position==case.book.protected and case.book.client is None,"unresolved branch")
        outcome[branch]=dict(**case.finish(),terminal=case.book.state,exposure=str(case.book.position),
                             protected=str(case.book.protected))
    return outcome


def main(remote=False):
    h=history()
    owner=h.pop("owner") if remote else None
    db=get_clickhouse_client()
    windows=ideas()
    return dict(basis=SEALED,realObservation=original_gate(db,h,owner),
                priceSourceTests=source_cases(db,owner),
                plans=[planned(db,k,v,owner) for k,v in windows.items() if v[0]["result"]],
                noPlan=[k for k,v in windows.items() if not v[0]["result"]],
                injectedBranches=races(db,h,owner),
                limits="Development only. No historical advance authorization. Normalized exposure, 90s TTL for alternatives. Separate W10 branch inputs and receipt sequences with a 150s TTL are not historical orders. No dispatch, fill assertion or profit. Single-sample quotes are not guaranteed execution.")


if __name__=="__main__":
    verify(sys.argv[1:] in ([], ["--deployed"]), "invalid command")
    print(json.dumps(main(bool(sys.argv[1:])),indent=2,allow_nan=False))
