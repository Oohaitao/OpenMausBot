import { z } from "zod";
import type {
  SharedMemoryCapabilities,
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
import { RemoteMcpClient } from "./mcp-http.ts";

const SOURCE = "default" as const;
const LIMIT = 20;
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
  const clientId = env.GBRAIN_CLIENT_ID?.trim();
  const clientSecret = env.GBRAIN_CLIENT_SECRET?.trim();
  const scope = env.GBRAIN_OAUTH_SCOPE?.trim() || "read";
  return endpoint && tokenUrl && clientId && clientSecret ? { endpoint, tokenUrl, clientId, clientSecret, scope } : null;
}

type GBrainConfig = NonNullable<ReturnType<typeof gbrainConfig>>;
type GBrainTool = "list_pages" | "get_page" | "get_versions" | "get_links" | "sources_list" | "recall" | "remember" | "forget";
type ToolSpec = z.infer<typeof toolSpec>;

export const memoryWrite = z.object({
  requestId: z.uuid(),
  entity: z.string().trim().min(1).max(160),
  fact: z.string().trim().min(1).max(8_000),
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

function pageRef(row: Record<string, unknown>): SharedMemoryPageRef {
  sameSource(row);
  const slug = memorySlug.parse(row.slug ?? row.path);
  return { slug, title: text(row.title) || slug, revision: text(row.revision), updatedAt: text(row.updated_at ?? row.updatedAt) };
}

function hit(value: unknown): SharedMemoryHit | null {
  const row = record.parse(value);
  sameSource(row);
  const content = [row.fact, row.chunk, row.chunk_text, row.snippet, row.content, row.text].find((field) => typeof field === "string");
  if (typeof content !== "string" || !content.trim()) return null;
  const slug = memorySlug.safeParse(row.slug);
  return {
    id: text(row.id ?? row.fact_id) ?? (typeof row.id === "number" ? String(row.id) : null),
    slug: slug.success ? slug.data : null,
    title: text(row.title),
    text: content.slice(0, 12_000),
    provenance: text(row.provenance)?.slice(0, 2_000) ?? null,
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

function unwrapTool(value: unknown): unknown {
  for (let depth = 0; depth < 5; depth += 1) {
    const answer = record.safeParse(value);
    if (!answer.success) return value;
    if (answer.data.isError === true) throw new Error("gbrain_tool_failed");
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

export function createSharedMemory(env: NodeJS.ProcessEnv = process.env) {
  const config = gbrainConfig(env);
  let cached: { token: string; expiresAt: number } | undefined;
  let authorizing: Promise<string> | undefined;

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
    const signal = AbortSignal.timeout(15_000);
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
    return { specs, complete: !cursor };
  }

  async function call(name: GBrainTool, args: Record<string, unknown>, includeSource = true): Promise<unknown> {
    return withClient(async (client, signal) => {
      const toolArgs = includeSource ? { ...args, source_id: SOURCE } : args;
      return unwrapTool(await client.request("tools/call", { name, arguments: toolArgs }, signal));
    });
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
    async list(): Promise<SharedMemoryList> {
      const value = await call("list_pages", { sort: "updated_desc", limit: LIMIT });
      const collection = Array.isArray(value) ? value : record.parse(value);
      const rows = Array.isArray(collection) ? collection : collection.pages ?? collection.items ?? collection.results;
      const pages = z.array(record).parse(rows).slice(0, LIMIT).map(pageRef);
      return { source: SOURCE, pages };
    },
    async search(query: string): Promise<SharedMemorySearch> {
      const result = await call("recall", { query, question: query, limit: 10, budget_tokens: 6_000, budget_policy: "query_first", return_unit: "chunk" });
      const answer = z.object({ facts: z.array(z.unknown()), results: z.array(z.unknown()) }).parse(result);
      const items = [...answer.facts.slice(0, 10), ...answer.results.slice(0, 10)].map(hit).filter((item) => item !== null);
      return { source: SOURCE, items };
    },
    async page(slug: string): Promise<SharedMemoryPage> {
      const answer = record.parse(await call("get_page", { slug, include_content: true }));
      const row = record.parse(answer.page ?? answer);
      const page = pageRef(row);
      const content = text(row.content ?? row.body);
      if (page.slug !== slug || content === null) throw new Error("gbrain_page_unverified");
      const tags = Array.isArray(row.tags) ? row.tags.filter((tag) => typeof tag === "string").slice(0, 50) : [];
      return { source: SOURCE, page: { ...page, content: content.slice(0, 100_000), tags } };
    },
    async pageHistory(slug: string, kind: "versions" | "links"): Promise<SharedMemoryPageHistory> {
      const toolName = kind === "versions" ? "get_versions" : "get_links";
      return withClient(async (client, signal) => {
        const { specs } = await listToolSpecs(client, signal);
        const supported = capabilityFlags(specs);
        if ((kind === "versions" && !supported.getVersions) || (kind === "links" && !supported.getLinks)) {
          throw new Error("gbrain_page_history_not_exposed");
        }
        if (kind === "links") {
          const result = unwrapTool(await client.request("tools/call", { name: toolName, arguments: { source_id: SOURCE, slug } }, signal));
          return { source: SOURCE, slug, kind, scopeVerification: "source_qualified", result };
        }
        try {
          const result = unwrapTool(await client.request("tools/call", { name: toolName, arguments: { source_id: SOURCE, slug } }, signal));
          return { source: SOURCE, slug, kind, scopeVerification: "source_qualified", result };
        } catch (error) {
          if (!(error instanceof Error) || error.message !== "gbrain_tool_failed") throw error;
          // GBrain 0.60.411.0 exposes source_id on get_versions only with known_as_of.
          // Slug-only fallback is allowed strictly when sources_list proves this bearer sees only default.
          if (!supported.sourcesList) throw new Error("gbrain_version_history_source_scope_unproven");
          const accessible = sourceIds(unwrapTool(await client.request("tools/call", { name: "sources_list", arguments: {} }, signal)));
          if (accessible.length !== 1 || accessible[0] !== SOURCE) {
            throw new Error("gbrain_version_history_source_scope_unproven");
          }
          const result = unwrapTool(await client.request("tools/call", { name: toolName, arguments: { slug } }, signal));
          return { source: SOURCE, slug, kind, scopeVerification: "single_source_bearer", result };
        }
      });
    },
    async remember(input: z.infer<typeof memoryWrite>): Promise<SharedMemoryReceipt> {
      const args: Record<string, unknown> = {
        request_id: input.requestId, entity: input.entity, fact: input.fact, provenance: input.provenance,
        infer_entity: false, kind: "belief", content_origin: "user_said",
      };
      if (input.replaces) args.replaces = input.replaces;
      const response = record.parse(await call("remember", args));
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
    },
    async forget(input: z.infer<typeof memoryForget>): Promise<SharedMemoryForgetReceipt> {
      return withClient(async (client, signal) => {
        const { specs } = await listToolSpecs(client, signal);
        if (!capabilityFlags(specs).forget) throw new Error("gbrain_forget_not_exposed");
        const response = record.parse(unwrapTool(await client.request("tools/call", {
          name: "forget",
          arguments: {
            source_id: SOURCE,
            id: input.id,
            request_id: input.requestId,
            reason: input.reason,
            semantic_review: false,
          },
        }, signal)));
        if (response.source_id !== undefined || response.sourceId !== undefined) sameSource(response);
        if (response.state !== "committed" || response.expired !== true || response.already_absent === true) {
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
