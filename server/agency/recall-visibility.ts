import type { Mandate, RecallItem, RecallSource, Receipt, Work, WorkRecall } from "../../shared/agency.ts";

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

// A local hint is keyed by the local lesson, never by the public fact number.
export function recallSources(record:WorkRecall,items:readonly RecallItem[]=record.items,
  hints:WorkRecall["hints"]=record.hints,candidates:WorkRecall["candidates"]=record.candidates,
  timeline:WorkRecall["timeline"]=record.timeline):RecallSource[]{
  const sources:RecallSource[]=items.map(i=>({ref:i.ref,key:sharedKey(i),revision:i.external?.revision,
    invalid:i.invalid==="ignored" || i.invalid==="withdrawn"?i.invalid:undefined}));
  for(const h of hints??[]){
    if(h.local)sources.push({ref:h.local});
    else if(h.ref.startsWith("fact:"))sources.push({ref:h.ref,key:"fact/"+h.ref.slice(5)});
  }
  for(const step of timeline??[])for(const ref of step.refs){
    const key="fact/"+ref.slice(5);
    if(ref.startsWith("fact:") && !sources.some(s=>s.key===key))sources.push({ref,key});
  }
  for(const c of candidates??[])sources.push({ref:c.ref,key:c.slug,revision:c.revision,invalid:c.status==="ignored"?"ignored":undefined});
  return sources;
}

// Old requests did not record delivered keys. Pin their last possible scope
// before it is discarded, without transferring it to future clean requests.
export function pinLegacyRecall(m:Mandate,w:Work,record:WorkRecall){
  let sources:RecallSource[]|undefined;
  for(const r of m.receipts){
    if(r.work!==w.id || r.kind!=="model" || r.trigger==="intake" || r.recallSources)continue;
    r.recallSources=sources??=recallSources(record);
  }
}

export function resetRecall(m:Mandate,w:Work){
  if(!w.recall)return;
  pinLegacyRecall(m,w,w.recall);
  const aliases=recallSources(w.recall,w.recall.items,[],w.recall.candidates,[]).filter(s=>s.key || s.invalid);
  if(aliases.length)(w.retiredRecall??=[]).push(...aliases);
  w.recallVersion=(w.recallVersion??0)+1;
  delete w.recall;
}

export function deniedExchange(r:Receipt,rules:ReturnType<typeof recallRestrictions>){
  return !!r.recallSuppressed || !!r.recallSources?.some(s=>s.invalid || rules.local.has(s.ref) ||
    s.key && rules.denies(s.key,s.revision));
}

// Take a fresh index for one synchronous projection. A failed persistence
// attempt must never make an in-memory revocation readable again.
export function recallRestrictions(m:Mandate,books:readonly Mandate[]=[m]) {
  const blocked=new Set<string>(), revisions=new Map<string,Set<string>>(), local=new Set<string>();
  const scoped=books.filter(b=>b===m || m.owner!==undefined && b.owner===m.owner && b.domain===m.domain);
  const hidden=new Set<string>(),views=new Set<string>();
  const suppressed=m.receipts?.some(r=>r.recallSuppressed);
  function revoke({key,ref,revision,invalid}:RecallSource){
    if(!key){local.add(ref);return;}
    if(invalid==="withdrawn" && !key.startsWith("fact/") && revision){
      const versions=revisions.get(key)??new Set<string>();
      versions.add(revision);
      revisions.set(key,versions);
    }else blocked.add(key);
  }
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
      for(const s of w.retiredRecall??[])if(s.invalid)revoke(s);
      if(!w.recall)continue;
      for(const item of w.recall.items){
        if(item.invalid==="withdrawn" || item.invalid==="ignored")
          revoke({ref:item.ref,key:sharedKey(item),revision:item.external?.revision,invalid:item.invalid});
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
    for(const book of scoped)for(const w of book.work){
      for(const s of w.retiredRecall??[])if(s.key && denies(s.key,s.revision))local.add(s.ref);
      for(const item of w.recall?.items??[])if(deniesItem(item))local.add(item.ref);
    }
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
