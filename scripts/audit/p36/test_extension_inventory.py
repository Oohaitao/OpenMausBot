from unittest import TestCase
from extension_inventory import folders,inventory,usage
from extension_protection import audit,explain
from extension_tape import admitted,load_window,STARTS
from guard import PRIVATE,ROOT,guarded,load


class InventoryTests(TestCase):
    def test_first_seven_windows_include_the_unknown_but_no_imputed_call(self):
        report=inventory(1)
        self.assertEqual(report["decisions"],189)
        self.assertEqual(report["baseEntries"],16)
        self.assertEqual(report["worstAndFillChecks"],32)
        self.assertEqual(report["manualExitVsStandingProtection"],dict(better=7,worse=3,unknown=1))
        self.assertEqual(report["provider"]["unconfirmed"],1)
        self.assertEqual(report["provider"]["confirmed"],
                         dict(calls=312,tokens=1794055,tools=86,ms=4117874))
        self.assertEqual(report["latestTrigger"]["offeredDecisions"],19)
        self.assertEqual(report["latestTrigger"]["validRisingCloseShortReferences"],0)
        self.assertIsNone(report["independentScore"])
        self.assertFalse(report["holdoutAuthorized"])

    def test_no_reuse_of_claims_or_loss_of_known_interruption(self):
        names=folders(1)[0]
        expected=load(ROOT/"learning-pair-1-closed.json")["confirmedIncludingFormation"]
        with self.assertRaisesRegex(ValueError,"UNKNOWN_DRIFT"):
            usage([names],[expected],None)
        with self.assertRaisesRegex(ValueError,"RECEIPT_DRIFT"):
            usage([names,names],[expected,expected],None)
        with self.assertRaisesRegex(ValueError,"TOTAL_DRIFT"):
            usage([names],[expected|dict(calls=0)],None)

    def test_approved_scope_only(self):
        for n in (0,3,True,1.0,"1",12):
            with self.assertRaisesRegex(ValueError,"DEVELOPMENT_ONLY"):
                inventory(n)
        first=folders(1)
        second=folders(2)
        self.assertEqual(first[:2],second[:2])
        self.assertEqual(first[-1],second[-1][:-5])
        self.assertEqual(len(set(sum(second,[]))),sum(len(x) for x in second))

    def test_all_attempts_preserve_failure_and_no_independent_score(self):
        r=inventory(2)
        self.assertEqual(r,load(ROOT/"extension-inventory.json"))
        self.assertEqual((r["decisions"],r["baseEntries"],r["worstAndFillChecks"]),(212,18,36))
        self.assertEqual(r["manualExitVsStandingProtection"],dict(better=8,worse=3,unknown=1))
        self.assertEqual((r["provider"]["confirmed"]["calls"],r["provider"]["unconfirmed"]),(369,1))
        self.assertEqual(r["latestTrigger"],dict(offeredDecisions=29,validRisingCloseShortReferences=0,
                         exactChanges=0,reviewOutcomes=["NO_RETAINED_REVISION"]*2))
        self.assertFalse(r["holdoutAuthorized"])
        self.assertIsNone(r["independentScore"])
        self.assertEqual(r["developmentRemaining"],0)

    def test_distinguishes_initial_protection_review_and_net_exit(self):
        proof=audit()
        self.assertEqual(proof,load(ROOT/"extension-protection.json"))
        trades=[t for r in proof["records"] for t in r["entries"]]
        self.assertEqual(len(trades),5)
        self.assertEqual([e["reason"] for e in trades],["exit"]*3+["stop","exit"])
        self.assertEqual([e["tightenedStopPct"] for e in trades if "tightenedStopPct" in e],["5.6379"])
        self.assertEqual(trades[-1]["initialStopPct"],"21.7452")
        self.assertIsNone(trades[-1]["initialTakePct"])
        self.assertEqual(trades[-1]["reviewLevelPct"],"4.0854")
        self.assertEqual(trades[-1]["realizedNetPct"],"-6.2760")
        # Check only completed bars available at this exit, not the subsequent stop path.
        with admitted(1):
            n=trades[-1]["closed"]
            last=load_window(STARTS[1]).rows[n-6:n]
            self.assertEqual(len(last),6)
            self.assertTrue(all(r.delta>0 for r in last))
            self.assertGreater(last[-1].close,max(r.high for r in last[:-1]))

    def test_missing_review_or_fees_cannot_pass(self):
        report=load(ROOT/"extension-2-evidence.json")
        data=report["checks"][1]["management"]["v2"]
        record=load(PRIVATE/"extension-2-session"/"paths.json")["revised"]
        with guarded(report["policyVersion"]) as policy:
            wake,=data["exitReviews"]
            with self.assertRaisesRegex(ValueError,"REVIEW_NOT_MET"):
                explain(record,data|dict(exitReviews=[wake|dict(conditionMet=False)]),policy.limits)
            next(e for e in record["events"] if e["type"]=="entered")["fee"]="0"
            with self.assertRaisesRegex(ValueError,"EXIT_RECONCILIATION"):
                explain(record,data,policy.limits)
