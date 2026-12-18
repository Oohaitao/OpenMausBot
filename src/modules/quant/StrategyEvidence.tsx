import { useRecordPage } from "./record-navigation";
import { HistoryPane } from "./ResearchRows";
import { useState, type ReactNode } from "react";
import type { QuantAccount } from "../../../shared/quant-market";
import { QUANT_SOURCES, type QuantSource } from "../../../shared/quant-market";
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

interface Evidence {
  last_decision?:{reference:string;occurred_at:number};
  totals: { reviews:number; matches:number; active:number };
  seats: Array<{ topic_key: string; topic_name: string; seat: {
    id: string;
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

  if (pool) return <div className="space-y-4">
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
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(seat.admission_evidence,null,2)}</pre>
          </details>}
        </li>)}
      </EvidenceList>
      <QuantPagination {...matches.pager} total={data.totals.matches} note="匹配记录"/>
      <EvidenceList title="strategy.matchRuns" count={data.totals.matches}>
        {data.matches.map((match) => <li key={match.id} className="space-y-1 p-3">
          <p translate="no">{match.symbol} · {match.market_source} · {match.matching_timeframe} · {formatQuantState(match.state)}</p>
          <p className="text-ink-secondary">{dates.format(match.bar_closed_at * 1000)}</p>
          <p className="break-all text-xs text-ink-secondary" translate="no">{data.seats.find(row => row.seat?.id === match.selected_version_id)?.seat?.definition?.name ?? match.selected_version_id ?? qtr("No selection", "未选择策略")}</p>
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
          <p className="break-all text-xs text-ink-secondary" translate="no">{item.strategy_version_id ?? "—"}</p>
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
    {account && <MatchControls key={account.id} account={account.id}
      onPublished={() => setRefresh((value) => value + 1)} />}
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
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(selected, null, 2)}</pre>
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
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(evidence,null,2)}</pre>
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

function MatchControls({ account, onPublished }: { account: number; onPublished: () => void }) {
  const [source, setSource] = useState<QuantSource>("binance");
  const [symbol, setSymbol] = useState("");
  const [result, setResult] = useState<{ state: string; reason?: string }>();
  const [busy, setBusy] = useState(false);
  const [pool, setPool] = useState<unknown>(null);
  const normalized = symbol.trim().toUpperCase();
  const control = "min-h-11 rounded-lg border border-hairline bg-card px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60";

  async function match(publish: boolean) {
    setBusy(true);
    setResult(undefined);
    const query = new URLSearchParams({ account_id: String(account), source, symbol: normalized });
    try {
      const reply = await api<{ state: string; reason?: string }>(publish
        ? "/api/quant/strategy/match" : "/api/quant/strategy/match-preview?" + query,
      publish ? { method: "POST", body: JSON.stringify({ account_id: account, source, symbol: normalized }) } : {});
      setResult(reply);
      if (publish && !reply.reason) onPublished();
    } catch {
      setResult({ state: "UNAVAILABLE", reason: t("quant.unavailable") });
    } finally {
      setBusy(false);
    }
  }

  async function inspectPool() {
    setBusy(true);
    setPool(null);
    try {
      setPool(await api("/api/quant/strategy/entry-pool?" + new URLSearchParams({
        account_id: String(account), source, symbol: normalized
      })));
    } catch (error) {
      setPool({ reason: error instanceof ApiError ? error.message : t("quant.unavailable") });
    } finally { setBusy(false); }
  }

  const ready = /^[A-Z0-9]{1,20}$/.test(normalized) && !busy;
  return <form className="space-y-3 rounded-lg border border-hairline p-3"
    onSubmit={(event) => { event.preventDefault(); if (ready) void match(false); }}>
    <div className="flex flex-wrap items-end gap-2">
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("strategy.matchSource")}
        <select className={control} value={source} disabled={busy} onChange={(event) => {
          const venue = QUANT_SOURCES.find((item) => item === event.target.value);
          if (venue) setSource(venue);
          setResult(undefined); setPool(null);
        }}>
          {QUANT_SOURCES.map((item) => <option value={item} key={item}>{item}</option>)}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("strategy.matchSymbol")}
        <input className={control + " w-36"} value={symbol} maxLength={20} disabled={busy}
          onChange={(event) => { setSymbol(event.target.value); setResult(undefined); setPool(null); }} />
      </label>
      <button type="button" className={control} disabled={!ready} onClick={() => void inspectPool()}>
        {t("strategy.entryPoolPreview")}</button>
      <button type="submit" className={control} disabled={!ready}>{t("strategy.previewMatch")}</button>
      <button type="button" className={control} disabled={!ready || !result || Boolean(result.reason)}
        onClick={() => void match(true)}>{t("strategy.publishMatch")}</button>
    </div>
    {result && <div role="status">
      {result.reason ? <p className="text-sm text-danger">{result.reason}</p> :
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(result, null, 2)}</pre>}
    </div>}
    {pool !== null && <details open><summary className="cursor-pointer">{t("strategy.entryPoolPreview")}</summary>
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(pool,null,2)}</pre>
    </details>}
  </form>;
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
