// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Desk, Mandate, Report, Summary } from "../../../shared/agency";
import { PersonalDesk } from "./PersonalDesk";
import { LiveProvider, PauseLive, useLive } from "./LiveControls";
import { Artifact, reportForWork } from "./common";

const api=vi.hoisted(()=>vi.fn());
vi.mock("../../state/api",async original=>({...await original<typeof import("../../state/api")>(),api}));
const id="00000000-0000-0000-0000-000000000001";
const change={version:2,at:1,profile:{goal:"委托范围",constraints:"",agent:"lead",memory:true}};
const first={id:"A",work:"original",revision:1,at:1,action:"wait",claim:"第一版判断",uses:[],next:{kind:"none"},
  execution:{status:"EXECUTED",orders:[]},
  executions:["STOPPED","TAKE_PROFIT","RECONCILED"].map((status,event)=>({event,at:event+1,result:{status,orders:[]}}))} as unknown as Report;
const latest={...first,id:"B",work:"latest",revision:2,claim:"新判断",executions:[],execution:{status:"REJECTED",orders:[]}} as Report;
const record={id,owner:1,domain:"investment",status:"active",updated:2,revisions:[{...change,version:1},change],
  views:[first,latest],work:[{id:"original",task:"历史工作",revision:1},{id:"child",revision:1,parent:"original"},
    {id:"latest",task:"最近工作",revision:2}],questions:[],receipts:[],studies:[],attachments:[],
  knowledge:[{id:"k",view:"B",text:"原版经验"}]} as unknown as Mandate;
const summary={id,domain:"investment",status:"active",updated:2,current:change,latest,questions:0,
  history:{access:"bound",results:"r",settings:"s"}} as unknown as Summary;
const desk={agents:[],channels:[],models:[],mandates:[summary]} as unknown as Desk;
const notices={items:[],checkedAt:Date.now(),reconciledAt:Date.now(),unresolved:0};
const auth={kind:"session",id:"current",scopes:["admin"],expiresAt:Date.now()+1000000};
const decisions={items:[{id:"A",mandate:id,version:1,claim:first.claim,status:"wait",at:1}],total:1,hasMore:false};
const base="/api/agency/";
const full=base+"mandates/"+id;
const data=(path:string):unknown=>{
  if(path==="/api/auth/session")return auth;
  if(path===base+"trading")return desk;
  if(path===full)return record;
  if(path===full+"/brief")return summary;
  if(path===full+"/timeline")return {mandate:id,revision:2,items:[],total:0};
  if(path===base+"live")return {items:[]};
  if(path===base+"live-notices")return notices;
  if(path===base+"records")return decisions;
  if(path===full+"/decisions/A")return {id,view:first,work:record.work,receipts:[]};
  throw Error(path);
};

let root:Root,host:HTMLDivElement;
beforeEach(()=>{
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  vi.useFakeTimers({toFake:["Date","setInterval","clearInterval","setTimeout","clearTimeout"]});
  api.mockReset().mockImplementation(async path=>data(path));
  host=document.createElement("div");
  document.body.append(host);
  root=createRoot(host);
});
afterEach(()=>{
  act(()=>root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function open(route:string){
  history.replaceState(null,"","#"+route);
  await act(async()=>root.render(createElement(PersonalDesk)));
}
const button=(label:string)=>Array.from(host.querySelectorAll("button")).find(el=>el.textContent===label)!;
const advance=async(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
async function visibility(hidden:boolean){
  vi.spyOn(document,"hidden","get").mockReturnValue(hidden);
  await act(async()=>{document.dispatchEvent(new Event("visibilitychange"));});
}

it("resolves the alert's original work, including an archived parent, after a newer decision",async()=>{
  expect(reportForWork(record,"child")).toBe(first);
  await open(id+"?tab=work&work=original");
  expect(host.textContent).toContain("止盈成交");
  expect(host.textContent).toContain("止损成交");
  expect(host.textContent).toContain("对账更新");
  expect(host.textContent).not.toContain("执行核验未通过");
  await act(async()=>{
    history.replaceState(null,"","#"+id+"/B?tab=work&work=missing");
    window.dispatchEvent(new Event("hashchange"));
  });
  expect(host.textContent).toContain("未找到对应工作");
  expect(host.textContent).not.toContain("执行核验未通过");
});

it.each(["?tab=work&work=original","/B?tab=work&work=child","?topic=earlier","/B?work=missing"])("keeps the opened work's decision in a one-off follow-up from %s",async route=>{
  const market={pool:"pool",products:[],interval:60,include:[],required:[],lookback:60};
  const current={...change,profile:{...change.profile,market}};
  let submitted:unknown;
  api.mockImplementation(async (path,options)=>{
    if(path===base+"trading")return {...desk,mandates:[{...summary,current}],agents:[{id:"lead",name:"投资负责人",model:{model:"test",instanceId:"local"}}]};
    if(path===full+"/brief")return {...summary,current};
    if(path===full)return {...record,revisions:[record.revisions[0],current],
      topics:[{id:"earlier",work:"original",question:"原问题",status:"waiting",reason:"等待复核",refs:[]}]};
    if(path===base+"catalog")return {products:[],pools:[{id:"pool",bound:false,accounts:[],markets:[]}]};
    if(path===full+"/action"){submitted=JSON.parse(options.body);return;}
    return data(path);
  });
  await open(id+route);
  if(route.includes("topic="))expect.soft(host.querySelector("h2")?.textContent).toBe(first.claim);
  await act(async()=>button("单次提问").click());
  const field=host.querySelector<HTMLTextAreaElement>("dialog textarea")!;
  await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")!.set!.call(field,"核实下一步");
    field.dispatchEvent(new Event("input",{bubbles:true}));
  });
  await act(async()=>{field.form!.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}));});
  if(route.includes("missing")){
    expect(submitted).toBeUndefined();
    expect(host.querySelector("dialog")?.textContent).toContain("没有可查看的对应判断");
  } else expect(submitted).toMatchObject({action:"ask",once:true,view:first.id,text:"核实下一步"});
});

it("unmounts owner data on hide and ignores the old response while revalidating the same id",async()=>{
  const pending=Promise.withResolvers<Mandate>();
  let signal:AbortSignal|undefined;
  api.mockImplementation(async(path,options)=>{
    if(path===full){signal=options.signal;return pending.promise;}
    return data(path);
  });
  await open(id+"?tab=memory");
  await visibility(true);
  expect(signal?.aborted).toBe(true);
  expect(host.textContent).not.toContain(change.profile.goal);
  const access=Promise.withResolvers<Desk>();
  api.mockImplementation(async path=>path===base+"trading"?access.promise:data(path));
  await visibility(false);
  await act(async()=>pending.resolve(record));
  expect(host.querySelector("textarea")).toBeNull();
  await act(async()=>access.resolve(desk));
  expect(host.querySelector("textarea")).toBeNull();
  await navigate(id+"?tab=memory");
  expect(host.querySelector("textarea")?.value).toBe("原版经验");
  await visibility(true);
  expect(host.querySelector("textarea")).toBeNull();
  api.mockImplementation(async path=>path===full?{...record,knowledge:[]}:data(path));
  await visibility(false);
  expect(host.querySelector("textarea")).toBeNull();
  await navigate(id+"?tab=memory");
  expect(host.querySelector("textarea")?.value).toBe("");
});

it("does not retain an original after a failed recheck or reload private data for a mismatched owner",async()=>{
  await open(id+"?tab=memory");
  expect(host.querySelector("textarea")?.value).toBe("原版经验");
  api.mockImplementation(async path=>{if(path===full+"/brief")throw Error("核对失败");return data(path);});
  await advance(15_000);
  expect(host.textContent).toContain("核对失败");
  expect(host.querySelector("textarea")).toBeNull();
  api.mockImplementation(async path=>path===full?{...record,knowledge:[]}:data(path));
  await act(async()=>button("重新读取").click());
  expect(host.querySelector("textarea")).toBeNull();
  await navigate(id+"?tab=memory");
  expect(host.querySelector("textarea")?.value).toBe("");
  api.mockImplementation(async path=>path==="/api/auth/session"?{...auth,id:"other"}:data(path));
  await advance(15_000);
  expect(host.querySelector("textarea")).toBeNull();
});

it.each([403,404,409])("invalidates a denied preview and rechecks the desk on %i",async status=>{
  const pending=Promise.withResolvers<never>();
  api.mockImplementation(async path=>{
    if(path===full+"/decisions/A")return pending.promise;
    if(path===base+"records")return {...decisions,items:[...decisions.items,{...decisions.items[0],id:"B",claim:latest.claim}],total:2};
    return data(path);
  });
  await open("records?row=A&focus=A");
  expect(host.querySelector("dialog a")).toBeNull();
  await act(async()=>pending.reject({status}));
  expect(host.textContent).not.toContain(first.claim);
  expect(host.textContent).toContain(latest.claim);
  expect(host.querySelector("dialog")).toBeNull();
  expect(location.hash).not.toContain("row=");
  expect(api.mock.calls.filter(([path])=>path===base+"trading")).toHaveLength(2);
});

it("shows original execution separately from later exchange events in the journal",async()=>{
  await open("records?row=A");
  const html=host.querySelector("dialog")!.textContent!;
  expect(html).toContain("首次执行");
  expect(html).toContain("止损成交");
  expect(html).toContain("止盈成交");
  expect(html).toContain("对账更新");
});

it("cancels the journal and an open artifact when hidden without polling in the background",async()=>{
  const pending=Promise.withResolvers<never>(),signals:AbortSignal[]=[];
  api.mockImplementation(async(path,options)=>{
    if(path===base+"records" || path.endsWith("/artifacts/a")){signals.push(options.signal);return pending.promise;}
    return data(path);
  });
  await open("records");
  await act(async()=>{root.render(createElement("div",null,createElement(PersonalDesk),
    createElement(Artifact,{mandate:id,hash:"a",title:"原件"})));});
  const details=host.querySelector("details.om-raw")!;
  await act(async()=>{details.setAttribute("open","");details.dispatchEvent(new Event("toggle"));});
  const requests=api.mock.calls.length;
  await visibility(true);
  await advance(60000);
  expect(signals.length).toBeGreaterThanOrEqual(2);
  expect(signals.every(s=>s?.aborted)).toBe(true);
  expect(api).toHaveBeenCalledTimes(requests);
});

function Status(){
  const {items,notices,error}=useLive();
  return createElement("span",null,items?.[0]?.enabled?"已开":error??"待核实",notices?"通知已读":"",createElement(PauseLive));
}
async function showLive(){
  await act(async()=>root.render(createElement(LiveProvider,{owner:"unit",children:createElement(Status)})));
}
const enabled={items:[{pool:"pool",revision:1,enabled:true,updated:1}]};
it("lets a slow grant finish across poll ticks while notices refresh, then bounds staleness",async()=>{
  const response=Promise.withResolvers<typeof enabled>();
  let calls=0;
  api.mockImplementation(async path=>path===base+"live"?(calls++,response.promise):data(path));
  await showLive();
  await advance(16_000);
  expect(calls).toBe(1);
  expect(api.mock.calls.filter(([p])=>p===base+"live-notices")).toHaveLength(2);
  await act(async()=>response.resolve(enabled));
  expect(host.textContent).toContain("已开");
  const stuck=Promise.withResolvers<typeof enabled>();
  api.mockImplementation(async path=>path===base+"live"?stuck.promise:data(path));
  await advance(70_000);
  expect(host.textContent).not.toContain("已开");
  expect(host.textContent).toContain("未确认");
  expect(host.textContent).toContain("通知已读");
});

it("rejects an out-of-order grant after a pause without cancelling or resending the write",async()=>{
  const old=Promise.withResolvers<typeof enabled>(),pause=Promise.withResolvers<unknown>();
  let lists=0,writes=0;
  api.mockImplementation(async(path,options)=>{
    if(path!==base+"live")return data(path);
    if(JSON.parse(options.body).action==="pause"){writes++;expect(options.signal).toBeUndefined();return pause.promise;}
    if(++lists===1)return enabled;
    return lists===2?old.promise:{items:[{pool:"pool",revision:2,enabled:false,updated:2}]};
  });
  await showLive();
  await advance(15_000);
  await act(async()=>button("暂停实盘").click());
  await act(async()=>pause.resolve({paused:["pool"]}));
  await act(async()=>old.resolve(enabled));
  expect(writes).toBe(1);
  expect(host.textContent).not.toContain("已开");
  expect(button("暂停实盘").disabled).toBe(true);
});

it("places owner action, risk and scope, follow-up, then judgment on the actual paused home route",async()=>{
  const market={pool:"pool",products:[],interval:60};
  const paused={...summary,status:"paused",current:{...change,profile:{...change.profile,market}},
    operation:{tracking:"已暂停",protection:"保护待核对",delivery:"送达未知",unknown:1},
    latest:{...first,next:{kind:"input",reason:"Old request."}}};
  api.mockImplementation(async path=>{
    if(path===base+"trading")return {...desk,mandates:[paused]};
    if(path===base+"catalog")return {products:[],pools:[{id:"pool",bound:false,accounts:[],markets:[]}]};
    if(path===base+"live-notices")return {...notices,incomplete:true};
    if(path==="/api/quant/news/health")return {sources:[]};
    return data(path);
  });
  await open("home");
  const text=host.textContent!;
  expect(text).toContain("专用通知尚未完成核对");
  expect(text).toContain("保护待核对");
  expect(text).toContain("资金池 pool");
  expect(text).toContain("历史建议");
  expect(text).not.toContain("打开原判断回复");
  expect(text).not.toContain("Old request.");
  const order=["需要处理","当前风险与授权","下次跟进",first.claim].map(part=>text.indexOf(part));
  expect(order.every(index=>index>=0)).toBe(true);
  expect(order).toEqual([...order].sort((a,b)=>a-b));
});

it("removes the original immediately after mutation, including same-id memory results",async()=>{
  const gate=Promise.withResolvers<Desk>();
  let changed=false;
  api.mockImplementation(async(path,options)=>{
    if(path===full+"/action"){
      if(JSON.parse(options.body).action==="recall")return {note:"本次召回"};
      changed=true;
      return {id};
    }
    if(changed && path===base+"trading")return gate.promise;
    if(changed && path===full)return {...record,knowledge:[]};
    return data(path);
  });
  await open(id+"?tab=memory");
  await act(async()=>button("查看召回").click());
  expect(host.textContent).toContain("本次召回原件");
  await act(async()=>button("暂停").click());
  expect(changed).toBe(true);
  expect(host.textContent).not.toContain("本次召回原件");
  expect(host.querySelector("textarea")).toBeNull();
  await act(async()=>gate.resolve(desk));
  expect(host.querySelector("textarea")?.value).toBe("");
  expect(host.textContent).not.toContain("本次召回原件");
});

it("rejects a stale settings response between loading an original and displaying it",async()=>{
  api.mockImplementation(async path=>path===full+"/brief"?
    {...summary,history:{...summary.history,settings:"next"}}:data(path));
  await open(id+"?tab=memory");
  expect(host.textContent).toContain("委托范围已变化");
  expect(host.querySelector("textarea")).toBeNull();
});

it("makes readers cancel on hide and never aborts or repeats a pending write",async()=>{
  const change=Promise.withResolvers<object>();
  let writes=0,writeSignal:AbortSignal|undefined;
  api.mockImplementation(async(path,options)=>{
    if(path===full+"/action"){writes++;writeSignal=options.signal;return change.promise;}
    return data(path);
  });
  await open(id+"?tab=memory");
  await act(async()=>button("暂停").click());
  await visibility(true);
  await advance(30_000);
  await visibility(false);
  await act(async()=>change.resolve({id}));
  expect(writeSignal?.aborted).not.toBe(true);
  expect(writes).toBe(1);
});

it("does not replace a recently closed grant with an older enabled revision",async()=>{
  let n=0;
  api.mockImplementation(async path=>path!==base+"live"?data(path):++n===1?
    {items:[{pool:"pool",revision:2,enabled:false,updated:2}]}:enabled);
  await showLive();
  await advance(15_000);
  expect(host.textContent).not.toContain("已开");
});

it("cancels timeline reads and both model inputs and market evidence on hide",async()=>{
  const pending=Promise.withResolvers<never>();
  const reads:AbortSignal[]=[];
  api.mockImplementation(async(path,options)=>{
    if(path===full+"/timeline" || path.startsWith(full+"/artifacts/")){
      reads.push(options.signal);return pending.promise;
    }
    if(path===full+"/decisions/A")return {id,view:{...first,snapshot:"market"},work:record.work,
      receipts:[{work:"original",kind:"model",action:"投资负责人",status:"received",input:"packet"}]};
    return data(path);
  });
  await open(id);
  await visibility(true);
  expect(reads).toHaveLength(1);
  expect(reads[0].aborted).toBe(true);
  await act(async()=>{
    history.replaceState(null,"","#records?row=A");
    window.dispatchEvent(new Event("hashchange"));
  });
  await visibility(false);
  await act(async()=>button("读取当时的行情与核算原件").click());
  expect(reads).toHaveLength(3);
  await visibility(true);
  expect(reads.every(signal=>signal.aborted)).toBe(true);
  expect(host.querySelector("dialog")).toBeNull();
});

it("expires the owner's prompt at the mandate boundary between background checks",async()=>{
  const row={...summary,current:{...change,profile:{...change.profile,until:Date.now()+2000}},
    active:{revision:2,state:"waiting",original:"B",wake:{kind:"input"}}};
  api.mockImplementation(async path=>path===base+"trading"?{...desk,mandates:[row]}:
    path===full+"/timeline"?{mandate:id,revision:2,items:[],total:0}:data(path));
  await open(id);
  expect(host.textContent).toContain("打开原判断回复");
  await advance(2000);
  expect(host.textContent).toContain("委托已到期");
  expect(host.textContent).not.toContain("打开原判断回复");
});

async function navigate(route:string){
  await act(async()=>{
    history.replaceState(null,"","#"+route);
    window.dispatchEvent(new Event("hashchange"));
  });
}

it.each(["/api/auth/session",base+"trading",full+"/brief",base+"records"])("times out %s even when abort is ignored",async path=>{
  const stuck=Promise.withResolvers<never>();
  const signals:AbortSignal[]=[];
  api.mockImplementation(async(url,init)=>{
    if(url===path){signals.push(init.signal);return stuck.promise;}
    return data(url);
  });
  await open(path===base+"records"?"records":id+"/A?tab=work&work=original");
  await advance(40_000);
  expect(signals[0].aborted).toBe(true);
  expect(host.textContent).not.toContain("历史工作");
  expect(location.hash).not.toContain("work=");
  api.mockImplementation(async url=>data(url));
  await advance(60_000);
  if(path!==base+"records")expect(host.textContent).toContain("判断时间线");
});

it("expires identity before a hanging authorization recheck returns and clears work selection",async()=>{
  const stuck=Promise.withResolvers<unknown>();
  const expiresAt=Date.now()+20_000;
  let calls=0;
  api.mockImplementation(async path=>path==="/api/auth/session"?
    ++calls===1?{...auth,expiresAt}:stuck.promise:data(path));
  await open(id+"/A?tab=work&work=original");
  expect(host.textContent).toContain("历史工作");
  await advance(20_001);
  expect(host.textContent).not.toContain("历史工作");
  expect(location.hash).toBe("#"+id);
  await act(async()=>stuck.resolve(auth));
  expect(host.textContent).not.toContain("历史工作");
});

it("does not reopen private selections on show or after a failed read",async()=>{
  await open("records?row=A&focus=A&status=wait");
  expect(host.querySelector("dialog")).not.toBeNull();
  await visibility(true);
  expect(location.hash).toBe("#records?status=wait");
  await visibility(false);
  expect(host.querySelector("dialog")).toBeNull();
  await navigate(id+"/A?tab=work&work=original");
  api.mockImplementation(async path=>{if(path===full+"/brief")throw Error("断开");return data(path);});
  await advance(15_000);
  expect(location.hash).toBe("#"+id);
  expect(host.textContent).not.toContain("历史工作");
});

it.each(["ok","error"])("preserves another work's draft on late %s from the previous write",async outcome=>{
  const change=Promise.withResolvers<object>();
  api.mockImplementation(async path=>path===full+"/action"?change.promise:data(path));
  await open(id+"/A?tab=work&work=original");
  await act(async()=>button("暂停").click());
  expect(api.mock.calls.some(([path])=>path===full+"/action")).toBe(true);
  await navigate(id+"/B?tab=memory&work=latest");
  const field=host.querySelector("textarea")!;
  await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")!.set!.call(field,"新草稿");
    field.dispatchEvent(new Event("input",{bubbles:true}));
  });
  await act(async()=>outcome==="ok"?change.resolve({id}):change.reject(Error("过时错误")));
  expect(location.hash).toBe("#"+id+"/B?tab=memory&work=latest");
  expect(host.querySelector("textarea")?.value).toBe("新草稿");
  expect(host.textContent).not.toContain("过时错误");
  expect(api.mock.calls.filter(([url])=>url===full)).toHaveLength(1);
});

it("preserves the pause lock over hide, ignores same-version enabled results and allows a genuine new grant",async()=>{
  const pause=Promise.withResolvers<unknown>();
  let writes=0,reads=0,revision=1;
  api.mockImplementation(async(path,options)=>{
    if(path!==base+"live")return data(path);
    if(JSON.parse(options.body).action==="pause"){writes++;return pause.promise;}
    reads++;return {items:[{...enabled.items[0],revision}]};
  });
  await open("records");
  await act(async()=>button("暂停实盘").click());
  await visibility(true);
  await visibility(false);
  const pending=host.querySelector<HTMLButtonElement>(".tx-pause")!;
  expect(pending.disabled).toBe(true);
  await act(async()=>pending.click());
  const before=reads;
  await act(async()=>pause.resolve({paused:["pool"]}));
  expect(reads).toBeGreaterThan(before);
  expect(host.textContent).toContain("已暂停");
  expect(button("暂停实盘").disabled).toBe(true);
  expect(writes).toBe(1);
  await navigate(id);
  expect(button("暂停实盘").disabled).toBe(true);
  revision=3;
  await advance(15_000);
  expect(button("暂停实盘").disabled).toBe(false);
  expect(host.textContent).not.toContain("已暂停");
});

it("updates home tracking, controls and records at expiry without waiting for a slow refresh",async()=>{
  const market={pool:"pool",products:[],interval:60};
  const row={...summary,current:{...change,profile:{...change.profile,market,until:Date.now()+31_000}},
    operation:{tracking:"持续巡查中",healthy:true,protection:"保护待核对",delivery:"送达未知",unknown:1},
    active:{revision:2,state:"waiting",original:"B",wake:{kind:"input"}}};
  const delayed=Promise.withResolvers<Desk>();
  let reads=0;
  api.mockImplementation(async path=>{
    if(path===base+"trading")return ++reads===1?{...desk,mandates:[row]}:delayed.promise;
    if(path===base+"catalog")return {products:[],pools:[{id:"pool",bound:false,accounts:[],markets:[]}]};
    if(path==="/api/quant/news/health")return {sources:[]};
    return data(path);
  });
  await open("home");
  expect(host.textContent).toContain("AI 正在研究");
  await advance(31_001);
  expect(host.textContent).toContain("委托已到期");
  expect(host.textContent).not.toContain("持续巡查中");
  expect(host.textContent).not.toContain("AI 正在研究");
  expect(host.textContent).not.toContain("跟进中");
  expect(button("暂停跟踪")?.disabled??true).toBe(true);
  expect(button("单次提问")?.disabled??true).toBe(true);
  expect(host.textContent).toContain("保护待核对");
});

it.each([{owner:"other"},{environmentId:"next"},{scopes:["client"]}])("clears the open original when identity changes in place (%j)",async change=>{
  await open(id+"/A?tab=work&work=original");
  api.mockImplementation(async path=>path==="/api/auth/session"?{...auth,...change}:data(path));
  await advance(15_000);
  expect(location.hash).toBe("#"+id);
  expect(host.textContent).not.toContain("历史工作");
  expect(host.textContent).not.toContain("止盈成交");
});

it("does not surface a prior owner's uncertain pause during sign-in or for a different owner",async()=>{
  let user="first",writes=0;
  const authGate=Promise.withResolvers<typeof auth>();
  api.mockImplementation(async(path,options)=>{
    if(path==="/api/auth/session")return user==="first"?{...auth,id:user}:authGate.promise;
    if(path!==base+"live")return data(path);
    if(JSON.parse(options.body).action==="pause"){writes++;throw Error("Unknown");}
    return enabled;
  });
  await open("records");
  await act(async()=>button("暂停实盘").click());
  expect(host.textContent).toContain("暂停未确认");
  expect(button("暂停实盘").disabled).toBe(true);
  await visibility(true);
  user="second";
  await visibility(false);
  expect(host.textContent).not.toContain("暂停未确认");
  await act(async()=>authGate.resolve({...auth,id:user}));
  expect(host.textContent).not.toContain("暂停未确认");
  expect(button("暂停实盘").disabled).toBe(false);
  expect(writes).toBe(1);
});

it("masks a stale grant after a successful pause and allows independently renewed pools",async()=>{
  let renewed=false;
  api.mockImplementation(async(path,options)=>{
    if(path!==base+"live")return data(path);
    if(JSON.parse(options.body).action==="pause")return {paused:["pool","other"]};
    return {items:[enabled.items[0],{...enabled.items[0],pool:"other",revision:renewed?3:1}]};
  });
  await showLive();
  await act(async()=>button("暂停实盘").click());
  expect(host.textContent).not.toContain("已开");
  expect(host.textContent).toContain("已暂停");
  renewed=true;
  await advance(15_000);
  expect(host.textContent).toContain("已开");
  expect(host.textContent).toContain("已暂停");
});

it.each([base+"records",full+"/decisions/A"])("clears the selected row when reading %s fails",async failed=>{
  api.mockImplementation(async path=>{if(path===failed)throw Error("Unavailable");return data(path);});
  await open("records?row=A&focus=A&status=wait");
  expect(location.hash).toBe("#records?status=wait");
  expect(host.querySelector("dialog")).toBeNull();
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
});

it("never remounts the old original when returning through a hung session check",async()=>{
  const route=id+"/A?tab=work&work=original";
  await open(route);
  expect(host.textContent).toContain("历史工作");
  const pending=Promise.withResolvers<typeof auth>();
  api.mockImplementation(async path=>path==="/api/auth/session"?pending.promise:data(path));
  await navigate("records");
  await navigate(route);
  expect(host.textContent).not.toContain("历史工作");
  expect(host.querySelector(".tx-detail")).toBeNull();
  await act(async()=>pending.resolve(auth));
  expect(host.textContent).toContain("历史工作");
  expect(api.mock.calls.filter(([path])=>path===full)).toHaveLength(2);
});

it("prevents ownerless and poolless pauses during validation",async()=>{
  const checked=Promise.withResolvers<typeof auth>();
  const grants=Promise.withResolvers<typeof enabled>();
  api.mockImplementation(async path=>path==="/api/auth/session"?checked.promise:path===base+"live"?grants.promise:data(path));
  await open("records");
  await act(async()=>button("暂停实盘")?.click());
  expect(api.mock.calls.filter(([path])=>path===base+"live")).toHaveLength(0);
  await act(async()=>checked.resolve(auth));
  expect(button("暂停实盘").disabled).toBe(true);
  await act(async()=>grants.resolve(enabled));
  expect(button("暂停实盘").disabled).toBe(false);
});

it("remembers the disabled grant revision after a remount without hiding a renewed pool",async()=>{
  let revision=1;
  api.mockImplementation(async(path,init)=>{
    if(path!==base+"live")return data(path);
    if(JSON.parse(init.body).action==="pause"){revision=2;return {paused:["pool"]};}
    return {items:[{...enabled.items[0],enabled:revision!==2,revision}]};
  });
  await open("records");
  await act(async()=>button("暂停实盘").click());
  expect(button("暂停实盘").disabled).toBe(true);
  revision=1;
  await navigate(id);
  expect(button("暂停实盘").disabled).toBe(true);
  await visibility(true);
  await visibility(false);
  expect(button("暂停实盘").disabled).toBe(true);
  revision=3;
  await advance(15_000);
  expect(button("暂停实盘").disabled).toBe(false);
});

it("keeps a renewed pool independently pausable while another pause remains uncertain",async()=>{
  const writes:string[]=[];
  let revision=1;
  api.mockImplementation(async(path,init)=>{
    if(path!==base+"live")return data(path);
    const {action,pool}=JSON.parse(init.body);
    if(action==="pause"){
      writes.push(pool);
      if(pool==="pool")throw Error("Unknown");
      return {paused:[pool]};
    }
    return {items:[enabled.items[0],{...enabled.items[0],pool:"other",revision}]};
  });
  await open("records");
  await act(async()=>button("暂停实盘").click());
  expect(writes.sort()).toEqual(["other","pool"]);
  expect(host.textContent).toContain("资金池 pool");
  expect(host.textContent).toContain("资金池 other");
  expect(host.textContent).toContain("暂停未确认");
  revision=3;
  await advance(15_000);
  expect(button("暂停实盘").disabled).toBe(false);
  await act(async()=>button("暂停实盘").click());
  expect(writes).toEqual(["other","pool","other"]);
});

it("never clears an uncertain pause using a different account's higher revision",async()=>{
  let binding=1;
  api.mockImplementation(async(path,init)=>{
    if(path!==base+"live")return data(path);
    if(JSON.parse(init.body).action==="pause")throw Error("Unknown");
    return {items:[{...enabled.items[0],account_id:binding,accounts:[binding],revision:binding}]};
  });
  await open("records");
  await act(async()=>button("暂停实盘").click());
  binding=2;
  await navigate(id);
  expect(button("暂停实盘").disabled).toBe(false);
  expect(host.textContent).not.toContain("暂停未确认");
  binding=1;
  await navigate("records");
  expect(button("暂停实盘").disabled).toBe(true);
  expect(host.textContent).toContain("暂停未确认");
});

it("requires current desk eligibility even if a denied record is still listed after losing its mandate",async()=>{
  let reads=0;
  api.mockImplementation(async path=>{
    if(path===base+"trading")return ++reads===1?desk:{...desk,mandates:[]};
    if(path===full+"/decisions/A")throw Object.assign(Error("Denied"),{status:403});
    return data(path);
  });
  await open("records?row=A");
  expect(reads).toBe(2);
  expect(host.textContent).not.toContain(first.claim);
  expect(host.querySelector("#decision-A")).toBeNull();
  expect(host.querySelector("dialog a")).toBeNull();
});

it.each(["timer","delayed timer"])("closes an expired one-off editor and guards submission with a %s",async timing=>{
  const market={pool:"pool",products:[],interval:60,include:[],required:[],lookback:60};
  const until=Date.now()+2000;
  const row={...summary,current:{...change,profile:{...change.profile,market,until}}};
  api.mockImplementation(async path=>{
    if(path===base+"trading")return {...desk,mandates:[row],agents:[{id:"lead",name:"投资负责人",model:{model:"test",instanceId:"local"}}]};
    if(path===base+"catalog")return {products:[],pools:[{id:"pool",bound:false,accounts:[],markets:[]}]};
    if(path==="/api/quant/news/health")return {sources:[]};
    return data(path);
  });
  await open("home");
  await act(async()=>button("单次提问").click());
  const form=host.querySelector<HTMLFormElement>("dialog form")!;
  expect(form).not.toBeNull();
  if(timing==="timer")await advance(2000);
  else {
    vi.setSystemTime(until+1);
    await act(async()=>{form.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}));});
  }
  expect(api.mock.calls.filter(([path])=>path===full+"/action")).toHaveLength(0);
  expect(host.querySelector("dialog")).toBeNull();
  expect(host.textContent).toContain("委托已到期");
});

it("keeps the scoped pause receipt visible when the independent grant refresh fails",async()=>{
  let paused=false;
  api.mockImplementation(async(path,init)=>{
    if(path!==base+"live")return data(path);
    if(JSON.parse(init.body).action==="pause"){paused=true;return {paused:["pool"]};}
    if(paused)throw Error("Offline");
    return enabled;
  });
  await open("records");
  await act(async()=>button("暂停实盘").click());
  expect(host.textContent).toContain("资金池 pool");
  expect(host.textContent).toContain("已暂停");
  expect(button("暂停实盘").disabled).toBe(true);
  await navigate(id);
  expect(host.textContent).toContain("已暂停");
  expect(button("暂停实盘").disabled).toBe(true);
});

it("does not issue a pause while bindings conflict",async()=>{
  const writes:string[]=[];
  api.mockImplementation(async(path,init)=>{
    if(path!==base+"live")return data(path);
    const {action,pool}=JSON.parse(init.body);
    if(action==="pause"){writes.push(pool);return {paused:[pool]};}
    return {items:[{...enabled.items[0],account_id:1},{...enabled.items[0],account_id:2},{...enabled.items[0],pool:"valid"}]};
  });
  await open("records");
  await advance(1);
  await act(async()=>button("暂停实盘").click());
  expect(writes).toEqual([]);
});
