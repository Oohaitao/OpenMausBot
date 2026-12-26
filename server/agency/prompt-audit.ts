import type { NativeJob, Observation, Receipt } from "../../shared/agency.ts";
import type { AuditSource } from "./audit-source.ts";
import { requestKey } from "./accounting.ts";
import { lightTools } from "./efficiency.ts";
import { digest } from "./mandate-db.ts";
import { discoveryContent, packetSnapshot } from "./packet.ts";

type Request={messages:Parameters<typeof packetSnapshot>[0];tools:{name:string}[]};
const bytes=(x:unknown)=>Buffer.byteLength(JSON.stringify(x??null));

export function promptAudit(source:AuditSource,from:number,until:number){
  const {mandate:m,original}=source;
  const usage=new Map(source.usage(from,until).map(u=>[u.investment?.receipt,u]));
  const seen=new Set<string>();
  const work=new Map(m.work.map(w=>[w.id,w]));
  const previous=new Map<string,{row:Receipt;hash:string;input:Request;light:boolean}>();
  const calls=[];
  for(const row of m.receipts){
    const w=work.get(row.work);
    if(!w || w.stage || row.kind!=="model" || row.trigger==="intake" || !row.input || row.status!=="received")continue;
    const u=usage.get(row.id);
    if(u?.investment?.work && u.investment.work!==row.work)throw new Error("Prompt receipt and work do not match");
    if(!u && (row.at+(row.elapsedMs??0)<from || row.at+(row.elapsedMs??0)>=until))continue;
    const key=requestKey(m,row);
    if(seen.has(key))continue;
    seen.add(key);
    const input=original<Request>(row.input);
    if(!input.tools || !input.messages)continue;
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
    calls.push({at:row.at,light,phase,toolBytes,hash,stable:prior?prior.hash===hash:null,prefix,evidence,
      bytesMatch:row.sections?.tools===toolBytes && u?.promptBytes?.sections?.tools===toolBytes,
      input:u?.input??null,cachedInput:u?.cachedInput??null,discovery});
    previous.set(w.id,{row,hash,input,light});
  }
  return calls;
}

export function delegateAudit(source:AuditSource,from:number,until:number,chief:string){
  const {mandate:m,original}=source;
  return m.work.filter(w=>w.stage==="delegate" && w.at>=from && w.at<until &&
    (w.native?.botId===chief || w.inputs?.agent===chief)).map(w=>{
    const parent=m.work.find(p=>p.id===w.parent && p.revision===w.revision && !p.stage);
    const r=m.receipts.find(x=>x.work===w.id && x.kind==="model" && x.trigger==="delegate");
    const result=r?.result?original<{job?:NativeJob;error?:string}>(r.result):undefined;
    const job=result?.job;
    const matched=!!parent && !!job && job.botId===chief && job.botId===w.native?.botId &&
      job.taskId==="investment:"+w.id && job.taskId===w.native.taskId && job.threadId===w.native.threadId &&
      job.status===w.native.status && r?.result===w.artifact && r?.request===(job.runId??job.taskId);
    const handoff=m.receipts.find(x=>x.work===w.parent && x.kind==="event" && x.ref===w.id &&
      x.result===w.artifact && x.status==="received" && x.at<until);
    const viewed=!!handoff && m.views.some(v=>v.work===w.parent && v.at>=handoff.at && v.at<until && !v.withdrawn);
    const stopped=!!handoff && m.receipts.some(x=>x.work===w.parent && x.status==="blocked" &&
      x.at>=handoff.at && x.at<until && !!x.result && !!x.ref);
    const rejected=/native tool selection is not supported by this engine|native_scope_unsupported/i.test(result?.error??w.problem??"");
    return {at:w.at,matched,status:job?.status??"unconfirmed",receipt:r?.status??"missing",rejected,viewed,stopped,
      verified:matched && !rejected && w.state==="done" && job?.status==="done" && r?.status==="received" && (viewed || stopped)};
  });
}
