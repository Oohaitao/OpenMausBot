import { expect, it } from "vitest";
import { decisionNumber, numberedDecision, type Mandate, type Report, type Work } from "../../shared/agency.ts";
import { readCommittedMandate } from "./mandate-db.ts";
import { committedResults, decisionPreview, resultPage, resultVersions, timelineQuery, readableMandate, knownArtifact, settingsVersion, requireHistoryReference } from "./result-view.ts";
import { searchInvestments } from "./records.ts";
import { sharedSources } from "./memory-sources.ts";
import { resetRecall } from "./recall-visibility.ts";

const scope={owner:7,listRevision:4,watermark:80};
function entry(n:number){
  const work={id:"w"+n,revision:1,state:"done",task:"internal",at:100} as Work;
  const view={id:"v"+n,work:work.id,revision:1,at:100,action:"wait",claim:"判断 "+n,counter:"internal note",
    invalidation:"test",change:"test",uses:[],next:{kind:"scan",reason:"next"}} as Report;
  return {work,view};
}
function mandate(count:number){
  const rows=Array.from({length:count},(_,i)=>entry(i+1));
  return {id:"m",status:"active",domain:"investment",owner:7,updated:300,created:10,
    revisions:[{version:1,profile:{agent:"a",market:{pool:"p"}}}],
    views:rows.map(r=>r.view),work:rows.map(r=>r.work),questions:[],attachments:[],receipts:[],knowledge:[],studies:[]} as unknown as Mandate;
}

it("accepts only one canonical limit and one bounded cursor",()=>{
  expect(timelineQuery(new URLSearchParams())).toEqual({limit:30});
  expect(timelineQuery(new URLSearchParams("limit=100")).limit).toBe(100);
  for(const query of ["limit=","limit=0","limit=-1","limit=1.5","limit=1e2","limit=01","limit=101",
    "limit=2&limit=3","cursor=","cursor=a&cursor=b","another=1","cursor="+"a".repeat(256)])
    expect(()=>timelineQuery(new URLSearchParams(query))).toThrow();
});

it("pages by original positions, excludes withdrawals, and freezes the first watermark across appends",()=>{
  const m=mandate(6);
  m.views[3].withdrawn=123;
  const page=resultPage(m,scope,{limit:2});
  expect(page.items.map(r=>r.sequence)).toEqual([6,5]);
  expect(page.total).toBe(5);
  expect(page.cursor).toBeTruthy();
  expect(JSON.stringify(page)).not.toContain("internal");
  const fresh=entry(7);
  m.views.push(fresh.view);m.work.push(fresh.work);
  const older=resultPage(m,{...scope,watermark:92},{limit:3,cursor:page.cursor});
  expect(older.items.map(r=>r.sequence)).toEqual([3,2,1]);
  expect(older.watermark).toBe(80);
  expect(older.total).toBe(5);
  expect(older.cursor).toBeUndefined();
  expect(resultPage(m,{...scope,watermark:93},{limit:1}).items[0].sequence).toBe(7);
});

it("rejects tampering, moved watermarks, scope changes, revocation and stale revisions",()=>{
  const m=mandate(4);
  const {cursor}=resultPage(m,scope,{limit:1});
  const args={limit:1,cursor};
  for(const update of [{owner:3},{listRevision:9},{watermark:79},{settings:"rebound"}])
    expect(()=>resultPage(m,{...scope,...update},args)).toThrow();
  for(const change of [{id:"new"},{domain:"life" as const},{owner:undefined},{status:"closed" as const},
    {views:m.views.toReversed()},{revisions:[{...m.revisions[0],version:2}]}])
    expect(()=>resultPage({...m,...change},scope,args)).toThrow();
  expect(()=>resultPage(m,scope,{...args,cursor:"0"+cursor})).toThrow();
  m.views[0].withdrawn=321;
  expect(()=>resultPage(m,scope,args)).toThrow();
  expect(()=>decisionPreview(m,scope.owner,"v1")).toThrow();
});

it("keeps paper and single reads separate and restricts previews to the requested report",()=>{
  const m=mandate(5);
  m.work[0].tradeList=["listed"];
  m.work[1].tradeList=["unrelated"];
  m.work[0].trigger="paper"; m.work[1].revisit=true;m.views[2].scenario={reserve:0.5};m.work[3].once=true;
  m.receipts=[{id:"r",at:1,kind:"model",work:"w1",status:"received",action:"read",input:"input",result:"private-result"},
    {id:"t",at:1,kind:"model",work:"w2",status:"received",action:"other",input:"unrelated"}];
  const page=resultPage(m,scope,{limit:5});
  expect(page.items.map(item=>item.kind)).toEqual(["regular","once","scenario","revisit","paper"]);
  const preview=decisionPreview(m,scope.owner,"v1");
  expect(preview.view.id).toBe("v1");
  expect(preview.work).toHaveLength(1);
  expect(preview.work[0].tradeList).toEqual(["listed"]);
  expect(preview.receipts).toHaveLength(1);
  expect(JSON.stringify(preview)).not.toMatch(/unrelated|private-result|internal task/);
  expect(()=>decisionPreview(m,0,"v1")).toThrow();
  expect(()=>decisionPreview(m,scope.owner,"v0")).toThrow();
  const first=resultVersions(m);
  m.updated++;
  expect(resultVersions(m)).toEqual(first);
  m.views[1].withdrawn=450;
  expect(resultVersions(m).access).not.toBe(first.access);
  expect(resultVersions(m).results).not.toBe(first.results);
});

it("invalidates the desk on list, routing or settings failures without polling every historical work",()=>{
  const settings={agent:"chief",tradeListRevision:3,tradeList:["a"]};
  const initial=settingsVersion(settings);
  expect(settingsVersion({...settings})).toBe(initial);
  expect(settingsVersion({...settings,tradeListRevision:4})).not.toBe(initial);
  expect(settingsVersion({...settings,agent:"other"})).not.toBe(initial);
  expect(settingsVersion(settings,"unavailable")).not.toBe(initial);
});

it("prevents a withdrawn report or recalled memory from reappearing through details or artifact reads",()=>{
  const m=mandate(3);
  m.views[0].withdrawn=100;
  m.work[0].artifact="hidden";
  m.work[1].snapshot="visible";
  m.work[2].parent=m.work[0].id;
  m.work[2].evidence=["hidden-child"];
  m.receipts.push({id:"r",at:100,kind:"model",work:"w1",status:"received",action:"read",input:"hidden-input"});
  m.knowledge.push({id:"k",view:"v2",state:"withdrawal_pending",text:"removed-text",withdrawn:101} as Mandate["knowledge"][number]);
  m.work[1].recall={key:"key",status:"read",items:[{ref:"k",text:"removed-text",source:"s",at:99,remote:"r"}]};
  const safe=readableMandate(m);
  expect(safe.views.some(v=>v.id==="v1")).toBe(false);
  expect(JSON.stringify(safe)).not.toMatch(/removed-text|hidden|判断 1/);
  for(const ref of ["hidden","hidden-child","hidden-input"])expect(knownArtifact(safe,ref)).toBe(false);
  expect(knownArtifact(safe,"visible")).toBe(true);
  expect(m.views).toHaveLength(3);
  expect(m.knowledge[0].text).toBe("removed-text");
  expect(m.work[1].recall.items).toHaveLength(1);
  expect(resultPage(m,scope,{limit:3}).items.map(v=>v.sequence)).toEqual([2]);
  expect(()=>decisionPreview(m,scope.owner,"v3")).toThrow();
  expect(searchInvestments([m],{kind:"decisions"}).items.map(r=>r.version)).toEqual([2]);
  expect(searchInvestments([m],{kind:"decisions",row:"v3"}).items).toEqual([]);
});

it("invalidates pending withdrawals and blocks dependent memory, attachments and recall hints",()=>{
  const m=mandate(3);
  m.work[1].parent="w1";
  m.work[1].attached=["private","shared"];
  m.work[2].attached=["shared"];
  m.attachments=["private","shared"].map(id=>({id,at:1,name:id,body:id,sha256:id}));
  m.knowledge=[
    {id:"k1",view:"v2",state:"committed",text:"parent private"},
    {id:"k2",view:"v3",state:"committed",text:"child private",evidence:{parents:["k1"],sources:[]}},
  ] as Mandate["knowledge"];
  const original=resultVersions(m);
  m.views[0].withdrawn=201;
  const safe=readableMandate(m);
  expect(resultVersions(m).access).not.toEqual(original.access);
  expect(safe.views.map(v=>v.id)).toEqual(["v3"]);
  expect(safe.knowledge).toEqual([]);
  expect(safe.attachments.map(a=>a.id)).toEqual(["shared"]);
  const access=resultVersions(m).access;
  m.work[2].recall={key:"raw",status:"read",items:[{ref:"external",source:"s",at:9,text:"private",remote:"r",invalid:"ignored"}]};
  expect(resultVersions(m).access).not.toEqual(access);
});

it("blocks all local aliases of a withdrawn shared fact, including index hints, without hiding the entity or account",()=>{
  const m=mandate(6);
  const fact={ref:"first",text:"withdrawn-body",source:"topic",at:1,remote:"71",domain:"shared" as const,
    external:{kind:"fact" as const,slug:"topic",title:"Topic",revision:"a"}};
  const record={key:"key",status:"read",items:[fact]};
  m.work[0].recall={...record,items:[{...fact,invalid:"withdrawn"}]};
  m.work[1].recall={...record,items:[{...fact,ref:"alias",external:{...fact.external,revision:"b"}}]};
  m.work[2].recall={...record,items:[],hints:[{ref:"fact:71",summary:"withdrawn-hint"}]};
  m.work[3].recall={...record,items:[{...fact,ref:"still",remote:"72",text:"other-fact"}]};
  m.work[4].recall={...record,items:[{...fact,ref:"owned",external:undefined,domain:"account",text:"private-fact"}],
    hints:[{ref:"fact:71",local:"owned",summary:"account-hint"}]};
  m.work[5].parent="w2";m.work[5].stage="memory_read";m.work[5].artifact="child-body";
  m.receipts.push({id:"r",at:1,kind:"model",work:"w2",status:"received",action:"read",input:"prompt-body"});
  const safe=readableMandate(m);
  expect(safe.work.filter(w=>w.recall).map(w=>w.id)).toEqual(["w4","w5"]);
  expect(JSON.stringify(safe)).not.toMatch(/withdrawn-body|withdrawn-hint|child-body|prompt-body/);
  expect(knownArtifact(safe,"prompt-body")).toBe(false);
  expect(knownArtifact(safe,"child-body")).toBe(false);
  expect(decisionPreview(m,scope.owner,"v2").receipts).toEqual([]);
  expect(m.work[1].recall.items[0].text).toBe("withdrawn-body");
});

it("rechecks remote identity before accepting a new shared hit in the same owner and domain",()=>{
  const m=mandate(1),other=mandate(1);
  other.id="prior";
  other.work[0].recall={key:"key",status:"read",items:[{ref:"ref",source:"topic",text:"old",remote:"9",
    external:{kind:"fact",slug:"topic",title:"Topic",revision:"v1"},at:1,invalid:"withdrawn"}]};
  const shared=sharedSources({all:()=>[m,other]} as never,{} as never);
  const hit={kind:"fact",id:"9",entity:"topic",visibility:"world",text:"old",slug:null,title:null,provenance:null} as const;
  expect(shared.admissible(m,hit)).toBe(false);
  expect(shared.admissible(m,{...hit,id:"10"})).toBe(true);
  expect(shared.admissible({...m,owner:8},hit)).toBe(true);
  expect(shared.admissible({...m,domain:"life"},hit)).toBe(true);
});

it("matches a withdrawn document by revision, and a personal ignore by the whole slug",()=>{
  const m=mandate(3);
  const external={kind:"document" as const,slug:"doc",title:"Draft",revision:"v1"};
  const item={ref:"first",source:"doc",text:"old",at:1,remote:"doc",external};
  const record={key:"key",status:"read",items:[item]};
  m.work[0].recall={...record,items:[{...item,invalid:"withdrawn"}]};
  m.work[1].recall={...record,items:[{...item,ref:"alias"}]};
  m.work[2].recall={...record,items:[{...item,ref:"other",text:"new",external:{...external,revision:"v2"}}]};
  expect(readableMandate(m).work.filter(w=>w.recall).map(w=>w.id)).toEqual(["w3"]);
  m.ignoredMemory=[{slug:"doc",at:2}];
  expect(readableMandate(m).work.some(w=>w.recall)).toBe(false);
});

it("invalidates all versions of dependent memory during review and removes source work and view references",()=>{
  const m=mandate(5);
  m.knowledge=[
    {id:"k1",view:"v1",state:"committed",text:"source"},
    {id:"k2",view:"v2",state:"committed",text:"derived",evidence:{sources:["k1"]}},
    {id:"k3",view:"v3",state:"committed",text:"observation",evidence:{sources:["v1"]}},
    {id:"k4",view:"v4",state:"committed",text:"method",evidence:{sources:["w1"]}},
    {id:"k5",view:"v5",state:"committed",text:"independent",evidence:{sources:["v5"]}},
  ] as Mandate["knowledge"];
  const before=resultVersions(m);
  m.knowledge[0].reviewRequired="pending";
  expect(resultVersions(m).access).not.toBe(before.access);
  expect(readableMandate(m).knowledge.map(k=>k.id)).toEqual(["k3","k4","k5"]);
  m.views[0].withdrawn=55;
  expect(readableMandate(m).knowledge.map(k=>k.id)).toEqual(["k5"]);
});

it("keeps original decision numbers across filtered history, including searches of an already filtered page",()=>{
  const m=mandate(4);
  m.views[0].withdrawn=5;
  m.work[2].parent="w1";
  const safe=readableMandate(m);
  expect(searchInvestments([safe],{kind:"decisions"}).items.map(r=>r.version)).toEqual([4,2]);
  expect(numberedDecision(safe,1)).toBeUndefined();
  expect(numberedDecision(safe,3)).toBeUndefined();
  expect(numberedDecision(safe,4)?.id).toBe("v4");
  expect(decisionNumber(safe,safe.views[0])).toBe(2);
  expect(readableMandate(safe)).toEqual(safe);
  expect(m.views).toHaveLength(4);
});

it("rejects stale action links and suppressed replay payloads even if their receipt is still retained",()=>{
  const m=mandate(4);
  m.views[0].withdrawn=9;
  m.work[1].parent="w1";
  m.work[2].recall={key:"raw",status:"read",items:[{ref:"r",source:"s",remote:"f",text:"hidden",at:4,invalid:"withdrawn"}]};
  m.receipts=[3,4].map(n=>({id:"r"+n,work:"w"+n,at:5,kind:"model",action:"read",input:"prompt"+n,result:"answer"+n,status:"received"}));
  const safe=readableMandate(m);
  for(const ref of [{view:"v1"},{view:"v2"},{work:"w2"},{work:"w3",replay:"r3"},{work:"w3",replay:"r4"},
     {replyQuestion:"unknown"},{topic:"retired"}])expect(()=>requireHistoryReference(safe,ref)).toThrow();
  expect(()=>requireHistoryReference(safe,{view:"v3"})).not.toThrow();
  expect(()=>requireHistoryReference(safe,{work:"w4",replay:"r4"})).not.toThrow();
});

it("does not list a decision without a matching work and revision",()=>{
  const m=mandate(3);
  m.work.shift();
  m.work[0].revision=17;
  expect(searchInvestments([m],{kind:"decisions"}).items.map(row=>row.version)).toEqual([3]);
});

it("removes the blocked finding and its raw report without suppressing the owner's decision",()=>{
  const m=mandate(3);
  m.knowledge=[{id:"k",view:"v2",state:"withdrawn",text:"barred lesson"}] as Mandate["knowledge"];
  m.views[1].knowledge="k";m.views[1].finding="barred lesson";
  m.work[1].artifact="report-hash";
  m.receipts.push({id:"r2",work:"w2",at:5,action:"report",kind:"model",status:"received",result:"model-hash"},
    {id:"save",work:"w2",at:6,action:"保存判断",kind:"event",status:"recorded",ref:"v2",result:"report-hash"},
    {id:"alias",work:"w3",at:7,action:"later",kind:"event",status:"recorded",input:"report-hash",result:"kept"});
  const safe=readableMandate(m);
  expect(JSON.stringify(safe)).not.toMatch(/barred lesson|report-hash/);
  expect(knownArtifact(safe,"report-hash")).toBe(false);
  expect(knownArtifact(safe,"kept")).toBe(true);
  expect(readableMandate(safe)).toEqual(safe);
  expect(decisionPreview(m,scope.owner,"v2").view.finding).toBeUndefined();
  const row=searchInvestments([m],{kind:"decisions",row:"v2"}).items[0];
  expect(row).toMatchObject({version:2,claim:"判断 2"});
  expect(JSON.stringify(row)).not.toContain("barred lesson");
  expect(resultPage(m,scope,{limit:3}).items.map(item=>item.sequence)).toEqual([3,2,1]);
  expect(m.views[1].finding).toBe("barred lesson");
  expect(m.work[1].artifact).toBe("report-hash");
});

it("retains independent material in mixed recalls and withholds the indivisible original prompt",()=>{
  const m=mandate(1);
  const item={ref:"first",text:"removed",source:"topic",at:1,remote:"71",
    external:{kind:"fact" as const,slug:"topic",title:"Topic",revision:"a"}};
  m.work[0].recall={key:"key",status:"read",items:[{...item,invalid:"withdrawn"},
    {...item,ref:"second",remote:"72",text:"verified"}],
    hints:[{ref:"fact:71",summary:"removed"},{ref:"fact:72",summary:"keep"}],
    calls:[{query:"removed",status:"recalled",refs:["first","second"],charged:10,estimated:10,reserved:20,dropped:0}],
    timeline:[{at:"1",stage:"removed",refs:["fact:71"]},{at:"2",stage:"valid",refs:["fact:72"]}]};
  m.receipts.push({id:"r",work:"w1",at:1,action:"read",kind:"model",status:"received",input:"mixed-prompt"});
  const safe=readableMandate(m);
  expect(safe.work[0].recall?.items.map(i=>i.text)).toEqual(["verified"]);
  expect(safe.work[0].recall?.hints?.map(i=>i.summary)).toEqual(["keep"]);
  expect(safe.work[0].recall?.timeline?.map(i=>i.stage)).toEqual(["valid"]);
  expect(JSON.stringify(safe)).not.toMatch(/removed|mixed-prompt/);
  expect(m.work[0].recall.items.length).toBe(2);
});

it("invalidates a cursor and hides a remote fact revoked from another mandate of the same owner",()=>{
  const m=mandate(3),other=mandate(1);
  other.id="other";
  const item={ref:"ref",source:"topic",text:"private",remote:"9",at:1,
    external:{kind:"fact" as const,slug:"topic",title:"Topic",revision:"v1"}};
  m.work[1].recall={key:"active",status:"read",items:[item]};
  other.work[0].recall={key:"before",status:"read",items:[{...item,ref:"prior"}]};
  const range={...scope,related:[other]};
  const {cursor}=resultPage(m,range,{limit:1});
  const access=resultVersions(m,range.related).access;
  other.work[0].recall.items[0].invalid="withdrawn";
  expect(resultVersions(m,range.related).access).not.toBe(access);
  expect(()=>resultPage(m,range,{limit:1,cursor})).toThrow();
  expect(readableMandate(m,range.related).work[1].recall).toBeUndefined();
  other.owner=11;
  expect(readableMandate(m,range.related).work[1].recall).toBeDefined();
});

it("follows aliases and derived lessons across mandates only within the same owner and domain",()=>{
  const source=mandate(1),intermediate=mandate(1),m=mandate(3);
  source.id="source";intermediate.id="intermediate";
  const fact={ref:"denied",remote:"71",source:"topic",text:"removed body",at:1,
    external:{kind:"fact" as const,slug:"topic",title:"Topic",revision:"v1"}};
  source.work[0].recall={key:"s",status:"read",items:[{...fact,invalid:"withdrawn"}]};
  intermediate.work[0].recall={key:"i",status:"read",items:[{...fact,ref:"alias"}]};
  intermediate.knowledge=[{id:"root",state:"committed",view:"v1",text:"removed root",evidence:{sources:["alias"]}}] as Mandate["knowledge"];
  m.knowledge=[
    {id:"leaf",state:"committed",view:"v2",text:"removed leaf",evidence:{sources:["middle"]}},
    {id:"middle",state:"committed",view:"v2",text:"removed middle",evidence:{sources:[],parents:["root"]}},
    {id:"independent",state:"committed",view:"v3",text:"keep"},
  ] as Mandate["knowledge"];
  m.views[1].knowledge="leaf";m.views[1].finding="removed leaf";
  m.work[1].recall={key:"k",status:"read",items:[
    {ref:"root",remote:"4",source:"a",text:"removed root",at:1},
    {ref:"independent",remote:"71",source:"b",text:"keep",at:1,domain:"account"}],
    hints:[{ref:"fact:4",local:"root",summary:"removed hint"},{ref:"fact:71",local:"independent",summary:"keep"}],
    timeline:[{at:"earlier",stage:"removed public stage",refs:["fact:71"]}]};
  m.receipts=[{id:"r",work:"w2",at:5,kind:"model",action:"read",status:"received",input:"removed prompt",result:"removed result"}];
  const safe=readableMandate(m,[intermediate,source]);
  expect(safe.knowledge.map(k=>k.id)).toEqual(["independent"]);
  expect(safe.work[1].recall?.items.map(i=>i.ref)).toEqual(["independent"]);
  expect(safe.work[1].recall?.hints?.map(h=>h.local)).toEqual(["independent"]);
  expect(safe.work[1].recall?.timeline).toEqual([]);
  expect(JSON.stringify(safe)).not.toContain("removed");
  expect(()=>requireHistoryReference(safe,{work:"w2",replay:"r"})).toThrow();
  for(const other of [{...source,owner:8},{...source,domain:"life" as const}]){
    expect(readableMandate(m,[intermediate,other])).toEqual(m);
    expect(readableMandate(m,[source,{...intermediate,owner:other.owner,domain:other.domain}]).knowledge).toEqual(m.knowledge);
  }
});

it("uses retired keys for replay checks and strips internal associations even on an unrestricted read",()=>{
  const m=mandate(1);
  const source={ref:"old-alias",key:"private-source",revision:"old-revision"};
  m.work[0].retiredRecall=[source];
  m.work[0].recallVersion=2;
  m.receipts=[{id:"r",work:"w1",at:1,kind:"model",status:"received",action:"read",input:"prompt",result:"reply",
    recallSources:[source]}];
  const clean=readableMandate(m);
  expect(JSON.stringify(clean)).not.toMatch(/private-source|old-alias|recallSources|retiredRecall|recallVersion/);
  expect(()=>requireHistoryReference(clean,{work:"w1",replay:"r"})).not.toThrow();
  const other={...mandate(0),id:"other",ignoredMemory:[{slug:source.key,at:2}]};
  const denied=readableMandate(m,[other]);
  expect(JSON.stringify(denied)).not.toMatch(/private-source|old-alias|recallSources|retiredRecall|recallVersion/);
  expect(()=>requireHistoryReference(denied,{work:"w1",replay:"r"})).toThrow();
  expect(m.receipts[0].recallSources).toEqual([source]);
});

it("blocks a withdrawn exchange on event, replay and artifact aliases while retaining independent evidence",()=>{
  const m=mandate(2);
  m.work[0].recall={key:"old",status:"indexed",items:[],hints:[{ref:"fact:8",summary:"removed"}]};
  const row={work:"w1",at:1,action:"read",kind:"model" as const,status:"received"};
  m.receipts=[
    {...row,id:"r",input:"hidden-prompt",result:"hidden-reply"},
    {...row,id:"error",status:"unavailable",input:"hidden-request",result:"shared-failure"},
    {...row,id:"other-error",status:"unavailable",work:"w2",input:"other-input",result:"shared-failure"},
    {...row,id:"correction",kind:"event",ref:"r",input:"hidden-reply",result:"diagnosis"},
    {...row,id:"plan",kind:"event",ref:"fingerprint",input:"plan-reading",result:"hidden-reply"},
    {...row,id:"backlink",kind:"event",work:"w2",input:"hidden-prompt",result:"independent"},
    {...row,id:"retry",kind:"tool",status:"reused",ref:"r",result:"hidden-reply"},
    {...row,id:"alias",work:"w2",input:"hidden-request",result:"hidden-reply"},
  ];
  resetRecall(m,m.work[0]);
  m.ignoredMemory=[{slug:"fact/8",at:2}];
  m.work[0].artifact="hidden-reply";
  m.work[1].snapshot="hidden-prompt";m.work[1].evidence=["hidden-request","kept"];
  m.views[1].outcome={evidence:"hidden-reply"} as Report["outcome"];
  m.studies=[{work:"w2",parent:"w2",review:"hidden-prompt"}] as Mandate["studies"];
  m.skills=[{work:"w2",sample:"hidden-request"}] as Mandate["skills"];
  const safe=readableMandate(m);
  expect(safe.receipts.map(r=>r.id)).toEqual(m.receipts.map(r=>r.id));
  for(const key of ["hidden-reply","hidden-prompt","hidden-request"])expect(knownArtifact(safe,key)).toBe(false);
  for(const key of ["diagnosis","plan-reading","shared-failure","independent","kept"])expect(knownArtifact(safe,key)).toBe(true);
  expect(safe.receipts[1].result).toBeUndefined();
  expect(safe.receipts[2].result).toBe("shared-failure");
  expect(()=>requireHistoryReference(safe,{work:"w2",replay:"alias"})).toThrow();
  expect(m.receipts[3].input).toBe("hidden-reply");
  expect(m.views[1].outcome?.evidence).toBe("hidden-reply");
});

it("keeps risk, fee and execution originals when a recall in the same work is denied",()=>{
  const m=mandate(1);
  m.work[0].recall={key:"old",status:"read",items:[{ref:"removed",remote:"8",text:"removed",at:1,source:"topic",invalid:"withdrawn"}]};
  m.receipts=["risk","execution","fee","memory","model"].map(id=>({id,work:"w1",at:1,
    action:id,kind:id==="memory"?"memory":id==="model"?"model":"tool",status:"received",input:id+"-input",result:id+"-result"}));
  const safe=readableMandate(m);
  for(const id of ["risk","execution","fee"])for(const suffix of ["-input","-result"])
    expect(knownArtifact(safe,id+suffix)).toBe(true);
  for(const id of ["model","memory"])for(const suffix of ["-input","-result"])
    expect(knownArtifact(safe,id+suffix)).toBe(false);
});

const db=process.env.OMB_L4_AUDIT_DB;
it.runIf(db)("omits every withdrawn public fact from other work on the committed ledger",()=>{
  const {mandate:m}=readCommittedMandate(db!);
  const blocked=new Set(m.work.flatMap(w=>w.recall?.items.filter(i=>i.external?.kind==="fact" &&
    (i.invalid==="withdrawn" || i.invalid==="ignored")).map(i=>i.remote)??[]));
  const safe=readableMandate(m);
  const copies=safe.work.flatMap(w=>w.recall?.items??[]).filter(i=>i.external?.kind==="fact" && blocked.has(i.remote));
  expect(copies.length).toBe(0);
  const visible=new Set(safe.knowledge.map(k=>k.id));
  expect(safe.views.filter(v=>v.knowledge && !visible.has(v.knowledge) && v.finding).length).toBe(0);
});
it.runIf(db)("uses one committed version for history and blocks in-flight access changes before a save",()=>{
  const {mandate:active,head}=readCommittedMandate(db!);
  let reads=0;
  const read=()=>{reads++;return readCommittedMandate(db!).mandate;};
  const history=committedResults();
  const version=String(head.version);
  const first=history(active,head.version,version,read);
  expect(first.pending).toBe(false);
  const original=first.mandate.views.at(-1)!.claim;
  active.views.at(-1)!.claim="未保存";
  const second=history(active,head.version,version,read);
  expect(second.pending).toBe(true);
  expect(second.mandate.views.at(-1)!.claim===original).toBe(true);
  expect(reads).toBe(1);
  active.views.at(-1)!.withdrawn=Date.now();
  expect(()=>history(active,head.version,version,read)).toThrow();
});
it.runIf(db)("walks the committed ledger once with no missing, duplicated or withdrawn reports",()=>{
  const {mandate:m,head}=readCommittedMandate(db!);
  const binding={owner:m.owner!,watermark:head.version,listRevision:0};
  const seen:string[]=[];
  let cursor:string|undefined;
  do{
    const page=resultPage(m,binding,{limit:30,cursor});
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(160*1024);
    seen.push(...page.items.map(row=>row.id));
    expect(seen.length).toBeLessThanOrEqual(m.views.length);
    cursor=page.cursor;
  }while(cursor);
  const expected=m.views.filter(v=>!v.withdrawn).toReversed().map(v=>v.id);
  expect(seen.length===new Set(seen).size && seen.every((id,i)=>id===expected[i])).toBe(true);
  expect(seen.length).toBe(expected.length);
  const preview=decisionPreview(m,binding.owner,seen[0]);
  expect(preview.view.id===seen[0]).toBe(true);
  expect(preview.receipts.every(r=>r.work===preview.view.work)).toBe(true);
});
