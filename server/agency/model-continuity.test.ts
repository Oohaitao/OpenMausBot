import { isDeepStrictEqual as same } from "node:util";
import { expect, it } from "vitest";
import { numberedDecision, type Bar, type Observation, type Report } from "../../shared/agency.ts";
import { auditSource, type AuditSource } from "./audit-source.ts";
import { ownerRequest, personalDecision } from "./continuity.ts";
import { originalAnswer, verifiedDecision } from "./cost-proof.ts";
import { marketProof } from "./feedback-audit.ts";
import { taskIdentity } from "./independence.ts";
import { digest } from "./mandate-db.ts";
import { compactFields } from "./packet.ts";
import { workAuthor } from "./records.ts";
import { packetSnapshot, type Turn } from "./review-evidence.ts";
import { ROLE_IDS } from "./role-bindings.ts";

// Original work and usage receipts only. Never start a host, recall into a new
// task, or put private text, personal references or identifiers in assertions.
const db=process.env.OMB_L4_AUDIT_DB;
const until=Date.parse("2026-12-31T06:23:00Z");
type Episode={ref:string;kind:string;source:string;text:string;version:string;confirmedAt:number;
  support?:{kind:string;receipts:string[]}};

function decision(source:AuditSource,n:number){
  const m=source.mandate,view=numberedDecision(m,n)!;
  const work=m.work.find(w=>w.id===view.work)!;
  const rows=m.receipts.filter(r=>r.work===work.id);
  const calls=rows.filter(r=>r.kind==="model" && r.trigger!=="intake");
  const turns=calls.map(row=>{
    const input=source.original<{model:string;messages:Turn[]}>(row.input!);
    return {row,input,packet:packetSnapshot(input.messages)};
  });
  const answer=originalAnswer(source,work,calls.at(-1)!)!;
  const saved=source.original<Report>(work.artifact!);
  expect(work.state==="done" && view.at<until && saved.id===view.id && saved.work===work.id &&
    !!answer && answer.claim===view.claim && saved.claim===view.claim && answer.action===view.action &&
    same(answer.uses,view.uses) && same(saved.uses,view.uses)).toBe(true);
  expect(rows.filter(r=>r.status==="recorded" && r.ref===view.id && r.result===work.artifact).length).toBe(1);
  return {work,view,rows,turns,answer,first:turns[0].packet,last:turns.at(-1)!.packet};
}

it.runIf(db)("keeps the author's two sourced corrections across a real change of model and driver",()=>{
  const source=auditSource(db!),m=source.mandate;
  const [review,owner,plan,prior,hit,scan]=[331,381,434,435,436,437].map(n=>decision(source,n));
  const identity=prior.first.identity!,bot=identity.botId;
  expect(bot===ROLE_IDS.investChief && !!identity.version).toBe(true);
  const lessons=hit.work.experienceRefs!.map(ref=>hit.first.shown[ref] as Episode);
  const correction=lessons.find(e=>e.kind==="correction")!,revision=lessons.find(e=>e.kind==="revision")!;
  const request=ownerRequest([m],bot,correction.source.slice(5));
  const change=personalDecision([m],bot,revision.source.slice(5));
  expect(!!ownerRequest([m],ROLE_IDS.intelSpecialist,correction.source.slice(5))).toBe(false);
  expect(!!personalDecision([m],ROLE_IDS.intelSpecialist,revision.source.slice(5))).toBe(false);
  expect(!!request && !!owner.answer.ownerCorrection && request.at===owner.work.at &&
    request.text.includes(owner.answer.ownerCorrection.quote) && owner.answer.ownerCorrection.lesson===correction.text).toBe(true);
  expect(change?.decision===review.view.id && change.review?.decision===numberedDecision(m,330)?.id &&
    change.review?.assessment.result==="refuted" && same(change.review.assessment,review.answer.assessments?.[0])).toBe(true);
  expect(marketProof(source,numberedDecision(m,330)!,Number(review.first.observedAt))).toBe(true);
  expect(review.rows.some(r=>r.status==="reflection_reviewed" && r.ref===revision.source &&
    r.result===change?.outcome?.evidence)).toBe(true);
  expect(revision.support?.kind==="counterexample" && !revision.support.receipts.length).toBe(true);
  for(const [episode,origin] of [[correction,owner],[revision,review]] as const){
    expect(digest(episode.text)===episode.version && episode.confirmedAt<plan.turns[0].row.at).toBe(true);
    expect(origin.rows.filter(r=>r.kind==="memory" && r.status==="committed" && r.ref===episode.ref).length).toBe(1);
  }

  const usage=source.usage(plan.turns[0].row.at,scan.work.finished!+1);
  const drivers=new Set<string>();
  const old=prior.turns.at(-1)!.row,newer=hit.turns[0].row;
  // The native driver confirms a pinned route. Its usage does not attest a cloud build.
  expect(!!old.actualModel && old.actualModel===old.model?.model && old.model.model!==newer.model?.model &&
    old.model.instanceId!==newer.model?.instanceId).toBe(true);
  for(const row of [plan,prior,hit,scan]){
    const current=row===hit || row===scan;
    expect(row.turns[0].input.messages.map(t=>t.role)).toEqual(["system","user"]);
    expect(!row.work.ownerAuthored && !row.rows.some(r=>r.kind==="input") && !row.first.researchQuestion).toBe(true);
    for(const {row:r,input,packet} of row.turns){
      const samples=usage.filter(u=>u.investment?.receipt===r.id);
      expect(samples.length).toBe(1);
      const u=samples[0];
      if("driverKind" in u && typeof u.driverKind==="string")drivers.add(u.driverKind);
      expect("botId" in u && u.botId===bot && "identityVersion" in u && u.identityVersion===identity.version).toBe(true);
      expect(r.status==="received" && !!r.result && r.agent===bot && r.identityVersion===identity.version &&
        same(packet.identity,identity) && input.model===(current?newer:old).model?.model && input.model===r.model?.model &&
        u.investment?.work===r.work && u.investment.mandate===m.id && u.model===input.model &&
        u.instanceId===r.model?.instanceId && u.actualModel===r.actualModel && u.outcome?.status==="ok" && u.input>0 && u.output>0 &&
        u.input===r.usage?.input && u.output===r.usage.output).toBe(true);
      expect(lessons.every(e=>same(packet.shown[e.ref],e))).toBe(true);
    }
    expect(lessons.every(e=>row.answer.uses.some(u=>u.ref===e.ref && u.use==="adopt" && u.reason.trim()))).toBe(true);
  }
  expect(drivers.size).toBe(2);
  const handover=hit.first.handover as {selected:string;sources:unknown[]};
  expect(handover.selected===newer.model?.model && same(handover.sources,
    [prior,plan].map(d=>({view:d.view.id,...workAuthor(m,d.work.id)})))).toBe(true);
  expect(hit.work.original===plan.view.id && !!hit.work.hit?.evidence && hit.work.question===prior.work.question &&
    hit.first.pending.some(q=>q.id===plan.work.question && "text" in q && q.text===plan.answer.topics[0].question) &&
    plan.answer.monitors.some(c=>same(c.condition,hit.work.wake)) && same(hit.first.shown.trigger,hit.work.hit)).toBe(true);
  expect(hit.rows.filter(r=>r.status==="triggered" && r.result===hit.work.hit?.evidence).length).toBe(1);
  expect(!!taskIdentity(m,scan.work) && scan.work.original===prior.view.id && scan.work.snapshot!==hit.work.snapshot &&
    scan.work.event!==hit.work.event && scan.answer.researchQuestion===scan.work.researchQuestion?.text).toBe(true);
  expect(verifiedDecision(source,scan.work,scan.view,scan.rows,until)?.outcome).toBe("verified_wait");
});

it.runIf(db)("uses the earlier counterexample to set a new three-part test on an independent news scan",()=>{
  const source=auditSource(db!),m=source.mandate;
  const {work,view,answer,first,last,rows}=decision(source,444);
  const prior=numberedDecision(m,443)!;
  const before=decision(source,435);
  expect(!!taskIdentity(m,work) && work.trigger==="scan" && work.scanEvents?.some(e=>e.kind==="news") &&
    !work.ownerAuthored && !first.researchQuestion && !first.privateCorrection && work.original===prior.id &&
    work.anchors?.includes(prior.subjects![0].questionId!) && same(first.identity,before.first.identity) &&
    !!answer.researchQuestion && answer.researchQuestion===work.researchQuestion?.text).toBe(true);
  const refs=work.experienceRefs!;
  expect(refs.length===2 && refs.every(ref=>!!first.shown[ref] && same(before.last.shown[ref],first.shown[ref]) &&
    same(first.shown[ref],last.shown[ref]) &&
    answer.uses.some(u=>u.ref===ref && u.use==="adopt" && u.reason.trim()))).toBe(true);
  const topic=m.topicHistory!.find(t=>t.work===work.id && t.id===prior.subjects![0].id)!;
  expect(topic.version===22 && topic.owner===first.identity?.botId &&
    answer.topics.some(t=>t.id===topic.id && t.question===topic.question && same(t.refs,topic.refs)) &&
    [...refs,"0.bars"].every(ref=>topic.refs.includes(ref))).toBe(true);
  expect(verifiedDecision(source,work,view,rows,until)?.outcome).toBe("verified_wait");
  const next=view.next,obs=source.original<Observation>(view.snapshot!);
  const bars=obs.instruments.find(i=>i.product.id===next.product)!.data.bars!;
  const shown=(last.shown["0.bars"] as {last:(Bar & {closedUTC:string})[]}).last;
  expect(shown.length>=21 && shown.every(({closedUTC,...b},i)=>
    !!closedUTC && same(b,bars[bars.length-shown.length+i]) && b.close_at<=b.available_at &&
    b.available_at<=obs.as_of && b.flow_available_at!<=obs.as_of)).toBe(true);
  const period=shown.filter(b=>b.close_at>=Date.parse("2026-12-31T01:15:00Z")/1000);
  expect(period.length).toBe(6);
  const low=Math.min(...period.map(b=>b.l));
  expect(next.kind==="condition" && next.interval===900 && next.rule?.metric==="close" && next.rule.window===1 &&
    next.rule.operator==="lt" && next.rule.threshold===low && period.every(b=>b.c>low)).toBe(true);
  expect(next.and?.map(r=>[r.metric,r.window,r.operator,r.threshold])).toEqual([
    ["volume_ratio",20,"gt",1],["taker_buy_ratio",1,"lt",0.45],
  ]);
  const scheduled=m.work.filter(w=>w.original===view.id && w.topic===topic.id && w.topicVersion===topic.version &&
    w.question===topic.questionId && same(w.wake,next));
  expect(scheduled.length).toBe(1);
  expect(m.receipts.some(r=>r.work===scheduled[0].id && r.status==="waiting" && r.at<until)).toBe(true);
});

it.runIf(db)("keeps the original watch when only selling pressure qualifies on a later scan",()=>{
  const source=auditSource(db!),m=source.mandate;
  const prior=decision(source,444),{work,view,answer,first,last,rows}=decision(source,448);
  const watch=m.work.find(w=>w.original===prior.view.id && same(w.wake,prior.view.next))!;
  expect(!!taskIdentity(m,work) && work.trigger==="scan" && !!watch.question && work.anchors?.includes(watch.question) &&
    first.pending.some(q=>q.id===watch.question) && same(first.identity,prior.first.identity)).toBe(true);
  expect(prior.work.experienceRefs!.every(ref=>!!first.shown[ref] && same(first.shown[ref],prior.last.shown[ref]) &&
    answer.uses.some(u=>u.ref===ref && u.use==="adopt" && u.reason.trim()))).toBe(true);

  // Rebuild the fields that reached the model, including the prior 20 bars.
  const child=m.work.find(w=>w.parent===work.id && w.stage==="fields" && w.inputs?.group==="bars")!;
  const fields=source.original<{rows:Bar[];snapshot:string;as_of:number}>(child.artifact!);
  const obs=source.original<Observation>(work.snapshot!);
  expect(fields.snapshot===obs.id && fields.as_of===obs.as_of && child.inputs?.product===watch.wake?.product &&
    answer.uses.some(u=>u.ref===child.id) && last.results.some(r=>r.ref===child.id && same(r.data,compactFields(fields)))).toBe(true);
  const bars=obs.instruments.find(i=>i.product.id===watch.wake?.product)!.data.bars!;
  expect(fields.rows.length>=21 && fields.rows.every((b,i)=>{
    const raw=bars.at(-1-i)!;
    return raw.close_at===b.close_at && raw.c===b.c && raw.v===b.v && raw.taker_buy_ratio===b.taker_buy_ratio &&
      raw.available_at<=obs.as_of && raw.flow_available_at!<=obs.as_of;
  })).toBe(true);
  const latest=fields.rows[0],mean=fields.rows.slice(1,21).reduce((sum,b)=>sum+b.v,0)/20;
  expect(latest.close_at*1000===Date.parse("2026-12-31T06:15:00Z") && latest.c>watch.wake!.rule!.threshold &&
    latest.v<mean && latest.taker_buy_ratio!<0.45).toBe(true);
  expect(answer.action==="wait" && answer.next.kind==="monitor" && answer.next.ref===watch.id &&
    same(view.next,{...watch.wake,reason:answer.next.reason})).toBe(true);
  expect(rows.filter(r=>r.status==="reused" && r.ref===watch.id).length).toBe(1);
  expect(m.work.some(w=>w.original===view.id && w.wake && w.at<until)).toBe(false);
});
