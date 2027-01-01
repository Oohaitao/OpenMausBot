"""Regress the actual published development results. No inference or independent reads."""
from copy import deepcopy
from decimal import Decimal as D
import unittest

from extension_evidence import audit, cost_account, totals
from extension_management import audit as management
from guard import ROOT,load
from preflight import fingerprint


class EvidenceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.windows=[n for n in (1,2) if (ROOT/f"extension-{n}-evidence.json").exists()]
        if not cls.windows:
            raise ValueError("DEVELOPMENT_EVIDENCE_MISSING")

    def test_rejects_non_development_before_loading(self):
        for n in (0,3,True,False,1.0,"2",None):
            with self.assertRaisesRegex(ValueError,"DEVELOPMENT_ONLY"):
                audit(n)

    def test_reports_and_closed_paths(self):
        for n in self.windows:
            name=f"extension-{n}"
            result=load(ROOT/(name+"-evidence.json"))
            self.assertIsNone(result["independentScore"])
            self.assertFalse(result["holdoutAuthorized"])
            self.assertEqual(len(result["checks"]),n)
            self.assertEqual(result["developmentRemaining"],2-n)
            self.assertEqual(result["minimumChanged"],3)
            self.assertEqual(result["independentWindows"],12)
            self.assertEqual(result["registration"],fingerprint("extension-pair.json"))
            row=result["checks"][-1]
            self.assertEqual(row["verdict"],fingerprint(name+"-verdict.json"))
            verified=totals(load(ROOT/(name+"-verdict.json")),load(ROOT/(name+"-check.json")))
            self.assertEqual(verified,{k:row[k] for k in verified})
            self.assertEqual(row["management"],management(n-1))
            for arm in ("v0","v2"):
                checks=row["management"][arm]
                data=row[arm]
                for cost,values in data["outcome"].items():
                    self.assertEqual(len(checks["entries"][cost]),values["fills"])
                    items=checks["fills"][cost]
                    self.assertEqual(len(items),values["fills"])
                    self.assertEqual(sum(D(f["netPct"]) for f in items),D(values["netPct"]))
                    for f in items:
                        self.assertEqual(D(f["priceMovePct"])-D(f["slippagePct"])-D(f["feePct"]),D(f["netPct"]))
                    for entry in checks["entries"][cost]:
                        self.assertEqual(entry["passed"],["worst","fill"])
                        self.assertLessEqual(entry["minute"],entry["entryMinute"])
                self.assertGreaterEqual(checks["requestMemory"]["reference"]["requests"],data["decisions"])
                self.assertGreaterEqual(checks["requestMemory"]["final"]["requests"],data["decisions"])
                self.assertEqual(len(checks["exitReviews"]),data["actions"].get("exit",0))
                source=load(ROOT/(name+"-check.json"))[arm]
                for cost in ("base","conservative"):
                    for item in source[cost]["exitChecks"]:
                        cmd,=[c for c in checks["comparisons"] if c["minute"]==item["minute"]
                              and c["cost"]==cost and c["action"]=="exit"]
                        self.assertEqual(cmd["prior"]["reason"],item["priorExit"])
                        self.assertEqual(D(cmd["chosenMinusPriorPp"]),-D(item["holdingMinusActualPp"]))
            if n==2:
                first=load(ROOT/"extension-1-evidence.json")
                self.assertEqual(first["checks"],result["checks"][:1])
                self.assertEqual(first["nextPairedWindow"],2)
                self.assertIsNone(result["nextPairedWindow"])

    def test_rejects_misattribution_and_return_drift(self):
        v=load(ROOT/"extension-1-verdict.json")
        original=load(ROOT/"extension-1-check.json")
        for change in (dict(index=2),dict(holdoutAuthorized=True),dict(firstLinked=10000)):
            with self.assertRaisesRegex(ValueError,"INCONSISTENT_REVIEW"):
                totals(v|change,original)
        for target,error in (("links","UNDECLARED_REVISION"),("status","DECISION_COUNT"),
                             ("base","CLOSED_NET"),("deltaPp","RETURN_DRIFT")):
            bad=deepcopy(original)
            if target=="links":
                bad["v0"]["links"][0]["linked"]=True
            elif target=="status":
                bad["v2"]["status"]={"other":bad["v2"]["decisions"]}
            elif target=="base":
                bad["v0"]["base"]["netPct"]="99999"
            else:
                bad["deltaPp"]["base"]="99999"
            with self.assertRaisesRegex(ValueError,error):
                totals(v,bad)

    def test_complete_cost_and_no_duplicate_claims(self):
        folders=["extension-proposal"]
        source=load(ROOT/"extension-proposal-check.json")
        expected={k:source[k] for k in ("calls","ms","tools","tokens")}
        for n in self.windows:
            name=f"extension-{n}"
            folders.extend(name+"-"+k for k in ("v0-ref","v2-ref","v0","v2","judge"))
            result=load(ROOT/(name+"-evidence.json"))
            for key in expected:
                expected[key]+=result["checks"][-1]["confirmed"][key]
            self.assertEqual(result["costIncludingFormation"],cost_account(folders,expected))
        with self.assertRaisesRegex(ValueError,"REUSED_OR_FAILED_CALL"):
            cost_account(folders+folders[:1],expected)
        with self.assertRaisesRegex(ValueError,"INCOMPLETE_COST_ACCOUNT"):
            cost_account(folders,expected|dict(calls=0))
