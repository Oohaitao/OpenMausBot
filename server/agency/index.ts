import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Catalog, Domain, Mandate, Profile, Topic } from "../../shared/agency.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import { writeFileAtomic } from "../atomic.ts";
import { PASS, type RouteHandler } from "../routes/pass.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { createSharedMemory } from "../shared-memory.ts";
import type { Host } from "./host.ts";
import { knowledgeBase } from "./knowledge.ts";
import { attach, cancelActive, creation, current, enqueue, id, latest, market, newLedger,
  profileSchema, question, receipt, revise, selection, topic } from "./ledger.ts";
import { request, understand, type StartReceipt } from "./intake.ts";
import { runner } from "./runner.ts";
import { searchInvestments } from "./records.ts";
import { digest } from "../life/commitments.ts";

export type Incoming = {
  channel: Topic; event: string; text: string; reference?: string; quoted?: number;
  file?: {name: string; body: string; original?:string};
};
const defaultsSchema=z.object({agent:z.string(),model:selection.optional(),reviewer:selection.optional()});
const command=z.object({event:z.string().min(1),action:z.enum(["ask","revise","pause","resume","close","retry","recall","publish","withdraw","correct","notify"]),
  replay:z.string().optional(),channel:topic.optional(),revisit:z.boolean().optional(),
  scenario:z.object({reserve:z.number().min(0).max(1)}).optional(),
  version:z.number().int().optional(),text:z.string().default(""),view:z.string().optional(),work:z.string().optional(),knowledge:z.string().optional(),
  profile:profileSchema.optional(),context:market.optional(),override:selection.optional(),reviewer:selection.optional(),
  file:z.object({name:z.string().min(1),body:z.string().min(1)}).optional()});
const sameTopic=(a:Topic|undefined,b:Topic)=>a?.account===b.account && a.chat===b.chat && a.topic===b.topic;

export function agency(dataDir: string, api: Omit<Host,"defaults">, client: ReturnType<typeof createSharedMemory>,
  allowed:(auth:RequestAuth)=>boolean, owner:()=>number|undefined) {
  const ledger=newLedger(dataDir);
  const settings=join(dataDir,"mandate-settings.json");
  const defaults=()=>existsSync(settings)?defaultsSchema.parse(JSON.parse(readFileSync(settings,"utf8"))):undefined;
  const host: Host={...api, defaults};
  const knowledge=knowledgeBase(ledger,client);
  const runtime=runner(ledger,host,knowledge);
  const list=()=>ledger.all().filter(m=>m.owner===owner() || (m.owner===undefined && m.domain!=="investment"));
  const tool=<T>(name:string,data?:object)=>{
    const user=owner();
    if(!user)throw new Error("尚未连接投资账户");
    return host.tool<T>(user,name,data);
  };
  const investments=()=>list().filter(m=>m.domain==="investment");
  const desk=(trading=false)=>({agents:host.agents().filter(a=>!trading || a.id===defaults()?.agent),models:host.models(),channels:host.channels(),defaults:defaults(),
    memory:knowledge.state(),mandates:(trading?investments():list()).map(ledger.summary)});
  function validateSelection(pick?:ModelSelection) {
    if (pick && !host.models().some(x=>x.instanceId===pick.instanceId && x.model===pick.model))
      throw new Error("推理服务未配置此模型");
  }
  function validate(profile:Profile,except?:Mandate) {
    if(!host.agents().some(a=>a.id===profile.agent))throw new Error("请选择可用的负责人");
    if(profile.delivery && !host.channels().some(c=>sameTopic(profile.delivery,c)))throw new Error("原 Telegram 会话已失效");
    if(profile.market && list().some(m=>m!==except && m.status!=="closed" && current(m).profile.market?.pool===profile.market!.pool))
      throw new Error("资金池已有负责人，请在原委托追加问题或修订范围");
    if(profile.sharedWith && !list().some(m=>m.domain==="investment" && m.id===profile.sharedWith && m.status==="active"))
      throw new Error("未找到关联的投资委托");
    if(profile.until && profile.until<=Date.now())throw new Error("委托已经到期");
    if(except && profile.market?.pool!==current(except).profile.market?.pool)throw new Error("不能替换历史委托的资金池");
  }
  function launch(m:Mandate) {
    ledger.save(m);
    void runtime.pump(m);
    return {id:m.id,version:current(m).version};
  }
  function picks(p:Profile,override?:ModelSelection,reviewer?:ModelSelection) {
    const saved=defaults();
    const explicit=override ?? (saved?.agent===p.agent ? saved.model : undefined);
    validateSelection(explicit);validateSelection(reviewer);
    return {override:explicit,reviewer:reviewer ?? saved?.reviewer};
  }
  function create(input:unknown,trace?:StartReceipt,file?:Incoming["file"]) {
    const {profile,domain,event,override}=creation.parse(input);
    const old=list().find(m=>m.work[0]?.event===event);
    if(old)return {id:old.id,version:current(old).version};
    if(domain==="investment" && !owner())throw new Error("尚未连接投资账户");
    validate(profile);
    const now=Date.now();
    const m:Mandate={id:id(),owner:owner(),domain,created:now,updated:now,status:"active",
      revisions:[{version:1,at:now,profile,reason:"首次交办"}],work:[],views:[],questions:[],studies:[],
      receipts:[],attachments:[],knowledge:[]};
    const w=enqueue(m,event,profile.goal,picks(profile,override));
    if(trace)receipt(m,w,trace);
    if(file)attach(m,w,file.name,file.body,file.original);
    question(m,w,profile.goal);
    const result=launch(m);
    runtime.changedReserve(m,profile.sharedWith);
    return result;
  }
  async function change(m:Mandate,input:unknown,original?:string,replyTo?:Topic,trace?:StartReceipt) {
    const cmd=command.parse(input);
    const previous=m.work.find(w=>w.event===cmd.event) ??
      (cmd.action==="retry" && m.receipts.find(r=>r.ref===cmd.event && r.action==="本人要求续做"));
    if(previous)return {id:m.id,work:"revision" in previous?previous.id:previous.work,version:"revision" in previous?previous.revision:current(m).version};
    const profile=current(m).profile;
    const view=cmd.view?m.views.find(v=>v.id===cmd.view):latest(m);
    if(cmd.view && !view)throw new Error("原观点已失效，请从历史重新选择");
    if(cmd.action==="recall")return knowledge.recall(m,cmd.text || profile.goal);
    if(cmd.action==="publish" || cmd.action==="correct" || cmd.action==="withdraw") {
      if(!view)throw new Error("缺少原观点");
      const entry=m.knowledge.find(k=>k.id===cmd.knowledge && k.view===view.id);
      if(cmd.action==="withdraw" && entry?.state==="withdrawn")return {id:m.id,knowledge:entry.id};
      if(cmd.action==="correct" && entry && m.knowledge.some(k=>k.replaces===entry.id && k.state==="committed" && k.text===cmd.text.trim()))
        return {id:m.id,knowledge:view.knowledge};
      if(cmd.action!=="publish" && !entry)throw new Error("未找到原记忆");
      if(cmd.action==="withdraw") {
        await knowledge.withdraw(m,entry!,cmd.text||"本人撤回");
      } else {
        const content=(cmd.text || view.finding || "").trim();
        if(!content)throw new Error("填写经过核对的经验");
        await knowledge.publish(m,view,content,entry);
      }
      if(entry && m.status==="active") {
        for(const w of m.work) if (w.state==="waiting" && w.wake) w.state="cancelled";
        if(m.work.some(w=>w.state==="running"))cancelActive(m);
        const w=enqueue(m,cmd.event,"经验发生纠正或撤回，请检查对当前判断的影响",{original:view.id,...picks(profile,cmd.override)});
        question(m,w,w.task,view.id);
        return launch(m);
      }
      return {id:m.id,knowledge:view.knowledge};
    }
    if(m.status==="closed")throw new Error("委托已结束，记录只读");
    if(cmd.action==="notify") {
      const channel=host.channels().find(c=>sameTopic(cmd.channel??profile.delivery,c));
      if(!view || !channel || m.status!=="active")throw new Error("请先选择收件会话和结果");
      if(m.delivery && ["scheduled","pending","sending"].includes(m.delivery.state))
        throw new Error("已有投递正在进行，请先核对回执");
      if(m.receipts.some(r=>r.kind==="message" && r.ref===view.id && r.status!=="failed"))
        throw new Error("已提交投递，请核对原始回执");
      m.delivery={id:"mandate-"+view.id,view:view.id,channel,at:Date.now(),state:"scheduled"};
      ledger.save(m);runtime.deliver(m);
      return {id:m.id,delivery:m.delivery};
    }
    if(["revise","close","pause","resume"].includes(cmd.action) && cmd.version!==current(m).version)
      throw new Error("委托有新版本，请重新查看差异");
    if(cmd.action==="pause" || cmd.action==="close") {
      cancelActive(m);
      const w=enqueue(m,cmd.event,cmd.text || (cmd.action==="pause"?"暂停委托":"结束委托"));
      w.state="done";w.finished=Date.now();m.status=cmd.action==="pause"?"paused":"closed";
      ledger.save(m);runtime.changedReserve(m,profile.sharedWith);return {id:m.id,status:m.status};
    }
    if(cmd.action==="resume") {
      validate(profile,m);
      if(m.status!=="paused")throw new Error("这项委托仍在进行");
      m.status="active";
      const last=latest(m);
      // Restoring an input wait is a state change, not a reason to buy a new opinion.
      if(last?.next.kind==="input" && !last.next.deadline && !cmd.file && !cmd.text &&
          !last.uses.some(item=>m.knowledge.some(k=>k.id===item.ref && k.withdrawn))) {
        const w=enqueue(m,cmd.event,last.next.reason,{state:"waiting",wake:last.next,original:last.id});
        receipt(m,w,{kind:"event",action:"恢复等待，保留已有判断",status:"recorded",ref:last.id});
        ledger.save(m);
        runtime.changedReserve(m,profile.sharedWith);
        return {id:m.id,status:m.status};
      }
    }
    if(m.status!=="active")throw new Error("委托已暂停");
    if(cmd.action==="retry") {
      const w=m.work.find(w=>w.id===cmd.work && w.state==="blocked" && w.revision===current(m).version);
      if(!w)throw new Error("未找到需要续做的工作");
      if(cmd.replay){
        const last=m.receipts.findLast(r=>r.work===w.id && r.kind==="model");
        if(w.stage==="measure" || last?.id!==cmd.replay || last.status!=="received" || !last.result || !last.input)
          throw new Error("请核对原始回执后选择续做方式");
        w.savedReport=last.id;
      } else delete w.savedReport;
      if(cmd.override) {validateSelection(cmd.override);w.override=cmd.override;}
      w.state="ready";delete w.problem;
      receipt(m,w,{kind:"event",action:"本人要求续做",status:"accepted",ref:cmd.event});
      return launch(m);
    }
    if((cmd.scenario || cmd.revisit) && (cmd.action!=="ask" || !view?.snapshot || !profile.market))
      throw new Error("请选择已有行情原件的投资判断");
    if(cmd.revisit && (cmd.context || view?.revision!==current(m).version))
      throw new Error("复核旧输入需保持原委托范围");
    if(cmd.context && cmd.context.pool!==profile.market?.pool)throw new Error("本次范围不能变更资金池");
    const options=picks(cmd.profile??profile,cmd.override,cmd.reviewer);
    if(cmd.action==="revise") {
      if(!cmd.profile)throw new Error("请填写修订内容");
      validate(cmd.profile,m);
      revise(m,cmd.profile,cmd.text||"本人修订",Date.now());
    } else if(!cmd.scenario && !cmd.revisit) {
      for(const w of m.work) if(w.state==="waiting" && w.wake)w.state="cancelled";
    }
    const w=enqueue(m,cmd.event,cmd.text || cmd.file?.name || "根据当前委托继续核查",
      {...options,context:cmd.context,original:view?.id,scenario:cmd.scenario,replyTo,
        ...(cmd.revisit && view?{revisit:true,snapshot:view.snapshot,
          context:m.work.find(t=>t.id===view.work)?.context,expanded:m.work.find(t=>t.id===view.work)?.expanded}:{} )});
    if(trace)receipt(m,w,trace);
    if(cmd.file)attach(m,w,cmd.file.name,cmd.file.body,original);
    question(m,w,w.task,view?.id);
    const result=launch(m);
    if(cmd.action==="revise" || cmd.action==="resume") {
      for(const target of new Set([profile.sharedWith,current(m).profile.sharedWith])) runtime.changedReserve(m,target);
    }
    return {...result,work:w.id};
  }

  const starting=new Map<string,Promise<{id:string}>>();
  function submit(data:unknown,channel?:Topic,file?:Incoming["file"]) {
    const input=request.parse(data);
    const known=list().find(m=>m.work.some(w=>w.event===input.event));
    if(known)return Promise.resolve({id:known.id});
    const pending=starting.get(input.event);
    if(pending)return pending;
    const job=(async()=>{
      const {profile,domain,trace,existing,context}=await understand(host,ledger,input,()=>tool<Catalog>("catalog"),list(),channel);
      if(existing) {
        await change(existing,{action:"ask",event:input.event,text:input.text,view:latest(existing)?.id,context,file},
          file?.original,channel,trace);
        return {id:existing.id};
      }
      return create({event:input.event,domain,profile},trace,file);
    })().finally(()=>starting.delete(input.event));
    starting.set(input.event,job);
    return job;
  }

  async function incoming({channel,event,text,reference,quoted,file}:Incoming) {
    const refs=list().filter(m=>sameTopic(current(m).profile.delivery,channel) ||
      m.receipts.some(r=>r.kind==="message" && r.status==="sent" && sameTopic(r.channel,channel)));
    const match=(reference ?? "").split("/");
    const byReply=quoted && refs.find(m=>m.receipts.some(r=>r.message===quoted && sameTopic(r.channel,channel)));
    const key=text.match(/^\/(?:case|follow)(?:@\w+)?\s+([a-f\d-]{8,36})\s*/i)?.[1];
    const candidates=refs.filter(m=>m.id.startsWith(key || match[0] || "-"));
    const m=byReply || (candidates.length===1 ? candidates[0] : undefined);
    const listText=()=>refs.slice(0,10).map(m=>m.id.slice(0,8)+" · "+current(m).profile.goal.slice(0,32)).join("\n");
    if (/^\/(?:cases|mandates)(?:@\w+)?$|^我的委托$/i.test(text)) return {text:listText() || "此处尚无投资委托。发送「/trade 研究 BTCUSDT 的风险」即可开始。"};
    if (!m && (reference || key)) return {text:"找不到原记录，请从下列委托选择。\n"+listText()};
    if (!m) {
      const request=text.match(/^(?:\/(?:case|mandate)(?:@\w+)?\s+|(?:请)?(?:委托|交办|帮我跟进|请跟进)[\s，,：:]*)?(生活|学习|工作|投资)(?:委托|安排|任务|研究)?[\s，,：:]+(.+)$/s);
      if(!request && (!text || text.startsWith("/") || quoted))return;
      const domain=request?({生活:"life",学习:"learning",工作:"work",投资:"investment"} as Record<string,Domain>)[request[1]]:undefined;
      try {
        const result=await submit({event,domain,text:request?.[2]?.trim()??text},channel,file);
        return {text:"已接手 · "+result.id.slice(0,8)+"。回复本条可补充资料。",reference:result.id};
      } catch(e) {
        return {text:e instanceof Error && /^[一-龥]/.test(e.message)?e.message:"暂时未能接手，请补充目标或在 Web 选择具体范围。"};
      }
    }
    const selected=match[1] || (quoted && m.receipts.find(r=>r.message===quoted && sameTopic(r.channel,channel))?.ref) || undefined;
    const v=selected?m.views.find(x=>x.id===selected):latest(m);
    if(selected && !v)return {text:"原判断已失效，请重新选择。\n"+listText()};
    const line=(key?text.replace(/^\/\S+\s+\S+\s*/,""):text).trim();
    const link=m.id+(v?"/"+v.id:"");
    if(!file && (!line || /^(进度|状态|查看|原件|依据|为什么|\/status)[？?]?$/.test(line)))
      return {text:v?digest(m,v,channel.chat<0):"正在处理 · "+m.id.slice(0,8),reference:link};
    const p=current(m).profile;
    const update=line.match(/^(?:把|将)?(?:最低现金比例|现金预留|预留现金)(?:调到|改成|改为|为)?\s*(\d+(?:\.\d+)?)\s*(%|％|美元|USD)$/i);
    const action=/^(暂停|停止跟进)$/.test(line)?"pause":/^(撤回委托|结束|已处理|已经处理好了|取消委托)$/.test(line)?"close":
      /^(继续|恢复委托)$/.test(line) && m.status==="paused"?"resume":update || /^修订[：:\s]/.test(line)?"revise":"ask";
    const profile=action!=="revise"?undefined:update ? {...p,...(/[%％]/.test(update[2])?
      {reserve:Number(update[1])/100}:{reserveUsd:Number(update[1])})}:{...p,constraints:line.replace(/^修订[：:\s]+/,"")};
    await change(m,{event,action,text:line,view:selected,version:current(m).version,profile,file},file?.original,channel);
    return {text:(action==="pause"?"已暂停":action==="close"?"已结束":action==="revise"?"已修订，正在复核":"已接续原事项")+" · "+m.id.slice(0,8),reference:link};
  }

  const route:RouteHandler=async({req,res,path,method,auth,json,readBody})=>{
    if(!path.startsWith("/api/agency/"))return PASS;
    if(!allowed(auth))return json(res,403,{error:"请使用本人的助手会话"});
    res.setHeader("Cache-Control","no-store");
    const [, , ,kind,key,sub,ref]=path.split("/");
    try {
      if(kind==="requests" && method==="POST")return json(res,201,await submit(await readBody(req)));
      if(kind==="trading" && method==="GET")return json(res,200,desk(true));
      if(kind==="records" && method==="POST")return json(res,200,searchInvestments(investments(),await readBody(req)));
      if(kind==="home" && method==="GET")return json(res,200,desk());
      if(kind==="balance" && method==="POST")
        return json(res,200,await tool("balance",z.object({pool:z.string().min(1)}).parse(await readBody(req))));
      if(kind==="market" && method==="POST"){
        const scope=market.parse(await readBody(req));
        if(scope.products.length!==1)throw new Error("请选择一个产品");
        return json(res,200,await tool("market",scope));
      }
      if(kind==="catalog" && method==="GET")return json(res,200,await tool("catalog"));
      if(kind==="lab" && method==="POST")return json(res,200,await tool("lab",z.record(z.string(),z.unknown()).parse(await readBody(req))));
      if(kind==="defaults" && method==="POST") {
        const d=defaultsSchema.parse(await readBody(req));
        if(!host.agents().some(a=>a.id===d.agent))throw new Error("未找到负责人");
        validateSelection(d.model);validateSelection(d.reviewer);
        writeFileAtomic(settings,JSON.stringify(d),{mode:0o600});
        return json(res,200,d);
      }
      if(kind==="mandates" && !key && method==="POST")return json(res,201,create(await readBody(req)));
      const m=list().find(row=>row.id===key);
      if(kind!=="mandates" || !m)return json(res,404,{error:"未找到该委托"});
      if(!sub && method==="GET")return json(res,200,m);
      if(sub==="brief" && method==="GET")return json(res,200,ledger.summary(m));
      if(sub==="action" && method==="POST")return json(res,200,await change(m,await readBody(req,2_000_000)));
      if(sub==="artifacts" && ref && method==="GET"){
        const known=m.work.some(w=>w.artifact===ref || w.snapshot===ref) ||
          m.receipts.some(r=>r.input===ref || r.result===ref) || m.studies.some(s=>s.review===ref);
        if(known)return json(res,200,ledger.read(ref));
      }
      return json(res,404,{error:"未找到原件"});
    } catch (e) {
      const error=e instanceof z.ZodError ? "请核对 "+e.issues.map(i=>i.path.join(".")).join(", ") :
        e instanceof Error && /[\u4e00-\u9fff]|^gbrain_/.test(e.message) ? e.message:"请求未完成，保留了原有记录";
      return json(res,409,{error});
    }
  };
  return {route,incoming,start:runtime.start,stop:runtime.stop};
}
