import {expect,it} from "vitest";
import {leadResearch,leadSample} from "./lead-research.ts";
import {horizon} from "./partition.ts";

it("separates natural work, owner-originated studies, retained failures and native requests",()=>{
  const a=leadResearch();
  expect(a.views).toBe(454);
  expect(a.programs).toMatchObject({jobs:254,completed:239,failed:8,withoutResult:7,adopted:220,
    linkedToReport:229,codes:234,verifiedIndependent:0,maxBars:320,withSnapshotCosts:0});
  expect(a.studies.map(x=>[x.version,x.trigger,x.train,x.test,x.costKnown,x.independent])).toEqual(
    [[362,"ask",11,4,false,false],[362,"ask",11,4,false,false],[362,"ask",27,11,false,false]]);
  expect(a.skills).toMatchObject({recorded:1,runs:0,sourceVersion:362,toolInputMatches:true,
    legacyResultMatchesCurrentVerifier:false,laterReportReferences:0});
  expect(a.freezes).toMatchObject({total:43,verified:41,criteria:["recomputable_output_only_v1"]});
  expect(a.route).toMatchObject({jobs:27,requests:70,withProgramAndStudy:70,programOrStudy:0,
    received:68,receivedWithCache:32,failures:2,independentModelReports:0});
  expect(a.backtests.map(x=>[x.version,x.window,x.trades,x.priorOverlapMinutes])).toEqual([
    [350,"research_window",40,0],[351,"research_window",45,9120],
    [351,"holdout_window",0,960],[351,"holdout_window",0,972]]);
  expect(a.backtests.map(x=>x.priorResearchMinutes)).toEqual([0,9120,960,960]);
  expect(a.backtests.every(x=>x.templateOffered&&!x.customParameters&&x.returnedToLead)).toBe(true);
  expect(a.backtests.every(x=>x.netMatchesGrossLessCommissionAndFunding)).toBe(true);
  expect(a.backtests.map(x=>x.separateSlip)).toEqual([true,true,false,false]);
  expect(JSON.stringify(a)).not.toMatch(/(?:_usdt|run_id|questionId|requestScope|session_id|[a-f0-9]{8}-[a-f0-9]{4}-)/i);
},30000);

it("supplies only the original numeric bars to the independent calculation, never the lead's Python",()=>{
  const s=leadSample();
  expect(s.bars).toHaveLength(120);
  expect(s.bars.every(([time,c,v,ratio])=>time<horizon&&c>0&&v>0&&ratio>0&&ratio<1)).toBe(true);
  expect(s.bars.at(-1)![0]).toBe(Date.parse("2026-12-27T17:45:00Z")/1000);
  expect(s.expectedHash).toBe("18e3975c6c7ff1b3bcac0759011830ffa3aec0da0dceab5b45aa84cdb571de8a");
  expect(Object.keys(s).sort()).toEqual(["bars","expected","expectedHash"]);
});
