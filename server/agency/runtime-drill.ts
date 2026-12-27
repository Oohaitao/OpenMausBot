import { closeSync, constants, fstatSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { z } from "zod";
import { observationMandate, type Bar, type Mandate, type Observation } from "../../shared/agency.ts";
import { proofHash } from "./independence.ts";

const revision = z.number().int().positive();
const run = { version: revision, runId: z.uuid() };
export const drillCommand = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("prepare"), version:revision, rootWork:z.uuid(),
    question:z.string().trim().min(1).max(900),
    effect:z.enum(["observe","hide_fields","hide_one_source","withhold_later","deny_memory_read","fail_first_read"]),
    cutoff:z.number().int().positive().optional(), group:z.uuid().optional(),
  }).strict(),
  z.object({ action:z.literal("run"), ...run }).strict(),
  z.object({ action:z.literal("status"), ...run }).strict(),
  z.object({ action:z.literal("withdraw"), ...run }).strict(),
]).refine(c=>c.action!=="prepare" || (c.effect==="withhold_later")===(c.cutoff!==undefined));
export type DrillCommand = z.infer<typeof drillCommand>;
type Scope = Readonly<{
  runId:string; mandate:string; rootWork:string; operator:number; revision:number; expiresAt:number;
}>;

export function drillLease() {
  const active=new Map<string,{scope:Scope; consumed:boolean}>();
  function match(scope:Scope, now:number) {
    const entry=active.get(scope.runId);
    if(!entry)return;
    if(now>=entry.scope.expiresAt){active.delete(scope.runId);return;}
    const expected=entry.scope;
    if(expected.operator===scope.operator && expected.revision===scope.revision &&
      expected.rootWork===scope.rootWork && expected.mandate===scope.mandate && expected.expiresAt===scope.expiresAt)
      return entry;
  }
  return {
    arm(scope:Scope) {
      if(active.has(scope.runId))throw new Error("演练标识已占用");
      active.set(scope.runId,{scope:{...scope},consumed:false});
    },
    consume(scope:Scope,now:number) {
      const entry=match(scope,now);
      if(!entry || entry.consumed)return false;
      entry.consumed=true;
      return true;
    },
    armed:(scope:Scope,now:number)=>match(scope,now)?.consumed===false,
    current:(scope:Scope,now:number)=>match(scope,now)?.consumed===true,
    release:(runId:string)=>active.delete(runId),
  };
}

export function checkDrillScope(m:Mandate,operator:number,version:number,rootWork:string,read:<T>(hash:string)=>T) {
  const change=m.revisions.at(-1);
  const work=m.work.find(w=>w.id===rootWork);
  const view=m.views.find(v=>v.work===rootWork);
  if(m.domain!=="investment" || !operator || m.owner!==operator || m.status!=="active" ||
    change?.version!==version || !change.profile.market || !observationMandate(change.profile) ||
    (change.profile.until!=null && change.profile.until<=Date.now()) ||
    !work || work.revision!==version || work.stage || work.parent || work.state!=="done" ||
    !view?.snapshot || view.withdrawn || view.revision!==version || view.snapshot!==work.snapshot)
    throw new Error("只允许本人当前观察委托的已完成原件");
  const obs=read<Observation>(view.snapshot);
  if(proofHash(obs)!==view.snapshot || obs.scope.pool!==change.profile.market.pool ||
    !Number.isSafeInteger(obs.as_of) || obs.as_of*1000>Date.now() ||
    !obs.instruments.length || obs.instruments.some(i=>!obs.scope.products.includes(i.product.id)))
    throw new Error("演练原件或授权范围不匹配");
  return obs;
}

export function visibleBars(bars:readonly Bar[],cutoff:number) {
  return bars.filter(b=>Number.isSafeInteger(b.close_at) && Number.isSafeInteger(b.available_at) &&
    b.t<b.close_at && b.close_at<=b.available_at && b.available_at<=cutoff).map(b=>{
    if(b.flow_available_at!=null && b.close_at<=b.flow_available_at && b.flow_available_at<=cutoff)return {...b};
    const row={...b};
    delete row.taker_buy_ratio;
    delete row.taker_buy_volume;
    delete row.taker_sell_volume;
    delete row.flow_available_at;
    return row;
  });
}

export const drillPermitHash=(mandate:string,body:unknown)=>proofHash([mandate,body]);

// A local bot shell may also reach loopback. Require a short-lived operator permit for this exact command.
export function consumeDrillPermit(mandate:string,body:unknown) {
  if(process.platform!=="linux")return false;
  const path="/run/openmausbot-manual-drill";
  let fd:number|undefined;
  try {
    fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat=fstatSync(fd),age=Date.now()-stat.mtimeMs;
    if(stat.uid!==0 || !stat.isFile() || (stat.mode&0o777)!==0o600 || stat.size!==64 ||
      stat.nlink!==1 || age<0 || age>30_000 || readFileSync(fd,"utf8")!==drillPermitHash(mandate,body))return false;
    unlinkSync(path);
    return true;
  } catch {return false;}
  finally {if(fd!==undefined)closeSync(fd);}
}
