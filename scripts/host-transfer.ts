// Only the interrupted, independently checked API additions belong in the
// private manifest. All historical values are re-read from the original DB.
import { isDeepStrictEqual as same } from "node:util";
import { execFileSync } from "node:child_process";
import type { Mandate } from "../shared/agency.ts";
import { digest } from "../server/agency/mandate-db.ts";
import { requireCheck, type Identity } from "./north-star-state.ts";

type Event=NonNullable<Mandate["views"][number]["executions"]>[number];
export type Delta=Pick<Mandate,"work"|"questions"|"scan"|"receipts">&{events:{view:string;event:Event}[]};

export function rebuildDelta(base:Mandate,d:Delta):Mandate{
  requireCheck(d.work.length<=1 && d.questions.length===d.work.length &&
    d.receipts.length<=d.events.length+3,"Unbounded transfer");
  let i=0;
  const views=base.views.map(v=>{
    const start=i;
    while(i<d.events.length && d.events[i].view===v.id)i++;
    return start===i?v:{...v,executions:[...v.executions??[],...d.events.slice(start,i).map(e=>e.event)]};
  });
  requireCheck(i===d.events.length,"Unbound execution additions");
  return {...base,views,...(d.scan?{scan:d.scan}:{}),work:base.work.concat(d.work),
    questions:base.questions.concat(d.questions),receipts:base.receipts.concat(d.receipts)};
}

export function captureDelta(base:Mandate,live:Mandate):Delta{
  const work=live.work.slice(base.work.length);
  const delta={work,...(work.length?{scan:live.scan}:{}),questions:live.questions.slice(base.questions.length),
    receipts:live.receipts.slice(base.receipts.length),
    events:live.views.flatMap((v,i)=>(v.executions??[]).slice(base.views[i].executions?.length??0)
      .map(event=>({view:v.id,event})))};
  requireCheck(same(rebuildDelta(base,delta),live),"Cannot reconstruct the original projection");
  return delta;
}

type Binding={release:string;process:Identity;source:string;transfer:string;terminal:string};
export function hostStop(context:Binding,since:number,updated:number,target:string){
  requireCheck(Number.isSafeInteger(since) && since>Number(context.process.start) &&
    Number.isSafeInteger(updated) && updated>0,"Invalid host checkpoint");
  return {process:context.process,since,updated,target,binding:digest(JSON.stringify({context,since,updated,target}))};
}
export type HostStop=ReturnType<typeof hostStop>;
export type Launch={after:number;job?:string;process?:Identity};

export function inactiveHost(stop:Pick<HostStop,"process"|"since">,data:Record<string,string>,boot:string):Identity{
  const {process:prior,since}=stop;
  const exited=Number(data.ExecMainExitTimestampMonotonic);
  requireCheck(data.ActiveState==="inactive" && data.SubState==="dead" && data.Result==="success" &&
    data.Job==="" && data.MainPID==="0" && data.ControlPID==="0" && boot===prior.boot &&
    data.ExecMainPID===prior.pid && data.ExecMainStartTimestampMonotonic===prior.start &&
    data.InvocationID===prior.invocation && Number(data.ActiveExitTimestampMonotonic)>=since &&
    exited>=Number(data.ActiveExitTimestampMonotonic) && Number(data.InactiveEnterTimestampMonotonic)>=exited,
    "Stopped host does not match the recorded invocation");
  return {...prior,pid:"0"};
}

const failed="be02cf6855d2428ba40df7e9d022f03d";
type Fields=Record<string,string>;
// A completed start followed by a crash, an empty journal, or an automatic
// restart is deliberately not evidence of a failed StartUnit job.
export function checkFailedStart(before:Identity,start:Launch,data:Fields,boot:string,entries:Fields[]):Identity{
  const {after,job}=start,rows=entries.filter(r=>Number(r.__MONOTONIC_TIMESTAMP)>after),row=rows[0];
  const entered=Number(data.InactiveEnterTimestampMonotonic),spawned=Number(data.ExecMainStartTimestampMonotonic);
  requireCheck(!start.process && job && /^[1-9]\d*$/.test(job) && boot===before.boot &&
    Number.isSafeInteger(after) && after>Number(before.start) && data.NRestarts==="0" &&
    (data.ActiveState==="failed" && data.SubState==="failed" || data.ActiveState==="inactive" && data.SubState==="dead") &&
    ["exit-code","signal","resources","protocol","timeout","core-dump","oom-kill"].includes(data.Result) &&
    data.Job==="" && data.MainPID==="0" && data.ControlPID==="0" && Number(data.ActiveEnterTimestampMonotonic)<=after &&
    Number.isSafeInteger(entered) && entered>after && (spawned===0 || spawned>after && spawned<=entered) &&
    /^[a-f0-9]{32}$/.test(data.InvocationID) && data.InvocationID!==before.invocation &&
    rows.length===1 && row.MESSAGE_ID===failed && row._BOOT_ID===boot.replaceAll("-","") &&
    row.INVOCATION_ID===data.InvocationID && row.JOB_ID===job && row.JOB_TYPE==="start" && row.JOB_RESULT==="failed",
    "Unverified failed startup");
  return {pid:"0",boot,start:data.ExecMainStartTimestampMonotonic,invocation:data.InvocationID,failedJob:job};
}

export function failedStart(unit:string,before:Identity,start:Launch,data:Fields,boot:string){
  requireCheck(unit==="openmausbot.service" || unit==="openmausbot-quant-api.service","Unexpected failed unit");
  const rows=execFileSync("/usr/bin/journalctl",["--boot","--quiet","--no-pager","-n","2","_PID=1","UNIT="+unit,
    "MESSAGE_ID="+failed,"MESSAGE_ID=39f53479d3a045ac8e11786248231fbf","--output=json",
    "--output-fields=MESSAGE_ID,INVOCATION_ID,__MONOTONIC_TIMESTAMP,JOB_TYPE,JOB_RESULT,JOB_ID"],
    {encoding:"utf8",timeout:15000,stdio:["ignore","pipe","pipe"]}).trim();
  return checkFailedStart(before,start,data,boot,rows?rows.split("\n").map(line=>JSON.parse(line) as Fields):[]);
}

export function transferAction(version:number,base:string,stop:HostStop,current:number,hash:string,fallback:boolean){
  if(!fallback && current===version && hash===base)return "append";
  requireCheck(current===version+1 && hash===stop.target,"Expected the exact original or single verified append");
  return "committed";
}
