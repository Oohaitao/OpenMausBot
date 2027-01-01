/** Host integration preflight. No decision, send, or account update. */
import {isDeepStrictEqual as same} from "node:util";
import assert from "node:assert/strict";
import {join} from "node:path";
import {ensure,hash,local,read,root,sha,store} from "./site.ts";
import {lock} from "./receipt.ts";
import {calibrate,committed,manifest} from "./prospective.ts";
import {memoryRequest} from "./trade_memory.ts";
import {parseReview} from "./learning_protocol.ts";
import {transferable} from "./learning_pair_protocol.ts";
import {dialogue,host} from "./extension_host.ts";
import {first,pairedQuestion} from "./extension_arms.ts";
import {readdirSync} from "node:fs";

export function amendmentAt(start:number){
  const name="extension-proposal";
  const path=(suffix:string)=>join(root,name+suffix+".json");
  for(const suffix of ["","-check","-result"])committed(name+suffix+".json");
  committed("extension-context.json");
  const source=read(path("")),verified=read(path("-check")),result=read(path("-result"));
  const trace=read(join(root,"paired-2-6-paths.json")).v2.trading.trace;
  const dir=join(local,name);
  const originals=readdirSync(dir).filter(f=>f.endsWith(".response")).map(f=>read(join(dir,f)).reply)
    .filter(r=>hash(r)===result.receipt);
  ensure(originals.length===1 && !verified.holdoutAuthorized && !result.holdoutAuthorized &&
    verified.registration===sha(path("")) && verified.result===sha(path("-result")) &&
    read(join(root,"extension-context.json")).source===sha(path("-check")),"Unverified originating record");
  const choice=parseReview(originals[0].text,trace.length);
  ensure(choice && choice.version===verified.source.version && choice.version===result.version &&
    choice.source===verified.source.decision && trace[choice.source-1].receipt===verified.source.receipt &&
    choice.lesson.field==="trigger" && same(choice,read(join(dir,"review.json")).choice),"Wrong proposal");
  return {lesson:transferable(choice,verified.source.version,source.plan.window+14400,start),
    version:choice.version,source:choice.source,lock:source.plan.lock,policyVersion:source.plan.policyVersion};
}

export async function preflight(){
  const h=host(0),other=host(0);
  try{
    const [a,b]=await Promise.all([first(h),first(other)]);
    const source=amendmentAt(a.s.frame.market.start);
    ensure(same(a.p,b.p) && a.s.frame.version===source.policyVersion && lock(a.s)===source.lock &&
      lock(a.s)===lock(b.s),"Different roots");
    const budget=calibrate().trade;
    const questions=[a,b].map(({s,p})=>memoryRequest(s,pairedQuestion(s,p,{kind:"reference"}),budget.output));
    ensure(same(questions[0].body,questions[1].body),"Reference leak");
    const snapshot=JSON.parse(questions[0].body.messages[1].content);
    ensure(!snapshot.reference && !snapshot.amendment && !snapshot.liveMode.enabled &&
      snapshot.liveMode.authority==="none" && Object.keys(snapshot.capital.limits).length===7 &&
      snapshot.stage==="development_reference" && snapshot.replay.mode==="projection" &&
      snapshot.market.asOf===snapshot.market.start+3600,"Wrong setup");
    // Deliberately non-executable marker for a before-send packet comparison only.
    const [left,right]=[a,b].map(({s,p},i)=>memoryRequest(s,pairedQuestion(s,p,{kind:"final",
      reference:{preflight:true},amendment:i?source.lesson:undefined}),budget.output).body);
    const copy=structuredClone(right),packet=JSON.parse(copy.messages[1].content);
    ensure(same(packet.amendment,source.lesson) && packet.stage==="development_trade","Missing revision");
    delete packet.amendment;
    copy.messages[1].content=JSON.stringify(packet);
    ensure(same(left,copy),"Unregistered difference");
    const controller=new AbortController();
    controller.abort(new Error("Control stop"));
    const d=dialogue(h,"preflight-no-send",a.s,budget,controller.signal);
    await assert.rejects(d.ask(a.s,pairedQuestion(a.s,a.p,{kind:"reference"})),/Control stop/);
    ensure(d.spent.calls===0 && d.spent.tokens===0,"Unexpected inference");
    await Promise.all([h.recheck(a.s),other.recheck(b.s)]);
    return {row:"P3.6-10",source:source.version,scope:sha(join(root,"extension-calendar.json")),lock:source.lock,
      policyVersion:source.policyVersion,initial:hash(questions[0].body),comparison:[hash(left),hash(right)],
      files:manifest(["extension_preflight.ts","extension_host.ts","extension_arms.ts","extension_book.py",
        "extension_engine.py","extension_tape.py","extension_settlement.py","extension_reference.py"]),
      scopeCheck:"Initial warmup only. Non-executable marker in final packet comparison, no model or dispatch.",
      newCalls:0,holdoutAuthorized:false};
  }finally{await Promise.all([h.finish(),other.finish()]);}
}
if(import.meta.main){
  const data=await preflight();
  if(process.argv[2]==="--seal")store(join(root,"extension-preflight.json"),data);
  console.log("Two independent lead roots and a single registered difference. No submission.");
}
