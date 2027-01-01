/** Apply the original lead's two explicit withdrawals to the sealed study only. */
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,local,read,root,setup,sha,store} from "./site.ts";
import {lock} from "./receipt.ts";
import {parse} from "./research_protocol.ts";
import {library,closedData,type Data,type Library} from "./research_tools.ts";
import {resolveSkill} from "../../../server/agency/research-scope.ts";

const original="research-1",dir=join(local,original),path=join(root,original+"-result.json");
export function retireAll(lib:Library,refs:string[]){
  ensure(refs.length===lib.entries.length && new Set(refs).size===refs.length &&
    lib.entries.every(e=>refs.includes(e.skill.work)),"Unbound retirement");
  for(const {skill} of lib.entries)skill.status="suspended";
}
export function verifyWithdrawal(lib:Library,data:Data,refs:string[]){
  const methods=lib.entries.filter(e=>refs.includes(e.skill.work)).map(e=>e.skill);
  ensure(methods.length===refs.length && methods.every(s=>s.status==="suspended") &&
    !lib.menu(data).some(s=>refs.includes(s.source)),"Visible retired version");
  for(const skill of methods){
    let blocked=false;
    try{resolveSkill(true,methods,skill.name,skill.version);}catch{blocked=true;}
    ensure(blocked,"Callable after retirement");
  }
  return {at:data.observation.as_of,blocked:methods.length,visible:0};
}
export function withdrawal(){
  const record=read(path),p=join(root,original+".json");
  ensure(record.registration===sha(p) && record.status==="retired" && !record.fixes.length &&
    record.tools.length===3 && record.methods.length===2,"Unexpected original");
  const lib=library(),first=setup(3,60),last=setup(3,240),start=closedData(first),end=closedData(last);
  ensure(lock(first)===read(p).plan.lock && lock(last)===lock(first),"Binding drift");
  const out=[];
  for(const row of record.tools){
    const item=read(join(dir,row.ref+".tool"));
    ensure(hash([row.reply,item.call])===row.ref && same(row,item.evidence) &&
      record.attempts.some((a:{receipt:string})=>a.receipt===row.reply),"Original tool request changed");
    const result=lib.run(row.n===60?start:end,item.call,row.ref,item.call.name==="program");
    ensure(same(item.result,result) && hash(result)===row.receipt,"Reproduction failed");
    out.push(result);
  }
  const originalReply=read(join(dir,"revision-4.response")).reply;
  const decision=record.trace.at(-1);
  ensure(hash(originalReply)===decision.receipt && decision.receipt===record.attempts.at(-1).receipt &&
    decision.action==="retire" && decision.stage==="revision" && decision.asOf===end.observation.as_of &&
    originalReply.actualModel===first.site.selected.model,"Missing lead decision");
  const answer=parse("revision",originalReply.text);
  ensure("test" in answer && hash(answer)===decision.finding && answer.action==="retire" &&
    answer.test?.startsWith("Retire both methods now") && answer.method && answer.applies && answer.counterAt,
    "No verified instruction to retire both versions");
  const counter=out.slice(1).map(o=>o.result.examples.find(x=>x.at===answer.counterAt));
  ensure(counter.every(e=>e && e.netBps!==null && e.netBps<0),"Counterexample not shared");
  const refs=lib.entries.map(e=>e.skill.work);
  ensure(lib.menu(end).length===2 && same(refs,record.methods.map((x:{work:string})=>x.work)),"Origin lost");
  const isolation=lib.isolation(end);
  retireAll(lib,refs);
  retireAll(lib,refs);
  const outcome=verifyWithdrawal(lib,end,refs);
  const instruction={method:answer.method,applies:answer.applies,invalidIf:answer.invalidIf};
  return {lib,refs,instruction,proof:{original:sha(path),receipt:decision.receipt,version:record.registration,
    counterAt:answer.counterAt,signal:hash(counter),instruction:hash(instruction),isolation,outcome,
    withdrawn:lib.entries.map(e=>({ref:e.skill.work,source:e.skill.source,status:e.skill.status}))}};
}
if(process.argv[1]===import.meta.filename){
  const {proof}=withdrawal();
  store(join(root,"research-retirement.json"),proof);
  console.log("Retired",proof.outcome);
}
