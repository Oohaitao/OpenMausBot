import {existsSync,lstatSync,mkdirSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {agentExperience} from "../../../server/agent-experience.ts";
import {methodProof,methodText,proofDir,sealedMethod} from "../../../server/agency/training-experience.ts";
import {writeFileAtomic} from "../../../server/atomic.ts";
import {createSharedMemory} from "../../../server/shared-memory.ts";
import {ensure,hash,read,repo,sha} from "../p36/site.ts";
import {data,enabled,lead,readExperience} from "./memory.ts";

type Receipt={ref:string;writtenAt:number;confirmedAt:number;version:string};
type Lesson={run:string;decision:string;evidence:string;evidenceAt:number;now:number;lesson:unknown;supersedes?:string};
const confirmed=new Map<string,Receipt>();
export async function recentMethods(now:number){
  const refs=[...confirmed.values()].filter(r=>r.writtenAt<now).map(r=>r.ref);
  if(!refs.length)return [];
  // Read only confirmed method bodies, never return other live facts.
  const reader=readExperience();
  const {items,status}=await reader.read(lead,refs.length*2000,{refs});
  ensure(status!=="unavailable","UNAVAILABLE_MEMORY");
  return items.flatMap(item=>{
    const receipt=confirmed.get(item.ref);
    if(!receipt || receipt.writtenAt>=now || !reader.visible(lead,item.ref))return [];
    ensure(receipt.version===hash(item.text) && receipt.confirmedAt===item.confirmedAt,"METHOD_DRIFT");
    return [{ref:item.ref,text:item.text}];
  });
}
export function acceptedTrial(name:string,fingerprint:string){
  ensure(/^A-[0-9]+$/.test(name),"INVALID_TRIAL");
  const path=join(repo,".git/p37/continuous",name);
  const bill=read(join(path,"bill.json")),gate=read(join(path,"verified.json"));
  ensure(gate.bill===sha(join(path,"bill.json")) && gate.stage==="A" && gate.verified===true &&
    bill.stage==="A" && bill.minutes===4320 && bill.fingerprint===fingerprint && bill.memory.writes===0 &&
    !bill.error && !bill.interrupted_at && !bill.orders.counts.format_errors && !bill.cost.missing_usage &&
    bill.cost.calls>0 && bill.cost.calls<=240 && bill.quality.trades.length,"UNVERIFIED_TRIAL");
}
export async function saveMethod(r:Lesson){
  const text=methodText(r.lesson);
  const previous=r.supersedes?confirmed.get(r.supersedes):undefined;
  ensure(!r.supersedes || previous && previous.writtenAt<r.now && previous.version!==hash(text),"INVALID_REVISION");
  const proof=methodProof.parse({bot:lead,run:r.run,decision:r.decision,evidence:r.evidence,
    at:Date.now(),writtenAt:r.now,evidenceAt:r.evidenceAt,version:hash(text),supersedes:r.supersedes});
  const dir=proofDir(data);
  if(!existsSync(dir))mkdirSync(dir,{mode:0o700});
  const parent=lstatSync(dir);
  ensure(parent.isDirectory() && parent.uid===process.getuid?.() && !(parent.mode&0o077),"INVALID_PROOF_DIRECTORY");
  const bytes=JSON.stringify(proof),key=hash(bytes),source="work/"+r.run+"/view/"+r.decision+"/v14/"+key;
  writeFileSync(join(dir,key+".json"),bytes,{mode:0o600,flag:"wx",flush:true});
  ensure(sealedMethod(data,source),"UNVERIFIED_METHOD");
  const client=createSharedMemory(process.env);
  ensure(client.configured && client.writable,"MEMORY_READ_ONLY");
  // Only this sealed source can be flushed. The live host owns its local index.
  const writer=agentExperience(client,data,enabled,undefined,{source});
  const ack=await writer.add(lead,{at:proof.at,kind:"revision",category:"method",source,text});
  ensure(ack?.status==="committed" && ack.remote,"UNCONFIRMED_METHOD");
  const audit=readExperience();
  const {items}=await audit.read(lead,2000,{refs:[ack.ref]});
  const item=items.find(i=>i.ref===ack.ref && i.source===source && i.version===proof.version);
  ensure(item && item.text===text && item.confirmedAt && item.confirmedAt>=proof.at &&
    audit.visible(lead,item.ref),"METHOD_RECEIPT_DRIFT");
  const receipt={ref:item.ref,version:item.version,confirmedAt:item.confirmedAt,writtenAt:proof.writtenAt};
  confirmed.set(item.ref,receipt);
  if(previous)confirmed.delete(previous.ref);
  writeFileAtomic(join(dir,"latest"),key,{mode:0o600});
  return receipt;
}
