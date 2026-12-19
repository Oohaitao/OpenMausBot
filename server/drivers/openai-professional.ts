// A single provider request, with no tools, session history, retries or model
// fallback. Professional tasks and mandate steps share the same configured API.
import type { ProfessionalInferenceInput, ProfessionalInferenceResult } from "../professional-task.ts";

const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function openAIProfessionalInference(apiUrl: string, apiKey: string, timeoutMs: number, reasoningBody?: (model: string, variant: string | undefined) => Record<string, unknown>) {
  return async (input: ProfessionalInferenceInput): Promise<ProfessionalInferenceResult> => {
    const effort = reasoningBody?.(input.model, input.reasoningEffort) ?? {};
    if (input.reasoningEffort !== undefined && !Object.keys(effort).length) return { text: "", error: "professional_effort_unavailable" };
    const request = {
      ...effort,
      model: input.model, stream: false, [input.outputTokenParameter]: input.outputReserveTokens,
      messages: [
        { role: "system", content: input.actionStep ? "Return exactly one JSON object. Describe the requested action, never execute it." : "Return only JSON matching the supplied response schema. Return typed business actions as data; do not execute tools." },
        ...input.messages,
      ],
      response_format: input.actionStep ? undefined : { type: "json_schema", json_schema: { name: "professional_result", schema: input.responseSchema, strict: true } },
    };
    const remaining = Math.min(timeoutMs, (input.timing?.deadlineAt ?? Infinity) - Date.now());
    if (remaining <= 0) return { text: "", error: "professional_deadline_exceeded" };
    const signal = AbortSignal.timeout(remaining);
    const response = await fetch(apiUrl + "/chat/completions", {
      method: "POST", redirect: "error",
      headers: { authorization: "Bearer " + apiKey, "content-type": "application/json" },
      body: JSON.stringify(request), signal,
    }).catch(error => { if (!signal.aborted) throw error; });
    if (!response) return { text: "", error: remaining < timeoutMs ? "professional_deadline_exceeded" : "professional_provider_timeout" };
    if (input.timing) input.timing.firstEventAt = Date.now();
    if (!response.ok) {
      const detail = await response.json().catch(() => null) as { error?: { message?: unknown } } | null;
      const message = detail?.error?.message;
      return { text: "", error: "professional_provider_http_" + response.status,
        errorDetail: "HTTP " + response.status + (typeof message === "string" ? " · " + message.slice(0, 280) : "") };
    }
    const body = await response.json() as {
      id?: string;
      model?: unknown;
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; prompt_tokens_details?: { cached_tokens?: unknown } };
      choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown; tool_calls?: unknown[]; function_call?: unknown } }>;
    };
    const usage = body?.usage;
    const choice = body?.choices?.[0];
    const result: ProfessionalInferenceResult = {
      requestId: response.headers.get("x-request-id") ?? body.id,
      text: typeof choice?.message?.content === "string" ? choice.message.content : "",
      actualModel: typeof body?.model === "string" && body.model.trim() ? body.model : undefined,
      finishReason: typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined,
      ...(count(usage?.prompt_tokens) && count(usage?.completion_tokens) ? { usage: {
        input: usage.prompt_tokens, output: usage.completion_tokens,
        ...(count(usage?.prompt_tokens_details?.cached_tokens) ? { cachedInput: usage.prompt_tokens_details.cached_tokens } : {}),
      } } : {}),
    };
    if (!result.actualModel) result.error = "professional_provider_model_unreported";
    else if (result.actualModel !== input.model) result.error = "professional_provider_model_mismatch";
    else if (choice?.message?.tool_calls?.length || choice?.message?.function_call) result.error = "professional_provider_tool_call";
    else if (result.finishReason !== "stop") result.error = "professional_provider_incomplete";
    else if (!result.usage && !input.actionStep) result.error = "professional_provider_usage_unreported";
    else if (!result.text.trim()) result.error = "professional_provider_empty_result";
    return result;
  };
}
