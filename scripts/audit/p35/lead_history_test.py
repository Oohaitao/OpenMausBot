"""Read-only checks against the lead's original inputs and previously published archives."""
import unittest
from collections import Counter
import json
from pathlib import Path

from lead_history import (RULES, archive_runs, historical, opportunities,
                          private_input, segments, summarize)


class LeadHistoryTest(unittest.TestCase):
    def test_original_statistics_and_independent_typed_digest(self):
        s=private_input()
        result=historical(s)
        self.assertTrue(result["typedDigestMatches"])
        self.assertEqual(result["rows"],120)
        self.assertEqual([(r["train"],r["test"]) for r in result["rules"].values()],
                         [(3,2),(8,5),(17,7)])
        self.assertEqual([(r["trainOutcomesCrossingSplit"],r["testLookingBackIntoTrain"])
                          for r in result["rules"].values()],[(1,1),(0,0),(1,0)])
        self.assertNotIn("bars",result)
        self.assertNotIn("limitations",result)
        with self.assertRaises(ValueError):
            historical(dict(s,expectedHash="missing"))

    def test_no_extension_or_cross_gap_lookback(self):
        for key in ("2023-12","2026-12","2027-01"):
            with self.assertRaises(ValueError):
                archive_runs(key)
        nov=archive_runs("2026-11")
        self.assertEqual(sum(len(run[1]) for run in nov),24*1440)
        rows=nov[0][1][:240*5].reshape(5,240,6)
        self.assertEqual([(k,len(data)) for k,data in segments(rows,[True,True,False,False,True])],
                         [(0,480),(960,240)])

    def test_independent_scalar_signals_and_price_costs_on_old_market(self):
        for start,mins in archive_runs("2025-03"):
            bars=mins.reshape(-1,15,6)
            prices=[float(b[-1,5]) for b in bars]
            volumes=[sum(float(v) for v in b[:,3]) for b in bars]
            buys=[sum(float(v) for v in b[:,4]) for b in bars]
            for name in RULES:
                observations=opportunities(start,mins,name)
                expected=[]
                i=0
                while i+3<len(bars):
                    if name=="momentum_long":
                        pick=(i>=20 and prices[i]>prices[i-1] and
                              volumes[i]>1.2*sum(volumes[i-20:i])/20 and buys[i]>.55*volumes[i])
                    elif name=="reversal_long":
                        pick=i>=1 and prices[i]/prices[i-1]<.999 and buys[i]<.45*volumes[i]
                    else:
                        pick=i>=3 and prices[i]>prices[i-3]
                    if not pick:
                        i+=1
                        continue
                    expected.append(i)
                    i+=4
                self.assertEqual(expected,[x.i for x in observations])
                for x in observations:
                    enter,leave=prices[x.i+1],prices[x.i+3]
                    for slip,net in ((4,x.base),(17,x.pressure)):
                        buy=enter*(1+slip/10000)
                        sell=leave*(1-slip/10000)
                        self.assertAlmostEqual(net,((sell-buy)-(sell+buy)*.0005)/enter*10000,8)
                    self.assertEqual(x.settlement,any((start//15+k)%32==0 for k in range(x.i+2,x.i+5)))
                    self.assertTrue(x.pressure<x.base<x.gross)
                self.assertEqual(summarize(observations)["signals"],len(expected))

    def test_published_counts_reconcile_including_excluded_funding_clocks_and_small_cells(self):
        path=Path(__file__).with_name("lead-history-results.json")
        report=json.loads(path.read_bytes())
        self.assertEqual([s["blocks"] for s in report["periods"].values()],[4381,1824,144])
        for data in report["periods"].values():
            for rule in data["rules"].values():
                clean=rule["awayFromSettlementClock"]
                clock=rule["includingSettlementClock"]
                for field in ("signals","grossPositive","basePositive","pressurePositive","lostAtBase"):
                    self.assertEqual(clean[field]+clock[field],rule["all"][field])
                    for by in ("monthsAwayFromSettlementClock","strataAwayFromSettlementClock"):
                        self.assertEqual(sum(x[field] for x in rule[by].values()),clean[field])
        cell=report["periods"]["2026-11-01..24"]["rules"]["reversal_long"]["strataAwayFromSettlementClock"]["up_slow"]
        self.assertEqual((cell["signals"],cell["basePositive"],cell["pressurePositive"]),(1,1,0))

    def test_regime_has_no_post_signal_prices(self):
        start,mins=archive_runs("2024-11")[0]
        for rule in RULES:
            full=opportunities(start,mins,rule)
            self.assertTrue(full)
            for x in full[::50]:
                cut=mins[:15*(x.i+4)].copy()
                later=cut[15*(x.i+1):,5]
                # A permutation of already seen prices, confined to this negative test.
                later[:]=later[::-1]
                earlier=opportunities(start,cut,rule)[-1]
                self.assertEqual((earlier.i,earlier.regime),(x.i,x.regime))
            self.assertTrue(all(b.i-a.i>=4 for a,b in zip(full,full[1:])))
            self.assertEqual(sum(Counter(x.regime for x in full).values()),len(full))


if __name__=="__main__":
    unittest.main()
