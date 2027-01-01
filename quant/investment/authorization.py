"""Personal live controls. Only the host can submit a formal mandate for execution."""
import json
import sqlite3
from contextlib import closing
from typing import Literal

from pydantic import BaseModel, Field

from database.connection import read_engine
from services.evidence_hash import digest
from services.trading_engines.binance_trading_client import BinanceTradingClient
from services.trading_venue_positions import existing_cipher
from .facts import _group, account_limits, bound_wallet, pools, risk_account, select_account
from .live_ledger import Journal, database, journal_path, order_detail


class Control(BaseModel, extra="forbid"):
    action: Literal["list", "probe", "save", "pause", "audit"]
    pool: str | None = None
    enabled: bool = False
    confirmed: bool = False
    account_id: int | None = Field(default=None, strict=True, gt=0)
    revision: int | None = None


def no_writes(**kwargs):
    raise ValueError("READ_ONLY")


def grant_group(group, grant):
    value = grant.get("binding") or ""
    if not value.startswith("um:"):
        return group
    return select_account(group, int(value.split(":")[1]))


def binding(conn, owner, group):
    if not group["bound"] or group["venue"] != "binance":
        raise ValueError("POOL_NOT_BOUND")
    wallet = bound_wallet(conn, owner, group)
    if "execution_account" in group:
        account_id = group["execution_account"]["id"]
        version = f"um:{account_id}:" + digest([owner, group["id"], "BINANCE_UM", account_id, wallet])
    else:
        version = digest([owner, group["id"], [a["id"] for a in group["accounts"]], wallet])
    return wallet, version


def client_for(group, wallet, guard=no_writes):
    cipher = existing_cipher()
    return BinanceTradingClient(
        cipher.decrypt(wallet["api_key_encrypted"].encode()).decode(),
        cipher.decrypt(wallet["secret_key_encrypted"].encode()).decode(),
        account_id=risk_account(group)["id"], guard=guard, wallet=wallet,
        capital_identity=group["id"], timeout=8)


def permission(group, wallet):
    try:
        result = client_for(group, wallet).validate_portfolio_margin_access()
        config = result["um_account_config"]
        return dict(canTrade=config.get("canTrade") is True and result["permissions"].get(
            "enablePortfolioMarginTrading") is True, oneWay=config.get("dualSidePosition") in (False, "false"))
    except Exception:
        # 不向浏览器返回交易所签名请求、密钥或账户载荷。
        return dict(canTrade=False, oneWay=False, error="合约交易权限未通过，请检查连接权限或网络")


def controls(owner, request):
    with closing(database()) as db:
        if request.action == "pause":
            # 紧急暂停不依赖交易所、推理服务或账户目录可用。
            with db:
                db.execute("BEGIN IMMEDIATE")
                rows = db.execute("SELECT pool FROM grants WHERE owner=? AND enabled=1", (owner,)).fetchall()
                paused = [r["pool"] for r in rows if not request.pool or request.pool == r["pool"]]
                for pool in paused:
                    Journal(db, owner, pool).pause("本人暂停")
            return dict(paused=paused)
        with read_engine().connect() as conn:
            if request.action == "list":
                items = []
                for g in pools(conn, owner):
                    j = Journal(db, owner, g["id"])
                    supported = g["bound"] and g["venue"] == "binance"
                    grant = j.grant()
                    try:
                        selected = grant_group(g, grant)
                        bound = grant["enabled"] or (grant["binding"] or "").startswith("um:")
                        valid = supported and (not bound or grant["binding"] == binding(conn, owner, selected)[1])
                    except (ValueError, KeyError, TypeError):
                        selected, valid = g, False
                    if grant["enabled"] and not valid:
                        with j.locked():
                            if j.grant()["revision"] == grant["revision"]:
                                j.pause("资金绑定已变更，请核对后重新开启")
                    try:
                        if not valid and (grant["enabled"] or (grant["binding"] or "").startswith("um:")):
                            raise ValueError("BINDING_CHANGED")
                        risk = account_limits(conn, selected)
                        error = None
                    except ValueError as exc:
                        risk, supported, error = None, False, str(exc)
                    items.append(dict(**j.public(), supported=supported, accounts=[a["id"] for a in g["accounts"]],
                                      account_id=selected.get("execution_account", {}).get("id"),
                                      eligible_accounts=[a["id"] for a in g["accounts"] if a.get("market") == "CRYPTO"],
                                      risk=risk, market_leverage_caps={}, **({"risk_error": error} if error else {})))
                return dict(items=items)
            group = _group(conn, owner, request.pool)
            if request.action == "audit":
                rows = db.execute("""SELECT owner, pool, work, client, state, updated, detail FROM orders
                    WHERE owner=? AND pool=? AND state!='SKIPPED' ORDER BY updated DESC""", (owner, group["id"]))
                journals = []
                for row in rows:
                    p = order_detail(row)
                    journals.append(dict(id=row["client"], symbol=p["symbol"], state=row["state"],
                                         stop_loss=p.get("stop"), take_profit=p.get("takeProfit"), updated_at=row["updated"],
                                         protection_status=p.get("stopOrder"), ledger_status=p.get("order")))
                return dict(journals=journals)
            j = Journal(db, owner, request.pool)
            group = select_account(group, request.account_id) if request.account_id is not None else grant_group(group, j.grant())
            wallet, version = binding(conn, owner, group)
            if request.action == "probe":
                return permission(group, wallet)
            if request.enabled:
                if not request.confirmed:
                    return dict(error="开启实盘需本人再次确认")
                try:
                    account_limits(conn, group)
                except ValueError:
                    return dict(error="请先核对当前执行账户的仓位与止损设置")
                result = permission(group, wallet)
                if not result["canTrade"]:
                    return dict(error="未确认当前密钥具备合约交易权限，未开启实盘")
                if not result["oneWay"]:
                    return dict(error="请先确认币安合约账户使用单向持仓模式")
            with j.locked():
                if j.grant()["revision"] != request.revision:
                    return dict(error="实盘状态已变化，请刷新后重新确认")
                if request.enabled and j.invalid_orders(before_reservation=True):
                    return dict(error="存在未确认订单或未完成保护，请先在交易所核对")
                if not request.enabled:
                    j.pause("本人暂停")
                    return j.public()
                if j.grant()["binding"] != version and db.execute("""SELECT 1 FROM orders WHERE owner=? AND pool=?
                        AND (state IN ('PROTECTED','REPLACEMENT') OR journal_field(CAST(detail AS BLOB),'feePending')=1
                             OR journal_field(CAST(detail AS BLOB),'remainingProtection') IS NOT NULL)""", j.key).fetchone():
                    return dict(error="尚有保护单或费用待对账，不能切换执行账户")
                j.change(True, version)
                return j.public()


def read_grant(owner, pool):
    """Read a binding without initializing or migrating the execution journal."""
    path = journal_path()
    if not path.exists():
        return dict(enabled=False, revision=0, updated=0, binding=None, reason=None)
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        return Journal(db, owner, pool).grant()


def grant_status(conn, owner, group):
    # Only share the effective connection and authorization version. Never return the binding or keys.
    grant = read_grant(owner, group["id"])
    supported = bool(group["bound"] and group["venue"] == "binance")
    account_id = None
    if supported and (grant["enabled"] or (grant["binding"] or "").startswith("um:")):
        try:
            selected = grant_group(group, grant)
            supported = grant["binding"] == binding(conn, owner, selected)[1]
            if supported:
                account_id = selected.get("execution_account", {}).get("id")
        except (ValueError, KeyError, TypeError):
            supported = False
    stale = not supported and (grant["enabled"] or (grant["binding"] or "").startswith("um:"))
    return dict(enabled=grant["enabled"], revision=grant["revision"], updated=grant["updated"], supported=supported,
                **({"account_id": account_id} if account_id is not None else {}),
                **({"risk_error": "BINDING_CHANGED"} if stale else {}))


def current_risk(owner, snapshot, *, check_cross_market=False):
    from time import time
    from decimal import Decimal
    from services.trading_market_capital import binance_other_exposure
    # 行情和资金保留原时点，硬风控始终按当下有效设置计算。
    pool = snapshot["scope"]["pool"]
    with read_engine().connect() as conn:
        group = _group(conn, owner, pool)
        grant = grant_status(conn, owner, group)
        if grant.get("risk_error"):
            raise ValueError(grant["risk_error"])
        group = select_account(group, grant.get("account_id"))
        limits = account_limits(conn, group)
        account = dict(snapshot["portfolio"], limits=limits)
        if (account.get("pool") != pool or account.get("venue") != group.get("venue") or
                account.get("execution_account_id") != grant.get("account_id")):
            raise ValueError("RISK_OR_BINDING_CHANGED")
        for key in ("verified_spot_usd", "cross_market_at", "cross_market_gap"):
            account.pop(key, None)
        if (check_cross_market and "execution_account" not in group and group["bound"] and group["venue"] == "binance"
                and account["status"] == "AVAILABLE" and 0 <= int(time())-snapshot["as_of"] <= 120):
            # Keep the present exposure check distinct from the frozen market evidence.
            try:
                rate = max(Decimal(str(i["fx"]["quote_to_usd"])) for i in snapshot["instruments"]
                           if i["product"].get("currency") == "USDT" and i.get("fx",{}).get("quote_to_usd")
                           and 0 <= int(time()) - (i["fx"].get("observed_at") or 0) <= 120)
                if not rate.is_finite() or rate <= 0:
                    raise ValueError("FX_MISSING_OR_STALE")
                spot = binance_other_exposure(bound_wallet(conn, owner, group), rate)
                account.update(verified_spot_usd={s:str(v) for s,v in spot.items()}, cross_market_at=int(time()))
                account["blockers"] = [b for b in account["blockers"] if b != "SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED"]
            except Exception as exc:
                allowed = {"CROSS_MARKET_PENDING_ORDER", "COIN_M_PROTECTION_UNCONFIRMED",
                           "MARGIN_LIABILITY_UNCONFIRMED", "SPOT_VALUATION_UNAVAILABLE"}
                account["cross_market_gap"] = str(exc) if str(exc) in allowed else "CROSS_MARKET_READ_INCOMPLETE"
    return dict(snapshot, portfolio=account), grant


def notice_page(owner, after=0, through=None):
    """Freeze the owner watermark in the same read transaction as the page. Never initialize the journal here."""
    path = journal_path()
    if not path.exists():
        if after or through:
            raise ValueError("NOTICE_JOURNAL_MISSING")
        return dict(through=0, items=[], more=False)
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=10)) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        high = db.execute("SELECT coalesce(max(id),0) FROM notices WHERE owner=?", (owner,)).fetchone()[0]
        limit = high if through is None else through
        if not 0 <= after <= limit <= high:
            raise ValueError("NOTICE_CURSOR_INVALID")
        rows = db.execute("""SELECT id,pool,mandate,work,at,body FROM notices
            WHERE owner=? AND delivered=0 AND id>? AND id<=? ORDER BY id LIMIT 51""", (owner, after, limit)).fetchall()
        items = [dict(id=r["id"], pool=r["pool"], mandate=r["mandate"], work=r["work"], at=r["at"],
                      result=json.loads(r["body"])) for r in rows[:50]]
        return dict(through=limit, items=items, more=len(rows) > 50)


def acknowledge_page(owner, items):
    with closing(database()) as db, db:
        for item in items:
            row = db.execute("""UPDATE notices SET delivered=1
                WHERE owner=? AND pool=? AND mandate=? AND work=? AND id=?""",
                (owner, item.pool, item.mandate, item.work, item.id))
            if row.rowcount != 1:
                raise ValueError("NOTICE_BINDING_MISMATCH")
    return dict(acknowledged=[item.id for item in items])


def outstanding(owner, acknowledged):
    if acknowledged:
        raise ValueError("SCOPED_ACK_REQUIRED")
    return notice_page(owner)["items"]
