import { useState, type FormEvent } from "react";
import { RotateCw } from "lucide-react";
import {
  QUANT_SOURCES, type QuantAccount, type QuantInstrumentCatalog, type QuantSource,
} from "../../../shared/quant-market";
import type {
  QuantEquityReview, QuantEquityShadowPortfolio, QuantMarketCapitalObservation, QuantMarketRisk,
} from "../../../shared/quant-trading";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import type { PortfolioTab } from "./location";

const CONTROL = "min-h-10 rounded-lg border border-hairline bg-card px-3 py-1.5 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60";
const SECTION = "space-y-3 rounded-xl border border-hairline bg-card p-4";
const ACCOUNTS = ["accounts"] as const;
const INSTRUMENTS = ["instruments"] as const;
const PORTFOLIO_LISTS = ["positions", "reservations", "orders", "fills", "blockers"] as const;
const RISK_LISTS = ["accounts", "shared_collateral"] as const;
const CAPITAL_LISTS = ["identities"] as const;
const REVIEW_LISTS = ["fills", "funding_receipts", "events"] as const;
const VERSIONS = ["items"] as const;
const MATCH_PERIODS = ["3m", "5m", "15m", "1h", "4h", "1d"] as const;

function useFormatters() {
  const locale = intlLocale();
  const lang = locale.toLowerCase();
  const tr = (en: string, zh: string, tw = zh) =>
    lang.startsWith("zh") ? (lang.includes("tw") || lang.includes("hant") ? tw : zh) : en;
  const num = (value: string | number | null | undefined) => {
    if (value == null || !Number.isFinite(Number(value))) return "—";
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(Number(value));
  };
  const usd = (value: string | number | null | undefined) => {
    if (value == null || !Number.isFinite(Number(value))) return t("quant.usEquity.statusUnavailable");
    return new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(Number(value));
  };
  const time = (value: number | string | null | undefined) => {
    if (value == null) return "—";
    const date = new Date(typeof value === "number" ? (value > 1e12 ? value : value * 1_000) : value);
    return Number.isFinite(date.getTime())
      ? new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(date)
      : "—";
  };
  return { tr, num, usd, time };
}

function ShadowGuardBanner({ tr }: { tr: (en: string, zh: string, tw?: string) => string }) {
  return <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-hairline bg-card px-4 py-3 text-xs text-ink-secondary">
    <span>
      <strong className="text-ink" translate="no">SHADOW ONLY</strong> · {t("quant.usEquity.shadowDefaultNotice")}
    </span>
    <span translate="no">
      orders_authorized=false · physical_equity_usd=null · {tr("Observation ≠ live authorization", "观察态不等同实盘授权", "觀察態不等同實盤授權")}
    </span>
  </div>;
}

function CreateEquityAccountForm({ onCreated }: { onCreated: (id: number) => void }) {
  const { tr } = useFormatters();
  const [name, setName] = useState("US Equity Shadow");
  const [capital, setCapital] = useState("10000");
  const [exchange, setExchange] = useState<QuantSource>("hyperliquid");
  const [timeframe, setTimeframe] = useState<typeof MATCH_PERIODS[number]>("15m");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setError("");
    try {
      const reply = await api<{ id: number; market_type?: string }>("/api/quant/trading/trader-create", {
        method: "POST",
        body: JSON.stringify({
          name: name.trim(),
          initial_capital: Number(capital),
          matching_timeframe: timeframe,
          exchange,
          engine_type: "FACTOR_DRIVEN",
          market_type: "US_EQUITY",
        }),
      });
      onCreated(reply.id);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  return <form onSubmit={(event) => void submit(event)} className={SECTION}>
    <h3 className="font-semibold text-ink">{tr("Create Independent US_EQUITY USD Shadow Account", "创建独立美股 USD 影子账户", "建立獨立美股 USD 影子帳戶")}</h3>
    <p className="text-xs text-ink-secondary">
      {tr("Creates an isolated SHADOW/USD factor-driven account (initial max leverage 1x, auto-trading disabled).",
        "创建独立 SHADOW/USD 因子驱动模拟账户（初始最大杠杆 1x、自动交易关闭，不混用 Crypto 账本）。",
        "建立獨立 SHADOW/USD 因子驅動模擬帳戶（初始最大槓桿 1x、自動交易關閉，不混用 Crypto 帳本）。")}
    </p>
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Account Name", "账户名称", "帳戶名稱")}
        <input className={CONTROL} value={name} onChange={(event) => setName(event.target.value)} maxLength={100} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Initial Capital (USD)", "初始模拟资金 (USD)", "初始模擬資金 (USD)")}
        <input type="number" min="1" max="100000000" step="any" className={CONTROL} value={capital} onChange={(event) => setCapital(event.target.value)} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("quant.venue")}
        <select className={CONTROL} value={exchange} onChange={(event) => setExchange(event.target.value as QuantSource)}>
          {QUANT_SOURCES.map((item) => <option key={item} value={item}>{item}</option>)}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Matching Timeframe", "匹配周期", "匹配週期")}
        <select className={CONTROL} value={timeframe} onChange={(event) => setTimeframe(event.target.value as typeof timeframe)}>
          {MATCH_PERIODS.map((period) => <option key={period} value={period}>{period}</option>)}
        </select>
      </label>
    </div>
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    <button type="submit" className={`${CONTROL} hover:bg-raised`} disabled={busy || !name.trim()}>
      {tr("Create USD Shadow Account", "创建美股影子账户", "建立美股影子帳戶")}
    </button>
  </form>;
}

export function UsEquityPortfolioWorkspace({ tab }: { tab: PortfolioTab }) {
  const { tr, num, usd, time } = useFormatters();
  const [accountId, setAccountId] = useState("");
  const [revision, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const accountsQuery = useQuantQuery<{ market_type?: string; accounts: QuantAccount[] }>(
    "/api/quant/accounts?market_type=US_EQUITY", revision, ACCOUNTS,
  );
  const accounts = accountsQuery?.data?.accounts ?? [];
  const account = accounts.find((item) => String(item.id) === accountId) ?? accounts[0];
  const portfolioQuery = useQuantQuery<QuantEquityShadowPortfolio>(
    account ? `/api/quant/trading/equity-portfolio?market_type=US_EQUITY&account_id=${account.id}` : null,
    revision, PORTFOLIO_LISTS, 30_000,
  );
  const data = portfolioQuery?.data;

  async function reconcile() {
    if (!account) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const reply = await api<Record<string, unknown>>("/api/quant/trading/equity-shadow-reconcile", {
        method: "POST", body: JSON.stringify({ account_id: account.id }),
      });
      setNotice(`${tr("Shadow reconciliation", "影子对账结果", "影子對帳結果")}: ${JSON.stringify(reply)}`);
      refresh((n) => n + 1);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  async function toggleAutoDecision(enabled: boolean) {
    if (!account) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const reply = await api<Record<string, unknown>>("/api/quant/trading/equity-shadow-auto", {
        method: "POST", body: JSON.stringify({ account_id: account.id, enabled }),
      });
      setNotice(`${tr("Autonomous shadow decision", "自主影子决策开关", "自主影子決策開關")}: ${JSON.stringify(reply)}`);
      refresh((n) => n + 1);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  const [reviewPlanId, setReviewPlanId] = useState("");
  const [managePlan, setManagePlan] = useState<{ id: string; revision: number; instrument_id: string } | null>(null);
  const [manageAction, setManageAction] = useState<"REDUCE" | "MOVE_STOP" | "ADJUST_TAKE_PROFIT">("REDUCE");
  const [manageFraction, setManageFraction] = useState("0.5");
  const [managePrice, setManagePrice] = useState("");
  const reviewQuery = useQuantQuery<QuantEquityReview>(
    account && reviewPlanId
      ? `/api/quant/trading/equity-review?account_id=${account.id}&plan_id=${reviewPlanId}`
      : null,
    revision, REVIEW_LISTS,
  );

  async function planAction(
    id: string,
    expectedRevision: number,
    action: "CANCEL" | "EXIT" | "REDUCE" | "MOVE_STOP" | "ADJUST_TAKE_PROFIT",
    extra?: { fraction?: number; price?: number },
  ) {
    if (!account) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const reply = await api<{ state?: string; revision?: number }>("/api/quant/trading/equity-shadow-action", {
        method: "POST",
        body: JSON.stringify({
          account_id: account.id, id, expected_revision: expectedRevision, action,
          ...(action === "REDUCE" && extra?.fraction != null ? { fraction: extra.fraction } : {}),
          ...((action === "MOVE_STOP" || action === "ADJUST_TAKE_PROFIT") && extra?.price != null ? { price: extra.price } : {}),
        }),
      });
      setNotice(`${action} → ${reply.state ?? "OK"} (rev ${reply.revision ?? expectedRevision})`);
      setManagePlan(null);
      refresh((n) => n + 1);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  const showAll = tab === "overview" || tab === "accounts" || tab === "history" || tab === "decisions" || tab === "timeline";

  return <section className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-ink">{t("trading.portfolio")}</h2>
        <span className="rounded-md border border-hairline bg-raised px-2 py-0.5 text-xs font-medium text-ink" translate="no">US_EQUITY</span>
        <span className="rounded-md border border-hairline bg-card px-2 py-0.5 text-xs text-ink-secondary" translate="no">USD · SHADOW</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label={t("quant.account")} className={CONTROL} value={account?.id ?? ""} disabled={!account}
          onChange={(event) => setAccountId(event.target.value)}>
          {!account && <option value="">—</option>}
          {accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        {account && <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={busy} onClick={() => void reconcile()}>
          {tr("Reconcile Shadow Plans", "执行影子对账", "執行影子對帳")}
        </button>}
        {account && <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={busy} onClick={() => void toggleAutoDecision(false)}>
          {tr("Disable Auto Shadow", "关闭自主影子入场", "關閉自主影子入場")}
        </button>}
        {account && <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={busy} onClick={() => void toggleAutoDecision(true)}>
          {tr("Enable Auto Shadow (1m)", "启用自主影子入场 (1m)", "啟用自主影子入場 (1m)")}
        </button>}
        <button type="button" onClick={() => refresh((n) => n + 1)} className={`${CONTROL} inline-flex items-center gap-2 hover:bg-raised`}>
          <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
        </button>
      </div>
    </div>
    <ShadowGuardBanner tr={tr} />
    {(accountsQuery?.error || portfolioQuery?.error || error) && (
      <p role="alert" className="rounded-lg border border-danger/30 bg-card px-3 py-2 text-sm text-danger">
        {error || accountsQuery?.error || portfolioQuery?.error}
      </p>
    )}
    {notice && <p role="status" className="break-words rounded-lg border border-hairline bg-card px-3 py-2 text-xs text-ink">{notice}</p>}
    {accounts.length === 0 && accountsQuery?.data && (
      <CreateEquityAccountForm onCreated={(id) => { setAccountId(String(id)); refresh((n) => n + 1); }} />
    )}
    {accounts.length > 0 && <details className={SECTION}>
      <summary className="cursor-pointer text-sm font-medium text-ink">{tr("Create Another US_EQUITY Shadow Account", "新建独立美股影子账户", "新建獨立美股影子帳戶")}</summary>
      <div className="pt-2"><CreateEquityAccountForm onCreated={(id) => { setAccountId(String(id)); refresh((n) => n + 1); }} /></div>
    </details>}

    {data && <>
      <section className={SECTION}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold text-ink">{data.account.name} · <span translate="no">{data.status}</span></h3>
          <span className="text-xs text-ink-secondary">{time(data.as_of)}</span>
        </div>
        <dl className="grid grid-cols-2 gap-3 text-sm tabular-nums sm:grid-cols-3 lg:grid-cols-5">
          <div><dt className="text-xs text-ink-secondary">{t("trading.initialCapital")}</dt><dd className="font-medium">{usd(data.initial_capital)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{tr("Full Shadow Equity (USD)", "完整模拟净权益 (USD)", "完整模擬淨權益 (USD)")}</dt><dd className="font-medium">{usd(data.equity)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{tr("Observed Ledger Equity", "已观察模拟权益（非完整预算）", "已觀察模擬權益（非完整預算）")}</dt>
            <dd className="font-medium">{usd(data.observed_ledger_equity_usd)} <span className="text-xs text-ink-secondary" translate="no">({data.observed_ledger_equity_complete ? "complete" : "partial"})</span></dd></div>
          <div><dt className="text-xs text-ink-secondary">{t("trading.ledgerCash")}</dt><dd className="font-medium">{usd(data.cash)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{t("trading.frozenCash")}</dt><dd className="font-medium">{usd(data.frozen_cash)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{tr("Position Margin", "持仓保证金", "持倉保證金")}</dt><dd>{usd(data.position_margin_usd)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{tr("Pending Reserved", "挂单预留资金", "掛單預留資金")}</dt><dd>{usd(data.pending_reserved_usd)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{tr("Realized PnL", "已实现盈亏", "已實現盈虧")}</dt><dd>{usd(data.realized_pnl_usd)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{tr("Unrealized PnL", "浮动盈亏", "浮動盈虧")}</dt><dd>{usd(data.unrealized_pnl_usd)}</dd></div>
          {data.verified_funding_snapshot && <div>
            <dt className="text-xs text-ink-secondary">{tr("Verified Funding-Cutoff Snapshot (Not Live Cash)", "资金费截止时点模拟权益（非实时可用资金）", "資金費截止時點模擬權益（非即時可用資金）")}</dt>
            <dd className="font-medium">
              {usd(data.verified_funding_snapshot.equity_usd)}
              <span className="ms-1 text-xs text-ink-secondary" translate="no">
                ({data.verified_funding_snapshot.status}{data.verified_funding_snapshot.as_of != null ? ` @ ${time(data.verified_funding_snapshot.as_of)}` : ""}{data.verified_funding_snapshot.reason ? ` · ${data.verified_funding_snapshot.reason}` : ""})
              </span>
            </dd>
          </div>}
        </dl>
        {data.funding_pending && data.funding_pending.length > 0 && <div className="rounded-lg border border-hairline bg-raised p-2.5 text-xs">
          <strong className="text-ink">{tr("Funding Audit Pending / Missing Windows", "待补资金费核验缺口", "待補資金費核驗缺口")} ({data.funding_pending.length})</strong>
          <ul className="mt-1 space-y-0.5 text-ink-secondary" translate="no">
            {data.funding_pending.map((item) => <li key={item.plan_id}>
              {item.instrument_id} · {item.funding_status ?? "UNAVAILABLE"}
              {item.verified_through != null ? ` · verified<=${time(item.verified_through)}` : ""}
              {item.evidence_as_of != null ? ` · as_of=${time(item.evidence_as_of)}` : ""}
              {item.missing_observations.length ? ` · missing=${item.missing_observations.length}` : ""}
            </li>)}
          </ul>
        </div>}
        {data.blockers.length > 0 && <p className="text-xs text-warning" translate="no">
          {tr("Valuation / settlement blockers", "估值或结算缺口", "估值或結算缺口")}: {data.blockers.join(", ")}
        </p>}
      </section>

      {(showAll || tab === "positions") && <section className={SECTION}>
        <h3 className="font-semibold text-ink">{t("trading.positions")} ({data.positions.length})</h3>
        {data.positions.length ? <div className="overflow-x-auto"><table className="w-full text-sm tabular-nums">
          <thead className="border-y border-hairline text-ink-secondary"><tr>
            <th className="p-2 text-start">{t("quant.symbol")}</th>
            <th className="p-2 text-start">{t("quant.usEquity.productType")}</th>
            <th className="p-2 text-start">{t("trading.quantity")}</th>
            <th className="p-2 text-start">{t("quant.entryPrice")}</th>
            <th className="p-2 text-start">{t("quant.markPrice")}</th>
            <th className="p-2 text-start">SL / TP</th>
            <th className="p-2 text-start">{tr("Unrealized PnL", "浮动盈亏", "浮動盈虧")}</th>
          </tr></thead>
          <tbody className="divide-y divide-hairline">{data.positions.map((pos) => <tr key={pos.plan_id}>
            <td className="p-2 font-medium" translate="no">{pos.instrument_id}</td>
            <td className="p-2 text-xs" translate="no">{pos.instrument_type} · {pos.leverage}x</td>
            <td className="p-2">{num(pos.quantity)}</td>
            <td className="p-2">{usd(pos.entry_price_usd)}</td>
            <td className="p-2">{usd(pos.mark_price_usd)}</td>
            <td className="p-2">{num(pos.stop_loss)} / {num(pos.take_profit)}</td>
            <td className="p-2">{usd(pos.unrealized_pnl_usd)}</td>
          </tr>)}</tbody>
        </table></div> : <p className="text-sm text-ink-secondary">{t("trading.empty")}</p>}
      </section>}

      {(showAll || tab === "orders" || tab === "openorders") && <section className={SECTION}>
        <h3 className="font-semibold text-ink">{tr("Shadow Plans & Reservations", "影子交易计划与资金预留", "影子交易計畫與資金預留")} ({data.orders.length})</h3>
        {data.orders.length ? <div className="overflow-x-auto"><table className="w-full text-sm tabular-nums">
          <thead className="border-y border-hairline text-ink-secondary"><tr>
            <th className="p-2 text-start">{t("quant.symbol")}</th>
            <th className="p-2 text-start">{t("quant.usEquity.productType")}</th>
            <th className="p-2 text-start">{t("trading.state")}</th>
            <th className="p-2 text-start">{tr("Funding / Blocker", "资金费 / 阻断", "資金費 / 阻斷")}</th>
            <th className="p-2 text-start">{tr("Next Bar", "对账游标", "對帳游標")}</th>
            <th className="p-2 text-start">{tr("Actions", "操作", "操作")}</th>
          </tr></thead>
          <tbody className="divide-y divide-hairline">{data.orders.map((order) => <tr key={order.id}>
            <td className="p-2 font-medium" translate="no">{order.instrument_id}</td>
            <td className="p-2 text-xs" translate="no">{order.instrument_type} · SHADOW</td>
            <td className="p-2 text-xs" translate="no">{order.state} (r{order.revision})</td>
            <td className="p-2 text-xs text-ink-secondary" translate="no">
              <div>{order.funding_status ?? "—"}{order.funding_verified_through != null ? ` (<= ${time(order.funding_verified_through)})` : ""}</div>
              {order.reconciliation_blocker && <div className="text-warning">{order.reconciliation_blocker}</div>}
              {order.pending_protection && <div>pending {order.pending_protection.action}: SL {num(order.pending_protection.stop_loss)} / TP {num(order.pending_protection.take_profit)}</div>}
              {order.pending_position_action && <div>pending {order.pending_position_action.action}: qty {num(order.pending_position_action.quantity)}</div>}
            </td>
            <td className="p-2 text-xs">{time(order.next_bar_at)}</td>
            <td className="p-2"><div className="flex flex-wrap gap-1.5">
              <button type="button" className={`${CONTROL} !min-h-8 px-2 text-xs hover:bg-raised`} disabled={busy}
                onClick={() => void planAction(order.id, order.revision, "CANCEL")}>{tr("Cancel", "撤单", "撤單")}</button>
              <button type="button" className={`${CONTROL} !min-h-8 px-2 text-xs hover:bg-raised`} disabled={busy}
                onClick={() => void planAction(order.id, order.revision, "EXIT")}>{tr("Exit", "平仓", "平倉")}</button>
              <button type="button" className={`${CONTROL} !min-h-8 px-2 text-xs hover:bg-raised`} disabled={busy}
                onClick={() => setManagePlan({ id: order.id, revision: order.revision, instrument_id: order.instrument_id })}>
                {tr("Reduce / SL-TP", "减仓/调保护", "減倉/調保護")}
              </button>
              <button type="button" className={`${CONTROL} !min-h-8 px-2 text-xs hover:bg-raised`}
                onClick={() => setReviewPlanId(order.id)}>{tr("Review", "复盘证据", "復盤證據")}</button>
            </div></td>
          </tr>)}</tbody>
        </table></div> : <p className="text-sm text-ink-secondary">{t("trading.empty")}</p>}
        {managePlan && <form className="flex flex-wrap items-end gap-2 rounded-lg border border-hairline p-3 text-xs"
          onSubmit={(event) => {
            event.preventDefault();
            if (manageAction === "REDUCE") {
              void planAction(managePlan.id, managePlan.revision, "REDUCE", { fraction: Number(manageFraction) });
            } else {
              void planAction(managePlan.id, managePlan.revision, manageAction, { price: Number(managePrice) });
            }
          }}>
          <span className="font-medium text-ink" translate="no">{managePlan.instrument_id} (r{managePlan.revision})</span>
          <select className={CONTROL} value={manageAction} onChange={(event) => setManageAction(event.target.value as typeof manageAction)}>
            <option value="REDUCE">REDUCE ({tr("partial reduce", "部分减仓", "部分減倉")})</option>
            <option value="MOVE_STOP">MOVE_STOP ({tr("tighten SL", "收紧止损", "收緊止損")})</option>
            <option value="ADJUST_TAKE_PROFIT">ADJUST_TAKE_PROFIT ({tr("adjust TP", "调整止盈", "調整止盈")})</option>
          </select>
          {manageAction === "REDUCE" ? (
            <label className="flex flex-col gap-1 text-ink-secondary">{tr("Fraction (0–1)", "减仓比例 (0–1)", "減倉比例 (0–1)")}
              <input type="number" step="any" min="0.01" max="1" className={`${CONTROL} w-28`} value={manageFraction} onChange={(event) => setManageFraction(event.target.value)} required />
            </label>
          ) : (
            <label className="flex flex-col gap-1 text-ink-secondary">{tr("Native Price", "原生保护价", "原生保護價")}
              <input type="number" step="any" min="0.000001" className={`${CONTROL} w-32`} value={managePrice} onChange={(event) => setManagePrice(event.target.value)} required />
            </label>
          )}
          <button type="submit" className={`${CONTROL} hover:bg-raised`} disabled={busy}>{tr("Apply", "提交", "提交")}</button>
          <button type="button" className={`${CONTROL} hover:bg-raised`} onClick={() => setManagePlan(null)}>{tr("Close", "取消", "取消")}</button>
        </form>}
        {reviewPlanId && <EquityReviewCard review={reviewQuery?.data} error={reviewQuery?.error} loading={!reviewQuery} onClose={() => setReviewPlanId("")} />}
      </section>}

      {(showAll || tab === "fills" || tab === "exchangefills") && <section className={SECTION}>
        <h3 className="font-semibold text-ink">{t("trading.fills")} ({data.fills.length})</h3>
        {data.fills.length ? <div className="overflow-x-auto"><table className="w-full text-sm tabular-nums">
          <thead className="border-y border-hairline text-ink-secondary"><tr>
            <th className="p-2 text-start">{t("quant.symbol")}</th>
            <th className="p-2 text-start">{tr("Action", "动作", "動作")}</th>
            <th className="p-2 text-start">{t("trading.quantity")}</th>
            <th className="p-2 text-start">{t("trading.price")}</th>
            <th className="p-2 text-start">{t("trading.fee")}</th>
            <th className="p-2 text-start">{t("trading.observedAt")}</th>
          </tr></thead>
          <tbody className="divide-y divide-hairline">{data.fills.map((fill) => <tr key={fill.fill_id}>
            <td className="p-2" translate="no">{fill.instrument_id}</td>
            <td className="p-2" translate="no">{fill.action}</td>
            <td className="p-2">{num(fill.quantity)}</td>
            <td className="p-2">{num(fill.price)}</td>
            <td className="p-2">{usd(fill.fee)}</td>
            <td className="p-2">{time(fill.at)}</td>
          </tr>)}</tbody>
        </table></div> : <p className="text-sm text-ink-secondary">{t("trading.empty")}</p>}
      </section>}
    </>}
  </section>;
}

export function UsEquityManualTradingWorkspace() {
  const { tr } = useFormatters();
  const [accountId, setAccountId] = useState("");
  const [instrumentId, setInstrumentId] = useState("");
  const [versionId, setVersionId] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [leverage, setLeverage] = useState("1");
  const [stopLoss, setStopLoss] = useState("");
  const [takeProfit, setTakeProfit] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<string>("");

  const accountsQuery = useQuantQuery<{ accounts: QuantAccount[] }>("/api/quant/accounts?market_type=US_EQUITY", 0, ACCOUNTS);
  const catalogQuery = useQuantQuery<QuantInstrumentCatalog>("/api/quant/market/instruments?market_type=US_EQUITY", 0, INSTRUMENTS);
  const accounts = accountsQuery?.data?.accounts ?? [];
  const account = accounts.find((item) => String(item.id) === accountId) ?? accounts[0];
  const tradable = (catalogQuery?.data?.instruments ?? []).filter((item) => item.instrument_type !== "EQUITY_REFERENCE");
  const instrument = tradable.find((item) => item.instrument_id === instrumentId) ?? tradable[0];
  const spotOnly = instrument?.instrument_type === "TOKENIZED_EQUITY" || instrument?.instrument_type === "SPOT";
  const versionsQuery = useQuantQuery<{ items: Array<{ id: string; version: number; state: string; definition?: { name?: string } }> }>(
    account ? `/api/quant/strategy/equity-versions?account_id=${account.id}&limit=50&offset=0` : null, 0, VERSIONS,
  );
  const versions = versionsQuery?.data?.items ?? [];
  const selectedVersion = versionId || versions[0]?.id || "";

  async function submitShadow(event: FormEvent) {
    event.preventDefault();
    if (!account || !instrument || !selectedVersion) return;
    setBusy(true); setError(""); setResult("");
    try {
      const reply = await api<Record<string, unknown>>("/api/quant/trading/equity-shadow-submit", {
        method: "POST",
        body: JSON.stringify({
          account_id: account.id,
          request_id: crypto.randomUUID(),
          strategy_version_id: selectedVersion,
          instrument_id: instrument.instrument_id,
          quantity: Number(quantity),
          leverage: spotOnly ? 1 : Number(leverage),
          stop_loss: Number(stopLoss),
          take_profit: Number(takeProfit),
        }),
      });
      setResult(JSON.stringify(reply, null, 2));
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  return <section className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="text-lg font-semibold text-ink">{t("trading.manualTrading")}</h2>
      <span className="rounded-md border border-hairline bg-raised px-2 py-0.5 text-xs font-medium text-ink" translate="no">US_EQUITY · SHADOW</span>
    </div>
    <ShadowGuardBanner tr={tr} />
    <form onSubmit={(event) => void submitShadow(event)} className={SECTION}>
      <h3 className="font-semibold text-ink">{tr("Submit Approved Shadow Plan (Simulation Only)", "提交已审批影子计划（仅模拟）", "提交已審批影子計畫（僅模擬）")}</h3>
      <p className="text-xs text-ink-secondary">
        {tr("Requires a US_EQUITY USD SHADOW account and an APPROVED + PASS_SHADOW strategy version. Signals follow the underlying's canonical benchmark, while quantity, SL/TP, funding, and fills verify against the selected execution venue instrument (spot tokens allow long 1x only; live routing disabled).",
          "需要美股 USD 影子账户及已通过 APPROVED + PASS_SHADOW 的策略版本。策略信号源自底层标的统一基准，而下单数量、止盈止损、资金费与成交按所选执行场所原生品种核验（现货仅允许多头 1x，实盘下单默认关闭）。",
          "需要美股 USD 影子帳戶及已通過 APPROVED + PASS_SHADOW 的策略版本。策略訊號源自底層標的統一基準，而下單數量、止盈止損、資金費與成交按所選執行場所原生品種核驗（現貨僅允許多頭 1x，實盤下單預設關閉）。")}
      </p>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("quant.account")}
          <select className={CONTROL} value={account?.id ?? ""} disabled={!account} onChange={(event) => setAccountId(event.target.value)}>
            {!account && <option value="">—</option>}
            {accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("quant.symbol")}
          <select className={CONTROL} value={instrument?.instrument_id ?? ""} disabled={!instrument} onChange={(event) => setInstrumentId(event.target.value)}>
            {!instrument && <option value="">—</option>}
            {tradable.map((item) => <option key={item.instrument_id} value={item.instrument_id} translate="no">
              {item.venue_symbol} · {item.instrument_type} ({item.venue})
            </option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Approved Strategy Version", "已审批策略版本", "已審批策略版本")}
          <select className={CONTROL} value={selectedVersion} onChange={(event) => setVersionId(event.target.value)}>
            <option value="">—</option>
            {versions.map((item) => <option key={item.id} value={item.id} translate="no">
              {item.definition?.name ?? item.id.slice(0, 8)} v{item.version} ({item.state})
            </option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Signed Quantity (+ long / - short)", "原生数量（正数多 / 负数空）", "原生數量（正數多 / 負數空）")}
          <input type="number" step="any" className={CONTROL} value={quantity} onChange={(event) => setQuantity(event.target.value)} required />
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Leverage (1x for spot)", "杠杆倍数（现货仅 1x）", "槓桿倍數（現貨僅 1x）")}
          <input type="number" min="1" max="100" step="1" className={CONTROL} value={spotOnly ? "1" : leverage}
            disabled={spotOnly}
            onChange={(event) => setLeverage(event.target.value)} required />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("quant.stopLoss")}
            <input type="number" step="any" min="0.000001" className={CONTROL} value={stopLoss} onChange={(event) => setStopLoss(event.target.value)} required />
          </label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("quant.takeProfit")}
            <input type="number" step="any" min="0.000001" className={CONTROL} value={takeProfit} onChange={(event) => setTakeProfit(event.target.value)} required />
          </label>
        </div>
      </div>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <button type="submit" className={`${CONTROL} hover:bg-raised`} disabled={busy || !account || !instrument || !selectedVersion}>
        {tr("Submit Shadow Plan (No Live Order)", "提交影子计划（不发实盘委托）", "提交影子計畫（不發實盤委託）")}
      </button>
      {result && <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline p-2 text-xs">{result}</pre>}
    </form>
  </section>;
}

export function UsEquityRiskWorkspace() {
  const { tr, usd, time } = useFormatters();
  const [globalScope, setGlobalScope] = useState(false);
  const [accountId, setAccountId] = useState("");
  const [revision, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");

  const accountsQuery = useQuantQuery<{ accounts: QuantAccount[] }>("/api/quant/accounts?market_type=US_EQUITY", revision, ACCOUNTS);
  const accounts = accountsQuery?.data?.accounts ?? [];
  const account = accounts.find((item) => String(item.id) === accountId) ?? accounts[0];
  const riskParams = new URLSearchParams();
  if (!globalScope) riskParams.set("market_type", "US_EQUITY");
  if (!globalScope && account) riskParams.set("account_id", String(account.id));
  const riskPath = "/api/quant/trading/market-risk" + (riskParams.size ? "?" + riskParams.toString() : "");
  const riskQuery = useQuantQuery<QuantMarketRisk>(riskPath, revision, RISK_LISTS, 30_000);
  const risk = riskQuery?.data;
  const [showCapital, setShowCapital] = useState(false);
  const capitalPath = showCapital
    ? "/api/quant/trading/market-capital" + (!globalScope && account ? `?account_id=${account.id}` : "")
    : null;
  const capitalQuery = useQuantQuery<QuantMarketCapitalObservation>(capitalPath, revision, CAPITAL_LISTS);
  const capital = capitalQuery?.data;

  async function saveLimits(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!account) return;
    const fields = new FormData(event.currentTarget);
    setBusy(true); setError(""); setSaved("");
    try {
      await api("/api/quant/trading/risk-settings", {
        method: "POST",
        body: JSON.stringify({
          account_id: account.id,
          market_type: "US_EQUITY",
          limits: {
            max_leverage: Number(fields.get("max_leverage")),
            margin_per_entry: Number(fields.get("margin_per_entry")),
            margin_total: Number(fields.get("margin_total")),
            entry_deviation: Number(fields.get("entry_deviation")),
            stop_min: Number(fields.get("stop_min")),
            take_profit_min: Number(fields.get("take_profit_min")),
            stop_risk: Number(fields.get("stop_risk")),
          },
        }),
      });
      setSaved(t("quant.settingsSaved"));
      refresh((n) => n + 1);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  return <section className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-ink">{t("trading.risk")}</h2>
        <span className="rounded-md border border-hairline bg-raised px-2 py-0.5 text-xs font-medium text-ink" translate="no">
          {globalScope ? "GLOBAL (CRYPTO + US_EQUITY)" : "US_EQUITY"}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-xs text-ink-secondary">
          <input type="checkbox" checked={globalScope} onChange={(event) => setGlobalScope(event.target.checked)} />
          {tr("Cross-market exposure view", "跨市场全局敞口视图", "跨市場全域敞口檢視")}
        </label>
        {!globalScope && <select aria-label={t("quant.account")} className={CONTROL} value={account?.id ?? ""} disabled={!account}
          onChange={(event) => setAccountId(event.target.value)}>
          {!account && <option value="">—</option>}
          {accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>}
        <button type="button" onClick={() => refresh((n) => n + 1)} className={`${CONTROL} inline-flex items-center gap-2 hover:bg-raised`}>
          <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
        </button>
      </div>
    </div>
    <ShadowGuardBanner tr={tr} />
    {(riskQuery?.error || error) && <p role="alert" className="text-sm text-danger">{error || riskQuery?.error}</p>}
    {saved && <p role="status" className="text-sm text-ink">{saved}</p>}
    {risk && <>
      <section className={SECTION}>
        <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          <div><dt className="text-xs text-ink-secondary">{t("trading.state")}</dt><dd translate="no">{risk.status} · {time(risk.as_of)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{tr("Physical Wallet Equity", "真实钱包总权益", "真實錢包總權益")}</dt><dd>{usd(risk.physical_equity_usd)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{tr("Global Gross Exposure", "全局总名义敞口", "全域總名義敞口")}</dt><dd>{usd(risk.global_gross_exposure_usd)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{tr("External Manual Orders", "交易所外部人工单", "交易所外部人工單")}</dt><dd translate="no">{risk.manual_orders ?? "observe_only"}</dd></div>
        </dl>
        {risk.shared_collateral.length > 0 && <div className="rounded-lg border border-warning/40 bg-raised p-3 text-xs">
          <strong className="text-warning">{tr("Shared Collateral Risk Detected", "检测到共享抵押品风险", "偵測到共享抵押品風險")}</strong>
          <ul className="mt-1 space-y-1">
            {risk.shared_collateral.map((group) => <li key={group.venue} translate="no">
              {group.venue}: accounts [{group.account_ids.join(", ")}] · markets [{group.markets.join(", ")}] · physical_equity_usd=null
            </li>)}
          </ul>
        </div>}
        <div className="overflow-x-auto"><table className="w-full text-sm tabular-nums">
          <thead className="border-y border-hairline text-ink-secondary"><tr>
            <th className="p-2 text-start">{t("quant.account")}</th>
            <th className="p-2 text-start">{t("quant.marketScope")}</th>
            <th className="p-2 text-start">{tr("Mode", "模式", "模式")}</th>
            <th className="p-2 text-start">{tr("Logical Equity", "逻辑账本权益", "邏輯帳本權益")}</th>
            <th className="p-2 text-start">{tr("Position Notional", "持仓名义", "持倉名義")}</th>
            <th className="p-2 text-start">{tr("Collateral / Blockers", "抵押品 / 阻断", "抵押品 / 阻斷")}</th>
          </tr></thead>
          <tbody className="divide-y divide-hairline">{risk.accounts.map((row) => <tr key={row.account_id}>
            <td className="p-2 font-medium">{row.name} (#{row.account_id})</td>
            <td className="p-2 text-xs" translate="no">{row.market_type} · {row.ledger_currency ?? "—"}</td>
            <td className="p-2 text-xs" translate="no">{row.execution_mode} · auth=false</td>
            <td className="p-2">{usd(row.ledger_equity)}{row.ledger_stale ? " · stale" : ""}</td>
            <td className="p-2">{usd(row.ledger_position_notional_usd)}</td>
            <td className="p-2 text-xs text-ink-secondary" translate="no">
              {row.shared_collateral ? "shared_collateral " : ""}
              {row.unverified_collateral ? "unverified_collateral " : ""}
              {row.ledger_blockers?.join(", ") || "—"}
            </td>
          </tr>)}</tbody>
        </table></div>
      </section>

      <section className={SECTION}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold text-ink">{tr("Verified Physical Identity Observation (Read-Only)", "已验证物理资金身份只读观察 (market-capital)", "已驗證物理資金身分唯讀觀察 (market-capital)")}</h3>
          <button type="button" className={`${CONTROL} hover:bg-raised`} onClick={() => setShowCapital((v) => !v)}>
            {showCapital ? tr("Hide Physical Observation", "收起物理资金观察", "收起物理資金觀察") : tr("Query Physical Identities", "读取已验证资金身份", "讀取已驗證資金身分")}
          </button>
        </div>
        <p className="text-xs text-ink-secondary">
          {tr("Separate from shadow-account equity; native venue balances are never summed across shared collateral groups. Read-only, orders_authorized=false.",
            "独立于影子账本权益，共享抵押品分组与原生币种余额不重复求和；仅只读观察，不具备下单授权。",
            "獨立於影子帳本權益，共享抵押品分組與原生幣種餘額不重複求和；僅唯讀觀察，不具備下單授權。")}
        </p>
        {capitalQuery?.error && <p role="alert" className="text-sm text-danger">{capitalQuery.error}</p>}
        {showCapital && !capitalQuery && <p role="status" className="text-sm text-ink-secondary">{t("trading.loading")}</p>}
        {capital && <>
          {capital.observed_physical_capital && <div className="space-y-1.5 rounded-lg border border-hairline p-3 text-xs">
            <p className="font-medium text-ink">
              {tr("Observed PAPI Collateral-Adjusted Equity Subtotal (Not Total Net Worth / Available Cash)",
                "已观察 PAPI 抵押调整权益小计（非总净资产/可用余额）",
                "已觀察 PAPI 抵押調整權益小計（非總淨資產/可用餘額）")}
              {" · "}<span translate="no">{capital.observed_physical_capital.status} · coverage_complete=false · available_usd=null</span>
            </p>
            <dl className="grid grid-cols-2 gap-3 tabular-nums sm:grid-cols-3">
              <div><dt className="text-ink-secondary">{tr("Collateral-Adjusted Equity (USD)", "抵押调整权益小计 (USD)", "抵押調整權益小計 (USD)")}</dt>
                <dd className="font-medium text-ink">{usd(capital.observed_physical_capital.observed_collateral_adjusted_equity_usd)}</dd></div>
              <div><dt className="text-ink-secondary">{tr("Valued / Unvalued Scopes", "已估值 / 未估值身份", "已估值 / 未估值身分")}</dt>
                <dd>{capital.observed_physical_capital.valued_identity_scopes} / {capital.observed_physical_capital.unvalued_identity_scopes}</dd></div>
              <div><dt className="text-ink-secondary">{tr("Order Authorization", "实盘授权", "實盤授權")}</dt>
                <dd translate="no">orders_authorized=false</dd></div>
            </dl>
          </div>}
          {capital.observed_equity_exposure && <div className="space-y-2 rounded-lg border border-hairline p-3 text-xs">
            <p className="font-medium text-ink">
              {tr("Observed Equity Exposure Subtotals (Not Global Equity / Coverage Incomplete)",
                "已观察美股名义敞口小计（非全局资金，持仓与委托独立统计）",
                "已觀察美股名義敞口小計（非全域資金，持倉與委託獨立統計）")}
              {" · "}<span translate="no">{capital.observed_equity_exposure.status} · coverage_complete=false</span>
            </p>
            <dl className="grid grid-cols-2 gap-3 tabular-nums sm:grid-cols-4">
              <div><dt className="text-ink-secondary">{tr("Observed Position Gross (USD)", "已观察持仓名义小计", "已觀察持倉名義小計")}</dt>
                <dd className="font-medium text-ink">{usd(capital.observed_equity_exposure.observed_gross_usd)}</dd></div>
              <div><dt className="text-ink-secondary">{tr("Positions (Valued/Identified/Unclassified)", "持仓（估值/识别/未分类）", "持倉（估值/識別/未分類）")}</dt>
                <dd>{capital.observed_equity_exposure.valued_equity_positions} / {capital.observed_equity_exposure.identified_equity_positions} / {capital.observed_equity_exposure.unclassified_positions}</dd></div>
              <div><dt className="text-ink-secondary">{tr("Observed Limit Orders Notional (USD)", "已观察普通限价委托名义（独立）", "已觀察普通限價委託名義（獨立）")}</dt>
                <dd className="font-medium text-ink">{usd(capital.observed_equity_exposure.observed_limit_order_notional_usd)}</dd></div>
              <div><dt className="text-ink-secondary">{tr("Orders (Valued/Identified/Unclassified)", "非只减仓委托（估值/识别/未分类）", "非只減倉委託（估值/識別/未分類）")}</dt>
                <dd>{capital.observed_equity_exposure.valued_equity_orders} / {capital.observed_equity_exposure.identified_equity_orders} / {capital.observed_equity_exposure.unclassified_non_reduce_only_orders}</dd></div>
            </dl>
            {capital.observed_equity_exposure.by_underlying && capital.observed_equity_exposure.by_underlying.length > 0 && <div className="overflow-x-auto pt-1">
              <table className="w-full text-xs tabular-nums">
                <thead className="border-y border-hairline text-ink-secondary"><tr>
                  <th className="p-1.5 text-start">{t("quant.usEquity.underlying")}</th>
                  <th className="p-1.5 text-end">{tr("Positions (Valued/Total)", "持仓（估值/总数）", "持倉（估值/總數）")}</th>
                  <th className="p-1.5 text-end">{tr("Position Gross (USD)", "持仓毛名义 (USD)", "持倉毛名義 (USD)")}</th>
                  <th className="p-1.5 text-end">{tr("Limit Orders (Valued/Total)", "普通限价单（估值/总数）", "普通限價單（估值/總數）")}</th>
                  <th className="p-1.5 text-end">{tr("Limit Order Notional (USD)", "限价委托参考名义（独立）", "限價委託參考名義（獨立）")}</th>
                </tr></thead>
                <tbody className="divide-y divide-hairline">
                  {capital.observed_equity_exposure.by_underlying.map((row) => <tr key={row.underlying_id}>
                    <td className="p-1.5 font-medium" translate="no">{row.underlying_id}</td>
                    <td className="p-1.5 text-end">{row.valued_positions} / {row.position_count}</td>
                    <td className="p-1.5 text-end">{usd(row.observed_gross_usd)}</td>
                    <td className="p-1.5 text-end">{row.valued_orders} / {row.order_count}</td>
                    <td className="p-1.5 text-end">{usd(row.observed_limit_order_notional_usd)}</td>
                  </tr>)}
                </tbody>
              </table>
            </div>}
          </div>}
          {capital.identities.length ? <div className="space-y-2 text-xs">
            {capital.identities.map((id, idx) => <div key={`${id.venue}-${idx}`} className="rounded-lg border border-hairline p-3 space-y-1">
              <p className="font-medium text-ink" translate="no">
                {id.venue} · {id.status} · accounts [{id.account_ids.join(", ")}]
                {id.verified_account_ids ? ` (verified [${id.verified_account_ids.join(", ")}])` : ""}
                {" · "}markets [{id.markets.join(", ")}]
                {id.account_status ? ` · ${id.account_status}` : ""}
              </p>
              <p className="text-ink-secondary" translate="no">
                venue_reported_equity={id.venue_reported_equity ?? "—"}
                {id.balance_equity_semantics ? ` (${id.balance_equity_semantics})` : ""}
                {id.venue_reported_actual_equity != null ? ` · actual_equity=${id.venue_reported_actual_equity}` : ""}
                {" · "}available={id.venue_reported_available ?? "—"} · margin={id.venue_reported_margin ?? "—"}
                {id.venue_reported_maintenance_margin != null ? ` · maint_margin=${id.venue_reported_maintenance_margin}` : ""}
                {id.reason ? ` · ${id.reason}` : ""}
              </p>
              <p className="text-ink-secondary" translate="no">
                positions={id.positions?.length ?? 0} · open_orders={id.orders?.length ?? 0} · dex_balances={id.dex_balances?.length ?? 0} · observed={time(id.observed_at)}
              </p>
              {id.collateral && <div className="space-y-0.5 text-[11px] text-ink-secondary" translate="no">
                <p>
                  collateral: mode={id.collateral.mode} · shared={String(id.collateral.shared)} · available_usd=null · buckets={id.collateral.buckets.length}
                </p>
                {id.collateral.buckets.length > 0 && <ul className="space-y-0.5">
                  {id.collateral.buckets.slice(0, 8).map((bucket, bIdx) => <li key={`${bucket.scope}-${bucket.coin ?? bucket.dex ?? bIdx}`}>
                    {bucket.scope} · {bucket.coin ?? bucket.dex ?? "—"}{bucket.token != null ? ` (#${bucket.token})` : ""} · total={bucket.total ?? "—"} · hold={bucket.hold ?? "—"}
                  </li>)}
                </ul>}
              </div>}
              {id.orders && id.orders.length > 0 && <ul className="mt-1 space-y-0.5 text-[11px] text-ink-secondary" translate="no">
                {id.orders.slice(0, 6).map((ord) => <li key={ord.order_id}>
                  {ord.venue_symbol} · {ord.price_kind}/{ord.order_scope} · qty={ord.quantity ?? "—"} @ {ord.price ?? "—"} · notional={usd(ord.indicative_notional_usd)}{ord.reduce_only ? " · reduce_only" : ""}
                </li>)}
              </ul>}
            </div>)}
          </div> : <p className="text-sm text-ink-secondary">{t("trading.empty")}</p>}
        </>}
      </section>

      {account && <form onSubmit={(event) => void saveLimits(event)} className={SECTION}>
        <h3 className="font-semibold text-ink">{tr("US_EQUITY Account Risk Limits", "美股账户风控参数", "美股帳戶風控參數")}</h3>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">max_leverage<input name="max_leverage" type="number" min="1" max="100" defaultValue="1" className={CONTROL} required /></label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">margin_per_entry<input name="margin_per_entry" type="number" step="any" min="0.01" max="1" defaultValue="0.1" className={CONTROL} required /></label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">margin_total<input name="margin_total" type="number" step="any" min="0.01" max="1" defaultValue="0.5" className={CONTROL} required /></label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">entry_deviation<input name="entry_deviation" type="number" step="any" min="0.0001" max="0.01" defaultValue="0.005" className={CONTROL} required /></label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">stop_min<input name="stop_min" type="number" step="any" min="0.0001" max="0.1" defaultValue="0.005" className={CONTROL} required /></label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">take_profit_min<input name="take_profit_min" type="number" step="any" min="0.0001" max="0.5" defaultValue="0.01" className={CONTROL} required /></label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">stop_risk<input name="stop_risk" type="number" step="any" min="0.0001" max="0.1" defaultValue="0.01" className={CONTROL} required /></label>
        </div>
        <button type="submit" className={`${CONTROL} hover:bg-raised`} disabled={busy}>{t("quant.settingsSave")}</button>
      </form>}
    </>}
  </section>;
}

function EquityReviewCard({ review, error, loading, onClose }: {
  review?: QuantEquityReview;
  error?: string;
  loading: boolean;
  onClose?: () => void;
}) {
  const { tr, usd, time } = useFormatters();
  return <div className="space-y-2 rounded-lg border border-hairline bg-card p-3 text-xs">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong className="text-ink">{tr("Shadow Plan Review & Reflection Evidence", "影子计划结算复盘与反思证据", "影子計畫結算復盤與反思證據")}</strong>
      {onClose && <button type="button" className="underline text-ink-secondary hover:text-ink" onClick={onClose}>{tr("Close", "关闭", "關閉")}</button>}
    </div>
    {error && <p role="alert" className="text-danger">{error}</p>}
    {loading && <p role="status" className="text-ink-secondary">{t("trading.loading")}</p>}
    {review && <>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div><dt className="text-ink-secondary">{t("trading.state")}</dt><dd translate="no">{review.state} · {review.status}</dd></div>
        <div><dt className="text-ink-secondary">{tr("Funding Status", "资金费核验", "資金費核驗")}</dt><dd translate="no">{review.funding_status ?? "—"}</dd></div>
        <div><dt className="text-ink-secondary">{tr("Simulated Net PnL", "模拟净收益", "模擬淨收益")}</dt><dd>{usd(review.net_pnl_usd)}</dd></div>
        <div><dt className="text-ink-secondary">{tr("Closed / Exit", "平仓与原因", "平倉與原因")}</dt><dd>{time(review.closed_at)} · {review.exit_reason ?? "—"}</dd></div>
      </dl>
      <p className="text-ink-secondary" translate="no">
        {review.interpretation} · performance_eligible=false · memory_write_authorized=false · hash={review.evidence_hash.slice(0, 16)}…
      </p>
      <details>
        <summary className="cursor-pointer text-ink-secondary">{tr("Fills, Funding Receipts & Reflection Events", "成交、资金费单据与反思事件明细", "成交、資金費單據與反思事件明細")} ({review.events.length})</summary>
        <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded border border-hairline p-2">{JSON.stringify({
          fills: review.fills, funding_receipts: review.funding_receipts, attribution: review.attribution, events: review.events,
        }, null, 2)}</pre>
      </details>
    </>}
  </div>;
}

export function UsEquityAttributionWorkspace() {
  const { tr, time } = useFormatters();
  const [accountId, setAccountId] = useState("");
  const [selectedPlanId, setSelectedPlanId] = useState("");
  const [revision, refresh] = useState(0);

  const accountsQuery = useQuantQuery<{ accounts: QuantAccount[] }>("/api/quant/accounts?market_type=US_EQUITY", revision, ACCOUNTS);
  const accounts = accountsQuery?.data?.accounts ?? [];
  const account = accounts.find((item) => String(item.id) === accountId) ?? accounts[0];
  const portfolioQuery = useQuantQuery<QuantEquityShadowPortfolio>(
    account ? `/api/quant/trading/equity-portfolio?market_type=US_EQUITY&account_id=${account.id}` : null,
    revision, PORTFOLIO_LISTS,
  );
  const plans = portfolioQuery?.data?.orders ?? [];
  const activePlanId = selectedPlanId || plans[0]?.id || "";
  const reviewQuery = useQuantQuery<QuantEquityReview>(
    account && activePlanId
      ? `/api/quant/trading/equity-review?account_id=${account.id}&plan_id=${activePlanId}`
      : null,
    revision, REVIEW_LISTS,
  );

  return <section className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-ink">{t("trading.attribution")}</h2>
        <span className="rounded-md border border-hairline bg-raised px-2 py-0.5 text-xs font-medium text-ink" translate="no">US_EQUITY · SHADOW</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label={t("quant.account")} className={CONTROL} value={account?.id ?? ""} disabled={!account}
          onChange={(event) => { setAccountId(event.target.value); setSelectedPlanId(""); }}>
          {!account && <option value="">—</option>}
          {accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        <button type="button" onClick={() => refresh((n) => n + 1)} className={`${CONTROL} inline-flex items-center gap-2 hover:bg-raised`}>
          <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
        </button>
      </div>
    </div>
    <ShadowGuardBanner tr={tr} />
    {(accountsQuery?.error || portfolioQuery?.error) && (
      <p role="alert" className="text-sm text-danger">{accountsQuery?.error || portfolioQuery?.error}</p>
    )}
    <section className={SECTION}>
      <h3 className="font-semibold text-ink">{tr("Shadow Plans for Attribution & Reflection", "影子计划归因与复盘列表", "影子計畫歸因與復盤列表")} ({plans.length})</h3>
      {plans.length ? <div className="flex flex-wrap gap-2">
        {plans.map((plan) => <button key={plan.id} type="button" aria-pressed={activePlanId === plan.id}
          onClick={() => setSelectedPlanId(plan.id)}
          className={`${CONTROL} text-xs hover:bg-raised aria-pressed:border-focus aria-pressed:bg-raised`} translate="no">
          {plan.instrument_id} · {plan.state} · {time(plan.created_at)}
        </button>)}
      </div> : <p className="text-sm text-ink-secondary">{t("trading.empty")}</p>}
      {activePlanId && <EquityReviewCard review={reviewQuery?.data} error={reviewQuery?.error} loading={!reviewQuery} />}
    </section>
  </section>;
}

export function UsEquityExchangesWorkspace() {
  const { tr } = useFormatters();
  const [revision, refresh] = useState(0);
  const catalogQuery = useQuantQuery<QuantInstrumentCatalog>(
    "/api/quant/market/instruments?market_type=US_EQUITY", revision, INSTRUMENTS,
  );
  const instruments = catalogQuery?.data?.instruments ?? [];

  return <section className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-ink">{t("trading.exchanges")}</h2>
        <span className="rounded-md border border-hairline bg-raised px-2 py-0.5 text-xs font-medium text-ink" translate="no">US_EQUITY</span>
      </div>
      <button type="button" onClick={() => refresh((n) => n + 1)} className={`${CONTROL} inline-flex items-center gap-2 hover:bg-raised`}>
        <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
      </button>
    </div>
    <ShadowGuardBanner tr={tr} />
    {catalogQuery?.error && <p role="alert" className="text-sm text-danger">{catalogQuery.error}</p>}
    <section className={SECTION}>
      <div className="space-y-1">
        <h3 className="font-semibold text-ink">{tr("Verified Venue & Product Capabilities (Read-Only)", "已核实场所与产品能力目录（只读）", "已核實場所與產品能力目錄（唯讀）")}</h3>
        <p className="text-xs text-ink-secondary">
          {tr("V1.3: each underlying shares one canonical 1m K-line & money-flow source, while each execution venue below retains independent native quote, funding, precision, and execution status.",
            "V1.3：每个底层标的共用唯一基准 1m K 线与资金流源，下表各执行场所保持独立的原生报价、资金费、精度与执行状态。",
            "V1.3：每個底層標的共用唯一基準 1m K 線與資金流源，下表各執行場所保持獨立的原生報價、資金費、精度與執行狀態。")}
        </p>
      </div>
      {instruments.length ? <div className="overflow-x-auto"><table className="w-full text-sm">
        <thead className="border-y border-hairline text-ink-secondary"><tr>
          <th className="p-2 text-start">{t("quant.venue")}</th>
          <th className="p-2 text-start">{t("quant.usEquity.productType")}</th>
          <th className="p-2 text-start">{t("quant.symbol")}</th>
          <th className="p-2 text-start">{t("quant.usEquity.underlying")}</th>
          <th className="p-2 text-start">{tr("Canonical Baseline", "单基准映射", "單基準映射")}</th>
          <th className="p-2 text-start">{t("quant.usEquity.dataStatus")}</th>
          <th className="p-2 text-start">{t("quant.usEquity.executionStatus")}</th>
        </tr></thead>
        <tbody className="divide-y divide-hairline">{instruments.map((item) => <tr key={item.instrument_id}>
          <td className="p-2" translate="no">{item.venue}{item.dex ? ` (${item.dex})` : ""}</td>
          <td className="p-2 text-xs" translate="no">{item.instrument_type}</td>
          <td className="p-2 font-medium" translate="no">{item.venue_symbol}</td>
          <td className="p-2 text-xs" translate="no">{item.underlying_id ?? "—"}</td>
          <td className="p-2 text-xs" translate="no">
            {item.baseline ? `${item.baseline.venue}:${item.baseline.venue_symbol} (v${item.baseline.version})` : t("quant.usEquity.statusUnavailable")}
          </td>
          <td className="p-2 text-xs" translate="no">{item.data_status}</td>
          <td className="p-2 text-xs" translate="no">{item.execution_status}</td>
        </tr>)}</tbody>
      </table></div> : <p className="text-sm text-ink-secondary">{catalogQuery ? t("quant.usEquity.noInstruments") : t("quant.loading")}</p>}
    </section>
  </section>;
}
