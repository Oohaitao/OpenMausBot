import { z } from "zod";
import { riskLabel, type Mandate } from "../../shared/agency.ts";
import { current,topicFocus } from "./ledger.ts";
import type {Observation,Work} from "../../shared/agency.ts";

// A result belongs to its recorded owner and model. Missing identity is not evidence for the current route.
export function workAuthor(m:Mandate, work:string) {
  const source=m.work.find(w=>w.id===work);
  if(!source)return;
  const owner=m.revisions.find(v=>v.version===source.revision)?.profile.agent;
  const call=m.receipts.findLast(r=>r.work===work && r.kind==="model" && r.status==="received" && r.trigger!=="intake");
  return {owner,revision:source.revision,receipt:call?.id,instance:call?.model?.instanceId,selected:call?.model?.model,actual:call?.actualModel};
}

// Cross-turn continuity comes from receipts, not a provider session or the latest conversation.
export function researchTrail(m:Mandate,w:Work,obs:Observation){
  if(w.once || w.scenario || w.revisit)return;
  const {candidates}=topicFocus(m,w,obs);
  if(!candidates.length)return;
  const ids=new Set(candidates.map(t=>t.id));
  const samePool=new Set(m.revisions.filter(r=>r.profile.market?.pool===obs.scope.pool &&
    r.profile.agent===current(m).profile.agent).map(r=>r.version));
  const cutoff=obs.as_of*1000+999;
  const parents=new Map<string,{id:string;version?:number}[]>();
  for(const view of m.views){
    if(view.withdrawn || view.scenario || view.at>cutoff || !samePool.has(view.revision))continue;
    const subjects=view.subjects?.filter(t=>ids.has(t.id)).map(({id,version})=>({id,version}))??[];
    const parent=m.work.find(a=>a.id===view.work);
    if(!parent || parent.once || parent.revisit || parent.scenario || parent.state!=="done")continue;
    if(parent.topic && ids.has(parent.topic) && !subjects.some(s=>s.id===parent.topic))
      subjects.push({id:parent.topic,version:parent.topicVersion});
    if(subjects.length)parents.set(view.work,subjects);
  }
  return m.work.filter(a=>a.parent && parents.has(a.parent) && a.state==="done" && a.artifact &&
    (a.finished??a.at)<=cutoff && ["fields","research","program","skill"].includes(a.stage??"") &&
    availableMethod(m,a)).reverse().map(a=>({ref:"history/"+a.id,source:a.id,stage:a.stage,at:a.finished??a.at,
      author:workAuthor(m,a.parent!),subjects:parents.get(a.parent!),version:parents.get(a.parent!)?.[0].version,
      question:a.task.slice(0,120)}));
}

export function availableMethod(m:Mandate,w:Work){
  if(!w.parent)return w.stage==="program" && w.state==="done" && !!w.artifact &&
    !m.knowledge.some(k=>k.evidence?.sources.includes(w.id) && (k.withdrawn || k.reviewRequired));
  const report=m.views.find(v=>v.work===w.parent);
  return !!report && !report.withdrawn && !report.scenario && !report.corrections?.some(c=>c.effect!=="same") &&
    !report.uses.some(u=>u.ref===w.id && u.use==="reject") &&
    !m.knowledge.some(k=>k.view===report.id && (k.reviewRequired || k.withdrawn));
}

// Heuristic discovery only. Similar input fields never authorize reusing a calculation.
export function methodCandidates(m:Mandate,currentWork:string) {
  const groups=new Map<string,{work:string;examples:Set<string>;count:number;task:string;fields:string[];operations:string[]}>();
  const active=m.work.find(w=>w.id===currentWork);
  const allowed=new Set(m.work.filter(w=>!w.stage && !w.revisit && !w.scenario && !w.once && w.state==="done" &&
    (!active || (w.finished??w.at)<active.at) && !w.observationOnly && w.trigger!=="attention" &&
    m.revisions.find(r=>r.version===w.revision)?.profile.market?.pool===current(m).profile.market?.pool &&
    m.views.some(v=>v.work===w.id && !v.withdrawn)).map(w=>w.id));
  for(const w of m.work){
    if(w.stage!=="program" || w.state!=="done" || !w.parent || !allowed.has(w.parent) || w.parent===currentWork || !w.artifact ||
       typeof w.inputs?.code!=="string" || w.inputs.saveAs || w.revisit || w.scenario || !availableMethod(m,w))continue;
    const code=w.inputs.code;
    const fields=[...new Set(code.match(/\b(?:factors|derivatives|signals|book|bars|funding_rate|open_interest|mark_price|factor_name|volume|close_at|closedUTC)\b/g))].sort();
    const operations=[...new Set(code.match(/\b(?:mean|median|std|stdev|sum|pct_change|corr|quantile|percentile|slope|qtmath|min|max)\b|[*/%]/g))].sort();
    if(!fields.length)continue;
    const key=JSON.stringify([fields,operations]);
    const group=groups.get(key)??{work:w.id,examples:new Set<string>(),count:0,task:w.task,fields,operations};
    group.count++;group.examples.add(w.parent);group.work=w.id;group.task=w.task;
    groups.set(key,group);
  }
  return [...groups.values()].filter(g=>g.examples.size>1).sort((a,b)=>b.count-a.count).slice(0,3)
    .map(({work,examples,count,fields,operations,task})=>({ref:work,fields,operations,count,works:examples.size,
      question:task.slice(0,140),hint:operations.length?"Verify method and units":"Consider fields"}));
}

const query=z.object({
  kind:z.enum(["decisions","studies","reviews","outcomes","questions","methods","skills","repairs","program","skill","intelligence"]),
  page:z.number().int().positive().default(1),size:z.number().int().min(1).max(50).default(12),
  exchange:z.string().default(""),period:z.coerce.number().nonnegative().optional(),
  q:z.string().default(""),symbol:z.string().default(""),market:z.string().default(""),
  status:z.string().default(""),start:z.number().optional(),end:z.number().optional(),row:z.string().default("")
});

type Entry={
  id:string;at:number;mandate:string;work?:string;view?:string;title:string;status:string;symbol:string;
  detail:object; exchange?:string; period?:number; market?:string; reviewer?:string; risk?:string; riskText?:string; warnings?:number; claim?:string; pool?:string;
  version?:number;once?:boolean;orders?:number; issues?:number; outcome?:string; next?:string;
};
function scopeInfo(context?:Mandate["work"][number]["context"]){
  const ids=context?.products??[];
  const parts=(i:number)=>[...new Set(ids.map(id=>id.split("/")[i]))].join(",");
  return {exchange:parts(1),market:parts(0),period:context?.interval};
}
const codes=(keys:string[])=>keys.map(key=>key.split("/").at(-1)).join(" · ");

// The journal indexes the original version of the mandate. Changing the current
// product selection must never relabel an older decision.
export function searchInvestments(list:Mandate[],input:unknown) {
  const filter=query.parse(input);
  const entries:Entry[]=[];
  const contains=(value:string,term:string)=>value.toLowerCase().includes(term.toLowerCase());
  for(const m of list){
    if(m.domain!=="investment")continue;
    const mandate=m.id,scope=current(m).profile.market!;
    if(filter.kind==="program" || filter.kind==="skill" || filter.kind==="intelligence"){
      for(const w of m.work) {
        if(w.stage!==filter.kind)continue;
        const parent=m.work.find(a=>a.id===w.parent);
        const context=w.context??parent?.context??m.revisions.find(c=>c.version===w.revision)?.profile.market;
        const view=m.views.find(v=>v.work===w.parent);
        const input=w.inputs;
        const source=typeof input?.source==="string"?m.work.find(a=>a.id===input.source):undefined;
        const selected=w.context?.products??source?.inputs?.products;
        const products=Array.isArray(selected)?selected.filter((p):p is string=>typeof p==="string"):context?.products??[];
        const skill=w.stage==="skill"?list.flatMap(a=>(a.skills??[]).filter(s=>s.name===input?.name && s.version===input?.version &&
          current(a).profile.market?.pool===scope.pool).map(s=>({mandate:a.id,work:s.work,source:s.source})))[0]:undefined;
        const title=w.stage==="skill"?[input?.name,input?.version,w.task].filter(Boolean).join(" · "):w.task;
        entries.push({id:w.id,work:w.id,at:w.at,mandate,view:view?.id,title,status:w.state,symbol:codes(products),
          ...scopeInfo(context?{...context,products}:undefined),pool:context?.pool,claim:[input?.query,skill?.source,w.problem].filter(Boolean).join(" "),
          detail:{parent:w.parent,revision:w.revision,tradeListRevision:w.tradeListRevision,artifact:w.artifact,
            input,snapshot:w.snapshot,finished:w.finished,problem:w.problem,skill,
            question:m.questions.find(q=>q.id===w.question)?.text,uses:view?.uses.filter(u=>u.ref===w.id)}});
      }
    }else if(filter.kind==="skills"){
      for(const s of m.skills??[])entries.push({id:s.work,work:s.work,at:s.at,mandate,title:s.name+" · "+s.version,status:s.status,
        symbol:"",claim:[s.question,s.source,s.version].join(" "),pool:scope.pool,detail:s});
    }else if(filter.kind==="repairs"){
      for(const w of m.work.filter(w=>w.repair))entries.push({id:w.id,work:w.id,at:w.at,mandate,title:w.task,status:w.repair!.decision?.action==="reject"?"rejected":w.repair!.status,
        symbol:codes(w.context?.products??[]),pool:scope.pool,detail:w.repair!});
    }else if(filter.kind==="decisions" || filter.kind==="outcomes") {
      for(const [index,v] of m.views.entries()){
        const work=m.work.find(w=>w.id===v.work);
        const profile=m.revisions.find(c=>c.version===v.revision)?.profile;
        const original=work?.context ?? profile?.market;
        if(filter.kind==="outcomes" && !v.outcome)continue;
        entries.push({id:v.id,at:filter.kind==="outcomes"?v.outcome!.assessedAt:v.at,mandate,view:v.id,
          title:profile?.goal??"投资判断",claim:v.claim,symbol:codes(original?.products??[]),...scopeInfo(original),pool:original?.pool,
          status:filter.kind==="outcomes"?v.outcome!.status:v.scenario?"scenario":work?.revisit?"revisit":v.action,
          version:index+1,once:work?.once,risk:v.risk?.status,riskText:v.risk && riskLabel(v.risk),orders:v.risk?.orders_sent,
          issues:v.risk && v.risk.blockers.length-(v.risk.warnings?.length??0),warnings:v.risk?.warnings?.length,
          outcome:v.outcome?.status,next:v.next.reason,detail:filter.kind==="outcomes"?v.outcome!:v});
      }
    }else if(filter.kind==="questions"){
      for(const q of m.questions) {
        const w=m.work.find(w=>w.question===q.id || w.event===q.event);
        const context=w?.context??m.revisions.find(c=>c.version===w?.revision)?.profile.market;
        entries.push({id:q.id,at:q.at,mandate,work:w?.id,view:q.answer??q.view,title:q.text,status:q.state??(q.disposition?"done":"pending"),
          symbol:codes(context?.products??[]),...scopeInfo(context),detail:q});
      }
    }else{
      for(const s of m.studies) {
        if(filter.kind==="reviews" && !s.review)continue;
        const v=m.views.find(v=>v.work===s.parent);
        entries.push({id:s.id,work:s.work,at:s.at,mandate,view:v?.id,title:filter.kind==="methods"?s.method+" · "+s.method_version:s.question,
          status:s.review?"reviewed":"exploratory",symbol:s.product.symbol,market:s.product.market,exchange:s.product.venue,period:s.interval,
          reviewer:s.reviewer?.model,detail:s,pool:scope.pool});
      }
    }
  }
  const matches=entries.filter(r=>
    (!filter.row || r.id===filter.row) &&
    (!filter.status || r.status===filter.status) && (!filter.market || r.market?.split(",").includes(filter.market)) &&
    (!filter.exchange || r.exchange?.split(",").includes(filter.exchange)) && (!filter.period || r.period===filter.period) &&
    (!filter.start || r.at>=filter.start*1000) && (!filter.end || r.at<filter.end*1000) &&
    contains(r.symbol,filter.symbol) && contains([r.title,r.symbol,r.claim,r.id,r.mandate].join(" "),filter.q))
    .sort((a,b)=>b.at-a.at||b.id.localeCompare(a.id));
  const offset=(filter.page-1)*filter.size;
  const items=matches.slice(offset,offset+filter.size).map(({detail,...r})=>({
    ...r,at:r.at/1000,...(filter.row?{detail}:{})
  }));
  return {items,hasMore:offset+items.length<matches.length,page:filter.page,total:matches.length};
}
