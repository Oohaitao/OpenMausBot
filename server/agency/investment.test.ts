import {ROLE_IDS} from "./role-bindings.ts";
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
import {deliveryProof,liveDeliveryView,poolNoticeRecipient, type NoticeCursor, type Notice} from "./delivery-proof.ts";
import type {Host} from "./host.ts";

const active=()=>({
  id:"a",owner:1,domain:"investment",status:"active",work:[{id:"w",revision:1,state:"running"}],
  views:[{id:"v",at:Math.max(Date.now(),memoryStartMs),work:"w",revision:1,uses:[]}],
  receipts:[],knowledge:[],revisions:[{version:1,profile:{agent:ROLE_IDS.investChief,memory:true,market:{pool:"one"},delivery:recipient}}],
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
  const runtime=runner({save:vi.fn(),all:()=>[m]} as never,{available:()=>true,notify,channels,investmentOwner:()=>m.owner} as never,{} as never,{} as never);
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
    {revision:0},{observationOnly:true,trigger:"risk"},{trigger:"research"},{trigger:"review"},{trigger:"paper"}]){
    expect(formalWork(m,{...w,...change} as Work)).toBe(false);
  }
  m.work.push({...w,id:"mixed",parent:w.id,stage:"nautilus_sim"});
  expect(formalWork(m,w)).toBe(false);
  m.work.pop();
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

const recipient={account:7,chat:12,title:"Private"};
const delivered={status:"sent",channel:recipient,message:31,verified:true};
it("requires a unique owner-approved pool recipient for the account enable notice",()=>{
  const m=active(),other=active();
  expect(poolNoticeRecipient([m],1,"one")).toEqual(recipient);
  expect(poolNoticeRecipient([m],2,"one")).toBeUndefined();
  expect(poolNoticeRecipient([m],1,"another")).toBeUndefined();
  for(const patch of [{chat:88},{account:9},{topic:1},{chat:-1}]){
    other.revisions[0].profile.delivery={...recipient,...patch};
    expect(poolNoticeRecipient([m,other],1,"one")).toBeUndefined();
  }
  delete m.revisions[0].profile.delivery;
  expect(poolNoticeRecipient([m],1,"one")).toBeUndefined();
});
function noticeStream(m:Mandate, initial:unknown[], first=false){
  let cursor:NoticeCursor|undefined=first?undefined:{owner:1,historicalThrough:0,after:0,retryAfter:0,gaps:[],checkedAt:0};
  const events=initial as Notice[], acknowledged=new Set<number>();
  const tool=vi.fn(async(_owner:number,name:string,data:{after?:number;through?:number;items?:{id:number}[]})=>{
    if(name==="live-reconcile")return {};
    if(name==="live-notice-ack"){
      const ids=data.items!.map(row=>row.id);
      ids.forEach(id=>acknowledged.add(id));
      return {acknowledged:ids};
    }
    if(name!=="live-notices")throw Error("Unexpected route");
    const through=data.through??events.at(-1)?.id??0;
    const page=events.filter(e=>e.id>data.after! && e.id<=through && !acknowledged.has(e.id));
    return {items:page.slice(0,50),more:page.length>50,through};
  });
  const ledger={all:()=>[m],get:()=>m,save:vi.fn(),artifact:()=>"key",
    noticeCursor:()=>cursor,saveNoticeCursor:(value:NoticeCursor)=>{cursor=value;}};
  return {ledger,events,tool,acknowledged};
}

it("does not treat an HTTP success, unconfirmed order or skipped check as successful reconciliation",async()=>{
  const m=active();
  const {ledger,tool}=noticeStream(m,[]);
  const ok={ok:true,scheduled:1,checked:1,unresolved:0,pendingFees:0,remainingProtection:1};
  let response:unknown=ok;
  const poll=liveReceipts(ledger as never,{available:()=>true,tool:(owner:number,name:string,data:{})=>
    name==="live-reconcile"?Promise.resolve(response):tool(owner,name,data)} as never,{state:()=>"unavailable"} as never);
  const status=()=>liveDeliveryView([m],1,ledger.noticeCursor());
  await poll();
  expect(status().reconciledAt).toBeGreaterThan(0);
  expect(status().reconciliation?.remainingProtection).toBe(1);
  for(response of [{ok:true},{...ok,unresolved:1},{...ok,checked:0},{...ok,checked:-1},{...ok,pendingFees:1},null]){
    await poll();
    expect(status().reconciledAt).toBeUndefined();
    expect(status().checkedAt).toBeGreaterThan(0);
  }
});

it("inventories old events without a send and prioritizes a new trip ahead of a blocked page",async()=>{
  const m=active();
  const row=(id:number)=>({id,mandate:m.id,work:"w",pool:"one",at:100+id,result:{status:"TRIPPED" as const,orders:[]}});
  const {ledger,events,tool,acknowledged}=noticeStream(m,Array.from({length:52},(_,i)=>row(i+1)),true);
  const notify=vi.fn((key:string,_m:string,text?:string)=>key==="live-1-53" && text?delivered:undefined);
  const open=()=>liveReceipts(ledger as never,{available:()=>true,liveNotice:notify,tool} as never,{state:()=>"unavailable"} as never);
  await open()();
  expect(ledger.noticeCursor()?.historicalThrough).toBe(52);
  expect(liveDeliveryView([m],1,ledger.noticeCursor()).incomplete).toBe(true);
  expect(notify.mock.calls.some(c=>!!c[2])).toBe(false);
  expect(acknowledged.size).toBe(0);
  events.push(row(53));
  await open()();
  await open()();
  expect(notify.mock.calls.filter(c=>!!c[2]).map(c=>c[0])).toEqual(["live-1-53"]);
  expect([...acknowledged]).toEqual([53]);
  expect(m.views[0].executions).toHaveLength(53);
  const projection=liveDeliveryView([m],1,ledger.noticeCursor());
  expect(projection.unresolved).toBe(52);
  expect(projection.incomplete).toBe(false);
  expect(projection.items[0]).toMatchObject({event:53,status:"sent",business:"TRIPPED"});
  expect(projection.items.at(-1)).toMatchObject({status:"absent",reason:"historical"});
  expect(liveDeliveryView([m],2,undefined).items).toHaveLength(0);
});

it("never schedules memory work for a newly inventoried historical fill and preserves the old outbox state",async()=>{
  const m=active();
  const event={id:1,mandate:m.id,work:"w",pool:"one",at:1,result:{status:"STOPPED",orders:[
    {symbol:"BTCUSDT",stopFill:{order:"closed",quantity:"1",average:"99"}}]}};
  const {ledger,tool,acknowledged}=noticeStream(m,[event],true);
  const publish=vi.fn();
  const poll=liveReceipts(ledger as never,{available:()=>true,liveNotice:()=>({...delivered,verified:false}),tool} as never,
    {state:()=>"ready",publish} as never);
  await poll();await poll();
  expect(publish).not.toHaveBeenCalled();
  expect(acknowledged.size).toBe(0);
  expect(liveDeliveryView([m],1,ledger.noticeCursor()).items[0]).toMatchObject({status:"unknown",outboxStatus:"sent"});
  for(const status of ["sending","failed","unknown","pending"])
    expect(deliveryProof({status,verified:false},undefined,true)).toMatchObject({outboxStatus:status,reason:"unverified"});
});

it("rolls back an uncommitted proof and only acknowledges a durable dedicated private receipt",async()=>{
  const m=active();
  const event={id:1,mandate:m.id,work:"w",pool:"one",at:1,result:{status:"TRIPPED",orders:[]}};
  const {ledger,tool,acknowledged}=noticeStream(m,[event]);
  ledger.save.mockImplementationOnce(()=>{}).mockImplementationOnce(()=>{throw Error("storage unavailable");});
  const send=vi.fn((_key:string,_id:string,_text?:string)=>delivered);
  const poll=liveReceipts(ledger as never,{available:()=>true,liveNotice:send,tool} as never,{state:()=>"unavailable"} as never);
  await poll();
  expect(acknowledged.size).toBe(0);
  expect(m.views[0].executions?.[0].delivery).toBeUndefined();
  await poll();
  expect(send.mock.calls.filter(call=>call[2])).toHaveLength(1);
  expect([...acknowledged]).toEqual([1]);
  m.receipts=m.receipts.filter(r=>r.kind!=="message");
  expect(liveDeliveryView([m],1,ledger.noticeCursor()).unresolved).toBe(1);
});

it("rejects unbound events, unverified receipts and group destinations even when status is sent",async()=>{
  const m=active();
  const base={id:1,mandate:m.id,work:"w",pool:"one",at:8,result:{status:"TRIPPED",orders:[]}};
  const {ledger,tool,acknowledged}=noticeStream(m,[base,{...base,id:2},{...base,id:3,pool:"other"},{...base,id:4,work:"other"}]);
  const notify=vi.fn().mockReturnValueOnce({...delivered,verified:false})
    .mockReturnValueOnce({...delivered,channel:{...recipient,chat:-2}});
  const poll=liveReceipts(ledger as never,{available:()=>true,liveNotice:notify,tool} as never,{state:()=>"unavailable"} as never);
  await poll();
  expect(notify).toHaveBeenCalledTimes(2);
  expect(acknowledged.size).toBe(0);
  expect(m.views[0].executions).toHaveLength(2);
  expect(liveDeliveryView([m],1,ledger.noticeCursor()).unresolved).toEqual(4);
});

it("retains the first confirmed private message identity through conflicting lookups",async()=>{
  const m=active();
  const event={id:1,mandate:m.id,work:"w",pool:"one",at:5,result:{status:"TRIPPED",orders:[]}};
  const {ledger,tool,acknowledged}=noticeStream(m,[event],true);
  const notify=vi.fn().mockReturnValueOnce(delivered).mockReturnValue({...delivered,message:44});
  const poll=liveReceipts(ledger as never,{available:()=>true,liveNotice:notify,tool} as never,{state:()=>"unavailable"} as never);
  await poll();await poll();await poll();
  expect(acknowledged.size).toBe(0);
  expect(liveDeliveryView([m],1,ledger.noticeCursor()).items[0]).toMatchObject({status:"unknown",reason:"source_mismatch"});
  expect(notify.mock.calls.every(c=>!c[2])).toBe(true);
  notify.mockReturnValue(delivered);
  await poll();
  expect([...acknowledged]).toEqual([1]);
});

it("pins successful protection to the exchange event time and rolls it back on failed storage",async()=>{
  const m=active(),w=m.work[0];
  const review={verifiedAt:4,product:"spec"} as NonNullable<Work["riskReview"]>;
  w.riskReview=review;
  const event={id:1,mandate:m.id,work:"w",pool:"one",at:10,result:{status:"EXECUTED",intent_protocol:"position_v2",
    orders:[{product:"spec",intent:"protect",state:"REPLACEMENT",protection_only:true,reduce:true,stopOrder:"sl"}]}};
  const {ledger,tool}=noticeStream(m,[event],true);
  ledger.save.mockImplementationOnce(()=>{throw Error("storage unavailable");});
  const poll=liveReceipts(ledger as never,{available:()=>true,liveNotice:vi.fn(),tool} as never,{state:()=>"unavailable"} as never);
  await poll();
  expect(review.confirmedAt).toBeUndefined();
  await poll();
  expect(review.confirmedAt).toBe(10);
  expect(liveDeliveryView([m],1,ledger.noticeCursor()).items[0].protectionConfirmed).toBe(true);
});

it("keeps an interrupted dispatch visible without an exchange event and checks the original alert without resending",async()=>{
  const m=active(),v=m.views[0];
  m.work[0].state="done";
  v.execution={status:"TRIPPED",reason:"PAUSE_UNCONFIRMED",orders:[]};
  const dispatch={id:"r",work:"w",kind:"tool" as const,action:"实盘派单",at:1,ref:"w",status:"TRIPPED",
    dispatchAlert:{status:"pending" as const,channel:recipient}};
  m.receipts.push(dispatch);
  const {ledger,tool}=noticeStream(m,[]);
  const notify=vi.fn(()=>delivered);
  const poll=liveReceipts(ledger as never,{available:()=>true,investmentOwner:()=>1,liveNotice:notify,tool} as never,
    {state:()=>"unavailable"} as never);
  const summary=()=>liveDeliveryView([m],1,ledger.noticeCursor());
  expect(summary().dispatches).toMatchObject([{work:"w",pauseConfirmed:false,delivery:"pending"}]);
  await poll();await poll();
  expect(notify).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledWith("live-unknown-w",m.id,undefined,undefined,recipient);
  expect(summary().dispatches).toMatchObject([{work:"w",pauseConfirmed:false,delivery:"sent"}]);
  expect(liveDeliveryView([m],2).dispatches).toEqual([]);
  expect(JSON.stringify(summary())).not.toContain("Private");
  expect(tool.mock.calls.some(c=>c[1]==="live-notice-ack")).toBe(false);
  v.executions=[{event:9,at:10,result:{status:"RECONCILED",orders:[]}}];
  expect(summary().dispatches).toHaveLength(1);
  v.intent={pool:"one",protocol:"position_v2",targets:[{product:"spec",intent:"reverse"}]} as never;
  const close={client:"leg1",symbol:"P",product:"spec",intent:"reverse" as const,phase:"close",state:"CLOSED",
    reduce:true,order:"first",amount:"10"};
  const open={...close,client:"leg2",phase:"open",reduce:false,state:"PROTECTED",stopOrder:"stop",order:"second"};
  const result={status:"EXECUTED" as const,pool:"one",intent_protocol:"position_v2",orders:[close]};
  v.executions.push({event:10,at:11,result:{...result,status:"RECONCILED"}});
  expect(summary().dispatches).toHaveLength(1);
  v.executions.push({event:11,at:12,result});
  expect(summary().dispatches).toHaveLength(1);
  v.executions.push({event:12,at:13,result:{...result,orders:[close,open]}});
  expect(summary().dispatches).toEqual([]);
});

it("keeps a private stop review pending across a GBrain outage after delivery",async()=>{
  const m=active();
  const event={id:9,mandate:m.id,work:m.work[0].id,pool:"one",at:Date.now(),result:{status:"STOPPED",orders:[
    {symbol:"BTCUSDT",stop:"100",stopSide:"SELL",stopFill:{order:"close",quantity:"1",average:"99",realized:"-1",fees:{USDT:".01"}}}]}};
  const {ledger,tool,events}=noticeStream(m,[event]);
  const publish=vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({state:"committed"});
  const notice=vi.fn(()=>delivered);
  const poll=liveReceipts(ledger as never,
    {available:()=>true,liveNotice:notice,tool} as never,{state:()=>"ready",publish} as never);
  await poll();
  expect(m.views[0].executions?.[0].reviewPending).toBe(true);
  expect(tool).toHaveBeenCalledWith(1,"live-notice-ack",{items:[{id:9,work:"w",mandate:"a",pool:"one"}]});
  await poll();await poll();
  expect(notice).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenLastCalledWith(m,m.views[0],expect.stringContaining("-100.00 bp"),undefined,
    expect.objectContaining({domain:"account",layer:"MEDIUM_TERM",sources:["v","live-1-9"]}));
  expect(m.views[0].executions?.[0].reviewPending).toBeUndefined();
  events.push({...events[0],id:10});
  await poll();
  expect(publish).toHaveBeenCalledTimes(2);
});

it("waits for a committed private take-profit review, and never learns it twice",async()=>{
  const m=active(),at=Date.now();
  const result={status:"TAKE_PROFIT",orders:[{symbol:"BTCUSDT",stop:"92",takeProfit:"110",stopSide:"SELL",
    takeFill:{order:"exit",quantity:"1",average:"110",realized:"10",fees:{USDT:"0.04"}}}]};
  const event={id:11,mandate:m.id,work:m.work[0].id,pool:"one",at,result};
  const {ledger,tool,events}=noticeStream(m,[event]);
  const publish=vi.fn().mockResolvedValueOnce({state:"unconfirmed"}).mockResolvedValue({state:"committed"});
  const notice=vi.fn(()=>delivered);
  const poll=liveReceipts(ledger as never,
    {available:()=>true,liveNotice:notice,tool} as never,{state:()=>"ready",publish} as never);
  await poll();
  expect(notice.mock.calls[0]).toContainEqual(expect.stringContaining("止盈成交"));
  expect(m.views[0].executions?.[0].reviewPending).toBe(true);
  await poll();
  expect(m.views[0].executions?.[0].reviewPending).toBeUndefined();
  expect(publish.mock.calls[1][2]).toContain("take profit, average price 110, deviation from reference 0.00 bp");
  events.push({...events[0],id:12});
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
    expect(kb.visibleRef(m,privateFact.id)).toBe(true);
    m.work[0].expanded=["paper/history"];
    expect(kb.visibleRef(m,privateFact.id)).toBe(false);
    expect(privateFact.state).toBe("committed");
    delete m.work[0].expanded;
    expect(privateFact.accountReceipt).toEqual({entity,requestId:"receipt"});
    m.work.push(...["1","2"].map(id=>({...m.work[0],id,state:"done" as const})));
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
  const m=active(),notify=vi.fn().mockReturnValueOnce({...delivered,status:"unknown",message:undefined}).mockReturnValueOnce(delivered);
  const event={id:5,mandate:m.id,work:m.work[0].id,pool:"one",at:Date.now(),result:{status:"TRIPPED",orders:[]}};
  const {ledger,tool}=noticeStream(m,[event]);
  const open=()=>liveReceipts(ledger as never,
    {available:()=>true,liveNotice:notify,tool} as never,{state:()=>"unavailable"} as never);
  await open()();
  expect(tool.mock.calls.some(c=>c[1]==="live-notice-ack")).toBe(false);
  await open()();await open()();
  expect(notify.mock.calls.map(a=>typeof a[2])).toEqual(["string","undefined"]);
  expect(m.receipts.filter(r=>r.kind==="message").map(r=>r.status)).toEqual(["unknown","sent"]);
  expect(m.views[0].executions).toHaveLength(1);
});

it("sends emergency receipts only via the chief private delivery and waits for acknowledgment",async()=>{
  const m=active(),notify=vi.fn(()=>delivered);
  const event={id:1,mandate:m.id,work:m.work[0].id,pool:"one",at:Date.now(),result:{status:"TRIPPED",orders:[]}};
  const {ledger,tool}=noticeStream(m,[event]);
  const poll=liveReceipts(ledger as never,
    {available:()=>true,liveNotice:notify,tool} as never,{state:()=>"unavailable"} as never);
  await poll();
  expect(notify).toHaveBeenCalledWith("live-1-1",m.id,expect.stringContaining("紧急"),undefined,recipient);
  expect(tool).toHaveBeenCalledWith(1,"live-notice-ack",{items:[{id:1,work:"w",mandate:"a",pool:"one"}]});
  expect((m.views[0] as Report).executions).toHaveLength(1);
});

it("ties private status replies to exactly one current mandate without changing the account or reviving paused work",async()=>{
  const {agency}=await import("./index.ts");
  const dir=mkdtempSync(join(tmpdir(),"mandate-status-"));
  const channel={account:2,chat:31,title:"投资负责人"};
  const old={account:1,chat:31,title:"旧会话"};
  const profile={agent:ROLE_IDS.investChief,goal:"跟踪风险",constraints:"仅观察，不下单。保留现金。",delivery:channel,
    memory:true,timezone:"Asia/Singapore",market:{pool:"one",products:[],interval:900,lookback:120,include:["bars"],required:[]}};
  const item={...active(),id:"aaaa1111",status:"paused",questions:[],studies:[],attachments:[],views:[],work:[],
    revisions:[{version:1,at:1,reason:"",profile}],receipts:[
      {kind:"message",status:"sent",channel:old,ref:"past",action:"Telegram",work:"past"},
      {kind:"message",status:"unknown",channel,ref:"recent",action:"Telegram",work:"recent"},
    ]} as unknown as Mandate;
  let owner=1,onCatalog:(()=>void)|undefined;
  const tool=vi.fn(async(_user:number,name:string)=>{
    if(name==="catalog"){
      onCatalog?.();
      return {pools:[{id:"second",markets:["CRYPTO"]}],products:[{id:"asset",market:"CRYPTO",venue:"market",symbol:"ASSET"}]};
    }
    return {items:[{pool:"one",supported:true,enabled:true}]};
  });
  const host={investmentLead:()=>ROLE_IDS.investChief,agents:()=>[{id:ROLE_IDS.investChief}],models:()=>[],channels:()=>[channel,old],tool};
  const open=()=>agency(dir,host as never,{} as never,()=>true,()=>owner);
  try {
    newLedger(dir).save(item);
    const api=open();
    const group={...channel,chat:-1};
    for(const text of ["/records","/cases","投资 状态","投资 名单","投资 课题","/case aaaa1111 状态"]){
      const reply=await api.incoming({channel:group,event:"group",text,reference:item.id});
      expect(reply?.text).toContain("本人私聊");
      expect(reply).not.toHaveProperty("reference");
      expect(reply?.text).not.toMatch(/aaaa1111|保留现金|跟踪风险|第 1 版/);
    }
    expect(tool).not.toHaveBeenCalled();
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
    const work:Work[]=[1,2,3,4].map(n=>({id:"work"+n,event:"event"+n,task:"task "+n,at:n,state:"done" as const,revision:1,
      parent:n%2===0?"work1":undefined}));
    const views=work.map((w,i):Report=>({id:"v"+(i+1),at:i+1,work:w.id,revision:1,claim:"判断"+(i+1),withdrawn:i===0?5:undefined,
      counter:"Risk",change:"No change",invalidation:"New evidence",uses:[],action:"wait",next:{kind:"none",reason:"Wait."}}));
    const hidden=work.slice(0,2).map(w=>({...w,id:"other-"+w.id,parent:w.parent && "other-"+w.parent}));
    newLedger(dir).save({...persisted(),work:hidden,views:views.slice(0,2).map((v,i)=>({...v,id:"other-"+v.id,work:hidden[i].id}))});
    work.push({id:"pending",event:"waiting",task:"new task",at:5,state:"blocked",revision:1,problem:"new problem"});
    const revised={...profile,market:{...profile.market,pool:"second",products:["asset"]}} as Mandate["revisions"][number]["profile"];
    newLedger(dir).save({...item,id:"bbbb2222",work,views,revisions:[{...item.revisions[0],profile:revised}]});
    const other=open();
    const both=await other.incoming({channel,event:"status2",text:"投资 状态"});
    expect(both && "reference" in both?both.reference:undefined).toBeUndefined();
    expect(both?.text).toContain("/case bbbb2222 按账户边界执行 第1版");
    expect((await other.incoming({...apply,reference:undefined}))?.text).toContain("/case");
    const history=(text:string,reference?:string)=>other.incoming({channel,event:"history",text,reference});
    const records=await history("/records");
    expect(records?.text).not.toMatch(/bbbb2222\/[12]/);
    expect(records?.text).toContain("bbbb2222/3");
    expect((await history("/case bbbb2222/2"))?.text).toContain("没有这一版判断");
    expect((await history("/case bbbb2222/3"))?.text).toContain("bbbb2222/3");
    expect((await history("状态","bbbb2222/v2"))?.text).not.toContain("判断2");
    expect((await history("状态","bbbb2222/v3"))?.text).toContain("bbbb2222/3");
    expect((await history("状态","bbbb2222?work=work2"))?.text).not.toContain("task 2");
    for(const call of tool.mock.calls)expect(call).toEqual([1,"live",{action:"list"}]);
    for(const [text,reference] of [["/cases"],["/case bbbb2222"],["/case ffffffff"],["","bbbb2222?work=pending"]]){
      const result=await other.incoming({channel:old,event:"former",text,reference});
      expect.soft(result?.text).not.toMatch(/跟踪风险|new task|new problem|task 3/);
    }
    expect((await history("/cases"))?.text).toContain("跟踪风险");
    expect((await history("","bbbb2222?work=pending"))?.text).toContain("new task");

    vi.stubEnv("QUANT_ENGINE_ACCOUNT_BINDINGS",'{"local":1}');
    async function post(path:string,body:object,afterRead?:()=>void){
      let status=0;
      await other.route({path:"/api/agency/"+path,method:"POST",req:{},res:{setHeader:vi.fn()},auth:{kind:"loopback"},
        readBody:async()=>{afterRead?.();return body;},json:(_:unknown,code:number)=>{status=code;}} as never);
      return status;
    }
    const action="mandates/bbbb2222/action";
    const submitted=()=>newLedger(dir).persisted("bbbb2222");
    expect.soft(await post(action,{action:"ask",once:true,event:"default",text:"Check the evidence"})).toBe(200);
    expect.soft(submitted().work.find(w=>w.event==="default")?.original).toBe("v3");
    expect.soft(await post("mandates/aaaa1111/action",{action:"ask",once:true,event:"first",text:"Check"})).toBe(200);
    expect.soft(persisted().work.find(w=>w.event==="first")).toBeDefined();
    expect.soft(persisted().work.find(w=>w.event==="first")?.original).toBeUndefined();
    expect(await post(action,{action:"ask",once:true,event:"expired",text:"Check again",view:"v4"})).toBe(409);
    expect(submitted().work.some(w=>w.event==="expired")).toBe(false);
    for(const switchScope of [()=>{owner=2;},()=>{vi.stubEnv("QUANT_ENGINE_ACCOUNT_BINDINGS",'{"local":2}');}]){
      expect.soft(await post("signal-links",{ids:[1]},switchScope)).toBe(403);
      owner=1;vi.stubEnv("QUANT_ENGINE_ACCOUNT_BINDINGS",'{"local":1}');
      onCatalog=switchScope;
      for(const op of ["revise","resume"]){
        const calls=tool.mock.calls.length;
        const status=await post(action,{action:op,version:1,event:"race-"+op,...op==="revise" && {profile:revised}});
        expect(tool.mock.calls.slice(calls)).toEqual([[1,"catalog",undefined]]);
        expect.soft([403,409]).toContain(status);
        owner=1;vi.stubEnv("QUANT_ENGINE_ACCOUNT_BINDINGS",'{"local":1}');
        expect.soft(submitted().status).toBe("paused");
        expect.soft(submitted().revisions).toHaveLength(1);
      }
    }
  } finally { vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true}); }
});

it("blocks indirect paper and unverifiable investment sources before any memory write",async()=>{
  const m=active(),v=m.views[0],source=m.work[0];
  const kb=knowledgeBase({all:()=>[m]} as never,{configured:true,writable:true} as never,{} as Host);
  for(const altered of [{revisit:true},{scenario:{reserve:1}},{trigger:"paper"},{expanded:["paper/old"]}]){
    m.work=[{...source,...altered}];
    await expect(kb.publish(m,v,"Review liquidity")).rejects.toThrow(/证据|模拟/);
  }
  m.work=[];
  await expect(kb.publish(m,v,"Unknown source")).rejects.toThrow(/证据/);
  m.work=[source,{...source,id:"other",trigger:"paper"},{...source,id:"child",parent:"other",stage:"program"}];
  m.views.push({...v,id:"old",work:"other"});
  m.questions=[{id:"due",text:"Review",at:1,event:"outcome:old",view:"old"}];
  for(const ref of ["paper/old","child","history/child","due","old"]){
    await expect(kb.publish(m,v,"Evidence",undefined,{domain:"account",layer:"MEDIUM_TERM",sources:[v.id,ref]}))
      .rejects.toThrow(/证据|模拟/);
  }
  v.uses=[{ref:"old",use:"adopt",reason:"Review"}];
  await expect(kb.publish(m,v,"Indirect",undefined,{domain:"shared",layer:"MEDIUM_TERM",sources:[v.id]}))
    .rejects.toThrow(/证据|模拟/);
  expect(m.knowledge).toHaveLength(0);
});

it("checks the original proof before translating a manual correction and rechecks it on publish",async()=>{
  const m=active(),v=m.views[0];
  const kb=knowledgeBase({all:()=>[m]} as never,{configured:true,writable:true} as never,{} as Host);
  const evidence:MemoryEvidence={work:"w",domain:"account",layer:"MEDIUM_TERM",sources:["v","sample"]};
  const entry={id:"entry",view:v.id,evidence} as Knowledge;
  const sample={...m.work[0],id:"sample",stage:"research",parent:"w",inputs:{sourceMode:"later"}} as Work;
  m.work.push(sample);
  expect(()=>kb.assertEvidence(m,v)).not.toThrow();
  expect(()=>kb.assertEvidence(m,v,evidence)).toThrow(/证据/);
  await expect(kb.publish(m,v,"Updated evidence",entry)).rejects.toThrow(/证据/);
  m.work[0].trigger="paper";
  expect(()=>kb.assertEvidence(m,v)).toThrow(/证据/);
  expect(m.knowledge).toEqual([]);
});
