import { useState } from "react";
import {
  Activity,
  ArrowRight,
  Brain,
  CheckCircle2,
  Clock,
  Code2,
  Coins,
  Database,
  FileText,
  Filter,
  Flame,
  Globe2,
  History,
  Landmark,
  Layers,
  Play,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  TrendingUp,
  X,
  Zap,
} from "lucide-react";
import type {
  QuantMacroRead,
  QuantMacroSchedule,
  QuantNewsArticle,
  QuantNewsMarketContext,
  QuantPageResult,
} from "../../../shared/quant-news-signals";
import type { QuantAccount, QuantInstrumentCatalog } from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { quantHref, useQuantMarket } from "./location";
import { QuantPagination, formatQuantState } from "./quant-ui";

const ARTICLES = ["items"] as const;
const MACRO = ["items", "factors"] as const;
const ACCOUNTS = ["accounts"] as const;
const INSTRUMENTS = ["instruments"] as const;
const NO_LISTS = [] as const;
const CONTROL =
  "min-h-7 rounded-md border border-hairline bg-control px-2 text-xs text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60";

type MacroJob = {
  id?: string;
  digest_id?: string | null;
  state: string;
  reason?: string;
  error_code?: string | null;
  created_at?: string;
};
type Translate = (en: string, zh: string, tw?: string) => string;

type TimelineCardItem = {
  id: string;
  severity: "HIGH" | "MEDIUM" | "LOW" | "";
  category: string;
  title: string;
  summary: string;
  sourceCount: number;
  timeText: string;
  sourceIds: string[];
};

type DomainRow = {
  domain: string;
  kind: string;
  status: string;
  count: number;
};

type DetailModalState =
  | null
  | { kind: "digest" }
  | { kind: "news" }
  | { kind: "event"; event: TimelineCardItem }
  | { kind: "job"; job: MacroJob };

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
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function displayText(value: unknown) {
  return typeof value === "string" ? value : "";
}

function normalizeSeverity(raw: string): "HIGH" | "MEDIUM" | "LOW" | "" {
  const up = raw.trim().toUpperCase();
  if (up.includes("HIGH") || up.includes("CRIT") || up === "高") return "HIGH";
  if (up.includes("MED") || up === "中") return "MEDIUM";
  if (up.includes("LOW") || up === "低") return "LOW";
  return "";
}

function severityMeta(sev: TimelineCardItem["severity"], tr: Translate) {
  if (sev === "HIGH") {
    return {
      label: tr("High", "高", "高"),
      dot: "bg-danger",
      text: "text-danger",
      border: "border-danger/35",
    };
  }
  if (sev === "MEDIUM") {
    return {
      label: tr("Med", "中", "中"),
      dot: "bg-warning",
      text: "text-warning",
      border: "border-warning/35",
    };
  }
  return {
    label: sev === "LOW" ? tr("Low", "低", "低") : tr("Info", "常规", "常規"),
    dot: "bg-accent",
    text: "text-accent-text",
    border: "border-hairline",
  };
}

function CategoryGlyph({ category }: { category: string }) {
  const up = category.toUpperCase();
  if (up.includes("CRYPTO") || up.includes("BTC") || up.includes("ETH")) {
    return <Coins size={15} className="text-warning" aria-hidden="true" />;
  }
  if (up.includes("POLICY") || up.includes("FED") || up.includes("SEC") || up.includes("REG")) {
    return <Landmark size={15} className="text-accent-text" aria-hidden="true" />;
  }
  if (up.includes("YIELD") || up.includes("RATE") || up.includes("MACRO") || up.includes("NASDAQ") || up.includes("EQUITY")) {
    return <TrendingUp size={15} className="text-success" aria-hidden="true" />;
  }
  if (up.includes("RISK") || up.includes("GEO") || up.includes("WAR")) {
    return <ShieldAlert size={15} className="text-danger" aria-hidden="true" />;
  }
  return <Globe2 size={15} className="text-accent-text" aria-hidden="true" />;
}

function domainKindLabel(domain: string, tr: Translate): string {
  const d = domain.toLowerCase();
  if (d.includes("sec.gov") || d.includes("edgar")) return tr("Regulatory", "监管披露", "監管披露");
  if (d.includes("coindesk") || d.includes("cointelegraph") || d.includes("bitcoin") || d.includes("theblock") || d.includes("decrypt")) {
    return tr("Crypto Media", "加密媒体", "加密媒體");
  }
  if (d.includes("corporate") || d.includes("equity")) return tr("Issuer Event", "公司行为", "公司行為");
  return tr("Mainstream", "主流媒体", "主流媒體");
}

function ScheduleStrategyPanel({
  accountId,
  equity,
  schedule,
  eqStartDate,
  eqEndDate,
  setEqStartDate,
  setEqEndDate,
  eqReady,
  eqInstrumentSymbol,
  activeDigestVersion,
  activeDigestTime,
  queueing,
  latestJob,
  onRunScan,
  onCollectEquity,
  onOpenDigest,
  onSaved,
  tr,
  date,
}: {
  accountId?: number;
  equity: boolean;
  schedule: QuantMacroSchedule | null;
  eqStartDate: string;
  eqEndDate: string;
  setEqStartDate: (v: string) => void;
  setEqEndDate: (v: string) => void;
  eqReady: boolean;
  eqInstrumentSymbol?: string;
  activeDigestVersion: string;
  activeDigestTime: string;
  queueing: boolean;
  latestJob?: MacroJob;
  onRunScan: () => void;
  onCollectEquity: (kind: "sec" | "corporate-actions") => void;
  onOpenDigest: () => void;
  onSaved: () => void;
  tr: Translate;
  date: Intl.DateTimeFormat;
}) {
  const [intervalHours, setIntervalHours] = useState<number>(schedule?.interval_hours ?? 12);
  const [enabled, setEnabled] = useState<boolean>(schedule?.enabled ?? false);
  const [domains, setDomains] = useState<string[]>(schedule?.source_domains ?? []);
  const [domainInput, setDomainInput] = useState("");
  const [eventTrigger, setEventTrigger] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [savedNotice, setSavedNotice] = useState("");

  function addDomain() {
    const cleaned = domainInput
      .split(/[\s,，]+/)
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    if (!cleaned.length) return;
    setDomains((prev) => Array.from(new Set([...prev, ...cleaned])));
    setDomainInput("");
  }

  async function saveSchedule() {
    if (!accountId) return;
    setSaving(true);
    setFeedback("");
    setSavedNotice("");
    try {
      await api("/api/quant/news/macro-schedule", {
        method: "POST",
        body: JSON.stringify({
          account_id: accountId,
          expected_revision: schedule?.revision ?? 0,
          enabled,
          interval_hours: intervalHours,
          source_domains: domains,
        }),
      });
      setSavedNotice(tr("Saved", "已保存", "已儲存"));
      onSaved();
    } catch (error) {
      setFeedback(error instanceof ApiError ? error.message : t("quant.unavailable"));
    } finally {
      setSaving(false);
    }
  }

  function applyEqDays(days: number) {
    const end = new Date();
    const start = new Date(end.getTime() - days * 86_400_000);
    setEqStartDate(start.toISOString().slice(0, 10));
    setEqEndDate(end.toISOString().slice(0, 10));
  }

  const running = queueing || latestJob?.state === "REQUESTED" || latestJob?.state === "RUNNING";

  return (
    <section className="qx-card flex min-h-0 flex-col overflow-hidden">
      <div className="shrink-0 flex items-center justify-between gap-2 border-b border-hairline px-3 py-2">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-ink sm:text-sm">
          <SlidersHorizontal size={14} className="text-accent-text" aria-hidden="true" />
          {tr("Schedule & Strategy", "调度与策略", "排程與策略")}
        </h3>
        <button
          type="button"
          disabled={!accountId || saving}
          onClick={() => void saveSchedule()}
          className="rounded-md border border-accent-border/45 bg-raised px-2 py-0.5 text-[11px] font-medium text-accent-text transition hover:bg-raised-hover disabled:opacity-50"
        >
          {saving ? tr("Saving…", "保存中…", "儲存中…") : savedNotice || tr("Save Config", "保存配置", "儲存設定")}
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-2.5 overflow-auto p-3 text-xs">
        {/* Scan Interval 3-way segmented selector matching prototype */}
        <div className="space-y-1">
          <span className="block text-[11px] text-ink-secondary">{tr("Scan Interval", "扫描周期", "掃描週期")}</span>
          <div className="grid grid-cols-3 gap-1">
            <button
              type="button"
              onClick={() => {
                setIntervalHours(12);
                setEventTrigger(false);
                if (equity) applyEqDays(7);
              }}
              className={`min-h-7 rounded-md border text-[11px] font-medium transition ${
                !eventTrigger && intervalHours === 12
                  ? "qx-pill-active"
                  : "border-hairline bg-control text-ink-secondary hover:text-ink"
              }`}
            >
              {equity ? "12h · 7d" : "12h"}
            </button>
            <button
              type="button"
              onClick={() => {
                setIntervalHours(24);
                setEventTrigger(false);
                if (equity) applyEqDays(30);
              }}
              className={`min-h-7 rounded-md border text-[11px] font-medium transition ${
                !eventTrigger && intervalHours === 24
                  ? "qx-pill-active"
                  : "border-hairline bg-control text-ink-secondary hover:text-ink"
              }`}
            >
              {equity ? "24h · 30d" : "24h"}
            </button>
            <button
              type="button"
              onClick={() => {
                setEventTrigger(true);
                setIntervalHours(6);
                if (equity) applyEqDays(90);
              }}
              className={`inline-flex min-h-7 items-center justify-center gap-0.5 rounded-md border px-1 text-[11px] font-medium transition ${
                eventTrigger
                  ? "qx-pill-active"
                  : "border-hairline bg-control text-ink-secondary hover:text-ink"
              }`}
            >
              <Zap size={10} aria-hidden="true" />
              <span className="truncate">{tr("Event", "重大事件触发", "重大事件觸發")}</span>
            </button>
          </div>
        </div>

        {/* Source Channels 2x2 Grid matching prototype */}
        <div className="space-y-1">
          <span className="block text-[11px] text-ink-secondary">{tr("Data Sources", "数据源", "資料來源")}</span>
          <div className="grid grid-cols-2 gap-1.5 text-[11px]">
            {(equity
              ? [
                  tr("Global Macro News", "全球宏观新闻", "全球宏觀新聞"),
                  tr("SEC EDGAR Filings", "SEC 监管披露", "SEC 監管披露"),
                  tr("Corporate Actions", "美股公司行为", "美股公司行為"),
                  tr("Central Bank / Rates", "央行 / 经济日历", "央行 / 經濟日曆"),
                ]
              : [
                  tr("Global Macro News", "全球宏观新闻", "全球宏觀新聞"),
                  tr("On-Chain / Crypto", "链上 / 加密媒体", "鏈上 / 加密媒體"),
                  tr("US Equity / Reg", "美股 / 监管披露", "美股 / 監管披露"),
                  tr("Central Bank / Rates", "央行 / 经济日历", "央行 / 經濟日曆"),
                ]
            ).map((label) => (
              <div
                key={label}
                className="flex items-center justify-between gap-1 rounded-md border border-hairline bg-control px-2 py-1 text-ink"
              >
                <span className="truncate">{label}</span>
                <span className="size-1.5 shrink-0 rounded-full bg-success" />
              </div>
            ))}
          </div>
        </div>

        {/* Keyword Themes */}
        <div className="space-y-1">
          <span className="block text-[11px] text-ink-secondary">
            {equity ? tr("US Equity & Macro Themes", "美股与宏观关键词主题", "美股與宏觀關鍵字主題") : tr("Keyword Themes", "关键词主题", "關鍵字主題")}
          </span>
          <div className="rounded-md border border-hairline bg-control px-2 py-1.5 text-[11px] leading-relaxed text-ink-secondary">
            {equity
              ? `${eqInstrumentSymbol ? `${eqInstrumentSymbol}、` : ""}SEC 10-K/8-K、财报、拆股/分红、利率、CPI、FOMC、美债、DXY、关税、科技股、流动性`
              : "利率、CPI、FOMC、就业、美债、油价、DXY、关税、地缘、科技股、加密监管、流动性"}
          </div>
        </div>

        {/* Source Domain Allowlist with + add */}
        <div className="space-y-1">
          <span className="block text-[11px] text-ink-secondary">{tr("Source Allowlist", "来源白名单", "來源白名單")}</span>
          <div className="flex items-center gap-1">
            <input
              type="text"
              value={domainInput}
              onChange={(e) => setDomainInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addDomain();
                }
              }}
              placeholder={tr("Add custom domain…", "添加自定义来源域名…", "新增自訂來源網域…")}
              className={`${CONTROL} min-w-0 flex-1`}
            />
            <button
              type="button"
              onClick={addDomain}
              aria-label={tr("Add domain", "添加域名", "新增網域")}
              className="grid size-7 shrink-0 place-items-center rounded-md border border-hairline bg-control text-ink-secondary hover:bg-raised hover:text-ink"
            >
              <Plus size={13} aria-hidden="true" />
            </button>
          </div>
          {domains.length > 0 && (
            <div className="flex flex-wrap gap-1 pt-0.5">
              {domains.map((dom) => (
                <span
                  key={dom}
                  className="inline-flex items-center gap-1 rounded border border-hairline bg-raised px-1.5 py-0.5 font-mono text-[10px] text-ink"
                  translate="no"
                >
                  {dom}
                  <button
                    type="button"
                    onClick={() => setDomains((prev) => prev.filter((x) => x !== dom))}
                    className="text-ink-tertiary hover:text-danger"
                    aria-label={`Remove ${dom}`}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>

        {/* US Equity Date Window (compact inline pair) */}
        {equity && (
          <div className="grid grid-cols-2 gap-1.5">
            <label className="space-y-0.5 text-[10px] text-ink-tertiary">
              {tr("Start", "起始日期", "起始日期")}
              <input type="date" className={`${CONTROL} w-full`} value={eqStartDate} onChange={(e) => setEqStartDate(e.target.value)} />
            </label>
            <label className="space-y-0.5 text-[10px] text-ink-tertiary">
              {tr("End", "结束日期", "結束日期")}
              <input type="date" className={`${CONTROL} w-full`} value={eqEndDate} onChange={(e) => setEqEndDate(e.target.value)} />
            </label>
          </div>
        )}

        {/* Auto Schedule Toggle Switch matching prototype */}
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <span className="text-[11px] text-ink-secondary">{tr("Auto Scheduled Scan", "自动定时扫描与补查", "自動定時掃描與補查")}</span>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            onClick={() => setEnabled((v) => !v)}
            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition ${
              enabled ? "border-accent bg-accent" : "border-hairline bg-control"
            }`}
          >
            <span
              className={`inline-block size-3.5 rounded-full bg-white transition-transform ${
                enabled ? "translate-x-4" : "translate-x-0.5"
              }`}
            />
          </button>
        </div>

        {/* Primary CTA Button: ▶ 立即分析 */}
        <button
          type="button"
          disabled={!accountId || running}
          onClick={onRunScan}
          className="qx-pill-active inline-flex min-h-8 w-full items-center justify-center gap-1.5 rounded-lg border px-3 text-xs font-semibold transition disabled:opacity-55"
        >
          <Play size={12} aria-hidden="true" />
          {running ? tr("Analyzing…", "正在分析…", "正在分析…") : tr("Run Analysis Now", "立即分析", "立即分析")}
        </button>

        {equity && (
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={queueing || !eqReady}
              onClick={() => onCollectEquity("sec")}
              className="min-h-7 rounded-md border border-hairline bg-control px-2 text-[11px] font-medium text-ink hover:bg-raised disabled:opacity-55"
            >
              {tr("Collect SEC", "采集 SEC 公告", "採集 SEC 公告")}
            </button>
            <button
              type="button"
              disabled={queueing || !eqReady}
              onClick={() => onCollectEquity("corporate-actions")}
              className="min-h-7 rounded-md border border-hairline bg-control px-2 text-[11px] font-medium text-ink hover:bg-raised disabled:opacity-55"
            >
              {tr("Corp Actions", "采集公司行为", "採集公司行為")}
            </button>
          </div>
        )}

        <p className="font-mono text-[10px] text-ink-tertiary">
          {tr("Next scan", "下次扫描", "下次掃描")}: {schedule?.next_run_at ? date.format(schedule.next_run_at * 1000) : "—"}
        </p>

        {feedback && <p role="alert" className="text-[11px] text-danger">{feedback}</p>}

        {/* Bottom Highlight Card: 最新发布的宏观摘要 */}
        <button
          type="button"
          onClick={onOpenDigest}
          className="flex w-full items-center justify-between gap-2 rounded-lg border border-accent-border/40 bg-raised/70 p-2.5 text-start transition hover:bg-raised"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="grid size-7 shrink-0 place-items-center rounded-md border border-accent-border/50 bg-control text-accent-text">
              <FileText size={14} aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <span className="block truncate text-[10px] text-ink-secondary">{tr("Latest Published Digest", "最新发布的宏观摘要", "最新發佈的宏觀摘要")}</span>
              <span className="flex items-center gap-1.5 text-xs font-semibold text-ink">
                {activeDigestVersion}
                <span className={`text-[10px] font-normal ${activeDigestVersion !== "—" ? "text-success" : "text-ink-tertiary"}`}>
                  • {activeDigestVersion !== "—" ? tr("Published", "已发布", "已發佈") : tr("Pending", "待发布", "待發佈")}
                </span>
              </span>
              <span className="block truncate font-mono text-[10px] text-ink-tertiary">{activeDigestTime}</span>
            </div>
          </div>
          <ArrowRight size={14} className="shrink-0 text-ink-tertiary" aria-hidden="true" />
        </button>
      </div>
    </section>
  );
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
  const [timelineFilter, setTimelineFilter] = useState<"24h" | "12h" | "major" | "all">("all");
  const [timelinePage, setTimelinePage] = useState(0);
  const [digestPage, setDigestPage] = useState(0);
  const [digestPageSize, setDigestPageSize] = useState(4);
  const [domainPage, setDomainPage] = useState(0);
  const [domainPageSize, setDomainPageSize] = useState(4);
  const [factorPage, setFactorPage] = useState(0);
  const [factorPageSize, setFactorPageSize] = useState(4);
  const [jobPage, setJobPage] = useState(0);
  const [jobPageSize, setJobPageSize] = useState(3);
  const [newsPage, setNewsPage] = useState(0);
  const [newsPageSize, setNewsPageSize] = useState(10);
  const [modal, setModal] = useState<DetailModalState>(null);
  const [revision, refresh] = useState(0);
  const [queueing, setQueueing] = useState(false);
  const [queueError, setQueueError] = useState("");
  const [queueNotice, setQueueNotice] = useState("");
  const [queueReceipt, setQueueReceipt] = useState<{ account: number; job: MacroJob }>();
  const [eqStartDate, setEqStartDate] = useState(() => new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10));
  const [eqEndDate, setEqEndDate] = useState(() => new Date().toISOString().slice(0, 10));

  const locale = intlLocale();
  const language = locale.toLowerCase();
  const tr: Translate = (en, zh, tw) =>
    language.startsWith("zh") ? (language.includes("tw") || language.includes("hant") ? (tw ?? zh) : zh) : en;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });
  const shortTime = new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 4 });

  const normalizedSymbol = symbol.trim().toUpperCase();
  const validSymbol = normalizedSymbol === "" || /^[A-Z0-9][A-Z0-9:._/-]{0,19}$/.test(normalizedSymbol);
  const newsQuery = new URLSearchParams({ hours, limit: String(newsPageSize), offset: String(newsPage * newsPageSize) });
  if (normalizedSymbol) newsQuery.set("symbol", normalizedSymbol);
  if (sentiment) newsQuery.set("sentiment", sentiment);

  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>(`/api/quant/accounts?market_type=${marketScope}`, revision, ACCOUNTS);
  const account = accounts?.data?.accounts.find((item) => String(item.id) === accountId) ?? accounts?.data?.accounts[0];

  const eqCatalog = useQuantQuery<QuantInstrumentCatalog>(
    equity ? "/api/quant/market/instruments?market_type=US_EQUITY" : null,
    revision,
    INSTRUMENTS,
  );
  const eqInstruments = eqCatalog?.data?.instruments ?? [];
  const defaultEqInstrument =
    eqInstruments.find((item) => item.instrument_type !== "EQUITY_REFERENCE" && item.research_eligible === true && Boolean(item.baseline)) ??
    eqInstruments.find((item) => item.instrument_type !== "EQUITY_REFERENCE" && Boolean(item.baseline)) ??
    eqInstruments[0];
  const eqInstrument = eqInstruments.find((item) => item.instrument_id === instrumentId) ?? defaultEqInstrument;
  const eqReady = Boolean(equity && account && eqInstrument);
  const eqStartSec = String(Math.floor(Date.parse(eqStartDate + "T00:00:00Z") / 1_000) || Math.floor(Date.now() / 1_000) - 30 * 86400);
  const eqEndSec = String(Math.floor(Date.parse(eqEndDate + "T23:59:59Z") / 1_000) || Math.floor(Date.now() / 1_000));

  const eqSecQuery = useQuantQuery<{ items: Record<string, unknown>[]; reason?: string | null }>(
    eqReady
      ? "/api/quant/news/equity-sec?" +
          new URLSearchParams({
            account_id: String(account!.id),
            instrument_id: eqInstrument!.instrument_id,
            start: eqStartSec,
            end: eqEndSec,
            limit: "50",
            offset: "0",
          })
      : null,
    revision,
    ARTICLES,
  );
  const eqEventsQuery = useQuantQuery<Record<string, unknown>>(
    eqReady
      ? "/api/quant/news/equity-events?" +
          new URLSearchParams({
            account_id: String(account!.id),
            instrument_id: eqInstrument!.instrument_id,
            start: eqStartSec,
            end: eqEndSec,
            limit: "50",
            offset: "0",
          })
      : null,
    revision,
    NO_LISTS,
  );
  const eqCorpQuery = useQuantQuery<{ items: Record<string, unknown>[]; coverage?: Record<string, unknown> | null; reason?: string | null }>(
    eqReady
      ? "/api/quant/news/equity-corporate-actions?" +
          new URLSearchParams({
            account_id: String(account!.id),
            instrument_id: eqInstrument!.instrument_id,
            start_date: eqStartDate,
            end_date: eqEndDate,
            limit: "50",
            offset: "0",
          })
      : null,
    revision,
    ARTICLES,
  );

  // Shared Macro News Agent APIs (available for both CRYPTO and US_EQUITY accounts)
  const feed = useQuantQuery<QuantPageResult<QuantNewsArticle>>(validSymbol ? "/api/quant/news?" + newsQuery : null, revision, ARTICLES);
  const macroQuery = new URLSearchParams({ limit: "20" });
  if (account) macroQuery.set("account_id", String(account.id));
  if (normalizedSymbol) macroQuery.set("symbol", normalizedSymbol);
  const macro = useQuantQuery<QuantMacroRead>(account && validSymbol ? "/api/quant/news/macro?" + macroQuery : null, revision, MACRO);
  const jobs = useQuantQuery<{ items: MacroJob[] }>(
    account ? "/api/quant/news/macro-jobs?" + new URLSearchParams({ account_id: String(account.id) }) : null,
    revision,
    ARTICLES,
    10_000,
  );
  const schedule = useQuantQuery<{ schedule: QuantMacroSchedule | null }>(
    account ? "/api/quant/news/macro-schedule?" + new URLSearchParams({ account_id: String(account.id) }) : null,
    revision,
    NO_LISTS,
    60_000,
  );
  const marketCtx = useQuantQuery<QuantNewsMarketContext>(
    !equity && normalizedSymbol && validSymbol
      ? "/api/quant/news/market-context?" + new URLSearchParams({ symbol: normalizedSymbol, source: venue, hours })
      : null,
    revision,
    ARTICLES,
  );

  const receipt = queueReceipt?.account === account?.id ? queueReceipt?.job : undefined;
  const latestJob = jobs?.data?.items.find((item) => item.id === receipt?.id) ?? receipt ?? jobs?.data?.items[0];
  const sentimentLabels: Record<string, string> = {
    bullish: tr("Bullish", "利多", "利多"),
    bearish: tr("Bearish", "利空", "利空"),
    neutral: tr("Neutral", "中性", "中性"),
  };
  const jobLabels: Record<string, string> = {
    REQUESTED: tr("Queued", "已排队", "已排隊"),
    RUNNING: tr("Running", "运行中", "執行中"),
    COMPLETED: tr("Completed", "已完成", "已完成"),
    FAILED: tr("Failed", "失败", "失敗"),
  };

  async function queueScan(retryJobId?: string) {
    if (!account) return;
    setQueueing(true);
    setQueueError("");
    setQueueNotice("");
    try {
      const job = await api<MacroJob>("/api/quant/news/macro", {
        method: "POST",
        body: JSON.stringify({ account_id: account.id, hours: Number(hours), retry_job_id: retryJobId }),
      });
      if (job.state === "UNAVAILABLE") setQueueError(job.reason ?? t("quant.unavailable"));
      else {
        setQueueReceipt({ account: account.id, job });
        refresh((value) => value + 1);
      }
    } catch (failure) {
      setQueueError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setQueueing(false);
    }
  }

  async function collectEquity(kind: "sec" | "corporate-actions") {
    if (!account || !eqInstrument) return;
    setQueueing(true);
    setQueueError("");
    setQueueNotice("");
    try {
      const path = kind === "sec" ? "/api/quant/news/equity-sec/collect" : "/api/quant/news/equity-corporate-actions/collect";
      const body =
        kind === "sec"
          ? { account_id: account.id, instrument_id: eqInstrument.instrument_id, start: Number(eqStartSec), end: Number(eqEndSec) }
          : { account_id: account.id, instrument_id: eqInstrument.instrument_id, start_date: eqStartDate, end_date: eqEndDate };
      const reply = await api<Record<string, unknown>>(path, { method: "POST", body: JSON.stringify(body), timeoutMs: 40_000 });
      setQueueNotice(`${kind}: ${JSON.stringify(reply)}`);
      refresh((value) => value + 1);
    } catch (failure) {
      setQueueError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setQueueing(false);
    }
  }

  // Real data aggregation for both CRYPTO and US_EQUITY
  const digests = macro?.data?.items ?? [];
  const activeDigestIndex = Math.max(
    0,
    digests.findIndex((d) => String(d.id) === selectedDigestId),
  );
  const activeDigest = digests[activeDigestIndex] ?? digests[0];
  const activeDigestVersion = activeDigest ? `v${digests.length - activeDigestIndex}.0` : "—";
  const activeDigestTime = activeDigest ? date.format(activeDigest.available_at * 1000) : "—";
  const summaryObj = activeDigest ? objectFields(activeDigest.summary) : {};
  const factsMap = new Map((activeDigest?.facts ?? []).map((f) => [String(f.id), f]));

  const eqSecItems = eqSecQuery?.data?.items ?? [];
  const eqCorpItems = eqCorpQuery?.data?.items ?? [];
  const eqSharedEvents = (() => {
    const raw = eqEventsQuery?.data;
    if (!raw) return [] as Record<string, unknown>[];
    if (Array.isArray(raw.items)) return raw.items.map(objectFields);
    if (Array.isArray(raw.events)) return raw.events.map(objectFields);
    return [] as Record<string, unknown>[];
  })();

  const digestRawEvents = Array.isArray(summaryObj.events) ? summaryObj.events.map(objectFields) : [];
  const digestTimelineCards: TimelineCardItem[] = digestRawEvents.map((ev, idx) => {
    const sourceIds = Array.isArray(ev.source_ids) ? [...new Set(ev.source_ids.map(String))] : [];
    const firstFact = sourceIds.length ? factsMap.get(sourceIds[0]!) : undefined;
    const ts = firstFact?.available_at ?? activeDigest?.available_at;
    return {
      id: `digest-ev-${idx}`,
      severity: normalizeSeverity(displayText(ev.severity)),
      category: displayText(ev.category) || "MACRO",
      title: displayText(ev.title) || tr("Macro Event", "宏观事件", "宏觀事件"),
      summary: displayText(ev.summary),
      sourceCount: sourceIds.length || 1,
      timeText: ts ? shortTime.format(ts * 1000) : "—",
      sourceIds,
    };
  });

  const equityTimelineCards: TimelineCardItem[] = [
    ...eqSharedEvents.map((item, idx) => ({
      id: `eq-shared-${idx}`,
      severity: normalizeSeverity(displayText(item.severity) || "MEDIUM"),
      category: displayText(item.category) || "MACRO",
      title: displayText(item.title) || displayText(item.event_type) || displayText(item.headline) || tr("Shared Macro Event", "共享宏观事件", "共享宏觀事件"),
      summary: displayText(item.summary) || displayText(item.description) || "",
      sourceCount: 1,
      timeText: displayText(item.published_at) || displayText(item.available_at) || eqEndDate.slice(5),
      sourceIds: [],
    })),
    ...eqSecItems.map((item, idx) => ({
      id: `eq-sec-${idx}`,
      severity: (displayText(item.form).includes("8-K") || displayText(item.form).includes("10-K") ? "HIGH" : "MEDIUM") as TimelineCardItem["severity"],
      category: displayText(item.form) || "SEC",
      title: `${displayText(item.form) || "SEC"} · ${displayText(item.title) || displayText(item.accession_number) || eqInstrument?.venue_symbol || "Filing"}`,
      summary: displayText(item.description) || displayText(item.filing_date) || "",
      sourceCount: 1,
      timeText: displayText(item.filing_date).slice(5) || "—",
      sourceIds: [],
    })),
    ...eqCorpItems.map((item, idx) => ({
      id: `eq-corp-${idx}`,
      severity: "MEDIUM" as const,
      category: displayText(item.action_type) || "CORP",
      title: `${displayText(item.action_type) || tr("Corporate Action", "公司行为", "公司行為")} · ${eqInstrument?.venue_symbol ?? ""}`,
      summary: displayText(item.description) || displayText(item.ex_date) || displayText(item.effective_date) || "",
      sourceCount: 1,
      timeText: (displayText(item.ex_date) || displayText(item.effective_date)).slice(5) || "—",
      sourceIds: [],
    })),
    ...digestTimelineCards,
  ];

  const allTimelineCards = equity ? equityTimelineCards : digestTimelineCards;
  const filteredTimelineCards = allTimelineCards.filter((card) => {
    if (timelineFilter === "major") return card.severity === "HIGH" || card.severity === "MEDIUM";
    return true;
  });

  const timelinePageSize = 6;
  const safeTimelinePage = Math.min(timelinePage, Math.max(0, Math.ceil(filteredTimelineCards.length / timelinePageSize) - 1));
  const visibleTimelineCards = filteredTimelineCards.slice(safeTimelinePage * timelinePageSize, (safeTimelinePage + 1) * timelinePageSize);

  const narrative =
    (activeDigest ? displayText(summaryObj.summary) || displayText(activeDigest.summary) : "") ||
    (equity && (eqSecItems.length || eqCorpItems.length || eqSharedEvents.length)
      ? `${eqInstrument?.venue_symbol ?? "US_EQUITY"} (${eqStartDate} – ${eqEndDate}): ${eqSecItems.length} ${tr("SEC filings", "份 SEC 公告", "份 SEC 公告")}, ${eqCorpItems.length} ${tr("corporate actions", "条公司行为", "條公司行為")}, ${eqSharedEvents.length} ${tr("shared macro events", "条共享宏观事件", "條共享宏觀事件")}。`
      : "");
  const outlook =
    displayText(summaryObj.risk_outlook) ||
    displayText(summaryObj.key_drivers) ||
    (equity ? eqCorpQuery?.data?.reason || eqSecQuery?.data?.reason || "" : "");
  const uncertainty: string[] = Array.isArray(summaryObj.uncertainty)
    ? summaryObj.uncertainty.filter((e): e is string => typeof e === "string")
    : equity && eqSecQuery?.data?.reason
      ? [eqSecQuery.data.reason]
      : [];
  const pressureHighlights = allTimelineCards
    .filter((c) => c.severity === "HIGH" || c.severity === "MEDIUM")
    .slice(0, 3)
    .map((c) => `${c.title}${c.summary ? `：${c.summary}` : ""}`);
  const marketTransmission =
    displayText(summaryObj.crypto_impact) ||
    displayText(summaryObj.market_impact) ||
    displayText(summaryObj.asset_impact) ||
    (equity
      ? eqSecItems.length || eqCorpItems.length
        ? `${eqInstrument?.venue_symbol ?? "US_EQUITY"} ${tr("issuer disclosures", "发行人披露与事件")}: ${eqSecItems.length} SEC · ${eqCorpItems.length} ${tr("corporate actions", "公司行为")} · ${eqSharedEvents.length} ${tr("macro events", "宏观事件")}`
        : ""
      : activeDigest?.facts.length
        ? activeDigest.facts
            .slice(0, 3)
            .map((f) => f.title || f.source || String(f.id))
            .join("；")
        : "");

  // Source domain breakdown table rows
  const domainMap = new Map<string, number>();
  for (const article of feed?.data?.items ?? []) {
    if (article.source_domain) domainMap.set(article.source_domain, (domainMap.get(article.source_domain) ?? 0) + 1);
  }
  for (const fact of activeDigest?.facts ?? []) {
    const dom = fact.source || (fact.url ? (() => { try { return new URL(fact.url).hostname.replace(/^www\./, ""); } catch { return ""; } })() : "");
    if (dom) domainMap.set(dom, (domainMap.get(dom) ?? 0) + 1);
  }
  if (equity) {
    if (eqSecItems.length > 0) domainMap.set("sec.gov (EDGAR)", eqSecItems.length);
    if (eqCorpItems.length > 0) domainMap.set("equity-corporate-actions", eqCorpItems.length);
    if (eqSharedEvents.length > 0) domainMap.set("shared-macro-events", eqSharedEvents.length);
  }
  const domainRows: DomainRow[] = Array.from(domainMap.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([domain, count]) => ({
      domain,
      kind: domainKindLabel(domain, tr),
      status: activeDigest?.facts.some((f) => f.source === domain) ? tr("Cited", "已引用", "已引用") : tr("Collected", "已采集", "已採集"),
      count,
    }));

  const factorRows = macro?.data?.factors ?? [];
  const jobItems = jobs?.data?.items ?? [];

  const newsCount = equity
    ? eqSecItems.length + eqCorpItems.length + eqSharedEvents.length + (feed?.data?.items.length ?? 0)
    : activeDigest?.facts.length || feed?.data?.items.length || 0;
  const highEventCount = allTimelineCards.filter((c) => c.severity === "HIGH").length;
  const factsCount = activeDigest?.facts.length ?? 0;
  const factorCount = factorRows.length;
  const domainsCount = domainRows.length;

  // Paginated slices for bottom 3 tables + scan task strip
  const safeDigestPage = Math.min(digestPage, Math.max(0, Math.ceil(digests.length / digestPageSize) - 1));
  const pagedDigests = digests.slice(safeDigestPage * digestPageSize, (safeDigestPage + 1) * digestPageSize);

  const safeDomainPage = Math.min(domainPage, Math.max(0, Math.ceil(domainRows.length / domainPageSize) - 1));
  const pagedDomains = domainRows.slice(safeDomainPage * domainPageSize, (safeDomainPage + 1) * domainPageSize);

  const safeFactorPage = Math.min(factorPage, Math.max(0, Math.ceil(factorRows.length / factorPageSize) - 1));
  const pagedFactors = factorRows.slice(safeFactorPage * factorPageSize, (safeFactorPage + 1) * factorPageSize);

  const safeJobPage = Math.min(jobPage, Math.max(0, Math.ceil(jobItems.length / jobPageSize) - 1));
  const pagedJobs = jobItems.slice(safeJobPage * jobPageSize, (safeJobPage + 1) * jobPageSize);

  const anyError =
    queueError ||
    jobs?.error ||
    macro?.error ||
    accounts?.error ||
    schedule?.error ||
    eqSecQuery?.error ||
    eqEventsQuery?.error ||
    eqCorpQuery?.error;

  return (
    <section className="qx-page qx-page-fit !gap-2">
      {/* Prototype Top Header Bar */}
      <header className="qx-card shrink-0 flex flex-wrap items-center justify-between gap-2 px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-accent-border/45 bg-raised text-accent-text">
            <Globe2 size={16} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold tracking-tight text-ink sm:text-base">
                Macro News Agent · {tr("Macro Intelligence Center", "宏观情报中心", "宏觀情報中心")}
              </h2>
              <span className="rounded-md border border-accent-border/40 bg-raised px-1.5 py-0.5 text-[10px] font-medium text-accent-text">
                {equity ? tr("US Equity", "美股代币", "美股代幣") : tr("Crypto", "加密市场", "加密市場")}
              </span>
            </div>
            <p className="truncate text-[11px] text-ink-secondary">
              {equity
                ? tr(
                    "US Equity SEC filings, corporate actions & shared macro scan — structured digest written to GBrain.",
                    "美股代币 SEC 公告、公司行为与 12h / 24h 宏观扫描，生成结构化摘要并写入 GBrain。",
                    "美股代幣 SEC 公告、公司行為與宏觀掃描，生成結構化摘要並寫入 GBrain。",
                  )
                : tr(
                    "12h / 24h macro scan, major event follow-ups, structured digest written to GBrain.",
                    "12h / 24h 宏观扫描，重大事件按需补查，生成结构化摘要并写入 GBrain。",
                    "12h / 24h 宏觀掃描，重大事件按需補查，生成結構化摘要並寫入 GBrain。",
                  )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <select
            aria-label={t("quant.account")}
            className={CONTROL}
            value={account?.id ?? ""}
            disabled={!account || queueing}
            onChange={(event) => {
              setAccountId(event.target.value);
              setQueueError("");
            }}
          >
            {!account && <option value="">—</option>}
            {accounts?.data?.accounts.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
          {equity && (
            <select
              aria-label={t("quant.symbol")}
              className={CONTROL}
              value={eqInstrument?.instrument_id ?? ""}
              disabled={!eqInstrument}
              onChange={(event) => setInstrumentId(event.target.value)}
            >
              {!eqInstrument && <option value="">—</option>}
              {eqInstruments.map((item) => (
                <option key={item.instrument_id} value={item.instrument_id} translate="no">
                  {item.venue_symbol} · {item.venue}
                  {item.research_eligible ? " ★" : ""}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className={`${CONTROL} inline-flex items-center gap-1 hover:bg-raised`}
            onClick={() => refresh((v) => v + 1)}
          >
            <RefreshCw size={12} aria-hidden="true" />
            {tr("Refresh", "刷新", "重新整理")}
          </button>
          <a
            href={quantHref("strategy", account?.id, marketScope)}
            className={`${CONTROL} inline-flex items-center gap-1 hover:bg-raised`}
          >
            <Play size={11} aria-hidden="true" />
            {tr("Autonomous Research", "进入自主研究", "進入自主研究")}
          </a>
          <a
            href={quantHref("strategy", account?.id, marketScope)}
            className="qx-pill-active inline-flex min-h-7 items-center gap-1 rounded-md border px-2.5 text-xs font-medium"
          >
            <Plus size={12} aria-hidden="true" />
            {tr("New Research", "新建研究", "新建研究")}
          </a>
        </div>
      </header>

      {anyError && (
        <p role="alert" className="shrink-0 truncate rounded-lg border border-danger/40 bg-card px-3 py-1 text-xs text-danger">
          {anyError}
        </p>
      )}
      {queueNotice && (
        <p role="status" className="shrink-0 truncate rounded-lg border border-hairline bg-card px-3 py-1 text-xs text-ink">
          {queueNotice}
        </p>
      )}

      {/* TIER 1: Upper 3-Column Command Workspace (Schedule | Timeline + 5-Pillar Summary & 6-Step Pipeline | 6 Right KPI Cards) */}
      <div className="grid min-h-0 flex-[1.75] gap-2 lg:grid-cols-[clamp(230px,18.5cqw,310px)_minmax(0,1fr)_clamp(200px,15.5cqw,275px)]">
        {/* Left Column: 调度与策略 */}
        <ScheduleStrategyPanel
          key={`${marketScope}:${account?.id ?? "none"}:${schedule?.data?.schedule?.revision ?? 0}`}
          accountId={account?.id}
          equity={equity}
          schedule={schedule?.data?.schedule ?? null}
          eqStartDate={eqStartDate}
          eqEndDate={eqEndDate}
          setEqStartDate={setEqStartDate}
          setEqEndDate={setEqEndDate}
          eqReady={eqReady}
          eqInstrumentSymbol={eqInstrument?.venue_symbol}
          activeDigestVersion={activeDigestVersion}
          activeDigestTime={activeDigestTime}
          queueing={queueing}
          latestJob={latestJob}
          onRunScan={() => void queueScan()}
          onCollectEquity={(kind) => void collectEquity(kind)}
          onOpenDigest={() => setModal({ kind: "digest" })}
          onSaved={() => refresh((v) => v + 1)}
          tr={tr}
          date={date}
        />

        {/* Center Column: Horizontal Event Timeline Cards + 5-Pillar Structured Macro Summary + 6-Step Pipeline */}
        <div className="flex min-h-0 min-w-0 flex-col gap-2">
          {/* Card 1: 宏观事件时间线 (Horizontal Card Strip) */}
          <section className="qx-card shrink-0 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3 py-1.5">
              <div className="flex items-center gap-2">
                <h3 className="flex items-center gap-1.5 text-xs font-semibold text-ink sm:text-sm">
                  <Activity size={14} className="text-accent-text" aria-hidden="true" />
                  {tr("Macro Event Timeline", "宏观事件时间线", "宏觀事件時間線")}
                </h3>
                <span className="rounded bg-raised px-1.5 py-0.5 font-mono text-[10px] text-ink-secondary">
                  {filteredTimelineCards.length}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1 text-[11px]">
                {(
                  [
                    ["24h", tr("24h", "最近 24h", "最近 24h")],
                    ["12h", tr("12h", "最近 12h", "最近 12h")],
                    ["major", tr("Major", "重大事件", "重大事件")],
                    ["all", tr("All", "全部事件", "全部事件")],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => {
                      setTimelineFilter(key);
                      setTimelinePage(0);
                      if (key === "24h" || key === "12h") setHours(key === "12h" ? "12" : "24");
                    }}
                    className={`rounded-md border px-2 py-0.5 font-medium transition ${
                      timelineFilter === key
                        ? "qx-pill-active"
                        : "border-hairline bg-control text-ink-secondary hover:text-ink"
                    }`}
                  >
                    {label}
                  </button>
                ))}
                {filteredTimelineCards.length > timelinePageSize && (
                  <div className="ms-1 inline-flex items-center gap-1">
                    <button
                      type="button"
                      disabled={safeTimelinePage === 0}
                      onClick={() => setTimelinePage((p) => Math.max(0, p - 1))}
                      className="rounded border border-hairline bg-control px-1.5 py-0.5 text-[10px] text-ink disabled:opacity-40"
                    >
                      ‹
                    </button>
                    <span className="font-mono text-[10px] text-ink-secondary">
                      {safeTimelinePage + 1}/{Math.max(1, Math.ceil(filteredTimelineCards.length / timelinePageSize))}
                    </span>
                    <button
                      type="button"
                      disabled={(safeTimelinePage + 1) * timelinePageSize >= filteredTimelineCards.length}
                      onClick={() => setTimelinePage((p) => p + 1)}
                      className="rounded border border-hairline bg-control px-1.5 py-0.5 text-[10px] text-ink disabled:opacity-40"
                    >
                      ›
                    </button>
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => setModal({ kind: "news" })}
                  className="ms-1 rounded-md border border-accent-border/45 bg-raised px-2 py-0.5 text-[11px] font-medium text-accent-text hover:bg-raised-hover"
                >
                  {tr("All News →", "查看全部新闻→", "檢視全部新聞→")}
                </button>
              </div>
            </div>

            <div className="p-2">
              {visibleTimelineCards.length > 0 ? (
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 xl:grid-cols-6">
                  {visibleTimelineCards.map((card) => {
                    const meta = severityMeta(card.severity, tr);
                    return (
                      <button
                        key={card.id}
                        type="button"
                        onClick={() => setModal({ kind: "event", event: card })}
                        className={`flex h-24 flex-col justify-between rounded-lg border ${meta.border} bg-control/90 p-2 text-start transition hover:border-accent-border hover:bg-raised`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className={`inline-flex items-center gap-1 text-[10px] font-semibold ${meta.text}`}>
                            <span className={`size-1.5 rounded-full ${meta.dot}`} />
                            {meta.label}
                          </span>
                          <CategoryGlyph category={card.category} />
                        </div>
                        <div className="min-w-0">
                          <p className="line-clamp-1 text-[11px] font-semibold text-ink">{card.title}</p>
                          <p className="mt-0.5 line-clamp-2 text-[10px] leading-tight text-ink-secondary">
                            {card.summary || card.category}
                          </p>
                        </div>
                        <div className="flex items-center justify-between gap-1 font-mono text-[9px] text-ink-tertiary">
                          <span className="truncate">
                            {card.sourceCount} {tr("src", "条新闻来源", "條新聞來源")}
                          </span>
                          <span className="shrink-0">{card.timeText}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="flex h-20 items-center justify-center rounded-lg border border-dashed border-hairline bg-control/40 px-3 text-xs text-ink-tertiary">
                  {account && !macro
                    ? t("factor.loading")
                    : tr(
                        "No macro events in the current digest yet. Click Run Analysis Now to generate structured timeline cards.",
                        "当前尚无已发布宏观事件，点击左侧「立即分析」或采集公告后将横向展示时间线事件卡片。",
                        "目前尚無已發佈宏觀事件，點擊「立即分析」後將展示時間線卡片。",
                      )}
                </div>
              )}
            </div>
          </section>

          {/* Card 2: 结构化宏观摘要 (5 Color-Coded Vertical Pillars + 6-Step Pipeline) */}
          <section className="qx-card flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3 py-1.5">
              <h3 className="flex items-center gap-1.5 text-xs font-semibold text-ink sm:text-sm">
                <Layers size={14} className="text-accent-text" aria-hidden="true" />
                {tr("Structured Macro Digest", "结构化宏观摘要", "結構化宏觀摘要")}
              </h3>
              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <span className="font-mono text-ink-secondary">
                  {activeDigestVersion} · {activeDigestTime}
                </span>
                <button
                  type="button"
                  onClick={() => setModal({ kind: "digest" })}
                  className="rounded-md border border-accent-border/45 bg-raised px-2 py-0.5 text-[11px] font-medium text-accent-text hover:bg-raised-hover"
                >
                  {tr("Full Digest", "查看完整摘要", "檢視完整摘要")}
                </button>
              </div>
            </div>

            {/* 5 Color-Coded Vertical Pillar Cards */}
            <div className="grid min-h-0 flex-1 grid-cols-1 gap-2 overflow-auto p-2.5 sm:grid-cols-2 lg:grid-cols-5">
              {/* 1. Green: 宏观定调 */}
              <div className="flex min-h-24 flex-col overflow-hidden rounded-lg border border-emerald-500/35 bg-emerald-500/5 p-2.5">
                <h4 className="shrink-0 flex items-center gap-1 text-[11px] font-semibold text-success">
                  <TrendingUp size={12} aria-hidden="true" />
                  {tr("Macro Stance", "宏观定调", "宏觀定調")}
                </h4>
                <div className="mt-1.5 min-h-0 flex-1 overflow-auto text-[11px] leading-relaxed text-ink-secondary">
                  {narrative || tr("Awaiting published macro stance.", "尚无已发布宏观定调，运行分析后自动生成。", "尚無已發佈宏觀定調。")}
                </div>
              </div>

              {/* 2. Purple: 关键驱动 / 风险展望 */}
              <div className="flex min-h-24 flex-col overflow-hidden rounded-lg border border-violet-500/35 bg-violet-500/5 p-2.5">
                <h4 className="shrink-0 flex items-center gap-1 text-[11px] font-semibold text-violet-400">
                  <Sparkles size={12} aria-hidden="true" />
                  {tr("Risk Outlook", "政策与风险展望", "政策與風險展望")}
                </h4>
                <div className="mt-1.5 min-h-0 flex-1 overflow-auto text-[11px] leading-relaxed text-ink-secondary">
                  {outlook || tr("No risk outlook recorded.", "尚无政策与风险展望记录。", "尚無風險展望記錄。")}
                </div>
              </div>

              {/* 3. Cyan/Blue: 不确定性 */}
              <div className="flex min-h-24 flex-col overflow-hidden rounded-lg border border-sky-500/35 bg-sky-500/5 p-2.5">
                <h4 className="shrink-0 flex items-center gap-1 text-[11px] font-semibold text-accent-text">
                  <ShieldAlert size={12} aria-hidden="true" />
                  {tr("Uncertainties", "不确定性因素", "不確定性因素")}
                </h4>
                <div className="mt-1.5 min-h-0 flex-1 overflow-auto text-[11px] leading-relaxed text-ink-secondary">
                  {uncertainty.length > 0 ? (
                    <ul className="list-disc space-y-1 ps-3.5">
                      {uncertainty.map((item, i) => (
                        <li key={i}>{item}</li>
                      ))}
                    </ul>
                  ) : (
                    <span>{tr("No uncertainty alerts.", "当前无待补查的不确定性记录。", "目前無不確定性記錄。")}</span>
                  )}
                </div>
              </div>

              {/* 4. Rose: 市场压力 / 重点事件 */}
              <div className="flex min-h-24 flex-col overflow-hidden rounded-lg border border-rose-500/35 bg-rose-500/5 p-2.5">
                <h4 className="shrink-0 flex items-center gap-1 text-[11px] font-semibold text-danger">
                  <Flame size={12} aria-hidden="true" />
                  {equity ? tr("Equity & Risk Pressure", "美股事件与压力", "美股事件與壓力") : tr("Market Pressure", "风险与市场压力", "風險與市場壓力")}
                </h4>
                <div className="mt-1.5 min-h-0 flex-1 overflow-auto text-[11px] leading-relaxed text-ink-secondary">
                  {pressureHighlights.length > 0 ? (
                    <ul className="list-disc space-y-1 ps-3.5">
                      {pressureHighlights.map((item, i) => (
                        <li key={i}>{item}</li>
                      ))}
                    </ul>
                  ) : (
                    <span>{tr("No high-severity pressure events.", "当前暂无高/中级别宏观压力事件。", "目前暫無高/中級別壓力事件。")}</span>
                  )}
                </div>
              </div>

              {/* 5. Amber: 对 BTC/ETH 或美股代币的传导 */}
              <div className="flex min-h-24 flex-col overflow-hidden rounded-lg border border-amber-500/35 bg-amber-500/5 p-2.5">
                <h4 className="shrink-0 flex items-center gap-1 text-[11px] font-semibold text-warning">
                  <Coins size={12} aria-hidden="true" />
                  {equity
                    ? tr("US Equity Transmission", "对美股代币的传导", "對美股代幣的傳導")
                    : tr("Crypto Transmission", "对 BTC/ETH 的传导", "對 BTC/ETH 的傳導")}
                </h4>
                <div className="mt-1.5 min-h-0 flex-1 overflow-auto text-[11px] leading-relaxed text-ink-secondary">
                  {marketTransmission ||
                    tr("Asset transmission notes will appear once digest citations arrive.", "摘要发布后将展示资产传导路径与引用证据。", "摘要發佈後將展示資產傳導路徑。")}
                </div>
              </div>
            </div>

            {/* 6-Step Horizontal Pipeline Flow matching prototype */}
            <div className="shrink-0 border-t border-hairline bg-panel/35 px-2.5 py-2">
              <div className="mb-1.5 flex items-center justify-between text-[10px] text-ink-tertiary">
                <span className="font-medium text-ink-secondary">{tr("Intelligence Generation Pipeline", "情报生成流水线", "情報生成流水線")}</span>
                <span>
                  {activeDigest
                    ? `${tr("Verified sources", "已核验引用")} ${factsCount} · ${activeDigestTime}`
                    : tr("Awaiting next run", "等待下一次扫描入库", "等待下一次掃描入庫")}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">
                {[
                  {
                    icon: Search,
                    title: tr("News Collect", "新闻采集", "新聞採集"),
                    stat: `${newsCount} ${tr("items", "条", "條")}`,
                    highlight: false,
                  },
                  {
                    icon: Brain,
                    title: tr("AI Analysis", "AI 分析", "AI 分析"),
                    stat: `${allTimelineCards.length} ${tr("events", "条事件", "條事件")}`,
                    highlight: true,
                  },
                  {
                    icon: Filter,
                    title: tr("Cluster", "去重与聚类", "去重與聚類"),
                    stat: `${domainsCount} ${tr("domains", "个域名", "個網域")}`,
                    highlight: false,
                  },
                  {
                    icon: CheckCircle2,
                    title: tr("Verify", "来源核验", "來源核驗"),
                    stat: `${factsCount} ${tr("facts", "条核验", "條核驗")}`,
                    highlight: false,
                  },
                  {
                    icon: FileText,
                    title: tr("Publish", "发布摘要", "發佈摘要"),
                    stat: activeDigest ? `${activeDigestVersion}` : tr("Pending", "待发布", "待發佈"),
                    highlight: false,
                  },
                  {
                    icon: Database,
                    title: tr("Write GBrain", "写入 GBrain", "寫入 GBrain"),
                    stat: `${factorCount} ${tr("factors", "个因子", "個因子")}`,
                    highlight: false,
                  },
                ].map((step) => {
                  const Icon = step.icon;
                  return (
                    <div
                      key={step.title}
                      className={`flex flex-col items-center justify-center rounded-lg border px-2 py-1.5 text-center ${
                        step.highlight
                          ? "border-violet-400/60 bg-violet-500/15 shadow-[0_0_12px_rgba(139,92,246,0.2)]"
                          : "border-hairline bg-control/85"
                      }`}
                    >
                      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-ink">
                        <Icon size={11} className={step.highlight ? "text-violet-300" : "text-accent-text"} aria-hidden="true" />
                        <span className="truncate">{step.title}</span>
                      </span>
                      <span className="mt-0.5 truncate font-mono text-[10px] text-ink-secondary">{step.stat}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        </div>

        {/* Right Column: 6 Stacked Stat Cards matching exact prototype */}
        <aside className="flex min-h-0 flex-col gap-1.5 overflow-auto pe-0.5">
          {[
            {
              label: tr("Latest Digest Status", "最新摘要状态", "最新摘要狀態"),
              value: activeDigest ? `${tr("Digest", "宏观摘要", "宏觀摘要")} ${activeDigestVersion}` : "—",
              sub: activeDigest ? `• ${tr("Published", "已发布", "已發佈")} ${activeDigestTime}` : tr("Not published", "暂无已发布摘要", "暫無摘要"),
              tone: "text-success",
              action: () => setModal({ kind: "digest" }),
            },
            {
              label: tr("Scanned News Count", "本轮扫描新闻数", "本輪掃描新聞數"),
              value: `${newsCount} ${tr("items", "条", "條")}`,
              sub: `${tr("Covering", "覆盖来源", "覆蓋來源")} ${domainsCount} ${tr("domains", "个域名", "個網域")}`,
              tone: "text-ink",
              action: () => setModal({ kind: "news" }),
            },
            {
              label: tr("Major Events", "重大事件", "重大事件"),
              value: `${highEventCount} ${tr("events", "个", "個")}`,
              sub: `${allTimelineCards.length} ${tr("total timeline events", "条时间线事件", "條時間線事件")}`,
              tone: highEventCount > 0 ? "text-warning" : "text-ink",
              action: () => {
                setTimelineFilter("major");
                setTimelinePage(0);
              },
            },
            {
              label: tr("Verified Citations", "已核查来源", "已核查來源"),
              value: `${factsCount} ${tr("sources", "个", "個")}`,
              sub: tr("Cited digest evidence", "摘要引用核验证据", "摘要引用核驗證據"),
              tone: "text-accent-text",
              action: () => setModal({ kind: "news" }),
            },
            {
              label: equity ? tr("SEC / Corp Records", "SEC / 公司行为", "SEC / 公司行為") : tr("Active Factors", "已生成因子", "已生成因子"),
              value: equity ? `${eqSecItems.length} / ${eqCorpItems.length}` : `${factorCount} ${tr("factors", "个", "個")}`,
              sub: equity ? `${eqSharedEvents.length} ${tr("shared macro", "条共享宏观", "條共享宏觀")}` : tr("Ready for strategy lab", "可供因子策略实验室调用", "可供策略實驗室調用"),
              tone: "text-ink",
              action: () => setModal({ kind: "news" }),
            },
            {
              label: tr("GBrain Write Status", "GBrain 写入状态", "GBrain 寫入狀態"),
              value:
                factorCount > 0
                  ? tr("Synced", "已同步写入", "已同步寫入")
                  : activeDigest
                    ? tr("Digest Ready", "等待因子归档", "等待因子歸檔")
                    : tr("Waiting", "等待归档", "等待歸檔"),
              sub: `${tr("Synced factors", "已同步因子", "已同步因子")} ${factorCount}`,
              tone: factorCount > 0 ? "text-success" : "text-accent-text",
              action: () => setModal({ kind: "digest" }),
            },
          ].map((stat) => (
            <div key={stat.label} className="qx-card flex min-h-[60px] shrink-0 flex-1 flex-col justify-center gap-0.5 px-2.5 py-1.5">
              <div className="flex items-center justify-between gap-2 leading-tight">
                <span className="truncate text-[11px] font-medium text-ink-secondary">{stat.label}</span>
                <button type="button" onClick={stat.action} className="shrink-0 text-[10px] text-accent-text hover:underline">
                  {tr("Details", "查看详情", "檢視詳情")}
                </button>
              </div>
              <strong className={`truncate text-sm font-bold leading-tight tabular-nums ${stat.tone}`}>{stat.value}</strong>
              <span className="truncate text-[10px] leading-tight text-ink-tertiary">{stat.sub}</span>
            </div>
          ))}
        </aside>
      </div>

      {/* TIER 2: Middle-Bottom 3-Column Table Row (摘要历史版本 | 来源与可信度 | Autonomous Quant Researcher 因子集) */}
      <div className="grid min-h-0 flex-[0.9] gap-2 lg:grid-cols-3">
        {/* Table 1: 摘要历史版本 */}
        <section className="qx-card flex min-h-0 flex-col overflow-hidden">
          <div className="shrink-0 flex items-center justify-between border-b border-hairline px-3 py-1.5">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-ink">
              <History size={13} className="text-accent-text" aria-hidden="true" />
              {tr("Digest History Versions", "摘要历史版本", "摘要歷史版本")}
            </h3>
            <button
              type="button"
              onClick={() => setModal({ kind: "digest" })}
              className="rounded border border-hairline bg-control px-2 py-0.5 text-[10px] text-ink-secondary hover:bg-raised hover:text-ink"
            >
              {tr("All Versions", "查看全部版本", "檢視全部版本")}
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            <table className="w-full text-start text-[11px] tabular-nums">
              <thead className="sticky top-0 z-10 bg-panel text-ink-secondary">
                <tr>
                  <th className="px-2.5 py-1.5 text-start">{tr("Ver", "版本号", "版本號")}</th>
                  <th className="px-2.5 py-1.5 text-start">{tr("Published", "发布时间", "發佈時間")}</th>
                  <th className="px-2.5 py-1.5 text-end">{tr("Sources", "来源数", "來源數")}</th>
                  <th className="px-2.5 py-1.5 text-start">{tr("Status", "状态", "狀態")}</th>
                  <th className="px-2.5 py-1.5 text-end">{tr("Action", "操作", "操作")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-hairline">
                {pagedDigests.length > 0 ? (
                  pagedDigests.map((item, idx) => {
                    const verNum = digests.length - (safeDigestPage * digestPageSize + idx);
                    const isSel = activeDigest?.id === item.id;
                    return (
                      <tr key={item.id} className={isSel ? "bg-raised/70" : "hover:bg-raised/40"}>
                        <td className="px-2.5 py-1.5 font-mono font-semibold text-ink">v{verNum}.0</td>
                        <td className="whitespace-nowrap px-2.5 py-1.5 font-mono text-ink-secondary">{date.format(item.available_at * 1000)}</td>
                        <td className="px-2.5 py-1.5 text-end font-mono text-ink">{item.facts.length}</td>
                        <td className="px-2.5 py-1.5 text-success">• {tr("Published", "已发布", "已發佈")}</td>
                        <td className="px-2.5 py-1.5 text-end">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedDigestId(String(item.id));
                              setTimelinePage(0);
                            }}
                            className="rounded border border-hairline bg-control px-1.5 py-0.5 text-[10px] text-accent-text hover:bg-raised"
                          >
                            {tr("View", "查看", "檢視")}
                          </button>
                        </td>
                      </tr>
                    );
                  })
                ) : (
                  <tr>
                    <td colSpan={5} className="p-4 text-center text-ink-tertiary">
                      {tr("No digest history yet.", "尚无历史摘要版本。", "尚無歷史摘要版本。")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <QuantPagination
            page={safeDigestPage}
            pageSize={digestPageSize}
            total={digests.length}
            pageSizes={[4, 10, 20]}
            onPageChange={setDigestPage}
            onPageSizeChange={(n) => {
              setDigestPageSize(n);
              setDigestPage(0);
            }}
          />
        </section>

        {/* Table 2: 来源与可信度 */}
        <section className="qx-card flex min-h-0 flex-col overflow-hidden">
          <div className="shrink-0 flex items-center justify-between border-b border-hairline px-3 py-1.5">
            <h3 className="flex items-center gap-1.5 text-xs font-semibold text-ink">
              <ShieldAlert size={13} className="text-accent-text" aria-hidden="true" />
              {tr("Sources & Credibility", "来源与可信度", "來源與可信度")}
            </h3>
            <button
              type="button"
              onClick={() => setModal({ kind: "news" })}
              className="rounded border border-hairline bg-control px-2 py-0.5 text-[10px] text-ink-secondary hover:bg-raised hover:text-ink"
            >
              {tr("All Sources", "查看全部来源", "檢視全部來源")}
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            <table className="w-full text-start text-[11px] tabular-nums">
              <thead className="sticky top-0 z-10 bg-panel text-ink-secondary">
                <tr>
                  <th className="px-2.5 py-1.5 text-start">{tr("Domain", "来源域名", "來源網域")}</th>
                  <th className="px-2.5 py-1.5 text-start">{tr("Type", "类型", "類型")}</th>
                  <th className="px-2.5 py-1.5 text-start">{tr("Status", "核验状态", "核驗狀態")}</th>
                  <th className="px-2.5 py-1.5 text-end">{tr("Count", "文章数", "文章數")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-hairline">
                {pagedDomains.length > 0 ? (
                  pagedDomains.map((row) => (
                    <tr key={row.domain} className="hover:bg-raised/40">
                      <td className="max-w-36 truncate px-2.5 py-1.5 font-mono text-ink" title={row.domain} translate="no">
                        {row.domain}
                      </td>
                      <td className="px-2.5 py-1.5 text-ink-secondary">{row.kind}</td>
                      <td className="px-2.5 py-1.5 text-accent-text">{row.status}</td>
                      <td className="px-2.5 py-1.5 text-end font-mono text-ink">{row.count}</td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={4} className="p-4 text-center text-ink-tertiary">
                      {tr("No source domains observed yet.", "暂无来源域名统计。", "暫無來源網域統計。")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <QuantPagination
            page={safeDomainPage}
            pageSize={domainPageSize}
            total={domainRows.length}
            pageSizes={[4, 10, 20]}
            onPageChange={setDomainPage}
            onPageSizeChange={(n) => {
              setDomainPageSize(n);
              setDomainPage(0);
            }}
          />
        </section>

        {/* Table 3: 供 Autonomous Quant Researcher 使用的因子集 */}
        <section className="qx-card flex min-h-0 flex-col overflow-hidden">
          <div className="shrink-0 flex items-center justify-between border-b border-hairline px-3 py-1.5">
            <h3 className="flex items-center gap-1.5 truncate text-xs font-semibold text-ink">
              <Code2 size={13} className="shrink-0 text-accent-text" aria-hidden="true" />
              <span className="truncate">{tr("Factors for Autonomous Quant Researcher", "供 Autonomous Quant Researcher 使用的因子集", "供 Autonomous Quant Researcher 使用的因子集")}</span>
            </h3>
            <a
              href={quantHref("factors", account?.id, marketScope)}
              className="shrink-0 rounded border border-hairline bg-control px-2 py-0.5 text-[10px] text-ink-secondary hover:bg-raised hover:text-ink"
            >
              {tr("Factor Details", "查看因子详情", "檢視因子詳情")}
            </a>
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            <table className="w-full text-start text-[11px] tabular-nums">
              <thead className="sticky top-0 z-10 bg-panel text-ink-secondary">
                <tr>
                  <th className="px-2.5 py-1.5 text-start">{tr("Factor", "因子名", "因子名")}</th>
                  <th className="px-2.5 py-1.5 text-start">{tr("Type", "类型", "類型")}</th>
                  <th className="px-2.5 py-1.5 text-end">{tr("Latest", "最新值", "最新值")}</th>
                  <th className="px-2.5 py-1.5 text-start">{tr("Note", "说明", "說明")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-hairline">
                {pagedFactors.length > 0 ? (
                  pagedFactors.map((factor) => (
                    <tr key={factor.name} className="hover:bg-raised/40">
                      <td className="max-w-36 truncate px-2.5 py-1.5 font-mono text-accent-text" title={factor.name} translate="no">
                        {factor.name}
                      </td>
                      <td className="px-2.5 py-1.5 font-mono text-ink-secondary">float</td>
                      <td className="px-2.5 py-1.5 text-end font-mono font-semibold text-ink">{number.format(factor.value)}</td>
                      <td className="max-w-40 truncate px-2.5 py-1.5 text-ink-secondary" title={factor.description}>
                        {factor.description || (factor.expired ? tr("Expired", "已过期", "已過期") : tr("Active", "有效", "有效"))}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={4} className="p-4 text-center text-ink-tertiary">
                      {tr("No macro factors published yet.", "暂无已同步宏观因子，发布摘要后自动写入。", "暫無已同步宏觀因子。")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <QuantPagination
            page={safeFactorPage}
            pageSize={factorPageSize}
            total={factorRows.length}
            pageSizes={[4, 10, 20]}
            onPageChange={setFactorPage}
            onPageSizeChange={(n) => {
              setFactorPageSize(n);
              setFactorPage(0);
            }}
          />
        </section>
      </div>

      {/* TIER 3: Bottom Full-Width Strip — 扫描任务 */}
      <section className="qx-card shrink-0 flex max-h-36 flex-col overflow-hidden">
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3 py-1.5 text-[11px]">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold text-ink">
            <Clock size={13} className="text-accent-text" aria-hidden="true" />
            {tr("Scan Tasks", "扫描任务", "掃描任務")}
          </h3>
          <span className="font-mono text-ink-secondary">
            {tr("Next", "下次", "下次")}: {schedule?.data?.schedule?.next_run_at ? date.format(schedule.data.schedule.next_run_at * 1000) : "—"} ·{" "}
            {tr("Latest", "本次", "本次")}:{" "}
            <strong className={latestJob?.state === "FAILED" ? "text-danger" : latestJob?.state === "COMPLETED" ? "text-success" : "text-accent-text"}>
              {latestJob ? jobLabels[latestJob.state] ?? formatQuantState(latestJob.state) : tr("Standby", "待命", "待命")}
            </strong>
          </span>
          <span className="text-ink-tertiary tabular-nums">
            {tr("History", "历史记录", "歷史記錄")} {jobItems.length} {tr("items", "条", "條")}
          </span>
        </div>

        <div className="min-h-0 flex-1 overflow-auto">
          {pagedJobs.length > 0 ? (
            <ul className="divide-y divide-hairline text-[11px]">
              {pagedJobs.map((job, idx) => {
                const isFail = job.state === "FAILED";
                const isOk = job.state === "COMPLETED";
                return (
                  <li key={job.id ?? idx} className="flex items-center justify-between gap-3 px-3 py-1.5 hover:bg-raised/40">
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <span
                        className={`w-12 shrink-0 text-center font-semibold ${
                          isFail ? "text-danger" : isOk ? "text-success" : "text-accent-text"
                        }`}
                      >
                        {jobLabels[job.state] ?? formatQuantState(job.state)}
                      </span>
                      <span className="w-32 shrink-0 font-mono text-ink-secondary">
                        {job.created_at ? date.format(new Date(job.created_at)) : "—"}
                      </span>
                      <span className="truncate text-ink-secondary" title={job.reason || job.error_code || ""}>
                        {formatQuantState(job.reason || job.error_code || (isOk ? tr("Digest published", "摘要已发布", "摘要已發佈") : job.state))}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setModal({ kind: "job", job })}
                        className="rounded border border-hairline bg-control px-2 py-0.5 text-[10px] text-ink hover:bg-raised"
                      >
                        {tr("Detail", "详情", "詳情")}
                      </button>
                      {isFail && job.id && (
                        <button
                          type="button"
                          disabled={queueing}
                          onClick={() => void queueScan(job.id)}
                          className="rounded border border-accent-border/45 bg-raised px-2 py-0.5 text-[10px] text-accent-text hover:bg-raised-hover disabled:opacity-50"
                        >
                          {tr("Retry", "重试", "重試")}
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="py-3 text-center text-xs text-ink-tertiary">
              {tr("No scan tasks recorded yet.", "暂无扫描任务历史记录。", "暫無掃描任務記錄。")}
            </p>
          )}
        </div>

        {jobItems.length > jobPageSize && (
          <QuantPagination
            page={safeJobPage}
            pageSize={jobPageSize}
            total={jobItems.length}
            pageSizes={[3, 10, 20]}
            onPageChange={setJobPage}
            onPageSizeChange={(n) => {
              setJobPageSize(n);
              setJobPage(0);
            }}
          />
        )}
      </section>

      {/* Interactive Detail Modal (Full Digest / Full News & SEC Feed / Event Detail / Task Detail) */}
      {modal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          onClick={() => setModal(null)}
        >
          <div
            className="qx-card flex max-h-[84vh] w-full max-w-4xl flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="shrink-0 flex items-center justify-between border-b border-hairline px-4 py-3">
              <h3 className="text-sm font-semibold text-ink">
                {modal.kind === "digest"
                  ? `${tr("Full Structured Macro Digest", "完整结构化宏观摘要", "完整結構化宏觀摘要")} · ${activeDigestVersion}`
                  : modal.kind === "news"
                    ? equity
                      ? tr("US Equity SEC Filings, Corporate Actions & News Feed", "美股 SEC 公告、公司行为与全部新闻流", "美股公告與全部新聞流")
                      : tr("All Collected News & Market Context", "全部新闻流与行情上下文", "全部新聞流與行情上下文")
                    : modal.kind === "event"
                      ? modal.event.title
                      : tr("Scan Task Detail", "扫描任务详情", "掃描任務詳情")}
              </h3>
              <button
                type="button"
                onClick={() => setModal(null)}
                aria-label={tr("Close", "关闭", "關閉")}
                className="grid size-7 place-items-center rounded-md border border-hairline bg-control text-ink-secondary hover:bg-raised hover:text-ink"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-auto p-4 text-xs">
              {modal.kind === "digest" && (
                <div className="space-y-3">
                  <p className="font-mono text-ink-tertiary">
                    {activeDigestVersion} · {activeDigestTime} · {factsCount} {tr("cited sources", "条引用来源", "條引用來源")}
                  </p>
                  <div className="rounded-lg border border-hairline bg-control p-3">
                    <h4 className="mb-1 font-semibold text-success">{tr("Macro Stance", "宏观定调", "宏觀定調")}</h4>
                    <p className="leading-relaxed text-ink">{narrative || "—"}</p>
                  </div>
                  {outlook && (
                    <div className="rounded-lg border border-hairline bg-control p-3">
                      <h4 className="mb-1 font-semibold text-violet-400">{tr("Risk Outlook", "政策与风险展望", "風險展望")}</h4>
                      <p className="leading-relaxed text-ink-secondary">{outlook}</p>
                    </div>
                  )}
                  {uncertainty.length > 0 && (
                    <div className="rounded-lg border border-hairline bg-control p-3">
                      <h4 className="mb-1 font-semibold text-accent-text">{tr("Uncertainties", "不确定性因素", "不確定性因素")}</h4>
                      <ul className="list-disc space-y-1 ps-4 text-ink-secondary">
                        {uncertainty.map((u, i) => (
                          <li key={i}>{u}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {activeDigest?.facts.length ? (
                    <div className="rounded-lg border border-hairline bg-control p-3">
                      <h4 className="mb-2 font-semibold text-ink">{tr("Cited Evidence Facts", "已引用事实证据", "已引用事實證據")} ({activeDigest.facts.length})</h4>
                      <ul className="divide-y divide-hairline">
                        {activeDigest.facts.slice(0, 30).map((f) => {
                          const href = urlForArticle(f.url);
                          return (
                            <li key={String(f.id)} className="py-1.5">
                              {href ? (
                                <a href={href} target="_blank" rel="noreferrer" className="font-medium text-accent-text hover:underline">
                                  {f.title || f.source || String(f.id)}
                                </a>
                              ) : (
                                <span className="font-medium text-ink">{f.title || f.source || String(f.id)}</span>
                              )}
                              {f.source && <span className="ms-2 font-mono text-[10px] text-ink-tertiary">{f.source}</span>}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ) : null}
                </div>
              )}

              {modal.kind === "event" && (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded border border-accent-border/45 bg-raised px-2 py-0.5 font-mono text-[11px] text-accent-text">
                      {modal.event.category}
                    </span>
                    <span className="font-mono text-ink-tertiary">{modal.event.timeText}</span>
                  </div>
                  <p className="leading-relaxed text-ink">{modal.event.summary || modal.event.title}</p>
                  {modal.event.sourceIds.length > 0 && (
                    <div className="rounded-lg border border-hairline bg-control p-3">
                      <h4 className="mb-1.5 font-semibold text-ink">{tr("Linked Sources", "关联新闻来源", "關聯新聞來源")}</h4>
                      <ul className="space-y-1">
                        {modal.event.sourceIds.map((sid) => {
                          const fact = factsMap.get(sid);
                          const href = urlForArticle(fact?.url);
                          return fact ? (
                            <li key={sid}>
                              {href ? (
                                <a href={href} target="_blank" rel="noreferrer" className="text-accent-text underline">
                                  {fact.title || fact.source || sid}
                                </a>
                              ) : (
                                <span className="text-ink-secondary">{fact.title || fact.source || sid}</span>
                              )}
                            </li>
                          ) : null;
                        })}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {modal.kind === "job" && (
                <pre className="whitespace-pre-wrap break-words rounded-lg border border-hairline bg-control p-3 font-mono text-xs text-ink-secondary">
                  {JSON.stringify(modal.job, null, 2)}
                </pre>
              )}

              {modal.kind === "news" && (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      className={`${CONTROL} w-28`}
                      placeholder={tr("Symbol (BTC)", "筛选标的", "篩選標的")}
                      value={symbol}
                      onChange={(e) => {
                        setSymbol(e.target.value);
                        setNewsPage(0);
                      }}
                    />
                    <select
                      aria-label={tr("Sentiment", "情绪筛选", "情緒篩選")}
                      className={CONTROL}
                      value={sentiment}
                      onChange={(e) => {
                        setSentiment(e.target.value);
                        setNewsPage(0);
                      }}
                    >
                      <option value="">{tr("All Sentiments", "全部情绪", "全部情緒")}</option>
                      <option value="bullish">{sentimentLabels.bullish}</option>
                      <option value="bearish">{sentimentLabels.bearish}</option>
                      <option value="neutral">{sentimentLabels.neutral}</option>
                    </select>
                    <select
                      aria-label={tr("Time Window", "时间窗口", "時間視窗")}
                      className={CONTROL}
                      value={hours}
                      onChange={(e) => {
                        setHours(e.target.value);
                        setNewsPage(0);
                      }}
                    >
                      <option value="12">12h</option>
                      <option value="24">24h</option>
                      <option value="72">72h</option>
                      <option value="168">7d</option>
                    </select>
                    {!equity && normalizedSymbol && (
                      <select
                        aria-label={t("quant.venue")}
                        className={CONTROL}
                        value={venue}
                        onChange={(e) => setVenue(e.target.value as "binance" | "hyperliquid")}
                      >
                        <option value="hyperliquid">Hyperliquid</option>
                        <option value="binance">Binance</option>
                      </select>
                    )}
                  </div>

                  {!equity && marketCtx?.data?.items.length ? (
                    <div className="rounded-lg border border-hairline bg-control p-2.5">
                      <h4 className="mb-1 font-semibold text-ink">{tr("Market Flow Context", "行情资金流上下文", "行情資金流上下文")} ({normalizedSymbol})</h4>
                      <ul className="space-y-1 text-[11px] text-ink-secondary">
                        {marketCtx.data.items.slice(0, 5).map((row) => (
                          <li key={row.hour} className="flex justify-between">
                            <span>{date.format(row.hour * 1000)}</span>
                            <span>{row.news.length} {tr("news", "条新闻", "條新聞")}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  {equity && (eqSecItems.length > 0 || eqCorpItems.length > 0) && (
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div className="rounded-lg border border-hairline bg-control p-2.5">
                        <h4 className="mb-1 font-semibold text-ink">SEC EDGAR ({eqSecItems.length})</h4>
                        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[10px] text-ink-secondary">
                          {JSON.stringify(eqSecItems.slice(0, 10), null, 2)}
                        </pre>
                      </div>
                      <div className="rounded-lg border border-hairline bg-control p-2.5">
                        <h4 className="mb-1 font-semibold text-ink">{tr("Corporate Actions", "公司行为", "公司行為")} ({eqCorpItems.length})</h4>
                        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[10px] text-ink-secondary">
                          {JSON.stringify(eqCorpItems.slice(0, 10), null, 2)}
                        </pre>
                      </div>
                    </div>
                  )}

                  <ul className="divide-y divide-hairline">
                    {(feed?.data?.items ?? []).length > 0 ? (
                      feed!.data!.items.map((article) => {
                        const href = urlForArticle(article.source_url);
                        return (
                          <li key={article.id} className="space-y-1 py-2">
                            <div className="flex items-start justify-between gap-2">
                              {href ? (
                                <a href={href} target="_blank" rel="noreferrer" className="font-medium text-ink hover:text-accent-text hover:underline">
                                  {article.title}
                                </a>
                              ) : (
                                <span className="font-medium text-ink">{article.title}</span>
                              )}
                              {article.sentiment && (
                                <span className="shrink-0 rounded border border-hairline bg-raised px-1.5 py-0.5 text-[10px] text-ink-secondary">
                                  {sentimentLabels[article.sentiment] ?? article.sentiment}
                                </span>
                              )}
                            </div>
                            {(article.ai_summary || article.summary) && (
                              <p className="line-clamp-2 text-[11px] text-ink-secondary">{article.ai_summary || article.summary}</p>
                            )}
                            <p className="font-mono text-[10px] text-ink-tertiary">
                              {article.source_domain} · {article.published_at ? date.format(new Date(article.published_at)) : "—"}
                            </p>
                          </li>
                        );
                      })
                    ) : (
                      <li className="py-6 text-center text-ink-tertiary">{!feed ? t("factor.loading") : tr("No news articles found.", "当前筛选条件下暂无新闻记录。", "暫無新聞記錄。")}</li>
                    )}
                  </ul>

                  <QuantPagination
                    page={newsPage}
                    pageSize={newsPageSize}
                    hasMore={Boolean(feed?.data?.has_more)}
                    onPageChange={setNewsPage}
                    onPageSizeChange={(n) => {
                      setNewsPageSize(n);
                      setNewsPage(0);
                    }}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
