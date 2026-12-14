# Alpha-X 原生量化引擎

`backend/quant_api.py` 是私有行情和因子入口，由独立的 Python 3.12+ 进程承载。依赖清单位于 `backend/pyproject.toml`，ASGI 应用为 `quant_api:app`，模块目录为 `backend/`。Bot 从现有服务端请求认证进入量化路由。接口调用由 Node 完成，浏览器不会收到引擎凭据。

## 行情数据与访问

- Bot 工作区所有者或管理员可以从工具栏或工具菜单进入「量化交易」。市场工作页路径为 `#quant/market`，链接可以包含行情来源、标的和 K 线周期。
- 行情目录根据 `system_configs.primary_market_source` 读取现有默认来源。切换筛选仅影响查询。标的来自指定来源已保存的 ClickHouse K 线。
- 查询使用 Alpha-X `market_klines_1m`、`market_flow_1m` 与 `market_asset_metrics`。1 分钟历史聚合遵循源系统 UTC 分桶、闭合和完整性规则。数据缺口会断开指标曲线。时间戳为 Unix 秒，页面按使用者设备时区显示。数据截止和时效取自底层观测。
- 引擎服务、PostgreSQL 和 ClickHouse 配置示例位于 [`quant.env.example`](quant.env.example)。为查询进程配置可读取 `system_configs` 及对应 ClickHouse 表的数据库角色。服务地址填写 origin，Bot 与 Python 使用同一个独立服务 token，凭据由服务环境注入。跨主机访问应由 HTTPS 保持链路加密。
- 账户目录和已保存证据使用 `QUANT_ENGINE_ACCOUNT_BINDINGS`，在 Bot 服务端提供 JSON 对象。键为 `local`（所有者信任的本机连接）或 Bot 已认证会话的规范小写邮箱，值为现有 Alpha-X `users.id`。账户 ID 仍须通过现有 `accounts.user_id`、删除状态与用户启用状态检查。启用账户读取时，Python 的只读角色还需要访问 `users`、`accounts` 和存放证据的 ClickHouse 表。
- 私有引擎没有公开文档或前端根路由。`/health` 只确认认证后的 HTTP 入口可用。行情读取与存储状态通过具体查询返回。
- 获准的 Chief 和 Professional Task 绑定机器人可通过原生工具 `quant_market_read` 查询行情目录、已闭合 K 线和 15 分钟市场状态。工具请求受本轮能力令牌与会话范围控制。K 线数据返回来源、市场环境、截止时间、存储时效，市场状态还返回观测桶和输入。
- 行情页的实时价格来自两家主网交易所最近 30 秒内的实际成交。订单簿展示最新有效价差和观测距今时间。两个数据项从各来源自己的 Redis 键读取，过期后显示缺失。账户快照回放使用保存的时间界限。
- 15 分钟状态使用闭合数据。当前读数使用现有 `market_regime_configs` 中的默认记录并返回配置来源及 ID。查询较早时点时，使用可追溯的源码默认阈值并标记来源。
- 原生行情工具的 `context` 按 Alpha-X 公共分析周期返回闭合 K 线、实际分钟覆盖、主动买卖量和各 K 线边界可得的未平仓量。缺失数据保留为空。传入历史截止时点时只读取该时点以前的已保存观测。
- 原生工具 `quant_factor_read` 复用相同角色和会话范围，支持定义与版本、观测、新闻发布、有效性、账户冻结快照和闭合行情表达式预览。新闻及账户快照还需要当前会话中已认证的人员身份和数据账户绑定。
- 「设置 → 概览 → 项目监控」从私有量化引擎和 GBrain 健康接口读取服务状态。PostgreSQL 与 ClickHouse 使用 `SELECT 1`，Redis 使用 `PING`。量化 API、存储和采集 Worker 的状态独立呈现。缺少近期 Redis 心跳时，Worker 状态显示未知。
- 「量化交易 → 因子中心」读取现有内置注册表、`custom_factors` 及已绑定用户的 `news_factor_definitions`。市场因子观测与有效性分别读取 `factor_values` 和 `factor_effectiveness`，显示原观测、历史重放值及可得时间。自定义表达式支持使用闭合行情预览、保存手动定义与查看函数目录。预览行使用相同闭合段和各点自己的可得前缀，供诊断表达式。
- 内置因子和启用的自定义因子可按选定来源、标的、周期、窗口重建。计算读取 ClickHouse 闭合证据，K 线缺口断开窗口。`RANK` 与 `ZSCORE` 保留原全输入序列定义；历史物化在各闭合时点按完整前缀取最后值（含嵌套表达式），有效性使用已物化或当时实际可得的原观测。缺失历史不以事后分布补齐。长序列逐前缀计算成本较高，尚未进行运行性能验收。`QUANT_FACTOR_WRITE_DATABASE_URL` 指向同一 PostgreSQL 数据库，角色需要 `factor_values` 的读取和受限写入权限。回执区分计算点数和实际变化行数，冲突时保留既有原实时值及首次落库时间。
- `backend/factor_worker.py` 读取已保存的主行情源、观察列表和启用的自定义表达式，每分钟检查 `3m`、`15m`、`1h`、`4h` 的闭合周期，在启动时及 UTC 01:00 刷新有效性。启用现有 `ADAPTIVE_ENGINE_ENABLED` 时同时检查 `1d`。该 Worker 独立运行，切换时由同一数据源的一个部署负责写入。
- 因子中心的已保存快照需要账户绑定。快照查询读取 `adaptive_factor_snapshots`，并按账户归属、行情来源、标的、周期与可得时点过滤。
- 冻结写入使用同一账户归属检查。请求包含匹配周期、闭合时间、因子及各自周期和请求 UUID。重试相同输入返回同一快照。证据保留因子值 ID、定义哈希、可得时间和数据缺失原因。新闻因子按匹配决策时间选择当前账户当时可用的摘要和因子版本。
- 表达式维护需要 `custom_factors` 的查询、插入、更新及删除权限，并查询策略依赖和历史记录。删除未被策略使用的自定义定义时一并清理对应的观测及有效性，因此需要两张表的删除权限。已有历史的定义可用新名称建立后续表达式。冻结需要 `adaptive_factor_snapshots` 的查询和插入权限、账户归属表的查询权限，以及读取 `macro_digest_versions`、`news_factor_definitions`、`news_factor_snapshots` 的只读权限。
- 研究角色的原生 `quant_workbench` 还可调用 `factor_materialize` 和 `factor_recompute`，直接复用历史物化及有效性计算业务接口；沿用当前会话的研究角色权限、数据账户绑定和引擎配置。
- 因子中心可手动重算选中标的和因素，数据库写入角色需要 `factor_effectiveness` 的插入和更新权限。计算保持日步长、30 日或日线 180 日统计窗与前瞻周期，沿用旧表 `lookback_days` 字段存放 K 线根数。统计历史用于观察诊断。当前账户冻结契约仍只使用有时点证明的因子证据。SHADOW/LIVE 推理前冻结候选池实际因子输入；信号预留复用同一证据 ID。原表的有效性统计为可变统计，未提供历史版本证据时不冒充历史冻结。选配 Top 因子仅供当前事实观察，并保留其在实际专业任务输入中。
- 「数据中心」按日查看两种主网来源的覆盖、时效和原回填记录，也可查看采集心跳、当前回填和交易所订阅。配置维护使用原有主源、观察列表和保留期字段。历史回填使用当前主源和观察列表，返回原任务表 ID。独立 `backend/market_worker.py` 执行任务。
- 近期采集与确认后的超期清理使用同一任务表及 Worker 回执。近期采集补取闭合的最近 5 分钟。清理按提交时的来源和留存截止时间处理 `market_klines_1m` 与 `market_flow_1m`，分表记录进度。只有启用清理的采集进程需要这两张表的 ClickHouse `ALTER DELETE` 权限。
- Binance 与 Hyperliquid 的逐笔资金流按 Alpha-X 已有 15 秒窗口写入 `market_trades_aggregated`。各来源按最近 24 小时已有聚合初始化大单阈值，并由实时逐笔成交调整。已存在的窗口保留原记录，断线期间的不完整窗口留作缺口。行情页按所选时点统计前 15 分钟，分别展示买卖金额、笔数及观测区间数。Hyperliquid 的分钟主动买卖、L2 样本和资产观测同时写入现有 ClickHouse 表。
- 采集进程从各交易所公共主网端点收取分钟 K 线。Binance 从权威历史压缩包验证校验和与完整 UTC 分钟格，保留已有记录和回填审计证据。Hyperliquid 的请求窗口受上游历史记录限制，未获取的分钟以真实缺口报告。普通故障写入任务状态，重启后恢复带 Bot 证据前缀的已接收任务。
- 启用采集时，`QUANT_COLLECTION_WRITE_DATABASE_URL` 指向同一 PostgreSQL。数据库角色需要查询与维护 `system_configs`，查询和更新原回填表，查询和写入 `market_trades_aggregated`，并使用相应序列。仅查询大单的角色需要 `market_trades_aggregated` 的读取权限。采集 Worker 的 ClickHouse 角色需要四张采集表的读写权限。使用 `REDIS_URL` 记录心跳和缓存最近观测，使用 `BINANCE_ARCHIVE_EVIDENCE_DIR` 指定 Binance 校验证据目录。切换部署时由同一数据源的一个项目负责写入。

## 策略实验室

- 原生 Python 实验室复用历史实验、研究任务和工件清单，支持账户内过滤、分页、源码和日志证据预览。源码优先读取原实验工件，缺失时按旧数据库归档哈希校验；日志按原工件清单校验。配置 `RESEARCH_ARTIFACT_ROOT` 指向已有工件目录。当前已迁移历史、读取及经原清单哈希核对的实验工件下载（不含大体积冻结数据），不开放 Python 执行、诊断重算、工件删除。
- 「策略实验室」提供内置模板目录、当前用户的策略版本和定义浏览。可用 Alpha-X 的策略定义 JSON 创建草稿，或基于已有版本另存。新版本使用原有不可变摘要及递增版本号。相同请求 ID 和定义重试时返回原版本。
- 私有引擎的 `QUANT_STRATEGY_WRITE_DATABASE_URL` 指向现有 PostgreSQL，授权读取并写入 `adaptive_strategy_templates` 与 `adaptive_strategy_versions`，读取 `adaptive_strategy_deletions` 及 `users`。查询角色需要读取版本表、用户和因子目录。Bot 复用人员身份绑定。
- 初始化和研究历史按所选账户读取原任务、批次、步骤、实验和候选。研究窗口预览接收 Alpha-X 研究请求 JSON，返回 UTC 闭合范围及缺口。原生提交支持配置窗口回放、模板和 AI DSL 研究，`backend/research_worker.py` 领取任务并写回结果。策略初始化依次处理每个标的，以当前版本及其通过训练门槛的评估为计数依据。
- 同一数据库的研究任务表只能由一个部署调度。旧 Alpha-X 通过 `ADAPTIVE_RESEARCH_ENABLED` 控制内嵌研究扫描及提交，扫描器会读取所有 `REQUESTED` 研究行。切换时须先关闭原研究调度和写入入口，结清旧执行中的任务，再为私有 API 和研究 Worker 配置 `QUANT_RESEARCH_DISPATCH_OWNER=openmausbot`。该值声明已完成切换，无法远程检查旧进程状态。历史查询无需此配置。
- 研究历史中的调度编辑复用原账户预设与 `adaptive_research_schedules`。支持保存间隔、课题数、启停，按计划 revision 拒绝旧版本写入；暂停不取消现有研究任务，修改预设或调度参数时清理尚未领取的旧课题队列。调度写入同样要求研究调度归属交接。
- 研究写入连接沿用上述策略连接，另需原初始化、初始化批次、批次关联、研究任务、研究步骤和评估表的所需读写权限，以及研究配置、账户和因子目录的查询权限。配置窗口回放记录 `out_of_sample=false`。研究候选保持 `DRAFT`。
- 正式验证以草稿及其当前评估 ID 为并发校验条件，通过既有训练门槛后写入 `SHADOW_VALIDATED`。策略审批另外核对评估、策略哈希、风险与成本，获批后在同一事务内更新正式席位及影子观察资格。研究 Worker 接收原表中已启用的定时计划。
- 匹配预览读取正式席位、闭合因子和账户配置。发布需要配置 `QUANT_MATCHING_DISPATCH_OWNER=openmausbot`，复用原 Redis 账户锁，并限制在影子账户。切换前需明确原匹配器的账户归属。发布会写入原匹配、快照、激活和版本历史表。
- 独立 `backend/matching_worker.py` 每 15 秒读取自动匹配开启的影子账户和标的，复用原生匹配发布、闭合周期、Redis 账户锁及数据库已有周期证据。启动前需完成旧匹配器归属交接。项目监控显示其独立 Redis 心跳。不会执行影子成交或实盘订单。
- `QUANT_PROFESSIONAL_BINDINGS` 由私有引擎环境注入，值为以现有稳定角色 ID 为键的 JSON，例如 `{"research":{"url":"http://127.0.0.1:7655/hooks/api/bots/research-bot/professional-tasks","token":"<secret>"}}`。URL 中的机器人标识和密钥来自该机器人已有的 Professional Task 配置。密钥保存在服务的凭据配置中。非本机地址使用 HTTPS。

- 原生 CLI 研究任务部署：Node 主服务与研究 Worker 必须使用同一个已有 `QUANT_ENGINE_TOKEN`、同一个 `RESEARCH_ARTIFACT_ROOT`（绝对路径）。保留原有 Bot API key；`QUANT_PROFESSIONAL_BINDINGS` 的根级 `research` 对应加密，`US_EQUITY.research` 对应美股。完整 CLI 研究使用直连的本机 HTTP hooks 地址，不通过对外代理；无需为研究机器人打开通用 actsAsOwner。先在设置 → AI → CLI 能力配置保存实际登录账户的普通、中等、复杂档位，检查两 CLI 可用性、目录及实际工作区权限，再执行隔离研究验收。不要把现有凭据复制到源码、模型提示或日志。

## 宏观情报与信号中心

- `backend/news_worker.py` 从已有 `system_configs` 的新闻源配置采集 RSS、CryptoPanic 和 Finnhub，写入 PostgreSQL `news_articles` 并镜像到 ClickHouse `market_news`。原生宏观页面同时呈现新闻筛选、摘要引用、定时任务回执、新闻因子及闭合 UTC 小时的主动成交和大单统计。
- 迁移期间若原有采集器仍负责新闻入库，将原生新闻 Worker 的 `QUANT_NEWS_COLLECTION_OWNER` 设置为 `external`；原生 Worker 仅处理摘要调度、发布及记忆出箱。不要同时启动两套生态任务扫描器。
- 宏观写入使用 `QUANT_NEWS_WRITE_DATABASE_URL` 连接同一 PostgreSQL。角色需要读取账户、用户及配置，读写新闻、宏观计划、任务、摘要、新闻因子和生态出箱，以及使用新闻序列。查询进程还需要读取 `market_trades_aggregated` 和 ClickHouse `market_flow_1m`。新闻来源 API 凭据留在已有配置中。
- 同一数据库只由一个生态 Worker 处理 `ecosystem_agent_jobs`。旧 Alpha-X Worker 会处理该表中的待执行任务。旧 Worker 交出调度归属并结清执行中的任务后，为私有 API 和新闻 Worker 设置 `QUANT_ECOSYSTEM_DISPATCH_OWNER=openmausbot`。新闻分类按启用的宏观调度账户通过新闻角色普通模型执行，宏观任务由该角色复杂模型执行。启用 GBrain 写入范围后，新闻 Worker 按出箱回执提交宏观事实。
- `backend/signal_worker.py` 读取各交易所的观察列表与信号配置，以闭合行情计算状态并写入原 `signal_trigger_logs` 表。钱包池使用 Hyper Insight 的订阅事件和同一审计表。钱包连接由 Worker 环境中的 `QUANT_WALLET_TRACKING_ENABLED` 和 `QUANT_WALLET_TRACKING_TOKEN` 控制，页面只读取状态。切换到原生信号 Worker 前，将对应行情和钱包事件的写入交给单一部署。
- 信号配置和审计写入使用 `QUANT_SIGNAL_WRITE_DATABASE_URL`。角色需要读写信号定义、信号池及状态相关的 `system_configs`，写入触发记录并使用相应序列。删除前从旧的交易员、策略与程序绑定表检查引用。历史回放按已保存的闭合观测执行，当前交易员周期对信号触发记录的消费仍待接入。新闻和信号 Worker 通过 `REDIS_URL` 提供独立的监控心跳。

## 迁移来源

源码来自 Alpha-X `48e41c6` 的 `api/market_data_routes.py`、`services/canonical_market/`、`services/technical_indicators.py` 和 ClickHouse 连接与表定义。`backend/database/clickhouse_schema.sql` 记录现有 schema，供后续单独审查。行情 API 入口没有数据库初始化、采集器或交易 Worker 启动钩子。

阶段状态及后续业务范围见 [量化迁移进度](../../docs/QUANT_MIGRATION_PROGRESS.md)。

- Python 研究冻结数据源代码：`research_dataset.py` 从原 ClickHouse 分钟行情及 PostgreSQL 因子记录生成账户范围的冻结数据，复用原 `alpha_research_dataset_v2` 工件格式与哈希重读协议。冻结模块尚未绑定完整 AI_PYTHON 调度，原运行入口仍保持禁用。
- Python 实验执行源码已复用原 AST 约束、子进程时限、资源额度、哈希回执、单槽锁与实验表。新适配要求独立非 root UID/GID，不允许模型生成的代码以 Bot/API 身份运行；该执行模式不构成强恶意代码隔离。实验记录只作为研究证据。完整 AI_PYTHON 任务调度仍未接通，本轮不执行。

### Native shadow cycle (source migration)

The separate shadow_cycle_worker.py and shadow_risk_worker.py are opt-in source entrypoints. Their dispatch owner flags must remain unset until exclusive ownership is confirmed and migration validation is authorized. The cycle requires an explicit positive QUANT_SHADOW_CYCLE_TOKEN_BUDGET. Risk evidence has a native-only Redis scope and configuration revision; it is not live order authorization. Account-specific market profile projection, role memory recall, live execution and admission/revalidation remain incomplete. Do not deploy or start these workers during source-only migration.

### Native live receipt observation (source migration)

The opt-in live_reconciliation_worker.py reads authenticated order and fill evidence using the existing capital binding and wallet. It saves native_reconciliation and native_fill_ledger in the original journal payload, without replacing original execution state, position ownership, protection proof, or mandate. A successful receipt observation is not execution permission, and funding coverage is not inferred from trade receipts. QUANT_LIVE_RECONCILIATION_OWNER must remain empty until the existing writer handoff and runtime validation are authorized. No exchange order writer or protection recovery is enabled by this worker.

### Independent live risk observation (source migration)

The optional live_risk_observation_worker.py reads authenticated account balance, positions, protections and existing capital/risk records. It produces a distinct native observation, never the original execution-ready heartbeat. Observations are invalidated by changed account/journal/capital context or expiry. Leave QUANT_LIVE_RISK_OBSERVATION_OWNER unset during source migration. It does not create capital baselines, change mandates, send or recover orders, or grant execution permission.

### Native LIVE execution integration (source migration only)

The existing cycle worker has an opt-in LIVE lane, using the native execution gate, durable entry signal/journal transaction, and the two venue adapters. Existing receipt reconciliation consumes native protection-management records, performs owned protection recovery and holding-expiry actions, and retains unresolved history and incomplete cost coverage. The existing risk lane manages native capital state. All LIVE execution and owner settings remain disabled/unset in quant.env.example. Historical execution families, venue-triggered protection fill lineage, long receipt windows, account-specific model/market context and runtime acceptance are not complete. Do not deploy or start these workers during source-only migration.

- S05：行情页支持闭合大单分时及按发布时间、入库时间过滤的新闻；历史标签使用当前保存分类，非历史分类版本证明。因子中心提供跨前瞻周期评分、计算心跳、原观测和重建记录数。原清算读取复用现有 `market_liquidation_snapshot`，缺失时返回不可用，不新增清算采集。

- S05 收口：行情情报提供四小时多标的资金流与原三秒 SSE（快照/变更/心跳），由 Bot 既有鉴权和 Relay 转发，历史查询使用截止点。因子中心全因子表复用原观测及统计，批量计算由现有 factor_worker 消费 Redis 单批请求，记录真实计算阶段及结果；需要 Redis 和同库因子写入角色。任务请求及进度保留24小时，单一Worker负责执行，未承诺跨进程恢复精确进度；重跑沿用既有幂等物化。研究模型上下文使用原训练冻结工件和已发布宏观摘要，账户执行周期与训练时点一致。

- S06：原信号七日统计及闭合行情事件回放、Classic决策归因读取、原闭合episode结构化复盘消费者已接。Classic消费者仅在原队列所有权释放后显式配置 `QUANT_CLASSIC_REFLECTION_OWNER=openmausbot`，沿用原 `GBRAIN_ENABLED` 与角色权限。Classic执行器及闭合证据生产仍属Alpha-X；AI归因生成、离线反事实评价和跨事务记忆恢复仍待迁入。

- S06 第二批：信号草稿/归因诊断使用原 ecosystem_agent_jobs 和既有 research_worker，通过统一 research/reflection 专业模型绑定；需原生态队列所有权及策略库/信号库权限。历史AI会话只读保留，新的报告支持沿已有完成报告续问。信号草稿显式保存为停用，不自动绑定账户。Classic反事实评价可使用 QUANT_OFFLINE_EXPERIENCE_EVALUATION_ENABLED（默认false），依据原冻结政策及决策身份；SHADOW 24h成熟只记录真实闭合行情市场变化。记忆Worker恢复已完成但未暂存的Classic经验。仍需运行验收及原动态工具、冻结规则/OOS、反事实成熟完整性迁移。

- S06 第三批：AI信号/归因任务支持原工具的多轮结构化证据读取并保存回执；原复合信号及MACD事件仍由Classic现有执行者消费。冻结规则验证沿用原Hyperliquid主网决策快照、SystemConfig任务、30日训练及前向30日OOS、原样本阈值及成本建模，提供页面和reflection原生冻结/评价工具。SHADOW成熟支持4h/24h/72h/7d及24h决策反事实市场观察。已验证经验远端发布适配尚未接通，不允许把本地支持结果冒充已发布经验。原Binance历史手续费没有原数据源；原周期建议按需读取。

- S06收尾/S07第一批：已验证Classic规则通过原experience_validation任务和remember_pattern持久化回执发布，沿用memory_worker与GBrain default；memory writer需具备原system_configs及pending_memory_receipts事务权限。原Classic记忆消费者所有权释放后使用QUANT_CLASSIC_REFLECTION_OWNER=openmausbot及原GBRAIN_ENABLED/角色权限；回执入队不代表远端成功。统一诊断增加原Agent、交易、记忆、匹配及Classic执行持久记录、过滤统计分页；数据流时间线补充真实关联回执；项目监控分列SHADOW/LIVE现有周期心跳。撤销/历史索引、原进程内存日志和完整快照详情尚待迁移。

- S07第二批：原账户私有FACTOR_DRIVEN记忆撤销先停止本地检索，再经原adaptive_forget回执处理已确认default的远端记录；旧索引历史只读、未确认来源不猜测远端ID。memory writer还需原adaptive_engine_events写入权限。数据流支持原保存快照、真实业务输入/输出及模型回执钻取，原日志工作台增加八类记录详情、Redis最近500条非阻塞当前日志模板及账户诊断SSE。运行配置仅展示部署环境的配置存在性和原功能/所有权，不修改连接环境。原退役来源远端映射、服务连接编辑和完整账户实时事件仍待迁移。

- S07第三批：原生交易总览、只读手动交易页与账户总览通过既有Bot/Relay SSE读取账户快照，10秒采样、初始/变化/心跳、断线原API轮询。该方式读取现有余额、仓位和成交数据，不是交易所逐笔推送。运行设置显示三个存储的版本与已使用空间及Worker实际心跳；采集、研究、因子、新闻、信号、记忆进程收到SIGTERM/SIGINT后在循环边界停止。连接编辑及其余生命周期待迁移。

## S07第四批：账户实时差量、连接设置和独立服务生命周期

- 原生账户 SSE 首帧发送完整快照，此后仅发送发生变化的字段；资产曲线、订单、成交、仓位、账户状态继续使用同一真实读取契约。行情页标的仓位新增独立的账户/来源/标的 SSE，沿用断线轮询。不是逐笔交易所 WebSocket、Redis Pub/Sub 事件或已验证的低延迟推送。
- 设置连接编辑支持 PostgreSQL、ClickHouse、Redis 与 GBrain OAuth/MCP；沿用原工作区配置结构。部署环境仍为运行权威。仅在显式设置 `QUANT_SETTINGS_ENV_FILE` 为既有可写绝对路径时允许保存，原文件的其他键保留，使用同目录临时文件原子替换（新文件权限0600）；不支持仅挂载文件 inode，部署须挂载目录且服务用户能读取。不得自动加载或重启运行进程。保存不改独立 writer DSN、实盘开关或账户授权；变更读取数据库时，应先核对所有 writer 指向同一业务数据库。连接检查针对保存值或未保存草稿，使用临时连接及只读查询；GBrain仅 OAuth、MCP initialize 与 tools/list。检查不改变持久化配置。
- 全部11个独立 Worker 支持SIGTERM/SIGINT在现有循环边界停止，独立风险线程在账户退出时收回并在进程退出时等待当前检查结束。停止服务不意味着取消交易所现有挂单或结束仓位，监控心跳按原TTL过期。不得在实盘期间随意停止独立风控服务。
- `deploy/systemd/` 为未安装的原生服务模板：API 与 Worker 独立运行，统一 target 管理生命周期，Worker 实例由部署者显式选择并启用，模板不会自动启动任何 Worker。路径示例为 /opt/openmausbot 与 /etc/openmausbot/quant.env，实际部署调整；统一使用 dotenv 读取同一配置文件，需设置 QUANT_SETTINGS_ENV_FILE 为该文件的绝对路径（仅 API 编辑使用）。Worker 名称为 market/research/factor/news/signal/memory/matching/shadow_cycle/shadow_risk/live_reconciliation/live_risk_observation。沿用原归属、开关与配置前置条件；先交接旧生产者再部署原生写入者。systemd 超过300秒的停止超时可能终止未结束业务，不能视为任意任务安全中断保证。未安装、未启用、未运行这些模板。

## S07第五批：源数据通知、兼容性与主机监控

- 可选 `deploy/sql/portfolio_notifications.sql` 在原应用库及独立快照库的实际 schema 安装 PostgreSQL AFTER 行触发器，事务提交后通知账户ID；原生SSE监听仅用专用连接、按已授权账户或总览已有账户过滤并重新读取原快照，仍保留10秒采样（无订阅或断线亦可读取）。通知不是成交记录本身，也不是交易所逐笔订阅。未安装SQL、未启用QUANT_PORTFOLIO_NOTIFY_ENABLED。部署时先审查表、触发器权限、连接数量和额外负载；无需新中间件。外部行情、未持久化交易所变化仍由原10秒采样读取。
- 设置支持原GBRAIN_ENABLED、原生ADAPTIVE_MEMORY_ENABLED及GBRAIN_TIMEOUT_SECONDS，仍以保存配置与运行环境分离为准；旧AGENT_BRAIN_V2_ENABLED、MARKET_DATA_CLICKHOUSE_ENABLED没有独立原生消费路径（原生专业任务与ClickHouse固定接入），不生成无效开关。执行所有权、LIVE许可不由此编辑。GBrain超时默认保留现有20秒，配置范围1–300秒；Bot代理35秒超时仍独立存在。
- `GET /api/quant/settings/compatibility` 按原模型表、独立快照库及原ClickHouse schema检查核心字段存在性，仅元数据读取、不修复或初始化数据库；配置编辑显示七个写入DSN与主库配置位置的比较，不输出DSN或凭据，不将DNS别名差异视作物理数据库不同的证明。原数据、账户、策略、记忆ID不重建。当前尚无完整数据库字段类型、迁移差异和历史一致性运行证据；D07保留未完成。
- 项目监控保留Bot本地CPU、内存和磁盘，增加显式 `PROJECT_MONITOR_DOCKER=true` 后的Docker只读容器数、运行/非运行/健康异常数；Linux从/proc/net/dev获取当前网络命名空间累计收发字节，不伪装主机全量流量或实时速率。Docker权限不足显示不可用，未配置显示未配置；不增加socket挂载，不管理容器。远端机器资源未采集。

## S08第一批：源数据库契约与原生任务/产物

- 数据沿用 Alpha-X `48e41c6`：主库原账户、订单、成交、角色、研究、审批、策略与记忆记录；独立快照库 Hyperliquid 资产/成交；原 ClickHouse 12 张行情与证据表；原 Redis 投影和心跳；原实验 UUID/manifest/hash 和工件目录。原账户ID、策略ID、任务ID及历史证据不重建。Classic与Adaptive共用原主库并保持原引擎归属；Classic历史归因与原执行边界见 `docs/QUANT_CLASSIC_COMPATIBILITY.md`。历史GBrain身份与旧X-Brain任务另由G05/H05负责。
- `backend/database/source_contract.json` 为原ORM声明中原生SQL引用的78张主库表、2张独立快照表及12张原ClickHouse CREATE表定义的静态字段/类型清单；原生设置页展示缺列与类型差异，原主库与快照库沿用原JSON/JSONB、字符串、时间等兼容类型口径。清单不是实际部署数据库全量迁移证明；动态表名、原ORM未声明的类型及约束不由清单推断。原数据库初始化与历史升级由原 Alpha-X 的 database/migration_manager.py、migrations/ 与 clickhouse_schema.sql 管理；Bot 不在启动时自动执行原升级、创建数据库、重写历史或删表。未执行任何迁移或数据库查询。原 DB_POOL_SIZE / DB_POOL_MAX_OVERFLOW / DB_POOL_RECYCLE / DB_POOL_TIMEOUT 在显式设置时应用于各持久连接池（独立writer分别计数）；临时探测和LISTEN不使用该配置。
- F07/T12：Bot 当前任务原有研究job引用保留；研究Campaign及经验冻结任务写入实际bot_origin，训练/正式验证子job继承来源；Bot任务私有quantRefs保存业务ID，task_links使用原源记录反查恢复，并返回当前专业任务business_ref及状态。未由Bot提交的原记录不伪造来源；本地已有引用与源记录并列去重，源不可用明确标注。研究、Campaign及经验页面显示来源ID。原专业角色业务回执和既有任务执行器不替换；历史X-Brain任务导入另由H05完成。
- 工件工具 `python_artifacts` / `python_artifact` 使用原账户授权、实验manifest、源代码归档及SHA256校验读取，前者为实际清单，后者返回最多64KiB已验证文本及截断状态；原网页完整下载入口保留，模型不提供文件路径、不执行工件。
- M04新增原show_on_dashboard管理，与总览现有过滤联动，不更改交易开关。删除依赖清单增加原prompt/program绑定、未终结实盘计划、记忆投递及历史配置、工件引用等检查；工件为数据库引用数而非磁盘实际文件数，GBrain当前默认来源返回数量不代表历史来源已清空。原DeletionPlan涉及跨存储清理、关联研究/策略及远端删除回执，仍未完整迁入；不开放物理删除或以软删除代替。独立交易所连接继续保留。

## S08剩余任务：历史证据和最终交付边界

- Trader 的 legacy-bridge-history 按所属账户读旧研究幂等键、生态任务、审批绑定inbox与agent_runs关联outbox；原数据保留，不复制为新任务、不执行历史命令。缺少原桥表显示not_present；独立X-Brain任务历史及无法证明归属的inbox未导入。两个历史桥表为可选schema契约，不是原生调度前置条件。
- 原生量化分析/决策通过 recorded_agent -> run_professional；研究、审批、宏观、复盘亦使用既有Bot专业任务。原独立delegated_cognition无执行预览尚未等价迁入，不能调用真实交易周期冒充预览。原生引擎不运行旧X-Brain桥接器，不重复建设平台；保留原Bot应用发布、X-Brain外部项目及独立Classic所有权。
- 共享记忆实际工具发现仅调用MCP tools/list，source仍为default。旧撤销回执接续不重置重试次数、不恢复旧source；原历史default事实需要实体、来源、ID与原账户内容一致，才走现有远端确认。退役索引发布记录仍需独立历史清理；未获得实际部署GBrain源码，通用合并/冲突/版本接口不伪造。账户删除仍只有依赖检查，不开放物理删除。
- 阶段交付：源码、台账与原契约；下一阶段完成剩余业务后，再由用户统一安排运行验证。生产接管前必须核对原所有权、各writer与实际数据库、GBrain凭据/版本、历史引用、原研究工件及独立Worker；不得在本源码阶段直接启用交易授权或切换服务。本次未执行运行测试、构建、部署或实际业务。

## S10：S09两线统一源码交付

- 独立专业任务：Chief/Trader原生提交与查询，冻结快照、双轮取证、历史经验、独立预览与真实回执；不进入实际订单执行。旧X-Brain历史只读连接通过QUANT_LEGACY_XBRAIN_DATABASE_URL/QUANT_LEGACY_XBRAIN_PROJECT_ID显式配置，不用于派发。
- 统一记忆：GBrain default、原身份映射与版本/撤销/退役索引回执；服务端语义合并接口未获精确版本证明，G02保持BLOCKED。
- M04：原生依赖、记忆准备、账户确认、清理回执和重试源码已接；QUANT_ACCOUNT_DELETION_ENABLED默认false。G03完整远端覆盖未确认时不能物理删除；本地完整历史与有限远端观察明确区分。
- 总台账148/153 CODE_DONE、3 DOING、2 BLOCKED，7 EXCLUDED。参见docs/QUANT_MIGRATION_PROGRESS.md及两线独立记录。未运行验收、未部署、未写生产配置及数据。

## S11 GBrain 精确版本与账户库存

实际 GBrain 版本 0.60.411.0；官方源码 tag v0.60.411.0，commit 62f924ccf13bb75fdf14dc6cd2767e62aa5ab46a。原生 remember 回执展示去重、替换、降级与争议提案；原生所有者审查不由 Bot 模拟。

远端 recall 不提供全量事实且不显示 private。G03 选配 GBRAIN_INVENTORY_DATABASE_URL（由所有者提供专用只读账号，只需 facts、sources、persistence_requests 所用身份/状态列的读取权限）与 GBRAIN_INVENTORY_DEFAULT_INCARNATION（权威数据库 default 来源实例标识）。不读取事实正文，不使用超级用户、不调整RLS，不修改GBrain数据库；已有账户归属和撤销回执仍为必要条件。原生 owner 在脑主机完成合法撤销后，已有本地清理请求可对账同源/同实体/同ID的 committed local_cli 回执。未知旧来源仍不能凭ID自动确认。账户删除开关保持默认false；本轮未配置或运行这些连接。G03/M04待授权配置与真实清理链验证。

## S12 原生库存配置与验收交接（源码阶段）

当前 GBrain 原生库存只支持已核对的 v0.60.411.0 PostgreSQL 契约。配置由 GBrain 数据库所有者在独立验收阶段提供，不由 Bot 创建角色、扩大 MCP scope 或调整 RLS。API 与 memory Worker 的 systemd 模板已经统一从 /etc/openmausbot/quant.env 读取环境；无需新增服务或 compose。

1. 确认真实 GBrain 数据库及版本。所有者使用已有授权的数据库管理入口核对 public.sources 的 id、incarnation、archived，记录 default 的真实实例标识。若 alpha-x-research-index 仍存在，也记录其实例标识；不要创建或恢复退役来源。
2. 为应用提供专用非超级用户、非表所有者且无 BYPASSRLS 的只读数据库连接。按实际 schema 审查最小 SELECT 字段：public.sources(id,incarnation,archived)；public.facts(id,source_id,entity_slug,source_markdown_slug,visibility,expired_at,valid_until)；public.persistence_requests(source_id,source_incarnation,slug,operation,state,principal_kind,outcome,request_id,completed_at)。不授权事实正文、intent、凭据表，不授予写权限；原生 outcome 含回执元数据，应用仅使用匹配的事实 ID、撤销状态和请求 ID。若 RLS 会限制完整库存，保留阻塞，由所有者在原生权限模型内解决，不关闭 RLS。
3. 在授权部署时将独立只读 DSN 写入 GBRAIN_INVENTORY_DATABASE_URL，default 实例写入 GBRAIN_INVENTORY_DEFAULT_INCARNATION，仍存在的退役来源实例写入 GBRAIN_INVENTORY_RETIRED_INCARNATION。所有 DSN 只由服务端环境读取，不进入页面、日志或 Git。
4. 在隔离验收环境核对配置缺失、错误 incarnation、只读角色有效性、私有事实、退役来源、未知历史来源、共享宏观事实及 pending 原生写入。共享记忆页和 Trader 依赖预览应显示相同原生库存及所有者待审查事实身份。真实私有记忆审查与撤销由所有者在 GBrain 原生控制内确认；Bot 不调用特权 CLI。已存在的本地清理围栏可依据原生 committed 回执接续。原生事实缺失、普通 TTL 到期和 supersession 不等于撤销证明。
5. 最终物理删除仍须完成既有 G03、原主库/快照/ClickHouse 依赖及跨存储清理的隔离验收，并确认旧生产者不再发布目标账户记忆。QUANT_ACCOUNT_DELETION_ENABLED 保持 false，未验收不启用。库存是一个只读事务的时点观察，不保证另一数据库在观察之后无新发布。

本阶段未执行以上部署步骤、未创建数据库用户、未读取真实生产库存、未撤销或删除任何事实/账户。G03/M04 仍有外部验收和历史归属条件，不能以源码静态检查宣布全部完成。

## S13 个人环境部署测试约定（覆盖前述独立环境建议）

直接复用现有 PostgreSQL、ClickHouse、Redis 与 GBrain，不另建重复测试数据库、容器、网络或中间件服务。测试记录使用唯一标记或明确生成的主键；数据库内测试优先事务回滚，跨服务测试结束后仅按本轮实际生成的记录 ID 清理并确认残留为零。保留原数据、原服务及交易配置；不使用真实资金委托作为测试。S13 曾创建的独立测试容器及匿名卷已清理。
