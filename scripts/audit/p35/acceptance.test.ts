import {it,expect} from "vitest";
import {read,path} from "./partition.ts";
import {digestFile} from "./run.ts";
import type {makeResults} from "./results.ts";

const r=read(path("results.json")) as Results;
type Results=Awaited<ReturnType<typeof makeResults>>;
it("keeps missing decisions, no-plans, and review hits distinct",()=>{
  expect(r.episodes).toHaveLength(12);
  expect(r.report.completeTriples).toBe(21);
  expect(r.report.completeWindows).toBe(2);
  expect(r.report.arms.D1.followed).toMatchObject({priceGates:20,allGates:6,allThenWait:6,fartherAfterHit:2});
  expect(r.report.arms.D2.instructions).toEqual({none:35});
  expect(r.report.changes).toEqual({});
  expect(r.report.bill).toMatchObject({calls:184,retries:76,failures:94,knownTokens:7911644,unknownUsage:0});
  expect(Object.values(r.report.arms).map(x=>x.missing)).toEqual([11,6,1]);
  for(const e of r.episodes){
    expect(e.decisions.D1[0]?.action).toBe("wait");
    expect(e.decisions.D2[0]?.action).toBe("wait");
    expect(e.events).toHaveLength(0);
  }
});
it("binds promotion thresholds to development and preserves the separate protected interval",()=>{
  const lock=read(path("promotion.json")),spec=read(path("protocol.json"));
  expect(lock.development).toBe(digestFile(path("results.json")));
  expect(lock.protocol).toBe(digestFile(path("protocol.json")));
  expect(lock.partition).toBe(spec.partition);
  expect(Date.parse(lock.registered)).toBeGreaterThan(r.batch.finish.at);
  expect(lock.budget.riskPerWindowBps).toBe(spec.budget.lossCapBps);
  expect(lock.maximumDrawdownBps).toBe(100);
  expect(lock.extraDrawdownBps).toBe(25);
  expect(lock.minimumConservativeNetBps).toBe(0);
  expect(lock.maximumDeteriorationBps).toBe(25);
  expect(lock.maximumShareOfBudget).toBe(.25);
  expect(lock.minimumExperienceShare).toBe(.20);
  expect(lock.minimumPositiveBlocks).toBe(2);
  expect(lock.temporalBlocks).toBe(3);
  expect(lock.protectedInterval).toEqual(read(path("partition.json")).historicalReserve);
});
