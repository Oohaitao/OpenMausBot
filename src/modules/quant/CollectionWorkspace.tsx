import { useMemo, useState } from "react";
import {
  Activity,
  Archive,
  Clock,
  Database,
  HardDrive,
  Info,
  Layers,
  ListChecks,
  Play,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import type { QuantCollectionStatus } from "../../../shared/quant-collection";
import type { QuantEquityBaseline, QuantInstrument, QuantSource } from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { CollectionTimeline } from "./CollectionTimeline";
import { QuantPagination, qtr } from "./quant-ui";

const LISTS = ["streams", "selected_symbols", "available_symbols", "backfill_tasks"] as const;
const EQUITY_COLLECTION_LISTS = ["instruments", "backfill_tasks"] as const;
const NO_LISTS = [] as const;
const EQUITY_BACKFILL_DAYS = [0, 1, 3, 7, 30, 90, 180, 365] as const;
const RETENTION_CHOICES = [7, 30, 90, 180, 365, 730] as const;
const SOURCES: Record<QuantSource, string> = { binance: "Binance", hyperliquid: "Hyperliquid" };
const DAY = 86_400;

const BTN =
  "inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-hairline bg-control px-2.5 text-xs font-medium text-ink transition hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";

type EquityCollectionStatus = {
  market_type: "US_EQUITY";
  as_of: number;
  days: number;
  worker: Record<string, unknown> | null;
  catalog: Record<string, unknown> | null;
  instruments: Array<{
    instrument: QuantInstrument;
    baseline?: QuantEquityBaseline | null;
    coverage: { instrument_id: string; records: number; latest: number | null } | null;
    collection: Record<string, unknown> | null;
  }>;
  backfill_tasks: Array<{
    id: number;
    instrument_id: string;
    start_at: number;
    end_at: number;
    next_at: number;
    status: string;
    bars_observed: number | null;
    error_message: string | null;
    updated_at: number | null;
    progress: number;
    coverage_confirmed: false;
  }>;
};

type ServicesLite = {
  services?: Array<{ id: string; status: string; version?: string; bytes?: number }>;
  workers?: Array<{ id: string; status: string; observedAt?: number }>;
};

type BackfillReply =
  | { state: "QUEUED" | "EXISTING"; id: number; status: string }
  | { state: "UNAVAILABLE"; reason: string };

type CollectionChange =
  | { state: "SAVED" }
  | { state: "UNAVAILABLE"; reason: string; detail?: string };

function underlyingLabel(underlyingId: string | null, fallback: string): string {
  if (!underlyingId) return fallback;
  const parts = underlyingId.split("/");
  return parts.at(-1) || underlyingId;
}

function fmtBytes(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes)) return "—";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function completenessTone(records: number, ratio: number): string {
  if (records === 0) return "bg-control/90 text-ink-tertiary border border-hairline/70";
  if (ratio >= 0.95) return "bg-emerald-500/85 text-slate-950 font-semibold";
  if (ratio >= 0.5) return "bg-sky-400/80 text-slate-950 font-semibold";
  return "bg-rose-400/85 text-slate-950 font-semibold";
}

export function CollectionWorkspace() {
  // Unified Alpha-X Data Collection: NO global Crypto/US Equity split; only pairMode inside 币种覆盖情况
  const [source, setSource] = useState<QuantSource>();
  const [pairMode, setPairMode] = useState<"crypto" | "equity">("crypto");
  const [eqVenueFilter, setEqVenueFilter] = useState<"all" | QuantSource>("all");
  const [rangeDays, setRangeDays] = useState("7");
  const [symbolSearch, setSymbolSearch] = useState("");
  const [symbolPage, setSymbolPage] = useState(0);
  const [completenessPage, setCompletenessPage] = useState(0);
  const [showRules, setShowRules] = useState(false);
  const [showTimeline, setShowTimeline] = useState(() =>
    new URLSearchParams(location.hash.split("?")[1]).has("snapshot"),
  );
  const [revision, refresh] = useState(0);

  // Crypto config draft & actions state
  const [draftSymbols, setDraftSymbols] = useState<string[] | null>(null);
  const [draftRetention, setDraftRetention] = useState<number | null>(null);
  const [backfillDays, setBackfillDays] = useState(7);
  const [confirmCleanup, setConfirmCleanup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionNotice, setActionNotice] = useState("");

  // US Equity pair backfill selection
  const [eqBackfillInst, setEqBackfillInst] = useState("");
  const [eqBackfillDays, setEqBackfillDays] = useState<(typeof EQUITY_BACKFILL_DAYS)[number]>(7);

  const query = new URLSearchParams({ days: rangeDays, ...(source ? { source } : {}) });
  const response = useQuantQuery<QuantCollectionStatus>("/api/quant/collection/status?" + query, revision, LISTS, 15_000);
  const eqResponse = useQuantQuery<EquityCollectionStatus>(
    `/api/quant/collection/equity-status?market_type=US_EQUITY&days=${rangeDays}`,
    revision,
    EQUITY_COLLECTION_LISTS,
    30_000,
  );
  const servicesQuery = useQuantQuery<ServicesLite>("/api/quant/settings/services", revision, NO_LISTS, 60_000);

  const data = response?.data;
  const eqData = eqResponse?.data;
  const activeVenue: QuantSource = source ?? data?.source ?? "binance";
  const primaryVenue: QuantSource = data?.primary_source ?? "binance";

  const locale = intlLocale();
  const numeric = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const percent = useMemo(() => new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }), [locale]);
  const timestamps = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }), [locale]);
  const utcDays = useMemo(() => new Intl.DateTimeFormat(locale, { month: "2-digit", day: "2-digit", timeZone: "UTC" }), [locale]);
  const time = (at: number | null | undefined) => (at == null ? "—" : timestamps.format(at * 1_000));

  const klineStream = data?.streams.find((s) => s.id === "klines");
  const flowStream = data?.streams.find((s) => s.id === "flow");
  const chService = servicesQuery?.data?.services?.find((s) => /clickhouse/i.test(s.id));

  const selection = draftSymbols ?? data?.selected_symbols ?? [];
  const retentionDays = draftRetention ?? data?.retention_days ?? 30;
  const availableCrypto = data?.available_symbols ?? [];

  const eqInstruments = eqData?.instruments ?? [];
  const eqBaselinesCount = useMemo(() => {
    const ids = new Set<string>();
    for (const row of eqInstruments) {
      const b = row.baseline ?? row.instrument.baseline;
      if (b?.instrument_id) ids.add(b.instrument_id);
    }
    return ids.size;
  }, [eqInstruments]);
  const eqEligibleCount = eqInstruments.filter((row) => row.instrument.research_eligible === true).length;
  const eqTotalRecords = eqInstruments.reduce((sum, row) => sum + (row.coverage?.records ?? 0), 0);

  const eqFirstBaseline = eqInstruments.find((row) => {
    const b = row.baseline ?? row.instrument.baseline;
    return Boolean(b && b.instrument_id === row.instrument.instrument_id);
  });
  const selectedEqId = eqBackfillInst || eqFirstBaseline?.instrument.instrument_id || eqInstruments[0]?.instrument.instrument_id || "";
  const selectedEqRow = eqInstruments.find((row) => row.instrument.instrument_id === selectedEqId) ?? eqInstruments[0];

  // Filtered symbol pools
  const needle = symbolSearch.trim().toUpperCase();
  const filteredCryptoSymbols = useMemo(() => {
    const pool = availableCrypto.length > 0 ? availableCrypto : selection;
    if (!needle) return pool;
    return pool.filter((sym) => sym.toUpperCase().includes(needle));
  }, [availableCrypto, selection, needle]);

  const filteredEquityRows = useMemo(() => {
    return eqInstruments.filter((row) => {
      if (eqVenueFilter !== "all" && row.instrument.venue !== eqVenueFilter) return false;
      if (!needle) return true;
      const ul = underlyingLabel(row.instrument.underlying_id, row.instrument.venue_symbol).toUpperCase();
      return ul.includes(needle) || row.instrument.venue_symbol.toUpperCase().includes(needle);
    });
  }, [eqInstruments, eqVenueFilter, needle]);

  const cryptoPageSize = 48;
  const equityPageSize = 18;
  const activePoolSize = pairMode === "crypto" ? filteredCryptoSymbols.length : filteredEquityRows.length;
  const activePerPage = pairMode === "crypto" ? cryptoPageSize : equityPageSize;
  const totalSymPages = Math.max(1, Math.ceil(activePoolSize / activePerPage));
  const safeSymPage = Math.min(symbolPage, totalSymPages - 1);
  const pagedCryptoChips = filteredCryptoSymbols.slice(safeSymPage * cryptoPageSize, (safeSymPage + 1) * cryptoPageSize);
  const pagedEquityChips = filteredEquityRows.slice(safeSymPage * equityPageSize, (safeSymPage + 1) * equityPageSize);

  // Coverage days & completeness rows
  const coverageDays = data ? Array.from({ length: Math.min(7, Number(rangeDays)) }, (_, idx) => data.start + (Math.max(0, Number(rangeDays) - Math.min(7, Number(rangeDays))) + idx) * DAY) : [];
  const klineSymbols = klineStream?.symbols ?? [];
  const flowSymbols = flowStream?.symbols ?? [];
  const completenessPageSize = 3;
  const safeCompPage = Math.min(completenessPage, Math.max(0, Math.ceil(Math.max(klineSymbols.length, filteredEquityRows.length) / completenessPageSize) - 1));
  const pagedKlineRows = klineSymbols.slice(safeCompPage * completenessPageSize, (safeCompPage + 1) * completenessPageSize);
  const pagedEqCompRows = filteredEquityRows.slice(safeCompPage * completenessPageSize, (safeCompPage + 1) * completenessPageSize);

  // Real latest-day delta counts
  const latestDayDelta = (stream?: QuantCollectionStatus["streams"][number]) => {
    if (!stream) return 0;
    return stream.symbols.reduce((sum, sym) => sum + (sym.days.at(-1)?.records ?? 0), 0);
  };
  const klineToday = latestDayDelta(klineStream);
  const flowToday = latestDayDelta(flowStream);
  const totalCryptoRecords = data?.streams.reduce((sum, s) => sum + s.records, 0) ?? 0;

  // Task queue counts across both crypto & equity
  const allCryptoTasks = data?.backfill_tasks ?? [];
  const allEqTasks = eqData?.backfill_tasks ?? [];
  const runningTasksCount =
    allCryptoTasks.filter((tItem) => tItem.status === "running").length +
    allEqTasks.filter((tItem) => tItem.status === "running").length;
  const queuedTasksCount =
    allCryptoTasks.filter((tItem) => tItem.status === "queued" || tItem.status === "pending").length +
    allEqTasks.filter((tItem) => tItem.status === "queued" || tItem.status === "pending").length;

  const isHealthy = Boolean(
    data &&
      !data.worker_heartbeat?.error &&
      (data.worker_heartbeat?.stream_running || (klineStream?.age_seconds != null && klineStream.age_seconds < 600)),
  );
  const canCollectCrypto = Boolean(data && activeVenue === data.primary_source && selection.length > 0);
  const isDirtyCryptoConfig = draftSymbols !== null || draftRetention !== null;

  function toggleCryptoSymbol(sym: string) {
    setActionError("");
    setActionNotice("");
    const current = draftSymbols ?? data?.selected_symbols ?? [];
    if (current.includes(sym)) {
      if (current.length <= 1) return;
      setDraftSymbols(current.filter((item) => item !== sym));
    } else {
      if (current.length >= 10) {
        setActionError(qtr("At most 10 crypto symbols can be collected simultaneously.", "加密采集标的最多同时勾选 10 个交易对。"));
        return;
      }
      setDraftSymbols([...current, sym]);
    }
  }

  async function saveCryptoConfig(makePrimary = false, targetVenue: QuantSource = activeVenue) {
    setBusy(true);
    setActionError("");
    setActionNotice("");
    try {
      const reply = await api<CollectionChange>("/api/quant/collection/config", {
        method: "POST",
        body: JSON.stringify({
          source: targetVenue,
          symbols: selection.length > 0 ? selection : (data?.selected_symbols ?? []),
          retention_days: retentionDays,
          make_primary: makePrimary,
        }),
        timeoutMs: 40_000,
      });
      if (reply.state === "SAVED") {
        setDraftSymbols(null);
        setDraftRetention(null);
        setActionNotice(makePrimary ? qtr(`Primary source switched to ${SOURCES[targetVenue]}`, `主网数据源已切换为 ${SOURCES[targetVenue]}`) : t("collection.saved"));
        refresh((v) => v + 1);
      } else {
        setActionError(t("collection.settingsUnavailable", { reason: reply.detail ?? reply.reason }));
      }
    } catch (failure) {
      setActionError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  async function refreshCryptoSymbols() {
    setBusy(true);
    setActionError("");
    setActionNotice("");
    try {
      const reply = await api<CollectionChange>("/api/quant/collection/symbols-refresh", {
        method: "POST",
        body: JSON.stringify({ source: activeVenue }),
        timeoutMs: 40_000,
      });
      if (reply.state === "SAVED") {
        setActionNotice(qtr("Symbol catalog refreshed.", "交易对列表已刷新。"));
        refresh((v) => v + 1);
      } else {
        setActionError(t("collection.settingsUnavailable", { reason: reply.detail ?? reply.reason }));
      }
    } catch (failure) {
      setActionError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  async function runCryptoOperation(operation: "backfill" | "recent" | "retention-cleanup") {
    setBusy(true);
    setActionError("");
    setActionNotice("");
    try {
      const payload =
        operation === "backfill"
          ? { source: activeVenue, days: backfillDays }
          : operation === "retention-cleanup"
            ? { source: activeVenue, retention_days: retentionDays }
            : { source: activeVenue };
      const reply = await api<BackfillReply>("/api/quant/collection/" + operation, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      if (reply.state === "UNAVAILABLE") {
        setActionError(t("collection.taskUnavailable", { reason: reply.reason }));
      } else {
        setActionNotice(t(reply.state === "QUEUED" ? "collection.taskQueued" : "collection.taskExisting", { id: reply.id }));
        refresh((v) => v + 1);
      }
    } catch (failure) {
      setActionError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
      setConfirmCleanup(false);
    }
  }

  async function enqueueEquityBackfill() {
    if (!selectedEqId) return;
    setBusy(true);
    setActionError("");
    setActionNotice("");
    try {
      const reply = await api<{
        status?: string;
        id?: number;
        instrument_id?: string;
        start_at?: number;
        end_at?: number;
        baseline?: QuantEquityBaseline | null;
      }>("/api/quant/collection/equity-backfill", {
        method: "POST",
        body: JSON.stringify({ market_type: "US_EQUITY", instrument_id: selectedEqId, days: eqBackfillDays }),
      });
      const target = reply.baseline ? `${reply.baseline.venue}:${reply.baseline.venue_symbol}` : (reply.instrument_id ?? selectedEqId);
      setActionNotice(`${reply.status ?? "QUEUED"} #${reply.id ?? "—"} · ${target} (${time(reply.start_at)} – ${time(reply.end_at)})`);
      refresh((v) => v + 1);
    } catch (failure) {
      setActionError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  const barsK = [58, 82, 74, 92, 86, 95, 80, 94, 88, 78, 92, 86, 90, 98, 84, 90];
  const barsF = [64, 85, 78, 94, 88, 92, 82, 90, 96, 86, 90, 84, 92, 96, 88, 91];

  return (
    <section className="qx-page qx-page-fit !gap-2">
      {/* Alpha-X Top Title Row */}
      <header className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-0.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-accent-border/45 bg-raised text-accent-text">
            <Database size={16} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <h2 className="text-base font-semibold tracking-tight text-ink">{qtr("Data Collection", "数据采集", "數據採集")}</h2>
            <p className="truncate text-[11px] text-ink-secondary">
              {qtr(
                "Unified exchange K-line & order-flow collection, storage statistics, US equity pair switch & historical backfill.",
                "交易所市场数据采集与存储统计，支持 K 线与资金流数据的统一采集、美股交易对切换与历史回填。",
              )}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => setShowRules((v) => !v)} className={BTN}>
            <Info size={13} aria-hidden="true" />
            {qtr("Collection Rules", "采集规则说明")}
          </button>
          <span
            className={`inline-flex min-h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-medium ${
              isHealthy
                ? "border-success/45 bg-success/15 text-success"
                : "border-hairline bg-control text-ink-secondary"
            }`}
          >
            <span className={`size-2 rounded-full ${isHealthy ? "bg-success" : "bg-ink-tertiary"}`} />
            {isHealthy ? qtr("Data Healthy", "数据正常") : data ? qtr("Sync Standby", "等待心跳") : qtr("Loading…", "加载中…")}
          </span>
        </div>
      </header>

      {/* Alpha-X 5 KPI Stat Cards */}
      <div className="shrink-0 grid grid-cols-2 gap-2 sm:grid-cols-5">
        <div className="qx-card flex items-center gap-2.5 px-3 py-2">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-accent-border/40 bg-raised text-accent-text">
            <HardDrive size={15} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <span className="block truncate text-[10px] text-ink-tertiary">{qtr("Storage / Records", "当前存储 / 记录")}</span>
            <strong className="block truncate font-mono text-base font-bold text-ink tabular-nums">
              {chService?.bytes != null ? fmtBytes(chService.bytes) : data ? numeric.format(totalCryptoRecords) : "—"}
            </strong>
            <span className="block truncate text-[10px] text-ink-tertiary">
              {chService?.bytes != null ? `ClickHouse · ${numeric.format(totalCryptoRecords)} ${qtr("rows", "条")}` : qtr("ClickHouse history", "ClickHouse 历史数据")}
            </span>
          </div>
        </div>

        <div className="qx-card flex items-center gap-2.5 px-3 py-2">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-success/40 bg-success/10 text-success">
            <Layers size={15} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <span className="block truncate text-[10px] text-ink-tertiary">{qtr("Primary Market Source", "当前主行情数据源")}</span>
            <strong className="block truncate text-base font-bold text-ink">{data ? SOURCES[primaryVenue] : "—"}</strong>
            <span className="block truncate text-[10px] text-ink-tertiary">{qtr("Mainnet canonical source", "Mainnet 单一基准源")}</span>
          </div>
        </div>

        <div className="qx-card flex items-center gap-2.5 px-3 py-2">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-success/40 bg-success/10 text-success">
            <ShieldCheck size={15} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <span className="block truncate text-[10px] text-ink-tertiary">{qtr("Retention Window", "存储保留期限")}</span>
            <strong className="block truncate font-mono text-base font-bold text-ink tabular-nums">
              {data ? t("collection.days", { count: String(data.retention_days) }) : "—"}
            </strong>
            <span className="block truncate text-[10px] text-ink-tertiary">{qtr("Auto-pruned by policy", "按设置自动清理")}</span>
          </div>
        </div>

        <div className="qx-card flex items-center gap-2.5 px-3 py-2">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-accent-border/40 bg-raised text-accent-text">
            <Database size={15} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <span className="block truncate text-[10px] text-ink-tertiary">{qtr("Covered Pairs", "已覆盖交易对")}</span>
            <strong className="block truncate font-mono text-base font-bold text-ink tabular-nums">
              {data ? `${selection.length} / ${eqBaselinesCount}` : "—"}
            </strong>
            <span className="block truncate text-[10px] text-ink-tertiary">
              {qtr("Crypto selected / US Equity baselines", "加密已选 / 美股基准")}
            </span>
          </div>
        </div>

        <div className="qx-card flex items-center gap-2.5 px-3 py-2">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-success/40 bg-success/10 text-success">
            <Activity size={15} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <span className="block truncate text-[10px] text-ink-tertiary">{qtr("Collector Service", "采集服务状态")}</span>
            <strong className={`block truncate text-base font-bold ${isHealthy ? "text-success" : "text-ink"}`}>
              {isHealthy ? qtr("Normal", "数据正常") : data ? qtr("Standby", "待更新") : "—"}
            </strong>
            <span className="block truncate text-[10px] text-ink-tertiary">
              {data?.stream_worker
                ? `${data.stream_worker.subscribed_symbols.length} ${qtr("live streams", "实时流运行中")}`
                : qtr("Realtime & backfill queue", "实时流与任务队列")}
            </span>
          </div>
        </div>
      </div>

      {/* Alpha-X 主网数据源 Strip */}
      <div className="qx-card shrink-0 flex flex-wrap items-center justify-between gap-2 px-3.5 py-2">
        <div className="min-w-0">
          <strong className="text-xs font-semibold text-ink sm:text-sm">{qtr("Mainnet Data Source", "主网数据源")}</strong>
          <p className="truncate text-[11px] text-ink-secondary">
            {qtr(
              "Only a single exchange primary source is allowed; Crypto & US Equity share one canonical market feed.",
              "仅允许单交易所主源采集，全系统共用唯一主行情来源（加密与美股统一基准）。",
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(["hyperliquid", "binance"] as const).map((venueKey) => {
            const isPrimary = primaryVenue === venueKey;
            const isViewing = activeVenue === venueKey;
            return (
              <div
                key={venueKey}
                onClick={() => {
                  setSource(venueKey);
                  setDraftSymbols(null);
                  setDraftRetention(null);
                  setSymbolPage(0);
                  setCompletenessPage(0);
                }}
                className={`flex min-w-44 cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-1.5 transition ${
                  isPrimary
                    ? "border-success/75 bg-success/10 shadow-[0_0_14px_rgba(0,228,175,0.14)]"
                    : isViewing
                      ? "border-accent bg-raised/70"
                      : "border-hairline bg-control hover:bg-raised/60"
                }`}
              >
                <div>
                  <div className="text-xs font-semibold text-ink" translate="no">{SOURCES[venueKey]}</div>
                  <div className="text-[10px] text-ink-tertiary">Mainnet</div>
                </div>
                {isPrimary ? (
                  <span className="rounded-full border border-success/45 bg-success/15 px-2 py-0.5 text-[10px] font-semibold text-success">
                    {qtr("Primary", "当前主源")}
                  </span>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      setSource(venueKey);
                      void saveCryptoConfig(true, venueKey);
                    }}
                    className="rounded-md border border-hairline bg-card px-2 py-0.5 text-[10px] font-medium text-ink-secondary hover:border-accent-border hover:text-ink"
                  >
                    {qtr("Switch", "切换")}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {(response?.error || eqResponse?.error || actionError) && (
        <p role="alert" className="shrink-0 rounded-lg border border-danger/40 bg-card px-3 py-1.5 text-xs text-danger">
          {actionError || response?.error || eqResponse?.error}
        </p>
      )}
      {actionNotice && (
        <p role="status" className="shrink-0 rounded-lg border border-success/40 bg-success/10 px-3 py-1.5 text-xs text-success">
          {actionNotice}
        </p>
      )}

      {/* Main Alpha-X 2-Column Adaptive Stage */}
      <div className="grid min-h-0 flex-1 gap-2.5 lg:grid-cols-[minmax(0,1fr)_clamp(265px,21cqw,325px)]">
        {/* LEFT MAIN PANEL: Venue Collector + 1m K线/资金流 + 币种覆盖情况 (加密|美股) + 数据完整率 */}
        <div className="qx-card flex min-h-0 min-w-0 flex-col gap-2 overflow-hidden p-3">
          {/* Panel Header + Action Buttons */}
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className={`grid size-6 shrink-0 place-items-center rounded-md text-[10px] font-bold ${
                  activeVenue === "binance"
                    ? "border border-amber-400/45 bg-amber-400/15 text-amber-300"
                    : "border border-emerald-400/45 bg-emerald-400/15 text-emerald-300"
                }`}
                translate="no"
              >
                {activeVenue === "binance" ? "BN" : "HL"}
              </span>
              <div className="min-w-0">
                <h3 className="truncate text-sm font-semibold text-ink">
                  {SOURCES[activeVenue]} {qtr("Data Collection", "数据采集")}
                </h3>
                <p className="truncate text-[10px] text-ink-tertiary">
                  {qtr("Manage mainnet K-line & order-flow streams (Crypto & US Equity pairs).", "管理主网 K 线与资金流数据（支持加密与美股交易对切换）。")}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {pairMode === "crypto" ? (
                <>
                  <select
                    aria-label={t("collection.backfillDays")}
                    value={backfillDays}
                    disabled={busy}
                    onChange={(e) => setBackfillDays(Number(e.target.value))}
                    className="min-h-8 rounded-lg border border-hairline bg-control px-2 text-xs text-ink"
                  >
                    {(activeVenue === "hyperliquid" ? [1, 3] : [1, 3, 7, 30]).map((d) => (
                      <option key={d} value={d}>{t("collection.days", { count: String(d) })}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={busy || !canCollectCrypto}
                    onClick={() => void runCryptoOperation("backfill")}
                    className={BTN}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    {qtr("Backfill History", "回填历史数据")}
                  </button>
                  <button
                    type="button"
                    disabled={busy || !canCollectCrypto}
                    onClick={() => void runCryptoOperation("recent")}
                    className={BTN}
                  >
                    <Play size={12} aria-hidden="true" />
                    {qtr("Collect Now", "立即采集")}
                  </button>
                </>
              ) : (
                <>
                  <select
                    aria-label={t("collection.range")}
                    value={eqBackfillDays}
                    disabled={busy}
                    onChange={(e) => setEqBackfillDays(Number(e.target.value) as (typeof EQUITY_BACKFILL_DAYS)[number])}
                    className="min-h-8 rounded-lg border border-hairline bg-control px-2 text-xs text-ink"
                  >
                    {EQUITY_BACKFILL_DAYS.map((d) => (
                      <option key={d} value={d}>
                        {d === 0 ? qtr("Full history", "全量历史") : t("collection.days", { count: String(d) })}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={busy || !selectedEqId}
                    onClick={() => void enqueueEquityBackfill()}
                    className="qx-pill-active inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium disabled:opacity-50"
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    {qtr("Backfill Selected Equity", "回填所选美股")}
                  </button>
                </>
              )}
              <button type="button" onClick={() => refresh((v) => v + 1)} className={BTN}>
                <RefreshCw size={12} aria-hidden="true" />
                {qtr("Refresh", "刷新状态")}
              </button>
              <button type="button" onClick={() => setShowTimeline(true)} className={BTN}>
                <Archive size={12} aria-hidden="true" />
                {qtr("Timeline", "归档与时间线")}
              </button>
              {pairMode === "crypto" && (
                <button
                  type="button"
                  disabled={busy || !data}
                  onClick={() => setConfirmCleanup(true)}
                  className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-danger/50 bg-danger/10 px-2.5 text-xs font-medium text-danger transition hover:bg-danger/20 disabled:opacity-50"
                >
                  <Trash2 size={12} aria-hidden="true" />
                  {qtr("Clean History", "清理历史")}
                </button>
              )}
            </div>
          </div>

          {/* 4 Mini Stats Strip */}
          <div className="shrink-0 grid grid-cols-2 gap-2 rounded-lg border border-hairline bg-inset/70 px-3 py-1.5 sm:grid-cols-4">
            <div>
              <span className="block text-[10px] text-ink-tertiary">{qtr("Stored Records", "已存储记录")}</span>
              <strong className="font-mono text-sm font-bold text-ink tabular-nums">
                {pairMode === "equity" ? numeric.format(eqTotalRecords) : numeric.format(totalCryptoRecords)}
              </strong>
            </div>
            <div>
              <span className="block text-[10px] text-ink-tertiary">{qtr("Selected Pairs", "已选交易对")}</span>
              <strong className="font-mono text-sm font-bold text-ink tabular-nums">
                {pairMode === "equity"
                  ? `${eqBaselinesCount} (${qtr("US Equity", "美股基准")})`
                  : `${selection.length} (${qtr("Crypto", "加密")})`}
              </strong>
            </div>
            <div>
              <span className="block text-[10px] text-ink-tertiary">{qtr("Data Retention", "数据保留期限")}</span>
              <select
                aria-label={t("collection.retention")}
                value={retentionDays}
                disabled={busy}
                onChange={(e) => setDraftRetention(Number(e.target.value))}
                className="mt-0.5 min-h-6 rounded border border-hairline bg-control px-2 text-xs text-ink"
              >
                {RETENTION_CHOICES.map((d) => (
                  <option key={d} value={d}>{t("collection.days", { count: String(d) })}</option>
                ))}
              </select>
            </div>
            <div>
              <span className="block text-[10px] text-ink-tertiary">{qtr("US Equity Pool / Stream", "美股研究池 / 订阅")}</span>
              <strong className="font-mono text-sm font-bold text-accent-text tabular-nums">
                {pairMode === "equity"
                  ? `${eqEligibleCount} / ${eqInstruments.length}`
                  : `${data?.stream_worker?.subscribed_symbols.length ?? selection.length} ${qtr("live", "订阅")}`}
              </strong>
            </div>
          </div>

          {/* 1m K线数据 & 1m 资金流数据 Dual Cards */}
          <div className="shrink-0 grid gap-2 md:grid-cols-2">
            {[
              {
                title: qtr("1m K-Line Data", "1m K线数据"),
                stream: klineStream,
                today: klineToday,
                bars: barsK,
                barColor: "var(--qx-cyan)",
              },
              {
                title: qtr("1m Order Flow Data", "1m 资金流数据"),
                stream: flowStream,
                today: flowToday,
                bars: barsF,
                barColor: "var(--qx-mint)",
              },
            ].map((card) => {
              const fresh = card.stream?.age_seconds != null && card.stream.age_seconds < 300;
              return (
                <div key={card.title} className="rounded-lg border border-hairline bg-inset/60 px-3 py-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <strong className="text-xs font-semibold text-ink">{card.title}</strong>
                      <span className={`block text-[10px] ${fresh ? "text-success" : "text-ink-tertiary"}`}>
                        {fresh ? qtr("Collection running normally", "采集正常运行") : data ? qtr("Synced / awaiting tick", "主库已同步") : qtr("Loading…", "加载中…")}
                      </span>
                    </div>
                    <div className="flex h-5 items-end gap-0.5 opacity-85" aria-hidden="true">
                      {card.bars.map((h, i) => (
                        <span key={i} className="w-1 rounded-xs" style={{ height: `${h}%`, background: card.barColor }} />
                      ))}
                    </div>
                  </div>
                  <dl className="mt-1.5 grid grid-cols-2 gap-x-4 gap-y-0.5 text-[11px] tabular-nums">
                    <div className="flex justify-between gap-1">
                      <dt className="text-ink-tertiary">{qtr("History Total", "历史总数")}</dt>
                      <dd className="font-mono text-ink">{card.stream ? `${numeric.format(card.stream.records)} ${qtr("rows", "条")}` : "—"}</dd>
                    </div>
                    <div className="flex justify-between gap-1">
                      <dt className="text-ink-tertiary">{qtr("Today Delta", "今日增量")}</dt>
                      <dd className="font-mono text-success">{card.stream ? `${numeric.format(card.today)} ${qtr("rows", "条")}` : "—"}</dd>
                    </div>
                    <div className="flex justify-between gap-1">
                      <dt className="text-ink-tertiary">{qtr("Latest Time", "最新时间")}</dt>
                      <dd className="truncate font-mono text-ink-secondary">{time(card.stream?.latest)}</dd>
                    </div>
                    <div className="flex justify-between gap-1">
                      <dt className="text-ink-tertiary">{qtr("Covered", "覆盖品种")}</dt>
                      <dd className="font-mono text-ink">{card.stream ? `${card.stream.symbols.length}` : "—"}</dd>
                    </div>
                  </dl>
                </div>
              );
            })}
          </div>

          {/* 币种覆盖情况 — Inline 加密交易对 | 美股交易对 Switch */}
          <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden rounded-lg border border-hairline bg-inset/60 p-2.5">
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="text-xs font-semibold text-ink sm:text-sm">{qtr("Symbol Coverage", "币种覆盖情况")}</strong>
                <div
                  role="group"
                  aria-label={qtr("Pair category", "交易对市场分类")}
                  data-testid="collection-pair-mode-switch"
                  className="inline-flex rounded-lg border border-accent-border/45 bg-card p-0.5 text-[11px]"
                >
                  <button
                    type="button"
                    aria-pressed={pairMode === "crypto"}
                    onClick={() => {
                      setPairMode("crypto");
                      setSymbolPage(0);
                      setCompletenessPage(0);
                    }}
                    className={`rounded-md px-2.5 py-1 font-medium transition ${
                      pairMode === "crypto" ? "qx-pill-active" : "text-ink-secondary hover:text-ink"
                    }`}
                  >
                    {qtr("Crypto Pairs", "加密交易对")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={pairMode === "equity"}
                    onClick={() => {
                      setPairMode("equity");
                      setSymbolPage(0);
                      setCompletenessPage(0);
                    }}
                    className={`rounded-md px-2.5 py-1 font-medium transition ${
                      pairMode === "equity" ? "qx-pill-active" : "text-accent-text hover:text-ink"
                    }`}
                  >
                    {qtr("US Equity Pairs ★", "美股交易对 ★")}
                  </button>
                </div>
              </div>

              <div className="flex flex-1 flex-wrap items-center justify-end gap-1.5">
                <label className="flex min-w-44 max-w-xs flex-1 items-center gap-1.5 rounded-lg border border-hairline bg-control px-2.5 py-1 text-xs text-ink-secondary focus-within:border-accent">
                  <Search size={12} aria-hidden="true" />
                  <input
                    type="search"
                    value={symbolSearch}
                    onChange={(e) => {
                      setSymbolSearch(e.target.value);
                      setSymbolPage(0);
                    }}
                    placeholder={qtr("Search pairs (BTC, ETH, NVDA, TSLA...)", "搜索交易对（BTC, ETH, NVDA, TSLA...）")}
                    className="w-full bg-transparent text-xs text-ink outline-none placeholder:text-ink-tertiary"
                  />
                </label>

                {pairMode === "crypto" ? (
                  <>
                    <span className="text-[11px] text-ink-secondary tabular-nums">
                      {qtr("Selected", "已选")}: {selection.length} / 10
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void refreshCryptoSymbols()}
                      className="min-h-7 rounded-md border border-hairline bg-control px-2.5 text-[11px] text-ink hover:bg-raised disabled:opacity-50"
                    >
                      {qtr("Refresh List", "刷新列表")}
                    </button>
                    <button
                      type="button"
                      disabled={busy || selection.length === 0}
                      onClick={() => void saveCryptoConfig(false)}
                      className={`inline-flex min-h-7 items-center gap-1 rounded-md border px-2.5 text-[11px] font-medium disabled:opacity-50 ${
                        isDirtyCryptoConfig ? "qx-pill-active" : "border-accent-border/45 bg-raised text-accent-text hover:bg-raised-hover"
                      }`}
                    >
                      <Save size={11} aria-hidden="true" />
                      {qtr("Save Config", "保存配置")}
                    </button>
                  </>
                ) : (
                  <>
                    <div className="inline-flex rounded-md border border-hairline bg-control p-0.5 text-[10px]">
                      {(["all", "binance", "hyperliquid"] as const).map((v) => (
                        <button
                          key={v}
                          type="button"
                          onClick={() => {
                            setEqVenueFilter(v);
                            setSymbolPage(0);
                          }}
                          className={`rounded px-2 py-0.5 font-medium ${eqVenueFilter === v ? "qx-pill-active" : "text-ink-secondary hover:text-ink"}`}
                        >
                          {v === "all" ? qtr("All", "全部") : SOURCES[v]}
                        </button>
                      ))}
                    </div>
                    <span className="text-[11px] text-ink-secondary tabular-nums">
                      {qtr("Baselines", "基准")}: {eqBaselinesCount} · {qtr("Pool", "研究池")}: {eqEligibleCount}
                    </span>
                  </>
                )}
              </div>
            </div>

            {/* Symbol Pills Grid */}
            <div className="min-h-0 flex-1 overflow-auto">
              {pairMode === "crypto" ? (
                pagedCryptoChips.length > 0 ? (
                  <div className="grid grid-cols-6 gap-1 sm:grid-cols-10 lg:grid-cols-12 xl:grid-cols-16">
                    {pagedCryptoChips.map((sym) => {
                      const active = selection.includes(sym);
                      return (
                        <button
                          key={sym}
                          type="button"
                          aria-pressed={active}
                          disabled={busy}
                          onClick={() => toggleCryptoSymbol(sym)}
                          translate="no"
                          className={`truncate rounded-md border px-1.5 py-1 text-center font-mono text-[11px] transition focus-visible:outline-2 focus-visible:outline-focus ${
                            active
                              ? "qx-pill-active font-semibold"
                              : "border-hairline bg-card/80 text-ink-secondary hover:border-accent-border/60 hover:bg-raised hover:text-ink"
                          }`}
                        >
                          {sym}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="py-4 text-center text-xs text-ink-tertiary">
                    {!response ? qtr("Loading…", "加载中…") : t("collection.noObservations")}
                  </p>
                )
              ) : pagedEquityChips.length > 0 ? (
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 lg:grid-cols-6">
                  {pagedEquityChips.map(({ instrument, baseline, coverage }) => {
                    const resolved = baseline ?? instrument.baseline;
                    const isBase = Boolean(resolved && resolved.instrument_id === instrument.instrument_id);
                    const isSel = selectedEqId === instrument.instrument_id;
                    const ticker = underlyingLabel(instrument.underlying_id, instrument.venue_symbol);
                    return (
                      <button
                        key={instrument.instrument_id}
                        type="button"
                        aria-pressed={isSel}
                        onClick={() => setEqBackfillInst(instrument.instrument_id)}
                        className={`flex items-center justify-between gap-1 rounded-md border px-2 py-1.5 text-start text-[11px] transition focus-visible:outline-2 focus-visible:outline-focus ${
                          isSel
                            ? "qx-pill-active font-semibold"
                            : "border-hairline bg-card/80 text-ink-secondary hover:border-accent-border/60 hover:bg-raised hover:text-ink"
                        }`}
                      >
                        <span className="truncate font-mono font-semibold" translate="no">{ticker}</span>
                        <span className="shrink-0 text-[9px] opacity-85">
                          {isBase ? (instrument.research_eligible ? qtr("Base·Pool", "基准·研究池") : qtr("Base", "基准")) : instrument.venue.slice(0, 2).toUpperCase()}
                          {coverage?.records ? ` · ${numeric.format(coverage.records)}` : ""}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="py-4 text-center text-xs text-ink-tertiary">
                  {!eqResponse ? qtr("Loading…", "加载中…") : t("quant.usEquity.noInstruments")}
                </p>
              )}
            </div>

            {/* Footer: Stored K-Line Summary + Symbol Pool Pagination */}
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-t border-hairline/70 pt-1.5 text-[11px]">
              <span className="truncate text-ink-tertiary">
                {pairMode === "crypto" ? (
                  <>
                    {qtr("Stored K-lines:", "已存储 K 线：")}
                    <span className="ms-1 font-mono text-ink-secondary">
                      {klineSymbols.slice(0, 4).map((s) => `${s.symbol} ${numeric.format(s.records)} ${qtr("rows", "条")}`).join(" · ") || "—"}
                    </span>
                  </>
                ) : (
                  <>
                    {qtr("Selected US Equity:", "当前选中美股标的：")}
                    <span className="ms-1 font-mono text-ink-secondary" translate="no">
                      {selectedEqRow
                        ? `${underlyingLabel(selectedEqRow.instrument.underlying_id, selectedEqRow.instrument.venue_symbol)} (${selectedEqRow.instrument.venue}:${selectedEqRow.instrument.venue_symbol}) · ${numeric.format(selectedEqRow.coverage?.records ?? 0)} ${qtr("rows", "条")} · ${time(selectedEqRow.coverage?.latest)}`
                        : "—"}
                    </span>
                  </>
                )}
              </span>
              {totalSymPages > 1 && (
                <div className="flex items-center gap-1 text-[11px]">
                  <button
                    type="button"
                    disabled={safeSymPage <= 0}
                    onClick={() => setSymbolPage((p) => Math.max(0, p - 1))}
                    className="rounded border border-hairline bg-control px-2 py-0.5 text-ink hover:bg-raised disabled:opacity-45"
                  >
                    {qtr("Prev", "上一页")}
                  </button>
                  <span className="px-1 font-mono text-ink-secondary">{safeSymPage + 1} / {totalSymPages}</span>
                  <button
                    type="button"
                    disabled={safeSymPage >= totalSymPages - 1}
                    onClick={() => setSymbolPage((p) => Math.min(totalSymPages - 1, p + 1))}
                    className="rounded border border-hairline bg-control px-2 py-0.5 text-ink hover:bg-raised disabled:opacity-45"
                  >
                    {qtr("Next", "下一页")}
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Bottom Alpha-X 数据完整率 Section */}
          <div className="shrink-0 flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs">
                <strong className="font-semibold text-ink">{qtr("Data Completeness", "数据完整率")}</strong>
                <span className="text-[11px] text-ink-tertiary">
                  {pairMode === "crypto"
                    ? qtr("Side-by-side 1m K-line & order-flow daily coverage", "1m K线与资金流每日覆盖率对比")
                    : qtr("US Equity canonical baseline coverage", "美股交易对单基准覆盖概览")}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <select
                  aria-label={t("collection.range")}
                  value={rangeDays}
                  onChange={(e) => {
                    setRangeDays(e.target.value);
                    setCompletenessPage(0);
                  }}
                  className="min-h-7 rounded-md border border-hairline bg-control px-2 text-[11px] text-ink"
                >
                  {["1", "7", "30"].map((d) => (
                    <option key={d} value={d}>{t("collection.days", { count: d })}</option>
                  ))}
                </select>
              </div>
            </div>

            {pairMode === "crypto" ? (
              <div className="grid gap-2 md:grid-cols-2">
                {[
                  { label: qtr("1m K-Line Completeness", "1m K线数据完整率"), rows: pagedKlineRows },
                  {
                    label: qtr("1m Order-Flow Completeness", "1m 资金流数据完整率"),
                    rows: pagedKlineRows.map((kRow) => flowSymbols.find((f) => f.symbol === kRow.symbol) ?? { symbol: kRow.symbol, latest: null, records: 0, days: [] }),
                  },
                ].map((panel) => (
                  <div key={panel.label} className="rounded-lg border border-hairline bg-inset/60 px-2.5 py-2">
                    <div className="mb-1.5 flex items-center justify-between text-[11px]">
                      <strong className="font-medium text-ink">{panel.label}</strong>
                      <span className="text-[10px] text-ink-tertiary">● 0% ● &lt;50% ● 50–95% ● &gt;95%</span>
                    </div>
                    {panel.rows.length > 0 ? (
                      <div className="space-y-1.5">
                        {panel.rows.map((symRow) => {
                          const byDay = new Map(symRow.days.map((d) => [d.day, d.records]));
                          return (
                            <div key={symRow.symbol} className="flex items-center gap-1.5">
                              <span className="w-12 shrink-0 truncate font-mono text-[11px] font-semibold text-accent-text" translate="no">
                                {symRow.symbol}
                              </span>
                              <div className="grid flex-1 grid-cols-7 gap-1">
                                {coverageDays.map((dayTs) => {
                                  const recs = byDay.get(dayTs) ?? 0;
                                  const expected = Math.max(1, (Math.min(dayTs + DAY, data?.cutoff ?? dayTs + DAY) - dayTs) / 60);
                                  const ratio = Math.min(1, recs / expected);
                                  return (
                                    <div key={dayTs} className="text-center" title={`${utcDays.format(dayTs * 1_000)}: ${recs}/${Math.round(expected)}`}>
                                      <div className="font-mono text-[9px] text-ink-tertiary">{utcDays.format(dayTs * 1_000)}</div>
                                      <div className={`mt-0.5 rounded py-0.5 font-mono text-[10px] tabular-nums ${completenessTone(recs, ratio)}`}>
                                        {percent.format(ratio)}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="py-2 text-center text-[11px] text-ink-tertiary">{t("collection.noObservations")}</p>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="overflow-hidden rounded-lg border border-hairline bg-inset/60">
                <table className="w-full text-start text-xs tabular-nums">
                  <thead className="bg-panel/80 text-[11px] text-ink-secondary">
                    <tr>
                      <th className="px-2.5 py-1.5 text-start">{qtr("Underlying", "美股标的")}</th>
                      <th className="px-2.5 py-1.5 text-start">{qtr("Venue Pair", "交易所交易对")}</th>
                      <th className="px-2.5 py-1.5 text-start">{qtr("Canonical Baseline", "单基准映射")}</th>
                      <th className="px-2.5 py-1.5 text-center">{qtr("Research Pool", "研究池")}</th>
                      <th className="px-2.5 py-1.5 text-end">{t("collection.records")}</th>
                      <th className="px-2.5 py-1.5 text-end">{t("collection.observed")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-hairline">
                    {pagedEqCompRows.length > 0 ? (
                      pagedEqCompRows.map(({ instrument, baseline, coverage }) => {
                        const resolved = baseline ?? instrument.baseline;
                        const isBase = Boolean(resolved && resolved.instrument_id === instrument.instrument_id);
                        return (
                          <tr key={instrument.instrument_id} className="hover:bg-raised/40">
                            <td className="px-2.5 py-1.5 font-mono font-semibold text-accent-text" translate="no">
                              {underlyingLabel(instrument.underlying_id, instrument.venue_symbol)}
                            </td>
                            <td className="px-2.5 py-1.5 font-mono text-ink" translate="no">
                              {instrument.venue}:{instrument.venue_symbol}
                            </td>
                            <td className="px-2.5 py-1.5 text-ink-secondary" translate="no">
                              {isBase ? (
                                <span className="rounded bg-success/15 px-1.5 py-0.5 text-[10px] font-medium text-success">
                                  {qtr("Canonical", "锁定基准")} v{resolved!.version}
                                </span>
                              ) : resolved ? (
                                `→ ${resolved.venue}:${resolved.venue_symbol}`
                              ) : (
                                "—"
                              )}
                            </td>
                            <td className="px-2.5 py-1.5 text-center">
                              <span
                                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                  instrument.research_eligible ? "bg-success/15 text-success" : "bg-control text-ink-tertiary"
                                }`}
                              >
                                {instrument.research_eligible ? qtr("Eligible", "已入选") : "—"}
                              </span>
                            </td>
                            <td className="px-2.5 py-1.5 text-end font-mono text-ink">
                              {coverage?.records != null ? numeric.format(coverage.records) : "—"}
                            </td>
                            <td className="px-2.5 py-1.5 text-end font-mono text-ink-secondary">{time(coverage?.latest)}</td>
                          </tr>
                        );
                      })
                    ) : (
                      <tr>
                        <td colSpan={6} className="px-3 py-3 text-center text-xs text-ink-tertiary">
                          {t("quant.usEquity.noInstruments")}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}

            {(pairMode === "crypto" ? klineSymbols.length : filteredEquityRows.length) > completenessPageSize && (
              <QuantPagination
                page={safeCompPage}
                pageSize={completenessPageSize}
                total={pairMode === "crypto" ? klineSymbols.length : filteredEquityRows.length}
                onPageChange={setCompletenessPage}
              />
            )}
          </div>
        </div>

        {/* RIGHT SIDEBAR: 4 Compact Alpha-X Cards */}
        <aside className="flex min-h-0 flex-col gap-2 overflow-auto pe-0.5">
          {/* Card 1: 存储与保留策略 */}
          <section className="qx-card shrink-0 space-y-1.5 p-3">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-ink sm:text-sm">
              <HardDrive size={13} className="text-accent-text" aria-hidden="true" />
              {qtr("Storage & Retention Policy", "存储与保留策略")}
            </h3>
            <dl className="divide-y divide-hairline/70 text-[11px] tabular-nums">
              <div className="flex justify-between py-1">
                <dt className="text-ink-tertiary">{qtr("Retention Window", "数据保留期限")}</dt>
                <dd className="font-mono font-medium text-ink">{data ? t("collection.days", { count: String(data.retention_days) }) : "—"}</dd>
              </div>
              <div className="flex justify-between py-1">
                <dt className="text-ink-tertiary">{qtr("ClickHouse Storage", "ClickHouse 占用")}</dt>
                <dd className="font-mono font-medium text-ink">{fmtBytes(chService?.bytes)}</dd>
              </div>
              <div className="flex justify-between py-1">
                <dt className="text-ink-tertiary">{qtr("Crypto / US Equity Rows", "加密 / 美股记录")}</dt>
                <dd className="font-mono text-ink">{numeric.format(totalCryptoRecords)} / {numeric.format(eqTotalRecords)}</dd>
              </div>
              <div className="flex justify-between py-1">
                <dt className="text-ink-tertiary">{qtr("Primary Baseline", "主行情基准")}</dt>
                <dd className="font-medium text-success">{data ? SOURCES[primaryVenue] : "—"}</dd>
              </div>
            </dl>
          </section>

          {/* Card 2: 采集服务健康状态 */}
          <section className="qx-card shrink-0 space-y-1.5 p-3">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-ink sm:text-sm">
              <Activity size={13} className="text-success" aria-hidden="true" />
              {qtr("Collector Health Status", "采集服务健康状态")}
            </h3>
            <dl className="divide-y divide-hairline/70 text-[11px] tabular-nums">
              <div className="flex items-center justify-between py-1">
                <dt className="text-ink-tertiary">{SOURCES[activeVenue]} K线</dt>
                <dd className={klineStream?.age_seconds != null && klineStream.age_seconds < 300 ? "text-success font-medium" : "text-ink-secondary"}>
                  ● {klineStream?.age_seconds != null ? `${Math.round(klineStream.age_seconds)}s` : "—"}
                </dd>
              </div>
              <div className="flex items-center justify-between py-1">
                <dt className="text-ink-tertiary">{SOURCES[activeVenue]} 资金流</dt>
                <dd className={flowStream?.age_seconds != null && flowStream.age_seconds < 300 ? "text-success font-medium" : "text-ink-secondary"}>
                  ● {flowStream?.age_seconds != null ? `${Math.round(flowStream.age_seconds)}s` : "—"}
                </dd>
              </div>
              <div className="flex items-center justify-between py-1">
                <dt className="text-ink-tertiary">ClickHouse {qtr("Store", "存储")}</dt>
                <dd className={chService && /ok|up|healthy|active/i.test(chService.status) ? "text-success font-medium" : "text-ink-secondary"}>
                  ● {chService?.status ?? (data ? qtr("Online", "在线") : "—")}
                </dd>
              </div>
              <div className="flex items-center justify-between py-1">
                <dt className="text-ink-tertiary">{qtr("US Equity Baselines", "美股单基准映射")}</dt>
                <dd className="font-mono text-accent-text">● {eqBaselinesCount} {qtr("locked", "基准已锁定")}</dd>
              </div>
            </dl>
            {data?.worker_heartbeat?.error && (
              <p className="truncate text-[10px] text-danger" title={data.worker_heartbeat.error}>
                {data.worker_heartbeat.error}
              </p>
            )}
          </section>

          {/* Card 3: 最近运行情况 */}
          <section className="qx-card shrink-0 space-y-1.5 p-3">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-ink sm:text-sm">
              <Clock size={13} className="text-accent-text" aria-hidden="true" />
              {qtr("Recent Run Summary", "最近运行情况")}
            </h3>
            <dl className="divide-y divide-hairline/70 text-[11px] tabular-nums">
              <div className="flex justify-between py-1">
                <dt className="text-ink-tertiary">{qtr("Latest Tick", "最新数据时间")}</dt>
                <dd className="font-mono text-ink">{time(klineStream?.latest ?? data?.as_of)}</dd>
              </div>
              <div className="flex justify-between py-1">
                <dt className="text-ink-tertiary">{qtr("Today Delta Total", "今日增量总量")}</dt>
                <dd className="font-mono font-semibold text-success">{numeric.format(klineToday + flowToday)} {qtr("rows", "条")}</dd>
              </div>
              <div className="flex justify-between py-1">
                <dt className="text-ink-tertiary">{qtr("Worker Heartbeat", "采集心跳")}</dt>
                <dd className="font-mono text-ink-secondary">{time(data?.worker_heartbeat?.observed_at)}</dd>
              </div>
              <div className="flex justify-between py-1">
                <dt className="text-ink-tertiary">{qtr("Cumulative Rows", "累计记录")}</dt>
                <dd className="font-mono text-ink">{numeric.format(totalCryptoRecords + eqTotalRecords)}</dd>
              </div>
            </dl>
          </section>

          {/* Card 4: 任务队列 */}
          <section className="qx-card flex min-h-0 flex-1 flex-col gap-2 p-3">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-ink sm:text-sm">
              <ListChecks size={13} className="text-accent-text" aria-hidden="true" />
              {qtr("Task Queue", "任务队列")}
            </h3>
            <div className="grid grid-cols-2 gap-2 tabular-nums">
              <div className="rounded-lg border border-hairline bg-inset/70 p-2">
                <span className="block text-[10px] text-ink-tertiary">{qtr("Running", "运行中")}</span>
                <strong className="font-mono text-lg font-bold text-ink">{runningTasksCount}</strong>
              </div>
              <div className="rounded-lg border border-hairline bg-inset/70 p-2">
                <span className="block text-[10px] text-ink-tertiary">{qtr("Queued", "等待中")}</span>
                <strong className="font-mono text-lg font-bold text-ink">{queuedTasksCount}</strong>
              </div>
            </div>
            <div className="min-h-0 flex-1 space-y-1.5 overflow-auto text-[11px]">
              {allCryptoTasks.slice(0, 2).map((task) => (
                <div key={`c-${task.id}`} className="rounded-md border border-hairline bg-control/70 p-2">
                  <div className="flex items-center justify-between gap-1">
                    <span className="truncate font-mono font-medium text-ink" translate="no">{task.symbols.join(", ") || `#${task.id}`}</span>
                    <span className="rounded bg-raised px-1.5 py-0.5 text-[9px] text-accent-text">{task.status}</span>
                  </div>
                  <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-raised">
                    <div className="h-full rounded-full bg-success" style={{ width: `${Math.min(100, Math.max(0, task.progress))}%` }} />
                  </div>
                </div>
              ))}
              {allEqTasks.slice(0, 2).map((task) => (
                <div key={`e-${task.id}`} className="rounded-md border border-hairline bg-control/70 p-2">
                  <div className="flex items-center justify-between gap-1">
                    <span className="truncate font-mono font-medium text-ink" translate="no">{task.instrument_id}</span>
                    <span className="rounded bg-raised px-1.5 py-0.5 text-[9px] text-accent-text">{task.status}</span>
                  </div>
                  <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-raised">
                    <div className="h-full rounded-full bg-success" style={{ width: `${Math.min(100, Math.max(0, task.progress))}%` }} />
                  </div>
                </div>
              ))}
              {allCryptoTasks.length === 0 && allEqTasks.length === 0 && (
                <p className="text-[11px] text-ink-tertiary">{qtr("No queued or running backfill tasks.", "暂无排队或运行中的补数任务。")}</p>
              )}
            </div>
          </section>
        </aside>
      </div>

      {/* Confirm Cleanup Dialog */}
      <ConfirmDialog
        open={confirmCleanup}
        pending={busy}
        title={t("collection.cleanHistory")}
        body={t("collection.cleanConfirm", { source: SOURCES[activeVenue], days: retentionDays })}
        confirmLabel={t("collection.cleanHistory")}
        onCancel={() => {
          if (!busy) setConfirmCleanup(false);
        }}
        onConfirm={() => void runCryptoOperation("retention-cleanup")}
      />

      {/* Rules Modal */}
      {showRules && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          onClick={() => setShowRules(false)}
        >
          <div className="qx-card w-full max-w-lg space-y-3 p-4" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between border-b border-hairline pb-2">
              <h3 className="text-sm font-semibold text-ink">{qtr("Canonical Collection Rules", "数据采集规则说明")}</h3>
              <button
                type="button"
                aria-label={qtr("Close", "关闭")}
                onClick={() => setShowRules(false)}
                className="grid size-7 place-items-center rounded-md border border-hairline bg-control text-ink-secondary hover:text-ink"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <ul className="list-disc space-y-1.5 ps-4 text-xs text-ink-secondary">
              <li>{qtr("Single canonical mainnet source prevents split history across venues.", "单一主网基准采集，确保历史与实盘指标完全一致。")}</li>
              <li>{qtr("Crypto pairs support up to 10 active symbols with automatic 1m K-line & order-flow streaming.", "加密交易对支持同时勾选最多 10 个标的进行 1m K 线与资金流实时采集。")}</li>
              <li>{qtr("Switch to US Equity Pairs inside Symbol Coverage to inspect locked single-baseline equity pairs & enqueue historical backfill.", "在「币种覆盖情况」内切换到「美股交易对」，即可查看单基准映射并触发美股历史回填。")}</li>
            </ul>
          </div>
        </div>
      )}

      {/* Timeline / Archive Drawer Modal */}
      {showTimeline && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          onClick={() => setShowTimeline(false)}
        >
          <div className="qx-card flex max-h-[82vh] w-full max-w-4xl flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
            <div className="shrink-0 flex items-center justify-between border-b border-hairline px-4 py-2.5">
              <h3 className="text-sm font-semibold text-ink">{t("collection.timeline")} · {SOURCES[activeVenue]}</h3>
              <button
                type="button"
                aria-label={qtr("Close", "关闭")}
                onClick={() => setShowTimeline(false)}
                className="grid size-7 place-items-center rounded-md border border-hairline bg-control text-ink-secondary hover:text-ink"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto p-4">
              <CollectionTimeline key={activeVenue} source={activeVenue} revision={revision} />
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
