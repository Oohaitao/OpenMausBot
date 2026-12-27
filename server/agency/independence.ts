import { createHash } from "node:crypto";
import type { Mandate, Work } from "../../shared/agency.ts";

export const proofHash=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function autonomous(w:Work){
  return !w.stage && !w.parent && !w.once && !w.revisit && !w.scenario && !w.manualRetry && !w.observationOnly &&
    !w.event.startsWith("attention:") && (w.trigger==="scan" || w.trigger==="signal" ||
      !w.trigger && !!w.wake && ["bar","price","condition","time"].includes(w.wake.kind));
}

export function taskIdentity(m:Mandate,w:Work){
  const profile=m.revisions.find(c=>c.version===w.revision)?.profile;
  const question=m.questions.find(q=>q.id===w.question);
  if(!autonomous(w) || !profile?.market || !profile.agent || !m.owner ||
    m.receipts.some(r=>r.work===w.id && (r.kind==="input" || r.action==="本人要求续做" || r.status==="attention")))return;
  const roots=new Set([w.question,w.topic,...w.anchors??[],...w.alsoTriggered?.flatMap(a=>[a.topic,a.question])??[]]
    .filter((id):id is string=>!!id));
  if(!roots.size || !question || question.mergedInto || !w.event || !w.task.trim())return;
  const clean=(s:string)=>s.toLowerCase().replace(/[\s\p{P}]+/gu,"");
  if(w.scanEvents?.length && !w.researchQuestion && question.text===w.task && w.task.startsWith("Identify the material question"))return;
  const query=clean(w.researchQuestion?.text||question.text||w.task);
  if(!query)return;
  const source=m.views.find(v=>v.id===w.original);
  return {scope:proofHash([m.owner,profile.agent,m.domain,profile.market.pool,w.revision]),work:w.id,
    roots:[...roots].sort().map(id=>proofHash([m.id,id])),question:proofHash(query),
    event:proofHash(w.event),started:w.at,origin:source?.work,topic:w.topic,mandate:m.id};
}

export type TaskIdentity=NonNullable<ReturnType<typeof taskIdentity>>;
export function independentTasks(a:TaskIdentity,b:TaskIdentity,frozen:number){
  return a.scope===b.scope && a.work!==b.work && a.event!==b.event && b.origin!==a.work &&
    a.question!==b.question && (!a.topic || a.topic!==b.topic) && !a.roots.some(id=>b.roots.includes(id)) &&
    a.started<=frozen && frozen<b.started;
}

type Trial={identity:TaskIdentity;input:string;start:number;end:number;at:number};
export function disjointTrials(trials:Trial[]){
  const ordered=trials.toSorted((a,b)=>a.identity.started-b.identity.started);
  return ordered.length>0 && ordered.every((b,i)=>b.start<b.end && b.input && b.identity.roots.length &&
    b.identity.started<=b.at && ordered.slice(0,i).every(a=>a.input!==b.input && a.end<=b.start &&
      independentTasks(a.identity,b.identity,a.at)));
}
