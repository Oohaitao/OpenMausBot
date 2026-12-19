import { useEffect, useRef, useState, type FormEvent } from "react";
import { X, RotateCw } from "lucide-react";
import { t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import type { QuantAccount } from "../../../shared/quant-market";
import { useQuantQuery } from "./query";
import { qtr } from "./quant-ui";
import { cycleLimitLabel, recentMatchLabel, type CycleUsageLimit, type RecentMatch } from "../../../shared/quant-trading";

const CONTROL = "min-h-9 rounded-lg border border-hairline bg-card px-2.5 text-xs text-ink focus-visible:outline-2 focus-visible:outline-focus sm:text-sm";
type MarketProfile = {
  revision:number; hash:string; source:string; saved_at?:number; account_revision?:number; supported_points:string[]; counts:number[];
  legacy_models?:Array<{id:number;model_key:string;key:string}>;
  record_presets:Record<string,number[]>;top_periods:string[];top_forwards:string[];top_counts:number[];
  config:{timeframes:Record<string,{enabled:boolean;kline_count:number}>;data_points:string[];record_limits:Record<string,number>;evidence?:{enabled:boolean;max_kline_count:number};top_factors:{enabled:boolean;period:string;forward_period:string;top_n:number}};
};
const PROFILE_LISTS=["supported_points","counts"] as const;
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
const noLists=[] as const;
type CurrentSelection=ProfileSnapshot["selection"] & {saved_at?:number};
type Recent = Partial<Record<ProfileRole,{at:number;status:string;origin:string;counts:Record<string,number>;selection:ProfileSnapshot["selection"]}>> & {
  profiles:Record<ProfileRole,CurrentSelection>;
  evidence_loop_enabled:boolean;
  dispatch?:{mode:string;native:boolean;active?:boolean;usage_limit?:CycleUsageLimit|null;latest_match?:RecentMatch|null;pool_at?:number;completed_at?:number;started_at?:number;
    cycle_heartbeat?:number;factor_heartbeat?:number;factor_error?:boolean;matching_heartbeat?:number;matching_error?:boolean;matching_native:boolean;risk_native:boolean;risk_at?:number;risk_ready?:boolean;
    factor?:{exchange:string;symbol:string;period:string;timestamp:number}};
};

export const selectionSource=(source?:string)=>({default:"系统默认",inherited:"继承账户",saved:"角色设置",legacy_default:"与旧版默认配置一致"}[source??""]??"来源未记录");
const periodText=(values?:Record<string,number>)=>Object.entries(values??{}).map(([tf,n])=>tf+" × "+n).join("，")||"未记录";
const selectionRevision=(selection:CurrentSelection)=>selection.account_revision??selection.revision;

function ProfileStatus({role,latest}:{role:ProfileRole;latest:Recent}) {
  const last=latest[role];
  const effective=latest.profiles[role];
  const actual=last?.selection;
  const afterSave=!!last&&last.at>=(effective.saved_at??0);
  const match=!!actual?.hash && actual.hash===effective.hash && actual.source===effective.source
    && selectionRevision(actual)===selectionRevision(effective) && actual.role===role;
  const state=!afterSave?"待下一轮核对":!actual?.hash?"请求缺配置摘要":
    !match?"请求与当前配置待核对":last.status==="completed"?"已生效":"请求匹配，结果未确认";
  const extra=effective.data_points?.filter(k=>!actual?.data_points?.includes(k));
  const removed=actual?.data_points?.filter(k=>!effective.data_points?.includes(k));
  return <div className="qr-profile-status">
    <strong>{roleLabel(role)} · {state}</strong>
    <span>当前{selectionSource(effective.source)} · 版本 {selectionRevision(effective)} · {effective.hash?.slice(0,8)}</span>
    {last ? <>
      <span>{new Date(last.at).toLocaleString(undefined,{hour12:false})} · {last.origin==="legacy"?"旧请求":"原生请求"}
        {" · "}{selectionSource(actual?.source)} · 版本 {selectionRevision(last.selection)??"未记录"} · {actual?.hash?.slice(0,8)??"摘要未记录"}</span>
      <span>实际收到　{periodText(last.counts)}</span>
      {!match && <>
        <span>当前选择　{periodText(effective.timeframes)}</span>
        {actual?.data_points ? <>
          {!!extra?.length && <span>当前新增　{extra.map(pointLabel).join("、")}</span>}
          {!!removed?.length && <span>当前关闭　{removed.map(pointLabel).join("、")}</span>}
          {!extra?.length && !removed?.length && <span>字段相同，仍需核对版本、来源和周期。</span>}
        </>:<span>原请求未记录完整配置，无法核实全部差异。</span>}
      </>}
    </>:<span>暂无实际请求</span>}
  </div>;
}

export function MarketProfileDialog({account,snapshot,onClose}:{account:QuantAccount;snapshot?:ProfileSnapshot;onClose:()=>void}){
  const ref=useRef<HTMLDialogElement>(null);
  useEffect(()=>{ const node=ref.current!; node.showModal(); return ()=>node.close(); },[]);
  return <dialog ref={ref} className="qr-dialog" aria-labelledby="market-profile-title" onCancel={onClose}>
    <header className="qr-head">
      <div><h2 id="market-profile-title">{qtr("Market context","市场上下文")}</h2><span>{account.name}</span></div>
      <button className={CONTROL} type="button" aria-label={qtr("Close","关闭")} onClick={onClose}><X size={16}/></button>
    </header>
    <div className="qr-dialog-body">{account.market_type==="US_EQUITY" ?
      <p>美股代币使用独立的交易时段、基准和资金快照，当前未提供账户行情选项。可在交易记录查看实际输入。</p> :
      <MarketProfilePanel account={account.id} snapshot={snapshot}/>}</div>
  </dialog>;
}

export function MarketProfilePanel({account,snapshot}:{account:number;snapshot?:ProfileSnapshot}) {
  const [revision,setRevision]=useState(0);
  const [saved,setSaved]=useState<{role:string;revision:number;hash?:string}>();
  const [role,setRole]=useState<ProfileRole|"">(snapshot?.role??"");
  const path="/api/quant/trading/market-profile?"+new URLSearchParams({account_id:String(account),...(role?{role}:{})});
  const query=useQuantQuery<MarketProfile>(path,revision,PROFILE_LISTS);
  const latest=useQuantQuery<Recent>("/api/quant/trading/market-profile-inputs?account_id="+account,revision,noLists);
  const data=query?.data;
  const dispatch=latest?.data?.dispatch;
  const observed=(at?:number)=>at?new Date(at*1000).toLocaleString(undefined,{hour12:false}):"未见记录";
  const synced=saved?.role===role && data?.revision===saved.revision && (!saved.hash || data.hash===saved.hash);
  return <section className="qr-profile">
    <div className="qr-tools" aria-label="配置范围">
      {(["","analysis","decision"] as const).map(r=><button type="button" key={r} aria-pressed={role===r}
        onClick={()=>setRole(r)}>{r?roleLabel(r)+"智能体":"账户共用"}</button>)}
      <button type="button" onClick={()=>setRevision(v=>v+1)} aria-label="刷新配置与请求"><RotateCw size={14}/></button>
    </div>
    {query?.error?<p role="alert">{query.error}</p>:!data ? <p role="status">{t("trading.loading")}</p>:<>
      <div className="qr-muted">{data.source==="default"?"系统默认":data.source==="inherited"?"继承账户配置":role?"角色单独设置":"账户配置"}
        {" · "}版本 {data.account_revision??data.revision} · {data.hash.slice(0,8)}
        {synced && <strong role="status">　已保存并回读</strong>}
        {saved?.role===role && !synced && <span role="status">　已提交，正在核对版本</span>}
      </div>
      {dispatch && <details className="qr-more">
        <summary>当前调度 · {dispatch.active===false?"自动匹配关闭":dispatch.usage_limit?cycleLimitLabel(dispatch.usage_limit):dispatch.native?"配置由本机负责":"本机未接管，外部进程未确认"} · 最近完成 {observed(dispatch.completed_at)}</summary>
        <p>因子 · 本机心跳 {observed(dispatch.factor_heartbeat)}{dispatch.factor_error && " · 进程报错"}{dispatch.factor && <> · 最近写入的 {dispatch.factor.exchange} {dispatch.factor.symbol}
          {" "}{dispatch.factor.period} 因子对应 {observed(dispatch.factor.timestamp)} 开盘</>}</p>
        <p>策略匹配 · {dispatch.matching_native?"本机配置":"本机未接管"} · 本机心跳 {observed(dispatch.matching_heartbeat)}{dispatch.matching_error && " · 进程报错"}</p>
        <p>最近匹配 · {dispatch.latest_match?recentMatchLabel(dispatch.latest_match,observed):"未见记录"}</p>
        <p>最近候选筛选 · 行情时点 {observed(dispatch.pool_at)}</p>
        <p>周期心跳 {observed(dispatch.cycle_heartbeat)} · 最近周期开始 {observed(dispatch.started_at)}</p>
        <p>{dispatch.mode==="SHADOW"?"独立风险检查 · "+(dispatch.risk_native?"本机":"原调度端")+" · "+
          (dispatch.risk_ready===true?"已有有效回执":dispatch.risk_ready===false?"未就绪或已过期":"未见有效回执")+" · "+observed(dispatch.risk_at):"实盘风险状态请查看系统设置。"}</p>
      </details>}
      {!latest && <p role="status">正在核对最近请求与调度记录…</p>}
      {latest?.error && <p role="alert">{latest.error}</p>}
      {latest?.data && (role?[role]:["analysis","decision"] as const).map(r=>
        <ProfileStatus key={r} role={r} latest={latest.data!}/>)}
      <MarketProfileEditor key={account+":"+role+":"+data.hash+":"+data.revision} account={account} role={role||undefined} data={data}
        snapshot={snapshot} evidenceEnabled={latest?.data?.evidence_loop_enabled} onSaved={result=>{setSaved({role,...result});setRevision(v=>v+1);}}/>
    </>}
  </section>;
}

function MarketProfileEditor({account,role,data,snapshot,evidenceEnabled,onSaved}:{account:number;role?:ProfileRole;data:MarketProfile;evidenceEnabled?:boolean;
    snapshot?:ProfileSnapshot;onSaved:(result:{revision:number;hash?:string})=>void}) {
  const [timeframes,setTimeframes]=useState(data.config.timeframes);
  const [points,setPoints]=useState(data.config.data_points);
  const [recordLimits,setRecordLimits]=useState(data.config.record_limits);
  const [top,setTop]=useState(data.config.top_factors);
  const [evidence,setEvidence]=useState(data.config.evidence??{enabled:false,max_kline_count:100});
  const [pending,setPending]=useState(false);
  const [error,setError]=useState("");
  async function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();setPending(true);setError("");
    try {
      const result=await api<{revision:number;hash?:string}>("/api/quant/trading/market-profile",{method:"POST",body:JSON.stringify({
        account_id:account,role,expected_revision:data.revision,timeframes,data_points:points,record_limits:recordLimits,evidence,top_factors:{period:top.period,forward_period:top.forward_period,top_n:top.top_n}})});
      onSaved(result);
    } catch(failure){setError(failure instanceof ApiError?failure.message:t("quant.unavailable"));}
    finally{setPending(false);}
  }
  async function importProfile(modelId:number|null) {
    if(!role)return;
    setPending(true);setError("");
    try{
      const result=await api<{revision:number;hash?:string}>("/api/quant/trading/market-profile-import",{method:"POST",body:JSON.stringify({
        account_id:account,role,model_id:modelId,expected_revision:data.revision})});
      onSaved(result);
    }catch(failure){setError(failure instanceof ApiError?failure.message:t("quant.unavailable"));}
    finally{setPending(false);}
  }
  const [preview,setPreview]=useState(false);
  const active=Object.entries(timeframes).filter(([,v])=>v.enabled);
  const missing=points.filter(p=>!snapshot?.available.includes(p));
  const historical=snapshot?.selection.data_points;
  const invalidTop=points.includes("factors.top") && top.period==="4h" && top.forward_period==="1h";
  const invalidNews=points.includes("news.url")&&!points.includes("news");
  const invalidLevels=points.includes("structure.key_levels")&&(!points.includes("kline.high_low")||!points.includes("kline.close"));
  const enabled=(name:string)=>points.includes(name);
  const extra=[...new Set([...data.supported_points,...points])].filter(p=>!labels[p]);
  const point=(key:string)=><label key={key} className="qr-choice" title={key}>
    <input type="checkbox" checked={enabled(key)}
      onChange={event=>setPoints(old=>event.target.checked?[...old,key]:old.filter(value=>value!==key))}/>
    {pointLabel(key)}{!data.supported_points.includes(key)&&" · 未支持"}
  </label>;
  return <form className="grid gap-4" onSubmit={event=>void save(event)}>
    <div className="qr-tools">
      {role && data.source==="saved"&&<button type="button" disabled={pending} onClick={()=>void importProfile(null)}>恢复账户共用</button>}
      {role && !!data.legacy_models?.length && <label>导入旧模型配置　<select className={CONTROL} disabled={pending} value=""
        onChange={e=>{if(e.target.value)void importProfile(Number(e.target.value))}}>
        <option value="">请选择</option>{data.legacy_models.map(model=><option value={model.id} key={model.id}>{model.model_key}</option>)}
      </select></label>}
    </div>
    <fieldset disabled={pending}><legend>K 线周期 · {active.length} 个周期，共 {active.reduce((n,[,v])=>n+v.kline_count,0)} 根</legend>
      <div className="qr-period-grid">
      {["1d","4h","1h","15m","3m","1m"].map(period=>{
        const selection=timeframes[period];
        return <div key={period} className="qr-period">
          <label className="qr-choice"><input type="checkbox" checked={selection.enabled}
            onChange={e=>setTimeframes({...timeframes,[period]:{...selection,enabled:e.target.checked}})}/>{period}</label>
          <select aria-label={period+" 根数"} disabled={!selection.enabled} value={selection.kline_count}
            onChange={e=>setTimeframes({...timeframes,[period]:{...selection,kline_count:Number(e.target.value)}})}>
            {data.counts.map(count=><option key={count} value={count}>{count} 根</option>)}
          </select>
        </div>;
      })}
      </div>
    </fieldset>
    <h3>数据点 · 已选 {points.length} / {data.supported_points.length}</h3>
    <div className="qr-point-grid">
      {groups.map(([title,fields])=><fieldset key={title} disabled={pending}><legend>{title}</legend>
        <div>{Object.keys(fields).filter(k=>data.supported_points.includes(k)).map(point)}</div></fieldset>)}
      {extra.length>0&&<fieldset disabled={pending}><legend>其他数据</legend>{extra.map(point)}</fieldset>}
    </div>
    {invalidTop && <p role="alert">4h 因子的评价期限至少需要 4h。</p>}
    {invalidNews && <p role="alert">新闻链接需同时选择新闻摘要。</p>}
    {invalidLevels && <p role="alert">关键价位需同时选择最高与最低、收盘。</p>}
    <details><summary>更多设置 · 数据条数、补充证据与因子</summary>
    <fieldset disabled={pending} className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
      <legend className="font-medium text-sm">{t("trading.recordLimits")}</legend>
      {Object.entries(data.record_presets).map(([key,choices])=><label key={key} className="grid gap-1 text-sm">
        {t(({indicator_values:"trading.recordLimit.indicator_values",flow:"trading.recordLimit.flow",derivatives:"trading.recordLimit.derivatives",orderbook:"trading.recordLimit.orderbook",news:"trading.recordLimit.news"} as Record<string,Parameters<typeof t>[0]>)[key])}<select className={CONTROL} value={recordLimits[key]} onChange={event=>setRecordLimits(old=>({...old,[key]:Number(event.target.value)}))}>
          {choices.map(count=><option key={count}>{count}</option>)}
        </select></label>)}
    </fieldset>
    {role!=="decision"&&<fieldset disabled={pending} className="flex flex-wrap items-center gap-2">
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={evidence.enabled} onChange={e=>setEvidence({...evidence,enabled:e.target.checked})}/>{t("trading.cognitionEvidence")}</label>
      <input className={CONTROL} aria-label={t("trading.klineCount")} type="number" min={1} max={100} required value={evidence.max_kline_count} onChange={e=>setEvidence({...evidence,max_kline_count:Number(e.target.value)})}/>
      <span className="qr-muted">{evidenceEnabled==null?"服务开关待核对":!evidenceEnabled?"本机补证服务未开启，保存偏好后仍只提供初始行情。":
        evidence.enabled?"分析智能体可按需补充一轮同一快照内的证据。":"本配置未开启补证。"}</span>
    </fieldset>}
    {points.includes("factors.top")&&<fieldset disabled={pending} className="grid gap-2 sm:grid-cols-3">
      <legend className="font-medium text-sm">{t("trading.topFactorConfig")}</legend>
      <label className="grid gap-1 text-sm">{t("quant.period")}<select className={CONTROL} value={top.period} onChange={event=>setTop(old=>({...old,period:event.target.value}))}>{data.top_periods.map(value=><option key={value}>{value}</option>)}</select></label>
      <label className="grid gap-1 text-sm">{t("factor.forward")}<select className={CONTROL} value={top.forward_period} onChange={event=>setTop(old=>({...old,forward_period:event.target.value}))}>{data.top_forwards.map(value=><option key={value}>{value}</option>)}</select></label>
      <label className="grid gap-1 text-sm">{t("trading.topFactorCount")}<select className={CONTROL} value={top.top_n} onChange={event=>setTop(old=>({...old,top_n:Number(event.target.value)}))}>{data.top_counts.map(value=><option key={value}>{value}</option>)}</select></label>
    </fieldset>}
    </details>
    {snapshot && <section className="qr-compare">
      <h3>与当时{roleLabel(snapshot.role)}输入比较</h3>
      <p>当时配置　{selectionSource(snapshot.selection.source)} · 版本 {selectionRevision(snapshot.selection)??"未记录"} · {snapshot.selection.hash?.slice(0,8)??"摘要未记录"}</p>
      <p>当时选择根数　{periodText(snapshot.selection.timeframes)}</p>
      <p>当时实际根数　{periodText(snapshot.counts)}</p>
      <p>当前草稿根数　{active.map(([k,v])=>k+" × "+v.kline_count).join("，")||"未选择"}</p>
      {historical ? <>
        <p>新增　{points.filter(k=>!historical.includes(k)).map(pointLabel).join("、")||"无"}</p>
        <p>关闭　{historical.filter(k=>!points.includes(k)).map(pointLabel).join("、")||"无"}</p>
        <button className={CONTROL} type="button" disabled={pending||!snapshot.selection.timeframes} onClick={()=>{
          setPoints(historical.filter(k=>data.supported_points.includes(k)));
          const counts=snapshot.selection.timeframes!;
          setTimeframes(old=>Object.fromEntries(Object.entries(old).map(([tf,value])=>[tf,{
            enabled:!!counts[tf],kline_count:data.counts.includes(counts[tf])?counts[tf]:value.kline_count,
          }])));
        }}>将当时字段和周期载入草稿</button>
      </> : <p>原配置未完整记录，仅核对有证据的字段。</p>}
      {preview && <div role="status" className="qr-preview">
        <strong>只读预览 · 不调用模型</strong>
        {active.map(([period,selection])=>{
          const obtained=Math.min(snapshot.counts[period]??0,selection.kline_count);
          return <p key={period}>{period}　{obtained} / {selection.kline_count} 根
            {obtained<selection.kline_count?"，缺 "+(selection.kline_count-obtained)+" 根":""}</p>;
        })}
        <p>有可核对字段 {points.length-missing.length} / {points.length} 项</p>
        {!!missing.length && <p>缺少或不可用　{missing.map(pointLabel).join("、")}</p>}
        {snapshot.stale && enabled("derivatives.liquidation") && <p>清算已过期，只保留来源和原因。</p>}
      </div>}
    </section>}
    <div className="qr-tools qr-save">
      {snapshot&&<button type="button" onClick={()=>setPreview(!preview)}>{preview?"收起预览":"用本次行情预览"}</button>}
      <button type="submit" className="qr-primary" disabled={pending||invalidTop||invalidNews||invalidLevels||!points.length||!active.length}>
        {pending?"正在保存…":role?"保存"+roleLabel(role)+"配置":"保存账户配置"}</button>
    </div>
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
  </form>;
}
