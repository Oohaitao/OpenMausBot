import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Activity, CirclePause } from "lucide-react";
import { executionLabels, executionReasons, type LivePool, type Execution, type LiveDeliveryView, type LiveDelivery, type Report } from "../../../shared/agency";
import {detailHref,get,PageList,stamp} from "./common";

type Controls={actions?:PauseActions;owner?:string;items?:LivePool[]; refresh:()=>void; error?:string; notices?:LiveDeliveryView; noticeError?:boolean};
const Live=createContext<Controls>({refresh:()=>{}});
export const useLive=()=>useContext(Live);
const pollPeriod=15_000;

// List and notification reads have separate deadlines. A focus or timer tick
// joins the current read. Only a completed change supersedes an in-flight read.
function usePoll<T>(read:(signal:AbortSignal)=>Promise<T>,versions:(data:T)=>[string,number][]){
  const [result,set]=useState<{data?:T;failed?:boolean;status?:number}>({});
  const reload=useRef<()=>void>(()=>{});
  useEffect(()=>{
    let pending:AbortController|undefined;
    const latest=new Map<string,number>();
    function cancel(){
      pending?.abort();
      pending=undefined;
    }
    function poll(){
      if(document.hidden || pending)return;
      const request=pending=new AbortController();
      void read(request.signal).then(data=>{
        if(request!==pending)return;
        const rows=versions(data);
        if(rows.some(([id,n])=>!Number.isFinite(n) || n<(latest.get(id)??0)))throw Error("Stale version");
        for(const [id,n] of rows)latest.set(id,n);
        set({data});
      }).catch(e=>{
        if(request===pending)set({failed:true,status:e?.status});
      }).finally(()=>{
        if(request===pending)pending=undefined;
      });
    }
    const visible=()=>{
      if(!document.hidden){poll();return;}
      cancel();latest.clear();set({});
    };
    reload.current=()=>{cancel();poll();};
    poll();
    const job=setInterval(poll,pollPeriod);
    document.addEventListener("visibilitychange",visible);
    window.addEventListener("focus",poll);
    return ()=>{
      reload.current=()=>{};
      cancel();clearInterval(job);
      document.removeEventListener("visibilitychange",visible);
      window.removeEventListener("focus",poll);
    };
  },[read,versions]);
  return {...result,refresh:useCallback(()=>reload.current(),[])};
}
const readNotices=(signal:AbortSignal)=>get<LiveDeliveryView>("live-notices",undefined,signal);
const readPools=(signal:AbortSignal)=>get<{items:LivePool[]}>("live",{action:"list"},signal);
const poolVersions=({items}:{items:LivePool[]}):[string,number][]=>items.map(item=>[item.pool,item.revision]);
function noticeVersion(data:LiveDeliveryView):[string,number][]{
  if(!Array.isArray(data.items))throw Error("Invalid notices");
  return data.checkedAt?[["checked",data.checkedAt]]:[];
}

type Pause={owner?:string;pool?:string;state:"pending"|"confirmed"|"unknown";versions:Map<string,number>};
type PauseActions=ReturnType<typeof usePauseActions>;

// The desk outlives its private screens. Keep only the submission lock and
// revision floors in memory, never account details, orders or the response.
export function usePauseActions(){
  const rows=useRef<Pause[]>([]);
  const [,render]=useState(0);
  const [settled,notify]=useState(0);
  function find(owner?:string,pool?:string){
    return rows.current.find(row=>(!owner || !row.owner || row.owner===owner) &&
      (!pool || (row.pool?row.pool===pool:row.state==="pending" || !row.versions.size || row.versions.has(pool))));
  }
  async function pause(owner?:string,pool?:string,items?:LivePool[]){
    if(find(owner,pool))return;
    const versions=new Map(items?.filter(i=>i.enabled && (!pool || i.pool===pool)).map(i=>[i.pool,i.revision]));
    const row:Pause={owner,pool,state:"pending",versions};
    rows.current.push(row);render(v=>v+1);
    try{
      const result=await get<{paused?:string[]}>("live",{action:"pause",pool});
      for(const id of result.paused??[])if(!versions.has(id))versions.set(id,-1);
      row.state="confirmed";
    }catch{row.state="unknown";}
    notify(v=>v+1);
  }
  function reconcile(owner:string,items:LivePool[]){
    const remove=new Set<Pause>();
    let changed=false;
    for(const row of rows.current){
      if(row.state==="pending" || row.owner && row.owner!==owner)continue;
      const targets=items.filter(i=>row.pool?row.pool===i.pool:!row.versions.size || row.versions.has(i.pool));
      if(!targets.length)continue;
      for(const item of targets){
        const previous=row.versions.get(item.pool)??-1;
        if(previous<0 && item.enabled)row.versions.set(item.pool,item.revision);
        else if(item.revision>previous && row.versions.delete(item.pool))changed=true;
      }
      if(!row.versions.size)remove.add(row);
    }
    if(remove.size)rows.current=rows.current.filter(row=>!remove.has(row));
    if(changed || remove.size)render(v=>v+1);
  }
  return {pause,find,settled,reconcile};
}

export function LiveProvider({children,owner="local",actions}:{children:ReactNode;owner?:string;actions?:PauseActions}){
  const local=usePauseActions(),pauses=actions??local;
  const pools=usePoll(readPools,poolVersions),delivery=usePoll(readNotices,noticeVersion);
  const {refresh:refreshPools}=pools,{refresh:refreshNotices}=delivery;
  const refresh=useCallback(()=>{refreshPools();refreshNotices();},[refreshPools,refreshNotices]);
  const settled=useRef(pauses.settled);
  useEffect(()=>{
    if(settled.current!==pauses.settled){
      settled.current=pauses.settled;
      refresh();
    }else if(pools.data)pauses.reconcile(owner,pools.data.items);
  },[owner,pools.data,pauses.settled,refresh]);
  const items=pools.data?.items.filter(item=>!pauses.find(owner,item.pool));
  const error=pools.failed?(pools.status===403?"请使用已绑定交易账户的本人邮箱登录":"实盘状态未确认"):undefined;
  return <Live.Provider value={{owner,actions:pauses,items,refresh,error,notices:delivery.data,noticeError:delivery.failed}}>
    {children}
  </Live.Provider>;
}

const noticeReason:Record<NonNullable<LiveDelivery["reason"]>,string>={
  historical:"历史事件缺少专用回执，未补发",no_route:"没有可核实的本人私聊路径",
  unverified:"投递证明不完整",source_mismatch:"原工作或接收人不匹配",outbox_missing:"原发件箱回执缺失",
  pending:"等待投递回执",failed:"投递失败",unknown:"送达未知，未重发",
};
const legacyState={pending:"待发",sending:"发送中",sent:"标记已发",failed:"失败",unknown:"未知"};

export function LiveNotices(){
  return <NoticeSummary {...useLive()}/>;
}

export function NoticeSummary({notices,items,noticeError}:Pick<Controls,"notices"|"items"|"noticeError">){
  if(noticeError)return <p className="om-alert" role="alert">专用交易通知的送达状态暂时无法核实。</p>;
  if(!notices)return null;
  const stale=notices.incomplete || !notices.checkedAt || Date.now()-notices.checkedAt>90_000;
  const check=notices.reconciliation;
  const delayed=!notices.reconciledAt || notices.reconciledAt>Date.now()+5000 || Date.now()-notices.reconciledAt>90_000;
  const attention=check && (check.remainingProtection>0 || check.unresolved>0 || check.pendingFees>0 || check.checked<check.scheduled);
  if(!notices.items.length && !notices.dispatches?.length && !stale && !delayed && !attention)return null;
  const pools=[...new Set(notices.items.map(n=>n.pool))];
  return <section aria-label="交易所回执与专用通知">
    {notices.dispatches?.map(d=><p className="om-alert" role="alert" key={d.mandate+"/"+d.work}>
      {stamp(d.at)} · 派单结果待核实，{d.pauseConfirmed?"已确认暂停该资金池":"暂停未确认"}。
      {d.delivery==="sent"?"本人私聊告警已送达。":"本人私聊告警未核实。"}请核对交易所，勿重复操作。
      <a href={detailHref(d.mandate,undefined,"work",d.work)}>查看原工作</a>
    </p>)}
    {stale && <p className="om-alert" role="alert">专用通知尚未完成核对，请留意原账本。</p>}
    {delayed && <p className="om-alert" role="alert">近期保护对账未确认，历史回执不能证明当前持仓受保护。</p>}
    {attention && <p className="tx-request" role="status">
      {stamp(check.at)} · 最近对账已检查 {check.checked}/{check.scheduled} 项 · 保护或订单未决 {check.unresolved} 项
      {" · "}待核费用 {check.pendingFees} 项 · 剩余条件单 {check.remainingProtection} 项
      {check.remainingProtection>0 && "。平仓后仍有条件单记录，按原编号核对。"}
    </p>}
    {pools.map(pool=>{
      const rows=notices.items.filter(n=>n.pool===pool);
      const unresolved=rows.filter(n=>n.status!=="sent");
      const last=rows[0],grant=items?.find(i=>i.pool===pool);
      return <details key={pool}>
        <summary className={unresolved.length?"tx-request":undefined}>
          {pools.length>1?"资金池 "+pool.slice(0,8)+" · ":""}
          {grant?grant.enabled?"账户实盘已开":"账户实盘已关":"实盘授权待核实"} · {stamp(last.at)} {executionLabels[last.business]}
          {last.protectionConfirmed?"，该回执含止损确认":""} · {unresolved.length?unresolved.length+" 条专用通知未核实":"专用通知已送达"}
        </summary>
        <p>最近通知核对 {stamp(notices.checkedAt)} · 最近对账运行 {stamp(notices.reconciledAt)}。保护状态以每笔最新回执为准。</p>
        <PageList items={rows} render={n=><div className="om-mini" key={n.event}>
          <b>{stamp(n.at)} · {executionLabels[n.business]}</b>
          <span>{n.outboxStatus && "原发件箱"+legacyState[n.outboxStatus]+" · "}{n.reason?noticeReason[n.reason]:"本人私聊已送达"} · {n.checkedAt?"核对于 "+stamp(n.checkedAt):"尚未核实"}</span>
          {n.reason!=="source_mismatch" && <a href={detailHref(n.mandate,undefined,"work",n.work)}>查看原工作</a>}
        </div>}/>
      </details>;
    })}
  </section>;
}

export function PauseLive({pool,actions}:{pool?:string;actions?:PauseActions}){
  const live=useLive();
  const controls=actions??live.actions;
  const lock=controls?.find(live.owner,pool);
  const row=live.owner===lock?.owner?lock:undefined;
  const active=live.items?.some(p=>(!pool || p.pool===pool)&&p.enabled);
  return <div className="tx-stop">
    <button type="button" className="tx-pause" disabled={!controls || !!lock || active===false}
      onClick={()=>void controls?.pause(live.owner,pool,live.items)}
      title={pool?"立即暂停该资金池，保留保护单":"立即暂停全部资金池，保留保护单"}>
      <CirclePause aria-hidden="true"/>{row?.state==="pending"?"暂停中…":pool?"暂停本池实盘":"暂停实盘"}</button>
    {row?.state==="confirmed" && <small role="status">已暂停，持仓与保护单保留，等待核对最新授权。</small>}
    {row?.state==="unknown" && <small role="alert">暂停未确认，请立即核对，勿重复操作。</small>}
  </div>;
}

export function LiveMode({item,restriction}:{item:LivePool;restriction?:string}){
  const {refresh}=useLive();
  const [busy,setBusy]=useState(false),[error,fail]=useState(""),[warnings,setWarnings]=useState<string[]>([]);
  const [chosen,choose]=useState<number>();
  const options=item.eligible_accounts??[];
  const account=options.find(id=>id===(chosen??item.account_id))??(options.length===1?options[0]:undefined);
  async function enable(){
    if(!account)return;
    if(!window.confirm("为币安 U 本位账户 #"+account+" 开启实盘？\n使用交易所可用余额及该账户风控，核对 U 本位持仓和挂单。其他市场不计入持仓限额。\n"+
      (restriction??"持续委托可在授权内向交易所真实下单。")))return;
    setBusy(true);fail("");setWarnings([]);
    try{
      const result=await get<{warnings?:string[]}>("live",{action:"save",pool:item.pool,account_id:account,enabled:true,confirmed:true,revision:item.revision});
      if(result?.warnings?.length)setWarnings(result.warnings);
    }catch(e){fail(e instanceof Error?e.message:"未能确认实盘状态");}
    finally{setBusy(false);refresh();}
  }
  return <div className="tx-mode">
    <strong>{item.enabled?"账户实盘已开":"账户实盘已关"}</strong>
    {item.enabled?<><small>{item.account_id?"币安 U 本位 #"+item.account_id:"沿用原账户授权范围"}</small><PauseLive pool={item.pool}/></>:item.supported && options.length?<><label>币安 U 本位账户
      <select value={account??""} disabled={busy} onChange={e=>choose(Number(e.target.value))}>
        <option value="" disabled>选择账户</option>
        {options.map(id=><option key={id} value={id}>#{id}</option>)}
      </select></label>
      <button type="button" disabled={busy || !account} onClick={()=>void enable()}>{busy?"核对交易权限…":"开启实盘"}</button></>:
      <small>当前连接仅支持观察</small>}
    {item.reason && <small>{executionReasons[item.reason]??item.reason}</small>}
    {warnings.map((w,i)=><small key={i} role="alert">{w}</small>)}
    {error && <small role="alert">{error}</small>}
  </div>;
}

export function ProbeConnection({account}:{account?:number}){
  const {items,error}=useLive();
  const item=items?.find(p=>account!=null && p.accounts.includes(account));
  const [busy,setBusy]=useState(false),[message,show]=useState("");
  if(!item?.supported)return <p role="status">{error??(!items?"读取连接…":"当前连接仅支持观察")}</p>;
  async function probe(pool:string){
    setBusy(true);show("");
    try{
      const result=await get<{canTrade:boolean;oneWay:boolean}>("live",{action:"probe",pool,account_id:item?.eligible_accounts?.includes(account??-1)?account:undefined});
      show(result.canTrade?"合约交易权限已确认 · "+(result.oneWay?"单向持仓":"未确认单向持仓"):"未确认合约交易权限");
    }catch(e){show(e instanceof Error?e.message:"未能核对交易权限");}
    finally{setBusy(false);}
  }
  return <div className="om-actions">
    <button type="button" disabled={busy} onClick={()=>void probe(item.pool)}><Activity aria-hidden="true"/>{busy?"探测中…":"探测实盘交易权限"}</button>
    <small role="status">{message}</small>
  </div>;
}

export {executionLabels};
export function ExecutionHistory({view}:{view:Report}){
  const events=[...view.executions??[]].sort((a,b)=>a.event-b.event);
  if(!view.execution && !events.length)return null;
  return <>
    {view.execution && <><h4>首次执行 · {stamp(view.at)}</h4><ExecutionRows result={view.execution}/></>}
    {events.map(e=><div key={e.event}>
      <h4>交易所回执 #{e.event} · {stamp(e.at)}</h4>
      <ExecutionRows result={e.result}/>
    </div>)}
  </>;
}

export function ExecutionRows({result}:{result:Execution}){
  return <section className="tx-executions">
    <strong>{executionLabels[result.status]}</strong> {result.reason && (executionReasons[result.reason]??result.reason)}
    {result.orders.map(o=><div key={o.client} className="om-mini"><b>{o.symbol} · {o.reduce?"减仓 / 保护":"开仓 / 加仓"} · {o.state}</b>
      <span>{o.order?"订单 "+o.order:"意图 "+o.client} · 目标数量 {o.requested??"—"} · 成交 {o.quantity??"—"} · 均价 {o.average??"—"}</span>
      <span>手续费 {o.fees?Object.entries(o.fees).map(([asset,n])=>n+" "+asset).join(" / "):o.feePending?"待对账":"—"} · 止损 {o.stop??"—"} · 保护单 {o.stopOrder??"—"}</span>
      {o.takeProfit && <span>止盈 {o.takeProfit} · 止盈单 {o.takeOrder??"未确认"}</span>}
      {o.takeFill && <span>止盈成交 {o.takeFill.order} · {o.takeFill.quantity} @ {o.takeFill.average} · 手续费 {JSON.stringify(o.takeFill.fees)}</span>}
      {o.remainingProtection && <span>成交后仍有只减仓{o.remainingProtection==="stop"?"止损":"止盈"}单待清理</span>}
      {o.stopFill && <span>止损成交 {o.stopFill.order} · {o.stopFill.quantity} @ {o.stopFill.average} · 手续费 {JSON.stringify(o.stopFill.fees)}</span>}
    </div>)}
  </section>;
}
