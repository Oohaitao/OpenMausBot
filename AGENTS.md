# OpenMausBot agent notes

## P0 mandatory agent and robot interaction design

Every newly added agent or bot, and new or changed trading-bot avatar surfaces, MUST follow [Agent Robot Interaction Standard](docs/design/AGENT_ROBOT_INTERACTION_STANDARD.md) before implementation. It is the highest-priority project design rule for robot identity, avatar, state expressions and related interactions. Use the ALPHA-X flat mascot, status ring and centered role logo in compact and full variants; share the renderer across chat, list, notifications and detail views. Follow the standard's P0 acceptance checklist; incomplete compliance is not a completed design. No lower-level design note may waive this requirement without explicit owner approval. Existing non-trading bots are not subject to an unrelated bulk restyle; other UI and engineering rules continue to apply.

## P0 mandatory personal-project engineering rule

OpenMausBot is a personal system, not an enterprise multi-tenant platform. KISS, DRY and YAGNI are mandatory implementation constraints for every agent, including ChatGPT, Codex and Antigravity. Read the latest main and the active development plan before changing code. No task title or historical handoff overrides this rule.

- Prefer the existing working business path; extend it for a real product difference rather than creating a parallel engine, authorization system, adapter hierarchy, state machine or service.
- Check each business invariant once at its responsible boundary. Do not repeat full strategy review/OOS calculations, identity/hash/revision checks or request reconstruction through multiple execution layers. Use existing account settings, strategy admission and risk control. One explicit account-level live enablement is sufficient for autonomous trading within its configured scope; do not introduce per-order manual approval or separate redundant grants. Never turn on live trading implicitly.
- Retain necessary account/market isolation, credential protection, real trading permissions, risk limits, exchange precision, order idempotency, transaction integrity, actual receipt reconciliation and reduce-only exits. Missing critical evidence must not become fabricated availability or zero cost. Simplification is not bypassing a necessary business control.
- Remove redundant code while completing the real business path. Do not add speculative fallbacks, enterprise disaster recovery, repeated observation-only contracts, unnecessary wrappers or excessive tests. No new abstraction or validation without a concrete business need not already covered.
- Before committing, inspect the actual diff: which business path works now, which existing module is reused, and what duplicate mechanism was removed (or why none existed). Record this briefly in the existing task ledger. A growing test count or more blockers is not a delivery goal. Do not build a new policy-checking service or bureaucracy to enforce this rule.
- If an older plan contradicts this rule, stop the conflicting implementation and follow the current owner-confirmed direction in [the shared trading development plan](docs/US_EQUITY_TOKEN_DEVELOPMENT_PLAN.md). Preserve the robot/UI design standard above and existing product behavior. Source-only development is not permission to deploy or initiate real orders.

## P0 mandatory trading product usability rule

For all quant/trading work, follow [the shared development plan, section 0 (V1.7)](docs/US_EQUITY_TOKEN_DEVELOPMENT_PLAN.md). It supersedes conflicting historical EQ batches and migration handoffs. The only trading navigation entries, in owner-confirmed order, are 交易中心, 宏观情报, 因子策略实验室, 因子库, 系统日志, 归因分析, 信号系统, 数据采集, 系统设置, 数据看板. Use current main as the implementation baseline and /app/Alpha-X only as the approved visual/interaction reference. This is a differential correction, not a fresh migration or rewrite: keep existing working components, APIs, business logic, data and services; patch only actual gaps, reuse historical components/CSS where needed, and merge or delete redundant surfaces. Do not rebuild conforming pages or existing engines. Keep the current agent team and 3D hall as 交易中心, with only the necessary navigation change and genuine defect fixes. No independent market/quote/K-line page, SteadyTrader, exchange page (merge into settings), manual trading page or SHADOW product mode/workspace. Preserve market data collection and research/backtest capability, historical data, necessary financial controls and existing live-execution restrictions; removing a product mode does not authorize enabling actual orders. Do not split a single usable page into multiple routes or duplicate it by market. No new menu or replacement design. Use actual user workflow acceptance, not builds, HTTP 200 or task counts alone. Complete the assigned scope in one consolidated pass without repeated owner instructions, and report genuine blockers without inventing capabilities.

## P0 mandatory Agent model and native CLI execution rule

Follow [Agent Native CLI Execution Design V1.2](docs/AGENT_NATIVE_CLI_EXECUTION_DESIGN.md), especially §0 and §5, for all Agent model, professional task and CLI execution work. The user's model/effort selection in the Agent conversation is the persistent Agent default; explicit temporary thread overrides stay local. Background tasks inherit that default. CLI execution tiers are separately user-configurable only in the final “CLI 能力配置” section of the global Settings > AI page (AiPage in src/components/settings/pages/PlacePages.tsx), using the full actual model/effort catalog of each engine, not a fixed whitelist. Do not add a settings sidebar entry or duplicate these controls in quant system settings. OpenAI defaults to Codex, Gemini to AGY, Grok to task-type routing with AGY as default. Reuse L0/L1 before full CLI sessions. No duplicated professional model binding, fixed model IDs, hardcoded effort list or single-version gate in business logic. Preserve existing runtime safety boundaries and task snapshots. The CLI design document is the sole CLI-01～38 task ledger; start with A0 configuration/compatibility cleanup and do not claim design-only work is implemented.

## Personal integration development baseline

For Alpha-X / X-Brain / GBrain integration, the sole development repository is [Oohaitao/OpenMausBot](https://github.com/Oohaitao/OpenMausBot), branch `main`. Fetch the latest fork `origin/main` before implementation; use `milind-soni/OpenMausBot` only as `upstream` for synchronization and official release references. See [integration development baseline](docs/integration/DEVELOPMENT_BASELINE.md). Do not mistake the upstream-sync anchor for the deployed version or a permanent version pin.

Before claiming a server or conversation change works, follow
[`docs/verification/README.md`](docs/verification/README.md). Always launch an
isolated fixture; never verify mutations against the user's live app or data.

UI changes follow [`DESIGN.md`](DESIGN.md).

## Comments

Write a comment only for what the code cannot say:

- a license or attribution notice;
- a fact forced by something outside this code (a vendor, CLI, OS, browser,
  Electron or protocol behaviour), with its version when it has one;
- the doc comment of a public contract: the wire types in `shared/`, the
  driver interface, the preload bridge, `config.json` fields people edit;
- a link to an upstream issue;
- a security invariant or a known open risk.

Do not narrate what the next line does, restate a name, record history ("used
to", "no longer", PR or issue numbers, plan or slice names: git has it), point
at other files, draw banners or leave commented-out code. When our own code
needs a paragraph to explain a surprise, change the code instead: a better
name, a type, an extracted function, one shared helper. A rule ("never X",
"must match Y") belongs in a type, a test or a lint rule. Never suppress a lint
rule that guards correctness; fix the code.

More specific `AGENTS.md` files override this note within their directories, except they may not waive the P0 agent and robot interaction design, personal-project engineering or trading product usability rules.
