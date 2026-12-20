import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Activity, CirclePause, ShieldCheck } from "lucide-react";
import { executionReasons, type LiveLimits, type LivePool, type Execution } from "../../../shared/agency";
import {get, stamp} from "./common";

type Controls={items?:LivePool[]; refresh:()=>void; error?:string};
const Live=createContext<Controls>({refresh:()=>{}});
export const useLive=()=>useContext(Live);
export const usd=(v:number|string)=>Number(v).toLocaleString("zh-CN",{maximumFractionDigits:2})+" USD";
export function LiveProvider({children}:{children:ReactNode}){
  const [items,set]=useState<LivePool[]>(),[error,fail]=useState<string>();
  const ticket=useRef(0);
  const refresh=useCallback(()=>{
    const seq=++ticket.current;
    void get<{items:LivePool[]}>("live",{action:"list"}).then(data=>{
      if(seq===ticket.current){set(data.items);fail(undefined);}
    }).catch((e)=>{if(seq===ticket.current){fail(e?.status===403?"请使用已绑定交易账户的本人邮箱登录":"实盘状态未确认");set(undefined);}});
  },[]);
  useEffect(()=>{
    refresh();
    const timer=setInterval(()=>{if(!document.hidden)refresh();},15000);
    window.addEventListener("focus",refresh);
    return ()=>{clearInterval(timer);window.removeEventListener("focus",refresh);};
  },[refresh]);
  return <Live.Provider value={{items,refresh,error}}>{children}</Live.Provider>;
}

export function PauseLive({pool}:{pool?:string}){
  const {items,refresh}=useLive();
  const [busy,set]=useState(false),[message,show]=useState("");
  const active=items?.some(p=>(!pool || p.pool===pool)&&p.enabled);
  async function pause(){
    set(true);show("");
    try {
      await get("live",{action:"pause",pool});
      show("已暂停，持仓与保护单保留");
    } catch {show("暂停未确认，请立即核对");}
    finally {set(false);refresh();}
  }
  return <div className="tx-stop">
    <button type="button" className="tx-pause" disabled={busy || active===false} onClick={()=>void pause()}
      title={pool?"立即暂停该资金池，保留保护单":"立即暂停全部资金池，保留保护单"}>
      <CirclePause/>{busy?"暂停中…":pool?"暂停本池实盘":"暂停实盘"}</button>
    {message && !active && <small role="status">{message}</small>}
    {message.includes("未确认") && active && <small role="alert">{message}</small>}
  </div>;
}

export function Allowance({item}:{item:LivePool}){
  const limit=item.limits.perDay;
  return <div className="tx-allowance">
    <strong>{item.enabled?"实盘已开启":"观察模式"}</strong>
    {limit!=null && <><span>今日已用 {usd(item.used)} · 剩余 {usd(Math.max(0,limit-Number(item.used)))}</span>
      <span>{item.count} / {item.limits.orders} 笔 · 单笔 ≤ {usd(item.limits.perOrder!)} · 新加坡自然日</span></>}
    {item.reason && <small>{executionReasons[item.reason]??item.reason}</small>}
  </div>;
}

function Access({item,probeOnly}:{item:LivePool;probeOnly:boolean}){
  const {refresh}=useLive();
  const [data,change]=useState<Partial<LiveLimits>>(item.limits);
  const [enabled,toggle]=useState(item.enabled),[busy,set]=useState(false);
  const [message,show]=useState(""),[error,fail]=useState("");
  async function send(probe:boolean){
    fail("");show("");
    if(!probe && enabled && !window.confirm("确认授权资金池 "+item.pool.slice(0,8)+" 自动实盘？\n"+
      "仅持续委托，单笔 "+data.perOrder+" USD，每日 "+data.perDay+" USD / "+data.orders+" 笔，最高 "+data.leverage+" 倍。\n"+
      "通过硬性风控后会向真实交易所派单。"))return;
    set(true);
    try{
      const result=await get<{canTrade?:boolean;oneWay?:boolean}>("live",probe?{action:"probe",pool:item.pool}:
        {action:"save",pool:item.pool,limits:data,enabled,confirmed:enabled,revision:item.revision});
      if(probe)show(result.canTrade?"合约交易权限已确认 · "+(result.oneWay?"单向持仓":"未确认单向持仓"):"未确认合约交易权限");
      else {show("已保存");refresh();}
    }catch(e){fail(e instanceof Error?e.message:"未能确认");}
    finally{set(false);}
  }
  const fields=[["perOrder","单笔名义金额 · USD"],["perDay","每日名义金额 · USD"],["orders","每日下单笔数"],["leverage","最高杠杆 · 倍"]] as const;
  return <div className="tx-live">
    <div className="tx-line"><h3><ShieldCheck/>资金池实盘授权</h3><small>{item.pool.slice(0,8)}</small></div>
    <Allowance item={item}/>
    {!item.supported?<p>未绑定支持的真实资金连接，仅可观察。</p>:<>
      <div className="tx-line"><button type="button" disabled={busy} onClick={()=>void send(true)}><Activity/>探测实盘交易权限</button>
        {probeOnly?<a href="#settings?section=risk">设置风控与授权</a>:item.enabled && <PauseLive pool={item.pool}/>}</div>
      {!probeOnly && <form onSubmit={e=>{e.preventDefault();void send(false);}}>
        <div className="om-grid">{fields.map(([key,label])=><label key={key}>{label}
          <input type="number" required min={key==="orders"||key==="leverage"?1:0.01} max={key==="leverage"?100:undefined}
            step={key==="orders"||key==="leverage"?1:"any"} value={data[key]??""}
            onChange={e=>change({...data,[key]:e.target.value?Number(e.target.value):undefined})}/></label>)}</div>
        <small>仅币安单向 USDT 永续。按账户和授权上限的较小值核算，不改交易所杠杆。按派单名义金额预占额度，保护单不占调仓笔数。</small>
        <div className="tx-line"><label className="tx-toggle"><input type="checkbox" checked={enabled}
          onChange={e=>toggle(e.target.checked)}/>授权持续委托自动实盘</label>
          <button type="submit" className="om-primary" disabled={busy}>{busy?"核对中…":enabled?"确认并保存实盘授权":"保存限额 · 观察模式"}</button></div>
      </form>}
    </>}
    {item.updated>0 && <small>最近更新 {stamp(item.updated)} · 第 {item.revision} 版</small>}
    {message && <p role="status">{message}</p>}{error && <p className="om-alert" role="alert">{error}</p>}
  </div>;
}

export function PoolAccess({account,probeOnly=false}:{account?:number;probeOnly?:boolean}){
  const {items,error}=useLive();
  const pool=items?.find(p=>p.accounts.includes(account!));
  return pool?<Access key={pool.pool+":"+pool.revision} item={pool} probeOnly={probeOnly}/>:
    <p role="status">{error??(!items?"读取资金池…":"请先绑定真实资金账户，当前仅可观察。")}</p>;
}

export const executionLabels={OBSERVATION:"未获授权，观察",REJECTED:"已拒单",EXECUTED:"已成交",PARTIAL:"未全部成交",
  TRIPPED:"紧急熔断",PENDING:"核对中",STOPPED:"止损成交",RECONCILED:"对账更新"};
export function ExecutionRows({result}:{result:Execution}){
  return <section className="tx-executions">
    <strong>{executionLabels[result.status]}</strong> {result.reason && (executionReasons[result.reason]??result.reason)}
    {result.orders.map(o=><div key={o.client} className="om-mini"><b>{o.symbol} · {o.reduce?"减仓 / 保护":"开仓 / 加仓"} · {o.state}</b>
      <span>{o.order?"订单 "+o.order:"意图 "+o.client} · 目标数量 {o.requested??"—"} · 成交 {o.quantity??"—"} · 均价 {o.average??"—"}</span>
      <span>手续费 {o.fees?Object.entries(o.fees).map(([asset,n])=>n+" "+asset).join(" / "):o.feePending?"待对账":"—"} · 止损 {o.stop??"—"} · 保护单 {o.stopOrder??"—"}</span>
      {o.stopFill && <span>止损成交 {o.stopFill.order} · {o.stopFill.quantity} @ {o.stopFill.average} · 手续费 {JSON.stringify(o.stopFill.fees)}</span>}
    </div>)}
  </section>;
}
