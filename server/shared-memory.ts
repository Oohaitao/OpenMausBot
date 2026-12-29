import { createHash } from "node:crypto";
import http from "node:http";
import { isIP } from "node:net";
import { z } from "zod";
import { textTokens } from "./drivers/chat-context-room.ts";
import type {
  SharedMemoryCapabilities,
  SharedMemoryCascadeSummary,
  SharedMemoryConsolidationResult,
  SharedMemoryConsolidationStatus,
  SharedMemoryDialecticResult,
  SharedMemoryDocumentReceipt,
  SharedMemoryCapabilityFlags,
  SharedMemoryExpandResult,
  SharedMemoryForgetReceipt,
  SharedMemoryHit,
  SharedMemoryIndexResult,
  SharedMemoryList,
  SharedMemoryMentalModel,
  SharedMemoryPage,
  SharedMemoryPageHistory,
  SharedMemoryPageRef,
  SharedMemoryPeerProfile,
  SharedMemoryReceipt,
  SharedMemorySearch,
  SharedMemoryTriageResult,
  SharedMemoryUtilityEvent,
  SharedMemoryUtilityReportResult,
  SharedMemoryUtilityStats,
} from "../shared/shared-memory.ts";
import { DURABLE_MEMORY_LAYERS, type DurableMemoryLayer } from "../shared/shared-memory.ts";

// Older records may contain owner-language prose. Return search cues, never a
// translation or a new thesis. The original remains available by its ledger ref.
const legacyCues:Array<[RegExp,string]>=[
  [/资金费率/,"funding"],[/持仓量|未平仓|增仓|减仓/,"open interest"],[/量比|放量|缩量|成交量/,"volume"],
  [/主动买/,"taker buy"],[/主动卖/,"taker sell"],[/回撤/,"drawdown"],[/突破/,"breakout"],[/假突破/,"false breakout"],
  [/波动/,"volatility"],[/止损/,"stop"],[/止盈/,"profit taking"],[/证伪|反例/,"counterexample"],[/情报|新闻/,"news"],
  [/挂单/,"orders"],[/风险|风控/,"risk"],[/持仓/,"exposure"],[/流动性/,"liquidity"],[/复盘/,"review"],
  [/镜像/,"mirror"],[/漏采|断流/,"collection gap"],[/跨市场/,"cross market"],[/更正|纠正/,"correction"],
  [/上季度|上个季度/,"last quarter"],[/上周/,"last week"],[/上月|上个月/,"last month"],[/去年/,"last year"],
  [/改判|改主意/,"revised judgment"],[/今年/,"this year"],[/昨天/,"yesterday"],[/上次/,"last time"],[/原因|为什么/,"reason"],[/协作/,"collaboration"],
];
export function englishCue(value:string|undefined,limit=160) {
  if(!value)return "";
  const plain=value.replace(/\s+/g," ").trim();
  if(/^[\x20-\x7e]+$/.test(plain))return plain.slice(0,limit);
  const terms=[...legacyCues.filter(([re])=>re.test(plain)).map(([,term])=>term),
    ...plain.match(/[A-Za-z][A-Za-z0-9_./-]*|[-+]?\d+(?:\.\d+)?(?:%|[mhd])?/g)??[]];
  return [...new Set(terms)].join(" ").slice(0,limit).trim();
}

const SOURCE = "default" as const;
const LIMIT = 20;
// Only trusted host events carry evidence and authority. The public input schema stays strict.
type EvidenceWrite = z.infer<typeof memoryWrite> & {
  event?: { category:"experience"|"method"|"summary"|"observation"; cue:string; refs:string[];
    parents?:string[]; episode?:Record<string,unknown>; ownerCorrection?:boolean; counterexample?:boolean; validFrom?:number };
};
const internalReads = new Set(["memories/recall","memories/writes/check","memories/index","memories/expand",
  "memories/utility/stats","memories/dialectic","pages/list","pages/get","pages/history","mental-models/get",
  "mental-models/list","peers/profile/get","peers/profile/list","consolidation/status"].map(p=>"/internal/v1/"+p));
const frozenTime = (at?:number) => {
  if(at===undefined)return {};
  const time=new Date(at).toISOString();
  return {as_of:time,known_as_of:time,reference_time:time,timezone:"Asia/Singapore"};
};
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const SINGLE_LABEL_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const LOCAL_DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:local|internal)$/i;

// GBrain owns tokenization, chunking, multi-vector retrieval and delivery.
// This is a transport byte limit, not an embedding or document-token limit.
export const personalEntity = (value?: string | null) => /^openmausbot-self-/i.test(value?.trim() ?? "");
// Read-only compatibility guard for historical private facts already persisted in GBrain (e.g. 48 active alpha-adaptive-account-* facts).
// Do not narrow or remove these patterns without a dedicated dual-read migration.
export const LEGACY_PRIVATE_ENTITY_PATTERNS =
  /(?:^|[/-])account-\d+(?:\/|$)|^quant\/equity\/owner-|^alpha-x-.*-owner-\d+$|^openmausbot-[a-f0-9]{28}$/i;
// Account and subject inventories have separate readers. A shared index, link or cursor cannot grant access.
const restrictedSlug = (value?: string | null) => personalEntity(value) || /^openmausbot-link-/i.test(value?.trim()??"") ||
  LEGACY_PRIVATE_ENTITY_PATTERNS.test(value ?? "");
function publicPage(slug: string) {
  if (restrictedSlug(slug)) throw new Error("private_subject");
}
function publicHistory(value: unknown): unknown {
  if (typeof value === "string") return restrictedSlug(value) ? null : value;
  if (Array.isArray(value)) return value.map(publicHistory).filter(row => row !== null);
  if (value && typeof value === "object") {
    const row = value as Record<string, unknown>;
    if (row.visibility === "private" || Object.values(row).some(v => typeof v === "string" && restrictedSlug(v))) return null;
    return Object.fromEntries(Object.entries(row).map(([key, item]) => [key, publicHistory(item)]));
  }
  return value;
}

export const MEMORY_BODY_BYTES = 1_000_000;
export const MEMORY_TIMEOUT_MS = 180_000;
export const memorySearchInput = z.object({ query: z.string().refine(v => v.trim().length > 0), entity: z.string().trim().min(1).max(160).optional() }).strict();
export const durableMemoryLayer = z.enum(DURABLE_MEMORY_LAYERS);
export const memoryDocument = z.object({
  requestId: z.uuid(),
  content: z.string().refine(v => v.trim().length > 0),
  layer: durableMemoryLayer.optional(),
  evidenceRefs: z.array(z.string().trim().min(1).max(500)).optional(),
}).strict();
const WINDOW_RECALL = { return_unit: "window", return_window: 1, budget_tokens: 8192, budget_policy: "query_first" } as const;
const record = z.record(z.string(), z.unknown());

export const memorySlug = z.string().min(1).max(500).refine((slug) => !slug.includes("\0") && !slug.includes("..") && !slug.startsWith("/"));

export type InternalMemoryDomain = "agent_private" | "user_fact" | "peer_relation" | "account_private" | "shared_knowledge";

export interface InternalMemoryScope {
  subject_id: string;
  domain: InternalMemoryDomain;
  visibility: "private" | "world";
  source_id: string;
  account_id?: string;
  peer_id?: string;
  entity?: string;
}

type InternalTransport =
  | { kind: "private_tcp"; baseUrl: URL; readOnly: boolean }
  | { kind: "unix_socket"; socketPath: string; readOnly: boolean };

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map(p => Number(p));
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
  return false;
}

function isPrivateIpv6(raw: string): boolean {
  const ip = raw.toLowerCase().split("%")[0] ?? "";
  if (ip === "::1" || ip === "0:0:0:0:0:0:0:1") return true;
  if (ip === "::" || ip === "0:0:0:0:0:0:0:0") return false;
  const mappedDec = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mappedDec) return isPrivateIpv4(mappedDec[1]!);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    return isPrivateIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }
  const firstHextet = ip.split(":")[0] ?? "";
  if (/^[0-9a-f]{1,4}$/.test(firstHextet)) {
    const first = parseInt(firstHextet, 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  }
  return false;
}

/**
 * Private-network host allowlist for internal GBrain direct HTTP calls:
 * allows loopback, RFC1918, CGNAT/Tailscale (100.64/10), IPv6 ULA/link-local,
 * IPv4-mapped IPv6, `*.local`, `*.internal` (incl. `host.docker.internal`),
 * and single-label internal container hostnames; refuses public IPs and public domains.
 */
export function isAllowedInternalHost(rawHost: string): boolean {
  let host = rawHost.trim().toLowerCase();
  if (!host) return false;
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host) return false;
  const zoneStripped = host.split("%")[0] ?? "";
  const ipKind = isIP(zoneStripped);
  if (ipKind === 4) return isPrivateIpv4(zoneStripped);
  if (ipKind === 6) return isPrivateIpv6(host);
  if (host === "localhost" || host === "host.docker.internal") return true;
  if (LOCAL_DOMAIN_RE.test(host)) return true;
  if (!host.includes(".") && SINGLE_LABEL_HOST_RE.test(host)) return true;
  return false;
}

export function privateNetworkUrl(value: string | undefined): URL | null {
  const url = URL.parse(value?.trim() ?? "");
  if (!url || url.username || url.password || url.hash || url.search) return null;
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return isAllowedInternalHost(url.hostname) ? url : null;
}

function gbrainInternalConfig(env: NodeJS.ProcessEnv): InternalTransport | null {
  const readOnly = env.GBRAIN_INTERNAL_READ_ONLY?.trim().toLowerCase() === "true";
  const socketPath = env.GBRAIN_INTERNAL_SOCKET?.trim();
  if (socketPath) {
    if (socketPath.includes("\0") || socketPath.includes("\n") || socketPath.includes("\r")) return null;
    return { kind: "unix_socket", socketPath, readOnly };
  }
  const baseUrl = privateNetworkUrl(env.GBRAIN_INTERNAL_URL);
  return baseUrl ? { kind: "private_tcp", baseUrl, readOnly } : null;
}

export const memoryWrite = z.object({
  requestId: z.uuid(),
  entity: z.string().trim().min(1).max(160),
  fact: z.string().refine(v => v.trim().length > 0),
  provenance: z.string().trim().min(1).max(500),
  replaces: z.string().trim().min(1).max(100).optional(),
}).strict();

export const memoryForget = z.object({
  requestId: z.uuid(),
  id: z.string().trim().min(1).max(100),
  reason: z.string().trim().min(1).max(300),
  entity: z.string().trim().min(1).max(160).optional(),
}).strict();

export const memoryHistoryQuery = z.object({
  slug: memorySlug,
  kind: z.enum(["versions", "links"]),
}).strict();

const text = (value: unknown) => typeof value === "string" ? value : null;

function sameSource(row: Record<string, unknown>): void {
  if ((row.source_id ?? row.sourceId) !== SOURCE) throw new Error("gbrain_source_unverified");
}

const layerPrefix = (layer: DurableMemoryLayer) => "openmausbot/memory/" + layer.toLowerCase().replaceAll("_", "-") + "/";
const documentSlug = (requestId: string, layer?: DurableMemoryLayer) => (layer ? layerPrefix(layer) : "openmausbot/memory/") + requestId;
const layerOf = (slug: string | null) => DURABLE_MEMORY_LAYERS.find(layer => slug?.startsWith(layerPrefix(layer)));

export const paperDomain = "sim-nautilus-account-1";

function extractAccountId(entity: string): string | undefined {
  if (entity === paperDomain) return entity;
  const m = /(?:^|[/-])account-(\d+)(?:\/|$)/i.exec(entity);
  return m?.[1];
}

const SHARED_SCOPE: InternalMemoryScope = {
  subject_id: "shared",
  domain: "shared_knowledge",
  visibility: "world",
  source_id: SOURCE,
};

function scopeForEntity(entity: string, privateFact: boolean): InternalMemoryScope {
  if (!privateFact && !restrictedSlug(entity)) {
    return { ...SHARED_SCOPE, entity };
  }
  if (/^openmausbot-link-/i.test(entity)) {
    const pair=/^openmausbot-link-([a-f0-9]{28})-([a-f0-9]{28})$/.exec(entity);
    if(!privateFact || !pair || pair[1]===pair[2])throw new Error("private_subject");
    return {subject_id:"openmausbot-self-"+pair[1], peer_id:"openmausbot-self-"+pair[2],
      domain:"peer_relation", visibility:"private", source_id:SOURCE, entity};
  }
  if (personalEntity(entity)) {
    return { subject_id: entity, domain: "agent_private", visibility: "private", source_id: SOURCE, entity };
  }
  const accountId = extractAccountId(entity) ?? entity;
  return { subject_id: entity, account_id: accountId, domain: "account_private", visibility: "private", source_id: SOURCE, entity };
}

function pageRef(row: Record<string, unknown>): SharedMemoryPageRef {
  sameSource(row);
  const slug = memorySlug.parse(row.slug ?? row.path);
  return { slug, ...(layerOf(slug) ? { memoryLayer: layerOf(slug) } : {}), title: text(row.title) || slug, revision: text(row.revision), updatedAt: text(row.updated_at ?? row.updatedAt) };
}

function hit(value: unknown, kind: "fact" | "document"): SharedMemoryHit | null {
  const row = record.parse(value);
  sameSource(row);
  if (row.expired_at != null || row.superseded_by != null || row.deleted_at != null) return null;
  const content = [row.fact, row.chunk, row.chunk_text, row.snippet, row.content, row.text].find((field) => typeof field === "string");
  if (typeof content !== "string" || !content.trim()) return null;
  const slug = memorySlug.safeParse(row.slug ?? (kind === "fact" && typeof row.entity_slug === "string" && layerOf(row.entity_slug) ? row.entity_slug : undefined));
  const memoryLayer = layerOf(slug.success ? slug.data : null);
  const factId = row.fact_id ?? row.id;
  return {
    id: kind === "fact" ? text(factId) ?? (typeof factId === "number" ? String(factId) : null) : null,
    slug: slug.success ? slug.data : null,
    title: text(row.title),
    text: content,
    provenance: text(row.provenance),
    kind,
    ...(memoryLayer ? { memoryLayer } : {}),
    ...(kind === "fact" && typeof row.entity_slug === "string" ? { entity: row.entity_slug } : {}),
    ...(typeof row.created_at === "string" ? { createdAt: row.created_at } : {}),
    ...(typeof row.relevance === "number" ? { relevance: row.relevance } : {}),
    ...((row.visibility === "private" || row.visibility === "world") ? { visibility: row.visibility } : {}),
    ...(row.delivered !== undefined ? { delivery: row.delivered } : {}),
  };
}

function capabilityFlagsFromHealth(tools: string[]): SharedMemoryCapabilityFlags {
  const names = new Set(tools);
  return {
    listPages: names.has("list_pages"),
    getPage: names.has("get_page"),
    putPage: names.has("put_page"),
    writeRequest: names.has("get_write_request"),
    offsetPagination: true,
    getVersions: names.has("get_versions"),
    getLinks: names.has("get_links"),
    recall: names.has("recall"),
    remember: names.has("remember"),
    forget: names.has("forget"),
    sourcesList: names.has("sources_list"),
    schemaStats: names.has("schema_stats"),
  };
}

/** Errors retained in a ledger must contain no provider text or credentials. */
export function memoryFailure(error: unknown) {
  return error instanceof Error && /^gbrain_[a-z0-9_]{1,64}$/.test(error.message) ? error.message : "memory_unconfirmed";
}

function writeFailure(row: Record<string, unknown>) {
  const code = row.write_error ?? row.code ?? row.error;
  if (typeof code === "string" && /^(purged_content|permission_denied|scope_denied|idempotency_conflict|invalid_params|write_gate_rejected|revision_conflict|write_pending|content_rejected|secret_in_write)$/.test(code)) {
    throw new Error("gbrain_" + code);
  }
  if (["failed", "cancelled", "conflict"].includes(String(row.state)) || row.write_status === "failed") {
    throw new Error("gbrain_write_failed");
  }
}

function factReceipt(response: Record<string, unknown>): SharedMemoryReceipt {
  writeFailure(response);
  if (response.source_id !== undefined || response.sourceId !== undefined) sameSource(response);
  if (response.state !== "committed") throw new Error("gbrain_write_unconfirmed");
  const status = z.enum(["inserted", "duplicate", "superseded"]).parse(response.status);
  const id = String(z.union([z.string().min(1), z.number().int()]).parse(response.id ?? response.fact_id));
  const replacedId = status === "superseded" && response.superseded_fact_id != null
    ? String(z.union([z.string().min(1), z.number().int().positive()]).parse(response.superseded_fact_id)) : undefined;
  const contested = record.safeParse(response.contested);
  const proposal = contested.success ? text(contested.data.proposal_ref) : null;
  const reconcileActionRaw = response.reconcile_action;
  const reconcileAction = typeof reconcileActionRaw === "string" && ["ADD", "UPDATE", "SUPERSEDE", "NOOP"].includes(reconcileActionRaw)
    ? reconcileActionRaw as SharedMemoryReceipt["reconcileAction"]
    : undefined;
  const supersededIds = Array.isArray(response.superseded_ids)
    ? response.superseded_ids.map(v => String(v))
    : undefined;
  return {
    source: SOURCE,
    id,
    status,
    ...(replacedId ? { replacedId } : {}),
    ...(proposal ? { conflictProposalRef: proposal } : {}),
    ...(response.degraded_dedup === true ? { degradedDedup: true } : {}),
    ...(reconcileAction ? { reconcileAction } : {}),
    ...(supersededIds ? { supersededIds } : {}),
    ...(typeof response.degraded_reconcile === "boolean" ? { degradedReconcile: response.degraded_reconcile } : {}),
  };
}

function parseCascadeSummary(raw: unknown): SharedMemoryCascadeSummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  return {
    facts: Array.isArray(obj.facts) ? obj.facts.map(String) : [],
    consolidationSegments: Array.isArray(obj.consolidation_segments) ? obj.consolidation_segments as SharedMemoryCascadeSummary["consolidationSegments"] : [],
    mentalModels: Array.isArray(obj.mental_models) ? obj.mental_models as SharedMemoryCascadeSummary["mentalModels"] : [],
    temporalEdges: Array.isArray(obj.temporal_edges) ? obj.temporal_edges.map(String) : [],
  };
}

function documentReceipt(response: Record<string, unknown>, requestId: string, slug: string): SharedMemoryDocumentReceipt {
  if ((response.client_request_id ?? response.request_id) !== requestId) throw new Error("gbrain_document_request_unverified");
  if (response.write_status === "pending" || response.state === "queued" || response.state === "running" || response.state === "recovering" || response.state === "deferred") {
    return { source: SOURCE, slug, requestId, state: "pending" };
  }
  if (response.state !== "committed" || response.slug !== slug) throw new Error("gbrain_document_write_unconfirmed");
  sameSource(response);
  return {
    source: SOURCE,
    slug,
    requestId,
    state: "committed",
    revision: text(response.revision) ?? undefined,
    searchable: typeof response.searchable === "boolean" || response.searchable === "pending" ? response.searchable : undefined,
  };
}

function unixRequest(
  socketPath: string,
  method: "GET" | "POST",
  path: string,
  payload: string | undefined,
  timeoutMs: number,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "X-Gbrain-Internal-Caller": "openmausbot-node",
    };
    if (payload !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(payload));
    }
    const req = http.request({ socketPath, path, method, headers, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          req.destroy(new Error("gbrain_response_too_large"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        try {
          const parsed = record.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          resolve({ status: res.statusCode ?? 500, body: parsed });
        } catch {
          reject(new Error("gbrain_reply_unverified"));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("gbrain_timeout")));
    req.on("error", () => reject(new Error("gbrain_transport_unavailable")));
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

// Keep the public scope error stable. Missing or inconsistent rows do not
// prove that a previously accessible fact was withdrawn.
class UnverifiedExpansion extends Error {
  constructor(){super("gbrain_scope_denied");}
}
export function confirmedScopeDenial(error:unknown){
  return error instanceof Error && error.message==="gbrain_scope_denied" && !(error instanceof UnverifiedExpansion);
}

export function createSharedMemory(env: NodeJS.ProcessEnv = process.env) {
  const config = gbrainInternalConfig(env);
  const anchors = new Set<string>();

  async function requestInternal(
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
    opts: { allowPending?: boolean; allowNotFound?: boolean } = {},
  ): Promise<Record<string, unknown> | undefined> {
    if (!config) throw new Error("gbrain_not_configured");
    if (config.readOnly && method==="POST" && !internalReads.has(path)) throw new Error("gbrain_write_scope_required");
    const serialized = body !== undefined ? JSON.stringify(body) : undefined;
    let status: number;
    let parsed: Record<string, unknown>;

    if (config.kind === "unix_socket") {
      ({ status, body: parsed } = await unixRequest(config.socketPath, method, path, serialized, MEMORY_TIMEOUT_MS));
    } else {
      const target = new URL(path, config.baseUrl);
      const reply = await fetch(target, {
        method,
        headers: {
          Accept: "application/json",
          "X-Gbrain-Internal-Caller": "openmausbot-node",
          ...(serialized !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(serialized !== undefined ? { body: serialized } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(MEMORY_TIMEOUT_MS),
      });
      status = reply.status;
      const rawText = await reply.text();
      if (Buffer.byteLength(rawText) > MAX_RESPONSE_BYTES) throw new Error("gbrain_response_too_large");
      let decoded: unknown;
      try {
        decoded = JSON.parse(rawText);
      } catch {
        throw new Error("gbrain_reply_unverified");
      }
      parsed = record.parse(decoded);
    }

    if (status === 202 && opts.allowPending) {
      return parsed;
    }
    if (status >= 200 && status < 300) {
      if (parsed.ok === false) {
        writeFailure(parsed);
        throw new Error("gbrain_tool_failed");
      }
      return parsed;
    }
    const code = parsed.code ?? parsed.error;
    if(status===403 || status===400)throw new Error(status===403?"gbrain_scope_denied":"gbrain_invalid_params");
    if (code === "page_not_found") throw new Error("gbrain_page_not_found");
    if (opts.allowNotFound && (status === 404 || code === "not_found")) return undefined;
    if (opts.allowPending && (code === "write_pending" || parsed.write_error === "write_pending")) {
      const receipt = record.safeParse(parsed.write_request);
      if (receipt.success) return receipt.data;
    }
    writeFailure(parsed);
    throw new Error("gbrain_tool_failed");
  }

  // Shared fact identity and report provenance use the same active, public inventory.
  async function worldFacts(entity: string, at?:number) {
    publicPage(entity);
    const value = record.parse(await requestInternal("POST", "/internal/v1/memories/recall", {
      scope: { ...SHARED_SCOPE, entity },
      ...frozenTime(at), entity,
      limit: 100,
      include_meta: true,
    }));
    if (value.facts_degraded) throw new Error("gbrain_inventory_degraded");
    const rows = z.array(record).parse(value.facts);
    const items = rows.filter(r => r.entity_slug === entity && r.visibility === "world")
      .map(r => hit(r, "fact")).filter(item => item !== null);
    return { items, complete: rows.length < 100 };
  }

  return {
    configured: Boolean(config),
    writable: Boolean(config) && !config!.readOnly,
    async capabilities(): Promise<SharedMemoryCapabilities> {
      const health = record.parse(await requestInternal("GET", "/internal/v1/health"));
      const tools = Array.isArray(health.supported_tools)
        ? [...new Set(health.supported_tools.filter((v): v is string => typeof v === "string"))].sort()
        : [];
      return {
        source: SOURCE,
        tools,
        complete: true,
        writeEnabled: Boolean(config) && !config!.readOnly,
        supported: capabilityFlagsFromHealth(tools),
      };
    },
    async list(layer?: DurableMemoryLayer): Promise<SharedMemoryList> {
      const value = record.parse(await requestInternal("POST", "/internal/v1/pages/list", {
        scope: SHARED_SCOPE,
        sort: "updated_desc",
        limit: LIMIT,
        ...(layer ? { slug_prefix: layerPrefix(layer) } : {}),
      }));
      const rows = value.pages ?? value.items ?? [];
      const pages = z.array(record).parse(rows).filter(row => row.visibility !== "private").map(pageRef)
        .filter(page => !restrictedSlug(page.slug) && (!layer || page.memoryLayer === layer)).slice(0, LIMIT);
      return { source: SOURCE, pages };
    },
    // Private episodes must never pass through the general knowledge API, even on an exact entity lookup.
    async personalShards(subject:string) {
      if(!/^openmausbot-self-[0-9a-f]{28}$/i.test(subject))throw new Error("invalid_subject");
      const scope:InternalMemoryScope={subject_id:subject,domain:"agent_private",visibility:"private",source_id:SOURCE};
      const shards=new Set<string>();
      const owns=new RegExp("^"+subject+"-[0-9]+$","i");
      for(let offset=0;;offset+=50){
        const raw=record.parse(await requestInternal("POST","/internal/v1/pages/list",{
          scope,slug_prefix:subject+"-",limit:50,offset,sort:"updated_desc",
        }));
        sameSource(raw);
        const pages=z.array(record).parse(raw.pages);
        const prior=shards.size;
        for(const p of pages){
          const slug=text(p.slug);
          if(slug && owns.test(slug))shards.add(slug);
        }
        if(pages.length<50)return [...shards];
        if(shards.size===prior)throw new Error("gbrain_inventory_degraded");
      }
    },
    async personalMatches(query: string, entities: Set<string>, at?:number) {
      const batches = await Promise.all([...entities].map(async entity => {
        if (!personalEntity(entity)) throw new Error("invalid_subject");
        const result = record.parse(await requestInternal("POST", "/internal/v1/memories/recall", {
          scope: scopeForEntity(entity, true),
          ...frozenTime(at), question: englishCue(query,440)||"working history",
          entity,
          limit: 20,
          include_meta: true,
        }));
        if (result.facts_degraded) throw new Error("gbrain_inventory_degraded");
        return z.array(record).parse(result.facts).flatMap(r => {
          if (r.visibility !== "private" || r.entity_slug !== entity) return [];
          const item = hit(r, "fact");
          if (!item?.id) return [];
          const score = typeof r.rank_score === "number" ? r.rank_score : item.relevance ?? 0;
          return [{ entity, id: item.id, score, weighted: typeof r.confidence_factor === "number" }];
        });
      }));
      return batches.flat().sort((a, b) => b.score - a.score).slice(0, 20);
    },
    async personalFacts(entity: string, at=Date.now(), includeCold=false) {
      if (!/^openmausbot-self-[0-9a-f]{28}-\d+$/i.test(entity)) throw new Error("invalid_subject");
      const value = record.parse(await requestInternal("POST", "/internal/v1/memories/recall", {
        scope: scopeForEntity(entity, true),
        ...frozenTime(at), entity, include_cold:includeCold,
        limit: 100, include_meta: true,
      }));
      if (value.facts_degraded) throw new Error("gbrain_inventory_degraded");
      return z.array(record).parse(value.facts).filter(r => r.entity_slug === entity && r.visibility === "private")
        .flatMap(r=>{
          const item=hit(r,"fact");
          if(!item || !item.id || r.is_withdrawn || r.is_invalidated)return [];
          const meta=record.safeParse(r.meta_json);
          return [{...item,id:item.id,episode:meta.success?meta.data.omb_episode:undefined,
            parents:Array.isArray(r.parent_fact_ids)?r.parent_fact_ids.map(String):[],
            ingestedAt:text(r.ingested_at)??item.createdAt,authority:text(r.authority_category)}];
        });
    },
    // Legacy private mandate facts are only accessible through a ledger-derived exact anchor.
    async mandateFacts(entity: string, tokens: number, at?:number): Promise<SharedMemorySearch> {
      if (!/^openmausbot-[a-f0-9]{28}$/.test(entity)) throw new Error("private_subject");
      const value = record.parse(await requestInternal("POST", "/internal/v1/memories/recall", {
        scope: scopeForEntity(entity, true),
        entity,
        limit: 100,
        include_meta: true,
        ...frozenTime(at), budget_tokens: tokens,
      }));
      const items = z.array(record).parse(value.facts).filter(row => row.entity_slug === entity && row.visibility === "private")
        .map(row => hit(row, "fact")).filter(item => item !== null);
      return { source: SOURCE, items, degraded: Boolean(value.facts_degraded) };
    },
    async search(
      query: string,
      entity?: string,
      budgetTokens: number = WINDOW_RECALL.budget_tokens,
      opts?: { timezone?: string; asOf?: string; knownAsOf?: string; includeInvalidated?: boolean },
    ): Promise<SharedMemorySearch> {
      if (restrictedSlug(entity)) throw new Error("private_subject");
      const exactEntityOnly = Boolean(entity && query.trim() === entity && !opts?.asOf && !opts?.knownAsOf);
      const result = await requestInternal("POST", "/internal/v1/memories/recall", exactEntityOnly
        ? { scope: { ...SHARED_SCOPE, entity }, entity, limit: 20, include_meta: true }
        : {
            scope: { ...SHARED_SCOPE, ...(entity ? { entity } : {}) },
            query,
            ...(entity ? { entity } : {}),
            limit: 20,
            ...WINDOW_RECALL,
            budget_tokens: budgetTokens,
            relational: true,
            crag: true,
            include_meta: true,
            ...(opts?.timezone ? { timezone: opts.timezone } : {}),
            ...(opts?.asOf ? { as_of: opts.asOf, reference_time:opts.asOf } : {}),
            ...(opts?.knownAsOf ? { known_as_of: opts.knownAsOf } : {}),
            ...(opts?.includeInvalidated === true ? { include_invalidated: true } : {}),
          });
      const answer = z.object({
        facts: z.array(z.unknown()),
        results: z.array(z.unknown()).default([]),
        budget_tokens: z.number().optional(),
        budget_used: z.number().optional(),
        dropped_count: z.number().optional(),
        search_degraded: z.unknown().optional(),
        facts_degraded: z.unknown().optional(),
        degraded: z.boolean().optional(),
        delivery: z.unknown().optional(),
        temporal_window: record.nullable().optional(),
        verification_notice: z.object({ advisory: z.literal(true), requires_current_fact_check: z.literal(true), message: z.string() }).optional(),
        _meta: z.object({ access: z.object({ relaxation: z.string().optional() }).optional() }).optional(),
      }).parse(result);
      if (entity) {
        const items: SharedMemoryHit[] = [];
        let budgetUsed = 0, droppedCount = answer.dropped_count ?? 0;
        for (const value of answer.facts) {
          const row = record.parse(value);
          if (row.entity_slug !== entity || row.visibility !== "world" || row.expired_at != null || row.superseded_by != null) continue;
          const item = hit(row, "fact");
          if (!item || item.provenance?.startsWith("omb-self/") || restrictedSlug(item.slug)) continue;
          const size = textTokens(JSON.stringify(item));
          if (budgetUsed + size > budgetTokens) { droppedCount++; continue; }
          items.push(item);
          budgetUsed += size;
        }
        return {
          source: SOURCE,
          items,
          budgetTokens,
          budgetUsed,
          remoteUsed: answer.budget_used,
          droppedCount,
          budgetBasis: "TEXT_TOKENS_ESTIMATE",
          degraded: Boolean(answer.facts_degraded),
        };
      }
      const items = [...answer.facts.map(value => hit(value, "fact")), ...answer.results.map(value => hit(value, "document"))]
        .filter(item => item !== null).filter(item => (item.kind==="fact"?item.visibility==="world":item.visibility!=="private") && !restrictedSlug(item.entity) && !restrictedSlug(item.slug) &&
          !item.provenance?.startsWith("omb-self/"));
      return {
        source: SOURCE,
        items,
        ...(answer._meta?.access?.relaxation ? { accessRelaxation: answer._meta.access.relaxation } : {}),
        budgetTokens: answer.budget_tokens ?? budgetTokens,
        budgetUsed: answer.budget_used,
        droppedCount: answer.dropped_count,
        degraded: Boolean(answer.search_degraded || answer.facts_degraded || answer.degraded),
        delivery: answer.delivery,
        ...(answer.temporal_window !== undefined ? { temporalWindow: answer.temporal_window } : {}),
        ...(answer.verification_notice ? { verificationNotice: answer.verification_notice } : {}),
      };
    },
    worldFacts,
    async activeWorldFact(entity: string, id: string) {
      const { items, complete } = await worldFacts(entity);
      const row = items.find(r => r.id === id);
      if (!row && !complete) throw new Error("gbrain_inventory_incomplete");
      return row ?? null;
    },
    async pageMetadata(slug: string): Promise<SharedMemoryPageRef | undefined> {
      publicPage(slug);
      const value = record.parse(await requestInternal("POST", "/internal/v1/pages/list", {
        scope: SHARED_SCOPE,
        slug_prefix: slug,
        limit: LIMIT,
        sort: "updated_desc",
      }));
      const rows = value.pages ?? value.items ?? [];
      return z.array(record).parse(rows)
        .filter(row => row.visibility !== "private").map(pageRef).find(p => p.slug === slug);
    },
    async page(slug: string, cursor?: string, windowBytes?: { offset: number; length: number }, at?:number): Promise<SharedMemoryPage> {
      publicPage(slug);
      const answer = record.parse(await requestInternal("POST", "/internal/v1/pages/get", {
        scope: SHARED_SCOPE,
        slug,
        ...frozenTime(at), body: "window",
        view: "markdown",
        ...(cursor ? { cursor } : { bytes: windowBytes ?? { offset: 0, length: 40_000 } }),
        max_bytes: windowBytes?.length ?? 40_000,
      }));
      const row = record.parse(answer.page ?? answer);
      const page = pageRef(row);
      const window = record.safeParse(row.window);
      const content = window.success ? text(window.data.text) : (!cursor && row.truncated !== true ? text(row.content) : null);
      if (page.slug !== slug || content === null || row.body_omitted === true) throw new Error("gbrain_page_unverified");
      const tags = Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === "string") : [];
      const size = record.safeParse(row.size);
      const number = (value: unknown) => typeof value === "number" ? value : undefined;
      const nextCursor = text(row.next_cursor) ?? undefined;
      const byteEnd = window.success ? number(window.data.byte_end) : undefined;
      const totalBytes = size.success ? number(size.data.total_bytes) : undefined;
      if ((nextCursor && nextCursor === cursor) || (byteEnd !== undefined && totalBytes !== undefined && byteEnd < totalBytes && !nextCursor)) {
        throw new Error("gbrain_page_incomplete");
      }
      const frontmatter = record.safeParse(row.frontmatter);
      if (row.visibility === "private" || (frontmatter.success && frontmatter.data.visibility === "private")) throw new Error("private_subject");
      return {
        source: SOURCE,
        page: {
          ...page,
          content,
          tags,
          nextCursor,
          type: text(row.type) ?? undefined,
          visibility: text(row.visibility ?? (frontmatter.success ? frontmatter.data.visibility : undefined)) ?? undefined,
          byteStart: window.success ? number(window.data.byte_start) : undefined,
          byteEnd,
          totalBytes,
        },
      };
    },
    async document(input: z.infer<typeof memoryDocument>): Promise<SharedMemoryDocumentReceipt> {
      const slug = documentSlug(input.requestId, input.layer);
      const refs = [...new Set((input.evidenceRefs ?? []).map(ref => {
        const linked = /^\[\[([^[\]]+)\]\]$/.exec(ref)?.[1];
        return linked && memorySlug.safeParse(linked).success && layerOf(linked) ? linked : ref;
      }))];
      if (input.layer && !refs.length) throw new Error("layered_memory_requires_evidence");
      if (input.layer === "DISTANT_TERM") {
        const parents = refs.filter(ref => layerOf(ref) === "LONG_TERM");
        if (parents.length < 2) throw new Error("distant_memory_requires_two_long_term_sources");
        await Promise.all(parents.map(ref => this.page(ref)));
      }
      const content = input.layer ? input.content + "\n\n## Memory evidence references\n" + refs.map(ref => "- " + (layerOf(ref) ? "[[" + ref + "]]" : ref)).join("\n") + "\n" : input.content;
      const response = record.parse(await requestInternal("POST", "/internal/v1/memories/write", {
        scope: SHARED_SCOPE,
        kind: "document",
        slug,
        content,
        request_id: input.requestId,
        content_origin: "tool_output",
        wait_ms: 30_000,
      }, { allowPending: true }));
      return documentReceipt(response, input.requestId, slug);
    },
    async documentReceipt(requestId: string, layer?: DurableMemoryLayer): Promise<SharedMemoryDocumentReceipt> {
      const response = record.parse(await requestInternal("POST", "/internal/v1/memories/writes/check", {
        scope: SHARED_SCOPE,
        request_id: requestId,
      }));
      if (response.found === false || response.write_status === "not_found") throw new Error("gbrain_document_write_unconfirmed");
      return documentReceipt(response, requestId, documentSlug(requestId, layer));
    },
    async pageHistory(slug: string, kind: "versions" | "links"): Promise<SharedMemoryPageHistory> {
      publicPage(slug);
      const response = record.parse(await requestInternal("POST", "/internal/v1/pages/history", {
        scope: SHARED_SCOPE,
        slug,
        kind,
      }));
      return {
        source: SOURCE,
        slug,
        kind,
        scopeVerification: "source_qualified",
        result: publicHistory(response.result),
      };
    },
    async factReceipt(requestId: string, entity: string): Promise<SharedMemoryReceipt | undefined> {
      const raw = await requestInternal("POST", "/internal/v1/memories/writes/check", {
        scope: scopeForEntity(entity, restrictedSlug(entity)),
        request_id: requestId,
      }, { allowNotFound: true });
      if (raw === undefined || raw.found === false || raw.write_status === "not_found") return undefined;
      const row = record.parse(raw);
      sameSource(row);
      if ((row.client_request_id ?? row.request_id) !== requestId || row.operation !== "remember") {
        throw new Error("gbrain_receipt_mismatch");
      }
      writeFailure(row);
      if (row.state !== "committed") throw new Error("gbrain_write_pending");
      const outcome = record.parse(row.outcome ?? row);
      if (outcome.entity_slug !== entity) throw new Error("gbrain_entity_unconfirmed");
      return factReceipt({ ...outcome, state: row.state });
    },
    async rememberPrivate(input: EvidenceWrite): Promise<SharedMemoryReceipt> {
      return this.rememberAnchored(input, true);
    },
    async rememberAnchored(input: EvidenceWrite, privateFact: boolean): Promise<SharedMemoryReceipt> {
      if (!this.writable) throw new Error("gbrain_write_scope_required");
      const scope = scopeForEntity(input.entity, privateFact);
      if (!anchors.has(input.entity)) {
        try {
          const current = record.parse(await requestInternal("POST", "/internal/v1/pages/get", {
            scope,
            slug: input.entity,
          }));
          const page = pageRef(record.parse(current.page ?? current));
          if (page.slug !== input.entity) throw new Error("gbrain_entity_unconfirmed");
        } catch (error) {
          if (!(error instanceof Error) || error.message !== "gbrain_page_not_found") throw error;
          const layer = layerOf(input.entity);
          const label = privateFact ? "Private memory directory" : layer ? "Investment " + layer.toLowerCase().replaceAll("_", " ") + " directory" : "Shared memory directory";
          const key = createHash("sha256").update(input.entity).digest("hex").slice(0, 16);
          const content = "---\ntype: entity\ntitle: " + label + (privateFact ? "\nvisibility: private" : "") + "\n---\n\n# " + label + "\n\nScope reference " + key + ". This directory holds no evidence. Read current linked facts with their source records.\n";
          const hash = createHash("sha256").update(input.entity + "\n" + content).digest("hex");
          const requestId = [hash.slice(0, 8), hash.slice(8, 12), "5" + hash.slice(13, 16), "8" + hash.slice(17, 20), hash.slice(20, 32)].join("-");
          const page = record.parse(await requestInternal("POST", "/internal/v1/memories/write", {
            scope,
            kind: "document",
            slug: input.entity,
            request_id: requestId,
            content,
            content_origin: "inferred",
            wait_ms: 30_000,
          }));
          writeFailure(page);
          if (page.state !== "committed" || page.slug !== input.entity) throw new Error("gbrain_entity_unconfirmed");
          sameSource(page);
        }
        anchors.add(input.entity);
      }
      return this.remember(input, privateFact, true);
    },
    async remember(input: EvidenceWrite, privateFact = false, inferred = false): Promise<SharedMemoryReceipt> {
      if (!privateFact && restrictedSlug(input.entity)) throw new Error("private_subject");
      const scope = scopeForEntity(input.entity, privateFact);
      const body: Record<string, unknown> = {
        scope,
        kind: "fact",
        request_id: input.requestId,
        entity: input.entity,
        fact: input.fact,
        provenance: input.provenance,
        infer_entity: false,
        fact_kind: "belief",
        visibility: privateFact ? "private" : "world",
        content_origin: privateFact || inferred ? "inferred" : "user_said",
      };
      if(input.event){
        const e=input.event;
        if(!inferred || input.fact.trim().length<12 || e.cue.trim().length<4 || !e.refs.some(r=>r.trim()))
          throw new Error("gbrain_evidence_required");
        Object.assign(body,{reconcile:false, memory_category:e.category, trigger_cue:e.cue,
          evidence_refs:e.refs, parent_fact_ids:e.parents, is_counterexample:e.counterexample,
          ...(e.episode && privateFact && personalEntity(input.entity)?
            {meta:{omb_episode:e.episode, is_consolidation_summary:e.category==="summary"}}:{}),
          ...(e.validFrom!==undefined?{valid_from:new Date(e.validFrom).toISOString()}:{}),
          ...(privateFact && personalEntity(input.entity) && e.ownerCorrection?{authority_category:"owner_correction"}:{})});
      }
      if (input.replaces) body.replaces = input.replaces;
      const response = record.parse(await requestInternal("POST", "/internal/v1/memories/write", body));
      if (response.entity_slug !== undefined && response.entity_slug !== input.entity) throw new Error("gbrain_entity_unconfirmed");
      return factReceipt(response);
    },
    async withdrawDocument(input:{slug:string;requestId:string;reason:string}) {
      publicPage(input.slug);
      const row=record.parse(await requestInternal("POST","/internal/v1/memories/withdraw",{
        scope:SHARED_SCOPE,slug:input.slug,request_id:input.requestId,reason:input.reason,
      }));
      sameSource(row);
      if(row.state!=="committed" || row.expired!==true || row.slug!==input.slug || row.request_id!==input.requestId ||
        row.domain!=="shared_knowledge")throw new Error("gbrain_forget_unverified");
      return {source:SOURCE,slug:input.slug,state:"committed",expired:true,alreadyAbsent:row.already_absent===true,
        affectedDerived:parseCascadeSummary(row.affected_derived)};
    },
    async forget(input: z.infer<typeof memoryForget>): Promise<SharedMemoryForgetReceipt> {
      if(input.entity)publicPage(input.entity);
      const scope = input.entity ? scopeForEntity(input.entity,false) : SHARED_SCOPE;
      const response = record.parse(await requestInternal("POST", "/internal/v1/memories/withdraw", {
        scope,
        fact_id: input.id,
        request_id: input.requestId,
        reason: input.reason,
        semantic_review: false,
      }));
      if (response.source_id !== undefined || response.sourceId !== undefined) sameSource(response);
      if (response.state !== "committed" || response.expired !== true || response.already_absent === true ||
          String(response.id ?? response.fact_id) !== input.id || response.request_id !== input.requestId) {
        throw new Error("gbrain_forget_unverified");
      }
      const affectedDerived = parseCascadeSummary(response.affected_derived);
      return {
        source: SOURCE,
        id: input.id,
        state: "committed",
        expired: true,
        confirmation: text(response.confirmation) ?? "INTERNAL_FORGET_COMMITTED",
        ...(affectedDerived ? { affectedDerived } : {}),
      };
    },
    async forgetPrivate(input: { id: string; requestId: string; reason: string; entity: string }): Promise<SharedMemoryForgetReceipt> {
      const scope = scopeForEntity(input.entity, true);
      const response = record.parse(await requestInternal("POST", "/internal/v1/memories/withdraw", {
        scope,
        fact_id: input.id,
        request_id: input.requestId,
        reason: input.reason,
        semantic_review: false,
      }));
      if (response.source_id !== undefined || response.sourceId !== undefined) sameSource(response);
      if (response.state !== "committed" || response.expired !== true || response.already_absent === true ||
          String(response.id ?? response.fact_id) !== input.id || response.request_id !== input.requestId) {
        throw new Error("gbrain_forget_unverified");
      }
      const affectedDerived = parseCascadeSummary(response.affected_derived);
      return {
        source: SOURCE,
        id: input.id,
        state: "committed",
        expired: true,
        confirmation: text(response.confirmation) ?? "INTERNAL_FORGET_COMMITTED",
        ...(affectedDerived ? { affectedDerived } : {}),
      };
    },
    // Project only shared, server-scoped references into model-facing tools. Index rows
    // locate evidence, they do not confer permission or count as a read of its body.
    async worldIndex(query:string,tokens:number,at=Date.now(),includeSkills=true,timezone="Asia/Singapore"){
      const when=new Date(at).toISOString();
      const result=await this.indexMemories({query,budgetTokens:tokens,timezone,includeSkills,asOf:when,knownAsOf:when});
      const entries=result.items.filter(r=>r.domain==="shared_knowledge" && !r.is_invalidated && !r.is_withdrawn &&
        !r.expired_at && !r.superseded_by && r.visibility!=="private" &&
        typeof r.entity_slug==="string" && !restrictedSlug(r.entity_slug) && /^fact:\d+$/.test(String(r.id)) &&
        r.lifecycle_state!=="cold_archived" && Date.parse(String(r.ingested_at))<=at);
      const skills=result.skills.filter(s=>includeSkills && s.status==="active" && s.id==="skill:"+s.name &&
        (s.source==="shared_skill_heads" || s.source==="host_skill_dir"));
      return {...result,items:entries,skills};
    },
    async expandWorld(id:string,level:"L1"|"L2",at=Date.now(),expectedEntity?:string){
      if(!/^(?:fact:[1-9]\d*|skill:[a-z0-9][a-z0-9_.-]{0,127})$/i.test(id))throw new Error("gbrain_invalid_params");
      const when=new Date(at).toISOString();
      const response=await this.expandMemories({ids:[id],level,asOf:when,knownAsOf:when});
      if(!response.items.length && response.deniedCount===1)throw new Error("gbrain_scope_denied");
      const [item]=response.items;
      if(response.items.length!==1 || item.id!==id || item.level!==level || response.deniedCount)
        throw new UnverifiedExpansion();
      if(id.startsWith("skill:")){
        if(item.status!=="active" || item.id!=="skill:"+item.name ||
          (item.source!=="shared_skill_heads" && item.source!=="host_skill_dir"))throw new Error("gbrain_scope_denied");
        // A directory-only skill cannot be presented as the implementation or a historical version.
        const complete=level==="L2" && !!item.files && item.revision!=null;
        return {level,id,kind:"skill" as const,complete,entry:item,verificationNotice:response.verificationNotice};
      }
      const anchor=record.parse(item.anchor);
      if(!anchor.entity_slug || id!=="fact:"+anchor.fact_id || expectedEntity && expectedEntity!==anchor.entity_slug ||
          restrictedSlug(String(anchor.entity_slug)) || anchor.visibility==="private" ||
          !(Date.parse(String(anchor.ingested_at))<=at) || String(item.provenance??"").startsWith("omb-self/"))
        throw new UnverifiedExpansion();
      if(anchor.is_invalidated || anchor.superseded_by || anchor.is_withdrawn || anchor.expired_at)
        throw new Error("gbrain_scope_denied");
      return {level,id,kind:"fact" as const,complete:level==="L2" && typeof item.full_content==="string",
        entry:item,anchor,verificationNotice:response.verificationNotice};
    },
    // Phase 2 native cognitive endpoints (thin wrappers; GBrain enforces 5D isolation).
    async indexMemories(opts: {
      query?: string;
      entity?: string;
      privateScope?: boolean;
      scope?: InternalMemoryScope;
      budgetTokens?: number;
      limit?: number;
      includeSkills?: boolean;
      timezone?: string;
      asOf?: string;
      knownAsOf?: string;
      includeInvalidated?: boolean;
    }): Promise<SharedMemoryIndexResult> {
      const scope = opts.scope ?? (opts.entity ? scopeForEntity(opts.entity, opts.privateScope === true) : SHARED_SCOPE);
      if(opts.budgetTokens!==undefined && opts.budgetTokens<80)throw new Error("gbrain_budget_exhausted");
      const raw = record.parse(await requestInternal("POST", "/internal/v1/memories/index", {
        scope,
        ...(opts.query ? { query: opts.query } : {}),
        ...(opts.entity ? { entity: opts.entity } : {}),
        ...(opts.budgetTokens !== undefined ? { budget_tokens: opts.budgetTokens } : {}),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts.includeSkills !== undefined ? { include_skills: opts.includeSkills } : {}),
        ...(opts.timezone ? { timezone: opts.timezone } : {}),
        ...(opts.asOf ? { as_of: opts.asOf, reference_time:opts.asOf } : {}),
        ...(opts.knownAsOf ? { known_as_of: opts.knownAsOf } : {}),
        ...(opts.includeInvalidated === true ? { include_invalidated: true } : {}),
      }));
      let remaining=Math.min(250,Math.floor((opts.budgetTokens??800)/4));
      const skills=(Array.isArray(raw.skills)?raw.skills:[]).filter(skill=>{
        const n=Number(skill?.estimated_tokens);
        if(!(n>0 && n<=remaining))return false;
        remaining-=n;
        return true;
      });
      return {
        source: SOURCE,
        disclosureLevel: "L0",
        items: Array.isArray(raw.items) ? raw.items as Array<Record<string, unknown>> : [],
        skills,
        total: Number(raw.total ?? 0),
        budgetTokens: Number(raw.budget_tokens ?? opts.budgetTokens ?? 800),
        budgetUsed: Number(raw.budget_used ?? 0),
        droppedCount: Number(raw.dropped_count ?? 0),
        temporalWindow: (raw.temporal_window && typeof raw.temporal_window === "object" ? raw.temporal_window as Record<string, unknown> : null),
        ...(raw.verification_notice ? { verificationNotice: raw.verification_notice as SharedMemoryIndexResult["verificationNotice"] } : {}),
      };
    },
    async expandMemories(opts: {
      ids: string[];
      level?: "L1" | "L2";
      entity?: string;
      privateScope?: boolean;
      scope?: InternalMemoryScope;
      timelineWindowSize?: number;
      asOf?: string;
      knownAsOf?: string;
      includeInvalidated?: boolean;
    }): Promise<SharedMemoryExpandResult> {
      const scope = opts.scope ?? (opts.entity ? scopeForEntity(opts.entity, opts.privateScope === true) : SHARED_SCOPE);
      const raw = record.parse(await requestInternal("POST", "/internal/v1/memories/expand", {
        scope,
        ids: opts.ids,
        level: opts.level ?? "L1",
        ...(opts.timelineWindowSize !== undefined ? { timeline_window_size: opts.timelineWindowSize } : {}),
        ...(opts.asOf ? { as_of: opts.asOf } : {}),
        ...(opts.knownAsOf ? { known_as_of: opts.knownAsOf } : {}),
        ...(opts.includeInvalidated === true ? { include_invalidated: true } : {}),
      }));
      return {
        source: SOURCE,
        disclosureLevel: raw.disclosure_level === "L2" ? "L2" : "L1",
        items: Array.isArray(raw.items) ? raw.items as Array<Record<string, unknown>> : [],
        total: Number(raw.total ?? 0),
        deniedCount: Number(raw.denied_count ?? 0),
        ...(raw.verification_notice ? { verificationNotice: raw.verification_notice as SharedMemoryExpandResult["verificationNotice"] } : {}),
      };
    },
    async getMentalModel(opts: {
      topic?: string;
      id?: string;
      entity?: string;
      privateScope?: boolean;
      scope?: InternalMemoryScope;
      includeHistory?: boolean;
    }): Promise<{ found: boolean; model: SharedMemoryMentalModel | null; versions?: Array<Record<string, unknown>> }> {
      const scope = opts.scope ?? (opts.entity ? scopeForEntity(opts.entity, opts.privateScope === true) : SHARED_SCOPE);
      const raw = record.parse(await requestInternal("POST", "/internal/v1/mental-models/get", {
        scope,
        ...(opts.topic ? { topic: opts.topic } : {}),
        ...(opts.id ? { id: opts.id } : {}),
        ...(opts.includeHistory === true ? { include_history: true } : {}),
      }));
      return {
        found: raw.found === true,
        model: (raw.model && typeof raw.model === "object" ? raw.model as SharedMemoryMentalModel : null),
        ...(Array.isArray(raw.versions) ? { versions: raw.versions as Array<Record<string, unknown>> } : {}),
      };
    },
    async listMentalModels(opts: {
      entity?: string;
      privateScope?: boolean;
      scope?: InternalMemoryScope;
      staleOnly?: boolean;
      q?: string;
      limit?: number;
      offset?: number;
    } = {}): Promise<{ models: SharedMemoryMentalModel[]; total: number }> {
      const scope = opts.scope ?? (opts.entity ? scopeForEntity(opts.entity, opts.privateScope === true) : SHARED_SCOPE);
      const raw = record.parse(await requestInternal("POST", "/internal/v1/mental-models/list", {
        scope,
        ...(opts.staleOnly === true ? { stale_only: true } : {}),
        ...(opts.q ? { q: opts.q } : {}),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts.offset !== undefined ? { offset: opts.offset } : {}),
      }));
      return {
        models: Array.isArray(raw.models) ? raw.models as SharedMemoryMentalModel[] : [],
        total: Number(raw.total ?? 0),
      };
    },
    async refreshMentalModel(opts: {
      topic: string;
      entity?: string;
      privateScope?: boolean;
      scope?: InternalMemoryScope;
      currentView?: string;
      causalLinks?: Array<{ ref: string; kind: string; reason: string; at?: string }>;
      supportingRefs?: string[];
      counterexampleRefs?: string[];
      validityBoundary?: string;
      invalidationConditions?: string[];
      triggerEvent?: string;
    }): Promise<{ model: SharedMemoryMentalModel; previousVersion: number }> {
      const scope = opts.scope ?? (opts.entity ? scopeForEntity(opts.entity, opts.privateScope === true) : SHARED_SCOPE);
      const raw = record.parse(await requestInternal("POST", "/internal/v1/mental-models/refresh", {
        scope,
        topic: opts.topic,
        ...(opts.entity ? { entity: opts.entity } : {}),
        ...(opts.currentView !== undefined ? { current_view: opts.currentView } : {}),
        ...(opts.causalLinks ? { causal_links: opts.causalLinks,replace_causal_links:true } : {}),
        ...(opts.supportingRefs ? { supporting_refs: opts.supportingRefs } : {}),
        ...(opts.counterexampleRefs ? { counterexample_refs: opts.counterexampleRefs } : {}),
        ...(opts.validityBoundary !== undefined ? { validity_boundary: opts.validityBoundary } : {}),
        ...(opts.invalidationConditions ? { invalidation_conditions: opts.invalidationConditions } : {}),
        ...(opts.triggerEvent ? { trigger_event: opts.triggerEvent } : {}),
      }));
      return {
        model: raw.model as SharedMemoryMentalModel,
        previousVersion: Number(raw.previous_version ?? 0),
      };
    },
    async runConsolidation(opts: {
      entity?: string;
      privateScope?: boolean;
      scope?: InternalMemoryScope;
      scales?: string[];
      timezone?: string;
      now?: string;
      onlyClosedWindows?: boolean;
      parts?: Array<{ scale: string; window_key: string; segment_key?:string; summary: string; fact_ids: string[]; slugs?: string[] }>;
    }): Promise<SharedMemoryConsolidationResult> {
      const scope = opts.scope ?? (opts.entity ? scopeForEntity(opts.entity, opts.privateScope === true) : SHARED_SCOPE);
      const raw = record.parse(await requestInternal("POST", "/internal/v1/consolidation/run", {
        scope,
        ...(opts.scales ? { scales: opts.scales } : {}),
        ...(opts.timezone ? { timezone: opts.timezone } : {}),
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.onlyClosedWindows === true ? { only_closed_windows: true } : {}),
        ...(opts.parts ? { parts: opts.parts } : {}),
      }));
      return {
        source: SOURCE,
        timezone: String(raw.timezone ?? opts.timezone ?? "Asia/Shanghai"),
        llmCalls: Number(raw.llm_calls ?? 0),
        noop: raw.noop === true,
        scalesRun: Array.isArray(raw.scales_run) ? raw.scales_run.map(String) : [],
        segmentsWritten: Number(raw.segments_written ?? 0),
        segments: Array.isArray(raw.segments) ? raw.segments as Array<Record<string, unknown>> : [],
        watermarks: Array.isArray(raw.watermarks) ? raw.watermarks as Array<Record<string, unknown>> : [],
      };
    },
    async consolidationStatus(opts: {
      entity?: string;
      privateScope?: boolean;
      scope?: InternalMemoryScope;
      scale?: string;
      windowKey?: string;
      status?: "active" | "invalidated" | "all";
    }): Promise<SharedMemoryConsolidationStatus> {
      const scope = opts.scope ?? (opts.entity ? scopeForEntity(opts.entity, opts.privateScope === true) : SHARED_SCOPE);
      const raw = record.parse(await requestInternal("POST", "/internal/v1/consolidation/status", {
        scope,
        ...(opts.scale ? { scale: opts.scale } : {}),
        ...(opts.windowKey ? { window_key: opts.windowKey } : {}),
        ...(opts.status ? { status: opts.status } : {}),
      }));
      return {
        source: SOURCE,
        watermarks: Array.isArray(raw.watermarks) ? raw.watermarks as Array<Record<string, unknown>> : [],
        segments: Array.isArray(raw.segments) ? raw.segments as Array<Record<string, unknown>> : [],
        activeCount: Number(raw.active_count ?? 0),
        invalidatedCount: Number(raw.invalidated_count ?? 0),
        authorityWhitelistCount: Number(raw.authority_whitelist_count ?? 0),
        ...(raw.triage_summary && typeof raw.triage_summary === "object" ? { triageSummary: raw.triage_summary as Record<string, unknown> } : {}),
      };
    },
    // Phase 3 native cognitive endpoints (utility closed-loop, triage, symmetric peers, dialectic synthesis).
    async sendUtility(input:{entity?:string;privateScope:boolean;taskId:string;events:SharedMemoryUtilityEvent[]}) {
      const invalid=input.events.some(e=>e.event_type==="independent_verified" && (!e.work_id || !e.evidence_ref ||
        !Number.isFinite(Number(e.window_start)) || !(Number(e.window_end)>Number(e.window_start))));
      if(invalid || !input.taskId || !this.writable || (input.privateScope && !input.entity))return {status:"rejected"} as const;
      for(let attempt=1;attempt<=2;attempt++){
        try{
          const result=await this.reportUtility(input);
          const status=result.skippedOverlap?"overlap":result.reported?"accepted":result.deduplicated?"duplicate":"unconfirmed";
          return {status,attempt,result};
        }catch(error){
          if(error instanceof Error && /scope_denied|invalid_params|permission_denied/.test(error.message))
            return {status:"rejected",attempt} as const;
        }
      }
      return {status:"unknown",attempt:2} as const;
    },
    async reportUtility(opts: {
      entity?: string;
      privateScope?: boolean;
      scope?: InternalMemoryScope;
      taskId?: string;
      events: SharedMemoryUtilityEvent[];
      coldShownThreshold?: number;
      coldRefutedThreshold?: number;
    }): Promise<SharedMemoryUtilityReportResult> {
      const scope = opts.scope ?? (opts.entity ? scopeForEntity(opts.entity, opts.privateScope === true) : SHARED_SCOPE);
      const raw = record.parse(await requestInternal("POST", "/internal/v1/memories/utility/report", {
        scope,
        ...(opts.taskId ? { task_id: opts.taskId } : {}),
        events: opts.events,
        ...(opts.coldShownThreshold !== undefined ? { cold_shown_threshold: opts.coldShownThreshold } : {}),
        ...(opts.coldRefutedThreshold !== undefined ? { cold_refuted_threshold: opts.coldRefutedThreshold } : {}),
      }));
      return {
        source: SOURCE,
        reported: Number(raw.reported ?? 0),
        deduplicated: Number(raw.deduplicated ?? 0),
        skippedOverlap: Number(raw.skipped_overlap ?? 0),
        coldArchivedIds: Array.isArray(raw.cold_archived_ids) ? raw.cold_archived_ids.map(String) : [],
        whitelistProtectedIds: Array.isArray(raw.whitelist_protected_ids) ? raw.whitelist_protected_ids.map(String) : [],
        results: Array.isArray(raw.results) ? raw.results as Array<Record<string, unknown>> : [],
      };
    },
    async utilityStats(opts: {
      entity?: string;
      privateScope?: boolean;
      scope?: InternalMemoryScope;
      factIds?: string[];
      lifecycleState?: "active" | "cold_archived" | "all";
      limit?: number;
    } = {}): Promise<SharedMemoryUtilityStats> {
      const scope = opts.scope ?? (opts.entity ? scopeForEntity(opts.entity, opts.privateScope === true) : SHARED_SCOPE);
      const raw = record.parse(await requestInternal("POST", "/internal/v1/memories/utility/stats", {
        scope,
        ...(opts.factIds ? { fact_ids: opts.factIds } : {}),
        ...(opts.lifecycleState ? { lifecycle_state: opts.lifecycleState } : {}),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      }));
      return {
        source: SOURCE,
        items: Array.isArray(raw.items) ? raw.items as Array<Record<string, unknown>> : [],
        total: Number(raw.total ?? 0),
        activeCount: Number(raw.active_count ?? 0),
        coldArchivedCount: Number(raw.cold_archived_count ?? 0),
        whitelistProtectedCount: Number(raw.whitelist_protected_count ?? 0),
        totalShown: Number(raw.total_shown ?? 0),
        totalCited: Number(raw.total_cited ?? 0),
        totalRefuted: Number(raw.total_refuted ?? 0),
        totalIndependentVerified: Number(raw.total_independent_verified ?? 0),
      };
    },
    async triageConsolidation(opts: {
      entity?: string;
      privateScope?: boolean;
      scope?: InternalMemoryScope;
      factIds?: string[];
      sinceFactId?: number;
      dryRun?: boolean;
      reEvaluate?: boolean;
      limit?: number;
    } = {}): Promise<SharedMemoryTriageResult> {
      const scope = opts.scope ?? (opts.entity ? scopeForEntity(opts.entity, opts.privateScope === true) : SHARED_SCOPE);
      const raw = record.parse(await requestInternal("POST", "/internal/v1/consolidation/triage", {
        scope,
        ...(opts.entity ? { entity: opts.entity } : {}),
        ...(opts.factIds ? { fact_ids: opts.factIds } : {}),
        ...(opts.sinceFactId !== undefined ? { since_fact_id: opts.sinceFactId } : {}),
        ...(opts.dryRun === true ? { dry_run: true } : {}),
        ...(opts.reEvaluate === true ? { re_evaluate: true } : {}),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      }));
      return {
        source: SOURCE,
        llmCalls: 0,
        totalEvaluated: Number(raw.total_evaluated ?? 0),
        keptIds: Array.isArray(raw.kept_ids) ? raw.kept_ids.map(String) : [],
        whitelistBypassIds: Array.isArray(raw.whitelist_bypass_ids) ? raw.whitelist_bypass_ids.map(String) : [],
        coldArchivedIds: Array.isArray(raw.cold_archived_ids) ? raw.cold_archived_ids.map(String) : [],
        skippedIds: Array.isArray(raw.skipped_ids) ? raw.skipped_ids.map(String) : [],
        reasonCounts: (raw.reason_counts && typeof raw.reason_counts === "object" ? raw.reason_counts as Record<string, number> : {}),
        decisions: Array.isArray(raw.decisions) ? raw.decisions as SharedMemoryTriageResult["decisions"] : [],
      };
    },
    async upsertPeerProfile(opts: {
      scope: InternalMemoryScope;
      peerRole?: "owner" | "self" | "peer";
      peerId?: string;
      summary?: string;
      preferences?: string[];
      redLines?: string[];
      capabilities?: string[];
      weaknesses?: string[];
      collaborationAgreements?: string[];
      reliabilityEvidence?: Array<{ ref: string; outcome: "supported" | "refuted" | "inconclusive"; note: string; at?: string }>;
      invalidationConditions?: string[];
      supportingRefs?: string[];
      counterexampleRefs?: string[];
      triggerEvent?: string;
    }): Promise<{ profile: SharedMemoryPeerProfile; previousVersion: number }> {
      const raw = record.parse(await requestInternal("POST", "/internal/v1/peers/profile/upsert", {
        scope: opts.scope,
        ...(opts.peerRole ? { peer_role: opts.peerRole } : {}),
        ...(opts.peerId ? { peer_id: opts.peerId } : {}),
        ...(opts.summary !== undefined ? { summary: opts.summary } : {}),
        ...(opts.preferences ? { preferences: opts.preferences } : {}),
        ...(opts.redLines ? { red_lines: opts.redLines } : {}),
        ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
        ...(opts.weaknesses ? { weaknesses: opts.weaknesses } : {}),
        ...(opts.collaborationAgreements ? { collaboration_agreements: opts.collaborationAgreements } : {}),
        ...(opts.reliabilityEvidence ? { reliability_evidence: opts.reliabilityEvidence } : {}),
        ...(opts.invalidationConditions ? { invalidation_conditions: opts.invalidationConditions } : {}),
        ...(opts.supportingRefs ? { supporting_refs: opts.supportingRefs } : {}),
        ...(opts.counterexampleRefs ? { counterexample_refs: opts.counterexampleRefs } : {}),
        ...(opts.triggerEvent ? { trigger_event: opts.triggerEvent } : {}),
      }));
      return {
        profile: raw.profile as SharedMemoryPeerProfile,
        previousVersion: Number(raw.previous_version ?? 0),
      };
    },
    async getPeerProfile(opts: {
      scope: InternalMemoryScope;
      id?: string;
      peerRole?: "owner" | "self" | "peer";
      peerId?: string;
      includeHistory?: boolean;
      knownAsOf?: string;
    }): Promise<{ found: boolean; profile: SharedMemoryPeerProfile | null; versions?: Array<Record<string, unknown>> }> {
      const raw = record.parse(await requestInternal("POST", "/internal/v1/peers/profile/get", {
        scope: opts.scope,
        ...(opts.id ? { id: opts.id } : {}),
        ...(opts.peerRole ? { peer_role: opts.peerRole } : {}),
        ...(opts.peerId ? { peer_id: opts.peerId } : {}),
        ...(opts.includeHistory === true ? { include_history: true } : {}),
        ...(opts.knownAsOf ? { known_as_of: opts.knownAsOf } : {}),
      }));
      return {
        found: raw.found === true,
        profile: (raw.profile && typeof raw.profile === "object" ? raw.profile as SharedMemoryPeerProfile : null),
        ...(Array.isArray(raw.versions) ? { versions: raw.versions as Array<Record<string, unknown>> } : {}),
      };
    },
    async listPeerProfiles(opts: {
      scope: InternalMemoryScope;
      peerRole?: "owner" | "self" | "peer";
      staleOnly?: boolean;
      limit?: number;
      offset?: number;
    }): Promise<{ profiles: SharedMemoryPeerProfile[]; total: number }> {
      const raw = record.parse(await requestInternal("POST", "/internal/v1/peers/profile/list", {
        scope: opts.scope,
        ...(opts.peerRole ? { peer_role: opts.peerRole } : {}),
        ...(opts.staleOnly === true ? { stale_only: true } : {}),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts.offset !== undefined ? { offset: opts.offset } : {}),
      }));
      return {
        profiles: Array.isArray(raw.profiles) ? raw.profiles as SharedMemoryPeerProfile[] : [],
        total: Number(raw.total ?? 0),
      };
    },
    async dialecticRecall(opts: {
      query: string;
      entity?: string;
      privateScope?: boolean;
      scope?: InternalMemoryScope;
      topic?: string;
      timezone?: string;
      asOf?: string;
      knownAsOf?: string;
      since?: string;
      until?: string;
      includeCold?: boolean;
      includePeers?: boolean;
      limit?: number;
    }): Promise<SharedMemoryDialecticResult> {
      const scope = opts.scope ?? (opts.entity ? scopeForEntity(opts.entity, opts.privateScope === true) : SHARED_SCOPE);
      const raw = record.parse(await requestInternal("POST", "/internal/v1/memories/dialectic", {
        scope,
        query: opts.query,
        ...(opts.entity ? { entity: opts.entity } : {}),
        ...(opts.topic ? { topic: opts.topic } : {}),
        ...(opts.timezone ? { timezone: opts.timezone } : {}),
        ...(opts.asOf ? { as_of: opts.asOf, reference_time:opts.asOf } : {}),
        ...(opts.knownAsOf ? { known_as_of: opts.knownAsOf } : {}),
        ...(opts.since ? { since: opts.since } : {}),
        ...(opts.until ? { until: opts.until } : {}),
        ...(opts.includeCold === true ? { include_cold: true } : {}),
        ...(opts.includePeers === false ? { include_peers: false } : {}),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      }));
      return {
        source: SOURCE,
        mode: raw.mode === "deterministic_zero_llm" ? raw.mode : "external_synthesizer",
        llmCalls: Number(raw.llm_calls ?? -1),
        sufficientEvidence: raw.sufficient_evidence === true,
        synthesis: String(raw.synthesis ?? ""),
        evolutionTimeline: Array.isArray(raw.evolution_timeline) ? raw.evolution_timeline as SharedMemoryDialecticResult["evolutionTimeline"] : [],
        supportingEvidence: Array.isArray(raw.supporting_evidence) ? raw.supporting_evidence as Array<Record<string, unknown>> : [],
        counterexamples: Array.isArray(raw.counterexamples) ? raw.counterexamples as Array<Record<string, unknown>> : [],
        openUncertainties: Array.isArray(raw.open_uncertainties) ? raw.open_uncertainties.map(String) : [],
        citations: Array.isArray(raw.citations) ? raw.citations as SharedMemoryDialecticResult["citations"] : [],
        mentalModels: Array.isArray(raw.mental_models) ? raw.mental_models as Array<Record<string, unknown>> : [],
        consolidationSegments: Array.isArray(raw.consolidation_segments) ? raw.consolidation_segments as Array<Record<string, unknown>> : [],
        peerProfiles: Array.isArray(raw.peer_profiles) ? raw.peer_profiles as Array<Record<string, unknown>> : [],
        temporalWindow: (raw.temporal_window && typeof raw.temporal_window === "object" ? raw.temporal_window as Record<string, unknown> : null),
        ...(raw.verification_notice ? { verificationNotice: raw.verification_notice as SharedMemoryDialecticResult["verificationNotice"] } : {}),
        degradedReasons: Array.isArray(raw.degraded_reasons) ? raw.degraded_reasons.map(String) : [],
      };
    },
  };
}
