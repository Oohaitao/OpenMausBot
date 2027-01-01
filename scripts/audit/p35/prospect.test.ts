import {expect,it} from "vitest";
import {grid} from "./prospect-calendar.ts";
import {fixedRoute} from "./fixed-route.ts";
import {memory} from "./context.ts";
import {actualGoal} from "./goal.ts";
import {loadFrame,verifyFrame,offers,decision,request,arms,form,review,type Answer} from "./prospect.ts";
import {jsonSchema} from "./blind-attempt.ts";
import {horizon,read,path} from "./partition.ts";
import {accept} from "./prospect-attempt.ts";
import {prereq} from "./prospect-judge.ts";
import {key} from "./run.ts";
import {existsSync} from "node:fs";

const evidence=()=>loadFrame("development",0,0);
const base:Answer={choice:"wait",bias:"neutral",reason:"confirmation",caseFor:"Recovery above the last high",
  counter:"Long wick",why:"Check follow through",watch:{field:"buyer3",op:"gt",value:.55},ticket:null};
const action:Answer={...base,choice:"commit",watch:null,ticket:{side:"long",mode:"calibrated",
  lots:4,trigger:0,limit:0,stop:47000,take:51000}};

it("binds both policy arms to the same fresh data, goal and private revisions, never a live route",async()=>{
  const f=evidence(),b=fixedRoute().book;
  const lessons=await memory(b,horizon),goal=actualGoal(b).goal;
  const [a,d,c]=(["V0","V2","V1"] as const).map(arm=>request(arm,f,0,goal,lessons));
  expect(a.facts).toEqual(d.facts);
  expect(a.lessons).toEqual(d.lessons);
  expect(a.lessons).toHaveLength(2);
  expect(a.goal===goal&&a.goal===d.goal&&c.goal===goal).toBeTruthy();
  expect(a.options).toBeUndefined();
  expect(c.options).toHaveLength(2);
  expect(d.options).toHaveLength(4);
  expect(c.evidence).toBeUndefined();
  expect(a.evidence).toBeUndefined();
  expect(d.evidence).toHaveLength(2);
  expect(a.previous).toBeUndefined();
  expect(JSON.stringify(jsonSchema(form))).not.toContain("identity");
  expect(()=>verifyFrame(f,grid[0],0)).toThrow();
  const late=structuredClone(f);
  late.facts.three[0][1]=late.facts.cut+1;
  expect(()=>verifyFrame(late,{...grid[0],start:f.facts.cut-4560,cuts:[f.facts.cut],exit:f.facts.exit},0)).toThrow();
});
it("separates waiting, a non-operative proposal, and explicit advance instructions",()=>{
  const f=evidence(),d=decision("V2",f,0,action);
  expect(d.error).toBeNull();
  expect(d.affected).toBe(true);
  expect(d.instruction).toMatchObject({source:"close",direction:"above",life:42,lots:4});
  const gate=Math.max(...f.facts.three.slice(-5).map(x=>x[3]));
  expect(d.instruction!.price).toBe(gate);
  expect(d.instruction!.limit).toBe(Math.round(gate*1.0022*10)/10);
  expect(decision("V0",f,0,action).instruction).toBeNull();
  expect(decision("V1",f,0,action).instruction).toBeNull();
  const candidate=decision("V2",f,0,{...base,ticket:action.ticket});
  expect(candidate).toMatchObject({affected:false,follow:true,instruction:null,alternative:d.instruction});
  expect(decision("V0",f,0,base)).toMatchObject({follow:true,alternative:null,error:null,instruction:null});
  expect(decision("V0",f,2,{...base,watch:null})).toMatchObject({follow:false,error:null});
  expect(decision("V2",f,0,{...base,watch:null}).error).toBeTruthy();
  expect(decision("V2",f,0,undefined)).toMatchObject({follow:false,error:"missing",choice:null});
  const next=loadFrame("development",0,1),v=next.facts.three.at(-1)![7];
  expect(review(next,base)).toMatchObject({observed:v,met:v>.55});
});
it("checks fixed risk before execution without silently repricing a plan",()=>{
  const f=evidence();
  const t=action.ticket!;
  for(const change of [{lots:500},{stop:1},{take:40000},{limit:10},{lots:0},{lots:2.5},{trigger:1}]){
    const x=decision("V2",f,0,{...action,ticket:{...t,...change}});
    expect(x.error).toBeTruthy();
    expect(x.instruction).toBeNull();
  }
  const a:Answer={...action,choice:"act",ticket:{...t,mode:"now",limit:49000}};
  expect(decision("V0",f,0,a).instruction).toMatchObject({direction:"now",limit:49000,life:3});
  expect(decision("V2",f,0,a).instruction).toEqual(decision("V0",f,0,a).instruction);
  expect(decision("V2",f,0,{...a,choice:"pass"}).error).toBeTruthy();
  expect(offers(f,0,false).map(o=>o.mode)).toEqual(["range","range"]);
});
it("does not add reviews for closed questions or allow another arm to use a prior",()=>{
  expect(arms("prospect-1",0,0,[])).toEqual(["V0","V2"]);
  expect(arms("prospect-1",1,0,[])).toEqual(["V2","V0"]);
  expect(arms("prospect-1",2,1,["V0"])).toEqual(["V0"]);
  expect(arms("prospect-1",2,2,[])).toEqual([]);
  expect(arms("prospect-1-v1",0,0,[])).toEqual(["V1"]);
  expect(()=>arms("other",0,1,[])).toThrow();
  expect(()=>arms("prospect-1",3,0,[])).toThrow();
});
it("does not reuse a rejected answer, accept unverified cache counters or change identity",()=>{
  const {reply}=read(key(0)+".0.result"),{b}=fixedRoute();
  expect(accept(reply,b)).toEqual({error:"multiple_turns_and_cache"});
  expect(accept({...reply,turns:1},b)).toEqual({error:"cached_input"});
  for(const change of [{steps:["tool"]},{actualModel:"other"},{selected:"other"},{route:{}},
    {turns:1,usage:{...reply.usage,cachedInput:undefined}}]){
    expect(()=>accept({...reply,...change},b)).toThrow();
  }
  expect(prereq("prospect-1")).toBeNull();
  if(!existsSync(path("prospect-1-score.json"))||!read(path("prospect-1-score.json")).gate.needV1)
    expect(()=>prereq("prospect-1-v1")).toThrow();
});
