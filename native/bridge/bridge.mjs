import https from 'node:https';
import {readFileSync,writeFileSync,renameSync} from 'node:fs';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash,timingSafeEqual} from 'node:crypto';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
const dir=process.env.OMB_BRIDGE_DIR||'/integration';
const token=readFileSync(join(dir,'secrets/xbrain-bridge.key'),'utf8').trim();
const bot=readFileSync(join(dir,'bot-id'),'utf8').trim();
const project='omb-integration',thread='omb-integration-thread',agent='omb-memory-analyst';
const json=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
const eq=(a,b)=>{const x=Buffer.from(a??''),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);};
const active=new Set();
function checkpoint(file,record){
 writeFileSync(file+'.tmp',JSON.stringify(record),{mode:0o600});
 renameSync(file+'.tmp',file);
}
async function execute(body,id,record,file){
 const targetUrl=process.env.OMB_BRIDGE_OMB_URL;
 if(!targetUrl)throw Error('missing_omb_url');
 const prompt=['X-Brain assigned a text-only analysis task. Answer the task directly; no tools or external actions.',String(body.system??''),...body.context.map(x=>String(x.from)+': '+String(x.text))].join('\n');
 return await new Promise((resolve,reject)=>{
  const p=spawn('openmausbot',['run',bot,'-','--url',targetUrl,'--token-file',join(dir,'secrets/omb-client-token'),'--title','X-Brain '+body.eventId,'--timeout','72s','--on-input','stop','--on-timeout','stop','--strict','--send-id',id,'--json'],{stdio:['pipe','pipe','pipe'],env:{...process.env,OPENMAUSBOT_TOKEN:''}});
  let output='',progress='',settled=false;
  function fail(code){if(settled)return;settled=true;clearTimeout(timer);reject(Error(code));}
  const timer=setTimeout(()=>{p.kill('SIGTERM');fail('bridge_deadline');},80000);
  p.stdout.on('data',c=>{output+=c;if(output.length>512000){p.kill('SIGTERM');fail('large_response');}});
  p.stderr.on('data',c=>{
   progress+=c.toString();
   if(progress.length>65536){progress='';return;}
   const lines=progress.split('\n');progress=lines.pop()??'';
   for(const line of lines){
    let event;try{event=JSON.parse(line);}catch{continue;}
    if(event.event==='started'&&event.sendId===id&&event.target?.id===bot&&/^[0-9a-f-]{36}$/.test(event.threadId)){
     record.ombThreadId=event.threadId;record.sendId=id;
     try{checkpoint(file,record);}catch{p.kill('SIGTERM');fail('checkpoint_failed');}
    }
   }
  });
  p.on('error',()=>fail('cli_spawn_failed'));
  p.stdin.on('error',()=>fail('cli_input_failed'));
  p.on('close',code=>{
   if(settled)return;clearTimeout(timer);
   let r;try{r=JSON.parse(output);}catch{return fail('cli_response_invalid');}
   if(code!==0||r.ok!==true)return fail(code===4?'model_timeout':code===3?'model_needs_input':'model_execution_failed');
   if(r.state!=='completed'||typeof r.reply?.text!=='string'||!r.reply.text.trim()||r.targetId!==bot||r.sendId!==id||r.threadId!==record.ombThreadId)return fail('run_unconfirmed');
   settled=true;resolve({state:'reply',replyText:r.reply.text.trim().slice(0,3000),threadId:r.threadId,sendId:r.sendId,botId:bot});
  });
  p.stdin.end(prompt);
 });
}
https.createServer({key:readFileSync(join(dir,'secrets/tls.key')),cert:readFileSync(join(dir,'secrets/tls.crt'))},async(req,res)=>{
 if(req.method==='GET'&&req.url==='/health')return json(res,200,{status:'ok'});
 if(req.method!=='POST'||req.url!=='/execute')return json(res,404,{error:'not_found'});
 if(!eq(req.headers.authorization,'Bearer '+token))return json(res,401,{error:'unauthorized'});
 let raw='';try{for await(const c of req){raw+=c;if(raw.length>40000)return json(res,413,{error:'too_large'});}const b=JSON.parse(raw);
 if(b.protocol!=='xbrain.collaboration.v1'||b.projectId!==project||b.threadId!==thread||b.agentId!==agent||!/^handoff:[0-9a-f-]{36}$/.test(b.eventId)||!/^[0-9a-f-]{36}$/.test(b.instanceId)||!Array.isArray(b.context)||b.context.length>12||b.context.some(x=>typeof x.text!=='string'||x.text.length>1400))return json(res,403,{error:'scope_denied'});
 const key=b.instanceId+':'+b.eventId;if(req.headers['idempotency-key']!==key)return json(res,400,{error:'idempotency_required'});
 const id=createHash('sha256').update(key).digest('hex'),digest=createHash('sha256').update(raw).digest('hex'),file=join(dir,'state',id+'.json');
 if(active.has(id))return json(res,409,{error:'in_progress'});active.add(id);
 try{
 let old;try{old=JSON.parse(await readFile(file,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
 if(old){if(old.digest!==digest)return json(res,409,{error:'idempotency_conflict'});if(old.result)return json(res,200,old.result);return json(res,409,{error:'prior_execution_uncertain'});}
 const record={digest,state:'started',eventId:b.eventId,startedAt:new Date().toISOString()};
 await writeFile(file,JSON.stringify(record),{flag:'wx',mode:0o600});
 let result;
 try{result=await execute(b,id,record,file);}
 catch(e){
  const code=/^[a-z_]{1,40}$/.test(e.message)?e.message:'execution_unconfirmed';
  checkpoint(file,{...record,state:'uncertain',errorCode:code,finishedAt:new Date().toISOString()});
  console.log(JSON.stringify({eventId:b.eventId,ombThreadId:record.ombThreadId,state:'uncertain',errorCode:code}));
  return json(res,503,{error:'execution_unconfirmed',diagnostic:code});
 }
 checkpoint(file,{...record,state:'completed',result,finishedAt:new Date().toISOString()});
 console.log(JSON.stringify({eventId:b.eventId,botId:bot,ombThreadId:result.threadId,state:'completed'}));return json(res,200,result);
 }finally{active.delete(id);}
 }catch{ return json(res,503,{error:'execution_unconfirmed'}); }
}).listen(8798,process.env.OMB_BRIDGE_BIND||'127.0.0.1',()=>console.log('private X-Brain OMB adapter ready'));
