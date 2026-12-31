import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import type { Observation, Receipt } from "../../shared/agency.ts";
import { auditSource } from "./audit-source.ts";
import { autonomous, proofHash } from "./independence.ts";
import { auditTrials, registeredComparisons, trialHash, trialPlan, trialStatus } from "./trial-registration.ts";

const db=process.env.OMB_L4_AUDIT_DB;
const from=Date.parse("2026-12-20T00:00:00Z"),until=Date.parse("2026-12-29T00:00:00Z");

function historical(){
  const source=auditSource(db!),m=source.mandate;
  const samples=m.work.flatMap((w,index)=>{
    if(!autonomous(w) || !w.snapshot)return [];
    const rows=m.receipts.filter(r=>r.work===w.id),first=rows.find(r=>r.kind==="model" && r.trigger!=="intake");
    if(!first?.input || !first.identityVersion || first.at<from || first.at>=until)return [];
    const request=source.original<Parameters<typeof trialPlan>[4]>(first.input);
    const packet=JSON.parse(request.messages![1].content);
    if(!packet.liveMode)return [];
    const obs=source.original<Observation>(w.snapshot);
    const agent=m.revisions.find(c=>c.version===w.revision)!.profile.agent;
    // Exercise today's input projection only. Historical receipts lack the explicit author and domain.
    const model={...first,agent};
    const plan=trialPlan(m,w,obs,model,request);
    return [{index,w,obs,model,packet,request,plan,rows,first}];
  });
  return {source,m,samples};
}

it("compares the exact multiset of cost originals and rejects reused evidence",()=>{
  const digest=proofHash(["a","b"]);
  const trial={complete:true,compared:2,comparisonDigest:digest};
  expect(registeredComparisons(trial,{candidates:2,comparisonDigest:digest})).toBe(true);
  expect(registeredComparisons(trial,{candidates:2,comparisonDigest:proofHash(["a","a"])})).toBe(false);
  expect(registeredComparisons({...trial,complete:false},{candidates:2,comparisonDigest:digest})).toBe(false);
  expect(registeredComparisons(trial,{candidates:1,comparisonDigest:digest})).toBe(false);
});

it("preserves numeric values and key types across the two implementations",()=>{
  expect(trialHash({a:1.0,b:-0})).toBe(trialHash({b:0,a:1}));
  expect(trialHash([1,{}])).not.toBe(trialHash(["1",[]]));
  for(const n of [Infinity,NaN,Number.MAX_SAFE_INTEGER+1])expect(()=>trialHash(n)).toThrow();
});

it.runIf(db)("projects the original first requests independently without registering any history",()=>{
  const {m,samples,source}=historical();
  expect(samples).toHaveLength(57);
  expect(samples.every(s=>!!s.plan)).toBe(true);
  const independent=execFileSync("/opt/openmausbot/quant/.venv/bin/python",["-B","-c",`
import json, os, sys
from pathlib import Path
from quant.scripts import verify_l4_evidence as v, l4_trials as trials
db = Path(os.environ["OMB_L4_AUDIT_DB"])
m = v.load_mandate_readonly(db)
def read(key):
    return v._read_verified_object(db.parent / "objects", key)[0]
keys = []
for i in json.load(sys.stdin):
    w = m["work"][i]
    first = next(r for r in m["receipts"] if r.get("work") == w["id"] and trials._model(r))
    agent = next(c["profile"]["agent"] for c in m["revisions"] if c["version"] == w["revision"])
    plan = trials.plan(m, w, read(w["snapshot"]), dict(first, agent=agent), read(first["input"]))
    keys.append(v._proof_hash(plan))
print(v._proof_hash(keys))
`],{input:JSON.stringify(samples.map(s=>s.index)),encoding:"utf8"});
  expect(independent.trim()).toBe(proofHash(samples.map(s=>proofHash(s.plan))));
  expect(auditTrials(m,source.original,from,until)).toMatchObject({candidates:413,unregistered:413,registered:0,complete:false});
},30000);

it.runIf(db)("stratifies only on information available before the first inference",()=>{
  const {m,samples}=historical();
  const {w,obs,model,request,packet,plan}=samples[0];
  const project=(patch:object)=>({...request,messages:[request.messages![0],{role:"user",content:JSON.stringify({...packet,...patch})}]});
  const group=(...args:Parameters<typeof trialPlan>)=>trialPlan(...args)?.group;
  const changed=(...args:Parameters<typeof trialPlan>)=>{
    expect(group(...args)).toBeDefined();
    expect(group(...args)).not.toBe(plan!.group);
  };
  expect(group(m,{...w,state:"blocked",artifact:undefined,finished:undefined},obs,model,request)).toBe(plan!.group);
  changed(m,w,{...obs,portfolio:{...obs.portfolio,limits:{...obs.portfolio.limits as object,stop_risk:0.123456}}},model,request);
  changed(m,w,obs,{...model,model:{...model.model!,variant:"higher"}},{...request,reasoningEffort:"higher"});
  changed(m,w,{...obs,instruments:obs.instruments.map((i,k)=>k?i:{...i,gaps:i.gaps+1})},model,request);
  const revision=obs.accountGrant!.revision+1;
  changed(m,w,{...obs,accountGrant:{...obs.accountGrant!,revision}},model,
    project({liveMode:{...packet.liveMode,grantRevision:revision}}));
  expect(group(m,w,obs,model,project({tradeListRevision:w.tradeListRevision!+1}))).toBeUndefined();
  expect(group(m,w,obs,model,{...request,reasoningEffort:"different"})).toBeUndefined();
  expect(group(m,w,obs,{...model,agent:undefined},request)).toBeUndefined();
  expect(group(m,w,obs,model,project({observedAt:obs.as_of+1}))).toBeUndefined();
  expect(group(m,w,obs,model,project({reserve:{reserve:0,reserve_usd:Infinity}}))).toBeUndefined();
});

it.runIf(db)("checks the registration sequence as a pure projection on an observed completion",()=>{
  const {m,samples,source}=historical();
  const {w,obs,model,request,packet,rows,first}=samples.find(x=>x.rows.some(r=>r.action==="冻结独立对照口径"))!;
  // Only the pure check receives the two new fields. No receipt or original is written.
  const input={...request,messages:[request.messages![0],{role:"user",content:JSON.stringify({...packet,evidenceDomain:"live"})}]};
  const route={...model,input:proofHash(input)};
  const expected=trialPlan(m,w,obs,route,input)!;
  const mark:Receipt={at:first.at,kind:"event",id:"projection",work:w.id,action:"Register comparison before inference",
    status:"registered",ref:w.snapshot,input:route.input,result:proofHash(expected)};
  const calls=rows.filter(r=>r.kind==="model").map(r=>r===first?route:{...r,agent:model.agent});
  const freeze=rows.find(r=>r.action==="冻结独立对照口径")!;
  const read=<T,>(key:string):T=>key===mark.result?expected as T:key===route.input?input as T:source.original<T>(key);
  const check=(rs:Receipt[],work=w)=>trialStatus(m,work,rs,read,until).state;
  expect(check([mark,...calls,freeze])).toBe("compared");
  expect(check([mark,...calls])).toBe("pending");
  expect(check([mark,mark,...calls,freeze])).toBe("invalid");
  expect(check([...calls,mark,freeze])).toBe("invalid");
  expect(check([{...mark,at:first.at+1},...calls,freeze])).toBe("invalid");
  expect(check([mark,{...route,input:undefined},freeze])).toBe("invalid");
  expect(check([mark,...calls,freeze],{...w,revision:w.revision+1})).toBe("invalid");
  for(const patch of [{status:"requested"},{actualModel:"other"},{elapsedMs:-1},{at:NaN},{agent:undefined}]){
    expect(check([mark,route,{...calls.at(-1)!,...patch},freeze])).toBe("failed");
  }
  expect(check([mark,...calls,freeze],{...w,state:"cancelled"})).toBe("failed");
});

const nativeFrom=Date.parse("2026-12-30T20:00:00Z"),nativeUntil=Date.parse("2026-12-31T10:25:00Z");

it.runIf(db)("preserves actual failures and recognizes settled trials with a pinned request but no cloud attestation",async()=>{
  const s=auditSource(db!),m=s.mandate;
  const result=auditTrials(m,s.original,nativeFrom,nativeUntil);
  expect(result).toMatchObject({candidates:24,registered:24,invalid:0,failed:8,compared:16,
    groups:13,configuredOnly:21,complete:false});
  const {comparisonAudit}=await import("./comparison-audit.ts");
  expect(comparisonAudit(s,nativeFrom,nativeUntil)).toMatchObject({total:16,groups:16,verified:16,settled:16});
  const independent=execFileSync("/opt/openmausbot/quant/.venv/bin/python",["-B","-c",`
from pathlib import Path
import os, json
from quant.scripts import verify_l4_evidence as v, l4_trials as t
f = Path(os.environ["OMB_L4_AUDIT_DB"])
m = v.load_mandate_readonly(f)
def read(key):
    return v._read_verified_object(f.parent / "objects", key)[0]
print(json.dumps(t.audit(m, read, ${nativeFrom}, ${nativeUntil})))
`],{encoding:"utf8"});
  expect(JSON.parse(independent)).toEqual(result);
},30000);

it.runIf(db)("binds every unreported turn to the selected instance, model, effort and original response",()=>{
  const s=auditSource(db!),m=s.mandate;
  const mark=m.receipts.find(r=>r.action==="Register comparison before inference" &&
    r.at>=Date.parse("2026-12-31T09:05:00Z"))!;
  const w=m.work.find(w=>w.id===mark.work)!;
  const rows=m.receipts.filter(r=>r.work===mark.work);
  const last=rows.findLast(r=>r.kind==="model")!;
  expect(last.actualModel).toBeUndefined();
  const status=(patch:Partial<Receipt>,read=s.original)=>trialStatus(m,w,rows.map(r=>r===last?{...r,...patch}:r),read,nativeUntil).state;
  expect(status({})).toBe("compared");
  for(const patch of [{actualModel:"other"},{model:{...last.model!,instanceId:"other"}},{result:undefined},
    {agent:undefined},{recallSuppressed:true} as const,{usageStatus:"unavailable",status:"unavailable"}])
    expect(status(patch)).toBe("failed");
  for(const patch of [{model:"different"},{reasoningEffort:"different"}]){
    const read=<T,>(key:string):T=>key===last.input?{...s.original<object>(key),...patch} as T:s.original<T>(key);
    expect(status({},read)).toBe("failed");
  }
  for(const reply of [{text:" "},{text:"ok",error:"refused"},{text:"ok",actualModel:"conflicting"},
    {toolCalls:"invalid"}]){
    const read=<T,>(key:string):T=>key===last.result?reply as T:s.original<T>(key);
    expect(status({},read)).toBe("failed");
  }
  expect(last.actualModel).toBeUndefined();
});

it.runIf(db)("does not treat an in-flight turn as a failure or use a later response at the cutoff",()=>{
  const s=auditSource(db!),m=s.mandate;
  const mark=m.receipts.findLast(r=>r.action==="Register comparison before inference" && r.at<nativeUntil)!;
  const w=m.work.find(w=>w.id===mark.work)!;
  const first=m.receipts.find(r=>r.work===w.id && r.kind==="model")!;
  const cutoff=first.at+first.elapsedMs!;
  const rows=m.receipts.filter(r=>r.work===w.id && r.at<cutoff);
  const read=<T,>(key:string):T=>{
    if(key===first.result)throw Error("Future response");
    return s.original<T>(key);
  };
  expect(trialStatus(m,w,rows,read,cutoff).state).toBe("pending");
  expect(trialStatus(m,{...w,state:"running"},rows.map(r=>r!==first?r:
    {...r,status:"requested",elapsedMs:undefined,result:undefined}),read,cutoff).state).toBe("pending");
});
