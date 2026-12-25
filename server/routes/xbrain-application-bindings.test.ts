import { describe, expect, it } from "vitest";
import { createXBrainBindingRoutes } from "./xbrain-application-bindings.ts";
import { PASS } from "./table.ts";

describe("createXBrainBindingRoutes", () => {
  it("rejects retired alpha-x as an integration target", async () => {
    const prevOrigin = process.env.XBRAIN_APP_PUBLISH_URL;
    const prevTokenFile = process.env.OMB_XBRAIN_BIND_TOKEN_FILE;
    process.env.XBRAIN_APP_PUBLISH_URL = "https://xbrain.example.test";
    process.env.OMB_XBRAIN_BIND_TOKEN_FILE = "/nonexistent/token";
    try {
      const handler = createXBrainBindingRoutes(() => true);
      let statusCode = 0;
      let payload: unknown;
      const res = {
        setHeader: () => undefined,
      } as never;
      const result = await handler({
        req: {} as never,
        res,
        path: "/api/xbrain/application-bindings",
        method: "POST",
        auth: { kind: "loopback", trust: "owner" } as never,
        json: (_r: unknown, status: number, body: unknown) => {
          statusCode = status;
          payload = body;
          return undefined as never;
        },
        readBody: async () => ({
          kind: "published",
          id: "app-1",
          target: "alpha-x",
          enabled: true,
        }),
      } as never);
      expect(result).not.toBe(PASS);
      expect(statusCode).toBe(400);
      expect(payload).toEqual({ error: "invalid_application_binding" });
    } finally {
      if (prevOrigin === undefined) delete process.env.XBRAIN_APP_PUBLISH_URL;
      else process.env.XBRAIN_APP_PUBLISH_URL = prevOrigin;
      if (prevTokenFile === undefined) delete process.env.OMB_XBRAIN_BIND_TOKEN_FILE;
      else process.env.OMB_XBRAIN_BIND_TOKEN_FILE = prevTokenFile;
    }
  });
});
