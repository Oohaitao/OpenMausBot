import { useEffect, useRef, useState } from "react";
import { ChevronDown, ExternalLink, Loader2, Send } from "lucide-react";
import { telegramChatLink, telegramThreadTitle, type TelegramAction, type TelegramChat, type TelegramConnection, type TelegramStatus } from "../../shared/telegram";
import { api, openThread } from "@/state/store";
import { ApiError } from "@/state/api";
import { useStoreRef } from "@/state/store-ref";
import { useShowThreads } from "@/lib/thread-preferences";
import { EMAIL_FIELD } from "./EmailMailbox";
import { SettingRow, SettingsGroup, SettingsRows, Switch } from "./SettingsPrimitives";

const primary = "ui-button ui-button-sm ui-button-primary";
const button = "ui-button ui-button-sm";
const subtle = "ui-button ui-button-sm ui-button-ghost";
const hint = "text-[13px] leading-5 text-ink-secondary";
const stateLabel = { off: "已暂停", connecting: "连接中", online: "已连接", retrying: "重连中", conflict: "连接冲突", error: "连接异常" };
const stamp = (at?: number) => at ? new Date(at).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "暂无";
const webAddress = () => window.location.origin + window.location.pathname;
type Controls = { targets: TelegramStatus["targets"]; busy: boolean; submit: (action: TelegramAction) => Promise<boolean> };

function ChatBinding({ chat, bot, targets, submit, busy }: Controls & { chat: TelegramChat; bot: TelegramConnection }) {
  const store = useStoreRef();
  const showThreads = useShowThreads();
  const target = chat.target;
  const [newTopic, setNewTopic] = useState("");
  const [topicThread, setTopicThread] = useState("");
  const team = target?.roomId ? targets.find(t => t.id === target.roomId) : undefined;
  const available = chat.forum && !chat.topicId ? targets.filter(t =>
    (!team?.memberIds || team.memberIds.includes(t.id)) &&
    !bot.chats.some(c => c.chatId === chat.chatId && (c.target?.agentId ?? c.target?.roomId) === t.id)) : [];
  const adding = available.find(t => t.id === newTopic);
  const [owner, setOwner] = useState(target?.roomId ?? target?.agentId ?? bot.agentId);
  const [thread, setThread] = useState(target?.threadId ?? "");
  const [notify, setNotify] = useState(!!chat.notify);
  const [edit, setEdit] = useState(!target);
  const selected = targets.find(t => t.id === owner);
  const saved = targets.find(t => t.id === (target?.agentId ?? target?.roomId));
  const topic = saved?.threads.find(t => t.id === target?.threadId);
  const link = telegramChatLink(chat);
  const title = saved && topic && telegramThreadTitle(saved.name, topic.title);
  const discussion = team?.name === "Everyone" ? "全员讨论" : "团队讨论";
  const label = chat.topicId ? chat.title.split(" · ").at(-1) : chat.forum ? discussion : chat.group ? chat.title : "私聊";
  const detail = saved && title ? [saved.name === label ? "" : saved.name, title === saved.name ? "与 Web 同步" : title].filter(Boolean).join(" · ") : "";
  const binding = { action: "bind" as const, id: bot.id, chatId: chat.chatId, topicId: chat.topicId };
  return <div className="flex min-w-0 flex-col gap-2 border-t border-(--settings-edge) pt-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0">
        <p className="break-words text-[13px] font-medium text-ink">{label}</p>
        <p className={hint}>{target ? detail || "原会话已不可用" : "尚未同步"}</p>
      </div>
      {target && !edit && <div className="flex flex-wrap gap-1">
        {link && <a className={subtle} href={link} target="_blank" rel="noreferrer">{chat.topicId ? "打开话题" : "打开讨论"}</a>}
        {topic && <button className={subtle} type="button" onClick={() => {
          store.dispatch({ type: "toggleAppSettings", open: false });
          openThread(store.dispatch, { botId: saved!.id, threadId: target.threadId }, store.state(), showThreads);
        }}>打开会话</button>}
        <button type="button" className={button} onClick={() => setEdit(true)}>管理</button>
      </div>}
    </div>
    {available.length > 0 && <div className="grid gap-2 sm:grid-cols-2">
      <select className={EMAIL_FIELD + " min-w-0 flex-1"} aria-label="为助手或房间新建话题" value={newTopic}
        onChange={e => { setNewTopic(e.target.value); setTopicThread(""); }}>
        <option value="">{team ? "选择本组助手" : "选择要加入群组的助手或房间"}</option>
        {available.map(t => <option key={t.id} value={t.id}>{t.room ? "房间 · " : t.section ? t.section + " · " : ""}{t.name}</option>)}
      </select>
      {adding && <select className={EMAIL_FIELD + " min-w-0"} aria-label="新话题要共享的会话"
        value={topicThread} onChange={e => setTopicThread(e.target.value)}>
        <option value="">新建会话</option>
        {adding.threads.map(t => <option value={t.id} key={t.id}>{t.title}</option>)}
      </select>}
      {adding && <button className={button + " justify-self-start"} type="button" disabled={busy || bot.state !== "online"}
        onClick={async () => {
          if (await submit({ action: "topic", id: bot.id, chatId: chat.chatId, targetId: adding.id, threadId: topicThread })) {
            setNewTopic("");
            setTopicThread("");
          }
        }}>{topicThread ? "创建话题并共享所选会话" : "创建话题和新会话"}</button>}
    </div>}
    {edit && <>
      <div className="grid gap-2 sm:grid-cols-2">
        <select className={EMAIL_FIELD} aria-label="助手或房间" value={owner} onChange={e => { setOwner(e.target.value); setThread(""); }}>
          {targets.map(t => <option value={t.id} key={t.id}>{t.room ? "房间 · " : t.section ? t.section + " · " : ""}{t.name}</option>)}
        </select>
        <select className={EMAIL_FIELD} aria-label="要同步的会话" value={thread} onChange={e => setThread(e.target.value)}>
          <option value="">新建会话</option>
          {selected?.threads.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
        </select>
      </div>
      {chat.group && <p className={hint}>绑定后，这个会话的新消息和附件对群成员可见。仅选择可共享的内容。</p>}
      <label className="flex items-center gap-2 text-[13px] text-ink">
        <input type="checkbox" checked={notify} onChange={e => setNotify(e.target.checked)} />
        {chat.group || selected?.room ? "接收本会话的任务通知" : "接收此助手的日程和业务通知"}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={primary} disabled={!selected || busy} onClick={async () => {
          if (await submit({ ...binding, target: { ...(selected?.room ? { roomId: owner } : { agentId: owner }), threadId: thread }, notify })) setEdit(false);
        }}>{chat.group ? "确认共享并同步" : "保存同步"}</button>
        {target && <>
          <button type="button" className={subtle} disabled={busy} onClick={() => void submit(binding)}>解绑</button>
          <button type="button" className={subtle} onClick={() => setEdit(false)}>取消</button>
        </>}
      </div>
    </>}
  </div>;
}

function ConnectionForm({ bot, targets, submit, busy, done }: Controls & { bot?: TelegramConnection; done(): void }) {
  const token = useRef<HTMLInputElement>(null);
  const [agentId, agent] = useState(bot?.agentId ?? targets.find(t => !t.room)?.id ?? "");
  const [userId, user] = useState(String(bot?.ownerId ?? ""));
  const [remove, confirmRemove] = useState(false);
  return <form className="flex min-w-0 flex-col gap-3" onSubmit={async e => {
    e.preventDefault();
    const secret = token.current?.value.trim();
    const args = { agentId, ownerId: userId ? Number(userId) : undefined, web: webAddress() };
    const ok = await submit(secret ? { action: "connect", ...args, token: secret, id: bot?.id }
      : { action: "settings", ...args, id: bot!.id, enabled: bot!.enabled });
    if (token.current) token.current.value = "";
    if (ok) done();
  }}>
    <label className="flex flex-col gap-1 text-[13px] text-ink">
      {bot ? "替换 Bot Token" : "Bot Token"}
      <input ref={token} type="password" className={EMAIL_FIELD} placeholder={bot ? "已保存，留空保持不变" : "粘贴 BotFather 提供的 Token"}
        spellCheck={false} autoComplete="new-password" required={!bot} />
    </label>
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="flex flex-col gap-1 text-[13px] text-ink">默认助手
        <select className={EMAIL_FIELD} value={agentId} onChange={e => agent(e.target.value)}>
          {targets.filter(t => !t.room).map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-[13px] text-ink">我的 Telegram 用户 ID
        <input className={EMAIL_FIELD} inputMode="numeric" pattern="[1-9][0-9]*" value={userId}
          placeholder="可留空，连接后确认" onChange={e => user(e.target.value.trim())} />
      </label>
    </div>
    {bot?.ownerId && String(bot.ownerId) !== userId && <p className={hint}>更换身份会清除当前 Bot 的会话绑定。</p>}
    <div className="flex flex-wrap items-center gap-2">
      <button className={primary} type="submit" disabled={busy || !agentId}>{busy && <Loader2 size={14} className="animate-spin" />}{bot ? "保存更改" : "验证并连接"}</button>
      <button className={subtle} type="button" onClick={done}>取消</button>
      {bot && <button className={subtle + " ms-auto text-danger"} type="button" disabled={busy} onClick={() => {
        if (remove) void submit({ action: "disconnect", id: bot.id });
        else confirmRemove(true);
      }}>{remove ? "确认移除 Token 和绑定" : "断开连接"}</button>}
    </div>
  </form>;
}

type BotControls = Controls & { bot: TelegramConnection; members?: TelegramConnection[] };

function MemberAccounts({ members, ...controls }: Controls & { members: TelegramConnection[] }) {
  if (!members.length) return null;
  return <details>
    <summary className="cursor-pointer py-3 text-[13px] font-medium text-ink">
      {members.length === 1 ? controls.targets.find(t => t.id === members[0]!.agentId)?.name || "成员账号" : "成员账号"}
      <span className={"ms-2 font-normal " + hint}>{members.filter(b => b.state === "online").length}/{members.length} 在线</span>
      {members.some(b => b.error || b.issues.length) && <span className="ms-2 text-danger">有待处理的消息或连接</span>}
    </summary>
    {members.map(bot => <BotSettings key={bot.id} bot={bot} {...controls} />)}
  </details>;
}

function ChatGroups({ bot, members = [], ...controls }: BotControls) {
  const groups = [...Map.groupBy(bot.chats.filter(c => c.group), c => c.chatId).values()];
  const binding = (chat: TelegramChat) => <ChatBinding key={[chat.chatId, chat.topicId, chat.target?.threadId, chat.notify].join(":")}
    bot={bot} chat={chat} {...controls} />;
  const group = (chats: TelegramChat[]) => {
    const root = chats.find(c => !c.topicId) ?? chats[0]!;
    const count = chats.filter(c => c.topicId && c.target).length;
    const assigned = members.filter(m => chats.some(c => c.topicId && c.target?.agentId === m.agentId));
    return <details key={root.chatId} className="border-t border-(--settings-edge)">
      <summary className="cursor-pointer py-3 text-[14px] font-medium text-ink">
        {root.title}<span className={"ms-2 font-normal " + hint}>{count ? count + " 个话题" : root.target ? "已同步" : "未同步"}</span>
        {assigned.some(b => b.error || b.issues.length) && <span className="ms-2 text-danger">查看连接</span>}
      </summary>
      <div className="flex min-w-0 flex-col gap-3 ps-3">
        {chats.map(binding)}
        <MemberAccounts members={assigned} {...controls} />
      </div>
    </details>;
  };
  const active = groups.filter(chats => chats.some(c => c.target));
  const unbound = groups.filter(chats => !chats.some(c => c.target));
  return <>
    {bot.chats.filter(c => !c.group).map(binding)}
    {active.map(group)}
    <MemberAccounts members={members.filter(m => !bot.chats.some(c => c.topicId && c.target?.agentId === m.agentId))} {...controls} />
    {unbound.length > 0 && <details>
      <summary className="cursor-pointer py-3 text-[13px] text-ink-secondary">待绑定或已解绑的群组（{unbound.length}）</summary>
      {unbound.map(group)}
    </details>}
  </>;
}

function BotSettings({ bot, members, ...controls }: BotControls) {
  const [edit, setEdit] = useState(false);
  const [retry, verify] = useState("");
  const { busy, submit } = controls;
  const update = (enabled: boolean, ownerId = bot.ownerId) =>
    submit({ action: "settings", id: bot.id, agentId: bot.agentId, ownerId, enabled, web: webAddress() });
  return <div className="flex min-w-0 flex-col gap-3 px-4 py-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0">
        <a className="inline-flex items-center gap-1 text-[14px] font-medium text-ink hover:underline" href={"https://t.me/" + bot.username}
          target="_blank" rel="noreferrer">@{bot.username}<ExternalLink size={12} aria-hidden="true" /></a>
        <p className={hint}>{stateLabel[bot.state]} · ID {bot.id} · {controls.targets.find(t => t.id === bot.agentId)?.name ?? "请选择助手"}</p>
      </div>
      <div className="flex items-center gap-2">
        <button type="button" className={subtle} onClick={() => setEdit(!edit)}>{edit ? "收起" : "配置"}</button>
        <Switch disabled={busy} checked={bot.enabled} aria-label={"启用 @" + bot.username} onClick={() => void update(!bot.enabled)} />
      </div>
    </div>
    {edit && <ConnectionForm bot={bot} {...controls} done={() => setEdit(false)} />}
    {bot.error && <p role="alert" className="text-[13px] text-danger">{bot.error}</p>}
    {bot.enabled && !bot.ownerId && <div className="flex flex-col items-start gap-2">
      <p className={hint}>打开上方 Bot 并私聊发送 /start，再在这里确认自己的身份。确认前无法调用助手。</p>
      {bot.candidate && <button type="button" disabled={busy} className={primary}
        onClick={() => void update(true, bot.candidate!.id)}>确认是我 · {bot.candidate.name} ({bot.candidate.id})</button>}
    </div>}
    {bot.ownerId && <p className={hint}>我的 ID {bot.ownerId} · 最近接收 {stamp(bot.receivedAt)} · 投递 {stamp(bot.deliveredAt)}</p>}
    {bot.ownerId && bot.enabled && !bot.managedBy && <p className={hint}>{bot.chats.some(c => !c.group && c.target) ? "私聊可直接交流，发送 /help 查看命令。" : "在私聊发送 /start 开始。"}群组发 /start@{bot.username} 后，在这里选择共享会话。在 General 发送后还可创建独立话题。</p>}
    <ChatGroups bot={bot} members={members} {...controls} />
    {bot.issues.map(issue => <div key={issue.key} className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
      <p className="text-danger">{issue.chat} · {issue.unknown ? "结果未知，请先在 Telegram 核实。" : ""}{issue.detail}</p>
      {issue.retry && <button type="button" disabled={busy || !bot.enabled} className={button} onClick={() => {
        if (issue.unknown && retry !== issue.key) verify(issue.key);
        else void submit({ action: "retry", id: bot.id, key: issue.key });
      }}>{issue.unknown ? retry === issue.key ? "确认未收到，重新发送" : "核实投递" : "仅重发这条消息"}</button>}
    </div>)}
  </div>;
}

export function TelegramSettings() {
  const [status, setStatus] = useState<TelegramStatus>();
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const version = useRef(0);
  const path = "/api/telegram";
  useEffect(() => {
    if (busy) return;
    const read = async () => {
      const id = ++version.current;
      try {
        const result = await api<TelegramStatus>(path, { background: true });
        if (id === version.current) { setStatus(result); setError(current => current === "暂时无法读取 Telegram 状态。" ? "" : current); }
      } catch (cause) {
        if (id === version.current && !(cause instanceof ApiError && cause.status === 403)) setError("暂时无法读取 Telegram 状态。");
      }
    };
    void read();
    const timer = window.setInterval(() => { if (!document.hidden && status?.available && status.connections.length) void read(); }, 5000);
    return () => { version.current++; window.clearInterval(timer); };
  }, [busy, status?.available, status?.connections?.length]);
  if (!status?.available) return error ? <p role="alert" className={hint}>{error}</p> : null;
  const controls: Controls = { targets: status.targets, busy, async submit(action) {
    setBusy(true);
    setError("");
    version.current++;
    try {
      setStatus(await api<TelegramStatus>(path, { method: "POST", body: JSON.stringify(action) }));
      return true;
    } catch (cause) {
      const reason = cause instanceof ApiError && cause.body?.error;
      setError(typeof reason === "string" ? reason : "保存失败，请检查网络后重试。");
      return false;
    } finally { setBusy(false); }
  } };
  const roots = status.connections.filter(bot => !status.connections.some(parent => parent.id === bot.managedBy));
  return <SettingsGroup label="Telegram" block="telegram" description="由家庭服务器接收和投递消息，关闭浏览器后仍可使用。">
    <SettingsRows>
      {roots.map(bot => <BotSettings key={bot.id} bot={bot} members={status.connections.filter(m => m.managedBy === bot.id)} {...controls} />)}
      {!adding && <SettingRow title={status.connections.length ? "添加其他 Bot" : "连接 Telegram"}
        leading={<Send size={18} aria-hidden="true" />} subtitle="在手机上交办任务，回到 Web 继续同一段会话。">
        <button type="button" className={button} disabled={busy || !!status.error} onClick={() => setAdding(true)}>
          {status.connections.length ? "添加" : "连接"}<ChevronDown size={14} aria-hidden="true" />
        </button>
      </SettingRow>}
      {adding && <div className="flex flex-col gap-3 px-4 py-3">
        <p className={hint}>在 Telegram 找到 <a className="text-ink underline" href="https://t.me/BotFather" target="_blank" rel="noreferrer">@BotFather</a>，发送 /newbot 获取 Token。密钥保存后不再显示。</p>
        <ConnectionForm {...controls} done={() => setAdding(false)} />
      </div>}
      {(error || status.error) && <p role="alert" className="px-4 pb-3 text-[13px] text-danger">{error || status.error}</p>}
    </SettingsRows>
  </SettingsGroup>;
}
