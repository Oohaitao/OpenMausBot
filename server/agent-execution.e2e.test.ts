import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { emptyCliExecutionConfig } from "../shared/agent-cli-config.ts";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

it("creates and dispatches a task with the configured CLI selection, without changing the Agent default", async () => {
  const fixture = await launchVerificationServer({ ...process.env, FAKE_CODEX_EFFORTS: "1" }, undefined, undefined, undefined, undefined, undefined, ["codex"]);
  try {
    const { url, dataDir } = fixture.info;
    const api = async (method: string, path: string, body?: unknown, status = 200) => {
      const res = await fetch(url + path, { method, headers: { origin: url, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const result = await res.json() as any;
      expect(res.status, JSON.stringify(result)).toBe(status);
      return result;
    };
    const instances = (await api("GET", "/api/instances")).instances;
    const claude = instances.find((item: any) => item.instanceId === "claude");
    const codex = instances.find((item: any) => item.instanceId === "codex");
    const agent = { instanceId: "claude", model: claude.models.default };
    const selection = { instanceId: "codex", model: codex.models.default, effort: "high" as const };
    const config = emptyCliExecutionConfig();
    config.engines.codex.medium = selection;
    config.fallback = false;
    await api("PUT", "/api/config", { cliExecution: config });
    const bot = (await api("POST", "/api/bots", { name: "Native execution test", modelSelection: agent }, 201)).bot;
    const path = "/api/bots/" + bot.id + "/tasks";
    const result = await api("POST", path, { title: "Native CLI task", select: false, executionIntent: { engine: "codex", needsCode: true, scope: "multiple_files" } }, 201);
    expect(result.execution).toMatchObject({ level: "L2", engine: "codex", difficulty: "medium", agentSelection: agent, selection });
    expect(result.task.modelSelection).toEqual(selection);
    const thread = result.task.threadId;
    const control = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
    await control("send", "--bot", bot.id, "--task", thread, "--text", "Execute the synthetic fixture task.");
    expect((await control("wait", "--bot", bot.id, "--task", thread, "--timeout", "30")).status).toBe("settled");
    const stored = JSON.parse(readFileSync(join(dataDir, "bots.json"), "utf8")).find((one: any) => one.id === bot.id);
    expect(stored.modelSelection).toEqual(agent);
    expect(stored.tasks.find((task: any) => task.threadId === thread)).toMatchObject({ nativeExecution: { selection }, modelSelection: selection });
    const messages = (await api("GET", "/api/threads/" + thread + "/messages")).messages;
    expect(messages.some((m: any) => m.role === "bot" && m.kind === "activity" && m.tool)).toBe(true);
    const later = await api("POST", path, { select: false, executionIntent: { difficulty: "complex", needsJudgment: true } }, 201);
    expect(later.execution).toMatchObject({ level: "L1", selection: agent });
    await api("POST", path, { executionIntent: { engine: "codex", needsCode: true, difficulty: "normal" } }, 409);
    expect((await api("GET", "/api/bots")).bots.find((one: any) => one.id === bot.id).modelSelection).toEqual(agent);
  } finally { await fixture.close(); }
}, hostTimeout(60000));
