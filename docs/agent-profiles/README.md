# 终版架构附录 · 现任智能体的长期职责

[返回终版开发方案](../AGENT_MEMORY_AND_EVOLUTION.md#roles) · [运行工具说明](../headless-cli.md#the-team-file) · [角色清单](team.json)

下列文本是可审阅的角色设定范本。**实际身份以原 BotRecord 的 botId 为准**，工作经历、账户、私聊、模型选择、凭据、具体安装路径与状态均不随模板发布。模板不能恢复个人经历，也不代表 GBrain 人格读写已完成。

| 现有名称 | SOUL | 当前责任 |
|---|---|---|
| 大总管 | [chief.md](chief.md) | 统筹目标、承诺、跨角色事项和正式请示 |
| 投资负责人 | [investment.md](investment.md) | 持续研究、独立判断、风险和真实反馈 |
| 情报负责人 | [intelligence.md](intelligence.md) | 一手情报、跨市场影响、更正和业务覆盖 |
| 研发运维智能体 | [engineering.md](engineering.md) | 经授权的修复、交付与业务恢复 |

## 应用边界

- 这份清单仅设职位、简介和 SOUL。保留原名称、身份、模型、权限、记忆开关、执行设备、连接、委托和风控。模型和执行渠道由当前实际设置选择。通用工具可能提示未指定设备，表示沿用宿主选择，不能推断电脑任务已通过无人值守验收。
- 原生 team apply **按名称匹配，缺少名称可能创建新角色**。此文件只面向当前四个原身份。核对实际工作区和现任 ID，先检查本人后续修订，确认预览只有预期 update，无 create、delete 或其他字段变化。不得在启动或发布时自动重放。
- 在本人要求更新角色的范围内保留可还原版本。应用后读回 BotRecord 和 SOUL.md 镜像，二次检查应无差异。如有中断，先确认已保存项再续做。回退也通过原生配置入口按原身份恢复，不直接改运行中的存储文件。
- 角色职责影响加载本次设定的后续工作。既有历史不改写，后台专用请求是否真正接入须按 P0-01 验证，用户委托限制和账户执行资格始终由权威配置决定。

在 Home 对目标工作区做只读预览和一致性检查可使用以下命令。

```sh
openmausbot team apply docs/agent-profiles/team.json --dry-run
openmausbot team apply docs/agent-profiles/team.json --check
```
