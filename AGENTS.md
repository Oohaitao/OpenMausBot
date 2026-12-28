# OpenMausBot 开发约定（精简执行版）

OpenMausBot 是个人自用的 AI 原生投资与生活助手。唯一源码基准为 GitHub `main`，唯一开发与运行目录为 `Home-Intel` 的 `/agent/OpenMausBot`（不再维护或同步 Windows 本地副本）。

## 1. 在役文档与提速边界
- **核心在役文档**：终极目标与验收北极星见 [NORTH_STAR.md](docs/NORTH_STAR.md)（按需查阅，无需每次开工通读）；当前施工方案见 [OPENMAUSBOT_REPAIR_AND_PERFORMANCE_PLAN.md](docs/OPENMAUSBOT_REPAIR_AND_PERFORMANCE_PLAN.md)；部门编制见 [investment-department.md](docs/agent-profiles/investment-department.md)。
- **禁止通读无关文档**：开工只读与当前任务直接相关的源码与测试文件，不要扫描历史文档或无用上游文档。
- **定向高并发验证**：全部改动完成后一次性执行类型检查与定向单测，严禁跑全仓 `vitest --no-cache` 或自建 `.a/` 复现修复前基线日志：
  - `tsc -p tsconfig.server.build.json --noEmit && tsc -p tsconfig.server.json --noEmit`
  - `OMB_VITEST_WORKERS=8 ./node_modules/.bin/vitest run <相关测试文件>`
  - Quant 变更：`cd quant && PYTHONPATH=. /opt/openmausbot/quant/.venv/bin/python -m unittest discover -s tests`

## 2. 开发与验证环境硬规则（不建隔离沙箱）
- **禁止建立隔离沙箱**：以后开发与验证**不再自建隔离沙箱**（禁止 `bwrap` 隔离壳、禁止复制假库/假账本、禁止用脱离现场的假环境替代真实校验）。
- **全部直接使用运行环境数据**：直接在 `Home-Intel` 真实运行环境与正式数据（PostgreSQL、Redis、ClickHouse `192.168.2.110:8123`、GBrain `:30083`、Nautilus Sim `:30090`、`/var/lib/openmausbot/.openmausbot/`）上开发并按对应功能点验证。
- **生产安全底线**：开发与验收始终**零真实实盘下单**、不修改用户授权或解除观察限制、不向 GitHub 提交密钥/账号/订单/私聊原文；验证如产生临时或模拟测试记录，验完必须按原 ID 撤回清理。

## 3. 核心架构与业务红线
- **AI 原生与身份延续**：保留大总管（`1087aacb`）、投资负责人（`4cdd601e`）、情报负责人（`5b86b511`）、研发运维（`c94f93c3`）原 `botId`、模型与连接，加盘面哨兵（`market-scout`）。跨部门按 `departmentWall(..., "chiefs")` 隔离；**仅投资负责人（`4cdd601e`）拥有投资组合 `propose`、监控修改及 `nautilus_sim` 下单/撤单写权限**。
- **纯英文内层 / 中文外层**：系统提示词、工具 Schema、内部状态、`SOUL.md`、GBrain 记忆与 `recall` 查询一律用精简英文；仅面向用户的聊天回复、Telegram 推送、UI 与报告 `claim` 使用简体中文。保留原件引用与用户约束原文。
- **GBrain 5D 隔离与历史兼容红线**：直连 `:30083` 内部 API，严守 5D 作用域与 `sim-nautilus-account-1` 模拟域隔离；保留 `LEGACY_PRIVATE_ENTITY_PATTERNS`、`alpha-adaptive-account-{id}`、`alpha_arena` 库名及 `LEGACY_SHADOW_ANALYSIS_UUID_SEED` 原字节不变。
- **模型分级与禁用名单**：轻量巡检优先 `gpt-6-luna` / `gemini-4-hydrogen` / `grok-4.7`；复杂分析用 `GPT-6.3 Astra MAX` / `gpt-6.2-sol` / `gemini-4-neon`；**严禁使用** `gpt-6-Astra`、`gpt-6.2-Astra`、`gemini-4-carbon`。
- **发布授权** 用户明确授权发布时，可在本次任务范围内提交、推送 GitHub `main`、构建、部署及重启受影响的服务。金融风控代码变更沿用同一次发布授权，无需另行申请。发布后核对 GitHub `main`、部署 SHA 与实际运行态。
- **业务授权** 发布授权本身不包含实盘交易、变更账户权限或解除委托暂停。正式业务按用户明确指令与有效委托执行，开发与验收继续遵守零实盘试单要求。
