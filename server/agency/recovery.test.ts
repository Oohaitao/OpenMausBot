import { expect, it, vi } from "vitest";
import type { Observation } from "../../shared/agency.ts";
import { incidentKey } from "../host/repair-coordination.ts";
import { auditSource } from "./audit-source.ts";
import { capitalRecovery } from "./capital-recovery.ts";
import { nativeExecution } from "./native.ts";
import { recoveryAudit } from "./recovery-audit.ts";
import { stallEvidence } from "./continuity.ts";

it("does not recreate a missing native task during reconciliation",async()=>{
  const createTask=vi.fn(),send=vi.fn();
  const query=nativeExecution({store:{bot:()=>({tasks:[]}),createTask},send} as never);
  await expect(query({id:"repair-check",agent:"chief",executor:"engineer",kind:"delegate",
    title:"",text:"",lookupOnly:true})).rejects.toThrow(/未再次交办/);
  expect(createTask).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

const db=process.env.OMB_L4_AUDIT_DB;
const from=Date.parse("2026-12-26T15:39:26Z"),until=Date.parse("2026-12-26T17:49:08Z");
it.runIf(db)("checks legacy capital snapshots against their original scope without treating partial readings as recovery",()=>{
  const {mandate:m,original}=auditSource(db!);
  const snapshots=m.work.filter(w=>!w.stage && w.snapshot && w.at>=from-3600000 && w.at<until)
    .map(w=>original<Observation>(w.snapshot!));
  const prior=snapshots.find(o=>o.portfolio.blockers.includes("CAPITAL_READ_FAILED"))!;
  const later=snapshots.filter(o=>o.portfolio.status==="AVAILABLE" && o.as_of>=from/1000);
  expect(later.length).toBeGreaterThanOrEqual(3);
  expect(later.some(o=>o.portfolio.blockers.includes("BINANCE_UM_ALGO_ORDERS_UNAVAILABLE"))).toBe(true);
  for(const o of later){
    const check={source:"capital" as const};
    const pool=prior.scope.pool, since=prior.as_of+1;
    const assess=(b:Observation["portfolio"],now=o.fetched_at)=>capitalRecovery(prior,b,pool,check,since,now);
    expect(assess(o.portfolio)).toMatchObject({ok:false,reason:"coverage_unknown"});
    expect(assess(prior.portfolio).reason).toBe("unavailable");
    expect(assess({...o.portfolio,accounts:[]}).reason).toBe("scope_mismatch");
    expect(assess(o.portfolio,o.fetched_at+121).reason).toBe("stale");
    expect(assess(o.portfolio,o.fetched_at-60).reason).toBe("stale");
  }
});

it.runIf(db)("separates field readiness, missing coverage and stale orders under the A01 contract",()=>{
  const source=auditSource(db!);
  const [prior,current]=[from-3600000,from].map(at=>source.original<Observation>(source.mandate.work
    .find(w=>!w.stage && w.snapshot && w.at>=at && w.at<until)!.snapshot!));
  const balance=current.portfolio,now=current.fetched_at;
  const markets=balance.accounts.map(a=>(a as {market?:string}).market!);
  const part={status:"PARTIAL",coverage_complete:false,observed_scopes:["BINANCE_PORTFOLIO_MARGIN_ACCOUNT"],
    missing_scopes:["BINANCE_COIN_M"]};
  const read={status:"AVAILABLE",observed_at:now};
  const contract={...balance,checked_at:now,time_unit:"UTC_SECONDS",valid_until:Number(balance.balance_observed_at)+120,
    freshness:"FRESH",coverage_status:"PARTIAL",pool_markets:markets,pool_market_coverage:{CRYPTO:part},
    market_coverage:{account_equity:{...read,observed_at:Number(balance.balance_observed_at),received_at:Number(balance.balance_received_at)},
      binance_um_positions:{...read,count:balance.positions?.length},binance_um_regular_orders:{...read,count:balance.orders?.length},
      binance_um_algo_orders:{...read,count:0}}};
  const assess=(field:string,b:Parameters<typeof capitalRecovery>[1]=contract)=>
    capitalRecovery(prior,b,prior.scope.pool,{source:"capital",field},prior.as_of+1,now);
  expect(assess("venue_reported_equity")).toEqual({ok:true,complete:false,reason:"balance_only"});
  expect(assess("orders").ok).toBe(false);
  expect(assess("coverage_complete").ok).toBe(false);
  expect(assess("toString").ok).toBe(false);
  expect(assess("venue_reported_equity",{...contract,venue_reported_equity:null}).ok).toBe(false);
  const full={...contract,coverage_complete:true,coverage_status:"COMPLETE",unobserved_markets:[],blockers:[],
    market_coverage:{...contract.market_coverage,binance_spot:read,binance_coin_m:read,binance_cross_margin:read,us_equity_exposure:read},
    pool_market_coverage:Object.fromEntries(markets.map(m=>[m,{...part,coverage_complete:true,status:"COMPLETE",missing_scopes:[],
      observed_scopes:m==="CRYPTO"?part.observed_scopes:[m+"_EXPOSURE"]}]))};
  expect(assess("orders",full).complete).toBe(true);
  expect(assess("orders",{...full,blockers:balance.blockers}).ok).toBe(false);
  expect(assess("orders",{...full,market_coverage:{...full.market_coverage,
    binance_um_algo_orders:{...read,observed_at:now-121,count:0}}}).ok).toBe(false);
  expect(assess("positions",{...full,positions:undefined}).ok).toBe(false);
});

it.runIf(db)("keeps expired repairs and automatic attention separate from original business recovery",()=>{
  const source=auditSource(db!),m=source.mandate;
  const audit=recoveryAudit(source,until);
  expect(audit.filter(r=>r.verified)).toHaveLength(0);
  expect(audit.find(r=>r.requests===1)).toMatchObject({status:"expired",approval:false,handbacks:0});
  const w=m.work.find(w=>w.at>=from && w.at<until && w.trigger==="attention")!;
  expect(!!m.views.find(v=>v.work===w.id)).toBe(true);
  expect(stallEvidence(m,w)===stallEvidence(m,{...w,problem:"different wording"})).toBe(true);
  expect(stallEvidence(m,w)===stallEvidence(m,{...w,evidence:[...w.evidence??[],w.snapshot!]})).toBe(false);
  const spec={check:{source:"capital" as const},scope:"original",service:"openmausbot-quant-api.service"};
  const key=incidentKey(m,w,spec),scope=w.context??m.revisions.at(-1)!.profile.market!;
  expect(incidentKey(m,{...w,context:{...scope,pool:"other"}},spec)===key).toBe(false);
});
