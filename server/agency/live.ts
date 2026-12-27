import { executionReasons, observationMandate, investmentMode, type Execution, type Mandate, type Observation, type Report, type Work } from "../../shared/agency.ts";
import type { Host } from "./host.ts";
import type { KnowledgeBase } from "./knowledge.ts";
import { current, receipt, type Ledger } from "./ledger.ts";
import { ready, type Jobs } from "./research-jobs.ts";

export function formalWork(m:Mandate,w:Work) {
  const p=current(m).profile;
  return m.domain==="investment" && !!m.owner && m.status==="active" && !!p.market && ready(m,w) &&
    !observationMandate(p) &&
    !w.once && !w.parent && !w.stage && !w.revisit && !w.scenario && !w.observationOnly && w.trigger!=="ask" && w.trigger!=="paper" &&
    (!p.until || p.until>Date.now());
}

// A refresh may replace timestamps, never the price basis, target, or research evidence.
export function changedPremise(old:Observation, fresh:Observation, ids:string[]) {
  const positions=(o:Observation)=>o.portfolio.positions?.map(item=>{
    const p=item as Record<string,unknown>;
    return JSON.stringify([p.venue_symbol,p.position_side,p.quantity]);
  }).sort();
  const orders=(o:Observation)=>o.portfolio.orders?.map(item=>{
    const p=item as Record<string,unknown>;
    return JSON.stringify([p.order_id,p.venue_symbol,p.order_scope,p.position_side,p.side,p.order_type,p.price,p.quantity,p.trigger_price,p.reduce_only,p.close_position]);
  }).sort();
  if(old.scope.pool!==fresh.scope.pool || old.scope.interval!==fresh.scope.interval ||
      old.scope.feeBps!==fresh.scope.feeBps || old.scope.slippageBps!==fresh.scope.slippageBps ||
      JSON.stringify(old.scope.target_products)!==JSON.stringify(fresh.scope.target_products) ||
      old.accountGrant?.revision!==fresh.accountGrant?.revision || !fresh.accountGrant?.enabled || !fresh.accountGrant.supported)
    return "GRANT_CHANGED";
  if(old.portfolio.status!=="AVAILABLE" || fresh.portfolio.status!=="AVAILABLE" ||
      !old.portfolio.positions || !old.portfolio.orders || !fresh.portfolio.positions || !fresh.portfolio.orders)return "CAPITAL_UNAVAILABLE";
  if(JSON.stringify(positions(old))!==JSON.stringify(positions(fresh)))return "POSITION_CHANGED";
  if(JSON.stringify(orders(old))!==JSON.stringify(orders(fresh)))return "ORDERS_CHANGED";
  if(JSON.stringify(old.portfolio.limits)!==JSON.stringify(fresh.portfolio.limits) ||
      JSON.stringify(old.portfolio.accounts)!==JSON.stringify(fresh.portfolio.accounts))return "RISK_OR_BINDING_CHANGED";
  for(const field of ["venue_reported_equity","venue_reported_available","venue_reported_margin"])
    if(old.portfolio[field]==null || fresh.portfolio[field]==null || Number(old.portfolio[field])!==Number(fresh.portfolio[field]))return "CAPITAL_CHANGED";
  for(const id of ids){
    const before=old.instruments.find(i=>i.product.id===id), after=fresh.instruments.find(i=>i.product.id===id);
    if(!before || !after || JSON.stringify(before.product)!==JSON.stringify(after.product))return "INSTRUMENT_CHANGED";
    for(const key of ["step_size","min_qty","min_notional","tick_size","venue_leverage"] as const)
      if(before.trading_terms?.[key]!==after.trading_terms?.[key])return "ORDER_TERMS_CHANGED";
    const fx=(x:Observation["instruments"][number])=>(x.fx as {quote_to_usd?:number}|null)?.quote_to_usd;
    if(!fx(before) || fx(before)!==fx(after))return "FX_CHANGED";
    const last=before.data.bars?.at(-1);
    if(!last || JSON.stringify(last)!==JSON.stringify(after.data.bars?.at(-1)))return "PREMISE_CHANGED";
    if(last.source && last.source!==before.product.venue &&
        before.quote?.ticker?.last_price!==after.quote?.ticker?.last_price)return "PREMISE_CHANGED";
    for(const source of old.scope.include)if(source!=="bars" &&
        JSON.stringify(before.data[source])!==JSON.stringify(after.data[source]))return "PREMISE_CHANGED";
  }
}

export async function executeProposal(m:Mandate,w:Work,v:Report,obs:Observation,jobs:Jobs,host:Host,ledger:Ledger,checkMemory?:()=>void) {
  const {intent,risk}=v;
  if(!intent || !risk || intent.pool!==current(m).profile.market?.pool)return;
  const auth=risk.authorization;
  const mode=investmentMode(current(m).profile,m.status,risk.accountGrant,w,host.settingsError?.());
  function refuse(reason:string) {
    v.execution={status:"REJECTED",reason,orders:[]};
    if(v.preflight)v.preflight.difference=reason;
  }
  const issue=risk.conflicts?.[0]??risk.missing?.[0];
  if(!auth || !mode.eligible || !formalWork(m,w) || !obs.accountGrant?.enabled || !obs.accountGrant.supported ||
      obs.accountGrant.revision!==auth.revision || mode.grantRevision!==auth.revision){
    if(issue)return refuse(issue);
    v.execution={status:"OBSERVATION",reason:mode.eligible?"GRANT_CHANGED":mode.reason,orders:[]};
    return;
  }
  if(risk.warnings?.includes("OBSERVATION_ONLY_CONTRACT"))return refuse("UNSUPPORTED_CONTRACT");
  if(risk.conflicts?.length || risk.missing?.some(code=>!["CAPITAL_STALE","FX_MISSING_OR_STALE","PRICE_MISSING_OR_STALE"].includes(code)))
    return refuse(issue!);
  const started=obs.fetched_at*1000;
  if(started<auth.updated || !intent.expiresAt || intent.expiresAt<=Date.now())return refuse("INTENT_OR_SNAPSHOT_STALE");
  const scopeChanged=()=>host.settingsError?.() || (host.defaults()?.tradeListRevision??0)!==(w.tradeListRevision??0);
  if(scopeChanged())return refuse("TRADE_LIST_CHANGED");
  let snapshot=jobs.riskInput(w,intent.targets);
  if(issue || obs.as_of*1000+120000<=Date.now() || (risk.valid_until??0)*1000<=Date.now()){
    // Keep the original judgment and its references intact. Never renew the intent itself.
    v.preflight={original:risk};
    const original=ledger.read<Observation>(snapshot), products=intent.targets.map(t=>t.product);
    try {
      const fresh=await jobs.tool<Observation>(m,w,"snapshot",{...original.scope,products});
      snapshot=v.preflight.snapshot=ledger.artifact(fresh);
      if(!formalWork(m,w) || scopeChanged())return refuse("RISK_OR_BINDING_CHANGED");
      const difference=changedPremise(original,fresh,products);
      if(difference)return refuse(difference);
      v.risk=await jobs.assess(m,w,intent.targets,intent.expiresAt,snapshot);
      v.risk.modeState=investmentMode(current(m).profile,m.status,v.risk.accountGrant,w,host.settingsError?.());
      if(!v.risk.modeState.eligible || v.risk.authorization?.revision!==auth.revision)return refuse("GRANT_CHANGED");
      const remaining=v.risk.conflicts?.[0]??v.risk.missing?.[0];
      if(remaining)return refuse(remaining);
    } catch {return refuse("REFRESH_UNAVAILABLE");}
  }
  if(!formalWork(m,w) || scopeChanged())return refuse("RISK_OR_BINDING_CHANGED");
  if(!v.risk?.status.startsWith("OBSERVATION_") || !v.risk.valid_until ||
      v.risk.valid_until*1000<=Date.now() || intent.expiresAt<=Date.now())return refuse("INTENT_OR_SNAPSHOT_STALE");
  checkMemory?.();
  const data={mode:"formal",mandate:m.id,work:w.id,started,revision:auth.revision,targets:intent.targets,
    ...jobs.funds(m,w),assessment_scope:current(m).profile.assessmentScope??"ACCOUNT",
    expires_at:Math.floor(intent.expiresAt/1000)};
  // A crash can replay the model receipt. The durable key is the work, never the transient report UUID.
  const row=receipt(m,w,{kind:"tool",action:"实盘派单",status:"requested",ref:w.id,input:ledger.artifact({...data,snapshot})});
  ledger.save(m);
  try {
    v.execution=await host.tool<Execution>(m.owner!,"execute",{...data,snapshot:ledger.read(snapshot)});
  } catch {
    // Ambiguous transport outcome. Pause first, never rerun a POST to find out what happened.
    const paused=await host.tool(m.owner!,"live",{action:"pause",pool:intent.pool}).catch(()=>undefined);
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
        const slippage=ref && fill.average?((Number(fill.average)/ref-1)*10000).toFixed(2)+" bp":"unverified";
        return o.symbol+" "+(o.stopFill?"stop":"reduce or close")+", average price "+fill.average+", deviation from reference "+slippage+
          ", realized P&L "+(fill.realized??"unverified")+", fees "+(fill.fees?JSON.stringify(fill.fees):"unverified");
      }).join(". ");
      const key="live-"+m.owner+"-"+event.event;
      const item=await memory.publish(m,v,"Execution review. "+summary+". Recheck the original invalidation criteria in view "+v.id,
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
      const previous=m.receipts.findLast(r=>r.kind==="message" && r.ref===key);
      // A lost acknowledgment only permits a lookup of the original outbox entry, never another send.
      const line=previous?undefined:brief(e);
      const notice=previous?.status==="sent"?undefined:emergency?host.liveNotice?.(key,m.id,line):
        host.liveNotice?.(key,m.id,line,current(m).profile.agent);
      if(!w || !v)continue;
      if(!v.executions?.some(x=>x.event===e.id)){
        const fillKey=(o:Execution["orders"][number])=>o.symbol+":"+(o.stopFill?.order??o.order);
        const seen=new Set(v.executions?.flatMap(event=>closingFills(event.result).map(fillKey)));
        (v.executions??=[]).push({at:e.at,event:e.id,result:e.result,
          reviewPending:current(m).profile.memory && closingFills(e.result).some(o=>!seen.has(fillKey(o)))});
        receipt(m,w,{kind:"tool",action:"交易所回执",status:e.result.status,ref:key,result:ledger.artifact(e.result)});
        ledger.save(m);
      }
      if(notice && previous?.status!==notice.status && previous?.status!=="sent"){
        receipt(m,w,{kind:"message",action:emergency?"大总管紧急告警":"投资成交与执行简报",
          status:notice.status,ref:key,message:notice.message,channel:notice.channel});
        ledger.save(m);
      }
      if(notice?.status==="sent" || previous?.status==="sent")acknowledge.push(e.id);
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
