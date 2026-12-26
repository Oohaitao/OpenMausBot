import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { UsageSample } from "./accounting.ts";
import { digest, readCommittedMandate } from "./mandate-db.ts";

export function auditSource(file:string){
  const {head,mandate}=readCommittedMandate(file);
  function original<T>(hash:string):T {
    if(!/^[a-f0-9]{64}$/.test(hash))throw new Error("Invalid original reference");
    const raw=readFileSync(join(dirname(file),"objects",hash),"utf8");
    if(digest(raw)!==hash)throw new Error("Original digest mismatch");
    return JSON.parse(raw) as T;
  }
  function usageWindow(from:number,until:number){
    if(!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from>=until)throw new Error("Invalid UTC window");
    const rows:UsageSample[]=[],boundary:UsageSample[]=[],missingMonths:string[]=[];
    const overlap=mandate.receipts.filter(r=>(r.kind==="model" || r.trigger==="scout") && r.at<until &&
      r.at+(r.elapsedMs??0)>=from);
    const ids=new Set(overlap.map(r=>r.id));
    let invalid=0;
    const month=new Date(overlap.reduce((start,r)=>Math.min(start,r.at),from));
    month.setUTCDate(1);
    month.setUTCHours(0,0,0,0);
    while(month.getTime()<until){
      const name=month.toISOString().slice(0,7)+".jsonl";
      month.setUTCMonth(month.getUTCMonth()+1);
      let lines:string[];
      try{
        lines=readFileSync(join(dirname(file),"..","usage",name),"utf8").split("\n");
      }catch(error){
        if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;
        missingMonths.push(name.slice(0,7));
        continue;
      }
      for(const line of lines){
        if(!line.includes(mandate.id))continue;
        let entry:UsageSample;
        try{entry=JSON.parse(line);}catch{invalid++;continue;}
        if(entry.investment?.mandate!==mandate.id)continue;
        const at=entry.endedAt??entry.at;
        const time=typeof at==="number"?at:Date.parse(at);
        if(!Number.isFinite(time))invalid++;
        else if(time>=from && time<until)rows.push(entry);
        // The host can close a receipt milliseconds after the provider finished the request.
        else if(ids.has(entry.investment.receipt))boundary.push(entry);
      }
    }
    return {rows,boundary,missingMonths,invalid};
  }
  function usage(from:number,until:number){
    const {rows,missingMonths,invalid}=usageWindow(from,until);
    if(missingMonths.length || invalid)throw new Error("Incomplete usage window");
    return rows;
  }
  return {version:head.version,mandate,original,usage,usageWindow};
}
export type AuditSource=ReturnType<typeof auditSource>;
