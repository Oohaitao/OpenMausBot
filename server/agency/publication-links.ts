import type {DiscoveryEvent, Mandate, Work} from "../../shared/agency.ts";
import {current, enqueue, id, question, receipt, type Ledger} from "./ledger.ts";
import {offerBusiness} from "./work-review.ts";
import type {HostIssues} from "../host/repair-coordination.ts";

export type PublicationChange={id:string;available_at:number;job:string;thread?:string;task?:string;author?:string;
  revision:NonNullable<DiscoveryEvent["revision"]>;related?:DiscoveryEvent["related"]};

function affectedViews(m:Mandate,original:string) {
  const works=new Map(m.work.map(w=>[w.id,w]));
  return m.views.filter(v=>{
    const w=works.get(v.work);
    if(v.withdrawn || !w || w.once || w.revisit || w.scenario)return false;
    const news=w.scanEvents?.filter(e=>e.kind==="news")??[];
    return v.uses.some(u=>u.ref==="trigger.news"?
      news.length>0 && news.every(e=>e.source==="情报负责人" && e.ref===original):
      w.recall?.items.some(item=>item.ref===u.ref && item.domain==="shared" && item.external?.kind==="fact" &&
         item.external.provenance==="macro:"+original && item.sent && !item.invalid));
  });
}

// One observation per replacement. A grouped citation with multiple reports proves no individual use.
export function reviewPublication(ledger:Ledger,m:Mandate,e:DiscoveryEvent) {
  if(!e.revision || !e.ref || e.source!=="情报负责人" || e.kind!=="news" || m.domain!=="investment")return false;
  const event="publication-revision:"+e.ref;
  if(m.work.some(w=>w.event===event))return true;
  const {profile,at}=current(m);
  if(m.status!=="active" || !profile.market?.include.includes("news") ||
    e.available_at*1000<at || profile.until && profile.until<=Date.now())return false;
  const affected=affectedViews(m,e.revision.original);
  const last=affected.at(-1);
  if(!last)return false;
  const task="The intelligence lead "+(e.revision.kind==="withdrawal"?"withdrew":"corrected")+
    " a report. Review the new evidence against the original decisions. Preserve their historical conclusions. Review only.";
  const w=enqueue(m,event,task,{trigger:"scan",original:last.id,observationOnly:true,scanEvents:[e],
    linkedViews:affected.map(v=>v.id)});
  question(m,w,task,last.id);
  receipt(m,w,{kind:"event",action:"情报修订关联原判断",status:"linked",ref:e.ref,
    result:ledger.artifact({original:e.revision.original,replacement:e.ref,views:w.linkedViews,source_ids:e.revision.source_ids})});
  ledger.save(m);
  return true;
}

export function recordRevisions(ledger:Ledger,book:HostIssues,rows:PublicationChange[],through:number) {
  for(const row of rows){
    const {id:replacement,revision,available_at,author,job,task}=row;
    if(!revision?.original || !revision.source_ids?.length || available_at>through ||
      available_at*1000<(book.publicationsFrom??Infinity))continue;
    const event="correction:"+replacement;
    if(author && !book.work.some(w=>w.event===event)){
      const basis=ledger.artifact({agent:author,job,task,original:revision.original,replacement,available_at,
        kind:revision.kind,reason:revision.reason,sources:revision.source_ids});
      const w:Work={id:id(),event,at:available_at*1000,revision:1,state:"done",finished:Date.now(),
        task:"情报原件已修订",inputs:{publication:"correction"},artifact:basis};
      book.work.push(w);
      receipt(book,w,{kind:"event",action:w.task,status:"published",ref:replacement,result:basis});
      offerBusiness(book,w,"intelligence",basis);
    }
    for(const m of ledger.all())if(m.owner===book.owner)reviewPublication(ledger,m,{
      kind:"news",source:"情报负责人",id:event,products:[],at:available_at,available_at,ref:replacement,
      revision,related:row.related,url:row.related?.[0]?.url,title:"宏观报告修订",summary:revision.reason});
  }
  // Overlap one collection period to allow a just-committing publication. IDs remain idempotent.
  book.revisionCursor=Math.max(Math.floor((book.publicationsFrom??0)/1000),through-300);
}
