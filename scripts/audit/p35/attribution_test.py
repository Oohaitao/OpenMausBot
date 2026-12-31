"""Regression checks on the fixed P3.5-05 diagnosis."""
import unittest
from decimal import Decimal as D
from attribution import (screen, sign_group, windows, offers, proposals, labels, root,
                         attributed, load, validate, scope, check_seals, build_b)


class AttributionTest(unittest.TestCase):
    def test_predeclared_inputs(self):
        check_seals()
        self.assertEqual(len(windows()),12)
        self.assertEqual(sum(map(len,offers().values())),26)
        self.assertEqual(len(proposals()),7)

    def test_screen_only_uses_decision_frames(self):
        rows=windows()
        self.assertEqual([screen(w["market"]) for w in rows],
            [None,(0,1),(1,-1),None,None,(2,1),None,(1,-1),None,(2,1),(1,1),None])
        self.assertIsNone(screen([dict(close=100,priorLow=90,priorHigh=100,buyer=.6,volumeMultiple=2)]*4))
        self.assertIsNone(screen([dict(close=101,priorLow=90,priorHigh=100,buyer=.55,volumeMultiple=2)]*4))
        self.assertIsNone(screen([dict(close=101,priorLow=90,priorHigh=100,buyer=.60,volumeMultiple=1)]*4))
        self.assertIsNone(screen([dict(close=89,priorLow=90,priorHigh=100,buyer=.45,volumeMultiple=2)]*4))

    def test_not_filled_missing_and_failed_are_separate(self):
        def r(net,opened=True):return {"net_bps":net,"fills":[{}] if opened else []}
        self.assertEqual(sign_group([r("2"),r(None)]),"unresolved")
        self.assertEqual(sign_group([r("1"),r("-1")]),"mixed")
        self.assertEqual(sign_group([r("1"),r("0",False)]),"mixed")
        self.assertEqual(sign_group([r("0",False)]),"no_execution")
        self.assertEqual(sign_group([r("1"),r("2")]),"possible_cost")
        self.assertEqual(sign_group([r("-1"),r("-2")]),"possible_avoidance")

    def test_anchor_versions_and_common_clock(self):
        group=offers()["W03"]
        for i in (0,1):
            row=group[i]
            early,later,gate=[build_b(row,name) for name in ("now","later","confirm")]
            self.assertIsNone(early.plan.trigger)
            self.assertEqual(later.plan.start-early.plan.start,900)
            self.assertTrue(gate.plan.trigger.factors)
            self.assertEqual(len({e.exit_at for e in [early,later,gate]}),1)
            for e in (early,later,gate):
                b=row["result"][0]
                t=b["terms"]
                self.assertEqual(e.plan.idea,b["id"])
                self.assertEqual(e.plan.version,i+1)
                self.assertEqual(e.plan.until,t["until"])
                self.assertEqual(e.plan.limit,t["entry"])
                self.assertEqual(e.plan.stop,t["stop"])
                self.assertEqual(e.plan.take,t["target"])
                self.assertLessEqual(abs(e.plan.target)*e.plan.limit,D(str(t["weight"]))*10000)

    def test_published_trace_when_present(self):
        file=root/"attribution-results.json"
        if not file.exists():
            self.skipTest("post-evaluation regression")
        data=load(file)
        validate(data)
        self.assertEqual(len(labels),8)
        self.assertEqual(set(data["channels"]),set(labels))
        self.assertEqual(data["scope"],scope)
        for x in data["B"]:
            self.assertEqual(set(x["branches"]),{"now","later","confirm"})
            for name,arm in x["branches"].items():
                self.assertEqual(len(arm["scenarios"]),3)
                for scenario,r in arm["scenarios"].items():
                    self.assertEqual(set(r["breakdown"]),set(labels))
                    self.assertEqual(r["breakdown"],attributed(r["path"],x["sign"],x["origin"]["choice"],x["missing"]))

    def test_both_signs_and_preflight_rejections(self):
        d=load(root/"attribution-results.json")
        paths={(b["window"],b["origin"]["version"]):b["branches"] for b in d["B"]}
        self.assertEqual(paths["W03",2]["now"]["comparison"],"possible_cost")
        self.assertEqual(paths["W09",1]["now"]["comparison"],"possible_avoidance")
        self.assertEqual(paths["W03",1]["now"]["comparison"],"no_execution")
        self.assertTrue(all(x["confirm"]["comparison"]=="no_execution" for x in paths.values()))
        self.assertEqual(len(d["invalidAdmissionsRemoved"]),4)
        costs=paths["W07",1]["now"]["scenarios"]["base"]["breakdown"]["market_cost"]
        self.assertTrue(costs["reversedByCosts"])
        self.assertEqual([v["version"] for v in d["historical"] if v["result"]=="REJECTED"],[370,374,376,386])
        for r in d["C"]:
            if "path" not in r:continue
            self.assertEqual(r["original"][r["step"]]["action"],"wait")
            for item in r["path"]["scenarios"].values():
                p=item["path"]
                self.assertEqual(D(p["mid_pnl"])-sum(D(p[k]) for k in ("spread","slippage","fees","funding")),
                                 D(p["net_bps"]))
