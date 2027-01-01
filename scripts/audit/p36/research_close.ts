/** Reconcile both sealed studies and confirm revocation via the ordinary tool entry point. */
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {withdrawal,verifyWithdrawal,retireAll} from "./research_retire.ts";
import {closedData} from "./research_tools.ts";
import {ensure,hash,local,read,root,setup,sha,store} from "./site.ts";
import {lock,recheck} from "./receipt.ts";

const run="transfer-1",dir=join(local,run);
const version=join(root,run+".json"),result=join(root,run+"-result.json"),analysis=join(root,"transfer-verdict.json");
const plan=read(version).plan,record=read(result),verdict=read(analysis);
const {lib,refs,proof}=withdrawal();
const initial=setup(4,60),open=closedData(initial),last=setup(4,240),close=closedData(last);
ensure(same(read(join(root,"research-retirement.json")),proof) && record.source===proof.instruction &&
  record.registration===sha(version) && plan.lock===lock(initial) && plan.lock===lock(last) &&
  verdict.receipt===sha(result) && verdict.candidate===false && verdict.validation==="withdrawn_before_validation" &&
  verdict.method===record.method && verdict.source===record.definition && record.status==="retired" &&
  record.skill==="suspended" && !record.fixes.length && record.tools.length===4,"Unbound withdrawal");
ensure(same(verifyWithdrawal(lib,open,refs),record.checks[0]),"Unexpected original skills");
for(const [i,row] of record.tools.entries()){
  const item=read(join(dir,row.ref+".tool"));
  const d=i===3?close:open;
  const raw=read(join(dir,row.tag+"-"+(2*i)+".response")).reply;
  ensure(same(row,item.evidence) && same(raw.toolCalls,[item.call]) && hash(raw)===row.reply &&
    hash([row.reply,item.call])===row.ref && row.at===d.observation.as_of,"Unconfirmed tool call");
  const out=lib.run(d,item.call,row.ref,i===0);
  ensure(same(item.result,out) && hash(out)===row.receipt && out.code_hash===record.definition,"Unconfirmed results");
}
const decision=record.trace.at(-1);
const final=read(join(dir,"review-7.response")).reply,answer=JSON.parse(final.text);
ensure(same(verifyWithdrawal(lib,close,refs),record.checks[1]) && lib.menu(close).length===1 &&
  lib.entries.at(-1)?.skill.usage===record.usage && decision.stage==="review" && decision.window===5 &&
  decision.asOf===close.observation.as_of && hash(final)===decision.receipt && answer.action==="retire" &&
  decision.action===answer.action && answer.reason.includes("independent 240-minute validation window") &&
  verdict.studies.length===1 && verdict.studies[0].role==="development","Wrong stage or decision");
const isolation=lib.isolation(close);
const keys=lib.entries.map(e=>e.skill.work);
retireAll(lib,keys);
retireAll(lib,keys);
const after=verifyWithdrawal(lib,close,keys);
let denied=0;
for(const {skill} of lib.entries){
  const id=hash(["after-retirement",skill.work]);
  const request={id,name:"skill",arguments:JSON.stringify({name:skill.name,version:skill.version,question:skill.question})};
  const usage=skill.usage;
  try{lib.run(close,request,id,false);}catch(e){
    ensure(e instanceof Error && e.message.includes("技能版本或研究来源不可用"),"Wrong refusal");
    denied++;
  }
  ensure(usage===skill.usage,"Rejected usage changed");
}
ensure(denied===3 && !lib.menu(close).length,"Revoked versions accessible");
recheck(initial);
recheck(last);
const evidence={prior:proof.original,transfer:sha(result),verdict:sha(analysis),decision:decision.receipt,
  policyVersion:plan.policyVersion,stage:"review",window:5,misidentifiedAsValidation:true,validationStarted:false,
  changedDecisions:verdict.decisionChanges.length,isolation,after,denied,
  methods:lib.entries.map(({skill})=>({origin:skill.work,definition:skill.source,usage:skill.usage,status:skill.status}))};
store(join(root,"research-closed.json"),evidence);
console.log("Closed",after,{denied,isolation});
