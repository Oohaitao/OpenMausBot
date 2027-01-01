"""P3.6-01 owner amendment. One pre-excluded key remains visible to inventory only."""
from collections import Counter

from guard import ROOT, digest, guarded, iso, load, require, seal, stamp
from quality import (A, B, BAR, FLOW, CALENDAR, PLAN, PRECISION, CHECKS, check_grid, check_site,
                     conflicts, metadata, quality_flags, receipt_issues, verify_binding, validate_counts)
from quality_counter import independent

RULE = load(ROOT/"admission-rule.json")
KEY_ONLY = stamp("2026-12-26T11:50:00Z")
PRIOR = "0970fdb85fe457db58dc037ea97d9b4659f80968ab09ea61cbc5cf43b4bf9441"


def usable_key(t):
    return type(t) is int and A <= t < B and t % 60 == 0 and t != KEY_ONLY


def check_exclusion(report, plan):
    require(RULE["rejectedReport"] == PRIOR == digest((ROOT/"quality-rejected.json").read_bytes())
            and report == load(ROOT/"quality-rejected.json"), "REJECTION_DRIFT")
    require(stamp(RULE["keyOnly"]) == KEY_ONLY and RULE["requiredPairs"] == 43199, "ADMISSION_RULE_DRIFT")
    affected = [w for w in plan["windows"] if stamp(w["start"]) <= KEY_ONLY < stamp(w["start"])+14400]
    require(len(affected) == 1 and affected[0]["role"] == "excluded" and affected[0]["reasons"]
            and affected[0]["start"] not in plan["development"] + plan["holdout"], "NOT_PRE_EXCLUDED")
    failed = report["receiptFailures"]
    require(len(failed) == 2 and {r["table"] for r in failed} == {BAR, FLOW}
            and all(stamp(r["minute"]) == KEY_ONLY and r["reasons"] == ["early"]
                    and RULE["originals"][r["table"]] == r["rowDigest"] for r in failed), "UNEXPECTED_FAILURE")
    totals = report["totals"]
    require(totals["early"] == 2 and totals["closedKlines"] == totals["closedFlow"] ==
            totals["closedPairs"] == RULE["requiredPairs"], "ADDITIONAL_INVALID_MINUTE")
    # Original key coverage stays at 43,200. The two receipts above are the only exception.
    validate_counts({**totals, "early": 0})


def verify_inventory(report):
    for table, key in [(BAR, "klines"), (FLOW, "flow")]:
        rows = metadata(table, A, B)
        check_grid((r[0] for r in rows), A, B)
        require(digest(rows) == report["sources"][key]["digest"], "FROZEN_SOURCE_CHANGED")
        raw = conflicts(table)
        require(len(raw) == len(rows) and all(q == (r[0], 1, 1, 1, 1, r[1])
                for r, q in zip(rows, raw)), "NEW_OR_CONFLICTING_VERSION")
        for t, ver, receipt, closed, proof in rows:
            issues = receipt_issues(t, ver, receipt, closed)
            if t == KEY_ONLY * 1000:
                require(issues == ["early"] and proof == RULE["originals"][table], "WRONG_EXCLUDED_ROW")
            else:
                require(not issues, "ADDITIONAL_INVALID_MINUTE")


def certify():
    check_site()
    report = load(ROOT/"quality-rejected.json")
    check_exclusion(report, PLAN)
    verify_inventory(report)
    times = [t for t in range(A, B, 60) if usable_key(t)]
    rows = quality_flags(admitted_only=True)
    require(len(times) == RULE["requiredPairs"] and [row[0] for row in rows] == [t*1000 for t in times]
            and all(not any(row[1:]) for row in rows), "INVALID_ADMITTED_PAIR")
    days = Counter(iso(t)[:10] for t in times)
    require(independent(admitted_only=True) == {day: [n]*4 + [0]*len(CHECKS) for day, n in days.items()},
            "INDEPENDENT_VERIFICATION_FAILED")
    verify_inventory(report)
    return dict(accepted=True, row=RULE["row"], originalReport=PRIOR, rule=digest((ROOT/"admission-rule.json").read_bytes()),
                clock=PLAN["clock"], calendar=CALENDAR, precision=PRECISION, policyVersion=PLAN["policyVersion"],
                keysPerTable=(B-A)//60, inventoryOnly=[iso(KEY_ONLY)], admittedPairs=len(times),
                failedAdmittedPairs=0, dailyAdmitted=days, development=len(PLAN["development"]), M=PLAN["M"], N=PLAN["N"],
                rawSources=report["sources"], independent="Physical inventory, exact closure and numeric checks match")


def main():
    import account_risk
    with guarded(PLAN["policyVersion"]) as policy:
        verify_binding(policy, account_risk.verify_paused(policy))
        account_risk.main()
        result = certify()
        account_risk.main()
    seal(ROOT/"quality.json", result)
    print("Verified all 43,200 keys and 43,199 admitted pairs. One excluded minute is inventory only.")


if __name__ == "__main__":
    main()
