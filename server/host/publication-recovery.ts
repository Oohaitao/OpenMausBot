import type {RepairChange} from "../../shared/telegram.ts";
import {investigate,handBack} from "./publication-review.ts";
import {recordRevisions,type PublicationChange} from "../agency/publication-links.ts";
import {id,receipt,type Ledger} from "../agency/ledger.ts";
import {macroConsumption} from "../agency/continuity.ts";
import type {HostIssues} from "./repair-coordination.ts";

type Job={id:string;labels:boolean;state:string;verified:boolean;created_at?:string;applied?:boolean;finished_at:string;error_code?:string;digest_id?:string};
export type Coverage={feed:string;checked:number;eligible:number;missing:string[];absent:string[];
  confirmed:Record<string,string>;repeated:Record<string,number>;downstream:string[];
  versions?:Record<string,string>;citations?:Record<string,[string,number]>;source_only?:string[];superseded?:string[];
  fetched:Record<string,number>;last_change?:number};
export type NewsReadings={agent:string;as_of:number;jobs:Job[];coverage?:Coverage[]|null;revisions?:PublicationChange[]};

// Old URL-only observations remain readable but cannot prove a revision or a fresh downstream use.
export function publicationProof(prior:Coverage,row:Coverage,targets:string[],after:number,asOf:number){
  const exact=(key:string)=>!!row.confirmed[key] && /^[a-f0-9]{64}$/.test(row.versions?.[key]??"");
  if(prior.feed!==row.feed || !targets.length || prior.checked*1000<=after || row.checked<=prior.checked ||
    row.checked>asOf || row.missing.length || row.absent.length || row.superseded?.length ||
    Object.keys(row.repeated).some(k=>row.repeated[k]>(prior.repeated[k]??0)) ||
    !targets.every(k=>exact(k) && prior.confirmed[k]===row.confirmed[k] && prior.versions?.[k]===row.versions?.[k]))return;
  const downstream=row.downstream.flatMap(k=>{
    const citation=row.citations?.[k],fetched=row.fetched[k];
    if(!exact(k) || !citation?.[0] || !Number.isSafeInteger(citation[1]) || !Number.isSafeInteger(fetched) ||
      fetched*1000<=after || fetched>row.checked || citation[1]<fetched || citation[1]>asOf ||
      targets.includes(k) || row.source_only?.includes(k) || row.repeated[k])return [];
    return [[k,row.confirmed[k],fetched,row.versions![k],...citation]];
  });
  if(!downstream.length)return;
  return {feed:row.feed,originals:targets.map(k=>[k,row.confirmed[k],row.versions![k]]),
    downstream,mirror:"same original versions with no new duplicates in successive polls"};
}

function inspectFeed(ledger:Ledger,book:HostIssues,reading:NewsReadings,row:Coverage){
  const feeds=book.feeds??={};
  const prior=feeds[row.feed];
  if(!row.checked || row.checked>reading.as_of || prior && row.checked<=prior.checked || !row.eligible)return;
  feeds[row.feed]=row;
  if(!prior || prior.checked*1000<book.publicationsFrom!)return;
  const previous=book.work.findLast(w=>w.inputs?.feed===row.feed &&
    (w.repair??w.publicationCheck?.candidate)?.incident?.agent===reading.agent);
  const c=previous?.repair??previous?.publicationCheck?.candidate;
  const repeated=Object.keys(row.repeated).filter(k=>prior.confirmed[k] && row.repeated[k]>(prior.repeated[k]??0));
  const missing=row.missing.filter(k=>prior.missing.includes(k)),absent=row.absent.filter(k=>prior.absent.includes(k));
  const currentGaps=[...missing,...absent,...repeated];
  if(previous && c){
    const targets=(previous.inputs?.originals as string[] | undefined)??[];
    const covered=targets.length>0 && targets.every(k=>row.confirmed[k] && row.versions?.[k]);
    if(c.status==="restored" && c.followup?.state!=="completed"){
      const proof=publicationProof(prior,row,targets,previous.finished??Infinity,reading.as_of);
      if(proof){
        if(c.followup && previous.publicationCheck?.proof!==ledger.artifact(proof)){
          c.followup={state:"pending",delivery:"received"};
          handBack(ledger,book,previous,proof);
        }
      }
      return;
    }
    if(["pending","deferred","approved","running","unknown"].includes(c.status)){
      if(c.status==="pending" && previous.publicationCheck?.phase==="closed" && !previous.repair){
        c.status="expired";
        return;
      }
      if(covered && previous.inputs?.fault!=="duplicate" && !c.task && !currentGaps.length){
        c.status="expired";previous.state="done";previous.finished=Date.now();
        if(previous.publicationCheck)previous.publicationCheck.phase="closed";
        receipt(book,previous,{kind:"event",action:"原件与镜像已恢复，停止未执行变更",status:"expired",result:ledger.artifact(row)});
      }
      return;
    }
    if(currentGaps.some(k=>targets.includes(k)) || prior.checked*1000<=(previous.finished??c.incident!.last))return;
  }
  if(!currentGaps.length)return;
  const fault=missing.length?"missing":absent.length?"mirror":"duplicate";
  const problem={missing:"同源连续两批有合格原稿未入库",mirror:"同源连续两批原稿已入库但缺少对应版本的镜像",
    duplicate:"同一原稿的同一镜像版本新增重复记录"}[fault];
  const workId=id(),at=row.checked*1000;
  const change:RepairChange={id:workId,problem,status:"pending",service:"openmausbot-quant-worker@news.service",
    check:{source:"workflow",field:"collection"},refs:[...new Set(currentGaps)],
    scope:"仅核对并修复原采集进程的读取、入库与镜像逻辑，不改库表、历史数据、配置或策略。",
    impact:"原稿与下游可能不一致",interruption:"如需重启，仅限新闻采集进程",
    incident:{agent:reading.agent,key:JSON.stringify([book.owner,reading.agent,row.feed,fault]),first:prior.checked*1000,last:at,count:2}};
  const pick=(r:Coverage)=>({checked:r.checked,eligible:r.eligible,
    evidence:change.refs.map(key=>({key,missing:r.missing.includes(key),absent:r.absent.includes(key),
      article:r.confirmed[key],version:r.versions?.[key],repeated:r.repeated[key]??0}))});
  investigate(ledger,book,{id:workId,at,state:"waiting",revision:1,stage:"repair",task:problem,
    event:"collection:"+row.feed+":"+at,inputs:{publication:"collection",feed:row.feed,fault,originals:[...change.refs]}},
    change,{feed:row.feed,previous:pick(prior),current:pick(row)});
}

const binding=new Set(["QUANT_PROFESSIONAL_BINDING_MISMATCH","QUANT_PROFESSIONAL_SELECTION_MISMATCH",
  "QUANT_PROFESSIONAL_SCOPE_MISMATCH","PROFESSIONAL_ROUTED_MODEL_MISMATCH"]);
const invalid=new Set(["PROFESSIONAL_SCHEMA_MISMATCH","PROFESSIONAL_INVALID_JSON","PROFESSIONAL_INVALID_RESULT",
  "NEWS_CLASSIFICATION_REFERENCE_INVALID","NEWS_CLASSIFICATION_REFERENCE_DUPLICATE",
  "MACRO_SOURCE_REFERENCE_INVALID","MACRO_EVENT_EVIDENCE_INVALID","MACRO_REVISION_EVIDENCE_INVALID","MACRO_OUTPUT_INVALID"]);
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
    book.revisionCursor=reading.as_of;
    for(const row of reading.coverage??[])inspectFeed(ledger,book,reading,row);
    return;
  }
  recordRevisions(ledger,book,reading.revisions??[],reading.as_of);
  for(const row of reading.coverage??[])inspectFeed(ledger,book,reading,row);
  ledger.save(book);
  // A report may reach the portfolio after later publications have left the two-row health sample.
  for(const work of book.work){
    const followup=work.repair?.followup;
    if(work.inputs?.publication!=="digest" || work.repair?.status!=="restored" ||
        followup?.delivery!=="published" || !followup.digest)continue;
    const seen=macroConsumption(ledger.all(),book.owner,followup.digest);
    if(!seen.received)continue;
    followup.delivery="received";
    if(followup.state==="pending")handBack(ledger,book,work,{digest:followup.digest,seen});
    receipt(book,work,{kind:"event",action:"投资侧已收到原报告",status:"received",ref:followup.digest,
      result:ledger.artifact(seen)});
    ledger.save(book);
  }
  for(const labels of [false,true]){
    const [latest,prior]=reading.jobs.filter(job=>job.labels===labels);
    if(!latest || !Number.isFinite(Date.parse(latest.finished_at)))continue;
    const kind=labels?"classification":"digest", name=labels?"新闻分类":"宏观报告";
    const at=Date.parse(latest.finished_at),fault=reason(latest);
    const previous=book.work.findLast(w=>w.inputs?.publication===kind &&
      (w.repair??w.publicationCheck?.candidate)?.incident?.agent===reading.agent);
    const change=previous?.repair??previous?.publicationCheck?.candidate;
    if(change && previous){
      const newer=at>change.incident!.last;
      const success=latest.state==="COMPLETED" && latest.verified &&
        (labels?latest.applied===true:!!latest.digest_id);
      if(change.status==="restored" && change.followup?.state!=="completed" && !change.followup?.digest){
        const created=Date.parse(latest.created_at??"");
        if(newer && success && created>(previous.finished??0) && at>=created){
          const seen=latest.digest_id && macroConsumption(ledger.all(),book.owner,latest.digest_id);
          if(previous.publicationCheck?.phase==="verify" || change.followup?.view===latest.id)continue;
          change.followup={state:"pending",view:latest.id,digest:latest.digest_id,delivery:labels?"not_requested":seen && seen.received?"received":"published"};
          if(labels || seen && seen.received)handBack(ledger,book,previous,{job:latest,seen});
          receipt(book,previous,{kind:"event",action:name+"已取得新业务回执",status:"completed",ref:latest.id,
            result:ledger.artifact({digest:latest.digest_id,finished:at,seen})});
          ledger.save(book);
        }
      } else if(["pending","deferred","approved","running","unknown"].includes(change.status)){
        if(!newer)continue;
        if(success && !change.task){
          change.status="expired";change.issue="已出现新的业务成功回执，停止未执行的变更";
          previous.state="done";previous.finished=Date.now();
          if(previous.publicationCheck)previous.publicationCheck.phase="closed";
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
      event:"publication:"+latest.id,inputs:{publication:kind}};
    investigate(ledger,book,work,repair,{fault,jobs:observed});
    for(const job of observed)receipt(book,work,{kind:"event",action:problem,status:"host_fault",ref:job.id,
      result:ledger.artifact({id:job.id,fault:reason(job),finished:job.finished_at})});
    ledger.save(book);
  }
}
