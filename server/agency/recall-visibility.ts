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
  const scoped=books.filter(b=>b===m || m.owner!==undefined && b.owner===m.owner && b.domain===m.domain);
  const hidden=new Set<string>(),views=new Set<string>();
  let suppressed=false;
  for(const book of scoped){
    const removed=book.views?.filter(v=>v.withdrawn)??[];
    if(removed.length){
      const work=new Set(removed.map(v=>v.work));
      let size;
      do{
        size=work.size;
        for(const w of book.work)if(w.parent && work.has(w.parent))work.add(w.id);
      }while(size!==work.size);
      for(const id of work){
        local.add(id);
        if(book===m)hidden.add(id);
      }
      for(const v of book.views)if(work.has(v.work)){
        local.add(v.id);
        if(book===m)views.add(v.id);
      }
    }
    for(const entry of book.ignoredMemory??[])blocked.add(entry.slug);
    for(const k of book.knowledge)if(unavailableKnowledge(k))local.add(k.id);
    for(const w of book.work){
      if(book===m && w.recallSuppressed)suppressed=true;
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
  const deniesRef=(ref:string)=>local.has(ref) || ref.startsWith("fact:") && denies("fact/"+ref.slice(5));
  const deniesItem=(item:RecallItem)=>{
    const key=sharedKey(item);
    return revokedRecall(item) || (key?denies(key,item.external?.revision):local.has(item.ref));
  };
  // Resolve every retrieval alias first. A lesson in a second mandate may
  // depend on that alias, and be recalled from a third one under its own ID.
  if(blocked.size || revisions.size || local.size){
    for(const book of scoped)for(const w of book.work)
      for(const item of w.recall?.items??[])if(deniesItem(item))local.add(item.ref);
    let prior;
    do{
      prior=local.size;
      for(const book of scoped)for(const k of book.knowledge){
        const e=k.evidence;
        if(local.has(k.view) || e?.work && local.has(e.work) || e?.parents?.some(deniesRef) ||
          e?.sources.some(deniesRef) || e?.validationSources?.some(deniesRef))local.add(k.id);
      }
    }while(prior!==local.size);
  }
  return {local,hidden,views,denies,deniesRef,deniesItem,empty:!suppressed && !blocked.size && !revisions.size && !local.size};
}
