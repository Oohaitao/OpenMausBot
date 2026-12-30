// One-time Home-Intel incident, never a general deployer. --check only reads.
// No credentials, account data, private paths or orders in the console output.
import { execFileSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual as same } from "node:util";
import { inspectRecovery, inspectInstalled, verifyInstalled, type Transfer } from "./mandate-recovery.ts";
import { approvalDigest, freshHeartbeat, legacyProgress, nextStage, Refused, requireCheck, resolved, services, workers,
  type Files, type Identity, type Layout, type ResumeState, type Service, type Source, type Worker } from "./north-star-state.ts";
import { checkSource, checkpoint, checksum, hash, host, installation, quant, releaseBuild, reopen, replace,
  retain, retainedFiles, sha, unused } from "./north-star-files.ts";

type Manifest={target:string;build:Files;original:Layout;source:Source;transfer:Transfer};
type Token={id:string;digest:string};
type Recovery=Awaited<ReturnType<typeof inspectRecovery>>;
type Pair=ReturnType<typeof reopen<Manifest>>["folders"];
const unit=(key:Service)=>key==="host"?"openmausbot.service":key==="api"?"openmausbot-quant-api.service":
  "openmausbot-quant-worker@"+key+".service";
function system(key:Service,...args:string[]){
  return execFileSync("/usr/bin/systemctl",["--no-ask-password",...args,unit(key)],
    {encoding:"utf8",timeout:100000,stdio:["ignore","pipe","pipe"]}).trim();
}
function running(key:Service):Identity{
  const data=Object.fromEntries(system(key,"show","-p","Id,MainPID,WorkingDirectory,ActiveState,SubState,User,InvocationID,ExecMainStartTimestampMonotonic")
    .split("\n").map(x=>x.split("=")));
  const boot=readFileSync("/proc/sys/kernel/random/boot_id","utf8").trim();
  requireCheck(data.Id===unit(key) && data.ActiveState==="active" && data.SubState==="running" &&
    /^([1-9]\d*)$/.test(data.MainPID) && /^[a-f0-9]{32}$/.test(data.InvocationID) && /^[a-f0-9-]{36}$/.test(boot) &&
    Number(data.ExecMainStartTimestampMonotonic)>0 && ["root",""].includes(data.User) &&
    data.WorkingDirectory===(key==="host"?host:quant),"Unexpected service state");
  return {pid:data.MainPID,start:data.ExecMainStartTimestampMonotonic,invocation:data.InvocationID,boot};
}
const processes=()=>Object.fromEntries(services.map(s=>[s,running(s)])) as Layout["processes"];
function layout():Layout{
  const before=processes(),result={processes:before,...installation()};
  requireCheck(same(before,processes()),"Service changed during inspection");
  return result;
}
async function until(check:()=>Promise<boolean>,reason:string,seconds=60){
  const end=Date.now()+seconds*1000;
  do{
    try{if(await check())return;}catch(error){if(error instanceof Refused)throw error;}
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
async function apiReady(){
  const result=await local("http://127.0.0.1:8165/investment/live-notices");
  return result.status===405 && (result.headers.get("allow")??"").includes("POST");
}
async function workerReady(worker:Worker,start=0){
  const response=await local("http://127.0.0.1:8799/api/quant/settings/services");
  if(!response.ok)return false;
  const id=worker==="market"?"worker":worker+"Worker";
  const data=await response.json() as {workers:{id:string;heartbeat:string;observedAt:number;counters?:Record<string,number>}[]};
  const rows=data.workers.filter(item=>item.id===id),row=rows[0];
  return rows.length===1 && row.heartbeat==="fresh" && freshHeartbeat(start,row.observedAt,Math.trunc(Date.now()/1000)) &&
    (worker!=="news" || Number.isSafeInteger(row.counters?.failed_steps)) &&
    (worker!=="factor" || Number.isSafeInteger(row.counters?.processed));
}
async function hostReady(m:Manifest){
  const result=await local("http://127.0.0.1:8799/api/agency/mandates/"+m.source.quant.mandate+"/timeline?limit=1");
  if(!result.ok)return false;
  const row=await result.json() as {mandate?:string;watermark?:number;items?:unknown[]};
  return row.mandate===m.source.quant.mandate && Number(row.watermark)>m.transfer.version && row.items?.length===1;
}
async function webReady(build:ReturnType<typeof releaseBuild>){
  const index=await local("http://127.0.0.1:8799/trade");
  return index.ok && Buffer.from(await index.arrayBuffer()).equals(build.web.get("index.html")!);
}

function original(target:string,build:Files,original:Layout,now:Recovery):Manifest{
  const {pid,active,committed,quant,transfer,counts,proof}=now;
  requireCheck(pid===original.processes.host.pid && counts.added>0 && counts.scans===1 &&
    quant.unknown && !proof.deferred && transfer.receipts.length===counts.added,"Expected original interrupted scan and protection");
  return {target,build,original,source:{pid,active,committed,quant},transfer};
}
function stage(m:Manifest,state:ResumeState,live:Layout,folders?:Pair){
  const files=folders?retainedFiles(folders,m.target,m.original,state):m.build;
  return nextStage(m.target,m.build,m.original,state,live,files);
}
function checkLegacy(m:Manifest,state:ResumeState,now:Recovery){
  const committed=state.fallback?now.verifyCommitted(m.transfer):false;
  if(!committed)requireCheck(same(m.transfer,now.transfer),"Uncommitted receipt evidence changed");
  return legacyProgress(m.source,m.transfer.version,state,now,now.head.version,now.counts.added,committed);
}

async function inspect(target:string,build:ReturnType<typeof releaseBuild>,apply:boolean,token?:Token){
  const remote=await github();
  if(apply || token)requireCheck(remote===target,"GitHub main does not match release");
  const saved=token && reopen<Manifest>(token.id,token.digest);
  const state:ResumeState=saved?.state??{attempt:0,ready:{},web:false};
  const live=layout();
  const current=state.ready.host?undefined:await inspectRecovery(apply || !!token,true);
  const m=saved?.manifest??original(target,build.files,live,current!);
  requireCheck(m.target===target && same(build.files,m.build) && m.source.pid===m.original.processes.host.pid &&
    m.source.quant.unknown && m.transfer.scan && m.transfer.receipts.length>0,"Retained build or incident changed");
  const next=stage(m,state,live,saved?.folders);
  if(state.ready.api)requireCheck(await apiReady(),"Compatibility API not ready");
  for(const key of workers)if(state.ready[key])requireCheck(await workerReady(key),"Previously verified worker not ready");
  if(state.ready.host)requireCheck(state.terminal && resolved(m.source,state.terminal) && await hostReady(m),"Host identity or proof changed");
  if(state.web)requireCheck(await webReady(build),"Served web build mismatch");
  const installed=!current?inspectInstalled(state.terminal!,m.transfer):undefined;
  const progress=current?checkLegacy(m,state,current):"installed";
  requireCheck(same(live.processes,processes()),"Process advanced during inspection");
  const plan=approvalDigest(target,remote,build.files,token?.digest??hash(JSON.stringify(m)),
    state,live,current?.plan??installed!.plan);
  const summary={target,remote,published:remote===target,plan,next,progress,attempt:state.attempt,
    files:[build.python.size,build.bundle.size,build.web.size],version:current?.head.version??installed!.proof.version,
    receipts:m.transfer.receipts.length,proof:current?.proof??installed!.proof,queryRepair:!!current?.quant.unknown};
  return {m,state,plan,summary};
}

async function deploy(target:string,build:ReturnType<typeof releaseBuild>,expected:string,token?:Token){
  // A directory lock shared by all incident identifiers. flock uses the
  // inherited open file description until this parent closes it.
  const lock=openSync(host,"r");
  try{
    execFileSync("/usr/bin/flock",["-n","3"],{stdio:["ignore","ignore","ignore",lock]});
    const preflight=await inspect(target,build,true,token);
    requireCheck(preflight.plan===expected,"Live evidence or build changed. Run a new --check");
    process.umask(0o077);
    const retained=token??retain(preflight.m,build,target,preflight.state,expected);
    if(!token)console.log(JSON.stringify({resume:retained}));
    const {manifest:m,state,folders}=reopen<Manifest>(retained.id,retained.digest);
    requireCheck(same(m,preflight.m) && same(state,preflight.state),"Staging changed");
    const persist=()=>checkpoint(folders,retained.digest,state);
    const verifyStage=()=>{
      const saved=reopen<Manifest>(retained.id,retained.digest);
      requireCheck(same(saved.state,state) && same(saved.manifest,m),"Retained state changed");
      return stage(m,state,layout(),folders);
    };
    const guard=async()=>{
      requireCheck(await github()===target,"GitHub main changed during release");
      checkSource(target);
      return verifyStage();
    };
    const fresh=await inspect(target,build,true,token);
    requireCheck(fresh.plan===expected && same(releaseBuild(target).files,m.build),"Plan inputs changed while staging");
    state.attempt++;
    persist();
    if(await guard()==="api"){
      const before=await inspectRecovery(true,true);
      requireCheck(checkLegacy(m,state,before)==="waiting" && same(processes(),m.original.processes),"Incident changed before API switch");
      system("api","stop");
      let restore:(()=>void)|undefined;
      try{
        restore=replace(folders,"api",m.original);
        system("api","start");
        await until(async()=>running("api").pid!==m.original.processes.api.pid && await apiReady(),"Quant API failed readiness",35);
      }catch(error){
        system("api","stop");
        restore?.();
        system("api","start");
        throw error;
      }
      // Never restore the legacy sender after the compatibility route is ready.
      state.ready.api=running("api");
      persist();
      verifyStage();
    }
    if(!state.terminal){
      await until(async()=>{
        const now=await inspectRecovery(true,true);
        if(checkLegacy(m,state,now)==="waiting")return false;
        requireCheck(await apiReady() && same(state.ready.api,running("api")),"Compatibility API changed");
        state.terminal=now.quant;
        persist();
        return true;
      },"Awaiting original reconciliation. Host left running. Use retained evidence.",120);
    }
    const terminal=state.terminal;
    requireCheck(terminal && resolved(m.source,terminal),"Missing original terminal transition");
    for(const worker of workers){
      if(state.ready[worker])continue;
      requireCheck(await guard()===worker,"Unexpected worker stage");
      checkLegacy(m,state,await inspectRecovery(true));
      if(!state.starting){
        system(worker,"restart");
        await until(async()=>running(worker).pid!==m.original.processes[worker].pid,"Worker did not restart");
        // The outgoing worker can write one last heartbeat during SIGTERM.
        // Require an observation strictly after seeing the new invocation.
        const process=running(worker),started=Math.trunc(Date.now()/1000);
        state.starting={worker,started,process};
        persist();
      }
      const pending=state.starting;
      await until(()=>workerReady(worker,pending.started),"Worker heartbeat pending. Resume without restarting.",180);
      requireCheck(verifyStage()===worker && same(pending.process,running(worker)),"Worker did not stay active");
      replace(folders,worker,m.original);
      state.ready[worker]=pending.process;
      delete state.starting;
      persist();
    }
    if(!state.ready.host){
      requireCheck(await guard()==="host" && await apiReady(),"Pre-host state changed");
      for(const worker of workers)requireCheck(await workerReady(worker),"Worker heartbeat lost");
      const now=await inspectRecovery(true);
      const transferred=checkLegacy(m,state,now)==="committed";
      requireCheck(verifyStage()==="host","Pre-host release changed");
      let restore:(()=>void)|undefined;
      let verifiedAppend=false;
      const install=()=>{
        verifiedAppend=true;
        restore=replace(folders,"host",m.original);
      };
      try{
        if(transferred)await now.switchCommitted(now.plan,m.transfer,install);
        else await now.commit(now.plan,install);
        await until(async()=>running("host").pid!==now.pid && await hostReady(m),"Host failed readiness",90);
      }catch(error){
        if(restore){
          system("host","stop");
          restore();
          system("host","start");
        }
        // replace() may itself have restored the old files and thrown after
        // the committed transfer was verified. Record that invocation too.
        if(verifiedAppend){
          const current=layout();
          const retry={...state,fallback:current.processes.host};
          requireCheck(stage(m,retry,current,folders)==="host","Host fallback could not be authenticated");
          state.fallback=retry.fallback;
          persist();
        }
        throw error;
      }
      state.ready.host=running("host");
      delete state.fallback;
      persist();
    }
    // From here on, read the committed projection and transfer proof. The
    // browser's redacted mandate cannot stand in for an unfiltered ledger.
    await until(async()=>!!verifyInstalled(terminal,m.transfer),
      "Host installed. Original business receipts still need verification.",120);
    if(!state.web){
      requireCheck(await guard()==="web" && await hostReady(m),"Unexpected web stage");
      verifyInstalled(terminal,m.transfer);
      const restore=replace(folders,"web",m.original);
      try{
        requireCheck(await webReady(build) && installation().files.web===build.files.web,"Served web build mismatch");
      }catch(error){restore();throw error;}
      state.web=true;
      persist();
    }
    requireCheck(await guard()==="verify","Release incomplete");
    const done=await inspect(target,build,true,retained);
    requireCheck(done.summary.next==="verify","Release verification incomplete");
    console.log(JSON.stringify({installed:target,...done.summary.proof}));
  }finally{closeSync(lock);}
}

async function run(){
  const [action,target,...args]=process.argv.slice(2);
  requireCheck(sha.test(target),"Use a full commit SHA");
  if(action==="--build"){
    requireCheck(!args.length,"Use --build SHA");
    const build=releaseBuild(target,true);
    console.log(JSON.stringify({built:target,files:[build.python.size,build.bundle.size,build.web.size]}));
    return;
  }
  const apply=action==="--deploy";
  const expected=apply?args.shift():undefined;
  const token=args.length===3 && args[0]==="--resume"?{id:args[1],digest:args[2]}:undefined;
  requireCheck((apply?expected && checksum.test(expected):action==="--check") &&
    (!args.length || token && /^[a-f0-9]{32}$/.test(token.id) && checksum.test(token.digest)),
    "Use --check SHA or --deploy SHA PLAN, optionally followed by --resume ID DIGEST");
  if(apply || token)requireCheck(process.getuid?.()===0,"Authenticated administrator console required");
  const build=releaseBuild(target);
  if(apply)return deploy(target,build,expected!,token);
  const checked=await inspect(target,build,false,token);
  if(!token)unused(checked.plan);
  console.log(JSON.stringify(checked.summary));
}
run().catch(e=>{
  console.error(e instanceof Refused?e.message:"Release halted. Inspect the current services and retained evidence.");
  process.exitCode=1;
});
