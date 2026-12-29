import type { Bar, Mandate, Observation, Report, ResearchTopic, Work } from "../../shared/agency.ts";
import type { AuditSource } from "./audit-source.ts";
import { assessmentGap, reviewBasis } from "./feedback.ts";
import {visibleBars} from "./bar-evidence.ts";

type Sample={product:string;baseline?:Bar;closes:Bar[]};
type Proof={snapshot:string;decision:string;interval:number;observedThrough:number;first:number;until:number;samples:Sample[]};

export function marketProof(source:Pick<AuditSource,"original">,prior:Report,asOf:number){
  const window=prior.reviewWindow,outcome=prior.outcome;
  if(!window || !prior.snapshot || !outcome?.evidence || outcome.status!=="MARKET_ONLY" ||
    outcome.assessedAt>asOf*1000 || outcome.assessedAt<=prior.at || window.until>asOf)return false;
  const original=source.original<Observation>(prior.snapshot);
  const basis=source.original<Proof>(outcome.evidence);
  const width=window.interval;
  if(!Number.isSafeInteger(width) || width<=0 || !Number.isSafeInteger(window.bars) || window.bars<=0 ||
    !Number.isSafeInteger(original.as_of) || original.as_of*1000>prior.at || !Number.isSafeInteger(basis.observedThrough) ||
    original.scope.pool!==window.pool || original.scope.interval!==width || basis.interval!==width ||
    basis.decision!==prior.id || basis.snapshot!==prior.snapshot || basis.until!==window.until ||
    basis.first!==(Math.floor(Math.max(original.as_of,prior.at/1000)/width)+1)*width ||
    basis.observedThrough*1000!==outcome.assessedAt || basis.observedThrough<basis.until ||
    basis.first+(window.bars-1)*width!==basis.until || !window.products.length ||
    new Set(window.products).size!==window.products.length || outcome.findings.length!==window.products.length ||
    basis.samples.length!==window.products.length)return false;
  return window.products.every(id=>{
    const product=original.instruments.find(i=>i.product.id===id), sample=basis.samples.find(r=>r.product===id);
    const baseline=sample?.baseline;
    const last=visibleBars(product?.data.bars??[],original.as_of).findLast(b=>
      b.t+width===b.close_at && Number.isFinite(b.c) && b.c>0);
    if(!baseline || !sample || sample.closes.length!==window.bars || !last ||
      last.t!==baseline.t || last.close_at!==baseline.close_at || last.c!==baseline.c ||
      last.available_at!==baseline.available_at || last.source!==baseline.source || last.quote_unit!==baseline.quote_unit)return false;
    const finding=outcome.findings.find(f=>f.product===id);
    return finding?.state==="MARKET_ONLY" && finding.realizedReturn===null && finding.actualFill===null &&
      finding.marketChange===sample.closes.at(-1)!.c/baseline.c-1 &&
      sample.closes.every((b,i)=>b.close_at===basis.first+i*width && b.t+width===b.close_at &&
        Number.isSafeInteger(b.available_at) && Number.isFinite(b.c) && b.c>0 &&
        b.close_at<=b.available_at && b.available_at<=basis.observedThrough && b.close_at<=basis.until &&
        (!b.quote_unit || !baseline.quote_unit || b.quote_unit===baseline.quote_unit));
  });
}

function disposition(history:ResearchTopic[],later:Report[],prior:Report,review:Report,ref:string){
  const subjects=new Set([...(prior.subjects??[]),...(review.subjects??[])].map(s=>s.id));
  for(const view of later){
    const use=view.uses.find(u=>u.ref===ref && u.use!=="cite" && u.reason.trim());
    if(!use)continue;
    if(use.use==="reject")return {state:"rejected",work:view.work,at:view.at};
    const edits=history.filter(t=>t.work===view.work && subjects.has(t.id) && t.reason?.trim());
    const retired=edits.find(t=>t.status==="closed");
    const revised=edits.find(t=>{
      const old=history.findLast(p=>p.id===t.id && p.updated<t.updated && p.work!==t.work);
      return !!old?.version && !!t.version && t.version>old.version && t.owner===old.owner &&
        !!view.change?.trim() && !!t.hypothesis;
    });
    const change=retired??revised;
    return {state:retired?"retired":revised?"revised":"adopted_only",work:view.work,at:view.at,
      topicRef:change?.refs.includes(ref),version:change?.version};
  }
  return {state:"unhandled"};
}

export function feedbackAudit(source:AuditSource,until:number){
  const m=source.mandate, views=m.views.filter(v=>v.at<until);
  const history=(m.topicHistory??[]).filter(t=>t.updated<until);
  const work=new Map(m.work.map(w=>[w.id,w]));
  const reports=new Map(views.map(v=>[v.id,v]));
  const questions=new Map(m.questions.filter(q=>q.at<until).map(q=>[q.id,q.view]));
  const followups=new Map<string,Report[]>();
  const intact=(v:Report)=>{
    const w=work.get(v.work);
    if(!w?.artifact || w.revision!==v.revision || w.state!=="done" || !w.finished || w.finished>=until ||
      w.finished<v.at || v.withdrawn || v.scenario)return false;
    const saved=source.original<Report>(w.artifact);
    return saved.id===v.id && saved.work===v.work && saved.at===v.at && saved.snapshot===v.snapshot &&
      JSON.stringify(saved.assessments)===JSON.stringify(v.assessments) && JSON.stringify(saved.uses)===JSON.stringify(v.uses);
  };
  for(const v of views){
    const w=work.get(v.work);
    if(!w?.feedbackRef || w.once || w.revisit || w.scenario || !intact(v))continue;
    const rows=followups.get(w.feedbackRef)??[];
    rows.push(v);
    followups.set(w.feedbackRef,rows);
  }
  return views.flatMap(v=>(v.assessments??[]).map(a=>{
    const prior=reports.get(questions.get(a.ref)??a.ref),obs=v.snapshot?source.original<Observation>(v.snapshot):undefined;
    const original=intact(v) && !!prior && intact(prior);
    const asOf=obs?.as_of??Math.floor(v.at/1000);
    const verified=original && !!obs && !!prior && reviewBasis(prior,obs)?.kind==="market" &&
      marketProof(source,prior,asOf);
    const ref="work/"+v.work+"/view/"+v.id+"/v"+v.revision+"/"+a.ref;
    const later=followups.get(ref)?.filter(n=>n.at>v.at && prior?.reviewWindow?.pool===n.reviewWindow?.pool &&
      prior?.reviewWindow?.interval===n.reviewWindow?.interval)??[];
    const followup=a.result==="refuted" && prior?disposition(history,later,prior,v,ref):undefined;
    return {original,verified,result:a.result,gap:assessmentGap(prior,a,asOf,verified),
      prior:prior?.id,assessment:v.id,assessedAt:v.at,settledAt:prior?.outcome?.assessedAt,
      next:v.next.kind,followup,observedUse:later.length>0};
  }));
}

export function cursorSample(m:Mandate){
  return {scanAtMs:m.scan?.at,through:new Map(m.work.flatMap(w=>w.checkedThrough==null?[]:[[w.id,w.checkedThrough] as const]))};
}

export function cursorProgress(prior:ReturnType<typeof cursorSample>,m:Mandate){
  const now=cursorSample(m);
  const advanced=[...now.through].filter(([id,t])=>t>(prior.through.get(id)??0)).length;
  return {fromScanAtMs:prior.scanAtMs,scanAtMs:now.scanAtMs,historicalCursors:now.through.size,
    advanced,latestThroughSec:now.through.size?Math.max(...now.through.values()):undefined};
}

export function researchContinuation(source:AuditSource,until:number,from=-Infinity){
  const m=source.mandate;
  const valid=(w:Work)=>!w.once && !w.revisit && !w.scenario && !w.stage && !w.manualRetry &&
    (["signal","scan","review"].includes(w.trigger??"") || !w.trigger && !!w.wake && w.wake.kind!=="input") &&
    w.state==="done";
  const decisions=m.views.filter(v=>v.at<until && !v.withdrawn && !v.scenario);
  const rows=new Map(m.work.map(w=>[w.id,w]));
  return decisions.filter(v=>v.at>=from).flatMap(v=>{
    const w=rows.get(v.work);
    if(!w || !valid(w) || !w.original || !v.snapshot || v.next.kind==="none")return [];
    const prior=decisions.find(p=>p.id===w.original && p.at<v.at && p.revision===v.revision);
    if(!prior || !prior.subjects?.some(t=>v.subjects?.some(s=>s.id===t.id && s.owner===t.owner)) ||
      !rows.has(prior.work) || !valid(rows.get(prior.work)!))return [];
    const previous=rows.get(prior.work)!;
    if(!w.artifact || !prior.snapshot || !previous.artifact || !w.finished || w.finished>=until ||
      !previous.finished || previous.finished>w.at || previous.revision!==prior.revision || w.revision!==v.revision)return [];
    const before=source.original<Report>(previous.artifact);
    if(before.id!==prior.id || before.work!==prior.work || before.at!==prior.at || before.snapshot!==prior.snapshot ||
      JSON.stringify(before.subjects)!==JSON.stringify(prior.subjects))return [];
    const saved=source.original<Report>(w.artifact);
    const obs=source.original<Observation>(v.snapshot);
    const earlier=source.original<Observation>(prior.snapshot);
    if(saved.id!==v.id || saved.work!==v.work || saved.at!==v.at || saved.snapshot!==v.snapshot ||
      JSON.stringify(saved.uses)!==JSON.stringify(v.uses) || JSON.stringify(saved.next)!==JSON.stringify(v.next) ||
      JSON.stringify(saved.subjects)!==JSON.stringify(v.subjects) ||
      earlier.scope.pool!==obs.scope.pool || earlier.as_of>=obs.as_of || obs.as_of*1000>v.at)return [];
    const collected=v.uses.flatMap(u=>{
      const child=rows.get(u.ref);
      if(child?.parent!==w.id || child.stage!=="evidence" || !child.artifact || child.state!=="done" ||
        child.at<prior.at || !child.finished || child.finished>v.at || !u.reason.trim())return [];
      const data=source.original<Observation>(child.artifact);
      if(data.origin!==obs.id || data.as_of!==obs.as_of || data.scope?.pool!==obs.scope.pool ||
        !data.scope.products.some(p=>obs.scope.products.includes(p)))return [];
      return [data.scope.interval];
    });
    if(!collected.length)return [];
    const receipts=m.receipts.filter(r=>r.at<until && r.work===w.id && r.ref===v.id);
    return [{prior:prior.id,view:v.id,at:v.at,collected,next:v.next.kind,interval:obs.scope.interval,
      silent:receipts.some(r=>r.status==="silent"),sent:receipts.filter(r=>r.kind==="message" && r.status==="sent").length}];
  });
}
