> **历史参考**　旧任务、强制措辞和部署状态仅供历史核查。 当前开发以[统一重构开发文档](AI_NATIVE_PERSONAL_INVESTMENT_AND_LIFE.md)为准。

# OpenMausBot 原生量化模块融合开发进度

> OpenMausBot 源码开发记录。
> 对应任务书：OpenMausBot 原生量化模块融合开发任务书.md。
> S13起进入服务器部署测试；按个人使用环境直接复用现有中间件，使用唯一标记的测试数据，优先事务回滚，测试后核对无残留。未经明确授权不执行真实资金交易或删除历史业务数据。
> 状态表与开发流水记录实际源码进度。

## 当前状态

- 实际开始时间：2026-12-02 04:38 +08:00
- 最后更新时间：2026-12-03（S13服务器测试及测试环境简化）
- OpenMausBot 最初迁移基线：main @ 58dec20；统一集成基线 origin/main @ 5932074d5；研究 @ 2b5069434、交易 @ e4faaacf5
- Alpha-X 源码基线：main @ 48e41c6
- GBrain 源码位置及基线：实际容器二进制 --version = 0.60.411.0；官方 v0.60.411.0 @ 62f924ccf13bb75fdf14dc6cd2767e62aa5ab46a，已从 /tmp/gbrain-p013-upstream Git 对象核对。历史 X-Brain 0.60.739 引用不代表当前部署。
- X-Brain 源码基线：main @ ee85eb0
- 当前批次：S13 服务器构建、运行验收，直接复用原数据库及中间件。
- 当前任务：G03/M04 核心测试已通过；使用原数据库完成实际接入验证，M11/F10仍待收口。
- 必做源码任务：153 项
- 排除/重复能力处置核对：7 项（核对完成后标记 EXCLUDED）
- CODE_DONE：149 / 153
- EXCLUDED：7 / 7
- DOING：3
- BLOCKED：1
- TODO：0
- 下一任务：直接使用已有数据库、GBrain及服务完成剩余部署验收；测试数据按ID清理，不再新增测试数据库容器。G03/M04/F10保留DOING，M11保留BLOCKED。
- 运行测试 / 构建 / 部署：类型检查、完整构建、13项现有自动化测试、API与核心数据库测试通过；生产服务未切换。
- 生产数据及交易配置：原有记录保持不变；原Alpha-X PostgreSQL唯一标记测试写入及回滚验证通过，残留0；未进行真实交易。

## 更新约束

每项开始时标记 DOING；实际源码完成并静态核对后标记 CODE_DONE；明确排除项完成引用核对后标记 EXCLUDED；真正外部阻塞标记 BLOCKED 并记录详细原因。每完成一个菜单、功能或子任务立即追加开发流水并保存本文件，更新统计及恢复指针，然后继续下一项。不因某个任务阻塞而停止其他任务。禁止把未执行的测试或部署写成成功。

## 任务状态表

### 基础及收尾

| ID | 任务 | 状态 | 变更文件 / 记录引用 |
|---|---|---|---|
| F01 | 实际源码清点 | CODE_DONE | 开发流水 F01 |
| F02 | 原生模块入口 | CODE_DONE | src/{App.tsx,state,components,modules/quant,locales}；开发流水 F02 |
| F03 | 引擎与服务基础 | CODE_DONE | engines/alpha-x；server/routes/{quant,table}.ts；shared/quant-market.ts |
| F04 | 身份与数据边界 | CODE_DONE | server/routes/quant.ts；server/{credential-env.ts,bot-box/env.ts}；engine account_scope.py |
| F05 | 原生组件与 API 适配 | CODE_DONE | src/modules/quant；shared/quant-market.ts；server/routes/quant.ts |
| F06 | 业务角色注册和认知 | CODE_DONE | quant-role-context.ts、server/index.ts；既有 Chief 标志与六个绑定角色 |
| F07 | 双向任务关联 | CODE_DONE | S08第一批：已有研究、回放、专业回执及新增Campaign/经验验证双向引用；子job继承origin，task_links按所属用户与当前线程从原持久记录恢复Bot私有引用，原生业务页面显示来源。旧X-Brain导入另见H05。 |
| F08 | 功能覆盖静态核对 | CODE_DONE | S08：160条显式代理路由逐条匹配165条Python声明（67 POST、93 GET，0缺失），14个量化菜单均有渲染分支；已知未完成业务明确保留原状态，不将静态覆盖当作运行验收。 |
| F09 | 原功能保护静态核对 | CODE_DONE | S08：取回初始基线58dec200c73ba71c04f9e5dc54a067fd7a142385，核对全量diff无跟踪文件删除/重命名，公共路由保留、聊天/应用/模型/任务等原入口与新增量化隔离；公共代码改动仍需统一功能回归。 |
| F10 | 文档及最终源码交付 | DOING | S10：S09双方提交统一合并、共同路由/文案及静态核对、最新源码交付清单已完成；G03/M04与G02/M11仍未收口，最终全量交付不标CODE_DONE。 |

### 页面与菜单

| ID | 任务 | 状态 | 变更文件 / 记录引用 |
|---|---|---|---|
| M01 | 交易中心 / 交易总览（`steady-trader`、`comprehensive`、`arena-assets`） | CODE_DONE | S04：全账户资产总览（分来源、时间及账户钻取）、原新旧账户快照证据、逐事件播放/暂停/步进与历史行情回放已接。沿用统一头像，不复制旧 sprite。仅源码完成。 |
| M02 | 市场行情（`klines`） | CODE_DONE | S05 第二批：四小时多标的资金流、大小单净额、OI及资金费对照；原三秒 SSE 初始/变更/心跳通过 Bot 认证及 Relay，历史使用只读截止点，原生市场工具接通。 |
| M03 | 宏观情报（`macro-intelligence`） | CODE_DONE | MacroWorkspace.tsx、news_signal_routes.py；原生宏观摘要、同期市场、来源、计划和历史任务 |
| M04 | AI Trader（trader-management） | DOING | S11：复用G03权威只读库存和既有清理回执，私有/退役/共享归属未知/未完写入均明确阻断；未配置原生库存及验收，物理删除默认关闭。 |
| M05 | 因子中心（`factor-library`） | CODE_DONE | S05 第二批：全因子最新值、IC/ICIR、原始符号一致率、衰减、近7日趋势、样本数、排序/筛选/收藏/复制；原批量计算估算、Worker分阶段进度和实际写入回执接通。通用物理删除仍归既有未完成项。 |
| M06 | 策略实验室（`strategy-lab`） | CODE_DONE | S04：策略历史回放净收益排名、因子评分（IC/ICIR、符号一致率、7日IC）、账户策略记忆及回执接入；复用原研究、审批、策略池与再验证页面。仅源码完成。 |
| M07 | 信号中心（`signal-management`） | CODE_DONE | S06 第三批：原指标分布、复合主动买卖量、六类MACD事件、阈值/组合回放、K线上下文及AI动态取证、草稿保存、历史报告与信号中心接通；Classic执行仍由原服务消费。 |
| M08 | 交易分析（`attribution`） | CODE_DONE | S06 第三批：标的/操作/总计/因子归因、原账户策略/提示词/信号池/决策链动态取证，诊断与建议、回执、原历史会话及原生页面接通；原Binance历史手续费无数据源，不伪造净收益。 |
| M09 | 交易所管理（`exchange-management`） | CODE_DONE | TradingWorkspaces.tsx；加密维护、账户绑定、删除、连接能力及余额检查 |
| M10 | 数据中心（`data-collection`、`data-flow-monitor`） | CODE_DONE | S07第二批：原已保存市场快照、原决策/分析/复盘业务输出与实际请求context钻取，native专业任务输入/输出及真实回执，历史深链接按保存的标的与来源定位，配合原采集/回填/监控/回放页面收口。不复制原提供方原始请求头或含凭据传输记录。 |
| M11 | 交易中心内手动交易（`hyperliquid`（原手动交易）） | BLOCKED | S04：只读手动交易入口、账户余额、仓位及挂单已接；手动委托写入源码操作被工具安全检查拦截，未执行，未写入交易模块。 |
| M12 | 风险管理（AI Trader / 策略实验室中的风控页面） | CODE_DONE | S04：既有风控设置、授权、保护、恢复及独立风控证据页面收口；修正风险交易所选择，展示运行限额、资本状态、准入与再验证回执。仅源码完成。 |
| M13 | 量化模块日志 + 项目监控（`system-logs`） | CODE_DONE | S07第二批：持久化八类业务日志与原进程当前日志滚动窗口接通；现有Worker通过标准非阻塞日志队列投递Redis最近500条，级别/来源/关键词/统计、原业务详情、SSE与断线轮询。当前窗口仅应用日志模板/异常类型，原进程历史内存日志无法迁移。 |
| M14 | 量化模块设置（`settings` 中量化专用部分） | CODE_DONE | S07第五批：四类连接配置及探测、原记忆开关/GBrain超时、保存待重启、运行状态、七个writer配置位置比较；旧固定原生组件不设伪开关，执行归属不从通用设置改写。 |
| M15 | 公共共享记忆入口（`gbrain-memory`） | CODE_DONE | Bot 设置概览、src/modules/memory、GBrain default 直连路由 |
| M16 | 公共项目监控入口（X-Brain 已有系统总览） | CODE_DONE | server/routes/project-monitoring.ts；src/modules/monitoring；engines/.../service_health.py |

### 行情、数据、因子

| ID | 任务 | 状态 | 变更文件 / 记录引用 |
|---|---|---|---|
| A01 | 交易所市场数据 | CODE_DONE | 原 Binance/Hyperliquid 公共行情客户端、canonical 历史采集、报价/24h/资金费/OI 原生 API、市场页及 quant_market_read ticker |
| A02 | K 线采集 | CODE_DONE | 主源分钟 Worker、真实 Binance 校验归档、Hyperliquid 补齐、原任务回执和闭合缺口 |
| A03 | 资金流及微观结构 | CODE_DONE | flow.py、trade_flow.py、market_chart.py；开发流水 A03 |
| A04 | 市场上下文及状态 | CODE_DONE | S05 第二批：原记录数量及Top因子配置全链保存消费；复用原研究行情上下文投影与时间窗口、训练集冻结、宏观可得时点、分段因子引用；清算及标准化事件按原数据源能力提供，不伪造。 |
| A05 | 数据中心后端 | CODE_DONE | collection_jobs.py、collection_status.py、market_worker.py、Bot 与 Python 路由 |
| A06 | 因子注册与定义 | CODE_DONE | S05：原内置注册表与 Alpha-X 完全一致；统一内置/自定义定义指纹，新闻保留发布版本；既有表达式定义、启停、研究目录和依赖删除已接。旧快照保持原哈希。 |
| A07 | 因子计算及历史 | CODE_DONE | S05：闭合段因果历史保留原 RANK/ZSCORE 整段定义，各历史时点按前缀末值重建；预览与历史同口径、有效性消费已保存因果值。长历史计算成本待运行验收。 |
| A08 | 因子有效性及快照 | CODE_DONE | S05：复用独立交易周期原候选池冻结，SHADOW/LIVE 推理前持久化真实快照及引用；已有匹配、研究、新闻、有效性与手动冻结接通；无历史统计版本不伪造历史证明。 |

### 策略与研究

| ID | 任务 | 状态 | 变更文件 / 记录引用 |
|---|---|---|---|
| B01 | 策略定义及版本 | CODE_DONE | strategy_schema.py、holding_schema.py、strategy_versions.py、StrategyWorkspace.tsx |
| B02 | 初始化及策略生成 | CODE_DONE | 并行源码集成：AI_PYTHON 初始化及策略生成；B02-R01（`1cf626e`）、B02-R02（`89b672d`）；分支 2b5069434 |
| B03 | 研究任务引擎 | CODE_DONE | 并行源码集成：完整研究工作流、实验与续跑；B03-R01（`ef8a785`）、B03-R02（`c8944af`）、B03-R03（`89b672d`）、B03-R04；分支 2b5069434 |
| B04 | 回测与评估 | CODE_DONE | 并行源码集成：Campaign 批次、回测评估；B04-R01（`c8944af`）、B04-R02（`89b672d`）、B04-R03；分支 2b5069434 |
| B05 | 验证与审批 | CODE_DONE | 并行源码集成：Campaign 批量验证与审批；B05-R01（`c8944af`）、B05-R02；分支 2b5069434 |
| B06 | 策略池及匹配 | CODE_DONE | 并行源码集成：候选机会池与决策消费；本次收口：正式席位、闭合因子机会池、专业决策、信号与计划事务；分支 e4faaacf5 |
| B07 | 影子交易 | CODE_DONE | 并行源码集成：连续影子交易；本次收口：闭合分钟、影子成交、加减仓/退出与资金费；分支 e4faaacf5 |
| B08 | 准入及再验证 | CODE_DONE | 并行源码集成：准入及再验证；本次收口：观察记账、正式准入及 XT02 再验证触发/结果消费；分支 e4faaacf5 |
| B09 | 研究调度与复盘 | CODE_DONE | 并行源码集成：自动研究调度；B09-R01（`66cdaee`）、B09-R02（`89b672d`）；分支 2b5069434 |

### 交易与风控

| ID | 任务 | 状态 | 变更文件 / 记录引用 |
|---|---|---|---|
| C01 | 交易账户及 Trader | CODE_DONE | trading_account_views.py、trader 配置及原账户创建、匹配配置和状态 |
| C02 | 交易周期 | CODE_DONE | 并行源码集成：自动交易周期；本次收口：SHADOW/LIVE 原周期与实际专业任务回执；分支 e4faaacf5 |
| C03 | 交易计划及持仓管理 | CODE_DONE | 并行源码集成：交易计划与持仓管理；本次收口：计划状态、原策略持仓归属、保护管理和退出；分支 e4faaacf5 |
| C04 | 交易执行器 | CODE_DONE | 并行源码集成：交易执行器；本次收口：原双交易所适配、风险校验和订单持久化；分支 e4faaacf5 |
| C05 | 订单及成交 | CODE_DONE | 并行源码集成：订单及成交对账；本次收口：实际订单、成交、费用、原交易所收益及恢复；分支 e4faaacf5 |
| C06 | 资产及收益 | CODE_DONE | trading_portfolio.py；账户资产与冻结余额、两所原权益快照和真实账本收益 |
| C07 | 独立风控 | CODE_DONE | 并行源码集成：独立风控；本次收口：独立账户资本风控、心跳及风险事件；分支 e4faaacf5 |
| C08 | 持仓保护及异常处理 | CODE_DONE | 并行源码集成：持仓保护及恢复；本次收口：保护订单归属、替换、异常恢复和到期退出；分支 e4faaacf5 |
| C09 | 实盘授权及准入 | CODE_DONE | 并行源码集成：实盘授权及门禁；本次收口：原授权、绑定、模式、门禁及紧急停止；分支 e4faaacf5 |
| C10 | 经典交易引擎兼容 | CODE_DONE | docs/QUANT_CLASSIC_COMPATIBILITY.md；原经典交易所有权及兼容矩阵 |

### 新闻、信号与公共业务

| ID | 任务 | 状态 | 变更文件 / 记录引用 |
|---|---|---|---|
| D01 | 新闻采集和分类 | CODE_DONE | news_worker.py、news_collection.py；原采集源、关键词及专业新闻模型分类 |
| D02 | 宏观情报和新闻因子 | CODE_DONE | news_publication.py、news_schedules.py、news_market_context.py、news_memory_outbox.py、news_factor_evidence.py |
| D03 | 信号系统 | CODE_DONE | S06 第三批：原信号规则、池边沿、复合条件、六种MACD、历史回放及专业任务工具链收口；核对原signal_detection_service到trading_strategy的pool_id/trigger_log_id契约，保留原Classic消费所有权。 |
| D04 | 归因及绩效 | CODE_DONE | S06 第三批：按原非零已实现收益和factor:触发类型分组，动态归因工具消费实际证据；原手续费函数仅查询HyperliquidTrade，Binance旧费用缺失作为原能力边界记录。 |
| D05 | 复盘与专业经验 | CODE_DONE | S06收尾：原冻结规则、真实来源episode、原确定性训练/OOS结果再评价、原remember_pattern回执与发布事务接通；原成熟计划/反事实、离线评价及周期建议链路已接。真实运行待统一验收。 |
| D06 | 业务 API 与实时传输 | CODE_DONE | S07第五批：原账户资产、余额、持仓、成交、订单与决策持久化提交后可选PG通知，原生SSE差量及原10秒采样、断线轮询；保留原身份和数据契约，未部署通知SQL。 |
| D07 | 数据与配置兼容 | CODE_DONE | S08第一批：原数据库与历史ID继续复用；原78张主库、2张快照、12张ClickHouse表字段/类型契约及可视化缺项/类型报告，保留原连接池环境键、独立writer与原迁移边界；仅源码收口，不声称实际旧库迁移完成。G05/H05仍负责旧远端映射。 |
| D08 | 模块生命周期与资源边界 | CODE_DONE | S07第四批：11个独立Worker、既有心跳、SIGTERM/SIGINT循环边界停止、风险账户线程回收；独立API与Worker的systemd target及实例模板。原执行所有权与资源边界保留；仅源码完成。 |

### 机器人角色适配

| ID | 任务 | 状态 | 变更文件 / 记录引用 |
|---|---|---|---|
| R01 | 大总管 | CODE_DONE | Chief 原生角色说明、工作区工具和现有任务委派 |
| R02 | 分析 | CODE_DONE | analysis 稳定角色上下文及行情、策略池、风险查询 |
| R03 | 决策 | CODE_DONE | 并行源码集成：决策机器人适配；本次收口：专业分析/决策、事实行情、角色记忆、结构化回执；分支 e4faaacf5 |
| R04 | 新闻 | CODE_DONE | news 稳定角色上下文、新闻工具及已有普通与复杂模型绑定 |
| R05 | 复盘 | CODE_DONE | S06收尾：原成熟计划/反事实复盘，Classic闭合episode、离线评价、冻结规则创建/评价/发布及回执，统一reflection角色、页面及原生工具接通。 |
| R06 | 量化研究 | CODE_DONE | 并行源码集成：研究机器人适配；R06-R01（`5e24148`）、R06-R02（`0f8cbdb`）、R06-R03；分支 2b5069434 |
| R07 | 审批 | CODE_DONE | approval 稳定角色上下文、专业审批和证据读取 |

### 原生业务工具

| ID | 任务 | 状态 | 变更文件 / 记录引用 |
|---|---|---|---|
| T01 | system / trader | CODE_DONE | quant_workbench 的模块状态、账户列表与交易员运行配置 |
| T02 | market | CODE_DONE | agents MCP、server/routes/quant.ts 与 Alpha-X canonical 行情/分类抽取 |
| T03 | factor | CODE_DONE | 因子查询、预览、冻结、历史物化及有效性重算均有原生工具；使用既有量化路由 |
| T04 | strategy | CODE_DONE | quant_workbench 的策略版本、席位、当前匹配、审批及准入证据 |
| T05 | research | CODE_DONE | quant_workbench 的研究提交、读取、取消及真实回执；使用现有绑定和账户身份 |
| T06 | backtest | CODE_DONE | 并行源码集成：回测评估工具；T06-R01（`0f8cbdb`）、T06-R02；分支 2b5069434 |
| T07 | portfolio / execution | CODE_DONE | 并行源码集成：交易执行工具；本次收口：原生持仓、机会池、计划、订单核对及保护管理；分支 e4faaacf5 |
| T08 | risk | CODE_DONE | quant_workbench 的账户风险约束、准入状态、实盘及保护订单的真实风险证据 |
| T09 | news / signal | CODE_DONE | agents-quant-news-signals.ts、quant-news-signal-tool.ts、news_signal_routes.py；新闻、宏观及信号证据查询 |
| T10 | reflection | CODE_DONE | S06收尾：原归因/复盘读取、规则创建/评价/发布，既有quant_workbench的reflection专属写入工具及原发布回执接通。 |
| T11 | memory | CODE_DONE | agents-quant-memory.ts、quant-memory-tool.ts、quant_memory.py；共享检索、候选提交、记录及来源读取 |
| T12 | task / artifact | CODE_DONE | S08第一批：原生任务查询、专业任务业务引用与状态、实际研究实验manifest和受账户授权/哈希校验的文本预览工具，保留原完整下载和原工件目录。 |

### GBrain 记忆融合

| ID | 任务 | 状态 | 变更文件 / 记录引用 |
|---|---|---|---|
| G01 | 直接访问与契约 | CODE_DONE | server/shared-memory.ts、quant_memory.py、memory_worker.py；Bot 与独立引擎直连 GBrain default |
| G02 | 通用记忆管理 | CODE_DONE | S11：实测二进制版本0.60.411.0及官方同版本源提交，原生指纹/向量去重、supersession、contested提案及版本契约核对；Bot严格committed、真实替换ID、降级及冲突提案回执。所有者提案按原生GBrain授权处理，不重建。 |
| G03 | 记忆生命周期 | DOING | S11：原生PG facts/sources/persistence_requests只读库存及同源/实体/ID的原生所有者committed撤销回执接续源码已接；独立只读角色与Source incarnation尚未配置/验收，历史私有事实须原生所有者权限，未知来源仍需内容核证。；2026-12-11 Home NVDA 离线研究 Fact `879` 已在原私有实体写入并召回，BTC Fact `880` 已被后续研究纳入点时冻结上下文。长期与远期实际归纳仍待验收。 |
| G04 | 原生记忆页面 | CODE_DONE | S09/S10：原生页面接通已知版本/关联、replaces、forget及真实回执；历史身份与退役索引清理状态，完整覆盖未验证明确显示；S11原生去重、替换及冲突提案回执，不提供模拟合并。 |
| G05 | 历史兼容 | CODE_DONE | S09/S10：Adaptive、退役索引、Classic、生态四类历史来源及远端ID、本地证据、归并目标映射已接，保留原身份和回执，常规业务统一default。 |

### X-Brain 依赖解除

| ID | 任务 | 状态 | 变更文件 / 记录引用 |
|---|---|---|---|
| H01 | 生产依赖静态盘点 | CODE_DONE | 开发流水 H01 |
| H02 | 业务任务替换 | CODE_DONE | S09/S10：独立分析及决策预览、原结构化双轮取证、冻结快照和回执、市场指纹及原历史经验、风控预览、Chief及Trader原生入口已接；不调用订单执行路径。源码未运行验证。 |
| H03 | 记忆依赖替换 | CODE_DONE | S08：原生研究、宏观、成熟影子、经典复盘及交易角色记忆读取/投递均走GBrain default/原本地证据与独立记忆Worker；量化引擎没有运行中的X-Brain客户端依赖。旧Classic所有权保留，历史来源清理由G03/G05负责。 |
| H04 | 重复平台能力清理 | CODE_DONE | S08：原生引擎无X-Brain桥接器、工作流、模型路由、通用任务调度或旧A2A运行依赖；保留OpenMausBot原应用目录对接X-Brain及原历史表，不删除或停用外部平台部署。 |
| H05 | 历史任务保留 | CODE_DONE | S09/S10：可选原X-Brain只读库，按原业务ID、历史实例/线程及handoff状态转换关联原账户任务；无可信归属不导入、不重放。真实旧库读取待统一验收。 |

### 项目监控

| ID | 任务 | 状态 | 变更文件 / 记录引用 |
|---|---|---|---|
| P01 | 服务目录与状态 | CODE_DONE | 项目监控读取 Bot、引擎、采集 Worker、GBrain 和三种基础设施状态；开发流水 P01 |
| P02 | 量化运行状态 | CODE_DONE | S07第一批：已有交易周期/独立风险/成交对账实际心跳接入统一监控；分开SHADOW/LIVE周期状态，按实际所有权配置及worker报告展示处理数、失败、风险通过和对账统计，不推断交易授权。 |
| P03 | 基础设施状态 | CODE_DONE | S07第五批：Bot本地CPU/内存/磁盘、显式启用Docker容器状态数、Linux当前网络命名空间累计收发字节，原生监控及三语文案；远端主机不假定为已监控。 |
| P04 | 统一日志与诊断 | CODE_DONE | S07第二批：原统一日志工作台的八类持久记录关联钻取、原模型与市场证据、原交易/记忆/研究/匹配回执详情、当前进程日志滚动窗口及真实级别统计、过滤、分页、导出与实时刷新接通。日志原始敏感参数不返回。 |
| P05 | 原生监控页面 | CODE_DONE | src/modules/monitoring/ProjectMonitoringPage.tsx；Bot 设置概览入口 |

### 排除与重复能力处置

| ID | 任务 | 状态 | 变更文件 / 记录引用 |
|---|---|---|---|
| X01 | Alpha-X `applications` 应用中心 | EXCLUDED | 开发流水 X01 |
| X02 | Alpha-X `hyper-ai`、`model-chat` | EXCLUDED | 开发流水 X02 |
| X03 | `soul-prompts`、`model-access` | EXCLUDED | 开发流水 X03 |
| X04 | Alpha-X 登录、注册、全局设置、全局导航 | EXCLUDED | 开发流水 X04 |
| X05 | `premium-features`、无关商业/排名功能 | EXCLUDED | 开发流水 X05 |
| X06 | X-Brain Agent/模型/任务/工作流/邮箱/应用中心 | EXCLUDED | 开发流水 X06 |
| X07 | 标准 A2A、OpenAgents 等 | EXCLUDED | 开发流水 X07 |


## 依赖及真实阻塞

| 任务 ID | 具体阻塞 | 已完成部分 | 继续执行的其他任务 | 解除条件 |
|---|---|---|---|---|
| G02 | 已解除原源码缺失阻塞 | 精确版本0.60.411.0及原生去重、版本及冲突回执契约已核对与接通 | G03/M04 | 所有者专属审查继续使用原生GBrain，不在Bot代决策 |

| M11 | 远程手动委托写入模块源码操作被工具安全检查拦截 | 双交易所只读交易页面、真实余额/仓位/挂单及现有成交记录 | M01、M04、M06、M12 | 获得可审阅的实际手动交易实现，且仍需静态核对原业务及资金风控边界 |

| G03/M04 | 原生远端recall仅world、最多100且折叠副本；私有forget限制为原生所有者 | 可选权威只读PG库存及已提交原生所有者撤销回执对账源码 | G04/G05/H02/H05 | 由所有者提供独立只读角色及default incarnation，核对真实库存及原生撤销回执；未知归属不按ID猜测 |

## 新增业务子任务

如果实际源码存在清单遗漏的功能，补充父任务下的子任务，例如 M06-01。不能为了减少任务数量而丢弃业务。每个子任务独立更新进度和记录。

| 子任务 ID | 父任务 | 实际源功能 | 状态 | 文件及记录 |
|---|---|---|---|---|
| A06-01 | A06 | 自定义表达式函数、定义保存及行情预览 | CODE_DONE | factor_expression_engine.py、custom_factor_definitions.py、FactorExpressionEditor.tsx |
| A08-02 | A08 | 按现有证据契约生成账户冻结快照 | CODE_DONE | factor_snapshot.py、news_factor_evidence.py、Bot 与 Python 量化路由 |
| A07-03 | A07 | 因子观测与重建值的独立时点查询 | CODE_DONE | factor_reads.py、shared/quant-factors.ts、因子中心 |
| A08-03 | A08 | 新闻发布和有效性统计时间线 | CODE_DONE | news_factor_evidence.py、factor_reads.py、因子中心 |
| A08-04 | A08 | 滑动窗口因子有效性手动重算与写入 | CODE_DONE | factor_effectiveness.py、Bot 与 Python 路由、因子中心 |
| T03-01 | T03 | 因子原生查询与闭合行情表达式预览 | CODE_DONE | agents-quant-factor.ts、能力令牌路由、工具目录 |
| A05-01 | A05 | 数据中心的实际存储覆盖及回填状态 | CODE_DONE | collection_status.py、CollectionWorkspace.tsx、Bot 与 Python 路由 |
| A05-02 | A05 | 采集配置、回填提交和采集运行状态 | CODE_DONE | collection_jobs.py、market_worker.py、collection_status.py、CollectionWorkspace.tsx |
| A04-01 | A04 | 实时行情、微观结构与可追溯的状态阈值 | CODE_DONE | live_market.py、trade_flow.py、market_regime.py、市场页和量化路由 |
| A04-02 | A04 | 公共市场上下文与原生行情工具 | CODE_DONE | market_context.py、Python 与 Bot 路由、agents-quant-market.ts |
| M10-01 | M10 | 账户快照、机器人历史、已记录事件和行情回放 | CODE_DONE | market_evidence.py、CollectionTimeline.tsx、Bot 与 Python 路由 |
| B02-01 | B02 | 已有账户策略初始化、批次及子任务回执 | CODE_DONE | strategy_initializations.py、StrategyInitializations.tsx、Bot 与 Python 路由 |
| B03-01 | B03 | 已有研究任务、步骤、实验及候选回执 | CODE_DONE | strategy_research_history.py、StrategyResearchHistory.tsx、Bot 与 Python 路由 |
| B03-02 | B03 | 研究请求校验及实际历史窗口预览 | CODE_DONE | research_request.py、research_window.py、StrategyResearchHistory.tsx、Bot 与 Python 路由 |
| A07-02 | A07 | 内置最新因子值与独立闭合周期调度 | CODE_DONE | factor_worker.py、factor_materialization.py、引擎说明 |
| A08-01 | A08 | 按归属及可得时点读取账户因子冻结快照 | CODE_DONE | factor_snapshot_reads.py、量化路由与因子中心 |
| A07-01 | A07 | 内置因子的闭合历史计算与幂等物化 | CODE_DONE | factor_materialization.py、factor_series.py、factor_market_evidence.py、量化路由与因子中心 |
| M05-01 | M05 | 因子目录、真实市场观测和已保存有效性读取 | CODE_DONE | FactorWorkspace.tsx、factor_reads.py、量化路由 |
| M02-01 | M02 | 账户下已保存分析、决策与行情快照回放 | CODE_DONE | MarketChart.tsx、QuantPage.tsx、market_evidence.py、量化路由 |

| B03-03 | B03 | 闭合窗口回放任务、取消与租约 | CODE_DONE | research_jobs.py、research_worker.py、Bot 与 Python 路由 |
| B04-01 | B04 | 原内核的历史回放、成本及回撤回执 | CODE_DONE | research_backtest.py、policy_replay.py、策略实验室 |
| B04-02 | B04 | 正式回放的 owner 级窗口暴露账本 | CODE_DONE | validation_exposure.py、research_jobs.py、shared/quant-strategy.ts |
| B04-03 | B04 | 整改研究候选批次冻结与全成员正式回放预留 | CODE_DONE | validation_batches.py、validation_exposure.py、review_followup.py |
| M14-01 | M14 | 原研究资源、预设、课题、因子偏好和初始化配置 API | CODE_DONE | research_configuration.py、research_configuration_contract.py、quant_api.py、quant.ts |
| M14-02 | M14 | 量化专用原生配置菜单和审批策略编辑 | CODE_DONE | QuantResearchSettings.tsx、QuantPage.tsx、location.ts、research_configuration.py、三语文案 |
| B09-03 | B09 | 原账户预设、因子偏好和调度配置消费统一 | CODE_DONE | native_initialization.py、native_research_schedule.py、research_configuration.py、research_jobs.py |

| B02-02 | B02 | 串行初始化、取消、证据计数与预算边界 | CODE_DONE | native_initialization.py、研究 Worker、初始化页面 |
| B03-04 | B03 | 模板与 AI DSL 候选、回放和专业任务回执 | CODE_DONE | research_candidates.py、professional_quant.py、research_jobs.py |
| B03-05 | B03 | Python 实验历史、源码证据、工件清单及原生页面 | CODE_DONE | python_laboratory.py、research_artifacts.py、research_experiment_source.py、PythonLaboratory.tsx、量化路由 |
| B03-06 | B03 | Python 冻结数据及原工件读写契约 | CODE_DONE | research_dataset.py、research_artifacts.py、research_record_encoding.py |
| B03-07 | B03 | Python 实验子进程与实验记录执行组件 | CODE_DONE | research_python_launcher.py、research_python_policy.py、research_process_runner.py、research_python_contract.py、research_python_experiment.py |
| B03-08 | B03 | 已记录实验工件下载 | CODE_DONE | python_laboratory.py、quant_api.py、quant.ts、PythonLaboratory.tsx、三语文案 |

| B05-01 | B05 | 原生审批预检、结构化审批及原策略席位事务 | CODE_DONE | strategy_review.py、StrategyEvidence.tsx、研究 Worker |
| B06-01 | B06 | 策略池、匹配、激活及准入证据 | CODE_DONE | strategy_evidence.py、StrategyEvidence.tsx、原生工具 |
| F07-01 | F07 | Bot 任务和研究双向业务引用 | CODE_DONE | quant.ts、store.ts、professional-task.ts、research_jobs.py |
| M13-01 | M13 | 量化业务历史运行诊断 | CODE_DONE | quant_diagnostics.py、QuantDiagnostics.tsx |

| B05-02 | B05 | 草稿正式验证与评估证据入库 | CODE_DONE | research_jobs.py、StrategyResearchHistory.tsx |
| B05-03 | B05 | 原自动审批候选发现与入队 | CODE_DONE | strategy_review.py、research_worker.py |
| B05-04 | B05 | 研究角色对审批异议答辩及多轮裁决 | CODE_DONE | strategy_review.py、strategy_evidence.py |
| B05-05 | B05 | 手动整改研究与原规则基线证据 | CODE_DONE | review_research.py、research_candidates.py、quant_api.py、quant.ts、StrategyEvidence.tsx |
| B05-06 | B05 | 整改候选正式复核、再次送审及父子任务证据 | CODE_DONE | review_followup.py、review_research.py、strategy_review.py、research_worker.py、研究详情 |
| B05-07 | B05 | 原审批与整改讨论线程、复核子任务时间线 | CODE_DONE | review_discussion.py、quant_api.py、quant.ts、StrategyEvidence.tsx、三语文案 |
| B06-02 | B06 | 确定性匹配预览和影子账户手动发布 | CODE_DONE | strategy_match_preview.py、factor_snapshot.py、StrategyEvidence.tsx |
| B06-03 | B06 | 原影子账户闭合周期自动匹配及 Worker 心跳 | CODE_DONE | matching_worker.py、strategy_match_preview.py、service_health.py、项目监控 |
| B06-04 | B06 | 正式席位入场机会池、完整比较校验及信号预留组件 | CODE_DONE | entry_candidate_service.py、strategy_review.py、quant_api.py、quant.ts、StrategyEvidence.tsx |
| B06-05 | B06 | 入场候选因子快照与信号预留事务绑定 | CODE_DONE | entry_candidate_service.py |
| B09-01 | B09 | 既有定时计划的串行调度与回执 | CODE_DONE | native_research_schedule.py、research_worker.py |
| B09-02 | B09 | 原研究计划的间隔、课题数量、启停和 revision 编辑 | CODE_DONE | native_research_schedule.py、quant_api.py、quant.ts、StrategyResearchHistory.tsx、三语文案 |
| C03-01 | C03 | 原影子入场取消与计划事件 | CODE_DONE | trading_plan_settings.py、TradingWorkspaces.tsx |
| C03-02 | C03 | 影子计划通用状态转换与事件事务 | CODE_DONE | trading_plans/plan_state.py、trading_plan_settings.py |
| B07-01 | B07 | 影子资金费结算与官方区间证据组件 | CODE_DONE | trading_plans/shadow_funding.py |
| B07-02 | B07 | 影子入场成交、保护触发及退出账本 | CODE_DONE | trading_plans/shadow_fills.py |
| B07-03 | B07 | 已有影子计划闭合分钟对账与持久化游标组件 | CODE_DONE | trading_plans/shadow_reconciliation.py |
| C03-03 | C03 | 按原持仓归属与策略约束模拟减仓 | CODE_DONE | trading_plans/shadow_reconciliation.py、position_kernel.py |
| C03-04 | C03 | 影子加仓、信号消费及无效持仓动作拒绝 | CODE_DONE | trading_plans/shadow_reconciliation.py、entry_candidate_service.py |
| B08-01 | B08 | 影子观察区间及准入证据预览 | CODE_DONE | shadow_admission.py、trading_account_views.py、TradingWorkspaces.tsx、shared/quant-trading.ts |
| C07-02 | C07 | 原账户敞口、保证金及未成交预留风险计算 | CODE_DONE | trading_plans/portfolio_risk.py、shadow_portfolio.py |
| C07-01 | C07 | 既有决策的确定性风控复核 | CODE_DONE | trading_risk_review.py、trading_risk_engine.py |

## 实时开发流水

以下为记录格式示例，不是实际完成记录。每完成一项，追加真实记录：

```markdown
### YYYY-MM-DD HH:mm:ss ±TZ | [ID] 任务名称
- 状态：CODE_DONE / BLOCKED / EXCLUDED
- 来源：实际仓库与文件
- 变更：实际目标仓库和文件路径
- 完成内容：实际业务、功能或页面
- 适配内容：复用的 Bot 原生机制及必要改造
- 静态核对：实际检查的调用链、引用、数据契约
- 运行测试：未执行（仅源码开发）
- 剩余依赖/阻塞：具体说明
- 下一任务：[ID] 名称
```

<!-- Codex 从此处追加真实开发流水，不覆盖已有记录。 -->

### 2026-12-02 04:39:52 +08:00 · [F01] 实际源码清点

- 状态：CODE_DONE
- 来源：Alpha-X 前端 main.tsx、Sidebar.tsx、XArenaDashboard.tsx，Python backend/main.py 与 backend/api；OpenMausBot AGENTS.md、DESIGN.md、src/App.tsx、src/state/store.tsx、server/index.ts、server/bot-api-host.ts；X-Brain apps/api/src/fusion、apps/api/src/gbrain.ts。
- 变更：docs/QUANT_MIGRATION_PROGRESS.md。
- 完成内容：OpenMausBot 要求 Node ≥24，使用 React 19、Vite 7、TypeScript 7、Vitest 4；Alpha-X Python ≥3.12，FastAPI/SQLAlchemy 2/ClickHouse。三个本地 Git 工作区开工前干净。GBrain 暂无本地服务端基线，已有 MCP 客户端可供契约追踪。
- 页面与业务入口：
  - M01/M04/M09/M11/M12：components/{portfolio,arena,steady,trader,hyperliquid} → arena_routes、account_routes、trader_runtime_routes、exchange_connection_routes、order_routes、hyperliquid[_action]_routes → trading_engines 与交易所适配器。
  - M02/M10：components/{klines,collection,monitor} → market_data_routes、kline_routes、data_management_routes、data_record_routes → canonical_market、ClickHouse、采集器及持久化快照。行情原页的账户观点、保存快照与时间线依赖单独业务路由。
  - M05/M06：components/{factor,strategy-lab} → factor_routes、adaptive_routes、adaptive_research_routes、ecosystem_routes → factors、adaptive_strategies、backtest。实验室包含 Python 实验、候选、固定策略池、证据管理、审批和研究历史。
  - M03/M07/M08：EcosystemWorkbench.MacroIntelligence、SignalManager、AttributionAnalysis → market_intelligence_routes、news_routes、signal_routes、analytics_routes。
  - M13/M14：SystemLogs、SettingsPage → system_log_routes、system_routes、config_routes。
  - M15/M16：GBrainMemory、X-Brain fusion/system-overview.ts。GBrain 直连参考为 services/memory/gbrain_client.py 和 X-Brain gbrain.ts。
- 适配内容：Bot 工作区由 App.tsx 的 activeView 分派，工具入口按侧栏模式呈现，复用 ToolPage 和 lazy screen。业务路由经过 Bot 全局请求认证。专业推理由 bot-api-host.ts 和既有 Professional Task 绑定处理。
- 静态核对：检查页面分支与后端注册。Alpha-X 原主进程启动还包含前端构建、数据初始化、桥接、采集和 Worker。量化行情服务将使用独立入口。
- 剩余依赖：GBrain 服务端能力与缺失项需在 G01/G02 进一步确认。
- 下一任务：[H01] 生产依赖静态盘点。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 04:40:10 +08:00 · [H01] 生产依赖静态盘点

- 状态：CODE_DONE
- 来源：Alpha-X backend/main.py、api/xbrain_bridge_routes.py、api/application_routes.py、services/{xbrain_bridge,xbrain_business,application_bridge}.py、services/memory；X-Brain apps/api/src/fusion/{system-overview,memory-semantic-update,project-memory-publications}.ts。
- 变更：docs/QUANT_MIGRATION_PROGRESS.md。
- 完成内容：桥接线程读取账户/角色身份、发送心跳和运行回执、轮询收件箱及派发只读状态和研究 handoff，游标与回执表为 xbrain_bridge_cursors/outbox/inbox。xbrain_business 以 X-Brain task_id 关联实际研究任务。应用 SDK 和应用研究回执共用桥接传输，但归属源应用中心。原生研究、决策回忆和 Worker 记忆输出另有 GBrainClient 直连路径。
- 适配内容：业务 job/link 与旧回执分别保留，Bot 原生任务替换桥接派发，记忆沿直连契约，应用 SDK 按 X01 排除。
- 静态核对：从 main.py 的注册及启动入口追到桥接循环、应用回执、账号证据 API 及记忆调用点。
- 下一任务：[F02]/[F03] 原生入口与引擎。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 04:45:36 +08:00 · [F02] 原生模块入口

- 状态：CODE_DONE
- 来源：Bot 工具导航、activeView、lazyScreen、ToolPage、语言包；Alpha-X 主菜单范围。
- 变更：src/App.tsx、src/state/{store.tsx,new-chat.ts}、src/components/{SidebarFooterNav,SidebarPhoneBar,SidebarProfileMenu,lazy-screens}.tsx、src/modules/quant/{location.ts,QuantPage.tsx}、src/locales/{en,zh,zh-tw}.json。
- 完成内容：单一量化业务入口进入原生工作区。覆盖高级侧栏、简洁模式工具菜单与手机工具菜单，复用 Bot 的返回、主题和三语文案。市场页深链保留来源、标的和周期。
- 静态核对：从各入口追到 reducer、惰性页面和本地 hash 同步；默认 activeView 仍为 chat，已发布应用仍为独立分支。
- 剩余依赖：后续业务页面使用同一入口。
- 下一任务：[F03] 引擎与服务基础。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 04:46:05 +08:00 · [F03] 引擎与服务基础

- 状态：CODE_DONE
- 来源：Alpha-X canonical_market 读取、UTC 聚合和技术指标；原 market_data_routes.chart_workspace。
- 变更：engines/alpha-x/backend/{quant_api.py,pyproject.toml,services,database}、engines/alpha-x/{README.md,quant.env.example}、server/routes/{quant,table}.ts、shared/quant-market.ts。
- 完成内容：独立 Python 3.12/FastAPI 入口隔离行情查询与 Bot 服务进程，接入现有 PostgreSQL 默认来源和 ClickHouse 数据，保留闭合窗口、缺口分段、指标和观测时点。Node 仅转发明确的模块读取接口。
- 适配内容：可选服务端环境配置，共享市场契约，私有 bearer，Bot 所有者/管理员门禁。本地缺少参数时只在查询路径报告错误。
- 静态核对：沿已认证路由追到 Python 私有入口和参数化源查询，核对依赖与异常路径。入口未导入 Alpha-X 原 main.py 的启动副作用。
- 剩余依赖：专业 Worker、采集、交易、研究和账户业务继续按各自任务迁移。
- 下一任务：[F04] 身份与数据边界。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 04:46:05 +08:00 · [X01] 排除 Alpha-X 应用中心

- 状态：EXCLUDED
- 来源与引用核对：从 Alpha-X main.tsx、ApplicationCenter、api/application_routes.py 到 application_bridge 和旧研究回执；目标保留 Bot 原 PublishedAppsPage 以及其已有嵌入。应用传输、应用 SDK 和重复的发布回执不进入新引擎。
- 变更：docs/QUANT_MIGRATION_PROGRESS.md。目标量化路径按确认范围接入。
- 下一任务：[F04] 身份与数据边界。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 04:46:05 +08:00 · [X02] 排除重复助手及聊天

- 状态：EXCLUDED
- 来源与引用核对：Alpha-X main.tsx 中的 HyperAiPage、MobileModelChat 和 hyper_ai_routes 属于独立交互；已有专业量化场景从业务服务提取，Bot 保留自身聊天与工具发现。
- 变更：docs/QUANT_MIGRATION_PROGRESS.md。目标量化路径按确认范围接入。
- 下一任务：[F04] 身份与数据边界。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 04:46:05 +08:00 · [X03] 合并角色与模型管理

- 状态：EXCLUDED
- 来源与引用核对：Alpha-X main.tsx 绑定 SoulPromptsPage 和 ProviderModelsPanel；Bot 已有 professional-task.ts、bot-api-host.ts 与驱动。角色提示及模型选择按 F06/R01–R07 接入现有契约。
- 变更：docs/QUANT_MIGRATION_PROGRESS.md。目标量化路径按确认范围接入。
- 下一任务：[F04] 身份与数据边界。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 04:46:05 +08:00 · [X04] 排除 Alpha-X 登录与全局框架

- 状态：EXCLUDED
- 来源与引用核对：Alpha-X main.tsx 中 LoginPage、SetupPage、Header 和 Sidebar 归属源应用。本轮使用 Bot 原请求认证、工作区分派和 ToolPage。量化设置的业务参数仍归 M14。
- 变更：docs/QUANT_MIGRATION_PROGRESS.md。目标量化路径按确认范围接入。
- 下一任务：[F04] 身份与数据边界。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 04:46:05 +08:00 · [X05] 排除商业入口及无关排名

- 状态：EXCLUDED
- 来源与引用核对：Alpha-X main.tsx 的 PremiumFeaturesView 和 api/ranking_routes.py 的独立商业入口未接入新引擎。账户收益、策略表现及归因由各自业务任务保留。
- 变更：docs/QUANT_MIGRATION_PROGRESS.md。目标量化路径按确认范围接入。
- 下一任务：[F04] 身份与数据边界。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 04:46:05 +08:00 · [X06] 排除重复 X-Brain 平台

- 状态：EXCLUDED
- 来源与引用核对：X-Brain apps/api/src/fusion 与 X-Brain bridge 包含 Agent/模型/任务/工作流等通用框架。Bot 复用现有任务与驱动。H02–H05 保留业务与历史证据的后续迁移责任。
- 变更：docs/QUANT_MIGRATION_PROGRESS.md。目标量化路径按确认范围接入。
- 下一任务：[F04] 身份与数据边界。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 04:46:05 +08:00 · [X07] 排除通用 A2A 与 OpenAgents

- 状态：EXCLUDED
- 来源与引用核对：X-Brain apps/api/src/fusion/openagents-network.ts、agent-runtime.ts 和 project-acl.ts 对应通用网络与身份。现有专业推理和 Bot 原生任务已提供目标接入点。
- 变更：docs/QUANT_MIGRATION_PROGRESS.md。目标量化路径按确认范围接入。
- 下一任务：[F04] 身份与数据边界。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 04:48:13 +08:00 · [F04] 身份与数据边界

- 状态：CODE_DONE
- 来源：Bot request-auth.ownerOrAdmin、服务端凭据继承控制；Alpha-X agent_config_routes.owned_account 及 users/accounts 现有关系。
- 变更：server/routes/quant.ts、server/credential-env.ts、server/bot-box/env.ts、engines/alpha-x/backend/{quant_api.py,services/account_scope.py}、引擎配置示例及说明。
- 完成内容：已认证 Bot 管理身份由服务器配置映射到现有 Alpha-X 用户，Python 对所有已接入的账户证据读取检查账户归属和删除状态。行情查询仅接受固定查询路由。账户目录投影限 ID、名称、类型和状态。
- 静态核对：客户端提供的会话、账号头、查询路径均不能覆盖服务器生成的上游认证信息。权限不足和记录不存在分开处理。服务 token 在 Bot 子进程继承列表被排除，引擎拒绝重定向和不匹配的 bearer。未读取或复制真实凭据。
- 剩余依赖：后续交易写入继续采用原业务授权和风控，各任务独立静态核对。
- 下一任务：[F05] 原生组件与 API 适配。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 04:52:26 +08:00 · [F05] 原生组件与 API 适配

- 状态：CODE_DONE
- 来源：Bot ToolPage、状态与 HTTP 读取方式、主题令牌；Alpha-X K 线图表及快照路由。
- 变更：src/modules/quant/{QuantPage.tsx,MarketChart.tsx,location.ts}、shared/quant-market.ts、server/routes/quant.ts、package.json、pnpm-lock.yaml、语言包。
- 完成内容：同源 Bot API 接入已保存行情和已授权账户证据，统一加载、错误、空态、历史标记与图表。复用 Alpha-X 锁定的 Lightweight Charts 5.2.1，主题取 Bot 现有令牌。
- 静态核对：页面调用经 Bot 请求与授权层到 Python；过滤条件写入深链；后台轮询走 Bot 现有随可见性关闭的机制，离开时取消浏览器请求和图表订阅。
- 剩余依赖：其他业务页面、原实时数据流和工具随对应 ID 接入。
- 下一任务：[M02] 市场行情，[T02] 行情工具。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 04:58:19 +08:00 · [T02] 原生行情工具

- 状态：CODE_DONE
- 来源：Bot agents 工具目录、会话能力令牌、Professional Task 稳定绑定；Alpha-X market_data 和 market_context 的分类输入及纯分类器。
- 变更：server/{index.ts,agents-turn.ts,agent-tool-policy.ts,routes/quant.ts,drivers/agents-quant-market.ts} 及 agents 目录配套文件；engines/alpha-x/backend/services/market_{chart,regime,regime_classifier,snapshot_factors}.py。
- 完成内容：原生 quant_market_read 支持目录、已闭合 K 线及市场状态。输出市场来源、环境、时间戳、数据截止、资金流、未平仓量、费率、标记与预言机观测。15 分钟分类沿用源阈值及输入，数据不全返回原因。
- 静态核对：追踪目录、工具分组、只读标记、调用分发、独立能力范围、活动回合与业务查询。只给已绑定角色或现有 Chief 启用，外部来源、访客、群聊和授权不符的团队会话被拒绝。
- 剩余依赖：账户、实时流、其他工具和角色工作流在各自任务接入。
- 下一任务：[M02] 市场行情。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 04:58:19 +08:00 · [P05] 原生项目监控页面

- 状态：CODE_DONE
- 来源：Bot SettingsLinkRow、StatusDot 与 ToolPage；X-Brain system-overview 的状态与健康观测分离。
- 变更：src/modules/monitoring/ProjectMonitoringPage.tsx、Bot Settings 概览、activeView、lazy screen 和三语文案。
- 完成内容：管理员由「设置 → 概览 → 项目监控」进入公共原生页面。列出服务状态、观测时间、可用的测量耗时和刷新动作。
- 静态核对：入口复用 Bot 设置授权，API 另有所有者/管理员门禁。未知或未配置状态显式展示。
- 剩余依赖：Worker 指标、主机指标和统一日志仍由 P01–P04 负责。
- 下一任务：[M16] 公共项目监控入口。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 04:58:19 +08:00 · [M16] 公共项目监控入口

- 状态：CODE_DONE
- 来源：X-Brain apps/api/src/fusion/system-overview.ts、gbrain.ts 健康契约和 Alpha-X ClickHouse、Redis 连接语义。
- 变更：server/routes/project-monitoring.ts、shared/project-monitoring.ts、engines/alpha-x/backend/{quant_api.py,services/service_health.py}、配置示例。
- 完成内容：公共入口直接读取 Bot、私有量化引擎、配置后的 GBrain、PostgreSQL、ClickHouse、Redis。各服务状态与耗时来自相应探针。
- 静态核对：GBrain 只接受源契约明确的健康状态；量化 API 与存储状态分别表示；没有调用 X-Brain 的系统总览接口。
- 剩余依赖：Worker 与运行状态、主机指标和日志继续按 P01–P04 接入。
- 下一任务：[G01] GBrain 直接访问。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 05:02:19 +08:00 · [M15] 公共共享记忆入口

- 状态：CODE_DONE
- 来源：X-Brain GBrain 目录所使用的 list_pages、recall、get_page 与已知 remember 契约，Alpha-X GBrain OAuth 客户端。
- 变更：src/modules/memory/SharedMemoryPage.tsx、Bot 设置概览、原生路由、语言包、server/{shared-memory.ts,routes/shared-memory.ts}、docs/integration/SHARED_MEMORY.md。
- 完成内容：公共记忆页面读取 GBrain default，支持近期页面、检索、详情和来源；授权范围包含 write 时才提供手工提交及上游回执。
- 静态核对：校验来源证据，使用 Bot RemoteMcpClient，Token 仅在服务端，写入请求 ID 可重试，返回真实回执。
- 剩余依赖：冲突处理和历史版本功能需按 G02/G05 迁移；G01 的量化任务消费者与 G03 生命周期仍待接入。
- 下一任务：[A06] 因子注册与定义。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 05:02:19 +08:00 · [G02] 通用记忆管理

- 状态：BLOCKED
- 来源：X-Brain apps/api/src/fusion/{memory-semantic-update,project-memory-publications,gbrain-directory}.ts；Alpha-X services/memory/gbrain_client.py。
- 完成内容：确认 X-Brain 保存的语义匹配、并发版本校验和来源发布逻辑，以及 Bot 当前可用的直接 MCP 读写契约。
- 具体阻塞：当前工作区找不到独立 GBrain 服务端。公开上游工具目录描述了版本和冲突查询，X-Brain 记录的部署参考版本 0.60.739 无同名公开标签。需要实际部署对应的可查阅源码，才能确认已有能力和迁入位置。本轮源码范围禁止操作运行服务器。
- 下一任务：[A06] 因子注册与定义。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 05:07:33 +08:00 · [M02-01] 账户下已保存分析、决策与行情快照回放

- 状态：CODE_DONE
- 来源：Alpha-X KlinesView、KlineWorkspaceChart、trader_runtime_routes 及 ClickHouse 决策快照、分析、决策表。
- 变更：src/modules/quant/{QuantPage,MarketChart}.tsx、shared/quant-market.ts、engines/alpha-x/backend/services/market_evidence.py 及 Bot/Python 路由。
- 完成内容：授权账户可读取实际保存的分析、决策意图和历史快照。选择快照时以观测时点限制闭合 K 线，支持对比标的、指标、参考线和决策价位。
- 静态核对：同时校验账号归属、市场来源、环境、标的和快照 ID，只传回选定证据字段。
- 剩余依赖：实时价格数据、实时持仓与完整数据流时间线仍属于 M02/M10。
- 下一任务：[M05-01] 因子读取。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 05:07:33 +08:00 · [M05-01] 因子目录、真实市场观测和已保存有效性读取

- 状态：CODE_DONE
- 来源：Alpha-X factor_registry、factor_routes、factor_history 与数据库中的 custom_factors、factor_values、factor_effectiveness、news_factor_definitions。
- 变更：src/modules/quant/{FactorWorkspace.tsx,query.ts,location.ts}、shared/quant-factors.ts、server/routes/quant.ts、engines/alpha-x/backend/services/{factor_registry,factor_reads}.py。
- 完成内容：原生因子中心分页面读取内置、自定义、已绑定用户的新闻定义、历史市场观测和有效性记录。按市场源、标的、周期和前瞻周期筛选。
- 适配内容：保留原观测值及历史重放值，按既有可得时间、K 线闭合及传入截止时间查询。有效性以已落库观测为准。
- 静态核对：校对表与列、权限过滤、公式和版本字段、定点时限、路由与导入。
- 剩余依赖：自定义表达式操作、计算任务、新闻快照历史、完整有效性时间线及冻结快照继续按 A06–A08/M05 完成。
- 下一任务：[A07] 因子计算及历史。
- 运行测试：未执行（仅源码开发）。

### 2026-12-02 09:33:57 +08:00 · [A07-01] 内置因子的闭合历史计算与幂等物化

- 状态：CODE_DONE
- 来源：Alpha-X factor_history、factor_effectiveness_service、HistoricalMarketEvidenceService、canonical_market 市场库。
- 变更：引擎服务 factor_materialization.py、factor_series.py、factor_market_evidence.py、canonical_market/repository.py，Bot/Python 写入路由、因子中心、数据写入角色配置模板。
- 完成内容：基于现有 ClickHouse 闭合行情和微观结构证据重建指定窗口；缺口分段和 warmup 规则沿用源逻辑。写入现有 PostgreSQL factor_values，事务提交，冲突时保留原实时值和首次落库时间。
- 静态核对：追踪原生表单、所有者权限、固定引擎路由、绑定参数及原唯一键。重建配置需要同库的专用因子写入角色。
- 剩余依赖：A07 仍包括最新值调度与自定义表达式正式运行；A08 核对冻结和策略消费。
- 运行测试：未执行（仅源码开发）。
- 下一任务：[A08] 读取已保存的账户冻结快照。

### 2026-12-02 09:35:38 +08:00 · [A08-01] 按归属及可得时点读取账户因子冻结快照

- 状态：CODE_DONE
- 来源：Alpha-X FactorSnapshotService、adaptive_factor_snapshots 模型及 adaptive_routes 的可得时点语义。
- 变更：factor_snapshot_reads.py、新增 Bot/Python 读取路由、shared/quant-factors.ts、原生因子中心、三语文案。
- 完成内容：按照账户、来源、标的、匹配周期和可得截止时间读取已保存的快照。保留快照哈希、冻结时点、已保存数值及缺失原因。
- 静态核对：请求用现有身份映射，数据库查询同时限定有效用户和账户归属；读取保留不可变快照，未新增业务数据。
- 剩余依赖：A08 包含冻结生成与策略消费；A07 包含最新值计算和独立调度。
- 运行测试：未执行（仅源码开发）。
- 下一任务：[A07] 最新值计算和独立调度。

### 2026-12-02 09:37:12 +08:00 · [A07-02] 内置最新因子值与独立闭合周期调度

- 状态：CODE_DONE
- 来源：Alpha-X factor_computation_service、canonical_market 和两交易所观察列表配置。
- 变更：engines/alpha-x/backend/factor_worker.py、services/factor_materialization.py、引擎说明。
- 完成内容：独立 Worker 读取现有行情来源和观察列表，按闭合 UTC 周期计算内置技术、衍生及微观结构最新值。沿用原表唯一键，写入冲突保留既有记录，输出实际变更与缺失因子。
- 静态核对：核对周期、日线开关、源配置键、闭合窗口和写入边界。仅新增因子生产进程入口，尚未接入交易 Worker 和运行监控。
- 剩余依赖：A06/A07 的用户表达式运行和研究接口；A08 冻结生成；D08/P02 的整体运行边界和状态。
- 运行测试：未执行（仅源码开发）。
- 下一任务：[A06/A07] 迁移自定义表达式的定义依赖和计算接口。

### 2026-12-02 09:44:00 +08:00 · [A06-01] 自定义表达式函数、定义保存及行情预览

- 状态：CODE_DONE。
- 来源：Alpha-X `factor_expression_engine.py`、`api/factor_routes.py` 和原因子计算服务。
- 变更：`engines/alpha-x/backend/services/factor_expression_engine.py`、`custom_factor_definitions.py`、`factor_expression_preview.py`、`factor_materialization.py`、`factor_worker.py`、`src/modules/quant/FactorExpressionEditor.tsx` 与三种语言。
- 完成内容：原注册函数、显式依赖解析、闭合 K 线表达式预览、手动定义保存、活动表达式最新值计算。
- 适配内容：限制求值为行情字段、注册函数和允许的数值算子。预览和写入通过各自的 API，写入使用单独数据库角色。
- 静态核对：核对页面请求、Bot 路由、Python DTO 和保存调用，核对三种语言键及插值。
- 运行测试：未执行。
- 剩余依赖：时点历史、策略引用删除契约及研究注册统一接入。
- 下一任务：[A08-02] 生成冻结证据。

### 2026-12-02 09:44:00 +08:00 · [A08-02] 按现有证据契约生成账户冻结快照

- 状态：CODE_DONE。
- 来源：Alpha-X `adaptive_strategies/factor_snapshot.py`、`ecosystem.news_series`、`factor_catalog.py` 和快照表。
- 变更：`engines/alpha-x/backend/services/factor_snapshot.py`、`news_factor_evidence.py`、`evidence_hash.py`、`account_scope.py`、`quant_api.py` 与 `server/routes/quant.ts`。
- 完成内容：按实际可得时间、来源、闭合行情及新闻摘要版本采集证据，保留定义哈希、观测 ID、冻结载荷和缺失原因。
- 适配内容：Bot 映射账户身份，Python 读取与写入重新核对账户，按输入及请求 UUID 幂等写入现有表。
- 静态核对：核对现有列名、新闻时效、哈希序列化、Bot 及 Python 账户职责和重复请求写入路径。
- 运行测试：未执行。
- 剩余依赖：策略匹配调用、统计有效性计算及新闻因子浏览。
- 下一任务：[A07-03] 自定义表达式的闭合时点历史与研究重放。

### 2026-12-02 09:49:00 +08:00 · [A07-03] 因子观测与重建值的独立时点查询

- 状态：CODE_DONE。
- 来源：Alpha-X `factor_history.available_at`、`factor_values.created_at` 与 `historical_value`。
- 变更：`factor_reads.py`、`shared/quant-factors.ts`、`FactorWorkspace.tsx` 与三种语言。
- 完成内容：原值以首次落库和闭合时间为界，原系统允许重建的值另按重建可得时间显示。历史界面可选截止时间，自定义表达式历史保留实际发布的观测。
- 静态核对：核对 UTC 时间、同一条记录的两种可得时间、源代码明确排除表达式和新闻的回填规则，以及界面字段。
- 运行测试：未执行。
- 剩余依赖：B03 研究入场接入。
- 下一任务：[A08-03] 浏览新闻发布记录及统计历史。

### 2026-12-02 09:49:00 +08:00 · [A08-03] 新闻发布和有效性统计时间线

- 状态：CODE_DONE。
- 来源：Alpha-X `ecosystem.news_series`、新闻快照表和 `factor_effectiveness_service`。
- 变更：`news_factor_evidence.py`、`factor_reads.py`、量化路由、`shared/quant-factors.ts`、`FactorWorkspace.tsx` 与三种语言。
- 完成内容：仅查绑定所有人的新闻快照，显示所选时点的时效、真实发布值、到期时间、摘要 ID 和版本哈希。统计历史支持原库的 12h、24h、3d 和 7d 等预测周期。
- 静态核对：核对数据库 owner 条件、服务端身份头、导入、60 项界面语言键及 Git 空白检查。
- 运行测试：未执行。
- 剩余依赖：A08-04 的统计计算与写入。
- 下一任务：[A08-04] 迁移滑动窗口 IC、ICIR 和衰减。

### 2026-12-02 09:52:00 +08:00 · [A08-04] 滑动窗口因子有效性手动重算与写入

- 状态：CODE_DONE。
- 来源：Alpha-X `factor_effectiveness_service.py` 的连续闭合窗口、IC、ICIR、前瞻收益及衰减。
- 变更：`factor_effectiveness.py`、`quant_api.py`、`server/routes/quant.ts`、`FactorWorkspace.tsx` 和三语标签。
- 完成内容：按选中来源、标的和周期计算滑动统计并写入 `factor_effectiveness`，回执区分样本不足和持久化记录。
- 适配内容：使用现有因子定义、canonical 闭合源、Bot 权限及 PostgreSQL 冲突键。沿用旧字段中的 K 线根数。
- 静态核对：核对前瞻单位、原滑动窗口阈值、数据库方法、界面回执及三语标签。
- 运行测试：未执行。
- 剩余依赖：每日全观察列表定时计算和策略消费。
- 下一任务：[T03-01] 接入因子原生查询工具。

### 2026-12-02 09:52:00 +08:00 · [T03-01] 因子原生查询与闭合行情表达式预览

- 状态：CODE_DONE。
- 来源：OpenMausBot agents MCP、专业任务绑定和会话能力令牌，及当前因子服务。
- 变更：`server/drivers/agents-quant-factor.ts`、agents 工具目录与调度、`server/routes/quant.ts`、`server/index.ts`。
- 完成内容：工具可读取定义/版本、时点观测、有效性、新闻发布和账户冻结快照，并可预览表达式。
- 适配内容：复用 Chief/Professional Task 角色能力、会话权限和人员账户映射。私有记录继续由 Python 核实归属。
- 静态核对：核对工具定义、可见性过滤、转发入口、账号映射、数据允许列表和 Git 空白检查。
- 运行测试：未执行。
- 剩余依赖：持久化计算的专业任务委派与回执链。
- 下一任务：[A05] 迁移原生数据中心的覆盖和采集状态。

### 2026-12-02 09:54:00 +08:00 · [A05-01] 数据中心的实际存储覆盖及回填状态

- 状态：CODE_DONE。
- 来源：Alpha-X `system_routes.collection_status`、canonical 四张行情表、现有回填任务和系统配置表。
- 变更：`collection_status.py`、`shared/quant-collection.ts`、`CollectionWorkspace.tsx`、量化菜单、Bot/Python 路由和三种语言。
- 完成内容：按主网来源查看四类已保存观测、按 UTC 日聚合的分钟覆盖、主源与观察列表、保留期及持久化回填任务时间线。
- 适配内容：复用量化工作区和 Bot 现有请求接口。覆盖按实际可用的闭合分钟计算，Worker 和交易所连接健康需要独立可证的数据。
- 静态核对：核对四个实际表及时间字段、Bot 与私有引擎路由、三语标签和 Git 空白；Alpha-X、X-Brain 工作树干净。
- 运行测试：未执行。
- 剩余依赖：现有回填任务提交与 Worker 执行路径，数据中心配置维护与独立运行状态。
- 下一任务：[A02] 迁移主网分钟采集和历史回填。

### 2026-12-02 09:57:30 +08:00 · [A02] 主网 K 线采集、持久化回填和结果

- 状态：CODE_DONE。
- 来源：Alpha-X `canonical_market/ingestion.py`、`repository.py`、`binance_archive.py`、交易所公共取数及原回填任务。
- 变更：`market_worker.py`、`collection_jobs.py`、`canonical_market/{public_exchange,ingestion,repository,binance_archive}.py`、量化路由、数据中心和配置文档。
- 完成内容：独立 Worker 按主源收集闭合分钟，历史任务使用现有任务表。Binance 校验归档 SHA-256 和闭合分钟格并写入审计证据；Hyperliquid 按可用区间回填并报告缺口。页面区分提交、已在执行、回填结果与缺失分钟。
- 适配内容：账号凭据与交易权限不参与公开行情。PostgreSQL 负责原任务 ID、事务与回执，ClickHouse 保留已有幂等键。既有源任务可查询，新 Worker 恢复自身已登记的任务。
- 静态核对：核对供应商字段映射、日窗、入队与恢复事务、声明依赖、三语标签、Bot/引擎路径及 Git 空白。
- 运行测试：未执行。
- 剩余依赖：A03 微观结构、A05 配置和 M10 运行状态。
- 下一任务：[A03] 接入微观结构采集。

### 2026-12-02 11:42 +08:00 · [A03] 两家交易所的资金流与大单观测

- 状态：CODE_DONE。
- 来源：Alpha-X 的 Binance 与 Hyperliquid 公共采集器、`LargeOrderThresholdTracker`、`market_trades_aggregated` 与 canonical 行情表。
- 变更：`flow.py`、`trade_flow.py`、`market_worker.py`、`market_chart.py`、Bot 行情和三语文案。
- 完成内容：保留 Binance 闭合分钟主动流、资产及订单簿采样，接入 Hyperliquid 逐笔成交、L2 与资产 WebSocket 订阅。两家来源按原有 15 秒窗写入 PostgreSQL，按来源预热和更新大单阈值。行情页显示原表最近 15 分钟的成交笔数、金额和实际观测区间。
- 适配内容：沿用原 PostgreSQL 唯一键和 canonical 表，跳过连接建立或断开时不完整的桶。读取既有历史，大单查询失败时仍保留其他行情。
- 静态核对：核对两个交易所的买卖方向映射、窗口时间单位、数据库列及冲突键、页面字段和三语引用。运行测试未执行。
- 下一任务：[A05-02] 登记采集配置与状态链路。

### 2026-12-02 11:42 +08:00 · [A05-02] 采集配置、回填提交和采集运行状态

- 状态：CODE_DONE。
- 完成内容：在工作区已有配置维护上接续，保留来源目录刷新、观察列表、保留期和回填任务提交。Worker 在 Redis 记录循环心跳、来源、回填及订阅观测。数据中心呈现 K 线、资产和订单簿采集结果。
- 静态核对：核对 Bot 到私有 Python 路由、系统配置键、原任务 ID、心跳 TTL、页面字段与三语文案。运行测试未执行。
- 剩余依赖：A05 的留存维护和实时状态接续，以及 M10 的账户时间线。
- 下一任务：[P01] 将采集心跳纳入项目监控。

### 2026-12-02 11:42 +08:00 · [P01] 项目监控采集 Worker 状态

- 状态：CODE_DONE。
- 完成内容：项目监控根据 Redis 近期心跳显示采集 Worker 可用、不可用或未知状态，量化 API 和底层存储继续独立观察。
- 静态核对：核对私有服务健康响应和 Bot 聚合响应的 ID、状态枚举及兼容处理。运行测试未执行。
- 剩余依赖：策略研究、信号、交易与风控的业务运行状态由 P02 继续接入。
- 下一任务：[A05 / M10] 补齐数据维护和账户时间线。

### 2026-12-02 11:50 +08:00 · [A05] 数据中心后端与留存维护

- 状态：CODE_DONE。
- 来源：Alpha-X `api/system_routes.py` 的近期采集、历史回填、观察列表和来源级清理。
- 完成内容：用原任务表承载近期采集和确认后的超期清理。清理确认使用页面所见的保留期，任务按原有两张 canonical 表保存分表进度，失败可从回执看到。数据中心每 15 秒刷新状态和最近观测。
- 静态核对：核对同来源任务互斥、原任务表字段、清理参数、现有受限后台路由及确认对话框。运行测试未执行。
- 下一任务：[M10] 补齐账户数据流时间线。

### 2026-12-02 11:56 +08:00 · [M10-01] 账户数据流时间线和行情回放

- 状态：CODE_DONE。
- 来源：Alpha-X `trader_runtime_routes.py` 与 `DataFlowMonitor` 的上下文、运行与事件记录。
- 完成内容：按认证账户和行情来源列出已保存快照，读取分析、决策、复盘、运行状态与已记录的流程事件。行情回放链接保留来源、标的、账户及快照 ID，并使用快照时间画图。
- 适配内容：Bot 和 Python 分别校验身份和账户，详情仅返回已定义的运行字段和事件类型。缺少所选快照时维持该选择，等待真实证据。
- 静态核对：对照 ClickHouse 和 PostgreSQL 字段、两层路由、账户谓词、回放链接和三语键。运行测试未执行。
- 剩余依赖：更完整的执行、交易所、证据筛选和统计继续归 M10。
- 下一任务：[A04] 接续实时上下文与市场状态。

### 2026-12-02 12:02 +08:00 · [A04-01] 实时行情与市场状态配置

- 状态：CODE_DONE。
- 完成内容：两家主网以各自 Redis 键提供 30 秒以内的最新成交价与 L2 特征，行情页独立轮询并展示成交观测时刻和 L2 样本时效。快照回放使用已保存时间。当前分类读取 Alpha-X 的默认配置记录，历史分类保留源码阈值并标记配置来源。
- 静态核对：核对真实成交来源、时间单位、过期逻辑、Redis 键、原配置列、路由与三语标签。运行测试未执行。
- 剩余依赖：完整市场上下文与研究消费、持仓读取和 M10 完整执行证据。
- 下一任务：[A04] 补可供研究引用的市场上下文。

### 2026-12-02 12:13 +08:00 · [A04-02] 复用多周期公共分析上下文

- 状态：CODE_DONE。
- 来源：Alpha-X `market_context/factual.py`、默认分析周期与 canonical 仓库。
- 完成内容：按已有结构返回多周期 K 线、逐桶主动流及 OI 边界、行情质量和覆盖，并通过原生工具 `quant_market_read` 的 `context` 操作提供。历史查询以参数截止时间为界，只使用已存事实，当前查询可读取选定源的近期 L2 样本。
- 静态核对：核对现有 ClickHouse 查询字段、封闭窗口、来源标记、原生工具的入参和已授权能力范围。运行测试未执行。
- 剩余依赖：账户配置驱动的上下文、持仓风控输入和研究调用。
- 下一任务：[B01] 迁移实验室模板与策略版本。

### 2026-12-02 12:25 +08:00 · [B01] 策略版本、模板和草稿

- 状态：CODE_DONE。
- 来源：Alpha-X `strategy_schema.py`、`holding_schema.py`、`research_service.create_version` 与策略版本表。
- 完成内容：策略实验室展示真实模板和当前用户的历史版本，并保留定义、状态及摘要。用户可使用现有定义 JSON 创建草稿或派生版本，沿用因子、风险和持仓约束。
- 适配内容：草稿以事务和原有模板锁分配递增版本，计入删除审计。复用原摘要规则，同一请求重试返回原版本。Bot 使用人员绑定，并由 Python 验证继续有效的用户及已有模板归属。
- 静态核对：对照持久化字段、两个入口的请求校验和权限路径、策略定义哈希、三语文案及 Git 空白。运行测试未执行。
- 剩余依赖：表单化策略编辑、初始化和研究由 B02/B03、M06 接续。
- 下一任务：[B02] 迁移初始化条件、执行回执和策略候选。

### 2026-12-02 12:28 +08:00 · [B02-01] 策略初始化历史

- 状态：CODE_DONE。
- 来源：Alpha-X `strategy_initialization.initialization_status` 和原初始化、批次、研究任务关联表。
- 完成内容：在策略实验室按账户显示已有初始化状态、合格模板计数、批次和原有研究任务结果。通过人员绑定和账户归属校验后才可读取。
- 静态核对：核对初始化、分批和子任务原有表、账户归属、路由和三语文案。运行测试未执行。
- 剩余依赖：新初始化的提交、取消和候选生成需要 B03 的原生研究执行链。
- 下一任务：[B03] 原生研究任务和工作进程，接续完成 B02。

### 2026-12-02 12:34 +08:00 · [B03-01] 原研究任务和实际回执

- 状态：CODE_DONE。
- 来源：Alpha-X `adaptive_routes.jobs`、`adaptive_research_routes` 及研究表。
- 完成内容：策略实验室按已绑定账户浏览原任务、阶段、结论、步骤、实验及候选引用。客户端以原任务 ID 跟踪详细回执。
- 静态核对：核对原有持久化字段、人员和账户归属，以及前端、Bot、私有引擎的请求契约。运行测试未执行。
- 下一任务：[B03-02] 迁移研究输入和实际历史窗口。

### 2026-12-02 12:34 +08:00 · [B03-02] 研究窗口预览

- 状态：CODE_DONE。
- 来源：Alpha-X `ResearchRequest`、`ResearchSubmission` 与原窗口解析逻辑。
- 完成内容：按既有研究请求格式校验因子周期组合、时间及预算约束，解析指定交易所的实际闭合 K 线，返回有效区间、数据延迟和缺口。
- 适配内容：策略实验室用账户选择和现有 JSON 请求格式预览。预览读取实际存储，未接入研究任务提交或模型调度。
- 静态核对：核对请求验证、UTC 时间、半开区间、上限、账户归属、接口及三语文案。运行测试未执行。
- 下一任务：[B03] 迁移任务提交、持久化执行、恢复与取消；再完成 B02 策略初始化的启动与候选生成。

### 2026-12-02 · [B03-03 / B04-01] 持久化历史回放、取消与中断回执

- 状态：CODE_DONE
- 策略实验室按已授权的量化账户和策略版本提交回放。任务存放于原研究任务和步骤表，以请求 ID 去重。独立研究进程以租约领取和核对任务，取消或租约失效都会持久化结果。
- 回放沿用 Alpha-X 的版本化持仓内核、分钟边界、成本和风控约束。结果展示净收益、最大回撤、交易次数、费用与资金费，保留策略、数据和回放摘要。
- 变更文件为 research_jobs.py、research_backtest.py、research_worker.py、策略实验室及私有路由。当前回放使用既有配置窗口，样本外评估和专业研究的其余流程继续迁移。

### 2026-12-02 · [B02-02] 串行初始化及资格计数

- 原初始化、批次、子任务表承载启动和取消。各标的每次提交一个候选任务。任务进入批次计数前，核对当前策略版本、归属、评估及训练门槛的定义摘要，并按策略语义去重。
- 专业任务出现已发送但用量未知的情况时停止发起下一批。账户配置变化或重置状态阻止后续任务。Bot 与 Worker 需显式配置研究调度归属，部署切换条件见引擎说明。

### 2026-12-02 · [B03-04] DSL 候选和专业任务回执

- 模板候选和现有研究专业机器人产生的 DSL 候选复用同一配置窗口回放及训练门槛。生成、回放和候选持久化都按研究账户与冻结配置约束。模型请求和已知回执按任务标识入账。
- 配置窗口证据记录为同窗回放。受支持的候选按原表存储为草稿。Python 实验、可继续的专业研究步骤和样本外评估仍待迁移。

### 2026-12-02 · [C10] 经典交易兼容静态核对

- 核对经典自动和程序交易、本地订单、两所授权和手工交易及历史数据依赖，记录在 QUANT_CLASSIC_COMPATIBILITY.md。经典执行当前由原部署承载。

### 2026-12-02 · [G01 / T09 / T11] 直接记忆及新闻信号工具

- Bot 和量化研究进程通过现有 GBrain 客户端直连共享 default。研究 Worker 按账户及数据时点取证，记忆投递 Worker 消化持久化记录。原生工具复用本轮能力令牌和账户归属。
- 新闻与信号工具读取实际新闻、宏观事件、发布版本、触发记录及定义。新闻调度和信号运行入口与工具读取独立。
- 上述记录只涉及提交到工作区的源码和静态核对。

### 2026-12-02 · [B05-01 / B06-01] 审批、策略池和匹配证据

- 策略实验室读取八类正式席位、实际匹配数据、激活版本及审批结果。审批校验现有研究任务归属、策略摘要、当前评估、窗口、成本、因子来源和审批策略，然后使用现有审批模型完成结构化评审。
- 策略获批、正式席位、影子观察资格及事件在同一数据库事务写入。配置窗口回放仍为同窗证据，草稿状态保持不变。自动审批、复议、独立运行与执行继续。

### 2026-12-02 · [F06 / F07-01 / T01 / T04 / T05 / T08] 原生角色、量化工具和任务引用

- 使用原 Chief 标志与 Professional Task 的六个稳定绑定角色，附加独立业务上下文。普通模型仍取现有配置。账户工具受当前会话原能力令牌及账户归属控制，研究变更要求既有 research 角色。
- Bot 原生任务记录提交的研究 job 引用。研究业务行存储 Bot 线程，研究和审批的专业回执具有业务引用。页面查询仍读业务行。

### 2026-12-02 · [D01 / D02 / M03 / P02] 新闻、宏观与监控

- 接入采集、专业分类、宏观任务、相关行情、新闻因子和 GBrain 出箱。新闻与信号的独立进程提供 Redis 心跳。定时生产和写入由显式的共享调度归属约束。

### 2026-12-02 · [C01 / C06 / M09 / M13-01] 账户、交易所和诊断

- 接入原账户创建、交易配置、交易所凭据加密、绑定、连接状态与账户权益历史。读取持仓、原账本、保护委托与来源状态。量化运行诊断汇总原事件、研究与专业任务状态及引用。

### 2026-12-02 · 源码提交前复核

- 正式验证保存策略版本和评估 ID，合格报告进入原 SHADOW_VALIDATED 状态。匹配预览及影子账户发布使用原评分、账户配置、Redis 账户锁和闭合因子。研究与匹配的写入需要显式配置调度归属。
- 研究 Worker 读取原计划表，按账户完成课题选择、数据窗口校验及串行任务接收。研究回放按决策时点消费已发布新闻因子。专业复盘读取原成熟影子结果并保留 GBrain 候选和任务引用。
- 交易中心接入执行身份只读验证、保护单比对、订单状态查询、影子入场取消与历史风控复核。
- 静态扫描核对 107 个 Python 模块的语法和本地导入、84 对 Bot 至 Python 接口及三语各 520 个页面文案键。接口与 Worker 运行结果仍待单独验证。

## 随本次源码提交保留的问题

| 范围 | 已知缺口或部署依赖 |
|---|---|
| B02、B03、B04、T06、R06 | 原 AI_PYTHON、续跑、Campaign、经典回测与原生工具已集成源码；配置窗口回放不是独立样本外评估，保留 out_of_sample=false；运行验收待授权。 |
| B05 至 B09 | 自动审批、机会池、影子模拟与再验证源码已集成；原配置若要求影子且缺回撤阈值，不授予实盘资格。 |
| C02 至 C09、M11 | 原生自动周期、双交易所执行、对账、保护、独立风险和授权源码已集成；原经典手动交易 M11 仍待迁移。写入与实盘开关默认禁用，运行验收待授权。 |
| D03、D05、F07、T12、H02 至 H05 | 原盘中信号节奏、交易周期消费、经典自动复盘、完整任务回调及产物关联、桥接历史映射和旧平台清理还有未覆盖路径。 |
| G02、G04、G05 | 当前部署的 GBrain 服务端源码及精确版本未确认。语义去重、冲突管理及版本写操作需要该契约。跨来源归并还需要历史来源清单。 |
| A07、P02 至 P04、M13、M14 | RANK 和 ZSCORE 的因果历史尚未支持。连续风险 Worker 指标已接入；容器、网络、原日志源、量化专用设置仍有缺口。 |
| 部署验证 | 本次仅执行源码静态检查。涉及共享表的原研究、匹配与生态 Worker 需先完成归属交接，才能启用对应原生写入。 |

## 恢复信息

- 现有产物：量化工作区、市场、因子、数据中心及策略实验室。包含私有 Python API、账户快照和市场上下文、原生行情工具、两家主网的采集、策略版本、初始化和研究历史、项目监控以及 GBrain 共享记忆。
- 静态复查：核对新增页面和服务端模块的导入、路由、账户归属及凭据继承，核对三种语言包中的新增字面量引用，检查 Git diff 空白错误。Alpha-X 与 X-Brain 工作区干净。未验证运行结果。
- 可继续实施：依更新后的台账继续未分派的业务、页面、基础设施观测、设置、运维证据及最终核对；原系统无独立样本外证明不作为本次 P0 收口条件。
- 需要补齐 GBrain 实际部署对应的源码基线，才能完成服务端通用记忆管理的差异核对与迁入。
- 配置与说明见 [引擎说明](../engines/alpha-x/README.md)、[配置示例](../engines/alpha-x/quant.env.example) 和 [共享记忆说明](integration/SHARED_MEMORY.md)。

## 最终交付汇总（全部可执行源码任务完成后填写）

- 实际完成源码任务：待填写
- 明确排除项：待填写
- 仍阻塞任务及原因：待填写
- 主要源码变更：待填写
- 原有 Bot 功能保护的静态核对：待填写
- 数据与配置兼容情况：待填写
- GBrain 与 X-Brain 依赖处理情况：待填写
- 测试、构建、部署：未执行（本轮不允许执行）
- 生产配置、数据和交易：未操作（本轮不允许操作）
- 下一阶段：单独授权后再进行业务验收、正式部署及旧服务切换。


## 2026-12-02 · P0 机器人交互源码迁移（本批）

- V01 CODE_DONE（源码）：新增共享视觉身份类型及七个真实专业角色映射，不改业务角色 ID。普通新建及团队创建机器人默认 assistant；迁入/存量非交易机器人不强制批量改造。
- V02 DOING：新增 AgentRobotAvatar React/SVG/CSS 渲染组件，保留中央 Logo、圆环、扁平半截脸、状态表情及低动效规则；通过既有 BotAvatar 接入接收完整 bot 对象的聊天、列表和通知调用。通知面部状态按事件类型显示，不宣称已实现完整历史快照。
- V03 TODO：核对所有创建/迁入路径、职责注册/编辑、所有聊天与列表调用、通知身份快照、桌面/移动端一致性、业务风险与盈亏数据绑定以及可见性管理；真实接入、总体测试和测速在全部源码迁移完成后集中处理。
- 本批为新增 P0 视觉工作记录，不计入原 127 项统计。未运行测试、构建、测速、数据库迁移、部署或交易操作。

- V04 CODE_DONE（资产）：用户确认的扁平六宫格生成稿缩略版已纳入 `docs/design/assets/alpha-x-trading-intelligence-01.webp`，Git blob 校验通过。原始高清 PNG 未上传（当前附件二进制传输限制），不使用被否决的 3D 图稿。
- 执行顺序：继续纯源码融合；迁移全部可执行代码后统一进行测试、性能测速和验收，现阶段不执行。

- V05 DOING：已补齐职责字段的创建/配置/更新验证、普通新建（包含显式 ID）默认身份、客户端状态类型与补丁契约；保留移动时既有身份。头像编辑器选择交互、历史身份快照和客户端完整接入仍待继续。仅提交源码，未执行测试、构建、测速、数据库迁移或部署。

- V06 CODE_DONE（源码）：新增通知职责快照字段及 SQLite 向后兼容升级源码、通知入库与读取、基于事件种类的静态头像渲染；新通知在机器人当前状态或职责改变后仍保留原事件角色，历史缺失快照的通知保留兼容。前端接入已有 no-signal / dead 活动字段；实际交易盈亏和风险的数据接入尚待实施。未执行数据库升级、测试、构建、测速或部署。

- V07 CODE_DONE（源码）：两个现有头像编辑入口接入共享职责选择器；标准化机器人不再显示旧材质、照片、造型控件；专业绑定角色显示只读身份，普通机器人可以修改语义角色。原有非交易自定义头像界面保持不变。尚需总体静态覆盖核对、移动/导入及手机端适配、交易指标与完整业务状态绑定、最终统一验收。未执行测试、构建、测速或部署。

### 2026-12-02 21:47:09 +08:00 · [B09-02] 研究调度原生编辑

- 状态：CODE_DONE（源码）。
- 来源：Alpha-X lab_configuration.py 的 schedule 配置、adaptive_research_routes.py 的 schedule-enabled 契约。
- 完成内容：复用已保存的账户研究预设，保存间隔、每轮课题数和启停；原计划表 revision、账户所有权、调度归属及运行中的任务保持原有约束。
- 适配内容：私有 Python API、Bot 既有量化代理、研究历史内的表单和三语文案；不增加第二套调度系统。
- 静态核对：原表字段、请求字段、路由及页面调用对应。未执行测试、构建、部署、业务调用或交易操作。
- 下一任务：继续原生研究业务与因子工具覆盖。

### 2026-12-02 21:48:05 +08:00 · [T03] 原生因子计算工具

- 状态：CODE_DONE（源码）。
- 来源：Alpha-X 因子历史计算及有效性重算业务，已迁入 materialize 与 effectiveness-recompute 接口。
- 变更：agents-quant-workbench.ts、server/routes/quant.ts、引擎说明。
- 完成内容：研究角色可直接物化闭合历史因子及重新计算有效性；不重复实现计算引擎，不开放给无研究权限的普通机器人。
- 静态核对：工具输入字段对应现有 Zod、Python 接口与会话角色检查。未执行测试、构建或业务调用。
- 下一任务：原生自动策略匹配调度。

### 2026-12-02 21:48:48 +08:00 · [B06-03] 自动策略匹配源码迁移

- 状态：CODE_DONE（源码）；B06 父任务仍为 DOING。
- 来源：Alpha-X adaptive_worker.py 的自动匹配周期及已迁入的 strategy_match_preview.py。
- 完成内容：独立匹配 Worker 扫描已启用自动匹配的影子账户，复用闭合分桶、账户锁、证据发布与现有幂等逻辑；监控页新增独立心跳。
- 适配内容：使用已有策略写库配置和调度归属，不进入实盘执行链。仅允许 SHADOW 账户发布匹配，启用实盘授权的账户排除。
- 静态核对：账户及配置表字段、匹配调用和监控 ID；未执行 Worker、测试、构建、部署或业务调用。
- 下一任务：继续迁移研究实验及交易计划消费链。

### 2026-12-02 21:51:44 +08:00 · [B03-05] Python 实验历史原生迁移

- 状态：CODE_DONE（源码）；B03 父任务仍为 DOING。
- 来源：Alpha-X python_laboratory.py、research_artifacts.py、research_experiment_history.py、PythonExperimentDetail.tsx。
- 完成内容：账户内历史列表、状态筛选、关键词搜索、分页、实验元数据、冻结研究上下文、源码与日志哈希验证、工件清单。
- 适配内容：Bot 私有 API、原生页面、三语文案；保留原数据库与工件目录，不新增独立业务系统。
- 静态核对：现有实验与任务表字段、工件标识及前端路由引用。未运行测试、构建、部署或业务请求。
- 剩余：Python 生成及执行、研究续跑、完整诊断、下载和删除尚未迁移；不将历史展示等同于执行完成。
- 下一任务：继续研究执行和交易计划消费链。

### 2026-12-02 22:23:43 +08:00 · [B03-06] Python 研究冻结输入源码

- 状态：CODE_DONE（冻结数据组件源码）；B03 父任务仍为 DOING。
- 来源：Alpha-X research_artifacts.py、lab_configuration.py 的 factor_snapshot_metadata/coverage、agents/record_encoding.py。
- 完成内容：复用原 v1/v2 工件格式、按时点可得的因子记录、闭合分钟与周期聚合、缺失率和资金费证据、哈希读取。
- 适配内容：原 ORM 因子查询改用 native SQLAlchemy Core；复用已迁入的 MarketDataRepository、freeze_periods 与资金费读取。
- 静态核对：工件路径、数据库字段、时间戳及证据边界。未调用冻结函数，未进行测试、构建、部署或生产数据写入。
- 剩余：尚未接入完整实验执行；新闻因子独立发布时间证据及研究续跑仍需补齐；已按原研究窗口恢复可得的指标预热区间，不自动修复历史缺口。
- 下一任务：Python 子进程执行契约和任务适配。

### 2026-12-02 22:24:46 +08:00 · [B03-07] Python 实验独立执行组件

- 状态：CODE_DONE（执行组件源码）；B03 父任务仍为 DOING。
- 来源：Alpha-X research_python_launcher.py、research_python_policy.py、research_process_runner.py、research_schemas.py、ResearchTools.python。
- 完成内容：复用原子进程与工件回执，接入原实验表、任务租约、同任务结果复用、源码归档及状态更新。
- 适配内容：使用 native 数据库 Core；保留必要的进程边界、资源限制和证据校验，明确独立 UID/GID；不迁移旧模型平台。
- 静态核对：实验表字段、原 runner 调用签名、输入输出与依赖声明。未运行任何 Python 实验、探针、测试、构建或部署。
- 剩余：完整模型分步研究、实验复用跨任务因果核对、正式回放绑定、继续研究与自动调度；尚不开放 AI_PYTHON 入口。
- 下一任务：继续研究任务业务适配。

### 2026-12-02 22:26:25 +08:00 · [B03-08] 实验工件下载适配

- 状态：CODE_DONE（源码）。
- 来源：Alpha-X adaptive_research_routes.py 的 experiment artifacts 接口与 PythonExperimentDetail.tsx。
- 完成内容：按账户与实验 ID 读取已记录的源码、结果、回执及日志工件，按原哈希校验后通过现有 Bot JSON 代理下载。
- 适配内容：复用原生请求与页面组件；只支持原实验输出工件，不开放任意文件路径、大体积冻结数据或删除操作。
- 静态核对：文件名、原 manifest、账户范围、API 与页面引用；未进行下载、运行测试、构建或部署。
- 下一任务：完整 AI_PYTHON 分步工作流、研究续跑与正式回放绑定。

### 2026-12-02 22:58:05 +08:00 · [B04-02] 正式回放暴露账本

- 状态：CODE_DONE（单个正式验证的原暴露记录组件）；B04 父任务仍为 DOING。
- 来源：Alpha-X validation_exposure.py、原 adaptive_validation_exposures 表。
- 完成内容：按 owner、行情源、标的、窗口交集查询既有暴露及历史评估；在正式验证回放前独立事务记录真实暴露，失败回放不抹除记录，重试沿用同一任务身份。
- 适配：原 ORM 改为 native SQLAlchemy Core，保持同窗训练回放不属于独立样本外验证的原有语义。
- 剩余：原冻结候选批次预留、真正独立的未来样本评估、经典回测不在本项完成范围。
- 未执行测试、构建、部署或数据库写入。
- 下一任务：量化专用研究配置。

### 2026-12-02 22:59:53 +08:00 · [M14-01] 账户研究配置 API

- 状态：CODE_DONE（配置 API 源码），M14 父任务 DOING。
- 来源：Alpha-X lab_configuration.py、research_schemas.py、ResearchPreset、InitializationPolicy。
- 完成内容：原 system_configs 五类账户配置读写，原 Pydantic 业务契约、修订摘要、因子与课题范围控制、保留 null 成本及统一 Python 配置来源；不另建配置表。
- 适配：Bot 私有业务代理，研究准备消费原因子启停和新闻许可。
- 尚未迁移：审批策略编辑、完整预设消费与原生页面、Python 工作流。未执行任何业务请求、测试、构建、部署或数据库写入。
- 下一任务：原生研究配置页面。

### 2026-12-02 23:01:40 +08:00 · [M14-02] 原生量化专用配置菜单

- 状态：CODE_DONE（原生页面及审批配置读写源码），M14 父任务仍为 DOING。
- 内容：在原量化工作区内部新增设置菜单；按账户提供研究资源、预设、八类课题、因子偏好、初始化和审批六组结构化编辑。原生 Bot 模型、智能体、登录及应用菜单不改动。
- 适配：复用原系统配置 key、审批策略类型及 revision；不自动保存或启动任何业务，Python 入口未开放。
- 剩余：原调度和初始化消费配置的细节、量化独立服务连接配置与未迁业务对应设置；字段名暂保留原配置契约。
- 未执行测试、构建、部署或业务调用。
- 下一任务：预设和调度一致性适配。

### 2026-12-02 23:04:07 +08:00 · [B09-03] 账户配置与调度消费统一

- 状态：CODE_DONE（预设消费与配置修订源码），B09 父任务仍 DOING。
- 来源：原 lab_configuration.saved_requests、autonomous_schedule.requests_from_preset。
- 内容：研究预设、手动因子选择、课题范围、因子启停和新闻许可由同一配置读取；初始化及定时研究使用同一预设转换，显式修改配置时仅重建尚未入队的计划请求，保留已运行任务冻结证据。
- 原生页面增加窗口暴露证据显示。
- 剩余：Python 自动调度及原完整研究工作流；未开启 Python 任务。
- 未运行任何研究任务、测试、构建、部署或数据库写入。
- 下一任务：交易所市场数据及业务工作区。

### 2026-12-02 23:05:54 +08:00 · [A01] 交易所市场数据完整原生入口

- 状态：CODE_DONE（市场数据源码）。
- 来源：Alpha-X market_data.py、BinanceAdapter 公开行情及 Hyperliquid metaAndAssetCtxs。
- 内容：保留两所独立来源，沿用原分钟采集和聚合；补齐实时公开报价、24小时涨跌与成交额、资金费、原始持仓量与名义价值。区分 last trade、mark price 及 index/oracle，不用伪造零值掩盖缺失。
- 适配：私有 Python API、Bot 原生代理、市场页及 quant_market_read ticker；历史快照不读取当前报价。
- 未发起任何交易所请求、测试、构建或部署。
- 下一任务：继续完整研究工作流及影子交易业务。

### 2026-12-02 23:35:30 +08:00 · [B05-03] 自动审批入队

- 状态：CODE_DONE（原自动审批发现与入队源码）。
- 来源：Alpha-X ecosystem_worker.tick/reviewable_candidate_ids。
- 内容：按账户已保存 auto_review、已完成研究和当前正式验证识别可送审版本；初始化仅消费已完成批次的 accepted，沿用原审批预检和事务。旧 campaign 批次未迁移时不冒充已验收。
- 未运行 Worker、审批、模型调用、测试、构建或部署。
- 剩余：研究者答辩与复议、campaign 冻结成员消费。

### 2026-12-02 23:36:03 +08:00 · [B05-04] 专业审批与研究答辩

- 状态：CODE_DONE（原多轮答辩组件源码）。
- 来源：Alpha-X ecosystem.ReviewResponse/run_review。
- 内容：审批异议交由 Bot research 角色回应；共用审批总时限与 Token 预算，保留原证据引用、角色和专业任务回执；下一轮审批才能解除阻断；需新实验时标记整改，不直接授权交易。审批详情返回原 turns。
- 未执行模型调用、测试、构建或部署。
- 剩余：整改研究入队、后续正式复核和再次送审。

### 2026-12-02 23:36:57 +08:00 · [B05-05] 整改研究任务源码

- 状态：CODE_DONE（手动整改入队及 AI_DSL 基线证据组件）；B05 父任务仍 DOING。
- 来源：Alpha-X review_research.request_research/seed_source_training。
- 内容：从关闭的 REVISION_REQUIRED 审批绑定原策略、评估及异议哈希；按当前保存预设和账户范围入队；在当前窗口回放原规则基线并作为研究机器人输入；原生审批页可发起整改。
- 暂不自动再次送审，保留正式复核与后续独立验证任务；AI_PYTHON 工作流仍未接通。
- 未发起任务、回放、模型调用、测试、构建或部署。

### 2026-12-02 23:38:25 +08:00 · [C03-02] 影子计划原状态机

- 状态：CODE_DONE（共用状态转换组件）。
- 来源：Alpha-X plan_service.transition_plan/cancel_pending_entry。
- 内容：复用原状态迁移矩阵，SQL Core 更新 revision 和事件证据同一事务；原生取消未成交入场改为复用此组件，避免重复状态代码。
- 连续影子成交、资金费结算、计划动作仍待接。没有改变真实交易状态或执行任何业务。

### 2026-12-02 23:40:27 +08:00 · [B07-01] 影子资金费历史证据

- 状态：CODE_DONE（只读结算计算组件源码）。
- 来源：Alpha-X shadow_execution.settle_funding、funding_history.verified_coverage。
- 内容：按交易所、标的和实际结算时点读取原表，重新核对已保存范围哈希；按成交账本的历史敞口计算结算成本，旧无账本计划不冒称具备完整官方证据。
- 未调用交易所、数据库业务、测试、构建或部署；等待连续影子成交接入。

### 2026-12-02 23:41:11 +08:00 · [C07-02] 账户级资本风险组件

- 状态：CODE_DONE（原确定性风险聚合源码）；来源 portfolio_risk.check_limits、shadow_execution.portfolio/check_new_risk。
- 复用交易员现有风控策略，计算持仓、未成交预留、总敞口、保证金和止损风险；已接入影子入场成交组件。
- 独立风险 Worker、实时核对及保护恢复仍待迁移，未调用。

### 2026-12-02 23:41:11 +08:00 · [B07-02] 影子成交与保护触发组件

- 状态：CODE_DONE（入场、退出与保护触发组件源码），B07 父任务仍 DOING。
- 来源：Alpha-X shadow_execution.reconcile_plan/close_position，复用原 position_kernel 和 simulation_costs。
- 内容：闭合分钟后入场、跳空后的保护合法性、账户风险聚合、先止损后止盈、最大持有期、原资金费证据及统一账本。
- 剩余：连续调度、加减仓、原策略信号消费及真实风险心跳接入；本次不注册/启动影子 Worker。
- 未执行任何业务、功能测试、构建、部署或交易。

### 2026-12-02 23:41:49 +08:00 · [B08-01] 影子准入证据预览

- 状态：CODE_DONE（计算及只读展示），B08 父任务仍 DOING。
- 来源：Alpha-X adaptive_live_executor.observe_shadow/update_admission。
- 内容：观察时长、新鲜度、闭合交易、对账、正净收益、成本证据与回撤；复用已存账户审批政策。
- 原源码缺陷：AgentPolicy 已删除 max_drawdown，但 update_admission 仍读取 rules.max_drawdown。迁移预览只使用原已存在的 mandate 回撤值，缺失明确为 SHADOW_DRAWDOWN_POLICY_UNCONFIGURED，不新增隐式阈值。
- 预览不改写准入状态，也不授权订单；成功影子周期观察记账和正式准入转换仍待迁移。
- 未执行数据库业务、测试、构建、部署或交易。

### 2026-12-02 23:42:30 +08:00 · 本批 P0 源码收口

- 补齐自动审批原账户角色启用条件；审批 round_count 只计算审批轮次；整改基线摘要持久化到现有 job 结果，不新增存储体系。
- 本批已完成八项组件/子任务，所有父任务按剩余实际业务保持 DOING。未执行测试、构建、部署、模型调用或数据库业务写入。

### 2026-12-02 23:47:12 +08:00 · [B06-04] 原正式席位入场机会池

- 状态：CODE_DONE（候选池预览、比较校验及内部信号预留组件源码）。
- 来源：Alpha-X entry_candidate_service.build_entry_pool/reserve_signal/validate_selection。
- 内容：区分正式策略资格与当前闭合信号就绪；每个信号周期独立因子证据、原审批身份、完整候选比较校验及幂等预留；页面只读预览。
- 尚未接真实决策调用、持久化因子快照与计划创建，不暴露独立预留写入入口，不授权实盘。
- 未执行任何业务调用、测试、构建、部署或交易。

### 2026-12-02 23:49:02 +08:00 · [B07-03] 已有影子计划的闭合分钟对账

- 状态：CODE_DONE（对账组件源码，不含运行 Worker）。
- 来源：Alpha-X shadow_execution.reconcile_plan/reconcile_account。
- 内容：原账户及计划事务、连续闭合分钟、持久化游标、当前风控心跳约束、原入场及保护退出。未接通 ADD 的计划保留原状态与待执行动作，不制造已成交或跳过历史记录。
- 当前未注册 Worker，不运行、不改变任何现存计划。

### 2026-12-02 23:49:02 +08:00 · [C03-03] 已有持仓减仓组件

- 状态：CODE_DONE（REDUCE 源码）。
- 来源：Alpha-X shadow_execution.apply_pending_action。
- 内容：下一闭合分钟的减仓成交、原归属与管理规则、实际资金费证据、统一有符号账本及计划状态事件；不跨零。
- 剩余：ADD、保护变更、完整周期、独立风控、准入记账。未进行测试、构建、部署或交易。

### 2026-12-02 23:50:14 +08:00 · [C03-04] 原影子加仓与持仓动作拒绝

- 状态：CODE_DONE（加仓及拒绝事件源码组件）。
- 来源：Alpha-X shadow_execution.apply_pending_action/reconcile_plan。
- 内容：复用原持仓策略、当前风险证据、入场信号、账户现金与资本敞口、禁止放宽止损、资金费和成交账本；在同一事务内预留信号和更新计划。无效动作经子事务撤销并持久化拒绝原因，再继续保护退出。
- 仍未注册连续影子 Worker，未接通真实模型决策与保护修改；不授权、不运行实盘。
- 未进行测试、构建、部署或任何真实业务。

### 2026-12-02 23:51:19 +08:00 · [B06-05] 入场因子快照持久化

- 状态：CODE_DONE（原快照表及信号预留事务适配）。
- 来源：Alpha-X entry_candidate_service、FactorSnapshotService、原 adaptive_factor_snapshots。
- 内容：预览只读；内部消费时将重新核对的因子证据按账户、周期、时点和内容哈希保存到原快照表，信号事件引用已落库快照，失败与计划事务一起撤销。
- 尚无完整模型比较执行与新计划创建；不运行任何业务或真实交易。

### 2026-12-03 00:11:43 +08:00 · [B05-06] 整改研究正式复核及再次送审

- 状态：CODE_DONE（源码），B05 父任务仍 DOING。
- 来源：Alpha-X review_research.resubmit_qualified；适配 Bot 候选先保存 DRAFT、再独立正式回放的流程。
- 内容：用户明确发起的新整改研究沿用冻结请求和配置，逐个正式复核合格候选；仅通过且当前定义/评估一致的版本进入原审批入口，复用已有审批，记录验证子任务、审批 ID 及拒绝原因。历史 auto_submit=false 的任务不自动开启。
- 页面：研究详情展示整改验证与再次送审链路，不改 Bot 其他菜单。
- 未执行测试、构建、部署、研究任务、模型调用或交易。回放仍是配置窗口证据，不冒称独立样本外。
- 剩余：原 campaign 批次及审批讨论线程，完整 Python 工作流。

### 2026-12-03 00:12:34 +08:00 · [B05-07] 审批整改讨论线程

- 状态：CODE_DONE（源码）。
- 来源：Alpha-X review_research.discussion_thread。
- 内容：从原审批、评估及研究表追溯根审批、原模型答辩、裁决、整改研究、正式复核子任务与再次送审；不修改历史 turns。按账户选择审批后展开查询，展示真实已记录事件及后续状态。
- 原业务适配：用户主动发起整改按钮明确显示再次送审；不自动触发历史任务。
- 未执行测试、构建、部署、业务调用或生产数据写入。

### 2026-12-03 00:13:50 +08:00 · [B04-03] 整改正式回放全成员预留

- 状态：CODE_DONE（本地整改批次源码），B04/B05 父任务仍 DOING。
- 来源：Alpha-X validation_batches.group_for_job/reserve。
- 内容：在第一个正式验证子任务入队前固定父任务与候选成员、窗口、哈希；沿用原 system_configs 和 adaptive_validation_exposures，在 owner 锁内预留全成员；正式回放重新核对预留记录和成员身份。
- 语义：仅正式回放前预留，训练数据已被消费；不把同批次成员当成独立复验，不回填旧在途子任务的预留时间。原跨任务 campaign 全局冻结尚未接。
- 补齐 native 研究任务 started_at 供讨论时间线读取；没有执行任何测试、构建、部署、任务或交易。

## 2026-12-03 · 双分支统一源码集成（原153项统计口径不变）

研究侧 `2b5069434`（7项），交易侧 `e4faaacf5`（12项）。集成基线 `5932074d5`。两侧父任务合计19项源码 CODE_DONE，保留7项 EXCLUDED。原153项内的58项已有子任务不重复计算；下面新增子任务记录仅追溯实际代码，不另加完成率。

| 子任务 ID | 父任务 | 实际功能（原分支流水标题） | 状态 | 来源 |
|---|---|---|---|---|
| B02-R01 | B02 | 初始化串行回合与历史证据 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| B02-R02 | B02 | AI_PYTHON 初始化/自动调度收口及原生页面与三语文案 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| B03-R01 | B03 | AI_PYTHON 分步研究工作流、冻结回放与续跑日志 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| B03-R02 | B03 | Campaign 全局冻结、经典程序回测引擎、批量审批闭环及 Worker/API 接入 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| B03-R03 | B03 | AI_PYTHON 初始化/自动调度收口及原生页面与三语文案 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| B03-R04 | B03 | 原生策略再验证（REVALIDATE）、重审续期与 Python 实验室诊断/隐藏收口 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| B04-R01 | B04 | Campaign 全局冻结、经典程序回测引擎、批量审批闭环及 Worker/API 接入 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| B04-R02 | B04 | AI_PYTHON 初始化/自动调度收口及原生页面与三语文案 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| B04-R03 | B04 | 原生策略再验证（REVALIDATE）、重审续期与 Python 实验室诊断/隐藏收口 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| B05-R01 | B05 | Campaign 全局冻结、经典程序回测引擎、批量审批闭环及 Worker/API 接入 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| B05-R02 | B05 | 原生策略再验证（REVALIDATE）、重审续期与 Python 实验室诊断/隐藏收口 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| B06-T01 | B06 | Shadow 入场计划事务 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| B06-T02 | B06 | 原 Shadow 模型到计划周期 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| B07-T01 | B07 | 已有影子计划连续对账调用 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| B07-T02 | B07 | 连续影子周期入口与监控 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| B08-T01 | B08 | 原审批证据复用与正式影子观察准入 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| B09-R01 | B09 | 自动研究串行课题与终态回执 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| B09-R02 | B09 | AI_PYTHON 初始化/自动调度收口及原生页面与三语文案 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| C02-T01 | C02 | Shadow 周期身份及 post-model 校验 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C03-T01 | C03 | 原持仓管理动作消费 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C04-T01 | C04 | 原订单身份与状态契约 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C04-T02 | C04 | 原订单提交前持久化契约 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C04-T03 | C04 | Binance 原 PAPI 交易客户端与适配器 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C04-T04 | C04 | Hyperliquid 原官方 SDK 交易适配器 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C04-T05 | C04 | 原提交事务连接双交易适配器 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C04-T06 | C04 | 现有交易周期调用链及业务工具 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C04-T07 | C04 | 账户级事实行情投影与交易角色记忆 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C05-T01 | C05 | 原真实成交账本 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C05-T02 | C05 | 原交易所实际成交回执读取 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C05-T03 | C05 | 真实回执对账持久化 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C05-T04 | C05 | 实盘回执证据调度及原生展示 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C05-T05 | C05 | 正式订单家族状态与闭仓对账 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C05-T06 | C05 | 实际保护调整、恢复与费用解耦 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C05-T07 | C05 | 长成交/资金费窗口分段覆盖 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C07-T01 | C07 | 独立影子风险证据与账户 Lane | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C07-T02 | C07 | 独立实盘风险观测组件 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C07-T03 | C07 | 独立风险观测 Lane 及原生展示 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C07-T04 | C07 | 原实盘资本状态管理及独立风险处置 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C07-T05 | C07 | 原持仓到期确定性处置 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C07-T06 | C07 | 新原生资本的迟到闭仓结果顺序恢复 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C08-T01 | C08 | 影子保护调整与历史缺口边界 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C08-T02 | C08 | 实盘保护订单观测证据 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C08-T03 | C08 | 实际保护恢复核心 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C08-T04 | C08 | 实际保护调整、恢复与费用解耦 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C08-T05 | C08 | 已归属的 Hyperliquid 保护触发完全平仓 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C09-T01 | C09 | 实盘授权静态证据契约 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C09-T02 | C09 | 已绑定资本身份真实复核组件 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C09-T03 | C09 | 实盘风险观测与本地授权证据联动 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C09-T04 | C09 | 修正原匹配配置与资本执行模式契约 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C09-T05 | C09 | LIVE 正式机会池及内部动态门禁 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| C09-T06 | C09 | 原生实盘授权配置、风险限额及紧急停止入口 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| R03-T01 | R03 | 原分析与决策结构化契约 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| R03-T02 | R03 | 专业分析/决策任务回执 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| R03-T03 | R03 | Bot 专业任务业务引用 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| R06-R01 | R06 | 研究机器人读取原生任务与实验上下文 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| R06-R02 | R06 | 研究机器人原生工具上下文及回测评估工具收口 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| R06-R03 | R06 | 原生策略再验证（REVALIDATE）、重审续期与 Python 实验室诊断/隐藏收口 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| T06-R01 | T06 | 研究机器人原生工具上下文及回测评估工具收口 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| T06-R02 | T06 | 原生策略再验证（REVALIDATE）、重审续期与 Python 实验室诊断/隐藏收口 | CODE_DONE | 2b5069434；[原记录](QUANT_MIGRATION_CODEX_PROGRESS.md) |
| T07-T01 | T07 | 原生机会池、交易计划及订单核对工具 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| T07-T02 | T07 | 现有交易周期调用链及业务工具 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |
| T07-T03 | T07 | 用户明确持仓保护管理 | CODE_DONE | e4faaacf5；[原记录](QUANT_MIGRATION_CHATGPT_PROGRESS.md) |

新增独立子任务追溯记录：62项（唯一 ID，未计入原153项分母）。

共享接口：逐处解决 agents-quant-workbench.ts 与 professional-task.ts 两个内容冲突，保留研究与交易共33个动作及 research_campaign/trading_cycle 两种新增业务引用。Python API、Node 代理、三语资源、页面与类型合并后静态核对。XT01/XT02 原函数及消费者同时存在，按同一账户实际执行交易所和有效杠杆对齐研究/交易风险摘要；缺失配置、失败或未重审不授予新风险资格。修正闭仓原收益路径在账本不完整时的终态回执。

源码边界：保留研究配置窗口回放非独立 OOS、未映射旧模型专属配置、Builder DEX 写入、极端历史分页和非原生家族完整接管等已知限制。没有新增生产 schema 迁移文件，继续复用既有表及 JSON 字段；未验证实际数据库权限、依赖安装或运行行为。未测试、构建、部署、调用模型、启动 Worker、迁移生产数据、修改实盘配置或实际交易。

剩余工作以本文件主任务表为准；F08-F10 全项目验收/交付仍未完成。统一集成提交同时包含本台账；后续通过 Git 记录获取实际提交身份。

统一提交前全量 Git diff 检查发现研究侧3个经典回测文件末尾多余空行，已仅清理文件末尾空白，不改变业务逻辑。


## 2026-12-03 · S04 页面及业务迁移

基线：统一 main `d28dbb8ca`。本轮复用原 Alpha-X 表、凭据、专业角色、行情/订单观测及既有量化路由，不复制模型管理平台，不新建数据库表。

| 父任务 | 本轮已写入源码 | 尚未完成 / 状态 |
|---|---|---|
| M01 | trading_portfolio.py、TradingWorkspaces.tsx、CollectionTimeline.tsx、QuantPage.tsx：双交易所实际余额读取、当前与历史权益区分、近期分析/决策回执、固定账户的快照与事件时间线、历史行情回放入口 | DOING：原 steady-trader 连续事件播放及 comprehensive 全账户总览未完整迁入；arena-assets 不复制旧 sprite 体系，沿用现有统一头像方案 |
| M04 | AI Trader（\`trader-management\`） | DOING | S08第一批：原交易总览可见性、原绑定/未终结计划/记忆投递等删除保护、配置及工件引用盘点已接。物理级联DeletionPlan、跨存储清理和历史远端记忆回执仍缺；不开放删除，不改交易状态。 |
| M06 | StrategyWorkspace/StrategyEvidence/StrategyInitializations/StrategyResearchHistory/QuantResearchSettings.tsx：同账户跳转，已合并的研究审批/准入与再验证证据及策略席位证据、风险页连接 | DOING：原策略排名、因子评分及记忆视图待覆盖，与 A08/G03 等后续模块衔接 |
| M11 | ManualTradingWorkspace：双交易所余额、仓位、挂单和已有成交读取；当前和历史证据明确区分，明确只读 | BLOCKED：尝试写入手动委托模块源码时远程工具安全检查拦截；该写入未发生；没有提交委托、撤单或平仓写入口 |
| M12 | trading_account_views.py、TradingWorkspaces.tsx、shared/quant-trading.ts：选择实际风险交易所、运行限额、资本峰值/日初/当期状态、准入再验证回执；复用已合并的风控设置、审查、授权和保护恢复入口 | CODE_DONE（页面源码范围）：无运行验收，未启用实盘 |

原源码核对范围：Alpha-X steady-trader/SteadyTrader.tsx、TraderManagement.tsx、strategy-lab 页面，api/hyperliquid_routes.py、api/binance_routes.py、agent_config_routes.py、trader_runtime_routes.py、services/market_context/configuration.py。S04 尚未全部完成，不将只读页面视为手动交易交付。

静态核对：Python AST、三语 JSON 唯一键及页面国际化引用、Git diff 检查。首次补丁生成脚本引号错误已修正。未测试、构建、启动、部署、实际业务调用、模型调用、交易及生产数据修改。


## 2026-12-03 · S04 第二批：交易中心、策略实验室、Classic 配置

基线：main `63cce7339`。本轮仅源码。

| 子任务 | 父任务 | 状态 | 实现 |
|---|---|---|---|
| M01-S04-02 | M01 | CODE_DONE | trading_portfolio.portfolio_overview：所有所属账户的最新独立账本/Binance/Hyperliquid 权益及观测时间，账户钻取、隐藏账户筛选。避免重复汇总同一资本。 |
| M01-S04-03 | M01 | CODE_DONE | market_evidence、CollectionTimeline：旧 ClickHouse 快照及新 agent_runs 的已保存原生事实和回执，关联真实周期完成事件，播放/暂停/步进，按事件可见性呈现历史回执。 |
| M06-S04-02 | M06 | CODE_DONE | strategy_evidence.research_rankings、StrategyRankings：复用原 rolling_replay 扣费净收益，最近200个所属评估取前20，标注不同窗口不可作共同窗口比较。因子最新 IC/ICIR、原始符号一致率、样本量、7日IC趋势；限定注册因子。 |
| M06-S04-03 | M06 | CODE_DONE | 复用 QuantMemoryHistory，以当前策略账户显示本地证据、远端GBrain引用与投递回执，无新记忆库。 |
| M04-S04-02 | M04 | CODE_DONE | Classic/Adaptive 创建及原账户运行配置：Classic 默认停用；原执行器暂停后才能编辑价格阈值、定时周期、交易所和信号池，不接执行器启停写入。 |
| M04-S04-03 | M04 | DOING | 原账户/模型行情配置已只读展示；尚未完成旧模型到统一 Bot 角色的明确映射及实际消费、跨库账户删除及GBrain依赖核对。 |

M01/M06 页面源码收口；不将全账户独立权益重复相加，不复制旧 sprite；Classic 不切换执行器。M04 仍 DOING，M11 先前工具阻塞未解决，本轮没有再次尝试被拦截的手动委托写入。未执行测试、构建、部署、实际 API、数据库写入、交易或模型调用。Python AST、国际化键引用、JSON唯一键及 git diff --check 静态检查。


## 2026-12-03 · S04 第三批：旧模型行情配置与账户删除依赖

基线 main `ed9c221fb`。本轮继续 M04，未调用实际业务服务。

- M04-S04-03（部分 CODE_DONE）：原 `market_context.{account}.FACTOR_DRIVEN.{model_id}` 显式复制至 `.role.analysis` / `.role.decision` 配置，可编辑、继承账户配置。保留原模型配置，Bot 仍统一选择实际模型，不新增模型路由。账户与角色配置共用既有版本字段；采集端合并两角色所需周期/窗口，SHADOW 与 LIVE 专业任务分别投影自己的事实输入；既有运行身份覆盖角色配置键。较短角色窗口不借用较长窗口的价格/资金流聚合关系，标为 unknown。仅支持既有 v2 事实行情点，原尚未迁入的数据点与其它旧配置仍按实际能力显示，不宣称全部模型专属配置等价。
- M04-S04-04（DOING）：交易员页增加账户删除依赖检查 API，依据原 `data_deletion.py`、`snapshot_deletion.py` 和 `trader_runtime_routes.py`，按所属账户查看 PostgreSQL 直接引用及部分原逻辑子引用、独立 Hyperliquid 快照库、ClickHouse 原七类运行证据及默认来源 GBrain 原账户实体的返回事实；区分不可用和返回数量。保留原实盘订单/持仓/准入/研究等依赖原因。该 API 只读，不暴露凭据或记忆正文，不能作为完整级联删除计划。原目标尚缺 ORM/逻辑删除图、跨存储工件和远端记忆清理，因此未开放物理删除，不伪造成功。
- M04 父任务仍 DOING；M11 原工具限制未绕过，仍 BLOCKED；原153项统计不变。G02 仍缺与部署对应的 GBrain 服务端基线。
- 静态核对：Python AST、全局名称、三语 JSON 与页面键、Git 差异；未执行测试、构建、部署、实际账户读取/删除、模型调用、GBrain 调用或交易。


## 2026-12-03 · S05 第一批：行情、定义、因果计算及冻结

基线 main `350b13f9b`。原 registry 经逐字源码核对一致（忽略换行格式）；原 factor_routes、factor_history、factor_resolver、factor_effectiveness_service、market_intelligence_routes、market_context/factual、selection、engine、configuration、liquidation 为本批迁移基线。

| 子任务 | 父任务 | 状态 | 实际变更 |
|---|---|---|---|
| M02-S05-01 | M02 | CODE_DONE | 按真实闭合 15s 聚合时间边界归并大单分时，按已发布及入库时间读取新闻，行情中心回放使用同一截止；当前保存标的标签不假称历史版本。 |
| M05-S05-01 | M05 | CODE_DONE | 计算状态、源/周期覆盖、独立Worker心跳，前瞻周期 IC/ICIR、原始符号一致率、衰减及样本数；保留既有因子定义编辑和原观测/重建值查询。 |
| A04-S05-01 | A04 | CODE_DONE | 分角色配置新增原技术指标、派生特征、摘要/关键位、新闻及链接选择、盘口深度、市场状态、当前Top因子、原清算快照读取；共享原观测时点，保存入实际专业任务事实。保留原依赖屏蔽及选配语义。 |
| A06-S05-01 | A06 | CODE_DONE | 统一 builtin_registry / expression / news_snapshot 定义哈希（使用原冻结定义身份），已有历史不可改写。旧评估和快照原样保留。 |
| A07-S05-01 | A07 | CODE_DONE | RANK/ZSCORE 保留全输入序列含义，历史逐闭合前缀末值，预览复用同一闭合段；已有历史和在线证据分别保留。定时有效性只消费已物化因果值或有当时可得证明的原观测，不自动执行高复杂度全前缀回填。 |
| A08-S05-01 | A08 | CODE_DONE | 在 SHADOW/LIVE 原实际模型推理前复用 persist_pool_evidence，提供保存的因子快照引用；提交信号仍复用同一证据身份。原可变统计只用于当前观察，无历史修订证明时不作历史冻结。 |

边界：M02/M05/A04 未宣称完整收口。原多标的资金流综合、行情 SSE、全因子列表和批量计算进度、全部原 record_limits / Top 参数编辑及完整研究上下文仍有缺口。清算沿用原 ClickHouse 表及原数据质量/可得时点契约，实际数据与读权限未验证；标准化市场事件原 factual 也返回 unavailable。逐前缀计算在长历史或复杂嵌套时成本较高，未进行性能测试。有效性更新时 created_at 记录本次更新时点，旧统计不具备历史版本；本轮不写入任何实际记录。原任务153项口径不变。S04 M04 仍 DOING，M11 与 G02 仍 BLOCKED。

静态核对：Python AST、全局名称、本地引用、三语 JSON 唯一键及页面国际化引用，Git 差异检查；未执行测试、构建、部署、实际服务调用、数据库操作或交易。


## 2026-12-03 · S05 第二批：三项父任务源码收口

基线 `a9e8539d0`，按原 Alpha-X market_flow_routes、market_intelligence_routes、factor_routes、factor_computation_service、FactorWorkspace、market_context/configuration、selection、research_market_context 和 research_orchestrator 迁入。

| 子任务 | 父任务 | 状态 | 实际实现 |
|---|---|---|---|
| M02-S05-02 | M02 | CODE_DONE | 共享原15秒成交表与ClickHouse资产观测的四小时多标的资金流、买占比、大小单、OI和费率；原生行情页可选择对照标的，市场工具 intelligence 同入口。 |
| M02-S05-03 | M02 | CODE_DONE | 三秒行情情报 SSE 初始快照、变化推送及心跳；Bot 现有鉴权与 Relay 传输，历史回放仍为只读时点查询，离开页面关闭连接。 |
| M05-S05-02 | M05 | CODE_DONE | 全因子表读原最新观察和有效性统计，复用原近7日IC均值/最新IC趋势语义；排序、分页、状态/自建/收藏筛选、表达式复制；原生因子读取 overview/windows/status。 |
| M05-S05-03 | M05 | CODE_DONE | 真实批量计算覆盖预览、同一现有因子Worker消费Redis单批请求、最新值与原技术/派生历史修复、强制有效性重算、分阶段进度和实际变更行数。无需另起计算引擎。 |
| A04-S05-02 | A04 | CODE_DONE | 原记录数量预设和Top因子周期/前瞻/数量编辑，账户与角色继承及原数据点依赖；实际事实输入消费所选流量、资产、盘口、新闻及指标记录数。 |
| A04-S05-03 | A04 | CODE_DONE | 原研究行情上下文 builder 与无损列式投影复用，执行周期来自账户设置（新AI_PYTHON任务提交时冻结），原训练集及因子可得时点分段，宏观摘要仅使用截止前发布记录；写入continuation工件并由现有专业模型任务消费。 |

实现决策：原批量计算的进程内状态适配到现有Redis与独立因子Worker，单批请求和进度保留24小时；不依赖新数据库表。估算返回实际覆盖与因子数，未开展性能测试，因此不移植旧机器的耗时经验公式。SSE 每个连接最长5分钟后重新通过当前认证，未增加独立认证。原量化收藏保存为本机浏览器偏好；无原业务权限变化。研究上下文保持原4h/1h及实际执行周期契约，复用冻结数据，不使用未来行情或实时Top统计替代训练证据。原清算数据表、标准化事件原始能力与通用物理删除边界不变。

验收边界：CODE_DONE 仅指源码路径、API、工具与页面接通。未实际运行SSE、批量Worker、数据库、模型、交易、测试、构建或部署。真实吞吐、兼容性、清算数据可用性待统一运行验收；此前M04物理删除及M11、G02未完成项不因此关闭。


## 2026-12-03 · S06 第一批：信号、归因、复盘

基线 `5b44671fc`。总台账此前未定义 S06 的独立任务映射；本次根据剩余业务顺序确定 M07/D03、M08/D04、D05/R05/T10 为本阶段范围。遵循原系统能力、复用现有模块与所有权。

| 子任务 | 父任务 | 状态 | 实现 |
|---|---|---|---|
| M07-S06-01 | M07/D03 | CODE_DONE | 原真实触发日志七日UTC统计、按信号/池/标的筛选、原记录置信度及实际样本数、所属账户原信号池绑定读取；不迁移演示收益。 |
| M07-S06-02 | M07/D03 | CODE_DONE | 现有回放返回事件播放/暂停/步进/倍率，复用原生MarketChart和已保存闭合K线；标记非交易事件、只呈现截止前闭合K线；保留现有250条回放上限及实际总数。 |
| M08-S06-01 | M08/D04/T10 | CODE_DONE | classic_decision_evidence：所属账户、交易所、时间及胜负过滤，原决策及信号触发、标的/操作分组、已实现收益及Hyperliquid同账户原成交费用，覆盖不足时不生成净收益；页面和classic_attribution原生读取工具接通。Binance旧决策费用未迁入。 |
| D05-S06-01 | D05/R05/T10 | CODE_DONE | native_reflection复用原ClosedEpisode、ReflectionOutput及compact事实投影；消费已闭合pending Classic episode，原claim/attempt/agent_runs状态与Bot真实专业回执、结果详情；新增独立所有权开关，原执行器仍持有开仓、平仓与闭合证据生产。 |
| D05-S06-02 | D05/G03 | DOING | 原Classic GBRAIN_ENABLED及角色写权限、原账户实体、CONFIG_DRIVEN记录与现有默认来源outbox适配；完成与记忆暂存跨事务恢复、原远端消费兼容性、真实读写权限尚待核对。 |

本轮不将子任务完成冒充父任务收口。M07/D03 尚缺原AI信号生成、复合规则和交易周期消费等价核对；M08/D04 尚缺原AI归因诊断与对话历史；D05/R05/T10 尚缺原离线决策路径评价、post-exit采集、成熟影子任务生产及完整经验投递恢复。Classic 复盘消费者默认禁用，只有原消费者退出后设置 QUANT_CLASSIC_REFLECTION_OWNER=openmausbot；不迁移或启动Classic交易执行器。原存储与GBrain共享入口不变。新复盘输出仅是未验证研究经验，不是自动策略修改或交易授权。统计保持122/153，24 DOING、5 TODO、2 BLOCKED。未运行测试、构建、部署、数据库读写、实际模型或交易；Python AST、全局名称、三语JSON及页面国际化、Git差异静态核对通过。


## 2026-12-03 · S06 第二批：AI报告、离线评价、成熟观察与记忆恢复

基线 `e3b267830`。复用原 ai_signal_generation_service、signal_routes/create-pool-from-config、ai_attribution_service、agents/schemas、agents/learning、reflection_service、plan_service/mature_outcome 和原 ecosystem_agent_jobs。

| 子任务 | 父任务 | 状态 | 实际实现 |
|---|---|---|---|
| M07-S06-03 | M07/D03 | CODE_DONE | 原信号生成业务适配统一research专业任务，提供真实指标统计、冻结请求事实、结构化单/多规则草稿、AND/OR组合、实际历史预览、事务保存停用信号与信号池；保存使用原目录锁和幂等记录。修复30天回放预热范围边界。 |
| M08-S06-02 | M08/D04 | CODE_DONE | reflection专业任务生成基于实际决策ID及收益证据的诊断卡和提示建议，保存任务状态、冻结证据哈希与真实专业回执；原两类会话和消息只读查询、原生页面、已完成新报告续问。 |
| D05-S06-03 | D05/R05/T10 | CODE_DONE | 复用原Classic DecisionEnvelope及原next_minute_v1政策、候选反事实算法，核对原snapshot hash及决策候选，读取实际完整闭合分钟；保留成本建模假设、缺失及同根K线顺序歧义，禁止视作实际成交。 |
| D05-S06-04 | D05/R05/T10 | CODE_DONE | 退出后真实闭合分钟观察与原周期建议（5次复盘、重复模式等原阈值）、reflection_review只读API、工具与页面。当前周期建议读取最多100条已完成episode，不声称已迁周期报告持久化调度。 |
| D05-S06-05 | D05/R05 | CODE_DONE | 原SHADOW计划成熟24小时市场观察，以完整闭合分钟计算price_change，持久化原outcome和对应事件，交由已有复盘消费者；原反事实事件成熟仍待迁移。 |
| D05-S06-06 | D05/G03 | CODE_DONE | 已完成Classic episode未暂存记忆的恢复扫描，沿用原权限和现有幂等outbox、memory_worker；未验证实际远端记忆消费或权限。 |

实现决策：两类AI报告共享原ecosystem_agent_jobs与现有research_worker，复用Bot专业任务，信号使用research角色、归因使用reflection角色，不新增进程或模型注册。报告使用预先采集的有界事实而非原任意多轮工具调用；老会话仅只读保留，新报告续问通过previous_id。AI草稿需要显式保存，默认停用，不自动绑定交易账户。原Classic执行器不迁移、不启动。离线评价默认关闭，需显式配置 QUANT_OFFLINE_EXPERIENCE_EVALUATION_ENABLED；依赖原冻结决策身份，不追造历史政策。SHADOW市场观察不是收益预测或可执行利润。

未完成：复合单定义/MACD事件兼容与原Classic信号触发链核对、原动态指标和因子归因工具循环、Binance旧手续费、原冻结规则训练/OOS验证、影子反事实成熟事件及其复盘、周期复盘调度和完整远端记忆兼容。因此七个S06父任务仍DOING，全局122/153不变。静态Python AST、名称、引用、三语JSON及Git差异核对通过；没有运行测试、构建、部署、Worker、真实模型、数据库或交易。


## 2026-12-03 · S06 第三批：动态证据、冻结规则、成熟反事实

基线 `555056d7e`；重新核对任务书第2.10条及第4节补充约束。原源码基线：signal_detection_service、trading_strategy、ai_signal_generation_service、ai_attribution_service、agents/learning、agents/experience_validation、trader_runtime_routes、trading_plans/shadow_execution 及 plan_service。

| 子任务 | 父任务 | 状态 | 实际迁移 |
|---|---|---|---|
| M07-S06-04 | M07/D03 | CODE_DONE | 原阈值指标分布、标准差、p50/p75/p90/p95/p99、主动买卖量比值及成交额分布、MACD原六种事件计数；AI草稿原indicator/metric规范化及复合条件消费。原Classic原地读取同一signal_definitions/signal_pools，原signal_detection_service向trading_strategy及Program Trader传递pool_id/trigger_log_id，无新增执行器。 |
| M07-S06-05 | M07/D03 | CODE_DONE | 原指标批量/单项、阈值回放、组合预测及闭合K线前后文工具，通过原ecosystem队列、专业任务执行最多三轮动态读取，保存各轮真实专业回执和工具结果，最终报告实际消费；原生页面显示取证明细。 |
| M08-S06-03 | M08/D04 | CODE_DONE | 原非零已实现PnL的总计、标的、操作和factor:触发分组，复用原已观测费用覆盖，不把缺失当零；归因模型可动态获取原账户、策略、绑定提示词、所属信号池、决策链和因子归因。原手续费实现仅HyperliquidTrade，没有Binance历史手续费源，按实际边界报告。 |
| D05-S06-07 | D05/R05/T10 | CODE_DONE | 迁入原FrozenRule与独立前向OOS评价算法，原experience_validation.{account}.{uuid} SystemConfig持久化，原Hyperliquid mainnet决策快照、30天训练/后30天OOS、原hash与可得时点、固定成本及30/20样本阈值。保留不重叠窗口、分割purge、同根保护歧义，原实际已完成episode身份；列表、冻结、评价API及原生页面。 |
| D05-S06-08 | D05/R05 | CODE_DONE | 原四种SHADOW计划成熟时间4h/24h/72h/7d，以及原SHADOW_CYCLE_COMPLETED/STRATEGY_MATCH_* 24h反事实观察；保存原outcome及成熟事件，复盘消费者同时读取计划及原事件。原周期复盘只提供按需建议API，无原自动定时发布任务，不另建调度。 |
| T10-S06-02 | T10 | CODE_DONE | quant_workbench保留classic_attribution、reflection_review，新增experience_validation/experience_freeze/experience_evaluate；创建和评价只授权原reflection专业角色，读取实际持久化结果，不提供交易写入。 |
| G03-S06-03 | D05/R05/G03 | BLOCKED | 原支持经验发布的remember_pattern与Classic远端fact/receipt兼容适配工具调用被安全检查拦截，未写入仓库。未开放发布入口；已完成本地验证与原经验发布必须区分。 |

本轮原任务口径153项，五项父任务收口；127 CODE_DONE、19 DOING、5 TODO、2 BLOCKED。D05、R05仍DOING（共享发布子任务阻塞）；G03原生命周期剩余事项保留。动态证据为Bot结构化专业任务适配，最多三轮、每轮最多四个实际读取请求，不复制原提供方API调用框架；旧会话只读。原实际能力不含Binance历史手续费源、自动周期复盘调度，不自行建设。规则评价沿用原同步API与最多2000快照读取；运行耗时及真实数据可用性待统一验收。本轮不发布记忆、不运行业务、不启动任何Worker。Python AST/全局名称/本地引用/三语JSON及页面键/Git差异静态核对；未执行测试、构建、部署、实际模型、交易所调用或生产数据库操作。


## 2026-12-03 · S06收尾及S07第一批

基线 `564966b83`。原源码：agents/experience_validation.py、memory/trading_memory_service.py、memory/gbrain_client.py、memory/adaptive_memory_facade.py、原SystemLogs/DataFlowMonitor及system_log_routes、原agent_runs/HyperliquidExchangeAction等数据库定义。总台账未独立定义S07范围，本轮按M10/M13/P02/P04剩余业务组织。

| 子任务 | 父任务 | 状态 | 实际实现 |
|---|---|---|---|
| D05-S06-09 | D05/R05/T10/G03 | CODE_DONE | 原冻结规则支持结果、真实来源episode、不可变数据集/结果重算，原remember_pattern任务ID、三个证明hash、训练/OOS窗口、样本支持及原幂等key；验证task与pending_memory_receipts原表同事务提交。原native publish API、Bot代理、reflection工具、页面发布/回执轮询完整接入。 |
| G03-S06-04 | G03 | CODE_DONE | 复用当前memory_worker和source=default GBrain原生verb。共享原remember结果确认逻辑；Classic原remember_pattern/remember_trade_lesson实际持久化队列消费，保留原entity、account_id、provenance、lowercase verification_status及回执格式；仅在Classic原消费所有权切换且原权限启用时消费。已验证结果和普通经验严格区分。 |
| G03-S06-05 | G03 | CODE_DONE | 成熟SHADOW计划/反事实观察完成后尚未暂存的恢复扫描；仍使用现有publish_outcome_memory的原始证据及幂等路径，不增加服务或任务表。 |
| M10-S07-01 | M10 | CODE_DONE | 原时间线关联实际持久化订单日志及记忆回执，真实Agent运行耗时、令牌、模型与专业回执引用；事件类型与关键词过滤保持原逐事件回放截止点。未把当前journal状态重造为历史订单状态变迁。 |
| M13-S07-01 | M13/P04 | CODE_DONE | 原三类业务诊断增加agent_runs、adaptive_execution_journal、pending_memory_receipts、adaptive_strategy_match_runs、hyperliquid_exchange_actions五个真实来源。服务端时间/来源/级别/关键词过滤、全范围分组统计、25条分页、实时刷新/暂停和当前页JSON导出；不传原始请求响应、凭据或提示。 |
| P02-S07-01 | P02 | CODE_DONE | 原统一监控实际心跳读取，SHADOW/LIVE周期分别显示既有worker的modes报告；按真实owner配置、独立风控与成交对账心跳和实际处理统计显示状态，不开启交易。 |

本轮完成D05/R05/P02三个父任务；全局130/153 CODE_DONE、16 DOING、5 TODO、2 BLOCKED。上一轮工具调用安全检查拦截的发布源码未曾写入，本轮经既有公开业务契约及现有队列适配完成源码，未调用实际GBrain写入。仍未完成：G03原撤销/远端forget和历史引用索引单Source兼容；G02真实服务端源码仍缺失。M10完整输入/输出快照详情、M13/P04原进程内存系统日志当前采集与关联详情待收口；既有原进程内存日志不能追造历史。原memory writer在部署时需具备原system_configs及pending_memory_receipts事务权限，Classic队列需原所有权释放。所有状态为源码进度，不代表实际GBrain已投递、真实数据或运行成功。静态AST/全局名称/本地引用/三语JSON与文案键检查及Git差异检查通过；未运行测试、构建、部署、Worker、真实模型、生产数据库操作或交易。


## 2026-12-03 · S07第二批：记忆撤销、完整业务证据、当前日志及实时诊断

基线 `cd1e85861`。原源码核对：memory/adaptive_memory_facade.py、research_reference_index.py、trader_runtime_routes.py 的市场上下文与run证据、system_logger.py/system_log_routes.py、原DataFlowMonitor/SystemLogs/SettingsPage、api/ws.py。继续复用现有Bot API、Redis、GBrain default、原数据库表与Worker。

| 子任务 | 父任务 | 状态 | 实际实现 |
|---|---|---|---|
| G03-S07-01 | G03/G04 | CODE_DONE | 原账户私有FACTOR_DRIVEN记录本地撤销、MEMORY_REVOKED事件、取消未投递原记忆/索引写入，原adaptive_forget持久化回执、default远端失效确认，现有memory_worker消费与原生记忆页显式操作。只有已确认default投递ID才可作为远端清理目标；不将不确定远端缺失冒充清理成功。 |
| G03-S07-02 | G03/G05 | CODE_DONE | 旧remember、forget及研究引用索引的历史source/local/remote/confirmation回执只读保留，原成熟outcome页面接通；新增记忆幂等身份纳入account_id。退役来源不重新启用、不猜测历史远端ID。 |
| M10-S07-02 | M10 | CODE_DONE | 原market snapshot、原trace实际提交context、分析/决策/复盘业务输出及native request_facts/result/professional_receipt按需读取；原生时间线详情、运行证据及跨交易所历史快照深链接按实际保存身份定位。完整详情仅最新视图，逐步回放仍尊重已可得时点。 |
| M13-S07-02 | M13/P04 | CODE_DONE | 原最近500条当前日志窗口适配现有Redis，使用Python标准QueueHandler/QueueListener非阻塞投递，原有各Worker与API启动时接入，不新增服务；只存应用模板、模块、级别、来源、异常类型，不存任意请求参数或原始响应。页面可查级别、分类、关键词及真实统计。 |
| P04-S07-02 | P04 | CODE_DONE | 八类持久化日志原业务详情全部按所属账户读取，实际原交易journal、记忆回执、匹配、研究、专业任务、agent run及Classic执行记录关联，不额外探测实时交易所；同一快照内读取统计与分页，关联跳转至原市场证据。 |
| D06-S07-01 | D06 | CODE_DONE | 已有Bot/Relay SSE桥接增加按账户授权的diagnostics/stream，首帧/实际变更/心跳，浏览器断线轮询；复用JSON查询过滤契约。剩余账户资产/持仓等推送未完成。 |
| M14-S07-01 | M14 | CODE_DONE | 原生量化设置显示实际部署环境配置存在性、原数据源、GBrain default、原功能开关及执行所有权；不把已配置冒充连接成功，不返回任何连接串或密钥。公共服务管理继续用Bot和部署配置。 |

本轮M10/M13/P04三个父任务收口，全局133/153 CODE_DONE、13 DOING、5 TODO、2 BLOCKED。保留G03/G04/G05未完成项：原退役研究索引远端清理和缺失default回执的旧记忆远端身份不能凭ID猜测，等待真实来源及回执映射；G02依赖真实GBrain服务端源码。原系统日志API的清空内存缓冲操作不自动迁入，当前窗口为只读诊断；原始模型传输内容/日志参数不复制，仅业务输入输出及应用模板。M14原服务连接编辑/版本容量未完成，D06原账户资产/持仓/交易等实时推送未完成。本轮检查Python AST、全局名称、本地引用、三语JSON及页面文案键和Git差异；当前源码工作区未安装TypeScript解析器，未执行TS类型检查、测试、构建、部署、Worker、真实模型、生产数据库写入、实际GBrain记忆撤销或交易。

## 2026-12-03 · S07第三批：账户快照推送与服务生命周期（部分）

基线 `f0a791300`；原 Alpha-X `48e41c6` 的 api/ws.py、api/config_routes.py、现有独立 Worker。云开发 Box 额度耗尽；从家庭服务器 /tmp 独立 checkout 完成源码修改，不动生产工作树。

| 子任务 | 父任务 | 状态 | 实际实现 |
|---|---|---|---|
| D06-S07-02 | D06 | CODE_DONE | 账户资产历史、余额、仓位、订单、成交、决策及全账户资产总览复用现有读取API，通过Bot鉴权与Relay的SSE首帧/变更/心跳推送，10秒采样；交易总览及只读手动交易页切换至该通道，断开后回到原读取轮询。账户归属沿用原接口；不是交易所逐笔事件订阅。 |
| M14-S07-02 | M14 | CODE_DONE | 运行设置新增PostgreSQL/ClickHouse/Redis真实版本、数据库或Redis已使用字节数及独立Worker心跳状态；补充研究/生态所有权与快照库配置存在性。未配置、不可用独立报告；不返回连接串、密码。 |
| D08-S07-01 | D08 | CODE_DONE | 采集、研究、因子、新闻、信号、记忆六个Worker使用SIGTERM/SIGINT停止事件，在既有循环边界结束，采集与信号沿用原子线程清理，未改变业务逻辑或启动进程。 |

D06、M14、D08仍DOING：原逐项事件与其他页面、部署配置编辑及交易相关Worker退出/统一服务启停接入仍未完成；SSE使用原读取API，每连接周期会读取账户数据，需统一性能验收。本次未执行任何业务请求、测试、构建、部署、交易或生产数据库操作，未改变实盘开关、归属配置及运行服务。父任务统计仍为133/153 CODE_DONE、13 DOING、5 TODO、2 BLOCKED。

## 2026-12-03 · S07第四批：账户差量、服务连接与Worker生命周期

基线 `a2965fd`，原Alpha-X `48e41c6` 的 api/ws.py、api/config_routes.py、独立Worker及部署边界。复用上一批独立Git工作区和现有Bot SSE、MCP客户端，不接触生产配置。

| 子任务 | 父任务 | 状态 | 实际实现 |
|---|---|---|---|
| D06-S07-03 | D06 | CODE_DONE | SSE首帧完整快照，后续按顶层真实变化字段发送差量，客户端同账户快照合并并拒绝旧连接回调；行情账户持仓按账户/来源/标的新增SSE、原读接口断线轮询。未实现源交易所逐笔订阅或原交易生产者主动广播。 |
| M14-S07-03 | M14 | CODE_DONE | 复用原四类服务连接字段、部署显式配置文件、原凭据留空保留、原子保存、待重启状态；连接探测使用临时连接和只读查询，GBrain复用OAuth/MCP initialize/tools/list；Bot鉴权路由、原生表单与三语文案接入。未实际执行探测/写入配置；功能开关及完整部署兼容仍待核对。 |
| D08-S07-02 | D08 | CODE_DONE | 剩余匹配、连续周期、对账、独立影子与LIVE风险观察Worker接入停止事件，独立风险账户退出回收子线程及结果，进程退出等待线程结束；不改变执行许可或算法。 |
| D08-S07-03 | D08 | CODE_DONE | 未安装的systemd API/Worker实例/统一target模板，显式选择独立实例、统一dotenv配置文件、原工作目录和独立运行方式。原归属配置保持，未启用任何Worker；停止超时及实际进程资源验收后续执行。 |

本批D08父任务源码收口，134/153 CODE_DONE、12 DOING、5 TODO、2 BLOCKED。D06仍缺原主动事件生产者及其他页面接入；M14仍有原开关、部署配置与原writer DSN兼容核对。D07仍未处理。原配置文件写入要求显式可写目录并原子替换，模板默认不安装、不自动启用。未执行构建、测试、部署、模型调用、配置探测、生产数据写入、实际交易或重启服务。

## 2026-12-03 · S07第五批：源业务通知、服务配置、数据兼容及基础设施

基线 `586eb5f`。P03-S07-01：Bot项目监控新增显式启用的Docker只读容器统计、Linux当前网络命名空间累计收发字节和三语原生页面；无Docker权限则显示不可用，不自动挂载socket，不操作容器。M14-S07-04：原GBRAIN_ENABLED及已有ADAPTIVE_MEMORY_ENABLED保存表单接入；原AGENT_BRAIN_V2_ENABLED/MARKET_DATA_CLICKHOUSE_ENABLED在原生代码中无独立消费路径，不显示伪开关；不改交易授权。

| 子任务 | 父任务 | 状态 | 实际实现 |
|---|---|---|---|
| D06-S07-04 | D06 | CODE_DONE | 可选原PG主库/快照库提交后通知SQL，账户ID通知、SSE专用连接及账户过滤、原快照差量/10秒采样，资产/持仓/成交/订单/决策等原持久化变化触发读取。未安装SQL，未执行业务或订阅。 |
| M14-S07-04 | M14 | CODE_DONE | 实际消费的原GBRAIN_ENABLED、ADAPTIVE_MEMORY_ENABLED及GBrain超时编辑、保存待重启；旧两个开关没有独立原生消费路径，不造伪功能。保留LIVE许可与所有权独立部署契约。 |
| D07-S07-01 | D07 | CODE_DONE | 原主库、独立快照库、ClickHouse核心字段存在性只读检查API与原生设置页；七个writer配置位置比较，不返回DSN。原PG核心表字段已与原模型静态核对，未检查部署数据库。 |
| P03-S07-01 | P03 | CODE_DONE | 原主机监控增加Docker总数/运行/非运行/健康异常与Linux网络命名空间累计收发，权限不足或未配置独立状态，三语页面。未调用Docker探测或读取生产网络指标。 |

本轮按原能力边界D06/M14/P03三个父任务源码收口，137/153 CODE_DONE、9 DOING、5 TODO、2 BLOCKED。D07仍DOING：核心元数据检查不等于全量历史、字段类型、迁移一致性或运行验收；通知SQL需后续部署审批及负载验证，未安装或启用，SSE非交易所逐笔推送；P03限定Bot主机视角，Docker需显式启用，未监控远端主机。未执行测试、构建、部署、业务请求、配置探测、数据库操作或交易。

## 2026-12-03 · S08第一批：数据契约、Trader账户及任务/工件

基线 `cbfb0d3`，原 Alpha-X `48e41c6`。复用既有原库及原生任务执行器，不另建任务库。原ORM/ClickHouse静态声明对照、原配置路径和原工件契约见 engines/alpha-x/README.md。

| 子任务 | 父任务 | 状态 | 实际实现 |
|---|---|---|---|
| D07-S08-01 | D07 | CODE_DONE | 原数据库主库78、独立快照2、ClickHouse12张表字段类型清单与兼容性API/页面扩展，原ClickHouse CREATE声明与迁入文件静态一致；保留原持久ID、配置、独立库与原升级边界，原四个连接池参数显式配置兼容。未连接数据库或运行迁移，实际历史和数据完整性留统一验收。 |
| M04-S08-01 | M04 | CODE_DONE | 原dashboard-visibility账户管理接口、原生Trader页面与已存在总览隐藏过滤接通；原prompt/program绑定、实盘计划、记忆投递、研究历史标记与工件引用等依赖补充，直接引用不重复计数。 |
| F07-S08-01 | F07 | CODE_DONE | 现有研究job、Campaign、经验验证的实际Bot来源持久化与私有反向引用，训练及正式验证job继承来源；当前任务task_links使用来源反查恢复引用，专业任务业务引用与状态可查，源不可用明确标注。原业务页显示实际来源ID。 |
| T12-S08-01 | T12 | CODE_DONE | python_artifacts列真实保存manifest及归档源代码hash，python_artifact复用所有权和原SHA256校验返回最多64KiB文本及截断标记，原完整下载不变。 |

D07/F07/T12父任务按已迁原业务及源码契约收口，140/153 CODE_DONE、6 DOING、5 TODO、2 BLOCKED。M04尚缺原DeletionPlan的完整逻辑关联、跨存储工件与远端记忆清理，不用软删除替代；GBrain历史来源身份仍受G03/G05及G02基线约束。数据库契约为静态原模型/DDL声明，不是运行数据库验证；历史远端记录归G05/H05。未执行测试、构建、部署、业务请求、模型调用、配置变更、数据迁移、物理删除或交易。

## 2026-12-03 · S08剩余任务集中推进

基线 77f456b；原Alpha-X 48e41c6、原X-Brain ee85eb0；额外取回最初Bot基线58dec200c73ba71c04f9e5dc54a067fd7a142385。所有13项剩余父任务已核对，完成H03/H04/F08/F09四项父任务的源码范围；不是全部功能完成。

| 子任务 | 父任务 | 状态 | 实际实现与限制 |
|---|---|---|---|
| G03-S08-01 | G03/G05 | CODE_DONE | 原账户撤销回执在原表内接续，保留历史字段；旧default远端事实仅在原实体/来源/远端ID/本地ID/账户及adaptive_memory_v2内容一致时确认目标，原default forget回执仍需实际确认。未访问旧source。 |
| G04-S08-01 | G02/G04 | CODE_DONE | 使用现有RemoteMcpClient及OAuth的tools/list分页发现，原生共享记忆页明确当前凭据工具清单及完整性，不推断写权限、语义或版本行为，不新增通用记忆服务。 |
| M04-S08-02 | M04 | CODE_DONE | 原退役索引成功发布记录、未确认撤销与生态投递不确定ID纳入删除依赖检查；记录数仅引用证据，不删除任何账户、工件或远端内容。 |
| H05-S08-01 | H02/H05 | CODE_DONE | 原研究幂等键、生态job、审批inbox及agent_run关联outbox的账户范围分页读取，页面显示原ID、原状态、ACK及数据覆盖。无原账户关联的历史不做猜测。 |
| H03-S08-01 | H03/H04 | CODE_DONE | 原生业务直连路径和所有权静态核对，保留原应用发布目录、历史表和独立Classic执行器，不启动旧桥接器，不部署或下线X-Brain。 |
| F08-S08-01 | F08 | CODE_DONE | 67 POST及93 GET显式Bot代理上游均匹配原生Python声明，14量化菜单全部具备渲染分支；原尚未迁业务见状态表。 |
| F09-S08-01 | F09 | CODE_DONE | 初始基线到当前工作树全量Git差异无删除/重命名跟踪文件；原公共路由、聊天/应用/任务/通知/设置等原入口保留，变化以新增量化、头像与通知扩展及必要共享适配为主。未执行回归或构建。 |

当前144/153 CODE_DONE、7 DOING、2 BLOCKED、0 TODO；另外7 EXCLUDED。未完成：M04、G03/G04/G05、H02/H05、F10；阻塞G02、M11。G02须取得部署版本服务端源码或可验证的精确API契约，M11先前工具阻塞未绕过。GBrain安装目录存在但并不是服务端源码；未读取凭据、调用MCP、查询生产库、安装SQL、执行记忆撤销、运行模型、测试、构建、部署或交易。F10最终交付尚未完成。

### 2026-12-03 · S10 统一源码集成

- 基线 main fd4ee6d，交易线 068be2d，记忆线 2ca9bf7，均保留原提交历史，两次常规merge，无文本冲突。
- 本轮父任务关闭 G04/G05/H02/H05（共4项）；G03原撤销与清理子能力虽已实现，但完整清理覆盖仍未确认，保留DOING。M04及F10保留DOING，G02/M11保留BLOCKED。既有153项统计口径不新增重复子项。
- G03/M04：本地清理检查使用 PostgreSQL LIMIT NULL 的原四类完整历史映射及全部清理回执，不再用500/200/100上限作为完整性证据；保留普通历史页原有分页。增加待投递/未确认回执检查及显式coverage_complete、local_history_enumerated、remote_coverage状态；当前未证实远端全量枚举，coverage_complete=false，绝不以短/空recall宣称已清理。M04读取完整历史并消费同一契约，物理删除默认关闭且仍不放行。
- 修复server/routes/quant.ts中numericQuery在初始化前被diagnosticQuery读取的顺序错误。
- 原业务身份、已有配置、用户记录及历史表不重建；未查询生产数据或凭据，不执行实际MCP、模型、交易、删除、测试、构建、部署。
- 本次集成为阶段源码交付；真实运行验收尚未进行。远端全量枚举契约、精确服务端语义接口与原M11限制为实际剩余条件，不以伪造成功关闭台账。

### 2026-12-03 · S11 精确 GBrain 契约核对

- 本地现有运行容器仅执行二进制版本查询：gbrain 0.60.411.0。官方 tag v0.60.411.0 @ 62f924ccf13bb75fdf14dc6cd2767e62aa5ab46a，与现有上游 Git 对象匹配。X-Brain 历史0.60.739 对应tag实际为v0.60.739.0 @ 5c48d7998，并非当前运行版本。
- G02：原生 src/core/facts/single-prepare.ts 的指纹精确去重及向量候选，src/core/persistence/memory-prepare.ts 原生替换/争议事实提案/降级结果，src/core/persistence/journal.ts 的 committed 回执，src/core/ops/admin.ts 的版本契约，以及 src/core/ops/trust.ts 的所有者专属提案限制。Bot展示真实superseded_fact_id、degraded_dedup、contested.proposal_ref，不把提交替换请求当替换成功；写入端明确要求committed。G02源码契约CODE_DONE，不声称所有语义冲突均自动合并。
- G03：src/core/ops/facts.ts 的远程 recall world-only、最多100且折叠副本；src/core/persistence/memory-mutations.ts 的远程forget排除private且高信任事实须所有者。src/core/engine-sql/facts.ts、src/core/schema-migrations/v045-facts-hot-memory-v0-31.ts、src/core/persistence/schema.ts 提供权威原生PG库存依据。新增可选只读库存连接，仅取事实身份与状态元数据（无事实正文），核对默认来源incarnation、非高权限只读角色、完整可见性、未结束原生写入、账户及退役实体、原共享宏观归属。不配置不放行，MCP回退仅诊断。
- 账户清理准备完成后，可从同源、同实体、同ID的已提交原生local_cli forget回执与已撤销事实对账已存在本地围栏；未证实原来源、过期、缺失或 superseded 均不冒充删除确认。其他账户引用的宏观事实不由账户清理隐式撤销。G03/M04保留DOING：独立只读连接及真实来源绑定未配置；私有事实原生所有者撤销与旧未证实来源对账待验收。不增加私有事实远程访问权限，不从Bot调用特权CLI。
- 总台账149/153 CODE_DONE、3 DOING、1 BLOCKED、7 EXCLUDED。未执行MCP、生产数据库查询或写入、权限调整、原生撤销、部署、构建、测试、模型调用及交易。仅版本查询、上游Git对象阅读与源码静态核对。

### 2026-12-03 · S12 GBrain 原生库存与所有者审查交接

- 基线 main f1ec982。核对 systemd API/Worker 已使用同一 quant.env，无需重复增加进程或配置加载层。
- G03：原生只读库存权限检查扩展到 facts/sources/persistence_requests 三表及列级写权限；仍存在的退役来源使用独立 incarnation 绑定。已有远端 ID 但来源未知时不宣称覆盖完整。对原记录已匹配的私有事实提供同源/同实体/同ID的所有者审查清单；其他账户仍引用的共享宏观记录不进入清单，原生回执对账亦不将其误认成该账户独立事实。无正文、无远程特权操作。
- M04：沿用同一 G03 库存，Trader 显示完整性、原生库存与待审查身份；权威库存统计与有限 recall 返回值分开标识。物理删除默认关闭。跨数据库库存仅为时点观察，真实停用旧发布者与隔离验收仍是必要条件。
- 部署交接：README S12 列出精确字段级只读权限、三项环境变量、隔离验收和原生所有者审查条件；仅增加退役来源 incarnation 配置，无新增服务。未对生产配置、权限、记忆或账户执行操作。
- 总台账仍为149/153 CODE_DONE、3 DOING、1 BLOCKED、7 EXCLUDED。G03/M04不提前关闭；G02源码状态不变；F10待最终交付。M11原阻塞保留。

### S13 服务器验收及个人环境纠偏

- 修复9处前后端TypeScript类型错误，完整typecheck和4GB Node堆配置下生产构建通过；memory-routes与professional-task共13项测试通过。Python加载101个路由；原始ORM 116张表与快照2张表的阶段隔离测试通过，原生库存、撤销回执、空测试账户删除及持久清理回执通过。Bot独立进程可提供API与构建网页。未验证生产历史完整覆盖、真实GBrain清理及完整Bot代理链；后者工具拦截未执行。
- 用户明确要求个人环境直接复用原数据库。已删除本轮创建的omb-s13-pg、omb-s13-ch、omb-s13-quant及其匿名数据卷和omb-s13-acceptance网络；原服务正常。
- 已在现有Alpha-X PostgreSQL中以唯一标记写入停用测试用户，事务内查询成功，回滚后独立连接确认残留0条；未改变原有业务记录。数据库序列可能正常递增。
- 后续测试不创建重复PG、Redis、ClickHouse或GBrain容器/数据库；优先原库事务回滚，需跨进程的测试仅记录本轮明确生成的ID，结束后精确清理并核实残留。不得清空表、批量删除历史数据或把实盘交易当测试手段。

### S13 个人量化只读审批体验修复

- 实际审批日志证实 Antigravity 使用 `Run mcp_agents_*` 标题，原 ACP 只识别双下划线命名，导致量化查询被识别成 `other` 并逐次询问。
- 仅规范化 Antigravity 原生结构化许可请求中的明确已知量化工具名；保留命令、显式审批、访客、外部任务、账户归属及现有角色权限检查。
- 新增个人部署显式配置 `QUANT_READ_AUTO_APPROVE=true`：专业角色与大总管的行情、因子、新闻信号、工具结果只读查询自动放行；无工作台写权限的分析/决策/新闻/审批角色可直接查询工作台。研究、复盘及大总管的混合工作台保持原审批，不把混合工具整体标记只读。未修改全局审批模式及原生交易开关。
- 完整类型检查通过，相关测试 77/77 通过，服务端打包通过；实际 Antigravity 下一轮会话待复验。

### 交易中心正式 UI V2 与个人使用设计准则

- 保留 OpenMausBot 原导航、左栏及主题，交易中心改用真实 React 二级菜单：资产总览、账户总览、权益明细、持仓、交易所挂单、订单历史、账本成交、交易所成交、决策记录、数据时间线。每次仅挂载当前业务子页；表格内部滚动、固定表头，支持键盘切换。账户选择及刷新、原权益/持仓/委托/成交/时间线接口保持不变。
- 资产总览按来源独立展示最新权益、可用余额、保证金和账本现金，不混算交易所余额与本地账本；真实历史点渲染权益曲线，明确当前观测与已保存快照，空数据不补造。
- 量化正常业务界面用正式业务术语显示引擎、执行方式、策略验证与模拟交易状态；SHADOW 表示模拟交易而非实盘授权，不能通过文案修改隐式更改执行方式。保留诊断和显式证据中的原始错误码/数据用于排查。手动委托未开放时使用正常业务说明，不展示迁移阶段术语。
- 验证：完整 TypeScript 类型检查、生产构建通过；Chromium 使用两份模拟账户验证 10 个菜单各只有一个可见子页、30 条权益记录及表格滚动/固定表头、交易所来源与账户切换、键盘导航、1280/1600 宽度和无页面异常。没有新增测试中间件、没有修改数据库或执行交易。其余页面沿用现有业务布局，后续长页面同样采用独立子菜单，当前批次仅重构交易中心布局。

### 交易中心视觉重构 V3

- 用户反馈 V2 仅拆分内容，仍呈现默认灰卡、蓝色图表与过小数字。重新读取 Oohaitao/openui 的 docs/app/(home)/dashboards/story/Dashboard.module.css，直接采用 Midnight 的 #111317 / #8050e8、透明指标单元、彩色图标、横贯细线网格、注释节点及 Studio 浅色对应值。独立 portfolio.css 仅作用于交易中心，原 Bot 外壳、业务接口和权限不改。
- 交易中心标题、按钮、二级菜单、权益图表及资产来源切换视觉统一；核心金额显示两位小数，完整原始值保留在提示及权益明细。权益变化只基于实际历史首尾观测，标注日期范围，不称为收益率。没有可用观测则不显示变化。
- TypeScript 类型检查、生产构建、Chromium 深浅主题实际计算样式及截图检查通过；10 个二级菜单、独立滚动、来源/账户切换及键盘交互回归通过。测试数据仅为前端模拟响应，无中间件新增或生产数据变更。其余量化页面视觉布局未在本批重构。

### 交易中心单行导航修正

- 用户明确指出量化主导航与交易中心横向子菜单重复占据两行。将十个交易中心子页移入原主导航「交易中心」下拉入口，删除内容区整排二级菜单。保留原其他主导航及 OpenUI V3 视觉样式，切换只显示目标子页。
- 子页以 hash section 参数支持直达及浏览器返回；切换保留当前账户。下拉支持点击外部关闭、Escape、方向键和当前项标记。
- 完整类型检查、生产构建和 Chromium 实际菜单测试通过：仅一个主导航、十个下拉子页、账户保留、直接链接、返回及键盘操作；未更改数据接口、权限、数据库或交易配置。

### 2026-12-04 · GBrain 长文档/长查询源码适配

- 对照 `/app/gbrain/source-code@bcada242`（0.60.802.0）统一通用共享记忆、quant_memory Agent 工具、量化研究/决策召回、复盘候选与新闻事实回执。完整 query、window ±1、8192 Token 原生预算、Markdown cursor 分页、新增完整文档写入及原生提交回执。移除原共享输入及正文的旧字符截断和研究/复盘存储字段截断。
- 原私有事实、历史来源映射、证据与撤销生命周期继续保留。新版长文档检索不等价于长事实索引；量化私有报告不自动变更为共享文档。账目清点及撤销不引入召回预算。
- 详见 [共享记忆契约](integration/SHARED_MEMORY.md)。本轮只提交源码，不变更现有服务配置与历史数据；真实 GBrain 版本/权限/索引兼容验收仍待执行，不改变既有 G03/M04 台账状态。

- 连接恢复后的收口：完整类型检查通过，TypeScript 116 项与 Python 3 项回归全部通过；运行中的 GBrain 原生只读接口已验证 window/±1/8192、原生 cursor 连续分页和超长请求接收。当前未启用量化 GBrain 连接凭据，且运行版本与最新源码不同；不得宣称真实授权写入或多向量推理已完成验收。

### 新版 GBrain 原生授权与共享记忆 Agent 工具

- 已核实运行版本 0.60.802.0，独立共享/量化客户端通过真实 OAuth MCP 读调用；合成 14,332 Token 文档完整写入、32/32 向量、3 页连续读取、检索命中及精确清理通过。
- 通用 gbrain_memory 已加入现有 Agent 记忆开关、工具目录与活动 owner turn 路由；量化 Bot 共享文档只读，私有业务证据仍由 quant_memory 管理。凭据文件由服务端加载，禁止自动转发给工具进程；现有 PostgreSQL 连接可显式 @primary 复用作记忆写入。
- TypeScript 135 项及 Python 3 项测试通过，完整类型检查通过。未改变 GBrain 的隐私策略、交易执行配置或已有账户级权限。长篇私有报告的原生文档索引及真实模型调用验收仍需继续收口。

- 正式发布 e447d4e 后，原生 memory_worker 启动验收发现历史复盘恢复 SQL 的字面后缀被 SQLAlchemy 当作绑定参数，已改为两个字面量连接；原主连接的事务默认只读，@primary 明确启用时仅记忆写入引擎使用 postgresql_readonly=False，不改变原 read_engine 或角色授权。实际 PostgreSQL 为主库且两张记忆表各 SELECT/INSERT/UPDATE 权限均存在。真实 recover_reflection_memory、recover_outcome_memory、deliver_pending_memory 执行成功（均无待处理）。Bot、量化 API、原生 memory_worker 已运行，共享记忆 HTTP 能力及检索返回成功。私有长文档索引和所有模型逐一调用仍需验收。
