# OpenMausBot 开发约定（精简执行版）

OpenMausBot 是个人自用的 AI 原生投资与生活助手。唯一源码基准为 GitHub `main`，唯一开发与运行目录为 `Home-Intel` 的 `/agent/OpenMausBot`（不再维护或同步 Windows 本地副本）。

## 1. 在役文档与提速边界
- **在役文档**　[北极星与验收场景](docs/NORTH_STAR.md)按需查阅。施工只用 [P0–P5 开发、测试与逐项验收表](docs/NORTH_STAR_EXECUTION_PLAN_V3.md#acceptance)。分工见[投资部编制](docs/agent-profiles/investment-department.md)。
- **逐项验收**　只做主表从上往下第一条 ☐。未通过或缺证时留在本行。验收通过后在[施工进度](docs/NORTH_STAR_EXECUTION_STATE.md)记录脱敏证据，主表链接证据并改为 ☑。两份文件一起提交推送，核对 GitHub `main` 后才能开始下一行。历史计划不再派发任务。
- **优先历史回放**　按[时间点盲测与验收规则](docs/NORTH_STAR_EXECUTION_PLAN_V3.md#replay)复用正式历史原件。足以验证本行时直接验收，不等下一次自然调度或故障重现。仅对必须由真实外部交付、未来独立结果或持续运行证明的部分补充现场证据。
- **禁止通读无关文档**：开工只读与当前任务直接相关的源码与测试文件，不要扫描历史文档或无用上游文档。
- **定向高并发验证**　每批改动完成后集中执行类型检查与定向单测。禁止全仓 `vitest --no-cache` 或自建 `.a/` 复现修复前基线日志。
  - `tsc -p tsconfig.server.build.json --noEmit && tsc -p tsconfig.server.json --noEmit`，前端有改动时加 `tsc -p tsconfig.json --noEmit`。
  - `OMB_VITEST_WORKERS=8 ./node_modules/.bin/vitest run <相关测试文件>`
  - Quant 有改动时执行 `cd quant && PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=. /opt/openmausbot/quant/.venv/bin/python -m unittest discover -s tests`。

## 2. 开发与验证环境硬规则（不建隔离沙箱）
- **禁止建立隔离沙箱**：以后开发与验证**不再自建隔离沙箱**（禁止 `bwrap` 隔离壳、禁止复制假库/假账本、禁止用脱离现场的假环境替代真实校验）。
- **全部直接使用运行环境数据**：直接在 `Home-Intel` 真实运行环境与正式数据（PostgreSQL、Redis、ClickHouse `192.168.2.110:8123`、GBrain `:30083`、Nautilus Sim `:30090`、`/var/lib/openmausbot/.openmausbot/`）上开发并按对应功能点验证。
- **回放只读**　允许按原始时间顺序加速推进测试时钟。行情盲测默认只给当时可见的市场数据，隐藏待测原答和后续数据、判断及复盘。所有工具和记忆查询遵守同一时间截点。回放不得改生产时钟、写正式账本或记忆、触发正式调度、派单或发送通知。
- **统一账户硬控**　所有投资测试、历史回放、模拟和实盘只用[系统设置中当前账户的仓位与止损边界](docs/NORTH_STAR_EXECUTION_PLAN_V3.md#account-risk)。仅保留单次保证金上限、累计保证金上限、止损风险上限、最小止损百分比、最小止盈百分比（五项均以 % 输入和展示）及最小、最大杠杆（倍数）。单次和累计均按原值封顶。新增风险必须有硬止损，固定止盈可选，按入场价核对止损和已设止盈的最小距离，杠杆上下限含边界，不自动调高杠杆。保留方向、精度、有效性及委托条件检查，不得放宽已有保护。禁止另设风险参数、套用别的账户、默认值或旧实验预算。缺失、绑定不明或变更时禁止新增风险和验收通过。
- **生产安全与记录**　开发和验收零实盘试单，不改变授权或解除观察限制。已发生的实盘事件按原键只读核实。密钥、账号、订单、资金明细、私聊原文和未脱敏日志不得提交至 GitHub。临时和模拟记录按原 ID 清理。真实成交、费用、授权历史、保护与通知回执永久按原键留痕，禁止靠删账回退。

## 3. 核心架构与业务红线
- **AI 原生与身份延续**：保留大总管（`1087aacb`）、投资负责人（`4cdd601e`）、情报负责人（`5b86b511`）、研发运维（`c94f93c3`）原 `botId`、模型与连接，加盘面哨兵（`market-scout`）。跨部门按 `departmentWall(..., "chiefs")` 隔离；**仅投资负责人（`4cdd601e`）拥有投资组合 `propose`、监控修改及 `nautilus_sim` 下单/撤单写权限**。
- **纯英文内层 / 中文外层**：系统提示词、工具 Schema、内部状态、`SOUL.md`、GBrain 记忆与 `recall` 查询一律用精简英文；仅面向用户的聊天回复、Telegram 推送、UI 与报告 `claim` 使用简体中文。保留原件引用与用户约束原文。
- **GBrain 5D 隔离与历史兼容红线**：直连 `:30083` 内部 API，严守 5D 作用域与 `sim-nautilus-account-1` 模拟域隔离；保留 `LEGACY_PRIVATE_ENTITY_PATTERNS`、`alpha-adaptive-account-{id}`、`alpha_arena` 库名及 `LEGACY_SHADOW_ANALYSIS_UUID_SEED` 原字节不变。
- **模型分级与禁用名单**　轻量巡检优先 `gpt-6-luna` / `gemini-4-hydrogen` / `grok-4.7`，复杂分析用 `GPT-6.3 Astra MAX` / `gpt-6.2-sol` / `gemini-4-neon`。严禁使用 `gpt-6-Astra`、`gpt-6.2-Astra`、`gemini-4-carbon`。

## 4. 2026-12-29 生效的执行授权（UTC+8）

- **工程和运维**　本人授权设计、开发、测试所需的一切工程改动，包括金融风控指标、GitHub `main` 提交推送、构建、部署、回退和重启受影响服务。允许使用已认证的 root 控制台和系统管理工具，配置 Quant、宿主、Web、Worker、数据库、记忆、行情、通知等在役服务必要的读写、执行和管理权限。同一范围内连续推进，无需重复请示。
- **实盘业务**　本人允许按明确的正式业务指令和有效委托办理实盘授权、调整账户交易权限、解除观察限制或恢复暂停，执行必要的开仓、加仓、减仓、平仓、挂单、撤单、止盈止损、保护与对账。反手先确认退出，再独立预检新方向。发布授权本身不授予上述业务权限。
- **执行路径**　通过本人账户控制入口核对并保存授权版本、账户、资金池、产品、额度和期限。投资负责人按有效委托提出交易意图，Quant 独立复核后单路派单。观察、复看、单次研究、模拟与现金情景保持各自语义。禁止伪造授权、跳过硬风控、重复提交未知结果或将部署成功当作已成交。
- **核验与进度**　先核实实际执行身份和服务写入范围，按需配置并记录变更与回退。发布后核对 GitHub `main`、部署文件、进程版本和原业务结果。每个实质里程碑及时更新并推送[施工进度](docs/NORTH_STAR_EXECUTION_STATE.md)，区分已授权、已实现、已部署与已验收。
