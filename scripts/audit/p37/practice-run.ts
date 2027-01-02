/** Finite P3.7-03 replay. Run serially under flock. No timer, scheduler or delivery path. */
import {join} from "node:path";
import {existsSync,readdirSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,read,sha,store} from "../p36/site.ts";
import {lock} from "../p36/receipt.ts";
import {directory,root,setup} from "./entry.ts";
import {clock,type Clock} from "./clock.ts";
import {check,dayKey,grid,practice,practicePacket,prefix,seconds,spans,type DateRow,type Practice} from "./practice.ts";
import {audit,verifyStep} from "./check-receipts.ts";
import {book,compare,type DayBook} from "./day-record.ts";
import {dailyReview,review,type ReviewPlan} from "./close-review.ts";
import {lead,readExperience,data,type LessonReceipt} from "./memory.ts";
import {trainingProof,lessonText} from "../../../server/agency/training-experience.ts";

export function fileTree(name:string){
  const folder=directory(name);
  return hash(readdirSync(folder).sort().map(f=>[f,sha(join(folder,f))]));
}
export function allTrades(key:string,b:Practice){
  return hash(b.decisions.map((row,i)=>{
    const name=key+"-d"+i;
    return [fileTree(name),Array.from({length:row.attempt+1},(_,j)=>fileTree(name+"-"+j))];
  }));
}
export async function verifyDay(h:Clock,plan:ReviewPlan,date:DateRow,round:number,prior:LessonReceipt[],p:Practice){
  const key=prefix(seconds(date.day),round),folder=directory(key),a=audit();
  const sealed=join(folder,"verified.json");
  const proof=hash(p.proof),tree=allTrades(key,p);
  const original=existsSync(sealed)?read(sealed):null;
  if(original)ensure(original.proof===proof && original.tree===tree && original.prior===hash(prior),
    "Previously verified original changed");
  let i=0;
  for(const [j,range] of spans(date).entries()){
    let point=await h.open(range,round===2);
    while(point.event){
      const current=p.decisions[i];
      ensure(current && current.input===hash(point),"Rebuilt clock mismatch");
      if(original){
        const out=await h.answer(point,current.data);
        ensure(!out.result.error && same(out.result,current.result),"Changed executed path");
        point=out.point;
      }else{
        const out=await verifyStep(h,plan,point,key+"-d"+i,round,prior,a,practicePacket);
        ensure(same(out.record,current.result),"Receipt mismatch");
        point=out.next;
      }
      i++;
    }
    ensure(same(await h.finish(point),p.paths[j]),"Changed interval result");
  }
  ensure(i===p.proof.count,"Decision count drift");
  if(original)return original;
  ensure(a.spent.calls===a.providers.size && a.spent.calls===p.decisions.reduce((n,x)=>n+x.spent.calls,0),
    "Unaccounted provider request");
  const value={proof,tree,prior:hash(prior),requests:hash(a.requests),providers:hash([...a.providers]),
    repeated:a.repeated,errors:a.errors,spent:a.spent,tools:a.tools};
  store(sealed,value);
  return value;
}

async function closeRound(h:Clock,plan:ReviewPlan,d:DayBook,prior:LessonReceipt[],first?:DayBook){
  const {day,round}=d.proof,key=prefix(day,round),dir=directory(key);
  ensure(read(join(dir,"verified.json")).proof===hash(d.proof),"Unverified decisions");
  const closed=join(dir,"closed.json"),meta=join(dir,"review-check.json");
  const result=existsSync(closed)?read(closed):await review(h,plan,d,prior,first);
  const r=read(join(dir,"review.json"));
  ensure(result.prior===hash(prior) && result.proof===hash(d.proof) && result.review===hash(r) &&
    r.run===plan.run && r.day===day && r.round===round && r.proof===result.proof,"Invalid review");
  const tree=hash(Array.from({length:r.attempt+1},(_,i)=>fileTree(key+"-review-"+i)));
  const fresh=!existsSync(meta);
  const active=prior.filter(v=>v.source!==result.withdrawn);
  const lesson:LessonReceipt|null=result.lesson;
  if(lesson){
    const proof=trainingProof(data,lesson.source);
    ensure(proof && same(lesson,read(join(dir,"lesson.json"))) && proof.at===r.received && proof.bot===lead &&
      proof.run===plan.run && proof.day===day && proof.round===round && proof.request===r.request &&
      proof.response===r.response && proof.original===r.projection.original && proof.policy===plan.policy &&
      hash(lessonText(r.projection.method))===proof.version && lesson.version===proof.version &&
      proof.cutoff===day+86400 && proof.at<=lesson.confirmedAt &&
      (proof.supersedes?.source??null)===result.withdrawn &&
      d.rows.some(x=>x.at===proof.decision && x.receipt===proof.original) &&
      !active.some(q=>q.source===lesson.source || q.ref===lesson.ref),"Unverified review version");
    active.push(lesson);
  }else ensure(!result.withdrawn && !existsSync(join(dir,"lesson.claim")),"Missing confirmation");
  store(meta,{tree,closed:hash(result),after:hash(active),guide:hash(dailyReview)});
  if(fresh)console.log(JSON.stringify({day:dayKey(day),round,review:result.reason,revised:!!result.withdrawn,
    count:d.rows.length,reviewCalls:r.spent.calls,reviewTokens:r.spent.tokens}));
  return active;
}

export async function run(maxDays=grid.days.length){
  const h=clock("practice_host.py"),v=clock("practice_host.py");
  try{
    const plan=await check(h);
    ensure(same(plan,await check(v)),"Verification basis drift");
    const reviewLock=read(join(root,"daily-1-review.json"));
    const fix=read(join(root,"daily-1-report-format.json"));
    const amended=["close-review.ts","practice-run.ts"];
    const denial=read(join(root,"daily-1-tool-denial.json"));
    const changed=["check-receipts.ts","entry.ts","practice-run.ts","practice.ts"];
    ensure(reviewLock.run===plan.run && reviewLock.guide===hash(dailyReview) &&
      fix.run===plan.run && fix.base===sha(join(root,"daily-1-review.json")) &&
      denial.run===plan.run && denial.prior===sha(join(root,"daily-1-report-format.json")) &&
      same(Object.keys(denial.files).sort(),changed) &&
      same(Object.keys(fix.files).sort(),amended) &&
      Object.entries(reviewLock.files).every(([file,digest])=>sha(join(root,file))===
        (changed.includes(file)?denial.files[file]:amended.includes(file)?fix.files[file]:digest)),
      "Review settings changed");
    let prior:LessonReceipt[]=[],last:{end:number;final:string}|undefined;
    const rootDir=directory(plan.name);
    for(const date of grid.days.slice(0,maxDays)){
      const day=seconds(date.day),key=date.day.slice(0,10);
      if(!spans(date).length){
        store(join(rootDir,key+".json"),{day,grid:date.grid,status:"sealed",minutes:0,prior:hash(prior)});
        continue;
      }
      let first:DayBook|undefined;
      for(let round=1;round<=plan.rounds;round++){
        const completed=existsSync(join(directory(prefix(day,round)),"closed.json"));
        if(!completed){
          ensure(lock(setup(await h.binding()))===plan.lock,"Binding drift before day");
          if(prior.length){
            const reader=readExperience();
            const batch=await reader.read(lead,prior.length*1600,{refs:prior.map(x=>x.ref)});
            ensure(prior.every(x=>batch.items.some(y=>y.ref===x.ref && y.source===x.source &&
              y.version===x.version && y.confirmedAt===x.confirmedAt && hash(y.text)===x.version &&
              reader.visible(lead,x.ref))),"Private history not available");
          }
        }
        const p=await practice(h,plan,date,round,prior);
        for(const path of p.paths)if(round===1){
          if(last && last.end===path.start)ensure(last.final===path.initial,"First path was not continued");
          last={end:path.end,final:path.final};
        }
        const d=book(date,p);
        await verifyDay(v,plan,date,round,prior,p);
        ensure(same(await h.review(day),await v.review(day)),"Different close frame");
        if(!completed)console.log(JSON.stringify({day:key,round,tradeSealed:true,decisions:d.rows.length,
          minutes:d.proof.minutes,verified:true}));
        prior=await closeRound(h,plan,d,prior,first);
        if(round===1)first=d;
        else{
          const result=compare(first!,d);
          store(join(rootDir,key+"-comparison.json"),result);
          store(join(rootDir,key+".json"),{day,grid:date.grid,minutes:d.proof.minutes,rounds:2,
            first:hash(first!.proof),repeat:hash(d.proof),comparison:hash(result),active:hash(prior),
            stop:"registered_two_rounds",status:d.proof.minutes===1440?"complete":"partial_coverage"});
          if(!completed)console.log(JSON.stringify({day:key,closed:true,firstChange:result.first?.at??null,
            executionChange:result.firstExecution?.at??null,activeMethods:prior.length}));
        }
      }
    }
  }finally{await Promise.all([h.close(),v.close()]);}
}
