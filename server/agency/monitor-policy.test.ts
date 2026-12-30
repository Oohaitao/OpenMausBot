import { expect, it } from "vitest";
import type { Condition, Mandate, MarketContext, Work } from "../../shared/agency.ts";
import { cooling, evaluateMonitorPolicy, monitorCap, type MonitorCandidate } from "./monitor-policy.ts";
import { questionDisposition } from "./outcome.ts";
import {auditSource} from "./audit-source.ts";
import {conditionSchema,modelAction,monitorSchema} from "./reasoning.ts";

it("uses one condition definition for standalone and nested rules, with actionable error paths",()=>{
  const report=(next:object,monitors:object[]=[])=>modelAction({text:JSON.stringify({
    kind:"report",action:"wait",claim:"继续观察",next,monitors,
  })},"investment");
  const missing={kind:"condition",reason:"Check the close"};
  expect(conditionSchema.safeParse(missing).success).toBe(false);
  expect(monitorSchema.safeParse({key:"x",condition:missing}).success).toBe(false);
  expect(()=>report(missing)).toThrow(expect.objectContaining({code:"monitor_condition",field:"next.product"}));
  const scan={kind:"scan",reason:"Wait for news"};
  expect(()=>report(scan,[{key:"x",condition:{...missing,product:"BTC"}}])).toThrow(
    expect.objectContaining({code:"monitor_condition",field:"monitors[0].condition.rule"}));
  expect(()=>report(scan,[{interval:900,condition:condition(10)}])).toThrow(
    expect.objectContaining({code:"monitor_shape",field:"monitors[0].interval"}));
  expect(()=>report(scan,[{id:"x",condition:condition(10)},{id:"x",cancel:true}])).toThrow(
    expect.objectContaining({code:"monitor_shape",field:"monitors[1].id"}));
  expect(()=>report(scan,[{id:"x",cancel:true,condition:condition(10)}])).toThrow(
    expect.objectContaining({code:"monitor_shape",field:"monitors[0].cancel"}));
  expect(()=>report({...condition(10),ref:"x"})).toThrow(expect.objectContaining({field:"next.ref"}));
  expect(()=>report({kind:"bar",close:900,reason:"Next close"})).toThrow(
    expect.objectContaining({field:"next.close",code:"monitor_shape",message:expect.stringMatching(/bar.*interval/i)}));
  expect(report({kind:"bar",interval:900,reason:"Next close"})).toMatchObject({next:{kind:"bar",interval:900}});
  expect(()=>report({kind:"price",product:"BTC",reason:"Read the close",price:10})).toThrow(
    expect.objectContaining({field:"next.direction"}));
  expect(report({kind:"monitor",ref:"a",reason:"Trigger"},[{key:"a",condition:condition(10)}])).toMatchObject({next:{ref:"a"}});
});

const db=process.env.OMB_L4_AUDIT_DB;
it.runIf(db)("rejects all three ambiguous reports of the blocked B scan without guessing a watch",()=>{
  const {mandate:m,original}=auditSource(db!);
  const w=m.work.find(w=>w.trigger==="scan" && w.at===Date.parse("2026-12-28T07:15:10.061Z"))!;
  const rows=m.receipts.filter(r=>r.work===w.id && r.kind==="model" && r.status==="received");
  expect(rows).toHaveLength(4);
  for(const row of rows.slice(1)){
    const raw=original<Parameters<typeof modelAction>[0]>(row.result!);
    expect(JSON.parse(raw.text).monitors).toHaveLength(3);
    expect(()=>modelAction(raw,"investment")).toThrow(expect.objectContaining({code:"monitor_condition",field:"next.product"}));
  }
});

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
  const duplicate=evaluateMonitorPolicy({mandate:mandate([prior]),work:current,nowMs:10,candidates:[candidate(condition(1))]});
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

it("uses the same close rule as Quant for spacing, reuse and cooldown across price spellings",()=>{
  const work=monitor("now",condition(1),{state:"running"});
  const price=monitor("armed",condition(100,"price"));
  const evaluate=(c:Condition)=>evaluateMonitorPolicy({mandate:mandate([price]),work,candidates:[candidate(c)],nowMs:150});
  const close=condition(100);
  close.rule!.operator="gte";
  expect(evaluate(close)).toMatchObject({allowed:true,duplicateOf:{0:"armed"}});
  expect(evaluate(condition(100.2)).allowed).toBe(false);
  expect(evaluate(condition(100.35)).allowed).toBe(true);
  expect(evaluate({...close,rule:{...close.rule!,operator:"lt"}}).allowed).toBe(true);
  expect(evaluate({...close,rule:{...close.rule!,metric:"volume_ratio"}}).allowed).toBe(true);
  Object.assign(price,{state:"done",wakeCause:"market",finished:140});
  expect(evaluate(close).reasons.join(" ")).toContain("cooldown");
});

it("keeps incomplete and inconclusive outcome questions open",()=>{
  const base=mandate([]);
  const pending={id:"outcome:v",event:"outcome:v",at:1,view:"v",text:"review",state:"waiting" as const};
  base.questions=[pending];
  base.views=[{id:"v",work:"w",outcome:{status:"INCOMPLETE",evidence:"e",assessedAt:2,baseline:"close",findings:[]}} as never];
  expect(questionDisposition(base,pending)).toMatchObject({kind:"missing_evidence",canClose:false});
  base.views[0].outcome={status:"MARKET_ONLY",evidence:"e",assessedAt:2,baseline:"close",findings:[]};
  expect(questionDisposition(base,pending)).toMatchObject({kind:"owner_pending",canClose:false});
  base.views[0].at=1;
  base.views.push({...base.views[0],id:"review",at:3,work:"review",outcome:undefined});
  base.views[1].assessments=[{ref:pending.id,result:"inconclusive",reason:"missing",refs:["e"]}];
  expect(questionDisposition(base,pending)).toMatchObject({kind:"inconclusive",canClose:false});
  base.views[1].assessments=[{ref:pending.id,result:"refuted",reason:"contrary",refs:["e"]}];
  // A string matching the outcome hash is not a verified original.
  expect(questionDisposition(base,pending)).toMatchObject({kind:"missing_evidence",canClose:false});
  base.work.push(monitor("watch",condition(1),{question:pending.id}));
  expect(questionDisposition(base,pending)).toMatchObject({kind:"obligation_pending",canClose:false});
  base.work[0].state="cancelled";
  base.views[1].withdrawn=4;
  expect(questionDisposition(base,pending).canClose).toBe(false);
  delete base.views[1].withdrawn;
  base.views[1].at=1;
  expect(questionDisposition(base,pending).canClose).toBe(false);
});

it("accounts for price and rule monitors in a single product budget without deleting a legacy excess",()=>{
  const work=monitor("current",condition(0),{state:"running"});
  const rows=[monitor("a",condition(1)),monitor("b",condition(2)),
    monitor("c",condition(100,"price")),monitor("d",condition(102,"price"))];
  const evaluate=(candidates:MonitorCandidate[])=>evaluateMonitorPolicy({mandate:mandate(rows),work,candidates,nowMs:10});
  expect(evaluate([])).toMatchObject({allowed:true,groups:[{active:4,overflow:true}]});
  expect(evaluate([candidate(condition(104,"price"))]).allowed).toBe(false);
  expect(evaluate([candidate(condition(4),{id:"a"})]).allowed).toBe(false);
  expect(evaluate([candidate(condition(1),{id:"a",cancel:true})])).toMatchObject({allowed:true,groups:[{active:3}]});
  expect(evaluate([candidate(condition(100,"price"))])).toMatchObject({allowed:true,groups:[{active:4,proposed:0}]});
  expect(rows.every(w=>w.state==="waiting")).toBe(true);
});

it("counts compatible repeats once, including next, and keeps other questions and unseen windows separate",()=>{
  const work=monitor("current",condition(0),{state:"running"});
  const rows=[monitor("a",condition(1)),monitor("b",condition(2))];
  const evaluate=(candidates:MonitorCandidate[],nowMs=10)=>evaluateMonitorPolicy({mandate:mandate(rows),work,candidates,nowMs});
  expect(evaluate([candidate(condition(3)),candidate(condition(3))])).toMatchObject({allowed:true,groups:[{active:3}]});
  expect(evaluate([candidate(condition(3)),candidate(condition(1),{topic:"other"})]).allowed).toBe(false);
  expect(evaluate([candidate(condition(3)),candidate(condition(1))],900_001).allowed).toBe(false);
  const volume={...condition(1),rule:{...condition(1).rule!,metric:"volume_ratio" as const}};
  const separate=evaluateMonitorPolicy({mandate:mandate([monitor("old",volume)]),work,candidates:[candidate(volume)],nowMs:900_001});
  expect(separate).toMatchObject({allowed:true,groups:[{active:2,proposed:1}],duplicateOf:{}});
});

it("isolates old spacing conflicts and allows a strictly smaller post-edit set",()=>{
  const work=monitor("current",condition(0),{state:"running"});
  const rows=[monitor("a",condition(100,"price")),monitor("b",condition(100.01,"price")),
    ...[1,2,3].map(n=>monitor("c"+n,condition(n)))];
  const evaluate=(candidates:MonitorCandidate[])=>evaluateMonitorPolicy({mandate:mandate(rows),work,candidates,nowMs:10});
  expect(evaluate([]).allowed).toBe(true);
  expect(evaluate([candidate({...condition(1),product:"ETH"})]).allowed).toBe(true);
  expect(evaluate([candidate(condition(1),{id:"c1",cancel:true}),candidate(condition(5),{id:"c2"})]))
    .toMatchObject({allowed:true,groups:[{active:4,overflow:true}]});
  expect(evaluate([candidate(condition(101,"price"),{id:"c2"}),candidate(condition(101.01,"price"),{id:"c3"})]).allowed).toBe(false);
});

it("cools the current market hit even if the next deadline changes, never a deadline-only wake",()=>{
  const work=monitor("current",condition(3),{state:"running",wakeCause:"market"});
  const m=mandate([work]);
  m.receipts.push({id:"hit",kind:"event",work:work.id,at:1000,status:"triggered",action:"hit"});
  const evaluate=(nowMs:number)=>evaluateMonitorPolicy({mandate:m,work,candidates:[candidate({...condition(3),deadline:2_000_000})],nowMs});
  expect(evaluate(900_999).allowed).toBe(false);
  expect(evaluate(901_000).allowed).toBe(true);
  work.wakeCause="deadline";
  expect(evaluate(1001).allowed).toBe(true);
});
