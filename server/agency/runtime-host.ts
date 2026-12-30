import {randomUUID} from "node:crypto";
import {standingIdentity} from "../bot-folder.ts";
import type {ModelCatalog} from "../contracts.ts";
import type {ProfessionalInferenceInput, ProfessionalInferenceResult} from "../professional-task.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import { professionalFailure } from "../drivers/openai-professional.ts";
import type { createTelegramHost } from "../host/telegram-host.ts";
import type { createSkillBurgerRuns } from "../skill-burger/runs.ts";
import type { BotRecord } from "../store.ts";
import type { UsageRow } from "../usage-ledger.ts";
import { CLI_ENGINES, CLI_DIFFICULTIES, executionOnly } from "../../shared/agent-cli-config.ts";

import { resolveExecutionPlan, type ExecutionIntent } from "../agent-execution.ts";
import { requestQuantEngine } from "../routes/quant.ts";
import type { Host } from "./host.ts";
import { nativeExecution } from "./native.ts";
import { modelAllowed, verifiedInference } from "./model-policy.ts";
import { boundRole } from "./role-bindings.ts";

const nonChatModel=/image|audio|embedding|realtime|tts|transcribe|moderation|codex-auto-review/i;
const inferenceOption=(o:ModelCatalog["options"][number])=>
  modelAllowed(o.id) && !o.orgBlocked && !o.needsCliUpdate && !nonChatModel.test(o.id);

// Native providers accept structured replies but never run mandate tools.
// Keep the tool arguments as data for the same host validation as direct calls.
function nativeStep(input:ProfessionalInferenceInput) {
  const {tools=[],...request}=input;
  const content="Return one object with operation and json. For a normal answer use operation=answer and encode the requested JSON object in json. "+
    "For a host function use its name as operation and encode only its arguments in json. Never execute functions yourself. "+
    "Available host functions: "+JSON.stringify(tools);
  return {...request,messages:[{role:"system" as const,content},...input.messages],
    responseSchema:{type:"object",additionalProperties:false,required:["operation","json"],
      properties:{operation:{type:"string",enum:["answer",...tools.map(t=>t.name)]},json:{type:"string"}}}};
}

function nativeReply(input:ProfessionalInferenceInput,result:ProfessionalInferenceResult):ProfessionalInferenceResult {
  if(result.error)return result;
  const {toolCalls,...receipt}=result;
  const invalid={...receipt,text:"",error:"professional_invalid_json"};
  try{
    const body=JSON.parse(result.text);
    if(toolCalls?.length || Object.keys(body).length!==2 || typeof body.json!=="string")return invalid;
    const payload=JSON.parse(body.json);
    if(!payload || typeof payload!=="object" || Array.isArray(payload))return invalid;
    if(body.operation==="answer")return {...receipt,text:body.json};
    if(!input.tools?.some(t=>t.name===body.operation))return invalid;
    return {...receipt,text:"",toolCalls:[{id:randomUUID(),name:body.operation,arguments:body.json}]};
  }catch{return invalid;}
}

type Runtime = Omit<Parameters<typeof nativeExecution>[0],"delegatePlan"|"plan"> & {
  registry:ProviderRegistry;
  available:()=>boolean;
  held:(id:string)=>boolean;
  executionRouterDeps:(bot:BotRecord)=>Parameters<typeof resolveExecutionPlan>[2];
  history:ReturnType<typeof createSkillBurgerRuns>["history"];
  telegram:()=>ReturnType<typeof createTelegramHost>|undefined;
  newsLead?:()=>string|undefined;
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
  function investmentApi(bot:BotRecord,selection=bot.modelSelection,state=registry.lastSnapshot(selection.instanceId)) {
    const instance=registry.get(selection.instanceId);
    if(deps.held(bot.id) || !instance?.enabled || !instance.professionalInference ||
      !instance.models.options.some(o=>o.id===selection.model && inferenceOption(o)) ||
      executionRouterDeps(bot).unavailable?.(selection))return false;
    return !state || state.state==="available" && state.authenticated!==false;
  }
  // 协作者走自己的原生会话。目录与实际交办共用此判定，不要求具备投资推理接口。
  function delegatePlan(bot:BotRecord) {
    if(deps.held(bot.id))return;
    const router=executionRouterDeps(bot);
    const plan=resolveExecutionPlan(bot.modelSelection,{needsJudgment:true},router);
    const pick=plan.selection;
    if(!pick || plan.blocked || plan.engine)return;
    const instance=registry.get(pick.instanceId), state=registry.lastSnapshot(pick.instanceId);
    const option=instance?.models.options.find(o=>o.id===pick.model);
    if(!instance?.enabled || executionOnly(instance.driverKind) || state?.state==="unavailable" || state?.authenticated===false ||
      option?.orgBlocked || option?.needsCliUpdate || nonChatModel.test(pick.model) || router.unavailable?.(pick))return;
    return plan;
  }
  const host:Omit<Host,"defaults">={
    identity(id) {
      const bot=store.bot(id);
      return bot && !bot.hidden && !bot.movedTo?standingIdentity(bot):undefined;
    },
    native: nativeExecution({...deps,plan:planInvestmentExecution,delegatePlan}),
    cli:(agent,difficulty)=> {
      const bot=agent?store.bot(agent):store.bots.find(b=>!b.hidden && !b.movedTo && !b.home);
      if(!bot)return [];
      const tiers=difficulty?[difficulty]:CLI_DIFFICULTIES;
      return CLI_ENGINES.filter(engine=>tiers.some(level=>
        planInvestmentExecution(bot,{needsCode:true,taskType:"quantitative_research",engine,difficulty:level}).engine===engine));
    },
    async checkExecution(agent,source,_since,selection,engine,difficulty="normal") {
      const bot=store.bot(agent);
      const router=bot && executionRouterDeps(bot);
      const pick=selection??(source==="cli" ? engine && router?.config.engines[engine]?.[difficulty] : bot?.modelSelection);
      const status=pick && await registry.get(pick.instanceId)?.snapshot();
      // 原工作正在等待修复，用本次探活核对原路由，不依赖旧缓存或新增业务调用。
      let available=false;
      if(bot && router && pick && status?.state==="available" && status.authenticated===true) {
        if(source==="inference")available=investmentApi(bot,pick,status);
        else if(engine) {
          const plan=resolveExecutionPlan(bot.modelSelection,{needsCode:true,taskType:"quantitative_research",engine,difficulty},
            {...router,snapshot:id=>id===pick.instanceId?status:undefined});
          available=plan.engine===engine && !plan.blocked && plan.selection?.instanceId===pick.instanceId &&
            plan.selection.model===pick.model && plan.selection.effort===pick.effort && plan.selection.variant===pick.variant;
        }
      }
      return {ok:available,summary:available?"原实例和模型配置已就绪，认证有效":"原执行配置或连接尚未恢复",
        reading:{source,engine,instance:pick?.instanceId,model:pick?.model,available,authenticated:status?.authenticated}};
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
    newsLead:deps.newsLead,
    investmentLead:()=>boundRole(store.bots,"investChief")?.id,
    async newsReceipts(owner,after) {
      const agent=deps.newsLead?.();
      if(!agent || !store.bot(agent) || deps.held(agent))return;
      const response=await requestQuantEngine(process.env,"/news/publication-health",after==null?{}:{after:String(after)},owner);
      if(response.status!==200)return;
      const {jobs,as_of,coverage,revisions}=response.body as Omit<import("../host/publication-recovery.ts").NewsReadings,"agent">;
      if(Array.isArray(jobs) && Math.abs(Date.now()-as_of*1000)<120_000)return {agent,jobs,as_of,coverage,
        revisions:revisions?.map(r=>{
          const authors=r.thread && r.task?store.bots.filter(b=>store.taskByThread(b.id,r.thread!)?.professionalTask?.taskId===r.task):[];
          return {...r,author:authors.length===1?authors[0].id:undefined};
        })};
    },
    repairHost:()=>deps.telegram()?.repairHost,
    available:deps.available,
    canInfer(agent,selection){
      const bot=store.bot(agent);
      return !!bot && !bot.hidden && !bot.movedTo && investmentApi(bot,selection);
    },
    agents: () => store.bots.filter(b=>!b.hidden && !b.movedTo && !b.home).map(b=>({
      id:b.id,name:b.name,thread:b.threadId,selectedModel:b.modelSelection.model,
      model:investmentApi(b)?b.modelSelection:undefined,canDelegate:!!delegatePlan(b)
    })),
    models: () => registry.instances().filter(i=>i.enabled && i.professionalInference)
      .flatMap(i=>i.models.options.filter(inferenceOption)
        .map(o=>({instanceId:i.instanceId,model:o.id,provider:i.displayName}))),
    channels: () => deps.telegram()?.channels() ?? [],
    liveNotice:(...args)=>deps.telegram()?.liveNotice(...args),
    notify: (channel,key,ref,line)=>deps.telegram()?.mandateNotice(channel,key,ref,line),
    async infer(agent,selection,input,work) {
      const bot=store.bot(agent), instance=registry.get(selection.instanceId);
      if (!bot || !instance?.professionalInference || input.model!==selection.model || !investmentApi(bot,selection))
        return {text:"",error:"inference_api_unavailable"};
      deps.checkBudget();
      const identityVersion=standingIdentity(bot).version;
      const start=Date.now();
      const native=input.actionStep && instance.professionalExecutionMode==="native";
      const reply=verifiedInference(selection.model,await instance.professionalInference(native?nativeStep(input):input)
        .catch(error=>({text:"",error:professionalFailure(error)})));
      const result=native?nativeReply(input,reply):reply;
      const metrics=work?.sections;
      const usage=result.usage;
      deps.bookUsage({botId:agent,botName:bot.name,identityVersion,identityScope:"mandate",actualModel:result.actualModel,threadId:work?.thread??bot.threadId,instanceId:selection.instanceId,
        driverKind:instance.driverKind,model:result.actualModel ?? selection.model,input:usage?.input??0,output:usage?.output??0,
        cachedInput:usage?.cachedInput,reasoning:usage?.reasoning,costUsd:result.costUsd??null,usageStatus:usage?"complete":"unavailable",
        turnId:work?.receipt,...(work?.drill?{drill:work.drill}:{investment:work && {...work,source:"api" as const}}),
        startedAt:new Date(start).toISOString(),endedAt:new Date().toISOString(),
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
