import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { numberedDecision, type Receipt, type Work } from "../../shared/agency.ts";
import { agentExperience } from "../agent-experience.ts";
import { memoryEpoch } from "../memory-epoch.ts";
import { createSharedMemory } from "../shared-memory.ts";
import { auditSource } from "../agency/audit-source.ts";
import { ownerRequest, personalDecision } from "../agency/continuity.ts";
import { originalAnswer } from "../agency/cost-proof.ts";
import type { Ledger } from "../agency/ledger.ts";
import { digest } from "../agency/mandate-db.ts";
import { packetSnapshot, type Turn } from "../agency/review-evidence.ts";
import { ROLE_IDS } from "../agency/role-bindings.ts";
import { businessOrigin } from "../agency/work-review.ts";

export const db=process.env.OMB_L4_AUDIT_DB;
export const brain=createSharedMemory({...process.env,GBRAIN_INTERNAL_READ_ONLY:"true"});

type Entry={kind:string;ref:string;source:string;at:number;entity:string;hash:string;remote?:string;
  confirmedAt?:number;withdrawn?:number;retiredBy?:string;anchor?:{start:number;length:number;hash:string}};

// Use the existing personal index as-is. Do not expose shard reconciliation
// (which can persist a repaired local index), writes, or a running host.
export function recordedInvestment(file:string){
  const root=dirname(dirname(file)),bot=ROLE_IDS.investChief;
  const source=auditSource(file),m=source.mandate;
  const deny=()=>{throw Error("Unexpected access outside the investment originals");};
  const ledger:Ledger={read:source.original,all:()=>[m],save:deny,artifact:deny,get:deny,summary:deny,
    hostIssues:deny,persisted:deny,compatibilitySnapshot:deny,close:deny,noticeCursor:deny,
    saveNoticeCursor:deny,presentation:deny};
  const index=JSON.parse(readFileSync(join(root,"bots",bot,"experience-"+memoryEpoch+".json"),"utf8")) as Entry[];
  const readOnly={configured:brain.configured,writable:false,personalFacts:brain.personalFacts,
    personalMatches:brain.personalMatches} as typeof brain;
  const personal=agentExperience(readOnly,root,id=>Object.values(ROLE_IDS).some(role=>role===id),{
    turn:()=>null,
    request:(id,ref)=>ownerRequest([m],id,ref),
    business:(id,ref)=>businessOrigin([m],ledger,id,ref),
    decision:(id,ref,application)=>{
      const evidence=personalDecision([m],id,ref);
      return !!evidence && !evidence.corrections.some(c=>c.effect!=="same" && c.at*1000>=evidence.at) &&
        (!application || evidence.review?.application?.source===application);
    },
  });
  const rows=(w:Work)=>m.receipts.filter(r=>r.work===w.id);
  const messages=(r:Receipt)=>source.original<{messages:Turn[]}>(r.input!).messages;
  const packet=(r:Receipt)=>packetSnapshot(messages(r));
  function decision(n:number){
    const view=numberedDecision(m,n)!,work=m.work.find(w=>w.id===view.work)!;
    const receipts=rows(work),calls=receipts.filter(r=>r.kind==="model" && r.trigger!=="intake");
    const last=calls.at(-1)!;
    const answer=originalAnswer(source,work,last);
    if(!answer || view.claim!==answer.claim || view.action!==answer.action)throw Error("Unverified decision "+n);
    return {view,work,receipts,calls,answer,first:packet(calls[0]),last:packet(last)};
  }
  return {source,m,bot,personal,index,decision,packet,messages,rows,ledger};
}

export async function confirmedFact(entry:Entry){
  const h=digest(entry.ref);
  const request=[h.slice(0,8),h.slice(8,12),"5"+h.slice(13,16),"8"+h.slice(17,20),h.slice(20,32)].join("-");
  const [receipt,facts]=await Promise.all([brain.factReceipt(request,entry.entity),brain.personalFacts(entry.entity,Date.now(),true)]);
  const fact=facts.find(f=>f.id===entry.remote);
  if(brain.writable || !fact || receipt?.id!==fact.id || fact.visibility!=="private" ||
    fact.provenance!=="omb-self/"+entry.ref+"/"+entry.source || fact.entity!==entry.entity ||
    Date.parse(fact.ingestedAt!)!==entry.confirmedAt)throw Error("Unconfirmed personal fact");
  return fact;
}
