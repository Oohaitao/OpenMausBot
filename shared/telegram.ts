export type TelegramState = "off" | "connecting" | "online" | "retrying" | "conflict" | "error";

// 正式变更随发现问题的工作保存。送达、本人答复、研发任务和业务读数各有独立原件。
export type RepairNotice = {
  scopeProof?: string;
  status: string;
  channel?: import("./agency.ts").Topic;
  owner?: number;
  message?: number;
};
export type RepairReply = {
  scopeProof?: string;
  id: string;
  action: "approve" | "defer" | "reject" | "details";
  channel: import("./agency.ts").Topic;
  owner: number;
  message: number;
  event: string;
  via: "button" | "reply";
  replyMessage?: number;
  answer?: string;
  at: number;
};
export type WebDecision = Pick<RepairReply,"id"|"event"|"at"|"owner"> & {
  via:"web"; scopeProof?:string; action:"approve"|"defer"|"reject"; channel?:never; message?:never;
};
export const componentChecks = ["inference","cli","memory","python","telegram","web","workflow"] as const;
export type ComponentCheck = typeof componentChecks[number];
export type RepairTask = {agent:string;thread:string;chief:string;sendId:string;submitted:number};
export type RepairChange = {
  id: string;
  problem: string;
  impact: string;
  scope: string;
  interruption: string;
  service: string;
  check: {source: "capital" | "catalog" | ComponentCheck | import("./agency.ts").Source; product?: string; field?: string};
  refs: string[];
  status: "pending" | "deferred" | "approved" | "running" | "unknown" | "restored" | "failed" | "expired";
  request?: RepairNotice;
  decision?: RepairReply | WebDecision;
  task?: RepairTask;
  before?: {location:string;version:string;pid:number};
  live?: {location:string;version:string;pid:number};
  result?: {previous:string;target:string;running:string;restored:boolean;evidence:string;remaining:string};
  reading?: string;
  recheckAt?: number;
  notification?: RepairNotice;
  issue?: string;
  resumed?: string;
  incident?: {key:string;first:number;last:number;count:number;agent:string;thread?:string};
  followup?: {state:"pending"|"completed"|"blocked"|"inactive";view?:string;digest?:string;delivery?:string};
};

/** Stable across appended observations of the same incident, never across a scope change. */
export function repairScope(c:RepairChange) {
  return JSON.stringify([c.id,c.incident?.key,c.incident?.agent,c.refs[0],c.problem,c.impact,c.service,c.scope,
    c.check.source,c.check.product,c.check.field,c.interruption]);
}

export interface TelegramTarget {
  agentId?: string;
  roomId?: string;
  threadId: string;
}

export interface TelegramChat {
  chatId: number;
  topicId?: number;
  title: string;
  group: boolean;
  forum?: boolean;
  trade?: boolean;
  entryId?: number;
  target?: TelegramTarget;
  notify?: boolean;
}

export interface TelegramConnection {
  id: number;
  username: string;
  managedBy?: number;
  ownerId?: number;
  candidate?: { id: number; name: string };
  agentId: string;
  enabled: boolean;
  state: TelegramState;
  error?: string;
  receivedAt?: number;
  deliveredAt?: number;
  chats: TelegramChat[];
  issues: { key: string; chat: string; detail: string; unknown: boolean; retry: boolean }[];
}

export interface TelegramStatus {
  available: boolean;
  error?: string;
  connections: TelegramConnection[];
  targets: { id: string; name: string; room: boolean; section?: string; memberIds?: string[]; threads: { id: string; title: string }[] }[];
}

export type TelegramAction =
  | { action: "connect"; token: string; agentId: string; ownerId?: number; id?: number; web: string }
  | { action: "settings"; id: number; enabled: boolean; agentId: string; ownerId?: number; web: string }
  | { action: "disconnect"; id: number }
  | { action: "retry"; id: number; key: string }
  | { action: "topic"; id: number; chatId: number; targetId: string; threadId?: string }
  | { action: "bind"; id: number; chatId: number; topicId?: number; target?: TelegramTarget; notify?: boolean };

export function telegramChatLink(chat: TelegramChat) {
  const id = chat.topicId ?? chat.entryId;
  const group = String(chat.chatId);
  return id && group.startsWith("-100") ? "https://t.me/c/" + group.slice(4) + "/" + id : undefined;
}

export function telegramThreadTitle(name: string, title: string) {
  return title.startsWith("Telegram · ") && title.endsWith(" · " + name) ? name : title;
}

export function sameTelegramChat(a: Pick<TelegramChat, "chatId" | "topicId">, b: Pick<TelegramChat, "chatId" | "topicId">) {
  return a.chatId === b.chatId && a.topicId === b.topicId;
}
