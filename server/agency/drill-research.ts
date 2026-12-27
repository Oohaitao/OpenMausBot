import type { ManualDrill, Observation } from "../../shared/agency.ts";
import type { Host } from "./host.ts";
import type { Job, Judgment } from "./reasoning.ts";
import { researchTools } from "./reasoning.ts";
import { proofHash } from "./independence.ts";
import { timedBars, visibleBars, volumeEvidence } from "./bar-evidence.ts";

type Fields = Extract<Job,{kind:"fields"}>;
type Effect=ManualDrill["effect"];
const bytesWithinLimit=(value:unknown)=>Buffer.byteLength(JSON.stringify(value))<=14_000;
type Projection = {name:string; version:string; signature:string; rationale:string; boundary:string; invalidIf:string;
  source:string; query:Omit<Fields,"product">};
type Columns={status:string; group?:string; rows?:unknown[]; as_of?:number; available_at?:number; count?:number; reason?:string};
export type DrillExperience = {method:Projection; run:ManualDrill; expiresAt:number};
const frozenTools=researchTools.map(t=>{
  if(t.name==="fields")return {...t,description:t.description+
    " Here omit source. UTC seconds, at most 18 columns and 64 rows. Use offset for older pages."};
  if(t.name==="evidence")return {...t,description:"Up to 24 latest visible bars at this interval. Use exact product IDs. Only include bars."};
  return t;
});
export const drillTools=(effect:Effect)=>frozenTools.filter(t=>
  ["fields","evidence","memory_search","memory_read","skill"].includes(t.name) &&
  !(effect==="hide_fields" && (t.name==="fields" || t.name==="skill")));
export const drillCanRead=(tools:typeof researchTools,name:string)=>tools.some(t=>t.name===name);

export function fieldRestriction(job:Fields,scope:{include:string[];products:string[]},cutoff:number){
  if(job.source || job.sourceMode==="later")return "FROZEN_SOURCE_ONLY";
  if(!scope.products.includes(job.product))return "PRODUCT_UNAVAILABLE";
  if(!scope.include.includes(job.group))return "GROUP_UNAVAILABLE";
  if(job.fields.length>18)return "TOO_MANY_COLUMNS";
  if(job.limit>64)return "LIMIT_EXCEEDS_64";
  if((job.end??0)>cutoff || (job.start??0)>cutoff || (job.availableAfter??0)>cutoff)return "FUTURE_QUERY";
  if(job.start!=null && job.end!=null && job.start>job.end)return "INVALID_RANGE";
}

function signature(obs:Observation,product:string) {
  const instrument=obs.instruments.find(i=>i.product.id===product);
  if(!instrument)return;
  const {market,venue,kind,currency}=instrument.product;
  return proofHash([market,venue,kind,currency,obs.scope.interval,instrument.units]);
}

export function drillProjection(obs:Observation,cutoff:number,effect:Effect) {
  if(cutoff>obs.as_of || !Number.isSafeInteger(cutoff))throw new Error("无效演练时点");
  const include=obs.scope.include.filter(g=>effect!=="hide_one_source" || g==="bars");
  const instruments=obs.instruments.map(({product,units,data})=>{
    const selected:Record<string,unknown[]>={};
    for(const group of include){
      if(group==="bars")selected.bars=visibleBars(data.bars??[],cutoff);
      else selected[group]=(data[group]??[]).filter(row=>{
        const r=row as Record<string,number>,event=r.close_at??r.t??r.timestamp;
        return Number.isSafeInteger(event) && Number.isSafeInteger(r.available_at) &&
          event<=r.available_at && r.available_at<=cutoff;
      });
    }
    const {id,base,market,venue,symbol,kind,currency,multiplier,underlying}=product;
    const labels=Object.fromEntries(Object.entries(units??{}).filter(([k,v])=>
      ["time","price","volume","q","funding_rate","open_interest"].includes(k) && typeof v==="string"));
    return {product:{id,base,market,venue,symbol,kind,currency,multiplier,underlying},units:labels,data:selected};
  });
  const {interval,lookback,products}=obs.scope;
  return {as_of:cutoff,scope:{include,interval,lookback,products},instruments};
}

export function drillResearch(run:ManualDrill,obs:Observation,host:Pick<Host,"tool">,guard:()=>void,
    prior:()=>DrillExperience|undefined){
  const tools=drillTools(run.effect);
  const snapshot=drillProjection(obs,run.cutoff,run.effect);
  const target=run.volumeClose;
  const basis=target===undefined?undefined:volumeEvidence(obs.instruments[0].data.bars??[],
    obs.scope.interval,target,run.cutoff);
  const volumes=new Set<string>();
  if(target!==undefined){
    for(const i of snapshot.instruments)i.data.bars=basis?
      (i.data.bars??[]).filter(b=>(b as {close_at:number}).close_at<=target):[];
  }
  const catalog=snapshot.instruments.map(i=>({product:i.product.id,base:i.product.base,
    groups:Object.keys(i.data).filter(k=>i.data[k].length)}));
  const refs=new Set<string>(),readable=new Set<string>();
  const adopted=new Map<string,{query:Fields;result:string}>();
  const applied=new Map<string,string>();
  function available(){
    const item=prior();
    return item && item.run.state==="completed" && item.run.group===run.group &&
      item.run.runId!==run.runId && item.run.mandate===run.mandate && item.run.revision===run.revision &&
      item.run.operator===run.operator && item.run.agent===run.agent &&
      item.run.identityVersion===run.identityVersion && item.run.selectionHash===run.selectionHash &&
      item.expiresAt>Date.now() && item.run.cutoff<run.cutoff?item.method:undefined;
  }
  async function fields(job:Fields):Promise<Columns> {
    const restriction=fieldRestriction(job,snapshot.scope,run.cutoff);
    if(restriction)return {status:restriction};
    guard();
    const result=await host.tool<Columns>(run.operator,"fields",{...job,snapshot});
    if(result.status==="UNAVAILABLE" && result.reason==="UNKNOWN_DATASET_FIELD")
      return {status:"UNKNOWN_DATASET_FIELD",group:job.group};
    if(result.status==="AVAILABLE" && (result.as_of!==run.cutoff || !result.available_at ||
      result.available_at>run.cutoff))return {status:"INVALID_CUTOFF"};
    if(result.status==="AVAILABLE" && job.group==="bars" && result.rows){
      const bars=result.rows.filter((r):r is {close_at:number}=>Number.isSafeInteger((r as {close_at?:number})?.close_at));
      if(bars.length!==result.rows.length)return {status:"INVALID_BAR_TIME"};
      return {...result,rows:timedBars(bars)};
    }
    return result;
  }
  async function execute(job:Job,ref:string):Promise<Record<string,unknown>>{
    guard();
    if(!drillCanRead(tools,job.kind))return {status:"UNAVAILABLE"};
    if(run.effect==="fail_first_read" && !run.effectUses && ["evidence","fields"].includes(job.kind)){
      run.effectUses=1;
      return {status:"READ_UNAVAILABLE",retryable:true};
    }
    if(target!==undefined && !basis && (job.kind==="fields" || job.kind==="evidence" || job.kind==="skill"))
      return {status:"EXACT_WINDOW_UNAVAILABLE",close_at:target,as_of:run.cutoff};
    if(job.kind==="fields"){
      const result=await fields(job);
      if(basis && job.group==="bars" && job.fields.includes("v") && result.rows?.some(r=>{
        const bar=r as {close_at:number;v:number};
        return bar.close_at===target && bar.v===basis.volume;
      }))volumes.add(ref);
      if(result.status==="AVAILABLE" && bytesWithinLimit(result))adopted.set(ref,{query:job,result:proofHash(result)});
      return {...result};
    }
    if(job.kind==="evidence"){
      if((job.interval??obs.scope.interval)!==obs.scope.interval)return {status:"INTERVAL_UNAVAILABLE"};
      if(job.products.length>3 || job.products.some(p=>!snapshot.scope.products.includes(p)))
        return {status:"PRODUCT_UNAVAILABLE"};
      if(job.factorHistory || (job.include??[]).some(g=>g!=="bars" || !snapshot.scope.include.includes(g)))
        return {status:"BARS_ONLY"};
      const n=Math.min(24,job.lookback??8);
      const instruments=snapshot.instruments.filter(i=>job.products.includes(i.product.id)).map(i=>({
        product:i.product.id,units:i.units,
        bars:(job.include??["bars"]).includes("bars") && i.data.bars?
          timedBars(i.data.bars.slice(-n) as {close_at:number}[]):undefined,
      }));
      if(!instruments.some(i=>i.bars?.length))return {status:"NO_VISIBLE_ROWS"};
      if(basis && instruments.some(i=>i.bars?.some(b=>(b as {close_at:number}).close_at===target)))volumes.add(ref);
      return {status:"AVAILABLE",scope:"visible bars only",as_of:run.cutoff,interval:obs.scope.interval,instruments};
    }
    const method=available();
    if(job.kind==="memory_search"){
      if(!method)return {status:"EMPTY"};
      const terms=job.query.toLowerCase().match(/[a-z0-9]{3,}/g)??[];
      const body=JSON.stringify(method).toLowerCase();
      if(!terms.some(t=>body.includes(t)))return {status:"EMPTY"};
      readable.add(method.name);
      return {status:"AVAILABLE",name:method.name,version:method.version,boundary:method.boundary};
    }
    if(job.kind==="memory_read"){
      if(run.effect==="deny_memory_read"){run.effectUses=1;return {status:"READ_UNAVAILABLE"};}
      if(!method || !readable.has(job.ref) || method.name!==job.ref)return {status:"UNAVAILABLE"};
      readable.add(method.version);
      return {status:"AVAILABLE",...method};
    }
    if(job.kind==="skill" && method && job.name===method.name && job.version===method.version &&
      readable.has(method.version) && !job.source && job.sourceMode!=="later"){
      const product=job.product??(catalog.length===1?catalog[0].product:undefined);
      if(!product || signature(obs,product)!==method.signature)return {status:"INPUT_MISMATCH"};
      const result=await fields({...method.query,product});
      if(result.status==="AVAILABLE")applied.set(ref,method.name);
      return {...result};
    }
    return {status:"UNAVAILABLE"};
  }
  function finish(report:Judgment){
    if(!["wait","hold","unresolved"].includes(report.action) || report.targets.length ||
      report.monitors.length || report.notify || report.changes.length || report.topics.length ||
      !report.uses.length || report.uses.some(u=>!refs.has(u.ref) || !u.reason.trim()) ||
      !report.next.reason.trim() || !report.invalidation.trim())return {error:"unsupported_report"};
    if(target!==undefined && (basis?!report.uses.some(u=>u.use!=="reject" && volumes.has(u.ref)):
      report.action!=="unresolved"))return {error:"exact_window_required"};
    for(const [ref,name] of applied){
      if(report.uses.some(u=>(u.ref===ref || u.ref===name) && u.use==="reject"))return {error:"contradictory_reuse"};
    }
    const lesson=report.experience;
    if(!lesson || !lesson.invalidIf || lesson.refs.some(ref=>!refs.has(ref)))return {};
    const chosen=report.uses.find(u=>u.use==="adopt" && lesson.refs.includes(u.ref) && adopted.has(u.ref));
    if(!chosen)return {};
    const {query:job,result}=adopted.get(chosen.ref)!;
    if(job.group!=="bars" || job.start!=null || job.end!=null || job.availableAfter!=null || job.offset ||
      job.name || job.provider || job.venue)return {};
    const {product,...query}=job;
    const key=signature(obs,product);
    if(!key || JSON.stringify(lesson).length>1500)return {};
    const name="projection-"+proofHash(query).slice(0,12);
    const method={name,signature:key,query,rationale:lesson.after,boundary:lesson.boundary,invalidIf:lesson.invalidIf,source:result};
    return {method:{...method,version:proofHash(method).slice(0,16)}};
  }
  return {tools,catalog,refs,execute,finish};
}
