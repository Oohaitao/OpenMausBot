import { displayRiskField } from "./risk-input";
import { useRecordPage } from "./record-navigation";
import { HistoryPane } from "./ResearchRows";
import { useState, type ReactNode } from "react";
import type { QuantAccount } from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { StrategyRankings } from "./StrategyRankings";
import { ResearchEvidence } from "./ResearchEvidence";
import type { QuantStrategyResearchDetail } from "../../../shared/quant-strategy";
import { QuantMemoryHistory } from "../memory/QuantMemoryHistory";
import { quantHref } from "./location";
import { tradingReferenceHref } from "../../../shared/quant-trading";
import { formatQuantState, qtr, QuantPagination } from "./quant-ui";

type MatchScope = { market_source: string; symbols: string[]; native: boolean };
type MatchCandidate = {
  strategy_version_id:string; name?:string; definition?:{name?:string}; score?:number;
  eligible?:boolean; readiness?:boolean; eligibility?:boolean; oos_ref?:string|null;
  reject_reasons?:string[]; eligibility_reasons?:string[]; readiness_reasons?:string[];
  points?:{regime:number; factors:number; oos:number};
};
type MatchResult = {
  state?:string; reason?:string; min_score?:number; candidates?:MatchCandidate[]; selected_version_id?:string;
  ready_ids?:string[]; bar_closed_at?:number; market_asof?:number; matching_timeframe?:string; preview?:boolean;
};

interface Evidence {
  match_scope?:MatchScope;
  last_decision?:{reference:string;occurred_at:number};
  totals: { reviews:number; matches:number; active:number };
  seats: Array<{ topic_key: string; topic_name: string; seat: {
    id: string;
    strategy_version_id: string;
    version: number | null;
    version_state: string | null;
    admission_state: string | null;
    admission_evidence?: Record<string, unknown> | null;
    definition: { name: string } | null;
  } | null }>;
  matches: Array<{ id: string; symbol: string; market_source: string; matching_timeframe: string;
    bar_closed_at: number; state: string; selected_version_id: string | null }>;
  active: Array<{ id: string; symbol: string; market_source: string; strategy_version_id: string | null;
    activated_at: number }>;
  reviews: Array<{ id: string; name?:string; strategy_version_id: string; state: string; admission_state: string | null;
    created_at: string; decision: Record<string, unknown>; math_evidence?: QuantStrategyResearchDetail["math_evidence"] }>;
}

const SECTIONS = ["seats", "matches", "active", "reviews"] as const;
const NO_LISTS = [] as const;
const EVENT_LIST = ["events"] as const;

export function StrategyEvidence({ revision, versionId, account, pool = false }: { revision: number; versionId?: string; account?: QuantAccount; pool?: boolean }) {
  const [refresh, setRefresh] = useState(0);
  const [rankings,setRankings]=useState(false);
  const [memory,setMemory]=useState(false);
  const matches=useRecordPage("match");
  const active=useRecordPage("active");
  const reviews=useRecordPage("review");
  const evidence = useQuantQuery<Evidence>(account ? "/api/quant/strategy/evidence?"+new URLSearchParams({
    account_id:String(account.id),...(versionId?{version_id:versionId}:{}),
    match_limit:String(matches.pageSize),match_offset:String(matches.offset),active_limit:String(active.pageSize),
    active_offset:String(active.offset),review_limit:String(reviews.pageSize),review_offset:String(reviews.offset),
  }):null, revision + refresh, SECTIONS);
  const dates = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "short", timeStyle: "short" });
  const failure = evidence?.error;
  const data = evidence?.data;
  const selected = data?.reviews.find(item=>item.id===reviews.id)??data?.reviews[0];

  const matchControls = account && data && (data.match_scope?.symbols?.length ?
    <MatchControls key={[account.id, data.match_scope.market_source, ...data.match_scope.symbols].join("/")}
      account={account.id} scope={data.match_scope} onPublished={() => setRefresh(value => value + 1)}/> :
    <p className="text-sm text-ink-secondary">请先在交易设置中选择行情来源和交易标的。</p>);
  if (pool) return <div className="space-y-4">
    {matchControls}
    {failure && <p role="alert" className="text-sm text-danger">{failure}</p>}
    {!evidence && <p role="status">{t("factor.loading")}</p>}
    {data && <>
      <div className="flex flex-wrap gap-3 text-sm tabular-nums text-ink-secondary">
        <span>{qtr("Occupied seats", "已占席位")} {data.seats.filter(row => row.seat).length} / {data.seats.length}</span>
        <span>{t("strategy.activeVersions")} {data.totals.active}</span>
      </div>
      <EvidenceList title="strategy.poolSeats" count={data.seats.length}>
        {data.seats.map(({ topic_key, topic_name, seat }) => <li key={topic_key} className="min-w-0 space-y-1 p-3">
          <p>{topic_name}</p>
          <p className="break-words text-ink-secondary">{seat?.definition?.name ?? qtr("Vacant", "暂无入选版本")}
            {seat?.version != null && " · " + t("strategy.version", { number: seat.version })}</p>
          {seat && <p className="text-xs">{[seat.version_state, seat.admission_state].filter(Boolean).map(v => formatQuantState(v)).join(" · ")}</p>}
          {seat?.admission_evidence && <details><summary className="cursor-pointer text-xs">{t("strategy.evidence")}</summary>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(seat.admission_evidence,displayRiskField,2)}</pre>
          </details>}
        </li>)}
      </EvidenceList>
      <QuantPagination {...matches.pager} total={data.totals.matches} note="匹配记录"/>
      <EvidenceList title="strategy.matchRuns" count={data.totals.matches}>
        {data.matches.map((match) => <li key={match.id} className="space-y-1 p-3">
          <p translate="no">{match.symbol} · {match.market_source} · {match.matching_timeframe} · {formatQuantState(match.state)}</p>
          <p className="text-ink-secondary">{dates.format(match.bar_closed_at * 1000)}</p>
          <p className="break-all text-xs text-ink-secondary" translate="no">{data.seats.find(row => row.seat?.strategy_version_id === match.selected_version_id)?.seat?.definition?.name ?? match.selected_version_id ?? qtr("No selection", "未选择策略")}</p>
          <details><summary className="cursor-pointer">{t("strategy.evidence")}</summary>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(match, null, 2)}</pre>
          </details>
        </li>)}
      </EvidenceList>
      <QuantPagination {...active.pager} total={data.totals.active} note="激活记录"/>
      <EvidenceList title="strategy.activeVersions" count={data.totals.active}>
        {data.active.map((item) => <li key={item.id} className="space-y-1 p-3">
          <p translate="no">{item.symbol} · {item.market_source}</p>
          <p className="text-ink-secondary">{dates.format(item.activated_at * 1000)}</p>
          <p className="break-all text-xs text-ink-secondary" translate="no">{data.seats.find(row => row.seat?.strategy_version_id === item.strategy_version_id)?.seat?.definition?.name ?? item.strategy_version_id ?? "—"}</p>
        </li>)}
      </EvidenceList>
    </>}
  </div>;

  return <div className="space-y-4 pt-3">
    {failure && <p role="alert" className="text-sm text-danger">{failure}</p>}
    {versionId && account && data && <p>{data.last_decision
      ? <a className="qr-link" href={tradingReferenceHref("CRYPTO",account.id,data.last_decision.reference,data.last_decision.occurred_at)}>
        {qtr("Most recent decision with this version","查看本版本最近一次判断")} · {dates.format(data.last_decision.occurred_at*1000)}</a>
      : qtr("No decision linked to this version","本账户未见对应版本的决策记录")}</p>}
    {account && <a className="inline-flex min-h-10 items-center rounded-lg border border-hairline px-3 text-sm hover:bg-raised" href={quantHref("settings", account.id, undefined, "risk")}>{t("trading.admissions")}</a>}
    {account && <details className="rounded-lg border border-hairline p-3" onToggle={event=>setRankings(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">{t("strategy.replayRanking")}</summary>
      {rankings && <StrategyRankings key={account.id} account={account.id} revision={revision+refresh}/>}
    </details>}
    {account && <details className="rounded-lg border border-hairline p-3" onToggle={event=>setMemory(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">{t("strategy.memoryEvidence")}</summary>
      {memory && <QuantMemoryHistory key={account.id} fixedAccount={account.id}/>}
    </details>}
    {account && versionId && <ReviewControls key={account.id + ":" + versionId} account={account.id}
      version={versionId} onSubmitted={() => setRefresh((value) => value + 1)} />}
    {matchControls}
    {account && !evidence && <p role="status" className="text-sm text-ink-secondary">{t("factor.loading")}</p>}
    {!account && <p className="text-sm text-ink-secondary">{t("strategy.evidenceEmpty")}</p>}
    {data && <>
      <h4 className="font-semibold">{t("strategy.approvalEvidence")} · {data.totals.reviews}</h4>
      <HistoryPane id={reviews.id} ids={data.reviews.map(r=>r.id)} onSelect={id=>reviews.select(id,!!id&&!reviews.id)}
        list={<>
          <QuantPagination {...reviews.pager} total={data.totals.reviews}/>
          {data.reviews.map(review=><button type="button" key={review.id} className="qr-row" data-row={review.id} aria-current={selected?.id===review.id}
            onClick={()=>reviews.select(review.id,!reviews.id)}>
            <span><strong>{review.name??review.strategy_version_id}</strong><b>{formatQuantState(review.state)}</b></span>
            <time>{dates.format(new Date(review.created_at))}</time>
            <small>{String(review.decision?.reason??review.decision?.summary??(review.admission_state?formatQuantState(review.admission_state):"查看审批依据"))}</small>
          </button>)}
          {!data.reviews.length && <p className="p-3">没有符合条件的审批记录。</p>}
          {data.totals.reviews>reviews.pageSize && <QuantPagination {...reviews.pager} total={data.totals.reviews}/>}
        </>}>
        {selected && <article key={selected.id} className="space-y-3 p-3">
          <h4>{selected.name}</h4>
          <p translate="no">{formatQuantState(selected.state)}{selected.admission_state ? " · " + formatQuantState(selected.admission_state) : ""}</p>
          <p className="break-all text-xs text-ink-secondary" translate="no">{selected.strategy_version_id}</p>
          {selected.math_evidence && <ResearchEvidence evidence={selected.math_evidence} />}
          {account && selected.state === "REVISION_REQUIRED" &&
            <RevisionControl account={account.id} review={selected.id} />}
          {account && <ReviewDiscussion account={account.id} review={selected.id} revision={revision + refresh} />}
          <details><summary className="cursor-pointer">{t("strategy.evidence")}</summary>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(selected, displayRiskField, 2)}</pre>
          </details>
        </article>}
      </HistoryPane>
    </>}
  </div>;
}

function ReviewDiscussion({ account, review, revision }: { account: number; review: string; revision: number }) {
  const [open, setOpen] = useState(false);
  const discussion = useQuantQuery<{ root_review_id: string; has_active_followups: boolean;
    events: Array<{ id: string; type: string; at?: string; speaker?: string; state?: string; [key: string]: unknown }> }>(
    open ? "/api/quant/strategy/review-discussion?" + new URLSearchParams({
      account_id: String(account), review_id: review
    }) : null, revision, EVENT_LIST, 15_000);
  return <details onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer">{t("strategy.reviewDiscussion")}</summary>
    {discussion?.error && <p role="alert" className="text-danger text-xs">{discussion.error}</p>}
    {open && !discussion?.data && !discussion?.error && <p role="status" className="text-xs text-ink-secondary">{t("factor.loading")}</p>}
    {discussion?.data && <div className="space-y-2">
      <p className="text-xs text-ink-secondary break-all">{discussion.data.root_review_id}
        {discussion.data.has_active_followups && " · " + t("strategy.reviewFollowupsActive")}</p>
      <ol className="space-y-2 border-l border-hairline pl-3">
        {discussion.data.events.map(({id,type,at,speaker,state,...evidence}) => <li key={id} className="space-y-1 text-sm">
          <p className="font-medium" translate="no">{[type,speaker,state].filter(Boolean).join(" · ")}</p>
          <p className="text-xs text-ink-secondary">{at}</p>
          <details><summary className="cursor-pointer text-xs">{t("strategy.evidence")}</summary>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(evidence,displayRiskField,2)}</pre>
          </details>
        </li>)}
      </ol>
    </div>}
  </details>;
}

function RevisionControl({ account, review }: { account: number; review: string }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  async function submit() {
    setBusy(true);
    setResult("");
    try {
      const reply = await api<{ job_id: string; state: string }>("/api/quant/strategy/review-research", {
        method: "POST", body: JSON.stringify({ account_id: account, review_id: review }),
      });
      setResult(reply.state + " · " + reply.job_id);
    } catch (error) {
      setResult(error instanceof ApiError ? error.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }
  return <div className="space-y-1">
    <button type="button" disabled={busy} className="min-h-10 rounded-lg border border-hairline px-3 text-sm"
      onClick={() => void submit()}>{t("strategy.reviewRevisionResearch")}</button>
    {result && <p role="status" className="break-all text-xs">{result}</p>}
  </div>;
}

function MatchControls({ account, scope, onPublished }: { account: number; scope: MatchScope; onPublished: () => void }) {
  const [symbol, setSymbol] = useState(scope.symbols[0]!);
  const [result, setResult] = useState<MatchResult>();
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false);
  const source = scope.market_source;
  const control = "min-h-10 rounded-lg border border-hairline bg-control px-3 text-sm hover:bg-raised disabled:opacity-50";
  async function inspect(action: "match-preview" | "entry-pool" | "match") {
    setBusy(true);
    setResult(undefined);
    setPage(0);
    const query = new URLSearchParams({ account_id: String(account), source, symbol });
    try {
      const reply = await api<MatchResult>("/api/quant/strategy/" + action + (action === "match" ? "" : "?" + query),
        action === "match" ? {method:"POST",body:JSON.stringify({account_id:account, source, symbol})} : {});
      setResult(reply);
      if (action === "match" && !reply.reason) onPublished();
    } catch (error) {
      setResult({reason:error instanceof ApiError ? error.message : t("quant.unavailable")});
    } finally { setBusy(false); }
  }
  const rows = result?.candidates ?? [];
  const ready = rows.filter(row => row.eligible ?? (row.eligibility && row.readiness));
  const pool = !!result?.ready_ids;
  const at = result?.bar_closed_at ?? result?.market_asof;
  const size = 5;
  return <section className="min-w-0 space-y-3 rounded-lg border border-hairline p-3" aria-label="策略匹配">
    <div className="flex flex-wrap items-center gap-2">
      <strong className="mr-1 text-sm">{source}</strong>
      <select className={control} value={symbol} disabled={busy} aria-label={t("strategy.matchSymbol")}
        onChange={event=>{setSymbol(event.target.value);setResult(undefined);}}>
        {scope.symbols.map(s=><option key={s}>{s}</option>)}
      </select>
      <button type="button" className={control} disabled={busy} onClick={()=>void inspect("match-preview")}>{t("strategy.previewMatch")}</button>
      <button type="button" className={control} disabled={busy} onClick={()=>void inspect("entry-pool")}>{t("strategy.entryPoolPreview")}</button>
      {scope.native && <button type="button" className={control} disabled={busy || !result?.preview || !!result.reason}
        onClick={()=>void inspect("match")}>{t("strategy.publishMatch")}</button>}
    </div>
    {!scope.native && <p className="text-xs text-ink-secondary">当前仅可预览，本机未接管观察账户匹配。</p>}
    {busy && <p role="status">{t("factor.loading")}</p>}
    {result?.reason ? <p role="alert" className="text-sm text-danger">{formatQuantState(result.reason)}</p> : result && <>
      <div role="status" className="space-y-1 text-sm">
        <p className="font-medium">{pool?"入场候选池":result.preview?"匹配预览":"匹配记录"} · {result.matching_timeframe}
          {at && " · "+(pool?"筛选于 ":"闭合于 ")+new Date(at*1000).toLocaleString(undefined,{hour12:false})}</p>
        <p>{result.state && formatQuantState(result.state)+" · "}{pool?"就绪":"符合"} {ready.length} / {rows.length}
          {result.min_score!=null && " · 最低分 "+result.min_score.toFixed(2)}
          {ready.length>0 && " · 独立样本外支持 "+ready.filter(row=>row.oos_ref).length+" 个"}</p>
      </div>
      <ul className="divide-y divide-hairline text-sm">
        {rows.slice(page*size,(page+1)*size).map(row=>{
          const reasons = row.reject_reasons ?? [...(row.eligibility_reasons??[]), ...(row.readiness_reasons??[])];
          const selected = row.strategy_version_id===result.selected_version_id;
          const parts = row.points;
          return <li key={row.strategy_version_id} className="space-y-1 py-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4">
              <strong className="min-w-0 [overflow-wrap:anywhere]">{row.name??row.definition?.name??row.strategy_version_id}</strong>
              <span className="shrink-0 tabular-nums">{selected?(result.preview?"预选":"已选"):ready.includes(row)?(pool?"就绪":"符合"):"未通过"}
                {row.score!=null && " · "+row.score.toFixed(2)}</span>
            </div>
            {parts && <p className="text-xs tabular-nums text-ink-secondary">行情适配 {parts.regime.toFixed(2)}
              {" · 因子 "+parts.factors.toFixed(2)+" · 独立样本外 "+parts.oos.toFixed(2)}</p>}
            {!!reasons.length && <p className="text-xs text-ink-secondary">{reasons.map(formatQuantState).join(" · ")}</p>}
          </li>;
        })}
      </ul>
      {rows.length>size && <QuantPagination page={page} pageSize={size} total={rows.length} onPageChange={setPage}/>}
      <details><summary className="cursor-pointer text-xs text-ink-secondary">原始依据与因子快照</summary>
        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(result,displayRiskField,2)}</pre>
      </details>
    </>}
  </section>;
}

function ReviewControls({ account, version, onSubmitted }: { account: number; version: string; onSubmitted: () => void }) {
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<string>();
  const [revalidateKey, setRevalidateKey] = useState(() => crypto.randomUUID());
  const [localRefresh, setLocalRefresh] = useState(0);
  const query = new URLSearchParams({ account_id: String(account), strategy_version_id: version });
  const readiness = useQuantQuery<{ version_state?: string; evaluation_id?: string | null; can_submit?: boolean; gate_blockers?: string[]; reason?: string; math_evidence?: QuantStrategyResearchDetail["math_evidence"] }>(
    checking ? "/api/quant/strategy/review-readiness?" + query : null, localRefresh, NO_LISTS);
  const revalidation = useQuantQuery<{ version_state: string; evaluation_id: string | null; approval_current: boolean;
    job: { job_id: string; state: string; conclusion: string | null; error_code: string | null } | null }>(
    checking ? "/api/quant/strategy/revalidation?" + query : null, localRefresh, NO_LISTS);
  const controls = "min-h-11 rounded-lg border border-hairline px-3 text-sm text-ink hover:bg-raised disabled:opacity-60";
  const canRevalidate = revalidation?.data && ["APPROVED", "SUSPENDED"].includes(revalidation.data.version_state);

  async function submit() {
    setBusy(true);
    try {
      const result = await api<{ state: string; reason?: string; gate_blockers?: string[] }>("/api/quant/strategy/review", {
        method: "POST", body: JSON.stringify({ account_id: account, strategy_version_id: version }),
      });
      setReceipt(result.reason ?? result.gate_blockers?.join(" · ") ?? result.state);
      setLocalRefresh((value) => value + 1);
      onSubmitted();
    } catch {
      setReceipt(t("strategy.reviewUnavailable"));
    } finally {
      setBusy(false);
    }
  }

  async function revalidate() {
    setBusy(true);
    try {
      const result = await api<{ state: string; job_id?: string; reason?: string }>("/api/quant/strategy/revalidate", {
        method: "POST",
        body: JSON.stringify({
          account_id: account,
          strategy_version_id: version,
          request_id: revalidateKey,
          ...(revalidation?.data?.evaluation_id ? { expected_evaluation_id: revalidation.data.evaluation_id } : {}),
        }),
      });
      if (result.reason) setReceipt(result.reason);
      else {
        setRevalidateKey(crypto.randomUUID());
        setReceipt(result.state + (result.job_id ? " · " + result.job_id : ""));
        setLocalRefresh((value) => value + 1);
        onSubmitted();
      }
    } catch (error) {
      setReceipt(error instanceof ApiError ? error.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  return <div className="space-y-2 rounded-lg border border-hairline p-3">
    <p className="break-all text-xs text-ink-secondary" translate="no">{version}</p>
    <div className="flex flex-wrap gap-2">
      <button className={controls} type="button" onClick={() => setChecking(true)}>{t("strategy.reviewCheck")}</button>
      {readiness?.data?.can_submit && <button className={controls} type="button"
        disabled={busy} onClick={() => void submit()}>{t("strategy.reviewSubmit")}</button>}
      {canRevalidate && <button className={controls} type="button"
        disabled={busy} onClick={() => void revalidate()}>{t("strategy.revalidateSubmit")}</button>}
    </div>
    {checking && !readiness && <p role="status" className="text-sm">{t("factor.loading")}</p>}
    {(readiness?.error || readiness?.data?.reason) && <p role="alert" className="text-sm text-danger">
      {readiness.error ?? readiness.data?.reason}</p>}
    {revalidation?.data?.job && <p className="break-all text-xs text-ink-secondary" translate="no">
      {t("strategy.revalidationStatus")} · {[revalidation.data.job.state, revalidation.data.job.conclusion,
        revalidation.data.job.error_code, revalidation.data.job.job_id].filter(Boolean).join(" · ")}
    </p>}
    {readiness?.data?.math_evidence && <ResearchEvidence evidence={readiness.data.math_evidence} />}
    {readiness?.data?.gate_blockers?.map((blocker) => <p key={blocker} className="text-sm" translate="no">{blocker}</p>)}
    {receipt && <p role="status" className="text-sm">{receipt}</p>}
  </div>;
}

function EvidenceList({ title, count, children }: { title: LocaleKey; count: number; children: ReactNode }) {
  return <section className="space-y-2">
    <h4 className="font-medium text-ink">{t(title)}</h4>
    {count ? <ul className="divide-y divide-hairline rounded-lg border border-hairline text-sm">{children}</ul>
      : <p className="text-sm text-ink-secondary">{t("strategy.evidenceEmpty")}</p>}
  </section>;
}
