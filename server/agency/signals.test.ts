import {expect,it,vi} from "vitest";
import type {Mandate} from "../../shared/agency.ts";
import {listedAssets,listedProducts,researchScope} from "../../shared/investment-scope.ts";
import {freshEvents,observationService} from "./observation.ts";
import type {Ledger} from "./ledger.ts";
import type {Host} from "./host.ts";
import type {Jobs} from "./research-jobs.ts";

it("keeps exact execution IDs while deriving topic and signal keys from the catalog",()=>{
  const pool={id:"one",venue:"binance",markets:["CRYPTO"],bound:true,accounts:[]};
  const product={market:"CRYPTO",venue:"binance",symbol:"BTCUSDT",base:"BTC",currency:"USDT",
    kind:"PERPETUAL",id:"CRYPTO/binance/PERPETUAL/BTCUSDT"};
  const other={...product,venue:"hyperliquid",symbol:"BTC",currency:"USDC",id:"CRYPTO/hyperliquid/PERPETUAL/BTC"};
  const catalog={pools:[pool],products:[product,other]};
  expect(researchScope(catalog,"one",[product.id],[])).toEqual([product.id]);
  expect(()=>researchScope(catalog,"one",[product.id],[other.id])).toThrow();
  expect(listedProducts(catalog,pool,[other.id])).toEqual([]);
  expect(listedProducts(catalog,pool,["CRYPTO/BTC"])).toEqual([product,other]);
  expect([...listedAssets([product.id],catalog.products)]).toEqual(["CRYPTO/BTC"]);
});

const at=1_800_000_000_000;
function setup(){
  const market={pool:"one",products:["binance-btc"],interval:900,include:["bars","signals"]};
  const m={id:"m",owner:1,status:"active",domain:"investment",questions:[],receipts:[],
    revisions:[{version:1,at:at-60000,profile:{market}}],
    views:[{id:"v",at,work:"w",revision:1}],work:[{id:"w",state:"done",revision:1}],
    scan:{at,seen:[],revision:1}} as unknown as Mandate;
  const events=[4,5].map(n=>({id:"log-"+n,ref:String(n),kind:"signal",products:market.products,
    title:"pool-"+n,available_at:at/1000+5,trigger_value:{wake:true}}));
  const tool=vi.fn(async(_:number,action:string):Promise<unknown>=>{
    if(action==="signal-events")return {cursor:5,events,as_of:at/1000+10};
    if(action==="catalog")return {products:[{id:"binance-btc",base:"BTC",symbol:"BTCUSDT",market:"CRYPTO"}],pools:[{id:"one",markets:["CRYPTO"]}]};
    if(action==="discover")return {as_of:at/1000+900,events,coverage:{},gaps:[],eligible:1,observed:1};
    throw new Error(action);
  });
  const ledger={save:vi.fn(),artifact:vi.fn(()=>"frozen")} as unknown as Ledger;
  const host={tool,defaults:()=>({tradeList:["CRYPTO/BTC"],tradeListRevision:1})} as unknown as Host;
  return {m,tool,events,ledger,host,scan:observationService(ledger,host,{} as Jobs).scan};
}

it("retakes stale unstarted market input after provider backoff without replaying a started study",async()=>{
  const {m,host,ledger}=setup();
  m.views=[];
  const scope=m.revisions[0].profile.market!;
  const original={as_of:at/1000,scope,instruments:[]};
  const current={...original,as_of:at/1000+5400};
  const snapshots=new Map([["old",original],["frozen",current]]);
  const jobs={tool:vi.fn(async()=>current)};
  const service=observationService({...ledger,read:(hash:string)=>snapshots.get(hash)} as Ledger,host,jobs as unknown as Jobs);
  const work=m.work[0];
  Object.assign(work,{state:"running",trigger:"scan",snapshot:"old",requestScope:scope,original:"previous",
    recall:{key:"old",cutoff:at,items:[]},experienceRefs:["before"],memoryRecallBudget:{used:100,ceiling:7000,epoch:at}});
  m.receipts.push({id:"r",work:work.id,kind:"model",action:"infer",status:"professional_provider_http_503",
    at,retry:{after:at+30000,failures:1}});
  const clock=vi.spyOn(Date,"now");
  try {
    clock.mockReturnValue(at+30000);
    expect(await service.obtain(m,work)).toBe(original);
    clock.mockReturnValue(at+5400000);
    for(const variant of [{revisit:true},{scenario:{reserve:2}},{savedReport:"ready"}]){
      expect(await service.obtain(m,{...work,...variant})).toBe(original);
    }
    m.work.push({...work,id:"child",parent:work.id,stage:"program",state:"done"});
    expect(await service.obtain(m,work)).toBe(original);
    m.work.pop();
    expect(await service.obtain(m,work)).toBe(current);
    expect(work).toMatchObject({snapshot:"frozen",original:"previous",trigger:"scan"});
    expect(work.recall).toBeUndefined();
    expect(work.experienceRefs).toBeUndefined();
    expect(work.memoryRecallBudget).toBeUndefined();
    expect(m.receipts.at(-1)).toMatchObject({ref:"old",result:"frozen",status:"refreshed"});
    expect(await service.obtain(m,work)).toBe(current);
    expect(jobs.tool).toHaveBeenCalledTimes(1);
  } finally {clock.mockRestore();}
});

it("coalesces two pool hits before the regular close and persists the receipts and cursor together",async()=>{
  const {m,tool,events,ledger,scan}=setup();
  await scan(m,at+10000);
  expect(tool).toHaveBeenCalledExactlyOnceWith(1,"signal-events",expect.objectContaining({cursor:0,trade_list:["CRYPTO/BTC"],products:["binance-btc"]}));
  expect(m.work[1]).toMatchObject({state:"ready",trigger:"signal",original:"v",scanEvents:events});
  expect(m.receipts.at(-1)).toMatchObject({action:"信号池唤醒",ref:"4,5",result:"frozen"});
  expect(m.signalCursor).toBe(5);
  expect(m.scan?.at).toBe(at);
  expect(ledger.save).toHaveBeenCalledTimes(1);
  m.work[1].state="done";
  const restored=structuredClone(m);
  await scan(restored,at+20000);
  expect(restored.work).toHaveLength(2);
  expect(tool).toHaveBeenLastCalledWith(1,"signal-events",expect.objectContaining({cursor:5}));
});

it("records a live alert during long research without changing its snapshot or advancing the full scan",async()=>{
  const {m,tool,events,scan}=setup();
  m.work.push({...m.work[0],id:"research",state:"running",snapshot:"frozen"});
  await scan(m,at+910000,true);
  expect(tool.mock.calls.map(c=>c[1])).toEqual(["signal-events"]);
  expect(m.work[1]).toMatchObject({state:"running",snapshot:"frozen"});
  expect(m.work[1].scanEvents).toBeUndefined();
  expect(m.work[2]).toMatchObject({trigger:"signal",state:"ready",scanEvents:events});
  expect(m.scan?.at).toBe(at);
  await scan(m,at+920000,true);
  expect(m.work).toHaveLength(3);
});

it("links a released digest during research without reading the account or scheduling the same report twice",async()=>{
  const {m,tool,scan}=setup();
  m.revisions[0].profile.market!.include=["news"];
  const story={id:"macro",kind:"news",source:"情报负责人",title:"新报告",ref:"r1",
    products:["binance-btc"],at:at/1000-600,available_at:at/1000+5};
  const pulse={cursor:0,events:[story],macro_at:story.available_at,as_of:at/1000+10};
  tool.mockResolvedValueOnce(pulse);
  await scan(m,at+10000,true);
  expect(tool).toHaveBeenCalledExactlyOnceWith(1,"signal-events",expect.objectContaining({
    signals:false,macro_after:at/1000}));
  expect(m.scan).toMatchObject({at,macroAt:at+5000});
  expect(m.work[1]).toMatchObject({trigger:"scan",scanEvents:[story]});
  expect(m.receipts.at(-1)).toMatchObject({action:"情报影响核对",status:"linked"});
  const restored=structuredClone(m);
  restored.work[1].state="done";
  tool.mockResolvedValueOnce({...pulse,events:[]}).mockResolvedValueOnce({products:[{id:"binance-btc",base:"BTC",market:"CRYPTO"}],pools:[{id:"one",markets:["CRYPTO"]}]})
    .mockResolvedValueOnce({as_of:at/1000+900,events:[story],coverage:{},gaps:[],eligible:1,observed:1});
  await scan(restored,at+900000);
  expect(tool).toHaveBeenNthCalledWith(2,1,"signal-events",expect.objectContaining({macro_after:at/1000+5}));
  expect(restored.work).toHaveLength(2);
  expect(restored.scan?.at).toBe(at+900000);
});

it("folds only a matching market close into a pending topic before freezing its evidence",async()=>{
  for(const version of ["same","later","other-source","signal"]){
    const {m,tool,events,scan}=setup();
    const product="binance-btc",close=at/1000+900;
    const hit={product,source:"binance",close_at:close,available_at:close+4,observed:46561};
    m.work.push({...m.work[0],id:"watch",state:"ready",topic:"t",question:"q",hit,
      wake:{kind:"bar",product,reason:"本期收盘"},wakeScope:m.revisions[0].profile.market});
    const event={id:"move",kind:"market",product,products:[product],source:version==="other-source"?"other":"binance",
      at:close,available_at:close+(version==="later"?5:4),title:"成交量异动",interval:900};
    tool.mockResolvedValueOnce({as_of:close+10,events:version==="signal"?events:[],cursor:0});
    tool.mockResolvedValueOnce({products:[{id:product,base:"BTC",market:"CRYPTO"}],pools:[{id:"one",markets:["CRYPTO"]}]})
      .mockResolvedValueOnce({events:[event],as_of:close+10,coverage:{},gaps:[],observed:1,eligible:1});
    await scan(m,(close+10)*1000);
    expect(m.work).toHaveLength(version==="same"?2:3);
    expect(m.work[1].scanEvents).toEqual(version==="same"?[event]:undefined);
    expect(m.work[1]).toMatchObject({hit,question:"q",topic:"t"});
  }
});

it("does not reawaken on a reworded digest but keeps new sources, revisions, severity and affected products",()=>{
  const {m}=setup();
  const source={source:"publisher",url:"https://example.org/1",ref:"1",available_at:100};
  const event={source:"情报负责人",kind:"news" as const,id:"v1",ref:"report",products:["BTC"],
    at:100,available_at:200,severity:"MEDIUM",title:"原文",related:[source]};
  const rewrite={...event,id:"v2",ref:"new",available_at:300,title:"换一种表述"};
  m.work[0].scanEvents=[event];
  const higher={...rewrite,id:"v3",ref:"upgrade",available_at:400,severity:"HIGH"};
  const lower={...event,ref:"downgrade",available_at:500};
  const amended={...rewrite,id:event.id,related:[{...source,available_at:110}]};
  const more={...rewrite,id:"v5",related:[source,{...source,ref:"2"}]};
  const affected={...rewrite,id:"v6",products:["ETH"]};
  const seen=new Set([event.id]);
  expect(freshEvents(m,seen,[rewrite,higher,amended,more,affected,higher])).toEqual([higher,amended,more,affected]);
  expect(freshEvents(m,new Set(),[rewrite])).toEqual([rewrite]);
  expect(freshEvents(m,seen,[higher,lower,higher,event])).toEqual([higher,lower]);
  m.work[0].scanEvents.push(higher);
  expect(freshEvents(m,seen,[rewrite,higher,event])).toEqual([]);
});

it("keeps a current signal independent of a research-only topic review",async()=>{
  const {m,scan,events}=setup();
  m.work.push({...m.work[0],id:"review",state:"ready",topic:"unrelated",observationOnly:true,
    wake:{kind:"time",at,reason:"复审"}});
  await scan(m,at+900000);
  expect(m.work[1].scanEvents).toBeUndefined();
  expect(m.work[1].state).toBe("ready");
  expect(m.work[2]).toMatchObject({trigger:"signal",scanEvents:events});
});

it("attaches signal evidence to an already due wake without scheduling a second judgment",async()=>{
  const {m,scan,events}=setup();
  m.work.push({...m.work[0],id:"due",wake:{kind:"time",at,reason:"到期"},state:"ready"});
  await scan(m,at+900000);
  expect(m.work).toHaveLength(2);
  expect(m.work[1].scanEvents).toEqual(events);
  expect(m.scan?.at).toBe(at+900000);
});

it("shares the initial late close check with price monitoring and reviews the original signal window only once",async()=>{
  for(const mode of ["same","other","unavailable"]){
    const {m,tool,scan}=setup();
    const scope=m.revisions[0].profile.market!;
    scope.include=["bars"];
    const product="binance-btc",to=at/1000;
    const check=m.views[0].signalReview={pool:"one",interval:900,from:to-900,to,status:"pending",
      rows:[{product,event:"event",trigger:"id",poolId:1}]} as NonNullable<Mandate["views"][number]["signalReview"]>;
    const monitor={...m.work[0],id:"price",state:"waiting" as const,checkedThrough:to-900,
      wake:{kind:"price" as const,product,reason:"观察价格"},probeGap:product+":INCOMPLETE_WINDOW",
      wakeScope:{...scope,pool:mode==="same"?"one":"different"}};
    m.work.push(monitor);
    if(mode==="other")tool.mockResolvedValueOnce({scope,as_of:to,instruments:[]});
    if(mode==="unavailable")tool.mockRejectedValueOnce(new Error("unavailable"));
    await scan(m,at);
    await scan(m,at+10000);
    expect(tool).toHaveBeenCalledTimes(mode==="same"?0:1);
    delete m.work[1].probeGap;
    const bar={t:to-900,close_at:to,available_at:to+4,o:100,c:101};
    tool.mockResolvedValueOnce({scope,as_of:to+30,instruments:[{product:{id:product},data:{bars:[bar]}}]});
    await scan(m,at+30000);
    if(mode==="unavailable"){
      expect(check.retryAt).toBe(at+300000);
      expect(tool).toHaveBeenCalledOnce();
      continue;
    }
    await scan(m,at+40000);
    expect(check.status).toBe("observed");
    expect(check.rows[0].bar).toEqual(bar);
    expect(tool).toHaveBeenCalledTimes(mode==="same"?1:2);
    expect(m.receipts.filter(r=>r.action==="信号到期复盘")).toHaveLength(1);
    expect(m.work).toHaveLength(2);
  }
});

it("does not interrupt work or subscribe paused, one-off, excluded or closed mandates",async()=>{
  for(const mode of ["paused","closed","once","running","excluded","merged"]){
    const {m,tool,events,scan}=setup();
    if(mode==="paused"||mode==="closed")m.status=mode;
    if(mode==="once")m.work[0].once=true;
    if(mode==="running")m.work[0].state="running";
    if(mode==="excluded")m.revisions[0].profile.market!.include=["bars"];
    if(mode==="merged")events.forEach(e=>e.trigger_value.wake=false);
    await scan(m,at+10000);
    if(mode!=="merged")expect(tool).not.toHaveBeenCalled();
    expect(m.work).toHaveLength(1);
  }
});

it("changing the user's list preserves the tracking state and never calls live controls",()=>{
  const {m,ledger,tool}=setup();
  const service=observationService(ledger,{tool} as unknown as Host,{} as Jobs);
  for(const status of ["paused","active"] as const) {
    m.status=status;
    service.scopeChanged(m,{agent:"investor",tradeList:["CRYPTO/ETH"],tradeListRevision:2});
    expect(m.status).toBe(status);
    expect(m.work).toHaveLength(1);
    expect(m.scan?.revision).toBe(2);
  }
  expect(tool).not.toHaveBeenCalled();
});
