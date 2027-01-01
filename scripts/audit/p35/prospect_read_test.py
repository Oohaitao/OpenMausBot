import unittest
from prospect_read import access, preview, candles, view, get_clickhouse_client, development, stamp


class Visible(unittest.TestCase):
    def test_no_early_unregistered_or_out_of_range_access(self):
        for run,i,j in [("development",1,0),("development",0,3),("other",0,0),
                        ("prospect-1",3,0),("prospect-1",0,-1),("prospect-1-v1",-1,0)]:
            with self.assertRaises(ValueError):
                access(run,i,j)
        with self.assertRaises(ValueError):
            access("prospect-1",0,0,now=stamp("2027-01-01T01:15:59Z"))

    def test_development_is_entirely_in_w11_and_uses_only_elapsed_minutes(self):
        s=development()
        self.assertEqual(s["start"],stamp("2026-12-30T19:00Z"))
        db=get_clickhouse_client()
        for j,count in enumerate([25,40,55]):
            f=preview(db,s,j)
            a=f["facts"]
            self.assertEqual(a["cut"],s["cuts"][j])
            self.assertEqual(len(a["three"]),count)
            self.assertEqual(len(a["fifteen"]),count//5)
            self.assertEqual(a["three"][-1][0],a["cut"]-60)
            self.assertEqual(a["three"][-1][5],a["fifteen"][-1][5])
            self.assertTrue(all(s["start"]<r[0]<=r[1]<=a["cut"] for r in a["three"]))
            self.assertTrue(all(r[8] is None for r in a["three"][:20]))
            self.assertTrue(all(r[8]>0 for r in a["three"][20:]))
            self.assertTrue(all(not m or s["start"]<=m["t"]<=m["available"]<=a["cut"] for m in a["metrics"]))
            self.assertLess(a["quote"]["observed"],(a["cut"]-60)*1000)
            self.assertNotIn("answer",a)
            self.assertNotIn("choices",a)

    def test_incomplete_candles_and_post_cut_versions_do_not_become_evidence(self):
        s=development()
        end=s["cuts"][0]-60
        data=view(get_clickhouse_client(),s["start"],end,end+60)
        k,f=data
        with self.assertRaises(ValueError):
            candles(k[:-1],f,180,end+60)
        late=[(*k[0][:2],str((end+60)*10**9+1),*k[0][3:]),*k[1:]]
        with self.assertRaises(ValueError):
            candles(late,f,180,end+60)
        with self.assertRaises(ValueError):
            candles(k,[f[1],*f[1:]],180,end+60)
        with self.assertRaises(ValueError):
            candles(k,f,180,end-1)
