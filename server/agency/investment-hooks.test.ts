import { describe, expect, it, vi } from "vitest";
import type { ReachBot } from "../../shared/department-reach.ts";
import { createInvestmentHooks, isInvestmentDepartmentBot } from "./investment-hooks.ts";
import { INVESTMENT_DEPARTMENT, ENGINEERING_DEPARTMENT } from "./department-policy.ts";

describe("investment-hooks integration glue", () => {
  const bots: Record<string, ReachBot & { name: string; canDelegate?: boolean }> = {
    vp: { id: "vp", name: "VP", chiefOfStaff: true, managedSections: [INVESTMENT_DEPARTMENT, ENGINEERING_DEPARTMENT], canDelegate: true },
    chief: { id: "4cdd601e-b9af-426f-8f15-46cef6ed1207", name: "InvestChief", section: INVESTMENT_DEPARTMENT, chiefOfStaff: true, canDelegate: true },
    scout: { id: "market-scout", name: "Scout", section: INVESTMENT_DEPARTMENT, chiefOfStaff: false, canDelegate: true },
    eng: { id: "eng", name: "Eng", section: ENGINEERING_DEPARTMENT, chiefOfStaff: true, canDelegate: true },
  };

  it("wires department wall, portfolio write authority, and lightweight scout routing", async () => {
    const infer = vi.fn(async () => ({
      text: JSON.stringify({
        verdict: "quiet",
        summaryEn: "Price and OI remain flat within thresholds.",
        citedRefs: ["0.bars"],
        modelTier: "lightweight",
      }),
    }));
    const hooks = createInvestmentHooks({
      bot: (id) => Object.values(bots).find(b => b.id === id),
      host: {
        agents: () => Object.values(bots).map((b) => ({ id: b.id, name: b.name, thread: "t", selectedModel: "m", canDelegate: true })),
        models: () => [
          { instanceId: "p1", model: "gpt-6.2-Astra", provider: "forbidden" },
          { instanceId: "p2", model: "gemini-4-hydrogen", provider: "ag" },
        ],
        infer: infer as never,
      },
    });

    expect(isInvestmentDepartmentBot(bots.chief)).toBe(true);
    expect(isInvestmentDepartmentBot(bots.scout)).toBe(true);
    expect(isInvestmentDepartmentBot(bots.eng)).toBe(false);
    expect(hooks.canMutateInvestmentPortfolio!(bots.chief)).toBe(true);
    expect(hooks.canMutateInvestmentPortfolio!(bots.scout)).toBe(false);

    const scoutAllowed = hooks.filterAllowedCollaborators!("market-scout", Object.values(bots), hooks.departmentReach);
    expect(scoutAllowed.map((b) => b.id).sort()).toEqual([bots.chief.id, "vp"]);

    const verdict = await hooks.marketScout!({ product: "BTCUSDT", refs: ["0.bars"] });
    expect(verdict.verdict).toBe("quiet");
    expect(infer).toHaveBeenCalledTimes(1);
    expect((infer.mock.calls[0] as unknown[])[0]).toBe("market-scout");
    expect((infer.mock.calls[0] as unknown[])[1]).toEqual({ instanceId: "p2", model: "gemini-4-hydrogen" });
  });

  it("never borrows the investment lead when a scout is missing, moved or promoted", async () => {
    const infer = vi.fn();
    for (const scout of [undefined, { ...bots.scout, hidden: true }, { ...bots.scout, movedTo: {} },
      { ...bots.scout, section: ENGINEERING_DEPARTMENT }, { ...bots.scout, chiefOfStaff: true },
      { ...bots.scout, name: bots.eng.name }]) {
      const hooks = createInvestmentHooks({
        bot: id => id === bots.scout.id ? scout : Object.values(bots).find(b => b.id === id),
        host: {
          agents: () => Object.values(bots).map(b => ({ id: b.id, name: b.name, thread: "t", selectedModel: "m", canDelegate: true })),
          models: () => [{ instanceId: "p", model: "gpt-6-luna", provider: "p" }],
          infer,
        },
      });
      expect(await hooks.marketScout!({ product: "BTCUSDT" })).toMatchObject({
        verdict: "escalate", escalationReason: "scout_identity_unavailable",
      });
    }
    expect(infer).not.toHaveBeenCalled();
  });

  it("escalates safely without invoking forbidden/flagship models when no lightweight model is available", async () => {
    const infer = vi.fn();
    const hooks = createInvestmentHooks({
      bot: (id) => bots[id],
      host: {
        agents: () => Object.values(bots).map((b) => ({ id: b.id, name: b.name, thread: "t", selectedModel: "m", canDelegate: true })),
        models: () => [{ instanceId: "p1", model: "gpt-6.3-astra", provider: "flagship" }],
        infer: infer as never,
      },
    });
    const verdict = await hooks.marketScout!({ product: "BTCUSDT" });
    expect(verdict.verdict).toBe("escalate");
    expect(verdict.escalationReason).toBe("no_lightweight_model_available");
    expect(infer).not.toHaveBeenCalled();
  });
});
