import { QuantPagination } from "./quant-ui";
import { useRecordPage, setQuantParams } from "./record-navigation";
import { useRef, useState } from "react";
import type { QuantClassicBacktestDetail, QuantClassicBacktestSummary, QuantClassicBinding } from "../../../shared/quant-classic";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";

const ITEMS = ["items"] as const;
const CONTROL = "min-h-11 rounded-lg border border-hairline bg-card px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50";

export function ClassicBacktestPanel({ accountId, onSelectJob }: { accountId: number; onSelectJob?: (id: string) => void }) {
  const [revision, refresh] = useState(0);
  const [bindingId, setBindingId] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [initialBalance, setInitialBalance] = useState("10000");
  const [slippagePercent, setSlippagePercent] = useState("0.05");
  const [feeRate, setFeeRate] = useState("0.04");
  const runPage=useRecordPage("run",()=>setQuantParams({log_page:1}));
  const logPage=useRecordPage("log");
  const runId=runPage.id;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const lastRequest = useRef<{ signature: string; key: string } | undefined>(undefined);
  const scope = { account_id: String(accountId) };
  const bindingsQuery = useQuantQuery<{ state: string; items: QuantClassicBinding[] }>(
    "/api/quant/strategy/classic-bindings?" + new URLSearchParams(scope), revision, ITEMS);
  const historyQuery = useQuantQuery<{ state: string; items: QuantClassicBacktestSummary[]; total: number }>(
    "/api/quant/strategy/classic-backtests?" + new URLSearchParams({ ...scope, limit:String(runPage.pageSize), offset:String(runPage.offset) }), revision, ITEMS);
  const bindings = bindingsQuery?.data?.items ?? [];
  const selectedBinding = bindings.find((item) => String(item.id) === bindingId) ?? bindings[0];
  const runs = historyQuery?.data?.items ?? [];
  const selectedRun = runs.find((item) => String(item.id) === runId) ?? runs[0];
  const detailQuery = useQuantQuery<QuantClassicBacktestDetail>(
    selectedRun ? "/api/quant/strategy/classic-backtest?" + new URLSearchParams({
      ...scope, run_id: String(selectedRun.id), limit:String(logPage.pageSize), offset:String(logPage.offset),
    }) : null, revision, ITEMS);
  const detail = detailQuery?.data;
  const dates = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "short", timeStyle: "short" });
  const numbers = new Intl.NumberFormat(intlLocale(), { maximumFractionDigits: 4 });
  const formatDate = (value: string | null) => value && Number.isFinite(Date.parse(value)) ? dates.format(Date.parse(value)) : "—";

  async function submit() {
    if (!selectedBinding || !startDate || !endDate) return;
    const startMs = Date.parse(startDate);
    const endMs = Date.parse(endDate);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      setMessage(t("classic.invalidWindow"));
      return;
    }
    const payload = {
      account_id: accountId,
      binding_id: selectedBinding.id,
      start_time_ms: startMs,
      end_time_ms: endMs,
      initial_balance: Number(initialBalance),
      slippage_percent: Number(slippagePercent),
      fee_rate: Number(feeRate),
    };
    const signature = JSON.stringify(payload);
    const attempt = lastRequest.current?.signature === signature ? lastRequest.current : { signature, key: crypto.randomUUID() };
    lastRequest.current = attempt;
    setBusy(true);
    setMessage("");
    try {
      const reply = await api<{ state: string; job_id?: string; reason?: string }>("/api/quant/strategy/classic-backtest", {
        method: "POST", body: JSON.stringify({ ...payload, request_key: attempt.key }), timeoutMs: 40_000,
      });
      if ("reason" in reply && reply.reason) {
        setMessage(reply.reason);
      } else {
        lastRequest.current = undefined;
        setMessage(reply.state + (reply.job_id ? " · " + reply.job_id : ""));
        if (reply.job_id && onSelectJob) onSelectJob(reply.job_id);
        refresh((value) => value + 1);
      }
    } catch (error) {
      setMessage(error instanceof ApiError ? error.message : t("quant.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  return <section className="space-y-3 rounded-lg border border-hairline p-3">
    <p className="text-xs text-ink-secondary">{t("classic.evidence")}</p>
    {(bindingsQuery?.error || historyQuery?.error || detailQuery?.error) &&
      <p role="alert" className="text-danger">{bindingsQuery?.error ?? historyQuery?.error ?? detailQuery?.error}</p>}
    {(!bindingsQuery || !historyQuery) && <p role="status" className="text-ink-secondary">{t("factor.loading")}</p>}
    {bindingsQuery?.data && !bindings.length && <p className="text-ink-secondary">{t("classic.noBindings")}</p>}
    {selectedBinding && <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <div className="flex flex-wrap gap-2">
        <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("classic.binding")}
          <select className={CONTROL} value={selectedBinding.id} disabled={busy} onChange={(event) => setBindingId(event.target.value)}>
            {bindings.map((item) => <option key={item.id} value={item.id}>
              {item.name} · {item.exchange ?? "hyperliquid"} · #{item.id}
            </option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("classic.start")}
          <input type="datetime-local" className={CONTROL} required value={startDate} disabled={busy}
            onChange={(event) => setStartDate(event.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("classic.end")}
          <input type="datetime-local" className={CONTROL} required value={endDate} disabled={busy}
            onChange={(event) => setEndDate(event.target.value)} />
        </label>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("classic.initialBalance")}
          <input type="number" step="any" min="0.01" className={CONTROL + " w-28"} required value={initialBalance} disabled={busy}
            onChange={(event) => setInitialBalance(event.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("classic.slippage")}
          <input type="number" step="any" min="0" max="99.99" className={CONTROL + " w-24"} required value={slippagePercent} disabled={busy}
            onChange={(event) => setSlippagePercent(event.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("classic.feeRate")}
          <input type="number" step="any" min="0" max="99.99" className={CONTROL + " w-24"} required value={feeRate} disabled={busy}
            onChange={(event) => setFeeRate(event.target.value)} />
        </label>
        <button type="submit" className={CONTROL + " hover:bg-raised"} disabled={busy || !startDate || !endDate}>
          {t("classic.submit")}
        </button>
      </div>
    </form>}
    {message && <p role="status" className="break-words">{message}</p>}
    {historyQuery?.data && <QuantPagination {...runPage.pager} total={historyQuery.data.total}/>}
    {historyQuery?.data && !runs.length && <p className="text-ink-secondary">{t("classic.empty")}</p>}
    {selectedRun && <>
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-secondary">{t("classic.history")}
        <select className={CONTROL + " max-w-full"} value={selectedRun.id} onChange={(event) => setQuantParams({run_id:event.target.value,log_page:1})}>
          {runs.map((item) => <option key={item.id} value={item.id}>
            #{item.id} · {formatDate(item.created_at)} · {item.exchange} · {item.status}
          </option>)}
        </select>
      </label>
      {detail?.item && <dl className="grid grid-cols-2 gap-2 rounded-lg border border-hairline p-3 tabular-nums sm:grid-cols-3">
        <div><dt className="text-xs text-ink-secondary">{t("strategy.netPnL")}</dt><dd>{detail.item.total_pnl != null ? numbers.format(detail.item.total_pnl) : "—"}</dd></div>
        <div><dt className="text-xs text-ink-secondary">{t("strategy.netReturn")}</dt><dd>{detail.item.total_pnl_percent != null ? numbers.format(detail.item.total_pnl_percent) + "%" : "—"}</dd></div>
        <div><dt className="text-xs text-ink-secondary">{t("strategy.drawdown")}</dt><dd>{detail.item.max_drawdown_percent != null ? numbers.format(detail.item.max_drawdown_percent) + "%" : "—"}</dd></div>
        <div><dt className="text-xs text-ink-secondary">{t("strategy.replayTrades")}</dt><dd>{detail.item.total_trades ?? "—"}</dd></div>
        <div><dt className="text-xs text-ink-secondary">{t("classic.triggers")}</dt><dd>{detail.item.total_triggers ?? "—"}</dd></div>
        <div><dt className="text-xs text-ink-secondary">{t("classic.winRate")}</dt><dd>{detail.item.win_rate != null ? numbers.format(detail.item.win_rate) + "%" : "—"}</dd></div>
      </dl>}
      {detail && detail.total>0 && <details key={selectedRun.id} open>
        <summary className="cursor-pointer py-2 font-medium">{t("classic.logs")} ({detail.total})</summary>
        <QuantPagination {...logPage.pager} total={detail.total}/>
        <ul className="divide-y divide-hairline text-xs">
          {detail.items.map((log) => <li key={log.id} className="break-words py-1" translate="no">
            #{log.trigger_index} · {formatDate(log.trigger_time)} · {log.symbol ?? "—"} · {log.trigger_type} · {log.decision_action ?? "hold"}
            {log.realized_pnl!=null ? " · pnl=" + numbers.format(log.realized_pnl) : ""}
            {log.execution_error ? " · " + log.execution_error : ""}
          </li>)}
        </ul>
      </details>}
    </>}
  </section>;
}
