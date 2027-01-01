import {waitContext} from "./wait-investigation.ts";
import {requestBarrier,requestSignature} from "./judgment-health.ts";
import {effectiveStyle} from "../../shared/agency.ts";
import {judgmentGuide,judgmentRequest,verifyJudgment,judgmentSelection} from "./judgment-request.ts";
import {fieldOrder} from "./field-order.ts";
import {measurementForAgent} from "./account-risk.ts";
import { registerTrial } from "./trial-registration.ts";
import {soulSystemPrompt} from "../bot-folder.ts";
import type { AgentChoice, Condition, DiscoveryEvent, Mandate, Observation, Receipt, Work } from "../../shared/agency.ts";
import type { ProfessionalInferenceResult } from "../professional-task.ts";
import { componentServices } from "./component-recovery.ts";
import { monitorAccess, monitorNotice, monitorOptions, normalizePlan } from "./planning.ts";
import { macroSources } from "./observation.ts";
import {packetSnapshot, previouslyShown, settledPrices, type Turn} from "./review-evidence.ts";
export {packetSnapshot, previouslyShown} from "./review-evidence.ts";
import { appliedFeedback, authoredDecision, ownerInput, priorCounterexample, privateDecision, workAttention } from "./continuity.ts";
import { availableMethod, methodCandidates,paperReviews,paperWork,researchTrail,workAuthor } from "./records.ts";
import { AnswerIssue } from "./correction.ts";
import { evidenceAccess, memoryDirectory, sameCutoff, wakeWindow } from "./evidence-access.ts";
import { efficiencyAdvice, recordUsage, routineWork, triggerOf } from "./efficiency.ts";
import type { Host } from "./host.ts";
import type { KnowledgeBase } from "./knowledge.ts";
import { current, receipt, type Ledger } from "./ledger.ts";
import { InferenceBreakerError, isRetryableInferenceError, type InferenceBreaker } from "./inference-breaker.ts";
import { fingerprint, ready, type Jobs } from "./research-jobs.ts";
import { question } from "./recall.ts";
import { deniedExchange, recallSources } from "./recall-visibility.ts";
import { englishCue, paperDomain } from "../shared-memory.ts";
import { assertModelAllowed, assertModelRoute } from "./model-policy.ts";
import { toolJob, briefing, shortWindow, factsForAgent, focusEvidence, instructions, lifeGuide, modelAction, researchTools, scheduleCondition, scheduleTime, workContext } from "./reasoning.ts";
import { MAX_CONDITION_MONITORS_PER_PRODUCT, MIN_COMPARABLE_PRICE_DISTANCE, MONITOR_COOLDOWN_MS } from "./monitor-policy.ts";
import { evidenceDomainForWork } from "./evidence-domain.ts";
import { opportunityContext, promptForIdeas, readIdeas, reviewIdeas } from "./opportunities.ts";

import type {ReachBot} from "../../shared/department-reach.ts";
import type {DepartmentReach} from "../../shared/departments.ts";

type Fields=Record<string,unknown>;
const paperGuide = `
Paper study only. Use nautilus_sim. Check state, fills and protection. Read paper review refs for lessons and originals.
With capabilities.simulation.access=trade, only reduce_only exits and safe cancels are supported. No new exposure or template backtests: the simulator cannot enforce current account limits at each fill. Use account-checked historical replay for testing.
Use unique client_order_id. Reconcile uncertainty. Never resend. No real orders, account memory or standing work changes.
Finish with kind=report, action=wait|hold|unresolved, thesis, claim, counter, change, invalidation, uses:[{ref,use,reason}], next:{kind:"none",reason}. Distinguish simulated fills from backtests.`;
// Integration seam for the department policy. A filter can only narrow
// reachable host agents, even when a model supplies a raw delegate action.
export interface DepartmentHooks {
  // The current agency registry exposes model availability but omits department metadata.
  departmentBot?:(id:string)=>ReachBot|undefined;
  departmentReach?:DepartmentReach;
  filterAllowedCollaborators?:(callerId:string,bots:readonly (ReachBot & {name:string;canDelegate?:boolean})[],
    reach?:DepartmentReach)=>{id:string;name:string;section?:string;role?:"vp"|"chief"|"specialist"}[];
  canMutateInvestmentPortfolio?:(bot:Pick<ReachBot,"id"|"section"|"chiefOfStaff">)=>boolean;
}
export function departmentMember(agent:AgentChoice,hooks:DepartmentHooks){
  const bot:ReachBot|undefined=hooks.departmentBot?hooks.departmentBot(agent.id):agent;
  if(!bot || bot.id!==agent.id || bot.hidden)return;
  return {...bot,name:agent.name,canDelegate:agent.canDelegate};
}
export function collaboratorsFor(host:Host,caller:string,hooks:DepartmentHooks){
  const agents=host.agents().flatMap(a=>departmentMember(a,hooks)??[]);
  if(hooks.departmentBot && !agents.some(a=>a.id===caller))return [];
  const allowed=hooks.filterAllowedCollaborators?.(caller,agents,hooks.departmentReach);
  return agents.filter(a=>a.id!==caller && a.canDelegate && (!allowed || allowed.some(b=>b.id===a.id)))
    .map(({id,name})=>({id,name}));
}


type Call=NonNullable<ProfessionalInferenceResult["toolCalls"]>[number];
const sameValue=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);


function toolOutput(m:Mandate,w:Work,call:Call,results:Fields[],added:Set<string>){
  let job;
  try{job=toolJob(call);}
  catch{return {error:"Invalid tool arguments. Check the schema."};}
  const child=m.work.findLast(c=>c.parent===w.id && c.event.split(":").slice(0,3).join(":")==="job:"+w.id+":"+fingerprint({job,source:c.sourceSnapshot??c.snapshot}));
  if(!child)return {error:"Call was not accepted. See correction."};
  if(child.stage==="memory_search" || child.stage==="memory_read")
    return {status:child.state,operation:child.stage,see:"memory and shown",problem:child.problem};
  const item=results.find(r=>r.ref===child.id);
  if(!item)return {status:child.state,problem:child.problem};
  if(added.has(child.id))return {status:"reused",original:child.id};
  added.add(child.id);
  return item;
}

// Keep stable keys in front. Even an appended turn ends with one user delta
// so observations and the clock never split the reusable prefix.
function tail(data:Fields){
  const {identity,domain,timezone,goal,limits,assessmentScope,liveMode,scope,tradeList,capabilities,
    observedAt,shown,triggeredBy,now,...rest}=data;
  return JSON.stringify({identity,domain,timezone,goal,limits,assessmentScope,liveMode,scope,tradeList,capabilities,
    ...rest,observedAt,shown,triggeredBy,now});
}

export function startJudgment(guide:string,packet:Fields):Turn[]{
  return [{role:"system",content:guide},{role:"user",content:tail(packet)}];
}

export function conversation(ledger:Ledger,m:Mandate,w:Work,guide:string,packet:Fields,boundary:string):Turn[]{
  const start=()=>startJudgment(guide,packet);
  const prior=m.receipts.findLast(r=>r.work===w.id && r.kind==="model" && r.status==="received" && r.trigger!=="intake");
  if(!prior?.input || !prior.result || prior.recallSuppressed || prior.promptBoundary!==boundary)return start();
  const {messages}=ledger.read<{messages:Turn[]}>(prior.input);
  if(messages[0]?.content!==guide)return start();
  const reply=ledger.read<ProfessionalInferenceResult>(prior.result);
  return continueJudgment(guide,packet,messages,reply,w,(call,rows,added)=>toolOutput(m,w,call,rows,added));
}

export function continueJudgment(guide:string,packet:Fields,messages:Turn[],reply:ProfessionalInferenceResult,
  w:Pick<Work,"expanded"|"activeRead">,output:(call:Call,rows:Fields[],added:Set<string>)=>unknown):Turn[]{
  const start=()=>startJudgment(guide,packet);
  if(messages[0]?.role!=="system" || messages[0].content!==guide)return start();
  const previous=packetSnapshot(messages);
  const priorMemory=previous.memory,nextMemory=packet.memory;
  // A delta can remove a directory entry from the snapshot, but never
  // removes its text from the actual messages sent to the provider.
  if(isRecord(priorMemory))for(const key of ["hints","timeline","candidates"]){
    const before=priorMemory[key],after=isRecord(nextMemory)?nextMemory[key]:undefined;
    if(Array.isArray(before) && before.some(row=>!Array.isArray(after) || !after.some(item=>sameValue(item,row))))return start();
  }
  if(isRecord(priorMemory) && Array.isArray(priorMemory.reportRefs) && priorMemory.reportRefs.length &&
    (!isRecord(nextMemory) || !Array.isArray(nextMemory.reportRefs) ||
      priorMemory.reportRefs.some(ref=>!(nextMemory.reportRefs as unknown[]).includes(ref))))return start();
  if(Array.isArray(packet.available) && previous.available?.some(ref=>!(packet.available as string[]).includes(ref)))return start();
  const ids=new Set<string>(),added=new Set(previous.results.map(r=>String(r.ref)));
  const calls=reply.toolCalls??[];
  for(const c of calls){
    if(!c.id || ids.has(c.id))return start();
    ids.add(c.id);
  }
  const assistant:Turn={role:"assistant",content:reply.text??""};
  if(calls.length)assistant.tool_calls=calls.map(({id,name,arguments:args})=>({id,type:"function",function:{name,arguments:args}}));
  const turns:Turn[]=[...messages,assistant];
  const rows=packet.results as Fields[];
  for(const call of calls)turns.push({role:"tool",tool_call_id:call.id,
    content:JSON.stringify(output(call,rows,added))});
  const delta:Fields={delta:true};
  const clear=Object.keys(previous).filter(k=>k!=="shown" && k!=="results" && packet[k]===undefined);
  if(clear.length)delta.clear=clear;
  for(const [key,value] of Object.entries(packet)){
    if(key==="shown" || key==="results" || value===undefined)continue;
    if(key==="memory" && isRecord(value) && isRecord(priorMemory)){
      const remove=Object.keys(priorMemory).filter(k=>value[k]===undefined);
      const set=Object.fromEntries(Object.entries(value).filter(([k,v])=>v!==undefined && !sameValue(v,priorMemory[k])));
      if(!remove.length && !Object.keys(set).length)continue;
      const patch={set,clear:remove.length?remove:undefined};
      if(JSON.stringify(patch).length+8<JSON.stringify(value).length)delta.memoryDelta=patch;
      else delta.memory=value;
    }else if(key==="available" && Array.isArray(value) && previous.available?.every(v=>value.includes(v))){
      const added=value.filter(v=>!previous.available.includes(v));
      if(added.length)delta.moreAvailable=added;
    }else if(key==="now" || key==="observedAt" || !sameValue(value,previous[key]))delta[key]=value;
  }
  const extra=rows.filter(r=>!added.has(String(r.ref)));
  if(extra.length)delta.results=extra;
  const updates=Object.entries(packet.shown as Fields).filter(([key,v])=>{
    // Do not overwrite an expanded original with the next lightweight preview.
    if(w.expanded?.includes(key) && Object.hasOwn(previous.shown,key) && !w.activeRead?.includes(key))return false;
    return !sameValue(previous.shown[key],v);
  });
  if(updates.length)delta.shown=Object.fromEntries(updates);
  turns.push({role:"user",content:tail(delta)});
  return turns;
}

// 只折叠已出判断的同版事件。浮点聚合末位可能抖动，原数值、来源和修订时点仍留在快照。
function eventKey(e:DiscoveryEvent) {
  const sources=macroSources(e);
  if(sources)return sources+":"+e.severity;
  return e.kind==="market" && e.product && e.metric && e.observed!=null
    ? JSON.stringify([e.product,e.source,e.interval,e.at,e.available_at,e.metric,e.unit,e.observed.toPrecision(15)])
    : e.id;
}

export function discoveryEvents(m:Mandate,w:Work,at:number,events:DiscoveryEvent[]){
  const current=new Set(w.scanEvents?.map(eventKey));
  const prior=new Set(m.views.filter(v=>!v.withdrawn && !v.scenario && v.at<=at*1000).map(v=>v.work));
  const seen=new Set(m.work.flatMap(t=>prior.has(t.id) && !t.once && !t.revisit?t.scanEvents?.map(eventKey)??[]:[]));
  const fresh:DiscoveryEvent[]=[], news:DiscoveryEvent[]=[], moves:DiscoveryEvent[]=[];
  for(const event of events){
    const key=eventKey(event);
    if(current.has(key))continue;
    if(!w.once && !w.revisit && !w.scenario && seen.has(key)){
      if(event.kind==="news"){news.push(event);continue;}
      if(event.kind==="signal" || event.kind==="market"){moves.push(event);continue;}
    }
    fresh.push(event);
  }
  return {fresh,news,moves};
}
export function discoveryContent(m:Mandate,w:Work,obs:Observation){
  if(!obs.discovery)return;
  const {coverage,gaps,events,universe,next_offset,reasons}=obs.discovery;
  const included=new Set(obs.instruments.filter(i=>i.quote).map(i=>i.product.id));
  const quotes=obs.discovery.quotes?.filter(q=>!included.has(q.product)).map(({product,ticker,premium})=>({product,ticker,premium}));
  const {fresh,news,moves}=discoveryEvents(m,w,obs.as_of,events);
  const fullDiscovery={coverage,gaps,events:fresh,earlierNews:news.length||undefined,earlierMoves:moves.length||undefined,reasons,next_offset,quotes,
    universe:universe.map(({id,base,market,venue,currency,kind})=>({id,base,market,venue,currency,kind}))};
  return {fullDiscovery,news,moves};
}

const FACTOR_ENTRY_KEYS=["factor_name","name","metric","symbol","product","value","unit","period","source","available_at","t"] as const;

function isRecord(v:unknown):v is Fields {
  return Boolean(v && typeof v==="object" && !Array.isArray(v));
}

function isNamedMetricRow(v:unknown):v is Fields {
  if(!isRecord(v))return false;
  const hasName=typeof v.factor_name==="string" || typeof v.name==="string" || typeof v.metric==="string";
  return hasName && ("value" in v || "score" in v || "ratio" in v);
}

function compactStructured(value:unknown,depth:number,limits:{str:number;arrHead:number;arrTail:number},state:{compacted:boolean}):unknown {
  if(value==null || typeof value==="number" || typeof value==="boolean")return value;
  if(typeof value==="string"){
    if(value.length<=limits.str)return value;
    state.compacted=true;
    return value.slice(0,limits.str)+"...("+value.length+" characters, read full ref)";
  }
  if(Array.isArray(value)){
    if(value.length>0 && value.every(isNamedMetricRow)){
      // Preserve every named factor/metric entry so tail fields (e.g. taker/active buy ratio, OI) are never dropped.
      return value.map(item=>{
        const slim:Fields={};
        for(const key of FACTOR_ENTRY_KEYS)if(key in item)slim[key]=item[key];
        for(const [k,v] of Object.entries(item)){
          if(k in slim)continue;
          if(v==null || typeof v==="number" || typeof v==="boolean" || (typeof v==="string" && v.length<=80))slim[k]=v;
          else state.compacted=true;
        }
        return slim;
      });
    }
    const maxKeep=limits.arrHead+limits.arrTail;
    if(value.length>maxKeep){
      state.compacted=true;
      return {
        total:value.length,
        omitted:value.length-maxKeep,
        head:value.slice(0,limits.arrHead).map(v=>compactStructured(v,depth+1,limits,state)),
        tail:value.slice(-limits.arrTail).map(v=>compactStructured(v,depth+1,limits,state)),
      };
    }
    return value.map(v=>compactStructured(v,depth+1,limits,state));
  }
  if(isRecord(value)){
    const out:Fields={};
    for(const [k,v] of Object.entries(value)){
      if(depth>=6 && (Array.isArray(v) || isRecord(v))){
        state.compacted=true;
        out[k]=Array.isArray(v)?`[Array(${v.length})]`:`[Object(${Object.keys(v).length} keys)]`;
      } else {
        out[k]=compactStructured(v,depth+1,limits,state);
      }
    }
    return out;
  }
  return value;
}

export function compactFields(raw:Fields):Fields{
  const rows=raw.rows;
  if(!Array.isArray(rows) || rows.length<4 || !rows.every(isRecord))return raw;
  const keys=Object.keys(rows[0]);
  if(rows.some(r=>Object.keys(r).length!==keys.length || keys.some(k=>!Object.hasOwn(r,k))))return raw;
  const fixed=keys.filter(k=>rows.every(row=>sameValue(row[k],rows[0][k])));
  const constants=Object.fromEntries(fixed.map(k=>[k,rows[0][k]]));
  const columns=keys.filter(k=>!Object.hasOwn(constants,k));
  const packed={constants,columns,values:rows.map(row=>columns.map(k=>row[k]))};
  const view=JSON.stringify(packed).length<JSON.stringify(rows).length?{...raw,rows:packed}:raw;
  const orderStats=fieldOrder(raw);
  return orderStats?{...view,orderStats}:view;
}

export function digestResult(value:Fields,maxChars=16_000):Fields {
  const {holdout_ranges:ranges,result_float_tokens,...body}=value;
  const base:Fields={...body,...(Array.isArray(ranges)?{ranges:ranges.length}:{})};
  if(JSON.stringify(base).length<=maxChars)return base;
  const state={compacted:false};
  let compacted=compactStructured(base,0,{str:800,arrHead:2,arrTail:6},state) as Fields;
  if(JSON.stringify(compacted).length>maxChars){
    compacted=compactStructured(base,0,{str:240,arrHead:1,arrTail:3},state) as Fields;
  }
  return state.compacted?{...compacted,partial:true,availableViaRead:true}:compacted;
}

// Preserve actionable thresholds at a glance, even when many monitors share
// one product. Read directory.monitors before editing a compound rule.
function monitorBrief(c:Omit<Condition,"at"|"deadline">) {
  if(c.kind==="condition" && c.rule){
    const {metric,window,operator,threshold}=c.rule;
    return (metric+"["+window+"] "+operator+" "+threshold+(c.and?.length?" + "+c.and.length+" conditions":"")).slice(0,60);
  }
  if(c.kind==="price")return [c.direction,c.price].join(" ");
  return c.reason.slice(0,60);
}

// Routine scans keep hard constraints, positions, open orders, trigger proof and
// the latest observation. Every deferred family has a working read path.
export function triggerNews(news:DiscoveryEvent[]){
  const sources:{index:number;id:string;url?:string;related?:string[]}[]=[];
  const items=news.map(({ref,id,url,related,...fact},index)=>{
    const defer=!!ref && news.length>=4;
    if(defer)sources.push({index,id,url,related:related?.map(row=>row.url)});
    return {...fact,ref:"trigger.news",sourceId:ref,...(defer?{}:{id,url}),
      related:related?.map(({ref:sourceId,url:link,...row})=>({...row,sourceId,...(defer?{}:{url:link})}))};
  });
  return {items,sources};
}

function scanFacts(obs:Observation,w:Work,shown:Fields,available:string[]){
  const wanted=new Set(w.activeRead);
  const defer=(key:string,preview?:unknown)=>{
    if(!Object.hasOwn(shown,key))return;
    if(!available.includes(key))available.push(key);
    if(!wanted.has(key)){
      if(preview===undefined)delete shown[key];
      else shown[key]=preview;
    }
  };
  if(obs.collection)defer("collection",{status:obs.collection.status,enabled:obs.collection.enabled,
    source:obs.collection.source,as_of:obs.collection.as_of});
  if(obs.discovery && isRecord(shown.discovery)){
    const d=shown.discovery;
    defer("discovery",{gaps:d.gaps,next_offset:d.next_offset,
      eventCount:Array.isArray(d.events)?d.events.length:0,read:"discovery"});
  }
  for(const [n,item] of obs.instruments.entries()){
    const key="product"+n,meta=shown[key];
    if(isRecord(meta)){
      const {product,fx,missing,gaps,issues,closed,requested,study_costs,error}=meta;
      const {venue,symbol,id,kind,market,currency,multiplier}=item.product;
      const quote=item.quote;
      const sameProduct=quote && quote.product===id && quote.venue===venue && quote.symbol===symbol && quote.currency===currency;
      defer(key,{product:product && {id,symbol,venue,market,kind,currency,multiplier},fx,missing,gaps,
        issues,closed,requested,error,units:item.units,study_costs,trading_terms:item.trading_terms,
        quote:sameProduct?{ticker:quote.ticker,premium:quote.premium}:quote});
    }
    const focus=shown[n+".focus"];
    if(isRecord(focus) && Array.isArray(focus.factors)){
      const factors=focus.factors.map(({factor_name,value,source,unit,period,close_at,available_at})=>
        ({factor_name,value,source,unit,period,close_at,available_at}));
      defer(n+".focus",{...focus,factors});
    }
    const bars=shown[n+".bars"];
    if(!obs.scope.required.includes("bars") && isRecord(bars) && Array.isArray(bars.last)){
      const latest=bars.last.at(-1);
      if(latest)defer(n+".bars",{count:bars.count,last:[latest]});
    }
    for(const group of ["factors","book","news","signals","derivatives"] as const){
      const name=n+"."+group,rows=shown[name];
      if(obs.scope.required.includes(group) || !Array.isArray(rows) || JSON.stringify(rows).length<640)continue;
      if(group==="derivatives")defer(name,{count:rows.length,last:rows.at(-1)});
      else if(group==="factors"){
        const selected=rows.filter(r=>["TAKER_BUY_RATIO","VOLUME_SMA_RATIO","OI_CHANGE_PCT","FUNDING_RATE"].includes(r.factor_name));
        defer(name,selected.length?{count:rows.length,selected}:undefined);
      }else defer(name);
    }
  }
  if(isRecord(shown["wake.window"]) && JSON.stringify(shown["wake.window"]).length>1400)defer("wake.window");
}

export function routineTopics(context:ReturnType<typeof workContext>) {
  return context.topics?.map(t=>t.id===context.focus || context.topicCandidates?.includes(t.id)?t:
    {...t,question:t.question.slice(0,72),reason:"See directory.topics",
      hypothesis:undefined,counter:undefined,priority:undefined,condition:undefined,invalidation:undefined});
}

export function executionFeedback(m:Mandate,w:Work,obs:Observation) {
  const p=current(m).profile;
  if(!p.memory || w.once || w.revisit || w.scenario || w.trigger==="paper" || obs.scope.pool!==p.market?.pool ||
      ((w.replyTo??p.delivery)?.chat??1)<=0)return;
  const cutoff=obs.as_of*1000+999;
  const visible=(v:Mandate["views"][number])=>v.at<=cutoff && v.work!==w.id && !v.corrections?.some(c=>c.effect!=="same") &&
    (v.risk?.accountGrant?.account_id??null)===(obs.accountGrant?.account_id??null) && privateDecision(m,p.agent,v);
  const last=m.views.findLast(visible);
  if(!last)return;
  const recent=m.views.flatMap(v=>{
    if(v.at>cutoff || v.work===w.id || !v.intent || v.intent.pool!==obs.scope.pool ||
        v!==last && !v.executions?.some(e=>e.at>last.at && e.at<=cutoff) ||
        !visible(v))return [];
    const event=v.executions?.filter(e=>e.at<=cutoff).sort((a,b)=>b.at-a.at || b.event-a.event)[0];
    const result=event?.result??v.execution;
    const at=event?.at??v.at;
    return result && (v===last || at>last.at)?[{v,at,result}]:[];
  }).sort((a,b)=>b.at-a.at)[0];
  if(!recent)return;
  const {v,at,result}=recent;
  return {decision:v.id,at,status:result.status,reason:result.reason,
    ...(!paperWork(m,v.work) && {originalThesis:englishCue(v.thesis,240),invalidIf:englishCue(v.invalidation,160)}),
    protection:result.orders.filter(o=>o.stopOrder || o.takeOrder || o.remainingProtection).map(o=>({
      symbol:o.symbol,state:o.state,stop:o.stopOrder?o.stop:undefined,takeProfit:o.takeOrder?o.takeProfit:undefined,
      pendingCleanup:o.remainingProtection})),
    fills:result.orders.flatMap(o=>{
      const exit=o.stopFill??o.takeFill,fill=exit??o;
      if(!fill.order || !(Number(fill.quantity)>0))return [];
      return [{symbol:o.symbol,side:exit?o.stopSide:o.side,stop:!!o.stopFill,takeProfit:!!o.takeFill,quantity:fill.quantity,
        average:fill.average,realized:fill.realized,fees:fill.fees,feePending:!exit && o.feePending || undefined}];
    })};
}

export function judgmentTools(access:{canReadMemory:boolean;news:boolean;cli:boolean;collaborators:boolean;remember:boolean;skills:boolean}){
  return researchTools.filter(fn=>{
    if(fn.name==="nautilus_sim")return false;
    if(fn.name==="memory_read" || fn.name==="memory_search")return access.canReadMemory;
    if(fn.name==="intelligence")return access.news;
    if(fn.name==="cli")return access.cli;
    if(fn.name==="delegate")return access.collaborators;
    if(fn.name==="remember_method")return access.remember;
    if(fn.name==="skill")return access.skills;
    return true;
  });
}

export function packets(ledger:Ledger,host:Host,memory:KnowledgeBase,jobs:Jobs,breaker?:InferenceBreaker,hooks:DepartmentHooks={}) {
  // Recheck also pins the last possible scope of an untagged legacy request.
  // Temporary verification gaps block replay without revoking owner history.
  function reusable(m:Mandate,w:Work,r:Receipt){
    if(r.recallSuppressed)return false;
    if(w.trigger==="paper")return true;
    if(!w.recall)return !r.recallSources?.length;
    if(deniedExchange(r,memory.recheckRecall(m,w)))return false;
    return !r.recallSources?.some(s=>w.recall?.items.some(i=>i.ref===s.ref && i.invalid) ||
      s.key?.startsWith("fact/") && s.ref.startsWith("fact:") &&
      !w.recall?.hints?.some(h=>!h.local && h.ref===s.ref));
  }
  function outputs(m:Mandate,w:Work,available:string[],shown:Fields,sources:string[],later:string[],base?:Observation,supplements?:Observation[]) {
    const results:Fields[]=[];
    let sequence=0;
    for(const item of m.work) {
      if(item.stage==="memory_search" || item.stage==="memory_read")continue;
      if(item.parent!==w.id || (w.trigger==="paper")!==(item.stage==="nautilus_sim"))continue;
      const citeAs="R"+(++sequence);
      if(!["done","blocked","unknown"].includes(item.state))continue;
      const head={ref:item.id,citeAs,kind:item.stage,task:englishCue(item.task,100)||item.stage,status:item.state,problem:item.problem};
      if(!item.artifact){results.push(head);continue;}
      const raw=ledger.read<Fields>(item.artifact);
      if(item.stage==="nautilus_sim" && raw.domain!==paperDomain)throw new Error("无法核实模拟回执来源");
      available.push(item.id);
      const expanded=w.activeRead?.includes(item.id);
      if(item.stage==="evidence"){
        const obs=raw as Observation;
        if(!base || item.state!=="done" || item.revision!==w.revision || item.snapshot!==w.snapshot || !sameCutoff(base,obs)){
          available.pop();
          results.push({...head,status:"unavailable",problem:"The original evidence no longer matches this work and cutoff."});
          continue;
        }
        if(w.evidence?.includes(item.artifact))supplements?.push(obs);
        sources.push(item.id);
        if(obs.later_evidence && !w.revisit)later.push(item.id);
        const window=!expanded && shortWindow(obs);
        const refs=factsForAgent(obs);
        const detail=briefing(obs,refs,expanded?Object.keys(refs):[]);
        const covered=new Set(window?[...Object.keys(window.series),...Object.keys(window.deferredToRead??{})].map(k=>"0."+k):[]);
        const extra=Object.fromEntries(Object.entries(detail.shown).filter(([key])=>!covered.has(key)));
        if(window && extra.product0){
          const {units,requested,closed,gaps,missing,as_of,...meta}=extra.product0 as Fields;
          extra.product0=meta;
        }
        results.push({...head,as_of:window?undefined:obs.as_of,interval:window?undefined:obs.scope.interval,unavailable:raw.unavailable,
          data:extra,window:window||undefined,available:detail.available,
          later_evidence:obs.later_evidence && {as_of:obs.later_evidence.as_of,
            coverage:obs.later_evidence.instruments.map(i=>i.backfill)}});
      } else if(item.stage==="intelligence" && !expanded) {
        const info=raw as import("../../shared/agency.ts").Intelligence;
        results.push({...head,as_of:info.as_of,total:info.total,next_offset:info.next_offset,gaps:info.gaps,
          market_cutoff:raw.market_cutoff,later:raw.later,affected:info.affected,
          items:info.items.map(({id,title,source_domain,source_url,published_at,available_at,correction,duplicate_of})=>
            ({id,title,source_domain,source_url,published_at,available_at,correction,duplicate_of}))});
      } else {
        // Numeric source tokens are for byte verification only, including on expanded reads.
        let body=item.stage==="fields" && !expanded?compactFields(raw):raw;
        if(item.stage==="measure")body=measurementForAgent(raw);
        if(expanded && (item.stage==="program" || item.stage==="skill") && Object.hasOwn(raw,"result_float_tokens")){
          body={...raw};
          delete body.result_float_tokens;
        }
        const data=expanded?body:digestResult(body,item.stage==="program" || item.stage==="fields"?6000:12_000);
        results.push({...head,data});
      }
      if(expanded)shown[item.id]=results.pop();
    }
    return results;
  }
  async function assemble(m:Mandate,w:Work,obs?:Observation) {
    const p=current(m).profile;
    const refs=obs?factsForAgent(obs):{};
    const {available,shown}=obs?briefing(obs,refs,w.activeRead??[]):{available:[] as string[],shown:{} as Fields};
    for(const file of m.attachments) {
      if(w.revisit && file.at>(m.views.find(v=>v.id===w.original)?.at??0))continue;
      available.push(file.id);
      if(w.activeRead?.includes(file.id))shown[file.id]={name:file.name,body:file.body};
    }
    const recall=await memory.prepare(m,w,obs);
    if(!ready(m,w))throw new Error("委托已变更");
    const memories:Fields={};
    let personalStatus:string|undefined;
    const destination=w.replyTo??p.delivery;
    const privateContext=!!host.experiences && p.memory && !w.revisit && !w.scenario && (!destination || destination.chat>0);
    if(host.experiences && privateContext){
      const budget=w.memoryRecallBudget??{used:recall.tokens??0,ceiling:recall.budget??7000,epoch:w.at};
      const version=host.experiences.correctionVersion?.(p.agent);
      if(w.correctionVersion!==version || w.experienceRefs?.some(ref=>!host.experiences?.visible(p.agent,ref))){
        delete w.experienceRefs;
        budget.used=Math.max(0,budget.used-(w.experienceTokens??0));
        delete w.experienceTokens;
      }
      w.correctionVersion=version;
      const available=Math.min(1200,budget.ceiling-budget.used);
      const self=await host.experiences.read(p.agent,w.experienceRefs?1200:Math.max(0,available),
        {cutoff:recall.cutoff,query:question(m,w,obs),
          refs:w.experienceRefs,liveCorrections:true,ambient:true}).catch(()=>undefined);
      if(!ready(m,w))throw new Error("委托已变更");
      personalStatus=self?.status??"unavailable";
      if(self?.status==="ready" && !w.experienceRefs)w.correctionVersion=host.experiences.correctionVersion?.(p.agent);
      if(self){
        if(!w.experienceRefs && (self.items.length || self.status==="ready")){
          w.experienceRefs=self.items.map(item=>item.ref);
          w.experienceTokens=self.used;
          w.memoryRecallBudget={...budget,used:budget.used+self.used};
          recall.tokens=w.memoryRecallBudget.used;
        }
        for(const item of self.items)memories[item.ref]=item;
      }
    }
    if(w.recall)memory.recheckRecall(m,w);
    const earlier:{ref:string;text:string;title:string;start?:number;end?:number;more?:boolean}[]=[];
    for(const item of recall.items) {
      if(!memory.visibleRef(m,item.ref,w))continue;
      if(item.original && item.sent && item.external && !w.activeRead?.includes(item.ref)){
        available.push(item.ref);
        earlier.push({ref:item.ref,text:item.text,title:item.external.title,start:item.external.start,end:item.external.end,more:item.external.more});
        continue;
      }
      memories[item.ref]={...item,sent:undefined,accountEntity:undefined};
    }
    if(obs && !w.revisit && !w.scenario)focusEvidence(m,w,obs,shown);
    const sources:string[]=[],lateSources:string[]=[];
    const supplements:Observation[]=[];
    const results=outputs(m,w,available,shown,sources,lateSources,obs,supplements);
    if(obs && w.wakeEvidence){
      const window=ledger.read<Observation>(w.wakeEvidence);
      if(wakeWindow(w,obs,window)){
        if(w.evidence?.includes(w.wakeEvidence))supplements.push(window);
        sources.push("wake.window");
        if(window.later_evidence && !w.revisit)lateSources.push("wake.window");
        const compact=shortWindow(window);
        available.push("wake.window");
        const full=factsForAgent(window);
        shown["wake.window"]=compact && !w.activeRead?.includes("wake.window")?compact:
          {interval:window.scope.interval,as_of:window.as_of,data:briefing(window,full,Object.keys(full)).shown};
      }
    }
    const context=workContext(m,w,obs,host.settingsError?.());
    const routine=!!obs && routineWork(m,w);
    const wait=obs && waitContext(m,w,obs,ledger.read,host.settingsError?.());
    if(wait)shown.waitReview=wait;
    const attention=obs && workAttention(m,w,obs);
    if(attention){
      if(routine){
        available.push("attention");
        shown.attention=w.activeRead?.includes("attention")?attention:{
          observationSince:attention.observationSince,scanGap:attention.scanGap,
          repeatedWaits:attention.recent?.length,outstanding:attention.outstanding,read:"attention"};
      }else shown.attention=attention;
      for(const {ref} of attention.failures){
        available.push(ref);
        if(!w.activeRead?.includes(ref))continue;
        const old=m.work.find(a=>"failure/"+a.id===ref)!;
        const record=m.receipts.findLast(r=>r.work===old.id);
        shown[ref]={id:old.id,at:old.at,state:old.state,stage:old.stage,problem:old.problem??old.probeGap,
          receipt:record && {id:record.id,at:record.at,status:record.status},original:old.original};
      }
    }
    const counter=privateContext && obs && priorCounterexample(m,w,obs);
    if(counter){
      const {ref,view,prior,assessment}=counter;
      w.feedbackRef=ref;
      shown[ref]={kind:"ownCounterexample",original:prior.id,claim:prior.claim,assessment:view.id,
        reason:assessment.reason,at:view.at,evidence:prior.outcome!.evidence,
        originalSubjects:prior.subjects,reviewSubjects:view.subjects};
    }
    const trail=obs && researchTrail(m,w,obs);
    const history=[];
    if(obs && trail?.length){
      const sources=new Map(m.work.map(job=>[job.id,job]));
      for(let i=0;i<trail.length;i+=12){
        const key=i?"directory.history."+(i/12+1):"directory.history";
        available.push(key);
        const open=w.activeRead?.includes(key);
        const page=[];
        for(const entry of trail.slice(i,i+12)){
          if(history.length>=6 && !open && !w.expanded?.includes(key) &&
            !w.expanded?.includes(entry.ref) && !w.activeRead?.includes(entry.ref))continue;
          const row=sources.get(entry.source);
          const old=row?.snapshot?ledger.read<Observation>(row.snapshot):undefined;
          if(!row || !old || old.scope.pool!==obs.scope.pool || old.as_of>obs.as_of)continue;
          available.push(entry.ref);
          page.push(entry);
          if(history.length<6)history.push(entry);
          if(w.activeRead?.includes(entry.ref))shown[entry.ref]={...entry,as_of:old.as_of,interval:old.scope.interval,
            inputs:row.inputs,sample:digestResult(ledger.read<Fields>(row.artifact!)),historical:true};
        }
        if(open)shown[key]=page;
      }
    }
    const methods=obs && p.memory && !w.revisit && !w.scenario?methodCandidates(m,w.id,obs.as_of*1000+999).map(r=>({...r,
      question:englishCue(r.question),hint:"Read ref before using fromMethod."})):[];
    for(const [index,entry] of methods.entries()){
      const page=Math.floor(index/12);
      const key=page?"directory.methods."+(page+1):"directory.methods";
      if(index>=5 && !w.expanded?.includes(key) && !w.activeRead?.includes(key) && !w.expanded?.includes(entry.ref))continue;
      available.push(entry.ref);
      if(!w.activeRead?.includes(entry.ref))continue;
      const sample=m.work.find(row=>row.id===entry.ref)!;
      const original=ledger.read<Fields>(sample.artifact!);
      const input=sample.snapshot?ledger.read<Observation>(sample.snapshot):undefined;
      shown[entry.ref]={question:sample.task,code:sample.inputs?.code,codeHash:original.code_hash,context:sample.context,
        version:original.version,runtime:original.runtime,as_of:input?.as_of,
        units:input?.instruments.map(i=>({product:i.product.id,units:i.units})),
        sample:digestResult(original),note:"Historical example. Check time, product and version before reuse."};
    }
    // A directory is expandable but is never evidence for an individual question.
    const queue=context.backlog??[];
    const monitorIndex="directory.monitors";
    const permissions=obs && monitorOptions(m.work,monitorAccess(m,w,obs,supplements),w.correction?.monitorConflict);
    // A watch may remain useful context even when this work cannot change it.
    // Only expose an action ID if the model can actually use it here.
    const handle=(id:string)=>!permissions || permissions.editIds.includes(id)?{id}:
      {id:permissions.nextRefs.includes(id)?id:undefined,readOnly:true};
    if(context.monitors.length){
      available.push(monitorIndex);
      if(w.activeRead?.includes(monitorIndex))shown[monitorIndex]=context.monitors.map(item=>{
        const original=m.work.find(a=>a.id===item.id);
        return {...item,...handle(item.id),condition:original?.wake && scheduleCondition(original.wake),gap:original?.probeGap};
      });
    }
    const pageSize=routine?3:6;
    const later=queue.slice(pageSize);
    const pages=[] as string[];
    for(let i=0;i<later.length;i+=24){
      const key="directory.backlog."+(1+i/24);
      pages.push(key);
      if(w.activeRead?.includes(key))shown[key]=later.slice(i,i+24);
    }
    const selected=queue.filter((_q,i)=>i<pageSize || w.expanded?.includes("directory.backlog."+(1+Math.floor((i-pageSize)/24))));
    for(const row of selected)available.push(row.id);
    available.push(...pages);
    context.backlog=queue.length?queue.slice(0,pageSize):undefined;
    for(const q of context.pending){
      if(!available.includes(q.id))available.push(q.id);
      if(w.activeRead?.includes(q.id))shown[q.id]={...q,text:m.questions.find(row=>row.id===q.id)?.text??q.text};
    }
    for(const q of context.pending)if(q.view && (q.id===context.reviewQuestion || w.expanded?.includes(q.id) || w.activeRead?.includes(q.id))){
      const v=m.views.find(item=>item.id===q.view && !item.withdrawn);
      if(!v)continue;
      const review=q.id===context.reviewQuestion;
      // A long historic report is not evidence until read by its question ID.
      // Keep the outcome visible so the agent can decide whether to open it.
      if(review && routine && !w.activeRead?.includes(q.id) && !w.expanded?.includes(q.id) &&
        Buffer.byteLength(JSON.stringify([v.claim,v.counter,v.invalidation,v.subjects]))>650){
        const author=workAuthor(m,v.work);
        shown.reviewResult={question:q.id,decisionAt:v.at,action:v.action,author:author?.owner,
          status:v.outcome?.status,assessedAt:v.outcome?.assessedAt,findings:v.outcome?.findings,
          corrections:v.corrections?.filter(c=>obs && c.at<=obs.as_of).length,signal:v.signalReview?.status,
          readBeforeAssessment:q.id};
        continue;
      }
      shown[q.id]={...q,text:m.questions.find(row=>row.id===q.id)?.text??q.text,
        action:v.action,claim:v.claim,counter:v.counter,invalidation:v.invalidation,
        outcome:review?undefined:v.outcome,corrections:v.corrections?.filter(c=>obs && c.at<=obs.as_of).map(c=>ledger.read(c.evidence))};
      if(review)shown.reviewResult={question:q.id,decisionAt:v.at,outcome:v.outcome,signal:v.signalReview,
        prices:obs && v.reviewWindow?.interval===obs.scope.interval && v.reviewWindow.pool===obs.scope.pool &&
          v.reviewWindow.products.every(product=>obs.scope.products.includes(product))?
          settledPrices(v,obs.as_of,ledger.read):undefined,
        author:workAuthor(m,v.work),
        application:privateContext && obs && !w.once?appliedFeedback(m,p.agent,v,obs.as_of*1000):undefined,
        ownFeedback:privateContext && !w.once && !!v.outcome?.evidence && authoredDecision(m,p.agent,v) || undefined,
        originalSubjects:v.subjects?.map(s=>{
          const old=m.topicHistory?.findLast(t=>t.work===s.work && s.id===t.id && t.version===s.version);
          return {...s,hypothesis:old?.hypothesis,counter:old?.counter,invalidation:old?.invalidation};
        })};
    }
    const monitorCount=context.monitors.length;
    const independent=!!obs && !w.revisit && !w.scenario;
    const directory=(name:string,items:unknown)=>{
      const key="directory."+name;
      available.push(key);
      if(w.activeRead?.includes(key))shown[key]=items;
    };
    if(context.prior && obs){
      const v=m.views.find(v=>v.id===context.prior?.id && !v.withdrawn);
      if(v)directory("prior",{claim:v.claim,counter:v.counter,invalidation:v.invalidation,action:v.action,at:v.at,
        subjects:v.subjects,next:v.next && scheduleCondition(v.next),changes:v.change,review:v.reviewWindow,outcome:v.outcome,
        risk:v.risk && {status:v.risk.status,conflicts:v.risk.conflicts,missing:v.risk.missing,warnings:v.risk.warnings}});
    }
    if(context.topics?.length){
      const ids=new Set(context.topics.map(t=>t.id));
      directory("topics",m.topics?.filter(t=>ids.has(t.id)).map(({refs,source,...t})=>({...t,reviewAt:scheduleTime(t.reviewAt)})));
    }
    if(routine){
      context.topics=routineTopics(context);
      if(w.trigger!=="ask")context.instruction=w.wake && w.task===w.wake.reason && context.triggeredBy?.condition.reason===w.task ?
        "Reassess the previous plan quoted in triggeredBy.condition.reason using current evidence.":
        englishCue(w.task,120)||"Assess new evidence and decide whether to investigate.";
      context.pending=context.pending.map(q=>({...q,text:englishCue(q.text,120)||"Read the original question."}));
    }
    function directoryPages(name:string,items:unknown[]){
      for(let i=0;i<items.length;i+=12)directory(name+(i?"."+String(i/12+1):""),items.slice(i,i+12));
    }
    directoryPages("methods",methods);
    if(independent)directory("components",componentServices);
    const collaborators=independent?collaboratorsFor(host,p.agent,hooks):[];
    const cli=independent?host.cli?.(p.agent)??[]:[];
    const skills=obs?jobs.skills(m).filter(({skill:s})=>s.status==="available").map(({skill:s})=>({
      name:s.name,version:s.version,question:s.question,applies:s.params?.applies,invalidIf:s.params?.invalidIf,
      method:s.params?.method,source:s.work,origin:s.params?.origin,executable:!!s.code,inputs:s.inputs,signature:s.signature,format:s.format,
    })):[];
    if(independent && (recall.status==="unavailable" || recall.status==="degraded"))
      shown.memory={status:recall.status,configured:memory.state()!=="unavailable"};
    if(w.signalHistory?.length)shown.signalHistory={items:w.signalHistory,
      note:"Same rule version, product and direction. Joint means combined assessment. Count only the first complete market window, not fills."};
    if(w.scanEvents?.length){
      // 批量新闻保留每条事实、来源、时点与关联标的。原始网址和事件散列按需展开。
      const {items,sources}=triggerNews(w.scanEvents.filter(e=>e.kind==="news"));
      const other=w.scanEvents.filter(e=>e.kind!=="news");
      if(other.length)shown.trigger=other.map(({id,ref,...event})=>({...event,ref:"trigger",sourceId:ref,eventId:id}));
      if(items.length)shown["trigger.news"]=items;
      if(sources.length){
        available.push("trigger.sources");
        if(w.activeRead?.includes("trigger.sources"))shown["trigger.sources"]=sources;
      }
    }
    if(w.hit)shown[w.scanEvents?.length?"marketHit":"trigger"]=w.hit;
    if(obs?.collection)shown.collection={source:obs.collection.source,status:obs.collection.status,enabled:obs.collection.enabled,
      symbols:obs.collection.selected_symbols,as_of:obs.collection.as_of,coverage:obs.collection.coverage};
    if(obs?.discovery) {
      const {fullDiscovery,news,moves}=discoveryContent(m,w,obs)!;
      const {coverage,gaps,events:fresh,reasons,next_offset,quotes}=fullDiscovery;
      for(const [key,rows] of [["discovery.earlierNews",news],["discovery.earlierMoves",moves]] as const){
        if(!rows.length)continue;
        available.push(key);
        if(w.activeRead?.includes(key))shown[key]=rows;
      }
      if(!routine && !w.activeRead?.includes("discovery") && Buffer.byteLength(JSON.stringify(fullDiscovery))>2048){
        if(!available.includes("discovery"))available.push("discovery");
        shown.discovery={coverage,gaps,eventCount:fresh.length,
          headlines:fresh.map(({id,kind,title,at,available_at,products,source,severity})=>({id,kind,title,at,available_at,products,source,severity})),
          earlierNews:news.length||undefined,earlierMoves:moves.length||undefined,reasons,next_offset,
          quoteCount:quotes?.length||undefined,universe:fullDiscovery.universe,read:"discovery"};
      }else shown.discovery=fullDiscovery;
    }
    if(routine && obs)scanFacts(obs,w,shown,available);
    const directoryMemory=memoryDirectory(w,ref=>memory.visibleRef(m,ref,w));
    const evidenceDomain=obs?evidenceDomainForWork(w,paperWork(m,w.id)):undefined;
    const experiment=obs && jobs.experimentAccess(m,w);
    const canReadMemory=p.memory && memory.state()!=="unavailable";
    const access=obs?evidenceAccess(w,obs,canReadMemory?directoryMemory.refs:[],sources,lateSources):undefined;
    // Keep tool schemas byte-identical across turns within the same work so provider prompt caching stays warm.
    // Runtime reference and source scope enforcement remains in evidence-access.ts (checkAccess/resolveSource).
    const tools=obs?judgmentTools({canReadMemory,news:obs.scope.include.includes("news"),cli:!!cli.length,
      collaborators:!!collaborators.length,remember:independent && !w.once && p.memory,skills:independent && p.memory}):undefined;
    const correcting=w.correction;
    const lastSearch=recall.calls?.at(-1);
    const monitors=routine && monitorCount>3?context.monitors
      .toSorted((a,b)=>Number(!!b.gap)-Number(!!a.gap)).slice(0,12)
      .map(({id,condition:c,interval,gap})=>({...handle(id),product:c?.product,interval:c?.interval??interval,
        brief:c && monitorBrief(c),gap})):context.monitors.map(item=>({...item,...handle(item.id)}));
    const visible=(id:string)=>!!shown[monitorIndex] || monitors.some(item=>item.id===id);
    const nextRefs=permissions?.nextRefs.filter(visible),editIds=permissions?.editIds.filter(visible);
    const lastLiveResult=obs && executionFeedback(m,w,obs);
    if(lastLiveResult)shown.lastLiveResult=lastLiveResult;
    const ideas=obs&&evidenceDomain==="live"&&(!destination||destination.chat>0)
      ?opportunityContext(m,w,obs):undefined;
    const packet={...context,evidenceDomain,monitors,access,monitorCount:monitorCount>monitors.length?monitorCount:undefined,
      opportunityReview:ideas&&promptForIdeas(ideas),
      monitorPolicy:{nextRefs,editIds,superseded:monitorNotice(w.supersededMonitors),maxConditionPerProduct:MAX_CONDITION_MONITORS_PER_PRODUCT,
        minComparablePriceDistance:MIN_COMPARABLE_PRICE_DISTANCE,
        cooldownSeconds:MONITOR_COOLDOWN_MS/1000,
        scope:"same mandate, revision, market pool, interval and read-only qualification"},
      remainingQuestions:later.length||undefined,privateCorrection:privateContext && ownerInput(m,w),
      ...obs && {reserve:jobs.funds(m,w),scope:obs.scope,observedAt:obs.as_of,
        tradeList:w.tradeList,tradeListRevision:w.tradeListRevision,focusProducts:w.requestScope?.products,
        researchMode:w.researchMode,capabilities:{collaborators,cli,skills,
          experiment:experiment?"Optional report.paperExperiment: English purpose for a separate paper study.":undefined,
          learn:independent && p.memory,repair:independent,components:independent?componentServices:undefined}},
      ...(obs && !w.once && !w.revisit && !w.scenario && (w.wake || context.monitors.length) && {
        scheduling:(nextRefs?.length===0?"No existing monitor here can be next.ref. ":"")+
          (nextRefs?.length?"A changed hypothesis invalidates its prior nextRefs. Check the projected topic version. ":"")+
          "Read-only watches run independently. Leave them intact. A bar or timer costs a full decision even without a signal. Recheck repeated waits against missed opportunities, costs and alternatives. Keep actionable events, concrete commitments and protection. Never trade for a quota."}),
      history:history.length?history:undefined,
      methods:methods.length?methods.slice(0,5):undefined,shown:{...shown,...memories},memory:!p.memory?"disabled":{
      personalStatus,status:recall.status,used:recall.tokens,ceiling:recall.budget,earlier,
      reportRefs:[...Object.keys(memories),...earlier.map(i=>i.ref)],
      hints:directoryMemory.hints?.map(({entity,at,local,...hint})=>hint),
      timeline:recall.timeline,
      verify:recall.notice,referenceSkill:recall.referenceSkill,
      candidates:directoryMemory.candidates,
      dropped:lastSearch?.dropped,excluded:recall.items.filter(i=>i.invalid).map(i=>({ref:i.ref,reason:i.invalid})),
      lastRead:m.work.filter(a=>a.parent===w.id && a.stage==="memory_read").map(a=>a.artifact?ledger.read(a.artifact):a.problem),
    },
      correction:correcting && {...correcting,
        instruction:"Fix this error using available evidence. Do not repeat work."},
      results,available:[...new Set(available)],readPreviously:w.expanded,now:new Date().toISOString()};
    const delivered=new Set([...Object.keys(memories),...earlier.map(i=>i.ref)]);
    const sourcesSent=p.memory?recallSources(recall,recall.items.filter(i=>delivered.has(i.ref)),
      directoryMemory.hints??[],directoryMemory.candidates??[]):[];
    return {packet,tools,memories,facts:shown,collaborators,sourcesSent,recall};
  }
  // A paper task has a separate input allowlist. Never build an account prompt and redact it afterwards.
  function assemblePaper(m:Mandate,w:Work,obs?:Observation) {
    const access=jobs.simulationAccess(m,w);
    if(!access)throw new Error("模拟权限已变化，保留原回执");
    const available:string[]=[],shown:Fields={};
    if(!w.paperExperiment){
      const change=m.receipts.find(r=>r.work===w.id && r.kind==="event" && r.action==="paper_change");
      const evidence=change?.result && ledger.read<Fields>(change.result);
      if(!evidence || evidence.domain!==paperDomain)throw new Error("无法核实模拟回执来源");
      shown["paper.change"]=evidence;
    }
    const reviews=obs?paperReviews(m,w,obs):[];
    const reviewIndex=reviews.map(({ref,report,actions,lessons,refutedBy})=>({ref,at:report.at,refutedBy,actions:[...new Set(actions)],
      cue:englishCue(lessons?.[0]?.lesson??report.finding??report.thesis,96)}));
    for(let i=0;i<reviewIndex.length;i+=12){
      const key=i?"directory.paper."+(1+i/12):"directory.paper";
      available.push(key);
      if(w.activeRead?.includes(key))shown[key]=reviewIndex.slice(i,i+12);
    }
    const counters=new Set(reviews.filter(r=>w.expanded?.includes(r.ref)).map(r=>r.refutedBy));
    for(const [i,{ref,report,jobs:originals,assessments,refutedBy}] of reviews.entries()){
      const page=Math.floor(i/12);
      const key=page?"directory.paper."+(page+1):"directory.paper";
      if(i>=3 && !w.expanded?.includes(key) && !w.expanded?.includes(ref) && !counters.has(ref))continue;
      available.push(ref);
      if(!w.expanded?.includes(ref))continue;
      const evidence=originals.map(job=>({ref:ref+"/"+job.id,action:(job.inputs?.request as Fields)?.action,at:job.finished}));
      shown[ref]={domain:paperDomain,historical:true,at:report.at,decision:report.id,thesis:report.thesis,
        invalidation:report.invalidation,finding:report.finding,assessments,refutedBy,receipts:evidence};
      for(const [index,entry] of evidence.entries()){
        available.push(entry.ref);
        if(!w.expanded.includes(entry.ref))continue;
        const original=ledger.read<Fields>(originals[index].artifact!);
        if(original.domain===paperDomain)shown[entry.ref]={historical:true,...original};
      }
    }
    const results=outputs(m,w,available,shown,[],[]);
    const packet={domain:m.domain,evidenceDomain:"paper",instruction:w.task,correction:w.correction,
      capabilities:{simulation:{access,reviews:reviewIndex.length?reviewIndex.slice(0,3):undefined}},
      results,pending:[],shown,available,readPreviously:w.expanded,now:new Date().toISOString()};
    return {packet,tools:researchTools.filter(t=>t.name==="nautilus_sim"),facts:shown,memories:{} as Fields,collaborators:[]};
  }
  async function ask(m:Mandate,w:Work,obs?:Observation) {
    const paper=w.trigger==="paper"?assemblePaper(m,w,obs):undefined;
    const ordinary=paper?undefined:await assemble(m,w,obs);
    const bundle=paper??ordinary!;
    const context=ordinary?.packet;
    const {tools,memories,facts,collaborators}=bundle;
    if(!ready(m,w))throw new Error("委托已更新");
    const p=current(m).profile, agent=host.agents().find(a=>a.id===p.agent);
    if(!agent)throw new Error("请先选择当前可用的负责人");
    const saved=host.defaults();
    const selection=judgmentSelection(agent,saved,w.override);
    if(!selection)throw new Error("请为负责人配置推理 API，执行工具不提供推理");
    assertModelAllowed(selection.model);
    w.override??=structuredClone(selection);
    const identity=host.identity?.(agent.id);
    const handover=[context?.prior,context?.cited].flatMap(entry=>{
      if(!entry)return [];
      const view=m.views.find(v=>v.id===entry.id && !v.withdrawn);
      const author=view && workAuthor(m,view.work);
      if(!author || author.owner===agent.id && author.instance===selection.instanceId && author.selected===selection.model &&
         (!author.actual || author.actual===selection.model))return [];
      return [{view:entry.id,...author}];
    });
    const packet={...bundle.packet,identity:identity && {botId:identity.botId,version:identity.version},
      handover:handover.length?{sources:handover,selected:selection.model,
        boundary:"Continue the recorded work. Attribute prior evidence to its author. Recheck capability on this route."}:undefined,
      efficiency:obs && !paper?efficiencyAdvice(m,w):undefined};
    const style=obs && !paper ? effectiveStyle(p.style,saved?.style) : undefined;
    const guide=style?judgmentGuide(p,saved,identity):
      instructions+(paper?paperGuide:lifeGuide)+soulSystemPrompt(identity?.soul??"");
    // A change in visibility, authority or frozen evidence starts a fresh conversation.
    // Never replay withdrawn material just to maintain a provider cache hit.
    const boundary=fingerprint([m.id,m.owner,w.id,w.revision,w.snapshot,w.wakeEvidence,obs?.id,agent.id,selection,identity?.version,
      obs?.scope,obs?.accountGrant,obs?.portfolio?.accounts?.map(a=>a.id),obs?.portfolio?.limits,context?.assessmentScope,
      w.tradeList,w.targetMarkets,w.requestScope,w.observationOnly,w.revisit,w.scenario,
      w.experienceRefs?.map(ref=>memories[ref]),context?.privateCorrection,context?.shown.lastLiveResult,
      context?.liveMode,context?.evidenceDomain,context?.opportunityReview,paper?.packet.capabilities.simulation,context?.capabilities?.experiment,
      style,context?.goal,context?.limits,context?.tradeListRevision,context?.reserve,
      w.correctionVersion,w.experienceRefs,w.feedbackRef,w.replyTo??p.delivery,p.memory,
      w.recall?.items.filter(i=>i.invalid).map(i=>i.ref),w.recall?.referenceSkill?.revision,w.recallVersion,
      m.ignoredMemory, m.knowledge.filter(k=>k.withdrawn || k.reviewRequired).map(k=>k.id),
      m.views.filter(v=>v.withdrawn).map(v=>v.id),collaborators.map(a=>a.id).sort(),m.domain]);
    const originals=Object.fromEntries(m.work.filter(a=>a.parent===w.id && a.artifact && a.state==="done")
      .map(a=>[a.id,a.artifact]));
    const previous=m.receipts.findLast(r=>r.work===w.id && r.kind==="model" && r.status==="received" && r.trigger!=="intake");
    const prior=(previous as {originals?:Record<string,string>}|undefined)?.originals;
    const replaced=prior && Object.entries(prior).some(([key,hash])=>originals[key]!==hash);
    const denied=ordinary && previous && !reusable(m,w,previous);
    const turns=obs && !replaced && !denied?conversation(ledger,m,w,guide,packet,boundary):startJudgment(guide,packet);
    // The shared professional schema describes non-interactive tasks. The actionStep
    // OpenAI transport forwards the complete, typed tool conversation verbatim.
    const request=judgmentRequest(selection,tools,turns);
    if(obs && !paper){
      if(host.identity && !identity)throw new Error("无法核对投资负责人身份。");
      verifyJudgment(request,{profile:p,saved,identity,selection,tools,scope:obs.scope,tradeList:w.tradeList});
    }
    const signature=obs && !paper?requestSignature(selection,request):undefined;
    const requestContract=signature && requestSignature(selection,{...request,messages:request.messages.slice(0,1)});
    const guard=signature && requestBarrier(m.receipts,w,signature,requestContract);
    if(guard)throw new Error(guard==="unknown"?"原推理结果未知，已阻止重送":"原推理请求未修正，已阻止重复发送");
    const manualProbe=Boolean(w.manualRetry);
    const gate=breaker?.canAttempt(selection,manualProbe);
    if(gate && !gate.allowed){
      throw new InferenceBreakerError({
        reason:gate.reason,
        model:selection.model,
        lastError:gate.lastError,
        failures:gate.failures,
        retryAfter:gate.retryAfter,
        trippedAt:gate.trippedAt,
        shouldNotify:gate.shouldNotify,
      });
    }
    delete w.manualRetry;
    delete w.retryAfter;
    const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value??null));
    const sections={guide:bytes(guide),tools:bytes(tools),facts:bytes(facts),results:bytes(packet.results),
      recall:bytes({items:memories,memory:context?.memory}),mandate:bytes({...packet,shown:undefined,memory:undefined,results:undefined})};
    const route={agent:agent.id,source:"api" as const,trigger:triggerOf(w),model:structuredClone(selection),
      identityVersion:identity?.version,input:ledger.artifact(request)};
    // Commit the plan and the first request together, before the provider can return a result.
    if(obs && !paper)registerTrial(ledger,m,w,obs,route,request);
    const r=receipt(m,w,{kind:"model",...route,action:w.correction?"负责人自纠 "+w.correction.attempt:"负责人判断",
      ref:w.correction?.original,status:"requested",sections,signature,requestContract,promptBoundary:boundary,recallSources:ordinary?.sourcesSent});
    if(Object.keys(originals).length)Object.assign(r,{originals});
    delete w.activeRead;
    delete w.correction;
    ledger.save(m);
    if(ordinary?.sourcesSent.length && (ordinary.recall!==w.recall || !reusable(m,w,r))){
      r.recallSuppressed=true;
      r.status="revoked";
      ledger.save(m);
      throw new AnswerIssue("reference","Recall scope changed before dispatch.",[],"revoked","memory");
    }
    if(obs && !paper){
      // The defaults can change without a mandate revision, including while a turn is being sealed.
      try{
        const currentDefaults=host.defaults();
        if(host.settingsError?.())throw new Error("交易配置读取失败，已停止发送。");
        verifyJudgment(request,{profile:current(m).profile,saved:currentDefaults,identity:host.identity?.(agent.id),
          selection,tools,scope:obs.scope,tradeList:w.tradeList});
      }catch(error){
        r.status="revoked";
        ledger.save(m);
        throw error;
      }
    }
    let result;
    try {
      result=await host.infer(agent.id,selection,request,{mandate:m.id,work:w.id,question:w.question,event:w.event,
        trigger:r.trigger!,receipt:r.id,sections});
    } catch {
      breaker?.recordSuccess(selection); // 宿主异常不能占住一次恢复探测。
      r.status="unavailable";recordUsage(r,undefined,r.at);
      throw new Error("推理服务不可用，保留未完成的问题与原件");
    }
    recordUsage(r,result.usage,r.at);
    Object.assign(r,{status:result.error??"received",request:result.requestId,actualModel:result.actualModel,
      result:ledger.artifact({text:result.text,toolCalls:result.toolCalls,finishReason:result.finishReason,error:result.error})});
    const failure=result.error && isRetryableInferenceError(result.error)
      ?breaker?.recordFailure(selection,result.error,result.retryAt):undefined;
    if(failure?.retryAfter)r.retry={after:failure.retryAfter,failures:failure.failures,trippedAt:failure.trippedAt};
    if(!failure)breaker?.recordSuccess(selection);
    if(ready(m,w) && !result.error) {
      w.savedReport=r.id;
      for(const item of w.recall?.items??[])if(Object.hasOwn(memories,item.ref))item.sent??=r.id;
      if(!paper && !w.revisit && !w.scenario){
        memory.reportShown?.(m,w,r.id);
        const personalRefs=w.experienceRefs?.filter(ref=>Object.hasOwn(memories,ref));
        if(personalRefs?.length)host.experiences?.reportShown?.(p.agent,"work:"+w.id,personalRefs);
      }
    }
    ledger.save(m);
    if(!ready(m,w))throw new Error("委托已更新");
    if(result.error) {
      if(failure) {
        const recorded=failure;
        throw new InferenceBreakerError({
          reason:recorded.tripped?"circuit_open":"backoff",
          model:selection.model,
          lastError:result.error,
          failures:recorded.failures,
          retryAfter:recorded.retryAfter,
          trippedAt:recorded.trippedAt,
          shouldNotify:recorded.shouldNotify,
        });
      }
      throw new Error(result.error);
    }
  }
  // The recorded user packet is the source of truth even on a restarted turn.
  async function recover(m:Mandate,w:Work) {
    const row=m.receipts.findLast(r=>r.work===w.id && r.kind==="model");
    if(!row?.input || !row.result || row.id!==w.savedReport || row.status!=="received")throw new Error("无法核对原始答复");
    const checkScope=()=>{
      if(!reusable(m,w,row))throw new AnswerIssue("reference","Recall scope changed.",[],"revoked","memory");
    };
    checkScope();
    if(row.model){
      assertModelAllowed(row.model.model);
      assertModelRoute(row.model.model,row.actualModel);
    } else if(row.actualModel)assertModelAllowed(row.actualModel);
    const packet=packetSnapshot(ledger.read<{messages:Turn[]}>(row.input).messages);
    if(w.trigger==="paper" && (packet.evidenceDomain!=="paper" || !jobs.simulationAccess(m,w)))
      throw new AnswerIssue("reference","Paper access or evidence scope changed.",[],"revoked","simulation");
    if(packet.identity && host.identity){
      const currentIdentity=host.identity(current(m).profile.agent);
      if(packet.identity.botId!==currentIdentity?.botId || packet.identity.version!==currentIdentity.version)
        throw new AnswerIssue("reference","The assigned identity changed.",[],"identity_changed","identity");
    }
    const shown={...packet.shown};
    // 升级前的普通行情命中展示在顶层 triggered，仍以当时发送的原件为准。
    if(packet.triggered)shown[shown.trigger?"marketHit":"trigger"]=packet.triggered;
    if(w.trigger!=="paper"){
      await memory.verify(m,w);
      checkScope();
    }
    Object.assign(shown,previouslyShown(m,w,row,packet,ledger.read,prior=>reusable(m,w,prior)));
    for(const output of packet.results)if(typeof output.ref==="string")shown[output.ref]??=output;
    for(const q of packet.pending)shown[q.id]??=q;
    if(packet.prior)shown[packet.prior.id]=packet.prior;
    if(packet.cited)shown[packet.cited.id]=packet.cited;
    if(w.experienceRefs?.some(ref=>Object.hasOwn(shown,ref)) && host.experiences){
      const agent=current(m).profile.agent;
      const original=await host.experiences.read(agent,1200,{refs:w.experienceRefs,cutoff:w.recall?.cutoff,liveCorrections:true,ambient:true}).catch(()=>undefined);
      for(const ref of w.experienceRefs){
        const prior=shown[ref] as {version?:string;support?:unknown}|undefined;
        if(!prior)continue;
        const item=original?.items.find(i=>i.ref===ref);
        if(!item || item.version!==prior.version || JSON.stringify(item.support)!==JSON.stringify(prior.support))
          delete shown[ref];
      }
    }
    checkScope();
    const invisible=new Set<string>();
    for(const k of w.recall?.items??[])if(!memory.visibleRef(m,k.ref,w)){
      invisible.add(k.ref);
      delete shown[k.ref];
    }
    for(const job of m.work){
      if(job.stage!=="program" || job.parent===w.id || !Object.hasOwn(shown,job.id) && !packet.available.includes(job.id))continue;
      if(!availableMethod(m,job)){
        invisible.add(job.id);
        delete shown[job.id];
      }
    }
    if(packet.available.some(key=>key.startsWith("paper/"))){
      const obs=w.snapshot && ledger.read<Observation>(w.snapshot);
      const valid=new Set(obs && jobs.simulationAccess(m,w)?paperReviews(m,w,obs).flatMap(({ref,jobs})=>
        [ref,...jobs.map(job=>ref+"/"+job.id)]):[]);
      for(const key of packet.available)if(key.startsWith("paper/") && !valid.has(key)){
        invisible.add(key);
        delete shown[key];
      }
    }
    const available=packet.available.filter(key=>!invisible.has(key));
    if(w.correctionVersion && w.correctionVersion!==host.experiences?.correctionVersion?.(current(m).profile.agent))
      throw new AnswerIssue("reference","Owner corrections changed.",[],"revoked","memory");
    if(Object.hasOwn(shown,"lastLiveResult")){
      const obs=w.snapshot && ledger.read<Observation>(w.snapshot);
      if(!obs || !sameValue(shown.lastLiveResult,executionFeedback(m,w,obs)))delete shown.lastLiveResult;
    }
    if(w.feedbackRef && Object.hasOwn(shown,w.feedbackRef)){
      const obs=w.snapshot && ledger.read<Observation>(w.snapshot);
      if(!obs || !priorCounterexample(m,w,obs))delete shown[w.feedbackRef];
    }
    const result=ledger.read<ProfessionalInferenceResult>(row.result);
    const action=modelAction(result,m.domain);
    const ctx=packet.opportunityReview&&action.kind==="report"&&w.snapshot&&packet.evidenceDomain==="live"
      ?opportunityContext(m,w,ledger.read<Observation>(w.snapshot)):undefined;
    const ideas=ctx&&sameValue(promptForIdeas(ctx),packet.opportunityReview)
      ?reviewIdeas(ctx,readIdeas(result.text)):
      packet.opportunityReview&&action.kind==="report"?{rows:[],errors:["context_changed"]}:undefined;
    if(action.kind==="report" || action.kind==="plan"){
      // A shortened cue may be displayed but may never replace a topic's wording.
      const topics=packet.topics?.map(t=>{
        const original=m.topics?.find(x=>x.id===t.id && x.updated===t.updated);
        return original?{...t,question:original.question}:t;
      });
      if(w.trigger!=="paper")normalizePlan(m,w,action,shown,topics,packet);
    }
    const last=m.receipts.findLast(r=>r.work===w.id && r.kind==="event" && r.action==="计划变更");
    if(action.kind==="plan") {
      const hash=fingerprint(action);
      if(last?.ref===hash)throw new AnswerIssue("repeat","计划没有新增信息，请处理未决问题或给出判断");
    }
    return {action,shown,available,access:packet.access,allowRepair:packet.capabilities?.repair,answer:row.result,
      reserve:packet.reserve,ideas};
  }
  return {ask,recover,reusable};
}
