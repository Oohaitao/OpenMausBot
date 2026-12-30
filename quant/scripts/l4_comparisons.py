"""Independent reconstruction of cost-v1 comparisons from the committed report and snapshot."""
import hashlib
import json
import math
from decimal import Decimal

if __package__:
    from . import l4_decisions, l4_provenance, l4_trials
else:
    import l4_decisions, l4_provenance, l4_trials


def _number(value):
    # The original digest uses JSON.stringify. Preserve shortest binary64 round trips,
    # with fixed notation in [1e-6, 1e21) and no exponent padding outside it.
    if type(value) is int and abs(value) < 2**53:
        return str(value)
    n = float(value)
    if not math.isfinite(n):
        raise ValueError("Invalid comparison number")
    if not n:
        return "0"
    token = repr(n)
    if "e" not in token:
        return token.removesuffix(".0")
    mantissa, power = token.split("e")
    exponent = int(power)
    if -6 <= exponent < 21:
        return format(Decimal(token), "f")
    return f"{mantissa}e{exponent:+d}"


def _dump(value):
    if value is None:
        return "null"
    if type(value) is bool:
        return "true" if value else "false"
    if isinstance(value, str):
        return json.encoder.encode_basestring(value)
    if isinstance(value, list):
        return "[" + ",".join(map(_dump, value)) + "]"
    if isinstance(value, dict):
        # Committed snapshots already have JavaScript property order. Never alphabetize them.
        return "{" + ",".join(_dump(k) + ":" + _dump(v) for k, v in value.items()) + "}"
    if type(value) not in (float, int):
        raise TypeError("Bad comparison value")
    return _number(value)


def _hash(value):
    return hashlib.sha256(_dump(value).encode()).hexdigest()


def _array_key(value):
    # Equivalent to Array.sort() without a comparator on the existing string/array fields.
    if value is None:
        return b""
    if isinstance(value, list):
        return b"\x00,".join(map(_array_key, value))
    return (value if isinstance(value, str) else _dump(value)).encode("utf-16-be")


def _group(m, w, v, obs, models, profile):
    scope = w["context"]
    choices = set()
    for row in models:
        choice, actual = row["model"], row.get("actualModel")
        if not choice["instanceId"] or not choice["model"]:
            raise ValueError("Unbound model")
        choices.add(_dump([row.get("source"), choice["instanceId"], choice["model"],
                           actual if actual and actual != choice["model"] else None,
                           choice.get("effort"), choice.get("variant")]))
    if not choices:
        raise ValueError("No model call")
    key = _dump([m["owner"], profile["agent"], profile.get("style"), profile.get("executionPolicy"),
                 w.get("assessmentScope", profile.get("assessmentScope")), scope["pool"],
                 w.get("trigger") or w["wake"]["kind"], bool(w.get("once")), bool(w.get("observationOnly")),
                 w.get("researchMode"), scope["interval"], scope["lookback"], scope.get("feeBps"), scope.get("slippageBps"),
                 *(sorted(scope[k], key=_array_key) for k in ("products", "include", "required")),
                 sorted(choices, key=_array_key)])
    complexity = []
    for i in obs["instruments"]:
        fields = sorted([[k, len(a)] for k, a in i["data"].items()], key=_array_key)
        complexity.append([i["product"]["id"], fields,
                           sorted(i["missing"], key=_array_key) if i.get("missing") is not None else None, i.get("gaps")])
    signals = [[e.get("kind"), e.get("severity"), e.get("upcoming")] for e in w.get("scanEvents") or []]
    grant, capital = obs["accountGrant"], obs["portfolio"]
    group = _hash([key, m["domain"], grant["enabled"], grant["revision"], grant["supported"], capital.get("status"),
                   capital.get("coverage_complete"), sorted(capital["blockers"], key=_array_key)
                   if capital.get("blockers") is not None else None,
                   sorted(complexity, key=_array_key), sorted(signals, key=_array_key), (w.get("wakeScope") or {}).get("interval"),
                   w.get("hit") is not None, bool(w.get("topic")), bool(w.get("feedbackRef"))])
    mode = v["risk"]["modeState"]
    return _hash([group, mode["authorized"], mode["restricted"], mode["eligible"], mode["tracking"]])


_REPORT = ("id", "work", "revision", "at", "snapshot", "action", "risk", "reviewWindow", "uses", "counter",
           "invalidation", "thesis", "claim", "next", "assessments")
_FLAGS = ("policy", "inputs", "groups", "windows", "reports", "verified", "settled")


def _natural(n):
    return type(n) is int and 0 <= n < 2**53


def _checks(m, work, views, revs, verified, row, read, cutoff):
    flags = dict.fromkeys((*_FLAGS, "notDue", "beyondHead"), False)
    try:
        w, v = work[row["work"]], views[row["ref"]]
        if (not w.get("artifact") or not w.get("snapshot") or not row.get("result") or row.get("kind") != "event"
                or row.get("status") != "frozen" or row["at"] >= cutoff):
            return flags
        proof = read(row["result"])
        f = proof["freeze"]
        flags["policy"] = f["policy"] == l4_trials.LOSS_VERSION == _hash(proof["criteria"])
        obs = read(w["snapshot"])
        inputs = [[i["product"]["id"], i["data"]] for i in obs["instruments"]]
        flags["inputs"] = _hash(inputs) == f["input"] and obs["as_of"] == f["cutoff"]
        rev = revs[w["revision"]]
        profile = rev["profile"]
        scope = obs["scope"]
        models = [r for r in m["receipts"] if r.get("work") == w["id"] and r.get("kind") == "model"
                  and r.get("trigger") != "intake" and r["at"] <= row["at"]]
        mode = v["risk"]["modeState"]
        window = v["reviewWindow"]
        bars, width, end = window["bars"], window["interval"], window["until"]
        begin = end - bars * width
        products = window["products"]
        complete = bool(w["snapshot"] == v["snapshot"] and mode["grantRevision"] == obs["accountGrant"]["revision"]
                        and v["counter"].strip() and v["invalidation"].strip() and v["uses"]
                        and window["pool"] == scope["pool"] and width == scope["interval"] and width > 0 and bars > 0
                        and products and all(p in scope["products"] for p in products)
                        and begin * 1000 <= v["at"] < end * 1000 and obs["as_of"] * 1000 <= v["at"])
        flags["groups"] = bool(complete and w["context"] == scope and _group(m, w, v, obs, models, profile) == f["group"]
                               and v["risk"]["accountGrant"] == obs["accountGrant"]
                               and all(r.get("status") == "received" and r.get("actualModel") == r["model"]["model"]
                                       and _natural(r["at"]) and _natural(r.get("elapsedMs"))
                                       and w["at"] <= r["at"] <= r["at"] + r["elapsedMs"] <= v["at"] for r in models))
        flags["windows"] = (complete and f["from"] == begin and f["until"] == end and v["at"] <= row["at"] < end * 1000
                            and f["required"] == sorted(scope["required"], key=_array_key) and len(set(products)) == len(products)
                            and all(map(_natural, (begin, end, f["cutoff"], width, bars))))
        report = read(w["artifact"])
        flags["reports"] = (v["work"] == w["id"] and w["revision"] == v["revision"] and v["id"] == f["view"]
                            and w["artifact"] == row["input"] == f["report"] and v["snapshot"] == w["snapshot"]
                            and v["action"] in ("wait", "hold") and f["counter"] == _hash([v["counter"], v["invalidation"]])
                            and all(_dump(v.get(k)) == _dump(report.get(k)) for k in _REPORT))
        if (not all(flags[k] for k in _FLAGS[:-2]) or (row["id"], row["result"]) not in verified
                or not all(map(_natural, (w["finished"], w["at"], v["at"], row["at"])))
                or not rev["at"] <= w["at"] <= v["at"] <= w["finished"] <= row["at"]
                or any(c["version"] > w["revision"] and c["at"] <= row["at"] for c in m["revisions"])
                or sum(r.get("id") == row["id"] for r in m["receipts"]) != 1
                or sum(r.get("kind") == "event" and r.get("action") == row["action"]
                       and r.get("work") == w["id"] for r in m["receipts"]) != 1):
            return flags
        flags["verified"] = True
        flags["notDue"] = end * 1000 >= cutoff
        flags["beyondHead"] = not flags["notDue"] and m["updated"] < end * 1000
        flags["settled"] = bool(not flags["notDue"] and not flags["beyondHead"] and v.get("outcome")
                                and l4_decisions._settled(v, obs, cutoff, read))
    except (ValueError, TypeError, AttributeError, KeyError, IndexError, StopIteration, OSError, OverflowError):
        pass
    return flags


def audit(m, rows, verified_comparisons, read, cutoff):
    """Count every receipt. A verified freeze is not a verified settlement."""
    verified = {(r["receipt_id"], r["freeze_digest"]) for r in verified_comparisons}
    work = l4_provenance.unique_index(m.get("work") or [])
    views = l4_provenance.unique_index(m.get("views") or [])
    revs = l4_provenance.unique_index(m.get("revisions") or [], "version")
    counts = dict.fromkeys((*_FLAGS, "notDue", "beyondHead"), 0)
    keys = []
    for row in rows:
        checks = _checks(m, work, views, revs, verified, row, read, cutoff if cutoff is not None else math.inf)
        for name in counts:
            counts[name] += int(checks[name])
        keys.append(_hash([row.get(k) for k in ("id", "work", "ref", "input", "result", "at")] + list(checks.values())))
    return dict(total=len(rows), **counts, digest=_hash(sorted(keys)))


def complete(ledger_audit):
    checks = ledger_audit.get("comparisons") or {}
    verified = (ledger_audit.get("frozen_comparisons") or {}).get("verified")
    return bool(_natural(verified) and verified > 0 and verified == checks.get("total")
                and all(checks.get(name) == verified for name in _FLAGS))
