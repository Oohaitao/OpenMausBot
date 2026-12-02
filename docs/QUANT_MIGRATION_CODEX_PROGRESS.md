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
| B02 | AI_PYTHON 初始化及策略生成 | DOING | DOING | B02-R01 |
| B03 | 完整研究工作流、实验与续跑 | DOING | DOING | — |
| B04 | Campaign 批次、回测评估 | DOING | TODO | — |
| B05 | Campaign 批量验证与审批 | DOING | TODO | — |
| B09 | 自动研究调度 | DOING | DOING | B09-R01 |
| R06 | 研究机器人适配 | DOING | DOING | R06-R01 |
| T06 | 回测评估工具 | DOING | TODO | — |

## 当前任务

- 接入 B03 分步 Python 研究及续跑，再接通 B02 初始化、B09 调度。

## 跨组契约与依赖

| 编号 | 请求方 | 所需接口/字段与调用场景 | 负责方 | 状态 | 对应提交 |
| --- | --- | --- | --- | --- | --- |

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
