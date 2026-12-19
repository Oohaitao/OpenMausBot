"""Page at the source. Large result payloads are fetched only when a row is opened."""
from sqlalchemy import text
from database.connection import read_engine

# table and join, visibility, title, state, event time, market, symbol, public detail
JOB = " JOIN adaptive_strategy_research_jobs j ON j.id=r.job_id AND j.account_id=r.account_id"
ACCOUNT = " JOIN accounts a ON r.account_id=a.id"
OWN = "r.owner_id=:owner"
JOB_MARKET = "coalesce(j.request->>'market_type','CRYPTO')"
JOB_SYMBOL = "j.request->>'symbol'"
KINDS = {
    "definitions": ("custom_factors r", "true", "r.name", "CASE WHEN r.is_active THEN 'ACTIVE' ELSE 'INACTIVE' END",
                    "r.created_at", "'COMMON'", "''", "to_jsonb(r)"),
    "values": ("factor_values r", "true", "r.factor_name", "r.availability_basis", "to_timestamp(r.timestamp)",
               "'CRYPTO'", "r.symbol", "to_jsonb(r)"),
    "factors": ("adaptive_factor_snapshots r"+ACCOUNT, "a.user_id=:owner", "r.matching_timeframe",
                "r.evidence->>'quality'", "to_timestamp(r.available_at)", "a.market_type", "r.symbol", "to_jsonb(r)"),
    "strategies": ("adaptive_strategy_versions r", OWN, "concat(r.definition->>'name',' · v',r.version)",
                   "r.state", "r.created_at", "coalesce(r.definition->>'market_type','CRYPTO')",
                   "r.definition->>'symbols'", "to_jsonb(r)"),
    "signals": ("signal_definitions r", "true", "r.signal_name",
                "CASE WHEN r.is_deleted THEN 'DELETED' WHEN r.enabled THEN 'ACTIVE' ELSE 'INACTIVE' END",
                "r.created_at", "'CRYPTO'", "''", "to_jsonb(r)"),
    "triggers": ("signal_trigger_logs r JOIN signal_definitions s ON s.id=r.signal_id", "true",
                 "s.signal_name", "'TRIGGERED'", "r.triggered_at", "'CRYPTO'", "r.symbol", "to_jsonb(r)"),
    "jobs": ("adaptive_strategy_research_jobs r", OWN, "r.kind", "r.state", "r.created_at",
             "coalesce(r.request->>'market_type','CRYPTO')", "r.request->>'symbol'",
             "jsonb_build_object('request',r.request,'error',r.error_code,'state',r.state,'finished_at',r.finished_at,"
             "'result',r.result::jsonb - 'messages' - 'prompt' - 'reasoning')"),
    "steps": ("adaptive_research_steps r"+JOB, "j.owner_id=:owner", "concat(r.seq,' · ',r.step_type)",
              "r.status","r.started_at", JOB_MARKET, JOB_SYMBOL, "to_jsonb(r)"),
    "experiments": ("adaptive_research_experiments r"+JOB, "j.owner_id=:owner", "r.code_sha256", "r.state",
                    "r.created_at", JOB_MARKET, JOB_SYMBOL, "to_jsonb(r)"),
    "backtests": ("backtest_results r", "r.user_id=:owner", "r.backtest_type", "r.status", "r.created_at",
                  "coalesce(r.config::jsonb->>'market_type','CRYPTO')", "r.config::jsonb->>'symbol'",
                  "to_jsonb(r)-'config'-'error_message'"),
    "validation": ("adaptive_strategy_validation_runs r JOIN adaptive_strategy_versions v ON v.id=r.strategy_version_id",
                   OWN, "r.evaluator_version", "r.state", "r.created_at",
                   "coalesce(v.definition->>'market_type','CRYPTO')", "v.definition->>'symbols'", "to_jsonb(r)"),
    "approval": ("strategy_review_sessions r"+ACCOUNT, OWN, "r.strategy_version_id", "r.state", "r.created_at",
                 "a.market_type", "''", "to_jsonb(r)-'turns'"),
    "questions": ("adaptive_engine_events r"+ACCOUNT,
                  OWN+" AND r.event_type='REFLECTION_COMPLETED' AND nullif(r.payload->'reflection'->>'proposed_research','') IS NOT NULL",
                  "r.payload->'reflection'->>'proposed_research'", "r.event_type",
                  "to_timestamp(r.available_at)", "a.market_type", "r.symbol", "to_jsonb(r)"),
    "history": ("adaptive_engine_events r"+ACCOUNT, OWN, "r.event_type", "r.target_type",
                "to_timestamp(r.available_at)", "a.market_type", "r.symbol", "to_jsonb(r)"),
}


def laboratory(owner, query):
    if query.kind not in KINDS:
        raise ValueError("UNKNOWN_COLLECTION")
    table, visibility, title, status, stamp, market, symbol, detail = KINDS[query.kind]
    params = dict(owner=owner, size=query.size+1, offset=(query.page-1)*query.size, row=query.row)
    conditions = [visibility]
    if query.row:
        conditions.append("CAST(r.id AS text)=:row")
    if query.job and query.kind in ("steps", "experiments"):
        conditions.append("r.job_id=:job")
        params["job"] = query.job
    for field, expression in [("market", market), ("status", status), ("symbol",symbol), ("q", title)]:
        value = getattr(query, field)
        if value:
            conditions.append(f"CAST({expression} AS text) ILIKE :{field}")
            params[field] = f"%{value}%" if field in ("symbol", "q") else value
    for field, op in [("start", ">="), ("end", "<")]:
        if getattr(query, field) is not None:
            conditions.append(f"CAST({stamp} AS timestamptz) {op} to_timestamp(:{field})")
            params[field] = getattr(query, field)
    order = "r.id DESC" if query.kind == "values" else "at DESC NULLS LAST,r.id DESC"
    payload = detail if query.row else "NULL"
    result = "r.value" if query.kind == "values" else "NULL"
    with read_engine().connect() as conn:
        rows = conn.execute(text(f"""
            SELECT CAST(r.id AS text) AS id, {title} AS title, {status} AS status,
                   {result} AS value, {market} AS market, {symbol} AS symbol,
                   extract(epoch FROM CAST({stamp} AS timestamptz))::bigint AS at, {payload} AS detail
            FROM {table} WHERE {" AND ".join(conditions)}
            ORDER BY {order} LIMIT :size OFFSET :offset
        """), params).mappings().all()
    return dict(items=[dict(row) for row in rows[:query.size]], hasMore=len(rows)>query.size, page=query.page)
