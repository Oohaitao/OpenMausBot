"""Reconstruct the pre-inference comparison registry from committed receipts only."""
from collections import defaultdict
import hashlib
import json
import math
import struct

LABEL = "Register comparison before inference"
FREEZE = "冻结独立对照口径"
LEAD = "4cdd601e-b9af-426f-8f15-46cef6ed1207"


def _hash(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


LOSS_VERSION = _hash({
    "version": "cost-v1", "loss": "full_request_input_plus_output_per_verified_problem", "direction": "lower",
    "duplicate": "same_read_action_input_and_snapshot_after_success_within_problem",
    "cohort": "first_eligible_pair_in_time_order_without_replacement",
    "validation": "fully_observed_wait_or_hold_with_subsequent_market_settlement",
    "revision": "changed_prior_close_checked_again_by_a_cited_supplement",
    "quality": ["decision", "settled_window", "evidence", "counter", "risk", "next", "delivery"],
    "guards": ["no_new_failure", "no_new_recurrence", "no_worse_time_tools_cost_manual", "fresh_counterexample"],
})
POLICY = ["trial/1", LOSS_VERSION, "first_eligible_without_replacement", "all_attempts_including_failures",
          "same_method_and_version", "distinct_questions_events_roots_and_windows", "minimum_two_pairs",
          "lower_full_tokens_per_verified_problem", "complete_costs_and_noninferior_quality_required"]


def _order(s):
    return s.encode("utf-16-be")


def _wire(value):
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, (float, int)):
        if not math.isfinite(value) or abs(value) > 2**53 - 1:
            raise ValueError("Invalid comparison number")
        return ["n", struct.pack(">d", value or 0).hex()]
    if isinstance(value, list):
        return ["a", *(_wire(x) for x in value)]
    if isinstance(value, dict):
        return ["o", *([k, _wire(value[k])] for k in sorted(value, key=_order))]
    raise TypeError("Invalid comparison field")


def trial_hash(value):
    return _hash(_wire(value))


def _natural(value):
    return type(value) is int and 0 <= value < 2**53


def _text(value):
    return isinstance(value, str) and bool(value.strip())


def _candidate(w):
    return (not any(w.get(k) for k in ("parent", "stage", "once", "revisit", "manualRetry", "observationOnly"))
            and w.get("scenario") is None and not w.get("event", "").startswith("attention:")
            and (w.get("trigger") in ("scan", "signal") or not w.get("trigger")
                 and (w.get("wake") or {}).get("kind") in ("bar", "time", "price", "condition")))


def plan(m, w, obs, model, request):
    """No post-request costs, returns, decisions or method choices enter the cohort."""
    rev = next(row for row in m["revisions"] if row["version"] == w["revision"])
    p = rev["profile"]
    system, message = request["messages"]
    packet = json.loads(message["content"])
    identity = packet["identity"]
    mode, minimum = packet["liveMode"], packet["reserve"]
    grant, capital, scope = obs["accountGrant"], obs["portfolio"], obs["scope"]
    choice = model["model"]
    ids = [a["id"] for a in capital["accounts"]]
    assessment = "BINANCE_UM" if grant.get("account_id") else w.get("assessmentScope", p.get("assessmentScope", "ACCOUNT"))
    if not (p["agent"] == LEAD and m["domain"] == "investment" and _natural(m["owner"]) and m["owner"]
            and _natural(w["revision"]) and _natural(w["at"]) and _natural(rev["at"]) and rev["at"] <= w["at"]
            and _text(w["event"]) and _text(obs["id"]) and _text(w["snapshot"]) and _text(model["input"])
            and _text(choice["instanceId"]) and _text(choice["model"]) and request["actionStep"] is True
            and request.get("reasoningEffort") == choice.get("effort", choice.get("variant"))
            and model["source"] == "api" and request["model"] == choice["model"]
            and model["trigger"] == (w.get("trigger") or w["wake"]["kind"])
            and model["agent"] == p["agent"] and _text(model["identityVersion"])
            and system["role"] == "system" and _text(system["content"]) and message["role"] == "user"
            and identity["botId"] == p["agent"] and identity["version"] == model["identityVersion"]
            and packet["domain"] == m["domain"] and packet["observedAt"] == obs["as_of"]
            and _natural(obs["as_of"]) and obs["as_of"] and _natural(grant["revision"]) and _natural(grant["updated"])
            and _natural(obs["fetched_at"]) and obs["as_of"] <= obs["fetched_at"]
            and type(grant["enabled"]) is bool and type(grant["supported"]) is bool
            and mode["authorized"] is grant["enabled"] and mode["grantRevision"] == grant["revision"]
            and mode["tracking"] == "active" and type(mode["restricted"]) is bool and type(mode["eligible"]) is bool
            and (not mode["eligible"] or grant["enabled"] and grant["supported"] and not mode["restricted"])
            and packet["assessmentScope"] == assessment and _natural(packet["tradeListRevision"])
            and packet["tradeListRevision"] == w["tradeListRevision"] and isinstance(packet["tradeList"], list)
            and all(map(_text, packet["tradeList"])) and packet["tradeList"] == w["tradeList"]
            and type(minimum["reserve"]) in (int, float) and 0 <= minimum["reserve"] <= 1
            and type(minimum["reserve_usd"]) in (int, float) and 0 <= minimum["reserve_usd"] < math.inf
            and capital["limits"] and capital["accounts"]
            and all(_natural(i) and i for i in ids) and len(set(ids)) == len(ids)
            and (grant.get("account_id") is None or _natural(grant["account_id"]) and grant["account_id"] in ids)
            and _text(capital["status"]) and type(capital["coverage_complete"]) is bool
            and _natural(scope["interval"]) and scope["interval"] and scope["products"] and all(map(_text, scope["products"]))
            and obs["instruments"] and all(_natural(i["gaps"]) and all(_text(i["product"][k]) for k in ("id", "market", "kind"))
                                           for i in obs["instruments"])
            and _text(scope["pool"]) and scope["pool"] == p["market"]["pool"] == capital["pool"]
            and trial_hash(scope) == trial_hash(packet["scope"])):
        raise ValueError("Invalid registration source")
    instruments = []
    for i in obs["instruments"]:
        product = i["product"]
        lengths = [[k, len(i["data"][k])] for k in sorted(i["data"], key=_order)]
        instruments.append([product["id"], product["market"], product["kind"], i.get("units"), lengths,
                            sorted(i["missing"], key=_order) if i.get("missing") is not None else None, i.get("gaps")])
    group = trial_hash([
        [m["owner"], m["domain"], p["agent"], w["revision"], model["identityVersion"],
         model["source"], choice, _hash(system["content"])],
        [scope["pool"], sorted(a["id"] for a in capital["accounts"]), grant,
         packet.get("evidenceDomain"), packet.get("assessmentScope"), p.get("executionPolicy"), p.get("style"),
         mode, capital.get("status"), capital.get("coverage_complete"),
         sorted(capital["blockers"], key=_order) if capital.get("blockers") is not None else None,
         capital["limits"], minimum],
        [model["trigger"], w.get("researchMode"), packet["tradeListRevision"], packet["tradeList"], scope, bool(w.get("topic")),
         w.get("hit") is not None, [[e.get("kind"), e.get("severity"), e.get("upcoming")]
                                    for e in w.get("scanEvents") or []], instruments],
    ])
    source = _hash([m["id"], w["id"], w["revision"], w["at"], w["event"], model["input"],
                    w["snapshot"], obs["id"], obs["as_of"]])
    return dict(policy=POLICY, group=group, domain=packet.get("evidenceDomain"), source=source)


def _model(r):
    return r.get("kind") == "model" and r.get("trigger") != "intake"


def research_model(row, read):
    """Verify a pinned request separately from an independently reported model."""
    selection = row.get("model") or {}
    if (not _text(selection.get("model")) or not _text(selection.get("instanceId"))
            or row.get("recallSuppressed") or not row.get("input") or not row.get("result")
            or row.get("status") != "received"):
        return False
    if row.get("actualModel") is not None:
        return row["actualModel"] == selection["model"]
    if row.get("source") != "api" or not row.get("agent") or not row.get("identityVersion") or not row.get("id"):
        return False
    request = read(row["input"])
    message = request["messages"][1]
    identity = json.loads(message["content"])["identity"]
    response = read(row["result"])
    return bool(request["model"] == selection["model"]
                and request.get("reasoningEffort") == selection.get("effort", selection.get("variant"))
                and message["role"] == "user" and identity["botId"] == row["agent"]
                and identity["version"] == row["identityVersion"] and not response.get("error")
                and (response.get("actualModel") is None or response["actualModel"] == selection["model"])
                and (_text(response.get("text")) or isinstance(response.get("toolCalls"), list)
                     and response["toolCalls"]))


def _status(m, w, rows, read, cutoff):
    marks = [r for r in rows if r.get("action") == LABEL]
    if not marks:
        return "unregistered", None, None
    mark, = marks
    calls = [r for r in rows if _model(r)]
    first = calls[0]
    if not (w and _candidate(w) and all(r["work"] == w["id"] for r in rows) and rows.index(first) == rows.index(mark) + 1 and mark["kind"] == "event"
            and all(_natural(r["at"]) for r in (w, mark, first)) and w["at"] <= mark["at"] <= first["at"]
            and mark["status"] == "registered" and mark["result"] and mark["input"] == first["input"]
            and mark["ref"] == w["snapshot"]):
        return "invalid", None, None
    request, obs = read(first["input"]), read(mark["ref"])
    expected = plan(m, w, obs, first, request)
    profile = next(row["profile"] for row in m["revisions"] if row["version"] == w["revision"])
    if (read(mark["result"]) != expected or _hash(expected) != mark["result"] or expected["domain"] != "live"
            or obs["fetched_at"] * 1000 > mark["at"] or obs["accountGrant"]["updated"] > mark["at"]
            or profile.get("until") is not None and first["at"] >= profile["until"]
            or any(r["version"] > w["revision"] and r["at"] <= first["at"] for r in m["revisions"])):
        return "invalid", None, None
    group = expected["group"]
    last = calls[-1]
    pending = _natural(last.get("at")) and last["at"] < cutoff and (
        last.get("status") == "requested" and not last.get("result") and w["state"] == "running"
        or _natural(last.get("elapsedMs")) and last["at"] + last["elapsedMs"] >= cutoff)
    completed = calls[:-1] if pending else calls
    if (any(r.get("status") != "received" or not r.get("result") or not r.get("input")
            or not _natural(r.get("at")) or not _natural(r.get("elapsedMs")) or r["at"] + r["elapsedMs"] >= cutoff
            or not research_model(r, read) or r.get("recallSuppressed")
            or any(r.get(k) != first.get(k) for k in ("model", "source", "identityVersion", "trigger", "agent"))
            for r in completed) or any(r.get("kind") == "input" or r.get("action") == "本人要求续做"
                                   or r.get("status") == "attention" for r in rows)
            or not pending and w["state"] in ("blocked", "unknown", "cancelled")):
        return "failed", group, None
    if pending:
        return "pending", group, None
    views = [v for v in m.get("views") or [] if v.get("work") == w["id"] and v["at"] < cutoff]
    seals = [r for r in rows if r.get("action") == FREEZE]
    if w["state"] != "done" or not w.get("finished") or w["finished"] >= cutoff or not views or not seals:
        return "pending", group, None
    v, seal = views[0], seals[0]
    if (not all(map(_natural, (v["at"], w["finished"], seal["at"]))) or len(views) != 1 or len(seals) != 1
            or not w.get("artifact") or seal.get("input") != w["artifact"]
            or not seal.get("result") or seal.get("kind") != "event" or seal.get("status") != "frozen"
            or seal.get("ref") != v.get("id") or v.get("withdrawn") or v.get("scenario") is not None
            or v.get("revision") != w["revision"] or v.get("snapshot") != mark["ref"]
            or seal["at"] < w["finished"] or w["finished"] < v["at"]
            or any(c.get("effect") != "same" for c in v.get("corrections") or [])
            or any(r["at"] < first["at"] or r["at"] + r["elapsedMs"] > w["finished"] for r in calls)):
        return "failed", group, None
    proof = read(seal["result"])
    freeze = proof["freeze"]
    if (_hash(proof["criteria"]) != LOSS_VERSION or freeze["policy"] != LOSS_VERSION or not _natural(freeze["until"])
            or freeze["task"]["work"] != w["id"] or freeze["view"] != v["id"] or freeze["report"] != w["artifact"]
            or freeze["cutoff"] != obs["as_of"] or seal["at"] >= freeze["until"] * 1000
            or (v.get("reviewWindow") or {}).get("until") != freeze["until"]):
        return "invalid", None, None
    return "compared", group, seal["result"]


def audit(m, read, start=None, cutoff=None):
    cutoff = cutoff if cutoff is not None else math.inf
    index = defaultdict(list)
    for r in m.get("receipts") or []:
        if r.get("at", 0) < cutoff:
            index[r.get("work")].append(r)
    works = {w["id"]: w for w in m.get("work") or [] if w.get("id")}
    counts = dict(candidates=0, unregistered=0, registered=0, configuredOnly=0, invalid=0, failed=0, pending=0, compared=0)
    groups, keys, comparisons = set(), [], []
    for work_id, rows in index.items():
        w = works.get(work_id)
        first = next((r for r in rows if _model(r)), {})
        mark = next((r for r in rows if r.get("action") == LABEL), {})
        if (not mark and not (w and _candidate(w) and first)) or (start is not None and (first or mark)["at"] < start):
            continue
        try:
            status, group, comparison = _status(m, w, rows, read, cutoff)
        except (ValueError, TypeError, KeyError, IndexError, OverflowError, AttributeError, StopIteration, OSError):
            status, group, comparison = "invalid", None, None
        counts["candidates"] += 1
        counts[status] += 1
        if comparison:
            comparisons.append(comparison)
        if group:
            groups.add(group)
            counts["registered"] += 1
            if any(_model(r) and r.get("status") == "received" and _natural(r.get("elapsedMs"))
                   and r["at"] + r["elapsedMs"] < cutoff and r.get("actualModel") is None for r in rows):
                counts["configuredOnly"] += 1
        keys.append(_hash([work_id, first.get("id"), first.get("at"), mark.get("id"), mark.get("result"),
                           status, group, comparison]))
    complete = bool(counts["candidates"] and counts["compared"] == counts["candidates"] == len(set(comparisons))
                    and len(groups) == 1)
    return dict(counts, groups=len(groups), complete=complete, comparisonDigest=_hash(sorted(comparisons)),
                digest=_hash(sorted(keys)))


def bound(ledger_audit):
    """Check the registration, independent originals and pairs refer to exactly the same set."""
    trials = ledger_audit.get("trials") or {}
    comparisons = ledger_audit.get("frozen_comparisons") or {}
    costs = [p for p in ledger_audit.get("gate_candidates") or [] if p.get("source") == "c06_frozen_comparison"]
    keys = [p.get(k) for p in costs for k in ("freeze_digest", "later_freeze_digest")]
    return bool(trials.get("complete") is True and keys and all(_text(k) for k in keys)
                and all(p.get("method_id") == LOSS_VERSION for p in costs)
                and len(keys) == len(set(keys)) == trials.get("compared") == comparisons.get("verified")
                and trials.get("comparisonDigest") == comparisons.get("digest") == _hash(sorted(keys)))
