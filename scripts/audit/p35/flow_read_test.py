"""Exercise only already used development inputs. No reserved price reads."""
import unittest
from flow_read import trace, precheck, permitted, observed, inputs, bands, stamp
from flow_windows import bounds
from feed import get_clickhouse_client
from verify import load,root


class Evidence(unittest.TestCase):
    def test_no_out_of_turn_read(self):
        starts=load(root/"flow-clocks.json")["starts"]
        for i in [0,1,3,5]:
            for phase in [0,1]:
                self.assertEqual(precheck(starts,i,phase),bounds(starts[i],phase))
        for i in [-1,6]:
            with self.assertRaises(ValueError):
                precheck(starts,i,0)
        with self.assertRaises(ValueError):
            permitted("reserve-1",0,0)
        with self.assertRaises(ValueError):
            permitted("flow-1",-1,0)
        with self.assertRaises(ValueError):
            permitted("flow-1",0,2)

    def test_current_pair_needed_before_second_read(self):
        for n in (1,2,4):
            self.assertEqual(trace(n,0),[(n-1,0),(n-1,1)])
            self.assertEqual(trace(n,1),[(n-1,0),(n-1,1),(n,0)])
        self.assertEqual(trace(0,0),[])
        self.assertEqual(trace(0,1),[(0,0)])

    def test_actual_trade_records_cover_all_values_no_clock_lookahead(self):
        t=stamp("2026-12-23T16:30Z")
        for step in (0,1):
            end,cutoff,*_=bounds(t,step)
            ticks=observed(t,end,cutoff)
            self.assertEqual(len(ticks),360+step*120)
            rows=inputs(ticks[-360:],end,cutoff)
            self.assertEqual(rows.shape,(90,6))
            f=bands(get_clickhouse_client(),t,step)
            self.assertEqual(len(f["facts"]["series"]),6)
            self.assertEqual(f["facts"]["cutoff"],cutoff)
            self.assertLessEqual(f["facts"]["quote"]["visibleMs"],cutoff*1000)
            self.assertEqual(f["facts"]["series"][-1][0],end)
            self.assertEqual(len(f["method"]["menu"]),8)
            self.assertEqual(len(f["method"]["odds"]),8)
            with self.assertRaises(ValueError):
                inputs(ticks[-360:],end,end)
            with self.assertRaises(ValueError):
                inputs(ticks[-359:],end,cutoff)
            with self.assertRaises(ValueError):
                inputs(ticks[-360:][::-1],end,cutoff)

    def test_reject_incomplete_development_review(self):
        with self.assertRaisesRegex(ValueError,"incomplete flow"):
            bands(get_clickhouse_client(),stamp("2026-12-24T16:30Z"),1)
