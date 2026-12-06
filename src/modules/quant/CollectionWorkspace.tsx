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

  return <section className="mx-auto max-w-7xl space-y-4">
    <QuantPageBanner
      icon={<Database size={20} aria-hidden="true" />}
      title={qtr("Data Collection & Flow Monitor", "数据采集与数据流监控", "數據採集與數據流監控")}
      badge={qtr("Canonical Single Baseline", "单一主网基准")}
      subtitle={qtr(
        "Canonical mainnet market collection, embedded real-time stream monitor, historical coverage matrix, and backfill queue.",
        "统一主库基准行情采集、实时数据流健康监控、品种历史覆盖矩阵与补数任务队列。",
      )}
      actions={
        <>
          <select aria-label={t("quant.venue")} className={CONTROL} value={source ?? data?.source ?? ""} onChange={(event) => setSource(event.target.value as QuantSource)}>
            {!source && !data && <option value="">—</option>}
            {QUANT_SOURCES.map((item) => <option translate="no" value={item} key={item}>{SOURCES[item]}</option>)}
          </select>
          <select aria-label={t("collection.range")} className={CONTROL} value={rangeDays} onChange={(event) => setRangeDays(event.target.value)}>
            {["1", "7", "30"].map((days) => <option key={days} value={days}>{t("collection.days", { count: days })}</option>)}
          </select>
          <button type="button" onClick={() => refresh((value) => value + 1)} className={CONTROL + " inline-flex items-center gap-2 hover:bg-raised"}>
            <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
          </button>
        </>
      }
    />
    {data && (
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <QuantKpiTile label={t("collection.primarySource")} value={SOURCES[data.primary_source]} tone="cyan" />
        <QuantKpiTile label={qtr("Covered Symbols", "覆盖品种")} value={data.selected_symbols.length} sub={data.selected_symbols.slice(0, 3).join(", ") || "—"} tone="mint" />
        <QuantKpiTile label={qtr("Total Records", "采集记录总量")} value={numeric.format(totalRecords)} tone="violet" />
        <QuantKpiTile label={qtr("Data Streams", "实时流通道")} value={data.streams.length} sub={data.stream_worker ? qtr("Stream active", "实时连接") : "—"} tone="cyan" />
        <QuantKpiTile label={qtr("Backfill Queue", "补数任务")} value={activeTasks} sub={t("collection.days", { count: data.retention_days })} tone="amber" />
      </div>
    )}
    {!response && <p role="status" className="text-sm text-ink-secondary">{t("factor.loading")}</p>}
    {response?.error && <p role="alert" className="text-sm text-danger">{response.error}</p>}
    {data && <>
      <dl className="grid gap-2 rounded-xl border border-hairline bg-card p-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
        <div><dt className="text-xs text-ink-secondary">{t("collection.primarySource")}</dt><dd translate="no">{SOURCES[data.primary_source]}</dd></div>
        <div><dt className="text-xs text-ink-secondary">{t("collection.retention")}</dt><dd>{t("collection.days", { count: data.retention_days })}</dd></div>
        <div><dt className="text-xs text-ink-secondary">{t("collection.watchlist")}</dt><dd className="break-words" translate="no">{data.selected_symbols.join(", ") || "—"}</dd></div>
        <div><dt className="text-xs text-ink-secondary">{t("collection.cutoff")}</dt><dd>{time(data.cutoff)}</dd></div>
      </dl>
      <CollectionSettings key={data.source} data={data} saved={() => refresh((value) => value + 1)} />
      <details className={SECTION} open={showTimeline} onToggle={(event) => setShowTimeline(event.currentTarget.open)}>
        <summary className="cursor-pointer font-semibold text-ink">{t("collection.timeline")}</summary>
        {showTimeline && <CollectionTimeline key={data.source} source={data.source} revision={revision} />}
      </details>
      <details className={SECTION}>
        <summary className="cursor-pointer font-semibold text-ink">{t("collection.worker")}</summary>
        {data.worker_heartbeat && <div className="space-y-1 text-sm">
          <p>{t("collection.workerHeartbeat", { time: time(data.worker_heartbeat.observed_at) })}</p>
          {data.worker_heartbeat.error && <p className="text-danger">{t("collection.workerCycleError", { reason: data.worker_heartbeat.error })}</p>}
          {data.backfill_tasks.some((task) => task.status === "running" && !task.operation) && <p>{t("collection.workerBackfill")}</p>}
        </div>}
        {data.stream_worker && <div className="space-y-1 text-sm">
          <p>{t("collection.streamReport", { time: time(data.stream_worker.observed_at) })}</p>
          <p className="break-words" translate="no">{data.stream_worker.subscribed_symbols.join(", ") || "—"}</p>
        </div>}
        {data.worker ? <div className="space-y-1 text-sm">
          <p>{t("collection.workerReport", { time: time(data.worker.observed_at) })}</p>
          <ul className="space-y-1">{data.worker.symbols.map((symbol) => <li key={symbol.symbol}>
            {"error" in symbol ? t("collection.workerSymbolError", { symbol: symbol.symbol, reason: symbol.error }) :
              t("collection.workerBars", { symbol: symbol.symbol, count: symbol.bars_observed })}
            {symbol.asset_error && <p className="text-danger">{t("collection.workerStreamError", { stream: t("collection.asset"), reason: symbol.asset_error })}</p>}
            {symbol.orderbook_error && <p className="text-danger">{t("collection.workerStreamError", { stream: t("collection.orderbook"), reason: symbol.orderbook_error })}</p>}
          </li>)}</ul>
        </div> : <p className="text-sm text-ink-secondary">{t("collection.workerUnknown")}</p>}
      </details>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {data.streams.map((stream) => <section className={SECTION} key={stream.id}>
          <h3 className="font-medium text-ink">{t(STREAMS[stream.id])}</h3>
          <dl className="space-y-1 text-sm">
            <div className="flex justify-between gap-3"><dt className="text-ink-secondary">{t("collection.records")}</dt><dd className="tabular-nums">{numeric.format(stream.records)}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-ink-secondary">{t("collection.observed")}</dt><dd className="tabular-nums">{time(stream.latest)}</dd></div>
            {stream.age_seconds !== null && <div className="flex justify-between gap-3">
              <dt className="text-ink-secondary">{t("collection.age")}</dt>
              <dd className="tabular-nums">{ago.format(-Math.floor(stream.age_seconds / 60), "minute")}</dd>
            </div>}
          </dl>
        </section>)}
      </div>
      {activeStream && <section className={SECTION}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="font-semibold text-ink">{t(minuteStream ? "collection.coverage" : "collection.dailyRecords")}</h3>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("collection.stream")}
            <select className={CONTROL} value={streamId} onChange={(event) => setStreamId(event.target.value as QuantStreamId)}>
              {data.streams.map((stream) => <option value={stream.id} key={stream.id}>{t(STREAMS[stream.id])}</option>)}
            </select>
          </label>
        </div>
        {activeStream.symbols.length === 0 ? <p className="text-sm text-ink-secondary">{t("collection.noObservations")}</p> :
          <div className="overflow-x-auto">
            <table className="w-full text-sm tabular-nums">
              <thead className="border-y border-hairline text-ink-secondary"><tr>
                <th scope="col" className="px-2 py-2 text-start">{t("quant.symbol")}</th>
                {coverageDays.map((day) => <th scope="col" className="whitespace-nowrap px-2 py-2 text-end" key={day}>{utcDays.format(day * 1_000)}</th>)}
              </tr></thead>
              <tbody className="divide-y divide-hairline">{activeStream.symbols.map((symbol) => {
                const counts = new Map(symbol.days.map((day) => [day.day, day.records]));
                return <tr key={symbol.symbol}>
                  <th scope="row" className="whitespace-nowrap px-2 py-2 text-start font-medium" translate="no">{symbol.symbol}</th>
                  {coverageDays.map((day) => {
                    const records = counts.get(day) ?? 0;
                    const expected = (Math.min(day + DAY, data.cutoff) - day) / 60;
                    const ratio = records / expected;
                    return <td key={day} className={"whitespace-nowrap px-2 py-2 text-end " +
                      (records === 0 ? "text-ink-secondary" : minuteStream && ratio < 1 ? "bg-raised text-ink" : "text-ink")}
                      title={minuteStream ? t("collection.minuteCount", { records, expected }) : undefined}>
                      {minuteStream ? percent.format(ratio) : numeric.format(records)}
                    </td>;
                  })}
                </tr>;
              })}</tbody>
            </table>
          </div>}
      </section>}
      <section className={SECTION}>
        <h3 className="font-semibold text-ink">{t("collection.tasks")}</h3>
        <CollectionActions key={data.source} data={data} queued={() => refresh((value) => value + 1)} />
        {!data.backfill_tasks.length ? <p className="text-sm text-ink-secondary">{t("collection.noBackfills")}</p> :
          <div className="overflow-x-auto">
            <table className="w-full text-sm tabular-nums">
              <thead className="border-y border-hairline text-ink-secondary"><tr>
                {(["collection.taskId", "collection.operation", "quant.symbol", "collection.taskState", "collection.progress", "collection.updated"] as const).map((key) =>
                  <th scope="col" className="whitespace-nowrap px-2 py-2 text-start" key={key}>{t(key)}</th>)}
              </tr></thead>
              <tbody className="divide-y divide-hairline">{data.backfill_tasks.map((task) => <tr key={task.id}>
                <th scope="row" className="whitespace-nowrap px-2 py-2 text-start font-medium">{task.id}</th>
                <td className="whitespace-nowrap px-2 py-2">{t(task.operation === "retention" ? "collection.cleanHistory" :
                  task.operation === "recent" ? "collection.collectRecent" : "collection.backfill")}</td>
                <td className="px-2 py-2" translate="no">{task.symbols.join(", ") || "—"}</td>
                <td className="px-2 py-2">
                  {task.start === undefined || task.end === undefined ? <span translate="no">{task.status}</span> :
                    <details>
                      <summary className="cursor-pointer" translate="no">{task.status}</summary>
                      {task.operation === "retention" ?
                        <p>{t("collection.cleanReceipt", { time: time(task.end), count: task.cleaned_tables?.length ?? 0 })}</p> :
                        <p className="whitespace-nowrap">{time(task.start)} – {time(task.end)}</p>}
                      {task.reason && <p translate="no">{task.reason}</p>}
                      {task.current_symbol && <p>{t("collection.currentBackfill", { symbol: task.current_symbol, count: task.current_rows ?? 0 })}</p>}
                      <ul className="space-y-1">{task.results?.map((item) => <li key={item.symbol}>
                        <span translate="no">{item.symbol} · {item.status}</span>
                        {item.missing_minutes !== undefined && " · " + t("collection.missingMinutes", { count: item.missing_minutes })}
                        {item.reason && <span translate="no"> · {item.reason}</span>}
                      </li>)}</ul>
                    </details>}
                </td>
                <td className="px-2 py-2">{percent.format(task.progress / 100)}</td>
                <td className="whitespace-nowrap px-2 py-2">{time(task.updated_at ?? task.created_at)}</td>
              </tr>)}</tbody>
            </table>
          </div>}
      </section>
    </>}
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
