import {fixedRoute} from "./fixed-route.ts";
// A distinct development probe of early choice. No supplementation of earlier answers.
import {existsSync,writeFileSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import type {Opportunity} from "../../../shared/investment-opportunity.ts";
import {proofHash} from "../../../server/agency/independence.ts";
import {reviewIdeas} from "../../../server/agency/opportunities.ts";
import {requireProof as check} from "../p3/native.ts";
import {archive,read,windows,path} from "./partition.ts";
import {context,contextDigest,frame,memory,original,type Frame} from "./context.ts";
import {append,verifyRecovery} from "./run.ts";
import {standard} from "./decision.ts";
import {exam,prepare} from "./commitment.ts";
import {cold,freeze,openRound,sourceDigests} from "./blind-attempt.ts";

export const roundName="alternatives-1",selection=[1,4,5,8];
const files=["alternatives.ts","commitment.ts","commitment-1.json","commitment-1-results.json","blind-attempt.ts",
  "../../../server/agency/opportunities.ts","../../../shared/investment-opportunity.ts","protocol.json",
  "partition.json","recovery.json","promotion.json"];
const selected=selection.map(i=>({window:windows[i].id,steps:windows[i].steps.slice(0,2)}));
export function tradeoff(f:Frame){
  const close=f.bars.at(-1)!.c,stopBps=standard.minimumStopBps;
  return {close,breakEvenAtEqualOdds:[18,44].map(costBps=>{
    const requiredGrossBps=stopBps+2*costBps;
    return {costBps,stopBps,requiredGrossBps,up:close*(1+requiredGrossBps/10000),down:close*(1-requiredGrossBps/10000)};
  }),interpretation:"Arithmetic sensitivity at the minimum stop only. Not a probability estimate, target, signal or minimum reward/risk policy. Pick your own terms or pass."};
}
function register(){
  verifyRecovery();
  const {b}=original();
  const fixed={name:roundName,row:"P3.5-02",registered:new Date().toISOString(),files:sourceDigests(files),
    route:b.route,selected,
    contrast:"Additional development only. Four already-seen D2 episodes distinct from commitment-1. Never fill a gap or combine these denominators. First two decisions only, separated by one close. Same frozen normalized investment mandate, lead, single cold route, facts and lesson scope as commitment-1. Show symmetric break-even arithmetic. Shorten descriptive fields. Test whether acting or preparing early versus waiting adds information before an irreversible move. No answer specified. No historical reply, tools or fills.",
    check:"Keep every slot. For every prior ID require exactly one successor or an explicit unresolved/expiry record. Recheck terms and old gate. Mark failed attempts and missing decisions separately. No implicit replacement or silent drop. Compare cost of closing the information gap with remaining target, loss and exposure where present. No earnings or learning claim. No minimum activity. Development evidence only.",
    stop:"Separate fresh session each request. At most two identical retries for unusable transport or form. Require single turn with no reported cache. Never retry a substantive choice. No resend on unknown ticket, no changing route on quota. Stop on leakage, tool use, duplicate session or signature mismatch. Eight positions then stop."};
  writeFileSync(path(roundName+".json"),JSON.stringify(fixed,null,2)+"\n",{flag:"wx",flush:true});
}
export async function run(send:boolean){
  const {start,end,fixed}=openRound(roundName,"P3.5-02",files,send);
  check(same(fixed.selected,selected),"selection drift");
  const sessions=new Set<string>(),rows=[],protocol=read(path("protocol.json"));
  let after=start.at;
  for(const i of selection){
    const w=windows[i],setup=Date.now(),{book,b,system}=(send?original():fixedRoute());
    const lessons=await memory(book,w.steps[0]),identity=contextDigest(context(book,w.steps[0]),lessons);
    check(identity===protocol.contexts[i].hash&&same(fixed.route,b.route),"selection changed");
    const setupMs=Date.now()-setup;
    let pending:Opportunity[]=[];
    for(const [j,at] of w.steps.slice(0,2).entries()){
      const before=Date.now(),f=frame(i,j),key=archive(roundName+"-"+w.id+"-"+j);
      const {ctx,task}=prepare(roundName+"-"+w.id,f,lessons,pending);
      const data={...task,sensitivity:tradeoff(f),question:[
        "Offline lead judgment using only these facts. No external tools, execution or notification. Answer in concise English with the test form in place of the live report. Assume hypothetical precheck eligibility on a flat normalized book for 15-45 minutes. No preferred decision.",
        "Distinguish a feasible immediate idea, preparation before confirmation, and a later decision. Does waiting improve the evidence enough to justify losing price? Compare costs. The benchmark is never sent. Distinguish voluntarily passing on a still-possible idea (abandon) from a failed premise (invalidate).",
        "Choice none requires no open id or specific idea. Otherwise choice opportunity. Use exact product id. For any new terms use one listed deadline in UTC seconds and 1-3 holding bars. Keep each text field within one short sentence with key numbers. No essay."
      ].join(" ")};
      if(send&&!existsSync(key+".clock"))append(key+".clock",{setupMs:j===0?setupMs:0,feedMs:Date.now()-before});
      const clock=read(key+".clock"),{value,input,attempts}=await cold(key,data,exam,system,b,sessions,send,after);
      const {rows:reviewed,errors}=reviewIdeas(ctx,value?.opportunities);
      check(pending.every(p=>reviewed.filter(r=>r.id===p.id).length===1),"silent loss");
      if(value&&(value.choice==="none")!==(value.opportunities.length===0&&!pending.length))errors.push("inconsistent_choice");
      for(const r of reviewed){
        const t=r.terms;
        if(!t||r.state==="closed"||r.issue)continue;
        if((r.version!==r.previousVersion&&!task.deadlinesUTC.includes(t.until))||t.holdBars>3||
          t.weight>standard.notionalCapFraction||r.pricing!.atEntry.riskOnEquityBps>standard.lossCapBps||
          Math.abs(t.stop-t.entry)/t.entry*10000<standard.minimumStopBps||
          Math.abs(t.target-t.entry)/t.entry*10000<standard.minimumTargetBps)errors.push("outside_study_terms");
      }
      const content={id:w.id,j,at,clock,identity,frame:proofHash(f),input,attempts,answer:value?proofHash(value):null,
        prior:proofHash(pending),choices:proofHash(reviewed),errors};
      const seal=freeze(key,content,send);
      check(seal.at>=attempts.at(-1)!.end,"late attempt");
      rows.push({...content,seal:seal.digest,sealedAt:seal.at,choice:value?.choice??null,
        result:reviewed.map(({namespace:_,reason,learn,invalidIf,repricing,...r})=>({...r,
          explanation:proofHash([reason,learn,invalidIf,repricing])}))});
      after=seal.at;
      pending=reviewed.filter(r=>r.state!=="closed");
      if(send)console.log("sealed",rows.length,"of 8",attempts.length);
    }
  }
  const root=proofHash(rows.map(r=>r.seal));
  if(send)append(end,{root,sessions:sessions.size,at:Date.now()});
  const completed=read(end);
  check(completed.root===root&&completed.sessions===sessions.size&&completed.at>=after,"round changed");
  return {start,completed,rows};
}
if(import.meta.main){
  if(process.argv[2]==="--register")register();
  else if(process.argv[2]==="--registered-development")await run(true);
  else if(process.argv[2]==="--audit"){
    const result=await run(false),file=path(roundName+"-results.json");
    if(existsSync(file))check(same(read(file),JSON.parse(JSON.stringify(result))),"changed result");
    else writeFileSync(file,JSON.stringify(result,null,2)+"\n",{flag:"wx"});
    console.log(result.completed);
  }else throw Error("explicit mode required");
}
