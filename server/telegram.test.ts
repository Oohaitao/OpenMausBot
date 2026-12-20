import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { TelegramStatus } from "../shared/telegram.ts";
import type { RouteContext } from "./routes/pass.ts";
import type { Message } from "./store.ts";

it("recognizes a turn that failed before its first word, without retrying a failed step or a later success", async () => {
  const { telegramRequest, telegramFailure } = await import("./telegram-outbox.ts");
  const { failedTurnTool } = await import("../shared/failed-turn.ts");
  const path: Message[] = [
    { id: "q", role: "user", kind: "text", text: "question", at: 1 },
    { id: "step", role: "bot", kind: "activity", tool: { name: "read", ok: false }, at: 2 },
  ];
  expect(telegramRequest(path).failed).toBe(false);
  const tool = failedTurnTool("private provider message", { limitResetsAt: Date.now() + 3600000 });
  path.push({ id: "error", role: "bot", kind: "activity", tool, at: 3 }, { id: "receipt", role: "bot", kind: "digest", at: 4 });
  const request = telegramRequest(path);
  expect(request.failed).toBe(true);
  expect(telegramFailure(request.error)).toContain("/retry");
  expect(telegramFailure(request.error)).not.toContain("private provider message");
  path.push({ id: "answer", role: "bot", kind: "text", text: "done", turnSucceeded: true, at: 5 });
  expect(telegramRequest(path).failed).toBe(false);
});

it("keeps one thread after replay, ignores strangers and retries a delivery without running the assistant again", async () => {
  const home = mkdtempSync(join(tmpdir(), "omb-telegram-"));
  vi.resetModules();
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("OMB_DATA_DIR", home);
  const { Store } = await import("./store.ts");
  const { createTelegramHost } = await import("./host/telegram-host.ts");
  const { telegramStore } = await import("./telegram-store.ts");
  const { telegramApi } = await import("./telegram-api.ts");
  const { closeMessageDb } = await import("./message-db.ts");
  const store = new Store(() => ({ instanceId: "fixture", model: "local" }));
  const bot = store.createBot();
  const token = "1234567:" + "a".repeat(35);
  const sent: string[] = [];
  const offsets: number[] = [];
  let accepted = 0, lost = true, paired = false, forum = false;
  const item = (id: number, user: number, text: string) => ({
    update_id: id, message: { message_id: id, date: Math.floor(Date.now() / 1000),
      from: { id: user, first_name: "Test", is_bot: false }, chat: { id: user, type: "private" }, text },
  });
  const host = createTelegramHost({
    dataDir: home, store, available: () => true, owner: () => true, claim: () => () => {}, userName: () => "me",
    busy: () => false, stop: vi.fn(), model: vi.fn(), retry: vi.fn(), room: { send: vi.fn(), stop: vi.fn() },
    async send({ threadId, text, sendId, sender }) {
      accepted++;
      const message = store.appendMessage(threadId, { kind: "text", role: "user", text, sendId, sender });
      store.appendMessage(threadId, { kind: "text", role: "bot", text: "reply", turnTerminal: true });
      return { ok: true, threadId, message };
    },
    async request(url, init) {
      const method = String(url).split("/").pop();
      const ok = (result: unknown) => Response.json({ ok: true, result });
      const body = JSON.parse(String(init?.body));
      if (method === "getMe") return ok({ id: 1234567, is_bot: true, username: "fixtureBot", first_name: "fixture" });
      if (method === "getWebhookInfo") return ok({ url: "" });
      if (method === "createForumTopic") return ok({ message_thread_id: 77 });
      if (method === "getUpdates") {
        offsets.push(body.offset);
        if (!body.offset) return ok([item(1, 42, "/start")]);
        if (body.offset === 2 && paired) return ok([item(2, 98, "ignored"), item(3, 42, "hi"), item(3, 42, "hi")]);
        if (body.offset === 4 && forum) {
          const start = item(4, 42, "/start@fixtureBot");
          return ok([{ ...start, message: { ...start.message, chat: { id: -100888, type: "supergroup", is_forum: true, title: "Workspace" } } }]);
        }
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("stop"))));
      }
      if (method !== "sendMessage") throw new Error("unexpected");
      sent.push(body.text);
      if (lost) { lost = false; throw new Error("outcome unknown"); }
      return ok({ message_id: 10 + sent.length });
    },
  });
  async function config(body?: object) {
    let result!: TelegramStatus;
    await host.route({ path: "/api/telegram", method: body ? "POST" : "GET", res: { setHeader() {} }, readBody: async () => body,
      json: (_: unknown, code: number, data: TelegramStatus) => { expect(code).toBe(200); result = data; } } as unknown as RouteContext);
    expect(JSON.stringify(result)).not.toContain(token);
    return result.connections[0]!;
  }
  const settings = { web: "https://fixture.invalid", agentId: bot.id };
  try {
    host.start();
    await config({ action: "connect", token, ...settings });
    await vi.waitFor(async () => expect((await config()).candidate?.id).toBe(42));
    paired = true;
    const active = await config({ action: "settings", id: 1234567, ownerId: 42, enabled: true, ...settings });
    const threadId = active.chats[0]!.target!.threadId;
    await vi.waitFor(async () => expect((await config()).issues[0]?.unknown).toBe(true));
    expect(accepted).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("reply");
    const channel = host.channels()[0]!;
    const since = Date.now();
    // No delivery has succeeded. Recovery only needs the original online destination.
    expect(host.repairHost.checkDelivery!(since, channel).ok).toBe(true);
    expect(host.repairHost.checkDelivery!(since, { ...channel, chat: 98 }).ok).toBe(false);
    expect(readFileSync(join(home, "telegram.json.enc")).includes(token)).toBe(false);
    host.stop();
    expect(host.repairHost.checkDelivery!(since, channel).ok).toBe(false);
    expect(telegramStore(home).load()[0]!.offset).toBe(4);
    host.start();
    await vi.waitFor(() => expect(offsets.at(-1)).toBe(4));
    expect(sent).toHaveLength(1);
    await config({ action: "retry", id: 1234567, key: (await config()).issues[0]!.key });
    store.appendMessage(threadId, { role: "user", kind: "text", text: "web question" });
    await vi.waitFor(() => expect(sent).toHaveLength(3), { timeout: 4500 });
    expect(sent[2]).toBe("Web · me\nweb question");
    expect(accepted).toBe(1);
    expect(store.activePath(threadId).filter(m => m.text === "hi")).toHaveLength(1);
    expect((await config()).chats[0]?.target?.threadId).toBe(threadId);
    host.stop();
    forum = true;
    host.start();
    await vi.waitFor(async () => expect((await config()).chats[1]?.forum).toBe(true));
    expect((await config()).chats[1]?.target).toBeUndefined();
    const topic = (await config({ action: "topic", id: 1234567, chatId: -100888, targetId: bot.id })).chats[2]!;
    expect(topic.topicId).toBe(77);
    expect(topic.target?.agentId).toBe(bot.id);
    expect(topic.target?.threadId).not.toBe(threadId);
    expect(topic.notify).toBe(false);
    expect(host.subscribed(topic.target!.threadId)).toBe(false);
    await config({ action: "bind", id: 1234567, chatId: topic.chatId, topicId: topic.topicId, target: topic.target, notify: true });
    expect(host.subscribed(topic.target!.threadId)).toBe(true);
    expect(host.subscribed(threadId)).toBe(false);
    expect(accepted).toBe(1);

    const edits: number[] = [];
    const peer = telegramApi(token, new AbortController().signal, async (url, init) => {
      expect(String(url).endsWith("/editMessageText")).toBe(true);
      edits.push(JSON.parse(String(init?.body)).message_id);
      if (edits.length === 1) throw new Error("connection lost");
      return Response.json({ ok: false, error_code: 400, description: "message is not modified" }, { status: 400 });
    });
    expect(await peer.send(topic.chatId, topic.topicId, "finished", 51)).toBe(51);
    expect(edits).toEqual([51, 51]);
  } finally {
    host.stop();
    closeMessageDb();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
}, 15000);
