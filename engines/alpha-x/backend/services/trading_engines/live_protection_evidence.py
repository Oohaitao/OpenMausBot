"""Evaluate recorded protection against observed reduce-only venue orders."""
from services.evidence_hash import digest
from services.trading_plans.position_kernel import decimal


def protection_evidence(journal, orders, position):
    source=journal['source']
    symbol=journal['symbol']
    client_id=journal['protection_client_id'] or journal['client_order_id']
    candidates=[order for order in orders['items'] if order['symbol']==symbol
                and order['reduce_only'] and order['trigger_price'] is not None]
    result={}
    for kind,field,target in (('sl','stop_order_id','stop_loss'),('tp','take_profit_order_id','take_profit')):
        identifier=journal[field]
        cloid='0x'+digest(client_id+':'+kind)[:32] if source=='hyperliquid' else None
        matches=[order for order in candidates if
                 (identifier is not None and order['order_id']==str(identifier))
                 or (cloid is not None and order['client_order_id']==cloid)]
        if not matches:
            result[kind]={'present':False if orders['status']=='available' and (identifier or cloid) else None,
                          'quantity_matches':None,'trigger_matches':None,'side_matches':None}
            continue
        if len(matches)!=1:
            result[kind]={'present':True,'quantity_matches':None,'trigger_matches':None,'side_matches':None,
                          'reason':'PROTECTION_ORDER_IDENTITY_AMBIGUOUS'}
            continue
        order=matches[0]
        quantity=decimal(position['quantity']) if position else None
        expected=journal[target]
        result[kind]={'present':True,
            'quantity_matches':abs(decimal(order['quantity']))==abs(quantity) if quantity is not None and order['quantity'] is not None else None,
            'trigger_matches':decimal(order['trigger_price'])==decimal(expected) if expected is not None else None,
            'side_matches':order['side']==('sell' if quantity>0 else 'buy') if quantity is not None and quantity!=0 else None,
            'order_id':order['order_id']}
    return {'stop_loss':result['sl']['present'],'take_profit':result['tp']['present'],
            'coverage':orders['status'],'details':result,
            'fully_confirmed':bool(position and orders['status']=='available' and all(
                item['present'] is True and item['quantity_matches'] is True and
                item['trigger_matches'] is True and item['side_matches'] is True for item in result.values())),
            'authority':'OBSERVATION_ONLY'}
