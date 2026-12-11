import { useRef, useState } from "react";
import { FlaskConical, Database, Cpu, ShieldCheck, Layers, History, FileCode2, Sparkles, Terminal, LineChart, ArrowUpRight } from "lucide-react";
import type { QuantAccount, QuantInstrumentCatalog } from "../../../shared/quant-market";
import type { QuantStrategyDraftResult, QuantStrategyTemplate, QuantStrategyVersion } from "../../../shared/quant-strategy";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { StrategyInitializations } from "./StrategyInitializations";
import { StrategyEvidence } from "./StrategyEvidence";
import { QuantMemoryHistory } from "../memory/QuantMemoryHistory";
import { StrategyResearchHistory } from "./StrategyResearchHistory";
import { PythonLaboratory } from "./PythonLaboratory";
import { ClassicBacktestPanel } from "./ClassicBacktestPanel";
import { QuantResearchSettings } from "./QuantResearchSettings";
import { UsEquityStrategyWorkspace } from "./UsEquityResearchWorkspaces";
import { quantAccountId, quantHref, useQuantMarket } from "./location";
import { QuantMarketToggle, QuantPageBanner, QuantPagination, formatQuantState, qtr } from "./quant-ui";

const LIST = ["items"] as const;
const ACCOUNT_LIST = ["accounts"] as const;
const INSTRUMENTS_LIST = ["instruments"] as const;
const TOPICS_LIST = ["topics"] as const;
const SECTION = "qx-card space-y-2.5 p-3.5";
const CONTROL = "min-h-9 rounded-lg border border-hairline bg-control px-3 text-xs text-ink hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60 sm:text-sm";

type LabTab = "overview" | "autonomous" | "python" | "candidates" | "backtest" | "approval" | "pool" | "history" | "config";

export function StrategyWorkspace() {
  const market = useQuantMarket();
  const equity = market === "US_EQUITY";
  const [tab, setTab] = useState<LabTab>(() => (quantAccountId() ? "approval" : "overview"));
  const [accountId, setAccountId] = useState(quantAccountId);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const [selectedId, setSelectedId] = useState("");
  const [template, setTemplate] = useState<string>();
  const [definition, setDefinition] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<number>();
  const [failure, setFailure] = useState("");
  const [issues, setIssues] = useState<Array<{ field: string; message: string }>>([]);
  const draftRequest = useRef<{ signature: string; id: string } | undefined>(undefined);

  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>(`/api/quant/accounts?market_type=${market}`, revision, ACCOUNT_LIST);
  const account = accounts?.data?.accounts.find((item) => String(item.id) === accountId) ?? accounts?.data?.accounts[0];
  const templates = useQuantQuery<{ items: QuantStrategyTemplate[] }>(!equity ? "/api/quant/strategy/templates" : null, revision, LIST);
  const versions = useQuantQuery<{ items: QuantStrategyVersion[]; total: number }>(
    !equity ? "/api/quant/strategy/versions?offset=" + page * pageSize + "&limit=" + pageSize : null, revision, LIST);
  const eqCatalog = useQuantQuery<QuantInstrumentCatalog>(equity ? "/api/quant/market/instruments?market_type=US_EQUITY" : null, revision, INSTRUMENTS_LIST);
  const eqTopics = useQuantQuery<{ topics: Array<{ key: string; name: string; status: string }> }>(
    equity && account ? `/api/quant/strategy/research-topics?account_id=${account.id}&market_type=US_EQUITY` : null, revision, TOPICS_LIST,
  );
  const eqVersions = useQuantQuery<{ items: Array<{ id: string; version: number; state: string; created_at: string; definition?: { name?: string; topic_key?: string } }>; total?: number }>(
    equity && account ? `/api/quant/strategy/equity-versions?account_id=${account.id}&offset=0&limit=50` : null, revision, LIST,
  );
  const selected = versions?.data?.items.find((item) => item.id === selectedId);
  const dates = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "short" });

  const totalVersions = equity ? (eqVersions?.data?.total ?? eqVersions?.data?.items.length ?? 0) : (versions?.data?.total ?? 0);
  const approvedItems = equity
    ? (eqVersions?.data?.items.filter((v) => /APPROVED|ACTIVE|LIVE/i.test(v.state)) ?? [])
    : (versions?.data?.items.filter((v) => /APPROVED|ACTIVE|LIVE/i.test(v.state)) ?? []);
  const templateCount = equity ? (eqTopics?.data?.topics.length ?? 0) : (templates?.data?.items.length ?? 0);
  const eqResearchPoolCount = eqCatalog?.data?.research_pool?.baselines.length ?? 0;
  const recentActivity = equity
    ? (eqVersions?.data?.items ?? []).slice(0, 4).map((item) => ({
      id: item.id, state: item.state, name: item.definition?.name ?? item.id.slice(0, 8), version: item.version, created_at: item.created_at,
    }))
    : (versions?.data?.items ?? []).slice(0, 4).map((item) => ({
      id: item.id, state: item.state, name: item.definition.name, version: item.version, created_at: item.created_at,
    }));

  function loadDraft(item: QuantStrategyVersion, derive: boolean) {
    setTemplate(derive ? item.template_id : undefined);
    setDefinition(JSON.stringify(item.definition, null, 2));
    setSaved(undefined);
    setFailure("");
    setIssues([]);
    setTab("candidates");
  }

  async function save() {
    setFailure("");
    setSaved(undefined);
    setIssues([]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(definition);
    } catch {
      setFailure(t("strategy.invalidJson"));
      return;
    }
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
      setFailure(t("strategy.invalidJson"));
      return;
    }
    const signature = JSON.stringify({ template, parsed });
    const request = draftRequest.current?.signature === signature ? draftRequest.current : { signature, id: crypto.randomUUID() };
    draftRequest.current = request;
    setSaving(true);
    try {
      const reply = await api<QuantStrategyDraftResult>("/api/quant/strategy/draft", {
        method: "POST", body: JSON.stringify({ template_id: template, definition: parsed, request_id: request.id }),
      });
      if (reply.state === "UNAVAILABLE") {
        setFailure(t("strategy.saveError", { reason: reply.reason }));
        setIssues(reply.issues ?? []);
        return;
      }
      draftRequest.current = undefined;
      setSaved(reply.item.version);
      setSelectedId(reply.item.id);
      setPage(0);
      setRevision((value) => value + 1);
    } catch (error) {
      setFailure(error instanceof ApiError ? error.message : t("quant.unavailable"));
    } finally {
      setSaving(false);
    }
  }

  const tabs: Array<{ id: LabTab; label: string }> = [
    { id: "overview", label: qtr("Workflow Overview", "流程总览", "流程總覽") },
    { id: "autonomous", label: qtr("AI Autonomous", "AI 自主研究", "AI 自主研究") },
    { id: "python", label: qtr("Python Lab", "Python 实验室", "Python 實驗室") },
    { id: "candidates", label: qtr("Candidates", "候选策略", "候選策略") },
    { id: "backtest", label: qtr("Backtest", "验证回测", "驗證回測") },
    { id: "approval", label: qtr("Approval", "策略审批", "策略審批") },
    { id: "pool", label: qtr("Strategy Pool", "策略池", "策略池") },
    { id: "history", label: qtr("Research Log", "研究记录", "研究記錄") },
    { id: "config", label: qtr("Research Config", "研究配置", "研究配置") },
  ];

  const NodeCard = ({
    title,
    tag,
    desc,
    tone,
    onClick,
    href,
  }: {
    title: string;
    tag: string;
    desc: string;
    tone: string;
    onClick?: () => void;
    href?: string;
  }) => {
    const inner = (
      <>
        <div className="flex items-center justify-between gap-1.5">
          <strong className="truncate text-xs font-semibold text-ink sm:text-[13px]">{title}</strong>
          <span className="shrink-0 rounded bg-raised px-1.5 py-0.5 text-[10px] font-medium text-accent-text">{tag}</span>
        </div>
        <p className="mt-1 text-[11px] leading-snug text-ink-secondary">{desc}</p>
      </>
    );
    const cls = `block w-full rounded-xl border bg-card/90 p-3 text-start transition hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus ${tone}`;
    return href ? <a href={href} className={cls}>{inner}</a> : <button type="button" onClick={onClick} className={cls}>{inner}</button>;
  };

  return (
    <section className="qx-page qx-page-fit">
      <QuantPageBanner
        icon={<FlaskConical size={18} aria-hidden="true" />}
        title={qtr("Factor Strategy Lab", "因子策略实验室", "因子策略實驗室")}
        badge={equity ? qtr("US Equity · Multi-Agent Loop", "美股代币 · 多智能体研究闭环", "美股代幣 · 多智能體研究閉環") : qtr("Multi-Agent Closed Loop", "多智能体研究闭环", "多智能體研究閉環")}
        subtitle={qtr(
          "Full-lifecycle quantitative research: Macro -> Factors -> Autonomous Research -> Python Lab -> Backtest -> Approval -> Strategy Pool.",
          "多智能体协同研究闭环：宏观情报 · 因子库 · AI 自主研究 · Python 实验 · 样本外回测 · 策略审批 · 策略池。",
        )}
        actions={
          <>
            <QuantMarketToggle compact />
            {accounts?.data?.accounts.length ? (
              <select aria-label={t("quant.account")} className={CONTROL} value={account?.id ?? ""} onChange={(e) => setAccountId(e.target.value)}>
                {accounts.data.accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            ) : null}
            <button type="button" className="qx-pill-active min-h-9 rounded-lg border px-3 text-xs font-medium sm:text-sm" onClick={() => setTab("autonomous")}>
              + {qtr("New Research Run", "新建研究任务", "新建研究任務")}
            </button>
            <button type="button" className={CONTROL} onClick={() => setRevision((v) => v + 1)}>
              {t("quant.refresh")}
            </button>
          </>
        }
      />

      {/* Exact 8 Business Sub-Tabs matching v17_03_strategy_lab.png (ZERO SHADOW tabs) */}
      <div role="tablist" aria-label={qtr("Strategy lab sections", "因子策略实验室分区")} className="shrink-0 flex flex-wrap gap-1.5 border-b border-hairline pb-2">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
            className={`min-h-8 rounded-lg border px-3 text-xs font-medium transition focus-visible:outline-2 focus-visible:outline-focus sm:text-sm ${
              tab === item.id ? "qx-pill-active" : "border-hairline bg-card text-ink-secondary hover:bg-raised hover:text-ink"
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === "overview" && (
        <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[clamp(245px,19cqw,320px)_minmax(0,1fr)_clamp(245px,19cqw,330px)]">
          {/* Left Column: Research Config + System Engine Status */}
          <aside className="flex min-h-0 flex-col gap-3 overflow-auto">
            <section className={SECTION}>
              <h3 className="text-sm font-semibold text-ink">{qtr("Research Configuration", "研究配置", "研究配置")}</h3>
              <dl className="divide-y divide-hairline text-xs">
                <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">{qtr("Account", "当前账户")}</dt><dd className="font-medium text-ink">{account?.name ?? "—"}</dd></div>
                <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">{equity ? qtr("ES01–ES10 Topics", "研究课题数") : qtr("Templates", "可用策略模板")}</dt><dd className="font-medium text-ink tabular-nums">{templateCount}</dd></div>
                {equity && <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">{qtr("Research Pool", "动态研究池")}</dt><dd className="font-medium text-accent-text tabular-nums">{eqResearchPoolCount}</dd></div>}
                <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">{qtr("Candidates", "策略版本数")}</dt><dd className="font-medium text-ink tabular-nums">{totalVersions}</dd></div>
                <div className="flex justify-between py-1.5"><dt className="text-ink-secondary">{qtr("Execution Gate", "执行保护")}</dt><dd className="font-medium text-success">{qtr("Approval + Gate", "审批通过且账户启用")}</dd></div>
              </dl>
              <div className="flex flex-col gap-2 pt-1">
                <button type="button" className="qx-pill-active min-h-9 rounded-lg border px-3 text-xs font-medium sm:text-sm" onClick={() => setTab("autonomous")}>
                  {qtr("Configure & Start Research →", "配置并开始自主研究 →")}
                </button>
                <button type="button" className={CONTROL} onClick={() => setTab("python")}>
                  {qtr("Open Python Laboratory", "打开 Python 实验室")}
                </button>
                <button type="button" className={CONTROL} onClick={() => setTab("config")}>
                  {qtr("Open Research Configuration", "进入研究配置")}
                </button>
              </div>
            </section>
            <section className={`${SECTION} flex-1`}>
              <h3 className="text-sm font-semibold text-ink">{qtr("System Status", "系统运行状态", "系統運行狀態")}</h3>
              <ul className="space-y-2 text-xs">
                {[
                  ["Macro News Agent", qtr("Running", "运行中"), "bg-success"],
                  ["Autonomous Researcher", qtr("Active", "活跃"), "bg-accent"],
                  ["Strategy Approval Agent", qtr("Ready", "就绪"), "bg-accent"],
                  ["Python Laboratory", qtr("On-Demand", "按需调用"), "bg-warning"],
                  ["Backtest Engine", qtr("Healthy", "正常"), "bg-success"],
                ].map(([name, status, dot]) => (
                  <li key={name} className="flex items-center justify-between gap-2">
                    <span className="truncate text-ink-secondary">{name}</span>
                    <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap font-medium text-ink">
                      <span className={`inline-block size-2 rounded-full ${dot}`} />
                      {status}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          </aside>

          {/* Center Column: 3x3 Orbital Multi-Agent Closed-Loop Diagram + Recent Activity */}
          <div className="flex min-h-0 min-w-0 flex-col gap-3">
            <section className="qx-card qx-card-glow relative flex min-h-0 flex-1 flex-col justify-between overflow-auto p-3.5">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-ink">{qtr("Full Research Closed Loop · Multi-Agent Collaboration", "策略研究全流程 · 多智能体协同闭环")}</h3>
                  <p className="text-xs text-ink-secondary">{qtr("Click any orbital node to jump directly to its live workbench.", "点击闭环任意节点即可直达对应业务模块。")}</p>
                </div>
              </div>

              {/* True 3x3 Orbital Layout matching v17_03_strategy_lab.png */}
              <div className="relative grid flex-1 content-center gap-2.5 sm:grid-cols-3">
                {/* Top Row */}
                <NodeCard title="Macro News Agent" tag={qtr("Agent", "独立 Agent")} desc={qtr("Global macro news & structured summaries", "解析全球宏观新闻 · 发布结构化摘要")} tone="border-accent/45" href={quantHref("macro", undefined, market)} />
                <NodeCard title="Autonomous Quant Researcher" tag={qtr("Core Agent", "独立 Agent")} desc={qtr("Multi-factor synthesis & strategy evolution", "多因子研究 · 策略生成 · 自主演化")} tone="border-accent bg-raised/90 shadow-[0_0_16px_rgba(19,186,255,0.22)]" onClick={() => setTab("autonomous")} />
                <NodeCard title={qtr("Factor Library", "因子库")} tag={qtr("Module", "独立模块")} desc={qtr("Sentiment & price-volume factor scoring", "新闻情绪与量价因子 · 缓存与版本管理")} tone="border-hairline" href={quantHref("factors", undefined, market)} />

                {/* Middle Row: GBrain | CENTRAL LUMINOUS DB CORE | Python Lab */}
                <NodeCard title={qtr("GBrain Memory", "GBrain 记忆")} tag={qtr("Module", "独立模块")} desc={qtr("Research memory & context recall", "研究记忆 · 经验沉淀 · 上下文增强")} tone="border-accent/35" onClick={() => { setMemoryOpen(true); setTab("history"); }} />

                <div className="flex flex-col items-center justify-center rounded-xl border border-accent-border/60 bg-inset/90 p-3 text-center shadow-[inset_0_0_24px_rgba(19,186,255,0.22)]">
                  <span className="grid size-11 place-items-center rounded-2xl border border-accent bg-raised text-accent-text shadow-[0_0_18px_rgba(19,186,255,0.45)]">
                    <Database size={22} aria-hidden="true" />
                  </span>
                  <strong className="mt-1.5 text-sm font-semibold text-ink">{qtr("Factor Strategy Lab", "因子策略实验室")}</strong>
                  <span className="mt-0.5 text-[11px] text-accent-text">{qtr("Data-Driven · AI Research · Rigorous OOS", "数据驱动 · AI研究 · 严谨验证")}</span>
                </div>

                <NodeCard title={qtr("Python Lab", "Python 实验室")} tag={qtr("Module", "独立模块")} desc={qtr("Factor mining & controlled experiments", "因子挖掘 · 编程开发 · 实验管理")} tone="border-success/35" onClick={() => setTab("python")} />

                {/* Bottom Row: Strategy Pool | Strategy Approval Agent | Backtest */}
                <NodeCard title={qtr("Strategy Pool", "策略池与执行")} tag={qtr("Module", "独立模块")} desc={qtr("Approved admission & risk-gated execution", "审批通过 · 纳入策略池 · 受控执行")} tone="border-success/45" onClick={() => setTab("pool")} />
                <NodeCard title="Strategy Approval Agent" tag={qtr("Agent", "独立 Agent")} desc={qtr("Independent questioning & evidence review", "独立质询 · 证据审查 · 策略审批")} tone="border-hairline" onClick={() => setTab("approval")} />
                <NodeCard title={qtr("Backtest & OOS", "验证回测")} tag={qtr("Module", "独立模块")} desc={qtr("Out-of-sample walk-forward & risk metrics", "样本外验证 · 风险与收益分析")} tone="border-success/45" onClick={() => setTab("backtest")} />
              </div>
            </section>

            {/* Bottom Activity Panel */}
            <section className={`${SECTION} shrink-0`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-ink">{qtr("Recent Research Activity", "最近研究动态")}</h3>
                <div className="flex gap-2 text-xs">
                  <button type="button" className="text-accent-text hover:underline" onClick={() => setTab("candidates")}>{qtr("Candidates", "候选策略")}</button>
                  <button type="button" className="text-ink-secondary hover:text-ink" onClick={() => setTab("history")}>{qtr("History", "研究记录")}</button>
                  <button type="button" className="text-ink-secondary hover:text-ink" onClick={() => setTab("approval")}>{qtr("Approvals", "审批讨论")}</button>
                </div>
              </div>
              {(equity ? eqVersions?.error : versions?.error) && <p role="alert" className="text-xs text-danger">{equity ? eqVersions?.error : versions?.error}</p>}
              {!(equity ? eqVersions : versions) && (!equity || account) && <p role="status" className="text-xs text-ink-secondary">{t("factor.loading")}</p>}
              {recentActivity.length ? (
                <ul className="divide-y divide-hairline text-xs">
                  {recentActivity.map((item) => {
                    const timestamp = Date.parse(item.created_at);
                    return (
                      <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="shrink-0 rounded border border-accent-border/40 bg-raised px-1.5 py-0.5 text-[10px] text-accent-text">{formatQuantState(item.state)}</span>
                          <button type="button" className="truncate font-medium text-ink hover:text-accent-text" onClick={() => { setSelectedId(item.id); setTab("candidates"); }}>
                            {item.name} · {t("strategy.version", { number: item.version })}
                          </button>
                        </div>
                        {Number.isFinite(timestamp) && <time dateTime={item.created_at} className="shrink-0 font-mono text-ink-tertiary">{dates.format(timestamp)}</time>}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-xs text-ink-tertiary">{t("strategy.versionsEmpty")}</p>
              )}
            </section>
          </div>

          {/* Right Column: 5 Glowing Run Summary Cards with Arrows */}
          <aside className="flex min-h-0 flex-col gap-2.5 overflow-auto">
            <h3 className="shrink-0 text-xs font-semibold uppercase tracking-wider text-ink-secondary">{qtr("Run Summary", "运行概要")}</h3>
            {[
              { title: qtr("Macro Summary", "宏观摘要状态"), val: qtr("Linked", "已联动宏观情报"), sub: qtr("Open Macro Intelligence", "查看已发布摘要与来源"), tone: "cyan", href: quantHref("macro", undefined, market) },
              { title: qtr("Factor Cache", "因子缓存状态"), val: equity ? `${eqResearchPoolCount} ${qtr("pool baselines", "研究池基准")}` : qtr("Active", "主网因子库就绪"), sub: qtr("Inspect IC / ICIR scores", "查看因子评分与缓存"), tone: "violet", href: quantHref("factors", undefined, market) },
              { title: qtr("Candidate Strategies", "候选策略数"), val: `${totalVersions} ${qtr("versions", "个版本")}`, sub: qtr("Draft, derive & compare", "点击进入候选与草稿"), tone: "cyan", onClick: () => setTab("candidates") },
              { title: qtr("Approval Status", "审批结果"), val: `${approvedItems.length} ${qtr("approved", "项通过")}`, sub: qtr("Review OOS evidence", "进入审批质询工作台"), tone: "amber", onClick: () => setTab("approval") },
              { title: qtr("Strategy Pool", "策略池状态"), val: `${templateCount} ${equity ? qtr("topics", "个课题") : qtr("templates", "个模板")}`, sub: qtr("Risk-gated execution pool", "查看模板与策略池"), tone: "mint", onClick: () => setTab("pool") },
            ].map((card) => {
              const content = (
                <div className="qx-kpi flex flex-1 items-start justify-between gap-2 transition hover:bg-raised" data-tone={card.tone}>
                  <div className="min-w-0">
                    <span className="block text-xs text-ink-secondary">{card.title}</span>
                    <strong className="mt-1 block text-base font-semibold text-ink">{card.val}</strong>
                    <span className="mt-0.5 block text-[11px] text-ink-tertiary">{card.sub}</span>
                  </div>
                  <ArrowUpRight size={15} className="shrink-0 text-accent-text" aria-hidden="true" />
                </div>
              );
              return card.href
                ? <a key={card.title} href={card.href} className="flex flex-1">{content}</a>
                : <button key={card.title} type="button" onClick={card.onClick} className="flex flex-1 w-full text-start">{content}</button>;
            })}
          </aside>
        </div>
      )}

      {tab === "config" && (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <QuantResearchSettings accountId={account?.id} market={market} />
        </div>
      )}

      {tab !== "overview" && tab !== "config" && (
        <div className="min-h-0 flex-1 overflow-auto">
          {tab === "history" && account && (
            <details className={SECTION} open={memoryOpen} onToggle={(event) => setMemoryOpen(event.currentTarget.open)}>
              <summary className="cursor-pointer font-semibold text-ink">{qtr("GBrain Memory", "GBrain 记忆")}</summary>
              {memoryOpen && <QuantMemoryHistory key={account.id} fixedAccount={account.id} />}
            </details>
          )}
          {equity && <UsEquityStrategyWorkspace key={tab} section={tab} />}

          {!equity && tab === "autonomous" && (
            <section className={SECTION}>
              <h3 className="flex items-center gap-2 font-semibold text-ink"><Cpu size={16} />{t("strategy.initializations")}</h3>
              <StrategyInitializations revision={revision} />
            </section>
          )}

          {!equity && tab === "python" && (
            <section className={SECTION}>
              <h3 className="flex items-center gap-2 font-semibold text-ink"><Terminal size={16} />{qtr("Python Laboratory", "Python 实验室")}</h3>
              {account ? <PythonLaboratory accountId={account.id} revision={revision} /> : <p className="text-sm text-ink-secondary">{t("quant.noAccounts")}</p>}
            </section>
          )}

          {!equity && tab === "backtest" && (
            <section className={SECTION}>
              <h3 className="flex items-center gap-2 font-semibold text-ink"><LineChart size={16} />{qtr("Verification & Backtest", "验证回测")}</h3>
              {account ? <ClassicBacktestPanel accountId={account.id} /> : <p className="text-sm text-ink-secondary">{t("quant.noAccounts")}</p>}
            </section>
          )}

          {!equity && tab === "approval" && (
            <section className={SECTION}>
              <h3 className="flex items-center gap-2 font-semibold text-ink"><ShieldCheck size={16} />{t("strategy.evidence")}</h3>
              <StrategyEvidence revision={revision} versionId={selected?.id} />
            </section>
          )}

          {!equity && tab === "pool" && (
            <section className={SECTION}>
              <h3 className="flex items-center gap-2 font-semibold text-ink"><Layers size={16} />{t("strategy.templates")}</h3>
              {templates?.error && <p role="alert" className="text-sm text-danger">{templates.error}</p>}
              {templates?.data && <ul className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
                {templates.data.items.map((item) => <li key={item.code} className="min-w-0 rounded-xl border border-hairline bg-control p-3">
                  <p className="font-medium text-ink">{item.name}</p>
                  <p className="mt-1 break-all text-xs text-ink-secondary" translate="no">{item.code}</p>
                </li>)}
              </ul>}
            </section>
          )}

          {!equity && tab === "history" && (
            <section className={SECTION}>
              <h3 className="flex items-center gap-2 font-semibold text-ink"><History size={16} />{t("strategy.researchHistory")}</h3>
              <StrategyResearchHistory revision={revision} />
            </section>
          )}

          {!equity && tab === "candidates" && (
            <div className="grid gap-3 lg:grid-cols-[1.2fr_1fr]">
              <section className="qx-card flex flex-col overflow-hidden">
                <div className="border-b border-hairline px-3.5 py-2.5">
                  <h3 className="flex items-center gap-2 text-sm font-semibold text-ink"><Sparkles size={15} />{t("strategy.versions")}</h3>
                </div>
                <div className="p-3.5 space-y-2.5">
                  {versions?.error && <p role="alert" className="text-sm text-danger">{versions.error}</p>}
                  {!versions && <p role="status" className="text-sm text-ink-secondary">{t("factor.loading")}</p>}
                  {versions?.data && (versions.data.items.length ? (
                    <ul className="divide-y divide-hairline">
                      {versions.data.items.map((item) => {
                        const timestamp = Date.parse(item.created_at);
                        return <li key={item.id} className="flex flex-wrap items-center gap-2 py-2 text-xs">
                          <button type="button" className={CONTROL + " min-w-0 break-all"} aria-pressed={item.id === selectedId}
                            onClick={() => setSelectedId(item.id)}>{item.definition.name} · {t("strategy.version", { number: item.version })}</button>
                          <span className="rounded border border-hairline bg-raised px-2 py-0.5 text-[11px]">{formatQuantState(item.state)}</span>
                          {Number.isFinite(timestamp) && <time dateTime={item.created_at} className="text-xs text-ink-secondary">{dates.format(timestamp)}</time>}
                        </li>;
                      })}
                    </ul>
                  ) : <p className="text-sm text-ink-secondary">{t("strategy.versionsEmpty")}</p>)}
                  {selected && <div className="space-y-2 rounded-lg border border-hairline bg-control p-3">
                    <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-inset p-3 text-xs">{JSON.stringify(selected.definition, null, 2)}</pre>
                    <div className="flex flex-wrap gap-2">
                      <button type="button" className={CONTROL} disabled={saving} onClick={() => loadDraft(selected, true)}>{t("strategy.derive")}</button>
                      <button type="button" className={CONTROL} disabled={saving} onClick={() => loadDraft(selected, false)}>{t("strategy.copy")}</button>
                      <button type="button" className="qx-pill-active min-h-9 rounded-lg border px-3 text-xs font-medium" onClick={() => setTab("approval")}>{qtr("Inspect Approval Evidence", "查看审批证据")}</button>
                    </div>
                  </div>}
                </div>
                {versions?.data && (
                  <QuantPagination
                    page={page}
                    pageSize={pageSize}
                    total={versions.data.total}
                    onPageChange={setPage}
                    onPageSizeChange={(next) => { setPageSize(next); setPage(0); }}
                  />
                )}
              </section>

              <form className={SECTION} onSubmit={(event) => { event.preventDefault(); void save(); }}>
                <h3 className="flex items-center gap-2 text-sm font-semibold text-ink"><FileCode2 size={15} />{t(template ? "strategy.derive" : "strategy.newDraft")}</h3>
                <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("strategy.definition")}
                  <textarea name="definition" rows={14} spellCheck={false} autoComplete="off" value={definition} disabled={saving}
                    onChange={(event) => setDefinition(event.target.value)}
                    className="rounded-lg border border-hairline bg-control p-3 font-mono text-xs text-ink focus-visible:outline-2 focus-visible:outline-focus" />
                </label>
                <div className="flex flex-wrap gap-2">
                  <button type="submit" className="qx-pill-active min-h-9 rounded-lg border px-4 text-xs font-medium disabled:opacity-60" disabled={saving || !definition.trim()}>
                    {t(saving ? "strategy.saving" : "strategy.save")}
                  </button>
                  {template && <button type="button" className={CONTROL} disabled={saving}
                    onClick={() => setTemplate(undefined)}>{t("strategy.newDraft")}</button>}
                </div>
                {saved !== undefined && <p role="status" className="text-sm text-success">{t("strategy.saved", { number: saved })}</p>}
                {failure && <div role="alert" className="text-sm text-danger">
                  <p>{failure}</p>
                  {!!issues.length && <ul>{issues.map((issue, index) => <li key={index} className="break-words">{issue.field} · {issue.message}</li>)}</ul>}
                </div>}
              </form>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
