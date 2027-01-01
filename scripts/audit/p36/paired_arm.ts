/** The reference and the final choice have disjoint receipt streams. */
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,local,read,root,sha,store,privateFolder} from "./site.ts";
import type {Budget} from "./receipt.ts";
import {type Lesson,parseReview} from "./learning_protocol.ts";
import {transferable} from "./learning_pair_protocol.ts";
import {startTrade,trade} from "./learning_run.ts";
import {answer,analysisOf,facts,stagePacket,referenceGuide,finalGuide} from "./paired_decision.ts";
import {guardedDialog} from "./paired_dialog.ts";
import {type Arm,checkOpen,committed} from "./prospective.ts";
import {readdirSync} from "node:fs";

export function sourceLesson(source:string,start:number){
  ensure(["formation-2","formation-3"].includes(source),"No registered source");
  const file=(suffix:string)=>join(root,source+suffix+".json");
  for(const suffix of ["","-check","-result"])committed(source+suffix+".json");
  const result=read(file("-result")),verified=read(file("-check")),plan=read(file("")).plan;
  ensure(verified.source && result.registration===sha(file("")) && verified.result===sha(file("-result")) &&
    verified.proof===result.trading.proof && !verified.holdoutAuthorized && !result.holdoutAuthorized &&
    result.review.receipt===result.attempts.at(-1).receipt,"Unverified source");
  const dir=join(local,source);
  const hits=readdirSync(dir).filter(f=>f.startsWith("review-") && f.endsWith(".response"))
    .map(f=>read(join(dir,f)).reply).filter(r=>hash(r)===result.review.receipt);
  ensure(hits.length===1,"Review missing");
  const choice=parseReview(hits[0].text,verified.decisions);
  ensure(choice && same(choice,read(join(dir,"review.json")).choice) && choice.source===verified.source.decision &&
    choice.version===result.review.version && choice.version===verified.source.version &&
    result.trading.trace[choice.source-1].receipt===verified.source.receipt,"Source mismatch");
  return {lesson:transferable(choice,choice.version,plan.window+14400,start),
    version:choice.version,source:choice.source,policyVersion:plan.policyVersion,lock:plan.lock};
}

export async function developmentArm(name:string,id:Arm,start:ReturnType<typeof startTrade>,signal:AbortSignal,
  budget:Budget,amendment?:Lesson){
  ensure((id==="v2")===!!amendment,"Wrong arm");
  const {s}=start;
  const dir=name+"-"+id;
  const references=guardedDialog(dir+"-ref",s,budget,signal);
  const decisions=guardedDialog(dir,s,budget,signal);
  const receiptByKey=new Map<string,{value:Record<string,unknown>;receipt:string}>();
  const summaryByReceipt=new Map<string,ReturnType<typeof analysisOf>&{reference:string}>();
  const run=await trade(s.index,start,{...decisions,ask:async(state,key,_,input)=>{
    checkOpen(signal);
    const packet=facts(input);
    let ref=receiptByKey.get(key);
    ensure(Boolean(packet.correction)===Boolean(ref),"Reference reuse");
    if(!ref){
      const r=await references.ask(state,key,referenceGuide,stagePacket(packet));
      ref={value:answer(r.text),receipt:r.summary.receipt};
      receiptByKey.set(key,ref);
    }
    const final=await decisions.ask(state,key,finalGuide,{...packet,reference:ref.value});
    let status;
    try{status=analysisOf(ref.value,answer(final.text),amendment?.field);}
    catch{return final;} // Reject invalid decisions through the original same-clock validator.
    summaryByReceipt.set(final.summary.receipt,{reference:ref.receipt,...status});
    return final;
  }},id,amendment);
  checkOpen(signal);
  const trace=run.review.decisions.map((_:unknown,i:number)=>{
    const x=summaryByReceipt.get(run.chain[i].receipt);
    ensure(x,"Unlinked reference");
    return x;
  });
  ensure(trace.length===receiptByKey.size,"Extra question");
  const evidence={trading:run.evidence,...decisions.evidence(),references:references.evidence(),links:trace};
  store(join(privateFolder(dir),"sealed.json"),evidence);
  return {evidence,review:run.review};
}
