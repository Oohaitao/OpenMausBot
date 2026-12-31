"""Post-seal diagnostic only, never an input, directive, alternative policy or advancement test."""
from collections import Counter
from decimal import Decimal as D
import json
from flow_score import get_clickhouse_client, history, fixed, NAME, bands, study
from reserve_score import ledger, native, status, verify, digest, root, original

K=("conservative","base","optimistic")


def judge(values):
    if any(v is None for v in values):
        return "incomplete"
    if min(values)>0:
        return "positive"
    if max(values)<0:
        return "negative"
    return "mixed" if any(values) else "flat"


def mask(opt):
    if opt[7] is None:
        return "none"
    if opt[7]<=0:
        return "nonpositive"
    return "both" if all(v[1] and v[1]>0 for v in opt[10:12]) else "pooled"


def rows(f):
    for p,stats in zip(f["method"]["menu"],f["method"]["odds"],strict=True):
        verify(p["id"]==stats[0] and p["maxLots"]>=2,"unsupported comparison")
        ticket={k:p[k] for k in ("side","price","limit","stop","take","direction","source","life")}
        yield p["id"],dict(ticket,lots=2),mask(stats)


def unpack(scores):
    net=[scores[k]["net_bps"] for k in K]
    return dict(net=net,status=[status(scores[k]) for k in K],
                sign=judge([D(n) if n is not None else None for n in net]),
                counts=[len(scores[k]["fills"]) for k in K])


def analyze():
    source=root/"counter.py"
    verify(original(source)==source.read_bytes(),"unpublished method")
    spec,answers,signature=fixed(NAME)
    db=get_clickhouse_client()
    owner=history()["owner"]
    raw=[]
    result=[]
    wait=[]
    for i,s in enumerate(spec["starts"]):
        group=[x for x in answers["rows"] if x["i"]==i]
        frame=bands(db,s,0)
        verify(all(r["prefix"]==frame["prefix"] for r in group if r["step"]==0),"new prefix")
        def run(frame,step,price,label):
            tape=study(db,s,step,price,"metric-"+str(i)+"-"+label,frame)
            vals=ledger(tape,owner)
            raw.extend((tape,v) for v in vals.values())
            return unpack(vals)
        for key,plan,category in rows(frame):
            result.append(dict(i=i,key=key,estimate=category,**run(frame,0,plan,key)))
        for row in group:
            if row["alternative"]:
                f=bands(db,s,row["step"])
                verify(f["prefix"]==row["prefix"],"different wait context")
                wait.append(dict(i=i,step=row["step"],arm=row["arm"],**run(f,row["step"],
                                 row["alternative"],"wait-"+str(row["step"])+"-"+row["arm"])))
    return dict(study=NAME,publishedDecisions=signature,method=digest(source),
        diagnostic="All eight menu branches at the first cut only, two lots each. Separately, every frozen wait alternative at its chosen size and cut. Not actual choices. Overlapping outcomes. Do not sum, optimize, select by profit or use as promotion. Net in normalized bps, conservative/base/optimistic.",
        counts=dict(Counter(x["sign"] for x in result)),prior=dict(Counter(x["estimate"] for x in result)),
        menu=result,alternatives=wait,nautilus=native(raw))


if __name__=="__main__":
    print(json.dumps(analyze(),indent=2))
