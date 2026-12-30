import { createHash } from "node:crypto";
import type { Mandate, Observation, Report, Study, Work } from "../../shared/agency.ts";
import { methodSources, provenResearchQuestion } from "./research-proof.ts";
import { memoryStartMs } from "../memory-epoch.ts";
import { receipt, type Ledger } from "./ledger.ts";
import { independentTasks, proofHash, taskIdentity } from "./independence.ts";
import { programEvidence } from "./program-evidence.ts";

type Program={
  version:string; code_hash:string; dataset_hash:string; result_hash:string; status:string; runtime?:object;
  input:string; as_of:number; signature?:object; result?:Record<string,unknown>; nonfinite_values?:number;
};
type Reader=Pick<Ledger,"read">;
const rule="same_method_distinct_input_v1";
const frozenAction="冻结研究方法";

export const studyMethod=(s:Study)=>proofHash([s.product.id,s.interval,s.horizon_bars,s.method,s.method_version,s.experiment,
  s.fee_bps_per_side,s.slippage_bps_per_side,s.cost_evidence?.slippage_source,s.cost_evidence?.fee_source,s.library]);

function sampleOf(reader:Reader,m:Mandate,job:Work,obs:Observation){
  const products=job.context?.products??obs.scope.products;
  const inputs=obs.instruments.filter(i=>products.includes(i.product.id));
  const bars=inputs.flatMap(i=>i.data.bars??[]);
  const visible=(r:unknown)=>{
    const row=r as {available_at?:number;close_at?:number;t?:number};
    const at=row?.close_at??row?.t;
    return typeof row?.available_at==="number" && row.available_at>0 && row.available_at<=obs.as_of &&
      (at==null || at<=row.available_at);
  };
  if(!products.length || inputs.length!==products.length || inputs.some(i=>i.error || !i.data.bars?.length ||
    Object.values(i.data).some(rows=>!Array.isArray(rows) || !rows.every(visible))) ||
    bars.some(b=>b.t+obs.scope.interval!==b.close_at || !(b.close_at<=b.available_at && b.available_at<=obs.as_of)))return;
  const signature=proofHash([obs.scope.interval,inputs.map(i=>[i.product.id,i.product.kind,i.product.market,i.product.venue,
    i.product.currency,i.units,Object.keys(i.data).sort()])]);
  const start=Math.min(...bars.map(b=>b.t)), end=Math.max(...bars.map(b=>b.close_at));
  if(!(start<end && end<=obs.as_of))return;
  if(job.stage==="research"){
    const study=reader.read<Study>(job.artifact!);
    if(!study.input || study.work!==job.id || study.parent!==job.parent || study.interval!==obs.scope.interval ||
      !products.includes(study.product.id) || !study.sample_bounds || study.sample_bounds[1]>obs.as_of ||
      !study.holdout_ranges?.length || !study.method_version || study.at<job.at)return;
    const costs=study.cost_evidence;
    const validCosts=!!costs && costs.as_of<=obs.as_of && costs.as_of>0 && !!costs.fee_source && !!costs.slippage_source &&
      [study.fee_bps_per_side,study.slippage_bps_per_side].every(n=>typeof n==="number" && n>=0 && Number.isFinite(n));
    const qualified=validCosts && Number.isInteger(Number(study.holdout.n)) && Number(study.holdout.n)>=10 &&
      Number(study.holdout.psr)>=0.95 && Number(study.holdout.psr)<=1 && Number.isFinite(Number(study.holdout.after_fee_slippage)) &&
      study.holdout_ranges.every(([a,b],i,rows)=>a<b && a>=Number(study.training.end) && a>=study.sample_bounds![0] &&
        b<=study.sample_bounds![1] && (!i || rows[i-1][1]<=a)) &&
      Number(study.holdout.after_fee_slippage)>0 && study.unknowns.every(n=>n==="FUNDING_SETTLEMENT_NOT_INCLUDED");
    return {method:studyMethod(study),version:study.method_version,input:study.input,signature,
      result:job.artifact!,start:study.holdout_ranges[0][0],end:study.holdout_ranges.at(-1)![1],
      criterion:"study_net_positive_n10_psr095_v1",qualified,negative:validCosts && Number(study.holdout.after_fee_slippage)<0};
  }
  const output=reader.read<Program>(job.artifact!);
  if(output.status!=="COMPLETED" || !output.code_hash || !output.dataset_hash || !output.version ||
    !output.runtime || output.input!==obs.id || output.as_of!==obs.as_of || !output.result_hash ||
    !output.result || output.nonfinite_values || !Object.keys(output.result).length)return;
  const reused=job.stage==="skill"?m.receipts.find(r=>r.work===job.id && r.result===job.artifact && r.status==="reused")?.ref:undefined;
  const skill=m.skills?.find(s=>s.work===(reused??job.id) && s.source===output.code_hash);
  const code=skill?.code??job.inputs?.code;
  if(typeof code!=="string" || createHash("sha256").update(code).digest("hex")!==output.code_hash ||
    skill && (skill.status!=="available" || !skill.inputs || proofHash(skill.signature??null)!==proofHash(output.signature??null)))return;
  return {method:proofHash([output.code_hash,output.runtime,output.version,output.signature,Object.keys(output.result).sort()]),
    version:skill?.version??output.version,input:output.dataset_hash,signature,result:output.result_hash,start,end,
    criterion:"recomputable_output_only_v1",qualified:true,negative:false};
}

export function methodSample(reader:Reader,m:Mandate,view:Report,job:Work){
  const w=m.work.find(p=>p.id===view.work);
  if(!w || w.state!=="done" || !w.finished || !w.artifact || !view.snapshot || view.withdrawn || view.scenario ||
    !job.artifact || !job.snapshot || job.parent!==w.id || job.revision!==w.revision || !job.finished ||
    job.finished>view.at || job.at<w.at || job.state!=="done" || w.finished<view.at ||
    w.at<memoryStartMs || !["skill","program","research"].includes(job.stage??""))return;
  const identity=taskIdentity(m,w);
  const use=view.uses.find(u=>u.ref===job.id && u.use!=="cite" && u.reason.trim());
  if(!identity || !use || !view.counter?.trim() || !view.invalidation?.trim())return;
  const report=reader.read<Report>(w.artifact);
  if(report.id!==view.id || report.work!==view.work || report.snapshot!==view.snapshot ||
    proofHash(report.uses)!==proofHash(view.uses) || report.counter!==view.counter || report.invalidation!==view.invalidation ||
    proofHash(report)!==w.artifact || proofHash(reader.read(job.artifact))!==job.artifact)return;
  const basis=reader.read<Observation>(view.snapshot);
  const obs=job.snapshot===view.snapshot?basis:reader.read<Observation>(job.snapshot);
  if(proofHash(basis)!==view.snapshot || proofHash(obs)!==job.snapshot || obs.scope.pool!==basis.scope.pool ||
     obs.as_of!==basis.as_of || obs.as_of*1000>job.at ||
     job.snapshot!==view.snapshot && obs.origin!==basis.id)return;
  const sample=sampleOf(reader,m,job,obs);
  if(!sample || !(sample.start<sample.end && sample.end<=obs.as_of))return;
  if(m.knowledge.some(k=>k.view===view.id && (k.withdrawn || k.reviewRequired)))return;
  return {...sample,rule,identity,work:w.id,job:job.id,question:proofHash(job.task.trim().toLowerCase().replace(/[\s\p{P}]+/gu,"")),
    view:view.id,report:w.artifact,observation:job.snapshot,cutoff:obs.as_of,artifact:job.artifact,
    counter:proofHash(view.counter),invalidation:proofHash(view.invalidation),stance:use.use,reason:proofHash(use.reason)};
}
export type MethodSample=NonNullable<ReturnType<typeof methodSample>>;
export function independentMethods(a:MethodSample,b:MethodSample,at:number){
  return a.rule===rule && b.rule===rule && a.view!==b.view && a.job!==b.job && a.stance==="adopt" &&
    a.method===b.method && a.version===b.version && a.signature===b.signature && a.criterion===b.criterion &&
    a.input!==b.input && a.observation!==b.observation && a.end<=b.start && at<=b.start*1000 &&
    a.cutoff*1000<=at && b.end<=b.cutoff && a.start<a.end && b.start<b.end &&
    independentTasks(a.identity,b.identity,at);
}

export function recordMethods(ledger:Ledger,m:Mandate,view:Report){
  const parent=m.work.find(w=>w.id===view.work);
  if(!parent || !m.revisions.at(-1)?.profile.memory || parent.once || parent.scenario || parent.revisit)return;
  for(const job of m.work.filter(w=>w.parent===view.work && ["skill","program","research"].includes(w.stage??""))){
    if(m.receipts.some(r=>r.work===parent.id && r.action===frozenAction && r.ref===job.id))continue;
    try{
      const sample=methodSample(ledger,m,view,job);
      if(!sample)continue;
      const result=ledger.artifact(sample);
      receipt(m,parent,{kind:"event",action:frozenAction,status:sample.stance==="reject"?"rejected":
        sample.negative?"negative":sample.qualified?"frozen":"insufficient",ref:job.id,input:job.artifact,result});
      if(sample.negative || sample.stance==="reject"){
        for(const k of m.knowledge)if(!k.withdrawn && k.evidence?.method===sample.method)k.reviewRequired=result;
      }
    }catch{
      receipt(m,parent,{kind:"event",action:frozenAction,status:"unverified",ref:job.id});
    }
  }
}

export function frozenSample(ledger:Reader,m:Mandate,id:string){
  const rows=m.receipts.filter(r=>r.action===frozenAction && r.ref===id);
  const row=rows.length===1?rows[0]:undefined;
  if(!row?.result || !["frozen","insufficient","rejected","negative"].includes(row.status))return;
  const view=m.views.find(v=>v.work===row.work && !v.withdrawn);
  const job=m.work.find(w=>w.id===id && w.artifact===row.input);
  if(!view || !job || view.corrections?.some(c=>c.effect!=="same") ||
    m.knowledge.some(k=>k.view===view.id && (k.withdrawn || k.reviewRequired)))return;
  const parent=m.work.find(w=>w.id===row.work);
  if(!parent || !provenResearchQuestion(m,parent,ledger.read))return;
  const sample=methodSample(ledger,m,view,job);
  if(!sample || proofHash(sample)!==row.result || proofHash(ledger.read(row.result))!==row.result ||
    row.at<view.at || row.at<sample.identity.started)return;
  return {row,sample};
}

export function methodPair(ledger:Reader,m:Mandate,earlier:string,later:string,prior=m){
  const a=frozenSample(ledger,prior,earlier),b=frozenSample(ledger,m,later);
  if(!a || !b || !methodSources(prior,a.row,ledger.read).eligible || !methodSources(m,b.row,ledger.read).eligible ||
    !independentMethods(a.sample,b.sample,a.row.at) || a.sample.negative || !a.sample.qualified ||
    !b.sample.qualified || b.sample.stance!=="adopt")return;
  if(a.sample.criterion==="recomputable_output_only_v1"){
    for(const [mandate,receipt] of [[prior,a.row],[m,b.row]] as const){
      const evidence=programEvidence(mandate,receipt,ledger.read);
      if(!evidence.bound || !evidence.dataset || !evidence.output)return;
    }
  }
  return {first:a.row.id,second:b.row.id,basis:[a.row.result!,b.row.result!],
    roots:[proofHash(a.sample.identity.roots),proofHash(b.sample.identity.roots)]};
}
