# Professional task API v1

Development repository: Oohaitao/OpenMausBot main. The normal Bot API remains unchanged. Alpha-X uses the professional endpoint for one independent structured inference turn and executes any returned typed business action itself; no business tools or trading permissions are granted to the Bot API caller.

## Endpoints and binding

Use the existing bot-specific bearer key, over HTTPS (or loopback in a fixture).

- POST /hooks/api/bots/:botId/professional-tasks — submit an immutable task_id, or return the existing receipt for an identical request.
- GET /hooks/api/bots/:botId/professional-tasks?task_id=... — read the durable receipt.
- GET /hooks/api/bots/:botId/professional-tasks?capabilities=1 — read the approved normal/complex selections and availability.

An operator writes professional-task-bindings.json in the existing OMB_DATA_DIR. It is a map from exact Bot IDs to role, normal and complex bindings. Each tier contains instance_id, model, context_limit_tokens, max_output_tokens, context_overhead_tokens. Limits must be verified for the selected provider; no implicit capacities are invented. Absent binding means disabled. A selected engine must pass the existing registry, model catalog, managed policy and guest-confinement checks. Request-level selection creates a new pinned task without changing the default Bot model.

The request schema is:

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
