// One API request. Only the mandate host can offer functions. Ordinary professional
// tasks still reject calls and require their existing structured response.
import type { ProfessionalInferenceInput, ProfessionalInferenceResult } from "../professional-task.ts";
import { modelAllowed, modelMismatch, verifiedInference } from "../agency/model-policy.ts";

const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

// 只记录可核对的阶段和类别，不把上游响应正文、URL 或底层异常原文写进账本。
export function professionalFailure(error:unknown) {
  const err=error as {name?:string;code?:string;cause?:{code?:string}};
  const code=err?.cause?.code??err?.code??"";
  if(["EAI_AGAIN","ENOTFOUND"].includes(code))return "professional_provider_dns";
  if(err?.name==="TimeoutError" || ["ETIMEDOUT","UND_ERR_CONNECT_TIMEOUT","UND_ERR_HEADERS_TIMEOUT","UND_ERR_BODY_TIMEOUT"].includes(code))
    return "professional_provider_timeout";
  if(["ECONNREFUSED","ECONNRESET","EHOSTUNREACH","ENETUNREACH","UND_ERR_SOCKET"].includes(code))
    return "professional_provider_connection";
  if(error instanceof SyntaxError)return "professional_provider_protocol";
  return "professional_provider_unknown";
}

function reportedUsd(usage?: { cost_usd?: unknown; cost?: unknown; currency?: unknown }) {
  if (!usage || (usage.currency !== undefined && usage.currency !== "USD")) return;
  const usd = usage.cost_usd === undefined && usage.currency === "USD" ? usage.cost : usage.cost_usd;
  if (usage.cost !== undefined && usage.currency === "USD" && usage.cost !== usd) return;
  if (typeof usd === "number" && Number.isFinite(usd) && usd >= 0) return usd;
}

function retryAt(value:string|null){
  if(!value)return;
  const time=/^\d+$/.test(value)?Date.now()+Number(value)*1000:Date.parse(value);
  return Number.isSafeInteger(time) && time>Date.now()?time:undefined;
}

/** The exact non-streaming JSON body, before credentials and transport. */
export function professionalBody(input: ProfessionalInferenceInput, effort: Record<string, unknown>) {
    const functions = input.actionStep && input.tools?.length ? input.tools : undefined;
    return {
      ...effort,
      model: input.model, stream: false, [input.outputTokenParameter]: input.outputReserveTokens,
      tools: functions?.map(fn => ({ type:"function", function:fn })),
      messages: functions ? input.messages : [
        { role: "system", content: input.actionStep ? "Return exactly one JSON object. Describe the requested action, never execute it." : "Return only JSON matching the supplied response schema. Return typed business actions as data; do not execute tools." },
        ...input.messages,
      ],
      response_format: input.actionStep ? undefined : { type: "json_schema", json_schema: { name: "professional_result", schema: input.responseSchema, strict: true } },
    };
}

export function openAIProfessionalInference(apiUrl: string, apiKey: string, timeoutMs: number, reasoningBody?: (model: string, variant: string | undefined) => Record<string, unknown>) {
  return async (input: ProfessionalInferenceInput): Promise<ProfessionalInferenceResult> => {
    if (!modelAllowed(input.model)) return { text: "", error: "forbidden_model" };
    const effort = reasoningBody?.(input.model, input.reasoningEffort) ?? {};
    if (input.reasoningEffort !== undefined && !Object.keys(effort).length) return { text: "", error: "professional_effort_unavailable" };
    const functions = input.actionStep && input.tools?.length ? input.tools : undefined;
    const request = professionalBody(input,effort);
    const remaining = Math.min(timeoutMs, (input.timing?.deadlineAt ?? Infinity) - Date.now());
    if (remaining <= 0) return { text: "", error: "professional_deadline_exceeded" };
    const signal = AbortSignal.timeout(remaining);
    const timeout=remaining<timeoutMs?"professional_deadline_exceeded":"professional_provider_timeout";
    let response:Response;
    try {
      response=await fetch(apiUrl+"/chat/completions",{
        method:"POST",redirect:"error",headers:{authorization:"Bearer "+apiKey,"content-type":"application/json"},
        body:JSON.stringify(request),signal
      });
    } catch(error) {
      return {text:"",error:signal.aborted?timeout:professionalFailure(error)};
    }
    if (input.timing) input.timing.firstEventAt = Date.now();
    if (!response.ok) {
      const detail=await response.json().catch(()=>null) as {error?:{code?:unknown;type?:unknown}}|null;
      const quota=[detail?.error?.code,detail?.error?.type].includes("insufficient_quota");
      const status=response.status;
      return {text:"",error:quota?"professional_provider_quota":"professional_provider_http_"+status,
        requestId:response.headers.get("x-request-id")??undefined,retryAt:retryAt(response.headers.get("retry-after")),
        errorDetail:"HTTP "+status+(quota?" · 额度不足":[401,403].includes(status)?" · 认证或访问被拒":"")};
    }
    let payload:unknown;
    try { payload=await response.json(); }
    catch(error) {
      return {text:"",error:signal.aborted?timeout:professionalFailure(error),requestId:response.headers.get("x-request-id")??undefined};
    }
    if(!payload || typeof payload!=="object" || Array.isArray(payload))return {text:"",error:"professional_provider_protocol"};
    const body = payload as {
      id?: string;
      model?: unknown;
      usage?: { cost_usd?: unknown; cost?: unknown; currency?: unknown; prompt_tokens?: unknown; completion_tokens?: unknown; completion_tokens_details?:{reasoning_tokens?:unknown}; prompt_tokens_details?: { cached_tokens?: unknown } };
      choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown; tool_calls?: { id?:string; type?:string; function?:{ name?:string; arguments?:string } }[]; function_call?: unknown } }>;
    };
    const usage = body?.usage;
    const choice = body?.choices?.[0];
    const costUsd = reportedUsd(usage);
    const result: ProfessionalInferenceResult = {
      ...(costUsd !== undefined ? { costUsd } : {}),
      requestId: response.headers.get("x-request-id") ?? body.id,
      text: typeof choice?.message?.content === "string" ? choice.message.content : "",
      actualModel: typeof body?.model === "string" && body.model.trim() ? body.model : undefined,
      finishReason: typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined,
      ...(count(usage?.prompt_tokens) && count(usage?.completion_tokens) ? { usage: {
        input: usage.prompt_tokens, output: usage.completion_tokens,
        ...(count(usage?.completion_tokens_details?.reasoning_tokens)?{reasoning:usage.completion_tokens_details.reasoning_tokens}:{}),
        ...(count(usage?.prompt_tokens_details?.cached_tokens) ? { cachedInput: usage.prompt_tokens_details.cached_tokens } : {}),
      } } : {}),
    };
    if (!result.actualModel) return { ...result, text: "", error: "professional_provider_model_unreported" };
    else if (modelMismatch(input.model, result.actualModel)) return verifiedInference(input.model, result);
    else if (functions && choice?.message?.tool_calls?.length) {
      if (result.finishReason !== "tool_calls" && result.finishReason !== "stop") {
        result.error = "professional_provider_incomplete";
      } else {
        const calls = choice.message.tool_calls.map(call => ({
          id: call.id ?? "", name: call.function?.name ?? "", arguments: call.function?.arguments ?? "",
        }));
        if (calls.some(call => !functions.some(fn => fn.name === call.name) || typeof call.arguments !== "string"))
          result.error = "professional_provider_tool_call";
        else result.toolCalls = calls;
      }
    }
    else if (choice?.message?.tool_calls?.length || choice?.message?.function_call) result.error = "professional_provider_tool_call";
    else if (result.finishReason !== "stop") result.error = "professional_provider_incomplete";
    else if (!result.usage && !input.actionStep) result.error = "professional_provider_usage_unreported";
    else if (!result.text.trim()) result.error = "professional_provider_empty_result";
    return result;
  };
}
