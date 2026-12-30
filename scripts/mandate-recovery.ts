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
import { resolved, scanIdentity, workers, type Identity, type Layout, type Source } from "./north-star-state.ts";
import { captureDelta, hostStop, inactiveHost, rebuildDelta, transferAction, type Delta, type HostStop } from "./host-transfer.ts";
import { requireLegacyOutboxSafe } from "./north-star-health.ts";
import { reopen } from "./north-star-files.ts";
import { deliveryRow, installedProof, originalProtection, receiptProof, receiptRecovery, verifiedResolution, type QuantEvidence } from "../server/agency/receipt-recovery.ts";

const service="openmausbot.service";
const mandates="/var/lib/openmausbot/.openmausbot/mandates";
const investment="/root/.local/state/openmausbot/investment.sqlite";
const backups="/agent/OpenMausBot/native/backups";
const control=(...args:string[])=>execFileSync("/usr/bin/systemctl",["--no-ask-password",...args,service],
  {timeout:90000,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
const property=(p:string)=>control("show","--value","-p",p);
function checkStopped(stop:HostStop){
  const properties="ActiveState,SubState,Result,Job,MainPID,ControlPID,ExecMainPID,ExecMainStartTimestampMonotonic,"+
    "InvocationID,ActiveExitTimestampMonotonic,ExecMainExitTimestampMonotonic,InactiveEnterTimestampMonotonic";
  const data=Object.fromEntries(control("show","-p",properties).split("\n").map(line=>line.split("=")));
  inactiveHost(stop,data,readFileSync("/proc/sys/kernel/random/boot_id","utf8").trim());
}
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
  version:number;revision:number;baseline:string|null;delta:Delta;projection:string;database:string;
  updated:number;works:number;cursors:number};
const projection=(m:Mandate)=>digest(JSON.stringify(m));
function database(file:string){
  const {dev,ino}=lstatSync(regular(file),{bigint:true});
  return dev+":"+ino;
}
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
  check(database(file)===transfer.database && head.id===expected.mandate && head.version>transfer.version && head.revision===transfer.revision &&
    head.baseline===transfer.baseline && mandate.owner===expected.owner && mandate.id===expected.mandate &&
    file===join(mandates,head.id+".sqlite"),"Installed mandate changed");
  verifyTransfer(mandate,transfer);
  return {head,mandate};
}

// Use the committed ledger, never the redacted Web projection or an in-memory
// count. A delivery status is a separate observation from a business receipt.
function inspectRunning(expected:QuantEvidence,transfer:Transfer,starting?:HostStop){
  const file=sourceFile();
  const {head,mandate}=transferred(file,expected,transfer);
  const current=quantEvidence(mandate);
  // The runner can save the interrupted scan before ingesting the one
  // reconciled event. During startup only, prove the old prefix independently.
  if(starting && head.version===transfer.version+1)
    check(projection(mandate)===starting.target,"Changed host transfer target");
  const last=expected.notices.at(-1);
  const pending=!!(starting && last && !mandate.views.some(v=>v.executions?.some(e=>e.event===last.id)));
  if(pending)check(equal(current,expected) && expected.delivery.at(-1)?.delivered===0,
    "Unexpected terminal during host startup");
  const {objects,...counts}=pending?receiptProof(mandate,expected.notices.slice(0,-1),expected.delivery.slice(0,-1)):
    installedProof(mandate,expected,current);
  for(const hash of objects)verifyOriginal(hash);
  const reread=readCommittedMandate(file);
  check(equal(reread.head,head) && equal(quantEvidence(reread.mandate),current),"Evidence advanced during verification");
  return {plan:digest(JSON.stringify({head,committed:digest(JSON.stringify(mandate)),current})),
    proof:{...counts,...(starting?{deferred:Number(pending)}:{}),version:head.version,
      remainingProtection:current.inventory.filter(r=>r.order.remainingProtection).length,
      scanAdvanced:Number(mandate.scan?.at)>Number(transfer.scanAt)}};
}
export function inspectInstalled(expected:QuantEvidence,transfer:Transfer){
  return inspectRunning(expected,transfer);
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

// Verify before stopping, again while stopped, and by reopening after save.
// At the later watermark the exact target is the proof. Never merge or replay.
function readTransfer(t:Transfer,base:string,terminal:QuantEvidence,stop:HostStop,fallback:boolean,events:number){
  const file=sourceFile();
  check(file===join(mandates,terminal.mandate+".sqlite") && database(file)===t.database,"Original database changed");
  checkLedger(file);
  legacy(file,t.baseline);
  const {head,mandate}=readCommittedMandate(file);
  const action=transferAction(t.version,base,stop,head.version,projection(mandate),fallback);
  const append=action==="append";
  check(head.id===terminal.mandate && head.revision===t.revision && head.baseline===t.baseline &&
    head.updated===(append?t.updated:stop.updated) && head.cursors===t.cursors &&
    head.works===t.works+(append?0:t.delta.work.length) && head.receipts===t.offset+(append?0:t.receipts.length),
    "Original watermark changed");
  const recovered=append?rebuildDelta(mandate,t.delta):{...mandate,updated:t.updated};
  const target={...recovered,updated:stop.updated};
  check(projection(recovered)===t.projection && projection(target)===stop.target,"Transfer projection mismatch");
  if(append){
    const counts=receiptRecovery(mandate,recovered,terminal.notices);
    check(counts.added===t.receipts.length && counts.added>0 && counts.events===t.delta.events.length &&
      equal(captureDelta(mandate,recovered),t.delta),"Recovery additions changed");
  }
  verifyTransfer(target,t);
  const {objects,...counts}=receiptProof(target,terminal.notices.slice(0,events),terminal.delivery.slice(0,events));
  check(objects.every(hash=>t.objects.includes(hash)) && equal(quantEvidence(target),terminal) &&
    database(file)===t.database,"Original Quant evidence changed");
  const reread=readCommittedMandate(file);
  check(equal(reread.head,head) && projection(reread.mandate)===(append?base:stop.target),
    "Transfer moved during verification");
  const proof={...counts,deferred:terminal.notices.length-events,checked:t.objects.length,diskPending:0};
  return {action,head,proof,plan:digest(JSON.stringify({head,action,stop})),
    append(){
      check(append && process.getuid?.()===0 && sourceFile()===file && database(file)===t.database,
        "Stopped transfer is not armed");
      checkStopped(stop);
      const db=new MandateDatabase(file,t.baseline);
      try{
        const snapshot=db.compatibilitySnapshot();
        check(snapshot.version===head.version && snapshot.sha256===base && equal(quantEvidence(target),terminal),
          "Concurrent change before transfer");
        const write=db.save(target);
        check(write.version===t.version+1 && write.receipts===t.receipts.length && equal(db.persisted(),target),
          "Commit verification failed");
      }finally{db.close();}
    }};
}

// No input file, JSON or operator-supplied delta is accepted by the writer.
// Reopen the private pair and derive the only admissible stop from that record.
export function hostHandoff({id,digest:release}:{id:string;digest:string},failed?:Identity){
  const {manifest,state}=reopen<{source:Source;transfer:Transfer;original:Layout}>(id,release);
  const {source,transfer:t}=manifest,{terminal,stopping,fallback}=state;
  const prior=fallback??manifest.original.processes.host;
  check(terminal && resolved(source,terminal) && state.ready.api && workers.every(w=>state.ready[w]) &&
    !state.launch && !state.starting && !state.ready.host && source.pid===manifest.original.processes.host.pid &&
    !state.web && t.scan && t.delta.work.length===1 && t.receipts.length>0,"Missing original host evidence");
  const context={release,process:prior,source:digest(JSON.stringify(source)),transfer:digest(JSON.stringify(t)),
    terminal:digest(JSON.stringify(terminal))};
  if(!stopping){
    const {mandate}=readCommittedMandate(sourceFile());
    const updated=fallback?mandate.updated:Date.now();
    const target=fallback?mandate:{...rebuildDelta(mandate,t.delta),updated};
    const intent=hostStop(context,Number(process.hrtime.bigint()/1000n),updated,projection(target));
    check(!fallback || intent.target===state.fallbackTarget,"Fallback target changed");
    readTransfer(t,source.committed,terminal,intent,!!fallback,source.quant.notices.length);
    return {intent};
  }
  check((!fallback || stopping.target===state.fallbackTarget) &&
    equal(stopping,hostStop(context,stopping.since,stopping.updated,stopping.target)),"Host stop binding changed");
  if(failed)check(failed.pid==="0" && failed.failedJob && state.hostStart && failed.failedJob===state.hostStart.job &&
    !state.hostStart.process && !state.hostRollback?.job,"Unverified failed host transfer");
  else if(state.hostStart?.job)return {intent:stopping,installed:inspectRunning(terminal,t,stopping)};
  return {intent:stopping,transfer:readTransfer(t,source.committed,terminal,stopping,
    !!fallback || !!state.hostStart,source.quant.notices.length)};
}
function privateDelta(delta:Delta,version:number,plan:string,intent:HostStop){
  check(lstatSync(backups).isDirectory(),"Missing local recovery directory");
  const dir=mkdtempSync(join(backups,"mandate-incident-"));
  check(!(lstatSync(dir).mode&0o077),"Recovery directory is not private");
  const path=join(dir,"delta.json"),body=JSON.stringify({version,plan,intent,observedAt:Date.now(),...delta});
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
  const committed=projection(base),active=projection(live);
  const delta=captureDelta(base,live);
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
    delta,projection:projection(rebuildDelta(base,delta)),database:database(file),
    updated:head.updated,works:head.works,cursors:head.cursors,
    ...(counts.scans?{scan:scanIdentity(live,live.work[base.work.length].id)}:{}),
    receipts:live.receipts.slice(base.receipts.length).map(r=>digest(JSON.stringify(r))),
    objects:allObjects,scanAt:live.scan?.at,version:head.version,revision:head.revision,baseline:head.baseline};
  if(quant.unknown)check(live.views.some(v=>v.work===quant.unknown!.work &&
    v.executions?.some(e=>e.event===quant.unknown!.id && equal(e.result,quant.unknown!.result))),
    "Host missing unresolved event");
  async function verifyLive(){
    const fresh=readCommittedMandate(file);
    check(equal(fresh.head,head) && projection(fresh.mandate)===committed && equal(quantEvidence(base),quant) &&
      projection(await host<Mandate>(head.id))===active && property("MainPID")===pid &&
      property("ActiveState")==="active","Live snapshot changed before stop");
  }
  return {pid,head,committed,active,quant,plan,counts,originals:objects.length,transfer,verifyLive,
    proof:{...proof,deferred:Number(defer),checked:allObjects.length,diskPending},
    verifyCommitted(original:Transfer){
      const state=transferred(file,quant,original);
      check(verifyDisk && !counts.added && equal(live,base) && equal(state.head,head) &&
        head.version===original.version+1 && projection({...base,updated:original.updated})===original.projection &&
        equal(state.mandate,base) && equal(quantEvidence(base),quant),"Further changes after the original transfer");
      const limit=proof.events;
      const checked=receiptProof(base,quant.notices.slice(0,limit),quant.delivery.slice(0,limit));
      for(const hash of checked.objects)verifyOriginal(hash);
      return true;
    },
    async commit(expected:string){
      check(process.getuid?.()===0 && verifyDisk && !allowQueryRepair && !quant.unknown && counts.added>0 &&
        expected===plan,"Recovery is not armed");
      const prior={pid,start:property("ExecMainStartTimestampMonotonic"),invocation:property("InvocationID"),
        boot:readFileSync("/proc/sys/kernel/random/boot_id","utf8").trim()};
      const updated=Date.now();
      const intent=hostStop({release:plan,process:prior,source:committed,transfer:digest(JSON.stringify(transfer)),
        terminal:digest(JSON.stringify(quant))},Number(process.hrtime.bigint()/1000n),updated,
        projection({...rebuildDelta(base,delta),updated}));
      const reopenTransfer=()=>readTransfer(transfer,committed,quant,intent,false,proof.events);
      check(reopenTransfer().action==="append","Original transfer changed");
      privateDelta(delta,head.version,plan,intent);
      await verifyLive();
      check(property("InvocationID")===prior.invocation,"Host invocation changed");
      control("stop");
      const pending=reopenTransfer();
      if(pending.action==="append")pending.append();
      const result=reopenTransfer();
      check(result.action==="committed","Transfer readback failed");
      requireLegacyOutboxSafe();
      checkStopped(intent);
      console.log(JSON.stringify({committed:result.head.version,...counts}));
      control("start");
    }
  };
}
