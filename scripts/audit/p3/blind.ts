// Run one published phase. Tickets are written before each outbound request.
// A completed or interrupted ticket is never overwritten or silently replayed.
import { performance } from "node:perf_hooks";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { recordedInvestment } from "../../../server/testing/investment-experience.ts";
import { binding, nativeTurn, requireProof } from "./native.ts";
import { experience, method, market } from "./evidence.ts";
import { file, git, name, sha, suite, type Registration } from "./register.ts";
import { initial, review, initialTask, reviewTask, instructions, schema, sequence, policy,
  type Initial, type Phase, type Review } from "./protocol.ts";

export const proofDir=(id:string)=>{name(id);return join(process.cwd(),".git","p3-evidence",id);};
export const saved=(p:string)=>JSON.parse(readFileSync(p,"utf8"));
function append(path:string,value:unknown){
  writeFileSync(path,JSON.stringify(value)+"\n",{flag:"wx",mode:0o600,flush:true});
}
type Ticket=Omit<Awaited<ReturnType<typeof nativeTurn>>,"text">&{invalid:boolean};
export type Run={
  id:string;index:number;phase:Phase;arm:"control"|"learned";window:string;repeat:number;start:number;end:number;
  cutoff:number;data:string;minutes:number;registration:string;readMs:number;memoryMs:number;programMs:number;
  memory:number;program:number;extraReads:number;duplicateReads:number;corrections:number;retries:number;
  failures:number;attempts:Ticket[];answer?:Initial|Review;failure?:string;
};
export const record=(root:string,phase:Phase,i:number)=>join(root,phase+"-"+i+".json");
export function seal(reg:Registration,phase:Phase){
  const root=proofDir(reg.id);
  return {round:reg.id,phase,registration:sha(readFileSync(name(reg.id))),hashes:reg.order.map((_,i)=>
    sha(readFileSync(record(root,phase,i))))};
}

function verifiedProtocol(id:string,phase:Phase){
  const reg=saved(name(id)) as Registration;
  const root=proofDir(id),commit=git("rev-parse","HEAD");
  requireProof(!git("status","--porcelain") && git("ls-remote","origin","refs/heads/main").split(/\s/)[0]===commit,
    "registration must be published");
  const path=relative(process.cwd(),name(id));
  const original=git("log","--diff-filter=A","--format=%H","--",path);
  requireProof(/^[a-f0-9]{40}$/.test(original) && git("show",original+":"+path)===readFileSync(name(id),"utf8").trim() &&
    git("show",original+":docs/NORTH_STAR_EXECUTION_PLAN_V3.md").includes("| ☑ | P3-02 |") &&
    git("show",original+":docs/NORTH_STAR_EXECUTION_STATE.md").includes(sha(readFileSync(name(id)))) &&
    git("show","HEAD:docs/NORTH_STAR_EXECUTION_PLAN_V3.md").includes("| ☐ | P3-03 |") &&
    same(suite(),reg.suite) && reg.id===id && same(policy,reg.policy) && same(sequence(reg.windows),reg.order),
    "changed or unregistered experiment");
  const anchor=Number(git("show","-s","--format=%ct",original))*1000;
  requireProof(Date.parse(reg.registered)<anchor+1000 && anchor<Date.now(),"registration time");
  if(phase==="initial"){
    mkdirSync(root,{mode:0o700});
    append(join(root,"published.json"),{commit:original,anchor,checked:Date.now(),registration:sha(readFileSync(name(id)))});
  }else{
    const local=seal(reg,"initial");
    const published=JSON.parse(git("show","HEAD:scripts/audit/p3/"+id+"-initial.json"));
    requireProof(same(published,local) && saved(join(root,"published.json")).commit===original &&
      !existsSync(record(root,"review",0)),"unsealed initial responses or duplicate review");
    append(join(root,"revealed.json"),{checked:Date.now(),commit,seal:local});
  }
  return {reg,root};
}

async function run(reg:Registration,phase:Phase,index:number,root:string){
  const {window,arm,repeat}=reg.order[index],spec=reg.windows.find(w=>w.window===window)!;
  const cutoff=phase==="initial"?spec.cutoff:spec.reviewCutoff;
  const path=record(root,phase,index);
  const initialResult=phase==="review"?saved(record(root,"initial",index)) as Run:undefined;
  const start=Date.now(),run:Run={id:reg.id,index,phase,window,arm,repeat,start,end:0,cutoff,data:"",minutes:0,
    registration:sha(readFileSync(name(reg.id))),readMs:0,memoryMs:0,programMs:0,memory:0,program:0,extraReads:0,
    duplicateReads:0,corrections:0,retries:0,failures:0,attempts:[]};
  const ledger=file(),book=recordedInvestment(ledger),b=binding(ledger,book.source);
  requireProof(same(b.route,reg.route),"model route changed");
  if(initialResult)requireProof(initialResult.arm===arm && initialResult.window===window &&
    initialResult.repeat===repeat && initialResult.index===index && !!initialResult.answer,"unbound review");
  const readAt=Date.now();
  const slice=phase==="initial"?market(spec.start,spec.close,cutoff,policy.width)
    :market(spec.close,spec.reveal,cutoff,policy.width);
  run.readMs=Date.now()-readAt;run.data=slice.digest;run.minutes=slice.minutes;
  let lesson:string|undefined,extra:"request_means"|"request_bars"|undefined;
  if(phase==="initial" && arm==="learned"){
    const t=Date.now();
    lesson=await experience(book,cutoff);
    run.memory=1;run.memoryMs=Date.now()-t;
    const now=Date.now();
    requireProof(method(book,cutoff)===reg.codeHash,"wrong method");
    run.programMs=Date.now()-now;run.program=1;
  }
  const build=()=>{
    const t=performance.now();
    const value=initialResult?reviewTask(initialResult.answer as Initial,slice.bars[0],cutoff):
      initialTask(slice.bars,cutoff,lesson,extra);
    if(lesson)run.programMs+=performance.now()-t;
    return value;
  };
  let task=build();
  const question=schema(phase);
  while(true){
    const key=path+"."+run.attempts.length;
    const {text,...out}=await nativeTurn(b,instructions,task,question,meta=>append(key+".request",meta));
    const ticket:Ticket={...out,invalid:false};run.attempts.push(ticket);
    if(out.error || out.turns!==1 || !out.init || !out.receipt || !out.session || out.selected!==b.route.model ||
      !out.usage || out.usageScope!=="provider_reported_request" || out.actualModel!=null && out.actualModel!==b.route.model){
      ticket.invalid=true;run.failures++;append(key+".result",ticket);
      if(out.error==="professional_native_execution_failed" && out.usage && !run.retries && !run.corrections){
        run.retries++;continue;
      }
      run.failure=out.error??"unbound response";break;
    }
    try{
      const obj=JSON.parse(text);
      if(phase==="initial"){
        const answer=initial.parse(obj),choice=answer.use;
        if(choice==="request_means" || choice==="request_bars"){
          requireProof(!extra && answer.lastFive.length===0,"read budget");
          extra=choice;run.extraReads++;
          if(choice==="request_bars" && arm==="control")run.duplicateReads++;
          const now=Date.now();task=build();if(!lesson)run.readMs+=Date.now()-now;
          append(key+".result",{...ticket,choice,body:text});continue;
        }
        requireProof(answer.lastFive.length===5 && (choice==="bars" && (arm==="control" || extra==="request_bars") ||
          choice==="rolling" && arm==="learned"),"invalid evidence selection");
        run.answer=answer;
      }else run.answer=review.parse(obj);
    }catch{
      ticket.invalid=true;run.failures++;
      if(run.retries+run.corrections<policy.maxRetryPerPhase){
        run.corrections++;append(key+".result",ticket);continue;
      }
      run.failure="invalid response shape";
    }
    append(key+".result",{...ticket,...(ticket.invalid?{}:{body:text})});break;
  }
  run.end=Date.now();append(path,run);
  console.log(phase,index+1,"of",reg.order.length,run.failure??"sealed","attempts",run.attempts.length);
  requireProof(!run.failure,"stopped at failed ticket; retain full batch");
}
if(import.meta.main){
  const [id,phase]=process.argv.slice(2);
  requireProof(phase==="initial" || phase==="review","choose a phase");
  const {reg,root}=verifiedProtocol(id,phase);
  for(let i=0;i<reg.order.length;i++)await run(reg,phase,i,root);
  const proof=seal(reg,phase);
  append(join(root,phase+"-seal.json"),proof);
  console.log(phase,"sealed",proof.hashes.length);
}
