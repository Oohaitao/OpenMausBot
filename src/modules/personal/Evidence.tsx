import { useEffect, useState } from "react";
import type { Mandate, Observation, Outcome, Receipt, Report, Source, Study } from "../../../shared/agency";
import { sources } from "../../../shared/agency";
import { Artifact, get, kind, labels, PageList, percent, Raw, stamp, state } from "./common";

const amount=(value:unknown)=>value==null?"未核实":Number(value).toLocaleString("zh-CN",{maximumFractionDigits:8});
const direction:Record<string,string>={BUY:"拟买入",SELL:"拟卖出",NONE:"维持现状"};
export function OutcomeDetails({value}:{value:Outcome}) {
  return <section>
    <h4>到期复盘 · {stamp(value.assessedAt)}</h4><p>{value.baseline}</p>
    {value.findings.map((f,i)=><div className="tx-costs" key={i}>
      <strong>{String(f.product).split("/").at(-1)}</strong>
      {f.state==="MARKET_ONLY"?<>
        <p>{stamp(Number(f.from)*1000)} 至 {stamp(Number(f.to)*1000)} · {String(f.observations)} 根收盘线</p>
        <p>收盘价变化 {percent(f.marketChange)} · 区间最低 {percent(f.lowestClose)} · 最高 {percent(f.highestClose)}</p>
      </>:<p>{f.reason==="NO_BASELINE"?"原时点缺少基准价。":f.reason==="NO_CLOSE_BEFORE_DUE"?"到期前没有下一根收盘价。":
        "仅取得 "+String(f.observed)+" / "+String(f.expected)+" 根，待行情补齐。"}</p>}
    </div>)}
    <Raw title="复盘原件" value={value}/>
  </section>;
}

function providedRows(value:unknown) {
  if(Array.isArray(value))return value.length;
  if(value && typeof value==="object" && "last" in value && Array.isArray(value.last))return value.last.length;
  return 1;
}

export function MarketEvidence({m,v}:{m:Mandate;v:Report}) {
  const [obs,set]=useState<Observation>(),[provided,show]=useState<Map<string,number>>(),[failed,fail]=useState(false);
  useEffect(()=>{
    let live=true;
    const path="mandates/"+m.id+"/artifacts/";
    const ids=m.receipts.filter(r=>r.work===v.work && r.kind==="model" && r.input && r.status==="received").map(r=>r.input);
    void get<Observation>(path+v.snapshot).then(x=>{if(live)set(x);}).catch(()=>{if(live)fail(true);});
    void Promise.all(ids.map(async id=>{
      const packet=await get<{messages:{content:string}[]}>(path+id);
      return Object.entries(JSON.parse(packet.messages.at(-1)!.content).shown??{});
    })).then(items=>{
      if(!live || !items.length)return;
      const counts=new Map<string,number>();
      // Later turns can expand the same frozen sample. Do not count a repeated bar twice.
      for(const [ref,value] of items.flat())counts.set(ref,Math.max(counts.get(ref)??0,providedRows(value)));
      show(counts);
    }).catch(()=>{if(live)show(undefined);});
    return ()=>{live=false;};
  },[m.id,v.work,v.snapshot]);
  if(!obs)return <p role="status">{failed?"原件暂不可用，不使用最新行情替代。":"正在读取当时的行情…"}</p>;
  const p=obs.portfolio, risk=v.risk;
  return <>
    <section className="om-paper">
      <h3>资金与独立核算</h3>
      <div className="om-numbers">
        <div><span>实账户读取</span><strong>{state(p.status)}</strong></div>
        <div><span>仓位 / 在途</span><strong>{p.positions?.length??"—"} / {p.orders?.length??"—"}</strong></div>
        <div><span>风险结论</span><strong>{state(risk?.status)}</strong></div>
        <div><span>提交订单</span><strong>{risk?.orders_sent??"—"}</strong></div>
      </div>
      <p>记录于 {stamp(obs.as_of*1000)} · 资金池 {obs.scope.pool.slice(0,8)} · 余额和持仓仅在原件中展开</p>
      {risk?.blockers.map(k=><p className="om-alert" key={k}>{reasonFor(k)}</p>)}
      {!!risk?.adjustments.length && <>
        <h4>调仓测算 · 仅限本次目标，未提交订单</h4>
        {risk.adjustments.map((a,i)=><div className="tx-costs" key={i}>
          <strong>{String(a.product).split("/").at(-1)} · {direction[String(a.trade_side)]??"差额待核对"}</strong>
          <p>现有多头 {amount(a.long_quantity)} · 空头 {amount(a.short_quantity)} · 总敞口数量 {amount(a.gross_quantity)}</p>
          <p>目标数量 {amount(a.estimate_quantity)} · 调仓差额 {amount(a.quantity_delta)}</p>
          <p>调仓金额 {amount(a.turnover_usd)} USD · 手续费及滑点 {amount(a.estimated_trade_cost_usd)} USD · 新增保证金 {amount(a.incremental_margin_usd)} USD</p>
          <p>目标仓位压力测算 · 下跌 20% 时 {amount(a.stress_down_20_usd)} USD · 上涨 20% 时 {amount(a.stress_up_20_usd)} USD</p>
        </div>)}
      </>}
      {v.intent && v.intent.targets.map(t=><p key={t.product}>{t.product} · 目标 {percent(t.weight)} · {t.exit}</p>)}
      <Raw value={p} title="余额、持仓及在途原件"/><Raw value={risk} title="测算、约束与处理结果"/>
    </section>
    {obs.instruments.map(({product:b,data,gaps,closed,requested,missing,units,fx},i)=>{
      const bars=data.bars??[],prices=bars.map(k=>k.c),lo=Math.min(...prices),hi=Math.max(...prices);
      const line=prices.map((v,j)=>[j/(prices.length-1)*600,104-(v-lo)/(hi-lo||1)*94].join(",")).join(" ");
      return <section key={b.id} className="om-paper">
        <p className="om-kicker">{kind(b.market)} · {b.venue} · {kind(b.kind)}</p>
        <h3>{b.symbol} <small>{obs.scope.interval/60} 分钟 · {closed}/{requested} 根 · 内部缺口 {gaps}</small></h3>
        {prices.length>1 && <figure className="om-series">
          <figcaption>收盘价 · {prices.at(-1)} {b.currency} <span>区间 {lo} – {hi}</span></figcaption>
          <svg viewBox="0 0 600 110" preserveAspectRatio="none" role="img" aria-label={b.symbol+" 历史收盘价，按有数据的样本排列"}>
            <polygon points={"0,110 "+line+" 600,110"} fill="currentColor" opacity=".10"/>
            <polyline points={line} fill="none" stroke="currentColor" vectorEffect="non-scaling-stroke" strokeWidth="2"/></svg>
          <figcaption>{stamp(bars[0].close_at*1000)}<span>{stamp(bars.at(-1)!.close_at*1000)}</span></figcaption>
        </figure>}
        <div className="om-source-list">
          {sources.map(s=>{
            const ref=i+"."+s,seen=provided?.has(ref),usage=v.uses.find(u=>u.ref===ref);
            const policy=!obs.scope.include.includes(s)?"排除":obs.scope.required.includes(s)?"必看":"允许";
            return <div key={s}><strong>{labels[s]}</strong><span>{policy}</span>
              <span>{policy==="排除"?"未读取":missing.includes(s)?"缺失":(data[s]?.length??0)+" 项"}</span>
              <span>{!provided?"交付未知":seen?"已提供 "+provided.get(ref)+" 项":"未提供"}</span>
              <span>{usage?useName[usage.use]:seen?"未说明取舍":"—"}</span>
              {usage && <p>{usage.reason}</p>}
              {!!data[s]?.length && <Raw value={data[s]} title={sourceTitle(s,ref)}/>}</div>;
          })}
        </div><Raw value={{product:b,fx,units,scope:obs.scope}} title="产品、单位与换算来源"/>
      </section>;
    })}
    <Artifact mandate={m.id} hash={v.snapshot!} title="完整冻结快照"/>
  </>;
}
const sourceTitle=(s:Source,ref:string)=>labels[s]+"原件 · "+ref;
export const useName={adopt:"采纳",reject:"拒绝",cite:"引用"};
function reasonFor(key:string) {
  if(key.startsWith("REQUIRED_MISSING:"))return "缺少必看数据 · "+key.slice(17).split(",").map(k=>labels[k as Source]??k).join("、");
  return riskReason[key]??key;
}
const riskReason:Record<string,string>={
  CAPITAL_READ_FAILED:"未能读取交易所账户，请检查连接。",CAPITAL_INCOMPLETE:"资金字段不全，不能核算剩余额度。",
  CAPITAL_RESTRICTED:"交易所账户状态受限。",EXPOSURE_READ_INCOMPLETE:"持仓或挂单未读全，暂不估算调仓数量。",
  HEDGE_LEGS_NEED_RECONCILIATION:"同时存在多头与空头，需要分开核对，不能用净额推算调仓。",
  DIFFERENT_VENUE:"标的与当前资金池的交易场所不同，仅供研究。",BINANCE_UM_ALGO_ORDERS_UNAVAILABLE:"没有取得条件单，无法确认在途敞口。",
  PRICE_MISSING_OR_STALE:"有效价格缺失或过期。",FX_MISSING_OR_STALE:"缺少当前可用的美元换算价。",PRODUCT_TERMS_UNCONFIRMED:"合约条款或单位尚未核实。",
  ENTRY_MARGIN_LIMIT:"本次新增保证金超过可用额度。",CASH_AFTER_COSTS:"计入交易成本后将动用预留资金。",INTENT_EXPIRED:"本次意图已过有效期。",
  LOSS_BOUND_OR_EXIT_MISSING:"没有给出可核对的止损、风险上限或退出条件。",STOP_DIRECTION_OR_DISTANCE_INVALID:"止损方向或距离不符合约束。",AI_OR_ACCOUNT_LOSS_LIMIT:"预估止损损失超过上限。",
  NO_SUPPORTED_READ_CONNECTION:"该资金池尚无可核实的实账户读数。",CAPITAL_MISSING:"缺少账户资金，不能据此估算可用额度。",
  CAPITAL_STALE:"余额已过有效期，无法确认当前可用资金。",COSTS_INCOMPLETE:"手续费或滑点未核实。",SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED:"现货和币本位敞口未核对，不能认定整个组合的风险。",
  PENDING_ORDERS_NEED_RECONCILIATION:"仍有在途委托需要对账。",POSITION_PROTECTION_UNVERIFIED:"现有仓位的保护情况还未核实。",
  CASH_RESERVE_DEFICIT:"当前可用资金不足以覆盖现金预留。",CASH_RESERVE_CONFLICT:"拟议目标将占用已预留的资金。",
  CAPITAL_UNAVAILABLE:"未取得可用的资金回执。",EQUITY_UNAVAILABLE:"账户净值尚未确认。",
};
export function Research({study:s,id}:{study:Study;id:string}) {
  return <article className="om-paper"><p className="om-kicker">{s.product.symbol} · {s.method} · {s.method_version}</p>
    <h3>{s.question}</h3><p>{stamp(s.at)} · 同期尝试 {s.attempts} 次 · {s.overlapping?"样本重叠":"未发现前次样本重叠"}</p>
    <div className="om-numbers">{[s.training,s.holdout].map((sample,i)=><div key={i}><span>{i?"留出期":"探索期"} · {String(sample.n)} 组</span>
      <strong>{percent(sample.raw_mean)}</strong><small>平均变动 · 扣单次往返费用及滑点后 {percent(sample.after_fee_slippage)}</small></div>)}</div>
    <p>{s.interval/60} 分钟线 · 持有 {s.horizon_bars} 根 · 单边费用 {s.fee_bps_per_side??"未知"} 基点 · 滑点 {s.slippage_bps_per_side??"未知"} 基点</p>
    {s.unknowns.map(k=><p key={k} className="om-alert">{({
      NO_CONTIGUOUS_SAMPLE:"所选持有期没有可用的连续样本，未提交模型复核。",
      FEE_OR_SLIPPAGE_UNKNOWN:"手续费或滑点缺失，不能估算净收益。",
      FUNDING_SETTLEMENT_NOT_INCLUDED:"未计入资金费结算，结果仅供历史比较。",
      INCOMPLETE_WINDOW:"样本不全，跨缺口的时段未计入。",
      SHORT_HOLDOUT:"留出期少于 10 组，证据不足。"
    } as Record<string,string>)[k]??k}</p>)}
    <p>按时间先后划分探索期和留出期。独立复核不等于未来样本验证。</p>
    {s.review && <Artifact mandate={id} hash={s.review} title="独立复核原件"/>}
    <Raw value={s} title="方法版本、样本和未知项"/></article>;
}
export function Receipts({m,rows}:{m:Mandate;rows:Receipt[]}) {
  return <PageList items={[...rows].reverse()} render={r=><article className="om-mini" key={r.id}>
    <small>{stamp(r.at)} · {state(r.status)}</small>
    <strong>{r.action}</strong>
    {r.model && <p>{r.actualModel??r.model.model} · 输入 {r.usage?.input??"未知"} / 输出 {r.usage?.output??"未知"} tokens</p>}
    {r.input && <Artifact mandate={m.id} hash={r.input} title="实际输入"/>}
    {r.result && <Artifact mandate={m.id} hash={r.result} title="原始返回"/>}
    <Raw value={r} title="回执与关联编号"/></article>}/>;
}
