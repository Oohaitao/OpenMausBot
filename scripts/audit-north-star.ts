// Compare two independent readers of the same committed window. Only counts,
// costs and verification states may leave this process.
import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { auditSource } from "../server/agency/audit-source.ts";
import { reconcileVerifier } from "../server/agency/agy-audit.ts";
import { readCommittedMandate } from "../server/agency/mandate-db.ts";

const base="/var/lib/openmausbot/.openmausbot/mandates";
const utc=(s:string)=>/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(s) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString()===s.replace(/(\d\d:\d\d:\d\d)Z$/,"$1.000Z")?Date.parse(s):NaN;

function run(){
  const args=process.argv.slice(2),[from,until]=args.map(utc);
  const file=process.env.OMB_L4_AUDIT_DB;
  if(args.length!==2 || !(from<until) || !file || until>Date.now()){
    console.error("Set OMB_L4_AUDIT_DB and use FROM_UTC_Z UNTIL_UTC_Z for a closed window.");
    process.exitCode=2;
    return;
  }
  const files=readdirSync(base).filter(f=>/^[a-f0-9-]{36}\.sqlite$/.test(f));
  if(files.length!==1 || file!==join(base,files[0]) || !lstatSync(file).isFile())throw Error();
  const source=auditSource(file),m=source.mandate;
  if(m.domain!=="investment" || !m.owner || file!==join(base,m.id+".sqlite"))throw Error();
  const overlapping=m.receipts.filter(r=>(r.kind==="model" || r.trigger==="scout") && r.at<until &&
    r.at+(r.elapsedMs??0)>=from);
  const month=new Date(overlapping.reduce((earliest,r)=>Math.min(earliest,r.at),from));
  month.setUTCDate(1);
  month.setUTCHours(0,0,0,0);
  const usage:string[]=[];
  while(month.getTime()<until){
    usage.push(join(dirname(base),"usage",month.toISOString().slice(0,7)+".jsonl"));
    month.setUTCMonth(month.getUTCMonth()+1);
  }
  function filesState(){
    return usage.map(path=>{
      const stat=lstatSync(path,{bigint:true});
      if(!stat.isFile())throw Error();
      return [stat.dev,stat.ino,stat.size,stat.ctimeNs];
    });
  }
  const before=filesState();
  const raw=execFileSync("/opt/openmausbot/quant/.venv/bin/python",["-B",
    join(import.meta.dirname,"../quant/scripts/verify_l4_evidence.py"),"--mandate-db",file,
    "--objects-dir",join(base,"objects"),...usage.flatMap(f=>["--usage-jsonl",f]),
    "--from-utc",args[0],"--until-utc",args[1]],{encoding:"utf8",timeout:120000,
    stdio:["ignore","pipe","pipe"],maxBuffer:32*1024*1024});
  const result=reconcileVerifier(source,JSON.parse(raw),from,until);
  const {head}=readCommittedMandate(file);
  if(head.id!==m.id || head.version!==source.version || !same(before,filesState()))throw Error();
  const {status,mismatches,unverified}=result.reconciliation;
  const {valid,invalid,missing,pitViolations}=result.runtime.proof;
  console.log(JSON.stringify({version:source.version,window:result.window,summary:result.summary,
    costs:result.costs,originals:{valid,invalid,missing,pitViolations},
    reconciliation:{status,mismatches,unverified},business:result.business},null,2));
  if(status==="mismatch" || !result.business.toolsMatch || !result.business.requestsMatch ||
    !result.business.assessmentsMatch || !result.business.problemSetMatch || !result.business.methodsMatch ||
    !result.business.programsMatch || !result.business.trialsMatch || !result.business.researchMatch || !result.business.comparisonsMatch)
    process.exitCode=1;
}
try{run();}catch{
  console.error("Read-only audit failed. Check the ledger, UTC window, usage files and verifier.");
  process.exitCode=1;
}
