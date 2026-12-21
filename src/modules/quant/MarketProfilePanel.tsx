import { qtr } from "./quant-ui";

export type ProfileRole="analysis"|"decision";
export interface ProfileSnapshot {
  role: ProfileRole;
  selection: {hash?:string;revision?:number;account_revision?:number;source?:string;role?:ProfileRole;data_points?:string[]|null;timeframes?:Record<string,number>};
  counts: Record<string,number>;
  stale: boolean;
  available: string[];
}

const groups: [string, Record<string,string>][] = [
  ["价格与 K 线",{"price.last":"参考价","price.mark":"标记价","price.oracle":"预言机价","kline.open":"开盘","kline.close":"收盘","kline.high_low":"最高与最低","kline.volume":"成交量","bar.features":"涨跌及振幅"}],
  ["资金流与衍生品",{"flow.taker":"主动买入占比","flow.cvd":"主动买卖量差","derivatives.oi":"持仓量及变化","derivatives.funding":"资金费率","derivatives.liquidation":"清算分布"}],
  ["盘口与结构",{"orderbook.spread":"买卖价差","orderbook.imbalance":"盘口不平衡","orderbook.depth":"盘口深度","relationships":"量价与持仓关系","structure.key_levels":"关键价位","structure.regime":"市场状态"}],
  ["事件与新闻",{"events":"市场事件","news":"新闻摘要","news.url":"新闻链接"}],
  ["技术指标",{"technical.ema20":"EMA 20","technical.ema50":"EMA 50","technical.rsi14":"RSI 14","technical.atr14":"ATR 14","technical.boll":"布林带","technical.macd":"MACD"}],
  ["周期与因子",{"summary.timeframes":"周期摘要","summary.volatility":"波动率摘要","factors.top":"Top 因子","factors.derived":"衍生因子"}],
];
const labels:Record<string,string>=Object.assign({},...groups.map(([,fields])=>fields));
export const pointLabel=(key:string)=>qtr(key,labels[key]??key);
export const roleLabel=(role:ProfileRole)=>role==="decision"?qtr("Decision","决策"):qtr("Analysis","分析");
export const selectionSource=(source?:string)=>({default:"系统默认",inherited:"继承账户",saved:"角色设置",legacy_default:"与旧版默认配置一致"}[source??""]??"来源未记录");
