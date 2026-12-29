import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { executionSummary, riskLabel, type DecisionPreview, type DecisionRow, type DecisionTimeline,
  type InvestmentDefaults, type Mandate, type ResultVersions, type Report, type Work } from "../../shared/agency.ts";

type Scope={owner:number;watermark:number;listRevision:number};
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

function accessVersion(m:Mandate){
  const current=m.revisions.at(-1);
  return fingerprint([m.owner,m.id,m.domain,m.status,current?.version,current?.profile.agent,current?.profile.market?.pool,
    m.views.filter(v=>v.withdrawn).map(v=>[v.id,v.withdrawn]),
    m.knowledge.filter(k=>k.withdrawn || k.state==="withdrawn" || k.state==="withdrawal_pending")
      .map(k=>[k.id,k.state,k.withdrawn]),m.ignoredMemory]);
}

// Cursor-only scan progress never invalidates the result pane. A withdrawal
// also invalidates any open raw material, even at the same timestamp.
export function resultVersions(m:Mandate):ResultVersions {
  const access=accessVersion(m);
  const results=fingerprint([access,m.views.map(v=>[v.id,v.at,v.action,v.claim,v.next.kind,v.risk?.status,
    v.execution?.status,v.executions?.at(-1)?.event,v.outcome?.assessedAt,v.corrections?.length])]);
  return {access,results};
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
  const work=new Map(m.work.map(w=>[w.id,w]));
  const visible=m.views.slice(0,through).flatMap((v,i)=>v.withdrawn?[]:[{v,sequence:i+1}]);
  const prefix=fingerprint([accessVersion(m),scope.listRevision,watermark,through,
    visible.map(({v})=>[v.id,v.work,v.revision])]);
  const signature=(pos:number)=>createHmac("sha256",signingKey).update(prefix+"."+pos).digest("base64url");
  if(match && !timingSafeEqual(Buffer.from(match[4]),Buffer.from(signature(before))))throw new ExpiredTimeline();
  const eligible=visible.filter(r=>r.sequence<=before);
  const items=eligible.slice(-limit).reverse().map(({v,sequence})=>decisionRow(v,work.get(v.work),sequence));
  const pos=eligible.length>limit?items.at(-1)!.sequence-1:0;
  return {mandate:m.id,revision:m.revisions.at(-1)!.version,watermark,total:visible.length,items,
    cursor:pos?[watermark,through,pos,signature(pos)].join("."):undefined};
}

export function decisionPreview(m:Mandate,owner:number,id:string):DecisionPreview {
  requireOwner(m,owner);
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
export function readableMandate(m:Mandate):Mandate {
  const removed=m.views.filter(v=>v.withdrawn);
  const views=new Set(removed.map(v=>v.id));
  const hidden=new Set(removed.map(v=>v.work));
  const withdrawn=m.knowledge.filter(k=>k.withdrawn || k.state==="withdrawn" ||
    k.state==="withdrawal_pending" || views.has(k.view));
  const ignored=new Set(m.ignoredMemory?.map(row=>row.slug));
  if(!removed.length && !withdrawn.length && !ignored.size &&
    !m.work.some(w=>w.recall?.items.some(i=>i.invalid==="withdrawn" || i.invalid==="ignored")))return m;
  if(hidden.size){
    let size;
    do{
      size=hidden.size;
      for(const w of m.work)if(w.parent && hidden.has(w.parent))hidden.add(w.id);
    }while(size!==hidden.size);
  }
  const unavailable=new Set(withdrawn.map(k=>k.id));
  const affected=new Set<string>();
  const work=m.work.filter(w=>!hidden.has(w.id)).map(w=>{
    if(!w.recall)return w;
    const removed=w.recall.items.some(i=>unavailable.has(i.ref) || i.invalid==="withdrawn" || i.invalid==="ignored" ||
      ignored.has(i.external?.slug??"") || ignored.has("fact/"+i.remote));
    if(!removed && !w.recall.hints?.some(h=>unavailable.has(h.ref) || h.local && unavailable.has(h.local)))return w;
    affected.add(w.id);
    return {...w,recall:undefined};
  });
  return {...m,work,views:m.views.filter(v=>!v.withdrawn && !hidden.has(v.work)),
    knowledge:m.knowledge.filter(k=>!unavailable.has(k.id)),
    receipts:m.receipts.filter(r=>!hidden.has(r.work)).map(r=>affected.has(r.work)?
      {...r,input:undefined,result:undefined}:r),
    studies:m.studies.filter(s=>!hidden.has(s.work) && !hidden.has(s.parent)),
    skills:m.skills?.filter(s=>!hidden.has(s.work)),
    questions:m.questions.filter(q=>!q.view || !views.has(q.view)),
    topics:m.topics?.filter(t=>!hidden.has(t.work))};
}

export function knownArtifact(m:Mandate,ref:string){
  return m.work.some(w=>w.artifact===ref || w.snapshot===ref || w.evidence?.includes(ref)) ||
    m.skills?.some(s=>s.sample===ref) || m.receipts.some(r=>r.input===ref || r.result===ref) ||
    m.views.some(v=>v.outcome?.evidence===ref) || m.studies.some(s=>s.review===ref);
}
