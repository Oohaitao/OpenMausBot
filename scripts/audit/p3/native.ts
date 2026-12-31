// Isolated, single-turn professional inference. No host, business writer,
// production conversation store, user text, or unrestricted tool endpoint.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { runAntigravityProfessional } from "../../../server/drivers/antigravity-professional.ts";
import type { ProfessionalInferenceInput } from "../../../server/professional-task.ts";
import { ROLE_IDS } from "../../../server/agency/role-bindings.ts";
import { proofHash } from "../../../server/agency/independence.ts";
import type { AuditSource } from "../../../server/agency/audit-source.ts";

export function requireProof(ok:unknown,label:string):asserts ok{
  if(!ok)throw Error(label);
}
const json=(file:string)=>JSON.parse(readFileSync(file,"utf8"));
const sha=(value:string|Buffer)=>createHash("sha256").update(value).digest("hex");

export function binding(file:string,source:AuditSource){
  const base=dirname(dirname(file)),m=source.mandate,agent=ROLE_IDS.investChief;
  const saved=json(join(base,"mandate-settings.json"));
  const bot=json(join(base,"bots.json")).find((b:{id:string})=>b.id===agent);
  const selected=(saved.agent===agent && saved.model || bot?.modelSelection) as
    {model:string;instanceId:string;variant?:string;effort?:string};
  const driver=json(join(base,"config.json")).instances[selected.instanceId]?.driver;
  const anchor=m.views[395],identityRequest=m.receipts.find(r=>r.work===anchor.work && r.kind==="model");
  const request=source.original<{messages:{content:string}[]}>(identityRequest!.input!);
  const {identity}=JSON.parse(request.messages[1].content);
  const latest=m.receipts.findLast(r=>r.kind==="model" && r.trigger!=="intake" && r.agent===agent);
  requireProof(driver==="antigravityAgent" && selected.model==="gemini-helium" && (selected.effort??selected.variant)==="high" &&
    m.revisions.at(-1)?.profile.agent===agent && saved.agent===agent && identity.botId===agent &&
    !!identity.version && latest?.identityVersion===identity.version && same(latest?.model,selected),"unmatched investment lead binding");
  const release=join(base,"tools/antigravity-acp/linux-x64"),id=json(join(release,"active.json")).releaseId;
  requireProof(/^[a-f0-9]{64}$/.test(id),"unknown CLI release");
  const cli=join(release,"versions",id,"antigravity");
  const token=join(base,"providers","antigravity",sha(selected.instanceId),"antigravity-acp/antigravity-oauth-token");
  requireProof(statSync(token).isFile() && statSync(token).size>0,"unavailable native account");
  const route={agent:proofHash(identity),model:selected.model,driver,effort:selected.effort??selected.variant,
    instance:sha(selected.instanceId),binary:sha(readFileSync(cli)),release:id};
  return {identity:{botId:agent,version:identity.version as string},route,cli,token};
}

export async function nativeTurn(b:ReturnType<typeof binding>,system:string,data:unknown,
  schema:ProfessionalInferenceInput["responseSchema"],onStart:(r:Record<string,unknown>)=>void){
  const started=Date.now(),id=randomUUID();
  const request:ProfessionalInferenceInput={model:b.route.model,reasoningEffort:b.route.effort,outputReserveTokens:2048,
    messages:[{role:"system",content:system},{role:"user",content:JSON.stringify({identity:b.identity,task:data})}],
    outputTokenParameter:"max_tokens",responseSchema:schema};
  const incoming={id,started,request:proofHash(request),route:b.route};
  onStart(incoming);
  const home=mkdtempSync(join(tmpdir(),"omb-blind-"));
  try{
    const isolated=join(home,".gemini","antigravity-cli");
    mkdirSync(isolated,{recursive:true,mode:0o700});
    // CLI print mode resolves its sign-in under HOME. Link only the configured
    // account for this turn, never the operator's default CLI home.
    symlinkSync(b.token,join(isolated,"antigravity-oauth-token"));
    const env={HOME:home,GEMINI_HOME:join(home,".gemini"),PATH:"/usr/local/bin:/usr/bin:/bin",
      BROWSER:"/bin/false",SSL_CERT_FILE:"/etc/ssl/certs/ca-certificates.crt",AGY_CLI_DISABLE_AUTO_UPDATE:"true",
      AGY_ACP_FORCE_FILE_STORAGE:"1",AGY_CLI_FORCE_FILE_TOKEN_STORAGE:"1",SSH_CONNECTION:"127.0.0.1 0 127.0.0.1 0"};
    let init:string|undefined,session:string|undefined,receipt:string|undefined,buffer="",selected:string|undefined;
    const steps=new Set<string>();
    const reply=await runAntigravityProfessional({cli:b.cli,request,env,timeoutMs:125000,
      spawn:(file,args,options)=>{
        requireProof(file===b.cli && options.cwd && !args.includes("--continue") && !args.includes("--resume"),"non-fresh native call");
        const child=spawn(file,["--no-server",...args],{cwd:options.cwd,env,stdio:["pipe","pipe","pipe"],detached:true});
        // Keep receipt fingerprints, never reasoning, raw diagnostics or credentials.
        child.stdout.on("data",chunk=>{
          const lines=(buffer+String(chunk)).split("\n");
          buffer=lines.pop()!;
          for(const line of lines){
            if(!line.trim())continue;
            try{
              const event=JSON.parse(line);
              if(event.event==="init"){
                init=sha(line);selected=event.init?.model;
                const key=event.init?.session_id??event.init?.conversation_id??event.session_id??event.conversation_id;
                if(key)session=sha(String(key));
              }
              if(event.event==="step_update")steps.add(event.step_update?.step_type??"unknown");
              if(event.event==="result")receipt=sha(line);
            }catch{ /* Stream validation and rejection are owned by the driver. */ }
          }
        });
        return child;
      },kill:async child=>{
        if(child.pid && child.exitCode==null)try{process.kill(-child.pid,"SIGKILL");}catch{return false;}
        return true;
      }});
    return {...incoming,ended:Date.now(),init,selected,session,receipt,steps:[...steps],response:sha(reply.text),
      usage:reply.usage??null,usageScope:reply.usageScope,turns:reply.providerTurnCount,actualModel:reply.actualModel??null,
      usd:reply.costUsd??null,error:reply.error??null,reset:reply.limitResetsAt,text:reply.text};
  }finally{
    rmSync(home,{recursive:true,force:true,maxRetries:3});
  }
}
