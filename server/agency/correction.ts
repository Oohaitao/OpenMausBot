import type { Mandate, Receipt, Work, MonitorConflict } from "../../shared/agency.ts";
import { createHash } from "node:crypto";
import { receipt, type Ledger } from "./ledger.ts";

type IssueKind="format"|"reference"|"plan"|"repeat";
const categories={
  format:"protocol", invalid_json:"protocol", action_schema:"protocol", tool_arguments:"protocol",
  report_kind:"protocol", report_action:"protocol", monitor_shape:"protocol", scan_shape:"protocol",
  unknown_ref:"reference", unread_original:"reference", memory_stance:"reference", memory_reason:"reference",
  review_original:"reference", review_target:"reference", review_result:"reference", trigger_evidence:"reference",
  reference:"reference", directory_ref:"reference", memory_ref:"reference", evidence_source:"reference",
  later_source:"reference", unavailable_period:"reference", plan:"planning", repeat:"planning",
  monitor_policy:"monitor", monitor_cooldown:"monitor", monitor_duplicate:"monitor", monitor_condition:"monitor",
  denied:"authorization", identity_changed:"identity", revoked:"evidence", risk_check:"risk",
  external_unknown:"external", provider:"upstream", unknown:"unknown",
} as const;
type Code=keyof typeof categories;
export type FailureStage="prepare"|"infer"|"parse"|"reference"|"plan"|"monitor"|"risk"|"execution"|"tool"|"commit";

export class AnswerIssue extends Error {
  repeated?:boolean;
  monitorConflict?:MonitorConflict;
  reviewProgress?:{basis:string;selfCited:boolean};
  readonly kind:IssueKind;
  readonly refs:string[];
  readonly code:Code;
  readonly field:string;
  constructor(kind:IssueKind,message:string,refs:string[]=[],code:Code=kind,
    field:string=kind==="reference"?"refs":kind==="plan"?"plan":"body"){
    super(message);
    this.kind=kind;
    this.refs=refs;
    this.code=code;
    this.field=field;
  }
}

const recovery={
  protocol:"Correct only the invalid field using the action schema. Preserve the judgment.",
  reference:"Use the supplied directory and access lists. Read originals before citing missing details.",
  planning:"Check open questions and existing results. Change only the affected part.",
  monitor:"Check the referenced monitor, units and time. Retain risk protection.",
  authorization:"Keep the original authority. Wait for the owner.",
  identity:"Recheck the assigned identity before resuming.",
  evidence:"Revalidate the original evidence and scope before resuming.",
  risk:"Verify the risk result without repeating an execution.",
  external:"Reconcile the original receipt before any further action.",
  upstream:"Follow the service recovery policy.",
  unknown:"Investigate the original receipt.",
};

export function diagnose(error:unknown, stage:FailureStage, original?:string){
  const issue=error instanceof AnswerIssue?error:undefined;
  const code:Code=issue?.code??(stage==="risk"?"risk_check":stage==="execution"?"external_unknown":
    stage==="infer"?"provider":"unknown");
  const category=categories[code];
  const location:FailureStage=category==="protocol"?"parse":category==="monitor"?"monitor":
    category==="reference" || category==="evidence"?"reference":stage;
  return {code,category,stage:location,field:issue?.field,original,remedy:recovery[category],
    ...(issue?.monitorConflict?{monitorConflict:issue.monitorConflict}:{}),
    ...(issue?.repeated?{repeated:true}:{})};
}

export type Diagnosis=ReturnType<typeof diagnose>;
export function diagnosisOf(row:Receipt){
  return (row as Receipt & {diagnosis?:Diagnosis}).diagnosis;
}

export function conflictingExample(guide:string,answer:{text?:string;toolCalls?:unknown[]},issue:Diagnosis){
  if(issue.code!=="report_action" || answer.toolCalls?.length || !answer.text)return false;
  const example=guide.split("\n",2)[1];
  if(!example?.startsWith('{"kind":"report","action":"deliver","claim":"owner summary"'))return false;
  try{
    const parsed=JSON.parse(answer.text.trim().replace(/^```(?:json)?\s*/i,"").replace(/\s*```$/,""));
    return parsed?.kind==="report" && parsed.action==="deliver";
  }catch{return false;}
}

export function checkRefs(refs:string[],known:Set<string>,path="refs",available:readonly string[]=[],memory:readonly string[]=[]){
  const index=refs.findIndex(key=>!known.has(key));
  if(index<0)return;
  const key=refs[index],field=path==="uses"?"uses["+index+"].ref":path.endsWith(".ref")?path:path+"["+index+"]";
  if(available.includes(key))throw new AnswerIssue("reference",
    "Read the original from available before citing it. Use only evidence returned in this work.",[key],"unread_original",field);
  if(memory.includes(key))throw new AnswerIssue("reference",
    "A memory hint is not evidence. Use memory_read with access.memory, then cite its visible report ref.",[key],"memory_ref",field);
  throw new AnswerIssue("reference",
    "Replace this ref with a key in shown, a returned result ref or a visible question or decision ID. Nested IDs are not refs.",
    [key],"unknown_ref",field);
}

export function correctionKey(issue:AnswerIssue,work:Work,row:Receipt,available:string[]){
  const originals=(row as Receipt & {originals?:Record<string,string>}).originals;
  const evidence=[row.promptBoundary,work.revision,work.snapshot,work.wakeEvidence,work.correctionVersion,
    work.attached,work.evidence,work.expanded,work.recall?.items.map(i=>[i.ref,i.invalid,i.original,i.external?.revision]),
    Object.entries(originals??{}).sort(),[...available].sort()];
  // Different scheduled dates can fail independently. A relocated citation
  // with the same ref still represents the same semantic error.
  const path=/(^|\.)(at|deadline|reviewAt|expiresAt)$/.test(issue.field)?issue.field:issue.field.replace(/\[\d+\]/g,"[]");
  return createHash("sha256").update(JSON.stringify([issue.code,path,issue.message,[...issue.refs].sort(),evidence])).digest("hex");
}

type CorrectionTrace={correctionKey?:string;reviewProgress?:AnswerIssue["reviewProgress"]};
export function correctionTrace(issue:AnswerIssue,work:Work,row:Receipt,available:string[]){
  return {correctionKey:correctionKey(issue,work,row,available),reviewProgress:issue.reviewProgress};
}

export function correctionGate(prior:readonly CorrectionTrace[],attempt:CorrectionTrace){
  const match=prior.findLast(p=>p.correctionKey===attempt.correctionKey);
  if(match){
    const before=match.reviewProgress,after=attempt.reviewProgress;
    if(!before?.selfCited || after?.selfCited!==false || before.basis!==after.basis)return "repeated";
  }
  return prior.length>=2?"limit":"allow";
}

export function queueCorrection(m:Mandate,work:Work,issue:AnswerIssue,available:string[],ledger:Ledger,stage:FailureStage="parse"){
  const row=m.receipts.findLast(r=>r.work===work.id && r.kind==="model" && r.trigger!=="intake");
  if(!row?.result || !row.input || row.status!=="received" || work.stage || m.domain!=="investment" ||
     !["parse","plan","reference","monitor"].includes(stage))return false;
  if(m.receipts.some(r=>r.work===work.id && r.action==="沿用原答复" && r.ref===row.id))return false;
  const prior=m.receipts.filter(r=>r.work===work.id && r.kind==="event" && r.status==="correcting");
  if(prior.some(r=>r.ref===row.id))return false;
  const diagnosis=diagnose(issue,stage,row.id);
  if(["authorization","identity","evidence","external","risk","upstream"].includes(diagnosis.category))return false;
  const trace=correctionTrace(issue,work,row,available);
  const gate=correctionGate(prior as (Receipt & CorrectionTrace)[],trace);
  if(gate!=="allow"){
    issue.repeated=true;
    const reason=gate==="repeated"?"Same semantic error repeated after self-correction.":"Semantic correction budget exhausted for this work.";
    const problem={kind:"monitor_protocol_defect",reason,diagnosis,attempts:prior.length,original:row.id};
    work.correction={attempt:prior.length,kind:"defect",reason,read:[],original:row.id};
    work.problem=reason;
    work.state="blocked";
    const event=receipt(m,work,{kind:"event",action:"缺陷处置",status:"queued",ref:row.id,
      input:row.result,result:ledger.artifact(problem)});
    Object.assign(event,{diagnosis,...trace,defect:true});
    return true;
  }
  const mayRead=issue.code==="unread_original" || issue.code==="review_original";
  const read=mayRead?[...new Set(issue.refs.filter(key=>available.includes(key)))]:[];
  if(read.length){
    work.activeRead=read;
    work.expanded=[...new Set([...(work.expanded??[]),...read])];
  }
  const reason=/^[\x20-\x7e\n]+$/.test(issue.message)?issue.message.slice(0,300):diagnosis.remedy;
  const feedback={attempt:prior.length+1,kind:issue.kind,reason,read,...diagnosis,original:row.id};
  work.correction=feedback;
  const event=receipt(m,work,{kind:"event",action:"自纠 "+feedback.attempt+" · "+diagnosis.code,
    status:"correcting",ref:row.id,input:row.result,result:ledger.artifact(feedback)});
  Object.assign(event,{diagnosis,...trace});
  delete work.savedReport;
  work.state="ready";
  return true;
}
