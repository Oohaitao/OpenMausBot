import { useEffect, useState } from "react";
import {
  Activity,
  ArrowUpRight,
  CheckCircle2,
  Database,
  Landmark,
  Lock,
  Plus,
  RefreshCw,
  Server,
  Settings,
  Shield,
  SlidersHorizontal,
  X,
} from "lucide-react";
import type { QuantAccount } from "../../../shared/quant-market";
import type {
  QuantMarketCapitalObservation,
  QuantMarketRisk,
  TradingConnection,
  TradingConnectionObservation,
  EquityRiskSettings,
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
import { ConnectionEditor, LiveMandateEditor } from "./TradingWorkspaces";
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
  if (currency && currency.toUpperCase() !== "USD") {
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
          value={Number.isFinite(value) ? value : min}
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

  const [globalScope, setGlobalScope] = useState(true);
  const [baseDraft, setBaseDraft] = useState<Record<string, number> | null>(null);
  const [selectedAuditTab, setAuditTab] = useState<"admissions" | "journals" | "events" | "identities">("admissions");
  const [auditPage, setAuditPage] = useState(0);
  const [auditPageSize, setAuditPageSize] = useState(10);
  const [exposurePage, setExposurePage] = useState(0);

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
    setBaseDraft(null);
    setAuditPage(0);
    setExposurePage(0);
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
  const cryptoAccounts = useQuantQuery<{ accounts: QuantAccount[] }>(
    "/api/quant/accounts?market_type=CRYPTO", revision, ACCOUNTS_LISTS, 60_000,
  );
  const equityAccounts = useQuantQuery<{ accounts: QuantAccount[] }>(
    "/api/quant/accounts?market_type=US_EQUITY", revision, ACCOUNTS_LISTS, 60_000,
  );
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

  const allAccounts = [...(cryptoAccounts?.data?.accounts ?? []), ...(equityAccounts?.data?.accounts ?? [])];
  const accountsReady = cryptoAccounts && equityAccounts;
  const accountError = cryptoAccounts?.error || equityAccounts?.error;
  const activeAccount = selectedAccountId ? allAccounts.find((a) => String(a.id) === selectedAccountId)
    : accountsReady ? allAccounts[0] : undefined;
  useEffect(() => {
    if (!selectedAccountId && activeAccount) setSelectedAccountId(String(activeAccount.id));
  }, [activeAccount, selectedAccountId]);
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

  const riskQuery = activeIsEquity ? equityRiskQuery : cryptoRiskQuery;
  const currentRisk = riskQuery?.error ? undefined : riskQuery?.data;
  const serverLimits = currentRisk?.limits;
  const mandateLabel = !activeAccount ? t("quant.unavailable") : !currentRisk
    ? (riskQuery?.error ? qtr("Unknown", "未核实") : t("quant.loading"))
    : currentRisk.mandate?.enabled ? qtr("Authorized", "已授权") : qtr("Not authorized", "未授权");

  const percent = (ratio: number | undefined) => Number(((ratio ?? 0) * 100).toPrecision(12));
  const effBase = {
    max_leverage: serverLimits?.max_leverage ?? 0,
    stop_risk: percent(serverLimits?.stop_risk),
    margin_per_entry: percent(serverLimits?.margin_per_entry),
    margin_total: percent(serverLimits?.margin_total),
    entry_deviation: percent(serverLimits?.entry_deviation),
    stop_min: percent(serverLimits?.stop_min),
    take_profit_min: percent(serverLimits?.take_profit_min),
    position_portion_tolerance: percent(serverLimits?.position_portion_tolerance),
    ...baseDraft,
  };

  async function saveRiskLimits() {
    if (!activeAccount || !serverLimits) return;
    setSavingRisk(true);
    setRiskNotice("");
    setRiskError("");
    try {
      const limits: Record<string, number> = { ...serverLimits };
      for (const [key,value] of Object.entries(baseDraft ?? {})) {
        limits[key] = key === "max_leverage" ? value : Number((value / 100).toPrecision(12));
      }
      if (activeIsEquity) delete limits.position_portion_tolerance;
      if (limits.margin_per_entry > limits.margin_total) {
        setRiskError(t("trading.marginBudgetError"));
        return;
      }
      await api("/api/quant/trading/risk-settings", {
        method: "POST",
        body: JSON.stringify({account_id: activeAccount.id, market_type: activeAccount.market_type, limits}),
      });
      setBaseDraft(null);
      setRiskNotice(t("trading.riskSaved"));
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
            `Exchange responded (${latency_ms}ms). Order permissions were not tested.`,
            `交易所已响应（${latency_ms}ms），未验证下单权限。`,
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
  const capitalIdentities = marketCapitalQuery?.data?.identities ?? [];
  function connectionIdentity(connection: TradingConnection) {
    const matches = capitalIdentities.filter(identity => identity.venue === connection.exchange &&
      connection.bound_traders.some(trader => trader.role === "execution" && identity.verified_account_ids?.includes(trader.id)));
    return matches.length === 1 ? matches[0] : undefined;
  }

  const venueCards =
    realConnections.length > 0
      ? realConnections.map((conn, idx) => {
          const probe = probes[conn.id];
          const failed = probe?.probe_status === "failed" || Boolean(probe?.probe_error);
          const idObs = connectionIdentity(conn);
          const equityVal = probe ? probe.equity : idObs?.venue_reported_equity;
          const availableVal = probe ? probe.available_balance : idObs?.venue_reported_available;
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
            equityCurrency: probe?.balance_currency ?? idObs?.balance_currency,
            availableVal,
            positionsOrLev: posCount != null ? `${posCount} ${qtr("pos", "个")}` : `${conn.default_leverage}x / ${conn.max_leverage}x`,
            positionsLabel: posCount != null ? qtr("Open Positions", "持仓数") : qtr("Leverage Cap", "默认/上限杠杆"),
            boundCount: conn.bound_traders.length,
            metaLine:
              conn.exchange === "binance"
                ? `${qtr("API ID", "标识")}: ${addr} | ${qtr("Env", "环境")}: ${conn.environment} | ${qtr("Bound", "绑定")}: ${boundNames || "—"}`
                : `${qtr("Wallet", "主钱包")}: ${addr} | ${qtr("Env", "环境")}: ${conn.environment} | ${qtr("Bound", "绑定")}: ${boundNames || "—"}`,
            latencyMs: probe?.latency_ms,
            connected: Boolean(probe && !failed),
            failed,
          };
        })
      : (["binance", "hyperliquid"] as const).map((ex) => {
          return {
            key: `slot-${ex}`,
            exchange: ex,
            title: ex === "binance" ? qtr("Binance Mainnet", "Binance 币安主网") : qtr("Hyperliquid Mainnet", "Hyperliquid 主网"),
            tag: ex === "binance" ? qtr("Primary Venue", "主交易所") : qtr("Mainnet", "主网接入"),
            connection: undefined as TradingConnection | undefined,
            equityVal: null,
            equityCurrency: "USD",
            availableVal: null,
            positionsOrLev: "—",
            positionsLabel: qtr("Open Positions", "持仓数"),
            boundCount: 0,
            metaLine:
              ex === "binance"
                ? qtr("Click Credentials to bind Binance mainnet API Key.", "点击「配置凭证」接入币安主网 API 密钥与账户绑定。")
                : qtr("Click Credentials to bind Hyperliquid wallet & agent key.", "点击「配置凭证」接入 Hyperliquid 主钱包与代理密钥。"),
            latencyMs: undefined as number | undefined,
            connected: false,
            failed: false,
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
  const auditTab = activeIsEquity ? "identities" : selectedAuditTab;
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
            onClick={() => setRevision((r) => r + 1)}
            className="qx-pill-active inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-semibold disabled:opacity-55"
          >
            <RefreshCw size={13} aria-hidden="true" />
            {qtr("Refresh settings", "刷新设置")}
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

      {(actionError || connectionsQuery?.error || accountError || riskQuery?.error) && (
        <p role="alert" className="shrink-0 rounded-lg border border-danger/40 bg-card px-3 py-1.5 text-xs text-danger">
          {actionError || connectionsQuery?.error || accountError || riskQuery?.error}
        </p>
      )}
      {healthNotice && (
        <p role="status" className="shrink-0 rounded-lg border border-success/40 bg-success/10 px-3 py-1.5 text-xs text-success">
          {healthNotice}
        </p>
      )}

      {/* TAB 1: 交易所接入 (Refined v17_09, Shared Crypto + US Equity) */}
      {section === "exchanges" && (
        <div className="grid min-h-0 flex-1 gap-3 overflow-auto max-lg:auto-rows-max lg:grid-cols-[minmax(0,1.42fr)_clamp(340px,33cqw,490px)]">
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
                            : card.failed ? qtr("Probe failed", "探测失败")
                            : !card.connection ? qtr("Not configured", "待接入配置")
                            : card.connection.is_active ? qtr("Configured · not probed", "已配置 · 未探测") : qtr("Disabled", "已停用")}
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
            <section className="qx-card flex min-h-0 flex-1 flex-col overflow-hidden max-lg:min-h-56">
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
                      <th className="px-3 py-2 text-start">{qtr("Live mandate", "实盘授权")}</th>
                      <th className="px-3 py-2 text-start">{qtr("Account status", "账户状态")}</th>
                      <th className="px-3 py-2 text-end">{qtr("Action", "操作")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-hairline">
                    {pagedAccounts.length > 0 ? (
                      pagedAccounts.map((acc) => {
                        const boundConn = realConnections.find((c) => c.bound_traders.some((b) => b.id === acc.id));
                        const isSelected = activeAccount?.id === acc.id;
                        const isEqAcc = acc.market_type === "US_EQUITY";
                        const activeFlag = acc.is_active === "true";
                        return (
                          <tr
                            key={acc.id}
                            onClick={() => {
                              if (!isSelected) {
                                setSelectedAccountId(String(acc.id));
                                resetDrafts();
                              }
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
                              <button type="button" className="min-h-8 text-xs font-medium text-accent-text hover:underline">
                                {isSelected ? mandateLabel : qtr("Select to view", "选中查看")}
                              </button>
                            </td>
                            <td className="px-3 py-2">
                              <span className={activeFlag ? "font-medium text-success" : "text-ink-tertiary"}>
                                {activeFlag ? qtr("Enabled", "已启用") : qtr("Paused", "已停用")}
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
                                  if (!isSelected) {
                                    setSelectedAccountId(String(acc.id));
                                    resetDrafts();
                                  }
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
                          {accountError ? t("quant.unavailable") : accountsReady ? t("quant.noAccounts") : t("quant.loading")}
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
                {!serverLimits ? <p className="text-xs text-ink-secondary">{!activeAccount || riskQuery?.error ? t("quant.unavailable") : t("quant.loading")}</p> : <>
                <RiskSliderRow
                  label={qtr("Max Single Trade Risk", "单笔最大风险比例")}
                  value={effBase.stop_risk}
                  min={0.1}
                  max={40}
                  step={0.1}
                  unit="%"
                  disabled={!activeAccount || savingRisk}
                  onChange={value => setBaseDraft({ ...baseDraft, stop_risk: value })}
                />
                <RiskSliderRow
                  label={qtr("Entry Margin Limit", "单次开仓保证金")}
                  value={effBase.margin_per_entry}
                  min={1}
                  max={100}
                  step={0.5}
                  unit="%"
                  disabled={!activeAccount || savingRisk}
                  onChange={value => setBaseDraft({ ...baseDraft, margin_per_entry: value })}
                />
                <RiskSliderRow
                  label={qtr("Max Account Leverage", "最大账户杠杆上限")}
                  value={effBase.max_leverage}
                  min={1}
                  max={100}
                  step={1}
                  unit="x"
                  disabled={!activeAccount || savingRisk}
                  onChange={value => setBaseDraft({ ...baseDraft, max_leverage: value })}
                />
                <RiskSliderRow
                  label={qtr("Total margin cap", "总保证金上限")}
                  value={effBase.margin_total}
                  min={1}
                  max={100}
                  step={1}
                  unit="%"
                  disabled={!activeAccount || savingRisk}
                  onChange={value => setBaseDraft({ ...baseDraft, margin_total: value })}
                />

                <div className="rounded-lg border border-hairline bg-control/70 px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink">
                      {qtr("Live mandate", "实盘授权")}
                      <Lock size={12} className="text-warning" aria-hidden="true" />
                    </span>
                    <button type="button" className="min-h-8 text-xs font-medium text-accent-text hover:underline"
                      onClick={() => chooseSection("risk")}>
                      {mandateLabel} · {qtr("View risk settings", "查看风险参数")}
                    </button>
                  </div>
                  <p className="mt-1 text-[11px] text-ink-secondary">
                    {activeIsEquity ? qtr("US equity live dispatch is unavailable.", "美股暂不支持实盘派发。")
                      : cryptoRiskQuery?.data?.live_dispatch_enabled === false ? qtr("Server live dispatch is off.", "服务器未启用实盘派发。")
                      : qtr("Orders also require strategy approval and risk checks.", "下单还需通过策略准入和风控。")}
                  </p>
                </div>
                </>}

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
                  disabled={!serverLimits || !baseDraft || savingRisk}
                  onClick={() => void saveRiskLimits()}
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
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-auto">
          {/* Control Strip */}
          <div className="qx-card shrink-0 flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-2 text-ink-secondary">
                <span>{qtr("Account:", "当前账户：")}</span>
                <select
                  aria-label={t("quant.account")}
                  className={CONTROL}
                  value={activeAccount?.id ?? ""}
                  disabled={allAccounts.length === 0 || savingRisk}
                  onChange={(e) => {
                    setSelectedAccountId(e.target.value);
                    resetDrafts();
                  }}
                >
                  {!activeAccount && <option value="">{t("quant.account")}</option>}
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
                  {qtr("Position and stop limits for this account", "当前账户的仓位与止损边界")}
                </strong>
                <button
                  type="button"
                  disabled={!serverLimits || !baseDraft || savingRisk}
                  onClick={() => void saveRiskLimits()}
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
                    ["entry_deviation", qtr("Entry Deviation", "最大入场偏离"), "%", 0.01, 1, 0.01],
                    ["stop_min", qtr("Min Stop Distance", "最小止损距离"), "%", 0.01, 10, 0.01],
                    ["take_profit_min", qtr("Min TP Distance", "最小止盈距离"), "%", 0.01, 100, 0.01],
                    ["position_portion_tolerance", qtr("Portion Tolerance", "仓位比例容差"), "%", 0, 100, 0.1],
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
                        disabled={!serverLimits || savingRisk || (activeIsEquity && key === "position_portion_tolerance")}
                        value={serverLimits ? effBase[key] : ""}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          if (Number.isFinite(v)) setBaseDraft({ ...baseDraft, [key]: v });
                        }}
                        className="w-full bg-transparent text-xs font-semibold text-ink outline-none tabular-nums"
                      />
                      <span className="text-[10px] text-ink-tertiary">{unit}</span>
                    </div>
                  </label>
                ))}
              </div>

              {activeAccount && currentRisk?.engine_type === "FACTOR_DRIVEN" && (
                <details key={activeAccount.id} open={currentRisk.mandate?.enabled === true} className="border-t border-hairline pt-2.5">
                  <summary className="cursor-pointer py-1 text-xs font-medium text-accent-text">
                    {qtr("Live mandate", "实盘授权")} · {mandateLabel}
                    {activeIsEquity ? qtr(" · US equity live dispatch unavailable", " · 美股暂不支持实盘派发")
                      : cryptoRiskQuery?.data?.live_dispatch_enabled === false ? qtr(" · Server dispatch off", " · 服务器未启用实盘派发") : ""}
                  </summary>
                  <LiveMandateEditor key={currentRisk.mandate?.revision ?? 0} accountId={activeAccount.id}
                    data={currentRisk} equity={activeIsEquity} onSaved={() => {
                      setRiskNotice(t("quant.settingsSaved"));
                      setRevision(r => r + 1);
                    }} />
                </details>
              )}
            </div>

            {/* Right: Cross-Market Exposure & Shared Collateral Monitor (Read-Only) */}
            <div className="qx-card flex flex-col gap-2 overflow-hidden p-3">
              <strong className="text-xs font-semibold text-ink sm:text-sm">
                {qtr("Cross-Market Exposure & Shared Collateral Monitor (Read-Only)", "跨市场资金敞口与共享抵押品监控（只读）")}
              </strong>
              <div className="grid grid-cols-2 gap-2 tabular-nums">
                <div className="rounded-lg border border-hairline bg-inset/70 px-3 py-2">
                  <span className="block text-[10px] text-ink-tertiary">{qtr("Observed wallet equity · partial", "已观测钱包权益 · 部分覆盖")}</span>
                  <strong className="mt-0.5 block font-mono text-base font-bold text-accent-text">
                    {fmtMoney(marketCapitalQuery?.data?.observed_physical_capital?.observed_collateral_adjusted_equity_usd ?? marketRiskQuery?.data?.physical_equity_usd)}
                  </strong>
                </div>
                <div className="rounded-lg border border-hairline bg-inset/70 px-3 py-2">
                  <span className="block text-[10px] text-ink-tertiary">{qtr("Observed gross exposure · partial", "已观测名义敞口 · 部分覆盖")}</span>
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
                      ? `${cryptoRiskQuery.data.heartbeat.reported_ready ? qtr("Ready", "正常") : qtr("Pending", "待就绪")} ${Math.round(cryptoRiskQuery.data.heartbeat.age_seconds)}s · ${qtr("Observe Only", "仅观察")}`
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
          <section className="qx-card flex min-h-64 flex-1 flex-col overflow-hidden">
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3 py-2">
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    ["admissions", `${qtr("Strategy Admissions", "策略准入评估")} (${admissions.length})`],
                    ["journals", `${qtr("Protection & Order Audit", "持仓保护与订单审计")} (${journals.length})`],
                    ["events", `${qtr("Risk Events", "风控事件记录")} (${events.length})`],
                    ["identities", `${qtr("Physical Capital Identities", "物理资金身份核验")} (${capitalIdentities.length})`],
                  ] as const
                ).filter(([id]) => !activeIsEquity || id === "identities").map(([id, label]) => (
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
              {activeAccount && <a className="text-xs text-accent-text hover:underline"
                href={quantHref("trader", activeAccount.id, activeAccount.market_type, "records")}>
                {qtr("Account trading records", "查看当前账户交易记录")}
              </a>}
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
                        const targetAccId = activeAccount && idItem.account_ids.includes(activeAccount.id) ? activeAccount.id : undefined;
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
