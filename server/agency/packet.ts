import type { Mandate, Observation, Work } from "../../shared/agency.ts";
import type { ProfessionalInferenceResult } from "../professional-task.ts";
import { componentServices } from "./component-recovery.ts";
import { AnswerIssue } from "./correction.ts";
import { efficiencyAdvice, recordUsage, triggerOf } from "./efficiency.ts";
import type { Host } from "./host.ts";
import type { KnowledgeBase } from "./knowledge.ts";
import { current, receipt, type Ledger } from "./ledger.ts";
import { fingerprint, ready, type Jobs } from "./research-jobs.ts";
import { briefing, factsForAgent, instructions, investmentGuide, styleGuide, lifeGuide, modelAction, researchTools, workContext } from "./reasoning.ts";

type Fields=Record<string,unknown>;
function digestResult(value:Fields) {
  const {holdout_ranges:ranges,...body}=value;
  const text=JSON.stringify(body);
  return text.length>3000?{preview:text.slice(0,3000),partial:true}:{...body,...(Array.isArray(ranges)?{ranges:ranges.length}:{})};
}

export function packets(ledger:Ledger,host:Host,memory:KnowledgeBase,jobs:Jobs) {
  function outputs(m:Mandate,w:Work,available:string[],shown:Fields) {
    const results:Fields[]=[];
    for(const item of m.work) {
      if(item.parent!==w.id || !["done","blocked","unknown"].includes(item.state))continue;
      const head={ref:item.id,kind:item.stage,task:item.task,status:item.state,problem:item.problem};
      if(!item.artifact){results.push(head);continue;}
      const raw=ledger.read<Fields>(item.artifact);
      available.push(item.id);
      const expanded=w.activeRead?.includes(item.id);
      if(item.stage==="evidence"){
        const obs=raw as Observation;
        const detail=briefing(obs,factsForAgent(obs),expanded?Object.keys(factsForAgent(obs)):[]);
        results.push({...head,as_of:obs.as_of,interval:obs.scope.interval,unavailable:raw.unavailable,
          data:detail.shown,available:detail.available,
          later_evidence:obs.later_evidence && {as_of:obs.later_evidence.as_of,
            coverage:obs.later_evidence.instruments.map(i=>i.backfill)}});
      } else if(item.stage==="intelligence" && !expanded) {
        const info=raw as import("../../shared/agency.ts").Intelligence;
        results.push({...head,as_of:info.as_of,total:info.total,next_offset:info.next_offset,gaps:info.gaps,
          market_cutoff:raw.market_cutoff,later:raw.later,affected:info.affected,
          items:info.items.map(({id,title,source_domain,source_url,published_at,available_at,correction,duplicate_of})=>
            ({id,title,source_domain,source_url,published_at,available_at,correction,duplicate_of}))});
      } else {
        const data=expanded?raw:digestResult(raw);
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
      available.push(file.id);
      if(w.activeRead?.includes(file.id))shown[file.id]={name:file.name,body:file.body};
    }
    const key=memory.key(m);
    if(w.recall?.key!==key) {
      const result=await memory.recall(m,p.goal+" "+w.task);
      if(!ready(m,w))throw new Error("委托已变更");
      w.recall={key,...result};
      receipt(m,w,{kind:"memory",action:"查找适用经验",status:result.status,result:ledger.artifact(result)});
    }
    for(const item of w.recall.items)if(memory.visibleRef(m,item.ref))shown[item.ref]=item;
    const results=outputs(m,w,available,shown);
    const context=workContext(m,w);
    const independent=!!obs && !w.revisit && !w.scenario;
    const collaborators=independent?host.agents().filter(a=>a.id!==p.agent && a.canDelegate).map(({id,name})=>({id,name})):[];
    const cli=independent?host.cli?.(p.agent)??[]:[];
    const skills=obs?jobs.skills(m).filter(({skill:s})=>s.status==="available").map(({skill:s})=>({
      name:s.name,version:s.version,question:s.question,applies:s.params?.applies,inputs:s.inputs,signature:s.signature,format:s.format,
    })):[];
    if(independent && (w.recall.status==="unavailable" || w.recall.status==="degraded"))
      shown.memory={status:w.recall.status,configured:memory.state()!=="unavailable"};
    if(w.scanEvents?.length)shown.trigger=w.scanEvents;
    if(obs?.collection)shown.collection={source:obs.collection.source,status:obs.collection.status,enabled:obs.collection.enabled,
      symbols:obs.collection.selected_symbols,as_of:obs.collection.as_of,coverage:obs.collection.coverage};
    if(obs?.discovery) {
      const {coverage,gaps,events,universe,next_offset,reasons}=obs.discovery;
      const included=new Set(obs.instruments.filter(i=>i.quote).map(i=>i.product.id));
      const quotes=obs.discovery.quotes?.filter(q=>!included.has(q.product)).map(({product,ticker,premium})=>({product,ticker,premium}));
      const triggered=new Set(w.scanEvents?.map(e=>e.id));
      shown.discovery={coverage,gaps,events:events.filter(e=>!triggered.has(e.id)),reasons,next_offset,quotes,
        universe:universe.map(({id,base,market,venue,currency,kind})=>({id,base,market,venue,currency,kind}))};
    }
    const tools=obs?researchTools.filter(fn=>fn.name==="cli"?cli.length:fn.name==="delegate"?collaborators.length:
      fn.name==="skill"?skills.length:fn.name==="intelligence"?obs.scope.include.includes("news"):true):undefined;
    const correcting=w.correction;
    const original=correcting && m.receipts.find(r=>r.id===correcting.original && r.work===w.id);
    const packet={...context,results,available,shown,memory:w.recall.status,
      correction:correcting && {...correcting,previous:original?.result && JSON.stringify(ledger.read(original.result)).slice(0,1600),
        instruction:"仅修正上述错误。核对本次实际可见的证据、未决问题和已有成果，不得重复交办。"},
      efficiency:obs?efficiencyAdvice(m,w):undefined,
      readPreviously:w.expanded, ...obs && {reserve:jobs.funds(m,w),scope:obs.scope,observedAt:obs.as_of,
        tradeList:w.tradeList,tradeListRevision:w.tradeListRevision,focusProducts:w.requestScope?.products,
        researchMode:w.researchMode,capabilities:{collaborators,cli,skills,learn:independent && p.memory,repair:independent,components:independent?componentServices:undefined}}};
    return {packet,tools};
  }
  async function ask(m:Mandate,w:Work,obs?:Observation) {
    const {packet,tools}=await assemble(m,w,obs);
    if(!ready(m,w))throw new Error("委托已更新");
    const p=current(m).profile, agent=host.agents().find(a=>a.id===p.agent);
    if(!agent)throw new Error("请先选择当前可用的负责人");
    const saved=host.defaults();
    const selection=w.override ?? (saved?.agent===agent.id?saved.model:undefined) ?? agent.model;
    if(!selection)throw new Error("请为负责人配置推理 API，执行工具不提供推理");
    w.override??=structuredClone(selection);
    const style=p.style??saved?.style??"aggressive";
    const guide=instructions+(obs?investmentGuide+"\n本人投资风格 · "+styleGuide[style]:lifeGuide);
    const request={model:selection.model,actionStep:true,responseSchema:{},outputReserveTokens:6000,tools,
      outputTokenParameter:"max_completion_tokens" as const,reasoningEffort:selection.effort??selection.variant,
      messages:[{role:"system" as const,content:guide},{role:"user" as const,content:JSON.stringify(packet)}]};
    const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value??null));
    const sections={guide:bytes(guide),tools:bytes(tools),facts:bytes(packet.shown),results:bytes(packet.results),
      mandate:bytes({...packet,shown:undefined,results:undefined})};
    const r=receipt(m,w,{kind:"model",action:w.correction?"负责人自纠 "+w.correction.attempt+"/2":"负责人判断",
      ref:w.correction?.original,status:"requested",source:"api",trigger:triggerOf(w),sections,
      model:structuredClone(selection),input:ledger.artifact(request)});
    delete w.activeRead;
    delete w.correction;
    ledger.save(m);
    let result;
    try {
      result=await host.infer(agent.id,selection,request,{mandate:m.id,work:w.id,question:w.question,event:w.event,
        trigger:r.trigger!,receipt:r.id,sections});
    } catch {
      r.status="unavailable";recordUsage(r,undefined,r.at);
      throw new Error("推理服务不可用，保留未完成的问题与原件");
    }
    recordUsage(r,result.usage,r.at);
    Object.assign(r,{status:result.error??"received",request:result.requestId,actualModel:result.actualModel,
      result:ledger.artifact({text:result.text,toolCalls:result.toolCalls,finishReason:result.finishReason,error:result.error})});
    if(ready(m,w) && !result.error)w.savedReport=r.id;
    ledger.save(m);
    if(!ready(m,w))throw new Error("委托已更新");
    if(result.error)throw new Error(result.error);
  }
  // The recorded user packet is the source of truth even on a restarted turn.
  function recover(m:Mandate,w:Work) {
    const row=m.receipts.findLast(r=>r.work===w.id && r.kind==="model");
    if(!row?.input || !row.result || row.id!==w.savedReport || row.status!=="received")throw new Error("无法核对原始答复");
    const request=ledger.read<{messages:{content:string}[]}>(row.input);
    const packet=JSON.parse(request.messages.at(-1)!.content) as {
      available:string[];shown:Fields;pending:{id:string}[];results:{ref:string;id?:string}[];
      prior?:{id:string};cited?:{id:string};capabilities?:{repair:boolean}
    };
    const shown={...packet.shown};
    // A later tool call may use a reference actually read on a prior turn.
    // Only recover what was sent, never a catalogue entry or an unseen file.
    const earlier=(w.expanded??[]).filter(ref=>!Object.hasOwn(shown,ref));
    if(earlier.length)for(const prior of m.receipts){
      if(prior.work!==w.id || prior.kind!=="model" || prior.status!=="received" || !prior.input || prior.trigger==="intake")continue;
      const message=ledger.read<{messages:{content:string}[]}>(prior.input).messages.at(-1)!;
      const history=JSON.parse(message.content) as {shown?:Fields};
      for(const ref of earlier)if(history.shown && Object.hasOwn(history.shown,ref))shown[ref]=history.shown[ref];
    }
    for(const output of packet.results)shown[output.ref]??=output;
    for(const q of packet.pending)shown[q.id]=q;
    if(packet.prior)shown[packet.prior.id]=packet.prior;
    if(packet.cited)shown[packet.cited.id]=packet.cited;
    for(const k of w.recall?.items??[])if(!memory.visibleRef(m,k.ref))delete shown[k.ref];
    const action=modelAction(ledger.read<ProfessionalInferenceResult>(row.result));
    const last=m.receipts.findLast(r=>r.work===w.id && r.kind==="event" && r.action==="计划变更");
    if(action.kind==="plan") {
      const hash=fingerprint(action);
      if(last?.ref===hash)throw new AnswerIssue("repeat","计划没有新增信息，请处理未决问题或给出判断");
    }
    return {action,shown,available:packet.available,allowRepair:packet.capabilities?.repair,answer:row.result};
  }
  return {ask,recover};
}
