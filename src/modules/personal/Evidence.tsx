import { useEffect, useState } from "react";
import type { Mandate, Observation, Receipt, Report, Source, Study } from "../../../shared/agency";
import { sources } from "../../../shared/agency";
import { Artifact, get, kind, labels, PageList, percent, Raw, stamp, state } from "./common";

export function MarketEvidence({m,v}:{m:Mandate;v:Report}) {
  const [obs,set]=useState<Observation>(),[provided,show]=useState<Set<string>>(),[failed,fail]=useState(false);
  useEffect(()=>{
    let live=true;
    const path="mandates/"+m.id+"/artifacts/";
    const ids=m.receipts.filter(r=>r.work===v.work && r.kind==="model" && r.input && r.status==="received").map(r=>r.input);
    void get<Observation>(path+v.snapshot).then(x=>{if(live)set(x);}).catch(()=>{if(live)fail(true);});
    void Promise.all(ids.map(async id=>{
      const packet=await get<{messages:{content:string}[]}>(path+id);
      return Object.keys(JSON.parse(packet.messages.at(-1)!.content).shown??{});
    })).then(items=>{if(live)show(new Set(items.flat()));}).catch(()=>{if(live)show(undefined);});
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
      {risk?.blockers.map(k=><p className="om-alert" key={k}>{riskReason[k]||k}</p>)}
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
              <span>{policy==="排除"?"未读取":missing.includes(s)?"缺失":data[s]?.length+" 项"}</span>
              <span>{!provided?"交付未知":seen?"已提供":"未提供"}</span>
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
const riskReason:Record<string,string>={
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
