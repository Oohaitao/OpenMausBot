import { expect, it, vi } from "vitest";
import { executionSummary, reviewTiming, type Holding, type Mandate, type Observation, type Report, type Risk } from "../../shared/agency.ts";
import { assessAgreement, canonicalTargets, decimalEqual, positionEffect } from "./intent.ts";
import { executeProposal, recoverDispatch } from "./live.ts";
import { ROLE_IDS } from "./role-bindings.ts";

// Protocol markers for exact matching, never an input to the risk engine.
const accountLimits={max_leverage:1,margin_total:.3,margin_per_entry:.01,stop_risk:.04,
  entry_deviation:.003,stop_min:.0045,take_profit_min:.005,position_portion_tolerance:0};
const snapshot=(quantity="-1")=>({
  id:"facts",as_of:3010,scope:{products:["spec"],pool:"scope",include:["bars"],required:[]},
  accountGrant:{account_id:1,revision:4},
  portfolio:{status:"AVAILABLE",venue:"venue",pool:"scope",execution_account_id:1,accounts:[{id:1}],limits:accountLimits,
    venue_reported_equity:"100",venue_reported_available:"92",venue_reported_margin:"8",
    orders:[],positions:quantity?[{venue:"venue",venue_symbol:"P",position_side:"BOTH",quantity}]:[]},
  instruments:[{product:{id:"spec",venue:"venue",symbol:"P",currency:"USD",multiplier:2},fx:{quote_to_usd:1,observed_at:3000},
    trading_terms:{step_size:"0.01",tick_size:"0.1"},data:{bars:[{close_at:3000,available_at:3001,c:10,source:"venue"}]}}],
}) as unknown as Observation;
const target=(intent:Holding["intent"],extra:Partial<Holding>={})=>({
  product:"spec",exit:"if premise fails",stop:null,max_risk:null,intent,...extra,
});

it("derives the six effects from two signed, exact positions",()=>{
  expect(positionEffect("-1","1")).toBe("reverse");
  expect(positionEffect("-1","0")).toBe("close");
  expect(positionEffect("-1","-0.01")).toBe("reduce");
  expect(positionEffect("1E-8","0.00000001")).toBe("protect");
  expect(positionEffect("0","-0.1")).toBe("open");
  expect(positionEffect("999999999999.123456789011","999999999999.123456789012")).toBe("increase");
  expect(positionEffect("0","-0")).toBe("noop");
  expect(()=>positionEffect("NaN","0")).toThrow();
  expect(decimalEqual("10000000000000000.1","10000000000000000.2")).toBe(false);
});

it("rejects cross-zero reductions, duplicate instruments, stale identity and invalid lots",()=>{
  const obs=snapshot(), close=target("close");
  expect(canonicalTargets(obs,[close])[0]).toMatchObject({actual:"-1",final:"0",target:{quantity:"0"}});
  expect(canonicalTargets(obs,[target("reverse",{quantity:"1",stages:["close","open"]})])[0].final).toBe("1");
  for(const row of [target(undefined,{quantity:"0"}),target("close",{quantity:"1"}),target("reduce",{quantity:"1"}),
    target("protect",{stop:12,quantity:"-0.5"}),target("reverse",{quantity:"1"}),target("reduce",{quantity:"-0.009"})])
    expect(()=>canonicalTargets(obs,[row])).toThrow();
  expect(()=>canonicalTargets(obs,[close,close])).toThrow();
  expect(()=>canonicalTargets(snapshot(""),[close])).toThrow();
  for(const patch of [{pool:"other"},{venue:"other"},{execution_account_id:2},{positions:undefined},{orders:undefined},
    {positions:[...obs.portfolio.positions!,...obs.portfolio.positions!]}])
    expect(()=>canonicalTargets({...obs,portfolio:{...obs.portfolio,...patch}},[close])).toThrow();
});

it("uses frozen equity and rejects rounding, later quotes and a different Quant effect",()=>{
  const obs=snapshot(), row=target("reduce",{weight:"-0.1"});
  const expected=canonicalTargets(obs,[row]);
  expect(expected[0].final).toBe("-0.5");
  const adjustment={product:"spec",intent:"reduce",effect:"reduce",actual_quantity:"-1",target_quantity:"-0.50",
    estimate_quantity:"-0.5",weight:"-0.1",weight_equity_usd:"100",price:"10"};
  const risk={version:"portfolio/7",snapshot_id:"facts",intent_protocol:"position_v2",orders_sent:0,
    adjustments:[adjustment]} as unknown as Risk;
  expect(assessAgreement(obs,expected,risk)).toBe(true);
  for(const patch of [{effect:"reverse"},{target_quantity:"0"},{actual_quantity:"0"},{price:"11"},{weight_equity_usd:"99"}])
    expect(assessAgreement(obs,expected,{...risk,adjustments:[{...adjustment,...patch}]})).toBe(false);
  expect(assessAgreement(obs,expected,{...risk,version:"portfolio/6"})).toBe(false);
  expect(()=>canonicalTargets(obs,[target("reduce",{weight:"-0.001"})])).toThrow();
  obs.instruments[0].data.bars![0].c=3;
  expect(()=>canonicalTargets(obs,[row])).toThrow();
  obs.instruments[0].data.bars![0].source="other";
  obs.instruments[0].quote={venue:"venue",currency:"USD",product:"spec",symbol:"P",market:"CRYPTO",kind:"perpetual",
    ticker:{last_price:10,t:3000,available_at:3011,change_pct_24h:0,quote_volume_24h:10}};
  expect(()=>canonicalTargets(obs,[row])).toThrow();
  obs.instruments[0].quote!.ticker!.available_at=3010;
  expect(canonicalTargets(obs,[row])[0].final).toBe("-0.5");
});

it("never loosens partial stop coverage or treats unchanged protection as a new action",()=>{
  const obs=snapshot();
  obs.portfolio.orders=[{venue_symbol:"P",order_type:"STOP_MARKET",trigger_price:"12",quantity:"0.5",side:"BUY",reduce_only:true}];
  expect(canonicalTargets(obs,[target("protect",{stop:11})])[0].target.quantity).toBe("-1");
  for(const stop of [13,11.05])expect(()=>canonicalTargets(obs,[target("protect",{stop})])).toThrow();
  Object.assign(obs.portfolio.orders[0]!,{quantity:"1"});
  expect(()=>canonicalTargets(obs,[target("protect",{stop:12})])).toThrow();
});

it("separates immutable assessment, refreshed checks, execution and fee evidence",async()=>{
  const obs=snapshot(), now=Date.now(), expiresAt=now+90_000;
  const grant={account_id:1,revision:4,updated:now-10_000,enabled:true,supported:true};
  Object.assign(obs,{accountGrant:grant,as_of:Math.floor(now/1000),fetched_at:Math.floor(now/1000)});
  const profile={goal:"Manage exposure",agent:ROLE_IDS.investChief,market:obs.scope,executionPolicy:"account"};
  const m={domain:"investment",id:"m",owner:1,status:"active",work:[{id:"w",revision:1,state:"running",snapshot:"facts"}],
    views:[],receipts:[],revisions:[{version:1,profile}]} as unknown as Mandate;
  const targets=canonicalTargets(obs,[target("close")]).map(r=>r.target);
  const risk={version:"portfolio/7",intent_protocol:"position_v2",snapshot_id:obs.id,orders_sent:0,risk_parameters:accountLimits,
    status:"OBSERVATION_WITHIN_LIMITS",pool:obs.scope.pool,expires_at:Math.floor(expiresAt/1000),
    accountGrant:grant,authorization:{revision:4,updated:grant.updated},valid_until:0,blockers:[],reserve_fraction:.2,reserve_min_usd:40,
    adjustments:[{product:"spec",intent:"close",effect:"close",actual_quantity:"-1",target_quantity:"0",estimate_quantity:"0",price:"10"}]};
  const v={id:"v",work:"w",at:now,revision:1,snapshot:"facts",intent:{protocol:"position_v2",id:"i",pool:"scope",targets,accounts:[1],expiresAt},
    uses:[],risk:Object.freeze(risk)} as unknown as Report;
  const fresh={...obs,id:"fresh"};
  const floor={reserve:.2,reserve_usd:40};
  const jobs={riskInput:()=>"facts",funds:()=>floor,tool:async()=>fresh,assess:async()=>({...risk,snapshot_id:"fresh",valid_until:now/1000+60})};
  const originals=new Map<string,unknown>([[obs.id,obs],[fresh.id,fresh]]);
  const ledger={save:vi.fn(),artifact:(data:unknown)=>{
    const key=data===fresh?fresh.id:"file-"+originals.size;
    originals.set(key,structuredClone(data));return key;
  },read:(key:string)=>structuredClone(originals.get(key))};
  const execution={intent_protocol:"position_v2",pool:"scope",status:"EXECUTED",
    orders:[{symbol:"P",product:"spec",intent:"close",order:"receipt",feePending:true}]};
  const tool=vi.fn(async()=>execution);
  const host={tool,investmentLead:()=>profile.agent,investmentOwner:()=>1,defaults:()=>undefined};
  let shown:unknown=floor;
  const submit=()=>executeProposal(m,m.work[0],v,obs,jobs as never,host as never,ledger as never,undefined,shown);
  delete v.intent!.protocol;
  await submit();
  expect(tool).not.toHaveBeenCalled();
  v.intent!.protocol="position_v2";
  const assess=jobs.assess;
  jobs.assess=async()=>({...await assess(),version:"portfolio/6"});
  await submit();
  expect(tool).not.toHaveBeenCalled();
  jobs.assess=assess;
  for(const risk_parameters of [{}, {...accountLimits,stop_risk:accountLimits.stop_risk/100}]) {
    jobs.assess=async()=>({...await assess(),risk_parameters} as Awaited<ReturnType<typeof assess>>);
    await submit();
    expect(v.execution).toMatchObject({status:"REJECTED",reason:"RISK_OR_BINDING_CHANGED"});
    expect(tool).not.toHaveBeenCalled();
  }
  jobs.assess=assess;
  for(shown of [undefined,{},null,{reserve:.1,reserve_usd:40},{reserve:.2,reserve_usd:80}]){
    await submit();
    expect(v.execution).toMatchObject({status:"REJECTED",reason:"CASH_RESERVE_CHANGED"});
    expect(tool).not.toHaveBeenCalled();
  }
  shown=floor;
  for(const patch of [{reserve:.3},{reserve_usd:20}]) {
    jobs.funds=()=>({...floor,...patch});
    await submit();
    expect(v.execution).toMatchObject({status:"REJECTED",reason:"CASH_RESERVE_CHANGED"});
    expect(tool).not.toHaveBeenCalled();
  }
  jobs.funds=()=>floor;
  jobs.assess=async()=>({...await assess(),reserve_min_usd:35});
  await submit();
  expect(v.execution).toMatchObject({status:"REJECTED",reason:"CASH_RESERVE_CHANGED"});
  expect(tool).not.toHaveBeenCalled();
  jobs.assess=assess;
  const originalRisk=v.risk!;
  v.risk={...originalRisk,reserve_fraction:undefined};
  await submit();
  expect(v.execution).toMatchObject({status:"REJECTED",reason:"CASH_RESERVE_CHANGED"});
  expect(tool).not.toHaveBeenCalled();
  expect(m.receipts).toHaveLength(0);
  v.risk=originalRisk;
  await submit();
  expect(v.execution).toEqual(execution);
  expect(tool).toHaveBeenCalledOnce();
  expect(v.risk).toBe(risk);
  expect(v.risk?.orders_sent).toBe(0);
  expect(v.preflight?.refreshed?.snapshot_id).toBe("fresh");
  expect(executionSummary(v)).toMatchObject({orders:1,feesPending:true});
  v.executions=[{event:5,at:now+10,result:{status:"RECONCILED",orders:[{...execution.orders[0],feePending:false} as never]}}];
  expect(executionSummary(v)).toMatchObject({orders:1,feesPending:false});
  m.status="paused";
  obs.accountGrant={...grant,enabled:false,revision:5};
  delete v.execution;
  jobs.funds=()=>({...floor,reserve:1});
  await submit();
  expect(v.execution).toEqual(execution);
  jobs.funds=()=>floor;
  expect(recoverDispatch(m,m.work[0],ledger as never)).toBe(true);
  expect(m.views).toHaveLength(1);
  expect(m.views[0]).toMatchObject({id:"v",execution,risk:{orders_sent:0},preflight:{refreshed:{snapshot_id:"fresh"}}});
  expect(recoverDispatch(m,m.work[0],ledger as never)).toBe(false);
  m.status="active";
  obs.accountGrant=grant;
  const dispatch=m.receipts.find(r=>r.action==="实盘派单")!;
  const input=originals.get(dispatch.input!) as Record<string,unknown>;
  for(const patch of [{work:"other"},{mandate:"other"},{targets:[]},{intent_protocol:"legacy"},{owner:3},{snapshot:"wrong"}]){
    originals.set(dispatch.input!,{...input,...patch});
    await submit();
    expect(v.execution).toMatchObject({status:"PENDING",reason:"PRIOR_ORDER_UNCONFIRMED"});
  }
  originals.set(dispatch.input!,input);
  delete dispatch.result;
  await submit();
  expect(v.execution).toMatchObject({status:"PENDING"});
  expect(tool).toHaveBeenCalledOnce();
  expect(executionSummary({execution:{status:"PENDING",orders:[]}} as never).orders).toBeUndefined();
  expect(executionSummary({risk:{orders_sent:1}} as never).label).toContain("历史");

  const other={...m.work[0],id:"interrupted",state:"running" as const,replyTo:{account:7,chat:12,title:"Private"}};
  m.work.push(other);
  const pending={...v,id:"different",work:other.id,execution:undefined,executions:undefined};
  let durableBeforePause=false;
  const transport=vi.fn(async(_owner:number,name:string)=>{
    if(name==="execute")throw Error("transport interrupted");
    const row=m.receipts.find(r=>r.work===other.id && r.action==="实盘派单");
    durableBeforePause=!!row?.result && row.status==="TRIPPED" && row.dispatchAlert?.status==="pending" &&
      (originals.get(row.result) as {reason:string}).reason==="PAUSE_UNCONFIRMED";
    return {paused:["unrelated"]};
  });
  const notify=vi.fn(()=>({status:"pending",channel:other.replyTo,verified:true}));
  const again=()=>executeProposal(m,other,pending,obs,jobs as never,{...host,tool:transport,liveNotice:notify} as never,ledger as never,undefined,floor);
  await again();
  expect(durableBeforePause).toBe(true);
  expect(pending.execution).toMatchObject({status:"TRIPPED",reason:"PAUSE_UNCONFIRMED"});
  expect(m.receipts.find(r=>r.work===other.id && r.action==="实盘派单")?.dispatchAlert?.status).toBe("pending");
  expect(notify).toHaveBeenCalledWith("live-unknown-interrupted","m",expect.stringContaining("均未确认"),undefined,other.replyTo);
  expect(ledger.save.mock.invocationCallOrder.at(-2)).toBeLessThan(notify.mock.invocationCallOrder[0]);
  await again();
  expect(pending.execution).toMatchObject({status:"TRIPPED",reason:"PAUSE_UNCONFIRMED"});
  expect(notify).toHaveBeenCalledOnce();
  expect(transport.mock.calls.map(c=>c[1])).toEqual(["execute","live"]);
});

it("links one scoped risk review to a refutation and a separately executed position, never to a general research result",async()=>{
  const {linkPositionReview,reviewScopeValid,confirmReview}=await import("./position-review.ts");
  const obs=snapshot(), position={product:"spec",quantity:"-1"};
  const fill={status:"EXECUTED",orders:[{order:"filled",symbol:"P",state:"PROTECTED",quantity:"1",side:"SELL",reduce:false}]};
  const entry={id:"position",work:"entry",at:100_000,revision:1,intent:{targets:[position],pool:"scope"},
    risk:{accountGrant:{...obs.accountGrant,enabled:true,supported:true}},execution:fill};
  const claim={id:"claim",work:"claim",snapshot:"foundation",revision:1,at:150_000,invalidation:"wrong if rebound",
    reviewWindow:{pool:"scope",products:["spec"],interval:60,until:240},
    outcome:{status:"MARKET_ONLY",assessedAt:250_000,evidence:"bars",findings:[{product:"spec",state:"MARKET_ONLY"}]}};
  const research={id:"research",work:"study",revision:1,at:310_000,snapshot:"research-input",
    assessments:[{ref:"claim",refs:["capital"],result:"refuted",positionInvalidated:"spec"}]};
  const m={domain:"investment",id:"m",owner:1,status:"active",work:[
    {id:"entry",revision:1,state:"done"},{id:"claim",revision:1,state:"done"},
    {id:"study",event:"review:1",revision:1,state:"done",trigger:"review",observationOnly:true,snapshot:"research-input"}],
    receipts:[{kind:"tool",action:"实盘派单",status:"EXECUTED",work:"entry",result:"executed",at:110_000}],
    views:[entry,claim,research],questions:[],revisions:[{version:1,profile:{agent:ROLE_IDS.investChief,market:{pool:"scope"},
      executionPolicy:"account"}}]} as unknown as Mandate;
  Object.assign(obs.scope,{interval:60});
  Object.assign(obs,{as_of:300,fetched_at:300});
  Object.assign(obs.accountGrant!,{enabled:true,supported:true});
  const basis={decision:"claim",snapshot:"foundation",observedThrough:250,interval:60,until:240,
    samples:[{product:"spec",closes:[{close_at:240,available_at:245}]}]};
  const data={read:(key:string)=>key==="executed"?fill:key==="bars"?basis:undefined};
  const link=()=>linkPositionReview(m,m.work[2],m.views[2],obs,data as never,true);
  research.assessments[0].positionInvalidated="";
  expect(link()).toBe(false);
  research.assessments[0].positionInvalidated="spec";
  m.status="paused";
  expect(link()).toBe(false);
  m.status="active";
  entry.revision=2;
  expect(link()).toBe(false);
  entry.revision=1;
  expect(link()).toBe(true);
  expect(link()).toBe(true);
  expect(m.questions).toHaveLength(1);
  expect(m.work).toHaveLength(4);
  expect(m.work[2].observationOnly).toBe(true);
  const w=m.work[3];
  expect(w).toMatchObject({trigger:"risk",original:"research",observationOnly:false,context:{products:["spec"]}});
  expect(w.snapshot).toBeUndefined();
  expect(reviewScopeValid(m,w,obs)).toBe(false);
  const fresh={...obs,id:"new",as_of:320,fetched_at:320};
  expect(reviewScopeValid(m,w,fresh)).toBe(true);
  expect(reviewScopeValid(m,w,{...fresh,accountGrant:{...fresh.accountGrant!,account_id:2}})).toBe(false);
  expect(reviewScopeValid(m,w,{...fresh,portfolio:{...fresh.portfolio,positions:[]}})).toBe(false);
  w.riskReview!.verifiedAt=320_000;
  expect(reviewTiming(w.riskReview!)).toEqual({discoveryMs:70000,verificationMs:10000,confirmationMs:undefined});
  const result={status:"EXECUTED",intent_protocol:"position_v2",orders:[
    {product:"spec",intent:"close",state:"CLOSED",reduce:true,order:"closed"}]} as const;
  confirmReview(w,{...result,status:"PENDING"} as never,325_000);
  expect(w.riskReview!.confirmedAt).toBeUndefined();
  confirmReview(w,result as never,330_000);
  expect(reviewTiming(w.riskReview!).confirmationMs).toBe(10000);
  delete w.riskReview!.confirmedAt;
  confirmReview(w,{...result,orders:[{product:"spec",intent:"protect",state:"REPLACEMENT",stopOrder:"sl",
    protection_only:true,reduce:true}]} as never,340_000);
  expect(reviewTiming(w.riskReview!).confirmationMs).toBe(20000);
  m.work.pop();m.questions=[];
  obs.accountGrant!.enabled=false;
  obs.accountGrant!.revision++;
  expect(link()).toBe(true);
  expect(m.work.at(-1)?.observationOnly).toBe(true);
  obs.accountGrant!.enabled=true;
  obs.accountGrant!.revision++;
  expect(link()).toBe(true);
  expect(m.work).toHaveLength(4);
  expect(m.work.at(-1)?.observationOnly).toBe(true);
  expect(reviewScopeValid(m,m.work[3],{...fresh,accountGrant:obs.accountGrant})).toBe(true);
});

it("keeps protective proposals and urgent notices through duplicate cooldown without changing the monitor gate",async()=>{
  const {runner}=await import("./runner.ts");
  const at=Date.now(),obs=snapshot(),agent=ROLE_IDS.investChief;
  Object.assign(obs.scope,{interval:60,lookback:12});
  Object.assign(obs.instruments[0].product,{market:"CRYPTO"});
  const next={kind:"price",product:"spec",direction:"above",price:12,reason:"Review the close"};
  const run=async(overrides:object,urgent=false,duplicate=false)=>{
    const report={kind:"report",action:"hold",claim:"核对持仓保护",next,uses:[{ref:"capital",use:"adopt",reason:"Exposure"}],...overrides};
    const w={id:"w",event:"risk",state:"ready",at,revision:1,task:"Check exposure",snapshot:"facts",savedReport:"answer",
      observationOnly:true,trigger:urgent?"risk":"scan",targetMarkets:["CRYPTO"],wakeScope:obs.scope,wake:next,wakeCause:"market"};
    const m={id:"m",domain:"investment",status:"active",owner:1,questions:[],views:[],work:[w],knowledge:[],attachments:[],
      revisions:[{version:1,profile:{agent,market:obs.scope,memory:false,goal:"Review",executionPolicy:"observe",
        delivery:{account:1,chat:1,title:"Private"}}}],
      receipts:[{work:"w",kind:"event",status:"triggered",id:"hit",at,action:"Hit"},
        {work:"w",kind:"model",status:"received",id:"answer",at,action:"Review",input:"input",result:"result"}]} as unknown as Mandate;
    if(duplicate){
      const old=m.work[0];old.wakeCause="deadline";
      m.work.push({...old,id:"old",state:"waiting",trigger:undefined,wakeAfter:at-600_000,savedReport:undefined,
        wake:{...old.wake!,deadline:at+60_000}});
    }
    const input={messages:[{role:"user",content:JSON.stringify({shown:{capital:{}},available:[],pending:[],results:[]})}]};
    const originals=new Map<string,unknown>([["facts",obs],["input",input],["result",{text:JSON.stringify(report)}]]);
    const ledger={all:()=>[m],save:vi.fn(),read:(key:string)=>originals.get(key),artifact:(data:unknown)=>{
      const key=String(originals.size);originals.set(key,structuredClone(data));return key;}};
    let enabled=false;
    const tool=vi.fn(async(_owner:number,name:string)=>{
      if(name!=="risk")throw Error("Unexpected tool");
      return {status:"NO_INTENT",adjustments:[],conflicts:[],missing:[],blockers:[]};
    });
    const host={available:()=>enabled && (w.state==="running" || !!w.savedReport && w.state==="ready"),
      agents:()=>[{id:agent,name:"Lead"}],defaults:()=>({agent}),investmentLead:()=>agent,investmentOwner:()=>1,tool};
    const runtime=runner(ledger as never,host as never,{verify:async()=>{}} as never,{tick:vi.fn()} as never,
      undefined,{canMutateInvestmentPortfolio:()=>true});
    try{runtime.start();enabled=true;await runtime.pump(m);}finally{runtime.stop();}
    return {m,tool,w,originals};
  };
  const propose=(intent:string,size:object={})=>({action:"propose",expiresAt:new Date(at+90_000).toISOString(),
    targets:[{product:"spec",intent,exit:"Review",...size}]});
  for(const action of [propose("close"),propose("reduce",{quantity:"-0.5"}),propose("protect",{stop:11}),{action:"hold"}]){
    const {m,tool,w}=await run(action,action.action==="hold");
    expect(tool.mock.calls.map(call=>call[1])).toEqual(["risk"]);
    expect(w.state).toBe("done");
    expect(m.views[0]).toMatchObject({action:action.action,next});
    if(action.action==="propose")expect(m.views[0].execution?.status).toBe("OBSERVATION");
    expect(m.delivery?.view).toBe(m.views[0].id);
    expect(m.work.some(t=>t.state==="waiting" && t.wake)).toBe(false);
    expect(m.receipts).toContainEqual(expect.objectContaining({work:"w",status:"deferred",ref:m.views[0].id,
      diagnosis:expect.objectContaining({code:"monitor_cooldown",original:"answer"})}));
    expect(m.questions.some(q=>!q.disposition && q.view===m.views[0].id)).toBe(true);
  }
  const duplicate=await run({notify:true},false,true);
  expect(duplicate.tool.mock.calls.map(call=>call[1])).toEqual(["risk"]);
  expect(duplicate.m.work.filter(w=>w.state==="waiting").map(w=>w.id)).toEqual(["old"]);
  expect(duplicate.m.receipts).toContainEqual(expect.objectContaining({status:"deferred",
    diagnosis:expect.objectContaining({code:"monitor_duplicate"})}));
  for(const [action,urgent] of [[{},false],[propose("increase",{quantity:"-2"}),true],
    [{next:{...next,product:"unknown"}},true],[{uses:[]},true],
    [{monitors:[{condition:{...next,price:12.01}}]},true]] as const){
    const {m,tool}=await run(action,urgent);
    expect(tool).not.toHaveBeenCalled();
    expect(m.views).toHaveLength(0);
  }
});
