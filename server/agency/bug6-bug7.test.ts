import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { findReadOnlyRestriction, liveReadOnlyConflicts, type Mandate } from "../../shared/agency.ts";
import { createInferenceBreaker } from "./inference-breaker.ts";
import { digestResult } from "./packet.ts";
import { newLedger } from "./ledger.ts";
import { runner } from "./runner.ts";
import type { Host } from "./host.ts";

describe("Bug 6: live mode and goal vs read-only constraints / SOUL.md conflict detection", () => {
  it("honours explicit restrictions independently of conditional role notes and assessment scope", () => {
    const soulSnippet = findReadOnlyRestriction("你是投资负责人。观察模式不提交订单。");
    expect(soulSnippet).toContain("观察模式不提交订单");
    const warnings = liveReadOnlyConflicts({
      constraints: "本轮只读观察，未采集历史数据的产品暂不做样本实验，不下单。",
      soulSnippet,
      goal: "激进实盘交易员，在风控护栏内积极寻找趋势机会",
      liveEnabled: true,
      assessmentScope: "ACCOUNT",
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("观察限制");
    expect(liveReadOnlyConflicts({soulSnippet,assessmentScope:"ACCOUNT",liveEnabled:true})).toEqual([]);
    expect(findReadOnlyRestriction("当前只观察")).toBeTruthy();
    expect(findReadOnlyRestriction("仅研究 BTC，遵守止损")).toBeUndefined();
  });

  it("returns no warnings when constraints and SOUL.md are clean and scope is BINANCE_UM", () => {
    const warnings = liveReadOnlyConflicts({
      constraints: "严格遵守硬止损与仓位上限。",
      soulSnippet: findReadOnlyRestriction("在已开启实盘授权和系统硬风控护栏内自主提出并执行交易意图。"),
      goal: "激进实盘交易员",
      liveEnabled: true,
      assessmentScope: "BINANCE_UM",
    });
    expect(warnings).toEqual([]);
  });
});

describe("Bug 7A: structured digestResult preserves tail factor & market fields", () => {
  it("never slices JSON into a truncated string preview and preserves tail factors like active_buy_ratio and OI", () => {
    const largeNotes = "x".repeat(4_000);
    const factors = [
      ...Array.from({ length: 40 }, (_, i) => ({
        factor_name: `factor_${i}`,
        value: i * 0.1,
        unit: "ratio",
        period: "15m",
        available_at: 1700000000 + i,
        extra_blob: "y".repeat(300),
      })),
      { factor_name: "taker_buy_ratio", value: 0.618, unit: "ratio", period: "15m", available_at: 1700005000 },
      { factor_name: "binance_open_interest", value: 123456789, unit: "USD", period: "15m", available_at: 1700005000 },
    ];
    const bars = Array.from({ length: 120 }, (_, i) => ({ t: i, c: 100 + i, v: 1000 + i }));
    const result = digestResult({
      summary: largeNotes,
      bars,
      factors,
      tail_metrics: { active_buy_ratio: 0.62, same_venue_oi: 987654321 },
    }, 6_000);

    expect(result).not.toHaveProperty("preview");
    expect(result.partial).toBe(true);
    expect(result.availableViaRead).toBe(true);
    expect(result.tail_metrics).toEqual({ active_buy_ratio: 0.62, same_venue_oi: 987654321 });
    const digestedFactors = result.factors as Array<{ factor_name: string; value: number }>;
    expect(digestedFactors.find((f) => f.factor_name === "taker_buy_ratio")?.value).toBe(0.618);
    expect(digestedFactors.find((f) => f.factor_name === "binance_open_interest")?.value).toBe(123456789);
    const digestedBars = result.bars as { total: number; omitted: number; head: unknown[]; tail: Array<{ t: number }> };
    expect(digestedBars.total).toBe(120);
    expect(digestedBars.tail.at(-1)?.t).toBe(119);
  });
});

describe("Bug 7B: exponential backoff and circuit breaker on HTTP 503/429", () => {
  it("applies exponential backoff, trips circuit at threshold, notifies once, and keeps model unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-breaker-"));
    try {
      let now = 1_000_000;
      const breaker = createInferenceBreaker({
        baseDelayMs: 10_000,
        maxBackoffMs: 60_000,
        failureThreshold: 3,
        now: () => now,
      });
      const ledger = newLedger(dir);
      const model = { instanceId: "sub2api", model: "gpt-6.3-astra", effort: "high" as const };
      const m: Mandate = {
        id: "m-breaker",
        owner: 1,
        domain: "life",
        created: now,
        updated: now,
        status: "active",
        revisions: [{
          version: 1,
          at: now,
          reason: "init",
          profile: { agent: "lead", goal: "test", constraints: "", timezone: "Asia/Singapore", memory: false },
        }],
        work: [{
          id: "w-1",
          event: "ev-1",
          at: now,
          revision: 1,
          task: "check",
          state: "ready",
        }],
        views: [],
        questions: [],
        studies: [],
        receipts: [],
        knowledge: [],
        attachments: [],
      };
      ledger.save(m);

      const infer = vi.fn<Host["infer"]>(async () => ({ text: "", error: "professional_provider_http_503" }));
      const liveNotice = vi.fn(() => ({ status: "sent" }));
      const host = {
        available: () => true,
        agents: () => [{ id: "lead", name: "投资负责人", model, canDelegate: true }],
        models: () => [model],
        channels: () => [],
        defaults: () => undefined,
        infer,
        tool: vi.fn(),
        liveNotice,
        notify: vi.fn(),
      } as unknown as Host;
      const memory = {
        state: () => "unavailable",
        prepare: async () => ({ status: "unavailable", items: [], tokens: 0, budget: 0 }),
        visibleRef: () => false,
        verify: async () => {},
      } as never;
      const repairs = { tick: vi.fn(), serviceFailure: vi.fn(() => false) } as never;

      vi.useFakeTimers({ now });
      const rt = runner(ledger, host, memory, repairs, breaker);
      rt.start();
      try {
        // Attempt 1 -> 503 -> backoff 10s
        await vi.waitFor(() => expect(infer).toHaveBeenCalledTimes(1));
        expect(m.work[0].state).toBe("ready");
        expect(m.work[0].retryAfter).toBe(now + 10_000);
        expect(m.work[0].override).toEqual(model);

        // Still inside backoff window -> pump must not call upstream again
        await rt.pump(m);
        expect(infer).toHaveBeenCalledTimes(1);

        // Advance past 10s -> Attempt 2 -> 503 -> backoff 20s
        now += 10_000;
        vi.setSystemTime(now);
        await rt.pump(m);
        expect(infer).toHaveBeenCalledTimes(2);
        expect(m.work[0].retryAfter).toBe(now + 20_000);

        // Advance past 20s -> Attempt 3 -> 503 -> circuit open!
        now += 20_000;
        vi.setSystemTime(now);
        await rt.pump(m);
        expect(infer).toHaveBeenCalledTimes(3);
        expect(m.work[0].state).toBe("ready");
        expect(m.work[0].problem).toContain("熔断");
        expect(liveNotice).toHaveBeenCalledTimes(1);
        expect(breaker.isTripped(model)).toBe(true);

        // Even if another work item is enqueued while tripped, zero additional upstream calls happen
        m.work.push({ id: "w-2", event: "ev-2", at: now, revision: 1, task: "next", state: "ready" });
        await rt.pump(m);
        expect(infer).toHaveBeenCalledTimes(3);
        expect(m.work[1].state).toBe("ready");
        expect(liveNotice).toHaveBeenCalledTimes(1);
        const restored=createInferenceBreaker({now:()=>now});
        restored.restore(ledger.persisted(m.id).receipts);
        expect(restored.canAttempt(model).allowed).toBe(false);
        now=m.work[0].retryAfter!;
        expect(restored.canAttempt(model).allowed).toBe(true);
        expect(restored.canAttempt(model).allowed).toBe(false);
        restored.recordSuccess(model);
        expect(restored.isTripped(model)).toBe(false);

        // Every attempt kept the exact same model and reasoning effort
        for (const call of infer.mock.calls) {
          expect(call[1]).toEqual(model);
        }
      } finally {
        rt.stop();
        vi.useRealTimers();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
