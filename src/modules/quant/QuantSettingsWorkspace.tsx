import { useEffect, useState } from "react";
import {
  Activity,
  CheckCircle2,
  Database,
  FlaskConical,
  Landmark,
  Lock,
  Plus,
  RefreshCw,
  Save,
  Settings,
  Shield,
  SlidersHorizontal,
  X,
} from "lucide-react";
import type {
  QuantAccount,
  QuantInstrumentCatalog,
  QuantMarketType,
  QuantSource,
} from "../../../shared/quant-market";
import type {
  QuantMarketCapitalObservation,
  TradingConnection,
  TradingConnectionObservation,
  TradingOverview,
  TradingRisk,
} from "../../../shared/quant-trading";
import type { QuantMacroSchedule } from "../../../shared/quant-news-signals";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useQuantQuery } from "./query";
import { quantHref, readSettingsSection, type SettingsSection } from "./location";
import { ConnectionEditor, RiskWorkspace } from "./TradingWorkspaces";
import { UsEquityRiskWorkspace } from "./UsEquityTradingWorkspaces";
import { QuantResearchSettings } from "./QuantResearchSettings";
import { UsEquitySettingsWorkspace } from "./UsEquityResearchWorkspaces";
import { QuantPagination, QuantThemeAppearanceCard, QuantThemeQuickButton, qtr } from "./quant-ui";

const CONNECTIONS_LISTS = ["items"] as const;
const ACCOUNTS_LISTS = ["accounts"] as const;
const INSTRUMENTS_LISTS = ["instruments"] as const;
const CAPITAL_LISTS = ["identities"] as const;
const RISK_LISTS = ["admissions", "events", "journals", "bindings", "review_snapshots"] as const;
const NO_LISTS = [] as const;
const CONTROL =
  "min-h-8 rounded-lg border border-hairline bg-control px-2.5 text-xs text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60";

type ProbeSnapshot = TradingConnectionObservation & { latency_ms: number };

type EquityRiskSettings = {
  limits: Record<string, number>;
  mandate: { exchange: QuantSource; revision: number; enabled: boolean; limits: Record<string, number> } | null;
};

type ResearchConfigLite = {
  groups?: { resources?: Record<string, unknown> };
  python_dispatch_available?: boolean;
};

type RuntimeLite = {
  memory_source?: string;
  features?: Record<string, boolean>;
};

type ServicesHealth = {
  services?: Array<{ id: string; status: string }>;
  workers?: Array<{ id: string; status: string }>;
};

function maskIdentifier(raw?: string | null): string {
  if (!raw) return "—";
  const s = raw.trim();
  if (s.length <= 12) return s;
  return `${s.slice(0, 6)}••••${s.slice(-4)}`;
}

function fmtMoney(v: string | number | null | undefined, currency?: string | null): string {
  if (v == null || !Number.isFinite(Number(v))) return "—";
  const formatted = new Intl.NumberFormat(intlLocale(), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(v));
  if (currency && currency.toUpperCase() !== "USD" && currency.toUpperCase() !== "USDT") {
    return `${formatted} ${currency}`;
  }
  return `$${formatted}`;
}

function RiskSliderRow({
  label,
  value,
  min,
  max,
  step,
  unit,
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  disabled?: boolean;
  onChange: (next: number) => void;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,116px)_1fr_76px] items-center gap-2.5 text-xs">
      <span className="truncate text-ink-secondary" title={label}>
        {label}
      </span>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={Math.min(max, Math.max(min, value))}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
        className="h-1.5 w-full cursor-pointer accent-cyan-400 disabled:opacity-50"
      />
      <div className="flex items-center justify-end gap-1 rounded-md border border-hairline bg-control px-2 py-1 font-mono text-xs text-ink tabular-nums">
        <input
          type="number"
          aria-label={`${label} (${unit})`}
          min={min}
          max={max}
          step={step}
          value={Number.isFinite(value) ? Number(value.toFixed(step < 1 ? 1 : 0)) : min}
          disabled={disabled}
          onChange={(e) => {
            const parsed = Number(e.target.value);
            if (Number.isFinite(parsed)) onChange(parsed);
          }}
          className="w-11 bg-transparent text-end text-xs text-ink outline-none"
        />
        <span className="text-[10px] text-ink-tertiary">{unit}</span>
      </div>
    </div>
  );
}

function ConnectionBindModal({
  connection,
  preferredSource,
  accounts,
  onClose,
  onSaved,
}: {
  connection?: TradingConnection;
  preferredSource: string;
  accounts: QuantAccount[];
  onClose: () => void;
  onSaved: (id?: number) => void;
}) {
  const [accountId, setAccountId] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmRemove, setConfirmRemove] = useState(false);

  async function toggleBind(targetAccountId: number, bind: boolean) {
    if (!connection) return;
    setPending(true);
    setError("");
    setNotice("");
    try {
      await api("/api/quant/trading/connection-link", {
        method: "POST",
        body: JSON.stringify({ id: connection.id, account_id: targetAccountId, bind }),
      });
      setAccountId("");
      setNotice(bind ? t("trading.link") : t("trading.unlink"));
      onSaved(connection.id);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setPending(false);
    }
  }

  async function verifyIdentity(targetAccountId: number) {
    if (!connection) return;
    setPending(true);
    setError("");
    setNotice("");
    try {
      await api("/api/quant/trading/verify-identity", {
        method: "POST",
        body: JSON.stringify({ account_id: targetAccountId, exchange: connection.exchange }),
      });
      setNotice(`${connection.exchange}: ${t("trading.identityVerified")}`);
      onSaved(connection.id);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setPending(false);
    }
  }

  async function removeConnection() {
    if (!connection) return;
    setPending(true);
    setError("");
    try {
      await api("/api/quant/trading/connection-remove", {
        method: "POST",
        body: JSON.stringify({ id: connection.id }),
      });
      setConfirmRemove(false);
      onSaved(undefined);
      onClose();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setPending(false);
    }
  }

  const unboundAccounts = connection
    ? accounts.filter((acc) => !connection.bound_traders.some((b) => b.id === acc.id))
    : [];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      onClick={onClose}
    >
      <div
        className="qx-card flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shrink-0 flex items-center justify-between border-b border-hairline px-4 py-3">
          <h3 className="text-sm font-semibold text-ink">
            {connection
              ? `${qtr("Configure Credentials & Bindings", "配置凭证与账户绑定")} · ${connection.name}`
              : qtr("Add Exchange Connection", "新增交易所连接")}
          </h3>
          <button
            type="button"
            onClick={onClose}
            aria-label={qtr("Close", "关闭")}
            className="grid size-7 place-items-center rounded-md border border-hairline bg-control text-ink-secondary hover:bg-raised hover:text-ink"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-auto p-4">
          <ConnectionEditor
            key={connection?.id ?? `new-${preferredSource}`}
            connection={connection}
            preferredSource={preferredSource}
            onSaved={(id) => {
              onSaved(id);
              if (!connection) onClose();
            }}
          />

          {connection && (
            <div className="space-y-3 border-t border-hairline pt-3">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-semibold text-ink">{t("trading.boundTraders")}</h4>
                <button
                  type="button"
                  disabled={pending || connection.bound_traders.length > 0}
                  onClick={() => setConfirmRemove(true)}
                  className="rounded-md border border-danger/45 bg-control px-2.5 py-1 text-xs text-danger hover:bg-raised disabled:opacity-45"
                >
                  {t("trading.removeConnection")}
                </button>
              </div>

              {connection.bound_traders.length > 0 ? (
                <ul className="divide-y divide-hairline rounded-lg border border-hairline bg-control/60 px-3 text-xs">
                  {connection.bound_traders.map((trader) => (
                    <li key={`${trader.id}/${trader.role}`} className="flex flex-wrap items-center justify-between gap-2 py-2">
                      <span className="font-medium text-ink">
                        {trader.name}
                        {trader.market_type ? ` (${trader.market_type})` : ""}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={pending}
                          onClick={() => void verifyIdentity(trader.id)}
                          className="rounded border border-accent-border/45 bg-raised px-2 py-0.5 text-[11px] text-accent-text hover:bg-raised-hover"
                        >
                          {t("trading.verifyIdentity")}
                        </button>
                        {trader.role === "execution" && (
                          <button
                            type="button"
                            disabled={pending}
                            onClick={() => void toggleBind(trader.id, false)}
                            className="rounded border border-hairline bg-control px-2 py-0.5 text-[11px] text-ink-secondary hover:text-ink"
                          >
                            {t("trading.unlink")}
                          </button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-ink-tertiary">{qtr("No accounts bound to this connection yet.", "暂未绑定交易账户。")}</p>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label={t("quant.account")}
                  className={`${CONTROL} min-w-44 flex-1`}
                  value={accountId}
                  disabled={pending || unboundAccounts.length === 0}
                  onChange={(e) => setAccountId(e.target.value)}
                >
                  <option value="">{qtr("Select account to bind…", "选择要绑定的交易账户…")}</option>
                  {unboundAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.name} ({acc.market_type === "US_EQUITY" ? qtr("US Equity", "美股代币") : qtr("Crypto", "加密市场")})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={!accountId || pending}
                  onClick={() => void toggleBind(Number(accountId), true)}
                  className="qx-pill-active min-h-8 rounded-lg border px-3 text-xs font-medium disabled:opacity-50"
                >
                  {t("trading.link")}
                </button>
              </div>

              {notice && <p role="status" className="text-xs text-success">{notice}</p>}
              {error && <p role="alert" className="text-xs text-danger">{error}</p>}

              <ConfirmDialog
                open={confirmRemove}
                pending={pending}
                title={t("trading.removeConnection")}
                body={t("trading.removeConnectionNamed", { name: connection.name })}
                confirmLabel={t("trading.removeConnection")}
                onConfirm={() => void removeConnection()}
                onCancel={() => {
                  if (!pending) setConfirmRemove(false);
                }}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function QuantSettingsWorkspace({ market }: { market: QuantMarketType }) {
  const equity = market === "US_EQUITY";
  const [section, setSection] = useState<SettingsSection>(readSettingsSection);
  const [revision, setRevision] = useState(0);
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [selectedConnKey, setSelectedConnKey] = useState<string>("");
  const [leftSubTab, setLeftSubTab] = useState<"connections" | "catalog">("connections");
  const [modalTarget, setModalTarget] = useState<null | { connection?: TradingConnection; preferredSource: string }>(null);
  const [probes, setProbes] = useState<Record<number, ProbeSnapshot>>({});
  const [probingId, setProbingId] = useState<number | null>(null);
  const [healthBusy, setHealthBusy] = useState(false);
  const [healthNotice, setHealthNotice] = useState("");
  const [actionError, setActionError] = useState("");

  // Pagination states
  const [connPage, setConnPage] = useState(0);
  const [connPageSize, setConnPageSize] = useState(4);
  const [accPage, setAccPage] = useState(0);
  const [accPageSize, setAccPageSize] = useState(4);
  const [instPage, setInstPage] = useState(0);
  const [instPageSize, setInstPageSize] = useState(10);

  // Right-panel live risk slider drafts (synced from real backend limits!)
  const [draftStopRiskPct, setDraftStopRiskPct] = useState<number | null>(null);
  const [draftMarginEntryPct, setDraftMarginEntryPct] = useState<number | null>(null);
  const [draftMaxLev, setDraftMaxLev] = useState<number | null>(null);
  const [draftMarginTotalPct, setDraftMarginTotalPct] = useState<number | null>(null);
  const [savingRisk, setSavingRisk] = useState(false);
  const [riskNotice, setRiskNotice] = useState("");
  const [riskError, setRiskError] = useState("");

  useEffect(() => {
    const sync = () => setSection(readSettingsSection());
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  function chooseSection(next: SettingsSection) {
    setSection(next);
    const nextHref = quantHref("settings", undefined, market, next === "exchanges" ? undefined : next);
    if (location.hash !== nextHref) history.replaceState(history.state, "", nextHref);
  }

  // Real Backend Queries (ZERO mock data)
  const connectionsQuery = useQuantQuery<{ items: TradingConnection[] }>(
    "/api/quant/trading/connections",
    revision,
    CONNECTIONS_LISTS,
    60_000,
  );
  const marketAccountsQuery = useQuantQuery<{ accounts: QuantAccount[] }>(
    `/api/quant/accounts?market_type=${market}`,
    revision,
    ACCOUNTS_LISTS,
  );
  const allAccountsQuery = useQuantQuery<{ accounts: QuantAccount[] }>(
    "/api/quant/accounts",
    revision,
    ACCOUNTS_LISTS,
  );
  const overviewQuery = useQuantQuery<TradingOverview>(
    !equity ? "/api/quant/trading/overview" : null,
    revision,
    CONNECTIONS_LISTS,
    30_000,
  );

  const marketAccounts = marketAccountsQuery?.data?.accounts ?? [];
  const allAccounts = allAccountsQuery?.data?.accounts ?? marketAccounts;
  const activeAccount =
    marketAccounts.find((a) => String(a.id) === selectedAccountId) ??
    allAccounts.find((a) => String(a.id) === selectedAccountId) ??
    marketAccounts[0] ??
    allAccounts[0];

  const cryptoRiskQuery = useQuantQuery<TradingRisk>(
    !equity && activeAccount ? `/api/quant/trading/risk?account_id=${activeAccount.id}` : null,
    revision,
    RISK_LISTS,
    30_000,
  );
  const equityRiskSettingsQuery = useQuantQuery<EquityRiskSettings>(
    equity && activeAccount ? `/api/quant/trading/risk-settings?market_type=US_EQUITY&account_id=${activeAccount.id}` : null,
    revision,
    NO_LISTS,
  );
  const equityCapitalQuery = useQuantQuery<QuantMarketCapitalObservation>(
    equity && activeAccount ? `/api/quant/trading/market-capital?account_id=${activeAccount.id}` : null,
    revision,
    CAPITAL_LISTS,
    60_000,
  );
  const equityCatalogQuery = useQuantQuery<QuantInstrumentCatalog>(
    equity ? "/api/quant/market/instruments?market_type=US_EQUITY" : null,
    revision,
    INSTRUMENTS_LISTS,
  );

  // Summary queries for right-bottom "研究配置摘要"
  const macroScheduleQuery = useQuantQuery<{ schedule: QuantMacroSchedule | null }>(
    activeAccount ? `/api/quant/news/macro-schedule?account_id=${activeAccount.id}` : null,
    revision,
    NO_LISTS,
    60_000,
  );
  const researchConfigQuery = useQuantQuery<ResearchConfigLite>(
    !equity && activeAccount ? `/api/quant/strategy/research-configuration?account_id=${activeAccount.id}` : null,
    revision,
    NO_LISTS,
  );
  const runtimeQuery = useQuantQuery<RuntimeLite>("/api/quant/settings/runtime", revision, NO_LISTS);

  // Derived real limits
  const serverLimits = equity ? equityRiskSettingsQuery?.data?.limits : cryptoRiskQuery?.data?.limits;
  const stopRiskPct = draftStopRiskPct ?? (serverLimits?.stop_risk != null ? Number((serverLimits.stop_risk * 100).toFixed(2)) : 1.5);
  const marginEntryPct = draftMarginEntryPct ?? (serverLimits?.margin_per_entry != null ? Number((serverLimits.margin_per_entry * 100).toFixed(1)) : 4.0);
  const maxLev = draftMaxLev ?? (serverLimits?.max_leverage != null ? Number(serverLimits.max_leverage) : 3);
  const marginTotalPct = draftMarginTotalPct ?? (serverLimits?.margin_total != null ? Number((serverLimits.margin_total * 100).toFixed(1)) : 25.0);
  const mandateEnabled = equity
    ? Boolean(equityRiskSettingsQuery?.data?.mandate?.enabled)
    : Boolean(cryptoRiskQuery?.data?.mandate?.enabled);

  function resetRiskDrafts() {
    setDraftStopRiskPct(null);
    setDraftMarginEntryPct(null);
    setDraftMaxLev(null);
    setDraftMarginTotalPct(null);
  }

  async function saveRiskParameters() {
    if (!activeAccount) return;
    if (marginEntryPct > marginTotalPct) {
      setRiskError(t("trading.marginBudgetError"));
      return;
    }
    setSavingRisk(true);
    setRiskError("");
    setRiskNotice("");
    try {
      const baseLimits = serverLimits ?? {};
      const payloadLimits: Record<string, number> = {
        max_leverage: Math.max(1, Math.min(100, Math.round(maxLev))),
        margin_per_entry: Number((marginEntryPct / 100).toFixed(4)),
        margin_total: Number((marginTotalPct / 100).toFixed(4)),
        stop_risk: Number((stopRiskPct / 100).toFixed(4)),
        entry_deviation: Number(baseLimits.entry_deviation ?? 0.003),
        stop_min: Number(baseLimits.stop_min ?? 0.005),
        take_profit_min: Number(baseLimits.take_profit_min ?? 0.01),
        ...(equity ? {} : { position_portion_tolerance: Number((baseLimits as Record<string, number>).position_portion_tolerance ?? 0.05) }),
      };
      await api("/api/quant/trading/risk-settings", {
        method: "POST",
        body: JSON.stringify({
          account_id: activeAccount.id,
          ...(equity ? { market_type: "US_EQUITY" } : {}),
          limits: payloadLimits,
        }),
      });
      resetRiskDrafts();
      setRiskNotice(qtr("Risk parameters applied", "风险参数已保存并生效"));
      setRevision((r) => r + 1);
    } catch (failure) {
      setRiskError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setSavingRisk(false);
    }
  }

  async function probeConnection(connId: number) {
    setProbingId(connId);
    setActionError("");
    const t0 = performance.now();
    try {
      const res = await api<TradingConnectionObservation>("/api/quant/trading/connection-probe", {
        method: "POST",
        body: JSON.stringify({ id: connId }),
      });
      const latency_ms = Math.max(1, Math.round(performance.now() - t0));
      setProbes((prev) => ({ ...prev, [connId]: { ...res, latency_ms } }));
    } catch (failure) {
      setActionError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setProbingId(null);
    }
  }

  async function runFullHealthCheck() {
    setHealthBusy(true);
    setHealthNotice("");
    setActionError("");
    try {
      const services = await api<ServicesHealth>("/api/quant/settings/services").catch(() => null);
      const activeConns = (connectionsQuery?.data?.items ?? []).filter((c) => c.is_active).slice(0, 2);
      for (const conn of activeConns) {
        await probeConnection(conn.id);
      }
      const okSvc = services?.services?.filter((s) => /ok|up|healthy|active|connected/i.test(s.status)).length ?? 0;
      const totalSvc = services?.services?.length ?? 0;
      const totalWkr = services?.workers?.length ?? 0;
      setHealthNotice(
        totalSvc > 0
          ? qtr(
              `Health check complete: ${okSvc}/${totalSvc} services, ${totalWkr} workers, ${activeConns.length} venues probed.`,
              `全链路健康检查完成：核心服务 ${okSvc}/${totalSvc}、Worker ${totalWkr} 个、交易所探针 ${activeConns.length} 项。`,
            )
          : qtr("Health check refreshed.", "全链路状态已刷新。"),
      );
      setRevision((r) => r + 1);
    } catch (failure) {
      setActionError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setHealthBusy(false);
    }
  }

  // Build Exchange Cards list: real saved connections + fallback skeleton slots for Binance & Hyperliquid if unconfigured
  const realConnections = connectionsQuery?.data?.items ?? [];
  type VenueCardItem = {
    key: string;
    exchange: QuantSource;
    title: string;
    tag: string;
    connection?: TradingConnection;
    equityVal: string | number | null | undefined;
    equityCurrency?: string | null;
    availableVal: string | number | null | undefined;
    leverageText: string;
    boundCount: number;
    metaLine: string;
    latencyMs?: number;
    connected: boolean;
  };

  const overviewItem = overviewQuery?.data?.items.find((item) => item.id === activeAccount?.id) ?? overviewQuery?.data?.items[0];
  const eqIdentity = (venueName: QuantSource) =>
    equityCapitalQuery?.data?.identities.find((id) => id.venue === venueName);

  const venueCards: VenueCardItem[] =
    realConnections.length > 0
      ? realConnections.map((conn, idx) => {
          const probe = probes[conn.id];
          const eqId = equity ? eqIdentity(conn.exchange) : undefined;
          const ovEq = !equity ? overviewItem?.equity[conn.exchange]?.equity : undefined;
          const equityVal = probe?.equity ?? eqId?.venue_reported_equity ?? ovEq ?? null;
          const availableVal = probe?.available_balance ?? eqId?.venue_reported_available ?? null;
          const boundNames = conn.bound_traders.map((b) => b.name).join(", ");
          const addr = maskIdentifier(conn.public_address || conn.master_wallet_address);
          return {
            key: `conn-${conn.id}`,
            exchange: conn.exchange,
            title: conn.name || (conn.exchange === "binance" ? qtr("Binance Mainnet", "Binance 币安主网") : qtr("Hyperliquid Mainnet", "Hyperliquid 主网")),
            tag:
              conn.exchange === "binance"
                ? idx === 0
                  ? qtr("Primary Venue", "主交易所")
                  : qtr("Mainnet", "主网合约")
                : qtr("Perps / US Equity", "永续 / 美股代币"),
            connection: conn,
            equityVal,
            equityCurrency: probe?.balance_currency ?? "USD",
            availableVal,
            leverageText: `${conn.default_leverage}x / ${conn.max_leverage}x`,
            boundCount: conn.bound_traders.length,
            metaLine:
              conn.exchange === "binance"
                ? `${qtr("ID", "标识")}: ${addr} | ${qtr("Env", "环境")}: ${conn.environment} | ${qtr("Bound", "绑定")}: ${boundNames || "—"}`
                : `${qtr("Wallet", "主钱包")}: ${addr} | ${qtr("Env", "环境")}: ${conn.environment} | ${qtr("Bound", "绑定")}: ${boundNames || "—"}`,
            latencyMs: probe?.latency_ms,
            connected: conn.is_active,
          };
        })
      : (["binance", "hyperliquid"] as const).map((ex) => {
          const eqId = equity ? eqIdentity(ex) : undefined;
          const ovEq = !equity ? overviewItem?.equity[ex]?.equity : undefined;
          return {
            key: `slot-${ex}`,
            exchange: ex,
            title: ex === "binance" ? qtr("Binance Mainnet", "Binance 币安主网") : qtr("Hyperliquid Mainnet", "Hyperliquid 主网"),
            tag: ex === "binance" ? qtr("Primary Venue", "主交易所") : qtr("Perps / US Equity", "永续 / 美股代币"),
            equityVal: eqId?.venue_reported_equity ?? ovEq ?? null,
            availableVal: eqId?.venue_reported_available ?? null,
            leverageText: "—",
            boundCount: 0,
            metaLine:
              ex === "binance"
                ? qtr("Click Configure Credentials to bind Binance mainnet API Key.", "点击「配置凭证」接入币安主网 API 密钥与账户绑定。")
                : qtr("Click Configure Credentials to bind Hyperliquid wallet & agent key.", "点击「配置凭证」接入 Hyperliquid 主钱包与代理密钥。"),
            connected: false,
          };
        });

  const activeCardKey = selectedConnKey || venueCards[0]?.key || "";
  const safeConnPage = Math.min(connPage, Math.max(0, Math.ceil(venueCards.length / connPageSize) - 1));
  const pagedVenueCards = venueCards.slice(safeConnPage * connPageSize, (safeConnPage + 1) * connPageSize);

  // Accounts table rows (shows all real accounts with market badge & execution gate status)
  const displayAccounts = allAccounts.length > 0 ? allAccounts : marketAccounts;
  const safeAccPage = Math.min(accPage, Math.max(0, Math.ceil(displayAccounts.length / accPageSize) - 1));
  const pagedAccounts = displayAccounts.slice(safeAccPage * accPageSize, (safeAccPage + 1) * accPageSize);

  // US Equity capability catalog pagination
  const eqInstruments = equityCatalogQuery?.data?.instruments ?? [];
  const safeInstPage = Math.min(instPage, Math.max(0, Math.ceil(eqInstruments.length / instPageSize) - 1));
  const pagedEqInstruments = eqInstruments.slice(safeInstPage * instPageSize, (safeInstPage + 1) * instPageSize);

  // Live Research Summary fields
  const macroSched = macroScheduleQuery?.data?.schedule;
  const pythonTimeout = researchConfigQuery?.data?.groups?.resources?.max_total_duration;
  const gbrainEnabled =
    runtimeQuery?.data?.features?.gbrain_enabled === true ||
    Boolean(runtimeQuery?.data?.memory_source && runtimeQuery.data.memory_source !== "disabled");

  const tabs: Array<{ id: SettingsSection; label: string; icon: typeof Landmark }> = [
    { id: "exchanges", label: qtr("Exchanges", "交易所接入", "交易所接入"), icon: Landmark },
    { id: "risk", label: qtr("Risk Parameters", "风险参数", "風險參數"), icon: Shield },
    { id: "research", label: qtr("Research Config", "研究配置", "研究配置"), icon: FlaskConical },
    { id: "runtime", label: qtr("Runtime & Storage", "运行连接与存储", "運行連接與儲存"), icon: Database },
  ];

  const isDirtyRisk =
    draftStopRiskPct !== null || draftMarginEntryPct !== null || draftMaxLev !== null || draftMarginTotalPct !== null;

  return (
    <section className="qx-page qx-page-fit !gap-2.5">
      {/* Prototype Top Header matching v17_09_system_settings.png */}
      <header className="qx-card shrink-0 flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl border border-accent-border/55 bg-raised text-accent-text shadow-[0_0_14px_rgba(19,186,255,0.2)]">
            <Settings size={18} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold tracking-tight text-ink">{qtr("System Settings", "系统设置", "系統設定")}</h2>
              <span className="rounded-md border border-accent-border/40 bg-raised px-2 py-0.5 text-[10px] font-medium text-accent-text">
                {equity ? qtr("US Equity", "美股代币") : qtr("Crypto", "加密市场")}
              </span>
            </div>
            <p className="truncate text-[11px] text-ink-secondary">
              {qtr(
                "Unified exchange connections, risk parameters, research config & infrastructure. AI models & accounts reuse OpenMausBot global settings.",
                "统一管理交易所接入、风险参数、研究配置与基础设施连接；AI 模型与账户体系直接复用 OpenMausBot 全局设置。",
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <QuantThemeQuickButton compact />
          <select
            aria-label={t("quant.account")}
            className={CONTROL}
            value={activeAccount?.id ?? ""}
            disabled={!activeAccount}
            onChange={(e) => {
              setSelectedAccountId(e.target.value);
              resetRiskDrafts();
              setRiskNotice("");
              setRiskError("");
            }}
          >
            {!activeAccount && <option value="">—</option>}
            {displayAccounts.map((acc) => (
              <option key={acc.id} value={acc.id}>
                {acc.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={healthBusy}
            onClick={() => void runFullHealthCheck()}
            className={`${CONTROL} inline-flex items-center gap-1.5 border-accent-border/45 hover:bg-raised`}
          >
            <Activity size={13} className="text-accent-text" aria-hidden="true" />
            {healthBusy ? qtr("Checking…", "检查中…") : qtr("Full Health Check", "全链路健康检查")}
          </button>
          <button
            type="button"
            disabled={savingRisk}
            onClick={() => (isDirtyRisk ? void saveRiskParameters() : setRevision((r) => r + 1))}
            className="qx-pill-active inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-semibold disabled:opacity-55"
          >
            {isDirtyRisk ? <Save size={13} aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
            {isDirtyRisk ? qtr("Save All Settings", "保存全部设置") : qtr("Sync Settings", "保存全部设置")}
          </button>
        </div>
      </header>

      {/* 4 Full-Width Sub-Tabs Strip matching v17_09_system_settings.png */}
      <div role="tablist" aria-label={qtr("Settings sections", "系统设置分区")} className="shrink-0 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {tabs.map(({ id, label, icon: Icon }) => {
          const active = section === id;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`settings-tab-${id}`}
              onClick={() => chooseSection(id)}
              className={`relative flex min-h-10 items-center justify-center gap-2 rounded-xl border px-3 text-xs font-medium transition focus-visible:outline-2 focus-visible:outline-focus sm:text-sm ${
                active
                  ? "border-accent bg-raised/90 text-accent-text shadow-[0_0_16px_rgba(19,186,255,0.22)]"
                  : "border-hairline bg-card text-ink-secondary hover:bg-raised hover:text-ink"
              }`}
            >
              <Icon size={14} aria-hidden="true" />
              <span>{label}</span>
              {active && (
                <span className="absolute -top-2 right-2.5 rounded-full bg-accent px-1.5 py-0.5 text-[9px] font-bold tracking-wider text-slate-950">
                  ACTIVE
                </span>
              )}
            </button>
          );
        })}
      </div>

      {(actionError || connectionsQuery?.error || marketAccountsQuery?.error) && (
        <p role="alert" className="shrink-0 rounded-lg border border-danger/40 bg-card px-3 py-1 text-xs text-danger">
          {actionError || connectionsQuery?.error || marketAccountsQuery?.error}
        </p>
      )}
      {healthNotice && (
        <p role="status" className="shrink-0 rounded-lg border border-accent-border/40 bg-card px-3 py-1 text-xs text-accent-text">
          {healthNotice}
        </p>
      )}

      {/* TAB 1 (DEFAULT): Exact v17_09_system_settings.png 2-Column Asymmetric Split */}
      {section === "exchanges" && (
        <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1.62fr)_clamp(320px,27cqw,435px)]">
          {/* LEFT COLUMN: Exchange Connection Cards + Accounts & Live Execution Gate Table */}
          <div className="flex min-h-0 min-w-0 flex-col gap-2.5">
            {/* Left Top Card: 交易所接入与账户绑定 */}
            <section className="qx-card flex min-h-0 flex-[1.35] flex-col overflow-hidden">
              <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3.5 py-2">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-ink">{qtr("Exchange Connections & Account Bindings", "交易所接入与账户绑定")}</h3>
                  {equity && (
                    <div className="inline-flex rounded-md border border-hairline bg-control p-0.5 text-[11px]">
                      <button
                        type="button"
                        onClick={() => setLeftSubTab("connections")}
                        className={`rounded px-2 py-0.5 font-medium ${leftSubTab === "connections" ? "qx-pill-active" : "text-ink-secondary hover:text-ink"}`}
                      >
                        {qtr("Connections", "连接管理")} ({realConnections.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setLeftSubTab("catalog")}
                        className={`rounded px-2 py-0.5 font-medium ${leftSubTab === "catalog" ? "qx-pill-active" : "text-ink-secondary hover:text-ink"}`}
                      >
                        {qtr("US Equity Catalog", "美股能力目录")} ({eqInstruments.length})
                      </button>
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setModalTarget({ preferredSource: "" })}
                  className="inline-flex min-h-7 items-center gap-1 rounded-md border border-accent-border/45 bg-raised px-2.5 text-xs font-medium text-accent-text hover:bg-raised-hover"
                >
                  <Plus size={12} aria-hidden="true" />
                  {qtr("Add Connection", "添加连接")}
                </button>
              </div>

              {equity && leftSubTab === "catalog" ? (
                <>
                  <div className="min-h-0 flex-1 overflow-auto">
                    {pagedEqInstruments.length > 0 ? (
                      <table className="w-full text-start text-xs tabular-nums">
                        <thead className="sticky top-0 z-10 bg-panel text-ink-secondary">
                          <tr>
                            <th className="px-3 py-2 text-start">{t("quant.venue")}</th>
                            <th className="px-3 py-2 text-start">{t("quant.symbol")}</th>
                            <th className="px-3 py-2 text-start">{t("quant.usEquity.underlying")}</th>
                            <th className="px-3 py-2 text-start">{qtr("Baseline", "单基准映射")}</th>
                            <th className="px-3 py-2 text-start">{qtr("Pool", "研究池")}</th>
                            <th className="px-3 py-2 text-start">{t("quant.usEquity.executionStatus")}</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-hairline">
                          {pagedEqInstruments.map((item) => (
                            <tr key={item.instrument_id} className="hover:bg-raised/40">
                              <td className="px-3 py-1.5 text-ink-secondary" translate="no">
                                {item.venue}
                                {item.dex ? ` (${item.dex})` : ""}
                              </td>
                              <td className="px-3 py-1.5 font-mono font-semibold text-ink" translate="no">
                                {item.venue_symbol}
                              </td>
                              <td className="px-3 py-1.5 font-mono text-ink-secondary" translate="no">
                                {item.underlying_id ?? "—"}
                              </td>
                              <td className="px-3 py-1.5 text-ink-secondary" translate="no">
                                {item.baseline ? `${item.baseline.venue}:${item.baseline.venue_symbol} (v${item.baseline.version})` : "—"}
                              </td>
                              <td className="px-3 py-1.5">
                                <span
                                  className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                    item.research_eligible ? "bg-success/15 text-success" : "bg-control text-ink-tertiary"
                                  }`}
                                >
                                  {item.research_eligible ? qtr("Eligible", "入选") : "—"}
                                </span>
                              </td>
                              <td className="px-3 py-1.5 font-mono text-ink-secondary" translate="no">
                                {item.execution_status}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <p className="py-8 text-center text-xs text-ink-tertiary">
                        {equityCatalogQuery ? t("quant.usEquity.noInstruments") : t("quant.loading")}
                      </p>
                    )}
                  </div>
                  <QuantPagination
                    page={safeInstPage}
                    pageSize={instPageSize}
                    total={eqInstruments.length}
                    onPageChange={setInstPage}
                    onPageSizeChange={(n) => {
                      setInstPageSize(n);
                      setInstPage(0);
                    }}
                  />
                </>
              ) : (
                <>
                  <div className="min-h-0 flex-1 space-y-2.5 overflow-auto p-3">
                    {pagedVenueCards.map((card) => {
                      const selected = activeCardKey === card.key;
                      const isBinance = card.exchange === "binance";
                      const isProbing = Boolean(card.connection && probingId === card.connection.id);
                      return (
                        <div
                          key={card.key}
                          onClick={() => setSelectedConnKey(card.key)}
                          className={`relative cursor-pointer rounded-xl border p-3 transition ${
                            selected
                              ? "border-accent bg-raised/70 shadow-[0_0_18px_rgba(19,186,255,0.2)]"
                              : "border-hairline bg-control/80 hover:border-accent-border/60 hover:bg-raised/40"
                          }`}
                        >
                          {selected && (
                            <span className="absolute -top-2 right-3 rounded-full bg-accent px-2 py-0.5 text-[9px] font-bold tracking-wider text-slate-950">
                              SELECTED
                            </span>
                          )}

                          {/* Top Venue Title + Badges */}
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`grid size-6 shrink-0 place-items-center rounded-md text-[10px] font-bold ${
                                isBinance ? "bg-amber-400/20 text-amber-300 border border-amber-400/40" : "bg-emerald-400/20 text-emerald-300 border border-emerald-400/40"
                              }`}
                              translate="no"
                            >
                              {isBinance ? "BN" : "HL"}
                            </span>
                            <strong className="text-sm font-semibold text-ink">{card.title}</strong>
                            <span className="rounded-full border border-accent-border/45 bg-raised px-2 py-0.5 text-[10px] font-medium text-accent-text">
                              {card.tag}
                            </span>
                            <span
                              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                card.connected
                                  ? "border border-success/40 bg-success/15 text-success"
                                  : "border border-hairline bg-control text-ink-tertiary"
                              }`}
                            >
                              <span className={`size-1.5 rounded-full ${card.connected ? "bg-success" : "bg-ink-tertiary"}`} />
                              {card.connected
                                ? card.latencyMs != null
                                  ? `${qtr("Connected", "已连接")} · ${card.latencyMs}ms`
                                  : qtr("Connected", "已连接")
                                : qtr("Not Configured", "待接入配置")}
                            </span>
                          </div>

                          {/* Middle 4 Metrics + Right Stacked Buttons */}
                          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-3">
                            <dl className="grid min-w-0 flex-1 grid-cols-2 gap-x-4 gap-y-1.5 tabular-nums sm:grid-cols-4">
                              <div>
                                <dt className="text-[10px] text-ink-tertiary">{qtr("Account Equity", "账户权益")}</dt>
                                <dd className="mt-0.5 truncate text-sm font-bold text-ink sm:text-base">
                                  {fmtMoney(card.equityVal, card.equityCurrency)}
                                </dd>
                              </div>
                              <div>
                                <dt className="text-[10px] text-ink-tertiary">
                                  {isBinance ? qtr("Available Balance", "可用余额") : qtr("Available Margin", "可用保证金")}
                                </dt>
                                <dd className="mt-0.5 truncate text-sm font-bold text-ink sm:text-base">
                                  {fmtMoney(card.availableVal, card.equityCurrency)}
                                </dd>
                              </div>
                              <div>
                                <dt className="text-[10px] text-ink-tertiary">{qtr("Leverage Cap", "默认 / 杠杆上限")}</dt>
                                <dd className="mt-0.5 truncate font-mono text-sm font-semibold text-ink">{card.leverageText}</dd>
                              </div>
                              <div>
                                <dt className="text-[10px] text-ink-tertiary">{qtr("Bound Accounts", "绑定账户/智能体")}</dt>
                                <dd className="mt-0.5 truncate text-sm font-semibold text-ink">
                                  {card.boundCount} {qtr("bound", "个")}
                                </dd>
                              </div>
                            </dl>

                            <div className="flex shrink-0 flex-row gap-1.5 sm:flex-col">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setModalTarget({ connection: card.connection, preferredSource: card.exchange });
                                }}
                                className="qx-pill-active min-h-7 min-w-24 rounded-md border px-3 text-xs font-medium"
                              >
                                {qtr("Credentials", "配置凭证")}
                              </button>
                              <button
                                type="button"
                                disabled={!card.connection || isProbing}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (card.connection) void probeConnection(card.connection.id);
                                }}
                                className="min-h-7 min-w-24 rounded-md border border-hairline bg-card px-3 text-xs text-ink hover:bg-raised disabled:opacity-45"
                              >
                                {isProbing ? qtr("Testing…", "测试中…") : qtr("Test Link", "测试连接")}
                              </button>
                            </div>
                          </div>

                          {/* Bottom Metadata Strip */}
                          <p className="mt-2 truncate border-t border-hairline/70 pt-1.5 font-mono text-[11px] text-ink-tertiary" title={card.metaLine}>
                            {card.metaLine}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                  {venueCards.length > connPageSize && (
                    <QuantPagination
                      page={safeConnPage}
                      pageSize={connPageSize}
                      total={venueCards.length}
                      pageSizes={[4, 10, 20]}
                      onPageChange={setConnPage}
                      onPageSizeChange={(n) => {
                        setConnPageSize(n);
                        setConnPage(0);
                      }}
                    />
                  )}
                </>
              )}
            </section>

            {/* Left Bottom Card: 账户与实盘执行门禁 */}
            <section className="qx-card flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="shrink-0 flex items-center justify-between border-b border-hairline px-3.5 py-2">
                <h3 className="text-sm font-semibold text-ink">{qtr("Accounts & Live Execution Gate", "账户与实盘执行门禁")}</h3>
                <span className="text-xs text-ink-tertiary tabular-nums">
                  {displayAccounts.length} {qtr("accounts", "个账户")}
                </span>
              </div>

              <div className="min-h-0 flex-1 overflow-auto">
                <table className="w-full text-start text-xs">
                  <thead className="sticky top-0 z-10 bg-panel text-ink-secondary">
                    <tr>
                      <th className="px-3 py-2 text-start">{qtr("Account Name", "账户名称")}</th>
                      <th className="px-3 py-2 text-start">{qtr("Exchange", "交易所")}</th>
                      <th className="px-3 py-2 text-start">{qtr("Market Scope", "市场范围")}</th>
                      <th className="px-3 py-2 text-start">{qtr("Live Execution Switch", "实盘交易开关")}</th>
                      <th className="px-3 py-2 text-start">{qtr("Risk State", "风险状态")}</th>
                      <th className="px-3 py-2 text-end">{qtr("Action", "操作")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-hairline">
                    {pagedAccounts.length > 0 ? (
                      pagedAccounts.map((acc) => {
                        const boundConn = realConnections.find((c) => c.bound_traders.some((b) => b.id === acc.id));
                        const isSelected = activeAccount?.id === acc.id;
                        const isEqAcc = acc.market_type === "US_EQUITY";
                        const isLive = isSelected && mandateEnabled;
                        const activeFlag = acc.is_active === "true";
                        return (
                          <tr
                            key={acc.id}
                            onClick={() => {
                              setSelectedAccountId(String(acc.id));
                              resetRiskDrafts();
                            }}
                            className={`cursor-pointer transition hover:bg-raised/50 ${
                              isSelected ? "bg-raised/70 shadow-[inset_3px_0_0_var(--color-accent)]" : ""
                            }`}
                          >
                            <td className="px-3 py-2 font-medium text-ink">{acc.name}</td>
                            <td className="px-3 py-2 text-ink-secondary" translate="no">
                              {boundConn ? (boundConn.exchange === "binance" ? "Binance" : "Hyperliquid") : "—"}
                            </td>
                            <td className="px-3 py-2 text-ink-secondary">
                              {isEqAcc ? qtr("US Equity", "美股代币") : qtr("Crypto", "加密市场")}
                            </td>
                            <td className="px-3 py-2">
                              <span className="inline-flex items-center gap-1.5">
                                <span
                                  className={`inline-flex items-center rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                                    isLive
                                      ? "border-success/50 bg-success/20 text-success"
                                      : "border-hairline bg-control text-ink-secondary"
                                  }`}
                                >
                                  {isLive ? "ON" : "OFF"}
                                </span>
                                <span className="text-[11px] text-ink-tertiary">
                                  {isLive ? qtr("Live Authorized", "实盘运行") : qtr("Protected OFF", "保护关闭")}
                                </span>
                              </span>
                            </td>
                            <td className="px-3 py-2">
                              <span className={activeFlag ? "font-medium text-success" : "text-ink-tertiary"}>
                                {activeFlag ? qtr("Normal", "正常") : qtr("Paused", "已停用")}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-end">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSelectedAccountId(String(acc.id));
                                  resetRiskDrafts();
                                  chooseSection("risk");
                                }}
                                className="text-xs font-medium text-accent-text hover:underline"
                              >
                                {qtr("Edit", "编辑")}
                              </button>
                            </td>
                          </tr>
                        );
                      })
                    ) : (
                      <tr>
                        <td colSpan={6} className="p-6 text-center text-xs text-ink-tertiary">
                          {allAccountsQuery ? t("quant.noAccounts") : t("quant.loading")}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              <QuantPagination
                page={safeAccPage}
                pageSize={accPageSize}
                total={displayAccounts.length}
                pageSizes={[4, 10, 20]}
                onPageChange={setAccPage}
                onPageSizeChange={(n) => {
                  setAccPageSize(n);
                  setAccPage(0);
                }}
              />
            </section>
          </div>

          {/* RIGHT COLUMN: Live Risk Parameter Sliders + Research Config Summary */}
          <aside className="flex min-h-0 min-w-0 flex-col gap-2.5 overflow-hidden">
            {/* Right Top Card: 风险参数配置 */}
            <section className="qx-card flex min-h-0 flex-1 flex-col overflow-hidden p-3.5">
              <div className="shrink-0 flex items-start justify-between gap-2 border-b border-hairline pb-2.5">
                <div className="min-w-0">
                  <h3 className="flex items-center gap-1.5 text-sm font-semibold text-ink">
                    <SlidersHorizontal size={14} className="text-accent-text" aria-hidden="true" />
                    {qtr("Risk Parameters Configuration", "风险参数配置")}
                  </h3>
                  <p className="mt-0.5 truncate text-[11px] text-ink-tertiary">
                    {qtr("Account-level hard risk boundaries verified before every execution.", "账户级硬性风控边界，所有交易执行前强制校验。")}
                  </p>
                </div>
                {activeAccount && (
                  <span className="shrink-0 rounded-md border border-hairline bg-control px-2 py-0.5 text-[10px] text-ink-secondary">
                    {activeAccount.name}
                  </span>
                )}
              </div>

              <div className="min-h-0 flex-1 space-y-3 overflow-auto py-3">
                <RiskSliderRow
                  label={qtr("Max Single Trade Risk", "单笔最大风险比例")}
                  value={stopRiskPct}
                  min={0.1}
                  max={40}
                  step={0.1}
                  unit="%"
                  disabled={!activeAccount || savingRisk}
                  onChange={setDraftStopRiskPct}
                />
                <RiskSliderRow
                  label={qtr("Entry Margin Limit", "单次开仓保证金上限")}
                  value={marginEntryPct}
                  min={1}
                  max={100}
                  step={0.5}
                  unit="%"
                  disabled={!activeAccount || savingRisk}
                  onChange={setDraftMarginEntryPct}
                />
                <RiskSliderRow
                  label={qtr("Max Account Leverage", "最大账户杠杆上限")}
                  value={maxLev}
                  min={1}
                  max={50}
                  step={1}
                  unit="x"
                  disabled={!activeAccount || savingRisk}
                  onChange={setDraftMaxLev}
                />
                <RiskSliderRow
                  label={qtr("Max Total Exposure", "单品种/总保证金敞口")}
                  value={marginTotalPct}
                  min={1}
                  max={100}
                  step={1}
                  unit="%"
                  disabled={!activeAccount || savingRisk}
                  onChange={setDraftMarginTotalPct}
                />

                {/* Live Execution Safety Lock Row matching v17_09_system_settings.png */}
                <div className="rounded-lg border border-hairline bg-control/70 px-3 py-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink">
                      {qtr("Live Execution Safety Lock", "实盘执行安全锁")}
                      <Lock size={12} className="text-warning" aria-hidden="true" />
                    </span>
                    <button
                      type="button"
                      onClick={() => chooseSection("risk")}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold transition ${
                        mandateEnabled
                          ? "border-success/50 bg-success/20 text-success"
                          : "border-hairline bg-card text-ink-secondary hover:border-accent-border"
                      }`}
                    >
                      <span className={`size-2 rounded-full ${mandateEnabled ? "bg-success" : "bg-ink-tertiary"}`} />
                      {mandateEnabled ? "ON" : "OFF"}
                    </button>
                  </div>
                  <p className="mt-1 text-[10px] text-ink-tertiary">
                    {qtr(
                      "Default OFF: requires approved strategy & explicit real-account gate in Risk tab.",
                      "默认关闭：需策略审批通过且在「风险参数」显式开启实盘门禁。",
                    )}
                  </p>
                </div>

                {riskNotice && (
                  <p role="status" className="inline-flex items-center gap-1.5 text-xs text-success">
                    <CheckCircle2 size={13} aria-hidden="true" />
                    {riskNotice}
                  </p>
                )}
                {riskError && (
                  <p role="alert" className="text-xs text-danger">
                    {riskError}
                  </p>
                )}
              </div>

              <div className="shrink-0 pt-1">
                <button
                  type="button"
                  disabled={!activeAccount || savingRisk}
                  onClick={() => void saveRiskParameters()}
                  className="min-h-9 w-full rounded-lg border border-accent bg-accent/15 px-3 text-xs font-semibold text-accent-text shadow-[0_0_12px_rgba(19,186,255,0.16)] transition hover:bg-accent/25 disabled:opacity-50"
                >
                  {savingRisk ? qtr("Applying…", "正在保存…") : qtr("Apply Risk Parameters", "应用风险参数")}
                </button>
              </div>
            </section>

            {/* Right Bottom Card: 研究配置摘要 */}
            <section className="qx-card shrink-0 space-y-2 p-3.5">
              <div className="flex items-center justify-between border-b border-hairline pb-2">
                <h3 className="text-sm font-semibold text-ink">{qtr("Research Configuration Summary", "研究配置摘要")}</h3>
                <button
                  type="button"
                  onClick={() => chooseSection("research")}
                  className="text-xs text-accent-text hover:underline"
                >
                  {qtr("Edit →", "编辑 →")}
                </button>
              </div>
              <dl className="divide-y divide-hairline text-xs">
                <div className="flex items-center justify-between gap-2 py-1.5">
                  <dt className="text-ink-secondary">{qtr("Macro Auto Scan", "宏观情报自动扫描")}</dt>
                  <dd>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        macroSched?.enabled
                          ? "border border-accent-border/45 bg-raised text-accent-text"
                          : "border border-hairline bg-control text-ink-secondary"
                      }`}
                    >
                      {macroSched?.enabled
                        ? `${macroSched.interval_hours}h (${qtr("Enabled", "已启用")})`
                        : qtr("On-Demand", "按需扫描")}
                    </span>
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-1.5">
                  <dt className="text-ink-secondary">{qtr("Python Sandbox Limit", "Python 实验沙箱超时")}</dt>
                  <dd className="font-mono text-ink">
                    {pythonTimeout != null
                      ? `${String(pythonTimeout)}s`
                      : researchConfigQuery?.data?.python_dispatch_available
                        ? qtr("Ready", "就绪")
                        : "—"}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-1.5">
                  <dt className="text-ink-secondary">{qtr("GBrain Auto Memory", "GBrain 记忆自动沉淀")}</dt>
                  <dd>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                        gbrainEnabled
                          ? "border border-success/40 bg-success/15 text-success"
                          : "border border-hairline bg-control text-ink-secondary"
                      }`}
                    >
                      {gbrainEnabled ? qtr("Enabled", "已开启") : qtr("Standby", "按环境配置")}
                    </span>
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-1.5">
                  <dt className="text-ink-secondary">{qtr("AI Model Engine", "AI 模型引擎")}</dt>
                  <dd className="truncate font-medium text-ink">{qtr("Reuses OpenMausBot Global", "复用 OpenMausBot 全局配置")}</dd>
                </div>
              </dl>
            </section>
          </aside>
        </div>
      )}

      {/* TAB 2: 风险参数 (Full Risk Workspace + Live Mandate + Emergency Stop) */}
      {section === "risk" && (
        <div className="qx-card min-h-0 flex-1 overflow-auto p-3.5">
          {equity ? <UsEquityRiskWorkspace /> : <RiskWorkspace />}
        </div>
      )}

      {/* TAB 3: 研究配置 */}
      {section === "research" && (
        <div className="qx-card min-h-0 flex-1 overflow-auto p-3.5">
          {equity ? <UsEquitySettingsWorkspace /> : <QuantResearchSettings />}
        </div>
      )}

      {/* TAB 4: 运行连接与存储 (Full 3-Preset Theme Card + Platform Reuse + Runtime Services) */}
      {section === "runtime" && (
        <div className="min-h-0 flex-1 space-y-3 overflow-auto pe-0.5">
          <QuantThemeAppearanceCard />
          <section className="qx-card space-y-1.5 p-3.5 text-sm text-ink-secondary">
            <h3 className="text-sm font-semibold text-ink">{qtr("OpenMausBot Shared Platform Reuse", "OpenMausBot 平台复用说明")}</h3>
            <p className="text-xs">
              {qtr(
                "LLM providers, API keys, agent personas, and user authentication are managed centrally by OpenMausBot global settings and automatically inherited by all quant agents.",
                "模型接入、主密钥、智能体身份与登录认证全部直接复用 OpenMausBot 全局设置，不在量化模块内重复维护第二套模型或账号页面。",
              )}
            </p>
          </section>
          <div className="qx-card p-3.5">
            {equity ? <UsEquitySettingsWorkspace /> : <QuantResearchSettings />}
          </div>
        </div>
      )}

      {/* Credentials & Account Binding Modal */}
      {modalTarget && (
        <ConnectionBindModal
          connection={modalTarget.connection}
          preferredSource={modalTarget.preferredSource}
          accounts={displayAccounts}
          onClose={() => setModalTarget(null)}
          onSaved={(id) => {
            if (id) setSelectedConnKey(`conn-${id}`);
            setRevision((r) => r + 1);
          }}
        />
      )}
    </section>
  );
}
