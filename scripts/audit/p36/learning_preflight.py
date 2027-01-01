"""Verify past evidence separately from current settings. No model or independent price reader."""
from guard import ROOT, load, require, seal, digest
from preflight import history, prior_rows, partition, PLAN, qualification, LOCKS, fingerprint
from replay import replay_guard
from clock_check import check
from calendar_lock import build
from learning_verify import formation


def controls():
    with replay_guard(learning=True) as policy:
        registered=load(ROOT/"learning-1.json")["plan"]
        scope=load(ROOT/"learning-scope.json")
        require(registered["policyVersion"]==policy.version==scope["policyVersion"] and
                all(fingerprint(k)==sig for k,sig in registered["files"].items()),"INPUT_CHANGED")
        old=load(ROOT/"clock-evidence.json")
        require(check()==old and old["policyVersion"]==scope["prior"],"MARKET_OR_CLOCK_DRIFT")
        require(build()|{"policyVersion":scope["prior"]}==PLAN,"CALENDAR_DRIFT")
        part=partition(PLAN)
        past=history()
        proof=prior_rows()
        historical=qualification(*(load(ROOT/file) for file in LOCKS))
        require(len(historical)==3,"RETIREMENT_DRIFT")
        regression=load(ROOT/"learning-regression.json")
        archive=load(ROOT/"preflight-requests.json")
        require(regression["policyVersion"]==policy.version and regression["newCalls"]==0 and
                regression["lock"]==registered["lock"] and regression["route"]==registered["route"] and
                regression["prefixes"]==archive["prefixes"],"REGRESSION_VERSION")
        for before,after in zip(archive["batches"],regression["batches"],strict=True):
            require(all(before[k]==after[k] for k in ("name","calls","tokens","tools","ms")),"RECEIPT_DRIFT")
        a,b=archive["controls"],regression["controls"]
        require(all(a[k]==b[k] for k in ("health","monitors","wait")) and all(
            a["preferences"][k]==b["preferences"][k] for k in ("requests","switches","negatives")) and
            a["templates"]["comparisonRejects"]==b["templates"]["comparisonRejects"],"CONTROL_DRIFT")
        require(formation()==load(ROOT/"learning-1-check.json"),"UNVERIFIED_FORMATION")
        return dict(row="P3.6-10",scope="Development control checks only",policyVersion=policy.version,
                    priorRows=digest(proof),priorFileCount=sum(x["files"] for x in past),
                    historicalBlockers=historical,clock=fingerprint("clock-evidence.json"),
                    regression=fingerprint("learning-regression.json"),formation=fingerprint("learning-1-check.json"),
                    calendar=part["calendar"],M=part["M"],N=part["N"],minimumChanged=part["minimumChanged"],
                    holdoutAuthorized=False,independentPricesRead=0,newCalls=0)


if __name__=="__main__":
    result=controls()
    seal(ROOT/"learning-controls.json",result)
    print(result["priorFileCount"],result["N"],result["minimumChanged"])
