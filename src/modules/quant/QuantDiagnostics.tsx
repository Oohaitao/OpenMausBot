import { tradingReferenceHref } from "../../../shared/quant-trading";
import { useState } from "react";
import { ScrollText, Download, RefreshCw, Activity } from "lucide-react";
import type { QuantAccount } from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import { useQuantQuery, useQuantStream } from "./query";
import { quantHref } from "./location";
import { QuantKpiTile, QuantPageBanner, QuantPagination, formatQuantState, qtr } from "./quant-ui";

const SOURCES = ["engine", "research", "professional", "agent", "execution", "memory", "matching", "legacy_execution"] as const;
type LogSource = typeof SOURCES[number];
const LEVELS = ["INFO", "WARNING", "ERROR", "SUCCESS"] as const;
type Diagnostic = {
  id: string;
  source: LogSource;
  state: string;
  target_type: string;
  target_id: string;
  observed_at: number;
  error_code: string | null;
  reason: string | null;
  level: typeof LEVELS[number];
  snapshot_id: string | null;
  latency_ms: number | null;
};
const ACCOUNT_LIST = ["accounts"] as const;
type DiagnosticPage = { items: Diagnostic[]; total: number; groups: Array<{ source: LogSource; level: typeof LEVELS[number]; count: number }> };
const ITEM_LIST = ["items", "groups"] as const;
const NO_LISTS = [] as const;
const CONTROL = "min-h-8 rounded-lg border border-hairline bg-control px-2.5 text-xs text-ink focus-visible:outline-2 focus-visible:outline-focus sm:text-sm";

const CATEGORY_TABS: Array<{ id: string; labelEn: string; labelZh: string; source: string }> = [
  { id: "all", labelEn: "All Logs", labelZh: "全部日志", source: "" },
  { id: "execution", labelEn: "Execution", labelZh: "交易执行", source: "execution" },
  { id: "agent", labelEn: "Agent Collab", labelZh: "智能体协同", source: "agent" },
  { id: "research", labelEn: "Factor Research", labelZh: "因子研究", source: "research" },
  { id: "engine", labelEn: "Engine & Sync", labelZh: "引擎与同步", source: "engine" },
  { id: "system", labelEn: "System Diagnostics", labelZh: "技术诊断", source: "__system__" },
];

function levelClass(lvl: string): string {
  if (lvl === "ERROR") return "border-danger/50 bg-danger/15 text-danger";
  if (lvl === "WARNING") return "border-warning/50 bg-warning/15 text-warning";
  if (lvl === "SUCCESS") return "border-success/50 bg-success/15 text-success";
  return "border-accent-border/45 bg-raised text-accent-text";
}

export function QuantDiagnostics() {
  const [accountId, setAccountId] = useState("");
  const [activeTab, setActiveTab] = useState("all");
  const [source, setSource] = useState("");
  const [selectedRecord, setSelectedRecord] = useState<{ id: string; source: LogSource } | null>(null);
  const [level, setLevel] = useState("");
  const [keyword, setKeyword] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const [live, setLive] = useState(true);
  const [revision, refresh] = useState(0);
  const [until, setUntil] = useState("");
  const [window, setWindow] = useState(() => ({ days: 1, since: Math.floor(Date.now() / 1000) - 86400 }));

  // Unified across Crypto + US Equity: fetch all accounts across both markets
  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>("/api/quant/accounts", 0, ACCOUNT_LIST);
  const account = accounts?.data?.accounts.find((item) => String(item.id) === accountId) ?? accounts?.data?.accounts[0];
  const effectiveSource = activeTab === "__system__" ? "" : source;
  const offset = page * pageSize;
  const query = account
    ? new URLSearchParams({
      account_id: String(account.id),
      since: String(window.since),
      limit: String(pageSize),
      offset: String(offset),
      ...(effectiveSource ? { source: effectiveSource } : {}),
      ...(level ? { level } : {}),
      ...(search ? { keyword: search } : {}),
      ...(until ? { until: String(Math.floor(Date.parse(until) / 1000)) } : {}),
    })
    : null;
  const stream = useQuantStream<DiagnosticPage>(live && query ? "/api/quant/diagnostics/stream?" + query : null, revision);
  const snapshot = useQuantQuery<DiagnosticPage>(query && (!live || stream?.error) ? "/api/quant/diagnostics?" + query : null, revision, ITEM_LIST, live ? 10000 : false);
  const records = live && !stream?.error ? stream : snapshot;
  const detail = useQuantQuery<Record<string, unknown>>(
    selectedRecord && account
      ? "/api/quant/diagnostics/detail?" + new URLSearchParams({ account_id: String(account.id), source: selectedRecord.source, id: selectedRecord.id })
      : null,
    revision,
    NO_LISTS,
  );
  const failure = accounts?.error ?? records?.error;
  const rows = records?.data?.items;
  const total = records?.data?.total ?? 0;
  const count = (lvl: string) => records?.data?.groups.filter((g) => g.level === lvl).reduce((sum, g) => sum + g.count, 0) ?? 0;
  const time = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "short", timeStyle: "medium" });

  function selectTab(tabId: string, tabSource: string) {
    setActiveTab(tabId);
    if (tabSource !== "__system__") setSource(tabSource);
    setPage(0);
  }

  const activeRow = rows?.find((r) => selectedRecord && r.id === selectedRecord.id && r.source === selectedRecord.source) ?? rows?.[0] ?? null;

  return (
    <section className="qx-page qx-page-fit">
      <QuantPageBanner
        icon={<ScrollText size={18} aria-hidden="true" />}
        title={qtr("System Logs", "系统日志", "系統日誌")}
        badge={live ? qtr("Live Stream", "实时推送中") : qtr("Paused", "已暂停")}
        subtitle={qtr(
          "Real-time execution, agent collaboration, research logs, and on-demand technical diagnostics.",
          "实时采集执行引擎、智能体协同、策略研究与基础设施运行日志，支持按需技术诊断。",
        )}
        actions={
          <>
            <select aria-label={t("quant.account")} className={CONTROL} value={account?.id ?? ""} disabled={!account}
              onChange={(event) => { setAccountId(event.target.value); setPage(0); setSelectedRecord(null); }}>
              {!account && <option value="">—</option>}
              {accounts?.data?.accounts.map((item) => (
                <option value={item.id} key={item.id}>
                  {item.name} ({item.market_type === "US_EQUITY" ? qtr("US Equity", "美股") : qtr("Crypto", "加密")})
                </option>
              ))}
            </select>
            <select aria-label={t("quant.diagnosticsTime")} className={CONTROL} value={window.days} onChange={(event) => {
              const days = Number(event.target.value);
              setWindow({ days, since: Math.floor(Date.now() / 1000) - days * 86400 }); setPage(0);
            }}>
              <option value={1}>{t("quant.diagnosticsDay")}</option>
              <option value={7}>{t("quant.diagnosticsWeek")}</option>
            </select>
            <button type="button" className={`${CONTROL} inline-flex items-center gap-1.5`} disabled={!rows?.length} onClick={() => {
              const url = URL.createObjectURL(new Blob([JSON.stringify(rows, null, 2)], { type: "application/json" }));
              const link = document.createElement("a"); link.href = url; link.download = "quant-system-logs.json"; link.click(); URL.revokeObjectURL(url);
            }}>
              <Download size={13} aria-hidden="true" />{t("quant.diagnosticsExportPage")}
            </button>
            <button type="button" className={`${CONTROL} inline-flex items-center gap-1.5`} onClick={() => refresh((n) => n + 1)}>
              <RefreshCw size={13} aria-hidden="true" />{t("quant.refresh")}
            </button>
          </>
        }
      />

      {/* 5 Alpha-X KPI Cards */}
      <div className="shrink-0 grid grid-cols-2 gap-2 sm:grid-cols-5">
        <QuantKpiTile label={qtr("Total Logs", "日志总量")} value={total} sub={qtr("Persisted events", "主库持久化事件")} tone="cyan" bars={[36, 52, 48, 72, 65, 88]} />
        <QuantKpiTile label={qtr("Success", "成功事件")} value={count("SUCCESS")} sub="SUCCESS" tone="mint" bars={[50, 62, 70, 66, 82, 92]} />
        <QuantKpiTile label={qtr("Warnings", "警告 (WARNING)")} value={count("WARNING")} sub="WARNING" tone="amber" bars={[44, 30, 66, 40, 32, 48]} />
        <QuantKpiTile label={qtr("Errors", "异常 (ERROR)")} value={count("ERROR")} sub="ERROR" tone="coral" bars={[60, 42, 30, 38, 22, 26]} />
        <QuantKpiTile label={qtr("Info", "常规信息 (INFO)")} value={count("INFO")} sub="INFO" tone="violet" bars={[40, 60, 56, 78, 74, 86]} />
      </div>

      {/* 6-Tab Category Strip */}
      <div role="tablist" aria-label={qtr("Log categories", "日志分类")} className="shrink-0 grid grid-cols-2 gap-1.5 sm:grid-cols-6">
        {CATEGORY_TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={activeTab === item.id}
            onClick={() => selectTab(item.id, item.source)}
            className={`min-h-8 rounded-lg border px-2.5 text-xs font-medium transition focus-visible:outline-2 focus-visible:outline-focus ${
              activeTab === item.id ? "qx-pill-active" : "border-hairline bg-card text-ink-secondary hover:bg-raised hover:text-ink"
            }`}
          >
            {qtr(item.labelEn, item.labelZh)}
          </button>
        ))}
      </div>

      {activeTab === "system" ? (
        <CurrentSystemLogs revision={revision} live={live} />
      ) : (
        <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1fr)_clamp(300px,24cqw,420px)]">
          <div className="flex min-h-0 min-w-0 flex-col gap-2.5">
            {/* Compact Filter Bar */}
            <div className="qx-card shrink-0 flex flex-wrap items-center gap-1.5 px-3 py-2">
              <div className="flex flex-wrap gap-1">
                <button type="button" onClick={() => { setLevel(""); setPage(0); }}
                  className={`min-h-8 rounded-md border px-2 text-xs font-medium ${level === "" ? "qx-pill-active" : "border-hairline bg-control text-ink-secondary"}`}>
                  {t("quant.diagnosticsAll")}
                </button>
                {LEVELS.map((value) => (
                  <button key={value} type="button" onClick={() => { setLevel(level === value ? "" : value); setPage(0); }}
                    className={`min-h-8 rounded-md border px-2 text-xs font-medium ${level === value ? "qx-pill-active" : "border-hairline bg-control text-ink-secondary hover:text-ink"}`}>
                    {value} ({count(value)})
                  </button>
                ))}
              </div>
              <select className={CONTROL} aria-label={t("quant.diagnosticsSource")} value={source} onChange={(event) => { setSource(event.target.value); setActiveTab("all"); setPage(0); }}>
                <option value="">{t("quant.diagnosticsSource")}: {t("quant.diagnosticsAll")}</option>
                {SOURCES.map((value) => <option value={value} key={value}>{value}</option>)}
              </select>
              <input type="datetime-local" aria-label={t("quant.diagnosticsUntil")} className={CONTROL} value={until} onChange={(e) => { setUntil(e.target.value); setPage(0); }} />
              <form className="flex min-w-40 flex-1 items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); setSearch(keyword.trim()); setPage(0); }}>
                <input className={`${CONTROL} min-w-32 flex-1`} placeholder={t("quant.diagnosticsKeyword")} aria-label={t("quant.diagnosticsKeyword")} maxLength={160} value={keyword} onChange={(e) => setKeyword(e.target.value)} />
                <button type="submit" className="qx-pill-active min-h-8 rounded-lg border px-3 text-xs font-medium">{t("quant.diagnosticsSearch")}</button>
              </form>
              <label className="inline-flex items-center gap-1.5 text-xs text-ink-secondary">
                <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />
                {t("quant.diagnosticsLive")}
              </label>
            </div>

            {failure && <p role="alert" className="shrink-0 text-xs text-danger">{failure}</p>}

            <div className="qx-card flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="shrink-0 flex items-center justify-between border-b border-hairline px-3.5 py-2 text-xs">
                <span className="font-semibold text-ink">{qtr("Live Log Stream", "实时日志流")} ({total})</span>
                <span className="inline-flex items-center gap-1.5 text-success">
                  <span className={`inline-block size-2 rounded-full ${live ? "bg-success" : "bg-ink-tertiary"}`} />
                  {live ? qtr("Stream active", "实时推送已连接") : qtr("Snapshot mode", "快照模式")}
                </span>
              </div>
              <div className="min-h-0 flex-1 overflow-auto">
                <table className="w-full text-start text-xs">
                  <thead className="sticky top-0 z-10 bg-panel text-ink-secondary">
                    <tr>
                      <th scope="col" className="px-3 py-2 text-start">{t("quant.diagnosticsTime")}</th>
                      <th scope="col" className="px-3 py-2 text-start">{t("quant.diagnosticsLevel")}</th>
                      <th scope="col" className="px-3 py-2 text-start">{t("quant.diagnosticsSource")}</th>
                      <th scope="col" className="px-3 py-2 text-start">{t("quant.diagnosticsTarget")}</th>
                      <th scope="col" className="px-3 py-2 text-start">{t("quant.diagnosticsState")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-hairline">
                    {rows?.length ? rows.map((record) => {
                      const isSelected = activeRow?.id === record.id && activeRow?.source === record.source;
                      return (
                        <tr
                          key={record.source + ":" + record.id}
                          className={`cursor-pointer transition hover:bg-raised/70 ${isSelected ? "bg-raised shadow-[inset_3px_0_0_var(--color-accent)]" : ""}`}
                          onClick={() => setSelectedRecord({ id: record.id, source: record.source })}
                        >
                          <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-ink-secondary">{time.format(record.observed_at * 1000)}</td>
                          <td className="px-3 py-2">
                            <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-semibold ${levelClass(record.level)}`} translate="no">{record.level}</span>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 font-medium text-ink" translate="no">{record.source}</td>
                          <td className="max-w-72 truncate px-3 py-2 text-ink-secondary" title={`${record.target_type} · ${record.target_id}`} translate="no">
                            <span className="text-ink">{record.target_type}</span> · {record.target_id}
                            {record.latency_ms != null && <span className="ms-1.5 font-mono text-[11px] text-accent-text">{record.latency_ms} ms</span>}
                          </td>
                          <td className="max-w-64 px-3 py-2">
                            <span className="font-medium text-ink">{formatQuantState(record.state)}</span>
                            {(record.error_code || record.reason) && <p className="truncate text-[11px] text-ink-secondary" title={record.error_code ?? record.reason ?? ""}>{formatQuantState(record.error_code ?? record.reason)}</p>}
                            {account && ((record.source==="agent" && ["analysis","decision"].includes(record.target_type)) ||
                              (record.source==="engine" && (record.target_type==="cycle" || record.target_type==="agent_run"))) &&
                              <a className="me-2 text-xs text-accent-text underline" onClick={e=>e.stopPropagation()}
                                href={tradingReferenceHref(account.market_type??"CRYPTO",account.id,
                                  record.target_type==="agent_run"?record.target_id:record.id,record.observed_at)}>
                                {qtr("Trading record","交易记录")}
                              </a>}
                            {record.snapshot_id && account && (
                              <a className="mt-0.5 inline-block text-[11px] text-accent-text underline" onClick={(e) => e.stopPropagation()}
                                href={quantHref("collection", account.id) + "&snapshot=" + encodeURIComponent(record.snapshot_id)}>
                                {t("collection.timelineSnapshot")}
                              </a>
                            )}
                          </td>
                        </tr>
                      );
                    }) : (
                      <tr>
                        <td colSpan={5} className="p-8 text-center text-xs text-ink-tertiary">
                          {(!accounts || (account && !records)) ? t("factor.loading") : t("strategy.evidenceEmpty")}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <QuantPagination
                page={page}
                pageSize={pageSize}
                total={total}
                onPageChange={setPage}
                onPageSizeChange={(nextSize) => { setPageSize(nextSize); setPage(0); }}
                note={t("quant.diagnosticsPersistedOnly")}
              />
            </div>
          </div>

          {/* Always-Docked Right Detail & Execution Trace Drawer matching v17_05_system_logs.png */}
          <aside className="qx-card flex min-h-0 flex-col gap-2.5 overflow-hidden p-3.5">
            <div className="shrink-0 flex items-center justify-between border-b border-hairline pb-2">
              <h3 className="text-sm font-semibold text-ink">{qtr("Log Detail & Trace", "日志详情与链路追踪")}</h3>
              {activeRow && (
                <span className={`rounded border px-1.5 py-0.5 text-[10px] font-semibold ${levelClass(activeRow.level)}`} translate="no">{activeRow.level}</span>
              )}
            </div>

            {activeRow ? (
              <>
                <div className="min-h-0 flex-1 space-y-2.5 overflow-auto pe-0.5">
                  <div className="space-y-0.5">
                    <p className="text-xs font-semibold text-ink sm:text-sm">{activeRow.target_type} · {formatQuantState(activeRow.state)}</p>
                    <p className="font-mono text-[11px] text-ink-tertiary">{time.format(activeRow.observed_at * 1000)}</p>
                  </div>

                  <div className="rounded-lg border border-hairline bg-control p-2.5 text-xs">
                    <h4 className="mb-1 font-semibold text-ink">{qtr("Event Summary", "事件详情")}</h4>
                    <p className="leading-relaxed text-ink-secondary break-words">
                      {formatQuantState(activeRow.reason || activeRow.error_code) !== "—" && (activeRow.reason || activeRow.error_code)
                        ? formatQuantState(activeRow.reason || activeRow.error_code)
                        : `${activeRow.source} → ${activeRow.target_type} (${formatQuantState(activeRow.state)})`}
                    </p>
                  </div>

                  <div className="rounded-lg border border-hairline bg-control p-2.5 text-xs">
                    <h4 className="mb-1.5 font-semibold text-ink">{qtr("Execution Trace", "关联执行链路")}</h4>
                    <ol className="space-y-1.5 border-s border-hairline ps-2.5 text-[11px]">
                      <li><span className="font-mono text-ink-tertiary">{time.format(activeRow.observed_at * 1000)}</span> · <span className="text-ink">{activeRow.source}</span></li>
                      <li className="break-all"><span className="font-medium text-accent-text">{activeRow.target_type}</span> · <span className="text-ink-secondary">{activeRow.target_id}</span></li>
                      <li><span className="font-medium text-success">{formatQuantState(activeRow.state)}</span>{activeRow.latency_ms != null ? ` (${activeRow.latency_ms} ms)` : ""}</li>
                    </ol>
                  </div>

                  <div className="rounded-lg border border-hairline bg-control p-2.5 text-xs">
                    <h4 className="mb-1.5 font-semibold text-ink">{qtr("Structured Fields", "结构化字段")}</h4>
                    <dl className="grid grid-cols-[76px_1fr] gap-y-1 text-[11px]">
                      <dt className="text-ink-tertiary">{t("quant.diagnosticsSource")}</dt><dd className="font-mono text-ink" translate="no">{activeRow.source}</dd>
                      <dt className="text-ink-tertiary">{t("quant.diagnosticsState")}</dt><dd className="font-mono text-ink">{formatQuantState(activeRow.state)}</dd>
                      <dt className="text-ink-tertiary">{qtr("Latency", "耗时")}</dt><dd className="font-mono text-ink">{activeRow.latency_ms != null ? `${activeRow.latency_ms} ms` : "—"}</dd>
                      <dt className="text-ink-tertiary">{t("quant.account")}</dt><dd className="text-ink">{account?.name ?? "—"}</dd>
                    </dl>
                  </div>

                  {detail?.data && (
                    <details className="rounded-lg border border-hairline bg-control p-2 text-xs">
                      <summary className="cursor-pointer font-medium text-ink-secondary">{qtr("Raw Payload", "查看原始详情负载")}</summary>
                      <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-ink-secondary">
                        {JSON.stringify(detail.data, null, 2)}
                      </pre>
                    </details>
                  )}
                </div>

                <div className="shrink-0 grid grid-cols-3 gap-1.5 border-t border-hairline pt-2">
                  <button type="button" className={`${CONTROL} px-2 text-xs`} onClick={() => void navigator.clipboard?.writeText(JSON.stringify(detail?.data ?? activeRow, null, 2))}>
                    {qtr("Copy", "复制日志")}
                  </button>
                  <a href={quantHref("collection")} className={`${CONTROL} inline-flex items-center justify-center px-2 text-xs`}>{qtr("Data Flow", "数据流")}</a>
                  <button type="button" className="qx-pill-active min-h-8 rounded-lg border px-2 text-xs font-medium" onClick={() => setActiveTab("system")}>
                    {qtr("Diagnose", "按需诊断")}
                  </button>
                </div>
              </>
            ) : (
              <div className="flex flex-1 flex-col justify-between gap-4 py-6 text-center text-xs text-ink-tertiary">
                <p>{qtr("Select any log entry from the live stream to inspect its execution trace and structured fields.", "点击左侧日志流任意记录查看执行链路与结构化字段。")}</p>
                <button type="button" className="qx-pill-active min-h-8 rounded-lg border px-3 text-xs font-medium" onClick={() => setActiveTab("system")}>
                  {qtr("Open On-Demand System Diagnostics", "打开按需技术诊断")}
                </button>
              </div>
            )}
          </aside>
        </div>
      )}
    </section>
  );
}

type CurrentLog = { id: string; observed_at: number; level: string; source: string; module: string; category: string; message: string; error_type: string | null };
type CurrentLogs = { items: CurrentLog[]; groups: Array<{ level: string; count: number }>; total: number; status: string };

function CurrentSystemLogs({ revision, live }: { revision: number; live: boolean }) {
  const [level, setLevel] = useState("");
  const [category, setCategory] = useState("");
  const [keyword, setKeyword] = useState("");
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const query = new URLSearchParams({ limit: "100", ...(level ? { level } : {}), ...(category ? { category } : {}), ...(keyword.trim() ? { keyword: keyword.trim() } : {}) });
  const result = useQuantQuery<CurrentLogs>("/api/quant/diagnostics/system?" + query, revision, ITEM_LIST, live ? 5000 : false);
  const time = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "short", timeStyle: "medium" });
  const allItems = result?.data?.items ?? [];
  const safePage = Math.min(page, Math.max(0, Math.ceil(allItems.length / pageSize) - 1));
  const pagedItems = allItems.slice(safePage * pageSize, (safePage + 1) * pageSize);

  return (
    <section className="qx-card flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3.5 py-2.5">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-semibold text-ink">
            <Activity size={14} className="text-accent-text" aria-hidden="true" />
            {t("quant.currentSystemLogs")}
          </h3>
          <p className="text-[11px] text-ink-secondary">{t("quant.currentSystemLogsHelp")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <select className={CONTROL} aria-label={t("quant.diagnosticsLevel")} value={level} onChange={(e) => { setLevel(e.target.value); setPage(0); }}>
            <option value="">{t("quant.diagnosticsAll")}</option>{["INFO", "WARNING", "ERROR"].map((value) => <option key={value}>{value}</option>)}
          </select>
          <select className={CONTROL} aria-label={t("quant.diagnosticsSource")} value={category} onChange={(e) => { setCategory(e.target.value); setPage(0); }}>
            <option value="">{t("quant.diagnosticsAll")}</option>{["price_update", "system_error", "system_event"].map((value) => <option key={value}>{value}</option>)}
          </select>
          <input className={CONTROL} maxLength={160} aria-label={t("quant.diagnosticsKeyword")} placeholder={t("quant.diagnosticsKeyword")} value={keyword} onChange={(e) => { setKeyword(e.target.value); setPage(0); }} />
        </div>
      </div>

      {result?.error && <p className="shrink-0 px-3.5 py-2 text-xs text-danger">{result.error}</p>}
      {result?.data && (
        <div className="shrink-0 border-b border-hairline bg-panel/40 px-3.5 py-1.5 text-[11px] text-ink-secondary">
          {result.data.status} · {result.data.groups.map((g) => g.level + ": " + g.count).join(" · ")} · {allItems.length}/{result.data.total}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto px-3.5">
        {pagedItems.length > 0 ? (
          <ol className="divide-y divide-hairline text-xs">
            {pagedItems.map((row) => (
              <li key={row.id} className="space-y-0.5 py-2">
                <p className="font-mono text-[11px] text-ink-secondary">{time.format(row.observed_at * 1000)} · {row.level} · {row.source}</p>
                <p className="break-words text-ink">{row.message}{row.error_type && " · " + row.error_type}</p>
                <p className="text-[11px] text-ink-tertiary">{row.module}</p>
              </li>
            ))}
          </ol>
        ) : (
          <p className="py-8 text-center text-xs text-ink-tertiary">{!result ? t("factor.loading") : t("strategy.evidenceEmpty")}</p>
        )}
      </div>

      <QuantPagination
        page={safePage}
        pageSize={pageSize}
        total={allItems.length}
        onPageChange={setPage}
        onPageSizeChange={(n) => { setPageSize(n); setPage(0); }}
      />
    </section>
  );
}
