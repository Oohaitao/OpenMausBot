"""Check the six already-used development cases after completion, without starting a model."""
from collections import Counter
from decimal import Decimal as D
from hashlib import sha256
import json

from verify import root, private, load, near, digest, verify, rows, get_clickhouse_client

study = 'commitment-1'


def num(value):
    return D(str(value))


def reprice(terms, at, cost, report):
    sign = 1 if terms['side'] == 'long' else -1
    room = sign * (num(terms['target']) / at - 1) * 10000 - cost
    loss = sign * (1 - num(terms['stop']) / at) * 10000 + cost
    possible = room > 0 and loss > cost
    for key, expected in dict(price=at, costBps=cost, netRewardBps=room, lossBps=loss,
                              riskOnEquityBps=max(loss, 0)*num(terms['weight']),
                              ratio=room/loss if possible else None,
                              breakEvenProbability=loss/(room+loss) if possible else None).items():
        verify(report[key] is None if expected is None else near(expected, report[key]), key)
    return room


def check_prices(terms, close, pricing):
    base = reprice(terms, num(terms['entry']), 18, pricing['atEntry'])
    current = reprice(terms, close, 18, pricing['atClose'])
    reprice(terms, num(terms['entry']), 44, pricing['stress'])
    verify(near(base-current, pricing['delayCostBps']), 'delay')


def facts(db, w):
    start, end = w['start'], w['close']+1800
    candles = rows(db, "market_klines_1m", start, end, "close,volume,is_closed")
    flows = rows(db, "market_flow_1m", start, end, "taker_buy_volume,taker_sell_volume")
    verify(len(candles) == len(flows) == 480, 'coverage')
    for i, (k, f) in enumerate(zip(candles, flows, strict=True)):
        cutoff = w['steps'][max(0, (i-435)//15)]
        verify(k[0] == f[0] == 1000*(start+60*i) and k[5] == 1 and
               all(0 < r[2] <= cutoff*10**9 and r[0]+60000 <= r[1] <= cutoff*1000
                   for r in (k, f)), 'as of')
    for j in range(3):
        t = 450 + 15*j
        v = sum(num(r[4]) for r in candles[t-15:t])
        v20 = sum(num(r[4]) for r in candles[t-315:t-15])/20
        buy, sell = (sum(num(r[z]) for r in flows[t-15:t]) for z in [3, 4])
        verify(near(v, buy+sell), 'flow')
        yield num(candles[t-1][3]), v/v20, buy/v


def gate(terms, close, volume, buyer):
    c = terms['condition']
    price = num(c['price'])
    return ((close > price if c['direction'] == 'above' else close < price)
            and volume > num(c.get('volumeOver', -1))
            and num(c.get('buyerAbove', -1)) < buyer < num(c.get('buyerBelow', 2)))


def verify_all():
    fixed = root/(study+'.json')
    end = load(private/(study+'-completed.json'))
    result = load(root/(study+'-results.json'))
    base = load(root/'results.json')
    verify(result['completed'] == end and result['registration'] == digest(fixed) and
           digest(fixed) == 'bbcd3704844452713f72a44d1b1b56b75bae57bfa90059a95dd75d7b426d5ed9', 'unsealed')
    study_spec = load(fixed)
    db, cost, decisions, errors = get_clickhouse_client(), Counter(), Counter(), Counter()
    ids, seen, prior_time = set(), set(), result['start']['at']
    verify(len(result['rows']) == 18, 'size')
    for i, w in enumerate(study_spec['windows']):
        old = hit = None
        reference = next(e for e in base['episodes'] if e['id'] == w['id'])
        for j, (close, vol, buyer) in enumerate(facts(db, w)):
            r = result['rows'][i*3+j]
            key = study+'-'+w['id']+'-'+str(j)
            verify((r['id'], r['j'], r['at']) == (w['id'], j, w['steps'][j]) and
                   digest(private/(key+'.seal')) == r['seal'] and 1 <= len(r['attempts']) <= 3, 'position')
            verify(near(close, reference['market'][j]['close']), 'unmatched historical price')
            cost.update(r['clock'])
            accepted = None
            for n, attempt in enumerate(r['attempts']):
                path = private/(key+'.'+str(n)+'.result')
                sent, reply = load(path.with_suffix('.request')), load(path)['reply']
                verify(digest(path) == attempt['file'] and digest(path.with_suffix('.request')) == attempt['sent']
                       and sent['route'] == study_spec['route'] == reply['route'] and
                       sent['id'] == reply['id'] and reply['id'] not in ids and
                       sent['request'] == reply['request'] == r['input'] and sent['started'] == reply['started']
                       and prior_time <= reply['started'] <= reply['ended'] <= r['sealedAt'] and
                       sha256(reply['text'].encode()).hexdigest() == attempt['response'], 'ticket')
                ids.add(reply['id'])
                if reply.get('session'):
                    verify(reply['session'] not in seen, 'duplicate session')
                    seen.add(reply['session'])
                prior_time = reply['ended']
                u = reply['usage']
                dur = reply['ended']-reply['started']
                cost.update(requests=1, retries=int(n > 0), modelMs=dur, waitMs=attempt['wait'],
                            unknownUsage=int(not u), unknownUSD=int(reply['usd'] is None))
                if u:
                    cost.update(input=u['input'], output=u['output'], cached=u.get('cachedInput', 0))
                if attempt['error']:
                    errors[attempt['error']] += 1
                    cost.update(rejectedMs=dur, rejectedTokens=(u['input']+u['output']) if u else 0)
                    continue
                verify(u and not u.get('cachedInput', 0) and reply['turns'] == 1 and reply['receipt'] and
                       reply['session'] and not reply['error'] and n == len(r['attempts'])-1, 'ineligible')
                accepted = json.loads(reply['text'])
            prior_time = r['sealedAt']
            verify(bool(r['answer']) == bool(accepted) and not r['debts'], 'response')
            current = r['result'][0] if r['result'] else None
            comparative = reference['decisions']['D2'][j]
            cost.update(matchedD2=int(bool(comparative and accepted and not r['issues'])))
            if not accepted:
                cost['missing'] += 1
            if old:
                verify(current and old['id'] == current['id'], 'lost idea')
                cost['pending'] += 1
                if old.get('terms'):
                    if gate(old['terms'], close, vol, buyer) and not hit:
                        hit = r['at']-60
                    expired = r['at'] >= old['terms']['until']
                    verify(current['gate'] == ('expired' if expired else ('met' if hit else 'missed')), 'gate')
                    if hit:
                        cost['hits'] += 1
                        record = current.get('previousHit' if current['decision'] == 'update' else 'firstHit')
                        verify(record and record['closeAt'] == hit, 'first applicable close')
                    if current['decision'] == 'update':
                        check_prices(old['terms'], close, current['previousPricing'])
                        verify(current['version'] == old['version']+1 and accepted and
                               accepted['opportunities'][0]['repricing'], 'revision')
                        hit = None
                    else:
                        verify(current['terms'] == old['terms'] and current['version'] == old['version'], 'silent edit')
            if current and current.get('terms'):
                check_prices(current['terms'], close, current['pricing'])
                cost['priced'] += 1
            decisions[current['decision'] if current else 'none' if accepted else 'missing'] += 1
            old = current if current and current['state'] != 'closed' else None
            if not old:
                hit = None
    verify(len(seen) == end['sessions'] and len(ids) == cost['requests'], 'request count')
    cost.update(tokens=cost['input']+cost['output'], wallMs=end['at']-result['start']['at'])
    return dict(cost=dict(cost), decisions=dict(decisions), failures=dict(errors))


if __name__ == '__main__':
    print(json.dumps(verify_all(), sort_keys=True))
