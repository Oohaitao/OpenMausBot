import {createHash} from "node:crypto";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it,vi} from "vitest";
import type {Mandate,Observation,RecallItem,Report,Work} from "../../shared/agency.ts";
import {memoryEpoch,memoryStartMs} from "../memory-epoch.ts";
import {macroEntity} from "./memory-sources.ts";
import type {Host} from "./host.ts";
import {current,newLedger} from "./ledger.ts";
import {investmentAgenda,ownerRequest,personalDecision,priorCounterexample} from "./continuity.ts";
import {packetSnapshot} from "./packet.ts";
import {knowledgeBase} from "./knowledge.ts";
import {runner} from "./runner.ts";
import {offerReview,reviewWork} from "./work-review.ts";
import {observeSignals,priorSignals,signalWindow} from "./outcome.ts";
import {executionLessons,learned,synthesize} from "./learning.ts";

const slug="openmausbot/memory/long-term/";
const at=Date.now()-60000;
const emptyIndex=async()=>({items:[],skills:[],budgetUsed:0});
const market={pool:"one",products:["BTC"],interval:900,include:["bars"],required:[]};
const product={id:"BTC",market:"CRYPTO",symbol:"BTCUSDT",venue:"binance",kind:"PERPETUAL",currency:"USDT"};
function fixture(root:string) {
  const ledger=newLedger(root);
  const obs={as_of:Math.floor(at/1000),scope:market,portfolio:{accounts:[{id:7}]},instruments:[{product,data:{bars:[]}}]} as unknown as Observation;
  const w={id:"work",task:"评估流动性",event:"ask",revision:1,at,state:"ready",snapshot:ledger.artifact(obs),once:true} as Work;
  const m={id:"m",owner:1,domain:"investment",status:"active",work:[w],views:[],attachments:[],receipts:[],
    questions:[],knowledge:[],studies:[],revisions:[{version:1,profile:{goal:"判断风险",agent:"i",memory:true,market}}]} as unknown as Mandate;
  ledger.save(m);
  return {ledger,m,w,obs};
}

it("keeps a later refutation on the reviewed hypothesis without counting it twice or discarding actual fills",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-assessment-"));
  try {
    const {ledger,m,w,obs}=fixture(root);
    let n=0;
    const tool=vi.fn(async()=>({id:String(++n),entity:"alpha-adaptive-account-7",requestId:"req"+n,status:"inserted"}));
    const kb=knowledgeBase(ledger,{configured:true,writable:true} as never,{tool} as unknown as Host);
    const prior={id:"first",at,work:w.id,snapshot:w.snapshot,claim:"待验证假设",uses:[],
      outcome:{status:"MARKET_ONLY",assessedAt:at+1}} as unknown as Report;
    const review={ref:"due",result:"refuted" as const,refs:["0.focus"],reason:"新证据否定原假设",lesson:"The reversal invalidated the original hypothesis."};
    const v={id:"current",previous:"second",work:"next",at:at+3,snapshot:w.snapshot,
      uses:[{ref:"due",use:"adopt",reason:"对照原假设"}],assessments:[review]} as unknown as Report;
    m.work.push({...w,id:v.work,once:false});
    m.views.push(prior,{...prior,id:"second",at:at+2},v);
    m.questions.push({id:"due",event:"outcome:first",view:prior.id,text:"检查假设",at:at+1});
    const hypothesis=await kb.publish(m,prior,"Original hypothesis");
    const fill=await kb.publish(m,prior,"Actual fill",undefined,{domain:"account",layer:"MEDIUM_TERM",sources:[prior.id,"live-1-1"]});
    tool.mockClear();
    await kb.learn(m,{...v,assessments:[{...review,result:"inconclusive"}]},obs);
    await kb.learn(m,v,{...obs,scope:{...obs.scope,pool:"another"}});
    expect(hypothesis.reviewRequired).toBeUndefined();
    expect(tool).not.toHaveBeenCalled();
    await kb.learn(m,v,obs);
    await kb.learn(m,{...v,id:"later",assessments:[{...review,ref:prior.id}]},obs);
    expect(hypothesis.reviewRequired).toBeTruthy();
    expect(hypothesis.observations).toHaveLength(1);
    expect(fill.reviewRequired).toBeUndefined();
    expect(tool).toHaveBeenCalledOnce();
    const fact=m.knowledge.at(-1)!;
    expect(fact.evidence).toMatchObject({domain:"account",layer:"MEDIUM_TERM",sources:expect.arrayContaining([prior.id,v.id,"0.focus"])});
    expect(fact.text).toContain(review.lesson);
    expect(fact.text).not.toContain(review.reason);
  } finally {rmSync(root,{recursive:true,force:true});}
});

it("resolves an author's closed evidence after restart without creating work or admitting other subjects",()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-closed-evidence-"));
  try{
    const {ledger,m,w}=fixture(root);
    Object.assign(w,{state:"done",once:false,context:market});
    const past={id:"old",work:w.id,revision:1,at:at-1000,claim:"OI alone predicts direction",counter:"Check flows",
      subjects:[{id:"flow",version:1,work:w.id}],outcome:{evidence:"proof",status:"MARKET_ONLY",assessedAt:at,
        baseline:"close",findings:[{state:"MARKET_ONLY",source:"BINANCE",marketChange:-.02}]}} as unknown as Report;
    m.views.push(past);
    m.questions.push({id:"outcome:old",event:"outcome:old",at,view:"old",text:"Review",disposition:"Done"});
    m.work.push({...w,id:"new"},{...w,id:"method",stage:"program",parent:"new",artifact:"program-receipt"});
    m.views.push({id:"change",work:"new",revision:1,at:at+1000,claim:"Insufficient for attribution",
      assessments:[{ref:"outcome:old",result:"refuted",reason:"Opposing flows",refs:["bar"]}]} as unknown as Report);
    ledger.save(m);
    const copy=newLedger(root).get("m")!,source="new/view/change/v1/";
    const read=(ref:string,bot="i")=>personalDecision([copy],bot,ref);
    expect(investmentAgenda([copy],"i",Date.now())[0].recentEvidence?.ref).toBe("work/work");
    const next={...w,id:"next",state:"running" as const,at:at+3000,once:false};
    copy.work.push(next);
    const frozen=ledger.read<Observation>(w.snapshot!);
    frozen.as_of=Math.floor(next.at/1000);
    const review=()=>priorCounterexample(copy,next,frozen);
    expect(review()).toBeUndefined();
    copy.views[0].outcome!.status="MARKET_ONLY";
    copy.views[0].reviewWindow={pool:"one",interval:900,products:["BTC"],bars:1,until:Math.floor(at/1000)};
    expect(review()?.ref).toBe("work/"+source+"outcome:old");
    expect(priorCounterexample(copy,{...next,topic:"unrelated"},frozen)).toBeUndefined();
    expect(priorCounterexample(copy,{...next,once:true},frozen)).toBeUndefined();
    expect(priorCounterexample(copy,{...next,replyTo:{account:1,chat:-2,title:"Group"}},frozen)).toBeUndefined();
    expect(priorCounterexample(copy,next,{...frozen,as_of:frozen.as_of-4})).toBeUndefined();
    copy.views[0].corrections=[{at:frozen.as_of,close:0,product:"BTC",evidence:"replacement",effect:"changed"}];
    expect(review()).toBeUndefined();
    delete copy.views[0].corrections;
    Object.assign(next,{feedbackRef:review()?.ref,state:"done"});
    expect(priorCounterexample(copy,{...next,id:"another"},frozen)).toBeUndefined();
    const older={...copy.views[0],id:"older",at:at-2000,outcome:{...copy.views[0].outcome!,evidence:"second-proof"}};
    copy.views.unshift(older);
    copy.views.at(-1)!.assessments!.push({ref:"older",result:"refuted",reason:"Unseen evidence",refs:["independent"]});
    const another={...next,id:"another",feedbackRef:undefined,state:"running" as const};
    expect(priorCounterexample(copy,another,frozen)?.ref).toBe("work/"+source+"older");
    older.withdrawn=at+2000;
    expect(priorCounterexample(copy,another,frozen)).toBeUndefined();
    copy.views.shift();
    copy.status="closed";
    expect(investmentAgenda([copy],"i",Date.now())).toEqual([]);
    expect(read("work")?.outcome?.findings[0].source).toBe("BINANCE");
    expect(read(source+"outcome:old")).toMatchObject({author:"i",evidenceOnly:true,decision:"change",
      review:{decision:"old",assessment:{result:"refuted"}},outcome:{evidence:"proof"}});
    expect(read(source+"method")?.method).toMatchObject({receipt:"program-receipt"});
    for(const ref of ["new/view/change/v2/method","new/view/change/v1/other","new//invalid",source+"method/other"])
      expect(read(ref)).toBeUndefined();
    expect(read("work","other")).toBeUndefined();
    copy.work[0].replyTo={account:1,chat:-1,title:"group"};
    expect(read(source+"outcome:old")).toBeUndefined();
    delete copy.work[0].replyTo;
    copy.views[0].withdrawn=at+2000;
    expect(read("work")).toBeUndefined();
    expect(read(source+"outcome:old")).toBeUndefined();
    expect(copy.work.every(x=>x.state==="done")).toBe(true);
    copy.revisions.push({version:2,at:at+5000,reason:"handover",profile:{...structuredClone(copy.revisions[0].profile),agent:"other"}});
    expect(read(source+"method","other")).toBeUndefined();
    copy.revisions[1].profile.market!.pool="different";
    expect(read(source+"method")).toBeUndefined();
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("resolves an owner correction only from a private ongoing request in the original revision",()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-owner-source-"));
  try{
    const {m,w}=fixture(root);
    Object.assign(w,{state:"done",trigger:"ask",once:false});
    const view={id:"v",work:w.id,revision:1,at:at+1,uses:[]} as unknown as Report;
    m.views.push(view);
    const read=(bot="i",ref="work/owner/v1")=>ownerRequest([m],bot,ref);
    expect(read()).toEqual({at:w.at,text:w.task});
    expect(read("other")).toBeUndefined();
    expect(read("i","work/owner/v2")).toBeUndefined();
    expect(read("i","work/owner/v1/trailing")).toBeUndefined();
    w.trigger="revise";
    expect(read()).toBeUndefined();
    w.ownerAuthored=false;
    w.task="根据当前委托继续核查";
    expect(read()).toBeUndefined();
    w.task="不要把报价当作实际成交。";
    w.ownerAuthored=true;
    expect(read()).toEqual({at:w.at,text:w.task});
    w.expanded=["paper/review"];
    expect(read()).toBeUndefined();
    delete w.expanded;
    m.receipts.push({kind:"tool",work:w.id,status:"reused",action:"snapshot"} as Mandate["receipts"][number]);
    expect(read()).toEqual({at:w.at,text:w.task});
    m.receipts.push({kind:"tool",work:w.id,status:"reused",action:"沿用原答复"} as Mandate["receipts"][number]);
    expect(read()).toBeUndefined();
    m.receipts.pop();
    w.replyTo={account:1,chat:-2,title:"group"};
    expect(read()).toBeUndefined();
    delete w.replyTo;
    w.once=true;
    expect(read()).toBeUndefined();
    w.once=false;
    view.withdrawn=at+2;
    expect(read()).toBeUndefined();
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("offers fresh counterevidence to idle review even before a first self memory, with no historical replay",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-idle-"));
  try{
    const {m,w,ledger}=fixture(root);
    Object.assign(w,{state:"done",once:false});
    const base={id:"before",work:w.id,revision:1,at,claim:"An earlier premise.",uses:[],
      outcome:{status:"MARKET_ONLY",assessedAt:at+2000,evidence:ledger.artifact({decision:"before"})}} as unknown as Report;
    const work={...w,id:"after",at:at+3000};
    const check={id:"check",work:work.id,at:at+4000,revision:1,claim:"New evidence.",uses:[],
      assessments:[{ref:base.id,result:"refuted",reason:"Later evidence disagreed.",refs:["reviewResult"]}]} as unknown as Report;
    m.work.push(work);m.views.push(base,check);
    ledger.save(m);
    const add=vi.fn(async()=>({ref:"self-ref",status:"committed"}));
    const profile={ref:"profile-ref",author:"i",kind:"owner",basis:"owner correction",text:"Distinguish origin from receipt."};
    const memory={add,read:async()=>({items:[],used:0,status:"ready"}),views:async()=>[profile],
      visible:(bot:string,ref:string)=>bot==="i" && ref===profile.ref,reportShown:vi.fn(),
      correctionVersion:()=>"original",hasSource:()=>false} as never;
    const ask=vi.fn(async(_prompt:string)=>JSON.stringify({before:"I assumed direction.",after:"I will test both explanations.",
      reason:"The close contradicted my forecast.",boundary:"This signal only.",invalidIf:"Trade data resolve direction."}));
    const review=(bot="i")=>reviewWork([m],ledger,memory,bot,Date.now(),ask);
    await review();
    expect(ask).not.toHaveBeenCalled();
    offerReview(m,work,check);
    offerReview(m,work,check);
    ledger.save(m);
    expect(m.receipts.filter(r=>r.status==="reflection_available")).toHaveLength(1);
    await review("colleague");
    m.status="paused";
    await review();
    expect(ask).not.toHaveBeenCalled();
    m.status="active";
    const skipBook=newLedger(root);
    const decline=vi.fn(async()=>'{"skip":true}');
    await reviewWork(skipBook.all(),skipBook,memory,"i",Date.now(),decline);
    await reviewWork(skipBook.all(),skipBook,memory,"i",Date.now(),decline);
    expect(decline).toHaveBeenCalledOnce();
    expect(add).not.toHaveBeenCalled();
    expect(skipBook.all()[0].receipts.at(-1)?.status).toBe("reflection_skipped");
    ledger.save(m);
    const again=newLedger(root);
    const saved=again.all()[0]!;
    await reviewWork([saved],again,memory,"i",Date.now(),ask);
    expect(ask.mock.calls[0]?.[0]).toContain("Later evidence disagreed.");
    expect(ask.mock.calls[0]?.[0]).toContain(JSON.stringify(profile));
    expect(ask.mock.calls[0]?.[0]).toContain("Never infer permissions");
    expect(add).toHaveBeenCalledWith("i",expect.objectContaining({kind:"revision",category:"incident",source:"work/after/view/check/v1/before"}),expect.any(Function));
    const after=newLedger(root);
    await reviewWork(after.all(),after,memory,"i",Date.now(),ask);
    expect(ask).toHaveBeenCalledOnce();
    expect(after.all()[0].receipts.at(-1)).toMatchObject({ref:"self-ref",status:"committed"});
    await reviewWork([m],ledger,memory,"i",Date.now(),async()=>{base.withdrawn=Date.now();return ask("");});
    expect(add).toHaveBeenCalledOnce();
    delete base.withdrawn;
    await review();
    expect(add).toHaveBeenCalledOnce();
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("brings a used counterexample back only with its settled consequence, for its author",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-application-"));
  try{
    const {ledger,m,w,obs}=fixture(root);
    const due=obs.as_of*1000,ref="work/check/view/counter/v1/first";
    Object.assign(w,{state:"done",once:false,context:obs.scope,feedbackRef:ref});
    const observed=(evidence:string,assessedAt:number)=>({status:"MARKET_ONLY",assessedAt,evidence,baseline:"close",findings:[]});
    const previous={id:"first",work:"hypothesis",at:due-5000,revision:1,uses:[],claim:"Initial premise",
      outcome:observed("before",due-4000)} as unknown as Report;
    const counter={...previous,id:"counter",work:"check",at:due-3000,outcome:undefined,
      assessments:[{ref:"first",result:"refuted" as const,refs:["price"],reason:"No follow-through."}]};
    const applied={...previous,id:"applied",work:w.id,at:due-2000,claim:"Separate trigger from persistence.",
      uses:[{ref,use:"adopt" as const,reason:"Test persistence separately."}],outcome:observed("after",due)};
    const next={...w,id:"follow",feedbackRef:undefined,state:"running" as const};
    m.work.push({...w,id:"hypothesis",feedbackRef:undefined},{...w,id:"check",feedbackRef:undefined},next);
    m.views.push(previous,counter,applied);
    m.questions.push({id:"due",event:"outcome:applied",view:"applied",at:due,text:"Review"});
    const packetsSeen:{reviewResult:{application?:unknown}}[]=[];
    const host={experiences:{read:async()=>({items:[],used:0,status:"ready"})},defaults:()=>undefined,
      agents:()=>[{id:"i",model:{model:"test",instanceId:"local"}}],cli:()=>[],
      infer:async(_bot:string,_model:unknown,request:{messages:{content:string}[]})=>{
        packetsSeen.push(JSON.parse(request.messages.at(-1)!.content).shown);
        return {text:"{}"};
      }} as unknown as Host;
    const kb=knowledgeBase(ledger,{configured:false} as never,host);
    const {packets}=await import("./packet.ts"),{researchJobs}=await import("./research-jobs.ts");
    const ask=packets(ledger,host,kb,researchJobs(ledger,host,kb)).ask;
    await ask(m,next,obs);
    expect(packetsSeen[0].reviewResult.application).toMatchObject({source:ref,use:"adopt",reason:"Test persistence separately.",evidence:"before"});
    next.replyTo={account:1,chat:-1,title:"group"};
    await ask(m,next,obs);
    expect(packetsSeen[1].reviewResult.application).toBeUndefined();
    delete next.replyTo;
    const check={...applied,id:"checked",work:next.id,at:due+2000,outcome:undefined,
      assessments:[{ref:"due",result:"inconclusive" as const,refs:["reviewResult"],reason:"No causal estimate."}]};
    m.views.push(check);Object.assign(next,{state:"done"});
    const trace=()=>personalDecision([m],"i","follow/view/checked/v1/due");
    expect(trace()?.review).toMatchObject({decision:"applied",application:{source:ref,use:"adopt"}});
    expect(trace()?.outcome?.evidence).toBe("after");
    previous.withdrawn=due+3000;
    expect(trace()?.review).not.toHaveProperty("application");
    expect(personalDecision([m],"another","follow/view/checked/v1/due")).toBeUndefined();
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("continues a topic across a restart and model change, preserving the author without reissuing the original work",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-handover-"));
  try{
    const {ledger,m,w,obs}=fixture(root);
    Object.assign(w,{state:"done",once:false,topic:"flow"});
    const topic={id:"flow",version:2,owner:"i",status:"waiting",asset:"CRYPTO/BTC",work:w.id,
      question:"Check the cause of the OI change",condition:"New trade evidence",refs:[],updated:at,reason:"Ambiguous volume"};
    m.topics=[topic as never];
    m.views.push({id:"v",at:at-1,revision:1,work:w.id,uses:[],claim:"The cause remains unknown.",
      subjects:[{id:"flow",version:2,work:w.id,owner:"i"}]} as unknown as Report);
    m.receipts.push({work:w.id,id:"origin",kind:"model",status:"received",at:at-1,action:"负责人判断",
      model:{model:"first",instanceId:"source"},actualModel:"provider-one"});
    const settled=Math.floor(at/1000)*1000-1000;
    m.work[0].context=obs.scope;
    m.views[0].at=settled-1000;
    m.views[0].outcome={status:"MARKET_ONLY",evidence:"settled",assessedAt:settled,baseline:"close",findings:[]};
    m.questions.push({id:"due",event:"outcome:v",view:"v",at:settled,text:"Review"});
    m.work.push({...w,id:"study",stage:"program",parent:w.id,at:at-2,finished:at-1,artifact:ledger.artifact({sample:12})});
    m.revisions.push({...m.revisions[0],version:2});
    m.work.push({id:"future",event:"scan",revision:2,task:"Check the evidence",at,state:"running",topic:"flow",snapshot:w.snapshot});
    ledger.save(m);
    const reopened=newLedger(root),current=reopened.get("m")!,next=current.work.at(-1)!;
    next.activeRead=["directory.history"];
    const read=vi.fn(async(_bot:string)=>({status:"ready",used:15,items:[{ref:"self-1",text:"Verify timing.",source:"chat/1"}]}));
    const infer=vi.fn(async(_bot:string,_model:unknown,request:{messages:{content:string}[]})=>{
      const packet=JSON.parse(request.messages.at(-1)!.content);
      expect(packet.handover.sources[0]).toMatchObject({view:"v",owner:"i",selected:"first",actual:"provider-one",receipt:"origin"});
      expect(packet.identity.botId).toBe("i");
      expect(packet.topics[0]).toMatchObject({id:"flow",version:2,condition:topic.condition});
      expect(packet.available).toContain("directory.history");
      expect(packet.shown["directory.history"][0]).toMatchObject({source:"study",author:{owner:"i",receipt:"origin"}});
      expect(packet.shown["self-1"].source).toBe("chat/1");
      expect(packet.shown.reviewResult).toMatchObject({question:"due",ownFeedback:true,author:{owner:"i",actual:"provider-one"},
        outcome:{evidence:"settled"},originalSubjects:[{id:"flow",version:2}]});
      expect(packet.efficiency).toBeUndefined();
      return {text:"{}",actualModel:"provider-two"};
    });
    const host={identity:()=>({botId:"i",version:"one",soul:"Keep evidence."}),experiences:{read,visible:()=>true},
      defaults:()=>undefined,agents:()=>[{id:"i",model:{model:"second",instanceId:"new"}}],cli:()=>[],infer} as unknown as Host;
    const kb=knowledgeBase(reopened,{configured:false} as never,host);
    const {packets}=await import("./packet.ts"),{researchJobs}=await import("./research-jobs.ts");
    await packets(reopened,host,kb,researchJobs(reopened,host,kb)).ask(current,next,obs);
    expect(infer).toHaveBeenCalledOnce();
    expect(read.mock.calls[0]?.[0]).toEqual("i");
    expect(current.receipts.filter(r=>r.kind==="model").map(r=>r.actualModel)).toEqual(["provider-one","provider-two"]);
    expect(current.work[0].state).toBe("done");
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("shares private corrections with the next agency request, excluding group destinations",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-subject-"));
  try{
    const {ledger,m,w,obs}=fixture(root);
    const personal={ref:"self-1",text:"Check original timestamps.",source:"chat/turn/1",kind:"correction",at:at-10};
    const read=vi.fn(async()=>({items:[personal],used:45,status:"ready"}))
      .mockResolvedValueOnce({items:[],used:0,status:"unavailable"});
    const seen:Record<string,unknown>[]=[];
    const host={experiences:{read,visible:()=>true},defaults:()=>undefined,agents:()=>[{id:"i",model:{model:"fixture"}}],
      cli:()=>[],infer:async(_agent:string,_model:unknown,input:{messages:{content:string}[]})=>{
        seen.push(JSON.parse(input.messages.at(-1)!.content).shown);
        return {text:"{}"};
      }} as unknown as Host;
    const kb=knowledgeBase(ledger,{configured:false} as never,host);
    const {packets}=await import("./packet.ts");
    const {researchJobs}=await import("./research-jobs.ts");
    const packet=packets(ledger,host,kb,researchJobs(ledger,host,kb));
    w.state="running";
    await packet.ask(m,w,obs);
    expect(seen[0][personal.ref]).toBeUndefined();
    expect(w.experienceRefs).toBeUndefined();
    await packet.ask(m,w,obs);
    expect(seen[1][personal.ref]).toEqual(personal);
    expect(w.memoryRecallBudget?.used).toBe(45);
    w.replyTo={account:1,chat:-1,title:"Group"};
    await packet.ask(m,w,obs);
    expect(seen[2][personal.ref]).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("uses only supplied windows in a real packet, excludes private and later sources, and rechecks a pinned revision",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-doc-"));
  try {
    const {ledger,m,w,obs}=fixture(root);
    let revision="r1",running=false;
    const docs=["news","macro","counter","future"].map(name=>({kind:"document",slug:slug+name,
      text:"命中窗口 "+name,title:name,memoryLayer:"LONG_TERM",delivery:{revision:"r1",unit:"window",chunk_ids:[23]}}));
    const client={configured:true,writable:true,forget:vi.fn(),worldIndex:emptyIndex,
      search:vi.fn(async()=>({budgetUsed:650,items:[...docs,{...docs[0],kind:"fact",id:"9",visibility:"private",text:"他人账户"}]})),
      page:vi.fn(async(path:string,_cursor:unknown,bytes:{offset:number})=>({page:{slug:path,title:path.slice(slug.length),
        memoryLayer:"LONG_TERM",revision,content:bytes.offset?"第二段":"第一段",byteStart:bytes.offset,byteEnd:bytes.offset+9,
        totalBytes:18,nextCursor:bytes.offset?undefined:"opaque"}})),
      pageMetadata:async(path:string)=>({slug:path,updatedAt:new Date(path.endsWith("future")?at+10000:at-10000).toISOString()})};
    const kb=knowledgeBase(ledger,client as never);
    const infer=vi.fn(async(_agent:string,_model:unknown,input:{messages:Parameters<typeof packetSnapshot>[0]})=>{
      expect(input.messages[0].content).toContain("Test role");
      const packet=packetSnapshot(input.messages) as
        ReturnType<typeof packetSnapshot> & {memory:{reportRefs:string[];earlier:RecallItem[];candidates:{ref:string}[]}};
      expect(packet.identity).toEqual({botId:"i",version:"one"});
      const prior=new Set(packet.memory.earlier.map(i=>i.ref));
      const items=(Object.values(packet.shown) as RecallItem[]).filter(i=>i.external && !prior.has(i.ref));
      const turn=infer.mock.calls.length;
      expect(packet.memory.reportRefs.sort()).toEqual([...items,...packet.memory.earlier].map(i=>i.ref).sort());
      const refs=turn===1?[packet.memory.candidates[0].ref]:items.map(i=>i.ref);
      if(turn===2)return {text:"",toolCalls:[{id:"read-1",name:"memory_read",arguments:JSON.stringify({ref:items[0].ref})}]};
      if(turn===3)return {text:JSON.stringify({kind:"memory_read",ref:items.find(i=>i.original)!.ref,next:true})};
      if(turn===4){
        expect(packet.memory.earlier[0].text).toBe("第一段");
        refs.splice(0,refs.length,packet.memory.earlier[0].ref);
      }
      return {text:JSON.stringify({kind:"report",action:"wait",claim:"环境不符",next:{kind:"none",reason:"单次"},
        uses:refs.map(ref=>({ref,use:"reject",reason:"流动性条件有别"}))})};
    });
    const tool=vi.fn(async()=>({status:"NO_INTENT",orders_sent:0,blockers:[]}));
    const host={identity:()=>({botId:"i",version:"one",soul:"Test role"}),available:()=>running,defaults:()=>undefined,agents:()=>[{id:"i",model:{model:"fixture"}}],infer,tool};
    const runtime=runner(ledger,host as unknown as Host,kb,{tick:()=>{}} as never);
    runtime.start();running=true;
    try {await runtime.pump(m);}finally{runtime.stop();}
    expect(w.problem).toBeUndefined();
    expect(w.state).toBe("done");
    expect(m.receipts.filter(r=>r.status==="correcting")).toHaveLength(1);
    expect(w.recall?.items.map(i=>i.text)).toEqual(["命中窗口 news","命中窗口 macro","第一段","第二段"]);
    expect(m.views[0].uses.map(u=>u.ref)).toEqual([w.recall!.items[2].ref]);
    expect(client.search).toHaveBeenCalledTimes(1);
    expect(m.knowledge).toHaveLength(0);
    const original=w.recall!.items[0];
    expect(original.sent).toBeTruthy();
    expect(w.memoryRecallBudget!.used).toBeGreaterThan(w.recall!.calls![0].charged);
    const before=w.memoryRecallBudget!.used;
    expect(await kb.supplement(m,w,{kind:"memory_read",ref:original.ref})).toMatchObject({status:"already_read"});
    expect(w.memoryRecallBudget!.used).toBe(before);
    w.memoryRecallBudget!.used=7000;
    expect(await kb.supplement(m,w,{kind:"memory_read",ref:w.recall!.items[1].ref})).toMatchObject({status:"budget"});
    expect(w.recall!.items).toHaveLength(4);
    kb.ignore(m,original.ref);
    expect(kb.visibleRef(m,original.ref,w)).toBe(false);
    expect(client.forget).not.toHaveBeenCalled();
    revision="r2";
    await kb.verify(m,w);
    expect(w.recall!.items[1].invalid).toBe("changed");
    expect(original.text).toBe("命中窗口 news");
    expect((await kb.prepare(m,{...w,recall:undefined,revisit:true},obs)).items).toHaveLength(0);
  } finally {rmSync(root,{recursive:true,force:true});}
});

it("retains only the owner's quoted correction from an active private revision across reload",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-owner-revision-"));
  try{
    const {ledger,m,w,obs}=fixture(root);
    const quote="不要把报价当作实际成交",lesson="Keep quoted prices separate from confirmed fills.";
    Object.assign(w,{once:false,trigger:"revise",task:quote+"。",ownerAuthored:true,context:obs.scope});
    ledger.save(m);
    let running=false;
    const add=vi.fn(async()=>({ref:"self-change",status:"committed"}));
    const host={defaults:()=>undefined,available:()=>running,agents:()=>[{id:"i",model:{model:"test"}}],
      experiences:{add,read:async()=>({items:[],used:0,status:"ready"}),visible:()=>true},
      infer:async(_agent:string,_model:unknown,input:{messages:Parameters<typeof packetSnapshot>[0]})=>{
        expect(packetSnapshot(input.messages)).toMatchObject({privateCorrection:true,instruction:w.task});
        return {text:JSON.stringify({kind:"report",action:"wait",claim:"核对交易所回执",
          next:{kind:"scan",reason:"Check for confirmed fills"},uses:[{ref:"capital",use:"adopt",reason:"Check limits"}],
          ownerCorrection:{quote,lesson}})};
      },tool:vi.fn(async()=>({status:"NO_INTENT",orders_sent:0,blockers:[]}))};
    const runtime=runner(ledger,host as unknown as Host,knowledgeBase(ledger,{configured:false} as never),{tick:()=>{}} as never);
    runtime.start();running=true;
    try{await runtime.pump(m);}finally{runtime.stop();}
    expect(w.problem).toBeUndefined();
    expect(add).toHaveBeenCalledExactlyOnceWith("i",expect.objectContaining({
      kind:"correction",source:"work/work/owner/v1",text:lesson,quote}));
    const saved=newLedger(root).persisted(m.id);
    expect(ownerRequest([saved],"i","work/owner/v1")).toEqual({at:w.at,text:w.task});
    expect(saved.receipts.some(r=>r.kind==="memory" && r.ref==="self-change" && r.status==="committed")).toBe(true);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("recovers a large review in the original patrol via one correction before admitting an assessment",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-patrol-review-"));
  try{
    const {ledger,m,w,obs}=fixture(root);
    Object.assign(w,{once:false,trigger:"scan",event:"scan:new",context:obs.scope});
    const before=obs.as_of*1000-3000;
    const claim="Check the earlier market premise. ".repeat(30);
    m.work.push({...w,id:"earlier",state:"done",at:before,finished:before});
    m.views.push({id:"previous",work:"earlier",revision:1,at:before,action:"wait",claim,uses:[],
      outcome:{status:"MARKET_ONLY",assessedAt:before+1000,evidence:"settled",baseline:"close",findings:[]}} as unknown as Report);
    m.questions.push({id:"due",view:"previous",event:"outcome:previous",at:before+1000,text:"Check premise"});
    ledger.save(m);
    const calls:ReturnType<typeof packetSnapshot>[]=[];
    let running=false;
    const host={defaults:()=>undefined,available:()=>running,agents:()=>[{id:"i",model:{model:"test"}}],
      infer:async(_agent:string,_model:unknown,input:{messages:Parameters<typeof packetSnapshot>[0]})=>{
        calls.push(packetSnapshot(input.messages));
        return {text:JSON.stringify({kind:"report",action:"wait",claim:"继续观察",
          next:{kind:"scan",reason:"Need fresh facts"},uses:[{ref:"capital",use:"adopt",reason:"Check limits"}],
          assessments:[{ref:"due",result:"inconclusive",refs:["reviewResult"],reason:"No independent result"}]})};
      },tool:vi.fn(async()=>({status:"NO_INTENT",orders_sent:0,blockers:[]}))};
    const kb=knowledgeBase(ledger,{configured:false} as never);
    const runtime=runner(ledger,host as unknown as Host,kb,{tick:()=>{}} as never);
    runtime.start();running=true;
    try{await runtime.pump(m);}finally{runtime.stop();}
    expect(w.problem).toBeUndefined();
    expect(w.state).toBe("done");
    expect(calls).toHaveLength(2);
    expect(calls[0].shown.reviewResult).toMatchObject({readBeforeAssessment:"due"});
    expect(calls[0].shown.due).toBeUndefined();
    expect(calls[1].shown.due).toMatchObject({claim});
    expect(calls[1].shown.reviewResult).not.toHaveProperty("readBeforeAssessment");
    expect(m.receipts.filter(r=>r.status==="correcting")).toHaveLength(1);
    expect(host.tool).toHaveBeenCalledOnce();
    expect(m.views.at(-1)?.assessments).toMatchObject([{ref:"due",result:"inconclusive"}]);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("recalls the published macro lesson once by provenance when search only finds its entity page",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-macro-"));
  try {
    const {ledger,m,w,obs}=fixture(root);
    const event={id:"one",kind:"news" as const,source:"情报负责人",ref:"digest-1",at:at/1000-20,
      available_at:at/1000-10,products:["BTC"],title:"ETF 资金变化"};
    w.scanEvents=[event,{...event,id:"two"}];
    const fact={kind:"fact",visibility:"world",entity:macroEntity,id:"42",provenance:"macro:digest-1",
      createdAt:new Date(at-5000).toISOString(),text:"核对报价与报道时间",memoryLayer:"MEDIUM_TERM"};
    const client={configured:true,worldIndex:emptyIndex,search:async()=>({budgetUsed:900,items:[
      {kind:"document",slug:macroEntity,memoryLayer:"MEDIUM_TERM",text:"实体页"}]}),
      worldFacts:vi.fn(async()=>({complete:true,items:[fact,{...fact,id:"43",provenance:"macro:unrelated"},
        {...fact,id:"44",visibility:"private"},{...fact,id:"45",createdAt:new Date(at+10000).toISOString()}]}))};
    const kb=knowledgeBase(ledger,client as never);
    const recall=await kb.prepare(m,w,obs);
    const patrol={...w,id:"patrol",event:"scan",trigger:"scan" as const,once:false,recall:undefined};
    expect((await kb.prepare(m,patrol,obs)).items).toEqual([]);
    expect(client.worldFacts).toHaveBeenCalledExactlyOnceWith(macroEntity,obs.as_of*1000+999);
    expect(recall.status).toBe("recalled");
    expect(recall.items.map(i=>i.remote)).toEqual(["42"]);
    expect(recall.tokens).toBeLessThanOrEqual(3600);
    kb.ignore(m,recall.items[0].ref);
    expect((await kb.prepare(m,{...w,recall:undefined},obs)).items).toHaveLength(0);
  } finally {rmSync(root,{recursive:true,force:true});}
});

it("rechecks unlayered world facts by identity and excludes private, future and pre-reset material",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-world-"));
  try {
    const {ledger,m,w,obs}=fixture(root);
    const fact={kind:"fact",entity:"macro-source",id:"8",visibility:"world",text:"公开通胀口径更正",
      createdAt:new Date(at-10000).toISOString()};
    const activeWorldFact=vi.fn(async()=>fact as typeof fact|null);
    const hits=[fact,{...fact,id:"9",visibility:"private"},{...fact,id:"10",createdAt:new Date(at+10000).toISOString()},
      {...fact,id:"11",createdAt:new Date(memoryStartMs-1000).toISOString()}];
    const kb=knowledgeBase(ledger,{configured:true,activeWorldFact,search:async()=>({items:hits}),
      worldIndex:async()=>({skills:[],items:hits.filter(h=>h.visibility==="world").map(h=>({
        id:"fact:"+h.id,entity_slug:h.entity,ingested_at:h.createdAt,score:1,summary:"Inflation revision"}))}),
      expandMemories:async({ids}:{ids:string[]})=>({items:ids.map(id=>({id,level:"L2",full_content:fact.text,
        anchor:{fact_id:id.slice(5),entity_slug:fact.entity}}))})} as never);
    const recall=await kb.prepare(m,w,obs);
    expect(recall.items.map(i=>i.remote)).toEqual(["8"]);
    expect(recall.status).toBe("recalled");
    expect(recall.calls?.[0].skipped).toEqual(["2 条不在本次可见时间内"]);
    const item=recall.items[0];
    await kb.verify(m,w);
    expect(activeWorldFact).toHaveBeenCalledWith(fact.entity,fact.id);
    expect(kb.visibleRef(m,item.ref,w)).toBe(true);
    activeWorldFact.mockResolvedValue(null);
    await kb.verify(m,w);
    expect(kb.visibleRef(m,item.ref,w)).toBe(false);
    expect(item.invalid).toBe("withdrawn");
    expect(item.text).toBe(fact.text);
  } finally {rmSync(root,{recursive:true,force:true});}
});

it("reserves one normal or complex budget across parallel research, corrections and restarts",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-budget-"));
  try {
    const {ledger,m,w,obs}=fixture(root);
    const search=vi.fn(async(_q:string,_entity:string|undefined,n:number)=>({items:[],budgetUsed:Math.min(n,3300)}));
    const kb=knowledgeBase(ledger,{configured:true,worldIndex:emptyIndex,search} as never);
    await kb.prepare(m,w,obs);
    await Promise.all(["counterexample","cross market"].map(query=>kb.supplement(m,w,{kind:"memory_search",query})));
    expect(w.memoryRecallBudget?.used).toEqual(6700);
    const restored=newLedger(root),next=restored.get("m")!,resumed=next.work[0];
    const b=knowledgeBase(restored,{configured:true,worldIndex:emptyIndex,search} as never);
    await b.prepare(next,resumed,obs);
    await b.supplement(next,resumed,{kind:"memory_search",query:"as of date"});
    expect(resumed.memoryRecallBudget?.used).toEqual(7000);
    expect(await b.supplement(next,resumed,{kind:"memory_search",query:"no budget"})).toMatchObject({status:"budget"});
    await b.supplement(next,resumed,{kind:"memory_search",query:"cross period comparison",complex:true});
    expect(resumed.memoryRecallBudget).toMatchObject({used:9000,ceiling:9000});
    expect(search.mock.calls.map(c=>c[2])).toEqual([3600,3600,100,300,2000]);
  } finally {rmSync(root,{recursive:true,force:true});}
});

it("learns a single sourced counterexample from merged triggers only after the frozen bar closes",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-signal-"));
  try {
    const {ledger,m,w,obs}=fixture(root);
    w.once=false;
    w.scanEvents=[11,12].map(n=>({kind:"signal",ref:String(n),id:"event"+n,available_at:obs.as_of,products:["BTC"],
      trigger_value:{pool_id:n,wake:true,rule_version:"v1",source:"binance",signals_triggered:[{signal_id:1,metric:"volume_breakout",value:{measure:3}}]}})) as Work["scanEvents"];
    const v={id:"decision",work:w.id,at,revision:1,action:"wait",uses:[{ref:"trigger",use:"reject",reason:"量价背离"}]} as Report;
    m.views.push(v);
    const check=v.signalReview=signalWindow(w,v,obs)!;
    const bar={t:check.from,close_at:check.to,o:100,c:99,available_at:check.to,source:"binance"};
    const quotes={...obs,as_of:check.to,instruments:[{product,data:{bars:[bar]}}]} as unknown as Observation;
    observeSignals(m,ledger,{...quotes,as_of:check.to-1});
    expect(check.status).toBe("pending");
    observeSignals(m,ledger,{...quotes,instruments:[]});
    expect(check.status).toBe("incomplete");
    observeSignals(m,ledger,quotes);
    expect(check.rows.map(x=>x.trigger)).toEqual(["11","12"]);
    expect(check.rows[0].change).toBeCloseTo(-.01);
    const hit={...structuredClone(w.scanEvents![0]),id:"event13",ref:"13"};
    const later={...w,id:"later",scanEvents:[hit]};
    expect(priorSignals(m,later,{...quotes,as_of:check.to-1})[0]).toMatchObject({pending:1,observed:0});
    expect(priorSignals(m,later,quotes)[0]).toMatchObject({joint:1,adopted:0,observed:1,directional:1,reversed:1,
      counterexample:{trigger:"11",view:"decision"}});
    hit.trigger_value!.rule_version="v2";
    expect(priorSignals(m,later,quotes)).toEqual([]);
    expect(v.execution).toBeUndefined();
    const rememberAnchored=vi.fn(async()=>({id:"f",status:"inserted"}));
    const kb=knowledgeBase(ledger,{configured:true,writable:true,worldIndex:emptyIndex,rememberAnchored,
      search:async(_q:string,anchor?:string)=>({items:anchor?[{id:"f",visibility:"world",text:m.knowledge[0].text}]:[]})} as never);
    await kb.learnSignal(m,v);await kb.learnSignal(m,v);
    expect(rememberAnchored).toHaveBeenCalledTimes(1);
    expect(m.knowledge[0].evidence).toMatchObject({domain:"shared",layer:"MEDIUM_TERM",signals:["11","12"]});
    expect((await kb.recall(m,"量价反例")).items[0].ref).toEqual(check.lesson);
  } finally {rmSync(root,{recursive:true,force:true});}
});

it("only reuses the content of an actually opened program with its original hash",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-method-"));
  try{
    const {ledger,m,w}=fixture(root);
    const {researchJobs}=await import("./research-jobs.ts");
    const jobs=researchJobs(ledger,{} as Host);
    const code="result={'rows': 1}",codeHash=createHash("sha256").update(code).digest("hex");
    const job={kind:"program" as const,question:"repeat calculation",fromMethod:"old"};
    m.work.push({id:"old",task:"method",event:"old",stage:"program",state:"done",at,revision:1,
      inputs:{code},artifact:ledger.artifact({code_hash:codeHash})});
    expect(()=>jobs.handoff(m,w,[job],{})).toThrow();
    expect(()=>jobs.handoff(m,w,[job],{old:{code,codeHash:"other"}})).toThrow();
    jobs.handoff(m,w,[job],{old:{code,codeHash}});
    expect(m.work.at(-1)?.inputs).toMatchObject({code,fromMethod:"old"});
    expect(m.work.at(-1)?.snapshot).toBe(w.snapshot);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("replays a selected skill once, preserves it on sample gaps and suspends a changed runtime",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-method-lifecycle-"));
  try{
    const {ledger,m,w}=fixture(root);
    const {researchJobs}=await import("./research-jobs.ts");
    w.once=false; // A one-off study may not publish a reusable skill.
    const code="result={'rows': 1}",source=createHash("sha256").update(code).digest("hex");
    const result={status:"COMPLETED",code_hash:source,dataset_hash:"d1",version:"program-v1",
      runtime:{revision:1},signature:{currency:"USDT"},products:["BTC"],result:{rows:1}};
    const tool=vi.fn(async()=>result);
    const jobs=researchJobs(ledger,{tool} as unknown as Host);
    const saveAs={name:"count",version:"1",applies:"Complete bars",
      inputs:{inputMode:"single" as const,intervalMode:"independent" as const,minimumBars:1,requiredFields:["bars.close"]}};
    w.state="running";
    jobs.handoff(m,w,[{kind:"program",question:"count",code,saveAs}],{});
    const initial=m.work.at(-1)!;
    initial.state="running";
    await jobs.run(m,initial);
    const skill=m.skills![0];
    expect(skill).toMatchObject({source,status:"available",usage:0});
    const reuse=async(id:string)=>{
      w.state="running";
      jobs.handoff(m,w,[{kind:"skill",question:id,name:"count",version:"1",refs:[],product:"BTC"}],{});
      const job=m.work.at(-1)!;
      job.state="running";
      await jobs.run(m,job);
    };
    await reuse("first");
    expect(skill.usage).toBe(1);
    tool.mockResolvedValueOnce({...result,status:"REJECTED",error:"SKILL_MISSING_FIELD"} as typeof result);
    await expect(reuse("gap")).rejects.toThrow();
    expect(skill.status).toBe("available");
    tool.mockResolvedValueOnce({...result,runtime:{revision:2}});
    await expect(reuse("changed")).rejects.toThrow();
    expect(skill.status).toBe("suspended");
    await expect(reuse("retired")).rejects.toThrow();
    expect(tool).toHaveBeenCalledTimes(4);
    expect(skill.usage).toBe(1);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("separates independent skill reuse from a renamed or overlapping sample",()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-reuse-"));
  try{
    const {ledger,m,obs}=fixture(root);
    m.skills=[{status:"available",source:"code",work:"origin",at,usage:3,inputs:{requiredFields:["bars.close"]}}] as unknown as Mandate["skills"];
    const start=at/1000-10000;
    const snapshot=(from:number)=>ledger.artifact({...obs,instruments:[{product,data:{bars:[{t:from,close_at:from+900}]}}]});
    for(const [n,from] of [start,start+300].entries()){
      const artifact=ledger.artifact({dataset_hash:"hash"+n});
      const id="skill"+n,parent="parent"+n;
      m.work.push({id,parent,stage:"skill",state:"done",artifact,snapshot:snapshot(from)} as Work);
      m.receipts.push({work:id,status:"reused",ref:"origin",result:artifact} as Mandate["receipts"][number]);
      m.views.push({work:parent,at:at+n,uses:[{ref:id,use:"adopt",reason:"direct comparison"}]} as Report);
    }
    const evaluate=()=>learned(ledger,m,m.views[1],obs);
    expect(evaluate()).toHaveLength(0);
    m.work.at(-1)!.snapshot=snapshot(start+900);
    expect(evaluate()[0]?.evidence).toMatchObject({window:[start,start+1800],validationSources:["hash0","hash1"]});
    m.views[0].withdrawn=Date.now();
    expect(evaluate()).toHaveLength(0);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("promotes verified independent exit samples only within the account and invalidates the full chain",async()=>{
  const root=mkdtempSync(join(tmpdir(),"omb-private-"));
  try {
    const {ledger,m,obs}=fixture(root);
    const writes:string[]=[];
    const host={tool:vi.fn(async(_owner:number,_name:string,input:{action:string;layer:string})=>{
      writes.push(input.layer);return {id:String(writes.length),entity:"alpha-adaptive-account-7",requestId:"r"+writes.length,status:"inserted"};
    })};
    const kb=knowledgeBase(ledger,{configured:true,writable:true,forget:vi.fn(async()=>({state:"committed"}))} as never,host as unknown as Host);
    for(let n=1;n<=12;n++) {
      const ms=memoryStartMs+n*1800000;
      const w={id:"w"+n,revision:1,at:ms} as Work;
      m.work.push(w);
      const v:Report={id:"v"+n,at:ms,work:w.id,revision:1,claim:"减仓",counter:"",change:"",invalidation:"",
        action:"propose",uses:[],next:{kind:"none",reason:"成交复盘"},
        intent:{id:"intent"+n,pool:"one",accounts:[7],expiresAt:ms+5000,
          targets:[{product:"BTC",weight:0,stop:null,max_risk:null,exit:"退出"}]},
        snapshot:ledger.artifact({...obs,scope:{...obs.scope,slippageBps:5},as_of:Math.floor(ms/1000)}),
        executions:[{event:n,at:ms+2000,result:{status:"EXECUTED",orders:[{symbol:"BTCUSDT",side:"SELL",order:String(n),
          client:"order"+n,state:"FILLED",amount:"99",reduce:true,quantity:"1",reference:"100",average:"99",fees:{USDT:"0.1"}}]}}]};
      m.views.push(v);
      await kb.publish(m,v,"Exit review "+n,undefined,{domain:"account",layer:"MEDIUM_TERM",sources:["live-1-"+n],work:w.id});
      await kb.learnExecution(m,v,n);
    }
    const longs=m.knowledge.filter(k=>k.evidence?.layer==="LONG_TERM");
    const distant=m.knowledge.find(k=>k.evidence?.layer==="DISTANT_TERM")!;
    expect(writes.filter(l=>l==="LONG_TERM")).toHaveLength(2);
    expect(writes.at(-1)).toBe("DISTANT_TERM");
    expect(distant.evidence?.parents).toEqual(longs.map(k=>k.id));
    expect(synthesize(longs[1],[{...longs[0],entity:"another"}])).toBeUndefined();
    const last=m.views.at(-1)!;
    const event=last.executions![0];
    const received=event.at;
    event.at=last.at-1;
    expect(executionLessons(ledger,m,last,12,m.knowledge)).toHaveLength(0);
    event.at=received;
    last.executions![0].result.orders[0].order="11";
    expect(executionLessons(ledger,m,last,12,m.knowledge)).toHaveLength(0);
    const parent=m.knowledge[0];
    parent.withdrawn=Date.now();parent.state="withdrawal_pending";
    expect(kb.visibleRef(m,longs[0].id)).toBe(false);
    expect(kb.visibleRef(m,distant.id)).toBe(false);
  } finally {rmSync(root,{recursive:true,force:true});}
});

it("emits non-blocking Phase 3 utility events (shown/cited/refuted) in agency recall without failing on outages", async () => {
  const root = mkdtempSync(join(tmpdir(), "p3-agency-util-"));
  const { ledger, m, w, obs } = fixture(root);
  try {
    const realEntity = "openmausbot-" + createHash("sha256").update(memoryEpoch + ":" + m.domain + ":" + (current(m).profile.market?.pool ?? m.id)).digest("hex").slice(0, 28);
    const k = {
      id: "k-1", request: "r-1", epoch: memoryEpoch, at: at - 1000, view: "v-1",
      text: "Avoid chasing thin weekend breakouts.", source: "mandate/m/view/v-1/revision/1",
      entity: realEntity, state: "committed" as const, remote: "777",
      evidence: { domain: "account" as const, layer: "MEDIUM_TERM" as const, sources: ["s1"], work: w.id },
    };
    const reportUtility = vi.fn(async (_input: { events: Array<{ fact_id: string; event_type: string; task_id?: string }> }) => { throw new Error("gbrain_timeout"); });
    const client={configured:true,writable:true,sendUtility:reportUtility,worldIndex:emptyIndex,search:async()=>({items:[]})};
    const entity="alpha-adaptive-account-7";
    const host={tool:vi.fn(async(_owner:number,_name:string,input:{action:string})=>
      input.action==="confirm"?{id:"777",requestId:"native",entity}:
        {ids:["777"],layers:{777:"MEDIUM_TERM"},entity,accounts:[7],
         proofs:{777:{source:k.source,digest:createHash("sha256").update(k.text).digest("hex")}}})};
    const kb=knowledgeBase(ledger,client as never,host as unknown as Host);
    m.views.push({id:k.view,revision:1,work:w.id,snapshot:w.snapshot,at:k.at} as Report);
    m.knowledge.push({...k,accountReceipt:{entity,requestId:"native"}});
    const rec=await kb.prepare(m,w,obs);
    expect(rec.items.map(i=>i.remote)).toEqual(["777"]);
    expect(reportUtility).not.toHaveBeenCalled();
    rec.items[0].sent="accepted";
    kb.reportShown(m,w,"accepted");
    kb.reportCited(m,w,[{ref:k.id,use:"adopt"},{ref:"other-rejected",use:"reject"}]);
    kb.reportRefuted(m,w.id,m.knowledge[0],"assess:1");
    await vi.waitFor(()=>expect(reportUtility).toHaveBeenCalledTimes(3));
    expect(reportUtility.mock.calls.every(([arg])=>"entity" in arg && arg.entity===entity)).toBe(true);
    const events = reportUtility.mock.calls.flatMap(c => c[0].events);
    expect(events).toContainEqual({ fact_id: "777", event_type: "shown", task_id: "work:" + w.id });
    expect(events).toContainEqual({ fact_id: "777", event_type: "cited", task_id: "work:" + w.id });
    expect(events).toContainEqual({ fact_id: "777", event_type: "refuted", task_id: "work:"+w.id,evidence_ref:"assess:1" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
