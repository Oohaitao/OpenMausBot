"""Owner-approved development extension. Calendar, archive digests and static account binding only."""
from admission import KEY_ONLY, PRIOR, check_exclusion
from calendar_lock import build, spaced, WINDOW
from guard import ROOT, PRIVATE, load, require, iso, stamp, digest, seal, guarded
from preflight import fingerprint, revision
from quality import A, B, PLAN, BAR, FLOW, CALENDAR
from replay import ACCEPTED

ADDED = ("2026-12-03T20:00:00Z", "2026-12-04T04:00:00Z")
END = stamp(ADDED[-1])+WINDOW
SOURCE = "f7d63a0ef4"


def partition(plan):
    eligible = [w for w in plan["windows"] if not w["reasons"] and w["role"]!="development"]
    require(len(eligible)==22 and [w["start"] for w in eligible if w["role"]=="holdout"]==plan["holdout"]
            and [w["start"] for w in eligible if w["start"] in ADDED and w["role"]=="unselected"]==list(ADDED)
            and not set(ADDED) & set(plan["development"]+plan["holdout"]), "OWNER_SCOPE")
    candidates = [w["start"] for w in eligible if stamp(w["start"])>=END]
    require(len(candidates)==17 and candidates==sorted(set(candidates)), "CANDIDATE_COUNT")
    selected = spaced(len(candidates))
    chosen = [candidates[i] for i in selected]
    require(len(chosen)==12 and all(stamp(t)%WINDOW==0 and A<=stamp(t)<=B-WINDOW and
            not stamp(t)<=KEY_ONLY<stamp(t)+WINDOW for t in [*ADDED,*candidates]), "PARTITION_DRIFT")
    rows = []
    for w in eligible:
        start = w["start"]
        if start in ADDED:
            reason = "ADDITIONAL_DEVELOPMENT"
        elif start not in candidates:
            reason = "NOT_LATER_KEEP_SEALED"
        elif start in chosen:
            reason = "FORMULA_HOLDOUT"
        else:
            reason = "UNSELECTED_KEEP_SEALED"
        rows.append(dict(start=start,original=w["role"],status=reason))
    return dict(development=list(ADDED),researchEndExclusive=iso(END),M=len(candidates),N=len(chosen),
                formula="floor(i * (M - 1) / 11), i=0..11",indices=selected,holdout=chosen,windows=rows)


def register():
    scope = load(ROOT/"learning-scope.json")
    with guarded(scope["policyVersion"]) as policy:
        prior = load(ROOT/"paired-2-closed.json")
        require(build() | {"policyVersion":scope["prior"]} == PLAN and
                fingerprint("calendar.json")==CALENDAR and fingerprint("quality.json")==ACCEPTED and
                prior["stop"]=="NO_RETAINED_REVISION" and prior["eligibleDevelopmentRemaining"]==0 and
                not prior["holdoutAuthorized"] and prior["independentScore"] is None and
                prior["policyVersion"]==policy.version,"PRIOR_SCOPE")
        report=load(ROOT/"quality-rejected.json")
        check_exclusion(report,PLAN)
        partitioned=partition(PLAN)
        # Use the original private per-minute metadata. Never request an independent price.
        archive=load(PRIVATE/"metadata.json")
        require(all(len(archive[table])==43200 and digest(archive[table])==report["sources"][key]["digest"]
                    for table,key in ((BAR,"klines"),(FLOW,"flow"))),"ARCHIVE_VERSION")
        versions={}
        for t in [*ADDED,*partitioned["holdout"]]:
            start=stamp(t)
            n=(start-A)//60
            rows=[archive[k][n:n+240] for k in (BAR,FLOW)]
            require(all([r[0] for r in records]==list(range(start*1000,(start+WINDOW)*1000,60000))
                        for records in rows) and digest(rows)==report["windowDigests"][t],"ARCHIVE_WINDOW")
            versions[t]=digest(rows)
        return dict(row="P3.6-10",priorCommit=revision(SOURCE),policyVersion=policy.version,
            ownerScope="Two previously unselected development windows only. Prior holdouts never enter development. "
            "Preserve all past results, clocks, quality, scoring and gates. No independent admission here.",
            clock=PLAN["clock"],calendar=CALENDAR,quality=ACCEPTED,inventory=PRIOR,oldDevelopment=PLAN["development"],
            preserved={k:fingerprint(k) for k in ("learning-pair-1-closed.json","paired-2-closed.json",
              "memory-facts.json","memory-requests.json","management-check.json","score.py","score_reference.py")},
            **partitioned,minutesPerWindow=240,warmupMinutes=60,versions=versions,
            minimumChanged=(partitioned["N"]+4)//5,holdoutAuthorized=False,independentPricesRead=0)


if __name__=="__main__":
    result=register()
    seal(ROOT/"extension-calendar.json",result)
    print(result["development"],result["indices"],result["holdout"])
