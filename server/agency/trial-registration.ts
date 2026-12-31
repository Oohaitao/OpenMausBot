import { isDeepStrictEqual } from "node:util";
import { researchModel } from "./research-model.ts";
import type { Mandate, Observation, Receipt, Work } from "../../shared/agency.ts";
import { autonomous, proofHash } from "./independence.ts";
import { receipt, type Ledger } from "./ledger.ts";
import { lossVersion } from "./quality-comparison.ts";
import { ROLE_IDS } from "./role-bindings.ts";

const label="Register comparison before inference";
const frozen="冻结独立对照口径";
const policy=["trial/1",lossVersion,"first_eligible_without_replacement","all_attempts_including_failures",
  "same_method_and_version","distinct_questions_events_roots_and_windows","minimum_two_pairs",
  "lower_full_tokens_per_verified_problem","complete_costs_and_noninferior_quality_required"];
type Model=Pick<Receipt,"model"|"source"|"trigger"|"identityVersion"|"agent"|"input">;
type Read=Ledger["read"];
type Request={model?:string;reasoningEffort?:string;actionStep?:boolean;messages?:{role:string;content:string}[]};
type Packet={identity?:{botId?:string;version?:string};scope?:Observation["scope"];domain?:string;observedAt?:number;
  evidenceDomain?:string;liveMode?:{authorized?:boolean;grantRevision?:number;eligible?:boolean;restricted?:boolean;tracking?:string};
  tradeListRevision?:number;tradeList?:string[];assessmentScope?:string;reserve?:{reserve?:number;reserve_usd?:number}};

// Risk parameters include decimals. Hash their numeric value independently of JS/Python JSON spelling.
function wire(value:unknown):unknown {
  if(value==null)return null;
  if(typeof value==="number"){
    if(!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value))throw Error("Invalid comparison number");
    const bytes=Buffer.alloc(8);
    bytes.writeDoubleBE(value || 0);
    return ["n",bytes.toString("hex")];
  }
  if(Array.isArray(value))return ["a",...value.map(wire)];
  if(typeof value==="object")return ["o",...Object.entries(value).filter(([,v])=>v!==undefined)
    .sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>[k,wire(v)])];
  if(typeof value==="boolean" || typeof value==="string")return value;
  throw Error("Invalid comparison field");
}
export const trialHash=(value:unknown)=>proofHash(wire(value));
const text=(s:unknown):s is string=>typeof s==="string" && !!s.trim();
const natural=(n:unknown):n is number=>typeof n==="number" && Number.isSafeInteger(n) && n>=0;
const modelCall=(r:Receipt)=>r.kind==="model" && r.trigger!=="intake";
const trigger=(w:Work)=>w.trigger??w.wake?.kind;

// This projection contains only pre-request inputs. No reply, chosen method, cost or outcome can select a cohort.
export function trialPlan(m:Mandate,w:Work,obs:Observation,model:Model,request:Request){
  const rev=m.revisions.find(r=>r.version===w.revision),p=rev?.profile;
  const [system,message,...rest]=request.messages??[];
  if(!p?.market || p.agent!==ROLE_IDS.investChief || m.domain!=="investment" || !natural(m.owner) || !m.owner ||
    !natural(w.revision) || !natural(w.at) || !natural(rev?.at) || rev.at>w.at || !text(w.event) ||
    !text(obs.id) || !text(w.snapshot) || !text(model.input) || !text(model.model?.instanceId) || !text(model.model.model) || model.source!=="api" ||
    request.actionStep!==true || request.reasoningEffort!==(model.model.effort??model.model.variant) ||
    request.model!==model.model.model || model.trigger!==trigger(w) || model.agent!==p.agent || !text(model.identityVersion) ||
    system?.role!=="system" || !text(system.content) || message?.role!=="user" || !text(message.content) || rest.length)return;
  const packet=JSON.parse(message.content) as Packet;
  const grant=obs.accountGrant,mode=packet.liveMode,capital=obs.portfolio,scope=obs.scope,minimum=packet.reserve;
  if(packet.identity?.botId!==p.agent || packet.identity.version!==model.identityVersion || packet.domain!==m.domain ||
    packet.observedAt!==obs.as_of || !natural(obs.as_of) || !obs.as_of || !grant || !natural(grant.revision) ||
    !natural(obs.fetched_at) || obs.fetched_at<obs.as_of || !natural(grant.updated) || typeof grant.enabled!=="boolean" || typeof grant.supported!=="boolean" ||
    !mode || mode.authorized!==grant.enabled || mode.grantRevision!==grant.revision || mode.tracking!=="active" ||
    typeof mode.restricted!=="boolean" || typeof mode.eligible!=="boolean" ||
    mode.eligible && (!grant.enabled || !grant.supported || mode.restricted) ||
    packet.assessmentScope!==(grant.account_id?"BINANCE_UM":w.assessmentScope??p.assessmentScope??"ACCOUNT") ||
    !natural(packet.tradeListRevision) || packet.tradeListRevision!==w.tradeListRevision ||
    !Array.isArray(packet.tradeList) || !packet.tradeList.every(text) || !isDeepStrictEqual(w.tradeList,packet.tradeList) ||
    !minimum || !Number.isFinite(minimum.reserve) || minimum.reserve!<0 || minimum.reserve!>1 ||
    !Number.isFinite(minimum.reserve_usd) || minimum.reserve_usd!<0 ||
    !capital?.limits || !Object.keys(capital.limits).length || !Array.isArray(capital.accounts) || !capital.accounts.length ||
    !capital.accounts.every(a=>natural(a.id) && a.id>0) || new Set(capital.accounts.map(a=>a.id)).size!==capital.accounts.length ||
    grant.account_id!=null && !capital.accounts.some(a=>a.id===grant.account_id) ||
    !text(capital.status) || typeof capital.coverage_complete!=="boolean" || !text(scope?.pool) ||
    !natural(scope.interval) || !scope.interval || !scope.products?.length || !scope.products.every(text) ||
    !obs.instruments?.length || !obs.instruments.every(i=>text(i.product.id) && text(i.product.market) && text(i.product.kind) && natural(i.gaps)) ||
    scope.pool!==p.market.pool ||
    scope.pool!==capital.pool || !packet.scope || trialHash(scope)!==trialHash(packet.scope))return;
  const instruments=obs.instruments.map(i=>[i.product.id,i.product.market,i.product.kind,i.units,
    Object.entries(i.data).map(([k,v])=>[k,v.length]).sort(([a],[b])=>String(a)<String(b)?-1:String(a)>String(b)?1:0),
    i.missing?.toSorted(),i.gaps]);
  const group=trialHash([
    [m.owner,m.domain,p.agent,w.revision,model.identityVersion,model.source,model.model,proofHash(system.content)],
    [scope.pool,capital.accounts.map(a=>a.id).toSorted((a,b)=>a-b),grant,packet.evidenceDomain,packet.assessmentScope,
      p.executionPolicy,p.style,mode,capital.status,capital.coverage_complete,capital.blockers?.toSorted(),capital.limits,minimum],
    [model.trigger,w.researchMode,packet.tradeListRevision,packet.tradeList,scope,!!w.topic,!!w.hit,
      (w.scanEvents??[]).map(e=>[e.kind,e.severity,e.upcoming]),instruments],
  ]);
  return {policy,group,domain:packet.evidenceDomain??null,source:proofHash([m.id,w.id,w.revision,w.at,w.event,model.input,w.snapshot,obs.id,obs.as_of])};
}

export function registerTrial(ledger:Pick<Ledger,"artifact">,m:Mandate,w:Work,obs:Observation,model:Model,request:Request){
  if(m.domain!=="investment" || !autonomous(w) ||
    m.receipts.some(r=>r.work===w.id && (modelCall(r) || r.action===label)))return;
  let plan:ReturnType<typeof trialPlan>;
  try{plan=trialPlan(m,w,obs,model,request);}catch{ /* Missing scope remains in the denominator. */ }
  const result=plan?.domain==="live"?ledger.artifact(plan):undefined;
  receipt(m,w,{kind:"event",action:label,status:result?"registered":"incomplete",input:model.input,ref:w.snapshot,result});
}

type TrialStatus={state:"unregistered"|"invalid"|"failed"|"pending"|"compared";group?:string;comparison?:string};
export function trialStatus(m:Mandate,w:Work|undefined,rows:Receipt[],read:Read,until:number):TrialStatus{
  const marks=rows.filter(r=>r.action===label),calls=rows.filter(modelCall);
  if(!marks.length)return {state:"unregistered"};
  const mark=marks[0],first=calls[0];
  if(!w || !autonomous(w) || marks.length!==1 || !first || rows.some(r=>r.work!==w.id) || rows.indexOf(first)!==rows.indexOf(mark)+1 ||
     mark.kind!=="event" || !natural(w.at) || !natural(mark.at) || !natural(first.at) || w.at>mark.at ||
     mark.at>first.at || mark.status!=="registered" || !mark.result || !mark.input || mark.input!==first.input ||
     !mark.ref || mark.ref!==w.snapshot)return {state:"invalid"};
  const request=read<Request>(first.input!),obs=read<Observation>(mark.ref);
  const expected=trialPlan(m,w,obs,first,request);
  const rev=m.revisions.find(r=>r.version===w.revision);
  if(!rev || rev.profile.until!=null && first.at>=rev.profile.until ||
    m.revisions.some(r=>r.version>w.revision && r.at<=first.at) || expected?.domain!=="live" ||
    !isDeepStrictEqual(expected,read(mark.result)) || proofHash(expected)!==mark.result ||
    obs.fetched_at*1000>mark.at || obs.accountGrant!.updated>mark.at)return {state:"invalid"};
  const group=expected.group;
  // A later reply, even a rejection, cannot decide the trial at this cutoff.
  const last=calls.at(-1)!;
  const pending=natural(last.at) && last.at<until && (
    last.status==="requested" && !last.result && w.state==="running" ||
    natural(last.elapsedMs) && last.at+last.elapsedMs>=until);
  const completed=pending?calls.slice(0,-1):calls;
  if(completed.some(r=>r.status!=="received" || !r.result || !r.input || !natural(r.at) || !natural(r.elapsedMs) ||
     r.at+r.elapsedMs>=until || !researchModel(r,read) || !isDeepStrictEqual(r.model,first.model) ||
     r.source!==first.source || r.identityVersion!==first.identityVersion || r.trigger!==first.trigger ||
     r.agent!==first.agent || r.recallSuppressed) ||
     rows.some(r=>r.kind==="input" || r.action==="本人要求续做" || r.status==="attention") ||
     !pending && (w.state==="blocked" || w.state==="unknown" || w.state==="cancelled"))return {state:"failed",group};
  if(pending)return {state:"pending",group};
  const views=m.views.filter(v=>v.work===w.id && v.at<until);
  const seals=rows.filter(r=>r.action===frozen);
  if(w.state!=="done" || !w.finished || w.finished>=until || !views.length || !seals.length)return {state:"pending",group};
  const v=views[0],seal=seals[0];
  if(!natural(v.at) || !natural(w.finished) || !natural(seal.at) || views.length!==1 || seals.length!==1 || !w.artifact || seal.input!==w.artifact || !seal.result ||
    seal.kind!=="event" || seal.status!=="frozen" || seal.ref!==v.id || v.withdrawn || v.scenario ||
    v.revision!==w.revision || v.snapshot!==mark.ref || seal.at<w.finished || w.finished<v.at ||
    v.corrections?.some(c=>c.effect!=="same") || calls.some(r=>r.at<first.at || r.at+r.elapsedMs!>w.finished!))
    return {state:"failed",group};
  const {criteria,freeze}=read<{criteria:unknown;freeze:{policy:string;view:string;report:string;cutoff:number;until:number;task:{work:string}}}>(seal.result);
  if(!criteria || proofHash(criteria)!==lossVersion || freeze.policy!==lossVersion || !natural(freeze.until) ||
    freeze.task.work!==w.id || freeze.view!==v.id || freeze.report!==w.artifact || freeze.cutoff!==obs.as_of ||
    seal.at>=freeze.until*1000 || v.reviewWindow?.until!==freeze.until)return {state:"invalid"};
  return {state:"compared",group,comparison:seal.result};
}

export function auditTrials(m:Mandate,read:Read,from:number,until:number){
  const index=new Map<string,Receipt[]>();
  for(const r of m.receipts)if(r.at<until){
    if(!index.has(r.work))index.set(r.work,[]);
    index.get(r.work)!.push(r);
  }
  const works=new Map(m.work.map(w=>[w.id,w]));
  const counts={candidates:0,unregistered:0,registered:0,configuredOnly:0,invalid:0,failed:0,pending:0,compared:0};
  const groups=new Set<string>(),digests:string[]=[],comparisons:string[]=[];
  for(const [id,rows] of index){
    const w=works.get(id),first=rows.find(modelCall),mark=rows.find(r=>r.action===label);
    if(!mark && (!w || !autonomous(w) || !first) || (first?.at??mark!.at)<from)continue;
    let result:TrialStatus;
    try{result=trialStatus(m,w,rows,read,until);}catch{result={state:"invalid"};}
    counts.candidates++;
    counts[result.state]++;
    if(result.comparison)comparisons.push(result.comparison);
    if(result.group){
      groups.add(result.group);
      counts.registered++;
      if(rows.some(r=>modelCall(r) && r.status==="received" && natural(r.elapsedMs) && r.at+r.elapsedMs<until && r.actualModel==null))counts.configuredOnly++;
    }
    digests.push(proofHash([id,first?.id,first?.at,mark?.id,mark?.result,result.state,result.group,result.comparison]));
  }
  return {...counts,groups:groups.size,complete:counts.candidates>0 && counts.compared===counts.candidates && groups.size===1 &&
    new Set(comparisons).size===counts.candidates,comparisonDigest:proofHash(comparisons.sort()),digest:proofHash(digests.sort())};
}

export function registeredComparisons(trials:Pick<ReturnType<typeof auditTrials>,"complete"|"compared"|"comparisonDigest">,
  costs:{candidates:number;comparisonDigest:string}){
  return trials.complete && trials.compared>0 && trials.compared===costs.candidates &&
    trials.comparisonDigest===costs.comparisonDigest;
}
