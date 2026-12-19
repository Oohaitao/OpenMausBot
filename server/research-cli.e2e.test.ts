import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { emptyCliExecutionConfig } from "../shared/agent-cli-config.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it("uses the real professional HTTP entry and CLI driver for a frozen research artifact", async () => {
  const scratch = mkdtempSync(join(tmpdir(),"omb-research-cancel-"));
  const gate=join(scratch,"finish"), dump=join(scratch,"calls.json");
  writeFileSync(gate,"");
  const fixture = await launchVerificationServer({ ...process.env, OMB_TEST_QUANT_RESEARCH: "1", FAKE_CODEX_RESEARCH_SOURCE: "1", FAKE_CODEX_EFFORTS: "1",
    FAKE_CODEX_COMMAND_GATE:gate,FAKE_CODEX_DUMP:dump,FAKE_CODEX_DUMP_TURNS_ONLY:"1" }, undefined, undefined, undefined, undefined, undefined, ["codex"]);
  try {
    const { url, dataDir } = fixture.info;
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(url + path, { method, headers: { origin: url, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const result = await res.json() as any;
      expect(res.ok, JSON.stringify(result)).toBe(true);
      return result;
    };
    const instances = (await api("GET", "/api/instances")).instances;
    const codex = instances.find((item: any) => item.instanceId === "codex");
    const agent = { instanceId: "codex", model: codex.models.default };
    const selection = { ...agent, effort: "high" as const };
    const config = emptyCliExecutionConfig();
    config.engines.codex.complex = selection;
    config.engines.codex.medium = { ...agent, effort:"medium" };
    config.defaultEngine = "codex";
    await api("PUT", "/api/config", { cliExecution: config });
    const bot = (await api("POST", "/api/bots", { name: "Research proof", modelSelection: agent })).bot;
    const budget = { context_limit_tokens: 100000, max_output_tokens: 4096, context_overhead_tokens: 4096 };
    writeFileSync(join(dataDir,"professional-task-bindings.json"),JSON.stringify({[bot.id]:{role:"research",normal:budget,complex:budget}}));
    const input = { dataset_id: randomUUID(), account_id: 1, training_cutoff: 100,
      data_hash: createHash("sha256").update('{"bars":[{"close":42}]}').digest("hex") };
    const dir = join(dataDir,"research-artifacts",input.dataset_id);
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,"dataset.json"),'{"bars":[{"close":42}]}');
    writeFileSync(join(dir,"manifest.json"),JSON.stringify({...input,oos_included:false}));
    const enabled = await api("POST", "/api/bots/"+bot.id+"/bot-api", {enabled:true});
    const endpoint = enabled.url.replace(/messages$/,"professional-tasks");
    const headers = { authorization: "Bearer "+enabled.key, "content-type":"application/json" };
    const call = async (query: string, body?: unknown, service = false) => {
      const res = await fetch(endpoint+query,{ headers: {...headers,...(service?{"x-quant-research-token":"fixture-research-service-only"}:{})}, method: body===undefined?"GET":"POST", ...(body===undefined?{}:{body:JSON.stringify(body)}) });
      return {status:res.status,body:await res.json() as any};
    };
    expect((await call("?capabilities=1&execution=research_code")).status).toBe(403);
    await api("POST","/api/bots/"+bot.id+"/bot-api/acts-as-owner",{enabled:true});
    const caps = await call("?capabilities=1&execution=research_code");
    expect(caps.body.complex).toMatchObject({available:true,model:selection.model,execution_plan:{selection}});
    const request = {protocol:"omb.professional-task.v1",task_id:"native-research-test",role:"research",complexity:"complex",
      expected_model:selection.model,research_input:input,business_ref:{module:"quant",kind:"research_job",id:randomUUID()},
      messages:[{role:"user",content:"Synthetic test; create the research source."}],
      response_schema:{type:"object",properties:{code:{type:"string"}},required:["code"],additionalProperties:false},output_reserve_tokens:1024};
    expect((await call("",{...request,research_input:{...input,data_hash:"0".repeat(64)}})).status).toBe(409);
    expect((await call("",{...request,expected_selection:{instance_id:"codex",effort:"low",variant:null}})).body.error).toBe("professional_selection_changed");
    const started = await call("",request);
    expect([200,202]).toContain(started.status);
    const receipt = () => call("?task_id="+request.task_id);
    await expect.poll(async()=> (await receipt()).body.state,{timeout:hostTimeout(15000)}).toBe("completed");
    const result = await receipt();
    expect(result.body).toMatchObject({result:{code:'result = {"fixture": True}'},research_input:input,execution_plan:{selection},selected_effort:"high"});
    expect((await call("",request)).body).toEqual(result.body);
    const stored=JSON.parse(readFileSync(join(dataDir,"bots.json"),"utf8")).find((b:any)=>b.id===bot.id);
    expect(stored.modelSelection).toEqual(agent);
    const task=stored.tasks.find((t:any)=>t.threadId===result.body.thread);
    expect(readFileSync(join(task.cwd,"research.py"),"utf8")).toBe(result.body.result.code);
    expect(readFileSync(join(dir,"dataset.json"),"utf8")).toBe('{"bars":[{"close":42}]}');
    await api("POST","/api/bots/"+bot.id+"/bot-api/acts-as-owner",{enabled:false});
    expect((await receipt()).status).toBe(403);
    // The existing local service identity is not a general owner grant.
    const serviceCaps = await call("?capabilities=1&execution=research_code",undefined,true);
    expect(serviceCaps.body.complex).toMatchObject({available:true,model:selection.model});
    const deniedProxy = await fetch(endpoint+"?capabilities=1&execution=research_code",{headers:{...headers,"x-quant-research-token":"fixture-research-service-only","x-forwarded-for":"203.0.113.1"}});
    expect(deniedProxy.status).toBe(403);
    const deniedToken = await fetch(endpoint+"?capabilities=1&execution=research_code",{headers:{...headers,"x-quant-research-token":"wrong"}});
    expect(deniedToken.status).toBe(403);
    const serviceRequest = {...request,task_id:"native-service-research"};
    const serviceStart = await call("",serviceRequest,true);
    expect([200,202]).toContain(serviceStart.status);
    const serviceReceipt = () => call("?task_id="+serviceRequest.task_id,undefined,true);
    await expect.poll(async()=> (await serviceReceipt()).body.state,{timeout:hostTimeout(15000)}).toBe("completed");
    const serviceResult=await serviceReceipt();
    expect(serviceResult.body.result).toEqual({code:'result = {"fixture": True}'});
    expect((await call("?task_id="+serviceRequest.task_id)).status).toBe(403);
    const final=JSON.parse(readFileSync(join(dataDir,"bots.json"),"utf8")).find((b:any)=>b.id===bot.id);
    const serviceTask=final.tasks.find((t:any)=>t.threadId===serviceResult.body.thread);
    expect(serviceTask.professionalTask.researchService).toBe(true);
    expect(serviceTask.botApiAsOwner).not.toBe(true);
    expect(final.modelSelection).toEqual(agent);
    expect((await api("GET","/api/bots/"+bot.id+"/bot-api")).actsAsOwner).toBe(false);
    const medium = await call("?capabilities=1&execution=research_code&difficulty=medium",undefined,true);
    expect(medium.body.complex).toMatchObject({available:true,execution_plan:{difficulty:"medium",selection:{...agent,effort:"medium"}}});
    const correction = {...serviceRequest,task_id:"native-research-correction",
      research_input:{...input,difficulty:"medium",previous_task_id:serviceRequest.task_id,
        previous_code_hash:createHash("sha256").update(serviceResult.body.result.code).digest("hex")}};
    expect((await call("",{...correction,business_ref:{...request.business_ref,id:randomUUID()}},true)).status).toBe(409);
    expect((await call("",{...correction,research_input:{...correction.research_input,previous_code_hash:"0".repeat(64)}},true)).status).toBe(409);
    expect([200,202]).toContain((await call("",correction,true)).status);
    const corrected = () => call("?task_id="+correction.task_id,undefined,true);
    await expect.poll(async()=> (await corrected()).body.state,{timeout:hostTimeout(15000)}).toBe("completed");
    expect((await corrected()).body).toMatchObject({result:{code:'result = {"fixture": True, "repaired": True}'},
      execution_plan:{difficulty:"medium"},selected_effort:"medium"});
    expect(readFileSync(join(serviceTask.cwd,"research.py"),"utf8")).toBe(serviceResult.body.result.code);
    const prior = (await corrected()).body;
    const upgrade = await call("?capabilities=1&execution=research_code&difficulty=medium&revision_of="+correction.task_id,undefined,true);
    expect(upgrade.body.complex.execution_plan).toMatchObject({difficulty:"complex",escalatedFrom:"medium",escalationUsed:true,revisionOf:correction.task_id});
    const repair = {...request,task_id:"native-research-upgrade",research_input:{...input,difficulty:"medium",
      previous_task_id:correction.task_id,previous_code_hash:createHash("sha256").update(prior.result.code).digest("hex"),repair_failure:"PYTHON_INVALID_RESULT"}};
    expect([200,202]).toContain((await call("",repair,true)).status);
    const upgraded = () => call("?task_id="+repair.task_id,undefined,true);
    await expect.poll(async()=> (await upgraded()).body.state,{timeout:hostTimeout(15000)}).toBe("completed");
    expect((await upgraded()).body).toMatchObject({execution_plan:{difficulty:"complex",escalationUsed:true,revisionOf:correction.task_id},selected_effort:"high"});
    expect((await call("",{...repair,task_id:"duplicate-repair"},true)).status).toBe(409);
    const finalRevision = await call("?capabilities=1&execution=research_code&revision_of="+repair.task_id,undefined,true);
    expect(finalRevision.body.complex.execution_plan).toMatchObject({difficulty:"complex",escalationUsed:true});
    expect(finalRevision.body.complex.execution_plan.escalatedFrom).toBeUndefined();
    // Hold the fixture's next actual provider turn open, then exercise the real cancel route.
    unlinkSync(gate);
    const cancelRequest={...serviceRequest,task_id:"native-research-cancel"};
    const cancelStarted=await call("",cancelRequest,true);
    expect(cancelStarted.status).toBe(202);
    const cancelledThread=cancelStarted.body.thread;
    await expect.poll(async()=> {
      const rows=(await api("GET","/api/threads/"+cancelledThread+"/messages")).messages;
      return rows.some((row:any)=>row.kind==="activity" && JSON.stringify(row.tool).includes("ls -la"));
    },{timeout:hostTimeout(15000)}).toBe(true);
    const cancelled=await call("?task_id="+cancelRequest.task_id+"&cancel=1",{},true);
    expect(cancelled.body).toMatchObject({state:"failed",error:"professional_research_cancelled",selected_effort:"high"});
    await expect.poll(()=> {
      try {return JSON.parse(readFileSync(dump,"utf8")).calls.some((entry:any)=>entry.method==="turn/interrupt");} catch {return false;}
    },{timeout:hostTimeout(10000)}).toBe(true);
    expect((await call("?task_id="+cancelRequest.task_id,undefined,true)).body).toMatchObject({state:"failed",error:"professional_research_cancelled"});



  } finally { await fixture.close(); rmSync(scratch,{recursive:true,force:true}); }
},hostTimeout(60000));
