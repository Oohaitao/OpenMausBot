import { afterEach, describe, expect, it, vi } from "vitest";
import { createSharedMemory, memoryDocument, memorySearchInput, memoryWrite } from "./shared-memory.ts";
import { expirePrivateFact } from "./agency/private-facts.ts";

const requestId = "afac4aa0-470b-4211-8a61-ad353c302a04";
const slug = "openmausbot/memory/" + requestId;
const longText = "完整研究报告与历史证据。".repeat(4000);
const env = {
  GBRAIN_INTERNAL_URL: "http://127.0.0.1:17331",
};

function fixture(reply: (path: string, body: Record<string, unknown>, method: string) => unknown | { status: number; body: unknown }) {
  const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ method, path: url.pathname, body });
    const out = reply(url.pathname, body, method);
    if (out && typeof out === "object" && "status" in out && "body" in out) {
      const resp = out as { status: number; body: unknown };
      return new Response(JSON.stringify(resp.body), { status: resp.status, headers: { "Content-Type": "application/json" } });
    }
    return Response.json(out);
  });
  return { memory: createSharedMemory(env), calls };
}

afterEach(() => vi.unstubAllGlobals());

describe("GBrain internal direct memory client contract", () => {
  it("allows loopback, private LAN/CGNAT/ULA IPs, *.local, container hostnames, and Unix sockets while refusing public IPs/domains", () => {
    for (const allowed of [
      "http://127.0.0.1:30083",
      "http://localhost:30083",
      "http://[::1]:30083",
      "http://192.168.1.10:30083",
      "http://10.0.0.5:30083",
      "http://172.17.0.2:30083",
      "http://100.64.1.5:30083",
      "http://[fd00::1]:30083",
      "http://home-intel.local:30083",
      "http://gbrain:30083",
      "http://host.docker.internal:30083",
    ]) {
      expect(createSharedMemory({ GBRAIN_INTERNAL_URL: allowed }).configured).toBe(true);
    }

    for (const refused of [
      "http://8.8.8.8:30083",
      "http://203.0.113.5:30083",
      "http://172.32.0.1:30083",
      "http://100.128.0.1:30083",
      "http://0.0.0.0:30083",
      "http://[2606:4700:4700::1111]:30083",
      "https://brain.example.com",
      "http://gbrain.oohaitao.com:30083",
    ]) {
      expect(createSharedMemory({ GBRAIN_INTERNAL_URL: refused }).configured).toBe(false);
    }

    const ro = createSharedMemory({ GBRAIN_INTERNAL_URL: "http://192.168.1.10:30083", GBRAIN_INTERNAL_READ_ONLY: "true" });
    expect(ro.configured).toBe(true);
    expect(ro.writable).toBe(false);
    const sock = createSharedMemory({ GBRAIN_INTERNAL_SOCKET: "/app/gbrain/gbrain_data/internal.sock" });
    expect(sock.configured).toBe(true);
    expect(sock.writable).toBe(true);
  });

  it("reads capabilities directly from /internal/v1/health with zero OAuth or MCP handshake", async () => {
    const { memory, calls } = fixture(() => ({
      ok: true,
      api_version: 1,
      status: "ok",
      supported_tools: ["recall", "remember", "forget", "list_pages", "get_page", "put_page", "get_write_request", "get_versions", "get_links", "sources_list"],
    }));
    const caps = await memory.capabilities();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "GET", path: "/internal/v1/health" });
    expect(caps.supported.forget).toBe(true);
    expect(caps.supported.recall).toBe(true);
    expect(caps.complete).toBe(true);
  });

  it("asks GBrain to rank each owned entity with explicit agent_private scope and rejects other visibility or owners", async () => {
    const entities = ["openmausbot-self-a-0", "openmausbot-self-a-1"];
    const { memory, calls } = fixture((_, body) => ({
      ok: true,
      facts: [
        { source_id: "default", id: 1, entity_slug: "openmausbot-self-b-0", visibility: "private", fact: "Other." },
        { source_id: "default", id: 2, entity_slug: body.entity, visibility: "world", fact: "Shared." },
        { source_id: "default", id: 3, entity_slug: body.entity, visibility: "private", fact: "Question.", relevance: body.entity === entities[1] ? 0.9 : 0.3 },
      ],
    }));
    const hits = await memory.personalMatches("什么原因", new Set(entities));
    expect(calls.map(c => c.path)).toEqual(["/internal/v1/memories/recall", "/internal/v1/memories/recall"]);
    expect(calls.map(c => c.body.entity)).toEqual(entities);
    expect(calls.every(c => (c.body.scope as Record<string, unknown>).domain === "agent_private")).toBe(true);
    expect(hits.map(hit => [hit.entity, hit.id])).toEqual([[entities[1], "3"], [entities[0], "3"]]);
  });

  it("creates only scope metadata for absent entities and respects a purge tombstone", async () => {
    const { memory, calls } = fixture((path, body) =>
      path === "/internal/v1/pages/get"
        ? { status: 404, body: { ok: false, code: "page_not_found" } }
        : path === "/internal/v1/memories/write" && body.kind === "document"
          ? (body.slug === "openmausbot-self-other"
              ? { ok: true, state: "failed", write_error: "purged_content" }
              : { ok: true, slug: body.slug, source_id: "default", state: "committed" })
          : { ok: true, state: "committed", status: "inserted", id: "71", source_id: "default" });
    const input = { requestId, entity: "openmausbot-self-one", fact: "A private observation", provenance: "private" };
    await memory.rememberPrivate(input);
    await expect(memory.rememberPrivate({ ...input, entity: "openmausbot-self-other" })).rejects.toThrow("gbrain_purged_content");
    const pages = calls.filter(call => call.path === "/internal/v1/memories/write" && call.body.kind === "document");
    expect(pages[0].body.content).not.toEqual(pages[1].body.content);
    expect(pages[0].body.content).not.toContain(input.fact);
    expect(calls.filter(call => call.path === "/internal/v1/memories/write" && call.body.kind === "fact")).toHaveLength(1);
  });

  it("resolves a missing fact response only for the original request and entity", async () => {
    const { memory, calls } = fixture(() => ({
      ok: true,
      found: true,
      write_status: "committed",
      operation: "remember",
      client_request_id: requestId,
      source_id: "default",
      state: "committed",
      outcome: { entity_slug: "research", status: "inserted", id: 42 },
    }));
    expect(await memory.factReceipt(requestId, "research")).toMatchObject({ id: "42" });
    await expect(memory.factReceipt(requestId, "other")).rejects.toThrow("gbrain_entity_unconfirmed");
    const entity="sim-nautilus-account-1";
    await expect(memory.factReceipt(requestId,entity)).rejects.toThrow("gbrain_entity_unconfirmed");
    expect(calls.at(-1)?.body.scope).toEqual({entity,account_id:entity,subject_id:entity,
      domain:"account_private",visibility:"private",source_id:"default"});
    expect(calls.every(c => c.path === "/internal/v1/memories/writes/check")).toBe(true);
  });

  it("attaches investment facts to existing anchors without rewriting evidence", async () => {
    const entity = "openmausbot/memory/long-term/investment-1797686135";
    const { memory, calls } = fixture((path) => path === "/internal/v1/pages/get"
      ? { ok: true, slug: entity, source_id: "default", type: "entity" }
      : { ok: true, id: "12", state: "committed", status: "inserted", source_id: "default" });
    const input = { requestId, entity, fact: "方法", provenance: "sample" };
    await memory.rememberAnchored(input, false);
    await memory.rememberAnchored({ ...input, requestId: crypto.randomUUID(), fact: "第二条" }, false);
    expect(calls.map(c => c.path)).toEqual(["/internal/v1/pages/get", "/internal/v1/memories/write", "/internal/v1/memories/write"]);
    expect(calls[1].body.visibility).toBe("world");
  });

  it("keeps an entity lookup to its current facts, without spending the budget on global document matches", async () => {
    const { memory, calls } = fixture(() => ({
      ok: true,
      facts: [
        { source_id: "default", id: 1, entity_slug: "format", fact: "before", superseded_by: 2 },
        { source_id: "default", id: 2, entity_slug: "format", visibility:"world", fact: "current" },
        { source_id: "default", id: 6, entity_slug: "format", fact: "unverified visibility" },
        { source_id: "default", id: 3, entity_slug: "different", fact: "unrelated" },
        { source_id: "default", id: 4, entity_slug: "format", fact: "withdrawn", expired_at: "2026-12-15" },
        { source_id: "default", id: 5, entity_slug: "format", visibility:"world", fact: longText },
      ],
      results: [{ source_id: "default", slug, chunk: "another project" }],
      budget_used: 6100,
    }));
    const result = await memory.search("format", "format", 500);
    expect(calls[0].body).not.toHaveProperty("query");
    expect(result.items.map(item => item.text)).toEqual(["current"]);
    expect(result).toMatchObject({ droppedCount: 1, budgetBasis: "TEXT_TOKENS_ESTIMATE" });
    expect(result.budgetUsed).toBeLessThan(500);
    expect((await memory.search("current", "format", 500)).items).toEqual(result.items);
    expect(calls[1].body.query).toBe("current");
  });

  it("expires shared AND private facts natively via /internal/v1/memories/withdraw without docker exec", async () => {
    const { memory, calls } = fixture(() => ({
      ok: true,
      state: "committed",
      expired: true,
      request_id: requestId,
      id: "42",
      confirmation: "INTERNAL_FORGET_COMMITTED",
    }));
    const input = { requestId, id: "42", reason: "obsolete" };
    expect(await memory.forget(input)).toMatchObject({ id: "42", expired: true, confirmation: "INTERNAL_FORGET_COMMITTED" });
    expect(calls[0].path).toBe("/internal/v1/memories/withdraw");
    expect(calls[0].body).toMatchObject({ fact_id: "42", request_id: requestId, reason: "obsolete", semantic_review: false });
    await expect(memory.forget({ ...input, id: "43" })).rejects.toThrow("gbrain_forget_unverified");

    const priv = await expirePrivateFact(memory, { id: "42", requestId, reason: "owner withdraw", entity: "openmausbot-self-chief-0" });
    expect(priv).toMatchObject({ id: "42", expired: true, confirmation: "INTERNAL_FORGET_COMMITTED" });
    expect(calls.at(-1)?.body.scope).toMatchObject({ domain: "agent_private", visibility: "private", subject_id: "openmausbot-self-chief-0" });
  });

  it("preserves long input and delivered text, with native window defaults, relational+CRAG, and distinct fact identity", async () => {
    const { memory, calls } = fixture(() => ({
      ok: true,
      facts: [
        { source_id: "default", id: 7, fact: longText, visibility: "world" },
        { source_id: "default", id: 8, entity_slug: "alpha-adaptive-account-1", visibility: "private", fact: "not shared" },
        { source_id: "default", id: 9, entity_slug: "openmausbot-self-example", visibility: "world", fact: "not shared" },
      ],
      _meta: { access: { relaxation: "granted_sources" } },
      results: [{ source_id: "default", id: 8, slug, chunk: longText, delivered: { unit: "window" } }],
      budget_tokens: 8192,
      budget_used: 8100,
      dropped_count: 1,
      search_degraded: true,
    }));
    const result = await memory.search(memorySearchInput.parse({ query: longText }).query);
    expect(calls[0].path).toBe("/internal/v1/memories/recall");
    expect(calls[0].body).toMatchObject({
      query: longText,
      limit: 20,
      return_unit: "window",
      return_window: 1,
      budget_tokens: 8192,
      budget_policy: "query_first",
      relational: true,
      crag: true,
      include_meta: true,
    });
    expect(result.items.map(item => [item.kind, item.id, item.text])).toEqual([["fact", "7", longText], ["document", null, longText]]);
    expect(result.items[0]?.visibility).toBe("world");
    expect(result).toMatchObject({ accessRelaxation: "granted_sources", budgetTokens: 8192, budgetUsed: 8100, droppedCount: 1, degraded: true });
  });

  it("blocks subject and account pages before lookup, including directories and history", async () => {
    const { memory, calls } = fixture(() => ({
      ok: true,
      pages: ["openmausbot-self-example", "alpha-adaptive-account-2", "public"].map(slug => ({ slug, source_id: "default" })),
    }));
    expect((await memory.list()).pages.map(p => p.slug)).toEqual(["public"]);
    await expect(memory.page("openmausbot-self-example")).rejects.toThrow("private_subject");
    await expect(memory.pageHistory("alpha-adaptive-account-2", "links")).rejects.toThrow("private_subject");
    await expect(memory.pageMetadata("quant/equity/owner-1/account-2/evidence")).rejects.toThrow("private_subject");
    expect(calls).toHaveLength(1);
  });

  it("follows native cursors and preserves complete markdown windows", async () => {
    const total = Buffer.byteLength(longText);
    const { memory, calls } = fixture((_path, body) => ({
      ok: true,
      source_id: "default",
      slug,
      revision: "r1",
      body: "window",
      size: { total_bytes: total * 2 },
      window: { text: longText, byte_start: body.cursor ? total : 0, byte_end: body.cursor ? total * 2 : total },
      ...(body.cursor ? {} : { next_cursor: "opaque-native-cursor" }),
    }));
    const first = await memory.page(slug);
    const second = await memory.page(slug, first.page.nextCursor);
    expect(first.page.content + second.page.content).toBe(longText + longText);
    expect(calls[0].body).toMatchObject({ body: "window", view: "markdown", bytes: { offset: 0, length: 40000 } });
    expect(calls[1].body.cursor).toBe("opaque-native-cursor");
    expect(calls[1].body).not.toHaveProperty("bytes");
    expect(second.page.nextCursor).toBeUndefined();
  });

  it("rejects incomplete or source-mismatched windows", async () => {
    const { memory } = fixture(() => ({ ok: true, source_id: "default", slug, body: "window", window: { text: "part", byte_end: 4 }, size: { total_bytes: 50 } }));
    await expect(memory.page(slug)).rejects.toThrow("gbrain_page_incomplete");
    const other = fixture(() => ({ ok: true, source_id: "other", slug, content: "text" }));
    await expect(other.memory.page(slug)).rejects.toThrow("gbrain_source_unverified");
  });

  it("submits the unmodified document once and checks the same native receipt", async () => {
    const { memory, calls } = fixture(path => path === "/internal/v1/memories/write"
      ? { status: 202, body: { ok: true, write_status: "pending", request_id: requestId, client_request_id: requestId, state: "queued", slug } }
      : { ok: true, found: true, write_status: "committed", request_id: requestId, source_id: "default", slug, state: "committed", revision: "r2", searchable: "pending" });
    expect(await memory.document(memoryDocument.parse({ requestId, content: longText }))).toMatchObject({ state: "pending", requestId, slug });
    expect(calls[0].body).toMatchObject({ kind: "document", slug, content: longText, request_id: requestId });
    expect(await memory.documentReceipt(requestId)).toMatchObject({ state: "committed", searchable: "pending" });
    expect(calls[1]).toMatchObject({ path: "/internal/v1/memories/writes/check", body: { request_id: requestId } });
  });

  it("stores a durable layer in native pages and lists only that layer", async () => {
    const layeredSlug = "openmausbot/memory/long-term/" + requestId;
    const { memory, calls } = fixture(path => path === "/internal/v1/pages/list"
      ? { ok: true, pages: [{ source_id: "default", slug: layeredSlug, title: "Verified method" }] }
      : path === "/internal/v1/memories/recall"
        ? { ok: true, facts: [], results: [{ source_id: "default", slug: layeredSlug, chunk: "method" }] }
        : { ok: true, found: true, write_status: "committed", request_id: requestId, source_id: "default", slug: layeredSlug, state: "committed" });
    const input = memoryDocument.parse({ requestId, content: longText, layer: "LONG_TERM", evidenceRefs: ["task:verified-example"] });
    expect(await memory.document(input)).toMatchObject({ slug: layeredSlug, state: "committed" });
    expect(calls[0].body.content).toBe(longText + "\n\n## Memory evidence references\n- task:verified-example\n");
    expect((await memory.list("LONG_TERM")).pages[0]).toMatchObject({ memoryLayer: "LONG_TERM" });
    expect(calls[1].body.slug_prefix).toBe("openmausbot/memory/long-term/");
    expect((await memory.search("method")).items[0]).toMatchObject({ memoryLayer: "LONG_TERM" });
    expect(await memory.documentReceipt(requestId, "LONG_TERM")).toMatchObject({ slug: layeredSlug, state: "committed" });
    await expect(memory.document({ ...input, layer: "DISTANT_TERM" })).rejects.toThrow("distant_memory_requires_two_long_term_sources");
    await expect(memory.document({ ...input, layer: "DISTANT_TERM", evidenceRefs: [layeredSlug, "[[" + layeredSlug + "]]"] })).rejects.toThrow("distant_memory_requires_two_long_term_sources");
    await memory.document({ ...input, evidenceRefs: [layeredSlug, "[[" + layeredSlug + "]]"] });
    expect(calls.at(-1)?.body.content).toBe(longText + "\n\n## Memory evidence references\n- [[" + layeredSlug + "]]\n");
  });

  it("retains long native facts and reports degraded deduplication", async () => {
    const { memory, calls } = fixture(() => ({ ok: true, source_id: "default", state: "committed", status: "inserted", id: "7", degraded_dedup: true }));
    const input = memoryWrite.parse({ requestId, entity: "research", provenance: "test", fact: longText });
    expect(await memory.remember(input)).toMatchObject({ id: "7", degradedDedup: true });
    expect(calls[0].body.fact).toBe(longText);
  });

  it("supports Phase 2 reconciliation receipt, cascade withdrawal, L0/L1/L2 disclosure, mental models, and consolidation", async () => {
    const { memory, calls } = fixture((path) => {
      if (path === "/internal/v1/memories/write") {
        return { ok: true, source_id: "default", state: "committed", status: "superseded", id: "10", superseded_fact_id: "9", reconcile_action: "SUPERSEDE", superseded_ids: ["9"], degraded_reconcile: true };
      }
      if (path === "/internal/v1/memories/withdraw") {
        return {
          ok: true, source_id: "default", state: "committed", expired: true, id: "10", request_id: requestId, confirmation: "INTERNAL_FORGET_COMMITTED",
          affected_derived: { facts: ["11"], consolidation_segments: [{ id: "s1", scale: "day", window_key: "day/2026-12-25", segment_key: "k" }], mental_models: [{ id: "m1", topic: "risk", stale: true, reason: "source_withdrawn:fact:10" }], temporal_edges: [] },
        };
      }
      if (path === "/internal/v1/memories/index") {
        return { ok: true, disclosure_level: "L0", items: [{ id: "fact:10" }], skills: [{ name: "check-depth", estimated_tokens: 100 }], total: 1, budget_tokens: 400, budget_used: 120, dropped_count: 0, temporal_window: { local_start: "2026-12-24" }, verification_notice: { advisory: true, requires_current_fact_check: true, message: "verify" } };
      }
      if (path === "/internal/v1/memories/expand") {
        return { ok: true, disclosure_level: "L2", items: [{ id: "fact:10", full_content: "full" }], total: 1, denied_count: 0 };
      }
      if (path === "/internal/v1/mental-models/refresh" || path === "/internal/v1/mental-models/get") {
        return { ok: true, found: true, previous_version: 1, model: { id: "m1", topic: "risk", domain: "account_private", subject_id: "alpha-adaptive-account-1", prior_view: "old", current_view: "new", causal_links: [], supporting_refs: [], counterexample_refs: [], validity_boundary: "", invalidation_conditions: [], version: 2, stale: false, stale_reason: null, updated_at: "2026-12-25T00:00:00Z" } };
      }
      if (path === "/internal/v1/mental-models/list") {
        return { ok: true, models: [], total: 0 };
      }
      if (path === "/internal/v1/consolidation/run") {
        return { ok: true, timezone: "Asia/Shanghai", llm_calls: 0, noop: true, scales_run: [], segments_written: 0, segments: [], watermarks: [] };
      }
      return { ok: true, watermarks: [], segments: [], active_count: 1, invalidated_count: 1, authority_whitelist_count: 1 };
    });

    const w = await memory.remember({ requestId, entity: "alpha-adaptive-account-1", provenance: "quant/1", fact: "Updated risk cap" }, true);
    expect(w).toMatchObject({ reconcileAction: "SUPERSEDE", supersededIds: ["9"], degradedReconcile: true });

    const fg = await memory.forgetPrivate({ id: "10", requestId, reason: "revoke", entity: "alpha-adaptive-account-1" });
    expect(fg.affectedDerived?.consolidationSegments).toHaveLength(1);
    expect(fg.affectedDerived?.mentalModels[0].stale).toBe(true);

    const idx = await memory.indexMemories({ query: "yesterday risk", entity: "alpha-adaptive-account-1", privateScope: true, budgetTokens: 400 });
    expect(idx.disclosureLevel).toBe("L0");
    expect(idx.skills).toHaveLength(1);
    expect(idx.temporalWindow?.local_start).toBe("2026-12-24");

    const exp = await memory.expandMemories({ ids: ["fact:10"], level: "L2", entity: "alpha-adaptive-account-1", privateScope: true });
    expect(exp.disclosureLevel).toBe("L2");
    expect(exp.total).toBe(1);

    const refreshed = await memory.refreshMentalModel({ topic: "risk", entity: "alpha-adaptive-account-1", privateScope: true, currentView: "new" });
    expect(refreshed.model.version).toBe(2);
    expect((await memory.getMentalModel({ topic: "risk", entity: "alpha-adaptive-account-1", privateScope: true })).found).toBe(true);
    expect((await memory.listMentalModels({ entity: "alpha-adaptive-account-1", privateScope: true })).total).toBe(0);

    const cons = await memory.runConsolidation({ entity: "alpha-adaptive-account-1", privateScope: true, timezone: "Asia/Shanghai" });
    expect(cons.llmCalls).toBe(0);
    expect(cons.noop).toBe(true);
    const st = await memory.consolidationStatus({ entity: "alpha-adaptive-account-1", privateScope: true });
    expect(st.authorityWhitelistCount).toBe(1);

    expect(calls.map(c => c.path)).toEqual([
      "/internal/v1/memories/write",
      "/internal/v1/memories/withdraw",
      "/internal/v1/memories/index",
      "/internal/v1/memories/expand",
      "/internal/v1/mental-models/refresh",
      "/internal/v1/mental-models/get",
      "/internal/v1/mental-models/list",
      "/internal/v1/consolidation/run",
      "/internal/v1/consolidation/status",
    ]);
  });

  it("routes Phase 3 utility, triage, symmetric peer profiles, and dialectic recall wrappers", async () => {
    const { memory, calls } = fixture((path) => {
      if (path === "/internal/v1/memories/utility/report") {
        return { ok: true, reported: 1, deduplicated: 0, skipped_overlap: 0, cold_archived_ids: [], whitelist_protected_ids: ["10"], results: [] };
      }
      if (path === "/internal/v1/memories/utility/stats") {
        return { ok: true, items: [], total: 0, active_count: 1, cold_archived_count: 0, whitelist_protected_count: 1, total_shown: 2, total_cited: 1, total_refuted: 0, total_independent_verified: 0 };
      }
      if (path === "/internal/v1/consolidation/triage") {
        return { ok: true, llm_calls: 0, total_evaluated: 3, kept_ids: ["1"], whitelist_bypass_ids: ["2"], cold_archived_ids: ["3"], skipped_ids: [], reason_counts: {}, decisions: [] };
      }
      if (path === "/internal/v1/peers/profile/upsert") {
        return { ok: true, previous_version: 0, profile: { id: "p-1", peer_id: "bot-b", peer_role: "peer", version: 1 } };
      }
      if (path === "/internal/v1/peers/profile/get") {
        return { ok: true, found: true, profile: { id: "p-1", peer_id: "bot-b", peer_role: "peer", version: 1 } };
      }
      if (path === "/internal/v1/peers/profile/list") {
        return { ok: true, profiles: [], total: 0 };
      }
      return { ok: true, mode: "deterministic_zero_llm", llm_calls: 0, sufficient_evidence: true, synthesis: "ok", evolution_timeline: [], supporting_evidence: [], counterexamples: [], open_uncertainties: [], citations: [], mental_models: [], consolidation_segments: [], peer_profiles: [], temporal_window: null, degraded_reasons: [] };
    });
    const peerScope = { subject_id: "bot-a", peer_id: "bot-b", domain: "peer_relation" as const, visibility: "private" as const, source_id: "default" };
    const rep = await memory.reportUtility({ entity: "alpha-adaptive-account-1", privateScope: true, taskId: "t1", events: [{ fact_id: "10", event_type: "shown" }] });
    expect(rep.reported).toBe(1);
    expect(rep.whitelistProtectedIds).toEqual(["10"]);
    const st = await memory.utilityStats({ entity: "alpha-adaptive-account-1", privateScope: true });
    expect(st.totalShown).toBe(2);
    const tri = await memory.triageConsolidation({ entity: "alpha-adaptive-account-1", privateScope: true });
    expect(tri.coldArchivedIds).toEqual(["3"]);
    const up = await memory.upsertPeerProfile({ scope: peerScope, peerRole: "peer", peerId: "bot-b", summary: "Peer B" });
    expect(up.profile.id).toBe("p-1");
    const gp = await memory.getPeerProfile({ scope: peerScope, peerRole: "peer", peerId: "bot-b" });
    expect(gp.found).toBe(true);
    const lp = await memory.listPeerProfiles({ scope: peerScope });
    expect(lp.total).toBe(0);
    const dia = await memory.dialecticRecall({ entity: "alpha-adaptive-account-1", privateScope: true, query: "this year review" });
    expect(dia.sufficientEvidence).toBe(true);
    expect(dia.llmCalls).toBe(0);
    expect(calls.map(c => c.path)).toEqual([
      "/internal/v1/memories/utility/report",
      "/internal/v1/memories/utility/stats",
      "/internal/v1/consolidation/triage",
      "/internal/v1/peers/profile/upsert",
      "/internal/v1/peers/profile/get",
      "/internal/v1/peers/profile/list",
      "/internal/v1/memories/dialectic",
    ]);
    expect(calls[3]!.body.scope).toMatchObject({ domain: "peer_relation", subject_id: "bot-a", peer_id: "bot-b" });
  });

  it("does not spend a sub-80 balance or overrun the first skill allocation",async()=>{
    const {memory,calls}=fixture(()=>({ok:true,items:[],skills:[
      {name:"oversize",estimated_tokens:41},{name:"fits",estimated_tokens:40},{name:"extra",estimated_tokens:1}
    ]}));
    await expect(memory.worldIndex("risk",79)).rejects.toThrow("gbrain_budget_exhausted");
    expect(calls).toHaveLength(0);
    expect((await memory.indexMemories({query:"risk",budgetTokens:160})).skills.map(s=>s.name)).toEqual(["fits"]);
  });

  it("keeps legacy private entity patterns blocked from shared reads", async () => {
    const { memory, calls } = fixture(() => ({ ok: true, content: "secret" }));
    for (const slug of [
      "alpha-adaptive-account-1",
      "alpha-arena-account-2",
      "alpha-x-openmausbot-owner-3",
    ]) {
      await expect(memory.page(slug)).rejects.toThrow("private_subject");
    }
    expect(calls).toHaveLength(0);
  });
});
