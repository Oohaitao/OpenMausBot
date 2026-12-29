export const PROJECT_STORE_IDS = ["postgres", "clickhouse", "redis"] as const;
export const PROJECT_WORKER_IDS = ["worker", "researchWorker", "matchingWorker", "shadowCycleWorker", "liveCycleWorker", "shadowRiskWorker", "liveReconciliationWorker", "liveRiskObservationWorker", "newsWorker", "signalWorker", "factorWorker", "memoryWorker"] as const;
export type ProjectServiceId = "bot" | "quant" | "gbrain" | typeof PROJECT_STORE_IDS[number] | typeof PROJECT_WORKER_IDS[number];
export type ServiceStatus = "available" | "notConfigured" | "unavailable" | "unknown";
export const WORKER_DUTIES = ["core","assigned","external","unassigned","disabled"] as const;
export const WORKER_HEARTBEATS = ["fresh","expired","invalid","missing","mode_missing","read_error"] as const;

export interface ProjectServiceStatus {
  id: ProjectServiceId;
  status: ServiceStatus;
  latencyMs?: number;
  observedAt?: number;
  counters?: Record<string,number>;
  errorCode?: string|null;
  duty?: typeof WORKER_DUTIES[number];
  heartbeat?: typeof WORKER_HEARTBEATS[number];
}

export function workerState(worker: Pick<ProjectServiceStatus,"duty"|"heartbeat"> & {id:string;status:string}) {
  if(!PROJECT_WORKER_IDS.some(id=>id===worker.id))return;
  const {duty,heartbeat}=worker;
  if(worker.status==="notConfigured" && (duty==="disabled" || duty==="external" || duty==="unassigned"))return duty;
  if(heartbeat==="missing" && duty==="assigned")return "assigned_missing";
  if(heartbeat && heartbeat!=="fresh")return heartbeat;
  if(heartbeat==="fresh" && worker.id!=="newsWorker"){
    if(worker.status==="available")return "fresh";
    if(worker.status==="unavailable")return "issue";
  }
}

// Older workers emit only an error bit. A heartbeat alone cannot identify a failed feed.
export function newsWorkerState(worker: {
  id:string; status:string; observedAt?:number; counters?:Record<string,number>;
}) {
  if (worker.id !== "newsWorker" || worker.status === "notConfigured") return;
  if (!worker.observedAt) return "missing";
  if (worker.status === "unknown") return "stale";
  const {sources, failed_sources: feeds, failed_steps: steps} = worker.counters ?? {};
  if (worker.status === "available" && !feeds && !steps) return "heartbeat";
  if (!Number.isSafeInteger(steps) || steps < 0) return "issue";
  if (feeds && (!Number.isSafeInteger(feeds) || feeds < 0 || !Number.isSafeInteger(sources) || feeds > sources))
    return "issue";
  if (steps) return feeds ? "both" : "steps";
  return feeds ? "sources" : "issue";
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
