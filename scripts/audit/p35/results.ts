// Offline re-verification and diagnostics. The completed root is required before reading any outcomes.
import {writeFileSync} from "node:fs";
import {isDeepStrictEqual as same} from "node:util";
import {proofHash} from "../../../server/agency/independence.ts";
import {requireProof as check} from "../p3/native.ts";
import {fixedRoute} from "./fixed-route.ts";
import {context,contextDigest,frame,lock,memory,type Frame} from "./context.ts";
import {advanceTrack,apply,task,type Answer,type Track,type Status} from "./decision.ts";
import {arms,order,path,plan,read,windows,type Arm} from "./partition.ts";
import {comparison,conditions,counts,excursion,reviews,round,summarizeChoice,type Decision} from "./diagnostic.ts";
import {openEvidence,rollup,type RecordRow} from "./receipts.ts";
import {digestFile,requestHash} from "./run.ts";

type Entry=Partial<Record<Arm,Answer>>;
type Event={step:number;origin:"review"|"answer";changes:Status[];why:string|null;version:number|null};
const zip=<T>(fn:(a:Arm)=>T)=>({D0:fn("D0"),D1:fn("D1"),D2:fn("D2")});
const notNull=<T>(v:T|null):v is T=>v!==null;
const sum=(ns:number[])=>ns.reduce((s,x)=>s+x,0);

async function episode(i:number,collector:ReturnType<typeof openEvidence>,records:RecordRow[]){
  const w=windows[i],p=read(path("protocol.json")).contexts[i];
  const {book,b,system}=fixedRoute(),facts=context(book,w.steps[0]),lessons=await memory(book,w.steps[0]);
  check(p.id===w.id&&contextDigest(facts,lessons)===p.hash&&facts.eligible===p.eligible,"episode policy changed");
  let track:Track|undefined;
  const previous:Entry={},choices:Entry[]=[],frames:Frame[]=[],events:Event[]=[],errors:(string|undefined)[]=[];
  for(let j=0;j<=3;j++){
    const f=frame(i,j);
    frames.push(f);
    const update=advanceTrack(track,f);
    track=update.current;
    if(update.states.length)events.push({step:j,origin:"review",changes:update.states,
      why:track?.why??null,version:track?.version??null});
    if(j===3)break;
    const answers:Entry={};
    const inputs=zip(a=>task(a,f,facts,lessons,previous[a],a==="D2"?track:undefined));
    check(same({...inputs.D0,previous:inputs.D1.previous,liveMode:inputs.D1.liveMode},inputs.D1)&&
      same({...inputs.D1,previous:inputs.D2.previous,question:inputs.D2.question,priorSetup:inputs.D2.priorSetup},inputs.D2),
      "different evidence between arms");
    if(j===0&&facts.eligible)check(same(inputs.D0,inputs.D1),"different eligible initial request");
    for(const [k,a] of order(i,j).entries()){
      const index=i*9+j*3+k;
      check(same(plan[index],{id:w.id,at:f.cutoff,arm:a}),"off-schedule answer");
      const input=requestHash(b,system,inputs[a],a);
      const {answer,record}=collector.slot(index,b,input,proofHash(f));
      records.push(record);
      if(!answer)continue;
      previous[a]=answers[a]=answer;
      if(a==="D2"){
        const change=apply(track,answer,f.cutoff);
        track=change.current;
        errors[j]=change.error;
        if(change.states.length)events.push({step:j,origin:"answer",changes:change.states,
          why:change.error??answer.advance!.instruction,version:track?.version??null});
      }
    }
    choices.push(answers);
  }
  const market=frames.map(conditions),closes=market.map(e=>e.close);
  const decisions=zip(a=>choices.map((x,j)=>{
    const choice=x[a];
    return choice?summarizeChoice(choice,a!=="D0"||facts.eligible,frames[j],frames[j+1],choices[j+1]?.[a],
      a==="D2"?errors[j]:undefined):null;
  }));
  const first=market[0],last=market[3],impulses=market.slice(0,3).map(e=>e.impulse).filter(notNull);
  return {id:w.id,at:w.steps[0],eligible:facts.eligible,policy:facts.eligible?"eligible":facts.authorized?"restricted":"disabled",
    knownExample:w.knownExample,regime:first.regime,impulse:impulses[0]??null,market,
    absoluteCloseMoveBps:round(Math.abs(last.close-first.close)*10000/first.close),
    firstIdea:zip(a=>excursion(choices[0][a]?.idea,closes)),decisions,
    comparisons:choices.map((_,j)=>comparison(facts.eligible,decisions.D0[j],decisions.D1[j])),
    events,unsettledAtEnd:track&&["pending","triggered","fill_uncertain","fill_assumed"].includes(track.status)?
      track.status:null};
}
type Episode=Awaited<ReturnType<typeof episode>>;

function byArm(episodes:Episode[],a:Arm){
  const rows=episodes.flatMap(e=>e.decisions[a]).filter(notNull);
  const waits=rows.filter(x=>x.action==="wait");
  const reviewsAt=(steps:number[])=>episodes.flatMap(e=>steps.map(j=>e.decisions[a][j])).filter(notNull);
  const summary=(r:Decision[])=>({decisions:r.length,actions:counts(r.map(x=>x.action)),bias:counts(r.map(x=>x.bias)),
    ideas:counts(r.map(x=>x.idea)),validImmediate:r.filter(x=>x.validImmediate).length});
  const first=episodes.map(x=>x.firstIdea[a]).filter(notNull);
  return {...summary(rows),first:summary(reviewsAt([0])),missing:episodes.length*3-rows.length,
    errors:counts(rows.flatMap(r=>r.errors)),waitReasons:counts(waits.map(x=>x.primary)),
    waitIdeas:counts(waits.map(x=>x.idea)),memory:counts(rows.map(x=>x.memory)),
    instructions:counts(rows.flatMap(r=>r.setup?[r.setup.instruction]:[])),
    followed:reviews(reviewsAt([0,1])),terminal:reviews(reviewsAt([2])),
    firstDirectionalIdeas:first.length,withFavorableClose:first.filter(x=>x.favorable>0).length,
    withAdverseClose:first.filter(x=>x.adverse<0).length};
}
function contrast(episodes:Episode[],firstOnly:boolean){
  const r=episodes.flatMap(e=>firstOnly?e.comparisons.slice(0,1):e.comparisons).filter(notNull);
  return {pairs:r.length,actionDiffers:r.filter(t=>t.actionDiffers).length,biasDiffers:r.filter(t=>t.biasDiffers).length,
    permissionSupport:r.filter(t=>t.permissionSupport).length};
}
function summary(all:Episode[],records:RecordRow[]){
  const compare=(set:Episode[])=>({first:contrast(set,true),all:contrast(set,false)});
  const absolute=all.map(x=>x.absoluteCloseMoveBps).sort((a,b)=>a-b);
  const cost=(rs:RecordRow[])=>rollup(rs.flatMap(r=>r.attempts));
  return {windows:all.length,completeWindows:all.filter(w=>arms.every(a=>w.decisions[a].every(Boolean))).length,
    completeTriples:all.flatMap(w=>[0,1,2].map(j=>arms.every(a=>w.decisions[a][j]))).filter(Boolean).length,
    regimes:counts(all.map(e=>e.regime)),impulses:counts(all.map(e=>e.impulse??"none")),
    absoluteCloseMoveBps:{sorted:absolute,median:round((absolute[5]+absolute[6])/2)},
    comparison:{blocked:compare(all.filter(x=>!x.eligible)),eligible:compare(all.filter(x=>x.eligible))},
    arms:zip(a=>byArm(all,a)),changes:counts(all.flatMap(x=>x.events.flatMap(e=>e.changes))),
    stillOpen:counts(all.flatMap(e=>e.unsettledAtEnd?[e.unsettledAtEnd]:[])),
    bill:{...cost(records),perArm:zip(a=>cost(records.filter(r=>r.arm===a))),
      sharedContextMs:sum(records.map(r=>r.sharedContextMs)),sharedFrameMs:sum(records.map(r=>r.sharedFrameMs))}};
}
export async function makeResults(){
  const collector=openEvidence(),records:RecordRow[]=[],episodes:Episode[]=[];
  for(const i of windows.keys())episodes.push(await episode(i,collector,records));
  const batch=collector.complete();
  check(records.length===108&&episodes.length===12&&batch.requests===sum(records.map(r=>r.attempts.length)),"incomplete");
  return {batch,route:lock.route,report:summary(episodes,records),episodes,records};
}
if(import.meta.main){
  check(process.argv[2]==="--verify-completed","only sealed verification supported");
  const results=await makeResults();
  writeFileSync(path("results.json"),JSON.stringify(results,null,2)+"\n",{flag:"wx",flush:true});
  console.log(results.batch,results.report.bill,digestFile(path("results.json")));
}
