"""Verify branch boundaries and the actual first model packet after every excluded interval."""
import json
from pathlib import Path
from collections import Counter
from check_cash import PRIVATE
from access import HERE
from coverage_grid import GRID, registered, segments, spans
from guard import iso, load, require, seal, stamp
from pair_report import js_hash
from plans import CASH


def boundary(origin,request,start):
    require(origin["cash"]==origin["equity"]==str(CASH) and origin["version"]==0 and
            not any(origin[k] for k in ("position","pending","monitor","deferred","previous","origin")),
            "IMPUTED_CARRY")
    require(request["request"]==js_hash(request["body"]),"WRONG_REQUEST")
    packet=json.loads(request["body"]["messages"][1]["content"])
    lead=packet["replay"]
    market=packet["market"]
    require(lead["event"]=="first_close" and lead["patrol"] and
            market["start"]==start and market["asOf"]==start+60==market["last"]["close_at"] and
            not market["recent"] and lead["cash"]==lead["equity"]==str(CASH)
            and not any(lead[k] for k in ("position","pending","monitor","previous","events","originalThesis"))
            and packet["observedAt"]==start+60 and not packet["liveMode"]["enabled"]
            and packet["liveMode"]["authority"]=="none","CROSS_GAP_PACKET")


def inspect():
    grid=load(GRID)
    previous=None
    for row in grid["days"]:
        day=stamp(row["day"])
        for start,end in segments(day):
            gap=previous and start>previous["end"]
            for n in (1,2):
                folder=PRIVATE/("daily-1-"+row["day"][:10]+"-r"+str(n))
                result=folder/(str(start)+".json")
                if not result.exists():
                    require(not (folder/"sealed.json").exists(),"SEALED_WITH_MISSING_INTERVAL")
                    continue
                segment=load(result)
                path=segment["path"]
                require((path["start"],path["end"])==(start,end),"WRONG_SEGMENT")
                if not gap:
                    continue
                prior=load(PRIVATE/("daily-1-"+previous["day"]+"-r"+str(n if previous["day"]==row["day"][:10] else 1))/
                           (str(previous["start"])+".json"))["path"]
                require(prior["end"]==previous["end"],"GAP_END")
                closed=prior["finalState"]
                origin=path["initialState"]
                require(not closed["position"] or closed["position"]["stop"],"UNPROTECTED_CUTOFF")
                before=folder.parent/(folder.name+"-d"+str(segment["begin"]))
                request=load(Path(str(before)+"-0")/"call-0.request")
                boundary(origin,request,start)
                reasons=Counter()
                for a,b,reason in spans(previous["end"],start):
                    require(reason and b>a,"ADMITTED_DATA_SKIPPED")
                    reasons[reason]+=(b-a)//60
                require(sum(reasons.values())==(start-previous["end"])//60,"EXCLUSION_SUM")
                yield dict(day=iso(day)[:10],round=n,gapStartInclusive=iso(previous["end"]),resume=iso(start),
                           excluded=dict(reasons),prior=prior["final"],new=path["initial"],packet=request["request"],
                           position=bool(closed["position"]),stop=bool((closed["position"] or {}).get("stop")),
                           pending=bool(closed["pending"]),alert=bool(closed["monitor"]),
                           feesUnresolved=bool(closed["position"] or closed["pending"]))
            previous=dict(start=start,end=end,day=row["day"][:10])


if __name__=="__main__":
    from itertools import groupby
    with registered():
        rows=list(inspect())
    for day,group in groupby(rows,lambda r:r["day"]):
        proofs=list(group)
        if (PRIVATE/"daily-1"/(day+".json")).exists():
            require(len(proofs)%2==0 and all(a["round"]==1 and b["round"]==2 and
                    a["resume"]==b["resume"] and a["new"]==b["new"] and a["packet"]==b["packet"]
                    for a,b in zip(proofs[::2],proofs[1::2])),"DIFFERENT_RESUMPTION")
            seal(HERE/"days"/(day+"-gaps.json"),proofs)
    print("Boundaries",len(rows),"open risk at cutoff",sum(r["feesUnresolved"] for r in rows))
