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
import sqlite3
import sys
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


def load_mandate_readonly(db_path: str | Path) -> dict[str, Any]:
    """Load a committed mandate snapshot via SQLite read-only URI mode."""
    resolved = Path(db_path).resolve()
    if not resolved.is_file():
        raise FileNotFoundError(f"Mandate DB not found: {resolved}")
    uri = f"file:{resolved.as_posix()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    try:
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

        receipt_rows = conn.execute(
            """
            SELECT r.pos, r.value
            FROM receipt r
            JOIN (SELECT pos, MAX(version) AS version FROM receipt GROUP BY pos) latest
              USING (pos, version)
            ORDER BY r.pos
            """
        ).fetchall()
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
        return mandate
    finally:
        conn.close()


def load_usage_jsonl(paths: Iterable[str | Path]) -> tuple[dict[str, dict[str, Any]], dict[str, int]]:
    """Index raw usage JSONL entries by investment.receipt without aggregation."""
    by_receipt: dict[str, dict[str, Any]] = {}
    stats = {"files": 0, "lines": 0, "malformed": 0, "linked_investment": 0, "duplicate_receipt_links": 0}
    for raw_path in paths:
        path = Path(raw_path)
        if not path.is_file():
            raise FileNotFoundError(f"Usage JSONL not found: {path}")
        stats["files"] += 1
        with path.open("r", encoding="utf-8") as handle:
            for line in handle:
                text = line.strip()
                if not text:
                    continue
                stats["lines"] += 1
                try:
                    item = json.loads(text)
                except ValueError:
                    stats["malformed"] += 1
                    continue
                if not isinstance(item, dict):
                    stats["malformed"] += 1
                    continue
                inv = item.get("investment")
                if isinstance(inv, dict) and inv.get("receipt"):
                    rid = str(inv["receipt"])
                    stats["linked_investment"] += 1
                    if rid in by_receipt:
                        stats["duplicate_receipt_links"] += 1
                    by_receipt[rid] = item
    return by_receipt, stats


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


def recompute_window_accounting(
    mandate: dict[str, Any],
    usage_by_receipt: dict[str, dict[str, Any]],
    from_ms: int,
    until_ms: int,
) -> dict[str, Any]:
    """Independently recompute UTC [from_ms, until_ms) accounting from raw receipts and usage."""
    work_by_id, _receipt_by_id, _links, root_work = reconstruct_lineage(mandate)
    mid = mandate["id"]
    within = lambda ts: from_ms <= ts < until_ms

    seen_keys: set[str] = set()
    total = _new_amount()
    business = _new_amount()
    correction = _new_amount()
    attention = _new_amount()
    attention_correction = _new_amount()
    correction_or_attention_union = _new_amount()
    blocked_work_amt = _new_amount()
    overlap_correction_and_blocked = _new_amount()
    cli_amt = _new_amount()
    failed_amt = _new_amount()
    auxiliary_amt = _new_amount()
    scout_amt = _new_amount()

    cache_reports = 0
    cached_input_total = 0
    cache_reported_input_total = 0
    subsequent_cache_requests = 0
    subsequent_cache_hits = 0
    subsequent_cached_input = 0
    subsequent_input_total = 0
    seen_work_for_cache: set[str] = set()

    known_cost_usd = 0.0
    known_cost_requests = 0
    unknown_cost_requests = 0
    unknown_usage = 0
    unmatched_usage = 0
    incomplete_requests = 0
    failures = 0
    manual_resumes = 0
    tool_calls = 0

    work_tokens: dict[str, int] = defaultdict(int)
    work_requests: dict[str, int] = defaultdict(int)
    work_problem: dict[str, str] = {}
    work_tool_bytes: dict[str, list[int]] = defaultdict(list)
    work_all_finishes: dict[str, list[int]] = defaultdict(list)
    blocked_owner_works: set[str] = set()
    per_work_in_window: dict[str, dict[str, Any]] = {}

    for r in mandate.get("receipts") or []:
        w = work_by_id.get(r.get("work"))
        if not w:
            continue
        owner = root_work(w, follow_attention=False)
        origin = root_work(owner, follow_attention=True)
        problem_id = str(origin.get("question") or origin["id"])

        if r.get("kind") == "event" and within(int(r.get("at") or 0)):
            if r.get("status") == "blocked" and (not r.get("ref") or r.get("ref") not in work_by_id):
                blocked_owner_works.add(owner["id"])
            if r.get("action") == "本人要求续做":
                manual_resumes += 1
        if r.get("kind") == "tool" and within(int(r.get("at") or 0)):
            tool_calls += 1

        is_scout = r.get("kind") == "event" and r.get("trigger") == "scout"
        if r.get("kind") != "model" and not is_scout:
            continue
        if r.get("status") == "requested":
            if within(int(r.get("at") or 0)):
                incomplete_requests += 1
            continue

        sample = usage_by_receipt.get(r["id"])
        elapsed = int(r.get("elapsedMs") or 0)
        if sample is not None:
            inv = sample.get("investment") or {}
            if (inv.get("work") and inv["work"] != r.get("work")) or (
                inv.get("mandate") and inv["mandate"] != mid
            ):
                unmatched_usage += 1
                continue
            finished_ms = _parse_iso_ms(sample.get("endedAt") or sample.get("at")) or (int(r["at"]) + elapsed)
        else:
            finished_ms = int(r["at"]) + elapsed

        work_all_finishes[owner["id"]].append(finished_ms)
        if not within(finished_ms):
            continue

        key = request_dedupe_key(mid, r)
        if key in seen_keys:
            continue
        seen_keys.add(key)

        if usage_by_receipt and sample is None:
            unmatched_usage += 1

        usage_obj = sample if usage_by_receipt else r.get("usage")
        usage_status = (sample.get("usageStatus") if sample else r.get("usageStatus")) if usage_by_receipt else r.get("usageStatus")
        ok = r.get("status") in ("received", "done")
        if not ok:
            failures += 1

        if (
            not isinstance(usage_obj, dict)
            or usage_status in ("unavailable", "partial")
            or not _is_finite_num(usage_obj.get("input"))
            or not _is_finite_num(usage_obj.get("output"))
        ):
            unknown_usage += 1
            continue

        inp = int(usage_obj["input"])
        out = int(usage_obj["output"])
        tok = inp + out
        if is_scout:
            _add_amount(scout_amt, inp, out, elapsed)
            continue
        if r.get("source") == "cli":
            _add_amount(cli_amt, inp, out, elapsed)
            continue
        if w.get("stage") or r.get("trigger") == "intake":
            _add_amount(auxiliary_amt, inp, out, elapsed)
            continue
        if not ok:
            _add_amount(failed_amt, inp, out, elapsed)
            continue

        _add_amount(total, inp, out, elapsed)
        work_tokens[owner["id"]] += tok
        work_requests[owner["id"]] += 1
        work_problem[owner["id"]] = problem_id

        pw_entry = per_work_in_window.setdefault(
            owner["id"],
            {
                "work_prefix": owner["id"][:10],
                "problem_prefix": problem_id[:10],
                "trigger": owner.get("trigger") or r.get("trigger") or "unknown",
                "state": owner.get("state"),
                "is_attention": owner.get("trigger") == "attention" or str(owner.get("event") or "").startswith("attention:"),
                "requests": 0,
                "tokens": 0,
                "correction_tokens": 0,
                "tool_bytes": [],
            },
        )
        pw_entry["requests"] += 1
        pw_entry["tokens"] += tok

        is_correction = str(r.get("action") or "").startswith("负责人自纠") or (
            bool(r.get("ref")) and r.get("action") != "负责人判断"
        )
        is_attention = owner.get("trigger") == "attention" or str(owner.get("event") or "").startswith("attention:")
        if is_correction:
            pw_entry["correction_tokens"] += tok
            _add_amount(attention_correction if is_attention else correction, inp, out, elapsed)
        else:
            _add_amount(attention if is_attention else business, inp, out, elapsed)
        if is_correction or is_attention:
            _add_amount(correction_or_attention_union, inp, out, elapsed)

        if owner.get("state") == "blocked" or owner["id"] in blocked_owner_works:
            _add_amount(blocked_work_amt, inp, out, elapsed)
            if is_correction:
                _add_amount(overlap_correction_and_blocked, inp, out, elapsed)

        cached = usage_obj.get("cachedInput")
        is_subsequent = owner["id"] in seen_work_for_cache
        seen_work_for_cache.add(owner["id"])
        if _is_finite_num(cached):
            clamped = max(0, min(inp, int(cached)))
            cache_reports += 1
            cached_input_total += clamped
            cache_reported_input_total += inp
            if is_subsequent:
                subsequent_cache_requests += 1
                subsequent_cached_input += clamped
                subsequent_input_total += inp
                if clamped > 0:
                    subsequent_cache_hits += 1

        cost_usd = sample.get("costUsd") if sample else None
        if _is_finite_num(cost_usd):
            known_cost_usd += float(cost_usd)
            known_cost_requests += 1
        else:
            unknown_cost_requests += 1

        pb = sample.get("promptBytes") if sample else None
        tools_bytes = ((pb.get("sections") or {}).get("tools")) if isinstance(pb, dict) else None
        if _is_finite_num(tools_bytes):
            work_tool_bytes[owner["id"]].append(int(tools_bytes))
            pw_entry["tool_bytes"].append(int(tools_bytes))

    # Separate cross-window works (requests both inside and outside [from_ms, until_ms))
    cross_window_works = []
    for wid, stamps in work_all_finishes.items():
        if wid not in per_work_in_window:
            continue
        if any(not within(s) for s in stamps):
            cross_window_works.append(wid[:10])

    # Non-withdrawn judgments inside [from_ms, until_ms)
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
    effective_problems = len({
        work_problem.get(v["work"], str((root_work(work_by_id[v["work"]], follow_attention=True)).get("question") or v["work"]))
        for v in views_in_window
        if v.get("work") in work_by_id
    })
    distinct_problems = len(set(work_problem.values()))
    blocked_work_ids = {
        wid for wid in per_work_in_window
        if per_work_in_window[wid]["state"] == "blocked" or wid in blocked_owner_works
    }
    tool_bytes_constancy = {
        wid[:10]: {
            "unique_sizes": sorted(set(sizes)),
            "constant": len(set(sizes)) <= 1,
            "samples": len(sizes),
        }
        for wid, sizes in work_tool_bytes.items()
    }

    return {
        "window_utc": {"from": _format_utc(from_ms), "until": _format_utc(until_ms), "half_open": True},
        "total": total,
        "breakdown": {
            "business": business,
            "correction": correction,
            "attention": attention,
            "attention_correction": attention_correction,
            "correction_total_tokens": correction["tokens"] + attention_correction["tokens"],
            "correction_total_requests": correction["requests"] + attention_correction["requests"],
            "correction_or_attention_union": correction_or_attention_union,
            "blocked_work": blocked_work_amt,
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
            "effective_original_problems": effective_problems,
            "cross_window_works": sorted(cross_window_works),
            "tool_calls": tool_calls,
            "manual_resumes": manual_resumes,
            "failures": failures,
            "unknown_usage": unknown_usage,
            "unmatched_usage": unmatched_usage,
            "incomplete_requests": incomplete_requests,
        },
        "ratios": {
            "tokens_per_judgment": round(total["tokens"] / judgments) if judgments and unknown_usage == 0 else None,
            "tokens_per_effective_problem": (
                round(total["tokens"] / effective_problems)
                if effective_problems and unknown_usage == 0
                else None
            ),
            "cache_hit_ratio_all_reported": (
                round(cached_input_total / cache_reported_input_total, 6)
                if cache_reported_input_total > 0
                else None
            ),
            "cache_reports": cache_reports,
            "cached_input": cached_input_total,
            "cache_reported_input": cache_reported_input_total,
            "subsequent_cache_requests": subsequent_cache_requests,
            "subsequent_cache_hits": subsequent_cache_hits,
            "subsequent_cached_input": subsequent_cached_input,
            "subsequent_input_total": subsequent_input_total,
            "subsequent_cache_ratio": (
                round(subsequent_cached_input / subsequent_input_total, 6)
                if subsequent_input_total > 0
                else None
            ),
        },
        "cost_dimensions": {
            "elapsed_ms": total["elapsed_ms"],
            "tool_calls": tool_calls,
            "manual_resumes": manual_resumes,
            "known_usd": round(known_cost_usd, 6) if known_cost_requests > 0 else None,
            "known_cost_requests": known_cost_requests,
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
    as_of = obj.get("as_of")
    if not _is_finite_num(as_of):
        return
    as_of_i = int(as_of)
    for inst in obj.get("instruments") or []:
        if not isinstance(inst, dict):
            continue
        data = inst.get("data") or {}
        for bar in data.get("bars") or []:
            if not isinstance(bar, dict):
                continue
            avail = bar.get("available_at")
            close_at = bar.get("close_at")
            if _is_finite_num(avail) and int(avail) > as_of_i:
                violations.append({"object": obj_prefix, "check": "bar_available_after_as_of", "delta_sec": int(avail) - as_of_i})
            if _is_finite_num(avail) and _is_finite_num(close_at) and int(close_at) > int(avail):
                violations.append({"object": obj_prefix, "check": "bar_close_after_available", "delta_sec": int(close_at) - int(avail)})
        fx = inst.get("fx") or {}
        if isinstance(fx, dict) and _is_finite_num(fx.get("observed_at")) and int(fx["observed_at"]) > as_of_i:
            violations.append({"object": obj_prefix, "check": "fx_observed_after_as_of", "delta_sec": int(fx["observed_at"]) - as_of_i})
        sc = inst.get("study_costs") or {}
        if isinstance(sc, dict) and _is_finite_num(sc.get("as_of")) and int(sc["as_of"]) > as_of_i:
            violations.append({"object": obj_prefix, "check": "study_costs_after_as_of", "delta_sec": int(sc["as_of"]) - as_of_i})
        for item in data.get("news") or []:
            if isinstance(item, dict) and _is_finite_num(item.get("available_at")) and int(item["available_at"]) > as_of_i:
                violations.append({"object": obj_prefix, "check": "news_available_after_as_of", "delta_sec": int(item["available_at"]) - as_of_i})
        if isinstance(sc, dict) and sc:
            outcomes.append({"object": obj_prefix, "fee_bps": sc.get("feeBps"), "slippage_bps": sc.get("slippageBps"), "realized": bool(sc.get("realized"))})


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
        if isinstance(obj, dict) and "instruments" in obj and "as_of" in obj:
            _audit_snapshot_pit(obj, digest[:12], pit_violations, cost_samples)

    # Audit outcome holding windows and fee/slippage separation for views in window
    outcome_audit = {"market_only": 0, "incomplete": 0, "realized_fills": 0, "other": 0}
    for v in mandate.get("views") or []:
        if v.get("withdrawn") or not (from_ms <= int(v.get("at") or 0) < until_ms):
            continue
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


def evaluate_non_overlapping_windows_and_gain(
    candidates: list[dict[str, Any]] | None = None,
    *,
    market_scout: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Check independent non-overlapping Task A / Task B pairs and paired loss difference D = L_old - L_new."""
    if not candidates:
        return {
            "verdict": "PENDING_OBSERVATION",
            "reason": "no_independent_frozen_task_b_pairs",
            "pair_count": 0,
            "comparable_pairs": 0,
            "incomparable_pairs": 0,
            "non_overlapping_pairs": 0,
            "d_values": [],
            "mean_d": None,
            "median_d": None,
            "positive_share": None,
            "market_scout_gate": _evaluate_scout_gate(market_scout),
        }

    d_values: list[float] = []
    rejected_reasons: list[str] = []
    incomparable = 0
    non_overlapping = 0
    quality_degraded = 0
    pair_details = []

    for pair in candidates:
        task_a = pair.get("task_a") or {}
        task_b = pair.get("task_b") or {}
        freeze_at = int(pair.get("freeze_at_ms") or 0)
        issues: list[str] = []

        if _cohort_key(task_a) != _cohort_key(task_b):
            issues.append("INCOMPARABLE_COHORT")
            incomparable += 1
        if task_a.get("problem_id") == task_b.get("problem_id"):
            issues.append("SAME_ORIGINAL_PROBLEM")
        if task_b.get("is_attention_child"):
            issues.append("ATTENTION_CHILD_NOT_INDEPENDENT")
        a_start, a_end = int(task_a.get("window_start_ms") or 0), int(task_a.get("window_end_ms") or 0)
        b_start, b_end = int(task_b.get("window_start_ms") or 0), int(task_b.get("window_end_ms") or 0)
        b_started = int(task_b.get("started_at_ms") or b_start)
        if b_start < a_end or b_started < freeze_at or (a_start < b_end and b_start < a_end):
            issues.append("OVERLAPPING_OR_PRE_FREEZE_WINDOW")
        else:
            non_overlapping += 1

        if task_b.get("quality_degraded") or task_b.get("risk_degraded"):
            issues.append("QUALITY_OR_RISK_DEGRADED")
            quality_degraded += 1

        l_old = pair.get("loss_old")
        l_new = pair.get("loss_new")
        d_val = None
        if _is_finite_num(l_old) and _is_finite_num(l_new):
            d_val = float(l_old) - float(l_new)
            if not issues or issues == ["QUALITY_OR_RISK_DEGRADED"]:
                d_values.append(d_val)
        else:
            issues.append("MISSING_LOSS_VALUES")

        rejected_reasons.extend(issues)
        pair_details.append({"id": pair.get("id"), "d": round(d_val, 6) if d_val is not None else None, "issues": issues})

    comparable = len(candidates) - incomparable
    mean_d = (sum(d_values) / len(d_values)) if d_values else None
    sorted_d = sorted(d_values)
    mid = len(sorted_d) // 2
    median_d = (
        ((sorted_d[mid] + sorted_d[mid - 1]) / 2.0) if (len(sorted_d) % 2 == 0) else sorted_d[mid]
    ) if sorted_d else None
    positive_share = (sum(1 for d in d_values if d > 0) / len(d_values)) if d_values else None

    if comparable == 0:
        verdict = "REJECT_INCOMPARABLE"
    elif quality_degraded > 0 or (mean_d is not None and mean_d <= 0):
        verdict = "REJECT_NEGATIVE_GAIN"
    elif not d_values or non_overlapping == 0 or len(d_values) < len(candidates) or any(r in ("SAME_ORIGINAL_PROBLEM", "ATTENTION_CHILD_NOT_INDEPENDENT", "OVERLAPPING_OR_PRE_FREEZE_WINDOW") for r in rejected_reasons):
        verdict = "PENDING_OBSERVATION"
    else:
        verdict = "VALIDATED_POSITIVE_GAIN"

    return {
        "verdict": verdict,
        "pair_count": len(candidates),
        "comparable_pairs": comparable,
        "incomparable_pairs": incomparable,
        "non_overlapping_pairs": non_overlapping,
        "quality_degraded_pairs": quality_degraded,
        "d_values": [round(x, 6) for x in d_values],
        "mean_d": round(mean_d, 6) if mean_d is not None else None,
        "median_d": round(median_d, 6) if median_d is not None else None,
        "positive_share": round(positive_share, 4) if positive_share is not None else None,
        "pairs": pair_details,
        "market_scout_gate": _evaluate_scout_gate(market_scout),
    }


def _evaluate_scout_gate(scout: dict[str, Any] | None) -> dict[str, Any]:
    if not scout:
        return {"status": "PENDING_OBSERVATION", "passes": None}
    s_cost = scout.get("s_cost")
    p_escalate = scout.get("p_escalate")
    c_cost = scout.get("c_cost")
    missed = int(scout.get("missed_critical_events") or 0)
    if not (_is_finite_num(s_cost) and _is_finite_num(p_escalate) and _is_finite_num(c_cost)):
        return {"status": "INSUFFICIENT_DATA", "passes": None}
    effective = float(s_cost) + float(p_escalate) * float(c_cost)
    passes = missed == 0 and effective < float(c_cost)
    return {
        "status": "PASS" if passes else "REJECT",
        "passes": passes,
        "effective_cost": round(effective, 4),
        "direct_cost": round(float(c_cost), 4),
        "missed_critical_events": missed,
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
) -> dict[str, Any]:
    from_ms = _parse_iso_ms(from_utc)
    until_ms = _parse_iso_ms(until_utc)
    if from_ms is None or until_ms is None or until_ms <= from_ms:
        raise ValueError("Invalid UTC window: require from_utc < until_utc")
    inv_cutoff = _parse_iso_ms(baseline_until_utc) if baseline_until_utc else until_ms

    mandate = load_mandate_readonly(mandate_db)
    usage_map, usage_stats = load_usage_jsonl(usage_jsonl)
    accounting = recompute_window_accounting(mandate, usage_map, from_ms, until_ms)
    recurrence_window = recompute_error_recurrence(mandate, from_ms, until_ms)
    recurrence_all = recompute_error_recurrence(mandate)
    inventory = recompute_historical_inventory(mandate, inv_cutoff)
    integrity = audit_evidence_integrity_and_pit(mandate, objects_dir, from_ms, until_ms)

    candidates = None
    scout_spec = None
    if candidate_json:
        payload = json.loads(Path(candidate_json).read_text(encoding="utf-8"))
        if isinstance(payload, dict):
            candidates = payload.get("pairs")
            scout_spec = payload.get("market_scout")
        elif isinstance(payload, list):
            candidates = payload
    method_gain = evaluate_non_overlapping_windows_and_gain(candidates, market_scout=scout_spec)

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
        "accounting": accounting,
        "error_recurrence": {"window": recurrence_window, "all_history": recurrence_all},
        "historical_inventory": inventory,
        "integrity_and_pit": integrity,
        "method_gain_evaluation": method_gain,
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
            f"judgments={acc['counts']['judgments']} blocked_works={acc['counts']['blocked_works']} "
            f"cache_sub={acc['ratios']['subsequent_cached_input']}/{acc['ratios']['subsequent_input_total']} "
            f"({acc['ratios']['subsequent_cache_hits']}/{acc['ratios']['subsequent_cache_requests']}) | "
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
