// Secondary descriptive checks requested during collection. No selections are changed.
import {writeFileSync} from "node:fs";
import {requireProof as check} from "../p3/native.ts";
import {type RecordRow,rollup} from "./receipts.ts";
import {arms,path,read,type Arm} from "./partition.ts";
import type {makeResults} from "./results.ts";
import {counts} from "./diagnostic.ts";

const sum=(ns:number[])=>ns.reduce((s,v)=>s+v,0);
function center(values:number[]){
  if(!values.length)return null;
  const s=[...values].sort((a,b)=>a-b);
  return {min:s[0],median:(s[Math.floor(s.length/2)]+s[Math.floor((s.length-1)/2)])/2,
    mean:Math.round(sum(s)/s.length),max:s.at(-1)!};
}
type Results=Awaited<ReturnType<typeof makeResults>>;
const cached=(x:RecordRow["attempts"][number])=>(x.usage?.cachedInput??0)>0;
function subset(records:RecordRow[]){
  const attempts=records.flatMap(r=>r.attempts),accepted=attempts.filter(a=>!a.error);
  const first=records.map(r=>r.attempts[0]);
  return {slots:records.length,firstCaches:first.filter(cached).length,
    accepted:accepted.length,missing:records.length-accepted.length,
    retries:attempts.length-records.length,retriedSlots:records.filter(r=>r.attempts.length>1).length};
}
export function efficiency(records:RecordRow[]){
  const attempts=records.flatMap(r=>r.attempts),accepted=attempts.filter(a=>!a.error);
  const cold=accepted.flatMap(a=>a.usage?[a.usage.input]:[]);
  const all=rollup(attempts),cache=attempts.filter(cached);
  const diffs=records.flatMap(r=>{
    const last=r.attempts.at(-1)!;
    if(last.error||!last.usage)return [];
    return r.attempts.filter(cached).map(x=>Math.abs(x.usage!.cachedInput!-last.usage!.input));
  });
  return {...subset(records),calls:attempts.length,reportedCacheReads:cache.length,
    cacheWithMultipleTurns:cache.filter(x=>(x.turns??0)>1).length,
    noExplicitCacheCount:accepted.filter(a=>a.usage?.cachedInput==null).length,
    differenceToAcceptedInputInSameSlot:center(diffs),acceptedInputTokens:center(cold),
    acceptedTimeMs:center(accepted.map(a=>a.end-a.start)),
    amortizedModelMs:accepted.length?Math.round(all.modelMs/accepted.length):null,
    byStep:[0,1,2].map(j=>subset(records.filter(r=>Math.floor((r.slot-1)%9/3)===j))),
    byPresentationOrder:[0,1,2].map(k=>subset(records.filter(r=>(r.slot-1)%3===k)))};
}

function matched(r:Results,set:readonly Arm[],rule:"paired"|"unbroken"|"firstAttempt"|"initial"){
  const episodes=r.episodes.flatMap(e=>[0,1,2].flatMap(j=>{
    const turns=e.decisions;
    if(rule==="initial"&&j!==0)return [];
    const ok=set.every(a=>turns[a][j]&&(rule==="paired"||turns[a].slice(0,j+1).every(Boolean))
      &&(rule!=="firstAttempt"||r.records.filter(row=>row.id===e.id&&row.arm===a&&row.at<=e.at+j*900)
        .every(row=>row.attempts.length===1)));
    if(!ok)return [];
    return [{eligible:e.eligible,support:e.comparisons[j]?.permissionSupport,choices:set.map(a=>turns[a][j]!)}];
  }));
  return {pairs:episodes.length,blocked:episodes.filter(x=>!x.eligible).length,
    permissionSupport:set.includes("D0")&&set.includes("D1")?episodes.filter(x=>x.support).length:null,
    choices:Object.fromEntries(set.map((a,i)=>{
      const v=episodes.map(x=>x.choices[i]);
      return [a,{actions:counts(v.map(x=>x.action)),validImmediate:v.filter(x=>x.validImmediate).length,
        ideas:counts(v.map(x=>x.idea)),plans:v.filter(x=>x.setup&&["new","replace"].includes(x.setup.instruction)
          &&x.errors.length===0).length}];
    }))};
}
export function sensitivity(r:Results){
  const blocked=r.episodes.filter(e=>!e.eligible).flatMap(e=>[0,1,2].map(j=>[e.decisions.D0[j],e.decisions.D1[j]]));
  const maxAdditional=blocked.filter(([a,b])=>(!a||!b)&&(!a||a.action==="wait")&&(!b||b.validImmediate)).length;
  const contrasts={permission:["D0","D1"],planning:["D1","D2"],all:arms} as const;
  return {scope:"Secondary sensitivity only. FirstAttempt requires no missing or retried prior choices in these arms. "
    +"Same-slot cache size differences compare lengths, not content. No rejected answer is read.",
    efficiency:efficiency(r.records),byArm:Object.fromEntries(arms.map(a=>[a,efficiency(r.records.filter(x=>x.arm===a))])),
    permission:{blocked:blocked.length,observed:r.report.comparison.blocked.all.permissionSupport,maxAdditional},
    contrasts:Object.fromEntries(Object.entries(contrasts).map(([k,set])=>[k,
      Object.fromEntries((["paired","unbroken","initial","firstAttempt"] as const).map(rule=>[rule,matched(r,set,rule)]))]))};
}
if(import.meta.main){
  const r=read(path("results.json")) as Results;
  check(r.records.length===108&&r.episodes.length===12&&r.batch.finish.root,"require full batch");
  writeFileSync(path("sensitivity.json"),JSON.stringify(sensitivity(r),null,2)+"\n",{flag:"wx",flush:true});
}
