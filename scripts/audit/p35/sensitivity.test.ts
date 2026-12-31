import {existsSync} from "node:fs";
import {it,expect} from "vitest";
import {efficiency,sensitivity} from "./sensitivity.ts";
import {key} from "./run.ts";
import {path,read} from "./partition.ts";
import type {RecordRow} from "./receipts.ts";

it("separates repeated turns from cache-only rejections, including identical input on W09",()=>{
  const records=read(path("results.json")).records as RecordRow[];
  const initial=records.filter(r=>r.id==="W09").slice(0,3);
  const d0=initial.find(r=>r.arm==="D0")!,d1=initial.find(r=>r.arm==="D1")!;
  expect(d0.at).toBe(d1.at);
  expect(d0.input).toEqual(d1.input);
  expect(d0.attempts[0].session).not.toEqual(d1.attempts[0].session);
  expect(d0.attempts.map(a=>a.error)).toEqual(["multiple_turns_and_cache",null]);
  expect(d1.attempts.map(a=>a.error)).toEqual([null]);
  const all=records.filter(r=>r.arm==="D0");
  const rejected=all.flatMap(r=>r.attempts).filter(a=>a.error);
  expect(rejected).toHaveLength(51);
  expect(rejected.filter(a=>a.error==="multiple_turns_and_cache"&&a.turns===2)).toHaveLength(50);
  expect(rejected.filter(a=>a.error==="cached_input"&&a.turns===1)).toHaveLength(1);
  expect([0,1,2].map(i=>all.filter((r,j)=>j%3===i&&!r.output).length)).toEqual([1,5,5]);
});

it.runIf(existsSync(key(16)+".seal"))("reproduces the first 17 slots using only request metadata and accounts for D0 loss",()=>{
  const records=Array.from({length:17},(_,i)=>{
    const {seal}=read(key(i)+".seal");
    return {slot:i+1,arm:seal.arm,attempts:seal.rows.map((r:{wait:number;error:string|null},n:number)=>{
      const {started:start,ended:end,turns,usage,usd}=read(key(i)+"."+n+".result").reply;
      return {n,turns,usage,usd,start,end,error:r.error,idleMs:r.wait};
    })} as RecordRow;
  });
  expect(efficiency(records)).toMatchObject({slots:17,calls:28,accepted:15,retries:11,missing:2,reportedCacheReads:13,
    cacheWithMultipleTurns:12,firstCaches:9});
  expect(efficiency(records.filter(r=>r.arm==="D0"))).toMatchObject({accepted:4,missing:2,firstCaches:6});
  if(existsSync(path("sensitivity.json"))){
    const r=read(path("results.json"));
    const s=sensitivity(r);
    expect(s).toEqual(read(path("sensitivity.json")));
    expect(s.contrasts.all.paired.pairs).toBe(r.report.completeTriples);
    expect(s.contrasts.permission.paired.permissionSupport).toBe(s.permission.observed);
    expect(s.contrasts.planning.unbroken.pairs).toBeLessThanOrEqual(s.contrasts.planning.paired.pairs);
  }
});
