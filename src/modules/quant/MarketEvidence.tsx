import { useState } from "react";
import { accountRiskFields, formatLimit } from "./risk-input";
import { pointLabel, roleLabel, selectionSource, type ProfileSnapshot } from "./MarketProfilePanel";

type Fields = Record<string,unknown>;
type FieldTable = {columns?: string[];data?:unknown[][]};
type Frame = FieldTable & {candles?:Fields[];gaps?: Fields[]|FieldTable};
type Market = Fields & {
  market?:Fields;timeframes?:Record<string,Frame>;realtime?:Fields;klines?:Fields[];
  liquidation?:{freshness?:{status?:string;age_seconds?:number;threshold_seconds?:number};available?:boolean;reason?:string};
};
export type MarketInput = {
  role:ProfileSnapshot["role"]; selection:ProfileSnapshot["selection"]; market:Market; input:Fields;
  output?:Fields; receipt:{omitted_stale_liquidation?:boolean;prepared_only?:boolean}; envelope:Fields; snapshot:string;
};
const names:Record<string,string> = {
  venue_symbol:"交易所标的",instrument_type:"产品类型",quote_currency:"报价币",received_at:"接收时间",currency:"币种",
  equity:"权益",available:"可用金额",initial_margin:"初始保证金",used_for_sizing:"用于计算仓位",orders_authorized:"下单授权",
  matching_timeframe:"匹配周期",bar_closed_at:"匹配窗口闭合",selected_version_id:"匹配版本",factor_snapshot_id:"因子快照",
  risk_check:"独立风控检查",reviewed_at:"复盘回执时间",memory_delivered:"GBrain 已接收",assessment_kind:"判断分类",
  signal_timeframe:"信号周期",signal_closed_at:"信号闭合",signal_valid_until:"有效期至",eligibility:"满足准入",readiness:"已就绪",
  price:"参考价",mark_price:"标记价",mark:"标记价",oracle:"预言机价",oracle_price:"预言机价",funding_rate:"资金费率",
  funding:"资金费率",funding_rate_change_24h:"24h 费率变化",basis_bps:"基差 (bp)",open_interest:"未平仓量",
  spread_bps:"价差 (bp)",sample_age_ms:"样本年龄 (ms)",snapshot_id:"快照",market_source:"市场来源",
  market_asof:"行情截止",deadline:"截止时间",source_bar_closed_at:"K 线闭合",available_at:"可用时间",snapshot_time:"快照时间",
  created_at:"创建时间",cutoff:"截止",updated_at:"更新时间",timestamp:"时间",ts:"时间",reference_price:"基准价",
  total_assets:"总资产",cash:"可用资金",frozen_cash:"冻结资金",positions:"持仓",position:"持仓",limits:"风险约束",
  strategy_version_id:"策略版本",summary:"结论",reason:"理由",plan_action:"计划动作",action:"动作",intent:"入场意图",
  supporting_evidence:"支持依据",wait_conditions:"等待条件",counter_thesis:"反方依据",invalidation:"失效条件",
  direction:"方向",expected_horizon:"预期持有期",entry_plan:"入场方式",requested_risk:"风险请求",stop_loss:"止损",take_profit:"止盈",
  factor_evidence:"因子证据",factors:"因子",name:"名称",value:"值",unit:"单位",period:"周期",missing:"缺失",quality:"质量",
  validation_independence:"独立性",segments:"分段表现",windows:"样本窗口",cost_basis:"成本口径",rejection_reasons:"拒绝原因",
  memory_id:"记忆",finding:"内容",event_key:"原始事件键",event_type:"事件类型",occurred_at:"发生时间",status:"状态",
  open_at:"开盘时间",close_at:"收盘时间",missing_kline_minutes:"缺 K 线 (分钟)",missing_flow_minutes:"缺资金流 (分钟)",
  fee_rate:"手续费率",slippage:"滑点",price_to_usd:"美元换算率",half_spread:"半价差",funding_coverage:"资金费覆盖",
  stop_min:"最小止损距离",stop_risk:"保证金止损风险上限",position_portion_tolerance:"仓位相对容差",entry_deviation:"入场价偏差上限",take_profit_min:"最小止盈距离",
  min_stop_distance:"最小止损距离",min_take_profit_distance:"最小止盈距离",
  leverage:"杠杆",margin_per_entry:"单次保证金上限",margin_total:"总保证金上限",max_leverage:"杠杆上限",
  counter_evidence:"反证",lesson:"复盘结论",window_start:"开始时间",window_end:"到期时间",fetched_at:"实际观测时间",sample_count:"样本数",
  funding_change_24h:"24h 费率变化",return_pct:"涨跌幅",range_pct:"振幅",oi_delta_pct:"持仓变化率",
  captured_at:"采集时间",observed_at:"观测时间",generated_at:"生成时间",cutoff_timestamp:"截止时间",
  o:"开",h:"高",l:"低",c:"收",open:"开",high:"高",low:"低",close:"收",volume:"成交量",net_taker_volume:"主动净量",
  taker_buy_ratio:"主动买入比",open_interest_change_ratio:"持仓变化率",return_ratio:"收益率",range_ratio:"振幅",close_position:"收盘位置",
};
const labels: Record<string,string[]> = {
  "price.last":["price"],"price.mark":["mark","mark_price"],"price.oracle":["oracle","oracle_price"],
  "kline.open":["o","open"],"kline.close":["c","close"],"kline.high_low":["h","high"],"kline.volume":["volume"],
  "bar.features":["return_ratio","return_pct","range_ratio","range_pct"],"flow.cvd":["cvd","net_taker_volume"],
  "flow.taker":["taker_buy_ratio"],"derivatives.oi":["open_interest","open_interest_change_ratio","oi_delta_pct"],
  "derivatives.funding":["funding_rate","funding"],"derivatives.liquidation":["liquidation"],"orderbook.spread":["spread_bps"],
  "orderbook.imbalance":["imbalance_l5","imbalance_top_5_levels"],"orderbook.depth":["orderbook"],
  relationships:["relationships"],events:["events"],news:["news"],"structure.regime":["regime"],
  "factors.derived":["derived_factors"],"factors.top":["top_factors"],"structure.key_levels":["key_levels"],
  "summary.timeframes":["timeframe_summary"],"summary.volatility":["volatility_summary"]
};

export function evidenceRows<T = Fields>(data:T[]|FieldTable|undefined):T[] {
  if (Array.isArray(data)) return data;
  return (data?.data??[]).map(row=>Object.fromEntries((data?.columns??[]).map((key,i)=>[key,row[i]])) as T);
}
const display = (key:string,value:unknown) => {
  if (value==null||value==="") return "未记录";
  const riskField = key==="min_stop_distance" ? "stop_min" : key==="min_take_profit_distance" ? "take_profit_min" :
    accountRiskFields.find(field=>field===key);
  if (riskField) return typeof value==="string" && value.endsWith("%") ? value : formatLimit(riskField,value);
  if (typeof value==="boolean") return value?"是":"否";
  if (typeof value==="string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value))) {
    return new Date(value).toLocaleString(undefined,{hour12:false});
  }
  if (typeof value==="number" && /(_at|_time|_asof|_until|deadline|timestamp|^ts|cutoff|window_start|window_end)$/.test(key) && value>1e9) {
    return new Date(value>1e12?value:value*1000).toLocaleString(undefined,{hour12:false});
  }
  return String(value);
};

function FieldsList({data}:{data:unknown}) {
  const [limit,expand] = useState(12);
  if (data===null || typeof data!=="object") return <span>{display("",data)}</span>;
  const entries = Object.entries(data).filter(([,v])=>v!==undefined);
  if (!entries.length) return <span className="qr-muted">无条目</span>;
  return <div>{entries.slice(0,limit).map(([k,v],index)=>{
    // Portfolio exposure reports stop_risk as money. The account setting is a margin ratio.
    const amount = k==="stop_risk" && ("gross_exposure" in data || "symbol_exposure" in data);
    const key = Array.isArray(data) ? String(index+1) : amount ? "止损风险金额" : names[k]??k;
    return v!=null && typeof v==="object"
      ? <EvidenceFields key={k} data={v} title={key+(Array.isArray(v)?" · "+v.length:"")}/>
      : <div key={k} className="qr-pair"><span title={k}>{key}</span><span>{display(amount?"":k,v)}</span></div>;
  })}
    {entries.length>limit && <button className="qr-link" onClick={()=>expand(limit+20)}>继续查看 · 还有 {entries.length-limit} 项</button>}
  </div>;
}

export function EvidenceFields({title,data,open=false}:{title?:string;data:unknown;open?:boolean}) {
  const [shown,toggle] = useState(open);
  if (data==null) return null;
  if (!title) return <FieldsList data={data}/>;
  return <details className="qr-evidence" open={shown} onToggle={e=>toggle(e.currentTarget.open)}>
    <summary>{title}</summary>
    {shown && <FieldsList data={data}/>}
  </details>;
}

const frameSeconds: Record<string,number> = {"1m":60,"3m":180,"15m":900,"1h":3600,"4h":14400,"1d":86400};

function Bars({period,frame}:{period:string;frame:Frame}) {
  const rows=frame.candles ?? evidenceRows(frame);
  const [count,setCount]=useState(10);
  const width=frameSeconds[period];
  const keys=frame.columns ?? Object.keys(rows[0]??{});
  const gaps=evidenceRows(frame.gaps);
  const columns=[...(width?["open_at","close_at"]:[]),...keys.filter(k=>!width || !["ts","timestamp"].includes(k)),
    ...(gaps.length?["missing_kline_minutes","missing_flow_minutes"]:[])];
  const visible=rows.slice(-count).reverse().map(row=>{
    const start=Number(row.timestamp??row.ts);
    const gap=gaps.find(g=>g.timestamp===start);
    return {...row,...(Number.isFinite(start)&&width?{open_at:start,close_at:start+width}:{}),
      missing_kline_minutes:gap?.missing_kline_minutes??"—",missing_flow_minutes:gap?.missing_flow_minutes??"—"} as Fields;
  });
  return <details className="qr-evidence">
    <summary>{period} · {rows.length} 根 · {columns.length} 列{gaps.length>0 && <span className="qr-warn"> · {gaps.length} 处缺口</span>}</summary>
    <div className="qr-table" tabIndex={0}>
      <table><caption>{period} 原始记录 · 最新在前{width?" · 收盘时间按周期推算":""}</caption>
        <thead><tr>{columns.map(k=><th key={k} title={k}>{names[k]??k}</th>)}</tr></thead>
        <tbody>{visible.map((row,i)=><tr key={i}>{columns.map(k=>
          <td key={k}>{display(k,row[k])}</td>)}</tr>)}</tbody>
      </table>
    </div>
    {rows.length>count && <button className="qr-link" onClick={()=>setCount(count+20)}>再看较早的 K 线</button>}
    {gaps.length>0 && <EvidenceFields data={frame.gaps} title="缺口位置与分钟数"/>}
  </details>;
}

function summarize({role,market,selection}:MarketInput):ProfileSnapshot {
  const fields = new Set<string>();
  const extract=(obj:Fields)=>Object.entries(obj).forEach(([key,v])=>{
    if (v!=null && (!Array.isArray(v) || v.length)) fields.add(key);
  });
  extract(market);extract(market.market??{});extract(market.realtime??{});
  const counts:Record<string,number>={};
  for(const [period,frame] of Object.entries(market.timeframes??{})){
    const rows=frame.candles ?? evidenceRows(frame);
    counts[period]=rows.length;
    rows.forEach(extract);
  }
  const stale=market.liquidation?.freshness?.status==="STALE";
  if (stale || market.liquidation?.available===false) fields.delete("liquidation");
  const hasValue=(value:unknown):boolean=>value!=null && (typeof value!=="object" || Object.values(value).some(hasValue));
  if ((market.regime as Fields|undefined)?.status==="unavailable") fields.delete("regime");
  if ((market.top_factors as {items?:unknown[]}|undefined)?.items?.length===0) fields.delete("top_factors");
  if (!Array.isArray(market.orderbook) || !market.orderbook.some(row=>row.bid_depth_avg!=null || row.ask_depth_avg!=null)) fields.delete("orderbook");
  if (hasValue(market.factors)) fields.add("derived_factors");
  const summaries=Object.values((market.timeframe_summaries??{}) as Record<string,Fields>);
  if (summaries.some(x=>hasValue(x.levels))) fields.add("key_levels");
  if (summaries.some(x=>hasValue(x.trend)||hasValue(x.momentum)||hasValue(x.volume))) fields.add("timeframe_summary");
  if (summaries.some(x=>hasValue(x.volatility))) fields.add("volatility_summary");
  const available=Object.entries(labels).filter(([,keys])=>keys.some(k=>fields.has(k))).map(([point])=>point);
  const technical=Object.values((market.technical??{}) as Record<string,Fields>);
  for (const point of selection.data_points??[]) {
    if (point.startsWith("technical.") && technical.some(t=>Object.keys(t).some(k=>k.toLowerCase()===point.split(".")[1] && hasValue(t[k])))) available.push(point);
  }
  if ((market.news as Fields[] | undefined)?.some?.(n=>n.source_url)) available.push("news.url");
  return {role,selection,counts,stale,available};
}

export function MarketEvidence({attempt,compare}:{attempt:MarketInput;compare?:MarketInput}) {
  const {market,selection,role}=attempt;
  const snapshot=summarize(attempt);
  const peer=compare && summarize(compare);
  const freshness=market.liquidation?.freshness;
  const periods=Object.keys(snapshot.counts);
  const missing=selection.data_points?.filter(key=>!snapshot.available.includes(key));
  const pool=attempt.input.entry_candidate_pool as Fields|undefined;
  const factorSet=(attempt.input.factor_evidence??pool?.factor_evidence) as {factors?:Fields[]|FieldTable}|undefined;
  const factors=evidenceRows(factorSet?.factors);
  const references=new Set(Array.isArray(attempt.output?.supporting_evidence)?attempt.output.supporting_evidence:[]);
  const elapsed=freshness?.age_seconds;
  return <section className="qr-section">
    <div className="qr-head">
      <h3>{roleLabel(role)}{attempt.receipt.prepared_only?"预备输入":"请求输入"}</h3>
    </div>
    <p className="qr-muted">行情截止 {display("market_asof",attempt.envelope.market_asof??market.cutoff_timestamp??market.as_of)}
      {" · "}配置 {selection.hash?.slice(0,10)??"未记录"}{selection.revision!=null && " · 版本 "+(selection.account_revision??selection.revision)}
      {" · "}{selectionSource(selection.source)}</p>
    <p className="qr-muted">来源 {String(market.market_source??"未记录")} · 生成 {display("generated_at",market.generated_at)}
      {" · "}{market.captured_at!=null ? "本机快照 "+display("captured_at",market.captured_at) :
        "获取 "+display("captured_at",market.fetched_at??market.ingested_at??market.received_at)}
      {" · "}产品 {market.instrument_type==="PERPETUAL"?"永续合约":String(market.instrument_type??"未记录")}
      {market.venue_symbol ? " · "+String(market.venue_symbol) : ""} · 报价币 {String(market.quote_currency??"未记录")}</p>
    {missing?.includes("events") && (market.data_quality as {warnings?:string[]})?.warnings?.includes("normalized_events_unavailable")
      && <p className="qr-muted">已选市场事件，标准化事件源未提供数据。新闻摘要单独配置。</p>}
    {peer && <p>{attempt.snapshot!==compare?.snapshot?"两次请求来自不同快照。":selection.hash && selection.hash===peer.selection.hash?"两份请求的快照和配置摘要相同。":"两份请求使用同一快照，可核对各自字段。"}
      {roleLabel(peer.role)}请求包含 {Object.entries(peer.counts).map(([tf,n])=>tf+" × "+n).join("，")||"未记录周期"}</p>}
    {snapshot.stale && <p className="qr-warn">清算已过期 · 已过 {elapsed==null?"未知":Math.floor(elapsed).toLocaleString()} 秒 · 有效期 {freshness?.threshold_seconds??"未知"} 秒。
      {attempt.receipt.omitted_stale_liquidation?"发送给模型前已移除数值。":market.liquidation?.available===false?"本次没有提供数值。":"历史请求带有过期值，不可用作当前依据。"}</p>}
    <div className="qr-facts qr-quotes">{Object.entries(market.market??{}).map(([k,v])=><div key={k}>{names[k]??k}<strong>{display(k,v)}</strong></div>)}</div>
    {market.price!=null && <p>行情价 {String(market.price)} · 观测 {display("observed_at",market.observed_at)} · {String(market.price_kind??"报价类型未记录")}</p>}
    {Array.isArray(market.klines) && <Bars period="1m" frame={{candles:market.klines}}/>}
    <EvidenceFields data={market.session} title="交易时段"/>
    <EvidenceFields data={market.baseline} title="原始基准"/>
    <EvidenceFields data={attempt.input.cost_basis} title="当时成本与换算依据"/>
    {periods.map(period=><Bars key={period} frame={market.timeframes![period]} period={period}/>)}
    {selection.timeframes && <p className="qr-muted">{["1d","4h","1h","15m","3m","1m"].filter(tf=>!periods.includes(tf)).map(tf=>
      tf+" "+(selection.timeframes?.[tf]?"已选，未取得":selection.timeframes?"未启用":"请求中未见")).join(" · ")}</p>}
    {selection.data_points && <details className="qr-evidence"><summary>当时选项 · {selection.data_points.length} 个数据点</summary>
      <p>{selection.data_points.map(pointLabel).join("、")}</p>
      {!!missing?.length && <p className="qr-warn">未能核实有效值 · {missing.map(pointLabel).join("、")}</p>}
    </details>}
    {factors.length>0 && <h3>因子依据 · {factors.length} 项</h3>}
    {factors.map((f,i)=><div key={i} className="qr-conclusion">
      <strong>{String(f.name)} · {String(f.period)} · {display("value",f.value)} {String(f.unit||"单位未记录")}</strong>
      <p>闭合 {display("source_bar_closed_at",f.source_bar_closed_at)} · 可用 {display("available_at",f.available_at)}</p>
      {f.factor_value_id!=null && references.has(String(f.factor_value_id)) && <p>输出直接引用了这条因子记录</p>}
      {Number(f.available_at)>Number(attempt.envelope.market_asof) && <p className="qr-warn">晚于判断时点，不能作为当时依据。</p>}
    </div>)}
    <EvidenceFields data={market.realtime} title="盘口与价差"/>
    <EvidenceFields data={market.liquidation} title="清算来源与时效"/>
    <EvidenceFields data={market.data_quality} title="行情质量与缺口"/>
    <EvidenceFields data={market.units} title="原始单位"/>
    <EvidenceFields data={market} title="查看全部原始行情字段"/>
  </section>;
}
