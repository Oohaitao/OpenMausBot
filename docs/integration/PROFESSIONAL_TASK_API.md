> **历史参考**　此处仅描述既有调用协议。推理服务和 CLI 执行独立，旧岗位绑定不约束重构。 当前开发以[统一重构开发文档](../AI_NATIVE_PERSONAL_INVESTMENT_AND_LIFE.md)为准。

# Professional task API v1

Development repository: Oohaitao/OpenMausBot main. The normal Bot API remains unchanged. Alpha-X uses the professional endpoint for one independent structured inference turn and executes any returned typed business action itself; no business tools or trading permissions are granted to the Bot API caller.

## Endpoints and binding

Use the existing bot-specific bearer key, over HTTPS (or loopback in a fixture).

- POST /hooks/api/bots/:botId/professional-tasks — submit an immutable task_id, or return the existing receipt for an identical request.
- GET /hooks/api/bots/:botId/professional-tasks?task_id=... — read the durable receipt.
- GET /hooks/api/bots/:botId/professional-tasks?capabilities=1 — read the approved normal/complex selections and availability.

An operator writes professional-task-bindings.json in the existing OMB_DATA_DIR. It is a map from exact Bot IDs to role, normal and complex bindings. Each tier contains instance_id, model, context_limit_tokens, max_output_tokens, context_overhead_tokens. Limits must be verified for the selected provider; no implicit capacities are invented. Absent binding means disabled. A selected engine must pass the existing registry, model catalog, managed policy and guest-confinement checks. Request-level selection creates a new pinned task without changing the default Bot model.

US_EQUITY uses a separate Bot ID for each of analysis, decision, reflection, news, research and approval. Add "market_type": "US_EQUITY" to each of those six Bot bindings. The existing Chief coordinates both markets. The Python QUANT_PROFESSIONAL_BINDINGS environment value keeps the legacy role keys for Crypto and carries the equity endpoints and tokens under its US_EQUITY object. Use the same role keys within that object.

An equity request carries a scope object with market_type, account_id and instrument_id when the task addresses a registered product. The engine resolves the market from the authorized account and validates the instrument against the market catalog before dispatch. The equity capability and task receipt echo the market and scope respectively. The request below shows the original Crypto form.

```json
{
  "protocol": "omb.professional-task.v1",
  "task_id": "unique-semantic-turn-id",
  "role": "research",
  "complexity": "complex",
  "expected_model": "gpt-6.2-sol",
  "messages": [{"role":"user","content":"frozen evidence and research question"}],
  "response_schema": {"type":"object","properties":{"summary":{"type":"string"}},"required":["summary"]},
  "output_reserve_tokens": 2048
}
```

The role/model must match the operator binding. The request body has a separate 2 MiB transport ceiling. UTF-8 byte count estimates caller prompt tokens conservatively; operator-supplied context overhead and output reserve are added before admission. This is not provider-exact token counting. The original caller JSON is preserved through the existing outside-message framing. Existing normal message size/rate/approval policies are not widened. Output is parsed and checked against the supplied JSON Schema; Alpha-X independently validates its typed action schema.

Each fresh task is isolated, fenced, and recorded in the existing bot registry. Reusing a task ID with different data yields a conflict. A restarted process returns execution-unconfirmed rather than re-running a pending turn. Results are read through the professional endpoint, not through ordinary API thread continuation. No task result is exposed without its bot's bearer key.

Receipts distinguish selected_model and routed_model from actual_model. Actual upstream model identity remains null when the driver does not provide it. usage is present only for a provider-reported terminal turn; missing usage stays null. The current runtime uses prompt Schema plus server validation (provider_native_schema=false), and output_reserve_tokens is an admission reserve, not an enforced generation cap (provider_output_limit_enforced=false). These limitations must not be interpreted as full provider capability.

## Acceptance evidence (2026-11-30)

- Server TypeScript check and server bundle build passed.
- 61 targeted unit and real isolated-host fixture tests passed, including all existing Bot API end-to-end cases. The new real-server fixture delivered over 25,000 characters intact, checked the structured output, and persisted the idempotent receipt. It uses a fake engine, not a live provider.
- Read-only replay of 5,143 historical sent Alpha-X requests: 5,143 valid envelopes and all fit the separate 2 MiB transport ceiling; 2,245 distinct schemas compiled. Maximum body 615,411 bytes (research). This tests transport and schema only, not actual model capacity or investment conclusions.
- Current upstream drivers advertise guestTurns=confined for Codex, Claude and OpenAI-compatible chat; native Antigravity and native Grok do not. Grok via a properly configured OpenAI-compatible Sub2API instance is an available integration approach, not yet live verified. Do not bypass the existing confinement boundary or invent engine capabilities.
- Live provider capacity, actual model identity, enforceable output caps and continuous Alpha-X/GBrain/X-Brain research acceptance are pending. Do not enable real trading or claim the full P0-13 is complete on these fixture results.

Reproduce the historical envelope/Schema audit by piping read-only NDJSON records of role and payload into scripts/audit-professional-task-history.ts using Node 24. No historical business input is committed.

The source repository's running service and persistent data are independent; preserve OMB_DATA_DIR and its SQLite/registry data during upgrade. Keeping the old executable running is not a release requirement.

## Direct fixed-model provider execution (second stage, 2026-11-30)

A role tier may explicitly select `execution_mode: "direct"` and optionally `output_token_parameter: "max_tokens"` or `"max_completion_tokens"`. The default remains the existing confined Bot turn. Direct mode is currently implemented by registered OpenAI-compatible endpoints with explicitly managed models (including the Grok Sub2API instance). It sends a single native JSON Schema request with the original role messages, no tools, no history, no redirects, no repair, no alternate model or retry. Existing provider credentials stay with that provider. Actual gateway-reported model and complete token usage are mandatory. Reject mismatched/unknown model, unreported usage, tool call, incomplete stop reason or invalid structured result. A valid result is not rejected for exceeding its accounting reserve. Persist rejected usage and book it in the existing usage ledger.

The receipt distinguishes requested native schema from proven enforcement. Both `provider_output_limit_requested` and `provider_output_limit_enforced` are false. Direct requests omit both max_tokens and max_completion_tokens; generation is bounded by the provider itself. The reserve is used only for admission and accounting.

### Evidence

Read-only inspection of the current installation verified all six Alpha-X Bot identities and their existing model selections. Two synthetic live requests to its configured Grok Sub2API returned HTTP 200 and exact reported model names with valid JSON. For a requested output cap of 128, Grok 4.6 reported 267 input / 278 output tokens (14.48 s); Grok 4.7 reported 265 input / 443 output (29.20 s). Both exceeded the requested cap. These were provider-interface probes, not a live run through the new server. No private business evidence was sent. The tool security check blocked copying production provider credentials into an isolated integration process; no such copy was made.

The new server and Python client completed an isolated cross-language HTTP test against a synthetic provider: two distinct tasks generated exactly two upstream requests; identical replay did not dispatch again; the over-budget task failed with persisted output usage 300 for a reserve of 128. 96 targeted OpenMausBot tests (including direct real-server fixture), server typecheck and server bundle passed; Alpha-X 103 tests passed. The fixtures do not constitute real cloud inference acceptance.

Antigravity CLI 1.5.20 advertises model selection, JSON Schema and sandbox flags, but the driver does not yet prove prevention of native local tool execution. The ACP background helper is not promoted to a professional confinement capability merely because it rejects reported tool calls. Codex terminal model identity and provider-side output enforcement, actual capacity of each provider, live professional endpoint acceptance and sustained four-system research are pending. Production services and trading configuration have not been changed.

## Native Codex structured execution (third stage, 2026-11-30)

Role tiers may set `execution_mode: "native"` for the Codex driver. The existing isolated `codex exec` helper runs the exact requested catalog model, with `--output-schema`, `--ephemeral`, `--ignore-user-config`, read-only sandbox, disabled tools, disabled web search and no model fallback. The response schema is written to a private temporary file and removed with the temporary directory. The task can set reasoning_effort (low/medium/high); by default the professional normal tier uses low and complex uses high. Ordinary background calls are unchanged.

The professional result uses the CLI's terminal reported token counts, refuses missing usage, and still validates the result with the professional API Schema. Codex JSONL does not independently attest upstream model identity or expose a provider-side output limit; actual_model remains null, model_identity_status is configured_selection, routed_model is the explicitly selected model, and provider_output_limit_enforced remains false. Do not infer actual upstream identity from the CLI command line. No provider-native output-limit claim is made. Alpha-X verifies routed selection and usage for native receipts separately from strict direct-mode provider-reported identities.

Installed CLI 0.172.0 confirms the output-schema, sandbox and ephemeral options. 73 targeted OpenMausBot tests passed (including native Codex CLI fixtures and prior direct/API regression); server typecheck and bundle build passed. Native cloud inference has not been verified. Antigravity CLI 1.5.20 advertises native model/schema and sandbox flags, but its existing ACP background helper cannot attest the prevention of engine-local tool actions; no unsupported professional capability was enabled. Real model capacity, hard generation limits, native Antigravity isolation and live professional acceptance remain open.

### Antigravity native candidate (2026-11-30)

The native headless driver uses CLI 1.5.20, exact catalog model, isolated
temporary working directory, session-only strict permissions with deny rules
for read/write files, read/execute URL, command, unsandboxed and MCP,
structured response schema and stream-json events. It rejects unexpected
model/permission mode, tool/subagent/unknown step, failed or multiple turns,
unreported/inconsistent usage, missing structured output and output over the
reserved budget. No fallback; no invented cloud model identity. Native
provider hard output limits are not attested.

The candidate is disabled by default. OMB_ANTIGRAVITY_PROFESSIONAL_ENABLED=1
is only appropriate after acceptance on the installed version with a benign
synthetic deny-rule canary; it does not by itself prove isolation. A tool event
can invalidate a result but cannot undo an executed action. The installed CLI
help supports the flags; actual denial behavior and the live stream contract
remain unverified. Do not send private business tasks until this is tested.
86 focused tests passed (13 new Antigravity protocol fixtures); server
TypeScript check and server build passed. Fixtures are not cloud calls.

### Installed CLI live protocol observation (2026-11-30)

A benign synthetic schema-only request to the actual 1.5.20 CLI succeeded:
exit 0, init model gemini-3.8-flash, permission_mode strict, result SUCCESS,
structured_output present, usage 11515 input / 26 output / 7320 cache-read,
11541 total. The event stream included a finish step and num_turns=2.
The existing driver would reject this receipt. It now recognizes the finish
step. Multi-turn native execution is accepted when every reported step remains tool/subagent-free, terminal usage is complete and the structured result validates
with reported usage, not a falsely accepted result. The exact observed event
sequence is covered by regression. The second detailed probe was blocked
by the execution safety check and was not repeated. Native provider tool
denial, single-turn semantics, cloud model identity and hard limits remain
unverified; opt-in stays disabled in production. 46 focused tests passed.

### Durable professional receipts and six-role process acceptance (2026-11-30)

Direct/native structured result, terminal state and provider usage are stored
in one task patch before transcript materialization. An authenticated Bot API
key can GET existing receipts even when the current professional model binding
is removed; new work remains disabled. Antigravity's CLI result usage is
reported as provider_reported_request, with provider_turn_count when supplied.
This is not proof that tools were prevented. Unverified multiple turns are
still rejected; the candidate remains opt-in and disabled in production.

Actual isolated server E2E: all six Alpha-X roles, normal/complex tiers, twelve
structured HTTP requests using the approved model labels through a deterministic
loopback OpenAI-compatible fixture. A thirteenth request was held pending and
the test server forcibly terminated. Restart with the same test data dir
preserved completed receipts, marked uncertain work failed and did not repeat
the upstream request on duplicate submission. Exactly thirteen fixture calls.
90 focused tests, server typecheck and build passed. This is not cloud-model
or native CLI acceptance; no production service was changed.

### Native stream fail-fast and regression (2026-11-30)

An invalid stream, model/permission mismatch or reported tool/subagent event
now terminates the native child immediately rather than waiting for a terminal
response. This bounds additional execution after detection; it cannot undo
a tool action and does not prove native tool prevention. The experimental
Antigravity capability remains disabled by default and unverified multi-turn
receipts remain rejected. The previous detailed live probe was blocked and
was not retried. Isolated fixture regression: 91 tests, typecheck and server
build passed, including six-role/two-tier HTTP and receipt restart tests.
No actual cloud inference or production configuration change in this batch.

### Full release build and packaged-server acceptance (2026-11-30)

The locked dependencies are React 19.2.8 and @types/react 19.2.18.
In the home server's symlinked pnpm dependency layout, the compiler traced
React imports in lucide-react and ag-grid-react to untyped react/index.js
instead of the installed declarations. Pin frontend TypeScript's React
type resolution to the project-installed @types/react/index.d.ts. No
component casts, ignored type errors or dependency upgrades.

Use the standard frozen dependency install and build. On this host, Vite's
default roughly 2 GiB Node heap was insufficient; with available memory
checked, a per-build 4 GiB heap completed the full build:

    pnpm install --frozen-lockfile
    NODE_OPTIONS=--max-old-space-size=4096 pnpm build
    pnpm build:server
    OMB_VERIFY_PACKAGED_SERVER=1 pnpm exec vitest run server/professional-six-role-recovery.e2e.test.ts

The explicit test-only flag uses dist-server/index.js and dist/ in the
existing isolated fixture, not the live server or credentials. It verifies
the compiled HTML and JavaScript asset are served, six roles x two model
tiers with structured HTTP output, and interrupted request/restart receipt
behavior without duplicate inference. Upstream remains a deterministic
loopback fixture, not actual cloud inference. Full typecheck, frontend
production build, server bundle and packaged end-to-end test passed.
Vite reports large-chunk optimization warnings; these do not prevent
the build. No production service switch or model binding change.

## Native output capacity policy (2026-11-30)

The operator removed artificial per-call generation ceilings. Direct, Codex and Antigravity execution accept valid structured terminal results above the accounting reserve and retain actual provider-reported usage. The positive reserve and model context checks are admission estimates, not generation limits. Account-wide research budgets still gate future calls and settle actual usage. Historical cap-enforcement probes above describe the former policy, not an outstanding acceptance criterion. No relaxation of identity, schema, tool confinement, completion or idempotency requirements.

### Antigravity multi-turn qualification (2026-11-30)

Production Gemini returned a native receipt with more than one provider turn during the P0 acceptance run. Multi-turn execution is now accepted when the entire stream contains only the allowed reasoning/response/checkpoint/finish step classes, no tool or subagent metadata appears, provider usage is complete and internally consistent, and the terminal structured output validates. Missing or non-positive num_turns remains invalid. This does not grant filesystem, command, URL, MCP or subagent access.
