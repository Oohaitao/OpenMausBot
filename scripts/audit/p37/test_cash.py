"""Cross-check independent settlement with the original signed, timestamped clock probe."""
import unittest
from copy import deepcopy
from check_cash import PRIVATE, check
from access import HERE
from coverage_grid import registered
from guard import guarded, load
from quality import check_site


class Cash(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        plan=load(HERE/"clock-probe.json")
        ctx=registered()
        ctx.__enter__()
        cls.addClassCleanup(ctx.__exit__,None,None,None)
        binding=guarded(plan["policy"])
        binding.__enter__()
        cls.addClassCleanup(binding.__exit__,None,None,None)
        check_site()
        path=PRIVATE/plan["name"]
        cls.interval=load(path/(str(plan["ranges"][0]["start"])+".json"))
        cls.records=[load(PRIVATE/(plan["name"]+"-d"+str(i))/"decision.json")["result"]
                     for i in range(cls.interval["count"])]

    def test_original_early_exit(self):
        out=check(self.interval,self.records)
        self.assertEqual((out["minutes"],out["patrols"],out["fills"],out["heldCloses"]),(60,4,2,4))
        self.assertLess(out["netPct"],0)
        self.assertGreater(out["feePct"],0)
        self.assertGreater(out["slippagePct"],0)
        self.assertEqual(self.interval["finalState"]["deferred"],"deadline")

    def test_mark_fee_and_signed_version_drift(self):
        for name in ("fee","position","order","mark","missing"):
            record,rows=deepcopy((self.interval,self.records))
            if name=="fee":
                record["events"][1]["fee"]=rows[2]["events"][1]["fee"]="0"
            elif name=="position":
                record["marks"][22][2]=False
            elif name=="order":
                rows[2]["decision"]["signed"]=False
            elif name=="mark":
                record["marks"][20][1]="0"
            else:
                del rows[2]
            with self.assertRaises((ValueError,KeyError)):
                check(record,rows)

    def test_no_unfunded_credit(self):
        record=deepcopy(self.interval)
        record["fundingUnknownAt"]=[record["end"]]
        with self.assertRaisesRegex(ValueError,"SETTLEMENT_MISMATCH"):
            check(record,self.records)
