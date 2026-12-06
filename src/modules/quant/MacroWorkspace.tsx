import { useState } from "react";
import { Globe2, RefreshCw } from "lucide-react";
import type { QuantMacroRead, QuantMacroSchedule, QuantNewsArticle, QuantNewsMarketContext, QuantPageResult } from "../../../shared/quant-news-signals";
import type { QuantAccount } from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { QuantKpiTile, QuantPageBanner } from "./quant-ui";

const ARTICLES = ["items"] as const;
const MACRO = ["items", "factors"] as const;
const ACCOUNTS = ["accounts"] as const;
const NO_LISTS = [] as const;
const LIMIT = 20;
const CONTROL = "min-h-10 rounded-lg border border-hairline bg-control px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";
const LABEL = "flex min-w-0 flex-col gap-1 text-xs text-ink-secondary";
const SECTION = "qx-card space-y-3 p-4";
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

function DigestSummary({ item, tr }: { item: QuantMacroRead["items"][number]; tr: Translate }) {
  const summary = objectFields(item.summary);
  const narrative = displayText(summary.summary) || displayText(item.summary);
  const outlook = displayText(summary.risk_outlook);
  const dimensions = objectFields(summary.dimensions);
  const events = Array.isArray(summary.events) ? summary.events.map(objectFields) : [];
  const uncertainty = Array.isArray(summary.uncertainty) ? summary.uncertainty.filter((entry): entry is string => typeof entry === "string") : [];
  const dimensionLabels: Record<string, string> = {
    risk: tr("Risk", "风险偏好", "風險偏好"),
    rate: tr("Rates", "利率", "利率"),
    labor: tr("Employment", "就业", "就業"),
    pressure: tr("Nasdaq pressure", "纳指压力", "那斯達克壓力"),
    crypto: tr("Crypto", "加密市场", "加密市場"),
  };
  const facts = new Map(item.facts.map((fact) => [String(fact.id), fact]));
  return <div className="mt-3 space-y-3 text-sm">
    {narrative && <p className="whitespace-pre-wrap break-words">{narrative}</p>}
    {outlook && <div>
      <h4 className="font-medium">{tr("Risk outlook", "风险展望", "風險展望")}</h4>
      <p className="whitespace-pre-wrap break-words text-ink-secondary">{outlook}</p>
    </div>}
    {Object.keys(dimensions).length > 0 && <dl className="grid gap-2 sm:grid-cols-2">
      {Object.entries(dimensions).map(([key, value]) => {
        const detail = objectFields(value);
        return <div key={key} className="break-words rounded-lg border border-hairline p-2">
          <dt className="font-medium">{dimensionLabels[key] ?? key}</dt>
          <dd className="text-ink-secondary">
            {displayText(value) || [displayText(detail.assessment), displayText(detail.detail)].filter(Boolean).join(" · ")}
          </dd>
        </div>;
      })}
    </dl>}
    {uncertainty.length > 0 && <div>
      <h4 className="font-medium">{tr("Uncertainty", "不确定性", "不確定性")}</h4>
      <ul className="list-disc space-y-1 ps-5 text-ink-secondary">
        {uncertainty.map((condition, index) => <li className="break-words" key={index}>{condition}</li>)}
      </ul>
    </div>}
    {events.length > 0 && <div>
      <h4 className="font-medium">{tr("Events and sources", "事件与来源", "事件與來源")}</h4>
      <ul className="divide-y divide-hairline">
        {events.map((event, index) => <li key={index} className="space-y-1 break-words py-2">
          <p className="font-medium">{displayText(event.title)}</p>
          <p className="text-xs text-ink-secondary">{[event.category, event.severity].map(displayText).filter(Boolean).join(" · ")}</p>
          <p>{displayText(event.summary)}</p>
          <ul className="flex flex-wrap gap-x-3 text-xs">
            {(Array.isArray(event.source_ids) ? [...new Set(event.source_ids.map(String))] : []).map((id) => {
              const fact = facts.get(id);
              const href = urlForArticle(fact?.url);
              return fact ? <li key={id}>
                {href ? <a href={href} target="_blank" rel="noreferrer" className="underline">{fact.source ?? fact.title ?? id}</a>
                  : (fact.source ?? fact.title ?? id)}
              </li> : null;
            })}
          </ul>
        </li>)}
      </ul>
    </div>}
  </div>;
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
  return <form className="space-y-2" onSubmit={async (event) => {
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
    } finally {
      setBusy(false);
    }
  }}>
    <div className="grid items-end gap-3 sm:grid-cols-[auto_auto_1fr_auto]">
      <label className="flex min-h-11 items-center gap-2 text-sm text-ink">
        <input name="enabled" type="checkbox" defaultChecked={schedule?.enabled ?? false} />
        {tr("Enable schedule", "启用定时分析", "啟用定時分析")}
      </label>
      <label className={LABEL}>{tr("Interval in hours", "间隔小时数", "間隔小時數")}
        <input className={CONTROL + " w-full sm:w-28"} type="number" name="interval" autoComplete="off" min={1} max={168} required
          defaultValue={schedule?.interval_hours ?? 12} />
      </label>
      <label className={LABEL}>{tr("Source domains (optional)", "来源域名（可选）", "來源網域（選填）")}
        <input className={CONTROL + " w-full"} name="domains" autoComplete="off" spellCheck={false} maxLength={7650}
          defaultValue={schedule?.source_domains.join(", ") ?? ""} />
      </label>
      <button type="submit" className={CONTROL} disabled={busy}>{busy
        ? tr("Saving…", "正在保存…", "正在儲存…") : tr("Save schedule", "保存调度", "儲存排程")}</button>
    </div>
    {schedule?.enabled && schedule.next_run_at && <p className="text-sm text-ink-secondary">
      {tr("Next scheduled analysis", "下次定时分析", "下次定時分析")}{" · "}
      <time dateTime={new Date(schedule.next_run_at * 1000).toISOString()}>{date.format(schedule.next_run_at * 1000)}</time>
      {" · "}{t("quant.account")} {schedule.account_id}
    </p>}
    {feedback && <p role="alert" className="text-sm text-danger">{feedback}</p>}
  </form>;
}

export function MacroWorkspace() {
  const [accountId, setAccountId] = useState("");
  const [symbol, setSymbol] = useState("");
  const [sentiment, setSentiment] = useState("");
  const [hours, setHours] = useState("24");
  const [venue, setVenue] = useState<"hyperliquid" | "binance">("hyperliquid");
  const [page, setPage] = useState(0);
  const [revision, refresh] = useState(0);
  const [queueing, setQueueing] = useState(false);
  const [queueError, setQueueError] = useState("");
  const [queueReceipt, setQueueReceipt] = useState<{ account: number; job: MacroJob }>();
  const locale = intlLocale();
  const language = locale.toLowerCase();
  const tr = (en: string, zh: string, tw: string) => language.startsWith("zh")
    ? language.includes("tw") || language.includes("hant") ? tw : zh : en;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 4 });
  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>("/api/quant/accounts", revision, ACCOUNTS);
  const account = accounts?.data?.accounts.find((item) => String(item.id) === accountId) ?? accounts?.data?.accounts[0];
  const normalizedSymbol = symbol.trim().toUpperCase();
  const validSymbol = normalizedSymbol === "" || /^[A-Z0-9][A-Z0-9:._/-]{0,19}$/.test(normalizedSymbol);
  const filters = new URLSearchParams({ hours, limit: String(LIMIT), offset: String(page * LIMIT) });
  if (normalizedSymbol && validSymbol) filters.set("symbol", normalizedSymbol);
  if (sentiment) filters.set("sentiment", sentiment);
  const feed = useQuantQuery<QuantPageResult<QuantNewsArticle>>(validSymbol ? "/api/quant/news/articles?" + filters : null, revision, ARTICLES, true);
  const macroFilters = new URLSearchParams({ account_id: String(account?.id ?? "") });
  if (normalizedSymbol && validSymbol) macroFilters.set("symbol", normalizedSymbol);
  const macro = useQuantQuery<QuantMacroRead>(account && validSymbol ? "/api/quant/news/macro?" + macroFilters : null, revision, MACRO, true);
  const jobs = useQuantQuery<{ items: MacroJob[] }>(account
    ? "/api/quant/news/macro-jobs?" + new URLSearchParams({ account_id: String(account.id) }) : null, revision, ARTICLES, 10_000);
  const schedule = useQuantQuery<{ schedule: QuantMacroSchedule | null }>(account
    ? "/api/quant/news/macro-schedule?" + new URLSearchParams({ account_id: String(account.id) }) : null, revision, NO_LISTS, 60_000);
  const market = useQuantQuery<QuantNewsMarketContext>(normalizedSymbol && validSymbol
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

  const digestCount = macro?.data?.items.length ?? 0;
  const newsCount = feed?.data?.items.length ?? 0;
  const factorCount = macro?.data?.factors.length ?? 0;
  const jobCount = jobs?.data?.items.length ?? 0;

  return <section className="mx-auto max-w-7xl space-y-4">
    <QuantPageBanner
      icon={<Globe2 size={20} aria-hidden="true" />}
      title={tr("Macro Intelligence · Macro News Agent", "宏观情报中心 · Macro News Agent", "宏觀情報中心 · Macro News Agent")}
      badge={schedule?.data?.schedule?.enabled ? tr("Schedule Active", "调度运行中", "排程執行中") : tr("On-Demand", "按需扫描", "按需掃描")}
      subtitle={tr(
        "Structured macro event timelines, risk outlooks, source citations, and GBrain research evidence.",
        "聚合全球宏观事件时间线、结构化风险展望、来源证据追踪与 GBrain 记忆写入。",
        "聚合全球宏觀事件時間線、結構化風險展望、來源證據追蹤與 GBrain 記憶寫入。",
      )}
      actions={
        <>
          {account && <button type="button" className="qx-pill-active min-h-10 rounded-lg border px-3.5 text-sm font-medium disabled:opacity-60" onClick={() => void queue()}
            disabled={queueing || latestJob?.state === "REQUESTED" || latestJob?.state === "RUNNING"}>
            {queueing ? tr("Submitting…", "正在提交…", "正在提交…") : tr("Run Macro Scan", "立即扫描分析", "立即掃描分析")}
          </button>}
          <button type="button" className={CONTROL + " inline-flex items-center gap-1.5 hover:bg-raised"} onClick={() => refresh(revision + 1)}>
            <RefreshCw size={14} aria-hidden="true" />{tr("Refresh", "刷新", "重新整理")}
          </button>
        </>
      }
    />

    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <QuantKpiTile label={tr("Published Digests", "已发布宏观摘要", "已發佈宏觀摘要")} value={digestCount} sub={tr("Structured evidence", "结构化研究输入", "結構化研究輸入")} tone="cyan" />
      <QuantKpiTile label={tr("Matched Articles", "新闻来源条数", "新聞來源條數")} value={newsCount} sub={`${hours}h`} tone="mint" />
      <QuantKpiTile label={tr("News Factors", "新闻情绪因子", "新聞情緒因子")} value={factorCount} sub={tr("Synced to GBrain", "已同步记忆库", "已同步記憶庫")} tone="violet" />
      <QuantKpiTile label={tr("Scan Jobs", "扫描任务数", "掃描任務數")} value={jobCount} sub={latestJob ? (jobLabels[latestJob.state] ?? latestJob.state) : "—"} tone="amber" />
    </div>

    {/* 5-Step Intelligence Pipeline Strip */}
    <div className="qx-card grid grid-cols-2 gap-2 p-3 text-xs sm:grid-cols-5">
      {[
        [tr("1. News Collection", "1. 新闻采集", "1. 新聞採集"), `${newsCount} ${tr("items", "条", "條")}`],
        [tr("2. Model Analysis", "2. 模型分析", "2. 模型分析"), latestJob ? (jobLabels[latestJob.state] ?? latestJob.state) : tr("Standby", "待命", "待命")],
        [tr("3. Digest Publish", "3. 摘要发布", "3. 摘要發佈"), `${digestCount} ${tr("versions", "版", "版")}`],
        [tr("4. GBrain Write", "4. GBrain 写入", "4. GBrain 寫入"), `${factorCount} ${tr("factors", "因子", "因子")}`],
        [tr("5. Research Input", "5. 研究输入", "5. 研究輸入"), digestCount > 0 ? tr("Ready", "策略可用", "策略可用") : tr("Awaiting", "等待摘要", "等待摘要")],
      ].map(([step, stat]) => (
        <div key={step} className="rounded-lg border border-hairline bg-control px-3 py-2">
          <span className="block font-medium text-ink">{step}</span>
          <span className="mt-0.5 block text-accent-text">{stat}</span>
        </div>
      ))}
    </div>

    <div className="qx-card flex flex-wrap gap-3 p-3.5">
      <label className={LABEL}>{t("quant.account")}
        <select className={CONTROL} value={account?.id ?? ""}
          disabled={!account || queueing} onChange={(event) => { setAccountId(event.target.value); setQueueError(""); }}>
          {!account && <option value="">—</option>}
          {accounts?.data?.accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      <label className={LABEL}>{tr("Symbol", "标的", "標的")}
        <input className={CONTROL} name="newsSymbol" autoComplete="off" maxLength={20} value={symbol} spellCheck={false} aria-invalid={!validSymbol}
          onChange={(event) => { setSymbol(event.target.value); setPage(0); }} />
      </label>
      <label className={LABEL}>{tr("Sentiment", "情绪", "情緒")}
        <select className={CONTROL} value={sentiment} onChange={(event) => { setSentiment(event.target.value); setPage(0); }}>
          <option value="">{tr("All", "全部", "全部")}</option>
          {Object.entries(sentimentLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label className={LABEL}>{tr("Hours", "最近小时数", "最近小時數")}
        <select className={CONTROL} value={hours} onChange={(event) => { setHours(event.target.value); setPage(0); }}>
          {[6, 24, 72, 168].map((value) => <option key={value} value={value}>{number.format(value)}</option>)}
        </select>
      </label>
      {normalizedSymbol && validSymbol && <label className={LABEL}>{tr("Venue", "交易所", "交易所")}
        <select className={CONTROL} value={venue} onChange={(event) => setVenue(event.target.value === "binance" ? "binance" : "hyperliquid")}>
          <option value="hyperliquid">Hyperliquid</option>
          <option value="binance">Binance</option>
        </select>
      </label>}
    </div>
    {!validSymbol && <p role="alert" className="text-sm text-danger">{tr("Enter a valid symbol.", "请输入有效标的。", "請輸入有效標的。")}</p>}
    <section className={SECTION}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold text-ink">{tr("Published macro digests", "已发布的宏观摘要", "已發佈的宏觀摘要")}</h3>
        {account && <div className="flex flex-wrap gap-2"><button type="button" className={CONTROL + " hover:bg-raised"} onClick={() => void queue()}
          disabled={queueing || latestJob?.state === "REQUESTED" || latestJob?.state === "RUNNING"}>
          {queueing ? tr("Submitting…", "正在提交…", "正在提交…") : tr("Request analysis", "发起分析", "發起分析")}
        </button>{latestJob?.state === "FAILED" && latestJob.id && <button type="button" className={CONTROL}
          disabled={queueing} onClick={() => void queue(latestJob.id)}>{tr("Retry failed task", "重试失败任务", "重試失敗任務")}</button>}</div>}
      </div>
      {schedule?.error && <p role="alert" className="text-sm text-danger">{schedule.error}</p>}
      {account && schedule?.data && <ScheduleForm key={account.id + ":" + (schedule.data.schedule?.revision ?? 0)}
        account={account.id} schedule={schedule.data.schedule} tr={tr} date={date} refresh={() => refresh((value) => value + 1)} />}
      {(queueError || jobs?.error) && <p role="alert" className="break-words text-sm text-danger">{queueError || jobs?.error}</p>}
      {latestJob && <p role="status" className="break-words text-sm text-ink-secondary">
        {jobLabels[latestJob.state] ?? latestJob.state}{latestJob.error_code && " · " + latestJob.error_code}
        {latestJob.id && <> · <span translate="no">{latestJob.id}</span></>}
      </p>}
      {(macro?.error ?? accounts?.error) && <p className="text-sm text-danger" role="alert">{macro?.error ?? accounts?.error}</p>}
      {accounts?.data?.accounts.length === 0 && <p className="text-sm text-ink-secondary">{t("quant.noAccounts")}</p>}
      {account && validSymbol && !macro && <p className="text-sm text-ink-secondary" role="status">{t("factor.loading")}</p>}
      {macro?.data?.items.length === 0 && <p className="text-sm text-ink-secondary">
        {tr("No published digest for this user.", "当前用户暂无已发布摘要。", "目前使用者暫無已發佈摘要。")}
      </p>}
      {macro?.data?.items.map((item) => <details key={item.id} className="space-y-2 rounded-lg border border-hairline p-3">
        <summary className="cursor-pointer text-sm font-medium">
          <time dateTime={new Date(item.available_at * 1000).toISOString()}>{date.format(item.available_at * 1000)}</time>
        </summary>
        <DigestSummary item={item} tr={tr} />
        <ul className="divide-y divide-hairline">
          {item.facts.map((fact) => {
            const href = urlForArticle(fact.url);
            return <li className="break-words py-2 text-sm" key={fact.id}>
              {href ? <a href={href} target="_blank" rel="noreferrer" className="font-medium underline">{fact.title ?? fact.source ?? href}</a>
                : <span className="font-medium">{fact.title ?? fact.source ?? fact.id}</span>}
              {(fact.summary ?? fact.text) && <p className="text-ink-secondary">{fact.summary ?? fact.text}</p>}
            </li>;
          })}
        </ul>
      </details>)}
      {!!macro?.data?.factors.length && <dl className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {macro.data.factors.map((factor) => <div key={factor.name} className="rounded-lg border border-hairline p-3">
          <dt className="break-words text-xs text-ink-secondary" translate="no">{factor.name}</dt>
          <dd className="text-sm font-medium tabular-nums">
            {number.format(factor.value)}{factor.expired && <span className="ms-2 font-normal">{tr("Expired", "已过期", "已過期")}</span>}
          </dd>
        </div>)}
      </dl>}
    </section>
    {normalizedSymbol && validSymbol && <section className={SECTION}>
      <h3 className="font-semibold text-ink">{tr("Hourly market activity and news", "每小时行情与新闻", "每小時行情與新聞")}</h3>
      {market?.error && <p role="alert" className="text-sm text-danger">{market.error}</p>}
      {!market && <p role="status" className="text-sm text-ink-secondary">{t("factor.loading")}</p>}
      {market?.data?.items.length === 0 && <p className="text-sm text-ink-secondary">{t("quant.unavailable")}</p>}
      <ul className="divide-y divide-hairline">
        {market?.data?.items.map((bucket) => <li key={bucket.hour} className="space-y-1 py-2 text-sm [content-visibility:auto] [contain-intrinsic-size:auto_4rem]">
          <time className="font-medium" dateTime={new Date(bucket.hour * 1000).toISOString()}>{date.format(bucket.hour * 1000)}</time>
          {bucket.flow && <p className="tabular-nums text-ink-secondary">
            {tr("Net taker notional", "主动成交净额", "主動成交淨額")} {number.format(bucket.flow.taker_buy_notional - bucket.flow.taker_sell_notional)}
            {" · "}{tr("Minutes observed", "覆盖分钟数", "覆蓋分鐘數")} {bucket.flow.minutes}/60
          </p>}
          {bucket.large_orders && <p className="tabular-nums text-ink-secondary">
            {tr("Net large-order notional", "大单成交净额", "大單成交淨額")} {number.format(bucket.large_orders.large_order_net)}
          </p>}
          <ul className="space-y-1">
            {bucket.news.map((article) => {
              const href = urlForArticle(article.source_url);
              return <li key={article.id} className="break-words">{href
                ? <a href={href} target="_blank" rel="noreferrer" className="underline">{article.title}</a> : article.title}</li>;
            })}
          </ul>
        </li>)}
      </ul>
    </section>}
    <section className={SECTION}>
      <h3 className="font-semibold text-ink">{tr("News", "新闻", "新聞")}</h3>
      {feed?.error && <p className="text-sm text-danger" role="alert">{feed.error}</p>}
      {validSymbol && !feed && <p className="text-sm text-ink-secondary" role="status">{t("factor.loading")}</p>}
      {feed?.data?.items.length === 0 && <p className="text-sm text-ink-secondary">
        {tr("No articles match these filters.", "没有符合筛选条件的新闻。", "沒有符合篩選條件的新聞。")}
      </p>}
      <ul className="divide-y divide-hairline">
        {feed?.data?.items.map((item) => {
          const href = urlForArticle(item.source_url);
          return <li className="min-w-0 space-y-1 break-words py-3 text-sm" key={item.id}>
            <p className="font-medium text-ink">{href
              ? <a href={href} target="_blank" rel="noreferrer" className="underline">{item.title}</a> : item.title}</p>
            <p className="flex flex-wrap gap-x-2 text-xs text-ink-secondary">
              <time dateTime={item.published_at}>{date.format(new Date(item.published_at))}</time>
              <span translate="no">{item.source_domain}</span>
              {item.sentiment && <span>{sentimentLabels[item.sentiment] ?? item.sentiment}</span>}
              {item.symbols?.length ? <span translate="no">{item.symbols.join(", ")}</span> : null}
            </p>
            {(item.ai_summary ?? item.summary) && <p className="text-ink-secondary">{item.ai_summary ?? item.summary}</p>}
          </li>;
        })}
      </ul>
      {(page > 0 || feed?.data?.has_more) && <div className="flex flex-wrap gap-2">
        <button type="button" className={CONTROL} disabled={!page} onClick={() => setPage(page - 1)}>
          {tr("Previous", "上一页", "上一頁")}
        </button>
        <button type="button" className={CONTROL} disabled={!feed?.data?.has_more} onClick={() => setPage(page + 1)}>
          {tr("Next", "下一页", "下一頁")}
        </button>
      </div>}
    </section>
  </section>;
}
