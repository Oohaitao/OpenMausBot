import {soulSystemPrompt} from "../bot-folder.ts";
import { z } from "zod";
import { assetKey, listedProduct } from "../../shared/investment-scope.ts";
import { disciplines, investmentHistory, sources, type Catalog, type Mandate, type MarketContext, type Topic } from "../../shared/agency.ts";
import { normalize, periods, productCodes, symbolText, typoHint } from "./telegram-quote.ts";
import type { Host } from "./host.ts";
import { current, type Ledger } from "./ledger.ts";
import type { Receipt } from "../../shared/agency.ts";

export const request = z.object({
  event:z.string().min(1), text:z.string().trim().min(1), domain:z.enum(disciplines).optional(), once:z.boolean().optional(),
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

const inputs=sources.filter(s=>s!=="strategies");
const market=(pool:string,interval=900):MarketContext=>({pool,products:[],interval,lookback:120,include:inputs,required:[]});

// 只读取用户写明的范围，目标原文和判断留给投资智能体。
function investmentScope(goal:string, products:Catalog["products"]) {
  const codes=new Set(products.flatMap(productCodes));
  const venues=new Set(products.map(p=>p.venue.toLowerCase()));
  const symbols=new Set<string>();
  let venue:string|undefined,interval:number|undefined;
  // 含汉字的合约需按完整代码提取，避免将中文名称误作场所或普通语句。
  goal=goal.replace(/usdt/gi,"USDT");
  if(/\bNVIDA\b/i.test(goal) && !codes.has("NVIDA"))throw new Error(typoHint);
  for(const {symbol} of products)if(/[\u4e00-\u9fff]/.test(symbol) && goal.includes(symbol)){
    symbols.add(symbol);
    goal=goal.replaceAll(symbol," ");
  }
  const line=symbolText(goal).replace(/(\w+):(?=\w)/g,(s,v)=>venues.has(v.toLowerCase())?v+" ":s);
  const tokens=line.match(/[a-z0-9_]+(?::[a-z0-9_]+|[-/]USDT)?/gi)??[];
  const names=tokens.filter(t=>!venues.has(t.toLowerCase()) && !/^\d+[mhd]?$/i.test(t));
  for(const token of tokens) {
    const word=token.toLowerCase();
    if(venues.has(word)) {
      if(venue && venue!==word)throw new Error("请分开指定不同交易场所的委托。");
      venue=word;
    } else if(/^\d+[mhd]$/.test(word)) {
      if(!periods[word] || interval && interval!==periods[word])throw new Error("请指定一个行情周期，可选 1m、3m、5m、15m、1h、4h、1d。");
      interval=periods[word];
    } else {
      const code=normalize(token);
      if(/^\d+$/.test(code))continue;
      if(!codes.has(code) && /^(?:研究|跟踪|补查|观察|分析|核实|仅研究)\s*$/i.test(line.split(token,1)[0].trim()) &&
        /^[A-Z]{2,10}$/.test(token) && !/^(?:ETF|API|AI|USD|USDT|GDP|CPI|PCE|FOMC|CLI)$/.test(code)){
        throw new Error("目录未找到 "+code+"，请核对产品代码，不会扩大研究范围。");
      }
      // 英文普通词也可能是合约简称（如 the、on），简称需大写或独立输入。
      if(/.+USDT$|[A-Z]:[A-Z]/.test(code) || codes.has(code) && (token===code || names.length===1))
        symbols.add(code);
    }
  }
  return {symbols:[...symbols],venue,interval};
}

function inConversation(m:Mandate,channel:Topic) {
  const same=(topic?:Topic)=>investmentHistory(topic,channel);
  return same(current(m).profile.delivery) || m.receipts.some(r=>r.kind==="message" && r.status==="sent" && same(r.channel));
}

// 只有用户明确说明关联时，才将点名的产品作为证据。名单外目标不能静默改成旁证。
function purpose(goal:string) {
  const relation=goal.match(/^(.+?)(?:对(?!比)|如何影响)(.+?)(?:的影响|有何影响|有什么影响|影响如何|会有何影响|的作用|的关联)/s);
  if(relation)return {target:relation[2],evidence:relation[1]};
  const suffix=goal.match(/^(.+?)[，,。；;]\s*(?:补查|参考|旁证|关联证据|对照)\s*[:：]?\s*(.+)$/s);
  if(suffix)return {target:suffix[1],evidence:suffix[2]};
  const extra=goal.match(/^(?:请)?(?:补查|关联证据|仅作旁证|参考)\s*[:：]?\s*(.+?)(?:作为(?:关联)?(?:证据|旁证))?$/s);
  return extra?{target:"",evidence:extra[1]}:{target:goal};
}

export function resolveInvestmentScope(goal:string,catalog:Catalog,available:Mandate[],channel?:Topic,reply?:Mandate,ids:string[]=[]) {
  const parts=purpose(goal);
  const target=investmentScope(parts.target,catalog.products);
  const evidence=new Set<string>();
  if(parts.evidence) {
    const source=investmentScope(parts.evidence,catalog.products);
    for(const symbol of source.symbols) {
      const options=catalog.products.filter(p=>(!source.venue || p.venue.toLowerCase()===source.venue) && productCodes(p).includes(normalize(symbol)));
      if(!options.length)throw new Error("找不到补查产品 "+symbol+"，请核对代码和场所。");
      if(options.length>1 && new Set(options.map(assetKey)).size!==1)
        throw new Error("请写明补查产品的交易场所和完整代码。");
      for(const item of options)evidence.add(item.id);
    }
    if(!target.interval && source.interval)target.interval=source.interval;
  }
  const preferred=/美股|美国股市/.test(parts.target)?"US_EQUITY":/加密|数字货币/.test(parts.target)?"CRYPTO":undefined;
  const account=parts.target.match(/(?:资金池|账户)\s*#?\s*(\d+)\b/)?.[1];
  const directory={
    pools:catalog.pools.filter(pool=>(!preferred || pool.markets.includes(preferred)) &&
      (!account || pool.accounts.some(a=>a.id===Number(account)))),
    products:catalog.products.filter(p=>(!preferred || p.market===preferred) && (!ids.length || listedProduct(p,ids))),
  };
  if(ids.length)directory.pools=directory.pools.filter(pool=>directory.products.some(p=>
    pool.markets.includes(p.market) && listedProduct(p,ids,pool)));
  for(const symbol of target.symbols) {
    const matches=catalog.products.filter(p=>productCodes(p).includes(normalize(symbol)) &&
      (!target.venue || p.venue.toLowerCase()===target.venue));
    if(!matches.length)throw new Error("目录中未找到 "+symbol+"，请核对产品代码与场所。");
    if(ids.length && !matches.some(p=>listedProduct(p,ids)))
      throw new Error(symbol+" 不在你的交易名单中。只看行情可发「/trade "+symbol+" 1h」，作为旁证请回复原判断并说明它与当前目标的关系。");
  }
  if(!directory.pools.length || reply && !directory.pools.some(p=>p.id===current(reply).profile.market?.pool))
    throw new Error("请核对资金池和市场。跨市场取证可回复原判断，说明要补查的产品与原目标的关系。");
  if(ids.length && !directory.pools.some(pool=>directory.products.some(p=>pool.markets.includes(p.market))))
    throw new Error("这个资金池没有可用的名单资产。请切换资金池或检查交易名单，原持仓和挂单仍需核对。");
  const result=resolveScope(target,directory,available,channel,reply);
  if(parts.evidence && !result.existing && !target.symbols.length)
    throw new Error("请回复要补查的原判断，或说明这些资料对哪个投资目标有影响。");
  return {...result,evidenceProducts:evidence.size?[...evidence]:undefined};
}

function resolveScope({symbols,venue,interval}:{symbols:string[];venue?:string;interval?:number},
    {pools,products}:Catalog,available:Mandate[],channel?:Topic,reply?:Mandate):{existing?:Mandate;context?:MarketContext} {
  const open=available.filter(m=>m.domain==="investment" && m.status!=="closed" && pools.some(p=>p.id===current(m).profile.market?.pool));
  let existing=reply,pool=reply && current(reply).profile.market?.pool;
  const selected=new Set<string>();
  if(!symbols.length) {
    const choices=pools.filter(group=>products.some(p=>group.markets.includes(p.market) && (!venue || p.venue.toLowerCase()===venue)));
    const active=open.filter(m=>m.status==="active" && channel && inConversation(m,channel) && choices.some(p=>p.id===current(m).profile.market?.pool));
    if(!existing && active.length===1)existing=active[0];
    if(!existing){
      if(active.length>1 || choices.length!==1)
        throw new Error("请回复对应资金池的委托，或在交易概览中选择资金池。无需指定标的。");
      const chosen=choices[0].id;
      existing=open.find(m=>current(m).profile.market?.pool===chosen);
      if(!existing)return {context:market(chosen,interval)};
    }
    const scope=current(existing).profile.market!;
    if(venue && !choices.some(p=>p.id===scope.pool))
      throw new Error("原委托范围与指定交易场所不一致，请写明产品代码。");
    pool=scope.pool;
  }
  for(const symbol of symbols) {
    const code=normalize(symbol);
    const options=products.filter(p=>(!venue || p.venue.toLowerCase()===venue.toLowerCase()) && productCodes(p).includes(code));
    const matches=pools.flatMap(group=>options.filter(p=>group.markets.includes(p.market)).map(product=>({group,product})));
    if(!matches.length)throw new Error("当前产品目录与资金池没有匹配 "+(venue?venue+" ":"")+symbol+"，请核对交易场所和完整代码。");
    const compatible=matches.filter(x=>!pool || pool===x.group.id);
    if(!compatible.length)throw new Error("产品分属不同资金池，请分别发起研究。");
    const within=compatible.filter(({product,group})=>open.some(m=>{
      const scope=current(m).profile.market!;
      return scope.pool===group.id && scope.products.includes(product.id);
    }));
    const bound=compatible.filter(x=>x.group.bound && x.group.venue===x.product.venue);
    const choices=within.length?within:bound.length?bound:compatible;
    if(choices.length>1 && !venue && new Set(choices.map(c=>c.group.id)).size===1 &&
        new Set(choices.map(c=>assetKey(c.product))).size===1 && assetKey(choices[0].product)){
      pool=choices[0].group.id;
      for(const item of choices)selected.add(item.product.id);
      continue;
    }
    if(choices.length!==1)throw new Error("有多个匹配项，请写明场所和完整代码，或在详细委托中选择资金池。\n"+
      choices.slice(0,5).map(({product,group})=>product.venue+" "+product.symbol+" · "+group.id).join("\n"));
    pool=choices[0].group.id;
    selected.add(choices[0].product.id);
  }
  if(!pool)throw new Error("请选择具体的投资范围。");
  existing??=open.find(m=>current(m).profile.market!.pool===pool);
  if(existing){
    const scope=current(existing).profile.market!;
    const same=!selected.size || selected.size===scope.products.length && scope.products.every(id=>selected.has(id));
    if(same && (!interval || interval===scope.interval))return {existing};
    return {existing,context:{...scope,products:selected.size?[...selected]:scope.products,interval:interval??scope.interval}};
  }
  return {context:{...market(pool,interval),products:[...selected]}};
}

export async function understand(host:Host,ledger:Ledger,input:z.infer<typeof request>,catalog:()=>Promise<Catalog>,
    available:Mandate[],channel?:Topic) {
  const d=host.defaults();
  if(!d)throw new Error("先在设置里选择个人助手和推理 API。");
  const model=d.model??host.agents().find(a=>a.id===d.agent)?.model;
  if(!model)throw new Error("请选择用于委托的推理 API");
  const goal=input.text;
  let info: Description;
  let trace:StartReceipt|undefined;
  // 已选定业务的委托直接进入对应流程，只有未分类的自由输入需要意图识别。
  if(input.domain){
    info={domain:input.domain,symbols:[]};
  } else {
    const payload={model:model.model,actionStep:true,responseSchema:{},outputReserveTokens:1500,
      outputTokenParameter:"max_completion_tokens" as const,reasoningEffort:model.effort??model.variant,
      messages:[{role:"system" as const,content:guide+soulSystemPrompt(host.identity?.(d.agent)?.soul??"")},{role:"user" as const,
        content:JSON.stringify({goal,now:new Date().toISOString(),timezone:"Asia/Singapore"})}]};
    const result=await host.infer(d.agent,model,payload,{event:input.event,trigger:"intake",receipt:input.event});
    if(result.error)throw new Error("暂时无法理解委托 · "+result.error);
    const parsed=intent.safeParse(JSON.parse(result.text.trim().replace(/^```(?:json)?\s*/i,"").replace(/\s*```$/,"")));
    if(!parsed.success)throw new Error("请补充目标或直接选择委托类别。");
    info=parsed.data;
    trace={kind:"model",action:"理解委托",model,actualModel:result.actualModel,status:"received",source:"api",trigger:"intake",
      usageStatus:result.usage?"complete":"unavailable",
      request:result.requestId,usage:result.usage,input:ledger.artifact(payload),result:ledger.artifact({text:result.text,finishReason:result.finishReason})};
  }
  const profile:Start={agent:d.agent,goal,constraints:"",delivery:channel,due:date(info.due),quietUntil:date(info.quietUntil)};
  if(info.domain!=="investment")return {domain:info.domain,profile,trace};
  const problem=host.settingsError?.();
  if(problem)throw new Error(problem);
  const {existing,context,evidenceProducts}=resolveInvestmentScope(goal,await catalog(),available,channel,undefined,d.tradeList);
  if(existing)return {domain:info.domain,profile,trace,existing,context,evidenceProducts};
  if(!context)throw new Error("请确认资金池。");
  // 首次点名只缩小首项工作的输入，后续研究重新读取本人名单。
  profile.market=market(context.pool);
  return {domain:info.domain,profile,trace,context:context.products.length || context.interval!==900?context:undefined,evidenceProducts};
}
