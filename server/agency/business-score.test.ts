import {auditSource} from "./audit-source.ts";
import {costAudit} from "./cost-audit.ts";
import {execFileSync} from "node:child_process";
import {dirname,join} from "node:path";
import {reconcileVerifier} from "./agy-audit.ts";
import {auditBusinessTools} from "./business-tools.ts";
import {expect,it} from "vitest";
import {businessScore,pairBusinessTrials,unitCost} from "./business-score.ts";

it("keeps dispatches, passive events, rejections and unknowns separate",()=>{
  const rows=[
    {key:"d",kind:"dispatch" as const,work:"w",status:"EXECUTED",at:1,elapsedMs:4},
    {key:"d",kind:"dispatch" as const,work:"w",status:"EXECUTED",at:1},
    {key:"n",kind:"passive_event" as const,work:"w",status:"confirmed",at:2,noticeKey:"n"},
    {key:"r",kind:"rejection" as const,work:"w",status:"rejected",at:3},
    {key:"u",kind:"unknown" as const,work:"w",status:"unknown",at:4},
  ];
  const result=businessScore(rows,[]);
  expect(result.counts).toEqual({dispatch:1,passive_event:1,rejection:1,confirmed:0,unknown:1});
  expect(result.unresolved).toBe(1);
  expect(result.verdict).toBe("rejected");
});

it("pairs the first independent complete trial without reuse",()=>{
  const trial=(id:string,fromMs:number,costTokens:number):Parameters<typeof pairBusinessTrials>[0][number]=>({
    id,method:"m",signature:"s",work:id,fromMs,untilMs:fromMs+10,knownMs:fromMs+10,quality:"supported",costTokens,
  });
  expect(pairBusinessTrials([trial("a",0,100),trial("b",20,80),trial("c",40,60),trial("d",60,40)]))
    .toEqual([{first:"a",second:"b",method:"m",costDelta:20},{first:"c",second:"d",method:"m",costDelta:20}]);
  expect(pairBusinessTrials([trial("a",0,100),{...trial("b",20,80),quality:"inconclusive"}])).toEqual([]);
});

it("does not report unit cost for missing denominator or incomplete evidence",()=>{
  expect(unitCost(1200,0,true)).toBeNull();
  expect(unitCost(1200,2,false)).toBeNull();
  expect(unitCost(1200,2,true)).toBe(600);
});


const sample=(i:number)=>({
  id:"s"+i,method:"m",signature:"s",work:"w"+i,fromMs:20*i,untilMs:20*i+10,knownMs:20*i+12,
  quality:"supported" as const,costTokens:100-i,
});

it("keeps unknown totals unknown and never promotes token-only evidence",()=>{
  const trials=[0,1,2,3].map(sample);
  expect(businessScore([],trials)).toMatchObject({verdict:"pending",unitCost:null});
  expect(businessScore([],trials,394).verdict).toBe("pending");
  expect(businessScore([],trials.map((r,i)=>i===3?{...r,quality:"refuted"}:r),394).verdict).toBe("rejected");
  for(const n of [NaN,-1,0.5,Infinity,Number.MAX_SAFE_INTEGER+1]){
    expect(unitCost(n,1,true)).toBeNull();
    expect(unitCost(5,n,true)).toBeNull();
  }
});

it("does not pair before settlement, reuse a trial, or discard an unknown cost",()=>{
  const a=sample(0),b=sample(1);
  expect(pairBusinessTrials([{...a,knownMs:b.fromMs+1},b])).toEqual([]);
  expect(pairBusinessTrials([{...a,knownMs:b.fromMs},b])).toHaveLength(1);
  expect(pairBusinessTrials([a,{...b,id:a.id}])).toEqual([]);
  expect(pairBusinessTrials([a,b,{...sample(2),work:a.work},sample(3)])).toHaveLength(0);
  expect(pairBusinessTrials([a,{...b,costTokens:null},sample(2)])).toEqual([
    {first:a.id,second:b.id,method:a.method,costDelta:null},
  ]);
  for(const costTokens of [-1,NaN,1.5])expect(pairBusinessTrials([{...a,costTokens},b])).toEqual([]);
});

it("retains inconsistent receipts as unresolved instead of accepting the first result",()=>{
  const row={key:"d",kind:"dispatch" as const,work:"w",status:"EXECUTED",at:1,elapsedMs:2};
  const score=businessScore([row,{...row,status:"PENDING"}],[]);
  expect(score.unresolved).toBe(1);
  expect(score.measuredLatencyMs).toBeNull();
  expect(businessScore([{...row,elapsedMs:-1}],[]).measuredLatencyMs).toBeNull();
});

const db=process.env.OMB_L4_AUDIT_DB;
const from=Date.parse("2026-12-28T05:48:02Z"),until=Date.parse("2026-12-28T14:23:58.914Z");

it.runIf(db)("separates the committed B window's actual calls from exchange events and local opens",()=>{
  const report=costAudit(auditSource(db!),from,until);
  expect(report.businessTools).toMatchObject({
    receipts:249,active:220,passive:5,local:24,dispatches:3,confirmed:3,
    tripped:1,reconciled:1,rejected:1,failures:0,unverified:0,
    measured:217,measuredMs:343727,unmeasured:3,totalMs:null,
  });
  expect(report.summary).toMatchObject({effective:15,unfinished:1,crosses:2,perResult:null});
});

it.runIf(db)("does not confirm a replay, a receipt with a wrong event or a response outside the window",()=>{
  const source=auditSource(db!),m=source.mandate;
  const attempt=m.receipts.find(r=>r.action==="实盘派单" && r.at>=from && r.at<until)!;
  const event=m.receipts.find(r=>r.action==="交易所回执" && r.work===attempt.work && r.result===attempt.result)!;
  expect(auditBusinessTools(source,from,event.at)).toMatchObject({confirmed:0,dispatches:1,unverified:1});
  const altered=(patch:Partial<typeof event>)=>auditBusinessTools({...source,mandate:{...m,
    receipts:m.receipts.map(r=>r===event?{...r,...patch}:r)}},from,until);
  for(const patch of [{ref:"live-0-1"},{result:attempt.input},{work:"unknown"},{status:"other"}]){
    expect(altered(patch)).toMatchObject({confirmed:2,unverified:2});
  }
  expect(auditBusinessTools({...source,mandate:{...m,receipts:[...m.receipts,event]}},from,until))
    .toMatchObject({confirmed:2,unverified:3});
});

it.runIf(db)("exposes only aggregated evidence from the read-only command",()=>{
  const result=JSON.parse(execFileSync(process.execPath,["scripts/audit-north-star.ts",new Date(from).toISOString(),
    new Date(until).toISOString()],{encoding:"utf8",maxBuffer:16384}));
  expect(result).toMatchObject({version:auditSource(db!).version,
    summary:{total:2501106,effective:15},reconciliation:{status:"partial",mismatches:[]},
    costs:{requests:138,unknownCost:138,costUsd:null},business:{requestsMatch:true,verdict:"pending"}});
  expect(JSON.stringify(result)).not.toMatch(/[a-f0-9]{64}|[a-f0-9]{8}-[a-f0-9]{4}-|"work"|"claim"|"channel"|"mandate"/);
},30000);

it.runIf(db)("matches the independently verified problem set and keeps financial improvement unproven",()=>{
  const source=auditSource(db!),dir=dirname(db!);
  const verifier=JSON.parse(execFileSync("/opt/openmausbot/quant/.venv/bin/python",["-B",
    "quant/scripts/verify_l4_evidence.py","--mandate-db",db!,"--objects-dir",join(dir,"objects"),
    "--usage-jsonl",join(dir,"../usage/2026-12.jsonl"),"--from-utc",new Date(from).toISOString(),
    "--until-utc",new Date(until).toISOString()],{encoding:"utf8",maxBuffer:8388608}));
  const result=reconcileVerifier(source,verifier,from,until);
  expect(result.business).toMatchObject({
    tools:{active:220,passive:5,confirmed:3,totalMs:null},toolsMatch:true,requestsMatch:true,methodsMatch:true,
    effective:15,independentEffective:15,problemSetMatch:true,legacyEffective:22,
    assessments:290,memoryEvaluations:241,assessmentsMatch:true,methodPairs:0,
    programs:{total:30,bound:30,datasets:30,results:28,verified:28},programsMatch:true,
    comparisonsMatch:true,comparisons:{total:27,policy:27,groups:27,inputs:27,windows:27,reports:27,verified:27,settled:26,notDue:1,beyondHead:0},
    researchMatch:true,research:{total:32,verified:32,paperLinked:26,frozen:30,assignedMethods:30,paperMethods:27,eligibleSources:3},
    trialsMatch:true,trials:{candidates:31,unregistered:31,registered:0,compared:0,complete:false},
    independentReuse:0,independentRejection:0,unitCost:null,investmentReturn:null,verdict:"pending",
  });
  expect(result.business.gaps).toEqual(expect.arrayContaining(["incomplete_window","point_in_time","missing_costs","insufficient_pairs","program_evidence","prospective_registration","method_source","unsettled_comparison"]));
  expect(result.levels.E07.level).toBe("L0");
  expect(result.reconciliation.mismatches).toEqual([]);
  expect(result.reconciliation.unverified).toContain("request_integrity");
  verifier.accounting.request_digest="changed";
  verifier.frozen_methods_audit.sample_digest="changed";
  verifier.frozen_methods_audit.programs.digest="changed";
  verifier.frozen_methods_audit.trials.digest="changed";
  verifier.frozen_methods_audit.research.digest="changed";
  verifier.frozen_methods_audit.comparisons.digest="changed";
  verifier.business_tools.active++;
  verifier.accounting.business_outcomes.digest="other";
  const mismatch=reconcileVerifier(source,verifier,from,until).business;
  expect(mismatch).toMatchObject({toolsMatch:false,requestsMatch:false,methodsMatch:false,programsMatch:false,trialsMatch:false,researchMatch:false,comparisonsMatch:false,
    problemSetMatch:false,unitCost:null,verdict:"pending"});
},30000);

it.runIf(db)("keeps whole days separate by revision and never fills missing historical account bindings",()=>{
  for(const [day,problems,judged,verified] of [[27,50,46,34],[28,38,35,16]]){
    const raw=execFileSync(process.execPath,["scripts/audit-north-star.ts",
      "2026-12-"+day+"T00:00:00Z","2026-12-"+(day+1)+"T00:00:00Z"],{encoding:"utf8",maxBuffer:16384});
    const report=JSON.parse(raw);
    expect(report.summary).toMatchObject({problems,judged,effective:verified});
    expect(report.reconciliation).toMatchObject({status:"partial",mismatches:[]});
    expect(report.business).toMatchObject({effective:verified,independentEffective:verified,problemSetMatch:true,
      methodsMatch:true,toolsMatch:true,requestsMatch:true,unitCost:null,investmentReturn:null});
    if(day===27)expect(report.business.tools).toMatchObject({dispatches:1,confirmed:0,unverified:2,rejected:1});
    if(day===28)expect(report.business).toMatchObject({verifiedMethods:40,unverifiedMethods:1,methodPairs:0});
  }
},60000);

it.runIf(db)("rejects ambiguous or missing tool evidence on legacy decisions with no original map",async()=>{
  const {originalAnswer}=await import("./cost-proof.ts");
  const source=auditSource(db!),m=source.mandate;
  const candidate=m.views.find(v=>v.at>=Date.parse("2026-12-24T00:00:00Z") && v.at<Date.parse("2026-12-26T00:00:00Z")
    && v.action==="wait" && v.uses.some(u=>m.work.some(w=>w.id===u.ref && w.parent===v.work && w.stage==="evidence")));
  expect(!!candidate).toBe(true);
  const v=candidate!,parent=m.work.find(w=>w.id===v.work)!;
  const job=m.work.find(w=>w.parent===v.work && w.stage==="evidence" && v.uses.some(u=>u.ref===w.id))!;
  const model=m.receipts.findLast(r=>r.kind==="model" && r.work===v.work && r.at<=v.at)!;
  const tool=m.receipts.find(r=>r.kind==="tool" && r.work===job.id && r.status==="returned")!;
  expect("originals" in model).toBe(false);
  expect(!!originalAnswer(source,parent,model)).toBe(true);
  const rest=m.receipts.filter(r=>r!==tool);
  for(const rows of [[],[tool,tool],[{...tool,result:job.snapshot}],[{...tool,status:"cancelled"}],
    [{...tool,at:model.at+1}],[{...tool,elapsedMs:-1}],[{...tool,input:tool.result}]]){
    const changed={...source,mandate:{...m,receipts:[...rest,...rows]}};
    expect(()=>originalAnswer(changed,parent,model)).toThrow();
  }
});

it.runIf(db)("retains the late exchange receipts and the earlier scan across accounting windows",()=>{
  const {mandate:m}=auditSource(db!);
  const late=m.receipts.filter(r=>r.work===m.views[408].work && r.action==="交易所回执" && r.at>=until);
  expect(late).toHaveLength(32);
  expect(late.filter(r=>r.at>=Date.parse("2026-12-29T00:00:00Z"))).toHaveLength(30);
  expect(late.at(-1)?.status).toBe("STOPPED");
  const first=m.receipts.find(r=>r.action==="Register comparison before inference")!;
  const scan=m.receipts.filter(r=>r.work===first.work);
  const boundary=Date.parse("2026-12-29T00:00:00Z");
  expect(scan.some(r=>r.kind==="tool" && r.at<boundary && r.status==="returned")).toBe(true);
  expect(scan.find(r=>r.kind==="model")!.at).toBeGreaterThan(boundary);
});

it.runIf(db)("verifies the exact monitor reuse or replacement before crediting a settled judgment",async()=>{
  const {verifiedDecision}=await import("./cost-proof.ts");
  const source=auditSource(db!),m=source.mandate,end=Date.parse("2026-12-31T10:25:00Z");
  for(const n of [441,442,445,446,447,448,449,450,451,452,454]){
    const v=m.views[n-1],w=m.work.find(j=>j.id===v.work)!;
    const link=m.receipts.find(r=>n===442 ? r.status==="cancelled" && r.at===m.work.find(j=>j.original===v.id && j.wake)!.at
      : r.work===w.id && r.status==="reused")!;
    const check=(receipts=m.receipts,until=end)=>verifiedDecision({...source,mandate:{...m,receipts}},w,v,receipts,until)?.outcome;
    expect(check()).toBe("verified_wait");
    expect(check(m.receipts.filter(r=>r!==link))).toBeUndefined();
    expect(check([...m.receipts,link])).toBeUndefined();
    expect(check(m.receipts,link.at)).toBeUndefined();
  }
});

it.runIf(db)("keeps prior work on the same question out of the denominator and does not attribute an unbound cost loss to a method",()=>{
  const report=JSON.parse(execFileSync(process.execPath,["scripts/audit-north-star.ts",
    "2026-12-30T20:00:00Z","2026-12-31T10:25:00Z"],{encoding:"utf8",maxBuffer:65536}));
  expect(report.reconciliation.mismatches).toEqual([]);
  expect(report.summary).toMatchObject({effective:17,crosses:3,perResult:null});
  expect(report.business).toMatchObject({problemSetMatch:true,requestsMatch:true,methodsMatch:true,
    independentEffective:17,methodPairs:0,verifiedMethods:0,verdict:"rejected",trials:{compared:16,failed:8,complete:false}});
},30000);
