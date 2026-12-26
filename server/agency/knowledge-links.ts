import type { Knowledge, Mandate } from "../../shared/agency.ts";

export function supportedKnowledge(books:Mandate[],visible:(k:Knowledge)=>boolean){
  const revoked=new Set<string>();
  const proofs=new Set<string>();
  const hasProofs=books.some(b=>b.knowledge.some(k=>!!k.evidence?.replication));
  for(const book of books){
    const invalidViews=new Set(book.views.filter(v=>v.withdrawn || v.corrections?.some(c=>c.effect!=="same")).map(v=>v.id));
    for(const id of invalidViews)revoked.add(id);
    for(const k of book.knowledge)if(k.withdrawn || k.reviewRequired)revoked.add(k.id);
    const invalidSources=new Set(book.knowledge.filter(k=>k.withdrawn || k.reviewRequired).map(k=>k.view));
    for(const v of book.views)if(invalidViews.has(v.id) || invalidSources.has(v.id))
      revoked.add(v.work);
    for(const skill of book.skills??[])if(skill.status!=="available")revoked.add(skill.work);
    if(revoked.size)for(const w of book.work)if(w.parent && revoked.has(w.parent))revoked.add(w.id);
    if(hasProofs)for(const r of book.receipts)if(r.status==="frozen" && r.result && !revoked.has(r.work) && r.ref && !revoked.has(r.ref))
      proofs.add(r.id+"/"+r.result);
  }
  const all=books.flatMap(b=>b.knowledge.filter(k=>visible(k) && !revoked.has(k.id) &&
    !revoked.has(k.view) && !k.evidence?.sources.some(ref=>revoked.has(ref))));
  const byId=new Map(all.map(k=>[k.id,k]));
  const supported=new Map<string,boolean>();
  function valid(k:Knowledge):boolean{
    if(supported.has(k.id))return supported.get(k.id)!;
    supported.set(k.id,false);
    const pair=k.evidence?.replication;
    if(pair && (!proofs.has(pair.first+"/"+pair.basis[0]) || !proofs.has(pair.second+"/"+pair.basis[1])))return false;
    const parents=k.evidence?.parents??[];
    if(k.evidence?.layer==="DISTANT_TERM" && new Set(parents).size<2)return false;
    for(const id of parents){
      const parent=byId.get(id);
      if(!parent || parent.evidence?.domain!==k.evidence?.domain || !parent.children?.includes(k.id) ||
        k.links?.[id]!==parent.source || parent.links?.[k.id]!==k.source || !valid(parent))return false;
    }
    supported.set(k.id,true);
    return true;
  }
  return all.filter(valid);
}

export function invalidateDependents(books:Mandate[],root:Knowledge,source:string){
  const affected=new Set([root.id]);
  const changed=new Set<Mandate>();
  const pending=[root];
  while(pending.length){
    const parent=pending.pop()!;
    for(const book of books)for(const k of book.knowledge){
      if(affected.has(k.id) || k.withdrawn ||
        !k.evidence?.parents?.includes(parent.id) && !k.evidence?.sources?.includes(parent.id))continue;
      affected.add(k.id);
      k.reviewRequired??=source;
      changed.add(book);
      pending.push(k);
    }
  }
  return changed;
}
