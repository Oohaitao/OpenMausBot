import {createHash} from "node:crypto";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it,vi} from "vitest";
import type {Mandate,Observation,Work} from "../../shared/agency.ts";
import type {ProfessionalInferenceInput} from "../professional-task.ts";
import {newLedger} from "./ledger.ts";
import {currentDecision} from "../../shared/agency.ts";
import {knownArtifact,readableMandate} from "./result-view.ts";
import {ROLE_IDS} from "./role-bindings.ts";
import {question} from "./recall.ts";
import type {Host} from "./host.ts";
import {knowledgeBase} from "./knowledge.ts";
import {collaboratorsFor,compactFields,conversation,departmentMember,executionFeedback,packets,packetSnapshot} from "./packet.ts";
import {fingerprint,interruptReads,researchJobs} from "./research-jobs.ts";
import {quietScan,runner} from "./runner.ts";
import {AnswerIssue,conflictingExample,diagnose} from "./correction.ts";
import {checkAccess,readDirectory} from "./evidence-access.ts";
import {instructions,investmentGuide,jobSchema,lifeGuide,modelAction,researchTools,styleGuide,workContext} from "./reasoning.ts";

it("keeps the full standing guidance under 4.5 KB and all tool schemas English",()=>{
  const guide=instructions+investmentGuide+Object.values(styleGuide).join("");
  expect(Buffer.byteLength(guide)).toBeLessThanOrEqual(4500);
  expect(guide+lifeGuide+JSON.stringify(researchTools)).toMatch(/^[\x20-\x7E\n]+$/);
  expect(guide).toContain("Simplified Chinese");
  expect(researchTools.find(tool=>tool.name==="program")?.description).toContain("dataset['instruments'][i]['data']['bars']");
  expect(guide).not.toMatch(/deliver|wake\.window/);
  expect(lifeGuide).toContain('"action":"deliver"');
  expect(investmentGuide).not.toMatch(/"action":"wait"|unlock research/);
  expect(investmentGuide).toContain("capital.limits");
  expect(investmentGuide+JSON.stringify(researchTools)).not.toContain("max_risk");
  expect(researchTools.map(t=>t.name).sort()).toEqual([
    "cli","delegate","discover","evidence","fields","intelligence","measure","memory_read","memory_search","nautilus_sim","program","remember_method","skill","study"]);
  for(const tool of researchTools){
    expect(tool.description.trim()).not.toBe("");
    expect(tool.parameters).not.toHaveProperty("properties.kind");
  }
  expect(jobSchema.safeParse({kind:"program",question:"Compute",code:"pass",saveAs:{name:"one",version:"1",applies:"all"}}).success).toBe(false);
});

it("continues from the private execution outcome without treating a proposal as a fill",()=>{
  const at=Date.now(),obs={as_of:Math.floor(at/1000),scope:{pool:"one"}} as Observation;
  const m={domain:"investment",revisions:[{version:1,profile:{agent:"lead",memory:true,market:obs.scope}}],
    work:[{id:"prior",state:"done",revision:1}],
    views:[{id:"v",work:"prior",at:at-2000,revision:1,intent:{pool:"one"},
      execution:{status:"REJECTED",reason:"CAPITAL_CHANGED",orders:[]}}]} as unknown as Mandate;
  const w={id:"now"} as Work;
  expect(executionFeedback(m,w,obs)).toMatchObject({status:"REJECTED",reason:"CAPITAL_CHANGED",fills:[]});
  m.views[0].executions=[{at:at+3000,event:1,result:{status:"STOPPED",orders:[
    {client:"hidden",symbol:"BTCUSDT",reduce:true,state:"STOPPED",amount:"50",
      stopFill:{order:"hidden",quantity:"1",average:"50",realized:"-2"}}]}}];
  expect(executionFeedback(m,w,obs)?.status).toBe("REJECTED");
  obs.as_of+=5;
  const feedback=executionFeedback(m,w,obs);
  expect(feedback?.fills).toMatchObject([{stop:true,realized:"-2"}]);
  expect(JSON.stringify(feedback)).not.toContain("hidden");
  m.views[0].executions.push({at:at+4000,event:2,result:{status:"TAKE_PROFIT",orders:[
    {client:"hidden",symbol:"BTCUSDT",reduce:true,state:"TAKE_PROFIT",amount:"50",stopSide:"SELL",
      takeFill:{order:"hidden",quantity:"1",average:"55",realized:"5"}}]}});
  expect(executionFeedback(m,w,obs)?.fills).toMatchObject([{takeProfit:true,stop:false,side:"SELL",realized:"5"}]);
  expect(executionFeedback(m,{...w,trigger:"paper"},obs)).toBeUndefined();
  expect(executionFeedback(m,w,{...obs,accountGrant:{account_id:3,enabled:true,revision:1,updated:1,supported:true}})).toBeUndefined();
  expect(executionFeedback(m,{...w,replyTo:{chat:-1,account:1,title:"group"}},obs)).toBeUndefined();
  expect(executionFeedback(m,{...w,once:true},obs)).toBeUndefined();
  // The exchange receipt remains a fact if a legacy author also read the simulator.
  m.views[0].thesis="Mixed hypothesis";
  m.views[0].invalidation="Mixed rule";
  m.work[0].expanded=["paper/old"];
  const mixed=executionFeedback(m,w,obs);
  expect(mixed).toMatchObject({status:"TAKE_PROFIT",fills:[{realized:"5"}]});
  expect(JSON.stringify(mixed)).not.toContain("Mixed");
  m.work[0].trigger="paper";
  expect(executionFeedback(m,w,obs)).toBeUndefined();
  delete m.work[0].trigger;
  m.views[0].withdrawn=at;
  expect(executionFeedback(m,w,obs)).toBeUndefined();
});

it("combines adjacent read requests only and still checks the visible directory",()=>{
  const read=(ref:string)=>JSON.stringify({kind:"read",refs:[ref],reason:"Check the original."});
  const result=modelAction({text:read("a")+read("b")+read("a")},"investment");
  expect(result).toEqual({kind:"read",refs:["a","b"],reason:"Check the original."});
  if(result.kind==="read")expect(()=>readDirectory(result.refs,["a"])).toThrow(AnswerIssue);
  expect(()=>modelAction({text:read("a")+'{"kind":"report","action":"wait"}'},"investment")).toThrow(AnswerIssue);
  expect(()=>modelAction({text:read("a")+'{"kind":"nautilus_sim","action":"cancel"}'},"investment")).toThrow(AnswerIssue);
});

it("removes a newly withdrawn hint after personal recall, drops the stale prefix and gates dispatch",async()=>{
  const at=Date.now(),scope={pool:"pool",interval:900,products:[],include:[],required:[]};
  const obs={as_of:Math.floor(at/1000),scope,instruments:[],portfolio:{accounts:[]}} as unknown as Observation;
  const w:Work={id:"w",event:"ask",trigger:"ask",state:"running",at,revision:1,task:"Review changes",
    recall:{key:"index",status:"indexed",cutoff:at,items:[],
      hints:[{ref:"fact:8",summary:"withdrawn summary"},{ref:"fact:9",summary:"still allowed"}],
      timeline:[{at:"earlier",stage:"withdrawn stage",refs:["fact:8"]}]}};
  const m={domain:"investment",id:"m",owner:1,status:"active",work:[w],receipts:[],views:[],knowledge:[],
    questions:[],attachments:[],studies:[],revisions:[{version:1,profile:{agent:"lead",memory:true,goal:"Review",market:scope}}]} as unknown as Mandate;
  const other={...m,id:"other",work:[],receipts:[]};
  const objects:unknown[]=[];
  let late=false,reads=0;
  const ledger={all:()=>[m,other],artifact:(obj:unknown)=>String(objects.push(obj)),read:(id:string)=>objects[Number(id)-1],
    save:()=>{if(late && m.receipts.at(-1)?.status==="requested")other.ignoredMemory?.push({slug:"fact/9",at});}};
  const requests:ProfessionalInferenceInput[]=[];
  const host={defaults:()=>undefined,agents:()=>[{id:"lead",model:{model:"fixture"}}],
    experiences:{read:async()=>{
      if(++reads===2)other.ignoredMemory=[{slug:"fact/8",at}];
      return {items:[],used:0,status:"ready"};
    },visible:()=>true},
    infer:async(_bot:string,_model:unknown,input:ProfessionalInferenceInput)=>{
      requests.push(input);
      return {text:requests.length===1?"withdrawn reply":"current reply"};
    }} as unknown as Host;
  const kb=knowledgeBase(ledger as never,{configured:true} as never,host);
  const api=packets(ledger as never,host,kb,researchJobs(ledger as never,host,kb));
  await api.ask(m,w,obs);
  expect(JSON.stringify(requests[0].messages)).toContain("withdrawn summary");
  await api.ask(m,w,obs);
  expect(JSON.stringify(requests[1].messages)).not.toMatch(/withdrawn summary|withdrawn stage|withdrawn reply|fact:8/);
  expect(JSON.stringify(requests[1].messages)).toContain("still allowed");
  const safe=readableMandate(m,[other]);
  expect(knownArtifact(safe,m.receipts[0].input!)).toBe(false);
  expect(knownArtifact(safe,m.receipts[0].result!)).toBe(false);
  expect(knownArtifact(safe,m.receipts[1].input!)).toBe(true);
  expect(knownArtifact(safe,m.receipts[1].result!)).toBe(true);
  expect(JSON.stringify(m.receipts)).not.toMatch(/withdrawn summary|withdrawn stage/);
  late=true;
  await expect(api.ask(m,w,obs)).rejects.toThrow();
  expect(requests).toHaveLength(2);
});

it("drops an unverified original, its timeline and prefix until fresh verification, preserving owner history",async()=>{
  const at=Date.now(),scope={pool:"pool",interval:900,products:[],include:[],required:[]};
  const obs={as_of:Math.floor(at/1000),scope,instruments:[],portfolio:{accounts:[]}} as unknown as Observation;
  const text="source body",revision=createHash("sha256").update(text).digest("hex");
  const w:Work={id:"w",event:"ask",trigger:"ask",state:"running",at,revision:1,task:"Review facts",
    recall:{key:"index",status:"read",cutoff:at,items:[{ref:"alias",source:"topic",remote:"8",text,at,domain:"shared",
      external:{kind:"fact",slug:"topic",title:"topic",revision}}],
      hints:[{ref:"fact:8",summary:"source summary"}],timeline:[{at:"prior",stage:"source chronology",refs:["fact:8"]}]}};
  const m={domain:"investment",id:"m",owner:1,status:"active",work:[w],receipts:[],views:[],knowledge:[],
    questions:[],attachments:[],studies:[],revisions:[{version:1,profile:{agent:"lead",memory:true,goal:"Review",market:scope}}]} as unknown as Mandate;
  const objects:unknown[]=[],requests:string[]=[];
  const ledger={all:()=>[m],artifact:(obj:unknown)=>String(objects.push(obj)),read:(key:string)=>objects[Number(key)-1],save:vi.fn()};
  const host={defaults:()=>undefined,agents:()=>[{id:"lead",model:{model:"fixture"}}],
    infer:async(_bot:string,_model:unknown,input:ProfessionalInferenceInput)=>{
      requests.push(JSON.stringify(input.messages));
      return {text:"source reply "+requests.length};
    }} as unknown as Host;
  const activeWorldFact=vi.fn().mockResolvedValueOnce({text}).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({text});
  const kb=knowledgeBase(ledger as never,{configured:true,activeWorldFact} as never,host);
  const api=packets(ledger as never,host,kb,researchJobs(ledger as never,host,kb));
  await api.ask(m,w,obs);
  expect(requests[0]).toContain("source body");
  expect(requests[0]).toContain("source chronology");
  await api.ask(m,w,obs);
  expect(requests[1]).not.toMatch(/source body|source summary|source chronology|source reply 1|fact:8/);
  expect(knownArtifact(readableMandate(m),m.receipts[0].input!)).toBe(true);
  await api.ask(m,w,obs);
  expect(requests[2]).toContain("source body");
  expect(requests[2]).not.toContain("source reply 1");
  expect(activeWorldFact).toHaveBeenCalledTimes(3);
});

it("refuses active and restart recovery of an untagged response when its sole body is revoked during verification",async()=>{
  const at=Date.now(),scope={pool:"pool",interval:900,products:[],include:[],required:[]};
  const source={ref:"alias",source:"topic",text:"withdrawn body",remote:"8",at,domain:"shared" as const,
    external:{kind:"fact" as const,slug:"topic",title:"topic",revision:"old"}};
  const w:Work={id:"w",event:"ask",trigger:"ask",state:"running",at,revision:1,task:"Check evidence",savedReport:"r",
    recall:{key:"index",status:"read",cutoff:at,items:[source]}};
  const m={domain:"investment",id:"m",owner:1,status:"active",work:[w],views:[],knowledge:[],
    receipts:[{id:"r",work:w.id,at,kind:"model",action:"old",status:"received",input:"request",result:"response"}],
    questions:[],attachments:[],studies:[],revisions:[{version:1,profile:{agent:"lead",memory:true,market:scope}}]} as unknown as Mandate;
  const payload={messages:[{role:"user",content:JSON.stringify({available:["alias"],shown:{alias:source},pending:[],results:[]})}]};
  const read=vi.fn((key:string)=>key==="request"?payload:{text:JSON.stringify({kind:"read",refs:["alias"],reason:"Read evidence."})});
  const ledger={all:()=>[m],save:vi.fn(),read};
  const host={available:()=>false,defaults:()=>undefined,agents:()=>[]} as unknown as Host;
  const activeWorldFact=vi.fn(async()=>null);
  const kb=knowledgeBase(ledger as never,{configured:true,activeWorldFact} as never,host);
  const api=packets(ledger as never,host,kb,researchJobs(ledger as never,host,kb));
  await expect(api.recover(m,w)).rejects.toThrow(/Recall scope/);
  expect(activeWorldFact).toHaveBeenCalledOnce();
  expect(read.mock.calls.flat()).not.toContain("response");
  delete m.receipts[0].recallSources;
  const runtime=runner(ledger as never,host,kb,{tick:vi.fn()} as never);
  try{
    runtime.start();
    expect(w.state).toBe("blocked");
    expect(w.savedReport).toBeUndefined();
  } finally {runtime.stop();}
  expect(m.receipts[0]).toMatchObject({input:"request",result:"response"});
  delete w.recall;
  w.savedReport="r";
  m.receipts[0].recallSuppressed=true;
  read.mockClear();
  await expect(api.recover(m,w)).rejects.toThrow(/Recall scope/);
  expect(read).not.toHaveBeenCalled();
});

it("preserves the exact prefix and ordered tool IDs through restart, and resets on a boundary change",()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-prefix-"));
  try{
    const ledger=newLedger(root);
    const w={id:"work",state:"running",revision:1,event:"scan"} as Work;
    const m={receipts:[],work:[w]} as unknown as Mandate;
    const firstData={identity:{botId:"a",version:"one"},domain:"investment",scope:{products:["BTC"]},available:["file"],
      shown:{price:2},pending:[],results:[],now:"first",observedAt:1,triggeredBy:{cause:"market"}};
    const first=conversation(ledger,m,w,"guide",firstData,"v1");
    expect(Object.keys(JSON.parse(first[1].content)).slice(-4)).toEqual(["observedAt","shown","triggeredBy","now"]);
    const toolCalls=["one","two"].map((id,n)=>({id,name:"fields",arguments:JSON.stringify({
      product:"BTC",group:"bars",fields:[n?"o":"c"]})}));
    for(const c of toolCalls){
      const job=jobSchema.parse({kind:c.name,...JSON.parse(c.arguments)});
      m.work.push({...w,parent:w.id,id:c.id,stage:"fields",state:"done",snapshot:"frozen",
        event:"job:work:"+fingerprint({job,source:"frozen"})});
    }
    m.receipts.push({kind:"model",id:"r",status:"received",work:w.id,action:"step",at:1,promptBoundary:"v1",
      input:ledger.artifact({messages:first}),result:ledger.artifact({text:"",toolCalls})});
    const next={...firstData,now:"second",results:[{ref:"two",value:2},{ref:"one",value:1}],shown:{price:2,volume:3}};
    const second=conversation(newLedger(root),m,w,"guide",next,"v1");
    expect(second.slice(0,first.length)).toEqual(first);
    expect(second.map(t=>t.role)).toEqual(["system","user","assistant","tool","tool","user"]);
    expect(second[2]).toMatchObject({tool_calls:[{id:"one"},{id:"two"}]});
    expect(second[3]).toMatchObject({tool_call_id:"one",content:JSON.stringify(next.results[1])});
    expect(second[4]).toMatchObject({tool_call_id:"two",content:JSON.stringify(next.results[0])});
    expect(JSON.parse(second.at(-1)!.content)).toEqual({delta:true,now:"second",observedAt:1,shown:{volume:3}});
    expect(packetSnapshot(second)).toMatchObject({now:"second",shown:{price:2,volume:3},results:[{ref:"one"},{ref:"two"}]});
    expect(conversation(ledger,m,w,"guide",next,"v2")).toHaveLength(2);
    expect(conversation(ledger,m,w,"guide",{...next,available:[]},"v1")).toHaveLength(2);
    const memory={reportRefs:["doc"],hints:[{ref:"doc",text:"evidence ".repeat(40)}],used:12,notice:"old"};
    const withMemory={...firstData,memory};
    const prior=conversation(ledger,m,w,"guide",withMemory,"v2");
    m.receipts[0].input=ledger.artifact({messages:prior});
    const delta=conversation(ledger,m,w,"guide",{...next,memory:{...memory,used:15,notice:undefined}},"v1");
    expect(JSON.parse(delta.at(-1)!.content).memoryDelta).toEqual({set:{used:15},clear:["notice"]});
    expect(packetSnapshot(delta).memory).toEqual({reportRefs:["doc"],hints:memory.hints,used:15});
    expect(conversation(ledger,m,w,"guide",{...next,memory:{reportRefs:[]}},"v1")).toHaveLength(2);
    m.receipts[0].input=ledger.artifact({messages:first});
    expect(conversation(ledger,m,w,"updated soul",next,"v1")).toHaveLength(2);
    const more=conversation(ledger,m,w,"guide",{...next,available:["one","file","two"]},"v1");
    expect(JSON.parse(more.at(-1)!.content)).toMatchObject({moreAvailable:["one","two"]});
    expect(packetSnapshot(more).available).toEqual(["file","one","two"]);
    expect(packetSnapshot([...first,{role:"user",content:'{"shown":{"fresh":true}}'}]).shown).toEqual({fresh:true});
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("keeps capabilities stable across patrol and planning with the page default when no preference is saved",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-routine-"));
  try{
    const ledger=newLedger(root),at=Date.now();
    const scope={pool:"pool",interval:900,include:["bars","news"],products:["BTC"],required:[]};
    const obs={as_of:Math.floor(at/1000),scope,instruments:[],portfolio:{accounts:[]}} as unknown as Observation;
    const w={id:"w",event:"scan",trigger:"condition",task:"情报与成交量",at,revision:1,state:"running",snapshot:ledger.artifact(obs)} as Work;
    const m={domain:"investment",id:"m",owner:1,questions:[],knowledge:[],attachments:[],receipts:[],studies:[],
      revisions:[{version:1,profile:{agent:"lead",memory:true,goal:"本人目标",constraints:"只观察",market:scope}}],
      status:"active",work:[w,{...w,id:"watch",state:"waiting",wake:{kind:"condition",product:"BTC",reason:"检查放量".repeat(60)}}],
      views:[{id:"prior",work:"old",action:"wait",claim:"假突破",thesis:"Check liquidity",invalidation:"Thin tape",
        risk:{status:"OK",positions:["omit"]},change:"omit",at:at-30,revision:1,uses:[]}] } as unknown as Mandate;
    m.topics=["first","other","unrelated"].map(id=>({id,version:2,work:"old",asset:id==="unrelated"?"CRYPTO/ETH":"CRYPTO/BTC",
      status:"waiting",question:"flow?",reason:"retest",updated:at-1,refs:["private-old-ref"],questionId:id,
      hypothesis:"breakout "+id,counter:"thin volume",condition:"flow returns",invalidation:"break fails"}));
    w.anchors=["first","other"];
    expect(question(m,w,obs)).toMatch(/breakout first.*breakout other/i);
    expect(question(m,w,obs)).not.toContain("unrelated");
    const context=workContext(m,w,obs);
    expect(context.limits).toBe("只观察");
    expect(context.prior).toEqual({id:"prior",action:"wait",claim:"Check liquidity",invalidation:"Thin tape",risk:{status:"OK"}});
    expect(context.monitors[0].condition?.reason).toBe("volume");
    for(let i=0;i<7;i++)m.work.push({...w,id:"armed-"+i,state:"waiting",wake:{
      kind:"condition",reason:"检查阈值".repeat(60),interval:180,product:"BTC",
      rule:{metric:"close",threshold:100+i,window:1,operator:"gte"}}});
    const inputs:ProfessionalInferenceInput[]=[];
    const host={defaults:()=>undefined,agents:()=>[{id:"lead",model:{model:"m"}},{id:"peer",name:"P",canDelegate:true},
        {id:"paused",name:"X",canDelegate:false}],identity:()=>({botId:"lead",version:"v1",soul:"Role definition."}),
      cli:()=>["custom"],infer:async(_bot:string,_m:unknown,input:ProfessionalInferenceInput)=>{
        inputs.push(input);return {text:"{}"};
      }} as unknown as Host;
    const filter=vi.fn(()=>[{id:"paused",name:"X"}]);
    expect(collaboratorsFor(host,"lead",{filterAllowedCollaborators:filter})).toEqual([]);
    expect(collaboratorsFor(host,"lead",{})).toEqual([{id:"peer",name:"P"}]);
    const resolved={departmentBot:(id:string)=>({id,section:"Investing",chiefOfStaff:id==="lead"}),
      departmentReach:"chiefs" as const,filterAllowedCollaborators:filter};
    filter.mockReturnValueOnce([{id:"peer",name:"P"},{id:"paused",name:"X"}]);
    expect(collaboratorsFor(host,"lead",resolved)).toEqual([{id:"peer",name:"P"}]);
    expect(filter).toHaveBeenLastCalledWith("lead",expect.arrayContaining([
      expect.objectContaining({id:"lead",section:"Investing",chiefOfStaff:true})]),"chiefs");
    expect(departmentMember(host.agents()[0],{departmentBot:()=>({id:"somebody-else"})})).toBeUndefined();
    expect(collaboratorsFor(host,"lead",{...resolved,departmentBot:()=>undefined})).toEqual([]);
    const client={configured:true,worldIndex:vi.fn(async()=>({items:[],skills:[],budgetUsed:0})),search:vi.fn()};
    const kb=knowledgeBase(ledger,client as never,host);
    const packet=packets(ledger,host,kb,researchJobs(ledger,host,kb));
    await packet.ask(m,w,obs);
    expect(inputs[0].tools?.map(t=>t.name)).toEqual(expect.arrayContaining(["evidence","fields","intelligence","memory_search","memory_read","program","measure","study","cli","delegate","discover"]));
    expect(inputs[0].messages[0].content).toContain("Style: "+styleGuide.aggressive);
    expect(inputs[0].tools?.some(t=>t.name==="nautilus_sim")).toBe(false);
    expect(modelAction({text:"",toolCalls:[{name:"nautilus_sim",arguments:'{"action":"state"}'}]},"investment"))
      .toEqual({kind:"nautilus_sim",request:{action:"state"}});
    expect(JSON.parse(inputs[0].messages[1].content).capabilities.cli).toEqual(["custom"]);
    const fields=inputs[0].tools?.find(t=>t.name==="fields");
    expect(fields?.parameters).toHaveProperty("properties.source");
    expect(JSON.parse(inputs[0].messages[1].content).access).toEqual({read:"available"});
    expect(inputs[0].messages[0].content).toContain("Role definition.");
    const {monitors,available,topics,monitorPolicy}=JSON.parse(inputs[0].messages[1].content);
    expect(monitorPolicy.nextRefs).toEqual([]);
    expect(monitorPolicy.editIds).toEqual([]);
    expect(topics[0]).toMatchObject({hypothesis:"breakout first",counter:"thin volume",condition:"flow returns",invalidation:"break fails",version:2});
    expect(topics[1].hypothesis).toBe("breakout other");
    expect(topics[2].hypothesis).toBeUndefined();
    expect(topics[0]).not.toHaveProperty("refs");
    expect(monitors).toHaveLength(8);
    expect(monitors.at(-1)).toEqual({readOnly:true,product:"BTC",interval:180,brief:"close[1] gte 106"});
    for(const item of monitors)expect(item.brief).toMatch(/^[\x20-\x7E]{1,60}$/);
    expect(available).toContain("directory.monitors");
    expect(client.search).not.toHaveBeenCalled();
    m.questions.push({id:"study",event:"plan:w",text:"Explain this change",at});
    await packet.ask(m,w,obs);
    expect(inputs[1].tools).toEqual(inputs[0].tools);
    expect(inputs[1].messages.slice(0,2)).toEqual(inputs[0].messages);
    host.simulation=()=>"trade";
    const connected=researchJobs(ledger,host,kb);
    const dangling={id:"read",work:w.id,at,kind:"tool" as const,action:"snapshot",status:"requested",input:ledger.artifact(scope)};
    const order={...dangling,id:"sim",action:"nautilus_sim"};
    m.receipts.push(dangling,order);
    interruptReads(m,w);
    interruptReads(m,w);
    expect(m.receipts.filter(r=>r.ref==="read")).toHaveLength(1);
    expect(dangling.status).toBe("interrupted");
    expect(dangling).not.toHaveProperty("elapsedMs");
    expect(order.status).toBe("requested");
    host.tool=vi.fn(async()=>obs) as Host["tool"];
    await connected.tool(m,w,"snapshot",scope);
    expect(m.receipts.at(-1)).toMatchObject({ref:"read",status:"returned"});
    const state={kind:"nautilus_sim",request:{action:"state"}} as const;
    for(const trigger of ["condition","scan","ask","review","research","paper"])
      expect(connected.simulationAccess(m,{...w,trigger})).toBeUndefined();
    expect(()=>connected.handoff(m,w,[state],{})).toThrow(AnswerIssue);
    const lead=ROLE_IDS.investChief;
    m.revisions[0].profile.agent=lead;
    host.investmentLead=()=>lead;
    host.agents=()=>[{id:lead,name:"Chief",canDelegate:false,model:{instanceId:"local",model:"m"}}];
    host.identity=undefined;
    const reviewAt=at+60000;
    m.topics[0].reviewAt=reviewAt;
    m.work.push({...w,id:"timer",state:"waiting",trigger:"review",observationOnly:true,
      wake:{kind:"time",reason:"Review later",at:reviewAt}},
      {...w,id:"owned",state:"waiting",wake:{kind:"time",reason:"Follow up",at:reviewAt+5000}});
    w.activeRead=["directory.monitors","directory.topics"];
    await packet.ask(m,w,obs);
    const ordinary=packetSnapshot(inputs[2].messages);
    expect(ordinary).toMatchObject({monitorPolicy:{nextRefs:[],editIds:["owned"]}});
    expect(ordinary.monitors).toContainEqual(expect.objectContaining({id:"owned"}));
    expect(ordinary.shown["directory.monitors"]).toContainEqual(expect.objectContaining({id:"owned"}));
    expect(ordinary.shown["directory.monitors"]).toContainEqual(expect.objectContaining({
      readOnly:true,condition:expect.objectContaining({kind:"time",at:new Date(reviewAt).toISOString()})}));
    expect(JSON.stringify(ordinary.shown["directory.monitors"])).not.toContain('"id":"timer"');
    expect(ordinary.shown["directory.topics"]).toContainEqual(expect.objectContaining({
      id:"first",reviewAt:new Date(reviewAt).toISOString()}));
    delete w.activeRead;
    expect(ordinary).toMatchObject({evidenceDomain:"live",liveMode:{eligible:false}});
    expect(ordinary.capabilities).not.toHaveProperty("simulation");
    expect(inputs[2].tools?.map(t=>t.name)).not.toContain("nautilus_sim");
    expect(JSON.stringify(inputs[2].messages)).not.toMatch(/nautilus_sim|Check paper positions/);
    expect(connected.simulationAccess(m,w)).toBeUndefined();
    const parent={...m.views[0],id:"source",work:w.id};
    m.views.push(parent);
    w.state="done";
    const purpose="Compare stop fills against the quoted spread.";
    const exp=connected.requestExperiment(m,w,parent,purpose)!;
    expect(exp.id).not.toBe(w.id);
    expect(connected.requestExperiment(m,w,parent,purpose)).toBe(exp);
    expect(exp).toMatchObject({trigger:"paper",task:purpose,original:parent.id,observationOnly:true});
    expect(connected.simulationAccess(m,exp)).toBe("trade");
    host.investmentLead=()=>undefined;
    expect(connected.simulationAccess(m,exp)).toBe("read");
    host.investmentLead=()=>lead;
    expect(connected.simulationAccess(m,{...exp,revision:0})).toBeUndefined();
    expect(connected.simulationAccess(m,{...exp,replyTo:{chat:-1,account:1,title:"group"}})).toBeUndefined();
    expect(connected.simulationAccess({...m,status:"paused"},exp)).toBeUndefined();
    expect(connected.simulationAccess({...m,owner:2},exp)).toBeUndefined();
    expect(connected.simulationAccess(m,{...exp,paperExperiment:{...exp.paperExperiment!,access:"read"}})).toBe("read");
    expect(connected.requestExperiment(m,w,parent,"模拟试验")).toBeUndefined();
    expect(connected.requestExperiment(m,{...w,observationOnly:true},parent,purpose)).toBeUndefined();
    exp.state="running";
    await packet.ask(m,exp,obs);
    const prompt=packetSnapshot(inputs[3].messages);
    expect(inputs[3].tools?.map(t=>t.name)).toEqual(["nautilus_sim"]);
    expect(prompt).toMatchObject({evidenceDomain:"paper",capabilities:{simulation:{access:"trade"}}});
    for(const key of ["liveMode","reserve","prior","tradeList","memory","monitors"])
      expect(prompt).not.toHaveProperty(key);
    expect(prompt.shown).not.toHaveProperty("capital");
    expect(()=>connected.handoff(m,exp,[{kind:"memory_search",query:"private"}],{})).toThrow(AnswerIssue);
    host.simulation=()=>"read";
    expect(connected.simulationAccess(m,exp)).toBe("read");
    connected.handoff(m,exp,[state,state],{});
    expect(exp.dependencies).toHaveLength(1);
    const first=m.work.find(row=>row.id===exp.dependencies![0])!;
    first.state="done";
    connected.settle(m,first);
    expect(exp.state).toBe("ready");
    exp.state="running";
    await packet.ask(m,exp,obs);
    connected.handoff(m,exp,[state],{});
    expect(exp.dependencies).toHaveLength(1);
    expect(exp.dependencies![0]).not.toBe(first.id);
    const second=m.work.find(row=>row.id===exp.dependencies![0])!;
    second.state="done";
    connected.settle(m,second);
    const priorQuestions=m.questions.length,priorWatches=m.work.filter(a=>a.wake).length;
    delete exp.savedReport;
    host.available=()=>false;
    host.notify=vi.fn();
    host.tool=vi.fn();
    host.infer=vi.fn(async()=>({text:JSON.stringify({kind:"report",action:"unresolved",claim:"尚无模拟结果",
      next:{kind:"none",reason:"Insufficient paper evidence"}})}));
    const learn=vi.spyOn(kb,"learn");
    const runtime=runner(ledger,host,kb,{tick:()=>{}} as never);
    try {
      runtime.start();
      host.available=()=>true;
      await runtime.pump(m);
    }finally{
      runtime.stop();
    }
    expect(exp.state).toBe("done");
    expect(m.views.at(-1)).toMatchObject({work:exp.id,action:"unresolved",reviewed:parent.id});
    expect(currentDecision(m)).toBe(parent);
    expect(m.questions).toHaveLength(priorQuestions);
    expect(m.work.filter(a=>a.wake)).toHaveLength(priorWatches);
    expect(host.tool).not.toHaveBeenCalled();
    expect(host.notify).not.toHaveBeenCalled();
    expect(learn).not.toHaveBeenCalled();
    parent.withdrawn=Date.now();
    expect(connected.simulationAccess(m,exp)).toBeUndefined();
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("allows triage only for the scan's own prompt with current, complete market data",async()=>{
  const work={id:"s",revision:1,event:"scan:frozen",trigger:"scan",task:"Check new facts",question:"auto",
    original:"prior",state:"running",at:1} as Work;
  const book={questions:[{id:"auto",event:work.event,text:work.task,view:work.original,at:1}],receipts:[],work:[work]} as unknown as Mandate;
  const obs={as_of:1820,scope:{interval:900},portfolio:{status:"AVAILABLE",positions:[],orders:[]},instruments:[{
    product:{id:"BTC",market:"CRYPTO"},data:{
      bars:[{source:"A",close_at:900,available_at:901,c:100},
        {source:"A",close_at:1800,available_at:1802,flow_available_at:1805,c:100.1,taker_buy_ratio:0.51}],
      derivatives:[{source:"A",available_at:902,open_interest:10,funding_rate:0.0002},
        {source:"A",available_at:1803,open_interest:10.01,funding_rate:0.0002}]}}]} as unknown as Observation;
  const gate=vi.fn(()=>({skip:true,reason:"no material changes",deltas:{priceMovePct:0.1}}));
  const hooks={shouldSkipIdleScan:gate};
  expect(await quietScan(book,work,obs,{})).toBeUndefined();
  const trace={record:vi.fn(),infer:vi.fn()};
  expect(await quietScan(book,work,obs,hooks,trace)).toMatchObject({kind:"idle"});
  expect(trace.record).toHaveBeenCalledWith({outcome:"idle",reason:"deterministic"});
  expect(gate).toHaveBeenCalledWith(expect.objectContaining({currentPrice:100.1,priorPrice:100,takerBuyRatio:0.51}));
  for(const changed of [{trigger:"condition" as const},{question:"owner"},{scanEvents:[{kind:"news"}] as Work["scanEvents"]}])
    expect(await quietScan(book,{...work,...changed},obs,hooks)).toBeUndefined();
  expect(await quietScan(book,work,{...obs,portfolio:{...obs.portfolio,positions:[{}]}},hooks)).toBeUndefined();
  expect(await quietScan(book,work,{...obs,as_of:1804},hooks)).toBeUndefined();
  expect(await quietScan(book,work,{...obs,discovery:{events:[{kind:"news"}]} as Observation["discovery"]},hooks)).toBeUndefined();
  expect(await quietScan(book,work,{...obs,portfolio:{...obs.portfolio,status:"STALE"}},hooks)).toBeUndefined();
  const scout=vi.fn(async()=>({verdict:"quiet" as const,modelTier:"lightweight" as const,summaryEn:"No change.",citedRefs:["0.bars"]}));
  expect(await quietScan(book,work,obs,{marketScout:scout})).toMatchObject({kind:"scout"});
  expect(scout).toHaveBeenCalledWith(expect.not.objectContaining({portfolio:expect.anything()}));
  scout.mockResolvedValueOnce({verdict:"quiet",modelTier:"lightweight",summaryEn:"Unknown",citedRefs:["invented"]});
  expect(await quietScan(book,work,obs,{marketScout:scout})).toBeUndefined();
  expect(await quietScan(book,work,obs,{marketScout:async()=>{throw Error("offline");}})).toBeUndefined();
  book.questions.push({id:"due",event:"outcome:prior",view:"prior",text:"Check against evidence",at:1});
  expect(await quietScan(book,work,obs,hooks,trace)).toBeUndefined();
  expect(trace.record).toHaveBeenLastCalledWith({outcome:"bypass",reason:"due_review"});
  expect(gate).toHaveBeenCalledOnce();
});

it("requires the investment protocol without inferring an action or changing life reports",()=>{
  const input={kind:"report",action:"wait",claim:"观察",next:{kind:"scan",reason:"Watch flow"}};
  const submit=(overrides:object)=>modelAction({text:JSON.stringify({...input,...overrides})},"investment");
  for(const action of ["wait","hold","propose","unresolved"])expect(submit({action})).toMatchObject({action});
  for(const [overrides,code] of [
    [{kind:"decision"},"report_kind"],[{action:"deliver"},"report_action"],[{action:"learn"},"report_action"],
    [{next:{...input.next,monitors:[]}},"monitor_shape"],[{next:{...input.next,interval:180}},"scan_shape"],
  ] as const)expect(()=>submit(overrides)).toThrow(expect.objectContaining({code}));
  const text=JSON.stringify({...input,action:"deliver"});
  expect(modelAction({text})).toMatchObject({action:"deliver"});
  const failure=diagnose(new AnswerIssue("format","Invalid action",[],"report_action","action"),"parse","r");
  expect(failure).toMatchObject({category:"protocol",stage:"parse",field:"action",original:"r"});
  expect(conflictingExample(instructions+investmentGuide,{text},failure)).toBe(false);
  expect(conflictingExample('Guide\n{"kind":"report","action":"deliver","claim":"owner summary"}',{text},failure)).toBe(true);
  expect(diagnose(new Error("unknown"),"execution").category).toBe("external");
});

it("keeps directory, memory, later and field source keys separate",()=>{
  const access={read:"available" as const,memory:["doc"],sources:["extra"]};
  const fields=jobSchema.parse({kind:"fields",group:"bars",fields:["c"],product:"BTC",source:"extra"});
  expect(()=>checkAccess(fields,access)).not.toThrow();
  expect(()=>checkAccess({...fields,source:"wake.window"} as typeof fields,access)).toThrow(/snapshot/);
  expect(()=>checkAccess({...fields,sourceMode:"later"} as typeof fields,access)).toThrow(/later/);
  expect(()=>checkAccess({kind:"memory_read",ref:"q"},access)).toThrow(/access.memory/);
  expect(()=>readDirectory(["file","q"],["file"])).toThrow(/available/);
  expect(readDirectory(["file","file"],["file"])).toEqual(["file"]);
});

it("packs repeated field rows losslessly without inventing values for sparse columns",()=>{
  const rows=Array.from({length:20},(_,i)=>({source:"venue",unit:"USD",available_at:i+1,close_at:i,price:i===5?null:i*3}));
  const packed=compactFields({rows}).rows as {columns:string[];constants:object;values:unknown[][]};
  expect(JSON.stringify(packed).length).toBeLessThan(JSON.stringify(rows).length);
  expect(packed.values.map(row=>({...packed.constants,...Object.fromEntries(packed.columns.map((key,i)=>[key,row[i]]))}))).toEqual(rows);
  const sparse={rows:[...rows,{source:"other"}]};
  expect(compactFields(sparse)).toBe(sparse);
});

it("keeps tool schemas byte-identical after evidence delivery and defers heavy discovery in research mode",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-cache-stable-"));
  try{
    const ledger=newLedger(root),at=Date.now();
    const scope={pool:"pool",interval:900,include:["bars","news"],products:["BTC"],required:[]};
    const heavyEvents=Array.from({length:6},(_,i)=>({
      id:`ev-${i}`,kind:"news",products:["BTC"],source:"feed",ref:`r-${i}`,
      title:`Headline ${i}`,summary:"Detailed Chinese summary ".repeat(40),
      invalidation:["Long invalidation clause ".repeat(20)],at:Math.floor(at/1000)-60,available_at:Math.floor(at/1000)-30,
    }));
    const obs={id:"snap-1",as_of:Math.floor(at/1000),scope,instruments:[],portfolio:{accounts:[{id:1}]},
      discovery:{coverage:{},gaps:[],events:heavyEvents,universe:[{id:"BTC",base:"BTC",market:"CRYPTO",venue:"binance",currency:"USDT",kind:"PERPETUAL"}],next_offset:0,reasons:{}}} as unknown as Observation;
    const snapHash=ledger.artifact(obs);
    const w={id:"w",event:"resume:1",trigger:"resume",task:"Review",at,revision:1,state:"running",snapshot:snapHash} as Work;
    const m={domain:"investment",id:"m",owner:1,questions:[],knowledge:[],attachments:[],receipts:[],studies:[],
      revisions:[{version:1,profile:{agent:"lead",memory:true,goal:"Goal",constraints:"Observe only",market:scope}}],
      status:"active",work:[w],views:[]} as unknown as Mandate;
    const inputs:ProfessionalInferenceInput[]=[];
    const host={defaults:()=>undefined,agents:()=>[{id:"lead",name:"Lead",model:{instanceId:"p",model:"m"},canDelegate:false}],
      identity:()=>({botId:"lead",version:"v1",soul:"Role."}),cli:()=>[],
      infer:async(_bot:string,_m:unknown,input:ProfessionalInferenceInput)=>{inputs.push(input);return {text:"{}"};}} as unknown as Host;
    const client={configured:true,worldIndex:vi.fn(async()=>({items:[],skills:[],budgetUsed:0})),search:vi.fn()};
    const kb=knowledgeBase(ledger,client as never,host);
    const packet=packets(ledger,host,kb,researchJobs(ledger,host,kb));

    await packet.ask(m,w,obs);
    const firstPayload=JSON.parse(inputs[0].messages[1].content);
    expect(firstPayload.available).toContain("discovery");
    expect(firstPayload.shown.discovery.read).toBe("discovery");
    expect(firstPayload.shown.discovery.headlines).toHaveLength(6);
    expect(firstPayload.shown.discovery.events).toBeUndefined();

    // Deliver a same-cutoff evidence child: tools must remain byte-identical across turns.
    const extraObs={...obs,origin:"snap-1",instruments:[]} as unknown as Observation;
    m.work.push({id:"ev-child",parent:"w",stage:"evidence",state:"done",revision:1,snapshot:snapHash,artifact:ledger.artifact(extraObs),at,event:"job:w:1",task:"ev"} as Work);
    await packet.ask(m,w,obs);
    expect(JSON.stringify(inputs[1].tools)).toBe(JSON.stringify(inputs[0].tools));
    expect(inputs[1].messages.slice(0,2)).toEqual(inputs[0].messages);
    expect((packetSnapshot(inputs[1].messages) as {access?:{sources?:string[]}}).access?.sources).toEqual(["ev-child"]);

    // Explicitly reading discovery returns the full events payload.
    w.activeRead=["discovery"];
    await packet.ask(m,w,obs);
    const readPayload=packetSnapshot(inputs[2].messages) as {shown?:{discovery?:{events?:unknown[]}}};
    expect(readPayload.shown?.discovery?.events).toHaveLength(6);
  }finally{rmSync(root,{recursive:true,force:true});}
});
