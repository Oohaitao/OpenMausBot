import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  ended: false,
  startFirstSnapshot: vi.fn(),
  api: vi.fn(),
  deskProps: null as Record<string, unknown> | null,
}));

vi.mock("../../lib/session-ended", () => ({
  useSessionEnded: () => state.ended,
}));

vi.mock("../../state/first-snapshot", () => ({
  startFirstSnapshot: state.startFirstSnapshot,
}));

vi.mock("../../state/api", () => ({
  api: state.api,
}));

vi.mock("../../pair/PairPage", () => ({
  PairPage: ({ reason }: { reason?: string }) => createElement("div", { "data-pair": "true" }, reason ?? "pair"),
}));

vi.mock("./PersonalDesk", () => ({
  PersonalDesk: (props: Record<string, unknown>) => {
    state.deskProps = props;
    return createElement("div", { "data-desk": "true", "data-embedded": String(Boolean(props.embedded)) }, "desk");
  },
}));

import { tradingDestination } from "../quant/location";
import { isDirectTradePath, normalizeLegacyTradeDestination, TradeShell } from "./TradeShell";

beforeEach(() => {
  state.ended = false;
  state.deskProps = null;
  state.startFirstSnapshot.mockClear();
  state.api.mockReset();
});

describe("TradeShell", () => {
  it("recognizes direct /trade paths only", () => {
    expect(isDirectTradePath("/trade")).toBe(true);
    expect(isDirectTradePath("/trade/")).toBe(true);
    expect(isDirectTradePath("/agents")).toBe(false);
    expect(isDirectTradePath("/")).toBe(false);
  });

  it("matches tradingDestination for legacy #quant and /quant links", () => {
    expect(normalizeLegacyTradeDestination("#quant/signals?market=US_EQUITY", "/")).toBe(
      tradingDestination("#quant/signals?market=US_EQUITY", "/"),
    );
    expect(normalizeLegacyTradeDestination("#quant/settings", "/")).toBe(
      tradingDestination("#quant/settings", "/"),
    );
    expect(normalizeLegacyTradeDestination("#quant/risk", "/")).toBe(
      tradingDestination("#quant/risk", "/"),
    );
    expect(normalizeLegacyTradeDestination("#quant/diagnostics", "/")).toBe(
      tradingDestination("#quant/diagnostics", "/"),
    );
    expect(normalizeLegacyTradeDestination("", "/trade")).toBeUndefined();
  });

  it("renders standalone PersonalDesk without triggering chat snapshot preload", () => {
    const html = renderToStaticMarkup(createElement(TradeShell));
    expect(html).toContain('data-desk="true"');
    expect(html).toContain('data-embedded="false"');
    expect(state.startFirstSnapshot).not.toHaveBeenCalled();
    expect(state.deskProps?.onOpenChat).toBeTypeOf("function");
    expect(state.deskProps?.unreadCount).toBe(0);
    expect(state.deskProps?.alertCount).toBe(0);
  });

  it("falls back to PairPage when the session ends", () => {
    state.ended = true;
    const html = renderToStaticMarkup(createElement(TradeShell));
    expect(html).toContain('data-pair="true"');
    expect(html).not.toContain('data-desk="true"');
  });
});
