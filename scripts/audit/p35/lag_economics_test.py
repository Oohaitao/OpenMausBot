"""Minute proxies on already exposed archives only. Test an independent scalar calculation."""
import unittest
import numpy as np

from conditional_odds import calendar_group
from lag_economics import evaluate, report, cohort, assumptions


def individual(b,side,mode,slip):
    # Distances are measured in bp against the unadjusted entry proxy.
    sign=1 if side=="long" else -1
    anchor=b[74,5] if mode=="now" else (max(b[60:75,1]) if sign>0 else min(b[60:75,2]))
    tolerance=22 if mode=="now" else 4 if mode=="range" else (22 if sign>0 else 21)
    stop=round(anchor*(1-sign*.007),1)
    take=round(anchor*(1+sign*.011),1)
    limit=round(anchor*(1+sign*tolerance*.0001),1)
    def state(price):
        return (price-stop)*sign<=0 or (price-take)*sign>=0
    hit=78 if mode=="now" else 0
    if not hit:
        for m in range(81,118,3):
            px=b[m-1,5]
            if state(px):
                break
            v=sum(b[m-3:m,3])
            buy=sum(b[m-3:m,4])
            if ((px-anchor)*sign>0 and v*20>sum(b[m-63:m-3,3]) and
                    (buy/v-(.55 if sign>0 else .45))*sign>0):
                hit=m
                break
    for at in ([hit+1,hit+2] if hit else []):
        px=b[at-1,5]
        entry=px*(1+sign*slip/10000)
        if state(px) or state(entry) or (entry-limit)*sign>0:
            continue
        for leave in range(at+1,231):
            raw=b[leave-1,5]
            if state(raw) or leave==230:
                exit_px=raw*(1-sign*slip/10000)
                net=((exit_px-entry)*sign-(entry+exit_px)*.0005)*10000/px
                return hit,at,leave,net
    return hit,0,0,0


class Costs(unittest.TestCase):
    def test_only_old_cohorts_can_be_used(self):
        for name in ["prospect-1","2026-12","2027-01"]:
            with self.assertRaises(ValueError):
                cohort(name)
        self.assertEqual(assumptions()["cut"],75)

    def test_compare_each_protection_fee_and_event_on_actual_rows(self):
        data=calendar_group(["2025-03"])
        for side in ["long","short"]:
            for mode in ["now","range","calibrated"]:
                for slip in [4,17]:
                    x=evaluate(data,side,mode,slip)
                    for i,b in enumerate(data):
                        hit,at,end,net=individual(b,side,mode,slip)
                        self.assertEqual((hit,at,end),(x["hit"][i],x["open"][i],x["end"][i]))
                        self.assertAlmostEqual(net,x["net"][i],places=7)
                    np.testing.assert_allclose(x["net"],x["gross"]-x["fees"]-x["slip"],atol=1e-8)
                    self.assertTrue((x["net"][x["open"]==0]==0).all())

    def test_improved_quote_access_does_not_imply_better_prices(self):
        data=calendar_group(["2025-05"])
        r=report(data)
        self.assertEqual(r["sessions"],186)
        for s in ("long","short"):
            for label in ("base","pressure"):
                q=r[s][label]
                self.assertEqual(q["range"]["hits"],q["calibrated"]["hits"])
                self.assertGreaterEqual(q["calibrated"]["entries"],q["range"]["entries"])
                self.assertEqual(q["added"]["n"],q["calibrated"]["entries"]-q["range"]["entries"])
                self.assertAlmostEqual(q["deltaAll"],q["calibrated"]["allMean"]-q["range"]["allMean"],places=4)
