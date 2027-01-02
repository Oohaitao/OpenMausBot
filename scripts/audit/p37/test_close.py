import unittest
from check_cash import PRIVATE
from day_close import analyze
from access import HERE
from coverage_grid import DAY, registered
from guard import guarded, load, digest
from quality import check_site


class DailyClose(unittest.TestCase):
    def test_early_exit_without_future_reference(self):
        plan=load(HERE/"clock-probe.json")
        with registered(),guarded(plan["policy"]):
            check_site()
            offset=0
            for i,r in enumerate(plan["ranges"]):
                x=load(PRIVATE/plan["name"]/(str(r["start"])+".json"))
                records=[load(PRIVATE/(plan["name"]+"-d"+str(j))/"decision.json")["result"]
                         for j in range(offset,offset+x["count"])]
                offset+=len(records)
                proof=digest(x)
                report=analyze(x,records)
                self.assertEqual(proof,digest(x))
                self.assertEqual(len(report["tape"]),4)
                self.assertEqual(report["tape"][0][0],r["start"])
                self.assertEqual(report["tape"][-1][1],r["end"])
                self.assertEqual(report["summary"]["minutes"],60)
                self.assertEqual(len(report["outcomes"]),1-i)
                if not i:
                    trade=report["outcomes"][0]
                    self.assertEqual(trade["originalProtection"],dict(status="unresolved"))
                    self.assertLess(trade["netPct"],0)
                    self.assertAlmostEqual(trade["netPct"],report["summary"]["netPct"],6)
