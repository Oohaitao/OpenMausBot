// Pure invariants for this interrupted release. The caller authenticates the
// private record, supplies live files/processes and independently reads SQLite.
import { isDeepStrictEqual as same } from "node:util";
import type { Mandate } from "../shared/agency.ts";
import type { HostStop, Launch } from "./host-transfer.ts";
import { digest } from "../server/agency/mandate-db.ts";
import { verifiedCutover, type QuantEvidence } from "../server/agency/receipt-recovery.ts";

export const workers=["market","news","factor","signal"] as const;
export const services=["api",...workers,"host"] as const;
export const steps=[...services,"web"] as const;
export type Worker=typeof workers[number];
export type Service=typeof services[number];
export type Step=typeof steps[number];
export type Identity={pid:string;start:string;invocation:string;boot:string;failedJob?:string};
export type Files={python:string;host:string;web:string};
export type Move={step:"api"|"host";restore:boolean};
export type Layout={processes:Record<Service,Identity>;markers:Record<Step,string|null>;shared:string;files:Files;
  moving?:Move & {position:number}};
export type ResumeState={
  attempt:number;ready:Partial<Record<Service,Identity>>;web:boolean;
  moving?:Move;
  stopping?:HostStop;fallbackTarget?:string;
  hostStart?:Launch;
  hostRollback?:Launch & {failed:Identity};
  launch?:Launch & {key:"api"|Worker};
  apiStopping?:Pick<HostStop,"process"|"since">;
  apiRollback?:Pick<HostStop,"process"|"since">&{restore?:boolean;restart?:{after:number;job?:string}};
  apiFallback?:Identity;
  starting?:{worker:Worker;started:number;process:Identity;marking?:boolean};fallback?:Identity;terminal?:QuantEvidence;
};
export type Source={pid:string;active:string;committed:string;quant:QuantEvidence};
export const baseline="cb622683ba937208acff6f737040bc9d3379ab04";
export const clockPredecessor="267b0d889d5421ad6e14b807bc980c5ad0a6f7c1";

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

// A durable intent can span the final rename. The corresponding backup and
// complete file set are verified separately, including on the first resume.
export function switched(state:ResumeState,step:Step,markers:Layout["markers"],target:string){
  if(step==="web")return state.web;
  if(state.ready[step])return true;
  if(step==="host" && state.hostRollback)return !state.hostRollback.job && markers.host===target;
  if(step==="host")return !!state.hostStart && (!!state.hostStart.job || markers.host===target);
  if(step==="api" && state.apiRollback?.restore)return markers.api===target;
  if(step==="api")return state.launch?.key==="api" || !!state.apiStopping && markers.api===target;
  return state.starting?.worker===step && !!state.starting.marking && markers[step]===target;
}

export function incidentCounts(c:{version:number;receipts:number;addedEvents:number;events:number;originals:number;scans:number}){
  requireCheck(c.version===6571 && c.receipts===34 && c.addedEvents===31 && c.events===36 &&
    c.originals===7 && c.scans===1,"Unexpected incident watermark or evidence counts");
}

// Verify both sides of the cutover. Each ready process must be the exact
// invocation whose readiness was observed, including on the next --check.
export function nextStage(target:string,build:Files,original:Layout,state:ResumeState,current:Layout,retained:Files,
  predecessor?:string){
  const marks=original.markers;
  const initial=predecessor===undefined
    ? marks.api===baseline && marks.market===null && marks.news==="0d8f3a7779eab62ea38936bbbdf224b23d810e42"
    : predecessor===clockPredecessor && marks.api===predecessor && marks.market===predecessor && marks.news===predecessor;
  requireCheck(initial && marks.host===baseline && marks.web===baseline &&
    original.shared==="932f31a0aa6268a461eeed9eb9b6f377df46ab5d" && current.shared===original.shared &&
    marks.factor===null && marks.signal===null &&
    !Object.values(original.markers).includes(target) && target!==original.shared,"Unexpected baseline");
  requireCheck(Number.isSafeInteger(state.attempt) && state.attempt>=0 && typeof state.web==="boolean" &&
    Object.keys(state.ready).every(key=>services.some(s=>s===key)),"Invalid progress");
  let first:Step|undefined;
  for(const step of steps){
    const complete=step==="web"?state.web:!!state.ready[step];
    if(!complete)first??=step;
    const launching=state.launch?.key===step;
    requireCheck((!complete || !first) && current.markers[step]===(switched(state,step,current.markers,target)?target:original.markers[step]),
      "Unrecognized marker order");
    if(step==="web")continue;
    const before=original.processes[step],now=current.processes[step];
    const next=state.ready[step]??(launching && state.launch?.job?now:state.starting?.worker===step?state.starting.process:
      step==="host"?state.fallback:step==="api"?state.apiFallback:undefined);
    if(step==="api" && (state.apiRollback || now.failedJob)){
      const initial=state.apiStopping?.process??before,launch=state.launch;
      const firstProcess=state.apiRollback?.process??now;
      requireCheck(launching && launch?.job && /^[1-9]\d*$/.test(launch.job) && first==="api" && !complete &&
        !state.apiFallback && !state.starting && !state.stopping && Number.isSafeInteger(launch.after) &&
        launch.after>Number(initial.start) && (same(initial,before) || changed(before,initial)) &&
        (firstProcess.failedJob ? state.apiStopping && launch.after>state.apiStopping.since && firstProcess.pid==="0" &&
          firstProcess.failedJob===launch.job && firstProcess.boot===initial.boot && firstProcess.invocation!==initial.invocation &&
          (firstProcess.start==="0" || Number(firstProcess.start)>launch.after) :
          firstProcess.pid!=="0" && changed(initial,firstProcess) && Number(firstProcess.start)>launch.after),
        "Unverified API failure");
      if(!state.apiRollback)continue;
      const {process:failed,since,restore,restart}=state.apiRollback;
      requireCheck(Number.isSafeInteger(since) && since>Math.max(launch.after,Number(failed.start)) &&
        (!restart || typeof restore==="boolean" && Number.isSafeInteger(restart.after) && restart.after>since &&
          current.markers.api===(restore?original.markers.api:target)) &&
        (restart?.job ? /^[1-9]\d*$/.test(restart.job) && restart.job!==launch.job &&
          now.pid!=="0" && !now.failedJob && changed(failed,now) && Number(now.start)>restart.after :
          same({...failed,pid:"0"},now) || restore===undefined && !restart && same(failed,now)),
        "Unexpected API rollback identity");
      continue;
    }
    if(launching)requireCheck(state.launch && !state.starting && (!state.apiFallback ||
      step==="api" && state.apiStopping && !state.launch.job) && !state.fallback &&
      first===step && !complete && Number.isSafeInteger(state.launch.after) &&
      state.launch.after>Number(before.start) && (state.launch.job===undefined ?
        step==="api" && now.pid==="0" || same(before,now):
        /^[1-9]\d*$/.test(state.launch.job) && Number(now.start)>state.launch.after),"Invalid launch intent");
    if(step==="api" && state.apiStopping && !state.launch?.job){
      const prior=state.apiFallback??before,stop=state.apiStopping;
      requireCheck(first==="api" && !complete && same(stop.process,prior) && Number.isSafeInteger(stop.since) &&
        stop.since>Number(prior.start) && (!state.apiFallback || changed(before,prior)) &&
        (same(now,{...prior,pid:"0"}) || same(now,prior) && current.markers.api===original.markers.api),
        "Unexpected API stop");
      continue;
    }
    if(step==="host" && state.stopping){
      const prior=state.fallback??before,start=state.hostStart;
      requireCheck(first==="host" && !complete && !state.launch && !state.starting && state.terminal &&
        (!state.fallback || changed(before,prior)) && same(state.stopping.process,prior),
        "Unexpected host stop or service identity");
      if(start){
        requireCheck(Number.isSafeInteger(start.after) && start.after>state.stopping.since,"Invalid host launch time");
        const rollback=state.hostRollback,failed=rollback?.failed??now;
        if(rollback || now.failedJob){
          requireCheck(start.job && /^[1-9]\d*$/.test(start.job) && !start.process && failed.failedJob===start.job &&
            failed.pid==="0" && failed.boot===prior.boot && failed.invocation!==prior.invocation &&
            (failed.start==="0" || Number(failed.start)>start.after) && (!rollback || Number.isSafeInteger(rollback.after) &&
              rollback.after>Math.max(start.after,Number(failed.start))),"Unverified host failure");
          if(rollback?.job)requireCheck(/^[1-9]\d*$/.test(rollback.job) && rollback.job!==start.job &&
            !now.failedJob && now.pid!=="0" && changed(failed,now) && Number(now.start)>rollback.after &&
            (!rollback.process || same(rollback.process,now)),"Unverified legacy launch");
          else requireCheck(!rollback?.process && same(failed,now),"Failed host changed");
        }else requireCheck(start.job===undefined ? !start.process && same({...prior,pid:"0"},now) :
          /^[1-9]\d*$/.test(start.job) && now.pid!=="0" && changed(prior,now) && Number(now.start)>start.after &&
          (!start.process || same(start.process,now)),"Host launch identity changed");
      }else requireCheck(same(prior,now) || same({...prior,pid:"0"},now),"Unexpected host stop or service identity");
    }else requireCheck(next?changed(before,next) && same(next,now):same(before,now),"Service identity changed");
  }
  requireCheck(!state.launch || state.launch.key===first && (state.launch.key==="api" || workers.includes(state.launch.key) &&
    !!state.terminal),"Unexpected pending launch");
  if(state.launch?.process)requireCheck(state.launch.key==="api" && state.launch.job && state.apiStopping &&
    !state.apiRollback && !state.launch.process.failedJob && state.launch.process.pid!=="0" &&
    same(state.launch.process,current.processes.api),"Previously verified API invocation changed");
  requireCheck(!state.apiStopping || first==="api","Unexpected API stop intent");
  if(state.moving){
    const {step,restore}=state.moving;
    const change=current.moving,rollback=state.apiRollback;
    requireCheck(change && change.step===step && change.restore===restore && typeof restore==="boolean" &&
      Number.isSafeInteger(change.position) && change.position>=0 && first===step &&
      current.processes[step].pid==="0" && current.markers[step]===(restore?target:original.markers[step]) &&
      (step==="host" ? state.stopping && state.hostStart &&
        (restore ? state.hostRollback && !state.hostRollback.job : !state.hostStart.job && !state.hostRollback) :
        step==="api" && state.apiStopping && (rollback ? rollback.restore && !rollback.restart :
          !restore && !state.launch)),"Unverified file move");
  }else requireCheck(!current.moving,"Unexpected file move");
  requireCheck(!state.apiFallback || first==="api" && !state.launch?.job,"Unexpected API fallback");
  requireCheck(!state.starting || state.starting.worker===first && workers.includes(state.starting.worker) &&
    Number.isSafeInteger(state.starting.started) && state.starting.started>0,"Unrecognized worker transition");
  requireCheck(!state.fallback || first==="host","Unexpected host fallback");
  requireCheck(!state.hostStart || state.stopping,"Missing verified host transfer");
  requireCheck(!state.hostRollback || state.hostStart?.job,"Missing failed host launch");
  requireCheck((!state.terminal || !!state.ready.api) && ((!state.starting && !state.ready.market) || !!state.terminal),
    "Missing reconciliation checkpoint");
  for(const key of ["python","host","web"] as const){
    const complete=switched(state,key==="python"?"api":key,current.markers,target);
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
  requireCheck((state.ready.api || state.launch?.key==="api") && verifiedCutover(original,now) && (!state.terminal || same(state.terminal,now.quant)),
    "Unverified Quant change");
  return "resolved";
}

export const approvalDigest=(target:string,remote:string,build:Files,record:string,state:ResumeState,layout:Layout,ledger:string)=>
  digest(JSON.stringify({target,remote,build,record,state,layout,ledger}));
