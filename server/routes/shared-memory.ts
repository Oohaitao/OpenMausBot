import { z } from "zod";
import { ownerOrAdmin } from "../request-auth.ts";
import { createSharedMemory, memorySlug, memoryWrite } from "../shared-memory.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const routeQuery = z.object({ q: z.string().trim().min(1).max(500).optional(), slug: memorySlug.optional() }).strict()
  .refine(({ q, slug }) => q === undefined || slug === undefined);

export function createSharedMemoryRoutes(env: NodeJS.ProcessEnv = process.env): RouteHandler {
  const memory = createSharedMemory(env);
  return async ({ path, method, auth, url, req, res, json, readBody }) => {
    const write = method === "POST" && path === "/api/shared-memory/remember";
    const capabilities=method==="GET"&&path==="/api/shared-memory/capabilities";
    if (!write && !capabilities && (method !== "GET" || path !== "/api/shared-memory")) return PASS;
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
    if(capabilities){
      try{return json(res,200,await memory.capabilities());}
      catch{return json(res,502,{error:"GBrain capability discovery unavailable.",errorKey:"serverError.sharedMemory.unavailable"});}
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
