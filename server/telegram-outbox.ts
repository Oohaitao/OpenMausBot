import { createHash } from "node:crypto";
import { sameTelegramChat, type TelegramChat, type TelegramTarget } from "../shared/telegram.ts";
import type { RuntimeEvent } from "./contracts.ts";
import type { Notification } from "./notify.ts";
import { redactSecretsInText } from "./redact.ts";
import type { Store, Message, StoreChange } from "./store.ts";
import { telegramChunks, TelegramError, telegramProblem, type TelegramButtons, type TelegramApi } from "./telegram-api.ts";
import { deliverFile, telegramContent } from "./telegram-media.ts";
import type { Account, Delivery } from "./telegram-store.ts";

export const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 28);
export const destination = (chat: Pick<TelegramChat, "chatId" | "topicId">) => chat.chatId + ":" + (chat.topicId ?? 0);
export const deliveredTo = (chat: TelegramChat, item: Delivery) => sameTelegramChat(chat, item) && item.threadId === chat.target?.threadId;
type Chat = Account["chats"][number];
type End = { account: Account; chat: Chat };

export function telegramThreadLink(account: Account, target: TelegramTarget) {
  const url = new URL(account.web);
  url.searchParams.set("thread", target.threadId);
  url.searchParams.set("bot", target.agentId ?? target.roomId!);
  return url.href;
}

export function telegramOutbox(deps: {
  store: Store;
  accounts: Account[];
  api(account: Account): TelegramApi | undefined;
  save(): void;
  valid(chat: Chat): boolean;
  userName(): string;
}) {
  const { store, accounts, save } = deps;
  const draft = new Map<string, { text: string; updated: number; item?: string }>();
  const timers = new Map<Account, NodeJS.Timeout>();
  const writing = new Set<Account>();
  const lastSent = new Map<string, number>();

  function recipients(thread: string, speaker?: string) {
    const targets = new Map<string, End>();
    for (const account of accounts) {
      if (!account.enabled || !account.ownerId) continue;
      for (const chat of account.chats) {
        if (chat.target?.threadId !== thread || !deps.valid(chat)) continue;
        const key = chat.group ? destination(chat) : account.id + ":" + destination(chat);
        if (!targets.has(key) || account.agentId === speaker) targets.set(key, { account, chat });
      }
    }
    return [...targets.values()];
  }

  function put({ account, chat }: End, id: string, kind: Delivery["kind"], version: string,
    part = 0, speaker?: string, note?: string, previous?: Delivery, buttons?: TelegramButtons) {
    const threadId = chat.target?.threadId ?? "";
    const key = [destination(chat), threadId, id, kind, part].join(":");
    const old = previous ?? account.deliveries.find(row => row.key === key);
    if (old && (old.version === version || old.status === "unknown")) return;
    const next: Delivery = { key, threadId, messageId: id, kind, part, version, chatId: chat.chatId, topicId: chat.topicId,
      speaker, note, buttons, status: "pending", telegramId: old?.telegramId };
    if (old) {
      if (old.status === "sending") next.status = "sending";
      Object.assign(old, next);
    } else account.deliveries.push(next);
    wake(account);
  }

  function note(account: Account, chat: Chat, id: string, line: string, buttons?: TelegramButtons) {
    telegramChunks(redactSecretsInText(line)).forEach((part, index, parts) =>
      put({ account, chat }, id, "notice", fingerprint(part), index, undefined, part, undefined,
        index === parts.length - 1 ? buttons : undefined));
  }

  function remove(row: Delivery) {
    if (row.kind === "inbound" || row.kind === "remove" || row.status === "unknown") return;
    row.kind = "remove";
    row.version = "removed";
    if (row.status !== "sending") row.status = row.telegramId ? "pending" : "sent";
  }

  function present(message: Message, speaker?: string) {
    if (message.handoff) {
      const line = message.handoff;
      const state = { claimed: "已接手", working: "执行中", waiting: "等待协作", done: "已完成", failed: "未完成" }[line.state];
      const who = (message.threadRef && store.bot(message.threadRef.botId)?.name) || "协作成员";
      const reason = line.state === "failed" ? "，详见原会话" : line.waitingOn?.kind === "person" ? "，等待你确认" : "";
      return { parts: [who + " · " + state + reason + (line.returnedFiles ? " · 返回 " + line.returnedFiles + " 个文件" : "")], files: [], who };
    }
    const { text, files } = telegramContent(message, speaker);
    const who = message.role === "user" ? "Web · " + (message.sender?.name || deps.userName() || "我")
      : message.automation?.name || message.from?.name || (speaker && store.bot(speaker)?.name) || "助手";
    return { parts: text ? telegramChunks(who + "\n" + text) : [], files, who };
  }

  function mirror(thread: string, msg: Message) {
    if ((msg.kind !== "text" && !msg.handoff) || msg.handoff?.forPerson?.private || msg.card || msg.aside || msg.peerAsk || msg.roomRequest || msg.automated ||
      msg.automation?.copyOf || msg.automation?.failed || msg.threadPost || msg.professionalLine === "request" || msg.setupRequest || msg.via === "api" ||
      (msg.role === "user" && (msg.from || msg.relayed))) return;
    const speaker = msg.from?.botId ?? msg.threadRef?.botId ?? store.botByThread(thread)?.id;
    const ends = recipients(thread, speaker);
    if (!ends.length) return;
    const { parts, files } = present(msg, speaker);
    for (const end of ends) {
      const { account, chat } = end;
      if (msg.at < chat.since || (msg.automation && !chat.notify)) continue;
      chat.latestAt = Math.max(msg.at, chat.latestAt ?? 0);
      if (msg.role === "user" && msg.sendId?.startsWith("tg_")) {
        const origin = (chat.group ? accounts.flatMap(a => a.deliveries) : account.deliveries).find(row => row.kind === "inbound" &&
          row.version === msg.sendId && deliveredTo(chat, row));
        if (origin) { origin.messageId = msg.id; continue; }
      }
      const rows = account.deliveries.filter(row => deliveredTo(chat, row));
      const progressive = msg.turnId && msg.role === "bot"
        ? rows.find(row => row.kind === "progress" && row.messageId === msg.turnId && row.status !== "unknown") : undefined;
      parts.forEach((part, index) => put(end, msg.id, "text", fingerprint(part), index, speaker, undefined, index === 0 ? progressive : undefined));
      files.forEach((file, index) => put(end, msg.id, "file", fingerprint(file.path), index, speaker));
      for (const row of rows) {
        if (row.messageId === msg.id && ((row.kind === "text" && row.part >= parts.length) ||
          (row.kind === "file" && row.part >= files.length))) remove(row);
      }
      if (progressive && parts.length) draft.delete(thread + ":" + msg.turnId);
      wake(account);
    }
    save();
  }

  function changed(event: StoreChange) {
    if (!accounts.length) return;
    if (event.type === "message" || event.type === "message.patch") {
      if (accounts.some(a => a.chats.some(c => c.target?.threadId === event.threadId))) mirror(event.threadId, event.message);
    } else if (event.type === "thread") {
      const affected = accounts.filter(account => account.chats.some(chat => chat.target?.threadId === event.threadId));
      if (!affected.length) return;
      const path = store.activePath(event.threadId);
      const visible = new Map(path.map(m => [m.id, m]));
      const restore = new Set<Message>();
      for (const account of affected) {
        for (const row of account.deliveries) {
          if (row.threadId !== event.threadId) continue;
          const message = visible.get(row.messageId);
          if (message && row.kind === "remove") restore.add(message);
          if (!message && (row.kind === "text" || row.kind === "file")) remove(row);
        }
        wake(account);
      }
      for (const message of restore) mirror(event.threadId, message);
      save();
    } else if (event.type === "thread.deleted" || event.type === "group.deleted" || event.type === "bot.deleted") {
      for (const account of accounts) {
        for (const chat of account.chats) {
          if (chat.lastThread) {
            for (const [agent, thread] of Object.entries(chat.lastThread)) {
              if ((event.type === "thread.deleted" && thread === event.threadId) ||
                (event.type === "bot.deleted" && agent === event.botId)) delete chat.lastThread[agent];
            }
          }
          const target = chat.target;
          if (target && (event.type === "thread.deleted" ? event.threadId === target.threadId :
            event.type === "group.deleted" ? event.groupId === target.roomId : event.botId === target.agentId)) {
            account.deliveries = account.deliveries.filter(row => !deliveredTo(chat, row));
            delete chat.target;
            delete chat.notify;
            delete chat.sharedThreads;
          }
        }
      }
      save();
    }
  }

  function runtime(event: RuntimeEvent, speaker?: string, stopped = false) {
    if (!accounts.length || !event.turnId) return;
    const { threadId, turnId } = event;
    if (event.type !== "turn.started" && event.type !== "turn.completed" && event.type !== "request.opened" &&
        !(event.type === "content.delta" && event.streamKind === "assistant_text")) return;
    const key = threadId + ":" + turnId;
    if (event.type === "turn.completed") draft.delete(key);
    const ends = recipients(threadId, speaker);
    if (!ends.length) return;
    let line = "正在处理…";
    if (event.type === "content.delta") {
      const value = draft.get(key) ?? { text: "", updated: 0, item: event.itemId };
      if (value.item !== event.itemId) { value.text = ""; value.item = event.itemId; }
      value.text = (value.text + event.delta).slice(0, 3650);
      draft.set(key, value);
      if (Date.now() - value.updated < 1800) return;
      value.updated = Date.now();
      line = "正在回复…";
    } else if (event.type === "turn.completed") {
      line = stopped ? "已停止" : event.ok ? "处理完成" : "执行失败，请查看原会话。";
    } else if (event.type === "request.opened") line = "等待你的确认，请在 Web 原会话处理。";
    for (const end of ends) {
      const previous = end.account.deliveries.find(row => deliveredTo(end.chat, row) && row.kind === "progress" && row.messageId === turnId);
      if (event.type === "turn.completed" && !previous && event.ok) continue;
      const action = event.type === "request.opened" || (event.type === "turn.completed" && !event.ok && !stopped);
      const buttons = action ? [[{ text: "查看原会话", url: telegramThreadLink(end.account, end.chat.target!) }]] : undefined;
      put(end, turnId, "progress", fingerprint(line + (draft.get(key)?.text ?? "")), 0, speaker, line, undefined, buttons);
    }
    save();
  }

  function notify(n: Notification, routine: boolean, posted = false) {
    if (!routine && !["routine-failed", "routine-deferred", "notice", "incident", "delegation-settled", "wait"].includes(n.kind)) return;
    const sent = new Set<string>();
    for (const account of accounts) {
      if (!account.enabled) continue;
      for (const chat of account.chats) {
        if (!chat.notify || !chat.target || !deps.valid(chat) || (chat.group && sent.has(destination(chat)))) continue;
        // 群组只看明确绑定的线程。私聊可选择接收该 Agent 的其他日程结果。
        if (chat.target.threadId !== n.threadId && (chat.group || chat.target.agentId !== n.botId)) continue;
        // 原会话已同步完整日程结果和附件，不再发第二份截断摘要。
        if (posted && chat.target.threadId === n.threadId) continue;
        sent.add(destination(chat));
        note(account, chat, "notification-" + n.threadId + "-" + Date.now(), [n.title, n.body].filter(Boolean).join("\n"));
      }
    }
    if (sent.size) save();
  }

  async function deliver(account: Account, item: Delivery, api: TelegramApi) {
    const { chatId, topicId, telegramId, threadId, messageId } = item;
    if (item.kind === "remove") {
      if (telegramId) await api.remove(chatId, telegramId);
      return;
    }
    if (item.kind === "notice") return api.send(chatId, topicId, item.note!, telegramId, undefined, item.buttons);
    if (item.kind === "progress") {
      const stream = draft.get(threadId + ":" + messageId)?.text;
      const name = item.speaker && store.bot(item.speaker)?.name;
      const body = stream && item.note === "正在回复…" ? redactSecretsInText(stream, item.speaker) : item.note;
      return api.send(chatId, topicId, [name, body].filter(Boolean).join("\n"), telegramId, undefined, item.buttons);
    }
    const msg = store.messagesFor(threadId).find(m => m.id === messageId);
    if (!msg) throw new TelegramError("原消息已删除。");
    const { parts, files, who } = present(msg, item.speaker);
    if (item.kind === "file") return deliverFile(api, chatId, topicId, files[item.part]!, who);
    const replyTo = msg.replyToId && (chatId < 0 ? accounts.flatMap(a => a.deliveries) : account.deliveries).find(row => row.messageId === msg.replyToId &&
      row.threadId === threadId && sameTelegramChat(row, item) && row.telegramId);
    if (!parts[item.part]) throw new TelegramError("原消息内容已变更。");
    return api.send(chatId, topicId, parts[item.part]!, telegramId, replyTo ? replyTo.telegramId : undefined);
  }

  function nextDelivery(account: Account, row: Delivery) {
    const gap = row.chatId < 0 ? 3100 : 1050;
    return Math.max(row.nextAt ?? 0, account.limitedUntil ?? 0, (lastSent.get(account.id + ":" + row.chatId) ?? 0) + gap);
  }

  function wake(account: Account) {
    if (timers.has(account) || writing.has(account) || !deps.api(account)) return;
    const row = account.deliveries.find(item => item.status === "pending");
    if (!row) return;
    const next = nextDelivery(account, row);
    const timer = setTimeout(() => {
      timers.delete(account);
      void drain(account).catch(() => { /* A failed local write is shown by the connection host. */ });
    }, Math.max(0, next - Date.now()));
    timer.unref();
    timers.set(account, timer);
  }

  async function drain(account: Account) {
    const api = deps.api(account);
    const row = account.deliveries.find(item => item.status === "pending");
    if (!row || !api || writing.has(account)) return;
    const chat = account.chats.find(c => sameTelegramChat(c, row));
    if (!chat || (row.threadId && (!deliveredTo(chat, row) || !deps.valid(chat)))) {
      account.deliveries = account.deliveries.filter(item => item !== row);
      save();
      return wake(account);
    }
    if (nextDelivery(account, row) > Date.now()) return wake(account);
    const snapshot = { ...row };
    writing.add(account);
    try {
      row.status = "sending";
      save();
      try {
        const result = await deliver(account, snapshot, api);
        row.telegramId = result;
        row.status = row.version === snapshot.version ? "sent" : "pending";
        row.error = undefined;
        row.nextAt = undefined;
        if (row.status === "sent") { delete row.note; delete row.buttons; }
        account.deliveredAt = Date.now();
      } catch (error) {
        if (error instanceof TelegramError && error.retryMs) {
          row.status = "pending";
          row.nextAt = account.limitedUntil = Date.now() + error.retryMs;
        } else {
          const unknown = error instanceof TelegramError && error.code === 0;
          row.status = unknown ? "unknown" : "failed";
          row.error = telegramProblem(error);
        }
      }
      lastSent.set(account.id + ":" + row.chatId, Date.now());
      save();
    } finally {
      writing.delete(account);
      wake(account);
    }
  }

  function recover(account: Account) {
    for (const row of account.deliveries) {
      if (row.kind === "progress" && row.status === "pending") row.note = "助手已重新连接，发送 /status 查看进度。";
      if (row.status === "sending" && !writing.has(account)) {
        row.status = "unknown";
        row.error = "上次退出前未收到回执，请先在 Telegram 核实。";
      }
    }
    for (const chat of account.chats) {
      if (!chat.target || !deps.valid(chat)) continue;
      const { threadId } = chat.target;
      const path = store.activePath(threadId);
      const visible = new Set(path.map(m => m.id));
      for (const row of account.deliveries) {
        if (deliveredTo(chat, row) && (row.kind === "text" || row.kind === "file") && !visible.has(row.messageId)) remove(row);
      }
      const observed = chat.latestAt ?? chat.since;
      for (const msg of path) {
        if (msg.at >= observed && !account.deliveries.some(r => deliveredTo(chat, r) && r.messageId === msg.id)) mirror(threadId, msg);
      }
    }
    save();
    wake(account);
  }

  function stop(account: Account) {
    clearTimeout(timers.get(account));
    timers.delete(account);
    if (!accounts.some(a => a !== account && deps.api(a))) draft.clear();
  }

  return { changed, runtime, notify, note, recover, stop, wake };
}
