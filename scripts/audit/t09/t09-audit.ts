// Compare two raw reads. Never send a selected cohort, an expected result or
// any caller-supplied evidence to the independent reader.
import {execFileSync} from "node:child_process";
import {lstatSync,readdirSync} from "node:fs";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {auditSource,type AuditSource} from "../../../server/agency/audit-source.ts";
import {groupBy} from "../../../server/agency/business-tools.ts";
import {comparisonChecks} from "../../../server/agency/comparison-audit.ts";
import {costAudit,type CostAuditReport} from "../../../server/agency/cost-audit.ts";
import {verifiedDecision} from "../../../server/agency/cost-proof.ts";
import {diagnosisOf} from "../../../server/agency/correction.ts";
import {autonomous,proofHash} from "../../../server/agency/independence.ts";
import {readCommittedMandate} from "../../../server/agency/mandate-db.ts";
import {frozenSample} from "../../../server/agency/method-proof.ts";
import {programEvidence} from "../../../server/agency/program-evidence.ts";
import {frozenComparison} from "../../../server/agency/quality-comparison.ts";
import {indexUsage,joinedRequests,lineage,type RequestRow} from "../../../server/agency/request-accounting.ts";
import {methodSources} from "../../../server/agency/research-proof.ts";
import {auditTrials,trialStatus} from "../../../server/agency/trial-registration.ts";
import type {Observation,Receipt,Work} from "../../../shared/agency.ts";
import {chronologicalPairs,completeGroups,groupProgress,type Entry,type Trial} from "./t09-cohorts.ts";

const base="/var/lib/openmausbot/.openmausbot/mandates";
const digest=/^[a-f0-9]{64}$/;
type Status=ReturnType<typeof trialStatus>;
type Link=Omit<Trial,"key"|"group"|"binding"|"status"> & {sealId:string;costId:string};
type Result=Link | {reason:"noMethod"|"ambiguous"|"unverified"|"unsettled"|"incomplete"};
type Problem=CostAuditReport["results"][number];
const one=<T>(items:T[])=>items.length===1?items[0]:undefined;
const time=(r:Receipt & {startedAtMs?:number})=>(r.startedAtMs??r.at)+(r.elapsedMs??0);
const compare=(a:string,b:string)=>a<b?-1:a>b?1:0;
function ensure(ok:unknown):asserts ok {if(!ok)throw Error("Unverified trial evidence");}

export function classified(diagnosis?:{code?:unknown}){
  const code=diagnosis?.code;
  return typeof code==="string" && !!code.trim() && !["unknown","reference","unclassified"].includes(code);
}

export function parseDate(raw:string){
  const ms=Date.parse(raw);
  ensure(/^\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(raw) &&
    Number.isSafeInteger(ms) && new Date(ms).toISOString()===raw.replace(/(T\d\d:\d\d:\d\d)Z$/,"$1.000Z"));
  return ms;
}
function amount(usd:number|null){
  if(usd==null)return null;
  ensure(Number.isFinite(usd) && usd>=0);
  const b=Buffer.alloc(8);
  b.writeDoubleBE(usd);
  return b.toString("hex");
}

// A historical link verifies original records only. No group is inferred.
function link(source:AuditSource,from:number,until:number,w:Work|undefined,
  rows:Receipt[],problem:Problem|undefined,calls:RequestRow[],unclassified:boolean):Result {
  const skip=(reason:Exclude<Result["reason"],"bound">):Result=>({reason});
  const seals=rows.filter(r=>r.action==="冻结研究方法" && r.at>=from);
  if(seals.length!==1)return skip(seals.length?"ambiguous":"noMethod");
  const seal=seals[0],m=source.mandate;
  const cost=one(rows.filter(r=>r.action==="冻结独立对照口径" && r.at>=from));
  if(!w?.snapshot || !cost?.result || !seal.ref ||
    seal.kind!=="event" || !seal.result || w.at<from)return skip("unverified");
  const v=one(m.views.filter(v=>v.work===w.id && v.id===cost.ref));
  if(!v)return skip("unverified");
  try{
    const row=frozenSample({read:source.original},m,seal.ref);
    const comparison=frozenComparison(m,w,v,source.original<Observation>(w.snapshot),source.original);
    const checks=comparisonChecks(source,cost,until);
    if(!checks.verified || !comparison || comparison.digest!==cost.result || !row || row.row.id!==seal.id ||
      !methodSources(m,seal,source.original).eligible)return skip("unverified");
    const s=row.sample;
    if(!same(s.identity,comparison.task) || s.work!==w.id || s.view!==v.id || s.report!==comparison.report ||
      s.cutoff!==comparison.cutoff || !s.version || ![s.method,s.input,s.signature,s.observation].every(k=>digest.test(k)))
      return skip("unverified");
    if(s.criterion==="recomputable_output_only_v1"){
      const evidence=programEvidence(m,seal,source.original);
      if(!evidence.bound || !evidence.dataset || !evidence.output)return skip("unverified");
    }
    if(!checks.settled)return skip("unsettled");
    const verified=verifiedDecision(source,w,v,rows.filter(r=>time(r)>=from && time(r)<until),until);
    if(unclassified || !verified?.settledAt || !problem || problem.works!==1 || problem.judgments!==1 || problem.verified!==1 ||
      problem.spanMs==null || problem.unfinished || problem.crosses || !["verified_wait","solved"].includes(problem.outcome) ||
      !calls.length || calls.some(c=>c.owner.id!==w.id || c.origin.id!==w.id || c.unknown))return skip("incomplete");
    const {stats,spend}=problem;
    const accepted=seal.status==="frozen" && s.stance==="adopt" && s.qualified===true && s.negative===false;
    const quality=problem.observed && v.risk?.orders_authorized===false && !stats.blocks && !stats.unclassified &&
      !stats.unknownToolTime && !spend.unknownTime && calls.every(c=>!!c.sample);
    return {reason:"bound",who:s.identity,sealId:seal.id,costId:cost.id,
      method:{method:s.method,version:s.version,signature:s.signature,criterion:s.criterion,job:s.job,input:s.input,
        observation:s.observation,start:s.start,end:s.end,cutoff:s.cutoff,at:seal.at,seal:seal.result},
      cost:{input:comparison.input,group:comparison.group,from:comparison.from,until:comparison.until,
        required:comparison.required,report:comparison.report,view:comparison.view,snapshot:w.snapshot,
        at:cost.at,seal:cost.result,settledAt:verified.settledAt},
      metrics:{tokens:spend.unknownUsage?null:spend.tokens,usdHex:amount(spend.costUsd),elapsedMs:problem.spanMs,
        tools:stats.invocations,memoryCalls:stats.memoryCalls,failures:stats.toolFailures+calls.filter(c=>!c.ok).length,
        manual:stats.manual,duplicates:stats.duplicateReads,recurrences:stats.recurrences,quality,
        accepted,negative:s.negative || seal.status==="negative",freshCounterexample:verified.freshCounterexample}};
  }catch{return skip("unverified");}
}

function bind(key:string,trial:Status,result:Result|undefined):Entry{
  const {state:status,group,comparison}=trial;
  const skip=(reason:Exclude<Entry["reason"],"bound">):Entry=>
    ({key,status,group:group??null,reason,binding:null,metrics:null});
  if(status!=="compared")return skip(status);
  if(!group || !digest.test(group) || !result)return skip("unverified");
  if(result.reason!=="bound")return skip(result.reason);
  const {sealId,costId,who,method,cost,metrics}=result;
  if(comparison!==cost.seal)return skip("unverified");
  return {key,status,group,reason:"bound",who,method,cost,metrics,
    binding:proofHash([group,sealId,method.seal,costId,cost.seal,cost.settledAt])};
}

function census(source:AuditSource,report:CostAuditReport,from:number,until:number){
  const m=source.mandate,{issue,work}=lineage(m);
  const rows=groupBy(m.receipts.filter(r=>r.at<until),r=>r.work);
  const usage=source.usageWindow(from,until);
  const requests=joinedRequests(m,from,until,indexUsage([...usage.rows,...usage.boundary])).rows;
  const calls=groupBy(requests,c=>c.issue);
  const problems=new Map(report.results.map(p=>[p.problem,p]));
  ensure(problems.size===report.results.length && work.size===m.work.length && requests.length===report.chain.all.requests);
  const unclassified=new Set(m.receipts.flatMap(r=>{
    const w=work.get(r.work);
    return w && time(r)>=from && time(r)<until && r.kind==="event" && ["correcting","blocked"].includes(r.status)
      && !classified(diagnosisOf(r))?[issue(w)]:[];
  }));
  const links=new Map<string,Result>();
  const comparisons=m.receipts.filter(r=>r.action==="冻结独立对照口径" && r.at>=from && r.at<until).map(cost=>{
    const w=work.get(cost.work),problem=w?issue(w):"";
    if(!links.has(cost.work))links.set(cost.work,link(source,from,until,w,rows.get(cost.work)??[],
      problems.get(proofHash(problem)),calls.get(problem)??[],unclassified.has(problem)));
    const r=links.get(cost.work)!;
    return [proofHash([cost.id,cost.result]),r.reason,r.reason==="bound"?
      proofHash([r.sealId,r.method.seal,r.costId,r.cost.seal,r.cost.settledAt]):null,r.reason==="bound"?r.metrics:null] as const;
  });
  const candidates:{at:number;id:string;entry:Entry}[]=[];
  for(const [id,history] of rows){
    const w=work.get(id),first=history.find(r=>r.kind==="model" && r.trigger!=="intake");
    const mark=history.find(r=>r.action==="Register comparison before inference");
    const at=first?.at??mark?.at;
    if(!mark && (!first || !w || !autonomous(w)) || at==null || at<from)continue;
    let trial:Status;
    try{trial=trialStatus(m,w,history,source.original,until);}catch{trial={state:"invalid"};}
    const key=proofHash([id,first?.id,first?.at,mark?.id,mark?.result,trial.state,trial.group,trial.comparison]);
    const entry=bind(key,trial,links.get(id));
    candidates.push({id,at:w?.at??at,entry});
  }
  candidates.sort((a,b)=>a.at-b.at || compare(a.id,b.id));
  return {entries:candidates.map(c=>c.entry),requests,comparisons};
}

function currentDb(){
  const name=one(readdirSync(base).filter(f=>/^[a-f0-9-]{36}\.sqlite$/.test(f)));
  ensure(name);
  const file=join(base,name),stat=lstatSync(file);
  ensure(stat.isFile() && stat.nlink===1 && (!process.env.OMB_L4_AUDIT_DB || process.env.OMB_L4_AUDIT_DB===file));
  return file;
}

function files(source:AuditSource,from:number,until:number){
  const times=source.mandate.receipts.filter(r=>(r.kind==="model" || r.trigger==="scout") &&
    r.at<until && r.at+(r.elapsedMs??0)>=from);
  const month=new Date(times.reduce((a,r)=>Math.min(a,r.at),from));
  month.setUTCDate(1);month.setUTCHours(0,0,0,0);
  const records=[];
  while(month.getTime()<until){
    const path=join(base,"..","usage",month.toISOString().slice(0,7)+".jsonl");
    const stat=lstatSync(path,{bigint:true});
    ensure(stat.isFile() && stat.nlink===1n);
    records.push([stat.dev,stat.ino,stat.size,stat.ctimeNs]);
    month.setUTCMonth(month.getUTCMonth()+1);
  }
  return records;
}

export function localAudit(from:number,until:number){
  ensure([from,until].every(Number.isSafeInteger) && from>0 && from<until && until<=Date.now());
  const file=currentDb(),source=auditSource(file),m=source.mandate;
  ensure(m.domain==="investment" && file===join(base,m.id+".sqlite") && m.owner);
  const initial=files(source,from,until);
  const trials=auditTrials(m,source.original,from,until);
  const report=costAudit(source,from,until),{entries,requests,comparisons}=census(source,report,from,until);
  const registered=entries.filter(t=>t.group!==null);
  const cohorts=groupBy(registered,t=>t.group!);
  const matched=chronologicalPairs(entries.filter((t):t is Trial=>t.reason==="bound"));
  const candidates=entries.map(({key,status,group,reason,binding,metrics})=>({key,status,group,reason,binding,metrics}));
  const pairs=matched.map(([a,b])=>[a.key,b.key]).sort((a,b)=>compare(a[0],b[0]) || compare(a[1],b[1]));
  ensure(entries.length===trials.candidates && registered.length===trials.registered && cohorts.size===trials.groups &&
    new Set(entries.map(t=>t.key)).size===entries.length && proofHash(entries.map(t=>t.key).sort())===trials.digest);
  const groups=[...cohorts.keys()].sort().map(key=>groupProgress(cohorts.get(key)!));
  ensure(groups.reduce((n,r)=>n+r.pairs,0)===pairs.length);
  const reasons=Object.fromEntries([...groupBy(entries,t=>t.reason)].map(([reason,items])=>[reason,items.length]));
  const {all,correction,attention,retry,failed,auxiliary,scout,cache}=report.chain;
  const accounting={requests:all.requests,input:all.input,output:all.output,tokens:all.tokens,
    unknownUsage:all.unknownUsage,unknownTime:all.unknownTime,unknownCost:all.unknownCost,measuredMs:all.measuredMs,
    estimatedRequests:all.estimatedRequests,problems:report.summary.problems,judgments:report.summary.judgments,
    judged:report.summary.judged,verified:report.summary.effective,cachedInput:cache.cachedInput,denominator:cache.denominator};
  const tools=report.businessTools;
  const verified=report.results.filter(r=>r.outcome==="solved" || r.outcome==="verified_wait").map(r=>r.problem);
  ensure(verified.length===accounting.verified && Number.isSafeInteger(m.updated) &&
    tools.receipts===tools.active+tools.passive+tools.local && tools.active===tools.measured+tools.unmeasured);
  const total=(key:keyof Problem["stats"])=>report.results.reduce((n,p)=>n+p.stats[key],0);
  // An empty committed projection can lag live receipts. Matching two empty
  // reads does not prove uptime, delivery or a zero-cost business result.
  const latestCommitBeforeEnd=m.updated<until;
  const anyActivity=all.requests || tools.receipts || trials.candidates || report.summary.problems ||
    report.summary.judgments || m.receipts.some(r=>from<=r.at && r.at<until);
  const accounted=!latestCommitBeforeEnd && report.complete && all.requests>0 && !all.unknownUsage &&
    !all.unknownTime && !all.unknownCost && !tools.unmeasured && !tools.unverified &&
    !report.summary.crosses && !report.summary.unfinished;
  const windowStatus=!anyActivity && report.complete?"no_committed_activity":accounted?"accounted":"partial";
  const fullCostUsd=accounted?all.costUsd:null;
  const proof={schema:"t09-cohorts/1",version:source.version,committedAt:m.updated,from,until,trials,
    requestDigest:report.requestDigest,verifiedDigest:proofHash(verified.sort()),tools,
    completeGroups:completeGroups(groups,entries.length,accounted),
    candidates,pairs,comparisons,accounting,groups:groups.map(({results,...counts})=>counts)};
  const count=(state:Result["reason"])=>comparisons.filter(r=>r[1]===state).length;
  const noMethod=count("noMethod"),ambiguous=count("ambiguous");
  const coverage={total:comparisons.length,noMethod,ambiguous,singleMethod:comparisons.length-noMethod-ambiguous,
    unverified:count("unverified"),unsettled:count("unsettled"),incomplete:count("incomplete"),linked:count("bound")};
  ensure(coverage.singleMethod===coverage.unverified+coverage.unsettled+coverage.incomplete+coverage.linked);
  const summary={version:source.version,committedAt:new Date(m.updated).toISOString(),latestCommitBeforeEnd,windowStatus,
    comparisons:coverage,from:new Date(from).toISOString(),until:new Date(until).toISOString(),
    candidates:trials.candidates,unregistered:trials.unregistered,invalid:trials.invalid,registered:trials.registered,
    reasons,pairs:pairs.length,groups,unassigned:entries.length-registered.length,
    completeGroups:proof.completeGroups,
    costs:all,fullCostUsd,verifiedCostPerOutcomeUsd:fullCostUsd!=null && report.summary.perResult!=null &&
      report.summary.effective>0?fullCostUsd/report.summary.effective:null,
    financialGain:null,problems:report.summary,sourceGaps:report.integrity,tools,
    cache:{...cache,known:requests.filter(r=>r.cached!=null).length,unknown:requests.filter(r=>r.cached==null).length},
    activity:{correction:correction.requests,attention:attention.requests,retry:retry.requests,failed:failed.requests,
      auxiliary:auxiliary.requests,scout:scout.requests,memoryCalls:total("memoryCalls"),
      manual:total("manual"),duplicates:total("duplicateReads"),
      recurrences:total("recurrences"),sent:total("sent"),unconfirmed:total("unconfirmed"),repeated:total("repeated")}};
  function stable(){
    ensure(currentDb()===file && readCommittedMandate(file).head.version===source.version &&
      same(initial,files(source,from,until)));
  }
  stable();
  return {proof,summary,stable};
}

export function agree(local:unknown,peer:unknown){return same(local,peer);}

export function audit(from:number,until:number){
  const {proof,summary,stable}=localAudit(from,until);
  const result=execFileSync("/opt/openmausbot/quant/.venv/bin/python",["-I","-B",
    join(import.meta.dirname,"t09_cohorts.py"),"--proof",String(from),String(until)],{
    encoding:"utf8",timeout:180000,stdio:["ignore","pipe","pipe"],maxBuffer:16*1024*1024});
  stable();
  ensure(agree(proof,JSON.parse(result)));
  return {...summary,cohortsVerified:true};
}

if(import.meta.main){
  try{
    ensure(process.argv.length===4);
    console.log(JSON.stringify(audit(parseDate(process.argv[2]),parseDate(process.argv[3])),null,2));
  }catch{
    console.error("Cohort audit incomplete. Check both readers, sources, window and watermarks.");
    process.exitCode=1;
  }
}
