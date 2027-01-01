"""Resolve a research run's account policy without enabling execution or reading live balances."""
from contextlib import closing
from dataclasses import dataclass
from decimal import Decimal as D
from pathlib import Path
import sqlite3

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from database.connection import read_engine
from services.evidence_hash import digest
from services.trading_risk_policy import RiskLimits
from .authorization import binding, grant_group, read_grant
from .facts import _group, account_limits
from .risk import verify_exit_prices


@dataclass(frozen=True, repr=False)
class ReplayRisk:
    owner: int
    pool: str
    limits: RiskLimits
    version: str

    def check_current(self):
        current = account_policy(self.owner, self.pool)
        if current.version != self.version or current.limits != self.limits:
            raise ValueError("ACCOUNT_RISK_CHANGED")

    def max_target(self, equity, held, reference):
        """Single-product replay. Tolerance applies once to the increment, never to the total."""
        l = self.limits
        unit = reference * (1 + D(str(l.entry_deviation))) / l.max_leverage
        return min(abs(held) + equity * l.entry_margin_ratio / unit,
                   equity * D(str(l.margin_total)) / unit)

    def check_entry(self, *, equity, held, target, reference, price, stop, take, fee):
        if min(equity, reference, price) <= 0 or not target or held * target < 0 or abs(target) <= abs(held):
            raise ValueError("INVALID_ENTRY")
        l = self.limits
        delta = reference * D(str(l.entry_deviation))
        upper, lower = reference + delta, reference - delta
        if not lower <= price <= upper:
            raise ValueError("ENTRY_DEVIATION_LIMIT")
        if abs(target) > self.max_target(equity, held, reference):
            raise ValueError("ACCOUNT_MARGIN_LIMIT")
        worst = verify_exit_prices(target, stop, take, upper, lower, l)
        loss = (abs(worst - stop) + fee * (worst + stop)) * abs(target)
        margin = abs(target) * upper / l.max_leverage
        if loss > margin * D(str(l.stop_risk)):
            raise ValueError("ACCOUNT_STOP_RISK_LIMIT")


def account_policy(owner: int, pool: str) -> ReplayRisk:
    """A paused grant retains its account binding. A caller cannot supply replacement limits."""
    try:
        grant = read_grant(owner, pool)
        if not (grant["binding"] or "").startswith("um:"):
            raise ValueError("REPLAY_ACCOUNT_UNBOUND")
        with read_engine().connect() as conn:
            conn.exec_driver_sql("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            group = grant_group(_group(conn, owner, pool), grant)
            if binding(conn, owner, group)[1] != grant["binding"]:
                raise ValueError("REPLAY_ACCOUNT_CHANGED")
            limits = RiskLimits.model_validate(account_limits(conn, group))
            # Detect a save even when the original numbers have since been restored.
            key = "agent_risk." + str(group["execution_account"]["id"])
            stamp = conn.execute(text("SELECT updated_at FROM system_configs WHERE key = :key"), {"key": key}).scalar_one()
            version = digest([owner, pool, grant["binding"], grant["revision"], str(stamp), limits.model_dump()])
            return ReplayRisk(owner, pool, limits, version)
    except (KeyError, TypeError, ValueError, IndexError, sqlite3.Error, SQLAlchemyError):
        raise ValueError("REPLAY_ACCOUNT_RISK_UNAVAILABLE") from None


def local_mandate():
    """Local audit tools only. Resolve the formal investment mandate, never a list's first account."""
    identities = []
    for file in Path("/var/lib/openmausbot/.openmausbot/mandates").glob("*.sqlite"):
        with closing(sqlite3.connect(file.resolve().as_uri() + "?mode=ro", uri=True)) as db:
            row = db.execute("""SELECT json_extract(o.value,'$'), json_extract(r.value,'$[#-1].profile.market.pool'),
                json_extract(s.value,'$') FROM state o, state r, state d, state s
                WHERE o.name='owner' AND r.name='revisions' AND s.name='status'
                AND d.name='domain' AND json_extract(d.value,'$')='investment'""").fetchone()
            if row:
                identities.append(row)
    if len(identities) != 1:
        raise ValueError("REPLAY_MANDATE_AMBIGUOUS")
    return identities[0]


def local_policy():
    owner, pool, _ = local_mandate()
    return account_policy(owner, pool)
