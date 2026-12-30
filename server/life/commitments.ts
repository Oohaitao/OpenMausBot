import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Domain, Mandate, Profile, Report, Risk } from "../../shared/agency.ts";
import { decisionNumber, executionLabels, isReserveReview, nextLabels, riskLabel } from "../../shared/agency.ts";
import { decimalEqual, decimalLess } from "../agency/intent.ts";
import { current, enqueue, latest, receipt } from "../agency/ledger.ts";

const knownOwner=(id?:number)=>id!==undefined && Number.isSafeInteger(id) && id>0;
const effective=(p:Profile,at:number)=>(p.until===undefined || p.until>at) && (p.reserveUntil===undefined || p.reserveUntil>at);
function samePool(m:Mandate){
  const pool=current(m).profile.market?.pool;
  return !!pool && m.revisions.every(r=>r.profile.market?.pool===pool);
}

// Removing a link cannot make the old instructions and receipts public.
export function requiresBinding(m:Mandate,next?:Partial<Profile>){
  return m.domain==="investment" || !!next?.sharedWith || m.revisions.some(r=>!!r.profile.sharedWith);
}

function activeTarget(m:Mandate,owner:number|undefined,at:number){
  const {profile,at:start}=current(m);
  return m.domain==="investment" && knownOwner(owner) && m.owner===owner && m.status==="active" &&
    start<=at && (!profile.until || profile.until>at) && samePool(m);
}

export function requireReserveLink(domain:Domain,owner:number|undefined,p:Profile,entries:Mandate[],at:number){
  if(!p.sharedWith)return;
  const targets=entries.filter(m=>m.id===p.sharedWith);
  if(domain!=="life" || p.market || targets.length!==1 || !activeTarget(targets[0],owner,at))
    throw new Error("请关联本人名下生效中且资金池一致的投资委托");
}

export function householdReserve(m: Mandate, entries: Mandate[], at: number) {
  const floor={reserve:0,reserve_usd:0};
  if(m.domain!=="investment" || m.status==="closed")return floor;
  const own=current(m);
  if(own.at>at || own.profile.until!==undefined && own.profile.until<=at)return floor;
  if(!samePool(m))throw new Error("无法核实原资金池，请核对委托历史");
  // Each instruction sets a floor on this same pool. The investment itself is authoritative.
  function include(p:Profile){
    if(!effective(p,at))return;
    floor.reserve=Math.max(floor.reserve,p.reserve??0);
    floor.reserve_usd=Math.max(floor.reserve_usd,p.reserveUsd??0);
  }
  include(own.profile);
  if(!knownOwner(m.owner))return floor;
  for(const other of entries){
    if(other.id===m.id || other.owner!==m.owner || other.domain!=="life" || other.status!=="active")continue;
    const {at:linked,profile}=current(other);
    if(profile.sharedWith!==m.id || !(linked<=at) || !effective(profile,at))continue;
    const original=m.revisions.findLast(r=>r.at<=linked);
    if(!original || original.profile.until!==undefined && original.profile.until<=linked)continue;
    if(profile.market)throw new Error("生活委托的现金关联不应另设资金池，请核对原件");
    include(profile);
  }
  return floor;
}

type Floor=ReturnType<typeof householdReserve>;
export function reserveMatches(risk:Risk,floor:unknown){
  if(!floor || typeof floor!=="object" || !("reserve" in floor) || !("reserve_usd" in floor))return false;
  const {reserve,reserve_usd}=floor;
  return typeof reserve==="number" && reserve>=0 && reserve<=1 &&
    typeof reserve_usd==="number" && Number.isFinite(reserve_usd) && reserve_usd>=0 &&
    risk.reserve_fraction===reserve && risk.reserve_min_usd===reserve_usd;
}

// Snapshot only two numbers per affected pool before mutation. Each callback runs synchronously after save.
export function watchReserves(source:Mandate,entries:Mandate[],next:string|undefined,at:number){
  const targets=new Set(source.domain==="investment"?[source.id]:
    source.domain==="life"?[current(source).profile.sharedWith,next]:[]);
  const previous=entries.filter(m=>targets.has(m.id) && activeTarget(m,source.owner,at))
    .map(target=>({target,before:householdReserve(target,entries,at)}));
  return (after:Mandate[],command:string,expiredAt?:number)=>{
    const changed:Mandate[]=[];
    for(const {target,before} of previous){
      const end=expiredAt??at;
      if(!after.includes(target) || !activeTarget(target,source.owner,end))continue;
      const floor=householdReserve(target,after,end);
      if(before.reserve===floor.reserve && before.reserve_usd===floor.reserve_usd)continue;
      // Coincident expirations on the same pool have a single effect. Never expose a life id or amount.
      const key=expiredAt!==undefined?["expiry",expiredAt]:["instruction",source.id,current(source).version,command];
      const event="reserve:"+createHash("sha256").update(JSON.stringify([target.id,current(target).version,key])).digest("hex");
      if(target.work.some(w=>w.event===event))continue;
      enqueue(target,event,"Review the effective cash floor against the current balance.",
        {trigger:"reserve",once:true,observationOnly:true});
      changed.push(target);
    }
    return changed;
  };
}

export function reserveReview(risk:Risk,pool:string,snapshot:string,floor:Floor,at:number):Pick<Report,"action"|"claim">{
  const amount=risk.cash_shortfall_usd;
  const gap=decimalLess(0,amount);
  if(risk.version!=="portfolio/7" || risk.intent_protocol!=="position_v2" ||
      risk.pool!==pool || risk.snapshot_id!==snapshot || !reserveMatches(risk,floor) ||
      risk.status!=="NO_INTENT" || risk.orders_sent!==0 || risk.orders_authorized!==false ||
      risk.execution!=="NO_SUBMISSION" || !Array.isArray(risk.adjustments) || risk.adjustments.length!==0 ||
      !Number.isSafeInteger(risk.at) || risk.at*1000>at || risk.at*1000+120000<=at ||
      risk.valid_until==null || !Number.isSafeInteger(risk.valid_until) || risk.valid_until*1000<=at ||
      !Array.isArray(risk.blockers) || risk.blockers.some(b=>typeof b!=="string" || b.startsWith("CAPITAL_") ||
        b==="EQUITY_UNAVAILABLE" || b==="RISK_OR_BINDING_CHANGED") ||
      typeof amount!=="string" || !gap && !decimalEqual(amount,0) || gap!==risk.blockers.includes("CASH_RESERVE_DEFICIT"))
    return {action:"unresolved",claim:"现金预留已变化，但余额或核算依据尚未核实。未发起交易。"};
  return {action:"wait",claim:gap?"可用现金低于当前预留底线，存在缺口。请核对现金安排，未发起交易。":
    "本次核算中可用现金能覆盖当前预留底线。未发起交易。"};
}

export function noticeTime(p: Profile, view: Report) {
  return Math.max(view.at, p.quietUntil ?? 0);
}

// Run after checking the original watches. A matching trigger keeps its own scope and permissions.
export function reviewDue(m:Mandate,now:number){
  const {profile,version}=current(m);
  const due=profile.due,event="due:"+version;
  if(!due || now<due || m.status!=="active" || profile.until!==undefined && profile.until<=now ||
     m.work.some(w=>w.event===event) || m.receipts.some(r=>r.kind==="event" && r.ref===event && r.status==="linked"))return false;
  const view=latest(m);
  if(!view || view.revision!==version || view.next.kind==="none")return false;
  const same=m.work.find(w=>w.revision===version && !w.parent && !w.stage && !w.once && !w.revisit && !w.scenario &&
    !w.riskReview && w.trigger!=="review" && w.state!=="cancelled" && w.wake &&
    (w.original===view.id || w.linkedViews?.includes(view.id)) && isDeepStrictEqual(w.wake,view.next) &&
    (w.wakeCause==="time" && w.wake.at===due || w.wakeCause==="deadline" && w.wake.deadline===due));
  // A report delivered after the deadline has already performed this check.
  const checked=same??(view.at>=due?m.work.find(w=>w.id===view.work && w.revision===version && w.state==="done"):undefined);
  if(checked)receipt(m,checked,{kind:"event",status:"linked",ref:event,action:"Commitment deadline covered by the original work."});
  else enqueue(m,event,"Commitment due. Check delivery and missing evidence.",
    {trigger:"due",original:view.id,observationOnly:m.domain==="investment" || undefined});
  return true;
}

export function digest(m: Mandate, v: Report, group: boolean) {
  const work=m.work.find(w=>w.id===v.work);
  const what = isReserveReview(work)?"现金预留复核":work?.trigger==="paper"?"模拟复盘":{investment:"投资观察",life:"生活安排",work:"工作进展",learning:"学习反馈"}[m.domain];
  // Group messages must be safe even when a summary quotes private source material.
  if (group) return what+" · 新的结果已保存，请在本人页面查看。";
  const number = decisionNumber(m,v);
  const first = what+" · "+m.id.slice(0,8)+" · 第 "+number+" 版";
  const actual = v.risk ? (v.execution?"执行 · "+(executionLabels[v.execution.status]??"待核实")+"。":"观察 · ")+riskLabel(v.risk)+"。" : "";
  const once=work?.once;
  const lines = [first, v.claim.slice(0,500),
    actual,
    "下一步 · "+nextLabels[v.next.kind],
    work?.trigger==="paper"?"本次模拟复盘仅供查阅。请回到最新投资判断继续。":
      once?"本次观察已结束，后续建议未自动启动。":"回复这条消息即可补充资料或质疑本次判断。",
    m.domain==="investment"?"/case "+m.id.slice(0,8)+"/"+number:""];
  return lines.filter(Boolean).join("\n");
}
