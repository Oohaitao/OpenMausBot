import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { emptyCliExecutionConfig } from "../shared/agent-cli-config.ts";
import type { ProviderInstance, ProviderSnapshot } from "./contracts.ts";
import { deterministicWorkflow, resolveExecutionPlan, resolveResearchRevision, verifiedWorkflowCapability } from "./agent-execution.ts";
import { createRunHistory } from "./skill-burger/history.ts";
import { saveWorkflowSkill, replaceWorkflowSkill } from "./skill-burger/store.ts";
import { createExecutors } from "./skill-burger/executors.ts";
import { startRun } from "./skill-burger/runner.ts";

const codex = { instanceId: "codex", model: "fixture-model", effort: "high" as const };
const agy = { instanceId: "agy", model: "fixture-gemini", variant: "xhigh" };
const grok = { instanceId: "compatible", model: "grok-fixture" };
const gpt = { instanceId: "compatible", model: "gpt-fixture" };
const gemini = { instanceId: "compatible", model: "gemini-fixture" };
const fixture = () => {
  const config = emptyCliExecutionConfig();
  config.defaultEngine = "codex";
  config.escalation = true;
  for (const tier of ["normal", "medium", "complex"] as const) {
    config.engines.codex[tier] = { ...codex, effort: tier === "normal" ? "low" : tier === "medium" ? "medium" : "high" };
    config.engines.agy[tier] = agy;
  }
  const instances = new Map([
    ["codex", { instanceId: "codex", driverKind: "codex", enabled: true, models: { default: codex.model, options: [{ id: codex.model, label: "Fixture", effortLevels: ["low", "medium", "high"] }] }, adapter: { capabilities: { effortLevels: ["low", "medium", "high"] } } }],
    ["agy", { instanceId: "agy", driverKind: "antigravityAgent", enabled: true, models: { default: agy.model, options: [{ id: agy.model, label: "Fixture", variants: [{ id: "xhigh", label: "XHigh" }] }] }, adapter: { capabilities: { modelVariants: true } } }],
    ["compatible", { instanceId: "compatible", driverKind: "openai-compat", enabled: true, models: { default: grok.model, options: [grok, gpt, gemini].map(s => ({ id: s.model, label: s.model })) }, adapter: { capabilities: {} } }],
  ]) as unknown as Map<string, ProviderInstance>;
  const snapshots = new Map<string, ProviderSnapshot>([
    ["codex", { state: "available", authenticated: true }],
    ["agy", { state: "available", authenticated: true, nativeCli: true }],
  ]);
  return { config, instances, snapshots, instance: (id: string) => instances.get(id), snapshot: (id: string) => snapshots.get(id) };
};

it("routes independently of difficulty, prioritizing a verified reusable capability and preserving L1 selection", () => {
  const deps = fixture();
  const capability = { name: "factor-research", version: "revision", inputsComplete: true };
  const reuse = resolveExecutionPlan(grok, { capability }, { ...deps, verifiedCapability: () => true });
  expect(reuse).toMatchObject({ level: "L0", capability: { name: capability.name, version: capability.version }, difficulty: "normal" });
  expect(reuse.selection).toBeUndefined();
  expect(resolveExecutionPlan(grok, { capability, difficulty: "complex" }, deps)).toMatchObject({ level: "L1", selection: grok, difficulty: "complex" });
  expect(resolveExecutionPlan(grok, { capability, needsCode: true }, { ...deps, verifiedCapability: () => true }).level).toBe("L2");
  expect(resolveExecutionPlan(grok, { failure: "missing_data", needsCode: true }, deps)).toMatchObject({ blocked: "missing_data" });
});

it("uses the explicit execution tool independently of the reasoning provider", () => {
  const deps = fixture();
  for (const chat of [gpt, grok, gemini]) {
    expect(resolveExecutionPlan(chat, { needsCode: true, taskType: "python", scope: "multiple_files" }, deps))
      .toMatchObject({ engine: "codex", selection: { ...codex, effort: "medium" } });
    expect(resolveExecutionPlan(chat, { independentReview: true }, deps)).toMatchObject({ level: "L1", selection: chat });
    expect(resolveExecutionPlan(chat, { engine: "agy" }, deps)).toMatchObject({ engine: "agy", selection: agy });
  }
  const snapshot = resolveExecutionPlan(grok, { needsCode: true }, deps);
  deps.config.defaultEngine = null;
  expect(resolveExecutionPlan(gpt, { needsCode: true }, deps)).toMatchObject({ blocked: "cli_engine_not_selected" });
  expect(snapshot.engine).toBe("codex");
  deps.snapshots.delete("codex");
  expect(resolveExecutionPlan(gpt, { engine: "codex" }, deps)).toMatchObject({ blocked: "cli_status_unknown" });
  expect(resolveExecutionPlan(gpt, {}, deps).selection).toEqual(gpt);
});

it("reuses a real workflow revision only after its exact version ran successfully", async () => {
  const root = mkdtempSync(join(tmpdir(), "omb-execution-skill-"));
  try {
    const workspace = join(root, "work");
    const { mkdirSync, readFileSync } = await import("node:fs");
    mkdirSync(workspace);
    const library = join(root, "skills");
    const history = createRunHistory(join(root, "history"));
    const workflow = { version: 1, summary: "Write a reusable marker", args: {}, steps: [{ id: "marker", kind: "file", label: "Write marker", path: "result.txt", content: "actual" }] };
    const saved = saveWorkflowSkill({ workflow, botIds: [], name: "marker-skill", root: library });
    if ("error" in saved) throw new Error(saved.error);
    const capability = { name: saved.name, version: saved.sha256, inputsComplete: true };
    expect(verifiedWorkflowCapability("agent", capability, history, library)).toBe(false);
    const { findWorkflowSkill } = await import("./skill-burger/store.ts");
    const found = findWorkflowSkill("agent", saved.name, library)!;
    const envelope = await startRun({ name: saved.name, botId: "agent", threadId: "task", sha256: saved.sha256, workflow: found.workflow }, {
      exec: createExecutors({ botId: "agent", cwd: workspace, internal: async () => { throw Error("unexpected model or connector call"); } }),
      save: () => {}, events: { started: () => {}, ended: () => {} },
    });
    expect(envelope.status).toBe("ok");
    expect(readFileSync(join(workspace, "result.txt"), "utf8")).toBe("actual");
    history.record({ name: saved.name, botId: "agent", threadId: "task", sha256: saved.sha256 }, envelope);
    expect(verifiedWorkflowCapability("agent", capability, history, library)).toBe(true);
    expect(verifiedWorkflowCapability("other", capability, history, library)).toBe(false);
    history.record({name:saved.name,botId:"agent",threadId:"failed-task",sha256:saved.sha256},{...envelope,run:"failed-run",ok:false,error:{type:"step_failed",message:"Actual step failed"}});
    expect(verifiedWorkflowCapability("agent",capability,history,library)).toBe(false);
    history.record({name:saved.name,botId:"agent",threadId:"fixed-task",sha256:saved.sha256,memoryRefs:["openmausbot/memory/long-term/example"]},{...envelope,run:"rechecked-run"});
    expect(verifiedWorkflowCapability("agent",capability,history,library)).toBe(true);
    expect(history.list(saved.name)[0]?.memoryRefs).toEqual(["openmausbot/memory/long-term/example"]);
    const changed = replaceWorkflowSkill({ name: saved.name, sha256: saved.sha256, workflow: { ...workflow, summary: "New revision" }, root: library });
    if ("error" in changed || "stale" in changed) throw new Error("replace failed");
    expect(verifiedWorkflowCapability("agent", capability, history, library)).toBe(false);
    expect(verifiedWorkflowCapability("agent", { ...capability, version: changed.sha256 }, history, library)).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("upgrades a confirmed revision once, preserves identity, and uses only configured resources", () => {
  const deps = fixture();
  const initial = resolveExecutionPlan(gpt, { needsCode: true, difficulty: "normal" }, deps);
  const revision = resolveResearchRevision(initial, "first", deps);
  expect(revision).toMatchObject({ agentSelection:gpt, difficulty:"medium", engine:"codex", revisionOf:"first",
    escalatedFrom:"normal", escalationUsed:true, selection:{...codex,effort:"medium"} });
  const again = resolveResearchRevision(revision,"second",deps);
  expect(again).toMatchObject({difficulty:"medium",escalationUsed:true,selection:{...codex,effort:"medium"}});
  expect(again.escalatedFrom).toBeUndefined();
  deps.snapshots.set("codex",{state:"unavailable",authenticated:false});
  expect(resolveResearchRevision(revision,"second",deps)).toMatchObject({blocked:"cli_account_unavailable"});
  deps.snapshots.set("codex",{state:"available",authenticated:true});
  deps.config.escalation=false;
  expect(resolveResearchRevision(initial,"first",deps)).toMatchObject({difficulty:"normal",escalationUsed:false});
});

it("does not call a workflow deterministic when its actual runner hands a judgement check back", () => {
  const workflow = {version:1 as const,summary:"Check a file",args:{},steps:[{id:"marker",kind:"file" as const,label:"Write marker",path:"result.txt",content:"actual"}]};
  expect(deterministicWorkflow(workflow)).toBe(true);
  expect(deterministicWorkflow({...workflow,steps:[{...workflow.steps[0]!,check:true}]})).toBe(false);
  expect(deterministicWorkflow({...workflow,steps:[{...workflow.steps[0]!,where:"yourComputer"}]})).toBe(false);
  expect(deterministicWorkflow({...workflow,steps:[{...workflow.steps[0]!,check:{says:"Exists",rule:{op:"exists"}}}]})).toBe(true);
});
