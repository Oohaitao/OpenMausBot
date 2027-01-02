import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {readdirSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,read,sha,store} from "../p36/site.ts";
import {lock} from "../p36/receipt.ts";
import {audit,verifyStep} from "./check-receipts.ts";
import {clock,trading} from "./clock.ts";
import {directory,root,setup} from "./entry.ts";

const file=join(root,"clock-probe.json"),plan=read(file),name="clock-probe",dir=directory(name);
ensure(plan.name===name && plan.guide===hash(trading) &&
  Object.entries(plan.files).every(([f,key])=>sha(join(root,f))===key ||
    ["clock.ts","clock_host.py","daily.py","entry.ts","memory.ts"].includes(f) &&
    hash(execFileSync("git",["show","b79e7450d2:scripts/audit/p37/"+f]))===key),"Probe changed");
const complete=read(join(dir,"complete.json")),resume=read(join(dir,"restart.json"));
const h=clock(),a=audit(),timeline=[],paths=[];
let i=0,carry:string|undefined,midnight:object|undefined;
try{
  const binding=await h.binding();
  ensure(lock(setup(binding))===plan.lock && plan.policy===binding.version,"Binding changed");
  for(const range of plan.ranges){
    let p=await h.open(range);
    ensure(!carry || p.initial===carry,"Broken carry");
    while(p.event){
      if(i===2)ensure(resume.i===i && resume.input===hash(p) && resume.state===p.proof,"Resume mismatch");
      const {record:r,next}=await verifyStep(h,plan,p,name+"-d"+i,1,[],a);
      timeline.push({at:p.now,patrol:p.event.patrol,wake:p.event.kind,action:r.decision.action,
        events:r.events.map((e:{type:string})=>e.type),proof:hash(r)});
      p=next;i++;
    }
    const report=await h.finish(p);
    ensure(same(report,read(join(dir,range.start+".json"))) && report.marks.length===60 &&
      report.patrols.length===4,"End state mismatch");
    if(!carry){
      const x=report.finalState;
      midnight={held:!!x.position,protected:!!x.position?.stop,pending:!!x.pending,monitor:!!x.monitor,
        hash:report.final};
    }
    paths.push({start:range.start,end:range.end,minutes:report.marks.length,patrols:report.patrols.length,
      decisions:report.count,checks:report.checks.map((c:{phase:string})=>c.phase),
      unpricedFunding:report.fundingUnknownAt.length,proof:hash(report)});
    carry=report.final;
  }
  const calls=readdirSync(join(dir,"..")).filter(f=>f.startsWith(name+"-d")).flatMap(f=>
    readdirSync(join(dir,"..",f)).filter(item=>item.endsWith(".request")));
  ensure(complete.carry===carry && complete.count===i && i>=8 && calls.length===a.spent.calls &&
    timeline.filter(t=>t.patrol).length===8 && timeline.some(t=>!t.patrol) &&
    a.tools.some(t=>["evidence","fields","study"].includes(t)),"Missing evidence");
  const report={registration:sha(file),spent:a.spent,requests:hash(a.requests),providerReceipts:a.providers.size,
    repeatedWithinTurns:a.repeated,rejections:a.errors,tools:a.tools,paths,midnight,
    restoredAfter:resume.i,restoredState:resume.state,timeline};
  store(join(root,"clock-result.json"),report);
  console.log(report.spent,paths,midnight);
}finally{await h.close();}
