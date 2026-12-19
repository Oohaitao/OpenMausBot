import { z } from "zod";
import { disciplines, sources, type Catalog, type Mandate, type MarketContext, type Topic } from "../../shared/agency.ts";
import type { Host } from "./host.ts";
import { current, type Ledger } from "./ledger.ts";
import type { Receipt } from "../../shared/agency.ts";

export const request = z.object({
  event:z.string().min(1), text:z.string().trim().min(1), domain:z.enum(disciplines).optional(),
});
const intent = z.object({
  domain:z.enum(disciplines), symbols:z.array(z.string()).default([]), venue:z.string().optional(),
  due:z.string().nullish(), quietUntil:z.string().nullish(),
});
export type StartReceipt = Omit<Receipt,"id"|"at"|"work">;
type Description = z.infer<typeof intent>;
type Start = { agent:string;goal:string;constraints:string;delivery?:Topic;market?:MarketContext;due?:number;quietUntil?:number };

const guide = `你负责理解个人委托，返回一个 JSON 对象。domain 必须是 life（家庭与日常事务）、work（项目和交付）、learning（学习与练习）、investment（投资研究与持仓）。不要回答或执行任务。
仅投资研究传 symbols（用户明确提及的交易品种代码数组，不要推荐或猜测标的）、venue（明确提及时使用，例如 binance）。有明确期限时用带时区 ISO 字符串 due，需要暂缓一般通知时用 quietUntil。不确定的字段省略。分清学习投资知识与实际投资研究。不得生成任何交易、发送或变更授权。`;
const date = (value?:string|null) => value && /(Z|[+-]\d\d:\d\d)$/.test(value) && Date.parse(value)>Date.now()?Date.parse(value):undefined;

export async function understand(host:Host,ledger:Ledger,input:z.infer<typeof request>,catalog:()=>Promise<Catalog>,
    available:Mandate[],channel?:Topic) {
  const d=host.defaults();
  if(!d)throw new Error("先在设置里选择个人助手和推理 API。");
  const model=d.model??host.agents().find(a=>a.id===d.agent)?.model;
  if(!model)throw new Error("请选择用于委托的推理 API");
  const goal=input.text;
  let info: Description;
  let trace:StartReceipt|undefined;
  // Explicitly classified personal work can start immediately. Free speech
  // uses the same chosen API on the Web and Telegram.
  if(input.domain && input.domain!=="investment"){
    info={domain:input.domain,symbols:[]};
  } else {
    const payload={model:model.model,actionStep:true,responseSchema:{},outputReserveTokens:1500,
      outputTokenParameter:"max_completion_tokens" as const,reasoningEffort:model.effort??model.variant,
      messages:[{role:"system" as const,content:guide},{role:"user" as const,
        content:JSON.stringify({goal,domain:input.domain,now:new Date().toISOString(),timezone:"Asia/Singapore"})}]};
    const result=await host.infer(d.agent,model,payload);
    if(result.error)throw new Error("暂时无法理解委托 · "+result.error);
    const parsed=intent.safeParse(JSON.parse(result.text.trim().replace(/^```(?:json)?\s*/i,"").replace(/\s*```$/,"")));
    if(!parsed.success)throw new Error("请补充目标或直接选择委托类别。");
    info=parsed.data;
    if(input.domain)info.domain=input.domain;
    trace={kind:"model",action:"理解委托",model,actualModel:result.actualModel,status:"received",
      request:result.requestId,usage:result.usage,input:ledger.artifact(payload),result:ledger.artifact({text:result.text,finishReason:result.finishReason})};
  }
  const profile:Start={agent:d.agent,goal,constraints:"",delivery:channel,due:date(info.due),quietUntil:date(info.quietUntil)};
  if(info.domain!=="investment")return {domain:info.domain,profile,trace};
  const {pools,products}=await catalog();
  const selected:string[]=[];
  let pool:string|undefined,existing:Mandate|undefined;
  for(const symbol of info.symbols) {
    const code=symbol.trim().toUpperCase().replace(/[-/]/g,"");
    const options=products.filter(p=>(!info.venue || p.venue.toLowerCase()===info.venue.toLowerCase()) &&
      (p.symbol===code || p.symbol===code+"USDT" || p.symbol.endsWith(":"+code)));
    const matches=pools.flatMap(group=>options.filter(product=>group.markets.includes(product.market) &&
      (!group.bound || group.venue===product.venue)).map(product=>({group,product})));
    const within=matches.filter(({product,group})=>available.some(m=>{
      const scope=current(m).profile.market;
      return m.status!=="closed" && scope?.pool===group.id && scope.products.includes(product.id);
    }));
    const choice=within.length===1?within[0]:matches.length===1?matches[0]:undefined;
    if(!choice || pool && pool!==choice.group.id)throw new Error("请指定标的与交易场所，或通过详细委托分别选择资金池。");
    pool=choice.group.id;
    selected.push(choice.product.id);
    existing=available.find(m=>m.status!=="closed" && current(m).profile.market?.pool===pool);
  }
  if(!pool)throw new Error("请说明要研究的产品，或打开详细委托选择市场范围。");
  if(existing){
    if(existing.status==="paused")throw new Error("这项投资委托已暂停，请在原记录恢复后继续。");
    const scope=current(existing).profile.market!;
    const products=[...new Set(selected)];
    const same=products.length===scope.products.length && products.every(key=>scope.products.includes(key));
    return {domain:info.domain,profile,trace,existing,context:same?undefined:{...scope,products}};
  }
  profile.market={pool,products:selected,interval:3600,lookback:120,include:[...sources],required:["bars"]};
  return {domain:info.domain,profile,trace};
}
