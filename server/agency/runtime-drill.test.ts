import { expect, it } from "vitest";
import { auditSource } from "./audit-source.ts";
import { drillCommand, drillLease, checkDrillScope, visibleBars, drillPermitHash } from "./runtime-drill.ts";

const db=process.env.OMB_L4_AUDIT_DB;
const source=()=>auditSource(db!);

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
  const s=source(),m=s.mandate;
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
  const s=source(),m=s.mandate;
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
  const s=source(),m=s.mandate;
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
  const s=source(),view=s.mandate.views.find(v=>v.snapshot?.startsWith("ef29f91327e9"))!;
  const obs=checkDrillScope(s.mandate,s.mandate.owner!,3,view.work,s.original);
  const last=timedBars(obs.instruments[0].data.bars!.slice(-2));
  expect(last.map(b=>b.closedUTC)).toEqual(["2026-12-27T07:00:00.000Z","2026-12-27T07:15:00.000Z"]);
  expect(last.map(b=>Date.parse(b.closedUTC)/1000)).toEqual(last.map(b=>b.close_at));
  expect(timedBars([{close_at:1798355700,closedUTC:"2027-01-26"}])[0].closedUTC).toBe(last[1].closedUTC);
});
