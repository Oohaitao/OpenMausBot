"""No study window. Check sampled close proxy rules and prior data only."""
import unittest
import numpy as np
from conditional_odds import layout, path, evaluate, tickets, curves, calendar_group, months
from advance import build


def test_plan(sign=1,kind="pull"):
    return {"side":"long" if sign>0 else "short","price":0 if kind=="now" else 10000-sign*40,
            "direction":"now" if kind=="now" else "below" if sign>0 else "above",
            "limit":10000-sign*(30 if kind!="now" else -20),"stop":10000-sign*90,
            "take":10000+sign*100,"life":3 if kind=="now" else 60}


class ConditionalOdds(unittest.TestCase):
    def test_touch_is_not_enough_and_late_or_unmarketable_is_cash(self):
        for sign in (1,-1):
            xs=np.ones((5,140))*10000
            xs[0,2]=10000-sign*40
            xs[1,2]=10000-sign*41
            xs[2,3:5]=10000-sign*91
            xs[3,61:]=10000-sign*50
            xs[4,2:6]=10000-sign*41
            xs[4,6]=10000+sign*125
            a=path(xs,test_plan(sign),4)
            self.assertEqual(a["hit"].tolist(),[False,True,False,True,True])
            self.assertEqual(a["entry"].tolist(),[-1,-1,-1,-1,3])
            self.assertEqual(a["exit"].tolist(),[-1,-1,-1,-1,6])
            self.assertAlmostEqual(a["net"][4],(125+41)*10000/(10000-sign*41)-18)
            self.assertEqual(a["kind"].tolist(),["cash","cash","cash","cash","take"])
            self.assertEqual(a["net"][:4].tolist(),[0]*4)
            stress=path(xs,test_plan(sign),17)
            self.assertFalse((stress["entry"]>=0).any())

    def test_lag_skip_gap_actual_stop_and_time_cost(self):
        xs=np.ones((4,110))*10000
        xs[:,0]=10300
        xs[1,3:]=9850
        xs[2,2:5]=10025
        xs[3,2:5]=9900
        a=path(xs,test_plan(1,"now"),4)
        self.assertEqual(a["entry"].tolist(),[2,2,-1,-1])
        self.assertEqual(a["exit"].tolist(),[109,3,-1,-1])
        self.assertEqual(a["net"].round(5).tolist(),[-18,-168,0,0])
        self.assertEqual(a["kind"].tolist(),["time","stop","cash","cash"])
        self.assertEqual(evaluate(a)["eligible"],2)
        self.assertEqual(evaluate(a)["allMean"],-46.5)
        self.assertEqual(evaluate(a)["netMean"],-93)
        self.assertIsNone(evaluate(path(xs[2:],test_plan(1,"now"),4))["netMean"])

    def test_prior_is_grid_checked_and_paired_without_zero_volume_padding(self):
        self.assertEqual(len(months()),34)
        self.assertNotIn("2026-11",months())
        m=calendar_group(["2024-10"])
        self.assertLess(len(m),31*6)
        self.assertEqual(m.shape[1:],(240,6))
        with self.assertRaises(ValueError):
            calendar_group(["2026-11"])
        for i in (0,1):
            features,fwd=curves(m,i)
            self.assertEqual(fwd.shape,(len(m),140-30*i))
            masked=m.copy()
            masked[:,90+30*i:,:]*=3
            self.assertTrue(np.array_equal(features,curves(masked,i)[0]))
            prefix=m[0,30*i:90+30*i]
            info=layout(prefix)
            plans=tickets(float(prefix[-1,0]),info,{"long":47,"short":48})
            self.assertEqual(len(plans),8)
            for item in plans:
                self.assertIsNotNone(build(dict(item,lots=item["maxLots"]),10000,20000,
                                            prefix[-1,0],"dev"))
