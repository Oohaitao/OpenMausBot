import { useMemo, useState } from "react";
import { CheckCircle2, Search, Sliders } from "lucide-react";
import type { QuantAccount, QuantMarketType } from "../../../shared/quant-market";
import { t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { quantAccountId, useQuantMarket } from "./location";
import { QuantPagination, qtr } from "./quant-ui";

const ACCOUNTS = ["accounts"] as const;
const NO_LISTS = [] as const;
const CONTROL =
  "min-h-8 rounded-lg border border-hairline bg-control px-2.5 text-xs text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-55";
const PERIODS = ["3m", "5m", "15m", "1h", "4h", "1d"];

type Scalar = string | number | boolean | null;
type ScalarGroup = Record<string, Scalar>;
type Topic = { allowed_factor_names: string[]; enabled: boolean; news_enabled: boolean };
type Preference = { research_enabled: boolean; favorite: boolean; research_weight: number };
type Preset = {
  symbols: string[];
  source: string;
  executionExchange: string | null;
  period: string;
  windowMode: string;
  recentDays: number | null;
  recentHours: number | null;
  startDate: string;
  endDate: string;
  end_mode: string;
  topicKey: string;
  factorCombinations: { period: string; factors: string[] }[];
  risk: string;
  budget: string;
  selection: string;
  factors: string;
  goal: string;
  python: boolean;
};
type Config = {
  account_id: number;
  revision: string;
  saved_groups: string[];
  groups: {
    resources: ScalarGroup;
    research: Preset | null;
    topics: Record<string, Topic>;
    factor_pool: { factors: Record<string, Preference> };
    initialization: ScalarGroup | null;
    approval: ScalarGroup;
  };
  resource_schema: { properties: Record<string, { type?: string; anyOf?: Array<{ type: string }> }> };
  topics: Array<{ key: string; name: string; objective: string }>;
  factors: Array<{ name: string; category: string; display_name: string }>;
  python_dispatch_available: boolean;
  research_dispatch_configured: boolean;
};

const INIT: ScalarGroup = {
  max_attempts: 1,
  max_consecutive_failures: 1,
  max_total_tokens: 500,
  max_total_duration: 1,
  research_diversity_policy: "",
  retry_policy: "STOP_ON_TECHNICAL_FAILURE",
};
const PREFERENCE: Preference = { research_enabled: true, favorite: false, research_weight: 1 };

const FIELD_LABELS: Record<string, [string, string]> = {
  python_enabled: ["Python Sandbox", "Python 实验沙箱"],
  python_timeout_seconds: ["Experiment Timeout (s)", "单次实验超时 (秒)"],
  max_total_duration: ["Max Total Duration (s)", "单次研究时长上限 (秒)"],
  max_attempts: ["Max Attempts", "最大尝试轮数"],
  max_consecutive_failures: ["Failure Circuit Breaker", "连续失败熔断"],
  max_total_tokens: ["Max Token Budget", "最大 Token 预算"],
  retry_policy: ["Failure Retry Policy", "失败重试策略"],
  research_diversity_policy: ["Diversity Policy", "研究多样性策略"],
  max_parallel_runs: ["Max Parallel Runs", "最大并发实验数"],
  max_backtest_bars: ["Max Backtest Bars", "最大回测 K 线数"],
  min_sharpe: ["Min Sharpe Ratio", "最低夏普比率"],
  max_drawdown: ["Max Drawdown Cap", "最大回撤上限"],
  min_trades: ["Min Closed Trades", "最少闭环笔数"],
  min_win_rate: ["Min Win Rate", "最低胜率阈值"],
};

function fieldLabel(key: string): string {
  const pair = FIELD_LABELS[key];
  if (pair) return qtr(pair[0], pair[1]);
  return key.replace(/_/g, " ");
}

export function QuantResearchSettings({
  accountId: accountIdProp,
  market: marketProp,
}: {
  accountId?: number;
  market?: QuantMarketType;
}) {
  const ctxMarket = useQuantMarket();
  const market = marketProp ?? ctxMarket;
  const [localAccountId, setLocalAccountId] = useState(quantAccountId);
  const [revision, refresh] = useState(0);

  const accounts = useQuantQuery<{ accounts: QuantAccount[] }>(
    accountIdProp == null ? `/api/quant/accounts?market_type=${market}` : null,
    revision,
    ACCOUNTS,
  );
  const resolvedAccountId =
    accountIdProp ??
    (accounts?.data?.accounts.find((item) => String(item.id) === localAccountId)?.id ?? accounts?.data?.accounts[0]?.id);

  const config = useQuantQuery<Config>(
    resolvedAccountId != null
      ? `/api/quant/strategy/research-configuration?account_id=${resolvedAccountId}`
      : null,
    revision,
    NO_LISTS,
  );

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden">
      {accountIdProp == null && accounts?.data?.accounts.length ? (
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 text-xs">
          <label className="inline-flex items-center gap-2 text-ink-secondary">
            <span>{t("quant.settingsAccount")}</span>
            <select className={CONTROL} value={resolvedAccountId ?? ""} onChange={(e) => setLocalAccountId(e.target.value)}>
              {accounts.data.accounts.map((item) => (
                <option key={item.id} value={item.id}>{item.name}</option>
              ))}
            </select>
          </label>
        </div>
      ) : null}

      {(accounts?.error || config?.error) && (
        <p role="alert" className="shrink-0 rounded-lg border border-danger/40 bg-card px-3 py-1.5 text-xs text-danger">
          {accounts?.error ?? config?.error}
        </p>
      )}

      {!config && (
        <p role="status" className="py-6 text-center text-xs text-ink-secondary">
          {qtr("Loading research configuration…", "正在加载研究配置…")}
        </p>
      )}

      {config?.data && (
        <ConfigurationEditor
          key={`${config.data.account_id}:${config.data.revision}:${market}`}
          config={config.data}
          market={market}
          saved={() => refresh((value) => value + 1)}
        />
      )}
    </section>
  );
}

function ConfigurationEditor({
  config,
  market,
  saved,
}: {
  config: Config;
  market: QuantMarketType;
  saved: () => void;
}) {
  const isEquity = market === "US_EQUITY";
  const marketLabel = isEquity ? qtr("US Equity", "美股代币") : qtr("Crypto", "加密市场");
  const [resources, setResources] = useState(config.groups.resources);
  const [preset, setPreset] = useState<Preset | null>(config.groups.research);
  const [topics, setTopics] = useState(config.groups.topics);
  const [preferences, setPreferences] = useState(config.groups.factor_pool.factors);
  const [initialization, setInitialization] = useState(config.groups.initialization);
  const [approval, setApproval] = useState(config.groups.approval);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [topicKey, setTopicKey] = useState(config.topics[0]?.key ?? "");
  const [poolFilter, setPoolFilter] = useState("");
  const [poolPage, setPoolPage] = useState(0);
  const [poolPageSize, setPoolPageSize] = useState(10);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const topic = topics[topicKey] ?? { allowed_factor_names: [], enabled: true, news_enabled: true };
  const topicMeta = config.topics.find((item) => item.key === topicKey);

  const visibleFactors = useMemo(() => {
    const q = poolFilter.trim().toLowerCase();
    if (!q) return config.factors;
    return config.factors.filter((factor) => `${factor.name} ${factor.display_name}`.toLowerCase().includes(q));
  }, [config.factors, poolFilter]);

  const safePoolPage = Math.min(poolPage, Math.max(0, Math.ceil(visibleFactors.length / poolPageSize) - 1));
  const pagedFactors = visibleFactors.slice(safePoolPage * poolPageSize, (safePoolPage + 1) * poolPageSize);

  function newPreset(): Preset {
    const key = config.topics[0]?.key ?? "";
    return {
      symbols: isEquity ? ["NVDA", "TSLA", "AAPL", "MSFT"] : ["BTC", "ETH", "SOL"],
      source: "binance",
      executionExchange: null,
      period: "15m",
      windowMode: "LAST_N_DAYS",
      recentDays: 30,
      recentHours: null,
      startDate: "",
      endDate: "",
      end_mode: "LATEST_CLOSED",
      topicKey: key,
      factorCombinations: [{ period: "15m", factors: topics[key]?.allowed_factor_names ?? [] }],
      risk: "平衡",
      budget: "",
      selection: "AUTO",
      factors: "",
      goal: "",
      python: resources.python_enabled === true,
    };
  }

  async function save(group: string, value: unknown) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const response = await api<Config>("/api/quant/strategy/research-configuration", {
        method: "POST",
        body: JSON.stringify({ account_id: config.account_id, expected_revision: config.revision, [group]: value }),
      });
      setMessage(response.revision ? t("quant.settingsSaved") : "");
      saved();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  const setTopic = (value: Topic) => setTopics((old) => ({ ...old, [topicKey]: value }));

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
      {(error || message || !config.python_dispatch_available) && (
        <div className="shrink-0 flex flex-wrap items-center gap-3 text-xs">
          {!config.python_dispatch_available && (
            <span className="text-ink-secondary">{t("quant.pythonDispatchPending")}</span>
          )}
          {message && (
            <span role="status" className="inline-flex items-center gap-1 text-success">
              <CheckCircle2 size={13} aria-hidden="true" />
              {message}
            </span>
          )}
          {error && <span role="alert" className="text-danger">{error}</span>}
        </div>
      )}

      {/* 2-Column Single-Screen Prototype Layout matching proto_05 & proto_05b */}
      <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        {/* LEFT COLUMN: Research Resources (Shared) + Default Autonomous Research Preset */}
        <div className="flex min-h-0 flex-col gap-3 overflow-auto pe-0.5">
          {/* Card 1: 研究资源与沙箱配额（加密 / 美股共享） */}
          <section className="qx-card shrink-0 space-y-2.5 p-3.5">
            <div className="flex items-center justify-between gap-2 border-b border-hairline pb-2">
              <h3 className="text-sm font-semibold text-ink">
                {qtr("Research Resources & Sandbox Quotas (Shared)", "研究资源与沙箱配额（加密 / 美股共享）")}
              </h3>
              <button
                type="button"
                disabled={busy}
                onClick={() => void save("resources", resources)}
                className="qx-pill-active min-h-7 rounded-md border px-2.5 text-xs font-medium disabled:opacity-50"
              >
                {qtr("Save Resources", "保存资源配置")}
              </button>
            </div>
            <ScalarFields
              values={resources}
              nullableTypes={config.resource_schema.properties}
              change={setResources}
              excluded={["trusted_code_enabled"]}
              disabled={busy}
            />
          </section>

          {/* Card 2: 默认自主研究预设 */}
          <section className="qx-card flex min-h-0 flex-1 flex-col gap-2.5 p-3.5">
            <div className="shrink-0 flex items-center justify-between gap-2 border-b border-hairline pb-2">
              <h3 className="text-sm font-semibold text-ink">
                {qtr(`Default Autonomous Research Preset (${marketLabel})`, `默认自主研究预设（${marketLabel}）`)}
              </h3>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="inline-flex min-h-7 items-center gap-1 rounded-md border border-hairline bg-control px-2 text-[11px] text-ink-secondary hover:bg-raised hover:text-ink"
                >
                  <Sliders size={11} aria-hidden="true" />
                  {showAdvanced ? qtr("Hide Thresholds", "收起高级阈值") : qtr("Init & Approval", "初始化/审批阈值")}
                </button>
                {preset ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void save("research", preset)}
                    className="qx-pill-active min-h-7 rounded-md border px-2.5 text-xs font-medium disabled:opacity-50"
                  >
                    {qtr("Save Preset", "保存预设")}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setPreset(newPreset())}
                    className="qx-pill-active min-h-7 rounded-md border px-2.5 text-xs font-medium disabled:opacity-50"
                  >
                    {t("quant.settingsCreate")}
                  </button>
                )}
              </div>
            </div>

            {preset ? (
              <PresetFields value={preset} change={setPreset} topics={config.topics} topicMap={topics} disabled={busy} />
            ) : (
              <p className="py-4 text-center text-xs text-ink-tertiary">
                {qtr("No default research preset configured yet. Click Create to initialize.", "尚未配置默认研究预设，点击右上角按钮初始化。")}
              </p>
            )}

            {showAdvanced && (
              <div className="space-y-3 border-t border-hairline pt-2.5">
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-ink">{t("quant.researchInitialization")}</span>
                    {initialization ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void save("initialization", initialization)}
                        className="rounded border border-accent-border/45 bg-raised px-2 py-0.5 text-[11px] text-accent-text"
                      >
                        {t("quant.settingsSave")}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setInitialization({ ...INIT })}
                        className="rounded border border-hairline bg-control px-2 py-0.5 text-[11px] text-ink"
                      >
                        {t("quant.settingsCreate")}
                      </button>
                    )}
                  </div>
                  {initialization && <ScalarFields values={initialization} change={setInitialization} disabled={busy} />}
                </div>
                <div className="space-y-2 border-t border-hairline pt-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-ink">{t("quant.researchApproval")}</span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void save("approval", approval)}
                      className="rounded border border-accent-border/45 bg-raised px-2 py-0.5 text-[11px] text-accent-text"
                    >
                      {t("quant.settingsSave")}
                    </button>
                  </div>
                  <ScalarFields values={approval} change={setApproval} disabled={busy} />
                </div>
              </div>
            )}
          </section>
        </div>

        {/* RIGHT COLUMN: Research Topics & Allowed Factors + Paginated Factor Pool Weights */}
        <div className="flex min-h-0 flex-col gap-3 overflow-hidden">
          {/* Card 3: 研究课题与允许因子集 */}
          <section className="qx-card shrink-0 space-y-2.5 p-3.5">
            <div className="flex items-center justify-between gap-2 border-b border-hairline pb-2">
              <h3 className="text-sm font-semibold text-ink">
                {qtr(`Research Topics & Allowed Factors (${marketLabel})`, `研究课题与允许因子集（${marketLabel}）`)}
              </h3>
              <button
                type="button"
                disabled={busy || !topicKey}
                onClick={() => void save("topics", topics)}
                className="qx-pill-active min-h-7 rounded-md border px-2.5 text-xs font-medium disabled:opacity-50"
              >
                {qtr("Save Topic", "保存课题配置")}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                className={`${CONTROL} min-w-52 flex-1`}
                aria-label={t("quant.researchTopics")}
                value={topicKey}
                onChange={(e) => setTopicKey(e.target.value)}
              >
                {config.topics.map((item) => (
                  <option key={item.key} value={item.key}>{item.name}</option>
                ))}
              </select>
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-success/40 bg-success/10 px-2.5 py-1 text-[11px] font-medium text-success">
                <input
                  type="checkbox"
                  checked={topic.enabled}
                  disabled={busy}
                  onChange={(e) => setTopic({ ...topic, enabled: e.target.checked })}
                />
                {qtr("Topic Enabled", "启用课题")}
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-accent-border/45 bg-raised px-2.5 py-1 text-[11px] font-medium text-accent-text">
                <input
                  type="checkbox"
                  checked={topic.news_enabled}
                  disabled={busy}
                  onChange={(e) => setTopic({ ...topic, news_enabled: e.target.checked })}
                />
                {qtr("Macro News Link", "联动宏观情报")}
              </label>
            </div>

            {topicMeta?.objective && (
              <p className="line-clamp-2 text-[11px] text-ink-secondary">{topicMeta.objective}</p>
            )}

            <div className="grid max-h-32 grid-cols-2 gap-1.5 overflow-auto pe-0.5 sm:grid-cols-3">
              {config.factors.slice(0, 36).map((factor) => {
                const checked = topic.allowed_factor_names.includes(factor.name);
                return (
                  <label
                    key={factor.name}
                    className={`flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition ${
                      checked
                        ? "border-accent-border/60 bg-raised/70 text-ink"
                        : "border-hairline bg-inset/60 text-ink-secondary hover:text-ink"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      onChange={(e) =>
                        setTopic({
                          ...topic,
                          allowed_factor_names: e.target.checked
                            ? [...topic.allowed_factor_names, factor.name]
                            : topic.allowed_factor_names.filter((name) => name !== factor.name),
                        })
                      }
                    />
                    <span className="truncate font-mono" translate="no">{factor.name}</span>
                  </label>
                );
              })}
            </div>
          </section>

          {/* Card 4: 因子池研究权重与偏好 (Paginated Table) */}
          <section className="qx-card flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3.5 py-2">
              <h3 className="text-sm font-semibold text-ink">
                {qtr(`Factor Pool Weights & Preferences (${marketLabel})`, `因子池研究权重与偏好（${marketLabel}）`)}
              </h3>
              <div className="flex items-center gap-2">
                <label className="flex items-center gap-1.5 rounded-md border border-hairline bg-control px-2 py-1 text-xs text-ink-secondary focus-within:border-accent">
                  <Search size={12} aria-hidden="true" />
                  <input
                    type="search"
                    value={poolFilter}
                    onChange={(e) => {
                      setPoolFilter(e.target.value);
                      setPoolPage(0);
                    }}
                    placeholder={t("quant.settingsFilterFactors")}
                    className="w-28 bg-transparent text-xs text-ink outline-none placeholder:text-ink-tertiary sm:w-36"
                  />
                </label>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void save("factor_pool", { factors: preferences })}
                  className="qx-pill-active min-h-7 rounded-md border px-2.5 text-xs font-medium disabled:opacity-50"
                >
                  {qtr("Save Pool", "保存因子池")}
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-auto">
              <table className="w-full text-start text-xs tabular-nums">
                <thead className="sticky top-0 z-10 bg-panel text-ink-secondary">
                  <tr>
                    <th className="px-3 py-2 text-start">{qtr("Factor", "因子名称")}</th>
                    <th className="px-3 py-2 text-start">{qtr("Description", "中文说明")}</th>
                    <th className="px-3 py-2 text-center">{qtr("Enabled", "参与研究")}</th>
                    <th className="px-3 py-2 text-center">{qtr("Favorite", "收藏")}</th>
                    <th className="px-3 py-2 text-end">{qtr("Weight", "研究权重")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-hairline">
                  {pagedFactors.length > 0 ? (
                    pagedFactors.map((factor) => {
                      const pref = preferences[factor.name] ?? PREFERENCE;
                      const update = (patch: Partial<Preference>) =>
                        setPreferences((old) => ({ ...old, [factor.name]: { ...pref, ...patch } }));
                      return (
                        <tr key={factor.name} className="hover:bg-raised/40">
                          <td className="px-3 py-1.5 font-mono font-semibold text-accent-text" translate="no">{factor.name}</td>
                          <td className="max-w-48 truncate px-3 py-1.5 text-ink-secondary">{factor.display_name || factor.category || "—"}</td>
                          <td className="px-3 py-1.5 text-center">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => update({ research_enabled: !pref.research_enabled })}
                              className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                                pref.research_enabled
                                  ? "border-success/45 bg-success/15 text-success"
                                  : "border-hairline bg-control text-ink-tertiary"
                              }`}
                            >
                              {pref.research_enabled ? qtr("Enabled", "已启用") : qtr("Disabled", "已停用")}
                            </button>
                          </td>
                          <td className="px-3 py-1.5 text-center">
                            <button
                              type="button"
                              disabled={busy}
                              aria-label={t("quant.settingsFavorite")}
                              onClick={() => update({ favorite: !pref.favorite })}
                              className={`text-sm ${pref.favorite ? "text-warning" : "text-ink-tertiary hover:text-ink"}`}
                            >
                              {pref.favorite ? "★" : "☆"}
                            </button>
                          </td>
                          <td className="px-3 py-1.5 text-end">
                            <input
                              type="number"
                              min={0}
                              max={10}
                              step={0.1}
                              disabled={busy}
                              value={pref.research_weight}
                              onChange={(e) => update({ research_weight: Number(e.target.value) })}
                              className="w-16 rounded border border-hairline bg-control px-1.5 py-0.5 text-end font-mono text-xs text-ink outline-none focus:border-accent"
                            />
                          </td>
                        </tr>
                      );
                    })
                  ) : (
                    <tr>
                      <td colSpan={5} className="p-6 text-center text-ink-tertiary">{qtr("No matching factors.", "暂无匹配因子。")}</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            <QuantPagination
              page={safePoolPage}
              pageSize={poolPageSize}
              total={visibleFactors.length}
              onPageChange={setPoolPage}
              onPageSizeChange={(n) => {
                setPoolPageSize(n);
                setPoolPage(0);
              }}
            />
          </section>
        </div>
      </div>
    </div>
  );
}

function ScalarFields({
  values,
  change,
  nullableTypes,
  excluded = [],
  disabled,
}: {
  values: ScalarGroup;
  change: (values: ScalarGroup) => void;
  nullableTypes?: Config["resource_schema"]["properties"];
  excluded?: string[];
  disabled: boolean;
}) {
  return (
    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
      {Object.entries(values)
        .filter(([key]) => !excluded.includes(key))
        .map(([key, value]) => {
          const numeric =
            typeof value === "number" ||
            nullableTypes?.[key]?.anyOf?.some((item) => ["integer", "number"].includes(item.type));
          return (
            <label key={key} className="rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5 text-xs">
              <span className="block truncate text-[10px] text-ink-tertiary" title={key}>{fieldLabel(key)}</span>
              {typeof value === "boolean" ? (
                <div className="mt-1 flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={value}
                    disabled={disabled}
                    onChange={(event) => change({ ...values, [key]: event.target.checked })}
                  />
                  <span className={`text-xs font-medium ${value ? "text-success" : "text-ink-tertiary"}`}>
                    {value ? qtr("Enabled", "已开启") : qtr("Disabled", "已关闭")}
                  </span>
                </div>
              ) : key === "retry_policy" ? (
                <select
                  className="mt-0.5 w-full bg-transparent text-xs font-semibold text-ink outline-none"
                  value={String(value)}
                  disabled={disabled}
                  onChange={(event) => change({ ...values, [key]: event.target.value })}
                >
                  <option value="STOP_ON_TECHNICAL_FAILURE">{qtr("Stop on tech failure", "技术失败暂停")}</option>
                  <option value="CONTINUE_WITH_NEW_DIRECTION">{qtr("Continue new direction", "换方向继续研究")}</option>
                </select>
              ) : (
                <input
                  className="mt-0.5 w-full bg-transparent font-mono text-xs font-semibold text-ink outline-none"
                  type={numeric ? "number" : "text"}
                  step={numeric ? "any" : undefined}
                  value={value === null ? "" : String(value)}
                  disabled={disabled}
                  onChange={(event) =>
                    change({
                      ...values,
                      [key]: numeric ? (event.target.value === "" ? null : Number(event.target.value)) : event.target.value,
                    })
                  }
                />
              )}
            </label>
          );
        })}
    </div>
  );
}

function PresetFields({
  value,
  change,
  topics,
  topicMap,
  disabled,
}: {
  value: Preset;
  change: (value: Preset) => void;
  topics: Config["topics"];
  topicMap: Record<string, Topic>;
  disabled: boolean;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="grid gap-2 sm:grid-cols-3">
        <label className="rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5 text-xs">
          <span className="block text-[10px] text-ink-tertiary">{qtr("Default Symbols", "默认研究标的")}</span>
          <input
            className="mt-0.5 w-full bg-transparent font-mono text-xs font-semibold text-ink outline-none"
            defaultValue={value.symbols.join(", ")}
            disabled={disabled}
            onChange={(e) =>
              change({
                ...value,
                symbols: e.target.value.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean),
              })
            }
          />
        </label>

        <label className="rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5 text-xs">
          <span className="block text-[10px] text-ink-tertiary">{qtr("Primary Source", "主行情源")}</span>
          <select
            className="mt-0.5 w-full bg-transparent text-xs font-semibold text-ink outline-none"
            value={value.source}
            disabled={disabled}
            onChange={(e) => change({ ...value, source: e.target.value })}
          >
            <option value="binance">Binance</option>
            <option value="hyperliquid">Hyperliquid</option>
          </select>
        </label>

        <label className="rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5 text-xs">
          <span className="block text-[10px] text-ink-tertiary">{qtr("Default Period", "默认 K 线周期")}</span>
          <select
            className="mt-0.5 w-full bg-transparent font-mono text-xs font-semibold text-ink outline-none"
            value={value.period}
            disabled={disabled}
            onChange={(e) => change({ ...value, period: e.target.value })}
          >
            {PERIODS.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
        </label>

        <label className="rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5 text-xs">
          <span className="block text-[10px] text-ink-tertiary">{qtr("Backtest Window", "回测窗口模式")}</span>
          <select
            className="mt-0.5 w-full bg-transparent text-xs font-semibold text-ink outline-none"
            value={value.windowMode}
            disabled={disabled}
            onChange={(e) =>
              change({
                ...value,
                windowMode: e.target.value,
                startDate: "",
                endDate: "",
                recentDays: e.target.value === "LAST_N_DAYS" ? 30 : null,
                recentHours: e.target.value === "LAST_N_HOURS" ? 72 : null,
              })
            }
          >
            <option value="LAST_N_DAYS">{qtr("Last N Days", "近 N 天")}</option>
            <option value="LAST_N_HOURS">{qtr("Last N Hours", "近 N 小时")}</option>
            <option value="FIXED_DATE">{qtr("Fixed Dates", "固定日期区间")}</option>
          </select>
        </label>

        <label className="rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5 text-xs">
          <span className="block text-[10px] text-ink-tertiary">{qtr("Risk Style", "风险风格")}</span>
          <select
            className="mt-0.5 w-full bg-transparent text-xs font-semibold text-ink outline-none"
            value={value.risk}
            disabled={disabled}
            onChange={(e) => change({ ...value, risk: e.target.value })}
          >
            <option value="保守">{qtr("Conservative", "保守")}</option>
            <option value="平衡">{qtr("Balanced", "平衡")}</option>
            <option value="激进">{qtr("Aggressive", "激进")}</option>
          </select>
        </label>

        <label className="rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5 text-xs">
          <span className="block text-[10px] text-ink-tertiary">{qtr("Factor Selection", "因子选择方式")}</span>
          <select
            className="mt-0.5 w-full bg-transparent text-xs font-semibold text-ink outline-none"
            value={value.selection}
            disabled={disabled}
            onChange={(e) => change({ ...value, selection: e.target.value })}
          >
            <option value="AUTO">{qtr("AI Auto Select", "AI 自动优选")}</option>
            <option value="MANUAL">{qtr("Manual Pick", "手动指定")}</option>
          </select>
        </label>
      </div>

      <div className="grid gap-2 sm:grid-cols-3">
        <label className="rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5 text-xs">
          <span className="block text-[10px] text-ink-tertiary">{qtr("Default Topic", "默认研究课题")}</span>
          <select
            className="mt-0.5 w-full bg-transparent text-xs font-semibold text-ink outline-none"
            value={value.topicKey}
            disabled={disabled}
            onChange={(e) => {
              const nextKey = e.target.value;
              change({
                ...value,
                topicKey: nextKey,
                factorCombinations: [{ period: value.period, factors: topicMap[nextKey]?.allowed_factor_names ?? [] }],
              });
            }}
          >
            {topics.map((item) => (
              <option key={item.key} value={item.key}>{item.name}</option>
            ))}
          </select>
        </label>

        {value.windowMode === "FIXED_DATE" ? (
          <>
            <label className="rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5 text-xs">
              <span className="block text-[10px] text-ink-tertiary">{qtr("Start Date", "开始日期")}</span>
              <input
                type="date"
                className="mt-0.5 w-full bg-transparent font-mono text-xs text-ink outline-none"
                value={value.startDate}
                disabled={disabled}
                onChange={(e) => change({ ...value, startDate: e.target.value })}
              />
            </label>
            <label className="rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5 text-xs">
              <span className="block text-[10px] text-ink-tertiary">{qtr("End Date", "结束日期")}</span>
              <input
                type="date"
                className="mt-0.5 w-full bg-transparent font-mono text-xs text-ink outline-none"
                value={value.endDate}
                disabled={disabled}
                onChange={(e) => change({ ...value, endDate: e.target.value })}
              />
            </label>
          </>
        ) : (
          <label className="rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5 text-xs sm:col-span-2">
            <span className="block text-[10px] text-ink-tertiary">
              {value.windowMode === "LAST_N_DAYS" ? qtr("Recent Days", "回测最近天数") : qtr("Recent Hours", "回测最近小时数")}
            </span>
            <input
              type="number"
              min={1}
              max={value.windowMode === "LAST_N_DAYS" ? 180 : 4320}
              className="mt-0.5 w-full bg-transparent font-mono text-xs font-semibold text-ink outline-none"
              value={(value.windowMode === "LAST_N_DAYS" ? value.recentDays : value.recentHours) ?? ""}
              disabled={disabled}
              onChange={(e) =>
                change({
                  ...value,
                  [value.windowMode === "LAST_N_DAYS" ? "recentDays" : "recentHours"]: e.target.value ? Number(e.target.value) : null,
                })
              }
            />
          </label>
        )}
      </div>

      <label className="flex min-h-0 flex-1 flex-col rounded-lg border border-hairline bg-inset/70 px-2.5 py-1.5 text-xs">
        <span className="mb-1 block text-[10px] text-ink-tertiary">{qtr("Default Research Goal", "默认研究目标")}</span>
        <textarea
          rows={3}
          value={value.goal}
          disabled={disabled}
          onChange={(e) => change({ ...value, goal: e.target.value })}
          placeholder={qtr("Describe target drawdown, ICIR, turnover, and alpha objective...", "描述最大回撤约束、ICIR、换手与策略研究方向…")}
          className="min-h-14 flex-1 resize-none bg-transparent text-xs leading-relaxed text-ink outline-none placeholder:text-ink-tertiary"
        />
      </label>
    </div>
  );
}
