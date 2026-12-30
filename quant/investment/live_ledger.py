"""One durable authorization and order journal per physical investment pool."""
import json
import math
import os
import sqlite3
from contextlib import closing, contextmanager
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from decimal import Decimal as D, InvalidOperation
from pathlib import Path
from time import time

from services.evidence_hash import digest

SG = timezone(timedelta(hours=8))
ORDER_STATES = frozenset({
    "RESERVED", "SENDING", "UNKNOWN", "SKIPPED", "FILLED", "UNFILLED", "CLOSED", "PROTECTING",
    "PROTECTED", "UNPROTECTED", "PROTECTION_UNKNOWN", "REPLACEMENT", "REPLACEMENT_DONE",
    "REPLACED", "STOPPED", "TAKE_PROFIT",
})

# Keep malformed rows visible to the sweep, and block dispatch for their pool.
# The surrounding query always joins orders o and intents i on their full key.
INVALID_ORDER_SQL = """(
    typeof(o.pool)!='text' OR typeof(o.work)!='text' OR typeof(o.client)!='text' OR typeof(o.state)!='text'
    OR typeof(o.detail)!='text' OR typeof(i.result)!='text' OR typeof(i.mandate)!='text' OR i.mandate=''
    OR NOT valid_order_identity(o.owner,CAST(o.pool AS BLOB),CAST(o.work AS BLOB),CAST(o.client AS BLOB),
                                CAST(o.state AS BLOB),CAST(o.detail AS BLOB))
    OR journal_field(CAST(i.result AS BLOB),'status') IS NULL
)"""


def _unique_fields(pairs):
    fields = {}
    for key, value in pairs:
        if key in fields:
            raise ValueError("JOURNAL_DUPLICATE_KEY")
        fields[key] = value
    return fields


def _finite_number(raw):
    value = float(raw)
    # Decimal(str(value)) is what the execution checks consume. Rounding
    # cannot turn an overfill, a partial fill or a tiny amount into a match.
    try:
        if not math.isfinite(value) or D(raw) != D(str(value)):
            raise ValueError("JOURNAL_INVALID_NUMBER")
    except InvalidOperation:
        raise ValueError("JOURNAL_INVALID_NUMBER")
    return value


def journal_object(raw):
    """Use one decoder for SQL selection and Python verification, including escaped keys."""
    if not isinstance(raw, str):
        raise ValueError("JOURNAL_INVALID_OBJECT")
    try:
        result = json.loads(raw, object_pairs_hook=_unique_fields,
                            parse_constant=_finite_number, parse_float=_finite_number)
        # Leave ample headroom for rollback snapshots and notification serialization.
        stack = [(result, 0)]
        while stack:
            node, depth = stack.pop()
            if depth > 64:
                raise ValueError("JOURNAL_INVALID_DEPTH")
            if isinstance(node, (dict, list)):
                stack.extend((v, depth + 1) for v in (node.values() if isinstance(node, dict) else node)
                             if isinstance(v, (dict, list)))
        # Reject unpaired UTF-16 surrogates even inside an array or escaped key.
        if "\\ud" in raw.lower():
            json.dumps(result, ensure_ascii=False).encode("utf-8")
    except RecursionError:
        raise ValueError("JOURNAL_INVALID_OBJECT") from None
    if not isinstance(result, dict):
        raise ValueError("JOURNAL_INVALID_OBJECT")
    return result


def _stored_text(value):
    # SQLite decodes TEXT before invoking a Python UDF. Pass byte arguments
    # to the functions and keep invalid bytes invalid in ordinary row reads.
    if not isinstance(value, bytes):
        return value
    try:
        return value.decode("utf-8")
    except UnicodeDecodeError:
        return value


def journal_field(raw, key):
    # Invalid payloads stay visible to valid_order_identity without aborting unrelated sweep rows.
    try:
        value = journal_object(_stored_text(raw)).get(key)
        if key == "status" and (not isinstance(value, str) or not value):
            return None
        if isinstance(value, str):
            value.encode("utf-8")
            return value
        if isinstance(value, int) and value in (0, 1):
            return int(value)
    except (TypeError, ValueError):
        return None
    return None


def order_detail(row):
    """Legacy details can omit scope keys. An explicit null or disagreement is invalid."""
    plan = journal_object(row["detail"])
    symbol = plan.get("symbol")
    protected = row["state"] in ("PROTECTING", "PROTECTED", "REPLACEMENT", "UNPROTECTED", "PROTECTION_UNKNOWN")
    if (type(row["owner"]) is not int
            or not all(isinstance(row[k], str) and row[k].strip() for k in ("pool", "work", "client"))
            or row["state"] not in ORDER_STATES
            or plan.get("client") != row["client"]
            or ((protected or "symbol" in plan or plan.get("remainingProtection") or plan.get("feePending"))
                and (not isinstance(symbol, str) or not symbol or symbol.strip() != symbol))
            or plan.get("remainingProtection") not in (None, "stop", "take")
            or ("feePending" in plan and (type(plan["feePending"]) not in (bool, int)
                                         or plan["feePending"] not in (0, 1)))
            or any(k in plan and (type(plan[k]) is not type(row[k]) or plan[k] != row[k])
                   for k in ("owner", "pool", "work", "state"))):
        raise ValueError("ORDER_DETAIL_MISMATCH")
    return plan


def valid_order_identity(owner, pool, work, client, state, detail):
    try:
        pool, work, client, state, detail = map(_stored_text, (pool, work, client, state, detail))
        order_detail(dict(owner=owner, pool=pool, work=work, client=client, state=state, detail=detail))
    except (TypeError, ValueError, RecursionError):
        return False
    return True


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
    db.text_factory = _stored_text
    db.create_function("valid_order_identity", 6, valid_order_identity, deterministic=True)
    db.create_function("journal_field", 2, journal_field, deterministic=True)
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
        # Keep each source row private. A mutable payload must never choose its own update target.
        self._sources = {}

    @contextmanager
    def locked(self):
        # A failed notice or commit rolls back the SQL and every in-memory cursor advanced by mark().
        # Keep the old snapshot, never reload the row and adopt an unrelated writer's later changes.
        saved = {key: (deepcopy(plan), row.copy()) for key, (plan, row) in self._sources.items()}
        try:
            with self.db:
                self.db.execute("BEGIN IMMEDIATE")
                yield
        except BaseException:
            for key in self._sources.keys() - saved.keys():
                del self._sources[key]
            for key, (detail, source) in saved.items():
                plan, row = self._sources[key]
                plan.clear()
                plan.update(detail)
                row.clear()
                row.update(source)
            raise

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
                               AND state!='SKIPPED' AND coalesce(journal_field(CAST(detail AS BLOB),'protection_only'),0)=0""", (*self.key, day)).fetchall()
        return dict(day=day, used=str(sum((D(r["amount"]) for r in rows), D(0))), count=len(rows))

    def public(self):
        grant = self.grant()
        del grant["binding"]
        return dict(pool=self.pool, **grant, **self.usage())

    def previous(self, work):
        row = self.db.execute("SELECT result FROM intents WHERE owner=? AND pool=? AND work=?",
                              (*self.key, work)).fetchone()
        if not row:
            return None
        result = journal_object(row["result"])
        if not isinstance(result.get("status"), str) or not result["status"]:
            raise ValueError("INTENT_STATUS_INVALID")
        return result

    def original_binding(self, work):
        row = self.db.execute("SELECT binding FROM intent_bindings WHERE owner=? AND pool=? AND work=?",
                              (*self.key, work)).fetchone()
        return row["binding"] if row else None

    def fees_pending(self):
        return self.db.execute("""SELECT 1 FROM orders WHERE owner=? AND pool=?
                                AND journal_field(CAST(detail AS BLOB),'feePending')=1 LIMIT 1""", self.key).fetchone() is not None

    def invalid_orders(self, *, before_reservation):
        return self.db.execute(f"""SELECT 1 FROM orders o LEFT JOIN intents i USING(owner,pool,work)
                   WHERE o.owner=? AND o.pool=? AND
                     ({INVALID_ORDER_SQL}
                      OR (? AND o.state IN ('RESERVED','SENDING','UNKNOWN','UNPROTECTED',
                                            'PROTECTION_UNKNOWN','PROTECTING','FILLED'))) LIMIT 1""",
                               (*self.key, before_reservation)).fetchone() is not None

    def reserve(self, work, mandate, plans, *, binding=None):
        day = business_day()
        self.db.execute("INSERT INTO intents VALUES (?,?,?,?,?,?)", (*self.key, work, mandate, now_ms(),
                         json.dumps(receipt(dict(status="PENDING", orders=[]), plans), allow_nan=False)))
        if binding is not None:
            # Keep the original account identity outside all public receipts and notices.
            self.db.execute("INSERT INTO intent_bindings VALUES (?,?,?,?)", (*self.key, work, binding))
        for plan in plans:
            self.db.execute("INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?)", (*self.key, work, plan["client"],
                            day, plan["amount"], "RESERVED", json.dumps(plan, allow_nan=False), now_ms()))
            row = self.db.execute("""SELECT o.*,i.mandate FROM orders o JOIN intents i USING(owner,pool,work)
                                   WHERE o.owner=? AND o.pool=? AND o.work=? AND o.client=?""",
                                  (*self.key, work, plan["client"])).fetchone()
            order_detail(row)
            self._sources[id(plan)] = (plan, dict(row))

    def load(self, row):
        source = dict(row)
        plan = order_detail(source)
        if (source["owner"], source["pool"]) != self.key:
            raise ValueError("ORDER_DETAIL_MISMATCH")
        plan["state"] = source["state"]
        self._sources[id(plan)] = (plan, source)
        return plan

    def source(self, plan):
        original, row = self._sources.get(id(plan), (None, None))
        if (row is None or original is not plan or (row["owner"], row["pool"]) != self.key
                or plan.get("client") != row["client"]
                or any(k in plan and (type(plan[k]) is not type(row[k]) or plan[k] != row[k])
                       for k in ("owner", "pool", "work", "state"))):
            raise ValueError("ORDER_SNAPSHOT_MISMATCH")
        return row

    def check(self, plan):
        row = self.source(plan)
        current = self.db.execute("SELECT * FROM orders WHERE owner=? AND pool=? AND work=? AND client=?",
                                  (*self.key, row["work"], row["client"])).fetchone()
        if not current or any(current[k] != row[k] for k in current.keys()):
            raise ValueError("ORDER_STALE_SNAPSHOT")
        if "mandate" in row and not self.db.execute(
                """SELECT 1 FROM intents WHERE owner=? AND pool=? AND work=? AND mandate=? AND typeof(result)='text'
                   AND journal_field(CAST(result AS BLOB),'status') IS NOT NULL""",
                (*self.key, row["work"], row["mandate"])).fetchone():
            raise ValueError("ORDER_STALE_SNAPSHOT")
        return row

    def mark(self, plan, state):
        if not self.db.in_transaction:
            raise ValueError("ORDER_TRANSACTION_REQUIRED")
        if state not in ORDER_STATES:
            raise ValueError("ORDER_STATE_INVALID")
        row = self.check(plan)
        detail = json.dumps(dict(plan, state=state), allow_nan=False)
        order_detail(dict(row, detail=detail, state=state))
        updated = max(now_ms(), row["updated"] + 1)
        change = self.db.execute("""UPDATE orders SET state=?, detail=?, updated=?
                           WHERE owner=? AND pool=? AND work=? AND client=? AND state=? AND updated=?
                           AND detail=? AND day IS ? AND amount IS ?""",
                           (state, detail, updated, *self.key, row["work"], row["client"], row["state"],
                            row["updated"], row["detail"], row["day"], row["amount"]))
        if change.rowcount != 1:
            raise ValueError("ORDER_STALE_SNAPSHOT")
        plan["state"] = state
        row.update(state=state, detail=detail, updated=updated)

    def record_protection_attempt(self, plan, leg, terms_hash):
        row = self.check(plan)
        if row["state"] != "PROTECTING" or not self.db.in_transaction:
            raise ValueError("ORDER_SNAPSHOT_MISMATCH")
        self.db.execute("""INSERT INTO protection_attempts
                           (owner,pool,work,client,leg,terms_hash) VALUES (?,?,?,?,?,?)""",
                        (*self.key, row["work"], row["client"], leg, terms_hash))

    def protection_attempt(self, plan, leg):
        row = self.check(plan)
        return self.db.execute("""SELECT * FROM protection_attempts
                                  WHERE owner=? AND pool=? AND work=? AND client=? AND leg=?""",
                               (*self.key, row["work"], row["client"], leg)).fetchone()

    def entries(self, work):
        rows = self.db.execute("SELECT * FROM orders WHERE owner=? AND pool=? AND work=? ORDER BY rowid",
                               (*self.key, work))
        return [self.load(row) for row in rows]

    def finish(self, work, status, reason=None):
        row = self.db.execute("SELECT mandate,result FROM intents WHERE owner=? AND pool=? AND work=?",
                              (*self.key, work)).fetchone()
        if not self.db.in_transaction or not row or journal_object(row["result"]).get("status") != "PENDING":
            raise ValueError("INTENT_STALE_SNAPSHOT")
        if status == "TRIPPED" and self.grant()["enabled"]:
            self.pause(reason)
        for p in self.entries(work):
            if p["state"] == "RESERVED":
                self.mark(p, "SKIPPED")
        orders = self.entries(work)
        result = receipt(dict(status=status, reason=reason, orders=orders, pool=self.pool), orders)
        written = self.db.execute("""UPDATE intents SET result=?
                                  WHERE owner=? AND pool=? AND work=? AND mandate=? AND result=?""",
                                  (json.dumps(result, allow_nan=False), *self.key, work, row["mandate"], row["result"]))
        if written.rowcount != 1:
            raise ValueError("INTENT_STALE_SNAPSHOT")
        self.notify(work, row["mandate"], result)
        return result

    def notify(self, work, mandate, result):
        result = receipt(result, result.get("orders", []))
        self.db.execute("INSERT INTO notices(owner,pool,work,mandate,at,body) VALUES (?,?,?,?,?,?)",
                        (*self.key, work, mandate, now_ms(), json.dumps(result, allow_nan=False)))


def client_id(owner, pool, work, index):
    return "om" + digest([owner, pool, work, index])[:28]
