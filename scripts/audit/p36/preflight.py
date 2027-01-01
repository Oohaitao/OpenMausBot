"""P3.6-10 metadata and evidence checks. No market-value loader, inference or release entry point."""
import json
from pathlib import Path
import re
import subprocess

from guard import ROOT, digest, guarded, iso, load, require, seal, stamp, unchanged
from quality import PLAN
from calendar_lock import build

REPO=ROOT.parents[2]
REGISTERED={
    "preferences-1":"d531ff0b77", "health-1":"49f3ec8780", "monitors-1":"71a387ef15",
    "waits-1":"3319a128b7", "plans-1":"ab37bdaf46", "plans-2":"d715c5661d",
    "timing-1":"047e3ca1ca", "plans-3":"d715c5661d", "research-1":"0f140f7313",
    "transfer-1":"28ade9e694",
}
ACCEPTED=("2468074407","310d79752e","2d51383895","18c5422119","e8fbc4db6d","84013b1e4a",
          "9e1c3f1153","a82746b7a9","63279c1bae")
LOCKS={
    "research-closed.json":"22177717aad8f8e13f1e17f1b5b7242c6c75d9c8adc8b4c1b4b4f5a02cc6ef13",
    "transfer-verdict.json":"12f3b4f637480df4dbf97b24bcb75c56974f76c77c83e9f902a2dbe0a9b25f19",
    "preflight-requests.json":"1227ccdfbfd1fbe990770c9c29d8adc87a694e91d659588c7efc5f584fc1a30d",
}


def fingerprint(name):
    return digest((ROOT/name).read_bytes())


def git(*args):
    return subprocess.check_output(["git",*args],cwd=REPO,timeout=60,stderr=subprocess.PIPE)


def revision(short):
    commit=git("rev-parse","--verify",short+"^{commit}").decode().strip()
    git("merge-base","--is-ancestor",commit,"HEAD")
    git("merge-base","--is-ancestor",commit,"origin/main")
    return commit


def history():
    """Verify each original protocol against the source tree at its own registration, not today's code."""
    checked=[]
    for name,short in REGISTERED.items():
        commit=revision(short)
        reg=name+".json"
        proof=load(ROOT/(name+"-result.json"))
        require(proof["registration"]==fingerprint(reg)==digest(git("show",commit+":scripts/audit/p36/"+reg)),
                "REGISTRATION_DRIFT")
        p=load(ROOT/reg)["plan"]
        require(p["name"]==name and p["policyVersion"]==PLAN["policyVersion"],"ACCOUNT_VERSION_DRIFT")
        for path,sig in p["files"].items():
            rel=(ROOT/path).resolve().relative_to(REPO)
            require(rel.parts[0] in ("scripts","server","shared","quant") and rel.suffix in (".ts",".json",".py"),
                    "UNKNOWN_PROTOCOL_SOURCE")
            require(digest(git("show",commit+":"+str(rel)))==sig,"ORIGINAL_VERSION_DRIFT")
        checked.append(dict(name=name,commit=commit,files=len(p["files"]),registration=proof["registration"],
                            result=fingerprint(name+"-result.json")))
    return checked


def prior_rows():
    record=[]
    plan="docs/NORTH_STAR_EXECUTION_PLAN_V3.md"
    state="docs/NORTH_STAR_EXECUTION_STATE.md"
    for num,short in enumerate(ACCEPTED,1):
        commit=revision(short)
        target=f"| ☑ | P3.6-{num:02d} |"
        rows=[line for line in (REPO/plan).read_text().splitlines() if line.startswith(target)]
        require(len(rows)==1 and rows[0].count("|")==7,"MISSING_ACCEPTANCE")
        line=rows[0]
        found=re.search(r"NORTH_STAR_EXECUTION_STATE.md#(p36-\d\d-\d\d)\)",line)
        require(found and found[1].startswith(f"p36-{num:02d}-"),"UNLINKED_ACCEPTANCE")
        ref=f'<a id="{found[1]}"></a>'
        source=git("show",commit+":"+state).decode().split(ref,1)[1].split('<a id="',1)[0].strip()
        latest=(REPO/state).read_text().split(ref,1)[1].split('<a id="',1)[0].strip()
        require(source==latest and line in git("show",commit+":"+plan).decode().splitlines()
                and {plan,state}<=set(git("diff-tree","-r","--no-commit-id","--name-only",commit).decode().splitlines()),
                "ACCEPTANCE_CHANGED")
        record.append(dict(row=f"P3.6-{num:02d}",commit=commit,reference=found[1],digest=digest(source.encode())))
    return record


def partition(plan):
    approved=load(ROOT/"quality.json")
    require(approved["calendar"]==fingerprint("calendar.json") and plan==load(ROOT/"calendar.json") and
            approved["accepted"] and approved["admittedPairs"]==43199 and approved["keysPerTable"]==43200 and
            not approved["failedAdmittedPairs"] and approved["policyVersion"]==plan["policyVersion"],"PARTITION_DRIFT")
    eligible=[stamp(x["start"]) for x in plan["windows"] if not x["reasons"]]
    trials=eligible[6:]
    m,n=plan["M"],plan["N"]
    choice=list(range(m)) if m<=12 else [i*(m-1)//11 for i in range(12)]
    require(len(trials)==m and n==min(m,12) and n>=6 and len(set(choice))==n and
            plan["development"]==list(map(iso,eligible[:6])) and
            plan["holdout"]==[iso(trials[i]) for i in choice] and
            stamp(plan["researchEndExclusive"])==eligible[5]+14400<=trials[0],"SELECTION")
    require(all(t%14400==0 and (i==0 or t>=eligible[i-1]+14400) for i,t in enumerate(eligible)) and
            all(not (t<=stamp(approved["inventoryOnly"][0])<t+14400) for t in eligible),"CONTAMINATED")
    return dict(calendar=approved["calendar"],clock=approved["clock"],quality=fingerprint("quality.json"),
                precision=approved["precision"],M=m,N=n,indices=choice,holdout=plan["holdout"],
                researchEndExclusive=plan["researchEndExclusive"],warmupMinutes=plan["warmupMinutes"],
                minutesPerWindow=plan["minutesPerWindow"],minimumChanged=(n+4)//5,
                segments=[3*i//n for i in range(n)])


def qualification(final,review,requests):
    for name,record in zip(LOCKS,(final,review,requests),strict=True):
        require(fingerprint(name)==LOCKS[name] and record==load(ROOT/name),"EVIDENCE_DRIFT")
    require(final["policyVersion"]==PLAN["policyVersion"]==requests["policyVersion"] and
            final["transfer"]==review["receipt"]==fingerprint("transfer-1-result.json") and
            final["prior"]==fingerprint("research-1-result.json") and
            final["verdict"]==fingerprint("transfer-verdict.json"),"SOURCE_DRIFT")
    methods=final["methods"]
    current=[m for m in methods if m["status"]=="available" and m["definition"]==review["source"]]
    revision=requests["controls"]["templates"]["eligibleRevision"]
    reasons=[]
    if len(current)!=1 or not review["candidate"] or review["validation"]!="support":
        reasons.append("NO_RETAINED_METHOD")
    if not revision or revision!=review["method"]:
        reasons.append("NO_FROZEN_REVISION")
    # The historical observation pair has no signed projection and cannot satisfy the paired dry run.
    if not revision or not requests["controls"]["templates"].get("pairedProjection"):
        reasons.append("NO_PAIRED_PROJECTION")
    return reasons


def require_ready(final,review,requests):
    blockers=qualification(final,review,requests)
    require(not blockers,";".join(blockers))


def collect(policy):
    account=policy.version
    require(build()|{"policyVersion":account}==PLAN,"PRIOR_TIME_INDEX_CHANGED")
    sample=partition(PLAN)
    accepted=prior_rows()
    checked=history()
    final,review,requests=(load(ROOT/f) for f in LOCKS)
    blockers=qualification(final,review,requests)
    require(blockers and final["after"]["visible"]==0 and final["denied"]==len(final["methods"])==3 and
            all(x["status"]=="suspended" for x in final["methods"]),"UNEXPECTED_METHOD_STATE")
    totals={k:sum(row[k] for row in requests["batches"]) for k in ("calls","tokens","tools","ms")}
    require(totals==dict(calls=70,tokens=320171,ms=818221,tools=17) and requests["newCalls"]==0,"USAGE_DRIFT")
    require([row["name"] for row in requests["batches"]]==list(REGISTERED),"TRIAL_ORDER")
    decisions=load(ROOT/"score-controls.json")
    require(decisions["version"]==account and decisions["newCalls"]==decisions["decisionChanges"]==0
            and decisions["missing"]==load(ROOT/"plans-3-result.json")["missing"],"WRONG_ACCOUNT_OR_OMISSION")
    templates=requests["controls"]["templates"]
    source=load(ROOT/"plans-1.json")["plan"]
    require(source["route"]==requests["route"] and source["lock"]==requests["lock"] and
            source["tools"]==["read_minutes"] and source["sources"]==["market_klines_1m","market_flow_1m"],
            "UNREGISTERED_ROUTE")
    # This is a negative preflight receipt. No inference quota is released or inherited.
    rules=dict(arms=["V0","V2","cash"],guide=templates["guide"],tools=templates["tools"],
        sources=source["sources"],model=requests["route"],binding=requests["lock"],
        V0="Current lead with correct preferences and no new method.",
        V2=None,onlyDifference="A verified, retained and frozen lead amendment.",
        timing="Independent sessions. First judgment at minute 60. Subsequent events by prior conditions, deadlines and position changes only. Seal before advancing. No inter-arm messages.",
        budget=dict(enabled=False,calls=0,tokens=0,outputReserve=source["budgetPerMode"]["output"],
                    timeoutMs=source["budgetPerMode"]["timeoutMs"]),
        failure="No candidate, no launch. No unknown retry. Keep missing, timeout, abstention, nonfill and loss in the denominator. Stop expansion on scope, policy, recurrence or budget failure. No replacement.",
        comparison="10000 per arm. Carry equity and peaks, flatten before each window ends. Adverse path. Both arms become cash in each pair with a missing answer in sensitivity only.",
        costsBpsPerSide=dict(fee=5,baseSlippage=4,conservativeSlippage=17),
        criteria="Both original and sensitivity. V2 > V0 and > cash. Two positive thirds. Conservative V2 >= 0. At least 20% of all windows with verified decision changes, counted once per window. No unresolved risk or violations.")
    artifacts=["admission-rule.json","quality-rejected.json","clock-evidence.json","contract.json",
               "preference-matrix.json","plans-3-failure.json","execution-controls.json","execution-1-incomplete.json",
               "execution-legs.json","research-controls.json","research-retirement.json","score-controls.json",*LOCKS]
    programs=["preflight.py","preflight_requests.ts","preflight_frames.py","score.py","score_reference.py",
              "score_controls.py","test_score.py","test_preflight.py","guard.py","site.ts","dialog.ts","receipt.ts",
              "replay.py","frame.py","decision.py","plans.py","plan_run.ts","settlement.py","settlement_ref.py",
              "settlement_types.py","account_risk.py","calendar_lock.py","transfer_verdict.py","research_close.ts",
              "../../../quant/investment/replay_risk.py","../../../server/agency/judgment-request.ts",
              "../../../server/agency/packet.ts","../../../server/drivers/openai-professional.ts"]
    return dict(row="P3.6-10",status="blocked",reasons=blockers,holdoutAuthorized=False,marketWindowsRead=0,
                policyVersion=account,businessDigest=unchanged(),sample=sample,protocol=rules,prior=accepted,
                registrations=checked,archivedUsage=totals,artifacts={f:fingerprint(f) for f in artifacts},
                programs={f:fingerprint(f) for f in programs})


if __name__=="__main__":
    with guarded(PLAN["policyVersion"]) as account:
        report=collect(account)
    seal(ROOT/"preflight-blocked.json",report)
    print(json.dumps({k:report[k] for k in ("status","reasons","holdoutAuthorized","marketWindowsRead")}))
