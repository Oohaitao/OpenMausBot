import { isDeepStrictEqual } from "node:util";
import { confirmedDispatch, type Execution, type LiveDelivery, type LiveDeliveryView, type LiveNoticeItem, type Mandate, type Receipt, type Topic } from "../../shared/agency.ts";
import type { Host } from "./host.ts";
import { ROLE_IDS } from "./role-bindings.ts";

export type Notice = {id:number; mandate:string; pool:string; work:string; at:number; result:Execution};
export type NoticeCursor = {
  owner:number; historicalThrough:number; after:number; retryAfter:number; checkedAt:number; reconciledAt?:number;
  reconciliation?:LiveDeliveryView["reconciliation"];
  gaps:LiveNoticeItem[];
  inventoryPending?:boolean; moreRecent?:boolean;
  checks?:Record<number,number>;
};
export type NoticePage = {through:number; items:Notice[]; more:boolean};
export type NoticeRef = Pick<Notice,"id"|"mandate"|"pool"|"work">;

export function reconciliationProof(response:unknown,now=Date.now()){
  if(!response || typeof response!=="object")return;
  const {ok,scheduled,checked,unresolved,pendingFees,remainingProtection}=response as Record<string,unknown>;
  const count=(n:unknown):n is number=>typeof n==="number" && Number.isSafeInteger(n) && n>=0;
  if(typeof ok!=="boolean" || !count(scheduled) || !count(checked) || checked>scheduled ||
    !count(unresolved) || !count(pendingFees) || !count(remainingProtection))return;
  return {complete:ok && checked===scheduled && !unresolved && !pendingFees,
    summary:{at:now,scheduled,checked,unresolved,pendingFees,remainingProtection}};
}

export function noticeKey(owner:number,id:number) {return "live-"+owner+"-"+id;}
export function dispatchKey(work:string) {return "live-unknown-"+work;}

export function privateRecipient(channel?:Topic):channel is Topic {
  return !!channel && Number.isSafeInteger(channel.account) && channel.account>0 &&
    Number.isSafeInteger(channel.chat) && channel.chat>0 && channel.topic==null;
}

// An account action has no work-level reply target. Never guess a chat from the bot list.
export function poolNoticeRecipient(mandates:Mandate[],owner:number,pool:string) {
  const profiles=mandates.filter(m=>m.domain==="investment" && m.owner===owner && m.status!=="closed")
    .map(m=>m.revisions.at(-1)?.profile).filter(p=>p?.market?.pool===pool);
  const destination=profiles[0]?.delivery;
  if(privateRecipient(destination) && profiles.every(p=>p?.agent===ROLE_IDS.investChief &&
    privateRecipient(p.delivery) && p.delivery.account===destination.account && p.delivery.chat===destination.chat))
    return destination;
}

// A later "unknown" entry cannot erase a previously pinned recipient or message.
export function consistentDelivery(history:Receipt[],work:string,proof:LiveDelivery) {
  return history.every(r=>r.work===work &&
    (!r.channel || !proof.channel || r.channel.chat===proof.channel.chat &&
      r.channel.account===proof.channel.account && r.channel.topic===proof.channel.topic) &&
    (r.status!=="sent" || r.message===proof.message));
}

/** An unauthenticated "sent" or a different recipient is never an ACK. */
export function deliveryProof(notice:ReturnType<NonNullable<Host["liveNotice"]>>, prior:LiveDelivery|undefined,
  historical:boolean, bound?:Topic):LiveDelivery {
  if(!notice)return prior?.channel?{...prior,status:"unknown",reason:"outbox_missing"}:
    {status:"absent",reason:historical?"historical":prior?"outbox_missing":"no_route"};
  const {channel,message,status}=notice;
  const expected=prior?.channel;
  if(!notice.verified && (status==="pending" || status==="sending" || status==="unknown" || status==="failed" || status==="sent"))
    return {status:"unknown",reason:"unverified",outboxStatus:status,channel:expected};
  if(!notice.verified || !privateRecipient(channel) ||
     expected && (expected.account!==channel.account || expected.chat!==channel.chat) ||
     privateRecipient(bound) && bound.chat!==channel.chat ||
     status==="sent" && (!Number.isSafeInteger(message) || !message || message<=0))
    return {status:"unknown",reason:"unverified",channel:expected};
  if(status==="sent")return {status,channel,message};
  if(status==="pending" || status==="sending")return {status,reason:"pending",channel};
  if(status==="failed")return {status,reason:"failed",channel};
  return {status:"unknown",reason:"unknown",channel};
}

export function noticeBinding(m:Mandate|undefined,owner:number,event:Notice) {
  if(!m || m.domain!=="investment" || m.owner!==owner || m.id!==event.mandate ||
    m.revisions.at(-1)?.profile.market?.pool!==event.pool || event.result.pool && event.result.pool!==event.pool)return;
  const work=m.work.find(w=>w.id===event.work);
  const views=m.views.filter(v=>v.work===event.work);
  const revision=m.revisions.find(r=>r.version===work?.revision);
  if(!work || views.length!==1 || views[0].revision!==work.revision || revision?.profile.market?.pool!==event.pool)return;
  const view=views[0], previous=view.executions?.find(e=>e.event===event.id);
  if(previous && (previous.at!==event.at || !isDeepStrictEqual(previous.result,event.result)))return;
  return {m,work,view,profile:revision.profile,previous};
}

/** Pure owner-scoped read. No account polling or outbox mutation. */
export function liveDeliveryView(mandates:Mandate[],owner:number,cursor?:NoticeCursor):LiveDeliveryView {
  const state=cursor?.owner===owner?cursor:undefined;
  const items=new Map<number,LiveNoticeItem>();
  const dispatches:NonNullable<LiveDeliveryView["dispatches"]>=[];
  for(const m of mandates){
    if(m.domain!=="investment" || m.owner!==owner)continue;
    for(const r of m.receipts){
      if(r.kind!=="tool" || r.action!=="实盘派单" || r.ref!==r.work)continue;
      const view=m.views.find(v=>v.work===r.work);
      const unknown=r.status==="requested" && Date.now()-r.at>120_000 || view?.execution?.status==="PENDING" ||
        ["DISPATCH_UNKNOWN","PAUSE_UNCONFIRMED"].includes(view?.execution?.reason??"");
      if(!unknown && !r.dispatchAlert || view && confirmedDispatch(view))continue;
      const proof=r.dispatchAlert;
      const history=m.receipts.filter(row=>row.kind==="message" && row.ref===dispatchKey(r.work));
      const sent=proof?.status==="sent" && privateRecipient(proof.channel) && Number.isSafeInteger(proof.message) &&
        proof.message!>0 && history.at(-1)?.status==="sent" && privateRecipient(history.at(-1)?.channel) &&
        consistentDelivery(history,r.work,proof);
      dispatches.push({mandate:m.id,work:r.work,at:r.at,pauseConfirmed:view?.execution?.reason==="DISPATCH_UNKNOWN",
        delivery:sent?"sent":proof?.status==="sent"?"unknown":proof?.status??"absent"});
    }
    for(const view of m.views){
      if(!view.executions?.length)continue;
      const pool=m.revisions.find(r=>r.version===view.revision)?.profile.market?.pool;
      if(!pool)continue;
      for(const e of view.executions){
        const proof=e.delivery;
        const history=m.receipts.filter(r=>r.kind==="message" && r.ref===noticeKey(owner,e.event));
        const receipt=history.at(-1);
        const sent=proof?.status==="sent" && privateRecipient(proof.channel) && !!proof.message &&
          consistentDelivery(history,view.work,proof) &&
          Number.isSafeInteger(proof.message) && proof.message>0 && receipt?.work===view.work &&
          receipt.status==="sent" && receipt.message===proof.message && privateRecipient(receipt.channel) &&
          receipt.channel.chat===proof.channel.chat && receipt.channel.account===proof.channel.account;
        const status=sent?"sent":proof?.status==="sent"?"unknown":proof?.status??"absent";
        items.set(e.event,{mandate:m.id,work:view.work,event:e.event,pool,at:e.at,business:e.result.status,
          protectionConfirmed:e.result.orders.some(o=>!!o.stopOrder && !o.remainingProtection &&
            (o.state==="PROTECTED" || o.state==="REPLACEMENT" && o.protection_only===true)),
          checkedAt:state?.checks?.[e.event]??proof?.checkedAt,status,outboxStatus:proof?.outboxStatus,
          reason:sent?undefined:proof?.reason??"unverified"});
      }
    }
  }
  for(const gap of state?.gaps??[])items.set(gap.event,gap);
  const rows=[...items.values()].sort((a,b)=>b.event-a.event);
  return {items:rows,dispatches,unresolved:rows.filter(r=>r.status!=="sent").length,checkedAt:state?.checkedAt,
    reconciliation:state?.reconciliation,reconciledAt:state?.reconciliation?.at===state?.reconciledAt?state?.reconciledAt:undefined,
    incomplete:!state?.checkedAt || !!state.inventoryPending || !!state.moreRecent};
}
