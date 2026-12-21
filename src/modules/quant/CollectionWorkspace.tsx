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
  Pause,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import type { QuantCollectionStatus, CollectionRuntime } from "../../../shared/quant-collection";
import type { QuantEquityBaseline, QuantInstrument, QuantSource } from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { CollectionTimeline } from "./CollectionTimeline";
import { QuantPagination, qtr } from "./quant-ui";

const LISTS = ["streams", "selected_symbols", "available_symbols", "backfill_tasks"] as const;
const EQUITY_COLLECTION_LISTS = ["instruments", "backfill_tasks"] as const;
const NO_LISTS = [] as const;
const RETENTION_CHOICES = [7, 30, 90, 180, 365, 730] as const;
const SOURCES: Record<QuantSource, string> = { binance: "Binance", hyperliquid: "Hyperliquid" };
const DAY = 86_400;
const MAX_CRYPTO_SELECTED = 10;
const MAX_EQUITY_SELECTED = 25;

const BTN =
  "inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-hairline bg-control px-2.5 text-xs font-medium text-ink transition hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";

type StreamSymbolSummary = {
  symbol: string;
  instrument_id?: string;
  latest: number | null;
  records: number;
  days: Array<{ day: number; records: number }>;
};

type StreamSummary = {
  id: string;
  latest: number | null;
  age_seconds: number | null;
  records: number;
  symbols: StreamSymbolSummary[];
};

type EquityCollectionStatus = {
  market_type: "US_EQUITY";
  collection_runtime?: CollectionRuntime;
  as_of: number;
  start?: number;
  cutoff?: number;
  days: number;
  retention_days?: number;
  selected_instruments?: string[];
  streams?: StreamSummary[];
  worker: Record<string, unknown> | null;
  catalog: Record<string, unknown> | null;
  instruments: Array<{
    instrument: QuantInstrument;
    baseline?: QuantEquityBaseline | null;
    coverage: { instrument_id: string; records: number; latest: number | null; flow_records?: number } | null;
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
  | { state: "QUEUED" | "EXISTING"; id?: number; status?: string; count?: number }
  | { state: "COMPLETED"; cleaned_tables: string[] }
  | { state: "UNAVAILABLE" | "FAILED"; reason: string; cleaned_tables?: string[] };

type CollectionChange =
  | { state: "SAVED"; count?: number }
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
  // Unified Alpha-X Data Collection: Crypto & US Equity share identical controls, selected-only collection & daily completeness
  const [source, setSource] = useState<QuantSource>();
  const [pairMode, setPairMode] = useState<"crypto" | "equity">("crypto");
  const [rangeDays, setRangeDays] = useState("7");
  const [symbolSearch, setSymbolSearch] = useState("");
  const [symbolPage, setSymbolPage] = useState(0);
  const [completenessPage, setCompletenessPage] = useState(0);
  const [showRules, setShowRules] = useState(false);
  const [showTimeline, setShowTimeline] = useState(() =>
    new URLSearchParams(location.hash.split("?")[1]).has("snapshot"),
  );
  const [revision, refresh] = useState(0);

  // Unified watchlist & retention drafts (separate per pairMode so switching tabs never loses edits)
  const [draftCryptoSymbols, setDraftCryptoSymbols] = useState<string[] | null>(null);
  const [draftCryptoRetention, setDraftCryptoRetention] = useState<number | null>(null);
  const [draftEquityIds, setDraftEquityIds] = useState<string[] | null>(null);
  const [draftEquityRetention, setDraftEquityRetention] = useState<number | null>(null);

  const [backfillDays, setBackfillDays] = useState(7);
  const [confirmCleanup, setConfirmCleanup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionNotice, setActionNotice] = useState("");

  const query = new URLSearchParams({ days: rangeDays, ...(source ? { source } : {}) });
  const response = useQuantQuery<QuantCollectionStatus>("/api/quant/collection/status?" + query, revision, LISTS, 15_000);
  const eqResponse = useQuantQuery<EquityCollectionStatus>(
    `/api/quant/collection/equity-status?market_type=US_EQUITY&days=${rangeDays}`,
    revision,
    EQUITY_COLLECTION_LISTS,
    15_000,
  );
  const servicesQuery = useQuantQuery<ServicesLite>("/api/quant/settings/services", revision, NO_LISTS, 60_000);

  const data = response?.data;
  const eqData = eqResponse?.data;
  const isEquity = pairMode === "equity";
  const activeVenue: QuantSource = source ?? data?.source ?? "binance";
  const primaryVenue: QuantSource = data?.primary_source ?? "binance";

  const locale = intlLocale();
  const numeric = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const percent = useMemo(() => new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }), [locale]);
  const timestamps = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }), [locale]);
  const utcDays = useMemo(() => new Intl.DateTimeFormat(locale, { month: "2-digit", day: "2-digit", timeZone: "UTC" }), [locale]);
  const time = (at: number | null | undefined) => (at == null ? "—" : timestamps.format(at * 1_000));

  const chService = servicesQuery?.data?.services?.find((s) => /clickhouse/i.test(s.id));

  // Deduplicate US Equity catalog to canonical baselines so each US stock appears once as a clean toggleable pair pill
  const eqBaselineItems = useMemo(() => {
    const seen = new Map<string, { id: string; ticker: string; venue: string; venueSymbol: string; records: number; eligible: boolean }>();
    for (const row of eqData?.instruments ?? []) {
      const resolved = row.baseline ?? row.instrument.baseline;
      const canonicalId = resolved?.instrument_id ?? row.instrument.instrument_id;
      const isCanonical = canonicalId === row.instrument.instrument_id;
      const ticker = underlyingLabel(row.instrument.underlying_id, row.instrument.venue_symbol);
      const existing = seen.get(canonicalId);
      if (!existing || isCanonical) {
        seen.set(canonicalId, {
          id: canonicalId,
          ticker,
          venue: resolved?.venue ?? row.instrument.venue,
          venueSymbol: resolved?.venue_symbol ?? row.instrument.venue_symbol,
          records: row.coverage?.records ?? existing?.records ?? 0,
          eligible: Boolean(row.instrument.research_eligible || existing?.eligible),
        });
      }
    }
    return [...seen.values()].sort((a, b) => a.ticker.localeCompare(b.ticker));
  }, [eqData?.instruments]);

  const cryptoSelection = draftCryptoSymbols ?? data?.selected_symbols ?? [];
  const cryptoRetention = draftCryptoRetention ?? data?.retention_days ?? 30;
  const equitySelection = draftEquityIds ?? eqData?.selected_instruments ?? [];
  const equityRetention = draftEquityRetention ?? eqData?.retention_days ?? 30;

  const activeRetention = isEquity ? equityRetention : cryptoRetention;
  const activeSelectedCount = isEquity ? equitySelection.length : cryptoSelection.length;
  const activeMaxSelected = isEquity ? MAX_EQUITY_SELECTED : MAX_CRYPTO_SELECTED;
  const isDirtyConfig = isEquity
    ? draftEquityIds !== null || draftEquityRetention !== null
    : draftCryptoSymbols !== null || draftCryptoRetention !== null;

  // Unified streams for current pairMode (Crypto vs US Equity both expose exact same 1m klines & 1m flow shape!)
  const cryptoKlineStream: StreamSummary | undefined = data?.streams.find((s) => s.id === "klines");
  const cryptoFlowStream: StreamSummary | undefined = data?.streams.find((s) => s.id === "flow");
  const equityKlineStream: StreamSummary | undefined = eqData?.streams?.find((s) => s.id === "klines");
  const equityFlowStream: StreamSummary | undefined = eqData?.streams?.find((s) => s.id === "flow");

  const activeKlineStream = isEquity ? equityKlineStream : cryptoKlineStream;
  const activeFlowStream = isEquity ? equityFlowStream : cryptoFlowStream;

  const activeCutoff = isEquity ? (eqData?.cutoff ?? data?.cutoff ?? Math.floor(Date.now() / 60000) * 60) : (data?.cutoff ?? Math.floor(Date.now() / 60000) * 60);
  const activeStart = isEquity
    ? (eqData?.start ?? Math.floor((activeCutoff - 1) / DAY) * DAY - (Number(rangeDays) - 1) * DAY)
    : (data?.start ?? Math.floor((activeCutoff - 1) / DAY) * DAY - (Number(rangeDays) - 1) * DAY);

  const visibleDaysCount = Math.min(7, Number(rangeDays));
  const coverageDays = Array.from(
    { length: visibleDaysCount },
    (_, idx) => activeStart + (Math.max(0, Number(rangeDays) - visibleDaysCount) + idx) * DAY,
  );

  // Filtered symbol pools inside 币种覆盖情况
  const needle = symbolSearch.trim().toUpperCase();
  const availableCrypto = data?.available_symbols ?? [];
  const filteredCryptoSymbols = useMemo(() => {
    const pool = availableCrypto.length > 0 ? availableCrypto : cryptoSelection;
    if (!needle) return pool;
    return pool.filter((sym) => sym.toUpperCase().includes(needle));
  }, [availableCrypto, cryptoSelection, needle]);

  const filteredEquityItems = useMemo(() => {
    if (!needle) return eqBaselineItems;
    return eqBaselineItems.filter(
      (item) => item.ticker.toUpperCase().includes(needle) || item.venueSymbol.toUpperCase().includes(needle),
    );
  }, [eqBaselineItems, needle]);

  const chipPageSize = 48;
  const activePoolSize = isEquity ? filteredEquityItems.length : filteredCryptoSymbols.length;
  const totalSymPages = Math.max(1, Math.ceil(activePoolSize / chipPageSize));
  const safeSymPage = Math.min(symbolPage, totalSymPages - 1);
  const pagedCryptoChips = filteredCryptoSymbols.slice(safeSymPage * chipPageSize, (safeSymPage + 1) * chipPageSize);
  const pagedEquityChips = filteredEquityItems.slice(safeSymPage * chipPageSize, (safeSymPage + 1) * chipPageSize);

  // Unified 1m K-line & 1m Flow completeness rows (identical for Crypto & US Equity!)
  const klineSymbols = activeKlineStream?.symbols ?? [];
  const flowSymbols = activeFlowStream?.symbols ?? [];
  const completenessPageSize = 3;
  const safeCompPage = Math.min(completenessPage, Math.max(0, Math.ceil(klineSymbols.length / completenessPageSize) - 1));
  const pagedKlineRows = klineSymbols.slice(safeCompPage * completenessPageSize, (safeCompPage + 1) * completenessPageSize);

  const latestDayDelta = (stream?: StreamSummary) => {
    if (!stream) return 0;
    return stream.symbols.reduce((sum, sym) => sum + (sym.days.at(-1)?.records ?? 0), 0);
  };
  const klineToday = latestDayDelta(activeKlineStream);
  const flowToday = latestDayDelta(activeFlowStream);
  const totalCryptoRecords = data?.streams.filter(s => s.id === "klines" || s.id === "flow").reduce((sum, s) => sum + s.records, 0) ?? 0;
  const totalEquityRecords = eqData?.streams
    ? eqData.streams.reduce((sum, s) => sum + s.records, 0)
    : (eqData?.instruments.reduce((sum, row) => sum + (row.coverage?.records ?? 0), 0) ?? 0);
  const activeStoredRecords = isEquity ? totalEquityRecords : totalCryptoRecords;

  // Task queue counts across both crypto & equity
  const allCryptoTasks = data?.backfill_tasks ?? [];
  const allEqTasks = eqData?.backfill_tasks ?? [];
  const runningTasksCount =
    allCryptoTasks.filter((tItem) => tItem.status === "running").length +
    allEqTasks.filter((tItem) => tItem.status === "running").length;
  const queuedTasksCount =
    allCryptoTasks.filter((tItem) => tItem.status === "queued" || tItem.status === "pending").length +
    allEqTasks.filter((tItem) => tItem.status === "queued" || tItem.status === "pending").length;

  const runtime = isEquity ? eqData?.collection_runtime : data?.collection_runtime;
  const runtimeLabel = runtime?.state === "RUNNING" ? qtr("Running", "运行中")
    : runtime?.state === "PAUSED" ? qtr("Paused", "已暂停")
    : runtime?.state === "PAUSING" ? qtr("Pausing", "正在暂停")
    : runtime?.state === "STARTING" ? qtr("Starting", "正在启动") : qtr("Unavailable", "状态待确认");
  const isHealthy = runtime?.state === "RUNNING" && Boolean(
    isEquity ? eqData?.worker : data?.worker_heartbeat && !data.worker_heartbeat.error,
  );
  const canCollect = !isDirtyConfig && (isEquity
    ? Boolean(eqData?.selected_instruments?.length)
    : Boolean(data && activeVenue === data.primary_source && data.selected_symbols.length > 0));

  function toggleCryptoSymbol(sym: string) {
    setActionError("");
    setActionNotice("");
    const current = draftCryptoSymbols ?? data?.selected_symbols ?? [];
    if (current.includes(sym)) {
      if (current.length <= 1) return;
      setDraftCryptoSymbols(current.filter((item) => item !== sym));
    } else {
      if (current.length >= MAX_CRYPTO_SELECTED) {
        setActionError(qtr(`At most ${MAX_CRYPTO_SELECTED} crypto pairs can be selected.`, `加密交易对最多同时勾选 ${MAX_CRYPTO_SELECTED} 个。`));
        return;
      }
      setDraftCryptoSymbols([...current, sym]);
    }
  }

  function toggleEquityInstrument(instId: string) {
    setActionError("");
    setActionNotice("");
    const current = draftEquityIds ?? eqData?.selected_instruments ?? [];
    if (current.includes(instId)) {
      setDraftEquityIds(current.filter((item) => item !== instId));
    } else {
      if (current.length >= MAX_EQUITY_SELECTED) {
        setActionError(qtr(`At most ${MAX_EQUITY_SELECTED} US equity pairs can be selected.`, `美股交易对最多同时勾选 ${MAX_EQUITY_SELECTED} 个。`));
        return;
      }
      setDraftEquityIds([...current, instId]);
    }
  }

  async function saveActiveConfig(makePrimary = false, targetVenue: QuantSource = activeVenue) {
    setBusy(true);
    setActionError("");
    setActionNotice("");
    try {
      if (isEquity && !makePrimary) {
        const reply = await api<CollectionChange>("/api/quant/collection/equity-config", {
          method: "POST",
          body: JSON.stringify({
            market_type: "US_EQUITY",
            instrument_ids: equitySelection,
            retention_days: equityRetention,
          }),
          timeoutMs: 40_000,
        });
        if (reply.state === "SAVED") {
          setDraftEquityIds(null);
          setDraftEquityRetention(null);
          setActionNotice(t("collection.saved"));
          refresh((v) => v + 1);
        } else {
          setActionError(t("collection.settingsUnavailable", { reason: reply.detail ?? reply.reason }));
        }
      } else {
        const reply = await api<CollectionChange>("/api/quant/collection/config", {
          method: "POST",
          body: JSON.stringify({
            source: targetVenue,
            symbols: cryptoSelection,
            retention_days: cryptoRetention,
            make_primary: makePrimary,
          }),
          timeoutMs: 40_000,
        });
        if (reply.state === "SAVED") {
          setDraftCryptoSymbols(null);
          setDraftCryptoRetention(null);
          setActionNotice(
            makePrimary
              ? qtr(`Primary source switched to ${SOURCES[targetVenue]}`, `主网数据源已切换为 ${SOURCES[targetVenue]}`)
              : t("collection.saved"),
          );
          refresh((v) => v + 1);
        } else {
          setActionError(t("collection.settingsUnavailable", { reason: reply.detail ?? reply.reason }));
        }
      }
    } catch (failure) {
      setActionError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  async function changeCollectionState(enabled: boolean) {
    setBusy(true); setActionError(""); setActionNotice("");
    try {
      const reply = await api<CollectionChange>("/api/quant/collection/control", {
        method: "POST", body: JSON.stringify({ market_type: isEquity ? "US_EQUITY" : "CRYPTO", enabled }),
      });
      if (reply.state === "SAVED") {
        setActionNotice(enabled ? qtr("Resume requested", "已提交恢复采集，等待 Worker 确认") : qtr("Pause requested", "已提交暂停自动采集，等待当前采集结束"));
        refresh(v => v + 1);
      } else setActionError(reply.reason);
    } catch (failure) {
      setActionError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally { setBusy(false); }
  }

  async function refreshActiveSymbolList() {
    setBusy(true);
    setActionError("");
    setActionNotice("");
    try {
      const reply = isEquity
        ? await api<CollectionChange>("/api/quant/collection/equity-symbols-refresh", {
            method: "POST",
            body: JSON.stringify({ market_type: "US_EQUITY" }),
            timeoutMs: 40_000,
          })
        : await api<CollectionChange>("/api/quant/collection/symbols-refresh", {
            method: "POST",
            body: JSON.stringify({ source: activeVenue }),
            timeoutMs: 40_000,
          });
      if (reply.state === "SAVED") {
        setActionNotice(qtr("Symbol list refreshed.", "交易对列表已刷新。"));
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

  async function runActiveOperation(operation: "backfill" | "recent" | "retention-cleanup") {
    setBusy(true);
    setActionError("");
    setActionNotice("");
    try {
      let reply: BackfillReply;
      if (isEquity) {
        if (operation === "backfill") {
          reply = await api<BackfillReply>("/api/quant/collection/equity-backfill", {
            method: "POST",
            body: JSON.stringify({ market_type: "US_EQUITY", days: backfillDays }),
          });
        } else if (operation === "recent") {
          reply = await api<BackfillReply>("/api/quant/collection/equity-recent", {
            method: "POST",
            body: JSON.stringify({ market_type: "US_EQUITY" }),
          });
        } else {
          reply = await api<BackfillReply>("/api/quant/collection/equity-retention-cleanup", {
            method: "POST",
            body: JSON.stringify({ market_type: "US_EQUITY", retention_days: equityRetention }),
          });
        }
      } else {
        const payload =
          operation === "backfill"
            ? { source: activeVenue, days: backfillDays }
            : operation === "retention-cleanup"
              ? { source: activeVenue, retention_days: cryptoRetention }
              : { source: activeVenue };
        reply = await api<BackfillReply>("/api/quant/collection/" + operation, {
          method: "POST",
          body: JSON.stringify(payload),
        });
      }

      if (reply.state === "UNAVAILABLE" || reply.state === "FAILED") {
        setActionError(reply.state === "FAILED"
          ? qtr("Cleanup failed; check the remaining data before retrying.", "历史清理失败，可能已有部分数据被清理，请刷新后核查。")
          : t("collection.taskUnavailable", { reason: reply.reason }));
      } else if (reply.state === "COMPLETED") {
        setActionNotice(qtr("Historical cleanup completed", "超期 K 线和资金流清理完成"));
        refresh(v => v + 1);
      } else if (reply.state === "QUEUED" || reply.state === "EXISTING") {
        setActionNotice(
          reply.count && reply.count > 1
            ? qtr(`Queued ${reply.count} selected pairs.`, `已为 ${reply.count} 个选中交易对提交采集任务。`)
            : t(reply.state === "QUEUED" ? "collection.taskQueued" : "collection.taskExisting", { id: reply.id ?? 0 }),
        );
        refresh((v) => v + 1);
      }
    } catch (failure) {
      setActionError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
      setConfirmCleanup(false);
    }
  }

  const observedBars = (stream?: StreamSummary) => {
    const counts = coverageDays.map(day => stream?.symbols.reduce((sum, symbol) =>
      sum + (symbol.days.find(row => row.day === day)?.records ?? 0), 0) ?? 0);
    const max = Math.max(1, ...counts);
    return counts.map(count => count * 100 / max);
  };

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
                "Unified exchange K-line & order-flow collection, selected-only pairs for Crypto & US Equity, and daily coverage verification.",
                "交易所市场数据统一采集与存储统计，加密与美股共用一致的选中采集、历史回填与 1m K线/资金流完整率监控。",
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
            {runtimeLabel}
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
            <span className="block truncate text-[10px] text-ink-tertiary">{qtr("Storage / Period Records", "存储 / 周期记录")}</span>
            <strong className="block truncate font-mono text-base font-bold text-ink tabular-nums">
              {chService?.bytes != null ? fmtBytes(chService.bytes) : data ? numeric.format(totalCryptoRecords + totalEquityRecords) : "—"}
            </strong>
            <span className="block truncate text-[10px] text-ink-tertiary">
              {chService?.bytes != null
                ? `ClickHouse · ${numeric.format(totalCryptoRecords + totalEquityRecords)} ${qtr("rows", "条")}`
                : qtr("ClickHouse history", "ClickHouse 历史数据")}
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
              {t("collection.days", { count: String(activeRetention) })}
            </strong>
            <span className="block truncate text-[10px] text-ink-tertiary">{qtr("Manual cleanup uses saved policy", "按已保存期限手动清理")}</span>
          </div>
        </div>

        <div className="qx-card flex items-center gap-2.5 px-3 py-2">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-accent-border/40 bg-raised text-accent-text">
            <Database size={15} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <span className="block truncate text-[10px] text-ink-tertiary">{qtr("Selected Pairs", "已选采集交易对")}</span>
            <strong className="block truncate font-mono text-base font-bold text-ink tabular-nums">
              {cryptoSelection.length} / {equitySelection.length}
            </strong>
            <span className="block truncate text-[10px] text-ink-tertiary">
              {qtr("Crypto / US Equity (selected only)", "加密 / 美股（仅选中采集）")}
            </span>
          </div>
        </div>

        <div className="qx-card flex items-center gap-2.5 px-3 py-2">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-success/40 bg-success/10 text-success">
            <Activity size={15} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <span className="block truncate text-[10px] text-ink-tertiary">{qtr("Automatic Collection", "自动采集状态")}</span>
            <strong className={`block truncate text-base font-bold ${isHealthy ? "text-success" : "text-ink"}`}>
              {runtimeLabel}
            </strong>
            <span className="block truncate text-[10px] text-ink-tertiary">
              {!isEquity && runtime?.state === "RUNNING" && data?.stream_worker
                ? `${data.stream_worker.subscribed_symbols.length} ${qtr("live streams", "实时流运行中")}`
                : qtr("Automatic collection only", "仅控制自动采集")}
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
              "Switching the crypto feed keeps the same assets and history. Equities use separate instruments.",
              "加密资产共用一条时间线。切换主源保留已选资产和历史，美股按产品独立采集。",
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
                  setDraftCryptoSymbols(null);
                  setDraftCryptoRetention(null);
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
                      void saveActiveConfig(true, venueKey);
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
        {/* LEFT MAIN PANEL — 100% Identical Controls & Completeness Layout for Both Crypto and US Equity */}
        <div className="qx-card flex min-h-0 min-w-0 flex-col gap-2 overflow-hidden p-3">
          {/* Panel Header + Identical Action Buttons */}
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
                  {qtr("Manage mainnet 1m K-line & order-flow streams (selected pairs only).", "管理主网 1m K 线与资金流数据（仅勾选保存的交易对会执行采集）。")}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={busy || !canCollect}
                onClick={() => void runActiveOperation("recent")}
                className={BTN}
              >
                <Play size={12} aria-hidden="true" />
                {qtr("Collect Now", "立即采集")}
              </button>
              <button type="button" className={BTN} disabled={busy || !runtime} onClick={() => void changeCollectionState(!runtime?.enabled)}>
                {runtime?.enabled ? <Pause size={12}/> : <Play size={12}/>}
                {runtime?.enabled ? qtr("Pause automatic collection", "暂停采集") : qtr("Resume automatic collection", "恢复采集")}
              </button>
              <div className="tx-backfill inline-flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={busy || !canCollect}
                  onClick={() => void runActiveOperation("backfill")}
                  className={BTN}
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  {qtr("Backfill History", "回填历史数据")}
                </button>
                <select
                  name="backfillDays" aria-label={t("collection.backfillDays")}
                  value={backfillDays}
                  disabled={busy}
                  onChange={(e) => setBackfillDays(Number(e.target.value))}
                  className="min-h-8 rounded-lg border border-hairline bg-control px-2 text-xs text-ink"
                >
                  {(activeVenue === "hyperliquid" && !isEquity ? [1, 3] : [1, 3, 7, 30]).map((d) => (
                    <option key={d} value={d}>{t("collection.days", { count: String(d) })}</option>
                  ))}
                </select>
              </div>
              <button type="button" onClick={() => refresh((v) => v + 1)} className={BTN}>
                <RefreshCw size={12} aria-hidden="true" />
                {qtr("Refresh", "刷新状态")}
              </button>
              <button type="button" onClick={() => setShowTimeline(true)} className={BTN}>
                <Archive size={12} aria-hidden="true" />
                {qtr("Timeline", "归档与时间线")}
              </button>
              <button
                type="button"
                disabled={busy || isDirtyConfig || !(isEquity ? eqData : data && activeVenue === primaryVenue)}
                onClick={() => setConfirmCleanup(true)}
                className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-danger/50 bg-danger/10 px-2.5 text-xs font-medium text-danger transition hover:bg-danger/20 disabled:opacity-50"
              >
                <Trash2 size={12} aria-hidden="true" />
                {qtr("Clean History", "清理历史")}
              </button>
            </div>
          </div>

          {/* 4 Mini Stats Strip (Identical for Crypto & US Equity) */}
          <div className="shrink-0 grid grid-cols-2 gap-2 rounded-lg border border-hairline bg-inset/70 px-3 py-1.5 sm:grid-cols-4">
            <div>
              <span className="block text-[10px] text-ink-tertiary">{qtr("Records in selected period", "所选周期记录")}</span>
              <strong className="font-mono text-sm font-bold text-ink tabular-nums">
                {numeric.format(activeStoredRecords)}
              </strong>
            </div>
            <div>
              <span className="block text-[10px] text-ink-tertiary">{qtr("Selected Pairs", "已选交易对")}</span>
              <strong className="font-mono text-sm font-bold text-ink tabular-nums">
                {activeSelectedCount} ({isEquity ? qtr("US Equity", "美股") : qtr("Crypto", "加密")})
              </strong>
            </div>
            <div>
              <span className="block text-[10px] text-ink-tertiary">{qtr("Data Retention", "数据保留期限")}</span>
              <select
                aria-label={t("collection.retention")}
                value={activeRetention}
                disabled={busy}
                onChange={(e) =>
                  isEquity ? setDraftEquityRetention(Number(e.target.value)) : setDraftCryptoRetention(Number(e.target.value))
                }
                className="mt-0.5 min-h-6 rounded border border-hairline bg-control px-2 text-xs text-ink"
              >
                {RETENTION_CHOICES.map((d) => (
                  <option key={d} value={d}>{t("collection.days", { count: String(d) })}</option>
                ))}
              </select>
            </div>
            <div>
              <span className="block text-[10px] text-ink-tertiary">{qtr("Active Coverage", "当前覆盖通道")}</span>
              <strong className="font-mono text-sm font-bold text-accent-text tabular-nums">
                {activeSelectedCount} / {activeMaxSelected} {qtr("pairs", "对")}
              </strong>
            </div>
          </div>

          {/* 1m K线数据 & 1m 资金流数据 Dual Cards (Identical for Crypto & US Equity) */}
          <div className="shrink-0 grid gap-2 md:grid-cols-2">
            {[
              {
                title: qtr("1m K-Line Data", "1m K线数据"),
                stream: activeKlineStream,
                today: klineToday,
                bars: observedBars(activeKlineStream),
                barColor: "var(--qx-cyan)",
              },
              {
                title: qtr("1m Order Flow Data", "1m 资金流数据"),
                stream: activeFlowStream,
                today: flowToday,
                bars: observedBars(activeFlowStream),
                barColor: "var(--qx-mint)",
              },
            ].map((card) => {
              const fresh = runtime?.state === "RUNNING" && card.stream?.age_seconds != null && card.stream.age_seconds < 300;
              return (
                <div key={card.title} className="rounded-lg border border-hairline bg-inset/60 px-3 py-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <strong className="text-xs font-semibold text-ink">{card.title}</strong>
                      <span className={`block text-[10px] ${fresh ? "text-success" : "text-ink-tertiary"}`}>
                        {runtime?.state !== "RUNNING" ? runtimeLabel : fresh
                          ? qtr("Collection running normally", "采集正常运行")
                          : (isEquity ? eqData : data)
                            ? qtr("Waiting for fresh records", "等待最新数据")
                            : qtr("Loading…", "加载中…")}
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
                      <dt className="text-ink-tertiary">{qtr("Records in selected period", "所选周期记录")}</dt>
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

          {/* 币种覆盖情况 — ONLY Pair Chips Differ; Selection, Search, Refresh List & Save Config Are 100% Identical */}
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
                    aria-pressed={!isEquity}
                    onClick={() => {
                      setPairMode("crypto");
                      setSymbolPage(0);
                      setCompletenessPage(0);
                    }}
                    className={`rounded-md px-2.5 py-1 font-medium transition ${
                      !isEquity ? "qx-pill-active" : "text-ink-secondary hover:text-ink"
                    }`}
                  >
                    {qtr("Crypto Pairs", "加密交易对")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={isEquity}
                    onClick={() => {
                      setPairMode("equity");
                      setSymbolPage(0);
                      setCompletenessPage(0);
                    }}
                    className={`rounded-md px-2.5 py-1 font-medium transition ${
                      isEquity ? "qx-pill-active" : "text-ink-secondary hover:text-ink"
                    }`}
                  >
                    {qtr("US Equity Pairs", "美股交易对")}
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

                <span className="text-[11px] text-ink-secondary tabular-nums">
                  {qtr("Selected", "已选")}: {activeSelectedCount} / {activeMaxSelected}
                </span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void refreshActiveSymbolList()}
                  className="min-h-7 rounded-md border border-hairline bg-control px-2.5 text-[11px] text-ink hover:bg-raised disabled:opacity-50"
                >
                  {qtr("Refresh List", "刷新列表")}
                </button>
                <button
                  type="button"
                  disabled={busy || !(isEquity ? eqData : data && activeVenue === primaryVenue)}
                  title={!isEquity && activeVenue!==primaryVenue?"在当前主源保存共用采集名单":undefined}
                  onClick={() => void saveActiveConfig(false)}
                  className={`inline-flex min-h-7 items-center gap-1 rounded-md border px-2.5 text-[11px] font-medium disabled:opacity-50 ${
                    isDirtyConfig ? "qx-pill-active" : "border-accent-border/45 bg-raised text-accent-text hover:bg-raised-hover"
                  }`}
                >
                  <Save size={11} aria-hidden="true" />
                  {qtr("Save Config", "保存配置")}
                </button>
              </div>
            </div>

            {/* Symbol Pills Grid — Both Modes Multi-Select & Save Identically */}
            <div className="min-h-0 flex-1 overflow-auto">
              {!isEquity ? (
                pagedCryptoChips.length > 0 ? (
                  <div className="grid grid-cols-6 gap-1 sm:grid-cols-10 lg:grid-cols-12 xl:grid-cols-16">
                    {pagedCryptoChips.map((sym) => {
                      const active = cryptoSelection.includes(sym);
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
                <div className="grid grid-cols-6 gap-1 sm:grid-cols-10 lg:grid-cols-12 xl:grid-cols-16">
                  {pagedEquityChips.map((item) => {
                    const active = equitySelection.includes(item.id);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        aria-pressed={active}
                        disabled={busy}
                        onClick={() => toggleEquityInstrument(item.id)}
                        title={`${item.ticker} (${item.venue}:${item.venueSymbol})`}
                        translate="no"
                        className={`truncate rounded-md border px-1.5 py-1 text-center font-mono text-[11px] transition focus-visible:outline-2 focus-visible:outline-focus ${
                          active
                            ? "qx-pill-active font-semibold"
                            : "border-hairline bg-card/80 text-ink-secondary hover:border-accent-border/60 hover:bg-raised hover:text-ink"
                        }`}
                      >
                        {item.ticker}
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
                {qtr("Stored K-lines:", "已存储 K 线：")}
                <span className="ms-1 font-mono text-ink-secondary">
                  {klineSymbols.slice(0, 4).map((s) => `${s.symbol} ${numeric.format(s.records)} ${qtr("rows", "条")}`).join(" · ") ||
                    (activeSelectedCount === 0
                      ? qtr("Select pairs above and click Save Config to start collection.", "请在上方勾选交易对并点击「保存配置」开始采集。")
                      : "—")}
                </span>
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

          {/* Bottom Unified 数据完整率 Section — Identical 1m K线 & 1m 资金流 Daily Coverage Comparison for Both Crypto & US Equity */}
          <div className="shrink-0 flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs">
                <strong className="font-semibold text-ink">{qtr("Data Completeness", "数据完整率")}</strong>
                <span className="text-[11px] text-ink-tertiary">
                  {qtr("1m K-line & order-flow daily coverage comparison", "1m K线与资金流每日覆盖率对比")}
                </span>
              </div>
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

            <div className="grid gap-2 md:grid-cols-2">
              {[
                { label: qtr("1m K-Line Completeness", "1m K线数据完整率"), rows: pagedKlineRows },
                {
                  label: qtr("1m Order-Flow Completeness", "1m 资金流数据完整率"),
                  rows: pagedKlineRows.map(
                    (kRow) =>
                      flowSymbols.find((f) => (kRow.instrument_id ? f.instrument_id === kRow.instrument_id : f.symbol === kRow.symbol)) ?? {
                        symbol: kRow.symbol,
                        instrument_id: kRow.instrument_id,
                        latest: null,
                        records: 0,
                        days: [],
                      },
                  ),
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
                          <div key={symRow.instrument_id ?? symRow.symbol} className="flex items-center gap-1.5">
                            <span className="w-12 shrink-0 truncate font-mono text-[11px] font-semibold text-accent-text" translate="no">
                              {symRow.symbol}
                            </span>
                            <div className="grid flex-1 grid-cols-7 gap-1">
                              {coverageDays.map((dayTs) => {
                                const recs = byDay.get(dayTs) ?? 0;
                                const expected = Math.max(1, (Math.min(dayTs + DAY, activeCutoff) - dayTs) / 60);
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
                    <p className="py-2 text-center text-[11px] text-ink-tertiary">
                      {activeSelectedCount === 0
                        ? qtr("No pairs selected yet.", "尚未勾选采集交易对。")
                        : t("collection.noObservations")}
                    </p>
                  )}
                </div>
              ))}
            </div>

            {klineSymbols.length > completenessPageSize && (
              <QuantPagination
                page={safeCompPage}
                pageSize={completenessPageSize}
                total={klineSymbols.length}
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
                <dd className="font-mono font-medium text-ink">{t("collection.days", { count: String(activeRetention) })}</dd>
              </div>
              <div className="flex justify-between py-1">
                <dt className="text-ink-tertiary">{qtr("ClickHouse Storage", "ClickHouse 占用")}</dt>
                <dd className="font-mono font-medium text-ink">{fmtBytes(chService?.bytes)}</dd>
              </div>
              <div className="flex justify-between py-1">
                <dt className="text-ink-tertiary">{qtr("Crypto / US Equity Period Rows", "加密 / 美股周期记录")}</dt>
                <dd className="font-mono text-ink">{numeric.format(totalCryptoRecords)} / {numeric.format(totalEquityRecords)}</dd>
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
                <dd className={activeKlineStream?.age_seconds != null && activeKlineStream.age_seconds < 300 ? "text-success font-medium" : "text-ink-secondary"}>
                  ● {activeKlineStream?.age_seconds != null ? `${Math.round(activeKlineStream.age_seconds)}s` : "—"}
                </dd>
              </div>
              <div className="flex items-center justify-between py-1">
                <dt className="text-ink-tertiary">{SOURCES[activeVenue]} 资金流</dt>
                <dd className={activeFlowStream?.age_seconds != null && activeFlowStream.age_seconds < 300 ? "text-success font-medium" : "text-ink-secondary"}>
                  ● {activeFlowStream?.age_seconds != null ? `${Math.round(activeFlowStream.age_seconds)}s` : "—"}
                </dd>
              </div>
              <div className="flex items-center justify-between py-1">
                <dt className="text-ink-tertiary">ClickHouse {qtr("Store", "存储")}</dt>
                <dd className={chService && /ok|up|healthy|active/i.test(chService.status) ? "text-success font-medium" : "text-ink-secondary"}>
                  ● {chService?.status ?? (data ? qtr("Online", "在线") : "—")}
                </dd>
              </div>
              <div className="flex items-center justify-between py-1">
                <dt className="text-ink-tertiary">{qtr("Selected Watchlist", "已选采集对")}</dt>
                <dd className="font-mono text-accent-text">● {cryptoSelection.length} 加密 / {equitySelection.length} 美股</dd>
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
                <dd className="font-mono text-ink">{time(activeKlineStream?.latest ?? data?.as_of)}</dd>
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
                <dd className="font-mono text-ink">{numeric.format(totalCryptoRecords + totalEquityRecords)}</dd>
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

      {/* Confirm Cleanup Dialog (Unified for Crypto & US Equity) */}
      <ConfirmDialog
        open={confirmCleanup}
        pending={busy}
        title={t("collection.cleanHistory")}
        body={qtr(
          `Delete 1m K-line and flow records older than ${activeRetention} days for ${isEquity ? "US Equity" : "all crypto feeds"}? This cannot be undone.`,
          `清理${isEquity ? "美股" : "加密资产（所有来源）"}超过 ${activeRetention} 天的 1m K 线和资金流数据？删除后不可恢复。`,
        )}
        confirmLabel={t("collection.cleanHistory")}
        onCancel={() => {
          if (!busy) setConfirmCleanup(false);
        }}
        onConfirm={() => void runActiveOperation("retention-cleanup")}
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
              <li>{qtr("Both Crypto & US Equity follow selected-only collection: only pairs toggled and saved in Symbol Coverage are collected.", "加密与美股执行完全一致的「选中才采集」策略：仅在币种覆盖情况中勾选并保存配置的交易对会被实时采集与回填。")}</li>
              <li>{qtr("Both modes display unified side-by-side 1m K-line & 1m order-flow daily completeness bars.", "加密与美股统一展示 1m K 线与 1m 资金流每日覆盖率对比与历史补数队列。")}</li>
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
