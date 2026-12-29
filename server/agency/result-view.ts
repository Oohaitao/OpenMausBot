import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { executionSummary, riskLabel, type DecisionPreview, type DecisionRow, type DecisionTimeline,
  type InvestmentDefaults, type Mandate, type MandateHistory, type ResultVersions, type Report, type Work } from "../../shared/agency.ts";
import { deniedExchange, recallRestrictions, revokedRecall, sharedKey, unavailableKnowledge } from "./recall-visibility.ts";

type Scope={owner:number;watermark:number;listRevision:number;settings?:string;related?:readonly Mandate[]};
type Query={limit:number;cursor?:string};
const signingKey=randomBytes(32);
const fingerprint=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("base64url");
export const settingsVersion=(settings?:InvestmentDefaults,error?:string)=>fingerprint([settings,error]);
const validCursor=/^([1-9]\d{0,15})\.([1-9]\d{0,15})\.([1-9]\d{0,15})\.([A-Za-z0-9_-]{43})$/;
export class InvalidTimelineQuery extends Error {}
export class ExpiredTimeline extends Error {}

export function timelineQuery(params:URLSearchParams):Query {
  const limit=params.get("limit")??"30",cursor=params.get("cursor");
  if([...params.keys()].some(k=>k!=="limit" && k!=="cursor") || params.getAll("limit").length>1 ||
    params.getAll("cursor").length>1 || !/^(?:[1-9]\d?|100)$/.test(limit) ||
    cursor!==null && !validCursor.test(cursor))throw new InvalidTimelineQuery();
  return {limit:Number(limit),cursor:cursor??undefined};
}

function requireOwner(m:Mandate,owner:number) {
  if(m.domain!=="investment" || !Number.isSafeInteger(owner) || owner<=0 || owner!==m.owner ||
    !m.revisions.at(-1)?.profile.market?.pool)throw new ExpiredTimeline();
}

function accessVersion(m:Mandate,related:readonly Mandate[]=[]):string {
  const current=m.revisions.at(-1);
  return fingerprint([m.owner,m.id,m.domain,m.status,current?.version,current?.profile.agent,current?.profile.market?.pool,
    m.views.filter(v=>v.withdrawn).map(v=>[v.id,v.withdrawn]),
    m.knowledge.filter(unavailableKnowledge).map(k=>[k.id,k.state,k.withdrawn,k.reviewRequired]),m.ignoredMemory,
    related.filter(b=>b.id!==m.id && b.domain===m.domain && b.owner===m.owner && m.owner!==undefined)
      .map(b=>accessVersion(b)).sort(),
    m.receipts.filter(r=>r.recallSuppressed).map(r=>r.id),
    m.work.filter(w=>w.retiredRecall).map(w=>[w.id,w.retiredRecall]),
    m.work.flatMap(w=>w.recall?[
      ...w.recall.items.filter(revokedRecall).map(i=>[w.id,i.ref,i.invalid,sharedKey(i),i.external?.revision]),
      ...w.recall.candidates?.filter(i=>i.status==="ignored").map(i=>[w.id,i.ref,i.status,i.slug])??[]
    ]:[])]);
}

// Cursor-only scan progress never invalidates the result pane. A withdrawal
// also invalidates any open raw material, even at the same timestamp.
export function resultVersions(m:Mandate,related?:readonly Mandate[]):ResultVersions {
  const access=accessVersion(m,related);
  const results=fingerprint([access,m.views.map(v=>[v.id,v.at,v.action,v.claim,v.next.kind,v.risk?.status,
    v.execution?.status,v.executions?.at(-1)?.event,v.outcome?.assessedAt,v.corrections?.length])]);
  return {access,results};
}

// Keep at most one read-only, committed snapshot per active mandate. The live
// object may have changed before a save, or a save may have failed completely.
export function committedResults(){
  const cache=new Map<string,{key:string;versions:ResultVersions;mandate:Mandate}>();
  return (active:Mandate,watermark:number,key:string,load:()=>Mandate)=>{
    requireOwner(active,active.owner!);
    if(!Number.isSafeInteger(watermark) || watermark<1 || !key)throw new ExpiredTimeline();
    let record=cache.get(active.id);
    if(record?.key!==key){
      cache.delete(active.id);
      const mandate=load();
      if(mandate===active || mandate.id!==active.id)throw new ExpiredTimeline();
      record={key,mandate,versions:resultVersions(mandate)};
      cache.set(active.id,record);
    }
    const current=resultVersions(active);
    if(current.access!==record.versions.access){
      cache.delete(active.id);
      throw new ExpiredTimeline();
    }
    const {mandate}=record;
    const pending=current.results!==record.versions.results || active.updated!==mandate.updated ||
      active.scan?.at!==mandate.scan?.at || active.receipts.length!==mandate.receipts.length ||
      active.work.length!==mandate.work.length;
    return {watermark,mandate,pending};
  };
}

function decisionRow(v:Report,work:Work|undefined,sequence:number):DecisionRow {
  const kind=work?.trigger==="paper"?"paper":v.scenario?"scenario":work?.revisit?"revisit":work?.once?"once":"regular";
  const text=Array.from(v.claim);
  return {id:v.id,at:v.at,revision:v.revision,sequence,action:v.action,kind,next:v.next.kind,
    claim:text.length<=240?v.claim:text.slice(0,240).join("")+"…",
    risk:kind!=="paper" && v.risk?riskLabel(v.risk):undefined,
    execution:kind==="regular"?executionSummary(v).label:undefined};
}

// Positions are one-based indices in the append-ordered ledger, never clock
// values. Bind each cursor to the original prefix without storing page data.
export function resultPage(m:Mandate,scope:Scope,{limit,cursor}:Query):DecisionTimeline {
  requireOwner(m,scope.owner);
  if(!Number.isSafeInteger(limit) || limit<1 || limit>100)throw new InvalidTimelineQuery();
  const match=cursor===undefined?null:validCursor.exec(cursor);
  if(cursor!==undefined && !match)throw new InvalidTimelineQuery();
  const watermark=match?Number(match[1]):scope.watermark;
  const through=match?Number(match[2]):m.views.length;
  const before=match?Number(match[3]):through;
  if(![watermark,through,before,scope.watermark,scope.listRevision].every(Number.isSafeInteger) ||
    watermark<1 || scope.listRevision<0 || watermark>scope.watermark || through>m.views.length || before>through)
    throw new ExpiredTimeline();
  const safe=readableMandate(m,scope.related);
  const work=new Map(safe.work.map(w=>[w.id,w]));
  const included=new Map(safe.views.map(v=>[v.id,v]));
  const visible=m.views.slice(0,through).flatMap((row,i)=>{
    const v=included.get(row.id);
    return v && work.get(v.work)?.revision===v.revision?[{v,sequence:i+1}]:[];
  });
  const prefix=fingerprint([accessVersion(m,scope.related),scope.listRevision,scope.settings,watermark,through,
    visible.map(({v})=>[v.id,v.work,v.revision])]);
  const signature=(pos:number)=>createHmac("sha256",signingKey).update(prefix+"."+pos).digest("base64url");
  if(match && !timingSafeEqual(Buffer.from(match[4]),Buffer.from(signature(before))))throw new ExpiredTimeline();
  const eligible=visible.filter(r=>r.sequence<=before);
  const items=eligible.slice(-limit).reverse().map(({v,sequence})=>decisionRow(v,work.get(v.work),sequence));
  const pos=eligible.length>limit?items.at(-1)!.sequence-1:0;
  return {mandate:m.id,revision:m.revisions.at(-1)!.version,watermark,total:visible.length,items,
    cursor:pos?[watermark,through,pos,signature(pos)].join("."):undefined};
}

export function decisionPreview(source:Mandate,owner:number,id:string):DecisionPreview {
  requireOwner(source,owner);
  const m=readableMandate(source);
  const view=m.views.find(v=>v.id===id && !v.withdrawn);
  if(!view || !m.work.some(w=>w.id===view.work && w.revision===view.revision))throw new ExpiredTimeline();
  const work=m.work.filter(w=>w.id===view.work || w.parent===view.work)
    .map(({id,parent,evidence,context,tradeList})=>({id,parent,evidence,context,
      tradeList:id===view.work?tradeList:undefined}));
  const receipts=m.receipts.filter(r=>r.work===view.work && r.kind==="model" && r.status==="received" && r.input)
    .map(({work,kind,status,action,input})=>({work,kind,status,action,input}));
  return {id:m.id,view,work,receipts};
}

// Owner-facing projections only. The ledger retains all historical evidence,
// including the original sequence, for reconciliation and withdrawal receipts.
export function readableMandate(m:MandateHistory,related:readonly Mandate[]=[]):MandateHistory {
  const restricted=recallRestrictions(m,[m,...related]);
  if(restricted.empty && !m.work.some(w=>w.retiredRecall || w.recallVersion) &&
    !m.receipts.some(r=>r.recallSources))return m;
  const {local:unavailable,hidden,views,deniesRef:blockedRef}=restricted;
  const blockedFiles=new Set(m.work.flatMap(w=>hidden.has(w.id)?w.attached??[]:[]));
  for(const w of m.work)if(!hidden.has(w.id))for(const ref of w.attached??[])blockedFiles.delete(ref);
  const affected=new Set<string>();
  const redactedReports=new Set<string>();
  const withheld=m.knowledge.filter(k=>unavailable.has(k.id));
  const visible=m.views.filter(v=>!v.withdrawn && !hidden.has(v.work)).map(v=>{
    if(!(v.knowledge && unavailable.has(v.knowledge)) &&
      !(v.finding && withheld.some(k=>k.view===v.id && k.text===v.finding)))return v;
    redactedReports.add(v.work);
    affected.add(v.work);
    return {...v,knowledge:undefined,finding:undefined};
  });
  for(const w of m.work){
    const recall=w.recall;
    if(!recall)continue;
    if(recall.items.some(i=>unavailable.has(i.ref)) ||
       recall.candidates?.some(c=>c.status==="ignored" || restricted.denies(c.slug,c.revision) || unavailable.has(c.ref)) ||
       recall.hints?.some(h=>h.local?unavailable.has(h.local):blockedRef(h.ref)) ||
       recall.timeline?.some(s=>s.refs.some(blockedRef)) || recall.calls?.some(c=>c.refs.some(blockedRef)))
      affected.add(w.id);
  }
  for(const w of m.work)if(w.parent && affected.has(w.parent) && (w.stage==="memory_read" || w.stage==="memory_search"))
    affected.add(w.id);
  // Events can point to a previous model reply without referencing its
  // receipt ID. Generic failure bodies can also belong to independent calls.
  const blockedReceipts=new Set<string>(),blockedOriginals=new Set<string>();
  const failedResults=new Map<string,string>();
  for(const w of m.work)if(w.artifact && redactedReports.has(w.id))blockedOriginals.add(w.artifact);
  for(const r of m.receipts){
    if(!hidden.has(r.work) && !deniedExchange(r,restricted) && !(affected.has(r.work) &&
      (r.kind==="memory" || r.kind==="model" && (!r.recallSources || redactedReports.has(r.work)))))continue;
    blockedReceipts.add(r.id);
    if(r.kind!=="model")continue;
    if(r.input)blockedOriginals.add(r.input);
    if(r.result){
      if(r.status==="received")blockedOriginals.add(r.result);
      else failedResults.set(r.id,r.result);
    }
  }
  const allowedOriginal=(key?:string)=>key && blockedOriginals.has(key)?undefined:key;
  function publicWork(source:Work):Work{
    const artifact=allowedOriginal(source.artifact);
    const snapshot=allowedOriginal(source.snapshot);
    const evidence=source.evidence?.filter(key=>!blockedOriginals.has(key));
    if(!source.retiredRecall && !source.recallVersion && artifact===source.artifact && snapshot===source.snapshot &&
      evidence?.length===source.evidence?.length)return source;
    const {retiredRecall,recallVersion,...row}=source;
    return {...row,artifact,snapshot,evidence};
  }
  const work=m.work.filter(w=>!hidden.has(w.id)).map(source=>{
    const w=publicWork(source);
    if(w.parent && affected.has(w.parent) && (w.stage==="memory_read" || w.stage==="memory_search")){
      return {...w,recall:undefined,inputs:undefined,artifact:undefined};
    }
    if(!affected.has(w.id) || !w.recall)return w;
    // Keep individually attributable rows. The original model payload,
    // query and free-form notice cannot be split safely.
    const {key,status,items,hints,timeline,candidates,cutoff,tokens,budget}=w.recall;
    const kept=items.filter(i=>!unavailable.has(i.ref));
    const pointers=hints?.filter(h=>h.local?!unavailable.has(h.local):!blockedRef(h.ref));
    const allowed=new Set(pointers?.filter(h=>!h.local).map(h=>h.ref));
    const documents=candidates?.filter(c=>c.status!=="ignored" && !restricted.denies(c.slug,c.revision) && !unavailable.has(c.ref));
    return {...w,recall:kept.length || pointers?.length || documents?.length?
      {key,status,items:kept,hints:pointers,candidates:documents,cutoff,tokens,budget,
        timeline:timeline?.filter(t=>t.refs.length && t.refs.every(ref=>allowed.has(ref)))}:undefined};
  });
  const viewNumbers=visible.length===m.views.length?m.viewNumbers:Object.fromEntries(
    m.views.flatMap((v,i)=>views.has(v.id)?[]:[[v.id,m.viewNumbers?.[v.id]??i+1]]));
  return {...m,work,views:visible.map(v=>v.outcome?.evidence && blockedOriginals.has(v.outcome.evidence)
    ?{...v,outcome:{...v.outcome,evidence:undefined}}:v),...viewNumbers && {viewNumbers},
    delivery:m.delivery && !views.has(m.delivery.view)?m.delivery:undefined,
    pendingDeliveries:m.pendingDeliveries?.filter(d=>!views.has(d.view)),
    attachments:m.attachments.filter(a=>!blockedFiles.has(a.id)),
    knowledge:m.knowledge.filter(k=>!unavailable.has(k.id)),
    receipts:m.receipts.filter(r=>!hidden.has(r.work)).map(r=>{
      const withheld=blockedReceipts.has(r.id);
      const failed=r.ref && failedResults.get(r.ref);
      const input=withheld || failed===r.input?undefined:allowedOriginal(r.input);
      const result=withheld || failed===r.result?undefined:allowedOriginal(r.result);
      if(!r.recallSources && !r.recallSuppressed && input===r.input && result===r.result)return r;
      const {recallSources,recallSuppressed,...row}=r;
      return {...row,input,result};
    }),
    studies:m.studies.filter(s=>!hidden.has(s.work) && !hidden.has(s.parent))
      .map(s=>s.review && blockedOriginals.has(s.review)?{...s,review:undefined}:s),
    skills:m.skills?.filter(s=>!hidden.has(s.work))
      .map(s=>s.sample && blockedOriginals.has(s.sample)?{...s,sample:undefined}:s),
    questions:m.questions.filter(q=>(!q.view || !views.has(q.view)) && (!q.answer || !views.has(q.answer))),
    topicHistory:m.topicHistory?.filter(t=>!hidden.has(t.work)),
    topics:m.topics?.filter(t=>!hidden.has(t.work))};
}

export function knownArtifact(m:Mandate,ref:string){
  return m.work.some(w=>w.artifact===ref || w.snapshot===ref || w.evidence?.includes(ref)) ||
    m.skills?.some(s=>s.sample===ref) || m.receipts.some(r=>r.input===ref || r.result===ref) ||
    m.views.some(v=>v.outcome?.evidence===ref) || m.studies.some(s=>s.review===ref);
}

// An old link is not authority to reuse its original model input. A
// suppressed receipt is kept for accounting, never for replay.
export function requireHistoryReference(safe:Mandate,ref:{
  view?:string;work?:string;replyQuestion?:string;topic?:string;replay?:string
}) {
  if(ref.view && !safe.views.some(v=>v.id===ref.view && safe.work.some(w=>w.id===v.work && w.revision===v.revision)) ||
    ref.work && !safe.work.some(w=>w.id===ref.work) ||
    ref.replyQuestion && !safe.questions.some(q=>q.id===ref.replyQuestion) ||
    ref.topic && !safe.topics?.some(t=>t.id===ref.topic) ||
    ref.replay && !safe.receipts.some(r=>r.work===ref.work && r.id===ref.replay && r.kind==="model" &&
      r.status==="received" && r.input && r.result))throw new ExpiredTimeline();
}
