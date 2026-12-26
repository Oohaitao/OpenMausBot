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
  function usage(from:number,until:number){
    if(!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from>=until)throw new Error("Invalid UTC window");
    const rows:UsageSample[]=[];
    const month=new Date(from);
    month.setUTCDate(1);
    month.setUTCHours(0,0,0,0);
    while(month.getTime()<until){
      const name=month.toISOString().slice(0,7)+".jsonl";
      const lines=readFileSync(join(dirname(file),"..","usage",name),"utf8").split("\n");
      for(const line of lines){
        if(!line.includes(mandate.id))continue;
        const entry=JSON.parse(line) as UsageSample;
        if(entry.investment?.mandate!==mandate.id)continue;
        const at=entry.endedAt??entry.at;
        const time=typeof at==="number"?at:Date.parse(at);
        if(time>=from && time<until)rows.push(entry);
      }
      month.setUTCMonth(month.getUTCMonth()+1);
    }
    return rows;
  }
  return {version:head.version,mandate,original,usage};
}
export type AuditSource=ReturnType<typeof auditSource>;
