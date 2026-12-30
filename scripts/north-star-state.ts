// Pure invariants for this interrupted release. The caller authenticates the
// private record, supplies live files/processes and independently reads SQLite.
import { isDeepStrictEqual as same } from "node:util";
import type { Mandate } from "../shared/agency.ts";
import { digest } from "../server/agency/mandate-db.ts";
import { verifiedCutover, type QuantEvidence } from "../server/agency/receipt-recovery.ts";

export const workers=["market","news","factor","signal"] as const;
export const services=["api",...workers,"host"] as const;
export const steps=[...services,"web"] as const;
export type Worker=typeof workers[number];
export type Service=typeof services[number];
export type Step=typeof steps[number];
export type Identity={pid:string;start:string;invocation:string;boot:string};
export type Files={python:string;host:string;web:string};
export type Layout={processes:Record<Service,Identity>;markers:Record<Step,string|null>;shared:string;files:Files};
export type ResumeState={
  attempt:number;ready:Partial<Record<Service,Identity>>;web:boolean;
  starting?:{worker:Worker;started:number;process:Identity};fallback?:Identity;terminal?:QuantEvidence;
};
export type Source={pid:string;active:string;committed:string;quant:QuantEvidence};
export const baseline="cb622683ba937208acff6f737040bc9d3379ab04";

export class Refused extends Error {}
export function requireCheck(ok:unknown,message:string):asserts ok {if(!ok)throw new Refused(message);}

// A stable reservation slot makes a second mkdir for the same initial plan
// fail, even if the first attempt was interrupted before any process changed.
export const reservation=(plan:string)=>digest("north-star/first-attempt/"+plan).slice(0,32);

export function freshHeartbeat(started:number,observedAt:number,now:number){
  return Number.isSafeInteger(started) && started>=0 && Number.isSafeInteger(observedAt) &&
    observedAt>started && observedAt<=now;
}

// Allow new observations and the resolution of the original question. The
// interrupted scan, initial events and original question must stay linked.
export function scanIdentity(m:Mandate,work:string,count?:number){
  const candidates=m.work.filter(w=>w.id===work);
  const w=candidates[0];
  const questions=w && m.questions.filter(q=>q.id===w.question);
  const q=questions?.[0];
  const views=w && m.views.filter(v=>v.id===w.original);
  const view=views?.[0];
  const events=count??w?.scanEvents?.length;
  requireCheck(candidates.length===1 && w.trigger==="scan" && !w.parent && !w.stage && w.event.startsWith("scan:") &&
    questions?.length===1 && views?.length===1 && view && q && q.event===w.event && q.view===view.id &&
    q.text===w.task && view.revision===w.revision && events && events>0 && Number.isSafeInteger(events) &&
    w.scanEvents && w.scanEvents.length>=events,"Interrupted scan or question changed");
  return {work,events,proof:digest(JSON.stringify([w.event,w.revision,w.at,w.task,w.scanEvents.slice(0,events),
    q.id,q.at,q.event,q.view,q.text,view.id,view.work,view.revision]))};
}

function changed(from:Identity,to:Identity){
  return from.boot===to.boot && to.invocation!==from.invocation &&
    Number(to.start)>Number(from.start) && to.pid!==from.pid;
}

// Verify both sides of the cutover. Each ready process must be the exact
// invocation whose readiness was observed, including on the next --check.
export function nextStage(target:string,build:Files,original:Layout,state:ResumeState,current:Layout,retained:Files){
  requireCheck(original.markers.api===baseline && original.markers.host===baseline && original.markers.web===baseline &&
    original.markers.news==="0d8f3a7779eab62ea38936bbbdf224b23d810e42" &&
    original.shared==="932f31a0aa6268a461eeed9eb9b6f377df46ab5d" && current.shared===original.shared &&
    ["market","factor","signal"].every(s=>original.markers[s as Worker]===null) &&
    !Object.values(original.markers).includes(target) && target!==original.shared,"Unexpected baseline");
  requireCheck(Number.isSafeInteger(state.attempt) && state.attempt>=0 && typeof state.web==="boolean" &&
    Object.keys(state.ready).every(key=>services.some(s=>s===key)),"Invalid progress");
  let first:Step|undefined;
  for(const step of steps){
    const complete=step==="web"?state.web:!!state.ready[step];
    if(!complete)first??=step;
    requireCheck((!complete || !first) && current.markers[step]===(complete?target:original.markers[step]),
      "Unrecognized marker order");
    if(step==="web")continue;
    const before=original.processes[step],now=current.processes[step];
    const next=state.ready[step]??(state.starting?.worker===step?state.starting.process:step==="host"?state.fallback:undefined);
    requireCheck(next?changed(before,next) && same(next,now):same(before,now),"Service identity changed");
  }
  requireCheck(!state.starting || state.starting.worker===first && workers.includes(state.starting.worker) &&
    Number.isSafeInteger(state.starting.started) && state.starting.started>0,"Unrecognized worker transition");
  requireCheck(!state.fallback || first==="host","Unexpected host fallback");
  requireCheck((!state.terminal || !!state.ready.api) && ((!state.starting && !state.ready.market) || !!state.terminal),
    "Missing reconciliation checkpoint");
  for(const key of ["python","host","web"] as const){
    const complete=key==="python"?state.ready.api:key==="host"?state.ready.host:state.web;
    requireCheck(current.files[key]===(complete?build[key]:original.files[key]) &&
      retained[key]===(complete?original.files[key]:build[key]),"Installed or retained files changed");
  }
  return first??"verify";
}

// The source record always contains one actual, unresolved original order.
// Matching a later state by itself can never establish a valid transition.
export function resolved(original:Source,current:QuantEvidence){
  return !!original.quant.unknown && verifiedCutover(original,{...original,quant:current});
}

export function legacyProgress(original:Source,originalVersion:number,state:ResumeState,
  now:Source,version:number,added:number,transferVerified:boolean){
  requireCheck(original.quant.unknown && !state.ready.host && (!state.terminal || resolved(original,state.terminal)),
    "Original recovery context missing");
  if(state.fallback){
    requireCheck(state.terminal && same(state.terminal,now.quant) && now.pid===state.fallback.pid &&
      version>originalVersion && added===0 && transferVerified,"Unverified committed delta or new volatile work");
    return "committed";
  }
  requireCheck(version===originalVersion && now.pid===original.pid && added>0 &&
    now.active===original.active && now.committed===original.committed,"Legacy input changed");
  if(same(original.quant,now.quant)){
    requireCheck(!state.terminal,"Original resolution reverted");
    return "waiting";
  }
  requireCheck(state.ready.api && verifiedCutover(original,now) && (!state.terminal || same(state.terminal,now.quant)),
    "Unverified Quant change");
  return "resolved";
}

export const approvalDigest=(target:string,remote:string,build:Files,record:string,state:ResumeState,layout:Layout,ledger:string)=>
  digest(JSON.stringify({target,remote,build,record,state,layout,ledger}));
