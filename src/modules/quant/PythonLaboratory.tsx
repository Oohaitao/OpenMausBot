import { useState } from "react";
import type { QuantPythonDetail, QuantPythonHistory } from "../../../shared/quant-strategy";
import { intlLocale, t } from "@/lib/i18n";
import { useQuantQuery } from "./query";
import { api, ApiError } from "@/state/api";

const ITEMS = ["items"] as const;
const NO_LISTS = [] as const;
const STATES = ["ALL", "RUNNING", "COMPLETED", "FAILED"] as const;
const STATE_LABELS = { ALL: "strategy.pythonState.ALL", RUNNING: "strategy.pythonState.RUNNING",
  COMPLETED: "strategy.pythonState.COMPLETED", FAILED: "strategy.pythonState.FAILED" } as const;
const PAGE_SIZE = 40;
const DOWNLOADABLE = new Set(["research.py", "manifest.json", "result.json", "stdout.log", "stderr.log", "done.json", "diagnostics.json"]);
const CONTROL = "min-h-11 rounded-lg border border-hairline bg-card px-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60";

export function PythonLaboratory({ accountId, revision }: { accountId: number; revision: number }) {
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [state, setState] = useState<typeof STATES[number]>("ALL");
  const [offset, setOffset] = useState(0);
  const [experiment, setExperiment] = useState("");
  const [localRevision, refresh] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState("");
  const scope = { account_id: String(accountId) };
  const history = useQuantQuery<QuantPythonHistory>("/api/quant/strategy/python-lab?" + new URLSearchParams({
    ...scope, offset: String(offset), limit: String(PAGE_SIZE), query: search, state,
  }), revision + localRevision, ITEMS, 15_000);
  const data = history?.data;
  const selected = data?.items.find((item) => item.id === experiment);
  const detail = useQuantQuery<QuantPythonDetail>(selected ? "/api/quant/strategy/python-experiment?" + new URLSearchParams({
    ...scope, experiment_id: selected.id,
  }) : null, revision + localRevision, NO_LISTS);
  const evidence = detail?.data;
  const dates = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "short", timeStyle: "short" });
  async function hide(experimentId: string) {
    setDownloading(true);
    setDownloadError("");
    try {
      const reply = await api<{ deleted?: boolean; reason?: string }>("/api/quant/strategy/python-experiment-hide", {
        method: "POST", body: JSON.stringify({ account_id: accountId, experiment_id: experimentId }),
      });
      if (reply.reason) setDownloadError(reply.reason);
      else {
        setExperiment("");
        refresh((value) => value + 1);
      }
    } catch (error) {
      setDownloadError(error instanceof ApiError ? error.message : t("quant.unavailable"));
    } finally {
      setDownloading(false);
    }
  }
  async function download(name: string, experimentId: string) {
    setDownloading(true);
    setDownloadError("");
    try {
      const artifact = await api<{ name: string; content_base64: string }>("/api/quant/strategy/python-artifact?" +
        new URLSearchParams({ ...scope, experiment_id: experimentId, name }), { timeoutMs: 40_000 });
      const binary = atob(artifact.content_base64);
      const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = artifact.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch (error) {
      setDownloadError(error instanceof ApiError ? error.message : t("strategy.pythonArtifactUnavailable"));
    } finally {
      setDownloading(false);
    }
  }
  return <div className="space-y-3 text-sm">
    <p className="text-xs text-ink-secondary">{t("strategy.pythonEvidenceOnly")}</p>
    <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); setSearch(query); setOffset(0); setExperiment(""); }}>
      <label className="flex flex-col gap-1 text-xs text-ink-secondary">{t("strategy.pythonSearch")}
        <input value={query} maxLength={200} className={CONTROL} onChange={(event) => setQuery(event.target.value)} />
      </label>
      <button type="submit" className={CONTROL}>{t("strategy.pythonSearch")}</button>
      <select aria-label={t("strategy.pythonState")} className={CONTROL} value={state}
        onChange={(event) => { setState(event.target.value as typeof state); setOffset(0); setExperiment(""); }}>
        {STATES.map((item) => <option key={item} value={item}>{t(STATE_LABELS[item])} {data ? "(" + data.counts[item] + ")" : ""}</option>)}
      </select>
    </form>
    {history?.error && <p role="alert" className="text-danger">{history.error}</p>}
    {detail?.error && <p role="alert" className="text-danger">{detail.error}</p>}
    {!data && !history?.error && <p role="status" className="text-ink-secondary">{t("factor.loading")}</p>}
    {data && <>
      <p className="text-xs text-ink-secondary">{t("strategy.pythonPending", { count: data.pending_research_count })}</p>
      {data.items.length ? <ul className="divide-y divide-hairline rounded-lg border border-hairline px-3">
        {data.items.map((item) => <li className="py-2" key={item.id}>
          <button className={CONTROL + " w-full text-start"} aria-pressed={experiment === item.id}
            onClick={() => setExperiment(item.id)}>{item.title ?? item.symbol ?? item.id} · {item.state}</button>
          <p className="mt-1 break-words text-xs text-ink-secondary">{dates.format(new Date(item.created_at))} · {item.description ?? ""} {item.error_code ?? ""}</p>
        </li>)}
      </ul> : <p className="text-ink-secondary">{t("strategy.pythonEmpty")}</p>}
      <div className="flex flex-wrap gap-2">
        <button className={CONTROL} disabled={offset === 0} onClick={() => { setOffset(Math.max(0, offset - PAGE_SIZE)); setExperiment(""); }}>{t("strategy.previous")}</button>
        <button className={CONTROL} disabled={data.next_offset === null} onClick={() => { if (data.next_offset !== null) { setOffset(data.next_offset); setExperiment(""); } }}>{t("strategy.next")}</button>
      </div>
    </>}
    {selected && !detail && <p role="status" className="text-ink-secondary">{t("factor.loading")}</p>}
    {evidence && <section className="space-y-3 rounded-lg border border-hairline p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-medium">{t("strategy.pythonDetail")} · {evidence.state}</h4>
        {!["QUEUED", "REQUESTED", "RUNNING"].includes(evidence.state) &&
          <button type="button" className={CONTROL} disabled={downloading} onClick={() => void hide(evidence.id)}>
            {t("strategy.pythonHide")}
          </button>}
      </div>
      <dl className="grid gap-2 break-all text-xs sm:grid-cols-2">
        {Object.entries({ experiment: evidence.id, job: evidence.job_id, parent: evidence.parent_experiment_id,
          code_sha256: evidence.code_sha256, dataset_sha256: evidence.dataset_sha256,
          python_runtime_hash: evidence.python_runtime_hash, exit_code: evidence.exit_code, wall_seconds: evidence.wall_seconds,
          error: evidence.error_code }).map(([name, value]) => <div key={name}>
          <dt className="text-ink-secondary" translate="no">{name}</dt><dd>{value ?? "—"}</dd>
        </div>)}
      </dl>
      {evidence.artifact_manifest_json.capability && <dl className="grid gap-2 rounded-lg border border-hairline p-3 break-all text-xs sm:grid-cols-2">
        <div>
          <dt className="text-ink-secondary">{t("execution.capabilityVersion")}</dt>
          <dd>{[evidence.artifact_manifest_json.capability.capability_id, evidence.artifact_manifest_json.capability.schema_version,
            evidence.artifact_manifest_json.capability.market_type].filter(Boolean).join(" · ")}</dd>
        </div>
        <div><dt className="text-ink-secondary">{t("execution.inputSignature")}</dt><dd>{evidence.artifact_manifest_json.capability.input_signature}</dd></div>
      </dl>}
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-raised p-3 text-xs">{JSON.stringify(evidence.result_summary_json, null, 2)}</pre>
      <details><summary className="cursor-pointer">{t("strategy.pythonContext")}</summary>
        <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words bg-raised p-3 text-xs">{JSON.stringify(evidence.context, null, 2)}</pre>
      </details>
      {Object.entries(evidence.previews).map(([name, content]) => <details key={name} open={name === "research.py"}>
        <summary className="cursor-pointer" translate="no">{name}</summary>
        <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-words bg-raised p-3 text-xs">{content ?? t("strategy.pythonArtifactUnavailable")}</pre>
      </details>)}
      <details><summary className="cursor-pointer">{t("strategy.pythonArtifacts")}</summary>
        <ul className="space-y-2">
          {[...new Set([...(evidence.previews["research.py"] !== null ? ["research.py"] : []),
            ...(evidence.artifact_manifest_json.artifacts ?? []).map((item) => item.name)])].filter((name) => DOWNLOADABLE.has(name))
            .map((name) => <li key={name} className="flex flex-wrap items-center gap-2">
              <span translate="no">{name}</span>
              <button type="button" className={CONTROL} disabled={downloading}
                onClick={() => void download(name, evidence.id)}>{t("strategy.pythonDownload")}</button>
            </li>)}
        </ul>
        {downloadError && <p role="alert" className="text-danger">{downloadError}</p>}
      </details>
    </section>}
  </div>;
}
