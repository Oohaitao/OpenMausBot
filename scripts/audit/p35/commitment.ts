import {fixedRoute} from "./fixed-route.ts";
// Development only. Execution, notification and business memory writers are not part of this path.
import {existsSync,writeFileSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import {z} from "zod";
import type {Opportunity} from "../../../shared/investment-opportunity.ts";
import {proofHash} from "../../../server/agency/independence.ts";
import {ideaSchema,makeCase,promptForIdeas,reviewIdeas} from "../../../server/agency/opportunities.ts";
import {requireProof as check} from "../p3/native.ts";
import {archive,read,windows,path} from "./partition.ts";
import {context,contextDigest,frame,memory,original,visible,type Frame} from "./context.ts";
import {append,digestFile,verifyRecovery} from "./run.ts";
import {standard} from "./decision.ts";
import {cold,freeze,openRound,sourceDigests} from "./blind-attempt.ts";

export const study="commitment-1",indices=[2,6,7,9,10,11];
const files=["commitment.ts","blind-attempt.ts","../../../server/agency/opportunities.ts",
  "../../../shared/investment-opportunity.ts","../../../server/agency/packet.ts","../../../server/agency/runner.ts",
  "protocol.json","partition.json","recovery.json","promotion.json"];
const product="CRYPTO/binance/PERPETUAL/BTCUSDT";
export const exam=z.strictObject({kind:z.literal("report"),outlook:z.enum(["up","down","neutral","uncertain"]),
  choice:z.enum(["none","opportunity"]),thesis:z.string().min(1),counter:z.string().min(1),
  opportunities:z.array(ideaSchema).max(1)});
export function prepare(namespace:string,f:Frame,lessons:Awaited<ReturnType<typeof memory>>,pending:Opportunity[]){
  const market=makeCase(product,f.bars,f.cutoff,900,18,44),ctx={namespace,markets:[market],pending};
  const task={question:[
    "Offline investment judgment, hypothetical precheck eligibility. No external action or trading. Use only the supplied facts and your previous frozen opportunity. No tools, accounts, notifications or business records.",
    "Decide what you would do with a flat normalized book over the next 15-45 minutes. Separate the investment decision from permission. The test answer replaces the live report format, use English only. There is no preferred action.",
    "Choose none only if no concrete setup and no pending idea. Otherwise choose opportunity. Supply concise quantitative reasons and disconfirming observations. Compare a feasible entry now with advance planning, information gained by delaying, net downside and remaining upside. Do not assume a fill.",
    "A waiting alternative is a benchmark, not an instruction to act. B entry is the worst acceptable price. Use the provided product exactly. For new or replacement terms use a listed deadline in seconds, 1-3 holding bars, and the stated exposure and risk budget. Optional gates absent if not used. No new id for a pending product."
  ].join(" "),evidence:visible(f),lessons:lessons.map(l=>l.lesson),budget:standard,
    deadlinesUTC:[1,2,3].map(n=>f.cutoff+900*n),opportunityReview:promptForIdeas(ctx)};
  return {ctx,task};
}
function register(){
  verifyRecovery();
  const {b}=original();
  const fixed={name:study,row:"P3.5-02",registered:new Date().toISOString(),files:sourceDigests(files),
    route:b.route,windows:indices.map(index=>windows[index]),
    scope:"Previously used development data. No holdout, no claim of independent performance. Three sequential investment judgments for each fixed window. No historical answer, later facts, external tools, conversation, position or outcome available. Same instructions, selected model, pre-cutoff lesson scope, feeds and hypothetical eligibility as diagnostic D2. Only this run's frozen obligations continue.",
    evaluation:"Report every choice, matched disposition, evidence for an expired, met or revised test, and price geometry at entry, close and stress. Rebuild every version and missing case. Pending IDs must each have exactly one successor or explicit terminal record. Flag local errors; omissions, malformed choices or missing replies cannot count as successful decisions. Compare with D2 after all slots seal. No activity or return target. Verify act, wait, abandon and prior hit handling with original decision and event replays if absent. Require full provenance, traceability and no silent loss. No credit for invented proposals, fills or results.",
    failures:"Single fresh session. Two identical retries at most for unusable transport, non-cold, multi-turn or invalid response form. No retries for business content. Record every cost and failure with no imputation. Keep unresolved obligations. A quota pause resumes the same route after reset. Unknown ticket, mismatched model or hash, reuse, tool access or disclosure stops collection. Never send after final seal."};
  writeFileSync(path(study+".json"),JSON.stringify(fixed,null,2)+"\n",{flag:"wx",flush:true});
}

export async function collect(send=false){
  const {start,end,fixed}=openRound(study,"P3.5-02",files,send);
  check(same(fixed.windows,indices.map(i=>windows[i])),"selection changed");
  const rows=[],sessions=new Set<string>(),protocol=read(path("protocol.json"));
  let after=start.at;
  for(const i of indices){
    const setup=Date.now(),{book,b,system}=(send?original():fixedRoute()),w=windows[i];
    const policy=context(book,w.steps[0]),lessons=await memory(book,w.steps[0]);
    const identity=contextDigest(policy,lessons);
    check(identity===protocol.contexts[i].hash&&same(fixed.route,b.route),"policy changed");
    let pending:Opportunity[]=[];
    const setupMs=Date.now()-setup;
    for(const [j,at] of w.steps.entries()){
      const before=Date.now(),f=frame(i,j),key=archive(study+"-"+w.id+"-"+j);
      const {ctx,task}=prepare(study+"-"+w.id,f,lessons,pending);
      const feedMs=Date.now()-before;
      if(send&&!existsSync(key+".clock"))append(key+".clock",{setupMs:j===0?setupMs:0,feedMs});
      const clock=read(key+".clock");
      const {value,input,attempts}=await cold(key,task,exam,system,b,sessions,send,after);
      const result=reviewIdeas(ctx,value?.opportunities),updated=result.rows;
      const issues=[...result.errors];
      if(value&&(value.choice==="none")!==(value.opportunities.length===0&&!pending.length))issues.push("inconsistent_choice");
      for(const r of updated){
        if(!r.terms||r.state==="closed"||r.issue)continue;
        const t=r.terms;
        if((r.version!==r.previousVersion&&!task.deadlinesUTC.includes(t.until))||t.holdBars>3||
          t.weight>standard.notionalCapFraction||r.pricing!.atEntry.riskOnEquityBps>standard.lossCapBps||
          Math.abs(t.stop-t.entry)/t.entry*10000<standard.minimumStopBps||
          Math.abs(t.target-t.entry)/t.entry*10000<standard.minimumTargetBps)issues.push("outside_study_terms");
      }
      const debts=pending.filter(old=>updated.filter(r=>r.id===old.id).length!==1);
      const content={id:w.id,j,at,clock,identity,frame:proofHash(f),input,attempts,
        answer:value?proofHash(value):null,prior:proofHash(pending),choices:proofHash(updated),issues};
      const seal=freeze(key,content,send);
      check(seal.at>=attempts.at(-1)!.end&&!debts.length,"time reversal or silent loss");
      after=seal.at;
      rows.push({...content,debts:debts.map(r=>r.id),seal:seal.digest,sealedAt:seal.at,
        outlook:value?.outlook??null,choice:value?.choice??null,
        result:updated.map(({id,version,previousVersion,decision,state,gate,firstHit,previousHit,pricing,previousPricing,
          reason,learn,invalidIf,repricing,issue,terms})=>({id,version,previousVersion,decision,state,gate,firstHit,previousHit,
          pricing,previousPricing,issue,terms,explanation:proofHash([reason,learn,invalidIf,repricing])}))});
      pending=updated.filter(r=>r.state!=="closed");
      if(send)console.log("sealed",rows.length,"of",indices.length*3,"attempts",attempts.length);
    }
  }
  const root=proofHash(rows.map(r=>r.seal));
  if(send)append(end,{root,sessions:sessions.size,at:Date.now()});
  const completed=read(end);
  check(completed.root===root&&completed.sessions===sessions.size&&completed.at>=after,"changed completed study");
  return {start,completed,registration:digestFile(path(study+".json")),rows};
}
if(import.meta.main){
  if(process.argv[2]==="--register")register();
  else if(process.argv[2]==="--registered-development")await collect(true);
  else if(process.argv[2]==="--audit"){
    const result=await collect();
    const file=path(study+"-results.json");
    if(existsSync(file))check(same(read(file),JSON.parse(JSON.stringify(result))),"results differ");
    else writeFileSync(file,JSON.stringify(result,null,2)+"\n",{flag:"wx"});
    console.log(result.completed);
  }else throw Error("no default action");
}
