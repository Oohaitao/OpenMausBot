import {soulSystemPrompt} from "../bot-folder.ts";
import type { DiscoveryEvent, Mandate, Observation, ResearchTopic, Work } from "../../shared/agency.ts";
import type { ProfessionalInferenceResult } from "../professional-task.ts";
import { componentServices } from "./component-recovery.ts";
import { normalizePlan } from "./planning.ts";
import { macroSources } from "./observation.ts";
import { appliedFeedback, authoredDecision, priorCounterexample, workAttention } from "./continuity.ts";
import { methodCandidates,researchTrail,workAuthor } from "./records.ts";
import { AnswerIssue } from "./correction.ts";
import { efficiencyAdvice, recordUsage, triggerOf } from "./efficiency.ts";
import type { Host } from "./host.ts";
import type { KnowledgeBase } from "./knowledge.ts";
import { current, receipt, topicFocus, type Ledger } from "./ledger.ts";
import { InferenceBreakerError, isRetryableInferenceError, type InferenceBreaker } from "./inference-breaker.ts";
import { fingerprint, ready, type Jobs } from "./research-jobs.ts";
import { briefing, shortWindow, factsForAgent, focusEvidence, instructions, investmentGuide, styleGuide, lifeGuide, modelAction, researchTools, workContext } from "./reasoning.ts";

type Fields=Record<string,unknown>;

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
    return value.slice(0,limits.str)+"…(共 "+value.length+" 字符，完整原件可通过 read 读取)";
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

export function digestResult(value:Fields,maxChars=16_000):Fields {
  const {holdout_ranges:ranges,...body}=value;
  const base:Fields={...body,...(Array.isArray(ranges)?{ranges:ranges.length}:{})};
  if(JSON.stringify(base).length<=maxChars)return base;
  const state={compacted:false};
  let compacted=compactStructured(base,0,{str:800,arrHead:2,arrTail:6},state) as Fields;
  if(JSON.stringify(compacted).length>maxChars){
    compacted=compactStructured(base,0,{str:240,arrHead:1,arrTail:3},state) as Fields;
  }
  return state.compacted?{...compacted,partial:true,availableViaRead:true}:compacted;
}

export function packets(ledger:Ledger,host:Host,memory:KnowledgeBase,jobs:Jobs,breaker?:InferenceBreaker) {
  function outputs(m:Mandate,w:Work,available:string[],shown:Fields) {
    const results:Fields[]=[];
    for(const item of m.work) {
      if(item.stage==="memory_search" || item.stage==="memory_read")continue;
      if(item.parent!==w.id || !["done","blocked","unknown"].includes(item.state))continue;
      const head={ref:item.id,kind:item.stage,task:item.task,status:item.state,problem:item.problem};
      if(!item.artifact){results.push(head);continue;}
      const raw=ledger.read<Fields>(item.artifact);
      available.push(item.id);
      const expanded=w.activeRead?.includes(item.id);
      if(item.stage==="evidence"){
        const obs=raw as Observation;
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
        const data=expanded?raw:digestResult(raw,item.stage==="program" || item.stage==="fields"?6000:12_000);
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
      const {topic}=topicFocus(m,w,obs);
      const self=await host.experiences.read(p.agent,w.experienceRefs?1200:Math.max(0,available),
        {cutoff:recall.cutoff,query:[w.task,topic?.question,topic?.hypothesis,w.hit?.product,...w.scanEvents?.map(e=>e.title)??[]].filter(Boolean).join(" "),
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
    const results=outputs(m,w,available,shown);
    if(obs && w.wakeEvidence){
      const window=ledger.read<Observation>(w.wakeEvidence);
      if(window.origin===obs.id && window.as_of===obs.as_of){
        const compact=shortWindow(window);
        available.push("wake.window");
        const full=factsForAgent(window);
        shown["wake.window"]=compact && !w.activeRead?.includes("wake.window")?compact:
          {interval:window.scope.interval,as_of:window.as_of,data:briefing(window,full,Object.keys(full)).shown};
      }
    }
    const context=workContext(m,w,obs,host.settingsError?.());
    const attention=obs && workAttention(m,w,obs);
    if(attention){
      shown.attention=attention;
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
    for(const entry of trail??[]){
      const row=m.work.find(a=>a.id===entry.source)!;
      const old=row.snapshot?ledger.read<Observation>(row.snapshot):undefined;
      if(!old || !obs || old.scope.pool!==obs.scope.pool || old.as_of>obs.as_of)continue;
      available.push(entry.ref);
      if(w.activeRead?.includes(entry.ref))shown[entry.ref]={...entry,as_of:old.as_of,interval:old.scope.interval,
        inputs:row.inputs,sample:digestResult(ledger.read<Fields>(row.artifact!)),historical:true};
    }
    const methods=obs && !w.revisit && !w.scenario?methodCandidates(m,w.id):[];
    for(const entry of methods){
      available.push(entry.ref);
      if(!w.activeRead?.includes(entry.ref))continue;
      const sample=m.work.find(row=>row.id===entry.ref)!;
      const original=ledger.read<Fields>(sample.artifact!);
      const input=sample.snapshot?ledger.read<Observation>(sample.snapshot):undefined;
      shown[entry.ref]={question:sample.task,code:sample.inputs?.code,codeHash:original.code_hash,context:sample.context,
        version:original.version,runtime:original.runtime,as_of:input?.as_of,
        units:input?.instruments.map(i=>({product:i.product.id,units:i.units})),
        sample:digestResult(original),note:"历史样例。核对时点、产品和版本后再适配。"};
    }
    // A directory is expandable but is never evidence for an individual question.
    const queue=context.backlog??[];
    const monitorIndex="directory.monitors";
    if(context.monitors.length){
      available.push(monitorIndex);
      if(w.activeRead?.includes(monitorIndex))shown[monitorIndex]=context.monitors.map(item=>({
        ...item,condition:m.work.find(a=>a.id===item.id)?.wake}));
      // Only the active topic and actual trigger need full rules on every request.
      if(context.monitors.length>4)context.monitors=context.monitors.map(item=>{
        const condition=item.condition;
        if(!condition || item.gap || item.topic && item.topic===context.focus || item.id===w.id)return item;
        return {...item,condition:{kind:condition.kind,product:condition.product,reason:undefined}};
      });
    }
    const later=queue.slice(6);
    const pages=[] as string[];
    for(let i=0;i<later.length;i+=24){
      const key="directory.backlog."+(1+i/24);
      pages.push(key);
      if(w.activeRead?.includes(key))shown[key]=later.slice(i,i+24);
    }
    const selected=queue.filter((_q,i)=>i<6 || w.expanded?.includes("directory.backlog."+(1+Math.floor((i-6)/24))));
    for(const row of selected)available.push(row.id);
    available.push(...pages);
    context.backlog=queue.length?queue.slice(0,6):undefined;
    for(const q of context.pending)if(q.view && !available.includes(q.id))available.push(q.id);
    for(const q of context.pending)if(q.view && (q.id===context.reviewQuestion || w.activeRead?.includes(q.id))){
      const v=m.views.find(item=>item.id===q.view && !item.withdrawn);
      if(!v)continue;
      const review=q.id===context.reviewQuestion;
      shown[q.id]={...q,action:v.action,claim:v.claim,counter:v.counter,invalidation:v.invalidation,
        outcome:review?undefined:v.outcome,corrections:v.corrections?.filter(c=>obs && c.at<=obs.as_of).map(c=>ledger.read(c.evidence))};
      if(review)shown.reviewResult={question:q.id,decisionAt:v.at,outcome:v.outcome,signal:v.signalReview,
        author:workAuthor(m,v.work),
        application:privateContext && obs && !w.once?appliedFeedback(m,p.agent,v,obs.as_of*1000):undefined,
        ownFeedback:privateContext && !w.once && !!v.outcome?.evidence && authoredDecision(m,p.agent,v) || undefined,
        originalSubjects:v.subjects?.map(s=>{
          const old=m.topicHistory?.findLast(t=>t.work===s.work && s.id===t.id && t.version===s.version);
          return {...s,hypothesis:old?.hypothesis,counter:old?.counter,invalidation:old?.invalidation};
        })};
    }
    const independent=!!obs && !w.revisit && !w.scenario;
    const collaborators=independent?host.agents().filter(a=>a.id!==p.agent && a.canDelegate).map(({id,name})=>({id,name})):[];
    const cli=independent?host.cli?.(p.agent)??[]:[];
    const skills=obs?jobs.skills(m).filter(({skill:s})=>s.status==="available").map(({skill:s})=>({
      name:s.name,version:s.version,question:s.question,applies:s.params?.applies,inputs:s.inputs,signature:s.signature,format:s.format,
    })):[];
    if(independent && (recall.status==="unavailable" || recall.status==="degraded"))
      shown.memory={status:recall.status,configured:memory.state()!=="unavailable"};
    if(w.signalHistory?.length)shown.signalHistory={items:w.signalHistory,
      note:"同规则版本、命中项、产品、方向和所记录的环境。环境未记录时不可推断相同市况。负责人采纳与拒绝按触发统计，joint 为共同评价或未单列。首个完整周期去重，directional 仅计有方向的放量突破，continued 同向、reversed 反向，平收为两者之外的方向样本。仅评价行情。"};
    if(w.scanEvents?.length){
      // 批量新闻保留每条事实、来源、时点与关联标的。原始网址和事件散列按需展开。
      const sources:{index:number;id:string;url?:string;related?:string[]}[]=[];
      const news=w.scanEvents.filter(e=>e.kind==="news");
      const other=w.scanEvents.filter(e=>e.kind!=="news");
      if(other.length)shown.trigger=other;
      if(news.length)shown["trigger.news"]=news.map((event,index)=>{
        if(!event.ref || news.length<4)return event;
        const {id,url,related,...fact}=event;
        sources.push({index,id,url,related:related?.map(row=>row.url)});
        return {...fact,related:related?.map(({url,...row})=>row)};
      });
      if(sources.length){
        available.push("trigger.sources");
        if(w.activeRead?.includes("trigger.sources"))shown["trigger.sources"]=sources;
      }
    }
    if(w.hit)shown[w.scanEvents?.length?"marketHit":"trigger"]=w.hit;
    if(obs?.collection)shown.collection={source:obs.collection.source,status:obs.collection.status,enabled:obs.collection.enabled,
      symbols:obs.collection.selected_symbols,as_of:obs.collection.as_of,coverage:obs.collection.coverage};
    if(obs?.discovery) {
      const {coverage,gaps,events,universe,next_offset,reasons}=obs.discovery;
      const included=new Set(obs.instruments.filter(i=>i.quote).map(i=>i.product.id));
      const quotes=obs.discovery.quotes?.filter(q=>!included.has(q.product)).map(({product,ticker,premium})=>({product,ticker,premium}));
      const {fresh,news,moves}=discoveryEvents(m,w,obs.as_of,events);
      for(const [key,rows] of [["discovery.earlierNews",news],["discovery.earlierMoves",moves]] as const){
        if(!rows.length)continue;
        available.push(key);
        if(w.activeRead?.includes(key))shown[key]=rows;
      }
      shown.discovery={coverage,gaps,events:fresh,earlierNews:news.length||undefined,earlierMoves:moves.length||undefined,reasons,next_offset,quotes,
        universe:universe.map(({id,base,market,venue,currency,kind})=>({id,base,market,venue,currency,kind}))};
    }
    const tools=obs?researchTools.filter(fn=>fn.name.startsWith("memory_")?p.memory && memory.state()!=="unavailable":fn.name==="cli"?cli.length:fn.name==="delegate"?collaborators.length:
      fn.name==="skill"?skills.length:fn.name==="intelligence"?obs.scope.include.includes("news"):true):undefined;
    const correcting=w.correction;
    const original=correcting && m.receipts.find(r=>r.id===correcting.original && r.work===w.id);
    const lastSearch=recall.calls?.at(-1);
    // This endpoint is stateless. Keep required facts in the prefix and append the changing turn last.
    const prior=context.prior;
    const sameReview=prior && context.pending.find(q=>q.id===context.reviewQuestion && q.view===prior.id && shown[q.id]);
    const packet={...context,prior:sameReview && prior?{
      ...prior,claim:undefined,counter:undefined,invalidation:undefined,outcome:undefined,
      reviewRef:sameReview.id,feedbackRef:"reviewResult"}:prior,remainingQuestions:later.length||undefined,privateCorrection:privateContext && w.trigger==="ask" && !w.once,
      ...obs && {reserve:jobs.funds(m,w),scope:obs.scope,observedAt:obs.as_of,
        tradeList:w.tradeList,tradeListRevision:w.tradeListRevision,focusProducts:w.requestScope?.products,
        researchMode:w.researchMode,capabilities:{collaborators,cli,skills,learn:independent && p.memory,repair:independent,components:independent?componentServices:undefined}},
      history:trail?.length?trail.filter(entry=>available.includes(entry.ref)):undefined,
      methods:methods.length?methods:undefined,shown:{...shown,...memories},memory:!p.memory?"disabled":{
      personalStatus,status:recall.status,used:recall.tokens,ceiling:recall.budget,earlier,
      reportRefs:[...Object.keys(memories),...earlier.map(i=>i.ref)],
      hints:recall.hints?.filter(h=>!recall.items.some(i=>"fact:"+i.remote===h.ref)).map(({entity,at,...hint})=>hint),
      verify:recall.notice,referenceSkill:recall.referenceSkill,
      candidates:recall.candidates?.filter(c=>c.status==="available" || c.status==="too_large"),
      dropped:lastSearch?.dropped,excluded:recall.items.filter(i=>i.invalid).map(i=>({ref:i.ref,reason:i.invalid})),
      lastRead:m.work.filter(a=>a.parent===w.id && a.stage==="memory_read").map(a=>a.artifact?ledger.read(a.artifact):a.problem),
    },
      correction:correcting && {...correcting,previous:original?.result && JSON.stringify(ledger.read(original.result)).slice(0,1600),
        instruction:"仅修正上述错误。核对本次实际可见的证据、未决问题和已有成果，不得重复交办。"},
      results,available:[...new Set(available)],readPreviously:w.expanded,now:new Date().toISOString()};
    return {packet,tools,memories,facts:shown};
  }
  async function ask(m:Mandate,w:Work,obs?:Observation) {
    const {packet:context,tools,memories,facts}=await assemble(m,w,obs);
    if(!ready(m,w))throw new Error("委托已更新");
    const p=current(m).profile, agent=host.agents().find(a=>a.id===p.agent);
    if(!agent)throw new Error("请先选择当前可用的负责人");
    const saved=host.defaults();
    const selection=w.override ?? (saved?.agent===agent.id?saved.model:undefined) ?? agent.model;
    if(!selection)throw new Error("请为负责人配置推理 API，执行工具不提供推理");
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
    w.override??=structuredClone(selection);
    const identity=host.identity?.(agent.id);
    const handover=[context.prior,context.cited].flatMap(entry=>{
      if(!entry)return [];
      const view=m.views.find(v=>v.id===entry.id && !v.withdrawn);
      const author=view && workAuthor(m,view.work);
      if(!author || author.owner===agent.id && author.instance===selection.instanceId && author.selected===selection.model &&
         (!author.actual || author.actual===selection.model))return [];
      return [{view:entry.id,...author}];
    });
    const packet={...context,identity:identity && {botId:identity.botId,version:identity.version},
      handover:handover.length?{sources:handover,selected:selection.model,
        boundary:"Continue the recorded work. Attribute prior evidence to its author. Recheck capability on this route."}:undefined,
      efficiency:obs?efficiencyAdvice(m,w):undefined};
    const style=p.style??saved?.style??"aggressive";
    const guide=instructions+(obs?investmentGuide+"\n本人投资风格 · "+styleGuide[style]:lifeGuide)+soulSystemPrompt(identity?.soul??"");
    const request={model:selection.model,actionStep:true,responseSchema:{},outputReserveTokens:6000,tools,
      outputTokenParameter:"max_completion_tokens" as const,reasoningEffort:selection.effort??selection.variant,
      messages:[{role:"system" as const,content:guide},{role:"user" as const,content:JSON.stringify(packet)}]};
    const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value??null));
    const sections={guide:bytes(guide),tools:bytes(tools),facts:bytes(facts),results:bytes(packet.results),
      recall:bytes({items:memories,memory:packet.memory}),mandate:bytes({...packet,shown:undefined,memory:undefined,results:undefined})};
    const r=receipt(m,w,{kind:"model",action:w.correction?"负责人自纠 "+w.correction.attempt+"/2":"负责人判断",
      ref:w.correction?.original,status:"requested",source:"api",trigger:triggerOf(w),sections,
      model:structuredClone(selection),identityVersion:identity?.version,input:ledger.artifact(request)});
    delete w.activeRead;
    delete w.correction;
    ledger.save(m);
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
      if(!w.revisit && !w.scenario){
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
    const request=ledger.read<{messages:{content:string}[]}>(row.input);
    const packet=JSON.parse(request.messages.at(-1)!.content) as {
      identity?:{botId:string;version:string};
      available:string[];shown:Fields;topics?:ResearchTopic[];triggered?:Work["hit"];pending:{id:string}[];results:{ref:string;id?:string}[];
      prior?:{id:string};cited?:{id:string};capabilities?:{repair:boolean}
    };
    if(packet.identity && host.identity){
      const currentIdentity=host.identity(current(m).profile.agent);
      if(packet.identity.botId!==currentIdentity?.botId || packet.identity.version!==currentIdentity.version)
        throw new AnswerIssue("reference","负责人身份或职责已更新，请用最新身份与原件继续。");
    }
    const shown={...packet.shown};
    // 升级前的普通行情命中展示在顶层 triggered，仍以当时发送的原件为准。
    if(packet.triggered)shown[shown.trigger?"marketHit":"trigger"]=packet.triggered;
    // A later tool call may use a reference actually read on a prior turn.
    // Only recover what was sent, never a catalogue entry or an unseen file.
    const earlier=[...w.expanded??[],...w.recall?.items.filter(i=>i.sent && i.original).map(i=>i.ref)??[]]
      .filter(ref=>!Object.hasOwn(shown,ref));
    if(earlier.length)for(const prior of m.receipts){
      if(prior.work!==w.id || prior.kind!=="model" || prior.status!=="received" || !prior.input || prior.trigger==="intake")continue;
      const message=ledger.read<{messages:{content:string}[]}>(prior.input).messages.at(-1)!;
      const history=JSON.parse(message.content) as {shown?:Fields};
      for(const ref of earlier)if(history.shown && Object.hasOwn(history.shown,ref))shown[ref]=history.shown[ref];
    }
    for(const output of packet.results)shown[output.ref]??=output;
    for(const q of packet.pending)shown[q.id]??=q;
    if(packet.prior)shown[packet.prior.id]=packet.prior;
    if(packet.cited)shown[packet.cited.id]=packet.cited;
    await memory.verify(m,w);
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
    for(const k of w.recall?.items??[])if(!memory.visibleRef(m,k.ref,w))delete shown[k.ref];
    if(w.correctionVersion && w.correctionVersion!==host.experiences?.correctionVersion?.(current(m).profile.agent))
      throw new AnswerIssue("reference","本人近期纠正已变化，请重新依据有效经历判断");
    if(w.feedbackRef && Object.hasOwn(shown,w.feedbackRef)){
      const obs=w.snapshot && ledger.read<Observation>(w.snapshot);
      if(!obs || !priorCounterexample(m,w,obs))delete shown[w.feedbackRef];
    }
    const action=modelAction(ledger.read<ProfessionalInferenceResult>(row.result));
    if(action.kind==="report" || action.kind==="plan")normalizePlan(m,w,action,shown,packet.topics,packet);
    const last=m.receipts.findLast(r=>r.work===w.id && r.kind==="event" && r.action==="计划变更");
    if(action.kind==="plan") {
      const hash=fingerprint(action);
      if(last?.ref===hash)throw new AnswerIssue("repeat","计划没有新增信息，请处理未决问题或给出判断");
    }
    return {action,shown,available:packet.available,allowRepair:packet.capabilities?.repair,answer:row.result};
  }
  return {ask,recover};
}
