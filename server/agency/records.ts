import { z } from "zod";
import type { Mandate } from "../../shared/agency.ts";
import { current } from "./ledger.ts";

const query=z.object({
  kind:z.enum(["decisions","studies","reviews","outcomes","questions","methods"]),
  page:z.number().int().positive().default(1),size:z.number().int().min(1).max(50).default(12),
  q:z.string().default(""),symbol:z.string().default(""),market:z.string().default(""),
  status:z.string().default(""),start:z.number().optional(),end:z.number().optional(),row:z.string().default("")
});

type Entry={
  id:string;at:number;mandate:string;view?:string;title:string;status:string;symbol:string;
  detail:object; market?:string; reviewer?:string; risk?:string; claim?:string; pool?:string;
  version?:number; orders?:number; issues?:number; outcome?:string; next?:string;
};
const codes=(keys:string[])=>keys.map(key=>key.split("/").at(-1)).join(" · ");

// The journal indexes the original version of the mandate. Changing the current
// product selection must never relabel an older decision.
export function searchInvestments(list:Mandate[],input:unknown) {
  const filter=query.parse(input);
  const entries:Entry[]=[];
  const contains=(value:string,term:string)=>value.toLowerCase().includes(term.toLowerCase());
  for(const m of list){
    if(m.domain!=="investment")continue;
    const mandate=m.id,scope=current(m).profile.market!;
    if(filter.kind==="decisions" || filter.kind==="outcomes") {
      for(const [index,v] of m.views.entries()){
        const work=m.work.find(w=>w.id===v.work);
        const profile=m.revisions.find(c=>c.version===v.revision)?.profile;
        const original=work?.context ?? profile?.market;
        if(filter.kind==="outcomes" && !v.outcome)continue;
        entries.push({id:v.id,at:filter.kind==="outcomes"?v.outcome!.assessedAt:v.at,mandate,view:v.id,
          title:profile?.goal??"投资判断",claim:v.claim,symbol:codes(original?.products??[]),pool:original?.pool,
          status:filter.kind==="outcomes"?v.outcome!.status:v.scenario?"scenario":work?.revisit?"revisit":v.action,
          version:index+1,risk:v.risk?.status,orders:v.risk?.orders_sent,issues:v.risk?.blockers.length,
          outcome:v.outcome?.status,next:v.next.reason,detail:filter.kind==="outcomes"?v.outcome!:v});
      }
    }else if(filter.kind==="questions"){
      for(const q of m.questions) {
        const w=m.work.find(w=>w.question===q.id || w.event===q.event);
        const context=w?.context??m.revisions.find(c=>c.version===w?.revision)?.profile.market;
        entries.push({id:q.id,at:q.at,mandate,view:q.answer??q.view,title:q.text,status:q.disposition?"done":"pending",
          symbol:codes(context?.products??[]),detail:q});
      }
    }else{
      for(const s of m.studies) {
        if(filter.kind==="reviews" && !s.review)continue;
        const v=m.views.find(v=>v.work===s.parent);
        entries.push({id:s.id,at:s.at,mandate,view:v?.id,title:filter.kind==="methods"?s.method+" · "+s.method_version:s.question,
          status:s.review?"reviewed":"exploratory",symbol:s.product.symbol,market:s.product.market,
          reviewer:s.reviewer?.model,detail:s,pool:scope.pool});
      }
    }
  }
  const matches=entries.filter(r=>
    (!filter.row || r.id===filter.row) &&
    (!filter.status || r.status===filter.status) && (!filter.market || r.market===filter.market) &&
    (!filter.start || r.at>=filter.start*1000) && (!filter.end || r.at<filter.end*1000) &&
    contains(r.symbol,filter.symbol) && contains([r.title,r.symbol,r.claim,r.id,r.mandate].join(" "),filter.q))
    .sort((a,b)=>b.at-a.at||b.id.localeCompare(a.id));
  const offset=(filter.page-1)*filter.size;
  const items=matches.slice(offset,offset+filter.size).map(({detail,...r})=>({
    ...r,at:r.at/1000,...(filter.row?{detail}:{})
  }));
  return {items,hasMore:offset+items.length<matches.length,page:filter.page,total:matches.length};
}
