import { readFile } from "node:fs/promises";
import { z } from "zod";
import { webOrigin } from "../../shared/app-frame/csp.ts";
import { ownerOrAdmin } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

const pathName = "/api/xbrain/application-bindings";
const inputSchema = z.object({
  kind: z.enum(["published", "local"]),
  id: z.string().min(1).max(300),
  target: z.enum(["x-brain", "alpha-x"]),
  enabled: z.boolean(),
}).strict();

/** Behind the normal owner/admin session and CSRF gate. The dedicated
 * server-side token is never returned to a browser. X-Brain rechecks the
 * actual scoped source catalog and only manages its global menu bindings. */
export function createXBrainBindingRoutes(available: () => boolean): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== pathName) return PASS;
    if (!ownerOrAdmin(auth)) return json(res, 403, { error: "application_binding_admin_required" });
    if (method !== "GET" && method !== "POST") return json(res, 405, { error: "method_not_allowed" });
    res.setHeader("cache-control", "private, no-store");
    const origin = webOrigin(process.env.XBRAIN_APP_PUBLISH_URL?.trim());
    const file = process.env.OMB_XBRAIN_BIND_TOKEN_FILE;
    if (!available() || !origin || !file) {
      return method === "GET" ? json(res, 200, { configured: false, items: [] }) : json(res, 503, { error: "application_binding_not_configured" });
    }
    let body: string | undefined;
    if (method === "POST") {
      const parsed = inputSchema.safeParse(await readBody(req, 4096));
      if (!parsed.success) return json(res, 400, { error: "invalid_application_binding" });
      body = JSON.stringify(parsed.data);
    }
    try {
      const token = (await readFile(file, "utf8")).trim();
      if (token.length < 32) throw Error("token_unavailable");
      const response = await fetch(new URL("/api/v1/applications/source-bindings", origin), {
        method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        ...(method === "POST" ? { body } : {}), redirect: "error", signal: AbortSignal.timeout(45_000),
      });
      const result = await response.json() as { items?: unknown[]; observedAt?: string; error?: string };
      if (!response.ok) return json(res, response.status, { error: result.error ?? "application_binding_failed" });
      if (!Array.isArray(result.items)) throw Error("invalid_receipt");
      return json(res, 200, { configured: true, items: result.items, observedAt: result.observedAt });
    } catch {
      return json(res, 503, { error: "application_binding_unavailable" });
    }
  };
}
