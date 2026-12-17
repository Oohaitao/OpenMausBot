import { basename, dirname, extname, resolve } from "node:path";
import { Readable } from "node:stream";
import { splitTranscriptAttachments } from "../src/lib/composer-attachments.ts";
import { ATTACHMENTS_DIR, FILE_MAX_BYTES, IMAGE_MAX_BYTES, saveFile, saveImage } from "./attachments.ts";
import { withoutAttachmentTags } from "./bot-api.ts";
import { sniffRaster } from "./generated-image.ts";
import { openMessageFile } from "./message-file.ts";
import { redactSecretsInText } from "./redact.ts";
import type { Message } from "./store.ts";
import { TelegramError, type TelegramApi, type TelegramMessage } from "./telegram-api.ts";

function attribute(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replace(/[\r\n]/g, " ");
}

export async function telegramInput(api: TelegramApi, message: TelegramMessage, line: string) {
  const photo = message.photo?.at(-1);
  const media = photo ?? message.voice ?? message.audio ?? message.document ?? message.video;
  const text = withoutAttachmentTags(line);
  if (!media) return { text };
  const limit = Math.min(20 * 1024 ** 2, photo ? IMAGE_MAX_BYTES : FILE_MAX_BYTES);
  if ((media.file_size ?? 0) > limit) throw new TelegramError("附件过大，请通过 Web 上传。");
  const bytes = await api.download(media.file_id, limit);
  const mime = photo ? sniffRaster(bytes) : message.voice ? "audio/ogg" : media.mime_type ?? "application/octet-stream";
  if (!mime) throw new TelegramError("无法读取这张图片。");
  const name = media.file_name || (photo ? "Telegram.jpg" : message.voice ? "语音.ogg" : "Telegram");
  const saved = photo ? saveImage(bytes, mime) : await saveFile(Readable.from([bytes]), name, mime, { expectedBytes: bytes.length });
  const tag = '<attached-' + (photo ? "image" : "file") + ' path="' + attribute(saved.path) + '" name="' + attribute(name) + '" />';
  return { text: [text, tag].filter(Boolean).join("\n\n"), path: saved.path };
}

export function telegramContent(message: Message, speaker?: string) {
  const user = message.role === "user";
  const body = message.text ?? "";
  const parsed = user ? splitTranscriptAttachments(body) : undefined;
  const files = new Map<string, { path: string; name: string; mime?: string }>();
  for (const file of message.attachments ?? []) {
    if (file.kind === "image" && file.fromTool) continue;
    files.set(file.path, { path: file.path, name: file.kind !== "audio" && file.name || basename(file.path), mime: file.mime });
  }
  for (const file of [...(parsed?.images ?? []), ...(parsed?.files ?? [])]) {
    files.set(file.path, { path: file.path, name: file.name || basename(file.path) });
  }
  // 生成文件走附件投递，Telegram 不显示仅服务器可用的本地链接。
  const text = user ? parsed?.display ?? body : body.replace(/\[([^\]\n]+)\]\(file:\/\/[^)\n]*\)/g, "$1");
  return { text: redactSecretsInText(text.trim(), speaker), files: [...files.values()] };
}

export async function deliverFile(api: TelegramApi, chatId: number, topic: number | undefined,
  file: ReturnType<typeof telegramContent>["files"][number], caption: string) {
  if (!file || dirname(resolve(file.path)) !== resolve(ATTACHMENTS_DIR)) throw new TelegramError("附件已不可用，请在 Web 打开原消息。");
  const opened = await openMessageFile(file.path, [ATTACHMENTS_DIR], 50 * 1024 ** 2)
    .catch(() => { throw new TelegramError("附件无法读取或超过 50 MB，请在 Web 打开原消息。"); });
  try {
    const mime = file.mime || opened.mime;
    const kind = /^image\/(png|jpeg|webp)$/.test(mime) && opened.bytes <= IMAGE_MAX_BYTES ? "photo"
      : /^(audio\/(ogg|mpeg|mp4))$/.test(mime) || extname(file.path) === ".ogg" ? "voice" : "document";
    return await api.upload(chatId, topic, kind, await opened.handle.readFile(), file.name, mime, caption);
  } finally { await opened.handle.close(); }
}
