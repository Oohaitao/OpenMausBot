// Bind every private returned attempt to its public slot, chronology, content hashes and bill.
// This module never invokes the model. A missing reply, repeated session or changed input aborts.
import {readdirSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import {proofHash} from "../../../server/agency/independence.ts";
import {requireProof as check} from "../p3/native.ts";
import {sha} from "../p3/register.ts";
import {archive,path,plan,privateRoot,read} from "./partition.ts";
import {classification,digestFile,integrity,key,trial,verifyRecovery} from "./run.ts";
import {parse,type Answer} from "./decision.ts";
import {counts} from "./diagnostic.ts";

type Attempt={start:number;end:number;n:number;error:string|null};
type Bill=Attempt & {usage:null|{input:number;output:number;cachedInput?:number};usd:number|null;idleMs:number};
type Reply=Parameters<typeof integrity>[0];
type Binding=Parameters<typeof integrity>[1];
type Row={wait:number;error:string|null;file:string};
type Evidence=Attempt & Bill & {
  requestFile:string;resultFile:string;session:string|null;receipt:string|null;response:string;
  steps:string[];actualModel:string|null;turns:number|null;selected:string|null;usageScope:string|null;
};
const sum=(ns:number[])=>ns.reduce((s,x)=>s+x,0);
export function checkOrder(a:Attempt[],since:number,sealed:number){
  check(a.length>0&&a.length<=3&&a.every((v,i)=>v.n===i&&v.end>=v.start&&v.end<=sealed&&
    (i===0?v.start>=since:a[i-1].error!==null&&a[i-1].end<=v.start)),"invalid retry order");
}
export function rollup(a:Bill[]){
  const tokens=(b:Bill)=>b.usage?b.usage.input+b.usage.output:0;
  const failed=a.filter(t=>t.error!==null);
  return {calls:a.length,retries:a.filter(x=>x.n>0).length,failures:failed.length,errors:counts(failed.map(t=>t.error!)),
    input:sum(a.map(t=>t.usage?.input??0)),output:sum(a.map(t=>t.usage?.output??0)),
    knownTokens:sum(a.map(tokens)),knownRejectedTokens:sum(failed.map(tokens)),
    reportedCache:sum(a.map(t=>t.usage?.cachedInput??0)),unknownUsage:a.filter(t=>!t.usage).length,
    modelMs:sum(a.map(t=>t.end-t.start)),rejectedMs:sum(failed.map(t=>t.end-t.start)),
    idleMs:sum(a.map(t=>t.idleMs)),usd:a.length&&a.every(x=>x.usd!=null)?sum(a.map(t=>t.usd!)):null};
}
export function openEvidence(){
  const finish=read(archive(trial+"-completed.json")),start=read(archive(trial+"-start.json"));
  verifyRecovery();
  const registered=read(path("protocol.json"));
  const recovery=digestFile(path("recovery.json"));
  check(recovery==="293945ac53be71bdab9303af76629d8552df221f9c31fcce2b8634a4083d591d"&&
    start.protocol==="9224e7ae147067c0317cade7f3dd875d0f27cff454bbe9eee3a9c883841c4d38"&&
    Date.parse(registered.registered)<start.checked,"unverified registration");
  const frozen=plan.map((_,i)=>digestFile(key(i)+".seal"));
  check(proofHash(frozen)===finish.root,"batch root mismatch");
  const sessions=new Set<string>(),tickets=new Set<string>(),files=new Set<string>();
  let previous=start.checked,seen=0;
  function slot(i:number,b:Binding,expected:string,frameDigest:string){
    const s=read(key(i)+".seal");
    const {seal,started,ended,sharedContextMs,sharedFrameMs}=s;
    const {id,at,arm}=plan[i];
    check(seen===i&&started>=previous&&ended>=started&&ended<=finish.at&&seal.index===i&&seal.arm===arm&&
      seal.id===id&&seal.cutoff===at&&seal.input===expected&&seal.frameDigest===frameDigest&&
      (i%3===0||sharedFrameMs===0)&&(i%9===0||sharedContextMs===0),"seal or order mismatch "+i);
    let answer:Answer|undefined;
    const attempts:Evidence[]=(seal.rows as Row[]).map((r,n)=>{
      const stem=key(i)+"."+n,requestFile=digestFile(stem+".request"),resultFile=digestFile(stem+".result");
      const sent=read(stem+".request"),saved=read(stem+".result"),reply:Reply=saved.reply;
      files.add(stem+".request");files.add(stem+".result");
      check(!tickets.has(sent.id)&&sent.id&&sent.id===reply.id&&sent.started===reply.started&&
        sent.request===expected&&reply.request===expected&&same(sent.route,b.route)&&r.file===resultFile&&
        r.wait===saved.wait&&Number.isSafeInteger(saved.wait)&&saved.wait>=0&&
        sha(reply.text)===reply.response&&classification(reply,b,arm)===r.error,"changed attempt "+i);
      tickets.add(sent.id);
      if(reply.session){
        check(!sessions.has(reply.session),"reused session");
        sessions.add(reply.session);
      }
      if(!r.error){
        integrity(reply,b);
        answer=parse(reply.text,arm);
      }
      if(i||n)check(reply.started>Date.parse(read(path("recovery.json")).registered),"unregistered recovery");
      return {n,requestFile,resultFile,session:reply.session??null,receipt:reply.receipt??null,
        response:reply.response,steps:reply.steps,selected:reply.selected??null,actualModel:reply.actualModel??null,
        turns:reply.turns??null,usageScope:reply.usageScope??null,start:reply.started,end:reply.ended,
        idleMs:r.wait,usage:reply.usage,usd:reply.usd,error:r.error};
    });
    checkOrder(attempts,previous,ended);
    check(seal.output===(answer?proofHash(answer):null),"changed choice");
    seen++;
    previous=ended;
    return {answer,record:{slot:i+1,id,arm,at,input:expected,frame:frameDigest,output:seal.output as string|null,
      seal:frozen[i],sealedAt:ended,sharedFrameMs:Number(sharedFrameMs),sharedContextMs:Number(sharedContextMs),attempts}};
  }
  function complete(){
    const actual=new Set(readdirSync(privateRoot).filter(s=>s.startsWith(trial+"-")&&/\.(request|result)$/.test(s)).map(archive));
    check(seen===plan.length&&finish.sessions===sessions.size&&same(files,actual)&&
      tickets.size*2===files.size&&previous<=finish.at,"partial or extra request");
    return {start,finish,recovery,sessions:sessions.size,requests:tickets.size,elapsedMs:finish.at-start.checked};
  }
  return {slot,complete};
}
export type RecordRow=ReturnType<ReturnType<typeof openEvidence>["slot"]>["record"];
