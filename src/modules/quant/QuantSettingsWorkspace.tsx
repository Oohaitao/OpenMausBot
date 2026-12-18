import { useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Database,
  Landmark,
  Lock,
  Plus,
  RefreshCw,
  Save,
  Server,
  Settings,
  Shield,
  SlidersHorizontal,
  X,
} from "lucide-react";
import type { QuantAccount, QuantSource } from "../../../shared/quant-market";
import type {
  QuantMarketCapitalObservation,
  QuantMarketRisk,
  TradingConnection,
  TradingConnectionObservation,
  TradingOverview,
  TradingRisk,
} from "../../../shared/quant-trading";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useStoreDispatch } from "@/state/store-select";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useQuantQuery } from "./query";
import {
  QUANT_THEMES,
  quantHref,
  readSettingsSection,
  useQuantTheme,
  type SettingsSection,
} from "./location";
import { ConnectionEditor } from "./TradingWorkspaces";
import { MarketProfileDialog } from "./MarketProfilePanel";
import {
  QuantPagination,
  QuantThemeAppearanceCard,
  QuantThemeQuickButton,
  formatQuantState,
  qtr,
  quantThemeLabel,
} from "./quant-ui";

const CONNECTIONS_LISTS = ["items"] as const;
const ACCOUNTS_LISTS = ["accounts"] as const;
const CAPITAL_LISTS = ["identities"] as const;
const MARKET_RISK_LISTS = ["accounts", "shared_collateral"] as const;
const RISK_LISTS = ["admissions", "events", "journals", "bindings", "review_snapshots"] as const;
const NO_LISTS = [] as const;
const CONTROL =
  "min-h-8 rounded-lg border border-hairline bg-control px-2.5 text-xs text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60";

type ProbeSnapshot = TradingConnectionObservation & { latency_ms: number };

type EquityRiskSettings = {
  limits: Record<string, number>;
  mandate: { exchange: QuantSource; revision: number; enabled: boolean; limits: Record<string, number> } | null;
};

type RuntimeLite = {
  owners?: Record<string, string>;
  environment?: string;
  market_source?: string;
  memory_source?: string;
  features?: Record<string, boolean>;
};

type ServicesHealth = {
  services?: Array<{ id: string; status: string; version?: string; bytes?: number }>;
  workers?: Array<{ id: string; status: string; observedAt?: number }>;
};

type ConnectionFields = Record<string, string | number | boolean>;
type ServiceConnections = {
  config: Record<string, ConnectionFields>;
  editable: boolean;
  pending_restart: boolean;
  writer_compatibility: Record<string, string>;
};
type CompatibilityMap = Record<
  string,
  {
    status: string;
    tables: Array<{
      table: string;
      missing: string[];
      type_mismatches?: Array<{ column: string; expected: string; actual: string }>;
    }>;
  }
>;

const SERVICE_SECRETS: Record<string, string> = {
  postgresql: "password",
  redis: "password",
  clickhouse: "password",
  gbrain: "client_secret",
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

function fmtBytes(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes)) return "—";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / 1024).toFixed(0)} KiB`;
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
  const clamped = Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
  const pct = max > min ? ((clamped - min) / (max - min)) * 100 : 0;
  return (
    <div className="grid grid-cols-[minmax(0,118px)_1fr_78px] items-center gap-2.5 text-xs">
      <span className="truncate text-ink-secondary" title={label}>
        {label}
      </span>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        value={clamped}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
        className="qx-slider w-full disabled:opacity-50"
        style={{
          background: `linear-gradient(90deg, #0088ff 0%, #18d2ff ${pct}%, rgba(25,52,82,0.85) ${pct}%)`,
        }}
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

function ToggleSwitch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onChange}
      className={`inline-flex h-5 w-9 shrink-0 items-center rounded-full border p-0.5 transition disabled:opacity-50 ${
        checked
          ? "justify-end border-accent bg-accent shadow-[0_0_10px_rgba(19,186,255,0.45)]"
          : "justify-start border-hairline bg-control"
      }`}
    >
      <span className="size-3.5 rounded-full bg-white shadow-xs" />
    </button>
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
                        {trader.market_type ? ` (${trader.market_type === "US_EQUITY" ? qtr("US Equity", "美股") : qtr("Crypto", "加密")})` : ""}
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

/** Unified Crypto + US Equity System Settings (3 clean tabs: Exchanges / Risk / Runtime). */
export function QuantSettingsWorkspace() {
  const dispatch = useStoreDispatch();
  const { theme, setTheme } = useQuantTheme();
  const [section, setSection] = useState<SettingsSection>(readSettingsSection);
  const [revision, setRevision] = useState(0);
  const [selectedAccountId, setSelectedAccountId] = useState("");
  const [profileAccount, setProfileAccount] = useState<QuantAccount>();
  const [selectedConnKey, setSelectedConnKey] = useState("");
  const [connPage, setConnPage] = useState(0);
  const [connPageSize, setConnPageSize] = useState(4);
  const [accPage, setAccPage] = useState(0);
  const [accPageSize, setAccPageSize] = useState(10);

  // Tab 1 quick slider drafts
  const [draftStopRiskPct, setDraftStopRiskPct] = useState<number | null>(null);
  const [draftMarginEntryPct, setDraftMarginEntryPct] = useState<number | null>(null);
  const [draftMaxLev, setDraftMaxLev] = useState<number | null>(null);
  const [draftMarginTotalPct, setDraftMarginTotalPct] = useState<number | null>(null);

  // Tab 2 full unified risk drafts
  const [globalScope, setGlobalScope] = useState(true);
  const [baseDraft, setBaseDraft] = useState<Record<string, number> | null>(null);
  const [mandateDraft, setMandateDraft] = useState<{
    exchange: QuantSource;
    enabled: boolean;
    max_daily_loss: number;
    max_drawdown: number;
    max_slippage: number;
    max_positions: number;
    max_orders_per_hour: number;
    max_consecutive_losses: number;
    cooldown_seconds: number;
  } | null>(null);
  const [auditTab, setAuditTab] = useState<"admissions" | "journals" | "events" | "identities">("admissions");
  const [auditPage, setAuditPage] = useState(0);
  const [auditPageSize, setAuditPageSize] = useState(10);
  const [exposurePage, setExposurePage] = useState(0);
  const [confirmEmergencyStop, setConfirmEmergencyStop] = useState(false);

  // Tab 3 dedicated runtime/connections state
  const [connService, setConnService] = useState("postgresql");
  const [connDraft, setConnDraft] = useState<ConnectionFields>({});
  const [connSavedOverride, setConnSavedOverride] = useState<ServiceConnections>();
  const [connProbe, setConnProbe] = useState<Record<string, unknown>>();
  const [connBusy, setConnBusy] = useState(false);
  const [connMsg, setConnMsg] = useState("");
  const [connErr, setConnErr] = useState("");
  const [compatPage, setCompatPage] = useState(0);

  // Shared UI status
  const [savingRisk, setSavingRisk] = useState(false);
  const [riskNotice, setRiskNotice] = useState("");
  const [riskError, setRiskError] = useState("");
  const [probes, setProbes] = useState<Record<number, ProbeSnapshot>>({});
  const [probingId, setProbingId] = useState<number | null>(null);
  const [healthBusy, setHealthBusy] = useState(false);
  const [healthNotice, setHealthNotice] = useState("");
  const [actionError, setActionError] = useState("");
  const [modalTarget, setModalTarget] = useState<{ connection?: TradingConnection; preferredSource: string } | null>(null);

  useEffect(() => {
    const sync = () => setSection(readSettingsSection());
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  function chooseSection(next: SettingsSection) {
    setSection(next);
    const href = quantHref("settings", undefined, "CRYPTO", next === "exchanges" ? undefined : next);
    if (location.hash !== href) history.replaceState(history.state, "", href);
  }

  function resetDrafts() {
    setDraftStopRiskPct(null);
    setDraftMarginEntryPct(null);
    setDraftMaxLev(null);
    setDraftMarginTotalPct(null);
    setBaseDraft(null);
    setMandateDraft(null);
    setRiskNotice("");
    setRiskError("");
  }

  // Real data queries (unified across Crypto + US Equity)
  const connectionsQuery = useQuantQuery<{ items: TradingConnection[] }>(
    "/api/quant/trading/connections",
    revision,
    CONNECTIONS_LISTS,
    60_000,
  );
  const allAccountsQuery = useQuantQuery<{ accounts: QuantAccount[] }>(
    "/api/quant/accounts",
    revision,
    ACCOUNTS_LISTS,
    60_000,
  );
  const overviewQuery = useQuantQuery<TradingOverview>("/api/quant/trading/overview", revision, CONNECTIONS_LISTS, 60_000);
  const marketRiskQuery = useQuantQuery<QuantMarketRisk>(
    "/api/quant/trading/market-risk",
    revision,
    MARKET_RISK_LISTS,
    30_000,
  );
  const marketCapitalQuery = useQuantQuery<QuantMarketCapitalObservation>(
    "/api/quant/trading/market-capital",
    revision,
    CAPITAL_LISTS,
    60_000,
  );

  const allAccounts = allAccountsQuery?.data?.accounts ?? [];
  const activeAccount = allAccounts.find((a) => String(a.id) === selectedAccountId) ?? allAccounts[0];
  const activeIsEquity = activeAccount?.market_type === "US_EQUITY";

  const cryptoRiskQuery = useQuantQuery<TradingRisk>(
    activeAccount && !activeIsEquity ? `/api/quant/trading/risk?account_id=${activeAccount.id}` : null,
    revision,
    RISK_LISTS,
    30_000,
  );
  const equityRiskQuery = useQuantQuery<EquityRiskSettings>(
    activeAccount && activeIsEquity ? `/api/quant/trading/risk-settings?market_type=US_EQUITY&account_id=${activeAccount.id}` : null,
    revision,
    NO_LISTS,
    30_000,
  );
  const runtimeQuery = useQuantQuery<RuntimeLite>("/api/quant/settings/runtime", revision, NO_LISTS, 60_000);
  const servicesQuery = useQuantQuery<ServicesHealth>("/api/quant/settings/services", revision, NO_LISTS, 30_000);
  const serviceConnsQuery = useQuantQuery<ServiceConnections>(
    section === "runtime" ? "/api/quant/settings/connections" : null,
    revision,
    NO_LISTS,
  );
  const compatQuery = useQuantQuery<CompatibilityMap>(
    section === "runtime" ? "/api/quant/settings/compatibility" : null,
    revision,
    NO_LISTS,
  );

  const serverLimits = activeIsEquity ? equityRiskQuery?.data?.limits : cryptoRiskQuery?.data?.limits;
  const serverMandate = activeIsEquity ? equityRiskQuery?.data?.mandate : cryptoRiskQuery?.data?.mandate;
  const mandateEnabled = Boolean(serverMandate?.enabled);

  // Derived Tab 1 slider values
  const stopRiskPct = draftStopRiskPct ?? Number(((serverLimits?.stop_risk ?? 0.015) * 100).toFixed(2));
  const marginEntryPct = draftMarginEntryPct ?? Number(((serverLimits?.margin_per_entry ?? 0.15) * 100).toFixed(1));
  const maxLev = draftMaxLev ?? Number(serverLimits?.max_leverage ?? 3);
  const marginTotalPct = draftMarginTotalPct ?? Number(((serverLimits?.margin_total ?? 0.4) * 100).toFixed(1));

  // Derived Tab 2 unified risk values
  const effBase = baseDraft ?? {
    max_leverage: Number(serverLimits?.max_leverage ?? 3),
    stop_risk: Number(((serverLimits?.stop_risk ?? 0.015) * 100).toFixed(2)),
    margin_per_entry: Number(((serverLimits?.margin_per_entry ?? 0.15) * 100).toFixed(1)),
    margin_total: Number(((serverLimits?.margin_total ?? 0.4) * 100).toFixed(1)),
    entry_deviation: Number(((serverLimits?.entry_deviation ?? 0.003) * 100).toFixed(2)),
    stop_min: Number(((serverLimits?.stop_min ?? 0.005) * 100).toFixed(2)),
    take_profit_min: Number(((serverLimits?.take_profit_min ?? 0.01) * 100).toFixed(2)),
    position_portion_tolerance: Number((((serverLimits as Record<string, number> | undefined)?.position_portion_tolerance ?? 0.05) * 100).toFixed(1)),
  };

  const serverMandateLimits = (serverMandate?.limits ?? {}) as Record<string, number>;
  const effMandate = mandateDraft ?? {
    exchange: (serverMandate?.exchange ?? "binance") as QuantSource,
    enabled: Boolean(serverMandate?.enabled),
    max_daily_loss: Number((((serverMandateLimits.max_daily_loss ?? (cryptoRiskQuery?.data?.mandate?.max_daily_loss_ratio ?? 0.04)) * 100)).toFixed(2)),
    max_drawdown: Number((((serverMandateLimits.max_drawdown ?? (cryptoRiskQuery?.data?.mandate?.max_drawdown_ratio ?? 0.1)) * 100)).toFixed(2)),
    max_slippage: Number((((serverMandateLimits.max_slippage ?? 0.002) * 100)).toFixed(2)),
    max_positions: Number(serverMandateLimits.max_positions ?? cryptoRiskQuery?.data?.mandate?.max_positions ?? 2),
    max_orders_per_hour: Number(serverMandateLimits.max_orders_per_hour ?? 4),
    max_consecutive_losses: Number(serverMandateLimits.max_consecutive_losses ?? 3),
    cooldown_seconds: Number(serverMandateLimits.cooldown_seconds ?? 3600),
  };

  async function saveQuickRiskParameters() {
    if (!activeAccount) return;
    setSavingRisk(true);
    setRiskNotice("");
    setRiskError("");
    try {
      const base = serverLimits ?? {};
      const payloadLimits: Record<string, number> = {
        max_leverage: Math.max(1, Math.min(100, Math.round(maxLev))),
        margin_per_entry: Number((marginEntryPct / 100).toFixed(4)),
        margin_total: Number((marginTotalPct / 100).toFixed(4)),
        stop_risk: Number((stopRiskPct / 100).toFixed(4)),
        entry_deviation: Number(base.entry_deviation ?? 0.003),
        stop_min: Number(base.stop_min ?? 0.005),
        take_profit_min: Number(base.take_profit_min ?? 0.01),
        ...(activeIsEquity ? {} : { position_portion_tolerance: Number((base as Record<string, number>).position_portion_tolerance ?? 0.05) }),
      };
      await api("/api/quant/trading/risk-settings", {
        method: "POST",
        body: JSON.stringify({
          account_id: activeAccount.id,
          ...(activeIsEquity ? { market_type: "US_EQUITY" } : {}),
          limits: payloadLimits,
        }),
      });
      resetDrafts();
      setRiskNotice(qtr("Risk parameters applied.", "风险参数已保存并生效。"));
      setRevision((r) => r + 1);
    } catch (failure) {
      setRiskError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setSavingRisk(false);
    }
  }

  async function saveBaseLimits() {
    if (!activeAccount) return;
    setSavingRisk(true);
    setRiskNotice("");
    setRiskError("");
    try {
      const limitsPayload: Record<string, number> = {
        max_leverage: Math.max(1, Math.min(100, Math.round(effBase.max_leverage))),
        stop_risk: Number((effBase.stop_risk / 100).toFixed(4)),
        margin_per_entry: Number((effBase.margin_per_entry / 100).toFixed(4)),
        margin_total: Number((effBase.margin_total / 100).toFixed(4)),
        entry_deviation: Number((effBase.entry_deviation / 100).toFixed(4)),
        stop_min: Number((effBase.stop_min / 100).toFixed(4)),
        take_profit_min: Number((effBase.take_profit_min / 100).toFixed(4)),
        ...(activeIsEquity ? {} : { position_portion_tolerance: Number((effBase.position_portion_tolerance / 100).toFixed(4)) }),
      };
      await api("/api/quant/trading/risk-settings", {
        method: "POST",
        body: JSON.stringify({
          account_id: activeAccount.id,
          ...(activeIsEquity ? { market_type: "US_EQUITY" } : {}),
          limits: limitsPayload,
        }),
      });
      setBaseDraft(null);
      setRiskNotice(qtr("Base risk limits saved.", "基础仓位与止损边界已保存。"));
      setRevision((r) => r + 1);
    } catch (failure) {
      setRiskError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setSavingRisk(false);
    }
  }

  async function saveLiveMandate() {
    if (!activeAccount) return;
    setSavingRisk(true);
    setRiskNotice("");
    setRiskError("");
    try {
      await api("/api/quant/trading/live-mandate", {
        method: "POST",
        body: JSON.stringify({
          account_id: activeAccount.id,
          exchange: effMandate.exchange,
          enabled: effMandate.enabled,
          expected_revision: serverMandate?.revision ?? 0,
          limits: {
            symbols: (serverMandate?.limits as { symbols?: string[] } | undefined)?.symbols ?? [],
            max_trade_risk: Number((effBase.stop_risk / 100).toFixed(4)),
            max_daily_loss: Number((effMandate.max_daily_loss / 100).toFixed(4)),
            max_drawdown: Number((effMandate.max_drawdown / 100).toFixed(4)),
            max_slippage: Number((effMandate.max_slippage / 100).toFixed(4)),
            max_positions: Math.max(1, Math.round(effMandate.max_positions)),
            max_orders_per_hour: Math.max(1, Math.round(effMandate.max_orders_per_hour)),
            max_consecutive_losses: Math.max(1, Math.round(effMandate.max_consecutive_losses)),
            cooldown_seconds: Math.max(60, Math.round(effMandate.cooldown_seconds)),
          },
        }),
      });
      setMandateDraft(null);
      setRiskNotice(qtr("Live mandate updated.", "实盘执行授权与熔断配置已保存。"));
      setRevision((r) => r + 1);
    } catch (failure) {
      setRiskError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setSavingRisk(false);
    }
  }

  async function triggerEmergencyStop() {
    if (!activeAccount) return;
    setSavingRisk(true);
    setRiskNotice("");
    setRiskError("");
    try {
      await api("/api/quant/trading/emergency-stop", {
        method: "POST",
        body: JSON.stringify({
          account_id: activeAccount.id,
          exchange: effMandate.exchange,
          expected_revision: serverMandate?.revision ?? 0,
        }),
      });
      setConfirmEmergencyStop(false);
      setMandateDraft(null);
      setRiskNotice(qtr("Emergency stop executed.", "紧急停止指令已下发，实盘授权已关闭。"));
      setRevision((r) => r + 1);
    } catch (failure) {
      setRiskError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setSavingRisk(false);
    }
  }

  async function verifyIdentityDirect(accountIdNum: number, exchange: string) {
    setSavingRisk(true);
    setRiskError("");
    setRiskNotice("");
    try {
      await api("/api/quant/trading/verify-identity", {
        method: "POST",
        body: JSON.stringify({ account_id: accountIdNum, exchange }),
      });
      setRiskNotice(`${exchange}: ${t("trading.identityVerified")}`);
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
    setHealthNotice("");
    const t0 = performance.now();
    try {
      const res = await api<TradingConnectionObservation>("/api/quant/trading/connection-probe", {
        method: "POST",
        body: JSON.stringify({ id: connId }),
        timeoutMs: 35_000,
      });
      const latency_ms = Math.max(1, Math.round(performance.now() - t0));
      setProbes((prev) => ({ ...prev, [connId]: { ...res, latency_ms } }));
      if (res.probe_status === "failed" || res.probe_error) {
        setActionError(
          qtr(
            `Exchange probe failed: ${res.probe_error ?? "Verify API key permissions, IP whitelist, or network reachability."}`,
            `交易所连接测试失败：${res.probe_error ?? "请检查 API 密钥权限、IP 白名单或主网连通性。"}`,
          ),
        );
      } else {
        setHealthNotice(
          qtr(
            `Connection verified (${latency_ms}ms) · ${res.venue_capable ? "Trading capable" : "Read-only / check permissions"}`,
            `交易所连接测试成功（${latency_ms}ms）· ${res.venue_capable ? "读写权限正常" : "连通正常，请核对交易权限"}`,
          ),
        );
      }
    } catch (failure) {
      if (failure instanceof ApiError && (failure.status === 502 || failure.status === 504)) {
        setActionError(
          qtr(
            "Exchange connection probe could not verify credentials. Check API key permissions, IP whitelist, or exchange network reachability.",
            "交易所连接验证失败：请核对 API 密钥权限、IP 白名单或当前服务器到交易所主网的连通性。",
          ),
        );
      } else {
        setActionError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
      }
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
      const okSvc = services?.services?.filter((s) => /^(ok|up|healthy|active|connected|available)$/i.test(s.status)).length ?? 0;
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

  async function saveServiceConn() {
    setConnBusy(true);
    setConnErr("");
    setConnMsg("");
    try {
      const reply = await api<ServiceConnections>("/api/quant/settings/connections", {
        method: "POST",
        body: JSON.stringify({ config: { [connService]: connDraft } }),
      });
      setConnSavedOverride(reply);
      setConnDraft({});
      setConnMsg(t("quant.settingsSaved"));
      setRevision((r) => r + 1);
    } catch (failure) {
      setConnErr(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setConnBusy(false);
    }
  }

  async function probeServiceConn() {
    setConnBusy(true);
    setConnErr("");
    setConnProbe(undefined);
    try {
      const reply = await api<Record<string, unknown>>("/api/quant/settings/connections/probe", {
        method: "POST",
        body: JSON.stringify({ service: connService, config: connDraft }),
      });
      setConnProbe(reply);
    } catch (failure) {
      setConnErr(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setConnBusy(false);
    }
  }

  // Venue cards (unified Crypto + US Equity)
  const realConnections = connectionsQuery?.data?.items ?? [];
  const overviewItem = overviewQuery?.data?.items.find((item) => item.id === activeAccount?.id) ?? overviewQuery?.data?.items[0];
  const capitalIdentities = marketCapitalQuery?.data?.identities ?? [];
  const venueIdentity = (venueName: QuantSource) => capitalIdentities.find((id) => id.venue === venueName);

  const venueCards =
    realConnections.length > 0
      ? realConnections.map((conn, idx) => {
          const probe = probes[conn.id];
          const idObs = venueIdentity(conn.exchange);
          const ovEq = overviewItem?.equity[conn.exchange]?.equity;
          const equityVal = probe?.equity ?? idObs?.venue_reported_equity ?? ovEq ?? null;
          const availableVal = probe?.available_balance ?? idObs?.venue_reported_available ?? null;
          const posCount = idObs?.positions?.length ?? null;
          const boundNames = conn.bound_traders.map((b) => b.name).join(", ");
          const addr = maskIdentifier(conn.public_address || conn.master_wallet_address);
          return {
            key: `conn-${conn.id}`,
            exchange: conn.exchange,
            title: conn.name || (conn.exchange === "binance" ? qtr("Binance Mainnet", "Binance 币安主网") : qtr("Hyperliquid Mainnet", "Hyperliquid 主网")),
            tag: conn.exchange === "binance" ? (idx === 0 ? qtr("Primary Venue", "主交易所") : qtr("Mainnet", "主网接入")) : qtr("Mainnet", "主网接入"),
            connection: conn,
            equityVal,
            equityCurrency: probe?.balance_currency ?? "USD",
            availableVal,
            positionsOrLev: posCount != null ? `${posCount} ${qtr("pos", "个")}` : `${conn.default_leverage}x / ${conn.max_leverage}x`,
            positionsLabel: posCount != null ? qtr("Open Positions", "持仓数") : qtr("Leverage Cap", "默认/上限杠杆"),
            boundCount: conn.bound_traders.length,
            metaLine:
              conn.exchange === "binance"
                ? `${qtr("API ID", "标识")}: ${addr} | ${qtr("Env", "环境")}: ${conn.environment} | ${qtr("Bound", "绑定")}: ${boundNames || "—"}`
                : `${qtr("Wallet", "主钱包")}: ${addr} | ${qtr("Env", "环境")}: ${conn.environment} | ${qtr("Bound", "绑定")}: ${boundNames || "—"}`,
            latencyMs: probe?.latency_ms,
            connected: conn.is_active,
          };
        })
      : (["binance", "hyperliquid"] as const).map((ex) => {
          const idObs = venueIdentity(ex);
          const ovEq = overviewItem?.equity[ex]?.equity;
          return {
            key: `slot-${ex}`,
            exchange: ex,
            title: ex === "binance" ? qtr("Binance Mainnet", "Binance 币安主网") : qtr("Hyperliquid Mainnet", "Hyperliquid 主网"),
            tag: ex === "binance" ? qtr("Primary Venue", "主交易所") : qtr("Mainnet", "主网接入"),
            connection: undefined as TradingConnection | undefined,
            equityVal: idObs?.venue_reported_equity ?? ovEq ?? null,
            equityCurrency: "USD",
            availableVal: idObs?.venue_reported_available ?? null,
            positionsOrLev: "—",
            positionsLabel: qtr("Open Positions", "持仓数"),
            boundCount: 0,
            metaLine:
              ex === "binance"
                ? qtr("Click Credentials to bind Binance mainnet API Key.", "点击「配置凭证」接入币安主网 API 密钥与账户绑定。")
                : qtr("Click Credentials to bind Hyperliquid wallet & agent key.", "点击「配置凭证」接入 Hyperliquid 主钱包与代理密钥。"),
            latencyMs: undefined as number | undefined,
            connected: false,
          };
        });

  const activeCardKey = selectedConnKey || venueCards[0]?.key || "";
  const safeConnPage = Math.min(connPage, Math.max(0, Math.ceil(venueCards.length / connPageSize) - 1));
  const pagedVenueCards = venueCards.slice(safeConnPage * connPageSize, (safeConnPage + 1) * connPageSize);

  const safeAccPage = Math.min(accPage, Math.max(0, Math.ceil(allAccounts.length / accPageSize) - 1));
  const pagedAccounts = allAccounts.slice(safeAccPage * accPageSize, (safeAccPage + 1) * accPageSize);

  // Runtime summary items
  const servicesList = servicesQuery?.data?.services ?? [];
  const workersList = servicesQuery?.data?.workers ?? [];
  const pgSvc = servicesList.find((s) => /postgres/i.test(s.id));
  const chSvc = servicesList.find((s) => /clickhouse/i.test(s.id));
  const redisSvc = servicesList.find((s) => /redis/i.test(s.id));
  const gbrainEnabled =
    runtimeQuery?.data?.features?.gbrain_enabled === true ||
    Boolean(runtimeQuery?.data?.memory_source && runtimeQuery.data.memory_source !== "disabled");

  const effectiveServiceConns = connSavedOverride ?? serviceConnsQuery?.data;
  const serviceKeys = effectiveServiceConns ? Object.keys(effectiveServiceConns.config) : ["postgresql", "clickhouse", "redis", "gbrain"];
  const activeConnKey = serviceKeys.includes(connService) ? connService : (serviceKeys[0] ?? "postgresql");
  const activeConnFields = effectiveServiceConns?.config[activeConnKey] ?? {};
  const activeConnSecret = SERVICE_SECRETS[activeConnKey];

  const compatRows = compatQuery?.data
    ? Object.entries(compatQuery.data).flatMap(([group, res]) =>
        res.tables.map((tb) => ({
          group,
          status: res.status,
          table: tb.table,
          issues: [
            ...tb.missing,
            ...(tb.type_mismatches ?? []).map((m) => `${m.column}: ${m.actual} → ${m.expected}`),
          ],
        })),
      )
    : [];
  const compatPageSize = 5;
  const safeCompatPage = Math.min(compatPage, Math.max(0, Math.ceil(compatRows.length / compatPageSize) - 1));
  const pagedCompatRows = compatRows.slice(safeCompatPage * compatPageSize, (safeCompatPage + 1) * compatPageSize);

  // Tab 2 cross-market exposure rows
  const exposureAccounts = (marketRiskQuery?.data?.accounts ?? []).filter(
    (acc) => globalScope || !activeAccount || acc.account_id === activeAccount.id,
  );
  const exposurePageSize = 4;
  const safeExposurePage = Math.min(exposurePage, Math.max(0, Math.ceil(exposureAccounts.length / exposurePageSize) - 1));
  const pagedExposureAccounts = exposureAccounts.slice(safeExposurePage * exposurePageSize, (safeExposurePage + 1) * exposurePageSize);

  // Tab 2 bottom audit rows
  const admissions = cryptoRiskQuery?.data?.admissions ?? [];
  const journals = cryptoRiskQuery?.data?.journals ?? [];
  const events = cryptoRiskQuery?.data?.events ?? [];
  const auditTotal =
    auditTab === "admissions"
      ? admissions.length
      : auditTab === "journals"
        ? journals.length
        : auditTab === "events"
          ? events.length
          : capitalIdentities.length;
  const safeAuditPage = Math.min(auditPage, Math.max(0, Math.ceil(auditTotal / auditPageSize) - 1));

  const tabs: Array<{ id: SettingsSection; label: string; icon: typeof Landmark }> = [
    { id: "exchanges", label: qtr("Exchanges", "交易所接入", "交易所接入"), icon: Landmark },
    { id: "risk", label: qtr("Risk Parameters", "风险参数", "風險參數"), icon: Shield },
    { id: "runtime", label: qtr("Runtime & Storage", "运行连接与存储", "運行連接與儲存"), icon: Database },
  ];

  const isDirtyQuickRisk =
    draftStopRiskPct !== null || draftMarginEntryPct !== null || draftMaxLev !== null || draftMarginTotalPct !== null;

  return (
    <section className="qx-page qx-page-fit !gap-2.5">
      {/* Unified Header matching proto_02_settings_tab1_exchanges.png */}
      <header className="qx-card shrink-0 flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl border border-accent-border/55 bg-raised text-accent-text shadow-[0_0_14px_rgba(19,186,255,0.2)]">
            <Settings size={18} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold tracking-tight text-ink">{qtr("System Settings", "系统设置", "系統設定")}</h2>
              <span className="rounded-md border border-accent-border/40 bg-raised px-2 py-0.5 text-[10px] font-medium text-accent-text">
                {qtr("Shared Crypto + US Equity", "加密 / 美股共用一套")}
              </span>
            </div>
            <p className="truncate text-[11px] text-ink-secondary">
              {qtr(
                "Unified exchange connections, risk boundaries & infrastructure (Research Config lives in Factor Strategy Lab); AI models reuse OpenMausBot global settings.",
                "统一管理交易所接入、风控边界与基础设施连接（研究配置已归位至「因子策略实验室」）；AI 模型与登录复用 OpenMausBot 全局设置。",
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "overview" })}
            className="inline-flex min-h-8 items-center gap-1 rounded-lg px-2 text-xs font-medium text-accent-text transition hover:bg-raised"
          >
            {qtr("OpenMausBot Global Models", "OpenMausBot 全局模型设置")}
            <ArrowUpRight size={13} aria-hidden="true" />
          </button>
          <QuantThemeQuickButton compact />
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
            onClick={() => (isDirtyQuickRisk ? void saveQuickRiskParameters() : setRevision((r) => r + 1))}
            className="qx-pill-active inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-semibold disabled:opacity-55"
          >
            {isDirtyQuickRisk ? <Save size={13} aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
            {qtr("Save All Settings", "保存全部设置")}
          </button>
        </div>
      </header>

      {/* 3 Clean Full-Width Sub-Tabs (NO Research Config tab here) */}
      <div role="tablist" aria-label={qtr("Settings sections", "系统设置分区")} className="shrink-0 grid grid-cols-3 gap-2">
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

      {(actionError || connectionsQuery?.error || allAccountsQuery?.error) && (
        <p role="alert" className="shrink-0 rounded-lg border border-danger/40 bg-card px-3 py-1.5 text-xs text-danger">
          {actionError || connectionsQuery?.error || allAccountsQuery?.error}
        </p>
      )}
      {healthNotice && (
        <p role="status" className="shrink-0 rounded-lg border border-success/40 bg-success/10 px-3 py-1.5 text-xs text-success">
          {healthNotice}
        </p>
      )}

      {/* TAB 1: 交易所接入 (Refined v17_09, Shared Crypto + US Equity) */}
      {section === "exchanges" && (
        <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1.42fr)_clamp(340px,33cqw,490px)]">
          {/* Left Column */}
          <div className="flex min-h-0 min-w-0 flex-col gap-2.5">
            {/* Exchange Connection Cards */}
            <section className="qx-card shrink-0 space-y-2.5 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-ink">{qtr("Exchange Access & Account Binding", "交易所接入与账户绑定")}</h3>
                <button
                  type="button"
                  onClick={() => setModalTarget({ preferredSource: "binance" })}
                  className="inline-flex min-h-7 items-center gap-1 rounded-lg border border-accent-border/55 bg-raised px-2.5 text-xs font-medium text-accent-text hover:bg-raised-hover"
                >
                  <Plus size={13} aria-hidden="true" />
                  {qtr("Add Exchange Connection", "添加交易所连接")}
                </button>
              </div>

              <div className="space-y-2.5">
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

                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`grid size-6 shrink-0 place-items-center rounded-md text-[10px] font-bold ${
                            isBinance
                              ? "border border-amber-400/40 bg-amber-400/20 text-amber-300"
                              : "border border-emerald-400/40 bg-emerald-400/20 text-emerald-300"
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

                      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-3">
                        <dl className="grid min-w-0 flex-1 grid-cols-2 gap-x-4 gap-y-1.5 tabular-nums sm:grid-cols-4">
                          <div>
                            <dt className="text-[10px] text-ink-tertiary">{qtr("Account Equity", "账户权益")}</dt>
                            <dd className="mt-0.5 truncate text-sm font-bold text-ink sm:text-base">{fmtMoney(card.equityVal, card.equityCurrency)}</dd>
                          </div>
                          <div>
                            <dt className="text-[10px] text-ink-tertiary">
                              {isBinance ? qtr("Available Balance", "可用余额") : qtr("Available Margin", "可用保证金")}
                            </dt>
                            <dd className="mt-0.5 truncate text-sm font-bold text-ink sm:text-base">{fmtMoney(card.availableVal, card.equityCurrency)}</dd>
                          </div>
                          <div>
                            <dt className="text-[10px] text-ink-tertiary">{card.positionsLabel}</dt>
                            <dd className="mt-0.5 truncate font-mono text-sm font-semibold text-ink">{card.positionsOrLev}</dd>
                          </div>
                          <div>
                            <dt className="text-[10px] text-ink-tertiary">{qtr("Bound Accounts", "绑定账户")}</dt>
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
            </section>

            {/* Unified Accounts & Live Execution Gate Table */}
            <section className="qx-card flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="shrink-0 flex items-center justify-between border-b border-hairline px-3.5 py-2">
                <h3 className="text-sm font-semibold text-ink">{qtr("Accounts & Live Execution Gate", "账户与实盘执行门禁")}</h3>
                <span className="text-xs text-ink-tertiary tabular-nums">
                  {qtr(`${allAccounts.length} accounts (Crypto + US Equity)`, `共 ${allAccounts.length} 个账户（加密 + 美股统一管控）`)}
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
                        const overviewAcc = overviewQuery?.data?.items.find((it) => it.id === acc.id);
                        const isLive = isSelected
                          ? mandateEnabled
                          : Boolean(overviewAcc && /LIVE/i.test(overviewAcc.execution_mode));
                        const activeFlag = acc.is_active === "true";
                        return (
                          <tr
                            key={acc.id}
                            onClick={() => {
                              setSelectedAccountId(String(acc.id));
                              resetDrafts();
                            }}
                            className={`cursor-pointer transition hover:bg-raised/50 ${
                              isSelected ? "bg-raised/70 shadow-[inset_3px_0_0_var(--color-accent)]" : ""
                            }`}
                          >
                            <td className="px-3 py-2 font-medium text-ink">{acc.name}</td>
                            <td className="px-3 py-2 text-ink-secondary" translate="no">
                              {boundConn ? (boundConn.exchange === "binance" ? "Binance" : "Hyperliquid") : "—"}
                            </td>
                            <td className="px-3 py-2">
                              <span
                                className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                                  isEqAcc
                                    ? "border-amber-400/45 bg-amber-400/10 text-amber-300"
                                    : "border-accent-border/45 bg-raised text-accent-text"
                                }`}
                              >
                                {isEqAcc ? qtr("US Equity", "美股代币") : qtr("Crypto", "加密市场")}
                              </span>
                            </td>
                            <td className="px-3 py-2">
                              <span className="inline-flex items-center gap-2">
                                <span
                                  className={`inline-flex h-4 w-7 items-center rounded-full border p-0.5 ${
                                    isLive ? "justify-end border-success/60 bg-success/30" : "justify-start border-hairline bg-control"
                                  }`}
                                >
                                  <span className={`size-2.5 rounded-full ${isLive ? "bg-success" : "bg-ink-tertiary"}`} />
                                </span>
                                <span className={`font-mono text-[11px] ${isLive ? "font-semibold text-success" : "text-ink-tertiary"}`}>
                                  {isLive ? qtr("ON Live", "ON 实盘运行") : qtr("OFF Protected", "OFF 保护关闭")}
                                </span>
                              </span>
                            </td>
                            <td className="px-3 py-2">
                              <span className={activeFlag ? "font-medium text-success" : "text-ink-tertiary"}>
                                {activeFlag ? qtr("Normal", "正常") : qtr("Paused", "已停用")}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-end">
                              <button type="button" className="me-3 min-h-8 text-xs font-medium text-accent-text hover:underline"
                                onClick={event => { event.stopPropagation(); setProfileAccount(acc); }}>
                                {qtr("Market context", "市场上下文")}
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSelectedAccountId(String(acc.id));
                                  resetDrafts();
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
                total={allAccounts.length}
                pageSizes={[4, 10, 20]}
                onPageChange={setAccPage}
                onPageSizeChange={(n) => {
                  setAccPageSize(n);
                  setAccPage(0);
                }}
              />
            </section>
          </div>

          {/* Right Column: Risk Sliders + Appearance & Infrastructure Summary */}
          <aside className="flex min-h-0 min-w-0 flex-col gap-2.5 overflow-hidden">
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
                  <span className="shrink-0 rounded-md border border-accent-border/45 bg-raised px-2 py-0.5 text-[10px] font-medium text-accent-text">
                    {activeAccount.name}
                  </span>
                )}
              </div>

              <div className="min-h-0 flex-1 space-y-3.5 overflow-auto py-3">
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
                  label={qtr("Entry Margin Limit", "单次开仓保证金")}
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
                  label={qtr("Max Total Exposure", "单品种最大敞口")}
                  value={marginTotalPct}
                  min={1}
                  max={100}
                  step={1}
                  unit="%"
                  disabled={!activeAccount || savingRisk}
                  onChange={setDraftMarginTotalPct}
                />

                <div className="rounded-lg border border-hairline bg-control/70 px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink">
                      {qtr("Live Execution Safety Lock", "实盘执行安全锁")}
                      <Lock size={12} className="text-warning" aria-hidden="true" />
                    </span>
                    <div className="flex items-center gap-2">
                      <ToggleSwitch
                        checked={mandateEnabled}
                        label={qtr("Open Risk tab to configure live gate", "前往风险参数配置实盘开关")}
                        onChange={() => chooseSection("risk")}
                      />
                      <span className={`font-mono text-[11px] font-semibold ${mandateEnabled ? "text-success" : "text-ink-tertiary"}`}>
                        {mandateEnabled ? "ON" : "OFF"}
                      </span>
                    </div>
                  </div>
                  <p className="mt-1 text-[10px] text-ink-tertiary">
                    {qtr(
                      "Default OFF: requires approved strategy & explicit real-account gate in Risk tab.",
                      "默认关闭：需策略审批通过且在「风险参数」显式开启真实账户门禁。",
                    )}
                  </p>
                </div>

                {riskNotice && (
                  <p role="status" className="inline-flex items-center gap-1.5 text-xs text-success">
                    <CheckCircle2 size={13} aria-hidden="true" />
                    {riskNotice}
                  </p>
                )}
                {riskError && <p role="alert" className="text-xs text-danger">{riskError}</p>}
              </div>

              <div className="shrink-0 pt-1">
                <button
                  type="button"
                  disabled={!activeAccount || savingRisk}
                  onClick={() => void saveQuickRiskParameters()}
                  className="min-h-9 w-full rounded-lg border border-accent bg-accent/15 px-3 text-xs font-semibold text-accent-text shadow-[0_0_12px_rgba(19,186,255,0.16)] transition hover:bg-accent/25 disabled:opacity-50"
                >
                  {savingRisk ? qtr("Applying…", "正在保存…") : qtr("Apply Risk Parameters", "应用风险参数")}
                </button>
              </div>
            </section>

            {/* Right Bottom Card: 外观主题与基础设施摘要 (NO Research Config here!) */}
            <section className="qx-card shrink-0 space-y-2 p-3.5">
              <div className="flex items-center justify-between border-b border-hairline pb-2">
                <h3 className="text-sm font-semibold text-ink">{qtr("Appearance & Infrastructure Summary", "外观主题与基础设施摘要")}</h3>
                <button type="button" onClick={() => chooseSection("runtime")} className="text-xs text-accent-text hover:underline">
                  {qtr("Details →", "详细配置 →")}
                </button>
              </div>
              <dl className="divide-y divide-hairline text-xs">
                <div className="flex items-center justify-between gap-2 py-1.5">
                  <dt className="text-ink-secondary">{qtr("Quant Background", "量化模块背景色")}</dt>
                  <dd className="flex flex-wrap gap-1">
                    {QUANT_THEMES.map((item) => (
                      <button
                        key={item}
                        type="button"
                        onClick={() => setTheme(item)}
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-medium transition ${
                          theme === item
                            ? "border-accent bg-raised text-accent-text"
                            : "border-hairline bg-control text-ink-secondary hover:text-ink"
                        }`}
                      >
                        {quantThemeLabel(item)}
                      </button>
                    ))}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2 py-1.5">
                  <dt className="text-ink-secondary">PostgreSQL / ClickHouse</dt>
                  <dd>
                    <span className="rounded-full border border-success/40 bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success">
                      {pgSvc?.status && chSvc?.status ? `${pgSvc.status} · ${chSvc.status}` : qtr("Online", "在线")}
                    </span>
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
                  <dt className="text-ink-secondary">{qtr("AI Models & Auth", "AI 模型与登录体系")}</dt>
                  <dd className="truncate font-medium text-ink">{qtr("OpenMausBot Global", "复用 OpenMausBot 全局设置")}</dd>
                </div>
              </dl>
            </section>
          </aside>
        </div>
      )}

      {/* TAB 2: 风险参数 (Unified Crypto + US Equity, ZERO stacked legacy panels) */}
      {section === "risk" && (
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden">
          {/* Control Strip */}
          <div className="qx-card shrink-0 flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-2 text-ink-secondary">
                <span>{qtr("Account:", "当前账户：")}</span>
                <select
                  aria-label={t("quant.account")}
                  className={CONTROL}
                  value={activeAccount?.id ?? ""}
                  disabled={!activeAccount}
                  onChange={(e) => {
                    setSelectedAccountId(e.target.value);
                    resetDrafts();
                  }}
                >
                  {allAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.name} ({acc.market_type === "US_EQUITY" ? qtr("US Equity", "美股代币") : qtr("Crypto", "加密市场")})
                    </option>
                  ))}
                </select>
              </label>
              <div className="inline-flex items-center gap-2">
                <ToggleSwitch
                  checked={globalScope}
                  label={qtr("Cross-market global exposure view", "跨市场全局敞口视图")}
                  onChange={() => {
                    setGlobalScope((v) => !v);
                    setExposurePage(0);
                  }}
                />
                <span className="text-ink-secondary">{qtr("Global Cross-Market Exposure (Crypto + US Equity)", "跨市场全局敞口视图（加密 + 美股）")}</span>
              </div>
              <span className="rounded-full border border-success/40 bg-success/15 px-2.5 py-0.5 text-[11px] font-medium text-success">
                ● {qtr("Shared Collateral Deduplication Active", "共享抵押品防重算已启用")}
              </span>
            </div>
            <button type="button" onClick={() => setRevision((r) => r + 1)} className={`${CONTROL} inline-flex items-center gap-1.5 hover:bg-raised`}>
              <RefreshCw size={12} aria-hidden="true" />
              {qtr("Refresh Risk State", "刷新风控态")}
            </button>
          </div>

          {riskNotice && <p role="status" className="shrink-0 text-xs text-success">{riskNotice}</p>}
          {riskError && <p role="alert" className="shrink-0 text-xs text-danger">{riskError}</p>}

          {/* Upper 2-Column Risk Forms + Read-Only Cross-Market Monitor */}
          <div className="grid shrink-0 gap-2.5 lg:grid-cols-[1.15fr_1fr]">
            {/* Left: Base Risk + Live Mandate */}
            <div className="qx-card flex flex-col gap-2.5 p-3">
              {/* Base Risk Limits */}
              <div className="flex items-center justify-between gap-2">
                <strong className="text-xs font-semibold text-ink sm:text-sm">
                  {qtr("1. Base Position & Stop Boundaries (Shared)", "一、基础仓位与止损边界（加密 & 美股共用）")}
                </strong>
                <button
                  type="button"
                  disabled={!activeAccount || savingRisk}
                  onClick={() => void saveBaseLimits()}
                  className="qx-pill-active min-h-7 rounded-md border px-2.5 text-[11px] font-medium disabled:opacity-50"
                >
                  {qtr("Save Base Limits", "保存基础边界")}
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {(
                  [
                    ["max_leverage", qtr("Max Leverage", "最大杠杆上限"), "x", 1, 100, 1],
                    ["stop_risk", qtr("Single Trade Risk", "单笔最大风险"), "%", 0.1, 40, 0.1],
                    ["margin_per_entry", qtr("Entry Margin", "单次开仓保证金"), "%", 1, 100, 0.5],
                    ["margin_total", qtr("Total Margin Cap", "总保证金上限"), "%", 1, 100, 1],
                    ["entry_deviation", qtr("Entry Deviation", "最大入场偏离"), "%", 0.05, 10, 0.05],
                    ["stop_min", qtr("Min Stop Distance", "最小止损距离"), "%", 0.1, 20, 0.1],
                    ["take_profit_min", qtr("Min TP Distance", "最小止盈距离"), "%", 0.1, 50, 0.1],
                    ["position_portion_tolerance", qtr("Portion Tolerance", "仓位比例容差"), "%", 0.5, 50, 0.5],
                  ] as const
                ).map(([key, label, unit, min, max, step]) => (
                  <label key={key} className="rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5">
                    <span className="block truncate text-[10px] text-ink-tertiary">{label}</span>
                    <div className="mt-0.5 flex items-center justify-between gap-1 font-mono text-xs font-semibold text-ink">
                      <input
                        type="number"
                        min={min}
                        max={max}
                        step={step}
                        disabled={!activeAccount || savingRisk || (activeIsEquity && key === "position_portion_tolerance")}
                        value={effBase[key]}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          if (Number.isFinite(v)) setBaseDraft({ ...effBase, [key]: v });
                        }}
                        className="w-full bg-transparent text-xs font-semibold text-ink outline-none tabular-nums"
                      />
                      <span className="text-[10px] text-ink-tertiary">{unit}</span>
                    </div>
                  </label>
                ))}
              </div>

              {/* Live Execution Mandate & Circuit Breaker */}
              <div className="border-t border-hairline pt-2.5">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <strong className="text-xs font-semibold text-ink sm:text-sm">
                    {qtr("2. Live Execution Mandate & Circuit Breakers", "二、实盘执行授权与熔断门禁")}
                  </strong>
                  <span className="text-[10px] text-ink-tertiary">{qtr("Requires approved strategy & explicit gate", "需策略审批通过且显式授权")}</span>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <label className="rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5">
                    <span className="block truncate text-[10px] text-ink-tertiary">{qtr("Venue", "执行交易所")}</span>
                    <select
                      value={effMandate.exchange}
                      disabled={savingRisk}
                      onChange={(e) => setMandateDraft({ ...effMandate, exchange: e.target.value as QuantSource })}
                      className="mt-0.5 w-full bg-transparent text-xs font-semibold text-ink outline-none"
                    >
                      <option value="binance">Binance</option>
                      <option value="hyperliquid">Hyperliquid</option>
                    </select>
                  </label>
                  {(
                    [
                      ["max_daily_loss", qtr("Daily Loss Stop", "单日最大亏损熔断"), "%", 0.5, 50, 0.5],
                      ["max_drawdown", qtr("Max Drawdown Stop", "最大账户回撤熔断"), "%", 1, 80, 0.5],
                      ["max_slippage", qtr("Max Slippage", "最大滑点上限"), "%", 0.05, 5, 0.05],
                      ["max_positions", qtr("Max Positions", "最大同时持仓数"), qtr("pos", "个"), 1, 50, 1],
                      ["max_orders_per_hour", qtr("Max Orders / Hr", "每小时最大下单数"), qtr("ord", "笔"), 1, 100, 1],
                      ["max_consecutive_losses", qtr("Max Consec Losses", "连续亏损熔断"), qtr("x", "次"), 1, 20, 1],
                      ["cooldown_seconds", qtr("Cooldown", "熔断冷却时长"), qtr("s", "秒"), 60, 86400, 60],
                    ] as const
                  ).map(([key, label, unit, min, max, step]) => (
                    <label key={key} className="rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5">
                      <span className="block truncate text-[10px] text-ink-tertiary">{label}</span>
                      <div className="mt-0.5 flex items-center justify-between gap-1 font-mono text-xs font-semibold text-ink">
                        <input
                          type="number"
                          min={min}
                          max={max}
                          step={step}
                          disabled={!activeAccount || savingRisk}
                          value={effMandate[key]}
                          onChange={(e) => {
                            const v = Number(e.target.value);
                            if (Number.isFinite(v)) setMandateDraft({ ...effMandate, [key]: v });
                          }}
                          className="w-full bg-transparent text-xs font-semibold text-ink outline-none tabular-nums"
                        />
                        <span className="shrink-0 text-[10px] text-ink-tertiary">{unit}</span>
                      </div>
                    </label>
                  ))}
                </div>

                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs">
                    <ToggleSwitch
                      checked={effMandate.enabled}
                      disabled={!activeAccount || savingRisk}
                      label={qtr("Explicitly enable live execution", "显式启用实盘执行开关")}
                      onChange={() => setMandateDraft({ ...effMandate, enabled: !effMandate.enabled })}
                    />
                    <span className="text-ink-secondary">{qtr("Explicitly Enable Live Gate (Protected by backend)", "显式启用实盘执行开关（受后端门禁保护）")}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={!activeAccount || savingRisk}
                      onClick={() => void saveLiveMandate()}
                      className="min-h-8 rounded-lg border border-accent-border/55 bg-raised px-3 text-xs font-medium text-accent-text hover:bg-raised-hover disabled:opacity-50"
                    >
                      {qtr("Save Mandate", "保存授权配置")}
                    </button>
                    <button
                      type="button"
                      disabled={!activeAccount || savingRisk}
                      onClick={() => setConfirmEmergencyStop(true)}
                      className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-danger/55 bg-danger/15 px-3 text-xs font-semibold text-danger hover:bg-danger/25 disabled:opacity-50"
                    >
                      <AlertTriangle size={12} aria-hidden="true" />
                      {qtr("Emergency Stop All Live", "紧急停止全部实盘")}
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* Right: Cross-Market Exposure & Shared Collateral Monitor (Read-Only) */}
            <div className="qx-card flex flex-col gap-2 overflow-hidden p-3">
              <strong className="text-xs font-semibold text-ink sm:text-sm">
                {qtr("Cross-Market Exposure & Shared Collateral Monitor (Read-Only)", "跨市场资金敞口与共享抵押品监控（只读）")}
              </strong>
              <div className="grid grid-cols-2 gap-2 tabular-nums">
                <div className="rounded-lg border border-hairline bg-inset/70 px-3 py-2">
                  <span className="block text-[10px] text-ink-tertiary">{qtr("Observed Physical Equity", "真实钱包总权益")}</span>
                  <strong className="mt-0.5 block font-mono text-base font-bold text-accent-text">
                    {fmtMoney(marketCapitalQuery?.data?.observed_physical_capital?.observed_collateral_adjusted_equity_usd ?? marketRiskQuery?.data?.physical_equity_usd)}
                  </strong>
                </div>
                <div className="rounded-lg border border-hairline bg-inset/70 px-3 py-2">
                  <span className="block text-[10px] text-ink-tertiary">{qtr("Global Gross Exposure", "全局总名义敞口")}</span>
                  <strong className="mt-0.5 block font-mono text-base font-bold text-violet-300">
                    {fmtMoney(marketCapitalQuery?.data?.observed_equity_exposure?.observed_gross_usd ?? marketRiskQuery?.data?.global_gross_exposure_usd)}
                  </strong>
                </div>
                <div className="rounded-lg border border-hairline bg-inset/70 px-3 py-2">
                  <span className="block text-[10px] text-ink-tertiary">{qtr("Shared Collateral", "共享抵押品状态")}</span>
                  <strong className="mt-0.5 block text-xs font-semibold text-ink">
                    {!marketRiskQuery?.data?.accounts.length ? qtr("Unavailable","未取得记录")
                      : marketRiskQuery.data.shared_collateral.length ? marketRiskQuery.data.shared_collateral.length + qtr(" shared group(s)"," 组共享")
                      : marketRiskQuery.data.unverified_collateral?.length ? qtr("Unverified","抵押关系待核实")
                      : qtr("No overlap recorded","未见共享记录")}
                  </strong>
                </div>
                <div className="rounded-lg border border-hairline bg-inset/70 px-3 py-2">
                  <span className="block text-[10px] text-ink-tertiary">{qtr("Risk Heartbeat / Manual", "风控心跳 / 人工单")}</span>
                  <strong className="mt-0.5 block text-xs font-semibold text-ink">
                    {cryptoRiskQuery?.data?.heartbeat
                      ? `${cryptoRiskQuery.data.heartbeat.reported_ready ? qtr("Ready", "正常") : qtr("Pending", "待就绪")} ${cryptoRiskQuery.data.heartbeat.age_seconds}s · ${qtr("Observe Only", "仅观察")}`
                      : qtr("No verified heartbeat · observe only", "心跳未确认 · 人工单仅观察")}
                  </strong>
                </div>
              </div>

              {(marketRiskQuery?.data?.shared_collateral.length ?? 0) > 0 && (
                <div className="rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[11px] text-warning">
                  {qtr(
                    "Accounts share collateral. Check the physical wallet once before combining exposures.",
                    "有账户共用抵押品，请按实际钱包核对敞口，避免重复计入。",
                  )}
                </div>
              )}

              <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-hairline bg-inset/40">
                <table className="w-full text-start text-xs tabular-nums">
                  <thead className="sticky top-0 bg-panel text-[11px] text-ink-secondary">
                    <tr>
                      <th className="px-2.5 py-1.5 text-start">{qtr("Account", "账户")}</th>
                      <th className="px-2.5 py-1.5 text-start">{qtr("Market", "市场")}</th>
                      <th className="px-2.5 py-1.5 text-end">{qtr("Ledger Equity", "逻辑权益")}</th>
                      <th className="px-2.5 py-1.5 text-end">{qtr("Position Notional", "持仓名义")}</th>
                      <th className="px-2.5 py-1.5 text-end">{qtr("State", "状态")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-hairline">
                    {pagedExposureAccounts.length > 0 ? (
                      pagedExposureAccounts.map((acc) => (
                        <tr key={acc.account_id}>
                          <td className="px-2.5 py-1.5 font-medium text-ink">{acc.name}</td>
                          <td className="px-2.5 py-1.5 text-ink-secondary">{acc.market_type === "US_EQUITY" ? qtr("US Equity", "美股") : qtr("Crypto", "加密")}</td>
                          <td className="px-2.5 py-1.5 text-end font-mono text-ink">{fmtMoney(acc.ledger_equity, acc.ledger_currency)}</td>
                          <td className="px-2.5 py-1.5 text-end font-mono text-ink">{fmtMoney(acc.ledger_position_notional_usd)}</td>
                          <td className="px-2.5 py-1.5 text-end">
                            <span className={acc.shared_collateral || acc.unverified_collateral ? "text-warning" : "text-ink-secondary"}>
                              {acc.shared_collateral ? qtr("Shared", "共享抵押") : acc.unverified_collateral ? qtr("Unverified", "抵押关系待核实") : qtr("No overlap recorded", "未见共享记录")}
                            </span>
                            {!!acc.unresolved_intents && <span className="block text-warning">待核委托意图 {acc.unresolved_intents}</span>}
                            {!!acc.protection_to_check && <span className="block text-danger">其中成交后保护待核 {acc.protection_to_check}</span>}
                            {acc.market_type==="CRYPTO" && acc.ledger_stale && <span className="block text-ink-secondary">
                              {acc.ledger_observed_at ? "账本快照已过期" : "缺账本快照"}</span>}
                          </td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={5} className="px-3 py-4 text-center text-ink-tertiary">
                          {marketRiskQuery ? t("quant.noAccounts") : t("quant.loading")}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              {exposureAccounts.length > exposurePageSize && (
                <QuantPagination
                  page={safeExposurePage}
                  pageSize={exposurePageSize}
                  total={exposureAccounts.length}
                  onPageChange={setExposurePage}
                />
              )}
            </div>
          </div>

          {/* Bottom Single Tabbed Paginated Audit Card (eliminates 6 stacked legacy panels) */}
          <section className="qx-card flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3 py-2">
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    ["admissions", `${qtr("Strategy Admissions", "策略准入评估")} (${admissions.length})`],
                    ["journals", `${qtr("Protection & Order Audit", "持仓保护与订单审计")} (${journals.length})`],
                    ["events", `${qtr("Risk Events", "风控事件记录")} (${events.length})`],
                    ["identities", `${qtr("Physical Capital Identities", "物理资金身份核验")} (${capitalIdentities.length})`],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      setAuditTab(id);
                      setAuditPage(0);
                    }}
                    className={`min-h-7 rounded-lg border px-2.5 text-xs font-medium transition ${
                      auditTab === id
                        ? "qx-pill-active"
                        : "border-hairline bg-control text-ink-secondary hover:bg-raised hover:text-ink"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <span className="text-[11px] text-ink-tertiary">{qtr("Single paginated panel · zero vertical stacking", "单卡分页切换 · 消除纵向堆叠")}</span>
            </div>

            <div className="min-h-0 flex-1 overflow-auto">
              {auditTab === "admissions" && (
                <table className="w-full text-start text-xs tabular-nums">
                  <thead className="sticky top-0 bg-panel text-ink-secondary">
                    <tr>
                      <th className="px-3 py-2 text-start">{qtr("Strategy", "策略名称")}</th>
                      <th className="px-3 py-2 text-start">{qtr("Gate Status", "准入状态")}</th>
                      <th className="px-3 py-2 text-end">{qtr("Observed", "验证观察时长")}</th>
                      <th className="px-3 py-2 text-end">{qtr("Closed Trades", "闭环笔数")}</th>
                      <th className="px-3 py-2 text-start">{qtr("Notes / Blockers", "核验说明")}</th>
                      <th className="px-3 py-2 text-end">{qtr("Updated", "最近观测")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-hairline">
                    {admissions.length > 0 ? (
                      admissions.slice(safeAuditPage * auditPageSize, (safeAuditPage + 1) * auditPageSize).map((item) => (
                        <tr key={item.id}>
                          <td className="px-3 py-1.5 font-medium text-ink">{item.strategy_name}</td>
                          <td className="px-3 py-1.5">
                            <span className="rounded-full border border-accent-border/45 bg-raised px-2 py-0.5 text-[10px] font-medium text-accent-text">
                              {formatQuantState(item.state)}
                            </span>
                          </td>
                          <td className="px-3 py-1.5 text-end font-mono text-ink">
                            {item.observed_seconds != null ? `${(item.observed_seconds / 3600).toFixed(1)} h` : "—"}
                          </td>
                          <td className="px-3 py-1.5 text-end font-mono text-ink">{item.closed_trades ?? "—"}</td>
                          <td className="max-w-xs truncate px-3 py-1.5 text-ink-secondary">
                            {item.reason || item.shadow_blockers?.join(", ") || "—"}
                          </td>
                          <td className="px-3 py-1.5 text-end font-mono text-ink-tertiary">{item.updated_at}</td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={6} className="p-6 text-center text-ink-tertiary">{qtr("No strategy admission records.", "暂无策略准入评估记录。")}</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              )}

              {auditTab === "journals" && (
                <table className="w-full text-start text-xs tabular-nums">
                  <thead className="sticky top-0 bg-panel text-ink-secondary">
                    <tr>
                      <th className="px-3 py-2 text-start">{qtr("Symbol", "标的")}</th>
                      <th className="px-3 py-2 text-start">{qtr("State", "状态")}</th>
                      <th className="px-3 py-2 text-start">{qtr("SL / TP", "止损 / 止盈")}</th>
                      <th className="px-3 py-2 text-start">{qtr("Protection", "保护状态")}</th>
                      <th className="px-3 py-2 text-start">{qtr("Ledger", "账本状态")}</th>
                      <th className="px-3 py-2 text-end">{qtr("Updated", "更新时间")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-hairline">
                    {journals.length > 0 ? (
                      journals.slice(safeAuditPage * auditPageSize, (safeAuditPage + 1) * auditPageSize).map((j) => (
                        <tr key={j.id}>
                          <td className="px-3 py-1.5 font-mono font-semibold text-ink">{j.symbol ?? "—"}</td>
                          <td className="px-3 py-1.5 text-ink-secondary">{formatQuantState(j.state)}</td>
                          <td className="px-3 py-1.5 font-mono text-ink">{j.stop_loss ?? "—"} / {j.take_profit ?? "—"}</td>
                          <td className="px-3 py-1.5 text-ink-secondary">{j.protection_status ?? "—"}</td>
                          <td className="px-3 py-1.5 text-ink-secondary">{j.ledger_status ?? "—"}</td>
                          <td className="px-3 py-1.5 text-end font-mono text-ink-tertiary">{j.updated_at}</td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={6} className="p-6 text-center text-ink-tertiary">{qtr("No order protection journals.", "暂无持仓保护与订单审计记录。")}</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              )}

              {auditTab === "events" && (
                <table className="w-full text-start text-xs tabular-nums">
                  <thead className="sticky top-0 bg-panel text-ink-secondary">
                    <tr>
                      <th className="px-3 py-2 text-start">{qtr("Event Type", "事件类型")}</th>
                      <th className="px-3 py-2 text-start">{qtr("Symbol", "标的")}</th>
                      <th className="px-3 py-2 text-start">{qtr("Reason / Code", "原因 / 错误码")}</th>
                      <th className="px-3 py-2 text-end">{qtr("Time", "发生时间")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-hairline">
                    {events.length > 0 ? (
                      events.slice(safeAuditPage * auditPageSize, (safeAuditPage + 1) * auditPageSize).map((ev) => (
                        <tr key={ev.id}>
                          <td className="px-3 py-1.5 font-medium text-ink">{formatQuantState(ev.event_type)}</td>
                          <td className="px-3 py-1.5 font-mono text-ink-secondary">{ev.symbol ?? "—"}</td>
                          <td className="max-w-md truncate px-3 py-1.5 text-ink-secondary">{ev.reason || ev.error_code || "—"}</td>
                          <td className="px-3 py-1.5 text-end font-mono text-ink-tertiary">
                            {new Date(ev.occurred_at * 1000).toLocaleString(intlLocale())}
                          </td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={4} className="p-6 text-center text-ink-tertiary">{qtr("No risk events recorded.", "暂无风控事件记录。")}</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              )}

              {auditTab === "identities" && (
                <table className="w-full text-start text-xs tabular-nums">
                  <thead className="sticky top-0 bg-panel text-ink-secondary">
                    <tr>
                      <th className="px-3 py-2 text-start">{qtr("Venue", "交易所")}</th>
                      <th className="px-3 py-2 text-start">{qtr("Markets", "覆盖市场")}</th>
                      <th className="px-3 py-2 text-end">{qtr("Reported Equity", "交易所权益")}</th>
                      <th className="px-3 py-2 text-end">{qtr("Available", "可用余额")}</th>
                      <th className="px-3 py-2 text-start">{qtr("Status", "核验状态")}</th>
                      <th className="px-3 py-2 text-end">{qtr("Action", "操作")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-hairline">
                    {capitalIdentities.length > 0 ? (
                      capitalIdentities.slice(safeAuditPage * auditPageSize, (safeAuditPage + 1) * auditPageSize).map((idItem, idx) => {
                        const targetAccId = idItem.account_ids[0] ?? activeAccount?.id;
                        return (
                          <tr key={`${idItem.venue}-${idx}`}>
                            <td className="px-3 py-1.5 font-semibold text-ink" translate="no">{idItem.venue}</td>
                            <td className="px-3 py-1.5 text-ink-secondary">{idItem.markets.join(", ")}</td>
                            <td className="px-3 py-1.5 text-end font-mono text-ink">{fmtMoney(idItem.venue_reported_equity, idItem.balance_currency)}</td>
                            <td className="px-3 py-1.5 text-end font-mono text-ink">{fmtMoney(idItem.venue_reported_available, idItem.balance_currency)}</td>
                            <td className="px-3 py-1.5 text-ink-secondary">{idItem.status} {idItem.reason ? `· ${idItem.reason}` : ""}</td>
                            <td className="px-3 py-1.5 text-end">
                              {targetAccId != null && (
                                <button
                                  type="button"
                                  disabled={savingRisk}
                                  onClick={() => void verifyIdentityDirect(targetAccId, idItem.venue)}
                                  className="text-xs font-medium text-accent-text hover:underline disabled:opacity-50"
                                >
                                  {t("trading.verifyIdentity")}
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    ) : (
                      <tr>
                        <td colSpan={6} className="p-6 text-center text-ink-tertiary">{qtr("No physical capital identities observed.", "暂无物理资金身份观测记录。")}</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              )}
            </div>

            <QuantPagination
              page={safeAuditPage}
              pageSize={auditPageSize}
              total={auditTotal}
              onPageChange={setAuditPage}
              onPageSizeChange={(n) => {
                setAuditPageSize(n);
                setAuditPage(0);
              }}
            />
          </section>

          <ConfirmDialog
            open={confirmEmergencyStop}
            pending={savingRisk}
            title={qtr("Emergency Stop All Live Execution", "紧急停止全部实盘执行")}
            body={qtr(
              "Immediately revokes the live execution mandate for this account. Existing exchange positions should be verified manually.",
              "将立即撤销当前账户的实盘执行授权，并阻断后续实盘下单。请同步核查交易所已有持仓保护单。",
            )}
            confirmLabel={qtr("Confirm Emergency Stop", "确认紧急停止")}
            onConfirm={() => void triggerEmergencyStop()}
            onCancel={() => {
              if (!savingRisk) setConfirmEmergencyStop(false);
            }}
          />
        </div>
      )}

      {/* TAB 3: 运行连接与存储 (Dedicated Infrastructure + Workers + 3-Preset Theme Switcher; ZERO Research Config) */}
      {section === "runtime" && (
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden">
          {/* 4 Infrastructure Health KPI Cards */}
          <div className="shrink-0 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <div className="qx-card px-3.5 py-2.5">
              <span className="block text-[11px] text-ink-tertiary">{qtr("PostgreSQL Primary", "PostgreSQL 主库")}</span>
              <strong className="mt-1 block text-sm font-bold text-success sm:text-base">
                ● {pgSvc ? `${pgSvc.status}${pgSvc.version ? ` · ${pgSvc.version}` : ""}` : qtr("Online", "在线")}
              </strong>
              <span className="mt-0.5 block font-mono text-[11px] text-ink-tertiary">{fmtBytes(pgSvc?.bytes)}</span>
            </div>
            <div className="qx-card px-3.5 py-2.5">
              <span className="block text-[11px] text-ink-tertiary">{qtr("ClickHouse Market DB", "ClickHouse 行情库")}</span>
              <strong className="mt-1 block text-sm font-bold text-success sm:text-base">
                ● {chSvc ? `${chSvc.status}${chSvc.version ? ` · ${chSvc.version}` : ""}` : qtr("Online", "在线")}
              </strong>
              <span className="mt-0.5 block font-mono text-[11px] text-ink-tertiary">{fmtBytes(chSvc?.bytes)}</span>
            </div>
            <div className="qx-card px-3.5 py-2.5">
              <span className="block text-[11px] text-ink-tertiary">{qtr("Redis Cache & Stream", "Redis 缓存与事件流")}</span>
              <strong className="mt-1 block text-sm font-bold text-success sm:text-base">
                ● {redisSvc ? `${redisSvc.status}${redisSvc.version ? ` · ${redisSvc.version}` : ""}` : qtr("Online", "在线")}
              </strong>
              <span className="mt-0.5 block font-mono text-[11px] text-ink-tertiary">{fmtBytes(redisSvc?.bytes)}</span>
            </div>
            <div className="qx-card px-3.5 py-2.5">
              <span className="block text-[11px] text-ink-tertiary">{qtr("GBrain Memory Engine", "GBrain 记忆引擎")}</span>
              <strong className="mt-1 block text-sm font-bold text-accent-text sm:text-base">
                ● {gbrainEnabled ? qtr("Connected", "已连接") : qtr("Standby", "按环境配置")}
              </strong>
              <span className="mt-0.5 block truncate text-[11px] text-ink-tertiary">
                {runtimeQuery?.data?.memory_source ?? qtr("Shared cross-market memory", "双市场共享宏观记忆")}
              </span>
            </div>
          </div>

          {/* Main 2-Column Runtime Grid */}
          <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
            {/* Left: Service Connection Form + Schema Compatibility Table */}
            <section className="qx-card flex min-h-0 flex-col gap-2.5 overflow-hidden p-3.5">
              <div className="shrink-0 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1.5">
                  {serviceKeys.map((name) => (
                    <button
                      key={name}
                      type="button"
                      onClick={() => {
                        setConnService(name);
                        setConnDraft({});
                        setConnErr("");
                        setConnMsg("");
                        setConnProbe(undefined);
                      }}
                      className={`min-h-7 rounded-lg border px-3 text-xs font-medium transition ${
                        activeConnKey === name
                          ? "qx-pill-active"
                          : "border-hairline bg-control text-ink-secondary hover:bg-raised hover:text-ink"
                      }`}
                    >
                      {name}
                    </button>
                  ))}
                </div>
                {effectiveServiceConns?.writer_compatibility && (
                  <span className="rounded-full border border-success/40 bg-success/15 px-2.5 py-0.5 text-[10px] font-medium text-success">
                    ✓ {effectiveServiceConns.writer_compatibility[activeConnKey] ?? qtr("Schema compatible", "写入兼容检查通过")}
                  </span>
                )}
              </div>

              {effectiveServiceConns?.pending_restart && (
                <p role="status" className="shrink-0 text-xs text-warning">{t("quant.serviceConnectionsPending")}</p>
              )}

              <div className="shrink-0 grid gap-2 sm:grid-cols-2">
                {Object.entries(activeConnFields)
                  .filter(([key]) => !key.endsWith("_configured"))
                  .map(([key, original]) => {
                    const current = connDraft[key] ?? original;
                    const readOnly = !effectiveServiceConns?.editable || connBusy;
                    return (
                      <label key={`${activeConnKey}:${key}`} className="rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5 text-xs">
                        <span className="block text-[10px] text-ink-tertiary">{key}</span>
                        {typeof original === "boolean" ? (
                          <input
                            type="checkbox"
                            checked={Boolean(current)}
                            disabled={readOnly}
                            onChange={(e) => setConnDraft((old) => ({ ...old, [key]: e.target.checked }))}
                            className="mt-1"
                          />
                        ) : (
                          <input
                            type={typeof original === "number" ? "number" : "text"}
                            value={String(current ?? "")}
                            disabled={readOnly}
                            onChange={(e) =>
                              setConnDraft((old) => ({
                                ...old,
                                [key]: typeof original === "number" ? Number(e.target.value) : e.target.value,
                              }))
                            }
                            className="mt-0.5 w-full bg-transparent font-mono text-xs text-ink outline-none disabled:opacity-75"
                          />
                        )}
                      </label>
                    );
                  })}
                {activeConnSecret && (
                  <label className="rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5 text-xs">
                    <span className="block text-[10px] text-ink-tertiary">
                      {activeConnSecret} ({activeConnFields[`${activeConnSecret}_configured`] ? qtr("Configured", "已配置") : qtr("Unset", "未配置")})
                    </span>
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={String(connDraft[activeConnSecret] ?? "")}
                      placeholder={t("quant.serviceSecretUnchanged")}
                      disabled={!effectiveServiceConns?.editable || connBusy}
                      onChange={(e) => setConnDraft((old) => ({ ...old, [activeConnSecret]: e.target.value }))}
                      className="mt-0.5 w-full bg-transparent font-mono text-xs text-ink outline-none"
                    />
                  </label>
                )}
              </div>

              <div className="shrink-0 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!effectiveServiceConns?.editable || connBusy || Object.keys(connDraft).length === 0}
                  onClick={() => void saveServiceConn()}
                  className="qx-pill-active min-h-8 rounded-lg border px-3 text-xs font-medium disabled:opacity-45"
                >
                  {qtr("Save Connection", "保存连接配置")}
                </button>
                <button
                  type="button"
                  disabled={connBusy || activeConnKey === "features"}
                  onClick={() => void probeServiceConn()}
                  className="min-h-8 rounded-lg border border-accent-border/55 bg-raised px-3 text-xs font-medium text-accent-text hover:bg-raised-hover disabled:opacity-45"
                >
                  {qtr("Probe Connectivity", "连通性探针测试")}
                </button>
                {connMsg && <span className="text-xs text-success">{connMsg}</span>}
                {connErr && <span className="text-xs text-danger">{connErr}</span>}
                {connProbe && (
                  <span className="truncate font-mono text-[11px] text-success">
                    ✓ {Object.entries(connProbe).slice(0, 3).map(([k, v]) => `${k}=${String(v)}`).join(" · ")}
                  </span>
                )}
              </div>

              {/* Schema Compatibility Table */}
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-hairline bg-inset/50">
                <div className="shrink-0 border-b border-hairline px-3 py-1.5 text-xs font-semibold text-ink">
                  {qtr("Data Source Schema Compatibility", "数据源表结构兼容性核验")}
                </div>
                <div className="min-h-0 flex-1 overflow-auto">
                  <table className="w-full text-start text-xs">
                    <thead className="sticky top-0 bg-panel text-[11px] text-ink-secondary">
                      <tr>
                        <th className="px-3 py-1.5 text-start">{qtr("Group", "业务表分组")}</th>
                        <th className="px-3 py-1.5 text-start">{qtr("Table", "数据表")}</th>
                        <th className="px-3 py-1.5 text-start">{qtr("Compatibility", "兼容状态")}</th>
                        <th className="px-3 py-1.5 text-start">{qtr("Issues", "缺失 / 类型偏差")}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-hairline">
                      {pagedCompatRows.length > 0 ? (
                        pagedCompatRows.map((row) => (
                          <tr key={`${row.group}:${row.table}`}>
                            <td className="px-3 py-1.5 text-ink-secondary">{row.group}</td>
                            <td className="px-3 py-1.5 font-mono text-ink">{row.table}</td>
                            <td className="px-3 py-1.5">
                              <span className={row.issues.length === 0 ? "text-success font-medium" : "text-warning font-medium"}>
                                {row.issues.length === 0 ? qtr("✓ Compatible", "✓ 完整兼容") : row.status}
                              </span>
                            </td>
                            <td className="max-w-xs truncate px-3 py-1.5 text-ink-tertiary">
                              {row.issues.length ? row.issues.join(", ") : qtr("None", "无")}
                            </td>
                          </tr>
                        ))
                      ) : (
                        <tr>
                          <td colSpan={4} className="p-4 text-center text-ink-tertiary">
                            {compatQuery ? qtr("All schemas verified.", "表结构核验完成。") : t("quant.loading")}
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
                {compatRows.length > compatPageSize && (
                  <QuantPagination
                    page={safeCompatPage}
                    pageSize={compatPageSize}
                    total={compatRows.length}
                    onPageChange={setCompatPage}
                  />
                )}
              </div>
            </section>

            {/* Right: Core Workers + Quant Theme Switcher + OpenMausBot Global Reuse */}
            <aside className="flex min-h-0 flex-col gap-2.5 overflow-auto pe-0.5">
              <section className="qx-card shrink-0 space-y-2 p-3.5">
                <h3 className="flex items-center gap-1.5 text-sm font-semibold text-ink">
                  <Server size={14} className="text-accent-text" aria-hidden="true" />
                  {qtr("Core Worker Daemon Heartbeats", "核心 Worker 守护进程心跳")}
                </h3>
                <div className="space-y-1.5 text-xs">
                  {Object.entries({QUANT_MATCHING_DISPATCH_OWNER:"策略匹配",QUANT_SHADOW_DISPATCH_OWNER:"观察周期",
                    QUANT_SHADOW_RISK_DISPATCH_OWNER:"独立风控",QUANT_LIVE_EXECUTION_OWNER:"实盘执行",
                    QUANT_LIVE_RISK_OBSERVATION_OWNER:"实盘风险观测"}).map(([key,name])=>{
                      const owner=runtimeQuery?.data?.owners?.[key];
                      return <p key={key} className="flex justify-between gap-2"><span>{name}</span>
                        <span>{owner==="openmausbot"?"配置由本机负责":owner==="external"?"配置由外部负责":owner?"本机未接管":"归属未知"}</span></p>;
                    })}
                  <p className="py-1 text-ink-secondary">心跳只说明进程上报过状态。实际判断和回执请到交易中心查看。</p>
                  {workersList.length > 0 ? (
                    workersList.map((w) => (
                      <div key={w.id} className="flex items-center justify-between rounded-lg border border-hairline bg-inset/70 px-3 py-2">
                        <span className="truncate font-medium text-ink">{w.id}</span>
                        <span className={`shrink-0 font-mono text-[11px] ${/^(ok|up|running|active|healthy|available)$/i.test(w.status) ? "text-success" : "text-ink-secondary"}`}>
                          ● {({available:"有心跳",unknown:"未见心跳",unavailable:"报告异常",notConfigured:"未配置"} as Record<string,string>)[w.status]??w.status}
                          {w.observedAt ? ` · ${new Date(w.observedAt * 1000).toLocaleTimeString(intlLocale())}` : ""}
                        </span>
                      </div>
                    ))
                  ) : (
                    <p className="text-xs text-ink-tertiary">{servicesQuery ? qtr("No worker heartbeats reported.", "暂无守护进程心跳。") : t("quant.loading")}</p>
                  )}
                </div>
              </section>

              <QuantThemeAppearanceCard />

              <section className="qx-card shrink-0 space-y-1.5 p-3.5 text-xs text-ink-secondary">
                <h3 className="text-sm font-semibold text-ink">{qtr("OpenMausBot Shared Platform Reuse", "OpenMausBot 平台能力复用说明")}</h3>
                <p className="leading-relaxed">
                  {qtr(
                    "LLM providers, API master keys, agent personas, and user authentication are centrally managed by OpenMausBot global settings and automatically inherited by all quant agents.",
                    "AI 模型接入、API 主密钥、智能体身份与登录认证全部直接复用 OpenMausBot 全局设置，不在量化交易模块内重复维护第二套账号或模型页面。",
                  )}
                </p>
              </section>
            </aside>
          </div>
        </div>
      )}

      {profileAccount && <MarketProfileDialog account={profileAccount} onClose={()=>setProfileAccount(undefined)}/>}
      {/* Credentials & Account Binding Modal */}
      {modalTarget && (
        <ConnectionBindModal
          connection={modalTarget.connection}
          preferredSource={modalTarget.preferredSource}
          accounts={allAccounts}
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
