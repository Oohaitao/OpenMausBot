// Fixed release inputs only. A supplied recovery ID is never a path.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { baseline, requireCheck, reservation, steps, type Files, type Layout, type ResumeState, type Step } from "./north-star-state.ts";

export const root="/agent/OpenMausBot",host=join(root,"native/release"),quant="/opt/openmausbot/quant";
const modules=["investment/api.py","investment/authorization.py","investment/execution.py","investment/live_ledger.py",
  "investment/facts.py","investment/program.py","investment/risk.py","services/service_health.py","services/news_collection.py","news_worker.py",
  "services/canonical_market/repository.py","services/canonical_market/ingestion.py","services/canonical_market/binance_archive.py",
  "services/factor_market_evidence.py",
  "services/factor_materialization.py","factor_worker.py","services/signal_rules.py","services/market_context.py"].sort();
const marker=(step:Step)=>step==="host"?".deployed-git-sha":".deployed-"+step+"-git-sha";
const onHost=(step:Step)=>step==="host" || step==="web";
export const hash=(value:string|Buffer)=>createHash("sha256").update(value).digest("hex");
export const sha=/^[a-f0-9]{40}$/;
export const checksum=/^[a-f0-9]{64}$/;
const stamp=".north-star-build.json";

function directory(path:string){
  requireCheck(realpathSync(path)===path && lstatSync(path).isDirectory(),"Invalid directory");
  return path;
}
function bytes(path:string,privateRecord=false){
  directory(dirname(path));
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=fstatSync(fd);
    requireCheck(stat.isFile() && stat.nlink===1 && stat.size<=64*1024*1024,"Invalid release file");
    if(privateRecord)requireCheck(stat.uid===0 && !(stat.mode&0o077),"Insecure recovery record");
    const data=readFileSync(fd),after=fstatSync(fd);
    requireCheck(stat.size===data.length && stat.ctimeMs===after.ctimeMs && stat.mtimeMs===after.mtimeMs,
      "Release source changed");
    return data;
  }finally{closeSync(fd);}
}
function tree(path:string,prefix="",files=new Map<string,Buffer>()){
  for(const name of readdirSync(directory(path)).sort()){
    const item=join(path,name),key=prefix+name;
    if(lstatSync(item).isDirectory())tree(item,key+"/",files);
    else files.set(key,bytes(item));
  }
  return files;
}
const pythonFiles=(folder:string)=>new Map(modules.map(name=>[name,bytes(join(folder,name))]));
const fingerprint=(files:Map<string,Buffer>)=>hash(JSON.stringify([...files].map(([name,data])=>[name,hash(data)])));
function version(path:string){
  const data=bytes(path),value=data.toString().trim();
  requireCheck(sha.test(value) && (data.equals(Buffer.from(value)) || data.equals(Buffer.from(value+"\n"))),"Invalid release marker");
  return value;
}
function save(path:string,body:Buffer){
  const fd=openSync(path,"wx",0o600);
  try{writeFileSync(fd,body);fsyncSync(fd);}finally{closeSync(fd);}
  requireCheck(bytes(path).equals(body),"Staged file mismatch");
}
function syncDir(path:string){
  const fd=openSync(directory(path),"r");
  try{fsyncSync(fd);}finally{closeSync(fd);}
}
function stageTree(folder:string,files:Map<string,Buffer>){
  mkdirSync(folder,{mode:0o700});
  const folders=new Set<string>([folder]);
  for(const [name,body] of files){
    const path=join(folder,name);
    mkdirSync(dirname(path),{mode:0o700,recursive:true});
    for(let dir=dirname(path);dir!==folder;dir=dirname(dir))folders.add(dir);
    save(path,body);
  }
  for(const dir of [...folders].sort((a,b)=>b.length-a.length))syncDir(dir);
  requireCheck(fingerprint(tree(folder))===fingerprint(files),"Staged directory mismatch");
}

function git(...args:string[]){
  return execFileSync("/usr/bin/git",["-c","core.filemode=false","-c","core.fsmonitor=false","-c","core.hooksPath=/dev/null",
    "--no-optional-locks",...args],{cwd:root,encoding:"utf8",stdio:["ignore","pipe","pipe"],timeout:45000}).trim();
}
export function checkSource(target:string){
  requireCheck(sha.test(target) && git("rev-parse","HEAD")===target && git("branch","--show-current")==="main" &&
    !git("status","--porcelain","--untracked-files=all"),"Build requires clean local main at the selected SHA");
  const paths=git("diff","--no-ext-diff","--no-renames","--name-only",baseline,target,"--","quant").split("\n")
    .filter(path=>!/^quant\/(tests|scripts)\//.test(path)).map(path=>path.slice(6)).sort();
  requireCheck(same(paths,modules),"Quant runtime module list needs review");
}
export function releaseBuild(target:string,build=false){
  checkSource(target);
  if(build){
    const exec=(file:string,args:string[])=>execFileSync(file,args,{cwd:root,stdio:"inherit",timeout:600000});
    exec("/usr/local/bin/pnpm",["build:server"]);
    exec(join(root,"node_modules/.bin/vite"),["build"]);
    checkSource(target);
  }
  const python=pythonFiles(join(root,"quant")),bundle=tree(join(root,"dist-server")),web=tree(join(root,"dist"));
  const receipt=bundle.get(stamp);
  bundle.delete(stamp);
  requireCheck(bundle.has("server-launcher.js") && bundle.get("index.js")?.includes("live-reconcile") &&
    web.has("index.html") && [...web].some(([k,b])=>k.startsWith("assets/TradeShell-") && k.endsWith(".js") && b.includes("/timeline")) &&
    python.get("investment/execution.py")?.includes("/papi/v1/um/algo/algoOrder"),"Build incomplete");
  const files={python:fingerprint(python),host:fingerprint(bundle),web:fingerprint(web)};
  const body=Buffer.from(JSON.stringify({target,files}));
  if(build){
    save(join(root,"dist-server",stamp),body);
    syncDir(join(root,"dist-server"));
  }else requireCheck(receipt?.equals(body),"Missing or stale build evidence. Run --build SHA first");
  return {files,python,bundle,web};
}

export function installation():Omit<Layout,"processes">{
  const markers=Object.fromEntries(steps.map(key=>{
    const file=join(onHost(key)?host:quant,marker(key));
    return [key,lstatSync(file,{throwIfNoEntry:false})?version(file):null];
  })) as Layout["markers"];
  return {markers,shared:version(join(quant,marker("host"))),files:{
    python:fingerprint(pythonFiles(quant)),host:fingerprint(tree(join(host,"dist-server"))),
    web:fingerprint(tree(join(host,"dist")))}};
}

type Pair={h:string;q:string};
function secure(dir:string){
  const stat=lstatSync(directory(dir));
  requireCheck(stat.uid===0 && !(stat.mode&0o077),"Retained directory must be private");
  return [stat.dev,stat.ino];
}
function pair(id:string){
  requireCheck(/^[0-9a-f]{32}$/.test(id) && process.getuid?.()===0,"Authenticated recovery identity required");
  const name=".north-star-"+id;
  return {h:join(host,name),q:join(quant,name)};
}
const identity=({h,q}:Pair)=>[secure(h),secure(q)];
export function unused(plan:string){
  const name=".north-star-"+reservation(plan);
  requireCheck([host,quant].every(base=>!lstatSync(join(base,name),{throwIfNoEntry:false})),
    "Initial plan already consumed. Use the original retained ID and digest with --resume");
}
export function retain<T>(manifest:T,build:ReturnType<typeof releaseBuild>,target:string,state:ResumeState,plan:string){
  unused(plan);
  const id=reservation(plan),folders=pair(id),{h,q}=folders;
  for(const path of [h,q]){
    directory(dirname(path));
    mkdirSync(path,{mode:0o700});
    secure(path);
    syncDir(dirname(path));
    mkdirSync(join(path,"prior"),{mode:0o700});
  }
  stageTree(join(q,"next"),build.python);
  mkdirSync(join(h,"next"),{mode:0o700});
  stageTree(join(h,"next","dist-server"),build.bundle);
  stageTree(join(h,"next","dist"),build.web);
  for(const step of steps)save(join(onHost(step)?h:q,"next",marker(step)),Buffer.from(target+"\n"));
  const data=Buffer.from(JSON.stringify({id,folders:identity(folders),manifest}));
  const digest=hash(data);
  save(join(h,"manifest.json"),data);
  save(join(q,"pair"),Buffer.from(digest));
  for(const path of [h,q]){syncDir(join(path,"next"));syncDir(path);}
  checkpoint(folders,digest,state);
  return {id,digest};
}
export function checkpoint(folders:Pair,digest:string,state:ResumeState){
  identity(folders);
  const name=join(folders.h,"progress.json");
  const tmp=name+"."+randomBytes(8).toString("hex");
  const data=Buffer.from(JSON.stringify({digest,state}));
  save(tmp,data);
  renameSync(tmp,name);
  syncDir(folders.h);
  requireCheck(bytes(name,true).equals(data),"Progress was not retained");
}
export function reopen<T>(id:string,digest:string){
  const folders=pair(id),key=identity(folders);
  const raw=bytes(join(folders.h,"manifest.json"),true);
  requireCheck(checksum.test(digest) && hash(raw)===digest && bytes(join(folders.q,"pair"),true).equals(Buffer.from(digest)),
    "Unknown retained evidence");
  const record=JSON.parse(raw.toString()) as {id:string;folders:number[][];manifest:T};
  const progress=JSON.parse(bytes(join(folders.h,"progress.json"),true).toString()) as {digest:string;state:ResumeState};
  requireCheck(record.id===id && same(key,record.folders) && progress.digest===digest,"Retained release identity changed");
  return {folders,manifest:record.manifest,state:progress.state};
}
export function retainedFiles(folders:Pair,target:string,original:Layout,state:ResumeState):Files{
  identity(folders);
  for(const step of steps){
    const done=step==="web"?state.web:!!state.ready[step];
    const file=join(onHost(step)?folders.h:folders.q,done?"prior":"next",marker(step));
    const wanted=done?original.markers[step]:target;
    requireCheck(wanted===null?!lstatSync(file,{throwIfNoEntry:false}):version(file)===wanted,"Retained marker changed");
  }
  return {python:fingerprint(pythonFiles(join(folders.q,state.ready.api?"prior":"next"))),
    host:fingerprint(tree(join(folders.h,state.ready.host?"prior":"next","dist-server"))),
    web:fingerprint(tree(join(folders.h,state.web?"prior":"next","dist")))};
}

// Rename only the fixed files for a single step. A rollback puts the new
// files back in their original staging slots for a verified later attempt.
export function replace(folders:Pair,step:Step,original:Layout){
  identity(folders);
  const base=onHost(step)?host:quant,stage=onHost(step)?folders.h:folders.q;
  const changed:{from:string;to:string;backup?:string}[]=[];
  function restore(){
    for(const {from,to,backup} of changed.reverse()){
      renameSync(to,from);
      if(backup)renameSync(backup,to);
      syncDir(dirname(to));syncDir(dirname(from));
      if(backup)syncDir(dirname(backup));
    }
  }
  try{
    const payload=step==="api"?modules:step==="host"?["dist-server"]:step==="web"?["dist"]:[];
    for(const name of [...payload,marker(step)]){
      const to=join(base,name),from=join(stage,"next",name);
      const backup=name===marker(step) && original.markers[step]===null?undefined:join(stage,"prior",name);
      directory(dirname(to));directory(dirname(from));
      if(backup){
        mkdirSync(dirname(backup),{recursive:true,mode:0o700});
        directory(dirname(backup));
        requireCheck(!lstatSync(backup,{throwIfNoEntry:false}),"Backup slot occupied");
        renameSync(to,backup);
      }else requireCheck(!lstatSync(to,{throwIfNoEntry:false}),"Unexpected service marker");
      try{renameSync(from,to);}catch(error){if(backup)renameSync(backup,to);throw error;}
      changed.push({from,to,backup});
      syncDir(dirname(to));syncDir(dirname(from));
      if(backup)syncDir(dirname(backup));
    }
  }catch(error){restore();throw error;}
  return restore;
}
