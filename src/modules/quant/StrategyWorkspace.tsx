import { useRef, useState } from "react";
import type { QuantStrategyDraftResult, QuantStrategyTemplate, QuantStrategyVersion } from "../../../shared/quant-strategy";
import { intlLocale, t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import { useQuantQuery } from "./query";
import { StrategyInitializations } from "./StrategyInitializations";
import { StrategyEvidence } from "./StrategyEvidence";
import { StrategyResearchHistory } from "./StrategyResearchHistory";
import { quantAccountId } from "./location";

const LIST = ["items"] as const;
const PAGE_SIZE = 20;
const SECTION = "space-y-3 rounded-xl border border-hairline bg-card p-4";
const CONTROL = "min-h-11 rounded-lg border border-hairline bg-card px-3 text-sm text-ink hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60";

export function StrategyWorkspace() {
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState(0);
  const [selectedId, setSelectedId] = useState("");
  const [template, setTemplate] = useState<string>();
  const [definition, setDefinition] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<number>();
  const [failure, setFailure] = useState("");
  const [issues, setIssues] = useState<Array<{ field: string; message: string }>>([]);
  const [showInitializations, setShowInitializations] = useState(false);
  const [showResearch, setShowResearch] = useState(false);
  const [showEvidence, setShowEvidence] = useState(()=>Boolean(quantAccountId()));
  const draftRequest = useRef<{ signature: string; id: string } | undefined>(undefined);
  const templates = useQuantQuery<{ items: QuantStrategyTemplate[] }>("/api/quant/strategy/templates", revision, LIST);
  const versions = useQuantQuery<{ items: QuantStrategyVersion[]; total: number }>(
    "/api/quant/strategy/versions?offset=" + page * PAGE_SIZE + "&limit=" + PAGE_SIZE, revision, LIST);
  const selected = versions?.data?.items.find((item) => item.id === selectedId);
  const dates = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "short" });
  const numbers = new Intl.NumberFormat(intlLocale());

  function loadDraft(item: QuantStrategyVersion, derive: boolean) {
    setTemplate(derive ? item.template_id : undefined);
    setDefinition(JSON.stringify(item.definition, null, 2));
    setSaved(undefined);
    setFailure("");
    setIssues([]);
  }

  async function save() {
    setFailure("");
    setSaved(undefined);
    setIssues([]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(definition);
    } catch {
      setFailure(t("strategy.invalidJson"));
      return;
    }
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
      setFailure(t("strategy.invalidJson"));
      return;
    }
    const signature = JSON.stringify({ template, parsed });
    const request = draftRequest.current?.signature === signature ? draftRequest.current : { signature, id: crypto.randomUUID() };
    draftRequest.current = request;
    setSaving(true);
    try {
      const reply = await api<QuantStrategyDraftResult>("/api/quant/strategy/draft", {
        method: "POST", body: JSON.stringify({ template_id: template, definition: parsed, request_id: request.id }),
      });
      if (reply.state === "UNAVAILABLE") {
        setFailure(t("strategy.saveError", { reason: reply.reason }));
        setIssues(reply.issues ?? []);
        return;
      }
      draftRequest.current = undefined;
      setSaved(reply.item.version);
      setSelectedId(reply.item.id);
      setPage(0);
      setRevision((value) => value + 1);
    } catch (error) {
      setFailure(error instanceof ApiError ? error.message : t("quant.unavailable"));
    } finally {
      setSaving(false);
    }
  }

  return <section className="mx-auto max-w-7xl space-y-4">
    <h2 className="text-lg font-semibold text-ink">{t("strategy.title")}</h2>
    <details className={SECTION}>
      <summary className="cursor-pointer font-semibold">{t("strategy.templates")}</summary>
      {templates?.error && <p role="alert" className="text-sm text-danger">{templates.error}</p>}
      {templates?.data && <ul className="grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-4">
        {templates.data.items.map((item) => <li key={item.code} className="min-w-0 rounded-lg border border-hairline p-3">
          <p>{item.name}</p><p className="break-all text-xs text-ink-secondary" translate="no">{item.code}</p>
        </li>)}
      </ul>}
    </details>
    <details className={SECTION} onToggle={(event) => setShowInitializations(event.currentTarget.open)}>
      <summary className="cursor-pointer font-semibold">{t("strategy.initializations")}</summary>
      {showInitializations && <StrategyInitializations revision={revision} />}
    </details>
    <details className={SECTION} onToggle={(event) => setShowResearch(event.currentTarget.open)}>
      <summary className="cursor-pointer font-semibold">{t("strategy.researchHistory")}</summary>
      {showResearch && <StrategyResearchHistory revision={revision} />}
    </details>
    <details className={SECTION} open={showEvidence} onToggle={(event) => setShowEvidence(event.currentTarget.open)}>
      <summary className="cursor-pointer font-semibold">{t("strategy.evidence")}</summary>
      {showEvidence && <StrategyEvidence revision={revision} versionId={selected?.id} />}
    </details>
    <section className={SECTION}>
      <h3 className="font-semibold text-ink">{t("strategy.versions")}</h3>
      {versions?.error && <p role="alert" className="text-sm text-danger">{versions.error}</p>}
      {!versions && <p role="status" className="text-sm text-ink-secondary">{t("factor.loading")}</p>}
      {versions?.data && (versions.data.items.length ? <>
        <ul className="divide-y divide-hairline">
          {versions.data.items.map((item) => {
            const timestamp = Date.parse(item.created_at);
            return <li key={item.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
              <button type="button" className={CONTROL + " min-w-0 break-all"} aria-pressed={item.id === selectedId}
                onClick={() => setSelectedId(item.id)}>{item.definition.name} · {t("strategy.version", { number: item.version })}</button>
              <span translate="no">{item.state}</span>
              {Number.isFinite(timestamp) && <time dateTime={item.created_at} className="text-xs text-ink-secondary">{dates.format(timestamp)}</time>}
            </li>;
          })}
        </ul>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={CONTROL} disabled={page === 0} onClick={() => setPage(page - 1)}>{t("strategy.previous")}</button>
          <p className="text-sm tabular-nums">{numbers.format(page + 1)} / {numbers.format(Math.ceil(versions.data.total / PAGE_SIZE))}</p>
          <button type="button" className={CONTROL} disabled={(page + 1) * PAGE_SIZE >= versions.data.total}
            onClick={() => setPage(page + 1)}>{t("strategy.next")}</button>
        </div>
      </> : <p className="text-sm text-ink-secondary">{t("strategy.versionsEmpty")}</p>)}
      {selected && <div className="space-y-2 rounded-lg border border-hairline p-3">
        <p className="break-all text-xs text-ink-secondary" translate="no">{selected.definition_hash}</p>
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-raised p-3 text-xs">{JSON.stringify(selected.definition, null, 2)}</pre>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={CONTROL} disabled={saving} onClick={() => loadDraft(selected, true)}>{t("strategy.derive")}</button>
          <button type="button" className={CONTROL} disabled={saving} onClick={() => loadDraft(selected, false)}>{t("strategy.copy")}</button>
        </div>
      </div>}
    </section>
    <form className={SECTION} onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <h3 className="font-semibold text-ink">{t(template ? "strategy.derive" : "strategy.newDraft")}</h3>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("strategy.definition")}
        <textarea name="definition" rows={12} spellCheck={false} autoComplete="off" value={definition} disabled={saving}
          onChange={(event) => setDefinition(event.target.value)}
          className="rounded-lg border border-hairline bg-card p-3 font-mono text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus" />
      </label>
      <button type="submit" className={CONTROL} disabled={saving || !definition.trim()}>
        {t(saving ? "strategy.saving" : "strategy.save")}
      </button>
      {template && <button type="button" className={CONTROL + " ms-2"} disabled={saving}
        onClick={() => setTemplate(undefined)}>{t("strategy.newDraft")}</button>}
      {saved !== undefined && <p role="status" className="text-sm">{t("strategy.saved", { number: saved })}</p>}
      {failure && <div role="alert" className="text-sm text-danger">
        <p>{failure}</p>
        {!!issues.length && <ul>{issues.map((issue, index) => <li key={index} className="break-words">{issue.field} · {issue.message}</li>)}</ul>}
      </div>}
    </form>
  </section>;
}
