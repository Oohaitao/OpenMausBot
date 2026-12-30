"""Read-only T09 cohort diagnostics. Only digests and metrics reach the private pipe."""
from collections import Counter, defaultdict
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import struct
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "quant"))
from scripts import l4_comparisons, l4_decisions, l4_programs, l4_provenance, l4_trials
from scripts import verify_l4_evidence as verifier

ROOT = Path("/var/lib/openmausbot/.openmausbot/mandates")
OBJECTS = ROOT / "objects"
digest = l4_comparisons._hash
natural = l4_comparisons._natural


def require(ok):
    if not ok:
        raise ValueError("Unverified cohort evidence")


def signature(item):
    m, c = item["method"], item["cost"]
    return digest([m["method"], m["version"], m["signature"], m["criterion"], c["group"], c["required"]])


def sound(item):
    m, c, w = item["method"], item["cost"], item["who"]
    times = (m["at"], m["start"], m["end"], m["cutoff"], c["at"], c["from"], c["until"],
             c["settledAt"], w["started"])
    return (bool(item["group"]) and all(map(natural, times)) and m["start"] < m["end"] <= m["cutoff"]
            and max(m["cutoff"] * 1000, w["started"]) <= min(m["at"], c["at"])
            and c["from"] < c["until"] and c["at"] < c["until"] * 1000 <= c["settledAt"])


def independent(a, b):
    if a["who"]["started"] > b["who"]["started"]:
        a, b = b, a
    x, y = a["who"], b["who"]
    p, q = a["method"], b["method"]
    u, v = a["cost"], b["cost"]
    return (x["mandate"] == y["mandate"] and x["roots"] and y["roots"]
            and (not x.get("origin") or x["origin"] not in (y.get("origin"), y["work"]))
            and verifier._independent_tasks(x, y, p["at"]) and verifier._independent_tasks(x, y, u["at"])
            and {p["input"], u["input"]}.isdisjoint((q["input"], v["input"]))
            and {p["observation"], u["snapshot"]}.isdisjoint((q["observation"], v["snapshot"]))
            and p["job"] != q["job"] and p["seal"] != q["seal"]
            and all(p["end"] <= start and p["at"] <= start * 1000
                    and u["until"] <= start and u["settledAt"] <= start * 1000
                    for start in (q["start"], v["from"]))
            and u["seal"] != v["seal"] and u["view"] != v["view"] and u["report"] != v["report"]
            and u["settledAt"] < y["started"] and a["binding"] != b["binding"])


def pairs(items):
    """Bind oldest eligible pairs once, with no access to outcomes or measured cost."""
    require(len({t["key"] for t in items}) == len({t["who"]["work"] for t in items}) == len(items))
    waiting, chosen, result = defaultdict(list), defaultdict(list), []
    for b in sorted(items, key=lambda t: (t["who"]["started"], l4_trials._order(t["who"]["work"]))):
        if not sound(b):
            continue
        queue, reserved = waiting[b["group"], signature(b)], chosen[b["group"]]
        for index, a in enumerate(queue):
            if independent(a, b) and all(independent(t, a) and independent(t, b) for t in reserved):
                queue.pop(index)
                reserved.extend((a, b))
                result.append([a["key"], b["key"]])
                break
        else:
            queue.append(b)
    return sorted(result)


def revision_matches(outcome, change, revision, obs, supplement):
    """Match the same revised close, including all its fields and their JSON order."""
    old, later = revision["original"], revision["later"]
    return (change["effect"] == "changed" and outcome["assessedAt"] <= change["at"] * 1000
            and change["at"] <= obs["as_of"] and revision["basis"] == outcome["evidence"]
            and revision["product"] == change["product"] and revision["asOf"] == change["at"]
            and revision["interval"] == obs["scope"]["interval"] == supplement["scope"]["interval"]
            and later["close_at"] == change["close"] == old["close_at"]
            and later["available_at"] <= change["at"] and later["c"] != old["c"]
            and supplement["origin"] == obs["id"] and supplement["as_of"] == obs["as_of"]
            and supplement["scope"]["pool"] == obs["scope"]["pool"]
            and any(i["product"]["id"] == change["product"] and
                    any(l4_comparisons._dump(b) == l4_comparisons._dump(later) for b in i["data"].get("bars") or [])
                    for i in supplement["instruments"]))


def cited_supplement(child, refs, uses, at):
    return bool(child.get("stage") == "evidence" and child.get("artifact") and child["at"] >= at * 1000
                and child["id"] in refs and any(u["ref"] == child["id"] and u["use"] != "cite" for u in uses))


def metrics(cost, sample, status, fresh):
    require(all(natural(cost[k]) for k in ("tokens", "unknown", "span", "tools", "memory", "failures",
                                            "manual", "duplicates", "recurrences")))
    usd = cost["usd"]
    require(usd is None or verifier._is_finite_num(usd) and usd >= 0)
    return dict(tokens=None if cost["unknown"] else cost["tokens"],
                usdHex=None if usd is None else struct.pack(">d", usd).hex(),
                elapsedMs=cost["span"], tools=cost["tools"], memoryCalls=cost["memory"],
                failures=cost["failures"], manual=cost["manual"], duplicates=cost["duplicates"],
                recurrences=cost["recurrences"], freshCounterexample=fresh,
                quality=all(cost[k] is True for k in ("quality", "risk", "complete")),
                accepted=(status == "frozen" and sample["stance"] == "adopt"
                          and sample["qualified"] is True and sample["negative"] is False),
                negative=sample["negative"] is True or status == "negative")


def verified_rows(rows, invalid, count):
    """A short invalid ID must identify exactly one row. Full digests are checked separately."""
    exclusions = {i["receipt"] for i in invalid}
    prefixes = Counter(r["id"][:8] for r in rows)
    require(len(rows) == count + len(invalid) and len(exclusions) == len(invalid)
            and all(prefixes[p] == 1 for p in exclusions))
    return [r for r in rows if r["id"][:8] not in exclusions]


def window(args, now):
    require(len(args) == 2 and all(s.isascii() and s.isdecimal() for s in args))
    start, end = map(int, args)
    require(start < end <= now and natural(end))
    return start, end


def stamp(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
    return info.st_dev, info.st_ino, info.st_size, info.st_ctime_ns


def database():
    db, = ROOT.glob("*.sqlite")
    require(re.fullmatch("[a-f0-9-]{36}\\.sqlite", db.name) and db.resolve() == db and db.is_file())
    require(not os.getenv("OMB_L4_AUDIT_DB") or str(db) == os.getenv("OMB_L4_AUDIT_DB"))
    return db


def usage_files(m, start, end):
    overlap = [r["at"] for r in m["receipts"] if (r["kind"] == "model" or r.get("trigger") == "scout")
               and r["at"] < end and r["at"] + (r.get("elapsedMs") or 0) >= start]
    dt = datetime.fromtimestamp(min([start, *overlap]) // 1000, timezone.utc)
    month = datetime(dt.year, dt.month, 1, tzinfo=timezone.utc)
    while int(month.timestamp()) * 1000 < end:
        yield ROOT.parent / "usage" / f"{month:%Y-%m}.jsonl"
        month = month.replace(year=month.year + int(month.month == 12), month=month.month % 12 + 1)


class Originals:
    """Verify committed references, including old parents and evidence outside this time range."""

    def __init__(self, m):
        refs = set()
        for row in m["receipts"]:
            refs.update(row.get(k) for k in ("input", "result", "object"))
            refs.update((row.get("originals") or {}).values())
        for w in m["work"]:
            refs.update(w.get(k) for k in ("artifact", "snapshot", "sourceSnapshot", "wakeEvidence"))
        for v in m["views"]:
            refs.add(v.get("snapshot"))
            refs.add((v.get("outcome") or {}).get("evidence"))
            refs.update(c.get("evidence") for c in v.get("corrections") or [])
        self.before = {}
        for ref in refs - {None}:
            self.read(ref)

    def read(self, ref):
        require(verifier._is_sha256(ref) and ref == ref.lower())
        path = OBJECTS / ref
        state = stamp(path)
        require(self.before.setdefault(path, state) == state)
        data = path.read_bytes()
        require(hashlib.sha256(data).hexdigest() == ref)
        return json.loads(data.decode("utf-8"))

    def check(self):
        require(all(stamp(path) == state for path, state in self.before.items()))


def membership(rows, ledger, read):
    """Reconstruct both verified sets before consulting membership of any single trial."""
    methods = [r for r in rows if r.get("action") == verifier._FROZEN_METHOD_ACTION]
    seals = [r for r in rows if r.get("action") == l4_trials.FREEZE]
    comparisons = ledger["frozen_comparisons"]
    require(len(methods) == ledger["frozen_receipts_total"] and len(seals) == comparisons["receipts_total"])
    valid = verified_rows(methods, ledger["invalid_samples"], ledger["verified_samples"])
    approved = verified_rows(seals, comparisons["invalid"], comparisons["verified"])
    keys = []
    for row in valid:
        sample = read(row["result"])
        keys.append(verifier._proof_hash([
            row["id"], row["result"], row["status"], row["at"],
            *(sample.get(k) for k in ("method", "version", "signature", "criterion", "input",
                                     "observation", "start", "end", "cutoff", "stance")),
            bool(sample.get("qualified")), bool(sample.get("negative"))]))
    require(verifier._proof_hash(sorted(keys)) == ledger["sample_digest"]
            and verifier._proof_hash(sorted(r["result"] for r in approved)) == comparisons["digest"])
    return ({(r["id"], r["result"]) for r in valid}, {(r["id"], r["result"]) for r in approved})


ISSUES = (ValueError, TypeError, KeyError, IndexError, OverflowError, AttributeError, StopIteration, OSError)


def registrations(m, start, end, trials, read):
    """Follow the pre-inference registry's exact denominator, including detached marks."""
    by_work = defaultdict(list)
    for r in m["receipts"]:
        if r["at"] < end:
            by_work[r.get("work")].append(r)
    work = {w["id"]: w for w in m["work"] if w.get("id")}
    records = []
    for wid, rows in by_work.items():
        w = work.get(wid)
        first = next((r for r in rows if l4_trials._model(r)), {})
        mark = next((r for r in rows if r.get("action") == l4_trials.LABEL), {})
        if not mark and not (w and first and l4_trials._candidate(w)) or (first or mark)["at"] < start:
            continue
        try:
            status, group, comparison = l4_trials._status(m, w, rows, read, end)
        except ISSUES:
            status, group, comparison = "invalid", None, None
        key = digest([wid, first.get("id"), first.get("at"), mark.get("id"), mark.get("result"),
                      status, group, comparison])
        candidate = dict(key=key, status=status, group=group, reason=status, binding=None, metrics=None)
        order = (w or first or mark)["at"], l4_trials._order(wid or "")
        records.append((order, candidate, w, comparison))
    keys = [c["key"] for _, c, _, _ in records]
    require(len(records) == len(set(keys)) == trials["candidates"] and digest(sorted(keys)) == trials["digest"])
    return sorted(records, key=lambda row: row[0])


def audit(start, end):
    db = database()
    original_db = stamp(db)
    m = verifier.load_mandate_readonly(db)
    require(m["domain"] == "investment" and m["owner"] and db.name == m["id"] + ".sqlite"
            and OBJECTS.resolve() == OBJECTS and (ROOT.parent / "usage").resolve() == ROOT.parent / "usage")
    require(len({r["id"] for r in m["receipts"]}) == len(m["receipts"]))
    files = {path: stamp(path) for path in usage_files(m, start, end)}
    originals = Originals(m)
    read = originals.read
    usage, stats = verifier.load_usage_jsonl(files)
    require(not stats["malformed"] and not stats["usage_conflicts"])
    costs = {}
    accounting = verifier.recompute_window_accounting(m, usage, start, end, require_usage=True,
                                                       trial_costs=costs, objects=OBJECTS)
    observe = verifier._task_observer(costs, m, OBJECTS, start, end, True)
    ledger = verifier.verify_frozen_methods_from_ledger(m, OBJECTS, from_ms=start, until_ms=end)
    trials = l4_trials.audit(m, read, start, end)
    require(ledger["trials"] == trials)
    rows = [r for r in m["receipts"] if start <= r["at"] < end]
    verified = membership(rows, ledger, read)
    records = registrations(m, start, end, trials, read)
    links, comparisons = compare_originals(m, rows, verified, observe, read, start, end)
    candidates, bound = build_candidates(records, links)
    result = dict(schema="t09-cohorts/1", version=m["_head"]["version"], committedAt=m["_head"]["updated"],
                  until=end, trials=trials, verifiedDigest=accounting["business_outcomes"]["digest"],
                  tools=verifier.audit_business_tools(m, OBJECTS, start, end),
                  requestDigest=accounting["request_digest"], candidates=candidates, pairs=pairs(bound), comparisons=comparisons)
    result["from"] = start
    result["groups"] = score_groups(candidates, bound, result["pairs"])
    counts, totals = accounting["counts"], accounting["total"]
    costs, ratios = accounting["cost_dimensions"], accounting["ratios"]
    result["accounting"] = dict(requests=totals["requests"], input=totals["input"], output=totals["output"],
        tokens=totals["tokens"], unknownUsage=counts["unknown_usage"], unknownTime=costs["unknown_elapsed_requests"],
        unknownCost=costs["unknown_cost_requests"], measuredMs=totals["provider_elapsed_ms"],
        estimatedRequests=costs["estimated_cost_requests"], problems=counts["distinct_original_problems"],
        judgments=counts["judgments"], judged=counts["judged_original_problems"],
        verified=accounting["business_outcomes"]["verified"], cachedInput=ratios["subsequent_cached_input"],
        denominator=ratios["subsequent_reported_input"])
    accounted = (m["_head"]["updated"] >= end and totals["requests"] > 0
                 and not any(counts[k] for k in ("unknown_usage", "ambiguous_usage_links",
                             "invalid_usage_links", "orphan_usage_in_window", "unmatched_usage",
                             "incomplete_requests", "cross_window_works", "unfinished_works"))
                 and not costs["unknown_elapsed_requests"] and not costs["unknown_cost_requests"]
                 and not result["tools"]["unmeasured"] and not result["tools"]["unverified"])
    result["completeGroups"] = complete_groups(result["groups"], len(candidates), accounted)
    originals.check()
    require(all(stamp(path) == before for path, before in files.items()))
    require(database() == db and stamp(db) == original_db and verifier.load_mandate_readonly(db)["_head"] == m["_head"])
    return result


def reason(status, count, verified, settled, complete):
    if status != "compared":
        return status
    if count == 0:
        return "noMethod"
    if count != 1:
        return "ambiguous"
    if not verified:
        return "unverified"
    if not settled:
        return "unsettled"
    return "bound" if complete else "incomplete"


def study_flags(study, cutoff):
    hold, costs, ranges = study["holdout"], study["cost_evidence"], study["holdout_ranges"]
    valid_cost = bool(0 < costs["as_of"] <= cutoff and costs["fee_source"] and costs["slippage_source"]
                      and all(verifier._is_finite_num(study[k]) and study[k] >= 0
                              for k in ("fee_bps_per_side", "slippage_bps_per_side")))
    outcome = hold.get("after_fee_slippage")
    qualified = (valid_cost and ranges and all(a < b and a >= study["training"]["end"]
                 and a >= study["sample_bounds"][0] and b <= study["sample_bounds"][1] for a, b in ranges)
                 and all(ranges[i-1][1] <= ranges[i][0] for i in range(1, len(ranges)))
                 and natural(hold["n"]) and hold["n"] >= 10 and .95 <= hold["psr"] <= 1
                 and all(x == "FUNDING_SETTLEMENT_NOT_INCLUDED" for x in study["unknowns"]))
    return (bool(qualified and verifier._is_finite_num(outcome) and outcome > 0),
            bool(valid_cost and verifier._is_finite_num(outcome) and outcome < 0))


def delivered(silent, receipt):
    return silent == 1 and receipt == "none" or silent == 0 and receipt == "sent"


def classified(diagnosis):
    code = diagnosis.get("code") if isinstance(diagnosis, dict) else None
    return isinstance(code, str) and bool(code.strip()) and code not in ("unknown", "reference", "unclassified")


def method_fields(m, job, read):
    """Derive every method pairing field without reading the submitted freeze."""
    obs, output = read(job["snapshot"]), read(job["artifact"])
    cutoff, scope = obs["as_of"], obs["scope"]
    require(natural(cutoff) and cutoff * 1000 <= job["at"] and natural(scope["interval"]) and scope["interval"])
    products = (job.get("context") or {}).get("products", scope["products"])
    inputs = [i for i in obs["instruments"] if i["product"]["id"] in products]
    require(products and len(set(products)) == len(inputs) == len(products))
    shape, bars = [], []
    for item in inputs:
        product, data = item["product"], item["data"]
        require(not item.get("error") and data["bars"])
        for series in data.values():
            require(isinstance(series, list))
            for point in series:
                visible = point["available_at"]
                at = point.get("close_at", point.get("t"))
                require(natural(visible) and 0 < visible <= cutoff and (at is None or natural(at) and at <= visible))
        shape.append([*(product.get(k) for k in ("id", "kind", "market", "venue", "currency")),
                      item.get("units"), sorted(data, key=l4_trials._order)])
        bars.extend(data["bars"])
    require(all(natural(b["t"]) and b["t"] + scope["interval"] == b["close_at"] for b in bars))
    fields = dict(signature=digest([scope["interval"], shape]), observation=job["snapshot"],
                  artifact=job["artifact"], cutoff=cutoff, job=job["id"])
    if job["stage"] == "research":
        ranges = output["holdout_ranges"]
        costs = output.get("cost_evidence") or {}
        require(output["work"] == job["id"] and output["parent"] == job["parent"]
                and output["interval"] == scope["interval"] and output["product"]["id"] in products
                and output["at"] >= job["at"] and ranges and output["sample_bounds"][1] <= cutoff)
        method = digest([output["product"]["id"], output["interval"], output["horizon_bars"],
                         output["method"], output["method_version"], output.get("experiment"),
                         output.get("fee_bps_per_side"), output.get("slippage_bps_per_side"),
                         costs.get("slippage_source"), costs.get("fee_source"), output["library"]])
        fields.update(method=method, version=output["method_version"], input=output["input"],
                      start=ranges[0][0], end=ranges[-1][1], result=job["artifact"],
                      criterion="study_net_positive_n10_psr095_v1")
    else:
        require(job["stage"] in ("skill", "program"))
        origin = job["id"]
        if job["stage"] == "skill":
            origin, = (r["ref"] for r in m["receipts"] if r["work"] == job["id"] and r.get("ref")
                       and r.get("result") == job["artifact"] and r["status"] == "reused")
        skills = [s for s in m.get("skills") or [] if s["work"] == origin and s["source"] == output["code_hash"]]
        require(len(skills) <= 1 and (skills or job["stage"] == "program"))
        if skills:
            require(skills[0]["status"] == "available" and skills[0].get("inputs") is not None
                    and digest(skills[0].get("signature")) == digest(output.get("signature")))
        method = digest([output["code_hash"], output["runtime"], output["version"], output.get("signature"),
                         sorted(output["result"], key=l4_trials._order)])
        fields.update(method=method, version=skills[0]["version"] if skills else output["version"],
                      input=output["dataset_hash"], result=output["result_hash"],
                      start=min(b["t"] for b in bars), end=max(b["close_at"] for b in bars),
                      criterion="recomputable_output_only_v1")
    require(natural(fields["start"]) and natural(fields["end"]) and fields["start"] < fields["end"] <= cutoff)
    return fields


def fresh_counterexample(m, view, obs, read):
    for assessment in view.get("assessments") or []:
        if assessment["result"] == "inconclusive" or not assessment["reason"].strip():
            continue
        question = next((q for q in m["questions"] if q["id"] == assessment["ref"]), {})
        ref = question.get("view") or assessment["ref"]
        prior = l4_provenance.only(v for v in m["views"] if v["id"] == ref and v["at"] < view["at"]
                                   and not v.get("withdrawn") and v["revision"] == view["revision"])
        if not prior or not (prior.get("outcome") or {}).get("evidence"):
            continue
        if any(prior["reviewWindow"][k] != obs["scope"][k] for k in ("pool", "interval")):
            continue
        if not l4_decisions._settled(prior, read(prior["snapshot"]), obs["as_of"]*1000+1, read):
            continue
        for change in prior.get("corrections") or []:
            if change["effect"] != "changed" or change["at"] > obs["as_of"]:
                continue
            revision = read(change["evidence"])
            for child in m["work"]:
                if (child.get("parent") == view["work"] and child.get("state") == "done"
                        and child["revision"] == view["revision"] and child["finished"] <= view["at"]
                        and cited_supplement(child, assessment["refs"], view["uses"], change["at"])
                        and revision_matches(prior["outcome"], change, revision, obs, read(child["artifact"]))):
                    return True
    return False


def verify_method(m, w, job, seal, sample, work, read):
    prior = job["inputs"].get("fromMethod")
    require(w["state"] == "done" and not w.get("revisit") and not w.get("scenario") and w["finished"] <= seal["at"]
            and job["parent"] == w["id"] and not l4_provenance._paper_work(m, w["id"])
            and (not prior or l4_provenance._available(m, work, prior))
            and l4_provenance._tool_question(m, w, job, read, first=False)
            and sample["rule"] == verifier._METHOD_RULE and sample["version"]
            and all(verifier._is_sha256(sample[k]) for k in ("method", "input", "signature", "observation")))
    expected = method_fields(m, job, read)
    require(all(type(sample[k]) is type(v) and sample[k] == v for k, v in expected.items()))
    if sample["criterion"] == "recomputable_output_only_v1":
        require(l4_programs.audit(m, [seal], read)["verified"] == 1)
        flags = (True, False)
    else:
        require(sample["criterion"] == "study_net_positive_n10_psr095_v1")
        flags = study_flags(read(job["artifact"]), sample["cutoff"])
    require(sample["qualified"] is flags[0] and sample["negative"] is flags[1])


def compare_originals(m, rows, verified, observe, read, start, end):
    """Check both original seals without inventing a registration or relying on previously selected pairs."""
    methods, comparisons = verified
    work, _, _, root = verifier.reconstruct_lineage(m)
    views = l4_provenance.unique_index(m["views"])
    revs = l4_provenance.unique_index(m["revisions"], "version")
    scope = l4_provenance.mandate_scope(m)
    history, methods_by_work, costs_by_work = defaultdict(list), defaultdict(list), defaultdict(list)
    owners = defaultdict(set)
    unfinished = set()
    unclassified = set()
    for row in m["receipts"]:
        wid = row.get("work")
        if wid not in work:
            continue
        if start <= verifier._receipt_completed_ms(row) < end:
            history[wid].append(row)
            if (row.get("kind") == "event" and row.get("status") in ("blocked", "correcting")
                    and not classified(row.get("diagnosis"))):
                unclassified.add(l4_decisions.problem_key(root(work[wid], follow_attention=True)))
        if verifier._is_measured_receipt(row):
            owner = root(work[wid], follow_attention=False)
            pid = l4_decisions.problem_key(root(owner, follow_attention=True))
            owners[pid].add(owner["id"])
            if (verifier._receipt_started_ms(row) < start or verifier._receipt_completed_ms(row) >= end
                    or row.get("status") in ("unknown", "requested")
                    or work[wid]["state"] in ("ready", "waiting", "running", "unknown")):
                unfinished.add(pid)
    for row in rows:
        if row.get("action") == verifier._FROZEN_METHOD_ACTION:
            methods_by_work[row["work"]].append(row)
        if row.get("action") == l4_trials.FREEZE:
            costs_by_work[row["work"]].append(row)

    def link(wid):
        seals = methods_by_work[wid]
        if len(seals) != 1:
            return reason("compared", len(seals), False, False, False), None
        seal, = seals
        cost, = costs_by_work[wid]
        w, job, view = work[wid], work[seal["ref"]], views[cost["ref"]]
        require(w["at"] >= start and seal["kind"] == "event" and (seal["id"], seal["result"]) in methods)
        checks = l4_comparisons._checks(m, work, views, revs, comparisons, cost, read, end)
        require(checks["verified"])
        sample = read(seal["result"])
        freeze = read(cost["result"])["freeze"]
        require(sample["identity"] == freeze["task"] and sample["work"] == wid and sample["view"] == view["id"]
                and sample["report"] == freeze["report"] and sample["cutoff"] == freeze["cutoff"])
        verify_method(m, w, job, seal, sample, work, read)
        if not checks["settled"]:
            return "unsettled", None
        pid = l4_decisions.problem_key(w)
        observed = observe(dict(work_id=wid, view_id=view["id"], report_digest=w["artifact"],
                                observation_digest=w["snapshot"]))
        messages = [r for r in history[wid] if r.get("ref") == view["id"]]
        silent = sum(r["kind"] == "event" and r["status"] == "silent" for r in messages)
        if (not observed or pid in unfinished or pid in unclassified or owners[pid] != {wid}
                or not delivered(silent, verifier._delivery_status(messages))
                or not l4_decisions._decision(m, w, view, history[wid], end, read, scope)):
            return "incomplete", None
        observed["quality"] = observed["quality"] and not observed["manual"] and l4_trials._candidate(w)
        fresh = fresh_counterexample(m, view, read(view["snapshot"]), read)
        values = metrics(observed, sample, seal["status"], fresh)
        settled = view["outcome"]["assessedAt"]
        method = {k: sample[k] for k in ("method", "version", "signature", "criterion", "job", "input",
                                          "observation", "start", "end", "cutoff")}
        method.update(at=seal["at"], seal=seal["result"])
        comparison = {k: freeze[k] for k in ("input", "group", "from", "until", "required", "report", "view")}
        comparison.update(at=cost["at"], seal=cost["result"], snapshot=w["snapshot"], settledAt=settled)
        return "bound", dict(who=sample["identity"], method=method, cost=comparison, metrics=values,
                             refs=[seal["id"], seal["result"], cost["id"], cost["result"], settled])

    links, proofs = {}, []
    for row in rows:
        if row.get("action") != l4_trials.FREEZE:
            continue
        wid = row["work"]
        if wid not in links:
            try:
                links[wid] = link(wid)
            except ISSUES:
                links[wid] = ("unverified", None)
        status, evidence = links[wid]
        proofs.append([digest([row["id"], row.get("result")]), status,
                       digest(evidence["refs"]) if evidence else None, evidence["metrics"] if evidence else None])
    return links, proofs


def build_candidates(records, links):
    """Return only the agreed compact fields. Task identities never cross the private pipe."""
    candidates, bound = [], []
    for _, raw, work, comparison in records:
        candidate = dict(raw)
        if candidate["status"] == "compared":
            state, result = links.get(work["id"], ("unverified", None))
            candidate["reason"] = state
            if result:
                group = candidate["group"]
                require(verifier._is_sha256(group) and result["cost"]["seal"] == comparison
                        and result["who"]["work"] == work["id"] and result["refs"][1] == result["method"]["seal"]
                        and result["refs"][3:] == [comparison, result["cost"]["settledAt"]])
                candidate.update(binding=digest([group, *result["refs"]]), metrics=result["metrics"])
                bound.append({**candidate, **{k: result[k] for k in ("who", "method", "cost")}})
        candidates.append(candidate)
    return candidates, bound


def pair_verdict(x, y):
    def cost(m):
        if m["usdHex"] is None:
            return None
        amount, = struct.unpack(">d", bytes.fromhex(m["usdHex"]))
        require(verifier._is_finite_num(amount) and amount >= 0)
        return amount

    names = ("tokens", "elapsedMs", "tools", "memoryCalls", "failures", "manual", "duplicates", "recurrences")
    changes = [(x[k], y[k]) for k in names] + [(cost(x), cost(y))]
    if (any(m["negative"] or not m["quality"] for m in (x, y))
            or x["tokens"] is not None and x["tokens"] == y["tokens"]
            or any(a is not None and b is not None and a < b for a, b in changes)):
        return "negative"
    if (not x["accepted"] or not y["accepted"] or not y["freshCounterexample"]
            or any(a is None or b is None for a, b in changes)
            or any(not natural(m[k]) for m in (x, y) for k in names)):
        return "pending"
    return "positive"


def score_groups(candidates, bound, selected):
    counts = Counter(c["group"] for c in candidates if c["group"])
    qualified = Counter(t["group"] for t in bound)
    by_key = {t["key"]: t for t in bound}
    verdicts, gains = defaultdict(Counter), defaultdict(Counter)
    for first, second in selected:
        a, b = by_key[first], by_key[second]
        group = a["group"]
        require(group == b["group"] and signature(a) == signature(b))
        verdict = pair_verdict(a["metrics"], b["metrics"])
        verdicts[group][verdict] += 1
        gains[group][signature(a)] += int(verdict == "positive")
    result = []
    for group in sorted(counts):
        tally = verdicts[group]
        n = sum(tally.values())
        remaining = max(0, 2-max(gains[group].values(), default=0))
        result.append(dict(candidates=counts[group], bound=qualified[group], pairs=n,
                           unpaired=qualified[group] - 2*n, negative=tally["negative"], positive=tally["positive"],
                           pending=tally["pending"], remaining=remaining,
                           improved=not remaining and len(gains[group]) == 1 and counts[group] == 2*tally["positive"]))
    return result


def complete_groups(groups, candidates, accounted):
    if not accounted or sum(g["candidates"] for g in groups) != candidates:
        return 0
    return len(groups) if all(g["improved"] for g in groups) else 0


if __name__ == "__main__":
    proof = sys.argv[1:2] == ["--proof"]
    try:
        bounds = window(sys.argv[2:] if proof else sys.argv[1:], time.time_ns() // 1_000_000)
    except ValueError:
        sys.exit(2)
    try:
        report = audit(*bounds)
        if not proof:
            report = dict(version=report["version"], committedAt=report["committedAt"], tools=report["tools"],
                          candidates=len(report["candidates"]),
                          registered=report["trials"]["registered"], pairs=len(report["pairs"]),
                          groups=report["groups"], completeGroups=report["completeGroups"], accounting=report["accounting"])
        print(json.dumps(report, separators=(",", ":"), allow_nan=False))
    except Exception:
        sys.exit("Unverified T09 cohort evidence. No details emitted.")
