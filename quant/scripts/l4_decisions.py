"""Independent verification of settled decisions. No trade or delivery APIs."""

import json
import math
import re
from collections import defaultdict
from datetime import datetime, timezone

if __package__:
    from . import l4_provenance as provenance
else:
    import l4_provenance as provenance


def _integer(value):
    return type(value) is int and 0 < value < 2**53


def _price(value):
    return type(value) in (float, int) and 0 < value and math.isfinite(value)


def _settled(v, obs, before, read):
    window, outcome = v["reviewWindow"], v["outcome"]
    basis = read(outcome["evidence"])
    width, count, products = window["interval"], window["bars"], window["products"]
    if not (outcome["status"] == "MARKET_ONLY" and _integer(width) and _integer(count)
            and _integer(obs["as_of"]) and _integer(basis["observedThrough"])
            and obs["scope"]["interval"] == basis["interval"] == width
            and obs["scope"]["pool"] == window["pool"]
            and basis["decision"] == v["id"] and basis["snapshot"] == v["snapshot"]
            and basis["first"] == (v["at"] // (width * 1000) + 1) * width
            and basis["first"] + (count - 1) * width == basis["until"] == window["until"]
            and basis["observedThrough"] >= window["until"]
            and obs["as_of"] * 1000 <= v["at"] < outcome["assessedAt"] < before
            and outcome["assessedAt"] == basis["observedThrough"] * 1000
            and products and len(set(products)) == len(products) == len(basis["samples"]) == len(outcome["findings"])):
        return False
    for product in products:
        instrument = provenance.only(i for i in obs["instruments"] if i["product"]["id"] == product)
        sample = provenance.only(s for s in basis["samples"] if s["product"] == product)
        finding = provenance.only(f for f in outcome["findings"] if f["product"] == product)
        last = next((b for b in reversed(instrument["data"]["bars"])
                     if _integer(b["close_at"]) and _integer(b["available_at"]) and _price(b["c"])
                     and b["t"] + width == b["close_at"] <= b["available_at"] <= obs["as_of"]), None)
        if (not last or len(sample["closes"]) != count or finding["state"] != "MARKET_ONLY"
                or finding["realizedReturn"] is not None or finding["actualFill"] is not None
                or any(last.get(k) != sample["baseline"].get(k) for k in
                       ("t", "close_at", "c", "available_at", "source", "quote_unit"))):
            return False
        for n, close in enumerate(sample["closes"]):
            if not (_integer(close["available_at"]) and _price(close["c"])
                    and close["t"] + width == basis["first"] + n * width == close["close_at"]
                    <= close["available_at"] <= basis["observedThrough"]
                    and (not last.get("quote_unit") or not close.get("quote_unit") or last["quote_unit"] == close["quote_unit"])):
                return False
        if finding["marketChange"] != sample["closes"][-1]["c"] / last["c"] - 1:
            return False
    return True


def problem_key(origin):
    # Question IDs can survive a mandate revision. Evidence and grants cannot.
    return origin.get("revision"), str(origin.get("question") or origin["id"])


def _prior_reads(m, w, row, packet, read, scope):
    """A directory alone is not evidence. Restore only a previously opened item in this same model session."""
    if not row.get("promptBoundary"):
        return {}
    allowed = set(packet.get("available", [])) & set(packet.get("readPreviously", [])) & set(w.get("expanded", []))
    allowed -= packet.get("shown", {}).keys()
    if not allowed:
        return {}
    found = {}
    identity = packet.get("identity") or {}
    for prior in m["receipts"]:
        if prior is row:
            return found
        if (prior["work"] != w["id"] or prior["kind"] != "model" or prior["status"] != "received"
                or prior.get("trigger") == "intake" or scope.suppressed(prior) or not prior.get("input")
                or prior.get("promptBoundary") != row["promptBoundary"] or prior["at"] > row["at"]):
            continue
        if any(not provenance.only(c for c in m["work"] if c["id"] == ref and c.get("parent") == w["id"]
                                   and c["state"] == "done" and c.get("artifact") == artifact)
               for ref, artifact in (prior.get("originals") or {}).items()):
            continue
        history = provenance.delivered(read(prior["input"])["messages"])
        past = history.get("identity") or {}
        if all(past.get(k) == identity.get(k) for k in ("botId", "version")):
            found.update({k: history["shown"][k] for k in allowed if k in history["shown"]})
    return {}


def _child_result(m, c, row, item, read):
    if "originals" in row or item.get("citeAs"):
        return c["artifact"] == row["originals"][c["id"]]
    # Older full-ID results predate the originals map. Never use this fallback
    # for short aliases or an incomplete modern map.
    tool = provenance.only(r for r in m["receipts"] if r["work"] == c["id"] and r["kind"] == "tool")
    return (tool and tool["status"] == "returned" and tool["action"] == c["stage"]
            and tool["result"] == c["artifact"] and type(tool["elapsedMs"]) is int and tool["elapsedMs"] >= 0
            and c["at"] <= tool["at"] <= tool["at"] + tool["elapsedMs"] <= c["finished"]
            and read(tool["input"])["snapshot"] == c["snapshot"])


def _action_time(raw):
    if not isinstance(raw, str) or not re.search(r"(Z|[+-]\d\d:\d\d)$", raw):
        raise ValueError("missing time offset")
    value = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    elapsed = value - datetime(1970, 1, 1, tzinfo=timezone.utc)
    return (elapsed.days * 86400 + elapsed.seconds) * 1000 + elapsed.microseconds // 1000


def _monitor_expansion(m, w, v, row, packet, action, before):
    """Match a legal, original monitor reference and a unique recorded transition."""
    key = action["next"]["ref"]
    policy = packet["monitorPolicy"]
    old = provenance.only(j for j in m["work"] if j["id"] == key)

    def registered(j):
        return j.get("original") and provenance.only(
            r for r in m["receipts"] if r["work"] == j["id"] and r["kind"] == "event"
            and r["status"] == "waiting" and r.get("ref") == j["original"] and r["at"] == j["at"])

    if (not key or not old or not registered(old) or old["revision"] != w["revision"]
            or old["wake"]["kind"] not in ("condition", "price", "bar") or not old.get("wakeScope")
            or old["wakeScope"] != w["context"] or old["at"] > row["at"]
            or old.get("finished", math.inf) <= v["at"] or old["wake"].get("deadline", math.inf) <= v["at"]
            or policy["nextRefs"].count(key) != 1 or not provenance.only(
                x for x in packet["monitors"] if x.get("id") == key)):
        return False
    changes = [c for c in action.get("monitors", []) if key in (c.get("id"), c.get("key"))]
    events = [r for r in m["receipts"] if r["kind"] == "event" and v["at"] <= r["at"] < before]
    reuse = [r for r in events if r["work"] == w["id"] and r["status"] == "reused" and r.get("ref") == key]
    reason = action["next"]["reason"]
    if not changes:
        return (len(reuse) == 1 and reuse[0]["at"] < old.get("finished", math.inf)
                and old.get("linkedViews", []).count(v["id"]) == 1 and dict(old["wake"], reason=reason) == v["next"])
    change = changes[0]
    if (len(changes) != 1 or change.get("id") != key or change.get("cancel") or not change.get("condition")
            or reuse or policy["editIds"].count(key) != 1 or dict(change["condition"], reason=reason) != v["next"]):
        return False
    replacement = provenance.only(j for j in m["work"] if j.get("original") == v["id"]
                                  and j["revision"] == w["revision"] and j.get("wakeAfter") == v["at"]
                                  and v["at"] <= j["at"] < before and j.get("wakeScope") == w["context"]
                                  and j.get("wake") == change["condition"])
    cancelled = provenance.only(r for r in events if r["work"] == key and r["status"] == "cancelled")
    return bool(old["state"] == "cancelled" and cancelled and cancelled["at"] == old["finished"]
                and replacement and registered(replacement) and cancelled["at"] <= replacement["at"])


def _recorded_answer(m, w, v, read, scope, before):
    row, packet, reply = provenance.turn(m, w, v["at"], read, scope)
    action = provenance.text_action(reply)
    if not action or action["kind"] != "report":
        return False
    # The runtime normalizes this shorthand before validating the next action.
    if "reviewBars" in action["next"] and "reviewBars" not in action:
        action["reviewBars"] = action["next"].pop("reviewBars")
    for key in ("at", "deadline"):
        if action["next"].get(key) is not None:
            action["next"][key] = _action_time(action["next"][key])
        else:
            action["next"].pop(key, None)
    shown = dict(packet["shown"])
    shown.update(_prior_reads(m, w, row, packet, read, scope))
    for k, value in packet["results"].items():
        shown.setdefault(k, value)
    for q in packet.get("pending", []):
        shown.setdefault(q["id"], q)
    for name in ("prior", "cited"):
        if packet.get(name):
            shown[packet[name]["id"]] = packet[name]
    if packet.get("triggered"):
        shown["marketHit" if "trigger" in shown else "trigger"] = packet["triggered"]
    children = provenance.unique_index([c for c in m["work"] if c.get("parent") == w["id"]])
    denied = {i["ref"] for i in (w.get("recall") or {}).get("items", []) if i.get("invalid")}
    denied.update(scope.local)
    denied.update(q["id"] for q in m["questions"] if q.get("view") in denied)

    def resolve(key):
        if key not in shown:
            if re.fullmatch(r"R[1-9][0-9]*", key):
                key = provenance.only(k for k, value in shown.items()
                                      if isinstance(value, dict) and value.get("citeAs") == key)
                if key not in children:
                    raise ValueError("ambiguous short reference")
            elif key.startswith("shown."):
                key = key[6:]
            elif "outcome:" + key in shown:
                alias = "outcome:" + key
                prior = provenance.only(x for x in m["views"] if x["id"] == key)
                if (not prior or prior.get("scenario") or prior.get("withdrawn") or shown[alias].get("view") != key
                        or shown[alias].get("claim") != prior.get("claim")
                        or not any(q["id"] == alias and q.get("view") == key for q in m["questions"])):
                    raise ValueError("unproven outcome")
                key = alias
            elif key in ("prior", "cited"):
                key = packet[key]["id"]
        if (not key or key not in shown or key in denied or scope.denied(key)
                or key.startswith("outcome:") and scope.denied(key[8:])):
            raise ValueError("reference unavailable")
        item = shown[key]
        if isinstance(item, dict) and any(item.get(k) in denied for k in ("original", "assessment", "view", "id", "work")
                                          if isinstance(item.get(k), str)):
            raise ValueError("withdrawn reference")
        if key in children or key in (row.get("originals") or {}) or isinstance(item, dict) and item.get("citeAs"):
            c = children[key]
            if not (item["ref"] == key and item["kind"] == c["stage"] and item["status"] == c["state"] == "done"
                    and c["revision"] == w["revision"] and w["at"] <= c["at"] <= c["finished"] <= row["at"]
                    and (c.get("inputs") or {}).get("sourceMode") != "later" and _child_result(m, c, row, item, read)
                    and read(c["artifact"])):
                raise ValueError("unproven child")
            if c["snapshot"] != w["snapshot"] and not provenance._same_cutoff(read(w["snapshot"]), read(c["snapshot"])):
                raise ValueError("unbound snapshot")
            if c["stage"] == "evidence" and not provenance._same_cutoff(read(w["snapshot"]), read(c["artifact"])):
                raise ValueError("unbound supplement")
        return key

    for use in action["uses"]:
        use["ref"] = resolve(use["ref"])
    for item in action.get("assessments") or []:
        item["ref"] = resolve(item["ref"])
        item["refs"] = [resolve(k) for k in item["refs"]]
    if action["next"]["kind"] == "monitor":
        if not _monitor_expansion(m, w, v, row, packet, action, before):
            return False
    elif action["next"] != v["next"]:
        return False
    return all(action.get(k) == v.get(k) for k in ("action", "claim", "counter", "invalidation", "uses", "assessments"))


def _decision(m, w, v, receipts, before, read, scope):
    if (v.get("action") not in ("wait", "hold") or w["state"] != "done" or w.get("revisit")
            or v.get("withdrawn") or v.get("scenario") or not w["at"] <= v["at"] <= w["finished"] < before
            or v["revision"] != w["revision"] or not v["uses"] or any(not u["reason"].strip() for u in v["uses"])
            or any(not v[k].strip() for k in ("claim", "invalidation", "counter"))
            or not v["next"]["reason"].strip() or v["next"]["kind"] == "none"):
        return False
    if v["action"] == "hold":
        cited = {u["ref"] for u in v["uses"]}
        if not any(q.get("answer") == v["id"] and q.get("state") == "answered" and not q.get("mergedInto")
                   and q["at"] <= v["at"] and q.get("reason", "").strip() and q.get("refs")
                   and set(q["refs"]) <= cited for q in m["questions"]):
            return False
    saved = read(w["artifact"])
    obs = read(w["snapshot"])
    if (not obs or w["snapshot"] != v["snapshot"]
            or any(saved.get(k) != v.get(k) for k in ("id", "work", "revision", "at", "snapshot", "reviewWindow",
                                                        "risk", "action", "claim", "counter", "invalidation", "uses",
                                                        "next", "assessments"))
            or not provenance.only(r for r in receipts if r["kind"] == "event" and r["status"] == "recorded"
                                   and r.get("ref") == v["id"] and r.get("result") == w["artifact"])):
        return False
    row = next((r for r in reversed(receipts) if r["kind"] == "tool" and r["action"] == "risk"
                and r["status"] == "returned" and r["at"] <= w["finished"]), None)
    risk = v["risk"]
    mode = risk["modeState"]
    rev = provenance.only(r for r in m["revisions"] if r["version"] == w["revision"])
    if (not row or not rev or read(row["input"])["snapshot"] != v["snapshot"]
            or read(row["result"]) != {k: value for k, value in risk.items() if k != "modeState"}
            or risk["snapshot_id"] != obs["id"] or risk["status"] != "NO_INTENT" or risk["orders_sent"] != 0
            or risk.get("conflicts") or any(v.get(k) for k in ("intent", "execution", "executions"))
            or risk["accountGrant"] != obs["accountGrant"] or mode["grantRevision"] != obs["accountGrant"]["revision"]
            or mode["authorized"] is not obs["accountGrant"]["enabled"]
            or rev["profile"].get("executionPolicy") == "observe" and not mode["restricted"]):
        return False
    return _recorded_answer(m, w, v, read, scope, before) and _settled(v, obs, before, read)


def outcomes(m, views, eligible, root, start, end, read, digest):
    """An eligible problem must pass every original judgment, including its investigations."""
    work = provenance.unique_index(m["work"])
    scope = provenance.mandate_scope(m)
    grouped, history = defaultdict(list), defaultdict(list)
    for r in m["receipts"]:
        at = r.get("startedAtMs", r["at"]) + (r.get("elapsedMs") or 0)
        if start <= at < end:
            history[r["work"]].append(r)
    for v in views:
        w = work.get(v.get("work"))
        if not w:
            continue
        origin = root(w, follow_attention=True)
        key = problem_key(origin)
        if key in eligible:
            grouped[key].append((w, v))
    verified = []
    for (revision, pid), items in grouped.items():
        try:
            if all(_decision(m, w, v, history[w["id"]], end, read, scope) for w, v in items):
                key = json.dumps([m["id"], revision, pid], ensure_ascii=False, separators=(",", ":"))
                verified.append(digest(key))
        except (ValueError, TypeError, KeyError, AttributeError, IndexError, OSError, ArithmeticError):
            continue
    return {"verified": len(verified), "digest": digest(sorted(verified))}
