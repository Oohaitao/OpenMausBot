export type TelegramState = "off" | "connecting" | "online" | "retrying" | "conflict" | "error";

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
  target?: TelegramTarget;
  notify?: boolean;
}

export interface TelegramConnection {
  id: number;
  username: string;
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
  targets: { id: string; name: string; room: boolean; section?: string; threads: { id: string; title: string }[] }[];
}

export type TelegramAction =
  | { action: "connect"; token: string; agentId: string; ownerId?: number; id?: number; web: string }
  | { action: "settings"; id: number; enabled: boolean; agentId: string; ownerId?: number; web: string }
  | { action: "disconnect"; id: number }
  | { action: "retry"; id: number; key: string }
  | { action: "topic"; id: number; chatId: number; targetId: string }
  | { action: "bind"; id: number; chatId: number; topicId?: number; target?: TelegramTarget; notify?: boolean };

export function sameTelegramChat(a: Pick<TelegramChat, "chatId" | "topicId">, b: Pick<TelegramChat, "chatId" | "topicId">) {
  return a.chatId === b.chatId && a.topicId === b.topicId;
}
