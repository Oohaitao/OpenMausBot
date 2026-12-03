import { z } from "zod";
import { ownerOrAdmin } from "../request-auth.ts";
import { createSharedMemory, memoryForget, memoryHistoryQuery, memorySlug, memoryWrite } from "../shared-memory.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const routeQuery = z.object({ q: z.string().trim().min(1).max(500).optional(), slug: memorySlug.optional() }).strict()
  .refine(({ q, slug }) => q === undefined || slug === undefined);

export function createSharedMemoryRoutes(env: NodeJS.ProcessEnv = process.env): RouteHandler {
  const memory = createSharedMemory(env);
  return async ({ path, method, auth, url, req, res, json, readBody }) => {
    const write = method === "POST" && path === "/api/shared-memory/remember";
    const forget = method === "POST" && path === "/api/shared-memory/forget";
    const capabilities = method === "GET" && path === "/api/shared-memory/capabilities";
    const history = method === "GET" && path === "/api/shared-memory/history";
    if (!write && !forget && !capabilities && !history && (method !== "GET" || path !== "/api/shared-memory")) return PASS;
    if (!ownerOrAdmin(auth)) return json(res, 403, { error: "Shared memory requires workspace owner access." });
    res.setHeader("Cache-Control", "no-store");
    if (!memory.configured) return json(res, 503, { error: "GBrain connection is not configured.", errorKey: "serverError.sharedMemory.config" });
    if (write) {
      if (!memory.writable) return json(res, 403, { error: "GBrain write access is not configured.", errorKey: "serverError.sharedMemory.writeScope" });
      const result = memoryWrite.safeParse(await readBody(req, 40_000));
      if (!result.success) return json(res, 400, { error: "Invalid memory record.", errorKey: "serverError.sharedMemory.writeInput" });
      try {
        const receipt = await memory.remember(result.data);
        return json(res, 200, receipt);
      } catch {
        return json(res, 502, { error: "GBrain did not return a write receipt.", errorKey: "serverError.sharedMemory.writeReceipt" });
      }
    }
    if (forget) {
      if (!memory.writable) return json(res, 403, { error: "GBrain write access is not configured.", errorKey: "serverError.sharedMemory.writeScope" });
      const result = memoryForget.safeParse(await readBody(req, 8_000));
      if (!result.success) return json(res, 400, { error: "Invalid memory forget request.", errorKey: "serverError.sharedMemory.forgetInput" });
      try {
        const receipt = await memory.forget(result.data);
        return json(res, 200, receipt);
      } catch (error) {
        if (error instanceof Error && error.message === "gbrain_forget_not_exposed") {
          return json(res, 409, { error: "GBrain does not expose forget for the current credentials.", errorKey: "serverError.sharedMemory.forgetNotExposed" });
        }
        return json(res, 502, { error: "GBrain did not confirm remote expiry.", errorKey: "serverError.sharedMemory.forgetUnverified" });
      }
    }
    if (capabilities) {
      try { return json(res, 200, await memory.capabilities()); }
      catch { return json(res, 502, { error: "GBrain capability discovery unavailable.", errorKey: "serverError.sharedMemory.unavailable" }); }
    }
    if (history) {
      const parsed = memoryHistoryQuery.safeParse(Object.fromEntries(url.searchParams));
      if (!parsed.success) return json(res, 400, { error: "Invalid shared memory history query.", errorKey: "serverError.sharedMemory.query" });
      try {
        return json(res, 200, await memory.pageHistory(parsed.data.slug, parsed.data.kind));
      } catch (error) {
        if (error instanceof Error && (error.message === "gbrain_page_history_not_exposed" || error.message === "gbrain_version_history_source_scope_unproven")) {
          return json(res, 409, { error: error.message, errorKey: "serverError.sharedMemory.historyUnavailable" });
        }
        return json(res, 502, { error: "GBrain page history unavailable.", errorKey: "serverError.sharedMemory.unavailable" });
      }
    }
    const query = routeQuery.safeParse(Object.fromEntries(url.searchParams));
    if (!query.success) return json(res, 400, { error: "Invalid shared memory query.", errorKey: "serverError.sharedMemory.query" });
    try {
      const { q, slug } = query.data;
      const result = slug ? await memory.page(slug) : q ? await memory.search(q) : await memory.list();
      return json(res, 200, { ...result, writeEnabled: memory.writable });
    } catch {
      return json(res, 502, { error: "GBrain could not return source-verified data.", errorKey: "serverError.sharedMemory.unavailable" });
    }
  };
}
