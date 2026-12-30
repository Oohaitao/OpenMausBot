import {expect,it} from "vitest";
import type {Mandate} from "../../shared/agency.ts";
import {captureDelta, checkFailedStart, hostStop, inactiveHost, rebuildDelta, transferAction} from "../../scripts/host-transfer.ts";
import {baseline,nextStage,services,type Identity,type Layout,type ResumeState} from "../../scripts/north-star-state.ts";

const process:Identity={pid:"17",start:"100",invocation:"1".repeat(32),boot:"boot"};
const binding={release:"a".repeat(64),process,source:"base",transfer:"delta",terminal:"done"};
const intent=hostStop(binding,200,300,"target");
const inactive={ActiveState:"inactive",SubState:"dead",Job:"",Result:"success",MainPID:"0",ControlPID:"0",
  ExecMainPID:process.pid,ExecMainStartTimestampMonotonic:process.start,InvocationID:process.invocation,
  ActiveExitTimestampMonotonic:"201",ExecMainExitTimestampMonotonic:"202",InactiveEnterTimestampMonotonic:"203"};

it("recognizes the stopped invocation only after its saved intent on this boot",()=>{
  const read=(data:Record<string,string>,boot=process.boot)=>inactiveHost(intent,data,boot);
  expect(read(inactive)).toEqual({...process,pid:"0"});
  for(const change of [{MainPID:"1"},{ControlPID:"1"},{ActiveState:"failed"},{SubState:"running"},
    {Result:"failed"},{Job:"pending"},{ExecMainPID:"27"},{ExecMainStartTimestampMonotonic:"101"},
    {InvocationID:""},{InvocationID:"2".repeat(32)},{ActiveExitTimestampMonotonic:"199"},
    {ExecMainExitTimestampMonotonic:"200"},{InactiveEnterTimestampMonotonic:"201"}])
    expect(()=>read({...inactive,...change})).toThrow();
  expect(()=>read(inactive,"new boot")).toThrow();
});

function hostStage(){
  const build={host:"new",web:"new",python:"new"};
  const original:Layout={files:{host:"old",web:"old",python:"old"},shared:"932f31a0aa6268a461eeed9eb9b6f377df46ab5d",
    markers:{host:baseline,web:baseline,api:baseline,news:"0d8f3a7779eab62ea38936bbbdf224b23d810e42",
      market:null,factor:null,signal:null},
    processes:Object.fromEntries(services.map(s=>[s,process])) as Layout["processes"]};
  const live=structuredClone(original),retained={...build,python:"old"};
  const state:ResumeState={attempt:1,web:false,ready:{},stopping:intent,
    terminal:{} as NonNullable<ResumeState["terminal"]>};
  for(const s of services)if(s!=="host"){
    state.ready[s]=live.processes[s]={...process,start:"101",pid:"22",invocation:"2".repeat(32)};
    live.markers[s]="new";
  }
  live.files.python="new";
  const check=()=>nextStage("new",build,original,state,live,retained);
  return {live,state,retained,check};
}

it("admits an interrupted host stop only at its own stage with the recorded process and file sets",()=>{
  const {live,state,check}=hostStage();
  expect(check()).toBe("host");
  live.processes.host=inactiveHost(intent,inactive,process.boot);
  expect(check()).toBe("host");
  delete state.stopping;
  expect(check).toThrow();
  state.stopping=intent;
  for(const change of [{boot:"different"},{pid:"19"},{start:"101"},{invocation:"other"}]){
    live.processes.host={...process,pid:"0",...change};
    expect(check).toThrow();
  }
  live.processes.host={...process,pid:"0"};
  live.files.host="new";
  expect(check).toThrow();
  live.files.host="old";
  delete state.terminal;
  expect(check).toThrow();
});

it("resumes either side of the file swap and accepts only the recorded new host after its launch",()=>{
  const {state,live,retained,check}=hostStage();
  const active={...process,pid:"71",invocation:"4".repeat(32),start:"240"};
  state.hostStart={after:225};
  expect(check).toThrow();
  live.processes.host=inactiveHost(intent,inactive,process.boot);
  expect(check()).toBe("host");
  live.markers.host="new";
  expect(check).toThrow();
  live.files.host="new";
  retained.host="old";
  expect(check()).toBe("host");
  live.processes.host=active;
  expect(check).toThrow();
  state.hostStart.job="0";
  expect(check).toThrow();
  state.hostStart.job="21";
  expect(check()).toBe("host");
  state.hostStart.process=active;
  expect(check()).toBe("host");
  for(const change of [{pid:"0"},{pid:"72"},{start:"242"},{boot:"later"},{invocation:"other"}]){
    live.processes.host={...active,...change};
    expect(check).toThrow();
  }
  live.processes.host=active;
  state.hostStart.after=250;
  expect(check).toThrow();
  state.hostStart.after=225;
  delete state.stopping;
  expect(check).toThrow();
});

const launch={after:225,job:"21"};
const failed={...inactive,ActiveState:"failed",SubState:"failed",Result:"exit-code",NRestarts:"0",
  ActiveEnterTimestampMonotonic:"100",ExecMainStartTimestampMonotonic:"230",
  InactiveEnterTimestampMonotonic:"241",InvocationID:"4".repeat(32)};
const record={JOB_TYPE:"start",JOB_RESULT:"failed",JOB_ID:launch.job,_BOOT_ID:process.boot,
  INVOCATION_ID:failed.InvocationID,__MONOTONIC_TIMESTAMP:"242",MESSAGE_ID:"be02cf6855d2428ba40df7e9d022f03d"};
it("requires a unique failed PID 1 job and no successful start, pending operation or automatic retry",()=>{
  const read=(data=failed,rows=[record])=>checkFailedStart(process,launch,data,process.boot,rows);
  expect(read()).toMatchObject({pid:"0",failedJob:"21",invocation:failed.InvocationID});
  for(const change of [{ActiveState:"active"},{SubState:"auto-restart"},{Result:"success"},{Job:"1"},
    {MainPID:"25"},{ControlPID:"25"},{NRestarts:"1"},{ActiveEnterTimestampMonotonic:"235"},
    {InactiveEnterTimestampMonotonic:"224"},{InvocationID:process.invocation}])
    expect(()=>read({...failed,...change})).toThrow();
  for(const change of [{JOB_TYPE:"stop"},{JOB_ID:"22"},{JOB_RESULT:"done"},{_BOOT_ID:"another"},
    {INVOCATION_ID:""},{__MONOTONIC_TIMESTAMP:"225"},{MESSAGE_ID:"39f53479d3a045ac8e11786248231fbf"}])
    expect(()=>read(failed,[{...record,...change}])).toThrow();
  expect(()=>read(failed,[record,record])).toThrow();
  expect(()=>read(failed,[])).toThrow();
  expect(()=>checkFailedStart(process,{...launch,process},failed,process.boot,[record])).toThrow();
});

it("binds rollback to the failed invocation and slots, never accepting a different restart",()=>{
  const {live,state,retained,check}=hostStage();
  state.hostStart={...launch};
  live.markers.host=live.files.host="new";
  retained.host="old";
  const failure=checkFailedStart(process,launch,failed,process.boot,[record]);
  live.processes.host=failure;
  expect(check()).toBe("host");
  live.processes.host={...failure,failedJob:"22"};
  expect(check).toThrow();
  live.processes.host=failure;
  state.hostRollback={failed:failure,after:250};
  expect(check()).toBe("host");
  live.markers.host=baseline;
  live.files.host="old";
  retained.host="new";
  expect(check()).toBe("host");
  state.hostRollback.job="30";
  expect(check).toThrow();
  live.processes.host={...process,pid:"27",start:"278",invocation:"5".repeat(32)};
  state.hostRollback.process=live.processes.host;
  expect(check()).toBe("host");
  live.processes.host={...live.processes.host,pid:"28"};
  expect(check).toThrow();
});

it("binds the intent to one release, process, projection, transfer, terminal and timestamps",()=>{
  for(const change of [{release:"b".repeat(64)},{source:"new"},{transfer:"new"},{terminal:"new"},
    {process:{...process,pid:"18"}},{process:{...process,boot:"other"}}])
    expect(hostStop({...binding,...change},200,300,"target").binding).not.toBe(intent.binding);
  for(const item of [hostStop(binding,201,300,"target"),hostStop(binding,200,301,"target"),
    hostStop(binding,200,300,"other")])expect(item.binding).not.toBe(intent.binding);
  expect(()=>hostStop(binding,100,300,"target")).toThrow();
});

it("allows one append only from the exact original and never appends on fallback",()=>{
  const action=(version:number,hash:string,fallback=false)=>transferAction(12,"base",intent,version,hash,fallback);
  expect(action(12,"base")).toBe("append");
  expect(action(13,"target")).toBe("committed");
  expect(action(13,"target",true)).toBe("committed");
  expect(()=>action(12,"base",true)).toThrow();
  for(const [version,hash] of [[12,"changed"],[12,"target"],[13,"base"],[13,"partial"],[14,"target"]] as const)
    expect(()=>action(version,hash)).toThrow();
});

it("projects only the new scan, question, work, ordered events and receipts from the live read",()=>{
  const before={id:"original",updated:5,scan:{at:1},work:[{id:"prior"}],questions:[{id:"old"}],
    views:[{id:"v",executions:[{event:1}]},{id:"other"}],receipts:[{id:"r"}]} as unknown as Mandate;
  const live={...before,scan:{at:2},work:[...before.work,{id:"new"}],questions:[...before.questions,{id:"q"}],
    views:[{id:"v",executions:[{event:1},{event:3},{event:5}]},{id:"other",executions:[{event:4}]}],
    receipts:[...before.receipts,{id:"n"},{id:"m"}]} as unknown as Mandate;
  const copy=structuredClone(before);
  const delta=captureDelta(before,live);
  expect(delta).toStrictEqual({scan:{at:2},work:[{id:"new"}],questions:[{id:"q"}],
    events:[{view:"v",event:{event:3}},{view:"v",event:{event:5}},{view:"other",event:{event:4}}],
    receipts:[{id:"n"},{id:"m"}]});
  expect(rebuildDelta(before,JSON.parse(JSON.stringify(delta)))).toStrictEqual(live);
  expect(before).toStrictEqual(copy);
  expect(()=>captureDelta(before,{...live,updated:6})).toThrow();
  expect(()=>captureDelta(before,{...live,receipts:[...live.receipts].reverse()})).toThrow();
  expect(()=>captureDelta(before,{...live,work:[...live.work,...live.work]})).toThrow();
  expect(()=>rebuildDelta(before,{...delta,events:[{...delta.events[0],view:"unknown"}]})).toThrow();
});
