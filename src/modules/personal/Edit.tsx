import { useEffect, useState } from "react";
import { Check, Plus, X } from "lucide-react";
import type { Catalog, Desk, Domain, Mandate, MarketContext, Profile, Source, Summary } from "../../../shared/agency";
import { sources } from "../../../shared/agency";
import type { ModelSelection } from "../../../shared/wire";
import { get, kind, labels } from "./common";

const localDate=(value?:number)=>value?new Date(value+8*3600000).toISOString().slice(0,16):"";
const parseDate=(v:string)=>v?Date.parse(v+":00+08:00"):undefined;
const format=(v?:number|null)=>v==null?"":v;
const number=(v:string)=>v===""?undefined:Number(v);
export function Model({items,value,set,label,empty}:{items:ModelSelection[];value?:ModelSelection;set:(v?:ModelSelection)=>void;label:string;empty:string}) {
  const idx=items.findIndex(i=>i.instanceId===value?.instanceId && i.model===value.model);
  return <label>{label}<select value={idx} onChange={e=>set(items[Number(e.currentTarget.value)])}><option value={-1}>{empty}</option>
    {items.map((x,i)=><option key={i} value={i}>{x.model}</option>)}</select></label>;
}
export function Defaults({desk,save}:{desk:Desk;save:(v:object)=>Promise<void>}) {
  const [agent,setAgent]=useState(desk.defaults?.agent??desk.agents[0]?.id);
  const [model,setModel]=useState(desk.defaults?.model);
  const [reviewer,setReview]=useState(desk.defaults?.reviewer);
  return <form onSubmit={e=>{e.preventDefault();void save({agent,model,reviewer});}}>
    <label>投资负责人<select value={agent} onChange={e=>setAgent(e.target.value)}>{desk.agents.map(a=><option value={a.id} key={a.id}>{a.name}</option>)}</select></label>
    <Model items={desk.models} value={model} set={setModel} label="新委托推理服务" empty="沿用负责人选择"/>
    <p>在此选择投资推理 API。执行工具和其他智能体的模型设置保持独立。</p>
    <Model items={desk.models} value={reviewer} set={setReview} label="独立复核服务" empty="同一服务，独立上下文"/>
    <button className="om-primary"><Check/>保存</button>
  </form>;
}

function Context({data,update,locked}:{data:MarketContext;update:(c:MarketContext)=>void;locked:boolean}) {
  const [catalog,set]=useState<Catalog>();
  const [search,find]=useState("");
  const [error,problem]=useState("");
  useEffect(()=>{void get<Catalog>("catalog").then(set).catch(()=>problem("投资账户暂不可用，仍可交办其他事项。"));},[]);
  const patch=(v:Partial<MarketContext>)=>update({...data,...v});
  const pool=catalog?.pools.find(p=>p.id===data.pool);
  const choices=catalog?.products.filter(p=>pool?.markets.includes(p.market) &&
    (p.symbol+" "+p.venue+" "+p.kind).toLowerCase().includes(search.toLowerCase()) && !data.products.includes(p.id))??[];
  function inclusion(source:Source,how:string) {
    const include=data.include.filter(i=>i!==source), required=data.required.filter(i=>i!==source);
    if(how!=="no")include.push(source);
    if(how==="must")required.push(source);
    patch({include,required});
  }
  return <fieldset><legend>市场上下文</legend>
    {error && <p role="alert">{error}</p>}
    <label>资金池<select required value={data.pool} disabled={locked} onChange={e=>patch({pool:e.target.value,products:[]})}>
      <option value="">选择要观察的资金</option>{catalog?.pools.map(p=><option key={p.id} value={p.id}>
        {p.markets.map(kind).join("、")} · {p.bound?p.venue+" 只读":"未绑定资金"} · {p.id.slice(0,6)}</option>)}</select></label>
    {pool && <>
      <div className="om-picks">{data.products.map(id=>{
        const p=catalog?.products.find(item=>item.id===id);
        return <button type="button" key={id} onClick={()=>patch({products:data.products.filter(s=>s!==id)})}>{p?p.venue+" · "+p.symbol+" · "+kind(p.kind):id}<X/></button>;
      })}</div>
      <label>查找产品 · {choices.length} 项可选<input type="search" value={search} placeholder="输入标的或交易场所" onChange={e=>find(e.target.value)}/></label>
      <div className="om-options">{choices.slice(0,5).map(p=><button type="button" key={p.id} onClick={()=>patch({products:[...data.products,p.id]})}>
        <Plus/>{p.symbol} · {p.venue} · {kind(p.kind)}</button>)}</div>
    </>}
    <div className="om-grid"><label>周期<select value={data.interval} onChange={e=>patch({interval:Number(e.target.value)})}>
      {[60,180,300,900,3600,14400,86400].map(s=><option key={s} value={s}>{s<3600?s/60+" 分钟":s/3600+" 小时"}</option>)}</select></label>
      <label>回看根数<input required type="number" min={1} max={2000} value={data.lookback||""} onChange={e=>patch({lookback:Number(e.target.value)})}/></label></div>
    <div className="om-grid">{sources.map(s=><label key={s}>{labels[s]}<select value={data.required.includes(s)?"must":data.include.includes(s)?"ask":"no"}
      onChange={e=>inclusion(s,e.target.value)}><option value="ask">允许按需使用</option><option value="must">必须查看</option><option value="no">排除</option></select></label>)}</div>
    <div className="om-grid"><label>单边费率 · 基点<input type="number" min="0" step="any" value={format(data.feeBps)}
      placeholder="未知" onChange={e=>patch({feeBps:number(e.target.value)})}/></label>
      <label>单边滑点 · 基点<input type="number" min="0" step="any" placeholder="未知" value={format(data.slippageBps)}
        onChange={e=>patch({slippageBps:number(e.target.value)})}/></label></div>
    <p>1 基点为 0.01%。缺少成本时不估算净收益。资金和必要风险事实始终核对。</p>
  </fieldset>;
}

export function Edit({desk,m,once,save,busy,draft}:{draft?:{goal?:string;domain?:Domain;market?:MarketContext;existing?:Summary};desk:Desk;m?:Mandate;once?:boolean;busy:boolean;
  save:(data:{profile:Profile;domain:Domain;override?:ModelSelection;text:string})=>Promise<void>}) {
  const prev=m?.revisions.at(-1)?.profile??draft?.existing?.current.profile;
  const [domain]=useState<Domain>(m?.domain??draft?.domain??"life");
  const [profile,set]=useState<Profile>(prev??{agent:desk.defaults?.agent??desk.agents[0]?.id,goal:draft?.goal??"",constraints:"",timezone:"Asia/Singapore",memory:false});
  const [text,note]=useState(once?draft?.goal??"":"");
  const [override,select]=useState<ModelSelection>();
  const [market,update]=useState<MarketContext>(draft?.market??prev?.market??{pool:"",products:[],interval:3600,lookback:120,include:[...sources],required:["bars"]});
  const patch=(v:Partial<Profile>)=>set({...profile,...v});
  const agent=desk.agents.find(a=>a.id===profile.agent);
  const personal=(profile.agent===desk.defaults?.agent?desk.defaults?.model:undefined) ?? agent?.model;
  const index=desk.channels.findIndex(c=>c.account===profile.delivery?.account && c.chat===profile.delivery.chat && c.topic===profile.delivery.topic);
  const household=domain==="life" || domain==="investment";
  return <form onSubmit={e=>{
    e.preventDefault();
    void save({profile:{...profile,market:domain==="investment"?market:undefined,sharedWith:domain==="life"?profile.sharedWith:undefined,
      reserve:household?profile.reserve:undefined,reserveUsd:household?profile.reserveUsd:undefined},domain,override,text});
  }}>
    {once && <><label>这次想核实什么<textarea required rows={3} value={text} onChange={e=>note(e.target.value)}/></label>
      <p>仅本次复核使用下面的品种、周期和数据范围。后续观察沿用原委托，费用和资金约束仍可追溯。</p></>}
    {!once && <>
      <label>希望完成什么<textarea required rows={3} autoFocus value={profile.goal} onChange={e=>patch({goal:e.target.value})}
        placeholder={domain==="investment"?"写下目标、关心的问题或需要复核的风险":"用平时说话的方式交代就好"}/></label>
      <details><summary>负责人 · {agent?.name}</summary><label>由谁跟进<select value={profile.agent} onChange={e=>patch({agent:e.target.value})}>
        {desk.agents.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select></label></details>
    </>}
    <details open={!personal}><summary>本次推理 · {override?.model??personal?.model??"请选择服务"}</summary>
    <Model label="仅本次推理" value={override} set={select} items={desk.models}
      empty={personal?"沿用 "+personal.model:"请选择 API 模型"}/>
    {!personal && !override && <p>该负责人尚未选择推理 API。可指定本次模型，或在个人设置选择长期使用的服务。</p>}
    </details>
    {domain==="investment" && <Context data={market} update={update} locked={!!m || !!draft?.existing}/>}
    {!once && <>
      <label>约束和期望的成果<textarea rows={2} value={profile.constraints} onChange={e=>patch({constraints:e.target.value})}/></label>
      {domain==="life" && <label>把预留要求告知<select value={profile.sharedWith??""} onChange={e=>patch({sharedWith:e.target.value||undefined})}>
        <option value="">仅本事项</option>{desk.mandates.filter(x=>x.domain==="investment" && x.status==="active").map(x=>
          <option key={x.id} value={x.id}>{x.current.profile.goal.slice(0,44)}</option>)}</select></label>}
      {household && <details open={!!profile.reserve || !!profile.reserveUsd}><summary>最低现金预留<Chevron/></summary>
        <div className="om-grid"><label>占权益比例 · %<input type="number" min={0} max={100} step="any"
          value={profile.reserve==null?"":Number((profile.reserve*100).toFixed(6))}
          onChange={e=>patch({reserve:e.target.value===""?undefined:Number(e.target.value)/100})}/></label>
          <label>金额 · USD<input type="number" min={0} step="any" value={format(profile.reserveUsd)}
            onChange={e=>patch({reserveUsd:number(e.target.value)})}/></label></div>
        <label>生效至 · 新加坡时间<input type="datetime-local" value={localDate(profile.reserveUntil)} onChange={e=>patch({reserveUntil:parseDate(e.target.value)})}/></label>
        <p>两个下限同时填写时取高值。只调整约束，不授权卖出。</p></details>}
      <details><summary>时间、通知和记忆<Chevron/></summary>
        <p>以下时间均为新加坡时间。</p>
        {([["due","最迟检查"],["until","委托结束"],["quietUntil","普通提醒延至"]] as const).map(([k,label])=>
          <label key={k}>{label}<input type="datetime-local" value={localDate(profile[k])} onChange={e=>patch({[k]:parseDate(e.target.value)})}/></label>)}
        {profile.delivery && index<0 && <p role="alert">原 Telegram 目标当前不可用。请选择其他会话，或切换为仅 Web 查看。</p>}
        <label>接收简报<select value={profile.delivery && index<0?-2:index} onChange={e=>patch({delivery:desk.channels[Number(e.target.value)]})}>
          {profile.delivery && index<0 && <option value={-2} disabled>原会话不可用</option>}
          <option value={-1}>仅 Web 查看</option>{desk.channels.map((c,i)=><option key={i} value={i}>{c.chat>0?"大总管私聊":c.title}</option>)}</select></label>
        <label className="om-check"><input type="checkbox" checked={profile.memory} onChange={e=>patch({memory:e.target.checked})}/>
          使用已核对的 GBrain 经验</label>
      </details>
    </>}
    {m && !once && <label>修订原因<textarea rows={2} value={text} onChange={e=>note(e.target.value)}/></label>}
    <button className="om-primary" disabled={busy || (!override && !personal) || (domain==="investment" && !market.products.length)}>
      <Check/>{busy?"正在保存…":once?"按本次范围复核":m?"保存新版本并重议":"交给负责人"}</button>
  </form>;
}
function Chevron(){return <span aria-hidden="true">＋</span>;}
