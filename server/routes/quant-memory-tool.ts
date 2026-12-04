import { z } from "zod";
import { QUANT_SOURCES } from "../../shared/quant-market.ts";
import { PASS, type RouteHandler } from "./pass.ts";
import { quantAccountForIdentity, requestQuantEngine } from "./quant.ts";

const scoped = z.object({ account_id: z.number().int().min(1).max(2_147_483_647) }).strict();
const epoch = z.number().int().min(1).max(253_402_300_799);
const request = z.discriminatedUnion("action", [
  scoped.extend({ action: z.literal("history"), memory_id: z.uuid().optional() }),
  scoped.extend({
    action: z.literal("recall"), symbol: z.string().regex(/^[A-Z0-9]{1,20}$/), source: z.enum(QUANT_SOURCES),
    as_of: epoch, training_cutoff: epoch, limit: z.number().int().min(1).max(8).optional(), question: z.string().optional(),
  }),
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
}): RouteHandler {
  return async ({ path, method, res, json }) => {
    if (path !== "/api/internal/quant/memory" || method !== "POST") return PASS;
    deps.active();
    if (!deps.allowed()) return json(res, 403, { error: "This turn cannot use quant memory." });
    const owner = quantAccountForIdentity(deps.identity(), process.env.QUANT_ENGINE_ACCOUNT_BINDINGS);
    if (owner === undefined) return json(res, 403, { error: "No quant account is linked to the person who requested this turn." });
    const parsed = request.safeParse(await deps.read());
    if (!parsed.success) return json(res, 400, { error: "Invalid quant memory arguments." });
    if (parsed.data.action === "history") {
      const checked = parsed.data;
      const query = { account_id: String(checked.account_id), ...(checked.memory_id ? { memory_id: checked.memory_id } : {}) };
      const reply = await requestQuantEngine(process.env, "/memory/history", query, owner, deps.signal);
      deps.active();
      return json(res, reply.status, reply.body);
    }
    const { action, ...input } = parsed.data;
    const reply = await requestQuantEngine(process.env, writePaths[action],
      {}, owner, deps.signal, input);
    deps.active();
    return json(res, reply.status, reply.body);
  };
}
