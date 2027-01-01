"""Price sensitivity of the lead's original report 362 sample, never a fill or a new plan."""
from collections import Counter
import json
from statistics import mean
import subprocess
import unittest

from investment.scenario import execution_quote, bucket, BP, FEE
from lead_history import private_input, historical, picks, RULES
from prospect_read import market_quotes
from feed import get_clickhouse_client
from verify import root, verify


def sample_times():
    # The key and content of this snapshot are checked by historical(private_input()).
    code="""import {auditSource} from './server/agency/audit-source.ts';
    const {original,mandate:m}=auditSource(process.env.OMB_L4_AUDIT_DB),v=m.views[361];
    if(v.withdrawn||v.scenario||v.at>=Date.parse('2026-12-31T14:00Z'))throw Error('invalid report');
    const j=m.work.filter(w=>w.parent===v.work&&w.stage==='program'&&w.state==='done');
    if(j.length!==1)throw Error('ambiguous program');
    const bars=original(j[0].snapshot).instruments[0].data.bars;
    console.log(JSON.stringify(bars.map(t=>[t.close_at,t.available_at,t.flow_available_at])));"""
    return json.loads(subprocess.check_output(["node","--input-type=module","-e",code],cwd=root.parents[2]))


def price_check():
    source=private_input()
    historical(source)
    raw=source["bars"]
    times=sample_times()
    verify([r[0] for r in times]==[r[0] for r in raw],"changed bars")
    start,end=raw[0][0]-960,raw[-1][0]+120
    db=get_clickhouse_client()
    try:
        quotes=market_quotes(db,start,end,end)
    finally:
        db.close()
    by_minute={q.observed_ms//60000*60:(q,bucket(quotes[max(0,i-15):i+1])) for i,q in enumerate(quotes)}
    c,vol,buy=([float(t[j]) for t in raw] for j in (1,2,3))
    output={}
    for name,lb in RULES.items():
        indices=picks(name,c,vol,buy)
        for phase in ("train","later"):
            status=Counter()
            prices=[]
            for i in indices:
                if (i<84)!=(phase=="train"):
                    continue
                enter,leave=raw[i+1][0],raw[i+3][0]
                if i-lb<84<=i+3:
                    status["acrossSplit"]+=1
                    continue
                required=[t[1] for t in times[i-lb:i+1]]
                if name!="drift_long":
                    required.append(times[i][2])
                if max(required)>=enter:
                    status["lateSignalInput"]+=1
                    continue
                if any(t%28800==0 for t in range(enter,leave+1,900)):
                    status["fundingClock"]+=1
                    continue
                if enter not in by_minute or leave not in by_minute:
                    status["missingQuote"]+=1
                    continue
                a,ag=by_minute[enter]
                b,bg=by_minute[leave]
                if max(a.visible_ms-enter*1000,b.visible_ms-leave*1000)>=60000:
                    status["lateQuote"]+=1
                    continue
                row=[(c[i+3]/c[i+1]-1)*10000]
                for mode in ("optimistic","base","conservative"):
                    _,ask,_,_,_=execution_quote(a,ag,mode)
                    bid,_,_,_,_=execution_quote(b,bg,mode)
                    # Price-only diagnostic of a buy and liquidation. No size, protection or order inferred.
                    row.append(float((bid-ask-(bid+ask)*FEE)*BP/ask))
                prices.append(row)
                status["observed"]+=1
            verify(sum(status.values())==sum((i<84)==(phase=="train") for i in indices),"dropped signal")
            output[name+"/"+phase]=(dict(status),[(round(mean(v),3),sum(x>0 for x in v)) for v in zip(*prices)])
    return output


class OriginalQuoteTest(unittest.TestCase):
    def test_visible_quote_price_effect_with_unknowns_retained(self):
        data=price_check()
        self.assertEqual(sum((Counter(s) for s,_ in data.values()),Counter()),
                         dict(observed=29,acrossSplit=3,fundingClock=6,missingQuote=2,lateSignalInput=2))
        self.assertEqual(data["reversal_long/later"],(dict(observed=4,missingQuote=1),
                         [(12.345,3),(1.897,2),(-3.772,1),(-19.929,1)]))
        for _,rows in data.values():
            _,best,base,worst=rows
            self.assertLess(worst[0],base[0])
            self.assertLess(base[0],best[0])
            self.assertLess(base[0],0)


if __name__=="__main__":
    unittest.main()
