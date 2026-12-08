import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { emptyCliExecutionConfig } from "../shared/agent-cli-config.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it("lets an Agent launch its configured CLI subtask and receive the result through the existing coordinator", async () => {
  const f = await launchVerificationServer({ ...process.env, FAKE_CODEX_EFFORTS: "1" }, undefined, undefined, undefined, undefined, { scripted: true }, ["codex"]);
  try {
    const { url, dataDir } = f.info;
    const api = async (method: string, path: string, body?: unknown, status = 200) => {
      const res = await fetch(url + path, { method, headers: { origin: url, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const result = await res.json() as any;
      expect(res.status, JSON.stringify(result)).toBe(status);
      return result;
    };
    const instances = (await api("GET", "/api/instances")).instances;
    const codex = instances.find((one: any) => one.instanceId === "codex");
    const claude = instances.find((one: any) => one.instanceId === "claude");
    const agent = { instanceId: "claude", model: claude.models.default };
    const selection = { instanceId: "codex", model: codex.models.default, effort: "high" as const };
    const cfg = emptyCliExecutionConfig();
    cfg.engines.codex.medium = selection;
    cfg.fallback = false;
    await api("PUT", "/api/config", { cliExecution: cfg });
    const bot = (await api("POST", "/api/bots", { name: "Native handoff", modelSelection: agent }, 201)).bot;
    const planPath = join(dataDir, "room-plan.json");
    writeFileSync(planPath, JSON.stringify({ [bot.id]: { script: [
      { key: "RETURN", match: ["Your downstream room requests have settled.", "CLI-ROOT"], reply: "CLI result received." },
      { key: "ROOT", match: ["CLI-ROOT"], steps: [
        { tool: "start_thread", arguments: { title: "Inference", message: "Choose parameters", execution_intent: { needsJudgment: true, difficulty: "complex" } } },
        { tool: "start_thread", arguments: { title: "Unconfigured", message: "Code", execution_intent: { needsCode: true, engine: "codex", difficulty: "normal" } }, expectError: true },
        { tool: "start_thread", arguments: { title: "Native coding", message: "Execute the fixture task.", execution_intent: { needsCode: true, engine: "codex", scope: "multiple_files" } } },
      ], reply: "Native coding handed off." },
    ] } }));
    const control = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
    await control("send", "--bot", bot.id, "--task", bot.threadId, "--text", "CLI-ROOT: carry out the coding task.");
    const evidence = () => existsSync(planPath + ".evidence.jsonl") ? readFileSync(planPath + ".evidence.jsonl", "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    await expect.poll(() => evidence().some(turn => turn.planKey === "RETURN"), { timeout: hostTimeout(25000) }).toBe(true);
    const returned = evidence().find(turn => turn.planKey === "RETURN");
    expect(JSON.stringify(returned)).toContain("done from fake codex");
    const parent = evidence().find(turn => turn.planKey === "ROOT");
    expect(JSON.stringify(parent)).toContain("No CLI needed");
    expect(JSON.stringify(parent)).toContain("cli_tier_not_configured");
    expect(JSON.stringify(parent)).toContain("Configured execution:");
    const record = JSON.parse(readFileSync(join(dataDir, "bots.json"), "utf8")).find((one: any) => one.id === bot.id);
    expect(record.modelSelection).toEqual(agent);
    const children = record.tasks.filter((task: any) => task.nativeExecution);
    expect(children).toHaveLength(1);
    const child = children[0];
    expect(child.nativeExecution).toMatchObject({ level: "L2", difficulty: "medium", selection, agentSelection: agent });
    expect(child.modelSelection).toEqual(selection);
    expect(child.openedBy.threadId).toBe(bot.threadId);
    const messages = (await api("GET", "/api/threads/" + child.threadId + "/messages")).messages;
    expect(messages.some((m: any) => m.role === "bot" && m.kind === "activity" && m.tool)).toBe(true);
    expect(messages.some((m: any) => m.role === "bot" && m.text?.includes("done from fake codex"))).toBe(true);
  } finally { await f.close(); }
}, hostTimeout(65000));
