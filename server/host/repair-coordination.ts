import { investmentHistory, type Mandate, type Topic, type Work } from "../../shared/agency.ts";
import type { RepairChange } from "../../shared/telegram.ts";
import type { HostFault } from "../host-fault.ts";
import { id, receipt, type Ledger } from "../agency/ledger.ts";
import { autonomous } from "../agency/independence.ts";

export type HostIncident={agent:string;thread:string;fault:HostFault;at:number;request?:string;route?:string};
export type HostRecovery={
  inspect:(original:HostIncident)=>"ready"|"busy"|"completed"|"inactive";
  resume:(original:HostIncident)=>Promise<unknown>;
};

// 独立会话没有交易委托。沿用同一工作、回执、证据与正式变更协议，只保存来源引用。
export type HostIssues={
  id:"repairs";domain:"host";owner:number;recent:HostIncident[];work:Work[];receipts:Mandate["receipts"];
  publicationsFrom?:number;
  revisionCursor?:number;
  feeds?:Record<string,import("./publication-recovery.ts").Coverage>;
};
export const faultKey=(owner:number,fault:string,agent:string)=>JSON.stringify(
  [owner,"openmausbot.service","workflow",fault,["tool_server","bot_memory"].includes(fault)?agent:undefined]);

export function hostScope(fault:HostFault){
  const problem={
    process_start:"宿主无法启动任务",disk_full:"宿主存储空间不足",tool_server:"宿主工具连接异常",
    bot_memory:"智能体运行反复中断",out_of_room:"宿主可用内存不足",signed_out:"实例需要重新登录",
  }[fault];
  return {problem,scope:"仅核对并修复宿主任务执行与接续 · "+fault,service:"openmausbot.service" as const,
    interruption:"可能重启宿主，不修改账户、外部工具权限或任何数据",
    check:{source:"workflow" as const,field:fault}};
}
type Spec=Pick<RepairChange,"service"|"scope"|"check">;

// 首次故障仍由原会话处理。只有重复的宿主故障才接入原有的正式变更状态机。
export function threadIssue(ledger:Ledger,book:HostIssues,event:HostIncident,recovery:HostRecovery,
    previous:(key:string)=>RepairChange|undefined) {
  if(!event.request || ["completed","inactive"].includes(recovery.inspect(event)))return;
  const keyOf=(e:HostIncident)=>faultKey(book.owner,e.fault,e.agent);
  const key=keyOf(event),prior=previous(key);
  book.recent=book.recent.filter(e=>event.at-e.at<3600_000);
  if(book.recent.some(e=>e.at===event.at && e.thread===event.thread && e.fault===event.fault))return prior;
  book.recent.push(event);
  const recent=book.recent.filter(e=>keyOf(e)===key);
  if(!prior && recent.length<2){ledger.save(book);return;}
  book.recent=book.recent.filter(e=>keyOf(e)!==key);
  const change:RepairChange=prior??{id:id(),...hostScope(event.fault),status:"pending",refs:[],
    impact:"原会话的任务无法继续，保留已有结果。修复后只接续未完成的原请求。"};
  const incident=noteIncident(prior,key,event.agent,event.thread);
  if(!prior){incident.first=recent[0].at;incident.count=recent.length;}
  change.incident=incident;
  for(const original of prior?[event]:recent){
    if(["completed","inactive"].includes(recovery.inspect(original)))continue;
    let w=book.work.find(row=>row.repair?.id===change.id && (row.inputs?.origin as HostIncident)?.thread===original.thread &&
      (row.inputs?.origin as HostIncident)?.request===original.request);
    if(!w){
      const workId=!prior && !book.work.some(row=>row.id===change.id)?change.id:id();
      w={id:workId,at:event.at,state:"waiting",revision:1,stage:"repair",event:"repair:"+original.request,
        task:change.problem,repair:{...change},inputs:{origin:original}};
      book.work.push(w);
    }
    const r=receipt(book,w,{kind:"event",action:original.fault,status:"host_fault",result:ledger.artifact(original)});
    change.refs.push(r.id);
    if(w.id===change.id)w.repair=change;
  }
  ledger.save(book);
  return change;
}

export function threadOutcome(ledger:Ledger,book:HostIssues,w:Work,c:RepairChange,recovery:HostRecovery){
  const origin=w.inputs?.origin as HostIncident;
  const state=recovery.inspect(origin);
  if(state==="inactive" || state==="completed")return {state};
  if(c.resumed){
    const sent=book.receipts.findLast(r=>r.work===w.id && r.status==="resuming");
    return {state:state==="ready" && sent && Date.now()-sent.at>60_000?"blocked" as const:"pending" as const};
  }
  if(state==="ready"){
    // 提交接续前留存一次性标识。结果未知、重启或原任务已完成时不重复发送。
    c.resumed=origin.thread;
    receipt(book,w,{kind:"event",action:"交回原会话",status:"resuming",ref:origin.request});
    ledger.save(book);
    void recovery.resume(origin).catch(()=>{
      receipt(book,w,{kind:"event",action:"原会话接续未确认，未重复提交",status:"unknown",ref:origin.request});
      ledger.save(book);
    });
  }
  return {state:"pending" as const};
}

// Only a stable identity and evidence references are shared. A user's conversation stays on its original thread.
export function incidentKey(m:Mandate,w:Work,s:Spec) {
  const {source,field,product}=s.check;
  const profile=m.revisions.at(-1)!.profile;
  const channel=w.replyTo??profile.delivery;
  const context=w.context??profile.market;
  const dependency=source==="inference"?[w.override?.instanceId,w.override?.model]:
    source==="telegram"?[channel?.account,channel?.chat,channel?.topic]:
    source==="cli"?[field,profile.agent]:
    source==="capital" || source==="catalog"?[context?.pool,product,[...w.targetMarkets??[]].sort()]:
    product?[context?.pool,product,context?.interval]:undefined;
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
  const deliveryRepair=c.status==="restored" && c.check.source==="telegram";
  const profile=m.revisions.find(r=>r.version===w.revision)?.profile;
  const original=m.views.find(v=>v.work===parent.id && !v.withdrawn);
  const recipient=parent.replyTo??profile?.delivery;
  const matchesRecipient=(channel?:Topic)=>!!channel && !!recipient &&
    Number.isSafeInteger(channel.account) && channel.account>0 && Number.isSafeInteger(channel.chat) && channel.chat!==0 &&
    investmentHistory(recipient,channel) && (channel.account===recipient.account || channel.investmentAgent===profile?.agent);
  const after=w.finished??Infinity;
  // A saved pre-repair result must not be replayed or used as proof of recovery.
  const manual=(work:string)=>m.receipts.some(r=>r.work===work &&
    (r.action==="本人要求续做" || r.action==="沿用原答复" || r.status==="attention"));
  const view=deliveryRepair?m.views.find(v=>v.at>after && v.revision===w.revision &&
    !v.withdrawn && !v.scenario && !manual(v.work) &&
    m.work.some(a=>a.id===v.work && a.state==="done" && a.revision===w.revision && autonomous(a) && a.at>after &&
      matchesRecipient(a.replyTo??profile?.delivery)) &&
    m.receipts.some(r=>r.kind==="message" && r.work===v.work && r.ref===v.id && r.status==="sent" && r.at>=v.at &&
      Number.isSafeInteger(r.message) && r.message!>0 && matchesRecipient(r.channel))):original;
  if(!view)return {state:parent.state==="blocked" || parent.state==="unknown"?"blocked":"pending"};
  const messages=m.receipts.filter(r=>r.work===view.work && r.kind==="message" && r.ref===view.id);
  const queued=[m.delivery,...m.pendingDeliveries??[]].find(d=>d?.view===view.id);
  const silent=m.receipts.some(r=>r.work===view.work && r.kind==="event" && r.at>=view.at && r.ref===view.id && r.status==="silent");
  const delivery=messages.at(-1)?.status??queued?.state??(silent?"silent":"not_requested");
  if(c.status==="restored"){
    const returned=m.receipts.filter(r=>r.work===parent.id && r.kind==="event" && r.ref===c.id && r.status==="received");
    const source=m.work.find(a=>a.id===view.work);
    const results=m.receipts.filter(r=>r.work===view.work && r.kind==="event" && r.status==="recorded" &&
      r.ref===view.id && r.at>=view.at && r.result && r.result===source?.artifact);
    const dispatches=(key:string)=>m.receipts.filter(r=>r.work===key && r.kind==="tool" && r.action==="实盘派单");
    const unsafe=(key:string)=>{
      const rows=dispatches(key);
      return rows.length>1 || rows.some(r=>!r.result || !["EXECUTED","REJECTED","OBSERVATION"].includes(r.status));
    };
    const author=m.receipts.findLast(r=>r.work===view.work && r.kind==="model" && r.status==="received" &&
      r.at<=view.at && (r.action==="负责人判断" || r.action.startsWith("负责人自纠 ")));
    const sent=messages.filter(r=>r.status==="sent");
    const failed=m.receipts.filter(r=>r.work===parent.id && r.kind==="message" && r.ref===original?.id);
    if(parent.id!==w.parent || parent.revision!==w.revision || view.revision!==w.revision ||
      !c.result?.restored || !c.reading || c.result.target!==c.live?.version || results.length!==1 ||
      unsafe(view.work) || unsafe(parent.id) || manual(parent.id) || manual(view.work) ||
      !source || source.revision!==w.revision || source.state!=="done" || source.manualRetry || parent.manualRetry ||
      !author?.input || !author.result || author.at<after || author.at<source.at || author.at+(author.elapsedMs??0)>view.at ||
      author.agent!==profile?.agent || !source.finished || source.finished<view.at ||
      deliveryRepair && (!original || c.incident?.agent!==profile?.agent || original.at>after ||
        !failed.some(r=>r.status==="failed" && r.at>=original.at && r.at<=w.at && matchesRecipient(r.channel) &&
          (w.id!==c.id || c.refs.includes(r.id))) || failed.some(r=>r.status==="sent" || r.status==="unknown" || r.at>after)) ||
      !profile?.agent || profile.agent!==m.revisions.at(-1)?.profile.agent || profile.market?.pool!==m.revisions.at(-1)?.profile.market?.pool ||
      deliveryRepair && (sent.length!==1 || returned.length!==0 || !!c.resumed) ||
      !deliveryRepair && (c.resumed!==parent.id || returned.length!==1 || returned[0].at<after ||
        returned[0].at>author.at || !w.artifact || returned[0].result!==w.artifact) ||
      delivery==="sent" && sent.length!==1 ||
      sent.length && (silent || delivery!=="sent" || !Number.isSafeInteger(sent[0].message) || sent[0].message!<=0 ||
        queued && (queued.state!=="sent" || queued.message!==sent[0].message || !matchesRecipient(queued.channel) ||
          queued.channel.account!==sent[0].channel?.account) ||
        messages.some(r=>!matchesRecipient(r.channel) || r.at<view.at || r.at>sent[0].at ||
          r.channel?.account!==sent[0].channel?.account || r.message!=null && r.message!==sent[0].message ||
          !["pending","sending","sent"].includes(r.status))) ||
      parent.state!=="done" || sent.length>1 || view.execution && ["PENDING","PARTIAL","TRIPPED"].includes(view.execution.status) ||
      ["unknown","failed"].includes(delivery))return {state:"blocked",view:view.id,delivery};
    if(!["sent","silent","not_requested"].includes(delivery) ||
      delivery==="not_requested" && recipient)
      return {state:"pending",view:view.id,delivery};
  }
  return {state:"completed",view:view.id,delivery};
}
