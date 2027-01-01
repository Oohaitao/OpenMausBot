// Keep recorded choices, later operations and the blind experiment in separate populations.
import {readdirSync,writeFileSync} from "node:fs";
import {proofHash} from "../../../server/agency/independence.ts";
import {requireProof as check} from "../p3/native.ts";
import {archive,horizon,path,privateRoot,read} from "./partition.ts";
import {fixedRoute} from "./fixed-route.ts";
import {lock} from "./context.ts";
import {counts} from "./diagnostic.ts";
import {trial} from "./run.ts";

function reason(raw:unknown){
  if(!raw||typeof raw!=="object"||!("eligible" in raw))return "unrecorded";
  if(raw.eligible===true)return "eligible";
  const why="reason" in raw?raw.reason:null;
  if(why==="research only"||why==="仅供研究")return "research";
  if(why==="live disabled"||why==="本人未开启实盘")return "disabled";
  if(why==="owner observation restriction"||why==="本人委托限制为观察")return "restricted";
  if(why==="one-off observation"||why==="单次提问或观察")return "oneOff";
  if(why==="historical replay"||why==="历史复看")return "revisit";
  if(why==="cash scenario"||why==="现金情景")return "scenario";
  return raw.eligible===false?"otherBlocked":"unknown";
}
export function history(){
  const end=read(archive(trial+"-completed.json")),start=read(archive(trial+"-start.json"));
  const {book,b}=fixedRoute(),m=book.m;
  const until=end.at,from=start.checked;
  check(typeof until==="number"&&until<=Date.now()&&end.root===read(path("results.json")).batch.finish.root,"not sealed");
  const tickets=readdirSync(privateRoot).filter(n=>n.startsWith(trial+"-")&&n.endsWith(".request")).map(n=>read(archive(n)));
  const hashes=new Set(tickets.flatMap(x=>[x.request,x.id]));
  const receipts=m.receipts.filter(r=>r.at>=from&&r.at<=until);
  const work=m.work.filter(w=>w.at>=from&&w.at<=until);
  const collisions=m.receipts.filter(r=>[r.id,r.request,r.work,r.input,r.result].some(x=>x&&hashes.has(x)));
  check(collisions.length===0&&tickets.length===read(path("results.json")).batch.requests,"trial keys intersect business");
  const rows=m.views.flatMap((view,i)=>{
    if(view.at>until)return [];
    const receipts=book.rows(m.work.find(w=>w.id===view.work)!);
    const hasRestricted=!!view.withdrawn||receipts.some(r=>r.recallSuppressed);
    let scope=hasRestricted?"restrictedOriginal":"unverified";
    let matched=false;
    if(!hasRestricted){
      try{
        const d=book.decision(i+1);
        if(d.view.id===view.id&&d.calls.every(r=>r.at<=view.at)){
          scope=reason(d.last.liveMode);
          matched=true;
        }
      }catch{ /* No reconstructed authority or missing answer is counted as verified. */ }
    }
    return [{seq:i+1,at:view.at,choice:hasRestricted?"excluded":view.action,scope,matched}];
  });
  type Rows=typeof rows;
  const summarize=(data:Rows)=>({views:data.length,from:data[0]?.at??null,to:data.at(-1)?.at??null,
    matchingAnswers:data.filter(x=>x.matched).length,choices:counts(data.map(x=>x.choice)),
    byMode:counts(data.map(x=>x.scope+"/"+x.choice)),signature:proofHash(data)});
  const old=rows.filter(r=>r.at<horizon*1000);
  check(old.length===lock.book.judgments,"changed history");
  const recent=old.filter(r=>r.at>=Date.parse("2026-12-30T00:00:00Z"));
  const changes=rows.filter(r=>r.at>=horizon*1000);
  return {beforeUTC:new Date(horizon*1000).toISOString(),population:summarize(old),dec30And31BeforeCut:summarize(recent),
    afterInventoryToBatchEnd:summarize(changes),last:rows.at(-1),since:from,until,
    technical:{sameRoute:proofHash(b.route)===proofHash(lock.route),testRequests:tickets.length,collisionCount:collisions.length,
      receipts:receipts.length,kinds:counts(receipts.map(x=>x.kind)),models:counts(receipts.filter(r=>r.kind==="model").map(r=>r.status)),
      ownerInputs:receipts.filter(x=>x.kind==="input").length,requestedResumes:receipts.filter(x=>x.action==="本人要求续做").length,
      manualWork:work.filter(w=>w.ownerAuthored||w.manualRetry).length,
      corrections:m.views.flatMap(v=>v.corrections??[]).filter(c=>c.at*1000>=from&&c.at*1000<=until).length,
      revisions:m.revisions.filter(r=>r.at>=from&&r.at<=until).length,work:work.length,
      officialDrills:m.drills?.filter(x=>x.createdAt>=from&&x.createdAt<=until).length??0,
      liveDispatch:receipts.filter(r=>r.action==="实盘派单").length,
      sent:receipts.filter(r=>r.kind==="message"&&r.status==="sent").length}};
}
if(import.meta.main){
  check(process.argv[2]==="--after-seal","after batch only");
  const snapshot=history();
  writeFileSync(path("history.json"),JSON.stringify(snapshot,null,2)+"\n",{flag:"wx",flush:true});
  console.log(JSON.stringify(snapshot));
}
