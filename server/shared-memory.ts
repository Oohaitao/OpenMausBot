import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { textTokens } from "./drivers/chat-context-room.ts";
import type {
  SharedMemoryCapabilities,
  SharedMemoryDocumentReceipt,
  SharedMemoryCapabilityFlags,
  SharedMemoryForgetReceipt,
  SharedMemoryHit,
  SharedMemoryList,
  SharedMemoryPage,
  SharedMemoryPageHistory,
  SharedMemoryPageRef,
  SharedMemoryReceipt,
  SharedMemorySearch,
} from "../shared/shared-memory.ts";
import { DURABLE_MEMORY_LAYERS, type DurableMemoryLayer } from "../shared/shared-memory.ts";
import { RemoteMcpClient } from "./mcp-http.ts";

const SOURCE = "default" as const;
const LIMIT = 20;
// GBrain owns tokenization, chunking, multi-vector retrieval and delivery.
// This is a transport byte limit, not an embedding or document-token limit.
export const personalEntity = (value?:string|null) => value?.startsWith("openmausbot-self-") === true;
// Account and subject inventories have separate readers. A shared index, link or cursor cannot grant access.
const restrictedSlug=(value?:string|null)=>personalEntity(value) ||
  /(?:^|[/-])account-\d+(?:\/|$)|^quant\/equity\/owner-|^alpha-x-.*-owner-\d+$|^openmausbot-[a-f0-9]{28}$/i.test(value??"");
function publicPage(slug:string){
  if(restrictedSlug(slug))throw new Error("private_subject");
}
function publicHistory(value:unknown):unknown{
  if(typeof value==="string")return restrictedSlug(value)?null:value;
  if(Array.isArray(value))return value.map(publicHistory).filter(row=>row!==null);
  if(value && typeof value==="object"){
    const row=value as Record<string,unknown>;
    if(row.visibility==="private" || Object.values(row).some(v=>typeof v==="string" && restrictedSlug(v)))return null;
    return Object.fromEntries(Object.entries(row).map(([key,item])=>[key,publicHistory(item)]));
  }
  return value;
}
export const MEMORY_BODY_BYTES = 1_000_000;
export const MEMORY_TIMEOUT_MS = 180_000;
export const memorySearchInput = z.object({ query: z.string().refine(v=>v.trim().length>0), entity:z.string().trim().min(1).max(160).optional() }).strict();
export const durableMemoryLayer = z.enum(DURABLE_MEMORY_LAYERS);
export const memoryDocument = z.object({
  requestId: z.uuid(),
  content: z.string().refine(v=>v.trim().length>0),
  layer: durableMemoryLayer.optional(),
  evidenceRefs: z.array(z.string().trim().min(1).max(500)).optional(),
}).strict();
const WINDOW_RECALL = { return_unit: "window", return_window: 1, budget_tokens: 8192, budget_policy: "query_first" } as const;
const record = z.record(z.string(), z.unknown());
const oauthReply = z.object({ access_token: z.string().regex(/^\S+$/), expires_in: z.unknown().optional() });
const toolSpec = z.object({ name: z.string(), inputSchema: z.unknown().optional() });

export const memorySlug = z.string().min(1).max(500).refine((slug) => !slug.includes("\0") && !slug.includes("..") && !slug.startsWith("/"));

function configuredUrl(value: string | undefined, httpHosts: Set<string>): URL | null {
  const url = URL.parse(value?.trim() ?? "");
  if (!url || url.username || url.password || url.hash) return null;
  return url.protocol === "https:" || (url.protocol === "http:" && httpHosts.has(url.hostname)) ? url : null;
}

function gbrainConfig(env: NodeJS.ProcessEnv) {
  const httpHosts = new Set(["localhost", "127.0.0.1", "[::1]", ...(env.GBRAIN_HTTP_ALLOWED_HOSTS ?? "").toLowerCase().split(",").map((host) => host.trim())]);
  const endpoint = configuredUrl(env.GBRAIN_MCP_URL, httpHosts);
  const tokenUrl = configuredUrl(env.GBRAIN_OAUTH_TOKEN_URL, httpHosts);
  let clientId = env.GBRAIN_CLIENT_ID?.trim();
  let clientSecret = env.GBRAIN_CLIENT_SECRET?.trim();
  // A native GBrain credential handoff can be mounted by systemd LoadCredential.
  // The path is server-side only and is never passed to agent tools or returned by an API.
  if (env.GBRAIN_CREDENTIAL_FILE) {
    try {
      const credential = z.object({source_id:z.literal(SOURCE),client_id:z.string().min(1),client_secret:z.string().min(1)})
        .parse(JSON.parse(readFileSync(env.GBRAIN_CREDENTIAL_FILE,"utf8")));
      clientId = credential.client_id;
      clientSecret = credential.client_secret;
    } catch { return null; }
  }
  const scope = env.GBRAIN_OAUTH_SCOPE?.trim() || "read";
  return endpoint && tokenUrl && clientId && clientSecret ? { endpoint, tokenUrl, clientId, clientSecret, scope } : null;
}

type GBrainConfig = NonNullable<ReturnType<typeof gbrainConfig>>;
type GBrainTool = "list_pages" | "get_page" | "get_versions" | "get_links" | "sources_list" | "recall" | "remember" | "forget" | "put_page" | "get_write_request";
type ToolSpec = z.infer<typeof toolSpec>;

export const memoryWrite = z.object({
  requestId: z.uuid(),
  entity: z.string().trim().min(1).max(160),
  fact: z.string().refine(v=>v.trim().length>0),
  provenance: z.string().trim().min(1).max(500),
  replaces: z.string().trim().min(1).max(100).optional(),
}).strict();

export const memoryForget = z.object({
  requestId: z.uuid(),
  id: z.string().trim().min(1).max(100),
  reason: z.string().trim().min(1).max(300),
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

function pageRef(row: Record<string, unknown>): SharedMemoryPageRef {
  sameSource(row);
  const slug = memorySlug.parse(row.slug ?? row.path);
  return { slug, ...(layerOf(slug) ? {memoryLayer:layerOf(slug)} : {}), title: text(row.title) || slug, revision: text(row.revision), updatedAt: text(row.updated_at ?? row.updatedAt) };
}

function hit(value: unknown, kind: "fact" | "document"): SharedMemoryHit | null {
  const row = record.parse(value);
  sameSource(row);
  if (row.expired_at != null || row.superseded_by != null || row.deleted_at != null) return null;
  const content = [row.fact, row.chunk, row.chunk_text, row.snippet, row.content, row.text].find((field) => typeof field === "string");
  if (typeof content !== "string" || !content.trim()) return null;
  const slug = memorySlug.safeParse(row.slug ?? (kind === "fact" && typeof row.entity_slug==="string" && layerOf(row.entity_slug) ? row.entity_slug : undefined));
  const memoryLayer = layerOf(slug.success ? slug.data : null);
  const factId = row.fact_id ?? row.id;
  return {
    id: kind==="fact" ? text(factId) ?? (typeof factId === "number" ? String(factId) : null) : null,
    slug: slug.success ? slug.data : null,
    title: text(row.title),
    text: content,
    provenance: text(row.provenance),
    kind,
    ...(memoryLayer ? {memoryLayer} : {}),
    ...(kind==="fact" && typeof row.entity_slug==="string" ? {entity:row.entity_slug} : {}),
    ...(typeof row.created_at==="string" ? {createdAt:row.created_at} : {}),
    ...(typeof row.relevance==="number" ? {relevance:row.relevance} : {}),
    ...((row.visibility === "private" || row.visibility === "world") ? {visibility:row.visibility} : {}),
    ...(row.delivered!==undefined ? {delivery:row.delivered} : {}),
  };
}

function capabilityFlags(specs: ToolSpec[]): SharedMemoryCapabilityFlags {
  const names = new Set(specs.map((spec) => spec.name));
  const listSpec = specs.find((spec) => spec.name === "list_pages");
  const schema = record.safeParse(listSpec?.inputSchema);
  const properties = schema.success ? record.safeParse(schema.data.properties) : null;
  return {
    listPages: names.has("list_pages"),
    getPage: names.has("get_page"),
    putPage: names.has("put_page"),
    writeRequest: names.has("get_write_request"),
    offsetPagination: Boolean(properties?.success && Object.hasOwn(properties.data, "offset")),
    getVersions: names.has("get_versions"),
    getLinks: names.has("get_links"),
    recall: names.has("recall"),
    remember: names.has("remember"),
    forget: names.has("forget"),
    sourcesList: names.has("sources_list"),
    schemaStats: names.has("schema_stats"),
  };
}

function sourceIds(value: unknown): string[] {
  const rows = Array.isArray(value)
    ? value
    : record.safeParse(value).success
      ? ((value as Record<string, unknown>).sources ?? (value as Record<string, unknown>).items)
      : null;
  if (!Array.isArray(rows)) throw new Error("gbrain_sources_unverified");
  return rows
    .map((entry) => {
      const parsed = record.safeParse(entry);
      if (!parsed.success) return null;
      return text(parsed.data.id ?? parsed.data.source_id ?? parsed.data.sourceId);
    })
    .filter((id): id is string => Boolean(id));
}


/** Errors retained in a ledger must contain no provider text or credentials. */
export function memoryFailure(error:unknown) {
  return error instanceof Error && /^gbrain_[a-z0-9_]{1,64}$/.test(error.message) ? error.message : "memory_unconfirmed";
}
function writeFailure(row:Record<string,unknown>) {
  const code=row.write_error??row.code??row.error;
  if(typeof code==="string" && /^(purged_content|permission_denied|idempotency_conflict|invalid_params|write_gate_rejected|revision_conflict|write_pending|content_rejected)$/.test(code))
    throw new Error("gbrain_"+code);
  if(["failed","cancelled","conflict"].includes(String(row.state)))throw new Error("gbrain_write_failed");
}

function factReceipt(response:Record<string,unknown>):SharedMemoryReceipt {
  writeFailure(response);
  if (response.source_id !== undefined || response.sourceId !== undefined) sameSource(response);
  if (response.state !== "committed") throw new Error("gbrain_write_unconfirmed");
  const status = z.enum(["inserted", "duplicate", "superseded"]).parse(response.status);
  const id = String(z.union([z.string().min(1), z.number().int()]).parse(response.id));
  const replacedId = status === "superseded" && response.superseded_fact_id != null
    ? String(z.union([z.string().min(1),z.number().int().positive()]).parse(response.superseded_fact_id)) : undefined;
  const contested = record.safeParse(response.contested);
  const proposal = contested.success ? text(contested.data.proposal_ref) : null;
  return { source: SOURCE, id, status, ...(replacedId ? { replacedId } : {}),
    ...(proposal ? { conflictProposalRef: proposal } : {}),
    ...(response.degraded_dedup === true ? { degradedDedup: true } : {}) };
}

function unwrapTool(value: unknown, pendingWrite = false, lookup = false): unknown {
  for (let depth = 0; depth < 5; depth += 1) {
    const answer = record.safeParse(value);
    if (!answer.success) return value;
    if (answer.data.isError === true) {
      const part = Array.isArray(answer.data.content) ? answer.data.content.find(item=>record.safeParse(item).success && (item as Record<string,unknown>).type==="text") : undefined;
      const detail = record.safeParse(answer.data.structuredContent ?? (part && typeof part.text==="string" && part.text.trim().startsWith("{") ? JSON.parse(part.text) : null));
      if (detail.success && detail.data.code==="page_not_found")throw new Error("gbrain_page_not_found");
      if (pendingWrite) {
        if (detail.success && (detail.data.code==="write_pending"||detail.data.error==="write_pending"||detail.data.write_error==="write_pending")) {
          const receipt=record.safeParse(detail.data.write_request);
          if(receipt.success)return receipt.data;
        }
      }
      if(detail.success){
        if(lookup && detail.data.code==="not_found")return undefined;
        writeFailure(detail.data);
      }
      throw new Error("gbrain_tool_failed");
    }
    if (answer.data.structuredContent !== undefined) { value = answer.data.structuredContent; continue; }
    if (answer.data.result !== undefined) { value = answer.data.result; continue; }
    if (Array.isArray(answer.data.content)) {
      const part = answer.data.content.map((item) => record.parse(item)).find((item) => item.type === "text" && typeof item.text === "string");
      if (!part) throw new Error("gbrain_tool_reply_unverified");
      value = JSON.parse(part.text as string) as unknown;
      continue;
    }
    return value;
  }
  throw new Error("gbrain_tool_reply_unverified");
}

function documentReceipt(response:Record<string,unknown>,requestId:string,slug:string):SharedMemoryDocumentReceipt {
  if((response.client_request_id??response.request_id)!==requestId)throw new Error("gbrain_document_request_unverified");
  if(response.state==="queued"||response.state==="running"||response.state==="recovering"||response.state==="deferred")
    return {source:SOURCE,slug,requestId,state:"pending"};
  if(response.state!=="committed"||response.slug!==slug)throw new Error("gbrain_document_write_unconfirmed");
  sameSource(response);
  return {source:SOURCE,slug,requestId,state:"committed",revision:text(response.revision)??undefined,searchable:typeof response.searchable==="boolean"||response.searchable==="pending"?response.searchable:undefined};
}

export function createSharedMemory(env: NodeJS.ProcessEnv = process.env) {
  const config = gbrainConfig(env);
  let cached: { token: string; expiresAt: number } | undefined;
  let authorizing: Promise<string> | undefined;
  const anchors=new Set<string>();

  function authorize(settings: GBrainConfig): Promise<string> {
    if (cached && cached.expiresAt - Date.now() > 30_000) return Promise.resolve(cached.token);
    if (authorizing) return authorizing;
    authorizing = (async () => {
      const body = new URLSearchParams({ grant_type: "client_credentials", scope: settings.scope });
      const credential = Buffer.from(`${settings.clientId}:${settings.clientSecret}`).toString("base64");
      const reply = await fetch(settings.tokenUrl, {
        method: "POST", body, headers: { Authorization: `Basic ${credential}` },
        redirect: "error", signal: AbortSignal.timeout(6_000),
      });
      if (!reply.ok) { await reply.body?.cancel(); throw new Error("gbrain_oauth_unavailable"); }
      const token = oauthReply.parse(await reply.json());
      const ttl = Number(token.expires_in);
      if (Number.isFinite(ttl) && ttl > 0) cached = { token: token.access_token, expiresAt: Date.now() + ttl * 1_000 };
      return token.access_token;
    })().finally(() => { authorizing = undefined; });
    return authorizing;
  }

  async function withClient<T>(run: (client: RemoteMcpClient, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!config) throw new Error("gbrain_not_configured");
    const token = await authorize(config);
    const client = new RemoteMcpClient({ type: "http", url: config.endpoint.href, headers: { Authorization: `Bearer ${token}` } }, {
      maxBytes: 1024 * 1024,
      fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
    });
    const signal = AbortSignal.timeout(MEMORY_TIMEOUT_MS);
    try {
      await client.initialize("OpenMausBot shared memory", signal);
      return await run(client, signal);
    } finally {
      await client.close();
    }
  }

  async function listToolSpecs(client: RemoteMcpClient, signal: AbortSignal): Promise<{ specs: ToolSpec[]; complete: boolean }> {
    const specs: ToolSpec[] = [];
    let cursor: string | undefined;
    do {
      const page = z.object({ tools: z.array(toolSpec), nextCursor: z.string().optional() })
        .parse(await client.request("tools/list", cursor ? { cursor } : {}, signal));
      specs.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor && specs.length < 1000);
    if (!cursor && specs.some(spec=>spec.name==="request_tools")) {
      const missing=["list_pages","get_page","put_page","get_write_request","get_versions","get_links","sources_list","schema_stats","forget"]
        .filter(name=>!specs.some(spec=>spec.name===name));
      if(missing.length) {
        const raw=unwrapTool(await client.request("tools/call",{name:"request_tools",arguments:{tools:missing}},signal));
        const row=record.parse(raw);
        if(Array.isArray(row.tools)){
          for(const value of row.tools){
            const found=toolSpec.safeParse(value);
            if(found.success && missing.includes(found.data.name))specs.push(found.data);
          }
        }
      }
    }
    return { specs, complete: !cursor };
  }

  async function call(name: GBrainTool, args: Record<string, unknown>, includeSource = true): Promise<unknown> {
    return withClient(async (client, signal) => {
      const toolArgs = includeSource ? { ...args, source_id: SOURCE } : args;
      return unwrapTool(await client.request("tools/call", { name, arguments: toolArgs }, signal),name==="put_page",name==="get_write_request");
    });
  }

  // Shared fact identity and report provenance use the same active, public inventory.
  async function worldFacts(entity:string) {
    const value=record.parse(await call("recall",{entity,limit:100,include_meta:true}));
    if(value.facts_degraded)throw new Error("gbrain_inventory_degraded");
    const rows=z.array(record).parse(value.facts);
    const items=rows.filter(r=>r.entity_slug===entity && r.visibility==="world")
      .map(r=>hit(r,"fact")).filter(item=>item!==null);
    return {items,complete:rows.length<100};
  }

  return {
    configured: Boolean(config),
    writable: config?.scope.split(/\s+/).includes("write") === true,
    async capabilities(): Promise<SharedMemoryCapabilities> {
      const { specs, complete } = await withClient(listToolSpecs);
      const tools = [...new Set(specs.map((spec) => spec.name))].sort();
      return {
        source: SOURCE,
        tools,
        complete,
        writeEnabled: config?.scope.split(/\s+/).includes("write") === true,
        supported: capabilityFlags(specs),
      };
    },
    async list(layer?: DurableMemoryLayer): Promise<SharedMemoryList> {
      const value = await call("list_pages", { sort: "updated_desc", limit: LIMIT, ...(layer ? {slug_prefix:layerPrefix(layer)} : {}) });
      const collection = Array.isArray(value) ? value : record.parse(value);
      const rows = Array.isArray(collection) ? collection : collection.pages ?? collection.items ?? collection.results;
      const pages = z.array(record).parse(rows).filter(row=>row.visibility!=="private").map(pageRef)
        .filter(page=>!restrictedSlug(page.slug) && (!layer || page.memoryLayer===layer)).slice(0,LIMIT);
      return { source: SOURCE, pages };
    },
    // Private episodes must never pass through the general knowledge API, even on an exact entity lookup.
    async personalMatches(query:string,entities:Set<string>){
      // GBrain applies entity before ranking. The private flag is checked again on the exact fact.
      const batches=await Promise.all([...entities].map(async entity=>{
        if(!personalEntity(entity))throw new Error("invalid_subject");
        const result=record.parse(await call("recall",{question:query,entity,limit:20,include_meta:true}));
        if(result.facts_degraded)throw new Error("gbrain_inventory_degraded");
        return z.array(record).parse(result.facts).flatMap(r=>{
          if(r.visibility!=="private" || r.entity_slug!==entity)return [];
          const item=hit(r,"fact");
          if(!item?.id)return [];
          const score=typeof r.rank_score==="number"?r.rank_score:item.relevance??0;
          return [{entity,id:item.id,score,weighted:typeof r.confidence_factor==="number"}];
        });
      }));
      return batches.flat().sort((a,b)=>b.score-a.score).slice(0,20);
    },
    async personalFacts(entity:string) {
      if(!personalEntity(entity))throw new Error("invalid_subject");
      const value=record.parse(await call("recall",{entity,limit:100,include_meta:true}));
      if(value.facts_degraded)throw new Error("gbrain_inventory_degraded");
      return z.array(record).parse(value.facts).filter(r=>r.entity_slug===entity && r.visibility==="private")
        .map(r=>hit(r,"fact")).filter(item=>item!==null);
    },
    // Legacy private mandate facts are only accessible through a ledger-derived exact anchor.
    async mandateFacts(entity:string,tokens:number):Promise<SharedMemorySearch> {
      if(!/^openmausbot-[a-f0-9]{28}$/.test(entity))throw new Error("private_subject");
      const value=record.parse(await call("recall",{entity,limit:100,include_meta:true,budget_tokens:tokens}));
      const items=z.array(record).parse(value.facts).filter(row=>row.entity_slug===entity && row.visibility==="private")
        .map(row=>hit(row,"fact")).filter(item=>item!==null);
      return {source:SOURCE,items,degraded:Boolean(value.facts_degraded)};
    },
    async search(query: string, entity?:string, budgetTokens:number=WINDOW_RECALL.budget_tokens): Promise<SharedMemorySearch> {
      if(restrictedSlug(entity))throw new Error("private_subject");
      // GBrain applies entity to facts only. A semantic query also returns unrelated document windows.
      const result = await call("recall", entity && query.trim() === entity
        ? { entity, limit: 20, include_meta: true }
        : { query, ...(entity ? {entity} : {}), limit: 20, ...WINDOW_RECALL, budget_tokens:budgetTokens, include_meta:true });
      const answer = z.object({ facts: z.array(z.unknown()), results: z.array(z.unknown()).default([]),
        budget_tokens:z.number().optional(),budget_used:z.number().optional(),dropped_count:z.number().optional(),
        search_degraded:z.unknown().optional(),facts_degraded:z.unknown().optional(),delivery:z.unknown().optional(),
        _meta:z.object({access:z.object({relaxation:z.string().optional()}).optional()}).optional() }).parse(result);
      if (entity) {
        const items: SharedMemoryHit[] = [];
        let budgetUsed = 0, droppedCount = answer.dropped_count ?? 0;
        for (const value of answer.facts) {
          const row = record.parse(value);
          if (row.entity_slug !== entity || row.visibility==="private" || row.expired_at != null || row.superseded_by != null) continue;
          const item = hit(row, "fact");
          if (!item || item.provenance?.startsWith("omb-self/") || restrictedSlug(item.slug)) continue;
          const size = textTokens(JSON.stringify(item));
          if (budgetUsed + size > budgetTokens) { droppedCount++; continue; }
          items.push(item);
          budgetUsed += size;
        }
        return { source: SOURCE, items, budgetTokens, budgetUsed, remoteUsed:answer.budget_used, droppedCount, budgetBasis: "TEXT_TOKENS_ESTIMATE",
          degraded: Boolean(answer.facts_degraded) };
      }
      const items = [...answer.facts.map(value=>hit(value,"fact")), ...answer.results.map(value=>hit(value,"document"))]
        .filter(item=>item!==null).filter(item=>item.visibility!=="private" && !restrictedSlug(item.entity) && !restrictedSlug(item.slug) &&
          !item.provenance?.startsWith("omb-self/"));
      return { source: SOURCE, items, ...(answer._meta?.access?.relaxation ? {accessRelaxation:answer._meta.access.relaxation} : {}), budgetTokens:answer.budget_tokens??budgetTokens,
        budgetUsed:answer.budget_used,droppedCount:answer.dropped_count,
        degraded:Boolean(answer.search_degraded||answer.facts_degraded),delivery:answer.delivery };
    },
    // Entity inventories are explicit identity checks, not semantic searches.
    worldFacts,
    async activeWorldFact(entity:string,id:string) {
      const {items,complete}=await worldFacts(entity);
      const row=items.find(r=>r.id===id);
      if(!row && !complete)throw new Error("gbrain_inventory_incomplete");
      return row??null;
    },
    // Home returns updated_at on list_pages and revision on get_page.
    async pageMetadata(slug:string):Promise<SharedMemoryPageRef | undefined> {
      publicPage(slug);
      const value=await call("list_pages",{slug_prefix:slug,limit:LIMIT,sort:"updated_desc"});
      const rows=Array.isArray(value)?value:record.parse(value);
      return z.array(record).parse(Array.isArray(rows)?rows:rows.pages??rows.items??rows.results)
        .filter(row=>row.visibility!=="private").map(pageRef).find(p=>p.slug===slug);
    },
    async page(slug: string, cursor?: string, windowBytes?:{offset:number;length:number}): Promise<SharedMemoryPage> {
      publicPage(slug);
      // Native markdown windows work for small and large pages alike, and the
      // opaque GBrain cursor pins source/page/revision. No local text slicing.
      const answer = record.parse(await call("get_page", {slug,body:"window",view:"markdown",
        ...(cursor?{cursor}:{bytes:windowBytes??{offset:0,length:40_000}}),max_bytes:windowBytes?.length??40_000}));
      const row = record.parse(answer.page ?? answer);
      const page = pageRef(row);
      const window = record.safeParse(row.window);
      const content = window.success ? text(window.data.text) : (!cursor && row.truncated!==true ? text(row.content) : null);
      if (page.slug !== slug || content === null || row.body_omitted===true) throw new Error("gbrain_page_unverified");
      const tags = Array.isArray(row.tags) ? row.tags.filter((tag):tag is string=>typeof tag==="string") : [];
      const size=record.safeParse(row.size);
      const number=(value:unknown)=>typeof value==="number"?value:undefined;
      const nextCursor=text(row.next_cursor)??undefined;
      const byteEnd=window.success?number(window.data.byte_end):undefined;
      const totalBytes=size.success?number(size.data.total_bytes):undefined;
      if ((nextCursor && nextCursor===cursor) || (byteEnd!==undefined && totalBytes!==undefined && byteEnd<totalBytes && !nextCursor))
        throw new Error("gbrain_page_incomplete");
      const frontmatter=record.safeParse(row.frontmatter);
      if(row.visibility==="private" || frontmatter.success && frontmatter.data.visibility==="private")throw new Error("private_subject");
      return { source:SOURCE,page:{...page,content,tags,nextCursor,type:text(row.type)??undefined,
        visibility:text(row.visibility??(frontmatter.success?frontmatter.data.visibility:undefined))??undefined,
        byteStart:window.success?number(window.data.byte_start):undefined,
        byteEnd,
        totalBytes} };
    },
    async document(input:z.infer<typeof memoryDocument>):Promise<SharedMemoryDocumentReceipt> {
      // Separate document writes from fact replacement. The stable request id
      // makes creation idempotent; no force/overwrite, no client-made chunks.
      const slug=documentSlug(input.requestId,input.layer);
      // Models may quote page links as [[slug]]. Normalize the same native reference before counting parents.
      const refs=[...new Set((input.evidenceRefs ?? []).map(ref => {
        const linked = /^\[\[([^[\]]+)\]\]$/.exec(ref)?.[1];
        return linked && memorySlug.safeParse(linked).success && layerOf(linked) ? linked : ref;
      }))];
      if(input.layer && !refs.length)throw new Error("layered_memory_requires_evidence");
      if(input.layer==="DISTANT_TERM"){
        const parents=refs.filter(ref=>layerOf(ref)==="LONG_TERM");
        if(parents.length<2)throw new Error("distant_memory_requires_two_long_term_sources");
        await Promise.all(parents.map(ref=>this.page(ref)));
      }
      // Native page links retain source evidence without replacing the original text.
      const content=input.layer ? input.content+"\n\n## Memory evidence references\n"+refs.map(ref=>"- "+(layerOf(ref) ? "[["+ref+"]]" : ref)).join("\n")+"\n" : input.content;
      const response=record.parse(await call("put_page", {slug,content,request_id:input.requestId,
        content_origin:"tool_output",wait_ms:30_000}));
      return documentReceipt(response,input.requestId,slug);
    },
    async documentReceipt(requestId:string, layer?:DurableMemoryLayer):Promise<SharedMemoryDocumentReceipt> {
      const response=record.parse(await call("get_write_request",{request_id:requestId},false));
      return documentReceipt(response,requestId,documentSlug(requestId,layer));
    },
    async pageHistory(slug: string, kind: "versions" | "links"): Promise<SharedMemoryPageHistory> {
      publicPage(slug);
      const toolName = kind === "versions" ? "get_versions" : "get_links";
      return withClient(async (client, signal) => {
        const { specs } = await listToolSpecs(client, signal);
        const supported = capabilityFlags(specs);
        if ((kind === "versions" && !supported.getVersions) || (kind === "links" && !supported.getLinks)) {
          throw new Error("gbrain_page_history_not_exposed");
        }
        if (kind === "links") {
          const result = unwrapTool(await client.request("tools/call", { name: toolName, arguments: { source_id: SOURCE, slug } }, signal));
          return { source: SOURCE, slug, kind, scopeVerification: "source_qualified", result:publicHistory(result) };
        }
        try {
          const result = unwrapTool(await client.request("tools/call", { name: toolName, arguments: { source_id: SOURCE, slug } }, signal));
          return { source: SOURCE, slug, kind, scopeVerification: "source_qualified", result:publicHistory(result) };
        } catch (error) {
          if (!(error instanceof Error) || error.message !== "gbrain_tool_failed") throw error;
          // Older deployments expose source_id on get_versions only with known_as_of.
          // Slug-only fallback is allowed strictly when sources_list proves this bearer sees only default.
          if (!supported.sourcesList) throw new Error("gbrain_version_history_source_scope_unproven");
          const accessible = sourceIds(unwrapTool(await client.request("tools/call", { name: "sources_list", arguments: {} }, signal)));
          if (accessible.length !== 1 || accessible[0] !== SOURCE) {
            throw new Error("gbrain_version_history_source_scope_unproven");
          }
          const result = unwrapTool(await client.request("tools/call", { name: toolName, arguments: { slug } }, signal));
          return { source: SOURCE, slug, kind, scopeVerification: "single_source_bearer", result:publicHistory(result) };
        }
      });
    },
    async factReceipt(requestId:string,entity:string):Promise<SharedMemoryReceipt|undefined> {
      const raw=await call("get_write_request",{request_id:requestId},false);
      if(raw===undefined)return;
      const row=record.parse(raw);
      sameSource(row);
      if((row.client_request_id??row.request_id)!==requestId || row.operation!=="remember")
        throw new Error("gbrain_receipt_mismatch");
      writeFailure(row);
      if(row.state!=="committed")throw new Error("gbrain_write_pending");
      const outcome=record.parse(row.outcome??row);
      if(outcome.entity_slug!==entity)throw new Error("gbrain_entity_unconfirmed");
      return factReceipt({...outcome,state:row.state});
    },
    async rememberPrivate(input: z.infer<typeof memoryWrite>): Promise<SharedMemoryReceipt> {
      return this.rememberAnchored(input,true);
    },
    async rememberAnchored(input: z.infer<typeof memoryWrite>, privateFact:boolean):Promise<SharedMemoryReceipt> {
      // A pre-existing page can contain evidence. Never replace it to attach a new fact.
      if(!anchors.has(input.entity)){
        try {
          const current=record.parse(await call("get_page",{slug:input.entity}));
          const page=pageRef(record.parse(current.page??current));
          if(page.slug!==input.entity)throw new Error("gbrain_entity_unconfirmed");
        } catch(error) {
          if(!(error instanceof Error) || error.message!=="gbrain_page_not_found")throw error;
          // A directory page describes this scope only. Facts (especially private ones) are never page content.
          const layer=layerOf(input.entity);
          const label=privateFact?"Private memory directory":layer?"Investment "+layer.toLowerCase().replaceAll("_"," ")+" directory":"Shared memory directory";
          const key=createHash("sha256").update(input.entity).digest("hex").slice(0,16);
          const content="---\ntype: entity\ntitle: "+label+"\n---\n\n# "+label+"\n\nScope reference "+key+". This directory holds no evidence. Read current linked facts with their source records.\n";
          const hash=createHash("sha256").update(input.entity+"\n"+content).digest("hex");
          const requestId = [hash.slice(0,8),hash.slice(8,12),"5"+hash.slice(13,16),"8"+hash.slice(17,20),hash.slice(20,32)].join("-");
          const page=record.parse(await call("put_page",{slug:input.entity,request_id:requestId,content,
            content_origin:"inferred",wait_ms:30000}));
          writeFailure(page);
          if(page.state!=="committed" || page.slug!==input.entity)throw new Error("gbrain_entity_unconfirmed");
          sameSource(page);
        }
        anchors.add(input.entity);
      }
      return this.remember(input,privateFact,true);
    },
    async remember(input: z.infer<typeof memoryWrite>, privateFact = false, inferred = false): Promise<SharedMemoryReceipt> {
      const args: Record<string, unknown> = {
        request_id: input.requestId, entity: input.entity, fact: input.fact, provenance: input.provenance,
        infer_entity: false, kind: "belief", content_origin: privateFact || inferred ? "inferred" : "user_said",
        ...(privateFact ? {visibility: "private"} : inferred ? {visibility:"world"} : {}),
      };
      if (!privateFact && restrictedSlug(input.entity)) throw new Error("private_subject");
      if (input.replaces) args.replaces = input.replaces;
      const response = record.parse(await call("remember", args));
      if(response.entity_slug!==undefined && response.entity_slug!==input.entity)throw new Error("gbrain_entity_unconfirmed");
      return factReceipt(response);
    },
    async forget(input: z.infer<typeof memoryForget>): Promise<SharedMemoryForgetReceipt> {
      return withClient(async (client, signal) => {
        const { specs } = await listToolSpecs(client, signal);
        if (!capabilityFlags(specs).forget) throw new Error("gbrain_forget_not_exposed");
        const response = record.parse(unwrapTool(await client.request("tools/call", {
          name: "forget",
          arguments: {
            fact_id: input.id,
            request_id: input.requestId,
            reason: input.reason,
            semantic_review: false,
          },
        }, signal)));
        if (response.source_id !== undefined || response.sourceId !== undefined) sameSource(response);
        if (response.state !== "committed" || response.expired !== true || response.already_absent === true ||
            String(response.id ?? response.fact_id) !== input.id || response.request_id !== input.requestId) {
          throw new Error("gbrain_forget_unverified");
        }
        return {
          source: SOURCE,
          id: input.id,
          state: "committed",
          expired: true,
          confirmation: text(response.confirmation) ?? "REMOTE_FORGET_COMMITTED",
        };
      });
    },
  };
}
