import type { Mandate, Work } from "../../shared/agency.ts";
import type { RepairChange } from "../../shared/telegram.ts";
import type { HostFault } from "../host-fault.ts";

export type HostIncident={agent:string;thread:string;fault:HostFault;at:number};
type Spec=Pick<RepairChange,"service"|"scope"|"check">;

// Only a stable identity and evidence references are shared. A user's conversation stays on its original thread.
export function incidentKey(m:Mandate,w:Work,s:Spec) {
  const {source,field,product}=s.check;
  const profile=m.revisions.at(-1)!.profile;
  const channel=w.replyTo??profile.delivery;
  const dependency=source==="inference"?[w.override?.instanceId,w.override?.model]:
    source==="telegram"?[channel?.account,channel?.chat,channel?.topic]:
    source==="cli"?[field,profile.agent]:product?[profile.market?.pool,product]:undefined;
  return JSON.stringify([m.owner,s.service,source,dependency,field,s.scope.trim().replace(/\s+/g," ")]);
}

export function noteIncident(prior:RepairChange|undefined,key:string,agent:string,thread?:string){
  const now=Date.now(),old=prior?.incident;
  return {key,agent:old?.agent??agent,thread:old?.thread??thread,
    first:old?.first??now,last:now,count:(old?.count??0)+1};
}

// Component readiness releases the original dependency. Only a saved result and its own
// delivery can prove subsequent progress; a private chief notice never stands in for either.
export function repairOutcome(m:Mandate,w:Work,c:RepairChange):RepairChange["followup"] {
  const parent=m.work.find(a=>a.id===(c.resumed??w.parent));
  if(!parent || parent.state==="cancelled")return {state:"inactive"};
  const view=m.views.find(v=>v.work===parent.id && !v.withdrawn);
  if(!view)return {state:parent.state==="blocked" || parent.state==="unknown"?"blocked":"pending"};
  const delivery=m.receipts.findLast(r=>r.work===parent.id && r.kind==="message" && r.ref===view.id);
  const queued=[m.delivery,...m.pendingDeliveries??[]].find(d=>d?.view===view.id);
  return {state:"completed",view:view.id,delivery:delivery?.status??queued?.state??
    (m.receipts.some(r=>r.ref===view.id && r.status==="silent")?"silent":"not_requested")};
}
