import { createServer } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const roles = {
  analysis:["gemini-3.8-flash","gemini-4-hydrogen"],
  decision:["gpt-6-luna","gpt-6.2-sol"],
  reflection:["gpt-6-luna","gpt-6.2-sol"],
  news:["grok-4.6","grok-4.7"],
  research:["gpt-6-luna","gpt-6.2-sol"],
  approval:["gemini-3.8-flash","gemini-4-hydrogen"],
} as const;
const allModels=[...new Set(Object.values(roles).flat())];

it("routes six roles and two tiers through real HTTP, then recovers persisted receipts after host restart",async()=>{
  // A deterministic loopback provider, NOT a cloud provider or native CLI.
  const requests: {model:string;hold:boolean}[]=[];
  const upstream=createServer(async(req,res)=>{
    res.setHeader("content-type","application/json");
    if(req.url==="/v1/models"){res.end(JSON.stringify({data:allModels.map(id=>({id}))}));return;}
    if(req.url!=="/v1/chat/completions"){res.statusCode=404;res.end("{}");return;}
    let raw="";for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);
    const hold=JSON.stringify(body.messages).includes("INTERRUPT_CANARY");
    requests.push({model:body.model,hold});
    if(hold)return; // server process is terminated while waiting for this receipt
    res.end(JSON.stringify({model:body.model,choices:[{finish_reason:"stop",message:{content:'{"ok":true}'}}],
      usage:{prompt_tokens:100,completion_tokens:12}}));
  });
  await new Promise<void>(resolve=>upstream.listen(0,"127.0.0.1",resolve));
  const fixture=await launchVerificationServer({...process.env,FAKE_CLAUDE_VERSION:"2.1.284"});
  let restarted:ChildProcess|undefined;
  try{
    const {url,dataDir}=fixture.info;
    if (process.env.OMB_VERIFY_PACKAGED_SERVER === "1") {
      const page=await fetch(url+"/");
      expect(page.ok).toBe(true);
      const html=await page.text();
      const asset=html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
      expect(asset).toBeTruthy();
      const script=await fetch(url+asset);
      expect(script.ok).toBe(true);
      expect((await script.text()).length).toBeGreaterThan(100);
    }
    const api=async(method:string,path:string,body?:unknown)=>{
      const r=await fetch(url+path,{method,headers:{origin:url,"content-type":"application/json"},
        ...(body===undefined?{}:{body:JSON.stringify(body)})});
      expect(r.ok,method+" "+path).toBe(true);return r.json() as Promise<any>;
    };
    const port=(upstream.address() as {port:number}).port;
    const provider=await api("POST","/api/instances/openai-compat",{displayName:"Six-role fixture",url:"http://127.0.0.1:"+port+"/v1",key:"fixture-only",models:allModels});
    const bindings:Record<string,unknown>={};
    const endpoints:Record<string,{botId:string;endpoint:string;headers:Record<string,string>}>={};
    for(const [role,models] of Object.entries(roles)){
      const bot=(await runControlOmb(["new-bot","--name","P013 "+role,"--url",url]) as any).bot;
      const tier=(model:string)=>({instance_id:provider.instanceId,model,context_limit_tokens:8192,
        max_output_tokens:128,context_overhead_tokens:1024,execution_mode:"direct"});
      bindings[bot.id]={role,normal:tier(models[0]),complex:tier(models[1])};
      const enabled=await api("POST","/api/bots/"+bot.id+"/bot-api",{enabled:true});
      endpoints[role]={botId:bot.id,endpoint:enabled.url.replace(/messages$/,"professional-tasks"),headers:{authorization:"Bearer "+enabled.key,"content-type":"application/json"}};
    }
    writeFileSync(join(dataDir,"professional-task-bindings.json"),JSON.stringify(bindings));
    const body=(role:keyof typeof roles,tier:"normal"|"complex",id:string,hold=false)=>({
      protocol:"omb.professional-task.v1",task_id:id,role,complexity:tier,
      expected_model:roles[role][tier==="normal"?0:1],
      messages:[{role:"user",content:hold?"INTERRUPT_CANARY":"Synthetic role test"}],
      response_schema:{type:"object",properties:{ok:{type:"boolean"}},required:["ok"],additionalProperties:false},
      output_reserve_tokens:128});
    const submit=async(role:keyof typeof roles,value:ReturnType<typeof body>)=>{
      const {endpoint,headers}=endpoints[role]!;
      const r=await fetch(endpoint,{method:"POST",headers,body:JSON.stringify(value)});
      expect(r.ok).toBe(true);return r.json() as Promise<any>;
    };
    const poll=async(role:keyof typeof roles,id:string)=>{
      const {endpoint,headers}=endpoints[role]!;
      const r=await fetch(endpoint+"?task_id="+id,{headers});
      expect(r.ok).toBe(true);return r.json() as Promise<any>;
    };
    for(const role of Object.keys(roles) as (keyof typeof roles)[]){
      for(const tier of ["normal","complex"] as const){
        const id=role+"-"+tier;
        await api("PATCH","/api/bots/"+endpoints[role]!.botId,{modelSelection:{instanceId:provider.instanceId,model:roles[role][tier==="normal"?0:1]}});
        await submit(role,body(role,tier,id));
        await expect.poll(async()=>(await poll(role,id)).state,{timeout:hostTimeout(10000)}).toBe("completed");
        expect(await poll(role,id)).toMatchObject({role,complexity:tier,actual_model:roles[role][tier==="normal"?0:1],result:{ok:true}});
      }
    }
    expect(requests).toHaveLength(12);
    const held=body("research","complex","interrupted",true);
    await submit("research",held);
    await expect.poll(()=>requests.filter(r=>r.hold).length).toBe(1);
    const exited=once(fixture.child,"exit");
    fixture.child.kill("SIGKILL");await exited;
    const env=verificationServerEnvironment({...process.env,FAKE_CLAUDE_VERSION:"2.1.284"},dataDir,Number(new URL(url).port));
    restarted=spawn(process.execPath,verificationServerArgs(env),{cwd:process.cwd(),env,stdio:"ignore"});
    await expect.poll(async()=>{try{return(await fetch(url+"/api/health",{signal:AbortSignal.timeout(1000)})).ok;}catch{return false;}},{timeout:hostTimeout(20000)}).toBe(true);
    const completed=await poll("research","research-complex");
    expect(completed).toMatchObject({state:"completed",actual_model:"gpt-6.2-sol",result:{ok:true}});
    const lost=await poll("research","interrupted");
    expect(lost).toMatchObject({state:"failed",error:"professional_execution_unconfirmed"});
    expect(await submit("research",held)).toEqual(lost);
    expect(requests).toHaveLength(13);
  }finally{
    if(restarted&&restarted.exitCode===null&&restarted.signalCode===null){
      const exit=once(restarted,"exit");restarted.kill("SIGTERM");await exit;
    }
    await fixture.close();
    upstream.closeAllConnections();await new Promise<void>(resolve=>upstream.close(()=>resolve()));
  }
},hostTimeout(120000));
