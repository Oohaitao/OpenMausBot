import { expect, it } from "vitest";
import { auditSource } from "../../../server/agency/audit-source.ts";
import { baseline } from "./baseline.ts";

const db=process.env.OMB_L4_AUDIT_DB;
it.runIf(db)("keeps the original cohorts separate and carries every early read, repair and failed request",()=>{
  const source=auditSource(db!);
  const first=baseline(source,Date.parse("2026-12-20T00:00Z"),Date.parse("2026-12-29T00:00Z"));
  expect(first).toMatchObject({roots:413,judgments:389,manual:{requests:1},investigations:7,
    trials:{unregistered:413,registered:0,complete:false},costs:{all:{requests:1915,unknownUsage:575,
      tokens:22608287,costUsd:null},correction:{requests:127},retry:{requests:566},failed:{requests:575}}});
  const next=baseline(source,Date.parse("2026-12-30T20:00Z"),Date.parse("2026-12-31T10:25Z"));
  expect(next).toMatchObject({roots:24,judgments:16,manual:{requests:0,edits:0,authored:0},
    trials:{groups:13,registered:24,compared:16,failed:8,complete:false},invocations:63,toolMs:208364,
    costs:{all:{requests:66,tokens:4399011,unknownUsage:0,costUsd:null},correction:{requests:16},
      failed:{requests:1,tokens:71981},retry:{requests:0}},interval:{independent:false,candidates:16}});
  expect(next.interval.pairs.map(p=>p.tokensSaved)).toEqual([41729,-126385,-137439,21895]);
  expect(next.interval.pairs.every(p=>!p.freshCounterexample)).toBe(true);
},60000);
