import { afterEach, describe, expect, it, vi } from "vitest";
import { createSharedMemory, memoryDocument, memorySearchInput, memoryWrite } from "./shared-memory.ts";

const requestId = "afac4aa0-470b-4211-8a61-ad353c302a04";
const slug = "openmausbot/memory/" + requestId;
const longText = "完整研究报告与历史证据。".repeat(4000);
const env = {
  GBRAIN_MCP_URL: "http://localhost:17331/mcp",
  GBRAIN_OAUTH_TOKEN_URL: "http://localhost:17331/token",
  GBRAIN_CLIENT_ID: "test-client",
  GBRAIN_CLIENT_SECRET: "test-secret",
  GBRAIN_OAUTH_SCOPE: "read write",
};
function fixture(reply: (name: string, args: Record<string, unknown>) => unknown) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input).endsWith("/token")) return Response.json({ access_token: "fixture", expires_in: 3600 });
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    const rpc = JSON.parse(String(init?.body));
    if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
    let result: unknown;
    if (rpc.method === "initialize") result = { protocolVersion: rpc.params.protocolVersion, capabilities: {}, serverInfo: { name: "fixture", version: "1" } };
    else if (rpc.method === "tools/list") result = { tools: [{ name: "forget" }] };
    else if (rpc.method === "tools/call") {
      calls.push({ name: rpc.params.name, args: rpc.params.arguments });
      result = reply(rpc.params.name, rpc.params.arguments);
    } else throw new Error("unexpected RPC " + rpc.method);
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  });
  return { memory: createSharedMemory(env), calls };
}
afterEach(() => vi.unstubAllGlobals());
describe("GBrain native long memory contract", () => {
  it("asks GBrain to rank each owned entity before the limit and rejects other visibility or owners",async()=>{
    const entities=["openmausbot-self-a-0","openmausbot-self-a-1"];
    const {memory,calls}=fixture((_,args)=>({structuredContent:{facts:[
      {source_id:"default",id:1,entity_slug:"openmausbot-self-b-0",visibility:"private",fact:"Other."},
      {source_id:"default",id:2,entity_slug:args.entity,visibility:"world",fact:"Shared."},
      {source_id:"default",id:3,entity_slug:args.entity,visibility:"private",fact:"Question.",relevance:args.entity===entities[1]?0.9:0.3},
    ]}}));
    const hits=await memory.personalMatches("什么原因",new Set(entities));
    expect(calls.map(c=>c.args.entity)).toEqual(entities);
    expect(hits.map(hit=>[hit.entity,hit.id])).toEqual([[entities[1],"3"],[entities[0],"3"]]);
  });
  it("creates only scope metadata for absent entities and respects a purge tombstone",async()=>{
    const {memory,calls}=fixture((name,args)=>name==="get_page"?{isError:true,structuredContent:{code:"page_not_found"}}:
      name==="put_page"?{structuredContent:args.slug==="openmausbot-self-other"?
        {state:"failed",write_error:"purged_content"}:{slug:args.slug,source_id:"default",state:"committed"}}:
      {structuredContent:{state:"committed",status:"inserted",id:71}});
    const input={requestId,entity:"openmausbot-self-one",fact:"A private observation",provenance:"private"};
    await memory.rememberPrivate(input);
    await expect(memory.rememberPrivate({...input,entity:"openmausbot-self-other"})).rejects.toThrow("gbrain_purged_content");
    const pages=calls.filter(call=>call.name==="put_page");
    expect(pages[0].args.content).not.toEqual(pages[1].args.content);
    expect(pages[0].args.content).not.toContain(input.fact);
    expect(calls.filter(call=>call.name==="remember")).toHaveLength(1);
  });
  it("resolves a missing fact response only for the original request and entity",async()=>{
    const {memory,calls}=fixture(()=>({structuredContent:{operation:"remember",client_request_id:requestId,source_id:"default",
      state:"committed",outcome:{entity_slug:"research",status:"inserted",id:42}}}));
    expect(await memory.factReceipt(requestId,"research")).toMatchObject({id:"42"});
    await expect(memory.factReceipt(requestId,"other")).rejects.toThrow("gbrain_entity_unconfirmed");
    expect(calls.every(c=>c.name==="get_write_request")).toBe(true);
  });
  it("attaches investment facts to existing anchors without rewriting evidence",async()=>{
    const entity="openmausbot/memory/long-term/investment-1797686135";
    const {memory,calls}=fixture((name)=>({structuredContent:name==="get_page"?
      {slug:entity,source_id:"default",type:"entity"}:{id:12,state:"committed",status:"inserted"}}));
    const input={requestId,entity,fact:"方法",provenance:"sample"};
    await memory.rememberAnchored(input,false);
    await memory.rememberAnchored({...input,requestId:crypto.randomUUID(),fact:"第二条"},false);
    expect(calls.map(c=>c.name)).toEqual(["get_page","remember","remember"]);
    expect(calls[1].args.visibility).toBe("world");
  });
  it("keeps an entity lookup to its current facts, without spending the budget on global document matches", async () => {
    const { memory, calls } = fixture(() => ({ structuredContent: {
      facts: [
        { source_id: "default", id: 1, entity_slug: "format", fact: "before", superseded_by: 2 },
        { source_id: "default", id: 2, entity_slug: "format", fact: "current" },
        { source_id: "default", id: 3, entity_slug: "different", fact: "unrelated" },
        { source_id: "default", id: 4, entity_slug: "format", fact: "withdrawn", expired_at: "2026-12-15" },
        { source_id: "default", id: 5, entity_slug: "format", fact: longText },
      ], results: [{ source_id: "default", slug, chunk: "another project" }], budget_used: 6100,
    } }));
    const result = await memory.search("format", "format", 500);
    expect(calls[0].args).not.toHaveProperty("query");
    expect(result.items.map(item => item.text)).toEqual(["current"]);
    expect(result).toMatchObject({ droppedCount: 1, budgetBasis: "TEXT_TOKENS_ESTIMATE" });
    expect(result.budgetUsed).toBeLessThan(500);
    expect((await memory.search("current", "format", 500)).items).toEqual(result.items);
    expect(calls[1].args.query).toBe("current");
  });
  it("expires only the requested fact using the native forget arguments", async () => {
    const { memory, calls } = fixture(() => ({ structuredContent: { state: "committed", expired: true, request_id: requestId, id: 42 } }));
    const input = { requestId, id: "42", reason: "obsolete" };
    expect(await memory.forget(input)).toMatchObject({ id: "42", expired: true });
    expect(calls[0].args).toEqual({ fact_id: "42", request_id: requestId, reason: "obsolete", semantic_review: false });
    await expect(memory.forget({ ...input, id: "43" })).rejects.toThrow("gbrain_forget_unverified");
  });
  it("preserves long input and delivered text, with native window defaults and distinct fact identity", async () => {
    const { memory, calls } = fixture(() => ({ structuredContent: {
      facts: [{ source_id: "default", id: 7, fact: longText, visibility: "world" },
        {source_id:"default",id:8,entity_slug:"alpha-adaptive-account-1",visibility:"private",fact:"not shared"},
        {source_id:"default",id:9,entity_slug:"openmausbot-self-example",visibility:"world",fact:"not shared"}],
      _meta: { access: { relaxation: "granted_sources" } },
      results: [{ source_id: "default", id: 8, slug, chunk: longText, delivered: { unit: "window" } }],
      budget_tokens: 8192, budget_used: 8100, dropped_count: 1, search_degraded: true,
    } }));
    const result = await memory.search(memorySearchInput.parse({ query: longText }).query);
    expect(calls[0]).toEqual({ name: "recall", args: { source_id: "default", query: longText, limit: 20, return_unit: "window", return_window: 1, budget_tokens: 8192, budget_policy: "query_first", include_meta: true } });
    expect(result.items.map(item => [item.kind, item.id, item.text])).toEqual([["fact", "7", longText], ["document", null, longText]]);
    expect(result.items[0]?.visibility).toBe("world");
    expect(result).toMatchObject({ accessRelaxation: "granted_sources", budgetTokens: 8192, budgetUsed: 8100, droppedCount: 1, degraded: true });
  });
  it("blocks subject and account pages before lookup, including directories and history",async()=>{
    const {memory,calls}=fixture(()=>({structuredContent:{pages:["openmausbot-self-example","alpha-adaptive-account-2","public"]
      .map(slug=>({slug,source_id:"default"}))}}));
    expect((await memory.list()).pages.map(p=>p.slug)).toEqual(["public"]);
    await expect(memory.page("openmausbot-self-example")).rejects.toThrow("private_subject");
    await expect(memory.pageHistory("alpha-adaptive-account-2","links")).rejects.toThrow("private_subject");
    await expect(memory.pageMetadata("quant/equity/owner-1/account-2/evidence")).rejects.toThrow("private_subject");
    expect(calls).toHaveLength(1);
  });
  it("follows native cursors and preserves complete markdown windows", async () => {
    const total = Buffer.byteLength(longText);
    const { memory, calls } = fixture((_name, args) => ({ structuredContent: {
      source_id: "default", slug, revision: "r1", body: "window", size: { total_bytes: total * 2 },
      window: { text: longText, byte_start: args.cursor ? total : 0, byte_end: args.cursor ? total * 2 : total },
      ...(args.cursor ? {} : { next_cursor: "opaque-native-cursor" }),
    } }));
    const first = await memory.page(slug);
    const second = await memory.page(slug, first.page.nextCursor);
    expect(first.page.content + second.page.content).toBe(longText + longText);
    expect(calls[0].args).toMatchObject({ body: "window", view: "markdown", bytes: { offset: 0, length: 40000 } });
    expect(calls[1].args.cursor).toBe("opaque-native-cursor");
    expect(calls[1].args).not.toHaveProperty("bytes");
    expect(second.page.nextCursor).toBeUndefined();
  });
  it("rejects incomplete or source-mismatched windows", async () => {
    const { memory } = fixture(() => ({ structuredContent: { source_id: "default", slug, body: "window", window: { text: "part", byte_end: 4 }, size: { total_bytes: 50 } } }));
    await expect(memory.page(slug)).rejects.toThrow("gbrain_page_incomplete");
    const other = fixture(() => ({ structuredContent: { source_id: "other", slug, content: "text" } }));
    await expect(other.memory.page(slug)).rejects.toThrow("gbrain_source_unverified");
  });
  it("submits the unmodified document once and checks the same native receipt", async () => {
    const { memory, calls } = fixture(name => name === "put_page"
      ? { isError: true, structuredContent: { code: "write_pending", write_request: { request_id: requestId, state: "queued" } } }
      : { structuredContent: { request_id: requestId, source_id: "default", slug, state: "committed", revision: "r2", searchable: "pending" } });
    expect(await memory.document(memoryDocument.parse({ requestId, content: longText }))).toMatchObject({ state: "pending", requestId, slug });
    expect(calls[0].args).toMatchObject({ slug, content: longText, request_id: requestId, source_id: "default" });
    expect(await memory.documentReceipt(requestId)).toMatchObject({ state: "committed", searchable: "pending" });
    expect(calls[1]).toEqual({ name: "get_write_request", args: { request_id: requestId } });
  });
  it("stores a durable layer in native pages and lists only that layer", async () => {
    const layeredSlug = "openmausbot/memory/long-term/" + requestId;
    const { memory, calls } = fixture(name => ({ structuredContent: name === "list_pages"
      ? [{source_id:"default",slug:layeredSlug,title:"Verified method"}]
      : name === "recall" ? {facts:[],results:[{source_id:"default",slug:layeredSlug,chunk:"method"}]}
      : {request_id:requestId,source_id:"default",slug:layeredSlug,state:"committed"} }));
    const input = memoryDocument.parse({requestId,content:longText,layer:"LONG_TERM",evidenceRefs:["task:verified-example"]});
    expect(await memory.document(input)).toMatchObject({slug:layeredSlug,state:"committed"});
    expect(calls[0].args.content).toBe(longText+"\n\n## Memory evidence references\n- task:verified-example\n");
    expect((await memory.list("LONG_TERM")).pages[0]).toMatchObject({memoryLayer:"LONG_TERM"});
    expect(calls[1].args.slug_prefix).toBe("openmausbot/memory/long-term/");
    expect((await memory.search("method")).items[0]).toMatchObject({memoryLayer:"LONG_TERM"});
    expect(await memory.documentReceipt(requestId,"LONG_TERM")).toMatchObject({slug:layeredSlug,state:"committed"});
    await expect(memory.document({...input,layer:"DISTANT_TERM"})).rejects.toThrow("distant_memory_requires_two_long_term_sources");
    await expect(memory.document({...input,layer:"DISTANT_TERM",evidenceRefs:[layeredSlug,"[["+layeredSlug+"]]"]})).rejects.toThrow("distant_memory_requires_two_long_term_sources");
    await memory.document({...input,evidenceRefs:[layeredSlug,"[["+layeredSlug+"]]"]});
    expect(calls.at(-1)?.args.content).toBe(longText+"\n\n## Memory evidence references\n- [["+layeredSlug+"]]\n");
  });
  it("retains long native facts and reports degraded deduplication", async () => {
    const { memory, calls } = fixture(() => ({ structuredContent: { source_id: "default", state: "committed", status: "inserted", id: 7, degraded_dedup: true } }));
    const input = memoryWrite.parse({ requestId, entity: "research", provenance: "test", fact: longText });
    expect(await memory.remember(input)).toMatchObject({ id: "7", degradedDedup: true });
    expect(calls[0].args.fact).toBe(longText);
  });
});
