import { createHash } from "node:crypto";
import { isCancelledTranscriptRow } from "../shared/client-cancel.ts";
import { failedTurnCause } from "../shared/failed-turn.ts";
import { lastNonReceipt } from "../src/lib/receipts.ts";
import { sameTelegramChat, type TelegramChat, type TelegramTarget } from "../shared/telegram.ts";
import type { RuntimeEvent } from "./contracts.ts";
import type { Notification } from "./notify.ts";
import { redactSecretsInText } from "./redact.ts";
import type { Store, Message, StoreChange } from "./store.ts";
import { telegramChunks, TelegramError, telegramProblem, type TelegramButtons, type TelegramApi } from "./telegram-api.ts";
import { deliverFile, telegramContent } from "./telegram-media.ts";
import type { Account, Delivery } from "./telegram-store.ts";
import type { Topic } from "../shared/agency.ts";

export const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 28);
export const destination = (chat: Pick<TelegramChat, "chatId" | "topicId">) => chat.chatId + ":" + (chat.topicId ?? 0);
export const deliveredTo = (chat: TelegramChat, item: Delivery) => sameTelegramChat(chat, item) && item.threadId === chat.target?.threadId;
type Chat = Account["chats"][number];
type End = { account: Account; chat: Chat };

// A mandate digest is deliberately one short message. Never infer delivery from a last part,
// another thread or the account that happens to be selected after a restart.
export function mandateNoticeReceipt(accounts:readonly Pick<Account,"id"|"deliveries">[],topic:Topic,key:string,ref:string){
  const matches=accounts.flatMap(a=>a.deliveries.filter(d=>d.messageId===key).map(d=>({account:a.id,d})));
  if(!matches.length)return {status:"absent" as const};
  const {account,d}=matches[0];
  if(matches.length!==1 || account!==topic.account || d.chatId!==topic.chat || d.topicId!==topic.topic ||
    d.part!==0 || d.kind!=="notice" || d.live || d.repair || d.recordRef!=="mandate/"+ref ||
    !["pending","sending","sent","unknown","failed"].includes(d.status) ||
    d.status==="sent" && (!d.telegramId || !Number.isSafeInteger(d.telegramId) || d.telegramId<1))
    return {status:"unknown" as const};
  return d.status==="sent"?{status:d.status,message:d.telegramId}:{status:d.status};
}

export function shortMandateNotice(line:string){
  return telegramChunks(redactSecretsInText(line)).length===1;
}

export function liveRow(row:Delivery) {
  return !!row.live || row.recordRef?.startsWith("live/") ||
    row.kind==="notice" && /^(?:live-(?!pause-)|inference-breaker-)/.test(row.messageId);
}

export function queuedDelivery(row:Delivery) {
  return row.status==="pending" && (!liveRow(row) || !!row.live) &&
    (!/^repair-(request|notification)-/.test(row.messageId) || !!row.repair);
}

/** Check the whole message. A successful final chunk alone proves nothing. */
export function liveParts(input:Delivery[]):{status:Delivery["status"];message?:number}|undefined {
  const rows=[...input].sort((a,b)=>a.part-b.part);
  const first=rows[0], proof=first?.live??first?.repair;
  if(!proof || proof.parts!==rows.length || (first.live?!first.recordRef?.startsWith("live/"):
      !first.repair?.scopeProof || !/^repair(-result)?\//.test(first.recordRef??"")) ||
    rows.some((r,i)=>{
      const marker=first.live?r.live:r.repair;
      return r.kind!=="notice" || r.part!==i || r.recordRef!==first.recordRef || r.messageId!==first.messageId ||
        r.chatId!==proof.owner || r.topicId!=null || marker?.account!==proof.account || marker.owner!==proof.owner ||
        marker.agent!==proof.agent || marker.parts!==proof.parts || r.repair?.scopeProof!==first.repair?.scopeProof ||
        r.status==="sent" && (!Number.isSafeInteger(r.telegramId) || !r.telegramId || r.telegramId<1);
    }))return;
  for(const status of ["unknown","failed","sending","pending"] as const)
    if(rows.some(r=>r.status===status))return {status};
  if(!rows.every(r=>r.status==="sent") || new Set(rows.map(r=>r.telegramId)).size!==rows.length)return;
  return {status:"sent" as const,message:rows.at(-1)!.telegramId};
}

export function readyPart(row:Delivery,rows:Delivery[]) {
  return row.status==="pending" && liveParts(rows)?.status==="pending" &&
    rows.every(r=>r.part<row.part?r.status==="sent":r.status==="pending");
}

// 模型在首个字之前失败时，Web 只会留下失败活动和回执，不会有 turnSucceeded 文本。
export function telegramRequest(path: Message[]) {
  const source = path.findLast(m => m.role === "user" && m.kind === "text" && !m.automated && !m.from && !m.aside && !m.peerAsk);
  const after = source ? path.slice(path.indexOf(source) + 1) : [];
  const waiting = after.some(m => m.card?.requestId && !m.card.answered && !m.card.expired && !m.card.dismissed);
  const last = lastNonReceipt(after);
  const error = last?.kind === "activity" && last.tool?.ok === false && failedTurnCause(last.tool.name) !== null ? last.tool : undefined;
  const stopped = source?.requestCancelled || last?.stoppedBy || (last && isCancelledTranscriptRow(last));
  const failed = !!error || (last?.turnSucceeded ?? source?.turnSucceeded) === false;
  return { source, waiting, stopped, failed, error };
}

// 群内只展示可操作的提示，原始执行器错误留在 Web 会话中。
export function telegramFailure(error?: Message["tool"]) {
  if (error?.limitResetsAt) {
    if (error.limitResetsAt <= Date.now()) return "上次任务因模型额度用尽而中断。已到预计恢复时间，可发送 /retry 重试。";
    const at = new Date(error.limitResetsAt).toLocaleString("zh-CN", {
      timeZone: "Asia/Singapore", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
    return "模型额度已用尽，预计 " + at + "（UTC+8）恢复。之后发送 /retry 重试原请求。";
  }
  if (error?.setup) return "助手需要重新配置，请查看 Web 原会话。";
  if (error?.partial) return "任务部分完成，请在 Web 原会话查看未完成的步骤。";
  return "上次任务失败，请查看原会话。可发送 /retry 重试。";
}

export function telegramThreadLink(account: Account, target: TelegramTarget) {
  const url = new URL("/agents", account.web);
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
  canTrade(account: Account, chat: Chat): boolean;
  privateSender(account:Account,chat:Chat):boolean;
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
    return old ?? next;
  }

  function note(account: Account, chat: Chat, id: string, line: string, buttons?: TelegramButtons) {
    return telegramChunks(redactSecretsInText(line)).map((part, index, parts) =>
      put({ account, chat }, id, "notice", fingerprint(part), index, undefined, part, undefined,
        index === parts.length - 1 ? buttons : undefined)).at(-1);
  }

  function remove(row: Delivery) {
    if (row.kind === "inbound" || row.kind === "remove" || row.status === "unknown" || liveRow(row) || row.repair) return;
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
    const speaker = msg.role === "user" ? undefined : msg.from?.botId ?? msg.threadRef?.botId ?? store.botByThread(thread)?.id;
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
      line = stopped ? "已停止" : event.ok ? "处理完成" : telegramFailure(telegramRequest(store.activePath(threadId)).error);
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

  // Telegram 只允许原发送者原位编辑。进度变成最终答复后也沿用同一身份。
  function senderApi(account: Account, row: Delivery, api: TelegramApi) {
    if (row.chatId >= 0 || row.kind === "notice") return api;
    if (row.telegramId) {
      if (!row.sentBy || row.sentBy === account.id) return api;
      const original = accounts.find(a => a.id === row.sentBy && a.ownerId === account.ownerId);
      const active = original && deps.api(original);
      if (!active) throw new TelegramError("原发言助手已离线，恢复连接后可重试。");
      return active;
    }
    const child = row.speaker && accounts.find(a => a.managedBy === account.id && a.agentId === row.speaker &&
      a.ownerId === account.ownerId && a.memberChats?.includes(row.chatId));
    const client = child && deps.api(child);
    row.sentBy = child && client ? child.id : account.id;
    return client || api;
  }

  async function deliver(account: Account, item: Delivery, api: TelegramApi) {
    const { chatId, topicId, telegramId, threadId, messageId } = item;
    if (item.kind === "remove") {
      if (telegramId) await api.remove(chatId, telegramId);
      return;
    }
    if (item.kind === "notice") return api.send(chatId, topicId, item.note!, telegramId, undefined, item.buttons);
    const namedSpeaker = item.sentBy && item.sentBy !== account.id && item.speaker
      && accounts.some(a => a.id === item.sentBy && a.agentId === item.speaker);
    if (item.kind === "progress") {
      const stream = draft.get(threadId + ":" + messageId)?.text;
      const name = !namedSpeaker && item.speaker && store.bot(item.speaker)?.name;
      const body = stream && item.note === "正在回复…" ? redactSecretsInText(stream, item.speaker) : item.note;
      return api.send(chatId, topicId, [name, body].filter(Boolean).join("\n"), telegramId, undefined, item.buttons);
    }
    const msg = store.messagesFor(threadId).find(m => m.id === messageId);
    if (!msg) throw new TelegramError("原消息已删除。");
    const { parts, files, who } = present(msg, item.speaker);
    if (item.kind === "file") return deliverFile(api, chatId, topicId, files[item.part]!, who);
    const replyTo = msg.replyToId && (chatId < 0 ? accounts.flatMap(a => a.deliveries) : account.deliveries).find(row => row.messageId === msg.replyToId &&
      row.threadId === threadId && sameTelegramChat(row, item) && row.telegramId);
    const part = parts[item.part];
    if (!part) throw new TelegramError("原消息内容已变更。");
    const heading = who + "\n";
    const text = namedSpeaker && !item.part && part.startsWith(heading) ? part.slice(heading.length) : part;
    return api.send(chatId, topicId, text, telegramId, replyTo ? replyTo.telegramId : undefined);
  }

  function nextDelivery(account: Account, row: Delivery) {
    const gap = row.chatId < 0 ? 3100 : 1050;
    return Math.max(row.nextAt ?? 0, account.limitedUntil ?? 0, (lastSent.get(account.id + ":" + row.chatId) ?? 0) + gap);
  }

  function wake(account: Account) {
    if (timers.has(account) || writing.has(account) || !deps.api(account)) return;
    const row = account.deliveries.find(queuedDelivery);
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
    const row = account.deliveries.find(queuedDelivery);
    if (!row || !api || writing.has(account)) return;
    const chat = account.chats.find(c => sameTelegramChat(c, row));
    const marker=row.live??row.repair;
    if ((liveRow(row) || row.repair) && (!chat || !deps.privateSender(account,chat) || marker?.account!==account.id ||
        marker.owner!==account.ownerId || marker.agent!==account.agentId ||
        !readyPart(row,account.deliveries.filter(d=>d.messageId===row.messageId)))) {
      row.status="failed";
      row.error="专用通知的原身份、收件人或消息分片未核实，已停止发送。";
      save();
      return wake(account);
    }
    if (!chat || (row.threadId && (!deliveredTo(chat, row) || !deps.valid(chat)))) {
      account.deliveries = account.deliveries.filter(item => item !== row);
      save();
      return wake(account);
    }
    if (nextDelivery(account, row) > Date.now()) return wake(account);
    writing.add(account);
    try {
      try {
        if (row.recordRef?.startsWith("mandate/") && !deps.canTrade(account, chat)) {
          throw new TelegramError("该会话已不可投递，请重新选择投资回执的接收位置。");
        }
        const sender = senderApi(account, row, api);
        const snapshot = { ...row };
        row.status = "sending";
        save();
        const result = await deliver(account, snapshot, sender);
        row.telegramId = result;
        row.status = row.version === snapshot.version ? "sent" : "pending";
        row.error = undefined;
        row.nextAt = undefined;
        if (row.status === "sent") { row.sentAt = Date.now(); delete row.note; delete row.buttons; }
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
