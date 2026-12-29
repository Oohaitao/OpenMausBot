"""One durable authorization and order journal per physical investment pool."""
import json
import os
import sqlite3
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from decimal import Decimal as D
from pathlib import Path
from time import time

from services.evidence_hash import digest

SG = timezone(timedelta(hours=8))


def now_ms():
    return int(time() * 1000)


def business_day():
    return datetime.now(SG).date().isoformat()


def journal_path():
    return Path(os.environ.get("INVESTMENT_STATE_DIR", Path.home() / ".local/state/openmausbot")) / "investment.sqlite"


def historical_result(owner, pool, work):
    """An older caller may look up its original key without creating a database or a reservation."""
    path = journal_path()
    if not path.exists():
        return None
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=10)) as db:
        db.row_factory = sqlite3.Row
        return Journal(db, owner, pool).previous(work)


def receipt(result, plans):
    """Carry the reserved protocol through completion, restart and subsequent reconciliation."""
    if plans and plans[0].get("intent_protocol"):
        return dict(result, intent_protocol=plans[0]["intent_protocol"])
    return result


def database():
    root = journal_path().parent
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(root / "investment.sqlite", timeout=10)
    db.row_factory = sqlite3.Row
    db.executescript("""
      CREATE TABLE IF NOT EXISTS grants (
        owner INTEGER, pool TEXT, revision INTEGER, enabled INTEGER, updated INTEGER,
        limits TEXT, binding TEXT, reason TEXT, PRIMARY KEY(owner,pool)
      );
      CREATE TABLE IF NOT EXISTS intents (
        owner INTEGER, pool TEXT, work TEXT, mandate TEXT, created INTEGER, result TEXT,
        PRIMARY KEY(owner,pool,work)
      );
      CREATE TABLE IF NOT EXISTS intent_bindings (
        owner INTEGER, pool TEXT, work TEXT, binding TEXT NOT NULL,
        PRIMARY KEY(owner,pool,work)
      );
      CREATE TABLE IF NOT EXISTS protection_replacements (
        owner INTEGER NOT NULL, pool TEXT NOT NULL, old_work TEXT NOT NULL, old_client TEXT NOT NULL,
        new_work TEXT NOT NULL, new_client TEXT NOT NULL, terms_hash TEXT NOT NULL,
        PRIMARY KEY(owner,pool,old_client)
      );
      CREATE TABLE IF NOT EXISTS protection_attempts (
        owner INTEGER NOT NULL, pool TEXT NOT NULL, work TEXT NOT NULL, client TEXT NOT NULL,
        leg TEXT NOT NULL, terms_hash TEXT NOT NULL,
        PRIMARY KEY(owner,pool,work,client,leg)
      );
      CREATE TABLE IF NOT EXISTS orders (
        owner INTEGER, pool TEXT, work TEXT, client TEXT PRIMARY KEY, day TEXT,
        amount TEXT, state TEXT, detail TEXT, updated INTEGER
      );
      CREATE INDEX IF NOT EXISTS daily ON orders(owner,pool,day);
      CREATE TABLE IF NOT EXISTS notices (
        id INTEGER PRIMARY KEY, owner INTEGER, pool TEXT, work TEXT, mandate TEXT,
        at INTEGER, body TEXT, delivered INTEGER DEFAULT 0
      );
    """)
    return db


class Journal:
    def __init__(self, db, owner, pool):
        self.db, self.owner, self.pool = db, owner, pool
        self.key = (owner, pool)

    @contextmanager
    def locked(self):
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            yield

    def grant(self):
        row = self.db.execute("SELECT enabled,revision,updated,binding,reason FROM grants WHERE owner=? AND pool=?", self.key).fetchone()
        if not row:
            return dict(enabled=False, revision=0, updated=0, binding=None, reason=None)
        return dict(enabled=bool(row["enabled"]), revision=row["revision"], updated=row["updated"],
                    binding=row["binding"], reason=row["reason"])

    def change(self, enabled, binding, reason=None):
        # Keep historical limits untouched. Only the account risk policy governs new decisions.
        self.db.execute("""INSERT INTO grants(owner,pool,revision,enabled,updated,binding,reason)
                           VALUES (?,?,1,?,?,?,?)
                           ON CONFLICT(owner,pool) DO UPDATE SET revision=grants.revision+1,
                           enabled=excluded.enabled,updated=excluded.updated,binding=excluded.binding,reason=excluded.reason""",
                        (*self.key, enabled, now_ms(), binding, reason))

    def pause(self, reason):
        self.change(False, self.grant()["binding"], reason)

    def usage(self):
        day = business_day()
        rows = self.db.execute("""SELECT amount FROM orders WHERE owner=? AND pool=? AND day=?
                               AND state!='SKIPPED' AND coalesce(json_extract(detail, '$.protection_only'),0)=0""", (*self.key, day)).fetchall()
        return dict(day=day, used=str(sum((D(r["amount"]) for r in rows), D(0))), count=len(rows))

    def public(self):
        grant = self.grant()
        del grant["binding"]
        return dict(pool=self.pool, **grant, **self.usage())

    def previous(self, work):
        row = self.db.execute("SELECT result FROM intents WHERE owner=? AND pool=? AND work=?",
                              (*self.key, work)).fetchone()
        return json.loads(row["result"]) if row else None

    def original_binding(self, work):
        row = self.db.execute("SELECT binding FROM intent_bindings WHERE owner=? AND pool=? AND work=?",
                              (*self.key, work)).fetchone()
        return row["binding"] if row else None

    def fees_pending(self):
        return self.db.execute("""SELECT 1 FROM orders WHERE owner=? AND pool=?
                                AND json_extract(detail,'$.feePending')=1 LIMIT 1""", self.key).fetchone() is not None

    def reserve(self, work, mandate, plans, *, binding=None):
        day = business_day()
        self.db.execute("INSERT INTO intents VALUES (?,?,?,?,?,?)", (*self.key, work, mandate, now_ms(),
                         json.dumps(receipt(dict(status="PENDING", orders=[]), plans))))
        if binding is not None:
            # Keep the original account identity outside all public receipts and notices.
            self.db.execute("INSERT INTO intent_bindings VALUES (?,?,?,?)", (*self.key, work, binding))
        for plan in plans:
            self.db.execute("INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?)", (*self.key, work, plan["client"],
                            day, plan["amount"], "RESERVED", json.dumps(plan), now_ms()))

    def mark(self, plan, state, *, row=None, expected_updated=None):
        require_client = plan.get("client")
        if not require_client:
            raise ValueError("ORDER_CLIENT_REQUIRED")
        found = self.db.execute("SELECT client,work,owner,pool,detail,updated FROM orders WHERE client=?",
                                (require_client,)).fetchall()
        if (len(found) != 1 or found[0]["owner"] != self.owner or found[0]["pool"] != self.pool
                or found[0]["work"] != plan.get("work", found[0]["work"])):
            raise ValueError("ORDER_SCOPE_MISMATCH")
        if row is not None and (row["client"] != found[0]["client"] or row["work"] != found[0]["work"]):
            raise ValueError("ORDER_SNAPSHOT_MISMATCH")
        if expected_updated is not None and found[0]["updated"] != expected_updated:
            raise ValueError("ORDER_STALE_SNAPSHOT")
        stored = json.loads(found[0]["detail"])
        if stored.get("client") != require_client:
            raise ValueError("ORDER_DETAIL_MISMATCH")
        plan["state"] = state
        self.db.execute("UPDATE orders SET state=?, detail=?, updated=? WHERE client=?",
                        (state, json.dumps(plan), now_ms(), plan["client"]))

    def record_protection_attempt(self, plan, leg, terms_hash):
        work = plan.get("work")
        if work is None:
            rows = self.db.execute("SELECT work FROM orders WHERE owner=? AND pool=? AND client=?",
                                   (*self.key, plan.get("client"))).fetchall()
            if len(rows) != 1:
                raise ValueError("ORDER_SCOPE_MISMATCH")
            work = rows[0]["work"]
        self.db.execute("""INSERT OR IGNORE INTO protection_attempts
                           (owner,pool,work,client,leg,terms_hash) VALUES (?,?,?,?,?,?)""",
                        (*self.key, work, plan["client"], leg, terms_hash))

    def protection_attempt(self, plan, leg):
        work = plan.get("work")
        if work is None:
            rows = self.db.execute("SELECT work FROM orders WHERE owner=? AND pool=? AND client=?",
                                   (*self.key, plan.get("client"))).fetchall()
            if len(rows) != 1:
                return None
            work = rows[0]["work"]
        return self.db.execute("""SELECT * FROM protection_attempts
                                  WHERE owner=? AND pool=? AND work=? AND client=? AND leg=?""",
                               (*self.key, work, plan["client"], leg)).fetchone()

    def entries(self, work):
        rows = self.db.execute("SELECT * FROM orders WHERE owner=? AND pool=? AND work=? ORDER BY rowid",
                               (*self.key, work))
        return [dict(json.loads(r["detail"]), state=r["state"]) for r in rows]

    def finish(self, work, status, reason=None):
        row = self.db.execute("SELECT mandate FROM intents WHERE owner=? AND pool=? AND work=?",
                              (*self.key, work)).fetchone()
        if status == "TRIPPED" and self.grant()["enabled"]:
            self.pause(reason)
        for p in self.entries(work):
            if p["state"] == "RESERVED":
                self.mark(p, "SKIPPED")
        orders = self.entries(work)
        result = receipt(dict(status=status, reason=reason, orders=orders, pool=self.pool), orders)
        self.db.execute("UPDATE intents SET result=? WHERE owner=? AND pool=? AND work=?",
                        (json.dumps(result), *self.key, work))
        self.notify(work, row["mandate"], result)
        return result

    def notify(self, work, mandate, result):
        result = receipt(result, result.get("orders", []))
        self.db.execute("INSERT INTO notices(owner,pool,work,mandate,at,body) VALUES (?,?,?,?,?,?)",
                        (*self.key, work, mandate, now_ms(), json.dumps(result)))


def client_id(owner, pool, work, index):
    return "om" + digest([owner, pool, work, index])[:28]
