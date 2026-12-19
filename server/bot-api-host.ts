import { CLI_DIFFICULTIES, type CliDifficulty } from "../shared/agent-cli-config.ts";
import { researchDataset, stageResearchDataset, researchSource, stageResearchRevision } from "./research-cli-workspace.ts";
import type { ExecutionPlan } from "./agent-execution.ts";
import { isProxied, networkPeer, ipcPeer } from "./request-auth.ts";
// The Bot API's two sides. Outside: `POST /hooks/api/bots/<id>/messages` on the webhook receiver, a bearer key, a
// message in, the bot's reply out; the turn it starts is outside work (the "api" trigger), so it never acts for the
// person, is told the message came from outside, and anything that needs an approval waits for the person in the thread.
// Inside: the app's routes to switch it on, mint a key and switch it off, open only to whoever may edit the bot.
// Security: the owner may mark a key as acting for them (`acts-as-owner`, off by default, owner only, never on a team's
// Cloud or a hosted workspace without the operator's policy). A thread such a key opens runs at the bot's own level with
// its saved allowances, as the owner's work, and is not outside; the never-list, the safety floor and the level's own
// holds still apply. That holds only while the key still acts as the owner and the server still allows it: otherwise the
// thread is fenced like any other API thread, and the key can't go on in it.
import { z } from "zod";
import { dirname, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

import { redactSecretsInText } from "../shared/redact.ts";
import { BOT_API_UPGRADE, botApiEndpoint, type BotApiAttachment, type BotApiReply } from "../shared/bot-api.ts";
import type { AdminActionRow } from "./admin-activity.ts";
import { BOT_API_MAX_MESSAGE_CHARS, BOT_API_MAX_PENDING, BotApiManager, botApiOwnerPrompt, botApiPrompt, withoutAttachmentTags, type BotApiAttempt, type BotApiStatus } from "./bot-api.ts";
import { personKey } from "./person-key.ts";
import type { RequestAuth } from "./request-auth.ts";
import { PASS, type RouteHandler } from "./routes/table.ts";
import { parseJson, schemaIssue, type JsonValue } from "./schema.ts";
import type { Message, Store, TaskRecord } from "./store.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PROFESSIONAL_TASK_MAX_BODY_BYTES, professionalTaskSchema, prepareProfessionalTask,
  professionalDigest, professionalDeadline, shadowAnalysisRequest, professionalReceipt, professionalTitle, professionalSummary, professionalModelSelection, type ProfessionalBindings, type ProfessionalTaskRecord, type ProfessionalInferenceInput, type ProfessionalInferenceResult, type ProfessionalTiming } from "./professional-task.ts";
import type { ModelSelection } from "./contracts.ts";
import { createHash } from "node:crypto";
import { bearerSecret, header, json, readRawBody, type IngressDoor } from "./webhook-ingress.ts";
import { ATTACHMENTS_DIR, deleteAttachment, saveImageUpload } from "./attachments.ts";
import { sniffRaster } from "./generated-image.ts";
import { MESSAGE_FILE_DOWNLOAD_MAX_BYTES, openMessageFile } from "./message-file.ts";

/** How long a call waits by default before answering "working" with its thread id. Under the 60 s that Fly's proxy is reported
 * (community.fly.io, staff replies, 2022-2024) to allow a connection with no bytes: a dropped answer would lose the thread id. */
export const BOT_API_DEFAULT_WAIT_MS = 50_000;
const BOT_API_MAX_WAIT_MS = 5 * 60_000;
const POLL_MS = 250;
const BOT_API_IMAGE_LIMIT = 5 * 1024 * 1024;
const PUBLIC_PATH = /^\/hooks\/api\/bots\/([\w-]{1,128})\/(messages|professional-tasks)(\/v1\/chat\/completions)?$/;
const APP_PATH = /^\/api\/bots\/([\w-]{1,128})\/bot-api(?:\/(new-key|acts-as-owner))?$/;

const callSchema = z.object({
  message: z.string().min(1).max(BOT_API_MAX_MESSAGE_CHARS),
  image: z.object({
    mime: z.enum(["image/jpeg", "image/png"]),
    base64: z.string().max(Math.ceil(BOT_API_IMAGE_LIMIT / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  }).strict().optional(),
  thread: z.string().regex(/^[\w-]{1,128}$/).optional(),
  /** Seconds to wait for the reply, for a caller that knows nothing in its path drops a quiet connection. */
  wait: z.number().min(0).max(BOT_API_MAX_WAIT_MS / 1000).optional(),
});
const switchSchema = z.object({ enabled: z.boolean() });

type TurnOutcome = { ok: boolean; text: string; cards?: unknown };

export interface BotApiTurnOptions {
  threadId: string;
  automationSource: "api";
  unattended: true;
  userMessage: Message;
  onSettled: (outcome: TurnOutcome) => void;
  onDispatchError: (message: string) => void;
}

export interface BotApiHostDeps {
  store: Pick<Store, "bot" | "tasks" | "taskByThread" | "createTask" | "patchTask" | "appendMessage" | "messagesFor" | "onChange" | "branchMessage" | "activeLeaf" | "setActiveLeaf"> & Partial<Pick<Store, "patchMessage">>;
  startTurn(botId: string, text: string, opts: BotApiTurnOptions): Promise<unknown>;
  threadBusy(botId: string, threadId: string): boolean;
  /** Whether a new turn would start now, before anything is written. */
  canStart(botId: string, threadId: string): boolean;
  /** This bot's AI can run a turn with no shell and no tools; one that can't doesn't take a call. */
  canConfine(botId: string): boolean;
  /** A thread the API opened whose turn never started. */
  discard?(botId: string, threadId: string): void;
  /** False on a plan that doesn't include the Bot API; asked on every call, so an upgrade counts at once. Absent: included. */
  included?(): boolean;
  /** A thread the API just opened: whose it is on a Cloud. */
  opened?(threadId: string): void;
  /** The webhook receiver's public base, as the app advertises it for webhooks. */
  hooksBaseUrl(): string;
  /** Why this person may not change the bot's API; null when they may. */
  manageRefusal(auth: RequestAuth, botId: string): string | null;
  /** The same claim a webhook delivery makes on arrival (wakes, moves, maintenance). */
  claimRequest?(): () => void;
  /** Settings → Activity on a Team Cloud. */
  record?(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
  /** Whether a key may act as the owner here. Absent: never. */
  actsAsOwner?: {
    /** This server allows it now: one person's own, or a hosted workspace under the operator's policy. Asked on every call. */
    available(): boolean;
    /** Why this person may not mark a key; null for the owner. */
    refusal(auth: RequestAuth): string | null;
  };
  professional?: {
    bindings(): ProfessionalBindings;
    researchService?(req: IncomingMessage): boolean;
    researchPlan?(botId: string, tier: CliDifficulty, revision?: { previous: ExecutionPlan; taskId: string }): ExecutionPlan | undefined;
    researchWorkspace?(botId: string, threadId: string): string;
    stopResearch?(botId: string, threadId: string): Promise<void>;
    checkSelection(selection: ModelSelection): boolean;
    canDirect?(selection: ModelSelection, mode?: "direct" | "native"): boolean;
    usageLimit?(selection: ModelSelection): Promise<{ resetsAt?: number } | null>;
    runDirect?(botId: string, threadId: string, selection: ModelSelection, input: ProfessionalInferenceInput): Promise<ProfessionalInferenceResult>;

  };
  manager?: BotApiManager;
  waitMs?: number;
}

/** `detail` is kept with the call for the person; the caller only ever gets `message`, so no engine error, path or
 * internal wording leaves through the door. */
function fail(status: number, message: string, detail?: string): never {
  throw Object.assign(new Error(message), { status, detail, forCaller: true });
}

/** Words written for a caller, or the fixed ones: an unexpected error's own text could name anything. */
function callerWords(error: unknown): string {
  return z.object({ forCaller: z.literal(true), message: z.string() }).safeParse(error).data?.message ?? COULD_NOT_ANSWER;
}

const COULD_NOT_ANSWER = "The bot could not answer. Open this thread in the app to see why.";
const BUSY = "The bot is busy. Try again soon.";
const CAPPED = "This bot has reached a usage cap its owner set, so it takes no new calls for now.";
const CANNOT_CONFINE = "This bot's AI can't take Bot API calls. Choose another AI for this bot.";
const NO_LONGER_OWNER = "This thread was opened with a key that acted as the bot's owner, and the key no longer does. Start a new thread.";
const ACTS_AS_OWNER_NEVER = "A key can't act as the owner here.";

function detailOf(error: unknown): string {
  const parsed = z.object({ detail: z.string() }).safeParse(error);
  return redactSecretsInText(parsed.success ? parsed.data.detail : error instanceof Error ? error.message : String(error));
}

const minter = (auth: RequestAuth) => (auth.kind === "session" ? personKey(auth.session) : undefined);

function statusOf(error: unknown): number {
  const parsed = z.object({ status: z.number().int() }).safeParse(error);
  return parsed.success ? parsed.data.status : 500;
}

/** A card the bot put to the person and nobody has answered: the call stops there. */
function pendingCard(lines: readonly Message[]): boolean {
  return lines.some((line) => line.card?.requestId !== undefined && !line.card.answered && !line.card.dismissed);
}

function replyText(lines: readonly Message[]): string {
  return redactSecretsInText(lines.filter((line) => line.role === "bot" && line.kind === "text" && typeof line.text === "string" && line.text.trim())
    .map((line) => line.text!.trim()).join("\n\n"));
}

function replyAttachments(lines: readonly Message[]): BotApiAttachment[] {
  return lines.flatMap(line => line.role !== "bot" ? [] : (line.attachments ?? []).flatMap((a, index) =>
    (a.kind === "image" && !a.fromTool) || a.kind === "file"
      ? [{ message: line.id, index, kind: a.kind, mime: a.mime, ...(a.name ? { name: a.name } : {}) }]
      : [])).slice(0, 8);
}

/** The image a caller sent with a line, read from the line's own attachment record and only from the uploads folder:
 * the words around it are the caller's, so a tag typed there is never taken for one. */
function callerImage(line: Message): { kind: "image"; path: string; mime: string } | null {
  if (line.via !== "api" || line.role !== "user") return null;
  const image = line.attachments?.find((attachment) => attachment.kind === "image");
  return image && resolve(dirname(image.path)) === resolve(ATTACHMENTS_DIR) ? { kind: "image", path: image.path, mime: image.mime } : null;
}

/** The engine's image tag for an upload; also shown under the caller's words in the app. */
const imageTag = (path: string) => `\n\n<attached-image path="${path.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}" />`;

function finishedReply(lines: readonly Message[], thread: string): Extract<BotApiReply, { reply: string }> {
  const attachments = replyAttachments(lines);
  return { reply: replyText(lines), thread, ...(attachments.length ? { attachments } : {}) };
}

function replySegment(lines: readonly Message[], afterId: string): Message[] {
  const rest = lines.slice(lines.findIndex((line) => line.id === afterId) + 1);
  const next = rest.findIndex((line) => line.role === "user");
  return next === -1 ? rest : rest.slice(0, next);
}

export function createBotApiHost(deps: BotApiHostDeps) {
  const manager = deps.manager ?? new BotApiManager();
  const waitMs = deps.waitMs ?? BOT_API_DEFAULT_WAIT_MS;
  /** Turns the API started that have not settled, per bot: the pending cap counts these. */
  const running = new Map<string, Set<string>>();
  const professionalStarting = new Set<string>();
  deps.store.onChange((change) => { if (change.type === "bot.deleted") manager.removeForBot(change.botId); });

  const included = () => deps.included?.() !== false;
  /** The key acts as the owner, and this server allows that now. */
  const asOwner = (botId: string) => manager.actsAsOwner(botId) && deps.actsAsOwner?.available() === true;
  const pendingFor = (botId: string) => {
    const set = running.get(botId);
    for (const threadId of set ?? []) if (!professionalStarting.has(threadId) && !deps.threadBusy(botId, threadId)) set!.delete(threadId);
    return set?.size ?? 0;
  };
  const markRunning = (botId: string, threadId: string, on: boolean) => {
    const set = running.get(botId) ?? new Set<string>();
    if (on) set.add(threadId); else set.delete(threadId);
    if (set.size) running.set(botId, set); else running.delete(botId);
  };

  /** The thread as the caller sees it now: only what answers the caller's own last message, up to the next thing anyone
   * else typed there. A person's words and the bot's answers to them stay in the app. */
  function latestApiReply(threadId: string): Message[] {
    const lines = deps.store.messagesFor(threadId);
    const last = lines.findLastIndex((line) => line.role === "user" && line.via === "api");
    return last < 0 ? [] : replySegment(lines, lines[last]!.id);
  }

  function threadState(botId: string, threadId: string): BotApiReply {
    const after = latestApiReply(threadId);
    if (pendingCard(after)) return { thread: threadId, status: "needs_approval" };
    if (deps.threadBusy(botId, threadId)) return { thread: threadId, status: "working" };
    return finishedReply(after, threadId);
  }

  async function runCall(botId: string, call: z.output<typeof callSchema>, turnStarted: () => void, keyAsOwner: boolean): Promise<{ status: number; body: BotApiReply }> {
    const store = deps.store;
    let threadId = call.thread;
    // A thread keeps what it was opened as: a fenced one stays fenced whatever the key does now.
    let owned = keyAsOwner;
    if (threadId !== undefined) {
      const task = store.taskByThread(botId, threadId);
      // Only a thread this API opened: the caller never writes into the person's own conversations.
      if (!task || task.botApi !== true || task.professionalTask) fail(404, "no such thread");
      owned = task.botApiAsOwner === true;
      if (owned && !keyAsOwner) fail(403, NO_LONGER_OWNER);
      if (deps.threadBusy(botId, threadId)) return { status: 409, body: { thread: threadId, status: "working" } };
    }
    if (!deps.canStart(botId, threadId ?? "")) fail(409, BUSY, "The bot already had as many conversations going as it may");
    const message = withoutAttachmentTags(call.message);
    let imageLine = "";
    let imagePath: string | undefined;
    let recordedImagePath: string | undefined;
    let opened = false;
    let userMessage: Message;
    try {
      if (call.image) {
        const bytes = Buffer.from(call.image.base64, "base64");
        if (!bytes.length || bytes.length > BOT_API_IMAGE_LIMIT || sniffRaster(bytes) !== call.image.mime) {
          fail(400, "Invalid image");
        }
        const stored = await saveImageUpload(bytes, call.image.mime);
        imagePath = stored.path;
        imageLine = imageTag(stored.path);
        if (threadId !== undefined && deps.threadBusy(botId, threadId)) return { status: 409, body: { thread: threadId, status: "working" } };
        if (!deps.canStart(botId, threadId ?? "")) fail(409, BUSY, "The bot already had as many conversations going as it may");
        if (pendingFor(botId) >= BOT_API_MAX_PENDING) fail(409, BUSY, `The bot is busy: ${BOT_API_MAX_PENDING} calls are still being answered`);
      }
      if (threadId === undefined) {
        // Asks from the start, with none of the bot's saved allowances: nothing may answer an approval for an outside caller.
        // A key acting as the owner opens it at the bot's own level with its saved allowances instead, as the owner's work.
        const task = store.createTask(botId, message.slice(0, 80), false, undefined, undefined, owned ? undefined : "ask", undefined, undefined, (created) => deps.opened?.(created.threadId));
        if (!task) fail(404, "no such bot");
        threadId = task.threadId;
        opened = true;
        store.patchTask(botId, threadId, owned ? { botApi: true, botApiAsOwner: true } : { botApi: true, outside: true });
      }
      userMessage = store.appendMessage(threadId, { role: "user", kind: "text", text: message + imageLine, via: "api", ...(imagePath && call.image ? { attachments: [{ kind: "image" as const, path: imagePath, mime: call.image.mime }] } : {}), ...(owned ? { apiAsOwner: true as const } : {}) });
      recordedImagePath = imagePath;
      imagePath = undefined;
    } finally {
      if (imagePath) deleteAttachment(imagePath);
    }
    const receivedAt = Date.now();
    const after = () => replySegment(store.messagesFor(threadId!), userMessage.id);
    let settled: TurnOutcome | undefined;
    let dispatchError: string | undefined;
    markRunning(botId, threadId, true);
    try {
      await deps.startTurn(botId, (owned ? botApiOwnerPrompt(message) : botApiPrompt(message, receivedAt)) + imageLine, {
        threadId, automationSource: "api", unattended: true, userMessage,
        onSettled: (outcome) => { settled = outcome; markRunning(botId, threadId!, false); },
        onDispatchError: (message) => { dispatchError = message; markRunning(botId, threadId!, false); },
      });
    } catch (error) {
      markRunning(botId, threadId, false);
      if (opened && deps.discard) { deps.discard(botId, threadId); if (recordedImagePath) deleteAttachment(recordedImagePath); }
      const capped = z.object({ code: z.literal("spend_cap"), message: z.string(), resetsAt: z.number().optional() }).safeParse(error);
      if (capped.success) throw Object.assign(new Error(capped.data.resetsAt === undefined ? CAPPED : `${CAPPED} Try again after ${new Date(capped.data.resetsAt).toISOString()}.`), { status: 429, forCaller: true, detail: capped.data.message, retryAt: capped.data.resetsAt });
      const busy = z.object({ code: z.enum(["thread_busy", "thread_limit"]) }).safeParse(error).success;
      fail(busy ? 409 : 502, busy ? BUSY : COULD_NOT_ANSWER, error instanceof Error ? error.message : String(error));
    }
    turnStarted();
    const deadline = Date.now() + (call.wait === undefined ? waitMs : call.wait * 1000);
    for (;;) {
      if (dispatchError !== undefined) fail(502, COULD_NOT_ANSWER, dispatchError);
      if (settled) break;
      if (pendingCard(after())) return { status: 202, body: { thread: threadId, status: "needs_approval" } };
      if (Date.now() >= deadline) return { status: 202, body: { thread: threadId, status: "working" } };
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    if (pendingCard(after())) return { status: 202, body: { thread: threadId, status: "needs_approval" } };
    if (!settled.ok) fail(502, COULD_NOT_ANSWER, settled.text);
    return { status: 200, body: finishedReply(after(), threadId) };
  }

  /** Retry, pressed in the app, on a line a caller sent: the same words go again as the caller's, framed, fenced and counted
   * as the call was, so the thread stays the API's and a status read reports the retried turn. Null for any other line,
   * which the app retries as an ordinary edit. */
  async function retry(botId: string, threadId: string, source: Message, sendId?: string): Promise<Message | null> {
    const store = deps.store;
    const task = store.taskByThread(botId, threadId);
    if (source.via !== "api" || source.role !== "user" || typeof source.text !== "string" || task?.botApi !== true || task.professionalTask) return null;
    // Never upgraded: a thread opened as the owner's work runs as theirs only while the key still acts as the owner.
    const owned = task.botApiAsOwner === true && asOwner(botId);
    const message = source.text.trim();
    // Security: the image comes from the line's attachment record, never from its text, which holds the caller's words.
    const image = callerImage(source), imageLine = image ? imageTag(image.path) : "";
    const shown = imageLine.trim(), words = shown && message.endsWith(shown) ? message.slice(0, -shown.length).trimEnd() : message;
    const leafBefore = store.activeLeaf(threadId), rewoundBefore = task.rewound;
    const userMessage = store.branchMessage(threadId, source.id, message, sendId, undefined, undefined, { via: "api", ...(image ? { attachments: [image] } : {}), ...(owned ? { apiAsOwner: true as const } : {}) });
    if (!userMessage) return null;
    store.patchTask(botId, threadId, { rewound: true });
    markRunning(botId, threadId, true);
    try {
      await deps.startTurn(botId, (owned ? botApiOwnerPrompt(words) : botApiPrompt(words, source.at)) + imageLine, {
        threadId, automationSource: "api", unattended: true, userMessage,
        onSettled: () => markRunning(botId, threadId, false),
        onDispatchError: () => markRunning(botId, threadId, false),
      });
    } catch (error) {
      // A turn that never started leaves the conversation on the branch the person was reading. The line stays, as a
      // refused call's does, so a status read answers it with no reply.
      markRunning(botId, threadId, false);
      if (leafBefore) store.setActiveLeaf(threadId, leafBefore);
      store.patchTask(botId, threadId, { rewound: rewoundBefore });
      throw error;
    }
    return userMessage;
  }

  function professionalState(botId: string, task: TaskRecord) {
    const record = task.professionalTask!;
    if (record.state !== "running") return professionalReceipt(record, task.threadId);
    if (pendingCard(deps.store.messagesFor(task.threadId))) return professionalReceipt(record, task.threadId, "needs_approval");
    if (professionalStarting.has(task.threadId) || deps.threadBusy(botId, task.threadId)) return professionalReceipt(record, task.threadId);
    const interrupted: ProfessionalTaskRecord = {
      ...record, state: "failed", error: "professional_execution_unconfirmed",
      ...(record.timing ? { timing: { ...record.timing, reconciledAt: Date.now() } } : {}),
    };
    deps.store.patchTask(botId, task.threadId, { professionalTask: interrupted });
    markRunning(botId, task.threadId, false);
    return professionalReceipt(interrupted, task.threadId);
  }

  function recoverProfessionalTasks(botId: string) {
    for (const task of deps.store.tasks(botId)) {
      if (task.professionalTask?.state === "running") professionalState(botId, task);
    }
  }

  async function shadowReply(botId: string, res: ServerResponse, thread: string, deadline: number) {
    // The old client expects one synchronous response. The stored professional
    // receipt remains authoritative even if the connection drops.
    const until = Math.min(deadline, Date.now() + BOT_API_MAX_WAIT_MS);
    while (!res.destroyed && Date.now() < until) {
      const task = deps.store.taskByThread(botId, thread);
      if (!task?.professionalTask) return json(res, 404, { error: "professional_task_not_found" });
      const receipt = professionalState(botId, task);
      if (receipt.state === "running") {
        await new Promise(resolve => setTimeout(resolve, POLL_MS));
        continue;
      }
      const usage = receipt.usage;
      if (receipt.state !== "completed" || !usage || receipt.routed_model !== receipt.selected_model ||
          (receipt.actual_model !== null && receipt.actual_model !== receipt.selected_model))
        return json(res, receipt.error === "professional_usage_limit" ? 429 : 502, {
          error: receipt.error ?? "professional_shadow_unconfirmed", task_id: receipt.task_id,
          ...(receipt.timing?.limitResetsAt ? { reset_at: receipt.timing.limitResetsAt } : {}),
        });
      return json(res, 200, {
        id: receipt.task_id, model: receipt.routed_model, actual_model: receipt.actual_model,
        choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(receipt.result) },
          finish_reason: receipt.finish_reason }],
        usage: { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens,
          total_tokens: usage.input_tokens + usage.output_tokens },
      });
    }
    if (!res.destroyed) return json(res, 504, { error: "professional_shadow_deadline" });
  }

  async function professionalCall(botId: string, req: IncomingMessage, res: ServerResponse, url: URL, shadow: boolean) {
    const receivedAt = Date.now();
    const find = (id: string) => deps.store.tasks(botId).find(task => task.professionalTask?.taskId === id);
    const local = !isProxied(req) && !networkPeer(req) && !ipcPeer(req);
    const serviceResearch = local && deps.professional?.researchService?.(req) === true;
    const ownerResearch = () => local && (serviceResearch || asOwner(botId)) && Boolean(deps.professional?.researchPlan && deps.professional.researchWorkspace);
    // Existing receipts belong to the authenticated bot, not its current
    // model bindings. Disabling/changing a binding must not erase auditability.
    if (req.method === "GET" && url.searchParams.get("capabilities") !== "1") {
      const task = find(url.searchParams.get("task_id") ?? "");
      if (!task) return json(res, 404, { error: "professional_task_not_found" });
      if (task.professionalTask!.researchInput && !ownerResearch()) return json(res, 403, { error: "professional_research_owner_required" });
      const expected = header(req, "x-omb-request-sha256");
      if (expected && task.professionalTask!.requestSha256 !== expected) return json(res, 409, { error: "professional_task_conflict" });
      const receipt = professionalState(botId, task);
      return json(res, receipt.state === "running" || receipt.state === "needs_approval" ? 202 : 200, receipt);
    }
    const researchBinding = (original: ProfessionalBindings[string], tier: "normal" | "complex", difficulty: CliDifficulty = tier, revision?: { previous: ExecutionPlan; taskId: string }) => {
      const plan = deps.professional?.researchPlan?.(botId, difficulty, revision);
      if (!plan?.selection || plan.blocked || plan.level !== "L2") return { plan, model: undefined };
      const selection = plan.selection, budget = original[tier];
      return { plan, model: { ...budget, instance_id: selection.instanceId, model: selection.model,
        execution_mode: "bot_turn" as const, reasoning_effort: selection.effort, variant: selection.variant } };
    };
    if (req.method === "POST" && url.searchParams.get("cancel") === "1") {
      const task = find(url.searchParams.get("task_id") ?? "");
      if (!task?.professionalTask?.researchInput) return json(res, 404, { error: "professional_task_not_found" });
      if (!ownerResearch() || !deps.professional?.stopResearch) return json(res, 403, { error: "professional_research_owner_required" });
      if (task.professionalTask.state === "running") {
        await deps.professional.stopResearch(botId, task.threadId);
        const latest = deps.store.taskByThread(botId, task.threadId)?.professionalTask;
        if (latest && latest.state !== "completed") deps.store.patchTask(botId, task.threadId, { professionalTask: { ...latest, state: "failed", error: "professional_research_cancelled" } });
        professionalStarting.delete(task.threadId);
        markRunning(botId, task.threadId, false);
      }
      return json(res, 200, professionalState(botId, deps.store.taskByThread(botId, task.threadId) ?? task));
    }
    let binding: ProfessionalBindings[string] | undefined;
    try { binding = deps.professional?.bindings()[botId]; }
    catch { return json(res, 503, { error: "professional_binding_invalid" }); }
    if (!binding) return json(res, 403, { error: "professional_tasks_not_enabled" });
    if (req.method === "GET") {
      if (url.searchParams.get("capabilities") === "1") {
        if (url.searchParams.get("execution") === "research_code") {
          if (binding.role !== "research" || !ownerResearch()) return json(res, 403, { error: "professional_research_owner_required" });
          const difficulty = url.searchParams.get("difficulty");
          if (difficulty !== null && !CLI_DIFFICULTIES.includes(difficulty as CliDifficulty)) return json(res, 400, { error: "professional_invalid_request" });
          const previousId = url.searchParams.get("revision_of");
          const previous = previousId ? find(previousId)?.professionalTask : undefined;
          if (previousId && (!serviceResearch || previous?.state !== "completed" || !previous.researchInput || !previous.executionPlan))
            return json(res, 409, { error: "professional_research_previous_source_invalid" });
          const revision = previousId && previous?.executionPlan ? { previous: previous.executionPlan, taskId: previousId } : undefined;
          const capability = (name: "normal" | "complex"): JsonValue => {
            const {plan, model} = researchBinding(binding!, name, difficulty === null ? name : difficulty as CliDifficulty, revision);
            return model ? JSON.parse(JSON.stringify({ ...model, available: true, execution_plan: plan })) as JsonValue : { available: false, error: plan?.blocked ?? "cli_tier_not_configured" };
          };
          return json(res, 200, { protocol: "omb.professional-task.v1", role: binding.role, market_type: binding.market_type ?? "CRYPTO",
            normal: capability("normal"), complex: capability("complex"), max_body_bytes: PROFESSIONAL_TASK_MAX_BODY_BYTES });
        }
        const tier = async (model: ProfessionalBindings[string]["normal"]) => {
          const selection = professionalModelSelection(model);
          const mode = model.execution_mode;
          const native = mode === "direct" || mode === "native";
          const available = native ? deps.professional!.canDirect?.(selection, mode)
            : deps.professional!.checkSelection(selection);
          const limited = native && available && await deps.professional!.usageLimit?.(selection)
            .catch(() => "unknown" as const);
          return {
            ...model, available: available === true && !limited,
            ...(limited === "unknown" ? { error: "professional_usage_unconfirmed" }
              : limited ? { error: "professional_usage_limit", ...(limited.resetsAt ? { reset_at: limited.resetsAt } : {}) } : {}),
            provider_native_schema_requested: native,
            provider_output_limit_requested: model.execution_mode === "direct",
            provider_model_identity_required: model.execution_mode === "direct",
            provider_usage_required: native,
          };
        };
        const [normal, complex] = await Promise.all([tier(binding.normal), tier(binding.complex)]);
        return json(res, 200, { protocol: "omb.professional-task.v1", role: binding.role,
          ...(binding.market_type === "US_EQUITY" ? { market_type: binding.market_type } : {}),
          normal, complex,
          max_body_bytes: PROFESSIONAL_TASK_MAX_BODY_BYTES, provider_native_schema: false,
          provider_output_limit_enforced: false, actual_model_reported: false });
      }
      return json(res, 400, { error: "professional_invalid_request" });
    }
    let request: ReturnType<typeof professionalTaskSchema.parse>;
    let shadowDeadline: number | undefined;
    let requestSha256: string;
    try {
      if (!header(req, "content-type")?.toLowerCase().includes("json")) return json(res, 415, { error: "professional_json_required" });
      const raw = await readRawBody(req, PROFESSIONAL_TASK_MAX_BODY_BYTES);
      requestSha256 = createHash("sha256").update(raw).digest("hex");
      if (shadow) {
        if (binding.role !== "analysis" || binding.market_type === "US_EQUITY" ||
            !["native", "direct"].includes(binding.normal.execution_mode ?? ""))
          return json(res, 403, { error: "professional_shadow_unavailable" });
        const parsed = shadowAnalysisRequest(botId, parseJson(raw));
        request = parsed.request;
        shadowDeadline = parsed.deadline;
      } else request = professionalTaskSchema.parse(parseJson(raw));
    } catch (error) {
      const code = z.object({ professionalCode: z.string() }).safeParse(error);
      if (code.success) return json(res, statusOf(error), { error: code.data.professionalCode });
      return json(res, statusOf(error) === 413 ? 413 : 400, { error: "professional_invalid_request" });
    }
    const existing = find(request.task_id);
    if (existing) {
      if (existing.professionalTask!.researchInput && !ownerResearch()) return json(res, 403, { error: "professional_research_owner_required" });
      if (existing.professionalTask!.digest !== professionalDigest(request)) return json(res, 409, { error: "professional_task_conflict" });
      if (shadowDeadline) return shadowReply(botId, res, existing.threadId, shadowDeadline);
      const receipt = professionalState(botId, existing);
      return json(res, receipt.state === "running" || receipt.state === "needs_approval" ? 202 : 200, receipt);
    }
    let plan: ExecutionPlan | undefined, dataset: string | undefined, cwd: string | undefined, previousCode: string | undefined;
    if (request.research_input) {
      if (request.role !== "research" || binding.role !== "research" || request.business_ref?.kind !== "research_job" || !ownerResearch())
        return json(res, 403, { error: "professional_research_owner_required" });
      let revision: { previous: ExecutionPlan; taskId: string } | undefined;
      if (request.research_input.previous_task_id) {
        const prior = find(request.research_input.previous_task_id)?.professionalTask;
        const input = prior?.researchInput;
        const code = z.object({ code: z.string() }).safeParse(prior?.result);
        if (prior?.state !== "completed" || prior.role !== "research" || !input || !code.success ||
            prior.businessRef?.id !== request.business_ref.id || input.dataset_id !== request.research_input.dataset_id ||
            input.data_hash !== request.research_input.data_hash || input.account_id !== request.research_input.account_id ||
            input.training_cutoff !== request.research_input.training_cutoff)
          return json(res, 409, { error: "professional_research_previous_source_invalid" });
        previousCode = code.data.code;
        if (request.research_input.repair_failure) {
          if (!serviceResearch || !prior.executionPlan) return json(res, 409, { error: "professional_research_previous_source_invalid" });
          revision = { previous: prior.executionPlan, taskId: prior.taskId };
          if (deps.store.tasks(botId).some(task => task.professionalTask?.researchInput?.repair_failure &&
            task.professionalTask.researchInput.previous_task_id === prior.taskId))
            return json(res, 409, { error: "professional_research_revision_already_dispatched" });
        }
      }
      const route = researchBinding(binding, request.complexity, request.research_input.difficulty, revision);
      if (!route.model || !route.plan) return json(res, 409, { error: route.plan?.blocked ?? "cli_tier_not_configured" });
      plan = route.plan;
      binding = { ...binding, [request.complexity]: route.model };
      try { dataset = researchDataset(request.research_input, request.scope); }
      catch { return json(res, 409, { error: "professional_research_input_invalid" }); }
    }
    let prepared: ReturnType<typeof prepareProfessionalTask>;
    try {
      const history = binding?.[request.complexity].execution_mode === "direct"
        ? deps.store.tasks(botId).flatMap(task => task.professionalTask ? [task.professionalTask] : []) : [];
      prepared = prepareProfessionalTask(request, binding, history);
    } catch (error) {
      const code = z.object({ professionalCode: z.string() }).safeParse(error);
      return json(res, code.success ? statusOf(error) : 400, { error: code.success ? code.data.professionalCode : "professional_invalid_request" });
    }
    const mode = prepared.record.executionMode;
    prepared.record.requestSha256 = requestSha256;
    const direct = mode === "direct" || mode === "native";
    const deadlineAt = shadowDeadline ?? professionalDeadline(request, header(req, "x-omb-deadline-ms") ?? undefined);
    const timing: ProfessionalTiming = { receivedAt, deadlineAt };
    if (deadlineAt !== undefined && deadlineAt <= Date.now()) return json(res, 409, { error: "professional_deadline_exceeded" });
    const available = plan ? true : direct ? deps.professional!.runDirect && deps.professional!.canDirect?.(prepared.record.selection, mode) : deps.professional!.checkSelection(prepared.record.selection);
    if (!available) return json(res, 409, { error: "professional_model_unavailable" });
    if (!deps.canStart(botId, "") || pendingFor(botId) >= BOT_API_MAX_PENDING) return json(res, 409, { error: "professional_bot_busy" });
    if (!manager.admit(botId)) return json(res, 429, { error: "professional_rate_limited" });

    timing.dispatchedAt = Date.now();
    prepared.record.timing = { ...timing };
    const task = deps.store.createTask(botId, professionalTitle(request), false, undefined, undefined,
      plan && !serviceResearch && plan.agentSelection.instanceId === plan.selection?.instanceId ? undefined : "ask", prepared.record.selection, undefined, created => deps.opened?.(created.threadId));
    if (!task) return json(res, 404, { error: "professional_bot_not_found" });
    const thread = task.threadId;
    if (plan && dataset && request.research_input) {
      try {
        cwd = deps.professional!.researchWorkspace!(botId, thread);
        stageResearchDataset(dataset, cwd, request.research_input);
        if (previousCode !== undefined) stageResearchRevision(cwd, request.research_input, previousCode);
      } catch {
        deps.discard?.(botId, thread);
        return json(res, 409, { error: "professional_research_input_invalid" });
      }
      prepared.record.executionPlan = plan;
      if (serviceResearch) prepared.record.researchService = true;
    }
    deps.store.patchTask(botId, thread, { botApi: true, ...(plan ? { ...(serviceResearch ? {} : { botApiAsOwner: true as const }), cwd, nativeExecution: plan } : { outside: true }),
      modelSelection: prepared.record.selection, professionalTask: prepared.record });
    professionalStarting.add(thread);
    markRunning(botId, thread, true);
    const settle = (ok: boolean, text: string, failure?: unknown) => {
      professionalStarting.delete(thread);
      markRunning(botId, thread, false);
      const current = deps.store.taskByThread(botId, thread)?.professionalTask;
      if (!current || current.state !== "running" || pendingCard(deps.store.messagesFor(thread))) return;
      const next: ProfessionalTaskRecord = { ...current, state: "failed", timing: { ...timing, finishedAt: Date.now() } };
      if (!ok) {
        next.error = "professional_execution_failed";
        if (failure instanceof Error) next.errorDetail = redactSecretsInText(failure.message).slice(0, 360);
      }
      else if (deadlineAt !== undefined && Date.now() >= deadlineAt) next.error = "professional_deadline_exceeded";
      else if (current.routedModel && current.routedModel !== current.selection.model) next.error = "professional_routed_model_mismatch";
      else {
        try {
          next.result = prepared.validateReply(cwd && request.research_input ? JSON.stringify({ code: researchSource(cwd, request.research_input) }) : redactSecretsInText(text));
          next.state = "completed";
        } catch (error) {
          const code = z.object({ professionalCode: z.string() }).safeParse(error);
          next.error = code.success ? code.data.professionalCode : error instanceof Error && /^professional_research_(input_changed|source_missing)$/.test(error.message) ? error.message : "professional_invalid_result";
        }
      }
      deps.store.patchTask(botId, thread, { professionalTask: next });
      const result = deps.store.messagesFor(thread).findLast(m => m.role === "bot" && m.kind === "text" && m.text?.trim() === text.trim());
      const summary = { professionalLine: "result" as const, text: withoutAttachmentTags(professionalSummary(next)) };
      if (result && deps.store.patchMessage) deps.store.patchMessage(thread, result.id, summary);
      else deps.store.appendMessage(thread, { role: "bot", kind: "text", ...summary });
    };
    if (direct) {
      try {
        deps.store.appendMessage(thread, { role: "user", kind: "text", text: professionalTitle(request), professionalLine: "request", via: "api" });
        const tier = binding[request.complexity];
        void deps.professional!.runDirect!(botId, thread, prepared.record.selection, {
          timing,
          model: request.expected_model,
          messages: request.scope
            ? [{ role: "system", content: "Authorized quant scope: " + JSON.stringify(request.scope) }, ...prepared.messages]
            : prepared.messages,
          responseSchema: request.response_schema,
          outputReserveTokens: prepared.record.budget.outputReserveTokens, outputTokenParameter: tier.output_token_parameter ?? "max_tokens",
          reasoningEffort: tier.variant ?? tier.reasoning_effort,
        }).then(result => {
          const current = deps.store.taskByThread(botId, thread)?.professionalTask;
          if (!current || current.state !== "running") return;
          // The terminal result and its usage must be persisted together.
          // A crash between writing usage and settling used to lose a valid
          // provider receipt. Transcript materialization is secondary.
          const next: ProfessionalTaskRecord = {
            ...current, routedModel: request.expected_model, actualModel: result.actualModel,
            timing: { ...timing, finishedAt: Date.now(), ...(result.limitResetsAt ? { limitResetsAt: result.limitResetsAt } : {}) },
            finishReason: result.finishReason, terminalUsage: result.usage,
            usageScope: result.usageScope, providerTurnCount: result.providerTurnCount,
            state: "failed",
          };
          if (!result.error && deadlineAt !== undefined && Date.now() >= deadlineAt) {
            next.error = "professional_deadline_exceeded";
          } else if (result.error) {
            next.error = result.error;
            if (result.errorDetail) next.errorDetail = redactSecretsInText(result.errorDetail).slice(0, 360);
          }
          else {
            try {
              next.result = prepared.validateReply(redactSecretsInText(result.text));
              next.state = "completed";
            } catch (error) {
              const code = z.object({ professionalCode: z.string() }).safeParse(error);
              next.error = code.success ? code.data.professionalCode : "professional_invalid_result";
            }
          }
          deps.store.patchTask(botId, thread, { professionalTask: next });
          deps.store.appendMessage(thread, { role: "bot", kind: "text", professionalLine: "result", text: withoutAttachmentTags(professionalSummary(next)) });
        }).catch((error) => settle(false, "", error)).finally(() => {
          professionalStarting.delete(thread);
          markRunning(botId, thread, false);
        });
      } catch { settle(false, ""); }
      const receipt = professionalState(botId, deps.store.taskByThread(botId, thread) ?? task);
      manager.record(botId, { outcome: "accepted", statusCode: receipt.state === "running" ? 202 : 200,
        threadId: thread, reason: "Professional direct task", preview: request.role + " " + request.task_id });
      if (shadowDeadline) return shadowReply(botId, res, thread, shadowDeadline);
      return json(res, receipt.state === "running" ? 202 : 200, receipt);
    }
    try {
      const message = withoutAttachmentTags(plan ? [
        ...(previousCode !== undefined ? ["The verified prior source is already present as research.py. Correct or extend it using the supplied experiment failure evidence; do not overwrite the frozen dataset."] : []),
        prepared.prompt,
      ].join("\n") : prepared.prompt);
      const userMessage = deps.store.appendMessage(thread, { role: "user", kind: "text", text: professionalTitle(request), professionalLine: "request", via: "api", ...(plan && !serviceResearch ? { apiAsOwner: true as const } : {}) });
      await deps.startTurn(botId, plan ? serviceResearch ? message : botApiOwnerPrompt(message) : botApiPrompt(message, Date.now()), {
        threadId: thread, automationSource: "api", unattended: true, userMessage,
        onSettled: outcome => queueMicrotask(() => settle(outcome.ok, outcome.text)),
        onDispatchError: () => settle(false, ""),
      });
    } catch {
      settle(false, "");
    } finally {
      professionalStarting.delete(thread);
    }
    const receipt = professionalState(botId, deps.store.taskByThread(botId, thread) ?? task);
    manager.record(botId, { outcome: "accepted", statusCode: receipt.state === "running" ? 202 : 200,
      threadId: thread, reason: "Professional task " + receipt.state, preview: request.role + " " + request.task_id });
    return json(res, receipt.state === "running" || receipt.state === "needs_approval" ? 202 : 200, receipt);
  }

  const door: IngressDoor = async (req, res, url) => {
    const match = PUBLIC_PATH.exec(url.pathname);
    if (!match || (match[3] && (match[2] !== "professional-tasks" || req.method !== "POST" || url.search))) return false;
    const botId = match[1]!;
    if (req.method !== "POST" && req.method !== "GET") { json(res, 405, { error: "The Bot API takes POST and GET" }); return true; }
    let claim: (() => void) | undefined;
    try {
      claim = deps.claimRequest?.();
    } catch (error) {
      json(res, statusOf(error), { error: error instanceof Error ? error.message : "Try again soon" });
      return true;
    }
    // A call can wait minutes for its reply: the claim that holds off maintenance ends once the turn has started.
    const release = () => { claim?.(); claim = undefined; };
    try {
      if (!manager.enabled(botId) || !deps.store.bot(botId)) {
        if (deps.store.bot(botId)) manager.recordRefused(botId, 403, "The Bot API is off for this bot");
        json(res, 403, { error: "The Bot API is off for this bot" });
        return true;
      }
      if (!manager.authorize(botId, bearerSecret(req))) {
        manager.recordRefused(botId, 401, "Invalid key");
        json(res, 401, { error: "Invalid key" });
        return true;
      }
      if (!included()) {
        manager.recordRefused(botId, 403, BOT_API_UPGRADE);
        json(res, 403, { error: BOT_API_UPGRADE });
        return true;
      }
      if (match[2] === "professional-tasks") {
        try { await professionalCall(botId, req, res, url, Boolean(match[3])); }
        catch { if (!res.headersSent) json(res, 502, { error: "professional_execution_unconfirmed" }); }
        return true;
      }
      const keyAsOwner = asOwner(botId);
      // A key acting as the owner opens threads that run unconfined; a thread it continues that was opened fenced still
      // runs confined, and an AI that can't be is refused when its turn starts.
      if (!keyAsOwner && !deps.canConfine(botId)) {
        manager.recordRefused(botId, 403, CANNOT_CONFINE);
        json(res, 403, { error: CANNOT_CONFINE });
        return true;
      }
      if (req.method === "GET") {
        const threadId = url.searchParams.get("thread") ?? "";
        const task = /^[\w-]{1,128}$/.test(threadId) ? deps.store.taskByThread(botId, threadId) : undefined;
        if (!task || task.botApi !== true || task.professionalTask) { json(res, 404, { error: "no such thread" }); return true; }
        if (task.botApiAsOwner === true && !keyAsOwner) { json(res, 403, { error: NO_LONGER_OWNER }); return true; }
        if (url.searchParams.has("message_id") || url.searchParams.has("attachment_index")) {
          const message = url.searchParams.get("message_id");
          const rawIndex = url.searchParams.get("attachment_index");
          const index = rawIndex !== null && /^\d{1,3}$/.test(rawIndex) ? Number(rawIndex) : -1;
          const lines = latestApiReply(threadId);
          const grant = replyAttachments(lines).find(a => a.message === message && a.index === index);
          const attachment = lines.find(line => line.id === message)?.attachments?.[index];
          if (!grant || !attachment || deps.threadBusy(botId, threadId) || pendingCard(lines)) {
            json(res, 404, { error: "no such reply attachment" }); return true;
          }
          try {
            const file = await openMessageFile(pathToFileURL(attachment.path).href, [ATTACHMENTS_DIR], MESSAGE_FILE_DOWNLOAD_MAX_BYTES);
            try {
              res.writeHead(200, { "content-type": "application/octet-stream", "content-length": file.bytes, "cache-control": "no-store", "x-content-type-options": "nosniff" });
              await pipeline(file.handle.createReadStream({ autoClose: false }), res);
            } finally { await file.handle.close(); }
          } catch {
            if (!res.headersSent) json(res, 404, { error: "no such reply attachment" });
            else res.destroy();
          }
          return true;
        }
        const state = threadState(botId, threadId);
        json(res, "reply" in state ? 200 : 202, state);
        return true;
      }
      let call: z.output<typeof callSchema>;
      try {
        const raw = await readRawBody(req, Math.ceil(BOT_API_IMAGE_LIMIT / 3) * 4 + 128 * 1024);
        const contentType = header(req, "content-type")?.toLowerCase() ?? "";
        if (!contentType.includes("json")) fail(415, "Send JSON: Content-Type: application/json");
        const parsed = callSchema.safeParse(parseJson(raw));
        if (!parsed.success) fail(400, schemaIssue(parsed.error, "Send {\"message\": \"…\"}"));
        call = parsed.data;
      } catch (error) {
        const status = statusOf(error) === 500 ? 400 : statusOf(error);
        const message = statusOf(error) === 500 ? "The body isn't valid JSON" : callerWords(error) === COULD_NOT_ANSWER && error instanceof Error ? error.message : callerWords(error);
        manager.record(botId, { outcome: "rejected", statusCode: status, reason: message });
        json(res, status, { error: message });
        return true;
      }
      if (!manager.admit(botId)) {
        manager.record(botId, { outcome: "rejected", statusCode: 429, reason: "Rate limit exceeded", preview: call.message });
        json(res, 429, { error: "Too many calls: this key takes 10 a minute" });
        return true;
      }
      if (pendingFor(botId) >= BOT_API_MAX_PENDING) {
        manager.record(botId, { outcome: "rejected", statusCode: 409, reason: "The bot is busy", preview: call.message });
        json(res, 409, { error: `The bot is busy: ${BOT_API_MAX_PENDING} calls are still being answered` });
        return true;
      }
      try {
        const answer = await runCall(botId, call, release, keyAsOwner);
        manager.record(botId, { outcome: "accepted", statusCode: answer.status, threadId: answer.body.thread, preview: call.message,
          ...(deps.store.taskByThread(botId, answer.body.thread)?.botApiAsOwner ? { asOwner: true as const } : {}),
          reason: "reply" in answer.body ? "Replied" : answer.body.status === "needs_approval" ? "Stopped at an approval" : "Still working" });
        json(res, answer.status, answer.body);
      } catch (error) {
        manager.record(botId, { outcome: "rejected", statusCode: statusOf(error), reason: detailOf(error), preview: call.message });
        const retryAt = z.object({ retryAt: z.number() }).safeParse(error).data?.retryAt;
        if (retryAt !== undefined) res.setHeader("retry-after", String(Math.max(1, Math.ceil((retryAt - Date.now()) / 1000))));
        json(res, statusOf(error), { error: callerWords(error) });
      }
      return true;
    } finally {
      release();
    }
  };

  /** What callers sent is for the people who manage the key, not everyone who can see the bot. */
  const ownerRefusal = (auth: RequestAuth) => deps.actsAsOwner?.refusal(auth) ?? (deps.actsAsOwner ? null : ACTS_AS_OWNER_NEVER);
  /** `actsAsOwner` is what the key does now: marked, and allowed on this server. `mayActAsOwner`: this person may change it. */
  const view = (botId: string, auth: RequestAuth): BotApiStatus & { included: boolean; canTakeCalls: boolean; url: string; canManage: boolean; mayActAsOwner: boolean; calls: BotApiAttempt[] } => {
    const canManage = deps.manageRefusal(auth, botId) === null;
    return { included: included(), canTakeCalls: asOwner(botId) || deps.canConfine(botId), ...manager.status(botId), actsAsOwner: asOwner(botId), url: botApiEndpoint(deps.hooksBaseUrl(), botId), canManage,
      mayActAsOwner: canManage && ownerRefusal(auth) === null, calls: canManage ? manager.callsSinceOn(botId).slice(-10).reverse() : [] };
  };

  const routes: RouteHandler = async ({ req, res, path, method, auth, json: answer, readBody }) => {
    const match = APP_PATH.exec(path);
    if (!match) return PASS;
    const botId = match[1]!;
    const bot = deps.store.bot(botId);
    if (!bot) return answer(res, 404, { error: "no such bot" });
    if (method === "GET" && !match[2]) return answer(res, 200, view(botId, auth));
    if (method !== "POST") return PASS;
    const refusal = deps.manageRefusal(auth, botId);
    if (refusal) return answer(res, 403, { error: refusal });
    const target = { kind: "bot", id: bot.id, name: bot.name };
    try {
      if (match[2] === "acts-as-owner") {
        const parsed = switchSchema.safeParse(await readBody(req));
        if (!parsed.success) return answer(res, 400, { error: schemaIssue(parsed.error, "Send {\"enabled\": true | false}") });
        // Switching it off is always allowed to whoever manages the key; switching it on only to the owner, where allowed.
        const refused = parsed.data.enabled ? ownerRefusal(auth) : null;
        if (refused) return answer(res, 403, { error: refused });
        if (!manager.enabled(botId)) return answer(res, 409, { error: "The Bot API is off for this bot" });
        if (manager.actsAsOwner(botId) !== parsed.data.enabled) {
          manager.setActsAsOwner(botId, parsed.data.enabled);
          deps.record?.(auth, { category: "bot-api", action: parsed.data.enabled ? "bot-api.acts-as-owner.on" : "bot-api.acts-as-owner.off", target });
        }
        return answer(res, 200, view(botId, auth));
      }
      if (match[2] === "new-key") {
        if (!included()) return answer(res, 403, { error: BOT_API_UPGRADE, upgrade: true });
        if (!manager.enabled(botId)) return answer(res, 409, { error: "The Bot API is off for this bot" });
        const wasOwner = manager.actsAsOwner(botId);
        const minted = manager.enable(botId, minter(auth));
        deps.record?.(auth, { category: "bot-api", action: "bot-api.new-key", target });
        // A new key starts without the mark: say so in Activity, as switching it off by hand would.
        if (wasOwner) deps.record?.(auth, { category: "bot-api", action: "bot-api.acts-as-owner.off", target });
        return answer(res, 200, { key: minted.key, ...view(botId, auth) });
      }
      const parsed = switchSchema.safeParse(await readBody(req));
      if (!parsed.success) return answer(res, 400, { error: schemaIssue(parsed.error, "Send {\"enabled\": true | false}") });
      if (parsed.data.enabled) {
        // Already on keeps its key: only New key replaces one an app may be using.
        if (!included()) return answer(res, 403, { error: BOT_API_UPGRADE, upgrade: true });
        if (manager.enabled(botId)) return answer(res, 200, view(botId, auth));
        const minted = manager.enable(botId, minter(auth));
        deps.record?.(auth, { category: "bot-api", action: "bot-api.on", target });
        return answer(res, 200, { key: minted.key, ...view(botId, auth) });
      }
      const wasOwner = manager.actsAsOwner(botId);
      if (manager.disable(botId)) {
        deps.record?.(auth, { category: "bot-api", action: "bot-api.off", target });
        if (wasOwner) deps.record?.(auth, { category: "bot-api", action: "bot-api.acts-as-owner.off", target });
      }
      return answer(res, 200, view(botId, auth));
    } catch (error) {
      return answer(res, statusOf(error), { error: error instanceof Error ? error.message : String(error) });
    }
  };

  return { manager, door, routes, retry, recoverProfessionalTasks };
}
