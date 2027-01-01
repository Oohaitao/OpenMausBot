"""Pre-screen only the four public instrument filters stored by Quant.
Never expose the containing observation or its account, market or review data.
"""
import re
from decimal import Decimal as D
from guard import MANDATES, ROOT, digest, reading, require, seal, mandate_file
from quality import B, PLAN

PRODUCT = "CRYPTO/binance/PERPETUAL/BTCUSDT"
RULES = ("tick_size", "step_size", "min_qty", "min_notional")


def screen():
    def original(key):
        require(re.fullmatch("[a-f0-9]{64}",key), "BAD_FILTER_SOURCE_KEY")
        src=(MANDATES/"objects"/key).read_bytes()
        require(digest(src)==key, "FILTER_SOURCE_VERSION")
        return src.decode()

    # The SQL result is a strict projection of filters only, including the
    # exchange filter timestamp for pre-registration verification.
    with reading(mandate_file()) as db:
        db.create_function("original",1,original,deterministic=True)
        rows=db.execute("""
          with keys as (select distinct json_extract(value,'$.snapshot') k from work
            where json_extract(value,'$.at')<? and length(json_extract(value,'$.snapshot'))=64)
          select json_extract(i.value,'$.trading_terms.tick_size'),
            json_extract(i.value,'$.trading_terms.step_size'),
            json_extract(i.value,'$.trading_terms.min_qty'),
            json_extract(i.value,'$.trading_terms.min_notional'),
            json_extract(i.value,'$.trading_terms.filters_at')
          from keys, json_each(original(keys.k),'$.instruments') as i
          where json_extract(i.value,'$.product.id')=?
            and json_extract(i.value,'$.trading_terms.filters_at')<?
            order by 5
        """,(B*1000,PRODUCT,B)).fetchall()
    require(rows and all(all(D(v).is_finite() and D(v)>0 for v in row[:4]) for row in rows), "MISSING_FILTERS")
    unique={tuple(map(D,row[:4])) for row in rows}
    require(len(unique)==1,"AMBIGUOUS_STATIC_FILTERS")
    return dict(product=PRODUCT,filters=dict(zip(RULES,rows[0][:4],strict=True)),observations=len(rows),
                versions=len({r[-1] for r in rows}),digest=digest(rows),
                source="Quant public instrument filters only, fixed before registration. Not a historical precision series.")


if __name__=="__main__":
    from guard import guarded
    with guarded(PLAN["policyVersion"]):
        rules=screen()
        print(rules)
        seal(ROOT/"contract.json",rules)
