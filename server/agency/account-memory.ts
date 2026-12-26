import type {Knowledge, Mandate, Observation} from "../../shared/agency.ts";
import {memoryEpoch, memoryStartMs} from "../memory-epoch.ts";
import type {Host} from "./host.ts";
import {current, type Ledger} from "./ledger.ts";

// The pool hash is a local visibility key. It is never an account identity in GBrain.
export function accountEvidence(ledger:Ledger,m:Mandate,k:Knowledge) {
  const origin=ledger.all().find(a=>a.owner===m.owner && a.domain==="investment" && a.knowledge.includes(k));
  const view=origin?.views.find(v=>v.id===k.view);
  if(!view?.snapshot || view.at<memoryStartMs || k.epoch!==memoryEpoch || k.evidence?.domain!=="account")
    throw new Error("account_evidence_missing");
  const original=ledger.read<Observation>(view.snapshot);
  const accounts=original.portfolio.accounts.map(a=>a.id).sort((a,b)=>a-b);
  if(!accounts.length || !accounts.every(a=>Number.isSafeInteger(a) && a>0) ||
     original.scope.pool!==current(m).profile.market?.pool ||
     k.source!=="mandate/"+origin!.id+"/view/"+view.id+"/revision/"+view.revision)
    throw new Error("account_binding_unconfirmed");
  return {pool:original.scope.pool,accounts,epoch:k.epoch,source:k.source,request:k.request,layer:k.evidence.layer,
    expected_entity:k.accountReceipt?.entity};
}

// Match the account entity selected by quant for this exact pool and account set.
// A local pool hash or an unbound receipt must never grant private inventory access.
export function accountIndexEntity(ledger:Ledger,m:Mandate,k:Knowledge,obs:Observation) {
  const {accounts,pool,expected_entity}=accountEvidence(ledger,m,k);
  const active=obs.portfolio.accounts.map(a=>a.id).sort((a,b)=>a-b);
  const entity="alpha-adaptive-account-"+accounts[0];
  if(obs.scope.pool!==pool || active.join()!==accounts.join() || expected_entity && expected_entity!==entity)
    throw new Error("account_binding_changed");
  return entity;
}

export async function confirmAccount(ledger:Ledger,host:Host,m:Mandate,k:Knowledge,retryingWithdrawal=false) {
  const proof=accountEvidence(ledger,m,k);
  const result=await host.tool<{id:string;entity:string;requestId:string}>(m.owner!,"memory",{
    ...proof,action:"confirm",ids:[k.remote],text:k.text,
    ...(retryingWithdrawal?{withdrawal_entity:k.withdrawalBinding?.entity}:{})});
  if(!result.entity || !result.requestId || result.id!==k.remote ||
    (k.accountReceipt && (k.accountReceipt.entity!==result.entity || k.accountReceipt.requestId!==result.requestId)))
    throw new Error("account_receipt_mismatch");
  return result.entity;
}
