
import { useState } from "react";
import type { FactorDefinition } from "../../../shared/quant-factors";
import type { QuantPeriod, QuantSource } from "../../../shared/quant-market";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";

const PREFIX = "/api/quant/factors";
const FIELD = "min-h-11 rounded-lg border border-hairline bg-card px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60";
const NO_LISTS = [] as const;

type QualityCheck = { timestamp: number; bars: number; status: string; absolute_difference: number | null; reason?: string };
type Preview = {
  success: true;
  cutoff: number;
  dependencies: string[];
  bars: number;
  items: Array<{ timestamp: number; value: number | null }>;
  quality?: { reference_bars: number; prefix_checks: QualityCheck[]; warmup_checks: QualityCheck[] };
};
type Failure = { success: false; error: string };
type Saved = { success: true; id: number; name: string };
type FunctionGuide = { groups: Record<string, { label: string; label_zh: string; functions: Array<{ name: string; signature: string; example: string }> }> };

export function FactorExpressionEditor({ definition, scope, close, saved }: {
  definition?: FactorDefinition;
  scope?: { source: QuantSource; symbol: string; period: QuantPeriod };
  close: () => void;
  saved: (name: string) => void;
}) {
  const [name, setName] = useState(definition?.name ?? "");
  const [expression, setExpression] = useState(definition?.expression ?? "");
  const [description, setDescription] = useState(definition?.description ?? "");
  const [active, setActive] = useState(definition?.is_active !== false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<Preview>();
  const guide = useQuantQuery<FunctionGuide>(PREFIX + "/expression-functions", 0, NO_LISTS);
  const locale = intlLocale();
  const dates = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
  const numbers = new Intl.NumberFormat(locale, { maximumSignificantDigits: 7 });

  async function preview() {
    if (!scope || busy || !expression.trim()) return;
    setBusy(true);
    setError("");
    setResult(undefined);
    try {
      const reply = await api<Preview | Failure>(PREFIX + "/expression-preview", {
        method: "POST", body: JSON.stringify({ ...scope, expression }), timeoutMs: 40_000,
      });
      if (reply.success) setResult(reply);
      else setError(reply.error);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("factor.expressionFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const reply = await api<Saved | Failure>(PREFIX + "/expression-save", {
        method: "POST", body: JSON.stringify({ id: definition?.custom_id, name, expression, description, is_active: active }), timeoutMs: 40_000,
      });
      if (reply.success) saved(reply.name);
      else setError(reply.error === "FACTOR_IN_USE_BY_STRATEGY" ? t("factor.inUse") : reply.error);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("factor.expressionFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (busy || definition?.custom_id === undefined) return;
    setBusy(true);
    setError("");
    try {
      const reply = await api<Saved | Failure>(PREFIX + "/expression-delete", {
        method: "POST", body: JSON.stringify({ id: definition.custom_id }),
      });
      if (reply.success) saved(reply.name);
      else setError(reply.error === "FACTOR_IN_USE_BY_STRATEGY" ? t("factor.inUse") : reply.error);
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : t("factor.expressionFailed"));
    } finally {
      setBusy(false);
      setConfirmDelete(false);
    }
  }

  return <section className="space-y-3 rounded-xl border border-hairline bg-card p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold text-ink">{t(definition ? "factor.editExpression" : "factor.newExpression")}</h3>
      <button type="button" className={FIELD + " hover:bg-raised"} disabled={busy} onClick={close}>{t("factor.closeExpression")}</button>
    </div>
    <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="grid gap-3 md:grid-cols-2">
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("factor.expressionName")}
          <input name="name" value={name} onChange={(event) => setName(event.target.value)} maxLength={Math.max(80, definition?.name.length ?? 0)} pattern="[A-Za-z][A-Za-z0-9_]*" disabled={busy} className={FIELD} required />
        </label>
        <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("factor.expressionDescription")}
          <input name="description" value={description} onChange={(event) => setDescription(event.target.value)} maxLength={5000} disabled={busy} className={FIELD} />
        </label>
      </div>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("factor.expression")}
        <textarea name="expression" value={expression} onChange={(event) => { setExpression(event.target.value); setResult(undefined); }}
          maxLength={500} disabled={busy} className={FIELD + " py-2 font-mono"} rows={3} spellCheck={false} autoCapitalize="off" required />
      </label>
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input type="checkbox" name="active" checked={active} disabled={busy} onChange={(event) => setActive(event.target.checked)} />
        {t("factor.expressionEnabled")}
      </label>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy || !expression.trim() || !scope} onClick={() => void preview()} className={FIELD + " hover:bg-raised"}>{t("factor.previewExpression")}</button>
        <button type="submit" disabled={busy || !name.trim() || !expression.trim()} className={FIELD + " hover:bg-raised"}>{t("factor.saveExpression")}</button>
        {definition?.custom_id !== undefined &&
          <button type="button" disabled={busy} onClick={() => setConfirmDelete(true)} className={FIELD + " text-danger hover:bg-raised"}>{t("factor.deleteExpression")}</button>}
      </div>
    </form>
    <ConfirmDialog open={confirmDelete} pending={busy} title={t("factor.deleteExpression")}
      body={t("factor.deleteConfirm", { name: definition?.name ?? "" })} confirmLabel={t("factor.deleteExpression")}
      onCancel={() => { if (!busy) setConfirmDelete(false); }} onConfirm={() => void remove()} />
    {busy && <p role="status" className="text-sm text-ink-secondary">{t("factor.materializing")}</p>}
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    {result && <div className="space-y-2 text-sm">
      <p className="text-ink-secondary">{t("factor.previewCutoff", { date: dates.format(result.cutoff * 1000), count: result.bars })}</p>
      {result.dependencies.length > 0 && <p className="break-words font-mono text-xs text-ink-secondary" translate="no">{result.dependencies.join(", ")}</p>}
      {result.quality && <details className="rounded-lg border border-hairline p-2">
        <summary className="cursor-pointer font-medium">{locale.startsWith("zh") ? "历史截断与预热一致性" : "Historical prefix and warm-up checks"}</summary>
        <p className="text-xs text-ink-secondary">{locale.startsWith("zh") ? "仅检查抽样指标值；不代表所有研究信号均不存在未来数据泄漏。" : "Sampled indicator values only; not proof for every research signal."}</p>
        {([ [locale.startsWith("zh") ? "历史截断" : "Prefix", result.quality.prefix_checks], [locale.startsWith("zh") ? "预热长度" : "Warm-up", result.quality.warmup_checks] ] as const).map(([label, checks]) => <div key={label} className="mt-2 text-xs">
          <div className="font-medium">{label}</div>
          {checks.length === 0 && <p className="text-ink-secondary">—</p>}
          {checks.map((item) => <div key={item.timestamp + ":" + item.bars} className="flex flex-wrap gap-2 py-1 tabular-nums"><span>{dates.format(item.timestamp * 1000)}</span><span>{item.bars}</span><span>{item.status}</span><span>{item.absolute_difference == null ? "—" : numbers.format(item.absolute_difference)}</span>{item.reason && <span>{item.reason}</span>}</div>)}
        </div>)}
      </details>}
      <ul className="divide-y divide-hairline">
        {result.items.toReversed().map((item) => <li key={item.timestamp} className="flex justify-between gap-4 py-1.5 tabular-nums">
          <span>{dates.format(item.timestamp * 1000)}</span><span>{item.value === null ? "—" : numbers.format(item.value)}</span>
        </li>)}
      </ul>
    </div>}
    {guide?.data && <details>
      <summary className="cursor-pointer rounded text-sm font-medium text-ink focus-visible:outline-2 focus-visible:outline-focus">{t("factor.functionGuide")}</summary>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        {Object.entries(guide.data.groups).map(([key, group]) => <details key={key} className="rounded-lg border border-hairline p-2">
          <summary className="cursor-pointer text-sm">{locale.startsWith("zh") ? group.label_zh : group.label}</summary>
          <ul className="mt-1 space-y-1 break-words font-mono text-xs" translate="no">{group.functions.map((fn) =>
            <li key={fn.name}><span>{fn.signature}</span><span className="block text-ink-secondary">{fn.example}</span></li>)}</ul>
        </details>)}
      </div>
    </details>}
  </section>;
}
