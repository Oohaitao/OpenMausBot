import type { ProviderRegistry } from "../harness/registry.ts";
import type { createTelegramHost } from "../host/telegram-host.ts";
import type { createSkillBurgerRuns } from "../skill-burger/runs.ts";
import type { BotRecord } from "../store.ts";
import { readUsage, type UsageRow } from "../usage-ledger.ts";
import { resolveExecutionPlan, type ExecutionIntent } from "../agent-execution.ts";
import { requestQuantEngine } from "../routes/quant.ts";
import type { Host } from "./host.ts";
import { nativeExecution } from "./native.ts";

type Runtime = Omit<Parameters<typeof nativeExecution>[0],"api"|"plan"> & {
  registry:ProviderRegistry;
  available:()=>boolean;
  held:(id:string)=>boolean;
  executionRouterDeps:(bot:BotRecord)=>Parameters<typeof resolveExecutionPlan>[2];
  history:ReturnType<typeof createSkillBurgerRuns>["history"];
  telegram:()=>ReturnType<typeof createTelegramHost>|undefined;
  checkBudget:()=>void;
  bookUsage:(row:Omit<UsageRow,"at"|"costSource">,reported:boolean,thread:string)=>void;
};

// Investment uses the same host, task history and usage ledger as direct conversations.
export function investmentRuntime(deps:Runtime) {
  const {store,registry,executionRouterDeps}=deps;
  function planInvestmentExecution(bot:BotRecord,intent:ExecutionIntent) {
    // CLI 必须以本次宿主探测为准，重启前缓存的状态仅供展示。
    return resolveExecutionPlan(bot.modelSelection,intent,{...executionRouterDeps(bot),snapshot:id=>registry.lastSnapshot(id)});
  }
  function investmentApi(bot:BotRecord,selection=bot.modelSelection) {
    const instance=registry.get(selection.instanceId);
    if(deps.held(bot.id) || !instance?.enabled || instance.driverKind!=="openai-compat" || !instance.professionalInference ||
      !instance.models.options.some(o=>o.id===selection.model && !o.orgBlocked && !/image|audio|embedding/i.test(o.id)) ||
      executionRouterDeps(bot).unavailable?.(selection))return false;
    const state=registry.lastSnapshot(instance.instanceId);
    return !state || state.state==="available" && state.authenticated!==false;
  }
  const host:Omit<Host,"defaults">={
    native: nativeExecution({...deps,plan:planInvestmentExecution,api:investmentApi}),
    cli:(agent,difficulty)=> {
      const bot=agent?store.bot(agent):store.bots.find(b=>!b.hidden && !b.movedTo && !b.home);
      if(!bot)return [];
      const tiers=difficulty?[difficulty]:["normal","medium","complex"] as const;
      return (["codex","grokBuild"] as const).filter(engine=>tiers.some(level=>
        planInvestmentExecution(bot,{needsCode:true,taskType:"quantitative_research",engine,difficulty:level}).engine===engine));
    },
    async checkExecution(agent,source,since,selection,engine,difficulty) {
      const bot=store.bot(agent);
      const plan=source==="cli" && bot?planInvestmentExecution(bot,{needsCode:true,taskType:"quantitative_research",engine,difficulty}):undefined;
      const pick=selection??(source==="cli"?plan?.selection:bot?.modelSelection);
      const instance=pick && registry.get(pick.instanceId);
      const status=await instance?.snapshot();
      const configured=source==="cli"?plan?.engine && !plan.blocked && plan.selection?.instanceId===pick?.instanceId &&
        plan.selection?.model===pick?.model:bot && pick && investmentApi(bot,pick);
      const available=!!configured && status?.state==="available" && status.authenticated!==false;
      // 只认原实例、原模型在修复后真实完成的调用，不为验收购买推理或派发任务。
      const proof=available && pick?readUsage(deps.dataDir,{from:new Date(since),to:new Date()}).findLast(row=>
        row.instanceId===pick.instanceId && row.model===pick.model && row.outcome?.status==="ok" &&
        Date.parse(row.startedAt??row.at)>=since && (source==="cli"?row.driverKind!=="openai-compat":row.driverKind==="openai-compat")):undefined;
      return {ok:!!proof,summary:!available?"原执行配置或连接尚未恢复":proof?"原实例和模型已有成功回执":"原配置已就绪，等待真实成功回执",
        reading:{source,engine,instance:pick?.instanceId,model:pick?.model,available,turn:proof?.turnId,at:proof?.at}};
    },
    recordSkill(run) {
      const bot=store.bot(run.agent);
      if(!bot)return;
      const label="复算研究样本",step="program";
      deps.history.record({name:"investment/"+run.name,sha256:run.hash,botId:bot.id,threadId:bot.threadId,
        args:{dataset:run.input},inputFields:["dataset"],startedAt:run.start},
        {protocolVersion:1,run:run.work,ok:!run.error,status:run.error?undefined:"ok",
          steps:[{id:step,label,state:run.error?"failed":"done"}],
          ...(run.error?{error:{type:"step_failed" as const,step,message:run.error}}:{})});
    },
    repairHost:()=>deps.telegram()?.repairHost,
    available:deps.available,
    agents: () => store.bots.filter(b=>!b.hidden && !b.movedTo && !b.home).map(b=>
      ({id:b.id,name:b.name,thread:b.threadId,selectedModel:b.modelSelection.model,model:investmentApi(b)?b.modelSelection:undefined})),
    models: () => registry.instances().filter(i=>i.enabled && i.driverKind==="openai-compat" && i.professionalInference)
      .flatMap(i=>i.models.options.filter(o=>!o.orgBlocked && !/image|audio|embedding/i.test(o.id))
        .map(o=>({instanceId:i.instanceId,model:o.id}))),
    channels: () => deps.telegram()?.channels() ?? [],
    notify: (channel,key,ref,line)=>deps.telegram()?.mandateNotice(channel,key,ref,line),
    async infer(agent,selection,input,work) {
      const bot=store.bot(agent), instance=registry.get(selection.instanceId);
      if (!bot || !instance?.professionalInference || !investmentApi(bot,selection))
        return {text:"",error:"inference_api_unavailable"};
      deps.checkBudget();
      const start=Date.now();
      const result=await instance.professionalInference(input).catch(()=>({text:"",error:"inference_api_unavailable"} as import("../professional-task.ts").ProfessionalInferenceResult));
      const metrics=work?.sections;
      const usage=result.usage;
      deps.bookUsage({botId:agent,botName:bot.name,threadId:work?.thread??bot.threadId,instanceId:selection.instanceId,
        driverKind:instance.driverKind,model:result.actualModel ?? selection.model,input:usage?.input??0,output:usage?.output??0,
        cachedInput:usage?.cachedInput,reasoning:usage?.reasoning,costUsd:null,usageStatus:usage?"complete":"unavailable",
        turnId:work?.receipt,investment:work && {...work,source:"api"},startedAt:new Date(start).toISOString(),endedAt:new Date().toISOString(),
        outcome:result.error?{status:"error",reason:result.error}:{status:"ok"},
        ...(metrics?{promptBytes:{stable:(metrics.guide??0)+(metrics.tools??0),volatile:(metrics.mandate??0)+(metrics.facts??0)+(metrics.results??0),recall:metrics.recall,quantToolResponses:metrics.results,sections:metrics}}:{}),
        trigger:work?.trigger==="owner" || work?.trigger==="ask" || work?.trigger==="intake"?{kind:"owner"}:
          {kind:"bot",botId:agent}},!!usage,bot.threadId);
      return result;
    },
    async tool<T>(owner:number,name:string,data?:object) {
      const result=await requestQuantEngine(process.env,"/investment/"+name,{},owner,undefined,data);
      if(result.status!==200)throw new Error("投资工具未返回结果 · "+name+" · "+result.status);
      return result.body as T;
    },
  };
  return {host,planInvestmentExecution};
}
