import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Catalog, Domain, Mandate, MarketContext, Profile, Topic } from "../../shared/agency.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import { writeFileAtomic } from "../atomic.ts";
import { PASS, type RouteHandler } from "../routes/pass.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { createSharedMemory } from "../shared-memory.ts";
import type { Host } from "./host.ts";
import { knowledgeBase } from "./knowledge.ts";
import { attach, cancelActive, creation, current, enqueue, id, latest, market, newLedger,
  profileSchema, question, receipt, revise, selection, topic } from "./ledger.ts";
import { runner } from "./runner.ts";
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
  const desk=()=>({agents:host.agents(),models:host.models(),channels:host.channels(),defaults:defaults(),
    memory:knowledge.state(),mandates:list().map(ledger.summary)});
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
    const selected=host.agents().find(a=>a.id===p.agent)?.model;
    const saved=defaults();
    const explicit=override ?? (!selected && saved?.agent===p.agent ? saved.model : undefined);
    validateSelection(explicit);validateSelection(reviewer);
    return {override:explicit,reviewer:reviewer ?? saved?.reviewer};
  }
  function create(input:unknown) {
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
    question(m,w,profile.goal);
    const result=launch(m);
    runtime.changedReserve(m,profile.sharedWith);
    return result;
  }
  async function change(m:Mandate,input:unknown,original?:string) {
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
    }
    if(m.status!=="active")throw new Error("委托已暂停");
    if(cmd.action==="retry") {
      const w=m.work.find(w=>w.id===cmd.work && w.state==="blocked" && w.revision===current(m).version);
      if(!w)throw new Error("未找到需要续做的工作");
      if(cmd.replay){
        const last=m.receipts.findLast(r=>r.work===w.id && r.kind==="model");
        if(w.stage || last?.id!==cmd.replay || last.status!=="received" || !last.result || !last.input)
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
    } else if(!cmd.scenario) {
      for(const w of m.work) if(w.state==="waiting" && w.wake)w.state="cancelled";
    }
    const w=enqueue(m,cmd.event,cmd.text || cmd.file?.name || "根据当前委托继续核查",
      {...options,context:cmd.context,original:view?.id,scenario:cmd.scenario,
        ...(cmd.revisit && view?{revisit:true,snapshot:view.snapshot,
          expanded:m.work.find(t=>t.id===view.work)?.expanded}:{} )});
    if(cmd.file)attach(m,w,cmd.file.name,cmd.file.body,original);
    question(m,w,w.task,view?.id);
    const result=launch(m);
    if(cmd.action==="revise" || cmd.action==="resume") {
      for(const target of new Set([profile.sharedWith,current(m).profile.sharedWith])) runtime.changedReserve(m,target);
    }
    return {...result,work:w.id};
  }

  async function incoming({channel,event,text,reference,quoted,file}:Incoming) {
    const refs=list().filter(m=>sameTopic(current(m).profile.delivery,channel) ||
      m.receipts.some(r=>r.kind==="message" && r.status==="sent" && sameTopic(r.channel,channel)));
    const match=(reference ?? "").split("/");
    const byReply=quoted && refs.find(m=>m.receipts.some(r=>r.message===quoted && sameTopic(r.channel,channel)));
    const key=text.match(/^\/(?:case|follow)(?:@\w+)?\s+([a-f\d-]{8,36})\s*/i)?.[1];
    const candidates=refs.filter(m=>m.id.startsWith(key || match[0] || "-"));
    let m=byReply || (candidates.length===1 ? candidates[0] : undefined);
    const listText=()=>refs.slice(0,10).map(m=>m.id.slice(0,8)+" · "+current(m).profile.goal.slice(0,32)).join("\n");
    if (/^\/(?:cases|mandates)(?:@\w+)?$|^我的委托$/i.test(text)) return {text:listText() || "这里暂无委托。发送「委托 学习 目标」或「委托 工作 目标」即可开始。"};
    if (!m && (reference || key)) return {text:"找不到原记录，请从下列委托选择。\n"+listText()};
    if (!m) {
      const request=text.match(/^(?:\/(?:case|mandate)(?:@\w+)?\s+|(?:请)?(?:委托|交办|帮我跟进|请跟进)[\s，,：:]*)?(生活|学习|工作|投资)(?:委托|安排|任务|研究)?[\s，,：:]+(.+)$/s);
      if(!request) return;
      const domain=({生活:"life",学习:"learning",工作:"work",投资:"investment"} as Record<string,Domain>)[request[1]];
      const goal=request[2].trim();
      const d=defaults();
      if(!d)return {text:"请先在 Web 选择默认负责人和推理服务。"};
      let context: MarketContext|undefined;
      if(domain==="investment") {
        const catalog=await tool<Catalog>("catalog");
        const symbol=goal.match(/\b[A-Za-z][A-Za-z0-9]{1,18}\b/)?.[0].toUpperCase();
        const products=catalog.products.filter(item=>item.symbol===symbol || item.symbol===symbol+"USDT" || item.symbol.endsWith(":"+symbol));
        const product=products.length===1?products[0]:products.find(p=>goal.toLowerCase().includes(p.venue.toLowerCase()));
        const choices=catalog.pools.filter(p=>product && p.markets.includes(product.market) && (!p.bound || p.venue===product.venue));
        if(!product || choices.length!==1)return {text:"请指定标的与交易场所，或在 Web 选择产品和资金池。"};
        m=refs.find(x=>current(x).profile.market?.pool===choices[0].id && x.status==="active");
        if(!m)context={pool:choices[0].id, products:[product.id],interval:3600,lookback:120,
          include:["bars","book","derivatives","factors","news","signals","strategies"],required:["bars"]};
      }
      if(!m) {
        const result=create({event,domain,profile:{agent:d.agent,goal,delivery:channel,market:context}});
        return {text:"已接手 · "+result.id.slice(0,8)+"。回复本条可补充资料。",reference:result.id};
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
    await change(m,{event,action,text:line,view:selected,version:current(m).version,profile,file},file?.original);
    return {text:(action==="pause"?"已暂停":action==="close"?"已结束":action==="revise"?"已修订，正在复核":"已接续原事项")+" · "+m.id.slice(0,8),reference:link};
  }

  const route:RouteHandler=async({req,res,path,method,auth,json,readBody})=>{
    if(!path.startsWith("/api/agency/"))return PASS;
    if(!allowed(auth))return json(res,403,{error:"请使用本人的助手会话"});
    const [, , ,kind,key,sub,ref]=path.split("/");
    try {
      if(kind==="home" && method==="GET")return json(res,200,desk());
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
