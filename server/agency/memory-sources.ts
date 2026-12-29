import {createHash} from "node:crypto";
import type {Mandate, MemoryCandidate, MemorySource, RecallItem, WorkRecall} from "../../shared/agency.ts";
import type {SharedMemoryHit} from "../../shared/shared-memory.ts";
import type {createSharedMemory} from "../shared-memory.ts";
import {memoryEpoch,memoryStartMs} from "../memory-epoch.ts";
import {id, type Ledger} from "./ledger.ts";
import {recallRestrictions,sharedKey as keyOf} from "./recall-visibility.ts";

type Client=ReturnType<typeof createSharedMemory>;
const revisionOf=(text:string)=>createHash("sha256").update(text).digest("hex");
const inTime=(at:number,until:number)=>at>=memoryStartMs && at<=until;
const windowSize=3200;
export const macroEntity="openmausbot/memory/medium-term/macro-"+memoryEpoch;

export function sharedSources(ledger:Ledger,client:Client) {
  const restrictions=(m:Mandate)=>recallRestrictions(m,[m,...ledger.all().filter(b=>b!==m)]);
  const ignored=(m:Mandate,slug:string,revision?:string)=>restrictions(m).denies(slug,revision);
  function ignore(m:Mandate,ref:string) {
    const item=m.work.flatMap(w=>w.recall?.items??[]).find(i=>i.ref===ref);
    const slug=item && keyOf(item);
    if(!slug)throw new Error("请选择已提供的共享资料");
    if(!ignored(m,slug))(m.ignoredMemory??=[]).push({slug,at:Date.now()});
    for(const other of ledger.all()){
      if(other.owner!==m.owner || other.domain!==m.domain)continue;
      let used=false;
      for(const w of other.work)for(const row of w.recall?.items??[])if(keyOf(row)===slug){row.invalid="ignored";used=true;}
      if(used || other===m)ledger.save(other);
    }
  }

  // Documents must belong to the shared namespace. Native world facts may
  // be anchored to a subject rather than a layer; never import private hits.
  function admissible(m:Mandate,hit:SharedMemoryHit,rules=restrictions(m)) {
    const slug=hit.entity??hit.slug;
    if(!slug || hit.visibility==="private" || /\/investment-\d+$/.test(slug))return false;
    if(hit.kind==="fact")return hit.visibility==="world" && !!hit.id && !rules.denies("fact/"+hit.id);
    // 宏观实体页只承载身份，不能当作一篇共享原文；它关联的公开事实单独核对。
    return hit.kind==="document" && slug!==macroEntity && !!hit.memoryLayer && slug.startsWith("openmausbot/memory/") && !rules.denies(slug);
  }
  function fact(hit:SharedMemoryHit,until:number):RecallItem|undefined {
    const at=Date.parse(hit.createdAt??"");
    if(!hit.id || hit.visibility!=="world" || !inTime(at,until))return;
    const slug=hit.entity??hit.slug!;
    const external:MemorySource={kind:"fact",slug,revision:revisionOf(hit.text),
      title:hit.title??slug,provenance:hit.provenance??undefined};
    return {ref:id(),source:external.slug,remote:hit.id,at,text:hit.text,external,domain:"shared",layer:hit.memoryLayer??"MEDIUM_TERM"};
  }
  async function windowAt(slug:string,offset:number,until:number) {
    const {page}=await client.page(slug,undefined,{offset,length:windowSize},until);
    if(page.slug!==slug || page.type==="entity" || page.visibility==="private" || !page.revision ||
      !page.memoryLayer || !page.content.trim() || (page.byteStart??0)!==offset)throw new Error("原件未核实");
    const meta=page.updatedAt?page:await client.pageMetadata(slug);
    if(!meta?.updatedAt || meta.revision && page.revision!==meta.revision)throw new Error("记忆时间或版本未核实");
    const at=Date.parse(meta.updatedAt);
    if(!inTime(at,until))return;
    const external:MemorySource={kind:"document",slug,title:page.title,revision:page.revision,
      start:offset,end:page.byteEnd,total:page.totalBytes,more:!!page.nextCursor};
    return {ref:id(),source:slug,remote:slug,at,external,text:page.content,domain:"shared",layer:page.memoryLayer} satisfies RecallItem;
  }
  async function document(hit:SharedMemoryHit,until:number) {
    const row=await windowAt(hit.slug!,0,until);
    const delivered=hit.delivery as {unit?:string;revision?:string;chunk_ids?:number[];truncated?:boolean}|undefined;
    if(!row)return;
    if(delivered?.revision && row.external.revision!==delivered.revision)throw new Error("共享原文版本已变化");
    row.external.provenance=hit.provenance??undefined;
    // A semantic window is not the beginning of the document. Keep native chunk
    // coordinates and offer a separate, version-pinned reading from byte zero.
    if(delivered?.unit==="window" && delivered.revision && delivered.chunk_ids?.length && !delivered.truncated) {
      row.text=hit.text;
      row.external={...row.external,chunks:delivered.chunk_ids,start:undefined,end:undefined,more:true};
    }
    return row;
  }
  async function read(m:Mandate,record:WorkRecall,ref:string,next:boolean,charge:(item:RecallItem)=>boolean) {
    const prior=record.items.find(i=>i.ref===ref && !i.invalid)?.external;
    const source=prior??record.candidates?.find(c=>c.ref===ref && (c.status==="available" || c.status==="too_large"));
    if(!source || prior?.kind==="fact" || ignored(m,source.slug,source.revision))return {status:"unavailable"};
    if(next && (!prior?.more || !prior.end))return {status:"no_next_window"};
    const offset=next?prior!.end!:0;
    const item=await windowAt(source.slug,offset,record.cutoff!).catch(()=>undefined);
    if(!item || item.external.revision!==source.revision)return {status:item?"changed":"unverified"};
    const found=record.items.find(i=>i.external?.slug===source.slug && i.external.revision===source.revision &&
      i.external.start===offset);
    if(found)return {status:"already_read",ref:found.ref};
    if(ignored(m,source.slug,source.revision))return {status:"unavailable"};
    const original={...item,original:true};
    if(!charge(original))return {status:"budget",reason:"本次余额不足以放入整段原文"};
    record.items.push(original);
    const candidate=record.candidates?.find(c=>c.slug===source.slug && c.revision===source.revision);
    if(candidate)candidate.status="read";
    return {status:"read",ref:item.ref};
  }
  async function check(m:Mandate,record:WorkRecall) {
    const checks=new Map<string,Promise<string|undefined>>();
    for(const item of record.items) {
      const source=item.external;
      if(!source || item.invalid && item.invalid!=="unverified")continue;
      if(ignored(m,keyOf(item)!)){item.invalid="ignored";continue;}
      if(source.kind==="document" && ignored(m,source.slug,source.revision)){item.invalid="withdrawn";continue;}
      const key=source.kind+":"+item.remote;
      if(!checks.has(key))checks.set(key,(async()=>{
        if(source.kind==="document")return (await windowAt(source.slug,0,Date.now()))?.external.revision;
        const hit=await client.activeWorldFact(source.slug,item.remote);
        return hit?revisionOf(hit.text):undefined;
      })());
      try {
        const revision=await checks.get(key);
        if(ignored(m,keyOf(item)!,source.revision))item.invalid=source.kind==="document"?"withdrawn":"ignored";
        else if(revision===source.revision)delete item.invalid;
        else item.invalid=revision?"changed":"withdrawn";
      } catch (error) {
        item.invalid=error instanceof Error && error.message==="gbrain_page_not_found"?"withdrawn":"unverified";
      }
      const candidate=record.candidates?.find(c=>c.slug===source.slug && c.revision===source.revision);
      if(candidate)candidate.status=item.invalid==="withdrawn"?"changed":item.invalid??"read";
    }
  }
  function candidate(row:RecallItem,status:MemoryCandidate["status"]):MemoryCandidate {
    const {slug,title,revision}=row.external!;
    return {ref:id(),slug,title,revision,layer:row.layer!,at:row.at,status};
  }
  return {admissible,ignore,ignored,keyOf,fact,document,check,read,candidate,restrictions};
}
