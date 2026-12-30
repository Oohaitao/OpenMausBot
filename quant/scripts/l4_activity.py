"""Read-only business call accounting, independent of the TypeScript report."""

from collections import Counter, defaultdict


def natural(value):
    return type(value) is int and 0 <= value < 2**53


def unique(rows):
    return rows[0] if len(rows) == 1 else None


def _dispatch(m, w, v, row, pool, read):
    """Check the original formal request, account scope and response, never current settings."""
    data = read(row["input"])
    response = read(row["result"])
    proposal = read(data["proposal"]) if data.get("proposal") else v
    snapshot = read(data["snapshot"])
    portfolio = snapshot["portfolio"]
    intent = proposal["intent"]
    grant = snapshot["accountGrant"]
    return (m["domain"] == "investment" and m["owner"] and pool and data["mode"] == "formal"
            and row["ref"] == data["work"] == w["id"] == proposal["work"]
            and data["mandate"] == m["id"] and proposal["revision"] == v["revision"] == w["revision"]
            and proposal["snapshot"] == w["snapshot"]
            and (not data.get("proposal") and data.get("owner") is None or data.get("owner") == m["owner"])
            and data["expires_at"] == intent["expiresAt"] // 1000
            and data["targets"] == intent["targets"]
            and data.get("intent_protocol") == intent.get("protocol") == response.get("intent_protocol")
            and pool == snapshot["scope"]["pool"] == portfolio["pool"] == intent["pool"]
            and all(intent.get(k) == v["intent"].get(k) for k in ("targets", "accounts", "pool", "protocol", "expiresAt"))
            and natural(grant["account_id"]) and grant["account_id"] > 0
            and natural(portfolio["execution_account_id"]) and grant["account_id"] == portfolio["execution_account_id"]
            and grant["account_id"] in intent["accounts"] and grant["revision"] == data["revision"]
            and sorted(a["id"] for a in portfolio["accounts"]) == sorted(intent["accounts"])
            and (not data.get("proposal") or
                 ((proposal.get("preflight") or {}).get("refreshed") or proposal["risk"])["snapshot_id"] == snapshot["id"]
                 and proposal["risk"]["accountGrant"]["account_id"] == grant["account_id"])
            and response.get("pool", pool) == pool and response["status"] == row["status"]
            and response == v["execution"] and isinstance(response["orders"], list)
            and response.get("reason") not in ("DISPATCH_UNKNOWN", "PAUSE_UNCONFIRMED"))


def activity(m, start, end, read):
    works, views, revisions, events = (defaultdict(list) for _ in range(4))
    for w in m["work"]:
        works[w["id"]].append(w)
    for rev in m["revisions"]:
        revisions[rev["version"]].append(rev)
    for v in m["views"]:
        views[v["work"]].append(v)
        for e in v.get("executions") or []:
            events[f'live-{m.get("owner")}-{e["event"]}'].append((v, e))
    ids = Counter(r["id"] for r in m["receipts"])
    rows, attempts = [], []
    dispatches, references = Counter(), Counter()
    received = defaultdict(list)
    for r in m["receipts"]:
        if r["kind"] != "tool":
            continue
        if r["action"] == "实盘派单":
            dispatches[r["work"]] += 1
        at = r.get("startedAtMs", r["at"])
        completed = at + (r["elapsedMs"] if natural(r.get("elapsedMs")) else 0)
        if start <= completed < end:
            rows.append(r)
            if r["action"] == "交易所回执":
                references[r.get("ref")] += 1

    stats = dict(receipts=len(rows), active=0, passive=0, local=0, dispatches=0, confirmed=0,
                 tripped=0, reconciled=0, rejected=0, failures=0, unverified=0, measured=0, measuredMs=0)
    for r in rows:
        wid, action, status = r["work"], r["action"], r["status"]
        w, v = unique(works[wid]), unique(views[wid])
        elapsed = r.get("elapsedMs")
        valid = (w and r.get("id") and ids[r["id"]] == 1 and natural(r["at"]) and w["at"] <= r["at"]
                 and (elapsed is None or natural(elapsed)))
        rev = unique(revisions[w["revision"]]) if w else None
        pool = ((rev or {}).get("profile", {}).get("market") or {}).get("pool")
        if action == "交易所回执":
            stats["passive"] += 1
            ref = r.get("ref")
            link = unique(events[ref])
            if not (valid and link and v is link[0] and pool and m.get("owner")
                    and references[ref] == 1 and v["revision"] == w["revision"] and not r.get("input")):
                stats["unverified"] += 1
                continue
            event = link[1]
            if not (natural(event["event"]) and event["event"] and natural(event["at"]) and event["at"] <= r["at"]
                    and event["result"].get("pool", pool) == pool and event["result"]["status"] == status
                    and read(r.get("result")) == event["result"]):
                stats["unverified"] += 1
                continue
            received[(wid, status, r["result"])].append(r["at"])
            stats["tripped"] += int(status == "TRIPPED")
            stats["reconciled"] += int(status == "RECONCILED")
            continue
        if action != "实盘派单" and status in ("read", "projected", "reused"):
            stats["local"] += 1
            stats["unverified"] += int(not valid)
            continue
        stats["active"] += 1
        if natural(elapsed):
            stats["measured"] += 1
            stats["measuredMs"] += elapsed
        if action == "实盘派单":
            stats["dispatches"] += 1
            try:
                proven = valid and v and dispatches[wid] == 1 and _dispatch(m, w, v, r, pool, read)
            except (KeyError, TypeError, ValueError, AttributeError, OSError):
                proven = False
            if not proven or status not in ("EXECUTED", "REJECTED"):
                stats["unverified"] += 1
            elif status == "EXECUTED":
                attempts.append(r)
            else:
                stats["rejected"] += 1
        elif not valid or status in ("unknown", "requested"):
            stats["unverified"] += 1
        elif status == "rejected":
            stats["rejected"] += 1
        elif status not in ("returned", "received", "done", "restored", "reconciled"):
            stats["failures"] += 1

    for r in attempts:
        matched = unique(received[(r["work"], r["status"], r["result"])])
        if matched is not None and matched >= r["at"]:
            stats["confirmed"] += 1
        else:
            stats["unverified"] += 1
    stats["unmeasured"] = stats["active"] - stats["measured"]
    stats["totalMs"] = None if stats["unmeasured"] or stats["unverified"] else stats["measuredMs"]
    return stats
