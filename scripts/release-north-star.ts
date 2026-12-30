// One-time Home-Intel incident, never a general deployer. --check only reads.
// No credentials, account data, private paths or orders in the console output.
import { execFileSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual as same } from "node:util";
import { hostHandoff, inspectRecovery, inspectInstalled, verifyInstalled, type Transfer } from "./mandate-recovery.ts";
import { failedStart, inactiveHost, type HostStop, type Launch } from "./host-transfer.ts";
import { apiHealth, compatibleRoute, queueLaunch, requireLegacyOutboxSafe, verifyLaunch, workerReady } from "./north-star-health.ts";
import { approvalDigest, clockPredecessor, incidentCounts, legacyProgress, nextStage, Refused, requireCheck, resolved, services, workers,
  type Files, type Identity, type Layout, type ResumeState, type Service, type Source } from "./north-star-state.ts";
import { checkSource, checkpoint, checksum, hash, host, installation, quant, releaseBuild, reopen, replace, finishMove, readMove,
  retain, retainedFiles, sha, unused } from "./north-star-files.ts";

type Manifest={target:string;build:Files;original:Layout;source:Source;transfer:Transfer;parent?:Token & {progress:string}};
type Token={id:string;digest:string};
type Recovery=Awaited<ReturnType<typeof inspectRecovery>>;
type Pair=ReturnType<typeof reopen<Manifest>>["folders"];
const unit=(key:Service)=>key==="host"?"openmausbot.service":key==="api"?"openmausbot-quant-api.service":
  "openmausbot-quant-worker@"+key+".service";
function system(key:Service,...args:string[]){
  return execFileSync("/usr/bin/systemctl",["--no-ask-password",...args,unit(key)],
    {encoding:"utf8",timeout:110000,stdio:["ignore","pipe","pipe"]}).trim();
}
function running(key:Service,stop?:Pick<HostStop,"process"|"since">,launch?:Launch):Identity{
  const data=Object.fromEntries(system(key,"show","-p","Id,MainPID,WorkingDirectory,ActiveState,SubState,User,InvocationID,Job,ExecMainStartTimestampMonotonic"+
    (key==="host" || key==="api"?",ControlPID,ExecMainPID,Result,NRestarts,ActiveEnterTimestampMonotonic,"+
      "ActiveExitTimestampMonotonic,ExecMainExitTimestampMonotonic,InactiveEnterTimestampMonotonic":""))
    .split("\n").map(x=>x.split("=")));
  const boot=readFileSync("/proc/sys/kernel/random/boot_id","utf8").trim();
  requireCheck(data.Job==="","A systemd job is pending");
  if(key==="host" || key==="api"){
    requireCheck(data.Id===unit(key) && ["root",""].includes(data.User) && data.WorkingDirectory===(key==="host"?host:quant),
      "Unexpected service unit");
    if(stop && data.ActiveState==="inactive" && data.Result==="success")return inactiveHost(stop,data,boot);
    if(stop && launch?.job && (data.ActiveState==="failed" || data.ActiveState==="inactive"))
      return failedStart(unit(key),stop.process,launch,data,boot);
  }
  requireCheck(data.Id===unit(key) && data.ActiveState==="active" && data.SubState==="running" &&
    /^([1-9]\d*)$/.test(data.MainPID) && /^[a-f0-9]{32}$/.test(data.InvocationID) && /^[a-f0-9-]{36}$/.test(boot) &&
    Number(data.ExecMainStartTimestampMonotonic)>0 && ["root",""].includes(data.User) &&
    data.WorkingDirectory===(key==="host"?host:quant),"Unexpected service state");
  return {pid:data.MainPID,start:data.ExecMainStartTimestampMonotonic,invocation:data.InvocationID,boot};
}
const processes=(state?:ResumeState)=>Object.fromEntries(services.map(s=>[s,running(s,
  s==="api"?state?.apiRollback?.process.failedJob?state.apiStopping:state?.apiRollback??state?.apiStopping:state?.stopping,
  s==="host"?state?.hostStart:s==="api" && state?.launch?.key==="api"?state.launch:undefined)])) as Layout["processes"];
function layout(state?:ResumeState,folders?:Pair):Layout{
  requireCheck(!state?.moving || folders,"Missing move evidence");
  const before=processes(state),move=state?.moving && folders?readMove(folders,state.moving):undefined;
  const result={processes:before,...installation(move)};
  requireCheck(same(before,processes(state)),"Service changed during inspection");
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
async function awaitLaunch(key:Service,after:number,before:Identity,job:string):Promise<Identity>{
  // Services can be deactivating while their restart job is in progress.
  // Allow the configured 300 s graceful stop and 90 s startup, plus slack.
  const deadline=Date.now()+(key==="api" || key==="host"?100000:420000);
  do{
    let active:Identity|undefined;
    try{active=running(key);}catch{ /* still stopping or starting */ }
    if(active && active.invocation!==before.invocation){
      verifyLaunch(unit(key),after,before,active,job);
      return active;
    }
    await delay(1000);
  }while(Date.now()<deadline);
  throw new Refused("Service job incomplete. Inspect with the saved release before resuming.");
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
async function routeReady(){
  const result=await local("http://127.0.0.1:8165/investment/live-notices");
  return compatibleRoute(result.status,result.headers.get("allow"));
}
async function apiReady(){
  return await routeReady() && await apiHealth();
}
async function legacyHostReady(m:Manifest){
  const result=await local("http://127.0.0.1:8799/api/agency/mandates/"+m.source.quant.mandate);
  if(!result.ok)return false;
  const row=await result.json() as {id:string;owner:number;receipts:unknown[]};
  return row.id===m.source.quant.mandate && row.owner===m.source.quant.owner && Array.isArray(row.receipts) &&
    same(row.receipts.slice(m.transfer.offset,m.transfer.offset+m.transfer.receipts.length)
      .map(r=>hash(JSON.stringify(r))),m.transfer.receipts);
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
// Only the original factor wait may advance. Keep both private records and
// verify the old slots against the exact layout at the handover, even on resume.
function predecessor(token:Token,live:Layout){
  const {manifest:m,state,folders}=reopen<Manifest>(token.id,token.digest);
  requireCheck(!m.parent && m.target===clockPredecessor && state.starting?.worker==="factor" &&
    !state.starting.marking && !state.launch && !state.stopping && !state.hostStart && !state.fallback &&
    state.terminal && resolved(m.source,state.terminal) && stage(m,state,live,folders)==="factor",
    "Expected the verified original factor wait");
  return {m,terminal:state.terminal,progress:hash(JSON.stringify(state))};
}
function stage(m:Manifest,state:ResumeState,live:Layout,folders?:Pair):string{
  if(m.parent){
    const prior=predecessor(m.parent,m.original);
    requireCheck(prior.progress===m.parent.progress && same(m.source,prior.m.source) &&
      same(m.transfer,prior.m.transfer) && (!state.terminal || same(state.terminal,prior.terminal)),
      "Original release or terminal changed");
  }
  const t=m.transfer;
  incidentCounts({version:t.version,receipts:t.receipts.length,addedEvents:t.delta.events.length,
    events:m.source.quant.notices.length,originals:t.objects.length,scans:t.delta.work.length});
  if(state.launch?.job){
    const {key,after,job}=state.launch;
    const rollback=state.apiRollback;
    const prior=key==="api" && state.apiStopping?state.apiStopping.process:m.original.processes[key];
    const first=rollback?.process??live.processes[key];
    if(!first.failedJob)verifyLaunch(unit(key),after,prior,first,job,rollback?.restart?.job?rollback.restart.after:undefined);
    if(rollback?.restart?.job)
      verifyLaunch(unit("api"),rollback.restart.after,rollback.process,live.processes.api,rollback.restart.job);
  }
  if(state.hostStart?.job){
    const {after,job}=state.hostStart;
    requireCheck(state.stopping,"Missing host transfer checkpoint");
    const rollback=state.hostRollback;
    if(rollback?.job)verifyLaunch(unit("host"),rollback.after,rollback.failed,live.processes.host,rollback.job);
    else if(!live.processes.host.failedJob)verifyLaunch(unit("host"),after,state.stopping.process,live.processes.host,job);
  }
  const files=folders?retainedFiles(folders,m.target,m.original,state,live.markers):m.build;
  return nextStage(m.target,m.build,m.original,state,live,files,m.parent?clockPredecessor:undefined);
}
function checkLegacy(m:Manifest,state:ResumeState,now:Recovery){
  if(m.parent){
    const prior=predecessor(m.parent,m.original);
    requireCheck(prior.progress===m.parent.progress && same(now.quant,prior.terminal),
      "Original Quant resolution changed");
    if(!state.ready.api){
      requireCheck(now.pid===m.source.pid && now.active===m.source.active && now.committed===m.source.committed &&
        now.head.version===m.transfer.version && same(now.transfer,m.transfer),"Original host or receipts changed");
      return "resolved";
    }
  }
  const committed=state.fallback?now.verifyCommitted(m.transfer):false;
  if(committed)requireCheck(now.committed===state.fallbackTarget,"Fallback projection changed");
  if(!committed)requireCheck(same(m.transfer,now.transfer),"Uncommitted receipt evidence changed");
  return legacyProgress(m.source,m.transfer.version,state,now,now.head.version,now.counts.added,committed);
}

async function inspect(target:string,build:ReturnType<typeof releaseBuild>,apply:boolean,token?:Token,advance?:Token){
  const remote=await github();
  if(apply || token || advance)requireCheck(remote===target,"GitHub main does not match release");
  const saved=token && reopen<Manifest>(token.id,token.digest);
  const state:ResumeState=saved?.state??{attempt:0,ready:{},web:false};
  const live=layout(state,saved?.folders);
  const stopped=live.processes.host.pid==="0";
  const current=state.ready.host || state.hostStart || stopped?undefined:await inspectRecovery(apply || !!token || !!advance,true);
  const prior=advance && predecessor(advance,live);
  if(prior){
    requireCheck(!token && current && await apiReady() && await workerReady("market") && await workerReady("news"),
      "Original services not ready for the clock update");
    requireLegacyOutboxSafe();
    await current.verifyLive();
  }
  const m:Manifest=saved?.manifest??(advance && prior?
    {target,build:build.files,original:live,source:prior.m.source,transfer:prior.m.transfer,parent:{...advance,progress:prior.progress}}:
    original(target,build.files,live,current!));
  requireCheck(m.target===target && same(build.files,m.build) && m.source.pid===m.original.processes.host.pid &&
    m.source.quant.unknown && m.transfer.scan && m.transfer.receipts.length>0,"Retained build or incident changed");
  const next=stage(m,state,live,saved?.folders);
  if(!token)requireCheck(await apiHealth(),"Legacy API or storage probes failed");
  if(state.ready.api)requireCheck(await apiReady(),"Compatibility API not ready");
  for(const key of workers)if(state.ready[key])requireCheck(await workerReady(key),"Previously verified worker not ready");
  if(state.ready.host)requireCheck(state.terminal && resolved(m.source,state.terminal) && await hostReady(m),"Host identity or proof changed");
  if(state.web)requireCheck(await webReady(build),"Served web build mismatch");
  const failedHost=live.processes.host.failedJob?live.processes.host:undefined;
  const savedHost=state.stopping && token?hostHandoff(token,failedHost):undefined;
  const handoff=savedHost?.transfer;
  requireCheck(!state.stopping || handoff || savedHost?.installed,"Unverified host checkpoint");
  const installed=state.ready.host?inspectInstalled(state.terminal!,m.transfer):savedHost?.installed;
  if(failedHost || state.hostRollback)requireLegacyOutboxSafe();
  const progress=failedHost?"failed-host-start":state.hostRollback?.process?"host-rolled-back":state.hostRollback?"host-rollback-pending":
    current?checkLegacy(m,state,current):stopped?handoff!.action:state.hostStart?"starting":"installed";
  requireCheck(same(live.processes,processes(state)),"Process advanced during inspection");
  const plan=approvalDigest(target,remote,build.files,token?.digest??hash(JSON.stringify(m)),
    state,live,current?.plan??handoff?.plan??installed!.plan);
  const summary={target,remote,published:remote===target,plan,next,progress,attempt:state.attempt,
    files:[build.python.size,build.bundle.size,build.web.size],version:current?.head.version??handoff?.head.version??installed!.proof.version,
    receipts:m.transfer.receipts.length,proof:current?.proof??handoff?.proof??installed!.proof,queryRepair:!!current?.quant.unknown};
  return {m,state,plan,summary,failedHost,failedApi:live.processes.api.failedJob?live.processes.api:undefined};
}

async function deploy(target:string,build:ReturnType<typeof releaseBuild>,expected:string,token?:Token,advance?:Token){
  // A directory lock shared by all incident identifiers. flock uses the
  // inherited open file description until this parent closes it.
  const lock=openSync(host,"r");
  try{
    execFileSync("/usr/bin/flock",["-n","3"],{stdio:["ignore","ignore","ignore",lock]});
    const preflight=await inspect(target,build,true,token,advance);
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
      return stage(m,state,layout(state,folders),folders);
    };
    const guard=async()=>{
      requireCheck(await github()===target,"GitHub main changed during release");
      checkSource(target);
      return verifyStage();
    };
    const swap=(step:"api"|"host",restore:boolean)=>{
      if(!state.moving){
        state.moving={step,restore};
        persist();
      }
      requireCheck(same(state.moving,{step,restore}) && verifyStage()===step,"Unverified move intent");
      finishMove(folders,state.moving,m.original,m.build,target);
      if(step==="api" && !restore && state.apiRollback)state.apiRollback.restore=false;
      delete state.moving;
      persist();
      requireCheck(verifyStage()===step && installation().markers[step]===(restore?m.original.markers[step]:target),
        "File change did not complete");
    };
    const fresh=await inspect(target,build,true,token,advance);
    requireCheck(fresh.plan===expected && same(releaseBuild(target).files,m.build),"Plan inputs changed while staging");
    state.attempt++;
    persist();
    if(state.moving){
      requireCheck(token && await guard()===state.moving.step,"Missing interrupted move approval");
      swap(state.moving.step,state.moving.restore);
    }
    // The service manager can finish a restart even after this client exits.
    // Record the monotonic boundary before submitting it. Never issue a second
    // restart to discover the result of an earlier one.
    const launch=async(key:NonNullable<ResumeState["launch"]>["key"])=>{
      requireCheck(!state.starting && (!state.launch || state.launch.key===key),"Unfinished service launch");
      if(!state.launch?.job){
        state.launch={key,after:Number(process.hrtime.bigint()/1000n)};
        persist();
        state.launch.job=queueLaunch(unit(key),key!=="api");
        if(key==="api")delete state.apiFallback;
        persist();
      }
      const {after,job}=state.launch;
      requireCheck(job,"Missing systemd job");
      return awaitLaunch(key,after,key==="api" && state.apiStopping?state.apiStopping.process:m.original.processes[key],job);
    };
    if(await guard()==="api"){
      if(!state.launch?.job){
        const before=await inspectRecovery(true,true);
        const prior={...m.original.processes,api:state.apiFallback??m.original.processes.api};
        requireCheck(checkLegacy(m,state,before)===(m.parent?"resolved":"waiting"),"Incident changed before API switch");
        if(!state.apiStopping){
          requireCheck(same(processes(),prior),"Service changed before API switch");
          state.apiStopping={process:prior.api,since:Number(process.hrtime.bigint()/1000n)};
          persist();
        }
        const active=running("api",state.apiStopping);
        if(active.pid!=="0"){
          requireCheck(same(active,prior.api) && await apiHealth() && verifyStage()==="api","Unexpected API or storage state before stop");
          system("api","stop");
        }
        requireCheck(running("api",state.apiStopping).pid==="0" && verifyStage()==="api","API stop unverified");
        if(installation().markers.api!==target)swap("api",false);
        requireCheck(verifyStage()==="api" && installation().markers.api===target,"API installation changed");
        await launch("api");
      }
      const start=state.launch;
      requireCheck(start?.key==="api" && start.job && verifyStage()==="api","Missing API launch evidence");
      // Only a completed, authenticated launch can fail its readiness check.
      // Returning from a timed-out systemd call alone never arms a rollback.
      if(!state.apiRollback && !start.process){
        if(fresh.failedApi){
          requireCheck(token && fresh.failedApi.failedJob===start.job,"Failed API needs a verified resume");
          state.apiRollback={process:fresh.failedApi,since:Number(process.hrtime.bigint()/1000n)};
          persist();
        }else{
          const active=running("api");
          verifyLaunch(unit("api"),start.after,state.apiStopping?.process??m.original.processes.api,active,start.job);
          try{await until(routeReady,"Quant API failed route readiness",35);}
          catch(error){
            if(!(error instanceof Refused))throw error;
            requireCheck(verifyStage()==="api" && same(active,running("api")),"API changed while checking readiness");
            state.apiRollback={process:active,since:Number(process.hrtime.bigint()/1000n)};
            persist();
          }
          // Pin a successful protocol probe before checking dependencies. A
          // later outage, even on resume, must not re-arm legacy rollback.
          if(!state.apiRollback){
            requireCheck(verifyStage()==="api" && same(active,running("api")),"API changed during route probe");
            start.process=active;
            persist();
          }
        }
      }
      const rollback=state.apiRollback;
      if(rollback){
        if(!rollback.restart?.job){
          const current=processes(state).api;
          if(current.pid!=="0"){
            requireCheck(same(rollback.process,current) && verifyStage()==="api","Unverified API rollback stop");
            system("api","stop");
          }
          const stopped=()=>requireCheck(verifyStage()==="api" && processes(state).api.pid==="0",
            "API rollback stop unverified");
          stopped();
          // The original host can reconcile before the 405 probe succeeds.
          // Re-evaluate the actual ledgers after the stop and before the old
          // protocol can run, including on a resumed rollback.
          const unchanged=async()=>{
            try{
              const now=await inspectRecovery(true,true);
              requireLegacyOutboxSafe();
              return same(now.quant,m.source.quant) && checkLegacy(m,state,now)==="waiting" &&
                services.every(k=>k==="api" || same(running(k),m.original.processes[k]));
            }catch{return false;}
          };
          if(rollback.restore===undefined){
            rollback.restore=await unchanged();
            persist();
          }
          if(rollback.restore && installation().markers.api===target){
            stopped();
            swap("api",true);
          }
          stopped();
          if(rollback.restore && !await unchanged()){
            // Even a delayed resume with the old files already installed
            // must fail closed to the compatible protocol.
            delete rollback.restart;
            persist();
            stopped();
            swap("api",false);
          }
          stopped();
          requireCheck(installation().markers.api===(rollback.restore?m.original.markers.api:target),
            "Recovery files changed before API launch");
          rollback.restart={after:Number(process.hrtime.bigint()/1000n)};
          persist();
          rollback.restart.job=queueLaunch(unit("api"),false);
          persist();
        }
        const recovery=rollback.restart;
        requireCheck(recovery?.job,"Missing recovery job");
        const active=await awaitLaunch("api",recovery.after,rollback.process,recovery.job);
        await until(async()=>same(running("api"),active) && await apiHealth() && (rollback.restore?
          (await local("http://127.0.0.1:8165/investment/live-notices")).status===404:await routeReady()),
          "API recovery pending. Resume to verify the same job.",90);
        requireCheck(verifyStage()==="api" && same(running("api"),active),"API recovery changed");
        delete state.apiRollback;
        delete state.apiStopping;
        delete state.launch;
        if(rollback.restore){
          state.apiFallback=active;
        }else state.ready.api=active;
        persist();
        verifyStage();
        throw new Refused(rollback.restore?"Legacy API restored. Verify and resume the retained release.":
          "Compatibility API retained. Verify before resuming the same release.");
      }
      requireCheck(start.process && same(start.process,running("api")),"Missing verified API invocation");
      await until(apiReady,"API or storage not ready. Resume to verify the same job.",60);
      requireCheck(verifyStage()==="api","API changed during storage verification");
      const launched=running("api");
      verifyLaunch(unit("api"),start.after,state.apiStopping?.process??m.original.processes.api,launched,start.job);
      state.ready.api=launched;
      delete state.launch;
      delete state.apiStopping;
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
      requireCheck(await guard()===worker && await apiReady(),"Unexpected worker stage or API unavailable");
      checkLegacy(m,state,await inspectRecovery(true));
      if(!state.starting){
        const active=await launch(worker);
        requireCheck(state.launch?.key===worker && verifyStage()===worker,"Unexpected worker launch");
        // Only a heartbeat strictly after observing the new invocation counts.
        const started=Math.trunc(Date.now()/1000);
        state.starting={worker,started,process:active};
        delete state.launch;
        persist();
      }
      const pending=state.starting;
      await until(()=>workerReady(worker,pending.started),"Worker heartbeat pending. Resume without restarting.",180);
      requireCheck(verifyStage()===worker && same(pending.process,running(worker)),"Worker did not stay active");
      if(!pending.marking){
        pending.marking=true;
        persist();
      }
      if(installation().markers[worker]!==target)replace(folders,worker,m.original);
      requireCheck(verifyStage()===worker,"Worker marker was not verified");
      state.ready[worker]=pending.process;
      delete state.starting;
      persist();
    }
    if(!state.ready.host){
      requireCheck(await guard()==="host" && await apiReady(),"Pre-host state changed");
      for(const worker of workers)requireCheck(await workerReady(worker),"Worker heartbeat lost");
      if(!state.stopping){
        const now=await inspectRecovery(true);
        checkLegacy(m,state,now);
        requireCheck(verifyStage()==="host","Pre-host release changed");
        state.stopping=hostHandoff(retained).intent;
        persist();
      }
      const stop=state.stopping;
      // Only a separately approved resume plan can contain the original
      // failed PID 1 job. A timeout or failed health probe never gets here.
      if(fresh.failedHost || state.hostRollback){
        requireCheck(token && state.hostStart?.job && !state.hostStart.process,"Missing failed host approval");
        if(!state.hostRollback){
          requireCheck(fresh.failedHost,"Missing failed host");
          state.hostRollback={failed:fresh.failedHost,after:Number(process.hrtime.bigint()/1000n)};
          persist();
        }
        const rollback=state.hostRollback;
        if(!rollback.job){
          const safe=()=>{
            requireCheck(verifyStage()==="host" && same(rollback.failed,fresh.failedHost) &&
              hostHandoff(retained,rollback.failed).transfer?.action==="committed","Unverified legacy rollback");
            requireLegacyOutboxSafe();
            requireCheck(same(running("host",stop,state.hostStart),rollback.failed),"Failed host changed");
          };
          safe();
          if(installation().markers.host===target)swap("host",true);
          requireCheck(installation().markers.host===m.original.markers.host,"Legacy host was not restored");
          safe();
          rollback.job=queueLaunch(unit("host"),false);
          persist();
        }
        const legacy=await awaitLaunch("host",rollback.after,rollback.failed,rollback.job);
        await until(async()=>same(running("host"),legacy) && await legacyHostReady(m),
          "Legacy host readiness pending. Resume to verify the same job.",120);
        if(!rollback.process){rollback.process=legacy;persist();}
        requireCheck(same(rollback.process,legacy) && verifyStage()==="host" && hostHandoff(retained).installed,
          "Legacy host restoration needs verification");
        throw new Refused("Legacy host restored. Release incomplete. No further launch or transfer allowed.");
      }
      const readback=()=>{
        const saved=hostHandoff(retained);
        requireCheck(same(saved.intent,stop) && saved.transfer,"Host intent was not retained");
        return saved.transfer;
      };
      const committed=()=>requireCheck(readback().action==="committed","Transfer not committed");
      if(!state.hostStart){
        if(running("host",stop).pid!=="0"){
          // Rebuild from the private readback before losing the original API.
          const prepared=readback();
          const live=await inspectRecovery(true);
          requireCheck((checkLegacy(m,state,live)==="committed")===(prepared.action==="committed") &&
            verifyStage()==="host","Volatile host changed before stop");
          await live.verifyLive();
          requireCheck(same(running("host"),stop.process),"Original host invocation changed");
          system("host","stop");
        }
        requireCheck(verifyStage()==="host" && running("host",stop).pid==="0","Host not verifiably stopped");
        const pending=readback();
        if(pending.action==="append")pending.append();
        committed();
        state.hostStart={after:Number(process.hrtime.bigint()/1000n)};
        persist();
      }
      const start=state.hostStart;
      if(!start.job){
        requireCheck(verifyStage()==="host","Stopped release changed");
        committed();
        // Neither runner may start on an incomplete file move.
        if(installation().markers.host!==target)swap("host",false);
        requireCheck(verifyStage()==="host" && installation().markers.host===target,"Host installation changed");
        committed();
        requireCheck(running("host",stop).pid==="0","Host changed before launch");
        start.job=queueLaunch(unit("host"),false);
        persist();
      }
      // No retry of StartUnit, file restore or legacy restart beyond here.
      const active=await awaitLaunch("host",start.after,stop.process,start.job);
      if(!start.process){
        start.process=active;
        persist();
      }
      requireCheck(same(start.process,active) && verifyStage()==="host","Host invocation changed");
      await until(async()=>same(running("host"),active) && await hostReady(m) && !!verifyInstalled(terminal,m.transfer),
        "Host started. Resume to verify readiness and original receipts.",120);
      requireCheck(verifyStage()==="host","New host changed during readiness");
      state.ready.host=active;
      delete state.hostStart;
      delete state.stopping;
      delete state.fallback;
      delete state.fallbackTarget;
      persist();
    }
    // From here on, read the committed projection and transfer proof. The
    // browser's redacted mandate cannot stand in for an unfiltered ledger.
    await until(async()=>!!verifyInstalled(terminal,m.transfer),
      "Host installed. Original business receipts still need verification.",120);
    if(!state.web){
      requireCheck(await guard()==="web" && await apiReady() && await hostReady(m),"Unexpected web stage");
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
  const link=args.length===3 && ["--resume","--advance"].includes(args[0])?{id:args[1],digest:args[2]}:undefined;
  const token=args[0]==="--resume"?link:undefined,advance=args[0]==="--advance"?link:undefined;
  requireCheck((apply?expected && checksum.test(expected):action==="--check") &&
    (!args.length || link && /^[a-f0-9]{32}$/.test(link.id) && checksum.test(link.digest)),
    "Use --check SHA or --deploy SHA PLAN, optionally followed by --resume or --advance ID DIGEST");
  if(apply || link)requireCheck(process.getuid?.()===0,"Authenticated administrator console required");
  const build=releaseBuild(target);
  if(apply)return deploy(target,build,expected!,token,advance);
  const checked=await inspect(target,build,false,token,advance);
  if(!token)unused(checked.plan);
  console.log(JSON.stringify(checked.summary));
}
run().catch(e=>{
  console.error(e instanceof Refused?e.message:"Release halted. Inspect the current services and retained evidence.");
  process.exitCode=1;
});
