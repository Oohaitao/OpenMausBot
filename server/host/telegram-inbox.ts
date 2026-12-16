import { sameTelegramChat, type TelegramTarget, type TelegramStatus } from "../../shared/telegram.ts";
import { resolveMentions } from "../../shared/room-mentions.ts";
import type { ResolvedSender } from "../../shared/wire.ts";
import { withoutAttachmentTags } from "../bot-api.ts";
import { deleteAttachment } from "../attachments.ts";
import { queuedChannelMessage } from "../channel-queue.ts";
import type { DirectSendInput, DirectSendReceipt } from "../direct-send.ts";
import { messageTextRefusal } from "../message-text.ts";
import type { RoomMessages } from "../routes/channels.ts";
import { queuedSteeredMessage } from "../steer-queue.ts";
import type { Store, Message } from "../store.ts";
import { TelegramError, telegramProblem, type TelegramApi, type TelegramMessage, type TelegramUpdate } from "../telegram-api.ts";
import { telegramInput } from "../telegram-media.ts";
import { deliveredTo, fingerprint, type telegramOutbox } from "../telegram-outbox.ts";
import type { Account, Delivery } from "../telegram-store.ts";

type Chat = Account["chats"][number];
export interface TelegramTasks {
  store: Store;
  claim(): () => void;
  send(input: DirectSendInput): Promise<DirectSendReceipt>;
  room: RoomMessages;
  busy(target: TelegramTarget): boolean;
  stop(botId: string, thread: string, sender: ResolvedSender): Promise<void>;
  retry(botId: string, thread: string, source: Message, text: string, sendId: string, sender: ResolvedSender): Promise<Message>;
  model(botId: string, thread: string, command: string, args: string[]): Promise<string>;
}

function help(group: boolean) {
  return ["直接发消息、图片或文件即可继续。", "/status 进度和原会话 · /stop 停止 · /retry 重试失败任务", "/new 新会话 · /unlink 解绑",
    group ? "用 @成员 或回复指定收件人。更换共享会话请在 Web 设置中选择。" :
      "/agents 列出助手 · /agent 名称 切换\n/threads 最近会话 · /thread 编号 接续\n/models 模型列表 · /model 切换默认模型 · /once 仅当前会话",
    group ? "如需更正，请发送新消息。" : "如需应用已编辑的文字，请回复该消息并发送 /apply。"].join("\n");
}

export function telegramInbox(deps: TelegramTasks, accounts: Account[], out: ReturnType<typeof telegramOutbox>, save: () => void) {
  const { store } = deps;
  function targets(): TelegramStatus["targets"] {
    return [
      ...store.bots.filter(b => !b.hidden && !b.movedTo && !b.home).map(b => ({
        id: b.id, name: b.name, room: false,
        threads: store.tasks(b.id).filter(t => !t.archivedAt && !t.outside && !t.professionalTask)
          .map(t => ({ id: t.threadId, title: t.title || "未命名会话" })),
      })),
      ...store.groups.filter(g => !g.dm).map(g => ({
        id: g.id, name: g.name, room: true,
        threads: store.groupTasks(g.id).filter(t => !t.archivedAt && !t.closedAt)
          .map(t => ({ id: t.threadId, title: t.title || "未命名话题" })),
      })),
    ];
  }

  function bind(account: Account, chat: Chat, requested?: TelegramTarget, notify = false, creationKey?: string) {
    let target: TelegramTarget | undefined;
    if (requested) {
      const { agentId, roomId } = requested;
      const entry = targets().find(t => t.room === Boolean(roomId) && t.id === (roomId || agentId));
      if (!entry || Boolean(roomId) === Boolean(agentId)) throw new TelegramError("请选择现有助手或房间。");
      let threadId = requested.threadId;
      if (!threadId) {
        const title = chat.group ? "Telegram · " + chat.title : "Telegram";
        const tasks = roomId ? store.groupTasks(roomId) : store.tasks(agentId!);
        const existing = creationKey && tasks.find(task => task.creationKey === creationKey);
        const task = existing || (roomId ? store.createGroupTask(roomId, title, false, creationKey)
          : store.createTask(agentId!, title, false, undefined, undefined, undefined, undefined, undefined, undefined, creationKey));
        if (!task) throw new TelegramError("无法创建会话。");
        threadId = task.threadId;
      } else if (!entry.threads.some(t => t.id === threadId)) throw new TelegramError("会话不存在或已归档。");
      target = { agentId, roomId, threadId };
    }
    if (!target || target.threadId !== chat.target?.threadId) {
      account.deliveries = account.deliveries.filter(row => !sameTelegramChat(chat, row));
      chat.since = Date.now();
      delete chat.latestAt;
    }
    if (!chat.group && target?.agentId) {
      chat.lastThread ??= {};
      chat.lastThread[target.agentId] = target.threadId;
    } else delete chat.lastThread;
    chat.target = target;
    chat.notify = !!target && notify;
    save();
  }

  function link(account: Account, target: TelegramTarget) {
    const url = new URL(account.web);
    url.searchParams.set("thread", target.threadId);
    url.searchParams.set("bot", target.agentId ?? target.roomId!);
    return url.href;
  }

  async function command(account: Account, chat: Chat, message: TelegramMessage, cmd: string, args: string[], sender: ResolvedSender, sendId: string) {
    const target = chat.target!;
    const { agentId, roomId, threadId } = target;
    const entry = targets().find(t => t.id === (agentId ?? roomId))!;
    const title = entry.threads.find(t => t.id === threadId)?.title ?? "";
    const current = () => {
      const path = store.activePath(threadId);
      const latest = path.findLast(m => m.role === "user" && m.kind === "text" && !m.automated);
      const after = latest ? path.slice(path.indexOf(latest) + 1) : [];
      const waiting = after.some(m => m.card?.requestId && !m.card.answered && !m.card.expired && !m.card.dismissed);
      const state = waiting ? "等待你确认" : deps.busy(target) ? "正在执行" : latest?.requestCancelled ? "已停止"
        : after.some(m => m.turnSucceeded === false) ? "上次任务失败" : latest?.requestPending ? "等待接续" : "当前空闲";
      return [entry.name + " · " + title, state, link(account, target)].join("\n");
    };
    if (cmd === "start" || cmd === "help") return current() + "\n" + help(chat.group);
    if (cmd === "status") return current();
    if (cmd === "unlink") { bind(account, chat); return "已解除同步。原会话保留在 Web。"; }
    if (cmd === "stop") {
      if (!deps.busy(target)) return "当前没有正在执行的任务。";
      if (roomId) await deps.room.stop(roomId, threadId);
      else await deps.stop(agentId!, threadId, sender);
      return "已请求停止当前任务。";
    }
    if (cmd === "new") {
      bind(account, chat, { agentId, roomId, threadId: "" }, chat.notify, sendId);
      return "已新建会话。\n" + link(account, chat.target!);
    }
    if (cmd === "apply" || cmd === "retry") {
      if (deps.busy(target)) return "请等待当前任务结束，或先使用 /stop。";
      const path = store.activePath(threadId);
      const source = path.findLast(m => m.role === "user" && m.kind === "text" && !m.automated && !m.from && !m.aside && !m.peerAsk);
      if (!source || source.via || source.at < chat.since || !source.text) return "没有可重试的当前请求。";
      const quoted = message.reply_to_message;
      if (cmd === "apply" && source.text.includes("<attached-")) return "带附件的消息请重新发送，原文件保留在会话中。";
      if (cmd === "apply" && (chat.group || !agentId || !quoted?.text || quoted.from?.id !== account.ownerId ||
        !account.deliveries.some(row => row.kind === "inbound" && deliveredTo(chat, row) && row.telegramId === quoted.message_id && row.messageId === source.id))) {
        return "请回复本会话最近一条由你发送的私聊文字消息。房间消息请直接更正。";
      }
      if (cmd === "retry" && source.requestPending && !source.requestCancelled) return "请求仍在等待处理，请先查询 /status。";
      if (cmd === "retry" && !source.requestCancelled && source.turnSucceeded !== false &&
        !path.slice(path.indexOf(source) + 1).some(m => m.turnSucceeded === false || m.stoppedBy)) {
        return "未确认上次请求失败或停止，未重复执行。";
      }
      if (roomId) {
        await deps.room.send({ groupId: roomId, threadId, sender, text: source.text, sendId, replyToId: source.replyToId });
      } else {
        const text = cmd === "apply" ? withoutAttachmentTags(quoted!.text!) : source.text;
        const original = account.deliveries.find(row => row.kind === "inbound" && row.messageId === source.id && deliveredTo(chat, row));
        if (original) {
          const oldVersion = original.version;
          original.version = sendId;
          try {
            const message = await deps.retry(agentId!, threadId, source, text, sendId, sender);
            original.messageId = message.id;
          } catch (error) {
            original.version = oldVersion;
            throw error;
          }
        } else await deps.retry(agentId!, threadId, source, text, sendId, sender);
      }
      return "已在原会话重新执行。";
    }
    if (chat.group) return help(true);
    if (cmd === "agents" || cmd === "agent") {
      const agents = targets().filter(t => !t.room);
      const matches = agents.filter(t => t.name === args.join(" ") || t.id === args[0]);
      if (cmd === "agents" || matches.length !== 1) return "用 /agent 名称 切换\n" + agents.map(t => t.name).join(" · ");
      const agent = matches[0]!;
      if (agentId === agent.id) return current();
      const previous = agent.threads.find(t => t.id === chat.lastThread?.[agent.id]);
      bind(account, chat, { agentId: agent.id, threadId: previous?.id ?? "" }, false, sendId);
      return "已切换到 " + agent.name + " · " + (previous?.title ?? "新会话") + "。使用 /threads 选择会话。";
    }
    if (cmd === "threads" || cmd === "thread") {
      const threads = entry.threads.slice(0, 20);
      const match = threads.find(t => t.id.slice(0, 8) === args[0]);
      if (!match || cmd === "threads") return "用 /thread 编号 接续\n" + threads.map(t => t.id.slice(0, 8) + "  " + t.title.slice(0, 80)).join("\n");
      bind(account, chat, { agentId, roomId, threadId: match.id }, chat.notify);
      return "已接续 " + match.title + "\n" + link(account, chat.target!);
    }
    if (["models", "model", "once"].includes(cmd)) {
      if (!agentId) return "请先用 /agent 切换到单个助手。";
      return deps.model(agentId, threadId, cmd, args);
    }
    return help(chat.group);
  }

  async function receive(account: Account, api: TelegramApi, update: TelegramUpdate) {
    const message = update.message ?? update.edited_message;
    if (!message?.from || message.from.is_bot || message.sender_chat ||
      !["private", "supergroup", "group"].includes(message.chat.type) || (message.edit_date ?? message.date) < account.since) return;
    const group = message.chat.type !== "private";
    let text = (message.text ?? message.caption ?? "").trim();
    const match = text.match(/^\/(\w+)(?:@(\w+))?(?:\s|$)/);
    const cmd = match?.[1]?.toLowerCase();
    if (match?.[2] && match[2].toLowerCase() !== account.username.toLowerCase()) return;
    if (!account.ownerId) {
      if (!group && cmd === "start") account.candidate = { id: message.from.id, name: message.from.first_name };
      return;
    }
    if (account.ownerId !== message.from.id) return;
    const addr = { chatId: message.chat.id, topicId: message.is_topic_message ? message.message_thread_id : undefined };
    let chat = account.chats.find(c => sameTelegramChat(c, addr));
    if (!chat) {
      const topic = message.reply_to_message?.forum_topic_created?.name;
      const title = (message.chat.title ?? message.from.first_name) + (addr.topicId ? " · " + (topic || "#" + addr.topicId) : "");
      chat = { ...addr, group, title, since: Date.now() };
      account.chats.push(chat);
    }
    const peers = accounts.filter(a => a.enabled && a.ownerId === account.ownerId && a.chats.some(c => c.target && sameTelegramChat(c, addr)));
    const named = accounts.find(a => a.enabled && a.ownerId === account.ownerId && new RegExp("(?:^|\\s|/)@" + a.username + "(?=\\s|$|[，,。:：])", "i").test(text));
    if (group && !match?.[2]) {
      const picked = resolveMentions(text, store.bots).bots[0];
      const addressed = named ?? peers.find(a => a.agentId === picked?.id)
        ?? peers.find(a => a.id === message.reply_to_message?.from?.id) ?? peers[0];
      if (addressed && addressed !== account) return;
    }
    const sendId = "tg_" + fingerprint([addr.chatId, addr.topicId, message.message_id, group ? "room" : account.id].join(":"));
    const say = (line: string) => out.note(account, chat!, "update-" + update.update_id, line);
    const sender = { name: "Telegram · " + message.from.first_name };
    const release = deps.claim();
    try {
      if (!chat.target) {
        if (group) {
          if (cmd === "start" || match?.[2]) say("请在 Web 设置 → 应用 → Telegram 选择该群组或话题可共享的会话。");
          return;
        }
        if (cmd !== "start") { say("发送 /start 开启新会话，或在 Web 设置中选择原会话。"); return; }
        bind(account, chat, { agentId: account.agentId, threadId: "" }, false, sendId);
      }
      if (!group && !cmd && !update.edited_message && chat.target?.agentId && text.startsWith("@")) {
        const addressed = resolveMentions(text, store.bots);
        const agent = addressed.bots[0];
        if (agent && !addressed.ambiguous.length && addressed.bots.length === 1 &&
          text.slice(1, agent.name.length + 1).toLowerCase() === agent.name.toLowerCase() && agent.id !== chat.target.agentId) {
          const entry = targets().find(t => !t.room && t.id === agent.id);
          if (!entry) throw new TelegramError("该助手当前不可用。");
          const previous = entry.threads.find(t => t.id === chat!.lastThread?.[agent.id]);
          bind(account, chat, { agentId: entry.id, threadId: previous?.id ?? "" }, false, sendId);
        }
      }
      const target = chat.target!;
      const { agentId, roomId, threadId } = target;
      if (!targets().some(t => t.id === (agentId ?? roomId) && t.threads.some(th => th.id === threadId))) {
        throw new TelegramError("原会话已不可用，请在 Web 重新绑定。");
      }
      const rows = (group ? accounts.flatMap(a => a.deliveries) : account.deliveries).filter(row => deliveredTo(chat!, row));
      const original = rows.find(row => row.kind === "inbound" && row.telegramId === message.message_id);
      if (group && !original && accounts.some(a => a.deliveries.some(r => r.kind === "inbound" && r.version === sendId))) return;
      if (update.edited_message) {
        if (original) say(roomId || group ? "原任务保留不变，请直接发送更正。" :
          "编辑不会重跑任务。如需更正最近一条文字请求，请在任务结束后回复该消息并发送 /apply。");
        return;
      }
      if (cmd) {
        if (account.lastCommand === update.update_id) return;
        const args = text.split(/\s+/).slice(1);
        const response = await command(account, chat, message, cmd, args, sender, sendId);
        if (!account.chats.includes(chat)) return;
        account.lastCommand = update.update_id;
        say(response);
        return;
      }
      if (original) {
        const existing = store.messagesFor(threadId).find(m => m.sendId === sendId);
        if (existing) original.messageId = existing.id;
        if (existing || (roomId ? queuedChannelMessage(roomId, threadId, sendId) : queuedSteeredMessage(agentId!, threadId, sendId))) return;
      }
      const quoted = message.reply_to_message?.message_id;
      const reference = quoted && rows.find(row => row.telegramId === quoted && ["inbound", "text", "file"].includes(row.kind));
      const replyTo = reference ? store.messagesFor(threadId).find(m => m.id === reference.messageId) : undefined;
      if (named && (group || named === account)) text = text.replace(new RegExp("@" + named.username + "\\b", "i"), "").trim();
      let mentions: string[] | undefined;
      const members = store.bots.filter(b => roomId ? store.group(roomId)?.memberIds.includes(b.id) : b.id === agentId);
      const selected = resolveMentions(text, members);
      if (selected.ambiguous.length || (/^@\S+/.test(text) && !selected.bots.length)) {
        throw new TelegramError("请选择可用助手：" + members.map(b => b.name).join("、"));
      }
      if (roomId) {
        const direct = named && members.find(b => b.id === named.agentId);
        const replied = replyTo?.role === "bot" && replyTo.from ? members.find(b => b.id === replyTo.from!.botId) : undefined;
        const chosen = selected.bots[0] ?? direct ?? replied;
        if (chosen) {
          if (!selected.bots.length) text = "@" + chosen.name + " " + text;
          mentions = [chosen.id];
        }
      }
      if (!text && !message.photo?.length && !message.document && !message.voice && !message.audio && !message.video) return;
      const input = await telegramInput(api, message, text);
      if (!accounts.includes(account) || !account.chats.includes(chat) || chat.target !== target || !account.enabled) {
        if (input.path) deleteAttachment(input.path);
        return;
      }
      const row: Delivery = original ?? { ...addr, key: sendId, threadId, messageId: sendId, version: sendId,
        part: 0, kind: "inbound", status: "sent", telegramId: message.message_id };
      if (!original) account.deliveries.push(row);
      save();
      try {
        if (messageTextRefusal(input.text)) throw new TelegramError("消息过长，请分段发送。");
        const common = { text: input.text, threadId, sendId, sender, mentions };
        const receipt = roomId
          ? await deps.room.send({ ...common, groupId: roomId, replyToId: replyTo?.id })
          : await deps.send({ ...common, botId: agentId!, replyTo, personPresent: true, trigger: { kind: "owner" }, followUp: "queue" });
        if ("message" in receipt && receipt.message) row.messageId = receipt.message.id;
        if ("queued" in receipt && receipt.queued) say("已加入原会话队列。");
      } catch (error) {
        if (!store.messagesFor(threadId).some(m => m.sendId === sendId)) {
          if (input.path) deleteAttachment(input.path);
          account.deliveries = account.deliveries.filter(r => r !== row);
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof TelegramError && (error.retryMs || error.code === 0)) throw error;
      say(telegramProblem(error));
    } finally { release(); }
  }
  return { receive, bind, targets };
}
