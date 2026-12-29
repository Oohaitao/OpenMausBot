import { useEffect, useRef, useState } from "react";
import { RotateCw } from "lucide-react";
import type { ProjectMonitoring, ProjectServiceId, ServiceStatus } from "../../../shared/project-monitoring";
import { StatusDot } from "@/components/SettingsPrimitives";
import { TOOL_PAGE_TITLE, ToolPage, ToolPageActions, ToolPageHeader } from "@/components/ToolPageShell";
import { intlLocale, t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { api, snapshotArrays } from "@/state/api";
import { useStoreDispatch } from "@/state/store-select";
import { workerStatusLabel } from "./news-worker";

const SERVICE: Record<ProjectServiceId, LocaleKey> = {
  bot: "monitoring.service.bot", quant: "monitoring.service.quant", worker: "monitoring.service.worker",
  researchWorker: "monitoring.service.researchWorker", matchingWorker: "monitoring.service.matchingWorker",
  shadowCycleWorker: "monitoring.service.shadowCycleWorker", shadowRiskWorker: "monitoring.service.shadowRiskWorker",
  liveCycleWorker: "monitoring.service.liveCycleWorker",
  liveReconciliationWorker: "monitoring.service.liveReconciliationWorker",
  liveRiskObservationWorker: "monitoring.service.liveRiskObservationWorker",
  newsWorker: "monitoring.service.newsWorker", signalWorker: "monitoring.service.signalWorker",
  factorWorker: "monitoring.service.factorWorker", memoryWorker: "monitoring.service.memoryWorker",
  gbrain: "monitoring.service.gbrain", postgres: "monitoring.service.postgres", clickhouse: "monitoring.service.clickhouse", redis: "monitoring.service.redis",
};
const STATE: Record<ServiceStatus, LocaleKey> = {
  available: "monitoring.state.available", notConfigured: "monitoring.state.notConfigured",
  unavailable: "monitoring.state.unavailable", unknown: "monitoring.state.unknown",
};

export function ProjectMonitoringPage() {
  const dispatch = useStoreDispatch();
  const back = useRef<HTMLButtonElement>(null);
  const [revision, refresh] = useState(0);
  const [result, setResult] = useState<{ revision: number; data?: ProjectMonitoring }>();
  const busy = result?.revision !== revision;
  const data = result?.data;
  const locale = intlLocale();
  const time = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" });
  const duration = new Intl.NumberFormat(locale, { style: "unit", unit: "millisecond", unitDisplay: "short" });
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const bytes = new Intl.NumberFormat(locale, { style: "unit", unit: "gigabyte", maximumFractionDigits: 1 });
  const size = (value: number) => bytes.format(value / 1_000_000_000);

  useEffect(() => { back.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const controller = new AbortController();
    void api<ProjectMonitoring>("/api/project-monitoring", { signal: controller.signal, timeoutMs: 40_000 }).then((value) => {
      if (!controller.signal.aborted) setResult({ revision, data: snapshotArrays(value, "services") });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ revision });
    });
    return () => controller.abort();
  }, [revision]);


  return <ToolPage label={t("monitoring.title")}>
    <ToolPageHeader backLabel={t("settings.backTo")} backRef={back} onBack={() => {
      dispatch({ type: "showChat" });
      dispatch({ type: "toggleAppSettings", open: true, section: "overview" });
    }}>
      <h1 className={TOOL_PAGE_TITLE}>{t("monitoring.title")}</h1>
      <ToolPageActions><button type="button" disabled={busy} onClick={() => refresh((n) => n + 1)}
        className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-hairline px-3 text-sm text-ink hover:bg-raised focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-60">
        <RotateCw size={15} aria-hidden="true" />{t("monitoring.refresh")}
      </button></ToolPageActions>
    </ToolPageHeader>
    <div className="min-h-0 flex-1 overflow-auto px-4 py-5 sm:px-6">
      <section className="mx-auto max-w-3xl space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-lg font-semibold text-ink">{t("monitoring.services")}</h2>
          {data && <p className="text-xs text-ink-secondary">{t("monitoring.observedAt", { time: time.format(new Date(data.observedAt)) })}</p>}
        </div>
        {busy && <p role="status" className="text-sm text-ink-secondary">{t("monitoring.loading")}</p>}
        {!busy && !data && <p role="alert" className="text-sm text-danger">{t("monitoring.error")}</p>}
        {data && <ul className="divide-y divide-hairline rounded-xl border border-hairline bg-card">
          {data.services.map((service) => <li className="flex min-h-12 flex-wrap items-center gap-x-5 gap-y-1 px-4 py-2" key={service.id}>
            <h3 className="mr-auto text-sm font-medium text-ink">{t(SERVICE[service.id])}</h3>
            <span className="text-sm text-ink-secondary"><StatusDot tone={service.status === "available" ? "success" : service.status === "unavailable" ? "warning" : null} />{workerStatusLabel(service) ?? t(STATE[service.status])}</span>
            {service.latencyMs !== undefined && <span className="text-xs text-ink-secondary tabular-nums">{duration.format(service.latencyMs)}</span>}
            {service.observedAt !== undefined && <time className="text-xs text-ink-secondary">
              {time.format(new Date(service.observedAt * 1000))}
            </time>}
            {service.id !== "newsWorker" && (service.errorCode||Object.keys(service.counters??{}).length>0)&&<div className="basis-full text-xs text-ink-secondary">
              {service.errorCode&&<span className="text-danger">{service.errorCode} </span>}
              {Object.entries(service.counters??{}).map(([key,value])=><span className="mr-3" key={key}>{key}: {number.format(value)}</span>)}
            </div>}
          </li>)}
        </ul>}
        {data?.host && <div className="space-y-3">
          <h2 className="text-lg font-semibold text-ink">{t("monitoring.host")}</h2>
          <dl className="grid grid-cols-1 gap-3 rounded-xl border border-hairline bg-card p-4 sm:grid-cols-2">
            {([
              ["monitoring.hostCpu", number.format(data.host.cpus)],
              ["monitoring.hostLoad", data.host.load1 === null ? t("monitoring.state.unknown") : number.format(data.host.load1)],
              ["monitoring.hostMemory", size(data.host.availableBytes) + " / " + size(data.host.totalBytes)],
              ["monitoring.hostDisk", data.host.disk ? size(data.host.disk.freeBytes) + " / " + size(data.host.disk.totalBytes) : t("monitoring.state.unknown")],
              ["monitoring.hostContainers", t(STATE[data.host.containers])],
              ["monitoring.hostNetwork", t(STATE[data.host.network])],
            ] as const).map(([key, value]) => <div key={key}>
              <dt className="text-xs text-ink-secondary">{t(key)}</dt>
              <dd className="text-sm tabular-nums">{value}</dd>
            </div>)}
          </dl>
          {data.host.containerCounts && <dl className="grid grid-cols-2 gap-3 rounded-xl border border-hairline bg-card p-4 sm:grid-cols-4">
            {([["monitoring.containerTotal", data.host.containerCounts.total],
              ["monitoring.containerRunning", data.host.containerCounts.running],
              ["monitoring.containerOther", data.host.containerCounts.stopped],
              ["monitoring.containerUnhealthy", data.host.containerCounts.unhealthy]] as const).map(([key,value]) =>
              <div key={key}><dt className="text-xs text-ink-secondary">{t(key)}</dt><dd className="text-sm tabular-nums">{number.format(value)}</dd></div>)}
          </dl>}
          {data.host.networkInterfaces && <section className="rounded-xl border border-hairline bg-card p-4">
            <h3 className="text-sm font-medium">{t("monitoring.networkCounters")}</h3>
            <p className="text-xs text-ink-secondary">{t("monitoring.networkScope")}</p>
            <table className="mt-2 w-full text-sm tabular-nums"><thead className="text-xs text-ink-secondary"><tr>
              <th className="text-start">{t("monitoring.networkInterface")}</th><th className="text-end">RX</th><th className="text-end">TX</th>
            </tr></thead><tbody>{data.host.networkInterfaces.map(item=><tr key={item.name}>
              <td>{item.name}</td><td className="text-end">{size(item.receivedBytes)}</td><td className="text-end">{size(item.transmittedBytes)}</td>
            </tr>)}</tbody></table>
          </section>}
        </div>}
      </section>
    </div>
  </ToolPage>;
}
