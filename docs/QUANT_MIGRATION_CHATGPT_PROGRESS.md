> **历史参考**　旧任务、强制措辞和部署状态仅供历史核查。 当前开发以[统一重构开发文档](AI_NATIVE_PERSONAL_INVESTMENT_AND_LIFE.md)为准。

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
| B06 | 候选机会池与决策消费 | DOING | CODE_DONE | 本次收口：正式席位、闭合因子机会池、专业决策、信号与计划事务 |
| B07 | 连续影子交易 | DOING | CODE_DONE | 本次收口：闭合分钟、影子成交、加减仓/退出与资金费 |
| B08 | 准入及再验证 | DOING | CODE_DONE | 本次收口：观察记账、正式准入及 XT02 再验证触发/结果消费 |
| C02 | 自动交易周期 | DOING | CODE_DONE | 本次收口：SHADOW/LIVE 原周期与实际专业任务回执 |
| C03 | 交易计划与持仓管理 | DOING | CODE_DONE | 本次收口：计划状态、原策略持仓归属、保护管理和退出 |
| C04 | 交易执行器 | TODO | CODE_DONE | 本次收口：原双交易所适配、风险校验和订单持久化 |
| C05 | 订单及成交对账 | DOING | CODE_DONE | 本次收口：实际订单、成交、费用、原交易所收益及恢复 |
| C07 | 独立风控 | DOING | CODE_DONE | 本次收口：独立账户资本风控、心跳及风险事件 |
| C08 | 持仓保护及恢复 | DOING | CODE_DONE | 本次收口：保护订单归属、替换、异常恢复和到期退出 |
| C09 | 实盘授权及门禁 | DOING | CODE_DONE | 本次收口：原授权、绑定、模式、门禁及紧急停止 |
| R03 | 决策机器人适配 | DOING | CODE_DONE | 本次收口：专业分析/决策、事实行情、角色记忆、结构化回执 |
| T07 | 交易执行工具 | DOING | CODE_DONE | 本次收口：原生持仓、机会池、计划、订单核对及保护管理 |

## 当前任务

- 当前任务：按 main 5932074d5 第 2.10 条及第 4 节收口交易侧12项父任务源码（CODE_DONE）；等待两分支统一集成与后续验收。

## 跨组契约与依赖

| 编号 | 请求方 | 所需接口/字段与调用场景 | 负责方 | 状态 | 对应提交 |
| --- | --- | --- | --- | --- | --- |
| XT02 | ChatGPT | 研究端提供原 REVALIDATE 提交与结果契约：owner/account/version/expected_evaluation_id/风险版本及配置窗口，幂等任务回执；失败 SUSPENDED，成功仍须匹配新的正式审批证据，不复用旧审批；现 submit_replay(validate=True) 只支持草稿。 | Antigravity | CODE_DONE | 研究分支 2b5069434；本次交易源码接入 |
| XT01 | ChatGPT | strategy_review._evidence(connection,owner,account,version_id,approved=True) 与 bundle_hash、blockers；评估 report 的 holding_policy/risk_policy_version 保持兼容，供机会池和准入读取 | Antigravity | CODE_DONE | 研究分支 2b5069434 的 _evidence 契约核对 |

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

### 2026-12-03 · [C09-T05] LIVE 正式机会池及内部动态门禁

- 状态：CODE_DONE（内部源码，未注册执行入口）。
- 来源：原 entry_candidate_service、adaptive_live_executor.authorize。
- 文件：entry_candidate_service.py、live_execution_gate.py、live_submission_record.py。
- 内容：真实账户 LIVE mode、授权交易所、审批及准入、风险版本、全池比较、LIVE 专属信号 ID 与原事件事务预留；独立风险观测必须与当前资本上下文一致。实际写入入口默认禁用。
- 剩余：与实际执行事务、恢复及完整专业模型周期联动；运行验收未执行。
- Git commit：301bf53ceb9c510d390b7c61fdb6eb5f0f06ade9。

### 2026-12-03 · [C04-T05] 原提交事务连接双交易适配器

- 状态：CODE_DONE（内部执行事务源码，未注册调用入口）。
- 文件：live_executor.py、live_submission_record.py。
- 内容：真实身份、原持仓归属、风险预算/止损/保护/管理动作、全池比较、信号预留与订单日志同事务；提交后由绑定原日志与租约的 guard 执行单次交易所调用，保存真实结果或 UNKNOWN，不重发。交易所返回成交仍须实际回执及持仓确认，暂不标为 PROTECTED。
- 剩余：原专业 LIVE 周期调用、完整恢复与资金费、运行验收；实盘开关默认禁用，不启动任何业务。
- Git commit：301bf53ceb9c510d390b7c61fdb6eb5f0f06ade9。

### 2026-12-03 · [C05-T05] 正式订单家族状态与闭仓对账

- 状态：CODE_DONE（新原生订单家族组件及原对账 Worker 源码接入）。
- 文件：live_recovery.py、live_closed_result.py、live_reconciliation_worker.py。
- 内容：真实累计成交、费用及原账本重建；实际仓位与账本吻合后按原状态机写回 PROTECTED/RECONCILED/CANCELLED，否则保留 RECONCILIATION_REQUIRED；订单原始成交与净仓位分别保存；闭仓资金费、全标的成交覆盖与原资本结果回执。历史日志仍按原只读证据路径。
- 剩余：长窗口分页、外部保护触发成交归属、历史资本绑定迁移、残留保护清理及运行验收。不得把不完整资金费当作已确认净收益。
- Git commit：301bf53ceb9c510d390b7c61fdb6eb5f0f06ade9。

### 2026-12-03 · [C08-T03] 实际保护恢复核心

- 状态：CODE_DONE（新原生家族的实际保护恢复源码）。
- 文件：live_recovery.py、live_reconciliation_worker.py。
- 内容：新家族的终态真实回执与实际仓位完全一致后，原身份、租约、持仓归属与稳定 client ID 约束下调用对应交易所 protect，确认完整保护对才写回；失败保留原对账阻塞并关闭新增风险授权。默认不启用。
- 剩余：历史家族、保护触发平仓、残留保护撤除、完整 MOVE_STOP/ADJUST_TAKE_PROFIT 实盘周期及超时风险处置。
- Git commit：301bf53ceb9c510d390b7c61fdb6eb5f0f06ade9。

### 2026-12-03 · [C07-T04] 原实盘资本状态管理及独立风险处置

- 状态：CODE_DONE（资本状态及现有风险 Lane 消费源码）。
- 文件：live_capital.py、live_risk_observation_worker.py、live_recovery.py、quant.env.example。
- 内容：原资本表、实际权益峰值、UTC 日首次真实观察基线、亏损冷却、闭仓已确认费用/资金费结果恰好一次记账，独立风险 Lane 超出真实亏损/回撤限制时关闭新增风险授权。仅无历史日志的新账户可从认证权益初始化资本基线，不重置历史丢失基线。资金费未核实不计为已实现净收益。
- 剩余：旧资本基线恢复、迟到历史盈亏排序、完整风险保护及自动持仓到期处置；默认不开启，不启动 Worker。
- Git commit：301bf53ceb9c510d390b7c61fdb6eb5f0f06ade9。


### 2026-12-03 · [T07-T01] 原生机会池、交易计划及订单核对工具

- 状态：CODE_DONE（只读业务工具源码接入）。
- 文件：entry_candidate_service.py、quant_api.py、trading_account_views.py、trading_routes.py、server/routes/quant.ts、server/drivers/agents-quant-workbench.ts。
- 内容：原 quant_workbench 增量接入 entry_pool、plan_evidence、order_review；原账户鉴权、实际记录、LIVE/SHADOW 范围，原 risk、portfolio、positions 保留。专业工具不能直接发送订单或授权资本；执行仍通过内部确定性业务事务。
- 剩余：专业 LIVE 模型周期与用户明确管理动作适配；全部源码未做运行验收。
- Git commit：301bf53ceb9c510d390b7c61fdb6eb5f0f06ade9。


### 2026-12-03 · [C04-T06 / T07-T02] 现有交易周期调用链及业务工具

- 状态：CODE_DONE（原生周期调用、内部决策消费及工具读契约源码；父任务仍 DOING）。
- 文件：live_cycle.py、live_executor.py、recorded_agent.py、shadow_cycle_worker.py、quant.env.example、已有 quant_workbench 路由。
- 现有周期 Worker 区分 SHADOW 和 LIVE，LIVE 要求显式所有权及关闭默认开关、原资本/风控/恢复 Lane 与独立预算；使用原专业分析、决策回执、LIVE 机会池、持仓原策略、风险与信号预留、提交事务、双交易所适配器，禁止通过工具直接发送订单。
- 真实行情与资金数据中的 Decimal 转为原数值字符串供模型证据；执行报价重新检查模型参考价，保留实际可用资金、已用保证金、仓位及止损风险限制。
- 仍缺账户专用行情投影、角色 GBrain 记忆召回及完整模型绑定；原用户管理动作 UI 未迁完。未部署或运行。
- Git commit：301bf53ceb9c510d390b7c61fdb6eb5f0f06ade9。

### 2026-12-03 · [C08-T04 / C05-T06] 实际保护调整、恢复与费用解耦

- 状态：CODE_DONE（新原生家族保护调整和确定性恢复源码）。
- 文件：live_protection_management.py、live_recovery.py、live_reconciliation.py、live_executor.py、trading_account_views.py。
- 原 MOVE_STOP / ADJUST_TAKE_PROFIT 用独立管理日志提交，核对根订单 revision、保护只收紧、实际止盈距离及原身份；复用既有对账 Lane 实际恢复，确认完整保护对后更新持仓 revision。无原生请求标记的历史家族保留只读。
- 确认真实终态累计数量与实际持仓吻合时，即使费用回执尚不完整，也可恢复已归属保护并保存独立真实保护证据；正式成交账本和资本损益继续保持未完成，不借此开放新增风险。
- 已知剩余：交易所保护触发生成的实际成交 ID 与原条件订单归属、历史家族完整接管、长窗口分页；这些不能以净持仓变化或全标的汇总替代。若保护恢复无法确认，关闭新增风险授权并保留待对账。
- Git commit：301bf53ceb9c510d390b7c61fdb6eb5f0f06ade9。

### 2026-12-03 · [C07-T05] 原持仓到期确定性处置

- 状态：CODE_DONE（原生已保护家族的到期处理源码）。
- 文件：live_recovery.py、live_reconciliation_worker.py。
- 原资本亏损阈值及异常恢复禁用 mandate 时，在同事务写入原 adaptive_engine_events 风险事件；复用原风控中心事件读取。按原冻结 holding_policy 最大持有时间处理，不依赖模型；调用已迁原执行事务，仅使用已确认归属、真实仓位、reduce-only、当前绑定及租约。仅在确认上一尝试终态零成交时、且原重试次数允许时，允许另一个确定性 intent；未知结果永不重发。
- 仍缺历史家族接管、非原生保护触发成交证明、未确认持仓的完整独立风险处置。已记录跨日资本、历史损益排序等阻塞。
- Git commit：301bf53ceb9c510d390b7c61fdb6eb5f0f06ade9。

### 本批范围核对

- C09 / C04 / C05 / C08 / C07 / T07 均已有真实调用链源码变更，未全部满足父任务完整交付要求，因此保持 DOING，不提前修改全局台账。
- 进入本轮时交易工作树存在同一任务范围的未提交源码与进度，保留并续接该批内容；没有覆盖研究分支或修改生产工作树。
- 适配决策：保护调整经持久化管理日志由既有恢复 Lane 消费；现有 SHADOW cycle Worker 增加默认关闭的 LIVE lane；不新建外围 Worker。历史家族/外部保护触发的真实归属缺少足够证据时不得自动写入或冒称完成。
- 仅源码阅读、语法静态解析和 Git diff 检查；无测试、构建、部署、模型调用、生产数据库写入或真实交易。LIVE 开关仍 false，新增所有权配置仍为空。


### 2026-12-03 · [C09-T06] 原生实盘授权配置、风险限额及紧急停止入口

- 状态：CODE_DONE（授权配置及紧急停止源码，父任务仍 DOING）。
- 文件：live_mandate_settings.py、trading_routes.py、trading_account_views.py、server/routes/quant.ts、shared/quant-trading.ts、TradingWorkspaces.tsx、三语言资源。
- 复用原 mandate revision、显式 AUTO_LIVE/SHADOW_ONLY、身份绑定、排他写入索引及审计 system_configs。允许保存禁用授权配置，供影子准入使用明确的最大回撤阈值。启用仅限已经处于 LIVE 的账户且部署 owner/enable gate 有效，检查真实资本身份、原有仓位归属、未决订单及 Classic 身份冲突。紧急停止只关闭新增风险，不自动平仓或取消保护。
- 适配决定：不隐式切换 SHADOW 到 LIVE；旧绑定/交易所切换需要独立交接，保留历史日志；尚缺明确模式切换及 B08 再验证结果消费。前端沿用原 LiveLimits 默认值作为可编辑草稿，不自动保存，保存时要求完整字段。
- Git commit：395f1859dedd5f7ac8b1049021d8f75489180265。

### 2026-12-03 · [C05-T07] 长成交/资金费窗口分段覆盖

- 状态：CODE_DONE（原 authenticated reader 的分段读取源码）。
- 文件：live_receipt_windows.py、live_receipt_reader.py、live_closed_result.py、live_journal.py。
- 按不重叠毫秒区间读取；满页递归分割，不把饱和单毫秒当完整覆盖；闭仓结果继续要求全标的成交 ID 与账本一致、费用及资金费不重复。原 native root 的真实累计成交从原 exchange_result 读取，与净持仓分离。
- 仍缺：交易所历史保留期覆盖证明、同毫秒满页的可靠游标、实际接口窗口限制与分页验收。不能以空历史证明无成交或无资金费。
- Git commit：395f1859dedd5f7ac8b1049021d8f75489180265。

### 2026-12-03 · [C08-T05] 已归属的 Hyperliquid 保护触发完全平仓

- 状态：CODE_DONE（限定原生订单家族、完整平仓、真实成交证据的恢复源码）。
- 文件：live_protection_fills.py、live_recovery.py。
- 只匹配持仓家族已记录的真实保护 oid；核对同一标的、Close Long/Close Short、成交方向、逐笔 startPosition、真实费用、最终净仓位为零；用原 apply_fill 写入真实成交证据并由原闭仓对账计算资金费及资本结果。重复恢复仍校验相同回执，不根据仓位变化虚构订单。
- 剩余：Binance algoId 与实际成交订单关联的读取契约在原客户端中未找到；Hyperliquid 非完全平仓、保护成交与显式管理单交错、历史家族缺失身份绑定仍不支持自动恢复。
- Git commit：395f1859dedd5f7ac8b1049021d8f75489180265。

### 本批六项父任务剩余缺口（持续 DOING）

- C09：显式 SHADOW→LIVE/退出模式转换、再验证结果消费及完整交接。
- C04：账户行情投影、专业模型实例绑定及交易角色 GBrain 召回。
- C05：历史订单接管、历史保留期及稳定分页证据、Binance 保护成交。
- C08：部分保护触发、原历史家族接管及完整异常恢复。
- C07：缺失历史基线不能凭当前权益恢复；迟到资本结果顺序及未确认仓位的独立处置仍待完成。
- T07：原生授权及紧急停止已接 owner 页面，专业工具不开放直接交易写入；其余明确的用户持仓管理动作尚未迁完。
- 本轮保持所有实盘调度配置禁用，未修改生产运行环境或执行授权请求。仅静态源码解析与 Git diff 检查，无功能测试、构建、部署、交易或生产库写入。


### 2026-12-03 · [C04-T07] 账户级事实行情投影与交易角色记忆

- 状态：CODE_DONE（账户级 V2 事实投影、LIVE 角色记忆组件；父任务仍 DOING）。
- 文件：trading_plans/account_market_profile.py、role_memory.py、shadow_cycle.py、trading_engines/live_cycle.py。
- 根据原 market_context.{account}.FACTOR_DRIVEN V2 配置读取周期、数量、字段，使用原事实 K 线/资金流/OI/盘口投影。内部确定性风控保留完整事实。显式未迁数据点不冒充已可用；原 V1 及旧 model_id 专属配置不能静默覆盖到 Bot 实际模型。
- 原分析与决策各自权限、账户实体、标的、策略版本、SUPPORTED 验证、因果时间、hash、撤销/过期检查；复用 quant_memory 证明与 GBrain default，远端只提供本地可见记忆排序，不以未经证明的远端内容授权交易。决策引用必须来自当轮角色记忆。
- 剩余：原模型专属 profile 到 Bot 实例的精确映射、未迁行情字段、SHADOW 周期角色记忆与完整专业参数。未做实际模型调用。
- Git commit：891652a34c7c0f6d5ffd8f8d5db79cba8207ae1a。

### 2026-12-03 · [C07-T06] 新原生资本的迟到闭仓结果顺序恢复

- 状态：CODE_DONE（具备明确初始锚点的原生资本序列）。
- 文件：live_capital.py。
- 仅无任何原交易日志、实际认证权益初始化原资本状态时，同事务保存身份与初始亏损序列锚点。迟到结果必须核验同一资本/绑定、全部原生历史、已记录闭仓 hash 与排序；按真实时间重算连续亏损并保留已生效冷却期。无法确定相同时间混合盈亏的先后或缺失历史锚点仍明确阻塞，不伪造旧资本基线。
- 首次补丁脚本嵌套引号错误，修正后写入。未执行资本代码。
- Git commit：891652a34c7c0f6d5ffd8f8d5db79cba8207ae1a。

### 2026-12-03 · [T07-T03] 用户明确持仓保护管理

- 状态：CODE_DONE（原生 owner 页面、管理请求 API、恢复 Lane 消费源码）。
- 文件：live_protection_management.py、trading_routes.py、trading_account_views.py、server/routes/quant.ts、shared/quant-trading.ts、TradingWorkspaces.tsx、三语言资源。
- 原生已保护根订单的版本、实际持仓/身份、原有效保护触发价、同一资本锁及用户 request_id 幂等；提交 MOVE_STOP / ADJUST_TAKE_PROFIT 管理日志，不直接调用交易所发送市价订单。确认后由现有恢复 Lane 写入原状态，非模型直接交易工具。
- 仍缺手动减仓/平仓入口及历史家族处置，未开放新的机器人直接写入权。
- Git commit：891652a34c7c0f6d5ffd8f8d5db79cba8207ae1a。

### 本阶段收尾状态

- C09：授权及紧急停止原生配置已接；显式 SHADOW/LIVE 转换、再验证入口/结果、旧身份交接未完成。
- C04：原生两家适配器、专业意图链、账户级行情与 LIVE 角色记忆已接；完整模型专属映射与部分行情字段未完。
- C05/C08：长窗口读取与已归属 Hyperliquid 完全保护退出已接；Binance 保护触发映射、部分/交错保护成交及旧家族仍阻塞，交易所历史覆盖限制未运行验收。
- C07：有真实原生起点的迟到损益顺序可重算，历史无锚点资本不能自动恢复；未确认仓位独立处置仍未完整。
- T07：owner 配置与保护管理入口、专业读取及意图消费已接；用户手动减仓/平仓尚未迁入。
- 已 fetch 研究分支源码核对：0f8cbdb6f 的 research_jobs.py 未发现独立 REVALIDATE 契约，XT02 继续保留。未合并、未修改研究分支。
- 本阶段均仅源码静态解析与 git diff 检查；不测试、不构建、不部署、不启动 Worker、不实际授权、交易、模型调用或写入生产数据库。六项父任务保持 DOING。


### 2026-12-03 · [B06/B07/B08/C02/C03/C04/C05/C07/C08/C09/R03/T07] 交易侧父任务按原能力收口

- 状态：12 项父任务 CODE_DONE（本次分派源码范围；不代表运行验收）。依据 origin/main 5932074d5 的第 2.10 条与第 4 节，不以新增极端证明作为完成标准。
- B06/C02/R03：正式席位与闭合因子机会池、结构化专业分析/决策、Bot 实际绑定和回执、账户事实行情、SHADOW/LIVE 调度与角色 GBrain 记忆。已接入 shadow_cycle/live_cycle、entry_candidate_service、recorded_agent、现有专业任务路由。规范化杠杆/仓位、实际信号预留与计划在同事务；去掉普通分钟游标导致的模型周期误拒绝。
- B07/C03：原分钟成交、资金费、持仓状态机、加减仓、保护修改和退出；已有保护在下一分钟开盘先于待执行管理动作检查。保留原数据缺失、持仓归属与风险保护。
- B08：复用原 observation/admission；正式席位和 active 策略观察，明确缺失回撤配置（不得隐式放宽）。现有 matching_worker 消费 Antigravity 2b5069434 的 submit_revalidation(owner,account_id,version_id,request_key,expected_evaluation_id,expected_risk_policy_version) 和 revalidation_status(owner,account_id,version_id)。风险版本改变时提交幂等再验证；保留真实 job、评估与续审结果；旧审批或失败不授予新风险资格。XT01/XT02 源码契约已核对，统一合并时需保留双方实现；交易独立分支本身不包含研究侧新增函数。
- C04/C09：原 Binance PAPI / Hyperliquid SDK、持仓归属与账户资本授权、订单唯一 intent/client ID、信号与日志先提交、UNKNOWN 不重发、真实 venue 回执。授权配置/原生风控页面、显式授权进入 LIVE，停用后只有实际空仓且无未决订单才回 SHADOW；紧急停止保持持仓保护。保留必要的资本唯一写权限、租约、审批与独立风控。去除事务中重复的完整绑定/策略哈希自证，删除不必要的重复账户读取；未实际授权。
- C05/C08：对账、真实保护和到期处置接入已有 Worker。原 Alpha-X 允许已归属仓位归零后使用真实交易所标的收益（Binance 收益/佣金/资金费、Hyperliquid 实际 closedPnl/fee/funding）结算，独立记录逐笔账本覆盖不足；不再强制要求条件单成交映射才能收口。历史日志在原账户身份/已知仓位证据可用时按原契约恢复；终态历史费用仅做读证据，不重复触发实盘恢复。保留未知订单、外部持仓、未确认收益等原业务阻塞。
- C07：原独立资本初始化、权益峰值、UTC 日基线、连续亏损、冷却、敞口/保护及风控事件。删除自行扩展的历史资本锚点与全序列重放门槛，保留原真实权益与损益处理。
- T07：复用 quant_workbench 的 portfolio/positions/risk/entry_pool/plan_evidence/order_review，原生风险页授权及保护管理；专业机器人消费意图由确定性执行器处理，不复制 Classic 直写工具。原系统无独立 owner 手工下单接口的新增范围不作为 T07 阻塞。
- 内聚：live_mandate 合并 identity/mandate_settings；live_journal 合并 submission_record；live_reconciliation 合并 receipt_windows/receipt_reader/closed_result/protection_fills；live_risk_observation 合并 protection_evidence；删除重复 portfolio_risk。共删除9个碎片/重复文件，不保留兼容包装器；相关 import 已调整。
- 原系统能力边界与适配决定：保留原 factual profile 与 Bot 自身实际模型绑定，不重建旧模型管理平台；无法映射的历史 model_id 专属配置、未支持的事实字段、Builder DEX 实盘写入、交易所极端历史分页与非原生完整家族接管按实记录，不扩展成新父任务门槛。原 engine_router 禁止 adaptive 借用 Classic 写路径，继续使用独立适配与禁用默认开关。
- 统一集成要求：合并 migration/p0-research 2b5069434 或后续包含 XT02 的版本；公共路由/工具/三语文案保留两侧增量，统一方更新全局台账。本分支未修改研究独占源码。
- Git commit：本次源码与本方进度同一提交。
- 未执行测试、构建、部署、测速、业务 Worker、生产数据库操作、真实模型调用、实盘授权或交易。仅静态阅读、源码语法/名称/路径和 Git 差异检查。本批两次补丁脚本嵌套引号错误已修正，未执行业务。

## 2026-12-03 · S09 交易与集成线第一批

基线 main @ fd4ee6d；分支 migration/s09-trading-integration。遵循任务书第9节，不改Antigravity独占的记忆实现及总台账。

| 任务 | 状态 | 原源码与实际交付 |
|---|---|---|
| H02-S09-01 | CODE_DONE | Alpha-X delegated_cognition.py、agents/schemas.py、ecosystem_worker.py：独立分析/决策预览复用ecosystem_agent_jobs原表、research_worker、Bot professional-task及agent_runs，实际市场快照、SHADOW模拟组合、账户原角色读权限及原限额审查；原分析字段、单意图及可选候选结构、来源关联、持久化状态、幂等提交、超时及不自动重放。Trader页面和Chief工具提交、查询、历史结果接通。无交易周期、计划、订单或连续决策写入。 |
| H05-S09-01 | CODE_DONE | X-Brain 034/045原表：可选独立只读数据库及项目配置；从原账户research/approval/ecosystem持久ID关联真实handoff及状态历史，按原项目/线程/角色绑定过滤；页面展示已匹配状态和逐次转换。无匹配明确标注，不重放、不创建Bot假历史。 |
| M04-S09-01 | CODE_DONE | Alpha-X DeletionPlan.research/strategy/preserve_exposures、snapshot_deletion.account_dependencies：原本地删除依赖补研究候选及实验策略关联、跨研究引用、历史交易引用、保留验证窗口暴露标识、工件目录身份与存在性、独立快照需先清理、活跃生态及初始化任务。仅只读盘点；不开放删除、不自动删除共享策略。 |

父任务状态：H02 DOING（原可选analysis_evidence_loop及原memory_verification的完整指纹语义尚未复现；本次是独立结构化预览，不是原高级认知的全部等价实现）；H05 DOING（独立X-Brain数据库/项目需真实配置验证；历史绑定已变更或无原账户凭据的记录仍未关联）；M04 DOING（完整原逻辑级联、原主库事务与跨存储清理回执待开发，需等待G03共享清理契约，原独立快照清理作为显式前置）；M11 BLOCKED（先前工具限制保留，静态核对原hyperliquid_routes.py手动委托入口，现只读页面不变）；F10 DOING（等待两线源码及阻塞处理）。本批3个子任务源码接入不关闭任何父任务，主台账不改。

S09下一步：H02核对原可选认知扩展；H05补绑定历史及证据不足状态；M04本地原DeletionPlan计划与持久清理契约、接A3；M11不绕过既有阻塞。已执行Python AST、JSON、TS/TSX语法解析及git diff --check；未执行应用、测试、构建、部署、模型调用、生产数据库查询或数据删除、任何交易。提交身份以本进度文件所属Git commit为准。

## 2026-12-03 · S09 交易与集成线第二批

基线本方 3e67d0e；远程 main 已同步查询，本方独立分支继续推进。当前远端尚未发现 migration/s09-memory 引用，未读取或修改Antigravity本地工作树。

| 子任务 | 状态 | 源码交付与边界 |
|---|---|---|
| H02-S09-02 | CODE_DONE | 复用原AnalysisTurnOutput/EvidenceRequest结构及同一冻结行情截点，原分析角色配置显式启用后、ANALYSIS_EVIDENCE_LOOP_ENABLED打开时，初始语义轮与最多一次补证据轮；保留原模型输入字段掩码、每轮身份/回执、冻结扩展证据、时间/数量/字节边界与不可用状态，禁止模型动态补查当前行情。原MEMORY_VERIFICATION_ENABLED指纹筛选仅比较原事实与已保存指纹，复用本地SUPPORTED证据校验；失败任务保留原run回执查询。原市场证据配置兼容及页面编辑。 |
| H05-S09-02 | CODE_DONE | 原approval_job_binding、work:<handoff>完成回执中的原instance/thread身份关联当前及历史from/to/initial实例；不存在原回执时仅接受当前精确绑定；原reflection episode从实际完成回执ID与所属账户关联。保留原X-Brain状态和转换，显示身份匹配依据；无账户关联证据的历史不推断。H05账户已关联历史源码范围收口，实际旧库配置及读取需统一验收。 |
| M04-S09-02 | CODE_DONE | 本地主库已观测依赖按实际FK与原逻辑子关系生成删除顺序及未解循环；准备原data.deletion.cleanup格式的owner、artifact IDs、trace run/snapshot groups与counts哈希，显示原历史清理回执。预览不提供执行令牌，不持久化虚假PENDING回执，不开放删除，独立快照需先清理、保留验证暴露及共享定义。 |
| D07-S09-fix | CODE_DONE | 修正原连接池环境键DB_POOL_MAX_OVERFLOW实际读取名与原Alpha-X及文档一致。 |

父任务：H05 CODE_DONE（本分支源码，尚未合并）；H02 DOING（原可选取证和指纹已接通，旧Classic远端经验/完整原记忆筛选语义与原事实字段映射仍需GBrain协同确认，不标全能力等价）；M04 DOING（预览仅覆盖已盘点本地关系，真实主库完整行级级联、持久清理执行/重试及远端G03契约未完成）；M11 BLOCKED；F10 DOING。总台账仅最终统一合并时更新。

下阶段：核对G03实际分支契约并接M04，推进原DeletionPlan行级关系与持久清理重试；核对H02原远端经验语义及原事实字段，F10合并后更新。未执行真实请求、应用、测试、构建、部署、生产数据库查询、清理、模型或交易。仅AST/JSON/TS/TSX解析、源契约阅读与Git差异核对。

## 2026-12-03 · S09 交易与集成线第三批

基线 146479a；本次通过远程引用确认 Antigravity 12753dc（G02已知契约，仍BLOCKED）与4ff1257（G05 CODE_DONE）。G03账户清理接口尚未交付，不提前合并，不修改其独占文件。

| 子任务 | 状态 | 实际源码 |
|---|---|---|
| M04-S09-03 | CODE_DONE | trader_deletion.py复用原Alpha-X ORM注册表及逻辑关系，按主键收集所属账户与研究策略行、逐层FK/逻辑依赖、共享与跨账户引用阻塞、行内容指纹及删除顺序；保持最小历史验证窗口标识及原缺失窗口重建语义。原生Trader预览接通真实行计数/指纹。 |
| M04-S09-04 | CODE_DONE | 内部事务阶段按行主键删除、同事务保存原data.deletion.cleanup.*回执；原工件目录校验、按账户/run/snapshot范围清理ClickHouse、PENDING/RETRY_REQUIRED/COMPLETE重试契约，失败不伪造完成。均未挂载执行入口或worker；原远端fence、完整逻辑关联核对及独立快照前置仍需最终接通。 |
| H02-S09-03 | CODE_DONE | 原alpha-arena-account实体历史经验接入独立分析/决策：仅default、确切账户/标的/市场及真实时间证据，排除模拟、撤销及过期；指纹匹配、原样本门槛、原冻结验证结果重算、本地成功投递回执与远端内容一致才标supported，其余仅观察经验；独立预览不改变连续交易路径。 |

父任务：H05此前源码CODE_DONE；H02 DOING（已补原账户历史经验读取及验证，但原事实字段投影、最终记忆线契约及完整源码核对待集成）；M04 DOING（本地行级事务与持久清理函数已编写，未挂载调用；须接G03持久远端清理确认/重新锁定计划、补原跨行逻辑更新和共享引用核对后再开放）；M11 BLOCKED；F10 DOING。不能将内部未接通执行函数当作完整业务交付。main台账仍保持原值。
未运行测试、构建、部署、应用、MCP、生产数据库查询或任何删除/交易；仅源码阅读、语法解析及Git差异核对。

## 2026-12-03 · S09 交易与集成线第四批（M04/H02）

基线本方8e599ed，远端记忆线已读f26fe28813424785ba627c03d2723b305b833285（G03 CODE_DONE源码契约）。本方按真实函数签名消费G03，不改Antigravity独占实现，不提前合并。

| 子任务 | 状态 | 真实源码交付 |
|---|---|---|
| H02-S09-04 | CODE_DONE | 原独立snapshot持久化至decision_context_snapshots，统一冻结时间、runtime_snapshot_hash/storage_hash与逐次专业回执；原价位来自模型实际收到的闭合K线及一次补证据，ATR由真实冻结指标附加，缺失不猜测；原analysis_run_id/snapshot_ref/market_reference/risk_state/分析观察假设加入决策上下文，独立预览显式禁用连续决策。原验证数据集排除独立预览记录；旧账户经验尊重G03已提交的撤销围栏，不复用已撤销事实。 |
| M04-S09-05 | CODE_DONE | 复用原JSON逻辑关联、研究候选/实验/评价及AgentRun、事件/outcome、历史标记、共享工件引用检查；实际FK决定删除顺序，账户根最后删除；保留验证窗口标识，跨账户/共享引用不隐式清理。主库配置键由预览和重新锁定事务共享。 |
| M04-S09-06 | CODE_DONE | 直接接入G03 inspect_account_memory_cleanup/cleanup_account_memories/read_legacy_memory_mappings：先准备远端清理，再刷新计划、确认相同row_fingerprint并重新锁定全部行，原本地事务持久化清理回执后执行跨存储清理；独立快照仍须先清，未关联CH历史明确阻断。新增Trader原生准备、确认、回执查询、重试API和UI；删除后可通过owner级回执继续重试。默认QUANT_ACCOUNT_DELETION_ENABLED=false，仅统一验收后考虑启用。 |
| M04-S09-07 | DOING | G03当前f26fe28的历史映射每类最多500、remote recall最多100且未证明分页完整，不能把返回0条当全部远端已确认。向记忆线交接要求：inspect_account_memory_cleanup在实际证明全部历史映射及远端清理范围完整时返回coverage_complete=true；有分页截断/来源无法核验/远端覆盖不确定则返回false及明确blockers。当前接口没有该字段；M04源码显式以缺失为未确认并拒绝物理删除。请在G03后续提交完善，不在交易侧复制远端清理。 |

父任务状态：H02 CODE_DONE（本分支独立认知源码已接通，运行验收未执行）；H05 CODE_DONE（此前）；M04 DOING（全部本方主要业务接口已接线，仍依赖G03完整覆盖证明及合并，跨账户共享历史保留不自动修改；未标记可执行物理删除）；M11 BLOCKED；F10 DOING。总台账仍由最终集成方更新。G03清理与M04独立快照/交易状态检查必须在统一验收真实确认；不以静态源码替代运行验证。

本轮新增接口：
POST /trading/account-deletion-prepare
POST /trading/account-deletion-confirm
GET /trading/account-deletion-receipts
POST /trading/account-deletion-retry

只做源码、AST/JSON/TS/TSX静态解析、接口签名核对及git diff检查；没有运行测试、构建、部署、实际MCP/模型调用、生产数据库操作、删除、清理或交易。

## S10 集成复核（2026-12-03）

双方源码已统一集成，H02/H05源码关闭。G03本地完整清理核对与M04共享；移除重复500条判定，仍以完整远端覆盖为必要前提。当前GBrain部署版本没有可核实的全量远端枚举契约，M04及F10保持DOING，M11保留BLOCKED。只进行源码和静态检查。
