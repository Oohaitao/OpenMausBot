import { useQuantParams, useRecordPage } from "./record-navigation";
import { useRef, useState } from "react";
import { FlaskConical, Cpu, ShieldCheck, Layers, History, FileCode2, Sparkles, Terminal, LineChart } from "lucide-react";
import type { QuantAccount } from "../../../shared/quant-market";
import type { QuantStrategyDraftResult, QuantStrategyTemplate, QuantStrategyVersion } from "../../../shared/quant-strategy";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { ResearchOverview, type LabTab } from "./ResearchOverview";
import { StrategyInitializations } from "./StrategyInitializations";
import { StrategyEvidence } from "./StrategyEvidence";
import { QuantMemoryHistory } from "../memory/QuantMemoryHistory";
import { StrategyResearchHistory } from "./StrategyResearchHistory";
import { PythonLaboratory } from "./PythonLaboratory";
import { ClassicBacktestPanel } from "./ClassicBacktestPanel";
import { QuantResearchSettings } from "./QuantResearchSettings";
import { UsEquityStrategyWorkspace } from "./UsEquityResearchWorkspaces";
import { quantAccountId, useQuantMarket } from "./location";
import { QuantMarketToggle, QuantPageBanner, QuantPagination, formatQuantState, qtr } from "./quant-ui";

const LIST = ["items"] as const;
const ACCOUNT_LIST = ["accounts"] as const;
const SECTION = "qx-card space-y-2.5 p-3.5";
const CONTROL = "min-h-9 rounded-lg border border-hairline bg-control px-3 text-xs text-ink hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60 sm:text-sm";


export function StrategyWorkspace() {
  const market = useQuantMarket();
  return <MarketLab key={market} market={market} />;
}

function MarketLab({ market }: { market: ReturnType<typeof useQuantMarket> }) {
  const equity = market === "US_EQUITY";
  const [params,update] = useQuantParams();
  const accountId = quantAccountId();
  const jobId = params.get("job_id")??"";
  const versionNav = useRecordPage("version");
  const {page,pageSize,id:selectedId,select:setSelectedId} = versionNav;
  const setTab=(section:LabTab)=>update({section,account_id:account?.id},true);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [template, setTemplate] = useState<string>();
  const [definition, setDefinition] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<number>();
  const [failure, setFailure] = useState("");
  const [issues, setIssues] = useState<Array<{ field: string; message: string }>>([]);
  const draftRequest = useRef<{ signature: string; id: string } | undefined>(undefined);

  const tabs: Array<{ id: LabTab; label: string }> = [
    { id: "overview", label: qtr("Overview", "概览", "概覽") },
    { id: "autonomous", label: qtr("Research", "自主研究", "自主研究") },
    { id: "python", label: qtr("Python Lab", "Python 实验室", "Python 實驗室") },
    { id: "candidates", label: qtr("Candidates", "候选策略", "候選策略") },
    { id: "backtest", label: qtr("Backtest", "验证回测", "驗證回測") },
    { id: "approval", label: qtr("Approval", "策略审批", "策略審批") },
    { id: "pool", label: qtr("Strategy Pool", "策略池", "策略池") },
    { id: "history", label: qtr("Research Log", "研究记录", "研究記錄") },
    { id: "config", label: qtr("Research Config", "研究配置", "研究配置") },
  ];

  const tab = tabs.find(item=>item.id===params.get("section"))?.id ?? (accountId ? "approval" : "overview");
  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>(`/api/quant/accounts?market_type=${market}`, revision, ACCOUNT_LIST);
  const account = accounts?.data?.accounts.find((item) => String(item.id) === accountId) ?? accounts?.data?.accounts[0];
  const templates = useQuantQuery<{ items: QuantStrategyTemplate[] }>(!equity && tab === "pool" ? "/api/quant/strategy/templates" : null, revision, LIST);
  const versions = useQuantQuery<{ items: QuantStrategyVersion[]; total: number }>(
    !equity && (tab === "candidates" || tab === "approval") ? "/api/quant/strategy/versions?offset=" + page * pageSize + "&limit=" + pageSize : null, revision, LIST);
  const selectedQuery = useQuantQuery<{ items:QuantStrategyVersion[] }>(
    !equity && selectedId && (tab==="approval" || tab==="candidates") ?
      "/api/quant/strategy/versions?version_id="+encodeURIComponent(selectedId) : null, revision, LIST);
  const selected = selectedQuery?.data?.items[0];
  const dates = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "short" });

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
      versionNav.change({version_id:reply.item.id});
      setRevision((value) => value + 1);
    } catch (error) {
      setFailure(error instanceof ApiError ? error.message : t("quant.unavailable"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="qx-page qx-page-fit qr-lab-page" data-section={tab}>
      <QuantPageBanner
        icon={<FlaskConical size={18} aria-hidden="true" />}
        title={qtr("Factor Strategy Lab", "因子策略实验室", "因子策略實驗室")}
        actions={
          <>
            <QuantMarketToggle compact />
            {accounts?.data?.accounts.length ? (
              <select aria-label={t("quant.account")} disabled={saving} className={CONTROL + " max-w-48"} value={account?.id ?? ""} onChange={(e) => { update({...Object.fromEntries([...params.keys()].filter(k=>k!=="market").map(k=>[k,null])),section:tab,account_id:e.target.value}); setMemoryOpen(false); setTemplate(undefined); setDefinition(""); setIssues([]); setSaved(undefined); setFailure(""); }}>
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

      <nav aria-label={qtr("Strategy lab sections", "因子策略实验室分区")} className="qr-lab-tabs border-b border-hairline">
        <select aria-label="实验室分区" value={tab} onChange={e=>setTab(e.target.value as LabTab)}>
          {tabs.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
        {tabs.map((item) => (
          <button
            key={item.id} data-quick={item.id!==tab && (item.id==="overview"||item.id==="history")}
            type="button"
            aria-current={tab === item.id ? "page" : undefined}
            onClick={() => setTab(item.id)}
            className={`min-h-10 shrink-0 border-b-2 px-3 text-sm font-medium focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus ${
              tab === item.id ? "border-accent text-accent-text" : "border-transparent text-ink-secondary hover:bg-raised hover:text-ink"
            }`}
          >
            {item.label}
          </button>
        ))}
      </nav>

      {accounts?.error && <p role="alert" className="text-sm text-danger">{accounts.error}</p>}
      {!accounts && <p role="status" className="text-sm text-ink-secondary">{t("factor.loading")}</p>}
      {accounts?.data && !account && <p className="text-sm text-ink-secondary">{t("quant.noAccounts")}</p>}
      {tab === "overview" && account && (
        <ResearchOverview key={account.id} account={account} revision={revision} market={market}
          open={(section, job, memory, state) => {
            setMemoryOpen(!!memory);
            update({account_id:account.id,section,job_id:job,job_page:1,job_state:state,job_mode:null,job_keyword:null,
              job_symbol:null,job_since:null,job_until:null,step_page:null,exp_page:null},true);
          }} />
      )}

      {tab === "config" && (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <QuantResearchSettings key={account?.id} accountId={account?.id} market={market} />
        </div>
      )}

      {account && tab !== "overview" && tab !== "config" && (
        <div key={account.id+":"+tab} className="min-h-0 min-w-0 flex-1 space-y-3 overflow-auto pb-4">
          {selectedQuery?.error && <p role="alert">{selectedQuery.error}</p>}
          {tab === "history" && account && (
            <details className={SECTION} open={memoryOpen} onToggle={(event) => setMemoryOpen(event.currentTarget.open)}>
              <summary className="cursor-pointer font-semibold text-ink">{qtr("GBrain Memory", "GBrain 记忆")}</summary>
              {memoryOpen && <QuantMemoryHistory key={account.id} fixedAccount={account.id} />}
            </details>
          )}
          {equity && <UsEquityStrategyWorkspace key={tab} section={tab} fixedAccount={account} initialJobId={jobId} outerRevision={revision} />}

          {!equity && tab === "autonomous" && (
            <section className={SECTION}>
              <h3 className="flex items-center gap-2 font-semibold text-ink"><Cpu size={16} />{t("strategy.initializations")}</h3>
              <StrategyInitializations account={account} revision={revision} />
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
              {selectedId && <div className="qr-tools">
                <span>{selected ? selected.definition.name+" · 版本 "+selected.version : selectedQuery?.data?"该版本不可用":"正在读取版本…"}</span>
                <button type="button" onClick={()=>update({version_id:null,review_page:1,review_id:null})}>查看全部审批</button>
              </div>}
              <StrategyEvidence account={account} revision={revision} versionId={selectedId || undefined} />
            </section>
          )}

          {!equity && tab === "pool" && (
            <section className={SECTION}>
              <h3 className="flex items-center gap-2 font-semibold text-ink"><Layers size={16} />{qtr("Strategy pool", "策略池")}</h3>
              <StrategyEvidence account={account} revision={revision} pool />
              <details className="mt-4 border-t border-hairline pt-3">
                <summary className="cursor-pointer pb-2 font-medium">{t("strategy.templates")}</summary>
              {templates?.error && <p role="alert" className="text-sm text-danger">{templates.error}</p>}
              {templates?.data && <ul className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
                {templates.data.items.map((item) => <li key={item.code} className="min-w-0 rounded-xl border border-hairline bg-control p-3">
                  <p className="font-medium text-ink">{item.name}</p>
                  <p className="mt-1 break-all text-xs text-ink-secondary" translate="no">{item.code}</p>
                </li>)}
              </ul>}
              </details>
            </section>
          )}

          {!equity && tab === "history" && (
            <section className={SECTION}>
              <h3 className="flex items-center gap-2 font-semibold text-ink"><History size={16} />{t("strategy.researchHistory")}</h3>
              <StrategyResearchHistory account={account} initialJobId={jobId} revision={revision} />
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
                            onClick={() => {setSelectedId(item.id);update({review_page:1,review_id:null});}}>{item.definition.name} · {t("strategy.version", { number: item.version })}</button>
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
                    {...versionNav.pager} total={versions.data.total}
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
