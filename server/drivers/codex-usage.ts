const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

type Usage = import("../../shared/usage-trace.ts").TraceProviderUsage;

/** Codex also publishes context estimates and duplicate snapshots. Count a call only when last agrees with the new delta. */
export function codexCallUsage(previous: Usage | undefined, cumulative: Usage, last?: {
  inputTokens?: unknown; outputTokens?: unknown; cachedInputTokens?: unknown;
} | null): Usage | undefined {
  if (!count(last?.inputTokens) || !count(last.outputTokens) || !(last.inputTokens || last.outputTokens)) return;
  if (cumulative.input - (previous?.input ?? 0) !== last.inputTokens ||
      cumulative.output - (previous?.output ?? 0) !== last.outputTokens) return;
  return { input: last.inputTokens, output: last.outputTokens,
    ...(count(last.cachedInputTokens) ? { cachedInput: last.cachedInputTokens } : {}) };
}

/** Codex uses last.totalTokens for active context, including recomputed estimates. Input includes cache; output includes reasoning. */
export function codexContextReading(last: { totalTokens?: unknown; inputTokens?: unknown; outputTokens?: unknown } | null | undefined): { contextTokens?: number } {
  const context = count(last?.totalTokens) ? last.totalTokens
    : count(last?.inputTokens) && count(last?.outputTokens) ? last.inputTokens + last.outputTokens : undefined;
  return count(context) ? { contextTokens: context } : {};
}
