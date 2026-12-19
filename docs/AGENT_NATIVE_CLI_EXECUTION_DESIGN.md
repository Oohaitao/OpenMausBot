# OpenMausBot Agent 原生 CLI 执行与持续能力进化开发设计 V1.2

- 状态：IN_PROGRESS（A0 已启动；下表逐任务标明实际进度）
- 范围：OpenMausBot 全体 Agent；首个业务落地为量化研究智能体与大总管，随后扩展至审批、分析、决策、复盘、新闻等角色。
- 仓库：Oohaitao/OpenMausBot，main；设计基准 b4d0226e3（V1.1）。
- 共同约束：根目录 [AGENTS.md 的 P0 项目开发铁律](../AGENTS.md)（每次任务开始前必读，覆盖本台账冲突的研发、测试及交付条款）、docs/US_EQUITY_TOKEN_DEVELOPMENT_PLAN.md §0 V1.7、docs/design/AGENT_ROBOT_INTERACTION_STANDARD.md。
- 本文是 CLI-01～CLI-38 的唯一任务状态台账；原交易计划只登记链接、跨计划依赖与实际交付记录，避免双份任务状态。后续开发者先 fetch origin main，读取本设计及现有代码，再集中实施。
- 按根目录开发铁律，在已有授权范围内直接完成环境整改、必要验证、部署和真实业务联调；本设计不授权新增生产交易权限或提交真实订单。文中新增契约、工具名称、配置值均为拟实施设计，不代表当前系统已具备这些能力。

## 0. V1.2 用户确认的 P0 强制准则（覆盖旧版冲突内容）

1. Agent 自身模型与思考强度的唯一用户配置入口是现有 Agent 对话窗口。正常模型选择即更新该 Agent 持久默认配置，后台自动任务、专业任务和自主研究读取同一配置；只有明确的临时会话覆盖不改变默认值。不得在业务后端独立绑定模型。
2. CLI 执行资源统一放在 OpenMausBot 全局设置 → AI 页面的最底部，新增唯一配置区块「CLI 能力配置」（不是量化交易 → 系统设置，也不新增设置侧栏菜单）。Codex 与 AGY 全部实际可用模型均可选择；思考强度随所选模型动态加载，普通/中等/复杂仅是任务难度分类，不是模型数量或思考档位限制。
3. 先判断能力复用与 L0～L3，再按 Agent 当前模型供应商选 CLI，最后根据任务难度和全局设置 → AI → CLI 能力配置选 CLI 执行模型与思考强度。Agent 自身推理与 CLI 子任务执行必须明确区分。
4. OpenAI 默认 Codex，Gemini 默认 AGY，Grok 按任务类型路由且默认 AGY。角色不决定固定模型或 CLI，用户改变 Agent 模型后，后续任务亲和路由随之改变。
5. 禁止业务代码硬编码模型 ID、固定模型白名单、固定思考档位、单一 CLI 版本或两市场重复配置。CLI 更新后复用动态目录及协议能力发现；不支持的能力真实报告，不静默改用未选择模型。
6. 配置保存后新任务即时生效，不要求重新编译、部署或重启。已运行任务保留启动快照；需要故障接续或升级时保留工作成果并记录实际变更。
7. 能力复用优先，禁止每次研究都重新生成脚本或启动完整 CLI。坚持 KISS、DRY、YAGNI；复用已有配置、Skills、Agent 会话、驱动、记忆、回测及任务管理。

本版为设计重新整理，尚未实现或修改正式模型配置。用户确认的规则优先于以下任何示例、旧任务分工或历史绑定；例示模型不是产品白名单。

## 1. 建设目标与非目标

核心关系：Agent 是持续存在的身份、职责与记忆；模型负责推理；Codex CLI、Antigravity CLI（AGY）是具备工具使用、编程和任务执行能力的运行引擎；OpenMausBot 负责统一任务编排、资源与结果管理；GBrain 保存知识经验。

业务智能体应能够自己发现能力缺口，调用 CLI 写代码、操作任务文件、运行程序、排查错误、验证产物；完成一次研发后，后续优先复用成熟脚本，而不是每天重新生成同样的代码。日常任务与研发任务分离，但可以在一个业务任务中自然衔接。

- 日常工作闭环：任务 → 查找已有能力 → 直接执行或模型推理 → 真实结果。
- 自主进化闭环：发现能力缺口 → CLI 研发或修改 → 实验与验证 → 注册可复用能力 → 后续直接调用 → 沉淀经验。
- 跨 Agent 协作闭环：明确责任分工 → 真实任务委派 → 执行回执与产物 → 主 Agent 验证和继续。

不另建 Agent 平台、CLI 网关、消息队列、独立调度中心、独立 Skill 平台或四套记忆数据库；不重新安装每个 Agent 的 CLI，不复制已登录账户，不把 Alpha-X 恢复为独立服务。加密与美股共用研究配置、任务路由、执行环境、能力注册与研究方法；保留市场特有的产品语义、数据证据和回测入口。不扩展 Commodities 或 Prediction，不新增量化一级菜单。不把每次复杂推理强制升级为 Coding Agent，也不因模型调用失败而无限切换引擎。

## 2. 已核对的源码基线

| 源码 | 当前真实能力与限制 | 改造方向 |
|---|---|---|
| server/professional-task.ts | omb.professional-task.v1；独立角色与 normal/complex 模型绑定、bot_turn/direct/native、结构化输出 | 移除独立模型配置真源，统一解析 Agent 默认配置；兼容旧回执并扩展执行意图与内部执行契约 |
| server/bot-api-host.ts、server/index.ts | 已有专业任务入口、会话、状态、用量记账、startTurn | 复用任务记录和完整内部会话驱动；不将外部 API 普遍提权 |
| server/bot-api-fence.ts | 外部 Bot API 会话被限制，不能正常使用 Shell、MCP、团队工具 | 保留外部隔离；内部业务执行从可信调用路径进入 |
| server/drivers/codex.ts | professionalInference 调用 generateMemoryText 进行原生结构化推理；已有完整 sendTurn、interruptTurn 等适配能力 | 保留快速推理，另走完整会话执行 |
| server/drivers/antigravity.ts、antigravity-professional.ts | 原生专业推理采用独立临时目录、strict 模式及禁用工具；工具/子智能体事件会使结果无效；已有完整 adapter.sendTurn；原生专业路径硬编码版本 1.5.20 | 基于真实协议能力验证兼容性；自主执行走完整适配器，不简单删除专业推理限制 |
| server/drivers/antigravity-models.ts、现有 model registry、ModelPicker 及 store.ts | 已有模型目录、模型 variants、对话模型切换、Bot/会话模型投影 | 复用动态目录和模型选择器；统一持久默认选择与专业任务解析 |
| server/drivers/agents-catalog.ts | list_bots、coordinate_bots、assignment_status 等原生协作机制 | 复用真实委派和结果返回，不复制任务队列 |
| server/skill-library.ts、server/skills.ts、server/skill-burger/store.ts、server/skill-link-registry.ts | 已有共享 Skills、SKILL.md、workflow.json、索引、启停及工作区链接机制 | 补充可执行能力描述与运行入口，不重复建设库 |
| engines/alpha-x/backend/services/professional_quant.py | Python 业务端读取绑定、提交专业任务、等待回执及预算统计 | 接入执行意图与真实成果回执 |
| research_python_workflow.py、research_workflow_model.py | 加密研究已有多轮 PLAN/EXPERIMENT/DECIDE 等流程及续跑记录 | 复用生命周期和实际回测；把研究方法的主动权交给 Agent |
| research_workflow_inputs.py、research_workflow_contract.py | reusable_scripts、verified_script、reuse_experiment_id；复用受账户、标的、来源、课题、历史证据约束 | 从实验级复用扩展为参数化、版本化、跨市场适用的成熟能力；不取消原有历史时点约束 |
| research_candidates.py、research_jobs.py | 美股 AI_PYTHON 主要为一次结构化候选生成及执行实验；加密已有不同实现 | 收敛到共同的执行路由、能力复用及迭代生命周期；复用各市场已有数据和回测 |
| research_artifacts.py、research_dataset.py、research_process_runner.py、research_budget.py | 已有冻结数据、私有产物、Python 执行监督、时间预算 | 复用为工作区输入、正式实验执行、成果保存和资源控制 |
| services/gbrain_client.py、quant_memory_routes.py、server/drivers/agents-gbrain-memory.ts、server/routes/gbrain-memory-tool.ts | 已有 GBrain 客户端、记忆工具及量化记忆入口 | 增加四层记忆使用规范与能力关联；实际运行状态须实测 |

### 2.1 已核实的实际配置割裂（历史诊断，非目标配置）

2026-12-08 北京时间的服务器只读检查：当前服务 OMB_DATA_DIR 指向 /var/lib/openmausbot/.openmausbot；系统 AGY CLI、托管 AGY CLI 及当时查询的 Google Linux 更新渠道均为 1.5.25。server/drivers/antigravity.ts 的专业推理版本判断仍仅接受 1.5.20，所以该专业路径在新版运行时会返回 professional_native_runtime_unverified；不代表普通 AGY 对话全部不可用。agy --help 当时列出 low、medium、high、xhigh、max，但具体模型实际支持档位仍须查模型目录/协议。Codex 驱动声明五档；当前专业绑定 schema 只接受 low/medium/high，需改造为实际支持能力的解析。

| 来源 | 当时实际记录 | 含义 |
|---|---|---|
| bots.json 的 modelSelection | 两个分析 Agent 残留 gemini-3.8-flash；两个审批 Agent 为 Hydrogen | 持久默认值，不能等同当前会话 |
| tasks[].modelSelection / newThreadModel | 加密分析 Hydrogen High、美股分析 Hydrogen Low；加密审批 Hydrogen Medium；美股审批当前继承默认、新会话 Hydrogen Medium | 用户看到的当前/新会话已不是 Flash |
| professional-task-bindings.json | 两市场分析/审批 normal=旧 Flash Low，complex=Hydrogen High；研究等 Codex normal=Luna Low、complex=Sol High | 后端自动专业任务独立读取，未与对话同步 |

用户确认旧 Flash 已下线，当前 Hydrogen 与 Neon 可用且 Neon 高于 Hydrogen。此处旧 Flash 仅作为迁移问题证据，不应出现在目标配置或固定选项。不能只做字符串替换；根治多份模型选择真源与版本硬编码。实际最新可用目录及各模型支持档位、完整 CLI 协议验收在实施中动态核验。本文不宣称当前已迁移或已调用 Neon。

## 3. 目标架构

```mermaid
flowchart TD
  T[定时研究 / 用户任务 / 业务事件] --> A[现有业务 Agent / 大总管]
  A --> R[执行路由: L0-L3]
  P[对话选择: Agent 持久默认模型与强度] --> A
  K[现有模型注册表: 全部动态模型与档位] --> P
  K --> Q[全局设置 AI 页末: CLI 能力配置]
  Q --> C
  Q --> D
  M[GBrain 四层记忆] --> R
  S[现有 Skills 共享库 + 研究产物] --> R
  R -->|L0| X[直接运行已验证能力]
  R -->|L1| I[绑定模型推理 + 已有能力]
  R -->|L2| C[完整 Codex / AGY CLI 会话]
  R -->|L3| D[原生 Agent 委派 + CLI 协作]
  X --> V[真实执行与平台独立验证]
  I --> V
  C --> V
  D --> V
  V --> O[任务结果 / 代码 / 报告 / 回测]
  V -->|验证合格且可复用| S
  O --> M
  O --> A
```

共享执行资源包括现有 Python 研究环境、Shell、任务文件、只读研究数据访问、MCP、因子计算与平台回测能力。项目开发任务可以操作明确授权的代码工作区；量化研究任务在研究工作区执行，不自行发布生产代码或控制真实订单。业务任务的执行能力不同于模型供应商，不需要每个角色再创建 Codex Bot 或 AGY Bot。

## 4. L0～L3 执行分级（核心强制路由）

| 级别 | 执行方式 | 完整 CLI | 模型消耗 | 适用场景 |
|---|---|---|---|---|
| L0 | 已有成熟函数、脚本、参数化 Skill 直接执行 | 否 | 无新增模型推理 | 定期 IC、已有因子、已知参数回测、重复数据处理 |
| L1 | 绑定模型推理，输出参数/计划/解释，组合已有能力 | 否 | 有 | 选择已有因子组合、市场状态判断、参数调整、分析失败 |
| L2 | 完整单 CLI 会话，编写/修改文件、运行命令、迭代实验 | 是 | 有 | 新因子、新算法、研究能力缺失、复杂代码故障 |
| L3 | 原生协作机制组织多个 CLI 或独立 Agent 执行 | 是 | 有 | 确有独立复核、跨专业分工或并行研发需要 |

“无需完整 CLI”指不启动具有完整工具能力的 Coding Agent 会话；当前订阅型原生推理接口可能仍产生轻量 CLI 进程，不承诺 L1 无 CLI 进程。L0 对确定性任务必须真正绕过模型调用，不应先调用模型判断一次“是否需要调用模型”。

### 4.1 路由判定表

| 条件 | 行为 |
|---|---|
| 已指定可执行能力与完整参数，版本、数据格式、输入条件匹配 | L0；直接运行 |
| 同类定时任务已有已验证执行模板 | L0；重用版本及调度参数，读取新数据 |
| 需要主观判断、挑选已知因子、组合既有能力、调整参数 | L1；推理后调用已有程序 |
| 仅任务描述不明确 | L1 轻量分类；不要每次都用模型分类 |
| 当前没有合适能力，或明确要求写/修改代码、创建研究方法 | L2 |
| 已有能力运行失败 | 先区分缺数据、配置错误、服务故障、临时网络故障和实际代码缺陷；仅真实代码缺陷/能力缺口进入 L2 |
| 已有策略近期绩效下降 | 先用 L0/L1 计算归因与参数调整；只有证据支持方法不足时升级 L2 |
| 重大新方法需独立复现、确有跨专业任务 | L3；明确主 Agent、独立责任和成果 |
| 缺少输入数据、权限或服务 | 返回真实阻塞/等待；不凭空生成数据，不无故启动 CLI |
| 预算不足、CLI 不可用 | 按第 5 节处理；不能把未执行伪装为成功 |

任务难度与执行级别正交：复杂推理可以是 L1，简单改文件也可以是 L2。L1 使用对话所选 Agent 模型及思考强度，不根据后台难度档位替换它；L2/L3 的 CLI 执行模型按全局 AI 页面末尾的 CLI 能力配置选择。L0/L1 完成任务后不应为追求“自主进化”强行升到 L2；一次任务可以包含 L0→L1→L2→L0 的多个实际步骤，统一归属原业务任务。研发成果注册后，下次同类工作降级为 L0/L1。

### 4.2 路由输出与可观测性

沿用现有任务记录，最少保存 task_id、agent_id、业务范围、执行级别、选中能力 ID/版本或执行引擎、触发原因、预算及状态。区分原 Agent 的模型与实际执行 CLI 的模型，记录尝试、产物和真实用量。避免引入第二套任务状态机；这些是任务/步骤元数据，不是新增调度平台。

任务路由原则可用固定映射与能力匹配实现，模型只在语义不明确时参与。每次升级为 CLI 都必须给出可理解原因，例如“现有能力不支持跨标的特征选择”，而不是内部任务编号或空泛的“复杂”。

## 5. 统一模型配置、CLI 路由与资源调度

### 5.1 配置职责与唯一真源（P0）

| 配置位置 | 用户选择/保存内容 | 生效范围 |
|---|---|---|
| Agent 对话窗口（复用现有 ModelPicker） | 全部当前可用模型、所选模型支持的思考强度、账户/实例（已有支持） | Agent 持久默认模型、普通会话、L1 专业/自动任务推理、CLI 供应商亲和 |
| 明确的临时会话模型覆盖 | 仅本会话/本任务模型及强度 | 不隐式改变 Agent 后台任务默认配置 |
| 全局设置 → AI → CLI 能力配置（AI 页面最后一个区块） | Codex/AGY 的普通、中等、复杂任务执行模型与强度；供应商路由、Grok 类型映射、备用与升级开关 | L2/L3 完整 CLI 的实际执行资源，全系统共用 |
| 模型注册表 | 实例实际提供的模型目录、variants、可用状态 | 前端动态选项与后端运行能力解析 |
| 专业角色绑定 | bot_id、角色、市场及必要业务范围 | 业务身份，不保存独立模型、思考强度或固定执行引擎 |

对话中正常选择模型/强度即持久化 Agent 默认 modelSelection（包括现有 variant/effort 语义），同时让新会话默认继承；不再出现只修改 newThreadModel 而后台仍从旧 Bot 模型推理的情况。用户明确选择“仅本会话”时才保留独立 tasks[].modelSelection；普通对话可使用临时覆盖，但后台定时研究、专业任务始终读取最新 Agent 默认值。历史任务、运行中任务及明确的历史会话覆盖不得被批量改写。

复用 store.ts / switchTaskModel 的原有持久化逻辑和前端 model picker。后台通过统一解析函数读取 Agent 当前模型，而非由 Python 角色、市场、normal/complex 分支或历史绑定文件决定。保留当前协议需要的 expected_model / receipt model 字段作为本次实际选择和回执核对，不把它们变成独立配置来源；任务启动前按当前 Agent 默认解析，启动后冻结快照。同一任务中有意升级的执行步骤记录独立尝试及变更原因。会话临时覆盖与默认模型若需 UI 区分，采用现有选择器中明确的操作，不新增独立模型管理页面。

### 5.2 全量模型目录与思考强度（P0）

复用现有 registry、各 CLI 驱动的模型发现、variants、刷新及实例账户配置。前端 Agent 选择器展示其可接入的全部实际可用模型；全局设置 → AI → CLI 能力配置内每个 CLI 的难度行展示该 CLI/账户实际可用的全部模型，不限制 Luna/Sol 或 Hydrogen/Neon。模型 ID、名称、可用性及支持档位由后端真实目录提供。用户可以三个难度使用同一模型，也可以分别配置不同模型；支持 low、medium、high、xhigh、max 或其他实际返回的档位时均允许选择，不把三种任务难度当作思考档位白名单。

切换模型后根据实际支持的 variants 更新选项；若旧档位不兼容，显示明确的待选择状态或用户已确认的模型默认档位，不虚报参数。CLI 模型刷新复用已有机制，提供已有手动刷新入口，新模型动态出现，旧模型或授权失效标记不可用并提示重新选择。不能因目录暂时读取失败就删除用户配置，也不能把缓存目录当实时验证。实际不可用与未知状态要区分，不以编造模型列表兜底。

Codex 使用现有 sendTurn effort / model selection，AGY 使用目录 variants、withAntigravityThinking、normalizeAntigravityTurn 与对应 ACP/CLI 参数映射；不能仅因 CLI --help 列出某档就推定每个模型支持。L1 专业推理、L2 完整会话都需要通过相同的模型能力解析；对旧协议字段进行最小兼容扩展，而非复制模型管理器。

### 5.3 执行引擎选择（先判断是否需要完整 CLI）

| 当前 Agent 默认模型实际供应商 | 默认 CLI | 备用 CLI |
|---|---|---|
| OpenAI / GPT | Codex | AGY |
| Google / Gemini | AGY | Codex |
| xAI / Grok | 按任务类型；默认 AGY | 另一已配置 CLI |
| 其他供应商 | 用户配置映射 | 用户配置备用引擎 |

按实际供应商及已注册 instance 元数据识别，不使用 API 协议名推断；OpenAI-compatible Grok 仍属于 xAI。OpenAI/Gemini 亲和为默认路由，不由角色名称或任务类别覆盖。用户显式指定引擎及真实 L3 分工可按授权例外执行。无法识别供应商时使用用户配置映射，不能猜测模型身份。

Grok 路由（仅 L2/L3，L1 保持用户选择的 Grok 模型与强度）：

| 任务类型 | 首选 CLI |
|---|---|
| Python、量化研发、新因子/算法、后端、数据库、运维、代码故障排查 | Codex |
| 前端、视觉/UI、图像相关处理、独立审查、实验复现 | AGY |
| 通用或无法明确分类 | AGY |

Grok 保持原身份、推理、规划、结果判断与记忆；CLI 只执行实际子任务。不得把 Grok Agent 整体重新绑定为 GPT/Gemini。用户更改 Agent 对话默认模型后，新任务按最新供应商路由，例如研究 Agent 从 GPT 切换 Gemini 后默认 AGY，不因角色仍固定 Codex。

### 5.4 CLI 执行模型与任务难度

四层调度顺序：能力复用判断 → 执行级别 L0～L3 → CLI 引擎选择（仅需要 CLI 时）→ CLI 模型与思考强度选择。

| 难度 | 判定示例 | 当前讨论的推荐 Codex 配置 | 当前讨论的推荐 AGY 配置 |
|---|---|---|---|
| 普通 | 明确小范围改动、简单脚本、明确修复 | GPT-6 Luna / low | Gemini 4 Hydrogen / low |
| 中等 | 新的常规算法、多个文件、需要推理的实验 | GPT-6 Luna / medium | Gemini 4 Hydrogen / medium |
| 复杂 | 新型多因子/ML 研发、复杂跨模块问题、独立深度复核 | GPT-6.2 Sol / high | Gemini 4 Neon / high |

这是用户可修改的推荐初始值，不是允许模型名单、不限制最大可选强度；Hydrogen 为普通/中等，Neon 为复杂。实际保存以动态目录和用户选择为准。L0 不使用模型；L1 使用 Agent 对话选定的模型及强度（例如用户选 Neon High，即使任务简单也不被系统档位改成 Hydrogen）；L2/L3 才使用所选 CLI 难度配置。复杂 L1 不必启动完整 CLI，普通 L2 不必用高级模型。独立协作方根据自身明确子任务、模型亲和与难度单独解析执行资源。

优先按任务事实、明确要求、已有模板或工具需求进行确定性难度分类；仅语义不明确时才让 Agent 推理分类。不新增每次调用的分类模型。初始配置可采用 low→medium→high 的分级升级；用户可配置其他真实档位、关闭自动升级或指定任务档位。只有有证据表明任务推理/能力不足时升级，缺数据、网络、额度、登录或代码执行环境问题不通过提升思考强度解决。已完成代码、输入及实验结果保留；同模型支持的会话内强度调整优先复用，模型切换不能续用时通过现有工作区开启接续会话。升级受原任务预算限制，不无限重试，不自动换成未选择的模型。

### 5.5 配置示意（复用现有配置管理，不新增 YAML 子系统）

以下是说明字段关系的示例，模型 ID 与强度值应由前端动态选择保存；Agent 自身模型单独来自现有 Bot 持久默认选择，不在此重复。

```yaml
agent_execution:
  routing: model_affinity
  providers:
    openai:
      primary: codex
      fallback: agy
    gemini:
      primary: agy
      fallback: codex
    grok:
      routing: task_type
      default: agy
      task_mapping:
        quantitative_research: codex
        python: codex
        backend: codex
        database: codex
        operations: codex
        frontend: agy
        visual_design: agy
        independent_review: agy
        reproduction: agy
  engines:
    codex:
      normal: {model: gpt-6-luna, effort: low}
      medium: {model: gpt-6-luna, effort: medium}
      complex: {model: gpt-6.2-sol, effort: high}
    agy:
      normal: {model: gemini-4-hydrogen, effort: low}
      medium: {model: gemini-4-hydrogen, effort: medium}
      complex: {model: gemini-4-neon, effort: high}
  escalation:
    enabled: true
    preserve_workspace: true
  fallback:
    enabled: true
    preserve_workspace: true
  skill_reuse:
    enabled: true
    priority: highest
```

复用当前配置中心、模型实例引用及研究资源配置，前端提供编辑保存、刷新和可用性。全系统及两市场共用 CLI 难度配置，不给每个 Agent 新建一套 CLI 模型配置。示例中的模型、low/medium/high 及两个开关不是代码常量或固定白名单；用户可以选择任何当前授权、实际可用的模型与支持档位。未经用户选择的其他模型不得静默进入自动路由。

### 5.6 CLI 版本兼容、可用性与接续

- 复用现有 CLI 更新和运行能力发现；移除单一版本等式判断，以实际协议/功能支持及已验证兼容范围为依据。当前 1.5.25 的专业结构化推理和完整执行需实际验收；不能简单删掉版本门槛就宣称兼容。必要的不兼容协议明确报告，不为每次小版本升级改源码。
- 启动前复用引擎登录、账户目录、模型/档位、额度及并发状态；未知额度标记 unknown，不编造剩余次数。目录及运行状态只有一套来源。
- 默认引擎不可用且用户允许 fallback 时，使用另一已配置可用引擎对应难度配置；不把原供应商模型 ID 传给备用引擎。都不可用则真实等待/失败。L1 不因 CLI 资源问题随意换掉 Agent 自身模型。
- 已启动任务先确认旧执行停止写入，保存代码、数据版本、完成步骤、未完成事项及日志；同引擎优先原生 resume，跨引擎或不支持原地换模型时开启新尝试并复用可移植成果，不假设能够加载另一供应商私有 session ID。
- 保持原 task_id、Agent、业务范围与记忆，记录原模型/实际执行模型、思考强度、引擎、升级/接续原因及配置快照。预算约束所有尝试，不无限相互切换，不重复不可逆操作。
- L0 不依赖模型额度；备用不是强制双 CLI。研究确需独立审查时才用 L3。

### 5.7 旧配置迁移与即时生效

优先整改配置真源再大范围接入 CLI 执行。以当前用户实际选定的 Agent 默认/新会话模型为迁移依据，区分正常选择与明确临时覆盖。对已有有效的持久新会话选择、旧默认模型不一致的情况，先核对真实意图及目录；可确定的正常选择迁入默认，无法确定则提示用户在对话中重新选择。不得从历史任务推断默认模型，不自动把全部旧 Flash 替换为某个固定 Gemini 模型。

迁移保留 professional-task-bindings.json 的角色/市场等必要映射；移除重复模型、强度、固定执行引擎字段及读取分支。保持历史任务回执与模型证据不变，兼容过渡期旧配置但新任务只能以统一解析后的选择为准，迁移完成不保留两套长期真源。一次性迁移可备份原配置，使用现有保存入口，不直接覆盖运行中内存状态。

保存 Agent 对话配置或 CLI 难度配置后，由现有配置更新/通知机制即时生效，无需重启。运行中任务不被配置刷新中断；新任务读取最新快照并展示实际模型、引擎、强度。配置更新时不修改实盘权限、订阅账户或其他业务数据。


## 6. 可执行能力库与脚本复用

### 6.1 与现有 Skills 的融合

在现有共享 Skills 库与研究 ArtifactStore 上实现，不另建数据库或服务。普通 SKILL.md 是知识/操作指引，不等于经过验证的可直接执行程序。现有 workflow.json 继续承担适合的编排能力；为可执行 Skill 增加最少的运行描述（可选独立 manifest，名称由实现者沿用已有格式决定），复用既有库索引、启用/停用、工作区链接与运行设施。

能力按名称、版本、任务类型、适用市场、输入输出格式、验证状态检索。GBrain 可语义关联任务和适用能力，但实际可执行性以 Skills/产物索引和验证证据为准。

建议逻辑描述（不是已存在的文件）：

```yaml
name: multi_factor_research
version: 1.0.0
description: 参数化多因子组合研究
task_type: quantitative_research
markets: [CRYPTO, US_EQUITY]
runtime: python
entrypoint: scripts/research.py
inputs:
  - market_data
  - factor_list
  - fee_rate
  - slippage
  - research_window
outputs:
  - factor_scores
  - combinations
  - research_report
validation:
  state: passed
  evidence: artifact_reference
```

manifest 至少能定位代码/入口、参数与输出、版本、依赖/运行时、可用市场及验证证据。复用现有代码哈希与产物记录，不增加重复签名/校验层。配置化手续费、滑点、资金、研究窗口、市场和标的，禁止写死昨日参数或旧行情。脚本通过平台支持的执行器运行；能力库不接受凭空声明 passed。

### 6.2 能力分类

| 类别 | 优先沉淀能力 |
|---|---|
| 因子 | IC/衰减/相关性/单因子及组合有效性 |
| 策略 | 参数优化、组合筛选、市场状态分类、滚动验证 |
| 回测 | 历史回测、样本外验证、成本和收益归因 |
| 风控 | 回撤、敞口、仓位与压力研究 |
| 高级研究 | 聚类、特征选择、机器学习、新规律发现 |
| 工程 | 源码诊断、测试、日志分析、服务排障 |

### 6.3 能力生命周期

研发产物 → 真实执行验证 → 抽取可重复输入/输出 → 注册版本 → 直接调用 → 反馈效果 → 必要时更新或停用。

实验完成不自动等于通用能力成熟。应区分实验级脚本、已验证可复用 Skill 与已审批可交易策略，三者不得混同。新代码先在研究任务目录验证；泛化后以新的能力版本注册，保留旧版本供历史任务复现。验证失败的脚本保留研究记录，但不进入默认 L0 路由。参数变化不应产生新代码版本。更新脚本时不覆盖正在运行任务使用的版本。

现有 reusable_scripts、verified_script、reuse_experiment_id 是迁移起点，不能直接去掉账户/数据截止时点条件来扩大复用范围。将算法与具体数据、策略结果分离后才能安全跨市场复用；历史回测必须遵守能力及数据的可用时点，不能使用在该历史时点尚未知晓的未来研究结果。两市场共用适用性描述与调用方式，市场专有算法可明确限制适用范围。复用来源、代码版本、数据版本和结果必须可追溯。

## 7. 内部执行入口、工作区和真实回执

### 7.1 复用完整 CLI 驱动

现有 professionalInference 保留用于 L1 快速结构化推理。新自主执行模式（拟命名 execution）从可信的内部量化任务入口映射到已有完整 sendTurn/ACP 会话及任务工作区，并启用该任务需要的文件、Shell、Python、MCP 工具。不得仅把 execution_mode 改成 bot_turn：外部 Bot API fence 仍然存在，单纯切换不能完成真实执行。

延用原 Bot、任务 thread、模型实例、任务存储和协作机制；如现有内部路径缺少业务调用入口，只增加必要的内部执行契约和适配，不另建服务。外部 API 原有隔离保持不变，不能为研究任务全局放开未知来源调用。内部任务使用现有服务身份及可信业务范围，不新增多重人工审批。正常研究目录的文件操作、实验和测试默认无需逐步确认；任何真实交易、生产发布、凭据修改仍按现有授权边界执行。

建议内部任务契约字段：task_id、agent_id、goal、business_ref、market_type/account_id/instrument_id（适用时）、execution_level、task_type、input_artifact_refs、skill_id/version（适用时）、budget、done_when；返回当前任务状态、所用模型/CLI、thread/session 引用、成果文件引用、结构化结果、用量、失败原因。字段复用现有协议与回执，避免重复传输完整市场数据。明确调用来源与业务范围一次即可，不在每层重复做相同检查。

### 7.2 统一任务工作空间

```text
<existing-workspace-root>/<task_id>/
  task.json
  AGENTS.md
  inputs/
    market_data.json
    factors.json
    memory.json
  scripts/
    research.py
    analysis.py
  outputs/
    result.json
    strategy.json
    report.md
  logs/
    execution.log
```

这是逻辑示意，不强制创建所有空文件；优先使用现有 workspace 与 research artifacts。冻结输入由平台提供只读引用/快照，代码与输出允许 CLI 修改；大数据使用文件/数据查询工具，不全部塞进 prompt。读取的输入不能包含未来留出期数据或真实交易凭据。按任务隔离可写目录；协作时共享输入和已完成产物，各执行者写自己的工作文件，避免并发覆盖。使用现有进程运行器、系统账户、工作区边界和预算即可，不要求每任务新建容器或编排集群。

正式研究与交易系统使用已有只读数据查询和统一回测入口；CLI 自主运行探索实验，但平台独立验证收益率、交易数、手续费、滑点、风险指标、样本外结果。研究产物不得自行更改实盘开关或直接调用订单接口。代码开发类任务按其明确授权的 repo 工作区执行，与研究产物隔离。

### 7.3 生命周期及资源

复用现有任务启动、运行、结束、失败、取消及恢复记录，映射已有状态；新增等待引擎/正在接续等仅在确有业务必要时作为状态原因。暂停/继续：优先使用现有驱动中断与 resume 能力，无法原地暂停的 CLI 必须以保存成果→停止→恢复会话/接续任务实现，不能只改 UI 状态。取消应实际停止对应 CLI 与实验子进程，不波及其他 Agent。

共用系统已配置的 Token、研究时长、Python 资源、费用和并发参数，不引入重复预算配置。L2/L3 统计所有实际模型调用（含备用、复核、失败尝试），供应商未报告的使用量标记估计/未知；额度不得虚报。执行成功需要真实产物和实际执行结果，不以 CLI 输出“完成”或 JSON 格式正确为充分条件。

## 8. 自主策略研究业务闭环

先完成量化研究智能体与大总管的真实任务执行，前者验证业务研发闭环，后者验证一般代码/运维任务。研究系统共用原资源配置（Python 已启用），AI 自主选择 DSL、Python、现有 Skill 或研发新能力。

1. 检索现有因子、候选策略、研究历史与 GBrain 经验，明确市场、研究目标、训练窗口及预算。
2. 如果已有可执行方法及参数：L0 执行；需要选择组合/参数：L1 推理并调用已有能力。
3. 只有新算法、因子、现有能力无法覆盖或代码需要修改时进入 L2；按主研究 Agent 当前对话默认模型及第 5 节规则选 CLI，在任务工作区自主写 Python、运行、分析错误、修改并再次运行。
4. CLI 可以根据实验结果选择其他已有能力，调用因子、数据及回测工具，迭代至有结论、无有效方向或预算结束。后端提供能力与证据，不写死每步研究方法。
5. 使用已有平台回测、成本参数及样本外验证，产生真实候选、指标和局限；结果不佳同样是有效研究记录，不强制产生盈利策略。
6. 确有独立复核价值时委派适当的审批/分析智能体（例如当前 Gemini Agent 使用 AGY）复现，保留独立结果和差异；不强制每个普通任务双模型。
7. 保存研究成果、可复用脚本、失败原因、实际使用的能力版本和 GBrain 经验；可泛化且验证通过的程序进入共享能力库。
8. 后续定时任务优先直接运行已经验证的能力，市场状态变化先尝试参数调整及已有组合，不重新写相同程序。研究任务未发现新方法也可正常结束。

加密已有 Python 多轮日志、冻结数据、实验执行、DSL 比较及样本外验证等能力应保留并重用。美股由现有单次生成路径逐步接入共同路由与生命周期；不把 ES02/03/10 固定为全部自主研究范围。课题及市场数据可用性是研究知识与实际条件，不是写死的 AI 行为。无需重写现有采集任务、交易所接口、订单派发或风险执行逻辑。

### 8.1 具体路由案例（示意，非强制研究日程）

| 场景 | 级别 | 过程 |
|---|---|---|
| 首次发现现有多因子搜索不足 | L2 | Codex 设计、编码、执行并验证新搜索算法 |
| 次日更新相同研究结果 | L0 | 读取新行情和已保存参数，直接复用脚本 |
| 市场趋势变化 | L1 | 模型选择既有因子组合、调整参数，调用脚本 |
| 后续重复回测 | L0 | 复用相同版本和最新数据 |
| 证实原算法无法适应新需求 | L2 | 研发新能力或更新版本 |
| 新研究成果需要独立复现 | L3 | AGY 独立运行、比较实际结果，返回差异 |

不预设每日必须调用 CLI 的次数，不因研究失败反复重新生成脚本。所谓成熟阶段 L0/L1/L2/L3 约 70%/20%/8%/2% 仅是此前讨论的参考观察目标，不是实测数据、SLA 或强制配额；初期研发阶段 CLI 占比可以更高。评估能力复用率、CLI 启动次数、实际耗时、模型用量、执行成功率及成果可复现性，不能为降低调用比例牺牲研究质量。

## 9. 各角色接入与联合执行

| Agent | 示例引擎（非固定绑定） | L2/L3 工作范围 |
|---|---|---|
| 大总管 | Codex | 通用任务编排、研发、故障诊断、运维与验证 |
| 量化研究 | Codex | 新因子、Python、实验、策略方法开发 |
| 分析 | AGY | 数据分析、分析程序、市场结构研究 |
| 决策 | Codex | 复杂策略推理、决策方案和研究辅助工具 |
| 审批 | AGY | 独立代码审查、回测复现、样本外证据核对 |
| 复盘 | Codex | 交易归因程序、历史规律、失败复盘 |
| 新闻 | Grok 推理；CLI 按类型，默认 AGY | 新闻数据处理、研究脚本或其他实际执行任务 |

以上角色与引擎仅示例；用户在 Agent 对话切换模型后，实际 L1 推理和 CLI 亲和立即随新默认配置变化。不得按角色写死供应商或模型。所有 Agent 可使用已验证能力，跨引擎由第 5 节路由及原生协作处理。L3 使用 coordinate_bots 发起明确委派，带上任务目标、必要文件、完成条件；使用已有回执和自动返回机制继续主任务。不要重复委派给原委派者或上级形成循环。独立复核必须真实执行/读取证据，不能复制原报告并声明通过。Grok 子任务调用 Codex 或 AGY 后，主 Agent 继续以 Grok 判断结果并保存自己的经验。

## 10. GBrain 四层记忆及能力关联

| 层次 | 内容与用途 | 写入时机 |
|---|---|---|
| 短期 | 当前任务上下文、CLI 会话、代码、错误、未完成事项 | 执行与接续；以现有会话/工作区/任务记录为主 |
| 中期 | 近期市场状态、近期实验、正在演进的策略方法与失败规律 | 阶段完成、任务归纳 |
| 长期 | 已验证研究方法、因子特性、可复用策略研究经验、能力适用条件 | 有独立价值并经过验证的研究结论 |
| 远期 | 跨市场长期规律、重大历史事件、成熟方法及持续演进经验 | 对长期记忆进行有依据的归纳、去冗余与更新 |

不新增四套存储；短期由任务运行时保存，其余通过既有 GBrain 接口，以层次/主题/市场/角色/时间/来源等已有可用元数据组织。具体保留周期和压缩频率尚未确定，应复用现有记忆配置，先实现可靠的读写和关联，不编造固定阈值。GBrain 存知识、证据摘要及能力 ID/version/ref；真实代码、数据与执行结果留在 Skills/ArtifactStore，记忆不能直接充当可执行代码或被视为独立验证证据。

任务前按关联性检索；历史训练和复盘必须使用对应 as_of / training_cutoff；任务中使用必要上下文，不每轮重复注入全部长期记忆；任务后保存真实事实、局限、失败原因与适用范围。记忆写入应使用原有 outbox/客户端和结果回执（适用时），失败明确显示待写入/失败，不伪造成功。GBrain 不可用时保留已有任务成果，允许不依赖记忆的确定性工作继续。真实远程读写及后续任务召回是独立验收项，不以本地文件成功替代。

## 11. 前端最小改动

不新增量化菜单，不重绘已有合格页面，不改变 3D 交易大厅和机器人标准。使用现有交易中心、因子策略实验室、研究记录、Python 实验室、系统日志展示真正的运行信息。CLI 全局资源配置不属于量化交易系统设置。

### 11.1 用户确认的配置入口与布局（P0）

唯一入口：OpenMausBot 主界面左下角账户/设置 → 现有全局设置弹窗 → 左侧「AI」→ 右侧内容滚动至最底部 → 「CLI 能力配置」。

源码定位：src/components/settings/pages/PlacePages.tsx 的 AiPage()。当前由 EnginesSettings、其他服务、备用模型、DecisionModelSettings（路由）、ImageGenerationSettings（图片生成）等现有内容组成；新增 CLI 能力配置区块放在 ImageGenerationSettings 所在 AdvancedSection 之后、现有 AdminOnly 结束之前。所有原有设置及顺序保持不变。普通/高级模式均以该区块作为 AI 页最后一项，复用现有 SettingsGroup/SettingsRows 等 UI 风格和管理权限；不新增独立弹窗、侧栏菜单、量化设置入口或重复的模型管理页。若区块需要折叠，采用现有折叠交互，不改变唯一入口。

建议区块内容（在开发前以本规范为准，具体视觉排版沿用已有 AI 页）：

| 子区块 | 配置项 |
|---|---|
| Codex CLI | 普通、中等、复杂任务各自的模型与思考强度；全部选项来自该 CLI/账户的真实目录 |
| Antigravity CLI | 同上，独立选择实际可用模型及其支持档位 |
| CLI 路由 | OpenAI→Codex、Gemini→AGY 的默认亲和；Grok 默认 AGY 与任务类型映射 |
| 执行资源策略 | 已有资源状态、备用引擎及升级配置；复用现有可用性及刷新能力 |
| 保存 | 沿用现有设置保存交互，保存后新任务即时使用；不虚构已连接或额度 |

Agent 自身模型与强度仍在 Agent 对话窗口选择，不移入 CLI 能力配置，也不在该区块复制 Agent 专业角色绑定。量化系统设置只维护交易/研究业务配置（手续费、滑点、研究资源等），不重复展示或保存 CLI 模型设置。

### 11.2 其他运行界面

- Agent 当前状态：直接执行、模型推理、CLI 执行、联合执行、等待资源、停止等真实状态；展示中文可理解的启动原因。
- 研究记录：执行级别、原 Agent、实际执行引擎/模型、调用次数、用量、脚本/Skill ID 与版本、复用来源、实验与回测、成果文件、记忆回执。
- Python 实验室：现有实验、脚本、输出、真实日志及复用入口；可查看研究过程、修改后的版本、运行/停止/接续（以实际后端能力为准）。
- 能力管理：优先使用既有 Skills 管理及现有业务页面，增加可执行能力状态、适用市场、验证证据、版本、使用记录；禁止另建重复管理平台。
- Agent 对话：复用现有 ModelPicker，全量动态模型、模型支持的全部思考强度；正常选择更新持久默认模型，明确临时覆盖单独标识；显示后台任务默认配置与当前会话的区别。后台任务不再有单独固定模型设置。
- 全局设置 → AI → CLI 能力配置：复用 §11.1 确认的唯一位置，按 Codex/AGY 各展示普通/中等/复杂三行，每行动态模型及强度选择器、当前可用性与刷新；显示可配置的供应商亲和、Grok 默认 AGY 与任务映射、备用/升级开关、预算。两市场共享；保存后新任务立即生效。
- 历史记录：展示 Agent 推理模型与 CLI 实际执行模型、强度、配置快照、选择原因、升级/切换记录；下线模型保留历史证据并提示调整当前设置。
- 禁止虚构日志、固定模拟指标、未实现的按钮及把内部 CLI-编号/研究课题编号当作主要用户标签。以实际接口契约和页面交互验收。

## 12. 开发任务台账（唯一 CLI 状态真源）

状态：DESIGN_READY / IN_PROGRESS / BLOCKED / CODE_DONE / VERIFIED / DEPLOYED。CODE_DONE 不代表真实 CLI 已运行；VERIFIED 必须有相应真实证据；DEPLOYED 仅在用户授权且线上核验后记录。

建议协作：ChatGPT 负责后端主线、公共契约与集成；Codex 负责完整 CLI/运行器及共享研究后端；Antigravity 负责前端与真实页面验收，并参与 AGY CLI 联调。下表归属是建议工作分工，未向外部开发者实际派发任务。各开发者不得同时编辑同一核心文件；以最新 main、实际接口及交接记录为准。

| ID | 开发内容 | 优先级 | 建议主责 | 依赖 | 状态 |
|---|---|---|---|---|---|
| CLI-01 | 统一执行意图、内部任务契约及回执 | P0 | ChatGPT | 无 | IN_PROGRESS |
| CLI-02 | 复用完整 Codex 会话、真实文件与命令执行 | P0 | Codex | 01、04 | IN_PROGRESS |
| CLI-03 | 复用完整 AGY 会话、真实文件与命令执行 | P0 | Codex | 01、04、36 | IN_PROGRESS |
| CLI-04 | 复用任务目录、冻结数据及产物 | P0 | ChatGPT | 01 | CODE_DONE |
| CLI-05 | 启停、取消、接续、实际日志/用量及预算 | P0 | Codex | 02、03、04 | IN_PROGRESS |
| CLI-06 | 既有数据、因子、Python、平台回测能力接入 | P0 | ChatGPT | 01、04、15 | IN_PROGRESS |
| CLI-07 | GBrain 四层记忆读写与任务上下文 | P0 | ChatGPT | 01、04 | IN_PROGRESS |
| CLI-08 | 量化研究智能体自主执行与迭代 | P0 | Codex | 05、06、07、16、17、18、20、26、30、32、38 | IN_PROGRESS |
| CLI-09 | 双市场共同研究流程与脚本复用 | P0 | ChatGPT | 08、17 | IN_PROGRESS |
| CLI-10 | AGY 审批独立审查、实验复现 | P1 | Codex | 03、05、09 | DESIGN_READY |
| CLI-11 | 大总管及其他角色的执行接入（大总管基础执行先行） | P0/P1 | ChatGPT | 05、16、26、38 | IN_PROGRESS |
| CLI-12 | Codex/AGY 多 Agent 原生协作 | P1 | Codex | 10、11 | DESIGN_READY |
| CLI-13 | 前端真实执行状态、日志及研究产物 | P1 | Antigravity | 01、05、08、09 的实际契约 | IN_PROGRESS |
| CLI-14 | 真实双 CLI、双市场业务验收与授权部署 | P1 | ChatGPT | 08～13、21、22、30、32、37、38 | DESIGN_READY |
| CLI-15 | 复用现有 Skills 的可执行能力描述/注册 | P0 | ChatGPT | 01 | IN_PROGRESS |
| CLI-16 | L0～L3 确定性优先路由 | P0 | ChatGPT | 01、15、23、24、29、33 | IN_PROGRESS |
| CLI-17 | 历史实验复用升级及参数化 | P0 | Codex | 04、06、15 | IN_PROGRESS |
| CLI-18 | CLI 研发、实际验证、成熟能力注册 | P0 | Codex | 02、03、05、06、15、19 | IN_PROGRESS |
| CLI-19 | 既有 Skills/产物版本管理与更新 | P0 | ChatGPT | 15 | IN_PROGRESS |
| CLI-20 | GBrain 经验与能力版本关联 | P0 | ChatGPT | 07、15、19 | IN_PROGRESS |
| CLI-21 | 执行级别、CLI 调用、用量及复用率统计 | P1 | ChatGPT | 05、16、18 | IN_PROGRESS |
| CLI-22 | 既有页面可执行能力管理 | P1 | Antigravity | 15、19、21 | IN_PROGRESS |
| CLI-23 | 实际模型供应商与可配置 CLI 亲和 | P0 | ChatGPT | 01、33、35 | CODE_DONE |
| CLI-24 | Grok 任务类型路由，AGY 默认兜底 | P0 | ChatGPT | 23 | CODE_DONE |
| CLI-25 | 已登录 CLI、模型、额度及并发可用性 | P0 | Codex | 02、03 | IN_PROGRESS |
| CLI-26 | 备用引擎有界切换及工作区接续 | P0 | Codex | 05、23、24、25、27 | IN_PROGRESS |
| CLI-27 | 原 Agent 身份、任务上下文及记忆保持 | P0 | ChatGPT | 01、04、07、23 | IN_PROGRESS |
| CLI-28 | CLI 全局难度模型及思考强度配置 | P0 | ChatGPT | 33、35、31 | CODE_DONE |
| CLI-29 | 普通/中等/复杂任务难度识别，独立于 L0～L3 | P0 | ChatGPT | 01 | CODE_DONE |
| CLI-30 | 依据真实能力缺口的有界模型/强度升级 | P0 | Codex | 05、28、29、32 | IN_PROGRESS |
| CLI-31 | 动态模型 variants 到实际 CLI/推理参数映射 | P0 | Codex | 35 | IN_PROGRESS |
| CLI-32 | 同/跨模型升级时保留任务成果并真实接续 | P0 | Codex | 05、27、31 | IN_PROGRESS |
| CLI-33 | 统一模型配置真源与 Agent 对话持久默认解析 | P0 | ChatGPT | 01 | CODE_DONE |
| CLI-34 | 移除专业任务独立模型/强度/引擎绑定，兼容旧回执 | P0 | ChatGPT | 33 | CODE_DONE |
| CLI-35 | 复用全部实时可用模型及思考档位目录、刷新与状态 | P0 | Codex | 33 | CODE_DONE |
| CLI-36 | AGY 等 CLI 动态协议兼容，移除单一版本判断并实测 | P0 | Codex | 35、31 | CODE_DONE |
| CLI-37 | Agent 对话选择持久化、全局 AI 页末 CLI 能力配置与即时生效 | P0 | Antigravity | 28、33、34、35 | CODE_DONE |
| CLI-38 | 旧配置迁移、淘汰模型残留及重复真源收口 | P0 | ChatGPT | 34、35、36、37 | IN_PROGRESS |

### 12.1 集中开发批次（重新排序，保持 CLI-01～38 编号稳定）

- A0 / 模型配置与兼容性整改（P0 首批）：01、33、34、35、31、36、28、29、37、38。ChatGPT 统一解析/迁移与配置契约，Codex 负责真实目录及驱动兼容，Antigravity 在真实接口交接后改造现有对话选择器及全局 AI 页末 CLI 能力配置。第一门槛：对话修改后 L1 后台任务使用相同模型/强度，CLI 全量模型可选，配置无重启生效，1.5.25 真实专业推理验收；不等完整研究迁移才纠正旧绑定。
- A / 公共执行与能力复用基础：04、15、19、23、24、16；可与 A0 无冲突子项并行，需满足依赖。冻结执行意图、可执行能力及 Grok 默认 AGY 的路由契约。
- B / 两个原生执行引擎：02、03、05、25；并行 06、07、17、20、27；随后 26、32、30。完成大总管基础工作目录任务（11 的 P0 子范围），两 CLI 真实创建、执行、修复文件，测试取消及接续。
- C / 研究能力进化：18、08、09；完成“首次 L2 研发→再次 L0 复用→L1 选参数→平台独立回测”闭环及记忆召回；两个市场共用实际路由和资源配置。
- D / 扩展及集成：10、11 剩余、12、21，Antigravity 按实际契约完成 13、22，最后 14。CLI 能力联调和前端开发使用不同会话与工作目录，不重复修改同一核心文件。

A0 中 36 必须在真实新版协议验收后完成，不能仅将等式换成更宽松版本号；38 是迁移最终收口，不阻塞 A 的独立 Skills 开发。CLI-20 的记忆关联须在研究闭环完成前验收。每批集中收口实际业务，不以设计、接口 mock 或开发任务数量作为交付。建议分工未实际派发；以 main 的真实交接为准。

### 12.2 接口交接

- H-CLI-00：统一 Agent 默认模型、对话持久选择/临时覆盖、全量动态目录、CLI 难度配置、variants、保存/刷新接口、全局 AI 页末区块交接及旧绑定迁移说明；供 AGY 优先集成。
- H-CLI-01：任务契约、执行级别、难度、模型亲和/Grok 路由、实际配置快照及旧任务兼容。
- H-CLI-02：两 CLI 真实执行入口、会话/取消、日志/用量、动态兼容、资源状态、模型升级及 fallback。
- H-CLI-03：可执行 Skill、复用版本、研究输入/输出、双市场共用参数及 GBrain 回执。
- H-CLI-04：真实研究状态、成果/用量查询、实际推理与执行模型/强度、协作回执及能力管理。

只有合并 main 的实际字段、路径与响应才是交接证据。注明 commit、接口、示例和实测范围，不以本文拟定名称冒充已实现 API。

### 12.3 A0 第一批实际交接（专业任务模型来源）

- 已实现：server/index.ts 在专业任务入口从 store.bot(botId).modelSelection 动态解析实例、模型与 effort/variant；normal/complex 仅保留不同业务预算，不再从历史绑定读取模型、强度、执行模式。旧配置可读取，支持仅保留角色、市场与 normal/complex 预算字段的配置。原有上下文预算是配置上限；已知模型 contextWindow 时取较小值。
- 兼容契约：GET professional-tasks?capabilities=1 的 normal/complex 均返回 Agent 当前模型，实际 execution_mode 来源于已注册实例；现有 expected_model、role、market、task_id、回执协议继续工作。回执新增 selected_effort、selected_variant；旧任务快照和已有回执仍可读取。OpenAI-compatible 专业推理复用原 reasoning 参数映射，无法映射显式选择时返回 professional_effort_unavailable；Codex 原生推理传递选择的强度，未指定时不强制 low。AGY 原生推理接收已选 variant；新版协议实际验证尚未完成。
- 隔离验证：TypeScript 类型检查通过；80 项定向 Vitest 验证（含真实 HTTP + loopback fixture 的默认模型切换、六角色及任务回执恢复），另新增推理强度映射测试通过；68 项 Python 回归通过。上述是本地/隔离证据，不是实际云模型或 CLI 完整执行验收。
- 当前阻塞/剩余：Agent 对话选择持久化 UI、CLI 难度全局配置接口和 AI 页末区块、CLI 1.5.25 真实兼容验收、正式旧配置迁移均未完成。保留 1.5.20 原有版本门槛直到新版协议实测；不直接放开。生产 bots.json 中旧默认值仍存在，未修改生产环境。未交付完整 H-CLI-00，不应开始依赖未完成配置接口的页面假集成。CLI-01/31/33/34 标记 IN_PROGRESS；其他任务保持原状态。
- 本批只修改已有专业任务解析及驱动、相关验证，没有新增配置中心、服务、任务队列、权限系统或市场专用实现。后续收口实际对话持久默认及全局 CLI 配置后再完成迁移。

### 12.4 A0 第二批实际交接（统一配置、对话持久化、真实 CLI 目录）

- 已实现 CLI-33/34：ChatView 与 ComposerAdvancedTools 复用 ModelPicker，具有既有管理权限的用户正常选择模型/effort/variant 时发送 updateBotDefault:true；显式勾选“仅本次会话”则发送 false，不再修改 newThreadModel。后端继续使用现有 task PATCH 与 store.switchTaskModel；专业任务读取 Agent 持久默认，历史回执不改写。旧专业绑定字段兼容读取但不参与新任务的模型选择。实际生产旧默认和角色预算文件迁移尚未执行（CLI-38）。
- 已实现 CLI-35/37：AiPage 最后一项 CliExecutionSettings，复用现有 SettingsGroup/SettingsRows/Select、AdminOnly、实例目录和 POST /api/instances/{instanceId}/refresh-models；普通/高级模式均可访问，不增加量化配置入口。所有模型与 variants/effortLevels 来自现有目录；旧不可用选择保留，目录未确认时不允许当作新可用选择。Codex 暴露原有目录未确认状态。新增全局配置区块使用中文标签，非中文完整本地化及实际浏览器视觉验收留待前端收口。
- H-CLI-00 部分交接：GET /api/config 返回 cliExecution；PUT /api/config 提交 {cliExecution:{engines:{codex:{normal,medium,complex},agy:{normal,medium,complex}},grokDefault,grokTasks,fallback,escalation}}。每个 tier 为 null 或现有 ModelSelection {instanceId,model,effort? / variant?}，effort 与 variant 互斥。默认六项均为 null，Grok 默认 agy，已有任务类型映射可调整。保存复用 config.json 与现有配置广播，未选择模型不自动填充；保存并读取接口已通过隔离 HTTP 验证。CLI-28 仍 IN_PROGRESS：上述配置尚未接入完整 L2/L3 任务执行，不得宣称已完成实际自主执行路由、升级或备用切换。CLI-29 尚未实现。
- 已实现 CLI-36 原生 AGY 兼容修订：移除 1.5.20 单一版本等式，保留原生 CLI 要求及已有 structured stream 的 strict/model/tool/usage/result 验证，沿用原专业推理启用配置；1.5.25 实际 Hydrogen Low 结构化推理成功（input 12142、output 105、cache read 7875、2 turns）。独立临时工作区 raw strict canary 出现 tool 事件但未创建目标文件，模型自报 ok:true 与文件证据不一致；既有专业解析器仍拒绝工具事件，因此不能认定 raw CLI 返回成功就是实际工具执行成功。未证明所有未来版本、所有权限及所有模型均兼容。
- 实际目录：AGY 1.5.25 ACP 返回 8 个模型（Neon/Hydrogen: low/medium/high/xhigh；Carbon、Claude Opus/Sonnet: low/medium/high；三个 Orchestrator 未返回独立档位）。Codex app-server 返回 16 个模型/优先级路由条目；其中 Sol/Astra/Terra 等支持至 ultra，Luna 支持至 max。未将任何具体模型列表写入选择器。目录实测不等同每个模型均已执行验收；CLI-31 仍需覆盖各实际模型、档位及优先级路由的原生参数实测。
- 验证：TypeScript 类型检查通过；7 组 Vitest、410 通过、1 项原有跳过，包含实际隔离 HTTP 配置保存/读取、普通与复杂专业任务继承 Agent 默认、临时选择保持后台默认、历史回执、模型选择器和 AI 页面最后区块的渲染结构；真实 AGY/Codex 目录与 AGY 原生推理另行实测。没有对生产 Bot 配置、服务或交易数据进行修改；未部署、未完成浏览器视觉验收、未启动 L2/L3 完整 CLI。状态 CODE_DONE 表示本批源码交付，后续实际运行验收仍须完成。
- 下一集中范围：完成 01/28/29/31 与 23/24/16 的实际执行契约、难度/亲和路由及动态配置消费，并推进 38 旧配置迁移（先核对用户已选模型与实际目录；正式环境变更须按部署授权）。再接入两个完整 CLI 工作区执行；不新建配置中心、Agent 或队列。

### 12.5 A0 第三批 / A 批次实际交接（配置消费、任务路由、工作流版本）

- 新增 server/agent-execution.ts：执行意图由可信业务调用者提供结构化任务事实，难度与 L0～L3 正交。已有通过验证的确定性工作流且输入齐全优先 L0；主观判断/未明确需要代码为 L1，始终保持 Agent 默认模型；新方法/代码缺口 L2；独立复核 L3。缺数据、配置、服务、网络、额度和登录故障返回阻塞，不升级为 Coding Agent。未接入自动语义分类模型。
- CLI 资源调度实际消费 cfg.cliExecution：OpenAI/Codex、Google/Gemini、xAI/Grok 依据模型目录 provider 或明确模型家族识别，OpenAI-compatible 不等于 OpenAI。Grok 读取任务映射，默认 AGY；未知供应商可由可信调用者显式指定引擎，其他供应商的可配置映射界面仍未实现。读取实际实例状态、目录、模型档位；首选不可用时只选择已配置的另一 CLI 同难度资源且 fallback 开启。没有配置则返回明确原因，不填充硬编码模型。仅启动前备用选择，执行中接续与 escalation 开关消费归后续 CLI-26/30/32。
- H-CLI-01 部分实际接口：现有 POST /api/bots/{botId}/tasks 可传 executionIntent（例：{"taskType":"python","needsCode":true,"scope":"multiple_files"}，可选 difficulty、engine、capability、failure 等，以 executionIntentSchema 为准）。沿用既有 owner/admin 路径，不扩大 Bot API 权限。L1/L2 返回 201 与 execution 计划及实际 task/thread，随后使用原消息发送接口或运行器启动该线程；L0/L3 返回 409 与计划，要求调用原工作流/协作入口，不冒充已执行。阻塞亦返回 409，无任务假成功。现有普通任务创建行为保持不变。计划任务默认不切换当前会话；任务存储 nativeExecution 记录配置快照与 Agent 原始选择，实际 thread 模型独立覆盖，不更改 Agent 默认。beginTurn 对计划线程不采用普通聊天模型 healing、quick model、自动 effort、通用备用模型；若显式改动计划线程选择，要求重新规划。跨实例沿用 Ask 边界，未扩大权限。尚未完成完整内部业务调用、task_id 幂等、研究目录/预算/产物/回执和自动结果回传；不是 H-CLI-01 完整交付。
- CLI-15/19/16 部分：复用现有 Skills/Skill Burger 的 workflow.json 和 sha256 revision；运行与恢复时在现有 history.json 保存实际版本。确定性工作流需当前启用、同 Agent 有该版本成功运行证据（不把旧无版本历史或有 AI/委派步骤的流程标记为 L0）；旧版本更新后不继承成功证据。run_workflow 接受可选 version，防止意图已选版本却执行新版；无新能力库或数据库。真实文件步骤通过既有执行器测试，实际写入并读取 result.txt，无新增模型调用。自动无模型 L0 定时入口、跨市场 Python 能力注册、不可变历史版本保留仍待 CLI-15/19/17/18，不能把仅判定 L0 视为完成端到端。
- CLI-38：新增 scripts/plan-agent-model-migration.ts 只读核查，以及 roleBudgetBindings 清除冗余字段函数；保留角色/市场/预算。实际正式环境核查 12 条绑定均待清理；6 个持久默认与 newThreadModel 不一致：两分析分别建议已有 Hydrogen High/Low，两审批 Hydrogen Medium，两新闻已有 Grok 4.7 新会话选择（目录缓存未确认，须实时确认）；不得从历史会话猜测，不写死替代模型。尚未应用任何正式配置迁移。
- 验证：TypeScript 类型检查通过，7 组 51 项定向测试通过；模型快照调整后 4 组 22 项复测通过（有重叠，非额外 22 项独立测试）。真实隔离 HTTP 验证配置保存、任务创建、使用仓库自带 Codex fixture 完整会话驱动发送并收回工具活动、保留 Agent 原模型与已选档位；实际文件工作流执行验证；正式环境仅只读迁移检查，未调用真实云模型做本批完整执行，未部署。CODE_DONE 为 CLI-24/28/29 的当前基础实现，自动研究仍未调用新路由；CLI-01/15/16/19/23/31/38 保持 IN_PROGRESS。
- 下一集中范围：在现有可信 Agent 工具及内部量化入口接上实际 dispatch（CLI-01/02/03/04/05），复用现有目录/研究产物，提供真实工作区、两 CLI 写代码与运行、取消/接续和结果验证；推进可执行能力版本及无需模型的 L0 入口。L3 复用已有 coordinate_bots；不新建 Agent 或队列。正式迁移随授权部署核对用户原选择。

### 12.6 原生执行第一批交接（Agent 主动调用与结果回传）

- 复用现有 agents.start_thread 和 /api/internal/threads，新增可选 execution_intent（HTTP 内部字段 executionIntent），采用原 executionIntentSchema 与同一 planAgentExecution 解析；不新增 Agent、队列或执行服务。例：start_thread(title="研究新因子",message="完整任务说明与完成条件",execution_intent={"taskType":"quantitative_research","novelMethod":true})。不可同时传 model_selection。显式 engine 仅用于确有明确引擎要求的任务，默认按 Agent 模型亲和。结构化意图由 Agent 自己判断并提供，非固定角色调用 CLI。
- L2：自动使用既有 report_back 与 coordinateBots 自有子线程机制；在实际 enqueue 之前将 nativeExecution 与所选模型/effort/variant 持久化于原 task。继承原 Agent 身份及现有权限/工作目录逻辑，复用既有队列、sendTurn、协作回执和父线程自动 resume；保持 Agent 默认模型与用户当前会话不变。原有外部 API 隔离、selfThreadRefusal、工作目录及权限继承规则保持；不允许由子任务递归无限开任务。普通 start_thread 语义不变。
- L0/L1/L3 返回 action 与执行计划，不创建 L2 子线程；模型收到使用 run_workflow、继续自身推理或 coordinate_bots 的提示。此为路由消费及原生 L2 入口，不等于自动无模型 L0 或 L3 独立验证已经完成。L0 实际执行需原工作流入口；内部自动专业研究入口仍未接入。共享项目工作区沿用原 handoff 规则，私有研究冻结数据、产物文件传递、预算与业务回执仍需实现。已有取消/停止与会话恢复机制被复用，但此次未完成新增场景的真实取消/跨引擎接续验收。
- 验证：TypeScript 类型检查通过；4 组 66 项定向测试通过（含新 Agent 原生委派 E2E、上一批任务创建、普通 start_thread 边界、工具调用）；加强 E2E 断言后单项复测通过，父线程实际接到测试 Codex 返回文本 done from fake codex，而不仅是任务状态变化。现有工具目录 golden/预算重新测量，缩短新增工具说明并显式更新超出原 2% 范围的基准；3 组 129 项协议与会话预算测试全部通过，未取消预算约束。合计 195 项不同定向测试，另有 1 项重叠复测。
- 实际运行环境只读核查：系统 Codex CLI 0.172.0；生产 AGY 实例的显式路径 /usr/local/bin/antigravity 实际为 1.5.20，已安装的托管版本为 1.5.25，但生产实例尚未切换；生产 config.json 尚无 cliExecution 配置。真实云模型隔离工作区验收的工具调用被环境安全检查阻止，未尝试绕过，不能将 fixture 的成功当 E01/E02/E18 实际验收。未修改生产账号、模型配置、任务、交易权限或服务，未部署。
- 状态：CLI-01/02/03/04/05/11/16/27 仍 IN_PROGRESS（真实 Agent 自主发起的通用 L2 调用链代码及 fixture 回传已通，AGY 路由复用现有完整驱动但未实测）；CLI-06 等仍待接入。下一集中范围：研究 worker 内部调用/冻结数据/原有 Python 实验执行及结构化结果回传，沿用现有研究目录与预算；两 CLI 真实工作区验证、文件产物与取消/恢复；无需模型的成熟能力执行入口。上线前在现有 AI 设置配置真实 CLI 档位并核对 AGY 实际运行路径，不擅自指定模型。

### 12.7 量化研究第一批（双市场冻结输入、源版本选择与复用）

- 复用原 adaptive_research_experiments、研究任务记录、ArtifactStore 与 ResearchProcessRunner，未新增数据库/服务/执行器。共享 reusable_scripts 与 verified_script，候选限同账户、市场、研究主题及历史截止时点的已完成实验，排除隐藏记录、不可读或被修改的源码，保留原始 SHA-256、父实验、因子/周期和研究目标；不复用旧收益/结果。美股核对同一 instrument、因子集合及参考资产范围，使用 report.experiment.dataset 的原始 Python 数据哈希，不将平台策略回测哈希混为 Python 证据；当前仅市场内同账户复用，跨市场共用程序接口而不任意跨市场套用代码。
- 加密新冻结上下文含 script_selection_contract=2。有适用候选时先由原研究 Agent 作 L1 选择（ExperimentSelection），复用分支不要求再生成脚本，直接读取验证过的原始版本并调用现有 Python 运行器；确需新方法时先记录理由，再生成新源。没有候选时保留原单次生成路径，避免无意义额外推理。选择、代码准备、实验派发及回执沿用 WorkflowJournal；旧冻结上下文/旧 pending 合约保持兼容；没有新建 L0 服务或任务队列。复用后的策略仍由原平台独立回放，不是批准实盘。
- 美股 Python 数据集在专业推理前完成冻结并通过原 lease 更新入口保存 python_dataset；实验复用同一清单，结果保留 code_hash、source_mode、source_experiment_id；实验库详情优先展示 Python 数据集而非独立回测数据。已有版本时模型选择复用或说明真实方法缺口；确需新源才再推理，累计原有 token_budget；专业回执在实际返回后持久化。美股完整断点恢复仍未实现。
- 记忆：现有 GBrain 研究记忆 payload 增加经过实际实验回执佐证的 script_versions（实验 ID、代码及数据哈希、来源版本），现有读取/投递通路消费该字段；不改变已有记忆开关、TTL 或历史记录，不宣称远/长/中/短四层记忆或远端 GBrain 实际投递已经完成。
- 验证：原 68 项 Python 测试及新增 1 项源码复用回归全部通过；使用现有非 root Python 子进程运行器实际运行三次合成输入，相同源码哈希、不同冻结数据哈希，mean 分别 3、15、40，源码变更后排除旧版本；数据库候选行在此独立验证中为 mock。真实数据库只读查询两个市场均成功，检查所选近期历史任务范围内可复用版本各 0，没有运行生产研究任务或写入生产记录。未验证真实 Agent L1 选择响应，也未验证两市场真实回测。
- 明确未完成：自动量化 worker 的完整 L2 CLI 执行仍不能通过现有外部 professional-tasks 受限推理入口获得任意 Shell 权限（保留现有边界）；当前新源码生成仍沿用原专业结构化推理，不是完整 CLI 自主写文件/运行/修错。原生 CLI 工作区接续、任务取消联动、自动零模型 L0 调度、四层 GBrain 记忆与真实双市场验收均待后续。CLI-06/07/08/09/17/20 置 IN_PROGRESS，CLI-01/04/05/15/16/19 保持 IN_PROGRESS。未部署、未修改生产模型、交易数据或权限。
- 下一集中范围：将可信内部研究任务与前批已实现原生 Agent CLI 会话连接，复用冻结文件/现有运行器进行真实研发—运行—修正—回执；将已验证脚本作为可直接执行能力，提供确定性参数入口、取消与版本证据，逐项完成 E01～E05、E08～E11。保留现有生产权限边界，不将普通外部 Bot API 扩展为任意命令执行入口。

### 12.8 P0 集中收口：研究 Worker 原生 CLI 桥接及记忆分层基础

- 统一原有 professional-tasks 任务及回执协议：新研究上下文 script_selection_contract=3，L1 选择研究计划与已验证脚本或说明方法缺口，新源才调用 research_code 能力及 research_input（冻结数据 ID、hash、account、training_cutoff）。加密 Worker 与美股 Worker 均接入；旧冻结上下文继续兼容。CLI 资源读取全局设置，原 Agent 模型不改写。当前源代码任务默认采用既有复杂专业任务预算，独立三难度研究分类仍待进一步收口。
- 研究 CLI 工作区复用 ensureTaskWorkspace，复制既有冻结 dataset.json，保留独立工作目录及输入哈希；完成后读取实际 research.py 而非聊天文本作为源码回执，仍由原 Python 实验执行器及独立回测验证。读取范围限真实冻结产物；不变更交易权限。沿用原 professionalTask 和 nativeExecution 快照；新增取消入口，明确取消/超时可请求中断，旧 Worker 失去租约不杀死可能被新 Worker 接管的同一任务。取消、跨引擎接续、真实用量及自动升档尚需全链路验收。
- 研究代码入口仅限已有 owner delegation 生效的本机非代理 HTTP 请求、已有 research 角色绑定及已认证 Bot API key。没有自动打开通用所有者权限。正式环境两位研究 Agent 的 actsAsOwner 均为 false，cliExecution 尚未配置；当前生产无法调用新增研究代码路径。上线前优先考虑复用现有可信量化内部服务身份的专用授权路径，而非将普通外部 Bot API 提升为任意命令入口；保留现有交易与外部 API 权限边界。未修改正式配置。AGY 生产运行路径仍待核对升级。
- CLI-23：在已确认的全局设置→AI→CLI 能力配置增加其他供应商可选默认 CLI（空值不自动猜测），兼容原配置；路由使用模型供应商/明确模型家族与用户配置，不将 OpenAI-compatible 当供应商。CODE_DONE 为源码级交付；真实账户全量执行验收仍待完成。
- CLI-07/20：现有量化记忆读取给经过原 proof 核验的研究/反思观察标记 MEDIUM_TERM，仅独立 SUPPORTED 验证证据标记 LONG_TERM。新研究记忆 payload 通过原 outbox 携带分层信息；短期引用原研究任务、冻结数据、WorkflowJournal，不复制存储、不引入新 TTL。远期跨市场归纳、长期记忆持久更新及实际 GBrain 写入/后续召回仍未完成；不得把层次标签当完整四层记忆验收。
- 验证：TypeScript 类型检查通过；最新 6 组 Vitest 321 通过/1 跳过，另外先前 5 组 39 通过（有重叠，不相加）；70 项 Python 回归全部通过。新增 research-cli.e2e.test.ts 启动真实隔离 HTTP 服务及仓库 Codex fixture 驱动，覆盖原有 owner grant、实际研究输入文件、真实工作区源文件回传、重复请求、默认模型保持、输入篡改拒绝及撤销授权后的访问拒绝。此处 CLI 是合成测试驱动，不是真实云端模型；尚无 AGY/Worker/真实双市场回测端到端通过证据。生产服务未部署、未改账号权限、未写交易/研究数据。
- P0 剩余父任务仍按真实缺口标记 IN_PROGRESS 或 DESIGN_READY：CLI-01/02/03/04/05/06/07/08/09/11/15/16/17/18/19/20/25/26/27/30/31/32/38 等。下一批以专用可信内部研究执行路径、真实双 CLI 验收、已验证能力 L0 直接运行、四层记忆与实际失败接续为主，不再重复新增通用框架。

### 12.9 P0-A/D 集中收口：可信研究服务入口、三难度与失败源码接续

- 复用原有 Professional Task HTTP 入口和已经部署在 Node/量化 Worker 两侧的 QUANT_ENGINE_TOKEN。专用研究请求仍须原 Bot API key、research 角色绑定及本机非代理 HTTP；Worker 只向 HTTP loopback 地址发送服务凭据。该凭据不打开 Bot API 的通用 actsAsOwner，不用于普通外部消息。任务记录 researchService 标志，仅内部研究运行期间使用原生 CLI 工作能力；保持原 Ask 审批及本机工作区，限制业务工具、连接器和远程计算机，不扩展实盘权限。原显式 owner 路径兼容。普通推理、原外部 API 不改变。
- 新冻结上下文 script_selection_contract=4：研究规划选择 cli_difficulty（normal/medium/complex），两市场均将难度传到统一 CLI 资源解析；professional complexity 仍表示原模型调用预算，不引入重复模型配置。旧冻结上下文和 pending 哈希兼容。未选难度时保留原 complex 兼容默认，不写死模型名称。
- 加密研究中已确认的代码/结果契约失败可携带同一 job、account、dataset/hash 的 previous_task_id 和 previous_code_hash。Node 从既有已完成源码回执复制实际版本到新任务的 research.py，前次任务文件及冻结数据保持不变；跨研究任务或哈希不符不允许接续。失败诊断沿用实验回执和 journal。运行时不可用等运维失败不误判为代码缺陷。新任务仍按现有资源可用性及首选/备用配置路由，具备源码跨资源接续的基础；真实 AGY、运行中切换、模型自动升档和美股完整多轮失败修正仍未验收/完成。
- CLI-04 源码完成：真实隔离 HTTP/文件工作区验证已覆盖冻结输入、源版本复制、旧成果不变、当前成果回传；CLI-26/32 进入 IN_PROGRESS。完整 session 恢复、跨引擎实际执行、用量/预算、L0 自动能力、GBrain 四层、历史模型迁移等仍按原父任务状态保留；不增加父任务。
- 验证：TypeScript 类型检查通过；5 组 42 项 Node 定向测试、72 项 Python 回归测试全部通过。隔离服务 E2E 使用仓库 Codex fixture 驱动，验证无通用 owner 授权的本机服务请求、错误凭据和代理请求拒绝、实际中等档位选择、真实源码文件复制及修订、原始成果保持。未调用真实云模型或生产交易/研究任务。
- 部署核查（只读）：Node 与 Worker 现有 QUANT_ENGINE_TOKEN 均已配置且一致；Node 未配置 RESEARCH_ARTIFACT_ROOT，Worker 使用 /var/lib/openmausbot/quant-research-experiments；当前运行中的 research Worker 的 QUANT_PROFESSIONAL_BINDINGS 根键仅 US_EQUITY，缺加密 research 角色映射；全局 CLI 档位仍需实际保存。部署前须给两服务设置同一现有数据根目录并补齐原角色绑定，核对 AGY 运行版本及用户原模型选择。不修改现有生产服务环境和账号授权。本批未部署。
- 下一集中任务：CLI-15/16/17/18/19 的成熟能力注册、参数化及无模型 L0 实际调度；CLI-07/20 的真实分层知识读写和远期归纳；CLI-05/26/30/32 的实际取消、失败后有界升档/跨资源接续及使用量；CLI-38 的配置迁移验收。以实际业务结果为完成标准。

### 12.10 P0-B/C：研究能力版本注册、明确参数的 L0 复用与证据记忆

- 完成的 Python 实验在原 artifact_manifest_json 记录 research_capability_v1：同一市场、输入签名、原研究计划（加密）或研究 DSL（美股）。源码仍由原 source_archive/research.py 和 code_sha256 管理，数据及结果保留原独立哈希；只在原实验真实完成时注册。旧无能力描述的实验仍可供 L1 判断后复用，不假设有完整可直接执行的计划。
- 原 research-submit / equity-research 提交的 request 增加可选 capability_experiment_id（Python 研究模式），由调用者或已明确版本的调度模板传入；未指定不改变既有自主研究选择。按原同账户、市场、时间因果、源码验证及历史删除范围检索精确实验 ID，匹配研究目标、因子/周期、成本与风险、数据结构等输入签名。允许新数据窗口，不复用旧结果。签名不符或旧版本不可用明确失败，不以相同课题名称自动猜测。新加密冻结上下文 contract=5，兼容既有 contract 1～4。
- 显式选中的加密能力在 PLAN 前直接保存 CAPABILITY_REUSE 并调度原 Python 实验（L0），之后仍按既有 L1 策略判断/组合回测；显式美股能力直接用已验证源版本和原研究 DSL 执行、独立平台重放，不调用模型规划。原回测边界不变，绝不自动发布为实盘策略。新实验记录父版本和 L0 执行证据。此为量化能力入口，不等同通用 Skills 自动注册、UI 选择与定时模板自动绑定全部完成；CLI-15/16/17/18/19 保持 IN_PROGRESS。
- 记忆：保留原任务短期、实验中期引用；训练总结优先实际已测试规则的摘要，现有记忆关联能力版本与执行级别。长期识别不再仅凭 SUPPORTED 标签，须真实独立验证证据。美股具备真实已完成、qualified、预先保留的未来 OOS 验证且计划、窗口、策略及数据哈希一致时，通过原 publish_research_memory / adaptive_remember outbox 保存 LONG_TERM，保留观察指标及来源，不等同盈利/实盘审批。既有远程投递保留本地真实 verification_status。远期检索按已有已验证记忆中同一方法的非重叠独立窗口产生证据引用归纳，仅为参考性组合，不生成盈利结论、不写入未确认跨市场长期规律。现有记忆权限、TTL 策略和回执体系不变；跨市场远期持久化、完整 GBrain 远端读写/后续召回仍待验收，CLI-07/20 保持 IN_PROGRESS。
- 验证：75 项 Python 回归全部通过，TypeScript 类型检查通过。新增版本参数匹配及加密显式 L0 分支绕过初始模型的测试（调用边界 mock）、独立 holdout 证据与非重叠窗口归纳测试。实际非 root Python 子进程使用同一代码在两个合成数据集上得到均值 3 和 15，源码哈希相同、数据哈希不同、执行阶段零模型调用，数据库候选行使用 mock。正式数据库两个市场历史脚本查询成功但抽查符合条件的版本仍为 0；现有记忆 43 条（SUPPORTED 15、PROVISIONAL 28），没有 qualified 的已完成美股留出验证。读取 /etc/openmausbot/quant.env 时记忆开关关闭、GBrain MCP 地址未配置；未验证远程实际写入、未生成虚构验证记录。正式数据只读，未部署。
- 下一集中范围：先完成通用 Skills/定时模板的 L0 自动执行及两市场真实能力闭环，继续四层记忆可靠远端写入/回读与远期知识持久化；同时收口 CLI-05/26/30/32 的实际取消、有限升级与跨资源接续，CLI-25/31/38 的真实资源配置/迁移。没有新增父任务。

### 12.11 P0-D：有界源码修复、配置驱动升档及终态用量

- 新冻结研究上下文 contract=6；保留旧 contract 1～5 及其 pending 上下文。现有 research_code 路径通过 previous_task_id / previous_code_hash / repair_failure 表示已确认的源码契约失败，capabilities 查询由原任务记录解析 revision_of，复用统一配置与模型目录。仅现有可信内部量化服务请求可触发此自动修复路由；保留已有手工源码接续兼容行为。不增加新服务、配置文件、队列或模型真源。
- resolveResearchRevision 保留前次 Agent 身份、实际引擎及难度快照，消费全局 escalation / fallback 开关。仅确认代码语法、源码执行政策或结果契约失败可自动升档；通用进程失败可能是环境故障，不作为自动升档证据。选用用户配置且实际可用的后续难度资源，不选择未配置模型；同一修复链最多自动升档一次（escalationUsed 持久记录），同一前次任务仅允许派发一个自动修复任务。首选不可用时按现有备用开关选择已配置引擎，不盲目提升网络、登录、缺数据、配额或环境故障。保留原研究任务、冻结输入、源代码及独立运行回执，修复使用新尝试线程。真实运行中引擎故障的中断及跨 CLI 接续仍待完成，不宣称当前已实现全部运行期 fallback。
- 加密新研究路径消费上述修复证据；美股新生成源码若平台真实实验产生明确源码契约错误，在原冻结数据、原研究定义和剩余预算内执行最多一次源码修复，并记录父实验及前次实际失败回执。旧源代码和数据不修改，仍由原 Python 执行器和平台回放验证。美股 Worker 完整故障恢复仍未完成。
- native_research_receipt 区分真实供应商 input/output 用量和缺失时的 reservation estimate。终态失败、实际模型不匹配、预算超额保留实际回执和用量；加密既有 journal 记录 MODEL_TERMINAL_FAILURE、关闭已确认的 pending 并累计本轮用量，美股原 professional_receipt 保存失败证据和累计用量。传输不确定或等待授权仍不冒充已确认终态，不新增自动重派发。CLI-05/26/30/32 保持 IN_PROGRESS，尚缺真实双云模型、运行期取消与接续验收。
- 验证：5 组 43 项 Node 定向测试及 76 项 Python 回归全部通过；最终 TypeScript 类型检查通过。真实隔离 HTTP 服务使用 Codex fixture 验证实际源文件接续、medium→complex 已配置档位、同一链不可重复升级、重复派发拒绝；备用引擎及开关用路由单测验证。未调用真实云端模型、未真实执行完整双市场修复工作流或正式交易。
- 更正 §12.10 静态环境核查：实际运行中的 research/memory Worker 均启用 ADAPTIVE_MEMORY_ENABLED 且已有 GBrain MCP 地址；隔离只读调用真实 MCP recall 成功、返回 0 条匹配事实；业务层 CRYPTO 返回本地 5 条、US_EQUITY 返回本地 1 条，remote 均 NO_VISIBLE_MATCHES。本批未写远端记忆或修改权限；下一批须核对远端事实 ID/实体/来源及索引，完成真实回读。系统 Codex CLI 0.172.0、AGY 1.5.25；全局 CLI 档位仍为空、Node 共享产物根目录尚未配置、Worker 加密 research 绑定仍缺，待部署配置与真实执行验收。
- 未新增父任务。下一集中范围优先解决上述现存环境缺口、真实双 CLI 执行与记忆召回；通用 Skills L0、定时模板和配置迁移仍在原任务台账。未部署。

### 12.12 P0-C/E：实际 GBrain 可见范围及角色模型迁移准备

- 实际运行的记忆 Worker 配置只读复核：43 条 adaptive_remember 投递记录为 succeeded；当前两组有远端 ID 的实体分别关联 42、1 条本地记录，按实体精确 inventory recall 与语义 recall 均返回 0 条，未报告降级。现有量化写入使用 private，原 GBrain 上游契约（QUANT_MIGRATION_PROGRESS S11/G03）明确远程 recall world-only。实际 MCP tools/list 暴露 context_pack、correct、delta、entity、forget、recall、remember、request_tools、synthesize，未发现明确授权的私有事实读取工具；独立只读库存连接未配置。不能将 0 条匹配解释为远端数据丢失，也不能将已提交写回执当作私有事实回读成功。保留私有写入与原权限，不通过特权 CLI、数据库库存或改公开可见性绕过。真实私有远端回读仍阻塞，CLI-07/20 保持 IN_PROGRESS。
- 消除三处重复远端匹配逻辑：research / equity / analysis-decision role memory 共用 recall_linked_evidence，仅查询已有远端 ID 的实际实体；同时匹配 source、entity_slug、fact id、有效状态，修正原加密排名对数字/字符串 ID 的不一致。保持原账户、截止时间、实际业务证据核验和本地内容真源；明确 remote_visibility=WORLD_ONLY、evidence_source=LOCAL_VERIFIED_EVIDENCE，不将本地事实冒充 GBrain 返回结果。无远端 ID 不发送无意义请求。真实业务回读：加密 5 条本地、美股 1 条本地，远端均 NO_VISIBLE_MATCHES。
- 复用 scripts/plan-agent-model-migration.ts 增加 --write-role-bindings <new-output-file>，只导出角色、市场及原预算，使用新文件独占写入，不覆盖正在运行的配置或 bots.json。以真实生产配置导出到临时隔离目录并比对：12 个角色的市场与全部预算完全保留，旧模型/强度等字段全部剥离，重复导出拒绝覆盖；临时验证产物已清理。实际默认模型迁移仍需用户确认原保存选择：6 个 Agent 的 newThreadModel 与默认不同，其中两个分析 Agent 默认 Flash 不在缓存目录中，保存的 Hydrogen high/low 在缓存中可用；两个审批 Agent 仅强度差异，两个新闻 Agent Grok 目录未经确认。不自动修改任何 Agent 默认值，也不把缓存目录当作当前在线可用性证明。CLI-38 保持 IN_PROGRESS。
- 实际环境文件核对：研究 Worker 的 quant.env 只含 US_EQUITY 六角色，根级六角色缺失；美股 research 使用本机 HTTP 8800。Node 当前加载 quant-bot.env 与 gbrain-shared-runtime.env，研究 Worker 加载 quant.env 与 gbrain-quant-runtime.env；Node 未加载 RESEARCH_ARTIFACT_ROOT，Worker 路径为 /var/lib/openmausbot/quant-research-experiments。正式部署时复用已有 Bot API 角色身份补全根级角色入口及共享目录，保留两市场现有映射；未重置 API key、未编辑正式环境、未重启服务。
- 验证：77 项 Python 回归全部通过、TypeScript 类型检查通过、真实现有角色预算导出比对通过、真实 GBrain MCP 只读核查通过。未执行远端记忆写入、真实云模型 CLI 或生产交易；未部署。下一集中重点为已确认的模型默认迁移、CLI 全局档位与角色/目录部署配置，以及 GBrain 原生所有者授权的私有记忆回读契约；继续通用 Skills L0 和大总管业务闭环，不新增父任务。

### 12.13 P0-B/C：定时研究成熟能力自动复用与新版 GBrain 原生授权适配

- GBrain 版本核查更正 §12.12：正式容器 gbrain --version 为 0.60.802.0；服务器源码 /app/gbrain/source-code 与 fork origin/master 均为 bcada24254f6bca50be203140ff8ac60c1a55c67。该仓库当前默认分支 master，未擅自改分支。新版本 src/core/search/private-visibility.ts 的 worldOnlyFacts 与 src/core/ops/facts.ts 已支持原生 owner 私有事实读取（0.60.623.0 起），docs/guides/access-designations.md 还明确逐凭据 private-facts granted-sources 授权，受来源、页面、读者及其他原生限制。后者不会读取没有可核验页面的私有事实，不是任意私有事实读取授权。旧 0.60.411.0 world-only 结论不适用于全部新版授权上下文。当前研究凭据的实际精确实体读取仍返回 0 条，未确认其 private-facts/owner 授权状态；不推断记录不存在，不自动授予更宽的读取权或改写可见性。
- OpenMausBot 共用 recall_linked_evidence 按已通过本地证明校验的实体、来源、事实 ID 识别实际返回的 private fact，remote_visibility 改为 PRIVATE_MATCHED / NO_PRIVATE_MATCH_OBSERVED / NOT_QUERIED；不再将所有远端调用硬编码 WORLD_ONLY。未返回私有匹配不能证明凭据无权，实际业务证据正文仍来自已验证本地记录，不宣称本地内容是 GBrain 回读。现有私有写入、账户权限、事实和历史证据不变。CLI-07/20 保持 IN_PROGRESS，真实私有回读与写入闭环仍待原生授权及验收。
- 自动研究复用：同一 selected_capability 兼容显式版本选择，同时由现有 AUTONOMOUS_PLAN 触发自动匹配，现有已验证源码索引恰好有一条 SUPPORTED 实验且研究参数、数据模式、成本/风险、市场与能力签名完全相同时，自动选择 AUTONOMOUS_EXACT_MATCH；多候选、不同输入、缺少能力描述、未支持结果及人工研究不自动猜测。加密排除复核反馈任务；原加密定时研究调度无需新增配置或队列，美股自主研究提交保存原生 trigger 标记。真实执行仍走原冻结数据、verified_script、Python 子进程和平台独立回放，不复制历史收益、不自动批准实盘。加密首次实验直接 L0，之后的策略选择仍可使用 L1；美股明确记录能力复用分支零规划模型调用。通用 Skills/其他定时任务尚未全部完成，CLI-15/16/17/18/19 保持 IN_PROGRESS。
- 验证：78 项 Python 回归通过（新增自动复用唯一匹配测试，更新现有 GBrain 匹配测试覆盖实际 private 字段）；真实运行 GBrain 版本、fork 最新提交、现有授权凭据只读 recall 核查完成。新版 GBrain 未作源码修改、未更改授权，实际私有事实召回仍为零；未派发生产自主研究、未启动真实 CLI、未部署。生产共享研究目录、加密角色入口、六个 Agent 默认选择与 CLI 档位的正式配置迁移仍须在部署/用户确认后执行。
- 后续集中范围：先用 GBrain 现有原生授权配置与实际历史事实核对，避免开发重复权限层；完成已确认的 Agent 默认选择、CLI 资源与角色目录部署迁移，再做真实双市场研究、CLI 和通用 Skills 端到端验收。没有新增父任务或新服务。

### 12.14 全部剩余父任务集中收口：执行证据、能力状态与双市场历史接口

- CLI-01/11/13/21/22：复用原任务 wire projection 增加 executionSummary，Agent 对话展示实际已保存的 L1/L2/L3 执行级别、难度、引擎、模型/强度、专业终态、供应商返回用量、备用与升档来源；不将内部请求、结果、provider cursor 或服务身份暴露给客户端。无真实专业终态的普通任务不推断成功。任务新建响应读取已持久化快照。现有 Skills 列表展示当前版本哈希、当前可见近期成功/总运行次数，以及当前 Agent 的真实确定性验证状态；仅同版本、同 Agent 的成功运行可作为 L0 证据。修正原确定性判定遗漏主观 check 和交由用户计算机判断的步骤，复用同一判定逻辑，不另建能力库。
- CLI-06/09/13/17/19/21/22：研究记录接口投影原实验归档的能力描述版本、父实验、复用来源及已记录的 source_execution（实际模型、CLI 难度、引擎、强度、用量依据）；原 Python 实验室展示能力签名及版本，原美股研究报告补充实际 CLI 与复用回执。不编造缺失字段、不把计划选型冒充实际模型。保持原研究历史、源文件下载和日志展示。
- 真实只读验证发现共用研究历史和 Python 实验室接口仍默认使用 CRYPTO 账户归属谓词，导致美股历史 404；统一这两模块的现有账户归属查询为按真实账户市场解析（market_type=None），保留原用户/账户/任务条件，不扩大跨账户访问。仅加密失败任务使用其原 workflow resume 状态。复测真实生产数据库：CRYPTO 历史详情正常、列表30条、Python实验25条、实际源码预览成功；US_EQUITY历史详情正常、列表7条、Python实验0条。只读验证源代码，不声称线上接口已部署。
- 验证：TypeScript 类型检查、7 组24项 Node 定向测试（含隔离 CLI HTTP/原协调器回传、真实文件 workflow runner、wire 摘要及 skill routes）、78项 Python 回归、前后端构建全部通过。前端构建原有大 chunk 提示；未浏览器实际验收。真实云端两 CLI、独立审批复现、私有 GBrain 回读、生产双市场研究与复用仍无新增通过证据。
- 本轮覆盖全部剩余父任务的收口核对，不将范围覆盖当完成。CLI-13/21/22 从 DESIGN_READY 进入 IN_PROGRESS；父任务 CODE_DONE 仍10项。以下是现存实际验收缺口，不另增父任务：

| 收口组 | 未关闭父任务 | 尚缺的实际结果 |
|---|---|---|
| 执行核心 | 01/02/03/05/25/26/27/30/31/32 | 已配置真实两CLI完整会话，实际命令/文件修复、取消停止、用量与档位核对、有界备用切换及原身份/成果接续 |
| 自主研究 | 06/08/09/17/18 | 双市场真实冻结数据实验、平台独立回放、失败修复、成熟能力注册及下一任务复用；美股当前无Python实验 |
| 记忆与能力 | 07/15/16/19/20 | GBrain原生授权的私有回读、长期/远期真实归纳；通用Skills真正零模型执行、定时模板、不可变历史版本及经验关联 |
| 协同与审批 | 10/11/12 | 大总管真实CLI子任务、各角色实际任务、另一Agent独立执行/复现并返回证据，不以模型意见替代平台验证 |
| 展示与统计 | 13/21/22 | 浏览器实际验收、真实执行级别及累计用量/CLI调用/复用率（含失败/取消），现有Skills/Python页面实际操作 |
| 迁移与交付 | 14/38 | 已确认模型默认选择、原角色预算迁移、两服务共享研究根目录、完整双市场角色绑定、实际CLI全局档位及AGY运行路径，授权部署后核验E01–E20 |

- 未部署、未更改正式模型、授权、交易权限、策略或数据。源码任务与真实验收不能互相替代。GBrain 0.60.802.0 原生支持授权私有读取，但现有凭据没有匹配事实的最新证据，仍待原生配置核实。CLI 全局资源及服务目录/角色绑定仍需正式配置迁移，不能凭空填入用户未确认的选择。

### 12.15 A 组十项执行核心：精确资源快照、启动恢复及真实中断契约

- CLI-01/27/31：现有 professional-task.v1 增加可选 expected_selection（instance_id、effort、variant），Worker 查询能力后固定完整选择，POST 发现同名模型的账户或强度已变化时在执行前返回 professional_selection_changed；旧调用者仅 expected_model 仍兼容。实际回执及 pending journal 恢复时核对保存的选择，旧 journal 兼容。L1 专业任务及 L2 固定计划在 beginTurn 保留完整实例/模型/强度快照，不再由普通聊天快速模型、动态强度、自动额度接管或同伴额度重发偷偷替换。部署时先升级 Node 兼容入口，再升级 Python Worker，避免新 Worker 请求旧服务的 strict schema。
- CLI-25/26/32：复用现有 limitTakeover.holdOn（模型、账户、额度、已知登录失效及现有有效期），在路由与实际启动时识别真实已知资源阻塞。非专业、非外部受限的普通 L2 任务可以在 driver 的 TurnNotStartedError 明确证明未提交且现有备用策略开启、原计划允许、另一 CLI 同档位可用时，复用原 startup recovery 分支切换一次；同一线程、工作区、原 Agent 身份、原消息与原协作回调保持，记录原 selection/fallbackFrom，显式引擎不自动切换，旧无授权快照不推断允许，已切换一次不继续循环，不触发普通聊天的自动恢复回切。执行已开始或状态不确定不自动重跑。专业任务继续固定原请求及回执，未实现运行中跨引擎无损接续，仍通过既有已确认源版本的修复入口完成后续尝试。
- CLI-05：取消路径保留取消期间最新的已持久化用量，不用旧任务快照覆盖；终态处理复用已有 provider event.usage 或运行时最近报告的用量（未知仍未知），取消终态可补记迟到的实际用量。实际隔离 HTTP 服务新增取消集成验收：冻结研究数据、挂起 Codex 测试驱动的下一次 turn，等待实际命令活动出现，调用取消接口，确认发出 turn/interrupt RPC、持久终态 professional_research_cancelled 及原强度，未模拟为云端真实任务。既有六角色/两档位服务重启恢复回执验收通过。
- CLI-30：保留已实现的来源错误驱动有界升档机制，与账户、配额、网络故障的备用路由分离，不因运行环境故障提高思考档位；本批未新增自动升档次数或模型选项。
- 验证：13 组 574 项 Node 测试通过（Codex driver 350、AGY native CLI driver 45、AGY 专业14、额度/账户/HTTP/模型/回执等165）；单次工具调用115秒超时后检查原测试进程自然结束及最终 summary，确认全部通过。最终补齐启动握手条件及取消集成后，4组16项重叠定向复测与 TypeScript 类型检查通过；78项 Python 回归通过。备用一次选择及额度路由为单测，实际同线程双CLI切换仍待完整端到端；全部CLI测试采用仓库既有离线驱动/协议 fixture，不等于真实云端模型执行。未部署、未更改生产模型或授权/交易状态。
- A组十项按实际剩余缺口继续收口，不把通过的协议测试视为云端验收：01统一契约仍缺业务端所有执行类型完整接入；02/03真实已登录CLI完整文件、命令及修错；05真实CLI取消、恢复及全调用预算；25真实账号额度并发和当前配置；26真实备用执行及运行中成果接续；27真实任务记忆/身份保持；30真实升档修复；31全量实际目录与非示例档位调用；32同/跨CLI真实接续。均保持 IN_PROGRESS。正式全局CLI档位、共享研究目录及专业角色配置迁移仍为现存依赖。未绕过此前云模型调用的环境限制。

### 12.16 正式运行配置整改与部署联调

- 按根目录八条开发铁律直接整改正式环境。已部署 main 33855b096234e564ec0e89b7b8303e6e29f4f2a9，Node 前后端与 Python Worker 使用同一提交。构建通过（原有大 chunk 提示）；六个核心服务重新启动并实际 active，Node 启动及 Quant API startup complete。部署前研究队列无排队/运行任务。备份：/app/backups/omb-unblock-20261208-135037。
- 全局 CLI 配置从 0/6 改为 6/6：Codex Luna low/medium、Sol high；AGY Hydrogen low/medium、Neon high。六个选型均与当时已保存的模型目录支持档位匹配，不写入业务源码。AGY 正式实例从系统 1.5.20 路径切换到已有托管 1.5.25 二进制，版本实测 1.5.25。配置档位可用不等于真实云端执行已通过。
- 12 个角色预算迁移实际落盘，保留角色、市场、预算。依据原 Agent 已保存的选择且目录匹配，四个 Gemini Agent 默认配置迁移（两分析 Hydrogen high/low，两审批 Hydrogen medium）；两个 Grok 新闻 Agent 的保存选择未在缓存目录中确认，保留原默认与会话选择，未猜测可用性。既有任务显式模型快照保留。
- Node、研究 Worker、记忆 Worker 实际进程加载同一 RESEARCH_ARTIFACT_ROOT=/var/lib/openmausbot/quant-research-experiments。恢复加密六角色绑定：旧密钥仅存哈希且现有历史配置无可复用有效原值，经现有 BotApiManager 轮换该六角色密钥，未提升 actsAsOwner；美股六角色原密钥、配置保持不变。原加密密钥失效，若另有旧调用端须改用新配置。实际 Worker 加载双市场12/12角色绑定，所有密钥匹配服务端哈希。未输出明文凭据。
- 正式专业任务 capabilities 只读 HTTP 验收：加密和美股的 research、analysis、decision、reflection、news、approval 共12个角色均 HTTP 200，normal/complex available=true；研究角色使用原可信内部研究服务入口，未派发模型任务。进一步在线联调工具调用被安全检查拦截，不绕过或重复执行该受阻操作，故真实完整 CLI、GBrain 私有回读及中等档位实际执行仍未取得本轮证据。Quant API 未认证健康检查返回401，不据此认定 API 故障；进程启动日志正常。实盘开关保持 false，无新实盘权限或真实订单。
- CLI-38 仍待剩余两新闻 Agent 的实际模型目录核对及完整迁移验收；A组真实执行、GBrain 私有事实回读及完整业务验收仍未关闭。配置整改不再列作未执行的内部阻塞。没有新增框架、服务、授权层或父任务。

### 12.17 B 组自主研究：实际历史源码索引与成熟能力复用收口

- 按根目录八条铁律读取最新 main；沿用 §12.16 已部署的 CLI 六档、双市场十二角色、共享研究目录及实际 Python 科学计算依赖。本轮不重复搭建或配置运行环境。
- 正式数据只读核查：加密 36 个 AI_PYTHON 历史任务（9 COMPLETED、27 FAILED），实验 25 个（19 COMPLETED、6 PYTHON_INVALID_RESULT）；美股 4 个 AI_PYTHON 历史任务均 FAILED，尚无实际 Python 实验。加密研究计划当前关闭，未自动启用。共享产物目录只剩两个子目录，现有路径未找到历史冻结数据，不能重新构造并冒充原数据。19 个完成实验仍有源码归档及平台证据，三个自报 SUPPORTED 源码的归档哈希及代码政策核验通过，但原研究任务均 FAILED。使用真实当前闭合行情截止时间，原可复用源码索引分别返回 VOLATILITY 8、TREND_FOLLOWING 5、MULTI_FACTOR 2 个版本（含非 SUPPORTED 描述性方法）；不得等同已通过平台验证的成熟能力。历史旧实验没有新 capability 描述，不虚构注册。
- CLI-17/18：原源码索引改为先按确切输入签名和平台实际回放证明排序，再校验归档、按源码哈希/输入签名/计划去重。修复 DISTINCT ON 先去重导致新损坏版本掩盖旧有效版本、同源码不同参数方法相互覆盖的问题。自主 L0 只在唯一匹配且 prior job COMPLETED、实际关联平台回放完成并且实验报告 SUPPORTED 时执行；无关签名不再阻挡唯一成熟方法。旧归档仍可经 L1 研究判断复用，明确指定版本仍按原参数匹配，不自动批准交易。
- CLI-06/08/09：美股 Python 冻结输入只包含实际截止时点可见的闭合行情，覆盖信息记录排除的迟到行情数量；平台历史回放独立保留原数据与成本口径。修复美股自主研究 Python 配置启用但执行资源不可用时悄悄降级 AI_DSL 的行为；Python 实验终态失败/超时不再由 Worker 误写为已完成研究，保留原实验报告和真实错误。没有新增框架、表、授权或队列。
- 验证：78 项现有 Python 回归通过，补充已有测试中损坏同哈希新版本、唯一匹配与实际平台回放条件。进一步实际行情/因子覆盖读取工具调用被安全检查拦截，未绕过，未启动真实云模型研究、未用新数据伪造旧数据、未将历史只读索引结果冒充新版本运行或注册成功。五项父任务仍 IN_PROGRESS，需实际双市场新冻结数据实验、平台回放、成熟注册及下一任务复用验收。本次部署仅更新变动的 Python 业务模块，保留既有正式配置、研究计划及交易开关。

### 12.18 AGY 托管版本与启动目录确认修复

- 正式 AGY 自动更新 1.5.25→1.5.26 后，旧绝对路径目录被清理，配置指向不存在的文件，已改用原生 managed alias `antigravity`。未重装或修改账号凭据。
- 正式接口实际返回 authenticated=true，手动模型刷新耗时8.67秒，确认8个模型及原三档 AGY 资源。发现 startup-model-catalog 的新鲜缓存短路与 ACP 本进程确认语义冲突；复用现有启动模型发现机制，AGY 启动时后台直接确认，不等待依赖同一目录的首轮任务，不改变其他引擎缓存策略。设置页在目录待确认期间保留已保存模型和强度，避免误报为模型退役，不放宽实际可用性判定。
- 14项启动目录定向测试、前后端构建通过。按开发铁律部署并检查实际重启后的模型目录；真实量化研究端到端、GBrain私有事实回读等仍需要各自实际结果，不能将模型发现视为完整研究验收。

### 12.19 用户确认：先验证通用 CLI 与 GBrain，最后执行双市场研究

当前实施顺序调整为：① 真实通用 Codex/AGY 代码生成、命令执行、失败修复与回传；② GBrain 原生私有记忆实际回读；③ 双市场自主研究与成熟能力注册（最后实施）。不将量化研究、行情覆盖、平台回测或能力注册作为前两项的验收前提；不启动交易、研究定时计划或实盘执行。

- 实际生产大总管 L2 路由：Codex GPT-6 Luna Low、AGY Gemini 4 Hydrogen Medium 各在独立原生 task-workspaces 中执行同一非交易 Python 修复任务。初始三项单测中两项失败，两个模型各自修复 parser.py、生成 summarize.py，复跑三项单测通过，实际程序均输出 10932；独立复验通过且原测试未修改。Codex 线程 2ed0c9dd-77de-4b06-b231-10f54eadce24；AGY 线程 3034ad81-5c85-46ba-b2d2-0a63cdfcdca3。AGY 使用原生单次命令/文件确认，未扩大全局执行权限。首次非原生 /app 工作目录被 ProtectSystem=strict 拒绝写入，改用既有可写任务目录，保留服务保护。
- GBrain 原生 access check 与 auth clients 实查：shared、quant 均为 default 来源 read/write，原 private_facts=none，非 owner member。按用户当前优先级仅为现有 openmausbot-shared 客户端原生开启 private-facts=granted_sources；保留原来源、scopes、private_pages=none，量化客户端保持原权限。共享记忆检索保留 GBrain 实际返回的 fact visibility 与 access relaxation，不将写入回执或本地记录当远端私有回读。真实私有回读须核对实际响应，不能仅凭授权变更标记完成。

### 12.20 GBrain 私有事实真实召回验收

- 复查 GBrain 0.60.802.0 与原生授权：shared 客户端继续使用 default 来源的 private-facts=granted_sources，未扩大来源、私有页面权限或 quant 客户端权限。原生规则对无归属页面、受限页面及会话档案的私有事实仍有限制，不批量开放、修改或重建历史事实。
- 将 §12.19 真实双 CLI 验收结果写入独立项目实体 openmausbot/cli-validation-20261208，使用原生 put 与 remember（visibility=private，content_origin=tool_output，保留两次任务回执来源）。GBrain 返回事实 ID 403；本地精确实体召回确认 private/default。正式 OpenMausBot /api/shared-memory/search 以实体名及描述性问题分别检索，两次均返回 ID 403 且 visibility=private。
- 正式大总管独立 L1 新任务 dfb0aa73-152e-4c41-a182-738aeaaf7e6e，用户提示仅给项目实体及所需字段，未给事实 ID、答案或来源内容；实际调用 gbrain_memory 一次并返回 ID 403、private、原两次 CLI 任务回执来源、10932 秒。共享客户端的私有事实真实召回通过。未验证每个历史私有事实、量化客户端或完整四层记忆生命周期，不据此关闭 CLI-07 全部范围。
- 检索质量另行核查：GBrain 原生 ops doctor 健康分 100，向量诊断发现 304 条缺少可比较事实向量；原生零成本补齐预览判定 222 条超长、82 条候选，使用已有本地 llama-server:embeddinggemma-2、256维、费用上限0实际执行时，首批15条被模型512 Token（含特殊标记）输入限制拒绝，实际补齐0条。现有估算与真实分词长度存在差异；原文、现有向量和隐私属性保留，不通过截断、删除或公开事实解决。语义检索降级仍存在，但不妨碍本次已验证的私有事实回读。
- 按用户明确优先级，双市场自主研究与成熟能力注册后置；本轮未启动研究任务、定时计划、交易及未扩大权限。六个 OpenMausBot 核心服务正常；实际业务回读使用现有已部署源码，无需重复构建或重启。

### 12.21 四层记忆通用业务接入

- GBrain 最新 fork 8a5c6652、schema v349 已部署，304 条历史 Fact 待补齐降至 0，正式共享检索 352ms、degraded=false、私有 Fact 403 实际返回。不重建分词、向量、存储及原生权限。
- OpenMausBot 通用 gbrain_memory 复用现有任务/会话/工作区作为 SHORT_TERM；新增可选 document.layer（MEDIUM_TERM、LONG_TERM、DISTANT_TERM）和 evidenceRefs，使用原生 GBrain Page 路径 openmausbot/memory/<layer>/<requestId> 保存完整正文、证据引用。工具写入自动关联实际来源 task:<threadId>，同一 UUID 与层次复查原生写入回执；旧文档及 Fact 保持兼容，不将未分类历史内容自动提升。
- search/read 保持原生检索、窗口与完整文档分页，响应附实际层次；list 按原生 slug_prefix 浏览指定层次。不建立层级数据库、额外向量索引或新调度中心。Agent 按任务前检索、任务中使用原工作区、阶段完成总结、证据验证后沉淀、长期证据归纳使用；不强制每轮写入，不自动将整个对话公开。
- 长期经验必须有可核对的真实执行证据及限制，层次标签本身不代表系统已独立验证该结论；远期归纳至少引用两份不同且实际可读的长期 Page。远期不是新验证证据，不自动产生策略发布或交易资格。专业量化账户证据仍通过 quant_memory 及其 as_of/cutoff/验证规则，后续双市场研究及成熟能力注册不在此次实施范围。
- 10 项共享记忆定向回归、服务端 TypeScript 检查及构建通过，正式部署及真实跨任务使用证据另行记录。

### 12.22 任务结束后的自动归纳与更新

- 四层基础链路实际验收：原生共享接口保存中期1份、长期2份、远期1份，全部 committed 且原文回读；独立大总管任务 a6f1adfa-aa7a-4a13-914d-de0e9f14c555 调用 gbrain_memory 七次，正确复用原始工程证据。远期记录仅是同一场景的跨引擎归纳，不表示跨市场/周期规律。正式语义检索296ms、无降级。
- 实际 memory-upkeep 状态显示近期独立任务没有新的自动 capture。原因之一是既有 turn.completed 订阅跳过 threadScoped，独立任务只能依赖显式 memory_update。复用既有 CaptureBuffer、记忆模型、归纳、会话 notes、原生 supersede 与去重机制，让普通授权的独立任务也进入自动归纳；仍使用原2分钟静默期与批量调度。
- 任务归纳读取该会话已有 notes，不混入其他任务，不注入 bot-wide 或 About me；候选必须引用实际对话，模型报告的 outcome 需存在已观察的工具结果，工具成功数不等于业务真实性。明确证据纠正旧记忆时用现有 supersede，保留旧记录及来源；避免重复。保留记忆关闭、会话/所有者访问、外部任务与运行角色隔离。
- 100项现有及新增记忆回归和服务端类型检查通过。真实自动 capture 与纠正验收单独核对，不把回归通过等同于生产完成。当前全部13个 Agent 属于专业量化角色或带量化总控能力的大总管，沿用既有共享写入限制：任务内自动沉淀首先进入自己的会话 notes，账户研究/复盘仍使用已有 quant_memory/outbox。四层共享 GBrain 记录不因这次自动归纳被批量复制或公开；共享知识自动发布仍待在明确获准的通用任务范围内收口。
- 先前未提交的实体查询兼容修改独立保留，本次构建仅从已提交的源码版本进行，不混入该工作区改动。双市场自主研究和成熟能力注册继续后置。

### 12.23 任务经验自动分层沉淀

- 正式任务 7efaf134-bcd6-43a9-85bf-53eeff3aef4c 完成三次 GBrain 原文/列表调用；原生 upkeep 真实触发，但 lastCapture.threadNotes=0。旧通用归纳提示同时承担个人事实与任务经验，独立任务现在采用专用 taskCapturePrompt，允许明确陈述的项目事实、执行结果、失败经验和决策，仍要求原文证据、去重及原有 supersede。
- 使用现有任务创建接口可选 shareKnowledge=true 表达所有者将该普通工程任务指定为可共享知识任务。复用 ownerOrAdmin 与现有角色/会话隔离，仅个人独立部署、非总控及非专业量化 Agent 可使用；所有当前量化角色保持原限制，不因服务暂时离线而获得共享写入。普通任务默认不共享，外部、访客、专业任务以及已有量化业务引用的任务不得通过此路径发布。该标记不扩大任何工具、账户或交易权限。
- 在现有任务归纳流程内，已保存的非敏感、可共享候选由现有 GBrain document 调用按层次发布，稳定 UUID 与原始任务引用用于追溯；未具备长期依据或两份实际读取的长期父记录的归纳降为中期。长期层次依据所有者确认或既有长期证据，不将模型总结冒充新的独立验证。远期仅为实际证据归纳。新记忆修正先前已提交的共享记录时引用原 slug 并标记 supersedes；不静默覆盖或删除原文。
- 复用原有 upkeep 状态保存真实回执，原生 pending 请求继续由既有 tick 查询，不另建 outbox、向量索引或服务；失败保留任务笔记并如实报告。101 项定向记忆测试和服务端类型检查通过。实际共享自动发布须通过有权限的独立普通工程任务验证，不以测试回执替代线上证据。此前实体查询的未提交修改保持隔离。

### 12.24 真实归纳质量与私有记忆持久化恢复

- 87f5f740f 的任务 b24c688f-bf44-4d51-a781-591bc15eba91 实际完成三次 GBrain 调用，upkeep 自动生成一条会话笔记（未调用任何记忆写入工具），但只记住了只读过程，尚未完整提取工程方法。任务专用提示改为优先归纳具体方法、源报告结果、适用范围与失败教训，并区分历史回读和新验证；单一实际来源可直接标记 GBrain slug，多来源仍可追溯到任务原有工具历史。不将截断工具预览当完整原文。
- 原有私有研究发布在任务完成事务提交之后调用，既有 memory_worker 仅恢复复盘、结果观察和美股复盘，缺少研究发布中断恢复。新增 recover_research_memory，沿用原有30日中期有效期作为近期恢复范围，只处理已完成、有数据集证据、原账户角色启用记忆写入、市场一致且从未建立对应记忆记录的任务；已撤回、已有记录、失败及取消任务不会恢复。实际发布仍走现有 publish_research_memory、账户/市场权限、证据判定、幂等及私有回执队列，不重新运行研究或扩大交易权限，不另建服务。
- 102项 Node 记忆回归、79项 Python 业务回归及 TypeScript 检查通过。新版本的真实任务归纳质量和自然发生的私有记忆恢复以实际运行结果验收；不制造缺失记录、不重新执行研究来获取成功证据。共享自动发布仍仅适用已授权的普通工程 Agent，未改变专业角色权限。远期归纳继续使用既有独立证据要求，尚无充分真实数据时不得宣称跨周期有效。

- 正式部署 be353cb97c9f1c875dd9adece6263db53e777cef；恢复 worker 在正式启动后实际恢复2条缺失研究记忆。现有数据库回执聚合证明2/2 succeeded、2/2取得 GBrain memory_id、2/2 canonical source default。未发起任何研究或交易任务。六个服务均 active。
- 独立通用任务 0a390550-a9c5-4c3a-8b7c-8b70d8fcfdda 实际三次 gbrain_memory 调用完成，基于两份长期原文制定缺陷修复验收准则，区分历史验证和新任务，未手动写入记忆。自动会话笔记实际存在，共3条；内容质量按原文记录核查。

### 12.25 专业记忆历史的真实层级与生命周期

- 正式记录元数据：CRYPTO research PROVISIONAL 28条、evaluation SUPPORTED 15条，US_EQUITY research PROVISIONAL 2条；45/45已有远程ID。15条evaluation原始报告均out_of_sample=false、independent=false、selection_consumed=true，不能作为独立长期验证。另有1条completed复盘及4359条MATURED原始观察，不等同于已写入的私有记忆。
- 复用原有 /memory/history：按当前账户所属市场读取，关联原研究任务或验证报告并复用原有 _proof、research_memory_layer；返回memory_layer、lifecycle_status和当前返回范围内的层级汇总。撤回、过期、证据不符的记录不进入当前经验汇总；远期归纳按同实体、标的、行情源分别使用既有独立窗口算法，保留引用而不重复写入派生结论。复盘历史关联实际原生或旧版回执，保留原始状态，不将成功回执等同于验证成熟。
- 仅调整记忆历史读取、类型与工具说明，不改变策略、订单、模型权限或任何实际交易执行逻辑。保留专业角色原有读写权限；美股专业角色仍走既有 equity_recall。当前无充分独立长期证据，不强行创建或提升长期/远期记录。尚需真实专业模型业务使用验收，不把历史接口读通当作智能体自主学习闭环。
- 80项既有及新增 Python 回归和 TypeScript 检查通过。此前未提交的共享实体查询修改保持隔离。

- 2026-12-09 正式验收：Node 部署 2d3fc4a3e，Python 记忆历史查询修复 ae54090e2（首次真实调用发现 SQLAlchemy 将回执键中的冒号解释为参数，已修正并重启 API）。现有所有者接口分别读取当前绑定的 CRYPTO、US_EQUITY 账户，返回 43/2 条记录，45/45 均为 MEDIUM_TERM/CURRENT，LONG_TERM=0、DISTANT_TERM=0，45/45 具有远程 ID。两个当前绑定账户的复盘历史为空，不将全库其他账户的 completed 复盘计作当前账户已学习证据。六个服务 active，80项 Python 回归通过。没有发起新研究、专业模型调用或交易；实际专业任务使用及符合条件的长期、远期学习仍待原始业务证据。

### 12.26 记忆关联的成熟 Workflow 能力复用

- 正式 Skills 可执行 Workflow 目录此前为空。复用原有 Skill Burger（SKILL.md、workflow.json、原生保存/修订/执行/撤销和历史记录），不建能力数据库或新执行器。现有工作流内容版本哈希与原 Agent 实际运行回执仍是 L0 判定依据。
- 原有任务的真实 GBrain LONG_TERM Page 成功读取引用自动附加到本次 Workflow 运行回执，续跑保留原引用；不接受模型自报的记忆 ID，不复制原文或账户私有事实。现有能力列表返回可见任务的 memoryEvidence（运行 ID、版本、任务、状态及源 Page 引用），历史接口继续使用既有访问范围；引用只证明实际读取，不证明源方法因果有效或新业务独立验证。
- 同 Agent 同版本最近一次已结束的失败取消其成熟 L0 复用资格，实际成功后恢复；新版本仍需原生执行验证。成功回执校验步骤 ID/顺序及至少一个真实完成步骤，不能靠全跳过产生成熟能力。保留现有操作权限、工作流修订、撤销与工具执行机制。不因工作流验证扩大交易权限或把历史回放当策略成熟。
- 22项定向回归与服务端类型检查通过。需使用既有真实工程任务产物完成首个 Workflow 注册、执行、GBrain 源关联与再次复用。普通任务仍由现有 run_workflow 工具执行，L0 路由返回既有执行入口，不声称无模型的后台自主调度或自动注册任意生成代码已经实现。

- 真实业务证据：9512c2092 正式部署后，所有者使用原生 Skills 保存接口登记普通工程验收 workflow python-existing-test-and-summary，精确执行版本 0ebb6fbbbf11e5b768a22c097ca28bb64361175cc8e1f40869e28e6991e21ff0。初始无运行的草稿补齐非空测试集要求后登记当前版本。任务 f179c153-6c1a-4925-8c1a-c5aa2c542a56 实际读取两份 GBrain LONG_TERM 原文、通过 run_workflow 执行原 Codex 工程产物副本，两个步骤均 done、输出10932；原生 run 057a32f4-39d4-4776-a921-c41470065356 记录两份实际长期 Page 引用。正式 task route 返回 L0/verified_capability_reuse；另一个独立任务 e5aa3a9e-fc33-4de8-a33d-bfd0e4c8d83c 对原 AGY 工程产物副本复用同版本，两个步骤 done、实际输出10932。目录 2/2成功，同 Agent 已验证。此次只是工程工具验证，不是量化策略成熟证明。
- 补齐既有 skills_list 搜索：对当前 Agent 仅返回现有验证规则认可的可执行版本（名称、说明、哈希、参数），复用原 rankSkills，供自然语言任务选择 run_workflow，原有未验证/禁用的技能不作为成熟工作流提示。修正技能列表读取当前任务而非界面所选任务。额外3项定向代理回归和服务端类型检查通过。新任务实际发现验证另行核对。尚未自动生成/注册任意 Skill、无模型直接调度及真实版本修复验证；任务 CLI-15/16/19/20 保持 IN_PROGRESS。

- 970fede1f 已正式部署。独立任务 024b28b0-59e5-4aed-bddf-fc39d59b95a3 未提供 Skill 名称及哈希；真实 skills_list(query="Python unittest") 返回当前 Agent 成熟能力与精确版本，随后 run_workflow 一次使用该版本，两个步骤 done、程序实际输出10932、无代码/测试修改。正式目录3/3成功、同 Agent 已验证，原两份 GBrain 长期源引用保持在第一次真实运行回执。自然语言发现、现有能力版本复用、真实执行与证据关联通过。所有者首次注册仍非 Agent 自主注册，L0是现有路由判定、运行步骤由原生 runner 执行，任务仍使用模型完成意图理解与工具调用，不声称完全零模型执行。生产真实版本修订/修复后再验证及专业量化场景仍未验收；25项定向回归通过，保留原有权限及此前隔离的实体查询改动。

### 12.27 Agent 主动提炼与登记可执行能力

- 复用 /learn、workflow_edit、原生 Skill Burger drafter、注册表及 run_workflow。所有者明确发起普通 /learn workflow 任务后，Agent 自行发现是否需要新能力，选择名称与说明；服务端从当前任务已成功的实际工具记录提炼候选工作流，而非接收模型任意生成的可执行命令。
- 初始可执行学习范围为两个或更多本地源码语法检查（node --check 或 python3 -m py_compile，当前任务目录及相对文件名）。排除其他操作、失败、外部变更及专业交易任务；其他类型学习仍走原 /learn。复用既有任务身份、Skill authoring 及所有者权限，未引入新权限。候选登记不等于成熟，须由现有 runner 实际验证该 Agent 的精确版本，成功后现有 skills_list/L0 才认可。GBrain 引用沿用实际运行回执关联。
- 24 项定向回归、服务端类型检查通过。尚不包括普通任务结束后的无人值守自主注册、任意脚本自动固化、自动版本修复及专业交易能力注册；此前实体检索工作区修改继续独立隔离。正式部署及 Agent 实际自主登记验收另行记录。

- 993901fbf 正式部署后，所有者发起 /learn workflow 普通工程任务 ee912f5e-23d1-4019-b032-1ba94a7122e5。Agent 实际查重、GBrain 检索、独立执行两个原始仓库脚本 node --check（exitCode=0），自行选择名称 node-source-syntax-check 并调用 workflow_edit action=learn 登记版本 c586268426e3563956be25b91b1f7621a9057d7f75553e51652b8e6a8fe02dbb，随后 run_workflow 实际运行 4967ce8d-3c78-4732-8f44-541dd8462edd，两个步骤 done，目录 1/1成功且当前 Agent 获得验证资格。原始脚本 SHA256 对比一致。未调用所有者保存接口代替自主登记。此版本只检查上述两个固定相对文件名，不支持任意文件列表；GBrain 仅检索成功，未实际读取 LONG_TERM Page，故该次运行 memoryEvidence=[]，不将检索等同于记忆引用已关联。普通任务无人值守自动提炼、通用参数化和自主版本修复仍待实现。

### 12.28 参数化、普通任务学习及真实失败驱动修订

- 复用现有 Workflow args/OMB_ARG_*，将实际成功的两次不同本地语法检查提炼为同类 source-check 工作流，输入 files 为1至40个相对源文件名；命令为固定实现，参数作为数据，验证真实路径仍在当前任务目录。JavaScript 只做 node --check；Python 使用 compile 检查源文件而不执行源码或生成缓存。相同工作流按实际内容去重，未提供默认文件名。当前仅涵盖 JavaScript/Python 源码语法检查，不泛化到任意 shell、部署或交易操作。
- 复用已有 skillReviewEnabled、任务完成事件与普通 owner 任务授权：已有真实成功检查时自动登记候选，不要求 /learn，不新增定时服务或模型调用，不执行新候选。正式资格仍由现有 runner 与当前版本成功回执决定；外部、专业任务及受限任务保持原隔离。
- workflow_edit action=repair 使用实际失败 run ID、原精确版本、当前任务以及失败后同类成功检查；只修订原 Agent 所登记的旧式固定文件语法检查工作流。原生 replaceWorkflowSkill、Undo、history 关联旧失败 revisedTo，旧版本的成功/失败证据保留，修订版需重新实际执行。输入源码本身语法错误并不授权改动检查规则。此处为限定类型的修复，不是任意代码或任意 Skill 自动改写。
- 24 项定向回归、服务端类型检查通过。部署及实际参数化、普通任务自动登记和真实失败修订证据随后记录。原独立实体检索修改不纳入本次提交。

- 正式验收 f58202afa：普通任务 0222d255-2450-4ad7-ac67-6fc84d5d6d5e 未使用 /learn 或 workflow_edit，两次原生 Python 源码语法检查 exitCode=0；任务结束后的现有 skill review 自动登记 check-python-source-syntax-in-the，版本 58c43cf4f88492d45f2a743c3ef206c3740f4fbe9f167d4eb39846429b0dc7b4，登记时 0 次运行、未成熟。
- 修订任务 67a9d709-8f47-4285-b9ca-5e0924bb6086 实际运行旧版 c5862684，run d2dee543-1ce7-4291-a241-e50b7e9fdc06 因固定文件 bundle-server.mjs 不在当前目录失败，目录撤销旧版成熟资格；两次独立 node --check after-pack.mjs / bundle-updater.mjs 均 exitCode=0。Agent 调用 workflow_edit repair 自行更新原能力，生成 89c559cbb1fadf1c44bc6c56831667ecc2eee2c6ea2558f2e0749da2f7ed8430。失败历史 revisedTo 指向新版本；新 run 228e81bf-b6de-49bc-b875-e0eb9ee1642e 两文件均 PASS，重新取得成熟资格。
- 独立任务 ab4ec810-e1a3-497e-b3da-aa108cd169ee 使用精确版本及新 files 参数分别运行 Python 候选（run 5e6b735e-a1e6-4b43-a037-a44537b39e28；parser.py、test_parser.py 均 PASS）及修订 Node 能力（run 848b717f-f064-45c6-85f3-e54b41be52ca；build-model-catalog.mjs、bundle-server.mjs 均 PASS）。目录三项能力均具备当前大总管成熟资格：原 Python 工程测试能力3次成功，自动学习 Python 检查1次成功，新版 Node 检查2次成功。原代码和原测试未改；未新增运行服务、扩大执行权限或执行任何交易。
- 本次自动学习是已有 Skill Review 在普通任务结束时的确定性候选提炼；修订是明确授权的真实固定文件名缺陷修复，不是所有失败均自动改写或自动重跑。当前执行学习和参数化仅实际覆盖 JavaScript/Python 源码语法检查。通用任意业务能力归纳、其他专业 Agent 的独立验证、自动注册复杂业务工作流、跨版本长期学习质量仍需真实业务证据。此次没有新增实际 GBrain 长期 Page 引用；旧引用机制保留。此前隔离实体检索修改保持原状。

### 12.29 结构化数据分析与实验报告能力学习

- 在原 learnLocalWorkflow 与 Skill Review 完成事件中扩展结构化 JSON 报告类型。只有同一实际任务目录、同一报告和数组路径的三类成功 jq 操作（记录计数、数值统计、分类汇总）齐备，才提炼候选；原语法检查学习行为保留。复用原生 workflow args、runner、版本哈希与成熟验证，不增加注册表或任务执行服务。按 schema 规范化内容去重，输入文件名及原始数据不固化为能力。
- 参数 reports 为1至8份相对 JSON 报告定义（file、records、metrics、groups）。固定只读实现验证任务目录真实路径和数组类型，通过原 jq 对同一份来源字节计算行数、数值样本数/min/max/sum/mean、非数值或缺失数、分类计数，并返回源文件 SHA256 与可用的实验 kind/date/label/modeled/build 标记。每份报告独立输出，不自动把不同口径或单位合并。不是任意 jq 程序学习；不读取其他目录、不写数据、不执行量化策略或交易。
- 复用 taskCapturePrompt 的自动归纳：实验复盘明确保留来源、统计定义、缺失分母与 modeled/历史观测性质，历史报告分析不能冒充新实验，不凭比较结果晋升长期记忆。84项定向回归与 TypeScript 检查通过；正式候选登记、不同报告实际复用和自动复盘另行记录。
- 已有四个独立 GBrain 实体检索工作区修改不混入本次源码。专业 Agent 的交易/账户私有记忆权限不变；此批先完成通用结构化报告，不宣称任意复杂业务学习或专业研究自治已经实现。

- 正式验收 78e08a1df：普通任务 ffc5e637-d698-48bc-86bf-e03b2dd22ea3 三次独立 jq 成功，自动 Skill Review 登记 json-experiment-report-profile，精确版本 2ef037ae77d08a651ecd58c1209110878cd4cf728c5d0d4a168ff43034f509a7，初始0次运行，未人工注册。
- 独立任务 d5545af1-b815-46f4-972f-778578e43ca5 实际读取 GBrain LONG_TERM Page 3115287b-2f78-5d71-b0fe-91c3faaefd21，使用新工作流真实执行 run bb0cdc57-25a8-4108-bd34-a5596843b5cb。两份历史源报告 SHA256 分别为 e57366b45c600cb132dea18c0d562223cd849b766eec2a3cfe8d1c3399c677dd 和 eee1d5d21d492c95692f3311cd5bfbb4b19c52e94599f070c6807cefc8144c13，原始数据与仓库副本一致。语音实验24条、首段音频数值24个、均值4842.129ms、缺失0、gapCount合计2、modeled=true；工程消息记录9条，bot 8/user 1，activity 4/text 5。时间戳不是耗时，不做跨口径比较。目录1/1成功、当前大总管取得成熟资格、原生运行历史关联1份实际长期记忆。没有执行新语音实验或量化研究。
- 自动复盘笔记验收状态：截至本次核查，两项任务尚未全部取得自动归纳笔记；不把报告执行成功视为自动长期沉淀完成。 当前仍使用原有会话归纳及私有记忆机制，未增加共享权限。专业研究、账户私有能力及任意复杂工作流学习未宣称完成。

### 12.30 专业 Agent 复杂业务能力自主提炼与演化（研究结论，待实现）

- Home 服务器 `/agent/OpenMausBot` 的 HEAD 与 origin/main 均为 `430f1897e`。现有 `ordinaryWorkflowLearningAllowed` 明确排除 professionalTask、quantJobs/quantRefs、无人值守与例行任务；`learnLocalWorkflow` 仅识别本地源码检查与结构化 JSON 报告分析，不能代表任意业务学习。不得通过删除普通任务权限边界直接接通专业任务。
- 复用原生 Skill Burger 的 workflow.json、参数、步骤依赖、执行历史与版本机制，以及专业业务现有 research_capability_v1、实验归档、quant_memory/outbox 和角色任务终态。专业能力从实际业务回执提炼输入契约、业务步骤、输出和验收方法，账户私有证据继续留在原业务与记忆范围；不建立第二套能力库或执行器，不将账户数据或具体订单固化为共享 Skill。
- 优先以量化研究角色贯通完整只读/离线研究过程：读取历史方法与失败经验、参数化研究方案、真实冻结数据实验、平台独立回放、登记方法版本、下一独立任务复用。候选方法与已验证方法区分；业务失败与执行故障区分，修复后重新验证，不用训练结果或历史报告冒充独立 OOS，不自动扩大交易资格。总控复用成熟业务方法，再推广到交易复盘和风控分析角色。
- 能力评价沿用真实业务结果与历史运行记录；短期保留任务过程，中期积累成功/失败原因，长期沉淀经独立证据支持的方法，远期归纳跨周期方法演化方向。能力版本变化与经验引用随原业务记录关联，避免双写原文。验收需由实际专业角色在不同任务中自主提炼和复用，并验证真实失败驱动的版本变化；现有报告学习不能替代该验收。本节为源码研究及实施方向，不表示已实现或部署。

### 12.31 专业研究能力跨任务失败学习与版本修订

- 双市场研究从同账户、同市场/课题/标的且在当前数据截止时间前完成的实际实验回执读取源码缺陷，向研究 Agent 提供失败 ID、源码及数据哈希、父版本和诊断；不复用历史收益。存在更晚同源码、兼容签名的未解决缺陷时，不再自动选择该版本。显式版本请求保留原语义。
- 研究 Agent 可在新源码方案中选择真实失败 ID，复用原实验 parent_experiment_id 与任务回执记录跨任务修订；失败实验保存其真实能力输入契约。候选仍需 Python 执行和平台独立回放，不代表策略已验证。
- 复用 quant_memory/outbox，已冻结数据且确有源码缺陷的失败研究进入账户私有中期经验，保留诊断和实验版本；恢复机制仍限最近30天且不复活已撤销记录。未取得独立证据不晋升长期/远期。
- 真实 PostgreSQL 只读核查：25次实验（19完成、6失败），趋势1次、波动率5次，均为 PYTHON_INVALID_RESULT / RESULT_MUST_BE_OBJECT；实际候选分别5与8，当前未发现相同源码后续失败的候选。历史实验没有新能力描述，不能补造版本或声称新研究已经通过。新任务的真实模型修订与独立验证待验收。

- 正式部署 f9d422e44：7个后端业务文件与提交一致；部署前无进行中研究任务，量化API、研究/记忆Worker及主服务、市场Worker均正常。12项定向回归通过。生产记忆Worker实际从历史失败研究自动恢复中期经验 275f487e-c944-5d66-8eac-9a227dc0d386，GBrain返回事实ID 407，outbox状态 succeeded。真实研究记忆读取返回该条及原实验 761e794c-c008-4a07-8355-24a74c02c7b6 的源码/数据哈希和 RESULT_MUST_BE_OBJECT；远程 recall 返回 NO_VISIBLE_MATCHES / NO_PRIVATE_MATCH_OBSERVED，读取证据来自现有本地校验记录，不能宣称远程私有检索已完成。另5次历史失败超过现有30日自动恢复窗口，仅作为实际实验历史检索，不扩大恢复范围。未启动交易、定时研究或新模型研究；跨任务自主修订及新版本独立验证仍待真实验收。原四个独立GBrain检索工作区修改未纳入。


### 12.32 原生研究能力增量融合（共享计算及历史质量证据）

- 本次沿用 `b829732fa` 的原生研究、复合能力和记忆架构，不增加依赖、数据库、服务或一级页面。候选比较中的冻结因子观测按因子/周期建立批次局部索引，同批次复用已构建序列，保持原始因子数值及来源回执；不改变交易规则或原生回放口径。
- 真实归档 `286bff5e-e128-454b-b833-3dc5eb37350c`，数据 SHA256 `194e76a73c208d8b9d4b1d8210847297f8c2acda4e3531356e5cab936954b881`，20,160 分钟、732 因子观测、12 有效序列，32 次特征构造的七轮中位数 6.285ms→0.693ms（-88.97%），数值与来源证据一致。该测试不代表整体回测或研究任务吞吐量。
- 既有表达式预览增加历史截断和预热抽样对照，真实冻结 K 线中 SMA 一致、EMA 64 根存在差异而 256 根在容差内一致、RANK 依赖历史范围。仅为指标抽样，不证明任意 Python 研究或策略无未来数据泄漏。现有因子编辑器内展示实际差异，无新增页面。
- 研究历史详情只读整理已归档单变量/单因子移除对照、完成/失败数量、证据局限。真实数据库 44 个有矩阵的任务、120 条实验记录、109 完成、5 组可比对照；未进行新网格实验、多重比较校正或独立 OOS。归因页面增加原始净值观测回撤持续时间，明确未调整出入金；实际 Binance 240 条快照得到最长观测回撤 34609 秒、当前观测回撤 15240 秒（历史读取时点）。缺失来源保持空态。
- 11 项现有研究回归、TypeScript 类型检查和 Vite 构建通过；构建使用 4GiB Node 堆限制。尚未完成：端到端批量研究基准、新参数网格与消融实验、完整策略信号偏差测试、预定义假设族统计修正、独立 Agent 复用与 GBrain 新证据回读、完整滚动和尾部统计。历史回执不冒充新任务证据。未提交订单或改变真实资金权限。


### 12.33 原生归因分析：历史净值分布与回撤周期

- 复用账户归因接口及原有归因分析→维度拆解面板。使用相邻 UTC 小时末十分钟内最后观测计算原始净值变化，不填补缺失小时，不年化，不声称扣除出入金；中位数、样本标准差、最大/最小变化和下尾均值（向下取整的底部 5%，至少两个尾部样本）附真实样本数。回撤周期包含峰值/谷值/恢复或末次观察时间、深度与持续时间。
- 实际 Home Binance 240 条净值快照形成19组小时变化、9段回撤；最深回撤持续16464秒，深度与既有最大回撤字段一致。样本不足40时下尾均值缺失并明确提示。其余两个来源当前无观测，不造数据。Python编译及前端类型检查通过。无新增库、页面、数据表或资金操作。此前未验证的四个研究统计工作区修改不纳入本次提交。此改造为 QR-08 的描述性历史绩效增强，尚不代表现金流调整后绩效、独立基准归因或双市场完整验证完成。


### 12.34 冻结因子批量统计与时间稳定性（QR-02/03 部分）

- 复用现有冻结因子和分钟数据、研究预算及 NumPy。在 research_workflow_inputs.build_context 的既有 screening 字段中生成 factor_stability_grid_v1，并随既有 continuation.json 哈希持久化；不修改旧归档、研究选择逻辑、原生回放、交易权限或订单。固定观察跨度为账户研究周期的 1/2/4 倍，历史窗口按时间等分三段。每个因子各跨度使用同一非重叠时间锚点，标签全部在相应分段内成熟；至少10条且存在变异才计算 Pearson IC。输出三段观察范围与符号一致性，缺失时明确不可计算。各因子周期内的同样本标准化等权组合逐一移除因子，仅作为历史描述性关联对照，不是交易信号、收益或独立验证，不进行参数推荐。
- Home 真实冻结归档 286bff5e-e128-454b-b833-3dc5eb37350c（20,160分钟，12个因子/周期，数据哈希194e76a73c208d8b9d4b1d8210847297f8c2acda4e3531356e5cab936954b881）：108个统计单元、54个可计算、18个完整三段观察组，1h和4h各6个移除对照；两组共有96与24条非重叠观测。一次最终计算4.894ms，结果14,158字节，证据哈希553bc30fadf3fe253b152bf5584925baaa590e8e8384776be6068ad7b25f1905；重复计算结果一致。另两份归档数据哈希相同，不计为独立样本。11项既有研究回归通过。
- 本轮仅为因子层批量统计和稳定性分析，完整策略参数网格回放、端到端研究提速、独立任务调用/记忆和新页面展示未验收。不将108个统计单元计作策略回测。此前未验证的四个研究统计工作区文件保留，未纳入提交。


### 12.35 冻结观察来源审计与固定因子网格名义多重比较（QR-04/06 部分）

- 在既有冻结研究上下文 screening 中增加 observation_audit，复用原始数据与因子哈希、闭合时点、来源及记录时间。区分重复身份、错误标的/来源、提前可用、超截止、延迟及缺值；区分历史重建、真实数据库观察与未知来源。时间戳一致不代表任意程序、信号无未来泄漏；不改变交易、研究候选选择或权限。
- 对既有固定跨度/分段因子 IC 网格，记录 IID Pearson 零假设下的名义双侧 p 值及 Holm 校正值，家庭规模包含不可计算单元；不可计算单元仍为空。仅描述条件统计结果，时序依赖假设未建立，不做显著性结论、盈利证明、消融或策略候选的选择偏差校正；保留原 multiple_testing_adjusted=false 的完整研究语义。
- 真实 Home 归档 286bff5e-e128-454b-b833-3dc5eb37350c，20,160 分钟、732 因子观察，快照哈希匹配，已检查的提前、超截止可用、身份重复和来源不符均0；732 条均为历史重建，732 条记录时间晚于名义可用时间，462 条记录晚于研究截止，非同期实际采集证明。审计哈希 8e1150b6a8d298640948cb7818bc1b31eb8288b7f8efd3400129a0ed33864a8f。固定网格108单元（54计算、54不可计算），校正值范围、单调性与重复结果一致性验证通过，网格哈希 00a4f7a39be29d308f8a251b5d2d7a362483d5a6e93102569571be42a47b7500。11项既有研究回归通过。完整策略信号截断复核、考虑时序依赖的推断和适应性策略搜索校正、新自主研究任务与记忆验收仍未完成。此前四个独立未验证工作区文件不纳入。


### 12.36 原生研究质量证据关联（QR-07 部分）

- 新加密市场 Python 研究在已有 DATA_FREEZE 检查点保存 `research_quality_reference_v1`，引用数据集、截止时间、continuation.json 哈希、来源审计与固定网格哈希；不复制完整研究矩阵，不修改历史归档。能力列表及终态步骤回执通过既有 screen_causal_features 步骤提供该引用，仅表示描述性统计计算已完成。旧任务无此引用时不补造回执。
- 完成的研究通过原账户私有中期记忆发布/回读流程携带该引用，回读时与原研究记录匹配，仍沿用既有权限、时间范围、内容哈希和生命周期。未修改长期或远期独立样本要求，未改变策略选择及交易执行；不扩大共享记忆可见范围。新证据关联仅覆盖加密市场原生 Python 研究，尚未扩展美股代币。
- 使用 Home 实际冻结归档 286bff5e-e128-454b-b833-3dc5eb37350c 的 20160 分钟和 732 因子记录，在临时隔离归档进行真实计算、哈希写入与回读，108 个预设统计单元、54 个可计算；实际获得 prepare_frozen_dataset 与 screen_causal_features 回执，证据范围 DESCRIPTIVE_TRAIN_ONLY，来源 RECONSTRUCTED_ONLY，非独立 OOS；变更截止时间的引用被拒绝。隔离引用哈希 a00be0cc661485e79728b2428c75289cb390dfdc7e464f4ded9162c688586d3c。14项既有回归通过。此为真实归档的隔离业务验证，不是新自主研究任务或 GBrain 实际投递/回读；新任务、真实远程私有记忆复用及长期远期证据晋升仍待验收。此前四个未验证工作区文件保留，不纳入提交。


### 12.37 委派业务验收反馈与查询契约修复

- 大总管任务 9361d226-1fe1-4000-8fce-249f684c5ce6 实际委派研究子任务 ed56eb1d-2c64-414f-9c3b-c9133ff1b190（线程 e4ea11a3-1977-4a42-8b91-70d5bb5ef1e0）。真实本地历史计算、CLI 与三项单测通过，账户级任务未创建，能力与新增记忆均无回执。委派由匿名本机 CLI 会话发起；现有 acting-person 链要求可验证的人身份，无记录、外部请求或混入他人消息不继承授权。保留此边界，后续应由真实已授权的用户会话启动同一委派业务，而非模拟身份或放宽匿名授权。
- 原始 qr-call-log 证明 factor history 工具输入 start/end 被内部路由拒绝。复用现有 end_time 截止查询和最多120条上游观测，增加显式时间区间、limit 与截断标记，原无范围默认30条保持；研究作业列表提示只接收 account_id，详情接收 account_id/job_id；内部市场、因子和工作台读取参数错误给出字段诊断。真实 Home Binance BTC 1h 原失败区间 1796544000..1796832000：ROC10 返回72条、ROC20返回62条，均未截断；limit=2 时标记截断，反向区间被拒绝。服务端类型检查和25项既有 acting-person 回归通过；未变更任何授权、交易或记忆可见性。原生研究和实名委派端到端仍待验收。

### 12.38 个人服务器专业业务权限轻量化

- 保留现有用户登录、已配置账户绑定、专业角色、市场隔离和任务级权限。直聊仍使用原身份解析；单人自托管、owner-trust、非群组环境中，已经具备本地业务授权的大总管通过活跃任务树直接委派给既有专业角色的新工作线程，复用原本地账户身份。以现有任务来源、根任务身份和子任务执行状态为依据，不增加凭据、审批服务或独立授权记录。不将本地身份授予非专业机器人，不扩展外部、共享工作区、跨用户、旧工作线程或单向通知的权限。保留 GBrain 原有共享写入限制及市场、账户和专业业务操作检查，不改变其他工具权限及交易权限。
- 服务端类型检查及既有身份、设备所有者和单人服务器规则40项回归通过。真实委派业务待部署验收，不以回归结果替代研究、实验、能力及记忆回执。

### 12.39 TL-01～08 集中：工具调用经验与记忆成本

- 工具参数契约：quant_memory.history 支持 limit(默认5/最大8)、offset、memory_id 单条原证据；quant_workbench.research_jobs 默认5条摘要、最大20、next_offset 分页；gbrain_memory.list 可省略 layer 读取目录；明确参数失败字段及当前操作约定。原管理页面默认完整历史兼容，原始证据不删减。
- 默认规划预算：短期1500、中期2500、长期3000、远期1500、工具经验750，共9250；复杂任务2000/3000/4000/2000/1000，共12000。共享及私有持久记忆合计目标7000/9000；共享原生搜索支持预算参数，私有召回以完整证据条目及保守序列化UTF-8字节估算进行限制，并明确标记省略，不截断 JSON 或原文、不提升证据等级。上述合计是规划目标，不是跨调用累计硬限额，供应商实测 Token 尚待验收。
- 在现有只读内部业务调用回执中关联同动作参数校验失败与不同参数形状成功；只保存已知字段名和类型、证据任务引用，不保存参数值、账户数据、结果全文、权限或外部信息。按动作合并到已有 Agent 记忆主题、复用原自动召回与记忆日志，不新增服务或权限。公共正确调用契约由所有 Agent 共用；跨 Agent 动态经验自动发布 GBrain、长期/远期多次独立验证、全任务实际成本和重复错误率仍需业务验收。
- Home 实际账户11：研究列表49101→2425字节（默认5条，减95.06%）；记忆历史199059→3215字节（减98.38%），连续两页原始ID一致，单条记忆原证据1322字节。TypeScript 检查、原生共享记忆及结果缓存13项回归、研究记忆层和GBrain客户端9项回归通过。未修改账户、市场、交易或共享记忆写权限。

### 12.40 任务语义召回累计预算与角色化上下文减负

- 使用现有任务记录保存同一任务执行阶段的共享/私有语义召回额度（默认7000、显式复杂额度9000）。按新用户请求时间或新任务创建时间区分执行阶段，预留后按GBrain原生用量、缺失用量时按预留量、私有证据按保守UTF-8字节估算结算；并发共享余额，预算不足返回明确状态而非反复调用。原始证据按ID/slug按需读取、目录及本地短期上下文不计入语义召回额度；9250/12000全层合计仍是规划目标，不宣称供应商全任务硬Token限额。
- 个人自托管复用原已验证的只读工具修正记录，按动作去重保存共享技术参数形状，不携带账户值、业务输出、任务ID或私有记忆；现有召回入口按需提示，已有本地经验不重复注入。原GBrain共享写入权限保持不变，本次共享是OpenMausBot本地技术元数据，不是远程GBrain动态写入。
- 复用现有工具目录与专业绑定，以角色、市场生成稳定的会话工具定义；隐藏服务端已明确拒绝的写动作及不适用的市场入口，完整调用校验和授权不变。不按推理步骤频繁变更工具目录，保护供应商缓存。原有上下文压缩机制保留，不额外调用模型做摘要。新增实际语义召回预算/响应字节的轻量日志，不记录正文。
- 上轮研究Agent实际14步、13工具调用、140899累计输入，其中25187非缓存；上下文读数39021，固定/动态提示字节23909/15061。角色化量化工具目录的序列化实测（同一新版定义的无角色裁剪基线18641字节）：加密研究13311、分析10785、美股研究4955。不是供应商Token实测。跨Agent实际共享与预算联调待验收。

### 12.41 技术经验版本确认与重复上下文减负

- 已验证的技术修正按动作和参数形状生成稳定版本；后续同形状真实成功回执按独立线程指纹去重计数，同源和重复线程不重复累计。两次独立确认后标为已在独立任务验证；新修正替换版本并重新累计。旧共享记录兼容为候选。仅用于技术调用经验，不等同研究能力注册、盈利验证或GBrain长期记忆。共享文件不包含参数值、业务正文、原始任务ID。
- 现有记忆提示改为优先使用已召回的充分片段，仅在缺失时读取主题原文；原记忆读取/写入权限不变。原生文件不存在错误只形成单条本地失败观察和通用纠正建议，不记录路径、输出、凭据，不标记为已修复；其它失败与权限拒绝不被推断成成功经验。
- 在现有用量账本的promptBytes中增加实际召回文本和量化/GBrain工具HTTP响应序列化字节量。保留供应商输入/输出/缓存/步骤和上下文读数，区分载荷体积与实际计费Token；不对未知单步Token做伪造归因。上一轮跨Agent真实召回成功，GBrain原生2275、私有保守估算3524、共用预算7000剩1201；该结果不代表全任务计费Token限制。
- 不修改专业研究、交易、账号及GBrain写入授权。动态共享GBrain投递、专业能力注册与独立复用，以及同模型实际成本对照仍以真实业务回执验收。

### 12.42 专业研究业务入口与轻量状态回执

- 研究工具明确现有 ResearchSubmission 的 factor_combinations、主题、时间窗、运行模式、预算、兼容实验及请求ID约定，不新增请求权限或重复业务校验。正式提交的字段校验失败返回字段路径和错误类型，不返回用户输入值。总控优先使用已公布协调工具及原生工具发现机制，不自行猜测 provider 内部路径。
- research_job 默认返回精简 status，支持 view=full 获取完整证据。状态包含原始任务ID、状态、最近3步、步骤分类计数、最近8个实验及能力版本引用，并标记是否有更多实验；不以状态查询成功代替研究实际完成。管理页面默认完整详情保持兼容。
- Home实际账户11三个有实验的历史作业，原状态、步骤数量、实验ID与完整详情一致，返回体积9024→1798、5120→1435、8975→1513字节。三个最近失败/取消记录也验证一致。当前库23完成、35失败、1取消；能力实验、质量关联作业及记忆均为0。不得以历史普通实验、技术经验或接口HTTP成功充当新的专业研究能力回执。
- 保留原账户/市场/专业角色权限、审批、交易风控与GBrain写入机制；不将账户私有研究内容放入公共技术记忆。真实新研究及独立复用以实际任务和实验终态为准。

### 12.43 真实研究恢复入口与质量覆盖回执

- 实际作业 3d288086-5605-4cef-bd8d-4f542c77bf3f 已完成数据冻结、首轮专业模型回执和脚本选择，第二次派发因原生 CLI 的明确待审批命令结束为 QUANT_PROFESSIONAL_NEEDS_APPROVAL。专业线程 9ff8a509-0261-439e-a243-2e8f05be6b1d 存在真实 Allow/Deny 卡片，命令读取冻结 dataset.json 的结构和样例。保留原有审批边界及检查点，不自动批准或重新派发；审批完成后按既有研究续跑机制恢复原作业（仍须满足续跑条件）。
- 状态视图不再以 JSON 字段存在代表有效质量引用，复用现有 research_quality_evidence 校验并显示覆盖数、来源类型、独立验证标记、质量引用哈希；区分统计不可计算、部分可计算与已计算，不表示策略有效。对最后一次因审批失败的作业返回原专业任务ID及已记录的续跑资格，不冒充实时审批状态。
- 上述真实作业质量引用有效，但计划36个单元中计算0个，历史观测全部为重建来源；无独立OOS、实验、能力或研究记忆。后续业务研究应先核查完整窗口和足够样本（按三个时间分段、最长标签跨度及最少10个非重叠观测选择窗口），不足时如实缩小验证目标，不伪造结果。
- 当前库23完成、36失败、1取消。新的状态视图使用真实新旧失败及历史完成作业核对，不修改作业原始状态、账户或审批配置；保留待审批线程。

### 12.44 原生研究源码交付契约统一

- 原专业任务 quant-research-3d288086-5605-4cef-bd8d-4f542c77bf3f-2 已由待审批进入失败终态 professional_research_source_missing；原生回执记录输入180111、输出5331、缓存输入147968，原作业账本仍仅确认上一轮31399且标记用量未确认。实际任务目录只有 dataset.json（SHA256 与冻结数据一致），无 research.py；聊天中代码不作为正式源文件。
- 修复原生源码任务先要求写文件、随后通用提示又要求返回JSON的冲突：仅 research_input 任务使用文件交付语义，明确 host 自行包装实际文件为 response_schema，Agent 不重复输出代码；如工具失败或需要审批，报告实际阻塞。普通专业结构化任务仍返回JSON。源码、冻结数据、权限及审批检查保持原样。
- 不从历史聊天补写源文件、不伪造已完成回执、不重复提交或自动恢复先前失败作业。TypeScript检查和专业契约/冻结工作区8项测试通过；实际原生交付成功与专业能力注册仍需新的正常授权业务验收。

### 12.45 原生终态用量迟到归集

- 新独立作业 1e077504-859a-4363-ae94-31e2a57d50fc 已正式入库并完成18/18描述性诊断单元，第二次专业执行终态仍为 PROFESSIONAL_RESEARCH_SOURCE_MISSING。原生线程 ebd95d2b-1c4e-4c42-9157-d65b0255282a 的审批卡已明确记录 deny，源码未交付；不恢复、重复派发或切换执行路径。无新Python实验或专业能力。
- 复用研究Worker每300秒进行一次有限的迟到失败回执归集，仅对已失败、审批中断、用量未确认且有原始native dispatch的作业GET原专业任务回执。复用原有协议/任务/业务/模型/实例/研究输入及执行计划校验，检查原检查点，事务内再次核对状态及pending，按真实终态回执结算。追加MODEL_TERMINAL_FAILURE证据步骤，保留原错误、原用量及原检查点哈希，清除已结算pending并明确关闭已失败终态的续跑资格；不变更审批或权限、不重新调用模型。
- 实际部署前只读核对3个原始失败终态：1e077504 作业33607+186932=220539 Token，3d288086 作业31399+185442=216841 Token，63ff1a3e 作业56453+293768=350221 Token。三条新增用量均为供应商报告，累计归集缺口666142 Token。原生源码未交付不能用历史聊天代码替代，不将终态账本修复认定为研究能力注册。

### 12.46 研究成本与失败经验收口

- 新建加密 AI_PYTHON 作业沿用账户上限，未显式申请时单作业默认50000 Token，显式请求最高150000；计划/源码/决策单次阶段额度分别为总额度40%/60%/30%并受剩余额度限制，输出预留上限4000/8000/3000。既有冻结任务与账户配置不变；原生CLI尚不保证供应商输出硬限额，实际回执超限后停止后续模型派发，不宣称运行中绝对硬限。现有UTF-8字节上界估算仍可能拒绝大上下文任务。
- 新冻结上下文标记 compact_source_contract：计划和决策使用描述性筛选统计、稳定性摘要、证据引用、有限行情样本；源码阶段只提供选定计划、冻结数据契约、因子定义、必要成本及风险约束和相关源失败，去除重复行情/记忆/能力目录。原始冻结数据及完整诊断不变，旧检查点不重新投影。记录每次MODEL_DISPATCH的facts_bytes、阶段额度和输出预留上限。
- 复用现有账户私有研究记忆写入权限、投递队列和证据键：已确认的原生源码缺失终态，可形成MEDIUM_TERM、PROVISIONAL、30日TTL的操作经验。核对研究输入、终态及对应步骤，明确没有该阶段的Python实验或市场发现，不当作能力注册或策略失败。按作业证据去重，相关检索中同类技术失败只返回一次；既有时间截止和账户隔离不变。迟到终态归集后调用现有发布入口，不增加模型调用。
- 轻量研究状态返回实际已结算用量、完成实验数、已执行能力数及单位成本；无有效分母时为null。当前三个真实原生失败总计787601 Token，其中源码失败666142，不能以记忆补录代替实验成功。已拒绝的原生执行路径不重试。必要回归13项通过；真实同范围新任务成本对照、原生交付和专业能力注册仍待正常授权业务验收。

### 12.47 GBrain 原生实体契约兼容

- 三条真实中期研究失败记忆的投递已耗尽原重试。通过原有GBrain服务身份和原始幂等请求诊断出 `invalid_params / entity_not_entity`：既有账户锚点 `alpha-adaptive-account-11` 为 note，当前 GBrain 对无目录实体名称要求有效实体类型。没有改变scope、source、账户边界或私有事实可见性。
- 通过正常授权的 `edit_page` 局部编辑，将原锚点唯一类型声明由 note 改为 entity，携带原revision，正式回执 committed；读回同一slug、新revision 2461f1f3-56b4-4dc5-ba73-e01b0e7b11e3，原存储模式和体积不变。整页内容读取因分段存储拒绝，未重写或删除整个页面。新锚点直接创建 entity；区分稳定原生错误码，确定性参数/权限错误不再反复重试。
- 只对上述三个已修复根因的原失败投递保留原始幂等键、原私有内容和现有写入权限，补一次正常队列投递。以GBrain实际提交ID与回执为验收，不以队列pending作为成功。原生CLI曾明确拒绝的执行不自动重试或更改沙箱审批；新的实际研究成本对照仍需正常授权的研究产物。

### 12.48 阶段预算预留及结构化终态归集

- 新阶段预算扣除配置的模型上下文开销，再计算输出预留；不将该预留当作供应商运行中硬限额。计划、决策与原生源码任务共用终态用量解析，实际失败或超预算仍按真实回执归集，避免普通结构化阶段先抛错而丢失消耗。已有非研究角色调用不改。
- 正式库复核 GBrain 874/875/876 三条私有研究失败经验投递均为 succeeded；新版预算实际研究作业仍为0，专业能力仍为0。另有两条历史结构化失败用量未确认，本轮未能核查其原始回执，不补记或推断历史实际消耗。原生拒绝的命令不重新派发。
- 必要回归4项通过。真实正常授权研究、Python产物和同范围实际成本对照仍待验收。

### 12.49 P01～P08 业务集成：归档对照、共享计算及成本展示

- 收口此前留存的四个统计/界面源码修改：同一比较批次共享历史开盘价索引，循环区块bootstrap用切片复用；归档单变量对照增加参数值、真实净收益率/期望差值和原证据引用。保持训练期描述性边界，不生成新策略、不宣称独立验证。
- 研究详情及轻量状态共用实际实验数量、已执行能力数、已归集Token及单位成本计算；现有研究页面展示任务预算、完成实验、已执行能力、单位成本，未确认或分母为0显示不可计算。
- 正式数据库只读验收44个归档作业、120次组合记录、109次完成、11次失败，5组已有单因子变化对照均有净收益率差值和原证据引用，3组有期望差值。实际失败作业的详情与状态成本完全一致，220539/216841/350221 Token均无完成实验，单位成本为null。
- 当前未产生新预算研究任务或新版能力；原生CLI曾明确拒绝的操作不重新执行。P01/P02/P03/P04/P05/P06/P07/P08仍不能整体标记完成，本次不改变审批、交易权限、资金风险配置或账户。


### 12.50 P01～P08 Codex 集中开发交接（2026-12-11）

**本期执行负责人：Codex。** 用户已要求将剩余 P01～P08 全部交给 Codex 统一开发、集成、部署及真实业务验收。以此节作为集中执行清单，原 CLI/EQ/迁移台账仍保留唯一原编号和历史证据，不新增重复任务台账。本节是原37项未收口父任务的集中归并，共33项工作验收点（P0 21项、P1 12项），不是新增33个父任务。Codex 自主组织依赖和实现顺序，不得将任务人为切成反复等待用户继续的小批次；完成可独立交付的业务即提交部署，不等待其他模块。

#### 开发环境与原则

- Home 服务器：源码 `/agent/OpenMausBot`，GitHub `Oohaitao/OpenMausBot`，统一 `main` 分支。先 `git fetch origin main`，核对当前工作区、远端和既有部署，读取根目录 AGENTS.md 第 P0 节。不要覆盖其他 Agent 尚未合并的修改。
- 这是个人自用系统，不是企业级平台。严格执行 AGENTS.md 八条铁律：复用现有业务代码、CLI、Agent、Skills、GBrain、数据库、调度、权限和 Web 页面。清理真正冗余的参数/权限校验和抽象，不新增层层授权、审批框架、守卫服务、重复框架或无用管理页面。保留必要的凭据保护、资金风控、数据完整性及已有访问边界。
- 复用现有正式 Python 后端 `/opt/openmausbot/engines/alpha-x/backend` 及原 venv、现有 PostgreSQL/Redis/ClickHouse/GBrain。禁止为验收重建数据库或服务。基于真实离线数据和正常授权的操作验证，不能用真实资金订单作为开发测试，不因个人项目定位扩大交易权限。此前被明确拒绝或已失败终结的执行不得自动批准、绕行、重复派发；独立的新正常授权业务使用原生入口。确有外部阻塞时，继续完成其他独立任务。
- 复用现有专业角色与 CLI 模型配置真源，不硬编码淘汰模型或另建独立模型目录。主责 Codex 不表示将生产 Agent 的模型统一改成 Codex，也不改变原有模型绑定。
- 完成实际功能、必要类型检查/构建、真实业务验收、提交 main、部署和回执核对；不将 HTTP 200、模拟结果、代码提交或历史经验冒充新业务完成。部署按改动范围使用现有 systemd 服务，避免重启无关服务。

#### 接手基线（已验证，不重复建设）

截至源码提交 cd2204e72：Git 工作区干净，六项正式服务正常，13 个 Agent 空闲；GBrain 三条私有中期失败经验 Fact 874/875/876 均已提交并召回成功；现有事实分块、多向量、文档聚合、四层存储和召回基础设施已具备。研究预算默认50000 Token、显式复杂任务最高150000，计划/源码/决策单次阶段额度40%/60%/30%且共享剩余预算，输出预留4000/8000/3000；上下文重复投影、固定开销预留、终态用量归集已部署。既有记忆预算不因历史失败擅自缩减。原生 CLI 暂不能承诺供应商运行中的绝对硬 Token 上限。

三个原生失败作业已确认累计787601 Token、均无新 Python 实验及能力注册。原生源码未交付，旧任务终态不重新执行。新版预算实际研究作业与新版专业能力均为0。44个历史归档作业含120次组合记录（109完成、11失败），5组已有单因子差异对照具有原证据及净收益率差值，3组具有期望差值；仅为训练期归档证据，不作为独立样本或新实验。研究详情与前端已显示实验数、能力数、实际用量和单位成本，无有效分母/用量不完整时不计算。

#### 33项集中开发与真实验收清单

以下均为**尚未收口**工作项，按已有源码直接接续。完成后在对应行更新状态、commit 和实际证据，并同步原编号台账；未达到验收要求不标记完成。P01～P05 共21项，P06～P08 共12项。

| 工作项 | 核心剩余交付 | 真实验收条件 | 当前状态 |
|---|---|---|---|
| P01-01 | Codex、AGY 原生代码生成与真实文件/命令执行 | 正常授权的独立任务实际写出源码、运行并返回原生回执；保留原审批结果 | 部分完成，Codex 双市场研究、AGY 普通 L2 文件/命令、Grok Build 第三方原生代码生成及命令已有实证；AGY 专业研究和跨模型接续待验收 |
| P01-02 | 任务启动、取消、接续及真实失败修复 | 原任务身份、工作目录及已有产物延续，实际成功/失败/取消终态一致；不重派已拒绝任务 | 部分完成，Grok Build 同线程超时取消后恢复已实证；跨模型接续与全面异常恢复待验收 |
| P01-03 | 模型与 CLI 路由、动态 variants、难度、额度及并发 | 现有前端模型目录到实际引擎/思考档位一致，正常授权的接续与切换产生真实回执 | 部分完成 |
| P01-04 | 大总管及专业角色之间的多 Agent 协作 | 原协调工具完成委派、结果返回、协作审查和任务状态关联，实际交付可核验 | 部分完成，非 Chief 双 Agent 咨询及回复自动汇总真实完成；跨角色研发交付和失败重工协作待验收 |
| P02-01 | 自主 Python 实验全链路 | 原生实际 research.py、冻结数据哈希、独立 Python 运行器、实际 result.json 和实验 ID；不手填产物 | 双市场原生源码、独立 Python 实验与平台回放已验证 |
| P02-02 | 回测/统计执行性能 | 共享已有因子/价格索引，使用同一冻结输入对比计算一致性、真实执行耗时和并发吞吐，报告范围与测量条件 | 部分完成 |
| P02-03 | 参数、组合及因子消融研究能力 | 通过已有研究流程记录完整研究范围、参数和对照证据；缺失观察不补造，不将归档对照冒充新实验 | 部分完成 |
| P02-04 | 因子一致性、点时可见性和未来数据检查 | 真实历史闭合观测、时间对齐、可得时点、计算一致性与版本证据，区分重建与原生观测 | 部分完成 |
| P02-05 | 稳健性与统计证据 | 使用现有统计工具形成时间序列相关性、样本不足、独立样本边界及多重检验的真实诊断；区分训练描述和独立验证 | 部分完成 |
| P02-06 | 研究绩效与双市场研究共用 | 复用已有回测/绩效组件，真实历史权益、成本、回撤、归因与基准数据来源明确；两市场同一研究链路 | 部分完成 |
| P03-01 | 首个专业能力自主注册 | Agent 自主完成真实实验后注册，能力 ID/版本/源码/实验证据可追溯，未执行不得注册为有效能力 | 双市场已注册，见下方实验与能力回执 |
| P03-02 | 已有能力参数化 | 复用现有 Skills/工作流/Python 能力，明确参数、适用条件与输出；真实任务执行不同有效参数 | 36 小时与 30 小时窗口复用已验证 |
| P03-03 | 独立任务自主发现与复用 | 后续独立任务自动找到已验证能力并完成真实调用，保留原能力版本与执行回执 | 通用工作流独立发现及两个实际版本复用已验证；专业研究自主发现待验收 |
| P03-04 | 多能力自主组合和普通任务自动学习 | 真实任务使用已有能力组合，按现有经验和技能学习机制形成可复用结果；不另建能力平台 | 部分完成 |
| P03-05 | 真实失败驱动能力版本更新 | 对实际允许的执行失败提炼原因，在正常授权内修订版本，保留前后版本及真实复验结果 | 未验收 |
| P04-01 | 短期/中期任务记忆实际应用 | 原始任务、执行结果及研究/复盘经验自动关联；真实后续任务使用已沉淀经验，不重复写入低价值日志 | 部分完成 |
| P04-02 | 长期经验更新与归纳 | 基于真实独立经验提炼稳定方法，合并重复、处理冲突并更新原记录，不因单次失败伪造长期结论 | 未验收 |
| P04-03 | 远期归纳与低价值经验弱化 | 沿用已有时间聚合、生命周期及遗忘机制，实际跨时间归纳保留来源；不重复开发存储和检索 | 未验收 |
| P04-04 | 跨 Agent 共享、记忆关联与生命周期 | 现有允许范围内共享技术经验、私有经验绑定能力证据、验证实际召回与既有生命周期/撤销回执；不公开私有业务内容 | 部分完成 |
| P05-01 | 新版预算同范围真实成本验收 | 正常授权的新研究真实实验与完整 Token 回执；报告输入、缓存、输出、累计消耗、阶段费用及对照口径，普通研究目标5万 | 部分完成，BTC 复用完整研究低于 5 万，全新源码完整研究待达标 |
| P05-02 | 能力复用效率及执行成本 | 以有效实验/能力为分母核对真实用量，比较独立任务复用前后，缺分母或未确认用量不填0 | 部分完成 |
| P06-01 | 双市场单基准行情与采集闭环 | 现有 Binance/Hyperliquid 真实原生品种、闭合数据、资金流及可得范围验收；只保留唯一基准，不重复落库 | 部分完成 |
| P06-02 | 资金与跨市场风险汇总 | 现有账户、原生资金/持仓/风险只读来源、去重和实际币种/单位一致；不扩大实盘权限 | 部分完成 |
| P06-03 | 双市场专业 Agent、研究及复盘联动 | 已支持两市场的正常授权离线研究、模型回执、历史数据及私有记忆闭环；复用现有角色 | 未验收 |
| P06-04 | 原生执行、订单及保护业务收口 | 核对现有执行代码和真实只读回执/可用的非实盘验收环境；保持原有资金风控与授权，未经授权不实际下单 | 部分完成 |
| P07-01 | 智能体团队与3D虚拟交易大厅 | 原机器人/透明曲面屏规范、双市场实际任务和状态联动，禁止虚构运行状态 | 部分完成 |
| P07-02 | 能力管理与Python实验室 | 复用原页面展示实际源码、日志、结果、能力版本及复用证据，打开真实数据核验 | 双市场已复验，见 Home 执行记录 |
| P07-03 | 四层记忆与研究中心 | 现有页面展示真实经验层级、来源、演化、实验与统计证据，无重复基础页面 | 部分完成 |
| P07-04 | 数据看板与系统设置 | 统一CLI/模型/用量/有效业务产出真实接口联动，双市场主要页面实际交互验收 | 部分完成 |
| P08-01 | 全部源码统一集成及冗余逻辑收敛 | 按实际业务清理重复框架/重复校验，不扩大权限；同步 main，处理并发修改及必要构建 | 待收口 |
| P08-02 | 双CLI、Agent、研究、记忆与双市场联合验收 | 使用现有 Home 数据和真实业务回执核对 P01～P07；失败/阻塞明确，不拿测试数或HTTP成功代替验收 | 未完成 |
| P08-03 | 正式部署及产品体验验收 | 必要构建通过后部署相关现有服务，真实页面、业务接口、Agent 与 Worker 状态核对 | 部分完成 |
| P08-04 | 最终台账与交付 | 同步关闭满足条件的原编号任务、记录实际证据与commit，保留外部阻塞，工作区/运行版本清晰 | 未完成 |

#### Home 执行记录（2026-12-11）

- P01-01、P02-01、P05-01：正式 BTC 离线作业 `74ac99b4-2e81-40b2-ba78-5d0b596bd644` 在 PLAN 预检终结，0 次调用、0 Token、0 个实验。复用其冻结输入，模型事实由 56,740 字节降至 10,626 字节。宏观原文仍在冻结材料，模型获得点时摘要及来源引用。新美股 Python 作业复用加密研究的总预算与阶段额度，源码阶段复用冻结数据契约和既定策略。预算预检保留字节长度检查，阶段 Token 以估算留出输出，终态按供应商回执扣账并保留输入、缓存与输出明细。
- P01-01：Home 主服务使用 root，Codex 沙箱进程对 `/var/lib/openmausbot` 缺少穿越权限。隔离工作区复现后，仅为服务身份增加该目录的穿越 ACL。当次新加密和美股原生会话均写出 `research.py`，记录了实际命令回执，AGY 原生交付待验收。
- P02-01、P05-01：`8ebf2337-5797-4c12-815b-b8560b30dcf7` 源码阶段输入 255,478（其中缓存 236,160）、输出 6,277，计划含输入输出 17,240，合计 278,995。美股 `324d5ba4-029c-4580-9ba4-3aba8025c12b` 计划 14,845，源码输入 289,407（其中缓存 235,520）、输出 3,951，合计 308,203。历史美股作业聚合字段曾将源码阶段重复累计为 601,561，原回执保留。两作业停止于预算门槛，独立实验数为零。删除外层重复汇总，复用候选阶段既有回执结算。源文件任务直接提供两市场冻结字段，合并重复指令和检查。
- P02-06、P04-01、P06-03：NVDA 实际历史 DSL 作业 `38fa42c1-17d2-4c89-9c9a-c8c132da19f0` 完成回放，评估 `93af166c-8f46-5439-bcbe-a17ed632449e`，策略版本 `66eed780-19c0-56d1-aced-0f7e109e65bd`。训练仅 1 笔、净收益 -0.0444%，门槛拒绝，交易所订单 0。GBrain Fact `879` 成功提交，并在同账户、标的和研究角色下按当前时点召回。BTC 失败经验 Fact `880` 已进入后续独立作业 `75c51668-d7a5-4359-8e6a-f7559ec95ef9` 的正式冻结研究上下文，远端状态为 `AVAILABLE`，层级为 `MEDIUM_TERM`。长期和远期归纳仍待验收。
- P06-01、P06-02：BTC Binance 96 小时闭合行情冻结成功。美股 42 个品种映射可查，NVDA 历史样本可回放。两账户原生资金查询无已验证交易所身份及实际成交/资金费记录，跨市场风险状态为 `PHYSICAL_BALANCE_AND_RESERVATIONS_NOT_RECONCILED`。
- P01-01、P02-01、P05-01：`aa6b73d20` 删除重复费用汇总并统一源码任务提示，`3a7820c29` 指明使用 CLI shell 或文件编辑器。BTC 短侧作业 `858fedab-5c19-4d26-9230-f076a47c2aec` 累计 41,934 Token，CLI 表示未使用写入工具，源文件缺失。后续独立波动区间研究 `75c51668-d7a5-4359-8e6a-f7559ec95ef9` 实际写出源码并执行原生命令。计划 16,598，源码输入 145,586（其中缓存 129,920）、输出 4,715，合计 166,899 Token。源码阶段超过 90,000 Token 额度，平台按原预算停止。两次试验的研究范围不同，Token 数只列供应商回执。研究实验及自主能力注册仍无新增。
- P08-03：Home Node 部署 `3a7820c29`，Python 部署 `aa6b73d20`。Node 构建、Python 研究与接续回归通过，六项正式服务活跃，真实页面交互仍待验证。

#### Home Python 实验与能力复用（2026-12-11）

- 作业 `75c51668-d7a5-4359-8e6a-f7559ec95ef9` 的原生源码阶段有 5 次模型推理、4 次命令、首轮输入 26,723 Token。单次探查返回 20,046 字符，任务前附带 5,157 字符的通用上下文。后续每轮重复累计 26,998 至 32,335 输入 Token，累计源阶段 150,301。复用既有专业任务和工具，源码阶段去掉通用会话检索及无关系统提示，直接提供冻结数据字段。
- `b0dfed2d-4d06-49d3-8ec3-a394d08c2713` 的原生源码阶段 49,047 Token，独立进程完成实验 `8c001b3a-65cc-4229-b763-101eb77f735b`，实际结果 286 样本和已验证的 `research.py`、`result.json`、`done.json`。平台登记能力 `cap_42f3fb570fc1f37c`（`research_capability_v2`，`EXECUTED`）。首次作业随后因 Crypto 策略决策反复带入非空账户字段，总计 148,863 Token 后停止。新作业的决策 schema 按原策略合同固定 Crypto 市场并要求账户和标的字段为 null。
- 独立作业 `cbd67961-595e-484d-9499-88f0e141e195`、`f6b35005-8fa4-46c4-a4fd-7967073d6c79` 分别在 60 与 48 小时冻结窗口复用同一哈希源码，实验分别为 `0f78805e-1101-4f28-9e7e-00666e3f5614`（239 样本）和 `5bd56f8e-5c79-48c0-b45e-233158899b25`（191 样本），源码模型调用 0。60 小时作业后续决策预检受 50,000 总预算下的阶段额度限制。48 小时作业完成 3 组策略回测，合计 71,511 Token，收益门槛均拒绝，正式终态 `NO_SUPPORTED_CANDIDATES`。两份 Python 结果报告了源脚本固定的旧训练窗口，作为复用执行证据保留，参数化验收以修正后的产物为准。
- Python 启动器从实验工作目录读取清单，使用已校验的冻结数据标识和哈希。独立非 root 进程验证能够读取其工作目录、返回一致身份，并拒绝越出冻结区间的样本窗口。研究计划范围校验前移至编写源码前。原籍失败作业保留原有终态。
- 48 小时复用作业写入 GBrain Fact `881`，已验证正式私有中期召回。两账户查到 15 条仍有效的评估记忆，按现有独立验证口径均归中期。长期需要通过独立样本；远期归纳需要同一方法至少两个不重叠独立窗口。
- 完整作业 `e75b752f-94c7-47b8-9891-328388a7d380` 在 150,000 Token 总额度内以 104,295 Token 完成，源码阶段 47,431 Token。独立实验 `8067b619-1590-4baf-ae33-4a5a3c104ad6` 使用 36 小时冻结窗口 `[1796845320, 1796974920)`，142 样本，登记能力 `cap_773f55c06366e43a`。两组回测完成，训练门槛无通过候选。GBrain Fact `882` 已正式写入并召回。
- 另一次独立作业 `d435e72f-c2da-452b-842e-3047501243da` 在 30 小时冻结窗口 `[1796867220, 1796975220)` 显式复用上述能力。实验 `6850759f-d95b-4ab2-b8f2-bc777492adb6` 完成并输出 118 样本，源码 SHA256 一致、冻结数据 SHA256 不同，报告窗口与各自冻结边界一致，源码模型调用 0。两组平台回测完成，后续模型收尾失败 `PROFESSIONAL_NATIVE_EXECUTION_FAILED`，总计 62,646 Token 含缺供应商回执时的额度估算。早前 24 小时请求截止于能力来源作业完成前 5 秒，原点时约束拒绝复用。
- Home 正式 Node 为 `aabeb1d74`，Research Worker 为 `67ae47507`。源码构建、已有研究回归和非 root 路径与窗口边界验证均通过。
- 登录后完成正式浏览器验收。交易中心十个菜单依次可见，加密与美股可切换。研究记录打开 NVDA 回放，前端显示一次交易、验证未通过。Python 实验室可展开复用结果和 `research.py`，可核对产物 `6850759f-d95b-4ab2-b8f2-bc777492adb6` 及来源 `8067b619-1590-4baf-ae33-4a5a3c104ad6`。
- `43636bffc` 已部署 Web 和 Quant API。原 GBrain 卡片直接打开现有账户记忆面板，正式浏览器分别读到加密 Fact `882` 与美股 Fact `879`。美股历史沿用已持久化报告状态，已验证缺所需因子的工作项显示「数据暂不可用」，实际回放工作项显示「已完成回测」。未增加导航或存储。
- 系统日志、两市场信号页及数据看板可打开，两市场账户显示正确。美股信号池当前为空。现有资金接口无已验证身份，订单授权为 false，真实资金和结算未验收。行情目录读到 Binance 1 个、Hyperliquid 2 个 Crypto 标的及美股 42 个映射。

#### Home 双市场 Python 与 5 万 Token 复用验收（2026-12-11）

- P01-01、P02-01、P05-01：NVDA 原生作业 `d5fabd73-73c8-48c6-a291-f6dae3d8c763` 冻结 86 根可用行情，原生会话写出了 `research.py`，计划 14,532，源码阶段 42,124，合计 56,656 Token。源码阶段有两次供应商推理，输入分别为 20,033 和 21,024 Token。作业超过常规阶段限额，保留终态与原始产物。原生任务只有摘要结果指令，实际返回的状态与窗口类型不符合共享执行器契约。`42c0bc161` 复用 Crypto 的 PythonResult 契约与显式复杂预算口径，默认仍为 50,000。
- P02-01、P02-05、P03-01、P06-03：NVDA 作业 `37f4321f-25bf-4d3a-94d6-b6090c519008` 用 58,453 Token 完成独立实验 `a96909d3-b49e-4afa-b94b-7962e4764fce` 和平台回放。短时可得性限制使样本为 0，状态 `INSUFFICIENT_DATA`。随后以五分钟决策点和实际可用时点开展独立作业 `be8ca9b6-d33d-49e4-b06e-f6abddab4e5d`，实验 `a5203755-7787-485c-8d51-eb0d31f9bda8` 有 17 个训练观测，ATR14 高低组平均绝对收益差 +0.00980 个百分点，BOLL_WIDTH −0.02195 个百分点。实验状态 `REFUTED`，回放成交 0 笔且训练门槛拒绝。账户能力库登记 `cap_83bcc41fc9c9610e` 与 `cap_0c431ef5ac86ee86`，状态均为 `EXECUTED`。支持正式准入的独立证据仍待取得。
- P05-01、P05-02：第二次美股作业计划输入 13,988、输出 757，源码输入 42,274（缓存 34,944）、输出 1,055，共 58,074 Token。纯行情绝对收益对照保留配置成本，结果未计算交易收益。普通 50,000 Token 的全新源码完整链路仍待实证。
- P03-02、P05-01、P05-02：BTC 50,000 Token 显式复用作业 `09bb1af3-e430-4bc9-bcf6-f543cad8f466` 完成实验 `70a1a3a4-b154-46d7-8228-a2caeea55547` 后受决策预检阻断，冻结决策输入为 26,586 字节，原终态保留。`b70ea6e97` 删除决策阶段重复传入的源码选择目录、失败索引及审计明细，复用既有证据存储与预算，将新决策单次上限设为总额 40%，总额度继续共用。独立的 27 小时复用作业 `1d29772b-5434-4f86-9547-014a280f065c` 两轮决策输入 15,629/16,621 字节，实际 Token 分别 18,526/17,726。累计输入 34,776、缓存 0、输出 1,476，共 36,252。实验 `664058d3-01fc-4233-a2a5-0ca43775de30` 106 个样本，源码模型 0 次，回放 8/42 笔，净收益率 −0.39462%/−1.59632%，终态 `NO_SUPPORTED_CANDIDATES`。窗口不同，仅作为真实成本及复用回执。
- P04-01～03：BTC GBrain Fact `885` 和 NVDA Fact `883`、`886` 已投递并从相应私有研究范围召回。正式美股策略版本 `66eed780-19c0-56d1-aced-0f7e109e65bd` 的留出窗口列表为空。两市场本次召回长期与远期层均为空，缺独立通过的验证窗口。
- P07-01：已登录浏览器切换两市场并选择各自 3D 大厅策略研究节点。两市场显示独立角色、最近专业任务状态和时间，美股节点显示 completed，加密节点显示当时最近的 failed。该状态来自专业任务，研究作业结论取 Research Worker 回执。
- P01-01、P08-03：Home 仍保留原两个正式 L2 任务工作区里的 `parser.py`、`summarize.py` 和原测试，AGY 线程 `3034ad81-5c85-46ba-b2d2-0a63cdfcdca3` 的文件与既有终态匹配。Quant API 与 Research Worker 已部署 `b70ea6e97`，11 项能力/记忆/复用回归与 4 项接续回归通过。

- P02-02：对同一份 BTC 冻结输入（2,520 根分钟线、218 条因子观测、2 个实际规则）各执行 12 批。任务内共享因子/价格索引前后，回放哈希与全部统计均和正式原回执一致。单进程两规则中位耗时 27.53 → 27.11 ms，双进程 128.75 → 130.17 次回放/秒。计时不含首次载入与冻结，吞吐包含进程池启动，结果仅覆盖该短窗。
- P06-02～04：复查正式资金与跨市场风险。资金 `unavailable`，风险 `partial`，原因为 `PHYSICAL_BALANCE_AND_RESERVATIONS_NOT_RECONCILED`，`orders_authorized=false`。NVDA 新策略版本 `3c9ac4b3-7dfc-5125-8fed-662e6eea07bc` 关联评估 `87501aa9-33ff-53e7-a3d3-a813b73105f1`，正式评审读取返回 `REVIEW_VALIDATION_REQUIRED` 和 `CONFIGURED_REPLAY_GATE_FAILED`。试验及历史回放记录显示提交订单为 0。资金、结算和实盘交易复盘缺有效交易所回执。
- P07-02、P08-03：`1209b71fd` 复用现有实验列表、详情、过滤、源码预览与下载界面补齐美股 Python 页签，能力版本栏直接展示已登记能力 ID。Home TypeScript 和 Vite 构建通过，实际登录页面打开 `a5203755-7787-485c-8d51-eb0d31f9bda8`，显示 `REFUTED`、能力 `cap_0c431ef5ac86ee86` 和展开的 `research.py`。Home Web 为 `1209b71fd`，Quant API / Research Worker 为 `b70ea6e97`，六项正式服务活跃。

#### 原台账关联（父任务去重）

| 集中组 | 原有未收口父任务（主归属） |
|---|---|
| P01 | CLI-01/02/03/05/10/11/12/25/26/27/30/31/32/38 |
| P02 | CLI-06/08/09 |
| P03 | CLI-15/16/17/18/19 |
| P04 | CLI-07/20，G03/M04 |
| P05 | CLI-21 |
| P06 | EQ-16/19/20A/20B，M11 |
| P07 | CLI-13/22，EQ-20C |
| P08 | CLI-14，F10 |

以上主归属共37个唯一父编号；跨组依赖按实际证据共享，不重复计数。QR-01～08、CE-06～10、TC-08 等既有专项属于上述工作项，不额外计入父任务；已完成的 CE-11、TC-06、现有 GBrain 投递和前端成本统计不重复开发。原双市场台账见 [US_EQUITY_TOKEN_DEVELOPMENT_PLAN.md](US_EQUITY_TOKEN_DEVELOPMENT_PLAN.md)，原迁移台账见 [QUANT_MIGRATION_PROGRESS.md](QUANT_MIGRATION_PROGRESS.md)。

#### Codex 执行交付

立即接手 P01～P08，优先共同依赖 P01-01、P02-01、P03-01、P05-01，同时完成不依赖原生源码交付的其他工作。一次集中推进完整业务，不要求用户逐项确认或反复输入继续；确需用户正常授权的具体操作必须通过现有审批机制，不自动批准或规避拒绝。不要重新扩建 GBrain、权限体系、CLI 框架、数据库或预算系统。每次有效交付按真实结果更新本节和原台账，提交 GitHub main 后部署 Home 正式环境，并提供实际实验ID、能力ID/版本、记忆回执、Token、部署版本、剩余缺口。未满足的验收不得标为完成。

### 12.51 P09 上游源码集中合并（2026-12-12，用户确认）

**负责人：Codex。状态：DEPLOYED_PARTIAL_ACCEPTANCE（已正式部署，真实联调部分通过）。** 本节为上游融合的最新执行口径，覆盖此前关于 Grok 默认 AGY、能力中心归属、X-Brain 及移动端范围的冲突描述。P01～P08 原台账、业务证据及尚未完成的交付继续有效；共享成果一次验收，不重复开发或计数。

#### 合并边界与架构

- 上游 `milind-soni/OpenMausBot`；目前参考稳定标签 `v0.1.201`，实施前读取最新稳定发布、实际 upstream/main 与本项目 origin/main，固定本次目标 SHA，记录真实 merge-base、两侧提交数、冲突文件和解决结果。此前本项目 package.json 为 0.1.190；上游 v0.1.190～v0.1.201 比较为 1186 次提交（GitHub 文件结果截断），仅为参考，不是实际本项目差异或开发工作量。
- 本任务是 Git 源码集中合并，不是重写功能。未改动的通用模块优先采用上游；保留自研改动、必要依赖和完整历史，按真实冲突解决，不逐 PR 重造框架、不覆盖并行开发成果、不强推 main。允许使用临时集成工作区进行合并构建，最终交付 main，不保留无用开发分支。
- OpenMausBot 是统一 Agent 管理和执行平台；GBrain 是统一记忆中心。**X-Brain 已弃用**，不纳入架构、依赖、通信或部署计划；不得恢复其运行服务。历史文档与回执可保留原始记录，不视为当前架构。
- 普通、自定义、生活、研发、运维、量化及其他 Agent 都是独立能力使用者。大总管只负责需要的协调，不是调用的必经入口。所有 Agent 可按自身任务与现有权限直接使用模型、CLI/SDK、Skills、插件、MCP、应用、自动化、浏览器、Computer Use、工作区与 GBrain；专业数据和能力沿用现有业务权限与账户隔离。不得按是否属于大总管团队硬编码公共能力使用资格。
- **本次新增的是 Grok Build（上游 `grokBuild` SDK 经 ACP bridge），不是另写 Grok CLI 或将 xAI API 当作 Grok Build。** 优先完整继承上游原生驱动及依赖、登录、模型目录、会话、工具回执、资源释放。保留现有 Grok API 及其他已配置供应商；旧 Grok CLI 如上游已弃用，遵循兼容迁移与真实状态，不作为新增交付目标。Grok Build 订阅资格、模型与真实 Token/额度可见性以实际账户和 SDK 支持为准，不假报可用或用量。
- 所有 Agent 均可独立选择供应商模型或使用 CLI 执行能力。保留 Agent 对话模型真源、L0～L3、难度/预算和接续逻辑；模型亲和由实际引擎、能力、配置决定，GPT 优先 Codex、Gemini 优先 AGY，Grok 系列可优先已配置且可用的 Grok Build，第三方 API 绑定模型保持自身身份，原生执行可按配置独立选择；旧默认 AGY 仅为兼容的可配置备用策略，不再强制。切换不篡改绑定或历史回执，不重派已拒绝操作。
- 完整合并上游供应商设置、`openai-compat` 及现有支持的自定义协议；用户能够自行添加多个第三方 API 实例，例如 SubAPI、OpenRouter，配置名称、Base URL、API Key、模型目录自动发现（供应商支持时）或手动模型 ID、实际支持的上下文、档位和工具能力。采用现有凭据存储及动态模型选择；不能写死 SubAPI 地址、模型或密钥，不承诺未实现的协议；API 推理与原生执行引擎独立。保留原有已配置端点、身份与历史会话。

#### 完整源码合并范围（核对范围，不是独立开发任务）

| 范围 | 合并要求 |
|---|---|
| AI Providers / 原生执行 | Codex、Antigravity/AGY 上游更新，新增 Grok Build，保留 xAI API、自定义及其他已有供应商；共享 ACP、模型目录、variants、登录/状态、会话、取消、接续、资源释放 |
| Skills 中心 | 完整继承上游现有 Skills Library、Skill Finder、安装/导入/导出/共享、Agent 技能配置、使用统计、学习改进、内置 Skills、MCP Skills 导入 |
| 插件中心与 MCP 中心 | **完整继承上游已有页面、接口、配置、持久化、发现/安装、应用连接、Agent 使用能力**；MCP stdio/HTTP/OAuth、工具发现与调用、CLI 动态注入、Wrap API；上游不存在的功能不为本次另建平台 |
| 程序化能力 | Script Skill Burgers、可复用脚本/工作流，复用本项目专业 Python 实验及能力库，不另建计算或注册体系 |
| Agent / 协作 | 通用 Agent、团队、独立任务、委派、并发、状态、Activity、工作区、产物及恢复；技能学习与 GBrain 关联，保留原业务角色 |
| 自动化 | Script Routines、零 Token 脚本判断、事件/定时触发、任务通知与执行记录；用于适合的普通业务，不擅自改变量化决策周期、交易风控或研究计划 |
| 生活助手 / 应用 | 继承上游通用生活交互、应用中心、保存应用、网站访问/发布、现有邮件/日历连接、浏览器、Computer Use、附件及文件；不另造生活助手框架 |
| Telegram / 手机伴侣 | Telegram Bot/群组、手机伴侣服务端、配对协议、官方 iOS/Android 客户端兼容、PWA、移动应用中心、状态/通知及上游客户端源码；优先官方客户端直连 Home，实际 Linux 兼容性联调，不自行开发/上架客户端 |
| Android Phone Harness | 保留上游源码，暂不启用、不安排独立设备验收；不安装 ADB/辅助 APK，不新增 WireGuard/Tailscale 或手机控制服务；Telegram 为日常指挥入口 |
| 通用 UI | 完整同步上游实际已有聊天、Simple、Activity、设置弹窗、模型选择、通用导航、任务状态、媒体/附件及响应式体验；合并专业菜单而非覆盖，保留机器人及交易大厅视觉规范 |
| 性能与稳定性 | 通用查询索引、任务取消、附件流式传输、CLI/AGY 工具输出、进程/浏览器释放、前端性能、Bug 修复及依赖；会话存储变动先检查现有数据迁移兼容，不强制另建数据库 |

参考上游重点 PR：#8422（MCP Skills）、#8532（Wrap API）、#8736（Script Skills）、#8940（Script Routines）、#9297（Skills 管理）、#8711/#9070（统计/学习）、#8850/#9036/#9132/#8887/#9042（执行及性能）。这些仅作定位及验收参考，不要求按 PR 拆分移植。Grok Build 参考上游 docs/grok-build.md；其付费资格和使用统计限制须如实呈现。

#### 自研保护及非部署范围

完整保留 GBrain 四层记忆、检索与已有事实/回执、专业能力注册/参数化/演化、研究 Python 独立执行器、冻结输入和验证、双市场量化、行情/资金流单基准、因子、策略、回测、归因、资金与风控、现有专业角色/路由/Token 预算、专业交易中心/3D 大厅、机器人强制设计规范、现有 PostgreSQL/ClickHouse/Redis 数据及 Home 部署。原 Alpha-X 仅为 OpenMausBot 内的量化模块，不恢复独立服务。保留根 AGENTS.md 八条铁律。商业收费、企业 Cloud/多租户不启用；上游独立记忆不替换 GBrain；不增加 Commodities 或开发 Prediction；不增加实盘权限，不提交真实订单作为源码验收。

#### 五项集中执行任务（同一交付，非五轮人为拆批）

| 编号 | 集中任务 | 真实完成条件 | 当前状态 |
|---|---|---|---|
| P09-01 | 上游源码及依赖统一合并 | 固定上游版本/SHA，记录实际分叉、差异和冲突；完整继承上述通用模块，消除依赖与构建冲突，不重复实现 | CODE_DONE（v0.1.204，Git 冲突 41/41；依赖、前后端、伴侣及 Linux SDK 构建通过） |
| P09-02 | 自研业务融合与冲突解决 | 保留双市场、GBrain、能力库、预算、配置、数据、专业页面及历史；所有 Agent 公共能力独立可用，X-Brain 不恢复 | DEPLOYED（双市场历史研究、GBrain、配置及旧数据读回通过；完整业务验收未闭合） |
| P09-03 | 通用能力真实联调 | Codex/AGY/Grok Build 原生任务和实际回执；普通非团队 Agent 直接使用 Skills、插件、MCP 及执行能力；实际可用第三方端点（如已配置 SubAPI）新增/模型发现或手动配置/推理；脚本 Skill 与零 Token 自动化真实运行，保留真实未授权或不可用状态 | PARTIAL_ACCEPTANCE（Codex 和已配置第三方 Grok API 真实 Skills 读取通过；AGY 原有审批待用户决定；Grok Build 未登录） |
| P09-04 | 通用界面及移动端融合 | 已登录 Web 实际操作 Skills/插件/MCP/Providers/应用/Activity，Telegram 群组与官方手机客户端连接 Home、任务状态和应用入口；保留两市场专业菜单及机器人布局；无客户端/账号时只记录实际未验收项 | DEPLOYED（Web 产物、公网及应用/Skills 接口通过；已登录浏览器、手机和 Telegram 待验收） |
| P09-05 | 构建、提交、部署和联合验收 | 必要构建、最小真实业务回归、GitHub main 提交、Home 正式部署，验证原有双市场历史研究/回放/GBrain/任务；记录实际合并 SHA、运行版本、回执及剩余缺口，不以编译通过或文档代替完成 | DEPLOYED_PARTIAL_ACCEPTANCE（已合并提交和正式部署，真实验收剩余项见下） |

执行前 `git fetch origin main` 并读取根 AGENTS.md，确认并行任务最新改动。依据实际 upstream 目标进行一次集中集成、构建、提交、部署与联调，不要求用户逐项发送继续。不重复建设 CLI、MCP、插件、Skills、权限、数据库、记忆及调度框架。以本节为 P09 唯一进度台账；涉及 P01～P08 的实际交付同步原编号状态，不新增重复台账。完成时列明真实冲突数、涉及文件/行数、上游及 main SHA、被保留的自研差异、正式服务版本与业务回执；没有 Grok Build 付费资格或实际第三方端点/手机客户端时不得伪造运行成功。

**2026-12-12 Home 合并证据：** 基线 `712bec7c4094a030b55cb4b4ab2131688272104d`，上游稳定版 `v0.1.204` / `13e23f8e82a80d8d22c9dab1f092b9985a1b3555`，共同祖先 `5b4db98d91bca0a77480658b9e086a0cee52f7f6`，自研独有 314 / 上游独有 1291 提交；初始合并 4283 文件 +403680/-121644 行，41 个冲突全部处理。TypeScript Web、server、phone protocol、Vite、server bundle、companion bundle、Linux native SDK 均通过。既有路由/配置/记忆/Skills及应用回归303通过1跳过；工具目录64通过。为保留自研 workflow 和 execution_intent，通用工具目录 default 66589 bytes、non-chief 58055 bytes、full 84715 bytes（实测后重设2%预算基线，Gemini 56000-byte fitted limit 不提高）。普通与量化 Agent 目录均可发现公共工具与 codex/agy/grokBuild，量化仍按现有角色范围。构建时尚未调用真实 Grok Build、第三方 API 或手机客户端；后续部署证据见下。原 Python 量化源码无差异，不迁移业务数据库；不启用 Phone Harness、不恢复 X-Brain。Web 构建单次使用6GB堆内存。

**2026-12-12 Home 正式部署与实际业务回执：**

- 双父合并提交 `ac4dd6314995b37013aa2b847b8fc75e5db0a503` 已推送 main；最终 4289 文件 +403763/-121672 行，运行版本 `0.1.204`，部署标记为该源码 SHA。部署前 13 Agent、579 个历史任务，无忙任务；旧运行产物和原数据快照已保存至 Home `native/backups/p09-ac4dd6314-20261212132456`，未执行 registry 格式3迁移。部署后 6 个服务 active，公网入口 HTTP 200，CLI doctor 返回 ok / 5 available engines。
- 实际发现量化账户接口 502，根因是 Home 重启后 Docker IP 漂移，旧 PostgreSQL/Redis/ClickHouse 地址失效；备份原 quant.env 后仅修正 9 项现有连接配置为宿主机固定端口 PostgreSQL 15432、Redis 16379、ClickHouse HTTP 18123，保留原凭据、数据库、账户及交易设置。PostgreSQL 真实只读连接、Redis PING、ClickHouse SELECT 1 通过；重启量化四服务后无新的连接拒绝/HTTP500/Traceback。
- 双市场账户及角色接口均 200，各1账户和6专业角色；CRYPTO 历史研究列表30条（12完成、17失败、1取消），真实已完成任务 `1d29772b-5434-4f86-9547-014a280f065c` 详情200；US_EQUITY 列表14条（6完成、8失败），历史任务 `be8ca9b6-d33d-49e4-b06e-f6abddab4e5d` 详情200。列表数量为接口返回页，不等于全库83任务（30完成、52失败、1取消）；实验库36条（28完成、8失败）。本次读取既有真实实验/回放字段，不声称重跑回测或执行实盘。
- GBrain 实际检索返回18项、7066/8192 token，0.61s、degraded=false；长/远期页面分别2/1；能力发现 complete=true、writeEnabled=true。Skills 库接口200（2项），本地应用3项；插件连接0、MCP 自定义服务器0、例程0、配对手机0。没有启用 Phone Harness 或恢复 X-Brain；旧独立系统应用入口不再返回。
- 真实已配置第三方 Grok API（不是新建 SubAPI）：非 Chief 新闻 Agent 新线程 `8b08bd4f-446d-4ddc-8a45-da4716096613` 完成，数据库工具回执 `9b281221-b4e7-40b2-be9d-0b5325434a4c` agents_skills_list ok=true，0技能。Codex 非 Chief 研究 Agent 新线程 `795f8e43-3785-47dd-a206-97e96d6a0019` 完成，回执 `72d88c25-ee5e-418d-840d-6f605db16d96` skills_list ok=true，返回已验证工作流 check-python-source-syntax-in-the。AGY 分析 Agent 真实线程 `87fad316-279c-4e40-975d-4107864d0e2b` 已到 MCP skills_list 审批，尚未执行完成；保留原有审批，不自行批准、绕过或重派。Grok Build 原生 SDK 1.5.3 实际加载且供应商目录6模型，authenticated=false，需用户有效登录/资格后验收。Codex/AGY 账户可用，目录分别16/8模型。
- 剩余联合验收：Grok Build 登录后原生任务；AGY 等待现有审批决定；非专业普通 Agent 真实任务（当前13实例均为专业角色或总管）；新自定义端点配置和真实 SubAPI（当前无明确 SubAPI 实例证据）；实际外部 MCP/插件、Script Skill/零 Token 例程、已登录浏览器、Telegram/官方手机真实连接；实际完整研究/回放重跑。上述未验收不伪报，不增加无用框架、权限或交易动作。


**2026-12-12 Grok Build CLI 第三方 API 追加整改：** 官方稳定 CLI 1.0.106 已安装至 Home `/usr/local/bin/grok`，实际 ACP initialize 返回 grokShell=true/agentVersion=1.0.106。保留原 SDK 驱动，新增在已有 Grok Build 实例内选择官方 CLI 的第三方端点模式，复用 `grokAgent` ACP、既有模型目录 API、CLI 三档配置和现有认证机制。AI 设置支持选择现有供应商地址、完整目录、搜索及默认模型，CLI 密钥由用户在正常设置页面单独提交，不读取或迁移其他供应商已经保存的密钥。按真实 `/models` 生成独立 Grok CLI config，使用官方 API-key 方法认证，未验证的引擎不得标记可用。原 Grok SDK 仍可使用官方登录；未提交 CLI 密钥之前不改变正式实例绑定。保留 1.0.41 已验证的原生工具范围限制，1.0.106 的精细工具范围仍需真实验收，不放宽权限。第三方真实推理、代码生成执行、登录后页面操作尚未验收。

**2026-12-12 Grok Build 多模型配置整改：** 复用现有 `ModelCatalogChoices`，支持完整远端目录搜索、多选及自动目录模式；显式启用列表独立于默认模型，默认模型仅从启用目录中确定，未显式指定默认时使用目录内首个启用模型。保存后 CLI TOML 的 allowed_models、Agent 可见模型、三档 CLI 资源目录按同一启用列表生成；已移除的模型不得直接运行。旧配置未指定模型列表时兼容为自动完整目录。保存沿用独立 CLI 凭据输入，不自动复制现有供应商密钥。相关回归91项通过（含多选与默认模型分离新增页面测试），正式第三方 CLI 认证与多模型实际推理仍待配置后验收。

**2026-12-12 Skills Finder / Library 统一整改（SK-01～09）：** 正式环境启用 `features.skillsLibrary`，原有五项已审核技能直接由既有 Library 注册表投影至 Finder，无复制，不改变四项 everyBot 与 quant-strategy-matching 单 Agent 分配。Finder 根目录显示所有已注册技能；新建、导入、外部技能复制及插件技能使用同一 `installLibrarySkill`，名称/内容/附件及执行位一致时复用注册，同名异版本不覆盖；共享范围映射现有全局、部门及 Agent 分配，沿用既有停用和审核机制，更新保留旧文件版本，移除归档，保留原有自主学习和工作流登记。新增 Finder 技能默认停用，用户审核后使用现有启用开关；原有已审核工作流保持不可随意编辑。内置、Codex、Antigravity、Gemini、Grok CLI 路径仅发现候选，不自动授权或安装专属技能，链接目录只发现候选，复制注册后共享。Finder 可见时30秒刷新及窗口聚焦刷新；既有私有技能保留原权限与同名覆盖优先级。旧 workspace 注册表兼容保留，正式环境无旧工作区注册需迁移；设备级动态分配尚未并入 Library（当前支持全局、部门、独立 Agent），不新增第二套授予机制。相关99项回归通过，其中新增验证导入、去重、审核、Agent 范围和版本归档。

- **正式验收（fdcc2dc01）：** Finder 返回42项（5项注册、36项本机候选：Codex6、Antigravity17、OpenMausBot13，1项私有），`/api/skills-library` 与 Finder 的5个注册名称完全一致，逐项文件预览成功。13个 Agent 的正式技能接口核对，四项全局技能覆盖13个 Agent（大总管有同名私有副本优先，故其 library 计数3），quant-strategy-matching 仅分析 Agent 有权使用。Codex 美股研究实际任务 `338b4c3c-20d9-4844-a60d-581710802cfc`、skills_list 回执 `9b52c127-9f7d-4e69-853c-528d6bd7539e` ok=true，完整返回4项；第三方 Grok 美股新闻实际任务 `54e0958c-3bf9-48db-977b-2b43e9761e37`、agents_skills_list 回执 `6cd58d12-c2e5-4b86-8eb4-cb21dc520f88` ok=true，带 query 的匹配结果2项，非完整目录。未启动额外技能执行或修改授权；原生 AGY/Grok Build 实际任务验收仍待后续正常可用条件。正式六服务 active，公网200，双市场账户正常。

**2026-12-12 T01～T04 集中联调：** Home 正式 Codex16/AGY8/Grok Build25 模型，Grok Build 第三方 CLI 已实际认证。T01 修复已配置 Grok Build 不可用时未经 fallback 配置直接走旧路由的问题：默认首选已配置档位，只有允许 fallback 才选择其他引擎，并优先已有任务类型备用配置；显式 engine 不回退。T03 修复任务共享记忆延迟写入回执的知识键丢失，已提交记录在后续 tick 确认 committed 后更新既有 publishedKnowledge 映射，后续 supersedes 关联真实旧 slug。未修改凭据、模型绑定、审批模式、交易配置。服务端类型检查、92项必要回归及 server bundle 通过。

- T01 Grok Build 原生线程 `f265f21b-fcda-4408-84af-450090d01590` 首次35秒取消；同线程恢复实际生成 2025 字节 summarize_skill_inventory.py，原生写文件和 py_compile/--help 成功，回执 `0d9cf478-793b-45e7-a442-ea9078678aa7` / `33c96bd7-53d4-4944-bc50-6ccc239876a5`；恢复过程 session load 41ms、首响应24.1s、总64.7s。实际 Finder 42条去标识化记录输入发现每组 enabled 错写全局42，原失败对照 inventory_validation.json 保留，同线程发起真实修复。另独立审查 `9069df32-7ef4-47ad-9416-9330ac8c8b07` 原生推理完成（首29.2s，总37.7s），但 Full Access 大总管通过文件工具枚举全库，错误报告受限 quant-strategy-matching 可用；正式技能 API 仍仅授予4项（3共享+1私有覆盖），不能将目录枚举当作已授权 skills_list 或有效调用，未改变既有 Full Access 配置。
- T02 Codex 美股研究独立线程 `3468cfc2-0811-473a-8fde-dfa62faf892e` 从 skills_list 自主发现已有工作流、实际生成 verify_skill_scopes.py 并核验真实注册摘要。Python 工作流 run `ab1db8bd-3268-4211-addb-5cccb54e90a1` / SHA `58c43cf4f88492d45f2a743c3ef206c3740f4fbe9f167d4eb39846429b0dc7b4` OK；JSON 分析 run `35be7a81-0bee-4e6f-891b-29b416ee1004` / SHA `2ef037ae77d08a651ecd58c1209110878cd4cf728c5d0d4a168ff43034f509a7` OK，实际输入摘要5项、global4/agent1，原 run history 核验成功。普通任务自动注册新技能和真实技能版本修复仍待验收。
- T03 真实 GBrain 共享检索20项，8114 tokens，degraded=false；中/长/远期页1/2/1，远期页 cb52c702-53cc-5d0c-9ec8-a364bdab6ea0 的两个长记忆引用通过原生 get_links 回执确认。此为现有知识证据，不是新独立跨时段归纳。专业 Agent 的 T02 任务未获得 gbrain_memory 入口，不尝试越过专业私有记忆范围；当前13个均专业或 Chief，未新建测试 Agent。自动共享长期更新、远期、遗忘仍待真实独立普通任务和专业记忆闭环。
- T04 美股新闻 Agent 第三方 Grok API 线程 `4927d864-be19-43f1-9335-e078ee8c3210` 真实 coordinate_bots 双咨询，AGY 美股分析线程 `50b29ddc-1b82-408e-9aa2-0399605d2372` / assignment `d2b9f65c-436e-4cab-ae54-fb954dc659b6`，Codex 美股复盘线程 `06c4645b-40f7-4bd1-a19a-a424539e90b2` / assignment `7e548dd4-c653-48ee-aa3f-80059ade08c6`；实际任务自动回复、汇总、job completed，另复盘 Agent 自发二级咨询2个实际任务。此为无交易、无配置变更的技术审查咨询，不等于两 Agent 各自独立执行回测或研发重工。

- T01/T02 后续真实失败回执：Grok Build 原线程修复 turn 已结束，但独立复验实际脚本 SHA `fd35dfc2234ee5e05123267bd3b04d819d7b85f50d2eb304d1434574f776fbf5` 未修复，每个来源仍错误使用全局42；回执 ade31d1f-f88f-48f0-a993-57071b974b5d、f13bd7c9-4bd0-4852-b5e9-64cd44beae2d、65e77d99-83cd-47ea-8a37-a5a50ee808b3 的 Bash 原始 exit_code=2 而外层 ok=true，不能将 ACP completed 当成命令成功。修正这一回执及任务脚本的工具调用受安全检查拒绝，未写入，不重试或换路径；保留真实失败证据，不能注册为成熟技能。T01 原生生成/执行/取消恢复已有真实实证，错误回执及自主修复仍未闭合。

**2026-12-12 T03 普通研发 Agent 实际共享记忆闭环：** 增加长期使用的普通「研发运维智能体」`c94f93c3-fd48-40cf-b304-e636346f8f06`，Codex gpt-6.2-sol medium、Ask、非 Chief、无交易权限，不改变原13个专业/总管 Agent。由既有任务入口显式 shareKnowledge 创建真实线程 `b6ec0da7-a398-4ab4-a29d-15f4fcff98eb`；skills_list 回执 fc28a45f-0a82-4352-89e2-340f71fd1684，实际读取两份长期和一份中期记录，首次 document 因模型 UUID 格式失败 a5e24e6c-b362-45ba-8d9a-172f94a35603，Agent 自行纠正后提交 6da7991e-09fe-48f1-a0e4-961bc7912dea，state=committed、slug `openmausbot/memory/medium-term/d78124dd-e077-4bac-ac22-9bb0b6292298`、revision `34b81224-e0e3-4c52-8bc2-5ac46a3efc59`。正式读回及两份 LONG_TERM 引用通过；中期页增至2。新经验明确 Python 语法检查与 JSON 结构剖析的证据边界，历史工作流运行并非本轮重新执行。适配层自动为未提供合法 UUID 的 document/remember 生成任务和实际载荷确定的稳定请求 ID，保留合法显式 ID 与 receipt 查询语义，原服务端校验与权限不变。类型检查、67项相关回归及 server build 通过；自动 ID 的正式写入尚待独立后续任务验证，不能将改造前 Agent 自行纠正的回执计为改造后结果。长期跨任务更新、远期独立归纳、遗忘和技能版本自主修复未关闭；上轮受限的 Grok Bash 回执与任务产物修改未重试。

**2026-12-12 T03 共享记忆重复发布收口：** 通过正式 GBrain 逐篇回读确认上一轮的主动 document 写入 d78124dd-e077-4bac-ac22-9bb0b6292298 与自动 capture 634a796d-ebfd-59b4-85b6-1995d6f9a62c、93a21b63-179a-560a-8fe3-4812b4f1e27b 共享相同任务与主要内容，存在重复沉淀。`captureTurnFor` 从实际成功的 gbrain_memory document 回执标记已提交轮次；自动整理继续保留任务笔记，只有来自未提交轮次的实际证据才允许再次自动发布，原权限、其他任务的自动学习与 GBrain 服务端证据要求不变。保留历史三份文档，未自动删除。TypeScript、68项相关回归、server build 通过；新任务真实写入及去重仍待部署后验证。

**2026-12-12 T02/T03 收口及回执整改：** 上轮普通研发审计线程 `0dd50300-4a0e-4021-afd6-1a2e546e6178` 已 completed；实际 JSON 工作流历史 `318b4b16-6ea6-4472-bc9a-772c68c81bc2` / `d81e2d36-9a91-4326-8632-84519988166e` 版本 `2ef037ae77d08a651ecd58c1209110878cd4cf728c5d0d4a168ff43034f509a7` 均 OK，输入 SHA `f7a0146f810d005bba3b0150b53199d7c82630cc8f45800ba4aa17e1efe78d71`；7条实际 GBrain 文档、14链接、8长期引用，不是8个独立实验。原生工具自动生成 requestId 的长期写入回执 e33dfc24-93a7-4eb9-bb50-2c350757cb4c committed，slug `openmausbot/memory/long-term/baefed29-f17c-5a5e-8da6-ee27faa24373`，revision `99381482-c4f1-4edf-854f-355e684ebd33`，回读确认7条引用。中期仍4项，长期3项，远期1项，证明同轮显式写入未再次产生重复共享文档。真实 skill_manage 回执 530110ad-a4ad-41c4-95f0-3ae497fdb714 创建私有 `gbrain-engineering-evidence-audit`，SHA ac081c722c4f9c8f28f7c0bd8abf82c04dce4d64cf5879256423a49948993ba0。此次源码改造让 run_workflow 回执包含运行 UUID、注册版本与终态，版本冲突返回当前注册版本；统一裸 slug 和 [[slug]]，同一来源不得重复计数。工作流运行/续跑/修订复用已启用技能范围，旧全局运行入口不再越过 Finder 停用状态，版本替换保留 everyBot。相关26项回归、TS及 server build 通过。上轮受限的 Grok Bash 回执操作未重试。

**2026-12-12 集中实际验收（7bff74f9c）：** 普通研发线程 `f49f171c-5b11-4943-b146-27b010f92d7d` 真实新版回执 `535a6b01-89f8-4bd7-aff9-4b216fd0843f`：run `6f874915-a4ed-4248-9431-60c9442ca2a2`、revision `2ef037ae77d08a651ecd58c1209110878cd4cf728c5d0d4a168ff43034f509a7`、state ok，实际8条 GBrain 清单、21链接、10长期引用、SHA `709dc135e551b532ac33fc65203c10366efb30cbd48a06e041d95d9a1251d087`。Agent 自主修订 `gbrain-engineering-evidence-audit` 回执 `3e4b59a1-1a50-4d3e-918c-ca1a92046afc`，旧 `ac081c722c4f9c8f28f7c0bd8abf82c04dce4d64cf5879256423a49948993ba0` → 新 `f8035f0a51281d71edab787054429ef7fb6ac5460b51a356bc010f74c2b8ce17`，由私有转为 Library approved，保留研发 Agent 定向范围，Library6项。此为真实回执缺陷驱动操作说明技能演化，不是执行器 workflow_edit repair 的旧版脚本修复。新长期记录 `44c2e3af-c3e4-5542-8e76-e6af9dbbe668` committed revision `bf5b9c3f-87b2-44ab-b1e7-842e8f7328e9`，真实回读链接上一版 `baefed29-f17c-5a5e-8da6-ee27faa24373`，中期仍4、长期4、远期1；两个独立任务长期经验引用与修订验证，自动重复发布未出现。真实 handoff.md SHA `e8d6ab32e06642f339b89e1e6693ccde5cb015410fdd4fc065269635eafb2fc2`。同线程切换 Codex → AGY `gemini-4-hydrogen` variant high，保持默认 Codex/Ask；AGY 文件读取回执 `bfc6a50f-a2af-4b82-a9c5-14ef2364855d`、`2d05dce9-12e3-4cf2-9f3e-05b925fc3cde` 成功，终端哈希核验进入既有 Ask 卡片 `3b2f907f-a7fe-4155-9ad1-d3c68ee7ec44`，未代替用户审批，完整接续未验收。
- T04 新独立联合研发 `b5d283c4-b0e7-4f67-9afa-6a242d27379e`，官方 Grok Build native search/use_tool MCP 实际 list_bots `e9bb99b9-b200-4ed0-9a8c-0831a642d6b1`；coordinate_bots `b29f6342-4af6-4ff5-89fe-f08f3be929ad` / `2bc06431-cf48-4069-928d-caac447c9840`，AGY 美股分析 assignment `bbb77800-cdbf-4c72-b78c-c673b46c12ab` / `7f8f2b52-be64-41f1-b5a7-46b84779973c`，Codex 美股复盘 assignment `5a114c99-f291-40ea-b67c-1e0625a596e0` / `c45e8275-d408-4e65-91bf-4f3c7dfbe990`。两个子任务均 completed，真实返回聚合/校验函数，主线程自动接续并生成 memory_reference_summary.py。独立执行真实8条输入，退出1，字段 doc_count/document_count 不一致。最终 SHA `84bfb742078f077ac0c130724166fab2e8d554b6c42c99667f09db27953643a5`；系统重复调用5次保护 `c986d983-318f-4abc-ae75-36db32450d46`，正常取消主线程保留产物，不重试或绕开保护。联合任务分派/返回/产物集成与 Grok 原生 MCP 调用有实证，最终业务验收失败。原 Grok Bash 回执受限操作仍未重试，原生 Skills 工具发现完整兼容、远期跨时段归纳、遗忘、可执行工作流失败版本修复均未关闭。


**2026-12-13 home-intel F01～F05 / Q01～Q02 集中整改：** 正式应用在 `192.168.2.130:/agent/OpenMausBot`，原 PostgreSQL/Redis/ClickHouse/GBrain 继续由 home-amd 提供。保留原生 CLI 自主规划、编码、调试与接续；平台仅提供真实回执及按需记忆、技能、协作能力，普通开发不强制执行专业任务流程。脚本 Skill Burger 从暂停记录中原始程序计算 SHA-256，接续即使已注册版本发生变化也返回实际执行版本；复用既有保存、权限和历史机制。自动记忆整理将模型返回的裸 slug / wiki 引用与实际读过的来源归一去重，避免同一长期来源被重复计为远期父项。72 项针对回归、TypeScript 和服务端构建通过。F01 原生 Grok Bash 回执、F02 自主失败修复、F03 实际可执行能力失败版本修复、F04 完整联合研发交付以及 F05 跨独立时间窗口的归纳和遗忘仍需实际证据；不重复或绕过之前已停止/受限的操作，不自动批准 Ask。

Q01：原采集角色 `omb_quant_collection` 缺少既有 `public.market_trades_aggregated` SELECT/INSERT 及对应序列 USAGE，实际 PostgreSQL 42501。按 engines/alpha-x/README.md 既定角色契约，仅恢复该行情表与序列权限，不改账户、订单或实盘权限。BTC 原生 Binance 订阅恢复，实际15秒记录写入；采集心跳依据新鲜订阅观测而非仅线程存活。Q02：现有 Binance BTC 与 NVDA 单基准数据，2026-12-13 06:45～06:57 UTC 实际缺12分钟；沿用原 collector/backfill 和已有 ClickHouse 表，精确补取 BTC 12根/12资金流、NVDA 12根/12资金流，四表实际回读12/12。未用零值或补造记录，未复制行情数据库。仍须区分此窗口验收与全部历史覆盖，以及停机时不可恢复的逐笔/L2观察。


**2026-12-13 F01～F05 全局能力集中整改（home-intel）：** 不修改 CLI 原生开发流程、模型/权限、重复调用保护或量化业务规则。F01/F02：Script Skill Burger 无效判断选项仍保留暂停状态，回执及历史记录不再将等待输入冒充执行失败；真正失败仍记录失败，不增加外部重试。F03：复核正式历史回执，原 `node-source-syntax-check` 旧版 c586268426e3563956be25b91b1f7621a9057d7f75553e51652b8e6a8fe02dbb 固定文件名 bundle-server.mjs，在任务 67a9d709-8f47-4285-b9ca-5e0924bb6086 执行实际文件 after-pack.mjs / bundle-updater.mjs 时失败，run d2dee543-1ce7-4291-a241-e50b7e9fdc06，回执 6d14ab0d-0c77-40fb-8bc4-611b3222edf8；原生 workflow_edit repair 回执 723b499f-6473-4a47-b86f-f98fd0284727 自主改为参数化新版 89c559cbb1fadf1c44bc6c56831667ecc2eee2c6ea2558f2e0749da2f7ed8430，同任务 run 228e81bf-b6de-49bc-b875-e0eb9ee1642e 与原生回执 c824ebcb-441c-4cc3-9e36-d0bba94d6a44 成功；独立任务 ab4ec810-e1a3-497e-b3da-aa108cd169ee run 848b717f-f064-45c6-85f3-e54b41be52ca、原生回执 722121d7-b351-46fe-9255-1b9e6c285b9a 实际校验 build-model-catalog.mjs / bundle-server.mjs 成功。该链路是已有真实记录补验，非本次重新执行，证明这一类技能参数化、失败修订及独立复用，不代表所有技能都支持任意自主修订。

F04：复用现有 handoffFiles.carried，仅无附件咨询且原有受众/工作目录一致时允许跨请求合并回答；实际工作需独立交付，避免相同文字但输入或产物不同的任务被误合并，不变更同一请求的重复调用保护。F05：本地记忆整理以首行及完整续行判定重复，移除完整重复条目而非仅首行，保留不同证据的同名笔记；实际长期共享文档四份来自 12-08 与 12-12，后两份具有旧来源引用链，不能仅凭四份文档或更新时间声称四个独立实验。原远期页保留，未制造历史或删除共享记忆。83 项定向回归、服务端类型检查及构建通过。剩余：F01 Grok Bash 原生退出码及跨模型完整执行、F02 通用自主修复闭环、F04 独立联合研发实际集成成功、F05 独立跨时段归纳及 GBrain 远程遗忘实际回执。既往受限或停止操作不重新提交，不自动批准 Ask。


**2026-12-13 F01 Codex → Antigravity 同任务接续正式验收：** 用户通过现有设置将研发运维智能体及对话权限调整为 Full access；原线程 `f49f171c-5b11-4943-b146-27b010f92d7d` 继续运行 Gemini 4 Hydrogen High，原 Agent 默认 Codex 不变。真实原生 Python 命令回执 `64336c35-26a8-4b0e-b857-3b332a7cb95b`、`01181eae-0502-45d5-aedf-a2decdacae69`、`ff915692-88a3-43bf-9c93-01f131133c55` 均成功；新文件写入 `ad3b410d-a083-47f1-8f29-9745ff45e76b`、回读 `1a74c1f7-45de-4f3e-b99f-19baf7c056b4`，生成 `cross_model_acceptance.json` SHA-256 `fbaa95d0c7e619c3acc3cb5db1afc4ad39ae1ad65fb20537d6f6888d61f11521`。原清单、交接文件 SHA-256 均不变，实际复算 8行/21链接/10长期引用，分层4/3/1，引用6/11/4，长期引用6/2/2；服务器独立复核通过，job completed，completed=1 failed=0 needsInput=0。本次接续使用同一任务原目录和原始本地历史快照，非实时 GBrain 再查询；未改运行源码、权限配置或交易配置。F01 此方向本地研发交付与验收闭环通过；Grok 原生退出码错误、其余方向跨模型接续不据此标记完成。


**2026-12-13 F01 Antigravity → Codex 反向接续正式验收：** 原线程 `f49f171c-5b11-4943-b146-27b010f92d7d` 使用现有任务模型切换接口切回 Codex gpt-6.2-sol medium，工作目录、用户已设置的 Full access 和 Agent 默认模型保持不变。真实原生命令回执 `7a0c9062-934f-4e00-9a6b-66b02c6cf0f3`、`ecdcd9e5-dea1-4f02-b483-93d1fb1ff1d8` 均成功，实际生成并回读 `codex_return_acceptance.json` SHA-256 `a9d3f7d2c44fce319c3762c5964f0444b71b282069b22c34f4f3b25b0c5570c1`；三份输入哈希均保持不变，8行/21引用/10长期引用及全部分层、数值缺失统计与 Antigravity 报告一致，独立复核通过。实际 job completed，failed=0、needsInput=0。Codex ↔ Antigravity 同一任务的本地文件研发交付及双向执行接续闭环已验收，不代表实时 GBrain 查询或 Grok 接续及退出码已验收。本次仅追加真实验收记录，不改运行源码、不重启服务。


**2026-12-13 F01 三 CLI 六方向接续实际验收：** 原研发任务 `f49f171c-5b11-4943-b146-27b010f92d7d` 在 home-intel 同一工作目录、用户既有 Full access 模式下完成 Codex → Grok Build (composer-2.5) → Antigravity (Gemini 4 Hydrogen High) → Grok Build → Codex (gpt-6.2-sol medium)。四次模型切换和各次原生实际执行、文件交付、最终 job completed 均已验证；连同既往 Codex ↔ Antigravity，六方向文件研发接续覆盖6/6，完整业务验收4/6。Codex→Grok 原生命令回执 669a1b8d-135f-4159-a0f8-719214379bb5，生成 grok_handoff_manifest.json（c29538d297584a07b562c922f692139c4fa52b5e5446c548a88617f14aaa6c27），实际哈希、8行/21引用/10长期引用正确，但错误要求 Codex 报告自含自身哈希，status failed；一次明确纠错后 grok_handoff_corrected.json（4345883ff3d1cbba5108308b92d8c25c76eb503ebd123b063df6eab1059ee890）仍 failed，保留原报告不继续重复纠错。Grok→AGY 原生命令回执 7b093c12-d60b-4562-ac8d-d39b8c8372cd、8944cede-6d9a-48b3-bee3-f716eb6a2c40，生成 agy_grok_handoff_review.json（2e8fc40e11412537c27e0a4f2a42631ade464ade31f6154036c0ebbd7a6017e8），integrity_passed=true，原两份失败状态不改。AGY→Grok 实际读回执 c7b647eb-947f-4119-90bb-53cf1fdd0ff3、产物修改回执 6042254e-aa94-42f1-9b28-9f2ced33c7be，生成 grok_from_agy_evidence.json（e06626ff81b5c2f0ba35c9c7c21bcff614aa4d8b53ddd450b3cf3960ba29e328），正确继承 AGY 统计及两份 failed 状态，列出的5个哈希正确，但漏列两份指定 Grok 报告，回复错误使用 AGY 输入哈希作为输出哈希；业务交付未完全通过。Grok→Codex 真实命令回执 76bda080-c527-4860-a7fd-6a2be83eeb57、3ef772a4-246e-4752-a55b-1ab9228fdbe5，生成并回读 final_cross_cli_audit.json（66f4aac5bbf65b6b3f8c13a78e2f5f07a6391399d73585949ebcf1961f9dff9d），服务器独立复核8份输入实际哈希一致，明确保留原始失败与字段遗漏，job completed。六方向任务上下文/文件/原生执行接续已实证，Grok 业务判断、指令遵循、原生退出码映射不能据此宣布完成。仅本地历史文件接续，不代表实时 GBrain、技能或交易验收；未修改运行代码、权限、交易或供应商配置，未覆盖失败证据。

**2026-12-13 F01 Grok 四方向集中收口（home-intel）：** 运行源码提交 f758bbae0，复用 Grok ACP updateFilter 将 Bash 非零 exit_code、超时或信号映射为失败，保留真实输出及退出信息；服务端类型检查、构建、正式部署及服务健康检查通过。历史原生记录共发现5次非零退出却标为 completed 的情况，不回写历史。正式同任务 f49f171c-5b11-4943-b146-27b010f92d7d，使用实际 grokBuild / composer-2.5、antigravity / gemini-4-hydrogen high、codex / gpt-6.2-sol medium，保持原工作目录及 Full access，Agent 默认模型不变。初次误用 SuperGrok 实例 grok 导致自动回退 Codex，所产 grok_codex_recheck_v2.json 排除；随后使用已配置 grokBuild 实例。Codex→Grok 首次复核哈希正确但遗漏完整 totals 与 status；保留中间报告，后续原生失败回执 668d405a-3c8d-4c0f-be6f-19a4c4cf8c36（真实 exit_code=7，ok=false），随后成功回执 8fab1cf8-3cfb-40b4-8fa4-af7e9e839e4c 及读取回执 0648c199-0fa0-4511-81f6-5df0d2d95d93，交付 grok_codex_native_final.json（SHA-256 0d8f88664020309e513bd3694c48733b36216f37c24fd1ecdf6bc6de5d95c987），三个源文件、Codex 报告哈希及完整统计均匹配。Grok→Antigravity 真正独立复核回执 6262207b-115a-44c5-9d08-79b85e8d8f02，交付 agy_to_grok_v3.json（68e307dcb38f28b8765cd0e858a0530b8597034f6e686a8e8b02734c29e42ead）。Antigravity→Grok 成功回执 e74b1bad-6c7d-4341-811b-1a63d89fdbbe，交付 grok_from_agy_v3.json（7e59c3e7f12c33f6bf779a013e4656a832a6cad5cfdd8c09fd85b93e6e4f3abb），8个输入哈希、源报告哈希、完整统计和历史失败状态均通过独立复核。Grok→Codex 成功回执 bda27dbd-e3fd-415c-97c8-6729a25ab375，交付 final_cross_cli_audit_v3.json（5d66b7cd37143f3e4d045f65165dc27dc65d9f585160f310ce3ffa94f48beff6），18项检查全部 true，服务器独立复核10份输入哈希与完整统计、历史失败状态一致，status=passed。结合先前 Codex↔Antigravity 两方向真实验收，六方向本地文件研发接续均有通过证据，F01 此范围完成；不代表 Grok 任意复杂任务指令遵循均通过，亦不代表实时 GBrain 查询、实盘交易、F02/F04/F05 的其他剩余范围已验收。原失败报告保留，未修改量化业务、供应商配置和权限设置。

## 13. 验收标准

必须使用真实已授权 CLI 和真实执行程序。遵循 docs/verification/README.md，以独立工作区/测试数据验证变更；不得以正式交易数据的破坏性操作进行测试。只做能证明业务闭环的测试，避免大量重复 mock。构建、类型检查、HTTP 200 及模拟测试仅为基础验证，不代表业务功能完成。

| 验收 | 必须提供的证据 |
|---|---|
| E01 Codex 完整执行 | 实际 CLI 会话、生成 Python 文件、运行输出、一次真实错误修复、正确结果 |
| E02 AGY 完整执行 | 真实 AGY 会话、生成/修改文件、命令输出、正确结果 |
| E03 L0 路由 | 指定已验证能力，直接运行并记录实际产物；完整 CLI 启动数=0，新增模型调用数=0 |
| E04 L1 路由 | 真实模型选择已有参数/能力，实际执行脚本；无完整 Coding Agent 会话 |
| E05 L2→L0 复用 | 首次研发并验证注册；新输入再次调用同一版本，不重写代码；不同参数正确输出 |
| E06 模型亲和 | GPT→Codex、Gemini→AGY、Grok 系列→已配置可用的 Grok Build；第三方 API 模型保持绑定身份，CLI 按任务与配置选择（P09 最新规则，旧 AGY 默认仅为可配置备用）；模型身份未被替换；角色模型改变后亲和随之改变 |
| E07 资源与接续 | 默认 CLI 不可用的有界 fallback，双引擎不可用真实阻塞；保留任务与已完成代码/产物 |
| E08 取消与隔离 | 取消真正停止对应进程；不同任务的工作目录无覆盖；不影响其他任务 |
| E09 双市场研究 | 加密与美股各一次真实研究及复用，使用同一执行能力契约和费用/滑点/资源参数；保持必要市场语义 |
| E10 平台独立验证 | 同一代码与冻结数据可复现，真实回测及成本；训练/留出期正确隔离 |
| E11 GBrain | 真实写入经验与能力版本引用，后续任务真实检索并正确复用；按时点读取 |
| E12 L3 协作 | 主任务实际委派，另一 CLI 独立运行/复核，成果返回原 Agent，记录差异 |
| E13 前端 | 真实页面显示执行级别、引擎、复用、状态、日志、产物；操作可用且不虚构状态。全局设置→AI 页面末尾存在唯一「CLI 能力配置」，原设置顺序不变，无量化设置重复入口或新增侧栏菜单；在普通/高级模式验收 |
| E14 运行回归 | 原有快速推理、Python 实验、DSL、定时任务和业务查询仍可用；原实盘设置不变 |
| E15 对话默认模型一致性 | 在 Agent 对话实际选择模型/强度，持久化后启动一次真实 L1 后台专业任务，回执所用模型/强度一致；显式临时覆盖不改变后台默认 |
| E16 全量动态模型及档位 | 对照真实 Codex/AGY 账户目录，UI 包含所有实际可用模型及该模型支持的全部档位；选择非推荐模型、支持的非三档强度（若实际存在）并真实执行，不能只验证示例四个模型 |
| E17 即时生效与历史保留 | 保存 CLI 难度配置，无需重启，新任务使用新配置，运行中任务保持快照；历史记录不被篡改；前后端配置一致 |
| E18 CLI 兼容 | 实际 1.5.25（或实施时更新的真实版本）专业推理及完整 CLI 成功；验证能力不兼容时的真实提示；不依赖单一写死版本 |
| E19 配置迁移 | 旧专业角色映射保留，重复模型绑定不再参与新任务解析，旧 Flash 等下线配置不被静默使用；两市场共用设置；有歧义的选择提示用户确认 |
| E20 难度与升级 | 普通 L2、中等 L2、复杂 L1 分别按其独立规则运行；CLI 模型/强度可按配置升级且保留已有成果；缺数据/网络/额度不触发盲目升档 |

研发交付证据要明确 task/thread ID、执行级别、引擎与模型、命令结果、文件/版本、回测证据、耗时与用量（实际/估计/未知），避免输出认证信息。测试阶段若某 CLI 订阅不可用、GBrain 未配置、研究数据不足等，真实记录 BLOCKED 及所需条件，不用假执行绕过。

## 14. 实施纪律与待确认事项

严格 KISS、DRY、YAGNI。优先现有可运行代码，删除实际重复路径；不引入企业级审批系统、重复风控、额外服务、大量抽象或自动生产发布。必要的工作区隔离、凭据保护、历史时点一致性、真实回执、交易风险与现有实盘开关必须保留。

V1.2 用户确认 CLI 能力配置位于全局设置 AI 页最后、Agent 模型由对话选择、所有 CLI 可用模型及支持档位可配置、Neon 高于 Hydrogen；这些是强制方向。历史 Grok 默认 AGY 路由按 §12.51 最新 P09 规则更新。建议难度映射、备用/升级开关初始值、工作区格式及分工均为可配置或实施建议，不构成模型白名单。具体目录、协议、模型强度映射、旧配置迁移意图须实际核验；记忆保留周期及能力注册最终格式沿用现有实现确定。不把未实现能力宣称已上线。

## 15. 共同进度记录

| 时间 UTC | 开发者 | 事件 | 状态 / 证据 |
|---|---|---|---|
| 2026-12-07 18:34 UTC | ChatGPT | 整合原生 CLI、L0～L3、Skill 复用、供应商路由、GBrain 四层记忆及 CLI-01～27 | DESIGN_READY；仅文档，未修改运行代码或部署 |
| 2026-12-07 20:11 UTC | ChatGPT | V1.1 重整：Agent 对话模型真源、CLI 全量动态模型与档位、Grok 默认 AGY、Hydrogen/Neon 推荐分级、版本兼容、CLI-28～38 与 A0 优先整改 | DESIGN_READY；仅文档，尚未迁移配置、修改源码或部署 |
| 2026-12-07 20:24 UTC | ChatGPT | V1.2 用户确认 CLI 能力配置唯一入口：全局设置→AI 页面最底部；明确 AiPage 实际插入位置、前端布局约束及验收 | DESIGN_READY；仅设计修订，尚未开展源码开发或部署 |
| 2026-12-07 20:33 UTC | ChatGPT | A0 第一批源码：统一专业任务模型解析、强度传递及回执快照，兼容旧角色预算 | IN_PROGRESS；隔离测试通过；未部署、未改生产绑定、未完成 CLI 新版兼容或前端 |
| 2026-12-07 21:34 UTC | ChatGPT | A0 第二批：对话默认持久化、全局 AI 页末 CLI 配置、动态目录与 AGY 1.5.25 兼容 | CODE_DONE: 33/34/35/36/37；28/31/01 继续开发；410 项测试通过、真实目录/AGY 推理；未部署或迁移生产配置 |
| 2026-12-08 04:48 UTC | ChatGPT | A0 第三批 / A：执行分级、难度、Grok 路由、CLI 配置消费与计划线程；工作流 revision 复用证据、只读迁移核查 | CODE_DONE: 24/28/29；01/15/16/19/23/31/38 继续；51 项定向通过，22 项重叠复测；未部署 |
| 2026-12-08 05:29 UTC | ChatGPT | 原生执行第一批：start_thread 消费执行意图，L2 使用原协调器自有线程、模型快照及结果回传 | IN_PROGRESS: 01/02/03/04/05/11/16/27；195 项定向测试通过；真实云端验收受阻；未部署 |
| 2026-12-08 05:50 UTC | ChatGPT | 量化研究第一批：双市场源代码版本选择与复用、提前冻结美股 Python 数据、现有记忆增加版本引用 | IN_PROGRESS: 06/07/08/09/17/20；69 项 Python 测试、真实合成数据子进程复用；量化完整 CLI 未接入、未部署 |
| 2026-12-08 08:48 UTC | ChatGPT | P0 集中：研究 Worker 原生 CLI 桥接、冻结产物回执、其他供应商路由及记忆分层基础 | CLI-23 CODE_DONE；18/25 IN_PROGRESS；321 Node + 70 Python 通过；生产授权/资源未就绪，未部署 |
| 2026-12-08 09:02 UTC | ChatGPT | P0-A/D：现有量化服务身份、研究三难度及失败源码版本接续 | CLI-04 CODE_DONE；26/32 IN_PROGRESS；42 Node、72 Python 通过；未部署 |
| 2026-12-08 09:50 UTC | ChatGPT | P0-B/C：已完成实验能力描述自动注册、双市场显式版本 L0 复用、独立验证记忆及远期证据引用 | IN_PROGRESS；75 项 Python、类型检查及真实合成子进程通过；GBrain 配置未就绪、未部署 |
| 2026-12-08 10:41 UTC | ChatGPT | P0-D：配置驱动有界升档、双市场源码修复、终态用量与 GBrain 实际只读核查 | CLI-30 IN_PROGRESS；43 Node、76 Python 通过；远端事实未匹配，未部署 |
| 2026-12-08 12:13 UTC | ChatGPT | P0-C/E：远端记忆可见范围实查、统一证据检索及真实角色预算迁移导出 | IN_PROGRESS；77 Python、类型检查及实际只读验证通过；私有远端回读仍阻塞，未部署 |
| 2026-12-08 12:53 UTC | ChatGPT | P0-B/C：双市场定时研究唯一签名自动复用，新版 GBrain 私有读取状态适配 | IN_PROGRESS；78 Python 通过；GBrain 0.60.802.0 原生支持授权读取，当前未召回私有事实，未部署 |
| 2026-12-08 13:03 UTC | ChatGPT | 全部剩余父任务集中核对；真实执行快照、Skills验证统计、研究版本证据及双市场历史修复 | 13/21/22 IN_PROGRESS；24 Node、78 Python、类型检查与双构建通过；生产只读复核通过，未部署 |
| 2026-12-08 13:21 UTC | ChatGPT | A组执行核心十项：精确账号/强度快照、已知限额路由、一次未提交启动切换、取消及用量回执 | 574 Node、78 Python、最终16项重叠复测通过；真实双CLI及跨引擎接续待验收，未部署 |
| 2026-12-08 13:53 UTC | ChatGPT | 正式环境配置整改、统一部署及实际12角色能力接口验收 | CLI 6/6、角色12/12、共享目录、AGY1.5.25、四Agent默认迁移；六服务active；真实云端执行及私有回读待验证 |
| 2026-12-08 14:04 UTC | ChatGPT | B组自主研究：归档源码版本匹配、实际回放成熟条件、美股因果输入及失败终态修复 | 78 Python通过；真实历史索引只读核查；实际新数据研究仍待验收 |
| 2026-12-08 15:03 UTC | ChatGPT | GBrain 私有事实实际召回 | 原生私有事实403，正式接口两次及大总管gbrain_memory真实回读成功；历史向量补齐受实际512 Token限制，原文保留；双市场后置 |


**2026-12-13 F02/F04/F05 集中推进（home-intel）：** 运行提交 83e8535c6，82 项定向回归、服务端类型检查及构建通过，正式服务已部署。修复 Antigravity run_command 的非零退出码回执、Antigravity MCP GBrain 读写观察及重复发布识别，完善远期独立时间窗口来源提示；复用既有共享库写权限和精确 fact ID forget 接口，量化角色保持只读。F02：正式任务 9ab41ade-8557-49f6-b071-0dad3e8011c0 中 AGY 实际退出码 7 回执 f61bcd7a-4eec-4160-8f5a-2cdff849077a 为 ok=false，随后继续原生读写。独立研发任务 68048bfe-308b-4bee-85ac-45b147943269 写源文件返回 EROFS（43ddd213-df03-446c-9f36-2495ceebd3d6）；本次代码由运维会话集成，不能算 Agent 自主源码修复成功，未放宽目录保护。F04：研发任务 2b2bb363-e8d5-4caf-99e8-b8c844e22537 实际委派大总管任务 24ef56d8-6b91-44a7-92da-6c8968a2bad9，独立工作区确有 source_manifest.json（生成回执 216eb679-d112-4ffe-bcac-8cc1992006dc），但两次回复未带实际附件；研发 Agent 核对后拒绝代造产物，verify_lineage.py 和 lineage_audit.json 未生成。联合交付未通过，未绕过附件机制。F05：AGY 任务 0f5c2321-f144-4367-905a-53f5ee4f7cb8 实际读原始回执，12-08 解析器修复任务 2ed0c9dd-77de-4b06-b231-10f54eadce24（失败 9a381833-e4c9-4998-af82-72e158738a1f、成功 06e40efb-1476-44cf-9bd8-ec711d15fcd4）与 12-13 Grok ACP 真实修复及验收任务 f49f171c-5b11-4943-b146-27b010f92d7d 构成两个独立窗口。新增 GBrain LONG_TERM openmausbot/memory/long-term/fee110d4-f92a-55f6-8fd3-8db5f17b2192（revision 4b42632a-ab6a-4bbb-99ec-91fd2e8d6702）和 DISTANT_TERM openmausbot/memory/distant-term/3ed4520c-78b3-57c0-8692-db273f7e0934（revision 3d5eb813-231d-4034-b57f-1b0ba3b0b245），已实际提交、回读并核实两篇长期父来源。精确遗忘仅使用本次专用临时验收事实 887；AGY 遗忘回执 c11f9aad-96e1-4e7e-9505-bb59202d912e 未确认，原生查询 request 1429a976-1d51-4dcd-bbb0-e08bee6ad910 返回 not_found，home-amd PostgreSQL 只读核查事实 expired_at 为空且对应 persistence_requests 无记录；即使后续 recall 未命中，也不能认定遗忘完成。未重复发起遗忘、未修改 GBrain 数据库、未遗忘其他事实。expiry-acceptance.json 保留 failed。跨时间归纳已通过，远程遗忘未通过；F02、F04、F05 不整体标记完成。

**2026-12-13 F04 附件交付提示与回执：** 工作委派提醒用 attach_file 返回成品，工具区分仅附在本地聊天和已排入结果回传。现有跨目录附件往返 E2E 通过。回传排队不代表接收方已读取，正式联合研发交付仍需实际验收。

**2026-12-13 F02/F04/F05 实际验收补充。** 研发任务 41010e39-3e0a-430d-aae9-18cd9021096c 在可写目录实跑空输入失败后自行修正。任务 9fd79410-83ed-4553-ac4a-64100513eca7 委派 ce7cb6d7-a5f4-4c4c-9ada-fdeb10d28c1f，Grok 首次声称回传但缺附件，验收线程临时使用 Codex 后重做，通过 attach_file 交付 59 字节输入。接收方产出 summary.json，总数 52，输入哈希与原文件相符，已恢复原会话模型。明确要求的附件缺失时补充实际回传状态。GBrain 原生 forget 不接受 source_id，改用 fact_id，本轮专用 888 收到 committed、expired=true，未重试旧事实。修复混合语言任务识别修订对象的问题。

### 2026-12-13 · BP01 / BP02 / BP03 / BP05 / BP06

个人生活交易助手沿用任务协调器、回执、会话记忆与技能库。明确要求文件的委派若首轮无附件，在原节点只补交一次。缺件不再显示成功。任务状态显示已回传文件数，接收方仍需读取。保留原任务产物入口、等待对象和失败原因。更新原有记忆整理提示，优先同项目最新明确纠正，不新建运行时、权限或常驻整理服务。

家庭服务器验收任务 36a6f7d5-a8eb-4212-8b75-a74b024d2ae3 委派 94b9aa12-bbb7-4d51-8e92-d74a604d3f9b。Grok 在委派前等待无响应，手动将本验收会话临时切到 Codex。实际交回 household.md，returnedFiles=1，父任务读取收件目录文件并报告两项。接续时确认其中一项完成，仅剩一项，无再次委派。已恢复 followsBotModel=true。上述证据限同一会话，未验证缺件自动补交、跨会话长期纠正和自动技能晋级。

### 2026-12-14 · 历史专业任务会话模型切换修复

- 统一 `startTurn` 只对仍为 `running` 的专业任务使用原执行模型及其原生计划，已结束任务恢复原普通会话路由；任务模型未设置独立覆盖时使用 Agent 当前默认值。任务结束事件中的固定执行判定同步收敛。保留历史任务回执、已有 Bot API 边界及显式运行中的执行计划。
- 正式环境原失败会话 `39cb0be0-8364-499c-a0b0-48fb762478b8`，原任务 `aca883c5-5608-4155-aa29-445ecf79a47e`（Grok 4.6 / HTTP 503），未新建会话或改默认模型，使用当前 Grok 4.7 实际继续普通聊天：提交 HTTP 202，助手消息 `48b744e1-d162-4bf9-819e-ba4db7eed5c0` 已落库并完成回复，原失败回执保持不变。仅验证该实际跨版本继续路径，不将其等同全部供应商及独立 CLI 计划的验收。

### 2026-12-18 · 原专业任务接续、额度与文件交接

复用专业任务业务号和请求摘要，启动、重查和调用沿用同一状态判定。保留实际模型、截止和用量信息，过期结果不供交易使用，无回执的任务不重复派发。Telegram 只读摘要与原会话共用投递记录，仅明确失败的部分可补发。原协调器区分文件已放置与父任务已完成接收，未确认时可在重启后继续引用原文件。使用原技能运行历史、日程实例与撤销功能，增加仅跳过本次，未变更个人模型或日程开关。交接检查覆盖中断、恢复、确认和原件唯一性，不把文件已列出视为已被理解。

### Home 助手接续核对

2026 年 12 月 19 日（UTC+8）在 Home 复核。使用既有任务、会话、技能历史和交接记录。

- 主程序和 Telegram 使用 [052706d7e](https://github.com/Oohaitao/OpenMausBot/commit/052706d7ec14ace801ddc01019b9e34d13ea183e)。按专业任务业务号统计，首轮重启前后均为 4,698 条，4 条过期运行记录归为结果未确认，未重复派发。之后自然增加 2 条，复核时共 4,700 条，4,226 条完成，运行中为零。历史额度失败中决策 43 条、复盘 6 条，未与角色尝试重复累计。
- 两次自然复盘从接收到首次响应分别为 8.588 秒和 8.305 秒，总耗时 10.656 秒和 10.345 秒，均早于截止。两次的输入和输出 Token 分别为 9,330 / 168 与 9,316 / 149，缓存输入均为零。只据此确认复盘任务和用量回执，不推断交易周期、模型收益及记忆贡献。
- 6 个 Bot、17 个绑定、13 位助手和 4 个团队会话保持原状，核对到 35 条既有已发送回执。Home 的隔离收件箱连接正式只读查询，禁用外发。查询 12:18 后引用 11:54 的消息，仍可回到 11:54。分析输入和输出为 29,856 / 2,874 Token，决策为 22,724 / 595 Token。另核对同话题追问、近五分钟、今日、只补明确失败的片段与风险摘要。未向 Telegram 发送验收消息。
- 在已绑定的交易团队、交易助手或总管私聊中可用 `/records BTC 2026-12-18 11:54` 查询原时段，按 UTC+8 解释。引用该条追问“两个智能体分别看了什么”或“输入用了多少 Token”。16:00 的记录返回 8 个未就绪候选和 6 个不同的因子缺口，没有虚构模型用量。`/status` 显示责任范围内的任务和已知调度缺口。`/redeliver` 只处理原话题已明确失败的投递片段，不重做原任务或补发未知结果。
- 18 批历史文件交接中 4 批曾列出，3 批共 4 个不同落地位置。断点恢复沿用原件，旧记录无接收确认时保留未知。技能历史共 20 条，16 条成功、4 条失败，含 2 条跨任务修订验证记录。文件已放置、父任务理解原件、对外只交付一次各需相应证据。
- 仍待自然出现的周期提醒、协作中断与外部收件回执。未开启已关闭的日程或通知，未更换助手、头像、绑定和个人默认模型。交易侧的调度、发布与回退见[交易台账](US_EQUITY_TOKEN_DEVELOPMENT_PLAN.md#调度上线版本与回退)。

### Intel 专业任务额度识别（2026 年 12 月 19 日，UTC+8）

- 原生 AGY 1.5.26 真实分析请求在 11:27:44 进入，约 15 秒后结束。该次和相邻 9 次同类失败的原生会话均有 429 额度耗尽证据。原结构化流给出的步骤无法识别，未得到有效模型输出和用量。沿用会话的临时目录与既有额度解析，仅在相应失败时读取本次进程诊断，不再将有明确额度证据的情况只归为未知步骤。工具或子任务仍拒绝。金额、请求正文和原生日志不进入错误摘要。
- 沿用原专业任务回执、模型暂停及恢复时间。Telegram 和 Web 可查重置时点，跨日提醒与当日失败计数分开，有后续成功时停止显示旧提醒。不变更 Agent 默认模型、重试原业务号或虚构零用量。Home 实际日志解析的预计时间与原生会话相差不到一秒。相关驱动文件的 17 项检查、6 个改动文件的静态检查、Web 和服务端构建通过。模型额度恢复后仍需以新周期回执为准。

### 交易角色中断记录（2026 年 12 月 19 日，UTC+8）

复用原交易记录和周期校验。旧观察任务失败且没有供应商请求时，可查当初保留的业务输入。Web、Telegram 均区分准备过的输入与确认完成的角色调用。12 月 18 日 13:48 的两次尝试对应同一快照，决策在服务中断后只有准备记录，无送达证明、有效输出或用量，不从分析回执推算决策结果。真实复盘和交易周期的验收边界见[交易台账](US_EQUITY_TOKEN_DEVELOPMENT_PLAN.md)。

### 专业角色额度和交易观察（2026 年 12 月 19 日，UTC+8）

专业任务能力查询复用既有模型限额记录。原生 Antigravity 使用该实例的 CLI 查询用量，仅在所选 Gemini 系列的有效额度窗口明确耗尽时返回预计重置时间。查询不发起模型回合。普通和复杂档共享同一次读取，重置或登录状态发生变化后重新获取。不以用量读取失败推断额度耗尽。不切换模型、不替代原始回执。

观察调度按分析、决策实际使用的复杂档查询，已知限额期间不占用新的周期编号。复用交易设置和 Telegram 交易状态提示原因和预计时间。分析可以比较全部就绪项后选择空值，不能加入未就绪项。第一次临时使用 Codex 后已回读确认恢复原分析模型。业务结果见[交易台账](US_EQUITY_TOKEN_DEVELOPMENT_PLAN.md)。

### 观察输出引用范围（2026 年 12 月 19 日，UTC+8）

15:30 的新观察已正确比较六个就绪策略并选出其中一项。四个证据编号有一个不在当轮提供的十九个编号中。原验证拒绝该输出，未进入决策。原分析模型于 15:30:31 恢复。保留这次回执，不推测替换、不重放。

复用每次请求的原有证据清单、记忆清单、策略、标的、快照和可用动作生成输出约束，生成后继续使用原校验。空记忆不能声明采纳。两端共用拦截原因。Intel 已逐项核实原始输入可用的编号，定向检查通过。没有为模型引入另一套证据、授权或决策规则。

### 额度冷启动回读（2026 年 12 月 19 日，UTC+8）

15:37 服务重启后的配额读取超过 8 秒，旧能力查询在超时后误报为可用。Intel 同一 CLI 只读查询耗时 8.93 秒，模型回合和用量均为零，返回周额度耗尽。沿用原能力接口，区分可用、明确耗尽和未核实。等待上限调整至 20 秒，未核实的观察调度一分钟后复查，已耗尽的额度沿用实际重置时间。两端共用状态提示，不改变模型和角色授权。
