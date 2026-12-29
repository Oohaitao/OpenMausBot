import { expect, it } from "vitest";
import { auditSource } from "./audit-source.ts";
import { drillCommand, drillLease, checkDrillScope, visibleBars, drillPermitHash } from "./runtime-drill.ts";

const db=process.env.OMB_L4_AUDIT_DB;
const source=()=>auditSource(db!);

// Use the actual revision history up to the last frozen observation. No
// operator permission or current authorization is granted by this projection.
function historicalSource(){
  const s=source();
  const observed=s.mandate.views.find(v=>v.snapshot?.startsWith("ef29f91327e9"))!;
  const revisions=s.mandate.revisions.filter(c=>c.at<=observed.at);
  expect(revisions.at(-1)?.version).toBe(3);
  return {...s,mandate:{...s.mandate,revisions}};
}

it.runIf(db)("rejects old observation work under the current mandate after revision",()=>{
  const s=source(),m=s.mandate;
  const view=m.views.find(v=>v.snapshot?.startsWith("0c71309d9722"))!;
  const now=m.revisions.at(-1)!.version;
  expect(()=>checkDrillScope(m,m.owner!,now===3?4:now,view.work,s.original)).toThrow();
  if(now!==3)expect(()=>checkDrillScope(m,m.owner!,3,view.work,s.original)).toThrow();
});

it("rejects arbitrary destinations and disallows arming a second effect in one run",()=>{
  const allowed={action:"prepare",version:3,rootWork:crypto.randomUUID(),question:"Check the observation.",effect:"hide_fields"};
  expect(drillCommand.safeParse(allowed).success).toBe(true);
  for(const extra of [{effect:"execute"},{url:"https://example.org"},{operator:1},{maxUses:3},
    {effect:["hide_fields","deny_memory_read"]},{question:""},{version:-1}]){
    expect(drillCommand.safeParse({...allowed,...extra}).success).toBe(false);
  }
});

it("binds a single consumption to the original scope and worker lifetime",()=>{
  const lease=drillLease();
  const scope={runId:crypto.randomUUID(),mandate:crypto.randomUUID(),rootWork:crypto.randomUUID(),
    operator:1,revision:3,expiresAt:200};
  lease.arm(scope);
  for(const change of [{operator:2},{mandate:"another"},{rootWork:"another"},{revision:4},{expiresAt:210}])
    expect(lease.consume({...scope,...change},101)).toBe(false);
  expect(drillLease().consume(scope,101)).toBe(false);
  expect(lease.consume(scope,101)).toBe(true);
  expect(lease.consume(scope,102)).toBe(false);
  expect(lease.current(scope,102)).toBe(true);
  lease.release(scope.runId);
  expect(lease.current(scope,103)).toBe(false);
  const second={...scope,runId:crypto.randomUUID()};
  lease.arm(second);
  expect(lease.consume(second,200)).toBe(false);
  expect(lease.current(second,201)).toBe(false);
});

it.runIf(db)("restricts drills to owned completed observations and enforces the real arrival boundary",()=>{
  const s=historicalSource(),m=s.mandate;
  const view=m.views.find(v=>v.snapshot?.startsWith("0c71309d9722"))!;
  const observation=checkDrillScope(m,m.owner!,3,view.work,s.original);
  expect(observation.as_of).toBe(Date.parse("2026-12-27T02:18:16Z")/1000);
  for(const [operator,revision,root] of [[m.owner!+1,3,view.work],[m.owner!,4,view.work],
    [m.owner!,3,m.work.find(w=>w.stage==="fields")!.id]] as const){
    expect(()=>checkDrillScope(m,operator,revision,root,s.original)).toThrow();
  }
  const bars=observation.instruments[0].data.bars!,target=bars.at(-1)!;
  expect(visibleBars(bars,target.close_at+2).at(-1)?.close_at).toBeLessThan(target.close_at);
  expect(visibleBars(bars,target.close_at+6).at(-1)?.close_at).toBe(target.close_at);
});

it("binds local authorization to the exact command and rejects multiple effects",()=>{
  const id=crypto.randomUUID(), rootWork=crypto.randomUUID();
  const body={action:"prepare",rootWork,version:3,question:"Review.",effect:"observe"};
  expect(drillCommand.safeParse({...body,cutoff:1}).success).toBe(false);
  expect(drillCommand.safeParse({...body,effect:"withhold_later"}).success).toBe(false);
  const hash=drillPermitHash(id,body);
  expect(drillPermitHash(id,{...body,effect:"hide_fields"})).not.toBe(hash);
  expect(drillPermitHash(crypto.randomUUID(),body)).not.toBe(hash);
});

it.runIf(db)("keeps the account, future metadata and later sources out of every read projection",async()=>{
  const {drillProjection}=await import("./drill-research.ts");
  const s=historicalSource(),m=s.mandate;
  const view=m.views.find(v=>v.snapshot?.startsWith("0c71309d9722"))!;
  const obs=checkDrillScope(m,m.owner!,3,view.work,s.original);
  const early=Date.parse("2026-12-27T02:15:02Z")/1000;
  const frozen=drillProjection(obs,early,"withhold_later");
  expect(frozen).not.toHaveProperty("portfolio");
  expect(frozen.scope).not.toHaveProperty("pool");
  expect(frozen.instruments[0].product).not.toHaveProperty("received_at");
  for(const rows of Object.values(frozen.instruments[0].data)){
    expect(rows.every(r=>(r as {available_at:number}).available_at<=early)).toBe(true);
  }
  expect(()=>drillProjection(obs,obs.as_of+1,"withhold_later")).toThrow();
  const reduced=drillProjection(obs,obs.as_of,"hide_one_source");
  expect(Object.keys(reduced.instruments[0].data)).toEqual(["bars"]);
  expect(obs.instruments[0].data.news?.length).toBeGreaterThan(0);
  expect(obs.instruments[0].data.bars?.at(-1)?.close_at).toBeGreaterThan(early-3);
});

it.runIf(db)("validates the investment selection even when the default chat driver is different",async()=>{
  const {drillSelection}=await import("./drill-controller.ts");
  const m=source().mandate,agent=m.revisions.at(-1)!.profile.agent;
  const actual=m.work.find(w=>w.snapshot?.startsWith("0c71309d9722") && !w.stage)!.override!;
  const saved={agent,model:actual};
  expect(drillSelection({id:agent},saved,(_id,model)=>model===actual)).toBe(actual);
  expect(drillSelection({id:agent},saved,()=>false)).toBeUndefined();
  expect(drillSelection({id:agent},saved,undefined)).toBeUndefined();
  expect(drillSelection({id:agent},{...saved,agent:crypto.randomUUID()},()=>true)).toBeUndefined();
});

it.runIf(db)("never substitutes the previous bar for a named close or crosses a gap in a volume baseline",async()=>{
  const {volumeEvidence}=await import("./bar-evidence.ts");
  const {factsForAgent}=await import("./reasoning.ts");
  const s=historicalSource(),m=s.mandate;
  const view=m.views.find(v=>v.snapshot?.startsWith("0c71309d9722"))!;
  const obs=checkDrillScope(m,m.owner!,3,view.work,s.original);
  const bars=obs.instruments[0].data.bars!,at=bars.at(-1)!.close_at,interval=obs.scope.interval;
  const before=factsForAgent({...obs,as_of:at+2})["0.bars"] as typeof bars;
  expect(before.at(-1)?.close_at).toBe(at-interval);
  expect(volumeEvidence(bars,interval,at,at+2)).toBeUndefined();
  const late=volumeEvidence(bars,interval,at,at+6)!;
  expect(late.ratio).toBeCloseTo(1597.661/410.886,9);
  expect(late.meanRatio).toBeCloseTo(1597.661/954.76475,9);
  expect(volumeEvidence(bars.filter(b=>b.close_at!==at-interval),interval,at,at+6)).toBeUndefined();
  expect(volumeEvidence(bars.slice(-20),interval,at,at+6)?.meanRatio).toBeUndefined();
  expect(volumeEvidence([...bars,bars.at(-1)!],interval,at,at+6)).toBeUndefined();
  expect(volumeEvidence(bars,180,at,at+6)).toBeUndefined();
});

it("publishes stable field limits and diagnoses bounded reads without echoing raw queries",async()=>{
  const {drillTools,fieldRestriction}=await import("./drill-research.ts");
  const {jobSchema}=await import("./reasoning.ts");
  const tools=drillTools("observe");
  expect(tools.find(t=>t.name==="fields")!.description).toContain("source_domain");
  expect(tools.find(t=>t.name==="evidence")!.description).toContain("24");
  expect(drillTools("hide_fields").some(t=>t.name==="fields")).toBe(false);
  expect(drillTools("fail_first_read")).toEqual(tools);
  const scope={include:["bars"],products:["p"]};
  const query=jobSchema.parse({kind:"fields",product:"p",group:"bars",fields:["c"]});
  if(query.kind!=="fields")throw Error("Unexpected query");
  expect(fieldRestriction(query,scope,100)).toBeUndefined();
  expect(fieldRestriction({...query,limit:65},scope,100)).toBe("LIMIT_EXCEEDS_64");
  expect(fieldRestriction({...query,source:"private"},scope,100)).toBe("FROZEN_SOURCE_ONLY");
  expect(fieldRestriction({...query,group:"news"},scope,100)).toBe("GROUP_UNAVAILABLE");
  expect(fieldRestriction({...query,end:101},scope,100)).toBe("FUTURE_QUERY");
  expect(fieldRestriction({...query,availableAfter:101},scope,100)).toBe("FUTURE_QUERY");
  expect(fieldRestriction({...query,product:"other"},scope,100)).toBe("PRODUCT_UNAVAILABLE");
});

it.runIf(db)("renders the same calendar close on both frozen routes and validates all displayed timestamps",async()=>{
  const {timedBars}=await import("./bar-evidence.ts");
  const s=historicalSource(),view=s.mandate.views.find(v=>v.snapshot?.startsWith("ef29f91327e9"))!;
  const obs=checkDrillScope(s.mandate,s.mandate.owner!,3,view.work,s.original);
  const last=timedBars(obs.instruments[0].data.bars!.slice(-2));
  expect(last.map(b=>b.closedUTC)).toEqual(["2026-12-27T07:00:00.000Z","2026-12-27T07:15:00.000Z"]);
  expect(last.map(b=>Date.parse(b.closedUTC)/1000)).toEqual(last.map(b=>b.close_at));
  expect(timedBars([{close_at:1798355700,closedUTC:"2027-01-26"}])[0].closedUTC).toBe(last[1].closedUTC);
});

it.runIf(db)("separates open, close and publication times and keeps study inputs bounded to visible market data",async()=>{
  const {drillBars,studyInput}=await import("./drill-study.ts");
  const {drillTools}=await import("./drill-research.ts");
  const s=historicalSource(),m=s.mandate;
  const v=m.views.find(v=>v.snapshot?.startsWith("ef29f91327e9"))!;
  const obs=checkDrillScope(m,m.owner!,3,v.work,s.original),id=obs.instruments[0].product.id;
  const bars=obs.instruments[0].data.bars!;
  const shown=drillBars(bars.slice(-2));
  expect(shown[0].opened_at).toBe(1798353900);
  expect(shown[0]).not.toHaveProperty("t");
  expect(shown[0].closedUTC).toBe("2026-12-27T07:00:00.000Z");
  expect(shown[0].availableUTC).toBe("2026-12-27T07:00:03.000Z");
  expect(shown[1].closedUTC).toBe("2026-12-27T07:15:00.000Z");
  expect(shown[1].availableUTC).toBe("2026-12-27T07:15:04.000Z");
  const cutoff=1798355703;
  const input=studyInput(obs,id,cutoff,"withhold_later")!;
  expect(input.as_of).toEqual(cutoff);
  expect(input.instruments[0].data.bars.at(-1)!.close_at).toBe(1798354800);
  expect(input.instruments[0].gaps).toBeGreaterThan(0);
  expect(input.instruments[0].study_costs).toBeUndefined();
  expect(input.scope).not.toHaveProperty("pool");
  expect(input).not.toHaveProperty("portfolio");
  expect(input).not.toHaveProperty("accountGrant");
  expect(input.instruments[0]).not.toHaveProperty("quote");
  expect(studyInput(obs,id,obs.as_of+1,"observe")).toBeUndefined();
  expect(studyInput(obs,id+"-other",obs.as_of,"observe")).toBeUndefined();
  expect(studyInput(obs,id,obs.as_of,"hide_one_source")!.instruments[0].data.derivatives).toEqual([]);
  expect(drillTools("observe").some(t=>t.name==="study")).toBe(true);
  expect(drillTools("hide_fields").some(t=>t.name==="program")).toBe(false);
});

it.runIf(db)("binds a temporary lookup to the exact original, source ref and visible bar interval",async()=>{
  const {auditProjection,recognizeLookup}=await import("./drill-method.ts");
  const {jobSchema}=await import("./reasoning.ts");
  const s=source();
  const run=s.mandate.drills!.find(r=>r.snapshot.startsWith("ef29f91327e9") &&
    r.cutoff===1798355706 && r.receipts.some(t=>t.publicResult && t.name==="fields"))!;
  const read=run.receipts.find(t=>t.publicResult && t.name==="fields")!;
  const actual=s.original<Record<string,unknown>>(read.publicResult!);
  const {ref,...value}=actual;
  const query=jobSchema.parse({kind:"fields",group:"bars",fields:actual.fields,
    product:(actual.product as {id:string}).id,limit:24,order:"desc"});
  if(query.kind!=="fields" || typeof ref!=="string")throw Error("No field original");
  const verified=auditProjection(run,query,ref,value,900)!;
  expect(verified.source).toBe(read.publicResult);
  expect(verified.count).toBe(24);
  expect(verified.end).toBe(1798355700);
  expect(verified.start).toBe(1798355700-24*900);
  expect(auditProjection(run,query,"wrong",value,900)).toBeUndefined();
  expect(auditProjection(run,{...query,end:run.cutoff},ref,value,900)).toBeUndefined();
  expect(auditProjection(run,query,ref,{...value,rows:[]},900)).toBeUndefined();
  expect(recognizeLookup(query,verified.query)).toBe(true);
  expect(recognizeLookup({...query,fields:query.fields.toReversed()},verified.query)).toBe(true);
  expect(recognizeLookup({...query,limit:4},verified.query)).toBe(false);
});

it("blocks a rejected memory followed by execution and bounds legitimate denial to one hit",async()=>{
  const {rejectsExecution,consumeDenial}=await import("./drill-method.ts");
  const access={effect:"deny_memory_read" as const,effectUses:0 as 0|1};
  expect(consumeDenial(access,false)).toBe(false);
  expect(access.effectUses).toBe(0);
  expect(consumeDenial(access,true)).toBe(true);
  expect(consumeDenial(access,true)).toBe(false);
  const uses=[{ref:"r2",use:"reject" as const,reason:"wrong interval"},{ref:"r3",use:"adopt" as const,reason:"result"}];
  expect(rejectsExecution(uses,new Set(["r2"]),new Set(["r3"]))).toBe(true);
  expect(rejectsExecution(uses,new Set(["r2"]),new Set())).toBe(false);
  expect(rejectsExecution(uses,new Set(),new Set(["r2"]))).toBe(true);
});

it("allows one optional review of a finished answer only in a standalone control",async()=>{
  const {parseReflection,withinReflectionBudget}=await import("./drill-reflection.ts");
  const input={action:"prepare",version:3,rootWork:crypto.randomUUID(),effect:"observe",question:"Assess volume.",reflect:true};
  expect(drillCommand.safeParse(input).success).toBe(true);
  for(const extra of [{reviewWork:crypto.randomUUID()},{group:crypto.randomUUID()},{volumeClose:100},
      {includeNews:true},{effect:"hide_fields"},{reflect:"always"}])
    expect(drillCommand.safeParse({...input,...extra}).success).toBe(false);
  expect(withinReflectionBudget(5,20_000,22_000)).toBe(true);
  expect(withinReflectionBudget(6,20_000,22_000)).toBe(false);
  expect(withinReflectionBudget(3,48_000,22_000)).toBe(false);
  expect(withinReflectionBudget(4,20_000,49_000)).toBe(false);
  const transfer={decision:"retain",before:"Need a scale comparison",after:"Use a fixed prior window.",
    boundary:"Comparable bars only",invalidIf:"A required interval is missing.",refs:["r1"]};
  expect(parseReflection(JSON.stringify(transfer),["r1"])?.after).toEqual(transfer.after);
  for(const extra of [{decision:"skip"},{extra:"text"},{refs:["r2"]},{refs:[]},{refs:["r1","r1"]},
    {invalidIf:""},{after:"BTCUSDT at 2026-12-23T13:30:00Z"},{after:"x".repeat(580)}]){
    expect(parseReflection(JSON.stringify({...transfer,...extra}),["r1"])).toBeUndefined();
  }
  expect(parseReflection('{"decision":"skip"}',["r1"])).toBeUndefined();
  expect(parseReflection("garbled",["r1"])).toBeUndefined();
});

it.runIf(db)("shows only the visible history size, never the original size at an earlier cutoff",async()=>{
  const {drillProjection,historyCatalog}=await import("./drill-research.ts");
  const s=historicalSource(),m=s.mandate;
  const v=m.views.find(v=>v.snapshot?.startsWith("ef29f91327e9"))!;
  const obs=checkDrillScope(m,m.owner!,3,v.work,s.original);
  const early=historyCatalog(drillProjection(obs,1798353005,"withhold_later"))[0];
  const late=historyCatalog(drillProjection(obs,1798355706,"withhold_later"))[0];
  expect(early.history).toEqual({rows:117,firstClose:obs.instruments[0].data.bars![0].close_at,lastClose:1798353000});
  expect(late.history.rows).toBe(120);
  expect(late.history.lastClose).toBe(1798355700);
  expect(JSON.stringify(early)).not.toContain("1798355700");
  expect(early).not.toHaveProperty("portfolio");
});

it.runIf(db)("computes strict counts and tied ranks on the actual returned page, never on the catalog size",async()=>{
  const {fieldOrder}=await import("./field-order.ts");
  const {compactFields}=await import("./packet.ts");
  const s=source(),get=(prefix:string)=>{
    const read=s.mandate.drills!.flatMap(r=>r.receipts).find(t=>t.publicResult?.startsWith(prefix))!;
    return s.original<{rows:Record<string,unknown>[];as_of:number;interval:number;fields:string[]}>(read.publicResult!);
  };
  const example=get("17d2d948bc"),forty=get("7d5b625860");
  const observed=fieldOrder(example)!;
  expect(observed.latest).toMatchObject({less:26,equalOthers:0,greater:5,denominator:31});
  expect(observed.column).toBe("v");
  const result=fieldOrder(forty)!;
  expect(result.byClose.slice(0,3).map(r=>r[1])).toEqual([9,26,30]);
  expect(result.byClose).toHaveLength(40);
  expect(fieldOrder({...forty,rows:forty.rows.toReversed()})).toEqual(result);
  const packed=compactFields(forty);
  expect(packed.orderStats).toEqual(result);
  expect(JSON.stringify(packed).length).toBeLessThan(JSON.stringify(forty).length);
  const tied=example.rows.map(r=>({...r,v:2}));
  expect(fieldOrder({...example,rows:tied})!.latest).toMatchObject({less:0,equalOthers:31,greater:0});
  for(const changes of [{as_of:1},{interval:180},{fields:["v","c"]},{group:"news"},{status:"INCOMPLETE"},
    {rows:example.rows.filter((_,i)=>i!==3)},{rows:[...example.rows,example.rows[1]]},
    {rows:example.rows.map((r,i)=>i===1?{...r,source:"another"}:r)},
    {rows:example.rows.map((r,i)=>i===1?{...r,v:NaN}:r)}])
    expect(fieldOrder({...example,...changes})).toBeUndefined();
});
