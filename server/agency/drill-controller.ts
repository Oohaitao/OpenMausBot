import { investmentMode, type AgentChoice, type InvestmentDefaults, type Mandate, type ManualDrill } from "../../shared/agency.ts";
import type { Host } from "./host.ts";
import { current, id, type Ledger } from "./ledger.ts";
import { checkDrillScope, drillLease, type DrillCommand } from "./runtime-drill.ts";
import { proofHash } from "./independence.ts";
import {boundReview} from "./review-evidence.ts";
import { runDrill } from "./drill-session.ts";
import type { DrillExperience } from "./drill-research.ts";
import { modelAllowed } from "./model-policy.ts";

export function drillSelection(agent:Pick<AgentChoice,"id"|"model">|undefined,
    saved:InvestmentDefaults|undefined,canInfer:Host["canInfer"]) {
  if(!agent || saved?.agent!==agent.id)return;
  const selection=saved.model??agent.model;
  if(selection && modelAllowed(selection.model) && canInfer?.(agent.id,selection))return selection;
}

const duration=180_000;
const retention=30*60_000;
export function manualDrills(ledger:Ledger,host:Host,owner:()=>number|undefined) {
  const lease=drillLease();
  const questions=new Map<string,string>();
  const methods=new Map<string,DrillExperience>();
  const busy=new Set<string>();
  function subject(m:Mandate,operator:number) {
    const p=current(m).profile,saved=host.defaults();
    const a=host.agents().find(agent=>agent.id===p.agent);
    const identity=host.identity?.(p.agent);
    const selection=drillSelection(a,saved,host.canInfer);
    if(owner()!==operator || m.owner!==operator || !host.available() || host.settingsError?.() ||
      !selection || !identity || identity.botId!==p.agent || saved?.agent!==p.agent ||
      !host.models().some(o=>o.instanceId===selection.instanceId && o.model===selection.model) ||
      m.work.some(w=>w.state==="running" || w.state==="ready" || w.repair?.status==="pending" ||
        w.repair?.status==="approved" || w.repair?.status==="running"))
      throw new Error("当前负责人、模型、授权或在途工作不允许演练");
    return {agent:p.agent,identityVersion:identity.version,selection,
      selectionHash:proofHash([selection,saved.tradeListRevision,p.market?.pool])};
  }
  function release(run:ManualDrill) {
    questions.delete(run.runId);
    lease.release(run.runId);
  }
  function status(run:ManualDrill) {
    const now=Date.now();
    const active=lease.current(run,now),armed=lease.armed(run,now);
    if(!active && !armed)release(run);
    const entry=methods.get(run.runId);
    if(entry && entry.expiresAt<=now)methods.delete(run.runId);
    return {runId:run.runId,group:run.group,state:run.state,armed,active,effectUses:run.effectUses,
      recallable:methods.has(run.runId),expiresAt:run.expiresAt,stop:run.stop,
      receipts:run.receipts.map(({kind,name,status,usage,at,endedAt,parent,ref,publicResult,citations})=>({
        kind,name,status,usage,at,endedAt,child:!!parent,ref,publicResult,citations}))};
  }
  function prepare(m:Mandate,operator:number,cmd:Extract<DrillCommand,{action:"prepare"}>) {
    const obs=checkDrillScope(m,operator,cmd.version,cmd.rootWork,ledger.read);
    const {agent,identityVersion,selectionHash}=subject(m,operator);
    const cutoff=cmd.cutoff??obs.as_of;
    if(cutoff>obs.as_of || cmd.effect==="withhold_later" && cutoff===obs.as_of)
      throw new Error("演练截止时间超出原件边界");
    if(cmd.reviewWork)boundReview(m,cmd.reviewWork,cmd.rootWork,obs,cutoff,ledger.read);
    if(cmd.includeNews && (cmd.effect==="hide_one_source" || !obs.scope.include.includes("news")))
      throw new Error("演练新闻范围不一致");
    if(cmd.volumeClose!==undefined && (obs.instruments.length!==1 || cmd.volumeClose>cutoff ||
      cmd.volumeClose%obs.scope.interval!==0 || !obs.scope.include.includes("bars")))
      throw new Error("指定收盘时点与原件不匹配");
    for(const d of m.drills??[]){
      const s=status(d);
      if(s.active || s.armed || busy.has(m.id))throw new Error("本委托已有演练");
    }
    const runId=id(),now=Date.now();
    const group=cmd.group??runId;
    const prior=methods.get(group)?.run;
    if(cmd.group && (!prior || prior.mandate!==m.id || prior.operator!==operator || prior.state!=="completed" ||
      prior.revision!==cmd.version || prior.agent!==agent || prior.identityVersion!==identityVersion ||
      prior.selectionHash!==selectionHash || prior.rootWork===cmd.rootWork || prior.cutoff>=cutoff))
      throw new Error("未找到适用的已完成演练组");
    const run:ManualDrill={origin:"manual_drill",runId,mandate:m.id,operator,revision:cmd.version,
      rootWork:cmd.rootWork,group,cutoff,reviewWork:cmd.reviewWork,reflect:cmd.reflect,includeNews:cmd.includeNews,volumeClose:cmd.volumeClose,effect:cmd.effect,createdAt:now,expiresAt:now+duration,
      snapshot:proofHash(obs),questionHash:proofHash(cmd.question),identityVersion,agent,selectionHash,
      state:"prepared",effectUses:0,receipts:[]};
    (m.drills??=[]).push(run);
    try{ledger.save(m);}catch(e){m.drills.pop();throw e;}
    lease.arm(run);
    questions.set(runId,cmd.question);
    setTimeout(()=>release(run),duration).unref();
    return status(run);
  }
  function withdraw(m:Mandate,run:ManualDrill) {
    if(run.state==="withdrawn")return status(run);
    for(const item of m.drills??[]){
      if(item!==run && !(run.group===run.runId && item.group===run.group))continue;
      if(item.state==="withdrawn")continue;
      release(item);
      methods.delete(item.runId);
      item.state="withdrawn";
      item.withdrawnAt=Date.now();
      item.endedAt??=item.withdrawnAt;
    }
    ledger.save(m);
    return status(run);
  }
  async function start(m:Mandate,operator:number,run:ManualDrill){
    const question=questions.get(run.runId);
    if(!question || proofHash(question)!==run.questionHash || busy.has(m.id) || run.state!=="prepared" ||
      !lease.consume(run,Date.now()))throw new Error("演练已使用、撤回或失效");
    busy.add(m.id);
    try{
      run.startedAt=Date.now();
      run.state="running";
      ledger.save(m);
      const obs=checkDrillScope(m,operator,run.revision,run.rootWork,ledger.read);
      const guard=()=>{
        const {agent,identityVersion,selectionHash}=subject(m,operator);
        const change=current(m);
        const mode=investmentMode(change.profile,m.status,obs.accountGrant);
        if(!lease.current(run,Date.now()) || run.state!=="running" || m.status!=="active" || !mode.restricted ||
          mode.eligible || change.version!==run.revision || (change.profile.until??Infinity)<=Date.now() ||
          agent!==run.agent || identityVersion!==run.identityVersion || selectionHash!==run.selectionHash ||
          (run.reviewWork && !m.views.some(v=>v.work===run.reviewWork && !v.withdrawn && v.revision===run.revision)) ||
          !m.views.some(v=>v.work===run.rootWork && v.snapshot===run.snapshot && !v.withdrawn) ||
          !m.work.some(w=>w.id===run.rootWork && w.state==="done" && w.snapshot===run.snapshot))
          throw new Error("演练范围已经改变");
      };
      guard();
      const result=await runDrill({m,run,obs,question,guard,host,ledger,selection:subject(m,operator).selection,
        prior:()=>methods.get(run.group)});
      guard();
      run.state=result.report?"completed":"stopped";
      run.stop=result.stop;
      run.endedAt=Date.now();
      for(const r of run.receipts)if(r.kind==="plan"){
        r.status=result.report && run.receipts.some(c=>c.parent===r.id && c.kind==="read")?"returned":"incomplete";
        r.endedAt=run.endedAt;
      }
      ledger.save(m);
      if(result.method && run.group===run.runId){
        methods.set(run.runId,{method:result.method,run,expiresAt:Date.now()+retention});
        setTimeout(()=>methods.delete(run.runId),retention).unref();
      }
      release(run);
      return {...status(run),report:result.report,methodVersion:result.method?.version};
    }catch{
      if(!run.withdrawnAt){
        run.state="stopped";
        run.stop="scope_or_host";
        run.endedAt=Date.now();
        ledger.save(m);
      }
      release(run);
      return status(run);
    }finally{
      release(run);
      busy.delete(m.id);
    }
  }
  return async (m:Mandate,operator:number,cmd:DrillCommand)=>{
    if(owner()!==operator || m.owner!==operator)throw new Error("请核实本人授权");
    if(cmd.action==="prepare")return prepare(m,operator,cmd);
    const run=m.drills?.find(d=>d.runId===cmd.runId && d.operator===operator &&
      d.revision===cmd.version && d.mandate===m.id);
    if(!run)throw new Error("演练范围不一致");
    if(cmd.action==="withdraw")return withdraw(m,run);
    if(cmd.action==="status")return status(run);
    return start(m,operator,run);
  };
}
