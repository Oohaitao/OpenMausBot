import {expect,it,vi} from "vitest";
import {investmentMode,revisionPolicy,withoutObservationClauses,restrictionSince,findReadOnlyRestriction,type Mandate,type Observation,type Work} from "../../shared/agency.ts";
import {professionalFailure} from "../drivers/openai-professional.ts";
import {createRepairs} from "./repair.ts";
import {operationStatus} from "./ledger.ts";
import {observePublications} from "../host/publication-recovery.ts";
import {continuePublication} from "../host/publication-review.ts";
import type {NativeRequest} from "./host.ts";
import {repairOutcome,type HostIssues} from "../host/repair-coordination.ts";
import {createInferenceBreaker} from "./inference-breaker.ts";
import {marketWakes} from "./market-wakes.ts";
import {changedPremise,formalWork} from "./live.ts";
import {monitorAccess,normalizePlan,prepareMonitors,preparePlan,rememberTopic} from "./planning.ts";
import {factorWindows,focusEvidence,parseAction,workContext,factsForAgent} from "./reasoning.ts";
import {reviewRevisions,recordReview} from "./outcome.ts";
import {efficiency,efficiencyAdvice} from "./efficiency.ts";
import {historicalEvidence} from "./telegram-evidence.ts";
import {accounting} from "./accounting.ts";
import {fieldBatches,fieldKey,projectFields,type FieldJob} from "./field-batch.ts";
import {evidenceAccess,sameCutoff,wakeWindow} from "./evidence-access.ts";
import {attendStall,investmentAgenda,reviewOpportunity,workAttention} from "./continuity.ts";
import {discoveryEvents} from "./packet.ts";
import {paperExposure} from "./research-jobs.ts";

const grant={enabled:true,supported:true,revision:3,updated:1};
const scope:Observation["scope"]={pool:"one",products:["BTC"],interval:900,lookback:12,include:["bars"],required:[]};
const active=()=>({id:"m",status:"active",domain:"investment",owner:1,questions:[],receipts:[],views:[],knowledge:[],attachments:[],
  revisions:[{version:3,profile:{goal:"管理持仓",market:scope}}],work:[{id:"a",event:"scan",at:1,revision:3,
  state:"running",targetMarkets:["CRYPTO"],context:scope}]}) as unknown as Mandate;
const observed=()=>({scope,accountGrant:grant,as_of:3000,portfolio:{status:"AVAILABLE",accounts:[{id:1}],
  positions:[],orders:[],limits:{},venue_reported_equity:100,venue_reported_available:100,venue_reported_margin:0},
  instruments:[{product:{id:"BTC",base:"BTC",market:"CRYPTO",venue:"BINANCE"},fx:{quote_to_usd:1},
    data:{bars:[{t:1800,close_at:2700,available_at:2992,c:45062.3,source:"BINANCE"}]}}]}) as unknown as Observation;

it("offers one research-only review of a newly settled question and drops it after closure",()=>{
  const m=active(),obs=observed();
  Object.assign(m.revisions[0].profile,{agent:"manager",executionPolicy:"observe"});
  m.topics=[{id:"t",owner:"manager",version:1,status:"waiting",question:"flow?",work:"a",asset:"CRYPTO/BTC",
    updated:1,refs:[],reason:"evidence",hypothesis:"flow precedes price"}];
  m.work=[];
  for(const n of [1,2,3,4]){
    const id="w"+n,view="v"+n;
    m.work.push({id,event:id,task:"Review flow",at:n,state:"done",revision:3});
    m.views.push({id:view,at:n,work:id,revision:3,action:"wait",next:{kind:"scan",reason:"check"},
      subjects:[{id:"t",version:1,work:id}],reviewWindow:{...scope,bars:1,until:n*900},
      outcome:{evidence:"original-"+n,status:"MARKET_ONLY",assessedAt:n*900000,baseline:"close",findings:[]},
      uses:[],claim:"no confirmation",change:"",invalidation:"",counter:""});
    m.questions.push({id:"q"+n,event:"outcome:"+view,at:n,view,text:"review"});
  }
  const now=3600000;
  expect(workAttention(m,m.work[3],obs)).toMatchObject({observationSince:3,recent:expect.arrayContaining([{id:"v1",action:"wait",feedback:"MARKET_ONLY",gap:undefined}])});
  expect(reviewOpportunity(m,4,now)).toBeUndefined();
  expect(reviewOpportunity(m,3,now+901000)).toBeUndefined();
  m.status="paused";
  expect(reviewOpportunity(m,3,now)).toBeUndefined();
  expect(investmentAgenda([m],"manager",now)).toHaveLength(0);
  m.status="active";
  m.work[3].once=true;
  expect(reviewOpportunity(m,3,now)).toBeUndefined();
  delete m.work[3].once;
  m.topics[0].reviewAt=now+1;
  expect(reviewOpportunity(m,3,now)).toBeUndefined();
  delete m.topics[0].reviewAt;
  const due=reviewOpportunity(m,3,now)!;
  expect(due).toMatchObject({question:"q4",observationOnly:true,trigger:"review",topic:"t"});
  expect(investmentAgenda([m],"manager",now)[0].work[0].id).toBe(due.id);
  expect(investmentAgenda([m],"someone-else",now)).toHaveLength(0);
  due.state="done";
  expect(reviewOpportunity(m,3,now)).toBeUndefined();
  m.topics[0].status="closed";
  expect(investmentAgenda([m],"manager",now)).toHaveLength(0);
});

it("offers one read-only investigation while a real market condition remains armed",()=>{
  const m=active(),now=3600000;
  Object.assign(m.revisions[0].profile,{agent:"manager"});
  m.topics=[{id:"t",owner:"manager",version:1,status:"waiting",question:"flow?",work:"w2",asset:"CRYPTO/BTC",
    updated:1,refs:[],reason:"evidence",hypothesis:"flow precedes price"}];
  m.work=[];
  const wake={kind:"condition" as const,product:"BTC",reason:"flow",rule:{metric:"close" as const,operator:"gt" as const,threshold:1,window:1}};
  for(const n of [1,2]){
    const id="w"+n,view="v"+n;
    m.work.push({id,event:id,task:"Review flow",at:n,state:"done",revision:3});
    m.views.push({id:view,at:n,work:id,revision:3,action:"wait",next:wake,
      subjects:[{id:"t",version:1,work:id}],reviewWindow:{...scope,bars:1,until:(2+n)*900},
      outcome:{evidence:"original-"+n,status:"MARKET_ONLY",assessedAt:(2+n)*900000,baseline:"close",findings:[]},
      uses:[],claim:"no confirmation",change:"",invalidation:"",counter:""});
    m.questions.push({id:"q"+n,event:"outcome:"+view,at:n,view,text:"review"});
  }
  const watch:Work={id:"monitor",revision:3,at:2,event:"follow:v2:0",task:"flow",state:"waiting",
    topic:"t",topicVersion:1,wake,original:"v2",wakeScope:observed().scope};
  m.work.push(watch);
  const prior=structuredClone(watch);
  m.work.push({...watch,id:"owner",wake:{kind:"input",reason:"Ask owner"}});
  expect(reviewOpportunity(m,1,now)).toBeUndefined();
  m.work.pop();
  watch.state="ready";
  expect(reviewOpportunity(m,1,now)).toBeUndefined();
  watch.state="waiting";
  m.topics[0].version=2;
  expect(reviewOpportunity(m,1,now)).toBeUndefined();
  m.topics[0].version=1;
  const review=reviewOpportunity(m,1,now);
  expect(review).toMatchObject({question:"q2",topic:"t",topicVersion:1,observationOnly:true,trigger:"review"});
  expect(formalWork(m,review!)).toBe(false);
  expect(watch).toEqual(prior);
  review!.state="done";
  expect(reviewOpportunity(m,1,now)).toBeUndefined();
});

it("keeps global coverage in the original while showing the verified execution account to the lead",()=>{
  const obs=observed();
  obs.accountGrant={...grant,account_id:1};
  Object.assign(obs.portfolio,{execution_account_id:1,coverage_complete:false,accounts:[{id:1},{id:2}],
    blockers:["SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED","BINANCE_UM_ALGO_ORDERS_UNAVAILABLE"]});
  const shown=factsForAgent(obs);
  expect(shown.capital).toMatchObject({accountCount:1,limits_scope:"BINANCE_UM",blockers:["BINANCE_UM_ALGO_ORDERS_UNAVAILABLE"]});
  expect(shown.capital).not.toHaveProperty("coverage_complete");
  expect(obs.portfolio.coverage_complete).toBe(false);
  expect(obs.portfolio.blockers).toHaveLength(2);
  const next=structuredClone(obs);
  const target=[{product:"BTC",quantity:"0.001"}];
  next.portfolio.accounts=[{id:1}];
  expect(changedPremise(obs,next,target)).toBeUndefined();
  next.portfolio.accounts=[{id:2}];
  expect(changedPremise(obs,next,target)).toBe("RISK_OR_BINDING_CHANGED");
  next.portfolio.accounts=[{id:1}];
  next.portfolio.execution_account_id=2;
  expect(changedPremise(obs,next,target)).toBe("RISK_OR_BINDING_CHANGED");
  next.accountGrant!.account_id=2;
  expect(changedPremise(obs,next,[{product:"BTC",quantity:"0.001"}])).toBe("GRANT_CHANGED");
});

it("exposes only the five account percentages and leverage range, even in older snapshots",()=>{
  const obs=observed();
  const caps={CRYPTO:10,US_EQUITY:1};
  const limits={min_leverage:1,stop_min:.0045,take_profit_min:.04,max_leverage:1,margin_total:0.3,market_leverage_caps:caps,stop_risk:.0315,margin_per_entry:.0025};
  obs.portfolio.limits={...limits,position_portion_tolerance:0,entry_deviation:.003};
  obs.instruments[0].trading_terms={venue_leverage:5,step_size:"0.001",min_qty:"0.001",min_notional:"50"};
  const shown=factsForAgent(obs);
  expect(shown.capital).toHaveProperty("limits",{market_leverage_caps:caps,min_leverage:1,max_leverage:1,stop_min:"0.45%",take_profit_min:"4%",margin_total:"30%",
    stop_risk:"3.15%",margin_per_entry:"0.25%"});
  expect(shown.product0).toMatchObject({trading_terms:obs.instruments[0].trading_terms});
  expect(obs.portfolio.limits).toMatchObject({max_leverage:1,stop_min:.0045,margin_total:.3});
  obs.portfolio.limits=limits;
  expect(factsForAgent(obs).capital).toEqual(shown.capital);
  for(const missing of [null,{...limits,stop_risk:undefined},{...limits,margin_total:NaN}]){
    expect(factsForAgent({...obs,portfolio:{...obs.portfolio,limits:missing}}).capital).toHaveProperty("limits",null);
  }
  const fresh=structuredClone(obs);
  fresh.instruments[0].trading_terms!.leverage_at=3010;
  expect(changedPremise(obs,fresh,[{product:"BTC",weight:.1}])).toBeUndefined();
  fresh.instruments[0].trading_terms!.venue_leverage=11;
  expect(changedPremise(obs,fresh,[{product:"BTC",weight:.1}])).toBe("ORDER_TERMS_CHANGED");
  fresh.portfolio.limits={...obs.portfolio.limits as object,market_leverage_caps:{...caps,CRYPTO:3}};
  expect(changedPremise(obs,fresh,[{product:"BTC",weight:.1}])).toBe("RISK_OR_BINDING_CHANGED");
  const parse=(size:object,kind="report")=>parseAction(JSON.stringify({kind,action:"propose",claim:"test",
    next:{kind:"scan",reason:"review"},targets:[{product:"BTC",exit:"stop",...size}]}),"investment");
  for(const kind of ["report","measure"]){
    for(const quantity of ["0.001","-0.003"])
      expect(parse({intent:"reduce",quantity},kind)).toMatchObject({targets:[{quantity}]});
    expect(parse({intent:"close"},kind)).toMatchObject({targets:[{intent:"close"}]});
    expect(parse({intent:"open",weight:"0.1"},kind)).toMatchObject({targets:[{weight:"0.1"}]});
    expect(()=>parse({intent:"open",quantity:"0.001",max_risk:0.1},kind)).toThrow();
    expect(parse({intent:"protect",stop:5},kind)).toMatchObject({targets:[{intent:"protect"}]});
    expect(parse({intent:"reverse",quantity:"-1",stages:["close","open"]},kind)).toMatchObject({targets:[{intent:"reverse"}]});
    for(const size of [{},{weight:0,quantity:"1"},{quantity:"1"},{intent:"close",quantity:"1"},
      {intent:"protect",quantity:"1"},{intent:"reverse",quantity:"1"},{intent:"reverse",quantity:"1",stages:["open","close"]},
      {intent:"increase",weight:0.1},{intent:"close",weight:"0"},{intent:"reduce",weight:"0",quantity:"1"},
      {intent:"open",quantity:"0"},{intent:"open",quantity:0.1},{intent:"open",quantity:"1e8"},{intent:"open",quantity:"NaN"}])
      expect(()=>parse(size,kind)).toThrow();
  }
});

it("shows the experiment's actual directional horizon and fee coverage before research",()=>{
  const obs=observed();
  const bars=obs.instruments[0].data.bars!;
  obs.instruments[0].data.bars=Array(120).fill(bars[0]);
  expect(factsForAgent(obs).product0).toMatchObject({research:{training:84,holdout:36,costsKnown:false,
    maxHorizonForTenEach:{drift:3,momentum:1,reversal:1}}});
  obs.instruments[0].data.bars=Array(301).fill(bars[0]);
  expect(factsForAgent(obs).product0).toMatchObject({research:{maxHorizonForTenEach:{momentum:4}}});
});

it("preserves legacy observation on ordinary edits, lifting only standalone clauses with an explicit revision",()=>{
  const profile=active().revisions[0].profile;
  const before={...profile,constraints:"本轮只读观察，未采集历史数据的产品暂不做样本实验，不下单。"};
  const next={...before,goal:"在风控内自主交易",constraints:withoutObservationClauses(before.constraints)};
  expect(next.constraints).toBe("未采集历史数据的产品暂不做样本实验");
  expect(revisionPolicy(before,next)).toBe("observe");
  expect(revisionPolicy(before,next,true)).toBe("account");
  expect(withoutObservationClauses("回撤时不下单。")).toBe("回撤时不下单。");
  expect(restrictionSince([before,{...before,goal:next.goal}].map((profile,i)=>({profile,version:i+1,reason:"",at:1})))).toBe(1);
  for(const constraints of ["严禁下单","不准下单","禁止发单","Do not trade.","never place orders"]){
    expect(revisionPolicy(before,{...next,constraints},true)).toBe("observe");
  }
  expect(findReadOnlyRestriction("不要只观察")).toBeUndefined();
  expect(revisionPolicy(before,{goal:"撤销只读观察限制"})).toBe("observe");
});

it("tracks paper protection and open orders independently of quote ticks",()=>{
  const position={symbol:"BTC",side:"BUY",quantity:"1",stop_order_id:"a",stop_price:"99"};
  const stop={symbol:"BTC",side:"SELL",quantity:"1",client_order_id:"a",order_type:"STOP_MARKET",reduce_only:true};
  const open={positions:[position],open_orders:[stop],mark_price:"101"};
  expect(paperExposure(open)).toEqual(paperExposure({...open,mark_price:"102"}));
  expect(paperExposure(open)).not.toEqual(paperExposure({...open,open_orders:[]}));
  expect(paperExposure(open)).not.toEqual(paperExposure({...open,positions:[{...position,quantity:"2"}]}));
  expect(paperExposure({positions:[],open_orders:[]})).toEqual([]);
  expect(paperExposure({positions:[]})).toBeUndefined();
});

it("retains the account grant but excludes read-only, one-off and historical work from dispatch",()=>{
  const m=active(),p=m.revisions[0].profile,w=m.work[0];
  expect(formalWork(m,w)).toBe(true);
  for(const flag of [{once:true},{observationOnly:true},{revisit:"v"},{scenario:{}},{trigger:"ask"},{trigger:"paper"},
    {trigger:"reserve"},{event:"reserve:legacy"},{event:"reserve-expired:3"}]){
    const task={...w,...flag} as Work;
    expect(investmentMode(p,m.status,grant,task).eligible).toBe(false);
    expect(formalWork(m,task)).toBe(false);
  }
  for(const constraints of ["当前只观察","只读","不下单"]){
    p.constraints=constraints;
    expect(investmentMode(p,m.status,grant,w)).toMatchObject({eligible:false,authorized:true,restricted:true});
    expect(formalWork(m,w)).toBe(false);
  }
  const a=observed(),b=observed();
  b.as_of++;
  expect(changedPremise(a,b,[{product:"BTC",weight:.1}])).toBeUndefined();
  b.portfolio.orders!.push({order_id:123});
  expect(changedPremise(a,b,[{product:"BTC",weight:.1}])).toBe("ORDERS_CHANGED");
  b.portfolio.orders=[];
  b.portfolio.venue_reported_available=90;
  expect(changedPremise(a,b,[{product:"BTC",weight:.1}])).toBe("CAPITAL_CHANGED");
  const exact=[{product:"BTC",quantity:"0.001"}];
  b.portfolio.venue_reported_equity="99.95";
  expect(changedPremise(a,b,exact)).toBeUndefined();
  expect(changedPremise(a,b,[...exact,{product:"ETH",weight:.1}])).toBe("CAPITAL_CHANGED");
  a.scope={...a.scope,include:["bars","book"]};
  b.scope=a.scope;
  b.instruments[0].data.book=[{t:3001}];
  expect(changedPremise(a,b,exact,new Set(["0.bars"]))).toBeUndefined();
  expect(changedPremise(a,b,exact,new Set(["0.book"]))).toBe("PREMISE_CHANGED");
  a.scope.required=["book"];
  expect(changedPremise(a,b,exact,new Set())).toBe("PREMISE_CHANGED");
  b.portfolio.venue_reported_margin=1;
  expect(changedPremise(a,b,exact)).toBe("CAPITAL_CHANGED");
  b.portfolio.venue_reported_available="";
  expect(changedPremise(a,b,exact)).toBe("CAPITAL_UNAVAILABLE");
});

it("keeps judged signals available without passing them off as fresh triggers or hiding revisions",()=>{
  const m=active(),old=m.work[0];
  const prior={id:"first",kind:"market" as const,products:["BTC"],product:"BTC",at:900,available_at:904,
    title:"放量",source:"binance",interval:900,metric:"volume_ratio",unit:"倍",observed:7.492421344648164};
  const signal={...prior,kind:"signal" as const,id:"hit"};
  const recent={...prior,id:"updated",available_at:906};
  const repeated={...prior,id:"last-bit",observed:7.492421344648163};
  const next={...signal,id:"new"};
  const events=[repeated,signal,recent,next];
  old.scanEvents=[prior,signal];
  m.views.push({work:old.id,at:910000} as Mandate["views"][number]);
  const w={...old,id:"current",scanEvents:[next]};
  expect(discoveryEvents(m,w,920,events)).toEqual({fresh:[recent],moves:[repeated,signal],news:[]});
  expect(discoveryEvents(m,{...w,once:true},920,events).fresh).toEqual(events.slice(0,3));
  expect(discoveryEvents(m,w,909,events).moves).toHaveLength(0);
  m.topics=[{id:"t",asset:"CRYPTO/BTC",status:"active",question:"动量",updated:1,reason:"波动",work:old.id,refs:["trigger"]}];
  expect(workContext(m,w).topics?.[0]).not.toHaveProperty("refs");
  expect(m.topics[0].refs).toEqual(["trigger"]);
});

it("answers a Telegram source question from the original trigger without attributing a group vote to an article",()=>{
  const m=active(),w=m.work[0],clock=new Intl.DateTimeFormat("zh-CN");
  w.scanEvents=[{id:"headline",kind:"news",ref:"report-1",source:"情报负责人",at:100,available_at:120,
    title:"已发布事件",products:["BTC"]},{id:"position",kind:"portfolio",source:"账户",at:120,available_at:120,
    title:"持仓变化",products:["BTC"]}];
  const v={work:w.id,uses:[{ref:"trigger",use:"adopt",reason:"核对持仓变化"}]} as Mandate["views"][number];
  const read=vi.fn();
  const answer=historicalEvidence("当时的情报",m,v,read,clock);
  expect(answer).toContain("未单列情报取舍");
  const separate=historicalEvidence("当时的情报",m,{...v,uses:[...v.uses,
    {ref:"trigger.news",use:"reject",reason:"报道早于最近收盘"}]},read,clock);
  expect(separate).toContain("本条情报已拒绝");
  expect(separate).toContain("报道早于最近收盘");
  expect(separate).not.toContain("核对持仓变化");
  expect(answer).toContain("已发布事件");
  expect(answer).not.toContain("本条线索已采纳");
  expect(historicalEvidence("当时的情报",m,{...v,uses:[]},read,clock)).toContain("未单列情报取舍");
  expect(historicalEvidence("调查新闻来源",m,v,read,clock)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
});

it("keeps an existing watch without creating another job or an owner request when waiting for new facts",()=>{
  const m=active(),w=m.work[0],obs=observed();
  m.work.push({...w,id:"other",state:"waiting",wake:{kind:"bar",reason:"另一个课题"}});
  const next={kind:"scan",reason:"新事实出现时核对资金方向"};
  const plan=parseAction(JSON.stringify({kind:"report",action:"wait",claim:"暂时没有新事实",next}));
  if(plan.kind!=="report")throw new Error("expected report");
  prepareMonitors(m,w,plan,obs)("view",1);
  expect(m.work).toHaveLength(2);
  expect(m.work[1].state).toBe("waiting");
  const scan=plan.next;
  if(scan.kind!=="scan")throw new Error("expected scan");
  expect(()=>prepareMonitors(m,w,{...plan,next:{...scan,deadline:Date.now()+60000}},obs)).toThrow(/指定时点/);
});

it("links next to exactly one registered or newly keyed monitor without changing the original cursor",()=>{
  const m=active(),w=m.work[0],obs=observed(),at=2_701_000;
  const condition={kind:"condition",product:"BTC",reason:"Test the close",rule:{metric:"close",operator:"gt",threshold:45000,window:1}};
  const report=(ref:string,monitors:unknown[]=[])=>{
    const plan=parseAction(JSON.stringify({kind:"report",action:"wait",claim:"等待收盘",
      next:{kind:"monitor",ref,reason:"Recheck the breakout"},monitors}),"investment");
    if(plan.kind!=="report")throw new Error("expected report");
    return prepareMonitors(m,w,plan,obs);
  };
  const add=report("close",[{key:"close",condition}]);
  expect(add.next).toEqual({...condition,reason:"Recheck the breakout"});
  add("v1",at);
  const watch=m.work[1];
  watch.checkedThrough=2700;
  report(watch.id)("v2",at+1);
  expect(m.work).toHaveLength(2);
  expect(watch).toMatchObject({state:"waiting",original:"v1",linkedViews:["v2"],checkedThrough:2700,wakeAfter:at});
  expect(()=>report("unknown")).toThrow(/monitor/i);
  expect(()=>report("dup",[{key:"dup",condition},{key:"dup",condition}])).toThrow(/key/i);
  expect(()=>report(watch.id,[{id:watch.id,cancel:true}])).toThrow(/monitor/i);
  expect(()=>report(watch.id,[{key:watch.id,condition}])).toThrow(/key/i);
  watch.observationOnly=true;
  expect(()=>report(watch.id)).toThrow(/scope/i);
  expect(()=>parseAction(JSON.stringify({kind:"report",claim:"继续",action:"wait",
    next:{...condition,kind:"monitor",ref:watch.id}}),"investment")).toThrow();
  expect(m.receipts.filter(r=>r.status==="reused")).toHaveLength(1);
});

it("projects cancellations before reusing any condition regardless of row order",()=>{
  for(const reverse of [true,false]){
    const m=active(),w=m.work[0],obs=observed();
    const price={kind:"price",product:"BTC",reason:"Test close",direction:"above",price:45000} as const;
    m.work.push({...w,id:"old",state:"waiting",wake:price,wakeScope:obs.scope,wakeAfter:2_700_000});
    const rows=[{condition:price},{id:"old",cancel:true}];
    const plan=parseAction(JSON.stringify({kind:"report",claim:"保留复核",action:"wait",
      next:{kind:"scan",reason:"Market context"},monitors:reverse?rows.reverse():rows}));
    if(plan.kind!=="report")throw new Error("expected report");
    prepareMonitors(m,w,plan,obs)("v",2_701_000);
    expect(m.work[1].state).toBe("cancelled");
    expect(m.work.filter(a=>a.state==="waiting")).toMatchObject([{original:"v",wake:price}]);
  }
});

it("preserves the requested monitor interval and settles a frozen scan window without another model call",()=>{
  const m=active(),w=m.work[0],obs={...observed(),id:"main"};
  const extra={...obs,id:"fast",origin:obs.id,scope:{...scope,interval:180}} as Observation;
  const price={kind:"price",product:"BTC",price:45000,direction:"above",reason:"Test close"};
  const plan=parseAction(JSON.stringify({kind:"report",claim:"Test a close",action:"wait",reviewBars:2,
    next:{kind:"scan",reason:"Market context"},monitors:[{condition:price},{condition:{...price,interval:180}}]}));
  if(plan.kind!=="report")throw new Error("expected report");
  expect(()=>prepareMonitors(m,w,plan,obs)).toThrow(/180/);
  prepareMonitors(m,w,plan,obs,[extra])("v",3000000);
  expect(m.work.slice(1).map(item=>item.wakeScope?.interval)).toEqual([900,180]);
  expect(monitorAccess(m,w,obs).nextRefs).toEqual([m.work[1].id]);
  expect(monitorAccess(m,w,obs,[{...extra,origin:"other"}]).nextRefs).toEqual([m.work[1].id]);
  expect(monitorAccess(m,w,obs,[extra]).nextRefs).toEqual([m.work[1].id,m.work[2].id]);
  const view={id:"v",at:3000000,work:w.id,snapshot:"main",next:plan.next,
    reviewWindow:{...scope,bars:2,until:4500}} as unknown as Mandate["views"][number];
  m.views.push(view);
  const artifact=vi.fn((_raw:unknown)=>"settlement");
  const store={read:()=>obs,artifact} as never;
  const next=observed();
  next.as_of=4500;
  next.instruments[0].data.bars=[3600,4500].map(close_at=>({t:close_at-900,close_at,available_at:close_at,c:45500})) as never;
  recordReview(m,store,{...next,as_of:4499});
  expect(view.outcome).toBeUndefined();
  recordReview(m,store,next);
  recordReview(m,store,next);
  expect(m.questions.filter(q=>q.view===view.id)).toHaveLength(1);
  expect(view.outcome?.findings[0]).toMatchObject({state:"MARKET_ONLY",observations:2,realizedReturn:null,visible:4500});
  expect(view.outcome?.evidence).toBe("settlement");
  expect(artifact).toHaveBeenCalledOnce();
  const frozen=structuredClone(view.outcome);
  const source=structuredClone(artifact.mock.calls[0][0]);
  const corrected={...next,as_of:4600};
  Object.assign(corrected.instruments[0].data.bars!.at(-1)!,{available_at:4598,c:45400});
  const revised={read:()=>source,artifact:()=>"correction"} as never;
  recordReview(m,revised,corrected);
  recordReview(m,revised,corrected);
  expect(view.outcome).toEqual(frozen);
  expect(view.corrections).toHaveLength(1);
  expect(m.questions.filter(q=>q.event.startsWith("outcome-revision:"))).toHaveLength(1);
  const base=observed();
  base.as_of=4800;
  const bar=base.instruments[0].data.bars![0];
  Object.assign(bar,{source:"revised-source",available_at:4801});
  recordReview(m,revised,base);
  expect(view.corrections).toHaveLength(1);
  base.as_of=4801;
  recordReview(m,revised,base);
  recordReview(m,revised,base);
  expect(view.corrections).toHaveLength(2);
  expect(m.questions.at(-1)?.text).toContain("基准价");
  expect(view.outcome).toEqual(frozen);
});

it("keeps risk-review follow-ups read-only and leaves pre-existing monitors intact",()=>{
  const m=active(),w=m.work[0],obs=observed();
  w.riskReview={product:"BTC"} as NonNullable<Work["riskReview"]>;
  const plan=parseAction(JSON.stringify({kind:"report",action:"hold",claim:"Review the close",
    next:{kind:"bar",reason:"Monitor residual risk"}}));
  if(plan.kind!=="report")throw Error("expected report");
  prepareMonitors(m,w,plan,obs)("review",1);
  expect(m.work[1]).toMatchObject({observationOnly:true,state:"waiting"});
  expect(()=>prepareMonitors(m,w,{...plan,monitors:[{id:m.work[1].id,cancel:true}]},obs)).toThrow();
  w.question="current";
  m.work[1].question="other";
  m.questions.push({id:"other",state:"waiting",text:"Existing question",at:1,event:"scheduled"});
  const refs=new Set(["other","current"]);
  const change={question_id:"other",state:"abandoned" as const,reason:"No longer necessary",refs:[]};
  expect(()=>preparePlan(m,w,{...plan,changes:[change]},refs,obs)).toThrow(/Position review/);
  expect(()=>preparePlan(m,w,{kind:"plan",questions:[],reason:"Pause",changes:[],topics:[
    {id:"existing",asset:"CRYPTO/BTC",question:"Existing topic",status:"paused",reviewAt:undefined,reason:"Pause",refs:[]}]},refs,obs))
    .toThrow(/Position review/);
  expect(m.work[1].state).toBe("waiting");
});

it("reports implicit question closure as a write even if no explicit monitors change",()=>{
  const m=active(), w=m.work[0];
  w.question="q";
  m.questions.push({id:"q",event:w.event,at:1,text:"test"});
  const plan={kind:"report",changes:[],topics:[],disposition:"answered"} as never;
  const apply=preparePlan(m,w,plan,new Set(),observed());
  expect(apply.changesWork()).toBe(false);
  m.work.push({...w,id:"sibling",state:"waiting"});
  expect(apply.changesWork()).toBe(true);
  expect(m.work[1].state).toBe("waiting");
});

it("keeps a separate obligation open even when this report answers the outcome",()=>{
  const m=active(),w=m.work[0],obs=observed(),question="outcome:v";
  w.question=question;
  m.questions.push({id:question,event:question,at:2,view:"v",text:"Review"});
  m.views.push({id:"v",work:"old",at:1,outcome:{status:"MARKET_ONLY",evidence:"e",assessedAt:2}} as never);
  const decision=parseAction(JSON.stringify({kind:"report",action:"wait",claim:"评估完毕",
    next:{kind:"scan",reason:"Wait for data"},disposition:"Reviewed",
    assessments:[{ref:question,result:"refuted",reason:"Below threshold",refs:["bars"]}]}));
  if(decision.kind!=="report")throw new Error("expected report");
  const close=()=>preparePlan(m,w,decision,new Set([question,"bars"]),obs);
  const sibling={...w,id:"another",state:"waiting" as const,wake:{kind:"bar" as const,reason:"Follow up"}};
  m.work.push(sibling);
  expect(close).toThrow(/obligation/i);
  m.work.pop();
  delete m.views[0].outcome!.evidence;
  expect(close).toThrow(/evidence/i);
  m.views[0].outcome!.evidence="e";
  expect(close).toThrow(/evidence/i);
  expect(m.questions[0].disposition).toBeUndefined();
  expect(sibling.state).toBe("waiting");
});

it("links a new topic, its conditions and an independent research-only review on the first turn",()=>{
  const m=active(),w=m.work[0],obs=observed(),reviewAt=Date.now()+60000;
  const plan={kind:"report",changes:[],topics:[{key:"basis",asset:"CRYPTO/BTC",question:"价差会收敛吗",
    status:"active",reason:"价差扩大",counter:"成本",refs:["s"],reviewAt}],
    monitors:[{topic:"basis",condition:{kind:"price",product:"BTC",direction:"above",price:45000,reason:"价格"}}],
    next:{kind:"none"}} as never;
  const apply=preparePlan(m,w,plan,new Set(["s"]),obs);
  const watch=prepareMonitors(m,w,plan,obs,[],apply);
  apply("v");watch("v",1);
  const [review,monitor]=m.work.slice(1);
  expect(review).toMatchObject({observationOnly:true,state:"waiting",wake:{at:reviewAt},trigger:"review"});
  expect(review.question).toBeTruthy();
  expect(monitor).toMatchObject({topic:m.topics![0].id,question:review.question,state:"waiting"});
  expect(m.topicHistory).toHaveLength(1);
});

it("resolves only shown evidence and visible topic progress without granting access to unseen evidence or closure",()=>{
  const m=active(),w=m.work[0],obs=observed();
  m.topics=[{id:"t",asset:"CRYPTO/BTC",status:"active",question:"动量",updated:1,reason:"波动",work:"old",refs:[]}];
  const progress=(state:string,ref="shown.trigger")=>{
    const plan=parseAction(JSON.stringify({kind:"report",action:"wait",claim:"继续观察",
      next:{kind:"input",reason:"确认量能"},uses:[{ref,use:"adopt",reason:"价格命中"}],
      changes:[{question_id:"t",state,reason:"成交量变化",refs:[ref]}]}));
    if(plan.kind!=="report")throw new Error("应解析为投资判断");
    return plan;
  };
  const cited=progress("waiting","cited");
  normalizePlan(m,w,cited,{original:{}},m.topics,{cited:{id:"original"}});
  expect(cited.uses[0].ref).toBe("original");
  expect(cited.topics[0].refs).toEqual(["original"]);
  const child={...w,parent:w.id,id:"field-id",stage:"fields" as const,state:"done" as const};
  const alias=progress("waiting","R1");
  const visible={ref:child.id,citeAs:"R1",kind:child.stage};
  normalizePlan({...m,work:[w,child]},w,alias,{[child.id]:visible},m.topics);
  expect(alias.uses[0].ref).toBe(child.id);
  const unrelated=progress("waiting","R1");
  normalizePlan(m,w,unrelated,{[child.id]:visible},m.topics);
  expect(unrelated.uses[0].ref).toBe("R1");
  const review=progress("waiting");
  const prior={id:"prior-view",claim:"Momentum faded"} as Mandate["views"][number];
  const q={id:"outcome:"+prior.id,view:prior.id};
  const book={...m,views:[prior],questions:[{...q,at:1,event:q.id,text:"Review"}]};
  review.assessments=[{ref:prior.id,refs:["trigger"],result:"supported",reason:"Closed below the level"}];
  normalizePlan(book,w,review,{[q.id]:q});
  expect(review.assessments[0].ref).toBe(prior.id);
  normalizePlan(book,w,review,{[q.id]:{...q,claim:prior.claim}});
  expect(review.assessments[0].ref).toBe(q.id);
  const plan=progress("waiting");
  normalizePlan(m,w,plan,{trigger:{}},m.topics);
  expect(plan).toMatchObject({changes:[],uses:[{ref:"trigger"}],topics:[{id:"t",status:"waiting",refs:["trigger"]}]});
  preparePlan(m,w,plan,new Set(["trigger"]),obs)("v");
  expect(m.questions[0]).toMatchObject({id:m.topics[0].questionId,state:"waiting",refs:["trigger"]});
  for(const invalid of [progress("answered"),progress("investigating","shown.0.book")]){
    normalizePlan(m,w,invalid,{trigger:{}},m.topics);
    expect(()=>preparePlan(m,w,invalid,new Set(["trigger"]),obs)).toThrow();
  }
  expect(m.questions[0].disposition).toBeUndefined();
  plan.next={kind:"price",product:"BTC",direction:"above",price:45100,reason:"跟踪",at:undefined,deadline:undefined};
  prepareMonitors(m,w,plan,obs)("v",2);
  expect(m.work.at(-1)).toMatchObject({topic:"t",question:m.topics[0].questionId});
});

it("keeps each report on a shared monitor and shows only requested factors visible at the snapshot time",()=>{
  const m=active(),w=m.work[0],obs=observed();
  w.topic="t";w.question="q";
  m.topics=[{id:"t",asset:"CRYPTO/BTC",status:"active",questionId:"q",question:"主动成交和OI有无确认",
    updated:1,reason:"确认",work:w.id,refs:[]}];
  obs.scope={...scope,include:["bars","factors"]};
  const row={factor_name:"TAKER_BUY_RATIO",close_at:2700,available_at:2710,period:"15m",unit:"",value:.52,source:"binance"};
  obs.instruments[0].data.factors=[row,{...row,factor_name:"OTHER"},{...row,available_at:3100}];
  const shown={};
  focusEvidence(m,w,obs,shown);
  expect(shown).toEqual({"0.focus":expect.objectContaining({interval:900,factors:[row]})});
  expect(factorWindows(m,w)).toBeUndefined();
  m.topics[0].condition="核对连续同所OI和分段主动成交";
  expect(factorWindows(m,w)?.["CRYPTO/BTC"].sort()).toEqual(["OI_CHANGE_PCT","TAKER_BUY_RATIO"]);
  expect(factorWindows(m,{...w,once:true})).toBeUndefined();
  obs.instruments[0].recent_factors=[{...row,close_at:1800,available_at:1810,value:.4},
    {...row,close_at:900,available_at:920,source:"hyperliquid"},{...row,close_at:900,available_at:3100}];
  focusEvidence(m,w,obs,shown);
  expect(shown).toMatchObject({"0.focus":{history:[{source:"binance",series:[
    [-900,null,null],[0,null,null],[900,null,null],[1800,1810,.4]]}]}});
  m.work.push({...w,id:"old",state:"done"});
  m.views.push({work:"old",id:"prev",outcome:{status:"MARKET_ONLY",assessedAt:2900000}} as never);
  m.questions.push({id:"due",event:"outcome:prev",at:2900000,text:"原判断",view:"prev"});
  expect(workContext(m,w,obs).reviewQuestion).toBe("due");
  expect(workContext(m,{...w,once:true},obs).reviewQuestion).toBeUndefined();
  m.views[0].subjects=[{id:"t",version:1,work:"old"}];
  m.topics[0].version=1;
  m.views.push({...m.views[0],id:"other",subjects:[{id:"other",version:1,work:"old"}]});
  m.questions.push({...m.questions[0],id:"wrong",event:"outcome:other",view:"other"});
  expect(workContext(m,w,obs).reviewQuestion).toBe("due");
  m.views[1].subjects=[{id:"t",version:2,work:"old"}];
  expect(workContext(m,w,obs).reviewQuestion).toBe("due");
  expect(workContext(m,{...w,question:"wrong"},obs).reviewQuestion).toBe("wrong");
  m.views.pop();m.questions.pop();
  m.work.pop();
  const watch=(view:string,reason:string,at:number,threshold=45000)=>{
    const plan=parseAction(JSON.stringify({kind:"report",action:"wait",claim:"观察",next:{
      kind:"condition",product:"BTC",reason,rule:{metric:"close",operator:"gt",threshold,window:1}}}));
    if(plan.kind==="report")prepareMonitors(m,w,plan,obs)(view,at);
  };
  watch("v1","复核",2701000);
  watch("v2","复核主动成交",2702000);
  expect(m.work).toHaveLength(2);
  expect(m.work[1]).toMatchObject({original:"v1",linkedViews:["v2"],question:"q"});
  m.work.push({...w,id:"second",state:"done",researchQuestion:{text:"Does volume predict range?",source:"report",ref:"v2"}});
  m.views.push({work:"second",id:"v2",revision:3,at:2702000,next:{kind:"bar",reason:"Review range"}} as never);
  expect(workContext(m,m.work[1],obs).triggeredBy?.linked).toMatchObject([
    {decision:"v2",question:"Does volume predict range?",commitment:"Review range"}]);
  const exact="收盘核验 49,953.3、49,605.1 和 2,029.1966 BTC，核对主动买卖方向。";
  m.views.at(-1)!.next.reason=exact;
  const next={...m.work[1],original:"v2",wake:m.views.at(-1)!.next,task:exact};
  expect(workContext(m,next,obs).triggeredBy?.condition.reason).toBe(exact);
  expect(workContext(m,m.work[1],obs).triggeredBy?.linked?.[0].commitment).toBe(exact);
  m.views.at(-1)!.withdrawn=2703000;
  expect(workContext(m,next,obs).triggeredBy?.condition.reason).not.toBe(exact);
  expect(workContext(m,m.work[1],obs).triggeredBy?.linked).toBeUndefined();
  m.work.pop();
  expect(()=>watch("near","价格过近",2703000,45100)).toThrow("0.35%");
  watch("v3","不同价格",2703000,45200);
  expect(()=>watch("v4","旧窗口未补齐",3601000)).toThrow("0.35%");
  expect(m.work).toHaveLength(3);
  expect(m.work[1].linkedViews).toEqual(["v2"]);
});

it("keeps research reminders across indicators, thresholds and urgency, merging only identical conditions",()=>{
  const m=active(),w=m.work[0],obs=observed();
  const make=(metric:string,threshold:number)=>({kind:"condition",reason:"watch",product:"BTC",rule:{metric,operator:"gt",threshold,window:1}});
  const conditions=[make("return_pct",0.1),make("volume_ratio",0.1),make("close",45000),make("close",45001),make("close",45000)];
  const plan=parseAction(JSON.stringify({kind:"report",action:"wait",claim:"观察",next:{kind:"scan",reason:"changes"},
    monitors:conditions.map(condition=>({condition}))}));
  if(plan.kind!=="report")throw Error("missing report");
  expect(()=>prepareMonitors(m,w,plan,obs)("v",2701000)).toThrow("cap");
  const scan=plan.next;
  if(scan.kind!=="scan")throw new Error("expected scan");
  expect(()=>prepareMonitors(m,w,{...plan,next:{...scan,reason:"Recheck at the next bar close"}},obs)).toThrow("promised");
});

it("offers the first mature feedback even with multiple active hypotheses",()=>{
  const m=active(),now=3600000;
  Object.assign(m.revisions[0].profile,{agent:"manager"});
  m.work=[{id:"w",event:"scan:e",task:"test",at:1,state:"done",revision:3}];
  m.topics=[{id:"t",owner:"manager",version:2,status:"waiting",question:"flow?",work:"w",asset:"CRYPTO/BTC",
    updated:1,refs:[],reason:"evidence",hypothesis:"flow precedes price"}];
  m.views.push({id:"v",work:"w",at:2,revision:3,action:"wait",next:{kind:"scan",reason:"changes"},
    subjects:[{id:"old",version:1,work:"x"},{id:"t",version:2,work:"w"}],reviewWindow:{...scope,bars:1,until:3600},
    outcome:{evidence:"e",status:"MARKET_ONLY",assessedAt:now,baseline:"close",findings:[]},
    uses:[],claim:"test",change:"",invalidation:"",counter:""});
  m.questions.push({id:"q",event:"outcome:v",at:now,view:"v",text:"review"});
  expect(reviewOpportunity(m,0,now)).toMatchObject({question:"q",topic:"t",topicVersion:2,observationOnly:true});
});

it("resumes the same research subject by version and keeps ambiguous scans unassigned",()=>{
  const m=active(),w=m.work[0],obs=observed();
  const base={id:"t",asset:"CRYPTO/BTC",status:"active" as const,questionId:"q",question:"Will liquidity improve?",
    updated:1,reason:"Compare depth",hypothesis:"Increasing depth",work:w.id,refs:[]};
  rememberTopic(m,base);
  rememberTopic(m,{...base,condition:"Close above 45000",updated:2});
  expect(workContext(m,w,obs).focus).toBe("t");
  rememberTopic(m,{...base,hypothesis:"Falling spread",updated:3});
  expect(m.topicHistory?.map(t=>t.version)).toEqual([1,1,2]);
  expect(m.topicHistory?.[0].hypothesis).toBe("Increasing depth");
  rememberTopic(m,{...base,id:"u",questionId:"other",question:"Will volume persist?"});
  expect(workContext(m,w,obs).focus).toBeUndefined();
  expect(workContext(m,w,obs).topicCandidates).toEqual(["t","u"]);
  const resumed=workContext(m,{...w,topic:"t",topicVersion:1,wake:{kind:"price",price:45000,
    product:"BTC",direction:"above",reason:"test"}},obs);
  expect(resumed.triggeredBy).toMatchObject({topicVersion:1,currentVersion:2,scope:"price_only"});
});

it("separates deadline expiry from a price hit and will not ignore an unknown timeframe",async()=>{
  const m=active(),w=m.work[0];
  const price={kind:"price" as const,product:"BTC",price:50000,direction:"above" as const,reason:"Recheck"};
  expect(()=>parseAction(JSON.stringify({kind:"report",action:"wait",claim:"Observe",next:{...price,timeframe:"3m"}}))).toThrow();
  w.state="waiting";w.wake={...price,deadline:3000};w.wakeScope=observed().scope;
  const tool=vi.fn();
  await marketWakes({save:vi.fn()} as never,{tool} as never)(m,3100);
  expect(w.wakeCause).toBe("deadline");
  expect(w.hit).toBeUndefined();
  expect(tool).not.toHaveBeenCalled();
});

function watchTopic(id:string,version=1,questionId?:string) {
  return {id,version,questionId,status:"active" as const,question:"Review volume",asset:"CRYPTO/BTC",
    updated:1,work:"a",reason:"Check confirmed close",refs:[]};
}

it("links a topic review only to its own confirmed close without changing either permission",async()=>{
  const m=active(),base={...m.work[0],state:"waiting" as const,original:"v",question:"q",topic:"t",topicVersion:2};
  m.topics=[watchTopic("t",2,"q")];
  const next={kind:"bar" as const,reason:"Check the next close",product:"BTC"};
  const review={...base,id:"timer",observationOnly:true,trigger:"review" as const,
    wake:{kind:"time" as const,at:2700000,reason:"Review volume"}};
  const bar={...base,id:"bar",wake:next,wakeScope:scope,wakeAfter:1800000} as Work;
  m.views.push({id:"v",revision:3,next} as never);
  m.work=[review,{...review,id:"other",original:"different"},{...review,id:"older",topicVersion:1},bar];
  const hit={product:"BTC",version:"1",close_at:2700,available_at:2701,observed:45062.9,source:"BINANCE"};
  const tool=async()=>[{changed:true,hit}];
  await marketWakes({artifact:()=>"e",save:vi.fn()} as never,{tool} as never)(m,2702000);
  expect(m.work.map(w=>w.state)).toEqual(["done","ready","ready","ready"]);
  expect(review.observationOnly).toBe(true);
  expect(bar.observationOnly).toBeUndefined();
  expect(bar.alsoTriggered).toEqual([expect.objectContaining({work:"timer",reason:"Review volume",condition:review.wake})]);
  expect(m.receipts).toContainEqual(expect.objectContaining({work:"timer",ref:"bar",status:"reused"}));
});

function pairedReviewTimers(){
  const m=active(),w=m.work[0],obs=observed(),now=Date.now(),due=now+60000;
  w.topic="trend";w.observationOnly=true;
  m.topics=[{id:w.topic,asset:"CRYPTO/BTC",question:"Does the breakout hold?",status:"active",
    reason:"Follow volume",refs:[],updated:now,work:w.id,version:1}];
  const at=new Date(due).toISOString();
  const report=parseAction(JSON.stringify({kind:"report",action:"wait",claim:"等待定时复核",
    topics:[{...m.topics[0],reviewAt:at,condition:"Recheck volume and direction"}],
    next:{kind:"time",at,reason:"Review the latest complete close"}}));
  if(report.kind!=="report")throw Error("Expected a report");
  const apply=preparePlan(m,w,report,new Set(),obs);
  const schedule=prepareMonitors(m,w,report,obs,[],apply);
  m.views.push({id:"decision",revision:w.revision,work:w.id,at:now,next:schedule.next,
    claim:report.claim,action:"wait",counter:"",change:"",invalidation:"",uses:[]});
  apply("decision");schedule("decision",now);
  w.state="done";
  return {m,review:m.work[1],follow:m.work[2],due,obs};
}

it("resumes a matching topic review and explicit time commitment once, preserving both reasons",async()=>{
  const {m,review,follow,due,obs}=pairedReviewTimers();
  const save=vi.fn(),tool=vi.fn(),wake=marketWakes({save} as never,{tool} as never);
  await wake(m,due-1);
  expect([review.state,follow.state]).toEqual(["waiting","waiting"]);
  await wake(m,due);
  expect(m.work.filter(w=>w.state==="ready").map(w=>w.id)).toEqual([follow.id]);
  expect(review).toMatchObject({state:"done",finished:due,observationOnly:true,wakeCause:"time"});
  expect(follow).toMatchObject({observationOnly:true,wakeCause:"time",original:"decision",question:review.question});
  const context=workContext(m,follow,{...obs,as_of:Math.floor(due/1000)});
  expect(context.triggeredBy?.condition.reason).toBe("Review the latest complete close");
  expect(context.alsoTriggered).toMatchObject([{work:review.id,question:review.question,
    reason:"Recheck volume and direction",condition:{kind:"time",at:new Date(due).toISOString()}}]);
  expect(m.receipts.filter(r=>r.work===review.id && r.status==="reused").map(r=>r.ref)).toEqual([follow.id]);
  expect(m.receipts.filter(r=>r.status==="triggered").map(r=>[r.work,r.ref])).toEqual([
    [follow.id,"decision"],[follow.id,review.id]]);
  const count=m.receipts.length;
  await marketWakes({save} as never,{tool} as never)(m,due+10000);
  expect(m.receipts).toHaveLength(count);
  expect(save).toHaveBeenCalledTimes(1);
  expect(tool).not.toHaveBeenCalled();
});

it("keeps separate timer duties, qualifications and cutoffs independent even on a late tick",async()=>{
  for(const conflict of ["origin","question","version","time","deadline","authority","scope","trade list",
    "request","changed step","linked","risk","anchor","withdrawn"]){
    const {m,review,follow,due}=pairedReviewTimers();
    if(conflict==="origin")review.original="other";
    if(conflict==="question")review.question="other";
    if(conflict==="version")review.topicVersion=2;
    if(conflict==="time")review.wake!.at=due+1;
    if(conflict==="deadline")review.wake={kind:"time",at:due+5000,deadline:due,reason:"Expired"};
    if(conflict==="authority")follow.observationOnly=false;
    if(conflict==="scope")follow.wakeScope={...scope,interval:180};
    if(conflict==="trade list")review.tradeListRevision=7;
    if(conflict==="request")review.requestScope={...scope,pool:"another"};
    if(conflict==="changed step")follow.wake={...follow.wake!,reason:"Different commitment"};
    if(conflict==="linked")review.linkedViews=["another"];
    if(conflict==="risk")follow.riskReview={product:"BTC"} as Work["riskReview"];
    if(conflict==="anchor")review.anchors=["unrelated"];
    if(conflict==="withdrawn")m.views[0].withdrawn=due-1000;
    await marketWakes({save:vi.fn()} as never,{} as never)(m,due+1000);
    expect([review.state,follow.state],conflict).toEqual(["ready","ready"]);
    expect(follow.alsoTriggered,conflict).toBeUndefined();
  }
});

it("restores both due timers on an interrupted save and then admits only one decision",async()=>{
  const {m,due,follow,review}=pairedReviewTimers();
  const count=m.receipts.length;
  const save=vi.fn().mockImplementationOnce(()=>{throw Error("interrupted");});
  const wake=marketWakes({save} as never,{} as never);
  await expect(wake(m,due)).rejects.toThrow("interrupted");
  expect(m.receipts).toHaveLength(count);
  expect([review,follow].every(w=>w.state==="waiting" && !w.wakeCause && !w.finished && !w.alsoTriggered)).toBe(true);
  await wake(m,due+1000);
  expect([review.state,follow.state]).toEqual(["done","ready"]);
  expect(follow.alsoTriggered?.map(t=>t.work)).toEqual([review.id]);
  expect(m.receipts.filter(r=>r.status==="reused")).toHaveLength(1);
});

it("batches compatible triggers, preserves unrelated questions and never releases a repair dependency",async()=>{
  const m=active(),ledger={artifact:vi.fn(()=>"e"),save:vi.fn()};
  m.topics=["A","B","C"].map(id=>watchTopic(id));
  m.work=["A","A","B","C"].map((topic,i)=>({...m.work[0],id:String(i),topic,topicVersion:1,state:"waiting",wakeAfter:1800000,
    wake:{kind:"price",product:"BTC",direction:"above",price:45062.8,reason:"收盘"},wakeScope:m.revisions[0].profile.market,
    dependency:i===3?"repair":undefined})) as Work[];
  const hit={product:"BTC",version:"1",close_at:2700,available_at:2701,observed:45062.9,source:"BINANCE"};
  const tool=vi.fn(async()=>[1,2,3].map(()=>({changed:true,hit})));
  const wake=marketWakes(ledger as never,{tool} as never);
  await wake(m,2600000);
  expect(tool).not.toHaveBeenCalled();
  await wake(m,2702000);
  expect(tool).toHaveBeenCalledOnce();
  expect(m.work.map(w=>w.state)).toEqual(["ready","done","ready","waiting"]);
  expect(m.work[0].alsoTriggered?.[0].work).toBe("1");
  m.views.push({id:"v",work:"0"} as never);
  m.knowledge.push({view:"v"} as never);
  reviewRevisions(m,ledger as never,observed());
  reviewRevisions(m,ledger as never,observed());
  expect(m.views[0].corrections?.map(c=>c.effect)).toEqual(["changed"]);
  expect(ledger.artifact).toHaveBeenCalledWith(expect.objectContaining({checks:[
    expect.objectContaining({work:"0",match:false}),expect.objectContaining({work:"1",match:false})]}));
  expect(m.work[0].hit).toMatchObject(hit);
  expect(m.knowledge[0].reviewRequired).toBe("e");
});

it("keeps simultaneous closes separate across subject versions, starting times and evidence scopes",async()=>{
  const m=active(),base=m.work[0];
  m.topics=[watchTopic("subject"),watchTopic("second",2)];
  const hit={product:"BTC",version:"v1",close_at:2700,available_at:2701,observed:42000,source:"BINANCE"};
  m.work=[1,1,2,1,1].map((topicVersion,i)=>({...base,id:String(i),topic:topicVersion===2?"second":"subject",topicVersion,state:"waiting",
    wakeAfter:i===3?1900000:1800000,wakeScope:{...observed().scope,lookback:i===4?60:12},
    wake:{kind:"price",product:"BTC",direction:"above",price:40000+i,reason:"test"}}));
  const host={tool:vi.fn(async()=>m.work.map(()=>({changed:true,hit})))};
  const ledger={save:vi.fn(),artifact:()=>"receipt"};
  const before=structuredClone(m);
  ledger.save.mockImplementationOnce(()=>{throw new Error("interrupted");});
  await expect(marketWakes(ledger as never,host as never)(m,2702000)).rejects.toThrow("interrupted");
  expect(m).toEqual(before);
  host.tool.mockClear();
  await marketWakes(ledger as never,host as never)(m,2702000);
  expect(m.work.map(w=>w.state)).toEqual(["ready","done","ready","ready","ready"]);
  expect(m.work[0].alsoTriggered?.[0].condition?.price).toBe(40001);
  const restored=structuredClone(m);
  await marketWakes(ledger as never,host as never)(restored,2710000);
  expect(host.tool).toHaveBeenCalledOnce();
});

it("keeps tracking, protection and uncertain delivery separate from a saved investment view",()=>{
  const m=active();
  m.scan={revision:1,at:1000,seen:[]};
  m.views.push({id:"v",at:1000,work:"a",risk:{warnings:["POSITION_PROTECTION_UNVERIFIED"]}} as never);
  m.receipts.push({kind:"message",work:"a",action:"Telegram",ref:"v",status:"unknown"} as never);
  expect(operationStatus(m,2000)).toMatchObject({tracking:"持续巡查中",protection:"持仓保护待核实",delivery:"送达未知",unknown:1});
  expect(operationStatus(m,1_000_000).tracking).toBe("巡查已延迟");
  m.status="paused";
  m.receipts.push({kind:"message",work:"a",action:"Telegram",ref:"v",status:"sent"} as never);
  expect(operationStatus(m)).toMatchObject({tracking:"已暂停",unknown:0,delivery:"已送达 Telegram"});
});

it("isolates official news incidents, ignores old runs and provider outages, then needs a verified new result",async()=>{
  const book:HostIssues={id:"repairs",domain:"host",owner:1,recent:[],work:[],receipts:[]};
  const portfolio=active();
  const artifacts=new Map<string,unknown>();
  const ledger={all:()=>[portfolio],save:vi.fn(),read:(key:string)=>artifacts.get(key),
    artifact:(value:unknown)=>{const key="proof-"+artifacts.size;artifacts.set(key,value);return key;}};
  const failed=(id:number,error_code="PROFESSIONAL_SCHEMA_MISMATCH")=>({id:String(id),state:"FAILED",labels:false,
    finished_at:new Date(id*1000).toISOString(),error_code,verified:false});
  const read=(jobs:ReturnType<typeof failed>[])=>observePublications(ledger as never,book,{jobs,agent:"lead",as_of:book.publicationsFrom?14:10});
  read([failed(9),failed(8)]);
  read([failed(12,"PROFESSIONAL_PROVIDER_HTTP_503"),failed(11,"PROFESSIONAL_PROVIDER_HTTP_503")]);
  read([failed(14),{...failed(13),labels:true}]);
  expect(book.work).toHaveLength(0);
  const jobs=[failed(15),failed(14)];
  const review=(items:typeof jobs)=>observePublications(ledger as never,book,{jobs:items,agent:"lead",as_of:20});
  review(jobs);review(jobs);
  expect(book.work).toHaveLength(1);
  const incident=book.work[0];
  expect(incident.repair).toBeUndefined();
  expect(incident.publicationCheck).toMatchObject({phase:"discovery",candidate:{status:"pending",refs:["14","15"]}});
  const native=vi.fn(async(request:NativeRequest)=>{
    const {phase,proof}=incident.publicationCheck!;
    const decision=phase==="discovery"?"report":phase==="coordination"?"request":"verified";
    return {job:{botId:request.executor,status:"done"},text:JSON.stringify({decision,basis:"Checked receipt",proof})};
  });
  const host={native,newsLead:()=>"lead",repairHost:()=>({team:()=>({chief:"chief"})})};
  const advance=()=>continuePublication(host as never,ledger as never,book,incident);
  await advance();
  expect(incident.repair).toBeUndefined();
  expect(incident.publicationCheck?.phase).toBe("coordination");
  await advance();
  const change=incident.repair!;
  expect(change.status).toBe("pending");
  expect(change.refs.slice(0,2)).toEqual(["14","15"]);
  change.task={chief:"chief",agent:"engineer",thread:"thread",sendId:"send",submitted:15500};
  change.status="restored";change.followup={state:"pending"};incident.finished=16000;
  review([{...failed(17),state:"COMPLETED"}]);
  expect(change.followup.state).toBe("pending");
  const valid={...failed(18),state:"COMPLETED",verified:true,digest_id:"d",created_at:new Date(15000).toISOString()};
  review([valid]);
  expect(change.followup.state).toBe("pending");
  review([{...valid,created_at:new Date(17000).toISOString()} as typeof jobs[number]]);
  expect(change.followup).toEqual({state:"pending",view:"18",delivery:"published",digest:"d"});
  portfolio.work[0].scanEvents=[{kind:"news",source:"情报负责人",ref:"other"} as never];
  review([]);
  expect(change.followup.delivery).toBe("published");
  portfolio.work[0].scanEvents[0].ref="d";
  review([]);review([]);
  expect(change.followup.delivery).toBe("received");
  expect(change.followup.state).toBe("pending");
  expect(incident.publicationCheck?.phase).toBe("verify");
  expect(book.receipts.filter(r=>r.kind==="event" && r.status==="received")).toHaveLength(1);
  await advance();await advance();
  expect(native.mock.calls.map(([request])=>request.executor)).toEqual(["lead","chief","lead"]);
  expect(change.followup.state).toBe("completed");
  expect(book.receipts.filter(r=>r.status==="reflection_available").map(r=>r.ref))
    .toEqual(["engineering","coordination","intelligence"].map(role=>"business/"+role+"/"+incident.id));
});

it("shares one decision for repeated native failures without opening an investment mandate or replaying work",async()=>{
  const book:HostIssues={id:"repairs",domain:"host",owner:1,recent:[],work:[],receipts:[]};
  const ledger={hostIssues:()=>book,all:()=>[],save:vi.fn(),artifact:vi.fn(()=>"e")};
  const resume=vi.fn(async()=>{}),notice=vi.fn(()=>({status:"sent",message:1})),native=vi.fn();
  const host={available:()=>true,hostRecovery:{inspect:()=>"ready",resume},native,repairHost:()=>({notice})};
  const service=createRepairs(ledger as never,host as never,vi.fn(),()=>1);
  const event={agent:"agent",thread:"thread",fault:"process_start" as const,at:1,request:"ask"};
  expect(service.hostIncident(event)).toBe(false);
  expect(service.hostIncident({...event,at:2})).toBe(true);
  const [change]=service.hostChanges();
  expect(change.incident?.count).toBe(2);expect(change.refs).toHaveLength(2);
  expect(notice).toHaveBeenCalledOnce();expect(native).not.toHaveBeenCalled();
  expect(()=>service.hostDecision(change.id,"approve","web-old","changed")).toThrow(/范围/);
  expect(change.status).toBe("pending");
  expect(native).not.toHaveBeenCalled();
  service.hostDecision(change.id,"defer","web");
  expect(service.hostIncident({...event,at:3})).toBe(true);
  expect(service.hostChanges()).toHaveLength(1);expect(notice).toHaveBeenCalledOnce();
  expect(change.status).toBe("deferred");expect(resume).not.toHaveBeenCalled();
  change.status="restored";change.notification={status:"sent"};
  service.tick();service.tick();
  const restart=createRepairs(ledger as never,host as never,vi.fn(),()=>1);
  restart.tick();
  expect(resume).toHaveBeenCalledOnce();expect(native).not.toHaveBeenCalled();
});

it("restores provider backoff, admits only one probe and separates business and delivery outcomes",()=>{
  expect([new SyntaxError(),{cause:{code:"ENOTFOUND"}},{name:"TimeoutError"},new Error("5s")].map(professionalFailure))
    .toEqual(["protocol","dns","timeout","unknown"].map(s=>"professional_provider_"+s));
  let now=10;
  const model={instanceId:"i",model:"m"},breaker=createInferenceBreaker({now:()=>now,failureThreshold:1});
  breaker.restore([{kind:"model",model,at:9,status:"http_503",retry:{after:20,failures:4,trippedAt:9}}] as never);
  expect(breaker.canAttempt(model).allowed).toBe(false);
  now=20;
  expect(breaker.canAttempt(model).allowed).toBe(true);
  expect(breaker.canAttempt(model).allowed).toBe(false);
  expect(breaker.recordFailure(model,"http_503").shouldNotify).toBe(false);
  breaker.recordSuccess(model);
  expect(breaker.isTripped(model)).toBe(false);
  const m=active(),task={parent:"a"} as Work;
  expect(repairOutcome(m,task,{} as never)?.state).toBe("pending");
  m.views.push({id:"v",work:"a"} as never);
  m.receipts.push({work:"a",kind:"message",ref:"v",status:"unknown"} as never);
  expect(repairOutcome(m,task,{} as never)).toMatchObject({state:"completed",delivery:"unknown"});
});

it("compares waiting only with the same model, effort, data coverage and window",()=>{
  const m=active(),w=m.work[0],model={instanceId:"remote",model:"original",variant:"high"};
  w.override=model;
  for(let i=0;i<4;i++){
    const id="work"+i;
    m.work.push({...w,id,state:"done"});
    m.views.push({id:"v"+i,work:id,at:i+1,action:"wait",claim:"本次证据 "+i,uses:[{}],
      next:{kind:"scan",reason:"新证据"},outcome:i===0?{status:"MARKET_ONLY"}:undefined} as never);
    m.receipts.push({work:id,kind:"model",at:i,id:"r"+i,action:"负责人判断",status:"received",source:"api",model});
  }
  expect(efficiencyAdvice(m,w)?.note).toContain("Repeated waits");
  expect(efficiency([m]).unchanged).toBe(0);
  for(const override of [{...model,instanceId:"second"},{...model,model:"other"},{...model,variant:"low"}])
    expect(efficiencyAdvice(m,{...w,override})).toBeUndefined();
  expect(efficiencyAdvice(m,{...w,context:{...w.context!,lookback:24}})).toBeUndefined();
  expect(efficiencyAdvice(m,{...w,context:{...w.context!,include:["bars","news"]}})).toBeUndefined();
  m.receipts.at(-1)!.actualModel="different";
  expect(efficiencyAdvice(m,w)).toBeUndefined();
});

it("keeps inconclusive judgments separate from topic edits and notices persistent gaps after a signal matures",()=>{
  const m=active(),w=m.work[0],model={instanceId:"remote",model:"original"};
  w.override=model;
  for(let i=0;i<4;i++){
    const id="work"+i;
    m.work.push({...w,id,state:"done"});
    m.views.push({id:"v"+i,work:id,at:i+1,action:i===0?"wait":"unresolved",uses:[{}],
      next:{kind:"scan",reason:"待核对资金方向"}} as never);
    m.receipts.push({work:id,kind:"model",at:i,id:"r"+i,action:"负责人判断",status:"received",source:"api",model});
  }
  m.topicHistory=m.views.map(v=>({work:v.work} as never));
  expect(efficiency([m])).toMatchObject({inconclusive:3,waits:1,progress:0,completed:0,unresolved:0});
  expect(efficiencyAdvice(m,w)).toBeUndefined();
  m.views[1].signalReview={status:"observed"} as never;
  const advice=efficiencyAdvice(m,w);
  expect(advice?.note).toContain("Repeated waits");
  expect(advice?.current).toMatchObject({inconclusive:2,progress:0,results:0});
  expect(advice?.prior.reviewed).toBe(1);
  m.views[1].outcome={status:"MARKET_ONLY"} as never;
  expect(efficiencyAdvice(m,w)?.prior.reviewed).toBe(1);
});

it("does not transfer efficiency across owners or count a failed partial response as a saving",()=>{
  const m=active(),model={model:"configured",instanceId:"one"};
  m.work[0].state="done";
  m.receipts.push({kind:"model",id:"1",at:1,work:"a",action:"负责人判断",trigger:"scan",source:"api",model,
    actualModel:"reported",status:"received",usage:{input:210,output:40,cachedInput:15}});
  const other=structuredClone(m);
  other.id="other";other.revisions[0].profile.agent="successor";
  Object.assign(other.receipts[0],{status:"unknown",usageStatus:"partial"});
  const results=efficiency([m,other]);
  expect(results.comparisons).toHaveLength(2);
  expect(results.groups).toMatchObject([{model:"configured",actualModel:"reported",failures:1,requests:2,cached:null}]);
  expect(results.net).toBeNull();
  expect(results.measuredWorks).toBe(1);
});

it("counts waiting and unknown usage without fabricating a solved problem or savings",()=>{
  const m=active();m.work[0].state="done";
  m.views.push({work:"a",action:"wait",uses:[{}],next:{kind:"bar",reason:"核对后续"}} as never);
  m.receipts.push({kind:"model",id:"1",work:"a",status:"received",usage:{input:100,cachedInput:25,output:5}} as never);
  expect(efficiency([m])).toMatchObject({net:80,completed:0,perResult:null,waits:1});
  m.views[0].id="v";m.work[0].question="main";
  m.questions=["main","sub","unsubstantiated"].map(id=>({id,answer:"v",event:"review",text:"原假设",at:1,
    state:"answered",reason:"已对照原始数据",refs:id==="unsubstantiated"?[]:["bars"]}));
  expect(efficiency([m])).toMatchObject({completed:1,waits:1,perResult:80});
  m.receipts.push({kind:"model",id:"2",work:"a",status:"unknown"} as never);
  expect(efficiency([m])).toMatchObject({net:null,failures:1,perJudgment:null,median:null,measuredWorks:0,sampleWorks:1});
  m.work.push({...m.work[0],id:"b"},{...m.work[0],id:"c"},{...m.work[0],id:"pending",state:"running"});
  for(const [work,input,cachedInput] of [["b",25,0],["c",12,undefined],["pending",1,0]] as const){
    m.receipts.push({kind:"model",id:work,work,status:"received",usage:{input,cachedInput,output:5}} as never);
  }
  expect(efficiency([m])).toMatchObject({net:null,reported:4,cacheReports:3,median:30,measuredWorks:1,sampleWorks:3});
});

it("retains the entire monitor span and checks origin, time, account and pool before advertising it",()=>{
  const w=active().work[0],base={...observed(),id:"main"};
  w.hit={product:"BTC"} as Work["hit"];
  w.wakeScope={...base.scope,interval:180,lookback:170};
  expect(evidenceAccess(w,base,[],[],[])).toMatchObject({supplement:{interval:180,lookback:170}});
  const short={...observed(),origin:base.id,scope:{...w.wakeScope,lookback:12}};
  expect(wakeWindow(w,base,short)).toBe(false);
  w.wakeScope=short.scope;
  expect(wakeWindow(w,base,short)).toBe(true);
  expect(sameCutoff(base,{...short,as_of:base.as_of+1})).toBe(false);
  expect(sameCutoff(base,{...short,scope:{...short.scope,pool:"another"}})).toBe(false);
  expect(sameCutoff(base,{...short,origin:"another"})).toBe(false);
  expect(sameCutoff(base,{...short,portfolio:{...short.portfolio,accounts:[]}})).toBe(false);
  const different=structuredClone(short);
  different.portfolio.accounts[0].id=2;
  expect(sameCutoff(base,different)).toBe(false);
});

it("deduplicates investigations by evidence and retains the cost of a later cancelled block",()=>{
  const m=active(),w=m.work[0];
  Object.assign(w,{state:"blocked",question:"q",problem:"review",snapshot:"s1"});
  m.receipts.push({at:1,id:"b",kind:"event",work:w.id,status:"blocked",action:"review"});
  const check=attendStall(m,61000,0)!;
  expect(check).toMatchObject({trigger:"attention",observationOnly:true});
  check.state="done";
  expect(attendStall(m,62000,0)).toBeUndefined();
  w.evidence=["s2"];
  expect(attendStall(m,63000,0)).toBeDefined();
  w.state="cancelled";
  for(const [n,work] of [w,w,check,check].entries())m.receipts.push({id:"m"+n,kind:"model",work:work.id,
    at:10+n,elapsedMs:2,request:"r"+n,source:"api",action:n%2?"负责人自纠 1/2":"负责人判断",status:"received",usage:{input:20,output:n}});
  m.receipts.push({...m.receipts.at(-1)!,id:"duplicate"});
  const result=accounting([m],0,16);
  expect(result).toMatchObject({works:2,blocked:1,judged:0,corrections:2,perJudgment:null,
    overlapUnion:{requests:3,tokens:66},total:{requests:4,tokens:86},byProblem:[{id:"q",tokens:86,blocked:1}]});
  expect(accounting([m],12,15).total.requests).toBe(3);
  expect(accounting([m],15,16).total.requests).toBe(1);
});

it("merges only compatible frozen column reads, preserving metadata and individual coverage",async()=>{
  const m=active(),parent=m.work[0],obs={...observed(),id:"frozen"};
  const first={...parent,id:"c",parent:parent.id,snapshot:"key"},second={...first,id:"v"};
  const job:FieldJob={kind:"fields",product:"BTC",fields:["c"],group:"bars",aggregate:"rows",limit:20,offset:0,order:"asc"};
  const other={...job,fields:["v"]};
  const key=fieldKey(m,parent,first,job);
  expect(fieldKey(m,parent,second,other)).toBe(key);
  for(const change of [{offset:1},{order:"desc"},{source:"other"},{sourceMode:"later"},{provider:"B"},{aggregate:"sum"}] as const)
    expect(fieldKey(m,parent,first,{...job,...change})).not.toBe(key);
  expect(fieldKey(m,parent,{...first,snapshot:"other"},job)).not.toBe(key);
  expect(fieldKey(m,parent,{...first,revision:1},job)).toBeUndefined();
  const raw={product:{id:"BTC"},as_of:obs.as_of,interval:900,snapshot:obs.id,units:{time:"UTC seconds"},
    status:"AVAILABLE",aggregate:"rows",group:"bars",fields:["c","v"],missing:{c:0,v:0},
    rows:[{source:"venue",t:1800,available_at:2800,close_at:2700,c:123,v:2}]};
  const read=vi.fn(async()=>raw);
  const batch=fieldBatches();
  const run=(work:Work,input:FieldJob)=>batch(key,{work,job:input},read,(_,query,data)=>projectFields(data,obs,query));
  const [price,volume]=await Promise.all([run(first,job),run(second,other)]);
  expect(read).toHaveBeenCalledExactlyOnceWith(first,{...job,fields:["c","v"]});
  expect(price).toEqual({...raw,fields:["c"],missing:{c:0},rows:[{source:"venue",t:1800,available_at:2800,close_at:2700,c:123}]});
  expect(volume).toMatchObject({fields:["v"],missing:{v:0},units:raw.units});
  expect(projectFields({...raw,missing:{c:0,v:1}},obs,job)).toBeUndefined();
  expect(projectFields({...raw,snapshot:"future"},obs,job)).toBeUndefined();
});

it("freezes the read capability per exercise without changing normal research or execution tools",async()=>{
  const {drillTools,drillCanRead}=await import("./drill-session.ts");
  const {researchTools}=await import("./reasoning.ts");
  const original=JSON.stringify(researchTools);
  const a=drillTools("hide_fields"),b=drillTools("observe");
  expect(a.some(t=>t.name==="fields")).toBe(false);
  expect(b.some(t=>t.name==="fields")).toBe(true);
  expect(drillCanRead(a,"fields")).toBe(false);
  for(const tool of ["program","delegate","execute","propose","notify","cli","live","repair","nautilus_sim"]){
    expect(drillCanRead(b,tool)).toBe(false);
  }
  expect(JSON.stringify(researchTools)).toBe(original);
  expect(drillTools("hide_fields")).toEqual(a);
});

it("offers only existing market references that a patrol can link, keeping timers and old topics intact",()=>{
  const m=active(),w=m.work[0],obs=observed();
  const price={kind:"price",product:"BTC",direction:"above",price:45000,reason:"Review"} as const;
  const prior:Work={...w,id:"old",state:"waiting",wake:price,wakeScope:scope,topic:"t",topicVersion:1,question:"old-q"};
  const timer:Work={...w,id:"timer",state:"waiting",trigger:"review",observationOnly:true,
    wake:{kind:"time",reason:"Scheduled review",at:Date.now()+60000}};
  m.topics=[{id:"t",asset:"CRYPTO/BTC",status:"active",question:"Trend?",version:2,questionId:"q",reason:"Check",
    updated:1,work:"a",refs:[]}];
  m.questions=[{id:"q",event:"topic:t",text:"Trend?",at:1}];
  const current:Work={...prior,id:"current",topicVersion:2,question:"q"};
  m.work.push(prior,timer,{...timer,id:"second",trigger:undefined,wakeScope:scope});
  expect(monitorAccess(m,w,obs).nextRefs).toEqual([]);
  m.work.push(current,{...current,id:"read-only",observationOnly:true},
    {...current,id:"expired",wake:{...price,deadline:1}},{...current,id:"busy",dependency:"other"});
  expect(monitorAccess(m,w,obs).nextRefs).toEqual(["current"]);
  expect(monitorAccess(m,{...w,observationOnly:true},obs).nextRefs).toEqual(["read-only"]);
  for(const patch of [{once:true},{revisit:true},{scenario:{reserve:1}},
    {riskReview:{product:"BTC"} as NonNullable<Work["riskReview"]>},{topic:"other"}])
    expect(monitorAccess(m,{...w,...patch},obs).nextRefs).toEqual([]);
  const plan=parseAction(JSON.stringify({kind:"report",action:"wait",claim:"等待",
    next:{kind:"monitor",ref:"current",reason:"Recheck"}}));
  if(plan.kind!=="report")throw Error("Expected report");
  const watch=prepareMonitors(m,w,plan,obs);
  expect(watch.next.kind).toBe("price");
  m.questions[0].disposition="Answered";
  expect(monitorAccess(m,w,obs).nextRefs).toEqual([]);
  expect(()=>watch.validate(Date.now())).toThrow(expect.objectContaining({field:"next.ref"}));
  expect(m.work.slice(1).every(row=>row.state==="waiting" && !row.linkedViews)).toBe(true);
});

it("offers edit IDs independently of reuse and preserves read-only and nested risk obligations",()=>{
  const m=active(),w=m.work[0],obs=observed();
  const open:Work={...w,id:"open",state:"waiting",wakeScope:scope,
    wake:{kind:"price",direction:"above",product:"BTC",price:45000,reason:"Check"}};
  const review={...open,id:"review",observationOnly:true};
  const linked={...open,id:"linked"};
  m.work.push(open,review,linked,{...w,id:"risk",parent:"linked",trigger:"risk",state:"ready"},
    {...open,id:"timer",wake:{kind:"time",at:Date.now()+60000,reason:"Check later"}});
  expect(monitorAccess(m,w,obs)).toEqual({editIds:["open","timer"],nextRefs:["open","linked"]});
  expect(monitorAccess(m,{...w,observationOnly:true},obs)).toEqual({editIds:["review"],nextRefs:["review"]});
  expect(monitorAccess(m,{...w,once:true},obs)).toEqual({editIds:[],nextRefs:[]});
  for(const id of ["review","linked"]){
    const report=parseAction(JSON.stringify({kind:"report",action:"wait",claim:"继续观察",
      monitors:[{id,cancel:true}],next:{kind:"scan",reason:"Watch for new evidence"}}));
    if(report.kind!=="report")throw Error("Expected report");
    expect(()=>prepareMonitors(m,w,report,obs)).toThrow(expect.objectContaining({field:"monitors[0].id",code:"denied"}));
  }
  expect(review.state).toBe("waiting");
  expect(linked.state).toBe("waiting");
});

it("presents scheduled review times in the accepted report format without rewriting the clock",()=>{
  const m=active(),w=m.work[0],obs=observed(),at=Date.now()+60000;
  const timer={kind:"time" as const,at,reason:"Reassess"};
  m.topics=[{id:"t",asset:"CRYPTO/BTC",status:"waiting",question:"Trend?",reason:"Check",reviewAt:at,
    updated:1,work:"prior",refs:[]}];
  m.work.push({...w,id:"timer",state:"waiting",wake:timer,trigger:"review",observationOnly:true});
  m.views.push({id:"v",work:"prior",at:1,revision:3,action:"wait",claim:"等待",counter:"",change:"",
    invalidation:"",uses:[],next:timer});
  const ctx=workContext(m,w,obs),iso=new Date(at).toISOString();
  expect(ctx.topics?.[0].reviewAt).toBe(iso);
  expect(ctx.monitors[0].condition?.at).toBe(iso);
  expect(ctx.prior?.next?.at).toBe(iso);
  const report=parseAction(JSON.stringify({kind:"report",action:"wait",claim:"等待",topics:ctx.topics,
    next:ctx.monitors[0].condition}));
  expect(report).toMatchObject({topics:[{reviewAt:at}],next:{kind:"time",at}});
  expect(m.topics[0].reviewAt).toBe(at);
  expect(timer.at).toBe(at);
});

it("checks the original and effective product and period on cancellation, replacement and reuse",()=>{
  const m=active(),w=m.work[0],obs=observed();
  w.requestScope=obs.scope;w.tradeList=["CRYPTO/BTC"];w.tradeListRevision=1;
  const condition={kind:"price",product:"BTC",direction:"above",price:45000,reason:"Review"} as const;
  const old:Work={...w,id:"prior",wake:condition,state:"waiting",wakeScope:obs.scope};
  const plan=parseAction(JSON.stringify({kind:"report",action:"hold",claim:"持仓复核",next:{kind:"scan",reason:"events"}}));
  if(plan.kind!=="report")throw Error("Expected report");
  const check=(watch:Work,source=w)=>{
    m.work=[source,watch];
    expect(monitorAccess(m,source,obs).nextRefs).toEqual([]);
    const cancel=()=>prepareMonitors(m,source,{...plan,monitors:[{id:watch.id,cancel:true}]},obs);
    const replace=()=>prepareMonitors(m,source,{...plan,monitors:[{id:watch.id,condition:{...condition,at:undefined,deadline:undefined}}]},obs);
    const reuse=()=>prepareMonitors(m,source,{...plan,next:{kind:"monitor",ref:watch.id,reason:"Review"}},obs);
    for(const operation of [cancel,replace,reuse])expect(operation).toThrow(expect.objectContaining({code:"denied"}));
    expect(watch.state).toBe("waiting");
  };
  check({...old,wake:{...condition,product:"ETH"},wakeScope:{...obs.scope,products:["ETH"]}});
  check({...old,wakeScope:{...obs.scope,products:["BTC","ETH"]}});
  check({...old,wake:{...condition,product:"ETH"}});
  check({...old,wakeScope:{...obs.scope,pool:"other"}});
  check({...old,wakeScope:{...obs.scope,interval:180}});
  check({...old,wake:{...condition,interval:180}});
  check({...old,observationOnly:true});
  check({...old,tradeListRevision:2});
  check({...old,tradeList:["CRYPTO/ETH"]});
  check({...old,targetMarkets:["US_EQUITY"]});
  check(old,{...w,tradeList:["CRYPTO/ETH"]});
  check(old,{...w,targetMarkets:["US_EQUITY"]});
  check(old,{...w,requestScope:{...obs.scope,products:["ETH"]}});
  m.work=[w,old];
  prepareMonitors(m,w,{...plan,monitors:[{id:old.id,cancel:true}]},obs)("view",1);
  expect(old.state).toBe("cancelled");
});

it("keeps an out-of-scope watch on implicit question or topic cancellation, including a late sibling",()=>{
  const m=active(),w=m.work[0],obs=observed();
  w.question="q";w.requestScope=obs.scope;
  m.questions.push({id:"q",event:"topic:t",text:"Trend?",at:1});
  m.topics=[{id:"t",asset:"CRYPTO/BTC",status:"active",question:"Trend?",questionId:"q",work:"old",updated:1,refs:[],reason:"test"}];
  const watch:Work={...w,id:"other",state:"waiting",question:"q",topic:"t",wakeScope:{...obs.scope,products:["ETH"]},
    wake:{kind:"price",product:"ETH",direction:"above",price:2000,reason:"watch"}};
  const plan=parseAction(JSON.stringify({kind:"report",action:"hold",claim:"已核对",disposition:"Complete",next:{kind:"scan",reason:"events"}}));
  if(plan.kind!=="report")throw Error("Expected report");
  const late=preparePlan(m,w,plan,new Set(),obs);
  m.work.push(watch);
  expect(()=>preparePlan(m,w,plan,new Set(),obs)).toThrow(expect.objectContaining({code:"denied"}));
  expect(()=>preparePlan(m,w,{...plan,disposition:undefined,topics:[{...m.topics![0],status:"paused",
    refs:["capital"],reviewAt:undefined}]},new Set(["capital"]),obs)).toThrow(expect.objectContaining({code:"denied"}));
  late("review");
  expect(watch.state).toBe("waiting");
  expect(m.questions[0].disposition).toBeUndefined();
});

it("opens a distinct linked question on a changed hypothesis and never arms a disposed question",()=>{
  const m=active(),w=m.work[0],obs=observed();
  const original={id:"q",text:"Trend?",event:"topic:t",at:1};
  m.questions=[original];
  const topic={id:"t",asset:"CRYPTO/BTC",status:"active" as const,question:"Trend?",questionId:"q",updated:1,version:1,
    reason:"Review",hypothesis:"Prices rise",work:"old",refs:[]};
  m.topics=[topic];w.topic="t";
  const plan=parseAction(JSON.stringify({kind:"report",action:"hold",claim:"复核",
    next:{kind:"bar",reason:"Check another close"},topics:[{...topic,hypothesis:"Prices fall",revision:"changed",question:"Reversal?"}]}));
  if(plan.kind!=="report")throw Error("Expected report");
  const old={...w,id:"old",question:"q",topicVersion:1,state:"waiting" as const,
    trigger:"review",wake:{kind:"time" as const,at:Date.now()+60000,reason:"Original check"}};
  m.work.push(old);
  const apply=preparePlan(m,w,plan,new Set(),obs);
  const watch=prepareMonitors(m,w,plan,obs,[],apply);
  apply("review");watch("review",1);
  expect(original).toEqual({id:"q",text:"Trend?",event:"topic:t",at:1});
  const newId=m.topics[0].questionId;
  expect(newId).not.toBe(original.id);
  expect(m.questions[1]).toMatchObject({id:newId,text:"Reversal?",refs:["q"]});
  expect(m.work.at(-1)).toMatchObject({topic:"t",topicVersion:2,question:newId});
  expect(old.state).toBe("waiting");
  const progress=preparePlan(m,w,{...plan,topics:[{...plan.topics[0],revision:"progress"}]},new Set(),obs);
  progress("progress");
  expect(m.topics[0].questionId).toBe(newId);
  expect(m.questions[1].refs).toContain(original.id);
  const closing=preparePlan(m,w,{...plan,topics:[],changes:[{question_id:newId!,state:"answered",reason:"done",refs:[]}]},new Set([newId!]),obs);
  expect(()=>prepareMonitors(m,w,{...plan,topics:[]},obs,[],closing)).toThrow(/question/i);
  m.questions[1].disposition="Complete";
  expect(()=>prepareMonitors(m,w,{...plan,topics:[]},obs)).toThrow(/question/i);
  expect(()=>prepareMonitors(m,w,{...plan,topics:[],next:{kind:"monitor",ref:m.work.at(-1)!.id,reason:"Review"}},obs))
    .toThrow(/question/i);
});

it("shares only equivalent confirmed hits across different start times and deadlines, retaining every proof",async()=>{
  const m=active(),scope=observed().scope;
  m.topics=[watchTopic("t",1,"q"),watchTopic("second",2,"q")];
  const base:Work={...m.work[0],state:"waiting",question:"q",topic:"t",topicVersion:1,wakeScope:scope,
    wakeAfter:1800000,wake:{kind:"price",product:"BTC",direction:"above",price:40000,reason:"Review",deadline:2800000}};
  const hit={product:"BTC",version:"v1",close_at:2700,available_at:2701,observed:42000,source:"BINANCE"};
  m.work=[{}, {wakeAfter:1900000,wake:{...base.wake!,deadline:2900000}}, {trigger:"risk"},
    {riskReview:{product:"BTC"}}, {wakeScope:{...scope,lookback:60}}, {anchors:["other"]}, {topic:"second",topicVersion:2},
    {observationOnly:true}, {}, {wakeAfter:1910000,wake:{...base.wake!,price:40100}}, {tradeListRevision:1},
    {trigger:"research"}, {wakeAfter:1920000}, {wakeAfter:1930000}].map((patch,i)=>({...base,...patch,id:String(i)} as Work));
  m.work[1].original="secondary";m.work[1].linkedViews=["third"];
  const tool=vi.fn(async()=>m.work.map((_,i)=>({changed:true,hit:{...hit,...(i===8?{version:"v2"}:
    i===12?{observed:44000}:i===13?{source:"other"}:{})}})));
  let n=0;
  await marketWakes({artifact:()=>"e"+(++n),save:vi.fn()} as never,{tool} as never)(m,2702000);
  expect(m.work.filter(w=>w.state==="done").map(w=>w.id)).toEqual(["1"]);
  expect(m.work[0].alsoTriggered).toMatchObject([{work:"1",condition:{deadline:2900000},hit:{evidence:"e2"}}]);
  expect(m.work[0]).toMatchObject({wakeAfter:1800000,wake:{deadline:2800000},hit:{evidence:"e1"}});
  expect(m.work[1]).toMatchObject({wakeAfter:1900000,wake:{deadline:2900000},hit:{evidence:"e2"}});
  expect(m.work[0].linkedViews).toEqual(["secondary","third"]);
  expect(m.receipts.some(row=>row.work==="1" && row.result==="e2" && row.ref==="0")).toBe(true);
});

it("revalidates the projected monitor set at application after a delayed risk assessment",()=>{
  const m=active(),w=m.work[0],obs=observed();
  const price={kind:"price",product:"BTC",direction:"above",price:45000,reason:"Watch"} as const;
  const plan=parseAction(JSON.stringify({kind:"report",action:"wait",claim:"等待",next:price}));
  if(plan.kind!=="report")throw Error("Expected report");
  const watch=prepareMonitors(m,w,plan,obs);
  watch.validate(2_701_000);
  for(let i=0;i<3;i++)m.work.push({...w,id:"prior"+i,state:"waiting",wakeScope:obs.scope,wake:{...price,price:41000+i*1000}});
  expect(()=>watch("v",2_701_000)).toThrow(/cap/);
  expect(m.work).toHaveLength(4);
});

it("rejects a stale registration or reference after the topic, products or active question change",()=>{
  const m=active(),w=m.work[0],obs=observed();
  w.topic="topic";w.requestScope=obs.scope;
  m.questions=[{id:"q",event:"topic:topic",text:"Trend?",at:1}];
  m.topics=[{id:w.topic,asset:"CRYPTO/BTC",question:"Trend?",version:1,questionId:"q",status:"active",work:"old",
    updated:1,reason:"Check",refs:[]}];
  const report=parseAction(JSON.stringify({kind:"report",action:"hold",claim:"复核",
    next:{kind:"price",direction:"above",product:"BTC",price:100,reason:"test"}}));
  if(report.kind!=="report")throw Error("Expected report");
  const watch=prepareMonitors(m,w,report,obs);
  watch.validate(2_701_000);
  w.tradeList=["CRYPTO/ETH"];
  expect(()=>watch("v",2_701_000)).toThrow(/scope|mandate/i);
  delete w.tradeList;
  m.topics[0].status="closed";
  expect(()=>watch("v",2_701_000)).toThrow(/topic/i);
  m.topics[0].status="active";
  m.topics[0].version=2;
  expect(()=>watch("v",2_701_000)).toThrow(/topic/i);
  m.topics[0].version=1;
  const edit={...report,topics:[{...m.topics[0],revision:"progress" as const,reviewAt:undefined}]};
  const apply=preparePlan(m,w,edit,new Set(),obs);
  m.questions[0].disposition="Owner answered";
  apply("v");
  expect(m.questions).toHaveLength(1);
  expect(m.questions[0].disposition).toBe("Owner answered");
  expect(m.work).toHaveLength(1);
});

it("uses the actual remaining monitor count when a projected closure is deferred",()=>{
  const m=active(),w=m.work[0],obs=observed();
  const price={kind:"price" as const,product:"BTC",direction:"above" as const,price:45000,reason:"Check"};
  m.questions.push({id:"q",event:"topic:q",text:"Check",at:1});
  for(let i=0;i<3;i++)m.work.push({...w,id:"old"+i,state:"waiting",question:i===0?"q":undefined,
    wakeScope:obs.scope,wake:{...price,price:40000+i*1000}});
  const plan=parseAction(JSON.stringify({kind:"report",action:"wait",claim:"等待",next:price,
    changes:[{question_id:"q",state:"answered",reason:"Complete"}]}));
  if(plan.kind!=="report")throw Error("Expected report");
  const apply=preparePlan(m,w,plan,new Set(["q"]),obs);
  const watch=prepareMonitors(m,w,plan,obs,[],apply);
  watch.validate(2_701_000);
  m.work.push({...m.work[1],id:"late",wakeScope:{...scope,products:["ETH"]}});
  apply("v");
  expect(m.questions[0].disposition).toBeUndefined();
  expect(()=>watch("v",2_701_000)).toThrow(/cap/);
  expect(m.work.filter(x=>x.state==="waiting")).toHaveLength(4);
});

it("does not revert a concurrent answer or cancel a pending independent risk review",()=>{
  for(const state of ["waiting","investigating","answered","abandoned"]){
    const m=active(),w=m.work[0],obs=observed();
    m.questions.push({id:"q",event:"review:q",text:"Check",at:1});
    const plan=parseAction(JSON.stringify({kind:"report",action:"hold",claim:"复核",next:{kind:"scan",reason:"Check"},
      changes:[{question_id:"q",state,reason:"Updated"}]}));
    if(plan.kind!=="report")throw Error("Expected report");
    const prepare=()=>preparePlan(m,w,plan,new Set(["q"]),obs);
    const apply=prepare();
    const original={...m.questions[0]};
    const newer={...original,state:"answered" as const,disposition:"Independent resolution",answer:"other"};
    m.questions[0]={...newer};
    apply("v");
    expect(m.questions[0]).toEqual(newer);
    m.questions[0]=original;
    const after=prepare();
    const risk:Work={...w,id:"risk",event:"risk:invalidation",state:"ready",question:"q",
      trigger:"risk",riskReview:{product:"BTC"} as Work["riskReview"]};
    m.work.push(risk);
    expect(prepare).toThrow(expect.objectContaining({code:"denied"}));
    after("v");
    expect(risk.state).toBe("ready");
    expect(m.questions[0].state).toBeUndefined();
    expect(m.questions[0].disposition).toBeUndefined();
  }
});

it("accepts one cancellation shared with a question closure without losing an independent follow-up",()=>{
  const m=active(),w=m.work[0],obs=observed();
  const price={kind:"price" as const,product:"BTC",direction:"above" as const,price:45000,reason:"Check"};
  m.questions.push({id:"q",event:"topic:q",text:"Check",at:1});
  m.work.push({...w,id:"old",state:"waiting",question:"q",wakeScope:obs.scope,wake:{...price,price:40000}});
  const plan=parseAction(JSON.stringify({kind:"report",action:"hold",claim:"复核",next:price,monitors:[{id:"old",cancel:true}],
    changes:[{question_id:"q",state:"answered",reason:"Complete"}]}));
  if(plan.kind!=="report")throw Error("Expected report");
  const apply=preparePlan(m,w,plan,new Set(["q"]),obs);
  const watch=prepareMonitors(m,w,plan,obs,[],apply);
  watch.validate(2_701_000);
  apply("v");
  watch("v",2_701_000);
  expect(m.work[1].state).toBe("cancelled");
  expect(m.work.filter(row=>row.state==="waiting").map(row=>row.wake?.price)).toEqual([45000]);
  expect(m.receipts.filter(r=>r.work==="old" && r.status==="cancelled")).toHaveLength(1);
});

it("never reuses an out-of-scope monitor by submitting its condition again",()=>{
  const m=active(),w=m.work[0],obs=observed();
  const price={kind:"price" as const,product:"BTC",direction:"above" as const,price:45000,reason:"Check"};
  const plan=parseAction(JSON.stringify({kind:"report",action:"hold",claim:"复核",next:price}));
  if(plan.kind!=="report")throw Error("Expected report");
  const existing:Work={...w,id:"prior",state:"waiting",wakeScope:obs.scope,wake:price,wakeAfter:2_701_000,tradeList:["CRYPTO/ETH"]};
  m.work.push(existing);
  const watch=prepareMonitors(m,w,plan,obs);
  expect(()=>watch.validate(2_701_000)).toThrow();
  expect(()=>watch("v",2_701_000)).toThrow();
  expect(existing.linkedViews).toBeUndefined();
});

it("keeps equal values separate across rule windows and unknown event versions",async()=>{
  const m=active();
  m.topics=[watchTopic("a")];
  m.work=[2,20,2,2,2,2].map((window,i)=>({...m.work[0],id:String(i),topic:"a",topicVersion:1,state:"waiting",wakeAfter:1800000,wakeScope:scope,
    wake:{kind:"condition",product:"BTC",rule:{metric:"return_pct",window,operator:"gte",threshold:0},reason:"Check"}}));
  const tool=async()=>m.work.map((_,i)=>({changed:true,hit:{product:"BTC",version:i<2||i>=4?"v":undefined,
    close_at:2700,available_at:2701,observed:0,source:i<4?"BINANCE":undefined,observations:[0],units:["%"]}}));
  await marketWakes({save:vi.fn(),artifact:()=>"e"} as never,{tool} as never)(m,2702000);
  expect(m.work.map(w=>w.state)).toEqual(Array(6).fill("ready"));
});

it("preserves a late nested risk obligation under either kind of monitor removal",()=>{
  for(const explicit of [true,false]){
    const m=active(),w=m.work[0],obs=observed();
    m.questions.push({id:"q",event:"topic:q",text:"Check",at:1});
    m.work.push({...w,id:"watch",state:"waiting",question:"q",wakeScope:obs.scope,
      wake:{kind:"price",product:"BTC",direction:"above",price:45000,reason:"Check"}});
    const plan=parseAction(JSON.stringify({kind:"report",action:"hold",claim:"复核",next:{kind:"scan",reason:"Check"},
      ...(explicit?{monitors:[{id:"watch",cancel:true}]}:{changes:[{question_id:"q",state:"answered",reason:"Complete"}]})}));
    if(plan.kind!=="report")throw Error("Expected report");
    const apply=preparePlan(m,w,plan,new Set(["q"]),obs);
    const watch=prepareMonitors(m,w,plan,obs,[],apply);
    watch.validate(2_701_000);
    m.work.push({...w,id:"sub",state:"ready",parent:"watch"},{...w,id:"risk",state:"ready",trigger:"risk",parent:"sub"});
    apply("v");
    if(explicit)expect(()=>watch("v",2_701_000)).toThrow(expect.objectContaining({code:"denied"}));
    else watch("v",2_701_000);
    expect(m.work.slice(1).map(row=>row.state)).toEqual(["waiting","ready","ready"]);
    expect(m.questions[0].disposition).toBeUndefined();
  }
});

it("changes one topic timer atomically or defers it if the original scope or duties changed",()=>{
  for(const conflict of ["none","revision","risk","late child","other obligation"]){
    const m=active(),w=m.work[0],obs=observed(),reviewAt=Date.now()+60000;
    const topic={asset:"CRYPTO/BTC",question:"Revisit?",status:"active" as const,reason:"Review",refs:["s"],reviewAt};
    const known=new Set(["s"]);
    preparePlan(m,w,{kind:"plan",changes:[],questions:[],reason:"Check",topics:[topic]},known,obs)("v");
    const prior=m.work[1],original=m.topics![0],q=structuredClone(m.questions[0]);
    const change=preparePlan(m,w,{kind:"plan",changes:[],questions:[],reason:"Check",
      topics:[{...topic,id:original.id,reviewAt:reviewAt+30000,reason:"Adjusted"}]},known,obs);
    if(conflict==="revision")prior.tradeListRevision=7;
    if(conflict==="risk")prior.riskReview={product:"BTC"} as Work["riskReview"];
    if(conflict==="late child")m.work.push({...w,id:"late",parent:prior.id,state:"ready",trigger:"risk"});
    if(conflict==="other obligation")prior.anchors=["additional"];
    change("later");
    const remaining=m.work.filter(row=>row.trigger==="review" && row.state==="waiting");
    expect(remaining).toHaveLength(1);
    expect(remaining[0].wake?.at).toBe(conflict==="none"?reviewAt+30000:reviewAt);
    expect(m.topics![0].reviewAt).toBe(remaining[0].wake?.at);
    expect(prior.state).toBe(conflict==="none"?"cancelled":"waiting");
    if(conflict!=="none"){
      expect(m.questions[0]).toEqual(q);
      expect(m.receipts).toContainEqual(expect.objectContaining({ref:original.id,status:"deferred"}));
    }
  }
});

it("shares one confirmed threshold even when price and one-bar close rules have the same deadline",async()=>{
  const m=active(),base:Work={...m.work[0],state:"waiting",topic:"t",topicVersion:1,wakeAfter:1800000,wakeScope:scope};
  m.topics=[watchTopic("t")];
  m.work=[{...base,wake:{kind:"price",product:"BTC",direction:"above",price:40000,reason:"Review"}},
    {...base,id:"other",wake:{kind:"condition",product:"BTC",rule:{metric:"close",operator:"gte",window:1,threshold:40000},reason:"Check"}}];
  const tool=async()=>m.work.map(()=>({changed:true,hit:{product:"BTC",version:"v1",close_at:2700,
    available_at:2701,observed:42000,source:"BINANCE"}}));
  await marketWakes({save:vi.fn(),artifact:()=>"e"} as never,{tool} as never)(m,2702000);
  expect(m.work.map(w=>w.state)).toEqual(["ready","done"]);
  expect(m.work[0].alsoTriggered?.[0].work).toBe("other");
});

it("keeps a fresh timer on A to B to A and a new hypothesis at the same time within one work",()=>{
  const m=active(),w=m.work[0],obs=observed(),a=Date.now()+60000;
  function schedule(reviewAt:number,changed=false){
    const topic={id:m.topics?.[0].id,asset:"CRYPTO/BTC",question:changed?"New question":"Trend?",
      status:"active" as const,reason:"Review",refs:["s"],reviewAt,...(changed?{revision:"changed" as const}:{})};
    preparePlan(m,w,{kind:"plan",changes:[],questions:[],reason:"Check",topics:[topic]},new Set(["s"]),obs)("v");
  }
  schedule(a);
  const q=m.topics![0].questionId;
  schedule(a+30000);
  schedule(a);
  expect(m.work.slice(1).map(t=>t.state)).toEqual(["cancelled","cancelled","waiting"]);
  expect(m.work[3].wake?.at).toBe(a);
  schedule(a,true);
  const current=m.topics![0].questionId;
  expect(current).not.toBe(q);
  expect(m.work.filter(t=>t.state==="waiting").map(t=>[t.question,t.topicVersion,t.wake?.at])).toEqual([[q,1,a],[current,2,a]]);
  expect(new Set(m.work.map(t=>t.event)).size).toBe(m.work.length);
});
