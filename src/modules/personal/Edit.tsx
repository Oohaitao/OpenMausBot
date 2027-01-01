import { useEffect, useState } from "react";
import { Check, Plus, X } from "lucide-react";
import type { Catalog, Desk, Domain, Mandate, MarketContext, Profile, Source, Summary } from "../../../shared/agency";
import { findReadOnlyRestriction, investmentDestination, liveReadOnlyConflicts, observationMandate, revisionPolicy, restrictionSince, restrictionText, withoutObservationClauses, sources, styles, effectiveStyle, styleNames, type InvestmentStyle } from "../../../shared/agency";
import { assetKey, listedProducts } from "../../../shared/investment-scope";
import type { ModelSelection } from "../../../shared/wire";
import { get, labels, PageList } from "./common";
import { useLive } from "./LiveControls";

import { assetName, poolName, productName, TradeList } from "./Universe";

const investmentAgent=(desk:Desk)=>desk.defaults?.agent??desk.agents.find(a=>a.name==="投资负责人")?.id??"";
export const newScope=(pool:string):MarketContext=>({pool,products:[],interval:900,lookback:120,include:sources.filter(s=>s!=="strategies"),required:[]});
const localDate=(value?:number)=>value?new Date(value+8*3600000).toISOString().slice(0,16):"";
const parseDate=(v:string)=>v?Date.parse(v+":00+08:00"):undefined;
const format=(v?:number|null)=>v==null?"":v;
const number=(v:string)=>v===""?undefined:Number(v);
export function Model({items,value,set,label,empty}:{items:Desk["models"];value?:ModelSelection;set:(v?:ModelSelection)=>void;label:string;empty:string}) {
  const idx=value?items.findIndex(i=>i.instanceId===value.instanceId && i.model===value.model):-1;
  return <label>{label}<select value={idx} onChange={e=>set(items[Number(e.currentTarget.value)])}><option value={-1}>{empty}</option>
    {items.map((x,i)=><option key={i} value={i}>{x.provider && x.provider+" · "}{x.model}</option>)}</select></label>;
}
function Collaborators({desk}:{desk:Desk}) {
  const team=desk.collaborators;
  if(!team?.length)return null;
  const available=team.filter(a=>a.canDelegate).length;
  return <details>
    <summary>按需协作 · {available} / {team.length} 人可委派</summary>
    <p>单次观察与持续跟踪都可按需协作或使用 CLI。单次观察只回答当次问题，不新增监控。</p>
    {team.map(a=><div key={a.id} className="tx-line tx-costs">
      <a href={a.thread?"/agents?"+new URLSearchParams({thread:a.thread,bot:a.id}):"/agents"}
        target="_blank" rel="noopener noreferrer">{a.name}</a>
      <small>{a.selectedModel??"未配置模型"} · {a.canDelegate?"可委派":"当前无法委派"}</small>
    </div>)}
    {available<team.length && <small>点击名字可打开原会话，核对模型选择或暂停状态。保存交易配置不会改动协作者。</small>}
  </details>;
}

export function Defaults({desk,busy,save}:{desk:Desk;busy:boolean;save:(v:object)=>Promise<void>}) {
  const [original]=useState(desk.defaults);
  const [agent,setAgent]=useState(investmentAgent(desk));
  const [style,setStyle]=useState<InvestmentStyle>(effectiveStyle(undefined,original?.style));
  const [model,setModel]=useState(original?.model);
  const [tradeList,setList]=useState(original?.tradeList??[]);
  const tradeListRevision=original?.tradeListRevision??0;
  const changed=JSON.stringify(tradeList)!==JSON.stringify(original?.tradeList??[]);
  const owner=desk.agents.find(a=>a.id===agent);
  const sameModel=(a?:ModelSelection,b?:ModelSelection)=>Boolean(a && b && a.instanceId===b.instanceId && a.model===b.model);
  const lockedDiffers=Boolean(model && owner?.model && !sameModel(model,owner.model));
  const needsApi=!model && !owner?.model;
  if(desk.settingsError)return <p role="alert">交易配置读取失败，暂不修改。{desk.settingsError}</p>;
  return <form onSubmit={e=>{
    e.preventDefault();
    void save({agent,model,style,tradeListRevision,...(changed?{tradeList}:{})});
  }}>
    <TradeList ids={tradeList} saved={original?.tradeList??[]} change={setList}/>
    <details className="tx-options" open={needsApi || !agent || Boolean(model)}>
    <summary>投资偏好与负责人 · {styleNames[style]} · {owner?.name??"未配置"} · {model?"交易配置独立锁定模型":"沿用负责人默认模型"}</summary>
    <label>默认投资风格<select value={style} onChange={e=>setStyle(e.target.value as InvestmentStyle)}>
      {styles.map(s=><option key={s} value={s}>{styleNames[s]}</option>)}</select></label>
    <label>投资负责人<select required value={agent} onChange={e=>setAgent(e.target.value)}>
      {!agent && <option value="">未配置投资负责人</option>}
      {desk.agents.map(a=><option value={a.id} key={a.id}>{a.name}</option>)}</select></label>
    <Model items={desk.models} value={model} set={setModel} label="负责人推理 API"
      empty={owner?.model?"沿用负责人默认模型 · "+owner.model.model:"沿用负责人默认模型"}/>
    {needsApi?<p role="alert">负责人当前选择的 {owner?.selectedModel??"模型"} 暂不能用于投资推理，请选择上方可用的推理 API。</p>:
      model?<p className={lockedDiffers?"om-alert":""}>当前生效：<strong>交易配置独立锁定模型</strong>（{model.model}），聊天页切换负责人默认模型不会覆盖此项。
        {lockedDiffers && <>负责人聊天默认模型为 {owner?.model?.model}。</>}选择「沿用负责人默认模型」并保存即可同步跟随聊天页切换；开发任务独立使用 CLI。</p>:
        <p>当前生效：<strong>沿用负责人默认模型</strong>（{owner?.model?.model}），聊天页切换负责人模型后下一次委托推理将同步生效；开发任务独立使用 CLI。</p>}
    <Collaborators desk={desk}/>
    </details>
    <button className="om-primary" disabled={!agent || busy || needsApi}><Check/>{busy?"正在保存…":"保存交易配置"}</button>

  </form>;
}

function Context({data,update,locked,ids,once}:{once:boolean;ids:string[];data:MarketContext;update:(c:MarketContext)=>void;locked:boolean}) {
  const [catalog,set]=useState<Catalog>();
  const [search,find]=useState("");
  const [error,problem]=useState("");
  useEffect(()=>{void get<Catalog>("catalog").then(set).catch(()=>problem("未能读取交易账户和产品目录，请稍后重试。"));},[]);
  const patch=(v:Partial<MarketContext>)=>update({...data,...v});
  const pool=catalog?.pools.find(p=>p.id===data.pool);
  const available=catalog && pool && ids.length?listedProducts(catalog,pool,ids):catalog?.products??[];
  const matches=available.filter(p=>pool?.markets.includes(p.market) &&
    (p.symbol+" "+p.venue+" "+p.kind).toLowerCase().includes(search.toLowerCase()) && !data.products.includes(p.id))??[];
  const choices=pool?matches:[];
  const assets=[...new Set(available.filter(p=>pool?.markets.includes(p.market)).map(assetKey).filter(Boolean))];
  function inclusion(source:Source,how:string) {
    const include=data.include.filter(i=>i!==source), required=data.required.filter(i=>i!==source);
    if(how!=="no")include.push(source);
    if(how==="must")required.push(source);
    patch({include,required});
  }
  return <fieldset><legend>资金与巡查范围</legend>
    {error && <p role="alert">{error}</p>}
    <label>交易账户<select required value={data.pool} disabled={locked} onChange={e=>patch({pool:e.target.value,products:[]})}>
      <option value="">选择交易账户</option>{catalog?.pools.map(p=><option key={p.id} value={p.id}>{poolName(p)}</option>)}</select></label>
    {pool && <>
      <p>{data.products.length?"已指定范围，移除全部后跟随交易配置。":
        ids.length?(available.length?"跟随交易名单 · "+assets.length+" 个标的（"+assets.map(assetName).join("、")+"） · "+available.length+" 个交易所产品。":"交易名单在本交易账户没有可用产品，请调整名单或切换交易账户。"):
          "自主选题 · 无需手选产品。"}</p>
      <div className="om-picks">{data.products.map(id=>{
        const p=catalog?.products.find(item=>item.id===id);
        return <button type="button" key={id} onClick={()=>patch({products:data.products.filter(s=>s!==id)})}>{p?productName(p):id}<X/></button>;
      })}</div>
      <details open={once || data.products.length>0 || !!ids.length}>
        <summary>{once?"本次限定产品":"指定跟踪产品"} · {choices.length} 个产品可选</summary>
        <label>搜索产品<input type="search" value={search} placeholder="输入标的或交易场所" onChange={e=>find(e.target.value)}/></label>
        <div className="om-options"><PageList key={search} items={choices} size={4}
          render={p=><button type="button" key={p.id} onClick={()=>patch({products:[...data.products,p.id]})}>
            <Plus/>{productName(p)}</button>}/></div>
      </details>
    </>}
    <label>常规巡查周期<select value={data.interval} onChange={e=>patch({interval:Number(e.target.value)})}>
      {[60,180,300,900,3600,14400,86400].map(s=><option key={s} value={s}>{s<3600?s/60+" 分钟":s/3600+" 小时"}</option>)}</select></label>
    <details><summary>取数限制与成本 · 默认由负责人按需选用</summary>
      <p>常规周期不限制研究窗口。信号池命中可提前唤醒，排除信号后停用这类唤醒。</p>
      <label>初始回看根数<input required type="number" min={1} max={2000} value={data.lookback||""} onChange={e=>patch({lookback:Number(e.target.value)})}/></label>
    <div className="om-grid">{sources.filter(s=>s!=="strategies").map(s=><label key={s}>{labels[s]}<select value={data.required.includes(s)?"must":data.include.includes(s)?"ask":"no"}
      onChange={e=>inclusion(s,e.target.value)}><option value="ask">允许按需使用</option><option value="must">必须查看</option><option value="no">排除</option></select></label>)}</div>
    <div className="om-grid"><label>单边费率 · 基点<input type="number" min="0" step="any" value={format(data.feeBps)}
      placeholder="未知" onChange={e=>patch({feeBps:number(e.target.value)})}/></label>
      <label>单边滑点 · 基点<input type="number" min="0" step="any" placeholder="未知" value={format(data.slippageBps)}
        onChange={e=>patch({slippageBps:number(e.target.value)})}/></label></div>
    <p>1 基点为 0.01%。缺少成本时不估算净收益。资金和必要风险事实始终核对。</p>
    </details>
  </fieldset>;
}

export function Edit({desk,m,once,save,busy,draft}:{draft?:{goal?:string;domain?:Domain;market?:MarketContext;existing?:Summary;evidenceProducts?:string[];evidenceTitle?:string};desk:Desk;m?:Mandate;once?:boolean;busy:boolean;
  save:(data:{profile:Profile;domain:Domain;once:boolean;override?:ModelSelection;text:string;version?:number;useAccount?:boolean})=>Promise<void>}) {
  const [initial]=useState(()=>m?.revisions.at(-1)??draft?.existing?.current);
  const prev=initial?.profile;
  const [beforeRemoval,restoreText]=useState<string>();
  const useAccount=beforeRemoval!==undefined;
  const stale=!!m && !once && initial?.version!==m.revisions.at(-1)?.version;
  const evidence=draft?.evidenceProducts?.length;
  const owner=investmentAgent(desk);
  const channels=desk.channels.filter(c=>investmentDestination(desk.channels,owner,c)===c);
  const [profile,set]=useState<Profile>(()=>prev?{...prev,delivery:investmentDestination(desk.channels,prev.agent,prev.delivery)}:{
    agent:owner,goal:draft?.goal??"",constraints:"",timezone:"Asia/Singapore",memory:true,
    delivery:channels.find(c=>c.investmentAgent===owner),
  });
  const [single,setSingle]=useState(!!once);
  const [text,note]=useState(once?draft?.goal??"":"");
  const [override,select]=useState<ModelSelection>();
  const [market,update]=useState<MarketContext>(draft?.market??prev?.market??newScope(""));
  const patch=(v:Partial<Profile>)=>set({...profile,...v});
  const agent=desk.agents.find(a=>a.id===profile.agent);
  const live=useLive();
  const grant=live.items?.find(p=>p.pool===market.pool);
  const liveEnabled=grant?.enabled;
  const policy=revisionPolicy(prev,profile,useAccount);
  const readOnlyConflicts=single?[]:liveReadOnlyConflicts({...profile,executionPolicy:policy});
  const retained=!!prev && observationMandate(prev);
  const trimmed=withoutObservationClauses(profile.constraints);
  const allowRemoval=!restrictionText({...profile,constraints:trimmed});
  const hasConstraintConflict=Boolean(!once && findReadOnlyRestriction(profile.constraints) && (liveEnabled || readOnlyConflicts.length>0));
  const assessment=grant?.account_id?<p>执行账户 · 币安 U 本位 #{grant.account_id}</p>:<>
        <label>风险核算范围<select value={profile.assessmentScope??"ACCOUNT"}
          onChange={e=>patch({assessmentScope:e.target.value as Profile["assessmentScope"]})}>
          <option value="ACCOUNT">跟随账户授权范围</option>
          <option value="BINANCE_UM">仅测算币安 U 本位合约</option>
        </select></label>
        {profile.assessmentScope==="BINANCE_UM" && <small>仅供局部观察。现货及币本位风险不计为零，涉及全账户总敞口时请选择全账户。</small>}
  </>;
  const lockedModel=profile.agent===desk.defaults?.agent?desk.defaults?.model:undefined;
  const agentModel=agent?.model;
  const personal=lockedModel ?? agentModel;
  const modelSource=override?"本次临时覆盖":lockedModel?"交易配置独立锁定模型":agentModel?"沿用负责人默认模型":"未配置推理 API";
  const lockedDiffers=Boolean(lockedModel && agentModel && (lockedModel.instanceId!==agentModel.instanceId || lockedModel.model!==agentModel.model));
  const index=channels.findIndex(c=>c.account===profile.delivery?.account && c.chat===profile.delivery.chat && c.topic===profile.delivery.topic);
  return <form onSubmit={e=>{
    e.preventDefault();
    if(stale)return;
    void save({profile:{...profile,goal:profile.goal.trim(),market,due:single?undefined:profile.due},domain:"investment",once:single,override,text:text.trim(),
      ...(m && !once?{version:initial?.version,useAccount:useAccount && policy==="account"}:{})});
  }}>
    {desk.settingsError && <p role="alert">交易配置暂不可读。{desk.settingsError}</p>}
    {once?<><label>{evidence?"与当前课题有什么关联？":"这次想核实什么？"}<textarea required autoFocus rows={3} value={text} onChange={e=>note(e.target.value)}/></label>
      <p>{evidence?"仅补查 "+draft?.evidenceTitle+" 的关联证据，使用原目标资产和同一截止时间。不扩大交易名单。":
        "只调整本次的品种、周期和数据范围，后续观察沿用原委托。"}</p></>:
      <label>你的投资目标<textarea required rows={3} autoFocus value={profile.goal} onChange={e=>patch({goal:e.target.value})}
        placeholder="写下想达成的目标、关心的问题或需要核实的风险"/></label>}
    {!once && <label>委托投资风格<select value={profile.style??""} onChange={e=>patch({style:e.target.value as InvestmentStyle||undefined})}>
      <option value="">沿用交易配置 · {styleNames[effectiveStyle(undefined,desk.defaults?.style)]}</option>
      {styles.map(s=><option key={s} value={s}>{styleNames[s]}</option>)}</select></label>}
    {once && !evidence && assessment}
    {!m && !once && <label>观察方式<select value={single?"once":"ongoing"} onChange={e=>setSingle(e.target.value==="once")}>
      <option value="ongoing">持续跟踪</option><option value="once">单次观察</option>
    </select></label>}
    {single && <small>可按需使用 CLI、协作者与研究技能。完成后不会新增监控或改变原有跟踪。</small>}
    <details open={!personal || lockedDiffers}><summary>{agent?.name??"未配置投资负责人"} · {override?.model??personal?.model??"请选择推理 API"} · {modelSource}</summary>
      <Model label="仅本次使用的推理 API" value={override} set={select} items={desk.models}
        empty={personal?(lockedModel?"沿用交易配置锁定 · ":"沿用负责人默认 · ")+personal.model:"请选择 API 模型"}/>
      {!override && lockedModel && <p className={lockedDiffers?"om-alert":""}>当前生效：<strong>交易配置独立锁定模型</strong>（{lockedModel.model}）。
        {lockedDiffers && <>与聊天页负责人默认模型（{agentModel?.model}）不同。</>}如需跟随聊天页切换，请在「交易配置」中改为「沿用负责人默认模型」。</p>}
      {!override && !lockedModel && agentModel && <p>当前生效：<strong>沿用负责人默认模型</strong>（{agentModel.model}），聊天页切换负责人模型后会同步生效。</p>}
      {!personal && !override && <p>尚未选择推理 API。可指定本次模型，或在交易配置中选择。</p>}
    </details>
    {!evidence && <details open><summary>交易账户、市场上下文与成本</summary>
      <Context ids={desk.defaults?.tradeList??[]} data={market} update={update} locked={!!m || !!draft?.existing} once={single}/>
    </details>}
    {!once && <>
      <details open={!!profile.reserve || !!profile.reserveUsd || !!profile.constraints || hasConstraintConflict}><summary>现金底线和其他约束<Chevron/></summary>
        {assessment}
        <label>其他约束<textarea rows={2} value={profile.constraints} onChange={e=>patch({constraints:e.target.value})}/></label>

        <div className="om-grid"><label>占权益比例 · %<input type="number" min={0} max={100} step="any"
          value={profile.reserve==null?"":Number((profile.reserve*100).toFixed(6))}
          onChange={e=>patch({reserve:e.target.value===""?undefined:Number(e.target.value)/100})}/></label>
          <label>金额 · USD<input type="number" min={0} step="any" value={format(profile.reserveUsd)}
            onChange={e=>patch({reserveUsd:number(e.target.value)})}/></label></div>
        <label>生效至 · 新加坡时间<input type="datetime-local" value={localDate(profile.reserveUntil)} onChange={e=>patch({reserveUntil:parseDate(e.target.value)})}/></label>
        <p>两个下限同时填写时取高值。只调整约束，不授权卖出。</p></details>
      <details><summary>时间、通知和记忆<Chevron/></summary>
        <p>以下时间均为新加坡时间。</p>
        {([["due","最迟检查"],["until","委托结束"],["quietUntil","普通提醒延至"]] as const).filter(([k])=>!single || k!=="due").map(([k,label])=>
          <label key={k}>{label}<input type="datetime-local" value={localDate(profile[k])} onChange={e=>patch({[k]:parseDate(e.target.value)})}/></label>)}
        {profile.delivery && index<0 && <p role="alert">原 Telegram 目标当前不可用。请选择其他会话，或切换为仅 Web 查看。</p>}
        <label>接收简报<select value={profile.delivery && index<0?-2:index} onChange={e=>patch({delivery:channels[Number(e.target.value)]})}>
          {profile.delivery && index<0 && <option value={-2} disabled>原会话不可用</option>}
          <option value={-1}>仅 Web 查看</option>{channels.map((c,i)=><option key={i} value={i}>{c.title}</option>)}</select></label>
        <label className="om-check"><input type="checkbox" checked={profile.memory} onChange={e=>patch({memory:e.target.checked})}/>
          延续负责人的个人记忆、本人纠正、复盘经验和研究技能</label>
      </details>
    </>}
    {m && !once && <label>修订原因<textarea rows={2} value={text} onChange={e=>note(e.target.value)}/></label>}
    {stale && <p className="om-alert" role="alert">委托已从第 {initial?.version} 版更新，请关闭后重新打开。当前草稿不会覆盖新版本。</p>}
    {!single && <div role="status" className={readOnlyConflicts.length?"om-alert":"tx-costs"}>
      <strong>{policy==="observe"?"仅观察，不下单":!grant?"账户状态待核实":liveEnabled?"按账户仓位与止损边界执行":"账户未开启实盘，仅观察"}</strong>
      {readOnlyConflicts.map((line,i)=><p key={i}>{m && retained?"自第 "+restrictionSince(m.revisions)+" 版起 · ":""}{line}</p>)}
      {retained && !useAccount && (allowRemoval?<button type="button" disabled={busy || stale} onClick={()=>{
        restoreText(profile.constraints);patch({constraints:trimmed});
      }}>移除观察限制，按账户边界执行</button>:<p>请核对目标和约束中的限制。带条件的内容需自行修订。</p>)}
      {beforeRemoval!==undefined && <><p>保存后仅影响新工作。{grant && !liveEnabled?"现有账户开关保持关闭。":"账户允许且通过硬风控的正式提案可真实下单。"}其他约束以输入框内容为准。</p>
        <button type="button" onClick={()=>{if(profile.constraints===withoutObservationClauses(beforeRemoval))patch({constraints:beforeRemoval});restoreText(undefined);}}>保留仅观察模式</button></>}
    </div>}
    <button className="om-primary" disabled={stale || busy || !!desk.settingsError || !profile.agent || !market.pool || (!override && !personal) || !(once?text:profile.goal).trim()}>
      <Check/>{busy?"正在保存…":once?evidence?"按原截止补查":"仅核实这次问题":m?m.status==="paused"?"保存并保持暂停":"保存新版本并重新判断":single?"开始单次观察":"交给负责人"}</button>
  </form>;
}
function Chevron(){return <span aria-hidden="true">＋</span>;}
