import { newsWorkerState } from "../../../shared/project-monitoring";
import { t } from "@/lib/i18n";

export function newsWorkerLabel(worker: Parameters<typeof newsWorkerState>[0]) {
  const state = newsWorkerState(worker);
  if (state) return t(`monitoring.news.${state}`, worker.counters);
}
