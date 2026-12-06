# OpenMausBot 美股代币市场三方协作开发计划 V1.5

> 本文件是 ChatGPT、Codex、Antigravity 在 main 分支共同维护的唯一美股代币开发任务台账。2026-12-05 建立。开发者每次领取、完成、阻塞或交接任务均须更新本文件，不得以聊天记录替代仓库进度。
>
> **项目性质：个人自用工程，不是面向大规模部署的商业化、企业级、多租户交易平台。坚持简单、实用、可运行，禁止防御性编程、过度设计、过度测试及无意义的文件碎片化。**

## 1. 目标、范围与明确排除项

- 目标仓库：https://github.com/Oohaitao/OpenMausBot.git；所有正式交付合入 main。
- 规划时读取 main Git tree SHA：6250493c96b5ac07e869b546cfe5c619b8a8f4d6（tree SHA，非 commit SHA；开发时以最新 origin/main 为准）。
- OpenMausBot 是唯一项目及运行入口。原量化引擎目录 engines/alpha-x 只是内部历史路径，不恢复独立项目、独立品牌、独立登录或另一套调度平台。
- 两个平行市场：CRYPTO（现有、保留）、US_EQUITY（新增美股及 ETF 代币研究与交易）。
- US_EQUITY 每个已核实底层标的只维护一份统一基准 K 线及资金流，由选定交易所真实可交易的股票代币或永续提供；所有执行场所共用该基准进行研究、回测及交易信号生成。本期不接入真实证券下单，不要求 Nasdaq/Alpaca 股票行情。发行人新闻、财报等非价格信息仅作为可选研究证据。
- Commodities（黄金、白银、原油及其他大宗商品）明确排除，不建菜单、Agent、数据表、适配器、任务或占位模块。
- Prediction（例如 Polymarket）仅保留未来扩展可能：市场模型不应依赖仅有两类市场的隐式假设；本期不增加预测市场枚举占位、接口、页面、Agent、数据采集、交易代码或任务。
- 复用现有 Python 量化专业引擎、TypeScript 服务、React 页面、Professional Task、ClickHouse、PostgreSQL、Redis、GBrain、模型与智能体编排。个人工程不另建微服务、数据库实例或容灾系统。
- 本任务书是新业务扩展，不修改原量化迁移任务的完成标准，不宣布原迁移任务已经完成。既有迁移继续依据 docs/QUANT_MIGRATION_PARALLEL_TASKS.md 和其进度台账；共享文件修改须先协调。
- 初始运行：只读采集、研究、影子交易；实盘默认关闭，不划转资金、不更改用户已有账户、杠杆或风控配置。实盘启用由用户另行明确授权。

## 2. 强制研发准则（适用于三个智能体）

1. 严格 KISS、YAGNI、DRY；优先改造已有成熟业务代码，禁止复制完整交易、回测、研究或 Agent 引擎。
2. 禁止防御性编程：禁止重复校验、层层 hash/revision/lease 自证、过度兜底、空异常捕获、猜测性兼容、为不存在的边缘场景设计复杂分支。只保留业务正确性所需的输入校验、明确权限、资金隔离、交易幂等、事务、真实订单状态核对及必要风险约束；不允许以简化为由绕过资金保护。
3. 禁止过度测试：源码开发期间以静态阅读、接口核对、git diff 检查为主。不要每完成一个小功能便执行全量测试、构建、部署或性能测试，不新增大批 mock 测试、故障注入、压力/并发专项或企业级灾备验证。源码阶段不启动实盘、模型任务或 Worker。完成阶段性闭环后，仅执行覆盖本次核心业务的最小针对性测试和一次必要构建/冒烟；完整验收集中于最后批次，依照用户当时的运行授权。已有测试不无故删除。实际故障需要修复并用最小回归确认。
4. 禁止文件碎片化：同一业务内聚在既有模块；仅在职责明确且确有需要时新增文件。禁止大量几十行包装器、重复 DTO、冗余接口和仅转发调用的层。
5. 不引入多租户、复杂 RBAC、分布式事务、服务网格、集群调度、企业审计平台或其他超出个人使用的功能；沿用现有必要权限与安全机制。
6. 不把 mock、占位数据、源码存在、历史训练回放、排队任务包装成真实运行或样本外验证。CODE_DONE 与 VERIFIED 严格区分。
7. 每个 Agent 在本轮可执行范围持续领取和完成自己的任务；局部阻塞要记录并继续其他无阻塞任务，不因一项依赖等待而停下，不擅自扩大范围。
8. 不更改现有 Crypto 默认行为、历史数据和策略语义。新增市场缺少必要数据时明确 unavailable，不用虚构的行情、资金费率、成交量或零值补齐。
9. 所有行情/证券产品可用性、地区准入、API 能力、交易时段以实际平台目录、官方文档和只读响应为依据；早期讨论的产品清单及 Nasdaq 23/5 启用日期不得作为硬编码事实。验证结论写入本文件。

### 2.1 V1.3 用户确认：每标的唯一 K 线与资金流基准（覆盖此前冲突约束）

- 每个 market_type + underlying_id 仅有一个生效的基准行情来源，维护一份 1m K 线和一份同源资金流。高周期由该基准 1m 聚合；研究、因子、训练、OOS、审批、分析、决策、影子交易信号及复盘信号归因全部读取同一份基准。不能按执行场所或现货/永续再复制历史 K 线、资金流、因子缓存、研究任务。原 Crypto 已有 primary_market_source 的设计原则继续保留，不迁移或改写其既有数据。
- 数据来源与执行场所解耦。建议本期按标的优先使用历史覆盖及主动买卖量真实可得的 Binance 永续；Binance 未覆盖的标的可选择 Hyperliquid 等已核实交易产品作为唯一源。此为默认选择建议，实际按目录、覆盖、单位与资金流证据确定并登记，不强制所有标的由同一个交易所供应。不新增 Bybit 适配任务；未来有成熟适配时也可以作为候选源。K 线与资金流必须同源，不将多个交易所成交量混合或用全网资金流冒充单源。
- 复用现有 canonical_market、品种目录及 market_klines_1m / market_flow_1m；按标的映射到一个明确的基准 instrument_id，来源字段记录真实提供方。优先复用现有市场配置，不新建行情中心或重复表。基准读路径与执行 instrument_id 分离，所有映射保留真实来源、产品、报价币种及单位。历史回填和实时采集仅对选定基准执行，重复调用按已有分钟键去重；不要求把所有场所的历史同时拉齐。
- 同一历史区间不得自动拼接、平均或静默替换来源。临时断流先按原基准补采，缺数据标 unavailable；长期改源须明确变更配置和基准版本，记录时间、来源及单位差异，相关研究/审批冻结原基准证据并按新源重新验证，不能将不同来源的资金流直接拼成同质序列。保留已有数据，不因简化而删除历史或伪造连续性。
- 交易信号及策略价格基准唯一，但实际执行不是基准价格的虚拟成交。Binance/Hyperliquid 各账户仍按原生 instrument_id 读取必要的当前实际报价、盘口、场所会话、原生精度/合约单位、资金费、费用、余额、持仓、委托和回执；止损/止盈和成交对账须按真实执行场所价格及规则核验。不得用另一场所的 K 线证明本场所实际成交或可交易性。回测采用统一基准，标明成本模型及执行场所；影子成交使用实际可核实的目标场所报价/成交证据，缺失不得假造。不为此重复维护所有场所完整历史 K 线和资金流。
- Nasdaq/Alpaca 真实股票行情不需要；EQ-07 保持 DEFERRED。SEC/发行人新闻及行业事件只按研究实际需求使用，不作为通用交易依赖。原生指数/预言机或跨场所价差仅为可选因子，只有真实可比单位、有效价格和币种归一时才计算；不要求额外完整 K 线或资金流。不依赖价差的策略不能因缺价差而一律阻断；依赖价差的策略仍需真实证据。实际股息特殊资金费、拆分及合约调整仍按原生结算规则处理。
- 历史回填 P0：每标的选定唯一基准源后，按实际可得历史回填闭合 1m、原生资金流及适用指标；原生资金流缺失明确不可用，不从总成交量猜测主动买卖量。原生结算及执行风险数据按目标执行场所实际需求采集。记录起点、缺口、来源、接收时间与覆盖；不把历史回填冒充预注册未来 OOS。
- ChatGPT 负责 EQ-01/02 公共映射兼容、EQ-05/06 单源回填及采集、EQ-08 可选参考价差、EQ-15/16/19 基准信号与执行身份解耦。Codex 负责 EQ-09/13/14 单基准因子、冻结数据集、回放和审批，按 underlying_id 去重研究名单，不按执行场所重复跑相同研究；策略绑定和真实场所成本仍独立。EQ-10/11/12 按原职责消费新契约。Antigravity 负责 EQ-17A/B/C/18 统一 K 线/资金流、真实数据源及独立执行场所展示。上述为用户确认的变更约束，具体接口由所有者实现后发布，已 CODE_DONE 的历史状态不等于新契约已落地。
- 本期只确认开发约束，不授权生产部署、迁移、Worker 启动或真实交易。未增加新的父任务或服务。

### 2.2 V1.5 用户确认：P0 精简整改（覆盖旧授权及重复证据约束）

本项目只服务个人自主交易，不是企业金融 SaaS。第 2 节原有禁止过度防御的约束曾未实际执行：EQ-19 多次交付授权、冻结、hash、证据重验及只读契约，却未接通实际执行。**从 V1.5 起停止增加该类机制，先精简再完成业务闭环。** 本条和仓库根 AGENTS.md 是三方最高优先级工程约束，不降低机器人设计强制标准。与旧 H03/H04、V1.3/V1.4 历史交接或批次冲突时，以本条为准；保留历史记录作为事实，不再把旧冗余设计当待办。

- 账户只使用现有交易模式（SHADOW/LIVE）、启用状态、交易场所、品种配置、真实交易所凭据与风险参数；用户一次明确启用指定账户实盘后，在该配置范围内自主执行，不增加每单人工授权、独立美股授权系统、重复品种授权名单或另一套审批状态机。已有底层交易权限、账户隔离及实盘总开关不得绕过。已有独立授权表或字段先检查所有消费方，能复用即复用，冗余路径收敛，不为删除旧字段新建迁移工程。
- 策略审批模块负责一次完整训练、回测及适用 OOS/正式准入证据核验，结果进入现有对应交易池；交易执行只消费有效准入状态、对应账户/品种/策略和当前资金风控。相关策略、基准、成本或风险政策实际变更导致准入失效时由审批侧重验，不在每次订单中重新跑整套评审/OOS。保留真实研究证据和未到期 OOS 的真实状态；不得把 SHADOW 审批升级为 LIVE 或自动打开实盘。
- EQ-19 执行主路径：决策 -> 统一账户/策略状态及风控 -> 原生价格数量转换 -> 原有订单日志/稳定 client ID -> 现有交易客户端 -> 实际成交/费用对账 -> 持仓及止损止盈。只为 Binance/HL 的真实 API 差异写适配。合并重复的授权、hash、revision、lease、冻结/重构检查；保留实际并发事务、幂等、请求与成交对应、异常结果查询、reduce-only、交易所精度和必要风险边界。加减仓后按实际持仓更新保护单，仅处理本系统拥有的订单，避免无保护空窗；关闭开仓资格不应阻止已授权账户的必要风险退出。取消仅为内部撤单候选列表生成的额外 hash（若实际调用依赖则同时收敛消费方），不建额外恢复状态机。
- EQ-16 只保留一个资金/敞口风险计算入口，真实物理共享抵押品不能重复计数，不用模拟权益或未知余额作为实盘预算。禁止继续增加互相独立的观察接口代替执行闭环。
- 不新增企业级审批/权限服务、重复缓存、重复测试体系或为了规范再写校验框架。每批实际 diff 自查：已有业务复用、删除/合并哪些冗余、打通何条真实业务、必要边界为何保留；在本台账简明记录。不要以测试数量、阻塞状态数量或源码层数作为成果。
- 本次只批准研发方向及源码整改，不授权生产部署、数据库运行变更或实际订单。原 V1.4 并行、单基准、统一部署与真实验收安排仍有效；不要等待所有实盘/OOS 条件才验收影子闭环。

## 3. 共同开发机制（main 单一真源）

### 3.1 三方职责

| 开发者 | 主要职责 | 所有权边界 |
| --- | --- | --- |
| ChatGPT | 市场基础模型、行情采集、交易所适配、账户/订单/影子交易、执行及全局风控 | Python canonical_market、交易/风控模块、行情数据库 DDL、市场与交易 API、共享市场/交易契约 |
| Codex | 因子、基本面、研究、策略、回测、审批、六类专业角色、GBrain 适配 | Python 因子/研究/策略/新闻/记忆相关模块、Professional Task 和研究工具、共享研究契约 |
| Antigravity | 全部前端页面改造、市场切换、市场行情/实验室/交易工作台/智能体大厅 | src/modules/quant、相关前端组件、路由、样式及办公室展示；不自行改造后端业务逻辑 |

ChatGPT 负责共同市场契约的初版及协调，不拥有替其他开发者虚报任务完成的权限。Codex 和 Antigravity 消费已公布的契约；跨职责变更在本文件记录接口需求，由所有者实现或明确交接。共享路由 server/routes/quant.ts 等由具体功能所有者协调修改；禁止覆盖对方未合并的内容。

### 3.2 Git 协作流程

- 开始每一批任务前执行 git fetch origin main，阅读 origin/main:docs/US_EQUITY_TOKEN_DEVELOPMENT_PLAN.md；以最新 main 为基础，检查原迁移台账与相关源码。
- 不强制要求额外长期分支。可用独立 worktree 或短期本地分支避免覆盖同机工作区，最终以小批次提交集成 main；禁止 force push、reset --hard 覆盖他人工作、无关格式化或批量重写台账。
- 领取任务前再次核对远端状态，在台账记录负责人、DOING 和 UTC 时间并提交；同一任务不得多人同时实现。其他 Agent 可读取契约、准备自己独立任务。
- 每完成一个可交付任务，将代码与本文件对应任务状态、实现摘要、文件路径、证据/缺口、更新时间一起提交。领取/阻塞/接口交接等纯协调事件可以单独文档提交。
- push 前再次 fetch，基于最新 main rebase/合并自己的变更，处理冲突时保留所有人的任务更新；若发生非快进或文档 SHA 冲突，重新读取最新文件、合并自己的行后重试，严禁用旧整份文档覆盖新进度。
- 状态记录使用实际提交信息或任务引用；不要求在同一个 commit 内容中写入它自身的 SHA（自引用不可行）。必要时在下一次合法更新引用上一笔 SHA。
- 仅修改自己负责的任务行及追加交接/进度记录；总表统计随最新任务状态计算，避免各 Agent 并发修改手工计数器。发现不一致优先相信实际源码与提交，不虚报。
- 这里的“实时更新”指每次任务状态变化即时提交到 GitHub，其他 Agent 每批执行前读取；不建立额外协调服务、轮询守护进程或自动部署。各 Agent 必须实际启动并读取计划才能合作，文档本身不会启动外部 CLI。

### 3.3 状态定义

TODO：未领取；DOING：正在实现；BLOCKED：真实依赖或权限阻塞（明确原因、下一步、相关负责人）；CODE_DONE：完整源码/API/对应本任务范围已实现并静态核对；VERIFIED：最小真实验收通过；DEFERRED：经用户确认延期。不得用计划代替 CODE_DONE，不为无必要的边界证明长期挂 DOING。

## 4. 已读取源码与首要改造点

| 当前路径 | 当前事实及改造方向 |
| --- | --- |
| shared/quant-market.ts | QuantSource 仅 hyperliquid/binance，行情以 source/symbol 标识；增加市场、产品和唯一 instrument_id，保留现有调用兼容 |
| shared/quant-trading.ts | 交易持仓/订单/账户的来源类型与 QuantSource 耦合；扩展实际市场、品种与账户维度 |
| engines/alpha-x/backend/services/canonical_market/source.py | primary_market_source 是全局配置，SOURCES 仅两个交易所；保留 Crypto 原配置，新增市场级数据源与标的目录 |
| engines/alpha-x/backend/services/canonical_market/ | 复用采集、缓存、聚合、存储、资金流模块；检查 source/symbol 键与时间范围 |
| engines/alpha-x/backend/database/clickhouse_schema.sql | 复用 ClickHouse 实例；新市场行情独立逻辑库，避免旧数据重写 |
| engines/alpha-x/backend/services/trading_plans/account_market_profile.py | 已有账户及角色市场证据配置；按实际产品可用数据点扩展，不强制现货拥有衍生品指标 |
| engines/alpha-x/backend/services/trading_engines/、trading_plans/、trading_risk_engine.py | 复用订单执行、保护、影子持仓、风险观察及账户核算，扩展产品与市场语义 |
| server/quant-role-context.ts、server/professional-task.ts、server/drivers/agents-quant-*.ts | 复用专业角色、任务和工具；引入 market_type/account/instrument 上下文，避免交叉消费策略 |
| src/modules/quant/QuantPage.tsx、query.ts、location.ts 及现有各 Workspace | 统一市场切换及请求缓存隔离，复用页面而非复制一套 |
| docs/design/AGENT_ROBOT_INTERACTION_STANDARD.md、docs/design/virtual-office/OPENMAUSBOT_VIRTUAL_OFFICE_PROTOTYPE_DESIGN.md | 前端与机器人视觉强制沿用既有设计，不另起风格 |

以上为部分真实源码核对，不是完整依赖扫描。各任务负责人在开工时补充其范围内实际文件及接口契约。

## 5. 架构与公共契约（EQ-01 优先冻结）

```text
OpenMausBot
  ├─ CRYPTO：现有行情、研究、策略、账户、六类专业 Agent
  └─ US_EQUITY：美股代币行情、研究、策略、账户、六类专业 Agent
      ↓
  共用专业引擎 / Professional Task / GBrain / 全局风险监控
      ↓
  单基准行情（每标的一源） / Binance、Hyperliquid 执行适配
      ↓
  共用 PostgreSQL / ClickHouse / Redis
```

基础契约建议（实际落地以 EQ-01 提交后公布的版本为准）：

| 字段 | 语义 |
| --- | --- |
| market_type | CRYPTO / US_EQUITY；交易市场，不等同交易所 |
| venue | 实际交易/数据场所，沿用既有小写 source 语义或明确映射；行情源与执行能力分开 |
| instrument_type | SPOT / TOKENIZED_EQUITY / PERPETUAL / EQUITY_REFERENCE（历史兼容；本期不依赖外部真实股票行情） |
| instrument_id | 稳定唯一品种标识，覆盖市场、场所、产品及原生标识；HIP-3 DEX 命名空间纳入唯一性 |
| venue_symbol / underlying_id | 原生交易代码 / 底层资产唯一标识；同名品种不得串数据 |
| 基准映射（待 H02 冻结实现） | market_type + underlying_id 对应唯一选定的基准 instrument_id；与执行 instrument_id 分离，不因交易所切换而切换研究行情 |
| quote_currency / contract_multiplier | 报价币种、合约乘数 |
| token_ratio / effective_at | 代币对应股数及生效时间（适用时） |
| observed_at / received_at | 事件时间及采集时间，UTC；明确数据延迟与来源 |
| account_id / strategy_version | 交易账户与策略版本；所有交易、研究、审批及持仓按市场隔离 |

现有默认调用保持 CRYPTO；新增请求显式传递市场与品种，拒绝跨市场账户/策略绑定。不得将未知产品归为 Crypto 或默默落入其他账户。非适用指标用 null/明确不适用，不制造 0。行情、持仓、查询缓存、回测数据及 GBrain 记录均携带必要市场标识。由 ChatGPT 发布公共字段、查询参数、响应结构与迁移说明；Codex 发布研究端点及任务回执；Antigravity 按真实契约接入。新增字段与路由尽量兼容既有客户端。

## 6. 市场数据接入与资产池

优先只读验证：
- Binance：通过实际产品目录确认 bStocks 或其他可用股票代币、产品条款、现货/衍生品接口、精度、报价与权限。禁止假定普通 Spot API 能覆盖全部代币；不绕过地区或产品准入。
- Hyperliquid：通过官方 Info API 及实际返回发现 HIP-3 DEX/资产，核对 perpDexs、metaAndAssetCtxs、candleSnapshot、l2Book、fundingHistory 等适用接口。按原生 dex/name/asset ID 解析，不使用普通永续资产编号假设；如可用现货股票代币则单独注册现货。
- 真实股票行情：本期不采集为基准；已有 Alpaca 适配保留但延期。SEC/公司公告等非价格数据仅按策略需求接入，不阻塞纯交易所行情研究。
- 先确定每标的唯一基准源，再采集该源的 K 线和资金流；其他执行场所只采集执行及风险必需数据。采集接口先验数据，后开交易，不增加抽象插件平台。
- 24 个初始研究候选：QQQ、SPY、IWM、DIA、SMH；NVDA、AAPL、MSFT、GOOGL、AMZN、META、TSLA；AMD、MU、AVGO、TSM、ASML、INTC、ARM、PLTR；COIN、MSTR、HOOD、MARA。它们是底层资产候选，不是全部已上市股票代币，也不是投资推荐。最终可交易池由实际品种目录、价差、成交额、深度、产品权限筛选。
- 使用实际 Binance / Hyperliquid 产品会话及场所公告，保留 UTC、纽约时区和 DST 支持；不以 Nasdaq 23/5 启用日期作为采集或交易门槛。

## 7. 交易日历、数据模型与价差

- UTC 存储，America/New_York 计算美国交易日及 DST。以可配置交易时段区分 OVERNIGHT / PRE_MARKET / REGULAR / POST_MARKET / MAINTENANCE / WEEKEND / HOLIDAY / HALTED；底层市场、代币场所、合约分别保存状态，包含临时停牌和提前收盘。
- 原生产品休市、必要报价陈旧、必要汇率或单位换算缺失时，阻断对应不可执行信号。外部股票基准缺失不阻断不需要该基准的策略。允许陈旧价格观察，不虚构 K 线；实际未成交分钟与缺数据明确区分。
- 新增 ClickHouse 逻辑库 equity_market，沿用现有结构/连接机制，先落 market_klines_1m、market_flow_1m、market_orderbook_1m、market_asset_metrics、market_basis_1m，按需增加逐笔/财报/公司行为/新闻数据，避免一次性无业务建表。K 线与资金流仅为选定基准 instrument_id 落库，执行相关数据仍按原生产品 instrument_id 区分。原 Crypto 数据库不重写。
- PostgreSQL 扩展现有业务表：市场与品种目录、交易日历/状态、账户/策略/研究/智能体绑定、市场配置及必要公司行为历史；优先增量迁移，不复制完整业务库。Redis 缓存键包含市场及品种，沿用既有 TTL/缓存结构。
- 原生参考价差：同产品有效成交价/标记价与其原生指数或预言机价比较；跨场所或现货-永续价差仅在同底层身份、真实单位和报价币种归一、同步价格及适用会话均满足时计算。保留参考类型与来源，不将场所指数冒充证券价格；不得假定永续可赎回。股息、拆分、合约调整与资金费按交易所实际经济规则处理。
- 回测使用唯一基准的历史序列与当时可见信息，注明执行场所会话及成本模型；避免前视、幸存者偏差及将基准成交冒充实际执行场所成交。

## 8. 专业 Agent、研究与 GBrain

- 沿用已有 chief 统一协调角色；每个市场配置 news、research、approval、analysis、decision、reflection 六类独立角色实例。原则上合计 13 个角色实例（以现有 chief 实际绑定为准），不复制角色代码或运行时。
- 新闻：SEC 10-K/10-Q/8-K、公司公告、财报、行业及宏观事件；保存原始发布/可获得时间、来源与影响标的。新闻因子区分事实与推测。
- 研究：复用技术/资金流/微观结构因子；新增期现基差、时段、跳空、行业联动、指数 beta、基本面、财报事件、宏观因子；以实际数据可用性决定启用。
- 研究课题：ES01 基差回归、ES02 夜盘趋势、ES03 开盘区间突破、ES04 财报事件、ES05 行业轮动、ES06 指数配对、ES07 Crypto 关联股、ES08 横截面多因子、ES09 资金费率、ES10 波动率状态切换。仅研究假设，不预设有效性，不保证可对冲或套利。
- 复用现有 IC、因子驱动、AI Python 实验、候选比较、策略版本、正式回放和审批；按真实证据划分训练/独立 OOS/影子成交。实际场所会话缺乏充分历史样本时如实标记，不伪造证据。
- 回测纳入成交价差、手续费、滑点、融资/资金费、交易会话、公司行为、流动性、不同产品乘数；只做确有必要的成本与事件逻辑。
- GBrain 使用已上线接口与现有适配；保留完整原始记忆，按市场/角色/账户/品种元数据区分，示例 quant/crypto/research、quant/equity/research、quant/global/macro。共享宏观知识，不共享未经许可的策略/交易经验为另一市场证据。以实际 GBrain 检索接口支持的过滤和命名空间方式为准，不重建记忆平台。
- 决策只能消费所属市场已经批准的策略和有效统一基准行情；执行场所另行核验实际报价、会话、成本及资金；生成意图不等于下单授权。审批、影子、实盘状态沿用现有契约。

## 9. 执行、资产与风险

- 股票代币现货、股票永续按真实产品能力适配（精度、费用、允许方向、可用资金、资金费、订单类型、原生资产标识）；不将现货当永续交易。
- 加密与美股独立账户、策略、权益、持仓、风险预算；如底层交易所实际共用钱包/保证金，则明确共享抵押品风险，逻辑账本不冒充物理资金隔离。全局聚合按同一计价货币去重，防止重复统计余额。
- 沿用现有账户交易设置、策略准入、订单意图、幂等、成交对账、保护单、退出、风险控制机制；V1.5 不增加独立执行授权或重复证据层。人工通过系统执行的订单和智能体订单同样检查；交易所外部人工订单只读监控/告警，不宣称系统能强制拦截。
- 基于最新有效行情监测市场休市、停牌、财报、价格锚定、预言机陈旧、发行方/赎回异常、稳定币偏离、流动性和相关性；按实际必要性设置独立风控规则，不引入企业风控中台。
- 不把科技股视作必然对冲加密风险，不默认增加杠杆、不设定用户资金分配比例。影子先行，实盘单独授权；规划提交不执行交易。

## 10. 前端（Antigravity）

- QuantPage 增加持久化 CRYPTO / US_EQUITY 市场切换器；同一导航、工作台和页面组件，URL/查询键/筛选条件按市场隔离，切换不串账户、订单、因子或策略。
- 市场总览与行情：每标的一份 K 线/资金流，显示基准来源；执行场所切换不改变基准图表，原生报价/标记价/资金费/实际会话与执行风险单独展示；缺失显示 unavailable，不造图表数据。
- 因子实验室、策略实验室、研究历史、Python 实验、审批：复用现有 FactorWorkspace、StrategyWorkspace、PythonLaboratory 等，展示市场专用因子与策略证据，过滤所属市场。
- 交易中心、账户与风险：复用 TradingWorkspaces，清晰区分现货/合约、独立账户、影子/实盘、可用资金、订单/持仓和风险；默认关闭实盘；不能把观察状态显示为已授权。
- 智能体及 3D 大厅：现有机器人视觉规范、球体、短手短腿、细状态环、中央职责 Logo，六个角色各自使用角色身份色。每个机器人仅一块悬浮透明曲面屏、站在屏幕前工作；墙壁使用连续环绕式透明巨幕。遵循已有虚拟办公室方案，避免前端重写。没有真实状态时显示待接入，不增加假任务。
- 不建 Commodities / Prediction 菜单或占位页。遵循现有简洁 UI、16:10 布局，避免重复横线、复杂术语与无关设计重构。

## 11. 共同任务台账（唯一状态真源）

负责人固定：ChatGPT、Codex、Antigravity。优先级 P0/P1/P2 表示本扩展的开发阶段，不更改原迁移 P0。当前状态以下表为准；V1.4 已进入三方并行集中收尾阶段。

| ID | 优先级 | 负责人 | 任务/源码交付及完成条件 | 依赖 | 状态 | 更新 UTC / 证据或阻塞 |
| --- | --- | --- | --- | --- | --- | --- |
| EQ-01 | P0 | ChatGPT | 多市场模型、公共类型/API 兼容、账户市场标识；冻结契约并记录共享文件变更 | 无 | CODE_DONE | 2026-12-05 06:41 UTC；公共市场/品种类型、账户市场列及过滤、品种目录 API、PG 增量 DDL 已提交；未运行迁移/测试/部署。 |
| EQ-02 | P0 | ChatGPT | 真实品种目录、平台能力/权限只读核对、HIP-3 DEX 标识及研究池筛选 | EQ-01 | CODE_DONE | 2026-12-05 06:57 UTC；目录与筛选源码已实现（5c2b3cb）；Binance 23 个股票永续、Hyperliquid xyz 19 个已核实底层产品；现货权限、其他 DEX 发行规格与实际流动性样本待补。EQ-05/06 可使用已核实的永续子集继续源码开发。  2026-12-05 21:35 UTC；第一批集中源码整改：已核对 xyz:NVDA 原生 meta/candleSnapshot/recentTrades 公共响应 HTTP 200，采集样本补实际新鲜度标记，原有目录及单基准绑定复用。现货/其他 DEX 独立缺口不阻塞已核实永续；研究池阈值消费与真实样本验收仍待。  2026-12-05 21:45 UTC；第一批集中收口（已支持产品及数据能力范围）：现有目录 API 接入真实行情流动性筛选、单基准去重研究池和 research_eligible；默认原生报价币成交额≥100万、价差≤30bps、五档双边最小名义深度≥5000，环境变量可配置。核实 Binance META/NVDA/GOOGL/MSTR/AMZN/COIN/PLTR 七个原生单位规格，其他乘数保持未知；HL 19 个 xyz 已核实。未授权现货及其他未核实产品不在本期已支持子集内，实际账户权限与行情覆盖归 EQ-20A，源码不虚报这些产品可执行。 |
| EQ-03 | P0 | ChatGPT | 原生交易产品会话、DST/休市/停牌及历史可见性 | EQ-01 | CODE_DONE | 2026-12-05 14:39 UTC；V1.3 重新收口原生会话，Binance 官方 tradingSchedule 公共 HTTP 200，每轮共享请求、分钟标签仅按已知明确完整区间；HL 真实历史会话/停牌证据仍待，不依赖 EQ-07。  2026-12-05 21:35 UTC；第一批集中源码整改：保持 Binance 官方会话及历史可见性接入。未取得 HL 权威历史交易状态区间，不以有成交或底层股票日历推断整个分钟/当前交易会话。  2026-12-05 21:45 UTC；第一批集中收口（已支持产品及数据能力范围）：修正 Binance tradingSchedule 是底层定价会话而非永续休市，底层 NO_TRADING 映射为 CONTINUOUS；HL 读取 trade.xyz 官方规格/FAQ，当前发布的连续交易计划导入既有会话表，19 品种隔离导入通过。CONTINUOUS 与 REGULAR 区分，明确停牌/维护记录优先；不伪造过去区间或把计划当作实时停牌证据。官方未提供的历史停牌事件保留 unavailable；部署时应用现有 DDL，再验收。 |
| EQ-04 | P0 | ChatGPT | ClickHouse 新市场数据表、现有 PG 增量迁移、Redis 键隔离；保留旧行情 | EQ-01 | CODE_DONE | 2026-12-05 06:49 UTC；独立 ClickHouse 五表、PG 品种/会话/兑换比例历史及市场配置键、Redis 市场和品种键。未执行任何 SQL。 |
| EQ-05 | P0 | ChatGPT | Binance 单基准历史 K 线及资金流、必要执行行情/结算 | EQ-02,04；按标的唯一基准映射 | CODE_DONE | 2026-12-05 14:39 UTC；新增基准品种历史标记价/指数价闭合分钟、最近可得 5m OI 原生点回填，复用 market_asset_metrics，三类公共接口 HTTP 200；历史指标异常记录 partial 不阻断 K 线。真实落库、全部覆盖仍待。  2026-12-05 21:35 UTC；第一批集中源码整改：已核实 Binance 永续范围的唯一基准闭合 K 线、taker 资金流、历史 mark/index/OI、原生 funding 回填及实时采集源码已接通；历史基差复用同一回填。真实落库、历史覆盖和可选场所验收统一转 EQ-20A，不代表运行验证。  2026-12-05 21:45 UTC；第一批集中收口（已支持产品及数据能力范围）：确认上一提交已核实范围 CODE_DONE；继续沿用单基准闭合 K 线、原生 taker 流、mark/index/OI/funding 回填及现有采集，修正连续交易时段后真实落库及覆盖留 EQ-20A。 |
| EQ-06 | P0 | ChatGPT | Hyperliquid HIP-3/现货候选基准及实际执行风险数据 | EQ-02,04；仅被选为基准的标的回填 K 线/资金流 | CODE_DONE | 2026-12-05 14:05 UTC；仅基准品种常规 K 线/资金流采集；非基准影子活跃计划按需读取原生单分钟执行证据不落第二份行情。原生资金费随基准回填窗口读取；HL 历史主动买卖量、真实结算标记价格与执行会话完整性待补。  2026-12-05 21:35 UTC；第一批集中源码整改：HL 唯一基准闭合 K 线接入 recentTrades 同源买卖资金流；仅在去重成交数及成交量与闭合 K 线完全一致时写入现有 market_flow_1m。公开样本 recentTrades 仅 10 笔，历史/高成交量分钟流仍不可用；原生资金费结算价格和会话仍待。  2026-12-05 21:45 UTC；第一批集中收口（已支持产品及数据能力范围）：复用已有 Hyperliquid WebSocket 连接、重连和 Worker，仅订阅锁定 HL 基准的成交；现有 Redis 短期分钟成交缓存与 recentTrades 合并去重，和原生闭合 K 线成交数/成交量一致才入原资金流表。无额外历史 K 线、无独立进程。公开接口不提供的历史逐笔/资金费结算标记价保持 unavailable，不编造；真实流、采集与落库交 EQ-20A。 |
| EQ-07 | P0 | ChatGPT | 外部真实股票行情（已有适配保留，本期不需要） | 无；不再作为其他任务前置 | DEFERRED | 2026-12-05 13:28 UTC；用户明确仅采用 Binance/Hyperliquid 原生交易产品价格，不要求 Nasdaq/Alpaca 参考行情。历史适配保留，不继续开发或启用。 |
| EQ-08 | P0 | ChatGPT | 单基准映射、可选原生/跨场所价差、真实单位与报价币种 | EQ-01,02,05/06；价差按策略需要 | CODE_DONE | 2026-12-05 14:39 UTC；新增 NATIVE_MARK_ORACLE / CROSS_VENUE_MARK 原生可选价差生产，统一基准不增加交易 K 线副本；本品种 mark/oracle 无需证券价，跨场所必须核实单位/FX/会话。历史价差、Codex 因子消费更新、真实落库仍待。  2026-12-05 21:35 UTC；第一批集中源码整改：Binance 原生历史 mark/oracle 基差在真实已知会话区间生成，保留实际接收时间，不覆盖已有基差记录；实时可选原生及跨场所基差保留。历史跨场所数据及未确认会话仍待，缺失不得伪造；不依赖基差策略不受阻。  2026-12-05 21:45 UTC；第一批集中收口（已支持产品及数据能力范围）：原有单基准、已确认时段的 Binance 历史原生基差、分 underlying 同组采样的实时原生及跨场所 mark 基差、真实 FX/单位约束全部接线。没有真实历史跨场所同步标记价/FX 的区间不合成，未知乘数不参与跨场所比较；非基差策略不受阻，覆盖验收转 EQ-20A。 |
| EQ-09 | P1 | Codex | 美股因子依赖、技术/微观/基差/时段因子及有效证据 | EQ-01,03,05/06；价差因子另依赖 EQ-08 | CODE_DONE | 2026-12-05 14:42 UTC，因子、资金流、课题及截面名单使用版本化单基准。BASIS_PCT 接通 H02 第三批的原生标记价/预言机及显式跨场所标记价，按参考品种和类型逐条核对。真实历史因子覆盖待运行验收。 |
| EQ-10 | P1 | Codex | 基本面、SEC 公告、财报、公司行为、宏观/新闻事件点时采集 | 可选专项；本期不阻塞核心链路 | DEFERRED | 2026-12-05 17:21 UTC；V1.4 用户确认将发行人基本面/SEC/财报/行业事件作为延期可选专项，已有源码与旧 HTTP 403/401 证据保留（见历史进度），不阻塞技术因子、回放、影子及 EQ-20B；交易所实际结算和经济事件仍按策略需求核实。 上次记录：2026-12-05 13:10 UTC，从 local-server 复测 NVDA、AMD、AVGO 的 SEC submissions 及 NVDA companyfacts 均为 HTTP 403，Alpaca 分钟线及公司行为匿名请求均为 HTTP 401。运行环境缺 SEC 请求标识与 CIK 映射、Alpaca 只读凭据和 SEC/公司行为四张表。此前 NVDA 成功样本的写入核对已登记。 |
| EQ-11 | P1 | Codex | 六类美股专业角色实例、chief 协调、工具及任务上下文 | EQ-01 | CODE_DONE | 2026-12-05 06:57 UTC；六类角色按市场独立绑定，Chief 按市场发现 Bot，专业请求/回执携带账户与品种。4 项专业任务契约测试通过，真实角色实例配置与模型回执待验收。 |
| EQ-12 | P1 | Codex | GBrain 市场/角色/账户记忆隔离及共享宏观知识 | EQ-01,11 | CODE_DONE | 2026-12-05 15:30 UTC，对齐 H04 第四批资金费复核。复盘写入、记忆入队、投递和召回校验当前账本及证据哈希，资金费证据失效后取消待投递并过滤过时复盘。稳定证据可继续使用，真实联调留待 EQ-20B。 |
| EQ-13 | P1 | Codex | 因子/AI Python 研究、候选策略、审批版本及 ES01–ES10 研究任务配置 | EQ-09,11,12；事件/行业课题按需 EQ-10 | CODE_DONE | 2026-12-05 18:58 UTC，V1.5 复用审批队列、策略池和事件事务，正式通过写入 LIVE_ELIGIBLE 并入对应课题席位。 2026-12-05 13:57 UTC，研究快照、AI Python 数据集、验证报告与审批冻结 H02 基准身份及版本。相同账户、相同基准与课题输入在不同执行品种间防止重复启动模型。已提交策略仍按执行品种单独回放及审批。 |
| EQ-14 | P1 | Codex | 多市场回测、交易会话、产品成本、公司行为及真实 OOS 证据 | 已冻结 H02/H03 可立即收尾源码；真实回放依赖相应 EQ-03/05/06/09，价差及事件按策略适用 | CODE_DONE | 2026-12-05 22:27 UTC，V1.5 已支持产品的回测源码完成。DSL 与 Python 共用单基准、原生会话和资金流因子、点时 FX、盘口价差、原生资金费及组合回放权益。新回放按下一分钟模拟成交价和当时权益计算仓位。实际历史覆盖、到期 OOS 和延期发行人专项分别验收。 |
| EQ-15 | P1 | ChatGPT | 美股影子交易，订单/成交/持仓/资金费及权益记账 | EQ-01,05/06,14,16；仅价差依赖策略要求 EQ-08 | CODE_DONE | 2026-12-05 14:48 UTC；已交付未平仓已处理区间资金费独立刷新、已平仓 COMPLETE 定期轮转重验、永续标记价估值与统一截止时点 verified_funding_snapshot。资金费修订不覆盖原收据，完整性退回 unavailable；时点权益不作为当前可用资金。41 项专项隔离回归通过。完整实时权益、实际落库/模型/影子闭环仍待。  2026-12-05 22:02 UTC；第二批已支持 Binance 股权永续及已确认可交易单位的代币影子生命周期源码收口：共享现有账本，按最新已完全对账分钟的资金费覆盖和当前原生 mark 计算模拟权益，未实现盈利不增加可用现金、未实现亏损即时扣减，显式 funding_accounting_as_of；当前完整资金费状态仍按确切覆盖判断，独立历史 verified_funding_snapshot 不作为预算。修复加仓重核游标和已平仓资金费轮转复核调度。HL 历史资金费结算价缺失仍不可用，不承诺该场所完整资金费预算；实际运行与数据覆盖交 EQ-20A。 |
| EQ-16 | P1 | Codex | 独立账户资金与市场风控、全局敞口、人工监控边界 | EQ-01,02,03 | DOING | 2026-12-05 18:27 UTC；V1.4 影子开仓/加仓资金预算与仓位比例复用同一风险快照，原生标记价及保护止损使用同一真实 FX，重复品种只估值一次；市场风险展示也使用原生标记价及有效接收时间。52 项 equity 隔离回归通过。此前物理身份及抵押品观察能力保留；完整跨市场物理资金与实盘风险预算、真实运行仍待。  V1.5 P0：复用唯一资金风险入口，不增加观察接口，优先形成完整可执行预算。 2026-12-05 20:32 UTC；V1.5 第四批：统一现有执行及影子策略的可开仓保证金计算，预留只计一次现金且计入总保证金上限；实际 Binance 余额解析复用，HL 账户模式和抵押币种区分，资金观察返回已知可用余额/保证金小计及抵押品原币种可用额。57 项隔离回归通过。完整物理账户全局 USD 估值、跨市场全部持仓风险和美股执行接线尚未完成。 2026-12-05 21:14 UTC；V1.5 补齐 Hyperliquid Standard xyz 独立 DEX 原生抵押资金读取及实际 USDC/USD FX 风险换算，区别共享抵押模式；60项隔离回归通过。完整跨市场物理预算及实际开仓调用仍待。  2026-12-05 22:02 UTC；第二批统一已核实 Hyperliquid Standard DEX 原生 USDC 资金、保证金、可提余额的实际 USD FX 估值，按已去重物理身份及 DEX 汇总；不把 Unified/Portfolio 共享余额加到各 DEX，不将 PAPI 或 DEX 小计冒充全资产总额。现有影子资金计算消费最新已对账的闭合分钟及实时亏损扣减。完整跨市场物理资金可执行预算、其他抵押品/订单风险仍未接通。  2026-12-05 22:19 UTC；Unified 模式按官方抵押币种分组，合并各 DEX cross maintenance margin 与 isolated margin 后除以共享 spot total 扣 isolated margin 的余额，输出原账户风险报告；USDC/USDT 共享余额按实际 FX 仅估值一次，Portfolio 共享币种小计不冒充净权益。仍缺全物理资产/债务、跨市场订单风险的完整预算及实盘开仓接线，不标记 CODE_DONE。  2026-12-05 22:37 UTC；职责收敛：实盘账户权益/保证金/未实现盈亏/入场价直接读取交易所，现有资金报告保留原币种，不以历史 FX 阻塞原币展示。跨市场只做资产/抵押品去重、单位转换及风险汇总；完整物理预算与开仓风控仍未完成。  2026-12-05 23:01 UTC；最终收尾：现有物理资金报告复用 Crypto 原 available_symbols 目录，严格按场所原生标识区分 Crypto/US Equity，直接使用交易所 notional/positionValue（缺字段时才使用已核实单位的价格×数量），现有报告新增 by_market 已知持仓及非减仓限价订单敞口；未确认不填零。统一完整物理预算及实盘开仓风险接线仍未完成。  2026-12-06 06:56 UTC；转交 Codex 集中收敛只读资金和风险汇总源码。 2026-12-06 07:45 UTC，资金只读汇总增加各市场分币种未实现盈亏，沿用物理账户和共享抵押品去重，复用同次观察的报价币种转换。影子账户接口 HTTP 200，当前无已绑定实盘身份，真实跨市场资金和全量风险仍待验收。 |
| EQ-17A | P1 | Antigravity | 统一市场切换、路由/查询键隔离、市场总览与行情页面 | EQ-01 契约；EQ-05/06/08 API 对接 | CODE_DONE | 2026-12-05 18:04 UTC；已完整接入 H02 V1.3 第一至三批（`QuantEquityBaseline`、`baseline_*`、`flows`、`equity-backfill` `days=0..365` 与 `basis.reference_kind`/`reference_price`/`reference_quote_currency`）：`QuantPage.tsx` 与 `MarketChart.tsx`（`EquityCandlesChart` 接入真实 `flows.cvd_delta` 副图，缺流向不绘制不补零）按 `underlying_id` 展示锁定单基准 1m K 线与同源资金流（切换执行场所不变），执行场所面板按原生或跨场所价差展示并过滤 `LEGACY_STOCK`；已清理旧 `US_EQUITY_WORKSPACE_DEPENDENCY` 冗余键。静态核对全绿；运行验收留待 EQ-20C。 |
| EQ-17B | P1 | Antigravity | 因子/研究/策略/审批/Python 实验页面接入真实美股接口 | EQ-17A,09,13,14 | CODE_DONE | 2026-12-05 18:30 UTC；`UsEquityResearchWorkspaces.tsx` 已全量对齐 H03 V1.3 与 **V1.4 正式准入契约**（`885b2c2b1`/`e2436170b`）：单基准去重冻结名单（含 `version`/旧名单重建提示）、同底层跨场所永续 `BASIS_PCT` 参考与不同底层对比基准、ES06/ES07/ES09 研究任务可选参考、真实数组因子 `series`、`research-topics` 基准、审批就绪 `frozen_baseline`/`quote_conversion`、`live_admission` 状态展示及独立正式评审提交（`POST /api/quant/strategy/review` 显式携带 64 位 `live_evidence_hash`，严格独立于 `PASS_SHADOW` 且 `orders_authorized=false`），UUID 输入防 400 轮询，EQ-10 标注 V1.4 DEFERRED。真实 `pnpm typecheck`/`oxlint`/`vite build` 全部通过；真实联调留待 EQ-20C 阶段 C。 |
| EQ-17C | P1 | Antigravity | 交易、账户、风控页面及市场状态，影子/实盘区分 | EQ-17A,15,16 | CODE_DONE | 2026-12-05 15:27 UTC；`UsEquityTradingWorkspaces.tsx` 已完整对齐 H04 V1.3 第四批：`equity-portfolio` 新增 `verified_funding_snapshot`（明确标注为资金费截止时点历史估值≠实时可用资金）与 `funding_pending` 待补缺口明细；`market-capital` 新增 `observed_physical_capital`（PAPI 抵押调整权益小计、`available_usd=null`）、`observed_equity_exposure.by_underlying` 跨物理账户按底层归集表（持仓与普通限价委托严格分列）及物理身份 `verified_account_ids`/`balance_equity_semantics`/`actual_equity`/`maint_margin` 与去重 `collateral.buckets`（不跨桶加总、不将 `total-hold` 冒充可用余额）；`exchanges` 展示 `item.baseline`，现货/代币切换强制锁定 `leverage=1`。实盘默认关闭；静态核对全绿；运行验收留待 EQ-20C。 |
| EQ-18 | P2 | Antigravity | 智能体团队与 3D 大厅市场切换；遵循现有机器人与透明屏规范 | EQ-17A,11 | CODE_DONE | 2026-12-05 18:04 UTC；`QuantAgentHall.tsx` 完善双市场真实状态联动：`US_EQUITY` 接入 H07 `professional-roles`、`market-risk`、`instruments`（巨幕展示真实锁定单基准数/品种数）及 `role-settings`；`CRYPTO` 改用原 `/api/quant/market/catalog` 展示真实标的与数据源并区分巨幕状态标识；机器人顶部细状态环与异常任务风险/共享抵押品真实联动（`#71717A` 未绑定 / `#EF4444` 异常 / `#FBBF24` 审批风险 / 身份色正常），6 类颜色与职责 Logo 与 `AgentRobotAvatar.tsx` 逐字一致，严守球体短手短腿、单块悬浮透明曲面屏与环绕透明巨幕规范，无假任务。静态核对全绿；运行验收留待 EQ-20C。 |
| EQ-19 | P0 | Codex | 原生实盘执行、现有账户配置/策略准入、订单与持仓保护业务；不实际启用实盘 | 源码：EQ-01、已核实产品；运行：EQ-15/16、有效行情、真实权限及用户另行授权 | DOING | 2026-12-05 19:01 UTC；V1.5 已复用现有日志事务 df66bb3ce、消除订单重构与重复授权快照；同步 Codex 5f66ff3fc 审批事务收敛。美股独立 instrument_ids 授权名单和重复 mandate hash 核验已删除，使用现有账户场所与批准策略；保护单撤销候选 hash 已删除。17 项现有执行专项测试通过；实际美股执行入口、共享资金预算、实盘账户现有配置接线仍未完成。未启用实盘。  2026-12-05 20:05 UTC；V1.5 第二批：现有 Binance/HL adapter 支持原生股票永续，复用已持久化 IOC 参数、实际客户端 submit、成交确认与保护更新；HL SDK 配置原生 DEX，Binance 先确认新保护再撤旧保护，部分减仓更新剩余保护。54 项隔离回归通过。资金预算、账户启用及 execute_intent/Worker 接线尚未完成，未执行真实账户订单。 2026-12-05 20:12 UTC；V1.5 第三批：复用现有 connection-link/verify-identity/live-mandate/emergency-stop，支持美股账户连接绑定、物理身份验证、账户配置保存和停用，不要求额外品种授权名单。56项隔离回归通过。实盘启用、完整物理风险与 execute_intent/调度仍未接通。 2026-12-05 21:02 UTC；V1.5 第五批：美股已拥有仓位 REDUCE/CLOSE 接入原 execute_intent、原日志及客户端；原对账 Worker 按真实市场分流，复用持仓保护恢复、空仓保护清理、到期退出；59 项隔离回归通过。新增风险 OPEN/ADD、完整物理资金预算、实盘启用与完整实际结算仍未完成。 2026-12-05 21:14 UTC；尝试 OPEN/ADD 接线，新增执行验证未能通过工具调用，未验证的执行改动已撤回，保留 bee301e1b 退出路径及原实盘启用限制；本次仅资金核算源码交付。  2026-12-05 22:02 UTC；第二批完成 Binance 已平仓原生实际收入、收费、资金费覆盖的 USD 净盈亏核算；复用已有成交回执及窗口和资金费覆盖函数，缺资金费/FX 或边界冲突不确认；接入现有 journal/恢复链与已实现净损益记账，复用原资本亏损状态处理。当前 HL 实际完整结算、原生 OPEN/ADD、自动实盘调度及完整跨市场预算仍待；原入口禁用和账户启用边界保持不变，未提交真实订单。  2026-12-05 22:19 UTC；复用原订单家族与恢复链，增加已核实 XYZ USDC 抵押品种的 userFillsByTime / userFunding 实际回执及原币种资金费小计；匹配订单/成交身份、数量、价格、费币和已报 closedPnl；不将未核实 closedPnl 口径、资金费历史覆盖解释为完整 USD 净盈亏。原 OPEN/ADD 禁用与账户启用限制不变，尚未完成自动实盘执行接线，不标记 CODE_DONE。  2026-12-05 22:37 UTC；职责收敛：只读对账直接消费已读取的交易所 realizedPnl/closedPnl、实际 fee，补读 userFunding/PAPI 资金费流水，删除该路径的模拟盈亏重算、公共历史资金费覆盖证明及历史 FX 强制估值，不重复下载成交；原币口径及实际资金费按品种时间窗口展示，不把窗口直接归属单个策略、不重复扣手续费。保留已记录的恢复结算及原有订单/风险控制，真实净盈亏进入亏损计数的恢复路径仍有旧的校验和缺口，OPEN/ADD 与自动实盘调度未改。  2026-12-05 23:01 UTC；最终验收仍保留原实盘启用限制，未执行订单；此前已接通交易所原始现金流只读展示，实际恢复链完整净盈亏与 OPEN/ADD 自动实盘执行剩余缺口仍未完成，不将隔离行情验收作为此项完成依据。  2026-12-06 06:56 UTC；转交 Codex 集中收敛只读原生结算及复盘数据，不改变实盘开仓限制；自动实盘执行缺口保留。 2026-12-06 07:45 UTC，原生回执投影直接保留交易所已实现盈亏、实际费用及费用币种，移除用模拟持仓内核重算原生价差盈亏。只读资金费沿用交易所回执，订单归属、保护和实盘开关保留。缺实际实盘回执，自动 OPEN/ADD、调度及尾部结算未验收。 |
| EQ-20A | P2 | ChatGPT | 后端采集/影子/风控最小端到端验收，Crypto 核心回归 | 源码准备立即；真实验收依赖样例适用 EQ-03/05/06/08/15/16 及运行授权；EQ-19 实盘非前置 | DOING | 2026-12-05 18:04 UTC；阶段 A 已核对 H03/H04 最新契约并回归51项、已有 PG/CH 迁移文件、现有 systemd API/Worker 模板及运行 SHA。当前 API/主服务 active，正式运行仍 eeb8caa，未发现运行中的 quant worker 实例；统一部署及必要历史回填/影子验收等待运行授权。  2026-12-05 23:01 UTC；最终收尾隔离验收：在家庭服务器临时 PG14/CH26.8/Redis 环境执行现有 PG、CH DDL 各两次成功，旧 Crypto 样例记录保留，CH 7 张表；真实 Binance 23、Hyperliquid 19 品种及 23 锁定基准，19 xyz 连续会话，Binance NVDA 导入42会话；真实 USDT/USDC FX、NVDA 基准10条闭合1m K线及10条原生资金流，两个场所盘口和指标各2条、资金费27条及4条基差，两个场所行情/会话 API 均200且共用基准，原生价格各自可用。68项后端隔离回归通过。现网只有1个 SHADOW 账户，PG 三张美股核心表缺失、CH equity_market 缺失，现有 DATABASE_URL 执行 PG DDL 被 ReadOnlySqlTransaction 拒绝，事务未提交；QUANT_COLLECTION_WRITE_DATABASE_URL 缺失，研究及生态派发配置缺失，未执行正式 CH 迁移、未启动 Worker 或升级正式版本。需已授权的可写迁移连接及非实盘运行配置后统一验收；不绕过只读限制。  2026-12-06 04:29 UTC；正式部署阻塞已解除：通过现有 PostgreSQL 中间件管理入口执行 equity_market.sql，保留 API 默认只读连接，现有 CRYPTO/SHADOW 账户不变；ClickHouse equity_market 7 表创建成功。main 18b96a9e2 前端及 Node 服务端正式构建成功（本次 Node 构建堆 6144MB），更新 Python 后端/正式 dist 与 dist-server，保留原 venv、设置、数据。主服务、Quant API、Memory Worker 均 active；独立现有采集写连接配置完成，只授予行情/配置/回填任务必要权限，验证不可写交易执行账本；原 market Worker 按已提交 systemd 模板启动并启用开机启动。正式品种42、锁定基准23、USDT/USDC FX 成功，真实 NVDA 两场所行情 API 均200、同基准10条K线和10条资金流、原生价格可用；Crypto BTC 采集日志成功、Crypto 账户研究课题200，因子目录200。68 项后端回归通过。正式只存在1个 Crypto SHADOW 账户，美股影子账户/真实风控、策略闭环及完整运行验收仍待；未启动实盘/自动交易 Worker，实盘执行开关 false。  2026-12-06 06:56 UTC；ChatGPT 保留总验收和统一部署；美股 SHADOW 账户、研究运行配置及其非实盘联调转交 Codex。 2026-12-06 07:45 UTC，Codex 子项已运行。创建账户 14，沿用 Crypto 影子账户所属用户，初始模拟资金 10,000 USD。独立策略、交易及因子写连接、六个独立美股 Bot、非 root Python、Research Worker 和 GBrain 配置已接通。ChatGPT 负责统一发布与总验收。 |
| EQ-20B | P2 | Codex | 研究/回测/审批/Agent/GBrain 最小业务闭环验收 | 源码准备立即；真实验收依赖相应 EQ-09/11/12/13/14、运行授权及数据；EQ-10 非核心前置 | BLOCKED | 2026-12-06 06:18 UTC，源码 CODE_DONE。正式 NVDA 两场所行情及美股因子目录 HTTP 200，同用 Binance 基准，正式采集数据可计算因子。美股研究路由响应账户范围检查，正式库尚无 US_EQUITY SHADOW 账户、专业角色、策略写入和研究派发。GBrain 只读调用成功，业务入队及实际回放、审批、复盘待运行。回放收数截点修正及真实样本缺口见部署恢复后复查。  2026-12-06 06:56 UTC；Codex 同时负责解除研究配置阻塞，按实际非实盘业务完成验收。 2026-12-06 07:45 UTC，真实 NVDA 因子和 DSL 回放完成，研究结果写入 GBrain，应用召回命中本地业务记录。当前样本无模拟成交且盘口覆盖不足，未达到审批门槛。模型生成的 Python 任务失败，非 root 执行器已使用同一真实行情窗口完成输入覆盖核对。详情见移交后的联合验收记录。 |
| EQ-20C | P2 | Antigravity | 前端一次必要构建、双市场主要页面冒烟、最终交接 | EQ-17A/B/C,18；源码准备立即；真实模块联调按相应 EQ-20A/B 接口及运行授权，不等待全量签核 | DOING | 2026-12-05 23:02 UTC，源码与构建验收 CODE_DONE。按第 12.00 节同步 `3a6b3d1fc`/`05bea209b`/`f64bfd92c` 完成最终前端适配与清理：（1）`UsEquityTradingWorkspaces.tsx` 消费交易所原币种实盘持仓（`entry_price`/`venue_reported_unrealized_pnl`/`pnl_currency`/`venue_reported_margin`/`gross_notional_usd`）、`spot_balances` 与结构化余额，不要求历史结算证明；（2）`TradingWorkspaces.tsx` 支持原币种 `venue_cashflows`（已实现盈亏/手续费/资金费），清理 `StrategyWorkspace.tsx` `definition_hash` 与 `TradingWorkspaces.tsx` `frozen_rule_hash`；（3）全面清除硬编码状态（`SHADOW ONLY`/`auth=false`/`orders_authorized: false`/`available_usd=unavailable`/`NO MOCK TRADES`/内部任务号）及正式准入前端 64 位哈希硬锁；（4）复核 `location.ts`/`query.ts`/`MessageBoundary` 双市场状态与缓存隔离及 Crypto 原行为不变；（5）`pnpm typecheck`、`oxlint --deny-warnings src/modules/quant/ shared/`、`pnpm i18n:check`、`pnpm check:contrast`、`vitest run src/locales/vocabulary.test.ts`（6/6）、`pnpm build`（`QuantPage-Bju7n59F.js`，28.04s）与 Playwright 双市场生产包渲染冒烟全绿（0 JS 异常、无假 `0`）。客观阻塞同 EQ-20B：主服务器仍为旧版 `eeb8caafa` 且美股接口 404/迁移未执行，待 EQ-20A 统一部署后完成真后端在线联调并签核 `VERIFIED`。  2026-12-06 04:29 UTC；后端交接更新：18b96a9e2 正式部署，主服务、API、Memory Worker、Market Worker 已运行，真实42品种/23基准及NVDA两场所同基准行情 API 200，美股因子目录200、Crypto研究课题200。原旧版404和数据库迁移阻塞解除，可立即进行真实行情/导航/状态/空账户界面联调；完整研究、影子及账户操作仍依赖实际美股影子账户和研究写入配置。尚未实际浏览器签核。  2026-12-06 06:56 UTC；Antigravity 继续真实前端联调，消费 Codex 最新后端契约。 |

说明：原规划 20 个父任务，EQ-17 和 EQ-20 分拆为各自三条明确所有权子任务，实际共 24 个可领取任务（不额外扩张范围）。父任务完成须其全部子项完成。区间依赖如 EQ-05–08 表示范围内各任务。对接依赖未完成时，前端可先完成已冻结契约范围的导航/类型/结构，禁止伪造后端实现。

## 12. 并行批次与交付门槛

| 批次 | ChatGPT | Codex | Antigravity | 共同门槛 |
| --- | --- | --- | --- | --- |
| A 基础 | EQ-01，随后 02/03/04 | 读取实际研究/角色链路，EQ-11/10 可在依赖满足后并行 | 读取现有页面与视觉规范，EQ-17A 按冻结契约先改导航 | 市场契约发布，Crypto 原默认不变 |
| B 采集 | EQ-05/06/08；EQ-16 可并行 | EQ-10/11/12；数据可用后 EQ-09 | EQ-17A 对接真实行情；EQ-18 可按依赖推进 | 品种目录与价格来源明确，行情可用性如实记录 |
| C 研究/影子 | EQ-19 独立源码优先，EQ-15/16 并行收口 | EQ-13/14，审批和角色闭环 | EQ-17B/C、18 | 策略/账户/市场隔离，影子链路源码完成 |
| D 集成 | EQ-20A | EQ-20B | EQ-20C | 经运行授权后最小验证；真实实盘仍关闭 |

### 12.00 最终集中收尾（2026-12-05 UTC，三方统一执行）

以最新 origin/main 为开发基准；本次责任调整基准 0298cfe4e，17 个父任务 CODE_DONE、4 个 DOING、1 个 BLOCKED、2 个 DEFERRED。EQ-14 与 EQ-20B/C 的主要源码已完成，不再重复开发。以下五项为本轮唯一剩余任务；本节覆盖旧的分批收尾和展示要求，保留既有账户风控、真实交易启用限制和已确认业务范围。

| 父任务 | 责任人 | 最终交付 |
|---|---|---|
| EQ-16 | Codex | Binance/Hyperliquid 实际资金、未实现盈亏及保证金直接消费交易所返回；按物理账户与抵押品去重，汇总 Crypto/US Equity 已支持品种的持仓及风险，清楚区分独立/共享账户和已知小计。复用现有资金风险入口，不新建计算引擎；缺失数据不填零，不以非本期支持资产阻塞已支持范围。 |
| EQ-19 | Codex | 收敛现有恢复与结算重复逻辑，实际成交、已实现盈亏、手续费、资金费以场所回执为准，避免重复扣费。实盘账本与影子模拟分离，真实币种原始数据不依赖历史行情/FX 证明。保留已有实盘启用限制、风险规则及订单保护；核对已有接口与剩余执行缺口，仅进行隔离、无真实订单的测试。未实现或未验证的自动 OPEN/ADD 不能宣称完成。 |
| EQ-20A | ChatGPT（总验收）；Codex（账户和研究环境） | Codex 负责美股 SHADOW 测试账户及现有研究写连接、角色映射、Python 运行环境、研究 Worker 的非实盘联调；ChatGPT 负责统一版本部署、服务状态、最终集成验收及发布。不同时修改同一运行配置。 |
| EQ-20B | Codex | 不重做 EQ-14；使用最终部署版本及实际可用数据完成研究→DSL/Python 回放→审批→入池→影子分析/决策→复盘→GBrain 写入/召回。使用现有专业角色、研究和生态派发配置；按实际历史覆盖与 OOS 到期条件验收，不虚构数据或提前通过。只修复本职责范围的实际集成缺陷。 |
| EQ-20C | Antigravity | 不重做已通过的前端设计；消费最终 H04 原币结算、实际资金、已知敞口、缺失态。删除旧的历史证明必填、不可用硬编码和无意义内部字段展示。完成同一 SHA 的真实后端双市场页面冒烟、3D 大厅真实角色/行情/持仓状态及一次必要构建。保留真实启用状态，不新增独立授权中心。 |

共同规则：仅 main，开发前 fetch 最新 main，分工不交叉覆盖；最终验收前对齐同一部署 SHA。EQ-07/10 保持 DEFERRED；不扩展市场、模型、服务、数据库和授权层；不得把模拟或源码通过当作真实运行。部署、数据库迁移、模型/Worker 实际运行应在明确运行范围内进行；不启用实盘、不提交真实订单，也不改变实盘启用限制。对暂不可取得的数据、未到期的 OOS、不可验证的执行缺口实事求是登记，不虚报完成。每方一次集中处理自己所有可执行任务，先交付并行可做部分，不因个别外部缺口等待；统一更新本台账并记录 commit SHA、真实运行结果及剩余客观阻塞。验收失败只修真实缺陷，不扩大开发范围。

**最终责任调整（用户要求集中移交 Codex）**：本节优先于历史任务分工和交接。Codex 一次性处理 EQ-16、EQ-19 的只读资金/结算源码及 EQ-20A 的影子账户/研究环境子项、EQ-20B；ChatGPT 不再并行修改上述源码或配置，只做统一部署、后端集成和最终签核；Antigravity 继续 EQ-20C。实盘自动 OPEN/ADD 与调度缺口如实保留，不属于本轮可执行交付，不通过其他智能体解除或绕过现有实盘限制。

- 资金与结算：实盘以交易所原始权益、可用余额、持仓、已实现/未实现盈亏、手续费和资金费为准；本地仅做同步、必要单位换算、去重及只读风险汇总，完整模拟计算只属于 SHADOW/回测。保留实际资金币种与缺失态，不把部分小计当全账户资金；不增加重复结算证明、额外授权或第二套引擎。
- 运行环境：复用当前唯一 Crypto SHADOW 账户所属用户与 10,000 USD 模拟初始资金创建独立美股 SHADOW 测试账户；不绑定实盘凭据、不启用自动交易。使用已有应用写入口和现有 PG/CH/Redis/GBrain，保留读连接只读；配置所需研究/因子/影子业务写权限与研究派发，禁止授予实际下单能力或启动实盘 Worker。复用现有六角色的已确认模型选择，以独立美股 Bot ID 和实际可用能力完成绑定；不假造 token/模型能力，不泄露凭据。Python 使用现有隔离执行器、非 root UID/GID 与依赖，验证后才启用。启动研究 Worker 前核对旧队列、市场范围和副作用；真实研究及记忆联调限非实盘业务。
- 交付：部署当前为 18b96a9e2，PG/CH 已迁移、行情持续采集，勿重复部署或迁移；Codex 可在既定服务器完成上述非实盘配置和验证，源码提交后交 ChatGPT 统一发布更新，不替换正式构建产物。提交须包含实际差异、回归结果、已配置项、真实运行证据和客观阻塞。代码完成与运行 VERIFIED 分开，不能通过缩小验收定义伪造完成。无需增加新阶段或重复测试体系。

### 12.0 V1.5 P0 下一批集中方向（立即执行，优先于 12.1/12.2 的旧源码待办）

| 负责人 | 下一批唯一集中目标 | 交付要求 |
| --- | --- | --- |
| ChatGPT | EQ-19 精简执行主链，EQ-16 统一资金风控 | 先检查 live_execution_gate/live_journal/live_exchange_adapters/live_recovery/live_executor 现有真实调用者，合并重复授权、身份、hash 和请求重验；复用 Crypto 成熟交易执行、原生客户端、订单日志与持仓管理，按真实品种差异完成开仓/加减仓/平仓/保护更新源码。保留必要风险及订单边界；不再增加孤立观察契约。 |
| Codex | EQ-13/14 精简 H03 策略审批与准入消费 | 复用现有审批、策略池、研究回测证据，正式评审由审批模块完成，执行只消费有效准入及绑定信息；协同删除重复授权/重验输入，不重新建设审批状态机；保留真实 OOS 及策略变更失效逻辑，推进 EQ-20B。 |
| Antigravity | EQ-20C 消费精简后的现有业务契约 | 使用现有账户交易配置、审批结果、风险和订单页面；不新增独立授权中心/证据管理页，不保留已移除的重复审批交互；沿用已确认视觉规范及已完成的集成构建证据，等待必要契约改动完成后做最小回归与真实页面验收。 |

三方先同步 main 后执行 V1.5，不等待彼此全部完成。不要仅做文档、仅增加单元测试或再次把实盘执行留成 unsigned/observe-only 契约作为阶段交付目标。源码必须实现正常业务路径，真实执行和部署仍保持未授权、未启用。已完成的 V1.4 业务与前端构建证据不重复做；只验证实际改动。最终统一运行及影子验收沿用 12.3/14，未来 OOS 与真实实盘验收单独记录。

### 12.1 V1.4 集中收尾计划（用户确认，覆盖旧批次等待顺序）

**立即并行收尾，不再等待 EQ-19 全部完成或其他 Agent 全量验收后才开始。** 维持 V1.3 单标的唯一基准、已有产品范围和 KISS/DRY/YAGNI 原则，不增加新的父任务、服务或额外历史行情副本。所有正式开发以最新 main 为准，ChatGPT 在 box-home:/agent/OpenMausBot 工作；其他两方继续使用已授权的现有环境及各自职责。保留过去的任务证据，不把本次协调更新写成已经完成的开发或实际运行。

| 阶段 | ChatGPT | Codex | Antigravity | 门槛与运行边界 |
| --- | --- | --- | --- | --- |
| A：立即并行源码收尾与验收准备 | EQ-02/03/05/06/08/15/16/19 按实际可用子集收尾，领取 EQ-20A；整理既有 DDL、版本及运行验收清单 | EQ-14 源码与回放依赖收尾；正式美股策略准入契约（EQ-13/14 与 EQ-19 交接）；领取 EQ-20B；EQ-10 延期 | 领取 EQ-20C；基于 H01–H07 现有契约检查页面、路由、查询缓存、市场切换、账户和策略隔离；同步 H02/H03/H04 的新增字段 | 从本次文档生效起即可开始；源码和静态检查、必要最小隔离验证；不要求实盘、不启动生产 Worker |
| B：统一运行环境及真实数据 | 用户授权后统一迁移 PG/CH、更新量化 API 与必要服务，核对运行 SHA；初始化唯一基准映射，优先已核实 Binance 永续的实际历史与持续采集；补齐样例执行产品成本、会话、FX、资金费证据 | 消费同一运行版本和已落库数据，核对因子有效覆盖、真实历史回放与成本证据；按授权配置专业角色及研究 Worker | 核对已部署后端的真实接口和错误状态；环境就绪后一次必要前端构建与冒烟 | 必须先有用户明确运行授权；复用现有部署和数据库，不创建重复运行环境；实盘保持关闭 |
| C：分模块真实联调与最终交接 | EQ-20A 真实行情/影子/风控闭环、Crypto 核心回归；原生执行源码独立验证 | EQ-20B 因子→研究→策略→回放→审批→Agent/GBrain；真实历史验证与预注册 OOS 分开 | EQ-20C 双市场真实页面冒烟、切换/缓存/账户/策略核对、3D 大厅与角色状态 | 可按已就绪模块交叉并行，无需等其他任务整体 VERIFIED；最终各项凭真实证据签核 |
| 后续可选 | EQ-19 实盘只读账户与对账验收；可选真实订单验收 | 实盘策略准入证据与风险契约联调 | 实盘状态真实展示 | 真实账户权限按需核实；任何实际实盘启用、下单、撤单或资金变更必须另行获得用户明确授权；不属于本期最小影子闭环验收前置 |

### 12.2 立即开工指令及局部阻塞处理

- ChatGPT：优先 EQ-16/19 完整风险预算、原生执行生命周期和账本接线，按已有成熟模块收口，不再扩充孤立观察接口；同时完成 EQ-20A 最小后端验收准备。EQ-02/03/05/06/08 的未知产品、合约单位、场所权限及历史数据仅限制涉及该证据的场所/标的/策略。选取一个真实可用且证据满足要求的执行产品优先建立闭环；不得以其他产品的价格或推测的乘数代替。可用范围的运行验收不依赖所有产品和 EQ-19 真实派发。
- Codex：EQ-10 改 DEFERRED，SEC/发行人财报、事件与行业专项保留已交付代码和历史证据，不再为纯技术策略要求 Nasdaq/Alpaca/SEC；涉及实际合约经济调整、结算成本仍须真实交易所证据。EQ-14 改 DOING，立即核对并收尾统一基准回放、原生时段与成本模型、冻结数据集及实际执行品种关联。若某项历史证据缺失，仅相应策略不可验收。正式 LIVE_ELIGIBLE 准入的源码由 Codex 在现有 EQ-13/14 范围与 ChatGPT 协作制定 H03/H04 契约；PASS_SHADOW、正式实盘准入及用户实盘授权相互独立，不自动升级、不得降低现有风险要求。EQ-20B 改 DOING，立即准备最小闭环验收及已有接口集成核对。真实历史回放需要数据落库、成本/时段/FX/结算证据；真实模型、Worker 和 GBrain 投递需运行授权。预注册未来 OOS 必须待窗口到期，缺独立 OOS 不得宣称 VERIFIED 或据此签发实盘准入，但不阻塞其他功能源码和可执行验收。
- Antigravity：EQ-20C 改 DOING，立即开始源码集成及验收准备，不等待 EQ-20A/B、EQ-19 整体完成。按 H02/H03/H04/H07 核对统一行情、研究实验室、策略审批、账户风控、影子交易、6 类专业角色和 3D 大厅的真实接口，缺数据/未启用状态如实展示；沿用机器人及透明屏视觉规范。后端相应接口实际可用且取得运行授权后开展该模块真实联调；一次必要构建及浏览器冒烟集中于运行验收阶段。全量真实页面验收需相应后端和研究业务就绪，不以静态检查或 mock 代替。
- 上述 DOING 是用户批准的任务解阻与并行启动安排，不代表外部 Agent 已实际启动、已完成实现或真实验证。各自读取最新 main 后确认领取，更新实际 UTC、证据及局部缺口。EQ-20A/B/C 的准备和模块级验收可以并行；最终 VERIFIED 必须各自满足对应真实验收标准。CODE_DONE 仅依据完整源码实际交付，不因为本次计划变更而自动标记完成。
- 源码阶段仅执行必要针对性检查，最终一次必要构建与最小真实冒烟；不做重复全量测试、性能测试或扩大开发范围。运行变更（生产或现有服务部署、PG/CH SQL 迁移、实际历史回填及持续采集、启动研究/交易影子 Worker、模型调用和记忆写入）等待用户明确授权；此次批准写入 V1.4 不等于运行授权。真实交易始终另行授权，不能由部署授权推断。

### 12.3 统一运行交接顺序（取得运行授权后）

1. 三方确认共享 main SHA、已完成的源码和必要未完成项；ChatGPT 负责统一部署协调，避免三个开发者各自重复迁移、重启或构建。迁移前核对实际运行服务、数据库版本、现有配置及可恢复条件；保留用户数据、Crypto 原行为，不新增无必要容灾体系。
2. 应用现有 PG/CH 增量迁移，部署对应版本，确认量化 API 健康及美股路由不再因旧版本返回 404；初始化单基准品种目录。以真实公共接口可获取的样例历史闭合 K 线/同源资金流为先，保留缺口与实际接收时间。
3. 在可用样例数据、原生会话、真实成本及适用风险证据具备后，按授权启动必要采集、研究与影子 Worker；先核对数据覆盖，再验证历史回放、策略审批和影子成交/退出/账本，复盘及 GBrain 实际投递/召回按授权核验。
4. Antigravity 对同一部署版本执行一次必要构建及真实浏览器验收；可提前验证已经就绪的模块。三方分别更新 EQ-20A/B/C 的实际证据，明确未到期 OOS、可选 EQ-10、未确认产品和实盘验收的剩余限制。

## 13. 公共接口交接登记（随实际实现追加）

| 记录号 | 提供者 | 消费者 | 接口/字段/约束 | 状态 |
| --- | --- | --- | --- | --- |
| H01 | ChatGPT | Codex, Antigravity | EQ-01 市场/品种/账户公共契约，实际 API 路由、兼容默认值及示例响应 | 已发布：见下方 H01 契约（EQ-01 同次提交） |
| H02 | ChatGPT | Codex, Antigravity | EQ-02–08 品种目录、行情、时段、基差与实际可用性 | 已发布单基准、原生执行报价/历史指标、原生会话分钟标签、NATIVE_MARK_ORACLE/CROSS_VENUE_MARK 契约；历史价差、HL 会话与真实落库待补 |
| H03 | Codex | ChatGPT, Antigravity | EQ-09–14 研究任务、因子证据、策略版本、审批及回测接口 | V1.5 正式评审集中于现有审批模块，H04 消费有效准入及账户/品种/策略绑定；不重复整套 OOS 核验。待 Codex 源码收敛；历史 H03 交接保留 |
| H04 | ChatGPT | Codex, Antigravity | EQ-15/16/19 账户、影子订单、风险、执行授权及观察接口 | V1.5 共用账户、客户端、保证金算式、已拥有仓位退出与恢复 Worker；美股 OPEN/ADD 及完整资金风险/结算仍待，未启用实盘 |
| H05 | Antigravity | ChatGPT, Codex | 前端接口与字段需求：EQ-17A（V1.3/V1.4）消费 H02 `QuantEquityBaseline`、`baseline_*`/`flows`、`equity-backfill` `days=0..365` 与 `basis.reference_kind`/`reference_price`/`reference_quote_currency`；EQ-17B（V1.4）消费 H03 单基准去重冻结名单（含 `version`）、跨场所永续 `BASIS_PCT` 参考、不同底层 `benchmark_baseline`、ES06/07/09 研究参考、因子 `series` 数组、课题 `baseline`、回放 `quote_conversion` 及正式准入 `live_admission`；EQ-17C 消费 H04 `verified_funding_snapshot`/`funding_pending`、`observed_physical_capital`、`observed_equity_exposure.by_underlying` 及去重 `collateral.buckets`；EQ-18 消费 H07 6 类角色、双市场目录与风控状态。 | 已全量对齐 H01–H07 最新 V1.4 契约并完成 EQ-20C 阶段 A 源码集成收口与验收清单（见下方 H05/EQ-20C）；`signals`/`diagnostics` 尚无 US_EQUITY 后端端点保持市场隔离 unavailable；待统一部署与运行授权后执行一次必要构建及双市场真实冒烟 |
| H06 | Codex | ChatGPT | EQ-11/12 需要从已授权账户读取市场，并通过品种目录校验所属市场及原生标识。EQ-09/13/14 需要闭合行情的品种标识、会话状态、事件时间和有效基差，以及产品适用的成本数据，供因子与冻结回放复用。EQ-10 需要底层标识与交易品种映射，SEC CIK 属于发行人维度。 | 待 H01/H02 公布实际接口 |
| H07 | Codex | ChatGPT, Antigravity | EQ-11：GET /api/quant/professional-roles?market_type=US_EQUITY 返回六类 role 与实际已绑定 instances（bot_id、name、latest_task_at 毫秒、latest_task_state）。空实例列表表示未绑定；未产生任务时返回 null。专业任务 scope 包含 market_type、account_id 和适用的 instrument_id；原 Crypto 请求兼容。配置见 docs/integration/PROFESSIONAL_TASK_API.md。 | EQ-11 同次交付 |

每条发布记录须注明实际文件/路由、请求与响应要点、缺失状态处理、变更兼容性及提交参考；本表不是已实现的 API 清单。

### H01 已发布契约（EQ-01）

- `shared/quant-market.ts`：`QuantMarketType` / `QuantInstrumentType` / `QuantInstrument` / `QuantInstrumentCatalog`；`quantInstrumentId(market, venue, type, venue_symbol)` 生成四段 RFC3986 percent-encoded 路径，保留原生大小写及 HIP-3 DEX 前缀（例如仅示意 `US_EQUITY/hyperliquid/PERPETUAL/xyz%3AEXAMPLE`）。不将旧 symbol 直接转换成美股 ID。venue 是场所/数据源，不扩大旧 QuantSource。数值、时间、状态见类型定义；事件/接收/生效时间为 UTC Unix 秒。
- `GET /api/quant/market/instruments?market_type=US_EQUITY`（Python `/market/instruments`）：market_type 必填；可选 venue、instrument_id；返回 `{market_type:"US_EQUITY",status:"unavailable",instruments:[]}` 表示目录尚无记录；available 仅表示目录有记录，不代表行情新鲜或允许交易。每项 data_status 与 execution_status 独立，未知比例、乘数、币种、底层标识返回 null，真实股票执行状态固定 unavailable。目录仅存已核实产品；EQ-02 补实际产品。底层标识及事件映射由 EQ-02/10 协调，不能凭 ticker 猜测证券或发行人。
- `GET /api/quant/accounts?market_type=US_EQUITY` 返回 `{market_type:"US_EQUITY",accounts:[]}`（没有该市场账户时），省略 market_type 默认为 CRYPTO，账户记录新增 market_type。原 `/market/catalog`、行情/研究/交易接口保留原语义；不能对它们传 US_EQUITY 或用旧 Crypto 数据填充美股。H02/H03/H04 逐步公布真实适配端点。
- Python `services/account_scope.py:require_owned_account(account_id,user_id,connection=...,market_type="CRYPTO")` 默认只接受 Crypto 账户，返回实际 market_type；明确 market_type=None 仅用于已授权账户市场读取，后续业务必须指定自己的市场。 `services/canonical_market/source.py:require_market_instrument(market_type,instrument,connection=...)` 只返回该市场已登记品种，缺失/跨市场抛 ValueError。Codex EQ-11/12 可消费，策略绑定隔离由 EQ-13/15/16 完成。
- `engines/alpha-x/deploy/sql/equity_market.sql` 先于新 API 发布执行，现有 accounts 默认 CRYPTO；新增 quant_market_instruments。更新 schema compatibility 账户必需列。当前仅 SQL 文件，未执行；不自动创建美股账户或启用任何 Worker。旧组合查询排除 US_EQUITY，旧账户创建仍走 CRYPTO 默认值。依赖任务完成前不接通美股交易/研究写入。原 Crypto 历史不重标记、不重写，历史 HIP-3 symbol 扁平化保留；新目录与行情库独立。
- H05/H06 已读取：本次满足市场/账户与品种契约；会话、价格、基差、成本、研究证据、执行授权与角色状态等待 H02–H04。前端可按已发布契约接入，不允许将 unavailable 解释为 0 或调用旧 Crypto 端点替代。

### H02 第一批：会话与存储（EQ-03/04）

- `GET /api/quant/market/session?market_type=US_EQUITY&instrument_id=...&at=...&known_at=...` 对应 Python `/market/session`，实际返回 `QuantMarketSession`。at 是查询事件时间（UTC 秒），known_at 是信息可见截止，缺省 min(at, 当前时间)。无权威区间返回 unavailable、session_status=null；不以日历推断交易权限、报价有效性或底层开市。HALTED 优先于计划区间；未确认恢复的停牌区间可无结束时间，来源/观测/接收时间显式返回。EQ-07 负责实际日历与行情来源接入，EQ-05/06 负责代币/合约自身状态，不继承股票会话。
- `canonical_market/source.py:ny_session_timestamp/store_market_sessions/market_session` 由提供方明确输入当地起止日期、交易日、状态、来源与观测/接收时点；DST 由 America/New_York 转换，歧义时间需源提供偏移。日历以实际源数据为准，不硬编码假期、2026-12-06 生效或所有品种的开市时间。历史区间按接收时点保留修订。Nasdaq 官方截至 2026-12-05 公告计划 2026-12-06 21:00 ET 启用新夜间会话，不能提前把 23/5 当成已经上线；官方 https://www.nasdaq.com/23-5-trading ，Alpaca https://docs.alpaca.markets/us/docs/245-trading 。
- `deploy/sql/equity_market.sql` 增加品种目录、会话、兑换比例历史；市场专属主源配置复用 system_configs 的 `primary_market_source:US_EQUITY`，未配置返回 null，原 Crypto 键及默认值不变。 `deploy/sql/equity_market_clickhouse.sql` 显式建立同实例 equity_market 五张新表；均以 instrument_id+UTC 时间索引，基差额外包含 reference_instrument_id。非适用价格/成交量/资金费等字段可空，缺数据不补零。不修改旧 clickhouse_schema.sql。
- `canonical_market/realtime_cache.py:instrument_cache_key` 采用 market:instrument:{market_type}:{percent-encoded instrument_id}:{projection} 键，继续使用旧 Redis 实例及 write_cache/read_cache TTL 机制。以上为源码和 DDL，部署时须先应用 PG/ClickHouse 增量迁移；本轮不执行。

### H02 第二批：品种发现与研究池（EQ-02 已交付子集）

- 2026-12-05 从家庭服务器执行只读公开 API 请求：Binance `GET https://fapi.binance.com/fapi/v1/exchangeInfo` 返回 HTTP 200，24 个初始候选中 23 个满足 TRADING、TRADIFI_PERPETUAL、underlyingType=EQUITY；DIAUSDT 是 COIN/PERPETUAL，并非道琼斯 ETF，排除。NVDAUSDT 按官方上线说明映射 NVDA；其他产品需逐一确认底层证券与乘数，不默认 1。公开产品目录不等同个人账户交易权限。官方说明 https://www.binance.com/en/support/announcement/detail/1aa8f5f80e4a4afcab149e653fd3113d 。
- Hyperliquid `POST https://api.hyperliquid.xyz/info` 的 perpDexs、allPerpMetas、metaAndAssetCtxs、spotMeta 已实际返回。xyz 的 SMH、NVDA、AAPL、MSFT、GOOGL、AMZN、META、TSLA、AMD、MU、AVGO、TSM、ASML、INTC、ARM、PLTR、COIN、MSTR、HOOD 共 19 个候选与 trade.xyz 官方规格逐一对应，报价 USD、每合约对应一美国上市单位；TSM/ARM 是美国 ADS，ASML 是美国登记股份。原生 HIP-3 asset ID 为 100000 + dex_index * 10000 + index_in_meta。para/io 同名候选尚未完成底层身份审核，不自动接入。官方 https://docs.trade.xyz/perpetuals/specifications-and-schedules/specification-index 及 https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/asset-ids 。
- Binance Stocks `GET /sapi/v1/equity/market/tokenized-assets` 未提供 API key 的实际请求返回 HTTP 400/-2014，不能验证账户权限或现货可交易数量；适配器要求调用方提供合法 market-data key，并以官方 assetCode 与实际 Spot exchangeInfo 的交易对交集登记。未匹配资产单独返回，不视作已上市现货。官方 https://developers.binance.com/en/docs/catalog/advanced-trading-stocks-trading/api/rest-api/market-data 。Hyperliquid Spot 仅接受经过核实的 tokenId→底层/兑换比例映射，使用真实 @index 原生标识，不根据名称认定发行方。
- 实现位置 `canonical_market/public_exchange.py`：BinancePublic.equity_perpetual_catalog(verified_underlyings=None)、equity_token_catalog(api_key)，HyperliquidPublic.equity_perpetual_catalog(verified_specs=None)、equity_spot_catalog(verified_tokens)。`canonical_market/source.py`：equity_instrument、store_equity_instruments、equity_research_pool。底层标识为 US_EQUITY/US/<核实的美国上市 ticker>，研究候选 24 个不是已开通产品清单。研究池使用真实可用、非陈旧样本与显式成交额/价差/深度阈值；未核实底层或缺样本不入池。所有新产品默认 execution_status=not_configured，行情默认 unavailable，只有实际采集才更新；目录 upsert 不覆盖既有执行授权。venue_metadata 保留原生产品字段，供后续采集消费。
- 本批未持久化真实产品记录、未验证个人账户现货/合约权限、未完成全部发行规格或基于行情的研究池验收。EQ-02 标记 BLOCKED；EQ-05/06 不必等待全部现货权限，可消费上述已核实永续子集继续开发。旧 Crypto 目录、采集默认及数据不改。

### H02 第三批：行情采集与基差（EQ-05–08）

- `GET /api/quant/market/instrument-data?market_type=US_EQUITY&instrument_id=...&minutes=240&end_time=...` → Python 同名路由，`shared/quant-market.ts:QuantEquityInstrumentData`。minutes 为 1–1440，默认 240，end_time 为可选 UTC 秒截止。返回 instrument、status、as_of、observed_at、received_at、stale、price/price_kind、session、ticker、klines、metrics、orderbook、basis、collection；缺失值 null/空数组，非 Crypto fallback。未登记品种返回请求错误。Agent `quant_market_read(action=instrument_data,instrument_id=...,minutes="240")` 受 EQ-11 专业市场与品种 scope 约束。
- `canonical_market/public_exchange.py` 扩展 Binance/Hyperliquid 原类并新增 AlpacaEquityPublic（仅股票行情）。`canonical_market/equity_market.py` 复用 MarketDataRepository._insert、已有连接与缓存、book_sample；支持按真实品种采集、闭合 1m、Binance taker flow、盘口/衍生品指标、历史 funding，基准 feed 标识为 alpaca-iex/sip/boats 等独立 venue。Hyperliquid 无准确分钟 quote_volume 时返回 null，不再用收盘价乘成交量假装精确成交额；没有流向证据不合成。盘口为单次分钟样本而非连续平均，sample_count=1。
- `market_worker.py` 复用原 worker，`QUANT_EQUITY_COLLECTION_ENABLED=false` 默认关闭；启用后单独任务执行目录更新及近期闭合数据采集。没有新增服务。ALPACA_DATA_KEY_ID / ALPACA_DATA_SECRET_KEY / ALPACA_EQUITY_FEEDS / ALPACA_EQUITY_BASIS_FEED 以及 BINANCE_EQUITY_MARKET_DATA_KEY 显式配置；凭据不向 Agent 环境传递。本轮未配置任何生产凭据。历史采集函数 collect_bars 可按时间范围调用，尚未接入通用历史回填任务队列；snapshot 是轮询，不是已经验证的实时订阅。
- 真实只读检查（家庭服务器）：Binance NVDAUSDT klines/premiumIndex/openInterest/depth/fundingRate/tradingSchedule HTTP 200；时段返回 marketSchedules.EQUITY，其 AFTER_MARKET→POST_MARKET，NO_TRADING 保留原义。不得把 NO_TRADING 猜成假期/停牌。Hyperliquid xyz:NVDA l2Book/fundingHistory HTTP 200，candleSnapshot 此次请求超时；真实股票 Alpaca bars 未提供授权返回 401；Kraken public Trades USDTUSD HTTP 200。文档依据： https://hyperliquid.gitbook.io/Hyperliquid-docs/for-developers/api/info-endpoint ，https://docs.alpaca.markets/us/reference/stockbarsingle-1 ，https://docs.alpaca.markets/us/reference/legacycalendar 。
- 基差按 verified underlying_id 匹配，使用明确参考 feed、同步闭合价格、实际 quote_to_usd 和历史 token ratio/已核实合约规格，缺失、陈旧、非交易会话、不可见时点均不给数值；默认 120 秒最大价格/FX 年龄，价格事件差<=60 秒。USD 恒等，USDT 使用实际 Kraken USD 成交，其他币种需要真实 FX 记录。PG ratio/FX 记录含 received_at，读取遵守 known_at。ClickHouse 分钟线保存接收时间修订，历史读取只返回截止时可见版本。暂不宣称完整 OOS 数据或公司行为复权已解决。即使 basis available 也不是下单授权。
- 当前四个任务保留 BLOCKED：现货权限/发行方映射、真实美股授权及夜盘/实时订阅、Hyperliquid 原生会话来源、兑换比例历史及真实基差样本。目录中其他未核实产品仍不登记。EQ-03/04 既有迁移文件随本批增量扩充，部署前执行，不修改线上数据。下一步先收口已核实可用产品的数据链、会话来源与回填队列；Codex/Antigravity 可先对接已发布接口与真实 unavailable 语义。

### H02 第四批：历史回填与覆盖查询

- `POST /api/quant/collection/equity-backfill` 请求 `{market_type:"US_EQUITY",instrument_id,days:1|3|7|30}`；返回 QUEUED/EXISTING、任务 id、状态与实际 start_at/end_at，Hyperliquid 按最近 5000 根分钟线能力限制请求范围。增量 DDL `quant_equity_backfill_tasks` 使用同一 PostgreSQL、collection_write_engine 和现有 market_worker；独立于旧 Crypto symbol-only 任务表。每个周期处理一个至多 1000 分钟窗口，持久化 next_at，支持进程重启继续；未启动采集时排队不等于完成。
- `GET /api/quant/collection/equity-status?market_type=US_EQUITY&days=7&instrument_id=...` 返回按品种的真实已存分钟数/最新时点、采集状态、目录与 worker 心跳、任务游标及进度。任务 completed 仅表示所请求分页已遍历且有观测，不证明每个预期交易分钟齐全，coverage_confirmed=false；未知会话不填零、不宣称全覆盖。分钟线保留真实修订的 received_at，同值重复采集不再反复写入；资金流记录沿用已有分钟版本。
- 2026-12-05 补充公开只读核查：Hyperliquid xyz:NVDA 在 2026-12-04 18:55–19:00 UTC 的 candleSnapshot 返回 HTTP 200、5 根 1m、原生 symbol 全部匹配。未发现服务器现有 ALPACA_DATA_KEY_ID、ALPACA_DATA_SECRET_KEY 或 BINANCE_EQUITY_MARKET_DATA_KEY 的非空配置。官方 Binance Stocks market-data 文档仍要求 API key，并提供 multiplierValid；未确认转换方向及有效历史前，不把原始 multiplier 猜作 token_ratio。Alpaca 夜盘 feed 与普通股票 feed 保持独立。

### H04 第一批：账户与风险观察（EQ-16 部分交付）

- `GET /api/quant/trading/market-risk?market_type=US_EQUITY&account_id=...`，参数均可省略，省略 market_type 时读取授权用户的跨市场风险观察。返回 `shared/quant-trading.ts:QuantMarketRisk`，以真实既有账户、账本、持仓及已验证资金身份为依据，展示逻辑余额、最新账本时点、可估值持仓 USD 名义金额、共享抵押品分组和未验证资金身份；不返回凭据或身份摘要。global_gross_exposure_usd、physical_equity_usd 暂为 null（未完成实际钱包、订单预留和旧 Crypto 敞口统一核算），status=partial，orders_authorized=false。外部手动委托仅监控，不声称可拦截。
- `trading_risk_policy.py:equity_entry_limits` 是供 EQ-15 真实影子订单链调用的服务端检查，复用 configured_limits/runtime_policy 和 portfolio_risk.check_limits，不开放给 Agent 直接提交未经核验的资金参数；要求 US_EQUITY/USD 影子账户、已注册非基准产品、有效行情/会话/基差、真实汇率、止损方向、杠杆及单笔资金/风险预算。代币现货只允许多头且 1 倍；永续本批仅允许已确认单位乘数为 1 的产品；相同底层跨场所合并集中度。返回检查结果不是执行授权；尚未接入真实订单事务。
- 新增 nullable accounts.ledger_currency、positions/orders/trades.instrument_id，原 Crypto 行不回填，不改默认币种、不改变旧资金与风控配置。新增账户创建、影子持仓记账、真实资金身份冲突阻断、全局敞口与风险事件持续观察仍需 EQ-15/16/19 收口。所有 SQL 仅源码；本批不部署。

### H03 第一批研究、新闻、因子和策略回放

- GET `/api/quant/strategy/research-topics` 接收 `account_id`、`market_type`、`instrument_id`。ES01–ES10 逐项返回 `required_evidence`、`status`、`reason`。
- GET `/api/quant/factors/equity/catalog` 返回因子目录。POST `/api/quant/factors/equity/evidence` 接收 `account_id`、`instrument_id`、`start/end`、`names`，可选 `reference_instrument_id`、`benchmark_instrument_id`。返回 `series` 与每点 `available_at`，缺失和不适用分别标记。
- GET `/api/quant/news/equity-sec` 与 `/equity-events` 接收账户、品种、UTC `start/end/as_of` 及分页。GET `/api/quant/news/equity-corporate-actions` 使用纽约日期 `start_date/end_date`，两种采集分别 POST 对应 `/collect`。增量 SQL 位于 `engines/alpha-x/deploy/sql/equity_sec_evidence.sql`。SEC 使用 `QUANT_SEC_USER_AGENT` 和 `QUANT_SEC_CIK_BY_UNDERLYING_ID`，Alpaca 沿用 H02 凭据。
- POST `/api/quant/strategy/equity-research` 使用 `{request_id,request}`，请求携带账户、品种、课题、UTC 窗口、因子、成本来源与研究目标。GET 同路径按 `account_id/job_id` 读保存结果。GET `/api/quant/strategy/equity-versions` 按账户及可选品种读取草稿，`/equity-review-readiness` 返回重放证据与审批阻塞。已配置窗口以 `out_of_sample:false` 标识。
- `quant_memory equity_recall` 绑定美股角色和账户，使用 `instrument_id`、`as_of/training_cutoff`，只合并明确标为 `_MACRO` 的共有宏观事实。

### H04 第二批：独立美股模拟账户与统一账本（EQ-15/16）

- 既有 POST `/api/quant/trading/trader-create` 新增可选 `market_type`（默认 CRYPTO）。US_EQUITY 仅接受 FACTOR_DRIVEN，创建 SHADOW/USD 独立模拟资金账户，初始最大杠杆 1、auto_trading_enabled=false；返回 id 与 market_type。沿用 accounts 表和原有账户创建事务。新市场不初始化 BTC/ETH 的旧 MatchSettings，不建第二套账户表；市场源及匹配周期暂存 system_configs 的 equity.shadow.{account_id}，研究继续使用 H03 显式账户/品种 scope。旧创建行为保留。现有 matching、shadow cycle、shadow risk 与 Crypto reconciliation 显式只消费 CRYPTO；新市场尚未接入自动调度。
- GET `/api/quant/trading/equity-portfolio?market_type=US_EQUITY&account_id=...` 返回 shared/quant-trading.ts 的 QuantEquityShadowPortfolio。实际从既有 adaptive_trading_plans 及 position kernel fill_ledger 投影资金、预留保证金/费用、持仓、模拟计划订单、成交及 USD 已实现/浮动盈亏；空账本从该账户实际初始资金起算。缺有效价格或永续结算覆盖时净权益和可用现金为 null，不将缺失资金费当零。orders_authorized=false、physical_equity_usd=null；模拟计划不是交易所订单。现有 market-risk 使用同一账本的美股影子资金和预留数据。既有 POST trading/risk-settings 新增可选 market_type，仍复用 agent_risk.{account_id}，不改已有账户配置。
- shadow_fills.py:equity_accounting_fill 复用 position_kernel.apply_fill 和 Codex EquityReplayCosts 的价差/滑点公式，按逐笔真实报价转换 USD、按成交名义金额收取明确费率，支持内核 OPEN/ADD/REDUCE/CLOSE 和原有幂等核算；仅接受已核实单位乘数为 1 的永续及 1x 多头代币现货。账本存 currency=USD、instrument_id；native 保护价与 USD 账本字段独立。尚未把此函数接入真实计划生成或逐分钟撮合事务，不能将源码视为已经可执行订单。正式审批 H03 当前 can_submit=false，不能绕过。
- 最小纯内存算术验证通过：显式合成数据的开平仓名义费用、重复 fill ID、标记权益、缺价格返回 null、预留资金及空账户。未运行数据库/模型/Worker 或实盘交易，未完成真实资金费、批准策略入场、退出及公司行为生命周期。EQ-15/16 保持 DOING。

### H03 第二批研究配置、Python 实验与未来留出回放

- GET/POST `/api/quant/strategy/research-configuration` 接收 `market_type=US_EQUITY`，使用现有账户 `resources` 保存启用开关、初始研究资金和预算。研究提交支持 `research_mode: AI_DSL | AI_PYTHON`，后者沿用现有隔离运行器与冻结数据。
- POST `/api/quant/strategy/equity-holdout` 使用 `account_id/strategy_version_id/request_id/start/end` 预约未来窗口。GET 同路径按 `account_id/holdout_id` 读取预约，POST `/equity-holdout/run` 在窗口结束后提交单次回放。实验、配置窗口回放、到期预约和真实 OOS 结果分别保留证据及状态。
- `quant_factor_read equity_catalog/equity_evidence`、`quant_news_signals_read equity_events` 对专属角色校验市场、账户和品种。旧工具请求使用 Crypto 默认。
- 公司行为接口返回 Alpaca 请求区间覆盖回执，包含 `date_basis=ALPACA_REQUEST_DATE`。有效日期覆盖、迟到公司行为和缺少官方资金费结算依据仍会阻止验收。

### H03 第三批影子审批

- 通过账户回放门槛的美股策略进入 BACKTESTED 并保存验证记录。POST /api/quant/strategy/review 传 market_type=US_EQUITY，GET /api/quant/strategy/review-discussion 同样传市场。GET /api/quant/strategy/equity-review-readiness 返回真实阈值、验证身份和独立留出状态。
- 审批沿用原生态任务、审批/研究角色多轮讨论和审批数据库事务。PASS_SHADOW 才可进入 SHADOW_PROBATION，保持 orders_authorized=false。留出窗证据、公司行为覆盖、资金费取价限制分别显示。

- ES03 使用纽约常规会话开盘后 15 条完整闭合分钟线，计算后续收盘相对突破幅度。ES07 使用显式 crypto_reference_source/crypto_reference_symbol 选择公共行情，按摄取时点关联收益。两者通过既有因子请求和研究任务接入。

### H04 第三批：审批约束的模拟订单生命周期（EQ-15/16）

- POST `/api/quant/trading/equity-shadow-submit`：account_id、request_id(UUID)、strategy_version_id(UUID)、instrument_id、quantity（原生有符号数量）、leverage、stop_loss、take_profit（原生报价币种）。复用现有 owner 路由和账户写事务，要求 US_EQUITY/USD/SHADOW、H03 APPROVED + PASS_SHADOW + SHADOW_PROBATION、匹配账户/品种/当前版本/评估/审批哈希及策略池席位。费用与滑点从该版本实际研究请求读取。按 request_id 幂等生成 plan id；改变同一请求的参数返回冲突。当前仅用户显式发起的影子模拟，未接自主决策工具；不把手工模拟订单当作策略有效性证明，performance_eligible=false。
- 交易计划沿用 adaptive_trading_plans、plan_state.transition、position_kernel 和既有事件表。增量 SQL 添加 market_type/instrument_id/approval_review_id，允许美股模拟计划缺旧 Crypto thesis/match_run，原 Crypto 保持二者非空约束。不会伪造 Crypto 匹配记录。入场事务锁定既有账户，风险检查复用 equity_entry_limits；真实品种精度、当前盘口、真实 FX、有效基差、独立账户资金、已有仓位和预留、策略风险预算均参与检查。费用按成交名义金额预留。持仓保护保留原生价格，账本按逐笔 USD 价格与费用核算。
- POST `/api/quant/trading/equity-shadow-action`：account_id、id、expected_revision、action=CANCEL|EXIT。取消尚未成交的入场并释放预留；已持仓退出转 EXIT_PENDING，不立即假造市场成交。POST `/api/quant/trading/equity-shadow-reconcile`：account_id，使用实际闭合 1m、事件时点前已知盘口/汇率/基差/会话，按持久化 next_bar_at 对账，重新核对审批、资金和风险；入场缺数据超过 600 秒取消。已知休市按实际区间推进，未知会话/开市缺分钟线/成本缺口保持游标；使用现有 adverse-first 保护函数，同一分钟双触发优先止损，退出及最长持有时间按实际可读行情处理。最多每次每计划 60 个区间。返回 plan id/state/revision/next_bar_at/reconciliation_blocker、orders_submitted=0、orders_authorized=false（没有真实交易所写入）。equity-portfolio 已返回相同状态及 funding_status。现有 shadow_cycle_worker 可用 QUANT_EQUITY_SHADOW_RECONCILIATION_ENABLED=false（默认关闭）显式启用已存在计划的对账；不自动生成入场，不新建服务。
- ClickHouse market_funding_history 新增 nullable settlement_mark_price，Binance 仅保留官方返回 markPrice，Hyperliquid 当前无官方结算价时 null；实际可核实的结算价、时间、费率、USD 汇率通过 position_kernel.apply_funding 按实际签名仓位进行幂等结算。未知结算价/FX 不用分钟开价替代；无全区间覆盖证据时 funding_status 仍为 UNAVAILABLE，净权益不可用，已观测单据可以在关闭后补记。本批未完成全覆盖证明，不应据此生成新的永续风险预算或实盘资格。
- 验证：6 项 Python 隔离回归（模拟入/退出、缺 K 线游标、过期释放、审批变更、原生精度、资金费幂等且覆盖未知），真实源码 import 及路由注册、Python AST、git diff --check 通过。未执行 SQL、生产 Worker、真实交易或整体构建。仍需自主信号/Agent 决策接线、公司行为、完整资金费覆盖、原生会话与实际数据源、全局真实资金风险和 EQ-19 实盘源码。

### H04 第四批：自主影子入场、物理资金观察、资金费范围证据

- POST /api/quant/trading/equity-shadow-auto {account_id,enabled} 复用 equity.shadow.{account_id} 配置，账户级 auto_decision 与 QUANT_EQUITY_SHADOW_AUTO_ENABLED / QUANT_EQUITY_SHADOW_RECONCILIATION_ENABLED 两个默认关闭的开关同时有效才运行。既有 shadow_cycle_worker 消费 APPROVED / SHADOW_PROBATION 席位，复用账户周期锁、agent_runs、recorded_agent 和实际专业模型角色 scope；不修改旧 Crypto 调度。当前仅 1m 信号、执行及因子周期：使用截止前已知同一闭合分钟因子、连续 15 根分钟线的 ATR14、已批准 DSL 的必选条件/市场状态、已核实品种及实际资金与费用计算候选。分析 SUPPORT/WAIT，决策 PROPOSE_ENTRY/WAIT，不让模型选择任意数量或绕过资金/风险事务。冻结审批及价格、最多一分钟决策截止、每个账户/策略/品种/分钟幂等；等待或缺证据不创建订单。提交仍复用原影子计划事务，自动来源 AUTONOMOUS_SHADOW 和实际角色 run_id/信号证据持久化；仍 performance_eligible=false（未完成真实策略绩效准入），未接自主加减仓及复盘自动化。
- GET /api/quant/trading/market-capital?account_id=...（可省略 account_id），返回 QuantMarketCapitalObservation。按现有 ACTIVE 资金身份绑定分组，对实际读取的钱包重新验证身份；每组只读取一次，account_ids 是已记录绑定关系。Binance 读取 PAPI account、UM positionRisk、普通及算法未完成委托；Hyperliquid 从实时 perpDexs 发现全部 DEX，保留原生 coin/DEX 标识，读取 clearinghouseState、frontendOpenOrders、spotClearinghouseState 及账户 abstraction。仅目录确认为股票永续、单位乘数已核实且当前 FX 可用的持仓输出 gross_notional_usd；未知品种 market_type=null。原生币种余额及共享账户范围不重复求和，physical_equity_usd/global_gross_exposure_usd 保留 null。只读，无订单授权。实际账户权限、全部 DEX 请求耗时及完整 spot/COIN-M/抵押品风险核算仍待真实验收。
- Binance USD-M 官方 fundingRate 文档明确区分 Regular 与股息相关 Special，区间边界包含且返回数量受 limit 限制。官方 https://developers.binance.com/docs/derivatives/usds-margined-futures/market-data/rest-api/Get-Funding-Rate-History 。本轮 NVDAUSDT 公开接口 HTTP 200，3 条记录有 rateType=Regular。未部署的 equity_market.market_funding_history DDL 按 instrument_id/ts/rate_type/received_at 保留不同事件；market_funding_windows 保存非截断有效查询的实际起止、接收时间、事件键、原始响应哈希；官方 markPrice 才用于实际记账，幂等 receipt_id 包含类型。未知类型、旧时间单键收据及缺结算价/FX 不猜测；完整结算期证明仍未实现，funding_status=UNAVAILABLE。H03 的 observed_equity_settlements 旧按 ts 去重及分钟开价代理需要 Codex 对齐新字段，不能视为已完成公司行为/资金费 OOS 验证。此处不修改 Codex 独占研究文件。
- 11 项隔离 Python 测试通过：上一批 6 项加本批 5 项（因子可见性/ATR、周期与分钟缺口、费用及数量精度、原生代码匹配、普通/特殊结算与截断查询）。源码 import、路由和静态检查，不执行数据库迁移、模型调用、生产账户读取、构建、部署、真实交易。EQ-15/16 仍 DOING；EQ-19 未领取。

### H04 第五批：已平仓结算完整性与已观察风险小计

- Binance 已平仓永续：closed_funding_status 仅当单个官方非截断查询窗口完整覆盖持仓期、回执在平仓之后且截止前可见、普通/特殊结算事件键与实际 USD 账本收据精确一致、无缺失结算证据时返回 COMPLETE；有正式空窗口时才能确认无结算。平仓后迟到回执可更新状态。仅为该证据截止点的结算完整性，不代表未来交易所修订已覆盖。未平仓、其他场所、跨窗口或缺失证据保持 UNAVAILABLE；performance_eligible 仍为 false。
- GET /api/quant/trading/market-capital 新增 observed_equity_exposure：按已核实资金身份的现有观察记录汇总 120 秒内持仓、估值、FX 时间均有效的已识别美股 gross USD 名义金额；多空腿分别计入，不净额抵销。返回已观察/已识别/已估值/未估值/未分类持仓数、不可用身份范围数及观察到的非 reduce-only 委托数。无有效估值时小计为 null，coverage_complete=false，global_gross_exposure_usd 和 physical_equity_usd 仍为 null，orders_authorized=false。shared/quant-trading.ts 已发布对应类型。
- 本批源码提交 943d39a、b69e89b、560678f、775b1a8、a040d5b。家庭服务器 Git HTTPS TLS 握手失败，备用云电脑余额不足；已通过 GitHub 内容接口提交 main，取精确提交文件并逐一核验 blob SHA，在家庭服务器从 624d7bc 归档隔离源码叠加本批 4 个 Python 文件运行 14/14 单元测试通过。未执行全量 TS 构建、SQL 迁移、生产账户读取、真实模型调用、部署或交易。EQ-15/16 保持 DOING，EQ-19 仍 TODO。

### H04 第六批：持仓减量、跨窗口资金费及复盘证据

- Binance 已平仓资金费查询窗口按最新同边界版本读取，必须覆盖持仓起点至平仓时间（含结束时点），相邻或重叠窗口合并；缺口、越界事件、冲突重叠回执、未确认费率类型或缺结算收据均不可宣称 COMPLETE。仅证明实际可见的官方查询与账本一致，不预测未来修订；未平仓及其他场所仍不可用。无需新增表。
- 复用 equity-shadow-action，新增 action=REDUCE、fraction=(0,1]；账户锁、plan revision、原冻结 HoldingPolicy、原生数量步长与冷却期校验。部分减仓进入 POSITION_MANAGING，使用下一个满足条件的实际闭合分钟线收盘及当时可见成本核算；保护退出先于部分减仓，剩余仓位按实际账本数量退出；缺成本/深度取消本次减仓、继续保护游标。完整减仓复用 EXIT_PENDING。原 worker 处理 POSITION_MANAGING。自主 1m 链仅在必选因子均有可见数据且有真实失效、已批准 DSL 允许 reduce_on_signal_loss / allow_reduce、两角色确认 PROPOSE_REDUCE 后提交。模型不指定任意数量；缺因子不是减仓信号。提交重查当前审批、账户开关及版本；未完成的部分自动减仓在开关关闭时取消。仅影子模拟。
- GET /api/quant/trading/equity-review?account_id=...&plan_id=... 复用现有账户授权与计划、事件账本，返回 QuantEquityReview（账户、品种、计划版本、审批与决定证据、逐笔模拟成交/资金费、现金流归因、净收益及证据哈希）。只有已平仓且资金费可确认、现金流与账本一致才展示完整净收益；不把现金流归因为因果 alpha 或交易绩效证明。performance_eligible=false、memory_write_authorized=false、orders_authorized=false。GBrain 复盘发布仍需专属成熟证据及生命周期，不绕过已有记忆权限。
- 本批在 box-home:/agent/OpenMausBot 正式 main 工作区开发，不创建临时源码仓库。17 项隔离测试含跨窗口缺口/冲突/边界、缺因子非减仓信号、减仓后剩余仓位平仓、复盘净收益与缺结算遮蔽。未执行真实模型、资金读取、SQL、整体构建或生产部署；EQ-15/16 仍 DOING，EQ-19 未领取。加仓需要真实完整资金预算、动态保护、复盘模型及 GBrain 投递仍未完成。

### H04 第七批：影子持仓保护与未平仓资金费覆盖时点

- 既有 POST trading/equity-shadow-action 新增 MOVE_STOP / ADJUST_TAKE_PROFIT，传 price（原生报价币种），不与 fraction 混用；沿用账户行锁、计划 revision、现有 HoldingPolicy、有效行情/会话/FX 及 take_profit_check。多空止损只允许向降低风险方向移动，止盈必须保持方向及 USD 平均成本最小收益距离。pending_protection 在下一分钟起生效，先处理旧保护价的开盘跳空；随后按实际闭合分钟线处理新保护。与待执行减仓互斥，退出清除待执行保护。当前仅用户主动调整模拟保护，不是已批准策略的自动动态保护规则。
- 复用跨窗口资金费证据核验，未平仓 Binance 计划新增 COVERED_THROUGH / funding_verified_through / funding_evidence_as_of。只证明闭合区间右边界前已核实的结算事件和实际回执，不能将其冒充完整当前资金费或可用现金。equity-portfolio 新增 observed_ledger_equity_usd 及 observed_ledger_equity_complete，区分已观察模拟权益与完整权益；缺行情不估值，缺资金费完整性时 equity/cash 仍为 null，不用观察值进行加仓预算。其他场所仍未具备完整结算证明。
- EQ-12 / Codex 交接：可直接消费 shadow_portfolio.equity_review_evidence(plan) 和 read_equity_review(owner,account_id,plan_id)，仅当 CLOSED、零剩余仓位、funding_status=COMPLETE/NOT_APPLICABLE、现金流归因一致时 status=available；evidence_hash、revision、instrument_id、策略与审批关联、成交及资金费均已具备。复盘模型、GBrain 命名空间、生命周期、原生投递仍由 Codex 所有，不绕过 memory_write_authorized=false 或 performance_eligible=false。不将已观察权益用于记忆绩效证明。
- 本批在 box-home:/agent/OpenMausBot 开发。20 项隔离测试通过（新增多空保护价格、跳空及新保护生效、持仓资金费截止/观察权益区分）；未执行真实模型、SQL、生产部署或交易。Antigravity 可对接新增保护动作和覆盖字段。EQ-15 保持 DOING，EQ-16/19 状态不变。

### H03 第四批影子反思与官方资金费回放

- 美股账户通过 POST /api/quant/trading/role-settings 传 market_type=US_EQUITY 配置 reflection 与既有记忆读写开关。已结算且账本一致的影子平仓交给美股 reflection 实例，现有复盘证据接口返回反思事件。研究与记忆 Worker 复用现有队列。GBrain 按市场、所有者、账户、角色、品种保存 PROVISIONAL 复盘经验。
- 美股回放读取 H04 Binance 原生时间、rate_type、官方结算标记价及完整区间证据。确无结算记录的完整区间可标为已覆盖。重叠冲突、缺口和估算仍标记为未验证。

- ES08 使用 GET/POST /api/quant/factors/equity/roster，POST 接收 account_id、request_id、member_ids，GET 使用 account_id、roster_id。因子取证和研究提交携带 roster_id。名单由数据库时钟冻结，包含同源且底层身份各异的 3–24 个美元参考品种。

- ES05 和 ES08 共用冻结名单。SEC 采集从真实接收时点保存发行人 SIC 代码与来源。ES05 只使用冻结时已知且 SIC 完全相同的发行人，至少两个同行，返回同源美元参考价格算出的 20 分钟相对收益。已核对 NVDA 官方 SEC 样本在隔离 PostgreSQL 中的写入，持续可达性及多发行人历史行业覆盖待验收。

### H03 第五批冻结名单分页与留出回放重试

- `GET /api/quant/factors/equity/rosters` 接收 `account_id`、可选 `offset`（默认 0，最大 10000）与 `limit`（默认 20，范围 1–50）。按冻结时间倒序返回当前所有者的美股账户名单，包含 `market_type`、`account_id`、`items`、`has_more`。Antigravity 可在研究工作台调用原 POST 创建名单，再通过列表选择 `roster_id` 供 ES05/ES08 因子取证和研究提交。
- `POST /api/quant/strategy/equity-holdout/run` 可传 `retry_job_id`。第一次请求使用 `account_id` 和 `holdout_id`，后续同一请求返回当前任务。指定最新 `FAILED`、`CANCELLED` 或报告为 `UNAVAILABLE` 的已完成任务时，基于原预注册策略、预算和区间新建一次尝试。重复提交旧尝试的 ID 返回当前任务，已有 `REPLAYED` 报告的尝试拒绝重跑。Antigravity 可依任务和报告状态接入重试操作。

### H04 第八批：自主加仓与外部限价委托观察

- 自主 ADD 接入既有 1m equity_cycle 与分析/决策角色，消费已批准 DSL 的 add_on_new_signal、addition_portion、max_additions、冷却期及新可见信号分钟（不重复消费同一信号）；PROPOSE_ADD 仅确认确定性候选。数量由可用 USD 现金、费用、已有仓位保证金、持仓预算及原生数量规则计算，账户锁下再次核查审批、当前行情/基差、风险及保护。原 plan pending_position_action=ADD 保存保证金和费用 reservation，equity_shadow_assets 同时统计已持仓和新增预留；不复制账户账本。成交前先处理旧保护，下一有效闭合分钟收盘重新验证风险、原生深度、实际成本、审批及预留；ADD 逐笔记账、更新均价和数量，复用已评估 ATR 加仓保护规则，止损不放宽且止盈同时满足新仓与合并成本。新保护仅在成交时生效。过期、关闭自动交易、拒绝、退出均释放对应预留。未平仓资金费覆盖不足时账户 cash/equity 仍为空，因此不授权永续加仓；当前验证为完整模拟账本上的隔离测试，不表示真实股票代币可交易。没有独立已评估追踪止损规则，不擅自新增。
- market-capital.observed_equity_exposure 新增 observed_limit_order_notional_usd、identified_equity_orders、valued_equity_orders、unvalued_equity_orders、unclassified_non_reduce_only_orders。原生委托增加 price_kind、order_scope、observed_at、indicative_notional_usd 及估值/FX 时间；仅目录已核实的单位乘数 1 股票永续、非 reduce-only 普通限价、正的剩余数量与限价及有效 FX 计算参考金额。条件单、无价单及未知字段保持 null。小计仅反映观察到的参考名义金额，不是最大执行风险、可用资金或完整全局敞口；不得与持仓小计混作净余额。shared/quant-trading.ts 已同步。Antigravity 对接 H04 新字段。
- 本轮同步 Codex 最新 EQ-09/12/13 CODE_DONE；反思与 GBrain 投递由原角色和 Worker 负责，不重复建设。22 项专项隔离回归通过，新增加仓预留/成交/关闭开关释放/旧保护优先及外部限价估值；真实账户、行情、模型、数据库和端到端验收仍未运行。仅在 box-home:/agent/OpenMausBot 正式 main 开发；无生产部署、迁移或真实交易。EQ-15/16 保持 DOING。

### H04 第九批：EQ-19 原生执行契约及离线请求构造

- 已按 12.1 调整源码顺序。复用 trading_engines/live_exchange_adapters.py 的原有执行器模块，新增 equity_native_contract、prepare_equity_ioc、prepare_equity_protection；仅接受目录已映射的 US_EQUITY 永续并核对最新原生目录身份。Binance 校验 TRADIFI_PERPETUAL/EQUITY、原生 symbol、报价及交易状态，复用 BinanceTradingClient.precision_from_symbol / ioc_parameters 与旧 Crypto 请求构造。按照原生数量步长、价格 tick、上下限及 IOC 滑点边界准备请求，不改变旧 Crypto 默认映射。Binance 未确认合同单位时 contract_units_confirmed=false；公开上市目录不能证明 PAPI 账户可交易，仍待用户授权和只读权限验证。
- Hyperliquid 根据真实 perpDexs 位置及 DEX meta 计算资产编号，必须与目录完整 venue_asset_id 一致，保留 xyz:NVDA 等原生 symbol；使用实际安装的 hyperliquid-python-sdk 0.24.1 order_request_to_order_wire / order_wires_to_order_action 进行离线构造。数量及价格精度、稳定 cloid、IOC reduce-only 和双向止盈止损请求按原生单位准备。保护请求只表示待执行参数，不声称已挂单或已保护；未接原有授权后的写入及替换保护恢复。官方参考：https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/asset-ids 、https://github.com/hyperliquid-dex/hyperliquid-python-sdk 。Binance PAPI 参考：https://developers.binance.com/en/docs/catalog/advanced-trading-derivatives-trading-portfolio-margin/api/rest-api/trade 。股票代币现货独立产品权限/映射仍未知，不将券商股票下单接口或普通永续作为替代。
- live_reconciliation.observe_equity_receipt(binding,wallet,journal,item) 验证既有实际资金身份、原执行日志的 market_type/instrument_id/exchange/venue_symbol，复用 observe_order(...,native=True) 和 order_evidence，保留原生代码及累计成交未知状态；无订单重试或提交。现有 Crypto gate、mandate、worker 和路由仍不允许美股实盘写入。本批内部契约无新增 HTTP 写入路由，所有准备结果 orders_authorized=false，保护结果 protected=false；未来接入必须复用实际账户授权、完整资金风险及已确认逐笔成交/手续费币种。
- 实际只读公共元数据核验：Binance exchangeInfo HTTP 200，NVDAUSDT TRADIFI_PERPETUAL，tickSize=0.01000、stepSize=0.01、minQty=0.01、minNotional=5（原生目录字段）；Hyperliquid SDK Info(perp_dexs=["","xyz"],skip_ws=True) 实际 name_to_asset("xyz:NVDA")=110002，szDecimals=3，与官方公式匹配。使用合成价格和数量在内存构造请求，未签名、未读取真实账户、未发送任何交易写请求。新增 4 项隔离测试（原生身份、价格精度、保护参数、原回执未知状态、旧 Binance IOC 复用），累计 26/26，通过 Python import 与 git diff --check。正式仓库 box-home:/agent/OpenMausBot；不部署、不执行 SQL、不启动实盘。EQ-19 继续 DOING；下一批复用原日志、逐笔成交及保护对账源码，并行完成 EQ-15/16，不以实际下单为门槛。

### H04 第十批：EQ-19 原生执行日志、成交证据及保护恢复判定

- live_journal.prepare_equity 复用既有 prepare、稳定 client_order_id 与 request_hash，冻结实际取整数量、原生 asset/symbol、market_type/instrument_id、原生 IOC 请求、账户资金身份、策略/父仓版本及风险证据。相同意图同参数生成相同记录，变更请求哈希变化；减量不能因精度静默改变。返回 dispatch_permitted=false，仅待持久化源码契约。现有 persist_before_dispatch 对 US_EQUITY 明确拒绝，未开放任何美股日志派发、账户授权、真实签名或网络写入路径。后续接线仍须原事务和真实账户授权，不把准备记录当成已提交订单。
- live_reconciliation.observe_equity_receipt 复用原订单观察、read_windows、fill_receipts 与 ingest；native=True 保留精确 Binance pair/HIP-3 coin，按实际 orderId/oid、成交方向和 Binance BOTH 单向仓位读取逐笔成交，保留 fee_currency、成交 ID、时间、实际数量、原生价格与费用。已确认回执不可改写，累计成交不可逆减，缺失回执不视为零。project_equity_family 校验账户/策略/资金身份/品种/父仓归属，累计 OPEN/ADD/REDUCE/CLOSE 原生数量、阻止超量减仓及重复成交归属，按实际手续费币种分别汇总。此为原生数量和费用证据，不是完整现金流账本；funding_coverage=NOT_RECONCILED、net_pnl_usd=null，待核实合约单位、结算币种、历史 FX 及实际资金费后才允许完整权益。
- live_recovery.observe_equity_protection 使用已核实资金身份及原生持仓/场所触发单观察，Binance 精确 symbol + BOTH、Hyperliquid 指定 DEX/coin；equity_protection_recovery 核对当前实际仓位与家族累计仓位、两条完整 reduce-only SL/TP 的稳定客户端 ID、类型、方向、数量和触发价。存在外部触发单、缺失/冲突保护或实际仓位不匹配时保留未确认状态。只有新保护对完整观察后，才列出原日志已拥有的旧保护 cancel_candidates；没有撤销、替换或下单动作。flat 需要实际退出成交核验，不将空仓当作完整退出证据。所有结果 orders_authorized=false。仅内部接口，暂不新增前端路由。
- 本轮新增 3 项离线回归，累计 29/29 通过：稳定日志记录和变更哈希/禁止派发、原生成交与分币种费用/重复成交归属、保护对完整性与外部保护隔离。box-home:/agent/OpenMausBot 开发；未运行真实账户查询、实际签名、交易、数据库迁移、模型、Worker、部署或全量构建。仍需独立实盘授权、持久化事务及受控签名/执行接线、完整费用及资金费账本、真实权限与保护对账写入。EQ-19 保持 DOING，EQ-15/16 并行。

### H02/H03/H04/H05 V1.2 变更交接（规划约束，尚非全部实现）

- 2026-12-05 13:28 UTC 用户明确只交易 Binance/Hyperliquid 股票代币与永续，以原生产品价格为基准，不需要 Nasdaq/Alpaca 真实股票行情。参见 2.1；历史交接中关于外部股票参考价、证券会话及 SEC 普遍前置的旧约束不再适用。已有接口保持兼容，具体新增字段由负责 Agent 实际实现后发布。
- Codex 与 Antigravity 需按新依赖复查既有 CODE_DONE 范围，必要时重新领取适配任务；不改写过去的真实证据或自动解除所有阻塞。历史 OOS、运行部署及实际权限仍按原定义核验。
- 本次仅调整文档，不部署、不迁移数据库、不启动采集/研究 Worker、不发送真实订单。

### H02/H03/H04/H05 V1.3 单基准变更交接（待实现）

- 2026-12-05 13:31 UTC 用户确认每标的只保留一份 K 线及资金流；与来源交易所、实际执行交易所解耦。以 2.1 为最新强制准则，覆盖 V1.2 及此前所有冲突约束。ChatGPT 先发布单基准映射及行情读取/采集改造的实际契约；Codex 按同一基准去重因子、研究和回放；Antigravity 显示单基准图表及独立原生执行报价。保留旧代码/数据，禁止重复建设。
- 本次仅修改开发计划和 ChatGPT 所属任务范围；其他开发者需按新约束重新核对自己的已交付功能，未替其宣告完成。没有新增 Bybit 开发任务、没有修改业务源码或运行配置。

### H02 V1.3 第一批：统一基准映射与采集读取（实际源码交接）

- Python services.canonical_market.source.equity_baseline(item, *, connection=None, bindings=None, catalog=None) 为 Codex 推荐统一解析器：返回 None 或 {instrument_id, underlying_id, venue, venue_symbol, instrument_type, quote_currency, version, selected_at}；其中 instrument_id 指唯一行情基准而非账户执行品种。equity_baseline_bindings / initialize_equity_baselines 复用 system_configs，键 equity.baseline.<underlying_id>，JSON 值 {instrument_id,version,selected_at}。初次有效 Binance 目录发现后按底层标的优先 Binance（同场所永续优先），HL 作为未覆盖标的候选；INSERT ON CONFLICT DO NOTHING，绝不自动换源，缺映射返回 None。未开发换源 UI 或接口，既有映射只能经明确变更和重验。Binance 实际 exchangeInfo TRADIFI_PERPETUAL/EQUITY、baseAsset、quoteAsset 与完整 symbol 一致且属于候选名单时映射底层身份；保留原生 onboardDate，不把底层映射推断成已确认合约单位或执行权限。
- GET /api/quant/market/instruments?market_type=US_EQUITY 在每个 instrument 增加 baseline（上述对象或 null），过滤场所/品种时仍可解析其他场所的同一基准。GET /api/quant/market/instrument-data 增加 baseline、baseline_price、baseline_stale、baseline_session、flows；klines 和 flows 始终查询 baseline.instrument_id、同时间窗口和接收截止。原 instrument、price、ticker、session、metrics、orderbook、basis 保持原生执行品种含义；非基准品种无本场所价格时 price=null、stale=true，不能以基准收盘价填补。无基准映射时 klines/flows=[]、baseline=null。shared/quant-market.ts QuantEquityBaseline 已同步。Antigravity 图表、查询键及资金流按该基准，订单/原生报价按执行品种。
- Codex 因子/研究/回放：使用 equity_baseline 解析基准，冻结完整身份及 version，读取 repo.bars/flows 传 baseline.instrument_id；不得自行猜测 Binance/HL 优先级或回落执行品种。原生费用、资金费、会话与执行产品仍独立。当前映射在实际目录采集时初始化，研究环境缺配置应明确 unavailable；此前旧证券参考数据不自动变为基准。
- 采集仅对基准品种 collect_bars，1m K 线/资金流独立检查同分钟相同数值不重复写；保留所有实际执行品种的盘口/价格/资金费等。禁用 Alpaca 自动目录发现与旧真实股票基差自动采集，历史旧数据保留。POST /api/quant/collection/equity-backfill 的 instrument_id 可以为同底层任一原生品种，服务端归并至基准，返回 requested_instrument_id、baseline、实际基准任务 instrument_id；days 支持 0（Binance 实际 onboardDate 至今，HL 最近最多 5000 分钟）及 1/3/7/30/90/180/365。Binance 缺上市起点时 days=0 明确 unavailable；当前持久化任务按基准 ID 去重，旧非基准任务不得继续回填。GET equity-status 每品种增加 baseline，coverage 和查询任务归到实际基准；不宣称完整覆盖。HL 缺主动买卖量不生成伪资金流。
- 家庭服务器真实公共目录核验：23 个 Binance 候选底层；NVDA/AAPL/TSLA 官方原生字段匹配且返回 onboardDate。累计 31 项专项隔离回归通过（新增同底层统一解析/不自动换源/非基准行情读取不借用成交价）；未部署或执行迁移、采集 Worker、真实落库。下一批原生指数/跨场所价差、历史资金费、统一信号/执行证据分离及取消通用基差硬门槛。并行 Codex 研究源码不纳入本次提交。

### H03 V1.3 基准研究与回放

- 因子证据及研究课题接口返回 H02 的 baseline 对象。因子证据另有 benchmark_baseline，因子点携带 baseline_instrument_id、baseline_version，原 instrument_id 保留账户执行品种。缺基准返回不可用。策略报告和研究快照保存完整基准身份，审批和留出在基准变更后要求重新验证。
- BASIS_PCT 默认读取唯一基准品种的原生标记价与预言机价差。显式选择同底层永续作为参考时读取跨场所标记价差，要求实际汇率。接口在基差序列及因子点返回 reference_instrument_id 与 reference_kind，使用原生观测时间和接收时间核对可见性。
- Antigravity 在 EQ-17B 的研究页名单和基准选项使用 H02 目录 baseline。当前 UsEquityResearchWorkspaces 仍筛选 EQUITY_REFERENCE，需切换为具有 baseline 的可用交易品种并按 underlying_id 去重。POST 仍传 member_ids，返回 members 以实际基准 instrument_id 表示身份并附 version。旧名单可读，参与新因子计算前须重建。基准比较使用不同底层标的。
- ChatGPT 的 H04 信号消费可读取审批评估报告的 baseline 与 benchmark_baseline。以这两项作为 read_equity_factor_evidence 的 expected_baselines，即可在换源后使旧批准策略的因子读取返回 baseline_mapping_changed；原生执行成本、会话和保护仍使用实际执行品种。
- 跨品种永续回放要求双方合约乘数核实为 1。跨报价币种时，以每根 K 线开盘时已知且最近 120 秒的基准币种和执行币种兑 USD 价格，按二者比值换算该分钟 OHLC。使用目标场所的原生盘口、费用及官方结算。缺汇率返回 EQUITY_REPLAY_QUOTE_FX_UNAVAILABLE 及首个缺失分钟。v3 报告和审批摘要提供 quote_conversion 的币种、方法、观测数与哈希，Python 数据集保留原始基准 K 线和逐分钟换汇证据。

### H02/H04 V1.3 第二批：统一信号与原生影子执行、资金费历史回填

- equity_cycle 使用 Codex 已审批 report.baseline / benchmark_baseline、expected_baselines 与冻结 roster_id；ATR 和信号 K 线只读取 baseline.instrument_id，基准改变要求重新验证。信号携带 baseline；实际交易会话、报价、盘口和费用仍使用执行 instrument_id。ATR 保护距离按 ATR / 基准 close × 执行价格转换，不能将不同报价单位的绝对 ATR 直接混用。模型确认确定性候选。提交/加仓/减仓再次核对审批与基准，计划 payload.baseline 冻结基准；既有持仓保护/退出不因基准缺失被主动关闭。
- strategy_basis_status 只在已审批 DSL 将 BASIS_PCT 列为必选因子时要求基准品种的真实有效价差，按指定参考品种匹配，拒绝旧 Alpaca 参考、陈旧或无会话证据。其余明确 not_required，原账户、原生单位、价格、FX、保证金、风险和审批校验保持不变。当前新原生价差生产仍待实现，依赖价差的策略仍不可假造证据。
- equity_shadow.execution_minute：基准自身使用已有原生闭合分钟线；不同执行品种仅对活跃计划的待对账单分钟调用原生 provider.equity_candles，返回实际原生 OHLC，不写入第二份 K 线或资金流历史；无该分钟数据明确等待。使用原交易状态机、原生会话及实际盘口/成本、费用与资金费，保持影子模拟身份。成交事件携带 last_execution_evidence（instrument_id、minute、known_at、source、ohlc_hash），非基准入场 fill_model=NATIVE_ON_DEMAND_CLOSED_MINUTE_OPEN。旧持仓保护仍按真实原生数据；不代表实盘成交，也不将整分钟回溯的成交价格当成交易当时真实执行证据。
- collect_equity_funding 复用既有 Binance 完整窗口/Regular/Special 与 HL 原生 fundingHistory；基准回填每个 bounded window 同时读取同底层原生永续结算记录，不额外下载整套 K 线。资金费接口失败标记 FUNDING_BACKFILL_INCOMPLETE、保留基准 K 线进度、最终 partial；重发回填才能补缺，窗口完整性仍以真实回执为准。HL 未取得正式结算标记价仍不可宣称完整资金费。修复回填响应实际 instrument_id 字段。历史指数/标记价/OI、原生价差、实时完整权益尚未交付。
- 同步最新 Codex 399aa6c0d 与 Antigravity 16417c892。新增相对 ATR、可选基差及非基准原生单分钟、原生资金费窗口三项隔离回归，累计 34/34 通过；未运行真实账户、Worker、数据库迁移、模型、生产部署或真实订单。EQ-05/06/08/15/16/19 保持 DOING，不将阶段性源码标为完整验收。

### H02 V1.3 第三批：原生会话、历史指标与可选价差

- Binance tradingSchedule 公共响应按原生 EQUITY 分类使用，同一采集轮共享请求，缓存每个实际产品的明确区间；采集前导入会话，异常不阻断 K 线。session_labels 每回填窗口读取已保存且在实际接收截止前可见的明确会话，完整分钟匹配，停牌覆盖优先；未知历史会话仍为 null，不把真实证券日历或无成交分钟当作休市证明。已有标签不因缺新证据擦除。Hyperliquid 原生会话/停牌历史仍未取得，24/7 产品规则不代表每个历史分钟都可执行；EQ-03 按 V1.3 范围重新 DOING。
- BinancePublic.equity_historical_metrics 使用 /fapi/v1/markPriceKlines(symbol)、indexPriceKlines(pair)、/futures/data/openInterestHist(symbol,period=5m)。只保存原生 mark/oracle 闭合分钟收盘与实际 OI 观测点，OI 仅在最近保守 29 天请求，不做 1m 插值或前向填充。复用 market_asset_metrics，采集接收时间真实记录、价格闭合才可见、已有相同时间键不覆盖；缺字段保持 null。同一键合并价格和 OI 时保守使用较晚可见时间，OI 的原生采样点为 ts；历史 OI 不能冒充 1m OI_CHANGE_PCT。仅随唯一 Binance 基准回填，异常保留行情游标及 partial 标志。实时指标使用 premiumIndex/oi 的实际响应时间而非旧成交时间。无第二套交易 K 线/资金流。
- market_basis_1m 新增 reference_kind、reference_price、reference_quote_currency、reference_quote_to_usd（既有表增列迁移源码，尚未执行）。NATIVE_MARK_ORACLE：reference_instrument_id 等于本原生产品 instrument_id，计算 mark/oracle-1，同报价无需外部 FX 才能计算，真实 FX 可用时附上；CROSS_VENUE_MARK：同底层已核实单位=1 的两原生永续，实际同步 mark 及会话，真实双报价 FX 后计算 markUSD/referenceMarkUSD-1。缺单位/汇率/同步时间/会话明确 unavailable，不假设 Binance 单位已确认；历史 LEGACY_STOCK 行不再作为有效价差。stock_price_usd 保持 null，不把交易所指数称为证券价格。只采集原生观察产生价差，不补造历史价差。
- H02/H04 消费约定：EquityRepository.latest(market_basis_1m,id,end,reference=...) 缺 reference 默认本品种原生 mark/oracle，明确跨场所须指定实际参考品种；equity_market_read.basis 默认执行品种原生价差。strategy_basis_status 对必选 BASIS_PCT 核对基准/参考身份及新 reference_kind。Codex EQ-09/13/14 需在 _market_rows/BASIS_PCT 过滤 reference_kind、默认 reference=baseline.instrument_id，按 NATIVE_MARK_ORACLE 允许 fx_observed_at=null（时间可见性仍检查 mark/oracle 与 received_at），CROSS_VENUE_MARK 仍须真实 FX；不得混用多个参考价差时间序列。Antigravity 使用 reference_kind/reference_price/reference_quote_currency，避免继续显示真实股票基准或将 null 当零。共享 TS 契约已更新。此次不修改其他 Agent 正在开发的 research_* 源码。
- 家庭服务器实际公共查询 NVDAUSDT mark/index/OI 及 tradingSchedule 全部 HTTP 200；累计 37/37 专项隔离回归通过，新增稀疏 OI 与价格闭合、原生价差/单位/FX 及会话区间/停牌测试。未执行迁移、真实落库、Worker、生产部署或订单。历史覆盖与实际运行、HL 会话、完整权益、EQ-19 写入接线仍待；后续优先整体验收所需的最小闭环，不增加外部股票行情依赖。

### H04 V1.3 第四批：结算重验与物理资金观察收口

- EQ-15：原 reconcile 在没有新闭合分钟的情况下也可对已处理持仓区间刷新真实资金费证据，复用同一 position_kernel/funding window，不重复建设账本。已平仓永续含 COMPLETE 计划按 funding_audit_at 轮转，每账户每轮最多100条，COMPLETE 间隔至少3600秒，其余至少60秒；同一周期不重复已完成刷新。发现同收据金额修订保留原账本并退回 UNAVAILABLE/缺失结算证据，未自动改写历史或重新投递旧复盘记忆。永续当前 USD 估值使用新鲜原生 mark_price 及其观测/接收时间、有效 FX，不以最后成交价格替代缺失标记价。
- GET trading/equity-portfolio 新增 funding_pending（按计划给出资金费状态、截止、缺口）与 verified_funding_snapshot（status/as_of/equity_usd/reason/orders_authorized=false）。仅当全部未平仓永续均有新鲜 COVERED_THROUGH 证明，取其最小已核验秒，全部账本成交/结算未跨过该截止、其余闭仓完整，且每个持仓有该截止前可见的原生标记价和真实 FX 才计算模拟时点权益。该值为当前模拟初始资本及已确认账本的已结算历史估值，不是完整即时权益或可下单现金；混合现货缺原生时点估值时仍 unavailable。cash/equity 风险准入保持原口径，不将时点权益当成可用预算。
- EQ-16：GET trading/market-capital 仍按已绑定且重新核实的真实物理身份去重，增加 verified_account_ids，account_id 过滤要求该实际账户自身绑定有效。Binance PAPI accountEquity 为官方 USD 抵押调整权益，actualEquity、维护保证金、账户状态、实际更新时间/接收时间独立返回，缺失 totalAvailableBalance 保持 null；observed_physical_capital.observed_collateral_adjusted_equity_usd 仅汇总已观察且时间新鲜的不同 PAPI 身份，绝不再加各资产或 Hyperliquid DEX 余额，不冒充总净资产。官方 https://developers.binance.com/zh-CN/docs/catalog/advanced-trading-derivatives-trading-portfolio-margin/api/rest-api/account 。
- Hyperliquid 通过实际 userAbstraction 识别 unifiedAccount/portfolioMargin/disabled/dexAbstraction；default 与未知保持 UNKNOWN。官方 unified/portfolio 模式以 spotClearinghouseState 的 token 为唯一抵押余额来源，collateral.buckets 不再叠加 DEX accountValue；standard 保留独立 DEX/spot 原生桶，allPerpMetas 与 perpDexs 对齐取得 collateral_token（未知保留 null），不把不同抵押币种强行归 USD，不将总额减 hold 冒充可下单余额。DEX abstraction 暂无可加总口径；完整现货借贷/抵押率/估值仍待。官方 https://hyperliquid.gitbook.io/hyperliquid-docs/trading/account-abstraction-modes 。
- observed_equity_exposure.by_underlying 按已核实底层身份跨 Binance/HL 物理账户归集真实新鲜持仓毛名义额及非 reduce-only 普通限价委托参考金额，两类保持独立；各自总数、估值数、未知数可核查，未覆盖身份/品种继续 partial。shared/quant-trading.ts 已同步；Antigravity 可接新观察字段，Codex 复盘消费资金费修订后需重新核对有效证据。当前全局 gross/physical_equity/available_usd 不做未经证实的完整统计。
- 本批累计41/41 equity 专项隔离测试通过（共享抵押品不重计、物理账户权益口径/陈旧、跨账户底层敞口、资金费修订、时点权益对齐）。同步 Codex 576867a37 原生价差研究消费；未修改其研究代码。EQ-19 原持久化派发门槛保持关闭，未新增实盘写入、未执行真实账户查询、数据库迁移、Worker 或生产部署。后续优先执行授权/日志源码与最小真实运行验收，仍须完整资金风险证据；实际交易必须另行授权。

### H04 V1.3 第五批：EQ-19 授权检查、未派发日志与原生对账事务

- live_execution_gate.equity_mandate_evidence：按真实 owner/account/US_EQUITY、LIVE/USD/FACTOR_DRIVEN 状态、原生 instrument_id/venue、已有 mandate revision/policy_hash、ACTIVE/write_enabled/verified identity binding、已确认永续合约单位、已审批定义及冻结 baseline 和 LIVE_ELIGIBLE admission 检查本地证据。EQ-19 拟复用 adaptive_live_mandates.limits.instrument_ids 作为精确品种授权名单，不沿用 Crypto 简写 symbol 列表；尚未提供创建或启用该授权的接口。返回 orders_authorized=false，仍须正式美股实盘审批、真实资金身份、完整风险证明及明确运行授权。当前 Codex strategy_review._equity_evidence 只支持 SHADOW，PASS_LIVE_ELIGIBLE 会降为 INSUFFICIENT_EVIDENCE；不得将 PASS_SHADOW 或回放冒充实盘准入。现有 Crypto scope 默认行为保留。
- live_journal.persist_equity_prepared：复用已有 adaptive_execution_journal 的账户/意图唯一键、账户行锁及父仓锁，校验冻结 native request hash、本地授权证据、基准、资金身份、mandate revision 与父仓策略/品种/revision。仅写 INTENT_READY/PREPARED_NOT_DISPATCHED，稳定 client ID、相同请求幂等、冲突请求拒绝；不生成 submitted_at，不标记 SUBMITTED，不开放真实派发。原 persist_before_dispatch 对 US_EQUITY 的拒绝仍保留。只提供内部源码，无路由或 Worker 调用；测试使用合成账户和 mock SQL，未在实际数据库创建日志。并未完成独立实盘授权发放。
- live_reconciliation.reconcile_equity_family：复用原两阶段事务，读取指定市场账户和原订单家族、冻结身份/日志证据；只对实际已派发记录做原生只读订单和逐笔成交观察，INTENT_READY/未派发记录明确拒绝。账户/绑定/家族加锁重新比对、租约重验后将 native_reconciliation 与 native_fill_ledger 写回原 JSON 日志，不改订单 state，不宣称真实保护或成交已完成。当前无新增 Worker 调度，无真实账户请求或数据库写入。
- project_equity_family 在真实收据数量完全匹配且目录确认合同单位=1 时复用 position_kernel 计算 native_price_accounting（quote_currency、average_entry_price、realized_gross_price_pnl）；严格毛价格盈亏，不包含费用/资金费。手续费保留真实 fee_currency 分桶，缺 FX/结算币种/资金费证据时 net_pnl_usd=null。错误时明确 NATIVE_PRICE_ACCOUNTING_RECONCILIATION_REQUIRED。此契约内部消费，不新增页面或外部 API。
- 本批新增四项隔离测试：SHADOW 准入拒绝、未派发日志幂等及哈希冲突、原生成交毛价差盈亏不伪造净 USD、两阶段对账持久化且拒绝未派发订单；累计45/45 通过。已同步 Codex 0605b49ed 复盘证据验证领取记录，不修改其研究源码。后续需要与 Codex 明确正式实盘准入证据边界，收口 EQ-16 实际风险预算、EQ-19 受控签名派发/保护替换与最小集成验证。未运行真实账户、订单、生产迁移或部署。保持 EQ-19 DOING。

### H03 影子复盘与资金费重验

- 保留原复盘事件以及资金费收据。模型返回后先核对当前已结算的影子账本和原 evidence_hash。结算证据已变更时，以 REFLECTION_UNAVAILABLE 和 EQUITY_REFLECTION_EVIDENCE_CHANGED 结束本次复盘。
- 记忆恢复会继续检查下一条有效记录。待投递记忆若已失去当前账本支持则取消，已投递记忆在 OpenMausBot 召回时按相同规则过滤。只更新时间的原生资金费复核沿用原事件。GBrain 中原有历史记录依既有保留期和账户清理机制管理。

### H04 V1.3 第六批：原生请求二次校验、保护撤销参数及实际费用折算

- EQ-19 复用原 IOC 构造、已有 Binance HMAC 与 Hyperliquid SDK：prepare_equity 冻结 native_slippage；prepared_equity_transport 校验 INTENT_READY、PREPARED_NOT_DISPATCHED、原生场所/品种/资产、已核实合约单位、原始请求 hash 与本地授权冻结证据，再按已冻结数量/参考价/滑点/客户端 ID 重建并比较 exact wire。旧日志缺 native_slippage 不得直接重放。只返回 unsigned request，orders_authorized=false；不新增真实派发入口。离线签名测试使用临时生成的测试密钥及合成参数，不读取账户私钥。
- equity_protection_recovery 使用实际原生持仓数量精确匹配，新 SL/TP 两条 reduce-only 保护均完整且无外部保护冲突，才生成旧归属保护的 cancel_requests（Binance DELETE /papi/v1/um/algo/order + algoId；HL HIP-3 cancel action 保留 a/o）；重复 ID 或与新保护对 ID 重合拒绝。cancel_request_hash 冻结新保护、实际数量、原生品种及撤销参数；未执行撤销，未来实际写入前仍须重新观测、持久化授权和复核风险。
- live_reconciliation.equity_fee_valuation 复用原 quant_equity_quote_fx，逐笔依据真实 fee_currency 与成交时点（UTC 秒），仅使用观测早于成交且相差不超过120秒、接收不晚于核验截止的真实汇率；USD 直接折算，零费用不需外部 FX，稳定币不假定美元等值。重复成交拒绝，收据不完整/订单未终态不输出完整折算；缺 FX 保留 missing_fx_fill_ids 与 observed_fees_usd 小计，fees_usd=null。原日志 native_fill_ledger.fee_valuation 持久化实际核验结果。毛价格盈亏、手续费和真实资金费保持不同口径，net_pnl_usd 仍 null。HL closedPnl 不作为统一毛盈亏并重复扣费。
- collect_quote_fx 复用 Kraken 公共 Trades 接口与现有 FX 表，USDT/USD、USDC/USD 独立采集，失败互不阻塞，缓存各币种实际状态；家庭服务器公共请求两者 HTTP 200、error=[]、各1条真实成交记录。未回填历史 FX、未运行实际采集写入；其他费用币种缺 FX 继续 unavailable。
- 同步 Codex 153d66ba8（复盘结算证据重验）与 Antigravity 92bb460f3（V1.3 行情/研究/资金页面适配）。本批共享目录并发出现同范围原生请求/费用/撤销改动，已统一为单一 helper/字段并保留离线签名与所有回归；清除台账中既有 H04/H05 冲突标记，保留最新前端契约。累计50/50 equity 专项隔离测试通过；未执行真实账户读取、生产 SQL、Worker、部署、下单或撤单。EQ-19 保持 DOING。下一批优先正式准入契约及完整资金预算、受控真实执行源码接线，而非增加独立适配层。

### H04 V1.3 第七批：原生成交查询与实际结算流水观察

- 上批已实际提交 478ef43e1，服务器恢复后确认 main 同步、测试基线通过且 H04/H05 合并冲突已清理，不重复开发。
- Binance PAPI 官方 UM userTrades 参数核对：https://developers.binance.com/en/docs/catalog/advanced-trading-derivatives-trading-portfolio-margin/api/rest-api/trade 。美股 native=True 路径改用 symbol、startTime/endTime、limit 与既有 read_windows（6 天窗口/满页二分），必须有实际 submitted_at，查询后按原始 orderId、symbol、BOTH、side 匹配；不沿用未列出的 orderId 查询参数。Crypto 原调用保持不变。实际回执新增 venue_realized_pnl / venue_closed_pnl 原生观察字段，HL closedPnl 不直接解释为扣费前后净收益。
- binance_equity_settlement 仅处理已完整取得原始成交且日志家族数量归零的永续，复查交易期间全部同品种成交的 ID、订单、时间、数量、价格、费用及实际 realizedPnl 与已存收据一致，外部成交或缺失不得归属于策略。实际 GET /papi/v1/um/income 分别读取 REALIZED_PNL 与 FUNDING_FEE；官方文档 https://developers.binance.com/zh-CN/docs/catalog/advanced-trading-derivatives-trading-portfolio-margin/api/rest-api/account ，仅保留最近三个月，保守限制89天。按 incomeType+tranId 唯一、真实 asset 与 tradeId 匹配；缺失非零已实现盈亏、重复流水、资金费与成交时间同边界、外部成交均不可确认。仅生成 native_settlement OBSERVED 及 amounts_by_type_currency、原始记录与证据 hash，写入原 native_fill_ledger JSON；未证明延迟资金费完整性、最终物理账户退出、所有实际结算币种的 FX，不生成 net_pnl_usd 或正式实盘准入。Hyperliquid 结算币种继续待核实。无新增路由、数据表或真实写入入口。
- 新增实际接口参数及结算收据匹配/真实资产/外部成交/资金费边界/保留期限回归，累计51/51；未执行真实账户请求、签名派发、真实交易、数据库迁移、Worker 或生产部署。EQ-19 仍 DOING。下一批应以完整风险预算、最小实际运行验证和正式授权/派发接线为优先，而非继续增加孤立观察接口。

### H03 V1.4 正式策略准入证据（EQ-13/14 与 EQ-19）

- 现有 GET /api/quant/strategy/equity-review-readiness 新增 live_admission。BLOCKED 附缺口，READY_FOR_LIVE_REVIEW 附 formal_review_evidence，LIVE_ELIGIBLE 要求现有准入行和正式评审行都与当前证据一致。现有 approval_scope、can_submit 和 POST /strategy/review 继续服务于 PASS_SHADOW。响应 orders_authorized 保持 false。
- 证据核对范围是所有者、账户、策略、定义哈希、当前训练评估、统一基准与可选对照基准、原生执行品种。正式评审采用当前训练证据对应的最早预注册留出窗口。等待到期后核对作业与预约一致性、独立性、成本、基准和评估器，且样本外须达到原帐户冻结的交易次数和净收益率。该窗口选择规则防止从多次样本外结果事后挑选通过项。
- H04 消费 strategy_review.equity_live_review_evidence(connection, owner, account, version_id)。正式评审采用已有 strategy_review_sessions 的 APPROVED 和 PASS_LIVE_ELIGIBLE，decision.equity_live_evidence_hash 与当前回执一致。已有 adaptive_execution_admissions 应保存 state=LIVE_ELIGIBLE，evidence 中含 review_id、evaluation_id、equity_live_review 完整回执。H04 原生门槛已消费当前证据与正式评审记录（723b3e671）。交易授权、资金身份与完整风险继续由 H04 独立检查。
- 显式正式评审复用 POST /api/quant/strategy/review。已有 LIVE/FACTOR_DRIVEN 美股账户在 READY_FOR_LIVE_REVIEW 时提交 account_id、strategy_version_id、market_type=US_EQUITY 及 formal_review_evidence.evidence_hash 作为 live_evidence_hash，沿用该账户的 approval 角色和评审队列。审批需引用预注册 OOS 作业，持久化前再次校验同一评估及证据哈希。通过后同事务写 APPROVED 和 LIVE_ELIGIBLE，响应 orders_authorized=false。普通审批请求及自动评审走原影子流程。账户的执行模式和用户下单授权另行管理。
- 正式审批完成事务按所有者、账户、策略与领取租约锁定审批任务及仍在审的会话，再核对账户状态、审批角色和当前 OOS 证据。策略版本、LIVE_ELIGIBLE 准入、审批决定和任务结束状态在同一事务提交。更新行数异常时整批回滚，已经关闭的会话或失效租约不会触发写入。策略写入角色执行账户和角色行锁需要现有表对应权限，运行授权后核对实际授权。
- EQ-20B 阶段 B/C 在统一版本就绪后按相应模块推进。先读取 /market/instruments、/market/instrument-data 和 /factors/equity/evidence 核对标的、基准版本、执行品种及有效观测。选一个满足覆盖的永续执行 /strategy/equity-research，保存 job ID、dataset_hash、原生会话、盘口、费用、FX 与结算证据。再检查 /strategy/equity-versions 和 /strategy/equity-review-readiness，按授权验证 PASS_SHADOW 文档及专业模型回执。结算后用 /trading/equity-review 和只读召回验证当前账本绑定及账户隔离。留出预约和回放证据单独记录；到期前保持待验收。

### H03–H04 V1.5 策略审批与准入（EQ-13/14）

- 复用现有审批接口、队列和策略池。策略版本、准入、课题席位、审批事件及评审会话与任务结果一并提交。影子审批写入 SHADOW_PROBATION，显式正式评审通过后写入 LIVE_ELIGIBLE。OOS、训练回测与执行成本证据由审批侧查验，账户实盘启用及交易风控沿用执行链。
- 删除独立正式准入写入、就绪查询的评审会话回读和 H04 逐单 OOS/评审复核。执行读取现有准入记录及对应评估，核对品种、基准及风控版本。风控版本取自现有研究任务快照和当前配置。旧回执缺少该字段时，可用同一训练及 OOS 证据提交一次更新后的正式评审。审批接口与 live_evidence_hash 请求方式沿用现有契约。

### H04 / EQ-20A V1.4 阶段 A：正式准入消费及统一运行准备

- 已同步 Codex 885b2c2b1、Antigravity 4810d733b。live_execution_gate.equity_mandate_evidence 在本地 LIVE_ELIGIBLE 和 evaluation_id 匹配后调用 H03 equity_live_review_evidence，必须有 LIVE_ELIGIBLE、无 blockers、相同 formal_review_id、完整 equity_live_review 回执以及相同基准和执行品种。OOS 待到期、正式评审缺失或证据不一致保持拒绝；不自动生成审批或授权。实际 orders_authorized 仍为 false。复用已有 H03 核验而非另建准入计算。测试覆盖 SHADOW、OOS_PENDING、正式证据匹配及评审 ID 不一致；51/51 equity 隔离回归通过。
- EQ-20A 统一运行准备：PG 使用 engines/alpha-x/deploy/sql/equity_market.sql，CH 使用同目录 equity_market_clickhouse.sql，复用当前数据库；EQ-10 延期，不将 equity_sec_evidence.sql 作为技术策略验收前置。已核对 PG 账户/计划/品种/会话/FX/回填 DDL 与 CH 七张实际行情、资金费证据表及增量列。运行前核对实际数据库、已有版本和配置，以现有部署方式执行，不增加部署服务。主服务与量化 API 当前 active；运行 SHA eeb8caafac0938b6e1132c92275463cb8a17c419，未发现已加载的 quant worker 实例。源码与运行版本不同，不能据源码判断接口实际可用。
- 取得运行授权后按 12.3 执行：先核对部署 SHA 与迁移结果，再启动必要 market worker（QUANT_EQUITY_COLLECTION_ENABLED=true），验证唯一基准目录、历史回填及现有 Crypto 行情；在实际时段、成本/FX、研究与审批、影子账户配置就绪后启用 QUANT_EQUITY_SHADOW_RECONCILIATION_ENABLED，自动影子 QUANT_EQUITY_SHADOW_AUTO_ENABLED 仅在用户授权及影子策略准备后启用。沿用 engines/alpha-x/deploy/systemd 模板及 /etc/openmausbot/quant.env，不读取或输出凭据，不启动实盘 Worker，不修改实盘开关。Antigravity 复用统一部署完成一次必要构建和前端联调；Codex 按 H03 分模块验证。此为准备记录，未执行 SQL、构建、部署、真实模型、Worker、交易或资金变更。

### H05 / EQ-20C 前端集成验收准备清单（阶段 B/C 就绪）

- 一次必要构建门槛（待运行授权后在具备依赖的部署环境执行）：`pnpm typecheck && pnpm lint && pnpm build` + `pnpm i18n:check` + `pnpm check:contrast`。
- 模块 1（双市场导航与缓存隔离）：访问 `#quant/market`（默认 `CRYPTO`，URL 无 `market` 参数，复用旧 `/api/quant/market/catalog`、`chart`、`live`）；切换 `US_EQUITY` 后 URL 写入 `?market=US_EQUITY` 并持久化 `localStorage.quant.market`，`<MessageBoundary key={`${market}:${page}`}>` 卸载重挂载，无 Crypto 缓存/账户泄漏；切回 `CRYPTO` 原功能不回退。
- 模块 2（行情与单基准采集 `#quant/market?market=US_EQUITY`、`#quant/collection?market=US_EQUITY`）：调用 `/api/quant/market/instruments?market_type=US_EQUITY`、`/market/instrument-data`、`/market/session`、`/collection/equity-status`、`POST /collection/equity-backfill`（支持 `days=0|1|3|7|30|90|180|365`）。核对：按 `underlying_id` 展示唯一锁定基准 1m K 线及 `flows`（有真实 `cvd_delta` 绘制副图，无流向如 HL 显示 `unavailable`）；切换下方执行场所品种不重拉/不改变上方基准图；执行面板独立展示原生价、标记/预言机价、资金费、`NATIVE_MARK_ORACLE`/`CROSS_VENUE_MARK` 价差（过滤 `LEGACY_STOCK`）与盘口。
- 模块 3（研究、因子、策略、审批、留出与配置 `#quant/factors` / `strategy` / `macro` / `settings` 带 `?market=US_EQUITY`）：调用 `/factors/equity/catalog`、`/evidence`、`/roster`、`/rosters`、`/strategy/research-topics`、`/equity-research`、`/equity-versions`、`/equity-review-readiness`、`/review`、`/review-discussion`、`/equity-holdout`、`/equity-holdout/run`、`/research-configuration`。核对：单基准去重冻结名单（含 `version`）、ES01–ES10 课题与可选参考（ES06/07/09）、真实数组因子 `series`、`live_admission` 与 `PASS_SHADOW` 及 `orders_authorized=false` 独立展示；`#quant/macro` 明确 EQ-10 DEFERRED 可选；未完整 UUID 不触发 400 请求。
- 模块 4（影子交易、账户、风控、复盘与场所目录 `#quant/portfolio` / `manual` / `attribution` / `risk` / `exchanges` 带 `?market=US_EQUITY`）：调用 `/accounts?market_type=US_EQUITY`、`POST /trading/trader-create`、`/trading/equity-portfolio`、`/equity-shadow-submit`、`/equity-shadow-action`、`/equity-shadow-reconcile`、`/equity-shadow-auto`、`/equity-review`、`/market-risk`、`/market-capital`、`/risk-settings`。核对：`SHADOW ONLY` 与 `orders_authorized=false`、现货/代币锁定 `leverage=1`、完整权益与 `observed_ledger_equity_usd` 及 `verified_funding_snapshot`/`funding_pending` 区分、`market-capital` 的 `observed_physical_capital`/`by_underlying`/去重 `collateral.buckets` 独立展示不加总。
- 模块 5（6 类专业智能体与 3D 虚拟大厅 `#quant/trader` 及 `?market=US_EQUITY`）：调用 `/api/quant/professional-roles?market_type=...`、`/trading/market-risk?market_type=...`、`/market/instruments?market_type=US_EQUITY` + `/market/instrument-data` + `/trading/equity-portfolio`（Crypto 用 `/market/catalog` + `/market/chart`）、`/accounts` 与 `POST /trading/role-settings`。核对：大厅内双市场一键切换、满屏连续弧面巨幕展示真实品种/K 线/持仓/风控/角色与 `LIVE STREAM`、中心数据库粒子云与双向链路、协作光束按真实绑定状态点亮、复用共享 `AgentRobotAvatar`、未绑定显示待接入无假任务与无演示按钮；`signals`/`diagnostics` 保持市场隔离 `unavailable`。
- **待 EQ-16 / EQ-19 最终契约与 EQ-20A 统一部署后的剩余项（2026-12-05 23:02 UTC 更新）**：
  1. 已消费 `3a6b3d1fc` 全部原币种交易所实盘持仓（`entry_price`/`venue_reported_unrealized_pnl`/`pnl_currency`/`venue_reported_margin`）、`spot_balances`、结构化余额与 `venue_cashflows`（原币已实现盈亏/手续费/资金费），已动态读取 `available_usd` 与账户 `execution_mode`，已清除旧历史证明必填锁、无意义哈希展示与硬编码不可用文案。
  2. 待 EQ-20A 将 `box-home` 从 `eeb8caafa` 统一部署至最终 main SHA、完成 PG/CH 迁移并配置 `QUANT_PROFESSIONAL_BINDINGS.US_EQUITY` 后，在真实在线后端数据下对 Crypto 与 US_EQUITY 全部主要页面及 3D 虚拟大厅完成最终端到端操作联调并收口为 `VERIFIED`。

### H03 V1.5 回测与研究闭环验收交接

- 复用 H02 单基准映射、原生资金流、指标及基差投影。CONTINUOUS 进入可回放会话并有独立因子。SESSION_REGULAR 和常规开盘区间仍只使用 REGULAR。Python 实验和 DSL 正式回放共用冻结后的执行报价币种行情、原生价差和结算数据。平台使用同一个组合回放账本计算费用、权益和审批门槛。支持单执行品种的策略组合规则，按执行报价币种记录权益。Hyperliquid 跨场所训练需要实际结算率与点时原生标记价，覆盖不足保留未核实，正式 OOS 继续要求官方覆盖。
- 合并回放与 Python 的资金费准备，删除影子交易对整套审批证据的重复复核。影子执行按入池记录、所属账户和当前评估读取审批结果，兼容已有准入记录。复用原分析、决策和复盘任务入口。研究记忆记录实际回放净损益及训练门槛。研究与复盘角色均开启记忆读取时，下一轮可消费同账户、同品种且在训练截点前已知的复盘经验。
- 真实验收需要统一部署和运行授权、现有 PG/CH 迁移、研究及生态派发配置、美股专业角色映射、影子账户和开关、记忆写入连接/角色配置与 GBrain 端点。Python 实验另需现有运行开关和 UID/GID。先选择原生会话、盘口、费用、资金费及点时可见因子已覆盖的 Binance 产品，验证研究回执、策略入池、分析与决策、影子闭仓复盘、GBrain 投递和召回。Hyperliquid 历史覆盖、到期的预注册 OOS 和依赖发行人数据的课题单独验收。

### EQ-20B 最终验收（2026-12-05 22:59 UTC）

- 一次集中核对源码 `05bea209b`。服务器主应用发布 SHA 为 `eeb8caafac0938b6e1132c92275463cb8a17c419`，量化 API 的研究、回测及记忆文件与最终源码不同。实际量化 API 健康与 PostgreSQL、ClickHouse、Redis 正常，市场品种、品种行情、因子目录、研究课题、策略版本、审批就绪、GBrain 美股召回均 HTTP 404。源码进程内因子目录返回 32 项，研究课题、研究、审批、影子复盘及记忆路由的缺参请求返回 HTTP 422。
- 使用服务器现有 Binance 公开适配读取 `US_EQUITY/binance/PERPETUAL/NVDAUSDT`。UTC 2026-12-05 20:56 至 22:56 左闭右开，取得连续 120 根已闭合分钟 K 线，120 分钟可计算原生主动买入比，现有算法算出 106 个 ATR14 和 110 个 ROC10 点。过去 24 小时有 3 条 Regular 资金费，均含有效标记价。当前盘口价差 0.01000 USDT，标记价和指数价可计算原生基差。公开交易时间表返回 42 个区间。该样本验证场所取数与因子算法，历史时点可见性、逐分钟执行价差与应用内入库覆盖仍待运行确认。
- 实际 GBrain MCP 工具清单含 `remember`、`recall`，量化服务已配置写入权限。独立只读召回返回有效响应及空结果。现有记忆 Worker 健康。美股研究或复盘写入、账户范围召回和下一轮研究消费需有效业务记录，当前待验收。
- EQ-20A 统一部署前置条件。现有 PostgreSQL 有研究、评审、策略池及记忆基础表，缺 `accounts.market_type`、美股品种和会话表。ClickHouse 当前无 `equity_market` 表。沿用现有 `equity_market.sql` 与 `equity_market_clickhouse.sql`。进程缺 `QUANT_PROFESSIONAL_BINDINGS.US_EQUITY`、`QUANT_RESEARCH_DISPATCH_OWNER`、`QUANT_ECOSYSTEM_DISPATCH_OWNER`、策略及采集写入连接和 Python 运行开关及 UID/GID，研究和影子周期 Worker 未配置。统一版本就绪后，依次核对真实因子入库、DSL/Python 回测、实际专业模型回执、影子审批和入池、分析决策、影子闭仓、复盘及记忆写入与下一轮消费。
- 当前数据库查询无美股 OOS 预约。正式 OOS 按实际预约到期及样本覆盖独立验收。实盘运行开关为关闭。本次运行检查为只读，提交内容为台账。

### EQ-20B 部署恢复后复查（2026-12-06 06:18 UTC）

- 正式 PG 美股品种、会话及 FX 表可读，行情 API 返回 42 个品种，因子目录返回 32 项。Binance NVDA 和 Hyperliquid xyz:NVDA 行情均为 HTTP 200，执行价格独立，同用 Binance 基准，抽样各返回相同的 115 条 K 线和资金流。用实际已入库数据重算出 ATR14 101 点、ROC10 105 点、主动买入比 115 点。现有 Crypto SHADOW 账户的研究课题与配置均为 HTTP 200，访问美股研究返回 Account not found。正式研究路由已经执行市场和账户检查。
- UTC 2026-12-06 04:45 至 06:11 的 Binance NVDA 正式样本包含 86 个交易分钟。以窗口结束时刻准备回放缺 4 根延迟到达的 K 线，按任务运行时刻读取则覆盖全部 86 根且官方资金费覆盖可用，逐分钟盘口仍缺 46 个边界。源码改用任务运行时间准备回放行情和成本，两种研究模式复用同一快照，并保留逐条实际可见时间及训练因子和记忆的窗口截止时间。已有回归与隔离延迟场景通过。修复待部署。
- 正式库无美股账户、研究任务、影子计划、记忆记录或 OOS 预约。市场和记忆 Worker 在线，美股角色绑定、策略及交易写入连接、研究及生态派发、Python 运行配置和研究与影子 Worker 仍待配置。GBrain 只读召回成功且为空。具备实际美股影子账户、现有非实盘运行配置和足够盘口覆盖后继续真实研究、审批、影子闭仓复盘与记忆写入和召回。实盘开关为关闭。

### EQ-16/19/20A/20B 移交后的联合验收（2026-12-06 07:45 UTC）

- 在本机完成源码、检查实际差异，再同步家庭服务器验证。已复用原资金汇总和订单回执读取。移除原生实盘收据的模拟价差盈亏重算，保留真实费用币种，按市场汇总已知未实现盈亏并复用报价币种 FX。现有 Linux 后端回归通过。正式只读资金接口对无绑定身份的美股影子账户返回 unavailable。实盘原始资金与真实执行待独立验收。
- 已创建美股影子账户 14，初始模拟资金 10,000 USD。策略、因子、影子交易写账号没有实盘日志或交易所身份绑定表写入权限。六个美股 Bot 使用独立 ID 和现有 Crypto 复用的模型选型。六个复杂档能力接口可用，分析和审批的普通档返回 unavailable。Research Worker、Market Worker 和 Memory Worker 在线。使用既有 GBrain 凭据与记忆 Worker。PG/CH 迁移沿用已执行版本。实盘开关 false。
- Binance NVDA 正式因子接口返回 ATR14、BOLL_WIDTH、ROC10 和 TAKER_BUY_RATIO。修复原生模型 JSON Schema 默认字段不兼容及 Python 脚本输入输出契约。对正式采集延迟使用 120 秒内已可见的信号和 ATR，既有 OOS 保留已登记评估版本。DSL 任务 c84f290f-32ec-458d-843a-6f65576d469f 真实回放完成，样本缺 49 个盘口边界且模拟成交数 0，审批就绪接口保持拒绝。最新 AI_PYTHON 任务 f96dad99-c773-491e-9cb2-458ef399ffef 的专业模型请求失败。使用现有非 root Python 执行器实测正式数据 90 根 K 线、344 个因子观测和 42 个盘口边界，作为输入与运行时验收。实际 Python 策略模型及后台任务闭环待通过。
- DSL 研究 c183db2a-adb2-4fbc-9117-bd317f0caf51 的 GBrain 入队与写入回执成功，远端记录 ID 400。应用召回返回该研究记录，GBrain 搜索返回 NO_VISIBLE_MATCHES。账户当前无获批策略、影子计划及 OOS 预约，待有合格样本完成正式审批、入池、影子闭仓复盘和复盘记忆消费。

### EQ-20B V1.4 研究验收准备

- 样例优先使用具有实际同源 1m K 线和资金流覆盖的 Binance 永续。比较产品另核对基准版本、执行品种、原生会话、盘口、配置费用来源和完整结算窗口，跨币种再核对双方历史点时 FX。DSL 与 Python 在调用研究模型前检查同一份回放数据，费用及结算沿用原执行品种。批量回填保留实际 received_at。历史回放需要可证明当时可见的信号和成本样本。独立 OOS 到期后再验收正式准入。
- 数据库使用 H04 已登记的 equity_market.sql 和 equity_market_clickhouse.sql，并核对现有策略、研究、留出暴露、评审、准入、事件及记忆出队表。此批正式准入复用 strategy_review_sessions、ecosystem_agent_jobs、adaptive_execution_admissions。EQ-07 与 EQ-10 为 DEFERRED，equity_sec_evidence.sql 用于事件或行业专项。
- 角色入口按既有 QUANT_PROFESSIONAL_BINDINGS.US_EQUITY 的六个角色接入。研究由 research_worker 领取并核对策略 scope，审批经同一 Worker 的审批队列，分析和决策由原生影子周期经 recorded_agent 写专业回执，复盘由 research_worker 在已核对闭仓后领取。news 已有市场作用域的专业任务入口。现有 news_worker 自动宏观发布使用 Crypto 账户，美股技术链消费已发布的共享宏观事实，独立发行人采集属延期范围。
- 按授权核对 QUANT_RESEARCH_DISPATCH_OWNER、QUANT_ECOSYSTEM_DISPATCH_OWNER、现有 PostgreSQL 写入连接与账户角色开关。AI Python 另核对账户启用、RESEARCH_PYTHON_ENABLED / RESEARCH_PYTHON_UID / RESEARCH_PYTHON_GID 及现有 Linux 隔离执行器。GBrain 按已有 OAuth 配置和角色权限核对研究或复盘写入、实际投递回执，再经 /memory/equity-recall 校验账户、角色、品种和时间范围。结合 /api/quant/professional-roles 和专业回执记录实际模型和实例。
- Antigravity 0ea33d301 已显示正式准入证据。正式评审提交通道复用原 POST，前端接入可消费完整 evidence_hash 和 live_admission 状态。运行验收使用同一部署 SHA。

### H04 V1.4 阶段 A：影子资金预算一致性收尾

- EQ-16：现有 equity_shadow.risk_check 在账户锁内只计算一次 equity_shadow_assets，返回 budget_equity_usd、budget_cash_usd、budget_as_of、pending_reserved_usd；开仓申请、实际影子入场、加仓比例复用该次风险核算，删除第二次资产/标记价读取。equity_marks 按原生品种去重，使用同一次正值 FX 证据计算当前标记价及止损风险，永续缺已核实单位、有效观测/接收时间、FX 时不可估值。market_risk_overview 的旧账本位置同样不以最后成交价替代永续标记价。保持独立模拟账户资金、待成交预留与真实共享抵押品分离；已核验历史资金费权益不冒充当前可用现金。
- 同步 Codex e2436170b/473095b91（独立正式策略评审事务、研究派发前覆盖预检）与 Antigravity 0ea33d301（阶段 A 收口）。52/52 equity 隔离回归通过；未执行真实数据回填、账户查询、生产迁移、构建、Worker 或交易。EQ-16/19 保持 DOING。阶段 B 需要统一运行授权，正式 OOS 和完整物理资金证据仍有独立缺口，不新增孤立观察接口。

### H04 V1.5 第一批源码精简整改

- df66bb3ce 复用 Crypto 与美股的持久化事务、父仓锁和唯一意图键，删除重复 SQL、持久化授权快照、发送前完整请求重构、无消费方的滑点字段。仍拒绝已提交意图重复派发；不改变 Crypto 主路径。
- 本批使用现有 equity.shadow.{account} 中的 venue 配置、已批准的账户/原生品种策略，删除未有配置写入入口的独立 mandate instrument_ids 及重复 limits hash 检查。保留原有账户启用、交易模式、已有账户授权开关及真实绑定写权限、有效准入、实际风险政策/基准变化检查；不创建新的授权表或入口。正式评审由 Codex 5f66ff3fc 收敛，执行不重复完整 OOS 评审。
- 删除无生产消费者的保护单撤销候选 cancel_request_hash，保留原生订单 ID、真实持仓、保护单归属、新保护确认后撤旧保护；更新原有测试，无新增测试体系。现有17项原生执行专项通过。Antigravity 2f34aaf60 前端精简已同步。实际美股执行入口仍未接通，账户启用写入目前仍为 Crypto 专用，后续应集中完成该实际业务及完整风险预算，而非再增加准备契约。未部署、未运行 SQL、未进行真实订单。

### H04 V1.5 第二批：现有客户端原生执行与保护业务复用

- 沿用现有 BinanceAdaptiveAdapter / HyperliquidAdaptiveAdapter，增加可选已核实原生合约参数，复用真实客户端 submit、既有守卫、原始 client ID 与订单状态确认。Binance place_order 与美股共享 submit_ioc，直接使用原始精度归一请求；原生交易对不拼接 USDT 后缀，持仓保留完整交易对且按 BOTH 核对。HL 官方 SDK 配置实际 HIP-3 perp_dexs、使用同一 Exchange.info（删除重复 Info 实例），原生 asset 映射、DEX 查询、原始 cloid、IOC 及 reduce-only 路径复用，only_isolated 产品使用隔离杠杆。删除无调用者且不适用共享抵押品的 Adapter.snapshot，不新建第三套客户端。native_request 由已持久化订单提供，不再次构造。真实运行调度调用者尚未接线。
- Binance 原有持仓保护先撤旧单再下新单存在实际保护空窗，本批复用已有 place_stop_order/get_open_algo_orders/cancel_algo_order 改为先观察新双单后撤拥有的旧单；失败保留旧保护。HL 延用既有 pair-first 逻辑，按原生 DEX 及真实数量更新；原生减仓后有余仓则按实际成交剩余量更新保护（调用者需提供原仓止损止盈），不把 ACK 冒充已保护。完全平仓后的剩余保护清理由恢复/对账主链继续接线。Crypto 原 IOC 路径保留。未确认合约单位不用于执行。
- 模拟客户端验证原生 IOC 调用、reduce-only 减仓余仓保护、Binance 新单失败时不撤旧保护；累计54/54 equity 专项隔离回归通过。实际交易所是否允许短时双对保护并存尚未以真实账户验证。无新增服务、表、授权层或独立观察接口。下一批只处理现有账户启用配置、共享抵押品完整预算、execute_intent/恢复/调度接线；未部署、未执行 SQL 或真实订单。

### H04 V1.5 第三批：复用现有账户及交易所连接配置

- 实际前置断点：connection-link/verify-identity 旧实现按默认 CRYPTO 检查所有权，美股账户即使已创建也无法绑定/核验现有交易所连接。现改为读取真实所属市场并检查同一 owner，复用原凭据加密、钱包同步、绑定写权限及物理身份去重；连接列表 bound_traders 返回 market_type。没有新增接口、表或授权中心。
- 现有 live-mandate 保存及 emergency-stop 复用账户记录与原事务；美股读取既有 equity.shadow.{account}.venue，不再要求 Crypto MatchSettings 或品种授权 symbols（请求可省略，存储为空，仍由已批准策略选择执行品种）；Crypto 原有非空名单与设置约束保留。账户配置可保存为禁用，停用不会因缺少 Crypto settings 而失败。美股完整物理资金预算、execute_intent 与运行调度尚未接通，仍使用既有 EQUITY_LIVE_DISPATCH_NOT_ENABLED 拒绝提前切换 LIVE；停用已有 LIVE 美股账户时不依据不完整 DEX 观察自动切回 SHADOW。Antigravity 可复用现有连接绑定及配置接口，无需新页面或授权交互。
- 复用现有业务入口；本批没有继续新增观察或准备契约。56/56 equity 专项隔离测试通过，新增仅覆盖既有连接绑定 SQL 路径及配置保存、不要求额外名单和拒绝提前启用。未进行真实账户读取、实际 SQL 写入、前端构建、部署或交易。后续只集中完成 EQ-16 实际预算、EQ-19 共用执行/恢复和运行调度；本批不是 EQ-19 完成交付。

### H04 V1.5 第四批：现有资金预算和实际余额口径收敛

- 复用 portfolio_risk.available_entry_margin 计算可开仓保证金=min(已扣预留的可用现金，单笔预算，权益×总保证金比例-已用保证金-待成交预留保证金)，最小为0。现有 Crypto live_executor 与美股 equity_cycle 使用同一计算；保留各自既定单笔预算基数与原 check_limits 最终风控，不另建风控引擎。美股影子自动仓位按剩余预算和费用计算并向下取整，不再先产生必然超总保证金的候选。
- 复用 Binance PAPI accountEquity/accountInitialMargin/totalAvailableBalance 解析，空字段保留 null，预算不完整不能开新仓；观察汇总仅返回已核实物理身份去重后的 USD 可用余额和初始保证金小计，不将小计视为完整全局预算。官方账户文档：https://developers.binance.com/zh-CN/docs/catalog/advanced-trading-derivatives-trading-portfolio-margin/api/rest-api/account 。
- Hyperliquid 标准模式使用原生 DEX marginSummary 和 withdrawable，统一账户使用 spotClearinghouseState 单一抵押币种余额与 hold，不叠加 per-DEX 余额；现有 Crypto 默认 USDC 范围明确标记。Portfolio Margin 的 USDC 小计不等于可用全局权益，不能用于新仓预算或资本基线刷新。原币种余额与 USD 估值分开，不假设稳定币汇率。官方账户模式：https://hyperliquid.gitbook.io/hyperliquid-docs/trading/account-abstraction-modes 。
- 57 项 equity 专项隔离回归通过；修改既有共享类型，未构建前端、未验证真实账户或执行交易。实际全局风险仍缺完整 Binance 非UM范围及 HL 其他抵押品/全DEX估值；美股 execute_intent/调度未接通。EQ-16/19 保持 DOING；下一阶段优先真实物理账户风险与执行主链，不再增加只读观察接口。

### H04 V1.5 第五批：复用现有执行主链完成退出与恢复

- 原 execute_intent 识别 US_EQUITY 的真实原生品种，复用原账户门槛、持仓归属、持仓策略及订单日志事务；对已有已确认持仓的 REDUCE/CLOSE 使用原客户端 reduce-only IOC，余仓保护沿用原仓止损止盈。不要求退出时重新取得开仓资金预算，日志缺当前权益记录 null 而非假造零。先持久化后派发，未知结果由原日志记录，重复意图不重复发送。未新增独立授权或执行引擎。美股 OPEN/ADD 仍在现有 gate/persist_before_dispatch 拒绝，现有账户 LIVE 启用限制未解除。
- 原 live_reconciliation_worker 按账户真实市场路由，已有订单使用美股原生收据与费用核算；持仓和保护单查询保留 Binance 完整交易对和 HL DEX 原生品种。recover_native_family 复用原持仓恢复、止损止盈更新及确认空仓后清理本系统保护单业务；到期退出复用原 close_expired_position。美股恢复不使用 Crypto 结算估算或按符号归属资金；净盈亏缺完整原生结算证据时保持待对账。已由保护单触发退出但未匹配原生退出收据时不推测成交。保留现有总开关、写权限、账户隔离、归属及幂等，未增加授权层。
- 两个定向模拟测试覆盖原主链减仓持久化/原生 reduce-only 请求/同一意图去重、确认空仓后仅清理已拥有保护单且结算未确认保留待对账；累计59/59 equity 专项隔离回归。未执行真实交易所请求、数据库写入、生产部署或 Worker。EQ-19 DOING，下一步只集中完成 OPEN/ADD 的完整实际风险预算、有效准入消费及既有自动策略调度接线，不再扩充准备或观察接口。

### H04 V1.5 第六批（部分交付）：独立 DEX 实际资金口径

- 复用现有 observe_connection / _balance / assess，支持 Hyperliquid Standard 账户指定 xyz DEX 的 marginSummary 和 withdrawable；依据新鲜原生 meta 确认 USDC collateralToken=0，使用已有 USDC/USD FX 换算权益、现金、保证金及持仓风险，交易原生价格不变。Standard 各 DEX 抵押品独立，不合并主 DEX 与 xyz 余额；Unified/Portfolio/DEX abstraction 不作为独立 DEX 可用预算。官方依据：https://hyperliquid.gitbook.io/hyperliquid-docs/trading/account-abstraction-modes 和 https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint/spot 。仅覆盖独立 DEX，不能作为完整物理钱包跨市场风险结论。
- 本次 OPEN/ADD 实际执行测试写入工具调用被拦截，未验证的 gate/executor/journal/capital 修改已撤回，不改变现有实盘开仓限制。保留上述资金核算及抵押币种元数据，新增离线资金/FX fixture（不访问真实账户），60/60 equity 专项回归通过。独立资金分支尚未接入自动执行运行调用者；共享抵押品、Binance 完整风险覆盖、实盘开仓/加仓、自动决策调度及结算仍待。无新增接口、服务或授权层。未部署、启动 Worker、执行 SQL 或真实交易。

### H02 第一批集中收口：行情源码完成与运行缺口分离

- 已支持范围：经过公开目录确认的 Binance 股权永续及 trade.xyz 19 个股票/ETF 永续；尚无明确身份、兑换比、单位或平台权限的现货和其他 DEX 不自动入已支持交易产品。研究池从现有 GET /api/quant/market/instruments 返回 research_pool（thresholds、notional_unit、baselines）和每项 research_eligible，默认阈值可通过 QUANT_EQUITY_MIN_QUOTE_VOLUME / QUANT_EQUITY_MAX_SPREAD_BPS / QUANT_EQUITY_MIN_DEPTH 配置。不是账户交易权限或策略审批；Codex/Antigravity 可消费，不另建接口。
- CONTINUOUS 是原生永续连续交易的会话分类，不等同于底层美股 REGULAR 时段。Binance 官方 API 明确 tradingSchedule 是底层定价时段：https://developers.binance.info/en/docs/catalog/core-trading-derivatives-trading-usd-s-m-futures/api/rest-api/market-data ，官方股票永续规格：https://www.binance.com/en/support/announcement/detail/1aa8f5f80e4a4afcab149e653fd3113d 、https://www.binance.com/en/academy/articles/how-to-trade-stock-perpetual-contracts-on-binance 。HL 发布的交易安排及产品表：https://docs.trade.xyz/support-and-faqs/faqs/trade-xyz-and-equities-xyz-markets.md 、https://docs.trade.xyz/perpetuals/specifications-and-schedules/specification-index.md 。本次对 19 项真实官方表验证通过；未来连续计划不代表实时停牌/账户交易权限，未知历史状态不填充。同步现有 PG DDL、shared/quant-market.ts 与 H03 两处会话集合，常规时段专属因子保持 REGULAR 原语义。
- 资金流在已有 market_worker 内复用 watch_hyperliquid，Redis 仅保留短期原生成交，闭合 K 线的原生成交数和成交量共同确认一分钟资金流；历史非完整样本不填零。实时跨场所基差按底层分组立即处理，避免等全部目录采集完成才比较早期过期报价。无新增服务、数据库、历史价格副本。
- 第一批五项 CODE_DONE 仅指已支持范围内的源码/API 接线，不代表完整历史覆盖、现货权限、所有品种单位、真实停牌、不可获取的历史成交/资金费结算价格或部署已经验收。EQ-20A 负责在统一版本真实落库、资金流覆盖、WebSocket 连通性、行情新鲜度、单基准、会话及费用证据最小闭环；不足数据的产品/策略仍 unavailable，不以源码完成替代 VERIFIED。

## 14. 最小验收标准与证据

- 数据：至少选取一个实际可用的交易所股票代币/永续样例，核对每底层标的唯一基准 K 线和同源资金流、真实覆盖、品种映射、UTC、原生会话及缺失状态；执行品种报价与基准分离。基差仅按策略实际依赖核验原生指数或可比跨场所价格。无需 Nasdaq/Alpaca 真实股票基准，不要求所有候选上市或全部交易所历史复制。缺产品、权限、单位或数据只限制对应范围。
- 研究：一条真实可取得统一基准数据的因子→研究→策略版本→回测→审批链，核对适用的原生执行成本、FX、会话、结算与专业角色/GBrain。真实历史回测与未来 OOS 分开；缺独立 OOS 明确未验证，不阻塞已有功能验收，也不得替代正式实盘准入证据。EQ-10 延期专项不作为纯技术策略前置。
- 交易：在允许的模拟/影子模式下完成一个完整订单→成交→持仓→退出→账本链；确认两个市场不会串账户/策略，风险超限被拒绝；真实订单不作为本期验收必要条件。
- 页面：EQ-20C 立即开始源码集成准备；获得运行授权且相应接口就绪后一次必要构建与两个市场关键页面真实冒烟，可分模块并行，最终核对缓存、账户、策略、统一基准图表、原生执行报价、专业角色/3D 大厅，缺数据如实展示。
- Crypto：复用现有最小回归检查关键接口与账户行为。不要求全库压力测试、故障注入、大规模覆盖率或部署矩阵。
- 最终记录实际运行命令、结果、问题及尚未验证项；未经用户许可不部署、不运行实盘、不改变生产资金。

## 15. 三方进度日志（按事件追加，不删他人历史）

| UTC 日期/时间 | 开发者 | 任务 | 变更 / 证据 / 下一步 |
| --- | --- | --- | --- |
| 2026-12-05 | ChatGPT | 规划初始化 | 根据用户范围与部分 main 源码核对建立共同任务书；24 个可领取任务全部 TODO；未执行真实 API 验证、业务代码改造、测试、构建、部署或交易。下一步 EQ-01，发布 H01；Codex、Antigravity 读取最新 main，按依赖领取。 |
| 2026-12-05 06:36 UTC | ChatGPT | EQ-01 | 领取；以最新 main 为基础实现公共契约，不启动 Worker 或部署。 |
| 2026-12-05 06:37 UTC | Codex | EQ-09–14 开发准备 | 已读取 main 及既有迁移台账。EQ-11 优先复用 `server/professional-task.ts` 的机器人绑定和请求校验，市场需进入任务与工具授权。EQ-12 复用 `services/quant_memory.py` 的账户记忆、共享宏观及生命周期。EQ-10 复用 `services/news/registry.py` 的适配入口，采集落库需支持市场过滤及首次可见时间。EQ-09/13/14 复用 `services/research_dataset.py`、`services/research_topics.py`、`services/research_classic_backtest.py` 和 `services/strategy_review.py` 的冻结数据、课题、回放及审批。已登记 H06。EQ-01 开发中，H01 发布后领取 EQ-11。 |
| 2026-12-05 06:39 UTC | Antigravity | EQ-17A 领取与 H05 登记 | 已读取最新 main、现有量化前端源码及机器人/3D 大厅 V3 视觉规范；登记前端接口需求 H05 供 EQ-01 及后续接口对齐；采用独立 worktree 开始实现 EQ-17A 无阻塞导航、市场切换与查询/状态隔离部分，保持 Crypto 默认行为不变。 |
| 2026-12-05 06:41 UTC | ChatGPT | EQ-01 / H01 | CODE_DONE，公共契约已发布；保留三方并行记录；静态核对通过，尚未运行 SQL 或部署。后续 EQ-02/03/04。 |
| 2026-12-05 06:43 UTC | Codex | EQ-11 | 已同步 EQ-01/H01，领取角色绑定、专业任务及工具的市场范围实现。 |
| 2026-12-05 06:43 UTC | ChatGPT | EQ-02/03/04 | 领取真实品种目录、交易会话、市场存储；不操作生产数据库或启动 Worker。 |
| 2026-12-05 06:46 UTC | Antigravity | EQ-17A（批次 A / H01 对接） | 已复用 H01 `QuantMarketType` / `QuantInstrumentCatalog` 实现持久化 `CRYPTO / US_EQUITY` 切换器、URL/状态/查询隔离及 US_EQUITY 产品分栏目录与账户隔离视图（`src/modules/quant/location.ts`、`QuantPage.tsx`、`src/locales/{en,zh,zh-tw}.json`），通过 `generate-locale.mjs --check` 与静态 diff 核对；Crypto 默认行为不变。待 H02 发布后继续完成 EQ-17A 实时行情/时段/基差接入，待 EQ-11/H03/H04 发布后推进 EQ-18/17B/17C。 |
| 2026-12-05 06:49 UTC | ChatGPT | EQ-03/04 | CODE_DONE；会话 API 与独立数据结构交接 H02 第一批。实际日历源/行情写入仍待后续采集任务。仅静态核对。 |
| 2026-12-05 06:57 UTC | ChatGPT | EQ-02 / H02 | 只读核对 Binance 与 Hyperliquid 实际公开目录和 trade.xyz 规格；5c2b3cb 交付目录发现、原生身份、可用性/流动性筛选源码。本次补充 NVDA 官方映射与交接台账。因现货授权和发行方映射、样本待补，BLOCKED；未执行 SQL 或采集 Worker。 |
| 2026-12-05 06:57 UTC | Codex | EQ-11 / EQ-12 | EQ-11 源码完成。H07 发布角色绑定、任务和名单契约。领取 EQ-12；生产实例、模型和 GBrain 运行证据留待 EQ-20B。 |
| 2026-12-05 06:59 UTC | ChatGPT | EQ-05–08 | 领取；复用已有采集与存储，提交 H02 行情契约；不启动生产采集。 |
| 2026-12-05 07:08 UTC | ChatGPT | EQ-05–08 / H02 | 交付实际采集/基准/基差源码与前端/Agent 共同查询契约；公开接口只读核对、Python AST 与 git diff --check 通过；权限与真实闭环缺口逐项登记，未部署。 |
| 2026-12-05 07:13 UTC | ChatGPT | EQ-16 / EQ-05–08 | 领取 EQ-16；同步收口历史回填、采集覆盖及会话缺口，保留实际权限阻塞。 |
| 2026-12-05 07:19 UTC | ChatGPT | EQ-05–08 / EQ-16 | 新增持久化美股回填及状态 API，补 HL 历史分钟线公开核查，复用现有风险限额并发布共享抵押品观察/入场检查契约。EQ-16 DOING，实际资金与订单闭环、数据授权待补；未迁移数据库、构建或部署。 |
| 2026-12-05 07:20 UTC | Codex | EQ-09/10/12/13/14 / H03 | 第一批研究接口、点时证据、角色记忆及会话回放源码交付。服务端 TypeScript 与本地针对性验证通过。真实行情、GBrain、正式审批和 OOS 待验证。 |
| 2026-12-05 07:38 UTC | ChatGPT | EQ-15/16 | 领取影子账户和账本独立部分，复用现有 plan/position kernel；不绕过 H03 正式审批。 |
| 2026-12-05 07:43 UTC | ChatGPT | EQ-15/16 / H04 | 独立模拟账户、统一影子账本读取、原内核 USD 成交核算、风险观察交付；Python AST 与最小纯内存核算通过。H03 正式审批、撮合/资金费/全局实盘观察未完成，不部署。 |
| 2026-12-05 07:55 UTC | Codex | EQ-09/10/12/13/14 / H03 | 第二批源码补齐市场资源配置、AI Python 运行接线、已观察基础因子、公司行为请求覆盖、留出预约/回放及市场专属工具。服务端 TypeScript、专业任务 5 项测试、Python 3.12 OpenAPI 和隔离证据检查通过。 |
| 2026-12-05 08:07 UTC | Codex | EQ-13 / H03 | 接通美股验证版本与真实账户回放门槛、原审批队列和影子准入。隔离检查覆盖账户与品种、回放哈希、拒绝美股实盘意见。待真实数据/模型及分派交易侧接入。 |
| 2026-12-05 08:14 UTC | Codex | EQ-09/12/13/14/20B | 完成可移交的开盘区间和公共基准因子、影子审批接口，服务端类型检查、Python 3.12 路由和计算验证通过。剩余项按依赖登记；未运行生产迁移、模型或者交易。 |
| 2026-12-05 08:28 UTC | ChatGPT | EQ-15/16 / H04 | 已同步 Codex 新审批链，提交真实审批引用的用户请求影子计划、原账本对账及风险事务、官方结算价观察。6 项隔离回归通过；完整行情、资金费覆盖、自动决策和物理资金风险仍待，不部署。 |
| 2026-12-05 08:46 UTC | Antigravity | EQ-17A/B/C, EQ-18 领取 | 已同步最新 main（含 H02/H03/H04/H07 全部已发布契约），继续收口 EQ-17A 并领取 EQ-17B、EQ-17C、EQ-18 前端真实接口接入与双市场 3D 虚拟大厅展示。 |
| 2026-12-05 08:52 UTC | ChatGPT | EQ-15/16 / H04 | 提交现有分析/决策角色自主 1m 影子入场、物理资金只读观察、资金费类型及范围回执。11 项隔离测试通过；通知 Codex 对齐 H03 funding rate_type，Antigravity 可对接新增 H04 接口；不启用服务。 |
| 2026-12-05 08:54 UTC | Antigravity | EQ-17A/B/C, EQ-18 | 全部 4 项前端任务源码收口 `CODE_DONE`：`MarketChart.tsx`、`QuantPage.tsx`、`UsEquityResearchWorkspaces.tsx`、`UsEquityTradingWorkspaces.tsx`、`QuantAgentHall.tsx` 完整接入 H01–H04 与 H07，保留 Crypto 既有默认行为与所有页面，未改后端业务逻辑。静态核对通过（256 文案键、27 相对导入、41 API 路由与 `git diff --check` 全绿，未运行构建/部署/实盘）。下一步待 EQ-20A/20B 及用户运行授权后执行 EQ-20C 一次必要构建与双市场页面冒烟。 |
| 2026-12-05 08:57 UTC | Antigravity | EQ-17C（H04 第四批对齐） | 同步 H04 第四批，在 `UsEquityTradingWorkspaces.tsx` 接入 `POST /api/quant/trading/equity-shadow-auto` 与只读 `GET /api/quant/trading/market-capital`（与影子权益独立展示，保持 `orders_authorized=false`）；静态核对通过。 |
| 2026-12-05 | ChatGPT | EQ-15/16 / H04 | 单窗口已平仓资金费核验与真实观察敞口小计；14 项隔离回归通过，未覆盖业务保持待完成。 |
| 2026-12-05 09:52 UTC | ChatGPT | EQ-15 / H04 | 正式家庭源码仓库完成自主减仓、跨窗口资金费及可核验复盘证据，17 项隔离测试通过；保留真实联调和加仓/记忆缺口。 |
| 2026-12-05 10:11 UTC | ChatGPT | EQ-15 / H04 | 影子动态保护的手工动作、未平仓资金费覆盖时点与观察权益已交付，20 项隔离回归通过；发布 EQ-12 复盘证据消费契约，不修改 Codex 所有模块。 |
| 2026-12-05 10:11 UTC | Codex | EQ-12/14 | 合入 H04 最新影子复盘和官方资金费契约。17 项影子生命周期回归、反思事件与记忆隔离验证、资金费窗口验证、服务端类型检查通过。真实服务运行未验证。 |
| 2026-12-05 10:17 UTC | Codex | EQ-09/13 | 交付 ES08 冻结名单、横截面动量和低波动排名、研究接线。名单与点时对齐测试、服务端类型检查及本地接口检查通过。 |
| 2026-12-05 10:21 UTC | Codex | EQ-09/10/13/20B | 接通 SEC SIC 的接收时点和变更记录、ES05 同行业相对收益。隔离 SQL 与回放输入检查通过。真实 SEC 仍返回 HTTP 403，EQ-20B 待具备数据与运行授权。 |
| 2026-12-05 11:18 UTC | ChatGPT | EQ-15/16 / H04 | 自主 ADD 预留、成交与经评估的加仓保护，以及外部普通限价委托参考金额交付；22 项隔离回归通过，保留实时资金和实际联调缺口。 |
| 2026-12-05 11:22 UTC | Codex | EQ-09/10/14/20B / H03 | 交付账户冻结名单分页与留出回放重试，供 Antigravity 接入。服务端类型检查与 Python 3.12 针对性验证通过。官方 SEC 的 NVDA 样本通过隔离 PostgreSQL 写入核对，Alpaca 无凭据请求返回 HTTP 401，真实业务闭环待数据与隔离运行授权。 |
| 2026-12-05 11:25 UTC | Codex | EQ-09/10/20B | 使用 curl 和 Python requests 补查 NVDA、AMD、AVGO 的官方 SEC submissions，六次请求均为 HTTP 403。此前成功取得的 NVDA 样本仍有隔离写入证据。Alpaca 官方公司行为接口匿名请求返回 HTTP 401，下一步需在已配置只读行情和 SEC 标识的隔离服务核实采集。 |
| 2026-12-05 11:29 UTC | Antigravity | EQ-17B/C, EQ-18（H03 第 4–5 批 & H04 第 5–8 批全量对齐） | 同步最新 main，接入冻结参考名单创建/分页及 `roster_id`、留出回放 `retry_job_id`、影子计划 `REDUCE`/`MOVE_STOP`/`ADJUST_TAKE_PROFIT`、`observed_ledger_equity_usd`、`funding_verified_through`/`pending_protection`/`pending_position_action`、`equity-review`（含独立 `attribution` 复盘页）、`market-capital.observed_equity_exposure`（持仓与普通限价委托独立小计）及 `US_EQUITY` 角色与 GBrain 记忆配置。静态核对通过（277 文案键、27 相对导入、51 API 路由与 `git diff --check` 全绿）；等待 EQ-19/20A/20B 与用户运行授权后执行 EQ-20C。 |

| 2026-12-05 11:47 UTC | ChatGPT | EQ-19 / 开发顺序 V1.1 | 用户确认源码与实际交易验收分离；EQ-19 提前领取，明确六阶段顺序及正式家庭服务器开发目录。 |
| 2026-12-05 11:53 UTC | ChatGPT | EQ-19 / H04 | V1.1 顺序下首批原生产品及 IOC/保护构造、只读原订单观察源码；公共目录真实核验，26 项隔离回归通过，未接实盘写入。 |
| 2026-12-05 12:13 UTC | ChatGPT | EQ-19 / H04 | 原生订单待持久化日志、逐笔成交与真实收费币种、持仓家族数量及保护恢复证据交付；29 项专项隔离回归通过，未开放派发。 |
| 2026-12-05 13:10 UTC | Codex | EQ-09/10/12/14/20B | 使用 local-server:/agent/OpenMausBot 共同源码目录和服务器现有 Python 3.12 环境。ASGI 因子目录 31 项、研究课题 10 项、授权与账户参数校验及四条路由契约通过。现有量化服务依赖健康检查通过，五条美股接口返回 HTTP 404。GBrain 只读发现 6 个工具且包含 recall，3 项现有客户端测试通过。数据库只读核对确认 PostgreSQL 缺 accounts.market_type 及抽查的 7 张美股表，ClickHouse 无 equity_market 表。SEC 和 Alpaca 当前探测结果见 EQ-10。 |
| 2026-12-05 13:28 UTC | ChatGPT | V1.2 / EQ-05/06/07/08 | 用户确认交易所原生产品价格为基准，EQ-07 延期；优先原生历史回填与研究闭环，按实际策略依赖选择价差及事件证据。 |
| 2026-12-05 13:31 UTC | ChatGPT | V1.3 / 单基准数据 | 用户确认每标的一份 K 线及资金流，研究信号与执行场所分离；优先统一基准映射及采集，保留实际执行风控。 |
| 2026-12-05 13:35 UTC | Codex | V1.3 / EQ-14 领取 | 对齐底层标的留出范围及原生结算。EQ-09/13 的单基准行情读取和冻结映射等待 H02 接口。 |
| 2026-12-05 13:39 UTC | Codex | V1.3 / EQ-14 | 共享服务器源码对齐留出窗口底层标的隔离，补齐历史预约兼容与永续原生结算资格。跨场所范围、不同所有者、区间边界、官方结算与发行人证据四种组合回归通过，已知调整的回放门槛继续生效。 |
| 2026-12-05 13:40 UTC | ChatGPT | EQ-05/06/08 / H02 V1.3 | 单基准映射、同源 K 线/资金流与原生执行价格分离、基准回填及共享类型交付；31 项隔离回归通过，23 个 Binance 候选真实目录核验。 |
| 2026-12-05 13:43 UTC | Antigravity | V1.3 / EQ-17A/B/C & H05 | 完整接入 H02 V1.3 单基准契约（`QuantEquityBaseline`、`baseline_price`/`baseline_stale`/`baseline_session`、`flows` 与 `equity-backfill` `days=0|1|3|7|30|90|180|365`）：`QuantPage.tsx` 按 `underlying_id` 展示锁定唯一基准 1m K 线与同源资金流（切换执行场所不变；无映射/无流向严格显示 unavailable 不猜测）+ 独立执行场所原生报价/标记与预言机价/资金费/可选基差/时段/盘口，采集页支持基准归并与全量历史回填；`UsEquityResearchWorkspaces.tsx` 与 `UsEquityTradingWorkspaces.tsx` 同步 V1.3 信号/执行分离与 `exchanges` 基准映射列。静态核对通过；EQ-17A/B/C 与 EQ-18 均 `CODE_DONE`，运行验收留待 EQ-20C。 |
| 2026-12-05 13:57 UTC | Codex | V1.3 / EQ-09/13/14 / H03 | 消费已交付 H02。针对性验证通过，包括基准选择及缺失、截面名单去重、跨场所留出窗口、冻结版本不匹配、盘口与 K 线身份分离、报价单位门槛及原生结算。FastAPI 接口核对和现有 equity_cycle 10 项回归通过。登记 EQ-17B 和 H04 消费交接。 |
| 2026-12-05 14:05 UTC | ChatGPT | V1.3 EQ-05/06/08/15 / H02/H04 | 冻结基准信号、按策略判断基差、原生影子执行分钟与结算回填，34 项专项隔离回归通过；同步另外两方最新源码，仍未部署。 |
| 2026-12-05 14:35 UTC | Codex | EQ-14 领取 | 接续 H02 结算回填，补跨报价币种回放的点时汇率及报告证据。 |
| 2026-12-05 14:39 UTC | ChatGPT | V1.3 EQ-03/05/08 / H02 | 原生会话共享导入及分钟标签、Binance 历史指标回填、原生可选价差源码；公共接口 HTTP 200、37 项隔离回归通过，明确 Codex/Antigravity 消费契约。 |
| 2026-12-05 14:39 UTC | Codex | EQ-14 / H03 | 补齐跨报价币种回放。共享服务器 PostgreSQL 只读 CTE 验证现有查询，覆盖 USDT/USDC、USD、未来或迟到报价、缺报和过期。针对性验证覆盖保留原生盘口成本、汇率改变数据集哈希、FastAPI 入口和留出窗口。真实汇率和正式样本外结果待运行验收。 |
| 2026-12-05 14:42 UTC | Codex | EQ-09 / H03 | 对接 H02 第三批原生价差。验证默认参考、区分参考类型、跨场所缺 FX 拒绝、因子来源保留及查询过滤。现有 equity_cycle 15 项回归通过。 |
| 2026-12-05 14:48 UTC | ChatGPT | V1.3 EQ-15/16 / H04 | 资金费复核/时点权益、PAPI 物理资金观察、HL 抵押品去重及底层敞口交付；41 项隔离测试通过，保留实际运行及完整风险预算缺口。 |
| 2026-12-05 15:26 UTC | Codex | EQ-12 / H04 第四批领取 | 对齐资金费证据重验后的影子复盘与 GBrain 消费。 |
| 2026-12-05 15:27 UTC | ChatGPT | V1.3 EQ-19 / H04 | 本地原生授权核验、INTENT_READY 未派发持久化、实际回执两阶段事务与原生毛价差盈亏；45 项隔离回归通过，保留正式实盘准入及风险/签名派发缺口。 |
| 2026-12-05 15:27 UTC | Antigravity | V1.3 / EQ-17A/B/C & H05 全量对齐 | 同步 H02 V1.3 第三批、H03 V1.3（基准名单/跨币种回放/原生价差）与 H04 V1.3 第四批：`QuantPage.tsx` 按 `reference_kind`/`reference_price`/`reference_quote_currency` 展示原生或跨场所价差并过滤 `LEGACY_STOCK`；`UsEquityResearchWorkspaces.tsx` 将冻结名单与对比基准切为 H02 `baseline` 按 `underlying_id` 去重（标明 `version`/旧名单重建提示）、`BASIS_PCT` 参考切为同底层跨场所永续、按真实数组结构展示因子 `series`/`baseline`/`reference_kind` 及课题 `baseline`/审批 `quote_conversion`；`UsEquityTradingWorkspaces.tsx` 接入 `verified_funding_snapshot`、`funding_pending`、`observed_physical_capital`、`by_underlying` 底层敞口表及物理身份 `collateral.buckets`（不跨桶加总、`available_usd=null`、`orders_authorized=false`）。静态核对全绿（280 文案键、27 相对导入、52 路由、`generate-locale.mjs --check` 与 `git diff --check`）；EQ-17A/B/C 与 EQ-18 均 `CODE_DONE`，运行验收留待 EQ-20C。 |
| 2026-12-05 15:30 UTC | Codex | EQ-12 / H03–H04 | 资金费复核后校验复盘与记忆证据。用真实账本实现生成的闭仓记录验证复盘完成、入队、取消投递及召回过滤。既有影子交易 17 项、GBrain 客户端 3 项通过。服务器读查仍缺美股 PostgreSQL 表和 ClickHouse 逻辑库表，当前部署美股路由返回 HTTP 404。 |
| 2026-12-05 16:51 UTC | ChatGPT | V1.3 EQ-19 / H04 | 原生 wire 二次重验及离线签名、旧归属保护撤销参数、实际费币按成交时点 FX 折算；共享目录并发实现合并为单一路径，50 项隔离测试通过，实际派发仍关闭。 |
| 2026-12-05 17:15 UTC | ChatGPT | EQ-19 / H04 | 确认第六批提交已收尾；修复原生成交历史查询、增加实际 Binance 已实现盈亏/资金费流水及精确成交集合观察，51项隔离回归通过；未授权实盘。 |
| 2026-12-05 17:21 UTC | ChatGPT | V1.4 三方集中收尾 | 用户确认并行计划；EQ-10 DEFERRED，EQ-14/20A/20B/20C DOING；解除不必要的串行依赖，修订第14节单基准验收，明确 Codex 正式准入与 Antigravity 即刻前端准备。仅计划更新，未启动外部 Agent、构建、运行服务、迁移或实盘。 |
| 2026-12-05 17:30 UTC | Antigravity | V1.4 / EQ-20C 领取与阶段 A 源码集成核对 | 确认按 V1.4 第 12.1–12.3 节领取 EQ-20C 并完成前端全链路契约与隔离核对，修复 4 项真实集成隐患（研究页 UUID 输入防 400 轮询、`useEquityScope` 默认选中 H02 `baseline` 交易品种、现货/代币切换强制 `leverage=1`、3D 大厅巨幕区分 `CRYPTO`/`US_EQUITY` 状态）及 EQ-10 DEFERRED 说明。静态核对、`generate-locale.mjs --check`、`check-skin-contrast.mjs` 与 `git diff --check` 全绿；未修改后端业务、未构建/部署/启动服务，待运行授权与统一部署版本后执行一次必要构建与双市场真实冒烟。 |
| 2026-12-05 17:35 UTC | Codex | V1.4 EQ-14/20B / H03–H04 | 完成阶段 A 准入证据查询和集成准备。服务端验证待到期、旧证据、样本外不合格、影子记录、独立正式决策和九条 API 路径。同步 Antigravity 4810d733b，保留其 EQ-20C 状态。运行服务和表存在性已只读复查。 |
| 2026-12-05 18:04 UTC | ChatGPT | V1.4 EQ-19/20A | 接入 H03 正式评审/OOS 证据，51项专项隔离回归通过；核对既有迁移及运行模板，统一部署仍待授权。 |
| 2026-12-05 18:04 UTC | Antigravity | V1.4 / EQ-17A/B, EQ-18, EQ-20C 收口 | 同步 Codex H03 V1.4 `885b2c2b12` 并完成前端阶段 A 集中收口：`UsEquityResearchWorkspaces.tsx` 接入 `live_admission` 正式准入就绪展示（独立于 `PASS_SHADOW` 与 `orders_authorized=false`）及 ES06/07/09 研究可选参考；`MarketChart.tsx`/`QuantPage.tsx` 为单基准图接入真实 `flows.cvd_delta` 副图（无流向不补零）并清理旧冗余依赖表；`QuantAgentHall.tsx` 修正 Crypto 大厅改用 `/api/quant/market/catalog`、美股巨幕展示锁定单基准/品种数并联动任务/风控状态环（颜色与职责 Logo 与 `AgentRobotAvatar.tsx` 逐字一致）；第 13 节补齐 H05/EQ-20C 阶段 B/C 验收清单。40 路由、278 文案键、27 相对导入、`generate-locale.mjs --check`、`check-skin-contrast.mjs` 与 `git diff --check` 全绿；待统一部署与运行授权后执行一次必要构建及双市场真实浏览器冒烟。 |
| 2026-12-05 18:07 UTC | Codex | V1.4 EQ-13/14 / H03–H04 | 复用现有审批请求和 Worker，接通显式正式评审及 LIVE_ELIGIBLE 写入，消费端已采用 723b3e671 的重验。验证旧请求、错误市场和自动请求、OOS 引用、评审后证据变化、正式准入写入、无订单授权，原生执行 17 项回归通过。 |
| 2026-12-05 18:11 UTC | Codex | V1.4 EQ-14/20B | 统一 DSL/Python 的研究数据预检，补留出费用来源。核对六角色任务入口、scope、回执、现有 GBrain 投递与召回，以及部署和迁移依赖。两种生成模式的缺覆盖检查与既有 GBrain 客户端 3 项测试通过。 |
| 2026-12-05 18:27 UTC | ChatGPT | EQ-16 V1.4 | 影子开仓/加仓风险快照统一、原生标记价与 FX 证据复用、风险估值纠正；52项专项隔离回归通过，实际运行仍待授权。 |
| 2026-12-05 18:30 UTC | Codex | EQ-13/14 / 正式审批事务 | 加固审批任务、会话及租约绑定，落库前重查账户、审批角色、评估版本和 OOS 证据。内存 PostgreSQL 执行实际 SQL 验证成功提交、单步未命中后的全部回滚及终态重复处理；服务器原生执行 17 项测试通过。现有 API 进程尚未配置策略写入连接。 |
| 2026-12-05 18:30 UTC | Antigravity | V1.4 阶段 B / EQ-17B & EQ-20C | 同步 Codex `e2436170b` 接通独立正式评审 `live_evidence_hash` 提交按钮，修复 `QuantPage.tsx` 未使用 `QuantPageId` 类型导入，并在隔离 worktree 完成**真实前端构建与校验**：`pnpm typecheck`、`oxlint --deny-warnings src/ shared/`（0 警告 0 错误）、`pnpm build`（6372 模块/30.44s）、`vitest run src/locales/vocabulary.test.ts`（6/6）、`pnpm i18n:check`、`pnpm check:contrast` 全绿（不修改 `server/` 既有 4 条 oxlint 警告）。阶段 C 双市场真实浏览器冒烟待 ChatGPT 完成共享服务器统一部署（替换旧 SHA `eeb8caa` 及执行 PG/CH 迁移）并提供可访问入口后立即执行。 |
| 2026-12-05 18:47 UTC | ChatGPT | V1.5 P0 精简整改 | 用户再次明确不需要多层授权；根 AGENTS.md 强制个人工程约束，2.2/12.0 覆盖旧计划；EQ-13 重新领取，EQ-19 优先精简后接通真实执行源码，三方分工明确。仅计划及规范更新，未修改业务代码、启动服务或交易。 |
| 2026-12-05 18:51 UTC | Antigravity | V1.5 / EQ-20C 前端精简整改 | 按根 AGENTS.md 与 V1.5 第 2.2/12.0 节完成实际 diff 精简（`+96/-144`，净减 48 行）：复用现有量化工作台与 `AgentRobotAvatar`；删除因子/策略页重复的参考源筛选与 4 项表单（合并为 `TopicReferenceFields`），精简各交易/风控/审批卡片重复的内部字段标语、正式准入冗长卡片与计划版本文案，清理 `QuantAgentHall.tsx` 叙述性注释；不新增授权中心或新抽象层。业务路径完整保留且 `pnpm typecheck`、`oxlint --deny-warnings src/modules/quant/` 全绿（不重复整包构建，沿用 `2232bb22b` 构建证据）。待 V1.5 后端契约收敛与统一部署/运行授权后做最小回归与真实浏览器冒烟。 |
| 2026-12-05 18:58 UTC | Codex | V1.5 EQ-13/14/20B | 复用审批事务和课题席位，正式通过即写 LIVE_ELIGIBLE 并入池。删除独立写入和逐次执行的完整 OOS/评审复核。服务器现有原生执行回归通过，内存 PostgreSQL 验证影子及正式提交和末步失败回滚。真实模型、回放、Worker 与 GBrain 联调等待统一运行授权。 |
| 2026-12-05 19:01 UTC | ChatGPT | EQ-19 V1.5 | 订单日志/请求复用 df66bb3ce；移除独立品种授权名单、重复 mandate hash、保护撤单 hash；现有执行专项回归通过；保留必要风险及账户边界，真实执行接线未完成。 |
| 2026-12-05 20:05 UTC | ChatGPT | EQ-19 V1.5 | 复用现有真实客户端 submit/保护路径，原生标识及 HIP-3 SDK 适配，Binance pair-first 修正、减仓保护、删除无调用快照；54项隔离回归通过。资金及执行调度尚待，未启用实盘。 |
| 2026-12-05 20:12 UTC | ChatGPT | EQ-19 V1.5 | 复用现有连接绑定/身份验证及账户配置和停用；美股不要求额外品种名单；56项隔离回归通过，完整资金及执行调度仍待。 |
| 2026-12-05 20:32 UTC | ChatGPT | EQ-16 V1.5 | 统一现有实盘/影子开仓预算算式、真实资金空值与抵押品口径；57项隔离回归通过，完整物理风险与美股执行调度仍待。 |
| 2026-12-05 21:02 UTC | ChatGPT | EQ-19 V1.5 | 已拥有仓位退出接入原执行事务、原生收据/保护恢复及到期退出接入既有 Worker；59项隔离回归通过，OPEN/ADD 与完整实际资金预算及结算仍待，未启用实盘。 |
| 2026-12-05 21:14 UTC | ChatGPT | EQ-16/19 V1.5 | 独立 xyz DEX 抵押资金与真实 FX 核算；60项隔离回归通过；执行验证工具调用受限，未验证的 OPEN/ADD 改动撤回，未启用实盘。 |

| 2026-12-05 21:35 UTC | ChatGPT | EQ-02/03/05/06/08 第一批集中行情整改 | 复用现有采集与表，接通 HL 可完整核验分钟的原生资金流、Binance 历史原生基差及资金流覆盖统计。原有 17 项 equity_cycle 回归、完整/截断成交量和历史基差接收时间针对性检查通过。EQ-05 已核实范围源码完成；其他真实数据源缺口保留，不虚报完成。未执行 SQL、部署或启动 Worker。 |

| 2026-12-05 21:45 UTC | ChatGPT | EQ-02/03/05/06/08 第一批集中收口 | 研究池接入现有目录、7 个 Binance 合约单位官方核实、Binance 底层时段修正、19 个 xyz 官方连续交易计划导入、HL 原生 WebSocket/分钟成交与闭合 K 线资金流、同底层即时基差接线。现有 17 项回归、19 品种隔离会话及流动性/底层休市检查通过。五项已支持范围 CODE_DONE，未取得历史原始数据或产品权限保持不可用，真实运行归 EQ-20A。未部署或启动 Worker。 |

| 2026-12-05 22:02 UTC | ChatGPT | EQ-15/16/19 第二批集中整改 | 复用影子账本及原生资金费覆盖，修正亏损现金和当前闭合分钟预算、加仓及闭仓复核；复用原物理资金报告并估值独立 DEX，复用 Binance 实际成交/收入及恢复日志实现完整资金费/收费可证时的 USD 净盈亏。63 项隔离回归通过（新增3个直接回归）。EQ-15 已支持范围源码完成，EQ-16/19 未完整接通仍 DOING；无新增服务、表、文件或授权层，不启动生产 Worker 或启用实盘。 |

| 2026-12-05 22:19 UTC | ChatGPT | EQ-16/19 集中整改 | 现有物理资金报告补 Unified 按抵押币种维持保证金比例及共享稳定币实际 FX 估值；XYZ 原生成交与 userFunding 回执接入原结算/恢复链。官方规则 https://hyperliquid.gitbook.io/hyperliquid-docs/trading/account-abstraction-modes 及 https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/info-endpoint/perpetuals 。65 项 equity 隔离回归通过。保留真实预算、结算覆盖及 OPEN/ADD 未完成项；未改变实盘启用、未提交真实订单、未部署。 |

| 2026-12-05 22:27 UTC | Codex | EQ-14/20B V1.5 集中收口 | 复用统一基准、原生行情、组合回放账本、审批池、专业任务和 GBrain 出队。合并 Python 与正式回放的成本输入，移除影子交易重复审批复核，修正下一分钟成交仓位，接通复盘经验回流。隔离回放和准入验证通过，按 H03 V1.5 登记真实运行依赖。 |
| 2026-12-05 22:33 UTC | Antigravity | V1.5 / EQ-20C 剩余前端全量集成与构建浏览器验收 | 同步最新 main（`6e89851ff`，含 H02/H03/H04 V1.5 与 `d28aebd06` 共享抵押品风险契约），集中完成 6 大前端集成与精简项：（1）行情与采集页接入 `research_pool`/`research_eligible`、`CONTINUOUS` 连续会话、单基准/原生资金流与有效基差，修正采集缺失不填零；（2）研究实验室接入研究池筛选/一键勾选、策略池汇总、结构化回放指标与无哈希噪音审批流；（3）交易页接入 `funding_accounting_as_of` 与冻结保证金预留明细，交易所页复用 `connections`/`connection-link`/`verify-identity` 并展示 `bound_traders[].market_type`；（4）资金风控页接入独立 DEX USD 估值、`observed_shared_token_balances`、`collateral.unified_risk`、`dex_balances` 维持/隔离保证金与 `withdrawable`、`collateral.buckets[].available` 及无独立品种授权名单的账户执行配置/真实账户开关/紧急停用，清理 `EquityReviewCard` 哈希展示且未确认数据绝不显示 `0`；（5）`QuantAgentHall.tsx` 按 `AGENT_ROBOT_INTERACTION_STANDARD.md` 与 `TRADING_HALL_DESIGN_PROTOTYPE_SPEC.md` 升级为双市场 3D 虚拟大厅（满屏连续弧面巨幕接真实目录/K 线/持仓/风控/角色数据 + 同轴粒子库 + 6 节点悬浮屏与真实协作链路，无演示假按钮与假数据）。验证全绿：`pnpm typecheck`、`oxlint --deny-warnings src/modules/quant/ shared/`（0 警告 0 错误）、`pnpm i18n:check`（17 语种 13561 键）、`pnpm check:contrast`、`pnpm build` 与 Playwright 双市场 6 页面真机渲染冒烟（0 JS 异常，缺数据如实展示 `—`/暂不可用）。剩余 EQ-16/19 待定契约适配点已单列于 H05，不修改后端业务，不开启实盘。 |

| 2026-12-05 22:37 UTC | ChatGPT | EQ-16/19 职责收敛 | 实盘交易所返回资金、已实现及未实现盈亏、实际手续费、资金费为数据源；只读对账取消模拟盈亏重算、重复下载成交、公共资金费覆盖前置及历史 FX 前置，已有恢复/风险结算不被覆盖。65 项隔离回归通过，未启用或修改实盘开仓路径，未部署。 |

| 2026-12-05 22:59 UTC | Codex | EQ-20B 最终集中验收 | 复用 Binance 公共适配、既有因子算法和 GBrain MCP，完成真实数据、只读召回及服务器运行核对。源码 05bea209b，上线 eeb8caafa，美股接口和迁移尚未就绪。角色、回放、审批、影子和记忆闭环按 EQ-20A 最终部署后统一复验。 |
| 2026-12-05 23:02 UTC | Antigravity | EQ-20C 最终集中收尾（第 12.00 节） | 同步 `3a6b3d1fc`/`05bea209b`/`f64bfd92c`，完成最终前端契约适配与精简：消费交易所原币种实盘持仓（`entry_price`/`venue_reported_unrealized_pnl`/`pnl_currency`/`venue_reported_margin`）、`spot_balances`、结构化余额与 `venue_cashflows`（不要求历史结算证明）；清除硬编码 `SHADOW ONLY`/`auth=false`/`orders_authorized: false`/`available_usd=unavailable`/`NO MOCK TRADES`/内部任务号文案、无意义 `definition_hash`/`frozen_rule_hash` 及正式准入前端 64 位哈希硬锁；确认 `location.ts`/`query.ts`/`MessageBoundary` 双市场状态与缓存隔离及 Crypto 原功能不变。实测通过：`pnpm typecheck`、`oxlint --deny-warnings src/modules/quant/ shared/`（0 警告 0 错误）、`pnpm i18n:check`、`pnpm check:contrast`、`vitest run src/locales/vocabulary.test.ts`（6/6）、`pnpm build`（`QuantPage-Bju7n59F.js`，28.04s）与 Playwright 生产包双市场真机渲染冒烟（0 JS 异常，缺后端数据全部如实显示 `—`/暂不可用）。不改实盘启用限制、不提交真实订单；受 EQ-20A 统一部署（当前线上 `eeb8caafa` 美股路由 404/缺 PG·CH 迁移）客观阻塞，真实后端在线数据联调待统一部署后签核 `VERIFIED`。 |

| 2026-12-05 23:01 UTC | ChatGPT | EQ-16/19/20A 最终收尾验收 | 原生 notional/positionValue 与已有 Crypto 目录接入双市场敞口；68 项回归通过。真实公共行情42品种、23基准，NVDA 10条K线/10条资金流，2场所行情/会话API 200，隔离PG/CH迁移重复执行通过。正式 PG 只读拒绝迁移，配置缺写连接，未启动Worker或实盘。EQ-20A BLOCKED；EQ-16/19仍DOING，Codex EQ-20B BLOCKED。 |

| 2026-12-06 04:29 UTC | ChatGPT | EQ-20A 正式部署/采集验收 | 正式 PG/CH 迁移完成；18b96a9e2 前后端正式构建及部署完成。保留 API 只读，配置现有采集写入口并验证无交易账本写权限；market Worker active/enabled。42品种/23基准，实际 NVDA 两场所API 200、共用10条K线/资金流且原生价格可用；Crypto BTC采集及研究课题200，68项回归通过。EQ-20A/C 恢复 DOING，EQ-20B 剩余实际研究配置阻塞；无 LIVE 账户/实盘订单。 |

| 2026-12-06 06:18 UTC | Codex | EQ-20B 正式接口复查 | 正式单基准行情、因子和研究路由恢复，用真实已入库行情复算因子，并修复历史窗口结束时刻误判尾部 K 线缺失。实际盘口覆盖及非实盘角色和派发待就绪，GBrain 只读召回成功。 |

| 2026-12-06 07:45 UTC | Codex | EQ-16/19/20A/20B 集中移交 | 复用原资金风险、结算回执及研究 Worker。收敛资金汇总和只读结算，完成美股影子账户、角色与研究环境。用正式 NVDA 行情跑通 DSL 和 GBrain 写入。Python 模型请求和审批入池、影子复盘的业务结果见联合验收记录。 |

后续所有开发者使用实际 UTC 时间追加简明记录。所有工作最终合并 main。本文件是协作约定，不是外部 Agent 已经启动或真实业务已经运行的证明。
