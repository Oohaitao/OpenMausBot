import { sameTelegramChat, telegramChatLink, telegramThreadTitle, type TelegramTarget, type TelegramStatus } from "../../shared/telegram.ts";
import { resolveMentions } from "../../shared/room-mentions.ts";
import type { ResolvedSender } from "../../shared/wire.ts";
import { withoutAttachmentTags } from "../bot-api.ts";
import { readFile } from "node:fs/promises";
import type { Incoming } from "../agency/index.ts";
import type { Topic } from "../../shared/agency.ts";
import type { Repairs } from "../agency/repair.ts";
import { boundRole } from "../agency/role-bindings.ts";
import { deleteAttachment } from "../attachments.ts";
import { queuedChannelMessage } from "../channel-queue.ts";
import type { DirectSendInput, DirectSendReceipt } from "../direct-send.ts";
import { redactSecretsInText } from "../redact.ts";
import { messageTextRefusal } from "../message-text.ts";
import type { RoomMessages } from "../routes/channels.ts";
import { queuedSteeredMessage } from "../steer-queue.ts";
import type { Store, Message } from "../store.ts";
import { TelegramError, telegramProblem, type TelegramApi, type TelegramButtons, type TelegramMessage, type TelegramUpdate } from "../telegram-api.ts";
import { telegramInput } from "../telegram-media.ts";
import { deliveredTo, liveRow, fingerprint, telegramFailure, telegramRequest, telegramThreadLink, type telegramOutbox } from "../telegram-outbox.ts";
import type { Account, Delivery } from "../telegram-store.ts";

type Chat = Account["chats"][number];
export interface TelegramTasks {
  store: Store;
  repair?: Pick<Repairs,"receive">;
  mandate?(input:Incoming):Promise<{text:string;reference?:string;chart?:string}|undefined>;
  claim(): () => void;
  workspace?(target: TelegramTarget, group: boolean, symbol?: string, recordRef?: string): Promise<{ text: string; href?: string; risk?: boolean } | undefined>;
  send(input: DirectSendInput): Promise<DirectSendReceipt>;
  room: RoomMessages;
  busy(target: TelegramTarget): boolean;
  stop(botId: string, thread: string, sender?: ResolvedSender): Promise<void>;
  retry(botId: string, thread: string, source: Message, text: string, sendId: string, sender?: ResolvedSender): Promise<Message>;
  model(botId: string, thread: string, command: string, args: string[]): Promise<string>;
}

function tradeLinks(web:string,ref?:string):TelegramButtons|undefined {
  const link=new URL("/trade",web);
  if(link.protocol!=="https:")return;
  if(ref){
    link.hash=ref;
    return [[{text:ref.startsWith("home?")?"查看同一行情图":"查看本次记录",url:link.href}]];
  }
  return [[{text:"行情与资金",url:link.href},{text:"决策记录",url:link.href+"#records"},{text:"研究室",url:link.href+"#lab"}]];
}

function decisionList(web: string, q: string, buttons: TelegramButtons, line: string) {
  const link = new URL("/trade", web);
  link.hash = q ? "records?" + new URLSearchParams({ q }) : "records";
  if (link.protocol !== "https:") return line + "\n" + link.href;
  buttons.push([{ text: "查看决策记录", url: link.href }]);
  return line;
}

function help(group: boolean, investment: boolean) {
  return ["直接发消息、图片或文件，回复消息可接着聊。",
    ...(investment ? ["/trade BTCUSDT 1h 只查行情 · /trade 研究 BTCUSDT 的风险 交给投资负责人",
      "/trade 单次观察：核实 BTC 的风险 · 不启动持续跟踪",
      "/cases 本会话委托 · 回复判断可追问或修订",
      "/records BTC 查看本会话最近 3 条判断，可按品种、结论或编号搜索"] : ["回复来信可纠正或补充。"]),
    "/status 进度 · /stop 停止 · /retry 重试 · /notify 通知",
    "/redeliver 补发上次投递失败的结果",
    "/threads 接续会话 · /new 新会话 · /unlink 解绑",
    "/model 当前模型 · /models 选择模型 · /once 仅当前会话",
    group ? "/agents 话题目录 · 在团队话题用 @成员 指定助手" : "/agents 选择助手 · 回复编辑后的文字发 /apply 重跑"].join("\n");
}

// Ordinary conversation must never create a mandate. Keep ledger lookups and explicit requests.
function investmentShortcut(text: string) {
  const line = text.replace(/[？?。]$/, "").trim();
  return /^(?:单次观察|仅本次|只看这次|投资(?:委托|任务|研究)?)[：:\s]+./s.test(line) ||
    /^(?:查看|查询)?(?:我的)?(?:交易)?名单$/.test(line) ||
    /^(?:(?:查看|查询|当前|AI\s*正在研究|正在研究)?(?:研究)?(?:课题|研究方向|研究名单)|(?:AI\s*)?(?:正在研究什么|在研究什么|为什么(?:没(?:有)?)?研究))(?:\s+.+)?$/i.test(line) ||
    /^(?:进度|状态|查看)$/.test(line);
}

export function telegramInbox(deps: TelegramTasks, accounts: Account[], out: ReturnType<typeof telegramOutbox>,
  save: () => void, canTrade: (account: Account, chat: Chat) => boolean, channelOf:(account:Account,chat:Chat)=>Topic) {
  const { store } = deps;
  function targets(): TelegramStatus["targets"] {
    return [
      ...store.bots.filter(b => !b.hidden && !b.movedTo && !b.home).map(b => ({
        id: b.id, name: b.name, room: false, section: b.section,
        threads: store.tasks(b.id).filter(t => !t.archivedAt && !t.outside && !t.professionalTask)
          .map(t => ({ id: t.threadId, title: t.title || "未命名会话" })),
      })),
      ...store.groups.filter(g => !g.dm).map(g => ({
        id: g.id, name: g.name, room: true, section: g.section, memberIds: g.memberIds,
        threads: store.groupTasks(g.id).filter(t => !t.archivedAt)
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
    if (chat.group && !chat.topicId && !chat.entryId) {
      chat.entryId = account.deliveries.find(r => sameTelegramChat(chat, r) && r.kind === "notice" && r.telegramId)?.telegramId;
    }
    if (!target || target.threadId !== chat.target?.threadId) {
      account.deliveries = account.deliveries.filter(row => !sameTelegramChat(chat, row) || liveRow(row) ||
        row.recordRef?.startsWith("repair/") || row.recordRef?.startsWith("repair-result/"));
      chat.since = Date.now();
      delete chat.latestAt;
    }
    if (chat.group && target) {
      if (target.agentId !== chat.target?.agentId || target.roomId !== chat.target?.roomId) delete chat.sharedThreads;
      chat.sharedThreads = [target.threadId, ...(chat.sharedThreads ?? []).filter(id => id !== target.threadId)].slice(0, 50);
    } else if (!target) delete chat.sharedThreads;
    if (!chat.group && target?.agentId) {
      chat.lastThread ??= {};
      chat.lastThread[target.agentId] = target.threadId;
    } else delete chat.lastThread;
    chat.target = target;
    chat.notify = !!target && notify;
    save();
  }

  // 按钮只能操作发出它的绑定。换会话后，旧菜单不再控制新的任务。
  const menuKey = (chat: Chat) => fingerprint([chat.chatId, chat.topicId, chat.target?.threadId, chat.since].join(":")).slice(0, 12);
  function button(chat: Chat, text: string, action: string) {
    return { text: redactSecretsInText(text), callback_data: menuKey(chat) + ":" + action };
  }
  function menu(chat: Chat): TelegramButtons {
    return [[button(chat, "进度", "status"), button(chat, "会话", "threads"), button(chat, chat.group ? "话题" : "助手", "agents")],
      [...(chat.target?.agentId ? [button(chat, "当前模型", "model")] : []),
        button(chat, chat.notify ? "关闭通知" : "开启通知", "notify " + (chat.notify ? "off" : "on"))]];
  }

  // 普通发送和房间重试都先登记 Telegram 来源，避免 Web 把问题及附件再发回原群。
  async function submit(account: Account, chat: Chat, input: {
    telegramId: number; sendId: string; sender?: ResolvedSender; text: string; path?: string;
    replyTo?: Message; mentions?: string[]; original?: Delivery;
  }) {
    const { agentId, roomId, threadId } = chat.target!;
    const { telegramId, sendId, sender, replyTo, mentions, original } = input;
    const row: Delivery = original ?? { chatId: chat.chatId, topicId: chat.topicId, key: sendId, threadId, messageId: sendId, version: sendId,
      part: 0, kind: "inbound", status: "sent", telegramId };
    if (!original) account.deliveries.push(row);
    save();
    try {
      if (messageTextRefusal(input.text)) throw new TelegramError("消息过长，请分段发送。");
      const common = { text: input.text, threadId, sendId, sender, mentions };
      const receipt = roomId
        ? await deps.room.send({ ...common, sender: sender ?? { name: "Telegram" }, groupId: roomId, replyToId: replyTo?.id })
        : await deps.send({ ...common, botId: agentId!, replyTo, personPresent: true, trigger: { kind: "owner" }, followUp: "queue" });
      if ("message" in receipt && receipt.message) row.messageId = receipt.message.id;
      return "queued" in receipt && receipt.queued;
    } catch (error) {
      if (!store.messagesFor(threadId).some(m => m.sendId === sendId)) {
        if (input.path) deleteAttachment(input.path);
        account.deliveries = account.deliveries.filter(r => r !== row);
      }
      throw error;
    }
  }

  async function records(account: Account, chat: Chat, sendId: string, q: string, buttons: TelegramButtons) {
    if (!canTrade(account, chat)) return "请在投资负责人私聊或已绑定的群里查看决策记录。";
    const result = await deps.mandate?.({
      event: sendId, text: "/records " + q,
      channel: channelOf(account,chat),
    });
    return decisionList(account.web, q, buttons, result?.text ?? "当前无法读取投资判断，请在 Web 查看。");
  }

  async function command(account: Account, chat: Chat, message: TelegramMessage, cmd: string, args: string[], sender: ResolvedSender | undefined, sendId: string, buttons: TelegramButtons) {
    const target = chat.target!;
    const { agentId, roomId, threadId } = target;
    const entry = targets().find(t => t.id === (agentId ?? roomId))!;
    const title = telegramThreadTitle(entry.name, entry.threads.find(t => t.id === threadId)?.title ?? "");
    const current = () => {
      const { source, waiting, stopped, failed, error } = telegramRequest(store.activePath(threadId));
      const state = waiting ? "等待你确认" : deps.busy(target) ? "正在执行" : stopped ? "已停止"
        : failed ? telegramFailure(error) : source?.requestPending ? "等待接续" : "当前空闲";
      const label = title === entry.name ? entry.name : entry.name + " · " + title;
      return [label, state].join("\n");
    };
    if(["start","help","status"].includes(cmd) && !chat.group && account.agentId && !account.managedBy &&
      boundRole(store.bots,"vp")?.id===account.agentId && chat.chatId===account.ownerId)
      buttons.push([{text:"暂停实盘",callback_data:"live:pause"}]);
    if (cmd === "start" || cmd === "help") return current() + "\n" + help(chat.group, canTrade(account, chat));
    if (cmd === "records") return records(account, chat, sendId, args.join(" "), buttons);
    if (cmd === "status" || cmd === "redeliver") {
      const results = account.deliveries.filter(row => deliveredTo(chat, row) && (row.kind === "text" || row.kind === "file") ||
        !chat.group && sameTelegramChat(chat,row) && (row.recordRef?.startsWith("repair/") || row.recordRef?.startsWith("repair-result/")));
      const failed = results.filter(row => row.status === "failed");
      const unknown = results.filter(row => row.status === "unknown").length;
      if (cmd === "redeliver") {
        const last = failed.at(-1);
        if (!last) return unknown ? "上次投递回执未知。请先核对原消息，未重复发送。" : "当前会话没有可补发的失败结果。";
        for (const item of failed.filter(row => row.messageId === last.messageId)) {
          item.status = "pending";
          delete item.error;
          delete item.nextAt;
        }
        save();
        out.wake(account);
        return "已排队补发最后一条失败结果，仅重送失败部分，不会重跑模型。";
      }
      const pending = results.filter(row => row.status === "pending" || row.status === "sending").length;
      const summary = await deps.workspace?.(target, chat.group);
      if (summary?.risk) buttons.push([{ text: "核对资金与风控", url: new URL("#quant/settings?section=risk",account.web).href }]);
      if (summary?.href) {
        buttons.push([{ text: "查看系统日志", url: new URL(summary.href, account.web).href },
          { text: "打开 Web 原会话", url: telegramThreadLink(account, target) }]);
      }
      return [current(), pending && "等待投递 " + pending, failed.length && "投递失败 " + failed.length + " 项，可发 /redeliver",
        unknown && "投递回执未知 " + unknown + " 项，请先核对原消息。", summary?.text].filter(Boolean).join("\n");
    }
    if (cmd === "unlink") { bind(account, chat); return "已解除同步。原会话保留在 Web。"; }
    if (cmd === "stop") {
      if (!deps.busy(target)) return "当前没有正在执行的任务。";
      if (roomId) await deps.room.stop(roomId, threadId);
      else await deps.stop(agentId!, threadId, sender);
      return "已请求停止当前任务。";
    }
    if (cmd === "new") {
      if (deps.busy(target)) return "当前任务仍在运行，请完成后新建或先 /stop。";
      bind(account, chat, { agentId, roomId, threadId: "" }, chat.notify, sendId);
      return "已新建会话。";
    }
    if (cmd === "apply" || cmd === "retry") {
      if (deps.busy(target)) return "请等待当前任务结束，或先使用 /stop。";
      const path = store.activePath(threadId);
      const { source, waiting, stopped, failed } = telegramRequest(path);
      if (!source || source.via || source.at < chat.since || !source.text) return "没有可重试的当前请求。";
      const quoted = message.reply_to_message;
      if (cmd === "apply" && source.text.includes("<attached-")) return "带附件的消息请重新发送，原文件保留在会话中。";
      if (cmd === "apply" && (chat.group || !agentId || !quoted?.text || quoted.from?.id !== account.ownerId ||
        !account.deliveries.some(row => row.kind === "inbound" && deliveredTo(chat, row) && row.telegramId === quoted.message_id && row.messageId === source.id))) {
        return "请回复本会话最近一条由你发送的私聊文字消息。房间消息请直接更正。";
      }
      if (cmd === "retry" && (waiting || (source.requestPending && !stopped))) return "请求仍在等待处理，请先查询 /status。";
      if (cmd === "retry" && !stopped && !failed) {
        return "未确认上次请求失败或停止，未重复执行。";
      }
      if (roomId) {
        const replyTo = source.replyToId ? path.find(m => m.id === source.replyToId) : undefined;
        const queued = await submit(account, chat, { telegramId: message.message_id, sendId, sender, text: source.text, replyTo });
        if (queued) return "重试已加入原会话队列。";
      } else {
        const text = cmd === "apply" ? withoutAttachmentTags(quoted!.text!) : source.text;
        const original = account.deliveries.find(row => row.kind === "inbound" && row.messageId === source.id && deliveredTo(chat, row));
        if (original) {
          const oldVersion = original.version;
          original.version = sendId;
          try {
            const message = await deps.retry(agentId!, threadId, source, text, sendId, sender ?? source.sender);
            original.messageId = message.id;
          } catch (error) {
            original.version = oldVersion;
            throw error;
          }
        } else await deps.retry(agentId!, threadId, source, text, sendId, sender ?? source.sender);
      }
      return "已在原会话重新执行。";
    }
    if (cmd === "notify") {
      if (args[0] === "on" || args[0] === "off") {
        chat.notify = args[0] === "on";
        save();
      }
      return (chat.notify ? "已开启" : "已关闭") + (chat.group ? "当前会话通知" : "助手通知");
    }
    if (cmd === "agents" || cmd === "agent") {
      const all = targets();
      if (chat.group) {
        for (const c of account.chats) {
          if (c.chatId !== chat.chatId || !c.target) continue;
          const url = telegramChatLink(c);
          const t = all.find(t => t.id === (c.target?.agentId ?? c.target?.roomId));
          if (url && t) buttons.push([{ text: t.room ? t.name + " · 讨论" : t.name, url }]);
        }
        const room = account.chats.find(c => c.chatId === chat.chatId && !c.topicId)?.target?.roomId;
        const members = all.find(t => t.id === room)?.memberIds ?? [];
        const names = members.flatMap(id => all.find(t => t.id === id)?.name ?? []);
        if (names.length && buttons.length <= 1) {
          return "本群可点名 " + names.length + " 位成员，输入 @成员名 和问题，或直接回复成员的消息。\n" + names.join("、");
        }
        return buttons.length ? "选择当前团队的讨论或助手话题。" : "在团队讨论中用 @成员 指定助手。";
      }
      const agents = all.filter(t => !t.room);
      const matches = agents.filter(t => t.name === args.join(" ") || t.id === args[0]);
      if (cmd === "agents" || matches.length !== 1) {
        const manager = accounts.find(a => a.id === account.managedBy && a.ownerId === account.ownerId) ?? account;
        const sections = [...new Set(agents.flatMap(t => t.section ? [t.section] : []))];
        const key = (name: string) => fingerprint(name).slice(0, 12);
        const selected = cmd === "agents" && sections.find(name => key(name) === args[0]);
        const rooms = manager.chats.filter(c => c.target?.roomId && !c.topicId &&
          all.some(t => t.id === c.target?.roomId && (t.section || "") === (selected || "")));
        for (const t of agents.filter(t => (t.section || "") === (selected || ""))) {
          const topic = selected && manager.chats.find(c => c.topicId && c.target?.agentId === t.id && rooms.some(r => r.chatId === c.chatId));
          const url = topic && telegramChatLink(topic);
          if (url) {
            buttons.push([{ text: t.name + " · 话题", url }]);
            continue;
          }
          const member = accounts.find(a => a.enabled && a.ownerId === account.ownerId && a.agentId === t.id &&
            (a === manager || a.managedBy === manager.id));
          buttons.push([member && member !== account ? { text: t.name, url: "https://t.me/" + member.username } : button(chat, t.name, "agent " + t.id)]);
        }
        if (!selected) {
          for (const name of sections) buttons.push([button(chat, name, "agents " + key(name))]);
        }
        for (const c of rooms) {
          const url = telegramChatLink(c);
          const room = all.find(t => t.id === c.target?.roomId);
          if (url && room) buttons.push([{ text: "进入 " + room.name + " 讨论", url }]);
        }
        if (selected) buttons.push([button(chat, "返回团队目录", "agents")]);
        return selected ? selected + " · 选择成员话题或团队讨论。如需私聊，发送 /agent 名称。" : "选择助手或团队，也可发送 /agent 名称。";
      }
      const agent = matches[0]!;
      if (agentId === agent.id) return current();
      if (deps.busy(target)) return "当前任务仍在运行，请完成后切换或先 /stop。";
      const previous = agent.threads.find(t => t.id === chat.lastThread?.[agent.id]);
      bind(account, chat, { agentId: agent.id, threadId: previous?.id ?? "" }, false, sendId);
      return "已切换到 " + agent.name + " · " + (previous?.title ?? "新会话") + "。使用 /threads 选择会话。";
    }
    if (cmd === "threads" || cmd === "thread") {
      const threads = entry.threads.filter(t => !chat.group || t.id === threadId || chat.sharedThreads?.includes(t.id));
      const match = threads.find(t => t.id === args[0] || t.id.slice(0, 8) === args[0]);
      if (!match || cmd === "threads") {
        const page = Math.min(Math.max(0, Math.ceil(threads.length / 8) - 1), Math.max(0, parseInt(args[0] ?? "", 10) || 0));
        const pageThreads = threads.slice(page * 8, page * 8 + 8);
        for (const t of pageThreads) {
          buttons.push([button(chat, (t.id === threadId ? "✓ " : "") + telegramThreadTitle(entry.name, t.title).slice(0, 40) + " · " + t.id.slice(0, 6), "thread " + t.id)]);
        }
        const nav = [];
        if (page) nav.push(button(chat, "上一页", "threads " + (page - 1)));
        if ((page + 1) * 8 < threads.length) nav.push(button(chat, "下一页", "threads " + (page + 1)));
        if (nav.length) buttons.push(nav);
        return entry.name + (chat.group ? " · 仅显示本话题共享的会话" : " · 点击接续原会话") + "\n/new 新建会话";
      }
      if (match.id === threadId) return current();
      if (deps.busy(target)) return "当前任务仍在运行，请完成后切换或先 /stop。";
      bind(account, chat, { agentId, roomId, threadId: match.id }, chat.notify);
      return "已接续 " + match.title;
    }
    if (cmd === "models" || cmd === "once" || cmd === "model") {
      if (!agentId) return "请在助手的独立话题或私聊中选择模型。";
      return deps.model(agentId, threadId, cmd, args);
    }
    return help(chat.group, canTrade(account, chat));
  }

  async function receive(account: Account, api: TelegramApi, update: TelegramUpdate) {
    const query = update.callback_query;
    const message = query ? { ...query.message, from: query.from } : update.message ?? update.edited_message;
    if (!message?.from || message.from.is_bot || message.sender_chat ||
      !["private", "supergroup", "group"].includes(message.chat.type) || (message.edit_date ?? message.date) < account.since) return;
    const group = message.chat.type !== "private";
    // 群中只有主 Bot 接收指令，成员 Bot 负责自己的私聊和团队内发言。
    if (group && account.managedBy) return;
    if(query?.data==="live:pause" || !query && /^(?:暂停实盘|\/pause_live(?:@\w+)?|\/trade\s+暂停实盘)$/i.test(message.text?.trim()??"")) {
      if(group || !account.enabled || account.managedBy || !account.agentId || boundRole(store.bots,"vp")?.id!==account.agentId ||
        message.from.id!==account.ownerId || message.chat.id!==account.ownerId || update.edited_message ||
        query && query.message.from?.id!==account.id)return;
      const chat=account.chats.find(c=>!c.group && !c.topicId && c.chatId===message.chat.id);
      if(!chat)return;
      const result=await deps.mandate?.({event:"tg-live:"+update.update_id,pauseLive:true,text:"暂停实盘",
        channel:{account:account.id,chat:chat.chatId,title:chat.title}}).catch(()=>undefined);
      const answer=result?.text??"暂停未确认，请立即在网页核对";
      if(query)await api.answer(query.id,answer).catch(()=>{});
      out.note(account,chat,"live-pause-"+update.update_id,answer);
      return;
    }
    // 请示与投资引用互不通用。同意要落在大总管原消息上，编辑消息和失效按钮不得触发新任务。
    const original=query?.message??message.reply_to_message;
    const repairRow=original && account.deliveries.findLast(row=>row.recordRef?.startsWith("repair/") &&
      row.telegramId===original.message_id && row.chatId===message.chat.id && !row.topicId && row.status==="sent");
    if(query?.data.startsWith("repair:") || repairRow) {
      const chat=account.chats.find(c=>!c.group && c.chatId===message.chat.id && !c.topicId);
      const id=repairRow?.recordRef?.slice(7);
      const line=message.text?.trim();
      const choice=query?query.data.split(":")[2]:line==="修复" || line==="同意" || line==="修复并部署"?"approve":
        line==="暂缓"?"defer":line==="拒绝"?"reject":"details";
      if(!deps.repair || !chat || !id || !repairRow || !original || account.managedBy || !account.enabled || update.edited_message ||
        !account.agentId || boundRole(store.bots,"vp")?.id!==account.agentId ||
        message.from.id!==account.ownerId || message.chat.id!==account.ownerId || original.from?.id!==account.id ||
        query && query.data!=="repair:"+id+":"+choice ||
        (choice!=="approve" && choice!=="defer" && choice!=="details" && choice!=="reject")){
        if(query)await api.answer(query.id,"请示已失效，请核对原消息。").catch(()=>{});
        return;
      }
      const release=deps.claim();
      try {
        const response=deps.repair.receive({id,action:choice,owner:message.from.id,message:original.message_id,scopeProof:repairRow.repair?.scopeProof,
          via:query?"button":"reply",replyMessage:query?undefined:message.message_id,answer:query?choice:line,
          channel:{account:account.id,chat:chat.chatId,title:chat.title},event:"tg-repair:"+account.id+":"+update.update_id,at:Date.now()});
        if(query)await api.answer(query.id,choice==="details"?undefined:response.slice(0,180)).catch(()=>{});
        if(!query || choice==="details")out.note(account,chat,"repair-answer-"+update.update_id,response);
      } finally { release(); }
      return;
    }
    if (query) {
      const chat = account.chats.find(c => c.chatId === message.chat.id &&
        c.topicId === (message.is_topic_message ? message.message_thread_id : undefined));
      const action = query.data.slice(13);
      const valid = query.from.id === account.ownerId && query.message.from?.id === account.id && chat?.target &&
        query.data.startsWith(menuKey(chat) + ":") && /^(status|agents( [a-f0-9]{12})?|agent [\w-]+|model|notify (on|off)|threads( \d+)?|thread [\w-]+)$/.test(action);
      await api.answer(query.id, valid ? undefined : "菜单已失效，请重新发送 /help。").catch(() => {});
      if (!valid) return;
    }
    let text = query ? "/" + query.data.slice(13) : (message.text ?? message.caption ?? "").trim();
    const match = text.match(/^\/(\w+)(?:@(\w+))?(?:\s|$)/);
    let cmd = match?.[1]?.toLowerCase();
    const childHere = (a: Account) => group && a.managedBy === account.id && a.ownerId === account.ownerId &&
      a.enabled && a.memberChats?.includes(message.chat.id);
    const addressedTo = match?.[2]?.toLowerCase();
    const memberBot = addressedTo && accounts.find(a => childHere(a) && a.username.toLowerCase() === addressedTo);
    if (addressedTo && addressedTo !== account.username.toLowerCase() && !memberBot) return;
    if (!account.ownerId) {
      if (!group && cmd === "start") account.candidate = { id: message.from.id, name: message.from.first_name };
      return;
    }
    if (account.ownerId !== message.from.id || (!group && message.chat.id !== account.ownerId)) return;
    const addr = { chatId: message.chat.id, topicId: message.is_topic_message ? message.message_thread_id : undefined };
    let chat = account.chats.find(c => sameTelegramChat(c, addr));
    if (chat && message.chat.is_forum) chat.forum = true;
    if (!chat) {
      if (group && (cmd !== "start" || update.edited_message)) return;
      const topic = message.reply_to_message?.forum_topic_created?.name;
      const title = (message.chat.title ?? message.from.first_name) + (addr.topicId ? " · " + (topic || "#" + addr.topicId) : "");
      chat = { ...addr, group, forum: message.chat.is_forum, title, since: Date.now() };
      account.chats.push(chat);
    }
    const peers = accounts.filter(a => a.enabled && a.ownerId === account.ownerId && a.chats.some(c => c.target && sameTelegramChat(c, addr)));
    // /ask@成员Bot 的收件人写在命令里，去掉命令后仍要保留点名。
    const named = (cmd === "ask" && memberBot) || accounts.find(a => a.enabled && a.ownerId === account.ownerId &&
      new RegExp("(?:^|\\s|/)@" + a.username + "(?=\\s|$|[，,。:：])", "i").test(text));
    if (group && !query && !match?.[2]) {
      const picked = resolveMentions(text, store.bots).bots[0];
      const addressed = (named?.managedBy === account.id ? account : named) ?? peers.find(a => a.agentId === picked?.id)
        ?? peers.find(a => a.id === message.reply_to_message?.from?.id) ?? peers[0];
      if (addressed && addressed !== account) return;
    }
    const sendId = "tg_" + fingerprint([addr.chatId, addr.topicId, message.message_id, group ? "room" : account.id].join(":"));
    const say = (line: string, buttons?: TelegramButtons) => out.note(account, chat!, "update-" + update.update_id, line, buttons);
    // The sender ID was verified above. Native owner messages have no external sender.
    // Keep the Telegram sendId for replies, delivery and deduplication.
    const own = !group && !chat.group && addr.chatId === account.ownerId && !message.forward_origin;
    const sender = own && !chat.target?.roomId ? undefined : { name: "Telegram · " + message.from.first_name };
    // 已绑定的普通群和私聊仅接管明确的投资命令及投资回执，其他消息仍由原助手处理。
    const investmentCommand = text === "我的委托" || (cmd && ["trade", "cases", "case", "mandate", "mandates", "follow", "records"].includes(cmd));
    if (investmentCommand && memberBot) return;
    // 话题根消息只用于导航，真正的投资回执同时匹配会话、话题和消息编号。
    const reply = message.reply_to_message;
    const replyId = reply?.message_id === chat.topicId || reply?.forum_topic_created ? undefined : reply?.message_id;
    const receipt = replyId && account.deliveries.findLast(d => d.telegramId === replyId && sameTelegramChat(d, addr));
    const mandateRef = receipt && receipt.recordRef?.startsWith("mandate/") ? receipt.recordRef.slice(8) : undefined;
    const direct=!!channelOf(account,chat).investmentAgent && !group && chat.chatId===account.ownerId;
    if(direct && !update.edited_message && cmd==="start" && chat.target?.agentId!==account.agentId)
      bind(account,chat,{agentId:account.agentId,threadId:""},false,sendId);
    const investing=direct && chat.target?.agentId===account.agentId;
    const trade = !memberBot && (!account.managedBy || investing) &&
      ((chat.trade && !chat.target) || investmentCommand || mandateRef || investing &&
        (cmd ? ["start","help","ask"].includes(cmd) : own && investmentShortcut(text)));
    if (trade && (!canTrade(account, chat) || query || update.edited_message || (!text && !message.document))) return;
    const release = deps.claim();
    try {
      if (trade) {
        // A reply to an old manager briefing keeps its ledger reference.
        // Never reuse a Telegram message number across two bots.
        const member=!group && !account.managedBy && accounts.find(a=>a.managedBy===account.id &&
          a.ownerId===account.ownerId && a.chats.some(c=>canTrade(a,c)));
        const bot=member || account;
        const target=member?member.chats.find(c=>canTrade(member,c))!:chat;
        const channel=channelOf(bot,target);
        const answer=(line:string,buttons?:TelegramButtons)=>member?
          out.note(member,target,sendId,line,buttons):say(line,buttons);
        if(investing && (cmd==="start" || cmd==="help")){
          answer("我是投资负责人。投资简报会由我直接发给你，回复原判断就能继续追问。\n普通消息直接和我对话。发 /trade 加目标交办研究，发「交易名单」「正在研究什么」或 /records 查看判断。\n系统修复请示和紧急告警仍由大总管负责。",tradeLinks(bot.web));
          return;
        }
        let line = text.replace(/^@\w+\s+/, "");
        if (cmd === "trade" || cmd === "ask") line = text.slice(match![0].length).trim();
        if (cmd === "records") {
          const buttons: TelegramButtons = [];
          const body = await records(bot, target, sendId, text.slice(match![0].length).trim(), buttons);
          answer(body, buttons.length ? buttons : undefined);
          return;
        }
        if (cmd === "start" || cmd === "help" || cmd === "agents" || (!line && !replyId)) {
          answer("主机器人本人私聊可发送「暂停实盘」\n/trade BTCUSDT 1h 直接看行情，不调用 AI\n/trade 研究 BTCUSDT 的风险 交给投资负责人\n/trade 单次观察：核实 BTC 的风险 只问一次\n/cases 查看本会话委托\n/records BTC 查最近三条判断\n回复原判断问「为什么研究它」「当时名单」「当时输入」，直接查原件。也可追问、修订或暂停。", tradeLinks(bot.web));
          return;
        }
        if (!mandateRef && !/^\/|^我的委托$/.test(line)) line = "投资 " + line;
        let file: Incoming["file"];
        if (message.document) {
          const name = message.document.file_name ?? "附件";
          if (!/\.(?:txt|md|csv|tsv|json|log)$/i.test(name)) {
            answer("请补交可直接阅读的文本、Markdown、CSV 或 JSON 文件。");
            return;
          }
          const source = await telegramInput(api, message, line);
          if (source.path) file = { name, body: await readFile(source.path, "utf8"), original: source.path };
        }
        const result = await deps.mandate?.({event: sendId, reference: mandateRef, quoted: member?undefined:replyId, text: line, file,
          channel});
        if (result) {
          const notice = answer(result.text, tradeLinks(bot.web, result.chart ?? result.reference));
          if (notice && result.reference) notice.recordRef = "mandate/" + result.reference;
          save();
          return;
        }
        answer("请用 /cases 选择委托，或用 /trade 加研究目标。", tradeLinks(bot.web));
        return;
      }
      if (!chat.target) {
        if (group) {
          if (cmd === "start" || match?.[2]) say("已识别话题。首次共享请在 Web 设置 → Telegram 选择助手或房间。");
          return;
        }
        if (cmd !== "start" || update.edited_message) {
          say("发送 /start 开启会话，可在后面加助手名称。");
          return;
        }
        const name = text.slice(match![0].length).trim();
        const agentId = name ? targets().find(t => !t.room && t.name === name)?.id : account.agentId;
        if (!agentId) throw new TelegramError("没有找到该助手，请用 /start 加完整助手名称。");
        bind(account, chat, { agentId, threadId: "" }, false, sendId);
      }
      if (!group && !cmd && !update.edited_message && chat.target?.agentId && text.startsWith("@")) {
        const addressed = resolveMentions(text, store.bots);
        const agent = addressed.bots[0];
        if (agent && !addressed.ambiguous.length && addressed.bots.length === 1 &&
          text.slice(1, agent.name.length + 1).toLowerCase() === agent.name.toLowerCase() && agent.id !== chat.target.agentId) {
          const entry = targets().find(t => !t.room && t.id === agent.id);
          if (!entry) throw new TelegramError("该助手当前不可用。");
          const previous = entry.threads.find(t => t.id === chat!.lastThread?.[agent.id]);
          if (deps.busy(chat.target)) throw new TelegramError("当前任务仍在运行，请完成后切换或先 /stop。");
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
      if (!cmd && !original && !message.caption && canTrade(account, chat) && /^(?:(?:这次|当时|刚才)?(?:两个|两位)?智能体(?:分别)?看了什么|上次更新是什么时候|(?:这次)?(?:输入|输出|一共)?用了多少\s*Tokens?)[？?。]?$/i.test(text)) {
        const replyId = message.reply_to_message?.message_id;
        const prior = rows.findLast(row => replyId ? row.telegramId === replyId : row.kind !== "progress");
        if (prior?.recordRef?.startsWith("mandate/") && prior.status === "sent") {
          text = "/records " + prior.recordRef.split("/")[1];
          cmd = "records";
        }
      }
      if (!cmd && !original && !message.caption && !message.reply_to_message) {
        const query = text.match(/^(?:刚才|刚刚|今天|昨天|最近)?\s*([a-z0-9][a-z0-9:._/-]{0,47})\s*(?:今天|昨天|刚刚|刚才|最近)?\s*(?:为什么|为何|怎么)(?:没|没有)(?:开仓|买入|下单|行动|交易)[？?。]?$/i);
        if (query && canTrade(account, chat)) {
          cmd = "records";
          text = "/records " + query[1];
        }
        if (/^(?:(?:今天|现在|目前)?有?哪些任务(?:卡住|阻塞|失败)了?|今天(?:只告诉我|有)?(?:哪些|什么)?需要(?:我)?处理的事(?:情)?)[？?。]?$/.test(text)) cmd = "status";
      }
      if (cmd === "ask") {
        text = text.slice(match![0].length).trim();
        cmd = undefined;
      }
      if (cmd) {
        if (account.lastCommand === update.update_id) return;
        const args = text.split(/\s+/).slice(1);
        const buttons: TelegramButtons = [];
        const response = await command(account, chat, message, cmd, args, sender, sendId, buttons);
        if (!account.chats.includes(chat) || (["records", "status"].includes(cmd) && chat.target !== target)) return;
        account.lastCommand = update.update_id;
        if (!buttons.length && chat.target) {
          buttons.push(...menu(chat));
          buttons.push([{ text: "打开 Web 原会话", url: telegramThreadLink(account, chat.target) }]);
        }
        say(response, buttons.length ? buttons : undefined);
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
      if (group && named?.managedBy && (!childHere(named) || !members.some(b => b.id === named.agentId))) {
        throw new TelegramError("该助手不在当前会话，请从 /agents 选择对应话题。");
      }
      const selected = resolveMentions(text, members);
      if (selected.ambiguous.length || (/^@\S+/.test(text) && !selected.bots.length)) {
        throw new TelegramError("请选择可用助手：" + members.map(b => b.name).join("、"));
      }
      if (!text && !message.photo?.length && !message.document && !message.voice && !message.audio && !message.video) return;
      if (roomId) {
        const direct = named && members.find(b => b.id === named.agentId);
        const replied = replyTo?.role === "bot" && replyTo.from ? members.find(b => b.id === replyTo.from!.botId) : undefined;
        const chosen = selected.bots[0] ?? direct ?? replied;
        if (chosen) {
          if (!selected.bots.length) text = "@" + chosen.name + " " + text;
          mentions = [chosen.id];
        }
      }
      const input = await telegramInput(api, message, text);
      if (!accounts.includes(account) || !account.chats.includes(chat) || chat.target !== target || !account.enabled) {
        if (input.path) deleteAttachment(input.path);
        return;
      }
      if (await submit(account, chat, { telegramId: message.message_id, sendId, sender, ...input, replyTo, mentions, original })) {
        say("已加入原会话队列。");
      }
    } catch (error) {
      if (error instanceof TelegramError && (error.retryMs || error.code === 0)) throw error;
      say(telegramProblem(error));
    } finally { release(); }
  }
  return { receive, bind, targets };
}
