import { assetCode } from "../../shared/investment-scope.ts";
import type { Catalog, MarketContext, Observation, Product } from "../../shared/agency.ts";

export const periods:Record<string,number>={"1m":60,"3m":180,"5m":300,"15m":900,"1h":3600,"4h":14400,"1d":86400};
const time=(seconds:number)=>new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Singapore",month:"2-digit",day:"2-digit",
  hour:"2-digit",minute:"2-digit",hour12:false}).format(seconds*1000);
const amount=(n:unknown)=>typeof n==="number" && Number.isFinite(n)?n.toLocaleString("en-US",{maximumSignificantDigits:9}):"未取得";
type Read=<T>(name:string,body?:object)=>Promise<T>;
type Quote={text:string;chart?:string};

const names:Record<string,string>={
  比特币:"BTC",以太坊:"ETH",以太币:"ETH",索拉纳:"SOL",狗狗币:"DOGE",币安币:"BNB",瑞波币:"XRP",
  英伟达:"NVDA",英伟達:"NVDA",超威半导体:"AMD",特斯拉:"TSLA",苹果:"AAPL",微软:"MSFT",台积电:"TSM",亚马逊:"AMZN",
};
export const normalize=(s:string)=>s.trim().toUpperCase().replace(/[-/](?=USDT$)/,"");
export function symbolText(s:string) {
  for(const [name,code] of Object.entries(names))s=s.replaceAll(name," "+code+" ");
  return s.replaceAll("币安"," binance ").replace(/(\d+)\s*(分钟|小时|日线)/g,
    (_,n,unit)=>" "+n+(unit==="分钟"?"m":unit==="小时"?"h":"d")+" ").trim();
}
export const productCodes=(p:Product)=>[normalize(p.symbol),assetCode(p)].filter(Boolean);
export const typoHint="未找到 NVIDA。英伟达的股票代码是 NVDA，请核对后再发送。";

// 没有研究动词的明确行情请求只查目录和报价，不触发模型或改动目标。
export async function telegramQuote(line:string,read:Read):Promise<Quote|undefined>{
  const query=symbolText(line).replace(/[?？。]$/,"").trim();
  const match=query.match(/^(?:查(?:询)?|看(?:下|一下)?|报价|行情|价格)?\s*(?:(binance|hyperliquid)\s+)?([a-z0-9:._/-]{1,48})(?:\s+(1m|3m|5m|15m|1h|4h|1d))?\s*(?:行情|报价|价格|现价|多少钱)?$/i);
  if(!match || !/[a-z]/i.test(match[2]) || /^(?:\/|[0-9]+[mhd]$)/i.test(match[2]))return;
  const venue=match[1]?.toLowerCase(), symbol=normalize(match[2]), period=match[3]?.toLowerCase()??"1h";
  const {products,pools}=await read<Catalog>("catalog");
  const candidates=products.filter(p=>(!venue || p.venue.toLowerCase()===venue) && productCodes(p).includes(symbol))
    .filter(p=>pools.some(pool=>pool.markets.includes(p.market)));
  if(!candidates.length)return {text:symbol==="NVIDA"?typoHint:"产品目录中没有匹配 "+symbol+"，请核对代码或在交易概览选择完整产品。"};
  if(candidates.length>1)return {text:"多个市场有这个标的，请选具体产品。\n"+
    candidates.slice(0,5).map(p=>"/trade "+p.venue+" "+p.symbol+" "+period+" · "+p.kind+" · "+p.currency).join("\n")};
  const p=candidates[0];
  const pool=pools.find(a=>a.markets.includes(p.market) && a.venue===p.venue)??pools.find(a=>a.markets.includes(p.market))!;
  const scope:MarketContext={pool:pool.id,products:[p.id],interval:periods[period],lookback:96,
    include:["bars","book","derivatives"],required:["bars"]};
  const result=await read<Pick<Observation,"instruments"|"as_of">>("market",scope);
  const item=result.instruments[0], b=item?.data.bars?.at(-1);
  const market=p.market==="US_EQUITY"?"美股相关":"加密资产";
  const kind=p.kind==="PERPETUAL"?"永续合约":p.kind==="TOKENIZED_EQUITY"?"代币化股票":p.kind;
  const lines=[p.symbol+" · "+p.venue+" · "+market+" · "+kind+" · "+period];
  if(b){
    const stale=result.as_of-b.close_at>scope.interval+120;
    lines.push("收盘 "+amount(b.c)+" "+p.currency+(b.o>0?"  "+((b.c/b.o-1)*100).toFixed(2)+"%":""),
      "开 "+amount(b.o)+"  高 "+amount(b.h)+"  低 "+amount(b.l),
      "收盘时间 "+time(b.close_at)+" · 可见 "+time(b.available_at)+" · "+item.closed+"/"+item.requested+" 根"+(stale?" · 非最新行情":""));
  }else lines.push(item?.error?"行情服务暂不可用。":"本窗口没有完整收盘线。");
  const book=item?.data.book?.[0] as {best_bid_avg:number;best_ask_avg:number;t:number}|undefined;
  if(book)lines.push("买一 / 卖一均价 "+amount(book.best_bid_avg)+" / "+amount(book.best_ask_avg)+" · "+time(book.t));
  const metrics=item?.data.derivatives?.[0] as {funding_rate:number|null;t:number}|undefined;
  if(metrics?.funding_rate!=null)lines.push("指示资金费率 "+amount(metrics.funding_rate*100)+"% · "+time(metrics.t));
  if(item?.missing.length)lines.push("缺失 · "+item.missing.map(k=>k==="book"?"盘口":k==="derivatives"?"衍生品":k==="bars"?"行情":k).join("、"));
  lines.push("截至 "+time(result.as_of)+" UTC+8 · 仅查行情，未创建委托");
  const target=new URLSearchParams({market:p.market,venue:p.venue,symbol:p.symbol,period});
  return {text:lines.join("\n"),chart:"home?"+target.toString()};
}
