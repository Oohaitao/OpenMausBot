/** A specific, already observed pair. Rebuild both live inputs and the resulting alert times.
 * No prompt, publication, or trading path. The example cannot count as an independent sample. */
import {join} from "node:path";
import {isDeepStrictEqual as same} from "node:util";
import {readdirSync} from "node:fs";
import {ensure,hash,read,repo,store} from "../p36/site.ts";
import {root,start} from "./entry.ts";
import {clock} from "./clock.ts";
import {audit,verifyStep} from "./check-receipts.ts";
import {check,practicePacket,spans,grid,prefix} from "./practice.ts";
import {trainingProof,lessonText} from "../../../server/agency/training-experience.ts";
import {data} from "./memory.ts";

const h=clock("practice_host.py"),range=spans(grid.days[0]!)[0]!;
const base=(round:number)=>join(repo,".git/p37",prefix(start,round));
const primary=read(join(base(1),"sealed.json")),review=read(join(base(1),"review.json"));
const lesson=read(join(base(1),"lesson.json"));
const proof=trainingProof(data,lesson.source);
ensure(proof && proof.day===start && proof.round===1 && proof.original===review.projection.original &&
  proof.response===review.response && proof.version===lesson.version && proof.version===hash(lessonText(review.projection.method)) &&
  proof.at<=lesson.confirmedAt && read(join(base(1),"closed.json")).review===hash(review),
  "No confirmed daily source");
const comparison=[],packets=[],evidence=audit();
try{
  const plan=await check(h);
  for(const [round,decision] of [[1,39],[2,41]] as const){
    let p=await h.open(range,round===2);
    const prior=round===1?[]:[lesson];
    for(let i=0;i<(round===1?primary.count:decision);i++){
      const name=prefix(start,round)+"-d"+i,dir=base(round)+"-d"+i;
      const d=read(join(dir,"decision.json"));
      if(i+1===decision){
        const {record,next}=await verifyStep(h,plan,p,name,round,prior,evidence,practicePacket);
        const path=dir+"-"+d.attempt;
        const first=read(join(path,"call-0.request")),packet=JSON.parse(first.body.messages[1].content);
        ensure(p.now===start+346*60 && p.event?.kind==="condition" && record.decision.action==="wait" &&
          !packet.replay.position && !packet.replay.pending && !packet.record && !packet.memory &&
          !packet.liveMode.enabled && packet.liveMode.authority==="none" && packet.observedAt===p.now &&
          record.decision.next.at==="2026-12-02T06:15:00Z" && next.event?.kind==="condition",
          "Different evidence point");
        packets.push(packet);
        const triggers=record.decision.next.any.map((row:{field:string;op:string})=>[row.field,row.op]);
        const following=read(join(base(round)+"-d"+(i+1),"decision.json"));
        ensure(following.input===hash(next) && following.result.trigger.at===next.now &&
          next.now===start+(round===1?348:352)*60 && following.result.decision.action==="wait",
          "No follow-through");
        const searches=readdirSync(path).filter(f=>f.includes("-tool-")).map(f=>read(join(path,f)))
          .filter(x=>x.job.kind==="memory_search");
        const use=record.decision.uses?.find((u:{use:string})=>u.use==="adopt");
        if(round===1)ensure(!Object.keys(d.data.consulted).length && triggers.some(([field]:string[])=>field==="delta"),
          "Unexpected prior memory");
        else ensure(first.started>=lesson.confirmedAt && use && d.data.consulted[use.ref]===proof.version &&
          /without/i.test(use.reason) && searches.some(s=>s.result.some((v:{ref:string;text:string})=>
            v.ref===use.ref && hash(v.text)===proof.version)) &&
          !triggers.some(([field]:string[])=>field==="delta"),"No confirmed use");
        comparison.push({round,decision,at:p.now,request:first.request,market:hash(packet.market),
          searches:searches.map(s=>hash(s.job.query)),adoption:use?hash(use.reason):null,action:"wait",
          triggers,nextAt:next.now,receipt:record.receipt,following:following.data.receipt,followingAction:"wait"});
        p=next;
      }else{
        const out=await h.answer(p,d.data);
        ensure(same(out.result,d.result),"Unexpected path");
        p=out.point;
      }
    }
    if(round===1)ensure((await h.finish(p)).final===primary.end[0],"Invalid primary close");
  }
  const [a,b]=packets;
  ensure(same(a.market,b.market) && same(a.capital,b.capital) && a.replay.equity!==b.replay.equity,
    "Changed common facts or account comparison");
  store(join(root,"days","2026-12-02-use.json"),{scope:"Same cutoff and market, both flat. Earlier trading paths and virtual equity differ. No exclusive causation or return claim.",
    original:proof.original,review:proof.response,privateReceipt:hash(lesson),version:proof.version,
    previousRefs:review.report.experience.refs,comparison});
  console.log("Verified timestamps, closed source, retrieval, revised wait and next actual decision");
}finally{await h.close();}
