import { z } from "zod";
import { PROJECT_STORE_IDS, PROJECT_WORKER_IDS, type ProjectMonitoring, type ProjectServiceStatus } from "../../shared/project-monitoring.ts";
import { ownerOrAdmin } from "../request-auth.ts";
import { DATA_DIR } from "../config.ts";
import { readLocalHostResources } from "../cloud-health.ts";
import { PASS, type RouteHandler } from "./pass.ts";
import { quantEngineConnection, readQuantEngine } from "./quant.ts";

const dependencyIds = [...PROJECT_STORE_IDS, ...PROJECT_WORKER_IDS] as const;
const dependencies = z.object({ status: z.literal("available"), services: z.array(z.object({
  id: z.enum(dependencyIds),
  status: z.enum(["available", "unavailable", "notConfigured", "unknown"]),
  latencyMs: z.number().int().nonnegative().optional(),
  observedAt: z.number().int().positive().nullish().transform((value) => value ?? undefined),
  counters:z.record(z.string(),z.number().int().nonnegative()).optional(),
  errorCode:z.string().nullable().optional(),
})) });

async function quantServices(env: NodeJS.ProcessEnv): Promise<ProjectServiceStatus[]> {
  const otherStores = dependencyIds.map((id) => ({ id, status: "unknown" as const }));
  if (!quantEngineConnection(env)) return [{ id: "quant", status: "notConfigured" }, ...otherStores];
  const started = performance.now();
  const reply = await readQuantEngine(env, "/health/services", {});
  const checked = dependencies.safeParse(reply.body);
  const latencyMs = Math.round(performance.now() - started);
  if (reply.status !== 200) return [{ id: "quant", status: "unavailable", latencyMs }, ...otherStores];
  if (!checked.success) return [{ id: "quant", status: "unknown", latencyMs }, ...otherStores];
  return [{ id: "quant", status: "available", latencyMs }, ...dependencyIds.map((id) =>
    checked.data.services.find((service) => service.id === id) ?? { id, status: "unknown" as const })];
}

async function gbrainService(raw: string | undefined): Promise<ProjectServiceStatus> {
  const id = "gbrain" as const;
  const origin = URL.parse(raw?.trim() ?? "");
  if (!origin || !["http:", "https:"].includes(origin.protocol) || origin.href !== `${origin.origin}/`) {
    return { id, status: "notConfigured" };
  }
  const started = performance.now();
  try {
    const response = await fetch(new URL("/health", origin), { redirect: "error", signal: AbortSignal.timeout(5_000) });
    if (!response.ok) {
      await response.body?.cancel();
      return { id, status: "unavailable" };
    }
    const health = await response.json() as { status?: unknown };
    const reported = typeof health?.status === "string" ? health.status.toLowerCase() : "";
    return { id, status: ["ok", "healthy", "ready"].includes(reported) ? "available" : "unknown", latencyMs: Math.round(performance.now() - started) };
  } catch {
    return { id, status: "unavailable" };
  }
}

export function createProjectMonitoringRoutes(env: NodeJS.ProcessEnv = process.env): RouteHandler {
  return async ({ path, method, auth, res, json }) => {
    if (method !== "GET" || path !== "/api/project-monitoring") return PASS;
    if (!ownerOrAdmin(auth)) return json(res, 403, { error: "Project monitoring requires workspace owner access." });
    res.setHeader("Cache-Control", "no-store");
    const [quant, gbrain] = await Promise.all([quantServices(env), gbrainService(env.PROJECT_GBRAIN_ORIGIN)]);
    return json(res, 200, {
      observedAt: new Date().toISOString(),
      services: [{ id: "bot", status: "available" }, ...quant, gbrain],
      host: { ...readLocalHostResources(DATA_DIR), placement: "bot", containers: "notConfigured", network: "notConfigured" },
    } satisfies ProjectMonitoring);
  };
}
