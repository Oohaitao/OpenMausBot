"""Check new lesson use against both original answers, verified day pairs and actual follow-up.

Only an index of review candidates. A shared cutoff with an explicit citation does not
identify the cause of a change, independent improvement, or the value of a forgone trade.
"""
from collections import Counter
import json
import re
import sys
from decimal import Decimal as D

from access import HERE
from check_cash import PRIVATE, RATE, SLIP
from coverage_grid import GRID
from guard import digest, iso, load, require, seal
from pair_report import BASE, PUBLIC, evidence, js_hash, one_round
from periods import index_steps


def evidence_chain(date):
    value,_=evidence(date)
    require(load(PUBLIC/(date+".json"))==value,"DIFFERENT_PAIR")
    if not value["minutes"]:
        return
    published=load(PUBLIC/(date+"-methods.json"))
    require(published["day"]==date and [p["round"] for p in published["proofs"]]==[1,2],"MISSING_REVIEWS")
    front,back=published["proofs"]
    primary,repeat=[one_round(date,n) for n in (1,2)]
    versions={}
    a,b=[index_steps(date,r,n,versions) for n,r in enumerate((primary,repeat),1)]
    v=front["version"]
    require(v==value["primary"]["lesson"] and back["version"]==value["repeat"]["lesson"] and
            front["response"]==value["primary"]["review"] and back["response"]==value["repeat"]["review"],
            "REVIEW_MISMATCH")
    sources=[dict(ref=k,answer=a[k]["item"]["data"]["receipt"],at=a[k]["asOf"]) for k in front["sources"]]
    if v:
        require(bool(sources) and front["confirmed"] and front["receipt"]==js_hash(primary["receipt"]),
                "MISSING_PRIVATE_ACK")
    rows=[]
    for row in value["pairs"]:
        if not row["newMethodAddressed"]:
            continue
        right=row["repeat"]
        require(v and right and not right["continued"],"METHOD_WITHOUT_FRESH_DECISION")
        ref=right["ref"]
        details=b[ref]
        uses=[(use,digest(reason.encode())) for ver,use,reason in details["uses"] if ver==v and use!="cite"]
        queries=[digest(q.encode()) for q,versions in details["queries"] if v in versions]
        reply=details["item"]["result"]
        witness=[m for m in back["methods"] if m["ref"]==ref and m["version"]==v and m["usage"]!="cite"]
        require(queries and uses and uses==[(m["usage"],m["reason"]) for m in witness] and
                all(m["answer"]==reply["receipt"] and m["at"]==row["at"] for m in witness),
                "NO_RETRIEVAL_EVIDENCE")
        left=row["primary"]
        prior=a[left["ref"]] if left else None
        simultaneous=bool(prior and not left["continued"])
        if simultaneous:
            require(prior["market"]==details["market"] and prior["asOf"]==row["at"],"NOT_SAME_MINUTE")
        next_item=b.get("d"+str(int(ref[1:])+1))
        connected=next_item and next_item["asOf"]==reply["until"]
        rows.append(dict(at=row["at"],ref=ref,prior=left and left["ref"],simultaneous=simultaneous,
                         earlierPathDiffers=row["pathDependent"],changes=row["changed"],queries=queries,
                         uses=uses,primary=prior and prior["item"]["result"]["receipt"],repeat=reply["receipt"],
                         outcome=[e["type"] for e in reply["events"]],until=reply["until"],
                         nextAnswer=next_item["item"]["result"]["receipt"] if connected else None))
    require(len(rows)==len({m["ref"] for m in back["methods"] if m["version"]==v and m["usage"]!="cite"}),
            "DUPLICATED_OR_MISSING_MENTION")
    result=dict(day=date,version=v,review=front["response"],confirmation=front["receipt"],sources=sources,
                scope="Candidate links only. A changed path, a citation or P&L alone does not establish attribution.",
                repeatSearches=value["repeat"]["searchCalls"],repeatReceived=sum(v in step["item"]["data"]["consulted"].values()
                    for step in b.values()) if v else 0,mentions=rows)
    return result


def read_packet(date,n,ref):
    prefix=f"daily-1-{date}-r{n}-d{int(ref[1:])-1}"
    step=load(PRIVATE/prefix/"decision.json")
    folder=PRIVATE/(prefix+"-"+str(step["attempt"]))
    req=load(folder/"call-0.request")
    body=json.loads(req["body"]["messages"][1]["content"])
    require(req["request"]==js_hash(req["body"]) and body["observedAt"]==step["result"]["trigger"]["at"]
            and body["replay"]["event"]==step["result"]["trigger"]["kind"],"REQUEST_CHANGED")
    return body,step,folder


def barrier_check(chain):
    date=chain["day"]
    link=next(m for m in chain["mentions"] if m["ref"]=="d21")
    require(link["prior"]=="d22" and link["simultaneous"] and "action" in link["changes"] and
            any(t=="adopt" for t,h in link["uses"]) and iso(link["at"])[11:16]=="05:22" and
            any(v["answer"]==link["primary"] for v in chain["sources"]),"MISSING_BARRIER_LINK")
    x,a,_=read_packet(date,1,"d22")
    y,b,folder=read_packet(date,2,"d21")
    first=a["result"]
    second=b["result"]
    require(x["market"]==y["market"] and x["capital"]==y["capital"] and
            all(not s["replay"]["pending"] and not s["replay"]["position"] and s["replay"]["event"]=="condition"
                for s in (x,y)) and x["replay"]["equity"]!=y["replay"]["equity"] and
            first["decision"]["action"]=="submit" and first["decision"]["plan"]["side"]=="long" and
            first["receipt"]==link["primary"] and second["receipt"]==link["repeat"] and
            [e["type"] for e in first["events"]]==["submitted","entered"] and
            not second["events"] and second["decision"]["action"]=="wait","UNPAIRED_ACTION")
    tools=[load(p) for p in folder.glob("*-tool-*.json")]
    bars=next(t["result"]["bars"] for t in tools if t["job"]["kind"]=="evidence")
    require([v["close_at"] for v in bars]==list(range(link["at"]-360,link["at"]+1,60)) and
            all(D(str(v["delta"]))>0 for v in bars),"FLOW_NOT_CONFIRMED")
    claim=second["decision"]["thesis"]
    level=D(re.search(r"([0-9.]+) resistance",claim)[1])
    mark=D(str(y["market"]["last"]["c"]))
    friction=2*(D(RATE.numerator)/RATE.denominator+D(SLIP.numerator)/SLIP.denominator)
    room=level/mark-1
    require(any(D(str(s["l"]))==level and s["close_at"]<=link["at"] for s in y["market"]["recent"])
            and 0<room<friction and any("probe long" in u["reason"] and u["use"]=="adopt" and
            b["data"]["consulted"][u["ref"]]==chain["version"] for u in second["decision"]["uses"]),
            "UNSUPPORTED_EXPLANATION")
    trade=next(t for s in load(PRIVATE/f"daily-1-{date}-r1"/"outcomes.json") for t in s["outcomes"]
               if t.get("entered")==link["at"] and t["kind"]=="closed")
    z,follow,_=read_packet(date,2,"d22")
    require(trade["exit"]=="exit" and trade["at"]==link["at"]+240 and trade["netPct"]<0 and
            z["observedAt"]==link["until"] and follow["data"]["receipt"]==link["nextAnswer"] and
            follow["result"]["decision"]["action"]=="wait" and not follow["result"]["events"] and
            follow["result"]["until"]>trade["at"],"WRONG_FOLLOW_UP")
    return dict(market=js_hash(y["market"]),sameBarAndFlat=True,differentEarlierEquity=True,
                positiveFlowMinutes=len(bars),roomFromClosePct=float(round(100*room,5)),
                approximateRoundTripPct=float(friction*100),primary="entered_long",primaryExit=trade["at"],
                primaryNetPct=trade["netPct"],repeat="wait",repeatStillFlatAtPrimaryExit=True,
                limitation="Room measured at the visible close. No signed repeat entry or alternative P&L.")


def publish(date):
    record=evidence_chain(date)
    if not record:
        return
    if date=="2026-12-04":
        record["barrierCheck"]=barrier_check(record)
    seal(HERE/"days"/(date+"-links.json"),record)
    total=Counter("single" if not m["simultaneous"] else "action" if "action" in m["changes"] else
                  "other" if m["changes"] else "unchanged" for m in record["mentions"])
    print(date,record["repeatReceived"],"retrieved",len(record["mentions"]),"addressed",dict(total))


if __name__=="__main__":
    days=[x["day"][:10] for x in load(GRID)["days"] if (BASE/(x["day"][:10]+".json")).exists()]
    for date in sys.argv[1:] or days:
        require(date in days,"DATE_NOT_CLOSED")
        publish(date)
