import {expect,it} from "vitest";
import {audit,agree,classified,parseDate} from "./t09-audit.ts";

it("does not turn repeated unclassified errors into a verified measurement",()=>{
  expect(classified({code:"invalid_json"})).toBe(true);
  for(const item of [undefined,{}, {code:"unknown"},{code:"reference"},{code:""}])
    expect(classified(item)).toBe(false);
});

it("validates a closed UTC interval without interpreting a local or rolled-forward date",()=>{
  expect(parseDate("2026-01-01T00:00:00Z")).toBe(1767225600000);
  expect(parseDate("2026-01-01T00:00:00.125Z")).toBe(1767225600125);
  for(const input of ["","2026-02-29T00:00:00Z","2026-03-01","2026-03-01T01:00:00+01:00"])
    expect(()=>parseDate(input)).toThrow();
});

it("rejects missing or conflicting independent evidence before exposing a progress report",()=>{
  const local={schema:"t09-cohorts/1",version:9,from:1,until:100,pairs:[["1","2"]],requestDigest:"a",candidates:[{key:"k"}]};
  expect(agree(local,structuredClone(local))).toBe(true);
  for(const change of [{requestDigest:"b"},{until:101},{version:10},{schema:"other"},
     {candidates:[{key:"x"}]},{pairs:[]},{pairs:[["2","1"]]}])
    expect(agree(local,{...local,...change})).toBe(false);
});

it.runIf(!!process.env.OMB_L4_AUDIT_DB)("keeps the full historical candidate set and separates unknown payment evidence",()=>{
  const start=Date.parse("2026-12-20T00:00:00Z"),end=Date.parse("2026-12-29T00:00:00Z");
  const summary=audit(start,end);
  expect(summary.comparisons).toMatchObject({total:52,noMethod:16,ambiguous:7,singleMethod:29,unverified:26,incomplete:1,linked:2});
  expect(summary.cohortsVerified).toBe(true);
  expect(summary.windowStatus).toBe("partial");
  const {tools}=summary;
  expect(tools.active+tools.passive+tools.local).toBe(tools.receipts);
  if(summary.version===6571)expect(tools).toMatchObject({receipts:3003,active:2907,passive:5,local:91,unmeasured:144,totalMs:null});
  else expect(tools.passive).toBeGreaterThanOrEqual(5);
  expect(summary).toMatchObject({candidates:413,unregistered:413,registered:0,pairs:0,
    completeGroups:0,groups:[],fullCostUsd:null,verifiedCostPerOutcomeUsd:null,financialGain:null,
    costs:{requests:2058,unknownUsage:577,unknownCost:2058,estimatedRequests:57,tokens:26696555}});
  expect(JSON.stringify(summary)).not.toMatch(/[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f]{4}-/);
},90000);

it.runIf(!!process.env.OMB_L4_AUDIT_DB)("never equates an empty committed window to evidence of successful operation",()=>{
  const result=audit(Date.parse("2026-12-01T00:00:00Z"),Date.parse("2026-12-01T00:00:01Z"));
  expect(result).toMatchObject({cohortsVerified:true,windowStatus:"no_committed_activity",
    candidates:0,pairs:0,costs:{requests:0},fullCostUsd:null,verifiedCostPerOutcomeUsd:null});
},90000);
