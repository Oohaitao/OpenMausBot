import { isDeepStrictEqual as equal } from "node:util";
import type { LiveOrder, Mandate } from "../../shared/agency.ts";
import { decimalEqual, decimalLess, validDecimal } from "./intent.ts";
import { ROLE_IDS } from "./role-bindings.ts";
import { liveDeliveryView, privateRecipient, noticeBinding, noticeKey, type Notice } from "./delivery-proof.ts";
import { digest } from "./mandate-db.ts";

function requireProof(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error("Recovery refused: " + reason);
}
function additions<T extends {id:string}>(before:T[], after:T[]) {
  requireProof(equal(before,after.slice(0,before.length)),"history changed");
  requireProof(new Set(after.map(v=>v.id)).size===after.length,"duplicate identity");
  return after.slice(before.length);
}
function onlyKeys(value:object, keys:string[]) {
  return Object.keys(value).every(k=>keys.includes(k));
}

const positiveId=(v:unknown):v is number=>typeof v==="number" && Number.isSafeInteger(v) && v>0;
const text=(v:unknown):v is string=>typeof v==="string" && !!v && !/\s/.test(v);
const venueId=(v:unknown):v is string=>text(v) && /^[1-9][0-9]*$/.test(v);
const decimal=(v:unknown)=>typeof v==="string" && validDecimal(v);
const positive=(v:unknown)=>decimal(v) && decimalLess(0,v);
const record=(v:unknown):v is Record<string,unknown>=>!!v && typeof v==="object" && !Array.isArray(v);

// node:sqlite returns null-prototype rows. Project only validated fields so the
// snapshot, its serialized form and a freshly read row have identical semantics.
export function deliveryRow(row:Record<string,unknown>){
  const {id,delivered}=row;
  requireProof(positiveId(id) && (delivered===0 || delivered===1),"invalid delivery row");
  return {id,delivered};
}
type Delivery=ReturnType<typeof deliveryRow>;

function fillProof(fill:Record<string,unknown>):fill is Record<string,unknown> & {trades:string[];order:string}{
  const {order,quantity,average,fees,realized,trades}=fill;
  return venueId(order) && positive(quantity) && positive(average) && decimal(realized) && record(fees) &&
    Object.keys(fees).length>0 && Object.entries(fees).every(([asset,n])=>text(asset) && decimal(n)) &&
    Array.isArray(trades) && trades.length>0 && trades.every(venueId) && new Set(trades).size===trades.length;
}

// Deliberately specific to this old, fully filled, flat-to-position IOC with
// both protections already pinned. Never infer the scope of a different case.
export function originalProtection(prior:Notice){
  const r=prior.result;
  if(!positiveId(prior.id) || !positiveId(prior.at) || !text(prior.work) || !text(prior.pool) || !text(prior.mandate) ||
    r.status!=="TRIPPED" || r.reason!=="STOP_QUERY_UNKNOWN" || !onlyKeys(r,["status","reason","orders","pool"]) ||
    "pool" in r && r.pool!==prior.pool || !Array.isArray(r.orders) || r.orders.length!==1)return false;
  const o=r.orders[0] as LiveOrder & Record<string,unknown>;
  if(!o || o.state!=="PROTECTION_UNKNOWN" || o.reduce!==false || o.venueStatus!=="FILLED" ||
    !text(o.client) || !text(o.symbol) || !decimal(o.before) || !decimalEqual(o.before,0) ||
    !positiveId(o.filledAt) || o.filledAt>prior.at || !positiveId(o.leverage) ||
    ["feePending","protection_only","protectionAckConflict","stopFill","takeFill","remainingProtection"].some(k=>k in o) ||
    ![o.stop,o.takeProfit,o.mark,o.reference,o.requested,o.amount,o.stopQuantity].every(positive) ||
    !decimalEqual(o.stopQuantity,o.quantity) || !decimalEqual(o.quantity,o.requested) || !fillProof(o) ||
    !venueId(o.stopOrder) || !venueId(o.takeOrder) || o.stopOrder===o.takeOrder ||
    o.stopClient!==o.client+"s" || o.takeClient!==o.client+"t")return false;
  const p=o.params,buy=o.side==="BUY";
  return (buy || o.side==="SELL") && o.stopSide===(buy?"SELL":"BUY") &&
    decimalLess(buy?o.stop:o.takeProfit,o.mark) && decimalLess(o.mark,buy?o.takeProfit:o.stop) &&
    record(p) && p.symbol===o.symbol && p.side===o.side && p.type==="LIMIT" && p.timeInForce==="IOC" &&
    p.newOrderRespType==="RESULT" && p.newClientOrderId===o.client && positive(p.price) &&
    onlyKeys(p,["symbol","price","side","type","timeInForce","newClientOrderId","quantity","newOrderRespType"]) &&
    !decimalLess(buy?p.price:o.average,buy?o.average:p.price) &&
    positive(p.quantity) && decimalEqual(p.quantity,o.quantity);
}

// The only permitted delta is one verified exit on the original quantity.
// Keep unknown original fields immutable as well as the fields understood here.
export function verifiedResolution(prior:Notice,extra:Notice[]){
  const [next]=extra;
  if(!next?.result || !originalProtection(prior) || extra.length!==1 || !positiveId(next.id) || !positiveId(next.at) ||
    next.id<=prior.id || next.at<prior.at || next.work!==prior.work || next.pool!==prior.pool ||
    next.mandate!==prior.mandate || next.result.pool!==prior.pool ||
    !onlyKeys(next.result,["pool","status","orders"]) || !Array.isArray(next.result.orders) ||
    next.result.orders.length!==1 || !next.result.orders[0])return false;
  const [before]=prior.result.orders as (LiveOrder & Record<string,unknown>)[];
  const {state,remainingProtection,...after}=next.result.orders[0];
  const stop=state==="STOPPED",leg=stop?"stopFill":"takeFill";
  const fill:unknown=after[leg];
  if(state!==next.result.status || !stop && state!=="TAKE_PROFIT" ||
    "remainingProtection" in next.result.orders[0] && remainingProtection!==(stop?"take":"stop") ||
    !record(fill) || !onlyKeys(fill,["order","quantity","average","fees","realized","trades"]) ||
    !fillProof(fill) || !decimalEqual(fill.quantity,before.stopQuantity) || fill.order===before.order ||
    fill.trades.some(id=>(before.trades as string[]).includes(id)))return false;
  delete after[leg];
  return equal({...after,state:before.state},before);
}

export type QuantEvidence={
  owner:number;mandate:string;pool:string;revision:number;grant:string;context:string;
  inventory:{client:string;work:string;pool:string;state:string;immutable:string;updated:number;order:LiveOrder}[];
  notices:Notice[];unknown?:Notice;delivery:Delivery[];
};
type Snapshot={pid:string;committed:string;active:string;quant:QuantEvidence};

// Upgrading the API may resolve the incident while the legacy host is
// running. No other change to the original snapshot is accepted.
export function verifiedCutover(before:Snapshot,after:Snapshot){
  const a=before.quant,b=after.quant;
  if(before.pid!==after.pid || before.committed!==after.committed || before.active!==after.active ||
    a.owner!==b.owner || a.mandate!==b.mandate || a.pool!==b.pool || a.context!==b.context ||
    a.revision!==b.revision || a.grant!==b.grant || b.unknown || !equal(a.notices,b.notices.slice(0,a.notices.length)) ||
    !equal(a.delivery,b.delivery.slice(0,a.delivery.length)))return false;
  if(!a.unknown)return equal(a,b);
  const extra=b.notices.slice(a.notices.length);
  if(!equal(a.unknown,a.notices.at(-1)) || a.mandate!==a.unknown.mandate || a.pool!==a.unknown.pool ||
    !verifiedResolution(a.unknown,extra) || !equal(b.delivery.slice(a.delivery.length),[{id:extra[0].id,delivered:0}]))return false;
  const client=a.unknown.result.orders[0].client;
  const related=(row:QuantEvidence["inventory"][number])=>row.client===client || row.work===a.unknown!.work;
  const oldRows=a.inventory.filter(related),newRows=b.inventory.filter(related);
  if(oldRows.length!==1 || newRows.length!==1)return false;
  const [prior]=oldRows,[current]=newRows;
  const exit=extra[0].result.orders[0];
  const close:unknown=exit.stopFill??exit.takeFill;
  if(!record(close) || !fillProof(close))return false;
  // Actual order and trade identifiers are scoped to the symbol. They cannot
  // also be the entry or exit of another order on the same account.
  if(a.inventory.some(({order})=>order.symbol===exit.symbol && [order,order.stopFill,order.takeFill].some(f=>
    f && (f.order===close.order || "trades" in f && Array.isArray(f.trades) && f.trades.some(t=>close.trades.includes(t))))))
    return false;
  return positiveId(current.updated) && current.updated>=a.unknown.at &&
    prior.client===client && current.client===client && prior.work===a.unknown.work && current.work===prior.work &&
    prior.pool===a.unknown.pool && current.pool===prior.pool && prior.state==="PROTECTION_UNKNOWN" &&
    prior.immutable===current.immutable && current.updated>=prior.updated && current.updated<=extra[0].at &&
    current.state===extra[0].result.status && equal(prior.order,a.unknown.result.orders[0]) &&
    equal(current.order,extra[0].result.orders[0]) &&
    equal(a.inventory.filter(r=>r!==prior),b.inventory.filter(r=>r!==current));
}

// Validate persisted executions, not just the set of event IDs. Artifact
// bytes must also be read and hashed by the caller before accepting this proof.
export function receiptProof(m:Mandate,notices:Notice[],delivery:Delivery[]){
  const events=m.views.flatMap(v=>v.executions??[]);
  const rows=m.receipts.filter(r=>r.kind==="tool" && (r.action==="交易所回执" || /^live-\d+-/.test(r.ref??"")));
  const flags=new Map(delivery.map(r=>[r.id,deliveryRow(r).delivered]));
  const count=notices.length;
  requireProof(m.owner && count===events.length && count===rows.length && flags.size===count && delivery.length===count &&
    new Set(notices.map(n=>n.id)).size===count && new Set(events.map(e=>e.event)).size===count &&
    new Set(m.receipts.map(r=>r.id)).size===m.receipts.length,"duplicate or missing execution");
  const view=liveDeliveryView([m],m.owner);
  const objects=new Set<string>();
  let sent=0,acknowledged=0;
  for(const n of notices){
    const binding=noticeBinding(m,m.owner,n);
    const ref=noticeKey(m.owner,n.id);
    const receipt=rows.filter(r=>r.ref===ref);
    const hash=digest(JSON.stringify(n.result));
    requireProof(positiveId(n.id) && positiveId(n.at) && binding?.previous && flags.has(n.id) &&
      m.work.filter(w=>w.id===n.work).length===1 &&
      m.revisions.filter(r=>r.version===binding.work.revision).length===1 &&
      receipt.length===1 && receipt[0].work===n.work && receipt[0].status===n.result.status &&
      receipt[0].action==="交易所回执" && positiveId(receipt[0].at) && receipt[0].at>=n.at &&
      receipt[0].result===hash,"execution receipt mismatch");
    objects.add(hash);
    const delivered=view.items.find(r=>r.event===n.id)?.status==="sent";
    if(delivered){
      const destination=binding.work.replyTo??binding.profile.delivery;
      const message=m.receipts.findLast(r=>r.kind==="message" && r.ref===ref);
      requireProof(binding.profile.agent===ROLE_IDS.investChief && privateRecipient(destination) &&
        message && message.at>=n.at && message.channel?.chat===destination.chat,"receipt recipient mismatch");
      sent++;
    }
    if(flags.get(n.id)){
      requireProof(delivered,"unproved acknowledgement");
      acknowledged++;
    }
  }
  return {events:count,sent,acknowledged,objects:[...objects]};
}

// Once the new host is running, a proven dedicated delivery may be
// acknowledged by the host itself. No other Quant change is allowed.
export function installedProof(m:Mandate,expected:QuantEvidence,current:QuantEvidence){
  const {delivery:prior,...original}=expected,{delivery,...now}=current;
  requireProof(!now.unknown && now.owner===m.owner && now.mandate===m.id &&
    now.pool===m.revisions.at(-1)?.profile.market?.pool && equal(original,now) &&
    prior.length===delivery.length && prior.every((r,i)=>r.id===delivery[i].id &&
      deliveryRow(r).delivered<=delivery[i].delivered),"Quant or notification state changed");
  return receiptProof(m,current.notices,delivery);
}

// Compare an authenticated live read against the committed state. This code
// accepts no commands and never submits a trade, sends a message or issues an ACK.
export function receiptRecovery(base:Mandate, live:Mandate, notices:Notice[]) {
  const {work,questions,views,receipts,scan,...stable}=base;
  const {work:nextWork,questions:nextQuestions,views:nextViews,receipts:nextReceipts,scan:nextScan,...nextStable}=live;
  requireProof(base.owner && base.domain==="investment" && base.status==="active" && equal(stable,nextStable),
    "mandate identity, revision or state changed");
  const extraWork=additions(work,nextWork), extraQuestions=additions(questions,nextQuestions);
  const extra=additions(receipts,nextReceipts);
  const objects=new Set<string>();
  const existing=new Set(views.flatMap(v=>v.executions?.map(e=>e.event)??[]));
  const pending=new Map<string,Notice>();
  requireProof(views.length===nextViews.length,"judgment count changed");
  const evidence=new Map(notices.map(n=>[n.id,n]));
  requireProof(evidence.size===notices.length,"duplicate Quant event");
  for(const [i,v] of views.entries()){
    const {executions:old=[],...before}=v;
    const {executions:list=[],...after}=nextViews[i];
    requireProof(equal(before,after) && equal(old,list.slice(0,old.length)),"judgment changed");
    for(const item of list.slice(old.length)){
      const notice=evidence.get(item.event);
      requireProof(notice && Number.isSafeInteger(item.event) && item.event>0 && !existing.has(item.event) &&
        noticeBinding(base,base.owner,notice)?.view===v && notice.at===item.at && equal(notice.result,item.result) &&
        ["TRIPPED","RECONCILED"].includes(item.result.status) && item.reviewPending===false &&
        onlyKeys(item,["event","at","result","reviewPending"]),"unverified Quant event");
      existing.add(item.event);
      pending.set(noticeKey(base.owner,item.event),notice);
    }
  }
  const events=pending.size;
  const job=extraWork[0],q=extraQuestions[0];
  requireProof(extraWork.length<=1 && extraWork.length===extraQuestions.length,"unexpected new work");
  if(job){
    requireProof(onlyKeys(job,["id","event","at","task","state","trigger","revision","original","question","scanEvents","anchors"]) &&
      job.trigger==="scan" && job.event.startsWith("scan:") && job.state==="running" && job.scanEvents?.length &&
      job.at>=base.updated && job.revision===base.revisions.at(-1)?.version && !work.some(w=>w.event===job.event) &&
      views.some(v=>v.id===job.original && !v.withdrawn && v.revision===job.revision) &&
      job.anchors?.every(id=>questions.some(item=>item.id===id))!==false &&
      q && onlyKeys(q,["id","event","text","at","view"]) && job.question===q.id && q.view===job.original &&
      q.event===job.event && q.text===job.task && q.at>=job.at && nextScan && scan &&
      nextScan.at>scan.at && nextScan.revision===scan.revision && (nextScan.macroAt??0)>=(scan.macroAt??0) &&
      (nextScan.lastEvent??0)>=(scan.lastEvent??0),"scan scope changed");
  }else requireProof(equal(scan,nextScan),"unexplained scan change");

  let accepted=0,read=0,linked=0;
  for(const r of extra){
    requireProof(Number.isSafeInteger(r.at) && r.at>=base.updated && !r.input,"unexpected receipt");
    if(job && r.work===job.id){
      requireProof(onlyKeys(r,["id","work","kind","action","status","ref","result","at","startedAtMs","elapsedMs"]),
        "unexpected scan receipt fields");
      if(r.kind==="event" && r.status==="accepted" && r.ref===job.event && r.action===job.task && !r.result)accepted++;
      else if(r.kind==="tool" && r.status==="returned" && r.action==="自主巡查" && r.result && !r.ref)read++;
      else if(r.kind==="event" && r.status==="linked" && r.action==="情报影响核对" && r.result && !r.ref)linked++;
      else requireProof(false,"unrecognized scan or external action");
    }else{
      const notice=r.ref && pending.get(r.ref);
      requireProof(notice && onlyKeys(r,["id","work","kind","action","status","ref","result","at"]) &&
        r.work===notice.work && r.action==="交易所回执" && r.kind==="tool" && r.status===notice.result.status &&
        r.result===digest(JSON.stringify(notice.result)),"unbound execution receipt");
      pending.delete(r.ref!);
    }
    if(r.result){
      requireProof(/^[0-9a-f]{64}$/.test(r.result),"invalid artifact reference");
      objects.add(r.result);
    }
  }
  requireProof(!pending.size && (!job || accepted===1 && read===1 && linked<=1),"incomplete recovery evidence");
  return {added:extra.length,events,scans:extraWork.length,objects:[...objects]};
}
