"""One durable authorization and order journal per physical investment pool."""
import json
import os
import sqlite3
from contextlib import contextmanager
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


def database():
    root = Path(os.environ.get("INVESTMENT_STATE_DIR", Path.home() / ".local/state/openmausbot"))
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
        row = self.db.execute("SELECT * FROM grants WHERE owner=? AND pool=?", self.key).fetchone()
        if not row:
            return dict(enabled=False, revision=0, updated=0, binding=None, limits={}, reason=None)
        return dict(enabled=bool(row["enabled"]), revision=row["revision"], updated=row["updated"],
                    binding=row["binding"], limits=json.loads(row["limits"]), reason=row["reason"])

    def change(self, enabled, limits, binding, reason=None):
        previous = self.grant()
        self.db.execute("INSERT OR REPLACE INTO grants VALUES (?,?,?,?,?,?,?,?)",
                        (*self.key, previous["revision"]+1, enabled, now_ms(), json.dumps(limits), binding, reason))

    def pause(self, reason):
        g = self.grant()
        self.change(False, g["limits"], g["binding"], reason)

    def usage(self):
        day = business_day()
        rows = self.db.execute("""SELECT amount FROM orders WHERE owner=? AND pool=? AND day=?
                               AND state!='SKIPPED' AND coalesce(json_extract(detail, '$.protection_only'),0)=0""", (*self.key, day)).fetchall()
        return dict(day=day, used=str(sum((D(r["amount"]) for r in rows), D(0))), count=len(rows))

    def public(self):
        grant = self.grant()
        del grant["binding"]
        return dict(pool=self.pool, **grant, **self.usage())

    def check_quota(self, plans, limits):
        use = self.usage()
        amounts = [D(p["amount"]) for p in plans if not p.get("protection_only")]
        if any(v > D(str(limits["perOrder"])) for v in amounts):
            return "SINGLE_NOTIONAL_LIMIT"
        if amounts and D(use["used"]) + sum(amounts) > D(str(limits["perDay"])):
            return "DAILY_NOTIONAL_LIMIT"
        if amounts and use["count"] + len(amounts) > limits["orders"]:
            return "DAILY_ORDER_LIMIT"

    def previous(self, work):
        row = self.db.execute("SELECT result FROM intents WHERE owner=? AND pool=? AND work=?",
                              (*self.key, work)).fetchone()
        return json.loads(row["result"]) if row else None

    def reserve(self, work, mandate, plans):
        self.db.execute("INSERT INTO intents VALUES (?,?,?,?,?,?)", (*self.key, work, mandate, now_ms(),
                         json.dumps(dict(status="PENDING", orders=[]))))
        for plan in plans:
            self.db.execute("INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?)", (*self.key, work, plan["client"],
                            business_day(), plan["amount"], "RESERVED", json.dumps(plan), now_ms()))

    def mark(self, plan, state):
        plan["state"] = state
        self.db.execute("UPDATE orders SET state=?, detail=?, updated=? WHERE client=?",
                        (state, json.dumps(plan), now_ms(), plan["client"]))

    def entries(self, work):
        rows = self.db.execute("SELECT * FROM orders WHERE owner=? AND pool=? AND work=? ORDER BY rowid",
                               (*self.key, work))
        return [dict(json.loads(r["detail"]), state=r["state"]) for r in rows]

    def finish(self, work, status, reason=None):
        row = self.db.execute("SELECT mandate FROM intents WHERE owner=? AND pool=? AND work=?",
                              (*self.key, work)).fetchone()
        if status == "TRIPPED":
            self.pause(reason)
        for p in self.entries(work):
            if p["state"] == "RESERVED":
                self.mark(p, "SKIPPED")
        result = dict(status=status, reason=reason, orders=self.entries(work), pool=self.pool)
        self.db.execute("UPDATE intents SET result=? WHERE owner=? AND pool=? AND work=?",
                        (json.dumps(result), *self.key, work))
        self.notify(work, row["mandate"], result)
        return result

    def notify(self, work, mandate, result):
        self.db.execute("INSERT INTO notices(owner,pool,work,mandate,at,body) VALUES (?,?,?,?,?,?)",
                        (*self.key, work, mandate, now_ms(), json.dumps(result)))


def client_id(owner, pool, work, index):
    return "om" + digest([owner, pool, work, index])[:28]
