# OpenMausBot agent notes


## P0 项目开发铁律（用户明确要求，每次任务开始前必读）

**OpenMausBot 是个人自用 AI 智能体系统，目前处于开发阶段，不是企业级商业平台。以下八条为全项目最高优先级研发执行准则，适用于 ChatGPT、Codex、Antigravity 及所有其他开发智能体，不得以历史计划、任务分工、子目录规范或上游交付流程为由规避。**

1. 禁止反复记录环境阻塞,直接整改运行环境
2. 禁止层层增加授权和校验,复用现有必要权限机制
3. 禁止大量防御性编程,保持源码简洁
4. 禁止反复进行模拟测试,优先真实业务运行验证
5. 禁止不断拆分开发批次,集中完成完整业务功能
6. 禁止源码提交后迟迟不部署,完成必要验证后部署联调
7. 禁止可以自行解决的问题等待确认,在已有授权范围内直接解决
8. 禁止重复建设基础框架,最大限度复用现有能力

**执行要求：**

- 每次领取、继续、恢复、交接任务以及开启新会话时，先同步最新 main 并重新读取根目录 AGENTS.md 本节及相关开发台账，再开始分析、编码或运维。不得以历史记忆或此前读过为理由跳过。
- 遵循 KISS、DRY、YAGNI：直接修复真实业务缺口，在同一次任务中完成可自行解决的配置、依赖、代码、必要验证、提交、部署及联调；不要求用户反复发送“继续”。可按实际依赖组织实施顺序，但不得人为拆分交付。
- 在已有授权范围内，优先使用实际配置、真实模型、真实数据和实际业务流程验证。只保留必要的构建、回归与隔离测试；模拟结果、测试数量、HTTP 成功或源码提交均不能替代业务完成。
- 只有确实无法自行解决的外部条件才列为阻塞，例如登录失效、额度耗尽、外部服务不可用或尚未获得必要授权；说明具体原因并继续完成其他可执行工作。不为重复记录阻塞、额外确认或执行本铁律而新建台账、审批流程、检查服务或框架。
- 保留现有必要的凭据保护、账户与市场隔离、交易权限、资金风控及事务完整性。按已有授权进行正常部署联调，不等于授权新增实盘权限、提交真实订单或绕过外部服务限制。用户明确限定为仅源码、只读或不部署的任务，仍按该任务范围执行。
- 本节覆盖所有与八条铁律冲突的旧研发、测试、交付条款；既有机器人设计、产品范围和真实资金安全要求继续有效。其他文档仅引用此处，不复制建立第二套准则。


## P0 Telegram-first 产品交互方向

用户明确后续主要使用 Telegram 操作 OpenMausBot。新增和整改日常 Agent 功能时，优先打通 Telegram 自然语言交互、任务指挥、协作、状态、通知和成果交付，Web 保留完整会话、专业业务工作台及配置管理。两端复用同一 Agent、会话、执行与记忆；不因 Telegram 新建独立执行系统，不取消现有 Web 功能或必要权限。执行与验收以 [Telegram 接入开发计划](docs/TELEGRAM_INTEGRATION_DEVELOPMENT_PLAN.md) 为准；原生接入尚未完成前不得宣称可用。

## P0 mandatory agent and robot interaction design

Every newly added agent or bot, and new or changed trading-bot avatar surfaces, MUST follow [Agent Robot Interaction Standard](docs/design/AGENT_ROBOT_INTERACTION_STANDARD.md) before implementation. It is the highest-priority project design rule for robot identity, avatar, state expressions and related interactions. Use the ALPHA-X flat mascot, status ring and centered role logo in compact and full variants; share the renderer across chat, list, notifications and detail views. Follow the standard's P0 acceptance checklist; incomplete compliance is not a completed design. No lower-level design note may waive this requirement without explicit owner approval. Existing non-trading bots are not subject to an unrelated bulk restyle; other UI and engineering rules continue to apply.

## P0 mandatory personal-project engineering rule

OpenMausBot is a personal system, not an enterprise multi-tenant platform. KISS, DRY and YAGNI are mandatory implementation constraints for every agent, including ChatGPT, Codex and Antigravity. Read the latest main and the active development plan before changing code. No task title or historical handoff overrides this rule.

- Prefer the existing working business path; extend it for a real product difference rather than creating a parallel engine, authorization system, adapter hierarchy, state machine or service.
- Check each business invariant once at its responsible boundary. Do not repeat full strategy review/OOS calculations, identity/hash/revision checks or request reconstruction through multiple execution layers. Use existing account settings, strategy admission and risk control. One explicit account-level live enablement is sufficient for autonomous trading within its configured scope; do not introduce per-order manual approval or separate redundant grants. Never turn on live trading implicitly.
- Retain necessary account/market isolation, credential protection, real trading permissions, risk limits, exchange precision, order idempotency, transaction integrity, actual receipt reconciliation and reduce-only exits. Missing critical evidence must not become fabricated availability or zero cost. Simplification is not bypassing a necessary business control.
- Remove redundant code while completing the real business path. Do not add speculative fallbacks, enterprise disaster recovery, repeated observation-only contracts, unnecessary wrappers or excessive tests. No new abstraction or validation without a concrete business need not already covered.
- Before committing, inspect the actual diff: which business path works now, which existing module is reused, and what duplicate mechanism was removed (or why none existed). Record this briefly in the existing task ledger. A growing test count or more blockers is not a delivery goal. Do not build a new policy-checking service or bureaucracy to enforce this rule.
- If an older plan contradicts this rule, stop the conflicting implementation and follow the current owner-confirmed direction in [the shared trading development plan](docs/US_EQUITY_TOKEN_DEVELOPMENT_PLAN.md). Preserve the robot/UI design standard above and existing product behavior. For ordinary development tasks, complete necessary verification and deploy/integrate within existing authorization under the development iron laws above. An explicitly source-only task remains source-only; deployment never authorizes real orders.

## P0 mandatory trading product usability rule

For all quant/trading work, follow [the shared development plan, section 0 (V1.7)](docs/US_EQUITY_TOKEN_DEVELOPMENT_PLAN.md). It supersedes conflicting historical EQ batches and migration handoffs. The only trading navigation entries, in owner-confirmed order, are 交易中心, 宏观情报, 因子策略实验室, 因子库, 系统日志, 归因分析, 信号系统, 数据采集, 系统设置, 数据看板. Use current main as the implementation baseline and /app/Alpha-X only as the approved visual/interaction reference. This is a differential correction, not a fresh migration or rewrite: keep existing working components, APIs, business logic, data and services; patch only actual gaps, reuse historical components/CSS where needed, and merge or delete redundant surfaces. Do not rebuild conforming pages or existing engines. Keep the current agent team and 3D hall as 交易中心, with only the necessary navigation change and genuine defect fixes. No independent market/quote/K-line page, SteadyTrader, exchange page (merge into settings), manual trading page or SHADOW product mode/workspace. Preserve market data collection and research/backtest capability, historical data, necessary financial controls and existing live-execution restrictions; removing a product mode does not authorize enabling actual orders. Do not split a single usable page into multiple routes or duplicate it by market. No new menu or replacement design. Use actual user workflow acceptance, not builds, HTTP 200 or task counts alone. Complete the assigned scope in one consolidated pass without repeated owner instructions, and report genuine blockers without inventing capabilities.

## P0 mandatory Agent model and native CLI execution rule

Follow [Agent Native CLI Execution Design V1.2](docs/AGENT_NATIVE_CLI_EXECUTION_DESIGN.md), especially §0 and §5, for all Agent model, professional task and CLI execution work. The user's model/effort selection in the Agent conversation is the persistent Agent default; explicit temporary thread overrides stay local. Background tasks inherit that default. CLI execution tiers are separately user-configurable only in the final “CLI 能力配置” section of the global Settings > AI page (AiPage in src/components/settings/pages/PlacePages.tsx), using the full actual model/effort catalog of each engine, not a fixed whitelist. Do not add a settings sidebar entry or duplicate these controls in quant system settings. OpenAI defaults to Codex, Gemini to AGY, Grok to task-type routing with AGY as default. Reuse L0/L1 before full CLI sessions. No duplicated professional model binding, fixed model IDs, hardcoded effort list or single-version gate in business logic. Preserve existing runtime safety boundaries and task snapshots. The CLI design document is the sole CLI-01～38 task ledger; start with A0 configuration/compatibility cleanup and do not claim design-only work is implemented.

## Personal integration development baseline

Bot 项目后续统一在 Home 服务器开展源码研究、开发、构建、测试和部署；OpenMausBot 工作目录为 `/agent/OpenMausBot`。不再将其他云 Box 作为默认开发环境。GitHub `origin/main` 仍为源码同步基准。

For Alpha-X / X-Brain / GBrain integration, the sole development repository is [Oohaitao/OpenMausBot](https://github.com/Oohaitao/OpenMausBot), branch `main`. Fetch the latest fork `origin/main` before implementation; use `milind-soni/OpenMausBot` only as `upstream` for synchronization and official release references. See [integration development baseline](docs/integration/DEVELOPMENT_BASELINE.md). Do not mistake the upstream-sync anchor for the deployed version or a permanent version pin.

For necessary regression tests, use the existing fixtures in
[`docs/verification/README.md`](docs/verification/README.md). Under the development
iron laws above, prioritize actual authorized deployment and business integration.
Keep destructive or synthetic mutations isolated; do not treat fixture success as
real business acceptance.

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

More specific `AGENTS.md` files override this note within their directories, except they may not waive the P0 项目开发铁律, agent and robot interaction design, personal-project engineering, trading product usability or native CLI execution rules.
