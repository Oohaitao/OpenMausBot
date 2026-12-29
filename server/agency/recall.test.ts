import {createHash} from "node:crypto";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it,vi} from "vitest";
import type {Knowledge,Mandate,Observation,Report,Work} from "../../shared/agency.ts";
import {createSharedMemory} from "../shared-memory.ts";
import {memoryEpoch} from "../memory-epoch.ts";
import {question,recallService} from "./recall.ts";
import {newLedger} from "./ledger.ts";
import type {Host} from "./host.ts";
import {knownArtifact,readableMandate,requireHistoryReference,resultVersions} from "./result-view.ts";
import {observationService} from "./observation.ts";
import {resetRecall} from "./recall-visibility.ts";

function sample(){
  const at=Date.now()-10000;
  const obs={as_of:Math.floor(at/1000),scope:{pool:"p"},portfolio:{accounts:[{id:5}]},
    instruments:[{product:{symbol:"BTCUSDT",id:"BTC",base:"BTC",market:"CRYPTO"}}]} as unknown as Observation;
  const w={id:"w",event:"scan",at,trigger:"scan",task:"DO_NOT_INDEX 旧委托",topic:"t",state:"running",revision:1,
    scanEvents:[{kind:"news",title:"ETF 资金费率变化",available_at:obs.as_of},{kind:"news",title:"future",available_at:obs.as_of+1}]} as Work;
  const m={domain:"investment",id:"m",owner:1,questions:[],views:[],knowledge:[],receipts:[],work:[w],
    topics:[{id:"t",status:"active",question:"假突破",hypothesis:"成交量与持仓量",counter:"Check spread"},
      {id:"u",status:"closed",question:"DO_NOT_INDEX"}],
    revisions:[{version:1,profile:{agent:"a",goal:"SENSITIVE_GOAL",market:obs.scope,memory:true}}]} as unknown as Mandate;
  return {m,w,obs,at};
}

it("uses short English retrieval cues from the active thesis, symbol and visible events only",()=>{
  const {m,w,obs}=sample(),q=question(m,w,obs);
  expect(q).toMatch(/BTCUSDT.*scan.*breakout.*open interest.*Check spread.*funding.*ETF/);
  expect(q).not.toMatch(/DO_NOT_INDEX|SENSITIVE_GOAL|future|[^\x20-\x7e]/);
  expect(q.length).toBeLessThanOrEqual(440);
});

it("keeps old model payloads suppressed after removing the only withdrawn hint, including after reload",async()=>{
  const {m,w}=sample();
  Object.assign(m,{studies:[],attachments:[]});
  m.ignoredMemory=[{slug:"fact/8",at:1}];
  w.recall={key:"history",status:"indexed",items:[],hints:[{ref:"fact:8",summary:"removed hint"}],
    timeline:[{at:"1",stage:"removed stage",refs:["fact:8"]}]};
  m.receipts=[{id:"r",at:1,work:w.id,kind:"model",action:"read",status:"received",input:"prompt",result:"response"}];
  m.receipts.push({id:"replay",at:2,work:w.id,kind:"tool",action:"reuse",status:"reused",ref:"r",result:"response"});
  const service=recallService({all:()=>[m]} as never,{configured:true} as never,undefined,()=>[]);
  const before=resultVersions(m).access;
  expect(knownArtifact(readableMandate(m),"prompt")).toBe(false);
  await service.verify(m,w);
  expect(JSON.stringify(w.recall)).not.toContain("removed");
  expect(resultVersions(m).access).not.toBe(before);
  const loaded=JSON.parse(JSON.stringify(m)) as Mandate;
  // A later rescan can replace the whole directory for this work.
  delete loaded.work[0].recall;
  delete loaded.ignoredMemory;
  const safe=readableMandate(loaded);
  expect(knownArtifact(safe,"prompt")).toBe(false);
  expect(knownArtifact(safe,"response")).toBe(false);
  expect(()=>requireHistoryReference(safe,{work:w.id,replay:"r"})).toThrow();
  expect(loaded.receipts[0].result).toBe("response");
  expect(loaded.receipts[1].result).toBe("response");
});

it("keeps non-text source keys across a snapshot refresh before a later withdrawal",async()=>{
  const {m,w,obs}=sample();
  const scope={...obs.scope,interval:900,products:[],include:[],required:[],lookback:10};
  Object.assign(m,{status:"active",studies:[],attachments:[]});
  w.context=scope;w.snapshot="old";
  w.recall={key:"before",status:"indexed",items:[],hints:[{ref:"fact:8",summary:"discarded summary"}]};
  m.receipts=[{id:"old-model",work:w.id,at:1,kind:"model",action:"old request",status:"unavailable",
    input:"old-input",result:"old-result",retry:{failures:1,after:1}}];
  const ledger={read:()=>({...obs,scope,as_of:1}),artifact:()=>"fresh",save:vi.fn(),all:()=>[m]};
  const host={defaults:()=>undefined,tool:async()=>({pools:[{id:scope.pool,markets:[]}],products:[]})};
  const jobs={tool:async()=>({...obs,scope,instruments:[]})};
  await observationService(ledger as never,host as never,jobs as never).obtain(m,w);
  expect(w.recall).toBeUndefined();
  expect(JSON.stringify(m)).not.toContain("discarded summary");
  expect(knownArtifact(readableMandate(m),"old-input")).toBe(true);
  m.ignoredMemory=[{slug:"fact/8",at:2}];
  expect(knownArtifact(readableMandate(m),"old-input")).toBe(false);
  expect(knownArtifact(readableMandate(m),"old-result")).toBe(false);
  expect(m.receipts[0].input).toBe("old-input");
});

it("binds a legacy timeline to its surviving public source even if the old directory is incomplete",async()=>{
  const {m,w}=sample();
  Object.assign(m,{studies:[],attachments:[]});
  w.recall={key:"legacy",status:"indexed",items:[],timeline:[{at:"old",stage:"removed stage",refs:["fact:8"]}]};
  m.receipts=[{id:"r",work:w.id,at:1,kind:"model",action:"old",status:"received",input:"old-input",result:"old-reply"}];
  m.ignoredMemory=[{slug:"fact/8",at:2}];
  const service=recallService({all:()=>[m]} as never,{configured:true} as never,undefined,()=>[]);
  await service.verify(m,w);
  expect(knownArtifact(readableMandate(m),"old-input")).toBe(false);
  expect(JSON.stringify(m)).not.toContain("removed stage");
});

it("rechecks world hints, timeline and originals after an expansion revokes a source",async()=>{
  const {m,w,at}=sample();
  const time=new Date(at-1000).toISOString();
  const ids=["8","9","10"];
  const client={configured:true,
    search:async()=>({items:ids.map(id=>({id,kind:"fact",entity:"topic",visibility:"world",text:"body "+id,createdAt:time}))}),
    worldIndex:async()=>({skills:[],items:ids.map(id=>({id:"fact:"+id,entity_slug:"topic",summary:"hint "+id,score:1,ingested_at:time}))}),
    dialecticRecall:async()=>({mode:"deterministic_zero_llm",llmCalls:0,
      citations:ids.map(id=>({kind:"fact",ref:"fact:"+id})),
      evolutionTimeline:ids.map(id=>({at:time,stage:"review "+id,refs:["fact:"+id]}))}),
    expandMemories:async()=>{
      m.ignoredMemory=[{slug:"fact/8",at:Date.now()}];
      return {items:ids.map(id=>({id:"fact:"+id,level:"L2",
        anchor:{entity_slug:"topic",fact_id:id,is_withdrawn:id==="10"},full_content:"body "+id}))};
    }};
  const service=recallService({all:()=>[m],save:vi.fn(),artifact:()=>"hash"} as never,client as never,undefined,()=>[]);
  const direct=await service.recall(m,"news");
  expect(direct.items.map(i=>i.remote)).toEqual(["9"]);
  expect(direct.hints?.map(h=>h.ref)).toEqual(["fact:9"]);
  delete m.ignoredMemory;
  w.trigger="ask";
  w.recall={key:"earlier",status:"empty",cutoff:at,items:[],
    calls:[{status:"empty",query:"first",reserved:100,charged:0,estimated:0,dropped:0,refs:[]}]};
  await service.supplement(m,w,{kind:"memory_search",query:"review changes",complex:true});
  expect(w.recall.items.map(i=>i.remote)).toEqual(["9"]);
  expect(w.recall.hints?.map(h=>h.ref)).toEqual(["fact:9"]);
  expect(w.recall.timeline?.map(t=>t.refs)).toEqual([["fact:9"]]);
  Object.assign(m,{attachments:[],studies:[]});
  w.artifact="clean-report";
  m.receipts.push({id:"first",work:w.id,at:1,kind:"model",action:"clean",status:"received",input:"clean-input",result:"clean-result"});
  const clean=readableMandate(m);
  for(const key of ["clean-report","clean-input","clean-result"])expect(knownArtifact(clean,key)).toBe(true);

  const shared={remote:"10",source:"topic",at:at-1,text:"removed original",
    external:{kind:"fact" as const,slug:"topic",revision:"v1",title:"Title"}};
  w.recall.items.push({...shared,ref:"alias1"},{...shared,ref:"alias2"},
    {ref:"local",remote:"10",source:"owner",at:at-1,text:"private",domain:"account"});
  await service.supplement(m,w,{kind:"memory_search",query:"recheck original"});
  expect(w.recall.items.filter(i=>!i.invalid).map(i=>i.remote)).toEqual(["9","10"]);
  expect(readableMandate(m).work[0].recall?.items.map(i=>i.text)).toEqual(["body 9","private"]);
});

it("applies explicit L2 scope denial to every matching public alias without treating an outage as withdrawal",async()=>{
  const {m,w,at}=sample();
  const item={at,remote:"8",source:"topic",text:"removed",external:{kind:"fact" as const,slug:"topic",title:"topic",revision:"old"}};
  w.recall={key:"index",status:"read",cutoff:at,hints:[{ref:"fact:8",summary:"removed",entity:"topic"}],
    items:[{...item,ref:"alias-a"},{...item,ref:"alias-b"},{ref:"private",remote:"8",at,source:"account",text:"keep"}]};
  const expandWorld=vi.fn().mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("gbrain_scope_denied"));
  const service=recallService({all:()=>[m],save:vi.fn(),artifact:()=>"hash"} as never,
    {configured:true,expandWorld} as never,undefined,()=>[]);
  const read=()=>service.supplement(m,w,{kind:"memory_read",ref:"fact:8"});
  await read();
  expect(w.recall.items.map(i=>i.invalid)).toEqual(["unverified","unverified",undefined]);
  expect(w.recall.hints).toEqual([]);
  expect(w.retiredRecall).toBeUndefined();
  await read();
  expect(w.recall.items.filter(i=>!i.invalid).map(i=>i.ref)).toEqual(["private"]);
  expect(w.recall.hints).toEqual([]);
});

it("persists a hint-only public denial across reset and reopens without affecting another owner or private numeric twin",async()=>{
  const {m,w,at}=sample();
  w.recall={key:"index",status:"indexed",cutoff:at,items:[],hints:[{ref:"fact:8",summary:"removed",entity:"topic"}]};
  const other=sample().m;
  Object.assign(other,{id:"other",studies:[],attachments:[]});
  const fact={remote:"8",text:"removed body",at,source:"topic",external:{kind:"fact" as const,slug:"topic",title:"Topic",revision:"v1"}};
  other.work[0].recall={key:"other",status:"read",items:[{...fact,ref:"alias"},
    {ref:"private",remote:"8",at,source:"account",text:"keep",domain:"account"}]};
  other.receipts=[{id:"old",at,work:other.work[0].id,kind:"model",action:"read",status:"received",input:"prior",result:"answer"}];
  const client={configured:true,expandWorld:async()=>{throw new Error("gbrain_scope_denied");}};
  const svc=recallService({all:()=>[m,other],save:vi.fn(),artifact:()=>"hash"} as never,client as never,undefined,()=>[]);
  await svc.supplement(m,w,{kind:"memory_read",ref:"fact:8"});
  expect(svc.visibleRef(other,"alias",other.work[0])).toBe(false);
  resetRecall(m,w);
  const stored=JSON.parse(JSON.stringify(m)) as Mandate;
  const safe=readableMandate(other,[stored]);
  expect(safe.work[0].recall?.items.map(i=>i.ref)).toEqual(["private"]);
  expect(knownArtifact(safe,"prior")).toBe(false);
  expect(JSON.stringify(stored)).not.toContain("removed");
  for(const isolated of [{...stored,owner:2},{...stored,domain:"life" as const}])
    expect(knownArtifact(readableMandate(other,[isolated]),"prior")).toBe(true);
});

it.each(["denied","missing","changed","offline","mismatched"] as const)(
  "filters %s L2 material per source and only persists explicit public denials",async(mode)=>{
  const {m,w,at}=sample();
  Object.assign(m,{studies:[],attachments:[]});
  w.trigger="ask";
  const time=new Date(at-1000).toISOString();
  const item={ref:"alias",source:"topic",text:"old body",remote:"8",at:at-1000,
    external:{kind:"fact" as const,slug:"topic",title:"topic",revision:"old"}};
  w.recall={key:"old",status:"indexed",cutoff:at,items:[item],hints:[{ref:"fact:9",summary:"keep"}],
    calls:[{status:"empty",query:"first",reserved:100,charged:0,estimated:0,dropped:0,refs:[]}]};
  m.receipts=["8","9"].map(id=>({id,work:w.id,at,kind:"model",action:"read",status:"received",input:"input-"+id,
    result:"result-"+id,recallSources:[{ref:"fact:"+id,key:"fact/"+id}]}));
  const client={configured:true,
    search:async()=>({items:[{id:"8",kind:"fact",entity:"topic",visibility:"world",text:"old body",createdAt:time}]}),
    worldIndex:async()=>({skills:[],items:["8","9"].map(id=>({id:"fact:"+id,entity_slug:"topic",summary:"hint "+id,score:1,ingested_at:time}))}),
    dialecticRecall:async()=>({mode:"deterministic_zero_llm",llmCalls:0,
      citations:["8","9"].map(id=>({kind:"fact",ref:"fact:"+id})),
      evolutionTimeline:[{at:time,stage:"mixed",refs:["fact:8","fact:9"]},{at:time,stage:"clean",refs:["fact:9"]}]}),
    expandMemories:async()=>{
      if(mode==="denied" || mode==="offline")throw new Error(mode==="denied"?"gbrain_scope_denied":"transport");
      if(mode==="missing")return {items:[]};
      return {items:[{id:"fact:8",level:"L2",anchor:{entity_slug:"topic",fact_id:mode==="mismatched"?"12":"8"},
        full_content:mode==="changed"?"newer text":"old body"}]};
    }};
  const svc=recallService({all:()=>[m],save:vi.fn(),artifact:()=>"hash"} as never,client as never,undefined,()=>[]);
  await svc.supplement(m,w,{kind:"memory_search",query:"verify change",complex:true});
  expect(w.recall.hints?.map(h=>h.ref)).toEqual(["fact:9"]);
  expect(w.recall.timeline?.map(t=>t.stage)).toEqual(["clean"]);
  expect(svc.visibleRef(m,"alias",w)).toBe(false);
  const safe=readableMandate(m);
  expect(knownArtifact(safe,"input-9")).toBe(true);
  expect(knownArtifact(safe,"input-8")).toBe(mode!=="denied");
  expect(safe.work[0].recall?.items.some(i=>i.ref==="alias")??false).toBe(mode!=="denied");
});

it.each(["http","partial","ambiguous","mismatched"] as const)(
  "attributes only proven public denials in a %s multi-fact expansion",async(mode)=>{
  const {m,w,at}=sample();
  Object.assign(m,{studies:[],attachments:[]});
  w.trigger="ask";
  const time=new Date(at-1000).toISOString(),ids=["8","9","10"];
  w.recall={key:"old",status:"indexed",cutoff:at,items:[{ref:"private",remote:"8",text:"keep",at,source:"owner"}]};
  m.receipts=ids.map(id=>({id,work:w.id,at,kind:"model",action:"read",status:"received",input:"input-"+id,
    result:"result-"+id,recallSources:[{ref:"fact:"+id,key:"fact/"+id}]}));
  const memory=createSharedMemory({GBRAIN_INTERNAL_URL:"http://127.0.0.1:30083",GBRAIN_INTERNAL_READ_ONLY:"true"});
  const client={configured:true,
    search:async()=>({items:ids.map(id=>({id,kind:"fact",entity:"topic",visibility:"world",text:"body "+id,createdAt:time}))}),
    worldIndex:async()=>({skills:[],items:ids.map(id=>({id:"fact:"+id,entity_slug:"topic",summary:"hint "+id,score:1,ingested_at:time}))}),
    expandMemories:memory.expandMemories};
  const call=vi.fn(async()=>{
    if(mode==="http")return Response.json({code:"scope_denied"},{status:403});
    const results=mode==="ambiguous"?["9"]:["9","10"];
    return Response.json({denied_count:1,items:results.map(id=>({id:"fact:"+id,level:"L2",full_content:"body "+id,
      anchor:{entity_slug:"topic",fact_id:mode==="mismatched" && id==="10"?"8":id}}))});
  });
  vi.stubGlobal("fetch",call);
  try{
    const svc=recallService({all:()=>[m],save:vi.fn(),artifact:()=>"hash"} as never,client as never,undefined,()=>[]);
    await svc.supplement(m,w,{kind:"memory_search",query:"check originals"});
    expect(call).toHaveBeenCalledOnce();
    const allowed=mode==="http"?[]:mode==="partial"?["9","10"]:["9"];
    expect(w.recall.hints?.map(h=>h.ref)).toEqual(allowed.map(id=>"fact:"+id));
    expect(w.recall.items.map(i=>i.text)).toEqual(["keep",...allowed.map(id=>"body "+id)]);
    const safe=readableMandate(m);
    for(const id of ids)expect(knownArtifact(safe,"input-"+id)).toBe(id!=="8" || mode!=="partial");
  }finally{vi.unstubAllGlobals();}
});

it.each(["missing","mismatched","future","changed","http","withdrawn"] as const)(
  "distinguishes an explicit single-fact denial from an unverified %s L2 response",async(mode)=>{
  const {m,w,at}=sample();
  Object.assign(m,{studies:[],attachments:[]});
  const text="original",revision=createHash("sha256").update(text).digest("hex");
  w.recall={key:"old",status:"indexed",cutoff:at,hints:[{ref:"fact:8",entity:"topic",summary:"old hint"}],
    items:[{ref:"alias",source:"topic",remote:"8",text,at,domain:"shared",external:{kind:"fact",slug:"topic",title:"topic",revision}}]};
  m.receipts=[{id:"old",work:w.id,at,kind:"model",action:"read",status:"received",input:"old-input",result:"reply"}];
  const memory=createSharedMemory({GBRAIN_INTERNAL_URL:"http://127.0.0.1:30083",GBRAIN_INTERNAL_READ_ONLY:"true"});
  const call=vi.fn(async()=>{
    if(mode==="http")return Response.json({code:"scope_denied"},{status:403});
    if(mode==="missing")return Response.json({items:[]});
    const anchor={fact_id:"8",entity_slug:mode==="mismatched"?"other":"topic",
      is_withdrawn:mode==="withdrawn" || mode==="mismatched",ingested_at:new Date(mode==="future"?at+1:at-1).toISOString()};
    return Response.json({items:[{id:"fact:8",level:"L2",anchor,full_content:mode==="changed"?"new text":text}]});
  });
  vi.stubGlobal("fetch",call);
  try{
    const activeWorldFact=vi.fn(async()=>({text}));
    const client={...memory,expandWorld:memory.expandWorld.bind(memory),activeWorldFact};
    const svc=recallService({all:()=>[m],save:vi.fn(),artifact:()=>"hash"} as never,client as never,undefined,()=>[]);
    await svc.supplement(m,w,{kind:"memory_read",ref:"fact:8"});
    const denied=mode==="http" || mode==="withdrawn";
    expect(call).toHaveBeenCalledOnce();
    expect(svc.visibleRef(m,"alias",w)).toBe(false);
    expect(w.recall.hints).toEqual([]);
    expect(knownArtifact(readableMandate(m),"old-input")).toBe(!denied);
    await svc.verify(m,w);
    expect(activeWorldFact).toHaveBeenCalledTimes(denied?0:1);
    expect(svc.visibleRef(m,"alias",w)).toBe(!denied);
  }finally{vi.unstubAllGlobals();}
});

it("uses only L0 on patrol, opens an exact verified original on demand and preserves the notice",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-index-"));
  try{
    const {m,w,obs,at}=sample(),ledger=newLedger(root);
    const createdAt=new Date(at-1000).toISOString();
    const client=createSharedMemory({GBRAIN_INTERNAL_URL:"http://127.0.0.1:30083",GBRAIN_INTERNAL_READ_ONLY:"true"});
    const request=vi.fn(async(url:URL,init:RequestInit)=>{
      const {scope,as_of,known_as_of}=JSON.parse(String(init.body));
      expect(scope.domain).toBe("shared_knowledge");
      if(as_of)expect(as_of).toBe(known_as_of);
      if(url.pathname.endsWith("/index"))return Response.json({
        items:[{id:"fact:42",domain:"shared_knowledge",entity_slug:"market",summary:"Check timing",score:0.98,ingested_at:createdAt},
          {id:"fact:43",domain:"account_private",entity_slug:"alpha-adaptive-account-5",ingested_at:createdAt}],
        budget_used:80,verification_notice:{message:"Verify now",advisory:true,requires_current_fact_check:true}});
      if(url.pathname.endsWith("/expand"))return Response.json({items:[
        {id:"fact:42",level:"L2",full_content:"Original fact",anchor:{entity_slug:"market",fact_id:"42",ingested_at:createdAt}}]});
      if(url.pathname.endsWith("/recall"))return Response.json({facts:[
        {id:"42",entity_slug:"market",source_id:"default",visibility:"world",fact:"Original fact",created_at:createdAt}]});
      throw Error("Unexpected request");
    });
    vi.stubGlobal("fetch",request);
    const service=recallService(ledger,client,undefined,()=>[]);
    const record=await service.prepare(m,w,obs);
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][0].pathname).toBe("/internal/v1/memories/index");
    expect(record.items).toEqual([]);
    expect(record.notice).toBe("Verify now");
    expect(record.hints?.map(h=>h.ref)).toEqual(["fact:42"]);
    expect(service.visibleRef(m,"fact:42",w)).toBe(false);
    expect(await service.supplement(m,w,{kind:"memory_read",ref:"fact:42"})).toMatchObject({status:"read"});
    expect(record.items[0]).toMatchObject({remote:"42",text:"Original fact"});
    expect(request.mock.calls[1][0].pathname).toBe("/internal/v1/memories/expand");
    w.memoryRecallBudget={epoch:w.at,used:6921,ceiling:7000};
    const before=request.mock.calls.length;
    for(const job of [{kind:"memory_search",query:"more depth",complex:true},{kind:"memory_read",ref:"fact:42"}] as const)
      expect(await service.supplement(m,w,job)).toMatchObject({status:"budget"});
    expect(request.mock.calls).toHaveLength(before);
    expect(w.memoryRecallBudget.used).toBe(6921);
  }finally{vi.unstubAllGlobals();rmSync(root,{recursive:true,force:true});}
});

it("selects account hints only for matching bindings, then requires the current quant receipt",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-account-"));
  try{
    const {m,w,obs,at}=sample(),ledger=newLedger(root);
    const entity="alpha-adaptive-account-5";
    const k={id:"lesson",remote:"9",source:"mandate/m/view/view/revision/1",at:at-3000,view:"view",
      epoch:memoryEpoch,request:"write",accountReceipt:{entity,requestId:"native"},
      entity:"openmausbot-"+createHash("sha256").update("p").digest("hex").slice(0,28),
      evidence:{domain:"account",layer:"MEDIUM_TERM",sources:[]},text:"Do not infer direction.",state:"committed"} as Knowledge;
    m.views.push({id:"view",revision:1,at:k.at,snapshot:ledger.artifact(obs)} as Report);
    m.knowledge.push(k);ledger.save(m);
    const indexMemories=vi.fn(async()=>({items:["9","11"].map(id=>({domain:"account_private",entity_slug:entity,id:"fact:"+id,
      summary:"PRIVATE_PAYLOAD",score:1,ingested_at:new Date(k.at).toISOString()})),budgetUsed:160}));
    const client={configured:true,indexMemories,worldIndex:async()=>({items:[],skills:[],budgetUsed:0})};
    const tool=vi.fn(async()=>({entity,id:"9",requestId:"native"})).mockResolvedValueOnce({entity,id:"9",requestId:"wrong"});
    const service=recallService(ledger,client as never,{tool} as unknown as Host,()=>k.withdrawn?[]:[k]);
    const record=await service.prepare(m,w,obs);
    expect(indexMemories).toHaveBeenCalledWith(expect.objectContaining({privateScope:true,entity,includeSkills:false}));
    expect(record.hints?.map(h=>h.ref)).toEqual(["fact:9"]);
    expect(JSON.stringify(record.hints)).not.toMatch(/PRIVATE_PAYLOAD|Do not infer/);
    expect(tool).not.toHaveBeenCalled();
    const read=()=>service.supplement(m,w,{kind:"memory_read",ref:"fact:9"});
    expect(await read()).toMatchObject({status:"unverified"});
    expect(record.items).toEqual([]);
    expect(await read()).toMatchObject({status:"read",ref:k.id});
    expect(record.items[0].accountEntity).toBe(entity);
    expect(tool).toHaveBeenCalledWith(1,"memory",expect.objectContaining({action:"confirm",accounts:[5],ids:["9"]}));
    const foreign=await service.prepare(m,{...w,recall:undefined},{...obs,portfolio:{...obs.portfolio,accounts:[{id:6}]}});
    expect(foreign.hints).toBeUndefined();
    expect(indexMemories).toHaveBeenCalledOnce();
    k.withdrawn=Date.now();await service.verify(m,w);
    expect(record.hints).toEqual([]);
    expect(service.visibleRef(m,k.id,w)).toBe(false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("exposes verified timeline pointers only for explicit cross-period research, never a scan or raw synthesis",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-timeline-"));
  try{
    const {m,w,obs,at}=sample(),ledger=newLedger(root);
    const time=new Date(at-5000).toISOString();
    const dialecticRecall=vi.fn(async()=>({mode:"deterministic_zero_llm",llmCalls:0,synthesis:"do not forward",
      citations:[{kind:"fact",ref:"fact:1"}],evolutionTimeline:[{at:time,stage:"revision",refs:["fact:1"]},
        {at:time,stage:"foreign",refs:["fact:2"]}]}));
    const client={configured:true,dialecticRecall,search:async()=>({items:[]}),worldIndex:async()=>({skills:[],
      items:[{id:"fact:1",entity_slug:"research",summary:"Lead",ingested_at:time,score:1}]})};
    const svc=recallService(ledger,client as never,undefined,()=>[]);
    await svc.prepare(m,w,obs);
    const job={kind:"memory_search" as const,complex:true,query:"last quarter corrections"};
    await svc.supplement(m,w,job);
    expect(dialecticRecall).not.toHaveBeenCalled();
    w.trigger="ask";
    await svc.supplement(m,w,job);
    expect(dialecticRecall).toHaveBeenCalledOnce();
    expect(w.recall?.timeline).toEqual([{at:time,stage:"revision",refs:["fact:1"]}]);
    expect(JSON.stringify(w.recall)).not.toContain("do not forward");
  }finally{rmSync(root,{recursive:true,force:true});}
});
