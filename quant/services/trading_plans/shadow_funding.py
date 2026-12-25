"""Read original official settlement range evidence for simulated positions."""
import json
import math

from sqlalchemy import text

from services.evidence_hash import digest
from .simulation_costs import funding_amount


def verified_coverage(connection,exchange,symbol,start,end_exclusive):
    ranges=[]
    for raw in connection.execute(text("""
        SELECT value FROM system_configs WHERE key LIKE 'research.funding.coverage.%'
    """)).scalars():
        proof=json.loads(raw)
        if (proof.get('exchange')!=exchange or proof.get('symbol')!=symbol
                or proof.get('status')!='OFFICIAL_RANGE_FETCH_COMPLETE'):
            continue
        begin,finish=int(proof['start']),int(proof['end_exclusive'])
        if finish<=start or begin>=end_exclusive or finish<=begin:
            continue
        rows=connection.execute(text("""
            SELECT settlement_time,rate FROM adaptive_funding_settlements
            WHERE exchange=:source AND symbol=:symbol AND settlement_time>=:start
              AND settlement_time<:end ORDER BY settlement_time
        """),{'source':exchange,'symbol':symbol,'start':begin,'end':finish}).all()
        actual=[(row[0],float(row[1])) for row in rows]
        if all(math.isfinite(rate) for _,rate in actual) and len(actual)==proof['count'] and digest(actual)==proof['settlement_hash']:
            ranges.append((begin,finish))
    covered=start
    for begin,finish in sorted(ranges):
        if begin<=covered:
            covered=max(covered,finish)
    return covered>=end_exclusive


def funding_evidence(connection,plan,through):
    payload=plan['payload']
    position=payload['position']
    ledger=payload.get('fill_ledger')
    begin=int(payload['filled_at'])
    exchange=payload.get('execution_exchange') or payload['market_source']
    args={'source':exchange,'symbol':plan['symbol'],'start':begin,'end':int(through)}
    if ledger:
        official=dict(connection.execute(text("""
            SELECT settlement_time,rate FROM adaptive_funding_settlements
            WHERE exchange=:source AND symbol=:symbol AND settlement_time>:start AND settlement_time<=:end
        """),args).all())
        expected=sorted(official)
        complete=verified_coverage(connection,exchange,plan['symbol'],begin,int(through)+1)
    else:
        interval=28800 if exchange=='binance' else 3600
        expected=list(range((begin//interval+1)*interval,int(through)+1,interval))
        official=None
        complete=False
    settled={row['timestamp']:row for row in connection.execute(text("""
        SELECT timestamp,mark_price,funding_rate FROM perp_funding
        WHERE exchange=:source AND symbol=:symbol AND timestamp>:start AND timestamp<=:end
    """),args).mappings()}
    complete=complete and all(at in settled and settled[at]['mark_price'] is not None for at in expected)
    def quantity_at(at):
        if not ledger:
            return position['quantity']
        return sum(float(fill['quantity'])*ledger.get('direction',1)*(1 if fill['action'] in ('OPEN','ADD') else -1)
                   for fill in ledger['fills'] if fill['at']<at)
    configured=payload.get('funding_rate')
    paid=sum(float(funding_amount(quantity_at(at),settled[at]['mark_price'],
            configured if configured is not None else float(official[at]) if official is not None else settled[at]['funding_rate'],
            position['leverage'])) for at in expected if at in settled and settled[at]['mark_price'] is not None)
    return {'funding_paid':paid,'funding_status':'COMPLETE' if complete else 'UNAVAILABLE',
            'funding_settlements':expected,'funding_checked_through':through}
