import { useEffect, useRef, useState } from "react";
import { QUANT_PERIODS, QUANT_SOURCES, type QuantPeriod, type QuantSource } from "../../../shared/quant-market";
import type { Action, AppState } from "@/state/store";

export const QUANT_PAGES = ["portfolio", "manual", "market", "macro", "trader", "factors", "strategy", "signals", "attribution", "exchanges", "risk", "collection", "diagnostics", "settings"] as const;
type QuantPageId = typeof QUANT_PAGES[number];

export const quantHref = (page: QuantPageId, accountId?:number) => `#quant/${page}`+(accountId ? "?account_id="+accountId : "");
export const quantAccountId = () => new URLSearchParams(location.hash.split("?")[1]).get("account_id") ?? "";

function locationPage(): QuantPageId | undefined {
  const hash = location.hash.split("?", 1)[0];
  return QUANT_PAGES.find((page) => quantHref(page) === hash);
}

export function useQuantPage(): QuantPageId {
  const [page, setPage] = useState(() => locationPage() ?? "market");
  useEffect(() => {
    const sync = () => setPage(locationPage() ?? "market");
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  return page;
}

export function readMarketFilters(): { source?: QuantSource; symbol: string; period: QuantPeriod } {
  const query = new URLSearchParams(location.hash.split("?")[1]);
  return {
    source: QUANT_SOURCES.find((source) => source === query.get("source")),
    symbol: query.get("symbol") ?? "",
    period: QUANT_PERIODS.find((period) => period === query.get("period")) ?? "1h",
  };
}

export function saveMarketFilters(filters: ReturnType<typeof readMarketFilters>): void {
  if (locationPage() !== "market") return;
  const query = new URLSearchParams({ period: filters.period });
  if (filters.source) query.set("source", filters.source);
  if (filters.symbol) query.set("symbol", filters.symbol);
  const hash = `${quantHref("market")}?${query}`;
  if (location.hash !== hash) history.replaceState(history.state, "", hash);
}

export function useQuantLocation(view: AppState["activeView"], dispatch: (action: Action) => void): void {
  const wasQuant = useRef(false);

  useEffect(() => {
    const openFromAddress = () => {
      if (locationPage()) {
        if (!wasQuant.current) dispatch({ type: "showQuant" });
      } else if (wasQuant.current) dispatch({ type: "showChat" });
    };
    openFromAddress();
    window.addEventListener("hashchange", openFromAddress);
    return () => window.removeEventListener("hashchange", openFromAddress);
  }, [dispatch]);

  useEffect(() => {
    const open = view === "quant";
    if (open && !locationPage()) {
      history.pushState(history.state, "", quantHref("market"));
    } else if (!open && wasQuant.current && locationPage()) {
      history.replaceState(history.state, "", location.pathname + location.search);
    }
    wasQuant.current = open;
  }, [view]);
}
