import {expect,it} from "vitest";
import { moveProgress, slotPhase } from "../../scripts/north-star-files.ts";
import { checkLaunch, compatibleRoute, healthyStores, healthyWorker, legacyOutboxSafe, launchJob } from "../../scripts/north-star-health.ts";
import { clockPredecessor, incidentCounts } from "../../scripts/north-star-state.ts";
import {approvalDigest,baseline,freshHeartbeat,nextStage,reservation,services,steps,type Identity,type Layout,type ResumeState,
  type Service} from "../../scripts/north-star-state.ts";

const target="a".repeat(40);
const build={host:"new host",web:"new web",python:"new python"};
const identity=(key:Service,epoch:number):Identity=>({pid:String(100*epoch+services.indexOf(key)),
  start:String(1000*epoch),boot:"same boot",invocation:key+"-"+epoch});
function at(count:number){
  const original:Layout={markers:{api:baseline,host:baseline,web:baseline,market:null,news:"0d8f3a7779eab62ea38936bbbdf224b23d810e42",
    factor:null,signal:null},shared:"932f31a0aa6268a461eeed9eb9b6f377df46ab5d",
    files:{python:"before",host:"old host",web:"old web"},
    processes:Object.fromEntries(services.map(k=>[k,identity(k,1)])) as Layout["processes"]};
  const live=structuredClone(original),retained={...build};
  const state:ResumeState={ready:{},web:false,attempt:1};
  for(const key of steps.slice(0,count)){
    live.markers[key]=target;
    if(key==="web")state.web=true;
    else state.ready[key]=live.processes[key]=identity(key,2);
    if(key==="market")state.terminal={} as NonNullable<ResumeState["terminal"]>; // Checked separately by legacyProgress.
    if(key==="api" || key==="host" || key==="web"){
      const group=key==="api"?"python":key;
      retained[group]=original.files[group];
      live.files[group]=build[group];
    }
  }
  const check=()=>nextStage(target,build,original,state,live,retained);
  return {state,original,live,retained,check};
}

it("requires the exact prior API, market and news deployment for a clock update",()=>{
  const {original,state}=at(0);
  const check=(parent?:string)=>nextStage(target,build,original,state,original,build,parent);
  expect(()=>check(clockPredecessor)).toThrow(/baseline/);
  for(const key of ["api","market","news"] as const)original.markers[key]=clockPredecessor;
  expect(()=>check()).toThrow(/baseline/);
  expect(()=>check(target)).toThrow(/baseline/);
  expect(check(clockPredecessor)).toBe("api");
  for(const key of steps){
    const prior=original.markers[key];
    original.markers[key]="b".repeat(40);
    expect(()=>check(clockPredecessor)).toThrow(/baseline/);
    original.markers[key]=prior;
  }
});

it("continues at only the first unfinished stage, with no restart for web or final proof",()=>{
  for(let i=0;i<=steps.length;i++)expect(at(i).check()).toBe(steps[i]??"verify");
  const {check,state,live}=at(5);
  state.fallback=live.processes.host=identity("host",3);
  expect(check()).toBe("host");
  live.processes.host=identity("host",4);
  expect(check).toThrow(/identity/);
});

it("rejects marker-only success, edited backups, out-of-order stages and stale processes",()=>{
  for(const key of steps){
    const {live,check}=at(0);
    live.markers[key]=target;
    expect(check).toThrow(/marker/);
  }
  for(const key of services){
    const {live,check}=at(7);
    live.processes[key]={...live.processes[key],invocation:"reused"};
    expect(check).toThrow(/identity/);
  }
  for(const count of [0,1,5,6,7])for(const key of ["python","host","web"] as const){
    const {check,live,retained}=at(count);
    const saved=retained[key];
    retained[key]="tamper";
    expect(check).toThrow(/files/);
    retained[key]=saved;
    live.files[key]="tamper";
    expect(check).toThrow(/files/);
  }
  const broken=at(5);
  delete broken.state.ready.news;
  broken.live.markers.news=broken.original.markers.news;
  broken.live.processes.news=broken.original.processes.news;
  expect(broken.check).toThrow(/order/);
});

it("allows heartbeat recovery only for the authenticated worker invocation",()=>{
  const {state,live,check}=at(2);
  state.starting={worker:"news",process:identity("news",2),started:1000};
  expect(check).toThrow(/identity/);
  live.processes.news=identity("news",2);
  expect(check()).toBe("news");
  state.starting.started=0;
  expect(check).toThrow(/transition/);
  delete state.starting;
  expect(check).toThrow(/identity/);
});

it("binds the plan to this attempt, original evidence, build, process, remote and current receipts",()=>{
  const {state,live}=at(6);
  const plan=(ledger="current",record="retained",remote=target,files=build)=>
    approvalDigest(target,remote,files,record,state,live,ledger);
  const original=plan();
  expect(plan()).toBe(original);
  expect(reservation(plan())).toBe(reservation(original));
  expect(reservation(plan("advanced"))).not.toBe(reservation(original));
  expect(plan("advanced")).not.toBe(original);
  expect(plan(undefined,"different")).not.toBe(original);
  expect(plan(undefined,undefined,baseline)).not.toBe(original);
  expect(plan(undefined,undefined,undefined,{...build,web:"other"})).not.toBe(original);
  state.attempt++;
  expect(plan()).not.toBe(original);
  state.attempt--;
  live.processes.host=identity("host",3);
  expect(plan()).not.toBe(original);
});


it("requires a heartbeat strictly newer than the observed new worker and no later than now",()=>{
  expect(freshHeartbeat(20,19,22)).toBe(false);
  expect(freshHeartbeat(20,20,22)).toBe(false);
  expect(freshHeartbeat(20,21,22)).toBe(true);
  expect(freshHeartbeat(20,21.5,22)).toBe(false);
  expect(freshHeartbeat(20,23,22)).toBe(false);
});

it("checks the exact notice method and all three independent storage probes",()=>{
  expect(compatibleRoute(405,"POST")).toBe(true);
  expect(compatibleRoute(405,"OPTIONS, POST")).toBe(true);
  for(const allow of [null,"","REPOST","POSTFIX","post","GET"])
    expect(compatibleRoute(405,allow)).toBe(false);
  for(const status of [200,401,403,404,500])expect(compatibleRoute(status,"POST")).toBe(false);
  const stores=["postgres","redis","clickhouse"].map(id=>({id,status:"available"}));
  expect(healthyStores([...stores,{id:"other",status:"unknown"}])).toBe(true);
  for(const store of stores){
    const rest=stores.filter(s=>s!==store);
    expect(healthyStores(rest)).toBe(false);
    expect(healthyStores([...stores,store])).toBe(false);
    for(const status of ["unavailable","unknown","notConfigured",undefined])
      expect(healthyStores([...rest,{...store,status}])).toBe(false);
  }
});

it("distinguishes a fresh clock from available worker output",()=>{
  const row={id:"newsWorker",heartbeat:"fresh",status:"available",observedAt:22,
    counters:{sources:10,failed_steps:0,failed_sources:0}};
  const check=(changes:object)=>healthyWorker("news",[{...row,...changes}],20,23);
  expect(check({})).toBe(true);
  for(const changed of [{id:"worker"},{status:"unavailable"},{heartbeat:"expired"},{observedAt:20},
    {counters:{}},{counters:{failed_steps:0}},{counters:{failed_steps:0,failed_sources:0}},
    {counters:{...row.counters,sources:0}},{counters:{...row.counters,sources:-1}},
    {counters:{...row.counters,failed_steps:1}},{counters:{...row.counters,failed_sources:1}}])
    expect(check(changed)).toBe(false);
  expect(healthyWorker("news",[row,row],20,23)).toBe(false);
  const factor={...row,id:"factorWorker",counters:{processed:0,failures:0,incomplete_families:0}};
  expect(healthyWorker("factor",[factor],20,23)).toBe(true);
  for(const changes of [{processed:-1},{processed:undefined},{processed:0.2},{processed:"0"},
    {failures:undefined},{failures:1},{incomplete_families:undefined},{incomplete_families:1}])
    expect(healthyWorker("factor",[{...factor,counters:{...factor.counters,...changes}}],20,23)).toBe(false);
  expect(healthyWorker("market",[{...row,id:"worker"}],20,23)).toBe(true);
  expect(healthyWorker("signal",[{...row,id:"signalWorker",counters:{failures:1}}],20,23)).toBe(false);
});

it("refuses an old sender with queued or ambiguous in-flight work and never retries an unknown",()=>{
  expect(legacyOutboxSafe([{status:"sent"},{status:"unknown"},{status:"failed"}])).toBe(true);
  for(const status of ["pending","sending","",undefined,1,"done"])
    expect(legacyOutboxSafe([{status:"sent"},{status}])).toBe(false);
});

it("allows only one system manager start after the persisted intent on the original boot",()=>{
  const before=identity("market",1),after=identity("market",2);
  const event={_BOOT_ID:after.boot,INVOCATION_ID:after.invocation,__MONOTONIC_TIMESTAMP:"2001"};
  const prior={...event,INVOCATION_ID:before.invocation,__MONOTONIC_TIMESTAMP:"1001"};
  expect(()=>checkLaunch(1800,before,after,[prior,event])).not.toThrow();
  const boot="12345678-1234-1234-1234-123456789abc";
  expect(()=>checkLaunch(1800,{...before,boot},{...after,boot},
    [{...event,_BOOT_ID:"12345678123412341234123456789abc"}])).not.toThrow();
  for(const rows of [[],[prior],[prior,event,event],[{...event,_BOOT_ID:"another"}],
    [{...event,INVOCATION_ID:"different"}],[{...event,__MONOTONIC_TIMESTAMP:"1900"}]])
    expect(()=>checkLaunch(1800,before,after,rows)).toThrow();
  expect(()=>checkLaunch(2000,before,after,[event])).toThrow();
  expect(()=>checkLaunch(1800,before,{...after,boot:"later"},[event])).toThrow();
});

it("retains the compatibility files before readiness and never equates a launch to a completed step",()=>{
  const {state,live,check,retained,original}=at(0);
  state.launch={key:"api",after:1500,job:"175"};
  expect(check).toThrow();
  live.markers.api=target;
  live.files.python=build.python;
  retained.python=original.files.python;
  expect(check).toThrow();
  live.processes.api=identity("api",2);
  expect(check()).toBe("api");
  state.launch.after=2001;
  expect(check).toThrow();
  const worker=at(2);
  worker.state.launch={key:"news",after:1500,job:"176"};
  expect(worker.check).toThrow();
  worker.live.processes.news=identity("news",2);
  expect(worker.check()).toBe("news");
  worker.state.launch.key="factor";
  expect(worker.check).toThrow();
  const rollback=at(0);
  rollback.live.processes.api=identity("api",2);
  expect(rollback.check).toThrow();
  rollback.state.apiFallback=identity("api",2);
  expect(rollback.check()).toBe("api");
  rollback.live.processes.api=identity("api",3);
  expect(rollback.check).toThrow();
});

it("pins protocol readiness to the same job and forbids rollback on a subsequent storage timeout",()=>{
  const {state,live,retained,original,check}=at(0),active=identity("api",2);
  state.apiStopping={process:original.processes.api,since:1200};
  state.launch={key:"api",after:1300,job:"100",process:active};
  live.markers.api=target;
  live.files.python=build.python;
  retained.python=original.files.python;
  live.processes.api=active;
  expect(check()).toBe("api");
  live.processes.api=identity("api",3);
  expect(check).toThrow();
  live.processes.api=active;
  state.apiRollback={process:active,since:2100};
  expect(check).toThrow();
  const pending=at(2);
  pending.state.launch={key:"news",after:1500,job:"176",process:identity("news",2)};
  pending.live.processes.news=identity("news",2);
  expect(pending.check).toThrow();
});

it("limits the migration to the inspected incident including the linked scan receipt",()=>{
  const known={version:6571,receipts:34,addedEvents:31,events:36,originals:7,scans:1};
  expect(()=>incidentCounts(known)).not.toThrow();
  for(const [k,n] of Object.entries(known))for(const value of [n-1,n+1])
    expect(()=>incidentCounts({...known,[k]:value})).toThrow();
});

it("binds the launch to the exact systemd job, not another start in the same interval",()=>{
  const before=identity("market",1),after=identity("market",2);
  const event={_BOOT_ID:after.boot,INVOCATION_ID:after.invocation,__MONOTONIC_TIMESTAMP:"2001",
    JOB_TYPE:"start",JOB_ID:"705",JOB_RESULT:"done"};
  const job=launchJob({type:"o",data:["/org/freedesktop/systemd1/job/705"]});
  expect(job).toEqual("705");
  for(const data of [[],["/other/705"],["/org/freedesktop/systemd1/job/0"],["1","2"]])
    expect(()=>launchJob({type:"o",data})).toThrow();
  expect(()=>checkLaunch(1800,before,after,[event],job)).not.toThrow();
  for(const change of [{JOB_TYPE:"restart"},{JOB_ID:"706"},{JOB_RESULT:"failed"},{JOB_ID:undefined}])
    expect(()=>checkLaunch(1800,before,after,[{...event,...change}],job)).toThrow();
  const {state,live,check}=at(2);
  state.launch={key:"news",after:1500};
  expect(check()).toBe("news");
  live.processes.news=identity("news",2);
  expect(check).toThrow();
});

it("accepts an authenticated inactive API and a placed worker marker only during their own steps",()=>{
  const {state,live,original,retained,check}=at(0);
  const previous=original.processes.api;
  state.apiStopping={process:previous,since:1800};
  expect(check()).toBe("api");
  live.processes.api={...previous,pid:"0"};
  expect(check()).toBe("api");
  live.markers.api=target;
  expect(check).toThrow();
  live.files.python=build.python;
  retained.python=original.files.python;
  expect(check()).toBe("api");
  live.processes.api=previous;
  expect(check).toThrow();
  const pending=at(2);
  pending.state.starting={worker:"news",process:identity("news",2),started:1500};
  pending.live.processes.news=pending.state.starting.process;
  pending.live.markers.news=target;
  expect(pending.check).toThrow();
  pending.state.starting.marking=true;
  expect(pending.check()).toBe("news");
  pending.live.processes.news=identity("news",3);
  expect(pending.check).toThrow();
});

it("requires the failed compatibility process, both file sets and the original sender job on rollback",()=>{
  const {state,live,retained,original,check}=at(0);
  const next=identity("api",2);
  state.launch={key:"api",after:1300,job:"100"};
  state.apiRollback={process:next,since:2100};
  live.markers.api=target;
  live.files.python=build.python;
  retained.python=original.files.python;
  live.processes.api=next;
  expect(check()).toBe("api");
  live.processes.api={...next,pid:"0"};
  expect(check()).toBe("api");
  live.markers.api=original.markers.api;
  live.files.python=original.files.python;
  retained.python=build.python;
  expect(check).toThrow();
  state.apiRollback.restore=true;
  expect(check()).toBe("api");
  live.processes.api=identity("api",3);
  expect(check).toThrow();
  state.apiRollback.restart={after:2500,job:"104"};
  expect(check()).toBe("api");
  live.processes.api=next;
  expect(check).toThrow();
  state.apiRollback.restart.after=3100;
  live.processes.api=identity("api",3);
  expect(check).toThrow();
});

it("separately binds the compatibility and recovery starts across a saved rollback",()=>{
  const first=identity("api",1),next=identity("api",2),last=identity("api",3);
  const entries=[{_BOOT_ID:next.boot,INVOCATION_ID:next.invocation,__MONOTONIC_TIMESTAMP:"2001",
    JOB_TYPE:"start",JOB_ID:"321",JOB_RESULT:"done"},{_BOOT_ID:last.boot,INVOCATION_ID:last.invocation,
    __MONOTONIC_TIMESTAMP:"3001",JOB_TYPE:"start",JOB_ID:"325",JOB_RESULT:"done"}];
  expect(()=>checkLaunch(1500,first,next,entries,"321")).toThrow();
  expect(()=>checkLaunch(1500,first,next,entries,"321",2500)).not.toThrow();
  expect(()=>checkLaunch(2500,next,last,entries,"325")).not.toThrow();
  for(const at of [1800,2000,2001,2200,2500,2600,3001]){
    const other=entries.concat({...entries[0],__MONOTONIC_TIMESTAMP:String(at)});
    expect(()=>{checkLaunch(1500,first,next,other,"321",2500);checkLaunch(2500,next,last,other,"325");}).toThrow();
  }
  expect(()=>checkLaunch(1500,first,{...next,pid:"0"},entries,"321",2500)).toThrow();
});

it("can restore after a proven API launch failure, never after an unrelated failed job",()=>{
  const {state,original,live,retained,check}=at(0);
  state.apiStopping={process:original.processes.api,since:1200};
  state.launch={key:"api",after:1300,job:"100"};
  live.markers.api=target;
  live.files.python=build.python;
  retained.python=original.files.python;
  const failed={...identity("api",2),start:"0",pid:"0",failedJob:"100"};
  live.processes.api=failed;
  expect(check()).toBe("api");
  live.processes.api={...failed,failedJob:"101"};
  expect(check).toThrow();
  live.processes.api=failed;
  state.apiRollback={process:failed,since:2100,restore:false};
  expect(check()).toBe("api");
  state.apiRollback.restart={after:2300,job:"102"};
  expect(check).toThrow();
  live.processes.api=identity("api",3);
  expect(check()).toBe("api");
  state.apiRollback.restart.job="100";
  expect(check).toThrow();
  state.apiRollback.restart.job="102";
  state.apiRollback.restore=true;
  expect(check).toThrow();
});

it("admits exactly a prefix of completed renames and at most one open destination",()=>{
  for(const count of [2,19]){
    for(let n=0;n<=2*count;n++){
      const phases=Array.from({length:count},(_,i)=>Math.min(2,Math.max(0,n-i*2)));
      expect(moveProgress(phases)).toEqual(n);
    }
  }
  for(const phases of [[],[0,1],[0,2],[1,2],[2,1,1],[2,0,1],[2,0,2],[1,-1],[3],[1.5]])
    expect(()=>moveProgress(phases)).toThrow();
  for(let mask=0;mask<8;mask++){
    const position=()=>slotPhase(!!(mask&4),!!(mask&2),!!(mask&1));
    if(mask===6)expect(position()).toBe(0);
    else if(mask===5)expect(position()).toBe(1);
    else if(mask===3)expect(position()).toBe(2);
    else expect(position).toThrow();
  }
});

it("can resume a file swap only in a verified stopped stage, bound to both sets and their direction",()=>{
  const {state,original,live,retained,check}=at(0);
  const previous=original.processes.api;
  state.apiStopping={process:previous,since:1800};
  state.moving={step:"api",restore:false};
  expect(check).toThrow();
  live.moving={...state.moving,position:3};
  expect(check).toThrow();
  live.processes.api={...previous,pid:"0"};
  expect(check()).toBe("api");
  live.moving.restore=true;
  expect(check).toThrow();
  live.moving.restore=false;
  retained.python="tampered";
  expect(check).toThrow();
  retained.python=build.python;
  live.moving.position=-1;
  expect(check).toThrow();
  live.moving.position=38;
  expect(check()).toBe("api");
  state.moving.restore=live.moving.restore=true;
  expect(check).toThrow();
  const next=identity("api",2);
  live.processes.api={...next,pid:"0"};
  state.launch={key:"api",after:1900,job:"100"};
  state.apiRollback={process:next,since:2100,restore:true};
  live.markers.api=target;
  live.files.python=build.python;
  retained.python=original.files.python;
  expect(check()).toBe("api");
  state.apiRollback.restart={after:2200};
  expect(check).toThrow();
});
