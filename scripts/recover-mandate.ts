// One-shot Home-Intel recovery. Default: inspect only. Never import an
// operator-supplied mandate, execute work or acknowledge a notification.
import { execFileSync } from "node:child_process";
import { closeSync, fsyncSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import type { Mandate } from "../shared/agency.ts";
import type { Notice } from "../server/agency/delivery-proof.ts";
import { digest, MandateDatabase, readCommittedMandate } from "../server/agency/mandate-db.ts";
import { receiptRecovery } from "../server/agency/receipt-recovery.ts";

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
function quantEvidence(m:Mandate){
  const db=new DatabaseSync(regular(investment),{readOnly:true});
  try{
    db.exec("PRAGMA query_only=ON; BEGIN");
    check(db.prepare("PRAGMA quick_check").get()?.quick_check==="ok","Quant ledger integrity failure");
    const pool=m.revisions.at(-1)?.profile.market?.pool;
    check(m.owner && pool,"Missing account binding");
    const grants=db.prepare("SELECT enabled, revision FROM grants WHERE owner=? AND pool=?").all(m.owner,pool);
    check(grants.length===1 && grants[0].enabled===0,"Live trading must already be disabled");
    check(!db.prepare("SELECT 1 FROM intents WHERE owner=? AND result IS NULL LIMIT 1").get(m.owner),
      "Pending Quant intent");
    check(!db.prepare("SELECT 1 FROM orders WHERE owner=? AND state IN ('RESERVED','UNKNOWN','UNPROTECTED','PROTECTION_UNKNOWN') LIMIT 1").get(m.owner),
      "Unresolved order or protection");
    const rows=db.prepare("SELECT id,pool,work,mandate,at,body FROM notices WHERE owner=? AND mandate=? ORDER BY id").all(m.owner,m.id);
    const notices=rows.map(({body,...row})=>({...row,result:JSON.parse(String(body))})) as Notice[];
    return {notices,revision:grants[0].revision};
  }finally{db.close();}
}
async function host<T>(path:string):Promise<T>{
  const res=await fetch("http://127.0.0.1:8799/api/agency/mandates/"+path,
    {signal:AbortSignal.timeout(15000),redirect:"error",cache:"no-store"});
  check(res.ok,"Host read failed");
  return await res.json() as T;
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
async function main(){
  const args=process.argv.slice(2),apply=args[0]==="--recover";
  check(!args.length || args.length===1 && args[0]==="--check" ||
    apply && args.length===2 && /^[a-f0-9]{64}$/.test(args[1]),"Use --check or --recover <plan digest>");
  if(apply)check(process.getuid?.()===0,"Use the authenticated system administrator console");
  const pid=property("MainPID");
  check(Number(pid)>0 && property("ActiveState")==="active","Expected an active host");
  const file=sourceFile();
  checkLedger(file);
  const {head,mandate:base}=readCommittedMandate(file);
  check(file===join(mandates,head.id+".sqlite"),"Mandate filename mismatch");
  legacy(file,head.baseline);
  const live=await host<Mandate>(head.id);
  const quant=quantEvidence(base);
  const {objects,...counts}=receiptRecovery(base,live,quant.notices);
  const committed=digest(JSON.stringify(base)),active=digest(JSON.stringify(live));
  const plan=digest(JSON.stringify({pid,head,committed,active,quant:digest(JSON.stringify(quant))}));
  for(const hash of objects){
    const value=await host<unknown>(head.id+"/artifacts/"+hash);
    check(digest(JSON.stringify(value))===hash,"Host artifact mismatch");
    if(apply)check(digest(readFileSync(regular(join(mandates,"objects",hash)),"utf8"))===hash,"On-disk artifact mismatch");
  }
  console.log(JSON.stringify({mode:apply?"recover":"check",version:head.version,...counts,originals:objects.length,plan}));
  if(!apply || !counts.added)return;
  check(args[1]===plan,"Plan changed. Run the check again");
  check(property("MainPID")===pid && digest(JSON.stringify(await host<Mandate>(head.id)))===active,
    "Live snapshot changed");
  privateDelta(base,live,head.version,plan);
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
    console.log(JSON.stringify({committed:result.head.version,...counts}));
  }finally{
    control("start");
  }
}
main().catch(e=>{
  console.error(e instanceof Error && /^[A-Za-z .:-]+$/.test(e.message)?e.message:"Recovery halted. Check service state and retained evidence.");
  process.exitCode=1;
});
