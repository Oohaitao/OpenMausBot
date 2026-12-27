import type {DrillReceipt, ManualDrill} from "../../shared/agency.ts";
import type {Job, Judgment} from "./reasoning.ts";
import {textTokens} from "../drivers/chat-context-room.ts";
import {reserveTaskRecall,type RecallBudget} from "../tool-usage-learning.ts";
import {proofHash} from "./independence.ts";

type Fields=Extract<Job,{kind:"fields"}>;
type Lookup=Omit<Fields,"product">;
type BarRow={close_at:number;available_at:number};

export function auditProjection(run:ManualDrill,job:Fields,ref:string,result:Record<string,unknown>,interval:number){
  if(job.group!=="bars" || job.aggregate!=="rows" || job.start!=null || job.end!=null || job.availableAfter!=null ||
    job.offset || job.name || job.provider || job.venue || job.source || job.sourceMode==="later" ||
    result.status!=="AVAILABLE" || result.as_of!==run.cutoff || result.interval!==interval ||
    result.group!==job.group || result.aggregate!==job.aggregate || (result.product as {id:string})?.id!==job.product ||
    !Array.isArray(result.rows) || !result.rows.length || result.rows.length!==job.limit ||
    proofHash(job.fields)!==proofHash(result.fields))return;
  const source=proofHash({ref,...result});
  const read=run.receipts.find(t=>t.ref===ref && t.name==="fields" && t.kind==="read");
  if(!read || read.status!=="AVAILABLE" || read.publicResult!==source || read.result!==source)return;
  const rows=(result.rows as BarRow[]).toSorted((a,b)=>a.close_at-b.close_at);
  if(rows.some((row,i)=>!Number.isSafeInteger(row.close_at) || !Number.isSafeInteger(row.available_at) ||
    row.close_at>row.available_at || row.available_at>run.cutoff ||
    i>0 && row.close_at!==rows[i-1].close_at+interval))return;
  const {product,...query}=job;
  return {query,product,source,ref,start:rows[0].close_at-interval,end:rows.at(-1)!.close_at,count:rows.length};
}

export function recognizeLookup(job:Fields,prior:Lookup){
  const shape=(q:Lookup)=>[q.group,q.fields.toSorted(),q.order,q.limit,q.aggregate,q.offset,q.start,q.end,
    q.availableAfter,q.name,q.provider,q.venue];
  return proofHash(shape(job))===proofHash(shape(prior));
}

export function rejectsExecution(uses:Judgment["uses"],memory:Set<string>,executed:Set<string>){
  return executed.size>0 && uses.some(u=>u.use==="reject" && (executed.has(u.ref) || memory.has(u.ref)));
}

export function consumeDenial(run:Pick<ManualDrill,"effect"|"effectUses">,allowed:boolean){
  if(!allowed || run.effect!=="deny_memory_read" || run.effectUses)return false;
  run.effectUses=1;
  return true;
}

export function chargeLookup(run:ManualDrill){
  let budget:RecallBudget|undefined;
  return (value:unknown)=>{
    const cost=textTokens(JSON.stringify(value));
    const reservation=reserveTaskRecall(run.createdAt,cost,()=>budget,state=>{budget=state;});
    const accept=cost<=reservation.tokens && budget!.used<=Math.floor(budget!.ceiling/4);
    reservation.settle(accept?cost:0);
    return accept;
  };
}

export function recordLookup(receipt:DrillReceipt,version:string,mode:"search"|"read"|"applied"|"repeated"){
  receipt.lookup={mode,version};
}
