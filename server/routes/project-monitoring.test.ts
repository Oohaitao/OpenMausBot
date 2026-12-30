import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gbrainService } from "./project-monitoring.ts";
import { newsWorkerState, workerState } from "../../shared/project-monitoring.ts";
import { releaseMarker } from "../agency/repair-runtime.ts";

afterEach(() => vi.unstubAllGlobals());

it("keeps assignment, heartbeat freshness and worker failures separate from store availability",()=>{
  const row={id:"worker",status:"unknown",duty:"core" as const};
  expect(workerState({...row,heartbeat:"missing"})).toBe("missing");
  expect(workerState({...row,heartbeat:"read_error"})).toBe("read_error");
  expect(workerState({...row,heartbeat:"invalid"})).toBe("invalid");
  expect(workerState({...row,heartbeat:"expired"})).toBe("expired");
  expect(workerState({...row,id:"researchWorker",duty:"assigned",heartbeat:"missing"})).toBe("assigned_missing");
  expect(workerState({...row,id:"liveCycleWorker",duty:"assigned",heartbeat:"mode_missing"})).toBe("mode_missing");
  for(const duty of ["disabled","unassigned","external"] as const)
    expect(workerState({...row,status:"notConfigured",duty})).toBe(duty);
  expect(workerState({...row,status:"available",heartbeat:"fresh"})).toBe("fresh");
  expect(workerState({...row,status:"unavailable",heartbeat:"fresh"})).toBe("issue");
  expect(workerState({...row,id:"newsWorker",status:"unavailable",heartbeat:"fresh"})).toBeUndefined();
  expect(workerState({id:"postgres",status:"available"})).toBeUndefined();
  expect(workerState({id:"worker",status:"unknown"})).toBeUndefined();
});

it("selects only the deployed marker of the component being recovered",()=>{
  expect(releaseMarker("openmausbot.service","web")).toBe(".deployed-web-git-sha");
  expect(releaseMarker("openmausbot.service","telegram")).toBe(".deployed-git-sha");
  expect(releaseMarker("openmausbot-quant-api.service")).toBe(".deployed-api-git-sha");
  expect(releaseMarker("openmausbot-quant-worker@news.service")).toBe(".deployed-news-git-sha");
  expect(releaseMarker("openmausbot-quant-worker@factor.service")).toBe(".deployed-factor-git-sha");
  expect(releaseMarker("openmausbot-quant-worker@signal.service")).toBe(".deployed-signal-git-sha");
  expect(releaseMarker("openmausbot-quant-worker@market.service")).toBe(".deployed-market-git-sha");
  expect(()=>releaseMarker("openmausbot-quant-api.service","web")).toThrow();
});

it("distinguishes a missing or stale news heartbeat, failed feeds, and worker steps without inferring a healthy pipeline",()=>{
  const row={id:"newsWorker",observedAt:100,status:"unavailable"};
  const counts={sources:4,failed_sources:1,failed_steps:0};
  expect(newsWorkerState({...row,id:"worker"})).toBeUndefined();
  expect(newsWorkerState({...row,status:"notConfigured"})).toBeUndefined();
  expect(newsWorkerState({...row,status:"unknown",observedAt:undefined})).toBe("missing");
  expect(newsWorkerState({...row,status:"unknown"})).toBe("stale");
  expect(newsWorkerState({...row,status:"available"})).toBe("heartbeat");
  expect(newsWorkerState(row)).toBe("issue");
  expect(newsWorkerState({...row,counters:counts})).toBe("sources");
  expect(newsWorkerState({...row,counters:{...counts,failed_steps:1}})).toBe("both");
  expect(newsWorkerState({...row,counters:{failed_steps:1}})).toBe("steps");
  expect(newsWorkerState({...row,counters:{...counts,failed_sources:5}})).toBe("issue");
  expect(newsWorkerState({...row,counters:{sources:4,failed_sources:1}})).toBe("issue");
});

describe("project-monitoring gbrainService probe", () => {
  it("probes /internal/v1/health over private LAN GBRAIN_INTERNAL_URL without returning notConfigured", async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?:RequestInit) => {
      expect(init?.redirect).toBe("error");
      expect(init?.headers).toMatchObject({"X-Gbrain-Internal-Caller":"openmausbot-monitor"});
      requestedUrls.push(String(input));
      return Response.json({ ok: true, status: "ok", api_version: 1 });
    });

    const result = await gbrainService(undefined, "http://192.168.1.50:30083");
    expect(result.status).toBe("available");
    expect(requestedUrls).toEqual(["http://192.168.1.50:30083/internal/v1/health"]);

    const publicRejected = await gbrainService(undefined, "http://8.8.8.8:30083");
    expect(publicRejected.status).toBe("notConfigured");
    expect(requestedUrls).toHaveLength(1);
  });

  it("probes /internal/v1/health over GBRAIN_INTERNAL_SOCKET without returning notConfigured", async () => {
    // Use an actual local Unix socket (or Windows named pipe / IPC socket) to test probeUnixHealth end-to-end.
    const dir = mkdtempSync(join(tmpdir(), "omb-mon-"));
    const socketPath = process.platform === "win32"
      ? `\\\\.\\pipe\\omb-mon-${Date.now()}-${Math.random().toString(16).slice(2)}`
      : join(dir, "internal.sock");
    const server = http.createServer((req, res) => {
      if (req.url === "/internal/v1/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, status: "ok", api_version: 1 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const result = await gbrainService(undefined, undefined, socketPath);
      expect(result.status).toBe("available");
      expect(typeof result.latencyMs).toBe("number");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
