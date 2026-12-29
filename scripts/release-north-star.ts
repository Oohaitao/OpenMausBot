// One-time Home-Intel transition. No service or data mutations in --check.
// A deployment consumes the exact local build and live snapshot inspected
// earlier. No scripts from git, environment files or user-supplied hooks run.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { inspectRecovery } from "./mandate-recovery.ts";
import { verifiedCutover } from "../server/agency/receipt-recovery.ts";
import { readCommittedMandate } from "../server/agency/mandate-db.ts";

const root="/agent/OpenMausBot",host=join(root,"native/release"),quant="/opt/openmausbot/quant";
const api="openmausbot-quant-api.service",news="openmausbot-quant-worker@news.service",server="openmausbot.service";
const factor="openmausbot-quant-worker@factor.service",signal="openmausbot-quant-worker@signal.service";
const units=[api,news,server,factor,signal];
const modules=["investment/api.py","investment/authorization.py","investment/execution.py","investment/live_ledger.py",
  "investment/facts.py","investment/risk.py","services/service_health.py","services/news_collection.py","news_worker.py",
  "services/canonical_market/repository.py","services/factor_market_evidence.py","services/factor_materialization.py",
  "factor_worker.py","services/signal_rules.py","services/market_context.py"];
const apiMarker=".deployed-api-git-sha",newsMarker=".deployed-news-git-sha",hostMarker=".deployed-git-sha",webMarker=".deployed-web-git-sha";
const factorMarker=".deployed-factor-git-sha",signalMarker=".deployed-signal-git-sha";
const hash=(value:string|Buffer)=>createHash("sha256").update(value).digest("hex");
const sha=/^[a-f0-9]{40}$/;
class Refused extends Error {}
function requireCheck(ok:unknown,message:string):asserts ok {if(!ok)throw new Refused(message);}
function system(unit:string,...args:string[]){
  return execFileSync("/usr/bin/systemctl",["--no-ask-password",...args,unit],
    {encoding:"utf8",timeout:100000,stdio:["ignore","pipe","pipe"]}).trim();
}
function running(unit:string){
  const data=Object.fromEntries(system(unit,"show","-p","MainPID","-p","WorkingDirectory","-p","ActiveState")
    .split("\n").map(x=>x.split("=")));
  requireCheck(data.ActiveState==="active" && Number(data.MainPID)>0 &&
    data.WorkingDirectory===(unit===server?host:quant),"Unexpected service state");
  return data.MainPID;
}
function directory(path:string){
  requireCheck(realpathSync(path)===path && lstatSync(path).isDirectory(),"Invalid directory");
  return path;
}
function bytes(path:string){
  directory(dirname(path));
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=fstatSync(fd);
    requireCheck(stat.isFile() && stat.nlink===1 && stat.size<=64*1024*1024,"Invalid release file");
    const data=readFileSync(fd),after=fstatSync(fd);
    requireCheck(stat.size===data.length && stat.ctimeMs===after.ctimeMs && stat.mtimeMs===after.mtimeMs,
      "Release source changed");
    return data;
  }finally{closeSync(fd);}
}
function tree(path:string,prefix="",files=new Map<string,Buffer>()){
  for(const name of readdirSync(directory(path)).sort()){
    const item=join(path,name),key=prefix+name;
    if(lstatSync(item).isDirectory())tree(item,key+"/",files);
    else files.set(key,bytes(item));
  }
  return files;
}
const fingerprint=(files:Map<string,Buffer>)=>hash(JSON.stringify([...files].map(([name,data])=>[name,hash(data)])));
function marker(path:string){
  const version=bytes(path).toString().trim();
  requireCheck(sha.test(version),"Invalid release marker");
  return version;
}
function save(path:string,body:Buffer){
  const fd=openSync(path,"wx",0o600);
  try{writeFileSync(fd,body);fsyncSync(fd);}finally{closeSync(fd);}
  requireCheck(bytes(path).equals(body),"Staged file mismatch");
}
function syncDirectory(path:string){
  const fd=openSync(directory(path),"r");
  try{fsyncSync(fd);}finally{closeSync(fd);}
}
function stageDir(base:string){
  const dir=mkdtempSync(join(directory(base),".north-star-"));
  requireCheck(!(lstatSync(dir).mode&0o077),"Staging is not private");
  return dir;
}
function stageTree(folder:string,files:Map<string,Buffer>){
  mkdirSync(folder,{mode:0o700});
  for(const [name,body] of files){
    const path=join(folder,name);
    mkdirSync(dirname(path),{mode:0o700,recursive:true});
    save(path,body);
  }
  requireCheck(fingerprint(tree(folder))===fingerprint(files),"Staged directory mismatch");
  syncDirectory(folder);
}
function replace(base:string,stage:string,names:string[]){
  const changed:string[]=[];
  function restore(){
    for(const name of changed.reverse()){
      renameSync(join(base,name),join(stage,"rejected-"+name));
      renameSync(join(stage,"prior-"+name),join(base,name));
      syncDirectory(base);
    }
  }
  try{
    for(const name of names){
      const path=join(base,name),prior=join(stage,"prior-"+name);
      renameSync(path,prior);
      try{renameSync(join(stage,name),path);}catch(error){renameSync(prior,path);throw error;}
      changed.push(name);
      syncDirectory(base);
    }
  }catch(error){restore();throw error;}
  return restore;
}
async function until(check:()=>Promise<boolean>,reason:string,seconds=60){
  const end=Date.now()+seconds*1000;
  do{
    try{if(await check())return;}catch{/* process starting */}
    await delay(1000);
  }while(Date.now()<end);
  throw new Refused(reason);
}
const local=(url:string)=>fetch(url,{signal:AbortSignal.timeout(4500),cache:"no-store",redirect:"error"});
async function github(){
  const res=await fetch("https://api.github.com/repos/Oohaitao/OpenMausBot/commits/main",{
    headers:{accept:"application/vnd.github.sha","user-agent":"OpenMausBot-release-check"},
    redirect:"error",cache:"no-store",signal:AbortSignal.timeout(12000)})
    .catch(()=>{throw new Refused("GitHub could not be reached. No unverified release is allowed.");});
  const commit=(await res.text()).trim();
  requireCheck(res.ok && sha.test(commit),"GitHub main cannot be verified");
  return commit;
}
async function run(){
  const [action,target,expected,...rest]=process.argv.slice(2);
  const apply=action==="--deploy";
  requireCheck(sha.test(target) && !rest.length && (apply?/^[a-f0-9]{64}$/.test(expected):
    action==="--check" && expected===undefined),"Use --check SHA or --deploy SHA DIGEST");
  if(apply)requireCheck(process.getuid?.()===0,"Authenticated administrator console required");
  const remote=await github();
  if(apply)requireCheck(remote===target,"GitHub main does not match release");
  const pids=units.map(running);
  const previous=[marker(join(quant,apiMarker)),marker(join(quant,newsMarker)),
    marker(join(host,hostMarker)),marker(join(host,webMarker)),marker(join(quant,hostMarker))];
  const freshMarkers=()=>[factorMarker,signalMarker].every(file=>!lstatSync(join(quant,file),{throwIfNoEntry:false}));
  requireCheck(freshMarkers() && previous[0]===previous[2] && previous[2]===previous[3] && previous.every(v=>v!==target),
    "Unexpected baseline or partially installed release");
  const before=await inspectRecovery(apply,true);
  requireCheck(before.pid===pids[2] && before.counts.added && before.counts.scans===1,"Expected interrupted scan");
  const python=new Map(modules.map(name=>[name,bytes(join(root,"quant",name))]));
  const oldPython=new Map(modules.map(name=>[name,bytes(join(quant,name))]));
  const bundle=tree(join(root,"dist-server")),web=tree(join(root,"dist"));
  requireCheck(bundle.has("server-launcher.js") && bundle.get("index.js")?.includes("live-reconcile") &&
    web.has("index.html") && [...web].some(([k,b])=>k.startsWith("assets/TradeShell-") && k.endsWith(".js") && b.includes("/timeline")) &&
    python.get("investment/execution.py")?.includes("/papi/v1/um/algo/algoOrder"),"Build incomplete");
  const manifest={target,pids,previous,recovery:before.plan,python:fingerprint(python),priorPython:fingerprint(oldPython),
    host:fingerprint(bundle),web:fingerprint(web),priorHost:fingerprint(tree(join(host,"dist-server"))),
    priorWeb:fingerprint(tree(join(host,"dist")))};
  const plan=hash(JSON.stringify(manifest));
  console.log(JSON.stringify({target,remote,published:remote===target,plan,files:[python.size,bundle.size,web.size],
    version:before.head.version,receipts:before.counts.added,queryRepair:!!before.quant.unknown}));
  if(!apply)return;
  requireCheck(expected===plan,"Live evidence or build changed");
  process.umask(0o077);
  const q=stageDir(quant),h=stageDir(host),version=Buffer.from(target+"\n");
  console.log(JSON.stringify({retained:[q,h]}));
  save(join(h,"manifest.json"),Buffer.from(JSON.stringify(manifest)));
  for(const [name,content] of python){
    const original=bytes(join(quant,name));
    requireCheck(original.equals(oldPython.get(name)!),"Quant source changed");
    for(const prefix of ["","prior-","rejected-"])mkdirSync(dirname(join(q,prefix+name)),{recursive:true,mode:0o700});
    save(join(q,name),content);
  }
  for(const file of [apiMarker,newsMarker])save(join(q,file),version);
  for(const file of [hostMarker,webMarker])save(join(h,file),version);
  stageTree(join(h,"dist-server"),bundle);
  stageTree(join(h,"dist"),web);
  syncDirectory(q);syncDirectory(h);
  requireCheck((await inspectRecovery(true,true)).plan===before.plan && units.every((u,i)=>running(u)===pids[i]) &&
    freshMarkers() && marker(join(quant,hostMarker))===previous[4] &&
    [...oldPython].every(([name,data])=>data.equals(bytes(join(quant,name)))) &&
    fingerprint(tree(join(host,"dist-server")))===manifest.priorHost && fingerprint(tree(join(host,"dist")))===manifest.priorWeb &&
    await github()===target,
    "Run state changed before switch");
  system(api,"stop");
  let restoreApi:(()=>void)|undefined;
  try{
    restoreApi=replace(quant,q,[...modules,apiMarker]);
    system(api,"start");
    await until(async()=>{
      if(running(api)===pids[0])return false;
      // Unauthenticated probe: FastAPI resolves a known POST-only route before rejecting GET.
      const result=await local("http://127.0.0.1:8165/investment/live-notices");
      return result.status===405 && (result.headers.get("allow")??"").includes("POST");
    },"Quant API failed readiness",35);
  }catch(error){
    system(api,"stop");
    restoreApi?.();
    system(api,"start");
    throw error;
  }
  // Keep the compatibility API in service once it can have emitted new events.
  // Never roll the active host back to an old sender with an old ACK protocol.
  console.log("Quant API ready. Waiting for the original sweep.");
  if(before.quant.unknown)await until(async()=>{
    const now=await inspectRecovery(true,true);
    return !now.quant.unknown && verifiedCutover(before,now);
  },"Quant reconciliation still outstanding. Host left running.",120);
  const next=await inspectRecovery(true);
  requireCheck(verifiedCutover(before,next),"Unexpected account or evidence change. Host left running.");
  const ready=new Map([[api,running(api)]]);
  for(const [unit,id,file] of [[news,"newsWorker",newsMarker],[factor,"factorWorker",factorMarker],
      [signal,"signalWorker",signalMarker]]){
    const prior=pids[units.indexOf(unit)];
    requireCheck(running(unit)===prior,id+" process changed");
    const start=Math.trunc(Date.now()/1000);
    system(unit,"restart");
    await until(async()=>running(unit)!==prior,id+" did not restart");
    const pid=running(unit);
    await until(async()=>{
      const response=await local("http://127.0.0.1:8799/api/quant/settings/services");
      if(!response.ok)return false;
      const {workers}=await response.json() as {workers:{id:string;heartbeat:string;observedAt:number;
        counters?:Record<string,number>}[]};
      const row=workers.find(item=>item.id===id);
      return row?.heartbeat==="fresh" && row.observedAt>start && row.observedAt<=Math.trunc(Date.now()/1000) &&
        (unit!==news || Number.isSafeInteger(row.counters?.failed_steps)) &&
        (unit!==factor || Number.isSafeInteger(row.counters?.processed));
    },id+" heartbeat missing. Host left running.",180);
    requireCheck(running(unit)===pid,id+" did not stay active");
    ready.set(unit,pid);
    if(file===newsMarker)replace(quant,q,[file]);
    else {save(join(quant,file),version);syncDirectory(quant);}
  }
  requireCheck([...ready].every(([unit,pid])=>running(unit)===pid) && await github()===target,
    "Pre-host release state changed. Host left running.");
  let restoreHost:(()=>void)|undefined;
  try{
    await next.commit(next.plan,()=>{restoreHost=replace(host,h,["dist-server",hostMarker]);});
    await until(async()=>{
      if(running(server)===pids[2])return false;
      const result=await local("http://127.0.0.1:8799/api/agency/mandates/"+next.head.id+"/timeline?limit=1");
      if(!result.ok)return false;
      const row=await result.json() as {mandate?:string;watermark?:number;items?:unknown[]};
      return row.mandate===next.head.id && Number(row.watermark)>next.head.version && row.items?.length===1;
    },"Host failed readiness",90);
  }catch(error){
    if(restoreHost){
      system(server,"stop");
      restoreHost();
      system(server,"start");
    }
    throw error;
  }
  const restoreWeb=replace(host,h,["dist",webMarker]);
  try{
    const index=await local("http://127.0.0.1:8799/trade");
    requireCheck(index.ok && Buffer.from(await index.arrayBuffer()).equals(web.get("index.html")!),"Served web build mismatch");
    requireCheck(fingerprint(tree(join(host,"dist")))===manifest.web,"Web fingerprint mismatch");
  }catch(error){restoreWeb();throw error;}
  requireCheck(fingerprint(tree(join(host,"dist-server")))===manifest.host &&
    [...python].every(([name,data])=>data.equals(bytes(join(quant,name)))) &&
    [join(host,hostMarker),join(host,webMarker),...[apiMarker,newsMarker,factorMarker,signalMarker].map(f=>join(quant,f))]
      .every(file=>marker(file)===target) && marker(join(quant,hostMarker))===previous[4] &&
    [...ready].every(([unit,pid])=>running(unit)===pid) && running(server)!==pids[2],"Release verification failed");
  await until(async()=>{
    const {mandate}=readCommittedMandate(join("/var/lib/openmausbot/.openmausbot/mandates",next.head.id+".sqlite"));
    const events=mandate.views.flatMap(v=>v.executions??[]).map(e=>e.event);
    const refs=new Set(events);
    return refs.size===events.length && next.quant.notices.every(n=>refs.has(n.id));
  },"Release installed. Original business receipts still need verification.",120);
  const {mandate}=readCommittedMandate(join("/var/lib/openmausbot/.openmausbot/mandates",next.head.id+".sqlite"));
  requireCheck(await github()===target,"GitHub main changed during release");
  console.log(JSON.stringify({installed:target,uniqueEvents:true,scanAdvanced:Number(mandate.scan?.at)>Number(next.scanAt)}));
}
run().catch(e=>{
  console.error(e instanceof Refused?e.message:"Release halted. Inspect the current services and retained evidence.");
  process.exitCode=1;
});
