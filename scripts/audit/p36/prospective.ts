/** Fresh development only. Retain the original, registered incident runner byte for byte. */
import {existsSync,readdirSync} from "node:fs";
import {join} from "node:path";
import {execFileSync} from "node:child_process";
import {isDeepStrictEqual as same} from "node:util";
import {ensure,hash,local,read,root,repo,sha,store,privateFolder} from "./site.ts";
import {claim,type Budget} from "./receipt.ts";

export type Arm="v0"|"v2";
export function checkOpen(signal:AbortSignal){
  if(signal.aborted)throw signal.reason;
}

/** No abort of a transport after its exclusive claim. On error drain, then fail the whole pair. */
export async function drainPair<T>(work:(arm:Arm,signal:AbortSignal)=>Promise<T>):Promise<[T,T]>{
  const controller=new AbortController();
  const run=async(arm:Arm)=>{
    try{
      checkOpen(controller.signal);
      return await work(arm,controller.signal);
    }catch(error){
      if(!controller.signal.aborted)controller.abort(error);
      throw error;
    }
  };
  const [a,b]=await Promise.allSettled([run("v0"),run("v2")]);
  checkOpen(controller.signal);
  ensure(a.status==="fulfilled" && b.status==="fulfilled","Unsealed pair");
  return [a.value,b.value];
}

export function claimStatus(dir:string){
  const out={requests:0,confirmed:0,unknown:[] as string[],unverified:[] as string[]};
  if(!existsSync(dir))return out;
  for(const file of readdirSync(dir).filter(f=>f.endsWith(".request")).sort()){
    const prefix=join(dir,file.slice(0,-8)),req=read(prefix+".request");
    ensure(req.hash===hash(req.body),"Claim drift");
    out.requests++;
    if(!existsSync(prefix+".response"))out.unknown.push(req.hash);
    else if(!existsSync(prefix+".summary"))out.unverified.push(req.hash);
    else{
      const summary=read(prefix+".summary"),raw=read(prefix+".response");
      ensure(summary.request===req.hash && summary.receipt===hash(raw.reply) &&
        summary.elapsedMs===raw.elapsed,"Receipt drift");
      out.confirmed++;
    }
  }
  return out;
}

export function calibrate(){
  const names=["learning-1","learning-pair-1-4-v0","learning-pair-1-4-v2","learning-pair-1-5-v0","learning-pair-1-5-v2"];
  let peak15=0,peak60=0,peakTokens=0,confirmed=0;
  for(const name of names){
    const dir=join(local,name);
    const ticks:number[]=[];
    for(const f of readdirSync(dir).filter(x=>x.endsWith(".summary"))){
      const req=read(join(dir,f.replace(/summary$/,"request"))),res=read(join(dir,f));
      const m=JSON.parse(req.body.messages[1].content);
      if(m.stage!=="development_trade")continue;
      ensure(hash(req.body)===res.request && req.hash===res.request && !res.error,"Unverified cost sample");
      ticks.push(m.observedAt/60);
      peakTokens=Math.max(peakTokens,res.usage.input+res.usage.output);
      confirmed++;
    }
    const peak=(width:number)=>Math.max(...ticks.map(t=>ticks.filter(u=>t<=u && u<t+width).length));
    peak15=Math.max(peak15,peak(15));peak60=Math.max(peak60,peak(60));
  }
  const calls=Math.max(peak15*12,peak60*3);
  const trade:Budget={calls,tokens:calls*Math.ceil(peakTokens/2000)*2000+220000,output:4400,timeoutMs:180000};
  const review:Budget={...trade,calls:6,tokens:220000};
  return {confirmed,peak15,peak60,peakTokens,trade,review};
}

export function manifest(names:string[]){
  return Object.fromEntries(names.map(file=>[file,sha(join(root,file))]));
}
export function committed(path:string){
  const git=(...args:string[])=>execFileSync("git",args,{cwd:repo,stdio:["ignore","pipe","pipe"]});
  ensure(hash(git("show","origin/main:scripts/audit/p36/"+path))===sha(join(root,path)),"Unpublished registration");
}
export function registration(name:string,plan:{files:Record<string,string>},register:boolean){
  const path=join(root,name+".json");
  if(register){
    ensure(!existsSync(path),"Already registered");
    store(path,{registered:new Date().toISOString(),plan});
    return;
  }
  ensure(same(read(path).plan,JSON.parse(JSON.stringify(plan))),"Registration drift");
  committed(name+".json");
  for(const [file,value] of Object.entries(plan.files))ensure(value===sha(join(root,file)),"Source drift");
}

/** One invocation, including a failed invocation. Never re-enter after interruption. */
export async function once(name:string,arms:string[],run:()=>Promise<void>){
  const dir=privateFolder(name+"-session");
  ensure(arms.every(n=>claimStatus(join(local,n)).requests===0),"Existing attempt");
  claim(join(dir,"started.json"),{at:new Date().toISOString()});
  try{
    await run();
  }catch(error){
    store(join(dir,"stopped.json"),{at:new Date().toISOString(),error:hash(String(error)),
      arms:arms.map(n=>claimStatus(join(local,n)))});
    throw error;
  }
  store(join(dir,"finished.json"),{at:new Date().toISOString()});
}
