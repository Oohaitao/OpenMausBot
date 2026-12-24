import { z } from "zod";

export const telegramToken = z.string().trim().regex(/^\d{5,16}:[a-zA-Z0-9_-]{30,80}$/);
const person = z.object({ id: z.number().int(), is_bot: z.boolean(), first_name: z.string(), username: z.string().optional() });
const media = z.object({ file_id: z.string(), file_size: z.number().optional(), file_name: z.string().optional(), mime_type: z.string().optional() });
const message = z.object({
  message_id: z.number(), date: z.number(), edit_date: z.number().optional(), from: person.optional(),
  sender_chat: z.unknown().optional(), forward_origin: z.unknown().optional(), is_topic_message: z.boolean().optional(), message_thread_id: z.number().optional(),
  chat: z.object({ id: z.number().int(), type: z.string(), is_forum: z.boolean().optional(), title: z.string().optional() }),
  reply_to_message: z.object({ message_id: z.number(), text: z.string().optional(), from: person.optional(), forum_topic_created: z.object({ name: z.string() }).optional() }).optional(),
  text: z.string().optional(), caption: z.string().optional(), photo: media.array().optional(),
  voice: media.optional(), audio: media.optional(), document: media.optional(), video: media.optional(),
});
export type TelegramMessage = z.infer<typeof message>;
export type TelegramButtons = ({ text: string; callback_data: string } | { text: string; url: string })[][];
const callback = z.object({ id: z.string(), from: person, data: z.string(), message });
const membership = z.object({
  status: z.enum(["creator", "administrator", "member", "restricted", "left", "kicked"]),
  is_member: z.boolean().optional(), can_send_messages: z.boolean().optional(),
});
export function telegramCanSend(member: z.infer<typeof membership>) {
  return member.status !== "left" && member.status !== "kicked" && member.is_member !== false && member.can_send_messages !== false;
}
const update = z.object({
  managed_bot: z.object({ user: person, bot: person }).optional().catch(undefined),
  my_chat_member: z.object({
    chat: z.object({ id: z.number().int() }),
    new_chat_member: membership,
  }).optional().catch(undefined),
  update_id: z.number().int(),
  callback_query: callback.optional().catch(undefined),
  message: message.optional().catch(undefined),
  edited_message: message.optional().catch(undefined),
});
export type TelegramUpdate = z.infer<typeof update>;
export class TelegramError extends Error {
  readonly code: number;
  readonly retryMs?: number;
  constructor(message: string, code = 400, retryMs?: number) {
    super(message);
    this.code = code;
    this.retryMs = retryMs;
  }
}
export const telegramProblem = (error: unknown) => error instanceof TelegramError ? error.message : "操作失败，请在原会话查看详情。";

export function telegramChunks(text: string) {
  const parts: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 4096, text.length);
    if (end < text.length) {
      const split = text.lastIndexOf("\n", end - 1);
      if (split > start + 2048) end = split + 1;
      else if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
    }
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}

// Bot API 的实体偏移量和 JS 字符串一样按 UTF-16 计数。只标记成对的格式，不解析任意 HTML。
function telegramText(text: string) {
  const entities: { type: string; offset: number; length: number }[] = [];
  let result = "", start = 0;
  for (const m of text.matchAll(/```[^\n]*\n([\s\S]+?)```|`([^`\n]+)`|\*\*([^*\n]+)\*\*/g)) {
    result += text.slice(start, m.index);
    const content = m[1] ?? m[2] ?? m[3]!;
    entities.push({ type: m[1] ? "pre" : m[2] ? "code" : "bold", offset: result.length, length: content.length });
    result += content;
    start = m.index + m[0].length;
  }
  return { text: result + text.slice(start), entities };
}

export function telegramApi(token: string, signal: AbortSignal, request = fetch) {
  const timeout = (ms: number) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  async function call(method: string, body: Record<string, unknown> | FormData, ms = 15_000) {
    try {
      const response = await request("https://api.telegram.org/bot" + token + "/" + method, {
        method: "POST", redirect: "error", signal: timeout(ms),
        ...(body instanceof FormData ? { body } : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      });
      const data = await response.json() as {
        ok: boolean; result?: unknown; error_code?: number; description?: string; parameters?: { retry_after?: number };
      };
      if (data.ok && response.ok) return data.result;
      const code = data.error_code ?? response.status;
      if (code === 429) throw new TelegramError("Telegram 限流，稍后自动继续。", code, (data.parameters?.retry_after ?? 5) * 1000);
      if (code === 409) throw new TelegramError("其他进程正在接收更新，或已启用 webhook。请解除冲突后重新启用。", code);
      if (code === 401 || code === 404) throw new TelegramError("Bot Token 无效或已撤销。", 401);
      if (code === 403) throw new TelegramError("Bot 已被阻止或无权在此处发言。", 403);
      if (method === "editMessageText" && data.description?.includes("message is not modified")) return true;
      if (code >= 500) throw new TelegramError("Telegram 服务暂时不可用。", 0);
      throw new TelegramError("Telegram 拒绝了请求，请检查话题、附件或编辑时限。", code);
    } catch (error) {
      // 传输异常可能携带包含 Token 的完整请求地址。
      throw error instanceof TelegramError ? error : new TelegramError("Telegram 网络连接中断。", 0);
    }
  }
  return {
    async verify() {
      const bot = person.extend({ is_bot: z.literal(true), username: z.string() }).parse(await call("getMe", {}));
      if (z.object({ url: z.string() }).parse(await call("getWebhookInfo", {})).url) {
        throw new TelegramError("已有 webhook，未修改原配置。解除冲突后再连接。", 409);
      }
      return bot;
    },
    async canSend(chatId: number, botId: number) {
      try {
        const member = await call("getChatMember", { chat_id: chatId, user_id: botId }, 5000);
        return telegramCanSend(membership.parse(member));
      } catch (error) {
        // 被踢出群时 Bot API 可能只返回 403。超时和限流不代表已经离群。
        return error instanceof TelegramError && error.code === 403 ? false : undefined;
      }
    },
    async managedToken(userId: number) {
      return telegramToken.parse(await call("getManagedBotToken", { user_id: userId }));
    },
    async poll(offset: number) {
      return z.array(update).parse(await call("getUpdates", {
        offset, timeout: 30, limit: 20, allowed_updates: ["message", "edited_message", "callback_query", "managed_bot", "my_chat_member"],
      }, 45_000));
    },
    async answer(id: string, text?: string) {
      await call("answerCallbackQuery", { callback_query_id: id, text });
    },
    async createTopic(chatId: number, name: string) {
      const result = await call("createForumTopic", { chat_id: chatId, name });
      return z.object({ message_thread_id: z.number().int().positive() }).parse(result).message_thread_id;
    },
    async download(id: string, limit: number) {
      const file = z.object({ file_path: z.string().regex(/^(?:[\w-]+\/)*[\w.-]+$/), file_size: z.number().optional() })
        .safeParse(await call("getFile", { file_id: id }));
      if (!file.success || (file.data.file_size ?? 0) > limit) throw new TelegramError("文件超出可下载范围，请通过 Web 上传。");
      try {
        const res = await request("https://api.telegram.org/file/bot" + token + "/" + file.data.file_path, {
          signal: timeout(60_000), redirect: "error",
        });
        if (!res.ok || !res.body) throw new TelegramError("文件下载失败。");
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const bytes of res.body) {
          size += bytes.byteLength;
          if (size > limit) throw new TelegramError("文件过大，请使用 Web 上传。");
          chunks.push(bytes);
        }
        return Buffer.concat(chunks);
      } catch (error) {
        throw error instanceof TelegramError ? error : new TelegramError("附件下载中断。", 0);
      }
    },
    async send(chatId: number, topicId: number | undefined, text: string, edit?: number, reply?: number, buttons?: TelegramButtons) {
      const body = {
        chat_id: chatId, ...telegramText(text), reply_markup: buttons ? { inline_keyboard: buttons } : undefined, link_preview_options: { is_disabled: true },
        ...(edit ? { message_id: edit } : { message_thread_id: topicId, reply_parameters: reply ? { message_id: reply, allow_sending_without_reply: true } : undefined }),
      };
      if (!edit) return messageId(await call("sendMessage", body));
      // 只重试同一消息的原位更新。首次发送无平台消息 ID，网络中断后仍交给用户核对。
      try {
        await call("editMessageText", body);
      } catch (error) {
        if (signal.aborted || !(error instanceof TelegramError) || error.code !== 0) throw error;
        await call("editMessageText", body);
      }
      return edit;
    },
    async remove(chatId: number, id: number) {
      await call("deleteMessage", { chat_id: chatId, message_id: id });
    },
    async upload(chatId: number, topicId: number | undefined, kind: "photo" | "document" | "voice", bytes: Buffer, name: string, mime: string, caption: string) {
      const data = new FormData();
      data.set("chat_id", String(chatId));
      if (topicId) data.set("message_thread_id", String(topicId));
      data.set(kind, new Blob([new Uint8Array(bytes)], { type: mime }), name);
      data.set("caption", caption.slice(0, 1024));
      const method = { photo: "sendPhoto", document: "sendDocument", voice: "sendVoice" }[kind];
      return messageId(await call(method, data, 90_000));
    },
  };
}

function messageId(value: unknown): number {
  const result = z.object({ message_id: z.number().int().positive() }).safeParse(value);
  if (!result.success) throw new TelegramError("未收到有效的消息回执。", 0);
  return result.data.message_id;
}

export type TelegramApi = ReturnType<typeof telegramApi>;
