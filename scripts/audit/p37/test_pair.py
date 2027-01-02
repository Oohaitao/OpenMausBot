"""Check that only sealed rounds can be compared, without modifying original files or GBrain."""
from decimal import Decimal as D
import unittest
from access import START
from audit_gaps import boundary, inspect
from check_cash import PRIVATE
from check_decisions import barrier_check, evidence_chain
from check_estimate import DAY as DATE, assess, packet, quote, inspect as estimates
from coverage_grid import DAY, GRID, registered
from guard import guarded, load
from pair_report import action, label, one_round, evidence
from periods import crosscheck, index_steps
from practice_host import PracticeEngine
from quality import check_site
from replay import ACTIVE


class Pair(unittest.TestCase):
    def test_barrier_method_has_original_source_and_flat_repeat(self):
        chain=evidence_chain("2026-12-04")
        self.assertEqual(len(chain["mentions"]),6)
        report=barrier_check(chain)
        self.assertTrue(report["sameBarAndFlat"] and report["differentEarlierEquity"])
        self.assertLess(report["roomFromClosePct"],report["approximateRoundTripPct"])
        self.assertTrue(report["repeatStillFlatAtPrimaryExit"])
        self.assertLess(report["primaryNetPct"],0)
        with self.assertRaisesRegex(ValueError,"MISSING_BARRIER_LINK"):
            barrier_check({**chain,"sources":[]})

    def test_new_risk_lesson_is_distinct_from_changed_decision(self):
        with guarded(load(GRID)["policy"]) as policy:
            pair=estimates(policy)
        self.assertTrue(pair["reuse"]["samePlan"] and pair["reuse"]["sameFill"])
        self.assertEqual([r["action"] for r in pair["reuse"]["followUp"]],["hold","exit"])
        self.assertEqual(pair["sameTime"]["at"],pair["source"]["at"])
        self.assertFalse(pair["sameTime"]["retrieval"])
        self.assertEqual(pair["sameTime"]["attribution"],"unverified")
        self.assertEqual(pair["mentions"][0]["estimate"],pair["reuse"]["repeatQuote"])

    def test_complete_patrol_evidence_and_exclusions(self):
        date="2026-12-02"
        with registered():
            proof,_=evidence(date)
            methods={}
            branches=[index_steps(date,one_round(date,n),n,methods) for n in (1,2)]
            rows,slots=crosscheck(date,proof,branches)
            self.assertEqual(sum(s[0] for s in slots),1440)
            self.assertEqual(len(rows),96)
            self.assertEqual(sum(s[1] for s in slots),96)
            self.assertEqual([sum(s[k] for s in slots) for k in (2,3)],[154,146])
            self.assertEqual(set(methods),{proof["primary"]["lesson"]})
            with self.assertRaisesRegex(ValueError,"DECISION_OMISSION"):
                crosscheck(date,{**proof,"pairs":proof["pairs"][:-1]},branches)
            with self.assertRaisesRegex(ValueError,"DUPLICATED_EVENT"):
                crosscheck(date,{**proof,"pairs":proof["pairs"]+proof["pairs"][-1:]},branches)

    def test_excluded_interval_uses_no_preceding_positions_or_answers(self):
        with registered():
            item=next(inspect())
        self.assertEqual(item["day"],DATE)
        self.assertEqual(sum(item["excluded"].values()),480)
        self.assertTrue(item["position"] and item["stop"] and item["feesUnresolved"])
        root=PRIVATE/f"daily-1-{DATE}-r1"
        left,right=(load(p) for p in sorted(root.glob("[0-9]*.json")))
        start=right["path"]["start"]
        before=left["path"]["finalState"]
        origin=right["path"]["initialState"]
        request=load(PRIVATE/(root.name+"-d"+str(right["begin"])+"-0")/"call-0.request")
        boundary(origin,request,start)
        with self.assertRaisesRegex(ValueError,"IMPUTED_CARRY"):
            boundary(before,request,start)
        with self.assertRaisesRegex(ValueError,"CROSS_GAP_PACKET"):
            boundary(origin,request,left["path"]["end"])

    def test_original_loss_quote_and_post_fill_correction(self):
        first=one_round(DATE,1)
        submit,hold=first["decisions"][135:137]
        plan,entry=submit["result"]["events"]
        _,_,snapshot=packet(1,136,submit)
        equity=D(snapshot["replay"]["cash"])
        worst=quote(submit["result"]["decision"]["change"],r"or ([\d.]+) USDT")
        actual=quote(hold["result"]["decision"]["counter"],r"remains ([\d.]+) USDT")
        with guarded() as policy:
            a=assess(policy,plan["plan"],D(plan["plan"]["worst"]),equity,worst)
            b=assess(policy,plan["plan"],D(entry["entry"]),equity,actual)
        self.assertTrue(a["quantAccepted"] and b["quantAccepted"])
        self.assertLess(a["feeIncludedPct"],a["withExitSlippagePct"])
        self.assertAlmostEqual(a["relativeQuoteErrorPct"],-50.033915,5)
        self.assertAlmostEqual(b["relativeQuoteErrorPct"],0.001022,5)

    def test_comparison_not_available_from_a_prefix(self):
        with registered(),guarded() as policy:
            check_site()
            token=ACTIVE.set(True)
            try:
                h=PracticeEngine(policy)
                p=h.open(START,START+DAY)
                for i in range(10):
                    path=PRIVATE/f"daily-1-2026-12-02-r1-d{i}"/"decision.json"
                    item=load(path)
                    out=h.handle("answer",event=p["event"]["id"],asOf=p["now"],**item["data"])
                    self.assertEqual(out["result"],item["result"])
                    self.assertTrue(action(item))
                    p=out["point"]
                with self.assertRaisesRegex(ValueError,"UNSEALED_INTERVAL"):
                    h.open(START,START+DAY,resume=True)
                for op in ("review","reviewTool"):
                    with self.assertRaisesRegex(ValueError,"REVIEW_NOT_CLOSED"):
                        h.handle(op,day=START)
                with self.assertRaisesRegex(ValueError,"INCOMPLETE_INTERVAL"):
                    h.handle("finish",asOf=p["now"])
                self.assertEqual(label(p["now"]),"01:30")
                self.assertIsNone(h.main)
            finally:
                ACTIVE.reset(token)
