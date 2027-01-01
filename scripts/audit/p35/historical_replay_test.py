"""Only previously exposed development samples. No external inference."""
from unittest import TestCase
from feed import get_clickhouse_client, bounds
from prospect_read import stamp
from historical_replay import development_frame, validate_flow


class PointInTime(TestCase):
    @classmethod
    def setUpClass(cls):
        cls.db=get_clickhouse_client()

    @classmethod
    def tearDownClass(cls):
        cls.db.close()

    def test_visible_venue_rows_and_net_aggressor_cash(self):
        f=development_frame(self.db,"W01",0)
        self.assertEqual(f["at"],stamp("2026-12-23T18:01:00Z"))
        self.assertEqual((len(f["bars15"]),len(f["bars3"])),(30,20))
        last=f["bars15"][-1]
        self.assertEqual((last["close"],last["available"]), (46932.1,1798048803))
        self.assertEqual(last["buyBTC"],1957.204)
        self.assertEqual(last["sellBTC"],1997.495)
        self.assertAlmostEqual(last["deltaBTC"],-40.291)
        self.assertAlmostEqual(last["netTakerUSDT"],-1857798.4571,places=3)
        self.assertEqual(f["metrics"][-1]["oi"],116404.614)
        self.assertEqual(f["metrics"][-1]["fundingIndicative"],.0001)
        self.assertNotIn("settlement",f)
        self.assertLessEqual(f["book"][-1]["visibleMs"],f["at"]*1000)
        self.assertEqual(len(f["book"]),16)

    def test_completed_bars_advance_only_on_their_own_boundaries(self):
        first=development_frame(self.db,"W03",0)
        next_three=development_frame(self.db,"W03",3)
        next_slow=development_frame(self.db,"W03",15)
        self.assertEqual(first["bars15"][-1]["close"],49577.2)
        self.assertEqual(next_slow["bars15"][-1]["close"],49196.9)
        self.assertEqual(first["bars15"],next_three["bars15"])
        self.assertEqual(first["bars3"][1:],next_three["bars3"][:-1])
        self.assertEqual(first["bars15"][1:],next_slow["bars15"][:-1])
        for f in [first,next_three,next_slow]:
            for row in f["bars3"]+f["bars15"]:
                self.assertLessEqual(row["end"],row["available"])
                self.assertLessEqual(row["available"],f["at"])
            self.assertTrue(all(not m or m["t"]<=m["available"]<=f["at"] for m in f["metrics"]))
            self.assertTrue(all(b["observedMs"]<=b["visibleMs"]<=f["at"]*1000 for b in f["book"]))

    def test_no_random_date_future_or_missing_metric_substitution(self):
        for w,d in [("W00",0),("prospect-1",0),("2026-12-02",0),("W01",-3),("W01",48),("W01",1)]:
            with self.assertRaises(ValueError):
                development_frame(self.db,w,d)
        self.assertEqual(development_frame(self.db,"W08",0)["metrics"].count(None),1)

    def test_mismatched_version_time_delta_or_notional_is_rejected(self):
        from historical_replay import minutes
        start,end,t=bounds("W01",0)
        ks,flows=minutes(self.db,start,end,t)
        row=flows[0]
        for index,value in [(0,row[0]+1),(1,t*1000+1),(2,t*10**9+1),(5,row[5]+1),(7,row[7]-1)]:
            bad=list(row)
            bad[index]=value
            with self.assertRaises(ValueError):
                validate_flow(ks,[bad,*flows[1:]],start,end,t)
