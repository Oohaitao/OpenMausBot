import { readFileSync } from "node:fs";
import { isDeepStrictEqual as same } from "node:util";
import { join } from "node:path";
import { requireProof } from "./native.ts";
import { proofDir, record, saved, seal, type Run } from "./blind.ts";
import { name, sha, type Registration } from "./register.ts";
import { market } from "./evidence.ts";
import { grade, policy, type Arm, type Initial, type Review } from "./protocol.ts";

export function pair(reg:Registration,window:string,runs:Run[]){
  const spec=reg.windows.find(w=>w.window===window)!;
  const basis=market(spec.start,spec.close,spec.cutoff,policy.width);
  const future=market(spec.close,spec.reveal,spec.reviewCutoff,policy.width);
  const bars=[...basis.bars,...future.bars];
  const arm=(kind:Arm)=>{
    const selected=runs.filter(r=>r.window===window && r.arm===kind);
    requireProof(selected.length===policy.repeat*2,"unpaired output");
    const grades=[1,2].map(repeat=>{
      const [j,r]=selected.filter(x=>x.repeat===repeat);
      requireProof(j.phase==="initial" && r.phase==="review" && j.data===basis.digest && r.data===future.digest &&
        j.cutoff===spec.cutoff && r.cutoff===spec.reviewCutoff && j.minutes===450 && r.minutes===15 &&
        j.answer && r.answer,"wrong market slice or ordering");
      requireProof(j.program===Number(kind==="learned") && j.memory===j.program && !r.program && !r.memory,
        "wrong exposure");
      return {...grade(bars,j.answer as Initial,r.answer as Review),use:(j.answer as Initial).use};
    });
    const numbers=selected.flatMap(r=>r.attempts);
    const input=numbers.reduce((n,r)=>n+r.usage!.input,0),output=numbers.reduce((n,r)=>n+r.usage!.output,0);
    const sum=(k:"memory"|"program"|"memoryMs"|"programMs"|"extraReads"|"readMs"|"corrections"|"retries"|
      "failures"|"duplicateReads")=>selected.reduce((t,r)=>t+r[k],0);
    const verified=grades.reduce((n,g)=>n+g.verified,0);
    const elapsed=selected.reduce((n,r)=>n+r.end-r.start,0);
    return {input,output,tokens:input+output,requests:numbers.length,
      cached:numbers.some(r=>r.usage?.cachedInput==null)?null:numbers.reduce((n,r)=>n+r.usage!.cachedInput!,0),
      usd:numbers.some(r=>r.usd==null)?null:numbers.reduce((n,r)=>n+r.usd!,0),
      elapsed,providerMs:numbers.reduce((n,r)=>n+r.ended-r.started,0),readMs:sum("readMs"),
      memory:sum("memory"),memoryMs:sum("memoryMs"),program:sum("program"),programMs:sum("programMs"),
      research:selected.length+sum("extraReads"),extraReads:sum("extraReads"),duplicateReads:sum("duplicateReads"),
      failures:sum("failures"),corrections:sum("corrections"),retries:sum("retries"),
      recurrence:grades.reduce((n,g)=>n+g.recurrence,0),quality:grades.reduce((n,g)=>n+g.score,0),
      verified,unitTokens:verified?(input+output)/verified:null,grades};
  };
  const a=arm("control"),b=arm("learned");
  const tests={
    quality:b.quality>=a.quality && b.quality>=policy.qualityMin*34*policy.repeat &&
      b.grades.every(g=>g.critical.length===0 && g.use==="rolling") && b.verified>=a.verified,
    totalTokens:b.tokens<=a.tokens*(1-policy.minimumTokenSaving),
    perVerified:a.unitTokens!=null && b.unitTokens!=null && b.unitTokens<=a.unitTokens*(1-policy.minimumTokenSaving),
    elapsed:b.elapsed<=a.elapsed*policy.maximumTimeRatio,
    dollars:a.usd===null && b.usd===null || a.usd!==null && b.usd!==null && b.usd<=a.usd,
    effort:b.research<=a.research && b.duplicateReads<=a.duplicateReads && b.recurrence<=a.recurrence,
    failures:b.failures<=a.failures && b.corrections<=a.corrections && b.retries<=a.retries,
  };
  return {window,basis:basis.digest,reveal:future.digest,control:a,learned:b,tests,
    numericalPass:Object.values(tests).every(Boolean)};
}
export function score(id:string){
  const reg=saved(name(id)) as Registration,root=proofDir(id);
  const runs:Run[]=[],sessions=new Set<string>(),requests=new Set<string>();
  const pub=saved(join(root,"published.json")),locked=saved(join(root,"revealed.json"));
  requireProof(pub.registration===sha(readFileSync(name(id))) && pub.anchor<=pub.checked &&
    same(locked.seal,seal(reg,"initial")),"unpublished inputs");
  let end=pub.checked;
  for(const phase of ["initial","review"] as const){
    requireProof(same(saved(join(root,phase+"-seal.json")),seal(reg,phase)),"changed phase");
    if(phase==="review"){requireProof(locked.checked>end,"future exposure");end=locked.checked;}
    for(const [index,row] of reg.order.entries()){
      const path=record(root,phase,index),r=saved(path) as Run;
      requireProof(r.registration===pub.registration && r.index===index && r.phase===phase && r.window===row.window &&
        r.arm===row.arm && r.repeat===row.repeat && r.start>=end && r.end>=r.start && !r.failure && !!r.answer &&
        r.extraReads<=policy.maxAdditionalReads && r.retries+r.corrections<=policy.maxRetryPerPhase &&
        r.attempts.length===1+r.extraReads+r.retries+r.corrections &&
        r.attempts.filter(c=>c.invalid).length===r.failures,"unverified phase");
      end=r.start;
      for(const [n,t] of r.attempts.entries()){
        const original=saved(path+"."+n+".request"),result=saved(path+"."+n+".result");
        const {body,choice,...ticket}=result;
        requireProof(same(t,ticket) && !!original.id && t.id===original.id && t.request===original.request &&
          same(original.route,reg.route) && same(t.route,reg.route) && t.started===original.started &&
          t.started>=end && t.ended>=t.started && t.ended<=r.end && !requests.has(t.id) && t.usage &&
          t.usageScope==="provider_reported_request" && t.turns===1 && !!t.init && !!t.receipt &&
          !!t.session && !sessions.has(t.session) && t.selected===reg.route.model &&
          (!t.actualModel || t.actualModel===reg.route.model) &&
          (!body || sha(body)===t.response) && (!choice || JSON.parse(body).use===choice),"request integrity");
        if(n===r.attempts.length-1)requireProof(body && !t.invalid && same(JSON.parse(body),r.answer),"answer integrity");
        requests.add(t.id);sessions.add(t.session);end=t.ended;
      }
      end=r.end;runs.push(r);
    }
  }
  return reg.windows.map(w=>pair(reg,w.window,runs));
}
if(import.meta.main)console.log(JSON.stringify(score(process.argv[2])));
