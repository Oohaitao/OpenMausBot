"""External price robustness check only, not a second source of assessed portfolio performance."""
from collections import defaultdict
from hashlib import sha256
import json
import time
from statistics import mean
from conditional_odds import layout, prior, estimate, read_grid, path
from reserve import LOCATION, request, iso, private, load, digest, verify, stamp, root
from flow_score import fixed, NAME


def monthly():
    filename="BTCUSDT-1m-2026-11.zip"
    file=private/filename
    proof=private/(filename+".proof")
    if not proof.exists():
        data,mod=request(LOCATION+filename)
        text,check=request(LOCATION+filename+".CHECKSUM")
        verify(text.decode("ascii").split()==[sha256(data).hexdigest(),filename],"checksum")
        source=dict(file=filename,sha256=sha256(data).hexdigest(),modified=iso(mod),
                    checksumModified=iso(check),retrieved=iso(time.time()))
        if not file.exists():
            with file.open("xb") as f:
                f.write(data)
        verify(digest(file)==source["sha256"],"archive changed")
        with proof.open("x") as f:
            json.dump(source,f)
    source=load(proof)
    verify(digest(file)==source["sha256"] and source["file"]==filename and
           max(stamp(source[k]) for k in ("modified","checksumModified"))<stamp("2026-12-13T08:00Z"),
           "bad version")
    # Exclude calibration, including the whole day before any December exposure.
    grid=read_grid("2026-11",file.read_bytes(),source)[:24*6]
    return source,grid[(grid[:,:,3]>0).all(axis=1)]


def proxy(grid,table):
    checks=[]
    for i,bars in enumerate(grid):
        for step in (0,1):
            j=90+step*30
            info=layout(bars[j-90:j])
            plan=estimate(table,info,float(bars[j-1,0]),step)
            regime=("up" if info["change90"]>35 else "down" if info["change90"]<-35 else "range")+(
                     "_fast" if info["rv"]>=40 else "_slow")
            for item,pred in zip(plan["menu"],plan["odds"],strict=True):
                result=path(bars[None,j:230,5],item,4)
                stress=path(bars[None,j:230,5],item,17)
                checks.append(dict(i=i,step=step,regime=regime,style=item["id"].split("-")[1],
                    hit=bool(result["hit"][0]),eligible=bool(result["entry"][0]>=0),
                    net=float(result["net"][0]),pressure=float(stress["net"][0]),
                    predicted=pred[9],positive=pred[9]>0,
                    positiveInBoth=all(bool(g[1] and g[1]>0) for g in pred[10:12])))
    def stats(group):
        return dict(paths=len(group),episodes=len({x["i"] for x in group}),hits=sum(x["hit"] for x in group),
                    eligible=sum(x["eligible"] for x in group),wins=sum(x["net"]>0 for x in group),
                    **{k:round(mean(x[k] for x in group),3) for k in ("predicted","net","pressure")})
    def by(key):
        g=defaultdict(list)
        for c in checks:
            g[str(c[key])].append(c)
        return {k:stats(v) for k,v in sorted(g.items())}
    return dict(**stats(checks),strata=by("regime"),style=by("style"),stage=by("step"),
        predictedPositive=by("positive"),positiveInBoth=by("positiveInBoth"),
        definition="BTCUSDT 4h UTC sessions, Nov 1-24 2026. Eight overlapping plans at two overlapping cuts. Dependent. First price crossing, subsequent acceptable 1m close proxy and marks through minute 230. Predicted and realized proxy means in bp of notional including cash. No marketability, fills, model actions, live performance or separate promotion test.")


if __name__=="__main__":
    _,_,seal=fixed(NAME)
    source,grid=monthly()
    print(json.dumps(dict(decisions=seal,source=source,reference=digest(root/"flow-history.json"),
                          missing=144-len(grid),report=proxy(grid,prior())),indent=2,allow_nan=False))
