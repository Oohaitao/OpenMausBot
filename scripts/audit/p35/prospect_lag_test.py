import unittest
from prospect_lag import first_breaks,stage,train,check_limits
from conditional_odds import calendar_group
from reserve import root,load


class Timing(unittest.TestCase):
    def test_first_post_activation_signal_and_both_sides_independently(self):
        grid=calendar_group(["2026-10"])
        for j in range(3):
            t=stage(j)
            for sign in [-1,1]:
                shots=first_breaks(grid,j,sign)
                self.assertGreater(len(shots),0)
                self.assertEqual(len({x[0] for x in shots}),len(shots))
                for i,k,g,late in shots:
                    self.assertIn(k,range(t+6,t+45,3))
                    sample=grid[i]
                    gate=max(sample[t-15:t,1]) if sign>0 else min(sample[t-15:t,2])
                    self.assertEqual(g,gate)
                    self.assertAlmostEqual(late,sign*(sample[k,5]/gate-1)*10000)
                    def met(m):
                        v=sum(sample[m-3:m,3])
                        return ((sample[m-1,5]-gate)*sign>0 and v*20>sum(sample[m-63:m-3,3])
                            and (sum(sample[m-3:m,4])/v-.5)*sign>.05)
                    self.assertTrue(met(k))
                    self.assertFalse(any(met(m) for m in range(t+6,k,3)))
        with self.assertRaises(ValueError):
            stage(3)

    def test_rebuild_only_from_published_cells_without_evaluation_prices(self):
        info=train()
        check_limits(info)
        if (root/"prospect-lag.json").exists():
            self.assertEqual(info,load(root/"prospect-lag.json"))
        for row in info["cells"]:
            self.assertTrue(row["early"]["signals"]>100)
            self.assertTrue(row["recent"]["signals"]>50)
            self.assertGreaterEqual(row["tolerance"],1)
            with self.assertRaises(ValueError):
                check_limits({**info,"cells":[{**row,"tolerance":0}]*6})
