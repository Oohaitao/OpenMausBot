import { isDeepStrictEqual as equal } from "node:util";
import type { Mandate } from "../../shared/agency.ts";
import { noticeBinding, noticeKey, type Notice } from "./delivery-proof.ts";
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
