import {mkdtempSync, readFileSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {expect,it,vi} from "vitest";
import {agentExperience,experienceWindows,personalRetention} from "./agent-experience.ts";
import {memoryStartMs} from "./memory-epoch.ts";
import {parseCandidates,statedInConversation} from "./memory-capture.ts";

it("links a Chinese owner correction and an independent work receipt to one subject, never a colleague", async()=>{
  const root=mkdtempSync(join(tmpdir(),"subject-"));
  const facts=new Map<string,object[]>();
  const client={configured:true,writable:true,rememberPrivate:vi.fn(async(input:Record<string,string>)=>{
    const list=facts.get(input.entity)??[];
    list.push({entity:input.entity,id:input.requestId,visibility:"private",text:input.fact,provenance:input.provenance});
    facts.set(input.entity,list);
    return {id:input.requestId};
  }),personalFacts:async(entity:string)=>facts.get(entity)??[],forget:vi.fn(async()=>({state:"committed"}))};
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
    const ask=vi.fn(async()=>JSON.stringify([{key:experienceWindows(at,"Asia/Singapore")[0],summary:"Verify trade direction independently."}]));
    await history.review("a",tomorrow,"Asia/Singapore",ask);
    expect(ask).toHaveBeenCalledOnce();
    const ref=client.rememberPrivate.mock.calls[2][0].provenance.split("/")[1];
    const summary=(await history.read("a",3000,{cutoff:tomorrow+1,refs:[ref]})).items[0];
    expect(summary?.parents).toContain(first!.ref);
    await history.withdraw("a",first!.ref);
    expect(open().visible("a",summary!.ref)).toBe(false);
    expect(open().visible("a",next!.ref)).toBe(true);
    expect(facts.size).toBe(1);
  }finally{rmSync(root,{recursive:true,force:true});}
});
it("reopens only the exact cited words for this subject and propagates a lost original to summaries",async()=>{
  const root=mkdtempSync(join(tmpdir(),"originals-"));
  try{
    const at=Date.now()-10000, facts:object[]=[];
    const turn={sourceAt:at,owner:true,turnId:"t",person:"Private. Use  separate\nwindows. Unrelated.",bot:"Acknowledged."};
    let current=true;
    const client={configured:true,writable:true,personalFacts:async()=>facts,forget:async()=>({state:"committed"}),
      rememberPrivate:async(i:Record<string,string>)=>{
        facts.push({entity:i.entity,id:i.requestId,visibility:"private",text:i.fact,provenance:i.provenance});
        return {id:i.requestId};
      }};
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
    const digest=await history.add("a",{kind:"summary",source:"day/1",at:at+10,text:"Review methodology.",parents:[chat!.ref,method!.ref]});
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
    const send=vi.fn().mockRejectedValueOnce(new Error("timeout")).mockRejectedValueOnce(new Error("gbrain_purged_content"));
    const receipt=vi.fn().mockResolvedValueOnce({id:"recovered"});
    const open=()=>agentExperience({configured:true,writable:true,rememberPrivate:send,factReceipt:receipt} as never,root,()=>true);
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
  const facts:Record<string,string>[]=[];
  const client={configured:true,writable:true,rememberPrivate:async(input:Record<string,string>)=>{
    facts.push({entity:input.entity,id:input.requestId,visibility:"private",text:input.fact,provenance:input.provenance});
    return {id:input.requestId};
  },personalFacts:async()=>facts};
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
  const facts:Record<string,string>[]=[];
  const client={configured:true,writable:true,rememberPrivate:async(i:Record<string,string>)=>{
    facts.push({entity:i.entity,id:i.requestId,visibility:"private",text:i.fact,provenance:i.provenance});
    return {id:i.requestId};
  },personalFacts:async()=>facts};
  try{
    const open=()=>agentExperience(client as never,root,()=>true);
    const history=open(),at=Date.now()-100,zone="Asia/Singapore",now=at+86400000;
    const seen=new Set<string>();
    for(let n=0;n<28;n++)await history.add("a",{kind:"experience",at,source:"chat/"+n,
      text:"Check the original receipt before drawing a conclusion. ".repeat(20)+n});
    for(let i=0;i<10 && seen.size<28;i++){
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
  const facts=new Map<string,object[]>(),day=86400000,at=Date.now()-1000;
  const client={configured:true,writable:true,rememberPrivate:async(input:Record<string,string>)=>{
    const rows=facts.get(input.entity)??[];
    rows.push({id:input.requestId,entity:input.entity,text:input.fact,visibility:"private",provenance:input.provenance});
    facts.set(input.entity,rows);
    return {id:input.requestId};
  },personalFacts:async(entity:string)=>facts.get(entity)??[]};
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
  const facts:Record<string,string>[]=[];
  const matches=vi.fn(async()=>facts.map(({id,entity})=>({id,entity,weighted:true})));
  const client={configured:true,writable:true,rememberPrivate:async(input:Record<string,string>)=>{
    facts.push({entity:input.entity,id:input.requestId,visibility:"private",text:input.fact,provenance:input.provenance});
    return {id:input.requestId};
  },personalFacts:async()=>facts,personalMatches:matches,forget:async()=>({state:"committed"})};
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
    const send=vi.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce({id:"123"});
    const open=()=>agentExperience({configured:true,writable:true,rememberPrivate:send} as never,root,()=>true);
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
  const facts: Record<string, string>[] = [];
  const runConsolidation = vi.fn(async () => ({
    source: "default" as const,
    timezone: "Asia/Shanghai",
    llmCalls: 0,
    noop: false,
    scalesRun: ["day"],
    segmentsWritten: 1,
    segments: [],
    watermarks: [],
  }));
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
  const client = {
    configured: true,
    writable: true,
    rememberPrivate: async (i: Record<string, string>) => {
      facts.push({ entity: i.entity, id: i.requestId, visibility: "private", text: i.fact, provenance: i.provenance });
      return { id: i.requestId };
    },
    personalFacts: async () => facts,
    forgetPrivate,
    runConsolidation,
  };
  try {
    const history = agentExperience(client as never, root, () => true);
    const at = Date.now() - 100;
    const item = await history.add("a", { kind: "revision", at, source: "work/p2/1", text: "Verify depth before chasing breakouts." });
    const ask = vi.fn(async () => JSON.stringify([{
      key: experienceWindows(at, "Asia/Shanghai")[0],
      parts: [{ refs: [item!.ref], summary: "Check depth before breakout entries." }],
    }]));
    await history.review("a", at + 86400000, "Asia/Shanghai", ask);
    expect(runConsolidation).toHaveBeenCalledOnce();
    await history.consolidate("a", { scales: ["day"], timezone: "Asia/Shanghai" });
    expect(runConsolidation).toHaveBeenCalledTimes(2);
    await history.withdraw("a", item!.ref);
    expect(forgetPrivate).toHaveBeenCalledTimes(2); // withdrawn primary fact + cascaded summary fact
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("passes real sharded entity (e.g. -1) to runConsolidation in review() and consolidate()", async () => {
  const root = mkdtempSync(join(tmpdir(), "p2-shard-"));
  const facts: Record<string, string>[] = [];
  const runConsolidation = vi.fn(async (input: { entity: string }) => ({
    source: "default" as const,
    timezone: "Asia/Shanghai",
    llmCalls: 0,
    noop: false,
    scalesRun: ["day"],
    segmentsWritten: 1,
    segments: [{ id: input.entity, scale: "day", window_key: "day/2026-12-20", segment_key: "k" }],
    watermarks: [],
  }));
  const client = {
    configured: true,
    writable: true,
    rememberPrivate: async (i: Record<string, string>) => {
      facts.push({ entity: i.entity, id: i.requestId, visibility: "private", text: i.fact, provenance: i.provenance });
      return { id: i.requestId };
    },
    personalFacts: async () => facts,
    runConsolidation,
  };
  try {
    const history = agentExperience(client as never, root, () => true);
    const at = Date.now() - 100;
    let lastItem: { ref: string } | undefined;
    // Write 65 short items so all fit in one review batch and the 65th item lands on shard `-1`.
    for (let i = 0; i < 65; i++) {
      lastItem = await history.add("a", { kind: "revision", at, source: `work/shard/${i}`, text: `Note ${i}.` });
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
    for (let i = 0; i < 6 && !runConsolidation.mock.calls.some(c => c[0].entity === shard1Entity); i++) {
      await history.review("a", at + 86400000, "Asia/Shanghai", ask);
    }
    expect(runConsolidation.mock.calls.some(c => c[0].entity === shard1Entity)).toBe(true);

    runConsolidation.mockClear();
    const merged = await history.consolidate("a", { scales: ["day"], timezone: "Asia/Shanghai" });
    expect(runConsolidation).toHaveBeenCalledTimes(2);
    expect(runConsolidation.mock.calls.map(c => c[0].entity)).toContain(shard1Entity);
    expect(merged?.segmentsWritten).toBe(2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("emits non-blocking Phase 3 utility events (shown/cited/refuted/independent_verified) and degrades safely", async () => {
  const root = mkdtempSync(join(tmpdir(), "p3-util-"));
  const facts: Record<string, string>[] = [];
  let seq = 100;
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
  const client = {
    configured: true,
    writable: true,
    rememberPrivate: async (i: Record<string, string>) => {
      const id = String(++seq);
      facts.push({ entity: i.entity, id, visibility: "private", text: i.fact, provenance: i.provenance });
      return { id };
    },
    personalFacts: async () => facts,
    reportUtility,
    dialecticRecall,
  };
  try {
    const history = agentExperience(client as never, root, () => true);
    const at = Date.now() - 10_000;
    const item = await history.add("a", { kind: "revision", at, source: "work/w1/view/v1/r1", text: "Check depth before breakout entries." });
    // read() emits shown even when reportUtility rejects (no crash / no block)
    const readRes = await history.read("a", 1200, { query: "depth breakout", taskId: "task-1" });
    expect(readRes.items).toHaveLength(1);
    history.reportCited("a", "task-1", [item!.ref]);
    history.validateMethod("a", "r1", { receipt: "val-1", work: "w2", method: "m1", input: "ds1", at: at + 9000, window: [Math.floor(at / 1000) + 1, Math.floor(at / 1000) + 5] });
    history.retireMethod("a", item!.ref, "counterexample");
    await new Promise(r => setTimeout(r, 20));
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
