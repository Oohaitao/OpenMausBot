import {expect,it} from "vitest";
import {chronologicalPairs,completeGroups,groupProgress,pairProgress,type Entry,type Trial} from "./t09-cohorts.ts";

// Pure time and identity constraints. No test receipts or storage.
function trial(n:number,method="x",stratum="a",group="g"):Trial {
  const t=n*1000, name=String(n);
  return {key:name,group,status:"compared",reason:"bound",binding:"bound-"+name,
    metrics:{tokens:100-n,usdHex:"3ff0000000000000",elapsedMs:100,tools:2,memoryCalls:1,
      failures:0,manual:0,duplicates:0,recurrences:0,accepted:true,negative:false,quality:true,freshCounterexample:true},
    who:{scope:"s",work:"w"+name,started:t*1000,roots:["r"+name],event:"e"+name,
      question:"q"+name,mandate:"m",topic:undefined,origin:undefined},
    method:{method,signature:"sig",version:"v",criterion:"rule",job:"job-"+name,input:"program-"+name,
      observation:"obs-"+name,start:t-100,end:t-20,cutoff:t-20,at:t*1000+100,seal:"method-"+name},
    cost:{input:"cost-"+name,snapshot:"snapshot-"+name,group:stratum,from:t-20,until:t+50,at:t*1000+120,required:["bars"],
      report:"report-"+name,view:"view-"+name,seal:"freeze-"+name,settledAt:(t+51)*1000}};
}

const pairs=(...items:Trial[])=>chronologicalPairs(items).map(([a,b])=>[a.key,b.key]);
it("binds method and cost before choosing a pair, sorted by original work time",()=>{
  expect(pairs(trial(5),trial(2,"y"),trial(4),trial(1),trial(3,"x","b"))).toEqual([["1","4"]]);
  expect(pairs(trial(1),trial(2,"z"),trial(3),trial(4,"z"),trial(5,"x","a","other")))
    .toEqual([["1","3"],["2","4"]]);
});

it("keeps the first matched loss even if skipping it could improve the reported result",()=>{
  const a=trial(1),b=trial(2),c=trial(3);
  b.metrics.negative=true;
  b.metrics.tokens=120;
  expect(pairs(a,b,c)).toEqual([["1","2"]]);
  expect(pairProgress(a,b)).toMatchObject({verdict:"negative",tokens:-21});
  expect(groupProgress([a,b,c])).toMatchObject({pairs:1,unpaired:1,negative:1,improved:false});
});

it("reserves roots, inputs, observations and validation windows across both pairs",()=>{
  for(const change of [
    (c:Trial)=>{c.who.roots=["r1"];}, (c:Trial)=>{c.method.observation="obs-1";},
    (c:Trial)=>{c.cost.input="cost-1";}, (c:Trial)=>{c.method.input="program-1";},
    (c:Trial)=>{c.cost.from=2010;},(c:Trial)=>{c.who.origin="w2";},
    (c:Trial)=>{c.method.start=2000;},(c:Trial)=>{c.cost.report="report-1";},
    (c:Trial)=>{c.cost.snapshot="obs-1";}, (c:Trial)=>{c.cost.input="program-1";},
    (c:Trial)=>{c.method.observation="snapshot-1";},(c:Trial)=>{c.method.input="cost-1";},
    (c:Trial)=>{c.method.seal="method-1";}, (c:Trial)=>{c.who.question="q2";},
    (c:Trial)=>{c.who.event="e1";}, (c:Trial)=>{c.cost.view="view-1";},
  ]){
    const c=trial(3);
    change(c);
    expect(pairs(trial(1),trial(2),c,trial(4))).toEqual([["1","2"]]);
  }
  const a=trial(1);
  a.cost.settledAt=2000000;
  expect(pairs(a,trial(2))).toEqual([]);
  expect(()=>pairs(trial(1),trial(1))).toThrow();
});

it("counts a first pair but requires a second independent improvement for the same method",()=>{
  const first=[trial(1),trial(2)];
  expect(groupProgress(first)).toMatchObject({pairs:1,positive:1,remaining:1,improved:false});
  expect(groupProgress([...first,trial(3),trial(4)])).toMatchObject({pairs:2,positive:2,remaining:0,improved:true});
  expect(groupProgress([...first,trial(3,"y"),trial(4,"y")])).toMatchObject({pairs:2,remaining:1,improved:false});
  expect(groupProgress([...first,trial(3,"x","b"),trial(4,"x","b")])).toMatchObject({pairs:2,improved:false});
});

it("keeps every later input and validation period after the earlier result became known",()=>{
  const a=trial(1),b=trial(2);
  for(const start of [1002,1049,1050]){
    b.method.start=start;
    expect(pairs(a,b)).toEqual([]);
  }
  b.method.start=1051;
  expect(pairs(a,b)).toEqual([["1","2"]]);
  b.cost.from=1050;
  expect(pairs(a,b)).toEqual([]);
  const c=trial(3);
  c.method.start=2050;
  expect(pairs(trial(1),trial(2),c,trial(4))).toEqual([["1","2"]]);
});

it("keeps within-group progress separate from missing accounting or unassigned registrations",()=>{
  const valid=groupProgress([trial(1),trial(2),trial(3),trial(4)]);
  expect(completeGroups([valid],4,true)).toBe(1);
  expect(completeGroups([valid],5,true)).toBe(0);
  expect(completeGroups([valid],4,false)).toBe(0);
  expect(completeGroups([valid,{...valid,improved:false}],8,true)).toBe(0);
});

it("cannot promote a missing cost, a failed work, a stale counterexample or a quality regression",()=>{
  const first=[trial(1),trial(2),trial(3)];
  for(const change of [{usdHex:null},{freshCounterexample:false},{tokens:null},{accepted:false},{quality:false},
    {manual:1},{duplicates:1},{recurrences:1},{failures:1},{tools:3},{elapsedMs:101},{memoryCalls:2},
    {usdHex:"4000000000000000"}]){
    const b=trial(4);
    Object.assign(b.metrics,change);
    expect(groupProgress([...first,b])).toMatchObject({pairs:2,improved:false});
  }
  const failed:Entry={key:"f",status:"failed",reason:"failed",group:"g",binding:null,metrics:null};
  expect(groupProgress([...first,trial(4),failed])).toMatchObject({pairs:2,candidates:5,improved:false});
});

it("prevents a missing group or an extra registration from becoming a matched trial",()=>{
  const a=trial(1),b=trial(2);
  b.group="";
  a.group="";
  expect(pairs(a,b)).toEqual([]);
  const lost:Entry={key:"1",status:"failed",reason:"failed",group:"g",binding:null,metrics:null};
  expect(()=>groupProgress([trial(1),trial(2),lost])).toThrow();
});

it("excludes a shared origin even with distinct roots and excludes backward links",()=>{
  for(const [left,right] of [["prior","prior"],["w2","other"]]){
    const a=trial(1),b=trial(2);
    a.who.origin=left;
    b.who.origin=right;
    expect(pairs(a,b)).toEqual([]);
  }
});
