import { expect, it } from "vitest";
import type { Condition, Mandate, MarketContext, Work } from "../../shared/agency.ts";
import { cooling, evaluateMonitorPolicy, monitorCap, type MonitorCandidate } from "./monitor-policy.ts";
import { questionDisposition } from "./outcome.ts";

const scope: MarketContext = {pool:"account-1", products:["BTC"], interval:900, lookback:12, include:["bars"], required:[]};
const condition = (threshold:number, kind:Condition["kind"]="condition"): Condition => kind === "price"
  ? {kind, product:"BTC", direction:"above", price:threshold, reason:"watch"}
  : {kind, product:"BTC", reason:"watch", rule:{metric:"close", operator:"gt", threshold, window:1}};
const mandate = (work:Work[]): Mandate => ({
  id:"mandate-1", domain:"investment", created:1, updated:1, status:"active", revisions:[],
  work, views:[], questions:[], studies:[], receipts:[], knowledge:[], attachments:[],
});
const monitor = (id:string, c:Condition, extra:Partial<Work> = {}): Work => ({
  id, event:"follow:"+id, at:1, revision:3, task:c.reason, state:"waiting", wake:c,
  wakeScope:scope, tradeListRevision:1, ...extra,
});
const candidate = (c:Condition, extra:Partial<MonitorCandidate> = {}): MonitorCandidate => ({
  condition:c, scope, observationOnly:false, revision:3, ...extra,
});

it("enforces the three-condition cap and allows an explicit reduction of an over-cap set",()=>{
  const existing=[1,2,3].map(n=>monitor("m"+n,condition(n)));
  expect(evaluateMonitorPolicy({mandate:mandate(existing),work:monitor("current",condition(0),{state:"running"}),candidates:[candidate(condition(4))]}).allowed).toBe(false);

  const over=[1,2,3,4].map(n=>monitor("m"+n,condition(n)));
  const reduced=evaluateMonitorPolicy({mandate:mandate(over),work:monitor("current",condition(0),{state:"running"}),
    candidates:[candidate(condition(4),{id:"m4",cancel:true})]});
  expect(reduced.allowed).toBe(true);
  expect(reduced.groups[0]).toMatchObject({active:3,overflow:false});
});

it("counts next and monitors together while keeping interval, qualification and revision domains separate",()=>{
  const existing=[1,2].map(n=>monitor("m"+n,condition(n)));
  const current=monitor("current",condition(0),{state:"running"});
  const combined=evaluateMonitorPolicy({mandate:mandate(existing),work:current,candidates:[
    candidate(condition(3)), candidate(condition(4)),
  ]});
  expect(combined.allowed).toBe(false);

  const separate=evaluateMonitorPolicy({mandate:mandate(existing),work:current,candidates:[
    candidate({...condition(3), interval:180}, {scope:{...scope, interval:180}}),
    candidate(condition(4), {observationOnly:true}),
    candidate(condition(5), {revision:4}),
  ]});
  expect(separate.allowed).toBe(true);
});

it("deduplicates an exact condition across works but keeps price spacing and cooldown strict",()=>{
  const prior=monitor("prior",condition(1));
  const current=monitor("current",condition(0),{state:"running"});
  const duplicate=evaluateMonitorPolicy({mandate:mandate([prior]),work:current,candidates:[candidate(condition(1))]});
  expect(duplicate.allowed).toBe(true);
  expect(duplicate.duplicateOf[0]).toBe("prior");

  const prices=evaluateMonitorPolicy({mandate:mandate([]),work:current,candidates:[
    candidate(condition(50_000,"price")), candidate(condition(50_100,"price")),
  ]});
  expect(prices.allowed).toBe(false);
  expect(prices.reasons.join(" ")).toContain("0.35%");

  const triggered=monitor("triggered",condition(2),{wakeCause:"market",finished:100});
  const blocked=evaluateMonitorPolicy({mandate:mandate([triggered]),work:current,
    candidates:[candidate(condition(2),{id:"triggered"})],nowMs:101});
  expect(blocked.allowed).toBe(false);
  expect(blocked.reasons.join(" ")).toContain("cooldown");
  expect(cooling(100,100+900_000)).toBe(false);
});

it("keeps the cap helper boundary explicit",()=>{
  expect(monitorCap(3,4)).toBe(false);
  expect(monitorCap(4,3)).toBe(true);
  expect(monitorCap(4,4)).toBe(false);
});

it("keeps incomplete and inconclusive outcome questions open",()=>{
  const base=mandate([]);
  const pending={id:"outcome:v",event:"outcome:v",at:1,view:"v",text:"review",state:"waiting" as const};
  base.questions=[pending];
  base.views=[{id:"v",work:"w",outcome:{status:"INCOMPLETE",evidence:"e",assessedAt:2,baseline:"close",findings:[]}} as never];
  expect(questionDisposition(base,pending)).toMatchObject({kind:"missing_evidence",canClose:false});
  base.views[0].outcome={status:"MARKET_ONLY",evidence:"e",assessedAt:2,baseline:"close",findings:[]};
  expect(questionDisposition(base,pending)).toMatchObject({kind:"owner_pending",canClose:false});
  base.views[0].assessments=[{ref:pending.id,result:"inconclusive",reason:"missing",refs:["e"]}] as never;
  expect(questionDisposition(base,pending)).toMatchObject({kind:"inconclusive",canClose:false});
  base.views[0].assessments=[{ref:pending.id,result:"refuted",reason:"contrary",refs:["e"]}] as never;
  expect(questionDisposition(base,pending)).toMatchObject({kind:"answered",canClose:true});
});
