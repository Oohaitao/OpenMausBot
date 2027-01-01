import {expect,it} from "vitest";
import {join} from "node:path";
import {read,root} from "./site.ts";
import {verifyFacts} from "./trade_memory.ts";

const path=read(join(root,"paired-2-6-check.json")).v2;
const start=Date.parse(read(join(root,"learning-scope.json")).development[5])/1000;
const time=(minute:number)=>new Date((start+minute*60)*1000).toISOString().replace(".000Z","Z");
const events=path.base.events;
const trades=path.closed.map((x:{entryMinute:number;minutes:number;netPct:string;feePct:string;exit:string})=>({
  side:"short",openedAt:time(x.entryMinute),closedAt:time(x.entryMinute+x.minutes),netPct:x.netPct,
  feePct:x.feePct,reason:x.exit,outcome:Number(x.netPct)>0?"profit":"loss",
}));

it("preserves a profitable stop and the later losing exit without broadcasting any signed plan",()=>{
  expect(trades.map((x:{outcome:string})=>x.outcome)).toEqual(["profit","loss"]);
  verifyFacts(trades,events,start,start+130*60);
  for(const patch of [{side:"unknown"},{outcome:"profit"},{feePct:"0"},{netPct:"NaN"},
    {reason:"unknown"},{openedAt:time(115)},{closedAt:time(131)},{plan:"private"}]){
    expect(()=>verifyFacts([trades[0],{...trades[1],...patch}],events,start,start+130*60)).toThrow();
  }
});

it("rejects omissions, duplicates, future fills and transfers across windows or paired paths",()=>{
  const first=trades.slice(0,1);
  const earlier=events.slice(0,-1);
  verifyFacts(first,earlier,start,start+124*60);
  expect(()=>verifyFacts(first,events,start,start+130*60)).toThrow();
  expect(()=>verifyFacts(trades,earlier,start,start+124*60)).toThrow();
  expect(()=>verifyFacts(trades,events,start,start+124*60)).toThrow();
  expect(()=>verifyFacts(trades,events,start+14400,start+28800)).toThrow();
  expect(()=>verifyFacts([...trades,...first],events,start,start+130*60)).toThrow();
  const other=read(join(root,"paired-2-6-check.json")).v0.base;
  verifyFacts([],other.events,start,start+60*60);
  expect(()=>verifyFacts(trades,other.events,start,start+130*60)).toThrow();
});
