import { consistentDelivery, deliveryProof, dispatchKey, noticeBinding, noticeKey, privateRecipient, reconciliationProof, type Notice, type NoticeCursor, type NoticePage, type NoticeRef } from "./delivery-proof.ts";
import { isDeepStrictEqual } from "node:util";
import { ROLE_IDS, authorizedLead } from "./role-bindings.ts";
import { executionReasons, observationMandate, investmentMode, isReserveReview, type Execution, type Holding, type Mandate, type Observation, type Receipt, type Report, type Work } from "../../shared/agency.ts";
import { reserveMatches } from "../life/commitments.ts";
import type { Host } from "./host.ts";
import type { KnowledgeBase } from "./knowledge.ts";
import { current, receipt, type Ledger } from "./ledger.ts";
import { ready, type Jobs } from "./research-jobs.ts";
import { INTENT_PROTOCOL, assessAgreement, canonicalTargets, decimalEqual, validDecimal } from "./intent.ts";
import { confirmReview, reviewScopeValid } from "./position-review.ts";
import { paperWork } from "./records.ts";
import { sameAccountRisk } from "./account-risk.ts";

export function formalWork(m:Mandate,w:Work) {
  const p=current(m).profile;
  return m.domain==="investment" && !!m.owner && m.status==="active" && !!p.market && ready(m,w) &&
    !observationMandate(p) && !isReserveReview(w) &&
    !w.once && !w.parent && !w.stage && !w.revisit && !w.scenario && !w.observationOnly &&
    !["ask","paper","research","review"].includes(w.trigger??"") && !paperWork(m,w.id) &&
    (!p.until || p.until>Date.now());
}

export function refreshDependencies(m:Mandate,w:Work,v:Report) {
  if(w.wake || w.hit || w.scanEvents?.length || w.evidence?.length ||
      m.work.some(c=>c.parent===w.id && c.stage && !["memory_read","memory_search","measure"].includes(c.stage)))return;
  return new Set([...v.uses.map(u=>u.ref),...w.expanded??[],...w.activeRead??[]]);
}

export function changedPremise(old:Observation, fresh:Observation, targets:Pick<Holding,"product"|"quantity"|"weight">[],
  dependencies?:Set<string>) {
  const exact=targets.length>0 && targets.every(t=>typeof t.quantity==="string" && t.quantity.trim() && t.weight==null);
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
      old.accountGrant?.account_id!==fresh.accountGrant?.account_id ||
      old.accountGrant?.revision!==fresh.accountGrant?.revision || !fresh.accountGrant?.enabled || !fresh.accountGrant.supported)
    return "GRANT_CHANGED";
  if(old.portfolio.status!=="AVAILABLE" || fresh.portfolio.status!=="AVAILABLE" ||
      !old.portfolio.positions || !old.portfolio.orders || !fresh.portfolio.positions || !fresh.portfolio.orders)return "CAPITAL_UNAVAILABLE";
  if(JSON.stringify(positions(old))!==JSON.stringify(positions(fresh)))return "POSITION_CHANGED";
  if(JSON.stringify(orders(old))!==JSON.stringify(orders(fresh)))return "ORDERS_CHANGED";
  const selected=old.accountGrant?.account_id;
  if([old,fresh].some(o=>(o.portfolio.execution_account_id??null)!==(selected??null)))return "RISK_OR_BINDING_CHANGED";
  const accounts=(o:Observation)=>selected==null?o.portfolio.accounts:o.portfolio.accounts.filter(a=>a.id===selected);
  const priorAccounts=accounts(old),currentAccounts=accounts(fresh);
  if(selected!=null && priorAccounts.length!==1 || JSON.stringify(priorAccounts)!==JSON.stringify(currentAccounts) ||
      JSON.stringify(old.portfolio.limits)!==JSON.stringify(fresh.portfolio.limits))return "RISK_OR_BINDING_CHANGED";
  for(const field of ["venue_reported_equity","venue_reported_available","venue_reported_margin"]){
    const before=old.portfolio[field],after=fresh.portfolio[field];
    if(!validDecimal(before) || !validDecimal(after))return "CAPITAL_UNAVAILABLE";
    // Only fixed lots can keep their size across a balance refresh. Reprice risk before dispatch.
    if(!decimalEqual(before,after) && (!exact || field==="venue_reported_margin"))return "CAPITAL_CHANGED";
  }
  for(const {product:id} of targets){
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
    const index=old.instruments.indexOf(before);
    for(const source of old.scope.include){
      if(source==="bars")continue;
      if(exact && dependencies && (source==="book" || source==="derivatives") &&
          !old.scope.required.includes(source) && !dependencies.has(index+"."+source))continue;
      if(JSON.stringify(before.data[source])!==JSON.stringify(after.data[source]))return "PREMISE_CHANGED";
    }
  }
}

type DispatchRecord = {mode:string; owner?:number; mandate:string; work:string; snapshot:string;
  proposal?:string; intent_protocol?:string; targets:Holding[]; expires_at:number; revision:number};

// Historical evidence is bound to the original mandate revision and frozen input.
// No current role, grant, snapshot refresh or transport is needed to read it.
export function priorDispatch(m:Mandate,w:Work,ledger:Pick<Ledger,"read">,report?:Report) {
  const rows=m.receipts.filter(r=>r.work===w.id && r.kind==="tool" && r.action==="实盘派单");
  if(!rows.length)return;
  const pending:Execution={status:"PENDING",reason:"PRIOR_ORDER_UNCONFIRMED",orders:[]};
  const [row]=rows;
  try {
    if(rows.length!==1 || !row.input || row.ref!==w.id || m.domain!=="investment" || !m.owner)return {execution:pending};
    const data=ledger.read<DispatchRecord>(row.input);
    const saved=data.proposal?ledger.read<Report>(data.proposal):undefined;
    const view=saved??report, intent=view?.intent;
    const pool=m.revisions.find(r=>r.version===w.revision)?.profile.market?.pool;
    if(!view || !intent || !pool || view.work!==w.id || view.revision!==w.revision || view.snapshot!==w.snapshot ||
      data.mode!=="formal" || data.mandate!==m.id || data.work!==w.id || intent.pool!==pool ||
      data.intent_protocol!==intent.protocol || (data.proposal || data.owner!=null) && data.owner!==m.owner ||
      data.expires_at!==Math.floor(intent.expiresAt/1000) || !isDeepStrictEqual(data.targets,intent.targets) ||
      report && (report.work!==w.id || report.revision!==w.revision || report.intent?.pool!==pool ||
        report.intent.protocol!==intent.protocol || report.intent.expiresAt!==intent.expiresAt ||
        !isDeepStrictEqual(report.intent.targets,intent.targets) || !isDeepStrictEqual(report.intent.accounts,intent.accounts)))
      return {execution:pending};
    const basis=ledger.read<Observation>(data.snapshot);
    const account=basis.accountGrant?.account_id;
    if(basis.scope.pool!==pool || basis.portfolio.pool!==pool || !account || !Number.isSafeInteger(account) ||
      account<1 || !intent.accounts.includes(account) || account!==basis.portfolio.execution_account_id ||
      basis.accountGrant?.revision!==data.revision ||
      !isDeepStrictEqual(basis.portfolio.accounts.map(a=>a.id).sort(),[...intent.accounts].sort()) ||
      saved && ((saved.preflight?.refreshed??saved.risk)?.snapshot_id!==basis.id ||
        saved.risk?.accountGrant?.account_id!==basis.accountGrant?.account_id))return {execution:pending};
    if(!row.result)return {execution:pending,saved};
    const execution=ledger.read<Execution>(row.result);
    const localTrip=execution.status==="TRIPPED" && !execution.orders.length &&
      ["DISPATCH_UNKNOWN","PAUSE_UNCONFIRMED"].includes(execution.reason??"");
    if(execution.status!==row.status || execution.pool && execution.pool!==pool || !Array.isArray(execution.orders) ||
      !localTrip && execution.intent_protocol!==intent.protocol)return {execution:pending,saved};
    return {execution,saved,at:row.elapsedMs==null?undefined:row.at+row.elapsedMs};
  }catch{return {execution:pending};}
}

// A lost response may never restart the planning loop or replay a side effect.
export function recoverDispatch(m:Mandate,w:Work,ledger:Ledger) {
  if(w.state!=="running" || w.stage || m.views.some(v=>v.work===w.id))return false;
  const prior=priorDispatch(m,w,ledger);
  if(!prior)return false;
  const view=prior.saved;
  if(!view){
    w.state="blocked";w.problem="派单原件不完整，仅可按原工作核对";
    ledger.save(m);
    return true;
  }
  view.execution=prior.execution;
  if(prior.at!=null)confirmReview(w,view.execution,prior.at);
  w.artifact=ledger.artifact(view);
  w.state="done";w.finished=Date.now();
  m.views.push(view);
  receipt(m,w,{kind:"event",action:"Recovered original dispatch",status:"recorded",ref:view.id,result:w.artifact});
  ledger.save(m);
  return true;
}

function checkDispatchAlert(m:Mandate,w:Work,row:Receipt,host:Host,ledger:Ledger,text?:string) {
  const old=row.dispatchAlert;
  if(!old || old.status==="sent" || !m.owner || host.investmentOwner?.()!==m.owner ||
    row.kind!=="tool" || row.action!=="实盘派单" || row.ref!==w.id || row.work!==w.id)return;
  const profile=m.revisions.find(r=>r.version===w.revision)?.profile;
  const channel=w.replyTo??profile?.delivery;
  const key=dispatchKey(w.id), prior=m.receipts.filter(r=>r.kind==="message" && r.ref===key);
  let notice:ReturnType<NonNullable<Host["liveNotice"]>>;
  if(profile?.agent===ROLE_IDS.investChief && privateRecipient(channel)){
    try{notice=host.liveNotice?.(key,m.id,prior.length?undefined:text,undefined,channel);}
    catch{notice=undefined;}
  }
  const proof=deliveryProof(notice,old,false,channel);
  if(!consistentDelivery(prior,w.id,proof)){
    proof.status="unknown";proof.reason="source_mismatch";delete proof.message;
  }
  if(isDeepStrictEqual({...old,checkedAt:undefined},{...proof,checkedAt:undefined}))return;
  row.dispatchAlert={...proof,checkedAt:Date.now()};
  receipt(m,w,{kind:"message",action:"Dispatch status alert",ref:key,status:proof.status,
    channel:proof.channel,message:proof.message});
  try{ledger.save(m);}catch(error){row.dispatchAlert=old;m.receipts.pop();throw error;}
}

export async function executeProposal(m:Mandate,w:Work,v:Report,obs:Observation,jobs:Jobs,host:Host,ledger:Ledger,
    checkMemory?:()=>void,shownReserve?:unknown) {
  const prior=priorDispatch(m,w,ledger,v);
  if(prior){
    v.execution=prior.execution;
    if(prior.at!=null)confirmReview(w,prior.execution,prior.at);
    return;
  }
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
  const bound=()=>m.owner===host.investmentOwner?.() && authorizedLead(host,current(m).profile.agent);
  if(!bound())return refuse("RISK_OR_BINDING_CHANGED");
  if(intent.protocol!==INTENT_PROTOCOL || risk.intent_protocol!==INTENT_PROTOCOL || risk.version!=="portfolio/7")
    return refuse("INTENT_PROTOCOL_REQUIRED");
  if(intent.targets.some(t=>t.max_risk!=null) || !sameAccountRisk(obs,risk))return refuse("RISK_OR_BINDING_CHANGED");
  if(risk.warnings?.includes("OBSERVATION_ONLY_CONTRACT"))return refuse("UNSUPPORTED_CONTRACT");
  if(risk.conflicts?.length || risk.missing?.some(code=>!["CAPITAL_STALE","FX_MISSING_OR_STALE","PRICE_MISSING_OR_STALE"].includes(code)))
    return refuse(issue!);
  const started=obs.fetched_at*1000;
  if(!Number.isSafeInteger(started) || started<auth.updated || started>Date.now() || !intent.expiresAt ||
     intent.expiresAt<=Date.now())return refuse("INTENT_OR_SNAPSHOT_STALE");
  const scopeChanged=()=>host.settingsError?.() || (host.defaults()?.tradeListRevision??0)!==(w.tradeListRevision??0);
  if(scopeChanged())return refuse("TRADE_LIST_CHANGED");
  let snapshot=jobs.riskInput(w,intent.targets);
  let approved=risk;
  if(issue || obs.as_of*1000+120000<=Date.now() || (risk.valid_until??0)*1000<=Date.now()){
    // Keep the original judgment and its references intact. Never renew the intent itself.
    v.preflight={original:risk};
    const original=ledger.read<Observation>(snapshot), products=intent.targets.map(t=>t.product);
    try {
      const fresh=await jobs.tool<Observation>(m,w,"snapshot",{...original.scope,products});
      snapshot=v.preflight.snapshot=ledger.artifact(fresh);
      if(!formalWork(m,w) || !bound() || scopeChanged())return refuse("RISK_OR_BINDING_CHANGED");
      const difference=changedPremise(original,fresh,intent.targets,refreshDependencies(m,w,v));
      if(difference)return refuse(difference);
      const refreshed=await jobs.assess(m,w,intent.targets,intent.expiresAt,snapshot);
      const modeState=investmentMode(current(m).profile,m.status,refreshed.accountGrant,w,host.settingsError?.());
      approved=v.preflight.refreshed={...refreshed,modeState};
      if(!modeState.eligible || approved.authorization?.revision!==auth.revision)return refuse("GRANT_CHANGED");
      const remaining=approved.conflicts?.[0]??approved.missing?.[0];
      if(remaining)return refuse(remaining);
    } catch {return refuse("REFRESH_UNAVAILABLE");}
  }
  if(!formalWork(m,w) || scopeChanged() || !bound())return refuse("RISK_OR_BINDING_CHANGED");
  const basis=ledger.read<Observation>(snapshot);
  if(!sameAccountRisk(basis,approved))return refuse("RISK_OR_BINDING_CHANGED");
  if(w.riskReview && (!w.riskReview.verifiedAt || !reviewScopeValid(m,w,basis) || intent.targets.length!==1 ||
    intent.targets[0].product!==w.riskReview.product || !["close","reduce","protect"].includes(intent.targets[0].intent??"")))
    return refuse("RISK_OR_BINDING_CHANGED");
  if(approved.accountGrant?.revision!==auth.revision || approved.accountGrant.updated!==auth.updated ||
    approved.authorization?.updated!==auth.updated || approved.accountGrant.account_id!==obs.accountGrant.account_id ||
    approved.pool!==intent.pool || basis.scope.pool!==intent.pool || basis.accountGrant?.revision!==auth.revision ||
    basis.accountGrant.account_id!==obs.accountGrant.account_id ||
    !isDeepStrictEqual(basis.portfolio.accounts.map(a=>a.id).sort(),[...intent.accounts].sort()))return refuse("RISK_OR_BINDING_CHANGED");
  if(!["OBSERVATION_WITHIN_LIMITS","OBSERVATION_WITH_WARNINGS"].includes(approved.status) ||
      approved.warnings?.includes("OBSERVATION_ONLY_CONTRACT") || !approved.valid_until ||
      approved.expires_at!==Math.floor(intent.expiresAt/1000) || approved.valid_until*1000<=Date.now() ||
      intent.expiresAt<=Date.now())return refuse("INTENT_OR_SNAPSHOT_STALE");
  try {
    const expected=canonicalTargets(basis,intent.targets);
    if(!assessAgreement(basis,expected,approved) ||
      !isDeepStrictEqual(expected.map(({target})=>target),intent.targets))return refuse("INTENT_POSITION_MISMATCH");
  }catch{return refuse("INTENT_POSITION_MISMATCH");}
  checkMemory?.();
  // A life commitment can change without changing the investment revision or the account grant.
  // Use exactly the values checked here for the dispatch. Never reinterpret an existing receipt.
  let floor:ReturnType<Jobs["funds"]>;
  try{floor=jobs.funds(m,w);}catch{return refuse("CASH_RESERVE_CHANGED");}
  if(!reserveMatches(risk,shownReserve) || !reserveMatches(risk,floor) || !reserveMatches(approved,floor))
    return refuse("CASH_RESERVE_CHANGED");
  const data={mode:"formal",mandate:m.id,work:w.id,started,revision:auth.revision,targets:intent.targets,intent_protocol:INTENT_PROTOCOL,
    ...floor,assessment_scope:current(m).profile.assessmentScope??"ACCOUNT",
    expires_at:Math.floor(intent.expiresAt/1000)};
  // A crash can replay the model receipt. The durable key is the work, never the transient report UUID.
  const proposal=ledger.artifact({...v,execution:undefined,executions:undefined});
  const row=receipt(m,w,{kind:"tool",action:"实盘派单",status:"requested",ref:w.id,
    input:ledger.artifact({...data,snapshot,proposal,owner:m.owner})});
  ledger.save(m);
  let alert:string|undefined;
  try {
    const actual=await host.tool<Execution>(m.owner!,"execute",{...data,snapshot:basis});
    if(actual.intent_protocol!==INTENT_PROTOCOL || actual.pool && actual.pool!==intent.pool || !Array.isArray(actual.orders))
      throw Error("Invalid dispatch receipt");
    v.execution=actual;
  } catch {
    // Persist the ambiguity before waiting for a pause. Storage failure must not suppress the pause.
    v.execution={status:"TRIPPED",reason:"PAUSE_UNCONFIRMED",orders:[]};
    row.status=v.execution.status;
    row.dispatchAlert={status:"pending"};
    try{row.result=ledger.artifact(v.execution);ledger.save(m);}
    catch{console.warn("派单未确认状态待持久化，仍请求暂停");}
    const response=await host.tool<{paused?:string[]}>(m.owner!,"live",{action:"pause",pool:intent.pool}).catch(()=>undefined);
    const paused=Array.isArray(response?.paused) && response.paused.includes(intent.pool);
    v.execution={status:"TRIPPED",reason:paused?"DISPATCH_UNKNOWN":"PAUSE_UNCONFIRMED",orders:[]};
    alert=paused?"紧急 · 派单状态不明，已暂停该账户，请核对交易所。":"紧急 · 派单状态和暂停均未确认，请立即核对交易所。";
  }
  row.status=v.execution.status;
  row.result=ledger.artifact(v.execution);
  const at=Date.now();
  row.elapsedMs=at-row.at;
  const confirmed=w.riskReview?.confirmedAt;
  confirmReview(w,v.execution,at);
  try{ledger.save(m);}catch(error){
    if(w.riskReview)w.riskReview.confirmedAt=confirmed;
    throw error;
  }
  if(alert)checkDispatchAlert(m,w,row,host,ledger,alert);
}

function brief(event:Notice){
  const r=event.result;
  const title={TRIPPED:"紧急 · 实盘已熔断，请立即核对保护单",EXECUTED:"实盘成交",PARTIAL:"未全部成交，已停止后续派单",
    STOPPED:"止损成交",TAKE_PROFIT:"止盈成交",RECONCILED:"交易所对账更新",PENDING:"等待核对",OBSERVATION:"观察",REJECTED:"拒单，退回重议"}[r.status];
  const headline=r.status==="EXECUTED" && r.orders.every(o=>o.protection_only)?"保护单已更新":title;
  return [headline+" · "+event.pool.slice(0,8),r.reason && (executionReasons[r.reason]??r.reason),...r.orders.map(o=>{
    const exit=o.stopFill??o.takeFill,f=exit??o;
    return [o.symbol,exit?o.stopSide:o.side,f.order?"订单 "+f.order:o.state,f.quantity && "成交 "+f.quantity,f.average && "均价 "+f.average,
      f.fees?"手续费 "+Object.entries(f.fees).map(([asset,v])=>v+" "+asset).join(" "):o.feePending?"手续费待核对":"",
      !exit && o.stopOrder && "止损单 "+o.stopOrder,!exit && o.takeOrder && "止盈单 "+o.takeOrder,
      o.remainingProtection && "另一张只减仓保护单待清理"].filter(Boolean).join(" · ");
  })].filter(Boolean).join("\n");
}

const closingFills=(result:Execution)=>result.orders.filter(o=>{
  const exit=o.stopFill??o.takeFill,fill=exit??o;
  return (exit || o.reduce && !o.feePending) && fill.order && Number(fill.quantity)>0 && Number(fill.average)>0;
});
const fillKey=(o:Execution["orders"][number])=>o.symbol+":"+(o.stopFill?.order??o.takeFill?.order??o.order);
export function liveReceipts(ledger:Ledger,host:Host,memory:KnowledgeBase) {
  let busy=false,reviewing=false;
  // Keep review progress on the original receipt, independent of Telegram delivery.
  async function review(m:Mandate){
    if(!current(m).profile.memory || memory.state()!=="ready")return;
    for(const v of m.views)for(const event of v.executions??[]){
      if(!event.reviewPending || v.withdrawn || v.scenario || v.corrections?.some(c=>c.effect!=="same"))continue;
      const work=m.work.find(w=>w.id===v.work);
      const profile=m.revisions.find(r=>r.version===v.revision)?.profile;
      if(!work || work.once || work.scenario || work.revisit || !profile?.memory ||
         profile.agent!==current(m).profile.agent || ((work.replyTo??profile.delivery)?.chat??1)<=0)continue;
      const earlier=new Set(v.executions?.filter(a=>a.event<event.event).flatMap(a=>closingFills(a.result).map(fillKey)));
      const summary=closingFills(event.result).filter(o=>!earlier.has(fillKey(o))).map(o=>{
        const fill=o.stopFill??o.takeFill??o;
        const ref=Number(o.stopFill?o.stop:o.takeFill?o.takeProfit:o.reference);
        const slippage=ref && fill.average?((Number(fill.average)/ref-1)*10000).toFixed(2)+" bp":"unverified";
        return o.symbol+" "+(o.stopFill?"stop":o.takeFill?"take profit":"reduce or close")+", average price "+fill.average+", deviation from reference "+slippage+
          ", realized P&L "+(fill.realized??"unverified")+", fees "+(fill.fees?JSON.stringify(fill.fees):"unverified");
      }).join(". ");
      if(!summary)continue;
      const key="live-"+m.owner+"-"+event.event;
      const item=await memory.publish(m,v,"Execution review. "+summary+". Recheck the original invalidation criteria in view "+v.id,
        undefined,{domain:"account",layer:"MEDIUM_TERM",work:v.work,sources:[v.id,key]}).catch(()=>undefined);
      if(item?.state!=="committed")continue;
      if(v.snapshot){
        try {await memory.learnExecution(m,v,event.event);}
        catch {continue;}
      }
      delete event.reviewPending;
      receipt(m,work,{kind:"memory",action:"成交复盘",ref:key,status:item.state});
      ledger.save(m);
    }
  }
  function accept(owner:number,e:Notice,cursor:NoticeCursor):NoticeRef|undefined {
    const source=noticeBinding(ledger.get(e.mandate),owner,e);
    cursor.gaps=cursor.gaps.filter(row=>row.event!==e.id);
    if(!source){
      cursor.gaps.push({event:e.id,pool:e.pool,work:e.work,mandate:e.mandate,at:e.at,business:e.result.status,
        protectionConfirmed:false,status:"unknown",reason:"source_mismatch",checkedAt:Date.now()});
      return;
    }
    const {m,work:w,view:v,profile,previous}=source;
    const key=noticeKey(owner,e.id);
    const emergency=e.result.status==="TRIPPED";
    const history=m.receipts.filter(r=>r.kind==="message" && r.ref===key);
    const prior=history.at(-1);
    const historical=e.id<=cursor.historicalThrough;
    // Register the exact event durably before handing anything to the outbox.
    // An interrupted registration, even without a message receipt, is lookup-only.
    const entry:NonNullable<Report["executions"]>[number]=previous??{at:e.at,event:e.id,result:e.result,
      reviewPending:!historical && profile.memory && closingFills(e.result).some(o=>
        !v.executions?.some(prev=>closingFills(prev.result).some(f=>fillKey(f)===fillKey(o))))};
    const confirmed=w.riskReview?.confirmedAt;
    if(!previous){
      const artifact=ledger.artifact(e.result);
      (v.executions??=[]).push(entry);
      receipt(m,w,{kind:"tool",action:"交易所回执",status:e.result.status,ref:key,result:artifact});
    }
    confirmReview(w,e.result,e.at);
    if(!previous || confirmed!==w.riskReview?.confirmedAt){
      try {ledger.save(m);} catch(error) {
        if(!previous){v.executions!.pop();m.receipts.pop();}
        if(w.riskReview)w.riskReview.confirmedAt=confirmed;
        throw error;
      }
    }
    const destination=w.replyTo??profile.delivery;
    const allowed=profile.agent===ROLE_IDS.investChief && history.every(r=>r.work===w.id) &&
      (!host.investmentOwner || host.investmentOwner()===owner);
    const line=!historical && !previous && !prior && allowed && privateRecipient(destination)?brief(e):undefined;
    const old=entry.delivery;
    let notice:ReturnType<NonNullable<Host["liveNotice"]>>=undefined;
    if(allowed){
      try {
        notice=host.liveNotice?.(key,m.id,line,emergency?undefined:profile.agent,destination);
      } catch {notice=undefined;}
    }
    const proof=deliveryProof(notice,old,historical,destination);
    if(!allowed || proof.status==="sent" && !privateRecipient(destination) || !consistentDelivery(history,w.id,proof)){
      proof.status="unknown";proof.reason="source_mismatch";
      proof.channel=history.find(r=>r.channel)?.channel??old?.channel;
      delete proof.message;
    }
    const checkedAt=Date.now();
    const needsReceipt=proof.status!=="absent" && (proof.status!==prior?.status || proof.message!==prior?.message ||
      proof.status==="sent" && !privateRecipient(prior?.channel));
    if(!old || needsReceipt || !isDeepStrictEqual({...old,checkedAt:undefined},{...proof,checkedAt:undefined})){
      entry.delivery={...proof,checkedAt};
      if(needsReceipt)
        receipt(m,w,{kind:"message",action:emergency?"大总管紧急告警":"投资成交与执行简报",
          status:proof.status,ref:key,message:proof.message,channel:proof.channel});
      try {ledger.save(m);} catch(error) {
        entry.delivery=old;
        if(needsReceipt)m.receipts.pop();
        throw error;
      }
    }
    if(proof.status==="sent"){if(cursor.checks)delete cursor.checks[e.id];}
    else (cursor.checks??={})[e.id]=checkedAt;
    if(proof.status==="sent")return {id:e.id,pool:e.pool,mandate:e.mandate,work:e.work};
  }

  async function poll(owner:number){
    const read=async(after:number,through?:number)=>{
      const page=await host.tool<NoticePage>(owner,"live-notices",{after,through});
      let id=after;
      if(!Number.isSafeInteger(page.through) || page.through<after || through!=null && page.through!==through ||
        !Array.isArray(page.items) || page.items.length>50 || typeof page.more!=="boolean" || page.more && !page.items.length)
        throw Error("Invalid notice page");
      for(const event of page.items){
        if(!Number.isSafeInteger(event.id) || event.id<=id || event.id>page.through)throw Error("Invalid notice sequence");
        id=event.id;
      }
      return page;
    };
    let cursor:NoticeCursor|undefined,inventory:NoticePage|undefined;
    try{
      cursor=ledger.noticeCursor(owner);
      if(!cursor){
        inventory=await read(0);
        cursor={owner,historicalThrough:inventory.through,after:inventory.through,retryAfter:0,checkedAt:0,gaps:[],inventoryPending:true};
        ledger.saveNoticeCursor(cursor);
      }
    }finally{
      // Neither a corrupt cursor nor an unavailable notification path may suppress protection checks.
      try {
        const proof=reconciliationProof(await host.tool(owner,"live-reconcile",{}));
        if(cursor){
          cursor.reconciliation=proof?.summary;
          cursor.reconciledAt=proof?.complete?proof.summary.at:undefined;
        }
      }catch{
        if(cursor)cursor.reconciledAt=undefined;
        console.warn("实盘保护对账未完成");
      }
    }
    const ack:NoticeRef[]=[];
    const handle=(page:NoticePage,state:NoticeCursor)=>{
      for(const event of page.items){
        const ref=accept(owner,event,state);
        if(ref && !inventory)ack.push(ref);
      }
      return page.more?page.items.at(-1)!.id:page.through;
    };
    const prior=cursor.after;
    if(!inventory){
      const recent=await read(prior);
      cursor.after=handle(recent,cursor);
      cursor.moreRecent=recent.more;
    }
    // Rotate through one bounded page of pending IDs independently of new events.
    const older=inventory??(prior?await read(cursor.retryAfter,prior):undefined);
    if(older){
      const last=handle(older,cursor);
      cursor.retryAfter=older.more?last:0;
      if(!older.more || last>=cursor.historicalThrough)cursor.inventoryPending=false;
    }
    cursor.checkedAt=Date.now();
    ledger.saveNoticeCursor(cursor);
    for(let start=0;start<ack.length;start+=50){
      const items=ack.slice(start,start+50);
      const result=await host.tool<{acknowledged:number[]}>(owner,"live-notice-ack",{items});
      if(!isDeepStrictEqual(result.acknowledged,items.map(r=>r.id)))throw Error("Notice acknowledgment mismatch");
    }
  }
  return async()=>{
    if(busy || !host.available())return;
    const mandates=ledger.all().filter(m=>m.domain==="investment");
    busy=true;
    try {
      for(const owner of new Set(mandates.map(m=>m.owner)))if(owner){
        try{await poll(owner);}catch{console.warn("实盘通知核对暂未完成");}
      }
      for(const m of mandates)for(const row of m.receipts)if(row.dispatchAlert && row.dispatchAlert.status!=="sent"){
        const work=m.work.find(w=>w.id===row.work);
        if(work && work.state!=="running")try{checkDispatchAlert(m,work,row,host,ledger);}catch{console.warn("派单异常通知待核实");}
      }
    } finally {busy=false;}
    if(reviewing)return;
    reviewing=true;
    try {
      for(const m of mandates)await review(m);
    } finally {reviewing=false;}
  };
}
