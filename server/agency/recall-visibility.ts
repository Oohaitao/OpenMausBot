import type { Mandate, RecallItem } from "../../shared/agency.ts";

// A retrieval gets a fresh ref. The remote world fact or the pinned document
// revision is stable across retrievals. Account facts never use a public key.
export function sharedKey(item:RecallItem) {
  return item.external?.kind==="fact" ? "fact/"+item.remote : item.external?.slug;
}

export function revokedRecall(item:RecallItem) {
  return item.invalid==="withdrawn" || item.invalid==="ignored";
}

export function unavailableKnowledge(k:Mandate["knowledge"][number]) {
  return !!k.withdrawn || !!k.reviewRequired || k.state==="withdrawn" || k.state==="withdrawal_pending";
}

// Take a fresh index for one synchronous projection. A failed persistence
// attempt must never make an in-memory revocation readable again.
export function recallRestrictions(m:Mandate,books:readonly Mandate[]=[m]) {
  const blocked=new Set<string>(), revisions=new Map<string,Set<string>>(), local=new Set<string>();
  for(const book of books){
    if(book.domain!==m.domain || book.owner!==m.owner || book!==m && m.owner===undefined)continue;
    for(const entry of book.ignoredMemory??[])blocked.add(entry.slug);
    for(const k of book.knowledge)if(unavailableKnowledge(k))local.add(k.id);
    for(const w of book.work){
      if(!w.recall)continue;
      for(const item of w.recall.items){
        if(!revokedRecall(item))continue;
        const key=sharedKey(item);
        if(!key){local.add(item.ref);continue;}
        if(item.invalid==="withdrawn" && item.external?.kind==="document" && item.external.revision){
          const versions=revisions.get(key)??new Set<string>();
          versions.add(item.external.revision);
          revisions.set(key,versions);
        }else blocked.add(key);
      }
      for(const c of w.recall.candidates??[])if(c.status==="ignored")blocked.add(c.slug);
    }
  }
  const denies=(key:string,revision?:string)=>blocked.has(key) || !!revision && !!revisions.get(key)?.has(revision);
  const deniesItem=(item:RecallItem)=>{
    const key=sharedKey(item);
    return revokedRecall(item) || (key?denies(key,item.external?.revision):local.has(item.ref));
  };
  return {local,denies,deniesItem,empty:!blocked.size && !revisions.size && !local.size};
}
