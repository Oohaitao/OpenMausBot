// One-shot Home-Intel recovery. Default: inspect only. Never import an
// operator-supplied mandate, execute work or acknowledge a notification.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import type { Mandate } from "../shared/agency.ts";
import type { Notice } from "../server/agency/delivery-proof.ts";
import { digest, MandateDatabase, readCommittedMandate } from "../server/agency/mandate-db.ts";
import { scanIdentity } from "./north-star-state.ts";
import { deliveryRow, installedProof, originalProtection, receiptProof, receiptRecovery, verifiedResolution, type QuantEvidence } from "../server/agency/receipt-recovery.ts";

const service="openmausbot.service";
const mandates="/var/lib/openmausbot/.openmausbot/mandates";
const investment="/root/.local/state/openmausbot/investment.sqlite";
const backups="/agent/OpenMausBot/native/backups";
const control=(...args:string[])=>execFileSync("/usr/bin/systemctl",["--no-ask-password",...args,service],
  {timeout:90000,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
const property=(p:string)=>control("show","--value","-p",p);
function check(value:unknown,message:string):asserts value {
  if(!value)throw Error(message);
}
function regular(file:string){
  const st=lstatSync(file);
  check(st.isFile() && st.nlink===1,"Expected a regular, unlinked data file");
  return file;
}
function sourceFile(){
  const files=readdirSync(mandates).filter(f=>/^[a-f0-9-]{36}\.sqlite$/.test(f));
  check(files.length===1,"Expected one mandate database");
  return regular(join(mandates,files[0]));
}
function quantEvidence(m:Mandate,allowQueryRepair=false):QuantEvidence{
  const db=new DatabaseSync(regular(investment),{readOnly:true});
  try{
    db.exec("PRAGMA query_only=ON; BEGIN");
    check(db.prepare("PRAGMA quick_check").get()?.quick_check==="ok","Quant ledger integrity failure");
    const owner=m.owner,pool=m.revisions.at(-1)?.profile.market?.pool;
    check(owner && pool,"Missing account binding");
    const grants=db.prepare("SELECT owner,pool,enabled,revision,binding,updated,limits,reason FROM grants WHERE owner=? ORDER BY pool").all(owner);
    const active=grants.filter(g=>g.pool===pool);
    const revision=active[0]?.revision;
    check(active.length===1 && active[0].enabled===0 && typeof revision==="number" &&
      Number.isSafeInteger(revision) && revision>=0,"Live trading must already be disabled");
    const intents=db.prepare("SELECT owner,pool,work,mandate,created,result FROM intents WHERE owner=? ORDER BY pool,work").all(owner);
    check(intents.every(r=>{
      const status=r.result && JSON.parse(String(r.result))?.status;
      return ["EXECUTED","PARTIAL","REJECTED","TRIPPED"].includes(status);
    }),"Pending or unknown Quant intent");
    // A migration may create an empty table. No binding, attempt or replacement
    // may be backfilled just to resolve a legacy protection with known IDs.
    const optional=(table:string,columns:string,order:string)=>{
      if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))return [];
      return db.prepare("SELECT "+columns+" FROM "+table+" WHERE owner=? ORDER BY "+order).all(owner);
    };
    const context=digest(JSON.stringify({intents,
      bindings:optional("intent_bindings","owner,pool,work,binding","pool,work"),
      replacements:optional("protection_replacements","owner,pool,old_work,old_client,new_work,new_client,terms_hash","pool,old_client"),
      attempts:optional("protection_attempts","owner,pool,work,client,leg,terms_hash","pool,work,client,leg")}));
    const inventory=db.prepare("SELECT owner,pool,work,client,day,amount,state,detail,updated FROM orders WHERE owner=? ORDER BY client")
      .all(owner).map(({detail,updated,state,...identity})=>{
        const {client,work,pool}=identity;
        const order=JSON.parse(String(detail));
        check(typeof client==="string" && client && typeof work==="string" && work && typeof pool==="string" && pool &&
          typeof state==="string" && state && typeof updated==="number" && Number.isSafeInteger(updated) && updated>0 &&
          order?.client===client && order.state===state && order.amount===identity.amount &&
          intents.filter(i=>i.pool===pool && i.work===work).length===1,"Unbound order inventory");
        return {client,work,pool,state,updated,immutable:digest(JSON.stringify(identity)),order};
      });
    const unresolved=["RESERVED","SENDING","FILLED","PROTECTING","UNKNOWN","UNPROTECTED","PROTECTION_UNKNOWN"];
    const pending=inventory.filter(r=>unresolved.includes(r.state) || r.order.feePending);
    check(!pending.length || allowQueryRepair && pending.length===1 && pending[0].state==="PROTECTION_UNKNOWN" &&
      pending[0].pool===pool,"Unresolved order or protection");
    const rows=db.prepare("SELECT id,pool,work,mandate,at,body,delivered FROM notices WHERE owner=? ORDER BY id").all(owner);
    const notices=rows.map(({body,delivered,...row})=>{
      check(row.mandate===m.id && row.pool===pool && typeof row.work==="string" && row.work &&
        typeof row.at==="number" && Number.isSafeInteger(row.at) && row.at>0 &&
        intents.filter(i=>i.pool===pool && i.mandate===row.mandate && i.work===row.work).length===1,
        "Unbound notice scope");
      return {id:deliveryRow({id:row.id,delivered}).id,mandate:m.id,pool,work:row.work,at:row.at,result:JSON.parse(String(body))};
    }) as Notice[];
    const delivery=rows.map(deliveryRow);
    const unknown=pending.length?notices.at(-1):undefined;
    if(pending.length)check(unknown && originalProtection(unknown) && unknown.work===pending[0].work &&
      inventory.filter(r=>r.work===unknown.work).length===1 && equal(unknown.result.orders,[pending[0].order]),
      "Unbound protection recovery");
    return {owner,pool,mandate:m.id,revision,grant:digest(JSON.stringify(grants)),context,inventory,notices,delivery,
      ...(unknown?{unknown}:{})};
  }finally{db.close();}
}
async function host<T>(path:string):Promise<T>{
  const res=await fetch("http://127.0.0.1:8799/api/agency/mandates/"+path,
    {signal:AbortSignal.timeout(15000),redirect:"error",cache:"no-store"});
  check(res.ok,"Host read failed");
  return await res.json() as T;
}
function verifyOriginal(hash:string){
  check(/^[0-9a-f]{64}$/.test(hash),"Invalid original reference");
  const fd=openSync(join(mandates,"objects",hash),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const st=fstatSync(fd);
    check(st.isFile() && st.nlink===1 && createHash("sha256").update(readFileSync(fd)).digest("hex")===hash &&
      st.ctimeMs===fstatSync(fd).ctimeMs,"On-disk artifact mismatch");
  }finally{closeSync(fd);}
}
export type Transfer={offset:number;prefix:string;receipts:string[];objects:string[];scanAt?:number;scan?:ReturnType<typeof scanIdentity>;
  version:number;revision:number;baseline:string|null};
function verifyTransfer(m:Mandate,transfer:Transfer){
  const rows=m.receipts.slice(transfer.offset,transfer.offset+transfer.receipts.length);
  check(digest(JSON.stringify(m.receipts.slice(0,transfer.offset)))===transfer.prefix &&
    equal(rows.map(r=>digest(JSON.stringify(r))),transfer.receipts),"Original receipt transfer incomplete");
  if(transfer.scan)check(equal(scanIdentity(m,transfer.scan.work,transfer.scan.events),transfer.scan) &&
    Number(m.scan?.at)>=Number(transfer.scanAt),"Original scan binding changed");
  for(const hash of transfer.objects)verifyOriginal(hash);
}

function transferred(file:string,expected:QuantEvidence,transfer:Transfer){
  checkLedger(file);
  legacy(file,transfer.baseline);
  const {head,mandate}=readCommittedMandate(file);
  check(head.id===expected.mandate && head.version>transfer.version && head.revision===transfer.revision &&
    head.baseline===transfer.baseline && mandate.owner===expected.owner && mandate.id===expected.mandate &&
    file===join(mandates,head.id+".sqlite"),"Installed mandate changed");
  verifyTransfer(mandate,transfer);
  return {head,mandate};
}

// Use the committed ledger, never the redacted Web projection or an in-memory
// count. A delivery status is a separate observation from a business receipt.
export function inspectInstalled(expected:QuantEvidence,transfer:Transfer){
  const file=sourceFile();
  const {head,mandate}=transferred(file,expected,transfer);
  const current=quantEvidence(mandate);
  const {objects,...counts}=installedProof(mandate,expected,current);
  for(const hash of objects)verifyOriginal(hash);
  const reread=readCommittedMandate(file);
  check(equal(reread.head,head) && equal(quantEvidence(reread.mandate),current),"Evidence advanced during verification");
  return {plan:digest(JSON.stringify({head,committed:digest(JSON.stringify(mandate)),current})),
    proof:{...counts,version:head.version,remainingProtection:current.inventory.filter(r=>r.order.remainingProtection).length,
      scanAdvanced:Number(mandate.scan?.at)>Number(transfer.scanAt)}};
}
export function verifyInstalled(expected:QuantEvidence,transfer:Transfer){
  return inspectInstalled(expected,transfer).proof;
}
function legacy(file:string,baseline:string|null){
  check(baseline && digest(readFileSync(regular(file.replace(/\.sqlite$/,".json")),"utf8"))===baseline,
    "Legacy export does not match the committed baseline");
}
function checkLedger(file:string){
  const db=new DatabaseSync(regular(file),{readOnly:true});
  try{check(db.prepare("PRAGMA quick_check").get()?.quick_check==="ok","Mandate database integrity failure");}
  finally{db.close();}
}
function privateDelta(before:Mandate,after:Mandate,version:number,plan:string){
  check(lstatSync(backups).isDirectory(),"Missing local recovery directory");
  const dir=mkdtempSync(join(backups,"mandate-incident-"));
  check(!(lstatSync(dir).mode&0o077),"Recovery directory is not private");
  const delta={version,plan,observedAt:Date.now(),scan:after.scan,work:after.work.slice(before.work.length),
    questions:after.questions.slice(before.questions.length),receipts:after.receipts.slice(before.receipts.length),
    events:after.views.flatMap((v,i)=>(v.executions??[]).slice(before.views[i].executions?.length??0)
      .map(event=>({view:v.id,event})))};
  const path=join(dir,"delta.json"),body=JSON.stringify(delta);
  const fd=openSync(path,"wx",0o600);
  try{writeFileSync(fd,body);fsyncSync(fd);}finally{closeSync(fd);}
  const parent=openSync(dir,"r");
  try{fsyncSync(parent);}finally{closeSync(parent);}
  check(digest(readFileSync(regular(path),"utf8"))===digest(body),"Recovery evidence readback failed");
}
export async function inspectRecovery(verifyDisk=false,allowQueryRepair=false){
  const pid=property("MainPID");
  check(Number(pid)>0 && property("ActiveState")==="active","Expected an active host");
  const file=sourceFile();
  checkLedger(file);
  const {head,mandate:base}=readCommittedMandate(file);
  check(file===join(mandates,head.id+".sqlite"),"Mandate filename mismatch");
  legacy(file,head.baseline);
  const live=await host<Mandate>(head.id);
  const quant=quantEvidence(base,allowQueryRepair);
  const {objects,...counts}=receiptRecovery(base,live,quant.notices);
  const committed=digest(JSON.stringify(base)),active=digest(JSON.stringify(live));
  const plan=digest(JSON.stringify({pid,head,committed,active,quant:digest(JSON.stringify(quant))}));
  // The compatibility API never transfers a new event to the old sender.
  // During that interval only the exact new terminal may be absent on the host.
  const end=quant.notices.at(-1),prior=quant.notices.at(-2);
  const defer=!!(end && prior && !live.views.some(v=>v.executions?.some(e=>e.event===end.id)) &&
    verifiedResolution(prior,[end]) && quant.delivery.at(-1)?.delivered===0);
  const {objects:executionObjects,...proof}=receiptProof(live,defer?quant.notices.slice(0,-1):quant.notices,
    defer?quant.delivery.slice(0,-1):quant.delivery);
  const allObjects=[...new Set([...objects,...executionObjects])];
  let diskPending=0;
  for(const hash of allObjects){
    const value=await host<unknown>(head.id+"/artifacts/"+hash);
    check(digest(JSON.stringify(value))===hash,"Host artifact mismatch");
    try{verifyOriginal(hash);}
    catch(error){
      if(verifyDisk || (error as NodeJS.ErrnoException)?.code!=="EACCES")throw error;
      diskPending++;
    }
  }
  const transfer:Transfer={offset:base.receipts.length,prefix:digest(JSON.stringify(base.receipts)),
    ...(counts.scans?{scan:scanIdentity(live,live.work[base.work.length].id)}:{}),
    receipts:live.receipts.slice(base.receipts.length).map(r=>digest(JSON.stringify(r))),
    objects:allObjects,scanAt:live.scan?.at,version:head.version,revision:head.revision,baseline:head.baseline};
  if(quant.unknown)check(live.views.some(v=>v.work===quant.unknown!.work &&
    v.executions?.some(e=>e.event===quant.unknown!.id && equal(e.result,quant.unknown!.result))),
    "Host missing unresolved event");
  return {pid,head,committed,active,quant,plan,counts,originals:objects.length,transfer,proof:{...proof,deferred:Number(defer),checked:allObjects.length,diskPending},
    verifyCommitted(original:Transfer){
      const state=transferred(file,quant,original);
      check(verifyDisk && !counts.added && equal(live,base) && equal(state.head,head) &&
        equal(state.mandate,base) && equal(quantEvidence(base),quant),"Further changes after the original transfer");
      const limit=proof.events;
      const checked=receiptProof(base,quant.notices.slice(0,limit),quant.delivery.slice(0,limit));
      for(const hash of checked.objects)verifyOriginal(hash);
      return true;
    },
    async switchCommitted(expected:string,original:Transfer,switchHost:()=>void){
      check(process.getuid?.()===0 && !allowQueryRepair && !quant.unknown && expected===plan &&
        this.verifyCommitted(original),"Retry is not armed");
      check(property("MainPID")===pid && digest(JSON.stringify(await host<Mandate>(head.id)))===active,
        "Volatile changes before retry");
      control("stop");
      try{
        check(property("ActiveState")==="inactive" && property("MainPID")==="0","Host is not stopped");
        this.verifyCommitted(original);
        switchHost();
      }finally{control("start");}
    },
    async commit(expected:string,switchHost?:()=>void){
      check(process.getuid?.()===0 && verifyDisk && !allowQueryRepair && !quant.unknown && counts.added>0,"Recovery is not armed");
      check(expected===plan,"Recovery digest changed");
      check(property("MainPID")===pid && digest(JSON.stringify(await host<Mandate>(head.id)))===active,
        "Live snapshot changed");
      check(equal(quantEvidence(base),quant),"Quant changed before transfer");
      verifyTransfer(live,transfer);
      privateDelta(base,live,head.version,plan);
      check(property("MainPID")===pid && digest(JSON.stringify(await host<Mandate>(head.id)))===active,
        "Live snapshot changed during backup");
      control("stop");
      try{
        check(property("ActiveState")==="inactive" && property("MainPID")==="0","Host is not stopped");
        const state=readCommittedMandate(file);
        check(equal(head,state.head) && digest(JSON.stringify(state.mandate))===committed,"Ledger advanced. No merge attempted");
        check(equal(quantEvidence(base),quant),"Quant advanced. No merge attempted");
        legacy(file,head.baseline);
        const db=new MandateDatabase(file,head.baseline);
        try{
          const snapshot=db.compatibilitySnapshot();
          check(snapshot.version===head.version && snapshot.sha256===committed,"Concurrent writer detected");
          live.updated=Date.now();
          const write=db.save(live);
          check(write.version===head.version+1 && write.receipts===counts.added && equal(db.persisted(),live),"Commit verification failed");
        }finally{db.close();}
        checkLedger(file);
        const result=readCommittedMandate(file);
        check(result.head.version===head.version+1 && equal(result.mandate,live),"Readback mismatch");
        verifyTransfer(result.mandate,transfer);
        console.log(JSON.stringify({committed:result.head.version,...counts}));
        switchHost?.();
      }finally{
        control("start");
      }
    }
  };
}
