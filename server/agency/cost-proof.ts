import { investmentMode, type Bar, type Observation, type Receipt, type Report, type Risk, type Work } from "../../shared/agency.ts";
import type { AuditSource } from "./audit-source.ts";
import { marketProof } from "./feedback-audit.ts";
import { packetSnapshot, recordedReport, type Turn } from "./review-evidence.ts";
import { sameCutoff } from "./evidence-access.ts";
import { AnswerIssue } from "./correction.ts";
import { checkReportReferences } from "./references.ts";

const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);

// A legacy full-ID citation must still identify exactly one returned tool.
// Never downgrade a present but incomplete originals map to legacy evidence.
function legacyTool(source:AuditSource,c:Work){
  const rows=source.mandate.receipts.filter(r=>r.work===c.id && r.kind==="tool");
  const tool=rows[0];
  return rows.length===1 && tool.status==="returned" && tool.action===c.stage && tool.result===c.artifact &&
    Number.isSafeInteger(tool.at) && Number.isSafeInteger(tool.elapsedMs) && tool.elapsedMs!>=0 &&
    c.at<=tool.at && tool.at+tool.elapsedMs!<=c.finished! && !!tool.input &&
    source.original<{snapshot:string}>(tool.input).snapshot===c.snapshot;
}

export function originalAnswer(source:AuditSource,w:Work,r:Receipt){
  const m=source.mandate;
  const replay=recordedReport(m,w,r,source.original);
  if(!replay)return;
  const {packet,shown,answer}=replay;
  checkReportReferences(m,w,answer,new Set(Object.keys(shown)),packet.available,packet.access?.memory);
  const refs=new Set([...answer.uses.map(u=>u.ref),...answer.assessments?.flatMap(a=>[a.ref,...a.refs])??[]]);
  // New short names are scoped to one turn. A previously shown job, a
  // replaced object, or a rejected tool cannot prove a completed result.
  const frozen=(r as Receipt & {originals?:Record<string,string>}).originals;
  for(const ref of refs){
    const item=shown[ref] as {ref?:string;kind?:string;status?:string;citeAs?:string}|undefined;
    const jobs=m.work.filter(c=>c.id===ref);
    if(!item?.citeAs && !frozen?.[ref] && !jobs.some(c=>c.parent===w.id))continue;
    const c=jobs[0];
    const fail=()=>new AnswerIssue("reference","Unverified original tool result.",[ref],"unknown_ref","uses");
    if(item?.citeAs && Object.values(shown).filter(value=>(value as {citeAs?:string}|null)?.citeAs===item.citeAs).length!==1)
      throw fail();
    if(jobs.length!==1 || c.parent!==w.id || c.revision!==w.revision || !c.stage || c.state!=="done" ||
      ![w.at,c.at,c.finished,r.at].every(Number.isSafeInteger) ||
      !c.artifact || !c.finished || c.at<w.at || c.finished<c.at || c.finished>r.at ||
      !w.snapshot || !c.snapshot || c.inputs?.sourceMode==="later" || item?.ref!==ref ||
      item.kind!==c.stage || item.status!=="done" ||
      ("originals" in r || item.citeAs ? frozen?.[ref]!==c.artifact : !legacyTool(source,c)) ||
      !source.original(c.artifact))throw fail();
    if(c.snapshot!==w.snapshot && !sameCutoff(source.original<Observation>(w.snapshot),source.original<Observation>(c.snapshot)))
      throw fail();
    if(c.stage==="evidence" && !sameCutoff(source.original<Observation>(w.snapshot),source.original<Observation>(c.artifact)))
      throw fail();
  }
  return answer;
}

function originalRisk(source:AuditSource,w:Work,v:Report,o:Observation,receipts:Receipt[]){
  const risk=v.risk,mode=risk?.modeState,grant=risk?.accountGrant;
  const profile=source.mandate.revisions.find(r=>r.version===w.revision)?.profile;
  if(!risk || !mode || !grant || !profile || risk.snapshot_id!==o.id || risk.status!=="NO_INTENT" ||
    risk.orders_sent!==0 || risk.conflicts?.length || v.intent || v.execution || v.executions?.length ||
    !same(grant,o.accountGrant) || !same(mode,investmentMode(profile,mode.tracking,grant,w,undefined,v.at)))return false;
  const row=receipts.findLast(r=>r.kind==="tool" && r.status==="returned" && r.action==="risk" && r.at<=(w.finished??v.at));
  if(!row?.input || !row.result || source.original<{snapshot:string}>(row.input).snapshot!==v.snapshot)return false;
  const raw=source.original<Risk>(row.result);
  const {modeState,...signed}=risk;
  return same(signed,raw);
}

type Revision={basis:string;product:string;original:Bar;later:Bar;asOf:number;interval:number};
function checkedRevision(source:AuditSource,v:Report,obs:Observation,children:Work[]){
  const m=source.mandate;
  const reviews=v.assessments?.filter(a=>a.result!=="inconclusive" && a.reason.trim())??[];
  return reviews.some(a=>{
    const id=m.questions.find(q=>q.id===a.ref)?.view??a.ref;
    const prior=m.views.find(p=>p.id===id && p.at<v.at && !p.withdrawn && p.revision===v.revision);
    if(!prior?.outcome?.evidence || prior.reviewWindow?.pool!==obs.scope.pool ||
      prior.reviewWindow.interval!==obs.scope.interval || !marketProof(source,prior,obs.as_of))return false;
    return prior.corrections?.some(c=>{
      if(c.effect!=="changed" || c.at>obs.as_of || c.at*1000<prior.outcome!.assessedAt)return false;
      const revision=source.original<Revision>(c.evidence);
      if(revision.basis!==prior.outcome!.evidence || revision.product!==c.product || revision.asOf!==c.at ||
        revision.interval!==obs.scope.interval || revision.later?.close_at!==c.close ||
        revision.original?.close_at!==c.close || revision.later.available_at>c.at || revision.later.c===revision.original.c)return false;
      return children.some(child=>{
        if(child.stage!=="evidence" || !child.artifact || child.at<c.at*1000 ||
          !a.refs.includes(child.id) || !v.uses.some(u=>u.ref===child.id && u.use!=="cite"))return false;
        const supplement=source.original<Observation>(child.artifact);
        return supplement.origin===obs.id && supplement.as_of===obs.as_of && supplement.scope.pool===obs.scope.pool &&
          supplement.scope.interval===revision.interval && supplement.instruments.some(i=>i.product.id===c.product &&
            i.data.bars?.some(bar=>same(bar,revision.later)));
      });
    });
  });
}

export function deliveryStatus(rows:Receipt[]){
  const messages=rows.filter(r=>r.kind==="message");
  const sent=messages.filter(r=>r.status==="sent");
  const end=sent[0];
  if(sent.length>1)return "duplicate";
  if(!messages.length)return "none";
  if(!end?.channel || !end.message || !end.ref || messages.at(-1)!==end ||
    messages.some(r=>r.ref!==end.ref || r.work!==end.work || r.action!==end.action || r.at>end.at ||
      !same(r.channel,end.channel) || r.message!=null && r.message!==end.message ||
      !["pending","sending","sent"].includes(r.status)))return "unconfirmed";
  return "sent";
}

// The planner records a concrete condition for a monitor reference. Prove
// that exact expansion from the request and the committed transition, without
// re-running planning or accepting an arbitrary current watch.
function verifiedNext(source:AuditSource,w:Work,v:Report,last:Receipt,answer:NonNullable<ReturnType<typeof originalAnswer>>,until:number){
  if(answer.next.kind!=="monitor")return same(answer.next,v.next);
  const {ref,reason}=answer.next,m=source.mandate;
  const packet=packetSnapshot(source.original<{messages:Turn[]}>(last.input!).messages);
  const policy=packet.monitorPolicy as {nextRefs?:string[];editIds?:string[]}|undefined;
  const watches=m.work.filter(j=>j.id===ref),watch=watches[0];
  const registered=(j:Work)=>!!j.original && m.receipts.filter(r=>r.work===j.id && r.kind==="event" &&
    r.status==="waiting" && r.ref===j.original && r.at===j.at).length===1;
  if(!ref || watches.length!==1 || watch.revision!==w.revision || !watch.wake || !watch.wakeScope ||
    !["condition","price","bar"].includes(watch.wake.kind) || !same(watch.wakeScope,w.context) ||
    watch.at>last.at || !registered(watch) || (watch.finished??Infinity)<=v.at ||
    (watch.wake.deadline??Infinity)<=v.at || policy?.nextRefs?.filter(id=>id===ref).length!==1 ||
    !Array.isArray(packet.monitors) || packet.monitors.filter(item=>item.id===ref).length!==1)return false;
  const changes=answer.monitors.filter(c=>c.id===ref || c.key===ref);
  const events=m.receipts.filter(r=>r.kind==="event" && r.at>=v.at && r.at<until);
  const reuse=events.filter(r=>r.work===w.id && r.status==="reused" && r.ref===ref);
  if(!changes.length)return reuse.length===1 && reuse[0].at<(watch.finished??Infinity) &&
    watch.linkedViews?.filter(id=>id===v.id).length===1 && same({...watch.wake,reason},v.next);
  const change=changes[0];
  if(changes.length!==1 || change.id!==ref || change.cancel || !change.condition || reuse.length ||
    policy?.editIds?.filter(id=>id===ref).length!==1 || !same({...change.condition,reason},v.next))return false;
  const replaced=m.work.filter(j=>j.original===v.id && j.revision===w.revision &&
    j.wakeAfter===v.at && j.at>=v.at && j.at<until && same(j.wakeScope,w.context) && same(j.wake,change.condition));
  const cancelled=events.filter(r=>r.work===ref && r.status==="cancelled");
  return watch.state==="cancelled" && cancelled.length===1 && cancelled[0].at===watch.finished &&
    replaced.length===1 && registered(replaced[0]) && cancelled[0].at<=replaced[0].at;
}

export function verifiedDecision(source:AuditSource,w:Work,v:Report,rows:Receipt[],until:number){
  const m=source.mandate;
  if(v.at>=until || v.work!==w.id || v.revision!==w.revision || w.state!=="done" || !w.finished ||
    w.finished>=until || !w.artifact || !v.snapshot || v.snapshot!==w.snapshot || v.withdrawn || v.scenario ||
    w.revisit || !["wait","hold"].includes(v.action) || !v.uses.length || v.uses.some(u=>!u.reason?.trim()) ||
    !v.claim?.trim() || !v.counter?.trim() || !v.invalidation?.trim() || !v.next?.reason?.trim() || v.next.kind==="none")return;
  const own=rows.filter(r=>r.work===w.id && r.at<until);
  const recorded=own.filter(r=>r.kind==="event" && r.status==="recorded" && r.ref===v.id && r.result===w.artifact);
  const last=own.findLast(r=>r.kind==="model" && r.at<=v.at && r.trigger!=="intake");
  if(recorded.length!==1 || !last || !Number.isSafeInteger(last.elapsedMs) || last.elapsedMs!<0 ||
    last.at+last.elapsedMs!>v.at || v.at>w.finished)return;
  const saved=source.original<Report>(w.artifact);
  const observation=source.original<Observation>(v.snapshot);
  if(saved.id!==v.id || saved.work!==w.id || saved.at!==v.at || saved.revision!==v.revision ||
    saved.snapshot!==v.snapshot || !same(saved.risk,v.risk) || observation.as_of*1000>v.at ||
    !same(saved.reviewWindow,v.reviewWindow) || !originalRisk(source,w,v,observation,own))return;
  const answer=originalAnswer(source,w,last);
  const fields=["action","counter","claim","invalidation","uses","assessments"] as const;
  if(!answer || !same(saved.next,v.next) || !verifiedNext(source,w,v,last,answer,until) || !fields.every(key=>same(saved[key],v[key]) && same(answer[key],v[key])))return;
  const children=m.work.filter(c=>c.parent===w.id && v.uses.some(u=>c.id===u.ref));
  if(children.some(c=>!c.artifact || c.revision!==w.revision || c.state!=="done" || !c.finished ||
    c.finished>v.at || !source.original(c.artifact)))return;
  const delivery=own.filter(r=>r.kind==="message" && r.ref===v.id);
  const silent=own.filter(r=>r.kind==="event" && r.ref===v.id && r.status==="silent").length;
  if(!(silent===1 && !delivery.length || !silent && deliveryStatus(delivery)==="sent"))return;
  const settled=marketProof(source,v,(until-1)/1000);
  const answered=m.questions.some(q=>q.answer===v.id && q.state==="answered" && !q.mergedInto &&
    q.at<=v.at && q.reason?.trim() && q.refs?.length && q.refs.every(ref=>v.uses.some(u=>u.ref===ref)));
  return {outcome:!settled?"pending":v.action==="wait"?"verified_wait":answered?"solved":"unresolved",
    settledAt:settled?v.outcome!.assessedAt:undefined,silent:!!silent,citations:v.uses.length,
    freshCounterexample:checkedRevision(source,v,observation,children),observation};
}
