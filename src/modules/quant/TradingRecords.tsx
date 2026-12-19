import { ResearchEvidence } from "./ResearchEvidence";
import type { QuantStrategyResearchDetail } from "../../../shared/quant-strategy";
import { cycleSummary, reviewSummary, screeningSummary, selectionOutcome, tradingRecordLabels as labels, type TradingRecordRow as Row } from "../../../shared/quant-trading";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronLeft, ChevronRight, RotateCw, Settings2 } from "lucide-react";
import type { QuantAccount, QuantMarketType } from "../../../shared/quant-market";
import { useQuantQuery } from "./query";
import { quantHref } from "./location";
import { useQuantParams, useRecordPage } from "./record-navigation";
import { QuantMarketToggle, QuantPagination, formatQuantState, qtr } from "./quant-ui";
import { MarketProfileDialog, roleLabel, type ProfileSnapshot, type ProfileRole } from "./MarketProfilePanel";
import { MarketEvidence, EvidenceFields, evidenceRows, type MarketInput } from "./MarketEvidence";

const accountsList = ["accounts"] as const;
const recordList = ["items"] as const;
const details = ["attempts","events","orders","outcomes"] as const;
const filters: Record<string,string> = {
  entry:"入场提议", rejected:"风控拒绝", unknown:"结果未确认", missing:"缺完成键",
  capital_gap:"缺资金依据", stale:"清算过期", gap:"行情缺口", factor_gap:"因子缺口", failed:"调用失败", shifted:"跨窗关联", no_input:"无请求记录", observed:"有实际运行",
};
type Page = {items:Row[]; total:number; attempts_only:boolean; counts:Record<string,number>; window_count:number; unmatched_attempts:number;
  completion_count:number; previous_completed_at?:number; unobserved:number; last_observed_at?:number; unmatched_roles?:Partial<Record<ProfileRole,number>>};
type Fields = Record<string,unknown>;
type Attempt = MarketInput & {
  id:string; role:ProfileRole; status:string; error?:string; started_at:number; finished_at?:number; latency_ms?:number;
  memory_trace?:{status?:string;eligible_sources?:number;supplied:number;cited?:number;adopted?:number;rejected?:number};
  input:Fields; output?:Fields; snapshot:string; memory_usage?:Fields[]; envelope:Fields;
  receipt:{task_id?:string;state?:string; sent?:boolean; error?:string; selected_model?:string;routed_model?:string;
    actual_model?:string; omitted_stale_liquidation?:boolean; timing?:{limitResetsAt?:number};
    usage?:{input_tokens?:number;output_tokens?:number;cached_input_tokens?:number}};
};
type FactorKey = {period:string;name:string};
type FactorRule = FactorKey & {op:string;value?:number;upper?:number;required?:boolean};
type CandidateDefinition = {name?:string;factor_requirements?:FactorRule[]};
type EvidenceList<T> = T[] | {columns:string[];data:unknown[][]};
type CandidateFactors = {
  factors?:EvidenceList<FactorKey & {value?:number;unit?:string;source_bar_closed_at?:number;available_at?:number}>;
  missing?:EvidenceList<FactorKey & {reason?:string}>;
};
type Candidate = CandidateDefinition & CandidateFactors & {
  score?:number; oos_ref?:string|null;
  strategy_version_id:string; signal_timeframe?:string; eligibility_reasons?:string[];readiness_reasons?:string[];
  eligibility?:boolean; readiness?:boolean; definition?:CandidateDefinition; factor_evidence?:CandidateFactors;
};
type Pool = {candidates?:EvidenceList<Candidate>;market_asof?:number};
type Detail = {record:Row; attempts:Attempt[];
  screening_evidence?:Fields & Pool & {
    market_check?:{coverage?:Record<string,{actual_count:number;requested_count:number}>;quality?:{block_new_trade?:boolean}};
  };
  events:{id:string;event_key:string;event_type:string;occurred_at:number;data:Fields}[];
  orders:Array<Fields & {state:string;direct:boolean;quantity?:string; native_fill_ledger?:{status?:string;funding_coverage?:string};
    progress:{filled?:string;terminal?:boolean;pending?:string;unfilled?:string;net_size?:string;covered?:string;uncovered?:string;last_reconciled_size?:string};
    outcome?:{settlement?:string;realized_net_pnl?:string;unit?:string};}>; plan?:Fields; outcomes:Fields[]; memory_usage?:Fields[];
  rules?:Fields & {state:string;reason?:string;current?:string;target?:string;delta?:string;currency?:string;
    ready?:number;margin_ceiling?:string;entry_margin_limit?:string;excluded?:unknown[]};
  research?:{id:string;version:number;state:string;job_id?:string;job_state?:string;evaluation_id?:string;
    approved_at?:string;validation_state?:string;cost_model_hash?:string;experiments?:Fields[];signal?:Fields;
    current_evaluation_id?:string;frozen?:{evaluation_id?:string;definition_hash?:string};review?:{state:string;closed_at:string};
    admission?:{state:string}; holdout?:{state:string;window_start:number;window_end:number;job_id?:string;report_state?:string;unavailable_reason?:string};
    math_evidence?:QuantStrategyResearchDetail["math_evidence"];
    holdout_math_evidence?:QuantStrategyResearchDetail["math_evidence"];
    evidence?: Fields & {validation_independence?:{independent?:boolean;state?:string}}}};
const clock = (seconds:number) => new Date(seconds*1000).toLocaleString(undefined,{hour12:false,month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit"});
const stamp = (seconds:number) => {
  const d = new Date(seconds*1000);
  return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16);
};
function title(row:Row) {
  if (row.flags.includes("entry") && row.flags.includes("unknown")) return "入场提议 · 结果未确认";
  return labels[row.kind] ?? row.kind;
}
function guidance(row:Row) {
  if (row.kind==="UNMATCHED_ATTEMPT") return "仅能确认这次调用，缺原始时段依据，不计入交易判断。";
  if (row.flags.includes("unknown")) return "先核对原任务和委托回执，不重复提交。";
  if (row.reason==="STRATEGY_MATCH_UNAVAILABLE") return "本轮没有取得已完成的匹配结果，未沿用上轮策略。";
  if (row.reason==="NO_ELIGIBLE_STRATEGY") return "没有策略达到本轮匹配条件。";
  if (row.reason==="RISK_RUNTIME_NOT_READY") return "本轮独立风控未就绪，已暂停新增风险。";
  if (row.screening?.ready === 0) return screeningSummary(row);
  if (row.reason==="MARKET_DATA_QUALITY") return "当时的行情质量未达到新开仓要求。";
  if (row.kind==="NOT_RECORDED") return "按当前有效配置推算，未见触发或请求，无法证明漏跑。";
  if (row.kind==="CAPITAL_GAP") return "本次决策缺少有效组合快照，无法据此评价择时。";
  if (row.kind==="RISK_REJECTED" && row.reason==="stop_loss_boundary") return "止损边界检查未通过。";
  if (row.kind==="UNSUPPORTED") return "当前入口只接受即时成交意图。";
  if (row.kind==="USAGE_LIMIT") return "额度恢复后只处理仍然有效的新机会。";
  return selectionOutcome(row) || row.reason || row.latest_error || "仅展示本次留存的业务依据。";
}

export function TradingRecords({market}:{market:QuantMarketType}) {
  const [params,update] = useQuantParams();
  const accounts = useQuantQuery<{accounts:QuantAccount[]}>("/api/quant/accounts?market_type="+market,0,accountsList);
  const options = accounts?.data?.accounts ?? [];
  const account = params.has("account_id") ? options.find(a=>String(a.id)===params.get("account_id")) : options[0];
  return <section className="qr-root" aria-label="交易记录">
    <header className="qr-head">
      <div className="qr-tools">
        <a href={quantHref("trader",account?.id,market)}><ArrowLeft size={15}/>团队大厅</a>
        <h2>{qtr("Trading records","交易记录")}</h2>
      </div>
      <div className="qr-tools">
        <QuantMarketToggle compact/>
        {options.length>0 && <select value={account?.id??""} aria-label="账户" onChange={e=>update({account_id:e.target.value,trade_id:null,trade_page:1,reference:null,view:null,filters:null,symbol:null,source:null,keyword:null})}>
          {!account && <option value="" disabled>选择账户</option>}
          {options.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}
        </select>}
      </div>
    </header>
    {accounts?.error ? <p role="alert">{accounts.error}</p> : account ?
      <Timeline key={account.id} account={account} market={market}/> : <p role="status">{options.length?"原账户不在此市场，请重新选择账户。":accounts?.data?"该市场暂无账户":"正在读取账户…"}</p>}
  </section>;
}

function Timeline({account,market}:{account:QuantAccount; market:QuantMarketType}) {
  const [params,update] = useQuantParams();
  const [now,setNow] = useState(()=>Math.floor(Date.now()/60000)*60);
  const [revision,refresh] = useState(0);
  const [rangeOpen,setRangeOpen] = useState(false);
  const start = Number(params.get("start")) || (Number(params.get("end")) || now)-86400;
  const end = Number(params.get("end")) || start+86400;
  const span = end-start;
  const pager = useRecordPage("trade");
  const [profile,showProfile] = useState<ProfileSnapshot|true>();
  const listRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const openLatest = !params.has("start") && !params.has("filters") && !params.has("reference") && !pager.id;
  const flags = openLatest ? ["observed"] : params.get("filters")?.split(",").filter(Boolean) ?? [];
  const base = new URLSearchParams({account_id:String(account.id),market_type:market,start:String(start),end:String(end)});
  const query = new URLSearchParams(base);
  for (const key of ["filters","symbol","source","keyword","reference"]) if (params.get(key)) query.set(key,params.get(key)!);
  if (openLatest) query.set("filters","observed");
  query.set("limit",String(pager.pageSize)); query.set("offset",String(pager.offset));
  const url = "/api/quant/trading/records?";
  const history = useQuantQuery<Page>(url+query,revision,recordList);
  const page = history?.data;
  const rows = page?.items ?? [];
  const rowId = pager.id || (params.has("reference") || window.innerWidth >= 900 ? rows[0]?.key : undefined);
  const index = rows.findIndex(item=>item.key===rowId);
  if (rowId) base.set("record_key",rowId);
  const detail = useQuantQuery<Detail>(rowId ? url+base : null,revision,details);
  const [returnTo,setReturnTo] = useState("");
  useEffect(()=>{
    if (params.get("section")==="records" && (!params.get("start") || !params.get("account_id"))) update({start,end,account_id:account.id,filters:flags.join(",")});
  },[account.id,start,end,openLatest]);
  useEffect(()=>{
    if (rowId) detailRef.current?.scrollTo(0,0);
    if (!pager.id && returnTo) {
      const target = Array.from(listRef.current?.querySelectorAll("button[data-row]") ?? []).find(b=>b.getAttribute("data-row")===returnTo);
      if (target instanceof HTMLElement) {target.focus({preventScroll:true});target.scrollIntoView({block:"nearest"});}
    }
  },[rowId,pager.id,returnTo,page]);
  useEffect(()=>{listRef.current?.scrollTo(0,0);},[query.toString()]);
  function select(id:string,at?:number) {
    setReturnTo(id);
    if (at!=null && !rows.some(row=>row.key===id)) {
      const next = at - Math.floor(span/120)*60;
      update({start:next,end:next+span,trade_id:id,trade_page:1,reference:null,
        filters:null,keyword:null,source:null,symbol:null},true);
    } else pager.select(id,at!=null || !pager.id);
    detailRef.current?.focus({preventScroll:true});
  }
  const nav = page && <QuantPagination {...pager.pager} total={page.total}/>;
  const adjust = (at:number,duration=span)=>pager.change({start:at,end:at+duration,reference:null,view:null});
  return <>
    <button type="button" className="qr-range-toggle qr-link" aria-expanded={rangeOpen} onClick={()=>setRangeOpen(v=>!v)}>
      <span>{clock(start).slice(0,-3)} – {clock(end).slice(0,-3)}</span>
      <span>{rangeOpen?"收起设置":"时间与配置"} <Settings2 size={14}/></span>
    </button>
    <div className="qr-tools qr-range" data-open={rangeOpen}>
      {params.has("reference") && <button onClick={()=>pager.change({reference:null})}>仅看原记录 ×</button>}
      <button onClick={()=>adjust(start-86400)} aria-label="前一天"><ChevronLeft size={16}/></button>
      <label>起点 <input type="datetime-local" value={stamp(start)} max={stamp(Math.floor(Date.now()/1000))}
        onChange={e=>{if(e.target.value) adjust(Math.floor(new Date(e.target.value).getTime()/1000));}}/></label>
      <span className="qr-muted">至 {clock(end)} · 本地时间</span>
      <button disabled={start+86400>now} onClick={()=>adjust(start+86400)} aria-label="后一天"><ChevronRight size={16}/></button>
      <button onClick={()=>{const value=Math.floor(Date.now()/1000);setNow(value);adjust(value-86400,86400);}}>最近 24 小时</button>
      <button onClick={()=>refresh(v=>v+1)} aria-label="刷新当前范围"><RotateCw size={14}/></button>
      {market==="CRYPTO" && <button onClick={()=>showProfile(true)}><Settings2 size={15}/>市场上下文</button>}
    </div>
    <div className="qr-split" data-selected={!!pager.id || !!(params.has("reference") && rowId)}>
      <div className="qr-master" data-calls={flags.includes("unmatched")}>
        <div className="qr-tools qr-flags">
          {Object.entries(filters).slice(0,4).map(([key,text])=><button key={key} aria-pressed={flags.includes(key)}
            onClick={()=>pager.change({filters:flags.includes(key)?flags.filter(f=>f!==key).join(","):[...flags.filter(f=>f!=="unmatched" && f!=="observed"),key].join(",")})}>
            {text} <b>{page ? page.counts[key]??0 : "…"}</b></button>)}
        </div>
        <details className="qr-more">
          <summary>更多筛选 {["symbol","source","keyword"].map(k=>params.get(k)).filter(Boolean).join(" · ")}
            {flags.slice().filter(k=>!Object.keys(filters).slice(0,4).includes(k)).map(k=>" · "+(k==="unmatched"?"未归窗":filters[k]))}</summary>
          <form className="qr-tools" key={query.toString()} onSubmit={e=>{
            e.preventDefault();const values=new FormData(e.currentTarget);
            pager.change({keyword:String(values.get("keyword")).trim(),source:String(values.get("source")).trim().toLowerCase(),
              symbol:String(values.get("symbol")).trim().toUpperCase(),filters:[...flags.filter(k=>Object.keys(filters).slice(0,4).includes(k)),...values.getAll("extra")].join(",")});
          }}>
            {["symbol","source","keyword"].map((key,i)=><input key={key} name={key} maxLength={i===2?128:48}
              defaultValue={params.get(key)??""} aria-label={["标的","场所","关键词"][i]} placeholder={["标的","场所","关键词"][i]}/>)}
            {Object.entries(filters).slice(4).map(([k,v])=><label key={k}><input type="checkbox" name="extra" value={k} defaultChecked={flags.includes(k)}/>{v}</label>)}
            <button type="submit" className="qr-primary">应用筛选</button>
            <button type="button" onClick={()=>pager.change({symbol:null,source:null,keyword:null,filters:null})}>清空</button>
          </form>
        </details>
        {page && <p className="qr-muted qr-count" role="status">{page.attempts_only ? page.total+" 次调用，未计入时段" :
          page.window_count+" 个时段 · "+page.completion_count+" 个完成键 · 筛选可重叠"}
          {!page.attempts_only && page.unobserved>0 && <> · {page.unobserved} 个仅按配置推算
            {page.last_observed_at && <> · 最近运行 {clock(page.last_observed_at)}</>}
            <button type="button" className="qr-link" onClick={()=>pager.change({filters:(flags.includes("observed")?flags.filter(f=>f!=="observed"):[...flags,"observed"]).join(",")})}>
              {flags.includes("observed")?"显示全部时段":"仅看有运行记录的时段"}</button>
          </>}
          {page.previous_completed_at && <button type="button" className="qr-link"
            onClick={()=>{const end=page.previous_completed_at!+1;pager.change({start:end-86400,end,filters:"observed"},true);}}>
            查看此前最近一次完成记录 · {clock(page.previous_completed_at)}</button>}
          {page.unmatched_attempts>0 && <>
            {!page.attempts_only && <> · {page.unmatched_attempts} 次调用未归窗</>}（分析 {page.unmatched_roles?.analysis??0}，决策 {page.unmatched_roles?.decision??0}）
            <button type="button" className="qr-link" onClick={()=>pager.change({filters:page.attempts_only?null:"unmatched",
              keyword:null,source:null,symbol:null,reference:null,view:null},true)}>
              {page.attempts_only?"返回全部时段":"查看未归窗调用"}</button></>}</p>}
        {nav}
        <div className="qr-scroll" ref={listRef}>
          {history?.error?<p role="alert">{history.error}</p>:!page?<p role="status">正在核对原始记录…</p>:!rows.length?<p role="status">此范围内没有符合条件的记录。</p>:
            rows.map(row=><button key={row.key} data-row={row.key} className="qr-row" aria-current={row.key===rowId}
              onClick={()=>select(row.key)}>
              <span><time>{clock(row.at)}</time><strong>{row.symbol??"标的未记录"} · {row.source??"场所未记录"}</strong></span>
              <span><b data-alert={row.flags.includes("unknown")||row.flags.includes("rejected")}>{title(row)}</b>
                <small>{row.attempt_count} 次调用{row.failed_count>0 && " · "+row.failed_count+" 次失败"}</small></span>
              <small>{guidance(row)}</small>
            </button>)}
          {page && page.total>pager.pageSize && nav}
        </div>
      </div>
      <div className="qr-detail" ref={detailRef} tabIndex={-1}>
        {rowId && <div className="qr-head qr-sticky">
          <button type="button" onClick={()=>{setReturnTo(rowId);update({trade_id:null,reference:null,view:null});}} className="qr-back" data-reference={params.has("reference")}><ArrowLeft size={14}/>返回列表</button>
          <span>{index>=0?"本页第 "+(index+1)+" 条":"原记录"}</span>
          <div className="qr-tools"><button disabled={index<=0} onClick={()=>select(rows[index-1].key)}>上一条</button>
            <button disabled={index<0||index>=rows.length-1} onClick={()=>select(rows[index+1].key)}>下一条</button></div>
        </div>}
        {detail?.error?<p role="alert">{detail.error}</p>:detail?.data?<RecordDetail key={rowId} value={detail.data} market={market} account={account.id}
          openProfile={showProfile} link={select}/>:<p role="status">{rowId?"正在读取当时的输入和回执…":"选择一条记录查看依据"}</p>}
      </div>
    </div>
    {profile && <MarketProfileDialog account={account} snapshot={profile===true?undefined:profile} onClose={()=>showProfile(undefined)}/>}
  </>;
}

function EvidenceSection({title,children}:{title:string;children:ReactNode}) {
  return <section className="qr-section"><h3>{title}</h3>{children}</section>;
}

function factorCondition(rule:FactorRule) {
  const operators:Record<string,string> = {gt:">",gte:"≥",lt:"<",lte:"≤"};
  if (rule.op === "between") return "["+rule.value+", "+rule.upper+"]";
  if (rule.op === "exists") return "需要有效值";
  return (operators[rule.op]??rule.op)+" "+rule.value;
}

function CandidateInputs({pool,versionLink,fold=false}:{pool?:Pool;versionLink:string;fold?:boolean}) {
  const candidates=evidenceRows(pool?.candidates);
  if (!candidates.length) return null;
  const items=candidates.map((item,i)=>{
    const definition=item.definition??item;
    const data=item.factor_evidence??item;
    const reasons=[...(item.eligibility_reasons??[]),...(item.readiness_reasons??[])];
    const ready=item.eligibility && item.readiness;
    return <div key={item.strategy_version_id} className="qr-conclusion">
      <p><b>{definition.name??"候选 "+(i+1)}</b></p>
      {item.score!=null && <p>匹配分 {item.score.toFixed(2)} · {item.oos_ref?"有独立样本外支持":"未获样本外加分"}</p>}
      <p>{reasons.length ? reasons.map(formatQuantState).join(" · ") : ready ? "通过候选筛选" : "未记录筛选原因"}</p>
      {definition.factor_requirements?.map((rule,j)=><p key={j}>
        {rule.required===false?"可选":"要求"} · {rule.period} {rule.name} {factorCondition(rule)}
      </p>)}
      {evidenceRows(data.factors).map((factor,j)=><div key={j}>
        <p>当时 · {factor.period} {factor.name} {factor.value??"数值未记录"} {factor.unit||"单位未记录"}</p>
        <p className="qr-muted">闭合 {factor.source_bar_closed_at?clock(factor.source_bar_closed_at):"未记录"}
          {" · "}可用 {factor.available_at?clock(factor.available_at):"未记录"}</p>
        {factor.available_at!=null && pool?.market_asof!=null && factor.available_at>pool.market_asof &&
          <p className="qr-warn">晚于筛选时点，不能作为当时依据。</p>}
      </div>)}
      {evidenceRows(data.missing).map((m,j)=><p key={j} className="qr-warn">
        缺少 {m.period} {m.name}{m.reason && m.reason!=="MISSING_REQUIRED_FACTOR" && " · "+formatQuantState(m.reason)}
      </p>)}
      <a className="qr-link" href={versionLink+"&version_id="+encodeURIComponent(item.strategy_version_id)}>
        候选 {i+1} · {item.signal_timeframe??"信号周期未记录"} · 查看原策略版本
      </a>
    </div>;
  });
  return fold ? <details className="qr-evidence"><summary>候选条件与当时因子 · {items.length} 个</summary>{items}</details> : items;
}

function VenueCapital({input}:{input:Fields}) {
  const funds = input.venue_capital as (Row["venue_capital"] & {
    equity?:string; available?:string; initial_margin?:string;
  }) | undefined;
  if (!funds) return null;
  const amount = (value?:string) => value == null ? "未提供" :
    Number(value).toLocaleString(undefined,{maximumFractionDigits:8}) + " " + funds.currency;
  return <>
    <p>Binance 主网 · 统一账户只读余额</p>
    {funds.available != null && <div className="qr-facts qr-balances">
      <div>抵押调整后权益<strong>{amount(funds.equity)}</strong></div>
      <div>可用余额<strong>{amount(funds.available)}</strong></div>
      <div>初始保证金<strong>{amount(funds.initial_margin)}</strong></div>
    </div>}
    <p className="qr-muted">交易所更新 {funds.observed_at ? clock(funds.observed_at) : "未记录"} · 接收 {funds.received_at ? clock(funds.received_at) : "未记录"}</p>
    <p>内部观察按计划账本计算仓位，交易所余额单独展示。</p>
    <EvidenceFields title="交易所资金原始依据" data={funds}/>
  </>;
}

function ScreeningEvidence({detail, versionLink}:{detail:Detail; versionLink:string}) {
  const {record, screening_evidence:evidence} = detail;
  const pool = record.screening;
  if (!pool) return <p>未找到可唯一关联的角色请求，无法还原当时输入输出。</p>;
  const check = evidence?.market_check;
  const coverage = Object.entries(check?.coverage ?? {});
  return <EvidenceSection title="调用智能体前的筛选">
    <p>{pool.as_of && clock(pool.as_of) + " · "}未见可关联的角色请求，没有可核对的模型输出或 Token 用量。</p>
    {pool.ready > 0 && <p>{screeningSummary(record)}</p>}
    {!!pool.missing.length && <p className="qr-warn">缺少的因子 · {pool.missing.join("、")}</p>}
    {coverage.length > 0 && <p>筛选行情（取得 / 请求） · {coverage.map(([tf,w])=>tf + " " + w.actual_count + "/" + w.requested_count).join("，")}</p>}
    {check?.quality?.block_new_trade && <p>当时的行情质量不支持新开仓。</p>}
    <p>{pool.capital_status === "AVAILABLE" ? "当时的账户账本有可用资金。" : pool.capital_status === "NO_FREE_CAPITAL"
      ? "当时可用资金不足。" : "当时的资金状态未核实。"}</p>
    <CandidateInputs pool={evidence} versionLink={versionLink}/>
    <EvidenceFields data={evidence} title="筛选时间、信号、因子和候选池原始依据"/>
  </EvidenceSection>;
}

function RecordDetail({value,openProfile,market,account,link}:{value:Detail;market:QuantMarketType;account:number;
    openProfile:(snapshot:ProfileSnapshot)=>void;link:(key:string,at?:number)=>void}) {
  const {record:row,attempts,events,orders,plan,research,outcomes} = value;
  const [params,update] = useQuantParams();
  const [index,choose] = useState(()=>{
    const exact = attempts.findIndex(a=>a.id===params.get("reference"));
    if (exact >= 0) return exact;
    const decision = attempts.findLastIndex(a=>a.role==="decision" && a.status==="completed");
    return decision >= 0 ? decision : Math.max(0, attempts.length - 1);
  });
  const tab = params.get("view")==="profile" ? "input" : params.get("view") || "input";
  const attempt = attempts[index];
  const receipt = attempt?.receipt;
  const memory = attempt?.memory_trace;
  const evidence = research?.evidence;
  const independence = evidence?.validation_independence;
  const risk = row.risk;
  const analysis = attempts.findLast(a=>a.role==="analysis" && a.status==="completed");
  const decision = attempts.findLast(a=>a.role==="decision" && a.status==="completed");
  const stoppedAfterAnalysis = !!analysis && !attempts.some(a=>a.role==="decision") && !!selectionOutcome(row);
  const noProposal = stoppedAfterAnalysis || (row.kind==="DECISION_WAIT" && decision?.status==="completed");
  const lastInput = decision?.input ?? analysis?.input;
  const state = row.mode==="LIVE"?"实盘路径":row.mode==="SHADOW"?"内部观察":"路径未记录";
  const sections = {input:"当时行情",output:"决策与用量",execution:"执行回执",review:"研究与复盘"};
  const dialog = params.get("view")==="profile";
  const openEditor = (snapshot:ProfileSnapshot) => {
    if (dialog) update({view:"input"});
    openProfile(snapshot);
  };
  const lab = (section:string) => quantHref("strategy",account,market,section);
  return <div className="qr-content">
    <header>
      <p className="qr-muted">{clock(row.at)} · {row.symbol??"标的未记录"} · {row.source??"场所未记录"} · {state}</p>
      <h2>{title(row)}</h2>
      <p>{guidance(row)}</p>
      {cycleSummary(row) && <p className="qr-muted">{cycleSummary(row)}</p>}
      {row.linked_key && <button className="qr-link" onClick={()=>link(row.linked_key!,row.linked_at)}>核对{row.completion_key?"实际请求":"原完成键"} · {clock(row.linked_at!)}</button>}
      <div className="qr-facts">
        <div>决策<strong>{row.action ? labels[row.action]??row.action:stoppedAfterAnalysis?"未调用":"未记录"}</strong></div>
        <div>风控裁决<strong>{risk?.approved==null?(noProposal?"无提案":"无裁决记录"):risk.approved?"通过":"拒绝"}</strong></div>
        <div>委托提交<strong>{row.orders==null?"未确认":row.orders+" 笔"}</strong></div>
        <div>调用尝试<strong>{row.attempt_count} 次</strong></div>
      </div>
      {row.flags.length>0 && <p className="qr-muted">{row.flags.map(f=>f==="unmatched"?"未归窗":filters[f]).join(" · ")}</p>}
    </header>
    <nav aria-label="记录详情" className="qr-tools qr-tabs">{Object.entries(sections).map(([key,name])=>
      <button key={key} aria-pressed={tab===key} onClick={()=>update({view:key})}>{name}</button>)}</nav>
    {["output","input"].includes(tab) && (attempt ? <>
      <div className="qr-tools">
        {(["analysis","decision"] as const).map(role=>{
          const n=attempts.findLastIndex(a=>a.role===role && a.status==="completed");
          const target=n>=0?n:attempts.findLastIndex(a=>a.role===role);
          return <button key={role} disabled={target<0} aria-pressed={attempt.role===role} onClick={()=>choose(target)}>{roleLabel(role)}智能体</button>;
        })}
        <select aria-label="选择调用尝试" value={index} onChange={e=>choose(Number(e.target.value))}>
          {attempts.map((a,i)=><option key={a.id} value={i}>第 {i+1} 次 · {roleLabel(a.role)} · {clock(a.started_at/1000)} · {formatQuantState(a.status)}</option>)}
        </select>
      </div>
      {attempt.error && <p className="qr-warn">{failure(attempt.error)} · {attempt.error}</p>}
      {receipt.prepared_only && <p className="qr-muted">仅找到调用前保存的请求，无法确认模型是否收到。</p>}
      {tab!=="output"?<>
        <MarketEvidence key={attempt.id} attempt={attempt} onEdit={market==="CRYPTO"?openEditor:undefined} autoEdit={dialog}
          compare={attempt.role==="analysis"?decision:analysis}/>
        <EvidenceSection title="资金、持仓与风险">
          <VenueCapital input={attempt.input}/>
          {attempt.input.portfolio==null ? <p className="qr-warn">这次请求未记录组合快照，余额和可用资金未知。</p>:
            <EvidenceFields data={attempt.input.portfolio} title={attempt.input.venue_capital?"内部计划账本与持仓":undefined}/>}
          <EvidenceFields title="仓位与风险约束" data={{position:attempt.input.position,limits:attempt.input.account_risk_constraints,
            actions:attempt.input.allowed_actions}}/>
        </EvidenceSection>
        {value.rules && <RuleComparison rules={value.rules}/>}
        <EvidenceSection title="候选、信号与记忆">
          <EvidenceFields data={attempt.input.strategy_match} title="本轮策略匹配与因子快照"/>
          <EvidenceFields data={attempt.input.market_reference} title="执行参考价和观测时间"/>
          <EvidenceFields data={attempt.input.evidence_requests} title="申请补充的证据"/>
          <EvidenceFields data={attempt.input.evidence_responses ?? attempt.input.supplement_summary} title="同一快照的补充结果与缺口"/>
          <EvidenceFields data={attempt.input.factor_evidence} title="因子证据与可用时间"/>
          <CandidateInputs key={attempt.id} pool={attempt.input.entry_candidate_pool as Pool|undefined} versionLink={lab("approval")} fold/>
          <EvidenceFields data={attempt.input.entry_candidate_pool} title="候选池原始记录"/>
          <EvidenceFields data={attempt.input.signal} title="信号"/>
          <EvidenceFields data={attempt.input.candidate} title="候选动作"/>
          <EvidenceFields data={attempt.input.memory} title="请求中的记忆"/>
          <EvidenceFields data={attempt.envelope} title="快照、配置和截止时间"/>
          <EvidenceFields data={attempt.input} title="展开本次完整业务输入"/>
        </EvidenceSection>
      </>:<>
        <EvidenceSection title="两位智能体的结论">
          {[analysis,decision].map((a,i)=><div key={i} className="qr-conclusion"><b>{i===0?"分析":"决策"}</b>
            <p>{String(a?.output?.summary??a?.output?.reason??a?.output?.assessment??a?.output?.action??(i===1 && stoppedAfterAnalysis?"本轮在分析阶段结束，未调用决策智能体。":"没有已确认的结论"))}</p></div>)}
          <EvidenceFields data={attempt.output} title="本次输出、支持与反对依据" open/>
          {memory && <div className="qr-conclusion">
            <b>记忆使用 · {roleLabel(attempt.role)}</b>
            <p>可用来源 {memory.eligible_sources??"未记录"} · 请求包含 {memory.supplied} 条 · 直接引用 {memory.cited??"未记录"}</p>
            <p>采纳 {memory.adopted??"未记录"} · 拒绝 {memory.rejected??"未记录"} · 独立效果需另行验证</p>
            <EvidenceFields data={attempt.memory_usage} title="引用依据、反证与复核时间"/>
          </div>}
        </EvidenceSection>
        <EvidenceSection title="调用回执">
          <p>{roleLabel(attempt.role)} · {clock(attempt.started_at/1000)} · {attempt.latency_ms==null?"耗时未记录":attempt.latency_ms+" ms"}</p>
          <div className="qr-facts">{(["input_tokens","output_tokens","cached_input_tokens"] as const).map((key,i)=>
            <div key={key}>{["输入","输出","缓存输入"][i]} Token<strong>{receipt.usage?.[key]?.toLocaleString()??"未计量"}</strong></div>)}</div>
          <p>选择 {receipt.selected_model??"未知"} · 路由 {receipt.routed_model??"未知"} · 供应商确认 {receipt.actual_model??"未知"}</p>
          {receipt.timing?.limitResetsAt && <p>额度预计恢复 {new Date(receipt.timing.limitResetsAt).toLocaleString()}，过期交易不补跑。</p>}
          <EvidenceFields data={{run_id:attempt.id,snapshot_id:attempt.snapshot,...receipt}} title="任务号、尝试与时序"/>
        </EvidenceSection>
      </>}
    </>:<ScreeningEvidence detail={value} versionLink={lab("approval")}/>)}
    {tab==="execution" && <>
      <EvidenceSection title="独立风控与执行">
        {row.risk_check && <p>独立检查 {row.risk_check.completed_at ? clock(row.risk_check.completed_at) : "时间未记录"} · {row.risk_check.ready?"已就绪":"未就绪"}</p>}
        <p>{risk?.reason || (risk?.approved==null?(noProposal?"本轮没有交易提案，无需风控裁决。":"没有可确认的风控裁决。"):"见原始风险裁决。")}</p>
        {decision?.output?.intent!=null && <RiskEvidence attempt={decision} risk={risk}/>}
        {!orders.length && <p>{row.orders===0?"该完成事件记载提交 0 笔。":"没有关联到交易所回执，不能确认是否成交。"}</p>}
        {orders.map((order,i)=><div key={i}>
          <strong>{order.direct?"本次意图":"关联委托"} · {order.state==="SUBMITTED"?"本地已预留，交易所受理待核对":formatQuantState(order.state)}</strong>
          <p>原委托 {order.quantity??"未记录"} · 累计成交 {order.progress.filled??"未确认"} · 未成交 {order.progress.unfilled??"未确认"} · 仍在途 {order.progress.pending??"待对账"}</p>
          {order.progress.net_size!=null && <p>已核对净持仓量 {order.progress.net_size} · 已保护 {order.progress.covered} · 未保护 {order.progress.uncovered}</p>}
          {order.progress.last_reconciled_size!=null && <p className="qr-warn">上次核对数量 {order.progress.last_reconciled_size}，当前净持仓及保护覆盖待核对。</p>}
          <p>成交对账 {order.native_fill_ledger?.status??"未确认"} · 资金费 {order.native_fill_ledger?.funding_coverage??"未确认"}</p>
          <p>结算 {order.outcome?.settlement??"待核对"} · 已实现净损益 {order.outcome?.realized_net_pnl!=null
            ? order.outcome.realized_net_pnl+" "+(order.outcome.unit??"币种未记录"):"待结算"}</p>
          <EvidenceFields data={order} title="原委托、成交与保护"/>
        </div>)}
        <EvidenceFields data={plan} title="关联计划与实际执行明细"/>
        <EvidenceFields data={lastInput?.strategy} title="当时的策略规则"/>
      </EvidenceSection>
      <EvidenceSection title="当时的事件顺序">
        {!events.length && <p>本窗口没有可关联的事件。</p>}
        {events.map(e=><EvidenceFields key={e.id} title={clock(e.occurred_at)+" · "+eventName(e.event_type)} data={e}/>)}
      </EvidenceSection>
    </>}
    {tab==="review" && <>
      <EvidenceSection title="策略研究与独立验证">
        {!research ? <p>本次没有可定位的策略版本。</p>:<>
          <p>版本 {research.version} · 当时验证 {research.validation_state?formatQuantState(research.validation_state):"未核实"} · 当前版本状态 {formatQuantState(research.state)}</p>
          <p>当时审批 · {research.review?formatQuantState(research.review.state)+" · "+new Date(research.review.closed_at).toLocaleString():"未找到判断前的对应审批"}</p>
          {research.frozen?.evaluation_id && research.current_evaluation_id!==research.frozen.evaluation_id &&
            <p className="qr-warn">当前评价已变化。下方保留判断时的验证依据。</p>}
          <EvidenceFields data={research.signal} title="原信号、有效期与入选条件"/>
          {independence?.independent===false && <p>同窗或已暴露样本，不能作为独立验证。</p>}
          {research.math_evidence ? <ResearchEvidence evidence={research.math_evidence} label="当时的扣费结果与样本依据"/>
            : <p>缺少当时的统计证据，无法判断扣费后表现。</p>}
          <div className="qr-tools">
            {research.job_id && <a href={lab("history")+"&job_id="+encodeURIComponent(research.job_id)}>查看研究作业</a>}
            <a href={lab("approval")+"&version_id="+encodeURIComponent(research.id)}>版本与审批</a>
          </div>
          <p>当前交易准入 · {research.admission?formatQuantState(research.admission.state):"未见准入记录"} · 账户实盘开关另计</p>
          <p>{research.holdout ? "当前最近的留出窗口 "+clock(research.holdout.window_start)+" – "+clock(research.holdout.window_end)+" · "+formatQuantState(research.holdout.state)
            : "未见本版本的未来留出预约。"}</p>
          {research.holdout?.unavailable_reason && <p className="qr-warn">留出结果待证 · {research.holdout.unavailable_reason}</p>}
          {research.holdout?.job_id && <a className="qr-link" href={lab("history")+"&job_id="+encodeURIComponent(research.holdout.job_id)}>查看留出作业</a>}
          {research.holdout_math_evidence && <ResearchEvidence evidence={research.holdout_math_evidence} label="留出回放"/>}
          <EvidenceFields data={research.holdout} title="冻结与下次判定依据"/>
          <EvidenceFields data={research.experiments} title="关联实验"/>
          <EvidenceFields data={evidence} title="费用、样本窗口与验证报告"/>
          <EvidenceFields data={{strategy_version_id:research.id,frozen:research.frozen,review:research.review,
            current_evaluation_id:research.current_evaluation_id,cost_model_hash:research.cost_model_hash}} title="版本依据"/>
        </>}
      </EvidenceSection>
      <EvidenceSection title="后续观察">
        {row.review_due && !outcomes.some(o=>o.target_id===row.terminal_id) &&
          <p>本轮 24 小时行情观察{row.review_due>Date.now()/1000?"将于 "+clock(row.review_due)+" 到期。":"已到期，尚未取得完整结果。"}</p>}
        {!outcomes.length && !row.review_due && <p>没有关联到已保存的评价结果。</p>}
        {!!outcomes.length && <p>反事实行情变化仅供复盘，不能当作实际盈亏。</p>}
        {outcomes.map(o=><div className="qr-conclusion" key={String(o.id)}>
          <strong>{Number(o.horizon_seconds)/3600} 小时 · {formatQuantState(String(o.state))}</strong>
          <p>观察截止 {o.window_end?clock(Number(o.window_end)):"未记录"} · 取得结果 {o.fetched_at?clock(Number(o.fetched_at)):"未记录"}</p>
          <p>样本 {String(o.sample_count??"未知")} · 行情变化 {o.price_change!=null&&o.unit==="return_ratio"?(100*Number(o.price_change)).toFixed(3)+"%":"缺数值或单位"}</p>
          <p>{reviewSummary(o)}{o.reviewed_at ? " · " + clock(Number(o.reviewed_at)) : ""}</p>
          {o.observation_reason!=null && <p>当时依据 · {String(o.observation_reason)}</p>}
          {o.lesson!=null && <p>复盘结论 · {String(o.lesson)}</p>}
          <EvidenceFields title="评价依据、复盘与反证" data={o}/>
        </div>)}
        <EvidenceFields data={value.memory_usage} title="本轮记忆采用情况"/>
      </EvidenceSection>
    </>}
  </div>;
}

function RuleComparison({rules}:{rules:NonNullable<Detail["rules"]>}) {
  const reasons:Record<string,string>={
    CAPITAL_GAP:"缺当时组合快照，无法计算目标仓位。",
    PENDING_ORDER:"在途数量尚未核清，需先核对原委托。",
    POSITION_UNCONFIRMED:"原持仓数量未核实。", POSITION_HELD:"保留已有仓位，交由原持仓规则管理。",
    NO_RULE_CANDIDATE:"没有可比较的入场候选。", NO_FREE_CAPITAL:"当时无可用资金。",
    INCOMPLETE_NET_EVIDENCE:"缺独立样本或完整成本，无法比较净收益。",
    NONCOMPARABLE_SAMPLES:"窗口、成本或持有期不同，不能直接排名。",
    NONPOSITIVE_SAMPLE:"已验证的历史净收益未超过零。", OPPOSING_SIGNALS:"方向冲突，维持原仓位。",
    QUANTITY_UNCONFIRMED:"只比较历史净收益，未核实当前成本、数量精度和保护条件。",
  };
  const names:Record<string,string>={UNKNOWN:"依据不足",KEEP:"保持原仓位",FLAT:"候选目标为零",RULE_CANDIDATE:"原规则候选",RESEARCH_ONLY:"研究对照"};
  const margin=rules.margin_ceiling??rules.entry_margin_limit;
  return <EvidenceSection title="纯规则对照 · 只读">
    <p><b>{names[rules.state]}</b> {rules.reason && (reasons[rules.reason]??rules.reason)}</p>
    {rules.ready!=null && <p>就绪 {rules.ready} 个 · 已排除 {rules.excluded?.length??0} 个</p>}
    {margin!=null && <p>保证金上限 {margin} {rules.currency??"币种未留存"}</p>}
    {rules.target!=null && <p>原持仓 {rules.current} · 目标 {rules.target} · 差额 {rules.delta}（按原产品数量单位）</p>}
    <p className="qr-muted">沿用原请求中的记录，不调用模型，不提交委托。</p>
    <EvidenceFields title="候选排除原因、费用与预算依据" data={rules}/>
  </EvidenceSection>;
}

function RiskEvidence({attempt,risk}:{attempt:Attempt;risk?:Row["risk"]}) {
  const intent=attempt.output?.intent as {operation?:string;requested_risk?:{leverage?:number};stop_loss?:{price?:number};take_profit?:{price?:number}};
  const limits=attempt.input.account_risk_constraints as {stop_min?:number;stop_risk?:number;max_leverage?:number}|undefined;
  const price=risk?.reference_price;
  const stop=intent.stop_loss?.price;
  const leveraged=intent.requested_risk?.leverage;
  const leverage=leveraged && limits?.max_leverage ? Math.min(leveraged,limits.max_leverage) : null;
  const distance=price && stop!=null && (intent.operation==="buy"||intent.operation==="sell")
    ? (intent.operation==="buy"?price-stop:stop-price)/price : null;
  const percent=(v?:number|null)=>v==null?"未记录":(v*100).toLocaleString(undefined,{maximumFractionDigits:4})+"%";
  return <>
    <div className="qr-facts">
      <div>裁决参考价<strong>{price??"未记录"}</strong></div>
      <div>建议止损<strong>{stop??"未记录"}</strong></div>
      <div>建议止盈<strong>{intent.take_profit?.price??"未记录"}</strong></div>
      <div>请求杠杆<strong>{leveraged?leveraged+"×":"未记录"}</strong></div>
    </div>
    <p className="qr-muted">止损距离 {percent(distance)} · 最小距离 {percent(limits?.stop_min)} · 杠杆后风险上限 {percent(limits?.stop_risk)}</p>
    {price==null?<p>缺少裁决时的报价，无法复算边界。</p>:
      <p>报价时间 {risk?.observed_at?clock(risk.observed_at):"未记录"} · 杠杆后距离 {percent(distance!=null&&leverage?distance*leverage:null)}</p>}
    <EvidenceFields title="原始风险约束" data={limits}/>
  </>;
}

function failure(code:string) {
  const key=code.toUpperCase();
  if(key.includes("EXECUTION_UNCONFIRMED")) return "任务中断，结果未确认，未重新派发";
  if(key.includes("409")) return "请求冲突或超过截止时间，需核对原任务";
  if(key.includes("LIMIT")) return "模型额度受限";
  if(key.includes("TIMEOUT")||key.includes("DEADLINE")) return "未在有效时间内取得结果";
  return "本次请求未确认成功";
}
function eventName(code:string) {
  if(code.endsWith("_STARTED")) return "窗口开始";
  if(code.includes("CYCLE")) return "周期完成记录";
  if(code.includes("RISK")) return "独立风控";
  if(code.includes("DECISION")) return "决策完成";
  return "分析完成";
}
