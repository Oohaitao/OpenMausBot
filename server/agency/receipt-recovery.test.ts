import { expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { legacyProgress, scanIdentity, type ResumeState } from "../../scripts/north-star-state.ts";
import type { Mandate, Receipt, Work } from "../../shared/agency.ts";
import type { Notice } from "./delivery-proof.ts";
import { ROLE_IDS } from "./role-bindings.ts";
import { digest } from "./mandate-db.ts";
import { deliveryRow, installedProof, receiptProof, receiptRecovery, verifiedCutover, verifiedResolution } from "./receipt-recovery.ts";

function sample(){
  const base={
    id:"mandate",owner:1,domain:"investment",status:"active",updated:100,
    revisions:[{version:3,profile:{market:{pool:"scope"}}}],
    views:[{id:"v",work:"work",revision:3}],work:[{id:"work",revision:3,state:"done"}],
    questions:[],receipts:[],scan:{at:90,revision:1,seen:[]},
  } as unknown as Mandate;
  const notice:Notice={id:8,at:125,mandate:"mandate",pool:"scope",work:"work",result:{status:"TRIPPED",orders:[]}};
  const event={event:8,at:125,result:notice.result,reviewPending:false};
  const receipt:Receipt={id:"receipt",work:"work",kind:"tool",action:"交易所回执",at:126,status:"TRIPPED",
    ref:"live-1-8",result:digest(JSON.stringify(event.result))};
  const live={...base,views:[{...base.views[0],executions:[event]}],receipts:[receipt]};
  return {base,notice,live,receipt,event};
}

it("accepts only new, bound receipts without changing prior records or sending anything",()=>{
  const {base,live,notice}=sample();
  const original=JSON.stringify(base);
  const plan=receiptRecovery(base,live,[notice]);
  expect(plan).toMatchObject({added:1,events:1,scans:0});
  expect(JSON.stringify(base)).toBe(original);
  expect(receiptRecovery(live,live,[notice])).toMatchObject({added:0,events:0,scans:0});
});

it("requires a single same-order terminal proof before host recovery, never just a flat balance",()=>{
  const {notice}=sample();
  const prior={client:"c",stopOrder:"11",takeOrder:"12",symbol:"X",reduce:false,state:"PROTECTION_UNKNOWN",amount:"5",
    side:"BUY",before:"0",order:"10",stopClient:"cs",takeClient:"ct",stopSide:"SELL",stopQuantity:"1.00",
    params:{symbol:"X",side:"BUY",type:"LIMIT",price:"5",newOrderRespType:"RESULT",timeInForce:"IOC",quantity:"1",newClientOrderId:"c"},
    stop:"4",takeProfit:"7",mark:"5",average:"5",requested:"1",reference:"5",quantity:"1",fees:{USD:"0.1"},trades:["1"],
    venueStatus:"FILLED",realized:"0",filledAt:110,leverage:2,extra:{frozen:true}};
  const original:Notice={...notice,result:{status:"TRIPPED",reason:"STOP_QUERY_UNKNOWN",orders:[prior]}};
  const fill={order:"13",quantity:"1",average:"4",fees:{USD:"0.1"},trades:["2"],realized:"-1"};
  const order={...prior,state:"STOPPED",stopFill:fill,remainingProtection:"take" as const};
  const done:Notice={...notice,id:9,at:126,result:{status:"STOPPED",pool:notice.pool,orders:[order]}};
  expect(verifiedResolution(original,[done])).toBe(true);
  const record={client:"c",work:notice.work,pool:notice.pool,state:prior.state,immutable:"original",updated:125,order:prior};
  const before={pid:"p",committed:"s",active:"a",quant:{owner:1,mandate:notice.mandate,pool:notice.pool,notices:[original],revision:1,grant:"original",context:"frozen",unknown:original,
    inventory:[record],delivery:[{id:8,delivered:0}]}};
  const after={...before,quant:{...before.quant,unknown:undefined,
    inventory:[{...record,state:order.state,updated:126,order}],notices:[original,done],
    delivery:[...before.quant.delivery,{id:9,delivered:0}]}};
  expect(verifiedCutover(before,after)).toBe(true);
  const service={pid:"later",start:"2",invocation:"next",boot:"boot"};
  const stage:ResumeState={attempt:1,ready:{api:service},web:false};
  expect(legacyProgress(before,2,stage,before,2,34,false)).toBe("waiting");
  expect(legacyProgress(before,2,stage,after,2,34,false)).toBe("resolved");
  expect(()=>legacyProgress(after,2,stage,after,2,34,false)).toThrow();
  const invalid={...before,quant:{...before.quant,unknown:{...original,id:13}}};
  expect(()=>legacyProgress(before,2,stage,invalid,2,34,false)).toThrow();
  stage.terminal=after.quant;
  expect(()=>legacyProgress(before,2,stage,before,2,34,false)).toThrow();
  stage.fallback=service;
  const fallback={...after,pid:service.pid,active:"later",committed:"later"};
  expect(legacyProgress(before,2,stage,fallback,3,0,true)).toBe("committed");
  expect(()=>legacyProgress(before,2,stage,fallback,3,0,false)).toThrow();
  expect(()=>legacyProgress(before,2,stage,fallback,3,1,true)).toThrow();
  expect(()=>legacyProgress(before,2,stage,fallback,2,0,true)).toThrow();
  expect(()=>legacyProgress(before,2,stage,{...fallback,quant:before.quant},3,0,true)).toThrow();
  expect(()=>legacyProgress(before,2,stage,{...fallback,quant:{...after.quant,delivery:[{id:8,delivered:1}]}},3,0,true)).toThrow();
  for(const reused of [{order:fill.order},{trades:fill.trades},{takeFill:fill}]){
    const other={...record,work:"other",client:"other",order:{...prior,client:"other",...reused}};
    expect(verifiedCutover({...before,quant:{...before.quant,inventory:[record,other]}},
      {...after,quant:{...after.quant,inventory:[...after.quant.inventory,other]}})).toBe(false);
  }
  expect(verifiedCutover(before,before)).toBe(false);
  expect(verifiedCutover(after,after)).toBe(true);
  for(const change of [{pid:"new"},{committed:"new"},{active:"new"}])expect(verifiedCutover(before,{...after,...change})).toBe(false);
  for(const change of [{owner:2},{pool:"other"},{mandate:"other"},{context:"changed"},
    {inventory:[{...after.quant.inventory[0],immutable:"wrong"}]},
    {inventory:[{...after.quant.inventory[0],updated:124}]},{inventory:[record]},{inventory:[...after.quant.inventory,record]},{revision:2},{grant:"changed"},{delivery:[{id:8,delivered:1},{id:9,delivered:0}]},
    {delivery:[...before.quant.delivery,{id:9,delivered:1}]},{notices:[done]}])
    expect(verifiedCutover(before,{...after,quant:{...after.quant,...change}})).toBe(false);
  for(const rows of [[],[done,done],[{...done,pool:"other"}],[{...done,work:"other"}],
    [{...done,mandate:"other"}],[{...done,id:8}],[{...done,at:100}],[original]])
    expect(verifiedResolution(original,rows)).toBe(false);
  for(const change of [{pool:undefined},{reason:"invented"},{extra:1}])
    expect(verifiedResolution(original,[{...done,result:{...done.result,...change}}])).toBe(false);
  for(const update of [{extra:{frozen:false}},{stopQuantity:"2"},{params:{...prior.params,price:"6"}},{stop:"4.1"},
    {stopFill:{...fill,order:prior.order}},{stopFill:{...fill,quantity:"1.000000000000000001"}},
    {stopFill:{...fill,quantity:"0"}},{stopFill:{...fill,trades:["1"]}},{stopFill:{...fill,trades:["2","2"]}},
    {stopFill:{...fill,trade:"injected"}},{stopFill:{...fill,fees:{" ":"1"} as Record<string,string>}},{stopFill:{...fill,fees:{USD:" "}}},
    {stopFill:{...fill,realized:"0x1"}},{stopFill:{...fill,order:"0"}},{stopFill:{...fill,average:"Infinity"}},
    {stopFill:{...fill,fees:{USD:"0x10"}}},{feePending:false},{takeFill:fill},{client:"other"},{symbol:"other"},{stopOrder:"different"},{stopFill:undefined},
    {stopFill:{...fill,fees:{} as Record<string,string>}},{stopFill:{...fill,trades:[]}},{remainingProtection:"stop" as const}])
    expect(verifiedResolution(original,[{...done,result:{...done.result,orders:[{...order,...update}]}}])).toBe(false);
  for(const update of [{before:"2"},{stop:"9"},{stopSide:"BUY"},{takeOrder:"11"},{takeClient:"ct2"},
    {average:"5.00000000000000000001"},{params:{...prior.params,reduceOnly:true}},
    {params:{...prior.params,closePosition:"true"}},{params:{...prior.params,positionSide:"SHORT"}},
    {takeProfit:"4.5"},{symbol:""},{trades:["0"]},{fees:{}},{requested:"2"},{params:{...prior.params,newClientOrderId:"b"}},
    {stopQuantity:"0"},{stopQuantity:"01x"},{stopQuantity:"2"},{quantity:"1.000000000000000001"}]){
    expect(verifiedResolution({...original,result:{...original.result,orders:[{...prior,...update}]}},
      [{...done,result:{...done.result,orders:[{...order,...update}]}}])).toBe(false);
  }
  const take={...prior,state:"TAKE_PROFIT",takeFill:{...fill,average:"7"},remainingProtection:"stop" as const};
  expect(verifiedResolution(original,[{...done,result:{...done.result,status:"TAKE_PROFIT",orders:[take]}}])).toBe(true);
});

it("requires exact plain integer delivery flags and a safe event key",()=>{
  expect(deliveryRow({id:1,delivered:0})).toEqual({id:1,delivered:0});
  for(const row of [{id:1,delivered:"0"},{id:1,delivered:false},{id:1,delivered:2},{id:0,delivered:0},
    {id:"1",delivered:1},{id:Number.MAX_SAFE_INTEGER+1,delivered:0}])expect(()=>deliveryRow(row)).toThrow();
});

it.skipIf(!process.env.OMB_L4_AUDIT_DB)("projects a real read-only SQLite record into the cutover comparison",()=>{
  const db=new DatabaseSync(process.env.OMB_L4_AUDIT_DB!,{readOnly:true});
  try{
    const row=db.prepare("SELECT 9 AS id, 0 AS delivered").get()!;
    expect(Object.getPrototypeOf(row)).toBeNull();
    expect(deliveryRow(row)).toStrictEqual({id:9,delivered:0});
  }finally{db.close();}
});

it("checks the complete persisted receipt chain and keeps delivery independent of an execution",()=>{
  const {live,receipt,notice,event}=sample();
  const rows=[{id:8,delivered:0}];
  expect(receiptProof(live,[notice],rows)).toEqual({events:1,acknowledged:0,sent:0,objects:[receipt.result]});
  expect(()=>receiptProof(live,[notice],[{id:8,delivered:1}])).toThrow();
  for(const change of [{receipts:[]},{receipts:[{...receipt,work:"other"}]},
    {receipts:[{...receipt,result:digest("not the original")}]},{receipts:[{...receipt,at:1}]},
    {receipts:[{...receipt,status:"EXECUTED"}]},{receipts:[receipt,{...receipt,id:"other",ref:"live-1-9"}]},
    {receipts:[receipt,{...receipt,id:"duplicate"}]},{views:[{...live.views[0],executions:[event,event]}]},
    {views:[{...live.views[0],executions:[{...event,at:126}]}]},
    {work:[...live.work,...live.work]}])expect(()=>receiptProof({...live,...change},[notice],rows)).toThrow();
  expect(()=>receiptProof(live,[notice,notice],rows)).toThrow();
  expect(()=>receiptProof(live,[{...notice,work:"other"}],rows)).toThrow();
  expect(()=>receiptProof(live,[notice],[])).toThrow();
  expect(()=>receiptProof(live,[notice],[...rows,...rows])).toThrow();
});

it("allows a one-way post-install ACK only for the original event and a proven private message",()=>{
  const {live,event,notice,receipt}=sample();
  const channel={account:1,chat:2,title:"owner"};
  const delivery={status:"sent" as const,channel,message:7};
  const message:Receipt={...receipt,...delivery,kind:"message",action:"大总管紧急告警",id:"sent",at:127,result:undefined};
  const target={...live,views:[{...live.views[0],executions:[{...event,delivery}]}],
    receipts:[receipt,message],work:[{...live.work[0],replyTo:channel}]};
  target.revisions[0].profile.agent=ROLE_IDS.investChief;
  const before={owner:1,pool:"scope",mandate:"mandate",revision:1,grant:"g",context:"h",inventory:[],
    notices:[notice],delivery:[{id:8,delivered:0}]};
  const after={...before,delivery:[{id:8,delivered:1}]};
  expect(installedProof(target,before,after)).toMatchObject({acknowledged:1,sent:1,events:1});
  expect(()=>installedProof(target,after,before)).toThrow();
  expect(()=>installedProof(live,before,after)).toThrow();
  expect(()=>installedProof({...target,work:[{...live.work[0],replyTo:{...channel,chat:9}}]},before,after)).toThrow();
  expect(()=>installedProof(target,before,{...after,grant:"other"})).toThrow();
  expect(()=>installedProof(target,before,{...after,delivery:[{id:9,delivered:1}]})).toThrow();
});

it("fails closed on wrong scope, altered history, missing proof or ambiguous execution",()=>{
  const {base,live,notice,receipt,event}=sample();
  for(const change of [{work:"other"},{mandate:"other"},{id:9},{pool:"other"},{at:0},
    {result:{...notice.result,status:"EXECUTED" as const}}])
    expect(()=>receiptRecovery(base,live,[{...notice,...change}])).toThrow();
  for(const change of [{status:"closed" as const},{owner:2},{updated:101},{receipts:[]},
    {receipts:[receipt,receipt]},{receipts:[{...receipt,result:"wrong"}]},
    {receipts:[{...receipt,kind:"message" as const}]},{views:[{...live.views[0],executions:[{...event,reviewPending:true}]}]},
    {work:[{...base.work[0],state:"running" as const}]},{work:[...base.work,{state:"running"} as Work]}])
    expect(()=>receiptRecovery(base,{...live,...change},[notice])).toThrow();
  expect(()=>receiptRecovery(live,base,[notice])).toThrow();
});

it("limits scan recovery to a single unexecuted question with matching read receipts",()=>{
  const {base,live,notice}=sample();
  const w:Work={id:"scan",event:"scan:one",task:"Review.",revision:3,state:"running",trigger:"scan",at:130,
    original:"v",question:"q",scanEvents:[{id:"one"} as never]};
  const q={id:"q",event:w.event,text:w.task,view:w.original,at:w.at};
  const rows:Receipt[]=[
    {id:"open",work:"scan",kind:"event",action:w.task,ref:w.event,at:130,status:"accepted"},
    {id:"read",work:"scan",kind:"tool",action:"自主巡查",status:"returned",at:131,result:digest("read")},
  ];
  const next={...live,scan:{...base.scan!,at:130},work:[...live.work,w],questions:[q],receipts:[...live.receipts,...rows]};
  expect(receiptRecovery(base,next,[notice])).toMatchObject({scans:1,added:3,events:1});
  const proof=scanIdentity(next,w.id);
  const advanced={...next,work:[...live.work,{...w,state:"done" as const,scanEvents:[...w.scanEvents!,{id:"later"} as never]}],
    questions:[{...q,disposition:"Answered"}]};
  expect(scanIdentity(advanced,w.id,proof.events)).toEqual(proof);
  for(const change of [{questions:[]},{questions:[q,q]},{work:live.work},{questions:[{...q,event:"scan:other"}]},
    {work:[...live.work,{...w,question:"other"}]},{work:[...live.work,{...w,original:"other"}]}])
    expect(()=>scanIdentity({...next,...change},w.id,proof.events)).toThrow();
  for(const change of [{questions:[{...q,at:q.at+1}]},{views:[{...live.views[0],work:"different"}]},
    {work:[...live.work,{...w,scanEvents:[{id:"new"} as never]}]}])
    expect(scanIdentity({...next,...change},w.id,proof.events)).not.toEqual(proof);
  for(const change of [{questions:[]},{scan:base.scan},{questions:[{...q,view:"other"}]},
    {work:[...live.work,{...w,once:true}]},{work:[...live.work,{...w,revision:4}]},
    {work:[...live.work,{...w,savedReport:"model"}]},{receipts:[...next.receipts,{...rows[0],id:"call",kind:"model" as const}]}])
    expect(()=>receiptRecovery(base,{...next,...change},[notice])).toThrow();
});
