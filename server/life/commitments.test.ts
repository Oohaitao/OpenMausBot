import { expect, it, vi } from "vitest";
import { canRun, currentDecision, type Mandate, type Profile, type Report } from "../../shared/agency.ts";
import { digest, householdReserve, requireReserveLink, watchReserves, reserveReview, requiresBinding, reserveMatches,
  noticeTime, reviewDue } from "./commitments.ts";
import { packetSnapshot, type Turn } from "../agency/review-evidence.ts";
import { creation, current, stopMandate } from "../agency/ledger.ts";
import { auditSource } from "../agency/audit-source.ts";
import { searchInvestments } from "../agency/records.ts";
import { marketWakes } from "../agency/market-wakes.ts";
import { runner } from "../agency/runner.ts";
import type { Host } from "../agency/host.ts";

const pool="b99757ff-1d5d-4b61-82ab-c22893ab0233";
const market:NonNullable<Profile["market"]>={pool:"A",products:[],interval:900,lookback:1,include:[],required:[]};
function entry(id:string,domain:Mandate["domain"],at:number,profile:Partial<Profile>):Mandate {
  return {id,domain,owner:9,created:at,updated:at,status:"active",work:[],views:[],receipts:[],questions:[],attachments:[],studies:[],knowledge:[],
    revisions:[{version:1,at,reason:"initial",profile:{goal:"Track",agent:"lead",constraints:"",timezone:"Asia/Singapore",memory:false,...profile}}]};
}
const investment=()=>entry(pool,"investment",10,{market,reserve:.2,reserveUsd:80});
const life=()=>entry("life","life",12,{sharedWith:pool,reserve:.4,reserveUsd:60,reserveUntil:40,until:50});

function commitment(){
  const m=entry("task","life",10,{due:40,until:60,quietUntil:48});
  const next={kind:"time" as const,reason:"Check",at:40};
  m.views.push({id:"v",at:20,work:"initial",revision:1,claim:"已记录",action:"wait",next} as Report);
  m.work.push({id:"initial",revision:1,at:11,state:"done",event:"start",task:"Check"},
    {id:"clock",revision:1,at:20,state:"waiting",event:"follow:v:0",task:"Check",wake:next,original:"v"});
  return m;
}
it("links a matching time or input deadline only once after restart and never treats a deadline as a hit",async()=>{
  for(const wake of [{kind:"time" as const,at:40,reason:"Check"},{kind:"input" as const,deadline:40,reason:"Need input"}]){
    const m=commitment();
    m.views[0].next=wake;m.work[1].wake=wake;
    const check=marketWakes({save:vi.fn()} as never,{} as never);
    await check(m,39);
    expect(reviewDue(m,39)).toBe(false);
    await check(m,41);
    expect(reviewDue(m,41)).toBe(true);
    expect(reviewDue(m,49)).toBe(false);
    expect(m.work.filter(w=>w.state==="ready").map(w=>w.id)).toEqual(["clock"]);
    expect(m.work[1].hit).toBeUndefined();
    expect(m.receipts.filter(r=>r.ref==="due:1")).toMatchObject([{work:"clock",status:"linked"}]);
  }
});

it("keeps an unrelated watch, respects the original clock and does not grant order rights to a deadline check",()=>{
  const m=commitment();
  m.domain="investment";
  current(m).profile.market=market;
  m.work[1].original="other";m.work[1].observationOnly=true;
  expect(reviewDue(m,41)).toBe(true);
  expect(m.work.at(-1)).toMatchObject({event:"due:1",trigger:"due",original:"v",observationOnly:true});
  expect(m.work[1].state).toBe("waiting");
  expect(reviewDue(m,49)).toBe(false);
  for(const status of ["paused","closed"] as const)expect(reviewDue({...commitment(),status},45)).toBe(false);
  expect(reviewDue(commitment(),60)).toBe(false);
  const none=commitment();
  none.views[0].next={kind:"none",reason:"No reminder"};
  expect(reviewDue(none,41)).toBe(false);
  expect(noticeTime(current(m).profile,m.views[0])).toBe(48);
});

it("persists the destination before sending and only queries interrupted, pending or ended deliveries",()=>{
  const m=commitment(),now=Date.now();
  current(m).profile.until=now+60000;
  const channel={account:4,chat:5,title:"Private"};
  const queued=()=>({view:"v",state:"scheduled",id:"mandate-v",at:now-100,channel});
  m.delivery=queued();
  const persisted:string[]=[];
  const notify=vi.fn<Host["notify"]>().mockImplementationOnce(()=>{
    expect(persisted.at(-1)).toBe("sending");
    return {status:"pending"};
  }).mockReturnValueOnce({status:"sent",message:18});
  const runtime=runner({all:()=>[m],save:()=>persisted.push(m.delivery!.state)} as never,
    {notify,available:()=>true,channels:()=>[channel]} as never,{} as never,{} as never);
  runtime.deliver(m);
  expect(notify.mock.calls[0]?.[3]).toContain("生活安排");
  current(m).profile.until=now-1;
  runtime.deliver(m);
  expect(notify.mock.calls[1]?.[3]).toBeUndefined();
  expect(m.delivery.state).toBe("sent");
  m.delivery=queued();
  runtime.deliver(m);
  expect(notify).toHaveBeenCalledTimes(2);
  expect(m.delivery.state).toBe("cancelled");
  m.delivery={...queued(),state:"sending"};
  runtime.deliver(m);
  expect(notify.mock.calls.at(-1)?.[3]).toBeUndefined();
  expect(notify.mock.calls.filter(row=>row[3]!==undefined)).toHaveLength(1);
  expect(m.work[1].state).toBe("waiting");
});

it("cannot submit an expired ordinary reminder, a withdrawn report or a write whose intent was not saved",()=>{
  for(const reason of ["expired","withdrawn","write","unbound","unknown"]){
    const m=commitment();
    const channel={account:1,chat:3,title:"Private"};
    if(reason!=="expired")current(m).profile.until=Date.now()+60000;
    if(reason==="withdrawn")m.views[0].withdrawn=Date.now()-50;
    if(reason==="unbound")current(m).profile.sharedWith=pool;
    if(reason==="unknown")m.receipts.push({kind:"message",action:"Telegram",ref:"v",status:"unknown",work:"initial",at:22,id:"r",channel});
    m.delivery={view:"v",state:"scheduled",id:"mandate-v",at:40,channel};
    const notify=vi.fn<Host["notify"]>();
    const runtime=runner({all:()=>[m],save:()=>{if(reason==="write")throw Error("storage");}} as never,
      {notify,available:()=>true,channels:()=>[channel],investmentOwner:()=>3} as never,{} as never,{} as never);
    if(reason==="write")expect(()=>runtime.deliver(m)).toThrow("storage");
    else runtime.deliver(m);
    expect(notify).not.toHaveBeenCalled();
  }
});

it("closes a paused mandate without temporarily resuming it or losing an existing outbox obligation",()=>{
  const m=commitment();
  m.delivery={view:"v",state:"sending",id:"mandate-v",at:40,channel:{chat:1,account:2,title:"Private"}};
  m.pendingDeliveries=[{...m.delivery,id:"other",state:"scheduled"}];
  stopMandate(m,"pause","first","");
  expect(m.status).toBe("paused");
  expect(m.work[1].state).toBe("cancelled");
  stopMandate(m,"close","second","");
  expect(m.status).toBe("closed");
  expect(m.work.at(-1)).toMatchObject({state:"done",event:"second"});
  expect(m.work.some(w=>w.state==="ready")).toBe(false);
  expect(m.delivery.state).toBe("sending");
  expect(m.pendingDeliveries).toHaveLength(0);
  expect(m.receipts.some(r=>r.ref==="v" && r.status==="cancelled")).toBe(true);
});

it("accepts only explicit, effective household instructions and never replaces the investment's own floor",()=>{
  const m=investment(),a=life(),b=entry("b","life",14,{sharedWith:pool,reserve:.1,reserveUsd:90,until:30});
  const own={reserve:.2,reserve_usd:80};
  expect(householdReserve(m,[],20)).toEqual(own);
  expect(householdReserve(m,[{...a,id:m.id}],20)).toEqual(own);
  expect(householdReserve(m,[m,a,b],11)).toEqual(own);
  expect(householdReserve(m,[m,a,b],14)).toEqual({reserve:.4,reserve_usd:90});
  expect(householdReserve(m,[m,a,b],30)).toEqual({reserve:.4,reserve_usd:80});
  expect(householdReserve(m,[m,a,b],40)).toEqual(own);
  for(const owner of [undefined,0,-1,1.5,Number.MAX_SAFE_INTEGER+1])
    expect(householdReserve({...m,owner},[{...a,owner}],20)).toEqual(own);
  for(const other of [{...a,status:"paused"},{...a,status:"closed"},{...a,domain:"work"},{...a,owner:7},
    entry("foreign","life",12,{reserve:1,sharedWith:"different"}),entry("early","life",9,{reserve:1,sharedWith:pool})])
    expect(householdReserve(m,[m,other as Mandate],20)).toEqual(own);
  expect(householdReserve({...m,status:"paused"},[m,a],20)).toEqual({reserve:.4,reserve_usd:80});
  expect(householdReserve({...m,status:"closed"},[m,a],20)).toEqual({reserve:0,reserve_usd:0});
});

it("rejects ambiguous, unbound and expired pool links, including removal by an unbound operator",()=>{
  const m=investment(),a=life(),p=current(a).profile;
  expect(creation.safeParse({domain:"life",profile:p,event:"new"}).success).toBe(true);
  for(const domain of ["work","learning","investment"])
    expect(creation.safeParse({domain,profile:{...p,market:domain==="investment"?market:undefined},event:"new"}).success).toBe(false);
  expect(requiresBinding(a)).toBe(true);
  a.revisions.push({...current(a),version:2,at:18,profile:{...p,sharedWith:undefined}});
  expect(requiresBinding(a)).toBe(true);
  expect(requiresBinding(entry("free","life",10,{}))).toBe(false);
  expect(()=>requireReserveLink("life",9,p,[m],20)).not.toThrow();
  for(const owner of [undefined,0,7])expect(()=>requireReserveLink("life",owner,p,[m],20)).toThrow();
  for(const domain of ["learning","work","investment"] as const)expect(()=>requireReserveLink(domain,9,p,[m],20)).toThrow();
  for(const entries of [[],[m,m],[{...m,status:"paused"}],[entry(pool,"investment",10,{market,until:20})],
    [entry(pool,"investment",21,{market})],[entry(pool,"investment",10,{})]])
    expect(()=>requireReserveLink("life",9,p,entries as Mandate[],20)).toThrow();
  m.revisions.push({...current(m),version:2,at:16,profile:{...current(m).profile,market:{...market,pool:"B"}}});
  expect(()=>requireReserveLink("life",9,p,[m],20)).toThrow();
  expect(()=>householdReserve(m,[m,life()],20)).toThrow();
});

it("queues one private read-only review per effective change without cancelling work, messages or the main decision",()=>{
  const m=investment(),a=life();
  m.work.push({id:"regular",event:"monitor",state:"waiting",task:"Check",at:11,revision:1});
  m.views.push({id:"main",work:"regular"} as Report);
  m.delivery={id:"d",view:"main",state:"scheduled",at:25,channel:{chat:1,account:1,title:"Private"}};
  m.pendingDeliveries=[{...m.delivery,id:"other"}];
  const before=watchReserves(a,[m],pool,20);
  expect(before([m,a],"create")).toEqual([m]);
  expect(before([m,a],"create")).toEqual([]);
  const review=m.work[1];
  expect(review).toMatchObject({trigger:"reserve",observationOnly:true,once:true,state:"ready"});
  expect(review.event).toMatch(/^reserve:[a-f0-9]{64}$/);
  expect(m.work[0].state).toBe("waiting");
  expect(m.delivery.state).toBe("scheduled");
  expect(m.pendingDeliveries[0].state).toBe("scheduled");
  m.views.push({id:"side",work:review.id} as Report);
  expect(currentDecision(m)?.id).toBe("main");
  expect(canRun({...m,status:"paused"},review)).toBe(false);
  const noChange=watchReserves(a,[m,a],pool,21);
  current(a).profile.reserveUsd=75;
  expect(noChange([m,a],"edit")).toEqual([]);
  for(const [status,command] of [["paused","p1"],["active","r1"],["paused","p2"],["active","r2"]] as const){
    const apply=watchReserves(a,[m,a],pool,22);
    a.status=status;
    expect(apply([m,a],command)).toEqual([m]);
  }
  const expires=watchReserves(a,[m,a],undefined,39);
  expect(expires([m,a],"expiry",40)).toEqual([m]);
  expect(expires([m,a],"expiry",40)).toEqual([]);
  expect(watchReserves(m,[m,a],undefined,39)([m,a],"expiry",40)).toEqual([]);
  expect(m.work).toHaveLength(7);
});

it("checks both ends when a link moves, never reactivating a paused pool or duplicating a simultaneous deadline",()=>{
  const m=investment(),a=life(),b=entry("second","investment",10,{market:{...market,pool:"B"},reserve:.3});
  const all=[m,a,b],move=watchReserves(a,all,b.id,21);
  a.revisions.push({...current(a),version:2,at:21,profile:{...current(a).profile,sharedWith:b.id}});
  expect(move(all,"move").map(t=>t.id)).toEqual([m.id,b.id]);
  current(b).profile.reserveUntil=40;
  expect(watchReserves(a,all,undefined,39)(all,"expiry",40)).toEqual([b]);
  expect(watchReserves(b,all,undefined,39)(all,"expiry",40)).toEqual([]);
  m.status="paused";
  const relink=watchReserves(a,[m],m.id,25);
  current(a).profile.sharedWith=m.id;
  expect(relink([m,a],"link")).toEqual([]);
  expect(m.status).toBe("paused");
  expect(m.work).toHaveLength(1);
});

it("binds the cash verdict to Quant's no-intent evidence and treats missing or stale results as unresolved",()=>{
  const floor={reserve:.25,reserve_usd:30};
  const risk={version:"portfolio/7",intent_protocol:"position_v2",snapshot_id:"facts",pool:market.pool,reserve_fraction:.25,reserve_min_usd:30,
    orders_sent:0,orders_authorized:false,execution:"NO_SUBMISSION",status:"NO_INTENT",cash_shortfall_usd:"0.00",
    blockers:[],adjustments:[],at:23,valid_until:90};
  const check=(patch:object)=>reserveReview({...risk,...patch} as never,market.pool,"facts",floor,24_000);
  expect(check({}).claim).toContain("覆盖");
  expect(check({cash_shortfall_usd:"1.5",blockers:["CASH_RESERVE_DEFICIT"]}).claim).toContain("缺口");
  for(const patch of [{cash_shortfall_usd:null},{cash_shortfall_usd:"NaN"},{cash_shortfall_usd:"-1"},
    {cash_shortfall_usd:"1"},{blockers:["CASH_RESERVE_DEFICIT"]},{blockers:["CAPITAL_STALE"]},{blockers:["RISK_OR_BINDING_CHANGED"]},
    {version:"portfolio/6"},{intent_protocol:undefined},{status:"RECONSIDER"},{orders_authorized:true},{execution:"UNKNOWN"},
    {reserve_fraction:.1},{reserve_min_usd:50},{snapshot_id:"other"},{pool:"other"},{at:25},{at:-100},{valid_until:24},{valid_until:null},{orders_sent:1}])
    expect(check(patch).action).toBe("unresolved");
});

const db=process.env.OMB_L4_AUDIT_DB;
it.skipIf(!db)("checks the committed investment's current owner, original pool and recorded cash constraints without writes",()=>{
  const {mandate:m,original}=auditSource(db!);
  expect(!!m.owner && Number.isSafeInteger(m.owner) && m.owner>0).toBe(true);
  expect(new Set(m.revisions.map(r=>r.profile.market?.pool)).size).toBe(1);
  const p=current(m).profile,at=Date.now(),active=m.status!=="closed" && (!p.until || p.until>at) && (!p.reserveUntil || p.reserveUntil>at);
  const floor=householdReserve(m,[m],at);
  expect(floor.reserve===(active?p.reserve??0:0) && floor.reserve_usd===(active?p.reserveUsd??0:0)).toBe(true);
  // Check the fixed window against the inputs the model actually received, including deltas.
  const historical=m.views.filter(v=>v.risk && v.at<Date.parse("2026-12-29T00:00:00Z"));
  const answers=new Map<string,Mandate["receipts"]>();
  for(const r of m.receipts)if(r.kind==="model" && r.trigger!=="intake" && r.status==="received" && r.input){
    if(!answers.has(r.work))answers.set(r.work,[]);
    answers.get(r.work)!.push(r);
  }
  const matching=historical.filter(v=>{
    const row=answers.get(v.work)?.findLast(r=>r.at<=v.at);
    if(!row?.input)return false;
    const shown=packetSnapshot(original<{messages:Turn[]}>(row.input).messages);
    return reserveMatches(v.risk!,shown.reserve);
  });
  expect(matching.length).toBe(historical.length);
});

it("uses only public labels in group digests, including investment results",()=>{
  const v={id:"v",work:"w",claim:"private claim",change:"private change",next:{kind:"input",reason:"private reason"},
    execution:{status:"private status"},risk:{status:"NO_INTENT"}} as unknown as Report;
  for(const domain of ["investment","work","learning","life"]){
    const m={id:"private-mandate",domain,work:[],views:[v]} as unknown as Mandate;
    const text=digest(m,v,true);
    expect(text).not.toMatch(/private|\/case|调仓|观察测算/);
    expect(text).toContain("已保存");
    expect(digest(m,v,false)).toContain("private claim");
  }
});

it("renders a private Chinese conclusion with a structured next step and keeps internal notes in the original",()=>{
  const v={id:"v",revision:1,work:"w",at:1,claim:"等待确认。",change:"internal change",action:"wait",
    next:{kind:"price",reason:"internal reason",price:10,direction:"above"},risk:{status:"NO_INTENT",blockers:[]},
    execution:{status:"REJECTED",orders:[]}} as unknown as Report;
  const m={id:"m",domain:"investment",work:[{id:"w",revision:1}],views:[v],revisions:[{version:1,profile:{market:{products:[]}}}]} as unknown as Mandate;
  expect(digest(m,v,false)).toContain("价格触发时复核");
  expect(digest(m,v,false)).toContain("执行核验未通过");
  expect(digest(m,v,false)).not.toMatch(/internal|REJECTED/);
  m.work[0].trigger="paper";
  delete v.execution;
  delete v.risk;
  const notice=digest(m,v,false);
  expect(notice).toContain("模拟复盘");
  expect(notice).not.toContain("回复这条消息");
  const result=searchInvestments([m],{kind:"decisions"});
  expect(result.items[0]).toMatchObject({status:"paper",next:"价格触发时复核"});
  expect(v.next.reason).toBe("internal reason");
});
