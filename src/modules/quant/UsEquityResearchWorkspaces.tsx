import { displayRiskField } from "./risk-input";
import { HistoryPane, ResearchNextAction, ResearchRows, useResearchPage, type ResearchPage } from "./ResearchRows";
import { useRecordPage } from "./record-navigation";
import { useState, type FormEvent } from "react";
import { RotateCw } from "lucide-react";
import {
  QUANT_SOURCES, type QuantAccount, type QuantEquityBaseline, type QuantInstrumentCatalog, type QuantSource,
} from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { PythonLaboratory } from "./PythonLaboratory";
import { formatQuantState, QuantPagination } from "./quant-ui";
import { ResearchEvidence } from "./ResearchEvidence";
import type { QuantStrategyResearchDetail } from "../../../shared/quant-strategy";

const CONTROL = "min-h-10 rounded-lg border border-hairline bg-control px-3 py-1.5 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60";
const SECTION = "qx-card space-y-3 p-4";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNTS = ["accounts"] as const;
const INSTRUMENTS = ["instruments"] as const;
const ITEMS = ["items"] as const;
const TOPICS = ["topics"] as const;
const NO_LISTS = [] as const;
const TOPIC_KEYS = ["ES01", "ES02", "ES03", "ES04", "ES05", "ES06", "ES07", "ES08", "ES09", "ES10"] as const;

type TopicKey = typeof TOPIC_KEYS[number];
const TOPIC_NAMES: Record<TopicKey, [string, string]> = {
  ES01: ["Basis Reversion", "基差回归"], ES02: ["Overnight Trend", "夜盘趋势"],
  ES03: ["Opening Range Breakout", "开盘区间突破"], ES04: ["Earnings Events", "财报事件"],
  ES05: ["Sector Rotation", "行业轮动"], ES06: ["Index Pair", "指数配对"],
  ES07: ["Crypto-linked Equities", "加密资产关联股"], ES08: ["Cross-sectional Factors", "横截面多因子"],
  ES09: ["Funding Rates", "资金费率"], ES10: ["Volatility Regime", "波动率状态切换"],
};
function topicName(value: unknown, chinese: boolean) {
  const names = TOPIC_NAMES[value as TopicKey];
  return names ? names[chinese ? 1 : 0] : "—";
}

type EquityFactorItem = {
  name: string;
  category?: string;
  unit?: string;
  display_name?: string;
  display_name_zh?: string;
  source?: string;
};
type EquityTopic = {
  key: TopicKey;
  name: string;
  color?: string;
  slot?: number;
  default_factors: string[];
  objective: string;
  instrument_types: string[];
  required_evidence: string[];
  status: string;
  reason: string;
};
type EquityVersionItem = {
  id: string;
  version: number;
  state: string;
  created_at: string;
  definition?: { name?: string; instrument_id?: string; topic_key?: string };
};
type EquityReadiness = {
  market_type: "US_EQUITY";
  account_id: number;
  strategy_version_id: string;
  instrument_id: string;
  version_state: string;
  evaluation_id: string | null;
  gate_blockers: string[];
  can_submit: boolean;
  dispatcher_configured: boolean;
  approval_scope: "RESEARCH" | "LIVE";
  orders_authorized?: boolean;
  metrics: Record<string, unknown> | null;
  math_evidence?: QuantStrategyResearchDetail["math_evidence"];
  holdout_math_evidence?: QuantStrategyResearchDetail["math_evidence"];
  holdout: { state?: string; reason?: string; out_of_sample?: boolean; qualified?: boolean; windows?: unknown } | null;
  live_admission?: {
    state: "LIVE_ELIGIBLE" | "READY_FOR_LIVE_REVIEW" | "BLOCKED";
    formal_review_evidence: {
      scope?: "US_EQUITY";
      instrument_id?: string;
      holdout_id?: string;
      holdout_job_id?: string;
      evidence_hash?: string;
      baseline?: QuantEquityBaseline;
      holdout_window?: unknown;
    } | null;
    formal_review_id: string | null;
    blockers: string[];
    orders_authorized?: boolean;
  };
  baseline?: QuantEquityBaseline | null;
  replay: {
    state?: string;
    windows?: unknown;
    out_of_sample?: boolean;
    funding_coverage_verified?: boolean;
    corporate_action_evidence?: unknown;
    baseline?: QuantEquityBaseline | null;
    quote_conversion?: {
      baseline_quote_currency?: string;
      execution_quote_currency?: string;
      method?: string;
      observations?: number;
    } | null;
  } | null;
};

type EquityRosterItem = {
  market_type: "US_EQUITY";
  account_id: number;
  roster_id: string;
  created_at: number;
  members: Array<{
    instrument_id: string;
    underlying_id: string;
    venue: string;
    venue_symbol?: string;
    version?: number;
    selected_at?: number;
  }>;
};
type EquityRosterPage = {
  market_type: "US_EQUITY";
  account_id: number;
  items: EquityRosterItem[];
  has_more: boolean;
};
type FactorEvidencePoint = {
  ts?: number;
  timestamp?: number;
  available_at?: number;
  value?: number | null;
  status?: string;
  baseline_instrument_id?: string;
  baseline_version?: number;
  reference_instrument_id?: string;
  reference_kind?: string;
};
type FactorEvidenceSeries = {
  name: string;
  source?: string;
  status?: string;
  reason?: string;
  reference_instrument_id?: string;
  reference_kind?: string;
  benchmark_instrument_id?: string;
  items?: FactorEvidencePoint[];
};

function dedupeBaselineInstruments(instruments: QuantInstrumentCatalog["instruments"]) {
  const byUnderlying = new Map<string, QuantInstrumentCatalog["instruments"][number]>();
  for (const item of instruments) {
    if (item.instrument_type === "EQUITY_REFERENCE" || !item.baseline || !item.underlying_id) continue;
    const current = byUnderlying.get(item.underlying_id);
    if (!current || item.instrument_id === item.baseline.instrument_id) {
      byUnderlying.set(item.underlying_id, item);
    }
  }
  return Array.from(byUnderlying.values()).sort((a, b) => (a.underlying_id ?? "").localeCompare(b.underlying_id ?? ""));
}

function underlyingShort(underlyingId: string | null | undefined, fallback: string): string {
  if (!underlyingId) return fallback;
  return underlyingId.split("/").at(-1) || underlyingId;
}

export function TopicReferenceFields({ instruments, current, referenceId, benchmarkId, cryptoSource, cryptoSymbol, onReference, onBenchmark, onCryptoSource, onCryptoSymbol }: {
  instruments: QuantInstrumentCatalog["instruments"];
  current?: QuantInstrumentCatalog["instruments"][number];
  referenceId: string;
  benchmarkId: string;
  cryptoSource: "" | QuantSource;
  cryptoSymbol: string;
  onReference: (v: string) => void;
  onBenchmark: (v: string) => void;
  onCryptoSource: (v: "" | QuantSource) => void;
  onCryptoSymbol: (v: string) => void;
}) {
  const { tr } = useTr();
  const baselineId = current?.baseline?.instrument_id ?? current?.instrument_id;
  const crossVenueRefs = instruments.filter((item) =>
    item.instrument_type === "PERPETUAL"
    && Boolean(current?.underlying_id && item.underlying_id === current.underlying_id)
    && item.instrument_id !== baselineId,
  );
  const benchmarkCandidates = dedupeBaselineInstruments(instruments).filter(
    (item) => item.underlying_id !== current?.underlying_id,
  );
  return <>
    <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Cross-Venue Perp Ref (optional)", "跨场所永续价差参考（可选）", "跨場所永續價差參考（可選）")}
      <select className={CONTROL} value={referenceId} onChange={(event) => onReference(event.target.value)}>
        <option value="">{tr("Default: NATIVE_MARK_ORACLE", "默认：NATIVE_MARK_ORACLE", "預設：NATIVE_MARK_ORACLE")}</option>
        {crossVenueRefs.map((item) => <option key={item.instrument_id} value={item.instrument_id} translate="no">{item.venue_symbol} · {item.venue}{item.dex ? `:${item.dex}` : ""}</option>)}
      </select>
    </label>
    <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Benchmark Underlying (optional)", "对比基准标的（可选）", "對比基準標的（可選）")}
      <select className={CONTROL} value={benchmarkId} onChange={(event) => onBenchmark(event.target.value)}>
        <option value="">—</option>
        {benchmarkCandidates.map((item) => <option key={item.baseline!.instrument_id} value={item.baseline!.instrument_id} translate="no">
          {underlyingShort(item.underlying_id, item.venue_symbol)} · {item.baseline!.venue}:{item.baseline!.venue_symbol} (v{item.baseline!.version})
        </option>)}
      </select>
    </label>
    <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Crypto Reference Source", "加密参考源", "加密參考源")}
      <select className={CONTROL} value={cryptoSource} onChange={(event) => onCryptoSource(event.target.value as "" | QuantSource)}>
        <option value="">—</option>
        {QUANT_SOURCES.map((src) => <option key={src} value={src}>{src}</option>)}
      </select>
    </label>
    <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Crypto Reference Symbol", "加密参考标的", "加密參考標的")}
      <input className={CONTROL} placeholder="BTC" value={cryptoSymbol} onChange={(event) => onCryptoSymbol(event.target.value)} maxLength={20} />
    </label>
  </>;
}

function useTr() {
  const locale = intlLocale();
  const lang = locale.toLowerCase();
  const tr = (en: string, zh: string, tw = zh) =>
    lang.startsWith("zh") ? (lang.includes("tw") || lang.includes("hant") ? tw : zh) : en;
  const fmtTime = (value: number | string | null | undefined) => {
    if (value == null) return "—";
    const date = new Date(typeof value === "number" ? (value > 1e12 ? value : value * 1_000) : value);
    return Number.isFinite(date.getTime())
      ? new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(date)
      : "—";
  };
  return { tr, fmtTime, chinese: lang.startsWith("zh") };
}

function isoDateDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

function toEpochSeconds(dateValue: string, endOfDay = false): number {
  const suffix = endOfDay ? "T23:59:59Z" : "T00:00:00Z";
  const parsed = Date.parse(dateValue.includes("T") ? dateValue : dateValue + suffix);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1_000) : Math.floor(Date.now() / 1_000);
}

function useEquityScope(revision: number, fixedAccount?: QuantAccount) {
  const [accountId, setAccountId] = useState("");
  const [instrumentId, setInstrumentId] = useState("");
  const accountsQuery = useQuantQuery<{ market_type?: string; accounts: QuantAccount[] }>(
    fixedAccount ? null : "/api/quant/accounts?market_type=US_EQUITY", revision, ACCOUNTS,
  );
  const catalogQuery = useQuantQuery<QuantInstrumentCatalog>(
    "/api/quant/market/instruments?market_type=US_EQUITY", revision, INSTRUMENTS,
  );
  const accounts = fixedAccount ? [fixedAccount] : accountsQuery?.data?.accounts ?? [];
  const instruments = catalogQuery?.data?.instruments ?? [];
  const researchPool = catalogQuery?.data?.research_pool;
  const account = accounts.find((item) => String(item.id) === accountId) ?? accounts[0];
  const defaultInstrument = instruments.find((item) => item.instrument_type !== "EQUITY_REFERENCE" && item.research_eligible === true && Boolean(item.baseline))
    ?? instruments.find((item) => item.instrument_type !== "EQUITY_REFERENCE" && Boolean(item.baseline))
    ?? instruments.find((item) => item.instrument_type !== "EQUITY_REFERENCE")
    ?? instruments[0];
  const instrument = instruments.find((item) => item.instrument_id === instrumentId) ?? defaultInstrument;
  return {
    accountsQuery, catalogQuery, accounts, instruments, researchPool, account, instrument,
    setAccountId, setInstrumentId, fixedAccount,
  };
}

function EquityScopeBar({ scope, onRefresh }: {
  scope: ReturnType<typeof useEquityScope>;
  onRefresh: () => void;
}) {
  const { tr } = useTr();
  return <div className="flex flex-wrap items-end gap-3">
    {!scope.fixedAccount && <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">
      {t("quant.account")}
      <select className={CONTROL} value={scope.account?.id ?? ""} disabled={!scope.account}
        onChange={(event) => scope.setAccountId(event.target.value)}>
        {!scope.account && <option value="">—</option>}
        {scope.accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>}
    <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">
      {t("quant.symbol")}
      <select className={CONTROL} value={scope.instrument?.instrument_id ?? ""} disabled={!scope.instrument}
        onChange={(event) => scope.setInstrumentId(event.target.value)}>
        {!scope.instrument && <option value="">—</option>}
        {scope.instruments.map((item) => <option key={item.instrument_id} value={item.instrument_id} translate="no">
          {item.venue_symbol} · {item.venue} · {item.instrument_type}{item.research_eligible ? " ★" : ""}
        </option>)}
      </select>
    </label>
    <button type="button" onClick={onRefresh} className={`${CONTROL} inline-flex items-center gap-2 hover:bg-raised`}>
      <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
    </button>
    {scope.researchPool && <span className="rounded-md border border-hairline bg-card px-2.5 py-2 text-xs text-ink-secondary tabular-nums">
      {tr("Research Pool", "动态研究池", "動態研究池")}: <strong className="text-ink">{scope.researchPool.baselines.length}</strong>
    </span>}
  </div>;
}

export function FrozenRosterPanel({ accountId, instruments, researchPool, revision, rosterId, onSelect }: {
  accountId?: number;
  instruments: QuantInstrumentCatalog["instruments"];
  researchPool?: QuantInstrumentCatalog["research_pool"];
  revision: number;
  rosterId: string;
  onSelect: (id: string) => void;
}) {
  const { tr, fmtTime } = useTr();
  const [offset, setOffset] = useState(0);
  const [localRev, refresh] = useState(0);
  const [selectedMembers, setSelectedMembers] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pageSize = 20;

  const rostersQuery = useQuantQuery<EquityRosterPage>(
    accountId ? `/api/quant/factors/equity/rosters?account_id=${accountId}&offset=${offset}&limit=${pageSize}` : null,
    revision + localRev, ITEMS,
  );
  const items = rostersQuery?.data?.items ?? [];
  const candidates = dedupeBaselineInstruments(instruments);

  function toggleMember(id: string) {
    setSelectedMembers((prev) => prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id].slice(0, 24));
  }

  async function freezeRoster() {
    if (!accountId || selectedMembers.length < 3) return;
    setBusy(true); setError("");
    try {
      const created = await api<EquityRosterItem>("/api/quant/factors/equity/roster", {
        method: "POST",
        body: JSON.stringify({ account_id: accountId, request_id: crypto.randomUUID(), member_ids: selectedMembers }),
      });
      onSelect(created.roster_id);
      setOffset(0);
      refresh((n) => n + 1);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  return <details className={SECTION}>
    <summary className="cursor-pointer font-semibold text-ink">
      {tr("Research Universe", "研究品种名单", "研究品種名單")}
      {rosterId && <span className="ms-2 text-xs font-normal text-ink-secondary" translate="no">· {rosterId.slice(0, 8)}</span>}
    </summary>
    <div className="space-y-3 pt-2 text-xs">
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex min-w-0 flex-col gap-1 text-ink-secondary">
          {tr("Selected Roster (optional)", "已选冻结名单（可选）", "已選凍結名單（可選）")}
          <select className={CONTROL} value={rosterId} onChange={(event) => onSelect(event.target.value)} disabled={!accountId}>
            <option value="">—</option>
            {items.map((item) => {
              const versioned = item.members.length > 0 && item.members.every((m) => m.version != null);
              return <option key={item.roster_id} value={item.roster_id} translate="no">
                {item.roster_id.slice(0, 8)} · {item.members.length} {versioned ? `· v${item.members[0]?.version}` : "· legacy (rebuild)"} · {fmtTime(item.created_at)}
              </option>;
            })}
          </select>
        </label>
        <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={offset === 0}
          onClick={() => setOffset(Math.max(0, offset - pageSize))}>{t("strategy.previous")}</button>
        <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={!rostersQuery?.data?.has_more}
          onClick={() => setOffset(offset + pageSize)}>{t("strategy.next")}</button>
      </div>
      {(rostersQuery?.error || error) && <p role="alert" className="text-danger">{error || rostersQuery?.error}</p>}
      <div className="space-y-2 border-t border-hairline pt-2">
        <p className="text-ink-secondary">
          {tr("Select 3–24 distinct-underlying products with canonical baselines to freeze a roster (legacy rosters must be rebuilt for new runs):",
            "选择 3–24 个已绑定基准且底层互异的品种冻结名单（旧名单须重建）：",
            "選擇 3–24 個已綁定基準且底層互異的品種凍結名單（舊名單須重建）：")} ({selectedMembers.length}/24)
        </p>
        {candidates.length ? <div className="flex flex-wrap gap-2">
          {candidates.map((item) => {
            const baselineId = item.baseline!.instrument_id;
            return <label key={baselineId} className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-hairline px-2 py-1 hover:bg-raised">
              <input type="checkbox" checked={selectedMembers.includes(baselineId)} onChange={() => toggleMember(baselineId)} />
              <span translate="no">{underlyingShort(item.underlying_id, item.venue_symbol)} · {item.baseline!.venue}:{item.baseline!.venue_symbol} (v{item.baseline!.version}){item.research_eligible ? " ★" : ""}</span>
            </label>;
          })}
        </div> : <p className="text-ink-secondary">{t("quant.usEquity.noInstruments")}</p>}
        <div className="flex flex-wrap gap-2">
          {researchPool && researchPool.baselines.length >= 3 && <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={busy}
            onClick={() => setSelectedMembers(researchPool.baselines.map((b) => b.instrument_id).slice(0, 24))}>
            {tr("Select Research Pool Baselines", "一键勾选研究池基准", "一鍵勾選研究池基準")} ({Math.min(researchPool.baselines.length, 24)})
          </button>}
          <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={busy || !accountId || selectedMembers.length < 3}
            onClick={() => void freezeRoster()}>
            {tr("Freeze Baseline Roster", "冻结单基准名单", "凍結單基準名單")}
          </button>
        </div>
      </div>
    </div>
  </details>;
}

export function UsEquityFactorWorkspace() {
  const { tr, fmtTime, chinese } = useTr();
  const [revision, refresh] = useState(0);
  const scope = useEquityScope(revision);
  const catalogQuery = useQuantQuery<{ market_type: string; periods: string[]; items: EquityFactorItem[] }>(
    "/api/quant/factors/equity/catalog", revision, ITEMS,
  );
  const [selectedNames, setSelectedNames] = useState<string[]>([]);
  const [startDate, setStartDate] = useState(() => isoDateDaysAgo(3));
  const [endDate, setEndDate] = useState(() => isoDateDaysAgo(0));
  const [rosterId, setRosterId] = useState("");
  const [referenceId, setReferenceId] = useState("");
  const [benchmarkId, setBenchmarkId] = useState("");
  const [cryptoSource, setCryptoSource] = useState<"" | QuantSource>("");
  const [cryptoSymbol, setCryptoSymbol] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [evidence, setEvidence] = useState<Record<string, unknown> | null>(null);

  const factors = catalogQuery?.data?.items ?? [];
  const activeNames = selectedNames.length ? selectedNames : factors.slice(0, 4).map((item) => item.name);

  function toggleFactor(name: string) {
    setSelectedNames((prev) => {
      const base = prev.length ? prev : activeNames;
      return base.includes(name) ? base.filter((item) => item !== name) : [...base, name].slice(0, 20);
    });
  }

  async function loadEvidence(event: FormEvent) {
    event.preventDefault();
    if (!scope.account || !scope.instrument || !activeNames.length) return;
    setBusy(true);
    setError("");
    try {
      const body: Record<string, unknown> = {
        account_id: scope.account.id,
        instrument_id: scope.instrument.instrument_id,
        start: toEpochSeconds(startDate, false),
        end: toEpochSeconds(endDate, true),
        names: activeNames,
      };
      if (rosterId) body.roster_id = rosterId;
      if (referenceId) body.reference_instrument_id = referenceId;
      if (benchmarkId) body.benchmark_instrument_id = benchmarkId;
      if (cryptoSource && cryptoSymbol.trim()) {
        body.crypto_reference_source = cryptoSource;
        body.crypto_reference_symbol = cryptoSymbol.trim().toUpperCase();
      }
      setEvidence(await api<Record<string, unknown>>("/api/quant/factors/equity/evidence", {
        method: "POST", body: JSON.stringify(body), timeoutMs: 40_000,
      }));
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  const seriesList: FactorEvidenceSeries[] = evidence && Array.isArray(evidence.series)
    ? evidence.series as FactorEvidenceSeries[]
    : [];
  const evidenceBaseline = (evidence?.baseline ?? null) as QuantEquityBaseline | null;
  const evidenceBenchmark = (evidence?.benchmark_baseline ?? null) as QuantEquityBaseline | null;

  return <section className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="text-lg font-semibold text-ink">{t("factor.title")}</h2>
      <span className="rounded-md border border-hairline bg-raised px-2 py-0.5 text-xs font-medium text-ink" translate="no">US_EQUITY</span>
      <span className="text-xs text-ink-secondary">{factors.length} {tr("registered equity factors", "项已注册美股因子", "項已註冊美股因子")}</span>
    </div>
    <EquityScopeBar scope={scope} onRefresh={() => refresh((n) => n + 1)} />
    <FrozenRosterPanel accountId={scope.account?.id} instruments={scope.instruments} researchPool={scope.researchPool} revision={revision} rosterId={rosterId} onSelect={setRosterId} />
    {(scope.accountsQuery?.error || scope.catalogQuery?.error || catalogQuery?.error || error) && (
      <p role="alert" className="rounded-lg border border-danger/30 bg-card px-3 py-2 text-sm text-danger">
        {error || catalogQuery?.error || scope.accountsQuery?.error || scope.catalogQuery?.error}
      </p>
    )}
    <section className={SECTION}>
      <h3 className="font-semibold text-ink">{tr("Equity Factor Catalog", "美股因子目录", "美股因子目錄")}</h3>
      {!catalogQuery && <p role="status" className="text-sm text-ink-secondary">{t("factor.loading")}</p>}
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {factors.map((item) => {
          const checked = activeNames.includes(item.name);
          return <label key={item.name} className="flex cursor-pointer items-start gap-2 rounded-lg border border-hairline p-2.5 text-xs hover:bg-raised">
            <input type="checkbox" checked={checked} onChange={() => toggleFactor(item.name)} className="mt-0.5" />
            <span className="min-w-0">
              <strong className="block break-all text-ink" translate="no">{item.name}</strong>
              <span className="text-ink-secondary">{(chinese ? item.display_name_zh : item.display_name) || item.display_name || item.category || "—"}</span>
              {item.source && <span className="block text-[11px] text-ink-secondary" translate="no">{item.category ?? "factor"} · {item.source}</span>}
            </span>
          </label>;
        })}
      </div>
    </section>
    <form onSubmit={(event) => void loadEvidence(event)} className={SECTION}>
      <h3 className="font-semibold text-ink">{tr("Point-in-time Factor Evidence", "点时因子证据计算", "點時因子證據計算")}</h3>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Start (UTC)", "起始日期 (UTC)", "起始日期 (UTC)")}
          <input type="date" className={CONTROL} value={startDate} onChange={(event) => setStartDate(event.target.value)} required />
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("End (UTC)", "结束日期 (UTC)", "結束日期 (UTC)")}
          <input type="date" className={CONTROL} value={endDate} onChange={(event) => setEndDate(event.target.value)} required />
        </label>
        <TopicReferenceFields instruments={scope.instruments} current={scope.instrument}
          referenceId={referenceId} benchmarkId={benchmarkId} cryptoSource={cryptoSource} cryptoSymbol={cryptoSymbol}
          onReference={setReferenceId} onBenchmark={setBenchmarkId} onCryptoSource={setCryptoSource} onCryptoSymbol={setCryptoSymbol} />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className={`${CONTROL} hover:bg-raised`} disabled={busy || !scope.account || !scope.instrument || !activeNames.length}>
          {busy ? t("factor.loading") : tr("Query Factor Evidence", "查询点时因子证据", "查詢點時因子證據")}
        </button>
        {!scope.account && <span className="text-xs text-ink-secondary">{tr("Create a US_EQUITY account in Portfolio first.", "请先在投资组合页创建 US_EQUITY 影子账户。", "請先在投資組合頁建立 US_EQUITY 影子帳戶。")}</span>}
      </div>
      {evidence && <p className="text-xs text-ink-secondary" translate="no">
        baseline: {evidenceBaseline ? `${evidenceBaseline.venue}:${evidenceBaseline.venue_symbol} (v${evidenceBaseline.version})` : "unavailable"}
        {evidenceBenchmark ? ` · benchmark_baseline: ${evidenceBenchmark.venue}:${evidenceBenchmark.venue_symbol} (v${evidenceBenchmark.version})` : ""}
      </p>}
      {seriesList.length > 0 && <div className="overflow-x-auto">
        <table className="w-full text-sm tabular-nums">
          <thead className="border-y border-hairline text-ink-secondary"><tr>
            <th className="p-2 text-start">{tr("Factor", "因子", "因子")}</th>
            <th className="p-2 text-start">{tr("Points", "样本数", "樣本數")}</th>
            <th className="p-2 text-start">{tr("Valid", "有效点", "有效點")}</th>
            <th className="p-2 text-start">{tr("Latest Value", "最新值", "最新值")}</th>
            <th className="p-2 text-start">{tr("Available At", "首次可见时间", "首次可見時間")}</th>
            <th className="p-2 text-start">{tr("State / Reference", "状态 / 来源", "狀態 / 來源")}</th>
          </tr></thead>
          <tbody className="divide-y divide-hairline">
            {seriesList.map((entry) => {
              const list = Array.isArray(entry.items) ? entry.items : [];
              const valid = list.filter((p) => typeof p.value === "number" && Number.isFinite(p.value));
              const latest = valid.at(-1) ?? list.at(-1);
              return <tr key={entry.name}>
                <td className="p-2 font-medium" translate="no">{entry.name}</td>
                <td className="p-2">{list.length}</td>
                <td className="p-2">{valid.length}</td>
                <td className="p-2">{latest?.value != null ? latest.value.toFixed(6) : "—"}</td>
                <td className="p-2">{fmtTime(latest?.available_at ?? latest?.timestamp ?? latest?.ts)}</td>
                <td className="p-2 text-xs text-ink-secondary" translate="no">
                  {entry.status ?? (valid.length ? "available" : "unavailable")}
                  {entry.reason && entry.status !== "available" ? ` · ${entry.reason}` : ""}
                  {entry.reference_kind ? ` · ${entry.reference_kind}` : ""}
                  {latest?.baseline_version != null ? ` · v${latest.baseline_version}` : ""}
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>}
      {evidence && <details className="text-xs">
        <summary className="cursor-pointer text-ink-secondary">{t("strategy.evidence")}</summary>
        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline p-2">{JSON.stringify(evidence, displayRiskField, 2)}</pre>
      </details>}
    </form>
  </section>;
}

function researchObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function researchState(value: unknown, chinese: boolean): string {
  const states: Record<string, string> = { REQUESTED: "等待执行", RUNNING: "研究中", COMPLETED: "已完成",
    FAILED: "失败", CANCELLED: "已停止", REPLAYED: "已完成回测", UNAVAILABLE: "数据暂不可用",
    SUPPORTED: "证据支持", REJECTED: "未通过", PASSED: "验证通过", DRAFT: "待验证" };
  return value == null ? "—" : chinese ? states[String(value)] ?? "待核验" : String(value);
}

function researchError(value: string, chinese: boolean) {
  if (!chinese) return value;
  const messages: Record<string, string> = {
    LAB_CONFIGURATION_REQUIRED: "请先在系统设置保存研究配置并启用研究。",
    RESEARCH_COST_CONFIGURATION_REQUIRED: "请先在系统设置保存研究手续费与滑点，之后自动复用。",
    EQUITY_RESEARCH_POOL_EMPTY: "当前没有符合研究条件的实时品种。",
    EQUITY_RESEARCH_DATA_UNAVAILABLE: "历史行情尚不足，请检查数据采集。",
    QUANT_PROFESSIONAL_FAILED: "研究智能体调用失败，请检查模型运行状态。",
    FACTOR_EVIDENCE_UNAVAILABLE: "所需因子数据尚不完整。",
    EQUITY_LIVE_OOS_REQUIRED: "还没有独立留出窗口",
    EQUITY_LIVE_OOS_PENDING: "独立留出尚未到期",
    EQUITY_LIVE_OOS_RUN_REQUIRED: "留出窗口已到期，等待回放",
    EQUITY_LIVE_OOS_NOT_QUALIFIED: "留出证据不足",
    EQUITY_LIVE_OOS_PERFORMANCE_INSUFFICIENT: "留出成交笔数或扣费收益未达标",
    EQUITY_LIVE_OOS_BINDING_MISMATCH: "留出与冻结版本不一致",
    EQUITY_LIVE_ACCOUNT_REQUIRED: "账户未满足实盘条件",
    REVIEW_VALIDATION_REQUIRED: "策略尚未通过研究验证",
    CONFIGURED_REPLAY_GATE_FAILED: "配置窗口回放未达标",
    EQUITY_REPLAY_EVIDENCE_UNAVAILABLE: "缺少有效的回放依据",
    RESEARCH_WINDOW_EVIDENCE_REQUIRED: "等待研究窗口的真实数据。",
    EQUITY_RESEARCH_OVERLAPS_RESERVED_HOLDOUT: "研究时间与已保留的样本外窗口重叠。",
  };
  return Object.entries(messages).find(([key]) => value.includes(key))?.[1] ?? formatQuantState(value);
}

function EquityResearchReport({ data }: { data: Record<string, unknown> }) {
  const { tr, fmtTime, chinese } = useTr();
  const request = researchObject(data.request);
  const result = researchObject(data.result);
  const report = researchObject(result.report);
  const gate = researchObject(report.train_gate);
  const segments = researchObject(report.segments);
  const segment = researchObject(segments.rolling_replay ?? segments.oos);
  const mathEvidence = data.math_evidence as QuantStrategyResearchDetail["math_evidence"];
  const metrics = researchObject(segment.metrics);
  const strategy = researchObject(researchObject(report.strategy).definition);
  const receipt = researchObject(result.professional_receipt);
  const experiment = researchObject(report.experiment);
  const source = researchObject(experiment.source_execution ?? receipt.source_repair_receipt ?? receipt.source_generation_receipt);
  const execution = researchObject(source.execution_plan);
  const selection = researchObject(execution.selection);
  const capability = researchObject(result.capability_execution);

  const factors = Array.isArray(request.names) ? request.names.filter(name => typeof name === "string").join("、") : "—";
  const details: Array<[string, unknown]> = [
    [tr("Instrument", "研究标的"), request.symbol ?? request.instrument_id],
    [tr("Research topic", "研究课题"), topicName(request.topic_key, chinese)],
    [tr("Research method", "研究方法"), request.research_mode],
    [tr("Start", "开始时间"), fmtTime(request.start as number | undefined)],
    [tr("End", "结束时间"), fmtTime(request.end as number | undefined)],
    [tr("Strategy", "候选策略"), strategy.name ?? researchObject(request.strategy).name],
    [tr("Fee rate", "手续费率"), typeof request.fee_rate === "number" ? (request.fee_rate * 100).toLocaleString(undefined, {maximumFractionDigits: 6}) + "%" : null],
    [tr("Slippage", "滑点率"), typeof request.slippage === "number" ? (request.slippage * 100).toLocaleString(undefined, {maximumFractionDigits: 6}) + "%" : null],
    [tr("Model", "实际研究模型"), receipt.actual_model],
    [tr("Execution level", "执行级别"), experiment.execution_level ?? capability.execution_level ?? execution.level],
    [tr("CLI engine", "实际 CLI 引擎"), execution.engine],
    [tr("CLI model", "CLI 执行模型"), source.actual_model ?? source.selected_model],
    [tr("CLI reasoning", "CLI 思考强度"), selection.variant ?? selection.effort],
    [tr("Charged tokens", "计入研究预算 Token"), receipt.charged_tokens],
    [tr("Usage accounting", "用量依据"), source.usage_accounting],
    [tr("Source version", "复用来源版本"), experiment.source_experiment_id ?? capability.source_experiment_id],

    [tr("Evaluation", "回测结论"), researchState(report.state, chinese)],
    [tr("Training verdict", "训练结论"), gate.state ? researchState(gate.state, chinese) : null],
  ];
  const metricLabels: Record<string, string> = { total_return_pct: "总收益率", total_return_percent: "总收益率",
    net_return_pct: "净收益率", net_return_percent: "净收益率", final_net_return_percent: "最终净收益率",
    win_rate: "胜率", win_rate_pct: "胜率", max_drawdown_pct: "最大回撤", max_drawdown_percent: "最大回撤",
    total_trades: "交易次数", trade_count: "交易次数", sharpe_ratio: "夏普比率", profit_factor: "盈亏比" };
  const shown = Object.entries(metrics).filter(([key, value]) => key in metricLabels && typeof value === "number");
  return <div className="space-y-3">
    <dl className="grid grid-cols-2 gap-2 text-xs md:grid-cols-3">
      {details.filter(([, value]) => value != null && value !== "").map(([label, value]) => <div className="rounded-md border border-hairline p-2" key={String(label)}>
        <dt className="text-ink-secondary">{label}</dt><dd className="mt-1 break-words text-ink">{typeof value === "string" || typeof value === "number" ? value : "—"}</dd>
      </div>)}
    </dl>
    <div className="rounded-md border border-hairline p-2 text-xs"><span className="text-ink-secondary">{tr("Factors", "实际研究因子")}：</span>{factors}</div>
    {shown.length > 0 && <dl className="grid grid-cols-2 gap-2 md:grid-cols-4">{shown.map(([key, value]) => <div key={key} className="rounded-md border border-hairline p-2 text-xs"><dt className="text-ink-secondary">{chinese ? metricLabels[key] : key}</dt><dd className="mt-1 font-semibold tabular-nums">{Number(value).toLocaleString(undefined, {maximumFractionDigits: 4})}</dd></div>)}</dl>}
    {mathEvidence && <ResearchEvidence evidence={mathEvidence} />}
    {typeof request.research_goal === "string" && <p className="text-sm">{request.research_goal}</p>}
    {Boolean(data.error_code || report.reason) && <p role="alert" className="text-sm text-danger">{researchError(String(data.error_code ?? report.reason), chinese)}
      {data.error_code && chinese ? <small className="block break-all text-ink-secondary" translate="no">{String(data.error_code)}</small> : null}</p>}
    <ResearchNextAction code={String(data.error_code??"")} hint={String(data.next_action??"")}/>
  </div>;
}

export function UsEquityStrategyWorkspace({ section, fixedAccount, initialJobId, outerRevision = 0 }: { fixedAccount?: QuantAccount; initialJobId?: string; outerRevision?: number; section?: "autonomous" | "python" | "candidates" | "backtest" | "approval" | "pool" | "history" } = {}) {
  const { tr, fmtTime, chinese } = useTr();
  const [localRevision, refresh] = useState(0);
  const revision = localRevision + outerRevision;
  const scope = useEquityScope(revision, fixedAccount);
  const [topicKey, setTopicKey] = useState<TopicKey>("ES01");
  const [researchMode, setResearchMode] = useState<"AI_DSL" | "AI_PYTHON">(section === "python" ? "AI_PYTHON" : "AI_DSL");
  const [rosterId, setRosterId] = useState("");
  const [referenceId, setReferenceId] = useState("");
  const [benchmarkId, setBenchmarkId] = useState("");
  const [cryptoSource, setCryptoSource] = useState<"" | QuantSource>("");
  const [cryptoSymbol, setCryptoSymbol] = useState("");
  const [startDate, setStartDate] = useState(() => isoDateDaysAgo(5));
  const [endDate, setEndDate] = useState(() => isoDateDaysAgo(0));
  const [factorNames, setFactorNames] = useState("BASIS_PCT,SESSION_REGULAR");

  const study = !section || section === "python";
  const needsHistory = study || section === "history" || section === "autonomous";
  const needsVersions = !section || section === "candidates" || section === "backtest" || section === "approval" || section === "pool";
  const review = !section || section === "approval";
  const holdout = !section || section === "backtest";
  const sharedCosts = useQuantQuery<{ groups: { resources: { research_fee_rate: number | null; research_slippage: number | null } } }>(
    study && scope.account ? `/api/quant/strategy/research-configuration?account_id=${scope.account.id}&market_type=US_EQUITY` : null,
    revision, NO_LISTS);
  const costs = sharedCosts?.data?.groups.resources;
  const costsReady = costs?.research_fee_rate != null && costs?.research_slippage != null;
  const [goal, setGoal] = useState("");
  const nav = useResearchPage(initialJobId);
  const {id:jobId,select:setJobId}=nav;
  const {id:selectedVersionId,select:setSelectedVersionId,pager:versionsPager} = useRecordPage("version");
  const [reviewId, setReviewId] = useState("");
  const [holdoutStart, setHoldoutStart] = useState(() => isoDateDaysAgo(-1));
  const [holdoutEnd, setHoldoutEnd] = useState(() => isoDateDaysAgo(-6));
  const [holdoutId, setHoldoutId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const topicsPath = (study || section === "pool") && scope.account
    ? "/api/quant/strategy/research-topics?" + new URLSearchParams({
      account_id: String(scope.account.id), market_type: "US_EQUITY",
      ...(scope.instrument ? { instrument_id: scope.instrument.instrument_id } : {}),
    })
    : null;
  const topicsQuery = useQuantQuery<{ topics: EquityTopic[]; baseline?: QuantEquityBaseline | null }>(topicsPath, revision, TOPICS);
  const versionsPath = needsVersions && scope.account
    ? "/api/quant/strategy/equity-versions?" + new URLSearchParams({
      account_id: String(scope.account.id),
      ...(scope.instrument ? { instrument_id: scope.instrument.instrument_id } : {}),
      offset: String(versionsPager.page * versionsPager.pageSize), limit: String(versionsPager.pageSize),
    })
    : null;
  const versionsQuery = useQuantQuery<{ items: EquityVersionItem[]; total?: number }>(versionsPath, revision, ITEMS);
  const versions = versionsQuery?.data?.items ?? [];
  const selectedQuery=useQuantQuery<{items:EquityVersionItem[]}>(needsVersions && selectedVersionId && scope.account ?
    "/api/quant/strategy/equity-versions?account_id="+scope.account.id+"&version_id="+encodeURIComponent(selectedVersionId):null,revision,ITEMS);
  const activeVersion = selectedVersionId ? selectedQuery?.data?.items[0] : versions[0];
  const readinessPath = section !== "candidates" && scope.account && activeVersion
    ? "/api/quant/strategy/equity-review-readiness?" + new URLSearchParams({
      account_id: String(scope.account.id), strategy_version_id: activeVersion.id,
    })
    : null;
  const readinessQuery = useQuantQuery<EquityReadiness>(readinessPath, revision, NO_LISTS);
  const accountPath = needsHistory && scope.account ? new URLSearchParams({ account_id: String(scope.account.id) }) : null;
  const jobs = useQuantQuery<ResearchPage>(
    accountPath ? "/api/quant/strategy/equity-research?" + accountPath + "&" + nav.query : null, revision, ITEMS,
  );
  const currentJob = useQuantQuery<ResearchPage>(section==="autonomous" && accountPath ?
    "/api/quant/strategy/equity-research?"+accountPath+"&state=active&limit=1":null,revision,ITEMS,15_000);
  const activeJob = jobId ? jobs?.data?.items.find((job) => job.id === jobId) : jobs?.data?.items[0];
  const activeJobId = jobId || activeJob?.id;
  const validReviewId = UUID_RE.test(reviewId) ? reviewId : "";
  const jobQuery = useQuantQuery<Record<string, unknown>>(
    accountPath && activeJobId
      ? "/api/quant/strategy/equity-research?" + accountPath + "&job_id=" + encodeURIComponent(activeJobId)
      : null,
    revision, NO_LISTS, 10_000,
  );
  const holdoutQuery = useQuantQuery<{ items: Array<{ id: string; start: number; end: number; state: string; can_run: boolean; can_retry: boolean }> }>(
    holdout && scope.account && activeVersion
      ? "/api/quant/strategy/equity-holdout?account_id=" + scope.account.id + "&strategy_version_id=" + activeVersion.id
      : null,
    revision, ITEMS, 10_000,
  );
  const windows = holdoutQuery?.data?.items ?? [];
  const activeHoldout = windows.find((item) => item.id === holdoutId) ?? windows[0];
  const discussionQuery = useQuantQuery<Record<string, unknown>>(
    scope.account && validReviewId
      ? "/api/quant/strategy/review-discussion?" + new URLSearchParams({
        account_id: String(scope.account.id), review_id: validReviewId, market_type: "US_EQUITY",
      })
      : null,
    revision, NO_LISTS,
  );

  async function submitResearch(event: FormEvent) {
    event.preventDefault();
    if (!scope.account || !scope.instrument || !costsReady || !costs) return;
    const names = factorNames.split(/[\s,，]+/).map((item) => item.trim()).filter(Boolean).slice(0, 12);
    if (!names.length) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const reply = await api<{ job_id?: string; id?: string; state?: string }>("/api/quant/strategy/equity-research", {
        method: "POST",
        body: JSON.stringify({
          request_id: crypto.randomUUID(),
          request: {
            account_id: scope.account.id,
            instrument_id: scope.instrument.instrument_id,
            start: toEpochSeconds(startDate, false),
            end: Math.min(toEpochSeconds(endDate) + 86400, Math.floor(Date.now() / 60000) * 60),
            topic_key: topicKey,
            names,
            fee_rate: costs.research_fee_rate,
            slippage: costs.research_slippage,
            cost_source: "saved_account_research_costs",
            research_goal: goal.trim() || topicsQuery?.data?.topics.find(topic => topic.key === topicKey)?.objective || topicName(topicKey, chinese),
            research_mode: researchMode,
            ...(rosterId ? { roster_id: rosterId } : {}),
            ...(referenceId ? { reference_instrument_id: referenceId } : {}),
            ...(benchmarkId ? { benchmark_instrument_id: benchmarkId } : {}),
            ...(cryptoSource && cryptoSymbol.trim() ? {
              crypto_reference_source: cryptoSource,
              crypto_reference_symbol: cryptoSymbol.trim().toUpperCase(),
            } : {}),
          },
        }),
        timeoutMs: 40_000,
      });
      const id = reply.job_id ?? reply.id ?? "";
      if (id) setJobId(id);
      setNotice(tr("Research submitted", "研究任务已提交", "研究任務已提交"));
      refresh((n) => n + 1);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  async function submitReview(formal = false) {
    if (!scope.account || !activeVersion) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const reply = await api<{ review_id?: string; id?: string; state?: string; gate_blockers?: string[] }>("/api/quant/strategy/review", {
        method: "POST",
        body: JSON.stringify({
          account_id: scope.account.id,
          strategy_version_id: activeVersion.id,
          market_type: "US_EQUITY",
          formal,
        }),
      });
      if (reply.review_id || reply.id) setReviewId(reply.review_id ?? reply.id ?? "");
      setNotice(reply.gate_blockers?.length
        ? `${tr("Approval blocked", "审批阻断", "審批阻斷")}: ${reply.gate_blockers.join(", ")}`
        : `${formal
          ? tr("Formal admission review submitted (real execution guarded)", "正式准入评审已提交（实盘受门禁保护）", "正式准入評審已提交（實盤受門禁保護）")
          : tr("Strategy approval submitted", "策略审批已提交", "策略審批已提交")}: ${reply.state ?? "OK"}`);
      refresh((n) => n + 1);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  async function reserveHoldout(event: FormEvent) {
    event.preventDefault();
    if (!scope.account || !activeVersion) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const reply = await api<{ holdout_id?: string; id?: string; state?: string }>("/api/quant/strategy/equity-holdout", {
        method: "POST",
        body: JSON.stringify({
          account_id: scope.account.id,
          strategy_version_id: activeVersion.id,
          request_id: crypto.randomUUID(),
          start: toEpochSeconds(holdoutStart, false),
          end: toEpochSeconds(holdoutEnd) + 86400,
        }),
      });
      const id = reply.holdout_id ?? reply.id ?? "";
      if (id) setHoldoutId(id);
      setNotice(tr("Future OOS holdout reserved", "未来留出窗口已预约", "未來留出視窗已預約"));
      refresh((n) => n + 1);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  async function runHoldout() {
    if (!scope.account || !activeHoldout || !(activeHoldout.can_run || activeHoldout.can_retry)) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const reply = await api<{ state?: string; job_id?: string }>("/api/quant/strategy/equity-holdout/run", {
        method: "POST",
        body: JSON.stringify({
          account_id: scope.account.id,
          holdout_id: activeHoldout.id,
          retry: activeHoldout.can_retry,
        }),
      });
      if (reply.job_id) setJobId(reply.job_id);
      setNotice(tr("Holdout replay requested", "已请求留出回放", "已請求留出回放"));
      refresh((n) => n + 1);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  const runningJob = currentJob?.data?.items[0];
  async function changeAutonomous(cancel = false) {
    if (!scope.account || busy || (cancel && !runningJob)) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const reply = await api<{ job_id?: string; state?: string; reason?: string }>(
        cancel ? "/api/quant/strategy/research-cancel" : "/api/quant/strategy/equity-research", {
        method: "POST", timeoutMs: 40_000,
        body: JSON.stringify(cancel && runningJob
          ? { account_id: scope.account.id, job_id: runningJob.id }
          : { account_id: scope.account.id, request_id: crypto.randomUUID() }),
      });
      if (reply.state === "UNAVAILABLE") setError(researchError(reply.reason ?? "", chinese));
      else {
        if (reply.job_id) setJobId(reply.job_id);
        setNotice(cancel ? tr("Stop requested", "已请求停止本轮研究") : tr("Research queued", "已提交自主研究"));
      }
      refresh(n => n + 1);
    } catch (failure) {
      setError(researchError(failure instanceof ApiError ? failure.message : t("quant.unavailable"), chinese));
    } finally { setBusy(false); }
  }

  if (section === "autonomous" || section === "history") return <div className="space-y-3">
    <section className={SECTION}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">{section === "history" ? tr("Research History", "研究记录") : tr("Autonomous Research", "AI 自主研究")}</h3>
        <button type="button" className={CONTROL} onClick={() => refresh(n => n+1)} aria-label={t("quant.refresh")}><RotateCw size={14}/></button>
      </div>
      {section === "autonomous" && <>
        <p className="text-sm text-ink-secondary">{tr("The researcher selects eligible products and topics, reuses saved costs and prepares its own research request.", "系统自动选择可研究品种、课题、因子及窗口，复用已保存的研究成本配置。")}</p>
        <div className="rounded-lg border border-hairline p-3 text-sm">{tr("Current task", "当前任务")}：{researchState(runningJob?.state ?? activeJob?.state, chinese)}</div>
        <div className="flex gap-2">
          <button type="button" className="qx-pill-active min-h-9 rounded-lg border px-3 text-sm" disabled={busy || !scope.account || !!runningJob} onClick={() => void changeAutonomous()}>{tr("Start research", "开始研究")}</button>
          <button type="button" className={CONTROL} disabled={busy || !runningJob} onClick={() => void changeAutonomous(true)}>{tr("Stop current run", "停止本轮")}</button>
        </div>
        <a className="text-xs text-accent-text hover:underline" href="#quant/settings?market=US_EQUITY">{tr("Research settings", "研究配置 · 系统设置")}</a>
      </>}
      {(error || jobs?.error) && <p role="alert" className="text-sm text-danger">{researchError(error || jobs?.error || "", chinese)}</p>}
      {notice && <p role="status" className="text-sm">{notice}</p>}
    </section>
    <HistoryPane id={jobId} ids={jobs?.data?.items.map(j=>j.id)??[]} onSelect={setJobId}
      list={<ResearchRows data={jobs?.data} nav={nav}/>}>
      <h3 className="font-semibold">{tr("Research report", "研究报告")}</h3>
      {jobQuery?.error && <p role="alert" className="text-danger">{researchError(jobQuery.error, chinese)}</p>}
      {jobQuery?.data ? <EquityResearchReport data={jobQuery.data}/> : <p className="text-sm text-ink-secondary">{tr("Select a research run to view its evidence.", "选择研究记录，查看研究进度、因子及回测结果。")}</p>}
    </HistoryPane>
  </div>;

  const readiness = readinessQuery?.data;
  const replayMetrics = [
    ["trade_count", tr("Trades", "成交笔数")], ["net_return", tr("Net return", "净收益率")],
    ["max_drawdown", tr("Max drawdown", "最大回撤")], ["win_rate", tr("Win rate", "胜率")],
    ["net_pnl", tr("Net P&L", "净损益")], ["fees", tr("Fees", "手续费")],
    ["funding", tr("Funding", "资金费")], ["sharpe", tr("Sharpe", "夏普比率")],
  ].flatMap(([key, label]) => {
    const value = readiness?.metrics?.[key];
    if (typeof value !== "number" || !Number.isFinite(value)) return [];
    const ratio = ["net_return", "max_drawdown", "win_rate"].includes(key);
    const currency = ["net_pnl", "fees", "funding"].includes(key) ? readiness?.math_evidence?.cash_flow?.currency : null;
    const formatted = value.toLocaleString(intlLocale(), {style: ratio ? "percent" : "decimal", maximumFractionDigits: 4});
    return [{key, label, formatted: currency ? formatted + " " + currency : formatted}];
  });
  const topics = topicsQuery?.data?.topics ?? [];
  const showTopics = !section || section === "pool";
  const showResearchForm = study;
  const versionTitle = section === "pool" ? tr("Strategy pool", "策略池") : section === "backtest" ? tr("Backtest and holdout", "回测与独立验证")
    : section === "candidates" ? tr("Candidate strategies", "候选策略") : tr("Strategy review", "策略审批");

  return <div className="space-y-4">
    <div className="qx-card flex flex-wrap items-center justify-between gap-3 p-3.5">
      <EquityScopeBar scope={{ ...scope, setInstrumentId: value => { scope.setInstrumentId(value); versionsPager.onPageChange(0); setReviewId(""); setHoldoutId(""); } }} onRefresh={() => refresh((n) => n + 1)} />
    </div>
    {study && <FrozenRosterPanel accountId={scope.account?.id} instruments={scope.instruments} researchPool={scope.researchPool} revision={revision} rosterId={rosterId} onSelect={setRosterId} />}
    {(error || topicsQuery?.error || versionsQuery?.error || readinessQuery?.error) && (
      <p role="alert" className="rounded-lg border border-danger/30 bg-card px-3 py-2 text-sm text-danger">
        {error || topicsQuery?.error || versionsQuery?.error || readinessQuery?.error}
      </p>
    )}
    {notice && <p role="status" className="rounded-lg border border-hairline bg-card px-3 py-2 text-sm text-ink">{notice}</p>}

    {showTopics && <section className={SECTION}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold text-ink">{tr("Research Topics", "研究方向与数据状态", "研究方向與資料狀態")}</h3>
          {topicsQuery?.data && <span className="text-xs text-ink-secondary" translate="no">
            baseline: {topicsQuery.data.baseline
              ? `${topicsQuery.data.baseline.venue}:${topicsQuery.data.baseline.venue_symbol} (v${topicsQuery.data.baseline.version})`
              : t("quant.usEquity.statusUnavailable")}
          </span>}
        </div>
      {!scope.account ? <p className="text-sm text-ink-secondary">{tr("Select or create a US_EQUITY account first.", "暂无可用的美股研究账户。", "暫無可用的美股研究帳戶。")}</p>
        : topics.length ? <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          {topics.map((topic) => <button key={topic.key} type="button" onClick={() => {
            setTopicKey(topic.key);
            if (topic.default_factors.length) setFactorNames(topic.default_factors.join(", "));
          }} aria-pressed={topicKey === topic.key}
            className="rounded-lg border border-hairline p-3 text-start text-xs hover:bg-raised aria-pressed:border-focus aria-pressed:bg-raised">
            <div className="flex items-center justify-between gap-2">
              <strong>{topicName(topic.key, chinese)}</strong>
              <span className="rounded bg-card px-1.5 py-0.5 text-[11px] text-ink-secondary" translate="no">{topic.status === "unverified" ? tr("Awaiting evidence", "待数据验证") : tr("Unavailable", "暂不可用")}</span>
            </div>
            <p className="mt-1 text-ink">{topic.objective}</p>
            <p className="mt-1 break-words text-ink-secondary" translate="no">{researchError(topic.reason, chinese)}</p>
          </button>)}
        </div> : <p className="text-sm text-ink-secondary">{t("factor.loading")}</p>}
    </section>}

    {showResearchForm && <form onSubmit={(event) => void submitResearch(event)} className={SECTION}>
      <h3 className="font-semibold text-ink">{tr("AI DSL / Python Equity Research", "AI DSL / Python 美股研究任务", "AI DSL / Python 美股研究任務")}</h3>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Topic", "研究课题", "研究課題")}
          <select className={CONTROL} value={topicKey} onChange={(event) => setTopicKey(event.target.value as TopicKey)}>
            {TOPIC_KEYS.map((key) => <option key={key} value={key}>{topicName(key, chinese)}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Research Mode", "研究模式", "研究模式")}
          <select className={CONTROL} value={researchMode} onChange={(event) => setResearchMode(event.target.value as "AI_DSL" | "AI_PYTHON")}>
            <option value="AI_DSL">AI_DSL</option>
            <option value="AI_PYTHON">AI_PYTHON</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Start (UTC)", "起始日期", "起始日期")}
          <input type="date" className={CONTROL} value={startDate} onChange={(event) => setStartDate(event.target.value)} required />
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("End (UTC)", "结束日期", "結束日期")}
          <input type="date" className={CONTROL} value={endDate} onChange={(event) => setEndDate(event.target.value)} required />
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary sm:col-span-2">{tr("Factors (comma-separated, max 12)", "因子列表（逗号分隔，最多 12 个）", "因子列表（逗號分隔，最多 12 個）")}
          <input className={CONTROL} value={factorNames} onChange={(event) => setFactorNames(event.target.value)} required />
        </label>
        <p className="rounded-lg border border-hairline p-2 text-xs text-ink-secondary sm:col-span-2">
          {tr("Shared research costs", "双市场共享研究成本")} · {costsReady
            ? `${tr("Fee", "手续费")} ${Number(costs?.research_fee_rate) * 100}% · ${tr("Slippage", "滑点")} ${Number(costs?.research_slippage) * 100}%`
            : tr("Configure once in System Settings", "请在系统设置统一保存")}
        </p>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary sm:col-span-3">{tr("Research Goal", "研究目标", "研究目標")}
          <input className={CONTROL} value={goal} onChange={(event) => setGoal(event.target.value)} placeholder={tr("Hypothesis & cost-adjusted objective", "研究假设与扣费目标", "研究假設與扣費目標")} />
        </label>
      </div>
      <details className="rounded-lg border border-hairline/70 px-3 py-2 text-xs">
        <summary className="cursor-pointer text-ink-secondary">
          {tr("Optional Research References", "研究参考数据（可选）", "研究參考資料（可選）")}
        </summary>
        <div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <TopicReferenceFields instruments={scope.instruments} current={scope.instrument}
            referenceId={referenceId} benchmarkId={benchmarkId} cryptoSource={cryptoSource} cryptoSymbol={cryptoSymbol}
            onReference={setReferenceId} onBenchmark={setBenchmarkId} onCryptoSource={setCryptoSource} onCryptoSymbol={setCryptoSymbol} />
        </div>
      </details>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className={`${CONTROL} hover:bg-raised`} disabled={busy || !scope.account || !scope.instrument || !costsReady}>
          {tr("Submit Research Task", "提交研究任务", "提交研究任務")}
        </button>
        {activeJob && <label className="flex items-center gap-2 text-xs text-ink-secondary">{tr("Research history", "研究记录", "研究記錄")}
          <select className={CONTROL} value={activeJob.id} onChange={(event) => setJobId(event.target.value)}>
            {jobs?.data?.items.map((job) => <option key={job.id} value={job.id}>
              {job.symbol} · {topicName(job.topic_key, chinese)} · {fmtTime(job.created_at)} · {job.state}
            </option>)}
          </select>
        </label>}
      </div>
      {(jobs?.error || jobQuery?.error) && <p role="alert" className="text-sm text-danger">{jobs?.error || jobQuery?.error}</p>}
      {jobQuery?.data && <EquityResearchReport data={jobQuery.data}/>}
    </form>}

    {section === "python" && scope.account && <section className={SECTION}>
      <h3 className="font-semibold text-ink">{tr("Python Experiments", "Python 实验记录", "Python 實驗記錄")}</h3>
      <PythonLaboratory key={scope.account.id} accountId={scope.account.id} revision={revision} />
    </section>}

    {needsVersions && <section className={SECTION}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold text-ink">{versionTitle}</h3>
        <div className="flex flex-wrap gap-2 text-xs text-ink-secondary tabular-nums">
          <span>{tr("Total", "版本总数", "版本總數")}: <strong className="text-ink">{versionsQuery?.data ? versionsQuery.data.total ?? versions.length : "—"}</strong></span>
          <span>{tr("Approved on page", "本页通过", "本頁通過")}: <strong className="text-ink">{versionsQuery?.data ? versions.filter((v) => v.state === "APPROVED").length : "—"}</strong></span>
          <span>{tr("Drafts on page", "本页草稿", "本頁草稿")}: <strong className="text-ink">{versionsQuery?.data ? versions.filter((v) => v.state === "DRAFT").length : "—"}</strong></span>
        </div>
      </div>
      {versions.length ? <ul className="divide-y divide-hairline text-sm">
        {versions.map((item) => <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
          <button type="button" className={CONTROL} aria-pressed={activeVersion?.id === item.id}
            onClick={() => { setSelectedVersionId(item.id); setReviewId(""); setHoldoutId(""); }}>
            {item.definition?.name ?? item.id.slice(0, 8)} · v{item.version}
          </button>
          <span className="text-xs text-ink-secondary" translate="no">{formatQuantState(item.state)} · {topicName(item.definition?.topic_key, chinese)} · {fmtTime(item.created_at)}</span>
        </li>)}
      </ul> : <p className="text-sm text-ink-secondary">{tr("No US_EQUITY strategy versions for this account yet.", "当前账户暂无美股策略版本。", "目前帳戶暫無美股策略版本。")}</p>}

      {versionsQuery?.data?.total != null && <QuantPagination
        {...versionsPager} total={versionsQuery.data.total}
        onPageChange={i=>{versionsPager.onPageChange(i);setHoldoutId("");setReviewId("");}}
        onPageSizeChange={n=>{versionsPager.onPageSizeChange(n);setHoldoutId("");setReviewId("");}} />}
      {readiness && <div className="space-y-3 rounded-lg border border-hairline p-3 text-sm">
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          <div><dt className="text-xs text-ink-secondary">{t("trading.state")}</dt><dd translate="no">{formatQuantState(readiness.version_state)}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{tr("Approval Scope", "审批范围", "審批範圍")}</dt><dd translate="no">{readiness.approval_scope === "RESEARCH" ? tr("Research", "研究") : tr("Live", "实盘")}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{tr("Execution eligibility", "执行准入", "執行準入")}</dt><dd translate="no">{readiness.live_admission ? formatQuantState(readiness.live_admission.state) : "—"}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{tr("Replay sample", "配置窗口样本", "設定視窗樣本")}</dt><dd>{readiness.replay?.out_of_sample == null ? "—" : readiness.replay.out_of_sample ? tr("Out of sample", "样本外") : tr("Configured replay", "配置回放")}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{tr("Funding Coverage", "资金费覆盖核验", "資金費覆蓋核驗")}</dt><dd>{readiness.replay?.funding_coverage_verified == null ? "—" : readiness.replay.funding_coverage_verified ? tr("Verified", "已核实") : tr("Unverified", "未核实")}</dd></div>
        </dl>
        {replayMetrics.length > 0 && <dl className="grid grid-cols-2 gap-2 border-t border-hairline/60 pt-2 text-xs tabular-nums sm:grid-cols-4">
          {replayMetrics.map(({key, label, formatted}) => <div key={key}>
            <dt className="text-ink-secondary">{label}</dt>
            <dd className="break-words font-medium text-ink">{formatted}</dd>
          </div>)}
        </dl>}
        {readiness.math_evidence && <ResearchEvidence evidence={readiness.math_evidence} label={tr("Approval replay evidence", "审批回放证据")} />}
        {readiness.holdout_math_evidence ? <ResearchEvidence evidence={readiness.holdout_math_evidence} label={tr("Holdout replay", "留出回放")} />
          : readiness.holdout && <p className="text-xs text-ink-secondary">
            {tr("Future holdout", "未来留出")} · {researchState(readiness.holdout.state, chinese)}
            {readiness.holdout.reason && " · " + researchError(readiness.holdout.reason, chinese)}
          </p>}
        {(readiness.replay?.baseline || readiness.baseline || readiness.replay?.quote_conversion) && <p className="text-xs text-ink-secondary" translate="no">
          {(readiness.replay?.baseline ?? readiness.baseline) && <>
            baseline={(readiness.replay?.baseline ?? readiness.baseline)!.venue}:{(readiness.replay?.baseline ?? readiness.baseline)!.venue_symbol} (v{(readiness.replay?.baseline ?? readiness.baseline)!.version})
          </>}
          {readiness.replay?.quote_conversion && <>
            {" · "}fx={readiness.replay.quote_conversion.baseline_quote_currency}→{readiness.replay.quote_conversion.execution_quote_currency}
            {readiness.replay.quote_conversion.observations != null ? ` (n=${readiness.replay.quote_conversion.observations})` : ""}
          </>}
        </p>}
        {readiness.gate_blockers.length > 0 && <p className="text-xs text-warning" translate="no">
          {tr("Gate blockers", "审批阻断项", "審批阻斷項")}: {readiness.gate_blockers.map(code => researchError(code, chinese)).join(" · ")}
        </p>}
        {readiness.live_admission && readiness.live_admission.blockers.length > 0 && <p className="text-xs text-ink-secondary" translate="no">
          {tr("Execution admission blockers", "执行准入阻断项", "執行准入阻斷項")}: {readiness.live_admission.blockers.map(code => researchError(code, chinese)).join(" · ")}
        </p>}
        {review && <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={busy || !readiness.can_submit} onClick={() => void submitReview()}>
            {tr("Submit Strategy Approval", "提交策略审批", "提交策略審批")}
          </button>
          {readiness.live_admission?.state === "READY_FOR_LIVE_REVIEW" &&
            <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={busy || !readiness.dispatcher_configured}
              onClick={() => void submitReview(true)}>
              {tr("Submit Formal Admission Review", "提交正式准入评审", "提交正式准入評審")}
            </button>}
        </div>}
        {review && discussionQuery?.data && <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline p-2 text-xs">{JSON.stringify(discussionQuery.data, displayRiskField, 2)}</pre>}

        {holdout && activeHoldout?.state === "PENDING" && <p className="text-sm text-ink-secondary">
          {tr("Next verification after", "最早可验证时间")} · {fmtTime(activeHoldout.end)}
        </p>}
        {holdout && <form onSubmit={(event) => void reserveHoldout(event)} className="flex flex-wrap items-end gap-2 border-t border-hairline pt-3">
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Holdout start (UTC)", "留出起始日（UTC）", "留出起始日（UTC）")}
            <input type="date" className={CONTROL} value={holdoutStart} onChange={(event) => setHoldoutStart(event.target.value)} required />
          </label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Holdout end (UTC)", "留出结束日（UTC）", "留出結束日（UTC）")}
            <input type="date" className={CONTROL} value={holdoutEnd} onChange={(event) => setHoldoutEnd(event.target.value)} required />
          </label>
          <button type="submit" className={`${CONTROL} hover:bg-raised`} disabled={busy}>{tr("Reserve Future OOS", "预约未来 OOS 留出", "預約未來 OOS 留出")}</button>
          {activeHoldout && <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Reserved windows", "已预约窗口", "已預約視窗")}
            <select className={CONTROL} value={activeHoldout.id} onChange={(event) => setHoldoutId(event.target.value)}>
              {windows.map((item) => <option key={item.id} value={item.id}>
                {fmtTime(item.start)} – {fmtTime(item.end)} · {formatQuantState(item.state)}
              </option>)}
            </select>
          </label>}
          <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={busy || !(activeHoldout?.can_run || activeHoldout?.can_retry)} onClick={() => void runHoldout()}>
            {activeHoldout?.can_retry ? tr("Retry Unavailable Holdout", "重试不可用留出回放", "重試不可用留出回放") : tr("Run Mature Holdout", "执行到期留出回放", "執行到期留出回放")}
          </button>
        </form>}
        {holdoutQuery?.error && <p role="alert" className="text-sm text-danger">{holdoutQuery.error}</p>}
      </div>}
    </section>}
  </div>;
}

export function UsEquityMacroWorkspace() {
  const { tr } = useTr();
  const [revision, refresh] = useState(0);
  const scope = useEquityScope(revision);
  const [startDate, setStartDate] = useState(() => isoDateDaysAgo(30));
  const [endDate, setEndDate] = useState(() => isoDateDaysAgo(0));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const ready = Boolean(scope.account && scope.instrument);
  const epochStart = String(toEpochSeconds(startDate, false));
  const epochEnd = String(toEpochSeconds(endDate, true));
  const secQuery = useQuantQuery<{ items: Record<string, unknown>[]; reason?: string | null }>(
    ready ? "/api/quant/news/equity-sec?" + new URLSearchParams({
      account_id: String(scope.account!.id), instrument_id: scope.instrument!.instrument_id,
      start: epochStart, end: epochEnd, limit: "50", offset: "0",
    }) : null,
    revision, ITEMS,
  );
  const eventsQuery = useQuantQuery<Record<string, unknown>>(
    ready ? "/api/quant/news/equity-events?" + new URLSearchParams({
      account_id: String(scope.account!.id), instrument_id: scope.instrument!.instrument_id,
      start: epochStart, end: epochEnd, limit: "50", offset: "0",
    }) : null,
    revision, NO_LISTS,
  );
  const corpQuery = useQuantQuery<{ items: Record<string, unknown>[]; coverage?: Record<string, unknown> | null; reason?: string | null }>(
    ready ? "/api/quant/news/equity-corporate-actions?" + new URLSearchParams({
      account_id: String(scope.account!.id), instrument_id: scope.instrument!.instrument_id,
      start_date: startDate, end_date: endDate, limit: "50", offset: "0",
    }) : null,
    revision, ITEMS,
  );

  async function collect(kind: "sec" | "corporate-actions") {
    if (!scope.account || !scope.instrument) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const path = kind === "sec" ? "/api/quant/news/equity-sec/collect" : "/api/quant/news/equity-corporate-actions/collect";
      const body = kind === "sec"
        ? { account_id: scope.account.id, instrument_id: scope.instrument.instrument_id, start: Number(epochStart), end: Number(epochEnd) }
        : { account_id: scope.account.id, instrument_id: scope.instrument.instrument_id, start_date: startDate, end_date: endDate };
      const reply = await api<Record<string, unknown>>(path, { method: "POST", body: JSON.stringify(body), timeoutMs: 40_000 });
      setNotice(`${kind}: ${JSON.stringify(reply)}`);
      refresh((n) => n + 1);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  return <section className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="text-lg font-semibold text-ink">{t("quant.macro")}</h2>
      <span className="rounded-md border border-hairline bg-raised px-2 py-0.5 text-xs font-medium text-ink" translate="no">US_EQUITY</span>
      <span className="text-xs text-ink-secondary">
        {tr("Optional issuer filings & corporate actions (deferred for pure technical strategies).",
          "可选发行人公告与公司行为（纯技术策略无需前置）。",
          "可選發行人公告與公司行為（純技術策略無需前置）。")}
      </span>
    </div>
    <EquityScopeBar scope={scope} onRefresh={() => refresh((n) => n + 1)} />
    <div className="flex flex-wrap items-end gap-3">
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Start Date", "起始日期", "起始日期")}
        <input type="date" className={CONTROL} value={startDate} onChange={(event) => setStartDate(event.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("End Date", "结束日期", "結束日期")}
        <input type="date" className={CONTROL} value={endDate} onChange={(event) => setEndDate(event.target.value)} />
      </label>
      <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={busy || !ready} onClick={() => void collect("sec")}>
        {tr("Collect SEC EDGAR", "采集 SEC 公告/财报", "採集 SEC 公告/財報")}
      </button>
      <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={busy || !ready} onClick={() => void collect("corporate-actions")}>
        {tr("Collect Corporate Actions", "采集公司行为", "採集公司行為")}
      </button>
    </div>
    {(error || secQuery?.error || eventsQuery?.error || corpQuery?.error) && (
      <p role="alert" className="rounded-lg border border-danger/30 bg-card px-3 py-2 text-sm text-danger">
        {error || secQuery?.error || eventsQuery?.error || corpQuery?.error}
      </p>
    )}
    {notice && <p role="status" className="break-words rounded-lg border border-hairline bg-card px-3 py-2 text-xs text-ink">{notice}</p>}
    <div className="grid gap-4 lg:grid-cols-3">
      <section className={SECTION}>
        <h3 className="font-semibold text-ink">{tr("SEC Filings & Fundamentals", "SEC 财报与公告", "SEC 財報與公告")}</h3>
        {secQuery?.data ? <>
          <p className="text-xs text-ink-secondary">{secQuery.data.items.length} {tr("records", "条记录", "筆記錄")}{secQuery.data.reason ? ` · ${secQuery.data.reason}` : ""}</p>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(secQuery.data.items.slice(0, 10), null, 2)}</pre>
        </> : <p className="text-sm text-ink-secondary">{ready ? t("factor.loading") : t("quant.usEquity.statusUnavailable")}</p>}
      </section>
      <section className={SECTION}>
        <h3 className="font-semibold text-ink">{tr("Shared Macro & Point-in-time Events", "共享宏观与点时事件", "共享宏觀與點時事件")}</h3>
        {eventsQuery?.data ? (
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(eventsQuery.data, null, 2)}</pre>
        ) : <p className="text-sm text-ink-secondary">{ready ? t("factor.loading") : t("quant.usEquity.statusUnavailable")}</p>}
      </section>
      <section className={SECTION}>
        <h3 className="font-semibold text-ink">{tr("Corporate Actions (NY Date)", "公司行为（纽约交易日）", "公司行為（紐約交易日）")}</h3>
        {corpQuery?.data ? <>
          <p className="text-xs text-ink-secondary">
            {corpQuery.data.items.length} {tr("records", "条记录", "筆記錄")}
            {corpQuery.data.reason ? ` · ${corpQuery.data.reason}` : ""}
          </p>
          {corpQuery.data.coverage && <p className="break-words text-xs text-ink-secondary" translate="no">{JSON.stringify(corpQuery.data.coverage)}</p>}
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">{JSON.stringify(corpQuery.data.items.slice(0, 10), null, 2)}</pre>
        </> : <p className="text-sm text-ink-secondary">{ready ? t("factor.loading") : t("quant.usEquity.statusUnavailable")}</p>}
      </section>
    </div>
  </section>;
}
