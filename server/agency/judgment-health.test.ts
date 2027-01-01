import {describe,expect,it} from "vitest";
import type {Receipt,Work,Report} from "../../shared/agency.ts";
import {judgmentText} from "../../shared/agency.ts";
import {judgmentHealth,judgmentTransitions,requestBarrier,requestSignature,uncertainInference} from "./judgment-health.ts";
import {isRetryableInferenceError} from "./inference-breaker.ts";

const watch:Work={id:"review",revision:3,at:10,state:"waiting",task:"Review",event:"review",question:"q",
  wake:{kind:"time",at:90,deadline:100,reason:"Review"}};
const report=(work:string):Report=>({id:"v"+work,revision:3,work,at:94,claim:"等待下一根收盘",action:"wait",
  counter:"Reversal",invalidation:"Break",change:"Stable",uses:[],next:{kind:"bar",reason:"Check"}});
const model:Receipt={work:watch.id,id:"r",at:91,kind:"model",status:"received",action:"Judge",source:"api",result:"a",input:"i"};
const done:Work={...watch,id:"other",state:"done",question:"other"};
const chosen={instanceId:"route",model:"lead"};
const sign=(at:number,guide="system")=>requestSignature(chosen,{model:"lead",messages:[
  {role:"system",content:guide},{role:"user",content:JSON.stringify({now:at,goal:"goal"})}]});

describe("standing investment judgment health",()=>{
  it("separates a scheduled wait from the first missed deadline, even with later replies",()=>{
    const input={work:[watch,done],views:[report(done.id)],receipts:[model]};
    const status=judgmentHealth({...input,views:[],receipts:[]},3,89);
    expect(status.state).toBe("waiting");
    expect(judgmentHealth({...input,views:[],receipts:[]},3,90)).toMatchObject({
      state:"blocked",due:90,work:watch.id,inference:"idle"});
    expect(judgmentHealth(input,3,95)).toMatchObject({state:"blocked",work:watch.id,inference:"received"});
    expect(judgmentText(judgmentHealth(input,3,95))).toContain("判断受阻");
    expect(judgmentHealth({...input,work:[{...watch,state:"done"}]},3,95).state).toBe("blocked");
    expect(judgmentHealth({...input,work:[{...watch,state:"done"}],views:[{...report(watch.id),withdrawn:95}]},3,95).state).toBe("blocked");
    expect(judgmentHealth({...input,work:[{...watch,state:"done"}],views:[report(watch.id)]},3,95).state).toBe("current");
  });
  it("keeps the original failure across correction, records a single verified recovery",()=>{
    const bad:Receipt={...model,id:"c",ref:model.id,status:"correcting",kind:"event"};
    const work=[{...watch,state:"ready" as const}];
    const input={work,receipts:[model,bad],views:[]};
    expect(judgmentHealth(input,3,93)).toMatchObject({state:"blocked",inference:"invalid",work:watch.id});
    const [event]=judgmentTransitions(input,3,93);
    expect(event.status).toBe("judgment_blocked");
    const receipts=[...input.receipts,{...event,id:"blocked",at:93}];
    expect(judgmentTransitions({...input,receipts},3,94)).toEqual([]);
    const recovered={work:[{...watch,state:"done" as const}],receipts:[...receipts,{...model,id:"final"}],views:[report(watch.id)]};
    const recovery=judgmentTransitions(recovered,3,95);
    expect(recovery).toMatchObject([{work:watch.id,ref:report(watch.id).id,status:"judgment_recovered"}]);
    expect(judgmentTransitions({...recovered,receipts:[...recovered.receipts,{...recovery[0],id:"ok",at:95}]},3,95)).toEqual([]);
  });
  it("ignores other domains of work, retired obligations and routine triage",()=>{
    for(const delta of [{trigger:"paper"},{trigger:"reserve"},{once:true},{revisit:true},{scenario:{reserve:0}},
      {parent:"root"},{revision:2},{state:"cancelled" as const}]){
      expect(judgmentHealth({work:[{...watch,...delta}],views:[],receipts:[model]},3,100).state).toBe("pending");
    }
    expect(judgmentHealth({work:[{...done,wake:undefined,trigger:"scan"}],views:[],receipts:[
      {...model,work:done.id,kind:"event",trigger:"triage",status:"quiet"}]},3,100).state).toBe("pending");
  });
  it("does not call timeouts, interrupted streams or ambiguous requests safe retries",()=>{
    for(const status of ["requested","unavailable","professional_provider_unknown","professional_provider_timeout",
      "professional_deadline_exceeded","professional_provider_connection","professional_provider_stream_interrupted",
      "professional_provider_http_504","professional_provider_http_408"]){
      expect(uncertainInference(status)).toBe(true);
      expect(isRetryableInferenceError(status)).toBe(false);
      expect(requestBarrier([{...model,status}],watch,sign(10,"changed"))).toBe("unknown");
    }
    for(const code of ["429","503"])expect(isRetryableInferenceError("professional_provider_http_"+code)).toBe(true);
  });
  it("refuses a previously rejected protocol despite clock churn, permits a corrected request once",()=>{
    const rejected:Receipt={...model,status:"professional_provider_http_400",signature:sign(90)};
    expect(requestBarrier([rejected],watch,sign(91))).toBe("rejected");
    expect(requestBarrier([rejected],watch,sign(91,"repaired"))).toBeUndefined();
    expect(requestBarrier([rejected,{...model,status:"professional_provider_http_400",signature:sign(91,"repaired")}],
      watch,sign(99))).toBe("rejected");
    expect(requestBarrier([{...model,signature:sign(90)},{...model,kind:"event",status:"correcting",ref:model.id}],
      watch,sign(91))).toBe("invalid");
    expect(requestBarrier([{...model,work:"other",status:"requested"}],watch,sign(91))).toBeUndefined();
  });
});

it("halts a recurring HTTP 400 on the same contract across new scans and does not replay unresolved input",()=>{
  const receipts=["old","new"].map((work,i)=>({...model,work,status:"professional_provider_http_400",
    signature:"bad-"+i,requestContract:"same"}));
  expect(requestBarrier(receipts,watch,"other","same")).toBe("rejected");
  expect(requestBarrier(receipts,watch,"other","repaired")).toBeUndefined();
  expect(requestBarrier([{...model,work:"old",status:"requested",signature:"same"}],watch,"same")).toBe("unknown");
});
