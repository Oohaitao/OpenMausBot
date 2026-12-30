"""Reconstruct the first research question from immutable model and tool inputs.

No network or filesystem access. The caller supplies a verified object reader.
"""
import hashlib
import json
import re
from collections import Counter
from typing import NamedTuple


class RecallScope(NamedTuple):
    local: set
    blocked: set
    revisions: set

    def denies_key(self, key, revision):
        return bool(key and (key in self.blocked or revision and (key, revision) in self.revisions))

    def denied(self, ref):
        return ref in self.local or (isinstance(ref, str) and ref.startswith("fact:") and "fact/" + ref[5:] in self.blocked)

    def suppressed(self, row):
        return bool(row.get("recallSuppressed") or any(
            s.get("invalid") or self.denied(s.get("ref")) or self.denies_key(s.get("key"), s.get("revision"))
            for s in row.get("recallSources") or []))


def recall_scope(work, knowledge, views, ignored):
    """Index aliases only within this committed mandate, without exposing memory bodies."""
    scope = RecallScope(set(), {i["slug"] for i in ignored}, set())
    aliases = []
    hidden = {v["work"] for v in views if v.get("withdrawn")}
    while hidden - scope.local:
        scope.local.update(hidden)
        hidden.update(w["id"] for w in work if w.get("parent") in hidden)
    scope.local.update(v["id"] for v in views if v["work"] in hidden)
    for w in work:
        for item in w.get("retiredRecall") or []:
            aliases.append((item["ref"], item.get("key"), item.get("revision"), item.get("invalid")))
        record = w.get("recall") or {}
        scope.blocked.update(c["slug"] for c in record.get("candidates") or [] if c.get("status") == "ignored")
        for item in record.get("items") or []:
            external = item.get("external") or {}
            key = "fact/" + item["remote"] if external.get("kind") == "fact" else external.get("slug")
            aliases.append((item["ref"], key, external.get("revision"), item.get("invalid")))
    for ref, key, revision, state in aliases:
        if state not in ("withdrawn", "ignored"):
            continue
        if not key:
            scope.local.add(ref)
        elif state == "withdrawn" and not key.startswith("fact/") and revision:
            scope.revisions.add((key, revision))
        else:
            scope.blocked.add(key)
    scope.local.update(ref for ref, key, rev, _ in aliases if scope.denies_key(key, rev))
    prior = -1
    while prior != len(scope.local):
        prior = len(scope.local)
        for k in knowledge:
            evidence = k.get("evidence") or {}
            if (k.get("withdrawn") or k.get("reviewRequired") or k.get("state") in ("withdrawn", "withdrawal_pending")
                    or scope.denied(k.get("view")) or scope.denied(evidence.get("work"))
                    or any(scope.denied(ref) for key in ("sources", "parents", "validationSources")
                           for ref in evidence.get(key) or [])):
                scope.local.add(k["id"])
    return scope


def mandate_scope(m):
    return recall_scope(m.get("work", []), m.get("knowledge", []), m.get("views", []), m.get("ignoredMemory") or [])


def unique_index(rows, key="id"):
    counts = Counter(row.get(key) for row in rows)
    return {row[key]: row for row in rows if row.get(key) is not None and counts[row[key]] == 1}


def only(rows):
    iterator = iter(rows)
    first = next(iterator, None)
    return first if next(iterator, None) is None else None


def text_action(answer):
    # Tool calls have priority, even when the model also emitted valid JSON text.
    if answer.get("toolCalls"):
        return None
    body = re.sub(r"^```(?:json)?\s*|\s*```$", "", answer["text"].strip(), flags=re.I)
    action = json.loads(body)
    return action if isinstance(action, dict) else None


def first_job(answer):
    if answer.get("toolCalls"):
        jobs = [dict(json.loads(call["arguments"]), kind=call["name"]) for call in answer["toolCalls"]]
    else:
        action = text_action(answer)
        jobs = action["jobs"] if action.get("kind") == "parallel" else [action]
    jobs = [j for j in jobs if j.get("kind") in ("program", "skill", "study")]
    if not jobs:
        return None
    # A same-name duplicate cannot identify a unique child.
    first = jobs[0]
    if sum(j["kind"] == first["kind"] and j["question"].strip() == first["question"].strip() for j in jobs) != 1:
        return None
    return {k: v.strip() if isinstance(v, str) else v for k, v in first.items()}


def delivered(messages):
    """Apply user packet deltas in order. A new packet clears old permissions."""
    state, shown, results = {}, {}, {}
    for msg in messages:
        if msg["role"] not in ("user", "tool"):
            continue
        body = json.loads(msg["content"])
        if msg["role"] == "tool":
            if body.get("ref"):
                results[body["ref"]] = body
            continue
        if body.get("delta") is not True:
            state, shown, results = {}, {}, {}
        for key in body.get("clear", []):
            state.pop(key, None)
        if body.get("moreAvailable") and isinstance(state.get("available"), list):
            state["available"].extend(body["moreAvailable"])
        state.update(body)
        shown.update(body.get("shown", {}))
        for result in body.get("results", []):
            if result.get("ref"):
                results[result["ref"]] = result
    return dict(state, shown=shown, results=results)


def turn(mandate, w, boundary, read, scope=None):
    rows = [r for r in mandate["receipts"] if r["kind"] == "model" and r.get("trigger") != "intake"
            and r.get("work") == w["id"] and w["at"] <= r["at"] <= boundary]
    if not rows:
        return None
    latest = rows[-1]
    scope = scope or mandate_scope(mandate)
    if (latest.get("status") != "received" or scope.suppressed(latest) or scope.denied(w["id"])
            or any(r["at"] >= latest["at"] for r in rows[:-1])
            or type(latest.get("elapsedMs")) is not int or latest["elapsedMs"] < 0
            or latest["at"] + latest["elapsedMs"] > boundary):
        return None
    packet = delivered(read(latest["input"])["messages"])
    if not packet.keys() - {"shown", "results"}:
        return None
    return latest, packet, read(latest["result"])


def _same_cutoff(base, extra):
    if (not base["id"] or extra.get("origin") != base["id"] or extra["as_of"] != base["as_of"]
            or extra["scope"]["pool"] != base["scope"]["pool"]):
        return False
    accounts = (extra.get("portfolio") or {}).get("accounts")
    return accounts is None or sorted(a["id"] for a in accounts) == sorted(a["id"] for a in base["portfolio"]["accounts"])


def _source_matches(mandate, w, job, model, packet, read):
    inputs = job["inputs"]
    if inputs.get("sourceMode") == "later":
        return False
    digest = job.get("sourceSnapshot") or job["snapshot"]
    obs = read(digest)
    if obs["as_of"] * 1000 > model["at"]:
        return False
    if job.get("sourceSnapshot"):
        # The only legal mutation is the host's exact projection to one product.
        product = inputs["product"]
        selected = [i for i in obs["instruments"] if i["product"]["id"] == product]
        if len(selected) != 1 or len(obs["instruments"]) <= 1 or job["stage"] != "program":
            return False
        projected = read(job["snapshot"])
        expected_scope = dict(obs["scope"], products=[product])
        if (projected.get("origin") != obs.get("id") or projected.get("as_of") != obs.get("as_of")
                or projected.get("scope", {}).get("pool") != obs.get("scope", {}).get("pool")
                or projected.get("scope") != expected_scope
                or projected.get("instruments") != selected):
            return False
    source = inputs.get("source")
    if not source:
        return digest == w["snapshot"]
    base = read(w["snapshot"])
    if source not in packet["access"]["sources"] or not _same_cutoff(base, obs):
        return False
    if source == "wake.window":
        scope, product = w["wakeScope"], w["hit"]["product"]
        return (digest == w.get("wakeEvidence") and scope["pool"] == base["scope"]["pool"]
                and scope["interval"] == obs["scope"]["interval"] and scope["lookback"] == obs["scope"]["lookback"]
                and product in scope["products"] and product in base["scope"]["products"]
                and [i["product"]["id"] for i in obs["instruments"]] == [product])
    src = only(c for c in mandate["work"] if c["id"] == source)
    return bool(src and src.get("stage") == "evidence" and src["state"] == "done" and src.get("parent") == w["id"]
                and src["revision"] == w["revision"] and src["snapshot"] == w["snapshot"]
                and src["artifact"] == digest == model["originals"][source]
                and w["at"] <= src["at"] <= src["finished"] <= model["at"])


def _study(mandate, w, job, submitted, result, read):
    added = {"at", "questionId", "overlapping", "id", "attempts", "parent", "work"}
    saved = read(job["artifact"])
    return (saved["work"] == job["id"] and saved["parent"] == w["id"]
            and saved["questionId"] == (job.get("question") or w["id"])
            and job["at"] <= saved["at"] <= job["finished"]
            and only(s for s in mandate.get("studies", []) if s["id"] == saved["id"]) == saved
            and {k: v for k, v in saved.items() if k not in added} == result
            and submitted == dict(job["inputs"], snapshot=job["snapshot"]))


def _valid_tool_chain(tools, tool, kind, job_finished):
    """Accept one execution plus only its interrupted/reused ledger continuations."""
    for row in tools:
        if row is tool or kind == "skill" and row.get("ref") and row.get("status") == "reused":
            continue
        if row.get("status") == "interrupted":
            if (type(row.get("at")) is not int or row.get("result")
                    or row.get("input") != tool.get("input")
                    or row["at"] > tool.get("at", 0)):
                return False
            continue
        if (row.get("status") != "reused" or row.get("action") != tool.get("action")
                or not tool["at"] <= row.get("at", 0) <= job_finished
                or row.get("input") != tool.get("input") or row.get("result") != tool.get("result")):
            return False
    return True


def _tool_question(mandate, w, job, read):
    rq, inputs = w["researchQuestion"], job["inputs"]
    kind = inputs["kind"]
    if (job["id"] != rq["ref"] or job["revision"] != w["revision"] or job["question"] != w["question"]
            or job["state"] != "done" or not w["at"] <= job["at"] <= job["finished"] <= w["finished"]
            or job["stage"] != ("research" if kind == "study" else kind)
            or job["task"] != rq["text"] or inputs["question"] != rq["text"]):
        return False
    model, packet, answer = turn(mandate, w, job["at"], read)
    args = first_job(answer)
    if (not args or any(inputs.get(k) != value for k, value in args.items())
            or any(args.get(k) != inputs.get(k) for k in ("source", "sourceMode", "product", "fromMethod"))
            or not _source_matches(mandate, w, job, model, packet, read)):
        return False
    tools = [r for r in mandate["receipts"] if r["kind"] == "tool" and r.get("work") == job["id"]]
    action = "study" if kind == "study" else "program"
    tool = only(r for r in tools if r.get("status") == "returned" and r.get("action") == action)
    if (not tool or type(tool.get("elapsedMs")) is not int or tool["elapsedMs"] < 0
            or not job["at"] <= tool["at"] <= tool["at"] + tool["elapsedMs"] <= job["finished"]):
        return False
    if not _valid_tool_chain(tools, tool, kind, job["finished"]):
        return False
    submitted, result = read(tool["input"]), read(tool["result"])
    if submitted["question"] != rq["text"] or submitted["snapshot"] != job["snapshot"]:
        return False
    if kind == "study":
        return _study(mandate, w, job, submitted, result, read)
    code = submitted["code"]
    digest = hashlib.sha256(code.encode()).hexdigest()
    if (not code or digest != result["code_hash"] or tool["result"] != job["artifact"]
            or result["status"] != "COMPLETED" or submitted.get("product") != inputs.get("product")
            or result.get("input") != job["snapshot"] and result.get("input") != read(job["snapshot"]).get("id")
            or result.get("as_of") != read(job["snapshot"]).get("as_of")):
        return False
    if kind == "skill":
        reused = only(r for r in tools if r.get("status") == "reused" and r.get("ref"))
        skill = only(s for s in mandate.get("skills", []) if s["name"] == inputs["name"] and s["version"] == inputs["version"])
        return bool(skill and skill["status"] == "available" and reused and reused["ref"] == skill["work"]
                    and reused["action"] == skill["name"] and reused["result"] == job["artifact"]
                    and tool["at"] <= reused["at"] <= job["finished"] and skill["code"] == code
                    and skill["source"] == digest and skill.get("inputs") == submitted.get("inputs")
                    and skill.get("signature") == submitted.get("expected") == result.get("signature"))
    if kind != "program" or code != inputs["code"]:
        return False
    if not args.get("fromMethod"):
        return args.get("code") == code
    original = only(j for j in mandate["work"] if j["id"] == args["fromMethod"])
    shown = packet["shown"].get(args["fromMethod"])
    available = bool(original and original["state"] == "done" and original["stage"] == "program"
        and original["finished"] <= model["at"]
        and not any(v.get("work") == original.get("parent") and (v.get("withdrawn") or v.get("scenario")
            or any(c.get("effect") != "same" for c in v.get("corrections") or []))
            for v in mandate.get("views", []))
        and not any(k.get("view") == next((v.get("id") for v in mandate.get("views", [])
            if v.get("work") == original.get("parent")), None) and (k.get("withdrawn") or k.get("reviewRequired"))
            for k in mandate.get("knowledge", [])))
    return bool(not args.get("code") and available
                and original["inputs"]["code"] == code
                and shown and shown["codeHash"] == digest and shown["code"] == code
                and read(original["artifact"])["code_hash"] == digest)


def proven_question(mandate, w, read):
    """Follow the first committed assignment, not the latest mutable topic."""
    try:
        rq = w["researchQuestion"]
        if not rq["text"].strip() or not rq["ref"]:
            return False
        children = [c for c in mandate["work"] if c.get("parent") == w["id"]
                    and c.get("stage") in ("program", "skill", "research") and (c.get("inputs") or {}).get("question")]
        additions = [q for q in mandate["questions"] if q.get("event") == "plan:" + w["id"]]
        topics = [t for t in mandate.get("topicHistory", []) if t.get("work") == w["id"]]
        if rq["source"] == "tool":
            job = children[0]
            return (only(j for j in mandate["work"] if j["id"] == job["id"]) is job
                    and all(c["at"] >= job["at"] for c in children)
                    and _tool_question(mandate, w, job, read))
        if rq["source"] == "report":
            saved = read(w["artifact"])
            if (saved["id"] != rq["ref"] or saved["work"] != w["id"] or saved["revision"] != w["revision"]
                    or not w["at"] <= saved["at"] <= w["finished"]):
                return False
            model, _, result = turn(mandate, w, saved["at"], read)
            answer = text_action(result)
            return (answer["kind"] == "report" and answer["researchQuestion"].strip() == rq["text"]
                    and answer["action"] == saved["action"] and answer["claim"].strip() == saved["claim"]
                    and (answer.get("thesis") or "").strip() == (saved.get("thesis") or "")
                    and all(answer.get(k, "") == saved.get(k, "") for k in ("invalidation", "counter")))
        if rq["source"] == "plan":
            question = next((q for q in additions if q["id"] == rq["ref"]), None)
            if not question:
                return False
            if (question["id"] != rq["ref"] or question["text"] != rq["text"]
                    or not w["at"] <= question["at"] <= w["finished"]
                    or any(c["at"] <= question["at"] for c in children)):
                return False
            model, _, result = turn(mandate, w, question["at"], read)
            answer = text_action(result)
            questions = [q.strip() for q in answer.get("questions", []) if isinstance(q, str)]
            return answer["kind"] == "plan" and questions.count(rq["text"].strip()) == 1
        if rq["source"] == "topic":
            topic = only(t for t in topics if t["id"] == rq["ref"])
            if (not topic or topic["question"] != rq["text"] or not w["at"] <= topic["updated"] <= w["finished"]
                    or any(c["at"] <= topic["updated"] for c in children)):
                return False
            model, _, result = turn(mandate, w, topic["updated"], read)
            answer = text_action(result)
            if (answer["kind"] not in ("report", "plan") or answer.get("researchQuestion")
                    or any(t["updated"] <= model["at"] for t in topics)
                    or any(q["at"] <= model["at"] for q in additions)):
                return False
            choices = answer["topics"]
            focus = (next((t for t in choices if w.get("topic") and t.get("id") == w["topic"]), None)
                     or next((t for t in choices if t["status"] == "active"), None) or choices[0])
            return (focus.get("id", topic["id"]) == topic["id"] and focus["asset"] == topic["asset"]
                    and focus["question"].strip() == rq["text"])
    except (AttributeError, IndexError, KeyError, TypeError, ValueError, OSError):
        return False
    return False
