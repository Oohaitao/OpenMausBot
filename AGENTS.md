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
8. 基础能力按需复用。允许整体重做业务逻辑、智能体组织和交互，切换后移除被替代的实现

**执行要求：**

- 每次领取、继续、恢复、交接任务以及开启新会话时，先同步最新 main 并重新读取根目录 AGENTS.md 本节及当前开发文档，再开始分析、编码或运维。不得以历史记忆或此前读过为理由跳过。
- 遵循 KISS、DRY、YAGNI：直接修复真实业务缺口，在同一次任务中完成可自行解决的配置、依赖、代码、必要验证、提交、部署及联调；不要求用户反复发送“继续”。可按实际依赖组织实施顺序，但不得人为拆分交付。
- 在已有授权范围内，优先使用实际配置、真实模型、真实数据和实际业务流程验证。只保留必要的构建、回归与隔离测试；模拟结果、测试数量、HTTP 成功或源码提交均不能替代业务完成。
- 只有确实无法自行解决的外部条件才列为阻塞，例如登录失效、额度耗尽、外部服务不可用或尚未获得必要授权；说明具体原因并继续完成其他可执行工作。不为重复记录阻塞、额外确认或执行本铁律而新建台账、审批流程、检查服务或框架。
- 保留现有必要的凭据保护、账户与市场隔离、交易权限、资金风控及事务完整性。按已有授权进行正常部署联调，不等于授权新增实盘权限、提交真实订单或绕过外部服务限制。用户明确限定为仅源码、只读或不部署的任务，仍按该任务范围执行。
- 本节覆盖所有与八条铁律冲突的旧研发、测试、交付条款；既有机器人设计、产品范围和真实资金安全要求继续有效。其他文档仅引用此处，不复制建立第二套准则。


## P0 Telegram-first 产品交互方向

用户明确后续主要使用 Telegram 操作 OpenMausBot。新增和整改日常 Agent 功能时，优先打通 Telegram 自然语言交互、任务指挥、协作、状态、通知和成果交付，Web 保留完整会话、专业业务工作台及配置管理。两端复用同一 Agent、会话、执行与记忆；不因 Telegram 新建独立执行系统，不取消现有 Web 功能或必要权限。仅在接口接入时查阅 [Telegram 接入开发计划](docs/TELEGRAM_INTEGRATION_DEVELOPMENT_PLAN.md) 的协议与验收事实；原生接入尚未完成前不得宣称可用。

## P0 产品方向与设计依据

- OpenMausBot 是 AI 原生的个人投资管理与生活管理系统，个人自用，简单易用。以用户最新要求、[当前开发文档](docs/AI_NATIVE_PERSONAL_INVESTMENT_AND_LIFE.md) 和用户明确确认的交互决定为准。原型处于评审期时，仅供用户体验和反馈，不能自行认定已批准。
- 从用户的长期委托、具体问题和期望结果重新设计。禁止参考旧项目、上游界面、旧原型、截图、配色、菜单、角色造型、头像母版或布局来决定新产品。不得机械延续岗位分工、定时决策链、页面数量或开发顺序。不得给旧界面换名换肤后当成新方案。
- 对外只用 OpenMausBot 和自然业务名称。新文档、页面、提示、导航、接口及模块不得沿用历史项目品牌或其缩写。现存内部标识仅用于技术迁移，随对应业务切换退出，保留用户历史记录及原始证据。
- AI 对受托范围内的研究、投资判断、风险配置意图、行动计划和复审负责。程序提供事实、计算、独立风险限制、执行与回执。模型缺席时不得伪造 AI 决定或扩大风险。持仓保护、对账保持独立。
- 允许重新实现业务。仅按需核查当前仓库的接口、数据、授权和运行事实。历史台账、旧设计规范和旧任务说明不再约束产品、智能体或交互设计，包含经其他文件间接引入的约束。未经用户要求，不回改既有个性化设置。

## P0 个人项目工程约定

- 保持简单可读，复用已经验证且仍然适合的技术能力。按业务需要重组或替换，不建立两套长期并行的交易写入方、审批系统或重复校验。
- 保留账户与市场隔离、凭据保护、必要的资金风险限制、精度、订单幂等、减仓保护与真实回执核对。资金、成本、成交和证据缺失必须如实展示。不引入逐单人工审批。
- 提交前核对实际差异和用户路径，在当前开发文档记录交付范围、取代的机制、复用的能力和验证边界。分清原型、已实现、已部署、已取得真实结果。文档和交互原型任务止于评审交付，不启动生产流程。

## P0 mandatory Agent model and native CLI execution rule

Follow [Agent Native CLI Execution Design V1.2](docs/AGENT_NATIVE_CLI_EXECUTION_DESIGN.md), especially §0 and §5, for all Agent model, professional task and CLI execution work. The user's model/effort selection in the Agent conversation is the persistent Agent default; explicit temporary thread overrides stay local. Background tasks inherit that default. CLI execution tiers are separately user-configurable only in the final “CLI 能力配置” section of the global Settings > AI page (AiPage in src/components/settings/pages/PlacePages.tsx), using the full actual model/effort catalog of each engine, not a fixed whitelist. Do not add a settings sidebar entry or duplicate these controls in quant system settings. OpenAI defaults to Codex, Gemini to AGY, Grok to task-type routing with AGY as default. Reuse L0/L1 before full CLI sessions. No duplicated professional model binding, fixed model IDs, hardcoded effort list or single-version gate in business logic. Preserve existing runtime safety boundaries and task snapshots. The CLI design document is the sole CLI-01～38 task ledger; do not apply its product layout or historical role assignments to new designs.

## Personal integration development baseline

Bot 项目后续统一在 Home 服务器开展源码研究、开发、构建、测试和部署；OpenMausBot 工作目录为 `/agent/OpenMausBot`。不再将其他云 Box 作为默认开发环境。GitHub `origin/main` 仍为源码同步基准。

唯一开发仓库为 [Oohaitao/OpenMausBot](https://github.com/Oohaitao/OpenMausBot)，基准是 `origin/main`。开始工作前同步并核实当前分支。

For necessary regression tests, use the existing fixtures in
[`docs/verification/README.md`](docs/verification/README.md). Under the development
iron laws above, prioritize actual authorized deployment and business integration.
Keep destructive or synthetic mutations isolated; do not treat fixture success as
real business acceptance.

通用可用性与可访问性见 [`DESIGN.md`](DESIGN.md)。新产品按本文件的设计依据独立评审。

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

子目录规则只能补充本文件，不能覆盖上述 P0 要求或重新引入已取消的产品约束。
