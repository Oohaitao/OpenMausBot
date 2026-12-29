import type { Mandate, MemoryEvidence, Report, Work } from "../../shared/agency.ts";
import { paperRef, paperSource } from "./records.ts";
import { recallRestrictions } from "./recall-visibility.ts";

export type EvidenceDomain = "live" | "paper" | "reconstructed" | "unverified";
type EvidenceInput = Pick<Report,"work"|"uses"|"assessments"|"withdrawn"|"scenario"|"corrections"> & {id?:string};

// "live" identifies the origin of observations. Execution still requires a venue receipt.
export function evidenceDomainForWork(work: Pick<Work, "trigger" | "stage" | "revisit" | "scenario"> | undefined,
  paper = false): EvidenceDomain {
  if (!work) return "unverified";
  if (paper || work.trigger === "paper" || work.stage === "nautilus_sim") return "paper";
  if (work.revisit) return "reconstructed";
  if (work.scenario) return "unverified";
  return "live";
}

export function combinedEvidenceDomain(roots: readonly EvidenceDomain[]): EvidenceDomain {
  return roots.length && roots.every(root => root === roots[0]) ? roots[0] : "unverified";
}

export function liveEvidenceOnly(roots: readonly EvidenceDomain[]) {
  return combinedEvidenceDomain(roots) === "live";
}

// Index a single read of the ledger. Never keep this index across a withdrawal or correction.
// Local field keys such as "0.bars" inherit their work. checkReportReferences verifies visibility.
export function evidenceReader(m: Mandate, related: readonly Mandate[] = []) {
  const books=[...related.filter(b=>b!==m && b.owner===m.owner && b.domain===m.domain),m];
  const restrictions=recallRestrictions(m,books);
  const works = new Map(books.flatMap(b=>b.work.map(w=>[w.id,w] as const)));
  const views = new Map(books.flatMap(b=>b.views.map(v=>[v.id,v] as const)));
  const questions = new Map(books.flatMap(b=>b.questions?.map(q=>[q.id,q.view] as const)??[]));
  const knowledge = new Map(books.flatMap(b=>b.knowledge.map(k=>[k.id,k] as const)));
  const studies = new Map(books.flatMap(b=>b.studies?.map(s=>[s.id,s.parent] as const)??[]));
  const attachments = new Set(books.flatMap(b=>b.attachments?.map(a=>a.id)??[]));
  const paper = new Set<string>();
  for (const w of works.values()) {
    if (paperSource(w)) paper.add(w.id);
    if (w.parent && w.stage === "nautilus_sim") paper.add(w.parent);
  }
  for (const v of views.values()) if (v.uses?.some(u => paperRef(u.ref))) paper.add(v.work);

  // One report may share most of its evidence with hundreds of descendants.
  // Cache only the immutable ledger nodes in this read, never an incoming draft.
  const memo = new Map<string,Set<EvidenceDomain>>();
  return function domain(report: EvidenceInput | undefined, evidence?: MemoryEvidence): EvidenceDomain {
    if (!report || !works.has(report.work)) return "unverified";
    let domains = new Set<EvidenceDomain>();
    const active = new Set<string>();
    const unverified=()=>{domains.add("unverified");};
    function visit(key:string,read:()=>void,cache=true) {
      if (active.has(key)) return unverified();
      const parent=domains;
      let roots=cache && memo.get(key);
      if (!roots) {
        active.add(key);
        domains=new Set<EvidenceDomain>();
        read();
        active.delete(key);
        roots=domains;
        if (cache) memo.set(key,roots);
        domains=parent;
      }
      for(const root of roots) parent.add(root);
    }
    function work(id: string) {
      visit("work:"+id,()=>{
        const source = works.get(id);
        domains.add(evidenceDomainForWork(source,paper.has(id)));
        if (source?.parent) work(source.parent);
        const inputs=source?.inputs;
        if (inputs?.sourceMode==="later") unverified();
        if (typeof inputs?.fromMethod==="string") work(inputs.fromMethod);
        if (typeof inputs?.source==="string") reference(inputs.source,source);
        if (Array.isArray(inputs?.refs)) for(const ref of inputs.refs)if(typeof ref==="string")reference(ref,source);
      });
    }
    function view(v: EvidenceInput) {
      visit(v.id?"view:"+v.id:"draft",()=>{
        if (v.withdrawn || v.scenario || v.corrections?.some(c=>c.effect!=="same")) unverified();
        work(v.work);
        const origin=works.get(v.work);
        for (const u of v.uses??[]) reference(u.ref,origin);
        for (const a of v.assessments??[]) {
          const target=views.get(questions.get(a.ref)??a.ref);
          if (!target) unverified();
          else view(target);
          for (const ref of a.refs) reference(ref,origin);
        }
      },!!v.id && v===views.get(v.id));
    }
    function proof(e:MemoryEvidence,origin?:Work) {
      if (e.work) work(e.work);
      for (const ref of e.sources??[]) reference(ref,origin);
      for (const ref of e.validationSources??[]) reference(ref,origin);
      for (const ref of e.parents??[]) {
        if (!knowledge.has(ref)) unverified();
        else reference(ref,origin);
      }
    }
    function reference(ref:string,origin?:Work) {
      const recalled=origin?.recall?.items.find(item=>item.ref===ref);
      if(recalled && (recalled.invalid || restrictions.deniesItem(recalled)))return unverified();
      if(ref.startsWith("fact:") && restrictions.denies("fact/"+ref.slice(5)))return unverified();
      if (paperRef(ref)) {domains.add("paper");return;}
      if (ref.startsWith("history/")) return work(ref.slice(8));
      if (ref.startsWith("work/")) {
        const [,id,kind,viewId,revision]=ref.split("/");
        work(id);
        if (kind==="view") {
          const v=views.get(viewId);
          if (!v || v.work!==id || revision && revision!=="v"+v.revision) return unverified();
          view(v);
        }
        return;
      }
      const source=views.get(questions.get(ref)??ref);
      if (source) return view(source);
      if (works.has(ref)) return work(ref);
      const study=studies.get(ref);
      if (study) return work(study);
      const entry=knowledge.get(ref);
      if (entry) return visit("knowledge:"+ref,()=>{
        const parent=views.get(entry.view);
        if (!parent || entry.state!=="committed" || entry.withdrawn || entry.reviewRequired) return unverified();
        view(parent);
        if (entry.evidence) proof(entry.evidence,works.get(parent.work));
      });
      if (ref.startsWith("outcome:") || questions.get(ref)) return unverified();
      if (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(ref) && !attachments.has(ref) &&
        !questions.has(ref) && !origin?.experienceRefs?.includes(ref) &&
        !recalled?.external) unverified();
    }

    view(report);
    if (evidence) proof(evidence,works.get(report.work));
    return combinedEvidenceDomain([...domains]);
  };
}

export function reportEvidenceDomain(m:Mandate,report:Report,evidence?:MemoryEvidence,related?:readonly Mandate[]) {
  return evidenceReader(m,related)(report,evidence);
}
