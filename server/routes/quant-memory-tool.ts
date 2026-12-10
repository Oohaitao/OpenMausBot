import { z } from "zod";
import type { RecallReservation } from "../tool-usage-learning.ts";
import { PROFESSIONAL_ROLES } from "../professional-task.ts";
import { QUANT_SOURCES, type QuantMarketType } from "../../shared/quant-market.ts";
import { PASS, type RouteHandler } from "./pass.ts";
import { quantAccountForIdentity, requestQuantEngine } from "./quant.ts";

const scoped = z.object({ account_id: z.number().int().min(1).max(2_147_483_647) }).strict();
const epoch = z.number().int().min(1).max(253_402_300_799);
export const equityMemoryRecall = scoped.extend({
  instrument_id: z.string().startsWith("US_EQUITY/").max(512), role: z.enum(PROFESSIONAL_ROLES),
  as_of: epoch, training_cutoff: epoch, limit: z.number().int().min(1).max(8).optional(), budget_tokens: z.number().int().min(1000).max(9000).optional(), question: z.string().max(4500).optional(),
});
const request = z.discriminatedUnion("action", [
  scoped.extend({ action: z.literal("history"), memory_id: z.uuid().optional(), limit: z.number().int().min(1).max(8).optional(), offset: z.number().int().min(0).max(2147483647).optional() }),
  scoped.extend({
    action: z.literal("recall"), symbol: z.string().regex(/^[A-Z0-9]{1,20}$/), source: z.enum(QUANT_SOURCES),
    as_of: epoch, training_cutoff: epoch, limit: z.number().int().min(1).max(8).optional(), budget_tokens: z.number().int().min(1000).max(9000).optional(), question: z.string().optional(),
  }),
  equityMemoryRecall.omit({ role: true }).extend({ action: z.literal("equity_recall") }),
  scoped.extend({ action: z.literal("candidate"), job_id: z.uuid() }),
  scoped.extend({ action: z.literal("outcome_candidate"), outcome_id: z.uuid() }),
  scoped.extend({ action: z.literal("reflection_candidate"), episode_id: z.uuid() }),
]);

const writePaths = {
  recall: "/memory/recall",
  candidate: "/memory/research-candidate",
  outcome_candidate: "/memory/outcome-candidate",
  reflection_candidate: "/memory/reflection-candidate",
} as const;

export function createQuantMemoryToolRoute(deps: {
  active: () => void;
  allowed: () => boolean;
  read: () => Promise<unknown>;
  signal: AbortSignal;
  identity: () => string | null | undefined;
  market?: QuantMarketType;
  role?: typeof PROFESSIONAL_ROLES[number];
  accountId?: number;
  instrumentId?: string;
  reserveRecall?: (requested:number)=>RecallReservation;
}): RouteHandler {
  return async ({ path, method, res, json }) => {
    if (path !== "/api/internal/quant/memory" || method !== "POST") return PASS;
    deps.active();
    if (!deps.allowed()) return json(res, 403, { error: "This turn cannot use quant memory." });
    const owner = quantAccountForIdentity(deps.identity(), process.env.QUANT_ENGINE_ACCOUNT_BINDINGS);
    if (owner === undefined) return json(res, 403, { error: "No quant account is linked to the person who requested this turn." });
    const parsed = request.safeParse(await deps.read());
    if (!parsed.success) return json(res, 400, { error: "Invalid quant memory arguments: " + parsed.error.issues.map(issue => `${issue.path.join(".") || "arguments"}: ${issue.message}`).join("; ") + ". history uses account_id, optional limit/offset or memory_id; recall requires symbol/source/as_of/training_cutoff.", errorKey: "serverError.quant.arguments" });
    async function recall(upstream:string, input:Record<string,unknown>) {
      const reservation=deps.reserveRecall?.(Number(input.budget_tokens??7000));
      if(reservation && reservation.tokens<1000){return json(res,200,{status:"BUDGET_EXHAUSTED",items:[],taskRecallBudget:reservation.settle(0),note:"Reuse recalled evidence; insufficient budget for another private semantic recall."});}
      try {
        const reply=await requestQuantEngine(process.env,upstream,{},owner!,deps.signal,{...input,...(reservation?{budget_tokens:reservation.tokens}:{})});
        deps.active();
        if(reservation){const used=reply.status===200?Buffer.byteLength(JSON.stringify(reply.body)):0;
          return json(res,reply.status,{...(reply.body as Record<string,unknown>),taskRecallBudget:{...reservation.settle(used),basis:"CONSERVATIVE_UTF8_BYTES"}});}
        return json(res,reply.status,reply.body);
      }catch(error){reservation?.settle(0);throw error;}
    }
    if (parsed.data.action === "equity_recall") {
      const { action: _, ...input } = parsed.data;
      if (deps.market !== "US_EQUITY" || !deps.role ||
          (deps.accountId !== undefined && deps.accountId !== input.account_id) ||
          (deps.instrumentId !== undefined && deps.instrumentId !== input.instrument_id)) {
        return json(res, 403, { error: "Memory request differs from the specialist scope." });
      }
      return recall("/memory/equity-recall", { ...input, role: deps.role });
    }
    if (deps.market === "US_EQUITY" && (parsed.data.action !== "candidate" || deps.role !== "research" ||
        (deps.accountId !== undefined && deps.accountId !== parsed.data.account_id))) {
      return json(res, 403, { error: "This memory action is unavailable for the US_EQUITY specialist." });
    }
    if (parsed.data.action === "history") {
      const checked = parsed.data;
      const query = { account_id: String(checked.account_id), ...(checked.memory_id ? { memory_id: checked.memory_id } : { view: "records", limit: String(checked.limit ?? 5), offset: String(checked.offset ?? 0) }) };
      const reply = await requestQuantEngine(process.env, "/memory/history", query, owner, deps.signal);
      deps.active();
      return json(res, reply.status, reply.body);
    }
    const { action, ...input } = parsed.data;
    if (action === "recall") return recall("/memory/recall", input);
    const reply = await requestQuantEngine(process.env, writePaths[action],
      {}, owner, deps.signal, action === "candidate" ? { ...input, market_type: deps.market ?? "CRYPTO" } : input);
    deps.active();
    return json(res, reply.status, reply.body);
  };
}
