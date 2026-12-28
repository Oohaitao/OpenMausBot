import type { ModelCatalog, ProviderInstance, TextGenerationOptions } from "../contracts.ts";
import type { ProfessionalInferenceResult } from "../professional-task.ts";

export const FORBIDDEN_MODELS: readonly string[] = Object.freeze([
  "gpt-6-Astra", "gpt-6.2-Astra", "gemini-4-carbon",
]);

// Provider/model, Codex provider::model and +tier, OpenRouter :variant, and
// display names all identify the same base model. Never rewrite a stored id.
function modelKey(raw: string): string {
  const path = raw.normalize("NFKC").trim().toLowerCase().split(/::|\/|:(?=(?:gpt|gemini)[-_\d])/);
  const id = path.at(-1)!.trim().replace(/[+:@].*$/, "").replace(/(?:\[1m\])+$/, "")
    .replace(/[\s_()‐‑–—-]+/g, "-").replace(/-$/, "");
  // The catalog labels openai/gpt-latest as GPT-6 Astra. The unqualified
  // slug and unrelated providers' aliases have no such mapping.
  if (id === "gpt-latest" && path.at(-2)?.trim() === "openai") return "gpt-6-astra";
  return id.replace(/^(?:(?:global|us|eu|apac)\.openai\.|openai-|duo-chat-)(?=gpt[-\d])/, "")
    .replace(/^gpt-?6[.-]2-?astra(?=$|-)/, "gpt-6.2-astra")
    .replace(/^gpt-?6-?astra(?=$|-)/, "gpt-6-astra")
    .replace(/^gemini-?4-?carbon(?=$|-)/, "gemini-4-carbon");
}
const denied = FORBIDDEN_MODELS.map(modelKey);

export function modelAllowed(model: string): boolean {
  if (typeof model !== "string") return false;
  const id = modelKey(model);
  return !!id && !denied.some(base => id === base || id.startsWith(base + "-"));
}

export function assertModelAllowed(model: string): void {
  if (!modelAllowed(model)) throw Object.assign(new Error("该模型已禁用或未配置，请选择可用模型。"),
    { code: "forbidden_model", status: 409 });
}

/** Absence is not evidence of either a match or a mismatch. Direct APIs
 * requiring attestation still reject a missing model in their own protocol. */
export function modelMismatch(requested: string, reported?: string | null): boolean {
  if (!reported?.trim()) return false;
  if (!modelAllowed(reported)) return true;
  const expected = modelKey(requested), actual = modelKey(reported);
  return expected !== actual && expected !== actual.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, "");
}

export function assertModelRoute(requested: string, reported?: string | null): void {
  if (modelMismatch(requested, reported)) throw Object.assign(new Error("模型路由异常，已拒绝该次答复及工具调用。"),
    { code: "provider_model_mismatch", status: 409 });
}

export function verifiedInference(requested: string, result: ProfessionalInferenceResult): ProfessionalInferenceResult {
  if (!modelMismatch(requested, result.actualModel)) return result;
  const { toolCalls: _calls, ...evidence } = result;
  return { ...evidence, text: "", error: "professional_provider_model_mismatch" };
}

export function allowedCatalog(catalog: ModelCatalog): ModelCatalog {
  const options = catalog.options.filter(option => modelAllowed(option.id));
  const preferred = !catalog.default || modelAllowed(catalog.default) ? catalog.default
    : options.find(option => !option.orgBlocked && !option.needsCliUpdate)?.id ?? "";
  return preferred === catalog.default && options.length === catalog.options.length ? catalog : { ...catalog, default: preferred, options };
}

/** Installed after provider-specific decoration, so every registry consumer
 * sees the current catalog and all sends pass the same last check. */
export function withModelPolicy(instance: ProviderInstance): ProviderInstance {
  const { adapter, professionalInference } = instance;
  const send = adapter.sendTurn.bind(adapter);
  const compact = adapter.compactSession?.bind(adapter);
  adapter.sendTurn = async input => {
    assertModelAllowed(input.model ?? instance.models.default);
    return send(input);
  };
  if (compact) adapter.compactSession = async (threadId, options) => {
    if (options.model) assertModelAllowed(options.model);
    return compact(threadId, options);
  };
  const guarded = (call: NonNullable<ProviderInstance["generateText"]>) =>
    async (prompt: string, options?: TextGenerationOptions) => {
      if (options?.model !== undefined) assertModelAllowed(options.model);
      if (options?.fallback?.model !== undefined) assertModelAllowed(options.fallback.model);
      if (!options?.model && !options?.fallback?.model) {
        const configured = instance.models.default;
        if (configured) assertModelAllowed(configured);
      }
      // A helper can select a smaller model unless the caller pinned one.
      // Preserve metering before rejecting any mismatched receipt.
      let mismatch: string | undefined;
      const answer = await call.call(instance, prompt, { ...options, onUsage(usage) {
        if (modelMismatch(options?.model ?? usage.model, usage.model)) mismatch ??= usage.model;
        options?.onUsage?.(usage);
      } });
      if (mismatch) assertModelRoute(options?.model ?? mismatch, mismatch);
      return answer;
    };
  if (instance.generateText) instance.generateText = guarded(instance.generateText);
  if (instance.generateMemoryText) instance.generateMemoryText = guarded(instance.generateMemoryText);
  if (professionalInference) instance.professionalInference = async input => {
    if (!modelAllowed(input.model)) return { text: "", error: "forbidden_model" };
    return verifiedInference(input.model, await professionalInference.call(instance, input));
  };
  // Keep live getters, refreshes and prototype methods on the original instance.
  return new Proxy(instance, {
    get(target, property) {
      if (property === "models") return allowedCatalog(target.models);
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
