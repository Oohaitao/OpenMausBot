// Freeze parameters and non-price provenance before any holdout request.
// This module has no path to a model call, to market values or to a business writer.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { binding, requireProof } from "./native.ts";
import { codeHash, revisionHash } from "./evidence.ts";
import { policy, sequence } from "./protocol.ts";
import { auditSource } from "../../../server/agency/audit-source.ts";
import { proofHash } from "../../../server/agency/independence.ts";

export const git=(...args:string[])=>execFileSync("git",args,{encoding:"utf8",timeout:30000}).trim();
export const sha=(data:Buffer|string)=>createHash("sha256").update(data).digest("hex");
export const dir=import.meta.dirname;
export const file=()=>{const p=process.env.OMB_L4_AUDIT_DB;requireProof(p,"missing ledger");return p;};
export const suite=()=>Object.fromEntries(readdirSync(dir).sort().filter(k=>/\.(py|ts)$/.test(k))
  .map(k=>[k,sha(readFileSync(join(dir,k)))]));
export const name=(id:string)=>{
  requireProof(/^round-[1-9][0-9]*$/.test(id),"bad round");
  return join(dir,id+".json");
};
export const sec=(iso:string)=>Date.parse(iso)/1000;
const historicalEnd=Date.parse("2026-12-31T12:00:00Z");

export function preflight(source:ReturnType<typeof auditSource>,closes:number[]){
  const m=source.mandate;
  const start=closes[0]-30*policy.width,end=closes.at(-1)!+policy.width;
  const overlap=m.views.filter(v=>v.at/1000<end && (v.reviewWindow?.until??0)>start);
  requireProof(!overlap.length && m.drills?.every(d=>d.cutoff<start) &&
    m.views[431].reviewWindow!.until<start && m.views[432].at>end*1000,"exposed settlement or drill");
  const targets=closes.flatMap(t=>[t,t+policy.width]);
  const signatures=targets.flatMap(t=>{
    const iso=new Date(t*1000).toISOString().slice(0,16);
    return [String(t),iso,iso.replace("T"," ")];
  });
  const calls=m.receipts.filter(r=>r.kind==="model" && r.at>start*1000 && r.at<historicalEnd);
  for(const r of calls){
    requireProof(r.input && !r.recallSuppressed,"uncheckable history");
    for(const h of [r.input,r.result])if(h){
      const data=JSON.stringify(source.original(h));
      requireProof(!signatures.some(k=>data.includes(k)),"target present in an earlier prompt or response");
    }
  }
  // One operational program read 250 bars. Check the exact query before
  // relying on its return interval. Never use its values or output as features.
  const scan=m.work.find(w=>w.stage==="program" && typeof w.inputs?.code==="string" &&
    sha(w.inputs.code)==="1a17bd78c6e1451297e69145eb7d706a4d973817a7f6a8d9fc052f55071b5147");
  requireProof(scan && start>1798479000 && end<1798551900-900,"overlapping historical output");
  return {lastDecision:432,nextDecision:433,exposedDrills:m.drills!.length,checkedCalls:calls.length,
    until:historicalEnd,history:proofHash(calls.map(c=>[c.input,c.result])),earlierOperationalQuery:sha(String(scan.inputs!.code))};
}

export function registration(id:string,closes:number[]){
  const db=file(),source=auditSource(db);
  const windows=closes.map((close,i)=>({window:id+"-"+(i+1),start:close-policy.width*30,close,cutoff:close+60,
    reveal:close+policy.width,reviewCutoff:close+policy.width+60}));
  return {id,registered:new Date().toISOString(),sourceCommit:git("rev-parse","HEAD"),
    route:binding(db,source).route,codeHash,revisionHash,policy,windows,order:sequence(windows),
    historicalCheck:preflight(source,closes),suite:suite()};
}
export type Registration=ReturnType<typeof registration>;
if(import.meta.main){
  const [id,...dates]=process.argv.slice(2);
  requireProof(dates.length===2 && dates.every(s=>/^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/.test(s)),"supply two UTC closes");
  const reg=registration(id,dates.map(sec));
  const text=JSON.stringify(reg,null,2)+"\n";
  writeFileSync(name(id),text,{flag:"wx",mode:0o600});
  console.log(reg.id,reg.registered,sha(text),reg.historicalCheck.checkedCalls);
}
