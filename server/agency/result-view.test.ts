import { expect, it } from "vitest";
import type { Mandate, Report, Work } from "../../shared/agency.ts";
import { readCommittedMandate } from "./mandate-db.ts";
import { committedResults, decisionPreview, resultPage, resultVersions, timelineQuery, readableMandate, knownArtifact, settingsVersion } from "./result-view.ts";
import { searchInvestments } from "./records.ts";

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

const db=process.env.OMB_L4_AUDIT_DB;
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
