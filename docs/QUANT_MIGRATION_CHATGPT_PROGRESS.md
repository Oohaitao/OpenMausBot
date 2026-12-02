# ChatGPT P0 并行迁移实时进度

- 任务书：QUANT_MIGRATION_PARALLEL_TASKS.md
- 全局台账：QUANT_MIGRATION_PROGRESS.md
- 分派时源码基线：5ebc2da30
- 开发分支：`migration/p0-trading`
- 本次分派已开始；工作树 /tmp/omb-p0-trading，实际分支起点 1f1c34b0d。
- 测试 / 构建 / 部署 / 生产业务调用：本阶段禁止执行。

## 分派任务

| ID | 业务 | 分派时原台账状态 | 本组剩余开发状态 | 记录/提交 |
| --- | --- | --- | --- | --- |
| B06 | 候选机会池与决策消费 | DOING | DOING | 见本方流水 |
| B07 | 连续影子交易 | DOING | DOING | B07-T01 |
| B08 | 准入及再验证 | DOING | DOING | B08-T01 |
| C02 | 自动交易周期 | DOING | DOING | 见本方流水 |
| C03 | 交易计划与持仓管理 | DOING | DOING | C03-T01 |
| C04 | 交易执行器 | TODO | DOING | C04-T01/T02/T03/T04 |
| C05 | 订单及成交对账 | DOING | DOING | C05-T01/T02/T03/T04 |
| C07 | 独立风控 | DOING | DOING | C07-T01/T02/T03 |
| C08 | 持仓保护及恢复 | DOING | DOING | C08-T01/T02 |
| C09 | 实盘授权及门禁 | DOING | DOING | C09-T01/T02/T03/T04 |
| R03 | 决策机器人适配 | DOING | DOING | 见本方流水 |
| T07 | 交易执行工具 | DOING | TODO | — |

## 当前任务

- 当前任务：C04 原 Binance/Hyperliquid 适配器源码迁入；待接原 LIVE 信号、动态资本 fence、持久化执行及恢复。

## 跨组契约与依赖

| 编号 | 请求方 | 所需接口/字段与调用场景 | 负责方 | 状态 | 对应提交 |
| --- | --- | --- | --- | --- | --- |
| XT02 | ChatGPT | 研究端提供原 REVALIDATE 提交与结果契约：owner/account/version/expected_evaluation_id/风险版本及配置窗口，幂等任务回执；失败 SUSPENDED，成功仍须匹配新的正式审批证据，不复用旧审批；现 submit_replay(validate=True) 只支持草稿。 | Codex | BLOCKED | 待接口 |
| XT01 | ChatGPT | strategy_review._evidence(connection,owner,account,version_id,approved=True) 与 bundle_hash、blockers；评估 report 的 holding_policy/risk_policy_version 保持兼容，供机会池和准入读取 | Codex | DOING | 基线 5ebc2da30 |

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

### 2026-12-03T00:48:48+08:00 · [R03-T01] 原分析与决策结构化契约

- 父任务：R03 / B06
- 状态：CODE_DONE（契约组件）
- 原源码：agents/schemas.py、trading_plans/plan_service.py、pool_comparison.py。
- 实际变更：trading_plans/decision_contract.py、pool_comparison.py。
- 完成：原分析论点、全池选择、分批比较覆盖、计划动作与完整结构化意图；复用现有 RecordedIntent 与风险字段。尚未接入完整模型周期。
- Git commit：86fc9a741b1aeebf09914bc80a7c9bb9cb0ab340。
- 下一任务：周期版本与持仓边界。
- 测试 / 构建 / 部署 / 业务操作：未执行。

### 2026-12-03T00:48:48+08:00 · [C02-T01] Shadow 周期身份及 post-model 校验

- 父任务：C02
- 状态：CODE_DONE（周期契约组件）
- 原源码：trading_plans/cycle_guard.py。
- 实际变更：trading_plans/cycle_guard.py。
- 完成：账户 SHADOW 范围、配置 revision、风险配置、角色及模型绑定、策略定义与评估身份、持仓 revision 与 payload 哈希、闭合执行周期截止时间；无模型调用跨事务锁。
- 剩余：Bot 实际模型选择/身份变更证明、账户专用行情上下文、周期回执及调度接入；本组件不授权 LIVE。
- Git commit：86fc9a741b1aeebf09914bc80a7c9bb9cb0ab340。
- 下一任务：持仓动作处理与审计。
- 测试 / 构建 / 部署 / 业务操作：未执行。

### 2026-12-03T00:50:01+08:00 · [C03-T01] 原持仓管理动作消费

- 父任务：C03
- 状态：CODE_DONE（内部动作组件）
- 来源：Alpha-X trading_plans/plan_service.py、position_management.py。
- 文件：trading_plans/position_management.py。
- 内容：持仓原策略归属、等待/持有、取消未成交计划、止损只收紧、止盈合法性、加减仓及退出意图，复用 plan_state 与 position_kernel；保护与减仓不要求新入场资格。
- 剩余：完整周期调用、下一闭合分钟成交及风控连续调度联动。
- Git commit：86fc9a741b1aeebf09914bc80a7c9bb9cb0ab340。
- 测试 / 构建 / 部署 / 业务操作：未执行。

### 2026-12-03T00:50:01+08:00 · [R03-T02] 专业分析/决策任务回执

- 父任务：R03 / C02
- 状态：CODE_DONE（专业调用记录组件）
- 来源：Alpha-X plan_service.recorded_agent。
- 文件：trading_plans/recorded_agent.py。
- 内容：复用 Bot Professional Task 结构化协议、原 agent_runs、任务 ID、请求证据、模型真实回执及时间；数据库事务不跨模型网络调用。不伪造旧模型 ID。
- 剩余：完整模型周期及账户模型/预算契约接入；模型调用尚未运行。
- Git commit：86fc9a741b1aeebf09914bc80a7c9bb9cb0ab340。
- 测试 / 构建 / 部署 / 业务操作：未执行。

### 2026-12-03T00:53:55+08:00 · [B06-T01] Shadow 入场计划事务

- 父任务：B06 / C03
- 状态：CODE_DONE（内部计划创建源码）
- 原源码：Alpha-X ShadowCycleService 的原入场、论点、风险与计划持久化分支。
- 实际文件：trading_plans/shadow_plan_creation.py、entry_candidate_service.py。
- 内容：原策略方向、持仓策略、已评估风险配置、真实匹配 ID、风险心跳、确定性风控、信号及准确冻结因子快照、原计划和状态事件同事务。仅 Shadow，未接实盘。
- 跨组契约：原 strategy_review._evidence 的 approved 模式及 evaluation report/risk_policy_version/holding_policy 必须继续保留；不修改 Codex 独占文件。
- 剩余：模型周期、连续影子调度、账户行情配置完整投影、风险心跳所有权、完整复盘。
- Git commit：86fc9a741b1aeebf09914bc80a7c9bb9cb0ab340。
- 测试 / 构建 / 部署 / 业务操作：未执行。

### 2026-12-03T00:53:55+08:00 · [R03-T03] Bot 专业任务业务引用

- 父任务：R03
- 状态：CODE_DONE（共享入口增量）
- 文件：server/professional-task.ts、trading_plans/recorded_agent.py。
- 内容：允许 trading_cycle 类型的原生专业任务引用，复用现有协议与权限；与 research_job、strategy_review、shadow_outcome 并存。
- 剩余：专业任务页面关联与完整模型周期。
- Git commit：86fc9a741b1aeebf09914bc80a7c9bb9cb0ab340。
- 测试 / 构建 / 部署 / 业务操作：未执行。

### 2026-12-03T00:55:28+08:00 · [B06-T02] 原 Shadow 模型到计划周期

- 父任务：B06 / C02 / R03
- 状态：CODE_DONE（内部基础周期源码）
- 来源：Alpha-X ShadowCycleService.run、pool_analysis.select_opportunity、recorded_agent、cycle_guard。
- 实际文件：trading_plans/shadow_cycle.py、recorded_agent.py、shadow_plan_creation.py。
- 内容：稳定闭合周期领取、全机会池分析、已有持仓原策略、Bot 分析与决策回执、完整比较校验、账户和计划版本重核、确定性风控与影子计划同事务，原周期事件与持仓动作。
- 剩余：原账户与模型专用行情投影、按角色共享记忆召回、模型实际身份和预算契约、连续调度和独立风险心跳。保存了非默认行情配置或启用记忆的账户暂不使用该基础周期，不能静默替换用户配置；周期入口未注册、未启用。
- Git commit：86fc9a741b1aeebf09914bc80a7c9bb9cb0ab340。
- 测试 / 构建 / 部署 / 业务操作：未执行。

### 2026-12-03T00:58:07+08:00 · [C07-T01] 独立影子风险证据与账户 Lane

- 父任务：C07 / B07
- 状态：CODE_DONE（独立 SHADOW 风控组件及 Worker 源码）
- 原源码：Alpha-X risk_runtime.py、portfolio_risk.py、shadow_execution.py。
- 实际文件：shadow_risk_worker.py、trading_plans/shadow_risk_evidence.py、shadow_reconciliation.py、shadow_fills.py、quant.env.example。
- 内容：账户级独立串行风险检查，真实闭合分钟保护处理、当前报价、保证金、预留、敞口与止损风险，只有完成的检查才能产生独立 Shadow 心跳；不将旧 Worker 心跳复用为新执行许可。新增风险默认不启用，保留保护退出。
- 剩余：实盘保护/对账 Lane、风险恢复、源切换及所有权验收；本 Worker 不参与 LIVE，不部署、不运行。
- Git commit：86fc9a741b1aeebf09914bc80a7c9bb9cb0ab340。
- 测试 / 构建 / 部署 / 业务操作：未执行。

### 2026-12-03T00:58:07+08:00 · [B07-T01] 已有影子计划连续对账调用

- 父任务：B07
- 状态：CODE_DONE（风险 Lane 到既有影子对账组件的源码连接）
- 内容：独立调用原入场/加减仓/保护退出，停止自动匹配或账户停用时不新增影子风险；计划到期后不模拟新入场，既有持仓闭合分钟游标落后时不冒称风险已完成。
- 剩余：模型周期 Worker、复盘、观察记账、补全历史缺口处理。
- Git commit：86fc9a741b1aeebf09914bc80a7c9bb9cb0ab340。
- 测试 / 构建 / 部署 / 业务操作：未执行。

### 2026-12-02T17:01:53+00:00 · [B07-T02] 连续影子周期入口与监控

- 父任务：B07 / C02 / C07
- 状态：CODE_DONE（独立调度入口、监控与配置版本证据源码）
- 实际文件：shadow_cycle_worker.py、shadow_risk_worker.py、shadow_risk_evidence.py、shadow_reconciliation.py、shadow_plan_creation.py、trading_account_views.py、service_health.py、项目监控共享类型与页面及语言资源、quant.env.example、README.md。
- 完成：原账户锁及闭合周期领取、每周期事件、独立 Shadow 风控心跳与配置 revision 绑定、项目监控两类 Worker、源与账户绑定读取。默认不启用，明确配置模型预算。
- 剩余：账户专用行情投影、角色记忆、完整模型绑定、历史保护修改的因果边界、跨组再验证、实盘执行与订单恢复。独立 Worker 仅有源码，未验证运行。
- Git commit：86fc9a741b1aeebf09914bc80a7c9bb9cb0ab340。
- 下一项：完善 B08、C04/C05/C08/C09、T07 及既有六项的剩余依赖。
- 测试 / 构建 / 部署 / 业务操作：未执行。


### 2026-12-03 · [B08-T01] 原审批证据复用与正式影子观察准入

- 状态：CODE_DONE（准入观察与持久化组件，父任务仍 DOING）。
- 原源码：adaptive_live_executor.update_admission/observe_shadow，原策略审批 gate。
- 变更：trading_approval.py、entry_candidate_service.py、shadow_admission.py、shadow_risk_worker.py。
- 复用原正式审批与报告哈希；风险策略版本变化直接排除入场资格；原 active strategy 观察在完成独立风控检查后记录，配置/评估变更不继承旧观察时间；原准入表写入 SHADOW_PROBATION 或 LIVE_ELIGIBLE（仅资格，不是实际交易授权）。
- 阻塞：已移除的实验室 max_drawdown 不再读取，仅使用现有有效 mandate 配置；缺失时影子要求不能通过。XT02 再验证提交及结果消费尚待 Codex 提供，禁止使用会改变已批准版本状态的草稿验证入口。
- Git commit：0eec0fa53817d3e65678e8268e994d29327e5deb。
- 下一项：保护调整的真实闭合分钟因果顺序、只读订单恢复证据。
- 测试/构建/部署/生产业务：未执行。


### 2026-12-03 · [C08-T01] 影子保护调整与历史缺口边界

- 状态：CODE_DONE（影子保护调整与对账边界组件，实盘保护仍待迁）。
- 原源码：trading_plans/plan_service.py、shadow_execution.py。
- 变更：position_management.py、shadow_reconciliation.py、shadow_fills.py。
- 保护调整以下一完整分钟开始时刻生效，旧分钟仍使用原保护；生效时原保护的跳空触发优先；退出清理待处理动作。隔离已识别的闭合分钟缺口，不回滚其他计划已完成的保护退出。
- 未成交计划在到期或执行时风险证明不可用时释放预留并记入 BLOCKED，不在历史分钟补造未经授权的入场。
- 决策：上述分钟生效规则属于修复原直接修改保护值的因果缺口；与原即时更新实现有差异，待统一验收。
- 剩余：实际保护订单核对、恢复、实盘订单执行适配、完整历史缺口回填。
- Git commit：0eec0fa53817d3e65678e8268e994d29327e5deb。
- 测试/构建/部署/生产业务：未执行。

### 2026-12-03T01:10:18+08:00 · [C09-T01] 实盘授权静态证据契约

- 状态：CODE_DONE（本地证据组件，非实盘授权）。
- 来源：Alpha-X adaptive_live_executor.LiveLimits / authorize。
- 文件：trading_engines/live_mandate.py。
- 复用原 mandate、账户配置、独占资本绑定、审批与准入记录；核对风险版本和未解决订单，缺失的资金阈值不使用默认值补齐。
- 当前不修改授权状态、不接交易所写入；真实身份复核、独立实盘风险证明、动态执行门禁及授权管理仍未完成。
- Git commit：806d252ae67fd29a4e054b99ccc5707f28c7b7d1。
- 测试/构建/部署/生产业务：未执行。

### 2026-12-03T01:11:05+08:00 · [C04-T01] 原订单身份与状态契约

- 状态：CODE_DONE（纯证据与状态组件，非执行器）。
- 来源：adaptive_live_executor.capital_execution_fingerprint / position_fingerprint / reconcile_live_account。
- 文件：trading_engines/live_journal.py。
- 内容：原订单 ID、资本活动与持仓指纹、累计成交数量、已知请求数量、订单终态。未知或已成交但尚无完整证据不冒称已保护。
- 剩余：真实写入适配器、持久化提交事务、动态授权与原 LIVE cycle；本组件不发送订单。
- Git commit：806d252ae67fd29a4e054b99ccc5707f28c7b7d1。
- 测试/构建/部署/生产业务：未执行。

### 2026-12-03T01:11:05+08:00 · [C05-T01] 原真实成交账本

- 状态：CODE_DONE（纯账本组件）。
- 来源：Alpha-X trading_plans/live_fill_ledger.py。
- 文件：trading_plans/live_fill_ledger.py。
- 内容：成交回执按唯一 ID 归并，累计成交与实际回执数量比较；沿用统一有符号持仓账本，原始入场累计量不混同调整后的净持仓，多次部分成交不重复计算加仓次数，资金费单独处理。
- 剩余：真实交易所回执适配与查询、自动持久化对账；未接通生产 Worker。
- Git commit：806d252ae67fd29a4e054b99ccc5707f28c7b7d1。
- 测试/构建/部署/生产业务：未执行。


### 2026-12-03 · [C08-T02] 实盘保护订单观测证据

- 状态：CODE_DONE（只读核对组件和页面）。
- 来源：Alpha-X adaptive_live_executor.reconcile_live_account / attach_fence、原交易所保护订单语义。
- 变更：trading_engines/live_protection_evidence.py、trading_account_views.py、trading_order_review.py、shared/quant-trading.ts、TradingWorkspaces.tsx、三语文案。
- 内容：按原保护订单 ID/Hyperliquid cloid 核对归属、实际仓位数量、触发价格和减仓方向；查询覆盖不完整时不认定保护有效。原风险页显示本地授权阻塞、保护确认；原订单查询返回建议状态，不写入实际 journal。
- 剩余：回执自动采集与入库、完整费用/资金费账本消费、保护订单实际恢复与独立 LIVE 风控。没有创建交易所写入适配器，没有启用实盘授权。
- Git commit：806d252ae67fd29a4e054b99ccc5707f28c7b7d1。
- 测试/构建/部署/生产业务：未执行。

- 本批明确未完成：原 MatchSettings 仍限定 SHADOW；实盘账户配置及绑定写权限管理、实际 LIVE 风控证明、真实提交/回执持久化及恢复 Worker 均未接通。原生页面仅显示本地授权证据及观察建议，不构成实际授权。

### 2026-12-03T01:17:22+08:00 · [C05-T02] 原交易所实际成交回执读取

- 状态：CODE_DONE（交易所只读回执组件）。
- 原源码：BinanceAdaptiveAdapter.fill_receipts、HyperliquidAdaptiveAdapter.fill_receipts。
- 文件：trading_engines/live_receipt_reader.py。
- 内容：复用既有认证读客户端，按已确认订单 ID 查询真实成交，保留成交 ID、数量、价格、费用和时间；分页覆盖不足或费用币种不一致时不认定完整。
- 适配决定：Hyperliquid 手续费要求明确 USDC，缺失币种时保留未确认状态；不把其他币种费用直接当作计价币。
- 剩余：持久化证据、周期消费、费用分页/资金费、实盘写入及保护恢复。
- Git commit：a3166fa6d7ee30b79ddc8b513357c6964873d2cd。
- 测试/构建/部署/生产业务：未执行。

### 2026-12-03T01:17:22+08:00 · [C09-T02] 已绑定资本身份真实复核组件

- 状态：CODE_DONE（认证身份读取与绑定一致性检查）。
- 原源码：execution_identity.verify_binding / adaptive_live_executor.authorize。
- 文件：trading_engines/live_identity_evidence.py。
- 内容：沿用原 owner、账户、mandate、主网绑定、原加密钱包及已认证身份哈希；复核不授予写权限，也不创建新的资本身份。
- 剩余：真实动态执行授权、独立实盘风险证明、配置管理及写入适配；此组件仅供证据读取。
- Git commit：a3166fa6d7ee30b79ddc8b513357c6964873d2cd。
- 测试/构建/部署/生产业务：未执行。

### 2026-12-03T01:18:03+08:00 · [C05-T03] 真实回执对账持久化

- 状态：CODE_DONE（对账证据持久化组件，非完整订单状态恢复）。
- 原源码：adaptive_live_executor.reconcile_live_account、live_fill_ledger.reconcile_receipts/rebuild。
- 文件：trading_engines/live_reconciliation.py。
- 内容：按原根订单及子订单家族复核账户绑定与实际订单身份，网络读取在事务外完成，写入时复核原账户、加密钱包和日志内容；真实成交与费用保存在原 journal JSON 的 native_reconciliation，根订单账本预览保存在 native_fill_ledger。
- 仅保存核对证据，不覆盖原执行状态、原保护回执、净仓位、旧账本或实盘授权。旧日志未保存资本身份时明确标记历史绑定未知。成交或费用覆盖不完整、非终态不认定账本完成；资金费尚未完整对账。
- Git commit：a3166fa6d7ee30b79ddc8b513357c6964873d2cd。
- 测试/构建/部署/生产业务：未执行。

### 2026-12-03T01:19:00+08:00 · [C05-T04] 实盘回执证据调度及原生展示

- 状态：CODE_DONE（独立证据 Worker、配置、监控与页面源码）。
- 文件：live_reconciliation_worker.py、trading_account_views.py、service_health.py、quant.env.example、README.md、共享类型、项目监控、TradingWorkspaces.tsx、三语文案。
- 内容：原订单家族定期核对，复用原账户 risk lease，保留历史终态缺失成本的读取；记录实际核对成功/失败和不完整家族。原风控页区分独立成交证据、建议状态、资金费覆盖；原 journal.state 不变。
- 不启用、不注册生产服务。分页、资金费、外部成交/保护触发归属和完整实盘恢复仍未完成。真实提交与保护写入适配仍待开发，不以该 Worker 冒充完整 C04/C05/C08。
- Git commit：a3166fa6d7ee30b79ddc8b513357c6964873d2cd。
- 测试/构建/部署/生产业务：未执行。

### 2026-12-03T01:23:48+08:00 · [C07-T02] 独立实盘风险观测组件

- 状态：CODE_DONE（认证风险观测组件，非完整实盘风控执行）。
- 来源：adaptive_live_executor.authorize/submit、risk_runtime、portfolio_risk。
- 文件：trading_engines/live_risk_observation.py。
- 内容：原身份绑定、账户资金、持仓、保护订单、资本历史基线、亏损/回撤/频率、账户敞口复核；读取前后核对原配置、日志、钱包及资本状态。使用真实交易所只读证据，未确认的持仓不算已保护。
- 决策：不自动创建或重置真实资本基线；缺失或跨日旧基线明确阻塞，留给正式资本状态管理及统一验收。观测通过不授予订单权限。
- 剩余：动态门禁消费、独立调度与原生页面；实盘写入、资本状态管理、保护恢复仍未接。
- Git commit：411da07c95a00c4796d99c93e3f47f16f7960934。
- 测试/构建/部署/生产业务：未执行。

### 2026-12-03T01:24:45+08:00 · [C07-T03] 独立风险观测 Lane 及原生展示

- 状态：CODE_DONE（源码观测调度、监控及读取）。
- 文件：live_risk_observation_worker.py、live_risk_observation.py、trading_account_views.py、service_health.py、共享类型、项目监控、TradingWorkspaces.tsx、三语文案、环境示例及 README。
- 内容：每账户独立观测 Lane、失败及时间间隔证据、单独 Redis scope、当前原配置/日志/资本上下文哈希重核、原生风控页面和现有 risk 工具读取。原执行 ready 心跳不被替换，不授予订单权限。
- 剩余：C09 实际动态授权及原 LIVE 配置，C04 实盘写入及订单事务、C08 实际保护恢复，T07 工具业务闭环。此为只读交易所观察，非完成全部实盘风控。
- Git commit：411da07c95a00c4796d99c93e3f47f16f7960934。
- 测试/构建/部署/生产业务：未执行。

### 2026-12-03T01:25:16+08:00 · [C09-T03] 实盘风险观测与本地授权证据联动

- 状态：CODE_DONE（授权证据读取联动，非动态执行门禁）。
- 文件：trading_engines/live_risk_observation.py、trading_account_views.py。
- 内容：真实保护订单必须能对应原持仓日志；无法归属的挂单阻塞风险观测通过。原授权证据增加当前风险观测状态及阻塞原因；观测通过仍不授予实盘许可，不替换原执行 heartbeat。
- 剩余：C04 真实交易所写入适配及订单提交事务、C09 LIVE 配置与执行前门禁、C08 保护恢复写入、C07 资本状态管理。没有实施实盘执行。
- Git commit：411da07c95a00c4796d99c93e3f47f16f7960934。
- 测试/构建/部署/生产业务：未执行。

### 2026-12-03T01:32:04+08:00 · [C09-T04] 修正原匹配配置与资本执行模式契约

- 状态：CODE_DONE（本地授权证据契约修正）。
- 来源：Alpha-X strategy_schema.MatchSettings、engine_router.resolve_engine_context、adaptive_live_executor.authorize/submit。
- 文件：trading_engines/live_mandate.py。
- 原源码 MatchSettings.execution_mode 也限定 SHADOW；它不是资本执行模式。原 accounts.execution_mode 才是 LIVE/SHADOW 的账户执行模式。本方此前预览额外要求 MatchSettings.execution_mode 为 LIVE，属于错误阻塞，已移除；账户 LIVE、原 mandate、资本绑定、审批及风险证明仍需检查。
- 原 live signal reservation 和动态授权 fence 未迁完。仍只返回本地证据，orders_authorized=false。
- Git commit：7e432ff8e99985596aafd5de9e51ef577195869b。
- 测试/构建/部署/生产业务：未执行。

### 2026-12-03T01:32:04+08:00 · [C04-T02] 原订单提交前持久化契约

- 状态：CODE_DONE（内部提交记录组件，非完整执行器）。
- 来源：Alpha-X adaptive_live_executor.submit 的 intent_id/client_order_id、原日志、持仓 revision 和先落库后发送流程。
- 文件：trading_engines/live_submission_record.py。
- 内容：冻结已规范化的请求、资本绑定、授权版本、策略、持仓来源和风险证据，原账户/intent_id 唯一幂等；旧日志拥有原 intent ID，不能重发；新日志写入 SUBMITTED 仅表示待确认结果；UNKNOWN 写回仅作用于匹配原请求的 SUBMITTED/UNKNOWN 行，不覆盖已对账结果，不自动重试。
- 仅持久化组件，没有注册执行入口或调用者，不连接交易所写入，不授予发送权限。后续需要原 LIVE 决策/风险/信号同事务、动态执行 fence 与两家实际交易所写入适配，才能形成完整执行闭环。
- Git commit：7e432ff8e99985596aafd5de9e51ef577195869b。
- 测试/构建/部署/生产业务：未执行。


### 下一阶段实际源码依赖

- 原 Binance 写入客户端为 Alpha-X backend/services/binance_trading_client.py（2104 行），目标引擎尚无对应客户端；涉及原请求签名、精度、IOC 回执、保护订单与写入 fence，需要按实际依赖适配，不能直接用现有 GET 客户端替代。
- 原 Hyperliquid 执行器使用官方 SDK，目标 pyproject.toml 目前没有 SDK 依赖；原适配器及保护语义尚未迁入。
- 原生 entry_candidate_service 的 build_entry_pool / reserve_signal 目前仅 SHADOW，实际 LIVE 信号消费、动态资本 fence 和订单状态恢复仍待接通。不得用绕过信号预留或风险授权的方式完成写入。
- 本批首次补丁脚本发生嵌套引号语法错误，已修正后成功提交；没有执行业务代码。

### 2026-12-03T01:41:19+08:00 · [C04-T03] Binance 原 PAPI 交易客户端与适配器

- 状态：CODE_DONE（交易适配器源码，尚未连接执行器）。
- 原源码：Alpha-X binance_trading_client.py、adaptive_live_executor.BinanceAdaptiveAdapter。
- 文件：trading_engines/binance_trading_client.py、live_exchange_adapters.py、live_identity_evidence.py。
- 复用：原签名及服务器时间、交易所真实精度、杠杆配置、IOC、ACK/RESULT 后查询原 client ID、真实成交回执、条件保护订单及已归属保护替换。提取交易核心，不复制原 Classic、旧 ORM、统计和 broker 回扣功能。
- 适配决定：写请求仅允许原执行需要的 PAPI 路径，必须经过未来执行器提供的 guard；禁止未知 POST 自动重发，不使用虚构精度，不允许自动生成替代订单 ID；买单上限向下取整、卖单下限向上取整，防止舍入超出批准滑点。保护锁使用原资本身份，未确认保护请求保留标记；原保护替换的取消后再补单存在短暂保护缺口，待统一验收。原行情及身份查询复用已有原生服务。
- 剩余：原 LIVE 机会池及信号预留、动态资本 fence、订单提交事务消费、保护恢复/资金费、实际交易所验证。无生产入口、未运行。
- Git commit：3190c511b1455cf7411c20e9e4807ba590c04299。
- 测试/构建/部署/生产业务：未执行。

### 2026-12-03T01:41:19+08:00 · [C04-T04] Hyperliquid 原官方 SDK 交易适配器

- 状态：CODE_DONE（交易适配器源码，尚未连接执行器）。
- 原源码：Alpha-X adaptive_live_executor.HyperliquidAdaptiveAdapter，原 pyproject.toml 的 SDK 版本约束。
- 文件：trading_engines/live_exchange_adapters.py、pyproject.toml。
- 复用：原官方 SDK、主网钱包身份、原 coin 精度、cloid、杠杆、IOC、reduce_only、止损止盈 trigger 与旧保护归属；真实订单按原 cloid 核对，先确认新保护对再清理旧归属订单。
- 适配决定：不把 ACK 或已触发保护当作仍有完整保护；不重发未知保护请求；原生读取覆盖不完整或 builder-DEX 仓位时明确阻塞（原 SDK 适配仅主 perp universe）；SDK 仅声明原版本约束，未安装或生成锁文件。
- 剩余：同 Binance 的动态执行闭环、资金费及完整保护恢复，未启用任何真实写入。
- Git commit：3190c511b1455cf7411c20e9e4807ba590c04299。
- 测试/构建/部署/生产业务：未执行。

- 本批提交前发现客户端文件末尾多余空行，已清理；git diff --cached --check 通过，仅 Git 格式检查，未运行源码、测试、构建或真实交易。两家适配器目前均无已注册调用者，未来执行器必须提供实际动态资本及持仓门禁。
