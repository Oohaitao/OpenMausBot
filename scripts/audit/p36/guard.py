"""P3.6 local audit guards. No business write path or execution client."""
from contextlib import closing, contextmanager
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import sqlite3

ROOT = Path(__file__).resolve().parent
PRIVATE = ROOT.parents[2] / ".git" / "p36"
MANDATES = Path("/var/lib/openmausbot/.openmausbot/mandates")


def require(ok, error):
    if not ok:
        raise ValueError(error)


def iso(t):
    return datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def stamp(s):
    dt = datetime.fromisoformat(s)
    require(dt.tzinfo == timezone.utc and not dt.microsecond, "EXPECTED_UTC_SECONDS")
    return int(dt.timestamp())


def load(path):
    return json.loads(path.read_bytes())


def digest(data):
    if not isinstance(data, bytes):
        data = json.dumps(data, sort_keys=True, allow_nan=False, separators=(",", ":")).encode()
    return sha256(data).hexdigest()


def seal(path, data):
    """Exclusive create on first run. Later runs must reproduce the same bytes."""
    text = json.dumps(data, indent=2, allow_nan=False) + "\n"
    if path.exists():
        require(path.read_bytes() == text.encode(), "FROZEN_FILE_CHANGED:" + path.name)
        return
    with path.open("x") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())


@contextmanager
def reading(path):
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        yield db


def mandate_file():
    result = []
    for path in MANDATES.glob("*.sqlite"):
        with reading(path) as db:
            if db.execute("SELECT 1 FROM state WHERE name='domain' AND json_extract(value,'$')='investment'").fetchone():
                result.append(path)
    require(len(result) == 1, "AMBIGUOUS_MANDATE")
    return result[0]


def configure():
    from dotenv import dotenv_values
    env = dotenv_values("/etc/openmausbot/quant.env")
    keys = ("DATABASE_URL", "INVESTMENT_STATE_DIR", "CLICKHOUSE_HOST", "CLICKHOUSE_PORT",
            "CLICKHOUSE_DATABASE", "CLICKHOUSE_USER", "CLICKHOUSE_PASSWORD", "CLICKHOUSE_SECURE")
    os.environ.update({k: env[k] for k in keys if env.get(k) is not None})
    require(env["CLICKHOUSE_HOST"] == "192.168.2.110" and env["CLICKHOUSE_DATABASE"] == "alpha_market",
            "WRONG_SITE")
    require(not any(os.getenv(k) for k in ("CLICKHOUSE_HTTP_PROXY", "CLICKHOUSE_HTTPS_PROXY")), "UNEXPECTED_PROXY")


def unchanged():
    """Only counts/revisions for detecting writes, never account or order contents."""
    from investment.live_ledger import journal_path
    with reading(journal_path()) as db:
        tables = ("orders", "intents", "intent_bindings", "notices", "protection_attempts", "protection_replacements")
        counters = [db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] for table in tables]
        require(not db.execute("SELECT 1 FROM intents WHERE result IS NULL LIMIT 1").fetchone(), "PENDING_INTENT")
        counters.append(db.execute("SELECT coalesce(max(updated),0) FROM orders").fetchone()[0])
    with reading(mandate_file()) as db:
        counters.extend(db.execute("SELECT version,revision,works,receipts,cursors FROM head WHERE singleton=1").fetchone())
    return digest(counters)


@contextmanager
def guarded(expected=None):
    configure()
    from account_risk import verify_paused
    from investment.replay_risk import local_policy
    policy = local_policy()
    account = verify_paused(policy)
    require(expected is None or policy.version == expected, "ACCOUNT_POLICY_DRIFT")
    before = unchanged()
    try:
        yield policy
    finally:
        policy.check_current()
        require(account == verify_paused(policy), "ACCOUNT_CHANGED")
        require(unchanged() == before, "BUSINESS_STATE_CHANGED")
