import { macroNewsStatus } from "../quant-role-context.ts";
import { z } from "zod";
import { QUANT_SOURCES, type QuantMarketType } from "../../shared/quant-market.ts";
import { PASS, type RouteHandler } from "./pass.ts";
import { quantAccountForIdentity, readQuantEngine, requestQuantEngine } from "./quant.ts";

const marketSymbol = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,19}$/);
const symbol = marketSymbol.optional();
const source = z.enum(QUANT_SOURCES);
const limit = z.number().int().min(1).max(20).optional();
const epoch = z.number().int().min(1).max(253_402_300_799);
const request = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("source_status") }),
  z.strictObject({action:z.literal("official_releases"),query:z.string().trim().min(1).max(250),
    offset:z.number().int().min(0).optional(),as_of:epoch.optional()}),
  z.strictObject({ action: z.literal("macro_status"), job_id: z.uuid().optional(), digest_id: z.uuid().optional() }),
  z.strictObject({ action: z.literal("equity_events"), account_id: z.number().int().positive().max(2_147_483_647),
    instrument_id: z.string().startsWith("US_EQUITY/").max(512), start: epoch, end: epoch, as_of: epoch.optional(), limit }),
  z.object({ action: z.literal("articles"), symbol, limit, hours: z.number().int().min(1).max(168).optional() }).strict(),
  z.object({ action: z.literal("macro"), symbol, limit, account_id: z.number().int().positive().max(2_147_483_647) }).strict(),
  z.object({ action: z.literal("market_context"), symbol: marketSymbol, source, hours: z.number().int().min(1).max(24).optional() }).strict(),
  z.object({ action: z.literal("catalog") }).strict(),
  z.object({ action: z.literal("states"), source }).strict(),
  z.object({ action: z.literal("history"), symbol, limit, source: source.optional() }).strict(),
]);
const paths = { source_status: "/news/health", equity_events: "/news/equity-events", articles: "/news/articles", macro: "/news/macro", market_context: "/news/market-context", catalog: "/signals/catalog",
  states: "/signals/states", history: "/signals/history" } as const;

export function createQuantNewsSignalToolRoute(deps: {
  allowed: () => boolean; read: () => Promise<unknown>; active: () => void; signal: AbortSignal;
  identity: () => string | null | undefined;
  market?: QuantMarketType;
  accountId?: number;
  consumption?: (owner: number, digest: string) => unknown;
  instrumentId?: string;
}): RouteHandler {
  return async ({ path, method, res, json }) => {
    if (path !== "/api/internal/quant/news-signals" || method !== "POST") return PASS;
    deps.active();
    if (!deps.allowed()) return json(res, 403, { error: "This turn cannot read quant news and signals." });
    const parsed = request.safeParse(await deps.read());
    if (!parsed.success) return json(res, 400, { error: "Invalid quant news or signal query." });
    if(parsed.data.action==="official_releases"){
      const owner=quantAccountForIdentity(deps.identity(),process.env.QUANT_ENGINE_ACCOUNT_BINDINGS);
      if(owner===undefined)return json(res,403,{error:"No quant account is linked to your sign-in."});
      const {query,offset,as_of}=parsed.data;
      if(offset && !as_of)return json(res,400,{error:"Use the original as_of to continue this result."});
      const result=await requestQuantEngine(process.env,"/investment/intelligence",{},owner,deps.signal,{query,offset,as_of,official:true});
      deps.active();
      return json(res,result.status,result.body);
    }
    const { action, ...options } = parsed.data;
    if (parsed.data.action === "equity_events") {
      if (deps.market === "CRYPTO" || (deps.accountId !== undefined && deps.accountId !== parsed.data.account_id) ||
          (deps.instrumentId !== undefined && deps.instrumentId !== parsed.data.instrument_id)) {
        return json(res, 403, { error: "Event request differs from the specialist scope." });
      }
    } else if (deps.market === "US_EQUITY") {
      return json(res, 409, { error: "This news action is unavailable for the US_EQUITY market." });
    }
    const accountScoped = action === "source_status" || action === "macro_status" || action === "macro" || action === "equity_events";
    const owner = accountScoped ? quantAccountForIdentity(deps.identity(), process.env.QUANT_ENGINE_ACCOUNT_BINDINGS) : undefined;
    if (action === "macro_status") {
      if (owner === undefined) return json(res, 403, { error: "No quant account is linked to your sign-in." });
      if (parsed.data.action === "macro_status" && (parsed.data.job_id || parsed.data.digest_id)) {
        const { job_id, digest_id } = parsed.data;
        if (job_id && digest_id) return json(res, 400, { error: "Use a single job_id or digest_id." });
        const result = await readQuantEngine(process.env, "/news/macro-jobs",
          { ...(job_id ? { job_id } : { digest_id }), ...(deps.accountId ? { account_id: String(deps.accountId) } : {}) }, owner, deps.signal);
        deps.active();
        if (result.status !== 200) return json(res, result.status, result.body);
        const job = (result.body as { items?: { id: string; digest_id?: string; published_at?: number }[] }).items?.[0];
        if (!job || (job_id && job.id !== job_id) || (digest_id && job.digest_id !== digest_id))
          return json(res, 404, { error: "Publication record not found." });
        const published = !!job.digest_id && !!job.published_at;
        return json(res, 200, { job, published, downstream: published ? deps.consumption?.(owner, job.digest_id!) : undefined });
      }
      const status = await macroNewsStatus(owner, deps.signal, deps.accountId);
      deps.active();
      return json(res, 200, status);
    }
    if (accountScoped && owner === undefined) return json(res, 403, { error: "No quant account is linked to your sign-in." });
    const query = Object.fromEntries(Object.entries(options)
      .filter(([, value]) => value !== undefined).map(([key, value]) => [key, String(value)]));
    if ((accountScoped && action !== "source_status") || action === "history" || action === "articles") query.limit ??= "5";
    if (action === "market_context") query.hours ??= "6";
    const result = await readQuantEngine(process.env, paths[action], query, owner, deps.signal);
    deps.active();
    return json(res, result.status, result.body);
  };
}
