import { isDeepStrictEqual as same } from "node:util";
import type { Execution, Receipt } from "../../shared/agency.ts";
import type { AuditSource } from "./audit-source.ts";
import { noticeKey } from "./delivery-proof.ts";
import { priorDispatch } from "./live.ts";

export function groupBy<T,K>(list:T[],key:(item:T)=>K){
  const groups=new Map<K,T[]>();
  for(const item of list){
    const id=key(item);
    const values=groups.get(id)??[];
    values.push(item);
    groups.set(id,values);
  }
  return groups;
}

const measured=(n:unknown):n is number=>typeof n==="number" && Number.isSafeInteger(n) && n>=0;
const dispatched=(r:Receipt)=>r.action==="实盘派单";
const passive=(r:Receipt)=>r.action==="交易所回执";
const local=(r:Receipt)=>["read","reused","projected"].includes(r.status);
const binding=(r:Receipt)=>JSON.stringify([r.work,r.status,r.result]);
const single=<T>(rows:T[]|undefined)=>rows?.length===1?rows[0]:undefined;

// Keep v1 tool_receipts intact. Only a pending dispatch and the corresponding
// event can describe the same external effect. Neither proves notification.
export function auditBusinessTools(source:AuditSource,from:number,until:number){
  const {mandate:m,original}=source;
  const rows=m.receipts.filter(r=>{
    if(r.kind!=="tool")return false;
    const started=(r as Receipt & {startedAtMs?:number}).startedAtMs??r.at;
    const end=started+(measured(r.elapsedMs)?r.elapsedMs:0);
    return from<=end && end<until;
  });
  const ids=groupBy(m.receipts,r=>r.id);
  const works=groupBy(m.work,w=>w.id),views=groupBy(m.views,v=>v.work);
  const events=m.views.flatMap(v=>v.executions?.map(e=>({v,e}))??[]);
  const byEvent=groupBy(events,({e})=>noticeKey(m.owner!,e.event));
  const notices=groupBy(rows.filter(passive),r=>r.ref);
  const accepted:Receipt[]=[],attempts:Receipt[]=[];
  let active=0,received=0,opens=0,dispatches=0,tripped=0,reconciled=0,rejected=0,failures=0,unverified=0;
  let measuredMs=0,timed=0;
  for(const r of rows){
    const w=single(works.get(r.work)),v=single(views.get(r.work));
    const invalid=!w || !r.id || ids.get(r.id)?.length!==1 || !measured(r.at) || w.at>r.at ||
      r.elapsedMs!=null && !measured(r.elapsedMs);
    if(passive(r)){
      received++;
      const event=r.ref && single(byEvent.get(r.ref));
      const pool=m.revisions.find(rev=>rev.version===w?.revision)?.profile.market?.pool;
      if(invalid || !m.owner || !event || !pool || !v || !w || event.v!==v || v.revision!==w.revision ||
        !measured(event.e.event) || !event.e.event || !measured(event.e.at) || event.e.at>r.at ||
        r.input || !r.result || notices.get(r.ref)?.length!==1 || event.e.result.status!==r.status ||
        event.e.result.pool!=null && event.e.result.pool!==pool){unverified++;continue;}
      try{
        if(!same(original<Execution>(r.result),event.e.result)){unverified++;continue;}
      }catch{unverified++;continue;}
      accepted.push(r);
      if(r.status==="TRIPPED")tripped++;
      if(r.status==="RECONCILED")reconciled++;
      continue;
    }
    if(local(r) && !dispatched(r)){
      opens++;
      if(invalid)unverified++;
      continue;
    }
    active++;
    if(measured(r.elapsedMs)){timed++;measuredMs+=r.elapsedMs;}
    if(dispatched(r)){
      dispatches++;
      const result=!invalid && w && v && priorDispatch(m,w,{read:original},v)?.execution;
      if(!result || !r.result || result.status==="PENDING" || !same(result,v?.execution) ||
        ["DISPATCH_UNKNOWN","PAUSE_UNCONFIRMED"].includes(result.reason??""))unverified++;
      else if(result.status==="EXECUTED")attempts.push(r);
      else if(result.status==="REJECTED")rejected++;
      else unverified++;
    }else if(invalid || ["unknown","requested"].includes(r.status))unverified++;
    else if(r.status==="rejected")rejected++;
    else if(!["returned","received","done","restored","reconciled"].includes(r.status))failures++;
  }
  const byResult=groupBy(accepted,binding);
  const confirmed=attempts.filter(r=>{
    const event=single(byResult.get(binding(r)));
    return event && event.at>=r.at;
  }).length;
  unverified+=attempts.length-confirmed;
  return {receipts:rows.length,active,passive:received,local:opens,dispatches,confirmed,tripped,reconciled,
    rejected,failures,unverified,measured:timed,measuredMs,unmeasured:active-timed,
    totalMs:active===timed && !unverified?measuredMs:null};
}

export type BusinessTools=ReturnType<typeof auditBusinessTools>;
