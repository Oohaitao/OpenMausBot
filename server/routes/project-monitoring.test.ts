import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gbrainService } from "./project-monitoring.ts";
import { newsWorkerState } from "../../shared/project-monitoring.ts";

afterEach(() => vi.unstubAllGlobals());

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
