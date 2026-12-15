import { createHmac, randomBytes } from "node:crypto";
import type { TraceInput, TraceInputAttempt, TraceMcp, TraceProviderUsage, TraceStatus } from "../../shared/usage-trace.ts";
import type { SendTurnInput } from "../contracts.ts";
import { textTokens } from "../drivers/chat-context-room.ts";
import { redactSecretsInText } from "../redact.ts";
import type { PromptPart } from "../system-prompt.ts";

const key = randomBytes(32);
const digest = (scope: string, text: string) => createHmac("sha256", key).update(scope).update("\0").update(text).digest("hex").slice(0, 20);
const OWN = new Set(["agents", "browser", "computer", "device", "data", "email", "composio", "openmausbot_phone"]);
const serverId = (name: string) => OWN.has(name) ? name : "mcp-" + digest("server", name);

export interface PromptSources {
  sections: readonly PromptPart[];
  savedBytes: Record<string, number>;
  current: string;
  context: string;
  summary?: string;
  currentSource?: "current" | "task-snapshot";
  clock?: string;
}

type Send = TraceInputAttempt["sends"][number];
type Segment = { source: string; text: string };
export type DriverInputTrace = ReturnType<typeof traceInput>["driver"];
export type InputAttempt = ReturnType<DriverInputTrace["start"]>;

/** Separate exact non-overlapping pieces only. A rewrite remains charged to its visible container. */
function separate(segment: Segment, candidates: readonly Segment[]): Segment[] {
  let chunks = [segment];
  for (const part of candidates) {
    if (!part.text) continue;
    const index = chunks.findIndex((chunk) => chunk.source === segment.source && chunk.text.includes(part.text));
    if (index < 0) continue;
    const text = chunks[index]!.text;
    const from = text.lastIndexOf(part.text);
    chunks.splice(index, 1, ...[
      { source: segment.source, text: text.slice(0, from) }, part,
      { source: segment.source, text: text.slice(from + part.text.length) },
    ].filter((chunk) => chunk.text));
  }
  return chunks;
}

export function mcpFor(attempt: TraceInputAttempt, name: string): TraceMcp {
  const server = serverId(name);
  const found = attempt.mcp.find((item) => item.server === server);
  if (found) return found;
  const entry: TraceMcp = { server };
  attempt.mcp.push(entry);
  return entry;
}

export function mcpEvent(attempt: TraceInputAttempt, name: string, ms: number, stage: string, details: {
  tools?: number; bytes?: number; failed?: boolean;
} = {}): void {
  const item = mcpFor(attempt, name);
  if (stage === "starting" || stage === "initialize") {
    if (item.initializedMs !== undefined || item.readyMs !== undefined) item.reconnects = (item.reconnects ?? 0) + 1;
    if (stage === "initialize" && !details.failed) item.initializedMs ??= ms;
  }
  if (stage === "spawn" || stage === "initialize" || stage === "tools/list" || stage === "ready" || stage === "tools/call") item.connectedMs ??= ms;
  if (stage === "ready") item.readyMs ??= ms;
  if (stage === "tools/list" && !details.failed) {
    item.listedMs ??= ms;
    item.readyMs ??= ms;
    item.lists = (item.lists ?? 0) + 1;
    item.tools = details.tools;
    item.definitionBytes = details.bytes;
  }
  if (stage === "tools/call") {
    item.calls = (item.calls ?? 0) + 1;
    if (details.bytes !== undefined) item.resultBytes = (item.resultBytes ?? 0) + details.bytes;
  }
  if (details.failed || stage === "failed" || stage === "cancelled") item.failures = (item.failures ?? 0) + 1;
}

const safeModel = (model?: string) => model && /^[\w./:+-]{1,160}$/.test(model) && redactSecretsInText(model) === model ? model : undefined;
const normalized = (usage: TraceProviderUsage): TraceProviderUsage => ({
  input: usage.input, output: usage.output, ...(usage.cachedInput === undefined ? {} : { cachedInput: usage.cachedInput }),
});

export function traceInput(turn: SendTurnInput, sources: PromptSources, now = Date.now) {
  const startedAt = now();
  const elapsed = (at = now()) => Math.max(0, at - startedAt);
  const data: TraceInput = {
    version: 1, estimator: "textTokens-v1", parts: [], assembled: [], driver: [],
    savedBytes: sources.savedBytes, attempts: [], upstreamEnvelope: "unknown",
  };
  const known = new Map<string, number>();
  const record = (segments: Segment[]) => segments.filter((part) => part.text).map(({ source, text }) => {
    const hash = digest(turn.threadId, text);
    const id = source + hash;
    const existing = known.get(id);
    if (existing !== undefined) return existing;
    const index = data.parts.length;
    known.set(id, index);
    data.parts.push({ source, digest: hash, bytes: Buffer.byteLength(text), estimatedTokens: textTokens(text) });
    return index;
  }).sort((a, b) => data.parts[b]!.bytes - data.parts[a]!.bytes);
  const sections = sources.sections.flatMap(({ id, text, layers }) => layers ?? [{ source: id, text }]);
  const current = { source: sources.currentSource ?? "current", text: sources.current };
  const context = { source: "history", text: sources.context };
  const hints = [
    { source: "recall-context", text: turn.recalled ?? "" },
    { source: "clock", text: sources.clock ?? "" }, context,
  ];
  const history = (text: string) => separate({ source: "history", text }, [
    current, { source: "summary", text: sources.summary ?? "" },
  ]).flatMap((part) => {
    if (!part.text.includes("<attachment-contents>")) return [part];
    return separate(part, Array.from(part.text.matchAll(/<attachment-contents>[^<]*<\/attachment-contents>/gu),
      ([body]) => ({ source: "attachment", text: body })));
  });
  const split = (text: string, fallback: string) => separate({ source: fallback, text }, hints)
    .flatMap((chunk) => chunk === context ? history(chunk.text) : chunk.source === fallback
      ? separate(chunk, sections).flatMap((part) => part.source === fallback && (part.text.includes("<attachment-contents>") ||
        (current.text && part.text.includes(current.text))) ? history(part.text) : [part]) : [chunk]);
  data.assembled = record([...sections, ...history(sources.context), ...hints.slice(0, 2)]);
  data.driver = record([...separate({ source: "system", text: turn.system ?? "" }, sections), ...split(turn.text, "host-notes")]);
  if (turn.transcript?.length) data.transcriptBytes = turn.transcript.reduce((sum, item) => sum + Buffer.byteLength(item.text), 0);
  const media = [...turn.images ?? [], ...turn.videos ?? []];
  if (media.length) data.attachmentBytes = media.reduce((sum, file) => sum + file.bytes, 0);

  const start = () => {
    const last = data.attempts.at(-1);
    if (last && !last.outcome) { last.endMs = elapsed(); last.outcome = "retried"; }
    const attempt: TraceInputAttempt = { attempt: data.attempts.length + 1, startMs: elapsed(), mcp: [], sends: [] };
    data.attempts.push(attempt);
    const mcp = (name: string) => mcpFor(attempt, name);
    const send = (kind: Send["kind"], chunks: Segment[], details: Pick<Send, "attachments" | "tools" | "opaqueReasoning"> = {}) => {
      const parts = record(chunks.flatMap((part) => part.source === "prompt" ? split(part.text, "native-notes")
        : part.source === "instructions" ? separate(part, sections) : [part]));
      const atMs = elapsed();
      const entry: Send = { kind, atMs, parts, bytes: parts.reduce((sum, i) => sum + data.parts[i]!.bytes, 0), ...details };
      if (kind === "http") entry.usageStatus = "unavailable";
      attempt.sends.push(entry);
      if (kind === "prompt" || kind === "http") attempt.promptMs ??= atMs;
      return entry;
    };
    return {
      attempt, elapsed, mcp, send,
      cli(version: unknown) {
        if (typeof version === "string") attempt.version = /(?:^|[ /v])(\d+\.\d+\.\d+)\b/.exec(version)?.[1];
      },
      received(usage: TraceProviderUsage, call?: "http" | "delta", model?: string) {
        const previous = attempt.usage;
        attempt.usage = normalized(usage);
        if (safeModel(model)) attempt.reportedModel = safeModel(model);
        if (!call) return;
        const calls: NonNullable<TraceInputAttempt["calls"]> = attempt.calls ??= [];
        const sends = call === "http" ? attempt.sends.slice(-1) : attempt.sends;
        if (call === "http" && sends[0]) sends[0].usageStatus = usage.cachedInput === undefined ? "partial" : "complete";
        const indices = sends.flatMap((send) => send.parts);
        const comparable = (call === "http" || (!calls.length && !previous && attempt.session === "new" &&
          sends.filter((send) => send.kind === "prompt").length === 1)) &&
          sends.every((send) => !send.failed && !send.attachments && !send.opaqueReasoning && send.kind !== "steer") &&
          indices.length > 0 && new Set(indices).size === indices.length;
        const estimated = indices.reduce((sum, i) => sum + data.parts[i]!.estimatedTokens!, 0);
        calls.push({ ...normalized(usage), atMs: elapsed(), ...(call === "http" ? { send: attempt.sends.length } : {}),
          ...(comparable ? { estimatedGap: usage.input - estimated } : {}) });
      },
      status(name: string, status: string, details?: Parameters<typeof mcpEvent>[4]) {
        mcpEvent(attempt, name, elapsed(), status, details);
      },
    };
  };
  return { data, startedAt, driver: { start } };
}

export function finishInput(data: TraceInput, status: TraceStatus, elapsedMs: number, usage?: TraceProviderUsage, model?: string) {
  data.elapsedMs = elapsedMs;
  const attempt = data.attempts.at(-1);
  if (attempt) {
    attempt.endMs = elapsedMs;
    attempt.outcome = status;
    if (safeModel(model)) attempt.reportedModel = safeModel(model);
    if (usage && !attempt.usage) attempt.usage = normalized(usage);
  }
  const measured = usage ?? (attempt?.sends.some((send) => send.kind === "http") ? attempt.usage : undefined);
  if (measured) data.usage = normalized(measured);
  const incomplete = attempt?.sends.some((send) => send.kind === "http" && send.usageStatus !== "complete");
  data.usageStatus ??= !measured ? "unavailable" : incomplete || measured.cachedInput === undefined ? "partial" : "complete";
  if (safeModel(model)) data.reportedModel = safeModel(model);
}
