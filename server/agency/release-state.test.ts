import {expect,it} from "vitest";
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
