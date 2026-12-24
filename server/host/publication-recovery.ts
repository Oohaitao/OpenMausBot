import type {RepairChange} from "../../shared/telegram.ts";
import {id,receipt,type Ledger} from "../agency/ledger.ts";
import {macroConsumption} from "../agency/continuity.ts";
import type {HostIssues} from "./repair-coordination.ts";

type Job={id:string;labels:boolean;state:string;verified:boolean;created_at?:string;applied?:boolean;finished_at:string;error_code?:string;digest_id?:string};
export type NewsReadings={agent:string;as_of:number;jobs:Job[]};
const binding=new Set(["QUANT_PROFESSIONAL_BINDING_MISMATCH","QUANT_PROFESSIONAL_SELECTION_MISMATCH",
  "QUANT_PROFESSIONAL_SCOPE_MISMATCH","PROFESSIONAL_ROUTED_MODEL_MISMATCH"]);
const invalid=new Set(["PROFESSIONAL_SCHEMA_MISMATCH","PROFESSIONAL_INVALID_JSON","PROFESSIONAL_INVALID_RESULT",
  "NEWS_CLASSIFICATION_REFERENCE_INVALID","NEWS_CLASSIFICATION_REFERENCE_DUPLICATE",
  "MACRO_SOURCE_REFERENCE_INVALID","MACRO_EVENT_EVIDENCE_INVALID","MACRO_OUTPUT_INVALID"]);
function reason(job:Job){
  if(job.state==="COMPLETED")return job.verified?undefined:"unconfirmed";
  if(job.state!=="FAILED")return;
  if(binding.has(job.error_code??""))return "binding";
  if(invalid.has(job.error_code??""))return "protocol";
  // Rate limits, timeouts, unavailable providers and ordinary missing data do not prove a code fault.
}

// Inspect authoritative business receipts only. Never open a bot API conversation or feed its text into another agent.
export function observePublications(ledger:Ledger,book:HostIssues,reading:NewsReadings) {
  if(!book.publicationsFrom){
    book.publicationsFrom=reading.as_of*1000;
    ledger.save(book);
    return;
  }
  // A report may reach the portfolio after later publications have left the two-row health sample.
  for(const work of book.work){
    const followup=work.repair?.followup;
    if(work.inputs?.publication!=="digest" || work.repair?.status!=="restored" ||
        followup?.delivery!=="published" || !followup.digest)continue;
    const seen=macroConsumption(ledger.all(),book.owner,followup.digest);
    if(!seen.received)continue;
    followup.delivery="received";
    receipt(book,work,{kind:"event",action:"投资侧已收到原报告",status:"received",ref:followup.digest,
      result:ledger.artifact(seen)});
    ledger.save(book);
  }
  for(const labels of [false,true]){
    const [latest,prior]=reading.jobs.filter(job=>job.labels===labels);
    if(!latest || !Number.isFinite(Date.parse(latest.finished_at)))continue;
    const kind=labels?"classification":"digest", name=labels?"新闻分类":"宏观报告";
    const at=Date.parse(latest.finished_at),fault=reason(latest);
    const previous=book.work.findLast(w=>w.inputs?.publication===kind && w.repair?.incident?.agent===reading.agent);
    const change=previous?.repair;
    if(change && previous){
      const newer=at>change.incident!.last;
      const success=latest.state==="COMPLETED" && latest.verified &&
        (labels?latest.applied===true:!!latest.digest_id);
      if(change.status==="restored" && change.followup?.state!=="completed"){
        const created=Date.parse(latest.created_at??"");
        if(newer && success && created>(previous.finished??0) && at>=created){
          const seen=latest.digest_id && macroConsumption(ledger.all(),book.owner,latest.digest_id);
          change.followup={state:"completed",digest:latest.digest_id,delivery:labels?"not_requested":seen && seen.received?"received":"published"};
          receipt(book,previous,{kind:"event",action:name+"已取得新业务回执",status:"completed",ref:latest.id,
            result:ledger.artifact({digest:latest.digest_id,finished:at,seen})});
          ledger.save(book);
        }
      } else if(["pending","deferred","approved","running","unknown"].includes(change.status)){
        if(!newer)continue;
        if(success && !change.task){
          change.status="expired";change.issue="已出现新的业务成功回执，停止未执行的变更";
          previous.state="done";previous.finished=Date.now();
          receipt(book,previous,{kind:"event",action:change.issue,status:"expired",ref:latest.id});
          ledger.save(book);
        }else if(fault){
          change.incident!.last=at;
          change.incident!.count++;
          change.refs.push(latest.id);
          receipt(book,previous,{kind:"event",action:name+"仍有同类缺口",status:"host_fault",ref:latest.id});
          ledger.save(book);
        }
        continue;
      }
    }
    if(!fault || at<=book.publicationsFrom || change && at<=change.incident!.last || !prior || reason(prior)!==fault || prior.id===latest.id)continue;
    const observed=[prior,latest];
    // Require fresh consecutive evidence. An old failed run is never reissued or turned into a new request.
    const first=Date.parse(prior.finished_at);
    if(!Number.isFinite(first) || first<=book.publicationsFrom || first>at || at>reading.as_of*1000+1000 || reading.as_of*1000-at>600_000 ||
      at-first>86_400_000 || change && first<=(previous!.finished??change.incident!.last))continue;
    const workId=id();
    const problem=name+({binding:"连续两次岗位、市场或模型绑定不一致",protocol:"连续两次输出或证据校验失败",
      unconfirmed:"完成回执与实际业务原件不一致"}[fault]);
    const service=fault==="binding"?"openmausbot.service":"openmausbot-quant-worker@news.service";
    const repair:RepairChange={id:workId,problem,service,status:"pending",refs:observed.map(j=>j.id),
      check:{source:"workflow",field:kind},scope:"仅核实"+name+"的正式接入、协议与回执，保留原岗位和模型。外部原因只报告",
      impact:name+"未取得可信结果，保留前一版原件",interruption:"可能重启对应组件，不补发原任务或更改模型",
      incident:{agent:reading.agent,key:JSON.stringify([book.owner,reading.agent,kind,fault]),first,last:at,count:2}};
    const work={id:workId,at,state:"waiting" as const,revision:1,stage:"repair" as const,task:problem,
      event:"publication:"+latest.id,repair,inputs:{publication:kind}};
    book.work.push(work);
    for(const job of observed)receipt(book,work,{kind:"event",action:problem,status:"host_fault",ref:job.id,
      result:ledger.artifact({id:job.id,fault:reason(job),finished:job.finished_at})});
    ledger.save(book);
  }
}
