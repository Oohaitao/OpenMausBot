import { useEffect, useState } from "react";
import type { QuantTimelineDetail, QuantTimelineItem } from "../../../shared/quant-collection";
import type { QuantAccount, QuantSource } from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import { quantAccountId, quantHref } from "./location";
import { useQuantQuery } from "./query";

const ACCOUNTS = ["accounts"] as const;
const ITEMS = ["items"] as const;
const NO_LISTS = [] as const;
const initialSnapshot=()=>new URLSearchParams(location.hash.split("?")[1]).get("snapshot")??"";
const CONTROL = "min-h-11 rounded-lg border border-hairline bg-card px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";
const STAGES = { analysis: "collection.timelineAnalysis", decision: "collection.timelineDecision",
  reflection: "collection.timelineReflection" } as const;

export function CollectionTimeline({ source, revision, fixedAccount }: { source: QuantSource; revision: number; fixedAccount?: number }) {
  const [accountId, setAccountId] = useState(quantAccountId);
  const [snapshotId, setSnapshotId] = useState(initialSnapshot);
  const [snapshotOpen,setSnapshotOpen]=useState(false);
  const [selectedRun,setSelectedRun]=useState("");
  const [step,setStep]=useState<number|null>(null);
  const [playing,setPlaying]=useState(false);
  const [eventFilter,setEventFilter]=useState("");
  const [eventQuery,setEventQuery]=useState("");
  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>(fixedAccount == null ? "/api/quant/accounts" : null, revision, ACCOUNTS);
  const account = accounts?.data?.accounts.find((item) => String(item.id) === accountId) ?? accounts?.data?.accounts[0];
  const selectedAccountId = fixedAccount ?? account?.id;
  const linked=useQuantQuery<{snapshot_id:string;source:QuantSource;symbol:string}>(snapshotId&&selectedAccountId!=null?"/api/quant/collection/snapshot-location?"+new URLSearchParams({account_id:String(selectedAccountId),snapshot:snapshotId}):null,revision,NO_LISTS);
  const selectedSource=linked?.data?.source??source;
  const scope = selectedAccountId != null ? { account_id: String(selectedAccountId), source:selectedSource } : null;
  const timeline = useQuantQuery<{ items: QuantTimelineItem[] }>(
    scope ? "/api/quant/collection/timeline?" + new URLSearchParams(scope) : null, revision, ITEMS, 15_000);
  const snapshot = snapshotId?timeline?.data?.items.find(item=>item.snapshot_id===snapshotId):timeline?.data?.items[0];
  const target=snapshotId&&linked?.data?{snapshot_id:linked.data.snapshot_id,symbol:linked.data.symbol}:snapshotId?null:snapshot;
  const snapshotQuery = scope && target ? new URLSearchParams({ ...scope, snapshot: target.snapshot_id, symbol: target.symbol }) : null;
  const detail = useQuantQuery<QuantTimelineDetail>(
    snapshotQuery ? "/api/quant/collection/timeline-detail?" + snapshotQuery : null, revision, NO_LISTS, 15_000);
  const savedSnapshot=useQuantQuery<Record<string,unknown>>(snapshotOpen&&step==null&&snapshotQuery?"/api/quant/collection/snapshot-evidence?"+snapshotQuery:null,revision,NO_LISTS);
  const dates = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "short", timeStyle: "medium" });
  const time = (value: number | null) => value === null ? "—" : dates.format(value * 1_000);
  const eventTime = (value: string) => {
    const timestamp = Date.parse(/Z$|[+-]\d\d:\d\d$/.test(value) ? value : value + "Z");
    return Number.isFinite(timestamp) ? dates.format(timestamp) : "—";
  };
  const error = accounts?.error ?? linked?.error ?? timeline?.error ?? detail?.error;
  const evidence = detail?.data;
  const events=evidence?.events??[];
  const eventCount=events.length;
  useEffect(()=>{setStep(null);setPlaying(false);setEventFilter("");setEventQuery("");setSelectedRun("");setSnapshotOpen(false);},[target?.snapshot_id,selectedSource,selectedAccountId]);
  useEffect(()=>{
    if(!playing) return;
    if(step==null || step>=eventCount-1){setPlaying(false);return;}
    const timer=setTimeout(()=>setStep(value=>value==null?0:value+1),1800);
    return ()=>clearTimeout(timer);
  },[playing,step,eventCount]);
  const currentStep=step==null?null:Math.min(step,Math.max(0,eventCount-1));
  const cutoff=currentStep==null?Infinity:Math.floor(eventTimeEpoch(events[currentStep]?.timestamp));
  const visible=currentStep==null?events:events.slice(0,currentStep+1);
  const eventTypes=Array.from(new Set(events.map(event=>event.type)));
  const filtered=visible.filter(event=>(!eventFilter||event.type===eventFilter)&&(!eventQuery||[event.type,event.run_id,JSON.stringify(event.result??{})].join(" ").toLowerCase().includes(eventQuery.toLowerCase())));
  function eventTimeEpoch(value?:string){
    return value?Date.parse(/Z$|[+-]\d\d:\d\d$/.test(value)?value:value+"Z")/1000:-Infinity;
  }

  return <div className="space-y-3 text-sm">
    <div className="flex flex-wrap items-end gap-2">
      {fixedAccount == null && <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("quant.account")}
        <select className={CONTROL} disabled={!account} value={account?.id ?? ""}
          onChange={(event) => { setAccountId(event.target.value); setSnapshotId(""); }}>
          {!account && <option value="">—</option>}
          {accounts?.data?.accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>}
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("collection.timelineSnapshot")}
        <select className={CONTROL + " max-w-full"} value={target?.snapshot_id ?? snapshotId} disabled={!timeline?.data?.items.length && !target}
          onChange={(event) => setSnapshotId(event.target.value)}>
          {snapshotId&&<option value="">{t("collection.replayLatest")}</option>}
          {!target&&<option value={snapshotId}>—</option>}
          {target&&!snapshot&&<option value={target.snapshot_id}>{target.symbol} · {target.snapshot_id}</option>}
          {timeline?.data?.items.map((item) => <option key={item.snapshot_id} value={item.snapshot_id}>
            {item.symbol} · {time(item.observed_at)}
          </option>)}
        </select>
      </label>
      {snapshotQuery && <a href={quantHref("collection") + "?" + snapshotQuery} className={CONTROL + " inline-flex items-center hover:bg-raised"}>
        {t("collection.timelineReplay")}
      </a>}
    </div>
    {error && <p role="alert" className="text-danger">{error}</p>}
    {!error && ((fixedAccount == null && !accounts) || (scope && !timeline) || (target && !detail)) &&
      <p role="status" className="text-ink-secondary">{t("factor.loading")}</p>}
    {!error && ((fixedAccount == null && accounts?.data && !account) || (timeline?.data && !target&&!snapshotId)) &&
      <p className="text-ink-secondary">{t("collection.timelineEmpty")}</p>}
    {snapshot?.cycle_status && <p className="text-ink-secondary">{t("collection.timelineCycle", { status: snapshot.cycle_status })}</p>}
    {evidence && <>
      {step==null&&snapshotQuery&&<details className="rounded-lg border border-hairline p-3" onToggle={e=>setSnapshotOpen(e.currentTarget.open)}>
        <summary className="cursor-pointer">{t("collection.savedSnapshot")}</summary>
        {savedSnapshot?.error&&<p className="text-danger">{savedSnapshot.error}</p>}
        {savedSnapshot?.data&&<pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(savedSnapshot.data,null,2)}</pre>}
      </details>}
      {eventCount>0 && <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={CONTROL} onClick={()=>{setStep(null);setPlaying(false);}}>{t("collection.replayLatest")}</button>
        <button type="button" className={CONTROL} disabled={step===0} onClick={()=>{setPlaying(false);setStep(value=>value==null?eventCount-1:Math.max(0,value-1));}}>{t("strategy.previous")}</button>
        <button type="button" className={CONTROL} onClick={()=>{if(playing){setPlaying(false);return;}if(step==null||step>=eventCount-1)setStep(0);setPlaying(true);}}>{t(playing?"collection.replayPause":"collection.replayPlay")}</button>
        <button type="button" className={CONTROL} disabled={step==null||step>=eventCount-1} onClick={()=>{setPlaying(false);setStep(value=>(value??-1)+1);}}>{t("strategy.next")}</button>
        <span className="tabular-nums">{step==null?eventCount:step+1} / {eventCount}</span>
      </div>}
      <dl className="grid gap-2 rounded-lg border border-hairline p-3 sm:grid-cols-3">
        {(["analysis", "decision", "reflection"] as const).map((stage) => {
          const candidate=evidence[stage];
          const record=candidate && candidate.observed_at<=cutoff && (step==null||evidence.basis!=="native_receipt"||visible.some(event=>event.run_id===candidate.run_id&&event.type===stage.toUpperCase()+"_COMPLETED"))?candidate:null;
          return <div className="min-w-0" key={stage}>
            <dt className="text-xs text-ink-secondary">{t(STAGES[stage])}</dt>
            <dd>{time(record?.observed_at ?? null)}</dd>
            {record && <dd className="break-all text-xs text-ink-secondary" translate="no">{record.run_id}</dd>}
          </div>;
        })}
      </dl>
      {evidence.analysis?.summary && evidence.analysis.observed_at<=cutoff && (step==null||evidence.basis!=="native_receipt"||visible.some(event=>event.run_id===evidence.analysis?.run_id&&event.type==="ANALYSIS_COMPLETED")) && <p className="break-words">{evidence.analysis.summary}</p>}
      {evidence.runs === null ? <p className="text-ink-secondary">{t("collection.timelineRunsUnavailable")}</p> :
        evidence.runs.length > 0 && <ol className="divide-y divide-hairline">
          {evidence.runs.filter(run=>run.started_at!=null && run.started_at<=cutoff).map((run) => <li className="flex flex-wrap gap-x-3 gap-y-1 py-2" key={run.run_id}>
            <span className="tabular-nums">{time(run.started_at)}</span>
            <span translate="no">{run.agent_key} · {run.finished_at!=null&&run.finished_at<=cutoff?run.status:"running"}</span>
            {run.finished_at!=null&&run.finished_at<=cutoff&&<span className="text-xs text-ink-secondary">{[run.actual_model,run.latency_ms==null?null:run.latency_ms+" ms",run.input_tokens==null?null:"IN "+run.input_tokens,run.output_tokens==null?null:"OUT "+run.output_tokens].filter(Boolean).join(" · ")}</span>}
            {step==null&&<button type="button" className={CONTROL} onClick={()=>setSelectedRun(selectedRun===run.run_id?"":run.run_id)}>{t("collection.savedRun")}</button>}
            {run.error_code && run.finished_at!=null && run.finished_at<=cutoff && <span className="break-all text-danger" translate="no">{run.error_code}</span>}
          </li>)}
        </ol>}
      {step==null&&selectedRun&&selectedAccountId!=null&&<RunEvidencePanel account={selectedAccountId} runId={selectedRun} revision={revision}/>}
      {evidence.events.length > 0 && <details open={step!=null||undefined} className="rounded-lg border border-hairline p-3">
        <summary className="cursor-pointer font-medium">{t("collection.timelineEvents")}</summary>
        <div className="mt-2 flex flex-wrap gap-2">
          <select className={CONTROL} aria-label={t("collection.timelineEventFilter")} value={eventFilter} onChange={e=>setEventFilter(e.target.value)}>
            <option value="">{t("quant.diagnosticsAll")}</option>{eventTypes.map(kind=><option key={kind}>{kind}</option>)}
          </select>
          <input className={CONTROL} aria-label={t("quant.diagnosticsKeyword")} placeholder={t("quant.diagnosticsKeyword")} value={eventQuery} onChange={e=>setEventQuery(e.target.value)}/>
          <span className="self-center text-xs text-ink-secondary">{filtered.length} / {visible.length}</span>
        </div>
        <ol className="mt-2 max-h-72 divide-y divide-hairline overflow-y-auto">
          {filtered.map((event, index) => <li className="flex flex-wrap gap-x-3 gap-y-1 py-2" key={event.run_id + ":" + index}>
            <span className="tabular-nums">{eventTime(event.timestamp)}</span>
            <span className="break-all" translate="no">{event.type}</span>
            {event.approved !== null && <span>{t(event.approved ? "collection.timelineRiskApproved" : "collection.timelineRiskRejected")}</span>}
            {event.result!=null && <details className="w-full"><summary className="cursor-pointer">{t("strategy.evidence")}</summary><pre className="whitespace-pre-wrap break-words text-xs">{JSON.stringify(event.result,null,2)}</pre></details>}
          </li>)}
        </ol>
      </details>}
    </>}
  </div>;
}

export function RunEvidencePanel({account,runId,revision=0}:{account:number;runId:string;revision?:number}){
  const evidence=useQuantQuery<Record<string,unknown>>("/api/quant/collection/run-evidence?"+new URLSearchParams({account_id:String(account),run_id:runId}),revision,NO_LISTS);
  return <section className="min-w-0 space-y-2 rounded-lg border border-hairline p-3">
    <h3 className="font-medium">{t("collection.savedRun")}</h3>
    {evidence?.error&&<p className="text-danger">{evidence.error}</p>}
    {!evidence&&<p className="text-xs text-ink-secondary">{t("factor.loading")}</p>}
    {evidence?.data&&<pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(evidence.data,null,2)}</pre>}
  </section>;
}
