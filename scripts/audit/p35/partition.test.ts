import {readFileSync} from "node:fs";
import {expect,it} from "vitest";
import {sha} from "../p3/register.ts";
import {arms,assertRanges,calibration,inventory,iso,order,path,plan,read,reserve,windows} from "./partition.ts";
import {auditSource} from "../../../server/agency/audit-source.ts";

const lock=read(path("partition.json"));
it("locks the coverage, schedule and exact chronology before opening the first diagnostic",()=>{
  expect(lock.coverage).toBe(sha(readFileSync(path("coverage.json"))));
  expect(lock.order).toEqual(plan.map(t=>({...t,at:iso(t.at)})));
  expect(lock.development).toEqual(windows.map(w=>({...w,start:iso(w.start),close:iso(w.close),
    steps:w.steps.map(iso),end:iso(w.end)})));
  expect(lock.friction).toEqual(calibration.map(iso));
  expect(lock.historicalReserve).toEqual(reserve.map(iso));
  expect(plan).toHaveLength(108);
  for(let i=0;i<windows.length;i++){
    for(const j of [0,1,2]){
      expect(order(i,j).sort()).toEqual(arms);
      expect([0,1,2].map(n=>order(i,n)[j]).sort()).toEqual(arms);
    }
  }
});
it("rejects overlapping lookback, one-minute settlement, archived days and prior cases",()=>{
  assertRanges(reserve,calibration,windows);
  expect(()=>assertRanges([calibration[1],reserve[1]],calibration,windows)).toThrow();
  expect(()=>assertRanges(reserve,calibration,[windows[0],windows[0]])).toThrow();
  expect(()=>assertRanges(reserve,calibration,[{...windows[0],end:windows[0].end-60}])).toThrow();
  expect(()=>assertRanges([windows.at(-1)!.start,windows.at(-1)!.end],calibration,[])).toThrow();
});
const file=process.env.OMB_L4_AUDIT_DB;
it.runIf(file)("reconciles historical signatures without market results",()=>{
  expect(inventory(auditSource(file!))).toEqual(lock.book);
},45000);
