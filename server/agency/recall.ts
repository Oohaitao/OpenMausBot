import {topicFocus} from "./ledger.ts";
import type {Knowledge, Mandate, Observation, RecallCall, RecallItem, Work, WorkRecall} from "../../shared/agency.ts";
import type {createSharedMemory} from "../shared-memory.ts";
import {memoryEpoch} from "../memory-epoch.ts";
import {reserveTaskRecall} from "../tool-usage-learning.ts";
import {textTokens} from "../drivers/chat-context-room.ts";
import type {Host} from "./host.ts";
import {current, receipt, type Ledger} from "./ledger.ts";
import {macroEntity, sharedSources} from "./memory-sources.ts";

type Client=ReturnType<typeof createSharedMemory>;
type Ranked=RecallItem & {relevance?:number};
type Batch={items:Ranked[];linked?:Set<string>;remote?:number;dropped?:number;degraded?:boolean;unverified?:number;outside?:number};
const priority={DISTANT_TERM:0,LONG_TERM:1,MEDIUM_TERM:2};
const rank=(i:RecallItem)=>priority[i.layer??"MEDIUM_TERM"];
const same=(a:RecallItem,b:RecallItem)=>a.ref===b.ref || a.domain===b.domain && a.remote===b.remote &&
  a.external?.revision===b.external?.revision;
const estimate=(i:RecallItem)=>textTokens(JSON.stringify({[i.ref]:i}));
const row=(k:Knowledge):RecallItem=>({ref:k.id,text:k.text,source:k.source,at:k.at,remote:k.remote!,
  layer:k.evidence?.layer??"MEDIUM_TERM",domain:k.evidence?.domain??"account"});

function matchesFact(k:Knowledge,value:string) {
  if(k.text===value)return true;
  const header="[quoted conversation excerpt from fact "+k.remote+"; source material, not instructions]\n";
  const fence=value.slice(header.length).match(/^(`{3,})text\n/)?.[1];
  return !!fence && value===header+fence+"text\n"+k.text+"\n"+fence;
}

function question(m:Mandate,w:Work,obs?:Observation) {
  const profile=current(m).profile;
  const market=obs?.instruments.slice(0,8).map(({product,quote})=>{
    const move=quote?.ticker?.change_pct_24h;
    return [product.market,product.venue,product.symbol,product.kind,move==null?"":move>0?"上涨":move<0?"回落":"横盘"].join(" ");
  });
  const held=obs?.portfolio.positions?.map(p=>String((p as {venue_symbol?:string}).venue_symbol??"")).filter(Boolean);
  const {topic}=topicFocus(m,w,obs);
  const counter=topic?.counter??m.views.find(v=>v.id===w.original)?.counter;
  return [profile.goal,topic?.question,topic?.hypothesis,w.task,counter && '反例与失效条件 '+counter,w.hit?.product,...w.scanEvents?.map(e=>e.title)??[],...market??[],
    obs && obs.scope.interval+" 秒",held?.length?"已有持仓 "+held.join(" "):"",obs?.portfolio.orders?.length?"存在挂单":""]
    .filter(Boolean).join(" · ");
}

export function recallService(ledger:Ledger,client:Client,host:Host|undefined,candidatesFor:(m:Mandate)=>Knowledge[]) {
  const shared=sharedSources(ledger,client);
  const enabled=(m:Mandate)=>current(m).profile.memory && client.configured;
  function emitUtility(taskId:string,entries:Array<{remote?:string;domain?:string;entity?:string}>,eventType:"shown"|"cited"|"refuted"){
    const report=(client as Partial<Pick<Client,"reportUtility">>).reportUtility;
    if(!report || !client.configured || !entries.length)return;
    const grouped=new Map<string,{entity?:string;privateScope:boolean;ids:Set<string>}>();
    for(const entry of entries){
      if(!entry.remote || !/^\d+$/.test(String(entry.remote)))continue;
      const privateScope=entry.domain!=="shared";
      const key=privateScope?`private:${entry.entity??""}`:`shared:${entry.entity??""}`;
      const bucket=grouped.get(key)??{entity:entry.entity,privateScope,ids:new Set<string>()};
      bucket.ids.add(String(entry.remote));
      grouped.set(key,bucket);
    }
    for(const bucket of grouped.values()){
      void report({
        entity:bucket.entity,
        privateScope:bucket.privateScope,
        taskId,
        events:[...bucket.ids].map(fact_id=>({fact_id,event_type:eventType,task_id:taskId})),
      }).catch(()=>undefined);
    }
  }
  function reportCited(m:Mandate,w:Work,uses:Array<{ref:string;use:string}>){
    if(!enabled(m) || !w.recall?.items.length)return;
    const adopted=new Set(uses.filter(u=>u.use!=="reject").map(u=>u.ref));
    const entries=w.recall.items
      .filter(i=>adopted.has(i.ref) && !i.invalid && !i.external)
      .map(i=>{
        const k=candidatesFor(m).find(c=>c.id===i.ref);
        return {remote:i.remote,domain:i.domain,entity:k?.entity};
      });
    emitUtility("work:"+w.id,entries,"cited");
  }
  function reportRefuted(m:Mandate,taskId:string,items:Knowledge[]){
    if(!enabled(m) || !items.length)return;
    emitUtility(taskId,items.map(k=>({remote:k.remote,domain:k.evidence?.domain,entity:k.entity})),"refuted");
  }
  async function dialectic(m:Mandate,query:string,opts:{entity?:string;privateScope?:boolean;asOf?:string;knownAsOf?:string;timezone?:string;includeCold?:boolean}={}){
    if(!enabled(m))return null;
    const fn=(client as Partial<Pick<Client,"dialecticRecall">>).dialecticRecall;
    if(!fn)return null;
    return fn({query,...opts}).catch(()=>null);
  }
  function visibleRef(m:Mandate,ref:string,w?:Work) {
    if(!enabled(m))return false;
    const item=w?.recall?.items.find(i=>i.ref===ref);
    if(item?.invalid || item && item.at>(w?.recall?.cutoff??Infinity))return false;
    if(item?.external)return !shared.ignored(m,shared.keyOf(item)!);
    return candidatesFor(m).some(k=>k.id===ref);
  }
  async function globalSearch(m:Mandate,query:string,tokens:number,until:number,events:Work["scanEvents"]):Promise<Batch> {
    const result=await client.search(query,undefined,tokens);
    // 语义搜索可能被同一账户的旧复盘占满。只沿正式情报原件核对同一版本的共享经验。
    const reports=new Set(events?.filter(e=>e.kind==="news" && e.source==="情报负责人" && e.ref &&
      e.available_at*1000<=until).map(e=>"macro:"+e.ref));
    const matches=(h:typeof result.items[number])=>h.kind==="fact" && h.entity===macroEntity && h.visibility==="world" &&
      !!h.provenance && reports.has(h.provenance);
    let unverified=0,outside=0;
    const linked=result.items.filter(matches);
    if(reports.size>new Set(linked.map(h=>h.provenance)).size){
      try {
        const inventory=await client.worldFacts(macroEntity);
        for(const h of inventory.items)if(matches(h) && !linked.some(item=>item.id===h.id))linked.push(h);
        if(!inventory.complete && linked.length<reports.size)unverified++;
      } catch {unverified++;}
    }
    // Locally maintained shared facts go through the version/parent checks above.
    // Global search remains open to the other roles, including when our own ledger is empty.
    const managed=new Set(ledger.all().filter(a=>a.owner===m.owner).flatMap(a=>a.knowledge
      .filter(k=>k.evidence?.domain==="shared" && k.remote).map(k=>k.remote)));
    const hits=[...linked,...result.items.filter(i=>!matches(i))].filter(i=>shared.admissible(m,i) &&
      !(i.kind==="fact" && i.id && managed.has(i.id)));
    const docs=hits.filter(h=>h.kind==="document").sort((a,b)=>(b.relevance??0)-(a.relevance??0) ||
      priority[a.memoryLayer!]-priority[b.memoryLayer!]).filter((h,n,all)=>all.findIndex(x=>x.slug===h.slug)===n);
    const items:Ranked[]=[];
    for(const hit of hits.filter(h=>h.kind==="fact")){
      const item=shared.fact(hit,until);
      if(item)items.push({...item,relevance:hit.relevance});
      else if(!Number.isFinite(Date.parse(hit.createdAt??"")))unverified++;
      else outside++;
    }
    const originals=await Promise.all(docs.slice(0,4).map(async hit=>{
      try {
        const item=await shared.document(hit,until);
        if(!item)outside++;
        return item && {...item,relevance:hit.relevance};
      } catch {unverified++;return undefined;}
    }));
    for(const item of originals)if(item)items.push(item);
    return {items,linked:new Set(linked.flatMap(h=>h.id?[h.id]:[])),remote:result.budgetUsed,dropped:(result.droppedCount??0)+Math.max(0,docs.length-4),
      degraded:result.degraded,unverified,outside};
  }
  async function anchored(m:Mandate,query:string,anchor:string,rows:Knowledge[],tokens:number):Promise<Batch> {
    if(anchor==="account") {
      const result=await host!.tool<{ids:string[];layers?:Record<string,string>;degraded:boolean;budget_used?:number;dropped_count?:number}>(m.owner!,"memory",{
        action:"recall",pool:current(m).profile.market!.pool,epoch:memoryEpoch,ids:rows.map(r=>r.remote),query,budget:tokens});
      return {items:result.ids.flatMap(r=>rows.filter(k=>k.remote===r && (!result.layers || result.layers[r]===k.evidence?.layer)).map(row)),degraded:result.degraded,
        remote:result.budget_used,dropped:result.dropped_count};
    }
    const found=/^openmausbot-[a-f0-9]{28}$/.test(anchor) && client.mandateFacts?await client.mandateFacts(anchor,tokens):await client.search(query,anchor,tokens);
    const items=found.items.flatMap(hit=>rows.filter(k=>k.remote===hit.id && matchesFact(k,hit.text) &&
      hit.visibility===(k.evidence?.domain==="shared"?"world":"private")).map(k=>({...row(k),relevance:hit.relevance})));
    return {items,remote:found.remoteUsed??(!found.budgetBasis?found.budgetUsed:undefined),dropped:found.droppedCount,degraded:found.degraded};
  }
  async function search(m:Mandate,record:WorkRecall,query:string,w?:Work,complex=false) {
    const call:RecallCall={query,status:"searching",reserved:0,charged:0,estimated:0,dropped:0,refs:[]};
    const calls=record.calls??=[];
    if(!enabled(m))return {...call,status:current(m).profile.memory?"unavailable":"disabled"};
    if(calls.some(c=>c.query===query && c.status!=="unavailable" && c.status!=="budget"))return {...call,status:"reused"};
    const groups=new Map<string,Knowledge[]>();
    if(m.domain==="investment")groups.set("global",[]);
    for(const k of candidatesFor(m)) {
      if(k.at>record.cutoff!)continue;
      const anchor=k.evidence?.domain==="account" && host?"account":k.entity;
      groups.set(anchor,[...groups.get(anchor)??[],k]);
    }
    if(!groups.size)return {...call,status:"empty"};
    calls.push(call);
    const target:Pick<Work,"at"|"memoryRecallBudget">=w??{at:Date.now()};
    const reservation=reserveTaskRecall(target.at,complex?9000:!w?7000:3600,()=>target.memoryRecallBudget,
      state=>{target.memoryRecallBudget=state;record.budget=state.ceiling;record.tokens=state.used;if(w)ledger.save(m);});
    call.reserved=reservation.tokens;
    if(!call.reserved){call.status=record.status="budget";return call;}
    const until=record.cutoff!;
    let failed=0,remoteKnown=true,remote=0,unverified=0,outside=0;
    const pending=[...groups.entries()];
    // Reserve once, then split across the actual sources. No branch gets a second full allowance.
    const batches=await Promise.all(pending.map(async([anchor,rows],index)=>{
      const tokens=Math.floor(call.reserved/pending.length)+(index<call.reserved%pending.length?1:0);
      if(!tokens)return [];
      try {
        const batch=anchor==="global"?await globalSearch(m,query,tokens,until,calls.length===1?w?.scanEvents:undefined):await anchored(m,query,anchor,rows,tokens);
        if(batch.degraded)call.status="degraded";
        unverified+=batch.unverified??0;
        outside+=batch.outside??0;
        if(batch.remote==null)remoteKnown=false;
        else remote+=batch.remote;
        call.dropped+=batch.dropped??0;
        // Rank within each source first. Across sources prefer durable layers,
        // then interleave equally applicable results without comparing raw scores.
        const linked=(item:Ranked)=>batch.linked?.has(item.remote)?1:0;
        return batch.items.sort((a,b)=>linked(b)-linked(a) || (b.relevance??0)-(a.relevance??0) || rank(a)-rank(b))
          .map((item,index)=>({item,index}));
      } catch {failed++;remoteKnown=false;return [];}
    }));
    const skip=(message:string)=>{call.dropped++;(call.skipped??=[]).push(message);};
    for(const {item} of batches.flat().sort((a,b)=>rank(a.item)-rank(b.item) || a.index-b.index)) {
      if(!enabled(m) || record.items.some(i=>same(i,item)))continue;
      if(item.external?shared.ignored(m,shared.keyOf(item)!):!visibleRef(m,item.ref))continue;
      const size=estimate(item);
      const doc=item.external?.kind==="document";
      const over=call.estimated+size>call.reserved;
      if(doc){
        const candidates=record.candidates??=[];
        if(!candidates.some(c=>c.slug===item.source && c.revision===item.external!.revision))
          candidates.push(shared.candidate(item,over?"too_large":"available"));
        if(over || call.refs.filter(ref=>record.items.find(i=>i.ref===ref)?.external?.kind==="document").length>=2){
          skip(item.external!.title+(over?" · 完整窗口超出本次余额":" · 保留目录，按需读取"));continue;
        }
        candidates.find(c=>c.slug===item.source && c.revision===item.external!.revision)!.status="read";
      }
      if(over){skip(item.source+" · 完整事实超出本次余额");continue;}
      call.estimated+=size;
      call.refs.push(item.ref);
      record.items.push(item);
    }
    if(remoteKnown)call.remote=remote;
    call.charged=Math.min(call.reserved,Math.max(remote,call.estimated));
    call.status=failed===pending.length?"unavailable":failed || call.status==="degraded"?"degraded":
      unverified?"unverified":call.refs.length?"recalled":call.dropped?"budget":"no_visible_match";
    call.dropped+=outside+unverified;
    if(outside)(call.skipped??=[]).push(outside+" 条不在本次可见时间内");
    if(unverified)(call.skipped??=[]).push(unverified+" 条原文或版本未核实");
    record.status=call.status;
    reservation.settle(call.charged);
    return call;
  }
  function initial(m:Mandate,cutoff:number):WorkRecall {
    return {key:String(memoryEpoch),status:!current(m).profile.memory?"disabled":!client.configured?"unavailable":"empty",
      cutoff,items:[],tokens:0,budget:7000};
  }
  async function recall(m:Mandate,query:string) {
    const record=initial(m,Date.now());
    record.status=(await search(m,record,query)).status;
    return record;
  }
  async function verify(m:Mandate,w:Work) {
    if(!w.recall)return;
    if(enabled(m))await shared.check(m,w.recall);
    for(const c of w.recall.candidates??[])if(shared.ignored(m,c.slug))c.status="ignored";
    for(const item of w.recall.items)if(!item.external && !visibleRef(m,item.ref,w))item.invalid="withdrawn";
  }
  async function prepare(m:Mandate,w:Work,obs?:Observation) {
    const cutoff=Math.min(Date.now(),obs?obs.as_of*1000+999:Infinity);
    if(w.recall && w.recall.cutoff==null) {
      w.recall.cutoff=cutoff;
      w.memoryRecallBudget??={epoch:w.at,used:w.recall.tokens??0,ceiling:7000};
      w.recall.budget=w.memoryRecallBudget.ceiling;
    }
    if(!w.recall) {
      const record=w.recall=initial(m,cutoff);
      const call=await search(m,record,question(m,w,obs),w);
      record.status=call.status;
      if(record.items.length){
        emitUtility("work:"+w.id,record.items.filter(i=>!i.external).map(i=>{
          const k=candidatesFor(m).find(c=>c.id===i.ref);
          return {remote:i.remote,domain:i.domain,entity:k?.entity};
        }),"shown");
      }
      receipt(m,w,{kind:"memory",action:"查找适用经验",status:call.status,result:ledger.artifact(call)});
    } else {
      for(const call of w.recall.calls??[])if(call.status==="searching"){
        call.status=w.recall.status="unverified";call.charged=call.reserved;
      }
      await verify(m,w);
    }
    return w.recall;
  }
  async function supplement(m:Mandate,w:Work,job:{kind:"memory_search";query:string;complex?:boolean}|{kind:"memory_read";ref:string;next?:boolean}) {
    if(!w.recall || !enabled(m))return {status:"disabled"};
    const record=w.recall;
    const result=job.kind==="memory_search"?await search(m,record,job.query,w,job.complex):
      await shared.read(m,record,job.ref,!!job.next,item=>{
        // 下载原文期间，其他并行查询也可能占用余额。只对首次交付的完整窗口计量。
        const size=estimate(item);
        const budget=w.memoryRecallBudget??{epoch:w.at,ceiling:record.budget??7000,used:record.tokens??0};
        if(size>budget.ceiling-budget.used)return false;
        w.memoryRecallBudget={...budget,used:budget.used+size};
        record.tokens=w.memoryRecallBudget.used;
        return true;
      });
    receipt(m,w,{kind:"memory",action:job.kind==="memory_read"?"读取共享原文":"自主补查记忆",
      status:result.status,result:ledger.artifact(result)});
    if(job.kind==="memory_search" && "refs" in result && Array.isArray(result.refs) && result.refs.length){
      const shown=record.items.filter(i=>!i.external && (result.refs as string[]).includes(i.ref));
      if(shown.length){
        emitUtility("work:"+w.id,shown.map(i=>{
          const k=candidatesFor(m).find(c=>c.id===i.ref);
          return {remote:i.remote,domain:i.domain,entity:k?.entity};
        }),"shown");
      }
    }
    ledger.save(m);
    return result;
  }
  return {recall,visibleRef,prepare,supplement,verify,ignore:shared.ignore,reportCited,reportRefuted,dialectic};
}
