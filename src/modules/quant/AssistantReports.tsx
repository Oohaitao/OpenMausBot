import { useState,type FormEvent } from "react";
import { t } from "@/lib/i18n";
import { api,ApiError } from "@/state/api";
import type { QuantAccount,QuantSource } from "../../../shared/quant-market";
import { useQuantQuery } from "./query";

const CONTROL="min-h-11 rounded-lg border border-hairline bg-card px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus";
const SECTION="min-w-0 space-y-3 rounded-xl border border-hairline bg-card p-4";
const ITEMS=["items"] as const;
const ACCOUNTS=["accounts"] as const;
type Kind="signal"|"attribution";
type Draft={name:string;description:string;logic:string;signals:Array<{name:string;description:string;trigger_condition:Record<string,unknown>}>};
type Report={summary:string;drafts?:Draft[];diagnoses?:Array<{title:string;severity:string;description:string;evidence_ids:number[]}>;prompt_suggestions?:Array<{title:string;current:string;suggested:string;reason:string}>};
type Job={id:string;state:string;payload:{question:string;source:QuantSource;previous_id?:string;symbol:string};result:{report?:Report;dynamic_evidence?:{rounds:Array<{receipt:{actual_model?:string;task_id:string}}> ;results:Array<{tool:string;request:unknown;result:unknown}>};professional_receipt?:{thread:string;actual_model?:string;task_id:string}};error_code?:string;created_at:string};
type Legacy={id:number;title?:string;role?:string;content?:string;structured_result?:string;is_complete?:boolean};
type Preview={state:string;total:number;samples:number;items:Array<{time:number;matches:unknown[]}>};

export function AssistantReports({kind,accountId,source:initialSource="hyperliquid",symbol="BTC",onSaved}:{
  kind:Kind;accountId?:number;source?:QuantSource;symbol?:string;onSaved?:()=>void;
}){
  const accounts=useQuantQuery<{accounts:QuantAccount[]}>(accountId===undefined?"/api/quant/accounts":null,0,ACCOUNTS);
  const [selection,setSelection]=useState("");
  const account=accountId??accounts?.data?.accounts.find(item=>String(item.id)===selection)?.id??accounts?.data?.accounts[0]?.id;
  return <section className={SECTION}>
    <h3 className="font-semibold">{t(kind==="signal"?"quant.signalAssistant":"quant.attributionAssistant")}</h3>
    {accounts?.error&&<p className="text-sm text-danger">{accounts.error}</p>}
    {accountId===undefined&&<select className={CONTROL} aria-label={t("quant.account")} value={account??""} onChange={event=>setSelection(event.target.value)}>
      <option value="">—</option>{accounts?.data?.accounts.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
    </select>}
    {account!==undefined&&<ReportSession key={account+":"+kind+":"+initialSource+":"+symbol} kind={kind} account={account} initialSource={initialSource} symbol={symbol} onSaved={onSaved}/>}
    <LegacyReports kind={kind}/>
  </section>;
}

function ReportSession({kind,account,initialSource,symbol,onSaved}:{kind:Kind;account:number;initialSource:QuantSource;symbol:string;onSaved?:()=>void}){
  const [source,setSource]=useState(initialSource);
  const [period,setPeriod]=useState("15m");
  const [days,setDays]=useState(7);
  const [metrics,setMetrics]=useState("cvd,price_change,oi_delta,volatility");
  const [question,setQuestion]=useState("");
  const [previous,setPrevious]=useState("");
  const [revision,refresh]=useState(0);
  const [pending,setPending]=useState(false);
  const [error,setError]=useState("");
  const [requestKey,setRequestKey]=useState<string|null>(null);
  const history=useQuantQuery<{items:Job[]}>("/api/quant/assistant/reports?"+new URLSearchParams({account_id:String(account),kind}),revision,ITEMS,5000);
  const jobs=history?.data?.items??[];
  function change(){setRequestKey(null);setError("");}
  async function submit(event:FormEvent){
    event.preventDefault();
    const request_id=requestKey??crypto.randomUUID();
    setRequestKey(request_id);setPending(true);setError("");
    try{
      await api("/api/quant/assistant/report",{method:"POST",body:JSON.stringify({kind,account_id:account,
        source,symbol,period,days,metrics:metrics.split(",").map(s=>s.trim()).filter(Boolean).slice(0,6),
        question:question.trim(),request_id,...(previous?{previous_id:previous}:{})})});
      setRequestKey(null);setQuestion("");setPrevious("");refresh(n=>n+1);
    }catch(e){setError(e instanceof ApiError?e.message:t("quant.unavailable"));}
    finally{setPending(false);}
  }
  return <>
    <form onSubmit={event=>void submit(event)} className="space-y-2">
      <fieldset disabled={pending} className="space-y-2">
        <div className="flex flex-wrap gap-2">
          <select className={CONTROL} aria-label={t("trading.source")} value={source} onChange={event=>{setSource(event.target.value as QuantSource);setPrevious("");change();}}><option value="hyperliquid">Hyperliquid</option><option value="binance">Binance</option></select>
          <select className={CONTROL} aria-label={t("trading.attributionDays")} value={days} onChange={event=>{setDays(Number(event.target.value));change();}}>{[1,3,7,14,30].map(n=><option key={n} value={n}>{n} d</option>)}</select>
          {kind==="signal"&&<select className={CONTROL} aria-label={t("quant.period")} value={period} onChange={event=>{setPeriod(event.target.value);change();}}>{["3m","5m","15m","1h","4h","1d"].map(p=><option key={p}>{p}</option>)}</select>}
          {kind==="signal"&&<span className="self-center text-sm">{symbol}</span>}
        </div>
        {kind==="signal"&&<label className="grid gap-1 text-xs text-ink-secondary">{t("quant.reportMetrics")}<input className={CONTROL} value={metrics} maxLength={600} onChange={event=>{setMetrics(event.target.value);change();}}/></label>}
        <label className="grid gap-1 text-xs text-ink-secondary">{t("quant.previousReport")}
          <select className={CONTROL} value={previous} onChange={event=>{setPrevious(event.target.value);change();}}>
            <option value="">—</option>{jobs.filter(j=>j.state==="COMPLETED"&&j.payload.source===source).map(j=><option key={j.id} value={j.id}>{j.payload.question.slice(0,100)}</option>)}
          </select>
        </label>
        <textarea className={CONTROL+" w-full py-2"} rows={3} required maxLength={2000} placeholder={t("quant.reportQuestion")} value={question} onChange={event=>{setQuestion(event.target.value);change();}}/>
        <button type="submit" className={CONTROL} disabled={!question.trim()}>{t("quant.requestReport")}</button>
      </fieldset>
    </form>
    <p className="text-xs text-ink-secondary">{t("quant.reportResearchOnly")}</p>
    {(error||history?.error)&&<p className="text-sm text-danger" role="alert">{error||history?.error}</p>}
    <div className="divide-y divide-hairline">{jobs.map(job=><details key={job.id} className="py-2 text-sm">
      <summary className="cursor-pointer break-words">{job.state} · {job.payload.question}</summary>
      <p className="text-xs text-ink-secondary break-words">{job.created_at} · {job.result.professional_receipt?.actual_model??"—"} · {job.id}</p>
      {job.error_code&&<p className="text-danger">{job.error_code}</p>}
      {job.result.dynamic_evidence&&<details className="py-2"><summary>{t("quant.reportToolEvidence")} · {job.result.dynamic_evidence.results.length}</summary>
        {job.result.dynamic_evidence.results.map((entry,index)=><details key={index}><summary>{entry.tool}</summary>
          <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify({request:entry.request,result:entry.result},null,2)}</pre>
        </details>)}
      </details>}
      {job.result.report&&<div className="space-y-2 pt-2">
        <p className="whitespace-pre-wrap">{job.result.report.summary}</p>
        {job.result.report.drafts?.map((draft,index)=><DraftCard key={index} draft={draft} account={account} job={job.id} index={index} onSaved={onSaved}/>)}
        {job.result.report.diagnoses?.map((card,index)=><article key={index} className="rounded-lg border border-hairline p-3"><strong>{card.title}</strong><p className="text-xs text-ink-secondary">{card.severity} · {card.evidence_ids.join(", ")||"—"}</p><p>{card.description}</p></article>)}
        {job.result.report.prompt_suggestions?.map((card,index)=><article key={index} className="rounded-lg border border-hairline p-3"><strong>{card.title}</strong><p className="text-ink-secondary">{card.current}</p><p>{card.suggested}</p><p className="text-xs">{card.reason}</p></article>)}
      </div>}
    </details>)}</div>
  </>;
}

function DraftCard({draft,account,job,index,onSaved}:{draft:Draft;account:number;job:string;index:number;onSaved?:()=>void}){
  const [preview,setPreview]=useState<Preview>();
  const [saved,setSaved]=useState<number>();
  const [error,setError]=useState("");
  const [pending,setPending]=useState(false);
  async function act(action:"preview"|"save"){
    setPending(true);setError("");
    try{
      const body=JSON.stringify({account_id:account,job_id:job,index});
      if(action==="preview")setPreview(await api<Preview>("/api/quant/assistant/draft-preview",{method:"POST",body,timeoutMs:40_000}));
      else{const receipt=await api<{state:string;id:number}>("/api/quant/assistant/draft-save",{method:"POST",body});setSaved(receipt.id);onSaved?.();}
    }catch(e){setError(e instanceof ApiError?e.message:t("quant.unavailable"));}
    finally{setPending(false);}
  }
  return <article className="space-y-2 rounded-lg border border-hairline p-3">
    <strong>{draft.name} · {draft.logic}</strong><p>{draft.description}</p>
    {draft.signals.map((signal,i)=><p key={i} className="text-xs break-words">{signal.name} · {JSON.stringify(signal.trigger_condition)}</p>)}
    <div className="flex flex-wrap gap-2">
      <button className={CONTROL} disabled={pending} onClick={()=>void act("preview")}>{t("quant.previewDraft")}</button>
      <button className={CONTROL} disabled={pending||preview?.state!=="AVAILABLE"||saved!==undefined} onClick={()=>void act("save")}>{t("quant.saveDisabledDraft")}</button>
    </div>
    {preview&&<details><summary>{t("quant.previewDraft")} · {preview.state} · {preview.total} / {preview.samples}</summary><pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(preview.items,null,2)}</pre></details>}
    {saved!==undefined&&<p>{t("quant.savedDisabledDraft")} · #{saved}</p>}
    {error&&<p className="text-danger" role="alert">{error}</p>}
  </article>;
}

function LegacyReports({kind}:{kind:Kind}){
  const [open,setOpen]=useState(false);
  const [selected,setSelected]=useState("");
  const list=useQuantQuery<{items:Legacy[]}>(open?"/api/quant/assistant/legacy?kind="+kind:null,0,ITEMS);
  const messages=useQuantQuery<{items:Legacy[]}>(open&&selected?"/api/quant/assistant/legacy?"+new URLSearchParams({kind,conversation:selected}):null,0,ITEMS);
  return <details onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm">{t("quant.legacyReports")}</summary>
    <select className={CONTROL} value={selected} onChange={event=>setSelected(event.target.value)} aria-label={t("quant.legacyReports")}>
      <option value="">—</option>{list?.data?.items.map(item=><option key={item.id} value={item.id}>{item.title}</option>)}
    </select>
    {(list?.error||messages?.error)&&<p className="text-sm text-danger">{list?.error||messages?.error}</p>}
    <div className="max-h-96 overflow-auto divide-y divide-hairline">{messages?.data?.items.map(item=><article key={item.id} className="py-2 text-sm">
      <strong>{item.role}</strong>{item.is_complete===false&&" · "+t("quant.incompleteReport")}<p className="whitespace-pre-wrap break-words">{item.content}</p>
      {item.structured_result&&<pre className="whitespace-pre-wrap break-words text-xs">{item.structured_result}</pre>}
    </article>)}</div>
  </details>;
}
