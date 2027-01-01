import {expect,it} from "vitest";
import type {Report,Work,Receipt} from "../../shared/agency.ts";
import {waitRun,waitEvidence,waitProblem} from "./wait-investigation.ts";
import {reflectionResult,reconcileReflection} from "./reflection-status.ts";

const w:Work={id:"w",state:"done",task:"Assess",at:1,event:"watch",revision:1};
const v:Report={id:"1",work:w.id,at:1000,action:"wait",claim:"等待核实",counter:"Opposing close",change:"New evidence",
  invalidation:"A reversal",uses:[],revision:1,next:{kind:"bar",reason:"Next close"}};
const works=Array.from({length:8},(_,i)=>({...w,id:"w"+i}));
const views=works.map((j,i)=>({...v,id:String(i),work:j.id,at:1000*i}));
const ref:Receipt={id:"m",status:"reflection_available",ref:"business/research/w",kind:"memory",at:1,action:"Review",work:"w"};

it("starts on the fourth regular wait, deduplicates only the same event, and admits recurrence",()=>{
  const run=(count:number,work=works)=>waitRun(work,views.slice(0,count),1);
  expect(run(3)).toEqual([]);
  expect(run(4)).toEqual(["0","1","2","3"]);
  expect(run(5)).toEqual([]);
  expect(run(8)).toEqual(["4","5","6","7"]);
  for(const mark of [{once:true},{trigger:"reserve"},{trigger:"paper"},{scenario:{reserve:0}},{revisit:true},
    {trigger:"ask"},{parent:"independent"},{trigger:"wait_investigation"},{revision:2}]){
    expect(run(4,[{...works[0],...mark},...works.slice(1)])).toEqual([]);
  }
  expect(waitRun(works,[views[0],{...views[1],action:"hold"},...views.slice(2,4)],1)).toEqual([]);
  expect(waitRun(works,[views[0],{...views[1],action:"unresolved"},...views.slice(2,4)],1)).toHaveLength(4);
});

it("requires a separate time-visible fact or changed computable costs, invalidation and next step",()=>{
  const price={kind:"price" as const,direction:"above" as const,price:2,product:"asset",reason:"Test"};
  const hit={...w,wake:price,wakeCause:"market" as const,hit:{product:"asset",observed:3,close_at:600,available_at:600}};
  const prior={at:300000,cost:10},current={at:600000,cost:10};
  const c={t:300,close_at:600,available_at:600,o:1,c:3,h:3,l:1,v:20,q:24,session:"UTC"};
  const facts=waitEvidence(hit,prior,current,[c,{...c,close_at:660,available_at:660}]);
  expect(facts.some(f=>f.field==="close" || f.at>600 || f.field==="cost")).toBe(false);
  expect(waitEvidence(hit,prior,{...current,cost:12},[])).toMatchObject([{field:"cost",change:2}]);
  const basis=facts.find(f=>f.field==="volume")!.id;
  const valid={...v,waitReview:{basis,reason:"New volume",disposition:"retain" as const}};
  expect(waitProblem(hit,valid,facts)).toBeUndefined();
  for(const bad of [v,{...valid,invalidation:""},{...valid,next:{kind:"none" as const,reason:""}},
     {...valid,waitReview:{...valid.waitReview,basis:"unavailable"}}])
    expect(waitProblem(hit,bad,facts)).toBeTruthy();
  expect(waitProblem({...hit,wakeCause:"deadline",hit:undefined},v,[])).toBeUndefined();
});

it("keeps memory rejection reasons and reconciles only a matching source without resending",()=>{
  const denied=reflectionResult(undefined,"invalid_source");
  expect(denied).toMatchObject({status:"reflection_rejected",reflectionReason:"invalid_source"});
  expect(reflectionResult(undefined,"untrusted payload").reflectionReason).toBe("rejected");
  const missing={...ref,...reflectionResult(undefined)};
  expect(missing).toMatchObject({status:"reflection_unconfirmed",reflectionReason:"no_receipt"});
  expect(reconcileReflection(missing,{source:"different",status:"committed"})).toBe(false);
  expect(reconcileReflection(missing,{source:ref.ref!,status:"pending"})).toBe(true);
  expect(missing.status).toBe("reflection_pending");
  expect(reconcileReflection(missing,{source:ref.ref!,status:"committed"})).toBe(true);
  expect(missing.status).toBe("reflection_reviewed");
  expect(reconcileReflection(missing,{source:ref.ref!,status:"committed"})).toBe(false);
});
