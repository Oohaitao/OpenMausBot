import type { Mandate, Receipt, Work } from "../../shared/agency.ts";
import { diagnosisOf } from "./correction.ts";
import { chainSpend, indexUsage, joinedRequests, lineage, type UsageSample, type RequestRow } from "./request-accounting.ts";
export { requestKey, type UsageSample } from "./request-accounting.ts";

function amount(){
  return {requests:0,input:0,output:0,tokens:0,elapsedMs:0};
}
type Amount=ReturnType<typeof amount>;
function add(total:Amount,input:number,output:number,elapsed:number){
  total.requests++;
  total.input+=input;
  total.output+=output;
  total.tokens+=input+output;
  total.elapsedMs+=elapsed;
}

function unit(){
  return {...amount(),attempts:0,failures:0,unknownUsage:0,judgments:0,withEvidence:0,counterexamples:0,
    waiting:0,unresolved:0,progress:0,solved:0,blocked:0,manual:0,started:Infinity,finished:0};
}

type Trace={outcome:"bypass"|"idle"|"quiet"|"escalate"|"error";reason:string};
type Group=ReturnType<typeof unit> & {mandate:string;revision:number;id:string};
const increment=(map:Record<string,number>,key:string)=>{map[key]=(map[key]??0)+1;};

// A window selects completed requests. A later cancellation cannot remove a historical block.
export function accounting(list:Mandate[],from=-Infinity,until=Infinity,usage?:Iterable<UsageSample>){
  const within=(ms:number)=>ms>=from && ms<until;
  const usageIndex=indexUsage(usage);
  const measuredCalls:RequestRow[]=[];
  let duplicates=0,invalid=0,ambiguous=0,orphans=0;
  const seen=new Set<string>(),works=new Map<string,Group>(),issues=new Map<string,Group>();
  const cells={business:amount(),correction:amount(),attention:amount(),attentionCorrection:amount()};
  const total=amount(),cli=amount(),failed=amount(),overlapUnion=amount(),auxiliary=amount();
  const triage={scans:0,applicable:0,bypass:0,idle:0,quiet:0,escalate:0,error:0,reasons:{} as Record<string,number>,
    scout:amount(),scoutUnknown:0,escalatedChief:amount(),directChief:amount()};
  const blockedBy:Record<string,number>={};
  let corrections=0,cacheReports=0,cachedInput=0,unknownCost=0,failures=0,unknownUsage=0,incomplete=0,unmatched=0;
  let manual=0,judgments=0,blocked=0,withEvidence=0,unfinished=0;
  for(const m of list){
    const {work,root}=lineage(m);
    const traces=new Map<string,Trace>();
    const groups=(w:Work)=>{
      const owner=root(w,false),origin=root(owner,true);
      const get=(table:Map<string,Group>,id:string)=>{
        const key=JSON.stringify([m.id,owner.revision,id]);
        let entry=table.get(key);
        if(!entry){
          entry={...unit(),mandate:m.id,revision:owner.revision,id};
          table.set(key,entry);
        }
        return entry;
      };
      return [get(works,owner.id),get(issues,origin.question??origin.id)];
    };
    for(const row of m.receipts){
      const trace=(row as Receipt & {triage?:Trace}).triage;
      if(!trace || row.trigger!=="triage" || traces.has(row.work))continue;
      traces.set(row.work,trace);
      if(!within(row.at))continue;
      triage.scans++;triage[trace.outcome]++;
      if(trace.outcome!=="bypass")triage.applicable++;
      increment(triage.reasons,trace.reason);
    }
    for(const row of m.receipts){
      const w=work.get(row.work);
      if(!w)continue;
      if(row.kind==="event" && within(row.at)){
        if(row.status==="blocked" && (!row.ref || !work.has(row.ref))){
          blocked++;increment(blockedBy,diagnosisOf(row)?.code??"unclassified");
          for(const g of groups(w))g.blocked++;
        }
        if(row.action==="本人要求续做"){
          manual++;
          for(const g of groups(w))g.manual++;
        }
      }
    }
    const joined=joinedRequests(m,from,until,usageIndex,seen);
    incomplete+=joined.incomplete;
    unmatched+=joined.unmatched;
    invalid+=joined.invalid;
    duplicates+=joined.duplicates;
    ambiguous+=joined.ambiguous;
    orphans+=joined.orphans;
    for(const call of joined.rows){
      measuredCalls.push(call);
      const {r:row,w,owner,ok,end:finished,scout,input,output,cached}=call;
      const elapsed=call.elapsed??0;
      const pair=groups(owner);
      for(const g of pair){
        g.attempts++;
        g.started=Math.min(g.started,row.at);g.finished=Math.max(g.finished,finished);
        if(!ok && !call.unknown)g.failures++;
      }
      if(!ok && !call.unknown)failures++;
      if(input==null || output==null){
        unknownUsage++;
        if(scout)triage.scoutUnknown++;
        for(const g of pair)g.unknownUsage++;
        continue;
      }
      const charge=(target:Amount)=>add(target,input,output,elapsed);
      for(const g of pair)charge(g);
      if(scout){charge(triage.scout);continue;}
      if(row.source==="cli"){charge(cli);continue;}
      if(w.stage || row.trigger==="intake"){charge(auxiliary);continue;}
      if(call.unknown)continue;
      if(!ok){charge(failed);continue;}
      const {correction:isCorrection,attention}=call;
      if(isCorrection)corrections++;
      charge(cells[attention?(isCorrection?"attentionCorrection":"attention"):(isCorrection?"correction":"business")]);
      if(isCorrection || attention)charge(overlapUnion);
      charge(total);
      if(cached!=null){cacheReports++;cachedInput+=cached;}
      if(call.costUsd==null)unknownCost++;
      const trace=traces.get(owner.id);
      if(trace?.outcome==="bypass")charge(triage.directChief);
      if(trace?.outcome==="escalate" || trace?.outcome==="error")charge(triage.escalatedChief);
    }
    const answered=new Set(m.questions.filter(q=>q.answer && q.state==="answered" && !q.mergedInto &&
      q.reason?.trim() && q.refs?.length).map(q=>q.answer));
    const changed=new Set(m.topicHistory?.map(t=>t.work));
    const delivered=new Set(m.work.filter(t=>t.parent && t.state==="done" && t.artifact).map(t=>t.id));
    for(const v of m.views){
      const w=work.get(v.work);
      if(!w || w.revisit || v.withdrawn || v.scenario || !within(v.at))continue;
      judgments++;
      if(v.uses.length)withEvidence++;
      for(const g of groups(w)){
        g.judgments++;
        if(v.uses.length)g.withEvidence++;
        if(v.counter?.trim())g.counterexamples++;
        if(v.action==="unresolved" || !v.uses.length)g.unresolved++;
        else if(v.action==="wait" && v.next?.kind!=="none" && v.next?.reason?.trim())g.waiting++;
        else if(answered.has(v.id))g.solved++;
        else if(changed.has(v.work) || v.uses.some(u=>delivered.has(u.ref)))g.progress++;
      }
    }
    for(const w of m.work)if(!w.stage && ["ready","running","waiting"].includes(w.state) &&
      works.get(JSON.stringify([m.id,w.revision,w.id]))?.attempts)unfinished++;
  }
  const present=(g:Group)=>({...g,started:g.attempts?g.started:null,finished:g.attempts?g.finished:null,
    spanMs:g.attempts?Math.max(0,g.finished-g.started):null});
  const measured=[...works.values()].filter(g=>g.attempts);
  const judged=measured.filter(g=>g.judgments).length;
  return {chain:chainSpend(measuredCalls),integrity:{duplicates,invalid,ambiguous,orphans,usageDuplicates:usageIndex.duplicates,conflicts:usageIndex.conflicts},
    total,cells,corrections,overlapUnion,cli,failed,auxiliary,cacheReports,cachedInput,unknownCost,
    works:measured.length,judged,judgments,withEvidence,blocked,blockedBy,manual,failures,unknownUsage,
    incomplete,unfinished,unmatched,perJudgment:judged && !unknownUsage?Math.round(total.tokens/judged):null,
    triage:{...triage,applicability:triage.scans?triage.applicable/triage.scans:null},
    byWork:[...works.values()].map(present),byProblem:[...issues.values()].map(present)};
}
