import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { digest, readCommittedMandate } from "./mandate-db.ts";

export function auditSource(file:string){
  const {head,mandate}=readCommittedMandate(file);
  function original<T>(hash:string):T {
    if(!/^[a-f0-9]{64}$/.test(hash))throw new Error("Invalid original reference");
    const raw=readFileSync(join(dirname(file),"objects",hash),"utf8");
    if(digest(raw)!==hash)throw new Error("Original digest mismatch");
    return JSON.parse(raw) as T;
  }
  return {version:head.version,mandate,original};
}
export type AuditSource=ReturnType<typeof auditSource>;
