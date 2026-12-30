// The incident may leave the host stopped. Read health directly from the
// configured local Quant service, never via a host that is being replaced.
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { telegramStore } from "../server/telegram-store.ts";
import { freshHeartbeat, requireCheck, type Identity, type Worker } from "./north-star-state.ts";

type Observation={id:string;heartbeat?:string;status?:string;observedAt:number;counters?:Record<string,unknown>};
export function legacyOutboxSafe(rows:readonly {status:unknown}[]){
  return rows.every(r=>r && (r.status==="sent" || r.status==="unknown" || r.status==="failed"));
}

export function requireLegacyOutboxSafe(){
  const dir="/var/lib/openmausbot/.openmausbot";
  const file=dir+"/telegram.json.enc";
  const before=lstatSync(file,{bigint:true});
  requireCheck(before.isFile() && before.nlink===1n && lstatSync(dir+"/telegram-key").isFile(),"Invalid outbox");
  const accounts=telegramStore(dir).load();
  const after=lstatSync(file,{bigint:true});
  requireCheck(accounts.length && before.ino===after.ino && before.ctimeNs===after.ctimeNs &&
    accounts.every(a=>legacyOutboxSafe(a.deliveries)),"Unsafe legacy sender queue");
}
const nonnegative=(v:unknown)=>Number.isSafeInteger(v) && Number(v)>=0;
export function compatibleRoute(status:number,allow:string|null){
  return status===405 && !!allow?.split(",").some(method=>method.trim()==="POST");
}
export function healthyStores(rows:readonly Pick<Observation,"id"|"status">[]){
  return ["postgres","clickhouse","redis"].every(id=>{
    const matches=rows.filter(r=>r?.id===id);
    return matches.length===1 && matches[0].status==="available";
  });
}
export function healthyWorker(worker:Worker,rows:Observation[],start:number,now:number){
  const id=worker==="market"?"worker":worker+"Worker";
  const selected=rows.filter(r=>r.id===id),row=selected[0];
  if(selected.length!==1 || row.heartbeat!=="fresh" || row.status!=="available" ||
    !freshHeartbeat(start,row.observedAt,now))return false;
  const counts=row.counters??{};
  for(const key of ["failed_sources","failed_steps","failures","failed_families","incomplete_families"])
    if(key in counts && counts[key]!==0)return false;
  // Both producers are assigned here. Old heartbeats can have a valid clock
  // but lack the counters needed to tell a successful pass from missing data.
  if(worker==="news")return nonnegative(counts.sources) && Number(counts.sources)>0 &&
    counts.failed_steps===0 && counts.failed_sources===0;
  if(worker==="factor")return nonnegative(counts.processed) && counts.failures===0 && counts.incomplete_families===0;
  return true;
}

async function health(){
  const fd=openSync("/etc/openmausbot/quant-bot.env",constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  let token:string;
  try{
    const stat=fstatSync(fd);
    requireCheck(stat.isFile() && stat.uid===0 && stat.nlink===1 && stat.size<=65536,"Unexpected Quant configuration");
    const env=parseEnv(readFileSync(fd,"utf8"));
    token=env.QUANT_ENGINE_TOKEN?.trim()??"";
    requireCheck(env.QUANT_ENGINE_URL?.replace(/\/$/,"")==="http://127.0.0.1:8165" && token,"Quant is not bound to the expected local API");
  }finally{closeSync(fd);}
  const response=await fetch("http://127.0.0.1:8165/health/services",{
    signal:AbortSignal.timeout(7500),cache:"no-store",redirect:"error",headers:{authorization:"Bearer "+token}});
  if(!response.ok)return [];
  const data=await response.json() as {status:string;services:Observation[]};
  return data.status==="available" && Array.isArray(data.services)?data.services:[];
}
export async function workerReady(worker:Worker,start=0){
  const rows=await health();
  return healthyStores(rows) && healthyWorker(worker,rows,start,Math.trunc(Date.now()/1000));
}
export async function apiHealth(){
  return healthyStores(await health());
}

// Only PID 1's UNIT_STARTED records on this boot qualify. A later independent
// restart must never get adopted as the result of a timed-out command.
type Start={_BOOT_ID:string;INVOCATION_ID:string;__MONOTONIC_TIMESTAMP:string;JOB_ID?:string;JOB_TYPE?:string;JOB_RESULT?:string};
export function checkLaunch(after:number,before:Identity,active:Identity,entries:Start[],job?:string,until?:number){
  const since=entries.filter(r=>Number(r.__MONOTONIC_TIMESTAMP)>after &&
    (until===undefined || Number(r.__MONOTONIC_TIMESTAMP)<until));
  requireCheck((until===undefined || Number.isSafeInteger(until) && until>Number(active.start) &&
    !entries.some(r=>Number(r.__MONOTONIC_TIMESTAMP)===until)) &&
    Number.isSafeInteger(after) && after>Number(before.start) && Number(active.start)>after &&
    active.pid!=="0" && !active.failedJob &&
    active.boot===before.boot && before.invocation!==active.invocation && before.pid!==active.pid &&
    since.length===1 && since[0]._BOOT_ID===active.boot.replaceAll("-","") && since[0].INVOCATION_ID===active.invocation &&
    (job===undefined || /^[1-9]\d*$/.test(job) && since[0].JOB_ID===job && since[0].JOB_TYPE==="start" && since[0].JOB_RESULT==="done") &&
    Number(since[0].__MONOTONIC_TIMESTAMP)>=Number(active.start),"Unverified systemd launch");
}
export function verifyLaunch(unit:string,after:number,before:Identity,active:Identity,job?:string,until?:number){
  const rows=execFileSync("/usr/bin/journalctl",["--boot","--quiet","--no-pager","-n","3","_PID=1","UNIT="+unit,
    "MESSAGE_ID=39f53479d3a045ac8e11786248231fbf","--output=json","--output-fields=INVOCATION_ID,__MONOTONIC_TIMESTAMP,JOB_ID,JOB_TYPE,JOB_RESULT"],
    {encoding:"utf8",timeout:15000,stdio:["ignore","pipe","pipe"]}).trim();
  checkLaunch(after,before,active,rows?rows.split("\n").map(line=>JSON.parse(line) as Start):[],job,until);
}
export function launchJob(result:{type:string;data:unknown[]}){
  const path=result.data?.[0];
  const job=typeof path==="string" && /^\/org\/freedesktop\/systemd1\/job\/([1-9]\d*)$/.exec(path)?.[1];
  requireCheck(result.type==="o" && result.data.length===1 && job,"Invalid systemd launch response");
  return job;
}
export function queueLaunch(unit:string,restart:boolean){
  requireCheck(process.getuid?.()===0 && (restart?/^openmausbot-quant-worker@(market|news|factor|signal)\.service$/.test(unit):
    unit==="openmausbot.service" || unit==="openmausbot-quant-api.service"),"Unknown service launch");
  // The native manager returns its job path before the worker's graceful stop.
  // Use fail mode so that no unrelated operation is replaced or cancelled.
  return launchJob(JSON.parse(execFileSync("/usr/bin/busctl",["--system","--json=short","--no-pager",
    "--allow-interactive-authorization=no","call","org.freedesktop.systemd1","/org/freedesktop/systemd1",
    "org.freedesktop.systemd1.Manager",restart?"RestartUnit":"StartUnit","ss",unit,"fail"],
    {encoding:"utf8",timeout:30000,stdio:["ignore","pipe","pipe"]})));
}
