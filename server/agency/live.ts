import { executionReasons, type Execution, type Mandate, type Observation, type Report, type Work } from "../../shared/agency.ts";
import type { Host } from "./host.ts";
import type { KnowledgeBase } from "./knowledge.ts";
import { current, receipt, type Ledger } from "./ledger.ts";
import { ready, type Jobs } from "./research-jobs.ts";

export function formalWork(m:Mandate,w:Work) {
  const p=current(m).profile;
  return m.domain==="investment" && !!m.owner && m.status==="active" && !!p.market && ready(m,w) &&
    !w.once && !w.parent && !w.stage && !w.revisit && !w.scenario && !w.observationOnly && w.trigger!=="ask" &&
    (!p.until || p.until>Date.now());
}

export async function executeProposal(m:Mandate,w:Work,v:Report,obs:Observation,jobs:Jobs,host:Host,ledger:Ledger) {
  const auth=v.risk?.authorization;
  if(!auth || !formalWork(m,w) || !v.intent || v.intent.pool!==current(m).profile.market?.pool)return;
  if(v.risk?.conflicts?.length || v.risk?.missing?.length){
    v.execution={status:"REJECTED",reason:(v.risk.conflicts?.[0]??v.risk.missing?.[0]),orders:[]};
    return;
  }
  if(!v.risk?.status.startsWith("OBSERVATION_"))return;
  const started=obs.fetched_at*1000;
  if(started<auth.updated || !v.risk.valid_until || v.risk.valid_until*1000<=Date.now()){
    v.execution={status:"REJECTED",reason:"INTENT_OR_SNAPSHOT_STALE",orders:[]};
    return;
  }
  if(host.settingsError?.() || (host.defaults()?.tradeListRevision??0)!==(w.tradeListRevision??0))
    throw new Error("交易名单已变化，未执行旧目标");
  const snapshot=jobs.riskInput(w,v.intent.targets);
  const data={mode:"formal",mandate:m.id,work:w.id,started,revision:auth.revision,targets:v.intent.targets,
    ...jobs.funds(m,w),assessment_scope:current(m).profile.assessmentScope??"ACCOUNT",
    expires_at:Math.floor(v.intent.expiresAt/1000)};
  // A crash can replay the model receipt. The durable key is the work, never the transient report UUID.
  const row=receipt(m,w,{kind:"tool",action:"实盘派单",status:"requested",ref:w.id,input:ledger.artifact({...data,snapshot})});
  ledger.save(m);
  try {
    v.execution=await host.tool<Execution>(m.owner!,"execute",{...data,snapshot:ledger.read(snapshot)});
  } catch {
    // Ambiguous transport outcome. Pause first, never rerun a POST to find out what happened.
    const paused=await host.tool(m.owner!,"live",{action:"pause",pool:v.intent.pool}).catch(()=>undefined);
    v.execution={status:"TRIPPED",reason:paused?"DISPATCH_UNKNOWN":"PAUSE_UNCONFIRMED",orders:[]};
    host.liveNotice?.("live-unknown-"+w.id,m.id,paused?"紧急 · 派单状态不明，已暂停该资金池，请核对交易所。":
      "紧急 · 派单状态和暂停均未确认，请立即核对交易所。");
  }
  row.status=v.execution.status;
  row.result=ledger.artifact(v.execution);
  v.risk.orders_sent=v.execution.orders.filter(o=>o.order).length;
  ledger.save(m);
}

type Notice={id:number; mandate:string; pool:string; work:string; at:number; result:Execution};
function brief(event:Notice){
  const r=event.result;
  const title={TRIPPED:"紧急 · 实盘已熔断，请立即核对保护单",EXECUTED:"实盘成交",PARTIAL:"未全部成交，已停止后续派单",
    STOPPED:"止损成交",RECONCILED:"交易所对账更新",PENDING:"等待核对",OBSERVATION:"观察",REJECTED:"拒单，退回重议"}[r.status];
  const headline=r.status==="EXECUTED" && r.orders.every(o=>o.protection_only)?"保护单已更新":title;
  return [headline+" · "+event.pool.slice(0,8),r.reason && (executionReasons[r.reason]??r.reason),...r.orders.map(o=>{
    const f=o.stopFill??o;
    return [o.symbol,o.stopFill?o.stopSide:o.side,f.order?"订单 "+f.order:o.state,f.quantity && "成交 "+f.quantity,f.average && "均价 "+f.average,
      f.fees?"手续费 "+Object.entries(f.fees).map(([asset,v])=>v+" "+asset).join(" "):o.feePending?"手续费待核对":"",
      o.stopOrder && "止损单 "+o.stopOrder].filter(Boolean).join(" · ");
  })].filter(Boolean).join("\n");
}

const closingFills=(result:Execution)=>result.orders.filter(o=>o.stopFill || o.reduce && Number(o.quantity)>0 && !o.feePending);
export function liveReceipts(ledger:Ledger,host:Host,memory:KnowledgeBase) {
  let busy=false,reviewing=false;
  // Keep review progress on the original receipt, independent of Telegram delivery.
  async function review(m:Mandate){
    if(!current(m).profile.memory || memory.state()!=="ready")return;
    for(const v of m.views)for(const event of v.executions??[]){
      if(!event.reviewPending || v.withdrawn)continue;
      const work=m.work.find(w=>w.id===v.work);
      if(!work)continue;
      const summary=closingFills(event.result).map(o=>{
        const fill=o.stopFill??o;
        const ref=Number(o.stopFill?o.stop:o.reference);
        const slippage=ref && fill.average?((Number(fill.average)/ref-1)*10000).toFixed(2)+" bp":"待核对";
        return o.symbol+" "+(o.stopFill?"止损":"减仓或平仓")+"，均价 "+fill.average+"，相对参考价偏差 "+slippage+
          "，已实现损益 "+(fill.realized??"待核对")+"，手续费 "+(fill.fees?JSON.stringify(fill.fees):"待核对");
      }).join("。");
      const key="live-"+m.owner+"-"+event.event;
      const item=await memory.publish(m,v,"成交复盘 · "+summary+"。复核原判断的证伪线 · "+v.invalidation,
        undefined,{domain:"account",layer:"MEDIUM_TERM",work:v.work,sources:[v.id,key]}).catch(()=>undefined);
      if(!item)return;
      if(v.snapshot)await memory.learnExecution(m,v,event.event);
      delete event.reviewPending;
      receipt(m,work,{kind:"memory",action:"成交复盘",ref:key,status:item.state});
      ledger.save(m);
    }
  }
  async function poll(owner:number){
    const events=await host.tool<Notice[]>(owner,"live-events",{acknowledge:[]});
    const acknowledge:number[]=[];
    for(const e of events){
      const m=ledger.get(e.mandate);
      if(!m || m.owner!==owner || current(m).profile.market?.pool!==e.pool)continue;
      const w=m.work.find(x=>x.id===e.work), v=m.views.find(x=>x.work===e.work);
      const key="live-"+owner+"-"+e.id;
      const emergency=e.result.status==="TRIPPED";
      const notice=emergency?host.liveNotice?.(key,m.id,brief(e)):host.liveNotice?.(key,m.id,brief(e),current(m).profile.agent);
      if(!w || !v)continue;
      if(!v.executions?.some(x=>x.event===e.id)){
        const fillKey=(o:Execution["orders"][number])=>o.symbol+":"+(o.stopFill?.order??o.order);
        const seen=new Set(v.executions?.flatMap(event=>closingFills(event.result).map(fillKey)));
        (v.executions??=[]).push({at:e.at,event:e.id,result:e.result,
          reviewPending:current(m).profile.memory && closingFills(e.result).some(o=>!seen.has(fillKey(o)))});
        receipt(m,w,{kind:"tool",action:"交易所回执",status:e.result.status,ref:key,result:ledger.artifact(e.result)});
        ledger.save(m);
      }
      if(notice?.status==="sent"){
        if(!m.receipts.some(r=>r.kind==="message" && r.ref===key && r.status==="sent")){
          receipt(m,w,{kind:"message",action:emergency?"大总管紧急告警":"投资成交与执行简报",
            status:"sent",ref:key,message:notice.message,channel:notice.channel});
          ledger.save(m);
        }
        acknowledge.push(e.id);
      }
    }
    if(acknowledge.length)await host.tool(owner,"live-events",{acknowledge});
  }
  return async()=>{
    if(busy || !host.available())return;
    const mandates=ledger.all().filter(m=>m.domain==="investment");
    busy=true;
    try {
      for(const owner of new Set(mandates.map(m=>m.owner)))if(owner)await poll(owner);
    } finally {busy=false;}
    if(reviewing)return;
    reviewing=true;
    try {
      for(const m of mandates)await review(m);
    } finally {reviewing=false;}
  };
}
