import { useState, type FormEvent } from "react";
import { RotateCw } from "lucide-react";
import {
  QUANT_SOURCES, type QuantAccount, type QuantEquityBaseline, type QuantInstrumentCatalog, type QuantSource,
} from "../../../shared/quant-market";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";

const CONTROL = "min-h-10 rounded-lg border border-hairline bg-card px-3 py-1.5 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60";
const SECTION = "space-y-3 rounded-xl border border-hairline bg-card p-4";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACCOUNTS = ["accounts"] as const;
const INSTRUMENTS = ["instruments"] as const;
const ITEMS = ["items"] as const;
const TOPICS = ["topics"] as const;
const NO_LISTS = [] as const;
const TOPIC_KEYS = ["ES01", "ES02", "ES03", "ES04", "ES05", "ES06", "ES07", "ES08", "ES09", "ES10"] as const;

type TopicKey = typeof TOPIC_KEYS[number];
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
  approval_scope: "SHADOW";
  orders_authorized: false;
  metrics: Record<string, unknown> | null;
  holdout: { state?: string; out_of_sample?: boolean; qualified?: boolean; windows?: unknown } | null;
  live_admission?: {
    state: "LIVE_ELIGIBLE" | "READY_FOR_LIVE_REVIEW" | "BLOCKED";
    formal_review_evidence: {
      scope?: "US_EQUITY";
      instrument_id?: string;
      holdout_id?: string;
      holdout_job_id?: string;
      holdout_report_hash?: string;
      evidence_hash?: string;
      baseline?: QuantEquityBaseline;
      holdout_window?: unknown;
    } | null;
    formal_review_id: string | null;
    blockers: string[];
    orders_authorized: false;
  };
  baseline?: QuantEquityBaseline | null;
  replay: {
    state?: string;
    dataset_hash?: string;
    cost_model_hash?: string;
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
      hash?: string;
    } | null;
  } | null;
};
type ResearchConfig = {
  account_id: number;
  revision: string;
  groups?: { resources?: Record<string, string | number | boolean | null> };
  python_dispatch_available?: boolean;
  research_dispatch_configured?: boolean;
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

function useEquityScope(revision: number) {
  const [accountId, setAccountId] = useState("");
  const [instrumentId, setInstrumentId] = useState("");
  const accountsQuery = useQuantQuery<{ market_type?: string; accounts: QuantAccount[] }>(
    "/api/quant/accounts?market_type=US_EQUITY", revision, ACCOUNTS,
  );
  const catalogQuery = useQuantQuery<QuantInstrumentCatalog>(
    "/api/quant/market/instruments?market_type=US_EQUITY", revision, INSTRUMENTS,
  );
  const accounts = accountsQuery?.data?.accounts ?? [];
  const instruments = catalogQuery?.data?.instruments ?? [];
  const account = accounts.find((item) => String(item.id) === accountId) ?? accounts[0];
  const defaultInstrument = instruments.find((item) => item.instrument_type !== "EQUITY_REFERENCE" && Boolean(item.baseline))
    ?? instruments.find((item) => item.instrument_type !== "EQUITY_REFERENCE")
    ?? instruments[0];
  const instrument = instruments.find((item) => item.instrument_id === instrumentId) ?? defaultInstrument;
  return {
    accountsQuery, catalogQuery, accounts, instruments, account, instrument,
    setAccountId, setInstrumentId,
  };
}

function EquityScopeBar({ scope, onRefresh }: {
  scope: ReturnType<typeof useEquityScope>;
  onRefresh: () => void;
}) {
  return <div className="flex flex-wrap items-end gap-3">
    <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">
      {t("quant.account")}
      <select className={CONTROL} value={scope.account?.id ?? ""} disabled={!scope.account}
        onChange={(event) => scope.setAccountId(event.target.value)}>
        {!scope.account && <option value="">—</option>}
        {scope.accounts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>
    <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">
      {t("quant.symbol")}
      <select className={CONTROL} value={scope.instrument?.instrument_id ?? ""} disabled={!scope.instrument}
        onChange={(event) => scope.setInstrumentId(event.target.value)}>
        {!scope.instrument && <option value="">—</option>}
        {scope.instruments.map((item) => <option key={item.instrument_id} value={item.instrument_id} translate="no">
          {item.venue_symbol} · {item.venue} · {item.instrument_type}
        </option>)}
      </select>
    </label>
    <button type="button" onClick={onRefresh} className={`${CONTROL} inline-flex items-center gap-2 hover:bg-raised`}>
      <RotateCw size={15} aria-hidden="true" />{t("quant.refresh")}
    </button>
  </div>;
}

function FrozenRosterPanel({ accountId, instruments, revision, rosterId, onSelect }: {
  accountId?: number;
  instruments: QuantInstrumentCatalog["instruments"];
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
      {tr("Frozen Baseline Rosters (ES05 / ES08)", "冻结单基准品种名单 (ES05 / ES08)", "凍結單基準品種名單 (ES05 / ES08)")}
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
          {tr("Select 3–24 distinct-underlying tradable products with H02 canonical baselines to freeze a V1.3 roster (legacy rosters remain readable but must be rebuilt for new factor runs):",
            "选择 3–24 个已绑定 H02 单基准且底层标的互异的可交易品种冻结 V1.3 名单（旧名单可读，但参与新因子计算前须重建）：",
            "選擇 3–24 個已綁定 H02 單基準且底層標的互異的可交易品種凍結 V1.3 名單（舊名單可讀，但參與新因子計算前須重建）：")} ({selectedMembers.length}/24)
        </p>
        {candidates.length ? <div className="flex flex-wrap gap-2">
          {candidates.map((item) => {
            const baselineId = item.baseline!.instrument_id;
            return <label key={baselineId} className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-hairline px-2 py-1 hover:bg-raised">
              <input type="checkbox" checked={selectedMembers.includes(baselineId)} onChange={() => toggleMember(baselineId)} />
              <span translate="no">{underlyingShort(item.underlying_id, item.venue_symbol)} · {item.baseline!.venue}:{item.baseline!.venue_symbol} (v{item.baseline!.version})</span>
            </label>;
          })}
        </div> : <p className="text-ink-secondary">{t("quant.usEquity.noInstruments")}</p>}
        <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={busy || !accountId || selectedMembers.length < 3}
          onClick={() => void freezeRoster()}>
          {tr("Freeze Baseline Roster", "冻结单基准名单", "凍結單基準名單")}
        </button>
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
  const selectedBaselineId = scope.instrument?.baseline?.instrument_id ?? scope.instrument?.instrument_id;
  const crossVenueRefs = scope.instruments.filter((item) =>
    item.instrument_type === "PERPETUAL"
    && Boolean(scope.instrument?.underlying_id && item.underlying_id === scope.instrument.underlying_id)
    && item.instrument_id !== selectedBaselineId,
  );
  const benchmarkCandidates = dedupeBaselineInstruments(scope.instruments).filter(
    (item) => item.underlying_id !== scope.instrument?.underlying_id,
  );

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
    <FrozenRosterPanel accountId={scope.account?.id} instruments={scope.instruments} revision={revision} rosterId={rosterId} onSelect={setRosterId} />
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
      <div className="space-y-1">
        <h3 className="font-semibold text-ink">{tr("Point-in-time Factor Evidence", "点时因子证据计算", "點時因子證據計算")}</h3>
        <p className="text-xs text-ink-secondary">
          {tr("V1.3: primary price/volume/money-flow factors consume the underlying's canonical 1m source; external Reference Stock / Benchmark / Crypto Reference are optional per-factor inputs.",
            "V1.3：主行情与资金流因子基于底层标的统一基准 1m 源计算；外部参考股、基准指数与加密参考均为按需可选项。",
            "V1.3：主行情與資金流因子基於底層標的統一基準 1m 源計算；外部參考股、基準指數與加密參考均為按需可選項。")}
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Start (UTC)", "起始日期 (UTC)", "起始日期 (UTC)")}
          <input type="date" className={CONTROL} value={startDate} onChange={(event) => setStartDate(event.target.value)} required />
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("End (UTC)", "结束日期 (UTC)", "結束日期 (UTC)")}
          <input type="date" className={CONTROL} value={endDate} onChange={(event) => setEndDate(event.target.value)} required />
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Cross-Venue Perp Ref (BASIS_PCT, optional)", "跨场所永续价差参考（可选，默认本源 mark/oracle）", "跨場所永續價差參考（可選，預設本源 mark/oracle）")}
          <select className={CONTROL} value={referenceId} onChange={(event) => setReferenceId(event.target.value)}>
            <option value="">{tr("Default: NATIVE_MARK_ORACLE", "默认：NATIVE_MARK_ORACLE", "預設：NATIVE_MARK_ORACLE")}</option>
            {crossVenueRefs.map((item) => <option key={item.instrument_id} value={item.instrument_id} translate="no">{item.venue_symbol} · {item.venue}{item.dex ? `:${item.dex}` : ""}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Benchmark Underlying (optional)", "对比基准标的（不同底层，可选）", "對比基準標的（不同底層，可選）")}
          <select className={CONTROL} value={benchmarkId} onChange={(event) => setBenchmarkId(event.target.value)}>
            <option value="">—</option>
            {benchmarkCandidates.map((item) => <option key={item.baseline!.instrument_id} value={item.baseline!.instrument_id} translate="no">
              {underlyingShort(item.underlying_id, item.venue_symbol)} · {item.baseline!.venue}:{item.baseline!.venue_symbol} (v{item.baseline!.version})
            </option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Crypto Ref Source (ES07)", "加密参考源 (ES07)", "加密參考源 (ES07)")}
          <select className={CONTROL} value={cryptoSource} onChange={(event) => setCryptoSource(event.target.value as "" | QuantSource)}>
            <option value="">—</option>
            {QUANT_SOURCES.map((src) => <option key={src} value={src}>{src}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Crypto Ref Symbol (ES07)", "加密参考标的 (ES07)", "加密參考標的 (ES07)")}
          <input className={CONTROL} placeholder="BTC" value={cryptoSymbol} onChange={(event) => setCryptoSymbol(event.target.value)} maxLength={20} />
        </label>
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
        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline p-2">{JSON.stringify(evidence, null, 2)}</pre>
      </details>}
    </form>
  </section>;
}

export function UsEquityStrategyWorkspace() {
  const { tr, fmtTime } = useTr();
  const [revision, refresh] = useState(0);
  const scope = useEquityScope(revision);
  const [topicKey, setTopicKey] = useState<TopicKey>("ES01");
  const [researchMode, setResearchMode] = useState<"AI_DSL" | "AI_PYTHON">("AI_DSL");
  const [rosterId, setRosterId] = useState("");
  const [referenceId, setReferenceId] = useState("");
  const [benchmarkId, setBenchmarkId] = useState("");
  const [cryptoSource, setCryptoSource] = useState<"" | QuantSource>("");
  const [cryptoSymbol, setCryptoSymbol] = useState("");
  const [startDate, setStartDate] = useState(() => isoDateDaysAgo(7));
  const [endDate, setEndDate] = useState(() => isoDateDaysAgo(0));
  const [factorNames, setFactorNames] = useState("BASIS_PCT,SESSION_REGULAR");
  const [feeRate, setFeeRate] = useState("0.0005");
  const [slippage, setSlippage] = useState("0.0005");
  const [costSource, setCostSource] = useState("venue_schedule");
  const [goal, setGoal] = useState("");
  const [jobId, setJobId] = useState("");
  const [selectedVersionId, setSelectedVersionId] = useState("");
  const [reviewId, setReviewId] = useState("");
  const [holdoutStart, setHoldoutStart] = useState(() => isoDateDaysAgo(-1));
  const [holdoutEnd, setHoldoutEnd] = useState(() => isoDateDaysAgo(-7));
  const [holdoutId, setHoldoutId] = useState("");
  const [retryJobId, setRetryJobId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const topicsPath = scope.account
    ? "/api/quant/strategy/research-topics?" + new URLSearchParams({
      account_id: String(scope.account.id), market_type: "US_EQUITY",
      ...(scope.instrument ? { instrument_id: scope.instrument.instrument_id } : {}),
    })
    : null;
  const topicsQuery = useQuantQuery<{ topics: EquityTopic[]; baseline?: QuantEquityBaseline | null }>(topicsPath, revision, TOPICS);
  const versionsPath = scope.account
    ? "/api/quant/strategy/equity-versions?" + new URLSearchParams({
      account_id: String(scope.account.id),
      ...(scope.instrument ? { instrument_id: scope.instrument.instrument_id } : {}),
      offset: "0", limit: "50",
    })
    : null;
  const versionsQuery = useQuantQuery<{ items: EquityVersionItem[]; total?: number }>(versionsPath, revision, ITEMS);
  const versions = versionsQuery?.data?.items ?? [];
  const activeVersion = versions.find((item) => item.id === selectedVersionId) ?? versions[0];
  const readinessPath = scope.account && activeVersion
    ? "/api/quant/strategy/equity-review-readiness?" + new URLSearchParams({
      account_id: String(scope.account.id), strategy_version_id: activeVersion.id,
    })
    : null;
  const readinessQuery = useQuantQuery<EquityReadiness>(readinessPath, revision, NO_LISTS);
  const validJobId = UUID_RE.test(jobId) ? jobId : "";
  const validHoldoutId = UUID_RE.test(holdoutId) ? holdoutId : "";
  const validRetryJobId = UUID_RE.test(retryJobId) ? retryJobId : "";
  const validReviewId = UUID_RE.test(reviewId) ? reviewId : "";
  const jobQuery = useQuantQuery<Record<string, unknown>>(
    scope.account && validJobId
      ? "/api/quant/strategy/equity-research?" + new URLSearchParams({ account_id: String(scope.account.id), job_id: validJobId })
      : null,
    revision, NO_LISTS, 10_000,
  );
  const holdoutQuery = useQuantQuery<Record<string, unknown>>(
    scope.account && validHoldoutId
      ? "/api/quant/strategy/equity-holdout?" + new URLSearchParams({ account_id: String(scope.account.id), holdout_id: validHoldoutId })
      : null,
    revision, NO_LISTS,
  );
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
    if (!scope.account || !scope.instrument) return;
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
            end: toEpochSeconds(endDate, true),
            topic_key: topicKey,
            names,
            fee_rate: Number(feeRate),
            slippage: Number(slippage),
            cost_source: costSource.trim() || "venue_schedule",
            research_goal: goal.trim() || `${topicKey} ${researchMode} evaluation`,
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
      setNotice(`${tr("Research submitted", "研究任务已提交", "研究任務已提交")}: ${id || reply.state || "OK"}`);
      refresh((n) => n + 1);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  async function submitReview(liveEvidenceHash?: string) {
    if (!scope.account || !activeVersion) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const reply = await api<{ review_id?: string; id?: string; state?: string; gate_blockers?: string[] }>("/api/quant/strategy/review", {
        method: "POST",
        body: JSON.stringify({
          account_id: scope.account.id,
          strategy_version_id: activeVersion.id,
          market_type: "US_EQUITY",
          ...(liveEvidenceHash ? { live_evidence_hash: liveEvidenceHash } : {}),
        }),
      });
      if (reply.review_id || reply.id) setReviewId(reply.review_id ?? reply.id ?? "");
      setNotice(reply.gate_blockers?.length
        ? `${tr("Approval blocked", "审批阻断", "審批阻斷")}: ${reply.gate_blockers.join(", ")}`
        : `${liveEvidenceHash
          ? tr("Formal live-eligible review submitted (orders still disabled)", "正式准入评审已提交（不启用实盘）", "正式准入評審已提交（不啟用實盤）")
          : tr("Shadow approval submitted", "影子审批已提交", "影子審批已提交")}: ${reply.state ?? "OK"}`);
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
          end: toEpochSeconds(holdoutEnd, true),
        }),
      });
      const id = reply.holdout_id ?? reply.id ?? "";
      if (id) setHoldoutId(id);
      setNotice(`${tr("Future OOS holdout reserved", "未来留出窗口已预约", "未來留出視窗已預約")}: ${id || reply.state || "OK"}`);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  async function runHoldout() {
    if (!scope.account || !validHoldoutId) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const reply = await api<{ state?: string; job_id?: string }>("/api/quant/strategy/equity-holdout/run", {
        method: "POST",
        body: JSON.stringify({
          account_id: scope.account.id,
          holdout_id: validHoldoutId,
          ...(validRetryJobId ? { retry_job_id: validRetryJobId } : {}),
        }),
      });
      setNotice(`${tr("Holdout replay triggered", "留出回放已触发", "留出回放已觸發")}: ${reply.state ?? "OK"}${reply.job_id ? ` (${reply.job_id})` : ""}`);
      refresh((n) => n + 1);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  const readiness = readinessQuery?.data;
  const topics = topicsQuery?.data?.topics ?? [];
  const selectedBaselineId = scope.instrument?.baseline?.instrument_id ?? scope.instrument?.instrument_id;
  const crossVenueRefs = scope.instruments.filter((item) =>
    item.instrument_type === "PERPETUAL"
    && Boolean(scope.instrument?.underlying_id && item.underlying_id === scope.instrument.underlying_id)
    && item.instrument_id !== selectedBaselineId,
  );
  const benchmarkCandidates = dedupeBaselineInstruments(scope.instruments).filter(
    (item) => item.underlying_id !== scope.instrument?.underlying_id,
  );

  return <section className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="text-lg font-semibold text-ink">{t("strategy.title")}</h2>
      <span className="rounded-md border border-hairline bg-raised px-2 py-0.5 text-xs font-medium text-ink" translate="no">US_EQUITY</span>
      <span className="text-xs text-ink-secondary">{t("quant.usEquity.shadowDefaultNotice")}</span>
    </div>
    <EquityScopeBar scope={scope} onRefresh={() => refresh((n) => n + 1)} />
    <FrozenRosterPanel accountId={scope.account?.id} instruments={scope.instruments} revision={revision} rosterId={rosterId} onSelect={setRosterId} />
    {(error || topicsQuery?.error || versionsQuery?.error || readinessQuery?.error) && (
      <p role="alert" className="rounded-lg border border-danger/30 bg-card px-3 py-2 text-sm text-danger">
        {error || topicsQuery?.error || versionsQuery?.error || readinessQuery?.error}
      </p>
    )}
    {notice && <p role="status" className="rounded-lg border border-hairline bg-card px-3 py-2 text-sm text-ink">{notice}</p>}

    <section className={SECTION}>
      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold text-ink">{tr("ES01–ES10 Research Topics", "ES01–ES10 研究课题与证据状态", "ES01–ES10 研究課題與證據狀態")}</h3>
          {topicsQuery?.data && <span className="text-xs text-ink-secondary" translate="no">
            baseline: {topicsQuery.data.baseline
              ? `${topicsQuery.data.baseline.venue}:${topicsQuery.data.baseline.venue_symbol} (v${topicsQuery.data.baseline.version})`
              : t("quant.usEquity.statusUnavailable")}
          </span>}
        </div>
        <p className="text-xs text-ink-secondary">
          {tr("V1.3: signals evaluate on the canonical underlying benchmark; fee, slippage, funding, and holdout settlement bind to the execution venue instrument.",
            "V1.3：策略信号基于底层标的统一基准源评估；手续费、滑点、资金费与留出回放按实际执行场所品种结算。",
            "V1.3：策略訊號基於底層標的統一基準源評估；手續費、滑點、資金費與留出回放按實際執行場所品種結算。")}
        </p>
      </div>
      {!scope.account ? <p className="text-sm text-ink-secondary">{tr("Select or create a US_EQUITY account first.", "请先选择或创建美股影子账户。", "請先選擇或建立美股影子帳戶。")}</p>
        : topics.length ? <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          {topics.map((topic) => <button key={topic.key} type="button" onClick={() => {
            setTopicKey(topic.key);
            if (topic.default_factors.length) setFactorNames(topic.default_factors.join(", "));
          }} aria-pressed={topicKey === topic.key}
            className="rounded-lg border border-hairline p-3 text-start text-xs hover:bg-raised aria-pressed:border-focus aria-pressed:bg-raised">
            <div className="flex items-center justify-between gap-2">
              <strong translate="no">{topic.key}</strong>
              <span className="rounded bg-card px-1.5 py-0.5 text-[11px] text-ink-secondary" translate="no">{topic.status}</span>
            </div>
            <p className="mt-1 font-medium text-ink">{topic.name}</p>
            <p className="mt-1 break-words text-ink-secondary" translate="no">{topic.reason}</p>
          </button>)}
        </div> : <p className="text-sm text-ink-secondary">{t("factor.loading")}</p>}
    </section>

    <form onSubmit={(event) => void submitResearch(event)} className={SECTION}>
      <h3 className="font-semibold text-ink">{tr("AI DSL / Python Equity Research", "AI DSL / Python 美股研究任务", "AI DSL / Python 美股研究任務")}</h3>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Topic", "研究课题", "研究課題")}
          <select className={CONTROL} value={topicKey} onChange={(event) => setTopicKey(event.target.value as TopicKey)}>
            {TOPIC_KEYS.map((key) => <option key={key} value={key}>{key}</option>)}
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
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Fee Rate", "手续费率", "手續費率")}
          <input type="number" step="any" min="0" max="0.01" className={CONTROL} value={feeRate} onChange={(event) => setFeeRate(event.target.value)} required />
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Slippage", "滑点", "滑點")}
          <input type="number" step="any" min="0" max="0.01" className={CONTROL} value={slippage} onChange={(event) => setSlippage(event.target.value)} required />
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Cost Source", "成本来源", "成本來源")}
          <input className={CONTROL} value={costSource} onChange={(event) => setCostSource(event.target.value)} required maxLength={500} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary sm:col-span-3">{tr("Research Goal", "研究目标", "研究目標")}
          <input className={CONTROL} value={goal} onChange={(event) => setGoal(event.target.value)} placeholder={tr("Hypothesis & cost-adjusted objective", "研究假设与扣费目标", "研究假設與扣費目標")} />
        </label>
      </div>
      <details className="rounded-lg border border-hairline/70 px-3 py-2 text-xs">
        <summary className="cursor-pointer text-ink-secondary">
          {tr("Optional Topic References (ES06 Cross-Venue Basis / ES07 Crypto / ES09 Benchmark)", "按课题可选参考源（ES06 跨场所价差 / ES07 加密 / ES09 对比基准）", "按課題可選參考源（ES06 跨場所價差 / ES07 加密 / ES09 對比基準）")}
        </summary>
        <div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="flex flex-col gap-1 text-ink-secondary">{tr("Cross-Venue Perp Ref (ES06)", "跨场所永续价差参考 (ES06)", "跨場所永續價差參考 (ES06)")}
            <select className={CONTROL} value={referenceId} onChange={(event) => setReferenceId(event.target.value)}>
              <option value="">{tr("Default: NATIVE_MARK_ORACLE", "默认：NATIVE_MARK_ORACLE", "預設：NATIVE_MARK_ORACLE")}</option>
              {crossVenueRefs.map((item) => <option key={item.instrument_id} value={item.instrument_id} translate="no">{item.venue_symbol} · {item.venue}{item.dex ? `:${item.dex}` : ""}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-ink-secondary">{tr("Benchmark Underlying (ES09)", "对比基准标的 (ES09)", "對比基準標的 (ES09)")}
            <select className={CONTROL} value={benchmarkId} onChange={(event) => setBenchmarkId(event.target.value)}>
              <option value="">—</option>
              {benchmarkCandidates.map((item) => <option key={item.baseline!.instrument_id} value={item.baseline!.instrument_id} translate="no">
                {underlyingShort(item.underlying_id, item.venue_symbol)} · {item.baseline!.venue}:{item.baseline!.venue_symbol} (v{item.baseline!.version})
              </option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-ink-secondary">{tr("Crypto Ref Source (ES07)", "加密参考源 (ES07)", "加密參考源 (ES07)")}
            <select className={CONTROL} value={cryptoSource} onChange={(event) => setCryptoSource(event.target.value as "" | QuantSource)}>
              <option value="">—</option>
              {QUANT_SOURCES.map((src) => <option key={src} value={src}>{src}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-ink-secondary">{tr("Crypto Ref Symbol (ES07)", "加密参考标的 (ES07)", "加密參考標的 (ES07)")}
            <input className={CONTROL} placeholder="BTC" value={cryptoSymbol} onChange={(event) => setCryptoSymbol(event.target.value)} maxLength={20} />
          </label>
        </div>
      </details>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" className={`${CONTROL} hover:bg-raised`} disabled={busy || !scope.account || !scope.instrument}>
          {tr("Submit Research Task", "提交研究任务", "提交研究任務")}
        </button>
        <label className="flex items-center gap-2 text-xs text-ink-secondary">{tr("Inspect Job ID", "查询任务 ID", "查詢任務 ID")}
          <input className={CONTROL} value={jobId} onChange={(event) => setJobId(event.target.value.trim())} placeholder="UUID" />
        </label>
      </div>
      {jobQuery?.data && <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline p-2 text-xs">{JSON.stringify(jobQuery.data, null, 2)}</pre>}
    </form>

    <section className={SECTION}>
      <h3 className="font-semibold text-ink">{tr("Strategy Versions, Shadow Approval & OOS Holdout", "策略版本、影子审批与未来留出 OOS", "策略版本、影子審批與未來留出 OOS")}</h3>
      {versions.length ? <ul className="divide-y divide-hairline text-sm">
        {versions.map((item) => <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
          <button type="button" className={CONTROL} aria-pressed={activeVersion?.id === item.id}
            onClick={() => setSelectedVersionId(item.id)}>
            {item.definition?.name ?? item.id.slice(0, 8)} · v{item.version}
          </button>
          <span className="text-xs text-ink-secondary" translate="no">{item.state} · {item.definition?.topic_key ?? "—"} · {fmtTime(item.created_at)}</span>
        </li>)}
      </ul> : <p className="text-sm text-ink-secondary">{tr("No US_EQUITY strategy versions for this account yet.", "当前账户暂无美股策略版本。", "目前帳戶暫無美股策略版本。")}</p>}

      {readiness && <div className="space-y-3 rounded-lg border border-hairline p-3 text-sm">
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div><dt className="text-xs text-ink-secondary">{t("trading.state")}</dt><dd translate="no">{readiness.version_state}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{tr("Approval Scope", "审批范围", "審批範圍")}</dt><dd translate="no">{readiness.approval_scope} · orders_authorized=false</dd></div>
          <div><dt className="text-xs text-ink-secondary">{tr("Configured Replay OOS", "配置窗口是否 OOS", "設定視窗是否 OOS")}</dt><dd>{readiness.replay?.out_of_sample ? "true" : "false"}</dd></div>
          <div><dt className="text-xs text-ink-secondary">{tr("Funding Coverage", "资金费覆盖核验", "資金費覆蓋核驗")}</dt><dd>{readiness.replay?.funding_coverage_verified ? "verified" : "unverified"}</dd></div>
        </dl>
        {(readiness.replay?.baseline || readiness.baseline || readiness.replay?.quote_conversion) && <p className="text-xs text-ink-secondary" translate="no">
          {(readiness.replay?.baseline ?? readiness.baseline) && <>
            frozen_baseline={(readiness.replay?.baseline ?? readiness.baseline)!.venue}:{(readiness.replay?.baseline ?? readiness.baseline)!.venue_symbol} (v{(readiness.replay?.baseline ?? readiness.baseline)!.version})
          </>}
          {readiness.replay?.quote_conversion && <>
            {" · "}quote_fx={readiness.replay.quote_conversion.baseline_quote_currency}→{readiness.replay.quote_conversion.execution_quote_currency}
            {readiness.replay.quote_conversion.method ? ` (${readiness.replay.quote_conversion.method})` : ""}
            {readiness.replay.quote_conversion.observations != null ? ` · n=${readiness.replay.quote_conversion.observations}` : ""}
          </>}
        </p>}
        {readiness.gate_blockers.length > 0 && <p className="text-xs text-warning" translate="no">
          {tr("Shadow approval blockers", "影子审批阻断项", "影子審批阻斷項")}: {readiness.gate_blockers.join(", ")}
        </p>}
        {readiness.live_admission && <div className="space-y-1 rounded-lg border border-hairline bg-raised p-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong className="text-ink">{tr("Formal Live Admission Readiness (H03 V1.4 — Separate from PASS_SHADOW & Live Authorization)", "正式实盘准入就绪度（独立于影子审批与用户实盘授权）", "正式實盤准入就緒度（獨立於影子審批與用戶實盤授權）")}</strong>
            <span className="font-medium text-ink" translate="no">{readiness.live_admission.state} · orders_authorized=false</span>
          </div>
          {readiness.live_admission.formal_review_id && <p className="text-ink-secondary" translate="no">
            formal_review_id={readiness.live_admission.formal_review_id}
          </p>}
          {readiness.live_admission.formal_review_evidence && <p className="text-ink-secondary" translate="no">
            holdout={readiness.live_admission.formal_review_evidence.holdout_id?.slice(0, 8) ?? "—"} · evidence_hash={readiness.live_admission.formal_review_evidence.evidence_hash?.slice(0, 16) ?? "—"}…
          </p>}
          {readiness.live_admission.blockers.length > 0 && <p className="text-warning" translate="no">
            {tr("Formal live blockers", "正式准入阻断项", "正式准入阻斷項")}: {readiness.live_admission.blockers.join(", ")}
          </p>}
        </div>}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={busy || !readiness.can_submit} onClick={() => void submitReview()}>
            {tr("Submit Shadow Approval", "提交影子审批 (PASS_SHADOW)", "提交影子審批 (PASS_SHADOW)")}
          </button>
          {readiness.live_admission && (() => {
            const hash = readiness.live_admission.formal_review_evidence?.evidence_hash ?? "";
            const canSubmitFormal = Boolean(
              readiness.dispatcher_configured
              && readiness.live_admission.state === "READY_FOR_LIVE_REVIEW"
              && /^[0-9a-f]{64}$/.test(hash),
            );
            return <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={busy || !canSubmitFormal}
              onClick={() => void submitReview(hash)}>
              {tr("Submit Formal Live Review (No Live Orders)", "提交正式准入评审 (PASS_LIVE_ELIGIBLE)", "提交正式准入評審 (PASS_LIVE_ELIGIBLE)")}
            </button>;
          })()}
          <label className="flex items-center gap-2 text-xs text-ink-secondary">{tr("Review Discussion ID", "审批讨论 ID", "審批討論 ID")}
            <input className={CONTROL} value={reviewId} onChange={(event) => setReviewId(event.target.value.trim())} placeholder="UUID" />
          </label>
        </div>
        {discussionQuery?.data && <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline p-2 text-xs">{JSON.stringify(discussionQuery.data, null, 2)}</pre>}

        <form onSubmit={(event) => void reserveHoldout(event)} className="flex flex-wrap items-end gap-2 border-t border-hairline pt-3">
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Future Holdout Start", "未来留出起始", "未來留出起始")}
            <input type="date" className={CONTROL} value={holdoutStart} onChange={(event) => setHoldoutStart(event.target.value)} required />
          </label>
          <label className="flex flex-col gap-1 text-xs text-ink-secondary">{tr("Future Holdout End", "未来留出结束", "未來留出結束")}
            <input type="date" className={CONTROL} value={holdoutEnd} onChange={(event) => setHoldoutEnd(event.target.value)} required />
          </label>
          <button type="submit" className={`${CONTROL} hover:bg-raised`} disabled={busy}>{tr("Reserve Future OOS", "预约未来 OOS 留出", "預約未來 OOS 留出")}</button>
          <input className={CONTROL} value={holdoutId} onChange={(event) => setHoldoutId(event.target.value.trim())} placeholder={tr("Holdout ID", "留出 ID", "留出 ID")} />
          <input className={CONTROL} value={retryJobId} onChange={(event) => setRetryJobId(event.target.value.trim())} placeholder={tr("Retry Job ID (optional)", "重试失败/不可用任务 ID（可选）", "重試失敗/不可用任務 ID（可選）")} />
          <button type="button" className={`${CONTROL} hover:bg-raised`} disabled={busy || !validHoldoutId} onClick={() => void runHoldout()}>
            {validRetryJobId ? tr("Retry Unavailable Holdout", "重试不可用留出回放", "重試不可用留出回放") : tr("Run Mature Holdout", "执行到期留出回放", "執行到期留出回放")}
          </button>
        </form>
        {holdoutQuery?.data && <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-hairline p-2 text-xs">{JSON.stringify(holdoutQuery.data, null, 2)}</pre>}
      </div>}
    </section>
  </section>;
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
        {tr("V1.4 (EQ-10 DEFERRED): SEC filings & corporate actions are deferred optional issuer evidence (not required for pure technical strategies or core acceptance).",
          "V1.4（EQ-10 延期可选专项）：SEC 公告与公司行为保留既有接口，不作为纯技术策略与核心链路验收前置。",
          "V1.4（EQ-10 延期可選專項）：SEC 公告與公司行為保留既有介面，不作為純技術策略與核心鏈路驗收前置。")}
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

export function UsEquitySettingsWorkspace() {
  const { tr } = useTr();
  const [revision, refresh] = useState(0);
  const scope = useEquityScope(revision);
  const configQuery = useQuantQuery<ResearchConfig>(
    scope.account ? `/api/quant/strategy/research-configuration?account_id=${scope.account.id}&market_type=US_EQUITY` : null,
    revision, NO_LISTS,
  );
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");

  const config = configQuery?.data;
  const currentResources = config?.groups?.resources ?? {};
  const textValue = draft || (config ? JSON.stringify(currentResources, null, 2) : "");

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!scope.account || !config) return;
    setBusy(true); setError(""); setSaved("");
    try {
      const parsed = JSON.parse(textValue);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid JSON object");
      await api("/api/quant/strategy/research-configuration", {
        method: "POST",
        body: JSON.stringify({
          account_id: scope.account.id,
          market_type: "US_EQUITY",
          expected_revision: config.revision,
          resources: parsed,
        }),
      });
      setSaved(t("quant.settingsSaved"));
      setDraft("");
      refresh((n) => n + 1);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : failure instanceof Error ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  return <section className="mx-auto max-w-7xl space-y-4">
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="text-lg font-semibold text-ink">{t("quant.researchSettings")}</h2>
      <span className="rounded-md border border-hairline bg-raised px-2 py-0.5 text-xs font-medium text-ink" translate="no">US_EQUITY</span>
    </div>
    <EquityScopeBar scope={scope} onRefresh={() => { setDraft(""); refresh((n) => n + 1); }} />
    {(error || configQuery?.error) && <p role="alert" className="text-sm text-danger">{error || configQuery?.error}</p>}
    {saved && <p role="status" className="text-sm text-ink">{saved}</p>}
    {config ? <form onSubmit={(event) => void save(event)} className={SECTION}>
      <p className="text-xs text-ink-secondary" translate="no">
        revision: {config.revision} · python_dispatch_available: {String(Boolean(config.python_dispatch_available))} · research_dispatch_configured: {String(Boolean(config.research_dispatch_configured))}
      </p>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">
        {tr("US_EQUITY Research Resources (JSON)", "美股研究资源配置 (JSON)", "美股研究資源設定 (JSON)")}
        <textarea rows={10} className={`${CONTROL} font-mono text-xs`} value={textValue} onChange={(event) => setDraft(event.target.value)} />
      </label>
      <button type="submit" className={`${CONTROL} hover:bg-raised`} disabled={busy}>{t("quant.settingsSave")}</button>
    </form> : <p className="text-sm text-ink-secondary">{scope.account ? t("factor.loading") : tr("Select or create a US_EQUITY account first.", "请先选择或创建美股影子账户。", "請先選擇或建立美股影子帳戶。")}</p>}
  </section>;
}
