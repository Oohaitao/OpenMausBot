import { mkdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import { importThread } from "../message-db.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store, type Message } from "../store.ts";
import type { ThreadCache } from "../thread-cache.ts";
import { dispatchRoutes } from "./table.ts";
import { createTaskRoutes, type TaskRouteDeps } from "./tasks.ts";

const selection: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
const servers: Server[] = [];
const cache = (store: Store) => (store as unknown as { threads: ThreadCache }).threads;

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))));
});

function populateLongThread(threadId: string, markerId: string) {
  const rows: Message[] = [
    { id: markerId, role: "bot" as const, kind: "text" as const, text: "Pinned target message." },
    ...Array.from({ length: 1_500 }, (_, index) => ({
      id: `${threadId}-history-${index}`,
      role: "bot" as const,
      kind: "text" as const,
      text: `Earlier result ${index}: ${"ordinary conversation text ".repeat(40)}`,
    })),
  ].map((message, index, all) => ({
    ...message,
    at: 1_700_000_000_000 + index,
    parentId: index ? all[index - 1]!.id : null,
  }));
  importThread(threadId, rows, rows.at(-1)!.id);
}

async function serve(store: Store): Promise<string> {
  const deps = {
    store,
    cloudHome: false,
    desktopManaged: true,
    hostedWorkspace: false,
    hostedFullAccessRefusal: "Forbidden",
    hostedModels: null,
    cloudThreadRefusal: () => null,
    cloudOwnerSession: () => true,
    phoneSecretSubmissions: { hasThread: () => false },
    threadBusy: (botId: string, threadId: string) => store.taskByThread(botId, threadId)?.activity === "working",
    routines: () => ({ isActiveThread: () => false }),
    coordinator: { cancelDirect() {} }, handoffs: { forget() {} }, skillReview: { dropThread() {} },
    directTurnGenerationByThread: new Map(), stagedSkillCleanupsForThread: () => [],
    clearTurnDigestState() {}, revokeInternalCapabilitiesForThread() {}, settleDirectFollowup() {}, rejectDeletedThreadSkillStages() {},
    wireTask: (task: unknown) => task,
    publicBot: (bot: unknown) => bot,
  } as unknown as TaskRouteDeps;
  const routes = [createTaskRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
    try {
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
      if (!handled) json(res, 404, { error: "no such route" });
    } catch (error) {
      json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("PATCH /api/bots/:id/tasks/:threadId pinnedMessageId", () => {
  it("pins and clears a message without loading thread history into ThreadCache", async () => {
    const setup = new Store(() => selection);
    const bot = setup.createBot({ name: "Pin fixture" }, { seedMessages: false });
    const mainThreadId = bot.threadId;
    const otherTask = setup.createTask(bot.id, "Second thread", false)!;
    expect(otherTask.threadId).not.toBe(mainThreadId);
    populateLongThread(mainThreadId, "target-msg");
    const otherMsg = setup.appendMessage(otherTask.threadId, {
      role: "bot",
      kind: "text",
      text: "Message in another conversation.",
    });

    const cold = new Store(() => selection);
    expect(cache(cold).get(mainThreadId)).toBeUndefined();
    expect(cache(cold).approxBytes).toBe(0);

    const base = await serve(cold);

    const pinRes = await fetch(`${base}/api/bots/${bot.id}/tasks/${mainThreadId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pinnedMessageId: "target-msg" }),
    });
    expect(pinRes.status).toBe(200);
    expect(await pinRes.json()).toMatchObject({ task: { threadId: mainThreadId, pinnedMessageId: "target-msg" } });
    expect(cache(cold).get(mainThreadId)).toBeUndefined();
    expect(cache(cold).approxBytes).toBe(0);

    for (const invalidId of [otherMsg.id, "missing-msg"]) {
      const badRes = await fetch(`${base}/api/bots/${bot.id}/tasks/${mainThreadId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pinnedMessageId: invalidId }),
      });
      expect(badRes.status).toBe(400);
      expect(await badRes.json()).toEqual({ error: "pinnedMessageId must belong to this thread" });
      expect(cache(cold).get(mainThreadId)).toBeUndefined();
    }

    for (const empty of [null, ""]) {
      const clearRes = await fetch(`${base}/api/bots/${bot.id}/tasks/${mainThreadId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pinnedMessageId: empty }),
      });
      expect(clearRes.status).toBe(200);
      const body = (await clearRes.json()) as { task: { pinnedMessageId?: string } };
      expect(body.task.pinnedMessageId).toBeUndefined();
      expect(cache(cold).get(mainThreadId)).toBeUndefined();
    }
  });
});


describe("personal conversation deletion", () => {
  it("deletes a delegated tree across bots and preserves independent conversations", async () => {
    const store = new Store(() => selection);
    const parent = store.createBot({ name: "Parent" }, { seedMessages: false });
    const worker = store.createBot({ name: "Worker" }, { seedMessages: false });
    const root = parent.threadId;
    const independent = worker.threadId;
    const child = store.createTask(worker.id, "Child", false, undefined, { botId: parent.id, name: parent.name, threadId: root, at: Date.now(), oneShot: true })!;
    const grandchild = store.createTask(parent.id, "Grandchild", false, undefined, { botId: worker.id, name: worker.name, parentThreadId: child.threadId, at: Date.now() })!;
    const pair = store.createTask(worker.id, "Standing pair", false, undefined, { botId: parent.id, name: parent.name, threadId: root, kind: "pair", at: Date.now() })!;
    for (const id of [root, child.threadId, grandchild.threadId, independent, pair.threadId]) store.appendMessage(id, { role: "user", kind: "text", text: "Conversation record" });
    const base = await serve(store);
    const res = await fetch(`${base}/api/bots/${parent.id}/tasks/${root}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    const { deleted } = await res.json() as { deleted: string[] };
    expect(new Set(deleted)).toEqual(new Set([root, child.threadId, grandchild.threadId]));
    const persisted = new Store(() => selection);
    for (const [botId, threadId] of [[parent.id, root], [worker.id, child.threadId], [parent.id, grandchild.threadId]]) {
      expect(persisted.taskByThread(botId!, threadId!)).toBeFalsy();
      expect(persisted.messagesFor(threadId!)).toHaveLength(0);
    }
    for (const id of [independent, pair.threadId]) {
      expect(persisted.taskByThread(worker.id, id)).toBeTruthy();
      expect(persisted.messagesFor(id)).toHaveLength(1);
    }
  });
});
