import { expect, it, vi } from "vitest";
import type { Observation } from "../../shared/agency.ts";
import { incidentKey } from "../host/repair-coordination.ts";
import { auditSource } from "./audit-source.ts";
import { capitalRecovery } from "./capital-recovery.ts";
import { nativeExecution } from "./native.ts";
import { recoveryAudit } from "./recovery-audit.ts";
import { stallEvidence } from "./continuity.ts";
import {publicationProof, type Coverage} from "../host/publication-recovery.ts";
import {marketRecovery} from "./repair-runtime.ts";

it("requires two stable mirror checks and a later exact citation to confirm recovery",()=>{
  const before:Coverage={feed:"feed",checked:120,eligible:1,missing:[],absent:[],confirmed:{original:"1"},
    versions:{original:"a".repeat(64)},repeated:{original:1},fetched:{original:60},downstream:[]};
  const latest:Coverage={...before,checked:180,eligible:2,confirmed:{original:"1",fresh:"2"},
    versions:{...before.versions,fresh:"b".repeat(64)},fetched:{original:60,fresh:140},
    downstream:["fresh"],citations:{fresh:["digest",175]}};
  const verify=(changes:Partial<Coverage>={},prior=before)=>publicationProof(prior,{...latest,...changes},["original"],100_000,200);
  expect(verify()).toMatchObject({feed:"feed",originals:[["original","1","a".repeat(64)]],
    downstream:[["fresh","2",140,"b".repeat(64),"digest",175]]});
  expect(verify({}, {...before,versions:undefined})).toBeUndefined();
  expect(verify({versions:{...latest.versions,original:"c".repeat(64)}})).toBeUndefined();
  expect(verify({repeated:{original:2}})).toBeUndefined();
  expect(verify({source_only:["fresh"]})).toBeUndefined();
  expect(verify({superseded:["original"]})).toBeUndefined();
  expect(verify({citations:{fresh:["digest",139]}})).toBeUndefined();
  expect(verify({citations:{fresh:["digest",201]}})).toBeUndefined();
  expect(verify({checked:120})).toBeUndefined();
  expect(verify({feed:"other"})).toBeUndefined();
  expect(verify({fetched:{original:60,fresh:181}})).toBeUndefined();
});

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
it.runIf(db)("checks the requested close, actual flow availability and factor source in the original observation",()=>{
  const {mandate:m,original}=auditSource(db!);
  const sample=m.views.findLast(v=>v.at<Date.parse("2026-12-28T19:50:00Z") && v.snapshot)!;
  const o=original<Observation>(sample.snapshot!);
  const item=o.instruments[0],bar=item.data.bars!.at(-1)!;
  const factor=item.data.factors!.at(-1) as Record<string,unknown>;
  const check=(source:"bars"|"book"|"factors",field?:string)=>marketRecovery(
    o,o.scope,item.product.id,source,field,bar.close_at-1,o.fetched_at);
  expect(check("bars").ok).toBe(true);
  expect(check("bars","taker_buy_ratio").ok).toBe(true);
  expect(check("factors","value").ok).toBe(true);
  expect(check("book","sample_count").ok).toBe(true);
  const book=item.data.book![0] as Record<string,unknown>;
  const samples=book.sample_count;
  book.sample_count=0;
  expect(check("book","sample_count").ok).toBe(false);
  book.sample_count=samples;
  expect(marketRecovery(o,o.scope,item.product.id,"book",undefined,bar.close_at-1,o.fetched_at+121).ok).toBe(false);
  const period=factor.period;
  factor.period="3m";
  expect(check("factors","value").ok).toBe(false);
  factor.period=period;
  const old=bar.flow_available_at;
  bar.flow_available_at=o.as_of+1;
  expect(check("bars","taker_buy_ratio").ok).toBe(false);
  expect(check("bars").ok).toBe(true);
  bar.flow_available_at=old;
  const source=factor.source;
  factor.source="other";
  expect(check("factors","value").ok).toBe(false);
  factor.source=source;
  factor.availability_basis="RECONSTRUCTED";
  expect(check("factors","value").ok).toBe(false);
  item.data.bars!.pop();
  expect(check("bars").ok).toBe(false);
  expect(check("factors","value").ok).toBe(false);
  expect(check("book","sample_count").ok).toBe(true);
});
it.runIf(db)("keeps a signal on its own clock, excluding pool events and other intervals",()=>{
  const {mandate:m,original}=auditSource(db!);
  const sample=m.views.findLast(v=>v.at<Date.parse("2026-12-28T19:50:00Z") && v.snapshot)!;
  const o=original<Observation>(sample.snapshot!);
  const item=o.instruments[0];
  const event=item.data.signals![0] as {t:number;available_at:number;trigger_value:Record<string,unknown>};
  const check=()=>marketRecovery(o,o.scope,item.product.id,"signals",undefined,event.t,o.fetched_at);
  expect(event.trigger_value.time_window).toBe("3m");
  expect(o.scope.interval).toBe(900);
  expect(check().ok).toBe(false);
  o.scope.interval=180;
  expect(check().ok).toBe(true);
  event.trigger_value.signals_triggered=[];
  expect(check().ok).toBe(false);
  delete event.trigger_value.signals_triggered;
  event.trigger_value.recorded_at=event.available_at+1;
  expect(check().ok).toBe(false);
});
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

it("pins approval to the service, incident, first source, check and interruption",async()=>{
  const {repairScope}=await import("../../shared/telegram.ts");
  const c={id:"r",service:"host",scope:"original",interruption:"host only",problem:"unavailable",impact:"delayed",
    check:{source:"telegram" as const},refs:["source"],status:"pending" as const,
    incident:{agent:"lead",key:"incident",first:1,last:1,count:1}};
  const original=repairScope(c);
  expect(repairScope({...c,refs:["source","another"],incident:{...c.incident,count:2}})).toBe(original);
  for(const patch of [{service:"other"},{interruption:"more"},{scope:"extra"},{check:{source:"memory" as const}},
    {refs:["changed"]},{incident:{...c.incident,key:"other"}}])expect(repairScope({...c,...patch})).not.toBe(original);
});

it("requires a fresh natural result for a delivery repair and rejects duplicate receipts",async()=>{
  const {repairOutcome}=await import("../host/repair-coordination.ts");
  const channel={account:5,chat:8,title:"owner"};
  const parent={id:"p",state:"done",revision:1,event:"origin",trigger:"scan",at:1,artifact:"old",finished:6};
  const m={owner:1,domain:"investment",revisions:[{version:1,profile:{agent:"lead",delivery:channel,market:{pool:"one"}}}],
    work:[parent],views:[{id:"old",work:"p",revision:1,at:5}],receipts:[
      {kind:"event",work:"p",ref:"old",status:"recorded",at:5,result:"old"},
      {kind:"message",id:"failed",work:"p",ref:"old",status:"failed",at:6,channel}]};
  const w={id:"r",parent:"p",revision:1,at:7,finished:10};
  const c={id:"r",refs:["failed"],incident:{agent:"lead"},check:{source:"telegram"},status:"restored",result:{restored:true,target:"release"},live:{version:"release"},reading:"proof"};
  const outcome=()=>repairOutcome(m as never,w as never,c as never);
  expect(outcome()?.state).toBe("pending");
  m.work.push({...parent,id:"new",event:"scan:now",at:15,artifact:"new",finished:21});
  m.views.push({id:"later",work:"new",revision:1,at:20});
  m.receipts.push({kind:"event",work:"new",ref:"later",status:"recorded",at:20,result:"new"});
  const sent={kind:"message",id:"sent",work:"new",ref:"later",at:21,channel,status:"sent",message:7};
  m.receipts.push({...sent,channel:{...channel,chat:12}});
  expect(outcome()?.state).not.toBe("completed");
  m.receipts.pop();m.receipts.push(sent);
  expect(outcome()?.state).not.toBe("completed");
  const model={kind:"model",work:"new",at:19,status:"received",input:"facts",result:"answer",agent:"lead",action:"负责人判断"};
  m.receipts.push(model as never);
  expect(outcome()).toMatchObject({state:"completed",view:"later",delivery:"sent"});
  const migrated={...channel,account:7,manager:channel.account,investmentAgent:"lead"};
  m.receipts[3]={...sent,channel:migrated};
  expect(outcome()?.state).toBe("completed");
  for(const patch of [{message:-1},{message:1.2},{at:17},{channel:{...migrated,investmentAgent:"wrong"}}]){
    m.receipts[3]={...sent,...patch};
    expect(outcome()?.state).not.toBe("completed");
  }
  m.receipts[3]=sent;
  m.receipts[1].channel={...channel,chat:12};
  expect(outcome()?.state).not.toBe("completed");
  m.receipts[1].channel=channel;
  c.incident.agent="changed";
  expect(outcome()?.state).not.toBe("completed");
  c.incident.agent="lead";
  m.receipts.push({...model,action:"本人要求续做"} as never);
  expect(outcome()?.state).not.toBe("completed");
  m.receipts.pop();
  m.receipts.push({...sent,work:"p",ref:"old"});
  expect(outcome()?.state).not.toBe("completed");
  m.receipts.pop();
  m.receipts.push({...sent});
  expect(outcome()?.state).toBe("blocked");
});

it("requires the original recipient, message number and handback chronology for non-delivery repairs",async()=>{
  const {repairOutcome}=await import("../host/repair-coordination.ts");
  const channel={account:5,chat:8,title:"owner"};
  const parent={id:"p",state:"done",revision:1,event:"scan:1",trigger:"scan",at:1,artifact:"saved",finished:18};
  const sent={work:"p",kind:"message",status:"sent",at:19,ref:"v",channel,message:42};
  const returned={work:"p",kind:"event",status:"received",at:11,ref:"r",result:"repair-proof"};
  const m={owner:1,domain:"investment",revisions:[{version:1,profile:{agent:"lead",delivery:channel,market:{pool:"one"}}}],
    work:[parent],views:[{id:"v",work:"p",revision:1,at:17}],receipts:[returned,
      {kind:"model",work:"p",at:12,status:"received",input:"facts",result:"answer",agent:"lead",action:"负责人判断"},
      {kind:"event",work:"p",ref:"v",status:"recorded",at:18,result:"saved"},sent]};
  const w={id:"r",parent:"p",revision:1,at:7,finished:10,artifact:"repair-proof"};
  const c={id:"r",resumed:"p",incident:{agent:"lead"},check:{source:"inference"},status:"restored",
    result:{restored:true,target:"release"},live:{version:"release"},reading:"proof"};
  const outcome=()=>repairOutcome(m as never,w as never,c as never);
  expect(outcome()?.state).toBe("completed");
  for(const patch of [{message:0},{message:-1},{message:1.1},{channel:{...channel,account:3}},{at:16}]){
    m.receipts[3]={...sent,...patch};
    expect(outcome()?.state).toBe("blocked");
  }
  m.receipts[3]=sent;
  Object.assign(m,{delivery:{view:"v",state:"sent",channel,message:42}});
  m.receipts.pop();
  expect(outcome()?.state).not.toBe("completed");
  m.receipts.push(sent);
  returned.at=9;
  expect(outcome()?.state).toBe("blocked");
  returned.at=13;
  expect(outcome()?.state).toBe("blocked");
});
