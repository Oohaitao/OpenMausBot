import { useState } from "react";
import { Globe2, RefreshCw, Play, CheckCircle2, Clock } from "lucide-react";
import type { QuantMacroRead, QuantMacroSchedule, QuantNewsArticle, QuantNewsMarketContext, QuantPageResult } from "../../../shared/quant-news-signals";
import type { QuantAccount, QuantInstrumentCatalog } from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { useQuantMarket } from "./location";
import { QuantPageBanner, QuantPagination } from "./quant-ui";

const ARTICLES = ["items"] as const;
const MACRO = ["items", "factors"] as const;
const ACCOUNTS = ["accounts"] as const;
const INSTRUMENTS = ["instruments"] as const;
const NO_LISTS = [] as const;
const CONTROL = "min-h-8 rounded-lg border border-hairline bg-control px-2.5 text-xs text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60";
const LABEL = "flex min-w-0 flex-col gap-1 text-xs text-ink-secondary";
const CARD = "qx-card space-y-2.5 p-3.5";
type MacroJob = { id?: string; digest_id?: string | null; state: string; reason?: string; error_code?: string | null; created_at?: string };
type Translate = (en: string, zh: string, tw: string) => string;

function urlForArticle(value?: string) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
  return undefined;
}

function objectFields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function displayText(value: unknown) {
  return typeof value === "string" ? value : "";
}

function ScheduleForm({ account, schedule, tr, date, refresh }: {
  account: number;
  schedule: QuantMacroSchedule | null;
  tr: Translate;
  date: Intl.DateTimeFormat;
  refresh: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  return <form className="space-y-3" onSubmit={async (event) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const domains = String(fields.get("domains") ?? "").split(/[\s,，]+/).filter(Boolean);
    setBusy(true);
    setFeedback("");
    try {
      await api("/api/quant/news/macro-schedule", { method: "POST", body: JSON.stringify({
        account_id: account, expected_revision: schedule?.revision ?? 0, enabled: fields.has("enabled"),
        interval_hours: Number(fields.get("interval")), source_domains: domains,
      }) });
      refresh();
    } catch (error) {
      setFeedback(error instanceof ApiError ? error.message : t("quant.unavailable"));
    } finally { setBusy(false); }
  }}>
    <label className={LABEL}>{tr("Scan Interval (Hours)", "宏观扫描周期", "宏觀掃描週期")}
      <select className={CONTROL} name="interval" defaultValue={String(schedule?.interval_hours ?? 12)}>
        {[1, 4, 6, 12, 24].map((value) => <option key={value} value={value}>{value}h</option>)}
      </select>
    </label>
    <label className={LABEL}>{tr("Source Domain Allowlist", "来源域名白名单", "來源網域白名單")}
      <input className={CONTROL} name="domains" defaultValue={(schedule?.source_domains ?? []).join(", ")}
        placeholder={tr("Leave blank to use collected sources", "留空使用已采集来源", "留空使用已採集來源")} />
    </label>
    <label className="flex items-center gap-2 text-xs text-ink-secondary">
      <input type="checkbox" name="enabled" defaultChecked={schedule?.enabled ?? false} />
      {tr("Enable automatic schedule", "启用自动定时扫描", "啟用自動定時掃描")}
    </label>
    <button type="submit" className="qx-pill-active min-h-10 w-full rounded-lg border px-3 text-sm font-medium disabled:opacity-60" disabled={busy}>
      {tr("Save & Enable Schedule", "保存并启用调度", "儲存並啟用排程")}
    </button>
    <p className="text-xs text-ink-tertiary">
      {tr("Next run", "下次运行", "下次執行")}: {schedule?.next_run_at ? date.format(schedule.next_run_at * 1000) : "—"}
    </p>
    {feedback && <p role="alert" className="text-xs text-danger">{feedback}</p>}
  </form>;
}

export function MacroWorkspace() {
  const marketScope = useQuantMarket();
  const equity = marketScope === "US_EQUITY";
  const [accountId, setAccountId] = useState("");
  const [instrumentId, setInstrumentId] = useState("");
  const [symbol, setSymbol] = useState("");
  const [sentiment, setSentiment] = useState("");
  const [hours, setHours] = useState("24");
  const [venue, setVenue] = useState<"binance" | "hyperliquid">("hyperliquid");
  const [selectedDigestId, setSelectedDigestId] = useState("");
  const [macroView, setMacroView] = useState<"command" | "history">("command");
  const [eventPage, setEventPage] = useState(0);
  const [eventPageSize, setEventPageSize] = useState(5);
  const [digestPage, setDigestPage] = useState(0);
  const [digestPageSize, setDigestPageSize] = useState(10);
  const [page, setPage] = useState(0);
  const [newsPageSize, setNewsPageSize] = useState(10);
  const [revision, refresh] = useState(0);
  const [queueing, setQueueing] = useState(false);
  const [queueError, setQueueError] = useState("");
  const [queueNotice, setQueueNotice] = useState("");
  const [queueReceipt, setQueueReceipt] = useState<{ account: number; job: MacroJob }>();
  const [eqStartDate, setEqStartDate] = useState(() => new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10));
  const [eqEndDate, setEqEndDate] = useState(() => new Date().toISOString().slice(0, 10));
  const locale = intlLocale();
  const language = locale.toLowerCase();
  const tr: Translate = (en, zh, tw) => language.startsWith("zh")
    ? language.includes("tw") || language.includes("hant") ? tw : zh : en;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
  const number = new Intl.NumberFormat(locale);
  const normalizedSymbol = symbol.trim().toUpperCase();
  const validSymbol = normalizedSymbol === "" || /^[A-Z0-9][A-Z0-9:._/-]{0,19}$/.test(normalizedSymbol);
  const query = new URLSearchParams({ hours, limit: String(newsPageSize), offset: String(page * newsPageSize) });
  if (normalizedSymbol) query.set("symbol", normalizedSymbol);
  if (sentiment) query.set("sentiment", sentiment);
  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>(`/api/quant/accounts?market_type=${marketScope}`, revision, ACCOUNTS);
  const account = accounts?.data?.accounts.find((item) => String(item.id) === accountId) ?? accounts?.data?.accounts[0];
  const eqCatalog = useQuantQuery<QuantInstrumentCatalog>(
    equity ? "/api/quant/market/instruments?market_type=US_EQUITY" : null, revision, INSTRUMENTS,
  );
  const eqInstruments = eqCatalog?.data?.instruments ?? [];
  const defaultEqInstrument = eqInstruments.find((item) => item.instrument_type !== "EQUITY_REFERENCE" && item.research_eligible === true && Boolean(item.baseline))
    ?? eqInstruments.find((item) => item.instrument_type !== "EQUITY_REFERENCE" && Boolean(item.baseline))
    ?? eqInstruments[0];
  const eqInstrument = eqInstruments.find((item) => item.instrument_id === instrumentId) ?? defaultEqInstrument;
  const eqReady = Boolean(equity && account && eqInstrument);
  const eqStartSec = String(Math.floor(Date.parse(eqStartDate + "T00:00:00Z") / 1_000) || Math.floor(Date.now() / 1_000) - 30 * 86400);
  const eqEndSec = String(Math.floor(Date.parse(eqEndDate + "T23:59:59Z") / 1_000) || Math.floor(Date.now() / 1_000));

  const eqSecQuery = useQuantQuery<{ items: Record<string, unknown>[]; reason?: string | null }>(
    eqReady ? "/api/quant/news/equity-sec?" + new URLSearchParams({
      account_id: String(account!.id), instrument_id: eqInstrument!.instrument_id,
      start: eqStartSec, end: eqEndSec, limit: "50", offset: "0",
    }) : null, revision, ARTICLES,
  );
  const eqEventsQuery = useQuantQuery<Record<string, unknown>>(
    eqReady ? "/api/quant/news/equity-events?" + new URLSearchParams({
      account_id: String(account!.id), instrument_id: eqInstrument!.instrument_id,
      start: eqStartSec, end: eqEndSec, limit: "50", offset: "0",
    }) : null, revision, NO_LISTS,
  );
  const eqCorpQuery = useQuantQuery<{ items: Record<string, unknown>[]; coverage?: Record<string, unknown> | null; reason?: string | null }>(
    eqReady ? "/api/quant/news/equity-corporate-actions?" + new URLSearchParams({
      account_id: String(account!.id), instrument_id: eqInstrument!.instrument_id,
      start_date: eqStartDate, end_date: eqEndDate, limit: "50", offset: "0",
    }) : null, revision, ARTICLES,
  );

  const feed = useQuantQuery<QuantPageResult<QuantNewsArticle>>(!equity && validSymbol ? "/api/quant/news?" + query : null, revision, ARTICLES);
  const macroQuery = new URLSearchParams({ limit: "10" });
  if (account) macroQuery.set("account_id", String(account.id));
  if (normalizedSymbol) macroQuery.set("symbol", normalizedSymbol);
  const macro = useQuantQuery<QuantMacroRead>(!equity && account && validSymbol ? "/api/quant/news/macro?" + macroQuery : null, revision, MACRO);
  const jobs = useQuantQuery<{ items: MacroJob[] }>(!equity && account
    ? "/api/quant/news/macro-jobs?" + new URLSearchParams({ account_id: String(account.id) }) : null, revision, ARTICLES, 10_000);
  const schedule = useQuantQuery<{ schedule: QuantMacroSchedule | null }>(!equity && account
    ? "/api/quant/news/macro-schedule?" + new URLSearchParams({ account_id: String(account.id) }) : null, revision, NO_LISTS, 60_000);
  const market = useQuantQuery<QuantNewsMarketContext>(!equity && normalizedSymbol && validSymbol
    ? "/api/quant/news/market-context?" + new URLSearchParams({ symbol: normalizedSymbol, source: venue, hours }) : null,
    revision, ARTICLES);
  const receipt = queueReceipt?.account === account?.id ? queueReceipt?.job : undefined;
  const latestJob = jobs?.data?.items.find((item) => item.id === receipt?.id) ?? receipt ?? jobs?.data?.items[0];
  const sentimentLabels: Record<string, string> = {
    bullish: tr("Bullish", "利多", "利多"),
    bearish: tr("Bearish", "利空", "利空"),
    neutral: tr("Neutral", "中性", "中性"),
  };
  const jobLabels: Record<string, string> = {
    REQUESTED: tr("Queued", "已排队", "已排隊"),
    RUNNING: tr("Running", "正在运行", "執行中"),
    COMPLETED: tr("Published", "已发布", "已發佈"),
    FAILED: tr("Failed", "运行失败", "執行失敗"),
  };

  async function queue(retryJobId?: string) {
    if (!account) return;
    setQueueing(true);
    setQueueError("");
    setQueueNotice("");
    try {
      const job = await api<MacroJob>("/api/quant/news/macro", {
        method: "POST", body: JSON.stringify({ account_id: account.id, hours: Number(hours), retry_job_id: retryJobId }),
      });
      if (job.state === "UNAVAILABLE") setQueueError(job.reason ?? t("quant.unavailable"));
      else {
        setQueueReceipt({ account: account.id, job });
        refresh((value) => value + 1);
      }
    } catch (failure) {
      setQueueError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally { setQueueing(false); }
  }

  async function collectEquity(kind: "sec" | "corporate-actions") {
    if (!account || !eqInstrument) return;
    setQueueing(true);
    setQueueError("");
    setQueueNotice("");
    try {
      const path = kind === "sec" ? "/api/quant/news/equity-sec/collect" : "/api/quant/news/equity-corporate-actions/collect";
      const body = kind === "sec"
        ? { account_id: account.id, instrument_id: eqInstrument.instrument_id, start: Number(eqStartSec), end: Number(eqEndSec) }
        : { account_id: account.id, instrument_id: eqInstrument.instrument_id, start_date: eqStartDate, end_date: eqEndDate };
      const reply = await api<Record<string, unknown>>(path, { method: "POST", body: JSON.stringify(body), timeoutMs: 40_000 });
      setQueueNotice(`${kind}: ${JSON.stringify(reply)}`);
      refresh((value) => value + 1);
    } catch (failure) {
      setQueueError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally { setQueueing(false); }
  }

  const eqSecItems = eqSecQuery?.data?.items ?? [];
  const eqCorpItems = eqCorpQuery?.data?.items ?? [];
  const eqSharedEvents = (() => {
    const raw = eqEventsQuery?.data;
    if (!raw) return [] as Record<string, unknown>[];
    if (Array.isArray(raw.items)) return raw.items.map(objectFields);
    if (Array.isArray(raw.events)) return raw.events.map(objectFields);
    return [] as Record<string, unknown>[];
  })();
  const eqTimelineEvents: Record<string, unknown>[] = [
    ...eqSharedEvents.map((item) => ({
      category: displayText(item.category) || "MACRO",
      severity: displayText(item.severity) || "",
      title: displayText(item.title) || displayText(item.event_type) || displayText(item.headline) || JSON.stringify(item).slice(0, 80),
      summary: displayText(item.summary) || displayText(item.description) || "",
    })),
    ...eqSecItems.slice(0, 6).map((item) => ({
      category: displayText(item.form) || "SEC",
      severity: "",
      title: `${displayText(item.form) || "Filing"} · ${displayText(item.title) || displayText(item.accession_number) || eqInstrument?.venue_symbol || "SEC"}`,
      summary: displayText(item.description) || displayText(item.filing_date) || "",
    })),
    ...eqCorpItems.slice(0, 4).map((item) => ({
      category: displayText(item.action_type) || "CORP",
      severity: "",
      title: `${displayText(item.action_type) || tr("Corporate Action", "公司行为", "公司行為")} · ${displayText(item.ex_date) || displayText(item.effective_date) || ""}`,
      summary: displayText(item.description) || JSON.stringify(item).slice(0, 120),
    })),
  ];

  const digests = macro?.data?.items ?? [];
  const activeDigest = digests.find((d) => String(d.id) === selectedDigestId) ?? digests[0];
  const summaryObj = activeDigest ? objectFields(activeDigest.summary) : {};
  const narrative = equity
    ? (eqSecItems.length || eqCorpItems.length || eqSharedEvents.length
      ? `${eqInstrument?.venue_symbol ?? "US_EQUITY"} (${eqStartDate} – ${eqEndDate}): ${eqSecItems.length} ${tr("SEC filings", "份 SEC 公告", "份 SEC 公告")}, ${eqCorpItems.length} ${tr("corporate actions", "条公司行为", "條公司行為")}, ${eqSharedEvents.length} ${tr("shared macro events", "条共享宏观事件", "條共享宏觀事件")}.`
      : "")
    : (activeDigest ? (displayText(summaryObj.summary) || displayText(activeDigest.summary)) : "");
  const outlook = equity
    ? (eqCorpQuery?.data?.reason || eqSecQuery?.data?.reason || (eqCorpQuery?.data?.coverage ? JSON.stringify(eqCorpQuery.data.coverage) : ""))
    : displayText(summaryObj.risk_outlook);
  const uncertainty = equity
    ? (eqSecQuery?.data?.reason ? [eqSecQuery.data.reason] : [])
    : (Array.isArray(summaryObj.uncertainty) ? summaryObj.uncertainty.filter((e): e is string => typeof e === "string") : []);
  const events = equity ? eqTimelineEvents : (Array.isArray(summaryObj.events) ? summaryObj.events.map(objectFields) : []);
  const factsMap = new Map((activeDigest?.facts ?? []).map((f) => [String(f.id), f]));
  const domainsCount = equity ? (eqSecItems.length > 0 ? 1 : 0) + (eqCorpItems.length > 0 ? 1 : 0) + (eqSharedEvents.length > 0 ? 1 : 0)
    : new Set((feed?.data?.items ?? []).map((a) => a.source_domain).filter(Boolean)).size;
  const newsCount = equity ? eqSecItems.length + eqSharedEvents.length : (feed?.data?.items.length ?? 0);
  const factorCount = equity ? eqCorpItems.length : (macro?.data?.factors.length ?? 0);
  const jobItems = jobs?.data?.items ?? [];

  const safeEventPage = Math.min(eventPage, Math.max(0, Math.ceil(events.length / eventPageSize) - 1));
  const pagedEvents = events.slice(safeEventPage * eventPageSize, (safeEventPage + 1) * eventPageSize);
  const safeDigestPage = Math.min(digestPage, Math.max(0, Math.ceil(digests.length / digestPageSize) - 1));
  const pagedDigests = digests.slice(safeDigestPage * digestPageSize, (safeDigestPage + 1) * digestPageSize);

  return (
    <section className="qx-page qx-page-fit">
      <QuantPageBanner
        icon={<Globe2 size={18} aria-hidden="true" />}
        title={tr("Macro Intelligence · Macro News Agent", "宏观情报中心 · Macro News Agent", "宏觀情報中心 · Macro News Agent")}
        badge={equity
          ? tr("US Equity · SEC & Macro", "美股代币 · 公告与宏观", "美股代幣 · 公告與宏觀")
          : schedule?.data?.schedule?.enabled ? tr("Schedule Active", "调度运行中", "排程執行中") : tr("Standby", "按需扫描", "按需掃描")}
        subtitle={equity
          ? tr(
            "Unified three-column macro & issuer intelligence desk: SEC EDGAR filings, corporate actions, shared macro events, and GBrain sync.",
            "统一三栏宏观与发行人情报中心：SEC 财报公告、公司行为、共享宏观事件、五步情报流水线与 GBrain 同步。",
            "統一三欄宏觀與發行人情報中心：SEC 財報公告、公司行為、共享宏觀事件與 GBrain 同步。",
          )
          : tr(
            "Three-column macro command desk: schedule & stance, structured event timeline, 4-quadrant summary, and GBrain write receipts.",
            "宏观扫描调度、事件时间线、四象限结构化摘要、五步情报流水线与 GBrain 记忆写入回执。",
            "宏觀掃描排程、事件時間線、四象限結構化摘要與 GBrain 記憶寫入回執。",
          )}
        actions={
          <>
            <div role="tablist" aria-label={tr("Macro views", "宏观视图切换", "宏觀檢視切換")} className="inline-flex rounded-lg border border-hairline bg-control p-0.5 text-xs">
              <button type="button" role="tab" aria-selected={macroView === "command"} onClick={() => setMacroView("command")}
                className={`rounded-md px-2.5 py-1 font-medium transition ${macroView === "command" ? "qx-pill-active" : "text-ink-secondary hover:text-ink"}`}>
                {tr("Command Desk", "情报指挥台", "情報指揮台")}
              </button>
              <button type="button" role="tab" aria-selected={macroView === "history"} onClick={() => setMacroView("history")}
                className={`rounded-md px-2.5 py-1 font-medium transition ${macroView === "history" ? "qx-pill-active" : "text-ink-secondary hover:text-ink"}`}>
                {tr("History & News Feed", "历史版本与新闻流", "歷史版本與新聞流")}
              </button>
            </div>
            <select aria-label={t("quant.account")} className={CONTROL} value={account?.id ?? ""}
              disabled={!account || queueing} onChange={(event) => { setAccountId(event.target.value); setQueueError(""); }}>
              {!account && <option value="">—</option>}
              {accounts?.data?.accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
            {equity && (
              <select aria-label={t("quant.symbol")} className={CONTROL} value={eqInstrument?.instrument_id ?? ""} disabled={!eqInstrument}
                onChange={(event) => setInstrumentId(event.target.value)}>
                {!eqInstrument && <option value="">—</option>}
                {eqInstruments.map((item) => (
                  <option key={item.instrument_id} value={item.instrument_id} translate="no">
                    {item.venue_symbol} · {item.venue}{item.research_eligible ? " ★" : ""}
                  </option>
                ))}
              </select>
            )}
            <button type="button" className={`${CONTROL} inline-flex items-center gap-1.5 hover:bg-raised`} onClick={() => refresh(revision + 1)}>
              <RefreshCw size={13} aria-hidden="true" />{tr("Refresh", "刷新", "重新整理")}
            </button>
          </>
        }
      />

      {(queueError || jobs?.error || macro?.error || accounts?.error || schedule?.error || eqSecQuery?.error || eqEventsQuery?.error || eqCorpQuery?.error) && (
        <p role="alert" className="shrink-0 rounded-lg border border-danger/40 bg-card px-3 py-1.5 text-xs text-danger">
          {queueError || jobs?.error || macro?.error || accounts?.error || schedule?.error || eqSecQuery?.error || eqEventsQuery?.error || eqCorpQuery?.error}
        </p>
      )}
      {queueNotice && <p role="status" className="shrink-0 break-words rounded-lg border border-hairline bg-card px-3 py-1.5 text-xs text-ink">{queueNotice}</p>}

      {macroView === "command" ? (
      <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[clamp(235px,18cqw,320px)_minmax(0,1fr)_clamp(245px,19cqw,340px)]">
        {/* Left Column: Schedule & Source Config + Scrollable Current Macro Stance */}
        <aside className="flex min-h-0 flex-col gap-3">
          <section className={`${CARD} shrink-0`}>
            <h3 className="text-sm font-semibold text-ink">{tr("Schedule & Sources", "调度与来源配置", "排程與來源設定")}</h3>
            {equity ? (
              <div className="space-y-2.5">
                <label className={LABEL}>{tr("Start Date", "起始日期", "起始日期")}
                  <input type="date" className={CONTROL} value={eqStartDate} onChange={(event) => setEqStartDate(event.target.value)} />
                </label>
                <label className={LABEL}>{tr("End Date", "结束日期", "結束日期")}
                  <input type="date" className={CONTROL} value={eqEndDate} onChange={(event) => setEqEndDate(event.target.value)} />
                </label>
                <button type="button" className="qx-pill-active min-h-9 w-full rounded-lg border px-3 text-xs font-medium disabled:opacity-60"
                  disabled={queueing || !eqReady} onClick={() => void collectEquity("sec")}>
                  {tr("Collect SEC EDGAR", "采集 SEC 公告/财报", "採集 SEC 公告/財報")}
                </button>
                <button type="button" className={`${CONTROL} w-full hover:bg-raised`}
                  disabled={queueing || !eqReady} onClick={() => void collectEquity("corporate-actions")}>
                  {tr("Collect Corporate Actions", "采集公司行为", "採集公司行為")}
                </button>
              </div>
            ) : (
              <>
                {account && schedule?.data ? (
                  <ScheduleForm
                    key={account.id + ":" + (schedule.data.schedule?.revision ?? 0)}
                    account={account.id}
                    schedule={schedule.data.schedule}
                    tr={tr}
                    date={date}
                    refresh={() => refresh((v) => v + 1)}
                  />
                ) : (
                  <p className="text-xs text-ink-secondary">{accounts?.data?.accounts.length === 0 ? t("quant.noAccounts") : t("factor.loading")}</p>
                )}
                {account && (
                  <div className="flex flex-col gap-1.5 border-t border-hairline pt-2">
                    <button type="button" className={`${CONTROL} inline-flex w-full items-center justify-center gap-1.5 hover:bg-raised`}
                      onClick={() => void queue()} disabled={queueing || latestJob?.state === "REQUESTED" || latestJob?.state === "RUNNING"}>
                      <Play size={12} aria-hidden="true" />
                      {queueing ? tr("Submitting…", "正在提交…", "正在提交…") : tr("Run Macro Scan Now", "立即扫描", "立即掃描")}
                    </button>
                    {latestJob?.state === "FAILED" && latestJob.id && (
                      <button type="button" className={`${CONTROL} w-full hover:bg-raised`} disabled={queueing} onClick={() => void queue(latestJob.id)}>
                        {tr("Retry Failed Task", "重试失败任务", "重試失敗任務")}
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </section>

          <section className="qx-card flex min-h-0 flex-1 flex-col overflow-hidden p-3.5">
            <div className="shrink-0 flex items-center justify-between gap-2 pb-2">
              <h3 className="text-sm font-semibold text-ink">{tr("Latest Macro Stance", "当前宏观定调", "目前宏觀定調")}</h3>
              {activeDigest && <span className="rounded border border-success/40 bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success">{tr("Published", "已发布", "已發佈")}</span>}
            </div>
            <div className="min-h-0 flex-1 overflow-auto pe-1">
              {narrative ? (
                <p className="text-xs leading-relaxed text-ink-secondary">{narrative}</p>
              ) : (
                <p className="text-xs text-ink-tertiary">{tr("No published macro digest yet. Run a scan to generate structured macro evidence.", "尚无已发布宏观摘要，发起扫描后将按真实来源生成定调。", "尚無已發佈宏觀摘要。")}</p>
              )}
            </div>
          </section>
        </aside>

        {/* Center Column: Scrollable/Paginated Event Timeline + Compact 2x2 Summary + 5-Step Pipeline */}
        <div className="flex min-h-0 min-w-0 flex-col gap-3">
          {/* Card 1: Macro Event Timeline (Paginated + Internal Scroll) */}
          <section className="qx-card flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3.5 py-2.5">
              <h3 className="text-sm font-semibold text-ink">{tr("Macro Event Timeline", "宏观事件时间线", "宏觀事件時間線")} ({events.length})</h3>
              <div className="flex flex-wrap items-center gap-2">
                {digests.length > 0 && (
                  <select aria-label={tr("Digest version", "摘要版本", "摘要版本")} className="min-h-7 rounded-md border border-hairline bg-control px-2 text-xs text-ink"
                    value={activeDigest ? String(activeDigest.id) : ""} onChange={(e) => { setSelectedDigestId(e.target.value); setEventPage(0); }}>
                    {digests.map((d, idx) => (
                      <option key={d.id} value={String(d.id)}>
                        v{digests.length - idx} · {date.format(d.available_at * 1000)} ({d.facts.length} {tr("sources", "条来源", "條來源")})
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-auto px-3.5">
              {pagedEvents.length > 0 ? (
                <ul className="divide-y divide-hairline text-xs">
                  {pagedEvents.map((event, idx) => (
                    <li key={safeEventPage * eventPageSize + idx} className="space-y-1 py-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {displayText(event.severity) && (
                          <span className="rounded border border-danger/45 bg-danger/15 px-1.5 py-0.5 text-[10px] font-medium text-danger">{displayText(event.severity)}</span>
                        )}
                        {displayText(event.category) && (
                          <span className="rounded border border-accent-border/45 bg-raised px-1.5 py-0.5 text-[10px] font-medium text-accent-text">{displayText(event.category)}</span>
                        )}
                        <strong className="text-xs font-semibold text-ink">{displayText(event.title)}</strong>
                      </div>
                      {displayText(event.summary) && <p className="line-clamp-2 text-ink-secondary">{displayText(event.summary)}</p>}
                      {Array.isArray(event.source_ids) && event.source_ids.length > 0 && (
                        <div className="flex flex-wrap gap-2 text-[11px] text-accent-text">
                          {[...new Set(event.source_ids.map(String))].slice(0, 4).map((id) => {
                            const fact = factsMap.get(id);
                            const href = urlForArticle(fact?.url);
                            return fact ? (href ? <a key={id} href={href} target="_blank" rel="noreferrer" className="underline">{fact.source ?? fact.title ?? id}</a> : <span key={id}>{fact.source ?? fact.title ?? id}</span>) : null;
                          })}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="py-6 text-center text-xs text-ink-tertiary">
                  {account && !macro ? t("factor.loading") : tr("No structured macro events in the selected digest yet.", "当前主库尚无已发布宏观事件，扫描发布后将按真实来源时间展示。", "目前尚無已發佈宏觀事件。")}
                </p>
              )}
            </div>
            {events.length > 0 && (
              <QuantPagination
                page={safeEventPage}
                pageSize={eventPageSize}
                total={events.length}
                pageSizes={[5, 10, 20]}
                onPageChange={setEventPage}
                onPageSizeChange={(next) => { setEventPageSize(next); setEventPage(0); }}
              />
            )}
          </section>

          {/* Card 2: Compact 2x2 Quadrant Structured Macro Summary */}
          <section className="qx-card shrink-0 space-y-2 p-3">
            <h3 className="text-xs font-semibold text-ink">{tr("Structured Macro Summary", "结构化宏观摘要", "結構化宏觀摘要")}</h3>
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="max-h-24 overflow-auto rounded-lg border border-accent/40 bg-control p-2.5">
                <h4 className="text-[11px] font-semibold text-accent-text">{tr("Macro Conclusion", "宏观结论", "宏觀結論")}</h4>
                <p className="mt-1 text-xs leading-snug text-ink-secondary">{narrative || tr("Awaiting published digest", "尚无已发布宏观结论", "尚無已發佈宏觀結論")}</p>
              </div>
              <div className="max-h-24 overflow-auto rounded-lg border border-warning/40 bg-control p-2.5">
                <h4 className="text-[11px] font-semibold text-warning">{tr("Risk Outlook", "风险展望", "風險展望")}</h4>
                <p className="mt-1 text-xs leading-snug text-ink-secondary">{outlook || tr("No risk outlook recorded", "尚无风险展望", "尚無風險展望")}</p>
              </div>
              <div className="max-h-20 overflow-auto rounded-lg border border-hairline bg-control p-2.5">
                <h4 className="text-[11px] font-semibold text-ink">{tr("Uncertainty Factors", "不确定性因素", "不確定性因素")}</h4>
                {uncertainty.length > 0 ? (
                  <ul className="mt-1 list-disc space-y-0.5 ps-4 text-xs text-ink-secondary">
                    {uncertainty.map((item, i) => <li key={i}>{item}</li>)}
                  </ul>
                ) : (
                  <p className="mt-1 text-xs text-ink-tertiary">{tr("No uncertainty records", "尚无不确定性记录", "尚無不確定性記錄")}</p>
                )}
              </div>
              <div className="max-h-20 overflow-auto rounded-lg border border-success/40 bg-control p-2.5">
                <h4 className="text-[11px] font-semibold text-success">{tr("Sources & Citations", "来源与引用证据", "來源與引用證據")}</h4>
                <p className="mt-1 text-xs text-ink-secondary">
                  {activeDigest
                    ? `${activeDigest.facts.length} ${tr("verified source facts", "条已引用来源事实", "條已引用來源事實")} · ${date.format(activeDigest.available_at * 1000)}`
                    : tr("No source citations yet", "尚无来源证据", "尚無來源證據")}
                </p>
              </div>
            </div>
          </section>

          {/* Card 3: 5-Step Processing Pipeline */}
          <section className="qx-card shrink-0 space-y-2 p-3">
            <h3 className="text-xs font-semibold text-ink">{tr("Macro Intelligence Pipeline", "宏观情报处理流程", "宏觀情報處理流程")}</h3>
            <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-5">
              {[
                [tr("1. Collection", "1. 新闻采集", "1. 新聞採集"), `${newsCount} ${tr("items", "条", "條")}`],
                [tr("2. Analysis", "2. 模型分析", "2. 模型分析"), latestJob ? (jobLabels[latestJob.state] ?? latestJob.state) : tr("Standby", "待命", "待命")],
                [tr("3. Publish", "3. 摘要发布", "3. 摘要發佈"), `${digests.length} ${tr("versions", "版", "版")}`],
                [tr("4. GBrain", "4. GBrain 写入", "4. GBrain 寫入"), `${factorCount} ${tr("factors", "因子", "因子")}`],
                [tr("5. Research", "5. 研究输入", "5. 研究輸入"), digests.length > 0 ? tr("Ready", "策略可用", "策略可用") : tr("Waiting", "等待摘要", "等待摘要")],
              ].map(([step, stat]) => (
                <div key={step} className="rounded-lg border border-accent-border/35 bg-control px-2 py-1.5 text-center">
                  <span className="block truncate font-medium text-ink">{step}</span>
                  <span className="block truncate text-[11px] text-accent-text">{stat}</span>
                </div>
              ))}
            </div>
          </section>
        </div>

        {/* Right Column: Run Summary + Recent Scan Tasks + GBrain Write Receipts */}
        <aside className="flex min-h-0 flex-col gap-3">
          <section className={`${CARD} shrink-0`}>
            <h3 className="text-sm font-semibold text-ink">{tr("Intelligence Run Summary", "情报运行概要", "情報運行概要")}</h3>
            <dl className="divide-y divide-hairline text-xs tabular-nums">
              <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">{tr("Latest Digest", "最新摘要", "最新摘要")}</dt><dd className="font-semibold text-accent-text">{digests.length > 0 ? `v${digests.length}` : "—"}</dd></div>
              <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">{tr("Digest Sources", "摘要来源", "摘要來源")}</dt><dd className="font-semibold text-ink">{activeDigest?.facts.length ?? 0}</dd></div>
              <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">{tr("Source Domains", "来源域名", "來源網域")}</dt><dd className="font-semibold text-ink">{domainsCount}</dd></div>
              <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">{tr("Scan Tasks", "扫描任务", "掃描任務")}</dt><dd className="font-semibold text-ink">{jobItems.length}</dd></div>
              <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">{tr("News Factors", "新闻因子", "新聞因子")}</dt><dd className="font-semibold text-success">{factorCount}</dd></div>
            </dl>
          </section>

          <section className={`${CARD} shrink-0`}>
            <h3 className="text-sm font-semibold text-ink">{tr("Recent Scan Tasks", "最近扫描任务", "最近掃描任務")}</h3>
            {jobItems.length > 0 ? (
              <ul className="space-y-1.5 text-xs">
                {jobItems.slice(0, 4).map((job, idx) => (
                  <li key={job.id ?? idx} className="flex items-center justify-between gap-2 rounded-lg border border-hairline bg-control px-2.5 py-1.5">
                    <span className="flex items-center gap-1.5 truncate text-ink-secondary">
                      <Clock size={12} aria-hidden="true" />
                      {job.created_at ? date.format(new Date(job.created_at)) : (job.id ?? "—")}
                    </span>
                    <span className="shrink-0 rounded border border-hairline bg-raised px-1.5 py-0.5 text-[10px] font-medium text-ink">
                      {jobLabels[job.state] ?? job.state}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-ink-tertiary">{tr("No macro scan jobs yet.", "暂无宏观扫描任务。", "暫無宏觀掃描任務。")}</p>
            )}
          </section>

          <section className="qx-card flex min-h-0 flex-1 flex-col overflow-hidden p-3.5">
            <h3 className="shrink-0 pb-2 text-sm font-semibold text-ink">{tr("GBrain Write Receipts", "GBrain 写入回执", "GBrain 寫入回執")}</h3>
            <div className="min-h-0 flex-1 overflow-auto pe-1">
              {macro?.data?.factors.length ? (
                <ul className="space-y-1.5 text-xs">
                  {macro.data.factors.map((factor) => (
                    <li key={factor.name} className="flex items-center justify-between gap-2 rounded-lg border border-hairline bg-control px-2.5 py-1.5">
                      <span className="flex items-center gap-1.5 truncate text-ink" translate="no">
                        <CheckCircle2 size={12} className="shrink-0 text-success" aria-hidden="true" />
                        {factor.name}
                      </span>
                      <span className="font-mono text-accent-text tabular-nums">{number.format(factor.value)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-ink-tertiary">{tr("No GBrain write receipts recorded yet.", "暂无写入回执，发布摘要后自动同步。", "暫無寫入回執。")}</p>
              )}
            </div>
          </section>
        </aside>
      </div>
      ) : (
      /* Full-Viewport History & Source Tracking Tab (Paginated 2-Column Split) */
      <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-2">
        <section className="qx-card flex min-h-0 flex-col overflow-hidden">
          <div className="shrink-0 border-b border-hairline px-3.5 py-2.5">
            <h3 className="text-sm font-semibold text-ink">
              {equity ? tr("Corporate Actions (NY Date)", "公司行为历史记录（纽约交易日）", "公司行為歷史記錄") : tr("Digest History Versions", "摘要历史版本", "摘要歷史版本")}
            </h3>
          </div>
          <div className="min-h-0 flex-1 overflow-auto p-3.5">
            {equity ? (
              eqCorpItems.length > 0 ? (
                <pre className="whitespace-pre-wrap break-words rounded-lg border border-hairline bg-control p-2.5 text-xs text-ink-secondary">
                  {JSON.stringify(eqCorpItems.slice(0, 20), null, 2)}
                </pre>
              ) : (
                <p className="text-xs text-ink-tertiary">{eqReady && !eqCorpQuery ? t("factor.loading") : tr("No corporate action records in this range.", "所选窗口暂无公司行为记录。", "所選視窗暫無公司行為記錄。")}</p>
              )
            ) : pagedDigests.length > 0 ? (
              <table className="w-full text-start text-xs">
                <thead className="sticky top-0 bg-card border-b border-hairline text-ink-secondary">
                  <tr>
                    <th className="py-2 pe-3 text-start">{tr("Version", "版本", "版本")}</th>
                    <th className="py-2 pe-3 text-start">{tr("Published At", "发布时间", "發佈時間")}</th>
                    <th className="py-2 pe-3 text-start">{tr("Sources", "来源数", "來源數")}</th>
                    <th className="py-2 text-start">{tr("Action", "操作", "操作")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-hairline">
                  {pagedDigests.map((item, idx) => (
                    <tr key={item.id} className={activeDigest?.id === item.id ? "bg-raised/60" : ""}>
                      <td className="py-2 pe-3 font-mono font-semibold text-ink">v{digests.length - (safeDigestPage * digestPageSize + idx)}</td>
                      <td className="py-2 pe-3 text-ink-secondary">{date.format(item.available_at * 1000)}</td>
                      <td className="py-2 pe-3 tabular-nums text-ink">{item.facts.length}</td>
                      <td className="py-2">
                        <button type="button" className="text-accent-text hover:underline" onClick={() => { setSelectedDigestId(String(item.id)); setEventPage(0); setMacroView("command"); }}>
                          {tr("Inspect", "查看", "檢視")}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="text-xs text-ink-tertiary">{tr("No historical digests yet.", "尚无历史版本。", "尚無歷史版本。")}</p>
            )}
          </div>
          {!equity && (
            <QuantPagination
              page={safeDigestPage}
              pageSize={digestPageSize}
              total={digests.length}
              onPageChange={setDigestPage}
              onPageSizeChange={(next) => { setDigestPageSize(next); setDigestPage(0); }}
            />
          )}
        </section>

        <section className="qx-card flex min-h-0 flex-col overflow-hidden">
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3.5 py-2.5">
            <h3 className="text-sm font-semibold text-ink">
              {equity ? tr("SEC Filings & Shared Macro Events", "SEC 公告与共享宏观流", "SEC 公告與共享宏觀流") : tr("Source Tracking & News Feed", "来源追踪与新闻流", "來源追蹤與新聞流")}
            </h3>
            {!equity && (
              <div className="flex flex-wrap items-center gap-1.5">
                <input className="min-h-7 w-24 rounded-md border border-hairline bg-control px-2 text-xs text-ink" name="newsSymbol" placeholder={tr("Symbol", "标的", "標的")} value={symbol}
                  onChange={(e) => { setSymbol(e.target.value); setPage(0); }} />
                <select className="min-h-7 rounded-md border border-hairline bg-control px-2 text-xs text-ink" value={sentiment} onChange={(e) => { setSentiment(e.target.value); setPage(0); }}>
                  <option value="">{tr("All", "全部情绪", "全部情緒")}</option>
                  {Object.entries(sentimentLabels).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
                <select className="min-h-7 rounded-md border border-hairline bg-control px-2 text-xs text-ink" value={hours} onChange={(e) => { setHours(e.target.value); setPage(0); }}>
                  {[6, 24, 72, 168].map((v) => <option key={v} value={v}>{v}h</option>)}
                </select>
                {normalizedSymbol && validSymbol && (
                  <select className="min-h-7 rounded-md border border-hairline bg-control px-2 text-xs text-ink" value={venue} onChange={(e) => setVenue(e.target.value === "binance" ? "binance" : "hyperliquid")}>
                    <option value="hyperliquid">Hyperliquid</option><option value="binance">Binance</option>
                  </select>
                )}
              </div>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-auto p-3.5">
            {equity ? (
              eqSecItems.length > 0 || eqSharedEvents.length > 0 ? (
                <pre className="whitespace-pre-wrap break-words rounded-lg border border-hairline bg-control p-2.5 text-xs text-ink-secondary">
                  {JSON.stringify({ sec_filings: eqSecItems.slice(0, 20), shared_events: eqSharedEvents.slice(0, 20) }, null, 2)}
                </pre>
              ) : (
                <p className="text-xs text-ink-tertiary">{eqReady && !eqSecQuery ? t("factor.loading") : tr("No SEC filings or shared events in this window.", "所选窗口暂无 SEC 公告或共享宏观事件。", "所選視窗暫無 SEC 公告或共享宏觀事件。")}</p>
              )
            ) : (
              <>
                {!validSymbol && <p role="alert" className="text-xs text-danger">{tr("Enter a valid symbol.", "请输入有效标的。", "請輸入有效標的。")}</p>}
                {feed?.error && <p role="alert" className="text-xs text-danger">{feed.error}</p>}
                {feed?.data?.items.length ? (
                  <ul className="divide-y divide-hairline text-xs">
                    {feed.data.items.map((item) => {
                      const href = urlForArticle(item.source_url);
                      return (
                        <li key={item.id} className="space-y-1 py-2">
                          <p className="font-medium text-ink">
                            {href ? <a href={href} target="_blank" rel="noreferrer" className="hover:text-accent-text hover:underline">{item.title}</a> : item.title}
                          </p>
                          <p className="flex flex-wrap gap-x-2 text-[11px] text-ink-tertiary">
                            <time dateTime={item.published_at}>{date.format(new Date(item.published_at))}</time>
                            <span translate="no">{item.source_domain}</span>
                            {item.sentiment && <span className="text-accent-text">{sentimentLabels[item.sentiment] ?? item.sentiment}</span>}
                          </p>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="text-xs text-ink-tertiary">{validSymbol && !feed ? t("factor.loading") : tr("No matching news articles.", "暂无匹配来源新闻。", "暫無匹配來源新聞。")}</p>
                )}
                {market?.data?.items.length ? (
                  <details className="mt-3 border-t border-hairline pt-2 text-xs">
                    <summary className="cursor-pointer font-medium text-ink-secondary">{tr("Hourly market flow context", "查看每小时行情资金流上下文", "檢視每小時行情資金流上下文")}</summary>
                    <ul className="mt-2 max-h-40 divide-y divide-hairline overflow-auto">
                      {market.data.items.map((b) => (
                        <li key={b.hour} className="py-1.5 text-ink-secondary">
                          <span className="font-medium text-ink">{date.format(b.hour * 1000)}</span>
                          {b.flow && ` · ${tr("Net flow", "净额", "淨額")} ${number.format(b.flow.taker_buy_notional - b.flow.taker_sell_notional)}`}
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </>
            )}
          </div>
          {!equity && (
            <QuantPagination
              page={page}
              pageSize={newsPageSize}
              hasMore={Boolean(feed?.data?.has_more)}
              onPageChange={setPage}
              onPageSizeChange={(next) => { setNewsPageSize(next); setPage(0); }}
            />
          )}
        </section>
      </div>
      )}
    </section>
  );
}
