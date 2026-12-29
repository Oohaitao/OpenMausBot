import {createHash} from "node:crypto";
import {accountEvidence,accountIndexEntity,confirmAccount} from "./account-memory.ts";
import {topicFocus} from "./ledger.ts";
import type {Knowledge, Mandate, Observation, RecallCall, RecallItem, Work, WorkRecall} from "../../shared/agency.ts";
import {routineWork,triggerOf} from "./efficiency.ts";
import {confirmedScopeDenial,englishCue,type createSharedMemory} from "../shared-memory.ts";
import {memoryEpoch,memoryStartMs} from "../memory-epoch.ts";
import {reserveTaskRecall} from "../tool-usage-learning.ts";
import {textTokens} from "../drivers/chat-context-room.ts";
import type {Host} from "./host.ts";
import {current, receipt, type Ledger} from "./ledger.ts";
import {macroEntity, sharedSources} from "./memory-sources.ts";
import {deniedExchange,pinLegacyRecall,revokedRecall} from "./recall-visibility.ts";

type Client=ReturnType<typeof createSharedMemory>;
type Ranked=RecallItem & {relevance?:number};
type Batch={items:Ranked[];linked?:Set<string>;deniedHints?:Set<string>;unverifiedHints?:Set<string>;remote?:number;dropped?:number;degraded?:boolean;unverified?:number;outside?:number};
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

// Keep owner goals, task prose and private portfolio details out of retrieval.
export function question(m:Mandate,w:Work,obs?:Observation) {
  const {topic,candidates}=topicFocus(m,w,obs);
  const counter=topic?.counter??m.views.find(v=>v.id===w.original && !v.withdrawn)?.counter;
  const symbols=obs?.instruments.slice(0,8).map(i=>i.product.symbol)??[];
  const triggers=w.scanEvents?.filter(e=>!obs || e.available_at<=obs.as_of).slice(0,3)
    .flatMap(e=>[e.kind,e.symbol,e.metric,englishCue(e.title,48)])??[];
  const views=topic?[topic.question,topic.hypothesis]:candidates.flatMap(t=>[t.hypothesis??t.question,t.counter]);
  const terms=[w.researchQuestion?.text,...symbols,w.hit?.product,triggerOf(w),...views,counter,...triggers]
    .map(s=>englishCue(s,84)).filter(Boolean);
  return [...new Set(terms)].join(" ").slice(0,440).trim() || "market evidence";
}

export function recallService(ledger:Ledger,client:Client,host:Host|undefined,candidatesFor:(m:Mandate)=>Knowledge[]) {
  const shared=sharedSources(ledger,client);
  const enabled=(m:Mandate)=>current(m).profile.memory && client.configured;
  function emitUtility(m:Mandate,w:Work,items:RecallItem[],eventType:"shown"|"cited"|"refuted",evidence?:string) {
    if(!enabled(m) || !client.writable || !items.length || !client.sendUtility)return;
    const taskId="work:"+w.id;
    const grouped=new Map<string,Set<string>>();
    for(const item of items){
      if(item.invalid || item.external?.kind==="document" || !/^\d+$/.test(item.remote))continue;
      const entity=item.domain==="shared"?"":item.accountEntity;
      if(entity===undefined)continue; // No fallback from a private account to shared or mandate scope.
      const ids=grouped.get(entity)??new Set<string>();
      ids.add(item.remote);
      grouped.set(entity,ids);
    }
    for(const [entity,ids] of grouped){
      const events=[...ids].map(fact_id=>({fact_id,event_type:eventType,task_id:taskId,evidence_ref:evidence}));
      const key=createHash("sha256").update(JSON.stringify([entity,taskId,eventType,[...ids].sort()])).digest("hex");
      if(m.receipts.some(r=>r.work===w.id && r.kind==="memory" && r.request===key))continue;
      const r=receipt(m,w,{kind:"memory",action:"效用 "+eventType,request:key,status:"pending",input:ledger.artifact({taskId,events})});
      ledger.save(m);
      void client.sendUtility({entity:entity||undefined,privateScope:!!entity,taskId,events}).then(result=>{
        r.status=result.status;r.result=ledger.artifact(result);ledger.save(m);
      }).catch(()=>{r.status="unknown";ledger.save(m);});
    }
  }
  function reportShown(m:Mandate,w:Work,received:string){
    emitUtility(m,w,w.recall?.items.filter(i=>i.sent===received)??[],"shown");
  }
  function reportCited(m:Mandate,w:Work,uses:Array<{ref:string;use:string}>){
    const adopted=new Set(uses.filter(u=>u.use!=="reject").map(u=>u.ref));
    emitUtility(m,w,w.recall?.items.filter(i=>i.sent && adopted.has(i.ref))??[],"cited");
  }
  function reportRefuted(m:Mandate,work:string,k:Knowledge,evidence:string){
    const w=m.work.find(item=>item.id===work);
    if(!w || !host || !enabled(m) || !client.writable || !client.sendUtility)return;
    void confirmAccount(ledger,host,m,k).then(accountEntity=>{
      emitUtility(m,w,[{...row(k),accountEntity}],"refuted",evidence);
    }).catch(()=>{
      receipt(m,w,{kind:"memory",action:"效用 refuted",status:"unverified",ref:k.id});ledger.save(m);
    });
  }
  async function dialectic(m:Mandate,query:string,opts:{entity?:string;privateScope?:boolean;asOf?:string;knownAsOf?:string;timezone?:string;includeCold?:boolean}={}){
    if(!enabled(m))return null;
    const fn=(client as Partial<Pick<Client,"dialecticRecall">>).dialecticRecall;
    if(!fn)return null;
    const terms=englishCue(query,440);
    if(!/[a-z]/i.test(terms))return null;
    const response=await fn({query:terms,includePeers:false,...opts}).catch(()=>null);
    return response?.mode==="deterministic_zero_llm" && response.llmCalls===0?response:null;
  }
  function visibleRef(m:Mandate,ref:string,w?:Work) {
    if(!enabled(m))return false;
    const item=w?.recall?.items.find(i=>i.ref===ref);
    if(item?.invalid || item && item.at>(w?.recall?.cutoff??Infinity))return false;
    const rules=shared.restrictions(m);
    if(item?.external)return !rules.deniesItem(item);
    if(rules.local.has(ref))return false;
    return candidatesFor(m).some(k=>k.id===ref && (!item ||
      k.remote===item.remote && k.source===item.source && k.text===item.text &&
      k.at<=(w?.recall?.cutoff??Infinity) && (!item.domain || item.domain===(k.evidence?.domain??"account"))));
  }
  type Hint=NonNullable<WorkRecall["hints"]>[number];
  const notice="Verify original IDs and current evidence before relying on history.";
  // A remote lookup can outlive an ignore, a withdrawal or a change of
  // account scope. Recheck the directory together with its originals.
  function recheck(m:Mandate,record:WorkRecall,w?:Work,deniedHints?:ReadonlySet<string>,unverifiedHints?:ReadonlySet<string>){
    if(w)pinLegacyRecall(m,w,record);
    if(deniedHints?.size){
      for(const item of record.items)if(item.external?.kind==="fact" && deniedHints.has("fact:"+item.remote))
        item.invalid="withdrawn";
      // A denied L0 entry may be the only occurrence in this mandate. Record
      // its public key independently of the mutable directory and its aliases.
      if(w)for(const ref of deniedHints){
        const key="fact/"+ref.slice(5);
        if(!w.retiredRecall?.some(s=>s.key===key && s.invalid))
          (w.retiredRecall??=[]).push({ref,key,invalid:"withdrawn"});
      }
    }
    const rules=shared.restrictions(m);
    const active=enabled(m);
    const local=active && record.hints?.some(h=>h.local)?candidatesFor(m):[];
    const unresolved=new Set(unverifiedHints);
    for(const item of record.items){
      if(revokedRecall(item))continue;
      if(rules.deniesItem(item))item.invalid=item.external && rules.denies(shared.keyOf(item)!)?"ignored":"withdrawn";
      else if(item.external?.kind==="fact"){
        const ref="fact:"+item.remote;
        if(unverifiedHints?.has(ref))item.invalid="unverified";
        if(item.invalid)unresolved.add(ref);
      }
    }
    for(const c of record.candidates??[]){
      if(rules.denies(c.slug))c.status="ignored";
      else if(rules.denies(c.slug,c.revision))c.status="changed";
    }
    const old=record.hints;
    const timeline=record.timeline;
    if(old){
      record.hints=old.filter(h=>active && (h.local?!rules.local.has(h.local) &&
        local.some(k=>k.id===h.local && h.ref==="fact:"+k.remote):
        !deniedHints?.has(h.ref) && !unresolved.has(h.ref) && !rules.deniesRef(h.ref)));
    }
    if(timeline){
      const allowed=new Set(record.hints?.filter(h=>!h.local).map(h=>h.ref));
      record.timeline=timeline.filter(t=>t.refs.length && t.refs.every(ref=>allowed.has(ref)));
    }
    if(old?.length!==record.hints?.length || timeline?.length!==record.timeline?.length){
      // Losing one citation removes a compound timeline step, not the
      // independent exchanges that cited only its remaining public facts.
      const lost=new Set(old?.filter(h=>h.local && !record.hints?.includes(h)).map(h=>h.local));
      if(w)for(const r of m.receipts)if(r.work===w.id && (deniedExchange(r,rules) ||
        r.recallSources?.some(s=>!s.key && lost.has(s.ref))))r.recallSuppressed=true;
      delete record.notice;
    }
    return rules;
  }
  function addHint(record:WorkRecall,call:RecallCall,hint:Hint,remaining:number) {
    if(record.hints?.some(h=>h.ref===hint.ref))return remaining;
    const size=textTokens(JSON.stringify(hint));
    if(size>remaining || size+call.estimated>call.reserved){call.dropped++;return remaining;}
    (record.hints??=[]).push(hint);
    call.estimated+=size;
    return remaining-size;
  }

  // A routine scan reads directories only. Private facts must also match the
  // frozen account set, local epoch, visible parents and the ledger's remote ID.
  async function localIndex(m:Mandate,obs:Observation,rows:Knowledge[],anchor:string,
    tokens:number,record:WorkRecall,call:RecallCall):Promise<Batch> {
    const until=record.cutoff!,when=new Date(until).toISOString();
    let unverified=0;
    const eligible=new Map<string,Knowledge>();
    let entity=anchor;
    for(const k of rows){
      try{
        if(anchor==="account")entity=accountIndexEntity(ledger,m,k,obs);
        if(k.remote)eligible.set("fact:"+k.remote,k);
      }catch{unverified++;}
    }
    if(!eligible.size)return {items:[],unverified};
    const privateScope=rows[0].evidence?.domain!=="shared";
    const result=await client.indexMemories({entity,privateScope,query:call.query,budgetTokens:tokens,
      includeSkills:false,asOf:when,knownAsOf:when,timezone:"Asia/Singapore"});
    record.notice=result.verificationNotice?.message??record.notice??notice;
    let remaining=tokens;
    for(const entry of result.items){
      const ref=String(entry.id),k=eligible.get(ref);
      const at=Date.parse(String(entry.ingested_at));
      if(!k || entry.entity_slug!==entity || entry.domain!==(privateScope?"account_private":"shared_knowledge") ||
        entry.is_invalidated || entry.is_withdrawn || entry.expired_at || entry.superseded_by ||
        entry.lifecycle_state==="cold_archived" || !(at>=memoryStartMs && at<=until) ||
        !(Number(entry.score)>0) || !visibleRef(m,k.id))continue;
      // Do not forward serialized account envelopes, holdings or request IDs.
      const summary=privateScope?englishCue(k.evidence?.method,72)||"Account lesson":
        englishCue(String(entry.summary??""),112)||"Research method";
      remaining=addHint(record,call,{ref,local:k.id,entity,at,summary,counter:entry.is_counterexample===true},remaining);
    }
    return {items:[],unverified,remote:result.budgetUsed,dropped:result.droppedCount};
  }
  async function globalSearch(m:Mandate,query:string,tokens:number,until:number,events:Work["scanEvents"],
    record:WorkRecall,call:RecallCall,explicit:boolean,complex:boolean,directory:boolean):Promise<Batch> {
    const time=new Date(until).toISOString();
    const indexBudget=directory?tokens:Math.min(explicit?800:480,Math.floor(tokens/2));
    const [result,index,history]=await Promise.all([
      directory?undefined:client.search(query,undefined,tokens,{asOf:time,knownAsOf:time,timezone:"Asia/Singapore"}),
      indexBudget>=80?client.worldIndex(query,indexBudget,until,explicit):undefined,
      explicit && complex?dialectic(m,query,{asOf:time,knownAsOf:time,timezone:"Asia/Singapore"}):null,
    ]);
    const found=result?.items??[];
    // 语义搜索可能被同一账户的旧复盘占满。只沿正式情报原件核对同一版本的共享经验。
    const reports=new Set(events?.filter(e=>e.kind==="news" && e.source==="情报负责人" && e.ref &&
      e.available_at*1000<=until).map(e=>"macro:"+e.ref));
    const matches=(h:typeof found[number])=>h.kind==="fact" && h.entity===macroEntity && h.visibility==="world" &&
      !!h.provenance && reports.has(h.provenance);
    let unverified=0,outside=0;
    const linked=found.filter(matches);
    if(!directory && reports.size>new Set(linked.map(h=>h.provenance)).size){
      try {
        const inventory=await client.worldFacts(macroEntity,until);
        for(const h of inventory.items)if(matches(h) && !linked.some(item=>item.id===h.id))linked.push(h);
        if(!inventory.complete && linked.length<reports.size)unverified++;
      } catch {unverified++;}
    }
    // Locally maintained shared facts go through the version/parent checks above.
    // Global search remains open to the other roles, including when our own ledger is empty.
    const managed=new Set(ledger.all().filter(a=>a.owner===m.owner).flatMap(a=>a.knowledge
      .filter(k=>k.evidence?.domain==="shared" && k.remote).map(k=>k.remote)));
    // A bi-temporal recall may return a chronological inventory. Never put the whole
    // inventory into the prompt. Keep the semantic document results and linked reports.
    const rankable=new Map(index?.items.map(h=>[String(h.id),h]));
    const historical=new Set(history?.citations.filter(c=>c.kind==="fact").map(c=>c.ref));
    const rules=shared.restrictions(m);
    const hits=[...linked,...found.filter(i=>!matches(i) && (i.kind==="document" ||
      (index?rankable.has("fact:"+i.id) && (Number(rankable.get("fact:"+i.id)?.score)>0 || historical.has("fact:"+i.id)):
        i.relevance!=null)))].filter(i=>shared.admissible(m,i,rules) &&
      !(i.kind==="fact" && i.id && managed.has(i.id)));
    if(index){
      let available=indexBudget;
      for(const h of [...index.items,...index.skills]){
        const ref=String(h.id);
        if(record.hints?.some(old=>old.ref===ref))continue;
        const skill=ref.startsWith("skill:");
        const at=skill?until:Date.parse(String(h.ingested_at));
        if(!skill && (!(at>=memoryStartMs && at<=until) || managed.has(ref.slice(5)) ||
          /\/investment-\d+$/.test(String(h.entity_slug)) || rules.denies("fact/"+ref.slice(5)) ||
          !(Number(h.score)>0 || historical.has(ref))))continue;
        const hint={ref,summary:englishCue(String(h.summary??""),120)||"Read the original",at,...skill?{version:String(h.version)}:
          {counter:h.is_counterexample===true,entity:String(h.entity_slug)}};
        available=addHint(record,call,hint,available);
      }
      record.notice=index.verificationNotice?.message??record.notice??notice;
      // Only return temporal pointers whose citations survived this scope and
      // cutoff. No synthesis, quotations or inferred ownership travel via L0.
      if(history){
        const allowed=new Set(record.hints?.filter(h=>!h.local && historical.has(h.ref)).map(h=>h.ref));
        const timeline=[];
        for(const {at,stage,refs} of history.evolutionTimeline){
          if(!refs?.length || !refs.every(r=>allowed.has(r)) || !(Date.parse(at)<=until))continue;
          const step={at,stage:englishCue(stage,48),refs};
          const size=textTokens(JSON.stringify(step));
          if(size>available || size+call.estimated>call.reserved)continue;
          available-=size;
          call.estimated+=size;
          timeline.push(step);
        }
        record.timeline=timeline;
        record.notice=history.verificationNotice?.message??record.notice;
      }
    }
    const docs=hits.filter(h=>h.kind==="document").sort((a,b)=>(b.relevance??0)-(a.relevance??0) ||
      priority[a.memoryLayer!]-priority[b.memoryLayer!]).filter((h,n,all)=>all.findIndex(x=>x.slug===h.slug)===n);
    const items:Ranked[]=[];
    const anchors=hits.filter(h=>h.kind==="fact");
    const selected=anchors.filter(h=>!matches(h)).slice(0,4);
    const ids=[...new Set(selected.map(h=>"fact:"+h.id))];
    const deniedHints=new Set<string>(),unverifiedHints=new Set<string>();
    const expansion=ids.length?await client.expandMemories({ids,level:"L2",asOf:time,knownAsOf:time}).catch(error=>{
      // A rejected multi-ID request cannot attribute the denial to one fact.
      if(ids.length===1 && confirmedScopeDenial(error))deniedHints.add(ids[0]);
      return undefined;
    }):undefined;
    const expanded=expansion?.items??[];
    const missing=ids.filter(id=>!expanded.some(e=>e?.id===id));
    const attributed=new Set<string>();
    for(const hit of anchors){
      if(!matches(hit)){
        const ref="fact:"+hit.id;
        if(!ids.includes(ref))continue;
        const rows=expanded.filter(e=>e?.id===ref);
        const entry=rows.length===1 && rows[0].level==="L2"?rows[0]:undefined;
        const anchor=entry?.anchor as Record<string,unknown>|undefined;
        const matchesAnchor=anchor && anchor.entity_slug===hit.entity && String(anchor.fact_id)===hit.id &&
          anchor.visibility!=="private" && (!anchor.ingested_at || Date.parse(String(anchor.ingested_at))<=until);
        if(matchesAnchor)attributed.add(ref);
        if(matchesAnchor && (anchor.is_invalidated || anchor.is_withdrawn || anchor.superseded_by || anchor.expired_at))
          deniedHints.add(ref);
        if(!matchesAnchor || deniedHints.has(ref) || hit.text!==entry?.full_content ||
          (expansion?.deniedCount??0)>missing.length){
          if(!deniedHints.has(ref))unverifiedHints.add(ref);
          unverified++;
          continue;
        }
      }
      const item=shared.fact(hit,until);
      if(item)items.push({...item,relevance:Number(rankable.get("fact:"+hit.id)?.score??hit.relevance??0)});
      else if(!Number.isFinite(Date.parse(hit.createdAt??"")))unverified++;
      else outside++;
    }
    // A count attributes missing IDs only when every returned row was tied
    // to the exact public anchor and no missing row remains ambiguous.
    if(missing.length && expansion?.deniedCount===missing.length && attributed.size===expanded.length)
      for(const id of missing)deniedHints.add(id);
    const originals=await Promise.all(docs.slice(0,4).map(async hit=>{
      try {
        const item=await shared.document(hit,until);
        if(!item)outside++;
        return item && {...item,relevance:hit.relevance};
      } catch {unverified++;return undefined;}
    }));
    for(const item of originals)if(item)items.push(item);
    return {items,deniedHints,unverifiedHints,linked:new Set(linked.flatMap(h=>h.id?[h.id]:[])),remote:result?.budgetUsed??index?.budgetUsed,
      dropped:(result?.droppedCount??index?.droppedCount??0)+Math.max(0,docs.length-4),
      degraded:result?.degraded,unverified,outside};
  }
  async function anchored(m:Mandate,query:string,anchor:string,rows:Knowledge[],tokens:number,until:number):Promise<Batch> {
    if(anchor==="account") {
      const result=await host!.tool<{ids:string[];layers:Record<string,string>;entity:string;accounts:number[];
        proofs:Record<string,{source:string;digest:string}>;degraded:boolean;budget_used?:number;dropped_count?:number}>(m.owner!,"memory",{
        action:"recall",pool:current(m).profile.market!.pool,epoch:memoryEpoch,ids:rows.map(r=>r.remote),query,budget:tokens,cutoff:until});
      const items:Ranked[]=[];
      let unverified=0;
      for(const ref of result.ids) {
        const k=rows.find(r=>r.remote===ref);
        if(!k)continue;
        try{
          const {accounts,expected_entity}=accountEvidence(ledger,m,k);
          const proof=result.proofs[ref];
          if(!result.entity || expected_entity && result.entity!==expected_entity ||
              accounts.join(",")!==result.accounts.join(",") || k.evidence?.layer!==result.layers[ref] ||
              proof?.source!==k.source || proof.digest!==createHash("sha256").update(k.text).digest("hex")){
            unverified++;continue;
          }
          items.push({...row(k),accountEntity:result.entity});
        }catch{unverified++;}
      }
      return {items,unverified,degraded:result.degraded,remote:result.budget_used,dropped:result.dropped_count};
    }
    const time=new Date(until).toISOString();
    const found=/^openmausbot-[a-f0-9]{28}$/.test(anchor) && client.mandateFacts?await client.mandateFacts(anchor,tokens,until):
      await client.search(query,anchor,tokens,{asOf:time,knownAsOf:time,timezone:"Asia/Singapore"});
    const items=found.items.flatMap(hit=>rows.filter(k=>k.remote===hit.id && matchesFact(k,hit.text) &&
      hit.visibility===(k.evidence?.domain==="shared"?"world":"private")).map(k=>({...row(k),relevance:hit.relevance})));
    return {items,remote:found.remoteUsed??(!found.budgetBasis?found.budgetUsed:undefined),dropped:found.droppedCount,degraded:found.degraded};
  }
  async function search(m:Mandate,record:WorkRecall,input:string,w?:Work,complex=false,obs?:Observation) {
    const query=englishCue(input,440);
    const routine=!!w && routineWork(m,w);
    const frozen=routine && !obs && w.snapshot?ledger.read<Observation>(w.snapshot):obs;
    const directory=routine && !!frozen;
    const crossPeriod=complex && !routine;
    const call:RecallCall={query,complex:crossPeriod,status:"searching",reserved:0,charged:0,estimated:0,dropped:0,refs:[]};
    if(!query || !/[a-z]/i.test(query))return {...call,status:"english_query_required"};
    const calls=record.calls??=[];
    if(!enabled(m))return {...call,status:current(m).profile.memory?"unavailable":"disabled"};
    if(record.status!=="unverified" && calls.some(c=>c.query===query && !!c.complex===crossPeriod &&
      c.status!=="unavailable" && c.status!=="budget" && c.status!=="unverified"))return {...call,status:"reused"};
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
    const hintsBefore=record.hints?.length??0;
    const reservation=reserveTaskRecall(target.at,directory?640:crossPeriod?9000:!w?7000:3600,()=>target.memoryRecallBudget,
      state=>{target.memoryRecallBudget=state;record.budget=state.ceiling;record.tokens=state.used;if(w)ledger.save(m);});
    call.reserved=reservation.tokens;
    if(call.reserved<80){reservation.settle(0);call.status=record.status="budget";return call;}
    const until=record.cutoff!;
    let failed=0,remoteKnown=true,remote=0,unverified=0,outside=0;
    if(w)pinLegacyRecall(m,w,record);
    let deniedHints:Set<string>|undefined,unverifiedHints:Set<string>|undefined;
    const pending=[...groups.entries()].slice(0,Math.floor(call.reserved/80));
    call.dropped+=groups.size-pending.length;
    // Reserve once, then split across the actual sources. No branch gets a second full allowance.
    const batches=await Promise.all(pending.map(async([anchor,rows],index)=>{
      const tokens=Math.floor(call.reserved/pending.length)+(index<call.reserved%pending.length?1:0);
      if(!tokens)return [];
      try {
        const batch=anchor==="global"
          ?await globalSearch(m,query,tokens,until,calls.length===1?w?.scanEvents:undefined,record,call,calls.length>1,crossPeriod,directory)
          :directory?await localIndex(m,frozen,rows,anchor,tokens,record,call)
          :await anchored(m,query,anchor,rows,tokens,until);
        if(batch.degraded)call.status="degraded";
        if(batch.deniedHints)deniedHints=batch.deniedHints;
        if(batch.unverifiedHints)unverifiedHints=batch.unverifiedHints;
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
    const restrictions=recheck(m,record,w,deniedHints,unverifiedHints);
    for(const {item} of batches.flat().sort((a,b)=>rank(a.item)-rank(b.item) || a.index-b.index)) {
      if(!enabled(m) || record.items.some(i=>same(i,item)))continue;
      if(restrictions.deniesItem(item) || !item.external && !visibleRef(m,item.ref))continue;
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
      unverified?"unverified":call.refs.length?"recalled":(record.hints?.length??0)>hintsBefore?"indexed":call.dropped?"budget":"no_visible_match";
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
    const rules=recheck(m,record);
    // This standalone record is returned directly, without a history projection.
    record.items=record.items.filter(i=>enabled(m) && !i.invalid && (i.external || visibleRef(m,i.ref)));
    record.candidates=record.candidates?.filter(c=>enabled(m) && !rules.denies(c.slug,c.revision));
    const allowed=new Set(record.items.map(i=>i.ref));
    for(const call of record.calls??[])call.refs=call.refs.filter(ref=>allowed.has(ref));
    return record;
  }
  async function openLocal(m:Mandate,hint:Hint,k:Knowledge,cutoff:number){
    if(!hint.entity || hint.ref!=="fact:"+k.remote || hint.local!==k.id || k.at>cutoff || !visibleRef(m,k.id))return;
    if(k.evidence?.domain==="account" && host){
      // Quant confirms the current account set and the original write receipt,
      // then checks the exact L2 body, epoch, pool, layer and source.
      const accountEntity=await confirmAccount(ledger,host,m,k);
      if(accountEntity===hint.entity && visibleRef(m,k.id))return {...row(k),accountEntity};
      return;
    }
    if(hint.entity!==k.entity)return;
    const time=new Date(cutoff).toISOString();
    const opened=await client.expandMemories({ids:[hint.ref],entity:k.entity,level:"L2",
      privateScope:k.evidence?.domain!=="shared",asOf:time,knownAsOf:time});
    const entry=opened.items.find(e=>e.id===hint.ref && e.level==="L2");
    const a=entry?.anchor as Record<string,unknown>|undefined;
    if(entry && !opened.deniedCount && a?.entity_slug===k.entity && !a.is_invalidated && !a.superseded_by &&
       !a.is_withdrawn && !a.expired_at && hint.ref==="fact:"+a.fact_id && typeof entry.full_content==="string" &&
       matchesFact(k,entry.full_content) && visibleRef(m,k.id))return row(k);
  }
  async function verify(m:Mandate,w:Work) {
    if(!w.recall)return;
    pinLegacyRecall(m,w,w.recall);
    if(enabled(m))await shared.check(m,w.recall);
    const active=w.recall.referenceSkill;
    if(active){
      const fresh=enabled(m) && !w.revisit && !w.scenario?await client.expandWorld(active.ref,"L2").catch(()=>null):null;
      if(!fresh?.complete || String(fresh.entry.version)!==active.version || String(fresh.entry.revision)!==active.revision ||
        JSON.stringify(fresh.entry.files)!==JSON.stringify(active.files))delete w.recall.referenceSkill;
    }
    recheck(m,w.recall,w);
    const visible=candidatesFor(m);
    const owned=w.recall.items.filter(i=>!i.external && (!i.invalid || i.invalid==="unverified"));
    const groups=new Map<string,RecallItem[]>();
    for(const item of owned){
      const k=visible.find(k=>k.id===item.ref);
      if(!k || !enabled(m)){item.invalid="withdrawn";continue;}
      const key=k.evidence?.domain==="account" && host?"account":k.entity;
      groups.set(key,[...groups.get(key)??[],item]);
    }
    await Promise.all([...groups].map(async([key,items])=>{
      const rows=visible.filter(k=>items.some(i=>i.ref===k.id));
      const hints=w.recall!.hints??[];
      const ranked=rows.filter(k=>!hints.some(h=>h.local===k.id));
      const currentBatch=ranked.length?await anchored(m,"",key,ranked,9000,Date.now()).catch(()=>null):null;
      for(const item of items){
        const hint=hints.find(h=>h.local===item.ref);
        if(hint){
          const k=rows.find(r=>r.id===item.ref && r.remote===item.remote && r.text===item.text);
          const fresh=k && await openLocal(m,hint,k,Date.now()).catch(()=>undefined);
          if(!fresh || item.accountEntity!==fresh.accountEntity)item.invalid="unverified";
          else delete item.invalid;
          continue;
        }
        let match=currentBatch?.items.find(i=>i.ref===item.ref && i.remote===item.remote && i.text===item.text);
        // Selection and validity are different questions. An already delivered original
        // can fall outside the next ranking or budget. Never expand an unseen candidate.
        const known=item.sent && rows.find(k=>k.id===item.ref && k.remote===item.remote && k.text===item.text);
        if(!match && known && currentBatch && enabled(m)){
          if(key==="account" && host){
            const accountEntity=await confirmAccount(ledger,host,m,known).catch(()=>null);
            if(accountEntity)match={...row(known),accountEntity};
          }else{
            const id="fact:"+known.remote;
            const fresh=await client.expandMemories({ids:[id],entity:key,privateScope:known.evidence?.domain!=="shared",level:"L2"}).catch(()=>null);
            const entry=fresh?.items.find(r=>r.id===id && r.level==="L2");
            const anchor=entry?.anchor as Record<string,unknown>|undefined;
            if(entry && !fresh?.deniedCount && anchor?.entity_slug===key && !anchor.is_invalidated &&
              !anchor.superseded_by && id==="fact:"+anchor.fact_id && typeof entry.full_content==="string" &&
              matchesFact(known,entry.full_content))match=row(known);
          }
        }
        if(!match || item.accountEntity && match.accountEntity!==item.accountEntity)item.invalid="unverified";
        else {delete item.invalid;item.accountEntity=match.accountEntity;}
      }
    }));
    recheck(m,w.recall,w);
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
      const call=await search(m,record,question(m,w,obs),w,false,obs);
      record.status=call.status;

      receipt(m,w,{kind:"memory",action:"查找适用经验",status:call.status,result:ledger.artifact(call)});
    } else {
      for(const call of w.recall.calls??[])if(call.status==="searching"){
        call.status=w.recall.status="unverified";call.charged=call.reserved;
      }
      await verify(m,w);
      if(obs && !w.scenario && !w.revisit && w.researchQuestion && enabled(m)){
        const query=question(m,w,obs);
        if(!w.recall.calls?.some(c=>c.query===englishCue(query,440))){
          const call=await search(m,w.recall,query,w,false,obs);
          if(call.status!=="reused")receipt(m,w,{kind:"memory",action:"Research recall",status:call.status,result:ledger.artifact(call)});
        }
      }
    }
    recheck(m,w.recall,w);
    return w.recall;
  }
  async function supplement(m:Mandate,w:Work,job:{kind:"memory_search";query:string;complex?:boolean}|{kind:"memory_read";ref:string;next?:boolean}) {
    if(!w.recall || !enabled(m))return {status:"disabled"};
    const record=w.recall;
    function charge(size:number){
      const budget=w.memoryRecallBudget??{epoch:w.at,ceiling:record.budget??7000,used:record.tokens??0};
      if(size>budget.ceiling-budget.used)return false;
      w.memoryRecallBudget={...budget,used:budget.used+size};
      record.tokens=w.memoryRecallBudget.used;
      return true;
    }
    async function expand(ref:string,next:boolean){
      const remaining=w.memoryRecallBudget?(w.memoryRecallBudget.ceiling-w.memoryRecallBudget.used):
        (record.budget??7000)-(record.tokens??0);
      if(remaining<80)return {status:"budget"};
      const previous=record.items.find(i=>i.external?.kind==="fact" && "fact:"+i.remote===ref && i.invalid==="unverified");
      const hint:Hint|undefined=record.hints?.find(h=>h.ref===ref)??(previous?
        {ref,summary:"",entity:previous.external?.slug}:undefined);
      if(!hint)return shared.read(m,record,ref,next,item=>charge(estimate(item)));
      if(next || w.revisit && ref.startsWith("skill:") || w.scenario && ref.startsWith("skill:"))return {status:"unavailable"};
      if(hint.local){
        const k=candidatesFor(m).find(k=>k.id===hint.local);
        if(!k || !hint.at || hint.at>record.cutoff!)return {status:"unavailable"};
        const prior=record.items.find(i=>i.ref===k.id);
        if(prior)return {status:prior.invalid??"already_read",ref:k.id};
        const item=await openLocal(m,hint,k,record.cutoff!).catch(()=>undefined);
        if(!item)return {status:"unverified"};
        if(!charge(estimate(item)))return {status:"budget"};
        record.items.push(item);
        return {status:"read",ref:item.ref};
      }
      let denied=false;
      const unverified=()=>{
        if(ref.startsWith("fact:")){
          record.status="unverified";
          const refs=new Set([ref]);
          recheck(m,record,w,denied?refs:undefined,denied?undefined:refs);
        }
        return {status:"unverified"};
      };
      const opened=await client.expandWorld(ref,"L2",record.cutoff,hint.entity).catch(error=>{
        denied=confirmedScopeDenial(error);
        return null;
      });
      if(!opened?.complete || !enabled(m))return unverified();
      record.notice=opened.verificationNotice?.message??record.notice??notice;
      if(opened.kind==="skill"){
        if(!hint.version || hint.version!==String(opened.entry.version))return {status:"changed"};
        const skill={ref,version:hint.version,revision:String(opened.entry.revision),files:opened.entry.files};
        if(record.referenceSkill?.ref===ref && record.referenceSkill.revision===skill.revision)return {status:"already_read",ref};
        if(!charge(textTokens(JSON.stringify(skill))))return {status:"budget"};
        record.referenceSkill=skill;
        return {status:"method_reference",ref};
      }
      const remote=ref.slice(5);
      if(!hint.entity || opened.anchor.entity_slug!==hint.entity || String(opened.anchor.fact_id)!==remote ||
          shared.ignored(m,"fact/"+remote))return unverified();
      const prior=record.items.find(i=>i.remote===remote && i.external?.kind==="fact");
      if(prior){
        if(prior.external?.slug!==hint.entity || prior.text!==opened.entry.full_content)return unverified();
        if(prior.invalid==="unverified")delete prior.invalid;
        return {status:prior.invalid??"already_read",ref:prior.ref};
      }
      const live=await client.activeWorldFact(hint.entity,remote).catch(()=>null);
      if(!live || !shared.admissible(m,live) || live.text!==opened.entry.full_content)return unverified();
      const item=shared.fact(live,record.cutoff!);
      if(!item)return {status:"outside"};
      if(!charge(estimate(item)))return {status:"budget"};
      record.items.push(item);
      return {status:"read",ref:item.ref};
    }
    const result=job.kind==="memory_search"?await search(m,record,job.query,w,job.complex):await expand(job.ref,!!job.next);
    recheck(m,record,w);
    receipt(m,w,{kind:"memory",action:job.kind==="memory_read"?"读取共享原文":"自主补查记忆",
      status:result.status,result:ledger.artifact(result)});

    ledger.save(m);
    return result;
  }
  function recheckRecall(m:Mandate,w:Work){
    return w.recall?recheck(m,w.recall,w):shared.restrictions(m);
  }
  return {recall,visibleRef,prepare,supplement,verify,recheckRecall,ignore:shared.ignore,reportShown,reportCited,reportRefuted,dialectic};
}
