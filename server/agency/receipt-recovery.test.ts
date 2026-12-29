import { expect, it } from "vitest";
import type { Mandate, Receipt, Work } from "../../shared/agency.ts";
import type { Notice } from "./delivery-proof.ts";
import { digest } from "./mandate-db.ts";
import { receiptRecovery, verifiedCutover, verifiedResolution } from "./receipt-recovery.ts";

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
  const prior={client:"c",stopOrder:"s",takeOrder:"t",symbol:"X",reduce:false,state:"PROTECTION_UNKNOWN",amount:"1"};
  const original:Notice={...notice,result:{status:"TRIPPED",reason:"STOP_QUERY_UNKNOWN",orders:[prior]}};
  const fill={order:"closed",quantity:"1",average:"5",fees:{USD:"0.1"},trades:["fill"],realized:"1"};
  const order={...prior,state:"STOPPED",stopFill:fill,remainingProtection:"take" as const};
  const done:Notice={...notice,id:9,at:126,result:{status:"STOPPED",orders:[order]}};
  expect(verifiedResolution(original,[done])).toBe(true);
  const record={client:"c",work:notice.work,pool:notice.pool,state:prior.state,hash:"pending",order:prior};
  const before={pid:"p",committed:"s",active:"a",quant:{notices:[original],revision:1,grant:"original",unknown:original,
    inventory:[record],delivery:[{id:8,delivered:0}]}};
  const after={...before,quant:{...before.quant,unknown:undefined,
    inventory:[{...record,state:order.state,hash:"confirmed",order}],notices:[original,done],
    delivery:[...before.quant.delivery,{id:9,delivered:0}]}};
  expect(verifiedCutover(before,after)).toBe(true);
  expect(verifiedCutover(before,before)).toBe(false);
  expect(verifiedCutover(after,after)).toBe(true);
  for(const change of [{pid:"new"},{committed:"new"},{active:"new"}])expect(verifiedCutover(before,{...after,...change})).toBe(false);
  for(const change of [{inventory:[record]},{inventory:[...after.quant.inventory,record]},{revision:2},{grant:"changed"},{delivery:[{id:8,delivered:1},{id:9,delivered:0}]},
    {delivery:[...before.quant.delivery,{id:9,delivered:1}]},{notices:[done]}])
    expect(verifiedCutover(before,{...after,quant:{...after.quant,...change}})).toBe(false);
  for(const rows of [[],[done,done],[{...done,pool:"other"}],[{...done,work:"other"}],
    [{...done,mandate:"other"}],[{...done,id:8}],[{...done,at:100}],[original]])
    expect(verifiedResolution(original,rows)).toBe(false);
  for(const update of [{client:"other"},{symbol:"other"},{stopOrder:"different"},{stopFill:undefined},
    {stopFill:{...fill,fees:{}}},{stopFill:{...fill,trades:[]}},{remainingProtection:"stop" as const}])
    expect(verifiedResolution(original,[{...done,result:{...done.result,orders:[{...order,...update}]}}])).toBe(false);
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
  for(const change of [{questions:[]},{scan:base.scan},{questions:[{...q,view:"other"}]},
    {work:[...live.work,{...w,once:true}]},{work:[...live.work,{...w,revision:4}]},
    {work:[...live.work,{...w,savedReport:"model"}]},{receipts:[...next.receipts,{...rows[0],id:"call",kind:"model" as const}]}])
    expect(()=>receiptRecovery(base,{...next,...change},[notice])).toThrow();
});
