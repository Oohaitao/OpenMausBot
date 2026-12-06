import { useState } from "react";
import { ScrollText, Download, RefreshCw, Activity } from "lucide-react";
import type { QuantAccount } from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import { useQuantQuery, useQuantStream } from "./query";
import { quantHref, useQuantMarket } from "./location";
import { QuantKpiTile, QuantPageBanner, qtr } from "./quant-ui";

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
const CONTROL = "min-h-10 rounded-lg border border-hairline bg-control px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";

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
  const market = useQuantMarket();
  const [accountId, setAccountId] = useState("");
  const [activeTab, setActiveTab] = useState("all");
  const [source, setSource] = useState("");
  const [selectedRecord, setSelectedRecord] = useState<{ id: string; source: LogSource } | null>(null);
  const [level, setLevel] = useState("");
  const [keyword, setKeyword] = useState("");
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [live, setLive] = useState(true);
  const [revision, refresh] = useState(0);
  const [until, setUntil] = useState("");
  const [window, setWindow] = useState(() => ({ days: 1, since: Math.floor(Date.now() / 1000) - 86400 }));

  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>(`/api/quant/accounts?market_type=${market}`, 0, ACCOUNT_LIST);
  const account = accounts?.data?.accounts.find((item) => String(item.id) === accountId) ?? accounts?.data?.accounts[0];
  const effectiveSource = activeTab === "__system__" ? "" : source;
  const query = account
    ? new URLSearchParams({
      account_id: String(account.id),
      since: String(window.since),
      limit: "25",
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
    setOffset(0);
  }

  const activeRow = rows?.find((r) => selectedRecord && r.id === selectedRecord.id && r.source === selectedRecord.source) ?? rows?.[0] ?? null;

  return (
    <section className="mx-auto w-full max-w-[1600px] space-y-4">
      <QuantPageBanner
        icon={<ScrollText size={20} aria-hidden="true" />}
        title={qtr("System Logs", "系统日志", "系統日誌")}
        badge={live ? qtr("Live Stream", "实时推送中") : qtr("Paused", "已暂停")}
        subtitle={qtr(
          "Real-time execution, agent collaboration, research logs, and on-demand technical diagnostics.",
          "实时采集执行引擎、智能体协同、策略研究与基础设施运行日志，支持按需技术诊断。",
        )}
        actions={
          <>
            <select aria-label={t("quant.account")} className={CONTROL} value={account?.id ?? ""} disabled={!account}
              onChange={(event) => { setAccountId(event.target.value); setOffset(0); setSelectedRecord(null); }}>
              {!account && <option value="">—</option>}
              {accounts?.data?.accounts.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
            </select>
            <select aria-label={t("quant.diagnosticsTime")} className={CONTROL} value={window.days} onChange={(event) => {
              const days = Number(event.target.value);
              setWindow({ days, since: Math.floor(Date.now() / 1000) - days * 86400 }); setOffset(0);
            }}>
              <option value={1}>{t("quant.diagnosticsDay")}</option>
              <option value={7}>{t("quant.diagnosticsWeek")}</option>
            </select>
            <button type="button" className={`${CONTROL} inline-flex items-center gap-1.5`} disabled={!rows?.length} onClick={() => {
              const url = URL.createObjectURL(new Blob([JSON.stringify(rows, null, 2)], { type: "application/json" }));
              const link = document.createElement("a"); link.href = url; link.download = "quant-system-logs.json"; link.click(); URL.revokeObjectURL(url);
            }}>
              <Download size={14} aria-hidden="true" />{t("quant.diagnosticsExportPage")}
            </button>
            <button type="button" className={`${CONTROL} inline-flex items-center gap-1.5`} onClick={() => refresh((n) => n + 1)}>
              <RefreshCw size={14} aria-hidden="true" />{t("quant.refresh")}
            </button>
          </>
        }
      />

      {/* 5 Alpha-X KPI Cards */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <QuantKpiTile label={qtr("Total Logs", "日志总量")} value={total} sub={qtr("Persisted events", "主库持久化事件")} tone="cyan" bars={[36, 52, 48, 72, 65, 88]} />
        <QuantKpiTile label={qtr("Success", "成功事件")} value={count("SUCCESS")} sub="SUCCESS" tone="mint" bars={[50, 62, 70, 66, 82, 92]} />
        <QuantKpiTile label={qtr("Warnings", "警告 (WARNING)")} value={count("WARNING")} sub="WARNING" tone="amber" bars={[44, 30, 66, 40, 32, 48]} />
        <QuantKpiTile label={qtr("Errors", "异常 (ERROR)")} value={count("ERROR")} sub="ERROR" tone="coral" bars={[60, 42, 30, 38, 22, 26]} />
        <QuantKpiTile label={qtr("Info", "常规信息 (INFO)")} value={count("INFO")} sub="INFO" tone="violet" bars={[40, 60, 56, 78, 74, 86]} />
      </div>

      {/* 6-Tab Category Strip */}
      <div role="tablist" aria-label={qtr("Log categories", "日志分类")} className="grid grid-cols-2 gap-1.5 sm:grid-cols-6">
        {CATEGORY_TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={activeTab === item.id}
            onClick={() => selectTab(item.id, item.source)}
            className={`min-h-10 rounded-lg border px-3 text-xs font-medium transition focus-visible:outline-2 focus-visible:outline-focus sm:text-sm ${
              activeTab === item.id ? "qx-pill-active" : "border-hairline bg-card text-ink-secondary hover:bg-raised hover:text-ink"
            }`}
          >
            {qtr(item.labelEn, item.labelZh)}
          </button>
        ))}
      </div>

      {activeTab === "system" ? (
        <CurrentSystemLogs revision={revision} live={live} defaultOpen />
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_355px]">
          <div className="space-y-3 min-w-0">
            {/* Filter Bar */}
            <div className="qx-card flex flex-wrap items-center gap-2 p-3">
              <div className="flex flex-wrap gap-1.5">
                <button type="button" onClick={() => { setLevel(""); setOffset(0); }}
                  className={`min-h-9 rounded-md border px-2.5 text-xs font-medium ${level === "" ? "qx-pill-active" : "border-hairline bg-control text-ink-secondary"}`}>
                  {t("quant.diagnosticsAll")}
                </button>
                {LEVELS.map((value) => (
                  <button key={value} type="button" onClick={() => { setLevel(level === value ? "" : value); setOffset(0); }}
                    className={`min-h-9 rounded-md border px-2.5 text-xs font-medium ${level === value ? "qx-pill-active" : "border-hairline bg-control text-ink-secondary hover:text-ink"}`}>
                    {value} ({count(value)})
                  </button>
                ))}
              </div>
              <select className={CONTROL} aria-label={t("quant.diagnosticsSource")} value={source} onChange={(event) => { setSource(event.target.value); setActiveTab("all"); setOffset(0); }}>
                <option value="">{t("quant.diagnosticsSource")}: {t("quant.diagnosticsAll")}</option>
                {SOURCES.map((value) => <option value={value} key={value}>{value}</option>)}
              </select>
              <input type="datetime-local" aria-label={t("quant.diagnosticsUntil")} className={CONTROL} value={until} onChange={(e) => { setUntil(e.target.value); setOffset(0); }} />
              <form className="flex flex-1 flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); setSearch(keyword.trim()); setOffset(0); }}>
                <input className={`${CONTROL} min-w-44 flex-1`} placeholder={t("quant.diagnosticsKeyword")} aria-label={t("quant.diagnosticsKeyword")} maxLength={160} value={keyword} onChange={(e) => setKeyword(e.target.value)} />
                <button type="submit" className="qx-pill-active min-h-10 rounded-lg border px-3.5 text-sm font-medium">{t("quant.diagnosticsSearch")}</button>
              </form>
              <label className="inline-flex items-center gap-2 text-xs text-ink-secondary">
                <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />
                {t("quant.diagnosticsLive")}
              </label>
            </div>

            {failure && <p role="alert" className="text-sm text-danger">{failure}</p>}

            <div className="qx-card overflow-hidden">
              <div className="flex items-center justify-between border-b border-hairline px-4 py-2.5 text-xs">
                <span className="font-semibold text-ink">{qtr("Live Log Stream", "实时日志流")} ({total})</span>
                <span className="inline-flex items-center gap-1.5 text-success">
                  <span className={`inline-block size-2 rounded-full ${live ? "bg-success" : "bg-ink-tertiary"}`} />
                  {live ? qtr("Stream active", "实时推送已连接") : qtr("Snapshot mode", "快照模式")}
                </span>
              </div>
              <div className="overflow-auto">
                <table className="w-full text-start text-xs sm:text-sm">
                  <thead className="bg-panel text-ink-secondary">
                    <tr>
                      <th scope="col" className="p-3 text-start">{t("quant.diagnosticsTime")}</th>
                      <th scope="col" className="p-3 text-start">{t("quant.diagnosticsLevel")}</th>
                      <th scope="col" className="p-3 text-start">{t("quant.diagnosticsSource")}</th>
                      <th scope="col" className="p-3 text-start">{t("quant.diagnosticsTarget")}</th>
                      <th scope="col" className="p-3 text-start">{t("quant.diagnosticsState")}</th>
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
                          <td className="whitespace-nowrap p-3 font-mono text-xs text-ink-secondary">{time.format(record.observed_at * 1000)}</td>
                          <td className="p-3">
                            <span className={`inline-block rounded border px-2 py-0.5 text-[11px] font-semibold ${levelClass(record.level)}`} translate="no">{record.level}</span>
                          </td>
                          <td className="p-3 font-medium text-ink" translate="no">{record.source}</td>
                          <td className="min-w-44 break-all p-3 text-ink-secondary" translate="no">
                            <span className="text-ink">{record.target_type}</span> · {record.target_id}
                            {record.latency_ms != null && <span className="ms-2 font-mono text-xs text-accent-text">{record.latency_ms} ms</span>}
                          </td>
                          <td className="min-w-44 break-words p-3">
                            <span className="font-medium text-ink" translate="no">{record.state}</span>
                            {(record.error_code || record.reason) && <p className="text-xs text-ink-secondary">{record.error_code ?? record.reason}</p>}
                            {record.snapshot_id && account && (
                              <a className="mt-1 inline-block text-xs text-accent-text underline" onClick={(e) => e.stopPropagation()}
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
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline px-4 py-2.5 text-xs text-ink-secondary">
                <span>{total ? offset + 1 : 0}–{Math.min(offset + 25, total)} / {total} · {t("quant.diagnosticsPersistedOnly")}</span>
                <div className="flex items-center gap-2">
                  <button type="button" className={CONTROL} disabled={offset === 0} onClick={() => setOffset((n) => Math.max(0, n - 25))}>{t("strategy.previous")}</button>
                  <button type="button" className={CONTROL} disabled={offset + 25 >= total} onClick={() => setOffset((n) => n + 25)}>{t("strategy.next")}</button>
                </div>
              </div>
            </div>
          </div>

          {/* Always-Docked Right Detail & Execution Trace Drawer matching v17_05_system_logs.png */}
          <aside className="qx-card flex flex-col gap-3 p-4">
            <div className="flex items-center justify-between border-b border-hairline pb-2.5">
              <h3 className="text-sm font-semibold text-ink">{qtr("Log Detail & Trace", "日志详情与链路追踪")}</h3>
              {activeRow && (
                <span className={`rounded border px-2 py-0.5 text-[11px] font-semibold ${levelClass(activeRow.level)}`} translate="no">{activeRow.level}</span>
              )}
            </div>

            {activeRow ? (
              <>
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-ink" translate="no">{activeRow.target_type} · {activeRow.state}</p>
                  <p className="font-mono text-xs text-ink-tertiary">{time.format(activeRow.observed_at * 1000)}</p>
                </div>

                <div className="rounded-lg border border-hairline bg-control p-3 text-xs">
                  <h4 className="mb-1.5 font-semibold text-ink">{qtr("Event Summary", "事件详情")}</h4>
                  <p className="leading-relaxed text-ink-secondary break-words">
                    {activeRow.reason || activeRow.error_code || `${activeRow.source} → ${activeRow.target_type} (${activeRow.state})`}
                  </p>
                </div>

                <div className="rounded-lg border border-hairline bg-control p-3 text-xs">
                  <h4 className="mb-2 font-semibold text-ink">{qtr("Execution Trace", "关联执行链路")}</h4>
                  <ol className="space-y-2 border-s border-hairline ps-3">
                    <li><span className="font-mono text-ink-tertiary">{time.format(activeRow.observed_at * 1000)}</span> · <span className="text-ink">{activeRow.source}</span></li>
                    <li><span className="text-accent-text font-medium">{activeRow.target_type}</span> · <span className="text-ink-secondary">{activeRow.target_id}</span></li>
                    <li><span className="text-success font-medium">{activeRow.state}</span>{activeRow.latency_ms != null ? ` (${activeRow.latency_ms} ms)` : ""}</li>
                  </ol>
                </div>

                <div className="rounded-lg border border-hairline bg-control p-3 text-xs">
                  <h4 className="mb-2 font-semibold text-ink">{qtr("Structured Fields", "结构化字段")}</h4>
                  <dl className="grid grid-cols-[84px_1fr] gap-y-1.5">
                    <dt className="text-ink-tertiary">{t("quant.diagnosticsSource")}</dt><dd className="font-mono text-ink" translate="no">{activeRow.source}</dd>
                    <dt className="text-ink-tertiary">{t("quant.diagnosticsState")}</dt><dd className="font-mono text-ink" translate="no">{activeRow.state}</dd>
                    <dt className="text-ink-tertiary">{qtr("Latency", "耗时")}</dt><dd className="font-mono text-ink">{activeRow.latency_ms != null ? `${activeRow.latency_ms} ms` : "—"}</dd>
                    <dt className="text-ink-tertiary">{t("quant.account")}</dt><dd className="text-ink">{account?.name ?? "—"}</dd>
                  </dl>
                </div>

                {detail?.data && (
                  <details className="rounded-lg border border-hairline bg-control p-2.5 text-xs">
                    <summary className="cursor-pointer font-medium text-ink-secondary">{qtr("Raw Payload", "查看原始详情负载")}</summary>
                    <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-ink-secondary">
                      {JSON.stringify(detail.data, null, 2)}
                    </pre>
                  </details>
                )}

                <div className="mt-auto grid grid-cols-3 gap-2 pt-1">
                  <button type="button" className={`${CONTROL} px-2 text-xs`} onClick={() => void navigator.clipboard?.writeText(JSON.stringify(detail?.data ?? activeRow, null, 2))}>
                    {qtr("Copy", "复制日志")}
                  </button>
                  <a href={quantHref("collection")} className={`${CONTROL} inline-flex items-center justify-center px-2 text-xs`}>{qtr("Data Flow", "数据流")}</a>
                  <button type="button" className="qx-pill-active min-h-10 rounded-lg border px-2 text-xs font-medium" onClick={() => setActiveTab("system")}>
                    {qtr("Diagnose", "按需诊断")}
                  </button>
                </div>
              </>
            ) : (
              <div className="flex flex-1 flex-col justify-between gap-4 py-6 text-center text-xs text-ink-tertiary">
                <p>{qtr("Select any log entry from the live stream to inspect its execution trace and structured fields.", "点击左侧日志流任意记录查看执行链路与结构化字段。")}</p>
                <button type="button" className="qx-pill-active min-h-10 rounded-lg border px-3 text-xs font-medium" onClick={() => setActiveTab("system")}>
                  {qtr("Open On-Demand System Diagnostics", "打开按需技术诊断")}
                </button>
              </div>
            )}
          </aside>
        </div>
      )}

      {activeTab !== "system" && <CurrentSystemLogs revision={revision} live={live} />}
    </section>
  );
}

type CurrentLog = { id: string; observed_at: number; level: string; source: string; module: string; category: string; message: string; error_type: string | null };
type CurrentLogs = { items: CurrentLog[]; groups: Array<{ level: string; count: number }>; total: number; status: string };

function CurrentSystemLogs({ revision, live, defaultOpen = false }: { revision: number; live: boolean; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const [level, setLevel] = useState("");
  const [category, setCategory] = useState("");
  const [keyword, setKeyword] = useState("");
  const query = new URLSearchParams({ limit: "100", ...(level ? { level } : {}), ...(category ? { category } : {}), ...(keyword.trim() ? { keyword: keyword.trim() } : {}) });
  const result = useQuantQuery<CurrentLogs>(open ? "/api/quant/diagnostics/system?" + query : null, revision, ITEM_LIST, live ? 5000 : false);
  const time = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "short", timeStyle: "medium" });

  return (
    <details className="qx-card space-y-3 p-4" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="flex cursor-pointer items-center gap-2 text-sm font-semibold text-ink">
        <Activity size={15} className="text-accent-text" aria-hidden="true" />
        {t("quant.currentSystemLogs")}
      </summary>
      <p className="text-xs text-ink-secondary">{t("quant.currentSystemLogsHelp")}</p>
      <div className="flex flex-wrap gap-2">
        <select className={CONTROL} aria-label={t("quant.diagnosticsLevel")} value={level} onChange={(e) => setLevel(e.target.value)}>
          <option value="">{t("quant.diagnosticsAll")}</option>{["INFO", "WARNING", "ERROR"].map((value) => <option key={value}>{value}</option>)}
        </select>
        <select className={CONTROL} aria-label={t("quant.diagnosticsSource")} value={category} onChange={(e) => setCategory(e.target.value)}>
          <option value="">{t("quant.diagnosticsAll")}</option>{["price_update", "system_error", "system_event"].map((value) => <option key={value}>{value}</option>)}
        </select>
        <input className={CONTROL} maxLength={160} aria-label={t("quant.diagnosticsKeyword")} placeholder={t("quant.diagnosticsKeyword")} value={keyword} onChange={(e) => setKeyword(e.target.value)} />
      </div>
      {result?.error && <p className="text-sm text-danger">{result.error}</p>}
      {result?.data && (
        <>
          <p className="text-xs text-ink-secondary">
            {result.data.status} · {result.data.groups.map((g) => g.level + ": " + g.count).join(" · ")} · {result.data.items.length}/{result.data.total}
          </p>
          <ol className="max-h-96 divide-y divide-hairline overflow-auto text-sm">
            {result.data.items.map((row) => (
              <li key={row.id} className="space-y-1 py-2">
                <p className="font-mono text-xs text-ink-secondary">{time.format(row.observed_at * 1000)} · {row.level} · {row.source}</p>
                <p className="break-words text-ink">{row.message}{row.error_type && " · " + row.error_type}</p>
                <p className="text-xs text-ink-tertiary">{row.module}</p>
              </li>
            ))}
          </ol>
        </>
      )}
    </details>
  );
}
