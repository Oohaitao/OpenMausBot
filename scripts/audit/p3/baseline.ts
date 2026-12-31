// Historical controls only. Never append a registration or expose work IDs.
import { auditSource } from "../../../server/agency/audit-source.ts";
import { auditActivity, costAudit } from "../../../server/agency/cost-audit.ts";
import { autonomous, proofHash } from "../../../server/agency/independence.ts";
import { chainSpend, indexUsage, joinedRequests, lineage } from "../../../server/agency/request-accounting.ts";
import { auditTrials } from "../../../server/agency/trial-registration.ts";
import { ownerInput } from "../../../server/agency/continuity.ts";
import { groupBy } from "../../../server/agency/business-tools.ts";

export function baseline(source:ReturnType<typeof auditSource>,from:number,until:number){
  const m=source.mandate,{work,root,issue}=lineage(m);
  const history=groupBy(m.receipts,r=>r.work);
  const roots=m.work.filter(w=>{
    const first=history.get(w.id)?.find(r=>r.kind==="model" && r.trigger!=="intake");
    return autonomous(w) && !!first && first.at>=from && first.at<until;
  }).sort((a,b)=>a.at-b.at);
  const ids=new Set(roots.map(w=>w.id));
  const included=m.work.filter(w=>ids.has(root(w,true).id));
  const members=new Set(included.map(w=>w.id));
  const receipts=m.receipts.filter(r=>members.has(r.work) && r.at+(r.elapsedMs??0)<until);
  const outside=receipts.filter(r=>r.at<from);
  const observed=receipts; // Preserve work leading into the inference window.
  const start=Math.min(from,...outside.map(r=>r.at));
  const usage=source.usageWindow(start,until);
  const {rows,...integrity}=joinedRequests(m,start,until,indexUsage([...usage.rows,...usage.boundary]));
  const calls=rows.filter(c=>ids.has(c.origin.id));
  const missing=new Set<string>();
  for(const hash of new Set(observed.flatMap(row=>[row.input,row.result])))if(hash){
    try{source.original(hash);}catch{missing.add(hash);}
  }
  const activity=[...groupBy(observed,r=>issue(work.get(r.work)!))].map(([key,rs])=>
    auditActivity(source,rs,calls.filter(c=>c.issue===key),missing));
  const sum=(k:keyof typeof activity[number])=>activity.reduce((n,s)=>n+s[k],0);
  const judgments=m.views.filter(v=>ids.has(v.work) && v.at<until);
  const views=(artifact:string)=>m.views.findIndex(v=>work.get(v.work)?.artifact===artifact)+1;
  const audit=costAudit(source,from,until),trials=auditTrials(m,source.original,from,until);
  const groups=groupBy(m.receipts.filter(r=>r.action==="Register comparison before inference" &&
    r.at>=from && r.at<until && r.result),r=>source.original<{group:string}>(r.result!).group);
  const ordered=[...groups.values()].flat().sort((a,b)=>a.at-b.at);
  return {
    from,until,roots:roots.length,rootDigest:proofHash(roots.map(w=>w.id)),
    trials,groups:[...groups.values()].map(rs=>rs.map(r=>ordered.indexOf(r)+1)),
    closed:roots.filter(w=>w.state==="done").length,judgments:judgments.length,
    subjects:new Set(roots.map(issue)).size,descendants:members.size-ids.size,
    manual:{requests:sum("manual"),authored:included.filter(w=>w.ownerAuthored || ownerInput(m,w)).length,
      edits:judgments.reduce((t,v)=>t+(v.corrections??[]).filter(c=>c.at*1000<until).length,0)},
    costs:chainSpend(calls),windowIntegrity:integrity,missing:missing.size,earlierReceipts:outside.length,
    subsequentReceipts:m.receipts.filter(r=>members.has(r.work) && r.at+(r.elapsedMs??0)>=until).length,
    research:included.filter(w=>!!w.researchQuestion).length,
    investigations:included.filter(w=>w.trigger==="attention").length,
    repeatedReads:sum("duplicateReads"),recurrences:sum("recurrences"),unclassified:sum("unclassified"),
    invocations:sum("invocations"),toolMs:sum("toolMs"),unmetered:sum("unknownToolTime"),
    opens:sum("opened"),memoryCalls:sum("memoryCalls"),blocks:sum("blocks"),
    // This is the entire accounting interval, not the selected roots.
    interval:{...audit.summary,drills:audit.drills,candidates:audit.comparison.candidates,
      independent:audit.comparison.independent,pairs:audit.comparison.pairs.map(p=>({
        first:views(p.first),second:views(p.second),tokensSaved:p.D,timeSavedMs:p.timeMs,
        freshCounterexample:p.freshCounterexample,expand:p.expand}))}
  };
}

if(import.meta.main){
  const source=auditSource(process.env.OMB_L4_AUDIT_DB!);
  const periods=[["2026-12-20T00:00Z","2026-12-29T00:00Z"],["2026-12-30T20:00Z","2026-12-31T10:25Z"]];
  console.log(JSON.stringify(periods.map(([a,b])=>baseline(source,Date.parse(a),Date.parse(b)))));
}
