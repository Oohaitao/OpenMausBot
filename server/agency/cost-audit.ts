import type { Observation, Receipt, Work } from "../../shared/agency.ts";
import { auditBusinessTools, groupBy } from "./business-tools.ts";
import type { AuditSource } from "./audit-source.ts";
import { autonomous, disjointTrials, proofHash } from "./independence.ts";
import { AnswerIssue, diagnosisOf } from "./correction.ts";
import { deliveryStatus, originalAnswer, verifiedDecision } from "./cost-proof.ts";
import { chainSpend, indexUsage, joinedRequests, lineage, requestSpend, type RequestRow } from "./request-accounting.ts";
import { frozenComparison, lossVersion, pairedLoss, stratum, type QualityCost } from "./quality-comparison.ts";

const started=(r:Receipt)=>(r as Receipt & {startedAtMs?:number}).startedAtMs??r.at;
const completed=(r:Receipt)=>started(r)+(r.elapsedMs??0);
const billed=(r:Receipt)=>r.kind==="model" || r.trigger==="scout";
const measured=(r:Receipt)=>billed(r) || r.kind==="tool" || r.kind==="message" || r.kind==="input" ||
  r.kind==="memory" || r.status==="blocked" || r.status==="silent" || r.action==="本人要求续做";

export function auditActivity(source:AuditSource,rows:Receipt[],calls:RequestRow[],missing:Set<string>){
  const tools=rows.filter(r=>r.kind==="tool"),memory=rows.filter(r=>r.kind==="memory");
  const invoked=tools.filter(r=>!["read","projected","reused"].includes(r.status));
  const reads=new Map<string,number>(),faults=new Set<string>();
  let duplicateReads=0,recurrences=0,unclassified=0;
  for(const row of invoked){
    if(!row.input || missing.has(row.input) || !["fields","evidence","discover","intelligence"].includes(row.action))continue;
    const snapshot=source.original<{snapshot?:string}>(row.input).snapshot;
    if(!snapshot)continue;
    const key=JSON.stringify([row.action,row.input,snapshot]);
    if((reads.get(key)??Infinity)<=row.at)duplicateReads++;
    if(row.status==="returned" && row.result && row.elapsedMs!=null)reads.set(key,completed(row));
  }
  for(const row of rows){
    if(row.kind!=="event" || !["correcting","blocked"].includes(row.status))continue;
    const diagnosis=diagnosisOf(row);
    const call=calls.find(x=>x.r.id===row.ref && x.w.id===row.work);
    let code=diagnosis?.code,field=diagnosis?.field;
    if(call?.main && diagnosis?.category==="reference"){
      try{originalAnswer(source,call.w,call.r);}
      catch(error){
        if(error instanceof AnswerIssue){code=error.code;field=error.field;}
        else{unclassified++;continue;}
      }
    }
    if(!code || code==="unknown" || code==="reference"){unclassified++;continue;}
    const key=JSON.stringify([code,field?.replace(/\[\d+\]/g,"[]")]);
    if(faults.has(key))recurrences++;
    faults.add(key);
  }
  const messages=rows.filter(r=>r.kind==="message");
  const deliveries=groupBy(messages,r=>JSON.stringify([r.work,r.ref??r.id,r.action]));
  const status=[...deliveries.values()].map(deliveryStatus);
  return {toolReceipts:tools.length,invocations:invoked.length,meteredInvocations:invoked.filter(r=>r.elapsedMs!=null).length,
    toolMs:invoked.reduce((t,r)=>t+(r.elapsedMs??0),0),unknownToolTime:invoked.filter(r=>r.elapsedMs==null).length,
    toolFailures:invoked.filter(r=>!["returned","received","done","restored"].includes(r.status)).length,
    opened:tools.filter(r=>r.status==="read").length,reused:tools.filter(r=>r.status==="reused").length,
    memoryReceipts:memory.length,memoryCalls:memory.filter(r=>["read","indexed","recalled"].includes(r.status)).length,
    duplicateReads,recurrences,unclassified,blocks:rows.filter(r=>r.kind==="event" && r.status==="blocked").length,
    manual:rows.filter(r=>r.kind==="input" || r.action==="本人要求续做").length,
    sent:status.filter(s=>s==="sent").length,unconfirmed:status.filter(s=>s==="unconfirmed").length,
    repeated:status.filter(s=>s==="duplicate").length};
}

type FrozenCost=QualityCost & {freeze:{digest:string}};
function pairChronologically(candidates:FrozenCost[]){
  const waiting:FrozenCost[]=[],pairs=[];
  for(const b of candidates.toSorted((x,y)=>x.freeze.task.started-y.freeze.task.started)){
    const index=waiting.findIndex(a=>pairedLoss(a,b)!=null);
    if(index<0)waiting.push(b);
    else {
      const a=waiting.splice(index,1)[0];
      pairs.push({...pairedLoss(a,b)!,first:a.freeze.report,second:b.freeze.report,
        tasks:proofHash([a.freeze.task.work,a.freeze.view,b.freeze.task.work,b.freeze.view]),
        firstFreeze:a.freeze.digest,secondFreeze:b.freeze.digest});
    }
  }
  const independent=new Set(candidates.map(c=>c.freeze.group)).size===1 &&
    disjointTrials(candidates.map(({freeze:f})=>({identity:f.task,input:f.input,start:f.from,end:f.until,at:f.at})));
  return {policy:lossVersion,candidates:candidates.length,unpaired:waiting.length,independent,pairs,
    comparisonDigest:proofHash(candidates.map(c=>c.freeze.digest).sort())};
}

type Problem={calls:RequestRow[];receipts:Receipt[];all:Receipt[];members:Work[]};
type Result={problem:string;group?:string;works:number;judgments:number;verified:number;observed:boolean;silent:number;citations:number[];
  outcome:string;unfinished:boolean;crosses:boolean;spanMs:number|null;spend:ReturnType<typeof requestSpend>;
  stats:ReturnType<typeof auditActivity>;blockedTokens:number;terminalBlockedTokens:number;postBlockTokens:number;};

// Compare provider attribution per request. Use binary64 for prices so that
// Python and JS need not agree on decimal/exponent spelling.
function requestDigest(mandate:string,rows:RequestRow[]){
  const amount=(usd:number|null)=>{
    if(usd==null)return null;
    const bytes=Buffer.alloc(8);
    bytes.writeDoubleBE(usd);
    return bytes.toString("hex");
  };
  return proofHash(rows.map(c=>proofHash([mandate,c.r.id,c.r.work,c.r.request,c.r.source,c.r.model?.instanceId,
    c.sample?.turnId,c.sample?.actualModel??c.r.actualModel,c.owner.id,c.origin.id,c.w.revision,c.start,c.end,
    c.input,c.output,c.cached,c.ok,c.main,c.correction,c.attention,c.scout,c.elapsed,amount(c.costUsd),amount(c.estimate)])).sort());
}

export function costAudit(source:AuditSource,from:number,until:number){
  const m=source.mandate,{issue,work,root}=lineage(m);
  const usage=source.usageWindow(from,until),index=indexUsage([...usage.rows,...usage.boundary]);
  const {rows,...links}=joinedRequests(m,from,until,index);
  const integrity={...links,usageDuplicates:index.duplicates,conflicts:index.conflicts,invalidUsage:usage.invalid,
    missingMonths:usage.missingMonths,missingOriginals:0,unverified:0};
  const window=(t:number)=>t>=from && t<until;
  const views=m.views.filter(v=>window(v.at) && !v.withdrawn && !v.scenario && !work.get(v.work)?.revisit);
  const calls=groupBy(rows,r=>r.issue);
  const billedIds=new Set(rows.map(c=>c.r.id));
  const problems=new Map<string,Problem>();
  for(const w of m.work){
    const key=issue(w);
    const group:Problem=problems.get(key)??{calls:calls.get(key)??[],receipts:[],all:[],members:[]};
    group.members.push(w);
    problems.set(key,group);
  }
  const firstBlock=new Map<string,number>();
  const checked=new Set<string>(),missing=new Set<string>();
  for(const r of m.receipts){
    const w=work.get(r.work);
    if(!w)continue;
    const group=problems.get(issue(w))!;
    group.all.push(r);
    if(r.kind==="event" && r.status==="blocked" && r.at<until){
      const owner=root(w,false).id;
      firstBlock.set(owner,Math.min(r.at,firstBlock.get(owner)??Infinity));
    }
    if(!(billed(r)?billedIds.has(r.id):window(completed(r))))continue;
    group.receipts.push(r);
    for(const hash of [r.input,r.result]){
      if(!hash || checked.has(hash) || missing.has(hash))continue;
      try{source.original(hash);checked.add(hash);}catch{missing.add(hash);}
    }
  }
  integrity.missingOriginals=missing.size;
  const samples:FrozenCost[]=[],results:Result[]=[];
  for(const [problem,{calls,receipts,all,members}] of problems){
    if(!calls.length && !receipts.some(r=>measured(r) && r.kind!=="memory"))continue;
    const spend=requestSpend(calls);
    const blocked=calls.filter(c=>firstBlock.has(c.owner.id));
    const blockedTokens=requestSpend(blocked).tokens;
    const terminalBlockedTokens=requestSpend(blocked.filter(c=>c.owner.state==="blocked")).tokens;
    const postBlockTokens=requestSpend(blocked.filter(c=>c.start>=firstBlock.get(c.owner.id)!)).tokens;
    const owners=members.filter(w=>!w.parent && all.some(r=>r.work===w.id && measured(r)));
    const tasks=new Set(owners.map(w=>w.id));
    const judgments=views.filter(v=>tasks.has(v.work));
    const other=all.filter(r=>measured(r) && !billed(r));
    const starts=[...calls.map(c=>c.start),...other.map(started)];
    const ends=[...calls.map(c=>c.end),...other.map(completed)];
    // Revising a mandate cancels old blocked work, overwriting its finished
    // timestamp. Only a linked, completed investigation can close that gap.
    // Billed or measured activity outside the window still counts below.
    const investigated=(w:Work)=>w.state==="cancelled" && receipts.some(link=>{
      if(link.kind!=="event" || link.status!=="attention" || !link.ref)return false;
      const blocked=receipts.find(r=>r.id===link.ref && r.work===w.id && r.kind==="event" && r.status==="blocked");
      const review=work.get(link.work);
      return !!blocked && blocked.at<=link.at && !!review && review.trigger==="attention" &&
        review.revision===w.revision && review.state==="done" && review.finished!=null && review.finished<until &&
        judgments.some(v=>v.work===review.id && v.revision===w.revision && link.at<=v.at && v.at<=review.finished! &&
          receipts.some(r=>r.kind==="event" && r.status==="recorded" && r.work===review.id && r.ref===v.id && r.at>=v.at));
    });
    const crosses=all.some(r=>billed(r) && !billedIds.has(r.id)) ||
      starts.some(t=>t<from) || ends.some(t=>t>=until) || owners.some(w=>w.finished!=null && w.finished>=until && !investigated(w));
    const unfinished=members.some(w=>["ready","waiting","running","unknown"].includes(w.state) &&
      all.some(r=>r.work===w.id && measured(r) && r.at<until)) || receipts.some(r=>r.status==="requested" || r.status==="unknown");
    const spanMs=ends.length && !crosses && !unfinished?Math.max(...ends)-Math.min(...starts):null;
    const stats=auditActivity(source,receipts,calls,missing);
    const unlinked=calls.some(c=>c.attention && c.owner.id===c.origin.id || !!c.w.parent && c.owner.id===c.w.id);
    const invalid=!!(stats.unconfirmed || stats.repeated || crosses || unfinished || unlinked || calls.some(c=>c.unknown) ||
      receipts.some(r=>r.input && missing.has(r.input) || r.result && missing.has(r.result)));
    const checks=judgments.flatMap(v=>{
      const w=work.get(v.work)!;
      try{
        const valid=verifiedDecision(source,w,v,receipts,until);
        if(valid)return [{w,v,...valid}];
      }catch{
        integrity.unverified++;
      }
      return [];
    });
    const success=checks.find(c=>c.outcome==="solved")??checks.find(c=>c.outcome==="verified_wait");
    const unresolved=invalid || checks.length!==judgments.length || checks.some(c=>c.outcome==="unresolved");
    const outcome=unresolved?"unresolved":checks.some(c=>c.outcome==="pending")?"pending":success?.outcome??"unresolved";
    const origin=calls[0]?.origin;
    let group:string|undefined;
    if(origin?.snapshot){
      try{
        const obs=source.original<Observation>(origin.snapshot);
        group=stratum(m,origin,calls.filter(c=>c.main).map(c=>c.r),obs);
      }catch{integrity.unverified++;}
    }
    if(!invalid && success && checks.length===1 && judgments.length===1 && owners.length===1 && success.w===origin){
      const {w,v,observation,settledAt,freshCounterexample}=success;
      try{
        const freeze=frozenComparison(m,w,v,observation,source.original);
        if(freeze && freeze.at>=from && freeze.at<until && settledAt)samples.push({freeze,settledAt,freshCounterexample,tokens:spend.unknownUsage?null:spend.tokens,
          usd:spend.costUsd,elapsedMs:spanMs,tools:stats.invocations,memoryCalls:stats.memoryCalls,
          failures:calls.filter(r=>!r.ok).length+stats.toolFailures,manual:stats.manual,duplicates:stats.duplicateReads,
          recurrences:stats.recurrences,quality:!stats.unclassified && !stats.unknownToolTime && !spend.unknownTime &&
            !stats.blocks && !v.corrections?.some(c=>c.at*1000<until && c.effect!=="same")});
      }catch{integrity.unverified++;}
    }
    const observed=(outcome==="verified_wait" || outcome==="solved") && !!origin && autonomous(origin) &&
      !stats.manual && checks.every(({v})=>v.risk?.modeState?.restricted===true &&
        v.risk.modeState.eligible===false && !v.corrections?.some(c=>c.effect!=="same" && c.at*1000<until));
    results.push({problem:proofHash(problem),group,works:owners.length,judgments:judgments.length,verified:checks.length,observed,silent:checks.filter(c=>c.silent).length,
      citations:checks.map(c=>c.citations),outcome,unfinished,crosses,spanMs,spend,stats,blockedTokens,terminalBlockedTokens,postBlockTokens});
  }
  const complete=!integrity.invalid && !integrity.ambiguous && !integrity.orphans && !integrity.conflicts &&
    !integrity.invalidUsage && !integrity.missingMonths.length && !integrity.missingOriginals && !integrity.unverified &&
    !integrity.unmatched && !integrity.incomplete;
  function summary(set:typeof results){
    const total=set.reduce((s,r)=>s+r.spend.tokens,0);
    const count=(key:string)=>set.filter(r=>r.outcome===key).length;
    const solved=count("solved"),waiting=count("verified_wait"),effective=solved+waiting;
    const judgments=set.reduce((n,r)=>n+r.judgments,0),judged=set.filter(r=>r.judgments>0).length;
    const unknown=set.reduce((s,r)=>s+r.spend.unknownUsage,0);
    const incomplete=set.filter(r=>r.unfinished).length;
    const crosses=set.filter(r=>r.crosses).length;
    return {problems:set.length,judgments,judged,solved,waiting,effective,unresolved:count("unresolved"),pending:count("pending"),
      unfinished:incomplete,crosses,total,unknown,
      perResult:complete && !unknown && !crosses && !incomplete && effective && judged===effective?total/effective:null};
  }
  const strata=[...groupBy(results,r=>r.group)].map(([group,set])=>({group,...summary(set)}));
  return {from,until,integrity,complete,requestDigest:requestDigest(m.id,rows),
    businessTools:auditBusinessTools(source,from,until),drills:usage.drillsSpent,checked:checked.size,chain:chainSpend(rows),results,strata,
    summary:{...summary(results),judgments:views.length},
    comparison:pairChronologically(complete?samples:[])};
}

export type CostAuditReport=ReturnType<typeof costAudit>;
