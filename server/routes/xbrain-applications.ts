import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { webOrigin } from "../../shared/app-frame/csp.ts";
import type { LocalApp } from "../../shared/local-apps.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { json } from "../harness/http.ts";
import { MAX_LISTED, type PublishedApps } from "../host/published-apps.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRegistry } from "../sessions.ts";
import { checkFraming } from "../web-panel-framing.ts";

const base = "/api/integrations/xbrain/applications";
const grantSchema = z.object({
  token: z.string().min(32),
  sessionId: z.string().min(1),
  botIds: z.array(z.string().min(1)).min(1),
  includeSamples: z.boolean().optional(),
}).strict();
const hash = (value: string) => createHash("sha256").update(value).digest();
export const xbrainAppOrigins = () => (process.env.OMB_XBRAIN_APP_ORIGINS ?? "").split(",").map((value) => webOrigin(value.trim()))
  .filter((value): value is string => value !== null);
export function xbrainNativeAppOrigin() {
  return webOrigin(process.env.OMB_XBRAIN_WEB_ORIGIN?.trim());
}

export function createXBrainApplicationRoutes(deps: {
  published: PublishedApps;
  local(auth: RequestAuth): LocalApp[];
  visible(auth: RequestAuth): VisibleSet;
  sessions: SessionRegistry;
  legacyReadAllowed(): boolean;
}) {
  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    if (url.pathname !== base && url.pathname !== base + "/framing") return false;
    res.setHeader("cache-control", "private, no-store");
    const file = process.env.OMB_XBRAIN_CATALOG_GRANT_FILE;
    if (!file || !deps.legacyReadAllowed()) { json(res, 404, { error: "catalog_unavailable" }); return true; }
    if (req.method !== "GET") { json(res, 405, { error: "catalog_read_only" }); return true; }
    try {
      const grant = grantSchema.parse(JSON.parse(await readFile(file, "utf8")));
      deps.sessions.recheckMembership();
      const session = timingSafeEqual(hash(req.headers.authorization ?? ""), hash("Bearer " + grant.token))
        ? deps.sessions.record(grant.sessionId) : null;
      if (!session || !session.scopes.includes("client")) {
        json(res, 401, { error: "catalog_grant_denied" });
        return true;
      }
      const auth: RequestAuth = { kind: "session", via: "bearer", session, scopes: session.scopes };
      const apps = await deps.published.list(deps.visible(auth), auth);
      const published = apps.filter((app) => grant.botIds.includes(app.bot.id)).map((app) => ({
        id: app.id, source: app.source, title: app.title, url: app.url, bot: { id: app.bot.id },
        publishedAt: app.publishedAt, access: app.access, status: app.status,
      }));
      if (url.pathname.endsWith("/framing")) {
        const origin = webOrigin(url.searchParams.get("origin"));
        const found = published.find((app) => app.id === url.searchParams.get("id"));
        if (!origin || !xbrainAppOrigins().includes(origin) || !found?.url) {
          json(res, 404, { error: "catalog_entry_or_origin_denied" });
          return true;
        }
        const status = found.status ?? (["owner", "netlify-team"].includes(found.access) ? "login" : await checkFraming(found.url, origin));
        json(res, 200, { url: found.url, status, allowed: status === "allowed" });
        return true;
      }
      const local = deps.local(auth).filter((app) => grant.botIds.includes(app.botId) || (app.sample === true && grant.includeSamples === true)).map((app) => ({
        id: app.id, name: app.name, botId: app.botId, updatedAt: app.updatedAt, rev: app.rev,
        pinnedRev: app.pinnedRev, versions: app.versions, manifest: { description: app.manifest.description },
      }));
      json(res, 200, {
        published, local, complete: { published: apps.length < MAX_LISTED, local: true },
        nativeOrigin: xbrainNativeAppOrigin() ?? undefined, embedOrigins: xbrainAppOrigins(),
      });
    } catch {
      json(res, 503, { error: "catalog_unavailable" });
    }
    return true;
  };
}
