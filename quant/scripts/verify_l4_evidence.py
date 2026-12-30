"""Independent read-only L4 evidence verifier and raw-ledger recalculator.

Reads committed mandate SQLite databases strictly in read-only URI mode, raw
usage/YYYY-MM.jsonl logs, and content-addressed mandate objects (with SHA-256
verification). Never reads Codex's aggregated accounting/efficiency output as
input, never creates a second ledger, and outputs only desensitized summaries.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sqlite3
import sys
import unicodedata
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable


def _parse_iso_ms(value: str | int | float | None) -> int | None:
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return int(value)
    text = str(value).strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    dt = datetime.fromisoformat(text)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


def _format_utc(ms: int | None) -> str | None:
    if ms is None:
        return None
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).isoformat().replace("+00:00", "Z")


def _new_amount() -> dict[str, int]:
    return {"requests": 0, "input": 0, "output": 0, "tokens": 0, "elapsed_ms": 0}


def _add_amount(bucket: dict[str, int], inp: int, out: int, elapsed: int) -> None:
    bucket["requests"] += 1
    bucket["input"] += inp
    bucket["output"] += out
    bucket["tokens"] += inp + out
    bucket["elapsed_ms"] += elapsed


_LATEST_RECEIPT_SQL = """
SELECT r.pos, r.value
FROM receipt r
JOIN (
    SELECT pos, MAX(version) AS version
    FROM receipt
    WHERE version <= ?
    GROUP BY pos
) latest USING (pos, version)
ORDER BY r.pos
"""


def load_mandate_readonly(db_path: str | Path) -> dict[str, Any]:
    """Load a committed mandate snapshot via SQLite read-only URI mode."""
    resolved = Path(db_path).resolve()
    if not resolved.is_file():
        raise FileNotFoundError(f"Mandate DB not found: {resolved}")
    uri = f"file:{resolved.as_posix()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=5.0, isolation_level=None)
    in_tx = False
    try:
        conn.execute("PRAGMA busy_timeout = 5000")
        conn.execute("PRAGMA query_only = ON")
        conn.execute("BEGIN")
        in_tx = True
        user_version = conn.execute("PRAGMA user_version").fetchone()[0]
        if user_version != 1:
            raise ValueError(f"Unsupported mandate DB user_version={user_version}")
        head_row = conn.execute(
            "SELECT id, version, revision, updated, works, receipts, cursors, baseline "
            "FROM head WHERE singleton=1"
        ).fetchone()
        if head_row is None:
            raise ValueError("Missing head row in mandate DB")
        head = {
            "id": head_row[0],
            "version": int(head_row[1]),
            "revision": int(head_row[2]),
            "updated": int(head_row[3]),
            "works": int(head_row[4]),
            "receipts": int(head_row[5]),
            "cursors": int(head_row[6]),
            "baseline": head_row[7],
        }
        state_rows = conn.execute("SELECT name, value FROM state").fetchall()
        mandate: dict[str, Any] = {str(name): json.loads(value) for name, value in state_rows}
        mandate["updated"] = head["updated"]

        work_rows = conn.execute("SELECT pos, value FROM work ORDER BY pos").fetchall()
        if len(work_rows) != head["works"]:
            raise ValueError(f"Work row count mismatch: {len(work_rows)} != {head['works']}")
        works = []
        for idx, (pos, value) in enumerate(work_rows):
            if int(pos) != idx:
                raise ValueError(f"Work row order mismatch at pos={pos}, expected {idx}")
            works.append(json.loads(value))

        cursor_rows = conn.execute("SELECT pos, value FROM cursor").fetchall()
        if len(cursor_rows) != head["cursors"]:
            raise ValueError(f"Cursor row count mismatch: {len(cursor_rows)} != {head['cursors']}")
        allowed_cursor_keys = {"probeRevision", "checkedThrough", "probeGap"}
        for pos, value in cursor_rows:
            idx = int(pos)
            payload = json.loads(value)
            if idx < 0 or idx >= len(works) or any(k not in allowed_cursor_keys for k in payload):
                raise ValueError(f"Invalid cursor entry at pos={pos}")
            works[idx].update(payload)

        receipt_rows = conn.execute(_LATEST_RECEIPT_SQL, (head["version"],)).fetchall()
        if len(receipt_rows) != head["receipts"]:
            raise ValueError(f"Receipt row count mismatch: {len(receipt_rows)} != {head['receipts']}")
        receipts = []
        for idx, (pos, value) in enumerate(receipt_rows):
            if int(pos) != idx:
                raise ValueError(f"Receipt row order mismatch at pos={pos}, expected {idx}")
            receipts.append(json.loads(value))

        revisions = mandate.get("revisions") or []
        if mandate.get("id") != head["id"] or not revisions or revisions[-1].get("version") != head["revision"]:
            raise ValueError("Mandate revision mismatch with head table")
        mandate["work"] = works
        mandate["receipts"] = receipts
        mandate["_head"] = head
        mandate["_snapshot_consistent"] = True
        return mandate
    finally:
        if in_tx:
            try:
                conn.execute("ROLLBACK")
            except sqlite3.Error:
                pass
        conn.close()


def _usage_sample_end_ms(item: dict[str, Any]) -> int | None:
    return _parse_iso_ms(item.get("endedAt") or item.get("at"))


def _usage_dedupe_key(rid: str, item: dict[str, Any]) -> str:
    turn_id = item.get("turnId")
    if turn_id:
        return json.dumps([item.get("instanceId"), turn_id], separators=(",", ":"), ensure_ascii=False)
    return json.dumps(
        [rid, item.get("startedAt"), item.get("endedAt") or item.get("at")],
        separators=(",", ":"),
        ensure_ascii=False,
    )


def _usage_entries_conflict(old: dict[str, Any], new: dict[str, Any]) -> bool:
    old_inv = old.get("investment") if isinstance(old.get("investment"), dict) else {}
    new_inv = new.get("investment") if isinstance(new.get("investment"), dict) else {}
    old_out = old.get("outcome") if isinstance(old.get("outcome"), dict) else {}
    new_out = new.get("outcome") if isinstance(new.get("outcome"), dict) else {}
    return (
        old_inv.get("receipt") != new_inv.get("receipt")
        or old_inv.get("work") != new_inv.get("work")
        or old_inv.get("mandate") != new_inv.get("mandate")
        or old.get("input") != new.get("input")
        or old.get("output") != new.get("output")
        or old.get("cachedInput") != new.get("cachedInput")
        or old.get("costUsd") != new.get("costUsd")
        or old.get("costSource") != new.get("costSource")
        or old.get("usageStatus") != new.get("usageStatus")
        or old_out.get("status") != new_out.get("status")
        or old.get("actualModel") != new.get("actualModel")
        or _usage_sample_end_ms(old) != _usage_sample_end_ms(new)
    )


def index_usage_samples(samples: Iterable[dict[str, Any]]) -> tuple[dict[str, list[dict[str, Any]]], dict[str, int]]:
    """Index raw usage entries by investment.receipt without overwriting earlier rows.

    Exact turn duplicates keep the first row and record conflicts if substantive
    fields differ. Distinct turns sharing a receipt are all retained in time order.
    """
    by_receipt: dict[str, list[dict[str, Any]]] = {}
    seen_by_key: dict[str, dict[str, Any]] = {}
    stats = {
        "linked_investment": 0,
        "duplicate_receipt_links": 0,
        "exact_turn_duplicates": 0,
        "multi_turn_receipt_links": 0,
        "usage_conflicts": 0,
    }
    for item in samples:
        if not isinstance(item, dict):
            continue
        inv = item.get("investment")
        if not isinstance(inv, dict):
            continue
        rid_raw = inv.get("receipt")
        if not rid_raw:
            stats["usage_conflicts"] += 1
            continue
        rid = str(rid_raw)
        stats["linked_investment"] += 1
        dkey = _usage_dedupe_key(rid, item)
        prev = seen_by_key.get(dkey)
        if prev is not None:
            stats["duplicate_receipt_links"] += 1
            stats["exact_turn_duplicates"] += 1
            if _usage_entries_conflict(prev, item):
                stats["usage_conflicts"] += 1
            continue
        seen_by_key[dkey] = item
        bucket = by_receipt.setdefault(rid, [])
        if bucket:
            stats["duplicate_receipt_links"] += 1
            stats["multi_turn_receipt_links"] += 1
        bucket.append(item)
    for bucket in by_receipt.values():
        if len(bucket) > 1:
            bucket.sort(key=lambda s: _usage_sample_end_ms(s) if _usage_sample_end_ms(s) is not None else -1)
    return by_receipt, stats


def _normalize_usage_index(
    usage_by_receipt: dict[str, Any] | None,
) -> dict[str, list[dict[str, Any]]]:
    if not usage_by_receipt:
        return {}
    normalized: dict[str, list[dict[str, Any]]] = {}
    for rid, val in usage_by_receipt.items():
        if isinstance(val, list):
            normalized[rid] = [x for x in val if isinstance(x, dict)]
        elif isinstance(val, dict):
            normalized[rid] = [val]
    return normalized


def volume_at_close(rows, width, close, cutoff):
    """Compare adjacent complete bars strictly within one product and one availability cutoff."""
    if not all(type(value) is int and value > 0 for value in (width, close, cutoff)) or close > cutoff:
        return None
    groups: dict[int, list[dict]] = {}
    for row in rows:
        end, start, seen = row.get("close_at"), row.get("t"), row.get("available_at")
        if (any(type(x) is not int for x in (end, start, seen))
                or not start < end <= seen <= cutoff or not close - 20 * width <= end <= close):
            continue
        groups.setdefault(end, []).append(row)
    series = []
    source = None
    for i in range(21):
        values = groups.get(close - width * i, [])
        if len(values) != 1:
            break
        bar = values[0]
        unit = (bar.get("source"), bar.get("quote_unit"))
        vol = bar.get("v")
        if (not all(unit) or source and source != unit or bar["close_at"] - bar["t"] != width
                or type(vol) not in (int, float) or vol < 0 or not math.isfinite(vol)):
            break
        series.append(vol)
        source = unit
    if len(series) < 2 or series[1] <= 0 or not math.isfinite(series[0] / series[1]):
        return None
    mean = math.fsum(series[1:]) / 20 if len(series) == 21 else None
    return {"volume": series[0], "previous": series[1], "ratio": series[0] / series[1],
            "mean": mean, "mean_ratio": series[0] / mean if mean else None}


def utc_matches(timestamp, display):
    try:
        return type(timestamp) is int and display == datetime.fromtimestamp(
            timestamp, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    except (OverflowError, OSError, ValueError):
        return False


def study_window(closes, width):
    if not closes or type(width) is not int or width <= 0 or any(type(t) is not int for t in closes):
        return None
    ordered = sorted(closes)
    if any(b-a != width for a, b in zip(ordered, ordered[1:])):
        return None
    return ordered[0]-width, ordered[-1]


def study_sign(method, first, signal):
    if method == "drift":
        return 1
    return ((signal > first)-(signal < first)) * (-1 if method == "reversal" else 1)


def checked_returns(rows, horizon, method, width, end, stats, ranges=None):
    stride = horizon if method == "drift" else 2*horizon + 1
    returns, windows = [], []
    for idx in range(stride, len(rows), stride):
        segment = rows[idx-stride:idx+1]
        if not study_window([b["close_at"] for b in segment], width) or any(
                b["t"] + width != b["close_at"] or b["available_at"] > end for b in segment):
            continue
        first, signal, entry, last = rows[idx-stride], rows[idx-stride+horizon], rows[idx-horizon], rows[idx]
        if method != "drift" and max(first["available_at"], signal["available_at"]) >= entry["close_at"]:
            continue
        direction = study_sign(method, first["c"], signal["c"])
        if direction:
            returns.append(direction*(last["c"]/entry["c"]-1))
            windows.append([first["close_at"], last["close_at"]])
    if ranges is not None and ranges != windows or stats.get("n") != len(returns):
        return False
    if not returns:
        return "raw_mean" not in stats
    return (stats.get("start") == windows[0][0] and stats.get("end") == windows[-1][1]
            and math.isclose(stats["raw_mean"], math.fsum(returns)/len(returns), abs_tol=1e-14))


def order_counts(values, target):
    return (sum(v < target for v in values), sum(v == target for v in values)-1, sum(v > target for v in values))


def matches_order_hash(result, original, expected):
    keys = [k for k in result["fields"] if k in
            ("o", "h", "l", "c", "v", "q", "taker_buy_ratio", "taker_buy_volume", "taker_sell_volume")]
    if len(keys) != 1 or result.get("group") != "bars" or result.get("aggregate") != "rows":
        return False
    column = keys[0]
    rows = sorted(result["rows"], key=lambda b: b["close_at"], reverse=True)
    closes = [b["close_at"] for b in rows]
    if not 2 <= len(rows) <= 64 or not study_window(closes, original["scope"]["interval"]):
        return False
    item = next(i for i in original["instruments"] if i["product"]["id"] == result["product"]["id"])
    source = {b["close_at"]: b for b in item["data"]["bars"]}
    if any(b[column] != source[b["close_at"]][column] or b["source"] != rows[0]["source"] or
           b["quote_unit"] != rows[0]["quote_unit"] or b["source"] != source[b["close_at"]]["source"]
           for b in rows):
        return False
    values = [r[column] for r in rows]
    less, ties, greater = order_counts(values, values[0])
    by_close = [[r["close_at"], 1+sum(v > r[column] for v in values)] for r in rows]
    stats = dict(column=column, scope="returned rows", columns=["close_at", "rankDescending"], byClose=by_close,
                 latest=dict(close_at=closes[0], denominator=len(rows)-1, less=less, equalOthers=ties, greater=greater))
    return _proof_hash(stats) == expected


def valid_reflection(state, enabled, reported, frozen, ended, tail, calls):
    if not enabled or state not in ("skipped", "invalid", "failed", "retained", "budget") or not 1 <= calls <= 6:
        return False
    if state == "budget":
        return not tail and frozen is None
    if len(tail) != 1 or tail[0][0] != "model" or calls < 2:
        return False
    _, begin, finish = tail[0]
    if not all(type(t) is int for t in (reported, begin, finish, ended)) or not reported <= begin <= finish <= ended:
        return False
    return type(frozen) is int and finish <= frozen <= ended if state == "retained" else frozen is None


def check_projection(projection, run, refs, root, width):
    if run["runId"] != run["group"] or not all(_is_sha256(projection.get(key))
            for key in ("version", "signature", "source", "queryHash")):
        return False
    ref = projection.get("ref")
    read = next((r for r in run["receipts"] if r.get("ref") == ref), {})
    if not (read.get("publicResult") == read.get("result") == projection["source"]
            and read.get("name") == "fields" and read.get("status") == "AVAILABLE"
            and any(c.get("ref") == ref and c.get("use") == "adopt" for c in refs)):
        return False
    result, err = _read_verified_object(root, projection["source"])
    if err or not result or result.get("group") != "bars" or result.get("aggregate") != "rows":
        return False
    closes = [b["close_at"] for b in result.get("rows", [])]
    return (len(closes) == projection["count"] and 0 < len(closes) <= 64
            and study_window(closes, width) == (projection["start"], projection["end"])
            and projection["end"] <= run["cutoff"])


def check_lookup(run, read, group, path):
    proof = read["lookup"]
    if not group or group is run or any(group[k] != run[k] for k in (
            "mandate", "operator", "revision", "agent", "identityVersion", "selectionHash", "group")):
        return False
    if not (group["runId"] == run["group"] and group["rootWork"] != run["rootWork"]
            and group["cutoff"] < run["cutoff"] and group["endedAt"] <= run["startedAt"]
            and read["at"] < min(group.get("withdrawnAt", math.inf), group["endedAt"] + 1800000)):
        return False
    terminal = next((r for r in group["receipts"] if r["kind"] == "report" and r.get("projection")), {})
    if (not terminal or proof.get("version") != terminal["projection"]["version"]
            or read["status"] != "AVAILABLE"):
        return False
    mode = proof.get("mode")
    tools = {"search": "memory_search", "read": "memory_read", "applied": "skill", "repeated": "fields"}
    if mode not in tools or tools[mode] != read["name"]:
        return False
    if mode == "read" and "search" not in path or mode == "applied" and "read" not in path:
        return False
    path.add(mode)
    return True


def valid_holdout_ranges(ranges, split, cutoff, count):
    return (isinstance(ranges, list) and len(ranges) == count
            and all(isinstance(pair, list) and len(pair) == 2
                    and all(type(t) is int for t in pair)
                    and split < pair[0] < pair[1] <= cutoff
                    and (not i or ranges[i-1][1] <= pair[0])
                    for i, pair in enumerate(ranges)))


def check_drill_study(result, original, cutoff):
    product = result.get("product", {}).get("id")
    item = next((i for i in original["instruments"] if i["product"]["id"] == product), None)
    if not item or product not in original["scope"]["products"]:
        return False
    rows = [r for r in item["data"].get("bars", []) if r["t"] < r["close_at"] <= r["available_at"] <= cutoff]
    if not rows or result.get("sample_bounds") != [rows[0]["t"], rows[-1]["close_at"]]:
        return False
    design, training, holdout = (result.get(k) or {} for k in ("design", "training", "holdout"))
    split = rows[len(rows)*7//10]["t"]
    missing = set(result.get("unknowns") or [])
    partial_cost = result.get("fee_bps_per_side") is None or result.get("slippage_bps_per_side") is None
    n, width, horizon, method = holdout.get("n"), original["scope"]["interval"], result.get("horizon_bars"), result.get("method")
    if type(horizon) is not int or not 0 < horizon <= 2000 or result.get("interval") != width:
        return False
    if method in ("drift", "momentum", "reversal"):
        index = len(rows)*7//10
        if not (checked_returns(rows[:index], horizon, method, width, split, training)
                and checked_returns(rows[index:], horizon, method, width, cutoff, holdout, result.get("holdout_ranges"))):
            return False
    elif method != "experiment":
        return False
    if partial_cost and any("after_fee_slippage" in stats for stats in (training, holdout)):
        return False
    return (result.get("diagnosticOnly") is True and result.get("independent_validation") is False
            and result.get("realized_profit") is None and _is_sha256(result.get("input"))
            and design.get("as_of") == cutoff and design.get("split") == "chronological_70_30"
            and design.get("split_at") == split and type(n) is int and n >= 0
            and (training.get("n") == 0 or 0 < training.get("end", 0) <= split)
            and valid_holdout_ranges(result.get("holdout_ranges"), split, cutoff, n)
            and (not partial_cost or "FEE_OR_SLIPPAGE_UNKNOWN" in missing)
            and (item["product"]["kind"] != "PERPETUAL" or "FUNDING_SETTLEMENT_NOT_INCLUDED" in missing)
            and (n >= 10 or "SHORT_HOLDOUT" in missing))


def valid_review_report(assessment, cites, action, settled):
    used = {c.get("ref") for c in cites if c.get("use") in ("cite", "adopt")}
    result = assessment.get("result")
    if "prior" not in used or ("reviewResult" in used) != settled:
        return False
    if not settled and (action != "unresolved" or result != "inconclusive"):
        return False
    if result == "inconclusive":
        return assessment.get("gap") in ("missing_evidence", "immature", "untestable", "other")
    return not assessment.get("gap") and (result == "supported" or (
        result == "refuted" and _is_sha256(assessment.get("revision"))))


def _review_window(m, objects_dir, run, obs):
    wid, cutoff = run["reviewWork"], run["cutoff"]
    work = next((w for w in m["work"] if w["id"] == wid), {})
    view = next((v for v in m["views"] if v["work"] == wid), {})
    report, error = _read_verified_object(Path(objects_dir), work.get("artifact"))
    if (error or not report or wid == run["rootWork"] or work.get("state") != "done"
            or work.get("revision") != run["revision"] or not work.get("finished")
            or work["finished"] > cutoff*1000 or view.get("withdrawn")
            or any(work.get(k) for k in ("stage", "once", "parent", "revisit", "scenario"))
            or any(view.get(k) != report.get(k) for k in
                   ("work", "id", "snapshot", "revision", "claim", "invalidation", "at"))):
        return None
    original, error = _read_verified_object(Path(objects_dir), report["snapshot"])
    window = report["reviewWindow"]
    width, product = window["interval"], window["products"][0]
    if (error or not original or len(window["products"]) != 1 or product not in obs["scope"]["products"]
            or not 1 <= window["bars"] <= 24 or width != obs["scope"]["interval"]
            or original["scope"]["interval"] != width or window["pool"] != obs["scope"]["pool"]
            or original["scope"]["pool"] != window["pool"] or report["at"] >= cutoff*1000
            or any(view["reviewWindow"].get(k) != window.get(k) for k in
                   ("pool", "interval", "until", "products", "bars"))):
        return None
    rows = next(i for i in original["instruments"] if i["product"]["id"] == product)["data"]["bars"]
    base = next(b for b in reversed(rows) if b["t"]+width == b["close_at"]
                and b["close_at"] <= b["available_at"] <= original["as_of"] and b["c"] > 0)
    first = (max(original["as_of"], report["at"]//1000)//width+1)*width
    if first+(window["bars"]-1)*width != window["until"]:
        return None
    contexts = {"prior": work["artifact"]}
    outcome = view.get("outcome") or {}
    if (outcome.get("status") != "MARKET_ONLY" or window["until"] > cutoff
            or outcome["assessedAt"] > cutoff*1000):
        return contexts, None
    proof, error = _read_verified_object(Path(objects_dir), outcome["evidence"])
    if (error or not proof or proof["decision"] != report["id"] or proof["snapshot"] != report["snapshot"]
            or proof["interval"] != width or proof["first"] != first or proof["until"] != window["until"]
            or proof["observedThrough"]*1000 != outcome["assessedAt"] or len(proof["samples"]) != 1):
        return None
    sample = proof["samples"][0]
    if (sample["product"] != product or len(sample["closes"]) != window["bars"]
            or any(sample["baseline"].get(k) != base.get(k) for k in
                   ("t", "close_at", "available_at", "source", "quote_unit", "c"))):
        return None
    moves = []
    for i, row in enumerate(sample["closes"]):
        if (row["t"]+width != row["close_at"] or row["close_at"] != first+i*width or row["c"] <= 0
                or not row["close_at"] <= row["available_at"] <= proof["observedThrough"] <= cutoff
                or any(row.get(k) != base.get(k) for k in ("source", "quote_unit"))):
            return None
        moves.append(row["c"]/base["c"]-1)
    finding = next(f for f in outcome["findings"] if f["product"] == product)
    if (finding["state"] != "MARKET_ONLY" or finding.get("actualFill") is not None
            or finding.get("realizedReturn") is not None or finding["marketChange"] != moves[-1]):
        return None
    contexts["reviewResult"] = outcome["evidence"]
    return contexts, moves


def verify_drill_outputs(mandate, objects_dir, start, end):
    """Check content digests, actual time boundaries, parent links and referenced reads independently."""
    summary = dict(completed=0, stopped=0, withdrawn=0, verified_reads=0, issues=0,
                   missing_windows=0, volume_windows=[], review_windows=[], checked_studies=0,
                   projections=0, checked_ranks=0, reflections={}, lookups=dict(search=0, read=0, applied=0, repeated=0))
    groups = {d["runId"]: d for d in mandate.get("drills", [])}
    for run in mandate.get("drills", []):
        if not start <= (run.get("endedAt") or run.get("createdAt", 0)) < end:
            continue
        if run.get("withdrawnAt") and run["withdrawnAt"] < end:
            summary["withdrawn"] += 1
        if not run.get("startedAt"):
            continue
        view = next((v for v in mandate["views"] if v["work"] == run["rootWork"]), None)
        original, error = _read_verified_object(Path(objects_dir), run.get("snapshot"))
        cutoff = run["cutoff"]
        if (error or not view or view["snapshot"] != run.get("snapshot") or view["revision"] != run["revision"]
                or not original or original.get("as_of", 0) < cutoff or run["operator"] != mandate.get("owner")
                or run["mandate"] != mandate["id"] or run.get("origin") != "manual_drill"):
            summary["issues"] += 1
            continue
        width = original["scope"]["interval"]
        valid = set()
        seen, plans, path = set(), set(), set()
        contexts = {}
        if run.get("reviewWork"):
            try:
                check = _review_window(mandate, objects_dir, run, original)
            except (KeyError, IndexError, StopIteration, TypeError, ValueError, ZeroDivisionError):
                check = None
            if not check:
                summary["issues"] += 1
                continue
            contexts, moves = check
            summary["review_windows"].append(dict(cutoff=cutoff, changes=moves))
        close = run.get("volumeClose")
        observed = False
        if close is not None:
            item = original["instruments"][0]
            expected = volume_at_close(item["data"].get("bars", []), width, close, cutoff)
            if not expected:
                summary["missing_windows"] += 1
            else:
                summary["volume_windows"].append(dict(close=close, **expected))
        for r in run["receipts"]:
            if r.get("parent") and r["parent"] not in plans:
                summary["issues"] += 1
            if r["kind"] == "plan":
                plans.add(r["id"])
            if r["kind"] == "context" and contexts:
                ref = r.get("ref")
                if ref in seen or ref not in contexts or r.get("result") != contexts[ref]:
                    summary["issues"] += 1
                else:
                    seen.add(ref)
            if r["kind"] == "context" and run.get("includeNews") and r.get("ref") == "trigger.news":
                root = next((w for w in mandate["work"] if w["id"] == run["rootWork"]), {})
                if any(e["kind"] == "news" and e["at"] <= e["available_at"] <= cutoff
                       for e in root.get("scanEvents", [])):
                    seen.add(r["ref"])
            if r["kind"] == "report":
                summary["completed"] += 1
                cites = r.get("citations", [])
                if r.get("reflection"):
                    state = r["reflection"]
                    tail = run["receipts"][run["receipts"].index(r)+1:]
                    bounds = [(q.get("kind"), q.get("at"), q.get("endedAt")) for q in tail]
                    enabled = (run.get("reflect") is True and run["runId"] == run["group"]
                               and run["effect"] == "observe" and not run.get("reviewWork")
                               and not run.get("includeNews") and run.get("volumeClose") is None)
                    count = sum(t.get("kind") == "model" for t in run["receipts"])
                    if valid_reflection(state, enabled, r["endedAt"], r.get("projection", {}).get("at"),
                                        run["endedAt"], bounds, count):
                        summary["reflections"][state] = summary["reflections"].get(state, 0) + 1
                    else:
                        summary["issues"] += 1
                if r.get("projection"):
                    if check_projection(r["projection"], run, cites, Path(objects_dir), width):
                        summary["projections"] += 1
                    else:
                        summary["issues"] += 1
                if contexts and not valid_review_report(r.get("assessment") or {}, cites, r["name"],
                                                        "reviewResult" in contexts):
                    summary["issues"] += 1
                if (not cites or any(u.get("ref") not in seen for u in cites)
                        or close is not None and ((not expected and r["name"] != "unresolved")
                            or expected and not any(u["ref"] in valid and u["use"] != "reject" for u in cites))):
                    summary["issues"] += 1
                observed = True
            if r["kind"] != "read":
                continue
            ref = r.get("ref")
            if not ref or ref in seen:
                summary["issues"] += 1
                continue
            seen.add(ref)
            if r.get("lookup"):
                if check_lookup(run, r, groups.get(run["group"]), path):
                    summary["lookups"][r["lookup"]["mode"]] += 1
                else:
                    summary["issues"] += 1
            if r.get("status") != "AVAILABLE" or r["name"] not in ("fields", "evidence", "skill", "study"):
                continue
            result, error = _read_verified_object(Path(objects_dir), r.get("publicResult"))
            if (error or not result or r["publicResult"] != r.get("result") or result.get("ref") != ref
                    or result.get("as_of") != cutoff or result.get("interval") != width
                    or result.get("available_at", 0) > cutoff):
                summary["issues"] += 1
                continue
            order_hash = (r.get("fieldsView") or {}).get("orderHash")
            if order_hash:
                try:
                    aligned = matches_order_hash(result, original, order_hash)
                except (KeyError, IndexError, TypeError, ValueError, StopIteration):
                    aligned = False
                if aligned:
                    summary["checked_ranks"] += 1
                else:
                    summary["issues"] += 1
            if r["name"] == "study":
                try:
                    verified = check_drill_study(result, original, cutoff)
                except (KeyError, IndexError, TypeError, ValueError, ZeroDivisionError, OverflowError):
                    verified = False
                if verified:
                    summary["checked_studies"] += 1
                else:
                    summary["issues"] += 1
                continue
            packs = result.get("instruments") or [{
                "product": (result.get("product") or {}).get("id"), "bars": result.get("rows", [])}]
            for pack in packs:
                if pack.get("product") not in original["scope"]["products"]:
                    summary["issues"] += 1
                for row in pack.get("bars", []):
                    event = row.get("close_at", row.get("t", row.get("timestamp")))
                    if not (isinstance(event, int) and event <= row.get("available_at", -1) <= cutoff
                            and event <= row.get("flow_available_at", event) <= cutoff):
                        summary["issues"] += 1
                    elif "closedUTC" in row and not utc_matches(event, row["closedUTC"]):
                        summary["issues"] += 1
                    if "opened_at" in row and (type(row["opened_at"]) is not int or row["opened_at"] + width != event):
                        summary["issues"] += 1
                    for display, stamp in (("availableUTC", "available_at"), ("flowAvailableUTC", "flow_available_at")):
                        if display in row and not utc_matches(row.get(stamp), row[display]):
                            summary["issues"] += 1
                    if close is not None and expected and event == close and row.get("v") == expected["volume"]:
                        valid.add(ref)
            summary["verified_reads"] += 1
        if not observed:
            summary["stopped"] += 1
    return summary


def drill_spend(mid, runs, rows, start, end, natural_ids=()):
    """Reconcile manual usage by host receipt, keeping both failed turns and unbound spend."""
    total = dict.fromkeys(("requests", "input", "output", "cachedInput", "failed", "unknownUsage",
                           "unknownCost", "reportedMicros", "estimatedMicros", "duplicates", "conflicts",
                           "unattributedTokens", "unmatched"), 0)
    expected, charged, outside = {}, {}, set()
    natural = set(natural_ids)
    for run in runs:
        for r in run.get("receipts", []):
            if r.get("kind") != "model":
                continue
            rid = r["id"]
            if rid in natural or rid in expected:
                total["conflicts"] += 1
            expected[rid] = (run, r)

    for row in rows:
        d = row.get("drill") or {}
        if d.get("mandate") != mid and (row.get("investment") or {}).get("mandate") != mid:
            continue
        rid, at = d.get("receipt"), _usage_sample_end_ms(row)
        if at is not None and not start <= at < end:
            outside.add(rid)
            continue
        run, receipt = expected.get(rid, ({}, {}))
        counts = [row.get("input"), row.get("output"), row.get("cachedInput") or 0]
        valid = all(type(n) is int and 0 <= n <= 2**53 - 1 for n in counts)
        if (not rid or row.get("investment") is not None or row.get("turnId") != rid
                or d.get("origin") != "manual_drill" or not valid or counts[2] > counts[0]
                or any(run.get(key) != d.get(key) for key in ("mandate", "rootWork", "runId", "revision", "origin"))
                or at is None or not receipt.get("endedAt") or not receipt["at"] <= at <= receipt["endedAt"]):
            total["conflicts"] += 1
            if valid:
                total["unattributedTokens"] += sum(counts[:2])
            continue
        if rid in charged:
            if charged[rid] == row:
                total["duplicates"] += 1
            else:
                total["conflicts"] += 1
                total["unattributedTokens"] += sum(counts[:2])
            continue
        charged[rid] = row
        success = (row.get("outcome") or {}).get("status") == "ok"
        usage = receipt.get("usage") or {}
        if ((receipt.get("status") == "received") != success or
                [(usage.get(k) or 0) for k in ("input", "output", "cachedInput")] != counts):
            total["conflicts"] += 1
        total["requests"] += 1
        total["failed"] += int(not success)
        total["unknownUsage"] += int(not usage or row.get("usageStatus") != "complete")
        for key, value in zip(("input", "output", "cachedInput"), counts):
            total[key] += value
        amount = row.get("costUsd")
        micros = (math.floor(amount * 1_000_000 + 0.5) if type(amount) in (int, float)
                  and math.isfinite(amount) and amount >= 0 else None)
        if micros is not None and row.get("costSource") == "reported":
            total["reportedMicros"] += micros
        else:
            total["unknownCost"] += 1
            if micros is not None and row.get("costSource") == "estimated":
                total["estimatedMicros"] += micros
    total["unmatched"] = sum(1 for rid, (_, r) in expected.items()
                             if start <= (r.get("endedAt") or r["at"]) < end
                             and rid not in charged and rid not in outside)
    return total


def load_usage_jsonl(paths: Iterable[str | Path], *, manual: list | None = None) -> tuple[dict[str, list[dict[str, Any]]], dict[str, int]]:
    """Load raw usage JSONL files and index entries by investment.receipt without overwriting."""
    raw_items: list[dict[str, Any]] = []
    file_stats = {"files": 0, "lines": 0, "malformed": 0}
    for raw_path in paths:
        path = Path(raw_path)
        if not path.is_file():
            raise FileNotFoundError(f"Usage JSONL not found: {path}")
        file_stats["files"] += 1
        with path.open("r", encoding="utf-8") as handle:
            for line in handle:
                text = line.strip()
                if not text:
                    continue
                file_stats["lines"] += 1
                try:
                    item = json.loads(text)
                except ValueError:
                    file_stats["malformed"] += 1
                    continue
                if not isinstance(item, dict):
                    file_stats["malformed"] += 1
                    continue
                if "drill" in item:
                    if not isinstance(item.get("drill"), dict):
                        file_stats["malformed"] += 1
                    elif manual is not None:
                        manual.append(item)
                    continue
                raw_items.append(item)
    by_receipt, idx_stats = index_usage_samples(raw_items)
    return by_receipt, {**file_stats, **idx_stats}


def request_dedupe_key(mandate_id: str, receipt: dict[str, Any]) -> str:
    req = receipt.get("request")
    if req:
        model = receipt.get("model") or {}
        return json.dumps([receipt.get("source"), model.get("instanceId"), req])
    return json.dumps([mandate_id, receipt.get("id")])


def reconstruct_lineage(mandate: dict[str, Any]):
    work_by_id = {w["id"]: w for w in mandate.get("work") or []}
    receipt_by_id = {r["id"]: r for r in mandate.get("receipts") or []}
    attention_links: dict[str, str] = {}
    for r in mandate.get("receipts") or []:
        if r.get("kind") != "event" or r.get("status") != "attention" or not r.get("ref"):
            continue
        parent = receipt_by_id.get(r["ref"])
        if not parent or parent.get("status") != "blocked":
            continue
        pw = work_by_id.get(parent.get("work"))
        cw = work_by_id.get(r.get("work"))
        if pw and cw and pw.get("revision") == cw.get("revision"):
            attention_links[cw["id"]] = pw["id"]

    def root_work(work_obj: dict[str, Any], *, follow_attention: bool) -> dict[str, Any]:
        seen: set[str] = set()
        curr = work_obj
        while curr["id"] not in seen:
            seen.add(curr["id"])
            parent_id = curr.get("parent") or (attention_links.get(curr["id"]) if follow_attention else None)
            if not parent_id:
                break
            nxt = work_by_id.get(parent_id)
            if not nxt or nxt.get("revision") != curr.get("revision"):
                break
            curr = nxt
        return curr

    return work_by_id, receipt_by_id, attention_links, root_work


def _is_finite_num(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _is_exact_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_nonneg_int(value: Any) -> bool:
    return _is_exact_int(value) and value >= 0


def _receipt_started_ms(receipt: dict[str, Any]) -> int:
    started = receipt.get("startedAtMs")
    return int(started) if _is_finite_num(started) else int(receipt.get("at") or 0)


def _receipt_completed_ms(receipt: dict[str, Any]) -> int:
    elapsed = receipt.get("elapsedMs")
    return _receipt_started_ms(receipt) + (int(elapsed) if _is_finite_num(elapsed) else 0)


def _is_measured_receipt(receipt: dict[str, Any]) -> bool:
    kind = receipt.get("kind")
    return (
        kind in ("model", "tool", "message", "input", "memory")
        or receipt.get("trigger") == "scout"
        or receipt.get("status") in ("blocked", "silent")
        or receipt.get("action") == "本人要求续做"
    )


def _delivery_status(rows: list[dict[str, Any]]) -> str:
    """Verify coherent delivery chain aligned with C06 05a090cfe:cost-proof.ts."""
    messages = [r for r in rows if r.get("kind") == "message"]
    if not messages:
        return "none"
    sent = [r for r in messages if r.get("status") == "sent"]
    if len(sent) > 1:
        return "duplicate"
    if not sent:
        return "unconfirmed"
    end = sent[0]
    if (
        not end.get("channel")
        or not end.get("message")
        or not end.get("ref")
        or messages[-1] is not end
    ):
        return "unconfirmed"
    end_at = int(end.get("at") or 0)
    for r in messages:
        if (
            r.get("ref") != end.get("ref")
            or r.get("work") != end.get("work")
            or r.get("action") != end.get("action")
            or int(r.get("at") or 0) > end_at
            or r.get("channel") != end.get("channel")
            or (r.get("message") is not None and r.get("message") != end.get("message"))
            or r.get("status") not in ("pending", "sending", "sent")
        ):
            return "unconfirmed"
    return "sent"


def recompute_window_accounting(
    mandate: dict[str, Any],
    usage_by_receipt: dict[str, Any],
    from_ms: int,
    until_ms: int,
    *,
    require_usage: bool = False,
    trial_costs: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Independently recompute UTC [from_ms, until_ms) accounting from raw receipts and usage."""
    work_by_id, _receipt_by_id, _links, root_work = reconstruct_lineage(mandate)
    usage_index = _normalize_usage_index(usage_by_receipt)
    usage_provided = require_usage or bool(usage_index)
    mid = mandate["id"]
    within = lambda ts: from_ms <= ts < until_ms

    seen_keys: set[str] = set()
    matched_usage_receipts: set[str] = set()
    total = _new_amount()
    business = _new_amount()
    correction = _new_amount()
    attention = _new_amount()
    attention_correction = _new_amount()
    correction_or_attention_union = _new_amount()
    blocked_work_amt = _new_amount()
    post_block = _new_amount()
    terminal_blocked = _new_amount()
    overlap_correction_and_blocked = _new_amount()
    cli_amt = _new_amount()
    failed_amt = _new_amount()
    auxiliary_amt = _new_amount()
    scout_amt = _new_amount()

    cache_reports = 0
    missing_cached_input_requests = 0
    cached_input_total = 0
    cache_reported_input_total = 0
    subsequent_total_requests = 0
    subsequent_all_input = 0
    subsequent_reported_requests = 0
    subsequent_cache_hits = 0
    subsequent_cached_input = 0
    subsequent_reported_input = 0
    seen_work_for_cache: set[str] = set()

    provider_elapsed_ms_total = 0
    unknown_elapsed_requests = 0
    estimated_cost_usd = 0.0
    estimated_cost_requests = 0
    known_cost_usd = 0.0
    known_cost_requests = 0
    unknown_cost_requests = 0
    unknown_usage = 0
    unmatched_usage = 0
    invalid_usage_links = 0
    duplicate_request_keys = 0
    ambiguous_usage_links = 0
    incomplete_requests = 0
    failures = 0
    manual_resumes = 0
    tool_calls = 0

    work_problem: dict[str, str] = {}
    work_tool_bytes: dict[str, list[int]] = defaultdict(list)
    work_all_starts: dict[str, list[int]] = defaultdict(list)
    work_all_ends: dict[str, list[int]] = defaultdict(list)
    work_has_billed_outside: set[str] = set()
    work_has_active_before_until: set[str] = set()
    work_has_unfinished_receipt: set[str] = set()
    first_block: dict[str, int] = {}
    measured_owners: dict[str, str] = {}
    billed_owners: set[str] = set()
    for event in mandate.get("receipts") or []:
        if event.get("kind") != "event" or event.get("status") != "blocked":
            continue
        when = event.get("at")
        source = work_by_id.get(event.get("work"))
        if source and _is_nonneg_int(when) and when < until_ms:
            key = root_work(source, follow_attention=False)["id"]
            first_block[key] = min(when, first_block.get(key, when))
    per_work_in_window: dict[str, dict[str, Any]] = {}
    message_groups: dict[tuple[Any, Any, Any], list[dict[str, Any]]] = defaultdict(list)
    view_messages: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    view_silents: Counter[tuple[str, str]] = Counter()
    silent_in_window = 0

    for r in mandate.get("receipts") or []:
        w = work_by_id.get(r.get("work"))
        if not w:
            if (r.get("kind") == "model" or r.get("trigger") == "scout") and within(int(r.get("at") or 0)):
                invalid_usage_links += 1
            continue
        owner = root_work(w, follow_attention=False)
        origin = root_work(owner, follow_attention=True)
        problem_id = str(origin.get("question") or origin["id"])

        r_start = _receipt_started_ms(r)
        r_end = _receipt_completed_ms(r)
        is_scout = r.get("kind") == "event" and r.get("trigger") == "scout"
        is_billed = r.get("kind") == "model" or is_scout

        if _is_measured_receipt(r):
            if int(r.get("at") or 0) < until_ms:
                work_has_active_before_until.add(owner["id"])
            if r.get("status") in ("requested", "unknown"):
                work_has_unfinished_receipt.add(owner["id"])
            if not is_billed:
                work_all_starts[owner["id"]].append(r_start)
                work_all_ends[owner["id"]].append(r_end)
                if within(r_end) and r.get("kind") != "memory":
                    measured_owners[owner["id"]] = problem_id

        if r.get("kind") == "event" and within(r_end):
            if r.get("status") == "silent":
                silent_in_window += 1
        if within(r_end) and (r.get("kind") == "input" or r.get("action") == "本人要求续做"):
            manual_resumes += 1
        if r.get("kind") == "tool" and within(r_end):
            tool_calls += 1
        if r.get("kind") == "event" and r.get("status") == "silent" and r.get("ref") and int(r.get("at") or 0) < until_ms:
            view_silents[(str(r.get("work") or ""), str(r["ref"]))] += 1
        if r.get("kind") == "message" and r.get("ref") and r_end < until_ms:
            view_messages[(str(r.get("work") or ""), str(r["ref"]))].append(r)
        if r.get("kind") == "message" and within(r_end):
            message_groups[(r.get("work"), r.get("ref") or r.get("id"), r.get("action"))].append(r)

        if not is_billed:
            continue

        raw_samples = usage_index.get(r["id"]) or []
        attached = [
            s for s in raw_samples
            if (not (s.get("investment") or {}).get("work") or (s.get("investment") or {})["work"] == r.get("work"))
            and (not (s.get("investment") or {}).get("mandate") or (s.get("investment") or {})["mandate"] == mid)
        ]
        if attached:
            matched_usage_receipts.add(r["id"])
        if len(attached) != len(raw_samples):
            invalid_usage_links += len(raw_samples) - len(attached)
            unmatched_usage += len(raw_samples) - len(attached)

        if r.get("status") == "requested":
            if within(int(r.get("at") or 0)):
                incomplete_requests += 1
            if not attached:
                continue

        key = request_dedupe_key(mid, r)
        if key in seen_keys:
            if within(int(r.get("at") or 0)):
                duplicate_request_keys += 1
            if attached:
                ambiguous_usage_links += 1
            continue
        seen_keys.add(key)

        calls: list[dict[str, Any] | None] = attached if attached else [None]
        receipt_elapsed_raw = r.get("elapsedMs")
        receipt_elapsed_val = int(receipt_elapsed_raw) if _is_nonneg_int(receipt_elapsed_raw) else None

        for call_index, sample in enumerate(calls):
            if sample is not None:
                finished_ms = _usage_sample_end_ms(sample)
                if finished_ms is None:
                    invalid_usage_links += 1
                    continue
                started_ms = _parse_iso_ms(sample.get("startedAt")) if sample.get("startedAt") else r_start
                if started_ms is None or started_ms > finished_ms:
                    invalid_usage_links += 1
                    continue
                if sample.get("actualModel") and r.get("actualModel") and sample["actualModel"] != r["actualModel"]:
                    invalid_usage_links += 1
                if (r.get("model") or {}).get("instanceId") and sample.get("instanceId") and (r["model"]["instanceId"] != sample["instanceId"]):
                    invalid_usage_links += 1
                if len(calls) > 1 and (not sample.get("turnId") or not isinstance(sample.get("outcome"), dict) or not sample["outcome"].get("status")):
                    ambiguous_usage_links += 1
                provider_elapsed: int | None = (finished_ms - started_ms) if sample.get("startedAt") else (receipt_elapsed_val if len(calls) == 1 else None)
            else:
                started_ms = r_start
                finished_ms = r_start + (receipt_elapsed_val or 0)
                provider_elapsed = receipt_elapsed_val

            work_all_starts[owner["id"]].append(started_ms)
            work_all_ends[owner["id"]].append(finished_ms)
            is_unknown_status = r.get("status") in ("requested", "unknown")
            if sample is not None and isinstance(sample.get("outcome"), dict) and sample["outcome"].get("status") and len(calls) > 1:
                ok = (not is_unknown_status) and sample["outcome"]["status"] == "ok"
            else:
                ok = (not is_unknown_status) and r.get("status") in ("received", "done") and (
                    not (sample and isinstance(sample.get("outcome"), dict) and sample["outcome"].get("status"))
                    or sample["outcome"]["status"] == "ok"
                )
            main = not (is_scout or r.get("source") == "cli" or w.get("stage") or r.get("trigger") == "intake")
            is_subsequent = w["id"] in seen_work_for_cache
            if main and ok and finished_ms < until_ms:
                seen_work_for_cache.add(w["id"])
            if not within(finished_ms):
                work_has_billed_outside.add(owner["id"])
                continue
            measured_owners[owner["id"]] = problem_id
            billed_owners.add(owner["id"])
            if usage_provided and sample is None:
                unmatched_usage += 1

            usage_obj = sample if usage_provided else r.get("usage")
            usage_status = (sample.get("usageStatus") if sample else r.get("usageStatus")) if usage_provided else r.get("usageStatus")
            if not ok and not is_unknown_status:
                failures += 1

            known = (
                isinstance(usage_obj, dict)
                and usage_status not in ("unavailable", "partial")
                and _is_nonneg_int(usage_obj.get("input"))
                and _is_nonneg_int(usage_obj.get("output"))
            )
            if not known:
                unknown_usage += 1
            inp = int(usage_obj["input"]) if known else 0
            out = int(usage_obj["output"]) if known else 0
            tok = inp + out
            r_elapsed = (receipt_elapsed_val or 0) if call_index == 0 else 0
            if is_scout:
                _add_amount(scout_amt, inp, out, r_elapsed)
            elif r.get("source") == "cli":
                _add_amount(cli_amt, inp, out, r_elapsed)
            elif not main:
                _add_amount(auxiliary_amt, inp, out, r_elapsed)
            if not ok and not is_unknown_status:
                _add_amount(failed_amt, inp, out, r_elapsed)

            _add_amount(total, inp, out, r_elapsed)
            if _is_nonneg_int(provider_elapsed):
                provider_elapsed_ms_total += int(provider_elapsed)
            else:
                unknown_elapsed_requests += 1

            work_problem[owner["id"]] = problem_id

            is_correction = main and (str(r.get("action") or "").startswith("负责人自纠") or (
                bool(r.get("ref")) and r.get("action") != "负责人判断"
            ))
            is_attention = owner.get("trigger") == "attention" or str(owner.get("event") or "").startswith("attention:")
            pw_entry = per_work_in_window.setdefault(
                owner["id"],
                {
                    "work_prefix": owner["id"][:10],
                    "problem_prefix": problem_id[:10],
                    "trigger": owner.get("trigger") or r.get("trigger") or "unknown",
                    "state": owner.get("state"),
                    "is_attention": is_attention,
                    "requests": 0,
                    "tokens": 0,
                    "correction_tokens": 0,
                    "primary_non_corr_tokens": 0,
                    "tool_bytes": [],
                },
            )
            pw_entry["requests"] += 1
            pw_entry["tokens"] += tok
            cost_usd = sample.get("costUsd") if sample else None
            source = sample.get("costSource") if sample else None
            valid_amount = _is_finite_num(cost_usd) and cost_usd >= 0
            if valid_amount and source == "estimated":
                estimated_cost_usd += cost_usd
                estimated_cost_requests += 1
            has_cost = valid_amount and source == "reported"
            if has_cost:
                known_cost_usd += cost_usd
                known_cost_requests += 1
            else:
                unknown_cost_requests += 1
            if trial_costs is not None:
                cost = trial_costs.setdefault(owner["id"], dict(tokens=0, unknown=0, usd=0.0, complete=True,
                                                               scout=False, failures=0))
                cost["tokens"] += tok
                cost["unknown"] += int(not known)
                cost["usd"] = cost["usd"] + cost_usd if has_cost and cost["usd"] is not None else None
                cost["scout"] |= is_scout
                cost["failures"] += int(not ok)
                cost["complete"] &= _is_nonneg_int(provider_elapsed) and not is_unknown_status and sample is not None

            if is_correction:
                pw_entry["correction_tokens"] += tok
                _add_amount(attention_correction if is_attention else correction, inp, out, r_elapsed)
            elif is_attention:
                _add_amount(attention, inp, out, r_elapsed)
            elif main and ok:
                pw_entry["primary_non_corr_tokens"] += tok
                _add_amount(business, inp, out, r_elapsed)
            if is_correction or is_attention:
                _add_amount(correction_or_attention_union, inp, out, r_elapsed)

            blocked_at = first_block.get(owner["id"])
            if blocked_at is not None:
                _add_amount(blocked_work_amt, inp, out, r_elapsed)
                if started_ms >= blocked_at:
                    _add_amount(post_block, inp, out, r_elapsed)
                if owner.get("state") == "blocked":
                    _add_amount(terminal_blocked, inp, out, r_elapsed)
                if is_correction:
                    _add_amount(overlap_correction_and_blocked, inp, out, r_elapsed)

            if not main or not ok:
                continue
            cached = usage_obj.get("cachedInput") if known else None
            if is_subsequent:
                subsequent_total_requests += 1
                subsequent_all_input += inp
            if _is_nonneg_int(cached) and int(cached) <= inp:
                clamped = int(cached)
                cache_reports += 1
                cached_input_total += clamped
                cache_reported_input_total += inp
                if is_subsequent:
                    subsequent_reported_requests += 1
                    subsequent_cached_input += clamped
                    subsequent_reported_input += inp
                    if clamped > 0:
                        subsequent_cache_hits += 1
            else:
                missing_cached_input_requests += 1

            pb = sample.get("promptBytes") if sample else None
            tools_bytes = ((pb.get("sections") or {}).get("tools")) if isinstance(pb, dict) else None
            if _is_finite_num(tools_bytes):
                work_tool_bytes[owner["id"]].append(int(tools_bytes))
                pw_entry["tool_bytes"].append(int(tools_bytes))

    orphan_usage_in_window = 0
    for rid, samples in usage_index.items():
        if rid in matched_usage_receipts:
            continue
        if any(
            (s.get("investment") or {}).get("mandate") == mid
            and (_usage_sample_end_ms(s) is not None and within(int(_usage_sample_end_ms(s) or 0)))
            for s in samples
        ):
            orphan_usage_in_window += 1

    # A later mandate revision cancels blocked roots and rewrites their finish
    # time. Check the original in-window handoff and recorded judgment instead.
    recorded = {
        (r.get("work"), r.get("ref")): r["at"]
        for r in mandate.get("receipts") or []
        if r.get("kind") == "event" and r.get("status") == "recorded"
        and _is_nonneg_int(r.get("at")) and within(r["at"])
    }
    completed_reviews = {}
    for view in mandate.get("views") or []:
        review = work_by_id.get(view.get("work"))
        if (review and review.get("trigger") == "attention" and review.get("state") == "done"
                and review.get("revision") == view.get("revision") and not view.get("withdrawn")
                and not view.get("scenario") and not review.get("revisit")
                and _is_nonneg_int(view.get("at")) and within(view["at"])
                and _is_nonneg_int(review.get("finished")) and view["at"] <= review["finished"] < until_ms
                and recorded.get((review["id"], view.get("id")), -1) >= view["at"]):
            completed_reviews[review["id"]] = view["at"]
    investigated = set()
    for link in mandate.get("receipts") or []:
        if link.get("kind") != "event" or link.get("status") != "attention" or link.get("work") not in completed_reviews:
            continue
        block = _receipt_by_id.get(link.get("ref"))
        if (block and block.get("kind") == "event" and block.get("status") == "blocked"
                and _links.get(link["work"]) == block.get("work")
                and _is_nonneg_int(block.get("at")) and _is_nonneg_int(link.get("at"))
                and from_ms <= block["at"] <= link["at"] <= completed_reviews[link["work"]]):
            investigated.add(block["work"])

    # Separate cross-window works across ALL measured receipts & owner finished timestamp
    cross_window_work_ids: set[str] = set()
    unfinished_work_ids: set[str] = set()
    for wid in measured_owners:
        wobj = work_by_id.get(wid) or {}
        finished = wobj.get("finished")
        starts = work_all_starts.get(wid) or []
        ends = work_all_ends.get(wid) or []
        if (
            wid in work_has_billed_outside
            or any(s < from_ms for s in starts)
            or any(e >= until_ms for e in ends)
            or (_is_finite_num(finished) and int(finished) >= until_ms
                and not (wobj.get("state") == "cancelled" and wid in investigated))
        ):
            cross_window_work_ids.add(wid)
        if (
            wid in work_has_unfinished_receipt
            or (wobj.get("state") in ("ready", "waiting", "running", "unknown") and wid in work_has_active_before_until)
        ):
            unfinished_work_ids.add(wid)
    cross_window_works = [wid[:10] for wid in cross_window_work_ids]
    unfinished_works = [wid[:10] for wid in unfinished_work_ids]

    # Delivery chain audit aligned with C06 05a090cfe
    delivery_statuses = [_delivery_status(rows) for rows in message_groups.values()]
    delivery_audit = {
        "sent": sum(1 for st in delivery_statuses if st == "sent"),
        "silent": silent_in_window,
        "unconfirmed": sum(1 for st in delivery_statuses if st == "unconfirmed"),
        "duplicate": sum(1 for st in delivery_statuses if st == "duplicate"),
    }

    # Non-withdrawn judgments inside [from_ms, until_ms): separate judged vs proven-effective original problems
    views_in_window = [
        v
        for v in mandate.get("views") or []
        if not v.get("withdrawn")
        and not v.get("scenario")
        and not (work_by_id.get(v.get("work")) or {}).get("revisit")
        and within(int(v.get("at") or 0))
    ]
    judgments = len(views_in_window)
    judged_works = len({v["work"] for v in views_in_window if v.get("work") in work_by_id})
    judgments_by_problem: Counter[str] = Counter()
    delivered: Counter[str] = Counter()
    settled: Counter[str] = Counter()
    verified: Counter[str] = Counter()
    for v in views_in_window:
        vw = v.get("work")
        if vw not in work_by_id:
            continue
        wobj = work_by_id[vw]
        owner_obj = root_work(wobj, follow_attention=False)
        origin_obj = root_work(owner_obj, follow_attention=True)
        pid = work_problem.get(vw, str(origin_obj.get("question") or origin_obj["id"]))
        judgments_by_problem[pid] += 1

        clean_done = (
            wobj.get("state") == "done"
            and _is_finite_num(wobj.get("finished")) and int(wobj["finished"]) < until_ms
            and owner_obj["id"] not in cross_window_work_ids
            and owner_obj["id"] not in unfinished_work_ids
            and v.get("action") not in (None, "", "unresolved")
        )
        vkey = (str(vw), str(v.get("id") or ""))
        sil_cnt = view_silents.get(vkey, 0)
        msg_rows = view_messages.get(vkey, [])
        delivery_proven = (sil_cnt == 1 and not msg_rows) or (sil_cnt == 0 and _delivery_status(msg_rows) == "sent")
        if delivery_proven:
            delivered[pid] += 1

        out_obj = v.get("outcome") if isinstance(v.get("outcome"), dict) else {}
        assessed_at = out_obj.get("assessedAt")
        rw = v.get("reviewWindow") if isinstance(v.get("reviewWindow"), dict) else None
        rw_until_ms = int(rw["until"]) * 1000 if (rw and _is_finite_num(rw.get("until"))) else None
        findings = out_obj.get("findings") if isinstance(out_obj.get("findings"), list) else []
        settled_proven = (
            out_obj.get("status") in ("MARKET_ONLY", "EXECUTED", "FILLED")
            and _is_finite_num(assessed_at) and int(assessed_at) < until_ms
            and not any(isinstance(f, dict) and f.get("state") == "INCOMPLETE" for f in findings)
            and (rw_until_ms is None or (rw_until_ms < until_ms and int(assessed_at) >= rw_until_ms))
        )
        if settled_proven:
            settled[pid] += 1
        if clean_done and delivery_proven and settled_proven:
            verified[pid] += 1

    def all_judgments(counts: Counter[str]) -> set[str]:
        return {pid for pid, n in judgments_by_problem.items() if counts[pid] == n}

    incomplete_problems = {measured_owners[wid] for wid in cross_window_work_ids | unfinished_work_ids}
    judged_problems = len(judgments_by_problem)
    effective_ids = all_judgments(verified) - incomplete_problems
    effective_problems = len(effective_ids)
    if trial_costs is not None:
        owners_per_problem = Counter(measured_owners.values())
        for wid, cost in trial_costs.items():
            pid = measured_owners[wid]
            cost["span"] = max(work_all_ends[wid]) - min(work_all_starts[wid])
            cost["complete"] &= pid in effective_ids and judgments_by_problem[pid] == owners_per_problem[pid] == 1
    unverified_judged_problems = judged_problems - effective_problems
    measured_problems = set(measured_owners.values())
    modeled_problems = {measured_owners[wid] for wid in billed_owners}
    distinct_problems = len(measured_problems)
    subsequent_missing_cache_requests = subsequent_total_requests - subsequent_reported_requests
    denom_clean = (
        effective_problems > 0
        and unknown_usage == 0
        and unverified_judged_problems == 0
        and not cross_window_works
        and not unfinished_works
        and delivery_audit["unconfirmed"] == 0
        and delivery_audit["duplicate"] == 0
    )
    blocked_work_ids = first_block.keys() & measured_owners.keys()
    tool_bytes_constancy = {
        wid[:10]: {
            "unique_sizes": sorted(set(sizes)),
            "constant": len(set(sizes)) <= 1,
            "samples": len(sizes),
        }
        for wid, sizes in work_tool_bytes.items()
    }
    total_with_provider = {**total, "provider_elapsed_ms": provider_elapsed_ms_total}

    return {
        "window_utc": {"from": _format_utc(from_ms), "until": _format_utc(until_ms), "half_open": True},
        "total": total_with_provider,
        "breakdown": {
            "business": business,
            "correction": correction,
            "attention": attention,
            "attention_correction": attention_correction,
            "correction_total_tokens": correction["tokens"] + attention_correction["tokens"],
            "correction_total_requests": correction["requests"] + attention_correction["requests"],
            "correction_or_attention_union": correction_or_attention_union,
            "blocked_work": blocked_work_amt,
            "terminal_blocked": terminal_blocked,
            "post_block": post_block,
            "overlap_correction_and_blocked": overlap_correction_and_blocked,
            "cli": cli_amt,
            "failed": failed_amt,
            "auxiliary": auxiliary_amt,
            "scout": scout_amt,
        },
        "counts": {
            "owner_works": len(per_work_in_window),
            "judged_works": judged_works,
            "judgments": judgments,
            "blocked_works": len(blocked_work_ids),
            "distinct_original_problems": distinct_problems,
            "modeled_original_problems": len(modeled_problems),
            "tool_only_original_problems": len(measured_problems - modeled_problems),
            "verified_effective_judgments": sum(verified.values()),
            "unsettled_judgments": judgments - sum(settled.values()),
            "judged_original_problems": judged_problems,
            "delivered_or_silent_original_problems": len(all_judgments(delivered)),
            "settled_original_problems": len(all_judgments(settled)),
            "verified_effective_original_problems": effective_problems,
            "unverified_judged_original_problems": unverified_judged_problems,
            "effective_original_problems": effective_problems,
            "cross_window_works": sorted(cross_window_works),
            "unfinished_works": sorted(unfinished_works),
            "tool_calls": tool_calls,
            "manual_resumes": manual_resumes,
            "failures": failures,
            "unknown_usage": unknown_usage,
            "unmatched_usage": unmatched_usage,
            "invalid_usage_links": invalid_usage_links,
            "duplicate_request_keys": duplicate_request_keys,
            "ambiguous_usage_links": ambiguous_usage_links,
            "orphan_usage_in_window": orphan_usage_in_window,
            "incomplete_requests": incomplete_requests,
            "missing_cached_input_requests": missing_cached_input_requests,
            "delivery_audit": delivery_audit,
        },
        "ratios": {
            "tokens_per_judgment": round(total["tokens"] / judgments) if judgments and unknown_usage == 0 else None,
            "tokens_per_judged_problem": (
                round(total["tokens"] / judged_problems) if judged_problems and unknown_usage == 0 else None
            ),
            "tokens_per_effective_problem": (
                round(total["tokens"] / effective_problems) if denom_clean else None
            ),
            "cache_hit_ratio_all_reported": (
                round(cached_input_total / cache_reported_input_total, 6)
                if cache_reported_input_total > 0
                else None
            ),
            "cache_reports": cache_reports,
            "cached_input": cached_input_total,
            "cache_reported_input": cache_reported_input_total,
            "subsequent_total_requests": subsequent_total_requests,
            "subsequent_reported_requests": subsequent_reported_requests,
            "subsequent_missing_cache_requests": subsequent_missing_cache_requests,
            "subsequent_cache_requests": subsequent_reported_requests,
            "subsequent_cache_hits": subsequent_cache_hits,
            "subsequent_zero_hit_requests": subsequent_reported_requests - subsequent_cache_hits,
            "subsequent_cached_input": subsequent_cached_input,
            "subsequent_reported_input": subsequent_reported_input,
            "subsequent_all_input": subsequent_all_input,
            "subsequent_input_total": subsequent_reported_input,
            "subsequent_cache_ratio": (
                round(subsequent_cached_input / subsequent_reported_input, 6)
                if subsequent_reported_input > 0
                else None
            ),
            "subsequent_cache_coverage_ratio": (
                round(subsequent_reported_requests / subsequent_total_requests, 6)
                if subsequent_total_requests > 0
                else None
            ),
        },
        "cost_dimensions": {
            "elapsed_ms": total["elapsed_ms"],
            "receipt_elapsed_ms": total["elapsed_ms"],
            "provider_elapsed_ms": provider_elapsed_ms_total,
            "elapsed_delta_ms": total["elapsed_ms"] - provider_elapsed_ms_total,
            "unknown_elapsed_requests": unknown_elapsed_requests,
            "tool_calls": tool_calls,
            "manual_resumes": manual_resumes,
            "known_usd": round(known_cost_usd, 6) if known_cost_requests > 0 else None,
            "known_cost_requests": known_cost_requests,
            "estimated_usd": round(estimated_cost_usd, 6) if estimated_cost_requests else None,
            "estimated_cost_requests": estimated_cost_requests,
            "unknown_cost_requests": unknown_cost_requests,
        },
        "tool_bytes_constancy": tool_bytes_constancy,
        "by_work": [
            {
                **entry,
                "tool_bytes_constant": len(set(entry["tool_bytes"])) <= 1,
                "tool_bytes_unique": sorted(set(entry["tool_bytes"])),
            }
            for entry in sorted(per_work_in_window.values(), key=lambda x: x["work_prefix"])
        ],
    }


def _extract_diag_code(receipt: dict[str, Any]) -> str:
    diag = receipt.get("diagnosis")
    if isinstance(diag, dict) and diag.get("code"):
        return str(diag["code"])
    action = str(receipt.get("action") or "")
    if "CAPITAL_READ_FAILED" in action:
        return "CAPITAL_READ_FAILED"
    return "unclassified"


def recompute_error_recurrence(
    mandate: dict[str, Any],
    from_ms: int | None = None,
    until_ms: int | None = None,
) -> dict[str, Any]:
    """Compute self-correction, block, and diagnosis-code recurrence rates."""
    work_by_id, _r, _l, root_work = reconstruct_lineage(mandate)
    in_range = lambda ts: (from_ms is None or ts >= from_ms) and (until_ms is None or ts < until_ms)

    measured_works: set[str] = set()
    works_with_correction: set[str] = set()
    blocked_works: set[str] = set()
    code_counts: Counter[str] = Counter()
    code_works: dict[str, set[str]] = defaultdict(set)

    for r in mandate.get("receipts") or []:
        ts = int(r.get("at") or 0)
        if not in_range(ts):
            continue
        w = work_by_id.get(r.get("work"))
        if not w:
            continue
        owner = root_work(w, follow_attention=False)
        if r.get("kind") == "model" and not w.get("stage"):
            measured_works.add(owner["id"])
        if r.get("kind") == "event" and r.get("status") == "correcting":
            works_with_correction.add(owner["id"])
            code = _extract_diag_code(r)
            code_counts[code] += 1
            code_works[code].add(owner["id"])
        elif r.get("kind") == "event" and r.get("status") == "blocked":
            if not r.get("ref") or r.get("ref") not in work_by_id:
                blocked_works.add(owner["id"])
                code = _extract_diag_code(r)
                code_counts[code] += 1
                code_works[code].add(owner["id"])

    by_code = {}
    for code, count in sorted(code_counts.items()):
        distinct = len(code_works[code])
        by_code[code] = {
            "events": count,
            "distinct_works": distinct,
            "repeat_events": max(0, count - 1),
            "recurred_across_works": distinct >= 2,
        }
    total_events = sum(code_counts.values())
    repeat_events = sum(max(0, c - 1) for c in code_counts.values())
    n_works = len(measured_works)
    return {
        "measured_owner_works": n_works,
        "works_with_correction": len(works_with_correction),
        "blocked_works": len(blocked_works),
        "correction_rate": round(len(works_with_correction) / n_works, 4) if n_works else None,
        "block_rate": round(len(blocked_works) / n_works, 4) if n_works else None,
        "total_error_events": total_events,
        "repeat_error_events": repeat_events,
        "event_recurrence_rate": round(repeat_events / total_events, 4) if total_events else 0.0,
        "by_code": by_code,
    }


def recompute_historical_inventory(mandate: dict[str, Any], cutoff_ms: int) -> dict[str, Any]:
    """Recount historical judgments, evaluations, knowledge layers, and citations."""
    views = [
        v for v in mandate.get("views") or []
        if not v.get("withdrawn") and int(v.get("at") or 0) < cutoff_ms
    ]
    mem_hyps = [
        r for r in mandate.get("receipts") or []
        if r.get("kind") == "memory" and r.get("action") == "核对原假设" and int(r.get("at") or 0) < cutoff_ms
    ]
    hyp_counts = Counter(str(r.get("status") or "unknown") for r in mem_hyps)

    outcome_states = Counter()
    for v in views:
        out = v.get("outcome")
        if isinstance(out, dict) and out.get("status"):
            outcome_states[str(out["status"])] += 1

    knowledge = [k for k in mandate.get("knowledge") or [] if int(k.get("at") or 0) < cutoff_ms]
    layers = Counter(str((k.get("evidence") or {}).get("layer") or "UNKNOWN") for k in knowledge)
    k_states = Counter(str(k.get("state") or "UNKNOWN") for k in knowledge)
    k_origin_work = {k["id"]: (k.get("evidence") or {}).get("work") for k in knowledge}
    k_state_by_id = {k["id"]: str(k.get("state") or "UNKNOWN") for k in knowledge}

    cross_work_all: set[str] = set()
    cross_work_committed: set[str] = set()
    for v in views:
        vwork = v.get("work")
        for use in v.get("uses") or []:
            ref = str(use.get("ref") or "")
            for kid, origin_work in k_origin_work.items():
                if (ref == kid or ref.endswith(kid)) and vwork != origin_work:
                    cross_work_all.add(kid)
                    if k_state_by_id.get(kid) == "committed":
                        cross_work_committed.add(kid)

    studies = [s for s in mandate.get("studies") or [] if int(s.get("at") or 0) < cutoff_ms]
    return {
        "cutoff_utc": _format_utc(cutoff_ms),
        "judgments": len(views),
        "evaluations_total": len(mem_hyps),
        "evaluations_by_status": dict(sorted(hyp_counts.items())),
        "outcome_status_counts": dict(sorted(outcome_states.items())),
        "knowledge_total": len(knowledge),
        "knowledge_by_layer": dict(sorted(layers.items())),
        "knowledge_by_state": dict(sorted(k_states.items())),
        "knowledge_cross_work_cited_all": len(cross_work_all),
        "knowledge_cross_work_cited_committed": len(cross_work_committed),
        "studies_total": len(studies),
    }


def _audit_snapshot_pit(obj: dict[str, Any], obj_prefix: str, violations: list[dict[str, Any]], outcomes: list[dict[str, Any]]) -> None:
    """Check when each observation existed as well as when it was delivered."""
    as_of = obj.get("as_of")
    instruments = obj.get("instruments")
    checked = 0
    initial = len(violations)

    def valid(at):
        return _is_finite_num(at) and at > 0

    def fail(check, delta=None):
        issue = {"object": obj_prefix, "check": check}
        if delta is not None:
            issue["delta_sec"] = delta
        violations.append(issue)

    def visible(at, name, earliest=None, edge=None):
        nonlocal checked
        if not valid(at):
            fail(name + "_missing")
            return
        checked += 1
        if at > as_of:
            fail(name + "_after_as_of", at - as_of)
        if valid(earliest) and earliest > at:
            fail(edge, earliest - at)

    if not valid(as_of) or not isinstance(instruments, list) or not instruments:
        fail("snapshot_time_or_instruments_missing")
        return
    for inst in instruments:
        if not isinstance(inst, dict) or not isinstance(inst.get("data"), dict):
            fail("instrument_data_missing")
            continue
        fx, sc = inst.get("fx"), inst.get("study_costs")
        if fx is not None:
            visible(fx.get("observed_at") if isinstance(fx, dict) else None, "fx_observed")
        if sc is not None:
            visible(sc.get("as_of") if isinstance(sc, dict) else None, "study_costs")
        if isinstance(sc, dict) and sc:
            outcomes.append({"object": obj_prefix, "fee_bps": sc.get("feeBps"), "slippage_bps": sc.get("slippageBps"), "realized": bool(sc.get("realized"))})
        for name, series in inst["data"].items():
            if not isinstance(series, list):
                fail("series_missing")
                continue
            # Retain legacy diagnostic names while auditing future series too.
            label = "bar" if name == "bars" else name
            for point in series:
                if not isinstance(point, dict):
                    fail("series_row_missing")
                    continue
                earliest = point.get("close_at")
                if name != "bars" and earliest is None:
                    earliest = point.get("t")
                if not valid(earliest):
                    fail(label + "_time_missing")
                edge = "bar_close_after_available" if name == "bars" else label + "_time_after_available"
                visible(point.get("available_at"), label + "_available", earliest, edge)
                if point.get("flow_available_at") is not None:
                    visible(point["flow_available_at"], label + "_flow_available", earliest, label + "_time_after_flow")
    if not checked and len(violations) == initial:
        fail("snapshot_no_timed_data")


def audit_evidence_integrity_and_pit(
    mandate: dict[str, Any],
    objects_dir: str | Path,
    from_ms: int,
    until_ms: int,
) -> dict[str, Any]:
    """Verify SHA-256 digests and Point-in-Time invariants for objects referenced in the window."""
    obj_root = Path(objects_dir)
    referenced: set[str] = set()
    for r in mandate.get("receipts") or []:
        ts = int(r.get("at") or 0)
        if not (from_ms <= ts < until_ms):
            continue
        for field in ("input", "result", "object"):
            val = r.get(field)
            if isinstance(val, str) and len(val) == 64 and all(c in "0123456789abcdef" for c in val.lower()):
                referenced.add(val.lower())

    valid = 0
    missing = 0
    mismatched = 0
    unparsed_json = 0
    pit_violations: list[dict[str, Any]] = []
    cost_samples: list[dict[str, Any]] = []
    retrospective_objects = 0
    later_evidence_objects = 0
    non_independent_validation_objects = 0
    flagged_objects: list[dict[str, Any]] = []

    for digest in sorted(referenced):
        path = obj_root / digest
        if not path.is_file():
            missing += 1
            continue
        raw = path.read_bytes()
        actual = hashlib.sha256(raw).hexdigest()
        if actual != digest:
            mismatched += 1
            continue
        valid += 1
        try:
            obj = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            unparsed_json += 1
            continue
        if isinstance(obj, dict):
            if "instruments" in obj:
                _audit_snapshot_pit(obj, digest[:12], pit_violations, cost_samples)
            flags: list[str] = []
            if obj.get("retrospective") is True:
                retrospective_objects += 1
                flags.append("retrospective")
            if obj.get("later_evidence") is not None:
                later_evidence_objects += 1
                flags.append("later_evidence")
            if obj.get("independent_validation") is False:
                non_independent_validation_objects += 1
                flags.append("independent_validation_false")
            if flags and len(flagged_objects) < 10:
                flagged_objects.append({"object_prefix": digest[:12], "flags": flags})

    # Audit withdrawal, corrections, revoked-knowledge citations, and outcome holding windows
    knowledge_revoked_ids = {
        str(k["id"]) for k in mandate.get("knowledge") or []
        if k.get("id") and (k.get("withdrawn") or k.get("reviewRequired") or k.get("state") in ("withdrawn", "superseded"))
    }
    withdrawn_views_in_window = 0
    views_with_changed_corrections = 0
    withdrawn_or_review_required_knowledge_cited = 0
    outcome_audit = {"market_only": 0, "incomplete": 0, "realized_fills": 0, "other": 0}
    for v in mandate.get("views") or []:
        if not (from_ms <= int(v.get("at") or 0) < until_ms):
            continue
        if v.get("withdrawn"):
            withdrawn_views_in_window += 1
            continue
        if any(isinstance(c, dict) and c.get("effect") != "same" for c in (v.get("corrections") or [])):
            views_with_changed_corrections += 1
        for u in v.get("uses") or []:
            ref_str = str((u or {}).get("ref") or "")
            if any(ref_str == kid or ref_str.endswith(kid) for kid in knowledge_revoked_ids):
                withdrawn_or_review_required_knowledge_cited += 1
        out = v.get("outcome")
        if not isinstance(out, dict):
            continue
        for finding in out.get("findings") or []:
            st = str(finding.get("state") or "")
            if finding.get("actualFill") is not None:
                outcome_audit["realized_fills"] += 1
            if st == "MARKET_ONLY":
                outcome_audit["market_only"] += 1
            elif st == "INCOMPLETE":
                outcome_audit["incomplete"] += 1
            else:
                outcome_audit["other"] += 1

    return {
        "referenced_objects": len(referenced),
        "digest_valid": valid,
        "digest_missing": missing,
        "digest_mismatched": mismatched,
        "non_json_objects": unparsed_json,
        "pit_violations": pit_violations,
        "pit_violation_count": len(pit_violations),
        "contamination": {
            "withdrawn_views_in_window": withdrawn_views_in_window,
            "views_with_changed_corrections": views_with_changed_corrections,
            "retrospective_objects": retrospective_objects,
            "later_evidence_objects": later_evidence_objects,
            "non_independent_validation_objects": non_independent_validation_objects,
            "withdrawn_or_review_required_knowledge_cited": withdrawn_or_review_required_knowledge_cited,
            "flagged_objects": flagged_objects,
        },
        "outcome_audit": outcome_audit,
        "study_cost_samples": cost_samples[:10],
    }


def _cohort_key(task: dict[str, Any]) -> tuple[Any, ...]:
    return (
        task.get("owner"),
        task.get("agent"),
        task.get("policy"),
        task.get("pool"),
        task.get("trigger"),
        bool(task.get("once")),
        bool(task.get("observation_only", True)),
        task.get("research_mode"),
        task.get("interval"),
        task.get("lookback"),
        task.get("fee_bps"),
        task.get("slippage_bps"),
        tuple(sorted(task.get("products") or [])),
        tuple(sorted(task.get("include") or [])),
        tuple(sorted(task.get("required") or [])),
        task.get("model_signature"),
    )


_METHOD_RULE = "same_method_distinct_input_v1"
_FROZEN_METHOD_ACTION = "冻结研究方法"
_FROZEN_COMPARISON_ACTION = "冻结独立对照口径"
_VALID_METHOD_STATUSES = ("frozen", "insufficient", "rejected", "negative")


def _proof_hash(value: Any) -> str:
    payload = json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def _clean_query(text: str) -> str:
    return "".join(
        ch for ch in text.lower()
        if not ch.isspace() and not unicodedata.category(ch).startswith("P")
    )


def _is_sha256(val: Any) -> bool:
    return isinstance(val, str) and len(val) == 64 and all(c in "0123456789abcdef" for c in val.lower())


def _read_verified_object(obj_root: Path, digest: Any) -> tuple[dict[str, Any] | None, str | None]:
    if not _is_sha256(digest):
        return None, "missing_or_invalid_digest"
    path = obj_root / digest
    if not path.is_file():
        return None, "object_missing"
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != digest:
        return None, "digest_mismatch"
    try:
        obj = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None, "invalid_json"
    if not isinstance(obj, dict):
        return None, "non_object_json"
    return obj, None


def _only(rows):
    """Do not resolve ambiguous provenance by arbitrary list or dictionary order."""
    iterator = iter(rows)
    first = next(iterator, None)
    return first if next(iterator, None) is None else None


def _answer_before(mandate, w, boundary, root):
    """The received turn enabling the action, not any matching answer in the past."""
    models = [r for r in mandate["receipts"] if r.get("kind") == "model" and r.get("trigger") != "intake"
              and r.get("work") == w["id"] and _is_exact_int(r.get("at")) and w["at"] <= r["at"] <= boundary]
    if not models:
        return None
    latest = models[-1]
    if (latest.get("status") != "received" or latest.get("recallSuppressed")
            or any(r["at"] >= latest["at"] for r in models[:-1])
            or not _is_nonneg_int(latest.get("elapsedMs")) or latest["at"] + latest["elapsedMs"] > boundary):
        return None
    packet, _ = _read_verified_object(root, latest.get("input"))
    if not packet or not isinstance(packet.get("messages"), list) or not packet["messages"]:
        return None
    return _read_verified_object(root, latest.get("result"))[0]


def _source_matches(mandate, w, job, root):
    inputs = job["inputs"]
    if inputs.get("sourceMode") == "later":
        return False
    if not inputs.get("source"):
        return bool(w.get("snapshot") and w["snapshot"] == job.get("snapshot"))
    src = _only(c for c in mandate["work"] if c.get("id") == inputs["source"])
    if (not src or src.get("stage") != "evidence" or src.get("state") != "done" or src.get("parent") != w["id"]
            or src.get("revision") != w["revision"] or src.get("snapshot") != w.get("snapshot")
            or src.get("artifact") != job.get("snapshot") or src["finished"] > job["at"]):
        return False
    base, _ = _read_verified_object(root, w["snapshot"])
    extra, _ = _read_verified_object(root, job["snapshot"])
    if (not base or not extra or not base.get("id") or extra.get("origin") != base["id"]
            or extra["as_of"] != base["as_of"] or extra["scope"]["pool"] != base["scope"]["pool"]):
        return False
    accounts = (extra.get("portfolio") or {}).get("accounts")
    return accounts is None or sorted(a["id"] for a in accounts) == sorted(a["id"] for a in base["portfolio"]["accounts"])


def _tool_question(mandate, w, rq, root):
    job = _only(j for j in mandate["work"] if j.get("id") == rq["ref"])
    if (not job or job.get("parent") != w["id"] or job.get("revision") != w["revision"]
            or job.get("question") != w["question"] or job.get("state") != "done"
            or not w["at"] <= job["at"] <= job["finished"] <= w["finished"]):
        return False
    inputs = job["inputs"]
    kind = inputs["kind"]
    if (kind not in ("program", "skill", "study") or job["stage"] != ("research" if kind == "study" else kind)
            or job["task"] != rq["text"] or inputs["question"] != rq["text"]
            or not _source_matches(mandate, w, job, root)):
        return False
    tool = _only(r for r in mandate["receipts"] if r.get("kind") == "tool" and r.get("work") == job["id"])
    if (not tool or tool.get("action") != kind or tool.get("status") != "returned"
            or tool.get("result") != job["artifact"] or not _is_nonneg_int(tool.get("elapsedMs"))
            or not job["at"] <= tool["at"] <= tool["at"] + tool["elapsedMs"] <= job["finished"]):
        return False
    submitted, _ = _read_verified_object(root, tool["input"])
    result, _ = _read_verified_object(root, tool["result"])
    if not submitted or not result or submitted.get("question") != rq["text"] or submitted.get("snapshot") != job["snapshot"]:
        return False
    answer = _answer_before(mandate, w, job["at"], root)
    if not answer:
        return False
    args = _only(a for call in answer["toolCalls"] if call["name"] == kind
                 for a in [json.loads(call["arguments"])] if a.get("question") == rq["text"])
    if not args or any(inputs.get(k) != value for k, value in args.items()):
        return False
    if args.get("source") != inputs.get("source") or args.get("sourceMode") != inputs.get("sourceMode"):
        return False
    if kind != "program":
        return True
    code = inputs["code"]
    digest = hashlib.sha256(code.encode("utf-8")).hexdigest()
    if not code or code != submitted.get("code") or digest != result.get("code_hash"):
        return False
    if not args.get("fromMethod"):
        return not inputs.get("fromMethod") and args.get("code") == code
    original = _only(j for j in mandate["work"] if j.get("id") == args["fromMethod"])
    if (args.get("code") or not original or original.get("state") != "done" or original["stage"] != "program"
            or original["finished"] > job["at"] or original["inputs"].get("code") != code):
        return False
    prior, _ = _read_verified_object(root, original.get("artifact"))
    return bool(prior and prior.get("code_hash") == digest)


def _proven_question(mandate, w, root):
    """Replay the planning transition. Stored text alone is not a question source."""
    rq = w["researchQuestion"]
    try:
        if not isinstance(rq, dict) or not rq["text"].strip() or not rq["ref"] or root is None:
            return False
        if rq["source"] == "tool":
            return _tool_question(mandate, w, rq, root)
        if rq["source"] == "report":
            saved, _ = _read_verified_object(root, w["artifact"])
            if (not saved or saved["id"] != rq["ref"] or saved["work"] != w["id"] or saved["revision"] != w["revision"]
                    or not w["at"] <= saved["at"] <= w["finished"]):
                return False
            answer = json.loads(_answer_before(mandate, w, saved["at"], root)["text"])
            return (answer.get("kind") == "report" and answer.get("researchQuestion") == rq["text"]
                    and all(answer[k] == saved[k] for k in ("action", "claim", "invalidation", "thesis", "counter")))
        if rq["source"] == "plan":
            question = _only(q for q in mandate["questions"] if q["id"] == rq["ref"])
            if (not question or question["event"] != "plan:" + w["id"] or question["text"] != rq["text"]
                    or not w["at"] <= question["at"] <= w["finished"]):
                return False
            answer = json.loads(_answer_before(mandate, w, question["at"], root)["text"])
            return answer.get("kind") == "plan" and answer["questions"].count(rq["text"]) == 1
        if rq["source"] == "topic":
            topic = _only(t for t in mandate.get("topics", []) if t["id"] == rq["ref"])
            if (not topic or topic.get("work") != w["id"] or topic["question"] != rq["text"]
                    or not w["at"] <= topic["updated"] <= w["finished"]):
                return False
            answer = json.loads(_answer_before(mandate, w, topic["updated"], root)["text"])
            focus = _only(t for t in answer["topics"] if t.get("id", topic["id"]) == topic["id"]
                          and t["asset"] == topic["asset"] and t["question"] == rq["text"])
            return bool(focus and not answer.get("researchQuestion"))
    except (AttributeError, KeyError, TypeError, ValueError, OSError):
        return False
    return False


def _verify_identity_against_work(
    ident: Any,
    mandate: dict[str, Any],
    w: dict[str, Any],
    views_by_id: dict[str, dict[str, Any]],
    questions_by_id: dict[str, dict[str, Any]],
    revisions_by_ver: dict[Any, dict[str, Any]],
    root: Path | None = None,
) -> list[str]:
    """Verify C05/C06 TaskIdentity fields strictly against the original work and mandate."""
    issues: list[str] = []
    if not isinstance(ident, dict):
        return ["missing_identity"]
    for key in ("scope", "work", "question", "event", "mandate"):
        if not isinstance(ident.get(key), str) or not ident[key]:
            issues.append(f"identity_missing_{key}")
    roots = ident.get("roots")
    if not isinstance(roots, list) or not roots or not all(isinstance(r, str) and r for r in roots):
        issues.append("identity_missing_roots")
    started = ident.get("started")
    if not _is_exact_int(started) or started <= 0:
        issues.append("identity_invalid_started")
    if issues:
        return issues

    if ident["work"] != w.get("id"):
        issues.append("identity_work_mismatch")
    if ident["mandate"] != mandate.get("id"):
        issues.append("identity_mandate_mismatch")
    if not _is_exact_int(w.get("at")) or started != w["at"]:
        issues.append("identity_started_mismatch")
    trigger = w.get("trigger")
    wake = w.get("wake")
    scheduled = not trigger and isinstance(wake, dict) and wake.get("kind") in ("bar", "price", "condition", "time")
    if (any(w.get(field) for field in ("stage", "parent", "once", "revisit", "scenario", "manualRetry", "observationOnly"))
            or str(w.get("event", "")).startswith("attention:") or trigger not in ("scan", "signal") and not scheduled
            or any(r.get("work") == w.get("id") and (r.get("kind") == "input" or r.get("action") == "本人要求续做"
                                                      or r.get("status") == "attention") for r in mandate["receipts"])):
        issues.append("identity_not_autonomous")

    orig_view_id = w.get("original")
    if orig_view_id:
        src_v = views_by_id.get(orig_view_id)
        if not src_v or not src_v.get("work") or ident.get("origin") != src_v.get("work"):
            issues.append("identity_origin_mismatch")
    elif ident.get("origin") is not None:
        issues.append("identity_unexpected_origin")

    if ident.get("topic") != w.get("topic"):
        issues.append("identity_topic_mismatch")
    if not isinstance(w.get("event"), str) or not w["event"] or ident["event"] != _proof_hash(w["event"]):
        issues.append("identity_event_mismatch")

    raw_roots: set[str] = set()
    for fld in ("question", "topic"):
        if isinstance(w.get(fld), str) and w[fld]:
            raw_roots.add(w[fld])
    for a in w.get("anchors") or []:
        if isinstance(a, str) and a:
            raw_roots.add(a)
    for item in w.get("alsoTriggered") or []:
        if isinstance(item, dict):
            for fld in ("topic", "question"):
                if isinstance(item.get(fld), str) and item[fld]:
                    raw_roots.add(item[fld])
    expected_roots = sorted(_proof_hash([mandate.get("id"), r]) for r in raw_roots)
    if not raw_roots or sorted(roots) != expected_roots:
        issues.append("identity_roots_mismatch")

    rev = revisions_by_ver.get(w.get("revision")) or {}
    profile = rev.get("profile") if isinstance(rev.get("profile"), dict) else {}
    market = profile.get("market") if isinstance(profile.get("market"), dict) else {}
    if (mandate.get("owner") and profile.get("agent") and mandate.get("domain") and market.get("pool")
            and _is_exact_int(w.get("revision")) and rev.get("version") == w.get("revision")):
        expected_scope = _proof_hash([mandate["owner"], profile["agent"], mandate["domain"], market["pool"], w.get("revision")])
        if ident["scope"] != expected_scope:
            issues.append("identity_scope_mismatch")
    else:
        issues.append("identity_scope_missing")

    q_obj = questions_by_id.get(w.get("question"))
    if not q_obj or not isinstance(w.get("task"), str) or not w["task"].strip():
        issues.append("identity_question_missing")
    else:
        if q_obj.get("mergedInto"):
            issues.append("identity_question_merged")
        query = q_obj.get("text") or w["task"]
        if "researchQuestion" in w:
            if not _proven_question(mandate, w, root):
                return [*issues, "identity_question_unverified"]
            query = w["researchQuestion"]["text"]
        elif w.get("scanEvents") and query == w["task"] and query.startswith("Identify the material question"):
            issues.append("identity_generic_scan")
        cleaned = _clean_query(query) if isinstance(query, str) else ""
        if not cleaned or ident["question"] != _proof_hash(cleaned):
            issues.append("identity_question_mismatch")
    return issues


def _independent_tasks(a_id: dict[str, Any], b_id: dict[str, Any], freeze_at_ms: int) -> bool:
    """Exact port of C05 independence.ts:independentTasks."""
    if not all(k in a_id and k in b_id for k in ("scope", "work", "event", "question", "roots", "started")):
        return False
    return (
        a_id["scope"] == b_id["scope"]
        and a_id["work"] != b_id["work"]
        and a_id["event"] != b_id["event"]
        and b_id.get("origin") != a_id["work"]
        and a_id["question"] != b_id["question"]
        and (not a_id.get("topic") or a_id.get("topic") != b_id.get("topic"))
        and not (set(a_id["roots"]) & set(b_id["roots"]))
        and int(a_id["started"]) <= int(freeze_at_ms) < int(b_id["started"])
    )


def _pair_ledger_key(receipt_id: Any, later_receipt_id: Any, freeze_digest: Any) -> tuple[str, str, str]:
    return (str(receipt_id or ""), str(later_receipt_id or ""), str(freeze_digest or ""))


def _snapshot_pit_count(obs_obj: dict[str, Any] | None, label: str) -> int | None:
    if not isinstance(obs_obj, dict):
        return None
    viols: list[dict[str, Any]] = []
    _audit_snapshot_pit(obs_obj, label, viols, [])
    return len(viols)


def _is_rev_expired(revisions_by_ver: dict[Any, dict[str, Any]], rev_ver: Any, *times_ms: int) -> bool:
    rev = revisions_by_ver.get(rev_ver) or {}
    profile = rev.get("profile") if isinstance(rev.get("profile"), dict) else {}
    until_val = profile.get("until")
    if not _is_finite_num(until_val):
        return False
    return any(t >= int(until_val) for t in times_ms if t > 0)


def verify_frozen_methods_from_ledger(
    mandate: dict[str, Any],
    objects_dir: str | Path,
    *,
    until_ms: int | None = None,
    from_ms: int | None = None,
) -> dict[str, Any]:
    """A05: Directly audit C05 `冻结研究方法` and C06 `冻结独立对照口径` receipts from raw storage."""
    obj_root = Path(objects_dir)
    all_receipts = mandate.get("receipts") or []
    receipts = [r for r in all_receipts if until_ms is None or int(r.get("at") or 0) < until_ms]
    k_all_by_id = {k["id"]: k for k in mandate.get("knowledge") or [] if k.get("id")}
    knowledge = [k for k in mandate.get("knowledge") or [] if until_ms is None or int(k.get("at") or 0) < until_ms]
    skills = mandate.get("skills") or []
    views = {v["id"]: v for v in mandate.get("views") or [] if v.get("id")}
    work_by_id = {w["id"]: w for w in mandate.get("work") or [] if w.get("id")}
    questions_by_id = {q["id"]: q for q in mandate.get("questions") or [] if q.get("id")}
    revisions_by_ver = {r.get("version"): r for r in mandate.get("revisions") or [] if r.get("version") is not None}
    studies_total = sum(
        1 for s in mandate.get("studies") or []
        if until_ms is None or int(s.get("at") or 0) < until_ms
    )

    in_scope = [r for r in receipts if from_ms is None or int(r.get("at") or 0) >= from_ms]
    frozen_rows = [r for r in in_scope if r.get("action") == _FROZEN_METHOD_ACTION]
    verified_samples: list[dict[str, Any]] = []
    invalid_samples: list[dict[str, Any]] = []

    for row in frozen_rows:
        rid_short = str(row.get("id") or "")[:8]
        issues: list[str] = []
        if row.get("status") not in _VALID_METHOD_STATUSES:
            invalid_samples.append({"receipt": rid_short, "issues": [f"status_{row.get('status') or 'missing'}"]})
            continue
        sample, err = _read_verified_object(obj_root, row.get("result"))
        if err or sample is None:
            invalid_samples.append({"receipt": rid_short, "issues": [f"freeze_object_{err}"]})
            continue
        if sample.get("rule") != _METHOD_RULE:
            issues.append("invalid_method_rule")

        w = work_by_id.get(row.get("work"))
        job = work_by_id.get(row.get("ref"))
        view_obj = views.get(sample.get("view"))
        if not w or w.get("state") != "done" or w.get("artifact") != sample.get("report"):
            issues.append("parent_work_mismatch")
        if (
            not job
            or job.get("id") != sample.get("job")
            or not w
            or job.get("parent") != w.get("id")
            or sample.get("work") != w.get("id")
            or job.get("revision") != w.get("revision")
            or job.get("stage") not in ("skill", "program", "research")
            or job.get("state") != "done"
            or job.get("artifact") != row.get("input")
            or sample.get("artifact") != row.get("input")
            or job.get("snapshot") != sample.get("observation")
        ):
            issues.append("job_or_parent_mismatch")
        if (
            not view_obj
            or not w
            or view_obj.get("work") != w.get("id")
            or view_obj.get("withdrawn")
            or view_obj.get("scenario")
            or any(
                isinstance(c, dict) and c.get("effect") != "same"
                and (until_ms is None or int(c.get("at") or 0) * 1000 < until_ms)
                for c in (view_obj.get("corrections") or [])
            )
        ):
            issues.append("view_missing_withdrawn_or_corrected")
        for k in knowledge:
            if k.get("view") != sample.get("view"):
                continue
            rr_ms, rr_unk = _knowledge_invalidated_at_ms(k, k_all_by_id, receipts, kind="reviewRequired")
            wd_ms, wd_unk = _knowledge_invalidated_at_ms(k, k_all_by_id, receipts, kind="withdrawn")
            if rr_unk or wd_unk or any(t is not None and (until_ms is None or t < until_ms) for t in (rr_ms, wd_ms)):
                issues.append("knowledge_withdrawn_or_review_required")
                break
        if job and job.get("stage") == "skill" and skills:
            matched_skills = [s for s in skills if s.get("work") == job.get("id")]
            if matched_skills and any(s.get("status") != "available" for s in matched_skills):
                issues.append("skill_unavailable")

        # Verify digests for job.artifact, parent report, and observation snapshot
        job_obj, j_err = _read_verified_object(obj_root, row.get("input"))
        if j_err or job_obj is None:
            issues.append(f"job_artifact_{j_err}")
        if sample.get("report"):
            _, r_err = _read_verified_object(obj_root, sample.get("report"))
            if r_err:
                issues.append(f"report_{r_err}")
        obs_obj, o_err = _read_verified_object(obj_root, sample.get("observation"))
        if o_err or obs_obj is None:
            issues.append(f"observation_{o_err}")
        obs_pit = _snapshot_pit_count(obs_obj, str(sample.get("observation") or "")[:12])
        if obs_pit is not None and obs_pit > 0:
            issues.append("observation_pit_violation")

        # Verify TaskIdentity strictly against original work (never confuse with top-level sample.question)
        ident = sample.get("identity")
        if w:
            issues.extend(_verify_identity_against_work(ident, mandate, w, views, questions_by_id, revisions_by_ver, obj_root))
        if job and isinstance(job.get("task"), str) and job["task"].strip():
            expected_job_q = _proof_hash(_clean_query(job["task"]))
            if sample.get("question") != expected_job_q:
                issues.append("sample_job_question_mismatch")

        # Verify UTC seconds vs ms chronology
        start = int(sample.get("start") or 0) if _is_finite_num(sample.get("start")) else 0
        end = int(sample.get("end") or 0) if _is_finite_num(sample.get("end")) else 0
        cutoff = int(sample.get("cutoff") or 0) if _is_finite_num(sample.get("cutoff")) else 0
        freeze_at = int(row.get("at") or 0) if _is_finite_num(row.get("at")) else 0
        if not (0 < start < end <= cutoff):
            issues.append("invalid_sample_chronology")
        if cutoff * 1000 > freeze_at:
            issues.append("cutoff_after_freeze")
        if view_obj and _is_finite_num(view_obj.get("at")) and freeze_at < int(view_obj["at"]):
            issues.append("freeze_before_view")
        if isinstance(ident, dict) and _is_finite_num(ident.get("started")) and freeze_at < int(ident["started"]):
            issues.append("freeze_before_work_start")
        if job and w and _is_finite_num(job.get("at")) and _is_finite_num(w.get("at")) and int(job["at"]) < int(w["at"]):
            issues.append("job_started_before_parent")
        if job and view_obj and _is_finite_num(job.get("finished")) and _is_finite_num(view_obj.get("at")) and int(job["finished"]) > int(view_obj["at"]):
            issues.append("job_finished_after_view")
        if w and view_obj and _is_finite_num(w.get("finished")) and _is_finite_num(view_obj.get("at")) and int(view_obj["at"]) > int(w["finished"]):
            issues.append("view_after_parent_finished")
        if until_ms is not None and (
            cutoff * 1000 >= until_ms
            or end * 1000 > until_ms
            or (w and _is_finite_num(w.get("at")) and int(w["at"]) >= until_ms)
            or (w and _is_finite_num(w.get("finished")) and int(w["finished"]) >= until_ms)
            or (job and _is_finite_num(job.get("finished")) and int(job["finished"]) >= until_ms)
            or (view_obj and _is_finite_num(view_obj.get("at")) and int(view_obj["at"]) >= until_ms)
        ):
            issues.append("sample_after_window_until")
        if w and _is_rev_expired(revisions_by_ver, w.get("revision"), int(w.get("at") or 0), freeze_at):
            issues.append("mandate_revision_expired")
        if obs_obj is not None and _is_finite_num(obs_obj.get("as_of")):
            if int(obs_obj["as_of"]) != cutoff:
                issues.append("observation_as_of_mismatch")
            if job and _is_finite_num(job.get("at")) and cutoff * 1000 > int(job["at"]):
                issues.append("observation_after_job_start")

        # Validate job payload and criterion semantics
        criterion = sample.get("criterion")
        fee_bps = slippage_bps = cost_basis = after_fee_slippage = None
        financial_return_proven = False
        if job_obj is not None:
            if job_obj.get("retrospective") is True:
                issues.append("job_retrospective")
            if job_obj.get("later_evidence") is not None:
                issues.append("job_has_later_evidence")
            if criterion == "study_net_positive_n10_psr095_v1":
                if not job or job.get("stage") != "research":
                    issues.append("study_criterion_stage_mismatch")
                if job_obj.get("independent_validation") is False:
                    issues.append("study_independent_validation_false")
                ce = job_obj.get("cost_evidence") if isinstance(job_obj.get("cost_evidence"), dict) else {}
                fb = job_obj.get("fee_bps_per_side")
                sb = job_obj.get("slippage_bps_per_side")
                if not (_is_finite_num(fb) and float(fb) >= 0 and _is_finite_num(sb) and float(sb) >= 0 and ce.get("fee_source") and ce.get("slippage_source")):
                    issues.append("study_missing_cost_evidence")
                else:
                    fee_bps = float(fb)
                    slippage_bps = float(sb)
                    cost_basis = f"{ce.get('fee_source')}+{ce.get('slippage_source')}"
                hold = job_obj.get("holdout") if isinstance(job_obj.get("holdout"), dict) else {}
                if _is_finite_num(hold.get("after_fee_slippage")):
                    after_fee_slippage = float(hold["after_fee_slippage"])
                    financial_return_proven = True
            elif criterion == "recomputable_output_only_v1":
                if not job or job.get("stage") not in ("program", "skill"):
                    issues.append("program_criterion_stage_mismatch")
                if job_obj.get("status") != "COMPLETED" or job_obj.get("nonfinite_values"):
                    issues.append("program_incomplete_or_nonfinite")
                financial_return_proven = False
            else:
                issues.append("unknown_criterion")

        if issues:
            invalid_samples.append({"receipt": rid_short, "issues": issues})
            continue

        verified_samples.append({
            "receipt": rid_short,
            "receipt_id": str(row.get("id") or ""),
            "freeze_digest": str(row.get("result") or ""),
            "status": row.get("status"),
            "freeze_at_ms": freeze_at,
            "method": sample.get("method"),
            "version": sample.get("version"),
            "signature": sample.get("signature"),
            "criterion": criterion,
            "input": sample.get("input"),
            "observation": sample.get("observation"),
            "view": sample.get("view"),
            "report": sample.get("report"),
            "job": sample.get("job"),
            "job_question": sample.get("question"),
            "identity": ident,
            "start": start,
            "end": end,
            "cutoff": cutoff,
            "stance": sample.get("stance"),
            "qualified": bool(sample.get("qualified")),
            "negative": bool(sample.get("negative")),
            "fee_bps": fee_bps,
            "slippage_bps": slippage_bps,
            "cost_basis": cost_basis,
            "after_fee_slippage": after_fee_slippage,
            "financial_return_proven": financial_return_proven,
            "pit_violation_count": obs_pit,
        })

    # Pair chronologically WITHOUT replacement (no sample/root reused across positive pairs),
    # while still capturing any later negative/rejected sample matched against an eligible prior freeze.
    ordered = sorted(verified_samples, key=lambda x: (int(x["identity"]["started"]), x["freeze_at_ms"]))
    independent_pairs: list[dict[str, Any]] = []
    gate_candidates: list[dict[str, Any]] = []
    used_indices: set[int] = set()
    used_roots: set[str] = set()

    def _task_dict(s: dict[str, Any]) -> dict[str, Any]:
        return {
            "problem_id": s["identity"]["question"],
            "identity_question": s["identity"]["question"],
            "scope": s["identity"]["scope"],
            "work_id": s["identity"]["work"],
            "view_id": s["view"],
            "report_digest": s["report"],
            "job_id": s["job"],
            "event": s["identity"]["event"],
            "origin": s["identity"].get("origin"),
            "topic": s["identity"].get("topic"),
            "roots": s["identity"]["roots"],
            "started_at_ms": int(s["identity"]["started"]),
            "is_attention_child": False,
            "input_digest": s["input"],
            "observation_digest": s["observation"],
            "window_start_ms": s["start"] * 1000,
            "window_end_ms": s["end"] * 1000,
            "cutoff_ms": s["cutoff"] * 1000,
        }

    for j, b in enumerate(ordered):
        if j in used_indices:
            continue
        is_neg_or_rej = bool(b["negative"] or b["stance"] == "reject")
        match_i = None
        for i in range(j):
            a = ordered[i]
            if a["status"] != "frozen" or a["stance"] != "adopt" or not a["qualified"] or a["negative"]:
                continue
            if not is_neg_or_rej and (i in used_indices or (set(a["identity"]["roots"]) & used_roots) or (set(b["identity"]["roots"]) & used_roots)):
                continue
            if b["view"] == a["view"] or b["job"] == a["job"]:
                continue
            if b["method"] != a["method"] or b["version"] != a["version"] or b["signature"] != a["signature"] or b["criterion"] != a["criterion"]:
                continue
            if b["input"] == a["input"] or b["observation"] == a["observation"]:
                continue
            if not (a["end"] <= b["start"] and a["cutoff"] * 1000 <= a["freeze_at_ms"] <= b["start"] * 1000):
                continue
            if not _independent_tasks(a["identity"], b["identity"], a["freeze_at_ms"]):
                continue
            match_i = i
            break
        if match_i is None:
            continue
        a = ordered[match_i]
        used_indices.add(j)
        if not is_neg_or_rej:
            used_indices.add(match_i)
            used_roots.update(a["identity"]["roots"])
            used_roots.update(b["identity"]["roots"])
        pair_pit = None if (a["pit_violation_count"] is None or b["pit_violation_count"] is None) else (a["pit_violation_count"] + b["pit_violation_count"])
        independent_pairs.append({
            "earlier": a["receipt"],
            "later": b["receipt"],
            "earlier_receipt_id": a["receipt_id"],
            "later_receipt_id": b["receipt_id"],
            "method": str(a["method"])[:12],
            "criterion": a["criterion"],
            "b_status": b["status"],
            "b_stance": b["stance"],
            "both_qualified": bool(a["qualified"] and b["qualified"]),
            "negative": bool(b["negative"]),
            "financial_return_proven": bool(a["financial_return_proven"] and b["financial_return_proven"]),
            "pit_violation_count": pair_pit,
        })
        gate_candidates.append({
            "id": f"c05-{a['receipt_id']}-{b['receipt_id']}",
            "source": "c05_frozen_method",
            "ledger_verified": True,
            "criterion": a["criterion"],
            "method_id": a["method"],
            "method_version": a["version"],
            "freeze_at_ms": a["freeze_at_ms"],
            "freeze_digest": a["freeze_digest"],
            "freeze_receipt_id": a["receipt_id"],
            "later_receipt_id": b["receipt_id"],
            "later_freeze_digest": b["freeze_digest"],
            "b_stance": b["stance"],
            "b_negative": bool(b["negative"]),
            "both_qualified": bool(a["qualified"] and b["qualified"] and b["status"] == "frozen"),
            "fee_bps": b["fee_bps"],
            "slippage_bps": b["slippage_bps"],
            "cost_basis": b["cost_basis"],
            "evidence_digest_verified": True,
            "pit_violation_count": pair_pit,
            "withdrawn": False,
            "superseded": False,
            "review_required": False,
            "task_a": _task_dict(a),
            "task_b": _task_dict(b),
        })

    # Part B: Audit C06 `冻结独立对照口径` receipts (without reading Codex runtime outputs)
    comp_rows = [r for r in in_scope if r.get("action") == _FROZEN_COMPARISON_ACTION]
    verified_comps: list[dict[str, Any]] = []
    invalid_comps: list[dict[str, Any]] = []
    for row in comp_rows:
        rid_short = str(row.get("id") or "")[:8]
        if row.get("status") != "frozen":
            invalid_comps.append({"receipt": rid_short, "issues": [f"status_{row.get('status') or 'missing'}"]})
            continue
        payload, err = _read_verified_object(obj_root, row.get("result"))
        if err or payload is None or not isinstance(payload.get("freeze"), dict):
            invalid_comps.append({"receipt": rid_short, "issues": [f"comparison_object_{err or 'missing_freeze'}"]})
            continue
        freeze = payload["freeze"]
        issues = []
        w = work_by_id.get(row.get("work"))
        v = views.get(freeze.get("view"))
        if not w or w.get("state") != "done" or w.get("artifact") != row.get("input") or freeze.get("report") != row.get("input"):
            issues.append("work_or_report_mismatch")
        if (
            not v
            or v.get("id") != row.get("ref") or v.get("work") != row.get("work")
            or v.get("withdrawn")
            or v.get("scenario")
            or any(isinstance(c, dict) and c.get("effect") != "same" for c in (v.get("corrections") or []))
        ):
            issues.append("view_missing_withdrawn_or_corrected")
        if not isinstance(payload.get("criteria"), dict) or not payload["criteria"]:
            issues.append("comparison_missing_criteria")
        _, r_err = _read_verified_object(obj_root, row.get("input"))
        if r_err:
            issues.append(f"report_{r_err}")
        if w and v and w.get("snapshot") and v.get("snapshot") and w["snapshot"] != v["snapshot"]:
            issues.append("snapshot_mismatch")
        snap_digest = (v.get("snapshot") if v else None) or (w.get("snapshot") if w else None)
        snap_pit: int | None = None
        if snap_digest:
            snap_obj, s_err = _read_verified_object(obj_root, snap_digest)
            if s_err or snap_obj is None:
                issues.append(f"snapshot_{s_err}")
            else:
                snap_pit = _snapshot_pit_count(snap_obj, str(snap_digest)[:12])
                if snap_pit is not None and snap_pit > 0:
                    issues.append("observation_pit_violation")
        task_id = freeze.get("task")
        if w:
            issues.extend(_verify_identity_against_work(task_id, mandate, w, views, questions_by_id, revisions_by_ver, obj_root))
        f_from = freeze.get("from")
        f_until = freeze.get("until")
        f_cut = freeze.get("cutoff")
        freeze_at = int(row.get("at") or 0) if _is_finite_num(row.get("at")) else 0
        if not (_is_finite_num(f_from) and _is_finite_num(f_until) and _is_finite_num(f_cut) and float(f_from) < float(f_until)):
            issues.append("invalid_comparison_window")
        else:
            if float(f_cut) * 1000 > freeze_at or freeze_at >= float(f_until) * 1000:
                issues.append("comparison_freeze_time_invalid")
        if w and _is_finite_num(w.get("finished")) and freeze_at < int(w["finished"]):
            issues.append("comparison_freeze_before_finish")
        if until_ms is not None and (
            (_is_finite_num(f_cut) and float(f_cut) * 1000 >= until_ms)
            or (w and _is_finite_num(w.get("at")) and int(w["at"]) >= until_ms)
            or (w and _is_finite_num(w.get("finished")) and int(w["finished"]) >= until_ms)
            or (v and _is_finite_num(v.get("at")) and int(v["at"]) >= until_ms)
        ):
            issues.append("comparison_after_window_until")
        if w and _is_rev_expired(revisions_by_ver, w.get("revision"), int(w.get("at") or 0), freeze_at):
            issues.append("mandate_revision_expired")
        if issues:
            invalid_comps.append({"receipt": rid_short, "issues": issues})
            continue
        raw_settled = (v.get("outcome") or {}).get("assessedAt") if v and isinstance(v.get("outcome"), dict) else None
        settled_ok = raw_settled if (_is_finite_num(raw_settled) and (until_ms is None or int(raw_settled) < until_ms)) else None
        verified_comps.append({
            "receipt": rid_short,
            "receipt_id": str(row.get("id") or ""),
            "freeze_digest": str(row.get("result") or ""),
            "freeze_at_ms": freeze_at,
            "policy": freeze.get("policy"),
            "policy_verified": freeze.get("policy") == _proof_hash(payload["criteria"]),
            "group": freeze.get("group"),
            "input": freeze.get("input"),
            "view": freeze.get("view"),
            "report": freeze.get("report"),
            "required": sorted(freeze.get("required") or []),
            "from_sec": float(f_from),
            "until_sec": float(f_until),
            "cutoff_sec": float(f_cut),
            "task": task_id,
            "snapshot": snap_digest,
            "pit_violation_count": snap_pit,
            "settled_at_ms": settled_ok,
        })

    comp_pairs: list[dict[str, Any]] = []
    waiting_comps: list[dict[str, Any]] = []
    for b in sorted(verified_comps, key=lambda x: (int(x["task"]["started"]), x["freeze_at_ms"])):
        match_idx = None
        for idx, a in enumerate(waiting_comps):
            if (
                a["view"] != b["view"]
                and a["report"] != b["report"]
                and a["policy"] == b["policy"]
                and a["group"] == b["group"]
                and a["required"] == b["required"]
                and a["input"] != b["input"]
                and a["until_sec"] <= b["from_sec"]
                and a["freeze_at_ms"] < int(b["task"]["started"])
                and _independent_tasks(a["task"], b["task"], a["freeze_at_ms"])
                and (_is_finite_num(a["settled_at_ms"]) and a["until_sec"] * 1000 <= int(a["settled_at_ms"]) < int(b["task"]["started"]))
                and (_is_finite_num(b["settled_at_ms"]) and int(b["settled_at_ms"]) >= b["until_sec"] * 1000)
            ):
                match_idx = idx
                break
        if match_idx is None:
            waiting_comps.append(b)
        else:
            a = waiting_comps.pop(match_idx)
            cpit = None if (a["pit_violation_count"] is None or b["pit_violation_count"] is None) else (a["pit_violation_count"] + b["pit_violation_count"])
            comp_pairs.append({
                "earlier": a["receipt"],
                "later": b["receipt"],
                "earlier_receipt_id": a["receipt_id"],
                "later_receipt_id": b["receipt_id"],
                "earlier_freeze_digest": a["freeze_digest"],
                "later_freeze_digest": b["freeze_digest"],
                "policy": a["policy"],
                "pit_violation_count": cpit,
            })
            gate_candidates.append({
                "id": f"c06-{a['receipt_id']}-{b['receipt_id']}",
                "source": "c06_frozen_comparison",
                "ledger_verified": True,
                "method_id": a["policy"],
                "method_version": "cost-v1",
                "policy_verified": a["policy_verified"] and b["policy_verified"],
                "freeze_at_ms": a["freeze_at_ms"],
                "freeze_digest": a["freeze_digest"],
                "freeze_receipt_id": a["receipt_id"],
                "later_receipt_id": b["receipt_id"],
                "later_freeze_digest": b["freeze_digest"],
                "evidence_digest_verified": True,
                "pit_violation_count": cpit,
                "withdrawn": False,
                "superseded": False,
                "review_required": False,
                "task_a": {
                    "problem_id": a["task"]["question"], "identity_question": a["task"]["question"],
                    "scope": a["task"]["scope"], "group": a["group"], "work_id": a["task"]["work"],
                    "view_id": a["view"], "event": a["task"]["event"], "origin": a["task"].get("origin"),
                    "topic": a["task"].get("topic"), "roots": a["task"]["roots"], "required": a["required"],
                    "started_at_ms": int(a["task"]["started"]), "is_attention_child": False,
                    "input_digest": a["input"], "observation_digest": a["snapshot"], "report_digest": a["report"],
                    "window_start_ms": int(a["from_sec"] * 1000), "window_end_ms": int(a["until_sec"] * 1000),
                    "cutoff_ms": int(a["cutoff_sec"] * 1000),
                },
                "task_b": {
                    "problem_id": b["task"]["question"], "identity_question": b["task"]["question"],
                    "scope": b["task"]["scope"], "group": b["group"], "work_id": b["task"]["work"],
                    "view_id": b["view"], "event": b["task"]["event"], "origin": b["task"].get("origin"),
                    "topic": b["task"].get("topic"), "roots": b["task"]["roots"], "required": b["required"],
                    "started_at_ms": int(b["task"]["started"]), "is_attention_child": False,
                    "input_digest": b["input"], "observation_digest": b["snapshot"], "report_digest": b["report"],
                    "window_start_ms": int(b["from_sec"] * 1000), "window_end_ms": int(b["until_sec"] * 1000),
                    "cutoff_ms": int(b["cutoff_sec"] * 1000),
                },
            })

    return {
        "until_utc": _format_utc(until_ms),
        "frozen_receipts_total": len(frozen_rows),
        "studies_total": studies_total,
        "verified_samples": len(verified_samples),
        "invalid_samples": invalid_samples,
        "independent_pairs": independent_pairs,
        "independent_pair_count": len(independent_pairs),
        "frozen_comparisons": {
            "receipts_total": len(comp_rows),
            "verified": len(verified_comps),
            "invalid": invalid_comps,
            "paired_count": len(comp_pairs),
            "pairs": comp_pairs,
        },
        "gate_candidates": gate_candidates,
    }


REQUIRED_L4_DIMENSIONS = (
    "frozen_method",
    "independent_problem",
    "independent_input",
    "non_overlapping_window",
    "evidence_digest_verified",
    "costs_and_slippage",
    "quality_and_risk",
    "full_cost_accounting",
    "error_recurrence",
    "user_intervention",
    "not_withdrawn_or_invalidated",
    "sample_sufficiency",
)


def _has_cohort_fields(task: dict[str, Any]) -> bool:
    if task.get("scope") or task.get("group"):
        return True
    return bool(task.get("pool") and task.get("interval") and task.get("products"))


def _trial_metrics(old: dict[str, Any], new: dict[str, Any]) -> dict[str, Any]:
    measured = all(t["complete"] and t["usd"] is not None and not t["unknown"] for t in (old, new))
    quality = all(t["quality"] is True for t in (old, new))
    risk = all(t["risk"] is True for t in (old, new))
    worse = any(new[k] > old[k] for k in ("tools", "memory", "failures", "span"))
    if measured:
        worse |= new["usd"] > old["usd"]
    return {
        "loss_old": old["tokens"] if not old["unknown"] and old["complete"] else None,
        "loss_new": new["tokens"] if not new["unknown"] and new["complete"] else None,
        "quality_verified": quality, "risk_verified": risk,
        "quality_degraded": worse or old["duplicates"] <= new["duplicates"] or any(t["quality"] is False for t in (old, new)),
        "risk_degraded": any(t["risk"] is False for t in (old, new)),
        "full_cost_verified": measured, "unknown_usage_a": old["unknown"], "unknown_usage_b": new["unknown"],
        "error_recurrence_old": old["recurrences"], "error_recurrence_new": new["recurrences"],
        "manual_resumes_old": old["manual"], "manual_resumes_new": new["manual"],
        "involves_scout": old["scout"] or new["scout"],
    }


def _apply_external_limits(row: dict[str, Any], external: dict[str, Any]) -> dict[str, Any]:
    """External assertions may veto a trial, never create missing measurements."""
    result = dict(row)
    for key in ("quality_verified", "risk_verified", "full_cost_verified", "independent_validation"):
        if external.get(key) is False:
            result[key] = False
    for key in ("withdrawn", "superseded", "review_required", "retrospective", "expired", "view_corrected",
                "quality_degraded", "risk_degraded", "involves_scout"):
        if external.get(key) is True:
            result[key] = True
    expiry = external.get("expires_at_ms")
    if _is_finite_num(expiry) and expiry <= row.get("task_b", {}).get("started_at_ms", 0):
        result["expired"] = True
    if external.get("later_evidence") is not None or any(
        _is_finite_num(external.get(k)) and external[k] > 0
        for k in ("pit_violation_count", "unknown_usage_a", "unknown_usage_b")
    ):
        result["independent_validation"] = False
    return result


def _task_observer(costs, mandate, obj_root, from_ms, until_ms, sources_complete):
    work, _, _, root = reconstruct_lineage(mandate)
    views = {v["id"]: v for v in mandate.get("views") or []}
    grouped = defaultdict(list)
    for r in mandate.get("receipts") or []:
        w = work.get(r.get("work"))
        if w and from_ms <= _receipt_completed_ms(r) < until_ms:
            grouped[root(w, follow_attention=False)["id"]].append(r)

    def original(digest):
        return (_read_verified_object(obj_root, digest)[0] or {}) if _is_sha256(digest) else {}

    def observe(task):
        wid = task["work_id"]
        v, w = views.get(task["view_id"]), work.get(wid)
        if not w or not v or not _is_nonneg_int(w.get("finished")) or wid not in costs or w.get("parent") or w.get("trigger") == "attention":
            return None
        cost = dict(costs[wid])
        cost["complete"] &= sources_complete and w.get("at", 0) >= from_ms
        receipts = grouped[wid]
        cost.update(tools=0, memory=0, manual=0, recurrences=0, duplicates=0)
        reads, diagnoses = {}, set()
        risks = []
        for r in receipts:
            status, action = r.get("status"), r.get("action")
            if r.get("kind") == "input" or action == "本人要求续做":
                cost["manual"] += 1
            if r.get("kind") == "memory" and status in ("read", "indexed", "recalled"):
                cost["memory"] += 1
            if r.get("kind") == "event" and status in ("blocked", "correcting"):
                diag = r.get("diagnosis") or {}
                code = _extract_diag_code(r)
                cost["complete"] &= status != "blocked" and code not in ("unclassified", "unknown", "reference")
                key = (code, re.sub(r"\[\d+\]", "[]", diag.get("field") or ""))
                cost["recurrences"] += int(key in diagnoses)
                diagnoses.add(key)
            if r.get("kind") != "tool" or status in ("read", "projected", "reused"):
                continue
            cost["tools"] += 1
            cost["failures"] += int(status not in ("returned", "received", "done", "restored"))
            cost["complete"] &= _is_nonneg_int(r.get("elapsedMs"))
            if action == "risk" and r["work"] == wid and status == "returned" and r["at"] <= w["finished"]:
                risks.append(r)
            if action in ("fields", "evidence", "discover", "intelligence") and r.get("input"):
                snapshot = original(r["input"]).get("snapshot")
                if snapshot:
                    key = (action, r["input"], snapshot)
                    cost["duplicates"] += int(reads.get(key, math.inf) <= r["at"])
                    if status == "returned" and r.get("result") and _is_nonneg_int(r.get("elapsedMs")):
                        reads[key] = _receipt_completed_ms(r)
        report, snapshot = original(task["report_digest"]), original(task["observation_digest"])
        outcome = v.get("outcome") or {}
        basis, window = original(outcome.get("evidence")), v.get("reviewWindow") or {}
        raw_risk, risk = original(risks[-1].get("result")) if risks else {}, v.get("risk") or {}
        mode = risk.get("modeState") or {}
        risk_proof = (raw_risk and raw_risk == {k: x for k, x in risk.items() if k != "modeState"}
                      and original(risks[-1].get("input")).get("snapshot") == v.get("snapshot")
                      and risk.get("snapshot_id") == snapshot.get("id") and risk.get("accountGrant") == snapshot.get("accountGrant"))
        cost["risk"] = None if not risk_proof or not mode else (
            mode.get("restricted") is True and mode.get("eligible") is False and risk.get("orders_sent") == 0
            and risk.get("orders_authorized") is False and risk.get("status") == "NO_INTENT" and not risk.get("conflicts")
            and not any(v.get(k) for k in ("intent", "execution", "executions"))
        )
        fields = ("id", "work", "revision", "at", "snapshot", "action", "risk", "reviewWindow", "uses",
                  "claim", "counter", "invalidation", "next", "assessments")
        settled = (basis and basis.get("snapshot") == v.get("snapshot") and basis.get("decision") == v["id"]
                   and basis.get("until") == window.get("until") and basis.get("interval") == window.get("interval")
                   and _is_finite_num(basis.get("observedThrough")) and basis["observedThrough"] * 1000 == outcome.get("assessedAt")
                   and basis.get("samples") and outcome.get("findings") and outcome.get("status") == "MARKET_ONLY")
        cost["quality"] = None if not settled or not report or not snapshot else (
            all(report.get(k) == v.get(k) for k in fields)
            and v.get("action") in ("wait", "hold") and bool(v.get("uses"))
            and all((v.get(k) or "").strip() for k in ("claim", "counter", "invalidation"))
            and bool((v.get("next") or {}).get("reason")) and v["next"].get("kind") != "none"
            and all(f.get("state") == "MARKET_ONLY" and f.get("actualFill") is None for f in outcome["findings"])
            and sum(r.get("kind") == "event" and r.get("status") == "recorded" and r.get("work") == wid
                    and r.get("ref") == v["id"] and r.get("result") == task["report_digest"] for r in receipts) == 1
        )
        return cost

    return observe


def _observed_trials(rows, costs, mandate, obj_root, from_ms, until_ms, sources_complete):
    if not rows:
        return []
    observe = _task_observer(costs, mandate, obj_root, from_ms, until_ms, sources_complete)
    result = []
    for row in rows:
        if row["source"] == "c06_frozen_comparison":
            a, b = observe(row["task_a"]), observe(row["task_b"])
            if a and b:
                row = {**row, **_trial_metrics(a, b)}
        result.append(row)
    return result


def _linked_trials(rows: list[dict[str, Any]], frozen: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Bind one method and one independent cost comparison before counting any trial."""
    def identity(row):
        return tuple(row[key].get(k) for key in ("task_a", "task_b") for k in ("work_id", "view_id"))

    by_id = {c["id"]: c for c in frozen}
    requests = {r.get("id"): r for r in rows}
    if len(by_id) != len(frozen) or len(requests) != len(rows) or by_id.keys() != requests.keys():
        return []
    methods = [r for r in frozen if r["source"] == "c05_frozen_method"]
    costs = {identity(r): r for r in frozen if r["source"] == "c06_frozen_comparison"}
    if len(methods) != len(costs) or len(rows) != 2 * len(methods):
        return []
    metrics = ("loss_old", "loss_new", "quality_verified", "risk_verified", "quality_degraded", "risk_degraded",
               "full_cost_verified", "unknown_usage_a", "unknown_usage_b", "error_recurrence_old", "error_recurrence_new",
               "manual_resumes_old", "manual_resumes_new", "involves_scout")
    trials = []
    seen_costs: set[str] = set()
    for m in methods:
        key = identity(m)
        c = costs.pop(key, None)
        if not all(key) or not c or c.get("policy_verified") is not True or not c.get("method_id"):
            return []
        for piece in (m, c):
            req = requests[piece["id"]]
            if (not all(req.get(k) == v for k, v in piece.items()) or piece.get("ledger_verified") is not True
                    or piece.get("evidence_digest_verified") is not True or piece.get("pit_violation_count") != 0
                    or any(piece.get(k) is not False for k in ("withdrawn", "superseded", "review_required"))
                    or any(req.get(k) for k in ("retrospective", "expired", "view_corrected"))
                    or req.get("later_evidence") is not None or req.get("independent_validation") is False):
                return []
        a, b = c["task_a"], c["task_b"]
        if (not a.get("group") or a["group"] != b.get("group") or a.get("required") != b.get("required")
                or not a["window_start_ms"] < a["window_end_ms"] <= b["window_start_ms"] < b["window_end_ms"]
                or not a["started_at_ms"] <= c["freeze_at_ms"] < min(a["window_end_ms"], b["started_at_ms"])
                or a["cutoff_ms"] > c["freeze_at_ms"] or c["freeze_at_ms"] > b["window_start_ms"]):
            return []
        for side in ("task_a", "task_b"):
            method_task, cost_task = m[side], c[side]
            if not all(method_task.get(k) == cost_task.get(k) for k in (
                    "scope", "roots", "event", "problem_id", "started_at_ms", "cutoff_ms", "report_digest")):
                return []
            for field in ("input_digest", "observation_digest", "report_digest"):
                digest = cost_task.get(field)
                if not digest or digest in seen_costs:
                    return []
                seen_costs.add(digest)
        trial = {**m, "comparison_id": c["id"]}
        for field in metrics:
            supplied = [requests[p["id"]][field] for p in (m, c) if field in requests[p["id"]]]
            if supplied:
                if supplied[0] != supplied[-1]:
                    return []
                trial[field] = supplied[0]
        trials.append(trial)
    return trials


def evaluate_non_overlapping_windows_and_gain(
    candidates: list[dict[str, Any]] | None = None,
    *,
    ledger_audit: dict[str, Any] | None = None,
    market_scout: dict[str, Any] | None = None,
    scout_expansion: bool = False,
    objects_dir: str | Path | None = None,
    min_pairs: int = 2,
    require_joint: bool = False,
) -> dict[str, Any]:
    """A05: Strict 12-dimension L4 gate separating math gain from accepted L4 evidence.

    Never accepts bare `{loss_old, loss_new}` with omitted booleans as L4 success.
    """
    obj_root = Path(objects_dir) if objects_dir else None
    scout_involved = bool(
        scout_expansion
        or market_scout is not None
        or any(isinstance(p, dict) and p.get("involves_scout") for p in (candidates or []))
    )
    frozen = (ledger_audit or {}).get("gate_candidates") or []
    joint = require_joint or {r.get("source") for r in frozen} >= {"c05_frozen_method", "c06_frozen_comparison"}
    if joint:
        candidates = _linked_trials(candidates or [], frozen)
    scout_gate = _evaluate_scout_gate(market_scout, required=scout_involved)
    scout_allowed = (scout_gate["passes"] is True) if scout_involved else None

    if not candidates:
        return {
            "verdict": "PENDING_OBSERVATION",
            "l4_accepted": False,
            "reason": "unmatched_method_and_cost_evidence" if joint and frozen else "no_independent_frozen_task_b_pairs",
            "math_gain": {
                "d_values": [],
                "mean_d": None,
                "median_d": None,
                "positive_share": None,
                "positive": None,
            },
            "pair_count": 0,
            "comparable_pairs": 0,
            "incomparable_pairs": 0,
            "non_overlapping_pairs": 0,
            "valid_verified_pairs": 0,
            "unbound_pairs": 0,
            "duplicate_or_reused_pairs": 0,
            "min_pairs_required": min_pairs,
            "missing_evidence_dimensions": list(REQUIRED_L4_DIMENSIONS),
            "d_values": [],
            "mean_d": None,
            "median_d": None,
            "positive_share": None,
            "market_scout_gate": scout_gate,
            "scout_expansion_allowed": scout_allowed,
        }

    # Build authoritative ledger-verified lookup map (never trust bare external booleans/receipt_id)
    ledger_map: dict[tuple[str, str, str], dict[str, Any]] = {}
    if ledger_audit is not None:
        for lp in ledger_audit.get("gate_candidates") or []:
            if lp.get("ledger_verified") is True:
                ledger_map[_pair_ledger_key(lp.get("freeze_receipt_id"), lp.get("later_receipt_id"), lp.get("freeze_digest"))] = lp

    d_values: list[float] = []
    incomparable = 0
    non_overlapping = 0
    negative_or_degraded = 0
    valid_verified = 0
    unbound_pairs = 0
    duplicate_or_reused_pairs = 0
    seen_pair_keys: set[tuple[Any, ...]] = set()
    used_entities: set[str] = set()
    used_roots: set[str] = set()
    missing_dims_all: set[str] = set()
    pair_details = []

    for raw_pair in candidates:
        checks: dict[str, str] = {}
        issues: list[str] = []
        pair = dict(raw_pair)
        ledger_bound = False
        lp = None
        if ledger_audit is not None:
            lkey = _pair_ledger_key(raw_pair.get("freeze_receipt_id"), raw_pair.get("later_receipt_id"), raw_pair.get("freeze_digest"))
            cand_lp = ledger_map.get(lkey)
            if cand_lp is not None:
                ra_in = raw_pair.get("task_a") or {}
                rb_in = raw_pair.get("task_b") or {}
                la = cand_lp.get("task_a") or {}
                lb = cand_lp.get("task_b") or {}
                if (
                    raw_pair.get("method_id") in (None, cand_lp.get("method_id"))
                    and raw_pair.get("method_version") in (None, cand_lp.get("method_version"))
                    and ra_in.get("work_id") in (None, la.get("work_id"))
                    and rb_in.get("work_id") in (None, lb.get("work_id"))
                    and ra_in.get("input_digest") in (None, la.get("input_digest"))
                    and rb_in.get("input_digest") in (None, lb.get("input_digest"))
                    and ra_in.get("observation_digest") in (None, la.get("observation_digest"))
                    and rb_in.get("observation_digest") in (None, lb.get("observation_digest"))
                ):
                    lp = cand_lp
                    ledger_bound = True
                    # Overwrite provenance strictly from ledger (external input may only downgrade, never upgrade)
                    for k in ("source", "criterion", "method_id", "method_version", "freeze_at_ms", "freeze_digest", "freeze_receipt_id", "later_receipt_id", "later_freeze_digest", "b_stance", "b_negative"):
                        if k in lp:
                            pair[k] = lp[k]
                    pair["task_a"] = dict(la)
                    pair["task_b"] = dict(lb)
                    pair["evidence_digest_verified"] = True
                    ext_pit = raw_pair.get("pit_violation_count")
                    if _is_finite_num(ext_pit) and int(ext_pit) > 0:
                        pair["pit_violation_count"] = int(ext_pit)
                    else:
                        pair["pit_violation_count"] = lp.get("pit_violation_count")
                    for k in ("fee_bps", "slippage_bps", "cost_basis"):
                        if lp.get(k) is not None:
                            pair[k] = lp[k]
                    for flag in ("withdrawn", "superseded", "review_required"):
                        pair[flag] = True if raw_pair.get(flag) is True else bool(lp.get(flag))
            if not ledger_bound:
                unbound_pairs += 1
                issues.append("UNBOUND_TO_LEDGER")
        else:
            unbound_pairs += 1
            issues.append("UNBOUND_EXTERNAL_MATH_ONLY")

        task_a = pair.get("task_a") or {}
        task_b = pair.get("task_b") or {}
        freeze_at = pair.get("freeze_at_ms")

        # Cohort comparability check (empty dicts never compare equal!)
        cohort_ok = _has_cohort_fields(task_a) and _has_cohort_fields(task_b) and _cohort_key(task_a) == _cohort_key(task_b)
        if not cohort_ok:
            incomparable += 1
            issues.append("INCOMPARABLE_COHORT")

        # 1. frozen_method (requires authoritative ledger binding)
        freeze_digest = pair.get("freeze_digest")
        freeze_receipt = pair.get("freeze_receipt_id")
        if ledger_audit is None:
            method_ok = False
            checks["frozen_method"] = "MISSING"
        elif not ledger_bound:
            method_ok = False
            checks["frozen_method"] = "FAIL"
        else:
            method_ok = (
                bool(pair.get("method_id"))
                and bool(pair.get("method_version"))
                and _is_finite_num(freeze_at) and int(freeze_at) > 0
                and bool(freeze_receipt and freeze_digest)
            )
            if method_ok and obj_root is not None and _is_sha256(freeze_digest):
                _, f_err = _read_verified_object(obj_root, freeze_digest)
                if f_err:
                    method_ok = False
                    issues.append("FREEZE_DIGEST_INVALID")
            checks["frozen_method"] = "PASS" if method_ok else "MISSING"

        # 2. independent_problem (enforce full C05 TaskIdentity when identity fields are present)
        pa, pb = task_a.get("problem_id"), task_b.get("problem_id")
        ra, rb = task_a.get("root_id"), task_b.get("root_id")
        has_id_fields = any(
            k in task_a or k in task_b
            for k in ("scope", "work_id", "event", "origin", "topic", "roots", "identity_question")
        )
        if task_b.get("is_attention_child") is True or (pa and pb and pa == pb) or (ra and rb and ra == rb):
            checks["independent_problem"] = "FAIL"
            issues.append("PROBLEM_NOT_INDEPENDENT")
        elif has_id_fields:
            a_id = {
                "scope": task_a.get("scope"),
                "work": task_a.get("work_id"),
                "event": task_a.get("event"),
                "origin": task_a.get("origin"),
                "topic": task_a.get("topic"),
                "roots": task_a.get("roots") or ([ra] if ra else []),
                "question": task_a.get("identity_question") or pa,
                "started": task_a.get("started_at_ms", task_a.get("window_start_ms")),
            }
            b_id = {
                "scope": task_b.get("scope"),
                "work": task_b.get("work_id"),
                "event": task_b.get("event"),
                "origin": task_b.get("origin"),
                "topic": task_b.get("topic"),
                "roots": task_b.get("roots") or ([rb] if rb else []),
                "question": task_b.get("identity_question") or pb,
                "started": task_b.get("started_at_ms", task_b.get("window_start_ms")),
            }
            if (
                _is_finite_num(freeze_at)
                and _is_finite_num(a_id["started"])
                and _is_finite_num(b_id["started"])
                and all(a_id.get(k) and b_id.get(k) for k in ("scope", "work", "event", "question", "roots"))
            ):
                if _independent_tasks(a_id, b_id, int(freeze_at)):
                    checks["independent_problem"] = "PASS"
                else:
                    checks["independent_problem"] = "FAIL"
                    issues.append("TASK_IDENTITY_NOT_INDEPENDENT")
            else:
                checks["independent_problem"] = "MISSING"
        elif pa and pb and task_b.get("is_attention_child") is False:
            checks["independent_problem"] = "PASS"
        else:
            checks["independent_problem"] = "MISSING"

        # 3. independent_input
        ia, ib = task_a.get("input_digest"), task_b.get("input_digest")
        oa, ob = task_a.get("observation_digest"), task_b.get("observation_digest")
        if (ia and ib and ia == ib) or (oa and ob and oa == ob):
            checks["independent_input"] = "FAIL"
            issues.append("INPUT_NOT_INDEPENDENT")
        elif ia and ib and oa and ob:
            checks["independent_input"] = "PASS"
        else:
            checks["independent_input"] = "MISSING"

        # 4. non_overlapping_window
        a_s, a_e = task_a.get("window_start_ms"), task_a.get("window_end_ms")
        b_s, b_e = task_b.get("window_start_ms"), task_b.get("window_end_ms")
        b_started = task_b.get("started_at_ms", b_s)
        a_cutoff = task_a.get("cutoff_ms", a_e)
        if all(_is_finite_num(v) for v in (a_s, a_e, b_s, b_e, b_started, a_cutoff, freeze_at)):
            a_si, a_ei, b_si, b_ei = int(a_s), int(a_e), int(b_s), int(b_e)
            a_started = task_a.get("started_at_ms", a_si)
            if (
                a_si < a_ei and b_si < b_ei
                and a_ei <= b_si
                and int(a_started) <= int(freeze_at) < int(b_started)
                and int(a_cutoff) <= int(freeze_at)
                and int(freeze_at) <= b_si
            ):
                checks["non_overlapping_window"] = "PASS"
                non_overlapping += 1
            else:
                checks["non_overlapping_window"] = "FAIL"
                issues.append("OVERLAPPING_OR_PRE_FREEZE_WINDOW")
        else:
            checks["non_overlapping_window"] = "MISSING"

        # 5. evidence_digest_verified (requires ledger binding; never trust external self-report)
        if ledger_audit is not None and not ledger_bound:
            checks["evidence_digest_verified"] = "FAIL"
        elif _is_finite_num(pair.get("pit_violation_count")) and int(pair["pit_violation_count"]) > 0:
            checks["evidence_digest_verified"] = "FAIL"
            negative_or_degraded += 1
            issues.append("EVIDENCE_DIGEST_OR_PIT_FAILED")
        elif ledger_bound and pair.get("evidence_digest_verified") is True and pair.get("pit_violation_count") == 0:
            checks["evidence_digest_verified"] = "PASS"
        else:
            checks["evidence_digest_verified"] = "MISSING"

        # 6. costs_and_slippage (recomputable_output_only_v1 alone never satisfies financial costs)
        costs_ok = all(
            _is_finite_num(pair.get(k)) and float(pair[k]) >= 0
            for k in ("fee_bps", "slippage_bps")
        ) and bool(pair.get("cost_basis"))
        if pair.get("criterion") == "recomputable_output_only_v1" and not costs_ok:
            checks["costs_and_slippage"] = "MISSING"
            issues.append("RECOMPUTABLE_OUTPUT_ONLY_NO_FINANCIAL_COSTS")
        else:
            checks["costs_and_slippage"] = "PASS" if costs_ok else "MISSING"

        # 7. quality_and_risk (never defaulted safe)
        qv, rv = pair.get("quality_verified"), pair.get("risk_verified")
        qd, rd = pair.get("quality_degraded"), pair.get("risk_degraded")
        if qd is True or rd is True:
            checks["quality_and_risk"] = "FAIL"
            negative_or_degraded += 1
            issues.append("QUALITY_OR_RISK_DEGRADED")
        elif qv is True and rv is True and qd is False and rd is False:
            checks["quality_and_risk"] = "PASS"
        else:
            checks["quality_and_risk"] = "MISSING"

        # 8. full_cost_accounting
        fcv = pair.get("full_cost_verified")
        ua, ub = pair.get("unknown_usage_a"), pair.get("unknown_usage_b")
        if fcv is True and ua == 0 and ub == 0:
            checks["full_cost_accounting"] = "PASS"
        elif (_is_finite_num(ua) and int(ua) > 0) or (_is_finite_num(ub) and int(ub) > 0):
            checks["full_cost_accounting"] = "MISSING"
            issues.append("UNKNOWN_USAGE_PRESENT")
        else:
            checks["full_cost_accounting"] = "MISSING"

        # 9. error_recurrence
        er_old, er_new = pair.get("error_recurrence_old"), pair.get("error_recurrence_new")
        if _is_finite_num(er_old) and _is_finite_num(er_new):
            if float(er_new) <= float(er_old):
                checks["error_recurrence"] = "PASS"
            else:
                checks["error_recurrence"] = "FAIL"
                negative_or_degraded += 1
                issues.append("ERROR_RECURRENCE_INCREASED")
        else:
            checks["error_recurrence"] = "MISSING"

        # 10. user_intervention
        ui_old, ui_new = pair.get("manual_resumes_old"), pair.get("manual_resumes_new")
        if _is_finite_num(ui_old) and _is_finite_num(ui_new):
            if int(ui_new) <= int(ui_old):
                checks["user_intervention"] = "PASS"
            else:
                checks["user_intervention"] = "FAIL"
                negative_or_degraded += 1
                issues.append("USER_INTERVENTION_INCREASED")
        else:
            checks["user_intervention"] = "MISSING"

        # 11. not_withdrawn_or_invalidated (block retrospective / later_evidence / non-independent / expired)
        wd, sup, rr = pair.get("withdrawn"), pair.get("superseded"), pair.get("review_required")
        b_start_chk = task_b.get("started_at_ms", task_b.get("window_start_ms"))
        expired = (
            pair.get("expired") is True
            or (_is_finite_num(pair.get("expires_at_ms")) and _is_finite_num(b_start_chk) and int(b_start_chk) >= int(pair["expires_at_ms"]))
        )
        contaminated = (
            pair.get("retrospective") is True
            or pair.get("later_evidence") is not None
            or pair.get("independent_validation") is False
            or pair.get("view_corrected") is True
        )
        if wd is True or sup is True or rr is True or contaminated or expired:
            checks["not_withdrawn_or_invalidated"] = "FAIL"
            negative_or_degraded += 1
            issues.append(
                "METHOD_EXPIRED" if expired
                else ("CONTAMINATED_RETROSPECTIVE_OR_INVALIDATED" if contaminated else "METHOD_WITHDRAWN_OR_INVALIDATED")
            )
        elif wd is False and sup is False and rr is False:
            checks["not_withdrawn_or_invalidated"] = "PASS"
        else:
            checks["not_withdrawn_or_invalidated"] = "MISSING"

        if pair.get("b_negative") is True:
            negative_or_degraded += 1
            issues.append("NEGATIVE_METHOD_RESULT")
        b_rejected = pair.get("b_stance") == "reject"
        if b_rejected:
            issues.append("METHOD_REJECTED_ON_TASK_B")

        # Math gain is ALWAYS tracked separately from L4 acceptance
        l_old, l_new = pair.get("loss_old"), pair.get("loss_new")
        d_val = None
        if _is_finite_num(l_old) and _is_finite_num(l_new):
            d_val = float(l_old) - float(l_new)
            d_values.append(d_val)
            if d_val <= 0:
                negative_or_degraded += 1
                issues.append("NON_POSITIVE_MATH_GAIN")
        else:
            issues.append("MISSING_LOSS_VALUES")

        # Reject duplicate pairs and reused root tasks/samples across valid pairs
        pair_key = (
            pair.get("freeze_receipt_id"), pair.get("later_receipt_id"), pair.get("freeze_digest"),
            task_a.get("work_id"), task_b.get("work_id"),
            task_a.get("input_digest"), task_b.get("input_digest"),
        )
        ent_keys = {
            f"{tag}:{val}"
            for tag, val in (
                ("r", pair.get("freeze_receipt_id")), ("r", pair.get("later_receipt_id")),
                ("w", task_a.get("work_id")), ("w", task_b.get("work_id")),
                ("v", task_a.get("view_id")), ("v", task_b.get("view_id")),
                ("j", task_a.get("job_id")), ("j", task_b.get("job_id")),
                ("i", task_a.get("input_digest")), ("i", task_b.get("input_digest")),
                ("o", task_a.get("observation_digest")), ("o", task_b.get("observation_digest")),
            )
            if val
        }
        pair_roots = {
            str(x) for x in (
                *(task_a.get("roots") or []), *(task_b.get("roots") or []),
                task_a.get("root_id"), task_b.get("root_id"),
                task_a.get("problem_id"), task_b.get("problem_id"),
            ) if x
        }
        is_dup_or_reused = (pair_key in seen_pair_keys) or bool(ent_keys & used_entities) or bool(pair_roots & used_roots)
        if is_dup_or_reused:
            duplicate_or_reused_pairs += 1
            checks["independent_problem"] = "FAIL"
            issues.append("DUPLICATE_PAIR_OR_REUSED_ROOT")

        pair_missing = [k for k, v in checks.items() if v == "MISSING"]
        pair_failed = [k for k, v in checks.items() if v == "FAIL"]
        missing_dims_all.update(pair_missing)
        if (
            ledger_bound and cohort_ok and not is_dup_or_reused
            and not pair_missing and not pair_failed
            and not b_rejected and pair.get("b_negative") is not True
            and (not joint or pair.get("both_qualified") is True and pair.get("b_stance") == "adopt")
            and d_val is not None and d_val > 0
        ):
            valid_verified += 1
            seen_pair_keys.add(pair_key)
            used_entities.update(ent_keys)
            used_roots.update(pair_roots)

        pair_details.append({
            "id": pair.get("id"),
            **({"comparison_id": pair["comparison_id"]} if joint else {}),
            "d": round(d_val, 6) if d_val is not None else None,
            "checks": checks,
            "missing_dimensions": pair_missing,
            "failed_dimensions": pair_failed,
            "issues": issues,
        })

    # 12. sample_sufficiency
    sample_ok = valid_verified >= min_pairs
    if not sample_ok:
        missing_dims_all.add("sample_sufficiency")

    comparable = len(candidates) - incomparable
    mean_d = (sum(d_values) / len(d_values)) if d_values else None
    sorted_d = sorted(d_values)
    mid = len(sorted_d) // 2
    median_d = (
        ((sorted_d[mid] + sorted_d[mid - 1]) / 2.0) if (len(sorted_d) % 2 == 0) else sorted_d[mid]
    ) if sorted_d else None
    positive_share = (sum(1 for d in d_values if d > 0) / len(d_values)) if d_values else None

    math_gain = {
        "d_values": [round(x, 6) for x in d_values],
        "mean_d": round(mean_d, 6) if mean_d is not None else None,
        "median_d": round(median_d, 6) if median_d is not None else None,
        "positive_share": round(positive_share, 4) if positive_share is not None else None,
        "positive": (mean_d is not None and mean_d > 0) if d_values else None,
    }

    if comparable == 0:
        verdict = "REJECT_INCOMPARABLE"
        reason = "no_comparable_cohort_pairs"
    elif negative_or_degraded > 0 or (mean_d is not None and mean_d <= 0):
        verdict = "REJECT_NEGATIVE_GAIN"
        reason = "negative_gain_or_quality_risk_regression"
    elif ledger_audit is None:
        verdict = "PENDING_OBSERVATION"
        reason = "unbound_external_math_reference_only"
    elif unbound_pairs > 0:
        verdict = "PENDING_OBSERVATION"
        reason = "unbound_pairs_present"
    elif duplicate_or_reused_pairs > 0:
        verdict = "PENDING_OBSERVATION"
        reason = "duplicate_or_reused_pairs_excluded"
    elif missing_dims_all or not sample_ok or valid_verified != len(candidates):
        verdict = "PENDING_OBSERVATION"
        reason = "insufficient_sample_size" if (not [d for d in missing_dims_all if d != "sample_sufficiency"] and not sample_ok) else "missing_required_evidence"
    elif scout_involved and scout_gate["passes"] is not True:
        verdict = "PENDING_OBSERVATION"
        reason = "scout_gate_not_passed"
    else:
        verdict = "VALIDATED_POSITIVE_GAIN"
        reason = "all_12_l4_dimensions_verified"

    return {
        "verdict": verdict,
        "l4_accepted": verdict == "VALIDATED_POSITIVE_GAIN",
        "reason": reason,
        "math_gain": math_gain,
        "pair_count": len(candidates),
        "comparable_pairs": comparable,
        "incomparable_pairs": incomparable,
        "non_overlapping_pairs": non_overlapping,
        "valid_verified_pairs": valid_verified,
        "unbound_pairs": unbound_pairs,
        "duplicate_or_reused_pairs": duplicate_or_reused_pairs,
        "min_pairs_required": min_pairs,
        "negative_or_degraded_count": negative_or_degraded,
        "missing_evidence_dimensions": sorted(missing_dims_all),
        "d_values": math_gain["d_values"],
        "mean_d": math_gain["mean_d"],
        "median_d": math_gain["median_d"],
        "positive_share": math_gain["positive_share"],
        "pairs": pair_details,
        "market_scout_gate": scout_gate,
        "scout_expansion_allowed": scout_allowed,
    }

def _evaluate_scout_gate(scout: dict[str, Any] | None, *, required: bool = False) -> dict[str, Any]:
    """Require explicit non-empty critical-event samples only when Scout expansion is involved."""
    if not scout:
        if not required:
            return {"status": "NOT_APPLICABLE", "applicable": False, "passes": None, "reason": "no_scout_expansion"}
        return {"status": "PENDING_OBSERVATION", "applicable": True, "passes": None, "reason": "no_scout_data"}
    s_cost = scout.get("s_cost")
    p_escalate = scout.get("p_escalate")
    c_cost = scout.get("c_cost")
    if not (
        _is_finite_num(s_cost) and float(s_cost) >= 0
        and _is_finite_num(c_cost) and float(c_cost) > 0
        and _is_finite_num(p_escalate) and 0.0 <= float(p_escalate) <= 1.0
    ):
        return {"status": "INSUFFICIENT_DATA", "passes": None, "reason": "invalid_cost_or_probability"}
    if "scans" in scout and (not _is_exact_int(scout["scans"]) or scout["scans"] <= 0):
        return {"status": "PENDING_OBSERVATION", "passes": None, "reason": "no_scout_scans"}
    critical = scout["critical_events"] if "critical_events" in scout else scout.get("critical")
    missed = scout["missed_critical_events"] if "missed_critical_events" in scout else scout.get("missed")
    if (
        not _is_exact_int(critical) or critical <= 0
        or not _is_exact_int(missed) or missed < 0 or missed > critical
    ):
        return {
            "status": "PENDING_OBSERVATION",
            "passes": None,
            "reason": "insufficient_critical_event_samples",
            "critical_events": critical,
            "missed_critical_events": missed,
        }
    effective = float(s_cost) + float(p_escalate) * float(c_cost)
    if missed > 0:
        return {
            "status": "REJECT",
            "passes": False,
            "reason": "missed_critical_events",
            "effective_cost": round(effective, 4),
            "direct_cost": round(float(c_cost), 4),
            "critical_events": critical,
            "missed_critical_events": missed,
        }
    if effective >= float(c_cost):
        return {
            "status": "REJECT",
            "passes": False,
            "reason": "no_net_cost_saving",
            "effective_cost": round(effective, 4),
            "direct_cost": round(float(c_cost), 4),
            "critical_events": critical,
            "missed_critical_events": missed,
        }
    return {
        "status": "PASS",
        "passes": True,
        "reason": "eligible",
        "effective_cost": round(effective, 4),
        "direct_cost": round(float(c_cost), 4),
        "critical_events": critical,
        "missed_critical_events": missed,
    }


def _has_digits(text: str) -> bool:
    return any(ch.isdigit() for ch in text)


def _knowledge_invalidated_at_ms(
    k: dict[str, Any],
    k_by_id_all: dict[str, dict[str, Any]],
    receipts_pre: list[dict[str, Any]],
    *,
    kind: str,
) -> tuple[int | None, bool]:
    """Return (timestamp_ms, unknown_time) for a knowledge invalidation transition.

    Never leaks a post-cutoff transition back to an earlier decision time.
    """
    if kind == "superseded":
        if k.get("state") != "superseded" and not k.get("supersededBy"):
            return None, False
        if _is_finite_num(k.get("supersededAt")):
            return int(k["supersededAt"]), False
        sb_id = k.get("supersededBy")
        if sb_id and sb_id in k_by_id_all and _is_finite_num(k_by_id_all[sb_id].get("at")):
            return int(k_by_id_all[sb_id]["at"]), False
        for r in receipts_pre:
            if r.get("kind") == "memory" and r.get("status") == "superseded" and (
                r.get("ref") == k.get("id") or (sb_id and r.get("ref") == sb_id)
            ):
                if _is_finite_num(r.get("at")):
                    return int(r["at"]), False
        return None, True
    if kind == "withdrawn":
        if not k.get("withdrawn") and k.get("state") != "withdrawn":
            return None, False
        if _is_finite_num(k.get("withdrawnAt")):
            return int(k["withdrawnAt"]), False
        for r in receipts_pre:
            if r.get("kind") == "memory" and r.get("status") == "withdrawn" and r.get("ref") == k.get("id"):
                if _is_finite_num(r.get("at")):
                    return int(r["at"]), False
        return None, True
    if kind == "reviewRequired":
        rr = k.get("reviewRequired")
        if not rr:
            return None, False
        if _is_finite_num(k.get("reviewRequiredAt")):
            return int(k["reviewRequiredAt"]), False
        if _is_sha256(rr):
            for r in receipts_pre:
                if r.get("result") == rr and _is_finite_num(r.get("at")):
                    return int(r["at"]), False
        return None, True
    return None, False


def analyze_historical_quality(
    mandate: dict[str, Any],
    objects_dir: str | Path,
    cutoff_ms: int,
) -> dict[str, Any]:
    """A04: Read-only audit of inconclusive evaluations, refuted evaluations, and cross-work citations.

    Uses only records and SHA-256-verified originals visible strictly before cutoff_ms
    (and at or before each citing judgment's timestamp). Separates provable structural facts
    from text inferences and never labels missing causal links as proven reuse or revision.
    """
    obj_root = Path(objects_dir)
    views_pre = [
        v for v in mandate.get("views") or []
        if not v.get("withdrawn") and int(v.get("at") or 0) < cutoff_ms
    ]
    view_by_id = {v["id"]: v for v in views_pre if v.get("id")}
    eval_view_by_work = {v["work"]: v for v in views_pre if v.get("work")}
    questions_pre = {
        q["id"]: q for q in mandate.get("questions") or []
        if q.get("id") and int(q.get("at") or 0) < cutoff_ms
    }
    receipts_pre = [r for r in mandate.get("receipts") or [] if int(r.get("at") or 0) < cutoff_ms]
    k_all_by_id = {k["id"]: k for k in mandate.get("knowledge") or [] if k.get("id")}
    knowledge_pre = [k for k in mandate.get("knowledge") or [] if int(k.get("at") or 0) < cutoff_ms]
    k_by_id = {k["id"]: k for k in knowledge_pre if k.get("id")}
    topic_hist = [
        t for t in mandate.get("topicHistory") or []
        if int(t.get("updated") or t.get("created") or 0) < cutoff_ms
    ]

    referenced_work_ids = {v.get("work") for v in views_pre if v.get("work")} | {
        r.get("work") for r in receipts_pre if r.get("work")
    }
    works_pre = [
        w for w in mandate.get("work") or []
        if w.get("id") and (
            (int(w["at"]) < cutoff_ms) if _is_finite_num(w.get("at")) else (w["id"] in referenced_work_ids)
        )
    ]
    work_by_id = {w["id"]: w for w in works_pre}

    # Content-addressed object loader with deduplicated SHA-256 verification
    obj_cache: dict[str, dict[str, Any] | None] = {}
    obj_integrity = {"checked": 0, "valid": 0, "missing": 0, "mismatched": 0, "invalid_json": 0}

    def _load_obj(h: Any) -> dict[str, Any] | None:
        if not _is_sha256(h):
            return None
        key = str(h).lower()
        if key in obj_cache:
            return obj_cache[key]
        obj_integrity["checked"] += 1
        obj, err = _read_verified_object(obj_root, key)
        if err is None and obj is not None:
            obj_integrity["valid"] += 1
            obj_cache[key] = obj
            return obj
        if err == "object_missing":
            obj_integrity["missing"] += 1
        elif err == "digest_mismatch":
            obj_integrity["mismatched"] += 1
        else:
            obj_integrity["invalid_json"] += 1
        obj_cache[key] = None
        return None

    hyps = [
        r for r in receipts_pre
        if r.get("kind") == "memory" and r.get("action") == "核对原假设"
    ]

    # ------------------------------------------------------------------
    # Task 1: Classify inconclusive evaluations (structural facts vs text inferences)
    # ------------------------------------------------------------------
    inc_receipts = [r for r in hyps if r.get("status") == "inconclusive"]
    primary_counts: Counter[str] = Counter()
    factor_counts: Counter[str] = Counter()
    provable_structural_counts: Counter[str] = Counter()
    text_inferred_counts: Counter[str] = Counter()
    structural_tabs: dict[str, Counter[str]] = {
        "action": Counter(),
        "outcome_status": Counter(),
        "next_kind": Counter(),
        "has_review_window": Counter(),
        "orig_portfolio_status": Counter(),
        "max_abs_market_change": Counter(),
    }
    inconclusive_samples: list[dict[str, Any]] = []
    outcome_fallback_skipped_post_cutoff = 0

    for r in inc_receipts:
        r_at = int(r.get("at") or 0)
        orig_v = view_by_id.get(r.get("ref")) or {}
        res_obj = _load_obj(r.get("result")) or {}
        if isinstance(res_obj.get("outcome"), dict):
            out = res_obj["outcome"]
        elif isinstance(orig_v.get("outcome"), dict):
            assessed_at = orig_v["outcome"].get("assessedAt")
            if _is_finite_num(assessed_at) and int(assessed_at) <= r_at and int(assessed_at) < cutoff_ms:
                out = orig_v["outcome"]
            else:
                outcome_fallback_skipped_post_cutoff += 1
                out = {}
        else:
            out = {}

        findings = out.get("findings") if isinstance(out.get("findings"), list) else []
        eval_v = eval_view_by_work.get(r.get("work")) or {}
        ass_list = [a for a in eval_v.get("assessments") or [] if str(r.get("ref") or "") in str(a.get("ref") or "")]
        reason_txt = str(ass_list[0].get("reason") or "") if ass_list else ""
        claim = str(orig_v.get("claim") or "").strip()
        inv_txt = str(orig_v.get("invalidation") or "").strip()
        nxt = orig_v.get("next") or {}
        nxt_kind = str(nxt.get("kind") or "none")
        has_rw = isinstance(orig_v.get("reviewWindow"), dict)
        out_status = str(out.get("status") or "NONE")

        snap = _load_obj(orig_v.get("snapshot")) or {}
        pf_status = str((snap.get("portfolio") or {}).get("status") or "UNKNOWN") if snap else "UNKNOWN"
        snap_missing = any(bool(i.get("missing")) for i in snap.get("instruments") or [] if isinstance(i, dict))

        mcs = [abs(float(f["marketChange"])) for f in findings if _is_finite_num(f.get("marketChange"))]
        max_mc = max(mcs) if mcs else None
        obs_counts = [int(f.get("observations") or 0) for f in findings]

        structural_tabs["action"][str(orig_v.get("action") or "none")] += 1
        structural_tabs["outcome_status"][out_status] += 1
        structural_tabs["next_kind"][nxt_kind] += 1
        structural_tabs["has_review_window"][str(has_rw)] += 1
        structural_tabs["orig_portfolio_status"][pf_status] += 1
        if max_mc is None:
            mc_bucket = "none"
        elif max_mc < 0.002:
            mc_bucket = "<0.2%"
        elif max_mc < 0.005:
            mc_bucket = "0.2-0.5%"
        elif max_mc < 0.01:
            mc_bucket = "0.5-1.0%"
        else:
            mc_bucket = ">=1.0%"
        structural_tabs["max_abs_market_change"][mc_bucket] += 1

        struct_factors: list[str] = []
        inferred_factors: list[str] = []
        if out_status == "INCOMPLETE" or not findings or any(c == 0 for c in obs_counts):
            struct_factors.append("后续行情缺失")
        if not inv_txt or len(inv_txt) < 8:
            struct_factors.append("缺少失效条件")
        if not claim or (len(claim) < 12 and not _has_digits(claim)):
            struct_factors.append("判断内容模糊")
        if not has_rw:
            struct_factors.append("缺少时间周期")
        if nxt_kind == "scan" and not nxt.get("rule") and nxt.get("price") is None:
            struct_factors.append("缺少明确可验证条件")
        if pf_status not in ("AVAILABLE", "UNKNOWN") or snap_missing:
            struct_factors.append("证据不足")
        elif any(tok in reason_txt for tok in ("证据不足", "缺少", "缺失", "未完整覆盖", "OI下降", "连续OI", "连续资金")):
            inferred_factors.append("证据不足")

        if (
            out_status == "MARKET_ONLY"
            and any(tok in reason_txt for tok in ("无实际成交", "未核算账户", "没有实际执行", "无执行", "无成交", "手续费", "滑点", "扣费", "早于原决策", "早于实际判断", "并非三分钟"))
        ):
            inferred_factors.append("评估机制问题")
        if (
            max_mc is not None
            and (max_mc < 0.005 or (len(obs_counts) == 1 and obs_counts[0] <= 2))
            and any(tok in reason_txt for tok in ("仅一个", "窗口短", "仅有一个", "不能确认持续", "无法判断能否持续", "双向证伪条件均未满足", "后续完整周期"))
        ):
            inferred_factors.append("等待成熟")
        if (
            str(orig_v.get("action")) == "wait"
            and nxt_kind == "scan"
            and not nxt.get("rule")
            and nxt.get("price") is None
            and not has_rw
        ):
            struct_factors.append("命题不可验证")
        elif (
            str(orig_v.get("action")) == "wait"
            and out_status == "MARKET_ONLY"
            and any(tok in reason_txt for tok in ("不能验证等待", "不足以验证等待", "无法证明等待", "不能证明等待", "无法验证追空与等待"))
        ):
            inferred_factors.append("命题不可验证")

        for f in set(struct_factors):
            provable_structural_counts[f] += 1
        for f in set(inferred_factors):
            text_inferred_counts[f] += 1

        factors = list(dict.fromkeys(struct_factors + inferred_factors))
        if not factors:
            factors.append("其他或未知")
        for f in set(factors):
            factor_counts[f] += 1

        primary_order = (
            "后续行情缺失",
            "评估机制问题",
            "缺少时间周期",
            "等待成熟",
            "命题不可验证",
            "缺少明确可验证条件",
            "证据不足",
            "缺少失效条件",
            "判断内容模糊",
            "其他或未知",
        )
        primary = next((lbl for lbl in primary_order if lbl in factors), "其他或未知")
        primary_counts[primary] += 1

        if len(inconclusive_samples) < 5:
            inconclusive_samples.append({
                "ref_view_prefix": str(r.get("ref") or "")[:8],
                "primary": primary,
                "structural_factors": sorted(set(struct_factors)),
                "text_inferred_factors": sorted(set(inferred_factors)),
                "next_kind": nxt_kind,
                "has_rw": has_rw,
                "mc_bucket": mc_bucket,
            })

    all_10_labels = [
        "缺少明确可验证条件",
        "判断内容模糊",
        "缺少时间周期",
        "缺少失效条件",
        "证据不足",
        "等待成熟",
        "后续行情缺失",
        "命题不可验证",
        "评估机制问题",
        "其他或未知",
    ]
    inconclusive_summary = {
        "total": len(inc_receipts),
        "primary_counts": {lbl: primary_counts.get(lbl, 0) for lbl in all_10_labels},
        "primary_sum": sum(primary_counts.values()),
        "unknown_count": primary_counts.get("其他或未知", 0),
        "contributing_factor_counts": {lbl: factor_counts.get(lbl, 0) for lbl in all_10_labels},
        "evidence_separation": {
            "provable_structural_counts": {k: v for k, v in sorted(provable_structural_counts.items())},
            "text_inferred_counts": {k: v for k, v in sorted(text_inferred_counts.items())},
            "outcome_fallback_skipped_post_cutoff": outcome_fallback_skipped_post_cutoff,
        },
        "structural_tabs": {k: dict(sorted(v.items())) for k, v in structural_tabs.items()},
        "samples": inconclusive_samples,
    }

    # ------------------------------------------------------------------
    # Task 2: Trace refuted evaluations (no auto-labeling same-work knowledge as 修订方法)
    # ------------------------------------------------------------------
    frozen_method_receipts_pre = [
        r for r in receipts_pre
        if r.get("action") == _FROZEN_METHOD_ACTION and r.get("status") in _VALID_METHOD_STATUSES
    ]
    ref_receipts = [r for r in hyps if r.get("status") == "refuted"]
    ref_outcome_counts: Counter[str] = Counter()
    reflection_status_counts: Counter[str] = Counter()
    ref_obs = {
        "refuted_receipts_total": len(ref_receipts),
        "same_work_any_knowledge_created": 0,
        "same_work_refuted_note_knowledge": 0,
        "same_work_unrelated_knowledge": 0,
        "eval_view_changed_action": 0,
        "eval_view_changed_next": 0,
        "eval_view_has_change_text": 0,
        "same_work_topic_updates": 0,
        "same_work_topic_updates_referencing_orig": 0,
        "followup_feedback_adopted": 0,
        "followup_topic_version_bumped": 0,
        "followup_topic_revised_with_direct_ref": 0,
        "followup_method_or_skill_revised": 0,
        "orig_knowledge_unknown_invalidation_time": 0,
    }
    ref_traces: list[dict[str, Any]] = []

    for idx, r in enumerate(ref_receipts, 1):
        orig_vid = str(r.get("ref") or "")
        orig_v = view_by_id.get(orig_vid) or {}
        eval_w = str(r.get("work") or "")
        eval_v = eval_view_by_work.get(eval_w) or {}
        eval_vid = str(eval_v.get("id") or "")

        orig_nxt = orig_v.get("next") or {}
        eval_nxt = eval_v.get("next") or {}
        changed_action = bool(eval_v) and bool(orig_v) and (orig_v.get("action") != eval_v.get("action"))
        changed_next = bool(eval_v) and bool(orig_v) and (
            orig_nxt.get("kind"), orig_nxt.get("rule"), orig_nxt.get("price"), orig_nxt.get("direction")
        ) != (
            eval_nxt.get("kind"), eval_nxt.get("rule"), eval_nxt.get("price"), eval_nxt.get("direction")
        )
        has_change_text = bool(str(eval_v.get("change") or "").strip())
        if changed_action:
            ref_obs["eval_view_changed_action"] += 1
        if changed_next:
            ref_obs["eval_view_changed_next"] += 1
        if has_change_text:
            ref_obs["eval_view_has_change_text"] += 1

        th_in_eval = [t for t in topic_hist if t.get("work") == eval_w]
        th_refs_orig = sum(
            1 for t in th_in_eval
            if orig_vid and any(orig_vid in str(rf) for rf in (t.get("refs") or []))
        )
        if th_in_eval:
            ref_obs["same_work_topic_updates"] += 1
        if th_refs_orig > 0:
            ref_obs["same_work_topic_updates_referencing_orig"] += 1

        # Same-work knowledge: separate direct refuted lesson note vs unrelated knowledge (NEITHER is auto-修订方法!)
        created_k = [
            k for k in knowledge_pre
            if (k.get("evidence") or {}).get("work") == eval_w or (eval_vid and k.get("view") == eval_vid)
        ]
        direct_note_k = []
        unrelated_k = []
        for k in created_k:
            ev = k.get("evidence") or {}
            srcs = ev.get("sources") or []
            meth = str(ev.get("method") or "")
            if orig_vid and (
                any(orig_vid in str(s) for s in srcs)
                or meth == f"refuted:{orig_vid}"
                or orig_vid in meth
                or str(r.get("id") or "") in [str(s) for s in srcs]
            ):
                direct_note_k.append(k)
            else:
                unrelated_k.append(k)
        if created_k:
            ref_obs["same_work_any_knowledge_created"] += 1
        if direct_note_k:
            ref_obs["same_work_refuted_note_knowledge"] += 1
        if unrelated_k:
            ref_obs["same_work_unrelated_knowledge"] += 1

        # Check C04-style feedbackRef follow-up views strictly before cutoff_ms
        ass_list = [
            a for a in eval_v.get("assessments") or []
            if orig_vid and (
                orig_vid in str(a.get("ref") or "")
                or (questions_pre.get(a.get("ref")) or {}).get("view") == orig_vid
            )
        ]
        fb_refs = {
            f"work/{eval_w}/view/{eval_vid}/v{eval_v.get('revision')}/{a.get('ref')}"
            for a in ass_list
            if eval_w and eval_vid and a.get("ref")
        }
        subjects = {
            s["id"] for s in (orig_v.get("subjects") or []) + (eval_v.get("subjects") or [])
            if isinstance(s, dict) and s.get("id")
        }
        followup_adopted = False
        followup_topic_bumped = False
        followup_direct_ref = False
        if fb_refs and _is_finite_num(eval_v.get("at")):
            for lv in views_pre:
                if int(lv.get("at") or 0) <= int(eval_v["at"]):
                    continue
                lw = work_by_id.get(lv.get("work")) or {}
                fb_ref = lw.get("feedbackRef")
                if fb_ref not in fb_refs:
                    continue
                use_hit = next(
                    (
                        u for u in lv.get("uses") or []
                        if u.get("ref") == fb_ref and u.get("use") == "adopt" and str(u.get("reason") or "").strip()
                    ),
                    None,
                )
                if not use_hit:
                    continue
                followup_adopted = True
                edits = [
                    t for t in topic_hist
                    if t.get("work") == lv.get("work") and t.get("id") in subjects and str(t.get("reason") or "").strip()
                ]
                for t in edits:
                    prevs = [
                        p for p in topic_hist
                        if p.get("id") == t.get("id")
                        and int(p.get("updated") or 0) < int(t.get("updated") or 0)
                        and p.get("work") != t.get("work")
                    ]
                    old = prevs[-1] if prevs else None
                    bumped = bool(
                        old
                        and old.get("version")
                        and t.get("version")
                        and t["version"] > old["version"]
                        and t.get("owner") == old.get("owner")
                        and str(lv.get("change") or "").strip()
                        and t.get("hypothesis")
                    )
                    if bumped:
                        followup_topic_bumped = True
                        if fb_ref in (t.get("refs") or []):
                            followup_direct_ref = True
        if followup_adopted:
            ref_obs["followup_feedback_adopted"] += 1
        if followup_topic_bumped:
            ref_obs["followup_topic_version_bumped"] += 1
        if followup_direct_ref:
            ref_obs["followup_topic_revised_with_direct_ref"] += 1

        method_or_skill_revised = False
        for fm in frozen_method_receipts_pre:
            if int(fm.get("at") or 0) < int(r.get("at") or 0):
                continue
            sample = _load_obj(fm.get("result")) or {}
            if orig_vid and sample.get("view") == orig_vid and sample.get("stance") == "reject":
                method_or_skill_revised = True
                break
        if method_or_skill_revised:
            ref_obs["followup_method_or_skill_revised"] += 1

        # Original knowledge invalidation strictly timestamped < cutoff_ms
        orig_k = [
            k for k in knowledge_pre
            if (orig_vid and k.get("view") == orig_vid)
            or (orig_v.get("work") and (k.get("evidence") or {}).get("work") == orig_v.get("work"))
        ]
        downgraded_k = False
        retired_k = False
        for k in orig_k:
            rr_ms, rr_unk = _knowledge_invalidated_at_ms(k, k_all_by_id, receipts_pre, kind="reviewRequired")
            if rr_unk:
                ref_obs["orig_knowledge_unknown_invalidation_time"] += 1
            elif rr_ms is not None and rr_ms < cutoff_ms:
                downgraded_k = True
            wd_ms, wd_unk = _knowledge_invalidated_at_ms(k, k_all_by_id, receipts_pre, kind="withdrawn")
            sp_ms, sp_unk = _knowledge_invalidated_at_ms(k, k_all_by_id, receipts_pre, kind="superseded")
            if wd_unk or sp_unk:
                ref_obs["orig_knowledge_unknown_invalidation_time"] += 1
            if (wd_ms is not None and wd_ms < cutoff_ms) or (sp_ms is not None and sp_ms < cutoff_ms):
                retired_k = True

        # Strict causal labels (provable from raw records only)
        modified_judgment = changed_action or (th_refs_orig > 0)
        revised_method = followup_direct_ref or method_or_skill_revised
        later_ref_of_eval = sum(
            1 for rr in ref_receipts
            if int(rr.get("at") or 0) > int(r.get("at") or 0) and eval_vid and rr.get("ref") == eval_vid
        )
        repeated_mistake = later_ref_of_eval > 0
        later_eval_on_eval = [
            hr for hr in hyps
            if int(hr.get("at") or 0) > int(r.get("at") or 0) and eval_vid and hr.get("ref") == eval_vid
        ]
        work_mrecs = [mr for mr in receipts_pre if mr.get("work") == eval_w and mr.get("kind") == "memory"]
        refl = next((mr.get("status") for mr in work_mrecs if mr.get("action") == "回看本人判断"), "none")
        reflection_status_counts[str(refl)] += 1

        has_proven_action = modified_judgment or revised_method or downgraded_k or retired_k
        unhandled = (not has_proven_action) and (not direct_note_k) and (not followup_adopted)
        unprovable = (not has_proven_action) or ((not later_eval_on_eval) and (not repeated_mistake))

        labels: list[str] = ["识别错误"]
        if modified_judgment:
            labels.append("修改判断")
        if revised_method:
            labels.append("修订方法")
        if downgraded_k:
            labels.append("降级知识")
        if retired_k:
            labels.append("退役知识")
        if repeated_mistake:
            labels.append("后续再次犯错")
        if unhandled:
            labels.append("未处理")
        if unprovable:
            labels.append("无法证明")
        for lbl in labels:
            ref_outcome_counts[lbl] += 1

        ref_traces.append({
            "index": idx,
            "at_utc": _format_utc(int(r.get("at") or 0)),
            "orig_view": orig_vid[:8],
            "eval_view": eval_vid[:8],
            "changed_action": changed_action,
            "changed_next": changed_next,
            "topic_updates": len(th_in_eval),
            "topic_updates_ref_orig": th_refs_orig,
            "direct_refuted_note": len(direct_note_k),
            "unrelated_same_work_k": len(unrelated_k),
            "followup_adopted": followup_adopted,
            "followup_topic_bumped": followup_topic_bumped,
            "followup_direct_ref": followup_direct_ref,
            "reflection_status": refl,
            "later_ref_of_eval": later_ref_of_eval,
            "labels": labels,
        })

    all_8_ref_labels = [
        "识别错误",
        "修改判断",
        "修订方法",
        "降级知识",
        "退役知识",
        "后续再次犯错",
        "未处理",
        "无法证明",
    ]
    refuted_summary = {
        "total": len(ref_receipts),
        "outcome_counts": {lbl: ref_outcome_counts.get(lbl, 0) for lbl in all_8_ref_labels},
        "unknown_count": ref_outcome_counts.get("无法证明", 0),
        "observable_facts": ref_obs,
        "reflection_status_counts": dict(sorted(reflection_status_counts.items())),
        "traces": ref_traces,
    }

    # ------------------------------------------------------------------
    # Task 3: Cross-work citations (strict causal evidence, no misattribution)
    # ------------------------------------------------------------------
    eval_recs_by_view: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for hr in hyps:
        if hr.get("ref"):
            eval_recs_by_view[str(hr["ref"])].append(hr)

    child_stages = ("evidence", "fields", "program", "research", "skill")
    children_by_parent: dict[str, list[dict[str, Any]]] = defaultdict(list)
    child_code_dataset_by_parent: dict[str, set[tuple[str, str]]] = defaultdict(set)
    child_snapshots_by_parent: dict[str, set[str]] = defaultdict(set)
    for w in works_pre:
        p_id = w.get("parent")
        if not p_id or w.get("stage") not in child_stages:
            continue
        p_str = str(p_id)
        children_by_parent[p_str].append(w)
        if w.get("snapshot"):
            child_snapshots_by_parent[p_str].add(str(w["snapshot"]))
        if w.get("stage") in ("program", "skill") and w.get("artifact"):
            c_obj = _load_obj(w["artifact"])
            if isinstance(c_obj, dict) and c_obj.get("code_hash") and c_obj.get("dataset_hash"):
                child_code_dataset_by_parent[p_str].add((str(c_obj["code_hash"]), str(c_obj["dataset_hash"])))

    # Verified direct frozen method/comparison pairs strictly before cutoff_ms (NEVER global studies!)
    verified_rep_pairs: set[tuple[str, str]] = set()
    for fm in frozen_method_receipts_pre:
        if fm.get("id") and fm.get("result"):
            verified_rep_pairs.add((str(fm["id"]), str(fm["result"])))

    blocked_memory_ref_by_work: dict[str, list[str]] = defaultdict(list)
    for r in receipts_pre:
        if r.get("kind") == "event" and r.get("status") == "blocked":
            diag = r.get("diagnosis") if isinstance(r.get("diagnosis"), dict) else {}
            if diag.get("code") == "memory_ref":
                blocked_memory_ref_by_work[str(r.get("work") or "")].append(json.dumps(diag, ensure_ascii=False))

    k_origin_work = {k["id"]: (k.get("evidence") or {}).get("work") for k in knowledge_pre}
    k_origin_view = {k["id"]: view_by_id.get(k.get("view")) or {} for k in knowledge_pre}

    edge_labels: Counter[str] = Counter()
    item_label_map: dict[str, set[str]] = defaultdict(set)
    k_domains: Counter[str] = Counter()
    same_rev_items = 0
    cross_rev_items = 0
    pit_future_edges = 0
    post_supersede_edges = 0
    unknown_invalidation_time_edges = 0
    total_edges = 0
    cite_obs = {
        "explicit_adopt_edges": 0,
        "explicit_reject_edges": 0,
        "edges_in_works_with_child_jobs": 0,
        "edges_with_direct_child_overlap": 0,
        "edges_on_later_refuted_views": 0,
        "edges_with_direct_refutation_link": 0,
        "edges_on_later_supported_views": 0,
        "edges_on_inconclusive_views": 0,
        "edges_on_unevaluated_views": 0,
        "edges_on_unresolved_action_views": 0,
        "edges_citing_already_invalidated_k": 0,
    }

    for v in views_pre:
        vw = str(v.get("work") or "")
        v_at = int(v.get("at") or 0)
        v_work_obj = work_by_id.get(vw) or {}
        v_eval_recs = eval_recs_by_view.get(v["id"], [])
        v_eval_statuses = [str(hr.get("status") or "") for hr in v_eval_recs]
        has_any_child = bool(children_by_parent.get(vw))
        v_child_snaps = child_snapshots_by_parent.get(vw, set())
        v_child_cds = child_code_dataset_by_parent.get(vw, set())

        for u in v.get("uses") or []:
            ref_str = str(u.get("ref") or "")
            use_mode = str(u.get("use") or "cite")
            for kid, origin_work in k_origin_work.items():
                if not (ref_str == kid or ref_str.endswith(kid)) or vw == str(origin_work or ""):
                    continue
                total_edges += 1
                k = k_by_id[kid]
                k_at = int(k.get("at") or 0)
                if k_at > v_at:
                    pit_future_edges += 1

                if use_mode == "adopt":
                    cite_obs["explicit_adopt_edges"] += 1
                elif use_mode == "reject":
                    cite_obs["explicit_reject_edges"] += 1
                if has_any_child:
                    cite_obs["edges_in_works_with_child_jobs"] += 1
                if v.get("action") == "unresolved":
                    cite_obs["edges_on_unresolved_action_views"] += 1

                if not v_eval_statuses:
                    cite_obs["edges_on_unevaluated_views"] += 1
                elif "refuted" in v_eval_statuses:
                    cite_obs["edges_on_later_refuted_views"] += 1
                elif "supported" in v_eval_statuses:
                    cite_obs["edges_on_later_supported_views"] += 1
                else:
                    cite_obs["edges_on_inconclusive_views"] += 1

                # Timestamp-respecting invalidation check (NO future-state leakage!)
                k_inv_times: list[int] = []
                for kind_name in ("superseded", "withdrawn", "reviewRequired"):
                    ts, is_unk = _knowledge_invalidated_at_ms(k, k_all_by_id, receipts_pre, kind=kind_name)
                    if is_unk:
                        unknown_invalidation_time_edges += 1
                    elif ts is not None:
                        k_inv_times.append(ts)
                k_invalid_before_v = any(ts <= v_at for ts in k_inv_times)
                if k_invalid_before_v:
                    post_supersede_edges += 1
                    cite_obs["edges_citing_already_invalidated_k"] += 1

                # Direct refutation link implicating k (not merely refuted citing view!)
                v_refuted_implicating_k = False
                for hr in v_eval_recs:
                    if hr.get("status") != "refuted":
                        continue
                    ev = eval_view_by_work.get(hr.get("work")) or {}
                    for a in ev.get("assessments") or []:
                        if v["id"] not in str(a.get("ref") or ""):
                            continue
                        a_refs = [str(x) for x in (a.get("refs") or [])]
                        a_reason = str(a.get("reason") or "")
                        if any(kid in x for x in a_refs) or (kid in a_reason) or (len(kid) >= 8 and kid[:8] in a_reason):
                            v_refuted_implicating_k = True
                            break
                if v_refuted_implicating_k:
                    cite_obs["edges_with_direct_refutation_link"] += 1

                # Direct child-job overlap (same snapshot or same code_hash+dataset_hash as origin work)
                orig_v = k_origin_view[kid]
                orig_snap = str(orig_v.get("snapshot") or "")
                ow_str = str(origin_work or "")
                orig_cds = child_code_dataset_by_parent.get(ow_str, set())
                direct_child_overlap = bool(
                    (orig_snap and orig_snap in v_child_snaps)
                    or (orig_cds and bool(v_child_cds & orig_cds))
                )
                if direct_child_overlap:
                    cite_obs["edges_with_direct_child_overlap"] += 1

                # Corroborated reject check
                k_orig_refuted_before_v = any(
                    hr.get("status") == "refuted" and int(hr.get("at") or 0) <= v_at
                    for hr in eval_recs_by_view.get(str(k.get("view") or ""), [])
                )
                reject_corroborated = (use_mode == "reject") and (
                    k_invalid_before_v or k_orig_refuted_before_v or ("supported" in v_eval_statuses)
                )

                # Direct verified replication pair (never global studies!)
                rep = (k.get("evidence") or {}).get("replication")
                has_verified_rep = (
                    isinstance(rep, dict)
                    and isinstance(rep.get("basis"), list)
                    and len(rep["basis"]) == 2
                    and (str(rep.get("first") or ""), str(rep["basis"][0])) in verified_rep_pairs
                    and (str(rep.get("second") or ""), str(rep["basis"][1])) in verified_rep_pairs
                )
                direct_effective_reuse = (use_mode == "adopt") and has_verified_rep and ("supported" in v_eval_statuses)

                # Direct invalid reuse (memory_ref block referencing k)
                direct_invalid_reuse = (use_mode != "reject") and (v_work_obj.get("state") == "blocked") and any(
                    kid in txt or (len(kid) >= 8 and kid[:8] in txt)
                    for txt in blocked_memory_ref_by_work.get(vw, [])
                )

                if direct_effective_reuse:
                    lbl = "有效复用"
                elif use_mode != "reject" and (k_invalid_before_v or v_refuted_implicating_k):
                    lbl = "错误复用"
                elif reject_corroborated:
                    lbl = "正确拒用"
                elif use_mode != "reject" and direct_child_overlap:
                    lbl = "重复调查"
                elif direct_invalid_reuse:
                    lbl = "无效复用"
                else:
                    lbl = "无法判断"

                edge_labels[lbl] += 1
                item_label_map[kid].add(lbl)

    for kid in item_label_map:
        k = k_by_id[kid]
        k_domains[str((k.get("evidence") or {}).get("domain") or "unknown")] += 1
        orig_rev = k_origin_view[kid].get("revision")
        any_same = any(
            v.get("revision") == orig_rev
            for v in views_pre
            if v.get("work") != k_origin_work[kid]
            and any(str(u.get("ref") or "") == kid or str(u.get("ref") or "").endswith(kid) for u in v.get("uses") or [])
        )
        if any_same:
            same_rev_items += 1
        else:
            cross_rev_items += 1

    item_priority = ("有效复用", "错误复用", "正确拒用", "重复调查", "无效复用", "无法判断")
    item_primary: Counter[str] = Counter()
    for _kid, lbls in item_label_map.items():
        chosen = next((l for l in item_priority if l in lbls), "无法判断")
        item_primary[chosen] += 1

    all_6_cite_labels = ["有效复用", "无效复用", "重复调查", "正确拒用", "错误复用", "无法判断"]
    citation_summary = {
        "distinct_items": len(item_label_map),
        "total_edges": total_edges,
        "by_domain": dict(sorted(k_domains.items())),
        "same_revision_items": same_rev_items,
        "cross_revision_items": cross_rev_items,
        "pit_future_edges": pit_future_edges,
        "post_supersede_or_withdrawn_edges": post_supersede_edges,
        "unknown_invalidation_time_edges": unknown_invalidation_time_edges,
        "edge_label_counts": {lbl: edge_labels.get(lbl, 0) for lbl in all_6_cite_labels},
        "item_primary_counts": {lbl: item_primary.get(lbl, 0) for lbl in all_6_cite_labels},
        "unknown_edges": edge_labels.get("无法判断", 0),
        "unknown_items": item_primary.get("无法判断", 0),
        "observable_facts": cite_obs,
    }

    # Dynamic factual gap observations (NO hardcoded window counts or root causes!)
    observed_gaps: list[str] = []
    if inc_receipts:
        observed_gaps.append(
            f"Inconclusive evaluations={len(inc_receipts)} "
            f"(unknown={inconclusive_summary['unknown_count']}, "
            f"missing_review_window={provable_structural_counts.get('缺少时间周期', 0)}, "
            f"text_inferred_eval_mechanism={text_inferred_counts.get('评估机制问题', 0)})."
        )
    if ref_receipts:
        observed_gaps.append(
            f"Refuted evaluations={len(ref_receipts)} "
            f"(proven_method_revisions={ref_outcome_counts.get('修订方法', 0)}, "
            f"same_work_refuted_notes={ref_obs['same_work_refuted_note_knowledge']}, "
            f"unprovable={ref_outcome_counts.get('无法证明', 0)})."
        )
    if total_edges:
        observed_gaps.append(
            f"Cross-work citation edges={total_edges} across {len(item_label_map)} items "
            f"(unknown_edges={citation_summary['unknown_edges']}, "
            f"direct_child_overlap={cite_obs['edges_with_direct_child_overlap']}, "
            f"direct_refutation_link={cite_obs['edges_with_direct_refutation_link']})."
        )
    if obj_integrity["mismatched"] or obj_integrity["missing"]:
        observed_gaps.append(
            f"Object integrity issues: missing={obj_integrity['missing']}, mismatched={obj_integrity['mismatched']}."
        )

    return {
        "cutoff_utc": _format_utc(cutoff_ms),
        "object_integrity": obj_integrity,
        "inconclusive_analysis": inconclusive_summary,
        "refuted_analysis": refuted_summary,
        "citation_analysis": citation_summary,
        "observed_gaps": observed_gaps,
    }

def analyze_100x_optimization(
    mandate: dict[str, Any],
    objects_dir: str | Path,
    usage_by_receipt: dict[str, Any],
    from_ms: int,
    until_ms: int,
) -> dict[str, Any]:
    """A07: First-principles, deduplicated cost & duplicate-work analysis for [from_ms, until_ms).

    Strictly compares underlying object payloads so changed market/capital data is NEVER
    counted as a duplicate read. Self-correction ∩ blocked_work overlap is never double-counted.
    """
    obj_root = Path(objects_dir)
    acc = recompute_window_accounting(mandate, usage_by_receipt, from_ms, until_ms)
    work_by_id, _rb, _al, root_work = reconstruct_lineage(mandate)
    within = lambda ts: from_ms <= ts < until_ms
    total_tokens = int(acc["total"]["tokens"])
    total_requests = int(acc["total"]["requests"])

    a07_obj_cache: dict[str, dict[str, Any] | None] = {}
    a07_obj_integrity = {"checked": 0, "valid": 0, "missing": 0, "mismatched": 0, "invalid_json": 0}

    def _load(h: Any) -> dict[str, Any] | None:
        if not _is_sha256(h):
            return None
        key = str(h).lower()
        if key in a07_obj_cache:
            return a07_obj_cache[key]
        a07_obj_integrity["checked"] += 1
        data, err = _read_verified_object(obj_root, key)
        if err is None and data is not None:
            a07_obj_integrity["valid"] += 1
            a07_obj_cache[key] = data
            return data
        if err == "object_missing":
            a07_obj_integrity["missing"] += 1
        elif err == "digest_mismatch":
            a07_obj_integrity["mismatched"] += 1
        else:
            a07_obj_integrity["invalid_json"] += 1
        a07_obj_cache[key] = None
        return None

    win_receipts = [r for r in mandate.get("receipts") or [] if within(int(r.get("at") or 0))]
    snaps: list[tuple[dict[str, Any], dict[str, Any]]] = []
    evidences: list[tuple[dict[str, Any], dict[str, Any]]] = []
    fields_calls: list[tuple[dict[str, Any], dict[str, Any], dict[str, Any]]] = []
    recall_calls: list[tuple[dict[str, Any], dict[str, Any], int]] = []
    delegations = 0

    for r in win_receipts:
        kind = r.get("kind")
        action = str(r.get("action") or "")
        if kind == "event" and action in ("委派任务", "原生任务委派"):
            delegations += 1
        if kind == "tool" and action == "snapshot":
            obj = _load(r.get("result"))
            if obj is not None:
                snaps.append((r, obj))
        elif kind == "tool" and action == "evidence":
            obj = _load(r.get("result"))
            if obj is not None:
                evidences.append((r, obj))
        elif kind == "tool" and action == "fields":
            inp = _load(r.get("input")) or {}
            res = _load(r.get("result")) or {}
            fields_calls.append((r, inp, res))
        elif kind == "memory" and action == "查找适用经验":
            obj = _load(r.get("result")) or {}
            sz = (obj_root / r["result"]).stat().st_size if isinstance(r.get("result"), str) and (obj_root / r["result"]).is_file() else 0
            recall_calls.append((r, obj, sz))

    # 1. Compare snapshots pairwise by actual payload equality
    dup_market_sections = 0
    changed_market_snapshots = 0
    dup_capital_reads = 0
    changed_capital_reads = 0
    dup_news_reads = 0
    changed_news_reads = 0
    for (r_prev, prev), (r_curr, curr) in zip(snaps, snaps[1:]):
        pi = ((prev.get("instruments") or [{}])[0].get("data") or {})
        ci = ((curr.get("instruments") or [{}])[0].get("data") or {})
        same_bars = pi.get("bars") == ci.get("bars")
        same_factors = pi.get("factors") == ci.get("factors")
        same_signals = pi.get("signals") == ci.get("signals")
        same_book = pi.get("book") == ci.get("book")
        same_deriv = pi.get("derivatives") == ci.get("derivatives")
        if same_bars and same_factors and same_signals and same_book and same_deriv:
            dup_market_sections += 1
        else:
            changed_market_snapshots += 1

        prev_news = [n.get("id") for n in pi.get("news") or [] if isinstance(n, dict)]
        curr_news = [n.get("id") for n in ci.get("news") or [] if isinstance(n, dict)]
        if prev_news and prev_news == curr_news:
            dup_news_reads += 1
        elif prev_news != curr_news:
            changed_news_reads += 1

        pf_prev = prev.get("portfolio") or {}
        pf_curr = curr.get("portfolio") or {}
        if (
            pf_prev.get("balance_observed_at") == pf_curr.get("balance_observed_at")
            and pf_prev.get("venue_reported_equity") == pf_curr.get("venue_reported_equity")
            and pf_prev.get("blockers") == pf_curr.get("blockers")
        ):
            dup_capital_reads += 1
        else:
            changed_capital_reads += 1

    # 2. Check evidence calls that duplicate an already-fetched snapshot at identical as_of
    dup_evidence_products = 0
    snap_by_as_of: dict[int, dict[str, dict[str, Any]]] = {}
    for _, s_obj in snaps:
        as_of = s_obj.get("as_of")
        if not _is_finite_num(as_of):
            continue
        bucket = snap_by_as_of.setdefault(int(as_of), {})
        for inst in s_obj.get("instruments") or []:
            pid = (inst.get("product") or {}).get("id")
            if pid:
                bucket[str(pid)] = inst.get("data") or {}
    for _, e_obj in evidences:
        as_of = e_obj.get("as_of")
        if not _is_finite_num(as_of) or int(as_of) not in snap_by_as_of:
            continue
        known = snap_by_as_of[int(as_of)]
        for inst in e_obj.get("instruments") or []:
            pid = str((inst.get("product") or {}).get("id") or "")
            if pid in known:
                ed = inst.get("data") or {}
                kd = known[pid]
                if any(ed.get(sec) is not None and ed.get(sec) == kd.get(sec) for sec in ("bars", "factors", "book")):
                    dup_evidence_products += 1

    # 3. Check fields off-by-one / near-identical queries within same parent work
    near_dup_fields = 0
    fields_by_parent: dict[str, list[tuple[dict[str, Any], dict[str, Any]]]] = defaultdict(list)
    for r, inp, res in fields_calls:
        w = work_by_id.get(r.get("work")) or {}
        parent = str(w.get("parent") or w.get("id") or "")
        fields_by_parent[parent].append((inp, res))
    for _parent, calls in fields_by_parent.items():
        for i in range(len(calls)):
            for j in range(i + 1, len(calls)):
                a_inp, _ = calls[i]
                b_inp, _ = calls[j]
                if (
                    a_inp.get("product") == b_inp.get("product")
                    and a_inp.get("group") == b_inp.get("group")
                    and a_inp.get("fields") == b_inp.get("fields")
                    and a_inp.get("aggregate") == b_inp.get("aggregate")
                    and a_inp.get("snapshot") == b_inp.get("snapshot")
                ):
                    near_dup_fields += 1

    # 4. Eager full recall vs indexed recall (same problem)
    eager_recalls = [(r, sz) for r, obj, sz in recall_calls if r.get("status") == "recalled"]
    indexed_recalls = [(r, sz) for r, obj, sz in recall_calls if r.get("status") == "indexed"]

    # 5. Deduplicated request/token buckets (NO double counting of self-correction ∩ blocked!)
    bd = acc["breakdown"]
    corr_req = int(bd["correction_total_requests"])
    corr_tok = int(bd["correction_total_tokens"])
    blocked_req = int(bd["blocked_work"]["requests"])
    blocked_tok = int(bd["blocked_work"]["tokens"])
    overlap_req = int(bd["overlap_correction_and_blocked"]["requests"])
    overlap_tok = int(bd["overlap_correction_and_blocked"]["tokens"])
    att_req = int(bd["attention"]["requests"]) + int(bd["attention_correction"]["requests"])
    att_tok = int(bd["attention"]["tokens"]) + int(bd["attention_correction"]["tokens"])
    att_non_corr_req = int(bd["attention"]["requests"])
    att_non_corr_tok = int(bd["attention"]["tokens"])
    blocked_non_corr_req = blocked_req - overlap_req
    blocked_non_corr_tok = blocked_tok - overlap_tok
    union_waste_req = corr_req + blocked_non_corr_req + att_non_corr_req
    union_waste_tok = corr_tok + blocked_non_corr_tok + att_non_corr_tok

    # Count context bloat inside attention work (tools 6641 vs 2468, recall 5449 vs 589)
    att_works = [w for w in acc["by_work"] if w.get("is_attention")]
    normal_works = [w for w in acc["by_work"] if not w.get("is_attention")]
    att_tool_overhead_bytes = 0
    base_tools: int | None = None
    if att_works and normal_works:
        base_tools = min(normal_works[0]["tool_bytes_unique"] or [0])
        for aw in att_works:
            for sz in aw["tool_bytes"]:
                att_tool_overhead_bytes += max(0, sz - base_tools)

    # Check if native delegations occurred in window
    native_delegations = sum(
        1 for w in work_by_id.values()
        if w.get("stage") == "delegate" and within(int(w.get("at") or 0))
    )

    # 6. Audit self-corrections by observed hindsight outcome & exact-duplicate model calls.
    # Legacy coarse (reference, refs) labels cover distinct errors (e.g. unknown_ref vs memory_stance),
    # and even identical reasons can succeed on retry; never classify them as ex-ante provably avoidable.
    usage_idx = _normalize_usage_index(usage_by_receipt)
    usage_provided = bool(usage_idx)
    withdrawn_views = {
        str(v.get("id") or "")
        for v in (mandate.get("views") or [])
        if isinstance(v, dict) and v.get("withdrawn")
    }
    correcting_by_ref: dict[tuple[str, str], dict[str, Any]] = {}
    failed_after_ref: set[tuple[str, str]] = set()
    recorded_times_by_work: dict[str, list[int]] = defaultdict(list)
    new_evidence_times_by_work: dict[str, list[int]] = defaultdict(list)
    for r in win_receipts:
        wid = str(r.get("work") or "")
        at_ms = int(r.get("at") or 0)
        kind = r.get("kind")
        status = r.get("status")
        ref_id = str(r.get("ref") or "")
        if kind == "event" and status == "correcting" and ref_id:
            correcting_by_ref[(wid, ref_id)] = r
            failed_after_ref.add((wid, ref_id))
        elif kind == "event" and status == "blocked" and ref_id:
            failed_after_ref.add((wid, ref_id))
        elif kind == "event" and status == "recorded" and r.get("action") in ("保存判断", "计划变更"):
            if r.get("action") == "保存判断" and ref_id and ref_id in withdrawn_views:
                continue
            recorded_times_by_work[wid].append(at_ms)
        elif kind in ("tool", "memory") and status in ("returned", "read", "recalled"):
            new_evidence_times_by_work[wid].append(at_ms)

    def _receipt_tokens(rec: dict[str, Any]) -> int:
        samples = usage_idx.get(rec["id"]) if usage_provided else [rec.get("usage")]
        tok = 0
        for s in samples or []:
            if isinstance(s, dict) and _is_nonneg_int(s.get("input")) and _is_nonneg_int(s.get("output")):
                tok += int(s["input"]) + int(s["output"])
        return tok

    seen_ok_model_inputs: set[tuple[str, str, str]] = set()
    ex_ante_exact_dup_req = 0
    ex_ante_exact_dup_tok = 0
    exact_dup_details: list[dict[str, Any]] = []

    seen_corr_by_work: dict[str, tuple[int, str, str, str]] = {}
    hindsight_failed_corr_req = 0
    hindsight_failed_corr_tok = 0
    hindsight_failed_coarse_repeat_req = 0
    hindsight_failed_coarse_repeat_tok = 0
    successful_recovery_corr_req = 0
    successful_recovery_corr_tok = 0
    unknown_outcome_corr_req = 0
    unknown_outcome_corr_tok = 0
    correction_audit_details: list[dict[str, Any]] = []

    sorted_win_receipts = sorted(win_receipts, key=lambda x: (int(x.get("at") or 0), str(x.get("id") or "")))
    for r in sorted_win_receipts:
        if r.get("kind") != "model" or r.get("status") not in ("received", "done"):
            continue
        wid = str(r.get("work") or "")
        rid = str(r.get("id") or "")
        action = str(r.get("action") or "")
        r_at = int(r.get("at") or 0)
        tok = _receipt_tokens(r)
        inp_hash = r.get("input")
        if _is_sha256(inp_hash):
            dup_key = (wid, action, str(inp_hash).lower())
            if dup_key in seen_ok_model_inputs:
                ex_ante_exact_dup_req += 1
                ex_ante_exact_dup_tok += tok
                exact_dup_details.append({
                    "receipt_prefix": rid[:8],
                    "work_prefix": wid[:8],
                    "action": action,
                    "tokens": tok,
                })
            elif (wid, rid) not in failed_after_ref:
                seen_ok_model_inputs.add(dup_key)

        is_corr = action.startswith("负责人自纠") or (
            bool(r.get("ref")) and action != "负责人判断"
        )
        if not is_corr:
            continue
        ev = correcting_by_ref.get((wid, str(r.get("ref") or "")))
        diag = (ev.get("diagnosis") if (ev is not None and isinstance(ev.get("diagnosis"), dict)) else {})
        code = str(diag.get("code") or "")
        field = re.sub(r"\[\d+\]", "[]", str(diag.get("field") or ""))
        ev_res = _load(ev.get("result")) if ev is not None else None
        reason = str((ev_res or {}).get("reason") or "") if isinstance(ev_res, dict) else ""
        is_coarse_ref = code == "reference" and field == "refs"
        ev_at = int(ev.get("at") or r_at) if ev is not None else r_at

        prev = seen_corr_by_work.get(wid)
        same_coarse_as_prev = False
        same_reason_as_prev = False
        had_new_ev = False
        if prev is not None:
            prev_at, prev_code, prev_field, prev_reason = prev
            same_coarse_as_prev = bool(code and code != "unknown" and code == prev_code and field == prev_field)
            same_reason_as_prev = bool(reason and reason == prev_reason)
            had_new_ev = any(prev_at < t < ev_at for t in new_evidence_times_by_work.get(wid, []))
        if ev is not None and code and code != "unknown":
            seen_corr_by_work[wid] = (ev_at, code, field, reason)

        if (wid, rid) in failed_after_ref:
            outcome = "hindsight_failed"
            hindsight_failed_corr_req += 1
            hindsight_failed_corr_tok += tok
            if same_coarse_as_prev and not had_new_ev:
                hindsight_failed_coarse_repeat_req += 1
                hindsight_failed_coarse_repeat_tok += tok
        elif any(t > r_at for t in recorded_times_by_work.get(wid, [])):
            outcome = "succeeded_recovery"
            successful_recovery_corr_req += 1
            successful_recovery_corr_tok += tok
        else:
            outcome = "unknown_outcome"
            unknown_outcome_corr_req += 1
            unknown_outcome_corr_tok += tok

        correction_audit_details.append({
            "receipt_prefix": rid[:8],
            "work_prefix": wid[:8],
            "code": code,
            "field": field,
            "coarse_label_insufficient": is_coarse_ref,
            "same_coarse_as_prev": same_coarse_as_prev,
            "same_reason_as_prev": same_reason_as_prev,
            "had_new_evidence": had_new_ev,
            "outcome": outcome,
            "ex_ante_provable": False,
            "tokens": tok,
        })

    # Compute retained primary productive tokens per original problem (must stay > 0!)
    retained_by_problem: dict[str, int] = defaultdict(int)
    for w_entry in acc["by_work"]:
        retained_by_problem[w_entry["problem_prefix"]] += int(w_entry.get("primary_non_corr_tokens") or 0)
    preserves_all_original_problems = bool(retained_by_problem) and all(v > 0 for v in retained_by_problem.values())

    def _ratio(saved: int, requests_saved: int | None = None) -> dict[str, Any]:
        rem = max(0, total_tokens - saved)
        factor = round(total_tokens / rem, 2) if rem > 0 else None
        pct = round(saved / total_tokens * 100.0, 2) if total_tokens > 0 else 0.0
        out = {"avoidable_tokens": saved, "remaining_tokens": rem, "reduction_pct": pct, "multiplier": factor}
        if requests_saved is not None:
            out["avoidable_requests"] = requests_saved
        return out

    s1_tok = corr_tok
    s1_req = corr_req
    s2_tok = min(total_tokens, corr_tok + att_non_corr_tok)
    s2_req = corr_req + att_non_corr_req

    items = [
        {
            "item": "完全相同输入哈希的确定性重复模型调用（事前可证可省）",
            "category": "无新增证据的模型调用",
            "evidence_tier": "provably_avoidable" if ex_ante_exact_dup_req > 0 else "no_waste_observed",
            "current_count": ex_ante_exact_dup_req,
            "current_tokens": ex_ante_exact_dup_tok,
            "avoidable_count": ex_ante_exact_dup_req,
            "avoidable_tokens": ex_ante_exact_dup_tok,
            "estimated_gain": (
                f"{round(ex_ante_exact_dup_tok / total_tokens * 100, 2)}%（事前可证确定性重复）"
                if total_tokens and ex_ante_exact_dup_tok > 0 else "0 Token（本窗无事前可证可省的重复模型调用）"
            ),
            "evidence": f"同 work+action+input_sha256 且前次未失败的完全重复调用={ex_ante_exact_dup_req} 次：{exact_dup_details}；旧版宽泛 reference/refs 不再计入事前可证节省。",
            "risk": "仅跳过输入完全相同且前次已成功的确定性重复请求。",
            "minimal_verification": "核对后续窗口同 work+action+input_sha256 重复模型调用为 0。",
        },
        {
            "item": "事后失败的自纠回合（含旧版宽泛 reference/refs 二次自纠，非事前可证）",
            "category": "相同错误重复自纠",
            "evidence_tier": "candidate_saving",
            "current_count": hindsight_failed_corr_req,
            "current_tokens": hindsight_failed_corr_tok,
            "avoidable_count": hindsight_failed_corr_req,
            "avoidable_tokens": hindsight_failed_corr_tok,
            "provably_avoidable_tokens": 0,
            "estimated_gain": (
                f"{round(hindsight_failed_corr_tok / total_tokens * 100, 2)}%（候选节省，非事前已证）"
                if total_tokens else "0%"
            ),
            "evidence": (
                f"事后失败自纠 {hindsight_failed_corr_req} 次 / {hindsight_failed_corr_tok} Token"
                f"（其中旧版宽泛同 code+field 且无新证据子集 {hindsight_failed_coarse_repeat_req} 次 / {hindsight_failed_coarse_repeat_tok} Token）；"
                "因 coarse reference/refs 无法区分 unknown_ref 与 memory_stance 且事后失败不能事前预知，仅作候选节省。"
            ),
            "risk": "若直接裁切自纠重试而非从上游消除首轮错误，将误伤可恢复的有效判断（见成功自纠反例）。",
            "minimal_verification": "细化错误诊断码并在 C01 修复后对照独立自然窗口统计同类失败是否归零。",
        },
        {
            "item": "成功自纠恢复回合（产出有效判断或继续推进，不可裁切）",
            "category": "相同错误重复自纠",
            "evidence_tier": "productive_recovery_excluded",
            "current_count": successful_recovery_corr_req,
            "current_tokens": successful_recovery_corr_tok,
            "avoidable_count": 0,
            "avoidable_tokens": 0,
            "estimated_gain": "0 Token（保留：事后已恢复并保存判断/推进计划，严禁标为事前可省）",
            "evidence": f"本窗共有 {successful_recovery_corr_req} 次自纠后成功保存判断或推进计划（{successful_recovery_corr_tok} Token），已从事前可省及事后失败候选中剔除。",
            "risk": "将其计入浪费会直接破坏有效判断覆盖率。",
            "minimal_verification": "只能通过上游减少首轮协议错误触发率来降低，不能删除恢复回合。",
        },
        {
            "item": "全部协议自纠（含首次触发与成功恢复回合，条件情景 S1）",
            "category": "相同错误重复自纠",
            "evidence_tier": "conditional_scenario",
            "current_count": corr_req,
            "current_tokens": corr_tok,
            "avoidable_count": corr_req,
            "avoidable_tokens": corr_tok,
            "estimated_gain": f"{round(corr_tok / total_tokens * 100, 2)}%（条件情景 S1，需 C01 上游首轮修复实证）" if total_tokens else "0%",
            "evidence": (
                f"window 内自纠共 {corr_req} 次 / {corr_tok} Token"
                f"（事后失败 {hindsight_failed_corr_tok} Token，成功恢复 {successful_recovery_corr_tok} Token，结果未知 {unknown_outcome_corr_tok} Token，与受阻工作重叠 {overlap_tok} Token）。"
            ),
            "risk": "尚未有修复后对照窗口；严禁放松引用校验或裁切自纠重试换取节省。",
            "minimal_verification": "对比 C01 修复前后同类 scan 工作的首轮自纠触发率与判断成功率。",
        },
        {
            "item": "因 reference 阻断派生的 attention 恢复工作（非自纠部分）",
            "category": "重复故障恢复",
            "evidence_tier": "conditional_scenario",
            "current_count": att_req,
            "current_tokens": att_tok,
            "avoidable_count": att_non_corr_req,
            "avoidable_tokens": att_non_corr_tok,
            "estimated_gain": f"{round(att_non_corr_tok / total_tokens * 100, 2)}%（条件情景 S2 增量，保留原问题全部有效判断）" if total_tokens else "0%",
            "evidence": f"attention 总计 {att_req} 次 / {att_tok} Token；扣除其内部自纠后增量 {att_non_corr_req} 次 / {att_non_corr_tok} Token，保留原问题有效主回合 {dict(sorted(retained_by_problem.items()))}。",
            "risk": "若原阻断未先消除而直接关闭 attention，将丢失异常诊断与恢复保障。",
            "minimal_verification": "核验 C01 修复后原工作不再因 reference 阻断且 attention 派生次数归零。",
        },
        {
            "item": "受阻工作非自纠主回合（原问题 #1 有效业务回合，已从可省上限剔除）",
            "category": "未形成有效成果的调用",
            "evidence_tier": "unproven_estimate",
            "current_count": blocked_non_corr_req,
            "current_tokens": blocked_non_corr_tok,
            "avoidable_count": 0,
            "avoidable_tokens": 0,
            "estimated_gain": "0 Token（保留为原问题 #1 有效判断与风控成本，不再计入理论上限）",
            "evidence": f"受阻工作总计 {blocked_req} 次 / {blocked_tok} Token，扣除自纠重叠 {overlap_tok} Token 后剩余 {blocked_non_corr_tok} Token；若剔除将导致原问题 #1 归零。",
            "risk": "将有效业务回合当作浪费会破坏判断覆盖率。",
            "minimal_verification": "仅在出现独立冻结对照组证明更少回合达成同等判断质量后才可评估。",
        },
        {
            "item": "重复行情读取（同 as_of evidence 回查与 fields 边界偏移重查）",
            "category": "重复行情读取",
            "evidence_tier": "provably_avoidable" if (dup_evidence_products + near_dup_fields + dup_market_sections) > 0 else "no_waste_observed",
            "current_count": len(snaps) + len(evidences) + len(fields_calls),
            "current_tokens": 0,
            "avoidable_count": dup_evidence_products + near_dup_fields + dup_market_sections,
            "avoidable_tokens": 0,
            "estimated_gain": "仅消除工具载荷与额外工具回合（不把字节启发式折算为已证模型 Token）",
            "evidence": (
                f"same_as_of 重复产品段落={dup_evidence_products}, "
                f"near_dup_fields={near_dup_fields}, "
                f"完全未变快照={dup_market_sections}, 数据已更新快照={changed_market_snapshots}（不计重复）。"
            ),
            "risk": "数据实际已更新（如 book/derivatives/news 变化）时绝不可跳过读取。",
            "minimal_verification": "对照同一 as_of 下 BTCUSDT 是否复用 snapshot 冻结字段而非重拉 evidence。",
        },
        {
            "item": "重复知识召回（attention 全量 recall vs scan 索引）",
            "category": "重复知识召回",
            "evidence_tier": "unproven_estimate",
            "current_count": len(recall_calls),
            "current_tokens": 0,
            "avoidable_count": len(eager_recalls),
            "avoidable_tokens": 0,
            "estimated_gain": f"未证字节估算：eager recalled={sum(sz for _, sz in eager_recalls)}B（不计入已证 Token）",
            "evidence": f"indexed={len(indexed_recalls)} 次，eager recalled={len(eager_recalls)} 次（{sum(sz for _, sz in eager_recalls)}B）。",
            "risk": "不可漏掉有效反证或已撤回警告。",
            "minimal_verification": "改为按需 index+read 后用真实 usage JSONL 对比输入 Token 与引用准确率。",
        },
        {
            "item": "可避免的重复上下文（attention 工具定义与重复新闻载荷）",
            "category": "可避免的重复上下文",
            "evidence_tier": "provably_avoidable" if dup_news_reads > 0 else "unproven_estimate",
            "current_count": len(att_works) + dup_news_reads,
            "current_tokens": 0,
            "avoidable_count": dup_news_reads,
            "avoidable_tokens": 0,
            "estimated_gain": f"工具段额外字节={att_tool_overhead_bytes}B（未证估算，不计入已证 Token）",
            "evidence": f"attention tools={sorted({sz for w in att_works for sz in w['tool_bytes_unique']})}B vs 常规基准={base_tools if base_tools is not None else 'N/A'}B；完全相同新闻ID重读={dup_news_reads} 次，新新闻更新={changed_news_reads} 次（不计重复）。",
            "risk": "同一工作内必须保持 tool schema 静态以保住 Prompt Cache 命中率。",
            "minimal_verification": "对比后续 attention 工作的 promptBytes.sections.tools 与 cachedInput 命中率。",
        },
        {
            "item": "重复资金读取",
            "category": "重复资金读取",
            "evidence_tier": "no_waste_observed",
            "current_count": len(snaps),
            "current_tokens": 0,
            "avoidable_count": dup_capital_reads,
            "avoidable_tokens": 0,
            "estimated_gain": "0 Token（本窗资金观测时间全部更新）",
            "evidence": f"相同观测时间资金重读={dup_capital_reads} 次，已更新={changed_capital_reads} 次（不计重复）。",
            "risk": "资金风控新鲜度上限 120s，严禁在无核验下复用旧资金。",
            "minimal_verification": "核对每次 snapshot 的 balance_observed_at 与 elapsed_ms。",
        },
        {
            "item": "无有效新增信息的委派",
            "category": "无有效新增信息的委派",
            "evidence_tier": "no_waste_observed",
            "current_count": native_delegations + delegations,
            "current_tokens": 0,
            "avoidable_count": 0,
            "avoidable_tokens": 0,
            "estimated_gain": "0 Token（本窗 0 次原生委派）",
            "evidence": "固定窗口内无原生子智能体委派记录。",
            "risk": "后续启用委派后需单独核算净收益与回执。",
            "minimal_verification": "等待首个真实投资委派样本后纳入复算。",
        },
    ]
    items.sort(key=lambda x: (-int(x["avoidable_tokens"]), -int(x["avoidable_count"])))

    candidate_savings = {
        "hindsight_failed_corrections": {
            **_ratio(hindsight_failed_corr_tok, hindsight_failed_corr_req),
            "coarse_repeat_subset_requests": hindsight_failed_coarse_repeat_req,
            "coarse_repeat_subset_tokens": hindsight_failed_coarse_repeat_tok,
            "note": "Observed only in hindsight after call failed; legacy coarse reference/refs cannot prove repeat or lossless skipping ex-ante.",
        },
        "s1_avoid_all_protocol_corrections": {
            **_ratio(s1_tok, s1_req),
            "preserves_all_original_problems": preserves_all_original_problems,
            "retained_by_problem": dict(sorted(retained_by_problem.items())),
            "includes_successful_recovery_requests": successful_recovery_corr_req,
            "includes_successful_recovery_tokens": successful_recovery_corr_tok,
            "condition": "Requires C01 upstream turn-1 fix verified on a subsequent independent natural window; never by deleting retry turns or weakening reference checks.",
        },
        "s2_prevent_block_and_attention_cascade": {
            **_ratio(s2_tok, s2_req),
            "preserves_all_original_problems": preserves_all_original_problems,
            "retained_by_problem": dict(sorted(retained_by_problem.items())),
            "includes_successful_recovery_tokens": successful_recovery_corr_tok,
            "condition": "Requires C01 preventing reference block so attention cascade does not trigger while keeping productive judgment turns for every original problem.",
        },
    }

    self_correction_outcome_audit = {
        "successful_recovery": {
            "requests": successful_recovery_corr_req,
            "tokens": successful_recovery_corr_tok,
        },
        "hindsight_failed": {
            "requests": hindsight_failed_corr_req,
            "tokens": hindsight_failed_corr_tok,
            "coarse_repeat_subset_requests": hindsight_failed_coarse_repeat_req,
            "coarse_repeat_subset_tokens": hindsight_failed_coarse_repeat_tok,
        },
        "unknown_outcome": {
            "requests": unknown_outcome_corr_req,
            "tokens": unknown_outcome_corr_tok,
        },
        "details": correction_audit_details,
    }

    evidence_tiers = {
        "actually_saved": {
            "avoidable_requests": 0,
            "avoidable_tokens": 0,
            "remaining_tokens": total_tokens,
            "reduction_pct": 0.0,
            "multiplier": 1.0 if total_tokens > 0 else None,
            "reason": "single_baseline_window_no_post_fix_paired_sample",
        },
        "provably_avoidable": {
            **_ratio(ex_ante_exact_dup_tok, ex_ante_exact_dup_req),
            "exact_duplicate_model_details": exact_dup_details,
            "coarse_reference_refs_insufficient_for_ex_ante_proof": True,
            "excluded_successful_recovery_tokens": successful_recovery_corr_tok,
            "excluded_hindsight_failed_tokens": hindsight_failed_corr_tok,
            "tool_payload_duplicates": {
                "dup_evidence_same_as_of": dup_evidence_products,
                "dup_news_reads": dup_news_reads,
                "near_dup_fields": near_dup_fields,
                "model_tokens": 0,
            },
        },
        "candidate_savings": candidate_savings,
        "conditional_scenarios": {
            "s1_avoid_all_protocol_corrections": candidate_savings["s1_avoid_all_protocol_corrections"],
            "s2_prevent_block_and_attention_cascade": candidate_savings["s2_prevent_block_and_attention_cascade"],
        },
        "unproven_estimates": {
            "retired_invalid_union_ceiling": {
                "valid": False,
                "previous_tokens": union_waste_tok,
                "reason": "Deleting blocked_non_corr_tokens alongside attention_tokens zeroes out original problem #1 productive turns, destroying 1 of 2 valid judgments.",
            },
            "context_byte_heuristics": {
                "valid": False,
                "att_tool_overhead_bytes": att_tool_overhead_bytes,
                "eager_recall_bytes": sum(sz for _, sz in eager_recalls),
                "proven_tokens": 0,
            },
            "long_horizon_multi_window_10x_to_100x": {
                "valid": False,
                "status": "PENDING_OBSERVATION",
                "reason": "Requires multi-window quiet-period triage (Scout) and prompt caching evidence, never fabricated on a single 15-request window.",
            },
        },
    }

    return {
        "window_utc": acc["window_utc"],
        "object_integrity": a07_obj_integrity,
        "baseline_total_requests": total_requests,
        "baseline_total_tokens": total_tokens,
        "overlap_audit": {
            "self_correction_tokens": corr_tok,
            "blocked_work_tokens": blocked_tok,
            "overlap_correction_and_blocked": overlap_tok,
            "attention_tokens_total": att_tok,
            "attention_non_correction_tokens": att_non_corr_tok,
            "correction_or_attention_union_tokens": s2_tok,
            "deduplicated_union_waste_tokens": union_waste_tok,
            "union_le_total": union_waste_tok <= total_tokens,
        },
        "data_change_guards": {
            "snapshots_total": len(snaps),
            "changed_market_snapshots_not_dup": changed_market_snapshots,
            "dup_market_snapshots": dup_market_sections,
            "changed_capital_reads_not_dup": changed_capital_reads,
            "dup_capital_reads": dup_capital_reads,
            "changed_news_reads_not_dup": changed_news_reads,
            "dup_news_reads": dup_news_reads,
            "dup_evidence_same_as_of": dup_evidence_products,
            "near_dup_fields": near_dup_fields,
        },
        "self_correction_outcome_audit": self_correction_outcome_audit,
        "evidence_tiers": evidence_tiers,
        "bounds": {
            "actually_saved": evidence_tiers["actually_saved"],
            "provably_avoidable": evidence_tiers["provably_avoidable"],
            "candidate_savings": candidate_savings,
            "conditional_s1_protocol_corrections": candidate_savings["s1_avoid_all_protocol_corrections"],
            "conditional_s2_with_attention_cascade": candidate_savings["s2_prevent_block_and_attention_cascade"],
            "honesty_note": (
                f"Single {total_requests}-request baseline: actually saved = 0 Token; "
                f"ex-ante provably avoidable (exact duplicate model inputs only) = {ex_ante_exact_dup_tok} Token "
                f"({ex_ante_exact_dup_req} req); "
                f"candidate hindsight-failed corrections = {hindsight_failed_corr_tok} Token ({hindsight_failed_corr_req} req, "
                f"coarse repeat subset {hindsight_failed_coarse_repeat_tok} Token); "
                f"successful recovery excluded from waste = {successful_recovery_corr_tok} Token ({successful_recovery_corr_req} req); "
                f"conditional S1 = {s1_tok} Token ({_ratio(s1_tok)['multiplier']}x); "
                f"conditional S2 (retaining all original problems) = {s2_tok} Token ({_ratio(s2_tok)['multiplier']}x, "
                f"remaining {max(0, total_tokens - s2_tok)} Token). "
                f"Prior {union_waste_tok}-Token ceiling is retired as invalid because it deleted problem #1 productive turns."
            ),
        },
        "optimization_items": items,
    }


def verify_l4_evidence(
    *,
    mandate_db: str | Path,
    objects_dir: str | Path,
    usage_jsonl: Iterable[str | Path],
    from_utc: str,
    until_utc: str,
    baseline_until_utc: str | None = None,
    candidate_json: str | Path | None = None,
    include_a04: bool = False,
    include_a07: bool = False,
) -> dict[str, Any]:
    from_ms = _parse_iso_ms(from_utc)
    until_ms = _parse_iso_ms(until_utc)
    if from_ms is None or until_ms is None or until_ms <= from_ms:
        raise ValueError("Invalid UTC window: require from_utc < until_utc")
    inv_cutoff = _parse_iso_ms(baseline_until_utc) if baseline_until_utc else until_ms

    mandate = load_mandate_readonly(mandate_db)
    manual_rows: list[dict[str, Any]] = []
    drill_evidence = verify_drill_outputs(mandate, objects_dir, from_ms, until_ms)
    usage_map, usage_stats = load_usage_jsonl(usage_jsonl, manual=manual_rows)
    drills = drill_spend(mandate["id"], mandate.get("drills") or [], manual_rows, from_ms, until_ms,
                         (r["id"] for r in mandate["receipts"]))
    costs: dict[str, dict[str, Any]] = {}
    accounting = recompute_window_accounting(mandate, usage_map, from_ms, until_ms, require_usage=True, trial_costs=costs)
    recurrence_window = recompute_error_recurrence(mandate, from_ms, until_ms)
    recurrence_all = recompute_error_recurrence(mandate)
    inventory = recompute_historical_inventory(mandate, inv_cutoff)
    integrity = audit_evidence_integrity_and_pit(mandate, objects_dir, from_ms, until_ms)

    frozen_audit = verify_frozen_methods_from_ledger(mandate, objects_dir, until_ms=until_ms, from_ms=from_ms)
    sources_complete = (
        not drills["unmatched"] and not drills["conflicts"] and not drill_evidence["issues"]
        and not usage_stats["usage_conflicts"] and not usage_stats["malformed"]
        and all(accounting["counts"][k] == 0 for k in ("invalid_usage_links", "unmatched_usage", "orphan_usage_in_window",
                                                       "incomplete_requests", "ambiguous_usage_links", "unknown_usage"))
        and all(integrity[k] == 0 for k in ("digest_mismatched", "digest_missing", "non_json_objects", "pit_violation_count"))
        and not frozen_audit["invalid_samples"] and not frozen_audit["frozen_comparisons"]["invalid"]
    )
    ledger_candidates = _observed_trials(frozen_audit["gate_candidates"], costs, mandate, Path(objects_dir),
                                         from_ms, until_ms, sources_complete)
    scout_spec = None
    scout_exp = False
    ext_ref = None
    if candidate_json:
        payload = json.loads(Path(candidate_json).read_text(encoding="utf-8"))
        ext_pairs = payload.get("pairs") if isinstance(payload, dict) else (payload if isinstance(payload, list) else [])
        if isinstance(payload, dict):
            scout_spec = payload.get("market_scout")
            scout_exp = bool(payload.get("scout_expansion") or scout_spec is not None)
        by_key = {
            _pair_ledger_key(lp.get("freeze_receipt_id"), lp.get("later_receipt_id"), lp.get("freeze_digest")): dict(lp)
            for lp in ledger_candidates
        }
        unbound_ext: list[dict[str, Any]] = []
        for ep in ext_pairs or []:
            if not isinstance(ep, dict):
                continue
            ekey = _pair_ledger_key(ep.get("freeze_receipt_id"), ep.get("later_receipt_id"), ep.get("freeze_digest"))
            if ekey in by_key:
                by_key[ekey] = _apply_external_limits(by_key[ekey], ep)
            else:
                unbound_ext.append(ep)
        candidates = list(by_key.values())
        if unbound_ext:
            ext_ref = evaluate_non_overlapping_windows_and_gain(unbound_ext, ledger_audit=None, objects_dir=objects_dir)
    else:
        candidates = ledger_candidates
    method_gain = evaluate_non_overlapping_windows_and_gain(
        candidates,
        ledger_audit=frozen_audit,
        require_joint=True,
        market_scout=scout_spec,
        scout_expansion=scout_exp,
        objects_dir=objects_dir,
    )

    return {
        "verifier": "verify_l4_evidence/1",
        "independent_from_codex": True,
        "read_only": True,
        "mandate_head": {
            "id_prefix": mandate["_head"]["id"][:8],
            "version": mandate["_head"]["version"],
            "revision": mandate["_head"]["revision"],
            "works": mandate["_head"]["works"],
            "receipts": mandate["_head"]["receipts"],
            "cursors": mandate["_head"]["cursors"],
        },
        "usage_source": usage_stats,
        "drills": drills,
        "drill_evidence": drill_evidence,
        "accounting": accounting,
        "error_recurrence": {"window": recurrence_window, "all_history": recurrence_all},
        "historical_inventory": inventory,
        "integrity_and_pit": integrity,
        "frozen_methods_audit": frozen_audit,
        "method_gain_evaluation": method_gain,
        **({"external_candidate_math_reference": ext_ref} if ext_ref is not None else {}),
        **({"historical_quality_a04": analyze_historical_quality(mandate, objects_dir, inv_cutoff)} if include_a04 else {}),
        **({"optimization_a07": analyze_100x_optimization(mandate, objects_dir, usage_map, from_ms, until_ms)} if include_a07 else {}),
    }


def _main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Independent read-only L4 evidence verifier")
    parser.add_argument("--mandate-db", required=True)
    parser.add_argument("--objects-dir", required=True)
    parser.add_argument("--usage-jsonl", action="append", required=True)
    parser.add_argument("--from-utc", required=True)
    parser.add_argument("--until-utc", required=True)
    parser.add_argument("--baseline-until-utc", default=None)
    parser.add_argument("--candidate-json", default=None)
    parser.add_argument("--include-a04", action="store_true")
    parser.add_argument("--include-a07", action="store_true")
    parser.add_argument("--full", action="store_true")
    parser.add_argument("--format", choices=("json", "summary"), default="json")
    args = parser.parse_args(argv)

    report = verify_l4_evidence(
        mandate_db=args.mandate_db,
        objects_dir=args.objects_dir,
        usage_jsonl=args.usage_jsonl,
        from_utc=args.from_utc,
        until_utc=args.until_utc,
        baseline_until_utc=args.baseline_until_utc,
        candidate_json=args.candidate_json,
        include_a04=(args.include_a04 or args.full),
        include_a07=(args.include_a07 or args.full),
    )
    if args.format == "summary":
        acc = report["accounting"]
        inv = report["historical_inventory"]
        pit = report["integrity_and_pit"]
        print(
            f"Window [{acc['window_utc']['from']}, {acc['window_utc']['until']}): "
            f"requests={acc['total']['requests']} tokens={acc['total']['tokens']} "
            f"corr_tokens={acc['breakdown']['correction_total_tokens']} "
            f"blocked_tokens={acc['breakdown']['blocked_work']['tokens']} "
            f"problems=eff:{acc['counts']['verified_effective_original_problems']}/judged:{acc['counts']['judged_original_problems']}/tot:{acc['counts']['distinct_original_problems']} "
            f"judgments={acc['counts']['judgments']} judged_works={acc['counts']['judged_works']} "
            f"blocked_works={acc['counts']['blocked_works']} "
            f"cache_sub={acc['ratios']['subsequent_cached_input']}/{acc['ratios']['subsequent_reported_input']} "
            f"(hit={acc['ratios']['subsequent_cache_hits']}/rep={acc['ratios']['subsequent_reported_requests']}/tot={acc['ratios']['subsequent_total_requests']}, "
            f"zero_hit={acc['ratios']['subsequent_zero_hit_requests']}, unreported={acc['ratios']['subsequent_missing_cache_requests']}, all_inp={acc['ratios']['subsequent_all_input']}) | "
            f"history views={inv['judgments']} evals={inv['evaluations_total']} "
            f"knowledge={inv['knowledge_total']} studies={inv['studies_total']} | "
            f"digests={pit['digest_valid']}/{pit['referenced_objects']} pit_violations={pit['pit_violation_count']} | "
            f"verdict={report['method_gain_evaluation']['verdict']}"
        )
    else:
        print(json.dumps(report, indent=2, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(_main(sys.argv[1:]))
