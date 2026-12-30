import type {Bar, Mandate, Observation, Receipt, Report, ResearchTopic, Work} from "../../shared/agency.ts";
import {visibleBars} from "./bar-evidence.ts";
import {marketProof} from "./feedback-audit.ts";
import {proofHash} from "./independence.ts";
import type {Access} from "./evidence-access.ts";
import {modelAction,type Judgment} from "./reasoning.ts";
import {normalizePlan} from "./references.ts";
import {deniedExchange,recallRestrictions} from "./recall-visibility.ts";

type Read=<T>(hash:string)=>T;
type Fields=Record<string,unknown>;
function isRecord(v:unknown):v is Fields {
  return Boolean(v && typeof v==="object" && !Array.isArray(v));
}
export type Turn={role:"system"|"user"|"assistant";content:string;tool_calls?:{id:string;type:"function";function:{name:string;arguments:string}}[]}
  |{role:"tool";tool_call_id:string;content:string};
type Snapshot=Fields & {
  identity?:{botId:string;version:string};
  access?:Access;
  available:string[];shown:Fields;triggered?:Work["hit"];pending:{id:string}[];
  topics?:(Omit<ResearchTopic,"reviewAt">&{reviewAt?:number|string})[];
  results:Fields[];prior?:{id:string};cited?:{id:string};capabilities?:{repair:boolean}
};

// Rebuild only what was delivered, including after restart. A tool response is
// evidence for its own ref, never for other IDs in an index or a failed call.
export function packetSnapshot(messages:readonly Turn[]):Snapshot {
  let state:Fields={};
  let shown:Fields={};
  const results=new Map<string,Fields>();
  for(const message of messages){
    if(message.role==="system" || message.role==="assistant")continue;
    const payload=JSON.parse(message.content) as Fields;
    if(message.role==="tool"){
      if(typeof payload.ref==="string")results.set(payload.ref,payload);
      continue;
    }
    if(payload.delta!==true){state={};shown={};results.clear();}
    if(Array.isArray(payload.clear))for(const k of payload.clear)delete state[String(k)];
    const {shown:sent,results:rows,delta,clear,moreAvailable,memoryDelta,...rest}=payload;
    if(isRecord(memoryDelta) && isRecord(state.memory)){
      if(Array.isArray(memoryDelta.clear))for(const k of memoryDelta.clear)delete state.memory[String(k)];
      if(isRecord(memoryDelta.set))Object.assign(state.memory,memoryDelta.set);
    }
    if(Array.isArray(moreAvailable) && Array.isArray(state.available))state.available.push(...moreAvailable);
    Object.assign(state,rest);
    if(isRecord(sent))Object.assign(shown,sent);
    if(Array.isArray(rows))for(const row of rows)if(row?.ref)results.set(row.ref,row);
  }
  return {...state,shown,results:[...results.values()]} as Snapshot;
}

// A stage change can start a new message prefix. The directory alone never proves access.
export function previouslyShown(m:Mandate,w:Work,row:Receipt,packet:Snapshot,read:Read,
  permitted?:(r:Receipt)=>boolean){
  const recovered:Fields=Object.create(null);
  if(row.work!==w.id || !row.promptBoundary || row.kind!=="model" || row.status!=="received")return recovered;
  const readBefore=Array.isArray(packet.readPreviously)?packet.readPreviously:[];
  const candidates=new Set((w.expanded??[]).filter(k=>readBefore.includes(k) && packet.available.includes(k)));
  const memory=isRecord(packet.memory) && Array.isArray(packet.memory.reportRefs)?packet.memory.reportRefs:[];
  for(const i of w.recall?.items??[]){
    if(i.sent && i.original && !i.invalid && memory.includes(i.ref))candidates.add(i.ref);
  }
  for(const key of Object.keys(packet.shown))candidates.delete(key);
  if(!candidates.size)return recovered;
  for(const prior of m.receipts){
    if(prior.id===row.id)return recovered;
    if(prior.work!==w.id || prior.kind!=="model" || prior.status!=="received" || !prior.input || prior.recallSuppressed ||
      prior.trigger==="intake" || prior.at>row.at || prior.promptBoundary!==row.promptBoundary || permitted && !permitted(prior))continue;
    const historical=(prior as {originals?:Record<string,string>}).originals;
    if(historical && Object.entries(historical).some(([ref,hash])=>
      !m.work.some(job=>job.id===ref && job.parent===w.id && job.state==="done" && job.artifact===hash)))continue;
    const history=packetSnapshot(read<{messages:Turn[]}>(prior.input).messages);
    if(history.identity?.botId!==packet.identity?.botId || history.identity?.version!==packet.identity?.version)continue;
    for(const ref of candidates)if(Object.hasOwn(history.shown,ref))recovered[ref]=history.shown[ref];
  }
  return {};
}

/** Replay only references that were resolvable in this exact model turn.
 * The parsed answer is new. Never rewrite the stored response or directory. */
export function recordedReport(m:Mandate,w:Work,row:Receipt,read:Read){
  if(!row.input || !row.result || row.work!==w.id || row.kind!=="model" || row.trigger==="intake" ||
    row.status!=="received" || row.recallSuppressed || row.at<w.at)return;
  const rules=recallRestrictions(m);
  if(rules.hidden.has(w.id) || deniedExchange(row,rules))return;
  const packet=packetSnapshot(read<{messages:Turn[]}>(row.input).messages);
  const answer=modelAction(read<Parameters<typeof modelAction>[0]>(row.result),m.domain);
  if(answer.kind!=="report")return;
  const shown={...packet.shown,...previouslyShown(m,w,row,packet,read,prior=>!deniedExchange(prior,rules))};
  if(packet.triggered)shown[shown.trigger?"marketHit":"trigger"]=packet.triggered;
  for(const result of packet.results)if(typeof result.ref==="string")shown[result.ref]??=result;
  for(const q of packet.pending)shown[q.id]??=q;
  if(packet.prior)shown[packet.prior.id]=packet.prior;
  if(packet.cited)shown[packet.cited.id]=packet.cited;
  for(const item of w.recall?.items??[])if(item.invalid || rules.deniesItem(item))delete shown[item.ref];
  // The same decision can arrive as a question, a historical job or a
  // summarized review. Removal must precede normalization of short names.
  const denied=(key:unknown)=>typeof key==="string" && (rules.deniesRef(key) ||
    key.startsWith("outcome:") && rules.deniesRef(key.slice(8)) ||
    m.questions.some(q=>q.id===key && q.view && rules.deniesRef(q.view)));
  for(const [ref,value] of Object.entries(shown)){
    const item=isRecord(value)?value:{};
    const [,work,part,view]=ref.split("/");
    if(denied(ref) || denied(item.view) || denied(item.work) || denied(item.id) ||
      denied(item.original) || denied(item.assessment) ||
      ref.startsWith("history/") && (denied(work) || denied(item.source)) ||
      ref.startsWith("work/") && (denied(work) || part==="view" && denied(view)) ||
      ref==="reviewResult" && (denied(item.question) || denied(packet.reviewQuestion)) ||
      ref==="prior" && denied(packet.prior?.id) || ref==="cited" && denied(packet.cited?.id))delete shown[ref];
  }
  if(w.trigger!=="paper")normalizePlan(m,w,answer,shown,packet.topics,packet);
  return {packet,shown,answer};
}

type Settlement={samples:{product:string;baseline:Bar;closes:Bar[]}[]};
const price=({close_at,available_at,c,source,quote_unit}:Bar)=>({close_at,available_at,c,source,quote_unit});

export function verifiedRead(read:Read):Read {
  return <T>(hash:string)=>{
    const data=read<T>(hash);
    if(proofHash(data)!==hash)throw Error("原件摘要不一致");
    return data;
  };
}

export function settledPrices(v:Report,asOf:number,read:Read) {
  const w=v.reviewWindow,o=v.outcome;
  if(!w || !o?.evidence || o.status!=="MARKET_ONLY" || w.products.length!==1 || w.bars<1 || w.bars>24 ||
      !Number.isSafeInteger(asOf) || o.assessedAt>asOf*1000 || w.until>asOf)return;
  const checked=verifiedRead(read);
  const proof=checked<Settlement>(o.evidence);
  const original=<T>(hash:string)=>hash===o.evidence?proof as T:checked<T>(hash);
  if(!marketProof({original},v,asOf))return;
  const {product,baseline,closes}=proof.samples[0];
  if(!(baseline.c>0) || baseline.close_at>baseline.available_at || baseline.t+w.interval!==baseline.close_at ||
      closes.at(-1)?.close_at!==w.until || closes.some(b=>b.source!==baseline.source || b.quote_unit!==baseline.quote_unit))return;
  return {product,interval:w.interval,baseline:price(baseline),closes:closes.map(b=>({
    ...price(b),changeFromBaseline:b.c/baseline.c-1,
  })),observedAt:o.assessedAt/1000};
}

export function boundReview(m:Mandate,priorWork:string,rootWork:string,obs:Observation,cutoff:number,read:Read){
  const v=m.views.find(v=>v.work===priorWork);
  const w=m.work.find(w=>w.id===priorWork);
  const window=v?.reviewWindow;
  if(!v?.snapshot || v.withdrawn || v.scenario || v.work===rootWork || v.at>=cutoff*1000 ||
    !Number.isSafeInteger(cutoff) || cutoff>obs.as_of || !w?.artifact || w.state!=="done" || w.stage ||
    w.once || w.parent || w.revisit || w.scenario || !w.finished || w.finished>cutoff*1000 ||
    w.snapshot!==v.snapshot || w.revision!==v.revision || v.revision!==m.revisions.at(-1)?.version ||
    !window || window.pool!==obs.scope.pool || window.interval!==obs.scope.interval ||
    window.products.length!==1 || !obs.scope.products.includes(window.products[0]) ||
    !Number.isSafeInteger(window.bars) || window.bars<1 || window.bars>24 ||
    v.corrections?.some(c=>c.at<=cutoff))throw Error("无法在当前范围复核原判断");
  const checked=verifiedRead(read);
  const saved=checked<Report>(w.artifact),input=checked<Observation>(v.snapshot);
  const product=window.products[0],original=input.instruments.find(i=>i.product.id===product);
  const baseline=visibleBars(original?.data.bars??[],input.as_of).findLast(b=>b.t+window.interval===b.close_at && b.c>0);
  if(!baseline || input.scope.pool!==window.pool || input.scope.interval!==window.interval ||
    input.as_of*1000>v.at || saved.id!==v.id || saved.work!==v.work || saved.revision!==v.revision ||
    saved.at!==v.at || saved.snapshot!==v.snapshot || saved.claim!==v.claim || saved.invalidation!==v.invalidation ||
    saved.reviewWindow?.until!==window.until || saved.reviewWindow.bars!==window.bars ||
    saved.reviewWindow.interval!==window.interval || saved.reviewWindow.pool!==window.pool ||
    saved.reviewWindow.products.length!==1 || saved.reviewWindow.products[0]!==product)
    throw Error("原判断或结算窗口不匹配");
  const first=window.until-(window.bars-1)*window.interval;
  if(first!==(Math.floor(Math.max(input.as_of,v.at/1000)/window.interval)+1)*window.interval)
    throw Error("原判断结算起点不匹配");
  const prior={claim:saved.claim,invalidation:saved.invalidation,product,interval:window.interval,
    decisionAt:Math.floor(saved.at/1000),baseline:price(baseline),first,until:window.until,bars:window.bars};
  const reviewResult=settledPrices(v,cutoff,read);
  if(reviewResult && proofHash(reviewResult.baseline)!==proofHash(prior.baseline))
    throw Error("原判断基准价不匹配");
  return {prior,reviewResult};
}

export function checkDrillAssessment(frame:ReturnType<typeof boundReview>,
  report:Pick<Judgment,"action"|"assessments"|"change"|"uses">){
  const a=report.assessments?.[0];
  const cited=(ref:string)=>report.uses.some(u=>u.ref===ref && u.use!=="reject" && u.reason.trim());
  if(!a || report.assessments?.length!==1 || a.ref!=="prior" || !cited("prior") ||
    a.refs.some(ref=>!cited(ref)) || !a.reason.trim())return "assess_prior_once_with_cited_refs";
  if(!frame.reviewResult && (report.action!=="unresolved" || a.result!=="inconclusive"))
    return "unsettled_window";
  if(frame.reviewResult && !a.refs.includes("reviewResult"))return "cite_settled_result";
  if((a.result==="inconclusive")!==!!a.gap)return "assessment_gap_required_only_if_inconclusive";
  if(a.result==="refuted" && !report.change.trim())return "explain_revision_or_retirement";
}
