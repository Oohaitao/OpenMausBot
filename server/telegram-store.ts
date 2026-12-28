import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import { decryptBrowserState, encryptBrowserState } from "./browser-sites.ts";
import type { TelegramChat, TelegramConnection } from "../shared/telegram.ts";
import { telegramToken, type TelegramButtons } from "./telegram-api.ts";

export interface Delivery {
  key: string;
  chatId: number;
  topicId?: number;
  threadId: string;
  messageId: string;
  speaker?: string;
  version: string;
  part: number;
  kind: "text" | "file" | "remove" | "inbound" | "progress" | "notice";
  status: "pending" | "sending" | "sent" | "failed" | "unknown";
  telegramId?: number;
  sentAt?: number;
  sentBy?: number;
  error?: string;
  nextAt?: number;
  // Only transient status and notification lines lack a stored message to reconstruct them from.
  note?: string;
  buttons?: TelegramButtons;
  recordRef?: string;
  live?: { account:number; owner:number; agent:string; parts:number };
  repair?: { account:number; owner:number; agent:string; parts:number; scopeProof:string };
}

export interface Account extends Omit<TelegramConnection, "state" | "error" | "issues" | "chats"> {
  token: string;
  offset: number;
  since: number;
  web: string;
  chats: (TelegramChat & { since: number; latestAt?: number; lastThread?: Record<string, string>; sharedThreads?: string[] })[];
  deliveries: Delivery[];
  memberChats?: number[];
  lastCommand?: number;
  limitedUntil?: number;
}

const accounts = z.array(z.object({ token: telegramToken, id: z.number().int(), chats: z.array(z.unknown()), deliveries: z.array(z.unknown()) }).passthrough());

export function telegramStore(dir: string) {
  const file = join(dir, "telegram.json.enc"), keyFile = join(dir, "telegram-key");
  let key: string | undefined;
  function secret(create: boolean) {
    if (key) return key;
    if (create && !existsSync(keyFile)) {
      mkdirSync(dir, { recursive: true });
      writeFileAtomic(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    }
    const raw = readFileSync(keyFile, "utf8");
    if (!/^[a-f0-9]{64}$/.test(raw)) throw new Error("Invalid key");
    return key = raw;
  }
  return {
    load(): Account[] {
      if (!existsSync(file)) return [];
      return accounts.parse(JSON.parse(decryptBrowserState(readFileSync(file), secret(false)))) as unknown as Account[];
    },
    save(value: Account[]) {
      writeFileAtomic(file, encryptBrowserState(JSON.stringify(value), secret(true)), { mode: 0o600 });
    },
    clear() {
      rmSync(file, { force: true });
      rmSync(keyFile, { force: true });
      key = undefined;
    },
  };
}
