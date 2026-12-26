import type { Mandate, Observation, Work } from "../../shared/agency.ts";
import { AnswerIssue } from "./correction.ts";
import type { Ledger } from "./ledger.ts";
import type { Job } from "./reasoning.ts";

export type Access={
  read:"available"; memory?:string[]; sources?:string[]; later?:string[];
  supplement?:{kind:"evidence";products:string[];interval:number;lookback:number;purpose:string};
};

export function memoryDirectory(w:Work,visible:(ref:string)=>boolean){
  const r=w.recall;
  const hints=r?.hints?.filter(h=>!r.items.some(i=>"fact:"+i.remote===h.ref) &&
    (!h.at || h.at<=(r.cutoff??Infinity)) && !(h.ref.startsWith("skill:") && (w.revisit || w.scenario)));
  const candidates=r?.candidates?.filter(c=>c.status==="available" || c.status==="too_large");
  const documents=r?.items.filter(i=>i.external?.kind==="document" && !i.invalid && visible(i.ref));
  const refs=[...new Set([...hints??[],...candidates??[],...documents??[]].map(i=>i.ref))];
  return {hints,candidates,refs};
}

function sameAccounts(base:Observation,extra:Observation){
  const ids=extra.portfolio?.accounts?.map(a=>a.id);
  if(!ids)return true;
  const expected=base.portfolio?.accounts?.map(a=>a.id);
  return ids.length===expected?.length && expected.every(id=>ids.includes(id));
}

export function sameCutoff(base:Observation,extra:Observation){
  return !!base.id && extra.origin===base.id && extra.as_of===base.as_of &&
    extra.scope.pool===base.scope.pool && sameAccounts(base,extra);
}

export function wakeWindow(w:Work,base:Observation,extra:Observation){
  const scope=w.wakeScope;
  return !!scope && !!w.hit && scope.pool===base.scope.pool && scope.interval===extra.scope.interval &&
    scope.lookback===extra.scope.lookback && scope.products.includes(w.hit.product) &&
    base.scope.products.includes(w.hit.product) && extra.instruments.length===1 &&
    extra.instruments[0].product.id===w.hit.product && sameCutoff(base,extra);
}

export function evidenceAccess(w:Work,obs:Observation,refs:string[],sources:string[],later:string[]):Access{
  const prior=w.wakeScope,product=w.hit?.product;
  const supplement=prior && product && prior.pool===obs.scope.pool && prior.products.includes(product) &&
    !sources.includes("wake.window") && (prior.interval!==obs.scope.interval || prior.lookback>obs.scope.lookback)
    ?{kind:"evidence" as const,products:[product],interval:prior.interval,lookback:prior.lookback,
      purpose:"Retrieve the monitor span at the frozen cutoff before selecting fields."}:undefined;
  return {read:"available",memory:refs.length?refs:undefined,sources:sources.length?sources:undefined,
    later:!w.revisit && later.length?later:undefined,supplement};
}

export function readDirectory(refs:string[],available:string[]){
  const unique=[...new Set(refs)];
  const index=refs.findIndex(k=>!available.includes(k));
  if(!unique.length || index>=0)
    throw new AnswerIssue("reference","Use read with exact keys from available. Use memory_read only with access.memory.",
      index<0?[]:[refs[index]],"directory_ref",index<0?"refs":"refs["+index+"]");
  return unique;
}

export function checkAccess(job:Job,access:Access){
  if(job.kind==="memory_read" && !access.memory?.includes(job.ref))
    throw new AnswerIssue("reference","memory_read requires access.memory. Use read for available entries.",[job.ref],"memory_ref","ref");
  if(job.kind==="intelligence" || !("sourceMode" in job || "source" in job))return;
  if(job.source && !access.sources?.includes(job.source))
    throw new AnswerIssue("reference","Omit source for this snapshot or fetch evidence at the same cutoff and use its returned ref.",[],"evidence_source","source");
  if(job.sourceMode==="later" && (!job.source || !access.later?.includes(job.source)))
    throw new AnswerIssue("reference","Use later only with a listed access.later ref. Keep late data separate.",[],"later_source","sourceMode");
}

export function resolveSource(m:Mandate,w:Work,job:Job,ledger:Ledger,access?:Access){
  if(access)checkAccess(job,access);
  if(job.kind==="intelligence" || job.kind!=="fields" && !("source" in job || "sourceMode" in job))return w.snapshot!;
  const later=job.sourceMode==="later";
  if(!job.source && later)throw new AnswerIssue("reference","Late evidence requires a delivered source.",[],"later_source","source");
  if(!job.source && job.kind!=="fields")return w.snapshot!;
  const base=ledger.read<Observation>(w.snapshot!);
  const wake=job.source==="wake.window";
  const hash=!job.source?w.snapshot:wake?w.wakeEvidence:m.work.find(a=>a.parent===w.id && a.id===job.source &&
    a.stage==="evidence" && a.state==="done" && a.revision===w.revision && a.snapshot===w.snapshot)?.artifact;
  const obs=hash && (hash===w.snapshot?base:ledger.read<Observation>(hash));
  if(!hash || !obs || job.source && !(wake?wakeWindow(w,base,obs):sameCutoff(base,obs)))
    throw new AnswerIssue("reference","Use a delivered source for this work, pool and cutoff.",[],"evidence_source","source");
  const data=later?obs.later_evidence:obs;
  if(!data || later && (w.revisit || data.scope.pool!==base.scope.pool || !sameAccounts(base,data) || data.as_of<base.as_of))
    throw new AnswerIssue("reference","This supplement has no usable later evidence.",[],"later_source","sourceMode");
  if(job.kind==="fields" && !data.instruments.some(i=>i.product.id===job.product))
    throw new AnswerIssue("reference","Select a product in this source or fetch evidence for it first.",[],"evidence_source","product");
  return later?ledger.artifact(data):hash;
}
