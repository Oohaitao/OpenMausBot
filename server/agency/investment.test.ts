import {createHash} from "node:crypto";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it,vi} from "vitest";
import type {Knowledge,Mandate,MemoryEvidence,Report,Study,Work} from "../../shared/agency.ts";
import {knowledgeBase} from "./knowledge.ts";
import {independentStudy,synthesize} from "./learning.ts";
import {executeProposal, formalWork, liveReceipts} from "./live.ts";
import {newLedger} from "./ledger.ts";
import {memoryEpoch,memoryStartMs} from "../memory-epoch.ts";
import type {Host} from "./host.ts";

const active=()=>({
  id:"a",owner:1,domain:"investment",status:"active",work:[{id:"w",revision:1,state:"running"}],
  views:[{id:"v",at:Math.max(Date.now(),memoryStartMs),work:"w",revision:1,uses:[]}],
  receipts:[],knowledge:[],revisions:[{version:1,profile:{memory:true,market:{pool:"one"}}}],
}) as unknown as Mandate;

it("routes scheduled private investment decisions once and pins the sender across subsequent receipt checks",async()=>{
  const {runner}=await import("./runner.ts");
  const {investmentDestination,investmentHistory}=await import("../../shared/agency.ts");
  const m=active(),manager={account:1,chat:31,title:"大总管"};
  const contact={account:2,chat:31,title:"投资负责人",investmentAgent:"investor",manager:1};
  const p=m.revisions[0].profile;
  p.agent="investor";p.delivery=manager;
  m.views[0].claim="观察";m.views[0].next={kind:"none",reason:"待复核"};
  m.delivery={view:"v",state:"scheduled",id:"mandate-v",at:0,channel:manager};
  const notify=vi.fn<Host["notify"]>().mockReturnValueOnce({status:"pending"}).mockReturnValue({status:"sent",message:17});
  const channels=vi.fn(()=>[manager,contact]);
  const runtime=runner({save:vi.fn(),all:()=>[m]} as never,{available:()=>true,notify,channels} as never,{} as never,{} as never);
  runtime.deliver(m);
  expect(notify.mock.calls[0]).toEqual([contact,"mandate-v","a/v",expect.stringContaining("投资观察")]);
  channels.mockReturnValue([manager]);
  runtime.deliver(m);runtime.deliver(m);
  expect(notify.mock.calls[1]).toEqual([contact,"mandate-v","a/v",undefined]);
  expect(notify).toHaveBeenCalledTimes(2);
  expect(m.receipts.at(-1)).toMatchObject({status:"sent",message:17,channel:contact});
  expect(p.delivery).toBe(manager);
  expect(investmentHistory(manager,contact)).toBe(true);
  expect(investmentHistory(contact,manager)).toBe(false);
  expect(investmentDestination([contact],p.agent,undefined)).toBeUndefined();
  for(const original of [{...manager,chat:-9,topic:7},{...manager,chat:99},{...manager,account:4}]) {
    expect(investmentDestination([contact],p.agent,original)).toBe(original);
    expect(investmentHistory(original,contact)).toBe(false);
  }
});

it("only an active current formal work item can reach dispatch",()=>{
  const m=active(),w=m.work[0];
  expect(formalWork(m,w)).toBe(true);
  for(const change of [{once:true},{scenario:{reserve:.2}},{revisit:true},{parent:"other"},{trigger:"ask"},
    {revision:0},{observationOnly:true,trigger:"risk"}]){
    expect(formalWork(m,{...w,...change} as Work)).toBe(false);
  }
  m.status="paused";
  expect(formalWork(m,w)).toBe(false);
});

it("rejects a live proposal with missing pricing without reaching the venue",async()=>{
  const m=active(),tool=vi.fn();
  const report={intent:{pool:"one"},risk:{authorization:{revision:1},missing:["FX_MISSING_OR_STALE"],
    status:"INSUFFICIENT_DATA"}} as unknown as Report;
  await executeProposal(m,m.work[0],report,{} as never,{} as never,{tool} as never,{} as never);
  expect(report.execution).toEqual({status:"REJECTED",reason:"FX_MISSING_OR_STALE",orders:[]});
  expect(tool).not.toHaveBeenCalled();
});

it("keeps a private stop review pending across a GBrain outage after delivery",async()=>{
  const m=active();
  const event={id:9,mandate:m.id,work:m.work[0].id,pool:"one",at:Date.now(),result:{status:"STOPPED",orders:[
    {symbol:"BTCUSDT",stop:"100",stopSide:"SELL",stopFill:{order:"close",quantity:"1",average:"99",realized:"-1",fees:{USDT:".01"}}}]}};
  const tool=vi.fn().mockResolvedValueOnce([event]).mockResolvedValue([]);
  const publish=vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({state:"committed"});
  const notice=vi.fn(()=>({status:"sent"}));
  const poll=liveReceipts({all:()=>[m],get:()=>m,save:vi.fn(),artifact:()=>"key"} as never,
    {available:()=>true,liveNotice:notice,tool} as never,{state:()=>"ready",publish} as never);
  await poll();
  expect(m.views[0].executions?.[0].reviewPending).toBe(true);
  expect(tool).toHaveBeenCalledWith(1,"live-events",{acknowledge:[9]});
  await poll();await poll();
  expect(notice).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenLastCalledWith(m,m.views[0],expect.stringContaining("-100.00 bp"),undefined,
    expect.objectContaining({domain:"account",layer:"MEDIUM_TERM",sources:["v","live-1-9"]}));
  expect(m.views[0].executions?.[0].reviewPending).toBeUndefined();
  tool.mockResolvedValueOnce([{...event,id:10}]);
  await poll();
  expect(publish).toHaveBeenCalledTimes(2);
});

it("waits for a committed private take-profit review, and never learns it twice",async()=>{
  const m=active(),at=Date.now();
  const result={status:"TAKE_PROFIT",orders:[{symbol:"BTCUSDT",stop:"92",takeProfit:"110",stopSide:"SELL",
    takeFill:{order:"exit",quantity:"1",average:"110",realized:"10",fees:{USDT:"0.04"}}}]};
  const event={id:11,mandate:m.id,work:m.work[0].id,pool:"one",at,result};
  const tool=vi.fn().mockResolvedValueOnce([event]).mockResolvedValue([]);
  const publish=vi.fn().mockResolvedValueOnce({state:"unconfirmed"}).mockResolvedValue({state:"committed"});
  const notice=vi.fn(()=>({status:"sent"}));
  const poll=liveReceipts({all:()=>[m],get:()=>m,save:vi.fn(),artifact:()=>"key"} as never,
    {available:()=>true,liveNotice:notice,tool} as never,{state:()=>"ready",publish} as never);
  await poll();
  expect(notice.mock.calls[0]).toContainEqual(expect.stringContaining("止盈成交"));
  expect(m.views[0].executions?.[0].reviewPending).toBe(true);
  await poll();
  expect(m.views[0].executions?.[0].reviewPending).toBeUndefined();
  expect(publish.mock.calls[1][2]).toContain("take profit, average price 110, deviation from reference 0.00 bp");
  tool.mockResolvedValueOnce([{...event,id:12}]);
  await poll();
  expect(publish).toHaveBeenCalledTimes(2);
});

it("requires an earlier fixed method and later untouched evidence, not just an in-sample split",()=>{
  const at=memoryStartMs/1000;
  const s={work:"check",parent:"task2",product:{id:"btc"},method:"drift",at:(at+30)*1000,unknowns:[],
    training:{end:at+15},holdout:{n:11,after_fee_slippage:.01,psr:.96},holdout_ranges:[[at+20,at+30]],
    sample_bounds:[at+10,at+30]} as unknown as Study;
  const prior={...s,at:(at+10)*1000,work:"fixed",parent:"task1",sample_bounds:[at,at+10]};
  expect(independentStudy(s,[])).toBeUndefined();
  expect(independentStudy(s,[{...prior,sample_bounds:[at,at+25]}])).toBeUndefined();
  expect(independentStudy(s,[prior,{...prior,work:"tune",method_version:"alternative",sample_bounds:[at,at+25]}])).toBeUndefined();
  expect(independentStudy(s,[prior])).toBe(prior);
});

it("shares verified methods, recalls whole facts under one budget and revokes both sides of a promotion",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-learning-"));
  try{
    const ledger=newLedger(root),m=active(),other=active();other.id="b";other.revisions[0].profile.market!.pool="two";
    ledger.save(m);ledger.save(other);
    const facts:{id:string;text:string;visibility:string;anchor:string}[]=[];
    const shared={configured:true,writable:true,worldIndex:async()=>({items:[],skills:[],budgetUsed:0}),
      rememberAnchored:async(input:{fact:string;entity:string})=>{
        const id=String(facts.length+1);
        facts.push({id,text:input.fact,visibility:"world",anchor:input.entity});return {id,status:"inserted"};
      },
      search:async(_q:string,entity:string)=>({items:facts.filter(f=>f.anchor===entity)}),
      forget:vi.fn(async()=>({state:"committed"}))};
    const v=m.views[0],entity="alpha-adaptive-account-7";
    v.snapshot=ledger.artifact({scope:{pool:"one"},portfolio:{accounts:[{id:7}]}});
    const host={tool:vi.fn(async(_owner:number,_name:string,data:{action:string})=>data.action==="remember"?
      {status:"inserted",id:"12",entity,requestId:"receipt"}:
      {ids:["12"],entity,accounts:[7],layers:{"12":"MEDIUM_TERM"},
        proofs:{"12":{source:m.knowledge[0].source,digest:createHash("sha256").update("Account review").digest("hex")}}})};
    const kb=knowledgeBase(ledger,shared as never,host as unknown as Host);
    const privateFact=await kb.publish(m,v,"Account review");
    expect(privateFact.accountReceipt).toEqual({entity,requestId:"receipt"});
    const proof:MemoryEvidence={domain:"shared",layer:"LONG_TERM",work:"1",window:[1,5],sources:["sample1"],
      method:"check",market:"CRYPTO",interval:900,boundary:"Retest after expiry."};
    const a=await kb.publish(m,v,"Method A",undefined,proof);
    const b=await kb.publish(m,v,"Method B",undefined,{...proof,work:"2",sources:["sample2"],window:[5,10]});
    const copy=(e:Partial<MemoryEvidence>)=>({...b,evidence:{...b.evidence,...e}} as Knowledge);
    expect(synthesize(copy({work:"1"}),[a])).toBeUndefined();
    expect(synthesize({...b,remote:a.remote},[a])).toBeUndefined();
    expect(synthesize(copy({window:[4,9]}),[a])).toBeUndefined();
    expect(synthesize(copy({sources:["sample1"]}),[a])).toBeUndefined();
    const distant=synthesize(b,[a,b])!;
    const d=await kb.publish(m,v,distant.text,undefined,distant.evidence);
    await kb.publish(m,v,"Oversized".repeat(9000),undefined,{...proof,layer:"MEDIUM_TERM"});
    other.skills=[{work:"sample1",status:"suspended"}] as Mandate["skills"];
    expect(kb.visibleRef(m,a.id)).toBe(false);
    expect(kb.visibleRef(m,d.id)).toBe(false);
    expect(kb.visibleRef(m,b.id)).toBe(true);
    other.skills![0].status="superseded";
    expect(kb.visibleRef(m,d.id)).toBe(false);
    other.skills=[];
    expect(a.children).toContain(d.id);
    expect(a.links?.[d.id]).toBe(d.source);
    expect(d.links?.[a.id]).toBe(a.source);
    const first=await kb.recall(m,"review");
    expect(first.items.map(i=>i.layer)).toEqual(["DISTANT_TERM","LONG_TERM","LONG_TERM","MEDIUM_TERM"]);
    expect(first.items.at(-1)?.text).toBe("Account review");
    expect((await kb.recall(other,"method")).items.map(x=>x.text)).not.toContain("Account review");
    expect((await kb.recall(m,"method")).items.length).toBe(4);
    await kb.withdraw(m,a,"撤回");
    expect(shared.forget).toHaveBeenCalledTimes(2);
    expect(kb.visibleRef(m,a.id)).toBe(false);
    expect(kb.visibleRef(m,d.id)).toBe(false);
    b.epoch=memoryEpoch-1;
    expect(kb.visibleRef(m,b.id)).toBe(false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("looks up an uncertain emergency delivery without sending it again after restart",async()=>{
  const m=active(),notify=vi.fn().mockReturnValueOnce({status:"unknown"}).mockReturnValueOnce({status:"sent"});
  const event={id:5,mandate:m.id,work:m.work[0].id,pool:"one",at:Date.now(),result:{status:"TRIPPED",orders:[]}};
  const tool=vi.fn(async()=>[event]);
  const open=()=>liveReceipts({all:()=>[m],get:()=>m,save:vi.fn(),artifact:()=>"key"} as never,
    {available:()=>true,liveNotice:notify,tool} as never,{state:()=>"unavailable"} as never);
  await open()();
  expect(tool).toHaveBeenCalledOnce();
  await open()();await open()();
  expect(notify.mock.calls.map(a=>typeof a[2])).toEqual(["string","undefined"]);
  expect(m.receipts.filter(r=>r.kind==="message").map(r=>r.status)).toEqual(["unknown","sent"]);
  expect(m.views[0].executions).toHaveLength(1);
});

it("sends emergency receipts only via the chief private delivery and waits for acknowledgment",async()=>{
  const m=active(),notify=vi.fn(()=>({status:"sent"}));
  const event={id:1,mandate:m.id,work:m.work[0].id,pool:"one",at:Date.now(),result:{status:"TRIPPED",orders:[]}};
  const tool=vi.fn(async()=>[event]);
  const poll=liveReceipts({all:()=>[m],get:()=>m,save:vi.fn(),artifact:()=>"key"} as never,
    {available:()=>true,liveNotice:notify,tool} as never,{state:()=>"unavailable"} as never);
  await poll();
  expect(notify).toHaveBeenCalledWith("live-1-1",m.id,expect.stringContaining("紧急"));
  expect(tool).toHaveBeenLastCalledWith(1,"live-events",{acknowledge:[1]});
  expect((m.views[0] as Report).executions).toHaveLength(1);
});

it("ties private status replies to exactly one current mandate without changing the account or reviving paused work",async()=>{
  const {agency}=await import("./index.ts");
  const dir=mkdtempSync(join(tmpdir(),"mandate-status-"));
  const channel={account:2,chat:31,title:"投资负责人"};
  const old={account:1,chat:31,title:"旧会话"};
  const profile={agent:"investor",goal:"跟踪风险",constraints:"仅观察，不下单。保留现金。",delivery:channel,
    memory:true,timezone:"Asia/Singapore",market:{pool:"one",products:[],interval:900,lookback:120,include:["bars"],required:[]}};
  const item={...active(),id:"aaaa1111",status:"paused",questions:[],studies:[],attachments:[],views:[],work:[],
    revisions:[{version:1,at:1,reason:"",profile}],receipts:[
      {kind:"message",status:"sent",channel:old,ref:"past",action:"Telegram",work:"past"},
      {kind:"message",status:"unknown",channel,ref:"recent",action:"Telegram",work:"recent"},
    ]} as unknown as Mandate;
  const tool=vi.fn(async()=>({items:[{pool:"one",supported:true,enabled:true}]}));
  const host={agents:()=>[{id:"investor"}],models:()=>[],channels:()=>[channel,old],tool};
  const open=()=>agency(dir,host as never,{} as never,()=>true,()=>1);
  try {
    newLedger(dir).save(item);
    const api=open();
    const status=await api.incoming({channel,event:"status",text:"投资 状态"});
    expect(status?.text).toContain("自第 1 版起");
    expect(status?.text).toContain("1 条送达未知");
    const reference=status && "reference" in status?status.reference:undefined;
    expect(reference).toBe(item.id);
    const command={channel,reference,event:"edit",text:"修订：留意流动性"};
    await api.incoming(command);
    const apply={...command,event:"apply",text:"按账户边界执行 第2版"};
    expect((await api.incoming({...apply,channel:old}))?.text).toContain("历史会话");
    expect((await api.incoming({...apply,text:"按账户边界执行 第1版"}))?.text).toContain("新版本");
    const persisted=()=>newLedger(dir).persisted(item.id);
    expect(persisted().revisions.at(-1)?.profile).toMatchObject({executionPolicy:"observe",constraints:profile.constraints+"\n留意流动性"});
    expect((await open().incoming(apply))?.text).toContain("仍暂停跟踪");
    expect(persisted().revisions.at(-1)?.profile).toMatchObject({executionPolicy:"account",constraints:"保留现金。\n留意流动性"});
    expect(persisted().work).toHaveLength(0);
    newLedger(dir).save({...item,id:"bbbb2222"});
    const other=open();
    const both=await other.incoming({channel,event:"status2",text:"投资 状态"});
    expect(both && "reference" in both?both.reference:undefined).toBeUndefined();
    expect(both?.text).toContain("/case bbbb2222 按账户边界执行 第1版");
    expect((await other.incoming({...apply,reference:undefined}))?.text).toContain("/case");
    for(const call of tool.mock.calls)expect(call).toEqual([1,"live",{action:"list"}]);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
