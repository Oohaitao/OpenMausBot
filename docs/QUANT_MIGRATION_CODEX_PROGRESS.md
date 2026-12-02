# Codex P0 并行迁移实时进度

- 任务书：QUANT_MIGRATION_PARALLEL_TASKS.md
- 全局台账：QUANT_MIGRATION_PROGRESS.md
- 分派时源码基线：5ebc2da30
- 开发分支：`migration/p0-research`
- 本次独立工作树从 `origin/main` 的 `1f1c34b` 开始，Alpha-X 来源为 `48e41c6`。
- 测试 / 构建 / 部署 / 生产业务调用：本阶段禁止执行。

## 分派任务

| ID | 业务 | 分派时原台账状态 | 本组剩余开发状态 | 记录/提交 |
| --- | --- | --- | --- | --- |
| B02 | AI_PYTHON 初始化及策略生成 | DOING | CODE_DONE | B02-R01（`1cf626e`）、B02-R02（`89b672d`） |
| B03 | 完整研究工作流、实验与续跑 | DOING | CODE_DONE | B03-R01（`ef8a785`）、B03-R02（`c8944af`）、B03-R03（`89b672d`） |
| B04 | Campaign 批次、回测评估 | DOING | CODE_DONE | B04-R01（`c8944af`）、B04-R02（`89b672d`） |
| B05 | Campaign 批量验证与审批 | DOING | CODE_DONE | B05-R01（`c8944af`） |
| B09 | 自动研究调度 | DOING | CODE_DONE | B09-R01（`66cdaee`）、B09-R02（`89b672d`） |
| R06 | 研究机器人适配 | DOING | CODE_DONE | R06-R01（`5e24148`）、R06-R02 |
| T06 | 回测评估工具 | DOING | CODE_DONE | T06-R01 |

## 当前任务

- 本次分派的 7 项任务（B02、B03、B04、B05、B09、R06、T06）源码迁移与原生适配已全部完成（CODE_DONE），等待统一集成方与 `migration/p0-trading` 合并及后续统一测试验收。

## 跨组契约与依赖

| 编号 | 请求方 | 所需接口/字段与调用场景 | 负责方 | 状态 | 对应提交 |
| --- | --- | --- | --- | --- | --- |
| X-R01 | Codex | `server/professional-task.ts` `business_ref.kind` 新增 `research_campaign`（用于 Campaign 课题规划专业任务回执） | 共享入口增量 | CODE_DONE | `c8944af` |
| X-R02 | Codex | `engines/alpha-x/backend/services/signal_workbench.py` 拆出 `replay_definitions` 供经典回测复用同一市场信号回放算法 | 共享公共模块 | CODE_DONE | `c8944af` |
| X-R03 | Codex | `server/routes/quant.ts`、`server/drivers/agents-quant-workbench.ts`、`server/quant-role-context.ts` 局部增量接入研究续跑、Campaign 及经典回测路由与 `quant_workbench` 工具 | 共享入口增量 | CODE_DONE | 本提交 |

## 实时开发流水

每完成一个功能立即追加记录，再直接继续下一项。以下仅为记录模板，不是已完成事项。

### YYYY-MM-DD HH:mm:ss ±HH:mm · [任务编号] 标题

- 父任务：
- 状态：TODO / DOING / CODE_DONE / BLOCKED / EXCLUDED
- 原源码来源：
- 实际变更文件：
- 完成的业务与原生适配：
- 跨组接口、字段或依赖：
- 真实剩余问题及阻塞：
- Git commit：待提交 / 实际 SHA
- 下一任务：
- 运行测试 / 构建 / 部署 / 业务操作：未执行。

### 2026-12-03 · [B02-R01] 初始化串行回合与历史证据

- 父任务：B02。
- 状态：CODE_DONE（初始化回合证据子项）。
- 原源码来源：Alpha-X `strategy_initialization.py` 的 `start_next_batch`、`initialization_stop`、`complete_batch`。
- 实际变更文件：`engines/alpha-x/backend/services/native_initialization.py`。
- 完成的业务与原生适配：按原初始化策略校验资源，冻结因子偏好修订及每轮研究输入；记录往期课题、结论、失败和真实任务 ID；计入前排除初始化前已存在的相同策略与超额候选；取消及用量结算保留原回执。
- 跨组接口、字段或依赖：研究结果可消费 `usage.calls`、`usage.budget_tokens_charged`、`usage.unconfirmed`；既存 DSL 任务沿用其专业回执。
- 真实剩余问题及阻塞：AI_PYTHON 初始化启动及其候选生成依赖 B03 执行链。
- Git commit：本条随源码提交，提交标题包含 `B02-R01`。
- 下一任务：B03 Python 分步执行、预算及续跑。
- 运行测试 / 构建 / 部署 / 业务操作：未执行。

### 2026-12-03 · [R06-R01] 研究机器人读取原生任务与实验上下文

- 父任务：R06。
- 状态：CODE_DONE（读取子项）。
- 原源码来源：Alpha-X `adaptive_research_routes.py`、`research_experiment_history.py` 与现有 OpenMausBot Professional Task。
- 实际变更文件：`strategy_research_history.py`、`server/routes/quant.ts`、`agents-quant-workbench.ts`、`quant-role-context.ts`。
- 完成的业务与原生适配：原生工具可按当前授权账户和实验 ID 读取已有实验及其来源；研究详情关联任务模式、触发、冻结数据、初始化、Campaign 和专业回执。
- 跨组接口、字段或依赖：复用已有量化工具能力令牌与 Python 账户检查。
- 真实剩余问题及阻塞：待 B03 工作流生成真实的逐步 Professional Task 回执及预算记录。
- Git commit：本条随源码提交，提交标题包含 `R06-R01`。
- 下一任务：B03 工作流执行、恢复及共享入口。
- 运行测试 / 构建 / 部署 / 业务操作：未执行。

### 2026-12-03 · [B09-R01] 自动研究串行课题与终态回执

- 父任务：B09。
- 状态：CODE_DONE（计划调度证据子项）。
- 原源码来源：Alpha-X `autonomous_schedule.py` 的 `select_context_topics`、`schedule_autonomous`。
- 实际变更文件：`engines/alpha-x/backend/services/native_research_schedule.py`。
- 完成的业务与原生适配：保留课题可得证据、不可用原因和待调度请求；历史数据缺失时保持原批次待项；保存上一研究任务的真实终态及结论，同一窗口与同一冻结配置重试复用原身份。
- 跨组接口、字段或依赖：仍沿用 `adaptive_research_schedules`、原账户锁和研究任务。
- 真实剩余问题及阻塞：B03 Python 执行入口、计划结果页面和复盘交接尚需接续。
- Git commit：本条随源码提交，提交标题包含 `B09-R01`。
- 下一任务：B03 Worker、原生研究入口及恢复。
- 运行测试 / 构建 / 部署 / 业务操作：未执行。

### 2026-12-03 02:12:00 +08:00 · [B03-R01] AI_PYTHON 分步研究工作流、冻结回放与续跑日志

- 父任务：B03。
- 状态：CODE_DONE（分步工作流、统计与续跑内核子项）。
- 原源码来源：Alpha-X `research_workflow.py`、`research_orchestrator.py`、`research_continuation.py`、`research_pending_action.py`、`research_iteration.py`、`research_tools.py`、`factor_screening_service.py`。
- 实际变更文件：`engines/alpha-x/backend/services/{research_python_workflow,research_workflow_contract,research_workflow_inputs,research_workflow_journal,research_workflow_model,research_workflow_selection,research_frozen_replay,research_training_statistics}.py`。
- 完成的业务与原生适配：串联冻结数据、因果因子筛选、GBrain 记忆召回、历史可复用脚本校验、Bound Professional Task 结构化轮次（含 HTTP 200/202 挂起回执恢复及 `direct`/`bot_turn` 用量口径）、受限子进程 Python 实验、规则基线对照与移动块自助法统计、一次冻结候选批次与冻结数据正式回放；续跑校验严格核对检查点哈希、步骤哈希、进行中实验、剩余时长/Token 预算及父 Campaign 冻结状态。
- 跨组接口、字段或依赖：复用 `adaptive_strategy_research_jobs`、`adaptive_research_steps`、`adaptive_research_experiments` 与 Bot `omb.professional-task.v1` 协议；明确区分同窗训练回放与独立样本外证据（`out_of_sample: false`）。
- 真实剩余问题及阻塞：待接通 `research_jobs.py` 调度、恢复入口及前端历史页。
- Git commit：`ef8a785`（`feat(quant): B03-R01 migrate stepwise AI_PYTHON workflow and continuation journal [skip ci]`）。
- 下一任务：B04/B05 Campaign、经典回测引擎与 `research_jobs.py` / `quant_api.py` 接入。
- 运行测试 / 构建 / 部署 / 业务操作：未执行。

### 2026-12-03 02:13:00 +08:00 · [B04-R01 / B05-R01 / B03-R02] Campaign 全局冻结、经典程序回测引擎、批量审批闭环及 Worker/API 接入

- 父任务：B03、B04、B05。
- 状态：B05 CODE_DONE；B03/B04 后端与 API CODE_DONE（待前端页面收口）。
- 原源码来源：Alpha-X `campaign_runner.py`、`validation_batches.py`、`ecosystem_worker.py`、`review_research.py`、`backtest/` 经典程序回测引擎、`adaptive_research_routes.py`。
- 实际变更文件：`engines/alpha-x/backend/services/{campaign_planning,campaign_selection,research_campaign,research_classic_backtest,validation_batches,strategy_review,review_followup,signal_workbench,native_initialization,research_configuration,research_jobs,strategy_research_history}.py`、`engines/alpha-x/backend/services/research_classic_engine/*`、`engines/alpha-x/backend/{research_worker,quant_api}.py`、`server/professional-task.ts`。
- 完成的业务与原生适配：
  - B03 后端收口：`research_jobs.py` 接入 `AI_PYTHON` 调度、中断边界续跑（含同 Campaign 兄弟任务兼容、已消耗预算与状态校验）及 `python_dispatch_configured()`；`research_configuration.py` 统一暴露 `python_dispatch_available`；`strategy_research_history.py` 输出续跑状态、步骤任务/实验/Token 回执、冻结数据哈希与经典回测摘要。
  - B04 后端：迁入 Campaign 四批课题规划、20-30 课题去重校验、全局训练筛选与一次冻结、`group_for_campaign` 全成员窗口预留及冻结数据正式回放；迁入经典绑定程序回测（独立无凭据子进程执行、规范 K 线/资金流/状态/因子及新闻因子元组解包、结果写入原 `backtest_results` 与 `backtest_trigger_logs`）；所有证据明确保留 `out_of_sample: false`、`independent: false`、`ranking_claim: EXPLORATORY_SAME_WINDOW_RANKING_NOT_INDEPENDENT_VALIDATION` 与 `evidence_kind: CLASSIC_PROGRAM_REPLAY`，不将同窗回放包装为独立样本外验证（源系统缺少真正独立未来样本评估的缺口保持显式记录）。
  - B05 完整闭环：`strategy_review.py` 在审批预检与自动审批发现中校验 Campaign `COMPLETE` 状态、`global_freeze_hash` 与合格成员；`review_followup.py` 对 `AI_PYTHON` 整改复核传递 `frozen_dataset`；复用既有自动审批、研究答辩、手动整改与讨论时间线，不重复开发。
- 跨组接口、字段或依赖：`server/professional-task.ts` 扩展 `research_campaign`；`signal_workbench.py` 抽出 `replay_definitions`。
- 真实剩余问题及阻塞：源 Alpha-X 缺少真正独立未来样本外（OOS）评估能力，已按实际证据类型显式标注缺口；前端 Campaign/经典回测面板、B02/B09 调度及 R06/T06 工具链在后续提交完成。
- Git commit：`c8944af`（`feat(quant): B03-R02 B04-R01 B05 migrate campaigns, classic backtest engine and batch review [skip ci]`）。
- 下一任务：B02/B09 调度收口及 B03/B04/B09 原生页面与多语文案。
- 运行测试 / 构建 / 部署 / 业务操作：未执行。

### 2026-12-03 02:14:00 +08:00 · [B02-R02 / B09-R02 / B03-R03 / B04-R02] AI_PYTHON 初始化/自动调度收口及原生页面与三语文案

- 父任务：B02、B03、B04、B09。
- 状态：B02、B03、B04、B09 均 CODE_DONE。
- 原源码来源：Alpha-X `strategy_initialization.py`、`autonomous_schedule.py`、策略实验室研究历史/Campaign/经典回测页面。
- 实际变更文件：`engines/alpha-x/backend/services/{native_research_schedule,strategy_initializations}.py`、`shared/{quant-strategy,quant-campaign,quant-classic}.ts`、`src/modules/quant/{StrategyInitializations,StrategyResearchHistory,QuantCampaignPanel,ClassicBacktestPanel}.tsx`、`src/locales/{en,zh,zh-tw}.json`。
- 完成的业务与原生适配：
  - B02：`strategy_initializations.py` 返回批次 `metrics` 与子任务 `research_mode`，`StrategyInitializations.tsx` 展示 `AI_PYTHON` 回合模式与剔除计数，完整衔接 B03 工作流、预算结算与终态。
  - B09：`native_research_schedule.py` 校验 `python_dispatch_configured()`、账户 `research` 角色开关（`account_agent_configs`）及专业绑定，统一消费账户预设/因子池/课题配置，衔接 `research_worker.py` 的研究记忆入队与成熟影子复盘；`StrategyResearchHistory.tsx` 展示待执行课题队列、可点击跳转的最近任务与上次终态回执。
  - B03/B04 页面：`StrategyResearchHistory.tsx` 接入中断研究续跑按钮、已消耗 Token、冻结数据哈希、步骤专业任务/实验/模型回执、经典回测摘要，并挂载 `QuantCampaignPanel.tsx`（启动、排除中断冻结、课题、冻结候选项、正式回放与审批关联、同窗非独立 OOS 提示）及 `ClassicBacktestPanel.tsx`（经典程序绑定、回放提交、历史列表、指标与触发日志、非独立 OOS 提示）；三语文案同步补齐。
- 跨组接口、字段或依赖：`shared/quant-strategy.ts`、`src/locales/{en,zh,zh-tw}.json` 仅做局部增量。
- 真实剩余问题及阻塞：源 Alpha-X 无独立未来样本外（OOS）回测能力，已在页面与契约中显式注明；R06/T06 代理与工具链在下一提交收口。
- Git commit：`89b672d`（`feat(quant): B02 B09 B03-R03 B04-R02 complete schedule, initialization and native research UI panels [skip ci]`）。
- 下一任务：R06/T06 `server/routes/quant.ts`、`agents-quant-workbench.ts` 与 `quant-role-context.ts` 接入。
- 运行测试 / 构建 / 部署 / 业务操作：未执行。

### 2026-12-03 02:15:00 +08:00 · [R06-R02 / T06-R01] 研究机器人原生工具上下文及回测评估工具收口

- 父任务：R06、T06。
- 状态：R06、T06 均 CODE_DONE。
- 原源码来源：OpenMausBot `quant_workbench` 能力令牌代理与角色上下文、Alpha-X 研究续跑/Campaign/经典回测契约。
- 实际变更文件：`server/routes/quant.ts`、`server/drivers/agents-quant-workbench.ts`、`server/quant-role-context.ts`。
- 完成的业务与原生适配：
  - `server/routes/quant.ts` 补齐研究续跑（`/api/quant/strategy/research-resume`）、Campaign（`research-campaigns`、`research-campaign-start`、`research-campaign-finalize`）及经典回测（`classic-bindings`、`classic-backtests`、`classic-backtest`）的受权代理路由，并在 `createQuantWorkbenchToolRoute` 中接入对应读写动作与 `linkResearch` 任务关联（写操作严格受 `canManageResearch()` 约束）。
  - `server/drivers/agents-quant-workbench.ts` 复用既有 `quant_workbench` 工具，接入 `research_resume`、`research_campaigns`、`research_campaign_start`、`research_campaign_finalize`、`classic_bindings`、`classic_backtests`、`classic_backtest`、`classic_backtest_submit` 参数及真实回执，同时保留既有 `backtest_submit`（支持配置窗回放与正式验证持久化）。
  - `server/quant-role-context.ts` 更新 `research` 角色指令，要求严格复用请求幂等键、仅按原任务 ID 恢复已确认中断的 Python 任务、通过 `quant_workbench` 核查步骤/实验/Campaign/经典回测及策略评估回执，并明确区分训练、同窗正式回放、经典回放与独立样本外证据。
- 跨组接口、字段或依赖：共享入口文件仅做局部增量，未改动任何 ChatGPT 独占业务文件与页面。
- 真实剩余问题及阻塞：源 Alpha-X 缺少真正独立未来样本外（OOS）验证引擎，本轮按任务书第 2.6 条显式保留缺口标识（`out_of_sample: false`、`independent: false`），不擅自虚构验证结论；合并至 `main` 与统一测试构建留待下一阶段统一安排。
- Git commit：随本条提交，标题包含 `R06`、`T06`。
- 下一任务：无（本次分派范围内 7 项任务已全部完成源码迁移）。
- 运行测试 / 构建 / 部署 / 业务操作：未执行。
