import { useState, type FormEvent } from "react";
import { RotateCw } from "lucide-react";
import {
  type QuantAccount, type QuantInstrumentCatalog, type QuantSource,
} from "../../../shared/quant-market";
import type {
  QuantEquityReview, QuantMarketCapitalObservation, QuantMarketRisk, TradingConnection,
} from "../../../shared/quant-trading";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { ConnectionEditor } from "./TradingWorkspaces";
import { QuantPagination } from "./quant-ui";

const CONTROL = "min-h-10 rounded-lg border border-hairline bg-control px-3 py-1.5 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60";
const SECTION = "space-y-3 rounded-xl border border-hairline bg-control/60 p-4";
const ACCOUNTS = ["accounts"] as const;
const NO_LISTS = [] as const;
type EquityRiskSettings = {
  limits: Record<string, number>;
  mandate: { exchange: QuantSource; revision: number; enabled: boolean; limits: Record<string, number> } | null;
};
const INSTRUMENTS = ["instruments"] as const;
const HISTORY_LISTS = ["orders"] as const;
const RISK_LISTS = ["accounts", "shared_collateral"] as const;
const CAPITAL_LISTS = ["identities"] as const;
const REVIEW_LISTS = ["fills", "funding_receipts", "events"] as const;
const VERSIONS = ["items"] as const;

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

export function UsEquityPortfolioWorkspace() {
  const { tr, num, usd, native, time } = useFormatters();
  const [accountId, setAccountId] = useState("");
  const [revision, refresh] = useState(0);
  const accountsQuery = useQuantQuery<{ accounts: QuantAccount[] }>("/api/quant/accounts?market_type=US_EQUITY", revision, ACCOUNTS);
  const accounts = accountsQuery?.data?.accounts ?? [];
  const account = accounts.find((item) => String(item.id) === accountId) ?? accounts[0];
  const capitalQuery = useQuantQuery<QuantMarketCapitalObservation>(
    account ? "/api/quant/trading/market-capital?account_id=" + account.id : null, revision, CAPITAL_LISTS, 60_000,
  );
  const capital = capitalQuery?.data;
  const totals = capital?.observed_physical_capital;
  const positions = account && capital ? capital.identities.flatMap((identity) => identity.verified_account_ids?.includes(account.id)
    ? (identity.positions ?? []).filter((position) => position.market_type === "US_EQUITY") : []) : [];

  return <section className="w-full space-y-3">
    <div className="qx-card flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
      <h2 className="text-lg font-semibold text-ink">{tr("Data Dashboard", "数据看板", "數據看板")}</h2>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label={t("quant.account")} className={CONTROL} value={account?.id ?? ""} disabled={!account}
          onChange={(event) => setAccountId(event.target.value)}>
          {!account && <option value="">—</option>}
          {accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        <button type="button" onClick={() => refresh((n) => n + 1)} className={CONTROL + " inline-flex items-center gap-2 hover:bg-raised"}>
          <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
        </button>
      </div>
    </div>
    {(accountsQuery?.error || capitalQuery?.error) &&
      <p role="alert" className="text-sm text-danger">{accountsQuery?.error || capitalQuery?.error}</p>}
    {account && !capitalQuery && <p role="status" className="text-sm text-ink-secondary">{t("trading.loading")}</p>}
    {accountsQuery?.data && !account && <p className="text-sm text-ink-secondary">{t("quant.noAccounts")}</p>}
    {capital && <>
      <section className={SECTION}>
        <h3 className="font-semibold">{tr("Observed exchange balances", "交易所已观察资金", "交易所已觀察資金")}</h3>
        <dl className="grid grid-cols-2 gap-3 text-sm tabular-nums sm:grid-cols-4">
          <div><dt>{tr("Collateral-adjusted equity", "抵押品调整后权益", "抵押品調整後權益")}</dt><dd>{usd(totals?.observed_collateral_adjusted_equity_usd)}</dd></div>
          <div><dt>{tr("Standard account equity", "独立账户权益", "獨立帳戶權益")}</dt><dd>{usd(totals?.observed_standard_dex_equity_usd)}</dd></div>
          <div><dt>{tr("Observed available", "已观察可用余额", "已觀察可用餘額")}</dt><dd>{usd(totals?.observed_available_usd)}</dd></div>
          <div><dt>{tr("Observed initial margin", "已观察初始保证金", "已觀察初始保證金")}</dt><dd>{usd(totals?.observed_initial_margin_usd)}</dd></div>
        </dl>
        <p className="text-xs text-ink-secondary">{tr("Shared collateral is counted once. Exchange coverage", "共享抵押品仅计一次。交易所覆盖状态", "共享抵押品僅計一次。交易所覆蓋狀態")} · {capital.status} · {time(capital.as_of)}</p>
      </section>
      <section className={SECTION}>
        <h3 className="font-semibold">{t("trading.positions")}</h3>
        {positions.length ? <div className="overflow-x-auto"><table className="w-full text-sm tabular-nums">
          <thead className="border-y border-hairline text-start"><tr>
            {[t("quant.symbol"), t("trading.quantity"), t("quant.markPrice"), tr("Unrealized PnL", "未实现盈亏", "未實現盈虧"),
              tr("Margin", "保证金", "保證金")].map((heading) => <th className="p-2 text-start" key={heading}>{heading}</th>)}
          </tr></thead>
          <tbody>{positions.map((position, index) => <tr key={index}>
            <td className="p-2">{position.venue} · {position.venue_symbol}</td>
            <td className="p-2">{num(position.quantity)}</td><td className="p-2">{num(position.mark_price)}</td>
            <td className="p-2">{native(position.venue_reported_unrealized_pnl, position.pnl_currency)}</td>
            <td className="p-2">{native(position.venue_reported_margin, position.pnl_currency)}</td>
          </tr>)}</tbody>
        </table></div> : <p className="text-sm text-ink-secondary">{tr("No exchange positions observed", "暂无交易所持仓观测", "暫無交易所持倉觀測")}</p>}
      </section>
      <section className={SECTION}>
        <h3 className="font-semibold">{t("trading.fills")}</h3>
        {capital.recent_fills?.length ? <div className="overflow-x-auto"><table className="w-full text-sm tabular-nums">
          <thead className="border-y border-hairline"><tr>
            {[t("quant.symbol"), t("quant.time"), t("trading.quantity"), tr("Price", "价格", "價格"), tr("Fee", "手续费", "手續費"),
              tr("Venue-reported PnL", "交易所报告盈亏", "交易所報告盈虧")].map((heading) => <th className="p-2 text-start" key={heading}>{heading}</th>)}
          </tr></thead>
          <tbody>{capital.recent_fills.map((fill) => <tr key={fill.fill_id}>
            <td className="p-2">{fill.symbol}</td><td className="p-2">{time(fill.at)}</td><td className="p-2">{num(fill.quantity)}</td>
            <td className="p-2">{num(fill.price)}</td><td className="p-2">{native(fill.fee, fill.fee_currency)}</td>
            <td className="p-2">{native(fill.venue_realized_pnl ?? fill.venue_closed_pnl, fill.pnl_currency)}</td>
          </tr>)}</tbody>
        </table></div> : <p className="text-sm text-ink-secondary">{tr("No reconciled venue fills", "暂无已对账的交易所成交", "暫無已對帳的交易所成交")}</p>}
      </section>
      <section className={SECTION}>
        <h3 className="font-semibold">{tr("Exchange funding records", "交易所资金费记录", "交易所資金費記錄")}</h3>
        {capital.recent_funding?.length ? <ul className="divide-y divide-hairline text-sm tabular-nums">
          {capital.recent_funding.map((receipt, index) => <li className="flex flex-wrap justify-between gap-2 py-2" key={index}>
            <span>{receipt.venue} · {receipt.symbol}</span>
            <span>{time(receipt.at_ms / 1000)} · {native(receipt.amount, receipt.currency)}</span>
          </li>)}
        </ul> : <p className="text-sm text-ink-secondary">{tr("No funding receipts observed", "暂无资金费回执", "暫無資金費回執")}</p>}
      </section>
    </>}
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
  const settings = useQuantQuery<EquityRiskSettings>(
    account && !globalScope ? "/api/quant/trading/risk-settings?market_type=US_EQUITY&account_id=" + account.id : null,
    revision, NO_LISTS,
  );
  const limits = settings?.data?.limits;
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

  return <section className="w-full space-y-3">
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
    {(riskQuery?.error || settings?.error || error) && <p role="alert" className="text-sm text-danger">{error || riskQuery?.error || settings?.error}</p>}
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
            <th className="p-2 text-start">{tr("Logical Equity", "逻辑账本权益", "邏輯帳本權益")}</th>
            <th className="p-2 text-start">{tr("Position Notional", "持仓名义", "持倉名義")}</th>
            <th className="p-2 text-start">{tr("Collateral / Blockers", "抵押品 / 阻断", "抵押品 / 阻斷")}</th>
          </tr></thead>
          <tbody className="divide-y divide-hairline">{risk.accounts.map((row) => <tr key={row.account_id}>
            <td className="p-2 font-medium">{row.name} (#{row.account_id})</td>
            <td className="p-2 text-xs" translate="no">{row.market_type} · {row.ledger_currency ?? "—"}</td>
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

    </>}
    {account && limits && <form key={account.id + ":" + revision} onSubmit={(event) => void saveLimits(event)} className={SECTION}>
        <h3 className="font-semibold text-ink">{tr("US_EQUITY Account Risk Limits", "美股账户风控参数", "美股帳戶風控參數")}</h3>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">max_leverage<input name="max_leverage" type="number" min="1" max="100" defaultValue={limits.max_leverage} className={CONTROL} required /></label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">margin_per_entry<input name="margin_per_entry" type="number" step="any" min="0.01" max="1" defaultValue={limits.margin_per_entry} className={CONTROL} required /></label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">margin_total<input name="margin_total" type="number" step="any" min="0.01" max="1" defaultValue={limits.margin_total} className={CONTROL} required /></label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">entry_deviation<input name="entry_deviation" type="number" step="any" min="0.0001" max="0.01" defaultValue={limits.entry_deviation} className={CONTROL} required /></label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">stop_min<input name="stop_min" type="number" step="any" min="0.0001" max="0.1" defaultValue={limits.stop_min} className={CONTROL} required /></label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">take_profit_min<input name="take_profit_min" type="number" step="any" min="0.0001" max="1" defaultValue={limits.take_profit_min} className={CONTROL} required /></label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">stop_risk<input name="stop_risk" type="number" step="any" min="0.0001" max="0.4" defaultValue={limits.stop_risk} className={CONTROL} required /></label>
        </div>
        <button type="submit" className={`${CONTROL} hover:bg-raised`} disabled={busy}>{t("quant.settingsSave")}</button>
      </form>}
    {account && settings?.data && <UsEquityLiveMandatePanel key={account.id + ":" + revision} accountId={account.id}
      mandate={settings.data.mandate} onSaved={() => refresh((n) => n + 1)} />}
  </section>;
}

function UsEquityLiveMandatePanel({ accountId, mandate, onSaved }: { accountId: number; mandate: EquityRiskSettings["mandate"]; onSaved: () => void }) {
  const { tr } = useFormatters();
  const [exchange, setExchange] = useState<QuantSource>(mandate?.exchange ?? "hyperliquid");
  const [enableLive, setEnableLive] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function submitMandate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setPending(true); setError(""); setNotice("");
    try {
      await api("/api/quant/trading/live-mandate", {
        method: "POST",
        body: JSON.stringify({
          account_id: accountId,
          expected_revision: mandate?.revision ?? 0,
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
      setEnableLive(false);
      setNotice(t("quant.settingsSaved"));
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
        <input name="max_trade_risk" type="number" min="0.000001" max="0.05" step="any" defaultValue={mandate?.limits.max_trade_risk ?? 0.005} className={CONTROL} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("trading.dailyLossLimit")}
        <input name="max_daily_loss" type="number" min="0.000001" max="0.2" step="any" defaultValue={mandate?.limits.max_daily_loss ?? 0.02} className={CONTROL} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("trading.drawdownLimit")}
        <input name="max_drawdown" type="number" min="0.000001" max="0.5" step="any" defaultValue={mandate?.limits.max_drawdown ?? 0.1} className={CONTROL} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("trading.mandateSlippage")}
        <input name="max_slippage" type="number" min="0.000001" max="0.02" step="any" defaultValue={mandate?.limits.max_slippage ?? 0.002} className={CONTROL} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("trading.mandatePositions")}
        <input name="max_positions" type="number" min="1" max="20" step="1" defaultValue={mandate?.limits.max_positions ?? 2} className={CONTROL} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("trading.mandateOrderRate")}
        <input name="max_orders_per_hour" type="number" min="1" max="100" step="1" defaultValue={mandate?.limits.max_orders_per_hour ?? 4} className={CONTROL} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("trading.mandateLossStreak")}
        <input name="max_consecutive_losses" type="number" min="1" max="20" step="1" defaultValue={mandate?.limits.max_consecutive_losses ?? 3} className={CONTROL} required />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("trading.mandateCooldown")}
        <input name="cooldown_seconds" type="number" min="0" max="86400" step="1" defaultValue={mandate?.limits.cooldown_seconds ?? 3600} className={CONTROL} required />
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
  const portfolioQuery = useQuantQuery<{orders: Array<{ id: string; state: string; instrument_id: string; created_at: number | null }>}>(
    account ? `/api/quant/trading/equity-portfolio?market_type=US_EQUITY&account_id=${account.id}` : null,
    revision, HISTORY_LISTS,
  );
  const plans = portfolioQuery?.data?.orders ?? [];
  const activePlanId = plans.find((plan) => plan.id === selectedPlanId)?.id ?? plans[0]?.id ?? "";
  const reviewQuery = useQuantQuery<QuantEquityReview>(
    account && activePlanId
      ? `/api/quant/trading/equity-review?account_id=${account.id}&plan_id=${activePlanId}`
      : null,
    revision, REVIEW_LISTS,
  );

  return <section className="w-full space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold text-ink">{t("trading.attribution")}</h2>
        <span className="rounded-md border border-hairline bg-raised px-2 py-0.5 text-xs font-medium text-ink" translate="no">US_EQUITY</span>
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
    {(accountsQuery?.error || portfolioQuery?.error) && (
      <p role="alert" className="text-sm text-danger">{accountsQuery?.error || portfolioQuery?.error}</p>
    )}
    <section className={SECTION}>
      <h3 className="font-semibold text-ink">{tr("Historical research records", "历史复盘记录", "歷史復盤記錄")} ({plans.length})</h3>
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
  const [editConnection, setEditConnection] = useState<number | "new">();
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionNotice, setActionNotice] = useState("");
  const [instPage, setInstPage] = useState(0);
  const [instPageSize, setInstPageSize] = useState(10);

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

  return <section className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold text-ink">{t("trading.exchanges")}</h2>
        <span className="rounded-md border border-accent-border/40 bg-raised px-2 py-0.5 text-xs font-medium text-accent-text" translate="no">US_EQUITY</span>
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
      <button type="button" className={CONTROL} onClick={() => setEditConnection("new")}>
        {tr("Add exchange connection", "添加交易所连接", "新增交易所連線")}
      </button>
      {editConnection !== undefined && <ConnectionEditor key={editConnection}
        connection={connections.find((connection) => connection.id === editConnection)} preferredSource=""
        onSaved={() => { setEditConnection(undefined); refresh((n) => n + 1); }} />}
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
            <td className="p-2 font-medium"><button type="button" className="underline" onClick={() => setEditConnection(conn.id)}>{conn.name}</button></td>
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
      {instruments.length ? (() => {
        const safePage = Math.min(instPage, Math.max(0, Math.ceil(instruments.length / instPageSize) - 1));
        const paged = instruments.slice(safePage * instPageSize, (safePage + 1) * instPageSize);
        return (
          <div className="overflow-hidden rounded-md border border-hairline/60">
            <div className="max-h-[46vh] overflow-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0 z-10 border-b border-hairline bg-panel text-ink-secondary"><tr>
                  <th className="p-2 text-start">{t("quant.venue")}</th>
                  <th className="p-2 text-start">{t("quant.usEquity.productType")}</th>
                  <th className="p-2 text-start">{t("quant.symbol")}</th>
                  <th className="p-2 text-start">{t("quant.usEquity.underlying")}</th>
                  <th className="p-2 text-start">{tr("Canonical Baseline", "单基准映射", "單基準映射")}</th>
                  <th className="p-2 text-start">{tr("Research Pool", "研究池", "研究池")}</th>
                  <th className="p-2 text-start">{t("quant.usEquity.dataStatus")}</th>
                  <th className="p-2 text-start">{t("quant.usEquity.executionStatus")}</th>
                </tr></thead>
                <tbody className="divide-y divide-hairline">{paged.map((item) => <tr key={item.instrument_id} className="hover:bg-raised/50">
                  <td className="p-2" translate="no">{item.venue}{item.dex ? ` (${item.dex})` : ""}</td>
                  <td className="p-2" translate="no">{item.instrument_type}</td>
                  <td className="p-2 font-medium" translate="no">{item.venue_symbol}</td>
                  <td className="p-2" translate="no">{item.underlying_id ?? "—"}</td>
                  <td className="p-2" translate="no">
                    {item.baseline ? `${item.baseline.venue}:${item.baseline.venue_symbol} (v${item.baseline.version})` : t("quant.usEquity.statusUnavailable")}
                  </td>
                  <td className="p-2 text-ink-secondary">
                    {item.research_eligible === true ? tr("Eligible", "入选", "入選") : item.research_eligible === false ? "—" : t("quant.usEquity.statusUnavailable")}
                  </td>
                  <td className="p-2" translate="no">{item.data_status}</td>
                  <td className="p-2" translate="no">{item.execution_status}</td>
                </tr>)}</tbody>
              </table>
            </div>
            <QuantPagination
              page={safePage}
              pageSize={instPageSize}
              total={instruments.length}
              onPageChange={setInstPage}
              onPageSizeChange={(n) => { setInstPageSize(n); setInstPage(0); }}
            />
          </div>
        );
      })() : <p className="text-sm text-ink-secondary">{catalogQuery ? t("quant.usEquity.noInstruments") : t("quant.loading")}</p>}
    </section>
  </section>;
}
