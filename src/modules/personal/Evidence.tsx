import { SignalEvidence } from "./SignalEvidence";
import { executionReasons, executionSummary, modeText, nextLabels, positionIntentLabels, riskLabel } from "../../../shared/agency";
import { useEffect, useState } from "react";
import type { Collection, Condition, DecisionPreview, Desk, Mandate, Observation, Outcome, Receipt, Report, Source, Study, Work } from "../../../shared/agency";
import { newsTriggers, sources } from "../../../shared/agency";
import { safeHttpUrl } from "@/lib/app-links";
import { Artifact, detailHref, get, kind, labels, PageList, percent, Raw, stamp, state } from "./common";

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

type Focus = {
  product:string; interval:number;
  factors?:Observation["instruments"][number]["recent_factors"];
  history?:{name:string;source:string;unit:string;series:[number,number|null,number|null][]}[];
};

function providedRows(value:unknown) {
  if(Array.isArray(value))return value.length;
  if(value && typeof value==="object" && "last" in value && Array.isArray(value.last))return value.last.length;
  return 1;
}

const ownerRequest=(r:Pick<Receipt,"kind"|"action">)=>r.kind==="model" && (r.action==="投资负责人" || r.action==="负责人判断" || r.action.startsWith("负责人自纠 "));
const modelName=(r:Receipt)=>r.actualModel || r.model?.model;
const toolName:Record<string,string>={intelligence:"查询公开情报",program:"执行研究脚本",evidence:"补查关联证据",discover:"检索市场线索",snapshot:"读取资金与行情",market:"补查行情",study:"研究测算",risk:"风控核算"};

// 读取这一版实际交给负责人的材料，跨次补查只取同一原件最多提供的行数。
export function useProvided(m:Pick<DecisionPreview,"id"|"receipts">,v?:Report) {
  const [packet,set]=useState<{view:string;counts?:Map<string,{count:number;focus?:Focus}>}>();
  const inputs=[...new Set(m.receipts.filter(r=>r.work===v?.work && ownerRequest(r) && r.status==="received")
    .flatMap(r=>r.input?[r.input]:[]))].join(",");
  const view=v?.id;
  useEffect(()=>{
    if(!view || !inputs)return;
    let live=true;
    void Promise.all(inputs.split(",").map(async id=>{
      const request=await get<{messages:{content:string}[]}>("mandates/"+m.id+"/artifacts/"+id);
      const packet=JSON.parse(request.messages.at(-1)!.content) as {shown:Record<string,unknown>;results?:{ref:string}[]};
      return [...Object.entries(packet.shown),...(packet.results??[]).map(row=>[row.ref,row] as const)];
    })).then(items=>{
      if(!live)return;
      const counts=new Map<string,{count:number;focus?:Focus}>();
      for(const [ref,value] of items.flat()){
        const focus=/^\d+\.focus$/.test(ref)?value as Focus:undefined;
        counts.set(ref,{count:Math.max(counts.get(ref)?.count??0,providedRows(value)),focus});
      }
      set({view,counts});
    }).catch(()=>{if(live)set({view});});
    return ()=>{live=false;};
  },[m.id,view,inputs]);
  if(!inputs)return null;
  return packet?.view===view?packet?.counts??null:undefined;
}

function materialName(m:Mandate,ref:string) {
  if(ref==="capital")return "资金与持仓状态";
  if(ref==="collection")return "采集设置与数据覆盖";
  if(ref==="discovery")return "自主发现与覆盖范围";
  if(ref==="discovery.earlierNews")return "已处理的历史情报";
  if(ref==="discovery.earlierMoves")return "已处理的行情与信号";
  if(ref==="trigger")return "触发线索";
  if(ref==="trigger.news")return "触发情报";
  if(ref==="marketHit")return "到期行情条件";
  if(ref==="trigger.sources")return "情报原始链接";
  if(ref.startsWith("outcome:"))return "原判断与到期问题";
  if(ref==="signalHistory")return "同类信号和反例";
  if(ref==="reviewResult")return "到期复盘";
  if(/^\d+\.focus$/.test(ref))return "课题相关因子";
  const child=m.work.find(w=>w.id===ref);
  if(child)return child.task;
  if(/^product\d+$/.test(ref))return "产品与数据覆盖";
  const source=ref.match(/^\d+\.(\w+)$/)?.[1] as Source|undefined;
  if(source && labels[source])return labels[source];
  const file=m.attachments.find(f=>f.id===ref);
  if(file)return "附件 "+file.name;
  const recalled=m.work.find(w=>w.recall?.items.some(i=>i.ref===ref))?.recall?.items.find(i=>i.ref===ref);
  if(recalled?.external)return "共享原文 · "+recalled.external.title;
  if(recalled || m.knowledge.some(k=>k.id===ref))return "GBrain 经验";
  return ref.slice(0,12);
}

export function evidenceName(m:Mandate,ref:string) {
  const job=m.work.find(w=>w.id===ref);
  if(job?.stage==="delegate")return "专项查证 · "+job.task;
  if(job?.stage==="intelligence" || job?.stage==="program" || job?.stage==="skill" || job?.stage==="evidence")return job.task;
  if(job?.stage==="measure")return "调仓测算";
  const study=m.studies.find(s=>s.id===ref || s.work===ref);
  if(study)return "研究 · "+study.question;
  const name=materialName(m,ref);
  return /^\d+\./.test(ref)?name+" · "+ref:name;
}

const metricNames:Record<string,string>={
  funding_pct:"资金费率",oi_change_pct:"未平仓量变化",return_pct:"涨跌幅",range_pct:"振幅",volume_ratio:"量比",taker_buy_ratio:"主动买入占比",distance_sma_pct:"偏离均线幅度",volatility_pct:"波动率",close:"收盘价",
};
const operators:Record<string,string>={gt:">",gte:"≥",lt:"<",lte:"≤"};
function metricValue(metric:string,n:number) {
  if(metric==="taker_buy_ratio")return Number((100*n).toFixed(4))+"%";
  return String(n)+(metric.endsWith("_pct")?"%":metric==="volume_ratio"?" 倍":"");
}
export function triggerDetail(c:Condition,interval?:number) {
  const product=c.product?.split("/").at(-1);
  const rule=c.rule;
  const details=c.kind==="condition" && rule ? [
    product,interval && interval/60+" 分钟线",
    [rule,...(c.and??[])].map(r=>r.window+" 根 "+(metricNames[r.metric]??r.metric)+" "+(operators[r.operator]??r.operator)+" "+metricValue(r.metric,r.threshold)).join(" 且 "),
  ]:c.kind==="price" && c.price!=null?[product,(c.direction==="above"?"≥ ":"≤ ")+c.price]:[];
  return [...details,c.at && stamp(c.at),c.deadline && "最迟 "+stamp(c.deadline)].filter(Boolean).join(" · ");
}
export function hitDetail(w:Work) {
  if(!w.hit)return;
  const metric=w.wake?.rule?.metric??"close";
  return [w.hit.product.split("/").at(-1),(metricNames[metric]??metric)+" "+metricValue(metric,w.hit.observed),
    "收盘 "+stamp(w.hit.close_at*1000),"数据可见 "+stamp(w.hit.available_at*1000)].join(" · ");
}

export function DecisionNotes({v}:{v:Report}){
  const fields=[["判断变化",v.change],["相反证据与缺口",v.counter],["失效条件",v.invalidation],["下一步依据",v.next.reason]];
  if(!fields.some(([,value])=>value))return null;
  return <details><summary>查看负责人判断原文与失效条件</summary>
    {fields.map(([label,value])=>value?<p key={label}><b>{label}</b>　{value}</p>:null)}
  </details>;
}

export function DecisionPath({m,v,desk,provided}:{m:Mandate;v:Report;desk:Desk;provided:ReturnType<typeof useProvided>}) {
  const work=m.work.find(w=>w.id===v.work);
  const children=m.work.filter(w=>w.parent===v.work);
  const jobs=new Set([v.work,...children.map(w=>w.id)]);
  const rows=m.receipts.filter(r=>jobs.has(r.work));
  const calls=rows.filter(r=>r.kind==="model");
  const received=calls.filter(r=>r.status==="received");
  const models=new Set(received.map(modelName).filter(Boolean));
  const owner=received.findLast(r=>r.work===v.work && ownerRequest(r));
  const profile=m.revisions.find(c=>c.version===v.revision)?.profile;
  const principal=desk.agents.find(a=>a.id===profile?.agent)?.name??"当时的投资负责人";
  const scope=work?.context??profile?.market;
  const {news,disposition,reason}=newsTriggers(work,v);
  const materials=provided && [...new Set([...provided.keys()].map(ref=>materialName(m,ref)))];
  const studies=m.studies.filter(s=>s.parent===v.work);
  const research=rows.filter(r=>r.kind==="tool" && r.action==="study");
  const consultations=calls.filter(r=>r.action==="专项咨询");
  const historic=calls.filter(r=>r.action==="独立复核");
  const advisors=children.filter(w=>w.stage==="delegate" || w.stage==="cli");
  const researchJobs=children.filter(w=>w.stage==="program" || w.stage==="skill" || w.stage==="intelligence");
  const risk=rows.filter(r=>r.kind==="tool" && r.action==="risk" && r.status==="returned");
  const retry=m.work.find(w=>w.event==="risk:"+v.id);
  const trigger=nextLabels[v.next.kind];
  const check=triggerDetail(v.next,scope?.interval);
  return <section className="om-mini">
    <h3>本次如何完成</h3>
    <p><b>{principal}</b>{owner?" · "+(modelName(owner)??"未记录模型名"):" · 缺少负责人模型回执"}
      {scope && " · 资金池 "+scope.pool.slice(0,8)}</p>
    <div className="tx-stat">
      <small>{models.size?models.size+" 个模型":"模型未确认"} · {calls.length} 次请求</small>
      {!!research.length && <small>研究 {research.length} 次</small>}
      {!!consultations.length && <small>历史咨询 {consultations.length} 次</small>}
      {historic.length>0 && <small>历史复核 {historic.length} 次</small>}
      {risk.length>0 && <small>风控核算 {risk.length} 次</small>}
    </div>
    <p><a href={detailHref(m.id,v.id,"work",v.work)}>追踪当时的工作和用量</a>
      {work?.researchMode && " · "+state(work.researchMode)}{work?.tradeListRevision!=null && " · 名单第 "+work.tradeListRevision+" 版"}</p>
    <p>提供给负责人 · {materials?.join("、") || (provided===undefined?"正在读取当时输入…":provided===null?"缺少输入原件":"未列出材料")}</p>
    {work?.hit && <p>本次触发 · {hitDetail(work)}</p>}
    {!!news.length && <details className="tx-costs">
      <summary>触发情报 · {news.length} 条 · {disposition}</summary>
      {reason && <p>{reason}</p>}
      <PageList items={news} size={4} render={e=>{
        const refs=e.source==="情报负责人"?e.related??[]:
          [{ref:e.ref,source:e.source,url:e.url,available_at:e.available_at},...e.related??[]];
        return <div className="om-mini" key={e.id}>
          <strong>{e.title}</strong>
          <p>{e.source}{e.ref && " · #"+e.ref.slice(0,8)} · 可见 {factTime(e.available_at)} {e.upcoming && "· 预期事件"}</p>
          {e.summary && <p>{e.summary}</p>}
          {refs.map((source,i)=>{
            const href=safeHttpUrl(source.url);
            return <p key={i}>{href?<a href={href} target="_blank" rel="noreferrer">{source.source} · 查看原文</a>:source.source}
              {" · 可见 "+factTime(source.available_at)}</p>;
          })}
        </div>;
      }}/>
    </details>}
    {work?.scanEvents?.map(e=>e.kind==="signal" && e.trigger_value && <div key={e.id}>
      <strong>唤醒依据 · {e.symbol} · {e.title}</strong> · {stamp(e.available_at*1000)}
      <small> · 池 #{e.trigger_value.pool_id} · {e.trigger_value.reason==="upgrade"?"强度升级":"首次或冷却后命中"}
        {e.trigger_value.cooldown_seconds!=null && " · 冷却 "+e.trigger_value.cooldown_seconds/60+" 分钟"} · 合并 {e.trigger_value.merged} 次</small>
      {e.trigger_value.regime && <small> · 当时市场状态 {e.trigger_value.regime} {e.trigger_value.regime_period}</small>}
      {!e.trigger_value.regime && <small> · 市场状态未记录</small>}
      <SignalEvidence matches={e.trigger_value.signals_triggered} level={e.trigger_value.level} record={e.ref}/>
    </div>)}
    {v.signalReview && <div className="tx-costs">
      <strong>信号复盘 · {v.signalReview.status==="observed"?"已取得行情":v.signalReview.gap??"待观察"}</strong>
      <small>{stamp(v.signalReview.from*1000)} 至 {stamp(v.signalReview.to*1000)} · 判断后的首个完整周期</small>
      {v.signalReview.rows.map(r=><p key={r.event+r.product}>#{r.trigger} · {r.product} · {r.bar?
        "开收变化 "+percent(r.change)+" · "+(r.source??"来源待核对")+" "+(r.quote??""):"等待原窗口行情"}
        {r.direction && r.change!=null && r.direction*r.change<0?" · 突破未延续":""}</p>)}
      <p>负责人 · {v.uses.find(u=>u.ref==="trigger")?.reason??"未记录处置理由"}</p>
      <p>{v.execution?<a href={detailHref(m.id,v.id,"work")}>查看实际派单与交易所回执</a>:"本次无派单回执"} · 行情变化不计为账户收益</p>
      {work?.signalHistory?.map(row=><div key={row.trigger+row.product}>
        <b>当时可比的历史触发 · #{row.trigger} · {row.product}</b>
        <p>投资负责人采纳 {row.adopted} 次 · 拒绝 {row.rejected} 次 · 合并评价或未单列 {row.joint} 次</p>
        <p>首个完整周期 {row.observed} 个 · 未到期 {row.pending} · 数据不足 {row.missing} · 重叠排除 {row.repeated}</p>
        {row.directional>0?<p>有方向的放量突破 {row.directional} 个 · 延续 {row.continued} · 反向 {row.reversed} · 持平 {row.directional-row.continued-row.reversed}</p>:
          <p>没有可评价突破方向的样本</p>}
        {row.counterexample && <a href={detailHref(m.id,row.counterexample.view)}>核对反例 #{row.counterexample.trigger} · {percent(row.counterexample.change)}</a>}
      </div>)}
      {v.signalReview.lessonError ? <small role="status">反例未写入 · {v.signalReview.lessonError==="gbrain_purged_content"?"原内容已清除，停止重发":v.signalReview.lessonError}
        {v.signalReview.retryAt ? " · 下次核对 "+stamp(v.signalReview.retryAt) : " · 已停止自动重试"}</small> :
        v.signalReview.lessonPending && <small>反例等待写入记忆</small>}
      {v.signalReview.lesson && <a href={detailHref(m.id,v.id,"memory")+"&memory="+v.signalReview.lesson}>查看关联经验</a>}
    </div>}
    {work?.revisit && <p>沿用原行情，未重新取价。</p>}
    {studies.map(s=><p key={s.id}><a href={"#lab?kind=studies&row="+s.id}>研究 · {s.question}</a></p>)}
    {researchJobs.map(w=><p key={w.id}><a href={"#lab?kind="+w.stage+"&row="+w.id}>
      {w.stage==="program"?"研究脚本":w.stage==="skill"?"技能复用":"公开情报"} · {w.task}</a> · {state(w.state)}</p>)}
    {advisors.map(w=>{
      const reply=calls.findLast(r=>r.work===w.id);
      return <p key={w.id}><a href={detailHref(m.id,v.id,"work",w.id)}>{w.stage==="cli"?"CLI 研发":"专项查证"} · {w.task}</a>
        {" · "}{reply && modelName(reply)} {reply?state(reply.status):"尚无模型回执"}</p>;
    })}
    {v.risk && <RiskReasons risk={v.risk}/>}
    {retry?<p><b>风控退回</b> · 重新评估目标和等待条件 · {state(retry.state)}</p>:
      <p><b>{work?.once?"本次建议，未启动":"下一步"} · {trigger}</b>{check && <><br/>{check}</>}</p>}
    <details><summary>按时间查看本次 {rows.length} 条回执</summary>
      <Receipts m={m} rows={rows} chronological/></details>
  </section>;
}

export function MarketEvidence({m,v,provided}:{m:Pick<DecisionPreview,"id"|"work">;v:Report;provided:ReturnType<typeof useProvided>}) {
  const [obs,set]=useState<Observation>(),[failed,fail]=useState(false);
  useEffect(()=>{
    let live=true;
    void get<Observation>("mandates/"+m.id+"/artifacts/"+v.snapshot).then(x=>{if(live)set(x);}).catch(()=>{if(live)fail(true);});
    return ()=>{live=false;};
  },[m.id,v.snapshot]);
  if(!obs)return <p role="status">{failed?"原件暂不可用，不使用最新行情替代。":"正在读取当时的行情…"}</p>;
  const p=obs.portfolio, risk=v.risk;
  const w=m.work.find(item=>item.id===v.work);
  const extras=[...new Set([...(w?.evidence??[]),...m.work.filter(item=>item.parent===v.work).flatMap(item=>item.evidence??[])])];
  return <>
    <section className="om-paper">
      <h3>资金与独立核算</h3>
      <div className="om-numbers">
        <div><span>实账户读取</span><strong>{state(p.status)}</strong></div>
        <div><span>仓位 / 在途</span><strong>{p.positions?.length??"—"} / {p.orders?.length??"—"}</strong></div>
        <div><span>风险结论</span><strong>{risk?riskLabel(risk):"尚未核算"}</strong></div>
        <div><span>实际执行</span><strong>{executionSummary(v).label}</strong></div>
      </div>
      {p.balance_observed_at!=null && <p>资金读数 {factTime(Number(p.balance_observed_at))} · 核算 {factTime(risk?.at)}
        {risk?.blockers.includes("CAPITAL_STALE") && " · 核算时超过 120 秒，保留原读数，不推算可用额度。"}</p>}
      <p>行情截止 {stamp(obs.as_of*1000)} · 采集 {stamp(obs.fetched_at*1000)} · 资金池 {obs.scope.pool.slice(0,8)} · 余额和持仓仅在原件中展开</p>
      {obs.discovery && <>
        <p>{w?.tradeList?.length?"按本人名单":"自主选题"} · 目录 {obs.discovery.eligible} 项，本期完整收盘 {obs.discovery.observed} 项。</p>
        {obs.discovery.coverage?.public && <p>Binance 公开报价 {obs.discovery.coverage.public.observed} / {obs.discovery.coverage.public.eligible} 项 · 24 小时行情和标记价格独立列出，不计作历史收盘样本。</p>}
        {!!obs.discovery.quotes?.length && <details><summary>当时调取的第一批公开报价 · {obs.discovery.quotes.length} 项</summary>
          <PageList items={obs.discovery.quotes} size={5} render={q=><div key={q.product} className="om-mini">
            <strong>{q.venue} · {q.symbol} · {kind(q.kind)}</strong>
            {q.ticker && <p>最新价 {amount(q.ticker.last_price)} {q.currency} · 24 小时 {amount(q.ticker.change_pct_24h)}% · 取得于 {stamp(q.ticker.available_at*1000)}</p>}
            {q.premium && <p>标记价 {amount(q.premium.mark_price)} {q.currency} · 指示资金费率 {percent(q.premium.funding_rate)} · 取得于 {stamp(q.premium.available_at*1000)}</p>}
            <Raw value={q} title="场所、单位和原始时间"/></div>}/></details>}
        {obs.discovery.coverage && <p>覆盖 {percent(obs.discovery.coverage.ratio)} · 线索 {obs.discovery.coverage.event_total} 条</p>}
        {!!obs.discovery.events?.length && <details><summary>当时可见的信号和情报</summary>
          <PageList items={obs.discovery.events} render={event=><div className="om-mini" key={event.id}>
            <strong>{event.title}</strong><p>{event.products.map(key=>key.split("/").at(-1)).join("、")} · {event.source} · 事件 {stamp(event.at*1000)} · 可见 {stamp(event.available_at*1000)}</p>
            {event.observed!=null && <p>{event.metric==="volume_ratio"?"成交量与上期之比":event.metric==="open_close_pct"?"本期涨跌幅":event.metric} · {amount(event.observed)} {event.unit}</p>}
            {event.trigger_value && <SignalEvidence matches={event.trigger_value.signals_triggered} level={event.trigger_value.level} record={event.ref}/>}
            <Raw value={event} title="来源、关联标的与时间"/></div>}/></details>}
        {obs.discovery.gaps.map(note=><p className="om-alert" key={note}>{note}</p>)}
      </>}
      {risk && <RiskReasons risk={risk}/>}
      {!!risk?.adjustments.length && <>
        <h4>调仓目标与独立测算</h4>
        {risk.adjustments.map((a,i)=><div className="tx-costs" key={i}>
          <strong>{String(a.product).split("/").at(-1)} · {direction[String(a.trade_side)]??"差额待核对"}</strong>
          <p>现有多头 {amount(a.long_quantity)} · 空头 {amount(a.short_quantity)} · 总敞口数量 {amount(a.gross_quantity)}</p>
          <p>目标数量 {amount(a.estimate_quantity)} · 调仓差额 {amount(a.quantity_delta)}</p>
          <p>调仓金额 {amount(a.turnover_usd)} USD · 手续费及滑点 {amount(a.estimated_trade_cost_usd)} USD · 新增保证金 {amount(a.incremental_margin_usd)} USD</p>
          <p>目标仓位压力测算 · 下跌 20% 时 {amount(a.stress_down_20_usd)} USD · 上涨 20% 时 {amount(a.stress_up_20_usd)} USD</p>
        </div>)}
      </>}
      {risk?.modeState && <p>当时授权与工作资格 · {modeText(risk.modeState)}</p>}
      {v.intent && v.intent.targets.map(t=><p key={t.product}>{t.product} · {t.intent?positionIntentLabels[t.intent]:"历史目标"} ·
        {t.quantity!=null?" 最终手数 "+t.quantity:typeof t.weight==="string"?" 权重 "+t.weight:" 权重 "+percent(t.weight)} · {t.exit}</p>)}
      <Raw value={p} title="余额、持仓及在途原件"/><Raw value={risk} title="测算、约束与处理结果"/>
    </section>
    {obs.collection && <CollectionEvidence value={obs.collection}/>}
    {obs.later_evidence && <LaterEvidence value={obs.later_evidence}/>}
    {!!extras.length && <section className="om-paper"><h3>关联补查 · {extras.length} 份</h3>
      <p>仅作为本次判断的证据，不改变交易名单和资金范围。</p>
      <PageList items={extras} size={4} render={hash=><Supplement key={hash} m={m} hash={hash} asOf={obs.as_of}/>}/>
    </section>}
    <PageList items={obs.instruments} size={4} render={({product:b,data,gaps,closed,requested,missing,units,fx},i)=>{
      const focusKey=i+".focus";
      const focus=provided?.get(focusKey)?.focus;
      const selection=focus?.product===b.id?focus:undefined;
      const use=v.uses.find(u=>u.ref===focusKey);
      const bars=data.bars??[],prices=bars.map(k=>k.c),lo=Math.min(...prices),hi=Math.max(...prices);
      const line=prices.map((v,j)=>[j/(prices.length-1)*600,104-(v-lo)/(hi-lo||1)*94].join(",")).join(" ");
      return <section key={b.id} className="om-paper">
        <p className="om-kicker">{kind(b.market)} · {b.venue} · {kind(b.kind)}</p>
        {obs.discovery?.reasons[b.id] && <p>初始线索 · {obs.discovery.reasons[b.id].join("、")}</p>}
        <h3>{b.symbol} <small>{obs.scope.interval/60} 分钟 · {closed}/{requested} 根 · 内部缺口 {gaps}</small></h3>
        {prices.length>1 && <figure className="om-series">
          <figcaption>收盘价 · {prices.at(-1)} {bars.at(-1)?.quote_unit??b.currency} · {bars.at(-1)?.sources?.join("、")||bars.at(-1)?.source||b.venue} <span>区间 {lo} – {hi}</span></figcaption>
          <svg viewBox="0 0 600 110" preserveAspectRatio="none" role="img" aria-label={b.symbol+" 历史收盘价，按有数据的样本排列"}>
            <polygon points={"0,110 "+line+" 600,110"} fill="currentColor" opacity=".10"/>
            <polyline points={line} fill="none" stroke="currentColor" vectorEffect="non-scaling-stroke" strokeWidth="2"/></svg>
          <figcaption>{stamp(bars[0].close_at*1000)}<span>{stamp(bars.at(-1)!.close_at*1000)}</span></figcaption>
        </figure>}
        {selection && <details className="tx-costs">
          <summary>实际提供的课题因子 · {selection.interval/60} 分钟 · {use?useName[use.use]:"未单列取舍"}</summary>
          {use && <p>{use.reason}</p>}
          {selection.factors?.map(f=><p key={f.factor_name}>{f.factor_name} · {amount(f.value)} {f.unit} · {f.source}
            {" · 收盘 "+factTime(f.close_at)+" · 可见 "+factTime(f.available_at)}</p>)}
          {selection.history?.map(row=><details key={row.name}>
            <summary>{row.name} · {row.source} · 前 {row.series.length} 期</summary>
            {row.series.map(([close,visible,value])=><p key={close}>收盘 {factTime(close)} · 可见 {factTime(visible)}
              {" · "}{value==null?"缺口":amount(value)+" "+row.unit}</p>)}
          </details>)}
        </details>}
        <div className="om-source-list">
          {sources.filter(s=>s!=="strategies" || data[s]?.length).map(s=>{
            const ref=i+"."+s,seen=provided?.has(ref),usage=v.uses.find(u=>u.ref===ref);
            const policy=!obs.scope.include.includes(s)?"排除":obs.scope.required.includes(s)?"必看":"允许";
            return <div key={s}><strong>{labels[s]}</strong><span>{policy}</span>
              <span>{policy==="排除"?"未读取":missing.includes(s)?"缺失":(data[s]?.length??0)+" 项"}</span>
              <span>{!provided?"交付未知":seen?"已提供 "+provided.get(ref)!.count+" 项":s==="factors" && selection?"已按课题提供":"未提供"}</span>
              <span>{usage?useName[usage.use]:s==="factors" && selection && use?"课题"+useName[use.use]:seen?"未说明取舍":"—"}</span>
              {usage && <p>{usage.reason}</p>}
              {!!data[s]?.length && <Raw value={data[s]} title={sourceTitle(s,ref)}/>}</div>;
          })}
        </div><Raw value={{product:b,fx,units,scope:obs.scope}} title="产品、单位与换算来源"/>
      </section>;
    }}/>
    <Artifact mandate={m.id} hash={v.snapshot!} title="完整冻结快照"/>
  </>;
}
function Supplement({m,hash,asOf}:{m:Pick<Mandate,"id">;hash:string;asOf:number}) {
  const [obs,set]=useState<Observation>(),[failed,fail]=useState(false);
  useEffect(()=>{
    let live=true;
    void get<Observation>("mandates/"+m.id+"/artifacts/"+hash).then(data=>{if(live)set(data);}).catch(()=>{if(live)fail(true);});
    return ()=>{live=false;};
  },[hash,m.id]);
  if(!obs)return <p role="status">{failed?"未能读取关联证据。":"正在读取关联证据…"}</p>;
  return <div className="tx-costs">
    <h4>原截止时点的资料</h4>
    <p>截止 {factTime(obs.as_of)} · 采集 {factTime(obs.fetched_at)} · {obs.scope.interval/60} 分钟线</p>
    {Object.entries(obs.unavailable??{}).map(([key,reason])=><p className="om-alert" key={key}>{key} · {reason}</p>)}
    {obs.as_of!==asOf && <p className="om-alert">补查与原始快照的截止时间不一致，需要核对。</p>}
    <PageList items={obs.instruments} render={item=><div className="om-mini" key={item.product.id}>
      <strong>{item.product.symbol} · {kind(item.product.market)} · {item.product.venue} · {kind(item.product.kind)} · {item.product.currency}</strong>
      <p>{item.closed} / {item.requested} 根 · 内部缺口 {item.gaps}</p>
      {!!item.missing.length && <p>缺少 {item.missing.map(s=>labels[s]).join("、")}</p>}
      {item.error && <p role="alert">{item.error}</p>}
      <Raw value={item} title="关联行情、来源与单位"/></div>}/>
    {obs.later_evidence && <LaterEvidence value={obs.later_evidence}/>}
    <Raw value={obs} title="完整补查原件（含分列的晚到资料）"/>
  </div>;
}
const factClock=new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Singapore",year:"numeric",month:"2-digit",day:"2-digit",
  hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});
const factTime=(t?:number|null)=>t==null?"未记录":factClock.format(t*1000);
const collectionState=(status:string)=>({
  completed:"已完成",complete:"完整",running:"进行中",pending:"待处理",partial:"部分完成",
  failed:"失败",cancelled:"已取消",succeeded:"已完成",queued:"排队中",
} as Record<string,string>)[status.toLowerCase()]??status;

function CollectionEvidence({value:c}:{value:Collection}){
  const setting=c.enabled==null?"采集开关未知":c.enabled?"已开启采集":"未开启采集";
  return <section className="om-paper">
    <div className="tx-line"><h3>当时的采集与回填</h3><a href="#collection">查看当前采集管理</a></div>
    <p>{c.source} · {kind(c.market)} · 读取于 {factTime(c.as_of)}</p>
    {c.status==="UNAVAILABLE"?<p className="om-alert">当时未能读取采集设置和回填任务。下方行情覆盖按快照列出。</p>:<>
      <p>{setting} · 保留 {c.retention_days??"未知"} 天 · 已选 {c.selected_symbols.length} 项</p>
      {!!c.selected_symbols.length && <details><summary>当时采集的品种</summary>
        <PageList items={c.selected_symbols} size={10} render={symbol=><span key={symbol}>{symbol}　</span>}/></details>}
    </>}
    {!!c.coverage.length && <details><summary>本次行情覆盖 · {c.coverage.length} 项</summary>
      <PageList items={c.coverage} size={5} render={item=><div key={item.product} className="om-mini">
        <strong>{item.venue_symbol} · {item.selected==null?"选择状态未知":item.selected?"已选采集":"未选采集"}</strong>
        <p>{item.closed==null?"未请求 K 线":item.closed+" / "+item.requested+" 根 · 缺少 "+(item.missing??"未知")+" 根"}</p>
        <small>最后收盘 {factTime(item.last_close)} · 最新可见 {factTime(item.available_at)}</small>
      </div>}/>
    </details>}
    {c.status==="AVAILABLE" && <details><summary>当时返回的历史回填任务 · {c.backfill_tasks.length} 项</summary>
      {!c.backfill_tasks.length && <p>此份快照没有返回历史回填任务。</p>}
      <PageList items={c.backfill_tasks} size={4} render={task=><div className="om-mini" key={task.id}>
        <strong>#{task.id} · {collectionState(task.status)}{task.progress!=null && " · "+task.progress+"%"}</strong>
        <p>{task.symbols.join("、")}</p>
        {task.start!=null && <p>{factTime(task.start)} 至 {factTime(task.end)}（不含终点）</p>}
        <small>创建 {factTime(task.created_at)} · 更新 {factTime(task.updated_at)}</small>
        <PageList items={task.results} size={4} render={r=><p key={r.symbol}>{r.symbol} · {collectionState(r.status)}
          {" · "}{r.kline_count??"未知"} 根 · 缺失 {r.missing_minutes??"未知"} 分钟</p>}/>
      </div>}/>
    </details>}
    <Raw value={c} title="采集配置、覆盖与任务记录"/>
  </section>;
}

export function LaterEvidence({value:o}:{value:Observation}){
  return <section className="tx-costs">
    <h4>晚到行情 · 独立研究样本</h4>
    <p className="om-alert">原判断截止 {factTime(o.original_as_of)}。以下样本包含其后入库的行情，只供后续研究，不补入原判断。</p>
    <p>新截止 {factTime(o.as_of)} · 提取 {factTime(o.fetched_at)} · {o.scope.interval/60} 分钟线</p>
    <PageList items={o.instruments} size={4} render={item=>{
      const info=item.backfill;
      const late=(item.data.bars??[]).filter(b=>o.original_as_of!=null && b.available_at>o.original_as_of);
      return <div className="om-mini" key={item.product.id}>
        <strong>{item.product.venue} · {item.product.symbol} · {kind(item.product.kind)} · {item.product.currency}</strong>
        {info && <><p>{collectionState(info.status)} · 新增 {info.added} 根 · 仍缺 {info.missing} 根</p>
          <p>行情区间 {factTime(info.start)} 至 {factTime(info.end_exclusive)}（不含终点）</p>
          <small>来源 {info.source} · 此批最后入库 {factTime(info.fetched_at)}</small></>}
        {!!late.length && <details><summary>逐根查看晚到时间 · {late.length} 根</summary>
          <PageList items={late} size={6} render={bar=><p key={bar.t}>收盘 {factTime(bar.close_at)} · {bar.c} {bar.quote_unit??item.product.currency} · {bar.source??item.product.venue}
            <br/>首次可见 {factTime(bar.available_at)}</p>}/>
        </details>}
      </div>;
    }}/>
    <Raw value={o} title="晚到行情原件与原始快照编号"/>
  </section>;
}
const sourceTitle=(s:Source,ref:string)=>labels[s]+"原件 · "+ref;
export const useName={adopt:"采纳",reject:"拒绝",cite:"引用"};
export function RiskReasons({risk}:{risk:NonNullable<Report["risk"]>}) {
  return <>{risk.assessment_scope && <p>核算范围 · {risk.assessment_scope==="BINANCE_UM"?"仅币安 U 本位合约":"全账户"}</p>}
    {risk.blockers.map(code=>{
    const warning=risk.warnings?.includes(code);
    const label=warning?"覆盖提示":risk.conflicts?.includes(code)?"硬性冲突":risk.missing?.includes(code)?"核算缺口":"核算说明";
    return <p className={warning?undefined:"om-alert"} key={code}>{label} · {reasonFor(code)}</p>;
  })}</>;
}
function reasonFor(key:string) {
  if(key.startsWith("REQUIRED_MISSING:"))return "缺少必看数据 · "+key.slice(17).split(",").map(k=>labels[k as Source]??k).join("、");
  return riskReason[key]??executionReasons[key]??key;
}
const riskReason:Record<string,string>={
  CAPITAL_READ_FAILED:"未能读取交易所账户，请检查连接。",CAPITAL_INCOMPLETE:"资金字段不全，不能核算剩余额度。",
  CAPITAL_RESTRICTED:"交易所账户状态受限。",EXPOSURE_READ_INCOMPLETE:"持仓或挂单未读全，暂不估算调仓数量。",
  HEDGE_LEGS_NEED_RECONCILIATION:"同时存在多头与空头，需要分开核对，不能用净额推算调仓。",
  DIFFERENT_VENUE:"标的与当前资金池的交易场所不同，仅供研究。",BINANCE_UM_ALGO_ORDERS_UNAVAILABLE:"没有取得条件单，无法确认在途敞口。",
  PRICE_MISSING_OR_STALE:"有效价格缺失或过期。",FX_MISSING_OR_STALE:"缺少当前可用的美元换算价。",PRODUCT_TERMS_UNCONFIRMED:"合约条款或单位尚未核实。",
  ACCOUNT_GROSS_EXPOSURE_LIMIT:"总敞口超过账户上限。",ACCOUNT_MARGIN_LIMIT:"保证金占用超过账户上限。",
  ACCOUNT_STOP_RISK_LIMIT:"止损风险合计超过账户上限。",ACCOUNT_SYMBOL_CONCENTRATION_LIMIT:"单一标的敞口超过账户上限。",
  TARGET_OUTSIDE_OWNER_LIST:"目标超出本人指定范围，只允许降低已有敞口。",
  ENTRY_MARGIN_LIMIT:"本次新增保证金超过可用额度。",CASH_AFTER_COSTS:"计入交易成本后将动用预留资金。",INTENT_EXPIRED:"本次意图已过有效期。",
  LOSS_BOUND_OR_EXIT_MISSING:"没有给出可核对的止损、风险上限或退出条件。",STOP_DIRECTION_OR_DISTANCE_INVALID:"止损方向或距离不符合约束。",AI_OR_ACCOUNT_LOSS_LIMIT:"预估止损损失超过上限。",
  NO_SUPPORTED_READ_CONNECTION:"该资金池尚无可核实的实账户读数。",CAPITAL_MISSING:"缺少账户资金，不能据此估算可用额度。",
  CAPITAL_STALE:"余额已过有效期，无法确认当前可用资金。",COSTS_INCOMPLETE:"手续费或滑点未核实，本次未计入调仓成本。",SPOT_AND_COIN_M_EXPOSURE_NOT_RECONCILED:"现货和币本位敞口未核对，不能认定整个组合的风险。",
  OBSERVATION_ONLY_CONTRACT:"该合约仅支持观察估算，不能执行。",CROSS_MARKET_UNVERIFIED:"跨市场敞口未核实，当前估算仅覆盖已知持仓。",
  OTHER_EXPOSURE_UNCONFIRMED:"其他持仓的计价、保护或汇率无法确认。",
  PENDING_ORDERS_NEED_RECONCILIATION:"挂单尚未对账，仅按已成交持仓估算。",POSITION_PROTECTION_UNVERIFIED:"现有仓位的保护情况还未核实。",
  CASH_RESERVE_DEFICIT:"当前可用资金不足以覆盖现金预留。",CASH_RESERVE_CONFLICT:"拟议目标将占用已预留的资金。",
  CAPITAL_UNAVAILABLE:"未取得可用的资金回执。",EQUITY_UNAVAILABLE:"账户净值尚未确认。",
};
export function Research({study:s,id}:{study:Study & {experiment?:Record<string,unknown>};id:string}) {
  const x=s.experiment;
  return <article className="om-paper"><p className="om-kicker">{s.product.venue} · {kind(s.product.kind)} · {s.product.symbol} · {s.method} · {s.method_version}</p>
    <h3>{s.question}</h3><p>{stamp(s.at)} · 同期尝试 {s.attempts} 次 · {s.overlapping?"样本重叠":"未发现前次样本重叠"}</p>
    {x?.metric!=null && <p>检验条件 · {String(x.window)} 根 {metricNames[String(x.metric)]??String(x.metric)} {operators[String(x.operator)]??String(x.operator)} {metricValue(String(x.metric),Number(x.threshold))} · {x.direction==="short"?"做空":x.direction==="long"?"做多":"方向未注明"}</p>}
    <div className="om-numbers">{[s.training,s.holdout].map((sample,i)=><div key={i}><span>{i?"留出期":"探索期"} · {String(sample.n)} 组</span>
      <strong>{percent(sample.raw_mean)}</strong><small>平均变动 · 扣单次往返费用及滑点后 {percent(sample.after_fee_slippage)}</small>
      {sample.evaluated!=null && <p>检查 {String(sample.evaluated)} · 命中 {String(sample.matched??"—")} · 数据不足 {String(sample.unavailable??"—")} · 跳过重叠 {String(sample.overlap_skipped??"—")} · 未到期 {String(sample.unsettled??"—")}</p>}</div>)}</div>
    <p>{s.interval/60} 分钟线 · 持有 {s.horizon_bars} 根 · 单边费用 {s.fee_bps_per_side??"未知"} 基点 · 滑点 {s.slippage_bps_per_side??"未知"} 基点</p>
    {s.unknowns.map(k=><p key={k} className="om-alert">{({
      NO_CONTIGUOUS_SAMPLE:"所选持有期没有可用的连续样本。",
      FEE_OR_SLIPPAGE_UNKNOWN:"手续费或滑点缺失，不能估算净收益。",
      FUNDING_SETTLEMENT_NOT_INCLUDED:"未计入资金费结算，结果仅供历史比较。",
      INCOMPLETE_WINDOW:"样本不全，跨缺口的时段未计入。",
      SHORT_HOLDOUT:"留出期少于 10 组，证据不足。"
    } as Record<string,string>)[k]??k}</p>)}
    <p>探索期和留出期均来自历史样本。未来表现需等新的行情验证。</p>
    {s.experiment && <Raw value={s.experiment} title="本次实验的设计与检验结果"/>}
    {s.review && <Artifact mandate={id} hash={s.review} title="历史复核原件"/>}
    <Raw value={s} title="方法版本、样本和未知项"/></article>;
}
export function Receipts({m,rows,chronological=false}:{m:Mandate;rows:Receipt[];chronological?:boolean}) {
  return <PageList items={chronological?rows:[...rows].reverse()} render={r=><article className="om-mini" key={r.id}>
    <small>{stamp(r.at)} · {state(r.status)}</small>
    <strong>{r.kind==="tool"?toolName[r.action]??r.action:r.action}</strong>
    {r.status==="triggered" && m.work.find(w=>w.id===r.work && w.hit) &&
      <p>{hitDetail(m.work.find(w=>w.id===r.work)!)}</p>}
    {r.kind==="model" && <>
      <p>{r.source?.toUpperCase()} {modelName(r)??"模型未确认"} · {r.trigger} {r.elapsedMs!=null && (r.elapsedMs/1000).toFixed(1)+" 秒"}</p>
      <p>{r.usageStatus==="unavailable" || !r.usage?"用量未知":(r.usageStatus==="partial"?"部分用量 · ":"")+"输入 "+r.usage.input+" / 输出 "+r.usage.output+" / 缓存 "+(r.usage.cachedInput??"未知")+" token"}</p>
      {r.usage && <small>推理 {r.usage.reasoning??"未知"} · 缓存写入 {r.usage.cacheWrite??"未知"} · 明细不重复累加</small>}
      {r.sections && <details><summary>输入各部分大小 · 字节</summary>
        {Object.entries(r.sections).map(([k,n])=><p key={k}>{({guide:"任务说明",tools:"按需工具",mandate:"委托与问题",facts:"事实与证据",results:"工作成果",recall:"经验"} as Record<string,string>)[k]??k}　{n.toLocaleString("zh-CN")}</p>)}
        <small>这些数字用于定位重复内容，不能直接折算成 token 或费用。</small>
      </details>}
    </>}
    {r.input && <Artifact mandate={m.id} hash={r.input} title="实际输入"/>}
    {r.result && <Artifact mandate={m.id} hash={r.result} title="原始返回"/>}
    <Raw value={r} title="回执与关联编号"/></article>}/>;
}
