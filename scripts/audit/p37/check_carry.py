"""Verify the signed protection as a mechanical alternative, never a second lead decision.
Only the original entry remains. Do not sign holds or assume the lead actually held.
"""
from check_cash import PRIVATE, Q, RATE, SLIP
from access import HERE, START, CADENCE
from clock_host import Engine
from coverage_grid import DAY, registered
from guard import digest, guarded, load, require, seal
from quality import check_site
from replay import ACTIVE


def only_protection(b, through):
    observed=[]
    while b.now<through:
        require(b.event and b.position and not b.pending and b.event["at"]==b.now, "LOST_PROTECTION")
        observed.append(b.event.copy())
        # No further instructions. The already signed protection still executes.
        b.event=None
        b.advance(b.alarm)
    return observed


def run():
    plan=load(HERE/"clock-probe.json")
    midnight=START+DAY
    with registered(),guarded(plan["policy"]) as policy:
        check_site()
        token=ACTIVE.set(True)
        try:
            engine=Engine(policy)
            p=engine.open(**plan["ranges"][0])
            for i in range(3):
                original=load(PRIVATE/(plan["name"]+"-d"+str(i))/"decision.json")
                rebuilt=engine.handle("answer",asOf=p["now"],event=p["event"]["id"],**original["data"])
                require(rebuilt["result"]==original["result"],"CHANGED_ORIGINAL")
                p=rebuilt["point"]
            b=engine.b
            require(b.position and b.now<midnight,"NO_ORIGINAL_POSITION")
            entered=b.position.copy()
            basis=b.boundary()
            ticks=only_protection(b,midnight)
            first=engine.finish()
            p=engine.open(**plan["ranges"][1])
            require(first["final"]==p["initial"] and first["finalState"]==engine.b.initial_state and
                    entered==engine.b.position and p["replay"]["originalThesis"],"BROKEN_PROTECTION")
            ticks+=only_protection(engine.b,midnight+3600)
            second=engine.finish()
            require([e["type"] for e in first["events"]]==["submitted","entered"] and not second["events"]
                    and first["fundingUnknownAt"]==[midnight] and not second["fundingUnknownAt"],"UNEXPECTED_EVENT")
            # Check the entry and the entire counterfactual, independent of the session's cash arithmetic.
            amount=Q(entered["qty"])
            stop=Q(entered["stop"])
            paid=Q(entered["entry"])
            open_bar=next(m for m in b.tape.rows if m.t==entered["opened"])
            require(paid==Q(open_bar.open)*(1+SLIP if amount>0 else 1-SLIP),"ENTRY_MISMATCH")
            start=Q(first["initialState"]["cash"])-abs(amount)*paid*RATE
            source={m.t:m for m in engine.main.tape.rows}
            checked=0
            for at,mark,held in first["marks"]+second["marks"]:
                if at<=entered["opened"]:
                    continue
                bar=source[at-60]
                near=bar.low if amount>0 else bar.high
                require(held and (Q(near)-stop)*amount>0 and
                        Q(mark)==start+amount*(Q(bar.close)-paid),"UNPROTECTED_OR_MISPRICED")
                checked+=1
            require([r["at"] for r in ticks if r["patrol"]]==list(range(
                (entered["opened"]//CADENCE+1)*CADENCE,midnight+3600,CADENCE)),"MISSING_REVIEW")
            return dict(scope="Mechanics only. Original entry and protection, no later instructions. No lead credit.",
                original=original["data"]["receipt"],throughDecision=basis,verifiedHoldingMinutes=checked,
                midnight=first["final"],protected=True,unpricedFunding=1,
                newInstructions=0,additionalCalls=0,first=digest(first),second=digest(second))
        finally:
            ACTIVE.reset(token)


if __name__=="__main__":
    out=run()
    seal(HERE/"clock-carry.json",out)
    print(out)
