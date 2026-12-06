import { useState } from "react";
import { RotateCw, Database } from "lucide-react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import type { QuantCollectionStatus, QuantStreamId } from "../../../shared/quant-collection";
import { QUANT_SOURCES, type QuantEquityBaseline, type QuantInstrument, type QuantSource } from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { useQuantMarket } from "./location";
import { CollectionTimeline } from "./CollectionTimeline";
import { QuantKpiTile, QuantPageBanner, QuantPagination, qtr } from "./quant-ui";

const LISTS = ["streams", "selected_symbols", "available_symbols", "backfill_tasks"] as const;
const EQUITY_COLLECTION_LISTS = ["instruments", "backfill_tasks"] as const;
const EQUITY_BACKFILL_DAYS = [0, 1, 3, 7, 30, 90, 180, 365] as const;
const CONTROL = "min-h-8 rounded-lg border border-hairline bg-control px-2.5 text-xs text-ink focus-visible:outline-2 focus-visible:outline-focus sm:text-sm";
const SECTION = "qx-card space-y-2.5 p-3.5";
const SOURCES = { binance: "Binance", hyperliquid: "Hyperliquid" } as const;
const STREAMS = {
  klines: "collection.klines", flow: "collection.flow", asset: "collection.asset", orderbook: "collection.orderbook",
} as const;
const DAY = 86_400;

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

function underlyingLabel(underlyingId: string | null, fallback: string): string {
  if (!underlyingId) return fallback;
  const parts = underlyingId.split("/");
  return parts.at(-1) || underlyingId;
}

export function CollectionWorkspace() {
  const market = useQuantMarket();
  const equity = market === "US_EQUITY";
  const [source, setSource] = useState<QuantSource>();
  const [eqVenueFilter, setEqVenueFilter] = useState<"all" | QuantSource>("all");
  const [rangeDays, setRangeDays] = useState("7");
  const [streamId, setStreamId] = useState<QuantStreamId>("klines");
  const [showTimeline, setShowTimeline] = useState(()=>new URLSearchParams(location.hash.split("?")[1]).has("snapshot"));
  const [revision, refresh] = useState(0);
  const [eqBackfillInst, setEqBackfillInst] = useState("");
  const [eqBackfillDays, setEqBackfillDays] = useState<typeof EQUITY_BACKFILL_DAYS[number]>(7);
  const [eqBusy, setEqBusy] = useState(false);
  const [eqError, setEqError] = useState("");
  const [eqNotice, setEqNotice] = useState("");
  const [heatmapPage, setHeatmapPage] = useState(0);
  const [heatmapPageSize, setHeatmapPageSize] = useState(10);

  const query = new URLSearchParams({ days: rangeDays, ...(source ? { source } : {}) });
  const response = useQuantQuery<QuantCollectionStatus>(!equity ? "/api/quant/collection/status?" + query : null, revision, LISTS, 15_000);
  const eqResponse = useQuantQuery<EquityCollectionStatus>(
    equity ? `/api/quant/collection/equity-status?market_type=US_EQUITY&days=${rangeDays}` : null,
    revision, EQUITY_COLLECTION_LISTS, 15_000,
  );
  const data = response?.data;
  const eqData = eqResponse?.data;
  const activeStream = data?.streams.find((stream) => stream.id === streamId);
  const locale = intlLocale();
  const numeric = new Intl.NumberFormat(locale);
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 });
  const timestamps = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "medium" });
  const utcDays = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone: "UTC" });
  const ago = new Intl.RelativeTimeFormat(locale, { numeric: "always" });
  const time = (at: number | null | undefined) => at == null ? "—" : timestamps.format(at * 1_000);
  const coverageDays = data ? Array.from({ length: Number(rangeDays) }, (_, index) => data.start + index * DAY) : [];
  const minuteStream = streamId === "klines" || streamId === "flow";

  const eqInstruments = eqData?.instruments ?? [];
  const eqFilteredInstruments = eqVenueFilter === "all"
    ? eqInstruments
    : eqInstruments.filter((row) => row.instrument.venue === eqVenueFilter);
  const eqTotalRecords = eqInstruments.reduce((sum, row) => sum + (row.coverage?.records ?? 0), 0);
  const eqBaselinesCount = new Set(eqInstruments.flatMap((row) => {
    const b = row.baseline ?? row.instrument.baseline;
    return b ? [b.instrument_id] : [];
  })).size;
  const eqEligibleCount = eqInstruments.filter((row) => row.instrument.research_eligible === true).length;
  const eqActiveTasks = eqData?.backfill_tasks.filter((task) => task.status === "running" || task.status === "queued").length ?? 0;
  const eqFirstBaseline = eqInstruments.find((row) => {
    const b = row.baseline ?? row.instrument.baseline;
    return Boolean(b && b.instrument_id === row.instrument.instrument_id);
  });
  const eqSelectedId = eqBackfillInst || eqFirstBaseline?.instrument.instrument_id || eqInstruments[0]?.instrument.instrument_id || "";

  async function enqueueEquityBackfill() {
    if (!eqSelectedId) return;
    setEqBusy(true); setEqError(""); setEqNotice("");
    try {
      const reply = await api<{
        status?: string; id?: number; instrument_id?: string; start_at?: number; end_at?: number;
        baseline?: QuantEquityBaseline | null;
      }>("/api/quant/collection/equity-backfill", {
        method: "POST",
        body: JSON.stringify({ market_type: "US_EQUITY", instrument_id: eqSelectedId, days: eqBackfillDays }),
      });
      const target = reply.baseline ? `${reply.baseline.venue}:${reply.baseline.venue_symbol}` : (reply.instrument_id ?? eqSelectedId);
      setEqNotice(`${reply.status ?? "QUEUED"} #${reply.id ?? "—"} · ${target} (${time(reply.start_at)} – ${time(reply.end_at)})`);
      refresh((n) => n + 1);
    } catch (failure) {
      setEqError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally { setEqBusy(false); }
  }

  const totalRecords = equity ? eqTotalRecords : (data?.streams.reduce((sum, item) => sum + item.records, 0) ?? 0);
  const activeTasks = equity ? eqActiveTasks : (data?.backfill_tasks.filter((task) => task.status === "running" || task.status === "queued").length ?? 0);
  const activeVenue: QuantSource = source ?? data?.source ?? "binance";
  const eqVenueCards = (["binance", "hyperliquid"] as const).map((v) => {
    const rows = eqInstruments.filter((r) => r.instrument.venue === v);
    const records = rows.reduce((s, r) => s + (r.coverage?.records ?? 0), 0);
    const latest = rows.reduce<number | null>((best, r) => {
      const ts = r.coverage?.latest ?? null;
      return ts != null && (best == null || ts > best) ? ts : best;
    }, null);
    return { venue: v, count: rows.length, records, latest };
  });

  const cryptoSymbols = activeStream?.symbols ?? [];
  const activeListTotal = equity ? eqFilteredInstruments.length : cryptoSymbols.length;
  const safeHeatmapPage = Math.min(heatmapPage, Math.max(0, Math.ceil(activeListTotal / heatmapPageSize) - 1));
  const pagedEqInstruments = eqFilteredInstruments.slice(safeHeatmapPage * heatmapPageSize, (safeHeatmapPage + 1) * heatmapPageSize);
  const pagedCryptoSymbols = cryptoSymbols.slice(safeHeatmapPage * heatmapPageSize, (safeHeatmapPage + 1) * heatmapPageSize);

  return <section className="qx-page qx-page-fit">
    <QuantPageBanner
      icon={<Database size={18} aria-hidden="true" />}
      title={qtr("Data Collection & Flow Monitor", "数据采集与数据流监控", "數據採集與數據流監控")}
      badge={equity ? qtr("US Equity · Single Baseline", "美股代币 · 单一主网基准") : qtr("Canonical Single Baseline", "单一主网基准 · 无分叉数据源")}
      subtitle={qtr(
        "Canonical mainnet market collection, embedded real-time data flow monitor, historical coverage heatmap, and backfill queue.",
        "统一主库基准行情采集、实时数据流健康监控、品种历史覆盖热力图与补数任务队列。",
      )}
      actions={
        <>
          <select aria-label={t("collection.range")} className={CONTROL} value={rangeDays} onChange={(event) => setRangeDays(event.target.value)}>
            {["1", "7", "30"].map((days) => <option key={days} value={days}>{t("collection.days", { count: days })}</option>)}
          </select>
          <button type="button" onClick={() => refresh((value) => value + 1)} className={CONTROL + " inline-flex items-center gap-1.5 hover:bg-raised"}>
            <RotateCw size={13} aria-hidden="true" />{t("quant.refresh")}
          </button>
        </>
      }
    />

    {/* 5 Glowing KPI Stat Cards Row */}
    <div className="shrink-0 grid grid-cols-2 gap-2 sm:grid-cols-5">
      <QuantKpiTile label={qtr("Covered Symbols", "已覆盖品种")} value={equity ? (eqData ? eqInstruments.length : "—") : (data ? data.selected_symbols.length : "—")} sub={equity ? `${eqEligibleCount} ${qtr("research eligible", "研究池入选")}` : (data?.selected_symbols.slice(0, 3).join(", ") || "—")} tone="cyan" />
      <QuantKpiTile label={qtr("Total Records", "历史 K 线与流总量")} value={(equity ? eqData : data) ? numeric.format(totalRecords) : "—"} sub={t("collection.days", { count: rangeDays })} tone="mint" />
      <QuantKpiTile label={equity ? qtr("Canonical Baselines", "锁定单基准源") : t("collection.primarySource")} value={equity ? (eqData ? eqBaselinesCount : "—") : (data ? SOURCES[data.primary_source] : "—")} sub={qtr("Single baseline", "单一基准源")} tone="violet" />
      <QuantKpiTile label={equity ? qtr("Worker / Catalog", "采集进程 / 目录") : qtr("Active Streams", "实时流通道")} value={equity ? (eqData ? (eqData.worker ? qtr("Active", "运行中") : "—") : "—") : (data ? data.streams.length : "—")} sub={equity ? (eqData?.catalog ? qtr("Catalog synced", "目录已同步") : "—") : (data?.stream_worker ? qtr("WebSocket Connected", "实时流已连接") : "—")} tone="cyan" />
      <QuantKpiTile label={qtr("Backfill Queue", "补数任务")} value={(equity ? eqData : data) ? activeTasks : "—"} sub={equity ? `${eqData?.backfill_tasks.length ?? 0} ${qtr("total tasks", "总任务")}` : (data ? t("collection.days", { count: data.retention_days }) : "—")} tone="amber" />
    </div>

    {(response?.error || eqResponse?.error || eqError) && <p role="alert" className="shrink-0 rounded-lg border border-danger/40 bg-card px-3 py-1.5 text-xs text-danger">{eqError || eqResponse?.error || response?.error}</p>}
    {eqNotice && <p role="status" className="shrink-0 rounded-lg border border-hairline bg-card px-3 py-1.5 text-xs text-ink">{eqNotice}</p>}

    {/* Adaptive 2-Column Layout */}
    <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1fr)_clamp(270px,22cqw,360px)]">
      <div className="flex min-h-0 min-w-0 flex-col gap-2.5">
        {/* Venue Tabs + Action Bar */}
        <div className="qx-card shrink-0 flex flex-wrap items-center justify-between gap-2 px-3 py-2">
          {equity ? (
            <>
              <div className="flex flex-wrap gap-1.5">
                {([["all", qtr("All Venues", "全部场所")], ["binance", "Binance"], ["hyperliquid", "Hyperliquid"]] as const).map(([item, label]) => (
                  <button key={item} type="button" onClick={() => { setEqVenueFilter(item); setHeatmapPage(0); }}
                    className={`min-h-8 rounded-lg border px-3 text-xs font-medium transition ${eqVenueFilter === item ? "qx-pill-active" : "border-hairline bg-control text-ink-secondary hover:bg-raised hover:text-ink"}`}>
                    {label}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <select aria-label={t("quant.symbol")} className="min-h-8 max-w-52 rounded-lg border border-hairline bg-control px-2 text-xs text-ink" value={eqSelectedId} onChange={(e) => setEqBackfillInst(e.target.value)} disabled={!eqSelectedId}>
                  {!eqSelectedId && <option value="">—</option>}
                  {eqInstruments.map(({ instrument, baseline }) => {
                    const resolved = baseline ?? instrument.baseline;
                    const isBase = Boolean(resolved && resolved.instrument_id === instrument.instrument_id);
                    return <option key={instrument.instrument_id} value={instrument.instrument_id} translate="no">
                      {underlyingLabel(instrument.underlying_id, instrument.venue_symbol)} · {instrument.venue_symbol} ({instrument.venue}){isBase ? " ★" : ""}
                    </option>;
                  })}
                </select>
                <select aria-label={t("collection.range")} className="min-h-8 rounded-lg border border-hairline bg-control px-2 text-xs text-ink" value={eqBackfillDays} onChange={(e) => setEqBackfillDays(Number(e.target.value) as typeof eqBackfillDays)}>
                  {EQUITY_BACKFILL_DAYS.map((d) => <option key={d} value={d}>{d === 0 ? qtr("Full available", "全量历史") : t("collection.days", { count: String(d) })}</option>)}
                </select>
                <button type="button" className="qx-pill-active min-h-8 rounded-lg border px-3 text-xs font-medium disabled:opacity-60" disabled={eqBusy || !eqSelectedId} onClick={() => void enqueueEquityBackfill()}>
                  {t("collection.backfill")}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="flex flex-wrap gap-1.5">
                {QUANT_SOURCES.map((item) => (
                  <button key={item} type="button" onClick={() => { setSource(item); setHeatmapPage(0); }}
                    className={`min-h-8 rounded-lg border px-3 text-xs font-medium transition ${activeVenue === item ? "qx-pill-active" : "border-hairline bg-control text-ink-secondary hover:bg-raised hover:text-ink"}`}>
                    {SOURCES[item]} {qtr("Mainnet", "主网")}
                  </button>
                ))}
              </div>
              {data && <CollectionActions key={data.source} data={data} queued={() => refresh((value) => value + 1)} />}
            </>
          )}
        </div>

        {/* Embedded Live Data Flow Monitor Cards */}
        <div className={`shrink-0 grid gap-2.5 ${equity || (data?.streams.length ?? 2) <= 2 ? "md:grid-cols-2" : "md:grid-cols-2 xl:grid-cols-4"}`}>
          {equity ? eqVenueCards.map((card, sIdx) => {
            const fresh = card.latest != null && (Date.now() / 1_000 - card.latest) < 600;
            return (
              <section key={card.venue} className="qx-card space-y-2 p-3">
                <div className="flex items-start justify-between gap-2 border-b border-hairline pb-2">
                  <div>
                    <h3 className="text-xs font-semibold text-ink sm:text-sm">{SOURCES[card.venue]} · {qtr("US Equity Feed", "美股代币数据流")}</h3>
                    <span className={`mt-0.5 inline-flex items-center gap-1.5 text-[11px] ${fresh ? "text-success" : "text-ink-tertiary"}`}>
                      <span className={`inline-block size-2 rounded-full ${fresh ? "bg-success" : "bg-ink-tertiary"}`} />
                      {fresh ? qtr("Live Healthy", "实时正常") : eqData ? qtr("Native feed synced", "主库同步待更新") : t("factor.loading")}
                    </span>
                  </div>
                  <div className="flex h-7 items-end gap-0.5 opacity-80" aria-hidden="true">
                    {[35, 55, 42, 74, 60, 88, 65, 92, 70, 82].map((h, i) => (
                      <span key={i} className="w-1 rounded-xs" style={{ height: `${h}%`, background: sIdx % 2 === 0 ? "var(--qx-cyan)" : "var(--qx-mint)" }} />
                    ))}
                  </div>
                </div>
                <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] tabular-nums">
                  <div className="flex justify-between gap-1"><dt className="text-ink-tertiary">{t("collection.records")}</dt><dd className="font-mono text-ink">{eqData ? numeric.format(card.records) : "—"}</dd></div>
                  <div className="flex justify-between gap-1"><dt className="text-ink-tertiary">{t("collection.observed")}</dt><dd className="truncate font-mono text-ink-secondary">{time(card.latest)}</dd></div>
                  <div className="flex justify-between gap-1"><dt className="text-ink-tertiary">{qtr("Instruments", "品种数")}</dt><dd className="font-mono text-ink">{card.count}</dd></div>
                  <div className="flex justify-between gap-1"><dt className="text-ink-tertiary">{qtr("Baselines", "单基准")}</dt><dd className="font-mono text-accent-text">{eqBaselinesCount}</dd></div>
                </dl>
              </section>
            );
          }) : (data?.streams ?? [
            { id: "klines" as const, records: 0, latest: null, age_seconds: null, symbols: [] },
            { id: "flow" as const, records: 0, latest: null, age_seconds: null, symbols: [] },
          ]).map((stream, sIdx) => {
            const fresh = stream.age_seconds != null && stream.age_seconds < 300;
            return (
              <section key={stream.id} className="qx-card space-y-2 p-3">
                <div className="flex items-start justify-between gap-2 border-b border-hairline pb-1.5">
                  <div className="min-w-0">
                    <h3 className="truncate text-xs font-semibold text-ink">{t(STREAMS[stream.id])}</h3>
                    <span className={`inline-flex items-center gap-1 text-[11px] ${fresh ? "text-success" : "text-ink-tertiary"}`}>
                      <span className={`inline-block size-1.5 rounded-full ${fresh ? "bg-success" : "bg-ink-tertiary"}`} />
                      {fresh ? qtr("Live Healthy", "实时正常") : data ? qtr("Awaiting tick", "等待心跳") : t("factor.loading")}
                    </span>
                  </div>
                  <div className="flex h-6 items-end gap-0.5 opacity-80" aria-hidden="true">
                    {[35, 55, 42, 74, 60, 88, 65, 92].map((h, i) => (
                      <span key={i} className="w-1 rounded-xs" style={{ height: `${h}%`, background: sIdx % 2 === 0 ? "var(--qx-cyan)" : "var(--qx-mint)" }} />
                    ))}
                  </div>
                </div>
                <dl className="grid grid-cols-2 gap-x-2 gap-y-1 text-[11px] tabular-nums">
                  <div className="flex justify-between gap-1"><dt className="text-ink-tertiary">{t("collection.records")}</dt><dd className="font-mono text-ink">{data ? numeric.format(stream.records) : "—"}</dd></div>
                  <div className="flex justify-between gap-1"><dt className="text-ink-tertiary">{qtr("Symbols", "品种")}</dt><dd className="font-mono text-ink">{stream.symbols.length}</dd></div>
                  <div className="col-span-2 flex justify-between gap-1"><dt className="text-ink-tertiary">{t("collection.age")}</dt><dd className="truncate font-mono text-ink-secondary">{stream.age_seconds !== null ? ago.format(-Math.floor(stream.age_seconds / 60), "minute") : "—"}</dd></div>
                </dl>
              </section>
            );
          })}
        </div>

        {/* Instrument Coverage Heatmap Matrix (Scrollable + Paginated) */}
        <section className="qx-card flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3.5 py-2">
            <div>
              <h3 className="text-sm font-semibold text-ink">{qtr("Instrument Historical Coverage Heatmap", "品种历史覆盖热力图")}</h3>
              <p className="text-[11px] text-ink-tertiary">{equity ? qtr("Canonical single-baseline mapping, research pool eligibility & minute coverage.", "底层标的唯一单基准映射、动态研究池入选与历史分钟覆盖。") : t(minuteStream ? "collection.coverage" : "collection.dailyRecords")}</p>
            </div>
            {!equity && data && (
              <select aria-label={t("collection.stream")} className={CONTROL} value={streamId} onChange={(event) => { setStreamId(event.target.value as QuantStreamId); setHeatmapPage(0); }}>
                {data.streams.map((stream) => <option value={stream.id} key={stream.id}>{t(STREAMS[stream.id])}</option>)}
              </select>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-auto p-2">
          {equity ? (
            eqFilteredInstruments.length === 0 ? (
              <p className="py-6 text-center text-xs text-ink-tertiary">{!eqResponse ? t("factor.loading") : t("quant.usEquity.noInstruments")}</p>
            ) : (
              <table className="w-full text-xs tabular-nums border-separate border-spacing-1">
                <thead className="sticky top-0 z-10 bg-panel text-ink-secondary">
                  <tr>
                    <th className="px-2 py-1.5 text-start">{qtr("Underlying", "底层标的")}</th>
                    <th className="px-2 py-1.5 text-start">{t("quant.symbol")}</th>
                    <th className="px-2 py-1.5 text-start">{t("quant.venue")}</th>
                    <th className="px-2 py-1.5 text-start">{qtr("Canonical Baseline", "单基准映射")}</th>
                    <th className="px-2 py-1.5 text-center">{qtr("Research Pool", "研究池")}</th>
                    <th className="px-2 py-1.5 text-center">{t("collection.records")}</th>
                    <th className="px-2 py-1.5 text-start">{t("collection.observed")}</th>
                  </tr>
                </thead>
                <tbody>
                  {pagedEqInstruments.map(({ instrument, baseline, coverage }) => {
                    const resolved = baseline ?? instrument.baseline;
                    const isBaseline = Boolean(resolved && resolved.instrument_id === instrument.instrument_id);
                    const rec = coverage?.records ?? 0;
                    const heatCls = rec >= 1000 ? "bg-success/80 text-slate-950 font-semibold" : rec > 0 ? "bg-accent/70 text-slate-950 font-semibold" : "bg-control text-ink-tertiary";
                    return (
                      <tr key={instrument.instrument_id}>
                        <th scope="row" className="px-2 py-1.5 text-start font-mono font-semibold text-ink" translate="no">{underlyingLabel(instrument.underlying_id, instrument.venue_symbol)}</th>
                        <td className="px-2 py-1.5 font-mono text-ink" translate="no">{instrument.venue_symbol}</td>
                        <td className="px-2 py-1.5 text-ink-secondary" translate="no">{instrument.venue}{instrument.dex ? ` (${instrument.dex})` : ""}</td>
                        <td className="px-2 py-1.5" translate="no">
                          {isBaseline ? <span className="rounded bg-success/20 px-1.5 py-0.5 text-success font-medium">{qtr("Canonical", "基准源")} v{resolved!.version}</span>
                            : resolved ? <span className="text-ink-secondary">→ {resolved.venue}:{resolved.venue_symbol}</span> : "—"}
                        </td>
                        <td className="px-2 py-1.5 text-center">
                          <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${instrument.research_eligible === true ? "bg-success/20 text-success" : "bg-control text-ink-tertiary"}`}>
                            {instrument.research_eligible === true ? qtr("Eligible", "入选") : "—"}
                          </span>
                        </td>
                        <td className={`rounded px-2 py-1.5 text-center font-mono ${heatCls}`}>{coverage?.records != null ? numeric.format(coverage.records) : "—"}</td>
                        <td className="whitespace-nowrap px-2 py-1.5 font-mono text-ink-secondary">{time(coverage?.latest)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )
          ) : !activeStream || cryptoSymbols.length === 0 ? (
            <p className="py-6 text-center text-xs text-ink-tertiary">{!response ? t("factor.loading") : t("collection.noObservations")}</p>
          ) : (
            <table className="w-full text-xs tabular-nums border-separate border-spacing-1">
              <thead className="sticky top-0 z-10 bg-panel text-ink-secondary">
                <tr>
                  <th scope="col" className="px-2 py-1.5 text-start">{t("quant.symbol")}</th>
                  {coverageDays.map((day) => <th scope="col" className="whitespace-nowrap px-1.5 py-1.5 text-center font-mono" key={day}>{utcDays.format(day * 1_000)}</th>)}
                </tr>
              </thead>
              <tbody>
                {pagedCryptoSymbols.map((symbol) => {
                  const counts = new Map(symbol.days.map((day) => [day.day, day.records]));
                  return (
                    <tr key={symbol.symbol}>
                      <th scope="row" className="whitespace-nowrap px-2 py-1 text-start font-mono font-semibold text-ink" translate="no">{symbol.symbol}</th>
                      {coverageDays.map((day) => {
                        const records = counts.get(day) ?? 0;
                        const expected = Math.max(1, (Math.min(day + DAY, data!.cutoff) - day) / 60);
                        const ratio = records / expected;
                        const cellStyle = records === 0
                          ? "bg-control text-ink-tertiary"
                          : minuteStream && ratio >= 0.98
                            ? "bg-success/80 text-slate-950 font-semibold"
                            : minuteStream && ratio >= 0.8
                              ? "bg-accent/70 text-slate-950 font-semibold"
                              : minuteStream
                                ? "bg-warning/80 text-slate-950 font-semibold"
                                : "bg-success/65 text-slate-950 font-semibold";
                        return (
                          <td key={day} className={`rounded px-1.5 py-1 text-center font-mono ${cellStyle}`}
                            title={minuteStream ? t("collection.minuteCount", { records, expected }) : undefined}>
                            {minuteStream ? percent.format(Math.min(1, ratio)) : numeric.format(records)}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          </div>
          <QuantPagination
            page={safeHeatmapPage}
            pageSize={heatmapPageSize}
            total={activeListTotal}
            onPageChange={setHeatmapPage}
            onPageSizeChange={(n) => { setHeatmapPageSize(n); setHeatmapPage(0); }}
          />
        </section>
      </div>

      {/* Right Sidebar: Storage & Pipeline Health + Backfill Queue + Settings/Timeline */}
      <aside className="flex min-h-0 flex-col gap-2.5 overflow-auto pe-0.5">
        <section className={SECTION}>
          <h3 className="text-sm font-semibold text-ink">{qtr("Pipeline & Worker Health", "数据管道与存储健康")}</h3>
          {equity ? (
            <dl className="divide-y divide-hairline text-xs">
              <div className="flex items-center justify-between py-2">
                <dt className="text-ink-secondary">{qtr("Locked Baselines", "单基准标的数")}</dt>
                <dd className="inline-flex items-center gap-1.5 font-medium text-success"><span className="size-2 rounded-full bg-success" />{eqData ? eqBaselinesCount : "—"}</dd>
              </div>
              <div className="flex items-center justify-between py-2">
                <dt className="text-ink-secondary">{qtr("Market Worker", "行情采集进程")}</dt>
                <dd className="inline-flex items-center gap-1.5 font-medium text-ink">
                  <span className={`size-2 rounded-full ${eqData?.worker ? "bg-success" : "bg-ink-tertiary"}`} />
                  {eqData ? (eqData.worker ? qtr("Present", "运行中") : qtr("Unavailable", "不可用")) : "—"}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2">
                <dt className="text-ink-secondary">{qtr("Instrument Catalog", "品种目录状态")}</dt>
                <dd className="inline-flex items-center gap-1.5 font-medium text-ink">
                  <span className={`size-2 rounded-full ${eqData?.catalog ? "bg-success" : "bg-ink-tertiary"}`} />
                  {eqData ? (eqData.catalog ? qtr("Synced", "已同步") : "—") : "—"}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2">
                <dt className="text-ink-secondary">{t("collection.cutoff")}</dt>
                <dd className="font-mono text-ink-secondary">{eqData ? time(eqData.as_of) : "—"}</dd>
              </div>
            </dl>
          ) : (
            <>
              <dl className="divide-y divide-hairline text-xs">
                <div className="flex items-center justify-between py-2">
                  <dt className="text-ink-secondary">{qtr("Primary Source", "主库基准源")}</dt>
                  <dd className="inline-flex items-center gap-1.5 font-medium text-success"><span className="size-2 rounded-full bg-success" />{data ? SOURCES[data.primary_source] : "—"}</dd>
                </div>
                <div className="flex items-center justify-between py-2">
                  <dt className="text-ink-secondary">{qtr("Collector Worker", "采集进程心跳")}</dt>
                  <dd className={`inline-flex items-center gap-1.5 font-medium ${data?.worker_heartbeat?.error ? "text-danger" : "text-ink"}`}>
                    <span className={`size-2 rounded-full ${data?.worker_heartbeat?.error ? "bg-danger" : data?.worker_heartbeat ? "bg-success" : "bg-ink-tertiary"}`} />
                    {data?.worker_heartbeat ? time(data.worker_heartbeat.observed_at) : "—"}
                  </dd>
                </div>
                <div className="flex items-center justify-between py-2">
                  <dt className="text-ink-secondary">{qtr("Stream Worker", "实时流进程")}</dt>
                  <dd className="inline-flex items-center gap-1.5 font-medium text-ink">
                    <span className={`size-2 rounded-full ${data?.stream_worker ? "bg-success" : "bg-ink-tertiary"}`} />
                    {data?.stream_worker ? `${data.stream_worker.subscribed_symbols.length} ${qtr("syms", "品种")}` : "—"}
                  </dd>
                </div>
                <div className="flex items-center justify-between py-2">
                  <dt className="text-ink-secondary">{t("collection.cutoff")}</dt>
                  <dd className="font-mono text-ink-secondary">{data ? time(data.cutoff) : "—"}</dd>
                </div>
              </dl>
              {data?.worker_heartbeat?.error && <p className="text-xs text-danger">{data.worker_heartbeat.error}</p>}
            </>
          )}
        </section>

        <section className={SECTION}>
          <h3 className="text-sm font-semibold text-ink">{qtr("Backfill Task Queue", "历史补数任务队列")} ({equity ? (eqData?.backfill_tasks.length ?? 0) : (data?.backfill_tasks.length ?? 0)})</h3>
          {equity ? (
            eqData?.backfill_tasks.length ? (
              <ul className="space-y-2.5 text-xs">
                {eqData.backfill_tasks.slice(0, 5).map((task) => (
                  <li key={task.id} className="space-y-1.5 rounded-lg border border-hairline bg-control p-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono font-semibold text-ink" translate="no">{task.instrument_id}</span>
                      <span className="rounded bg-raised px-1.5 py-0.5 text-[10px] text-accent-text" translate="no">{task.status}</span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-raised">
                      <div className="h-full rounded-full bg-success" style={{ width: `${Math.min(100, Math.max(0, task.progress))}%` }} />
                    </div>
                    <div className="flex justify-between text-[11px] text-ink-tertiary">
                      <span>{percent.format(task.progress / 100)} · {task.bars_observed ?? "—"}</span>
                      <span>{time(task.updated_at)}</span>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-ink-tertiary">{t("collection.noBackfills")}</p>
            )
          ) : data?.backfill_tasks.length ? (
            <ul className="space-y-2.5 text-xs">
              {data.backfill_tasks.slice(0, 5).map((task) => (
                <li key={task.id} className="space-y-1.5 rounded-lg border border-hairline bg-control p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono font-semibold text-ink" translate="no">{task.symbols.join(", ") || `#${task.id}`}</span>
                    <span className="rounded bg-raised px-1.5 py-0.5 text-[10px] text-accent-text" translate="no">{task.status}</span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-raised">
                    <div className="h-full rounded-full bg-success" style={{ width: `${Math.min(100, Math.max(0, task.progress))}%` }} />
                  </div>
                  <div className="flex justify-between text-[11px] text-ink-tertiary">
                    <span>{percent.format(task.progress / 100)}</span>
                    <span>{time(task.updated_at ?? task.created_at)}</span>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-ink-tertiary">{t("collection.noBackfills")}</p>
          )}
        </section>

        <section className={SECTION}>
          <h3 className="text-sm font-semibold text-ink">{qtr("Canonical Baseline Rules", "基准采集说明")}</h3>
          <ul className="list-disc space-y-1.5 ps-4 text-xs text-ink-secondary">
            <li>{qtr("Single canonical mainnet source prevents split history.", "单一主网基准采集，确保历史与实盘指标一致。")}</li>
            <li>{equity
              ? qtr("Backfill normalizes to each underlying's locked baseline; non-baseline venues keep native quotes & funding.", "回填归并至底层唯一锁定基准源；非基准场所保留原生报价与资金费。")
              : qtr("Real-time WebSocket stream feeds minute bars & order flow.", "实时 WebSocket 流与定时补数自动检测缺口。")}</li>
          </ul>
          {!equity && data && (
            <details className="border-t border-hairline pt-2 text-xs">
              <summary className="cursor-pointer font-medium text-accent-text">{qtr("Collection Watchlist & Settings", "管理采集标的与保留周期")}</summary>
              <div className="pt-2"><CollectionSettings key={data.source} data={data} saved={() => refresh((value) => value + 1)} /></div>
            </details>
          )}
          {!equity && data && (
            <details className="border-t border-hairline pt-2 text-xs" open={showTimeline} onToggle={(event) => setShowTimeline(event.currentTarget.open)}>
              <summary className="cursor-pointer font-medium text-accent-text">{t("collection.timeline")}</summary>
              {showTimeline && <div className="pt-2"><CollectionTimeline key={data.source} source={data.source} revision={revision} /></div>}
            </details>
          )}
        </section>
      </aside>
    </div>
  </section>;
}

type BackfillReply = { state: "QUEUED" | "EXISTING"; id: number; status: string } | { state: "UNAVAILABLE"; reason: string };

type CollectionChange = { state: "SAVED" } | { state: "UNAVAILABLE"; reason: string; detail?: string };

function CollectionSettings({ data, saved }: { data: QuantCollectionStatus; saved: () => void }) {
  const [symbols, setSymbols] = useState<string[]>();
  const [retention, setRetention] = useState<number>();
  const [primary, setPrimary] = useState(false);
  const [add, setAdd] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CollectionChange>();
  const [error, setError] = useState("");
  const selection = symbols ?? data.selected_symbols;
  const options = data.available_symbols.filter((symbol) => !selection.includes(symbol));
  async function submit(kind: "config" | "symbols-refresh") {
    setBusy(true);
    setResult(undefined);
    setError("");
    try {
      const fields = kind === "config" ? {
        symbols: selection, retention_days: retention ?? data.retention_days, make_primary: primary,
      } : {};
      const reply = await api<CollectionChange>("/api/quant/collection/" + kind, {
        method: "POST", body: JSON.stringify({ ...fields, source: data.source }), timeoutMs: 40_000,
      });
      setResult(reply);
      if (reply.state === "SAVED") {
        if (kind === "config") setPrimary(false);
        saved();
      }
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }
  return <details className={SECTION}>
    <summary className="cursor-pointer font-semibold text-ink">{t("collection.settings")}</summary>
    <form onSubmit={(event) => { event.preventDefault(); void submit("config"); }} className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {selection.map((symbol) => <button key={symbol} type="button" className={CONTROL + " hover:bg-raised"} disabled={busy}
          aria-label={t("collection.removeSymbol", { symbol })} onClick={() => setSymbols(selection.filter((item) => item !== symbol))}>
          <span translate="no">{symbol}</span> <span aria-hidden="true">×</span>
        </button>)}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("collection.addSymbol")}
          <select className={CONTROL} value={options.includes(add) ? add : ""} disabled={busy || selection.length >= 10}
            onChange={(event) => setAdd(event.target.value)}>
            <option value="">—</option>
            {options.map((symbol) => <option key={symbol} value={symbol} translate="no">{symbol}</option>)}
          </select>
        </label>
        <button type="button" className={CONTROL + " hover:bg-raised"} disabled={busy || !options.includes(add) || selection.length >= 10}
          onClick={() => { setSymbols([...selection, add]); setAdd(""); }}>{t("collection.addAction")}</button>
        <button type="button" className={CONTROL + " hover:bg-raised"} disabled={busy}
          onClick={() => void submit("symbols-refresh")}>{t("collection.refreshSymbols")}</button>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("collection.retention")}
          <select className={CONTROL} disabled={busy} value={retention ?? data.retention_days}
            onChange={(event) => setRetention(Number(event.target.value))}>
            {[7, 30, 90, 180, 365, 730].map((count) => <option key={count} value={count}>{t("collection.days", { count })}</option>)}
          </select>
        </label>
      </div>
      {data.primary_source !== data.source && <label className="flex w-fit items-center gap-2 text-sm">
        <input type="checkbox" checked={primary} disabled={busy} onChange={(event) => setPrimary(event.target.checked)} />
        {t("collection.makePrimary")}
      </label>}
      <button type="submit" className={CONTROL + " hover:bg-raised disabled:opacity-60"} disabled={busy || selection.length === 0}>
        {t(busy ? "collection.backfillSubmitting" : "collection.saveSettings")}
      </button>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {result && <p role="status" className="text-sm">{result.state === "SAVED" ? t("collection.saved") :
        t("collection.settingsUnavailable", { reason: result.detail ?? result.reason })}</p>}
    </form>
  </details>;
}

function CollectionActions({ data, queued }: { data: QuantCollectionStatus; queued: () => void }) {
  const { source } = data;
  const [days, setDays] = useState(source === "hyperliquid" ? 3 : 7);
  const [cleanupDays, setCleanupDays] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<BackfillReply>();
  const [error, setError] = useState("");
  async function submit(operation: "backfill" | "recent" | "retention-cleanup") {
    setBusy(true);
    setError("");
    setReply(undefined);
    try {
      const result = await api<BackfillReply>("/api/quant/collection/" + operation, {
        method: "POST", body: JSON.stringify(operation === "backfill" ? { source, days } :
          operation === "retention-cleanup" ? { source, retention_days: cleanupDays } : { source }),
      });
      setReply(result);
      if (result.state !== "UNAVAILABLE") queued();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
      setCleanupDays(undefined);
    }
  }
  const canCollect = source === data.primary_source && data.selected_symbols.length > 0;
  return <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); if (canCollect) void submit("backfill"); }}>
    <div className="flex flex-wrap items-end gap-2">
      {canCollect && <>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("collection.backfillDays")}
        <select className={CONTROL} disabled={busy} value={days} onChange={(event) => setDays(Number(event.target.value))}>
          {(source === "hyperliquid" ? [1, 3] : [1, 3, 7, 30]).map((count) =>
            <option key={count} value={count}>{t("collection.days", { count })}</option>)}
        </select>
      </label>
      <button type="submit" className={CONTROL + " hover:bg-raised disabled:opacity-60"} disabled={busy}>
        {t(busy ? "collection.backfillSubmitting" : "collection.backfillStart")}
      </button>
      <button type="button" className={CONTROL + " hover:bg-raised disabled:opacity-60"} disabled={busy}
        onClick={() => void submit("recent")}>{t("collection.collectRecent")}</button>
      </>}
      <button type="button" className={CONTROL + " text-danger hover:bg-raised disabled:opacity-60"} disabled={busy}
        onClick={() => setCleanupDays(data.retention_days)}>{t("collection.cleanHistory")}</button>
    </div>
    <ConfirmDialog open={cleanupDays !== undefined} pending={busy} title={t("collection.cleanHistory")}
      body={t("collection.cleanConfirm", { source: SOURCES[source], days: cleanupDays ?? data.retention_days })}
      confirmLabel={t("collection.cleanHistory")} onCancel={() => { if (!busy) setCleanupDays(undefined); }}
      onConfirm={() => void submit("retention-cleanup")} />
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    {reply && <p role="status" className="text-sm">
      {reply.state === "UNAVAILABLE" ? t("collection.taskUnavailable", { reason: reply.reason }) :
        t(reply.state === "QUEUED" ? "collection.taskQueued" : "collection.taskExisting", { id: reply.id })}
    </p>}
  </form>;
}
