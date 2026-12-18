import { createContext, useContext, useEffect, useRef, useState } from "react";
import { QUANT_MARKET_TYPES, QUANT_PERIODS, QUANT_SOURCES, type QuantMarketType, type QuantPeriod, type QuantSource } from "../../../shared/quant-market";
import type { Action, AppState } from "@/state/store";

export const DEFAULT_QUANT_MARKET: QuantMarketType = "CRYPTO";
const MARKET_STORAGE_PREFIX = "quant.market.";
const THEME_STORAGE_KEY = "quant.theme";

export const QUANT_THEMES = ["obsidian", "daylight", "slate"] as const;
export type QuantTheme = typeof QUANT_THEMES[number];
export const DEFAULT_QUANT_THEME: QuantTheme = "obsidian";

/** V1.7 Section 0 locked 10 menus in exact owner-approved order. */
export const QUANT_PAGES = [
  "trader",
  "macro",
  "strategy",
  "factors",
  "diagnostics",
  "attribution",
  "signals",
  "collection",
  "settings",
  "portfolio",
] as const;
export type QuantPageId = typeof QUANT_PAGES[number];
export const DEFAULT_QUANT_PAGE: QuantPageId = "trader";

/** Pages that are shared across Crypto + US Equity (no page-level market switch). */
export const SHARED_QUANT_PAGES: ReadonlySet<QuantPageId> = new Set([
  "macro",
  "diagnostics",
  "collection",
  "settings",
]);

export const SETTINGS_SECTIONS = ["exchanges", "risk", "runtime"] as const;
export type SettingsSection = typeof SETTINGS_SECTIONS[number];

export const PORTFOLIO_TABS = [
  ["overview", "trading.assetsOverview"],
  ["accounts", "trading.accountOverview"],
  ["history", "trading.equityDetails"],
  ["positions", "trading.positions"],
  ["openorders", "trading.venueOpenOrders"],
  ["orders", "trading.orders"],
  ["fills", "trading.fills"],
  ["exchangefills", "trading.exchangeFillsTab"],
  ["decisions", "trading.decisionRecords"],
  ["timeline", "trading.dataTimeline"],
] as const;
export type PortfolioTab = typeof PORTFOLIO_TABS[number][0];

export function hashQuery(): URLSearchParams {
  return new URLSearchParams(location.hash.split("?")[1]);
}

function parseQuantMarket(value: string | null | undefined): QuantMarketType | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toUpperCase();
  return QUANT_MARKET_TYPES.find((item) => item === normalized);
}

function readStoredQuantMarket(page?: QuantPageId): QuantMarketType {
  if (page && SHARED_QUANT_PAGES.has(page)) return DEFAULT_QUANT_MARKET;
  try {
    const key = page ? `${MARKET_STORAGE_PREFIX}${page}` : `${MARKET_STORAGE_PREFIX}${DEFAULT_QUANT_PAGE}`;
    return parseQuantMarket(localStorage.getItem(key)) ?? DEFAULT_QUANT_MARKET;
  } catch {
    return DEFAULT_QUANT_MARKET;
  }
}

function persistQuantMarket(page: QuantPageId, market: QuantMarketType): void {
  if (SHARED_QUANT_PAGES.has(page)) return;
  try {
    localStorage.setItem(`${MARKET_STORAGE_PREFIX}${page}`, market);
  } catch {}
}

function readStoredQuantTheme(): QuantTheme {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    return QUANT_THEMES.find((item) => item === raw) ?? DEFAULT_QUANT_THEME;
  } catch {
    return DEFAULT_QUANT_THEME;
  }
}

function persistQuantTheme(theme: QuantTheme): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {}
}

export type QuantThemeContextValue = {
  theme: QuantTheme;
  setTheme: (next: QuantTheme) => void;
  cycleTheme: () => void;
};

export const QuantThemeContext = createContext<QuantThemeContextValue>({
  theme: DEFAULT_QUANT_THEME,
  setTheme: () => {},
  cycleTheme: () => {},
});

export const useQuantTheme = (): QuantThemeContextValue => useContext(QuantThemeContext);

export function useQuantThemeState(): QuantThemeContextValue {
  const [theme, setThemeState] = useState<QuantTheme>(readStoredQuantTheme);
  function setTheme(next: QuantTheme): void {
    persistQuantTheme(next);
    setThemeState(next);
  }
  function cycleTheme(): void {
    const idx = QUANT_THEMES.indexOf(theme);
    const next = QUANT_THEMES[(idx + 1) % QUANT_THEMES.length];
    setTheme(next);
  }
  return { theme, setTheme, cycleTheme };
}

export function readQuantMarket(page: QuantPageId = locationPage() ?? DEFAULT_QUANT_PAGE): QuantMarketType {
  if (SHARED_QUANT_PAGES.has(page)) return DEFAULT_QUANT_MARKET;
  const query = hashQuery();
  const explicit = parseQuantMarket(query.get("market"));
  if (explicit) return explicit;
  if (query.has("account_id") || query.has("source") || query.has("symbol") || query.has("snapshot")) {
    return DEFAULT_QUANT_MARKET;
  }
  return readStoredQuantMarket(page);
}

export const QuantMarketContext = createContext<QuantMarketType>(DEFAULT_QUANT_MARKET);
export const useQuantMarket = (): QuantMarketType => useContext(QuantMarketContext);

export type QuantMarketControl = {
  market: QuantMarketType;
  setMarket: (next: QuantMarketType) => void;
};

export const QuantMarketControlContext = createContext<QuantMarketControl>({
  market: DEFAULT_QUANT_MARKET,
  setMarket: () => {},
});

export const useQuantMarketControl = (): QuantMarketControl => useContext(QuantMarketControlContext);

export function readPortfolioTab(): PortfolioTab {
  const tab = hashQuery().get("section");
  return PORTFOLIO_TABS.find(([id]) => id === tab)?.[0] ?? "overview";
}

export function readSettingsSection(): SettingsSection {
  const hash = location.hash.split("?", 1)[0];
  if (hash === "#quant/exchanges") return "exchanges";
  if (hash === "#quant/risk") return "risk";
  const section = hashQuery().get("section");
  return SETTINGS_SECTIONS.find((item) => item === section) ?? "exchanges";
}

export function portfolioHref(tab: PortfolioTab, market: QuantMarketType = readQuantMarket()): string {
  const query = location.hash.startsWith("#quant/portfolio")
    ? hashQuery()
    : new URLSearchParams();
  query.set("market", market);
  if (tab === "overview") query.delete("section");
  else query.set("section", tab);
  return "#quant/portfolio" + (query.size ? "?" + query.toString() : "");
}

export function quantHref(
  page: QuantPageId,
  accountId?: number,
  market: QuantMarketType = readQuantMarket(page),
  section?: string,
): string {
  const query = new URLSearchParams();
  if (!SHARED_QUANT_PAGES.has(page)) query.set("market", market);
  if (accountId) query.set("account_id", String(accountId));
  if (section) query.set("section", section);
  return `#quant/${page}` + (query.size ? "?" + query.toString() : "");
}

export const quantAccountId = () => hashQuery().get("account_id") ?? "";

function resolveLegacyQuantHash(hash: string): QuantPageId | undefined {
  if (hash === "#quant/market") return "portfolio";
  if (hash === "#quant/manual") return "trader";
  if (hash === "#quant/exchanges" || hash === "#quant/risk") return "settings";
  return undefined;
}

function locationPage(): QuantPageId | undefined {
  const hash = location.hash.split("?", 1)[0];
  return QUANT_PAGES.find((page) => `#quant/${page}` === hash) ?? resolveLegacyQuantHash(hash);
}

export function useQuantPage(): QuantPageId {
  const [page, setPage] = useState<QuantPageId>(() => locationPage() ?? DEFAULT_QUANT_PAGE);
  useEffect(() => {
    const sync = () => setPage(locationPage() ?? DEFAULT_QUANT_PAGE);
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  return page;
}

function initialMarketsByPage(): Record<QuantPageId, QuantMarketType> {
  const current = locationPage() ?? DEFAULT_QUANT_PAGE;
  const map = {} as Record<QuantPageId, QuantMarketType>;
  for (const page of QUANT_PAGES) {
    map[page] = page === current ? readQuantMarket(page) : readStoredQuantMarket(page);
  }
  return map;
}

export function useQuantMarketState(page: QuantPageId): {
  market: QuantMarketType;
  marketsByPage: Record<QuantPageId, QuantMarketType>;
  selectMarket: (next: QuantMarketType) => void;
} {
  const [marketsByPage, setMarketsByPage] = useState<Record<QuantPageId, QuantMarketType>>(initialMarketsByPage);
  const market = SHARED_QUANT_PAGES.has(page) ? DEFAULT_QUANT_MARKET : marketsByPage[page];

  useEffect(() => {
    const sync = () => {
      const target = locationPage() ?? DEFAULT_QUANT_PAGE;
      if (SHARED_QUANT_PAGES.has(target)) return;
      const resolved = readQuantMarket(target);
      persistQuantMarket(target, resolved);
      setMarketsByPage((prev) => (prev[target] === resolved ? prev : { ...prev, [target]: resolved }));
    };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  useEffect(() => {
    const current = locationPage();
    if (!current) return;
    const query = hashQuery();
    if (SHARED_QUANT_PAGES.has(current)) {
      if (query.has("market")) {
        query.delete("market");
        const nextHash = `#quant/${current}` + (query.size ? "?" + query.toString() : "");
        if (location.hash !== nextHash) history.replaceState(history.state, "", nextHash);
      }
      return;
    }
    const pageMarket = marketsByPage[current];
    if (pageMarket !== DEFAULT_QUANT_MARKET && parseQuantMarket(query.get("market")) !== pageMarket) {
      query.set("market", pageMarket);
      const nextHash = `#quant/${current}?${query}`;
      if (location.hash !== nextHash) history.replaceState(history.state, "", nextHash);
    }
  }, [page, marketsByPage]);

  function selectMarket(next: QuantMarketType): void {
    const target = locationPage() ?? page;
    if (SHARED_QUANT_PAGES.has(target)) return;
    persistQuantMarket(target, next);
    const current = hashQuery();
    const query = target === "trader" || target === "strategy" ? new URLSearchParams() : current;
    if (target === "trader" && current.get("section") === "records") {
      query.set("section", "records");
      for (const key of ["start","end","trade_size"]) if (current.has(key)) query.set(key,current.get(key)!);
    }
    if (target === "strategy" && current.get("section")==="history") {
      query.set("section","history");
      for (const key of ["job_size","job_state"]) if (current.has(key)) query.set(key,current.get(key)!);
    }
    query.set("market", next);
    query.delete("account_id");
    const nextHash = `#quant/${target}` + (query.size ? "?" + query.toString() : "");
    if (location.hash !== nextHash) history.replaceState(history.state, "", nextHash);
    setMarketsByPage((prev) => ({ ...prev, [target]: next }));
  }

  return { market, marketsByPage, selectMarket };
}

export function readMarketFilters(): { source?: QuantSource; symbol: string; period: QuantPeriod } {
  const query = hashQuery();
  return {
    source: QUANT_SOURCES.find((source) => source === query.get("source")),
    symbol: query.get("symbol") ?? "",
    period: QUANT_PERIODS.find((period) => period === query.get("period")) ?? "1h",
  };
}

export function saveMarketFilters(_filters: ReturnType<typeof readMarketFilters>, _market: QuantMarketType = readQuantMarket()): void {
  // Independent market page removed in V1.7; keep helper as no-op for backward compatibility.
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
      history.pushState(history.state, "", quantHref(DEFAULT_QUANT_PAGE));
    } else if (!open && wasQuant.current && locationPage()) {
      history.replaceState(history.state, "", location.pathname + location.search);
    }
    wasQuant.current = open;
  }, [view]);
}
