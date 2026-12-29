import { z } from "zod";
import { executionSummary, nextLabels, riskLabel, type Mandate, type MandateHistory } from "../../shared/agency.ts";
import { current,topicFocus } from "./ledger.ts";
import { readableMandate } from "./result-view.ts";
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

export function availableMethod(m:Mandate,w:Work,seen=new Set<string>()):boolean {
  if(seen.has(w.id) || m.skills?.some(s=>s.work===w.id && s.status!=="available" &&
    !m.skills?.some(other=>other.work===w.id && other.status==="available")))return false;
  seen.add(w.id);
  if(w.inputs?.fromMethod){
    const ancestor=m.work.find(a=>a.id===w.inputs?.fromMethod);
    if(!ancestor || !availableMethod(m,ancestor,seen))return false;
  }
  if(!w.parent)return w.stage==="program" && w.state==="done" && !!w.artifact &&
    !m.knowledge.some(k=>k.evidence?.sources.includes(w.id) && (k.withdrawn || k.reviewRequired));
  if(paperWork(m,w.parent))return false;
  const report=m.views.find(v=>v.work===w.parent);
  return !!report && !report.withdrawn && !report.scenario && !report.corrections?.some(c=>c.effect!=="same") &&
    !report.uses.some(u=>u.ref===w.id && u.use==="reject") &&
    !m.knowledge.some(k=>k.view===report.id && (k.reviewRequired || k.withdrawn));
}

export const paperRef=(ref:string)=>ref.startsWith("paper/") || ref==="paper.change" ||
  ref==="directory.paper" || ref.startsWith("directory.paper.");
export const paperSource=(w:Work)=>w.trigger==="paper" || w.stage==="nautilus_sim" ||
  !!w.expanded?.some(paperRef) || !!w.activeRead?.some(paperRef);

export function paperWork(m:Mandate,work:string){
  return m.work.some(j=>j.parent===work && j.stage==="nautilus_sim" || j.id===work && paperSource(j)) ||
    m.views.some(v=>v.work===work && v.uses?.some(u=>paperRef(u.ref)));
}

export function paperReviews(m:Mandate,w:Work,obs:Observation){
  const {profile,version}=current(m);
  if(!profile.memory || !profile.market || profile.market.pool!==obs.scope.pool || version!==w.revision ||
    ((w.replyTo??profile.delivery)?.chat??1)<=0 ||
    m.domain!=="investment" || m.status!=="active" || w.revisit || w.scenario || w.once)return [];
  const cutoff=obs.as_of*1000+999;
  const parents=new Map<string,Work>();
  const receipts=new Map<string,Work[]>();
  for(const job of m.work){
    if(job.revision!==version || job.state!=="done" || job.id===w.id || job.once || job.scenario || job.revisit ||
      (job.finished??job.at)>cutoff || !job.artifact)continue;
    if(!job.parent && !job.stage && job.trigger==="paper" && job.context?.pool===obs.scope.pool &&
      ((job.replyTo??profile.delivery)?.chat??1)>0)parents.set(job.id,job);
    if(job.parent && job.stage==="nautilus_sim"){
      const group=receipts.get(job.parent)??[];
      group.push(job);
      receipts.set(job.parent,group);
    }
  }
  const questions=new Map(m.questions.map(q=>[q.id,q.view]));
  const originals=new Set(m.views.filter(v=>v.at<=cutoff && !v.withdrawn && !v.scenario &&
    !v.corrections?.some(c=>c.effect!=="same")).map(v=>v.id));
  const reports=m.views.filter(v=>v.revision===version && v.at<=cutoff && parents.has(v.work) &&
    !v.withdrawn && !v.scenario && v.action!=="unresolved" && !v.corrections?.some(c=>c.effect!=="same") &&
    !m.knowledge.some(k=>k.view===v.id && (k.withdrawn || k.reviewRequired)));
  const visible=new Set<string>();
  const reviews=reports.flatMap(v=>{
    const jobs=receipts.get(v.work)??[];
    const cited=v.uses.filter(u=>u.ref.startsWith("paper/"));
    if(!jobs.length && !cited.length || cited.some(u=>!visible.has(u.ref)))return [];
    const assessments=v.assessments?.filter(a=>a.refs.length && originals.has(questions.get(a.ref)??a.ref))??[];
    const lessons=assessments.filter(a=>a.lesson);
    const actions=jobs.map(j=>(j.inputs?.request as {action?:string}|undefined)?.action??"unknown");
    if(!lessons?.length && !v.finding && !assessments.some(a=>a.result==="refuted") &&
      !actions.some(action=>["order","cancel","backtest"].includes(action)))return [];
    const ref="paper/"+v.id;
    visible.add(ref);
    for(const job of jobs)visible.add(ref+"/"+job.id);
    return [{ref,report:v,jobs,actions,lessons,assessments}];
  });
  const counterexamples=new Map<string,string>();
  for(const row of reviews)for(const assessment of row.assessments){
    if(assessment.result==="refuted")counterexamples.set(questions.get(assessment.ref)??assessment.ref,row.ref);
  }
  return reviews.reverse().map(row=>({...row,refutedBy:counterexamples.get(row.report.id)}));
}

// Heuristic discovery only. Similar input fields never authorize reusing a calculation.
export function methodCandidates(m:Mandate,currentWork:string,until=Infinity) {
  const active=m.work.find(w=>w.id===currentWork);
  const profile=current(m).profile;
  // A monitor can be registered well before the evidence that wakes it.
  const before=active?.wake && Number.isFinite(until)?until:Math.min(active?.at??Infinity,until);
  const eligible=new Map(m.work.filter(w=>!w.stage && !w.revisit && !w.scenario && !w.once && w.state==="done" &&
    (w.finished??w.at)<before && w.id!==currentWork && m.revisions.some(r=>r.version===w.revision &&
      r.profile.agent===profile.agent && r.profile.market?.pool===profile.market?.pool)).map(w=>[w.id,w]));
  const terms=(s:string)=>new Set(s.toLowerCase().match(/[a-z][a-z_]{2,}/g)?.filter(w=>!["the","and","for","with","this","from","that","use"].includes(w)));
  const previous=m.views.find(v=>v.id===active?.original && !v.withdrawn);
  const words=terms([active?.researchQuestion?.text,active?.task,active?.wake?.rule?.metric,
    previous?.thesis,previous?.counter,previous?.next?.reason,...active?.scanEvents?.map(e=>e.metric)??[],
    ...m.topics?.filter(t=>t.id===active?.topic || t.work===currentWork).map(t=>t.question)??[]].join(" "));
  const groups=new Map<string,{sample:Work;examples:Set<string>;count:number;score:number;recovery:boolean}>();
  for(const w of m.work){
    const parent=w.parent && eligible.get(w.parent);
    if(!parent || w.stage!=="program" || !w.artifact || w.state!=="done" || typeof w.inputs?.code!=="string" ||
      m.receipts.some(r=>r.work===w.id && r.action.includes("非有限结果")) ||
      !availableMethod(m,w))continue;
    const view=m.views.find(v=>v.work===parent.id);
    const adopted=view?.uses.some(u=>u.ref===w.id && u.use==="adopt");
    const overlap=[...terms(w.task)].filter(term=>words.has(term)).length;
    const score=overlap*3+Number(!!adopted)*2+Number(!!previous && previous.work===parent.id)*2;
    const group=groups.get(w.inputs.code)??{sample:w,examples:new Set<string>(),count:0,score,recovery:false};
    group.count++;group.examples.add(parent.id);
    if(score>=group.score){
      group.sample=w;group.score=score;
      group.recovery=parent.trigger==="attention" || !!parent.observationOnly;
    }
    groups.set(w.inputs.code,group);
  }
  return [...groups.values()].sort((a,b)=>b.score-a.score || b.sample.at-a.sample.at)
    .map(({sample,examples,count,recovery})=>{
      const code=String(sample.inputs?.code);
      const fields=[...new Set(code.match(/\b(?:factors|derivatives|signals|book|bars|funding_rate|open_interest|mark_price|factor_name|volume|close_at|closedUTC)\b/g))];
      const operations=[...new Set(code.match(/\b(?:mean|median|std|stdev|sum|pct_change|corr|quantile|percentile|slope|qtmath|min|max)\b/g))];
      return {ref:sample.id,fields,operations,count,works:examples.size,question:sample.task.slice(0,140),
        origin:recovery?"recovery":"research",hint:"Candidate. Read source, check units and applicability."};
    });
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
  version?:number;once?:boolean;orders?:number; executionText?:string; issues?:number; outcome?:string; next?:string;
};
function scopeInfo(context?:Mandate["work"][number]["context"]){
  const ids=context?.products??[];
  const parts=(i:number)=>[...new Set(ids.map(id=>id.split("/")[i]))].join(",");
  return {exchange:parts(1),market:parts(0),period:context?.interval};
}
const codes=(keys:string[])=>keys.map(key=>key.split("/").at(-1)).join(" · ");

// The journal indexes the original version of the mandate. Changing the current
// product selection must never relabel an older decision.
export function searchInvestments(list:MandateHistory[],input:unknown) {
  const filter=query.parse(input);
  const entries:Entry[]=[];
  const contains=(value:string,term:string)=>value.toLowerCase().includes(term.toLowerCase());
  const scoped=list.filter(raw=>raw.domain==="investment").map(raw=>({raw,
    m:filter.kind==="decisions" || filter.kind==="outcomes" ? raw : readableMandate(raw)}));
  for(const {raw,m} of scoped){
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
        const skill=w.stage==="skill"?scoped.flatMap(({m:a})=>(a.skills??[]).filter(s=>a.owner===m.owner && s.name===input?.name && s.version===input?.version &&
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
      const safe=m.views && m.knowledge ? readableMandate(m) : m;
      const visible=new Map(safe.views.map(v=>[v.id,v]));
      const jobs=new Map(safe.work.map(w=>[w.id,w]));
      for(const [index,source] of raw.views.entries()){
        const v=visible.get(source.id);
        if(!v)continue;
        const work=jobs.get(v.work);
        if(!work || work.revision!==v.revision)continue;
        const profile=m.revisions.find(c=>c.version===v.revision)?.profile;
        const original=work?.context ?? profile?.market;
        if(filter.kind==="outcomes" && !v.outcome)continue;
        const execution=executionSummary(v);
        entries.push({id:v.id,at:filter.kind==="outcomes"?v.outcome!.assessedAt:v.at,mandate,view:v.id,
          title:profile?.goal??"投资判断",claim:v.claim,symbol:codes(original?.products??[]),...scopeInfo(original),pool:original?.pool,
          status:filter.kind==="outcomes"?v.outcome!.status:work?.trigger==="paper"?"paper":v.scenario?"scenario":work?.revisit?"revisit":v.action,
          version:raw.viewNumbers?.[v.id]??index+1,once:work?.once,risk:v.risk?.status,riskText:v.risk && riskLabel(v.risk),
          orders:execution.orders,executionText:execution.label,
          issues:v.risk && v.risk.blockers.length-(v.risk.warnings?.length??0),warnings:v.risk?.warnings?.length,
          outcome:v.outcome?.status,next:nextLabels[v.next.kind],detail:filter.kind==="outcomes"?v.outcome!:v});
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
