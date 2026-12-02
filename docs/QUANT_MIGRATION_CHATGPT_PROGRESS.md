# ChatGPT P0 并行迁移实时进度

- 任务书：QUANT_MIGRATION_PARALLEL_TASKS.md
- 全局台账：QUANT_MIGRATION_PROGRESS.md
- 分派时源码基线：5ebc2da30
- 开发分支：`migration/p0-trading`
- 本次分派尚未开始；本文件为初始分组台账，不重置此前已完成的子任务。
- 测试 / 构建 / 部署 / 生产业务调用：本阶段禁止执行。

## 分派任务

| ID | 业务 | 分派时原台账状态 | 本组剩余开发状态 | 记录/提交 |
| --- | --- | --- | --- | --- |
| B06 | 候选机会池与决策消费 | DOING | TODO | — |
| B07 | 连续影子交易 | DOING | TODO | — |
| B08 | 准入及再验证 | DOING | TODO | — |
| C02 | 自动交易周期 | DOING | TODO | — |
| C03 | 交易计划与持仓管理 | DOING | TODO | — |
| C04 | 交易执行器 | TODO | TODO | — |
| C05 | 订单及成交对账 | DOING | TODO | — |
| C07 | 独立风控 | DOING | TODO | — |
| C08 | 持仓保护及恢复 | DOING | TODO | — |
| C09 | 实盘授权及门禁 | DOING | TODO | — |
| R03 | 决策机器人适配 | DOING | TODO | — |
| T07 | 交易执行工具 | DOING | TODO | — |

## 当前任务

- 尚未领取；启动时先核对分支及最新源码。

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
