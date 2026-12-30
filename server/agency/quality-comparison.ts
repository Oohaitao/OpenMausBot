import type { Mandate, Observation, Receipt, Report, Work } from "../../shared/agency.ts";
import { provenResearchQuestion } from "./research-proof.ts";
import { comparisonKey } from "./efficiency.ts";
import { receipt, type Ledger } from "./ledger.ts";
import { independentTasks, proofHash, taskIdentity, type TaskIdentity } from "./independence.ts";

const criteria=Object.freeze({
  version:"cost-v1",loss:"full_request_input_plus_output_per_verified_problem",direction:"lower",
  duplicate:"same_read_action_input_and_snapshot_after_success_within_problem",
  cohort:"first_eligible_pair_in_time_order_without_replacement",
  validation:"fully_observed_wait_or_hold_with_subsequent_market_settlement",
  revision:"changed_prior_close_checked_again_by_a_cited_supplement",
  quality:["decision","settled_window","evidence","counter","risk","next","delivery"],
  guards:["no_new_failure","no_new_recurrence","no_worse_time_tools_cost_manual","fresh_counterexample"],
});
const label="冻结独立对照口径";
export const lossVersion=proofHash(criteria);

export function stratum(m:Mandate,w:Work,models:Receipt[],obs:Observation){
  if(!w.context || !models.length || !models.every(c=>c.model?.model && c.model.instanceId))return;
  const complexity=obs.instruments.map(i=>[i.product.id,Object.entries(i.data).map(([k,v])=>[k,v.length]).sort(),
    i.missing?.toSorted(),i.gaps]).sort();
  const signals=(w.scanEvents??[]).map(e=>[e.kind,e.severity,e.upcoming]).sort();
  const profile=m.revisions.find(p=>p.version===w.revision)?.profile;
  if(!profile || !obs.accountGrant || !obs.scope?.pool)return;
  return proofHash([comparisonKey(m,w,models),m.domain,obs.accountGrant.enabled,obs.accountGrant.revision,obs.accountGrant.supported,
    obs.portfolio?.status,obs.portfolio?.coverage_complete,obs.portfolio?.blockers?.toSorted(),
    complexity,signals,w.wakeScope?.interval,!!w.hit,!!w.topic,!!w.feedbackRef]);
}

export type FrozenComparison={policy:string;task:TaskIdentity;group:string;input:string;view:string;report:string;
  from:number;until:number;cutoff:number;counter:string;required:string[]};

export function comparisonEvidence(m:Mandate,w:Work,v:Report,obs:Observation,models:Receipt[]):FrozenComparison|undefined{
  const task=taskIdentity(m,w),group=stratum(m,w,models,obs),window=v.reviewWindow;
  if(!task || !group || !w.artifact || !window || !Number.isInteger(window.bars) || window.bars<=0 ||
    !Number.isFinite(window.until) || !(window.interval>0) || !w.snapshot || v.snapshot!==w.snapshot ||
    !v.risk?.modeState || v.risk.modeState.grantRevision!==obs.accountGrant?.revision ||
    !v.counter.trim() || !v.invalidation.trim() || !v.uses.length || window.pool!==obs.scope.pool ||
    window.interval!==obs.scope.interval || !window.products.length || !window.products.every(p=>obs.scope.products.includes(p)))return;
  const input=proofHash(obs.instruments.map(i=>[i.product.id,i.data]));
  const from=window.until-window.interval*window.bars;
  if(from>v.at/1000 || v.at/1000>=window.until || obs.as_of>v.at/1000)return;
  const {authorized,restricted,eligible,tracking}=v.risk.modeState;
  return {policy:lossVersion,task,group:proofHash([group,authorized,restricted,eligible,tracking]),input,
    view:v.id,report:w.artifact,from,until:window.until,cutoff:obs.as_of,
    counter:proofHash([v.counter,v.invalidation]),required:obs.scope.required.toSorted()};
}

export function recordComparison(ledger:Ledger,m:Mandate,w:Work,v:Report,obs:Observation){
  if(m.domain!=="investment" || w.state!=="done" || !w.finished || v.withdrawn || v.scenario ||
    !v.risk || !["wait","hold"].includes(v.action) || m.receipts.some(r=>r.work===w.id && r.action===label))return;
  try{
    const models=m.receipts.filter(r=>r.work===w.id && r.kind==="model" && r.trigger!=="intake");
    const freeze=comparisonEvidence(m,w,v,obs,models);
    if(!freeze || Date.now()>=freeze.until*1000)return;
    receipt(m,w,{kind:"event",action:label,status:"frozen",ref:v.id,input:w.artifact,
      result:ledger.artifact({criteria,freeze})});
  }catch{
    receipt(m,w,{kind:"event",action:label,status:"unverified",ref:v.id});
  }
}

export function frozenComparison(m:Mandate,w:Work,v:Report,obs:Observation,read:Ledger["read"]){
  const rows=m.receipts.filter(r=>r.work===w.id && r.kind==="event" && r.action===label);
  const saved=rows.length===1?rows[0]:undefined;
  if(!saved?.result || saved.ref!==v.id || saved.status!=="frozen" || !saved.input || saved.input!==w.artifact || saved.at<(w.finished??Infinity))return;
  const models=m.receipts.filter(r=>r.work===w.id && r.kind==="model" && r.trigger!=="intake" && r.at<=saved.at);
  const proof=read<{criteria:typeof criteria;freeze:FrozenComparison}>(saved.result);
  if(proofHash(read(saved.input))!==saved.input || !provenResearchQuestion(m,w,read))return;
  const expected=comparisonEvidence(m,w,v,obs,models);
  if(!expected || saved.at>=expected.until*1000 || proofHash(proof)!==saved.result || proofHash({criteria,freeze:expected})!==saved.result)return;
  return {...expected,at:saved.at,digest:saved.result};
}

export type QualityCost={freeze:FrozenComparison & {at:number};tokens:number|null;usd:number|null;
  elapsedMs:number|null;tools:number;memoryCalls:number;manual:number;duplicates:number;recurrences:number;failures:number;
  quality:boolean;settledAt:number;freshCounterexample:boolean};
export function pairedLoss(a:QualityCost,b:QualityCost){
  const x=a.freeze,y=b.freeze;
  if(x.view===y.view || x.report===y.report || x.policy!==lossVersion || y.policy!==x.policy || x.group!==y.group || x.input===y.input ||
    x.until>y.from || x.from>=x.until || y.from>=y.until || x.at>=y.task.started ||
    x.at<x.task.started || y.at<y.task.started || x.cutoff*1000>x.at || y.cutoff*1000>y.at ||
    x.at>=x.until*1000 || y.at>=y.until*1000 || !independentTasks(x.task,y.task,x.at) ||
    a.settledAt<x.until*1000 || a.settledAt>=y.task.started || b.settledAt<y.until*1000 ||
    JSON.stringify(x.required)!==JSON.stringify(y.required))return;
  const delta=(old:number|null,next:number|null)=>old==null || next==null?null:old-next;
  const D=delta(a.tokens,b.tokens),timeMs=delta(a.elapsedMs,b.elapsedMs),usd=delta(a.usd,b.usd);
  const tools=a.tools-b.tools,memoryCalls=a.memoryCalls-b.memoryCalls,manual=a.manual-b.manual,duplicates=a.duplicates-b.duplicates,
    recurrences=a.recurrences-b.recurrences,failures=a.failures-b.failures;
  const quality=a.quality && b.quality;
  const expand=quality && D!=null && D>0 && (usd==null || usd>=0) && timeMs!=null && timeMs>=0 &&
    tools>=0 && memoryCalls>=0 && manual>=0 && duplicates>=0 && recurrences>=0 && failures>=0;
  return {D,timeMs,usd,tools,memoryCalls,manual,duplicates,recurrences,failures,quality,
    freshCounterexample:b.freshCounterexample,expand};
}

export function scoutGate(sample:{S:number;C:number;p:number;critical:number;missed:number}|undefined){
  if(!sample || !Object.values(sample).every(Number.isFinite) || sample.S<0 || sample.C<=0 || sample.p<0 ||
     sample.p>1 || !Number.isInteger(sample.critical) || sample.critical<=0 || !Number.isInteger(sample.missed) ||
     sample.missed<0 || sample.missed>sample.critical)return {expand:false,reason:"insufficient"};
  const cost=sample.S+sample.p*sample.C;
  return {cost,expand:cost<sample.C && sample.missed===0,reason:sample.missed?"missed_critical":cost>=sample.C?"no_saving":"eligible"};
}
