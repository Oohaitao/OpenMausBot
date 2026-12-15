export interface PromptTokenUsage {
  input: number;
  output: number;
  cachedInput?: number;
}
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The token usage a prompt reply reports: opencode 1.18.18 at the result root, grok and gemini under `_meta`. */
export function promptTokenUsage(result: any, exclusiveByDefault = false): PromptTokenUsage | null {
  const usage = result?.usage ?? result?._meta ?? {};
  if (!count(usage.inputTokens) || !count(usage.outputTokens)) return null;
  // opencode 1.18.25 keeps only the uncached share in inputTokens and reports cache reads beside it (omitted when 0); other agents count them inside. Absent is not zero.
  const input: number = usage.inputTokens;
  const output: number = usage.outputTokens;
  const cachedRead = count(usage.cachedReadTokens) ? usage.cachedReadTokens : null;
  const exclusive = cachedRead !== null && (count(usage.totalTokens)
    ? usage.totalTokens >= input + output + cachedRead : exclusiveByDefault);
  if (exclusive && cachedRead !== null && !count(input + cachedRead)) return null;
  return {
    input: cachedRead !== null && exclusive ? input + cachedRead : input,
    output,
    ...(cachedRead !== null ? { cachedInput: exclusive ? cachedRead : Math.min(cachedRead, input) } : {}),
  };
}

/** Distinct prompt runs have already been deduplicated by the driver's run identity. */
export function addPromptUsage(previous: PromptTokenUsage | undefined, usage: PromptTokenUsage): PromptTokenUsage {
  if (!previous) return { ...usage };
  return {
    input: previous.input + usage.input,
    output: previous.output + usage.output,
    ...(previous.cachedInput !== undefined && usage.cachedInput !== undefined ? { cachedInput: previous.cachedInput + usage.cachedInput } : {}),
  };
}
