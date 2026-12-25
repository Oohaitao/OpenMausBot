import { z } from "zod";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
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

async function gbrainService(raw: string | undefined, internalUrl?: string): Promise<ProjectServiceStatus> {
  const id = "gbrain" as const;
  const target = raw?.trim() || internalUrl?.trim();
  const origin = URL.parse(target ?? "");
  if (!origin || !["http:", "https:"].includes(origin.protocol) || origin.href !== `${origin.origin}/`) {
    return { id, status: "notConfigured" };
  }
  const healthPath = !raw?.trim() && internalUrl?.trim() ? "/internal/v1/health" : "/health";
  const started = performance.now();
  try {
    const response = await fetch(new URL(healthPath, origin), { redirect: "error", signal: AbortSignal.timeout(5_000) });
    if (!response.ok) {
      await response.body?.cancel();
      return { id, status: "unavailable" };
    }
    const health = await response.json() as { status?: unknown };
    const reported = typeof health?.status === "string" ? health.status.toLowerCase() : "";
    return { id, status: ["ok", "healthy", "ready", "degraded"].includes(reported) ? "available" : "unknown", latencyMs: Math.round(performance.now() - started) };
  } catch {
    return { id, status: "unavailable" };
  }
}

const runFile = promisify(execFile);

async function containerResources(env: NodeJS.ProcessEnv) {
  if (env.PROJECT_MONITOR_DOCKER !== "true") return { containers: "notConfigured" as const };
  try {
    const { stdout } = await runFile("docker", ["ps", "-a", "--format", "{{json .}}"],
      { timeout: 3000, maxBuffer: 1024 * 1024 });
    const rows = stdout.trim().split("\n").filter(Boolean).map(line =>
      JSON.parse(line) as { State: string; Status: string });
    const running = rows.filter(row => row.State === "running").length;
    return { containers: "available" as const, containerCounts: {
      total: rows.length, running, stopped: rows.length - running,
      unhealthy: rows.filter(row => row.Status.includes("(unhealthy)")).length,
    }};
  } catch {
    return { containers: "unavailable" as const };
  }
}

async function networkResources() {
  if (process.platform !== "linux") return { network: "notConfigured" as const };
  try {
    const content = await readFile("/proc/net/dev", "utf8");
    const networkInterfaces = content.trim().split("\n").slice(2).flatMap(line => {
      const separator = line.lastIndexOf(":");
      const name = line.slice(0, separator).trim();
      const fields = line.slice(separator + 1).trim().split(/\s+/).map(Number);
      return name && name !== "lo" && fields.length >= 16 && Number.isFinite(fields[0]) && Number.isFinite(fields[8])
        ? [{ name, receivedBytes: fields[0]!, transmittedBytes: fields[8]! }] : [];
    });
    return { network: "available" as const, networkInterfaces };
  } catch {
    return { network: "unavailable" as const };
  }
}

export function createProjectMonitoringRoutes(env: NodeJS.ProcessEnv = process.env): RouteHandler {
  return async ({ path, method, auth, res, json }) => {
    if (method !== "GET" || path !== "/api/project-monitoring") return PASS;
    if (!ownerOrAdmin(auth)) return json(res, 403, { error: "Project monitoring requires workspace owner access." });
    res.setHeader("Cache-Control", "no-store");
    const [quant, gbrain, containers, network] = await Promise.all([
      quantServices(env), gbrainService(env.PROJECT_GBRAIN_ORIGIN, env.GBRAIN_INTERNAL_URL), containerResources(env), networkResources(),
    ]);
    return json(res, 200, {
      observedAt: new Date().toISOString(),
      services: [{ id: "bot", status: "available" }, ...quant, gbrain],
      host: { ...readLocalHostResources(DATA_DIR), placement: "bot", ...containers, ...network },
    } satisfies ProjectMonitoring);
  };
}
