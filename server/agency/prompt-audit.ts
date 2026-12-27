import type { NativeJob, Observation, Receipt } from "../../shared/agency.ts";
import type { AuditSource } from "./audit-source.ts";
import { verifiedDecision } from "./cost-proof.ts";
import { indexUsage, joinedRequests } from "./request-accounting.ts";
import { lightTools } from "./efficiency.ts";
import { digest } from "./mandate-db.ts";
import { discoveryContent, packetSnapshot } from "./packet.ts";

type Request={messages:Parameters<typeof packetSnapshot>[0];tools:{name:string}[]};
const bytes=(x:unknown)=>Buffer.byteLength(JSON.stringify(x??null));

export function promptAudit(source:AuditSource,from:number,until:number){
  const {mandate:m,original}=source;
  const usage=source.usageWindow(from,until);
  const index=indexUsage([...usage.rows,...usage.boundary]);
  const {rows}=joinedRequests(m,from,until,index);
  const work=new Map(m.work.map(w=>[w.id,w]));
  const previous=new Map<string,{row:Receipt;hash:string;input:Request;light:boolean}>();
  const calls=[];
  for(const {w,r:row,main,ok,sample:u,cached} of rows){
    if(!main || !ok || !row.input || row.status!=="received")continue;
    const input=original<Request>(row.input);
    if(!input.tools?.length || !input.messages?.length)continue;
    const prior=previous.get(w.id);
    const hash=digest(JSON.stringify(input.tools));
    const light=input.tools.every(fn=>lightTools.has(fn.name));
    const phase=!prior?"first":light!==prior.light?"tier":prior.row.promptBoundary!==row.promptBoundary?"boundary":"same";
    const prefix=prior?prior.input.messages.length<=input.messages.length &&
      JSON.stringify(prior.input.messages)===JSON.stringify(input.messages.slice(0,prior.input.messages.length)):null;
    const packet=packetSnapshot(input.messages);
    const evidence=(packet.access?.sources??[]).some(ref=>work.get(ref)?.stage==="evidence" && work.get(ref)?.parent===w.id);
    const shown=packet.shown.discovery as {headlines?:unknown[];read?:string}|undefined;
    let discovery;
    if(!light && (!prior || prior.light)){
      const obs=w.snapshot?original<Observation>(w.snapshot):undefined;
      const full=obs && discoveryContent(m,w,obs)?.fullDiscovery;
      if(full && shown){
        const expected=full.events.map(({id,kind,title,at,available_at,products,source,severity})=>
          ({id,kind,title,at,available_at,products,source,severity}));
        discovery={full:bytes(full),sent:bytes(shown),readable:shown.read==="discovery" && packet.available.includes("discovery"),
          headlines:JSON.stringify(shown.headlines)===JSON.stringify(expected)};
      }
    }
    const toolBytes=bytes(input.tools);
    const profile=m.revisions.find(p=>p.version===w.revision)?.profile;
    const capabilities=packet.capabilities as {collaborators?:{id:string}[]}|undefined;
    const leads=packet.domain==="investment" && profile?.agent.startsWith("4cdd601e-") &&
      packet.identity?.botId===profile.agent ? capabilities?.collaborators?.filter(c=>leadId.test(c.id))??[] : [];
    calls.push({at:row.at,light,phase,toolBytes,hash,stable:prior?prior.hash===hash:null,prefix,evidence,
      lead:leads.length===1?leads[0].id:undefined,topics:packet.topics?.length??0,
      bytesMatch:row.sections?.tools===toolBytes && u?.promptBytes?.sections?.tools===toolBytes,
      input:u?.input??null,cachedInput:cached,discovery});
    previous.set(w.id,{row,hash,input,light});
  }
  return calls;
}

const leadId=/^5b86b511-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function delegationLead(calls:ReturnType<typeof promptAudit>,confirmed?:string){
  if(confirmed && !leadId.test(confirmed))return;
  const ids=new Set(calls.map(c=>c.lead).filter(id=>!!id));
  if(confirmed)ids.add(confirmed);
  if(ids.size===1)return ids.values().next().value;
}

export function delegateAudit(source:AuditSource,from:number,until:number,chief:string){
  const {mandate:m}=source;
  function original<T>(hash:string){
    try{return source.original<T>(hash);}catch{return;}
  }
  return m.work.filter(w=>w.stage==="delegate" && w.at>=from && w.at<until &&
    (w.native?.botId===chief || w.inputs?.agent===chief)).map(w=>{
    const parent=m.work.find(p=>p.id===w.parent && p.revision===w.revision && !p.stage && p.at<=w.at &&
      !p.once && !p.revisit && !p.scenario && !p.manualRetry);
    const rows=m.receipts.filter(x=>(x.work===w.id || x.work===w.parent) &&
      x.at>=w.at && x.at<until && x.at+(x.elapsedMs??0)<until);
    const calls=rows.filter(x=>x.work===w.id && x.kind==="model" && x.trigger==="delegate");
    const r=calls.length===1?calls[0]:undefined;
    const input=r?.input?original<{kind?:string;agent?:string}>(r.input):undefined;
    const result=r?.result?original<{job?:NativeJob;error?:string}>(r.result):undefined;
    const job=result?.job;
    const matched=!!parent && !!job && input?.kind==="delegate" && input.agent===chief &&
      w.inputs?.agent===chief && job.botId===chief && job.botId===w.native?.botId &&
      job.taskId==="investment:"+w.id && job.taskId===w.native.taskId && job.threadId===w.native.threadId &&
      job.status===w.native.status && r?.result===w.artifact && r?.request===(job.runId??job.taskId) &&
      job.startedAt>=w.at && job.startedAt<until;
    const handoffs=rows.filter(x=>x.work===w.parent && x.kind==="event" && x.ref===w.id &&
      x.result===w.artifact && x.status==="received" && !!r && x.at>=r.at+(r.elapsedMs??0) &&
      !!w.finished && x.at>=w.finished);
    const handoff=handoffs.length===1?handoffs[0]:undefined;
    const viewed=!!parent && !!handoff && m.views.some(v=>{
      if(v.work!==parent.id || v.at<handoff.at || v.at>=until || !v.uses.some(u=>u.ref===w.id && u.reason.trim()))return false;
      try{return !!verifiedDecision(source,parent,v,rows,until);}catch{return false;}
    });
    const stopped=!!handoff && parent?.state==="blocked" && rows.some(x=>{
      if(x.work!==w.parent || x.kind!=="event" || x.status!=="blocked" || x.at<handoff.at || !x.result || !x.ref)return false;
      const cause=rows.find(c=>c.id===x.ref && c.work===w.parent && c.at>=handoff.at && c.at<=x.at);
      return !!cause?.result && cause.result===x.input && !!original(cause.result) &&
        original<{original?:string}>(x.result)?.original===x.ref;
    });
    const rejected=/native tool selection is not supported by this engine|native_scope_unsupported/i.test(result?.error??"");
    const failed=rejected || r?.status==="failed" || r?.status==="unavailable" || job?.status==="failed";
    return {at:w.at,matched,status:job?.status??"unconfirmed",receipt:r?.status??"missing",rejected,failed,viewed,stopped,
      verified:matched && !!parent && parent.at>=from && !failed && !result?.error && w.state==="done" &&
        job?.status==="done" && r?.status==="received" && (viewed || stopped)};
  });
}
