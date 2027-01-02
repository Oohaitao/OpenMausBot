/** Read-only remote evidence check for already closed rounds. No lookup by model-supplied fact IDs. */
import {existsSync,readdirSync} from "node:fs";
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {createSharedMemory} from "../../../server/shared-memory.ts";
import {memoryEpoch} from "../../../server/memory-epoch.ts";
import {trainingProof,lessonText,eligibleLesson,revisesMethod} from "../../../server/agency/training-experience.ts";
import {ensure,hash,read,repo,store} from "../p36/site.ts";
import {data,lead,readExperience,type LessonReceipt} from "./memory.ts";
import {grid,registrationPath,seconds,spans,prefix,dayKey} from "./practice.ts";
import {root} from "./entry.ts";

const plan=read(registrationPath);
const folders=join(repo,".git/p37");
const c=createSharedMemory({...process.env,GBRAIN_INTERNAL_READ_ONLY:"true"});
ensure(c.configured && !c.writable && process.env.GBRAIN_INTERNAL_URL==="http://127.0.0.1:30083" &&
  !process.env.GBRAIN_INTERNAL_SOCKET,"Wrong memory service");
const subject="openmausbot-self-"+hash(memoryEpoch+":"+lead).slice(0,28);
const shards=await c.personalShards(subject);
const receipts=await Promise.all(shards.map(key=>c.personalFacts(key,Date.now(),true)));
const reader=readExperience();
await reader.restore(lead);
const seen=new Set<string>(),all:LessonReceipt[]=[];
let active:LessonReceipt[]=[],rounds=0,applications=0;
const pairs=[];
for(const date of grid.days){
  if(!spans(date).length)continue;
  const day=seconds(date.day);
  const proofs=[];
  for(let round=1;round<=2;round++){
    const key=prefix(day,round),dir=join(folders,key);
    if(!existsSync(join(dir,"review-check.json")))continue;
    const closed=read(join(dir,"closed.json")),summary=read(join(dir,"review.json"));
    const verified=read(join(dir,"verified.json")),seal=read(join(dir,"sealed.json"));
    const {lesson,withdrawn}=closed as {lesson:LessonReceipt|null;withdrawn:string|null};
    ensure(verified.proof===hash(seal) && hash(summary)===closed.review && closed.prior===hash(active) &&
      seal.prior===hash(active) && verified.prior===hash(active) && plan.run===seal.run &&
      seal.day===day && seal.round===round && seal.grid===date.grid && seal.market===date.availableVersion,
      "Missing or reordered review");
    const methods=[];
    for(let i=0;i<seal.count;i++){
      const attempt=join(folders,key+"-d"+i);
      const d=read(join(attempt,"decision.json"));
      const files=attempt+"-"+d.attempt;
      const first=read(join(files,"start.json")),t=d.result.trigger.at;
      ensure(first.prior===hash(active) && first.point.asOf===t && first.point.day===day &&
        first.point.round===round && first.point.run===plan.run && first.point.policy===plan.policy,
        "Different decision scope");
      const projected=new Map<string,string>();
      for(const f of readdirSync(files).filter(n=>n.includes("-tool-"))){
        const x=read(join(files,f));
        if(x.job.kind!=="memory_search")continue;
        ensure(x.cutoff===t && typeof x.job.query==="string" && /^[ -~]{1,440}$/.test(x.job.query),
          "Wrong memory query");
        for(const v of x.result){
          const r=active.find(r=>"method-"+hash(r.ref).slice(0,12)===v.ref);
          const p=r && trainingProof(data,r.source);
          ensure(p && r && eligibleLesson(p,first.point) && r.confirmedAt<=first.at &&
            hash(v.text)===r.version && same(Object.keys(v).sort(),["ref","text"]),
            "Method outside the allowed decision set");
          projected.set(v.ref,r.version);
        }
      }
      ensure(same(Object.fromEntries(projected),d.data.consulted),"Missing memory search");
      for(const use of d.result.decision.uses??[]){
        if(use.ref==="market")continue;
        const version=projected.get(use.ref);
        ensure(version && use.reason.trim(),"Unretrieved reference");
        methods.push({ref:"d"+(i+1),at:t,version,usage:use.use,reason:hash(use.reason),answer:d.data.receipt});
        applications++;
      }
    }
    if(lesson){
      const proof=trainingProof(data,lesson.source),ack=read(join(dir,"lesson-ack.json"));
      ensure(proof && proof.bot===lead && proof.run===plan.run && proof.policy===plan.policy &&
        proof.day===day && proof.round===round && proof.cutoff===day+86400 && proof.at===summary.received &&
        proof.response===summary.response && proof.request===summary.request && proof.version===lesson.version &&
        proof.at<=lesson.confirmedAt && !seen.has(lesson.source) && lesson.ref===ack.ref &&
        proof.version===hash(lessonText(summary.projection.method)),"Bad published version");
      const paths:string[]=[];
      for(const ref of summary.report.experience.refs){
        ensure(/^d[1-9][0-9]*$/.test(ref) && Number(ref.slice(1))<=seal.count,"Invalid source link");
        const step=read(join(folders,key+"-d"+(Number(ref.slice(1))-1),"decision.json"));
        paths.push(step.data.receipt);
      }
      ensure(paths[0]===proof.original && summary.projection.decision===proof.decision,"Unlinked original");
      const lookup=hash(lesson.ref),id=[lookup.slice(0,8),lookup.slice(8,12),"5"+lookup.slice(13,16),
        "8"+lookup.slice(17,20),lookup.slice(20,32)].join("-");
      const matches=receipts.flat().filter(r=>r.provenance==="omb-self/"+lesson.ref+"/"+lesson.source);
      ensure(matches.length===1 && matches[0].visibility==="private" && matches[0].entity && shards.includes(matches[0].entity) &&
        Date.parse(matches[0].ingestedAt!)===lesson.confirmedAt,"Private fact not unique");
      const original=await c.factReceipt(id,matches[0].entity);
      ensure(original && !original.conflictProposalRef && original.id===matches[0].id &&
        hash(original.id)===ack.remote && ack.source===lesson.source,"Missing original GBrain acknowledgement");
      if(withdrawn){
        const old=active.find(o=>o.source===withdrawn);
        const prev=old && trainingProof(data,old.source);
        ensure(old && prev && revisesMethod(prev,old.source,proof,old.confirmedAt),"Unverified replacement");
        active=active.filter(r=>r!==old);
      }
      active.push(lesson);
      all.push(lesson);
      seen.add(lesson.source);
    }else ensure(!withdrawn && !existsSync(join(dir,"lesson.claim")),"Unverified withdrawal");
    ensure(read(join(dir,"review-check.json")).after===hash(active),"Bad version set");
    proofs.push({round,version:lesson?.version??null,sources:summary.report.experience?.refs??[],
      response:summary.response,prior:seal.prior,confirmed:!!lesson,receipt:lesson?hash(lesson):null,
      verifiedAnswers:seal.count,methods});
    rounds++;
  }
  if(proofs.length===2){
    pairs.push({day:dayKey(day),proofs});
    if(process.argv[2]==="publish")store(join(root,"days",dayKey(day)+"-methods.json"),pairs.at(-1));
  }
}
const live=await reader.read(lead,Math.max(2000,active.length*1800),{refs:active.map(r=>r.ref)});
for(const r of all){
  const isCurrent=active.includes(r);
  ensure(reader.visible(lead,r.ref)===isCurrent,"Incorrect method visibility");
  if(isCurrent)ensure(live.items.some(row=>row.ref===r.ref && row.source===r.source &&
    row.confirmedAt===r.confirmedAt && row.version===r.version && hash(row.text)===r.version &&
    row.support?.kind==="hypothesis"),"Missing private original");
}
console.log(JSON.stringify({rounds,completePairs:pairs.length,confirmed:seen.size,active:active.length,applications}));
