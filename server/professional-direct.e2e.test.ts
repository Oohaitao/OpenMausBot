import { createServer } from "node:http";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it("executes exactly one direct request per professional task and persists actual usage above reserve", async () => {
  const bodies: Record<string, unknown>[] = [];
  const upstream = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/models") { res.end(JSON.stringify({ data: [{ id: "fixture-normal" }, { id: "fixture-complex" }] })); return; }
    if (req.url !== "/v1/chat/completions") { res.statusCode = 404; res.end("{}"); return; }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    bodies.push(body);
    res.end(JSON.stringify({ model: body.model, choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }],
      usage: { prompt_tokens: 100, completion_tokens: body.model === "fixture-complex" ? 300 : 24 } }));
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284" });
  try {
    const { url, dataDir } = fixture.info;
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(url + path, { method, headers: { origin: url, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      expect(response.ok, method + " " + path).toBe(true);
      return response.json() as Promise<any>;
    };
    const port = (upstream.address() as { port: number }).port;
    const created = await api("POST", "/api/instances/openai-compat", { displayName: "Structured fixture", url: `http://127.0.0.1:${port}/v1`, key: "fixture-only", models: ["fixture-normal", "fixture-complex"] });
    const bot = (await runControlOmb(["new-bot", "--name", "Direct professional fixture", "--url", url]) as any).bot;
    const choose = (model: string) => api("PATCH", "/api/bots/" + bot.id, { modelSelection: { instanceId: created.instanceId, model } });
    await choose("fixture-normal");
    const tier = (model: string) => ({ instance_id: created.instanceId, model, context_limit_tokens: 8192, max_output_tokens: 128,
      context_overhead_tokens: 1024, execution_mode: "direct" });
    writeFileSync(join(dataDir, "professional-task-bindings.json"), JSON.stringify({ [bot.id]: { role: "news",
      normal: tier("fixture-normal"), complex: tier("fixture-complex") } }));
    const enabled = await api("POST", `/api/bots/${bot.id}/bot-api`, { enabled: true });
    const endpoint = enabled.url.replace(/messages$/, "professional-tasks");
    const headers = { authorization: "Bearer " + enabled.key, "content-type": "application/json" };
    const caps = await (await fetch(endpoint + "?capabilities=1", { headers })).json() as any;
    expect(caps.normal).toMatchObject({ available: true, provider_model_identity_required: true, model: "fixture-normal" });
    expect(caps.complex.model).toBe("fixture-normal");
    const request = (complexity: string) => ({ protocol: "omb.professional-task.v1", task_id: complexity, role: "news",
      complexity, expected_model: "fixture-" + complexity, messages: [{ role: "user", content: "synthetic" }],
      response_schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }, output_reserve_tokens: 128 });
    const submit = async (complexity: string) => (await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(request(complexity)) })).json() as Promise<any>;
    const poll = async (complexity: string) => (await fetch(endpoint + "?task_id=" + complexity, { headers })).json() as Promise<any>;
    await submit("normal");
    await expect.poll(async () => (await poll("normal")).state, { timeout: hostTimeout(10000) }).toBe("completed");
    expect(await poll("normal")).toMatchObject({ actual_model: "fixture-normal", result: { ok: true }, usage: { input_tokens: 100, output_tokens: 24 } });
    expect(await submit("normal")).toEqual(await poll("normal"));
    await choose("fixture-complex");
    const changed = await (await fetch(endpoint + "?capabilities=1", { headers })).json() as any;
    expect(changed.normal.model).toBe("fixture-complex");
    expect(changed.complex.model).toBe("fixture-complex");
    expect(await poll("normal")).toMatchObject({ selected_model: "fixture-normal" });
    await submit("complex");
    await expect.poll(async () => (await poll("complex")).state, { timeout: hostTimeout(10000) }).toBe("completed");
    expect(await poll("complex")).toMatchObject({ actual_model: "fixture-complex", result: { ok: true }, usage: { output_tokens: 300 } });
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).not.toHaveProperty("tools");
      expect(body).not.toHaveProperty("max_tokens");
      expect(body).not.toHaveProperty("max_completion_tokens");
      expect(body).toMatchObject({ stream: false, response_format: { type: "json_schema" } });
    }
    await expect.poll(() => JSON.stringify(JSON.parse(readFileSync(join(dataDir, "bots.json"), "utf8"))).includes('"output":300')).toBe(true);
  } finally { await fixture.close(); await new Promise<void>(resolve => upstream.close(() => resolve())); }
}, hostTimeout(60000));
