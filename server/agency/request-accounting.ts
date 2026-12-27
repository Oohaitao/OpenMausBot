import type {Mandate,Receipt,Work} from "../../shared/agency.ts";

export type UsageSample={
  drill?:import("../../shared/agency.ts").DrillAttribution;
  promptBytes?:{sections?:Record<string,number>};
  at:number|string; startedAt?:string; endedAt?:string; turnId?:string; instanceId?:string; outcome?:{status?:string};
  actualModel?:string; model?:string; investment?:{receipt:string;work?:string;mandate?:string;trigger?:string;source?:string};
  input:number;output:number;cachedInput?:number|null;usageStatus?:string;costUsd?:number|null;costSource?:"estimated"|"reported";
};

export function requestKey(m:Mandate,row:Receipt){
  return JSON.stringify(row.request?[row.source,row.model?.instanceId,row.request]:[m.id,row.id]);
}

export function lineage(m:Mandate){
  const work=new Map(m.work.map(w=>[w.id,w]));
  const rows=new Map(m.receipts.map(r=>[r.id,r]));
  const links=new Map<string,string>();
  for(const r of m.receipts){
    if(r.kind!=="event" || r.status!=="attention" || !r.ref)continue;
    const parent=rows.get(r.ref);
    if(parent?.kind==="event" && parent.status==="blocked" && parent.at<=r.at && work.get(parent.work)?.revision===work.get(r.work)?.revision)
      links.set(r.work,parent.work);
  }
  function root(w:Work,investigations:boolean){
    const seen=new Set<string>();
    while(!seen.has(w.id)){
      seen.add(w.id);
      const key=w.parent??(investigations?links.get(w.id):undefined);
      const source=key && work.get(key);
      if(!source || source.revision!==w.revision)break;
      w=source;
    }
    return w;
  }
  const issue=(w:Work)=>{
    const origin=root(w,true);
    return JSON.stringify([m.id,origin.revision,origin.question??origin.id]);
  };
  return {work,root,issue};
}

export const atMs=(time:string|number)=>typeof time==="number"?time:Date.parse(time);
const tokens=(n:unknown):n is number=>typeof n==="number" && Number.isSafeInteger(n) && n>=0;
const money=(n:unknown):n is number=>typeof n==="number" && Number.isFinite(n) && n>=0;

export function indexUsage(usage?:Iterable<UsageSample>){
  const linked=new Map<string,UsageSample[]>();
  let duplicates=0,conflicts=0;
  const keys=new Map<string,UsageSample>();
  for(const sample of usage??[]){
    const receipt=sample.investment?.receipt;
    if(!receipt){if(sample.investment)conflicts++;continue;}
    const key=JSON.stringify(sample.turnId?[sample.instanceId,sample.turnId]:[receipt,sample.startedAt,sample.endedAt??sample.at]);
    const old=keys.get(key);
    if(old){
      duplicates++;
      if(old.investment?.receipt!==receipt || old.input!==sample.input || old.output!==sample.output ||
        old.cachedInput!==sample.cachedInput || old.costUsd!==sample.costUsd || old.costSource!==sample.costSource || old.usageStatus!==sample.usageStatus ||
        old.investment?.work!==sample.investment?.work || old.investment?.mandate!==sample.investment?.mandate ||
        old.outcome?.status!==sample.outcome?.status || old.actualModel!==sample.actualModel ||
        atMs(old.endedAt??old.at)!==atMs(sample.endedAt??sample.at))conflicts++;
      continue;
    }
    keys.set(key,sample);
    const list=linked.get(receipt)??[];
    list.push(sample);
    linked.set(receipt,list);
  }
  for(const calls of linked.values())if(calls.length>1)calls.sort((a,b)=>atMs(a.endedAt??a.at)-atMs(b.endedAt??b.at));
  return {linked,duplicates,conflicts,provided:usage!=null};
}

type Indexed=ReturnType<typeof indexUsage>;
export function joinedRequests(m:Mandate,from:number,until:number,index:Indexed,seen=new Set<string>()){
  const {work,root,issue}=lineage(m);
  const rows=[];
  const successful=new Set<string>(),failed=new Set<string>();
  const matched=new Set<string>();
  let duplicates=0,unmatched=0,invalid=0,incomplete=0,ambiguous=0;
  for(const r of m.receipts){
    const scout=r.kind==="event" && r.trigger==="scout";
    if(r.kind!=="model" && !scout)continue;
    const w=work.get(r.work);
    if(!w){
      if(r.at>=from && r.at<until)invalid++;
      continue;
    }
    const owner=root(w,false),origin=root(owner,true);
    const main=!scout && !w.stage && r.trigger!=="intake" && r.source!=="cli";
    const samples=index.linked.get(r.id);
    const attached=samples?.filter(s=>(!s.investment?.work || s.investment.work===r.work) &&
      (!s.investment?.mandate || s.investment.mandate===m.id));
    const key=requestKey(m,r);
    if(attached?.length)matched.add(r.id);
    if(samples?.length!==attached?.length)invalid++;
    if(r.status==="requested"){
      if(r.at>=from && r.at<until)incomplete++;
      if(!attached?.length)continue;
    }
    if(seen.has(key)){
      if(r.at>=from && r.at<until)duplicates++;
      if(attached?.length)ambiguous++;
      continue;
    }
    seen.add(key);
    const calls=attached?.length?attached:[undefined];
    for(const [i,sample] of calls.entries()){
      const end=sample?atMs(sample.endedAt??sample.at):r.at+(r.elapsedMs??0);
      const start=sample?.startedAt?atMs(sample.startedAt):r.at;
      const stream=JSON.stringify([w.id,scout?"scout":main?"main":r.trigger??r.source]);
      const previous=successful.has(stream);
      const retry=failed.has(stream) || !!w.manualRetry && !previous;
      const unknown=r.status==="requested" || r.status==="unknown";
      const ok=!unknown && (sample?.outcome?.status && calls.length>1?sample.outcome.status==="ok":
        (r.status==="received" || r.status==="done") && (!sample?.outcome?.status || sample.outcome.status==="ok"));
      if(ok || unknown)failed.delete(stream);
      else failed.add(stream);
      if(!Number.isFinite(end) || !Number.isFinite(start)){invalid++;continue;}
      if(start>end)invalid++;
      if(ok && start<=end && end<until)successful.add(stream);
      if(end<from || end>=until)continue;
      if(!sample && index.provided)unmatched++;
      const data=index.provided?sample:r.usage;
      const status=index.provided?sample?.usageStatus:r.usageStatus;
      const known=!!data && status!=="unavailable" && status!=="partial" && tokens(data.input) && tokens(data.output);
      const input=known?data.input:null,output=known?data.output:null;
      if(calls.length>1 && (!sample?.turnId || !sample.outcome?.status))ambiguous++;
      if(sample?.actualModel && r.actualModel && r.actualModel!==sample.actualModel ||
        r.model?.instanceId && sample?.instanceId && r.model.instanceId!==sample.instanceId)invalid++;
      const cached=known && tokens(data.cachedInput) && data.cachedInput<=data.input?data.cachedInput:null;
      const elapsed=sample?.startedAt?end-start:calls.length===1?r.elapsedMs:undefined;
      rows.push({r,w,owner,origin,scout,main,ok,unknown,previous,retry,start,end,sample,input,output,cached,
        key:calls.length>1?JSON.stringify([key,sample?.turnId??i]):key,
        elapsed:tokens(elapsed)?elapsed:null,
        costUsd:sample?.costSource==="reported" && money(sample.costUsd)?sample.costUsd:null,
        estimate:sample?.costSource==="estimated" && money(sample.costUsd)?sample.costUsd:null,
        correction:main && (r.action?.startsWith("负责人自纠")===true || !!r.ref && r.action!=="负责人判断"),
        attention:owner.trigger==="attention" || owner.event?.startsWith("attention:")===true,
        issue:issue(origin)});
    }
  }
  const orphans=[...index.linked].filter(([id,samples])=>!matched.has(id) && samples.some(s=>s.investment?.mandate===m.id &&
    atMs(s.endedAt??s.at)>=from && atMs(s.endedAt??s.at)<until)).length;
  return {rows,duplicates,unmatched,invalid,incomplete,ambiguous,orphans};
}

export type RequestRow=ReturnType<typeof joinedRequests>["rows"][number];

export function requestSpend(rows:RequestRow[]){
  const known=rows.filter(r=>r.input!=null && r.output!=null);
  const input=known.reduce((n,r)=>n+r.input!,0),output=known.reduce((n,r)=>n+r.output!,0);
  const unknownCost=rows.filter(r=>r.costUsd==null).length;
  const unknownTime=rows.filter(r=>r.elapsed==null).length;
  const estimates=rows.filter(r=>r.estimate!=null);
  const estimatedUsd=estimates.length?estimates.reduce((n,r)=>n+r.estimate!,0):null;
  const reportedUsd=rows.reduce((n,r)=>n+(r.costUsd??0),0);
  const measuredMs=rows.reduce((n,r)=>n+(r.elapsed??0),0);
  return {requests:rows.length,input,output,tokens:input+output,unknownUsage:rows.length-known.length,
    unknownTime,measuredMs,unknownCost,estimatedUsd,estimatedRequests:estimates.length,reportedUsd:unknownCost===rows.length?null:reportedUsd,costUsd:unknownCost || !rows.length?null:reportedUsd};
}

export function chainSpend(rows:RequestRow[]){
  const spend=(filter:(r:RequestRow)=>boolean)=>requestSpend(rows.filter(filter));
  const subsequent=rows.filter(r=>r.main && r.previous && r.ok);
  const reported=subsequent.filter(r=>r.cached!=null);
  const cachedInput=reported.reduce((n,r)=>n+r.cached!,0),denominator=reported.reduce((n,r)=>n+r.input!,0);
  return {all:requestSpend(rows),main:spend(r=>r.main && r.ok),correction:spend(r=>r.correction),
    attention:spend(r=>r.attention),intersection:spend(r=>r.attention && r.correction),
    union:spend(r=>r.attention || r.correction),failed:spend(r=>!r.ok && !r.unknown),
    unconfirmed:spend(r=>r.unknown),retry:spend(r=>r.retry),
    scout:spend(r=>r.scout),auxiliary:spend(r=>!r.scout && !r.main),cache:{subsequent:subsequent.length,
      reported:reported.length,hits:reported.filter(r=>r.cached!>0).length,cachedInput,denominator,
      unreported:subsequent.length-reported.length,zeroHits:reported.filter(r=>r.cached===0).length,
      ratio:denominator?cachedInput/denominator:null}};
}
