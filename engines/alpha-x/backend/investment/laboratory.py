"""Market evidence only. Research, reviews and decision history live with the mandate."""
from math import isfinite
from time import time

from sqlalchemy import text

from database.connection import read_engine
from services.factor_reads import factor_catalog
from services.research_request_timeframes import TIMEFRAMES


def definitions(owner, query):
    # The built-in registry is the main source of factors. SQL alone returns only custom formulas.
    rows = []
    for factor in factor_catalog(owner, include_inactive=True)["factors"]:
        identity = factor["definition_hash"]
        name = factor["name"]
        status = "ACTIVE" if factor.get("is_active", True) else "INACTIVE"
        title = factor.get("display_name_zh") or name
        if title != name:
            title += " · " + name
        if query.row and query.row != identity:
            continue
        if query.status and query.status.upper() != status:
            continue
        if query.q.casefold() not in (title + " " + factor["category"] + " " + factor["source"]).casefold():
            continue
        rows.append(dict(id=identity, title=title, status=status, market="COMMON",
                         detail=factor if query.row else None))
    offset = (query.page - 1) * query.size
    return dict(items=rows[offset:offset+query.size], hasMore=len(rows)>offset+query.size, page=query.page)


# A database write records an online value. A reconstructed value carries its
# own availability time and must remain distinguishable in the research list.
_WIDTH = "CASE r.period " + " ".join(f"WHEN '{p}' THEN {width}" for p, width in TIMEFRAMES.items()) + " END"
_CLOSED = f"(r.timestamp::bigint + ({_WIDTH}))"
_OBSERVED = f"GREATEST({_CLOSED}, CEIL(EXTRACT(EPOCH FROM r.created_at AT TIME ZONE 'UTC'))::bigint)"
_RECONSTRUCTED = f"GREATEST({_CLOSED}, r.available_at)"
_ONLINE = "r.value IS NOT NULL AND r.created_at IS NOT NULL"
_REPLAY = "r.historical_value IS NOT NULL AND r.available_at IS NOT NULL"


def laboratory(owner, query):
    if query.kind == "definitions":
        return definitions(owner, query)
    params = dict(size=query.size+1, offset=(query.page-1)*query.size, cutoff=int(time()))
    conditions = []
    fields = ""
    symbol = "r.symbol"
    order = "at DESC NULLS LAST,r.id DESC"
    if query.kind == "values":
        table, title, venue = "factor_values r", "r.factor_name", "r.exchange"
        market, stamp, order = "'CRYPTO'", _CLOSED, "r.id DESC"
        if query.period:
            conditions.append("r.period=:period")
            params["period"] = query.period
        conditions.extend([f"{_CLOSED} <= :cutoff",
                           f"(({_ONLINE} AND {_OBSERVED} <= :cutoff) OR ({_REPLAY} AND {_RECONSTRUCTED} <= :cutoff))"])
        if not query.row:
            # Preserve the original row for a direct evidence link. Page only one visible version.
            visible = f"(({_ONLINE} AND {_OBSERVED} <= :cutoff) OR ({_REPLAY} AND {_RECONSTRUCTED} <= :cutoff))"
            conditions.append(f"""NOT EXISTS (
                SELECT 1 FROM factor_values other
                WHERE other.exchange=CASE r.exchange WHEN 'binance' THEN 'hyperliquid' ELSE 'binance' END
                  AND (other.symbol,other.period,other.factor_name,other.timestamp)=(r.symbol,r.period,r.factor_name,r.timestamp)
                  AND {visible.replace('r.', 'other.')} AND (COALESCE(other.created_at,'-infinity'),other.id)>(COALESCE(r.created_at,'-infinity'),r.id))""")
        online = f"({_ONLINE} AND {_OBSERVED} <= :cutoff)"
        status = f"CASE WHEN {online} THEN 'OBSERVED_DATABASE_WRITE' ELSE COALESCE(r.availability_basis,'RECONSTRUCTED_CLOSED_BAR') END"
        fields = f"""r.period, r.timestamp, CASE WHEN {online} THEN r.value ELSE r.historical_value END AS value,
                     CASE WHEN {online} THEN {_OBSERVED} ELSE {_RECONSTRUCTED} END AS available_at,"""
    elif query.kind in ("signals", "triggers"):
        if query.kind == "signals":
            table, title, venue = "signal_definitions r", "r.signal_name", "r.exchange"
            symbol, event = "''", "r.created_at"
            status = "CASE WHEN r.is_deleted THEN 'DELETED' WHEN coalesce(r.enabled,true) THEN 'ACTIVE' ELSE 'INACTIVE' END"
        else:
            table = """signal_trigger_logs r LEFT JOIN signal_definitions s ON s.id=r.signal_id
                       LEFT JOIN signal_pools p ON p.id=r.pool_id"""
            title, venue = "coalesce(r.trigger_value::jsonb->>'pool_name',r.trigger_value::jsonb->>'signal_name',s.signal_name,p.pool_name)", "coalesce(s.exchange,p.exchange)"
            event, status = "r.triggered_at", "'TRIGGERED'"
            conditions.append("coalesce(p.source_type,'market_signals')='market_signals'")
        market = f"CASE WHEN {venue} LIKE 'equity:%' THEN 'US_EQUITY' ELSE 'CRYPTO' END"
        stamp = f"FLOOR(EXTRACT(EPOCH FROM {event} AT TIME ZONE 'UTC'))::bigint"
        conditions.append(f"{stamp} <= :cutoff")
    else:
        raise ValueError("UNKNOWN_COLLECTION")
    if query.row:
        params["row"] = int(query.row)
        conditions.append("r.id=:row")
    for field, expression in [("market", market), ("status", status), ("symbol", symbol), ("q", title),
                              ("exchange", f"replace({venue}, 'equity:', '')")]:
        value = getattr(query, field).strip()
        if value:
            conditions.append(f"({expression}) ILIKE :{field}")
            params[field] = f"%{value}%" if field in ("symbol", "q") else value
    for field, op in [("start", ">="), ("end", "<")]:
        if getattr(query, field) is not None:
            conditions.append(f"{stamp} {op} :{field}")
            params[field] = getattr(query, field)
    payload = "to_jsonb(r)" if query.row else "NULL"
    with read_engine().connect() as conn:
        rows = conn.execute(text(f"""
            SELECT r.id::text AS id, {title} AS title, {status} AS status, {fields}
                   {market} AS market, {symbol} AS symbol, replace({venue}, 'equity:', '') AS exchange,
                   {stamp} AS at, {payload} AS detail
            FROM {table} WHERE {" AND ".join(conditions)}
            ORDER BY {order} LIMIT :size OFFSET :offset
        """), params).mappings().all()
    items = [dict(row) for row in rows[:query.size]]
    for item in items:
        if item.get("value") is not None and not isfinite(item["value"]):
            item["value"] = None
    return dict(items=items, hasMore=len(rows)>query.size, page=query.page)
