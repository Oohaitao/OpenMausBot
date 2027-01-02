/** The model has a read capability only. Publication is a separate, post-close operation. */
import {existsSync,lstatSync,mkdirSync,readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {agentExperience} from "../../../server/agent-experience.ts";
import {writeFileAtomic} from "../../../server/atomic.ts";
import {createSharedMemory} from "../../../server/shared-memory.ts";
import {ROLE_IDS,boundRole} from "../../../server/agency/role-bindings.ts";
import {eligibleLesson,lessonText,proofDir,reviewProof,trainingProof,type ReviewProof,type TrainingPoint} from "../../../server/agency/training-experience.ts";
import {ensure,hash,read,store} from "../p36/site.ts";
import {claim} from "../p36/receipt.ts";

export const data="/var/lib/openmausbot/.openmausbot";
export const lead=ROLE_IDS.investChief;
export type LessonReceipt={source:string;ref:string;version:string;confirmedAt:number};
export function enabled(bot:string){
  const owner=boundRole(read(join(data,"bots.json")),"investChief") as {id:string;memoryEnabled?:boolean}|undefined;
  return bot===lead && owner?.id===bot && owner.memoryEnabled!==false;
}
function client(write=false){
  ensure(process.env.GBRAIN_INTERNAL_URL==="http://127.0.0.1:30083" && !process.env.GBRAIN_INTERNAL_SOCKET &&
    enabled(lead),"Private memory unavailable");
  const c=createSharedMemory(write?process.env:{...process.env,GBRAIN_INTERNAL_READ_ONLY:"true"});
  ensure(c.configured && c.writable===write,"Unexpected GBrain permissions");
  return c;
}
function privateDirectory(){
  const dir=proofDir(data);
  if(!existsSync(dir))mkdirSync(dir,{mode:0o700});
  const info=lstatSync(dir);
  ensure(info.isDirectory() && info.uid===process.getuid?.() && !(info.mode&0o077),"Invalid proof directory");
  return dir;
}
export function readExperience(){
  return agentExperience(client(),data,id=>id===lead);
}
// No raw review or answer in the personal index. Use a stable request derived
// from the actual reply, not a second request when a delivery is uncertain.
export async function publish(proof:ReviewProof,experience:unknown,folder:string){
  const text=lessonText(experience);
  const bytes=JSON.stringify(reviewProof.parse(proof));
  ensure(hash(text)===proof.version,"Unverified review text");
  const dir=privateDirectory(),key=hash(bytes),source="training/"+key;
  const path=join(dir,key+".json");
  if(!existsSync(path))writeFileSync(path,bytes,{mode:0o600,flag:"wx",flush:true});
  ensure(readFileSync(path,"utf8")===bytes && trainingProof(data,source),"Source changed");
  const receipt=join(folder,"lesson.json"),lock=join(folder,"lesson.claim");
  const reader=readExperience();
  await reader.restore(lead);
  if(!reader.hasSource(lead,source)){
    ensure(!existsSync(lock) && !existsSync(receipt),"Unconfirmed lesson. Reconcile the original key only");
    claim(lock,{source,version:proof.version});
    const writer=agentExperience(client(true),data,enabled,undefined,{source});
    const ack=await writer.add(lead,{kind:"revision",category:"method",at:proof.at,source,text});
    ensure(ack?.status==="committed" && ack.remote,"Unconfirmed lesson: "+(ack?.error??ack?.status??"denied"));
    store(join(folder,"lesson-ack.json"),{source,ref:ack.ref,remote:hash(ack.remote)});
  }
  // Reopen the committed original with a fresh reader, independent of the writer's book.
  const audit=readExperience();
  await audit.restore(lead);
  const {items}=await audit.read(lead,100000,{query:"training methods"});
  const row=items.find(e=>e.source===source);
  ensure(row && row.text===text && row.version===proof.version && row.at===proof.at && row.confirmedAt &&
    row.confirmedAt>=proof.at && row.support?.kind==="hypothesis" && audit.visible(lead,row.ref),
    "Missing verified private original");
  const result={source,ref:row.ref,version:row.version,confirmedAt:row.confirmedAt};
  store(receipt,result);
  writeFileAtomic(join(dir,"latest"),key,{mode:0o600});
  return result;
}

const words=(s:string)=>new Set(s.toLowerCase().match(/[a-z]{3,}/g)?.filter(v=>
  !["the","and","with","why","has","did","for","how","what","any","from","when","that","are","was","have","our","does"].includes(v)));
// Return only opaque session aliases and the validated, scoped lesson body.
export function retrieval(point:TrainingPoint,receipts:LessonReceipt[],frozenAt:number){
  const aliases=new Map<string,LessonReceipt>();
  const consulted=new Map<string,string>();
  const allowed=receipts.filter(r=>{
    const proof=trainingProof(data,r.source);
    ensure(proof && proof.version===r.version && proof.at<=r.confirmedAt,"Unverified lesson");
    return r.confirmedAt<=frozenAt && eligibleLesson(proof,point);
  });
  async function lookup(query:string,rows:LessonReceipt[]){
    if(!rows.length)return [];
    const history=readExperience();
    const {items}=await history.read(lead,Math.max(1800,rows.length*1100),{refs:rows.map(r=>r.ref),query});
    return items.map(item=>{
      const found=rows.find(r=>item.ref===r.ref && item.source===r.source && item.version===r.version &&
        item.confirmedAt===r.confirmedAt);
      ensure(found && hash(item.text)===found.version && history.visible(lead,item.ref) &&
        item.support?.kind==="hypothesis","Memory receipt drift");
      const alias="method-"+hash(found.ref).slice(0,12);
      if(aliases.has(alias))ensure(aliases.get(alias)?.source===found.source,"Ambiguous memory");
      return {found,alias,text:item.text};
    });
  }
  async function search(query:string){
    ensure(/^[ -~]{1,440}$/.test(query) && /[A-Za-z]/.test(query),"English recall required");
    const terms=words(query),matches=await lookup(query,allowed);
    const relevant=matches.filter(row=>[...words(row.text)].some(v=>terms.has(v))).slice(0,6);
    for(const row of relevant){
      aliases.set(row.alias,row.found);
      consulted.set(row.alias,row.found.version);
    }
    return relevant.map(({alias,text})=>({ref:alias,text}));
  }
  async function open(ref:string){
    const item=aliases.get(ref);
    if(!item)return {status:"unavailable"};
    const [row]=await lookup("",[item]);
    if(!row)return {status:"withdrawn"};
    return {ref,text:row.text};
  }
  async function verify(){
    if(!aliases.size)return;
    const rows=await lookup("",[...aliases.values()]);
    ensure(rows.length===aliases.size && rows.every(r=>consulted.get(r.alias)===r.found.version),"Withdrawn experience");
  }
  return {search,open,verify,consulted};
}
