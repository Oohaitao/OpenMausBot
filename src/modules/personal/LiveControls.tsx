import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Activity, CirclePause } from "lucide-react";
import { executionReasons, type LivePool, type Execution } from "../../../shared/agency";
import {get} from "./common";

type Controls={items?:LivePool[]; refresh:()=>void; error?:string};
const Live=createContext<Controls>({refresh:()=>{}});
export const useLive=()=>useContext(Live);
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
      <CirclePause aria-hidden="true"/>{busy?"暂停中…":pool?"暂停本池实盘":"暂停实盘"}</button>
    {message && !active && <small role="status">{message}</small>}
    {message.includes("未确认") && active && <small role="alert">{message}</small>}
  </div>;
}

export function LiveMode({item,restriction}:{item:LivePool;restriction?:string}){
  const {refresh}=useLive();
  const [busy,setBusy]=useState(false),[error,fail]=useState(""),[warnings,setWarnings]=useState<string[]>([]);
  async function enable(){
    const accounts=item.accounts.map(id=>"#"+id).join("、");
    if(!window.confirm("为账户 "+accounts+" 所属资金开启实盘？\n"+(restriction??"仅持续委托可以按当前账户仓位与止损边界向交易所真实下单。")))return;
    setBusy(true);fail("");setWarnings([]);
    try{
      const result=await get<{warnings?:string[]}>("live",{action:"save",pool:item.pool,enabled:true,confirmed:true,revision:item.revision});
      if(result?.warnings?.length)setWarnings(result.warnings);
    }catch(e){fail(e instanceof Error?e.message:"未能确认实盘状态");}
    finally{setBusy(false);refresh();}
  }
  return <div className="tx-mode">
    <strong>{item.enabled?"账户实盘已开":"账户实盘已关"}</strong>
    {item.enabled?<PauseLive pool={item.pool}/>:item.supported?
      <button type="button" disabled={busy} onClick={()=>void enable()}>{busy?"核对交易权限…":"开启实盘"}</button>:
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
      const result=await get<{canTrade:boolean;oneWay:boolean}>("live",{action:"probe",pool});
      show(result.canTrade?"合约交易权限已确认 · "+(result.oneWay?"单向持仓":"未确认单向持仓"):"未确认合约交易权限");
    }catch(e){show(e instanceof Error?e.message:"未能核对交易权限");}
    finally{setBusy(false);}
  }
  return <div className="om-actions">
    <button type="button" disabled={busy} onClick={()=>void probe(item.pool)}><Activity aria-hidden="true"/>{busy?"探测中…":"探测实盘交易权限"}</button>
    <small role="status">{message}</small>
  </div>;
}

export const executionLabels={OBSERVATION:"观察，未派单",REJECTED:"执行核验未通过",EXECUTED:"已成交",PARTIAL:"未全部成交",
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
