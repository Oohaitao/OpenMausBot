import { it, expect } from "vitest";
import type { Knowledge, Work } from "../../shared/agency.ts";
import { auditSource } from "./audit-source.ts";
import { methodAudit } from "./method-audit.ts";
import { autonomous, independentTasks } from "./independence.ts";
import { independentMethods } from "./method-proof.ts";
import { supportedKnowledge } from "./knowledge-links.ts";
import { availableMethod } from "./records.ts";
import { independentStudy } from "./learning.ts";

const db=process.env.OMB_L4_AUDIT_DB;
const until=Date.parse("2026-12-26T17:49:08Z");
it.runIf(db)("does not retrospectively convert historical use, scripts or reviews into independent proof",()=>{
  const result=methodAudit(auditSource(db!),until);
  expect(result.used).toHaveLength(57);
  expect(result.used.every(k=>k.layer==="MEDIUM_TERM")).toBe(true);
  expect(result.used.filter(k=>k.referenced)).toHaveLength(43);
  expect(result.used.filter(k=>k.referenced && k.domain==="account")).toHaveLength(42);
  expect(result.used.filter(k=>k.sameRevision)).toHaveLength(42);
  expect(result.completed).toBe(162);
  expect(result.distinct).toBe(result.completed);
  expect(result.trace).toHaveLength(70);
  expect(result.studies).toBe(0);
  expect(result.frozen).toBe(0);
  expect(result.pairs).toHaveLength(0);
  const sample=result.trace.at(-1)!;
  expect(sample.version).toBe("program/1");
  expect(sample.end-sample.start).toBe(6*180);
  expect(sample.stance).toBe("adopt");
  expect([sample.counter,sample.invalidation,sample.signature,sample.input,sample.result].every(s=>s.length===64)).toBe(true);
});

it.runIf(db)("requires an independent root, changed inputs, a fixed method and non-overlapping future windows",()=>{
  const samples=methodAudit(auditSource(db!),until).trace;
  const later=samples.at(-1)!;
  const first=samples.find(s=>s.cutoff+60<later.start && independentTasks(s.identity,later.identity,s.cutoff*1000+60000))!;
  const at=first.cutoff*1000+60000;
  expect(!!later).toBe(true);
  expect(independentMethods(first,later,at)).toBe(false);
  const compatible={...later,method:first.method,signature:first.signature,version:first.version};
  expect(independentMethods(first,compatible,at)).toBe(true);
  for(const change of [{start:first.end-1},{input:first.input},{observation:first.observation},
    {version:"changed"},{identity:first.identity},{identity:{...later.identity,roots:first.identity.roots}},
    {identity:{...later.identity,question:first.identity.question}},{identity:{...later.identity,scope:"changed"}},
    {identity:{...later.identity,origin:first.work}},{identity:{...later.identity,started:at}}])
    expect(independentMethods(first,{...compatible,...change},at)).toBe(false);
  expect(independentMethods(first,compatible,later.cutoff*1000)).toBe(false);
});

it.runIf(db)("excludes investigations and recalled methods once withdrawn, including broken or circular links",()=>{
  const {mandate:m}=auditSource(db!);
  const attention=m.work.find(w=>w.trigger==="attention")!;
  expect(autonomous(attention)).toBe(false);
  expect(autonomous({...attention,trigger:"scan",observationOnly:false})).toBe(false);
  const job=m.work.find(w=>w.stage==="program" && w.at<until && availableMethod(m,w))!;
  const v=m.views.find(v=>v.work===job.parent)!;
  expect(availableMethod(m,job)).toBe(true);
  const withdrawn={...m,views:m.views.map(x=>x===v?{...x,withdrawn:until}:x)};
  expect(availableMethod(withdrawn,job)).toBe(false);
  const [a,b]=m.knowledge.filter(k=>k.state==="committed").slice(0,2).map(k=>structuredClone(k));
  const candidates=(items:Knowledge[])=>supportedKnowledge([{...m,knowledge:items}],k=>!k.withdrawn);
  b.evidence!.parents=[a.id];
  expect(candidates([a,b]).some(k=>k.id===b.id)).toBe(false);
  a.children=[b.id];a.links={[b.id]:b.source};b.links={[a.id]:a.source};
  expect(candidates([a,b]).length).toBe(2);
  a.withdrawn=until;
  expect(candidates([a,b]).length).toBe(0);
  delete a.withdrawn;
  b.children=[a.id];a.evidence!.parents=[b.id];
  expect(candidates([a,b]).length).toBe(0);
});

it("keeps the holdout floor and rejects missing costs, changed confidence and negative outcome when selecting studies",()=>{
  const parent={id:"initial",event:"attention:one",trigger:"scan"} as Work;
  expect(autonomous(parent)).toBe(false);
  const s={work:"next",parent:"task",product:{id:"base"},method:"drift",at:1800000000000,unknowns:[],
    training:{end:1799999975},holdout:{n:10,after_fee_slippage:.01,psr:.95},holdout_ranges:[[1799999980,1800000000]],
    sample_bounds:[1799999970,1800000000],input:"second",questionId:"b"} as unknown as Parameters<typeof independentStudy>[0];
  const earlier={...s,work:"initial",parent:"first",at:1799999960000,sample_bounds:[1799999950,1799999960],
    input:"initial",questionId:"a"};
  expect(independentStudy(s,[earlier])).toBe(earlier);
  for(const override of [{n:9},{psr:.949},{after_fee_slippage:-.01},{psr:Infinity}])
    expect(independentStudy({...s,holdout:{...s.holdout,...override}},[earlier])).toBeUndefined();
  expect(independentStudy({...s,unknowns:["COSTS_UNKNOWN"]},[earlier])).toBeUndefined();
  expect(independentStudy({...s,questionId:"a"},[earlier])).toBeUndefined();
  expect(independentStudy({...s,input:"initial"},[earlier])).toBeUndefined();
});

it.runIf(db)("requires the assigned research question to come from a completed original request",()=>{
  const source=auditSource(db!),m=source.mandate;
  const start=Date.parse("2026-12-28T00:00:00Z"),end=Date.parse("2026-12-29T00:00:00Z");
  const receipts=m.receipts.filter(r=>r.action==="冻结研究方法" && r.at>=start && r.at<end);
  const origins=receipts.flatMap(r=>{
    const parent=m.work.find(w=>w.id===r.work);
    const rq=parent?.researchQuestion;
    return parent && rq?.source==="tool"?[{parent,job:m.work.find(w=>w.id===rq.ref)!}]:[];
  });
  expect(origins.filter(o=>o.job.state==="cancelled")).toHaveLength(1);
  const before=methodAudit(source,end,start);
  expect(before).toMatchObject({frozen:40,unverifiedCount:1,rejected:true});
  const {parent,job}=origins.find(o=>o.job.state==="done")!;
  const assigned=m.receipts.findLast(r=>r.work===parent.id && r.kind==="model" && r.at<=job.at)!;
  for(const remove of [assigned,m.receipts.find(r=>r.work===job.id && r.kind==="tool" && r.status==="returned")!]){
    const data={...source,mandate:{...m,receipts:m.receipts.filter(r=>r!==remove)}};
    expect(methodAudit(data,end,start).frozen).toBeLessThan(before.frozen);
  }
});
