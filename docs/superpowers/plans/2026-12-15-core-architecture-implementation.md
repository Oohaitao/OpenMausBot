> **历史参考**　旧任务、强制措辞和部署状态仅供历史核查。 当前开发以[统一重构开发文档](../../AI_NATIVE_PERSONAL_INVESTMENT_AND_LIFE.md)为准。

# OpenMausBot 个人生活与交易助手 · 系统架构调整开发计划

> 2026-12-15 · 供开发者与执行智能体使用。可按下列依赖顺序实施，使用 Superpowers 时选用 `superpowers:executing-plans`。下文的操作清单用于指导开发，进度与验收证据统一写回[核心架构整改清单](../../CORE_ARCHITECTURE_REMEDIATION_PLAN.md)。

**目标**　用户只说一次，助手能查到事实、办完事情、交付可检查的结果，出错后从断点恢复。下一次同类任务应当能用上这次纠正或经过验证的方法，减少误提醒、重复劳动和无效推理。

**架构**　保留一个 Agent 执行入口。已知且输入齐全的确定性任务直接执行，其他任务由当前模型按需找工具、查知识、调用完整 CLI 或组织协作。生活事项、研究和交易分别保留权威业务记录，只有得到结果和后续验证的经验才改变默认行为。

**技术栈**　沿用 Node.js 24、pnpm 10、TypeScript、React 19、Vitest 4、Python 3.12、FastAPI、SQLAlchemy、unittest、PostgreSQL、Redis、ClickHouse 与 GBrain。无需新增基础设施。

**依据**　[核心清单 V1.0](../../CORE_ARCHITECTURE_REMEDIATION_PLAN.md) 决定 58 项整改的范围与优先级，含 38 项 P0、20 项 P1，另有 12 个业务场景。清单的历史基线为 `499d64c24c`，本文对照的源码为 `a888af6cf9`。12 月 14 日系统评估的 29 项发现以“评估·”标注，作为故障样本、设计建议或验收补充。讨论稿 V0.2 提出的交易分工方案需做对照实验。

[开工顺序](#how-to-start) · [按需加载](#capabilities) · [推理与新闻](#inference) · [失败恢复](#recovery) · [对话](#conversation) · [生活与记忆](#personal)

[协作与技能](#collaboration) · [交易学习](#research) · [权限与重复机制](#ownership) · [业务验收](#evidence) · [交付回退](#delivery)

<a name="how-to-start"></a>

## 0　执行约束与开工顺序

- 依照 [AGENTS.md](../../../AGENTS.md)、[CLI 设计 §0 与 §5](../../AGENT_NATIVE_CLI_EXECUTION_DESIGN.md)、[交易产品约定 §0](../../US_EQUITY_TOKEN_DEVELOPMENT_PLAN.md) 与 [Blueprint 整合说明](../../integration/quant-math-blueprint/README.md) 开工。CLI 专项编号留在原设计文档。
- 继续使用现有页面、十个交易导航、交易中心团队和 TeamCanvas。历史 SHADOW 记录可作为证据读取，不恢复独立产品入口。涉及机器人呈现时沿用[交互规范](../../design/AGENT_ROBOT_INTERACTION_STANDARD.md)。
- 一次完成相互依赖的改动。每个编号先复核当前行为，已达标就保留原实现并补证据。下表中的依赖决定改动次序，不要求分批发版、反复确认或逐项建单。
- 私人范围内已有授权的查询、整理、纠错和预算内的离线研究自动完成。复用现有凭据保护、账户与市场隔离、策略准入、交易授权、风险限额、精度、幂等、事务、对账和只减仓退出。本文不授予部署、外发、实盘开关或下单权限。

### 开发从哪里开始

| 顺序 | 在同一轮开发中完成的工作 | 依赖与退出条件 |
|---|---|---|
| 先取基线 | 按第 1 节采集实际请求，按第 8 节确认实际写入者。保留一条成功和一条失败的脱敏路径 | 能从用户动作追到最终请求、运行版本和结果。未取得的字段标未知 |
| 先解决 P0 主路径 | 第 1–4 节处理能力加载、模型、重试、对话。先用 `hi`、新闻查询、生成报告贯通三条不同路径 | 共用同一选择逻辑和错误归属。V01–V07 观察到的动作与用户意图一致 |
| 同时处理 P0 纠错与重复机制 | 第 5 节的明确纠错与提醒，第 6 节多图交接，第 7–8 节冲突配置、数据可用性、复盘分流和调度归属 | 已完成事项不再催办，缺数据可定位，私有学习无重复授权。评估中的高影响缺陷随对应路径修复，不改原表优先级 |
| 用真实结果完善 P1 | 复用前面的执行快照、结果与失败原因，完成第 1–8 节中的 P1。协作接续依赖断点，技能修复依赖失败样本，经验晋级依赖独立证据 | V08–V11 能从原始结果追到下一次使用或拒绝。缺少未来窗口时保留待验证原因 |
| 集中交付 | 按第 9–10 节比对业务结果，清除已被替代的路径，核对 GitHub 和已获授权的部署 | 每项都有结果和出处。V12 单独验证，文档提交不改变任何业务验收状态 |

在 Home 的 OpenMausBot 仓库根目录执行。先看分支与差异，保留工作区已有修改。只在 main 且可快进时同步，分支有分叉则保留双方提交并核对差异。

```bash
git fetch origin main
git status --short --branch
git log -1 --oneline origin/main
git diff --stat HEAD..origin/main
test "$(git branch --show-current)" = main && git merge --ff-only origin/main
git rev-parse HEAD
codegraph explore "resolveExecutionPlan createToolBridge mountChatTools macroNewsContext"
```

后文 `S/` 指 [server/](../../../server/)，`Q/` 指 [engines/alpha-x/backend/](../../../engines/alpha-x/backend/)，`P/` 指 [该后端的 services/](../../../engines/alpha-x/backend/services/)，`UI/` 指 [src/](../../../src/)。代码片段展示建议改法或测试断言。新增的动作名、字段及实验规则均为开发提案。

### 哪些信息由谁决定

```mermaid
flowchart TD
    User["Web / Telegram / API / 既有日程"] --> Turn["原会话或任务 · 当前目标与执行快照"]
    Turn --> Known{"已有调用方能确定能力版本且输入完整？"}
    Known -->|"已验证且无需判断"| Local["L0 现有函数或工作流"]
    Known -->|"需要判断"| Model["L1 当前 Agent 直接推理"]
    Model -->|"需要事实或操作"| Tools["现有目录按需发现与调用"]
    Model -->|"确需编程或独立分工"| Work["L2 原生 CLI 或 L3 协调器"]
    Tools --> Result["业务结果与来源回执"]
    Local --> Result
    Work --> Result
    Model -->|"直接回答"| Result
    Result --> UserView["给用户答案、产物或待处理原因"]
    Result -->|"有纠正、失败或可复用证据"| Learn["原事项修订 / 经验候选 / 技能修复"]
    Learn --> Check["后续任务或独立窗口验证"]
    Check -->|"采纳、否定、过期、撤销"| Turn
```

| 对象 | 权威来源 | 只能辅助判断的内容 |
|---|---|---|
| 当前任务与模型 | Bot 默认、显式线程覆盖、在途执行快照 | 旧专业任务回执、历史对话中的临时要求 |
| 生活事项 | 原待办、日程及其当次发生记录 | 对话摘要、向量命中、之前排队的通知 |
| 协作交付 | 协调器节点、真实文件、接收方读取结果、外部回执 | 模型自述完成、文件路径、进程退出码 |
| 市场与交易 | 带可用时间的数据、候选池、持仓、风险决策、成交与结算账 | 新闻观点、相似经验、未成交观察、历史回放 |
| 知识与能力 | 有来源、范围、版本及撤销状态的记录和已验证工作流 | 生成的复盘、单次成功、模型自行给出的置信度 |

<a name="capabilities"></a>

## 1　让简单对话直接回答，需要能力时才加载

**起点**　[S/drivers/agents-bridge.ts](../../../server/drivers/agents-bridge.ts) 已提供 `createToolBridge(tools) → ToolBridge`。`listed` 和 `hidden` 决定工具暴露面，`find` 目前可返回多个完整 Schema。外部 MCP 还有 [S/mcp-directory.ts](../../../server/mcp-directory.ts) 的 `ToolDirectory`。开启桥接开关不能证明最终发给模型的工具已经变少。

- [ ] 在 `S/drivers/openai-chat.ts` 最终选择 Chat 或 Responses 请求体之后、交给网络发送之前采样。其他驱动在等价发送点采样。先跑 V01、V02、V03、V04、V07，保留同一模型与相同上下文的基线。
- [ ] 改 `S/drivers/agents-catalog.ts`、`S/drivers/agents-bridge.ts` 和 `S/drivers/chat-mcp-tools.ts`，先裁剪首轮定义，再推迟外部连接。到 `S/drivers/pi-mcp-extension.ts` 复核同一限制，避免某个驱动旁路全量加载。
- [ ] 改 `S/index.ts` 的提示组装、`S/system-prompt.ts` 和 `S/usage-trace/recorder.ts`。测出重复来源再删除。按实际请求复跑前述场景，尤其核对找到正确工具之前的总往返次数。

| 核心编号 | 优先级 | 具体改动与完成判据 | 验收 |
|---|---|---|---|
| B01 | P0 | 初始仅公开轻量发现入口及运行协议确需直列的工具。将非必要常驻项移入既有搜索范围。模型可以完全不调用工具 | V01、V07 |
| B02 | P0 | 模糊检索先给名字和短说明，按准确名称返回完整参数。兼容现有 `find_tool` 与 `use_tool` 调用，未命中时返回可用范围，不扩大到全部 Schema | V07 |
| B03 | P0 | 在 `mountChatTools` 先读已配置服务描述和现有目录，命中再建立对应连接。冷启动无缓存时按服务描述定位并只列目标服务，断开或改配置后作废旧目录 | V02、V07 |
| B04 | P0 | `S/skill-library.ts` 先取当前可见技能的名称、用途和版本，选中后再读正文及必要资源。取消订阅的技能不可被旧缓存重新选中 | V02、V07 |
| B05 | P0 | 只在任务需要个人事实、历史结论或明确引用时取相关记忆。首轮保留必要身份与已生效偏好，避免整库检索。显式纠错按第 5 节立即处理 | V01、V09 |
| B06 | P0 | 已知工具和已有工作流先复用。只有需要编程、修复方法或独立执行时才由第 2 节选择完整 CLI | V04、V07 |
| B07 | P0 | 延迟加载成员详情与可委派任务。普通对话不唤醒大总管或其他 Agent，明确分工才生成协调节点 | V01、V08 |
| B08 | P0 | 内置工具沿 `availableTools → createToolBridge → route`，外部工具沿 `ToolDirectory` 的 `search_tools / describe_tool / call_tool`。同一能力只列一次，统一还原实际调用名 | V07 |
| C01 | P0 | 按现有提示分段统计身份、规则、团队、技能、业务上下文的字节与估计 Token。合并重复说明，按当前任务加载业务段 | V01、V02 |
| C02 | P0 | 对比 `BRIDGE_HOT_TOOL_NAMES`、桥接后列表和最终请求中的定义。逐个说明保留直列的原因，去掉重复描述和无关工具 | V01、V07 |
| C03 | P0 | 新会话不带旧工作报告。长会话保留当前目标、近轮原文、未完步骤、必要引用及摘要，工具调用与其结果成对裁剪 | V01、V05 |
| C04 | P0 | 在本次组装内按来源、对象版本及用途去重。相同报告不同时进系统提示、历史和工具回执。保留不同时间的修订和反例 | V03、V04 |
| C05 | P1 | 按任务输出结构、上下文剩余量及模型上限收敛预算，结合历史实际输出分布调节。同步核对两类 API 的参数和截断原因 | V04 |
| C06 | P0 | 将未选服务握手、新闻预取、全文技能读取移出首字前的等待。分别核对发送前耗时、上游首字和用户可见首字 | V01、V02 |
| C07 | P1 | 沿 `S/usage-trace/` 汇总系统、工具、历史、记忆、用户输入、业务数据、工具结果、重试及实际生成量。覆盖失败请求和缓存命中 | V04、V11 |

**保留原调用边界**　现有 `S/agents-bridge-switch.ts` 有明确工具选择、引擎兼容和策略例外。必须按真名识别的外发动作保留原名，受限会话只列原来允许的工具。禁用、无权和本次未加载是三种不同结果。无原生工具能力的模型可以回答常识，不能捏造刚查询的业务状态。不要增加意图模型、关键词路由、注册表或第二套授权。

**最小回归**　在 `S/drivers/agents-bridge.test.ts` 的普通用户夹具内加入以下断言。先核对 `list_bots` 可见且当前直列，再将其移出常驻集合。同步修订原直列清单和受影响的 wire 断言，保留外发工具、禁用组、显式选择的原测试。

```ts
it("keeps team lookup discoverable without listing it on every turn", () => {
  const bridge = bridgeFor()
  expect(names(bridge.listed)).toContain("find_tool")
  expect(names(bridge.listed)).toContain("use_tool")
  expect(names(bridge.listed)).not.toContain("list_bots")
  expect(names(bridge.hidden)).toContain("list_bots")
})
```

```bash
pnpm exec vitest run server/drivers/agents-bridge.test.ts server/drivers/agents-bridge-wire.test.ts server/drivers/chat-mcp-tools.test.ts server/mcp-directory.test.ts server/drivers/pi-mcp-extension.test.ts
pnpm exec vitest run server/system-prompt.test.ts server/usage-trace/recorder.test.ts server/usage-trace/token-breakdowns.test.ts
```

**怎样判断优化有效**　历史 `hi` 约 125 KB、67 个工具定义和新闻预留 63,110 个输出 Token 仅用于定位。按模型、通道、冷热启动、新旧线程分组，报告样本数、P50、P95 及失败率，样本不足时列实际值。请求字节按最终序列化内容的 UTF-8 长度计，真实输入、缓存、输出以供应商计量为准，估算与上限分栏。缓存若已含在输入中不可重复相加。日志只放计数、时长与脱敏关联标识。

建议最低效果为 V01、V02 无业务调用、外部 MCP 新连接、无关记忆检索、完整 CLI 和委派，且同条件请求体、常驻工具数和发送前耗时下降。V03、V07 要同时检查发现成功率和完成总耗时。发现失败或总成本上升时仅恢复受影响工具的旧暴露方式，保留已验证的去重。

<a name="inference"></a>

## 2　统一推理选择，打通查询与生成两条新闻路径

**入口**　依次检查 `S/routes/thread-models.ts`、`S/thread-model.ts`、`S/index.ts` 的 `planAgentExecution`、[S/agent-execution.ts](../../../server/agent-execution.ts) 的 `resolveExecutionPlan(agentSelection, intent, deps) → ExecutionPlan` 和 `S/professional-task.ts` 的 `prepareProfessionalTask`。先沿 CLI 原计划 A0 复核配置兼容，保留专业任务的角色、预算、结构及运行快照。

- [ ] 从对话切换默认模型，在新线程和下一次后台任务核对模型及思考强度。另做一次线程临时覆盖，核对默认值未改变。在途任务继续用启动时快照，结束后解除约束。
- [ ] 在业务调用点提供 `ExecutionIntent` 的已知事实。L0 输入齐全、版本已验证且无需模型判断。L1 使用当前 Agent 推理。L2 需要代码或方法改造。L3 需要独立复核或多方分工。复杂程度只影响 CLI 档位。
- [ ] 复核 `shared/agent-cli-config.ts` 与 [UI/components/settings/pages/AiPage.tsx](../../../src/components/settings/pages/AiPage.tsx) 引用的 `UI/components/CliExecutionSettings.tsx`。仅全局设置 → AI 页末的「CLI 能力配置」维护真实模型与思考档位。OpenAI 默认 Codex、Gemini 默认 AGY、Grok 按任务类型且默认 AGY，保留已显式设置的引擎和版本选择。业务代码不固化型号。

| 核心编号 | 优先级 | 具体改动与完成判据 | 验收 |
|---|---|---|---|
| A01 | P0 | 对齐普通对话、定时任务、专业请求的选择来源。`P/professional_quant.py` 只传业务需求及预期快照，兼容数据不再充当独立模型配置 | V04、V05 |
| A02 | P0 | 排查供应商驱动与执行级别耦合。纯新闻分析走 L1 结构化推理，无研究工作区、编程工具或完整 CLI 会话。订阅推理使用轻量进程时单独计量 | V04 |
| A03 | P0 | 复核 `6696885a5` 修复。完成、失败、取消的专业任务均不锁下一轮。当前线程换模型后，旧回执的模型字段保持历史值 | V05 |
| A04 | P0 | 复用 `verifiedWorkflowCapability` 与 `resolveExecutionPlan`。数据缺口、配置、登录或额度问题交回对应业务处理，不自动升级为编程任务 | V07、V11 |
| A05 | P0 | 同一 `response_schema` 用于生成与边界校验。保留 `professionalReceipt`，解析失败保留脱敏失败字段和原任务，不能把半份报告标成功 | V04 |
| A06 | P0 | 驱动保留上游错误类别、原始状态或退出码、脱敏原文片段及请求关联。界面给出真实原因和可操作下一步，禁止回显凭据或完整请求 | V06 |
| A07 | P1 | 跨供应商只传目标、已完成步骤、产物引用、待办和业务限制。复用用户配置的接续策略。仅在确认尚未发出时使用一次启动备用，不重放有副作用的步骤 | V05、V08 |

**新闻状态问答**　`S/index.ts` 现对符合条件的个人回合预先调用 `macroNewsContext(owner)`，内部并发读三项数据。将 [S/quant-role-context.ts](../../../server/quant-role-context.ts) 的取数部分移到实际工具调用时，去掉提示词中的常驻状态段。扩展 `S/drivers/agents-quant-news-signals.ts` 与 `S/routes/quant-news-signal-tool.ts` 中现有 `quant_news_signals_read` 的动作枚举，建议使用 `macro_status`。沿用当前身份映射、账户及市场范围，不能让模型指定所有者。

```json
{"action":"macro_status"}
```

服务端返回 `observed_at`、`latest_report`、`schedule`、`recent_jobs`。复用 `P/news_signal_routes.py` 的 `/news/macro`、`/news/macro-schedule`、`/news/macro-jobs` 三个读取入口。报告不存在、调度已关闭、上游暂不可读分别表达。区分最新已发布报告与正在运行的任务，只问状态不触发生成。保留原 `macro` 动作和受限市场规则。

**新闻生成**　从 `Q/news_worker.py → P/news_schedules.py → P/news_publication.py → P/news_memory_outbox.py` 检查调度、生成、发布和记忆投递。手动生成沿现有业务入口进入同一发布流程。用任务与报告的关联检查数据库摘要、因子、时间窗和 `UI/modules/quant/MacroWorkspace.tsx` 的内容。报告已发布但记忆待投递时只恢复投递，不能重生成报告。

**回归例**　在 `S/agent-execution.test.ts` 现有夹具中核对选择逻辑。随后在真实报告链路查实际执行模式，防止计划正确而驱动仍启动完整 CLI。

```ts
it("uses the selected model for judgment even at complex difficulty", () => {
  const plan = resolveExecutionPlan(gpt, { difficulty: "complex", needsJudgment: true }, fixture())
  expect(plan).toMatchObject({ level: "L1", selection: gpt })
  expect(plan.engine).toBeUndefined()
})
```

```bash
pnpm exec vitest run server/agent-execution.test.ts server/professional-task.test.ts server/routes/thread-models.test.ts server/thread-model.test.ts server/drivers/openai-professional.test.ts server/drivers/antigravity-professional.test.ts
```

**回退**　某通道无法生成合规结构时沿原任务保留其错误和输入版本，恢复该通道的上一个可用适配实现。禁止悄悄改掉用户默认模型、放宽输出约束或把新闻任务升级成完整研发会话。

<a name="recovery"></a>

## 3　一次失败只由一处负责恢复

**入口**　从 [S/drivers/retry.ts](../../../server/drivers/retry.ts) 的 `classifyError`、`mayResendTurn` 到 `S/drivers/openai-chat.ts` 的具体重发分支，再到 `S/index.ts` 的限额接续、`S/routine-recovery.ts` 和 `S/host/chief-notices.ts`。用同一个用户请求关联各次实际外发，区分供应商内部尝试、换路由、工具回合、压缩重发、业务节点接续及用户点击。

| 核心编号 | 优先级 | 具体改动与完成判据 | 验收 |
|---|---|---|---|
| D01 | P0 | 同一上游请求仅一个重试责任方。可控网关与驱动选其一承担退避，其他层透传终态。不可见的外部尝试标未知。所有本地重发分支共享原次数和截止时间 | V06 |
| D02 | P0 | 先取可信错误原因再判 HTTP 状态。明确池不可用、无额度、登录失效、模型不存在、无效参数和用户取消直接结束。暂时限流遵循返回的等待时间 | V06 |
| D03 | P0 | 无协调父节点的普通聊天只返回本轮结果。禁止大总管自动创建补救对话。既有委派失败只回传原父节点 | V06、V08 |
| D04 | P0 | 将 `MEMORY_RETRY_TEXT`、`SERVER_MEMORY_RETRY_TEXT`、`ROOM_RETRY_TEXT` 对应的重试原因、次数及调度指令放入原运行事件。历史加载、搜索、摘要和记忆采集排除内部指令，保留真实用户原文 | V06、V09 |
| D05 | P0 | 按下述 Sub2API 对照法归因。只观察到间歇失败时保留待定位，不能凭一次成功或请求大小宣称已修复 | V04、V06 |
| D06 | P0 | 沿 `UI/components/ChatView.tsx` 的 `regenerate → editMessage` 查服务端还原。按原消息 ID 取正文、附件和上下文边界，保留用户刚切换的模型。明确重试关联原请求，连续点击不并发重放 | V05、V06 |
| D07 | P1 | 保存最近可用结果和失败节点。重启后仅续未完成的步骤。已输出部分内容、已派发工具或外部结果未知时，先核对实际回执 | V08、V11 |

- [ ] 复用 `499d64c24` 已覆盖的错误分类。对相同请求记录驱动尝试数、是否已流出内容、是否派发工具、上游请求标识和父节点。池不可用应当只有一次本地请求、零次自动重发、零个补救对话。
- [ ] 对确属短暂故障且可安全重放的读取，在现有预算内退避。成功回执已存在则直接接续。结果未明且有外部影响时先查询，无法核实时明确告知“结果待核实”，不得重新发送、预订或交易。
- [ ] 取同账户范围、同端点、同模型和相近时间的最小请求与完整请求。用脱敏非写入样本逐次只改变工具集合、历史长度、结构约束、输出上限、流式选项或并发度中的一项。记录各组成功数、失败数、延迟、错误正文摘要及网关关联。仅在可复现差异或上下游同一请求证据吻合时归因，区分协议、容量、账户池和超时。

以下断言放进 `S/drivers/retry.test.ts` 的分类用例中。已有等价覆盖时直接复用，另在实际回合核对外发次数。

```ts
expect(classifyError({ text: "upstream HTTP 503: No healthy Grok OAuth account is currently available" }))
  .toMatchObject({ transient: false, reason: "provider_pool_unavailable" })
expect(classifyError({ text: "HTTP 503: service unavailable" }).transient).toBe(true)
```

```bash
pnpm exec vitest run server/drivers/retry.test.ts server/drivers/openai-chat-stream-retry.test.ts server/host/chief-notices-retry.test.ts server/routine-recovery.test.ts
```

**回退**　若出现重复副作用，先停该路径的自动重放，保留原记录和回执关联。修复单一责任方后只恢复确认为未执行的步骤。不得以多层重试掩盖失败。

<a name="conversation"></a>

## 4　把对话、任务历史和当前结果分清

| 核心编号 | 优先级 | 具体改动与完成判据 | 验收 |
|---|---|---|---|
| E01 | P0 | `S/system-prompt.ts` 让回答先给结论。普通对话移除执行模式、内部自检、模型切换说明和无关注脚。确有失败或需本人决定的事项仍明确告知 | V01、V02 |
| E02 | P0 | 单次格式、输出语言与执行约束随本任务结束。明确长期偏好才进入现有私有资料，单次例外不覆盖默认值 | V02、V09 |
| E03 | P0 | 沿第 2 节的按需读取路径查最新业务数据，明确来源和观察时间。缺项如实说明，避免从旧报告推断下次调度 | V03 |
| E04 | P0 | 已终止的 `professionalTask`、`nativeExecution` 和任务回执只用于历史展示。下轮对话允许引用结果，但不复用旧锁、任务协议和临时提示 | V05 |
| E05 | P0 | 复核 `6124b597e` 中 `deletionTree → treeRefusal → deleteTrees`。显式删除个人主会话时递归处理属于该任务的下级会话，独立分叉、长期双人对话及无关任务保留 | V10 |
| E06 | P1 | 按可信父引用和删除依据只读列出历史孤立项，区分已删除、不可见、迁移和来源不明。仅在明确清理范围内复用原删除入口，无法确定归属的项保留 | V10 |
| E07 | P0 | 服务端时间使用 UTC 并标清秒、毫秒或 ISO 8601，日程保留原规则时区。前端按用户时区显示，跨日、夏令时和下一次触发只换算一次 | V03、V09 |
| E08 | P0 | `UI/components/ChatView.tsx` 根据消息来源和类型展示。内部 JSON、系统提示和恢复指令不进入普通气泡。用户提交的 JSON 或要求查看的原文正常显示 | V04、V06 |
| E09 | P1 | 专业结果优先展示可读结论、数据窗口、证据、报告或附件入口及尚未完成的步骤。详情沿用业务页面，失败不能显示为空白成功 | V04、V11 |

- [ ] 用“这一次只输出 JSON”完成任务，再发普通问候。重载会话、切模型、追问上一份报告，各核对一次。历史可以引用，单次约束不延续。
- [ ] 在 [S/routes/tasks.ts](../../../server/routes/tasks.ts) 和 `S/routes/bulk-delete.ts` 分开复核显式删树与 `scope=closed`。删除前判断整棵树的可删性，运行中节点按原有冲突或取消规则处理。跨 Bot 中途失败时保留已删与剩余标识，只补删有依据的节点。检查 `S/host/thread-deletions.ts`、协调器、列表缓存和附件引用。
- [ ] 使用[隔离夹具](../../verification/README.md) 制造根、子、孙、独立分叉、双人对话及运行中任务。完成后使用可丢弃的自有验收会话复核 UI、API、重启后的可见范围。不得用真实历史批量清理来验证。

```bash
pnpm exec vitest run server/routes/tasks-pin-message.test.ts server/routes/bulk-delete.test.ts server/host/thread-deletions.test.ts src/components/ChatView.conversational.test.ts
```

**回退**　渲染有误时恢复原页面投影。误删风险出现时停用新增清理路径并保存范围清单，按原备份机制在隔离副本核查恢复。代码回退无法自动恢复已删除的数据。

<a name="personal"></a>

## 5　生活助手先修正事实，再学习习惯

**第一个可交付结果**　用户说“本周的报表已经交了，下周照常提醒”。系统定位本周这一项，停止排队中的本周提醒，在另一会话里能答出已交，下周按原规则继续。若同时有两份同名报表且上下文无法唯一定位，只问一次具体是哪份。

| 核心编号 | 优先级 | 具体改动与完成判据 | 验收 |
|---|---|---|---|
| G04 | P0 | 在原业务写入处应用明确更正。旧事实标为已取代或撤销，失效引用不再进入当前提示。同步失败可补投，旧索引不得覆盖已更正的事实 | V09 |
| G01 | P1 | `S/memory-capture.ts` 只提取明确偏好、纠正、可复用方法或有证据的结论。寒暄、临时指令、重复回执、内部重试和无来源推测不进入长期记忆 | V01、V09 |
| G02 | P1 | 在 `S/memory-upkeep.ts`、`S/shared-memory.ts`、`P/quant_memory.py` 的现有分层中落实下表的用途、有效时间、替代关系及退出方式 | V09、V11 |
| G03 | P1 | 以已验证结果、具体失败或本人纠正为提炼触发点。保存适用条件、做法、结果、限制、反例和来源，关联下一次使用或拒绝 | V08、V09 |
| G07 | P1 | 沿 `S/routes/tasks.ts` 的分享范围与 `S/index.ts` 的知识发布判断传递必要事实。跨 Agent 共享脱敏方法和已获授权的项目结论，个人原文和账户资料留在原范围 | V08、V09 |

### 事项如何落地

- [ ] **评估·L01**　看板项沿 `S/board/state.ts` 的 `applyMove` 更新原 `threadId`。日程沿 `S/routines.ts`、`S/routine-occurrences.ts` 与 `S/routine-ledger.ts` 定位 `routineId + scheduledFor`，保留现有触发类型。只更新实际拥有这件事的对象，不强制每条对话创建看板卡片。
- [ ] **评估·L02**　对当前发生项完成、取消整个周期、重新打开分别处理。排队通知带原项和发生时间，发送前读取最新状态，取消过期投递。日程补跑、重启和重复触发复用已有发生记录。无需变化时静默，不为轮询唤醒模型。
- [ ] **评估·L03**　在 `S/index.ts` 复核 `shareKnowledge`、大总管和专业任务的分支。私人偏好归已有个人资料，项目方法经脱敏后按已有共享范围供人选用。新线程、另一获授权 Agent 和无关 Agent 分别查一次，最后一方不得读到私有内容。
- [ ] **评估·L04**　明确纠正走就地修订。`MIN_ENTRIES_FOR_CONTRADICTIONS` 仅控制后台批量整理。只放两条冲突偏好做验证，新记录生效后立即开启另一线程，旧值仅保留在历史时点。
- [ ] **评估·L05**　复用 `S/automation-reports.ts` 与现有 Today、收件箱，区分已起草、已交付、外部已确认和需要本人决定。按应办事项核对漏办、误提醒、重复触发和追问。无回执的外部动作不得报成功。

| 用户表达 | 更新对象 | 预期可见结果 |
|---|---|---|
| “今天做完了” | 唯一匹配的本次事项 | 已排队的本次提醒失效，其他日期不变 |
| “以后都不用提醒这件事” | 对应周期规则及其未发通知 | 停止该周期，保留历史完成记录 |
| “刚才说错了，重新打开” | 上次更正所指的事项 | 恢复应办状态，不重复补发已送达消息 |
| “这次发英文，以后还是中文” | 当前任务和持久偏好分开存放 | 当前交付用英文，新任务沿用中文 |

### 四层记忆怎样改变下一次行为

| 层次 | 生活与协作 | 市场与交易 | 降级、替代或退出 |
|---|---|---|---|
| 短期 | 当前目标、附件、单次例外 | 截至决策时刻的行情、持仓和候选 | 任务结束或快照失效即退出当前上下文 |
| 中期 | 近期纠正、失败案例、待验证做法 | 市场观察、回放结果、待检验假设 | 到期、被纠正、范围不匹配就不再作为当前依据 |
| 长期 | 明确长期偏好可直接生效。可复用方法须有后续结果 | 对应版本、成本和独立样本均可查的结论 | 新反证出现时停止默认采用，保留历史版本 |
| 远期 | 可追溯的习惯变化与经验沿革，需要时调取 | 不重叠的独立窗口及其来源，保留失败期 | 合并重复来源，保留原证据和撤销状态，不能自动提升资金权限 |

```bash
pnpm exec vitest run server/board/state.test.ts server/routine-occurrences.test.ts server/routine-catch-up.test.ts server/memory-upkeep.test.ts server/memory-upkeep-writes.test.ts
```

**验收与回退**　跨线程更正后模拟到点、停机再启动、同标题下一期与撤销更正。对已送达的提醒只能如实记录，不能承诺撤回。若错误共享或陈旧召回，先撤销有问题的共享记录或版本，保留已确认的原事项状态。未配置日程的环境只说明缺少样本。

<a name="collaboration"></a>

## 6　让协作交付可用，让失败能改进下一次执行

**入口**　`S/coordinator.ts` 的 `createCoordinator` 管委派，`S/runtime/runtime.ts` 推进执行，`S/host/handoff-files.ts` 负责附件，`UI/lib/team-canvas.ts` 和 `UI/components/TeamCanvas.tsx` 展示关系。技能仍使用 `S/skill-review.ts`、`S/skill-burger/store.ts` 与 `S/skill-burger/history.ts`。不引入另一套 Blueprint 运行时。

| 核心编号 | 优先级 | 具体改动与完成判据 | 验收 |
|---|---|---|---|
| F01 | P1 | 主 Agent 从目标提取交付物、检查方式和必要步骤。单人可完成时直接执行，分工任务沿现有 `coordinate_bots` 派发 | V08 |
| F02 | P1 | 复用既有父子引用及看板 `needs`。无依赖节点可并行，汇总等待必需前置结果，拒绝自依赖、循环与重复派发 | V08 |
| F03 | P1 | TeamCanvas 从真实分配事件绘制父子和依赖边，能点回具体会话或可见产物。重连按已有状态重建，不凭模型文案生成进度 | V08 |
| F04 | P1 | 用节点事件显示排队、运行、等待、失败、取消、完成及接续。区分计划模型和实际模型，未开始的节点不显示为运行中 | V05、V08 |
| F05 | P1 | 复用原节点、任务目录和已验收的前置产物。失败仅重试本节点，输入版本变化时只重算受影响的下游 | V08 |
| F06 | P1 | 回传结果、附件与失败原因。主 Agent 打开要求的产物，指出实际内容和缺件。缺图只补图，咨询答复无需虚构文件 | V08 |
| F07 | P1 | 将成功流程中的可变输入参数化，保留依赖、适用范围、输出验证和失败样本。下一次有同类需求时先查已验证版本 | V08、V09 |
| G05 | P1 | 沿 `saveWorkflowSkill` 注册有实际复用价值的方法。相同方法优先修订已有条目，默认在原范围可用。一次运行不能直接成为全局技能 | V09 |
| G06 | P1 | 失败进入原技能复审，确认代码或方法缺陷后用 `replaceWorkflowSkill` 更新对应版本。版本已变化则重读。缺数据或服务不可用不触发改写 | V09、V11 |

- [ ] **评估·C01**　在 `S/host/handoff-files.test.ts` 复现多图问题。`pictures.push("", tag("image"))` 生成的空行被 `note` 的 `filter(Boolean)` 删除，影响 `S/turn-images.ts` 对独立图片标签的识别。保留中间空行，只决定是否附加末尾回执。原数量和字节上限不动。基线失败定位在 [handoff-files.test.ts 的多图断言](../../../server/host/handoff-files.test.ts#L263)，复现结果见[原清单第十二节](../../CORE_ARCHITECTURE_REMEDIATION_PLAN.md)。

```ts
const header = fromNoteWith(botWho(peerName(batch.from.name)), what, AUTHORITY.info, say)
return [header, ...lines, ...(receipt ? [receipt] : [])].join("\n")
```

- [ ] **评估·C02**　复现单节点超时、服务重启和外部结果不明。分别验证按原节点续做、复用成功产物、核对回执后再决定。取消的节点不得因重启而重开。
- [ ] **评估·C03**　把咨询答复、工作交付、外部动作分开验收。附件测试覆盖单图、七张中按现有限额取五张、五个不同路径、正向交接、反向回传与重连。父节点必须能从每份所需产物读出具体内容。单独保留用户接受、纠正或未评价。
- [ ] **评估·C04**　从有证据的无人值守失败提取脱敏输入、预期结果和故障条件。在原技能范围复现，修订候选后同时检查原失败与旧成功案例。保留旧可用版本直至下一次独立任务证明修订有效。
- [ ] **评估·C05**　用运行历史关联技能名、版本、输入范围、结果、耗时和用量。只有确定性且已验证的版本允许 L0 直接复用。与研究已有的 `P/research_workflow_inputs.py` 对齐，避免重复写相同脚本。
- [ ] **评估·C06**　同类目标比较 L0、L1 与确实需要的 L2/L3 历史记录。计入重试、等待和人工返工。无报价或用量时标未知，避免为对比而强制启动更多会话。

```bash
pnpm exec vitest run server/host/handoff-files.test.ts server/turn-images.test.ts server/coordinator.test.ts src/lib/team-canvas-handoffs.test.ts
pnpm exec vitest run server/skill-review.test.ts server/agent-execution.test.ts
```

**业务演练**　交给主助手一份要求“对照两份资料，交付差异表与检查结论”的任务。让两个独立节点核对各自资料，汇总依赖两者，复核只读最终产物。只让一份资料暂时不可读，恢复后应仅重做该节点及受影响的汇总。旧成果仍可读，当前任务只交付一次。若新技能造成回归，恢复原版本及可见范围，保留失败样本并停止自动选用坏版本。

<a name="research"></a>

## 7　让每次市场判断都能得到可验证的反馈

**关联核心清单**　A04、B05、C07、E03、G02–G04、H02、H04–H06，集中用 V09、V11 验收。本节只改已有研究、记忆、候选与复盘链路中的实际断点。先修复数据和证据归属，再判断模型分工是否需要改变。

**为什么先做这些**　2026-12-13 23:40 至 12-14 23:40（Asia/Singapore）的历史评估中，选定的 385 轮等待可追到 3,080 个候选判断，其中 2,515 个缺必要因子，565 个条件不满足。另有 172 次专业复盘的相邻观察窗口平均重叠约 99.79%。这些数字是当时选定样本的诊断线索，不能用来推算当前故障率、可节省费用或投资收益。开工后先在同口径数据上重取基线。

### 7.1　把记忆开关、读取和写入对齐

- [ ] **评估·M01**　从 `UI/modules/quant/TradingWorkspaces.tsx` 和 `UI/modules/quant/QuantAgentHall.tsx` 跟到 [P/trading_trader_settings.py](../../../engines/alpha-x/backend/services/trading_trader_settings.py) 的 `save_role`、`P/quant_memory.py` 的 `_permission` 和 `S/routes/quant-memory-tool.ts`。现有保存规则拒绝分析角色读写和决策角色写入，运行时又存在分析召回。让角色配置的返回值同时表达可用范围、用户选择和实际生效原因，两个界面据此展示。读可用经验、写候选与写决策依据分开处理，保留用户明确关闭和不同引擎的支持范围。
- [ ] **评估·M02**　沿 `P/trading_plans/role_memory.py` 的 `recall_role_memory(owner, account, role, symbol, source, versions, *, as_of, limit=3, fingerprint=None)` 复用现有召回。把无版本也适用的市场观察与严格匹配版本的策略证据分开取，补传当时可取得的 `fingerprint`。先按范围、用途和时间过滤，再在原预算内排序，包含相关反证。无权限、无数据、检索故障分别返回。
- [ ] **评估·M03**　`SUPPORTED` 只表示对应验证给出支持。复用 `research_memory_layer` 展示证据来源、样本外标志、是否独立、是否参与筛选、适用范围与可用时间。训练结果、参数筛选和重复回放留在中期。
- [ ] **评估·M04**　`P/trading_plans/decision_contract.py`、`P/trading_engines/live_cycle.py` 及 `P/trading_plans/delegated_cognition.py` 共用原决策事件。包含 WAIT 在内均可记录“看到、引用、采用、拒绝”，带记忆版本、影响的判断、反例与复核时点。保留原 `memory_refs` 供旧记录读取，无法关联的历史引用标未知。
- [ ] **评估·M05**　用 `research_memory_layers` 与既有撤销、到期和投递机制，演练中期 → 独立验证 → 长期 → 新反证 → 停止默认采用。远期汇总按来源去重、窗口不重叠。历史查询还原当时可见内容，当前查询排除撤销与过期条目。长期条目为零也可以是正确结果。

**先用两个市场跑通配置**　每个市场各选一个具备研究条件的隔离账户。在原界面保存，刷新后再查实际请求和写入记录。对现有账户保留已选值，无法区分是历史禁用还是本人关闭时保持原值。新增候选写入不附带任何交易授权。

| 条件 | 分析与决策可以做什么 | 观察结果 |
|---|---|---|
| 记忆关闭或角色停用 | 按原有效设置跳过对应读写 | 界面、保存结果、运行时均说明已关闭，不触发重复提示 |
| 可读、不可写 | 读取范围和时点允许的记录 | 可追溯召回来源，无新增经验条目 |
| 分析可写 | 写本市场观察、假设、反证和失效条件 | 写入中期候选，不产生策略审批或交易动作 |
| 决策可写 | 记录采用与拒绝依据，包含等待决定 | 原决策可查到记忆版本，不能把自行引用当成独立验证 |
| 切换账户或市场 | 按新范围重取配置与候选 | 不复用原账户私有缓存，未被支持的能力显示真实原因 |

**最小数据改动**　优先用已有事件载荷和证据引用。下面是拟放入原决策载荷的一条示例，使用虚构标识。新信息不塞进只允许交易意图的字段，旧载荷无此段时按“未记录”读取。

```json
{
  "memory_usage": [{
    "memory_id": "example-observation",
    "content_hash": "example-revision",
    "use": "rejected",
    "affected": "是否需要补充研究",
    "reason": "当前时段与原观察所处行情不匹配",
    "counter_evidence": ["example-market-snapshot"],
    "review_after": "2026-12-18T00:00:00Z"
  }]
}
```

**数据边界**　每条可用证据保留账户范围、市场类型、场所、标的或合约、周期、单位、事件时间、抓取时间、可用时间和来源版本。先判断 `available_at ≤ as_of`，研究训练数据再受 `training_cutoff` 限制。缺时间依据的历史记录标未知。GBrain 用于召回和排序，最终资格由原业务证据决定。相似观察只能提示检查，不能将未准入策略变成合格候选。

### 7.2　区分缺数据、正常等待与风险拒绝

- [ ] **评估·D01**　核对 `Q/market_worker.py`、`Q/factor_worker.py` 的实际归属，沿 `P/canonical_market/repository.py → P/factor_materialization.py:calculate_latest → P/factor_snapshot.py` 查缺口。历史样本最后连续四小时段只有 7 根，低于当时入口的 20 根要求。复核原始分钟完整性、闭合、各因子预热及持仓量依赖，按原场所和产品补采、仅重算受影响区间。保留实际回填时间，禁止用未来补值改写过去的决策证据。
- [ ] **评估·D02**　沿 `P/entry_candidate_service.py:build_entry_pool`、`P/strategy_match_preview.py` 和原周期事件保留 `pool_hash`、`ready_ids`、`eligibility_reasons`、`readiness_reasons`、因子时间与缺项。按候选计数再汇总到周期，同一周期可包含多类原因，不强行归入单类。
- [ ] **评估·D04**　`P/quant_memory.py:publish_outcome_memory` 现要求策略版本。保留原策略绩效路径的版本约束。对无版本的 `NO_SELECTION` 在原观察与研究输入中保存结论、限制、反证、来源及下次复核条件。优先复用已有市场观察类型和载荷，无法承载时只扩原记录类型及其读写约束。禁止套用其他策略 ID。
- [ ] **评估·D05**　将 `P/native_reflection.py:run_reflection_once` 内的确定性分流放在专业模型调用前。先保留每个原事件，再按账户、场所、标的、周期、方向、候选版本、原因及证据变化归并。相邻重复事件关联代表复盘，保留次数与首末时间。风险变化、明显行情变化、新反例、独立窗口或新研究问题必须重新判断。
- [ ] **评估·D06**　将成交、部分成交、执行失败、未决、普通等待、风控拒绝、反事实观察分开。用原决策、执行回执、费用、滑点、资金费和结算关联已实现结果。未知成本不能填零。无成交观察只用于检验判断与机会成本，不记真实盈亏。

| 原始证据 | 下一步自动动作 | 结束条件 |
|---|---|---|
| 数据缺失或迟到 | 同一场所、产品、周期和缺口归并给原采集或因子流程 | 能说明当时可见性、缺口是否补齐和受影响的输入。未补齐不放行 |
| 数据完整但条件不满足 | 记录等待原因及观察窗口 | 到期计算后续走势，未形成新问题时无需再调用专业模型 |
| 准入失效或风险拒绝 | 保留原风险原因及生效版本，交原复核路径 | 只有现有准入或风控流程可改变结果，模型不能自行放宽阈值 |
| 同一问题出现新反例 | 关联旧结论并生成一次研究输入 | 返回支持、不支持、样本不足或执行故障及后续安排 |

### 7.3　验证复盘提出的研究问题

- [ ] **评估·R01**　在 `P/native_reflection.py` 将 `proposed_research` 与来源事件绑定。用范围、可检验问题、候选定义、数据截止点、成本模型和证据版本去重。复用 `P/review_followup.py` 已有后续任务能力及 `P/research_jobs.py` 研究入口，区分审批后续和复盘来源。`Q/research_worker.py` 负责原有派发。无新证据、预算不足或来源任务未启用时记录原因，不重开相同任务。
- [ ] **评估·R02**　沿 `P/research_workflow_inputs.py`、`P/research_python_workflow.py`、`P/research_candidates.py` 保留最后成功产物、原始数据版本和已消耗预算。输入不足先修数据，代码失败才修订代码，方法无效保留负结果。故障恢复不重置总预算。
- [ ] **评估·R03**　在 `P/validation_exposure.py` 和 `P/strategy_review.py` 固定定义、指标、样本边界、成本与选择历史。独立留出用现有 `dispatch_reserved_holdouts`。未来证据未成熟时给出下一可验证时点，已参与选择的窗口不能再证明独立性。复用 `P/research_math.py` 在完整曲线上计算，再为展示降采样。
- [ ] **评估·R04**　同一研究方法分别在数字货币与美股代币复核。共享数学、来源验证、结果解释与失败恢复。休市、交易日历、公司行为、合约规格、成本、资金和结算沿各自实现。跨市场只传待检验方法，不继承资格或效果。

### 7.4　先比较三种分工，再决定是否调整默认决策流程

**评估·D03**　保持现有执行路径。建议优先检验 B 是否能减少重复分析，并同时保留 A 和 C 作为对照。只在已有研究回放中比较，不增加前端模式或常驻并行交易引擎。

| 方案 | 谁做什么 | 要验证的风险 |
|---|---|---|
| A　现有分工 | 程序生成合格池，分析选择策略，决策针对选定策略判断行动或等待 | 分析过早锁定单个策略，后续决策缺少比较依据 |
| B　可复用的市场分析 | 分析输出有时间、适用范围和失效条件的市场判断。程序筛选，决策比较全部合格候选并允许等待 | 判断过期、交易场所错配或决策输入膨胀 |
| C　按需分析 | 确定性条件清晰时直接使用已有事实。重要变化、矛盾或证据不足时才请求分析 | 关键反例漏检、分析触发过晚 |

固定同一时点、候选集合、风险版本、模型与预算。分别抽取无候选、有合格候选、已有持仓、数据异常和风险拒绝的窗口，历史全等待样本不能检验选优能力。沿 `validate_selection` 确认比较范围，已有持仓按原策略论点管理。用未参与选择的后续窗口比较错误候选率、等待质量、风险事件遗漏、扣成本后的结果、回撤、耗时及模型用量。任一方案越过候选或风险边界即淘汰。没有可靠改善就保留 A。

**可直接执行的边界检查**　在 Home 后端可用的 Python 环境中运行。下例只构造内存数据，验证合格集合和中期证据语义，不能替代 V11。

```bash
(
  set -e
  cd engines/alpha-x/backend || exit 1
  PYTHON=/opt/openmausbot/engines/alpha-x/backend/.venv/bin/python
  "$PYTHON" -B -m unittest discover -s tests -p 'test_research_memory_layers.py' -v
  "$PYTHON" -B -m unittest discover -s tests -p 'test_native_research_continuation.py' -v
  "$PYTHON" -B - <<'PY'
from services.entry_candidate_service import validate_selection
from services.quant_memory import research_memory_layer

pool = {"ready_ids": ["a", "b"], "pool_hash": "example"}
wait = {"compared_strategy_version_ids": ["a", "b"], "selected_strategy_version_id": None}
assert validate_selection(pool, wait)["status"] == "COMPLETE"
try:
    validate_selection(pool, dict(wait, selected_strategy_version_id="outside"))
except ValueError as exc:
    assert str(exc) == "POOL_SELECTION_OUTSIDE_ELIGIBLE_SCOPE"
else:
    raise AssertionError("ineligible strategy was selected")
assert research_memory_layer({"verification_status": "SUPPORTED"}) == "MEDIUM_TERM"
PY
)
```

**用一条完整路径验收自主学习**　选择一条数据完整、条件未满足且有研究价值的等待事件。用 `pool_hash` 找到当时的候选和反证，等观察窗口成熟后记录一次无成交的市场观察。同一证据被重复调度时应命中已有问题。冻结假设后交给原研究流程验证。若后续独立证据否定假设，下一次同类任务应读到反例并说明拒绝依据。若证据支持，只更新适用范围内的结论。最后检查原决策、策略准入和账户配置未被改写。该路径能在没有真实下单的情况下检验学习与纠错，真实成交效果另验。

**回退**　出现未来数据、跨账户引用、重复实验、漏掉风险变化或历史结果被改写时，停止该新增召回或派发分支，恢复原候选与决策路径。保留证据、撤销无效结论、按原任务核对未完工作。保持持仓管理、对账与风险退出可用。

<a name="ownership"></a>

## 8　清除重复路径与不适用的权限限制

**先分清卡点**　保存设置被拒、角色实际未启用、账户范围不符、数据没有到达、研究证据不足以及资金风险限制的处理方式各不相同。界面直接显示负责该判断的模块给出的原因。可以自行补数据、修订或恢复的事项在原授权范围内完成。用户只需处理无法推断的意图、未授权的外部影响和真实外部阻塞。

| 核心编号 | 优先级 | 具体改动与完成判据 | 验收 |
|---|---|---|---|
| H01 | P0 | 从 `S/professional-task.ts` 的历史绑定兼容、`S/index.ts` 的旧分派分支及 `Q/` 中迁移入口追踪读写者。无活动调用且历史记录可读后移除旧写入和重复执行，必要历史解码保留 | V05、V12 |
| H02 | P0 | 按业务键确认每个调度的唯一归属，区分触发者、消费者和回执写入者。复用现有租约、任务去重与事务。先确认唯一归属，按原租约交接，验证不重不漏后移除冗余入口 | V03、V11、V12 |
| H03 | P0 | 内置工具只在原目录定义，MCP 沿原目录发现，技能只在原库保存版本。清除同一工具的二次定义、重复页面和手工同步列表，保留协议别名兼容 | V07、V09 |
| H04 | P0 | 对同一业务不变量明确责任处。删除重复请求重建、重复全量回测、与有效配置冲突的硬编码。保留输入边界、事务和实际执行前必要的时效检查 | V05、V11 |
| H05 | P0 | 沿原配置读取有效授权。移除对同一私有读取、写观察、已授权研究的重复询问。外发和真实资金继续按原范围处理，不增设逐笔人工审批 | V07、V09、V11 |
| H06 | P1 | 对照 `P/trading_plans/equity_cycle.py` 与 `P/trading_engines/live_cycle.py`，只共享相同的证据、回测数学、记忆生命周期与展示。保留各市场专有日历、成本及执行约束 | V11 |

- [ ] **评估·O01**　先从最近一条业务记录反查写入服务、构建版本、业务键、处理窗口、时间与回执。对照 `Q/market_worker.py`、`Q/factor_worker.py`、`Q/news_worker.py`、`Q/research_worker.py`、`Q/memory_worker.py` 及仍在运行的旧来源。进程名、文件存在、心跳缺失都不能单独证明谁在写。接管时核对跨调度边界的一次完整处理，无重复、无漏项，保留原游标和未完成任务。
- [ ] **评估·O02**　用下表逐类跑通入口、保存、重新打开、运行时与回执。删掉同一动作中互相矛盾的限制。保留对用户主动关闭、会话范围、账户归属及独立证据的判断。

| 动作 | 谁决定 | 默认如何处理 | 什么情况需要本人 |
|---|---|---|---|
| 查私有事项、已授权业务状态 | 原会话与业务读取入口 | 直接按需查，给出来源和时间 | 无法确认所指对象或缺现有访问条件 |
| 更正个人事实、记一次市场观察 | 原事项、私有记忆、账户角色设置 | 原处修订或记候选，不重复申请 | 范围有歧义或要扩大分享范围 |
| 复盘、回测、技能修订 | 原预算、调度与版本记录 | 自动去重、验证、保留反例，失败时恢复 | 超出原授权和资源范围且无法自行处理 |
| 结论晋级或失效 | 原独立验证与撤销逻辑 | 证据成熟后生效，反证出现后暂停采用 | 证据不足时自动等待，不要人批准一条“规律” |
| 外部发信、发布或支付 | 原有外部操作权限和回执 | 在已授权范围执行一次，结果不明先查回执 | 新的外发对象、承诺或资金范围未经授权 |
| 真实交易 | 现有账户开关、准入、风控、订单与对账 | 已配置范围内按既有机制运行。验收不下单 | 账户授权范围改变需本人决定，学习流程不得自行开通 |

**回退**　按业务键停止重复来源，核对在途任务和游标后再恢复原有单一写入者。新旧版本共存时先兼容读取，再切换写入，最后删除无人使用的分支。不得同时启动两个调度器抢跑以求恢复。

<a name="evidence"></a>

## 9　怎样证明助手正在变得更好

**评估·O03**　复用 `S/perf/turn-timings.ts`、`S/usage-trace/recorder.ts`、日程回执、协作历史、研究记录和归因分析。每次比较固定任务类型、输入范围、版本和时间窗，同时覆盖成功、失败、未采用和反例。只在有意义的变化、异常或必须本人决定时通知。

| 问题 | 计算口径 | 判定和处理 |
|---|---|---|
| 生活助手减少打扰了吗 | 完成后误提醒数、漏办数、每件事人工追问次数。分别列应提醒数和实际到达数 | 明确完成后再次误提醒或应办事项丢失均查原事项与队列。静默不能靠漏发换取 |
| 简单对话更快了吗 | 请求字节、直列定义数、外部连接数、首字及总时长，按模型与冷热条件分组 | 比较同类正确回答。缩短首字但明显降低办成率时检查是否错误隐藏能力 |
| 自动恢复真的办完了吗 | 可安全重试的失败中，无人介入且最终交付可用的比例。另列重复外部动作和取消后重启次数 | 重复外部动作必须为零。无法核实结果的任务单列 |
| 记忆改变了判断吗 | 取到、引用、采用、拒绝分别计数。对相同快照做有无记忆的配对回放，核对后续独立结果 | 引用率不能代表质量。过期误用或反证漏检时停用相关版本 |
| 技能值得保留吗 | 按版本统计独立复用次数、交付合格率、返工、用量及完成时间 | 同样质量下更省，或同样资源下结果更好才保留新默认。未评价项单列 |
| 研究是否真有进步 | 可检验问题数、独立验证数、反例数、无效重复次数、成本后结果和回撤 | 区分样本不足、假设被否定和系统故障。无独立证据不宣称盈利能力提升 |

### V01–V12 真实业务验收脚本

按当前用户已授权的范围验收。复用同一次真实运行覆盖多个编号，必要的破坏性边界只在隔离数据中验证。每条保留实际操作、预期与观察到的差异、脱敏证据位置。没有发生过的外部事件或未来窗口保留未验证状态。

| 场景 | 操作与输入 | 应看到的结果及证据 |
|---|---|---|
| V01 | 在可读业务数据的主助手新会话发送 `hi`，再对比已有长会话 | 直接自然回复，无外部业务调用。核对最终请求字节、工具数、首字和上下文组成 |
| V02 | 问“解释复利并举一个例子”，之后改问另一个常识问题 | 两轮均无多余 MCP 连接、个人记忆查询、完整 CLI 或委派。单次格式限制不延续 |
| V03 | 问“最新一份宏观报告是什么时候生成的，下次何时运行”，切换页面时区复核 | 工具读到最新已发布报告、当前任务与实际调度。时间换算一致，查询未创建生成任务 |
| V04 | 在原宏观情报入口生成一次报告或跟踪已授权的最近一次调度 | 对齐任务、选用模型、结构校验、落库、摘要、因子、页面及记忆回执。刷新后仍可读，投递失败单列 |
| V05 | 同线程执行专业任务，结束后切换可用模型继续追问，再试临时覆盖和下一次后台执行 | 登记可用通道间实际走过的组合。旧任务快照不变，新默认生效，临时选择不外溢。另核对确需 CLI 的独立接续 |
| V06 | 取一个真实 503 的脱敏关联记录追踪到聊天界面。上游恢复后对无副作用的原请求点一次重试 | 原因可读、次数可数、无内部聊天污染。原文和附件未丢。没有真实复现时，隔离分类检查不能代替故障归因 |
| V07 | 指定一份已有项目材料，要求助手用已授权工具提取表格，再换超出可见范围的材料 | 合法目标通过轻量目录定位，只拉所需定义和服务。不可见的目标不返回内容，也不能扩大授权 |
| V08 | 执行第 6 节双资料任务，包含多图和单节点恢复 | TeamCanvas、实际节点、模型、读取证据、父任务产物一致。成功兄弟节点未重跑 |
| V09 | 执行第 5 节报表更正，在新线程与下一期查看。再让后续独立任务使用一次已修订技能 | 本期静默、下期正常。看到来源、版本、采用或拒绝以及撤销后的行为。非授权 Agent 看不到原文 |
| V10 | 显式删除可丢弃的个人任务树，再检查仅清理已关闭会话、历史孤立项、运行中任务及独立分叉 | 目标树删除完整，其他会话与共享附件未被误删。服务重启后状态一致，孤立项有归属依据才处理 |
| V11 | 从真实复盘问题出发，沿既有研究、数据冻结、回测、独立验证、策略审批、复盘和下次召回追踪 | 正反例均能回到来源。分市场标注数据与成本、拒绝理由及缺失环节。审批通过不会自动开通交易。未成交样本不能计入实盘结果 |
| V12 | 代码交付后，在已有部署授权下核对目标提交、GitHub 分支、构建产物、服务和实际业务写入者 | 前端、Node 服务、Python API 与相关 Worker 均能对应到同一预期版本或可追溯产物。至少复查一条用户可见结果和一次后台处理 |

<a name="delivery"></a>

## 10　交付、回退与记录

- [ ] 变更前在 Home 记录当前提交、原有配置来源、已处理到的业务位置和可恢复版本。先读历史兼容要求。涉及存储时优先复用现有字段及载荷，确需扩展时使用旧版可读的增量结构，不重置历史记录。
- [ ] 变更后只运行相关章节的检查。TypeScript 与界面改动按仓库脚本构建，核查实际页面和业务回执。审阅差异中删除了什么、复用了什么，以及是否改到了不相关的配置或数据。
- [ ] 在[核心清单](../../CORE_ARCHITECTURE_REMEDIATION_PLAN.md)原编号旁记录代码版本、观察时间、场景、结果、脱敏证据和未验证原因。复用证据只引用一次。实现已合并、业务已验证、版本已部署分别记录。不要将用户原文、账户、凭据、请求体或交易明细提交到 GitHub。
- [ ] 仅暂存审阅过的路径。按已有源码发布授权提交并推送，确认远端分支实际包含目标提交。部署按已有流程及授权执行，不凭仓库一致就宣布 V12 完成。

```bash
git diff --check
git diff --stat
git diff --cached --check
git diff --cached --name-status
# 修改 TypeScript 或前端后使用仓库现有构建命令
pnpm build
# 在获准发布的提交完成推送后执行
git fetch origin main
git rev-parse HEAD origin/main
git ls-remote origin refs/heads/main
git merge-base --is-ancestor HEAD origin/main
```

**部署核对方式**　从授权发布记录取目标提交与构建产物摘要，逐一核对运行中服务使用的产物或镜像摘要、进程启动时间、最近一次业务回执。若部署目录没有 Git 元数据，以构建清单中的提交到产物映射为准。前端同时核对浏览器实际加载的资源版本。分支在交付后前移时验证目标提交在其历史中，明确写出部署版本与当前分支是否一致。没有可追溯的构建来源时保留 V12 未验证。

**停止与恢复顺序**　出现重复外发、误删、跨范围读取、风险事件遗漏、未来数据泄漏或重复业务写入时，先停有问题的新增动作，再核对原始回执、恢复上一个可用的配置或产物。核准未完成业务范围后从原断点继续。已发生的外部动作不得靠重复执行抵消。回退后复跑受影响的 V 场景并更新原记录。

**最终完成标准**　用户能在同一助手上连续完成问答、查询、委派、纠正和研究。失败有原因，已完成的工作不被重复执行，后续任务能证明哪些经验改变了结果。没有证据的能力、未发生的真实成交和未完成的正式部署均保持原状态。
