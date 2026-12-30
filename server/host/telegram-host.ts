import type { Topic } from "../../shared/agency.ts";
import type { RepairHost } from "../agency/repair.ts";
import { boundRole, repairTeam, ROLE_IDS } from "../agency/role-bindings.ts";
import { setTimeout as wait } from "node:timers/promises";
import { repairScope, sameTelegramChat, type TelegramAction, type TelegramState, type TelegramStatus } from "../../shared/telegram.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/pass.ts";
import { telegramApi, telegramCanSend, TelegramError, telegramProblem, telegramToken, type TelegramApi, type TelegramUpdate } from "../telegram-api.ts";
import { liveParts, liveRow, mandateNoticeReceipt, shortMandateNotice, telegramOutbox, telegramThreadLink } from "../telegram-outbox.ts";
import { telegramStore, type Account } from "../telegram-store.ts";
import { telegramInbox, type TelegramTasks } from "./telegram-inbox.ts";

export function createTelegramHost(deps: TelegramTasks & {
  dataDir: string;
  available(): boolean;
  owner(auth: RequestAuth): boolean;
  userName(): string;
  request?: typeof fetch;
}) {
  const disk = telegramStore(deps.dataDir);
  const accounts: Account[] = [];
  type Connection = { abort: AbortController; api: TelegramApi; state: TelegramState; error?: string; blocked: Set<number> };
  const running = new Map<Account, Connection>();
  let storageError: string | undefined, started = false;
  try { accounts.push(...disk.load()); } catch {
    storageError = "无法读取 Telegram 连接。请检查服务数据目录中的加密文件和密钥。";
  }

  function save() {
    if (storageError) throw new TelegramError(storageError);
    try {
      for (const account of accounts) {
        // 已确认的旧回执仅用于引用。重启补投从各会话最后观察的时间继续。
        if (account.deliveries.length > 1200) {
          const recent = account.deliveries.slice(-1000);
          account.deliveries = [...account.deliveries.slice(0, -1000).filter(row =>
            row.status !== "sent" || liveRow(row) || row.repair || row.recordRef?.startsWith("repair/")), ...recent];
        }
      }
      if (accounts.length) disk.save(accounts);
      else disk.clear();
    } catch {
      storageError = "Telegram 配置或回执写入失败，已暂停同步。请检查磁盘后重启。";
      stop();
      throw new TelegramError(storageError);
    }
  }

  function valid(chat: Account["chats"][number]) {
    const t = chat.target;
    if (!t) return false;
    if (t.roomId) {
      const task = deps.store.groupTaskByThread(t.roomId, t.threadId);
      return !!task && !task.archivedAt && !deps.store.group(t.roomId)?.dm;
    }
    const bot = t.agentId && deps.store.bot(t.agentId);
    const task = bot && deps.store.taskByThread(bot.id, t.threadId);
    return !!bot && !bot.hidden && !bot.movedTo && !bot.home && !!task && !task.archivedAt && !task.outside && !task.professionalTask;
  }

  function investmentAccount(account:Account) {
    if(!account.managedBy || !account.ownerId)return false;
    const chief=boundRole(deps.store.bots,"vp"), lead=boundRole(deps.store.bots,"investChief");
    return !!chief && !!lead && lead.id===account.agentId && accounts.some(a=>a.id===account.managedBy &&
      a.enabled && a.ownerId===account.ownerId && !a.managedBy && a.agentId===chief.id);
  }

  function canTrade(account: Account, chat: Account["chats"][number]) {
    if (!account.enabled || !account.ownerId || running.get(account)?.blocked.has(chat.chatId)) return false;
    if(account.managedBy)return investmentAccount(account) && !chat.group && !chat.topicId && chat.chatId===account.ownerId &&
      chat.target?.agentId===account.agentId;
    if(!account.agentId || account.agentId!==boundRole(deps.store.bots,"vp")?.id)return false;
    return chat.group ? !!chat.trade || valid(chat) : chat.chatId === account.ownerId;
  }

  function privateSender(a:Account,c:Account["chats"][number]) {
    return !c.group && c.topicId==null && c.chatId>0 && c.chatId===a.ownerId && canTrade(a,c) &&
      (a.managedBy?investmentAccount(a):!!a.agentId && a.agentId===boundRole(deps.store.bots,"vp")?.id);
  }
  const out = telegramOutbox({
    privateSender,
    store: deps.store, accounts, save, userName: deps.userName, valid, canTrade,
    api(a) {
      const live = running.get(a);
      return live && (live.state === "online" || live.state === "retrying") ? live.api : undefined;
    },
  });
  const inbox = telegramInbox(deps, accounts, out, save, canTrade, channelOf);

  function pause(account: Account) {
    running.get(account)?.abort.abort();
    running.delete(account);
    out.stop(account);
  }

  async function managedBot(manager: Account, api: TelegramApi, { user, bot }: NonNullable<TelegramUpdate["managed_bot"]>) {
    if (!manager.ownerId || manager.managedBy || !bot.is_bot || bot.id === manager.id) return;
    const child = accounts.find(a => a.id === bot.id);
    if (child && child.managedBy !== manager.id) return;
    if (user.is_bot || manager.ownerId !== user.id) {
      if (child) {
        pause(child);
        child.enabled = false;
      }
      return;
    }
    const matches = inbox.targets().filter(t => !t.room && t.name === bot.first_name);
    const agentId = child?.agentId ?? (matches.length === 1 && matches[0]!.id);
    // A Telegram display name cannot establish a new privileged link.
    if (!child && (agentId === ROLE_IDS.investChief || agentId === ROLE_IDS.vp)) return;
    if (!agentId || agentId === manager.agentId || accounts.some(a => a !== child && a.managedBy === manager.id && a.agentId === agentId)) return;
    const token = await api.managedToken(bot.id);
    if (token === child?.token || running.get(manager)?.api !== api) return;
    await change({ action: "connect", id: child?.id, token, ownerId: manager.ownerId, agentId, web: manager.web }, manager.id);
  }

  async function listen(account: Account) {
    if (!started || !account.enabled || running.has(account) || storageError || !deps.available()) return;
    const abort = new AbortController();
    const api = telegramApi(account.token, abort.signal, deps.request);
    const live: Connection = { abort, api, state: "connecting", blocked: new Set() };
    running.set(account, live);
    let delay = 1000, verified = false;
    while (!abort.signal.aborted) {
      try {
        if (!verified) {
          const me = await api.verify();
          if (abort.signal.aborted) break;
          if (me.id !== account.id) throw new TelegramError("Bot 身份不匹配。", 401);
          if (!account.managedBy) {
            // 同一群所有话题共用一次成员检查，之后由 my_chat_member 实时更新。
            const groups = new Set(account.chats.filter(chat => chat.group).map(chat => chat.chatId));
            await Promise.all([...groups].map(async id => {
              if (await api.canSend(id, me.id) === false) live.blocked.add(id);
            }));
            if (abort.signal.aborted) break;
          }
          account.username = me.username;
          verified = true;
          live.state = "online";
          out.recover(account);
        }
        const updates = await api.poll(account.offset);
        if (abort.signal.aborted) break;
        live.state = "online";
        live.error = undefined;
        for (const update of updates) {
          if (update.update_id < account.offset) continue;
          if (abort.signal.aborted || !deps.available()) return;
          if (update.managed_bot) {
            try {
              await managedBot(account, api, update.managed_bot);
            } catch (error) {
              if (!(error instanceof TelegramError) || error.retryMs || error.code === 0) throw error;
              const owner = account.chats.find(c => !c.group && c.chatId === account.ownerId);
              if (owner) out.note(account, owner, "managed-" + update.update_id, "成员账号连接失败。" + telegramProblem(error));
            }
          } else if (update.my_chat_member) {
            const { chat, new_chat_member: member } = update.my_chat_member;
            const joined = telegramCanSend(member);
            if (!account.managedBy) {
              if (joined) live.blocked.delete(chat.id);
              else live.blocked.add(chat.id);
            } else if (chat.id < 0) {
              account.memberChats = (account.memberChats ?? []).filter(id => id !== chat.id);
              if (joined) account.memberChats.push(chat.id);
            }
          } else await inbox.receive(account, api, update);
          if (abort.signal.aborted) break;
          account.offset = update.update_id + 1;
          account.receivedAt = Date.now();
          save();
        }
        delay = 1000;
      } catch (error) {
        if (abort.signal.aborted) break;
        live.error = telegramProblem(error);
        if (error instanceof TelegramError && [409, 401].includes(error.code)) {
          live.state = error.code === 409 ? "conflict" : "error";
          break;
        }
        live.state = "retrying";
        await wait(error instanceof TelegramError && error.retryMs || delay, undefined, { signal: abort.signal }).catch(() => {});
        delay = Math.min(delay * 2, 60_000);
      }
    }
  }

  function start() {
    started = true;
    for (const account of accounts) void listen(account);
  }

  function stop() {
    started = false;
    for (const account of accounts) pause(account);
  }

  function status(): TelegramStatus {
    return {
      available: true, error: storageError, targets: inbox.targets(),
      connections: accounts.map(a => {
        const live = running.get(a);
        return {
          id: a.id, username: a.username, managedBy: a.managedBy, ownerId: a.ownerId, candidate: a.candidate,
          agentId: a.agentId, enabled: a.enabled, receivedAt: a.receivedAt, deliveredAt: a.deliveredAt,
          state: live?.state ?? "off", error: live?.error,
          chats: a.chats.map(({ chatId, topicId, title, group, forum, trade, entryId, target, notify }) => ({ chatId, topicId, title, group, forum, trade, entryId, target, notify })),
          issues: a.deliveries.filter(r => r.status === "failed" || r.status === "unknown").map(r => ({
            key: r.key, chat: a.chats.find(c => sameTelegramChat(c, r))?.title ?? "会话已解除",
            detail: r.error ?? "投递未完成", unknown: r.status === "unknown", retry: r.kind !== "progress" && !liveRow(r),
          })),
        };
      }),
    };
  }

  async function change(action: TelegramAction, managedBy?: number) {
    if (storageError) throw new TelegramError(storageError);
    let account = accounts.find(a => a.id === action.id);
    if (action.action === "connect" || action.action === "settings") {
      if (!inbox.targets().some(t => !t.room && t.id === action.agentId)) throw new TelegramError("请选择默认助手。");
      if (action.ownerId != null && (!Number.isSafeInteger(action.ownerId) || action.ownerId <= 0)) throw new TelegramError("请填写数值用户 ID。");
      const url = new URL(process.env.OMB_PUBLIC_URL || action.web);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new TelegramError("请填写 Web 地址。");
      const web = url.origin + url.pathname;
      if (action.action === "connect") {
        const token = telegramToken.safeParse(action.token);
        if (!token.success) throw new TelegramError("请检查 BotFather 提供的 Token。");
        const me = await telegramApi(token.data, new AbortController().signal, deps.request).verify();
        if (action.id && (!account || account.id !== me.id)) throw new TelegramError("替换 Token 必须属于原 Bot。其他 Bot 请单独添加。");
        if (!account && accounts.some(a => a.id === me.id)) throw new TelegramError("这个 Bot 已连接，请在原连接中替换 Token。");
        if (!account) {
          account = { id: me.id, username: me.username, managedBy, token: token.data, agentId: action.agentId, web,
            offset: 0, since: Math.floor(Date.now() / 1000), enabled: true, chats: [], deliveries: [] };
          accounts.push(account);
        } else account.token = token.data;
      }
      if (!account) throw new TelegramError("找不到这个 Bot。");
      pause(account);
      if (account.ownerId !== action.ownerId) {
        account.ownerId = action.ownerId;
        account.chats = [];
        account.deliveries = [];
        account.since = Math.floor(Date.now() / 1000);
        if (account.candidate && account.candidate.id === action.ownerId) {
          const chat = { chatId: account.candidate.id, group: false, title: account.candidate.name, since: Date.now() };
          account.chats.push(chat);
          delete account.candidate;
          inbox.bind(account, chat, { agentId: action.agentId, threadId: "" });
        } else delete account.candidate;
      }
      account.agentId = action.agentId;
      account.web = web;
      account.enabled = action.action === "connect" || action.enabled === true;
      save();
      void listen(account);
      return;
    }
    if (!account) throw new TelegramError("找不到这个 Bot。");
    if (action.action === "disconnect") {
      pause(account);
      accounts.splice(accounts.indexOf(account), 1);
    } else if (action.action === "topic") {
      const group = account.chats.find(c => c.chatId === action.chatId && c.group && c.forum && !c.topicId);
      const target = inbox.targets().find(t => t.id === action.targetId);
      const live = running.get(account);
      if (!group || !target || !account.ownerId || live?.state !== "online") throw new TelegramError("先在已连接的话题群的 General 发送 /start。");
      if (account.chats.some(c => c.chatId === group.chatId && c.topicId && (c.target?.agentId ?? c.target?.roomId) === target.id)) {
        throw new TelegramError("该助手或房间已经有话题。");
      }
      if (action.threadId && !target.threads.some(t => t.id === action.threadId)) throw new TelegramError("会话不存在或已归档。");
      const topicId = await live.api.createTopic(group.chatId, target.name);
      const chat = { chatId: group.chatId, topicId, group: true, title: group.title + " · " + target.name, since: Date.now() };
      account.chats.push(chat);
      inbox.bind(account, chat, { ...(target.room ? { roomId: target.id } : { agentId: target.id }), threadId: action.threadId ?? "" });
      return;
    } else if (action.action === "bind") {
      const chat = account.chats.find(c => sameTelegramChat(c, action));
      if (!chat || !account.ownerId) throw new TelegramError("请先完成身份绑定并在 Telegram 发送 /start。");
      // Web 显式改绑时取消旧线程的共享，群内 /new 才保留本话题可接续的历史。
      if (chat.group && action.target?.threadId !== chat.target?.threadId) delete chat.sharedThreads;
      inbox.bind(account, chat, action.target, action.notify);
      return;
    } else if (action.action === "retry") {
      const item = account.deliveries.find(r => r.key === action.key);
      if (!item || liveRow(item) || !["unknown", "failed"].includes(item.status) || item.kind === "progress") throw new TelegramError("这条投递无法重试。");
      item.status = "pending";
      delete item.error;
      out.wake(account);
    } else throw new TelegramError("不支持的操作。");
    save();
  }

  const route: RouteHandler = async ({ path, method, req, res, auth, readBody, json }) => {
    if (path !== "/api/telegram") return PASS;
    res.setHeader("Cache-Control", "no-store");
    if (!deps.owner(auth) || !deps.available()) return json(res, method === "GET" ? 200 : 403, { available: false });
    if (method === "GET") return json(res, 200, status());
    if (method !== "POST") return json(res, 405, { error: "不支持的操作。" });
    try {
      const action = await readBody(req) as TelegramAction;
      await change(action);
      return json(res, 200, status());
    } catch (error) { return json(res, 400, { error: telegramProblem(error) }); }
  };

  deps.store.onChange(event => { if (started && !storageError) out.changed(event); });
  function scrub(text: string) {
    for (const account of accounts) text = text.replaceAll(account.token, "[Telegram Token]");
    return text;
  }
  function subscribed(threadId: string) {
    return deps.available() && accounts.some(a => a.enabled && a.ownerId &&
      a.chats.some(c => c.notify && c.target?.threadId === threadId));
  }
  function channelOf(a:Account,c:Account["chats"][number]):Topic {
    const direct=!c.group && investmentAccount(a);
    return {account:a.id,chat:c.chatId,topic:c.topicId,
      title:c.group?c.title:(deps.store.bot(a.agentId)?.name??a.username)+" · Telegram 私聊",
      ...(direct?{investmentAgent:a.agentId,manager:a.managedBy}:{})};
  }
  function channels(): Topic[] {
    return accounts.flatMap(a=>
      a.chats.filter(c=>canTrade(a,c))
        .map(c=>channelOf(a,c)));
  }
  function mandateNotice(topic:Topic,key:string,ref:string,line?:string) {
    if(storageError)return;
    const prior=mandateNoticeReceipt(accounts,topic,key,ref);
    if(prior.status!=="absent")return prior;
    if(!line)return;
    const a=accounts.find(item=>item.id===topic.account && item.enabled && item.ownerId);
    const chat=a?.chats.find(c=>c.chatId===topic.chat && c.topicId===topic.topic);
    if(!a || !chat || !canTrade(a,chat) || !shortMandateNotice(line))return {status:"failed"};
    const link=new URL("/trade",a.web);
    link.hash=ref;
    const delivery=out.note(a,chat,key,line,!chat.group && chat.chatId>0 && link.protocol==="https:"?[[{text:"查看判断与依据",url:link.href}]]:undefined);
    if(!delivery)return;
    delivery.recordRef="mandate/"+ref;
    save();
    return {status:delivery.status,message:delivery.telegramId};
  }
  function liveNotice(key:string,mandate:string,text:string|undefined,agent?:string,original?:Topic) {
    if(storageError || agent && agent!==ROLE_IDS.investChief)return;
    const ref="live/"+mandate;
    const existing=accounts.filter(a=>a.deliveries.some(d=>d.messageId===key));
    if(existing.length>1)return;
    const prior=existing[0];
    if(prior){
      const rows=prior.deliveries.filter(r=>r.messageId===key);
      const proof=rows[0].live;
      if(!proof){
        if(!rows.some(row=>row.recordRef===ref) || rows.some(row=>row.recordRef && row.recordRef!==ref))return;
        // Legacy rows cannot attest the original account or expected chunk count.
        const status=(["unknown","failed","sending","pending","sent"] as const).find(s=>rows.some(r=>r.status===s));
        return {status:status??"unknown",verified:false,channel:undefined,message:undefined};
      }
      if(rows[0].recordRef!==ref || prior.id!==proof.account || proof.owner!==prior.ownerId ||
        prior.agentId!==proof.agent || proof.agent!==ROLE_IDS.vp && proof.agent!==agent ||
        original && original.chat>0 && original.chat!==proof.owner)return;
      const result=liveParts(rows);
      if(!result)return;
      return {...result,verified:true,channel:{account:prior.id,chat:proof.owner,title:"Telegram 私聊"}};
    }
    if(!text || !original || original.topic!=null || original.chat<=0)return;
    const chief=boundRole(deps.store.bots,"vp");
    const managers=accounts.filter(a=>!!chief && !a.managedBy && a.enabled && a.ownerId && a.agentId===chief.id &&
      original.chat===a.ownerId && (original.account===a.id || accounts.some(child=>child.id===original.account &&
        child.managedBy===a.id && child.ownerId===a.ownerId && child.agentId===ROLE_IDS.investChief)));
    if(managers.length!==1)return;
    const manager=managers[0];
    const investors=agent?accounts.filter(a=>a.managedBy===manager.id && a.agentId===agent &&
      a.chats.some(c=>privateSender(a,c))):[];
    if(investors.length>1)return;
    const account=investors[0]??manager;
    const chat=account.chats.find(c=>privateSender(account,c));
    if(!chat || !account.ownerId || !account.agentId)return;
    const link=new URL("/trade",account.web);
    link.hash=mandate;
    const buttons:import("../telegram-api.ts").TelegramButtons=account===manager?
      [[{text:"暂停实盘",callback_data:"live:pause"}]]:[[{text:"联系大总管暂停实盘",url:"https://t.me/"+manager.username}]];
    if(link.protocol==="https:")buttons.push([{text:"查看账本",url:link.href}]);
    if(!out.note(account,chat,key,text,buttons))return;
    const rows=account.deliveries.filter(d=>d.messageId===key);
    for(const row of rows){
      row.recordRef=ref;
      row.threadId="";
      row.live={account:account.id,owner:account.ownerId,agent:account.agentId,parts:rows.length};
    }
    save();
    out.wake(account);
    return {status:"pending",verified:true,channel:channelOf(account,chat)};
  }
  const repairHost: RepairHost = {
    team:()=>repairTeam(deps.store.bots),
    checkDelivery(_since,topic) {
      const {chief}=repairHost.team();
      const a=accounts.find(item=>item.enabled && item.ownerId && (topic?item.id===topic.account:!!chief && !item.managedBy && item.agentId===chief));
      const chat=a?.chats.find(c=>topic?c.chatId===topic.chat && c.topicId===topic.topic:!c.group && c.chatId===a.ownerId && !c.topicId);
      const online=!!a && running.get(a)?.state==="online";
      const target=!!a && !!chat && canTrade(a,chat);
      const ok=online && target && !storageError;
      return {ok,summary:ok?"原 Telegram 账号在线，目标会话可投递":"原 Telegram 连接、会话或存储尚未恢复",
        reading:{online,target,storage:!storageError}};
    },
    notice(change,kind,mandate,text) {
      // 只有大总管与本人的私聊承载正式变更。切换聊天对象不会把批准按钮带到另一个账号或群。
      const {chief}=repairHost.team();
      const bound=change.request?.channel;
      const candidates=accounts.filter(item=>!!chief && item.enabled && item.ownerId && !item.managedBy && item.agentId===chief &&
        (!bound || item.id===bound.account && item.ownerId===change.request?.owner));
      if(candidates.length!==1)return;
      const [a]=candidates;
      const chat=a?.chats.find(c=>!c.group && c.chatId===a.ownerId && !c.topicId);
      if(!a.ownerId || !a.agentId || !chat || !privateSender(a,chat) || storageError)return;
      const key="repair-"+kind+"-"+change.id;
      if(accounts.some(account=>account.deliveries.some(r=>r.messageId===key && (account!==a || !sameTelegramChat(r,chat)))))return;
      const ref=kind==="request"?"repair/"+change.id:"repair-result/"+change.id;
      let row=a.deliveries.findLast(d=>d.messageId===key && sameTelegramChat(d,chat));
      if(!row && text) {
        const details=new URL("/trade",a.web);
        details.hash=mandate;
        const buttons:import("../telegram-api.ts").TelegramButtons=[];
        if(kind==="request"){
          const callback=(label:string,action:string)=>({text:label,callback_data:"repair:"+change.id+":"+action});
          buttons.push([callback("修复并部署","approve"),callback("暂缓","defer"),callback("查看详情","details")]);
        }else if(details.protocol==="https:"){
          const task=change.task;
          buttons.push([{text:"查看原工作",url:details.href},...(task?.thread?[{text:"查看研发任务",
            url:telegramThreadLink(a,{agentId:task.agent,threadId:task.thread})}]:[])]);
        }
        row=out.note(a,chat,key,text,buttons.length?buttons:undefined);
        if(row){
          const parts=a.deliveries.filter(d=>d.messageId===key);
          for(const part of parts){
            part.recordRef=ref;
            part.threadId="";
            part.repair={owner:a.ownerId,account:a.id,agent:a.agentId,parts:parts.length,scopeProof:repairScope(change)};
          }
          save();
          out.wake(a);
        }
      }
      const marker=row?.repair;
      if(!marker || row?.recordRef!==ref || marker.account!==a.id || marker.owner!==a.ownerId || marker.agent!==a.agentId)return;
      const result=liveParts(a.deliveries.filter(d=>d.messageId===key));
      return result && {...result,scopeProof:marker.scopeProof,owner:a.ownerId,channel:{account:a.id,chat:chat.chatId,title:chat.title}};
    },
  };
  return { start, stop, route, scrub, subscribed, runtime: out.runtime, notify: out.notify, channels, mandateNotice, liveNotice, repairHost };
}
