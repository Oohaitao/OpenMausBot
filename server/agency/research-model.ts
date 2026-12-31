import type { Receipt } from "../../shared/agency.ts";
import type { Ledger } from "./ledger.ts";

// A pinned route identifies the request for research attribution only. It is
// never written back as a provider attestation or used for dispatch policy.
export function researchModel(row:Receipt,read:Ledger["read"]){
  const selection=row.model;
  if(!selection?.model?.trim() || !selection.instanceId?.trim() || row.recallSuppressed ||
    !row.input || !row.result || row.status!=="received")return;
  if(row.actualModel!=null)return row.actualModel===selection.model?"provider_reported":undefined;
  if(row.source!=="api" || !row.agent || !row.identityVersion || !row.id)return;
  const request=read<{model:string;reasoningEffort?:string;messages:{role:string;content:string}[]}>(row.input);
  if(request.model!==selection.model || request.reasoningEffort!==(selection.effort??selection.variant) ||
    request.messages[1]?.role!=="user")return;
  const {identity}=JSON.parse(request.messages[1].content);
  if(identity?.botId!==row.agent || identity.version!==row.identityVersion)return;
  const reply=read<{actualModel?:string;error?:string;text?:string;toolCalls?:unknown[]}>(row.result);
  if(reply.actualModel!=null && reply.actualModel!==selection.model)return;
  if(!reply.error && (typeof reply.text==="string" && reply.text.trim() ||
    Array.isArray(reply.toolCalls) && reply.toolCalls.length))return "configured_selection";
}
