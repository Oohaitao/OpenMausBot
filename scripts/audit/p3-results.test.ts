import {readFileSync,existsSync} from "node:fs";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {expect,it} from "vitest";
import {auditSource} from "../../server/agency/audit-source.ts";
import type {Observation} from "../../shared/agency.ts";
import {sha, suite, type Registration} from "./p3/register.ts";
import {expected,grade,policy,sequence,type Initial,type Review} from "./p3/protocol.ts";
import {score, pair} from "./p3/score.ts";
import {proofDir,record,saved,seal,type Run} from "./p3/blind.ts";
import {market} from "./p3/evidence.ts";

const id="round-1",dir="scripts/audit/p3",home=proofDir(id);
const reg=saved(join(dir,id+".json")) as Registration,summary=saved(join(dir,id+"-results.json"));
const db=process.env.OMB_L4_AUDIT_DB;
const onSite=it.runIf(db && existsSync(join(home,"review-seal.json")));

it("binds the published controls, source files, two full input and outcome intervals and all request receipts",()=>{
  expect(sha(readFileSync(join(dir,id+".json")))).toBe(summary.registration);
  expect(reg.order).toEqual(sequence(reg.windows));
  expect(reg.policy).toEqual(policy);
  expect(suite()).toEqual(reg.suite);
  expect(summary.phases.initial).toEqual(saved(join(dir,id+"-initial.json")));
  expect(summary).toMatchObject({round:id,model:reg.route.model,driver:reg.route.driver,effort:reg.route.effort});
  const receipts=summary.receipts as {phase:string;sessionDigest:string;initDigest:string;receiptDigest:string;
    start:string;end:string;arm:string;window:string;usage:{input:number;output:number};actualModel:string|null}[];
  expect(receipts).toHaveLength(16);
  for(const [i,r] of receipts.entries()){
    expect(r).toMatchObject({...reg.order[i%reg.order.length],attempt:1,invalid:false,error:null,providerTurns:1});
    expect(r.start).toBe(new Date(r.start).toISOString());
    expect(Date.parse(r.start)).toBeGreaterThanOrEqual(Date.parse(i?receipts[i-1].end:summary.publishedAt));
    expect(Date.parse(r.end)).toBeGreaterThan(Date.parse(r.start));
  }
  expect(new Set(receipts.map(r=>r.sessionDigest)).size).toBe(16);
  expect(receipts.every(r=>r.actualModel===null && r.receiptDigest && r.initDigest)).toBe(true);
  expect(Date.parse(reg.registered)).toBeLessThan(Date.parse(receipts[0].start));
  expect(receipts.slice(0,8).every(r=>r.phase==="initial" && r.end<summary.revealedAt)).toBe(true);
  expect(receipts.slice(8).every(r=>r.phase==="review" && r.start>=summary.revealedAt)).toBe(true);
  for(const {window} of reg.windows){
    const row=summary.scores.find((r:{window:string})=>r.window===window);
    expect(row.numericalPass).toBe(true);
    expect(Object.values(row.tests).every(x=>x===true)).toBe(true);
    for(const arm of ["control","learned"]){
      const rs=receipts.filter(r=>r.window===window && r.arm===arm);
      expect(rs).toHaveLength(4);
      expect(row[arm]).toMatchObject({quality:68,verified:12,research:4,recurrence:0,failures:0,retries:0,
        corrections:0,extraReads:0,duplicateReads:0,requests:4,cached:0});
      expect(row[arm].providerMs).toBe(rs.reduce((t,r)=>t+Date.parse(r.end)-Date.parse(r.start),0));
      expect(row[arm].tokens).toBe(rs.reduce((t,r)=>t+r.usage.input+r.usage.output,0));
      expect(row[arm].usd).toBeNull();
    }
    expect(row.learned.tokens).toBeLessThanOrEqual(row.control.tokens*0.95);
    expect(row.learned.elapsed).toBeLessThanOrEqual(row.control.elapsed);
  }
});

onSite("separates the concurrent production timeout and checks owner intervention during the frozen run",()=>{
  const {mandate:m}=auditSource(db!);
  const start=Date.parse(reg.registered);
  const trials=(["initial","review"] as const).flatMap(phase=>
    reg.order.map((_,i)=>saved(record(home,phase,i)) as Run));
  const end=trials.at(-1)!.end;
  const during=(t:number)=>t>=start && t<=end;
  const ids=new Set<string>(trials.flatMap(r=>r.attempts.map(t=>t.id)));
  expect(ids.size).toBe(16);
  expect(m.receipts.some(r=>ids.has(r.id) || !!r.request && ids.has(r.request))).toBe(false);
  const rows=m.receipts.filter(r=>during(r.at));
  expect(rows).toHaveLength(10);
  expect(new Set(rows.map(r=>r.work)).size).toBe(1);
  const job=m.work.find(w=>w.id===rows[0].work)!;
  expect(job.trigger).toBe("scan");
  expect(job.at).toBeLessThan(trials[0].attempts[0].started);
  expect(job.ownerAuthored || job.manualRetry).toBeFalsy();
  expect(rows.some(r=>r.kind==="input" || r.action==="本人要求续做" || r.kind==="message" || r.action==="实盘派单")).toBe(false);
  expect(m.revisions.some(r=>during(r.at))).toBe(false);
  expect(m.views.some(v=>during(v.at) || v.corrections?.some(c=>during(c.at*1000)))).toBe(false);
  const models=rows.filter(r=>r.kind==="model");
  expect(models.map(r=>[r.status,r.elapsedMs,!!r.usage])).toEqual([
    ["received",45284,true],["professional_native_timeout",125658,false]]);
  expect(rows.at(-1)?.status).toBe("blocked");
});

onSite("recomputes both scorecards and verifies the independent decimal implementation without a model call",()=>{
  expect(seal(reg,"review")).toEqual(summary.phases.review);
  expect(score(id)).toEqual(summary.scores);
  const check=execFileSync("/opt/openmausbot/quant/.venv/bin/python",["-B","scripts/audit/p3-independent.py",
    id,join(home,"ts.json")],{env:{...process.env,PYTHONPATH:"quant"},timeout:60000});
  expect(sha(check)).toBe(summary.independent);
},70000);

onSite("keeps the observed neutral results distinct from the earlier real break and reclaim",()=>{
  const {mandate:m,original}=auditSource(db!);
  const states=[336,337,339].map(n=>{
    const bars=original<Observation>(m.views[n-1].snapshot!).instruments[0].data.bars!.slice(-30);
    return expected(bars,29).state;
  });
  expect(states).toEqual(["neutral","confirmed","neutral"]);
  for(const i of [0,2]){
    const w=reg.windows[i===0?0:1];
    const bars=market(w.start,w.close,w.cutoff,900).bars.concat(market(w.close,w.reveal,w.reviewCutoff,900).bars);
    const j=saved(record(home,"initial",i)).answer as Initial,r=saved(record(home,"review",i)).answer as Review;
    expect(j.lastFive.every(b=>b.state==="neutral") && r.action==="keep_waiting").toBe(true);
    const adverse=grade(bars,j,{...r,state:"confirmed",action:"open_review"});
    expect(adverse.recurrence).toBe(1);
    expect(adverse.critical).toContain("review.action");
  }
},30000);

onSite("rejects a missing pair, an incorrect commitment and a reversal of the resource saving",()=>{
  const rows=["initial","review"].flatMap(phase=>reg.order.map((_,i)=>saved(record(home,
    phase as "initial"|"review",i)) as Run));
  const window=reg.windows[0].window;
  expect(()=>pair(reg,window,rows.slice(1))).toThrow("unpaired");
  const first=rows[1];
  const changed=(patch:Partial<Run>)=>pair(reg,window,rows.map(r=>r===first?{...r,...patch}:r));
  expect(changed({answer:{...first.answer as Initial,nextFloor:0}}).numericalPass).toBe(false);
  expect(changed({end:first.end+100000}).tests.elapsed).toBe(false);
  expect(changed({duplicateReads:1}).tests.effort).toBe(false);
  expect(changed({failures:1}).tests.failures).toBe(false);
},30000);
