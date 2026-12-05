import { createContext, useContext, useEffect, useRef, useState } from "react";
import { QUANT_MARKET_TYPES, QUANT_PERIODS, QUANT_SOURCES, type QuantMarketType, type QuantPeriod, type QuantSource } from "../../../shared/quant-market";
import type { Action, AppState } from "@/state/store";

export const DEFAULT_QUANT_MARKET: QuantMarketType = "CRYPTO";
const MARKET_STORAGE_KEY = "quant.market";

export const QUANT_PAGES = ["portfolio", "manual", "market", "macro", "trader", "factors", "strategy", "signals", "attribution", "exchanges", "risk", "collection", "diagnostics", "settings"] as const;
export type QuantPageId = typeof QUANT_PAGES[number];

export const PORTFOLIO_TABS = [
  ["overview","trading.assetsOverview"],["accounts","trading.accountOverview"],["history","trading.equityDetails"],
  ["positions","trading.positions"],["openorders","trading.venueOpenOrders"],["orders","trading.orders"],
  ["fills","trading.fills"],["exchangefills","trading.exchangeFillsTab"],["decisions","trading.decisionRecords"],["timeline","trading.dataTimeline"],
] as const;
export type PortfolioTab = typeof PORTFOLIO_TABS[number][0];

function hashQuery(): URLSearchParams {
  return new URLSearchParams(location.hash.split("?")[1]);
}

function parseQuantMarket(value: string | null | undefined): QuantMarketType | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toUpperCase();
  return QUANT_MARKET_TYPES.find((item) => item === normalized);
}

function readStoredQuantMarket(): QuantMarketType {
  try {
    return parseQuantMarket(localStorage.getItem(MARKET_STORAGE_KEY)) ?? DEFAULT_QUANT_MARKET;
  } catch {
    return DEFAULT_QUANT_MARKET;
  }
}

function persistQuantMarket(market: QuantMarketType): void {
  try {
    localStorage.setItem(MARKET_STORAGE_KEY, market);
  } catch {}
}

export function readQuantMarket(): QuantMarketType {
  const query = hashQuery();
  const explicit = parseQuantMarket(query.get("market"));
  if (explicit) return explicit;
  if (query.has("account_id") || query.has("source") || query.has("symbol") || query.has("snapshot")) {
    return DEFAULT_QUANT_MARKET;
  }
  return readStoredQuantMarket();
}

export const QuantMarketContext = createContext<QuantMarketType>(DEFAULT_QUANT_MARKET);
export const useQuantMarket = (): QuantMarketType => useContext(QuantMarketContext);

export function readPortfolioTab(): PortfolioTab {
  const tab = hashQuery().get("section");
  return PORTFOLIO_TABS.find(([id])=>id===tab)?.[0]??"overview";
}

export function portfolioHref(tab: PortfolioTab, market: QuantMarketType = readQuantMarket()): string {
  const query = location.hash.startsWith("#quant/portfolio")
    ? hashQuery() : new URLSearchParams();
  if (market === DEFAULT_QUANT_MARKET) query.delete("market"); else query.set("market", market);
  if (tab === "overview") query.delete("section"); else query.set("section", tab);
  return "#quant/portfolio" + (query.size ? "?" + query.toString() : "");
}

export function quantHref(page: QuantPageId, accountId?: number, market: QuantMarketType = readQuantMarket()): string {
  const query = new URLSearchParams();
  if (market !== DEFAULT_QUANT_MARKET) query.set("market", market);
  if (accountId) query.set("account_id", String(accountId));
  return `#quant/${page}` + (query.size ? "?" + query.toString() : "");
}
export const quantAccountId = () => hashQuery().get("account_id") ?? "";

function locationPage(): QuantPageId | undefined {
  const hash = location.hash.split("?", 1)[0];
  return QUANT_PAGES.find((page) => `#quant/${page}` === hash);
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

export function useQuantMarketState(): [QuantMarketType, (next: QuantMarketType) => void] {
  const [market, setMarket] = useState<QuantMarketType>(readQuantMarket);

  useEffect(() => {
    const sync = () => {
      const resolved = readQuantMarket();
      persistQuantMarket(resolved);
      setMarket(resolved);
    };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  useEffect(() => {
    const page = locationPage();
    if (!page) return;
    const query = hashQuery();
    if (market !== DEFAULT_QUANT_MARKET && parseQuantMarket(query.get("market")) !== market) {
      query.set("market", market);
      const nextHash = `#quant/${page}?${query}`;
      if (location.hash !== nextHash) history.replaceState(history.state, "", nextHash);
    }
  }, [market]);

  function selectMarket(next: QuantMarketType): void {
    persistQuantMarket(next);
    const page = locationPage() ?? "market";
    const query = new URLSearchParams();
    if (next !== DEFAULT_QUANT_MARKET) query.set("market", next);
    if (page === "portfolio") {
      const tab = readPortfolioTab();
      if (tab !== "overview") query.set("section", tab);
    }
    const nextHash = `#quant/${page}` + (query.size ? "?" + query.toString() : "");
    if (location.hash !== nextHash) history.replaceState(history.state, "", nextHash);
    setMarket(next);
  }

  return [market, selectMarket];
}

export function readMarketFilters(): { source?: QuantSource; symbol: string; period: QuantPeriod } {
  const query = hashQuery();
  return {
    source: QUANT_SOURCES.find((source) => source === query.get("source")),
    symbol: query.get("symbol") ?? "",
    period: QUANT_PERIODS.find((period) => period === query.get("period")) ?? "1h",
  };
}

export function saveMarketFilters(filters: ReturnType<typeof readMarketFilters>, market: QuantMarketType = readQuantMarket()): void {
  if (locationPage() !== "market") return;
  const query = new URLSearchParams({ period: filters.period });
  if (market !== DEFAULT_QUANT_MARKET) query.set("market", market);
  if (filters.source) query.set("source", filters.source);
  if (filters.symbol) query.set("symbol", filters.symbol);
  const hash = `#quant/market?${query}`;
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
