import type {Receipt} from "../../shared/agency.ts";

const reasons=new Set(["memory_disabled","invalid_time","invalid_language","invalid_length","sensitive_content",
  "parent_unavailable","replacement_unavailable","invalid_metadata","invalid_source","replacement_conflict","withdrawn",
  "write_failed","no_response","unavailable","no_receipt"]);

export function reflectionResult(saved?:{status:string;error?:string},reason?:string){
  const status=saved?.status==="committed"?"reflection_reviewed":saved?.status==="failed" || reason==="write_failed"?
    "reflection_failed":saved?.status==="pending"?"reflection_pending":
    reason && !["no_response","no_receipt","unavailable"].includes(reason)?"reflection_rejected":"reflection_unconfirmed";
  const reflectionReason=reason?(reasons.has(reason)?reason:"rejected"):
    saved?.error?"write_failed":saved?.status??"no_receipt";
  return {status,reflectionReason};
}

// Reconciliation reads the existing source index. It never asks the model or
// stages a second memory when the first attempt may already have succeeded.
export function reconcileReflection(row:Receipt,proof?:{source:string;status:"committed"|"pending"|"failed"}){
  if(!proof || !row.ref || row.ref!==proof.source || row.kind!=="memory" ||
    !["reflection_pending","reflection_unconfirmed","reflection_available","reflection_failed"].includes(row.status))return false;
  const next=reflectionResult(proof);
  if(row.status===next.status && row.reflectionReason===next.reflectionReason)return false;
  if(row.reflectionReason)row.priorReflectionReason??=row.reflectionReason;
  Object.assign(row,next);delete row.retry;
  return true;
}
