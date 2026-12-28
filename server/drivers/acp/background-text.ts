// One tool-free ACP exchange for memory upkeep: a fresh process and session, no MCP servers, an empty
// folder. It fails closed: any agent request, or any tool call it reports, ends the call.
import type { ModelCatalog, TextGenerationOptions, TextGenerationUsage } from "../../contracts.ts";
import type { BoxSpawnOptions, killCliTree, spawnCli } from "../../procs.ts";
import { acpCurrentModel, acpModelOption, acpPromptModel, acpReportedModels, assertAcpReportedModels } from "./config-options.ts";
import { assertModelAllowed, modelMismatch } from "../../agency/model-policy.ts";
import type { AcpSupport } from "./core.ts";

export const BACKGROUND_TEXT_TIMEOUT_MS = 120_000;
export const BACKGROUND_TEXT_MAX_CHARS = 200_000;
const MAX_STDOUT_BYTES = 4_000_000;

/** Only an unpinned fallback may lose its route and continue on the session default. */
function resolveOneShotModel(resolve: () => string | undefined, pinned: boolean): string | undefined {
  let resolved: string | undefined;
  try {
    resolved = resolve();
  } catch {
    // A resolver may include local configuration in its error. Report only the routing failure.
  }
  if (resolved?.trim()) return resolved;
  if (pinned) throw Object.assign(new Error("模型路由异常，无法解析指定型号，未发送请求。"),
    { code: "provider_model_mismatch", status: 409 });
  return undefined;
}

/** Resolves a one-shot turn model for drivers that accept it outside `selectModel` (for example `-m` and `session/set_model`). */
export function oneShotTurnModel(
  support: Pick<AcpSupport, "oneShotModel" | "selectModel">,
  env: Record<string, string | undefined>,
  options: TextGenerationOptions,
  models: ModelCatalog,
): string | undefined {
  const requested = options.model ?? options.fallback?.model;
  if (!support.oneShotModel || support.selectModel || !requested) return undefined;
  return resolveOneShotModel(() => support.oneShotModel?.(requested, env, models), !!options.model);
}

/** Sets a one-shot's env for the bot's own model, not the engine's default (a local model server may hold only the
 * model its chats run on), and returns that model for the session to pick. */
export function applyOneShotEnv(
  support: Pick<AcpSupport, "selectModel" | "resolveTurnModel" | "applyTurnEnv">,
  env: Record<string, string | undefined>,
  options: TextGenerationOptions,
  models: ModelCatalog,
  ctx: { fullAuto: false; cwd: string; threadId: string; mcpServers: []; model?: string },
): AcpOneShotInput["model"] {
  const selection = support.selectModel;
  const requestedModel = selection || ctx.model ? options.model ?? options.fallback?.model : undefined;
  const model = selection
    ? (requestedModel && requestedModel !== selection.agentDefault
      ? resolveOneShotModel(() => support.resolveTurnModel
        ? support.resolveTurnModel(requestedModel, env, models) : requestedModel, !!options.model)
      : undefined)
    : ctx.model;
  if (model) assertModelAllowed(model);
  support.applyTurnEnv?.(env, { ...ctx, noEngineImages: true, ...(model ? { model, requestedModel } : {}) });
  return model && selection ? { configId: selection.configId, id: model } : undefined;
}

export interface AcpOneShotInput {
  displayName: string;
  spawn: typeof spawnCli;
  kill: typeof killCliTree;
  /** Security: while the bot box is on, the engine runs in it, as a bot's turn does, so nothing it loads from a HOME a
   * bot can write runs outside the box. */
  box?: BoxSpawnOptions["box"];
  command: string;
  argv: string[];
  env: Record<string, string | undefined>;
  cwd: string;
  prompt: string;
  /** The model usage is booked to when the session names none. */
  defaultModel: string;
  /** A session option. Only an unpinned fallback may use a different session default. */
  model?: { configId: string; id: string } | undefined;
  /** Model applied outside `selectModel` (e.g. via argv or `configure`), used for usage attribution once configured. */
  configuredModel?: string;
  /** The driver interpreted the picker value as a request to leave model choice to the agent. */
  nativeDefault?: boolean;
  pickAuthMethod: (methods: Array<{ id?: string }>) => string | null;
  authMeta?: Record<string, unknown>;
  authRequired: boolean | "if-requested";
  loginNote: string;
  /** Whether a session/new refusal asks for a sign-in; it then fails with `loginNote`. */
  signInRefused?: (error: unknown) => boolean;
  clientCapabilitiesMeta?: Record<string, unknown>;
  configure?: (ctx: { request: (method: string, params: unknown, timeoutMs?: number) => Promise<any>; sessionId: string; session: any }) => Promise<void>;
  options?: TextGenerationOptions;
  timeoutMs?: number;
}

const REFUSAL = "OpenMausBot background text allows no tools, files, terminals or approvals.";

export function runAcpOneShot(input: AcpOneShotInput): Promise<string> {
  const { signal, onUsage } = input.options ?? {};
  const name = input.displayName;
  if (signal?.aborted) return Promise.reject(new Error(`${name} background call aborted`));
  return new Promise<string>((resolve, reject) => {
    const child = input.spawn(input.command, input.argv, { cwd: input.cwd, env: input.env, stdio: ["pipe", "pipe", "pipe"], botWork: true, ...(input.box ? { box: input.box } : {}) });
    let settled = false;
    let buffer = "";
    let received = 0;
    let output = "";
    let sessionId: string | null = null;
    let modelUpdate: unknown;
    let model: string | undefined;
    let usage: TextGenerationUsage | undefined;
    let nextId = 1;
    const pending = new Map<number, { method: string; resolve: (value: any) => void; reject: (error: Error) => void }>();

    const finish = async (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      for (const waiter of pending.values()) waiter.reject(error ?? new Error(`${name} background call closed`));
      pending.clear();
      // Windows keeps the session folder locked until the process exits.
      await input.kill(child).catch(() => undefined);
      if (usage) {
        try {
          onUsage?.(usage);
        } catch {
          error ??= new Error(`${name} usage callback failed`);
        }
      }
      if (error) reject(error);
      else if (!output.trim()) reject(new Error(`${name} background call returned no text`));
      else resolve(output.trim());
    };
    const abort = () => finish(new Error(`${name} background call aborted`));
    const timer = setTimeout(() => finish(new Error(`${name} background call timed out`)), input.timeoutMs ?? input.options?.timeoutMs ?? BACKGROUND_TEXT_TIMEOUT_MS);
    timer.unref?.();

    const send = (message: unknown) => {
      if (settled) return;
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      } catch {}
    };
    const request = (method: string, params: unknown): Promise<any> => new Promise((ok, fail) => {
      if (settled) return fail(new Error(`${name} background call closed`));
      const id = nextId++;
      pending.set(id, { method, resolve: ok, reject: fail });
      send({ jsonrpc: "2.0", id, method, params });
    });

    const onMessage = (msg: any) => {
      if (msg?.id !== undefined && msg.method === undefined) {
        const waiter = pending.get(msg.id);
        pending.delete(msg.id);
        if (!waiter) return;
        if (msg.error) waiter.reject(Object.assign(new Error(`${name} background ${typeof msg.error?.message === "string" ? msg.error.message.slice(0, 200) : "request failed"}`), { code: msg.error?.code, data: msg.error?.data }));
        else {
          // A response and a newer notification can arrive before the awaiting code resumes.
          if (waiter.method === "session/new" && typeof msg.result?.sessionId === "string") sessionId = msg.result.sessionId;
          if (waiter.method.startsWith("session/set_") && acpCurrentModel(msg.result, input.model?.configId)) modelUpdate = undefined;
          waiter.resolve(msg.result);
        }
        return;
      }
      if (msg?.id !== undefined && typeof msg.method === "string") {
        send(msg.method === "session/request_permission"
          ? { jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } }
          : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: REFUSAL } });
        finish(new Error(`${name} background call asked for ${msg.method}, which it may not use`));
        return;
      }
      if (msg?.method !== "session/update") return;
      if (sessionId !== null && msg.params?.sessionId !== undefined && msg.params.sessionId !== sessionId) return;
      const update = msg.params?.update;
      const kind = update?.sessionUpdate;
      if (kind === "config_option_update" && sessionId !== null && msg.params?.sessionId === sessionId &&
        msg.params?._meta?.isReplay !== true && acpCurrentModel(update, input.model?.configId)) modelUpdate = update;
      if (kind === "tool_call" || kind === "tool_call_update") {
        finish(new Error(`${name} background call tried to use a tool`));
        return;
      }
      if (kind === "agent_message_chunk") {
        const text = update?.content?.text;
        if (typeof text !== "string") return;
        output += text;
        if (output.length > BACKGROUND_TEXT_MAX_CHARS) finish(new Error(`${name} background answer exceeded its limit`));
      }
    };

    child.stdout.setEncoding("utf8");
    child.stderr.resume();
    child.on("error", (error) => finish(error instanceof Error ? error : new Error(String(error))));
    child.on("close", (code) => finish(new Error(`${name} background process exited ${code ?? "on a signal"}`)));
    child.stdout.on("data", (chunk: string) => {
      if (settled) return;
      received += chunk.length;
      if (received > MAX_STDOUT_BYTES) return finish(new Error(`${name} background output exceeded its limit`));
      buffer += chunk;
      let newline: number;
      while (!settled && (newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          // agents print banners and logs on stdout; only JSON lines count
          continue;
        }
        onMessage(msg);
      }
    });
    signal?.addEventListener("abort", abort, { once: true });

    (async () => {
      const init = await request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "openmausbot_memory", version: "1" },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...(input.clientCapabilitiesMeta ? { _meta: input.clientCapabilitiesMeta } : {}),
        },
      });
      const methods: Array<{ id?: string }> = Array.isArray(init?.authMethods) ? init.authMethods : [];
      const methodId = input.pickAuthMethod(methods);
      if (methodId) {
        try {
          await request("authenticate", { methodId, ...(input.authMeta ? { _meta: input.authMeta } : {}) });
        } catch {
          if (input.authRequired) throw new Error(input.loginNote);
        }
      } else if (input.authRequired === true) {
        throw new Error(input.loginNote);
      }
      const session = await request("session/new", { cwd: input.cwd, mcpServers: [] }).catch((error: unknown) => { throw input.signInRefused?.(error) ? new Error(input.loginNote) : error; });
      if (typeof session?.sessionId !== "string") throw new Error(`${name} background session/new returned no sessionId`);
      sessionId = session.sessionId;
      const wanted = input.model;
      const fallbackOnly = !input.options?.model && !!input.options?.fallback?.model;
      const requested = input.configuredModel ?? (fallbackOnly ? undefined : wanted?.id ?? (input.options?.model || undefined));
      const offered = wanted ? acpModelOption(session, wanted.configId) : undefined;
      let current = session;
      if (wanted && offered?.configId && offered.options.some(({ id }) => id === wanted.id)) {
        assertModelAllowed(wanted.id);
        const active = acpCurrentModel(modelUpdate ?? session, offered.configId);
        if (!active || modelMismatch(wanted.id, active)) {
          modelUpdate = undefined;
          const reply = await request("session/set_config_option", { sessionId, configId: offered.configId, value: wanted.id });
          // Some engines confirm a switch with an empty reply; one that names another model did not switch.
          const now = acpPromptModel(reply, { configId: offered.configId });
          if (modelMismatch(wanted.id, now)) throw new Error(`${name} background call did not switch to ${wanted.id} (still ${now})`);
          current = reply;
        }
        model = wanted.id;
      }
      await input.configure?.({ request: async (method, params) => {
        if (method === "session/set_model") modelUpdate = undefined;
        const reply = await request(method, params);
        if (method === "session/set_model" && params && typeof params === "object" && "modelId" in params && typeof params.modelId === "string") {
          current = reply;
          model = params.modelId;
        } else if (acpPromptModel(reply, { configId: wanted?.configId })) current = reply;
        return reply;
      }, sessionId: session.sessionId, session });
      const expected = input.nativeDefault ? undefined : requested ?? model;
      model = acpPromptModel(modelUpdate ?? current, { configId: wanted?.configId, confirmed: model, requested: expected,
        initial: init?._meta?.modelState?.currentModelId, configured: input.configuredModel ?? input.defaultModel });
      const result = await request("session/prompt", { sessionId, prompt: [{ type: "text", text: input.prompt }] });
      const receipts = acpReportedModels(result);
      const live = acpCurrentModel(modelUpdate, wanted?.configId);
      if (live) receipts.push(live);
      const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
      const tokens = (key: string) => count(result?.usage?.[key]) ?? count(result?._meta?.usage?.[key]) ?? count(result?._meta?.[key]);
      const inputTokens = tokens("inputTokens"), outputTokens = tokens("outputTokens");
      if (inputTokens !== undefined || outputTokens !== undefined) {
        usage = { model: receipts[0] ?? model ?? input.defaultModel, input: inputTokens, output: outputTokens };
      }
      assertAcpReportedModels(expected, receipts);
      if (result?.stopReason !== "end_turn") throw new Error(`${name} background call stopped: ${String(result?.stopReason ?? "unknown")}`);
      finish();
    })().catch((error: unknown) => finish(error instanceof Error ? error : new Error(String(error))));
  });
}
