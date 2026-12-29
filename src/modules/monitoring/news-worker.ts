import { newsWorkerState, workerState } from "../../../shared/project-monitoring";
import { t } from "@/lib/i18n";

export function workerStatusLabel(worker: Parameters<typeof workerState>[0] & Parameters<typeof newsWorkerState>[0]) {
  const status = workerState(worker);
  if (status) return t(`monitoring.worker.${status}`);
  const state = newsWorkerState(worker);
  if (state) return t(`monitoring.news.${state}`, worker.counters);
}
