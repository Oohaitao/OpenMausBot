import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-omb.ts";
import { emptyCliExecutionConfig } from "../shared/agent-cli-config.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it("uses the real professional HTTP entry and CLI driver for a frozen research artifact", async () => {
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CODEX_RESEARCH_SOURCE: "1", FAKE_CODEX_EFFORTS: "1" }, undefined, undefined, undefined, undefined, undefined, ["codex"]);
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
    config.fallback = false;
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
    const call = async (query: string, body?: unknown) => {
      const res = await fetch(endpoint+query,{ headers, method: body===undefined?"GET":"POST", ...(body===undefined?{}:{body:JSON.stringify(body)}) });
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
  } finally { await fixture.close(); }
},hostTimeout(60000));
