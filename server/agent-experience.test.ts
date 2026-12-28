import {mkdtempSync, readFileSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {afterEach,expect,it,vi} from "vitest";
import type {createSharedMemory} from "./shared-memory.ts";
import {agentExperience,experienceWindows,personalRetention} from "./agent-experience.ts";
import {memoryStartMs} from "./memory-epoch.ts";
import {parseCandidates,statedInConversation} from "./memory-capture.ts";

type Client=ReturnType<typeof createSharedMemory>;
type Write=Parameters<Client["rememberPrivate"]>[0];
type Consolidation=Parameters<Client["runConsolidation"]>[0];
afterEach(()=>{vi.restoreAllMocks();});
function advanceClock(now:number){vi.spyOn(Date,"now").mockReturnValue(now);}

// Mirror a committed receipt and its independent read-back, including parent
// identities, episode metadata, owner authority and exact consolidation parts.
function memoryFixture(){
  const facts:{id:string;entity:string;text:string;provenance:string;visibility:string;parents:string[];
    episode?:Record<string,unknown>;authority?:string;ingestedAt:string}[]=[];
  const rememberPrivate=vi.fn(async (input:Write)=>{
    const id=String(facts.length+1);
    const episode=input.event?.episode;
    facts.push({id,entity:input.entity,text:input.fact,visibility:"private",provenance:input.provenance,
      parents:input.event?.parents??[],episode,authority:episode?.kind==="correction"?"owner_correction":undefined,
      ingestedAt:new Date(Date.now()).toISOString()});
    return {id};
  });
  const runConsolidation=vi.fn(async(input:Consolidation)=>{
    const segments=(input.parts??[]).map((part,i)=>({...part,id:"seg-"+i,version:1,
      primary_fact_ids:part.fact_ids,summary_text:part.summary}));
    return {segments,segmentsWritten:segments.length};
  });
  const client={configured:true,writable:true,rememberPrivate,runConsolidation,
    personalFacts:async(entity:string)=>facts.filter(f=>f.entity===entity),
    triageConsolidation:vi.fn(async({factIds}:{factIds:string[]})=>({
      keptIds:factIds,whitelistBypassIds:[],coldArchivedIds:[],skippedIds:[]})),
    consolidationStatus:async()=>({segments:[]}),
    listMentalModels:async()=>({models:[]}),listPeerProfiles:async()=>({profiles:[]}),
    forgetPrivate:vi.fn(async({id}:{id:string})=>({id,state:"committed",expired:true}))};
  return {facts,client};
}


it("links a Chinese owner correction and an independent work receipt to one subject, never a colleague", async()=>{
  const root=mkdtempSync(join(tmpdir(),"subject-"));
  const {client,facts}=memoryFixture();
  const open=()=>agentExperience(client as never,root,()=>true);
  try{
    const history=open(),at=Math.max(memoryStartMs,Date.now())-1;
    const evidence="以后判断方向要核对成交证据。";
    const note={aboutSelf:true,text:"Check trades before inferring direction.",kind:"decision",evidence};
    const parsed=parseCandidates(JSON.stringify([note,{...note,text:evidence}]),"2026-12-25");
    expect(parsed).toHaveLength(1);
    expect(statedInConversation(parsed[0],[{person:evidence,bot:""}],false)).toBe(true);
    const correction={kind:"correction" as const,at,source:"chat/t/1",text:parsed[0].text};
    const [first,next]=await Promise.all([history.add("a",correction),
      history.add("a",{kind:"revision",at,source:"work/w/2",text:"Price and OI alone cannot identify order flow."})]);
    await history.add("a",correction);
    expect(client.rememberPrivate).toHaveBeenCalledTimes(2);
    expect(await open().read("a",1200,{cutoff:Date.now()})).toMatchObject({status:"ready",items:[{ref:first!.ref},{ref:next!.ref}]});
    expect((await open().read("b",1200)).items).toEqual([]);
    expect((await open().read("a",1200,{cutoff:at-1})).items).toEqual([]);
    expect((await open().read("a",1200,{cutoff:at})).items).toEqual([]);
    expect((await open().read("a",1)).items).toEqual([]);
    const tomorrow=at+86400000;
    advanceClock(tomorrow);
    const ask=vi.fn(async()=>JSON.stringify([{key:experienceWindows(at,"Asia/Singapore")[0],summary:"Verify trade direction independently."}]));
    await history.review("a",tomorrow,"Asia/Singapore",ask);
    expect(ask).toHaveBeenCalledOnce();
    const ref=client.rememberPrivate.mock.calls[2][0].provenance.split("/")[1];
    const summary=(await history.read("a",3000,{cutoff:tomorrow+1,refs:[ref]})).items[0];
    expect(summary?.parents).toContain(first!.ref);
    await history.withdraw("a",first!.ref);
    expect(open().visible("a",summary!.ref)).toBe(false);
    expect(open().visible("a",next!.ref)).toBe(true);
    expect(new Set(facts.map(f=>f.entity)).size).toBe(1);
  }finally{rmSync(root,{recursive:true,force:true});}
});
it("reopens only the exact cited words for this subject and propagates a lost original to summaries",async()=>{
  const root=mkdtempSync(join(tmpdir(),"originals-"));
  try{
    const at=Date.now()-10000;
    const turn={sourceAt:at,owner:true,turnId:"t",person:"Private. Use  separate\nwindows. Unrelated.",bot:"Acknowledged."};
    let current=true;
    const {client}=memoryFixture();
    const open=()=>agentExperience(client as never,root,()=>true,{
      turn:(bot,thread,id)=>bot==="a" && thread==="private" && id==="t"?turn:null,
      request:(bot,ref)=>bot==="a" && ref==="ask/owner/v1"?{at,text:"Other. Check volume. Hidden."}:undefined,
      decision:()=>current,
    });
    const history=open(),source="chat/private/t/abc",owner="work/ask/owner/v1";
    const entry={kind:"correction" as const,source,at,quote:"Use separate windows.",text:"Compare disjoint intervals."};
    const chat=await history.add("a",entry);
    expect(chat?.status).toBe("committed");
    const work=await history.add("a",{...entry,source:owner,quote:"Check volume.",text:"Verify volume."});
    expect(work?.status).toBe("committed");
    const method=await history.add("a",{kind:"revision",source:"work/w/view/d/v1/job",at,text:"Check raw evidence."});
    const digest=await history.add("a",{kind:"summary",source:"summary/day/1",window:experienceWindows(at,"Asia/Singapore")[0],at:at+10,text:"Review methodology.",parents:[chat!.ref,method!.ref]});
    const from=async(bot:string,ref:string)=>(await open().read(bot,1200,{refs:[ref]})).items;
    expect((await from("a",source))[0]?.original).toEqual({speaker:"owner",quote:"Use  separate\nwindows."});
    expect((await from("a",owner))[0]?.original).toEqual({speaker:"owner",quote:"Check volume."});
    expect((await from("a",chat!.ref))[0]).not.toHaveProperty("original");
    expect(await from("a",source+"1")).toEqual([]);
    expect(await from("b",source)).toEqual([]);
    expect(await history.add("a",{...entry,source:source+"2",quote:"Invented."})).toBeUndefined();
    expect(open().visible("a",digest!.ref)).toBe(true);
    const combined=await open().read("a",1200,{query:"methodology"});
    expect(combined.items.map(i=>i.ref)).toContain(chat!.ref);
    expect(combined.items.map(i=>i.ref)).toContain(digest!.ref);
    const guidance=await open().workGuidance("a",600);
    expect(guidance.text).toContain("Compare disjoint intervals.");
    expect(guidance.text).not.toMatch(/private\/t|Check raw evidence|Review methodology|Verify volume|Use  separate/);
    expect((await open().workGuidance("b",600)).text).toBe("");
    expect((await open().workGuidance("a",1)).text).toBe("");
    const before=history.correctionVersion("a");
    turn.owner=false;
    expect(await from("a",chat!.ref)).toEqual([]);
    expect((await open().workGuidance("a",600)).text).toBe("");
    expect(history.correctionVersion("a")).not.toBe(before);
    turn.owner=true;
    turn.person=turn.person.replace("windows","samples");
    expect(await from("a",source)).toEqual([]);
    expect(open().visible("a",digest!.ref)).toBe(false);
    turn.person=turn.person.replace("samples","windows");
    current=false;
    expect(open().visible("a",digest!.ref)).toBe(false);
    expect(await from("a",method!.ref)).toEqual([]);
    await history.withdraw("a",work!.ref);
    expect(await from("a",owner)).toEqual([]);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("reconciles the first request after a lost response and does not replay withdrawn or purged text",async()=>{
  const root=mkdtempSync(join(tmpdir(),"subject-receipt-"));
  try{
    const {client}=memoryFixture();
    const send=vi.fn(async(input:Write)=>{await client.rememberPrivate(input);throw new Error("timeout");})
      .mockImplementationOnce(async input=>{await client.rememberPrivate(input);throw new Error("timeout");})
      .mockRejectedValueOnce(new Error("gbrain_purged_content"));
    const receipt=vi.fn().mockResolvedValueOnce({id:"1"});
    const open=()=>agentExperience({...client,rememberPrivate:send,factReceipt:receipt} as never,root,()=>true);
    const note={kind:"correction" as const,source:"chat/t/owner/1",at:memoryStartMs+1,text:"Compare observed trades first."};
    const version=open().correctionVersion("a");
    const first=await open().add("a",note);
    expect(first?.status).toBe("pending");
    await open().flush("a");
    expect(open().visible("a",first!.ref)).toBe(true);
    expect(open().correctionVersion("a")).not.toBe(version);
    const other=await open().add("a",{...note,source:"chat/t/owner/2",text:"A retired instruction."});
    expect(other?.status).toBe("failed");
    await open().flush("a");
    expect(send).toHaveBeenCalledTimes(2);
    expect(receipt).toHaveBeenCalledWith(send.mock.calls[0][0].requestId,send.mock.calls[0][0].entity);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("keeps independent calendar sections traceable through restart, selective correction and annual recall",async()=>{
  const root=mkdtempSync(join(tmpdir(),"personal-review-"));
  const {client,facts}=memoryFixture();
  try{
    const open=()=>agentExperience(client as never,root,()=>true);
    const start=Date.now()-100,now=start+370*86400000,zone="Asia/Singapore";
    const history=open(),keys=experienceWindows(start,zone);
    const a=await history.add("a",{kind:"revision",at:start,source:"work/a",text:"Count publications at the destination."});
    const b=await history.add("a",{kind:"revision",at:start,source:"work/b",text:"Compare timestamps before interpreting a quote."});
    const ask=vi.fn(async(prompt:string)=>{
      const {windows,originals,navigation}=JSON.parse(prompt.split("\n").at(-1)!);
      const level=ask.mock.calls.length-1;
      expect(windows.map((w:{key:string})=>w.key)).toEqual([keys[level]]);
      expect(originals.map((o:{ref:string})=>o.ref).sort()).toEqual([a!.ref,b!.ref].sort());
      if(level){
        expect(navigation.some((n:{window:string})=>n.window===keys[level-1])).toBe(true);
        expect(JSON.stringify(navigation)).toContain("Check the delivery receipt.");
      } else expect(navigation).toEqual([]);
      return JSON.stringify(keys.map(key=>({key,parts:[
        {refs:[a!.ref],summary:"Check the delivery receipt."},{refs:[b!.ref],summary:"Compare timestamps."}]})));
    });
    advanceClock(now);
    for(let i=0;i<keys.length;i++)await history.review("a",now,zone,ask);
    expect(facts).toHaveLength(12);
    expect(history.scheduleReview("b",a!.ref,now+1)).toBeUndefined();
    expect(history.scheduleReview("a",b!.ref,now+1)?.reviewAt).toBe(now+1);
    expect(history.scheduleReview("a",b!.ref,null)?.reviewAt).toBeNull();
    expect(history.scheduleReview("a",a!.ref,now+2)?.reviewAt).toBe(now+2);
    const annual=facts.filter(f=>f.text.startsWith("Review year/")).map(f=>f.provenance.split("/")[1]);
    const reload=open();
    await reload.review("a",now+1,zone,ask);
    expect(ask).toHaveBeenCalledTimes(5);
    const once=vi.fn(async(prompt:string)=>{
      expect(prompt).toContain(a!.ref);
      expect(prompt).not.toContain(b!.ref);
      return JSON.stringify([{key:"review/"+(now+2),parts:[]}]);
    });
    await reload.review("a",now+3,zone,once);
    await open().review("a",now+4,zone,once);
    expect(once).toHaveBeenCalledOnce();
    const relevant=await reload.read("a",1200,{cutoff:now+10,ambient:true,query:"Compare timestamps"});
    expect(relevant.items[0]).toMatchObject({ref:b!.ref,kind:"revision"});
    expect((await reload.read("b",1200,{ambient:true,query:"Compare timestamps"})).items).toEqual([]);
    const {items}=await reload.read("a",3000,{cutoff:now+10,refs:annual});
    expect(items).toHaveLength(2);
    expect(items[0].links).toHaveLength(4);
    expect(items[0].links![0].version).toMatch(/^[0-9a-f]{64}$/);
    await reload.add("a",{kind:"correction",at:start+10,source:"chat/fix",replaces:a!.ref,text:"The mirror must also have a receipt."});
    expect(reload.visible("a",annual[0])).toBe(false);
    expect(reload.visible("a",annual[1])).toBe(true);
    const remaining=await reload.read("a",3000,{cutoff:now+10,window:keys[4],zone});
    expect(remaining.items.some(i=>i.ref===annual[1])).toBe(true);
    expect(remaining.items.some(i=>i.ref===annual[0])).toBe(false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("resumes large windows with the verified prior section and never reuses a summary as evidence",async()=>{
  const root=mkdtempSync(join(tmpdir(),"personal-page-"));
  const {client}=memoryFixture();
  try{
    const open=()=>agentExperience(client as never,root,()=>true);
    const history=open(),at=Date.now()-100,zone="Asia/Singapore",now=at+86400000;
    const seen=new Set<string>();
    for(let n=0;n<28;n++)await history.add("a",{kind:"experience",at,source:"chat/"+n,
      text:"Check the original receipt before drawing a conclusion. ".repeat(20)+n});
    for(let i=0;i<10 && seen.size<28;i++){
      advanceClock(now+i);
      await open().review("a",now+i,zone,async prompt=>{
        const {windows,originals,navigation}=JSON.parse(prompt.split("\n").at(-1)!);
        if(i)expect(navigation.some((n:{summary:string})=>n.summary.includes("Read the primary receipt."))).toBe(true);
        for(const item of originals){
          expect(item.kind).toBe("experience");
          expect(seen.has(item.ref)).toBe(false);
          seen.add(item.ref);
        }
        return JSON.stringify([{key:windows[0].key,parts:[{refs:[originals[0].ref],summary:"Read the primary receipt."}]}]);
      });
    }
    expect(seen.size).toBe(28);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("fades routine detail without weakening corrections, exact history or relevant incidents",async()=>{
  const root=mkdtempSync(join(tmpdir(),"personal-age-"));
  const day=86400000,at=Date.now()-1000;
  const {client}=memoryFixture();
  try{
    const history=agentExperience(client as never,root,()=>true);
    for(const [category,days] of [["detail",7],["method",90],["incident",365]] as const)
      expect(personalRetention({kind:"experience",category,at},at+days*day)).toBeCloseTo(.5);
    const old=await history.add("a",{kind:"experience",at,text:"A temporary directory layout.",source:"chat/1"});
    const incident=await history.add("a",{kind:"revision",category:"incident",at,source:"work/x/1",
      text:"After a mirror outage verify the published article, including duplicates."});
    await history.add("a",{kind:"correction",at,source:"chat/2",text:"Check original sources before citing them."});
    const method=await history.add("a",{kind:"revision",at,source:"work/one/view/v1/research1",
      text:"Align the close and availability clocks independently."});
    const future=at+4*365*day;
    const read=async(cutoff:number,query?:string,refs?:string[])=>
      (await history.read("a",1500,{cutoff,query,refs})).items.map(x=>x.ref);
    expect(await read(future)).toHaveLength(1);
    expect(await read(future,"mirror outage")).toContain(incident!.ref);
    expect(await read(future,undefined,[old!.ref])).toEqual([old!.ref]);
    expect(await read(at+300*day)).not.toContain(method!.ref);
    const proof={receipt:"verified",at:at+10*day,work:"two",method:"frozen",input:"dataset",window:[(at+day)/1000,(at+day*9)/1000]};
    history.validateMethod("a","research1",{...proof,work:"one"});
    expect(await read(at+300*day)).not.toContain(method!.ref);
    const support=async()=> (await history.read("a",1500,{cutoff:future,refs:[method!.ref]})).items[0]?.support;
    expect(await support()).toEqual({kind:"hypothesis",receipts:[]});
    history.validateMethod("a","research1",proof);
    history.validateMethod("a","research1",{...proof,input:"other",work:"three",receipt:"overlap"});
    expect(await read(at+300*day)).toContain(method!.ref);
    expect(await read(at+600*day)).not.toContain(method!.ref);
    expect(await support()).toEqual({kind:"independent",receipts:["verified"]});
    history.revokeValidation("a","verified");
    expect(await support()).toEqual({kind:"hypothesis",receipts:[]});
    expect(await read(at+300*day)).not.toContain(method!.ref);
    history.retireMethod("a",method!.ref,"counterexample");
    expect(history.visible("a",method!.ref)).toBe(false);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("recovers a faded English incident for a Chinese question in a short history without reviving a withdrawal",async()=>{
  const root=mkdtempSync(join(tmpdir(),"personal-match-"));
  const {client:base,facts}=memoryFixture();
  const matches=vi.fn(async(_query:string)=>facts.map(({id,entity})=>({id,entity,weighted:true})));
  const client={...base,personalMatches:matches};
  try{
    const history=agentExperience(client as never,root,()=>true);
    const at=Date.now()-100,cutoff=at+4*365*86400000;
    const incident=await history.add("one",{kind:"revision",category:"incident",at,source:"work/one/news",
      text:"The primary index recovered before the mirror. Verify both."});
    await history.add("two",{kind:"revision",at,source:"work/two/news",text:"A separate private event."});
    expect((await history.read("one",700,{cutoff})).items).toHaveLength(0);
    expect(matches).not.toHaveBeenCalled();
    const query="上次新闻镜像漏采是怎么发现的？";
    const recent=await history.read("one",700,{query});
    expect(recent.items[0]?.ref).toBe(incident!.ref);
    expect(matches).toHaveBeenCalledOnce();
    expect(matches.mock.calls[0][0]).toMatch(/news.*mirror/);
    expect(matches.mock.calls[0][0]).not.toMatch(/\p{Script=Han}/u);
    matches.mockClear();
    const result=await history.read("one",700,{cutoff,query});
    expect(result.items.map(item=>item.ref)).toEqual([incident!.ref]);
    expect(matches).toHaveBeenCalledOnce();
    await history.withdraw("one",incident!.ref);
    expect((await history.read("one",700,{cutoff,query})).items).toHaveLength(0);
    expect(matches).toHaveBeenCalledOnce();
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("uses local calendar boundaries and retries pending receipts under the same key",async()=>{
  expect(experienceWindows(Date.parse("2026-12-31T16:00:00Z"),"Asia/Singapore"))
    .toEqual(["day/2027-01-01","week/2026-12-28","month/2027-01","quarter/2027-Q1","year/2027"]);
  const root=mkdtempSync(join(tmpdir(),"retry-"));
  try{
    const {client}=memoryFixture();
    const send=vi.fn(client.rememberPrivate.getMockImplementation()!).mockRejectedValueOnce(new Error("timeout"));
    const open=()=>agentExperience({...client,rememberPrivate:send} as never,root,()=>true);
    const event={kind:"revision" as const,at:memoryStartMs+1,source:"work/1",text:"Inspect first-visible timestamps."};
    const first=await open().add("a",event);
    expect(first?.status).toBe("pending");
    expect((await open().add("a",event))?.status).toBe("committed");
    expect(send.mock.calls[0]).toEqual(send.mock.calls[1]);
    expect(readFileSync(join(root,"bots","a","experience-"+memoryStartMs/1000+".json"),"utf8")).not.toContain(event.text);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("syncs five-scale review segments and cascade-retired remote ids through GBrain Phase 2 endpoints", async () => {
  const root = mkdtempSync(join(tmpdir(), "p2-exp-"));
  const {client:base}=memoryFixture();
  const {runConsolidation}=base;
  const forgetPrivate = vi.fn(async (input: { id: string; requestId: string; reason: string; entity: string }) => ({
    source: "default" as const,
    id: input.id,
    state: "committed" as const,
    expired: true as const,
    confirmation: "INTERNAL_FORGET_COMMITTED",
    affectedDerived: {
      facts: [],
      consolidationSegments: [{ id: "seg-1", scale: "day", window_key: "day/2026-12-20", segment_key: "k1" }],
      mentalModels: [],
      temporalEdges: [],
    },
  }));
  const client={...base,forgetPrivate};
  try {
    const history = agentExperience(client as never, root, () => true);
    const at = Date.now() - 100;
    const item = await history.add("a", { kind: "revision", at, source: "work/p2/1", text: "Verify depth before chasing breakouts." });
    const ask = vi.fn(async () => JSON.stringify([{
      key: experienceWindows(at, "Asia/Shanghai")[0],
      parts: [{ refs: [item!.ref], summary: "Check depth before breakout entries." }],
    }]));
    advanceClock(at+86400000);
    await history.review("a", at + 86400000, "Asia/Shanghai", ask);
    expect(runConsolidation).toHaveBeenCalledOnce();
    expect(runConsolidation.mock.calls[0][0].parts?.[0].fact_ids).toEqual([item?.remote]);
    await history.consolidate("a", { scales: ["day"], timezone: "Asia/Shanghai" });
    expect(runConsolidation).toHaveBeenCalledTimes(2);
    await history.withdraw("a", item!.ref);
    expect(forgetPrivate).toHaveBeenCalledTimes(2); // withdrawn primary fact + cascaded summary fact
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("triages every real shard and consolidates once under the owning subject across shards", async () => {
  const root = mkdtempSync(join(tmpdir(), "p2-shard-"));
  const {client,facts}=memoryFixture();
  const {runConsolidation}=client;
  try {
    const history = agentExperience(client as never, root, () => true);
    const at = Date.now() - 100;
    let lastItem: { ref: string } | undefined;
    // Reach the next shard and process multiple bounded batches.
    for (let i = 0; i < 65; i++) {
      lastItem = await history.add("a", { kind: "revision", at, source: `work/shard/${i}`, text: `Check the receipt for item ${i}.` });
    }
    const shard1Entity = facts[64]!.entity;
    expect(shard1Entity).toMatch(/-1$/);
    const ask = vi.fn(async (prompt: string) => {
      const { windows } = JSON.parse(prompt.split("\n").at(-1)!);
      const w = windows[0] as { key: string; refs: string[] };
      const chosen = w.refs.includes(lastItem!.ref) ? lastItem!.ref : w.refs[0]!;
      return JSON.stringify([{
        key: w.key,
        parts: [{ refs: [chosen], summary: "Shard review summary." }],
      }]);
    });
    advanceClock(at+86400000);
    const sawLast=()=>runConsolidation.mock.calls.some(([input])=>
      input.parts?.some(p=>p.fact_ids.includes(facts[64].id)));
    for (let i=0;i<12 && !sawLast();i++)await history.review("a",at+86400000,"Asia/Shanghai",ask);
    expect(sawLast()).toBe(true);
    expect(client.triageConsolidation).toHaveBeenCalledWith(expect.objectContaining({entity:shard1Entity,factIds:[facts[64].id]}));
    const scope={subject_id:shard1Entity.slice(0,-2),domain:"agent_private",visibility:"private",source_id:"default"};
    expect(runConsolidation.mock.calls.every(([input])=>input.scope?.subject_id===scope.subject_id)).toBe(true);
    runConsolidation.mockClear();
    await history.consolidate("a",{scales:["day"],timezone:"Asia/Shanghai"});
    expect(runConsolidation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({scope,onlyClosedWindows:true}));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("emits non-blocking Phase 3 utility events (shown/cited/refuted/independent_verified) and degrades safely", async () => {
  const root = mkdtempSync(join(tmpdir(), "p3-util-"));
  const {client:base}=memoryFixture();
  const reportUtility = vi.fn(async (_input: { events: Array<{ event_type: string }> }) => { throw new Error("gbrain_down"); });
  const dialecticRecall = vi.fn(async () => ({
    source: "default" as const,
    mode: "deterministic_zero_llm" as const,
    llmCalls: 0,
    sufficientEvidence: true,
    synthesis: "grounded",
    evolutionTimeline: [],
    supportingEvidence: [],
    counterexamples: [],
    openUncertainties: [],
    citations: [],
    mentalModels: [],
    consolidationSegments: [],
    peerProfiles: [],
    temporalWindow: null,
    degradedReasons: [],
  }));
  const client={...base,sendUtility:reportUtility,dialecticRecall};
  try {
    const history = agentExperience(client as never, root, () => true);
    const at = Date.now() - 10_000;
    const item = await history.add("a", { kind: "revision", at, source: "work/w1/view/v1/r1", text: "Check depth before breakout entries." });
    // Only a confirmed delivery counts as shown. A transport error must not stop the task.
    const readRes = await history.read("a", 1200, { query: "depth breakout", taskId: "task-1" });
    expect(readRes.items).toHaveLength(1);
    expect(reportUtility).not.toHaveBeenCalled();
    history.reportShown("a","task-1",[item!.ref]);
    history.reportCited("a", "task-1", [item!.ref]);
    history.validateMethod("a", "r1", { receipt: "val-1", work: "w2", method: "m1", input: "ds1", at: at + 9000, window: [Math.floor(at / 1000) + 1, Math.floor(at / 1000) + 5] });
    history.retireMethod("a", item!.ref, "counterexample");
    await history.flush("a");
    const types = reportUtility.mock.calls.flatMap(c => (c[0] as { events: Array<{ event_type: string }> }).events.map(e => e.event_type));
    expect(types).toContain("shown");
    expect(types).toContain("cited");
    expect(types).toContain("independent_verified");
    expect(types).toContain("refuted");
    const dia = await history.dialectic("a", "breakout depth");
    expect(dia?.sufficientEvidence).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("reads verified self and owner projections, excludes stale or misattributed views, and stops on withdrawal",async()=>{
  const root=mkdtempSync(join(tmpdir(),"views-"));
  try{
    const {client:base}=memoryFixture();
    const models:Record<string,unknown>[]=[],profiles:Record<string,unknown>[]=[];
    const client={...base,listMentalModels:async()=>({models}),listPeerProfiles:async()=>({profiles}),
      getMentalModel:async()=>({model:null}),getPeerProfile:async()=>({profile:null}),
      refreshMentalModel:async({scope,topic,currentView,supportingRefs}:{scope:{subject_id:string};topic:string;currentView:string;supportingRefs:string[];peerRole:string;peerId:string;summary:string})=>{
        const model={...scope,topic,current_view:currentView,supporting_refs:supportingRefs,counterexample_refs:[],version:1,stale:false};
        models.push(model);return {model};
      },
      upsertPeerProfile:async({scope,peerRole,peerId,summary,supportingRefs}:{scope:{subject_id:string};topic:string;currentView:string;supportingRefs:string[];peerRole:string;peerId:string;summary:string})=>{
        const profile={...scope,peer_role:peerRole,peer_id:peerId,authored_by:scope.subject_id,summary,
          supporting_refs:supportingRefs,counterexample_refs:[],version:1,stale:false};
        profiles.push(profile);return {profile};
      }};
    const history=agentExperience(client as never,root,()=>true),at=Date.now()-5000;
    const owner=await history.add("a",{kind:"correction",at,source:"chat/x/1",text:"Check original publication time."});
    await history.project("a");
    const self=await history.add("a",{kind:"revision",at,source:"work/w/1",text:"Separate volume from intent."});
    await history.project("a");
    const kinds=async()=>(await history.views("a",1200))?.map(r=>r.kind);
    expect(await kinds()).toEqual(expect.arrayContaining(["owner","self","Owner working agreements","Investment research practice"]));
    expect(await history.views("other",1200)).toEqual([]);
    profiles[1].authored_by="other";
    models[1].stale=true;
    expect(await kinds()).toEqual(["Owner working agreements","owner"]);
    await history.withdraw("a",owner!.ref);
    expect(await kinds()).toEqual([]);
    expect(history.visible("a",self!.ref)).toBe(true);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("uses only the recorded side of an authenticated joint receipt, even in the peer profile",async()=>{
  const root=mkdtempSync(join(tmpdir(),"peer-"));
  try{
    const {client:base,facts}=memoryFixture();
    const profiles=new Map<string,Record<string,unknown>>();
    const client={...base,
      factReceipt:async()=>undefined,
      getMentalModel:async()=>({model:null}),
      refreshMentalModel:async({supportingRefs}:Parameters<Client["refreshMentalModel"]>[0])=>({
        model:{version:1,stale:false,supporting_refs:supportingRefs}}),
      getPeerProfile:async({peerRole}:Parameters<Client["getPeerProfile"]>[0])=>({profile:profiles.get(peerRole!)}),
      upsertPeerProfile:async({scope,peerRole,peerId,summary,supportingRefs}:Parameters<Client["upsertPeerProfile"]>[0])=>{
        const profile={...scope,peer_role:peerRole,peer_id:peerId,authored_by:scope.subject_id,summary,
          supporting_refs:supportingRefs,counterexample_refs:[],version:1,stale:false};
        profiles.set(peerRole!,profile);return {profile};
      },
      expandMemories:async({scope}:Parameters<Client["expandMemories"]>[0])=>({
        items:facts.filter(f=>f.entity===scope?.entity).map(f=>({id:"fact:"+f.id,level:"L2",
          provenance:f.provenance,full_content:f.text,anchor:{fact_id:f.id,entity_slug:f.entity}})),
      })};
    let current=true;
    const history=agentExperience(client as never,root,()=>true,{
      turn:()=>null,request:()=>undefined,decision:()=>false,
      business:(bot,source)=>bot==="eng" && source==="business/engineering/joint" && current?
        {role:"engineering",peer:"chief",basis:"a".repeat(64)}:undefined,
    });
    const saved=await history.add("eng",{kind:"experience",source:"business/engineering/joint",
      at:Date.now()-5000,text:"My private incident note about a failed deployment."});
    await history.project("eng");
    const peer=profiles.get("peer")!;
    const views=()=>history.views("eng",1200);
    expect(await views()).toEqual([expect.objectContaining({kind:"peer",ref:saved!.ref,author:peer.subject_id,
      peer:peer.peer_id,basis:expect.stringContaining("only the recorded role"),text:expect.stringContaining("engineering")})]);
    expect(peer.subject_id).not.toBe(peer.peer_id);
    expect(JSON.stringify(peer)).not.toContain("private incident note");
    expect(await history.views("chief",1200)).toEqual([]);
    peer.authored_by=peer.peer_id;
    expect(await views()).toEqual([]);
    peer.authored_by=peer.subject_id;
    peer.stale=true;
    expect(await views()).toEqual([]);
    peer.stale=false;
    current=false;
    expect(await views()).toEqual([]);
    current=true;
    await history.withdraw("eng",saved!.ref);
    expect(await views()).toEqual([]);
  }finally{rmSync(root,{recursive:true,force:true});}
});

it("requests subject history on demand, keeps complete visible evidence and rejects unsupported synthesis",async()=>{
  const root=mkdtempSync(join(tmpdir(),"history-"));
  try{
    const {client:base}=memoryFixture();
    const at=Date.now()-10000,stamp=new Date(at).toISOString();
    const dialecticRecall=vi.fn(async(_input:unknown)=>({
      mode:"deterministic_zero_llm",llmCalls:0,sufficientEvidence:true,synthesis:"private raw answer",degradedReasons:[],
      citations:[{ref:"fact:1",kind:"fact"},{ref:"fact:999",kind:"fact"}],verificationNotice:{message:"Check evidence"},
      evolutionTimeline:[{stage:"revision",at:stamp,refs:["fact:1"]},{stage:"hidden",at:stamp,refs:["fact:999"]}]
    }));
    const history=agentExperience({...base,dialecticRecall} as never,root,()=>true);
    const saved=await history.add("a",{kind:"revision",source:"work/review",at,text:"Compare disjoint time windows."});
    await history.read("a",700,{query:"method"});
    const lookup=(budget:number)=>history.history("a","上季度为什么改判？",budget,"Asia/Singapore");
    await lookup(79);
    expect(dialecticRecall).not.toHaveBeenCalled();
    const result=await lookup(800);
    expect(dialecticRecall).toHaveBeenCalledWith(expect.objectContaining({
      scope:expect.objectContaining({domain:"agent_private",visibility:"private"}),query:expect.stringMatching(/last quarter.*revised judgment/),
      timezone:"Asia/Singapore",includePeers:false}));
    expect(result).toMatchObject({timeline:[{stage:"revision",refs:[saved!.ref]}],sufficient_evidence:false,
      verification_notice:{message:"Check evidence"}});
    expect(JSON.stringify(result)).not.toContain("private raw answer");
    await history.withdraw("a",saved!.ref);
    expect(await lookup(800)).toMatchObject({timeline:[],items:[],sufficient_evidence:false});
  }finally{rmSync(root,{recursive:true,force:true});}
});
