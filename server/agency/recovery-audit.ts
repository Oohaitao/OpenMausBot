import type { NativeOutput, NativeRequest } from "./host.ts";
import type { AuditSource } from "./audit-source.ts";
import { verifiedDecision } from "./cost-proof.ts";
import { repairScope, type RepairReply, type WebDecision } from "../../shared/telegram.ts";
import { repairOutcome } from "../host/repair-coordination.ts";

export function recoveryAudit(source:AuditSource,until:number,from=-Infinity){
  const {mandate:m,original}=source;
  return m.work.filter(w=>w.at>=from && w.at<until && w.repair?.id===w.id).map(w=>{
    const c=w.repair!;
    const parent=m.work.find(p=>p.id===w.parent);
    const rows=m.receipts.filter(r=>r.work===w.id && r.at>=w.at && r.at+(r.elapsedMs??0)<until);
    const requests=rows.filter(r=>r.kind==="message" && r.action==="大总管请示" && r.ref==="repair/"+c.id && r.status==="sent");
    const approvals=rows.filter(r=>r.kind==="input" && r.ref===c.id && r.status==="approved");
    const decision=approvals[0]?.input?original<WebDecision|RepairReply>(approvals[0].input):undefined;
    const calls=rows.filter(r=>r.kind==="model" && r.trigger==="repair" && r.ref===c.id);
    const call=calls[0];
    const request=call?.input?original<NativeRequest>(call.input):undefined;
    const output=call?.result?original<NativeOutput>(call.result):undefined;
    const approval=approvals.length===1 && decision?.action==="approve" && decision.id===c.id &&
      decision.event===c.decision?.event && decision.owner===c.decision.owner &&
      decision.scopeProof===repairScope(c) && c.decision.scopeProof===decision.scopeProof &&
      (decision.via==="web"?decision.owner===m.owner:decision.message===requests[0]?.message &&
        decision.owner===c.request?.owner && decision.scopeProof===c.request?.scopeProof && decision.channel.account===c.request?.channel?.account &&
        decision.channel.chat===c.request?.channel?.chat && decision.channel.topic===c.request?.channel?.topic);
    const assignment=calls.length===1 && request?.id==="repair-"+c.id && request.agent===c.task?.chief &&
      request.executor===c.task.agent && request.attribution?.receipt===call.id && call.status==="received" &&
      output?.job.status==="done" && output.job.taskId==="investment:"+request.id &&
      output.job.threadId===c.task.thread && output.job.botId===c.task.agent;
    const reading=c.reading && rows.some(r=>r.status==="restored" && r.result===c.reading)?
      original<{live:typeof c.live}>(c.reading):undefined;
    const version=!!reading?.live && reading.live.version===c.result?.target && c.result.running===reading.live.version &&
      c.result.restored && c.before?.location===reading.live.location;
    const followup=repairOutcome(m,w,c);
    const view=m.views.find(v=>v.id===followup?.view && v.at<until);
    const business=m.work.find(a=>a.id===view?.work);
    const handback=m.receipts.filter(r=>r.kind==="event" && r.work===parent?.id && r.at<until && r.ref===c.id && r.status==="received");
    const afterCall=call && call.at+(call.elapsedMs??0);
    const returned=!!business && !!view && !!w.finished && afterCall<=w.finished &&
      (c.check.source==="telegram"?handback.length===0 && business.id!==parent?.id && business.at>w.finished &&
        m.receipts.some(r=>r.kind==="message" && r.work===business.id && r.ref===view.id && r.status==="sent" &&
          r.at>=view.at && r.at<until):
        business.id===parent?.id && handback.length===1 && w.finished<=handback[0].at && handback[0].at<=view.at);
    const notified=rows.filter(r=>r.kind==="message" && r.action==="大总管通知" && r.status==="sent");
    const verified=requests.length===1 && approval && assignment && version && !!view && !!parent &&
      !view.withdrawn && !view.scenario && !parent.manualRetry && !!parent.finished && parent.finished<until &&
      requests[0].at>=w.at && call.at+(call.elapsedMs??0)<until &&
      requests[0].at<=approvals[0].at && approvals[0].at<=call.at && returned && parent.trigger!=="attention" &&
      c.status==="restored" && followup?.state==="completed" && notified.length<=1 &&
      rows.filter(r=>r.status==="completed" && r.ref===view.id && r.at>=view.at).length===1 &&
      !view.execution?.orders.length && !view.executions?.length && view.risk?.orders_sent===0 &&
      !!verifiedDecision(source,business,view,m.receipts.filter(r=>r.at>=from && r.at+(r.elapsedMs??0)<until),until);
    return {status:c.status,requests:requests.length,approval,assignment,version,handbacks:handback.length,
      followup:followup?.state,delivery:followup?.delivery,verified};
  });
}
