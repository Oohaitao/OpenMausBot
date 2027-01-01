import { canUseSkills,registeredSkills,resolveSkill } from "./research-scope.ts";
import { pairedPrefix,runPairedProgram,type ProgramRequest } from "./paired-research.ts";
import { createHash } from "node:crypto";
import { canRun } from "../../shared/agency.ts";
import type { Discovery, Holding, Intelligence, Mandate, Observation, Report, ResearchSkill, Risk, Study, Work } from "../../shared/agency.ts";
import { householdReserve } from "../life/commitments.ts";
import type { Host, NativeRequest } from "./host.ts";
import { current, enqueue, id, receipt, type Ledger } from "./ledger.ts";
import { INTENT_PROTOCOL, canonicalTargets } from "./intent.ts";
import { AnswerIssue, checkRefs } from "./correction.ts";
import { memoryDirectory, resolveSource, sameCutoff, type Access } from "./evidence-access.ts";
import { recordUsage, triggerOf } from "./efficiency.ts";
import type { KnowledgeBase } from "./knowledge.ts";
import type { Job } from "./reasoning.ts";
import { requestNautilusSim, simRequestSchema, simTrade, sameOrder, type SimulationPolicy, type SimulationRequest } from "../routes/nautilus-sim-tool.ts";
import { availableMethod, paperWork } from "./records.ts";
import { authorizedLead } from "./role-bindings.ts";
import { isEnglishMemory } from "../memory-language.ts";
import { paperDomain } from "../shared-memory.ts";
import { fieldBatches, fieldKey, projectFields, type FieldJob } from "./field-batch.ts";

export const ready=(m:Mandate,w:Work)=>canRun(m,w) && w.state==="running" && current(m).version===w.revision;
export const fingerprint=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
export const shortError=(e:unknown)=>e instanceof AnswerIssue?"判断未通过校验 · "+e.code+" · "+e.field:e instanceof Error && !(e instanceof SyntaxError) && /[一-龥]|^professional_/.test(e.message)
  ?e.message.slice(0,240):"未能核对这次结果，请查看原件";

const resumableReads=new Set(["snapshot","market","fields","evidence","discover","intelligence","study","risk"]);

export function interruptReads(m:Mandate,w:Work){
  for(const prior of m.receipts){
    if(prior.work!==w.id || prior.kind!=="tool" || prior.status!=="requested" || prior.result ||
      !prior.input || !resumableReads.has(prior.action))continue;
    prior.status="interrupted";
    receipt(m,w,{kind:"event",action:prior.action,status:"interrupted",ref:prior.id,input:prior.input});
  }
}

export function paperExposure(state:Record<string,unknown>){
  if(!Array.isArray(state.positions) || !Array.isArray(state.open_orders))return;
  const rows=[...state.positions,...state.open_orders];
  if(rows.some(r=>!r || typeof r!=="object" || !r.symbol || !r.side || !(Number(r.quantity)>0)))return;
  return rows.map(r=>[r.symbol,r.side,r.quantity,r.client_order_id,r.order_type,r.status,
    r.stop_order_id,r.stop_price,r.take_profit_price,r.limit_price,r.reduce_only]).sort();
}

export function researchJobs(ledger:Ledger,host:Host,memory?:KnowledgeBase) {
  function funds(m:Mandate,w:Work) {
    const minimum=householdReserve(m,ledger.all(),Date.now());
    if(w.scenario)minimum.reserve=Math.max(minimum.reserve,w.scenario.reserve);
    return minimum;
  }
  async function tool<T>(m:Mandate,w:Work,name:string,args:object,snapshot?:string) {
    if(!m.owner || m.domain!=="investment")throw new Error("需要已绑定的投资账户");
    const input=ledger.artifact({...args,...(snapshot?{snapshot}:{})});
    const completed=m.receipts.findLast(r=>r.work===w.id && r.kind==="tool" && r.action===name && r.input===input && r.status==="returned");
    if(completed?.result && w.stage && name!=="risk" &&
      (name!=="program" || ledger.read<{status:string}>(completed.result).status==="COMPLETED")){
      receipt(m,w,{kind:"tool",action:name,status:"reused",input,result:completed.result});
      return ledger.read<T>(completed.result);
    }
    const prior=resumableReads.has(name)?m.receipts.findLast(r=>
      r.work===w.id && r.kind==="tool" && r.action===name && r.input===input):undefined;
    const row=receipt(m,w,{kind:"tool",action:name,status:"requested",input,
      ref:prior?.status==="interrupted"?prior.id:undefined});
    ledger.save(m);
    try {
      const values=args as ProgramRequest;
      const result=name==="program" && values.code?.startsWith(pairedPrefix) && snapshot
        ?runPairedProgram(ledger.read<Observation>(snapshot),values) as T
        :await host.tool<T>(m.owner,name,snapshot?{...args,snapshot:ledger.read(snapshot)}:args);
      row.result=ledger.artifact(result);row.status="returned";
      return result;
    } catch(e) {
      row.status="unavailable";
      throw new Error("投资工具未能交付 · "+name+" · "+shortError(e));
    } finally {
      row.elapsedMs=Date.now()-row.at;ledger.save(m);
    }
  }

  // A supplement is evidence only. A new exposure always uses the owner's
  // original pool and verified account snapshot, never a synthetic balance.
  function riskInput(w:Work,targets:Holding[]) {
    const initial=ledger.read<Observation>(w.snapshot!);
    const missing=targets.filter(t=>!initial.scope.products.includes(t.product));
    if(!missing.length)return w.snapshot!;
    const instruments=[...initial.instruments];
    for(const t of missing){
      const supplement=w.evidence?.map(hash=>ledger.read<Observation & {origin?:string}>(hash))
        .find(o=>o.origin===initial.id && o.as_of===initial.as_of && o.scope.interval===initial.scope.interval &&
          o.instruments.some(i=>i.product.id===t.product));
      const item=supplement?.instruments.find(i=>i.product.id===t.product);
      if(!item || !w.targetMarkets?.includes(item.product.market) ||
        w.requestScope?.products.length && !w.requestScope.products.includes(t.product))
        throw new Error("目标缺少本资金池同周期、同截止时间的可核对证据");
      instruments.push(item);
    }
    const composite={...initial,instruments,base_snapshot:initial.id,evidence:w.evidence,
      scope:{...initial.scope,products:instruments.map(i=>i.product.id)}};
    return ledger.artifact({...composite,id:fingerprint(composite)});
  }
  async function assess(m:Mandate,w:Work,targets:Holding[],expiresAt?:number, refreshed?:string) {
    const parent=w.parent?m.work.find(a=>a.id===w.parent)!:w;
    const key=refreshed??riskInput(parent,targets);
    const validated=targets.length?canonicalTargets(ledger.read<Observation>(key),targets).map(row=>row.target):[];
    const settings={...funds(m,parent),targets:validated,intent_protocol:INTENT_PROTOCOL,
      current_exposure:!parent.revisit && !parent.scenario,assessment_scope:parent.assessmentScope??current(m).profile.assessmentScope??"ACCOUNT",
      expires_at:expiresAt && Math.floor(expiresAt/1000)};
    // 账户边界和授权可随时变更。保留历史回执，每次正式判断按现值核算。
    if(!refreshed && key!==parent.snapshot)receipt(m,w,{kind:"tool",action:"合并同一时点的目标证据",status:"read",result:key});
    return tool<Risk>(m,w,"risk",settings,key);
  }

  function skills(m:Mandate) {
    return registeredSkills(m,ledger.all());
  }
  function registerMethod(m:Mandate,parent:Work,job:Extract<Job,{kind:"remember_method"}>,shown:Record<string,unknown>) {
    const sample=m.work.find(a=>a.id===job.ref && a.state==="done" && a.artifact);
    const from=sample && m.work.find(w=>w.id===sample.parent);
    const profile=current(m).profile;
    if(!profile.memory || parent.scenario || parent.revisit || parent.once || !sample?.artifact || !sample.snapshot || !from ||
      !Object.hasOwn(shown,job.ref) || from.id!==parent.id && !availableMethod(m,sample) ||
      from.scenario || from.revisit || from.once || paperWork(m,from.id) || sample.inputs?.sourceMode==="later" || !["fields","research","program","evidence","intelligence"].includes(sample.stage??"") ||
      !m.revisions.some(r=>r.version===sample.revision && r.profile.agent===profile.agent &&
        r.profile.market?.pool===profile.market?.pool))
      throw new AnswerIssue("reference","Select a visible successful research result in this mandate.",[job.ref],"unread_original","ref");
    const output=ledger.read<Record<string,unknown>>(sample.artifact);
    if(output.error || output.status && !["COMPLETED","OK","AVAILABLE","SUCCESS"].includes(String(output.status)) ||
       output.nonfinite_values || sample.stage==="fields" && !(Array.isArray(output.rows) && output.rows.length))
      throw new AnswerIssue("reference","The source result was unsuccessful or incomplete.",[job.ref]);
    const code=sample.stage==="program"?String(sample.inputs?.code??""):undefined;
    if(sample.stage==="program" && (!code || output.status!=="COMPLETED" || !output.result || !output.runtime ||
      output.code_hash!==createHash("sha256").update(code).digest("hex")))
      throw new AnswerIssue("reference","The successful source code cannot be verified.",[job.ref]);
    const prior=m.skills?.find(s=>s.name===job.name && s.version===job.version) ??
      skills(m).find(({skill:s})=>s.name===job.name && s.version===job.version);
    if(prior)throw new AnswerIssue("plan","This name and version already exist. Choose a new version to revise it.");
    const obs=ledger.read<Observation>(sample.snapshot);
    const format=JSON.stringify([obs.scope.interval,obs.scope.include.slice().sort(),
      obs.instruments.map(i=>[i.product.market,i.product.kind,i.product.currency])]);
    const skill:ResearchSkill={name:job.name,version:job.version,question:sample.task,work:sample.id,at:Date.now(),
      source:code?String(output.code_hash):sample.artifact,status:"available",sample:sample.artifact,usage:0,
      params:{applies:job.applies,invalidIf:job.invalidIf,method:job.method,kind:sample.stage,
        origin:from.observationOnly || from.trigger==="attention"?"recovery":"research",candidate:true},
      ...(code?{code,format,outputFields:Object.keys(output.result as object).sort(),
        ...(code.startsWith(pairedPrefix)?{inputs:(sample.inputs?.saveAs as {inputs?:ResearchSkill["inputs"]})?.inputs,
          signature:output.signature as ResearchSkill["signature"]}:{}),
        dependsOn:String(output.version),runtime:fingerprint(output.runtime)}:{})};
    return skill;
  }
  function saveMethod(m:Mandate,parent:Work,w:Work,job:Extract<Job,{kind:"remember_method"}>){
    const candidate=w.inputs?.candidate as ResearchSkill|undefined;
    const prior=m.receipts.find(r=>r.work===w.id && r.action==="remember_method" && r.status==="recorded");
    if(prior?.result){w.artifact=prior.result;return;}
    if(!candidate || !current(m).profile.memory || parent.revisit || parent.scenario || parent.once ||
      skills(m).some(({skill:s})=>s.name===candidate.name && s.version===candidate.version))
      throw new Error("方法版本已存在或当前不允许登记");
    const sample=m.work.find(a=>a.id===job.ref && a.artifact===candidate.sample && a.state==="done");
    if(!sample || sample.parent!==parent.id && !availableMethod(m,sample))throw new Error("原始方法已失效");
    (m.skills??=[]).push(candidate);
    w.artifact=ledger.artifact({ref:job.ref,name:job.name,version:job.version,source:candidate.source,
      status:"candidate",executable:!!candidate.code,origin:candidate.params?.origin});
    receipt(m,w,{kind:"event",action:"remember_method",status:"recorded",ref:job.ref,result:w.artifact});
  }
  // A current grant permits a separate experiment. It never registers a tool on a regular decision.
  function simulationAuthority(m:Mandate,w:Work) {
    const {profile,version}=current(m);
    const destination=w.replyTo??profile.delivery;
    if(m.domain!=="investment" || !m.owner || m.status!=="active" || w.revision!==version ||
      w.revisit || w.scenario || w.once || w.parent || w.stage || w.riskReview || destination && destination.chat<=0 ||
      !profile.market || profile.until && profile.until<=Date.now())return;
    const role=host.simulation?.(profile.agent,m.id,version,m.owner);
    if(role==="trade" && !authorizedLead(host,profile.agent))return "read";
    return role;
  }

  function experimentAccess(m:Mandate,w:Work) {
    if(w.trigger==="paper" || w.observationOnly || ["research","review","risk"].includes(w.trigger??"") ||
      !w.snapshot || paperWork(m,w.id))return;
    return simulationAuthority(m,w);
  }

  function requestExperiment(m:Mandate,w:Work,view:Report,purpose:string) {
    const access=experimentAccess(m,w);
    if(!access || !m.owner || !m.work.includes(w) || w.state!=="done" || view.work!==w.id || view.revision!==w.revision ||
      view.withdrawn || view.corrections?.some(c=>c.effect!=="same") || !m.views.includes(view) ||
      !isEnglishMemory(purpose) || purpose.length>500)return;
    return enqueue(m,"paper-experiment:"+w.id,purpose.trim(),{
      trigger:"paper",original:view.id,observationOnly:true,snapshot:w.snapshot,context:w.context,replyTo:w.replyTo,
      paperExperiment:{source:w.id,owner:m.owner,agent:current(m).profile.agent,access},
    });
  }

  function simulationAccess(m:Mandate,w:Work) {
    if(w.trigger!=="paper")return;
    const role=simulationAuthority(m,w);
    if(!role)return;
    const experiment=w.paperExperiment;
    if(!experiment){
      // Exposure changes can be reconciled independently, without granting new orders.
      const change=m.receipts.find(r=>r.kind==="event" && r.work===w.id && r.action==="paper_change");
      if(change?.result && ledger.read<{domain:string}>(change.result).domain===paperDomain)return "read";
      return;
    }
    const source=m.work.find(a=>a.id===experiment.source);
    const original=m.views.find(v=>v.id===w.original && v.revision===w.revision && v.work===source?.id);
    if(!source || source.state!=="done" || !original || original.withdrawn || original.corrections?.some(c=>c.effect!=="same") ||
      experiment.owner!==m.owner || experiment.agent!==current(m).profile.agent || w.event!=="paper-experiment:"+source.id ||
      source.snapshot!==w.snapshot || !isEnglishMemory(w.task) || w.task.length>500)return;
    const grant=experimentAccess(m,source);
    if(!grant)return;
    return role==="trade" && experiment.access==="trade" && grant==="trade"?"trade":"read";
  }

  const settled=new Map<string,string>();
  async function checkPaper(m:Mandate) {
    if(!host.simulation || m.domain!=="investment" || m.status!=="active")return;
    const {version,profile}=current(m);
    const latest=()=>m.work.findLast(j=>j.revision===version && j.stage==="nautilus_sim" && j.state==="done" &&
      j.artifact && ["order","cancel"].includes(String((j.inputs?.request as SimulationRequest)?.action)));
    const source=latest();
    if(!source?.artifact || settled.get(m.id)===source.id)return;
    const parent=m.work.find(j=>j.id===source.parent);
    if(!parent || !["done","blocked"].includes(parent.state))return;
    const allowed=()=>current(m).profile===profile && !!simulationAuthority(m,parent) &&
      (!profile.until || profile.until>Date.now()) && latest()===source;
    if(!allowed())return;
    const prior=m.receipts.findLast(r=>r.action==="paper_change" && r.kind==="event" && r.ref===source.id);
    const last=ledger.read<{domain:string;reply:Record<string,unknown>}>(prior?.result??source.artifact);
    if(last.domain!==paperDomain || !last.reply)return;
    const before=paperExposure(last.reply);
    if(before && !before.length){settled.set(m.id,source.id);return;}
    const response=await requestNautilusSim({allowed,canWrite:()=>false,callerId:()=>profile.agent,active:()=>{},
      signal:AbortSignal.timeout(3000)},{action:"state"});
    if(!allowed() || response.status!==200 || response.body.account_id!=="sim-nautilus-1")return;
    const after=paperExposure(response.body);
    if(!after || JSON.stringify(before)===JSON.stringify(after))return;
    const event="paper:"+(prior?.id??source.id)+":"+fingerprint(after);
    if(m.work.some(j=>j.event===event))return;
    const original=m.views.find(v=>v.work===parent.id && !v.withdrawn)?.id;
    const w=enqueue(m,event,"Paper exposure changed. Reconcile fills and protection, review the outcome and decide what follows.",
      {trigger:"paper",original,replyTo:parent.replyTo,observationOnly:true,snapshot:parent.snapshot,context:parent.context});
    receipt(m,w,{kind:"event",action:"paper_change",status:"observed",ref:source.id,
      result:ledger.artifact({domain:paperDomain,observedAt:new Date().toISOString(),reply:response.body})});
    ledger.save(m);
  }

  async function simulate(m:Mandate,w:Work,parent:Work,request:SimulationRequest){
    const agent=current(m).profile.agent;
    const input=ledger.artifact(request);
    const prior=m.receipts.findLast(r=>r.kind==="tool" && r.work===w.id && r.action==="nautilus_sim" && r.input===input);
    if(prior?.result && prior.status==="returned"){
      w.artifact=prior.result;
      return;
    }
    const reconcile=!!prior && simTrade(request);
    const row=receipt(m,w,{kind:"tool",action:"nautilus_sim",status:"requested",input,ref:prior?.id});
    ledger.save(m);
    // Interrupted pre-upgrade orders may only query their original receipt.
    const access=()=>ready(m,w) && parent.state==="waiting" && current(m).profile.agent===agent &&
      (reconcile && parent.trigger!=="paper"?simulationAuthority(m,parent):simulationAccess(m,parent));
    const response=await requestNautilusSim({
      allowed:()=>!!access(),canWrite:()=>access()==="trade",callerId:()=>agent,active:()=>{},
      accountRisk:async()=>{
        const pool=current(m).profile.market?.pool;
        if(!access() || !m.owner || !pool)throw new Error("REPLAY_ACCOUNT_UNBOUND");
        return host.tool<SimulationPolicy>(m.owner,"replay-risk",{pool});
      },
      signal:AbortSignal.timeout(request.action==="backtest" || request.action==="catalog_sync"?120_000:20_000),
    },request,reconcile);
    if(request.action==="fills" && response.status===200 && Array.isArray(response.body.orders) && access()){
      for(const pending of m.work){
        if(pending.stage!=="nautilus_sim" || pending.state!=="unknown" || pending.revision!==w.revision)continue;
        const item=simRequestSchema.safeParse(pending.inputs?.request);
        if(!item.success || !simTrade(item.data))continue;
        const intent=item.data;
        const order=response.body.orders.find(o=>o && sameOrder(o,intent,agent));
        if(!order)continue;
        receipt(m,pending,{kind:"tool",action:"nautilus_sim",status:"reconciled",ref:row.id,
          result:ledger.artifact({domain:paperDomain,reconciled:true,order})});
        pending.state="done";
        pending.finished=Date.now();
        delete pending.problem;
      }
    }
    const observedAt=new Date().toISOString();
    const reviewWrite=request.action==="fills" && response.status===200 && access() && current(m).profile.memory
      ?await memory?.paperReceipt(response.body.trades):undefined;
    const uncertain=response.uncertain || reconcile && response.status!==200;
    const state=uncertain?"unknown":response.status>=400?"blocked":"done";
    row.status=uncertain?"unknown":state==="done"?"returned":"rejected";
    row.elapsedMs=Date.now()-row.at;
    row.result=ledger.artifact({domain:paperDomain,action:request.action,status:response.status,
      observedAt,uncertain:!!uncertain,reviewWrite,reply:response.body});
    if(ready(m,w)){
      w.artifact=row.result;
      w.state=state;
      w.finished=Date.now();
      if(state!=="done")w.problem=uncertain?"Simulation result unknown. Check state and fills. Do not resend.":"Simulation rejected. Inspect reply.";
    }
    ledger.save(m);
  }
  function handoff(m:Mandate,parent:Work,jobs:Job[],shown:Record<string,unknown>,access?:Access,available:readonly string[]=[]) {
    if(!parent.snapshot && parent.trigger!=="paper")throw new Error("研究需要已冻结的投资输入");
    if(parent.trigger==="paper" && jobs.some(job=>job.kind!=="nautilus_sim"))
      throw new AnswerIssue("reference","Only the simulator is available in a paper task.");
    const known=new Set(Object.keys(shown));
    const readyJobs=jobs.map((job,index)=>{
      const path=jobs.length===1?"":"jobs["+index+"].";
      const stage:Work["stage"]=job.kind==="study"?"research":job.kind;
      if(job.kind==="skill"){
        resolveSkill(canUseSkills(current(m).profile.memory,parent),skills(m).map(row=>row.skill),job.name,job.version);
        if(job.sourceMode==="later")throw new AnswerIssue("reference","Use a same-cutoff source for a skill.");
      }
      if(job.kind==="measure")canonicalTargets(ledger.read<Observation>(riskInput(parent,job.targets)),job.targets);
      if(job.kind==="nautilus_sim"){
        const role=simulationAccess(m,parent);
        const request=job.request;
        if(!role || simTrade(request) && role!=="trade")throw new AnswerIssue("reference","Simulation action unavailable for this identity or work.");
        if(simTrade(request)){
          const matches=(data:unknown)=>{
            const prior=simRequestSchema.safeParse(data);
            return prior.success && simTrade(prior.data) && prior.data.action===request.action &&
              prior.data.client_order_id===request.client_order_id;
          };
          const conflict=m.work.find(c=>c.stage==="nautilus_sim" && matches(c.inputs?.request));
          if(conflict || jobs.slice(0,index).some(j=>j.kind==="nautilus_sim" && matches(j.request)))
            throw new AnswerIssue("repeat","This simulation ID already has an intent. Check state and fills before any new action.");
          if(m.work.some(c=>c.stage==="nautilus_sim" && c.state==="unknown" &&
            (c.inputs?.request as SimulationRequest)?.action==="order") && request.action==="order" && !request.reduce_only)
            throw new AnswerIssue("reference","An earlier simulation order is unconfirmed. Reconcile its receipt before adding exposure.");
        }
      }
      if(job.kind==="memory_read"){
        const {refs}=memoryDirectory(parent,ref=>!!memory?.visibleRef(m,ref,parent));
        const item=parent.recall?.items.find(i=>i.ref===job.ref);
        if(!current(m).profile.memory || !memory || memory.state()==="unavailable" || !refs.includes(job.ref) ||
          job.next && !(item?.external?.more && item.original))
          throw new AnswerIssue("reference","Use a visible access.memory reference. next requires the last original with more pages.",
            [job.ref],"memory_ref",path+"ref");
      }
      const task=job.kind==="remember_method"?"Save candidate "+job.name:job.kind==="nautilus_sim"?"Simulation "+job.request.action:job.kind==="memory_search"?"补查记忆 "+job.query:job.kind==="memory_read"?"读取共享原文":
        job.kind==="fields"?"冻结字段 · "+job.product+" · "+job.group+" · "+job.fields.join("、"):
        "question" in job?job.question:job.kind==="evidence"?job.purpose:
        job.kind==="discover"?"查找线索 "+job.query:job.kind==="intelligence"?"查询公开情报 "+job.query:"测算组合影响";
      const refs="refs" in job?job.refs:[];
      checkRefs(refs,known,path+"refs",available,access?.memory);
      const source=resolveSource(m,parent,job,ledger,access);
      let originalCode:string|undefined;
      if(job.kind==="program"){
        if(!!job.code===!!job.fromMethod)throw new AnswerIssue("format","请提供 code 或已读方法的 fromMethod，二选一");
        if(job.fromMethod){
          const ref=job.fromMethod;
          const origin=m.work.find(a=>a.id===ref && a.stage==="program" && a.state==="done");
          const sample=shown[ref] as {code?:string;codeHash?:string}|undefined;
          if(!origin?.artifact || !sample?.code || sample.code!==origin.inputs?.code ||
            !availableMethod(m,origin) ||
            sample.codeHash!==createHash("sha256").update(sample.code).digest("hex") ||
            ledger.read<{code_hash:string}>(origin.artifact).code_hash!==sample.codeHash)
            throw new AnswerIssue("reference","Read the original method and check the version before reusing it.",[ref],"unread_original",path+"fromMethod");
          originalCode=sample.code;
        }
      }
      const candidate=job.kind==="remember_method"?registerMethod(m,parent,job,shown):undefined;
      const inputs={...job,...(candidate?{candidate}:{}),...(originalCode?{code:originalCode}:{}),...(refs.length?{evidence:Object.fromEntries(refs.map(k=>[k,shown[k]]))}:{})};
      const base="job:"+parent.id+":"+fingerprint({job,source});
      // Prices, protection and fills can change outside this work, including on a stop trigger.
      const turn=job.kind==="nautilus_sim" && ["state","health","fills"].includes(job.request.action) &&
        m.receipts.findLast(r=>r.work===parent.id && r.kind==="model" && r.status==="received" && r.trigger!=="intake");
      const event=turn?base+":turn:"+turn.id:base;
      return {stage,task,inputs,event,source};
    });
    const ids=new Set<string>();
    for(const item of readyJobs){
      const old=m.work.find(a=>a.event===item.event);
      if(old) {
        if(!["done","blocked","cancelled","unknown"].includes(old.state))ids.add(old.id);
        else receipt(m,parent,{kind:"tool",action:"这项工作已有回执，请使用原件或补查缺项",status:"reused",ref:old.id,result:old.artifact});
        continue;
      }
      const child=enqueue(m,item.event,item.task,{parent:parent.id,stage:item.stage,inputs:item.inputs,snapshot:item.source,
        trigger:item.stage,question:parent.question,topic:parent.topic,tradeListRevision:parent.tradeListRevision});
      ids.add(child.id);
    }
    const study=readyJobs.find(j=>"question" in j.inputs && j.inputs.question && !["delegate","cli"].includes(j.stage));
    if(!parent.researchQuestion && study && "question" in study.inputs){
      const origin=m.work.find(c=>c.event===study.event);
      if(origin)parent.researchQuestion={text:study.inputs.question,source:"tool",ref:origin.id};
    }
    parent.dependencies=[...ids];

    if(!ids.size)
      throw new AnswerIssue("repeat","这项工作已有回执。请使用 results 中的原件或改查缺项，勿重复请求");
    parent.state=ids.size?"waiting":"ready";
    ledger.save(m);
  }
  function settle(m:Mandate,w:Work) {
    const parent=m.work.find(row=>row.id===w.parent);
    if(!parent || parent.state!=="waiting" || !(parent.dependencies?.includes(w.id) || parent.dependency===w.id))return;
    receipt(m,parent,{kind:"event",action:w.problem??"收到工作成果",status:w.state==="done"?"received":w.state,ref:w.id,result:w.artifact});
    const pending=(parent.dependencies??[parent.dependency]).some(key=>m.work.some(a=>a.id===key &&
      ["waiting","ready","running"].includes(a.state)));
    if(!pending){parent.state="ready";delete parent.dependencies;delete parent.dependency;}
  }
  async function native(m:Mandate,w:Work,parent:Work,job:Extract<Job,{kind:"delegate"|"cli"}>) {
    if(!host.native || parent.revisit || parent.scenario)throw new Error("本次范围未启用外部交接");
    const agent=current(m).profile.agent;
    const executor=job.kind==="cli"?agent:job.agent;
    if(job.kind==="delegate" && (agent===executor || (!w.native && !host.agents().some(a=>a.id===executor && a.canDelegate))))
      throw new Error("该协作者当前无法接收委派，请核对暂停状态与原会话模型");
    const r=m.receipts.find(a=>a.work===w.id && a.kind==="model")??
      receipt(m,w,{kind:"model",action:w.task,status:"requested",source:job.kind==="cli"?"cli":"api",
        trigger:triggerOf(w),input:ledger.artifact(w.inputs)});
    const req:NativeRequest={id:w.id,agent,executor,kind:job.kind,title:w.task.slice(0,100),text:w.task+"\n交付要求："+job.criteria,
      data:w.inputs?.evidence as object|undefined,attribution:{mandate:m.id,work:w.id,parent:w.parent,
        question:w.question,event:w.event,trigger:triggerOf(w),receipt:r.id},
      ...(job.kind==="cli"?{difficulty:job.difficulty,engine:job.engine}:{})};
    ledger.save(m);
    let output;
    try { output=await host.native(req,w.native); }
    catch(e){r.status="unavailable";r.usageStatus="unavailable";throw e;}
    w.native=output.job;
    const {status,selection,runId}=output.job;
    r.request=runId??output.job.taskId;r.model=selection;r.actualModel=output.actualModel;
    if(status==="accepted" || status==="running"){
      if(ready(m,w))w.state="waiting";
      return;
    }
    recordUsage(r,output.usage,r.at);
    if(output.usageStatus)r.usageStatus=output.usageStatus;
    r.status=status==="done"?"received":status;
    w.artifact=r.result=ledger.artifact(output);
    if(!ready(m,w))return;
    if(status==="unknown"){w.state="unknown";w.problem=output.error;return;}
    if(status==="failed")throw new Error(output.error??"交办未完成，原件已保留");
  }

  async function calculation(m:Mandate,w:Work,parent:Work,job:Extract<Job,{kind:"study"|"program"|"skill"}>) {
    const observation=ledger.read<Observation>(w.snapshot!);
    if(job.kind==="study" && !observation.instruments.some(i=>i.data.bars?.length && i.product.id===job.product))
      throw new Error("本次观察没有已采集的历史样本，略过此项实验");
    if(job.kind==="study") {
      if(!observation.scope.products.includes(job.product) || !observation.scope.include.includes("bars"))
        throw new Error("请先按原始时点补查该产品行情");
      const result=await tool<Study>(m,w,"study",job,w.snapshot);
      if(!ready(m,w))return;
      const prior=ledger.all().filter(a=>a.owner===m.owner).flatMap(a=>a.studies)
        .filter(s=>s.work!==w.id && s.product.id===result.product.id && s.sample_bounds && result.sample_bounds &&
          s.sample_bounds[0]<result.sample_bounds[1] && result.sample_bounds[0]<s.sample_bounds[1]);
      const study={...result,id:id(),questionId:w.question??parent.id,at:Date.now(),work:w.id,parent:parent.id,
        attempts:prior.length+1,overlapping:prior.length>0};
      const q=m.questions.find(row=>row.id===w.question);
      if(q)q.study=study.id;
      m.studies.push(study);w.artifact=ledger.artifact(study);
      return;
    }
    if(job.kind==="program" && job.fromMethod){
      const origin=m.work.find(a=>a.id===job.fromMethod && a.stage==="program" && a.state==="done");
      if(!origin || origin.inputs?.code!==job.code || !availableMethod(m,origin))
        throw new AnswerIssue("reference","The method source is no longer valid.",[job.fromMethod],"revoked","fromMethod");
    }
    const registry=skills(m);
    const bound=job.kind==="skill"?resolveSkill(canUseSkills(current(m).profile.memory,parent),
      registry.map(row=>row.skill),job.name,job.version):undefined;
    const prior=bound?registry.find(row=>row.skill===bound):undefined;
    if(job.kind==="skill" && (job.sourceMode==="later" || !prior))throw new Error("技能需要同一时点的可核对来源");
    const code=job.kind==="program"?job.code:prior?.skill.code;
    if(!code)throw new Error("此版本尚无成功样本或已停用，请重新取得可复算方法");
    const inputs=job.kind==="program"?job.saveAs?.inputs:prior?.skill.inputs;
    if(job.kind==="program" && job.saveAs && !inputs)throw new AnswerIssue("format","保存技能必须声明 saveAs.inputs");
    if(job.product && inputs?.inputMode!=="single"){
      if(job.kind!=="program" || inputs || !observation.instruments.some(i=>i.product.id===job.product))
        throw new Error("所选产品与技能输入或原始快照不匹配");
      const selected=observation.instruments.filter(i=>i.product.id===job.product);
      if(selected.length!==1)throw new Error("同一快照内产品必须唯一");
      if(observation.instruments.length>1){
        const subset={...observation,origin:observation.id,instruments:selected,scope:{...observation.scope,products:[job.product]}};
        w.sourceSnapshot=w.snapshot;
        w.snapshot=ledger.artifact({...subset,id:fingerprint(subset)});
      }
    }
    if(prior) {
      // 仅未声明依赖的旧版本沿用原始整包格式。
      const compatible=inputs?!!prior.skill.signature:prior.skill.format===JSON.stringify([
        observation.scope.interval,observation.scope.include.slice().sort(),
        observation.instruments.map(i=>[i.product.market,i.product.kind,i.product.currency])]);
      if(!compatible)throw new Error("技能与成功样本的输入结构不同，需先适配");
      if(createHash("sha256").update(code).digest("hex")!==prior.skill.source)throw new Error("技能源码与原成功版本不一致");
    }
    const result=await tool<{status:string;error?:string;code_hash:string;dataset_hash:string;runtime?:object;
      result?:object;nonfinite_values?:number;signature?:Record<string,unknown>;products?:string[];version:string}>(
      m,w,"program",{code,question:job.question,inputs,product:job.product,expected:prior?.skill.signature},w.snapshot);
    w.artifact=ledger.artifact(result);
    if(!ready(m,w))return;
    if(prior && (prior.skill.status!=="available" ||
      resolveSkill(canUseSkills(current(m).profile.memory,parent),skills(m).map(row=>row.skill),
        prior.skill.name,prior.skill.version)!==prior.skill))
      throw new Error("计算期间技能版本已停用，请核对新版本");
    if(result.products)w.context={...observation.scope,products:result.products};
    // 不兼容的本次输入不代表已验证的方法失效。
    if(result.error?.startsWith("SKILL_") || result.error==="NO_VISIBLE_MARKET_INPUT") {
      const errors:Record<string,string>={SKILL_PRODUCT_SELECTION_REQUIRED:"请明确选择单一产品，组合研究需保留原顺序",
        SKILL_MISSING_FIELD:"样本缺少声明字段",SKILL_UNKNOWN_FIELD:"请使用支持的公开行情字段",
        SKILL_BARS_NOT_DECLARED:"请声明需要的 bars 字段",SKILL_TOO_FEW_BARS:"完整样本不足",
        SKILL_MISSING_UNIT:"缺少字段单位",SKILL_INCOMPATIBLE_INPUT:"周期、合约、单位或组合与原技能不匹配"};
      throw new Error(errors[result.error]??"没有可用的市场样本");
    }
    const fields=Object.keys(result.result??{}).sort();
    const signature=result.runtime?fingerprint(result.runtime):undefined;
    const matches=(!inputs || !!result.signature) && (!prior || result.code_hash===prior.skill.source &&
      (!prior.skill.dependsOn || result.version===prior.skill.dependsOn)) &&
      (!prior?.skill.outputFields || JSON.stringify(prior.skill.outputFields)===JSON.stringify(fields)) &&
      (!prior?.skill.runtime || signature===prior.skill.runtime);
    const ok=result.status==="COMPLETED" && fields.length>0 && matches && !result.nonfinite_values;
    const method=job.kind==="program"?job.saveAs:job;
    const learn=canUseSkills(current(m).profile.memory,parent) && !parent.once && job.sourceMode!=="later";
    if(method && learn) {
      host.recordSkill?.({agent:current(m).profile.agent,work:w.id,start:w.at,hash:result.code_hash,input:result.dataset_hash,
        name:method.name+"@"+method.version,error:ok?undefined:result.error??"输出口径或运行环境需要重新核对"});
    }
    if(prior && !parent.revisit && !parent.scenario) {
      if(ok)prior.skill.usage++;
      else if(result.status!=="UNAVAILABLE"){
        prior.skill.status="suspended";prior.skill.lastFailure=result.error??"输出口径或运行环境变化，需要新版本";
      }
      receipt(m,w,{kind:"tool",action:prior.skill.name,status:ok?"reused":result.status,ref:prior.skill.work,result:w.artifact});
      if(prior.owner!==m)ledger.save(prior.owner);
    }
    if(!ok && !prior && result.status==="COMPLETED") {
      receipt(m,w,{kind:"event",action:"存有缺失或非有限结果，本次仅供探索，不登记为可复用技能",status:"recorded"});
      return;
    }
    if(!ok)throw new Error("研究未产出可复用的结果 · "+(result.error??prior?.skill.lastFailure??result.status));
    if(job.kind!=="program" || !job.saveAs || !learn)return;
    const {name,version,applies}=job.saveAs;
    // 同批并行研究可能已经交回一个版本，保存前按最新目录判断。
    const currentSkills=skills(m);
    if(currentSkills.some(({skill})=>skill.name===name && skill.version===version)){
      receipt(m,w,{kind:"event",action:"保留已有版本，同名新脚本需另取版本号",status:"unchanged"});return;
    }
    const skill:ResearchSkill={name,version,question:job.question,source:result.code_hash,status:"available",work:w.id,usage:0,
      at:Date.now(),params:{applies},outputFields:fields,runtime:signature,code,inputs,signature:result.signature,sample:w.artifact,dependsOn:result.version};
    for(const row of currentSkills)if(row.skill.name===name && row.skill.status==="available"){
      row.skill.status="superseded";
      if(row.owner!==m)ledger.save(row.owner);
    }
    (m.skills??=[]).push(skill);
    receipt(m,w,{kind:"event",action:"保存已运行的方法 · "+name,status:"recorded",ref:version,result:w.artifact});
  }

  async function intelligence(m:Mandate,w:Work,parent:Work,job:Extract<Job,{kind:"intelligence"}>){
    const scope=ledger.read<Observation>(w.snapshot!);
    if(!scope.scope.include.includes("news"))throw new Error("委托未选择新闻来源");
    const prior=m.work.filter(a=>a.stage==="intelligence" && a.artifact && a.state==="done");
    const page=job.source?prior.find(a=>a.parent===parent.id && a.id===job.source && a.inputs?.query===job.query && !!a.inputs?.official===!!job.official):undefined;
    if(job.source && !page)throw new Error("原情报批次未找到，不能用当前资料翻旧页");
    const cutoff=page?ledger.read<Intelligence>(page.artifact!).as_of:parent.revisit?scope.as_of:undefined;
    const report=await tool<Intelligence>(m,w,"intelligence",{query:job.query,official:job.official,offset:job.offset,as_of:cutoff});
    const affected:NonNullable<Intelligence["affected"]>=[];
    // Compare only versions actually seen by this mandate. A restarted RSS
    // reader may have forgotten earlier sightings; the immutable ledger has not.
    const history=prior.map(a=>({work:a,report:ledger.read<Intelligence>(a.artifact!)}));
    const versions=history.flatMap(item=>item.report.items);
    for(const item of report.items){
      const matches=versions.filter(p=>p.story_id===item.story_id && p.first_seen_at<=report.as_of);
      const same=matches.filter(p=>p.id===item.id);
      if(same.length){
        item.first_seen_at=Math.min(item.first_seen_at,...same.map(p=>p.first_seen_at));
        item.available_at=Math.max(item.first_seen_at,item.published_at??0);
      }
      const earlier=matches.filter(p=>p.id!==item.id && p.available_at<item.available_at)
        .sort((a,b)=>b.available_at-a.available_at)[0];
      if(earlier){
        item.supersedes??=earlier.id;
        if(item.correction)item.correction_of??=earlier.id;
      }
    }
    for(const {work:a,report:old} of history) {
      for(const item of report.items) {
        const previous=old.items.find(p=>p.id!==item.id && (p.story_id===item.story_id ||
          p.id===item.correction_of || p.id===item.supersedes) && p.available_at<=item.available_at);
        if(!previous)continue;
        const view=m.views.find(v=>v.work===a.parent && v.uses.some(u=>u.ref===a.id));
        affected.push({work:a.id,view:view?.id,from:previous.id,to:item.id});
      }
    }
    w.artifact=ledger.artifact({...report,source_batch:report.id,id:fingerprint([report,affected]),affected,market_cutoff:scope.as_of,
      later:report.items.filter(i=>i.available_at>scope.as_of).map(i=>i.id)});
    if(!ready(m,w))return;
    for(const link of affected)if(link.view && !parent.once && !parent.revisit && !parent.scenario){
      const event="correction:"+link.view+":"+link.to;
      if(m.questions.some(q=>q.event===event))continue;
      const prior=m.views.find(v=>v.id===link.view);
      if(!prior || prior.withdrawn)continue;
      const q={event,id:id(),view:link.view,state:"investigating" as const,at:Date.now(),
        text:"原引用报道已更新，请核实对原判断的影响。原情报 "+link.work+"，新情报 "+w.id};
      m.questions.push(q);
      (parent.anchors??=[]).push(q.id);
      receipt(m,parent,{kind:"event",action:"核对原引用与更新",status:"linked",ref:link.view,result:w.artifact});
    }
  }

  const batch=fieldBatches();
  async function fields(m:Mandate,parent:Work,w:Work,job:FieldJob){
    const key=fieldKey(m,parent,w,job);
    let frozen:Observation|undefined;
    const read=(item:Work,query:FieldJob)=>{
      if(!ready(m,item) || parent.state!=="waiting")throw new Error("委托已更新");
      return tool(m,item,"fields",query,item.snapshot);
    };
    const project=(item:Work,query:FieldJob,raw:unknown,source:Work)=>{
      if(!ready(m,item) || parent.state!=="waiting")return;
      const result=projectFields(raw,frozen??=ledger.read<Observation>(item.snapshot!),query);
      if(!result)return;
      const hash=fingerprint(raw);
      const original=m.receipts.findLast(r=>r.work===source.id && r.kind==="tool" && r.action==="fields" && r.result===hash);
      if(!original)return;
      receipt(m,item,{kind:"tool",action:"fields",status:"projected",ref:original.id,
        input:ledger.artifact({...query,snapshot:item.snapshot}),result:ledger.artifact(result)});
      return result;
    };
    if(key){
      for(const prior of m.work){
        if(prior.parent!==parent.id || prior.stage!=="fields" || prior.state!=="done" || !prior.artifact ||
          prior.inputs?.kind!=="fields" || prior.snapshot!==w.snapshot)continue;
        const old=prior.inputs as FieldJob;
        if(!job.fields.every(k=>old.fields.includes(k)) || fieldKey(m,parent,prior,old)!==key)continue;
        const result=project(w,job,ledger.read(prior.artifact),prior);
        if(result)return result;
      }
    }
    return batch(key,{work:w,job},read,project);
  }

  async function run(m:Mandate,w:Work) {
    const parent=m.work.find(row=>row.id===w.parent);
    if(!parent || parent.state!=="waiting"){w.state="cancelled";return;}
    const job=w.inputs as Job;
    if(!job?.kind)throw new Error("原工作缺少可接续的工具参数，已保留原件");
    if(parent.trigger==="paper" && job.kind!=="nautilus_sim")throw new Error("模拟任务不得调用其他工具");
    if(job.kind==="nautilus_sim")return simulate(m,w,parent,job.request);
    if(job.kind==="remember_method")saveMethod(m,parent,w,job);
    else if(job.kind==="delegate" || job.kind==="cli")await native(m,w,parent,job);
    else if(job.kind==="memory_search" || job.kind==="memory_read") {
      if(!memory)throw new Error("本次未启用专业记忆");
      w.artifact=ledger.artifact(await memory.supplement(m,parent,job));
    }
    else if(job.kind==="intelligence")await intelligence(m,w,parent,job);
    else if(job.kind==="fields")w.artifact=ledger.artifact(await fields(m,parent,w,job));
    else if(job.kind==="measure")w.artifact=ledger.artifact(await assess(m,w,job.targets,job.expiresAt));
    else if(job.kind==="study" || job.kind==="skill" || job.kind==="program")await calculation(m,w,parent,job);
    else {
      const obs=ledger.read<Observation>(w.snapshot!);
      if(job.kind==="evidence"){
        const evidence=await tool<Observation>(m,w,"evidence",{...job,as_of:obs.as_of},w.snapshot);
        if(!sameCutoff(obs,evidence))throw new AnswerIssue("reference","The supplement does not match the frozen scope.",
          [],"revoked","source");
        w.artifact=ledger.artifact(evidence);
        if(ready(m,w) && parent.state==="waiting" && !parent.evidence?.includes(w.artifact))(parent.evidence??=[]).push(w.artifact);
      } else {
        const after=obs.discovery?.coverage.after??Math.max(0,obs.as_of-obs.scope.interval*obs.scope.lookback);
        w.artifact=ledger.artifact(await tool<Discovery>(m,w,"discover",{context:obs.scope,as_of:obs.as_of,after,query:job.query,offset:job.offset}));
      }
    }
    if(ready(m,w)) {w.state="done";w.finished=Date.now();}
  }
  return {tool,funds,assess,riskInput,handoff,settle,run,skills,experimentAccess,requestExperiment,simulationAccess,checkPaper};
}
export type Jobs=ReturnType<typeof researchJobs>;
