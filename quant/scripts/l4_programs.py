"""Reconstruct program/1 inputs and results from receipts without executing research code."""
from datetime import datetime, timezone
import hashlib
import json
import math


def _sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _digest(value):
    return _sha(json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")))


def _natural(n):
    return type(n) is int and 0 <= n < 2**53


def result_matches(report):
    """The host normalizes whole floats to integers. Never infer a missing token."""
    result = report.get("result")
    tokens = report.get("result_float_tokens", {})
    if not isinstance(result, dict) or not result or not isinstance(tokens, dict) or (
            "result_float_tokens" in report and not tokens):
        return False
    count = used = 0

    def restore(value):
        nonlocal count, used
        if type(value) is dict:
            return {k: restore(value[k]) for k in sorted(value)}
        if type(value) is list:
            return [restore(item) for item in value]
        if type(value) not in (int, float):
            return value
        key = str(count)
        count += 1
        if key not in tokens:
            if type(value) is int and abs(value) >= 2**53:
                raise ValueError("Unverified integer")
            return value
        token = tokens[key]
        if not isinstance(token, str) or len(token) > 32:
            raise ValueError("Malformed numeric token")
        number = float(token)
        if (not math.isfinite(number) or not number.is_integer() or abs(number) >= 1e21
                or number != float(value) or repr(number) != token):
            raise ValueError("Mismatched numeric token")
        used += 1
        return number

    try:
        return _digest(restore(result)) == report.get("result_hash") and used == len(tokens)
    except (TypeError, ValueError, OverflowError, RecursionError):
        return False


_FIELDS = {
    "bars": "t close_at closedUTC source sources quote_unit available_at o h l c v q minutes session "
            "taker_buy_volume taker_sell_volume taker_buy_ratio flow_available_at",
    "book": "t available_at source best_bid_avg best_ask_avg spread_avg imbalance_avg sample_count",
    "derivatives": "t available_at source open_interest funding_rate mark_price oracle_price",
    "factors": "timestamp available_at source close_at factor_name factor_category value unit period",
    "signals": "t available_at source signal_name trigger_value",
    "news": "t available_at title source_domain source_url",
}


def _pick(obj, keys):
    return {k: obj[k] for k in keys if k in obj}


def _public_rows(instrument, group, cutoff):
    for raw in instrument["data"].get(group, ()):
        end = raw.get("close_at", raw.get("t", raw.get("timestamp")))
        seen = raw.get("available_at")
        if not (_natural(end) and _natural(seen) and end <= seen <= cutoff):
            continue
        row = _pick(raw, _FIELDS[group].split())
        if group == "bars":
            at = row.get("flow_available_at")
            if not _natural(at) or not end <= at <= cutoff:
                for k in ("flow_available_at", "taker_buy_volume", "taker_sell_volume", "taker_buy_ratio"):
                    row.pop(k, None)
            row["closedUTC"] = datetime.fromtimestamp(end, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        yield row


def dataset(snapshot, submitted):
    """Independent projection of the fields visible to a script or a saved skill."""
    scope, cutoff = snapshot["scope"], snapshot["as_of"]
    items = snapshot["instruments"]
    inputs, product = submitted.get("inputs"), submitted.get("product")
    fields = {}
    if inputs is not None:
        if inputs["inputMode"] == "single":
            items = [i for i in items if not product or i["product"]["id"] == product]
            if len(items) != 1:
                raise ValueError("Ambiguous product")
        elif inputs["inputMode"] != "basket" or product or len(items) < 2:
            raise ValueError("Invalid basket")
        for path in inputs["requiredFields"]:
            group, field = path.split(".")
            if field not in _FIELDS[group].split():
                raise ValueError("Unknown field")
            fields.setdefault(group, set()).add(field)
        if not fields or not _natural(inputs["minimumBars"]) or inputs["minimumBars"] and "bars" not in fields:
            raise ValueError("Missing input declaration")
    instruments = []
    for item in items:
        if item["product"]["id"] not in scope["products"]:
            raise ValueError("Product outside scope")
        identity = _pick(item["product"], "id base market venue symbol kind currency settlement multiplier underlying".split())
        data = {k: list(_public_rows(item, k, cutoff)) for k in scope["include"]
                if k in _FIELDS and (not fields or k in fields)}
        units = {"time"} if fields else set("time price volume q funding_rate open_interest".split())
        for group, keys in fields.items():
            if not data[group] or any(r.get(k) is None for r in data[group] for k in keys):
                raise ValueError("Skill input missing")
            if group == "bars":
                if len(data[group]) < inputs["minimumBars"]:
                    raise ValueError("Insufficient bars")
                if keys & set("ohlc"):
                    units.add("price")
                if "v" in keys:
                    units.add("volume")
                if "q" in keys:
                    units.add("q")
            if group in ("book", "derivatives"):
                units.add("price")
                units.update(keys & {"funding_rate", "open_interest"})
            data[group] = [_pick(r, keys | {"t", "close_at", "available_at"}) for r in data[group]]
        units = _pick(item.get("units", {}), units) if not fields else {k: item["units"][k] for k in units}
        if fields and not all(units.values()):
            raise ValueError("Missing units")
        instruments.append(dict(product=identity, units=units, data=data, missing=[k for k, rows in data.items() if not rows]))
    if not _natural(cutoff) or not any(any(i["data"].values()) for i in instruments):
        raise ValueError("No visible data")
    return dict(schema_version="program/1", as_of=cutoff, interval=scope["interval"], feeBps=scope.get("feeBps"),
                slippageBps=scope.get("slippageBps"), instruments=instruments)


def _evidence(mandate, job, row, read):
    sample, output, obs = read(row["result"]), read(row["input"]), read(job["snapshot"])
    tools = [r for r in mandate["receipts"] if r["kind"] == "tool" and r["work"] == job["id"]]
    tool, = (t for t in tools if t["status"] == "returned")
    args = read(tool["input"])
    fields = job["inputs"]
    if not (job["state"] == "done" and job["parent"] == row["work"] and _natural(job["finished"])
            and _natural(row["at"]) and _natural(job["at"])
            and job["finished"] <= row["at"] and row["input"] == job["artifact"] == tool["result"]
            and tool["action"] == "program" and _natural(tool["at"]) and _natural(tool["elapsedMs"])
            and job["at"] <= tool["at"] and tool["at"] + tool["elapsedMs"] <= job["finished"]
            and sample["job"] == job["id"] and sample["work"] == job["parent"] and sample["artifact"] == job["artifact"]
            and sample["observation"] == args["snapshot"] == job["snapshot"] and sample["input"] == output["dataset_hash"]
            and sample["result"] == output["result_hash"] and sample["criterion"] == "recomputable_output_only_v1"
            and output["input"] == obs["id"] and output["as_of"] == obs["as_of"] and output["version"] == "program/1"
            and output["status"] == "COMPLETED" and not output.get("nonfinite_values")
            and output["question"] == args["question"] == job["task"] and args.get("product") == fields.get("product")
            and args["code"] and _sha(args["code"]) == output["code_hash"]):
        raise ValueError("Unbound program")
    for t in tools:
        if t is not tool and not (t["status"] == "reused" and t["result"] == tool["result"] and _natural(t["at"])
                and tool["at"] <= t["at"] <= job["finished"] and (
                    t.get("input") == tool["input"] and t["action"] == "program" or
                    job["stage"] == "skill" and t.get("ref") and t["action"] == fields["name"])):
            raise ValueError("Ambiguous receipts")
    if job["stage"] == "program":
        if (fields["code"] != args["code"] or args.get("expected") is not None
                or (fields.get("saveAs") or {}).get("inputs") != args.get("inputs")):
            raise ValueError("Wrong program inputs")
    else:
        reuse, = (t for t in tools if t["status"] == "reused" and t.get("ref"))
        skill, = (s for s in mandate.get("skills", []) if s["work"] == reuse["ref"]
                  and s["name"] == fields["name"] and s["version"] == fields["version"])
        if (skill["code"] != args["code"] or skill["source"] != output["code_hash"]
                or skill.get("inputs") != args.get("inputs") or skill.get("signature") != args.get("expected")):
            raise ValueError("Wrong skill")
    return obs, args, output


def audit(mandate, rows, read):
    jobs = {}
    for job in mandate["work"]:
        if job.get("stage") in ("program", "skill"):
            jobs.setdefault(job["id"], []).append(job)
    totals = dict(total=0, bound=0, datasets=0, results=0, verified=0)
    digests = []
    for row in rows:
        if row.get("ref") not in jobs:
            continue
        bound = inputs = output = False
        try:
            job, = jobs[row["ref"]]
            snapshot, submitted, report = _evidence(mandate, job, row, read)
            bound = True
            output = result_matches(report)
            data = dataset(snapshot, submitted)
            inputs = (_digest(data) == report["dataset_hash"]
                      and [i["product"]["id"] for i in data["instruments"]] == report["products"])
        except (AttributeError, KeyError, IndexError, TypeError, ValueError, OSError, OverflowError, RecursionError):
            pass
        totals["total"] += 1
        totals["bound"] += bound
        totals["datasets"] += inputs
        totals["results"] += output
        totals["verified"] += bound and inputs and output
        digests.append(_digest([row.get("id"), row.get("input"), row.get("result"), bound, inputs, output]))
    return {**totals, "digest": _digest(sorted(digests))}
