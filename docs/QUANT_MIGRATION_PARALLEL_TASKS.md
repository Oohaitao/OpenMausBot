> **历史参考**　旧任务、强制措辞和部署状态仅供历史核查。 当前开发以[统一重构开发文档](AI_NATIVE_PERSONAL_INVESTMENT_AND_LIFE.md)为准。

# OpenMausBot P0 并行源码迁移任务书

## 1. 开发目标与共同基线

将 Alpha-X 剩余 P0 业务、功能及页面原生迁入 OpenMausBot。Codex 负责策略研究与审批，ChatGPT 负责交易执行与风控。两个开发方向并行推进，统一合并至 main。

- 目标仓库：https://github.com/Oohaitao/OpenMausBot.git
- 分派时源码基线：5ebc2da30（以包含本任务书的最新 main 为实际分支起点）。
- 原 Alpha-X 源码基线：48e41c6，家庭服务器源码目录 /app/Alpha-X。
- 分派时总台账：94/153 CODE_DONE，51 DOING，1 BLOCKED，7 TODO；另有 7 项 EXCLUDED。
- 总台账：docs/QUANT_MIGRATION_PROGRESS.md。
- 本任务书仅覆盖本次指定 P0 主线及其关联角色、工具、页面；不代表其他 P1 或阻塞事项已经完成。
- 当前为源码迁移阶段，不执行任何测试、构建、部署、测速、模型业务调用或交易。

## 2. 强制研发规则（双方共同遵守）

1. 只做原业务、功能、页面、接口及相关代码的迁移融合开发。优先复用原成熟业务算法、持久化契约与状态机，不重复建设。
2. 遵循 KISS、YAGNI、DRY。禁止防御性编程、过度抽象、重复校验、无意义异常捕获、冗余兜底。保留必需的外部输入校验、权限、事务、订单幂等、资金风控、模型生成代码的必要执行边界。
3. 禁止执行单元测试、集成测试、功能测试、业务测试、构建验收、性能测试及部署。允许阅读、检索、比较源码、检查 Git 差异和核对静态业务契约。不执行生成的研究代码，不启动业务 Worker，不操作生产数据库、真实模型任务或交易所订单。
4. 保留 OpenMausBot 原有聊天、智能体、模型、应用中心、任务协作、自动化及设置功能；量化交易仅为原生业务模块。不迁入 Alpha-X 错误集成的应用中心，不复制独立登录、模型平台或另一套调度系统。
5. 保留原 Python 专业引擎、原数据库和已有历史证据；优先复用现有专业机器人与 Professional Task 接口。GBrain 继续承担长期记忆管理，不在 Bot 重建语义去重、冲突处理平台。
6. 不把训练窗口内回放、模型自报实验或同批候选比较包装为独立样本外证据。源系统若缺少真正独立评估，明确记录缺口，不擅自发明验证结论。
7. 不擅自放宽风控阈值、开启实盘授权或更改交易配置。代码存在不等于运行成功。
8. 每完成一个菜单、功能或可交付子任务，立即写入本方进度 MD，然后继续下一项。不得完成单一任务后要求用户确认，不用计划或阶段汇报代替开发。遇到局部真实阻塞，记录原因并继续其他无阻塞任务；可执行范围做完后才能结束本轮。
9. 不新增无必要依赖，不因迁移顺便清理或重构原有公共功能。已有 CODE_DONE 项只为接通必要链路做最小适配。
10. **严禁洁癖式过度防御与文件碎片化**：
    - 严格以原 Alpha-X 实际存在的业务能力等价迁移为准，**禁止自行发明原系统不存在的极端边界证明或层层重复自证校验**（禁止在同一调用链内对同一绑定、hash、revision、lease 反复重查多遍；禁止因单毫秒满页游标、交易所历史保留期证明、非原生旧订单家族完整接管等原系统本就不具备的极端假设而拒绝收口）。
    - **禁止模块碎片化拆分**：按真实业务职责保持模块内聚，严禁拆出一堆仅几十行的微型文件或薄包装器；源码改动与本方进度 MD 更新必须在同一次 commit 中提交，禁止每交一笔代码再单独补一笔纯文档记录 commit。
    - 原系统本身缺失的能力按实记录缺口即可；凡已完成原 Alpha-X 等价业务、API、页面与工具链路的父任务必须及时标记 `CODE_DONE` 收口，禁止靠自造边角条件长期挂 `DOING`。

## 3. Codex：策略研究与审批

分支：`migration/p0-research`。

进度：`docs/QUANT_MIGRATION_CODEX_PROGRESS.md`。

| 任务 | 剩余工作和源码交付目标 |
| --- | --- |
| B02 | AI_PYTHON 初始化、原账户预设与课题消费、候选生成、初始化过程回执及终态衔接 |
| B03 | 将现有冻结数据、Python 实验执行器和工件证据接入完整分步研究工作流；保留预算、实验、候选、结果与取消；恢复可确认的中断边界，保留已消耗预算及回执，不重复实验 |
| B04 | 迁移原 Campaign 全局候选冻结、全成员窗口预留与正式回放、经典回测；保持实际证据类型，核对原独立评估能力及缺口 |
| B05 | 原 Campaign 批量验证、审批与研究闭环，复用已迁入的自动审批、整改复核及讨论时间线，不重复开发 |
| B09 | 完整 Python 自动研究调度，消费统一账户预设、因子偏好、课题配置及初始化策略；衔接研究完成与复盘相关的原业务 |
| R06 | 研究机器人使用原生业务工具、已绑定模型与真实专业任务上下文；关联实验、策略、证据及任务状态 |
| T06 | 复用原生回测评估工具，接入实际迁入的研究与验证业务、参数及回执 |

推荐顺序：B03 -> B02/B09 -> B04 -> B05 -> R06/T06。源码接口与关联原生页面、配置、文案随业务完成。

重点源码来源：Alpha-X backend/services/adaptive_strategies 中 research_workflow、research_orchestrator、research_continuation、research_pending_action、research_iteration、research_tools、campaign_runner、validation_batches、ecosystem、review_research、autonomous_schedule 等对应实现，以及原策略实验室页面、研究 API 和经典回测模块。实际以源码存在及原业务依赖为准。

已迁组件优先复用：research_dataset、research_artifacts、research_python_experiment、research_process_runner、research_jobs、research_candidates、review_followup、review_discussion、validation_batches 等。不得误将已有组件的 CODE_DONE 等同于完整 B03/B04/B05 父任务完成。

## 4. ChatGPT：交易执行与风控

分支：`migration/p0-trading`。

进度：`docs/QUANT_MIGRATION_CHATGPT_PROGRESS.md`。

| 任务 | 剩余工作和源码交付目标 |
| --- | --- |
| B06 | 分析及决策角色消费正式席位、完整机会池、闭合因子证据；规范化交易意图、信号预留及计划创建 |
| B07 | 连续影子交易 Worker，原闭合分钟成交、持仓加减仓、退出、资金费与对账组件完整衔接 |
| B08 | 观察证据记账、正式准入状态转换、再验证触发与结果消费，保留原批准策略、成本证据及授权门禁 |
| C02 | 原自动交易周期、账户及标的调度、分析/决策、周期证据和状态回执 |
| C03 | 原计划状态机、持仓管理、止损止盈修改、退出与策略归属 |
| C04 | 原交易执行器源码和交易所适配、订单意图校验与幂等、授权前置；不启动任何实盘业务 |
| C05 | 自动订单/成交/持仓对账、未完成订单恢复及原执行证据 |
| C07 | 原独立风控 Worker、账户资本敞口、心跳与风险事件，不依赖模型决定是否阻止违规操作 |
| C08 | 持仓保护、保护订单核对、异常恢复及原业务状态 |
| C09 | 原实盘授权业务、动态执行门禁、账户绑定、准入和风险证明契约；保留禁用状态，不实际授权 |
| R03 | 决策机器人原业务上下文、规范化意图及专业回执 |
| T07 | 持仓、执行和交易计划原生工具，保留权限与真实证据 |

推荐顺序：B06/C02 的决策契约 -> C03/B07 -> C07/B08 -> C09/C04/C05/C08 -> R03/T07。依赖缺失时先完成独立可迁组件，最终接通全部源码链路。

重点源码来源：Alpha-X backend/services/trading_engines、trading_plans、adaptive_strategies/entry_candidate_service.py、execution_configuration.py、交易所客户端、订单与风险相关服务，以及原交易中心和风控页面。优先复用现有 entry_candidate_service、shadow_reconciliation、shadow_fills、shadow_funding、plan_state、shadow_admission 和风险策略等组件。

已发现原 Alpha-X 准入逻辑仍引用已移除的 max_drawdown 字段。应保留明确的配置来源和缺失状态，不新增隐式宽松阈值；若无原配置依据则记录阻塞，不将预览状态冒充实际准入。

补充执行约束（针对交易侧）：`services/trading_engines/` 与 `services/trading_plans/` 禁止继续新增几十行的 `live_*.py` 碎片文件，后续工作内聚至既有核心模块；消除调用链内的重复自证校验，严格按原 Alpha-X 实际能力边界完成父任务收口并更新 `CODE_DONE`，不再扩写原系统不存在的极端边界门禁。

## 5. 文件所有权与接口协调

以下路径基于现有仓库，新增文件按实际业务归属划分。后端路径相对于 engines/alpha-x/backend/。

| 所有权 | 文件与目录 |
| --- | --- |
| Codex 独占业务 | services/research_*.py、services/validation_*.py、services/review_*.py、services/strategy_review.py、services/native_initialization.py、services/native_research_schedule.py、research_worker.py、新增研究/Campaign 文件 |
| Codex 页面 | src/modules/quant/PythonLaboratory.tsx、StrategyResearchHistory.tsx、QuantResearchSettings.tsx、StrategyWorkspace.tsx 中研究相关内容 |
| ChatGPT 独占业务 | services/trading_plans/、services/trading_engines/、services/trading_*.py、services/entry_candidate_service.py、services/shadow_admission.py、services/strategy_match_preview.py、matching_worker.py、新增交易/风控 Worker |
| ChatGPT 页面 | src/modules/quant/TradingWorkspaces.tsx 及新增交易、风险页面 |
| 共享入口 | engines/alpha-x/backend/quant_api.py、server/routes/quant.ts、shared/quant-*.ts、StrategyEvidence.tsx、QuantPage.tsx、location.ts、专业角色与工具注册、locales、service_health.py、README 与环境配置 |

共享入口各自在独立分支中只做必要的局部增量；禁止整体覆盖、无关格式化或重命名。合并方逐处保留双方变更，不可用 ours/theirs 整文件替换。

跨边界依赖：

- B08 的再验证使用 Codex 的研究/验证入口；ChatGPT 负责触发和消费结果，Codex 负责验证任务自身执行与证据。不得各自实现第二套研究引擎。
- 策略正式席位、批准版本、验证报告与审批身份由研究链路维护；交易链路只按现有契约读取、检查，不替换研究表定义。
- 若交易链路需要改变 strategy_review.py 等 Codex 独占文件，先在 ChatGPT 台账写明所需函数签名、字段、调用场景和依赖编号；由 Codex 实现。反向请求同理。
- 现有专业任务、数据库 schema、因子和 GBrain 公共契约优先复用。必要的新字段、迁移文件、公共类型记录在本方进度中的“跨组契约”；不私自引入不兼容变化。
- 关联的 Mxx 页面、Axx/Dxx/Rxx/Txx 功能只迁入本方 P0 业务必需部分；未分派父任务不得擅自标记整体完成。

## 6. Git 并行工作方式

双方使用独立工作树与独立远程分支。先阅读仓库 AGENTS.md 和本任务书，fetch 最新 main 并核对已经完成的工作。

首次建立工作树示例（工作目录自行选择；已有分支则复用，不重复创建）：

```bash
git fetch origin
git worktree add -b migration/p0-research ../omb-p0-research origin/main
git worktree add -b migration/p0-trading ../omb-p0-trading origin/main
```

每个开发者仅建立并使用自己的工作树；不共用同一 checkout。若远端分支已存在，从该分支继续，不重置其他开发者的历史。

- 每完成一个可独立提交的业务任务或相互依赖的小批次，连同本方 MD 提交并推送自己的分支。
- 提交说明包含任务编号和实际迁移内容；使用 `[skip ci]` 请求跳过 CI。若仓库仍强制执行流水线，记录事实，不擅自修改 CI 配置。
- 不直接向 main 推送业务代码，不强制推送，不重置或覆盖对方工作树。
- 合并时统一拉取最新 main 和两个开发分支，核对共有契约、路由、页面、翻译、数据库迁移及真实 Git 差异。
- 将双方子任务、父任务状态和实际 commit 统一归并至 QUANT_MIGRATION_PROGRESS.md；以唯一 ID 汇总，避免重复统计。
- 两个方向均完成源码迁移且接口冲突处理完成后，由统一集成方提交 main。保留必要的未完成及 BLOCKED 项，不将合并成功描述成运行验收成功。

## 7. 实时进度记录与恢复

全局总台账由统一集成方负责。Codex 与 ChatGPT 各自只更新本方独立进度 MD，不能同时改写全局总台账。

每完成一项记录：任务 ID、父任务、状态、原源码来源、实际变更文件、已迁业务与适配、共享契约/依赖、真实剩余项、对应 commit（尚未提交时标记待提交）、下一项。

状态统一使用 TODO、DOING、CODE_DONE、BLOCKED、EXCLUDED。组件完成不代表父任务完成；只有该父任务全部既定源码业务链路、API、页面和角色/工具适配均完成后才能标记 CODE_DONE。新增子任务建议使用父任务 ID + 分组后缀，例如 B03-R01、C07-T01（已有 ID 不改）。统计以原任务为主，不靠无限拆分提高完成率。

中断后先 fetch 本方远程分支、读最新提交和本方进度，核对实际源码，从未完成任务恢复。不要清理别人的工作，不重复开发。局部阻塞继续其余无阻塞任务，结束时列明仍未完成、阻塞原因及需要的外部输入。

## 8. 本次源码交付标准

- 分派范围内每项业务均完成真实源码迁移及原生适配，或者明确记录阻塞。
- 所有新增调用链真实连接到原业务组件，而不是空壳、静态假数据、模拟结果或未实现的占位接口。
- 原 OpenMausBot 非量化功能不被替换，Alpha-X 应用中心不在迁移范围。
- 双方源码、进度文档均有远程分支提交证据，公共契约合并清楚。
- 不运行测试、构建、部署和真实业务；完成率明确为源码台账，不是验收结果。
- 完成后再由用户安排统一测试、性能验证与部署。本任务书不授权改变生产交易状态。

## 9. S09 最终剩余任务并行分派（2026-12-03）

本节接续已统一集成的 main @ 60d7898。当前台账 144/153 CODE_DONE、7 DOING、2 BLOCKED、0 TODO，另有7 EXCLUDED。此前研究及交易并行批次已合并；本节仅分派尚未关闭的9项，不重复开发已完成业务。按现有 Antigravity 接替 Codex 的安排，由 Antigravity 和 ChatGPT 两线执行，ChatGPT 担任最终集成方。第2节及第4节简化开发规则继续强制生效。

### 9.1 Antigravity：GBrain 统一记忆线（4项）

分支 migration/s09-memory；独立进度 docs/QUANT_MIGRATION_ANTIGRAVITY_PROGRESS.md。

| 顺序 | 父任务 | 交付目标 |
|---|---|---|
| A1 | G02（BLOCKED） | 查明已部署GBrain精确版本及对应源码/原生API契约；核对语义去重、自动合并、冲突及版本管理，优先复用GBrain已有能力；不在Bot建设第二套记忆服务。未取得可核实契约仍保留BLOCKED。 |
| A2 | G05（DOING） | 原历史来源、远端ID、实体、本地证据及归并目标映射；利用原回执及源版本契约，保留原始ID和来源，不按裸ID猜测，不恢复多Source常规业务。 |
| A3 | G03（DOING） | 基于G05映射完成原历史记忆撤销、退役索引清理源码及远端回执状态；输出供M04复用的统一账户记忆清理契约。未验证的远端结果不得报成功。 |
| A4 | G04（DOING） | 原生共享记忆页面接通已确认的原生冲突、版本及生命周期能力；展示真实历史映射与回执，不提供假操作。 |

A1与A2静态历史契约盘点可以并行；G02阻塞不应妨碍G05的独立部分。G04先完成与已知契约有关的部分。所有原生语义操作以GBrain实际能力为准。

独占文件：server/shared-memory.ts、server/routes/shared-memory.ts、shared/shared-memory.ts、src/modules/memory/、engines/alpha-x/backend/services/{quant_memory,gbrain_client,news_memory_outbox}.py、quant_memory_routes.py及现有记忆Worker。只按业务职责修改原文件；确有需要才增加独立模块。

### 9.2 ChatGPT：交易、历史与最终集成线（5项）

分支 migration/s09-trading-integration；独立进度 docs/QUANT_MIGRATION_CHATGPT_PROGRESS.md。

| 顺序 | 父任务 | 交付目标 |
|---|---|---|
| B1 | H02（DOING） | 原独立分析/决策委派预览等价接入Bot专业任务，持久化真实业务回执，不调用会执行订单的交易周期替代预览。 |
| B2 | H05（DOING） | 补原X-Brain独立任务历史与可确认的原账户/业务ID关联，保留状态及来源，不重放旧任务，不伪造归属。 |
| B3 | M04（DOING） | 原DeletionPlan的本地业务关联、主库/快照/ClickHouse/工件依赖与清理契约；等待A3提供统一远端记忆清理接口后完成源码闭环。保留交易状态及必要删除确认边界，不实际删除任何数据。 |
| B4 | M11（BLOCKED） | 复核原手动交易接口与原生页面、账户授权、已有风控和幂等边界；此前工具限制仍生效，不绕过限制。仅在允许的源码操作及完整契约具备时进行等价迁移；否则保持BLOCKED，不虚报完成，不执行真实委托。 |
| B5 | F10（DOING） | 汇总两线实际提交、逐项核对父任务、共享接口、原数据兼容及所有权；明确遗留阻塞和统一验收清单。未全部交付前不标记最终完成。 |

B1、B2、B3的本地部分和B4的静态核对可独立推进；B3远端部分依赖A3，B5依赖两线交付。独占文件为现有trading_account_views.py、trading_trader_settings.py、trading_routes.py、trading_plans及原生交易/历史页面、原专业任务业务适配。不得复制记忆删除引擎。

### 9.3 共用契约与合并

- Antigravity 负责提供账户级记忆清理的函数签名、输入（owner/account及原有身份）、持久化回执和待确认/已确认/失败状态；ChatGPT在M04消费同一实现，不重复建设。具体签名在核对原契约后写入各自进度。
- quant_api.py、server/routes/quant.ts、server/index.ts、shared公共类型、三语locales及引擎README属共享入口；双方只做局部修改，最终由ChatGPT逐处合并，禁止整文件覆盖。
- 从包含本分派的最新origin/main建立独立分支/工作树。每个业务子任务源码及本方进度同一commit，推送各自分支，使用[skip ci]；仅最终集成方更新总台账并提交main。不得强制推送或清理他人工作区。
- 不等待无关阻塞；完成独立任务后继续后续可执行项。G02与M11保留真实阻塞，未获外部条件不得为追求153/153更改状态。
- 仅源码开发及静态核对：不执行测试、构建、部署、测速、真实模型任务、生产数据库操作、记忆删除、账户删除、实际订单或配置切换。
- 此分派仅为仓库任务书安排，不代表外部Agent已经接单或开始运行。总进度不因分派改变。
