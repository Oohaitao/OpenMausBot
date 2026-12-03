export const PROJECT_STORE_IDS = ["postgres", "clickhouse", "redis"] as const;
export const PROJECT_WORKER_IDS = ["worker", "researchWorker", "matchingWorker", "shadowCycleWorker", "liveCycleWorker", "shadowRiskWorker", "liveReconciliationWorker", "liveRiskObservationWorker", "newsWorker", "signalWorker", "factorWorker", "memoryWorker"] as const;
export type ProjectServiceId = "bot" | "quant" | "gbrain" | typeof PROJECT_STORE_IDS[number] | typeof PROJECT_WORKER_IDS[number];
export type ServiceStatus = "available" | "notConfigured" | "unavailable" | "unknown";

export interface ProjectServiceStatus {
  id: ProjectServiceId;
  status: ServiceStatus;
  latencyMs?: number;
  observedAt?: number;
  counters?: Record<string,number>;
  errorCode?: string|null;
}

export interface ProjectMonitoring {
  observedAt: string;
  services: ProjectServiceStatus[];
  host?: {
    placement: "bot";
    cpus: number;
    load1: number | null;
    totalBytes: number;
    availableBytes: number;
    rssBytes: number;
    disk: { totalBytes: number; freeBytes: number } | null;
    containers: ServiceStatus;
    network: ServiceStatus;
    containerCounts?: { total: number; running: number; stopped: number; unhealthy: number };
    networkInterfaces?: { name: string; receivedBytes: number; transmittedBytes: number }[];
  };
}
