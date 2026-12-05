import { useState, type FormEvent } from "react";
import { RotateCw } from "lucide-react";
import {
  QUANT_SOURCES, type QuantAccount, type QuantInstrumentCatalog, type QuantSource,
} from "../../../shared/quant-market";
import type {
  QuantEquityReview, QuantEquityShadowPortfolio, QuantMarketCapitalObservation, QuantMarketRisk, TradingConnection,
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
  const native = (value: string | number | null | undefined, currency?: string | null) => {
    if (value == null || !Number.isFinite(Number(value))) return "—";
    const formatted = new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(Number(value));
    return currency ? `${formatted} ${currency}` : formatted;
  };
  const time = (value: number | string | null | undefined) => {
    if (value == null) return "—";
    const date = new Date(typeof value === "number" ? (value > 1e12 ? value : value * 1_000) : value);
    return Number.isFinite(date.getTime())
      ? new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(date)
      : "—";
  };
  return { tr, num, usd, native, time };
}

function ShadowGuardBanner({ tr, mode }: { tr: (en: string, zh: string, tw?: string) => string; mode?: string }) {
  const effectiveMode = mode || "SHADOW";
  const isLive = effectiveMode === "LIVE" || effectiveMode === "AUTO_LIVE";
  return <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-hairline bg-card px-4 py-2.5 text-xs text-ink-secondary">
    <span><strong className="text-ink" translate="no">{effectiveMode}</strong> · {t("quant.usEquity.shadowDefaultNotice")}</span>
    <span>{isLive ? tr("Live mode active", "实盘模式已启用", "實盤模式已啟用") : tr("Live trading disabled by default", "实盘默认关闭", "實盤預設關閉")}</span>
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
        <span className="rounded-md border border-hairline bg-card px-2 py-0.5 text-xs text-ink-secondary" translate="no">{data?.currency ?? "USD"} · {data?.execution_mode ?? "SHADOW"}</span>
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
    <ShadowGuardBanner tr={tr} mode={data?.execution_mode} />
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
          <div>
            <dt className="text-xs text-ink-secondary">{tr("Funding Accounting As Of", "资金费记账截止", "資金費記帳截止")}</dt>
            <dd className="font-medium">{data.funding_accounting_as_of != null ? time(data.funding_accounting_as_of) : t("quant.usEquity.statusUnavailable")}</dd>
          </div>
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
            <td className="p-2 text-xs" translate="no">{order.instrument_type} · {data.execution_mode}</td>
            <td className="p-2 text-xs" translate="no">{order.state} (r{order.revision})</td>
            <td className="p-2 text-xs text-ink-secondary" translate="no">
              <div>
                {order.funding_status ?? "—"}
                {order.funding_verified_through != null ? ` (<= ${time(order.funding_verified_through)})` : ""}
                {order.funding_evidence_as_of != null ? ` · ev@${time(order.funding_evidence_as_of)}` : ""}
              </div>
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
        {data.reservations.length > 0 && <div className="border-t border-hairline pt-3 space-y-2">
          <h4 className="text-xs font-semibold text-ink">{tr("Active Margin Reservations", "冻结保证金预留明细", "凍結保證金預留明細")} ({data.reservations.length})</h4>
          <div className="overflow-x-auto"><table className="w-full text-xs tabular-nums">
            <thead className="border-y border-hairline text-ink-secondary"><tr>
              <th className="p-1.5 text-start">{t("quant.symbol")}</th>
              <th className="p-1.5 text-end">{t("trading.quantity")}</th>
              <th className="p-1.5 text-end">{tr("Reference Price", "参考价", "參考價")}</th>
              <th className="p-1.5 text-end">{tr("Reserved Margin (USD)", "预留保证金 (USD)", "預留保證金 (USD)")}</th>
              <th className="p-1.5 text-end">{tr("Fee Reserve (USD)", "手续费预留 (USD)", "手續費預留 (USD)")}</th>
            </tr></thead>
            <tbody className="divide-y divide-hairline">{data.reservations.map((res) => <tr key={res.plan_id}>
              <td className="p-1.5 font-medium" translate="no">{res.instrument_id}</td>
              <td className="p-1.5 text-end">{num(res.quantity)}</td>
              <td className="p-1.5 text-end">{usd(res.reference_price)}</td>
              <td className="p-1.5 text-end">{usd(res.margin)}</td>
              <td className="p-1.5 text-end">{usd(res.fee_reserve_usd)}</td>
            </tr>)}</tbody>
          </table></div>
        </div>}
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
    <ShadowGuardBanner tr={tr} mode="SHADOW" />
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
  const { tr, num, usd, native, time } = useFormatters();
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
    <ShadowGuardBanner tr={tr} mode={risk?.accounts.find((a) => account && a.account_id === account.id)?.execution_mode} />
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
              {group.venue}: accounts [{group.account_ids.join(", ")}] · markets [{group.markets.join(", ")}]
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
            <td className="p-2 text-xs" translate="no">{row.execution_mode}</td>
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
          {tr("Separate from shadow equity; shared collateral and native balances are not summed across venues.",
            "独立于影子权益，共享抵押品与原生余额不跨场所求和。",
            "獨立於影子權益，共享抵押品與原生餘額不跨場所求和。")}
        </p>
        {capitalQuery?.error && <p role="alert" className="text-sm text-danger">{capitalQuery.error}</p>}
        {showCapital && !capitalQuery && <p role="status" className="text-sm text-ink-secondary">{t("trading.loading")}</p>}
        {capital && <>
          {capital.observed_physical_capital && <div className="space-y-2.5 rounded-lg border border-hairline p-3 text-xs">
            <p className="font-medium text-ink">
              {tr("Observed Physical Capital Subtotals (Non-Additive Across Venues)",
                "已观察真实资金小计（不跨场所求和，未确认不填零）",
                "已觀察真實資金小計（不跨場所求和，未確認不填零）")}
              {" · "}<span translate="no">{capital.observed_physical_capital.status}</span>
            </p>
            <dl className="grid grid-cols-2 gap-3 tabular-nums sm:grid-cols-3 lg:grid-cols-6">
              <div><dt className="text-ink-secondary">{tr("PAPI Collateral-Adjusted Equity (USD)", "PAPI 抵押调整权益小计 (USD)", "PAPI 抵押調整權益小計 (USD)")}</dt>
                <dd className="font-medium text-ink">{usd(capital.observed_physical_capital.observed_collateral_adjusted_equity_usd)}</dd></div>
              <div><dt className="text-ink-secondary">{tr("Independent Standard DEX Equity (USD)", "独立标准 DEX 权益小计 (USD)", "獨立標準 DEX 權益小計 (USD)")}</dt>
                <dd className="font-medium text-ink">{usd(capital.observed_physical_capital.observed_standard_dex_equity_usd)}</dd></div>
              <div><dt className="text-ink-secondary">{tr("Observed Available Subtotal (USD)", "已观察可用余额小计 (USD)", "已觀察可用餘額小計 (USD)")}</dt>
                <dd className="font-medium text-ink">{usd(capital.observed_physical_capital.observed_available_usd)}</dd></div>
              <div><dt className="text-ink-secondary">{tr("Observed Initial Margin (USD)", "已观察初始保证金 (USD)", "已觀察初始保證金 (USD)")}</dt>
                <dd className="font-medium text-ink">{usd(capital.observed_physical_capital.observed_initial_margin_usd)}</dd></div>
              <div><dt className="text-ink-secondary">{tr("Executable Budget (USD)", "可执行总预算 (USD)", "可執行總預算 (USD)")}</dt>
                <dd className="font-medium text-ink">{usd(capital.observed_physical_capital.available_usd)}</dd></div>
              <div><dt className="text-ink-secondary">{tr("Scopes (Valued / Unvalued / Avail)", "身份统计（估值 / 未估值 / 可用）", "身分統計（估值 / 未估值 / 可用）")}</dt>
                <dd>
                  {capital.observed_physical_capital.valued_identity_scopes} / {capital.observed_physical_capital.unvalued_identity_scopes} / {capital.observed_physical_capital.available_identity_scopes != null ? capital.observed_physical_capital.available_identity_scopes : "—"}
                </dd></div>
            </dl>
            {capital.observed_physical_capital.observed_standard_dex_balances && capital.observed_physical_capital.observed_standard_dex_balances.length > 0 && (
              <div className="overflow-x-auto pt-1">
                <table className="w-full text-xs tabular-nums">
                  <thead className="border-y border-hairline text-ink-secondary"><tr>
                    <th className="p-1.5 text-start">{tr("Independent DEX", "独立 DEX", "獨立 DEX")}</th>
                    <th className="p-1.5 text-start">{tr("Accounts", "关联账户", "關聯帳戶")}</th>
                    <th className="p-1.5 text-end">{tr("Equity (USD)", "权益 (USD)", "權益 (USD)")}</th>
                    <th className="p-1.5 text-end">{tr("Margin (USD)", "占用保证金 (USD)", "佔用保證金 (USD)")}</th>
                    <th className="p-1.5 text-end">{tr("Available (USD)", "可用余额 (USD)", "可用餘額 (USD)")}</th>
                    <th className="p-1.5 text-start">{tr("FX / Observed At", "汇率 / 观测时间", "匯率 / 觀測時間")}</th>
                  </tr></thead>
                  <tbody className="divide-y divide-hairline">
                    {capital.observed_physical_capital.observed_standard_dex_balances.map((row, idx) => <tr key={`${row.dex}-${idx}`}>
                      <td className="p-1.5 font-medium" translate="no">{row.dex}</td>
                      <td className="p-1.5 text-ink-secondary" translate="no">[{row.account_ids.join(", ")}]</td>
                      <td className="p-1.5 text-end">{usd(row.equity_usd)}</td>
                      <td className="p-1.5 text-end">{usd(row.margin_usd)}</td>
                      <td className="p-1.5 text-end">{usd(row.available_usd)}</td>
                      <td className="p-1.5 text-ink-secondary">{time(row.fx_observed_at)} · {time(row.observed_at)}</td>
                    </tr>)}
                  </tbody>
                </table>
              </div>
            )}
            {capital.observed_physical_capital.observed_shared_token_balances && capital.observed_physical_capital.observed_shared_token_balances.length > 0 && (
              <div className="overflow-x-auto pt-1">
                <table className="w-full text-xs tabular-nums">
                  <thead className="border-y border-hairline text-ink-secondary"><tr>
                    <th className="p-1.5 text-start">{tr("Shared Token Collateral", "共享代币抵押品（去重）", "共享代幣抵押品（去重）")}</th>
                    <th className="p-1.5 text-start">{tr("Mode / Accounts", "模式 / 关联账户", "模式 / 關聯帳戶")}</th>
                    <th className="p-1.5 text-end">{tr("Total (USD)", "总价值 (USD)", "總價值 (USD)")}</th>
                    <th className="p-1.5 text-end">{tr("Held (USD)", "冻结 (USD)", "凍結 (USD)")}</th>
                    <th className="p-1.5 text-start">{tr("FX / Observed At", "汇率 / 观测时间", "匯率 / 觀測時間")}</th>
                  </tr></thead>
                  <tbody className="divide-y divide-hairline">
                    {capital.observed_physical_capital.observed_shared_token_balances.map((row, idx) => <tr key={`${row.coin}-${row.token}-${idx}`}>
                      <td className="p-1.5 font-medium" translate="no">{row.coin} (#{row.token})</td>
                      <td className="p-1.5 text-ink-secondary" translate="no">{row.mode} · [{row.account_ids.join(", ")}]</td>
                      <td className="p-1.5 text-end">{usd(row.total_usd)}</td>
                      <td className="p-1.5 text-end">{usd(row.held_usd)}</td>
                      <td className="p-1.5 text-ink-secondary">{time(row.fx_observed_at)} · {time(row.observed_at)}</td>
                    </tr>)}
                  </tbody>
                </table>
              </div>
            )}
          </div>}
          {capital.observed_equity_exposure && <div className="space-y-2 rounded-lg border border-hairline p-3 text-xs">
            <p className="font-medium text-ink">
              {tr("Observed Equity Exposure (Positions & Limit Orders Separate)",
                "已观察美股名义敞口（持仓与普通限价委托分列）",
                "已觀察美股名義敞口（持倉與普通限價委託分列）")}
              {" · "}<span translate="no">{capital.observed_equity_exposure.status}</span>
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
            {capital.observed_equity_exposure.by_market && capital.observed_equity_exposure.by_market.length > 0 && <div className="overflow-x-auto pt-1">
              <table className="w-full text-xs tabular-nums">
                <thead className="border-y border-hairline text-ink-secondary"><tr>
                  <th className="p-1.5 text-start">{t("quant.marketScope")}</th>
                  <th className="p-1.5 text-end">{tr("Positions (Valued/Total)", "持仓（估值/总数）", "持倉（估值/總數）")}</th>
                  <th className="p-1.5 text-end">{tr("Position Gross (USD)", "持仓毛名义 (USD)", "持倉毛名義 (USD)")}</th>
                  <th className="p-1.5 text-end">{tr("Limit Orders (Valued/Total)", "普通限价单（估值/总数）", "普通限價單（估值/總數）")}</th>
                  <th className="p-1.5 text-end">{tr("Limit Order Notional (USD)", "限价委托名义 (USD)", "限價委託名義 (USD)")}</th>
                </tr></thead>
                <tbody className="divide-y divide-hairline">
                  {capital.observed_equity_exposure.by_market.map((row) => <tr key={row.market_type}>
                    <td className="p-1.5 font-medium" translate="no">{row.market_type}</td>
                    <td className="p-1.5 text-end">{row.valued_positions} / {row.position_count}</td>
                    <td className="p-1.5 text-end">{usd(row.observed_gross_usd)}</td>
                    <td className="p-1.5 text-end">{row.valued_orders} / {row.order_count}</td>
                    <td className="p-1.5 text-end">{usd(row.observed_limit_order_notional_usd)}</td>
                  </tr>)}
                </tbody>
              </table>
            </div>}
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
          {capital.identities.length ? <div className="space-y-3 text-xs">
            {capital.identities.map((id, idx) => <div key={`${id.venue}-${idx}`} className="rounded-lg border border-hairline p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-medium text-ink" translate="no">
                  {id.venue} · {id.status} · accounts [{id.account_ids.join(", ")}]
                  {id.verified_account_ids ? ` (verified [${id.verified_account_ids.join(", ")}])` : ""}
                  {" · "}markets [{id.markets.join(", ")}]
                  {id.account_status ? ` · ${id.account_status}` : ""}
                </p>
                <span className="text-[11px] text-ink-secondary">{time(id.observed_at)}</span>
              </div>
              <dl className="grid grid-cols-2 gap-2 rounded-md border border-hairline/60 bg-raised/40 p-2 text-[11px] tabular-nums sm:grid-cols-3 lg:grid-cols-5">
                <div><dt className="text-ink-secondary">{tr("Venue Equity", "交易所权益", "交易所權益")}</dt>
                  <dd className="font-medium text-ink" translate="no">{native(id.venue_reported_equity)}{id.balance_equity_semantics ? ` (${id.balance_equity_semantics})` : ""}</dd></div>
                {id.venue_reported_actual_equity != null && <div><dt className="text-ink-secondary">{tr("Actual Equity", "实际净权益", "實際淨權益")}</dt>
                  <dd className="font-medium text-ink" translate="no">{native(id.venue_reported_actual_equity)}</dd></div>}
                <div><dt className="text-ink-secondary">{tr("Venue Available", "交易所可用", "交易所可用")}</dt>
                  <dd className="font-medium text-ink" translate="no">{native(id.venue_reported_available)}</dd></div>
                <div><dt className="text-ink-secondary">{tr("Venue Margin", "占用保证金", "佔用保證金")}</dt>
                  <dd className="font-medium text-ink" translate="no">{native(id.venue_reported_margin)}</dd></div>
                {id.venue_reported_maintenance_margin != null && <div><dt className="text-ink-secondary">{tr("Maint. Margin", "维持保证金", "維持保證金")}</dt>
                  <dd className="font-medium text-ink" translate="no">{native(id.venue_reported_maintenance_margin)}</dd></div>}
              </dl>
              {id.reason && <p className="text-[11px] text-warning" translate="no">{id.reason}</p>}
              {id.collateral && <div className="space-y-0.5 text-[11px] text-ink-secondary" translate="no">
                <p>
                  collateral: mode={id.collateral.mode} · shared={String(id.collateral.shared)}{id.collateral.shared ? " (deduplicated)" : ""}
                  {id.collateral.available_usd != null ? ` · available_usd=${usd(id.collateral.available_usd)}` : ""}
                  {" · "}buckets={id.collateral.buckets.length}
                  {id.collateral.unified_risk ? ` · max_maint_ratio=${id.collateral.unified_risk.maximum_ratio ?? "—"}` : ""}
                </p>
                {id.collateral.unified_risk && id.collateral.unified_risk.by_token.length > 0 && <ul className="space-y-0.5">
                  {id.collateral.unified_risk.by_token.map((ur) => <li key={`ur-${ur.token}`}>
                    unified_risk token #{ur.token} · bal={ur.balance ?? "—"} · cross_mm={ur.cross_maintenance_margin ?? "—"} · iso_m={ur.isolated_margin ?? "—"} · ratio={ur.maintenance_ratio ?? "—"}
                  </li>)}
                </ul>}
                {id.collateral.buckets.length > 0 && <ul className="space-y-0.5">
                  {id.collateral.buckets.slice(0, 8).map((bucket, bIdx) => <li key={`${bucket.scope}-${bucket.coin ?? bucket.dex ?? bIdx}`}>
                    {bucket.scope} · {bucket.coin ?? bucket.dex ?? "—"}{bucket.token != null ? ` (#${bucket.token})` : ""} · total={bucket.total ?? "—"} · hold={bucket.hold ?? "—"} · available={bucket.available ?? "—"}
                  </li>)}
                </ul>}
              </div>}
              {id.dex_balances && id.dex_balances.length > 0 && <div className="space-y-0.5 text-[11px] text-ink-secondary" translate="no">
                <p>dex_balances ({id.dex_balances.length}):</p>
                <ul className="space-y-0.5">
                  {id.dex_balances.slice(0, 8).map((bal, dIdx) => <li key={`${bal.dex}-${dIdx}`}>
                    {bal.dex}{bal.collateral_token != null ? ` (#${bal.collateral_token})` : ""} · account_value={bal.account_value ?? "—"} · used_margin={bal.used_margin ?? "—"}
                    {bal.cross_maintenance_margin != null ? ` · cross_mm=${bal.cross_maintenance_margin}` : ""}
                    {bal.isolated_margin != null ? ` · iso_m=${bal.isolated_margin}` : ""}
                    {" · "}withdrawable={bal.withdrawable ?? "—"}
                  </li>)}
                </ul>
              </div>}
              {id.spot_balances && id.spot_balances.length > 0 && <div className="space-y-0.5 text-[11px] text-ink-secondary" translate="no">
                <p>spot_balances ({id.spot_balances.length}):</p>
                <ul className="space-y-0.5">
                  {id.spot_balances.slice(0, 8).map((sp, sIdx) => <li key={`${sp.coin}-${sIdx}`}>
                    {sp.coin}{sp.token != null ? ` (#${sp.token})` : ""} · total={sp.total ?? "—"} · hold={sp.hold ?? "—"}
                  </li>)}
                </ul>
              </div>}
              {id.positions && id.positions.length > 0 && <div className="space-y-1 pt-1">
                <p className="text-[11px] font-medium text-ink">
                  {tr("Exchange-Reported Positions (Native Currency)", "交易所实盘持仓（原币种直出）", "交易所實盤持倉（原幣種直出）")} ({id.positions.length})
                </p>
                <div className="overflow-x-auto"><table className="w-full text-[11px] tabular-nums">
                  <thead className="border-y border-hairline text-ink-secondary"><tr>
                    <th className="p-1 text-start">{t("quant.symbol")}</th>
                    <th className="p-1 text-start">{t("quant.marketScope")}</th>
                    <th className="p-1 text-end">{t("trading.quantity")}</th>
                    <th className="p-1 text-end">{t("quant.entryPrice")}</th>
                    <th className="p-1 text-end">{t("quant.markPrice")}</th>
                    <th className="p-1 text-end">{tr("Venue Unrealized PnL", "交易所未实现盈亏", "交易所未實現盈虧")}</th>
                    <th className="p-1 text-end">{tr("Venue Margin", "交易所保证金", "交易所保證金")}</th>
                    <th className="p-1 text-end">{tr("Notional", "名义敞口", "名義敞口")}</th>
                  </tr></thead>
                  <tbody className="divide-y divide-hairline">
                    {id.positions.map((pos, pIdx) => <tr key={`${pos.venue_symbol}-${pos.dex ?? ""}-${pIdx}`}>
                      <td className="p-1 font-medium" translate="no">{pos.venue_symbol}{pos.position_side ? ` (${pos.position_side})` : ""}</td>
                      <td className="p-1 text-ink-secondary" translate="no">{pos.market_type ?? "—"}</td>
                      <td className="p-1 text-end">{num(pos.quantity)}</td>
                      <td className="p-1 text-end">{num(pos.entry_price)}</td>
                      <td className="p-1 text-end">{num(pos.mark_price)}</td>
                      <td className="p-1 text-end font-medium" translate="no">{native(pos.venue_reported_unrealized_pnl, pos.pnl_currency)}</td>
                      <td className="p-1 text-end" translate="no">{native(pos.venue_reported_margin, pos.pnl_currency)}</td>
                      <td className="p-1 text-end" translate="no">{pos.gross_notional_usd != null ? usd(pos.gross_notional_usd) : native(pos.venue_reported_notional, pos.pnl_currency)}</td>
                    </tr>)}
                  </tbody>
                </table></div>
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
      {account && <UsEquityLiveMandatePanel key={account.id} accountId={account.id} onSaved={() => refresh((n) => n + 1)} />}
    </>}
  </section>;
}

function UsEquityLiveMandatePanel({ accountId, onSaved }: { accountId: number; onSaved: () => void }) {
  const { tr } = useFormatters();
  const [exchange, setExchange] = useState<QuantSource>("hyperliquid");
  const [expectedRevision, setExpectedRevision] = useState(0);
  const [enableLive, setEnableLive] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function submitMandate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setPending(true); setError(""); setNotice("");
    try {
      const reply = await api<{ revision?: number; enabled?: boolean; execution_mode?: string }>("/api/quant/trading/live-mandate", {
        method: "POST",
        body: JSON.stringify({
          account_id: accountId,
          expected_revision: expectedRevision,
          exchange,
          enabled: enableLive,
          authorization: enableLive ? "AUTO_LIVE" : "SHADOW_ONLY",
          limits: {
            max_trade_risk: Number(fields.get("max_trade_risk")),
            max_daily_loss: Number(fields.get("max_daily_loss")),
            max_drawdown: Number(fields.get("max_drawdown")),
            max_slippage: Number(fields.get("max_slippage")),
            max_positions: Number(fields.get("max_positions")),
            max_orders_per_hour: Number(fields.get("max_orders_per_hour")),
            max_consecutive_losses: Number(fields.get("max_consecutive_losses")),
            cooldown_seconds: Number(fields.get("cooldown_seconds")),
          },
        }),
      });
      if (typeof reply.revision === "number") setExpectedRevision(reply.revision);
      setEnableLive(false);
      setNotice(`${t("trading.saveMandate")}: ${reply.execution_mode ?? "SHADOW"} (rev ${reply.revision ?? expectedRevision})`);
      onSaved();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setPending(false);
    }
  }

  async function emergencyStop() {
    setPending(true); setError(""); setNotice("");
    try {
      await api("/api/quant/trading/emergency-stop", {
        method: "POST", body: JSON.stringify({ account_id: accountId }),
      });
      setEnableLive(false);
      setNotice(t("trading.emergencyStop"));
      onSaved();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setPending(false);
    }
  }

  return <form onSubmit={(event) => void submitMandate(event)} className={SECTION}>
    <div className="space-y-1">
      <h3 className="font-semibold text-ink">{tr("Account Execution Config & Real Account Switch", "账户执行配置与真实账户启用开关", "帳戶執行設定與真實帳戶啟用開關")}</h3>
      <p className="text-xs text-ink-secondary">
        {tr("Reuses account-level risk limits without a separate symbol grant list (each approved strategy selects its native instrument). Live enablement remains subject to backend account checks.",
          "复用账户级风控配置，不设独立品种授权清单（由已审批策略直接绑定原生品种）。真实账户启用受后端实盘风控门禁控制。",
          "複用帳戶級風控設定，不設獨立品種授權清單（由已審批策略直接綁定原生品種）。真實帳戶啟用受後端實盤風控門禁控制。")}
      </p>
    </div>
    <fieldset disabled={pending} className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("quant.venue")}
        <select className={CONTROL} value={exchange} onChange={(event) => setExchange(event.target.value as QuantSource)}>
          <option value="hyperliquid">Hyperliquid</option>
          <option value="binance">Binance</option>
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("trading.mandateTradeRisk")}
        <input name="max_trade_risk" type="number" min="0.000001" max="0.05" step="any" defaultValue="0.005" className={CONTROL} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("trading.dailyLossLimit")}
        <input name="max_daily_loss" type="number" min="0.000001" max="0.2" step="any" defaultValue="0.02" className={CONTROL} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("trading.drawdownLimit")}
        <input name="max_drawdown" type="number" min="0.000001" max="0.5" step="any" defaultValue="0.1" className={CONTROL} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("trading.mandateSlippage")}
        <input name="max_slippage" type="number" min="0.000001" max="0.02" step="any" defaultValue="0.002" className={CONTROL} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("trading.mandatePositions")}
        <input name="max_positions" type="number" min="1" max="20" step="1" defaultValue="2" className={CONTROL} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("trading.mandateOrderRate")}
        <input name="max_orders_per_hour" type="number" min="1" max="100" step="1" defaultValue="4" className={CONTROL} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("trading.mandateLossStreak")}
        <input name="max_consecutive_losses" type="number" min="1" max="20" step="1" defaultValue="3" className={CONTROL} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("trading.mandateCooldown")}
        <input name="cooldown_seconds" type="number" min="0" max="86400" step="1" defaultValue="3600" className={CONTROL} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Revision", "配置版本", "設定版本")}
        <input type="number" min="0" step="1" value={expectedRevision} onChange={(event) => setExpectedRevision(Number(event.target.value) || 0)} className={CONTROL} />
      </label>
    </fieldset>
    <label className="flex items-center gap-2 text-sm text-ink">
      <input type="checkbox" checked={enableLive} disabled={pending} onChange={(event) => setEnableLive(event.target.checked)} />
      {tr("Enable real account live execution (subject to backend live gate)", "启用真实账户实盘执行开关（受后端实盘门禁控制）", "啟用真實帳戶實盤執行開關（受後端實盤門禁控制）")}
    </label>
    <div className="flex flex-wrap gap-2">
      <button type="submit" className={`${CONTROL} hover:bg-raised`} disabled={pending}>{t("trading.saveMandate")}</button>
      <button type="button" className={`${CONTROL} text-danger hover:bg-raised`} disabled={pending} onClick={() => void emergencyStop()}>
        {t("trading.emergencyStop")}
      </button>
    </div>
    {notice && <p role="status" className="text-sm text-ink">{notice}</p>}
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
  </form>;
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
      <strong className="text-ink">{tr("Shadow Plan Settlement Review", "影子计划结算复盘", "影子計畫結算復盤")}</strong>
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
      <p className="text-ink-secondary" translate="no">{review.interpretation}</p>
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
    <ShadowGuardBanner tr={tr} mode={portfolioQuery?.data?.execution_mode} />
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
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionNotice, setActionNotice] = useState("");

  const catalogQuery = useQuantQuery<QuantInstrumentCatalog>(
    "/api/quant/market/instruments?market_type=US_EQUITY", revision, INSTRUMENTS,
  );
  const connectionsQuery = useQuantQuery<{ items: TradingConnection[] }>(
    "/api/quant/trading/connections", revision, VERSIONS, 60_000,
  );
  const accountsQuery = useQuantQuery<{ accounts: QuantAccount[] }>(
    "/api/quant/accounts?market_type=US_EQUITY", revision, ACCOUNTS,
  );
  const instruments = catalogQuery?.data?.instruments ?? [];
  const researchPool = catalogQuery?.data?.research_pool;
  const connections = connectionsQuery?.data?.items ?? [];
  const accounts = accountsQuery?.data?.accounts ?? [];
  const account = accounts.find((item) => String(item.id) === selectedAccountId) ?? accounts[0];

  async function toggleConnectionLink(connectionId: number, bind: boolean) {
    if (!account) return;
    setPending(true); setActionError(""); setActionNotice("");
    try {
      await api("/api/quant/trading/connection-link", {
        method: "POST",
        body: JSON.stringify({ id: connectionId, account_id: account.id, bind }),
      });
      setActionNotice(bind ? t("trading.link") : t("trading.unlink"));
      refresh((n) => n + 1);
    } catch (failure) {
      setActionError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setPending(false);
    }
  }

  async function verifyIdentity(exchange: QuantSource) {
    if (!account) return;
    setPending(true); setActionError(""); setActionNotice("");
    try {
      await api("/api/quant/trading/verify-identity", {
        method: "POST",
        body: JSON.stringify({ account_id: account.id, exchange }),
      });
      setActionNotice(`${exchange}: ${t("trading.identityVerified")}`);
      refresh((n) => n + 1);
    } catch (failure) {
      setActionError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setPending(false);
    }
  }

  return <section className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-ink">{t("trading.exchanges")}</h2>
        <span className="rounded-md border border-hairline bg-raised px-2 py-0.5 text-xs font-medium text-ink" translate="no">US_EQUITY</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label={t("quant.account")} className={CONTROL} value={account?.id ?? ""} disabled={!account}
          onChange={(event) => setSelectedAccountId(event.target.value)}>
          {!account && <option value="">—</option>}
          {accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        <button type="button" onClick={() => refresh((n) => n + 1)} className={`${CONTROL} inline-flex items-center gap-2 hover:bg-raised`}>
          <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
        </button>
      </div>
    </div>
    <ShadowGuardBanner tr={tr} />
    {(catalogQuery?.error || connectionsQuery?.error || actionError) && (
      <p role="alert" className="text-sm text-danger">{actionError || catalogQuery?.error || connectionsQuery?.error}</p>
    )}
    {actionNotice && <p role="status" className="text-sm text-ink">{actionNotice}</p>}

    <section className={SECTION}>
      <div className="space-y-1">
        <h3 className="font-semibold text-ink">{tr("Shared Exchange Connections & Execution Identity", "复用交易所连接与执行身份绑定", "複用交易所連線與執行身分綁定")}</h3>
        <p className="text-xs text-ink-secondary">
          {tr("Reuses existing Hyperliquid / Binance connections for US_EQUITY accounts without creating duplicate wallets; shared collateral across markets is tracked in Risk.",
            "直接复用现有 Hyperliquid / Binance 连接供美股账户绑定与身份核验，跨市场共享抵押品自动在资金风控页去重提示。",
            "直接複用現有 Hyperliquid / Binance 連線供美股帳戶綁定與身分核驗，跨市場共享抵押品自動在資金風控頁去重提示。")}
        </p>
      </div>
      {connections.length ? <div className="overflow-x-auto"><table className="w-full text-sm">
        <thead className="border-y border-hairline text-ink-secondary"><tr>
          <th className="p-2 text-start">{t("trading.connection")}</th>
          <th className="p-2 text-start">{t("trading.source")}</th>
          <th className="p-2 text-start">{t("trading.state")}</th>
          <th className="p-2 text-start">{t("trading.boundTraders")}</th>
          <th className="p-2 text-start">{tr("US_EQUITY Binding", "美股账户绑定与核验", "美股帳戶綁定與核驗")}</th>
        </tr></thead>
        <tbody className="divide-y divide-hairline">{connections.map((conn) => {
          const isBound = Boolean(account && conn.bound_traders.some((trader) => trader.id === account.id));
          return <tr key={conn.id}>
            <td className="p-2 font-medium">{conn.name}</td>
            <td className="p-2 text-xs" translate="no">{conn.exchange} · {conn.environment}</td>
            <td className="p-2 text-xs">{conn.is_active ? t("trading.enabled") : t("trading.disabled")}</td>
            <td className="p-2 text-xs text-ink-secondary">
              {conn.bound_traders.length ? conn.bound_traders.map((trader) =>
                `${trader.name}${trader.market_type ? ` (${trader.market_type})` : ""}`,
              ).join(", ") : "—"}
            </td>
            <td className="p-2"><div className="flex flex-wrap gap-1.5">
              {account && conn.is_active && <button type="button" disabled={pending}
                className={`${CONTROL} !min-h-8 px-2 text-xs hover:bg-raised`}
                onClick={() => void toggleConnectionLink(conn.id, !isBound)}>
                {isBound ? t("trading.unlink") : t("trading.link")}
              </button>}
              {account && isBound && <button type="button" disabled={pending}
                className={`${CONTROL} !min-h-8 px-2 text-xs hover:bg-raised`}
                onClick={() => void verifyIdentity(conn.exchange)}>
                {t("trading.verifyIdentity")}
              </button>}
            </div></td>
          </tr>;
        })}</tbody>
      </table></div> : <p className="text-sm text-ink-secondary">{connectionsQuery ? t("trading.empty") : t("quant.loading")}</p>}
    </section>

    <section className={SECTION}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-1">
          <h3 className="font-semibold text-ink">{tr("Verified Venue & Product Capabilities (Read-Only)", "已核实场所与产品能力目录（只读）", "已核實場所與產品能力目錄（唯讀）")}</h3>
          <p className="text-xs text-ink-secondary">
            {tr("Each underlying shares one canonical 1m K-line & flow source; each execution venue keeps independent native quotes, funding, precision, and execution status.",
              "每个底层标的共用唯一基准 1m K 线与资金流源，各执行场所保持独立的原生报价、资金费、精度与执行状态。",
              "每個底層標的共用唯一基準 1m K 線與資金流源，各執行場所保持獨立的原生報價、資金費、精度與執行狀態。")}
          </p>
        </div>
        {researchPool && <span className="rounded-md border border-hairline bg-card px-2.5 py-1 text-xs text-ink-secondary tabular-nums">
          {tr("Research Pool", "动态研究池", "動態研究池")}: <strong className="text-ink">{researchPool.baselines.length}</strong>
        </span>}
      </div>
      {instruments.length ? <div className="overflow-x-auto"><table className="w-full text-sm">
        <thead className="border-y border-hairline text-ink-secondary"><tr>
          <th className="p-2 text-start">{t("quant.venue")}</th>
          <th className="p-2 text-start">{t("quant.usEquity.productType")}</th>
          <th className="p-2 text-start">{t("quant.symbol")}</th>
          <th className="p-2 text-start">{t("quant.usEquity.underlying")}</th>
          <th className="p-2 text-start">{tr("Canonical Baseline", "单基准映射", "單基準映射")}</th>
          <th className="p-2 text-start">{tr("Research Pool", "研究池", "研究池")}</th>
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
          <td className="p-2 text-xs text-ink-secondary">
            {item.research_eligible === true ? tr("Eligible", "入选", "入選") : item.research_eligible === false ? "—" : t("quant.usEquity.statusUnavailable")}
          </td>
          <td className="p-2 text-xs" translate="no">{item.data_status}</td>
          <td className="p-2 text-xs" translate="no">{item.execution_status}</td>
        </tr>)}</tbody>
      </table></div> : <p className="text-sm text-ink-secondary">{catalogQuery ? t("quant.usEquity.noInstruments") : t("quant.loading")}</p>}
    </section>
  </section>;
}
