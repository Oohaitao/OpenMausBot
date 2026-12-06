import { useState } from "react";
import { RotateCw, Database } from "lucide-react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import type { QuantCollectionStatus, QuantStreamId } from "../../../shared/quant-collection";
import { QUANT_SOURCES, type QuantSource } from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { CollectionTimeline } from "./CollectionTimeline";
import { QuantKpiTile, QuantPageBanner, qtr } from "./quant-ui";

const LISTS = ["streams", "selected_symbols", "available_symbols", "backfill_tasks"] as const;
const CONTROL = "min-h-10 rounded-lg border border-hairline bg-control px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";
const SECTION = "qx-card space-y-3 p-4";
const SOURCES = { binance: "Binance", hyperliquid: "Hyperliquid" } as const;
const STREAMS = {
  klines: "collection.klines", flow: "collection.flow", asset: "collection.asset", orderbook: "collection.orderbook",
} as const;
const DAY = 86_400;

export function CollectionWorkspace() {
  const [source, setSource] = useState<QuantSource>();
  const [rangeDays, setRangeDays] = useState("7");
  const [streamId, setStreamId] = useState<QuantStreamId>("klines");
  const [showTimeline, setShowTimeline] = useState(()=>new URLSearchParams(location.hash.split("?")[1]).has("snapshot"));
  const [revision, refresh] = useState(0);
  const query = new URLSearchParams({ days: rangeDays, ...(source ? { source } : {}) });
  const response = useQuantQuery<QuantCollectionStatus>("/api/quant/collection/status?" + query, revision, LISTS, 15_000);
  const data = response?.data;
  const activeStream = data?.streams.find((stream) => stream.id === streamId);
  const locale = intlLocale();
  const numeric = new Intl.NumberFormat(locale);
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 });
  const timestamps = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "medium" });
  const utcDays = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone: "UTC" });
  const ago = new Intl.RelativeTimeFormat(locale, { numeric: "always" });
  const time = (at: number | null) => at === null ? "—" : timestamps.format(at * 1_000);
  const coverageDays = data ? Array.from({ length: Number(rangeDays) }, (_, index) => data.start + index * DAY) : [];
  const minuteStream = streamId === "klines" || streamId === "flow";

  const totalRecords = data?.streams.reduce((sum, item) => sum + item.records, 0) ?? 0;
  const activeTasks = data?.backfill_tasks.filter((task) => task.status === "running" || task.status === "queued").length ?? 0;
  const activeVenue: QuantSource = source ?? data?.source ?? "binance";

  return <section className="mx-auto w-full max-w-[1600px] space-y-4">
    <QuantPageBanner
      icon={<Database size={20} aria-hidden="true" />}
      title={qtr("Data Collection & Flow Monitor", "数据采集与数据流监控", "數據採集與數據流監控")}
      badge={qtr("Canonical Single Baseline", "单一主网基准 · 无分叉数据源")}
      subtitle={qtr(
        "Canonical mainnet market collection, embedded real-time data flow monitor, historical coverage heatmap, and backfill queue.",
        "统一主库基准行情采集、实时数据流健康监控、品种历史覆盖热力图与补数任务队列。",
      )}
      actions={
        <>
          <select aria-label={t("collection.range")} className={CONTROL} value={rangeDays} onChange={(event) => setRangeDays(event.target.value)}>
            {["1", "7", "30"].map((days) => <option key={days} value={days}>{t("collection.days", { count: days })}</option>)}
          </select>
          <button type="button" onClick={() => refresh((value) => value + 1)} className={CONTROL + " inline-flex items-center gap-2 hover:bg-raised"}>
            <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
          </button>
        </>
      }
    />

    {/* 5 Glowing KPI Stat Cards Row (ALWAYS visible matching v17_08_data_collection.png) */}
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
      <QuantKpiTile label={qtr("Covered Symbols", "已覆盖品种")} value={data ? data.selected_symbols.length : "—"} sub={data?.selected_symbols.slice(0, 3).join(", ") || "—"} tone="cyan" />
      <QuantKpiTile label={qtr("Total Records", "历史 K 线与流总量")} value={data ? numeric.format(totalRecords) : "—"} sub={t("collection.days", { count: rangeDays })} tone="mint" />
      <QuantKpiTile label={t("collection.primarySource")} value={data ? SOURCES[data.primary_source] : "—"} sub={qtr("Single baseline", "单一基准源")} tone="violet" />
      <QuantKpiTile label={qtr("Active Streams", "实时流通道")} value={data ? data.streams.length : "—"} sub={data?.stream_worker ? qtr("WebSocket Connected", "实时流已连接") : "—"} tone="cyan" />
      <QuantKpiTile label={qtr("Backfill Queue", "补数任务")} value={data ? activeTasks : "—"} sub={data ? t("collection.days", { count: data.retention_days }) : "—"} tone="amber" />
    </div>

    {response?.error && <p role="alert" className="rounded-lg border border-danger/40 bg-card px-3 py-2 text-sm text-danger">{response.error}</p>}

    {/* Prototype Exact 2-Column Layout: Left Main (Venue Tabs + 2x2 Live Stream Monitor + Heatmap) | Right Sidebar (300px Health + Backfill Queue + Baseline Notes) */}
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
      <div className="min-w-0 space-y-4">
        {/* Venue Tabs + Action Bar */}
        <div className="qx-card flex flex-wrap items-center justify-between gap-2 p-3">
          <div className="flex flex-wrap gap-2">
            {QUANT_SOURCES.map((item) => (
              <button key={item} type="button" onClick={() => setSource(item)}
                className={`min-h-9 rounded-lg border px-4 text-sm font-medium transition ${activeVenue === item ? "qx-pill-active" : "border-hairline bg-control text-ink-secondary hover:bg-raised hover:text-ink"}`}>
                {SOURCES[item]} {qtr("Mainnet", "主网")}
              </button>
            ))}
          </div>
          {data && <CollectionActions key={data.source} data={data} queued={() => refresh((value) => value + 1)} />}
        </div>

        {/* Embedded Live Data Flow Monitor Cards (2-Column Grid with Throughput Bars) */}
        <div className="grid gap-3 md:grid-cols-2">
          {(data?.streams ?? [
            { id: "klines" as const, records: 0, latest: null, age_seconds: null, symbols: [] },
            { id: "flow" as const, records: 0, latest: null, age_seconds: null, symbols: [] },
          ]).map((stream, sIdx) => {
            const fresh = stream.age_seconds != null && stream.age_seconds < 300;
            return (
              <section key={stream.id} className="qx-card p-4 space-y-2.5">
                <div className="flex items-start justify-between gap-2 border-b border-hairline pb-2.5">
                  <div>
                    <h3 className="text-sm font-semibold text-ink">{t(STREAMS[stream.id])}</h3>
                    <span className={`mt-0.5 inline-flex items-center gap-1.5 text-xs ${fresh ? "text-success" : "text-ink-tertiary"}`}>
                      <span className={`inline-block size-2 rounded-full ${fresh ? "bg-success" : "bg-ink-tertiary"}`} />
                      {fresh ? qtr("Live Healthy", "实时正常") : data ? qtr("Awaiting recent tick", "等待最新心跳") : t("factor.loading")}
                    </span>
                  </div>
                  <div className="flex h-8 items-end gap-0.5 opacity-80" aria-hidden="true">
                    {[35, 55, 42, 74, 60, 88, 65, 92, 70, 82].map((h, i) => (
                      <span key={i} className="w-1 rounded-xs" style={{ height: `${h}%`, background: sIdx % 2 === 0 ? "var(--qx-cyan)" : "var(--qx-mint)" }} />
                    ))}
                  </div>
                </div>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs tabular-nums">
                  <div className="flex justify-between gap-2"><dt className="text-ink-tertiary">{t("collection.records")}</dt><dd className="font-mono text-ink">{data ? numeric.format(stream.records) : "—"}</dd></div>
                  <div className="flex justify-between gap-2"><dt className="text-ink-tertiary">{t("collection.observed")}</dt><dd className="font-mono text-ink-secondary">{time(stream.latest)}</dd></div>
                  <div className="flex justify-between gap-2"><dt className="text-ink-tertiary">{t("collection.age")}</dt><dd className="font-mono text-ink-secondary">{stream.age_seconds !== null ? ago.format(-Math.floor(stream.age_seconds / 60), "minute") : "—"}</dd></div>
                  <div className="flex justify-between gap-2"><dt className="text-ink-tertiary">{qtr("Symbols", "品种数")}</dt><dd className="font-mono text-ink">{stream.symbols.length}</dd></div>
                </dl>
              </section>
            );
          })}
        </div>

        {/* Instrument Coverage Heatmap Matrix matching v17_08_data_collection.png */}
        <section className={SECTION}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-ink">{qtr("Instrument Historical Coverage Heatmap", "品种历史覆盖热力图")}</h3>
              <p className="text-xs text-ink-tertiary">{t(minuteStream ? "collection.coverage" : "collection.dailyRecords")}</p>
            </div>
            {data && (
              <select aria-label={t("collection.stream")} className={CONTROL} value={streamId} onChange={(event) => setStreamId(event.target.value as QuantStreamId)}>
                {data.streams.map((stream) => <option value={stream.id} key={stream.id}>{t(STREAMS[stream.id])}</option>)}
              </select>
            )}
          </div>
          {!activeStream || activeStream.symbols.length === 0 ? (
            <p className="py-6 text-center text-xs text-ink-tertiary">{!response ? t("factor.loading") : t("collection.noObservations")}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs tabular-nums border-separate border-spacing-1">
                <thead className="text-ink-secondary">
                  <tr>
                    <th scope="col" className="px-2 py-1.5 text-start">{t("quant.symbol")}</th>
                    {coverageDays.map((day) => <th scope="col" className="whitespace-nowrap px-1.5 py-1.5 text-center font-mono" key={day}>{utcDays.format(day * 1_000)}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {activeStream.symbols.map((symbol) => {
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
                            <td key={day} className={`rounded px-1.5 py-1.5 text-center font-mono ${cellStyle}`}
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
            </div>
          )}
        </section>
      </div>

      {/* Right Sidebar (300px): Storage & Pipeline Health + Backfill Queue + Settings/Timeline */}
      <aside className="space-y-4">
        <section className={SECTION}>
          <h3 className="text-sm font-semibold text-ink">{qtr("Pipeline & Worker Health", "数据管道与存储健康")}</h3>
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
        </section>

        <section className={SECTION}>
          <h3 className="text-sm font-semibold text-ink">{qtr("Backfill Task Queue", "历史补数任务队列")} ({data?.backfill_tasks.length ?? 0})</h3>
          {data?.backfill_tasks.length ? (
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
            <li>{qtr("Real-time WebSocket stream feeds minute bars & order flow.", "实时 WebSocket 流与定时补数自动检测缺口。")}</li>
          </ul>
          {data && (
            <details className="border-t border-hairline pt-2 text-xs">
              <summary className="cursor-pointer font-medium text-accent-text">{qtr("Collection Watchlist & Settings", "管理采集标的与保留周期")}</summary>
              <div className="pt-2"><CollectionSettings key={data.source} data={data} saved={() => refresh((value) => value + 1)} /></div>
            </details>
          )}
          {data && (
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
