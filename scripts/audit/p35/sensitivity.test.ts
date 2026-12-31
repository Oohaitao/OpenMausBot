import {existsSync} from "node:fs";
import {it,expect} from "vitest";
import {efficiency,sensitivity} from "./sensitivity.ts";
import {key} from "./run.ts";
import {path,read} from "./partition.ts";
import type {RecordRow} from "./receipts.ts";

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
