import {it,expect} from "vitest";
import {firstDifference,checkPair,transferable,verdict} from "./learning_pair_protocol.ts";
import {hash} from "./site.ts";

const lesson={rule:"control",field:"action",context:"test",refute:"condition"};
const version=hash(lesson);
it("refuses premature, changed or unbounded cross-window transfer",()=>{
  expect(transferable({version,lesson},version,1,1)).toEqual(lesson);
  expect(()=>transferable({version,lesson},version,2,1)).toThrow();
  expect(()=>transferable({version,lesson},hash("different"),1,2)).toThrow();
  const unsafe={...lesson,past:"not allowed"};
  expect(()=>transferable({lesson:unsafe,version:hash(unsafe)},hash(unsafe),1,2)).toThrow();
});
it("compares the whole initial request after removing the lesson",()=>{
  const build=(amendment?:object,stage="development_trade")=>({messages:[{role:"system",content:"guide"},
    {role:"user",content:JSON.stringify({stage,replay:{mode:"projection",previous:[]},amendment})}]});
  checkPair(build(),build(lesson),lesson);
  expect(()=>checkPair(build(),build(lesson,"development_review"),lesson)).toThrow();
  expect(()=>checkPair(build(lesson),build(lesson),lesson)).toThrow();
  const changed={...build(lesson),model:"changed"};
  expect(()=>checkPair(build(),changed,lesson)).toThrow();
});
it("does not credit different clocks, later drift or self-endorsement",()=>{
  const a={at:"2026-12-02T01:00:00Z",action:"pass"},b={...a,action:"wait"};
  const start=Date.parse(a.at)/1000-3600;
  const raw=JSON.stringify({claim:"工程测试",rationale:"control",decision:"retain",applied:true,counterexample:false,changeMinute:60});
  expect(verdict(raw,firstDifference([a],[b],start)).matched).toBe(true);
  expect(verdict(raw,firstDifference([a],[{...b,at:"2026-12-02T01:01:00Z"}],start)).matched).toBe(false);
  expect(verdict(raw,firstDifference([a],[a],start)).matched).toBe(false);
});
