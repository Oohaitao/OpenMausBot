// Read one committed mandate and its owner-visible originals. Never emit
// account data, identifiers, memory contents or raw errors.
import { auditSource } from "../server/agency/audit-source.ts";
import { readCommittedMandate } from "../server/agency/mandate-db.ts";
import { decisionNumber, numberedDecision, type Mandate } from "../shared/agency.ts";
import { readableMandate, resultPage } from "../server/agency/result-view.ts";

function audit(file:string){
  const {version,mandate:m,original}=auditSource(file);
  if(!m.owner || m.domain!=="investment")throw Error();
  const safe=readableMandate(m);
  const allItems=(book:Mandate)=>book.work.flatMap(w=>w.recall?.items??[]);
  const items=allItems(m),visible=allItems(safe);
  const removed=items.filter(i=>i.external?.kind==="fact" && (i.invalid==="ignored" || i.invalid==="withdrawn"));
  const facts=new Set([...removed.map(i=>i.remote),...m.ignoredMemory?.filter(i=>i.slug.startsWith("fact/")).map(i=>i.slug.slice(5))??[]]);
  const aliases=items.filter(i=>i.external?.kind==="fact" && facts.has(i.remote));
  const exposed=visible.filter(i=>i.external?.kind==="fact" && facts.has(i.remote));
  const hints=(book:Mandate)=>book.work.flatMap(w=>w.recall?.hints??[])
    .filter(h=>!h.local && h.ref.startsWith("fact:") && facts.has(h.ref.slice(5)));
  const literal=(s:string)=>JSON.stringify(s).slice(1,-1);
  const visibleKnowledge=new Set(safe.knowledge.map(k=>k.id));
  const withheld=m.knowledge.filter(k=>!visibleKnowledge.has(k.id));
  const denied=new Set(withheld.map(k=>k.id));
  const texts=new Set([...aliases,...withheld].map(i=>i.text).filter(text=>text.length>=20));
  const needles=[...texts].flatMap(t=>[literal(t),literal(literal(t)),literal(literal(literal(t)))]);
  const matches=(obj:unknown)=>{
    const json=JSON.stringify(obj);
    return needles.some(needle=>json.includes(needle));
  };
  const originals=new Set([...safe.work.flatMap(w=>[w.snapshot,w.artifact,...w.evidence??[]]),
    ...safe.receipts.flatMap(r=>[r.input,r.result]),...safe.views.map(v=>v.outcome?.evidence),
    ...safe.studies.map(s=>s.review),...safe.skills?.map(s=>s.sample)??[]].filter((ref):ref is string=>!!ref));
  let mismatches=0,unreadable=0,matchedOriginals=0,bytes=0,pages=0;
  for(const hash of originals){
    try{if(matches(original(hash)))matchedOriginals++;}
    catch{unreadable++;}
  }
  let cursor:string|undefined;
  const seen=new Set<string>();
  do{
    const page=resultPage(m,{owner:m.owner,watermark:version,listRevision:0},{limit:30,cursor});
    if(++pages>m.views.length+1)throw Error();
    bytes=Math.max(bytes,Buffer.byteLength(JSON.stringify(page)));
    for(const row of page.items){
      const v=numberedDecision(safe,row.sequence);
      if(!v || v.id!==row.id || decisionNumber(safe,v)!==row.sequence ||
        m.views[row.sequence-1]?.id!==row.id || seen.has(row.id))mismatches++;
      seen.add(row.id);
    }
    cursor=page.cursor;
  }while(cursor);
  const missing=safe.views.filter(v=>!seen.has(v.id)).length;
  const report={version,reports:m.views.length,visible:seen.size,pages,maxBytes:bytes,missing,mismatches,
    recalled:items.length,retained:visible.length,blockedWorldFacts:facts.size,blockedRows:aliases.length,
    aliases:aliases.length-removed.length,remaining:exposed.length,blockedHints:hints(m).length,remainingHints:hints(safe).length,
    withheldKnowledge:withheld.length,withheldLocalRecalls:items.filter(i=>!i.external && denied.has(i.ref)).length,
    remainingLocalRecalls:visible.filter(i=>!i.external && denied.has(i.ref)).length,
    literalSamples:texts.size,matchedHistory:matches(safe),originals:originals.size,unreadable,matchedOriginals};
  const end=readCommittedMandate(file).head;
  if(end.version!==version || end.id!==m.id)throw Error();
  console.log(JSON.stringify(report));
  if(missing || mismatches || exposed.length || report.remainingHints || report.remainingLocalRecalls || report.matchedHistory || unreadable ||
    matchedOriginals)process.exitCode=1;
}

try {
  if(!process.env.OMB_L4_AUDIT_DB || process.argv.length!==2)throw Error();
  audit(process.env.OMB_L4_AUDIT_DB);
} catch {
  console.error("Set OMB_L4_AUDIT_DB to a readable, stable investment ledger.");
  process.exitCode=1;
}
