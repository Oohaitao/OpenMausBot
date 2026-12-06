import { useRef, useState } from "react";
import { FlaskConical, Database, Cpu, ShieldCheck, Layers, History, FileCode2, Sparkles } from "lucide-react";
import type { QuantStrategyDraftResult, QuantStrategyTemplate, QuantStrategyVersion } from "../../../shared/quant-strategy";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { StrategyInitializations } from "./StrategyInitializations";
import { StrategyEvidence } from "./StrategyEvidence";
import { StrategyResearchHistory } from "./StrategyResearchHistory";
import { quantAccountId, quantHref } from "./location";
import { QuantKpiTile, QuantPageBanner, qtr } from "./quant-ui";

const LIST = ["items"] as const;
const PAGE_SIZE = 20;
const SECTION = "qx-card space-y-3 p-4";
const CONTROL = "min-h-10 rounded-lg border border-hairline bg-control px-3 text-sm text-ink hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60";

type LabTab = "overview" | "initializations" | "versions" | "evidence" | "history" | "templates";

export function StrategyWorkspace() {
  const [tab, setTab] = useState<LabTab>(() => (quantAccountId() ? "evidence" : "overview"));
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState(0);
  const [selectedId, setSelectedId] = useState("");
  const [template, setTemplate] = useState<string>();
  const [definition, setDefinition] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<number>();
  const [failure, setFailure] = useState("");
  const [issues, setIssues] = useState<Array<{ field: string; message: string }>>([]);
  const draftRequest = useRef<{ signature: string; id: string } | undefined>(undefined);
  const templates = useQuantQuery<{ items: QuantStrategyTemplate[] }>("/api/quant/strategy/templates", revision, LIST);
  const versions = useQuantQuery<{ items: QuantStrategyVersion[]; total: number }>(
    "/api/quant/strategy/versions?offset=" + page * PAGE_SIZE + "&limit=" + PAGE_SIZE, revision, LIST);
  const selected = versions?.data?.items.find((item) => item.id === selectedId);
  const dates = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "short" });
  const numbers = new Intl.NumberFormat(intlLocale());

  const totalVersions = versions?.data?.total ?? 0;
  const approvedCount = versions?.data?.items.filter((v) => /APPROVED|ACTIVE|LIVE/i.test(v.state)).length ?? 0;
  const templateCount = templates?.data?.items.length ?? 0;

  function loadDraft(item: QuantStrategyVersion, derive: boolean) {
    setTemplate(derive ? item.template_id : undefined);
    setDefinition(JSON.stringify(item.definition, null, 2));
    setSaved(undefined);
    setFailure("");
    setIssues([]);
    setTab("versions");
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
    { id: "initializations", label: qtr("Autonomous Research", "AI 自主研究", "AI 自主研究") },
    { id: "versions", label: qtr("Candidates & Drafts", "候选策略与草稿", "候選策略與草稿") },
    { id: "evidence", label: qtr("Backtest & Approval", "验证与策略审批", "驗證與策略審批") },
    { id: "history", label: qtr("Research History", "研究记录", "研究記錄") },
    { id: "templates", label: qtr("Strategy Pool Templates", "策略模板池", "策略模板池") },
  ];

  const workflowNodes: Array<{
    title: string;
    role: string;
    desc: string;
    tone: string;
    onClick: () => void;
    href?: string;
  }> = [
    {
      title: "Macro News Agent",
      role: qtr("Agent", "独立智能体"),
      desc: qtr("Macro summaries & market regime context", "解析全球宏观新闻 · 发布结构化摘要"),
      tone: "border-accent/45",
      href: quantHref("macro"),
      onClick: () => {},
    },
    {
      title: "Autonomous Quant Researcher",
      role: qtr("Core Agent", "核心研究智能体"),
      desc: qtr("Multi-factor discovery, strategy synthesis & evolution", "多因子研究 · 策略生成 · 自主演化"),
      tone: "border-accent bg-raised/80 shadow-sm",
      onClick: () => setTab("initializations"),
    },
    {
      title: qtr("Factor Library", "因子库"),
      role: qtr("Module", "独立模块"),
      desc: qtr("Technical, flow, microstructure & custom factors", "量价与资金流因子 · 缓存与有效性评分"),
      tone: "border-hairline",
      href: quantHref("factors"),
      onClick: () => {},
    },
    {
      title: qtr("GBrain Memory", "GBrain 记忆"),
      role: qtr("Module", "独立模块"),
      desc: qtr("Research history & institutional experience", "研究记忆 · 经验沉淀 · 上下文增强"),
      tone: "border-hairline",
      onClick: () => setTab("history"),
    },
    {
      title: qtr("Python Laboratory", "Python 实验室"),
      role: qtr("Module", "独立模块"),
      desc: qtr("Factor mining & controlled sandbox experiments", "因子挖掘 · 编程验证 · 沙箱实验"),
      tone: "border-hairline",
      onClick: () => setTab("initializations"),
    },
    {
      title: qtr("Out-of-Sample Backtest", "验证回测"),
      role: qtr("Module", "独立模块"),
      desc: qtr("Walk-forward evaluation & cost-adjusted metrics", "样本外回测 · 风险与收益拆解"),
      tone: "border-success/45",
      onClick: () => setTab("evidence"),
    },
    {
      title: "Strategy Approval Agent",
      role: qtr("Agent", "审批智能体"),
      desc: qtr("Independent questioning, evidence review & admission", "独立质询 · 证据审查 · 策略审批"),
      tone: "border-hairline",
      onClick: () => setTab("evidence"),
    },
    {
      title: qtr("Strategy Pool & Guarded Execution", "策略池与受控执行"),
      role: qtr("Module", "独立模块"),
      desc: qtr("Approved strategies admitted under account risk gates", "审批通过 · 纳入策略池 · 风险门禁受控"),
      tone: "border-success/45",
      onClick: () => setTab("versions"),
    },
  ];

  return (
    <section className="mx-auto max-w-7xl space-y-4">
      <QuantPageBanner
        icon={<FlaskConical size={20} aria-hidden="true" />}
        title={qtr("Factor Strategy Lab", "因子策略实验室", "因子策略實驗室")}
        badge={qtr("Multi-Agent Closed Loop", "多智能体研究闭环", "多智能體研究閉環")}
        subtitle={qtr(
          "End-to-end factor synthesis, autonomous research, backtest verification, and strategy approval.",
          "串联宏观情报、因子库、AI 自主研究、Python 实验、样本外回测与策略审批闭环。",
        )}
        actions={
          <>
            <button type="button" className="qx-pill-active min-h-10 rounded-lg border px-3.5 text-sm font-medium" onClick={() => setTab("initializations")}>
              + {qtr("New Research Run", "新建研究任务", "新建研究任務")}
            </button>
            <button type="button" className={CONTROL} onClick={() => setRevision((v) => v + 1)}>
              {t("quant.refresh")}
            </button>
          </>
        }
      />

      <div role="tablist" aria-label={qtr("Strategy lab sections", "因子策略实验室分区")} className="flex flex-wrap gap-1.5 border-b border-hairline pb-2.5">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
            className={`min-h-9 rounded-lg border px-3.5 text-sm font-medium transition focus-visible:outline-2 focus-visible:outline-focus ${
              tab === item.id ? "qx-pill-active" : "border-hairline bg-card text-ink-secondary hover:bg-raised hover:text-ink"
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {tab === "overview" && (
        <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)_260px]">
          {/* Left Column: Research Config & Engine Status */}
          <aside className="space-y-4">
            <section className={SECTION}>
              <h3 className="text-sm font-semibold text-ink">{qtr("Research Configuration", "研究配置", "研究配置")}</h3>
              <dl className="space-y-2 text-xs">
                <div className="flex justify-between gap-2"><dt className="text-ink-secondary">{qtr("Templates", "可用策略模板")}</dt><dd className="font-medium text-ink tabular-nums">{templateCount}</dd></div>
                <div className="flex justify-between gap-2"><dt className="text-ink-secondary">{qtr("Strategy Versions", "策略版本总数")}</dt><dd className="font-medium text-ink tabular-nums">{totalVersions}</dd></div>
                <div className="flex justify-between gap-2"><dt className="text-ink-secondary">{qtr("Execution Gate", "执行保护")}</dt><dd className="font-medium text-success">{qtr("Approval + Account Gate", "审批与账户门禁")}</dd></div>
              </dl>
              <div className="flex flex-col gap-2 pt-1">
                <button type="button" className="qx-pill-active min-h-10 rounded-lg border px-3 text-sm font-medium" onClick={() => setTab("initializations")}>
                  {qtr("Configure & Start Research →", "配置并开始自主研究 →")}
                </button>
                <a href={quantHref("settings", undefined, undefined, "research")} className={`${CONTROL} inline-flex items-center justify-center`}>
                  {qtr("Open Research Settings", "打开研究参数设置")}
                </a>
              </div>
            </section>
            <section className={SECTION}>
              <h3 className="text-sm font-semibold text-ink">{qtr("Pipeline Engines", "系统运行状态", "系統運行狀態")}</h3>
              <ul className="space-y-2 text-xs">
                {[
                  ["Macro News Agent", qtr("Linked", "已接入"), "bg-success"],
                  ["Autonomous Researcher", qtr("Ready", "就绪"), "bg-accent"],
                  ["Strategy Approval Agent", qtr("Ready", "就绪"), "bg-accent"],
                  ["Python Laboratory", qtr("On-Demand", "按需调用"), "bg-warning"],
                  ["Backtest Engine", qtr("Ready", "正常"), "bg-success"],
                ].map(([name, status, dot]) => (
                  <li key={name} className="flex items-center justify-between gap-2">
                    <span className="text-ink-secondary">{name}</span>
                    <span className="inline-flex items-center gap-1.5 font-medium text-ink">
                      <span className={`inline-block size-2 rounded-full ${dot}`} />
                      {status}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          </aside>

          {/* Center Column: Multi-Agent Workflow Hub */}
          <div className="space-y-4">
            <section className="qx-card qx-card-glow p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-ink">{qtr("Multi-Agent Research Closed Loop", "策略研究全流程 · 多智能体协同闭环")}</h3>
                  <p className="text-xs text-ink-secondary">{qtr("Click any stage node to jump directly to its live workbench.", "点击任意节点可直达对应真实业务工作台。")}</p>
                </div>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-accent-border/40 bg-raised px-2.5 py-1 text-xs text-accent-text">
                  <Database size={13} aria-hidden="true" /> GBrain Core
                </span>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {workflowNodes.map((node) =>
                  node.href ? (
                    <a
                      key={node.title}
                      href={node.href}
                      className={`block rounded-xl border bg-card/85 p-3 transition hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus ${node.tone}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <strong className="text-sm font-semibold text-ink">{node.title}</strong>
                        <span className="rounded bg-raised px-1.5 py-0.5 text-[11px] text-accent-text">{node.role}</span>
                      </div>
                      <p className="mt-1 text-xs text-ink-secondary">{node.desc}</p>
                    </a>
                  ) : (
                    <button
                      key={node.title}
                      type="button"
                      onClick={node.onClick}
                      className={`block w-full rounded-xl border bg-card/85 p-3 text-start transition hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus ${node.tone}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <strong className="text-sm font-semibold text-ink">{node.title}</strong>
                        <span className="rounded bg-raised px-1.5 py-0.5 text-[11px] text-accent-text">{node.role}</span>
                      </div>
                      <p className="mt-1 text-xs text-ink-secondary">{node.desc}</p>
                    </button>
                  ),
                )}
              </div>
            </section>

            <section className={SECTION}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-ink">{qtr("Recent Strategy Versions", "最新策略候选与版本")}</h3>
                <button type="button" className="text-xs font-medium text-accent-text hover:underline" onClick={() => setTab("versions")}>
                  {qtr("View all →", "查看全部 →")}
                </button>
              </div>
              {versions?.error && <p role="alert" className="text-sm text-danger">{versions.error}</p>}
              {!versions && <p role="status" className="text-xs text-ink-secondary">{t("factor.loading")}</p>}
              {versions?.data && (versions.data.items.length ? (
                <ul className="divide-y divide-hairline text-sm">
                  {versions.data.items.slice(0, 5).map((item) => {
                    const timestamp = Date.parse(item.created_at);
                    return (
                      <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                        <button type="button" className="text-start font-medium text-ink hover:text-accent-text" onClick={() => { setSelectedId(item.id); setTab("versions"); }}>
                          {item.definition.name} · {t("strategy.version", { number: item.version })}
                        </button>
                        <div className="flex items-center gap-2 text-xs">
                          <span className="rounded border border-hairline bg-raised px-2 py-0.5 text-ink-secondary" translate="no">{item.state}</span>
                          {Number.isFinite(timestamp) && <time dateTime={item.created_at} className="text-ink-tertiary">{dates.format(timestamp)}</time>}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-xs text-ink-secondary">{t("strategy.versionsEmpty")}</p>
              ))}
            </section>
          </div>

          {/* Right Column: Run Summary KPI Cards */}
          <aside className="space-y-3">
            <QuantKpiTile label={qtr("Strategy Templates", "策略模板数")} value={templateCount} sub={qtr("Available blueprints", "可用于快速派生")} tone="cyan" />
            <QuantKpiTile label={qtr("Candidate Versions", "候选策略版本")} value={totalVersions} sub={qtr("Persisted in database", "主库实时版本数")} tone="violet" />
            <QuantKpiTile label={qtr("Approved / Active", "已审批 / 运行态")} value={approvedCount} sub={qtr("Current page sample", "当前页统计")} tone="mint" />
            <button type="button" onClick={() => setTab("evidence")} className="qx-card block w-full p-3.5 text-start transition hover:bg-raised">
              <span className="flex items-center gap-2 text-xs font-semibold text-ink"><ShieldCheck size={15} className="text-success" />{qtr("Approval Workbench", "策略审批工作台")}</span>
              <span className="mt-1 block text-xs text-ink-secondary">{qtr("Review backtest evidence & submit decisions →", "核对样本外回测证据并提交审批决定 →")}</span>
            </button>
            <button type="button" onClick={() => setTab("history")} className="qx-card block w-full p-3.5 text-start transition hover:bg-raised">
              <span className="flex items-center gap-2 text-xs font-semibold text-ink"><History size={15} className="text-accent-text" />{qtr("Research History", "研究历史记录")}</span>
              <span className="mt-1 block text-xs text-ink-secondary">{qtr("Inspect autonomous research runs & logs →", "回溯自主研究任务与实验产出 →")}</span>
            </button>
          </aside>
        </div>
      )}

      {tab === "templates" && (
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

      {tab === "initializations" && (
        <section className={SECTION}>
          <h3 className="flex items-center gap-2 font-semibold text-ink"><Cpu size={16} />{t("strategy.initializations")}</h3>
          <StrategyInitializations revision={revision} />
        </section>
      )}

      {tab === "history" && (
        <section className={SECTION}>
          <h3 className="flex items-center gap-2 font-semibold text-ink"><Sparkles size={16} />{t("strategy.researchHistory")}</h3>
          <StrategyResearchHistory revision={revision} />
        </section>
      )}

      {tab === "evidence" && (
        <section className={SECTION}>
          <h3 className="flex items-center gap-2 font-semibold text-ink"><ShieldCheck size={16} />{t("strategy.evidence")}</h3>
          <StrategyEvidence revision={revision} versionId={selected?.id} />
        </section>
      )}

      {tab === "versions" && (
        <div className="grid gap-4 lg:grid-cols-[1.2fr_1fr]">
          <section className={SECTION}>
            <h3 className="font-semibold text-ink">{t("strategy.versions")}</h3>
            {versions?.error && <p role="alert" className="text-sm text-danger">{versions.error}</p>}
            {!versions && <p role="status" className="text-sm text-ink-secondary">{t("factor.loading")}</p>}
            {versions?.data && (versions.data.items.length ? <>
              <ul className="divide-y divide-hairline">
                {versions.data.items.map((item) => {
                  const timestamp = Date.parse(item.created_at);
                  return <li key={item.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                    <button type="button" className={CONTROL + " min-w-0 break-all"} aria-pressed={item.id === selectedId}
                      onClick={() => setSelectedId(item.id)}>{item.definition.name} · {t("strategy.version", { number: item.version })}</button>
                    <span className="rounded border border-hairline bg-raised px-2 py-0.5 text-xs" translate="no">{item.state}</span>
                    {Number.isFinite(timestamp) && <time dateTime={item.created_at} className="text-xs text-ink-secondary">{dates.format(timestamp)}</time>}
                  </li>;
                })}
              </ul>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className={CONTROL} disabled={page === 0} onClick={() => setPage(page - 1)}>{t("strategy.previous")}</button>
                <p className="text-sm tabular-nums">{numbers.format(page + 1)} / {numbers.format(Math.max(1, Math.ceil(versions.data.total / PAGE_SIZE)))}</p>
                <button type="button" className={CONTROL} disabled={(page + 1) * PAGE_SIZE >= versions.data.total}
                  onClick={() => setPage(page + 1)}>{t("strategy.next")}</button>
              </div>
            </> : <p className="text-sm text-ink-secondary">{t("strategy.versionsEmpty")}</p>)}
            {selected && <div className="space-y-2 rounded-lg border border-hairline bg-control p-3">
              <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-inset p-3 text-xs">{JSON.stringify(selected.definition, null, 2)}</pre>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={CONTROL} disabled={saving} onClick={() => loadDraft(selected, true)}>{t("strategy.derive")}</button>
                <button type="button" className={CONTROL} disabled={saving} onClick={() => loadDraft(selected, false)}>{t("strategy.copy")}</button>
                <button type="button" className="qx-pill-active min-h-10 rounded-lg border px-3 text-sm font-medium" onClick={() => setTab("evidence")}>{qtr("Inspect Approval Evidence", "查看审批证据")}</button>
              </div>
            </div>}
          </section>

          <form className={SECTION} onSubmit={(event) => { event.preventDefault(); void save(); }}>
            <h3 className="flex items-center gap-2 font-semibold text-ink"><FileCode2 size={16} />{t(template ? "strategy.derive" : "strategy.newDraft")}</h3>
            <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("strategy.definition")}
              <textarea name="definition" rows={14} spellCheck={false} autoComplete="off" value={definition} disabled={saving}
                onChange={(event) => setDefinition(event.target.value)}
                className="rounded-lg border border-hairline bg-control p-3 font-mono text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus" />
            </label>
            <div className="flex flex-wrap gap-2">
              <button type="submit" className="qx-pill-active min-h-10 rounded-lg border px-4 text-sm font-medium disabled:opacity-60" disabled={saving || !definition.trim()}>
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
    </section>
  );
}
