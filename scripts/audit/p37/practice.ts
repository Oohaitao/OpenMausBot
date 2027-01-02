import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,read,store,sha} from "../p36/site.ts";
import {lock} from "../p36/receipt.ts";
import {directory,root,setup} from "./entry.ts";
import {tradePacket,trading,step,type Clock,type Scope,type Range,type Point} from "./clock.ts";
import type {LessonReceipt} from "./memory.ts";

export const name="daily-1",registrationPath=join(root,name+".json");
export type DateRow={day:string;coverage:Record<string,number>;excluded:[string,string,string][];
  availableVersion:string;grid:string;minutesPerPatrol:number[]};
export const grid=read(join(root,"coverage.json")) as {days:DateRow[];cadenceSeconds:number;policy:string};
export const seconds=(date:string)=>Date.parse(date)/1000;
export const dayKey=(day:number)=>new Date(day*1000).toISOString().slice(0,10);
export const prefix=(day:number,round:number)=>name+"-"+dayKey(day)+"-r"+round;
export function spans(row:DateRow){
  const day=seconds(row.day),out:Range[]=[];
  let cursor=day;
  for(const [from,to] of row.excluded){
    const start=seconds(from),end=seconds(to);
    ensure(cursor<=start && start<end && end<=day+86400,"Bad exclusion");
    if(cursor<start)out.push({start:cursor,end:start});
    cursor=end;
  }
  if(cursor<day+86400)out.push({start:cursor,end:day+86400});
  ensure(out.reduce((n,r)=>n+(r.end-r.start)/60,0)===(row.coverage.available??0),"Coverage mismatch");
  return out;
}
export const practiceGuide=trading+`
Your regular patrols run every scope.interval seconds. While flat only, you can keep a conditional wait across quiet patrols: next={"at":"future UTC deadline","any":[{"field":"...","op":"...","value":"..."},...]}. Choose the relevant conditions and horizon yourself. This checks every minute, preserves your wait on each uneventful patrol, and wakes you at the first match of ANY rule or the deadline. Prefer meaningful conditions over repeatedly polling unchanged facts. A plain wait still wakes at the next patrol or sooner. Open risk, a pending plan, or a new day always gets a fresh patrol. Each wake has a new session. Use experience if relevant by asking your own question. If a method influences you, specify what you would do without it, how the evidence compares, and the resulting action or boundary in uses.reason. Keep answers compact, one brief sentence per field. Batch independent tools in one call when useful.`;
export function practicePacket(p:Point,correction?:object){
  return {...tradePacket(p,correction),guide:practiceGuide};
}

export async function registration(h:Clock){
  const s=setup(await h.binding());
  const files=Object.fromEntries(["access.py","entry.ts","memory.ts","daily.py","practice_host.py","clock_host.py",
    "clock.ts","coverage.json","coverage_grid.py","registration.json","increment-1.json","../p36/plans.py",
    "../p36/contract.json"].map(f=>[f,sha(join(root,f))]));
  const patch=read(join(root,"daily-1-worker.json"));
  ensure(patch.file==="practice_host.py" && patch.corrected===files[patch.file],"Unregistered worker");
  files[patch.file]=patch.original;
  const denial=read(join(root,"daily-1-tool-denial.json"));
  ensure(denial.run===patch.run && denial.files["entry.ts"]===files["entry.ts"] &&
    denial.base===sha(registrationPath),"Unregistered tool denial");
  files["entry.ts"]=denial.original;
  const guide=hash(practiceGuide);
  const decisions={
    scope:"Every admitted minute on the locked grid including the appended date. Separate paths at each gap. No score for sealed days.",
    sequence:"One primary and one full repeat per available day, each followed by the lead's own review. Stop after two regardless of outcome. Then continue the primary only.",
    memory:"Start with no earlier exercises. Only verified private provisional principles from preceding completed reviews of this run. No earlier answers in a trading packet.",
    cadence:"Each minute and patrol checked. Only the lead's explicit, conditional, flat watch can span quiet patrols. Never sign a new decision in code.",
    evaluate:"Compare common patrols and event cutoffs. Record actual changes separately from method attribution, path dependence, fees, slippage, drawdown and unresolved funding.",
    failure:"Save each rejection. Only correct an explicit denial at the same cutoff. Never resubmit unknown outcomes."
  };
  ensure(s.frame.version===grid.policy && grid.days.length===31 && grid.days.every(d=>spans(d).length>=0),
    "Training basis changed");
  return {name,row:"P3.7-03",run:hash([name,guide,files,decisions]),guide,files,decisions,policy:grid.policy,
    route:s.site.route,lock:lock(s),rounds:2,budget:{calls:45,tokens:1400000,timeoutMs:290000,output:2500},
    reviewBudget:{calls:30,tokens:5500000,timeoutMs:290000,output:4500}};
}
export async function check(h:Clock){
  const plan=await registration(h);
  ensure(same(plan,read(registrationPath)),"Training registration drift");
  return plan;
}

export async function practice(h:Clock,plan:Scope,date:DateRow,round:number,prior:LessonReceipt[]){
  const day=seconds(date.day),key=prefix(day,round);
  const dir=directory(key);
  const ranges=spans(date),paths=[];
  const decisions=[];
  ensure(ranges.length>0 && [1,2].includes(round),"No open data or invalid branch");
  let i=0;
  for(const range of ranges){
    let p=await h.open(range,round===2);
    const initial=hash(p),begin=i;
    if(round===2){
      const primary=read(join(directory(prefix(day,1)),range.start+".json"));
      ensure(primary.initial===initial && primary.path.initial===p.initial,"Unequal day openings");
    }
    while(p.event){
      const {next,saved,reused}=await step(h,plan,p,key+"-d"+i,round,prior,practicePacket);
      if(!reused)console.log(JSON.stringify({day:dayKey(day),round,i,at:p.now,action:saved.result.decision.action,
        wake:p.event.kind,scanned:saved.result.monitored.length,until:next.now,calls:saved.spent.calls,
        tokens:saved.spent.tokens,tools:saved.spent.tools,consulted:Object.keys(saved.data.consulted).length,
        rejected:saved.attempt,events:saved.result.events.map((e:{type:string})=>e.type)}));
      decisions.push(saved);
      p=next;i++;
    }
    const path=await h.finish(p);
    ensure(path.count===i-begin && path.marks.length===(range.end-range.start)/60,"Incomplete interval");
    store(join(dir,range.start+".json"),{initial,begin,path});
    paths.push(path);
  }
  const proof={run:plan.run,day,round,prior:hash(prior),grid:date.grid,market:date.availableVersion,
    start:paths.map(p=>p.initial),end:paths.map(p=>p.final),paths:paths.map(p=>hash(p)),
    minutes:paths.reduce((n,p)=>n+p.marks.length,0),count:i,decisions:hash(decisions)};
  ensure(proof.minutes===date.coverage.available,"Partial execution");
  store(join(dir,"sealed.json"),proof);
  return {proof,paths,decisions};
}
export type Practice=Awaited<ReturnType<typeof practice>>;
