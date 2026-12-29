# OpenMausBot 北极星计划 v2 · 全系统设计、架构、开发与验收

> **执行说明**　按 `superpowers:executing-plans` 分批实施，每批独立验收。P0 已提交。P1 本批覆盖监控与问题处置、模拟和记忆隔离、新闻源状态及部分 Web 和 Telegram 展示。生产仍运行旧版本，未通过自然业务验收。代码合并、服务部署和实境验收分别记录在[施工进度](NORTH_STAR_EXECUTION_STATE.md)。

**目标**　本人只需交代长期目标、边界与授权。负责人能接续原问题，核实结果，并在独立任务中证明质量提高、本人投入降低。

**架构**　保留现有宿主和 Quant 两个执行边界。宿主让同一主体跨入口接续任务，Quant 独立核验资金与市场事实。账本保存原件，GBrain 保存有出处的经验，反馈与交付分别核验。

**技术栈**　TypeScript、Node.js、Zod、React、Python、SQLite、PostgreSQL、ClickHouse、Redis、GBrain、NautilusTrader、systemd。

**设计依据**　[开发约定](../AGENTS.md)规定工程与业务权限，[北极星](NORTH_STAR.md)定义最终目标，[投资部门编制](agent-profiles/investment-department.md)规定责任人。本计划记录本轮任务的授权与执行方式。

[决策摘要](#v2-1) · [现场证据](#v2-2) · [架构取舍](#v2-3) · [设计契约](#v2-4) · [开发任务](#v2-5) · [测试验收](#v2-6) · [发布回退](#v2-7)

## 全局约束

本轮授权更新于 2026-12-29 03:47:56（新加坡时间 UTC+8），以 [AGENTS.md 第 4 节](../AGENTS.md) 为准。第 2 节是 2026-12-28 的现场快照。事件按 UTC 存储。下文“已见”指已有原件，“推断”指原因待检验，“建议”指尚待实施。

### 本轮工程授权

用户已授权在本轮北极星计划的**设计、开发和测试中使用全部可用操作与权限，允许一切工程改动**。可直接质疑、替换或删除不必要的架构、工具和流程。本次授权覆盖下表各项，范围内无需逐项请示。文中涉及大总管请示的流程适用于尚无有效授权或超出既有范围的事项。同一事项已有授权时，沿用原授权和记录。

| 环节 | 可直接执行 | 验收依据 |
|---|---|---|
| 设计与开发 | 修改文档、架构、依赖、源码、配置、数据结构、金融风控指标及测试，移除冗余路径 | 说明解决的业务问题、兼容性和回退方式，保留未结义务和原件 |
| 测试与排障 | 直接核查正式数据、运行定向测试与构建，按功能需要配置和使用读写能力 | 记录用例、版本与结果。临时或模拟记录按原 ID 撤回清理，缺少清理回执不得判通过 |
| 交付与发布 | 提交、推送 GitHub `main`、构建、部署、重启受影响服务。风控代码沿用同一发布授权 | 核对 GitHub、部署和实际加载的版本，验证原业务与回退路径。文档变更无需重启 |
| 服务权限 | 使用已认证的 root 控制台或管理工具，按需调整 Quant、宿主、Web、Worker、行情、数据库、记忆和通知服务的读写、执行与重启权限 | 核实进程身份、实际路径和必要操作，保留原权限和回退办法，逐一核验 |
| 正式业务 | 本人明确发出正式业务指令且委托有效时，可办理账户授权、调整交易权限、解除观察限制或恢复暂停，执行必要的实盘交易 | 核对账户绑定、原授权版本、交易意图、风险限额、保护、原键、费用、对账与本人通知 |

### 实盘授权与执行

**本人允许按正式业务指令和有效委托办理实盘授权、开仓及平仓等必要操作。** 工程发布与金融业务各自核验。开发、测试及验收遵守[开发约定](../AGENTS.md)，零实盘试单，不改授权、不解除观察限制。已发生的真实成交、风险和历史原件仍需核查。

1. 通过本人账户控制入口读取账户与资金池、当前限额、产品、期限、授权版本和暂停原因。需要变更时按原版本提交，读回核对。运维权限用于维护运行环境，不给其他岗位新增组合写权。
2. 由投资负责人按有效委托提出开仓、加仓、减仓、平仓、保护等明确意图。允许必要的挂单、撤单、止盈止损和对账。Quant 核对仓位、余额、挂单、价格时效、费用、限额与保护后单路执行。反手须先确认退出，再复核新方向。
3. 工程核验使用正式账本、行情及交易所只读接口。只按原编号查未决结果，保留成交与费用原件。观察、复看、研究、模拟和现金情景保持原权限范围。
4. 工程验证与自然业务样本单列。授权变更不能追溯升级旧工作，风控熔断后先核清原因、保护和未决责任。对账完成不自动恢复增险。

### 真实环境与业务边界

- 唯一源码基准为 GitHub `main`，开发与验证只在 Home-Intel 的 `/agent/OpenMausBot`。按功能直连现场 PostgreSQL、Redis、ClickHouse `192.168.2.110:8123`、GBrain `:30083`、Nautilus Sim `:30090` 和 `/var/lib/openmausbot/.openmausbot/`。不建隔离沙箱，不复制假库或假账本。只读核查保持无副作用。
- 工程和实盘授权按上述路径实施。文件已更新、系统用户有写权限、账户已启用、正式委托可执行是四项独立事实。每项均以实际核验结果为准。
- 密钥、账号、订单、资金明细、私聊原文、提示原件与未脱敏日志不得提交至 GitHub。原始记录留在受控现场，仓库只记脱敏结论。
- 继续沿用真实主体、模型与连接。大总管 `1087aacb`、投资负责人 `4cdd601e`、情报负责人 `5b86b511`、研发运维 `c94f93c3` 和 `market-scout`。文中短 ID 仅供识别，运行比较完整 ID。跨部门走 `departmentWall(..., "chiefs")`。投资组合提案、监控修改、模拟下单和撤单只能由投资负责人在有效范围内发起。
- 本人目标与原件保留原文。提示、工具 Schema、内部状态、SOUL、GBrain 正文与 recall 查询为简明英文。用户回复、Telegram、UI、报告 `claim` 用简体中文。不得把内部字段原样拼进中文报告。
- 模型分级按 [`AGENTS.md`](../AGENTS.md) 的轻量巡检与复杂分析配置执行，保留现有绑定。禁用 `gpt-6-Astra`、`gpt-6.2-Astra`、`gemini-4-carbon`，大小写与已知别名归一后检查。任何降级均不得绕过。
- GBrain 直连 `:30083` 内部 API。保持 5D 隔离和独立模拟域 `sim-nautilus-account-1`。`LEGACY_PRIVATE_ENTITY_PATTERNS`、`alpha-adaptive-account-{id}`、`alpha_arena`、`LEGACY_SHADOW_ANALYSIS_UUID_SEED` 原字节不变。

---

<a id="v2-1"></a>

## 1. 决策摘要

**先让一件事从交代到结果都有人负责，再谈规模。** 各组件都可能报告成功，而本人的问题依然没有解决。系统能收到模型答复、保存判断、收到对账结果，却可能没有把熔断告警送达。系统能积累复核和脚本，却还没有同一方法在独立任务上改善的证据。

| 顺序 | 本人最终得到什么 | 过关证据 | 暂停增加什么 |
|---|---|---|---|
| P0 可信执行 | 知道谁有权决定、钱是否受保护、异常是否送达 | 一条授权链，一条可核对的外部结果链，一条独立通知链 | 新增风险路径、角色和新外部写工具 |
| P1 可靠接续 | 换入口、模型或自然重启后不必重新交代 | 上次判断、变化事实、纠正、未完承诺、下次条件均能追根 | 重复询问、格式自纠、默认模拟盘检查 |
| P2 可证实的进步 | 看得出哪些方法值得继续、哪些应停止 | 预先固定的同类任务及不重叠窗口，独立复算，正负结果全纳入 | 凭总结数量晋升经验、靠事后挑样本宣布成功 |
| P3 复用到生活与工作 | 生活承诺、工作交付、学习反馈减少本人追问 | 每个新场景至少一条自然发生的原业务闭环，按场景单独定级 | 为演示增设部门、智能体或定时任务 |

**第一个交付切片**　让已存在的“保护状态未知 → 熔断 → 对账确认”可以在 Web 和本人通知记录中完整解释。无须制造新故障、调用新模型或重放交易。与此同时，把“只退出却表达为反向持仓”变为执行前必拒绝的类型错误。

**建议恢复新增风险前的条件**　身份、交易意图、告警、未结保护和部署版本均可核对。满足条件后按本轮实盘授权和有效委托办理启用，再核对生效版本。旧的查询、对账和保护责任继续履行。

<a id="v2-2"></a>

## 2. 现场证据与局限

### 2.1 三个窗口不能相加

| 窗口 | 范围与读取口径 | 已见 |
|---|---|---|
| A · 12 月 27 日 UTC 完整日 | `GET /api/usage?groupBy=bot&from=2026-12-27&to=2026-12-27`，全系统用量记录，输入加输出 | 371 次、5,904,081 Token。投资 340 次 / 4,907,098，情报 28 次 / 401,319，研发运维 3 次 / 595,664。371 次均未定价 |
| B · 12 月 28 日 13:48:02 至 22:23:58.914 | 本次部署后固定委托窗口，左闭右开。按请求完成时刻和 `requestKey` 去重，按 `autonomous` 区分自然任务 | 38 项调用模型的工作，138 次请求，37 份判断，2,501,106 Token。自主子集 31 项、118 次、30 份判断、2,122,546 Token |
| C · 12 月 28 日 22:52 至 22:54 | 正式服务逐项读取，非跨库原子快照 | 在役 5 个主体，3 位主管。`/api/agency/home` 下 1 个活跃投资委托，第 14 版，421 份判断，184 个未处置问题。1 条可见例行任务处于禁用状态，历史有一条完成记录 |

A 含其他任务与可能的人工活动，不能推算自主工作的收益。A 中投资占可见输入与输出总量约 83.1%，因此优先在投资域验证成本与质量。B 有 64 次缓存用量可核，不能把其余当零。B 的模型请求回执均为 `gpt-6.3-astra`，未据此判断实际推理强度。成本统计只覆盖已报告用量。C 未见工作、生活、学习的正式委托样本，不能排除其他入口有过相关对话。没有把禁用的任务当故障，也没有唤醒它。

### 2.2 当前服务与依赖

| 对象 | 实测或源码可证 | 解释与边界 |
|---|---|---|
| 源码与部署 | GitHub main、本地 HEAD、宿主、Web、Quant API 标记均为 `cb622683ba937208acff6f737040bc9d3379ab04`。宿主 13:48:02 启动，自动重启计数 0 | Quant 通用标记 `932f31a0a`，新闻标记 `0d8f3a777`。抽比 15 个在用 Python 文件与仓库一致，不能由此证明所有常驻进程已加载同一版本 |
| 宿主 | 28 逻辑核，单次负载约 0.98，可用内存约 21.7 GiB。主服务以 root 运行 | 缺少持续瓶颈证据。将宿主故障影响范围、权限最小化和可恢复性列入工程要求，不在现场直接更换运行用户 |
| 存储 | 项目监控报告 PostgreSQL、Redis、ClickHouse、GBrain 可用。直接读取 `192.168.2.110:8123/ping` 的一次连接失败 | 两个观测路径不同。须按配置检查实际服务地址、路由和读取时点。此次未逐库执行 SQL，不能认定 ClickHouse 停机或证明所有数据正确 |
| 行情 | 22:52:26 采集运行。选中 1 个标的，目录 517 个，K 线、成交流、资产、盘口各报告 892 条。最新 12 条历史补录任务为 7 完成、2 部分、3 失败 | 12 条按创建时间取最近记录，最新为 12 月 15 日。不能当成本日缺口率。相同行数不能证明时间与来源对齐，目录大小也不代表已授权范围 |
| 情报 | 22:34 有 3 个来源报告失败，22:52 十个来源均无失败，摘要状态 current | 采集恢复未证明发稿、镜像、消费与纠错全部完成。检查每条因果链，避免因单源抖动发起完整修复 |
| Worker | 行情、新闻、信号、因子、记忆在 C 中可用。研究、撮合、影子周期和影子风控为 unknown。三个旧实盘系列监控为 notConfigured | 当前委托另走 `quant/investment`。不要为消除旧监控灰色项而启动第二个执行器 |
| GBrain | `/api/shared-memory/capabilities` 报告 15 项工具，支持 recall、remember、forget，schemaStats 未暴露。委托知识为 58 条已提交账户记录、2 条已提交共享记录及 1 条已替代共享记录 | 写能力声明不证明隔离、有效检索或撤回成功。未执行测试写入，未读取其他主体的私有正文 |
| Nautilus | `:30090/health` 报告版本 2.0.0rc12，行情、标记价、深度正常 | 只证明当时模拟服务及行情健康，未验证下单、收益或历史回测一致性 |
| Web | 22:53 本机 GET 采样，交易概览 20,834 字节，委托 brief 14,998 字节，完整委托 14,612,738 字节，均未压缩 | 详情页可见时每 15 秒检查更新，版本变化才读完整委托。单次载荷约为 brief 的 974 倍。两者内容不同，不能把此比值当优化收益 |
| 调度与权限 | 投资目录返回 26 个模型选项，其中 2 个命中禁用名单。该观察点 155 条部署后模型回执均为允许的型号 | 目录暴露是配置缺口，未见该窗口实际调用禁用模型。需要在派发边界再检查，不以 UI 过滤代替 |

### 2.3 能改变设计的原始业务事实

| 编号 | 已见事实 | 设计含义 |
|---|---|---|
| F1 | 21:34:32 出现 `STOP_QUERY_UNKNOWN` 并熔断。21:34:40 对账回执 `PROTECTED`。22:49:05 最近判断显示授权关闭且无执行资格，22:52 账本的最近保护记录仍为 21:34:40 | 保护恢复、交易授权、通知送达必须独立显示。不能用历史回执保证此刻交易所状态，也不能从通用错误码推断止损单消失 |
| F2 | C 时点有 5 条交易所事件，专用 `live-` 消息回执 0 条。普通 Telegram 判断投递另有 25 次 sent、1 次 unknown。源码和部署包均要求主管总数为 1，现场为 3 | 专用通道无法按当前角色解析找到大总管。不能由缺回执断言本人没有通过其他途径知情。`healthy` 目前只表达巡查是否及时 |
| F3 | 14:03 收盘符合失效条件，14:04:09 研究态复核判为证伪，14:04:14 风险报告送达未知。14:10:52 文字只要求退出，结构化目标为反向等量，被 `LOSS_BOUND_OR_EXIT_MISSING` 拒绝。14:11:45 改为目标零，14:11:56 确认平仓 | 从证伪到确认约 467 秒。拦截理由是损失边界或退出信息缺失，现有风控并未直接证明懂得“只退出”。须把风险移交与意图一致性分别修好 |
| F4 | B 中 4 次提案、3 次既有业务执行、1 次拒绝。4 份预评估都有 `COSTS_INCOMPLETE`，执行端另查费率。唯一可配对的完整开平仓中，双边手续费为价格毛亏损的 3.24 倍 | 该笔手续费占毛亏损与手续费合计约 76.4%，未计未核实资金费。一笔交易不支持策略盈亏结论。成本须进入决策和归因 |
| F5 | B 的 38 份首包全部有模拟盘只读说明和检查提示。27 项工作发起 52 次读取，27 次 state、25 次 fills，零模拟下单。26/37 份判断按 `paperWork` 判为模拟相关，8/8 条 refuted 在其中 | 工具读取足以让整项工作跳过部分学习路径。证伪仍有记录，无法断言 8 条都应写入。应在调用前分域，禁止事后洗掉模拟来源 |
| F6 | B 自主工作中位数 4 次调用、68,314 Token。17/118 次自纠消耗 353,047 Token。全部工作 18 次自纠中 12 次涉及课题或监控字段。14 次初筛全部绕过 | 先修协议与工作边界。没有依据扩大模型接力，或把自纠降幅直接当收益 |
| F7 | B 新增 36 个到期复盘问题，其中 33 个仍未处置，27 个已有明确支持或证伪回执。22:53 同一产品有 4 个等待中的 price/condition，包含 2 个研究态和 2 个普通态 | 评估与结案没有充分联动。按单标的总量口径超过 3 个的约束。需要先审计现存监控，严禁自动删除、跨权限合并或漏掉保护 |
| F8 | 截至 B 末，累计校验 32 份冻结方法原件，31 个方法标识，全为 `recomputable_output_only_v1`。唯一重复方法两次使用的 30 小时窗口重叠 29 小时 15 分。已登记技能 1 项，使用 0 次。3 项 Study 独立验证均为 false | 满足同方法、独立任务、不重叠窗口必要条件的配对为 0。已有技术接通与局部业务闭环证据，未获 L4 |
| F9 | B 的 37 份报告中，36 份 thesis、37 份 counter 与 invalidation 含汉字。当前 Telegram 的负责人筛选还依赖显示名称 | 需隔离用户原文和新生成的内部字段。先分开内部报告与中文交付，再强化语言校验，保留旧原件可读 |

**证据限制**　当前会话无法直读私有账本目录、用量 JSONL 与系统日志。以上来自授权只读接口、投产文件和源码。已校验方法原件摘要并用仓库请求归集逻辑交叉核对。未完成全量数据库、原始用量与独立 Python 审计三方对账。严禁把这份盘点记为通过全部实境验收。

<a id="v2-3"></a>

## 3. 第一性原理与取舍

### 3.1 从本人的负担和现实结果反推职责

本人交代长期目标、授权范围、风险限额和优先级。系统必须随时说明谁负责、当前目标与边界、哪些新事实改变了判断、外部结果是否确认、下一步的触发条件和责任人。交付有两个同时成立的目标。

1. **少补救**。减少本人主动发现异常、重复解释、催办、修复和追查的次数。首次目标说明以及必要授权分列，不通过省略请示美化数字。
2. **结果更好**。每一类业务先确定现实裁判。投资看风险约束下的扣费结果与失效处置，工程看原业务恢复，情报看信息是否及时准确地改变判断，生活看承诺兑现，学习看独立迁移。

优先级依次为人身与资金安全、授权与隐私、业务正确性、时效、本人负担、完整成本。前项不能用后项抵消。没有可信回执时保留未知，没有有效结果时报告零成果及全部开销。

### 3.2 本人实际会看到什么

**建议的首页顺序**　紧急且需要本人处理的事项最先，其次是有新结果但无需操作的事项，最后是仍在等条件的工作。每项只给结论、证据时刻、负责人、下一步和可展开的依据。以下为基于旧回执的设计示例，不是实时状态或已发送通知。

> **实盘已暂停，最近一次对账已确认保护**
> 21:34:32 无法核实止损状态。21:34:40 原订单对账恢复。专用告警送达尚未核实。
> 投资负责人继续跟踪现有风险，系统不会自行恢复实盘。大总管负责跟进告警通道。

| 本人意图 | 系统默认行为 | 需要再次请示的边界 |
|---|---|---|
| 跨入口追问上一次判断 | 找到同主体、同权限、同问题的上次结论与变化，只给新增事实 | 新入口无权读取原件时只说明限制 |
| 希望系统持续管理目标 | 沿用有效授权，监控变化，主动给出下一条件 | 交易权限、账户、产品范围或其他外部影响超出原授权 |
| 要求修复某条失效路径 | 大总管核对已有授权和中断范围，交工程处理并追到原业务恢复 | 变更超出批准范围，或需要新的业务授权 |
| 长期无变化 | 不重复推送相同等待说明，保留应到期检查和保护 | 到期仍缺关键材料、风险变化或必须由本人决定 |

首页不展示跨域私有原件。大总管看协作所需的状态与最少证据，不能因拥有全局协调职责而获得账户全文。本人在有权限的 Web 详情中按原问题查看完整链路。

### 3.3 架构裁决

| 候选 | v2 处理 | 为什么 | 何时复议 |
|---|---|---|---|
| 新增总控智能体、多轮专家投票 | 不建设。大总管负责一次请示、跨部协调与升级 | 普通判断已有唯一负责人。投票无法补足原始证据或授权 | 仅在盲评证明独立信息源降低实质错判且完整成本可接受时试点 |
| Market Scout 常驻接力 | 保留主体和只读工具，停扩。先用确定性行情检查 | B 内 0/14 适用，缺少收益样本 | 同类窗口满足 `S + p × C < C`，关键事件有独立分母且零漏报。S 为初筛成本，p 为升级率，C 为直接主判断成本 |
| 固定每轮研究、读模拟盘、写反思 | 删除默认要求 | 这些动作不必然改变决策，模拟读取还影响学习 | 有明确假设、可检验结果和合法来源才打开 |
| 每次自由编程、固定指标套餐 | 首次探索允许，成熟计算版本化 | 每次重写破坏复算，固定指标又会替 AI 选策略 | 双方结果按相同输入逐列验证后才替换，输入不匹配可拒用 |
| Node 宿主与 Python Quant | 保留两个边界。宿主内按职责拆函数，Quant 继续独立复算 | 当前问题多出在跨边界语义。重写语言会增加迁移与回退面 | 有稳定剖析证明某个组件成为瓶颈再单独替换 |
| SQLite + objects | 保留原委托及原件。资金执行日志继续独立，按原工作引用关联 | 单机事务和幂等恢复有直接价值 | 有可复现锁等待或多主需求才讨论迁移，先证明重启与恢复等价 |
| PostgreSQL / ClickHouse / Redis | 分别承担业务关系、可追溯时序历史、短期缓存和通知。禁止建立第二份授权主表 | 事务、列式分析和缓存有不同故障语义 | 某份重复存储没有独立读者、恢复责任或性能证据，先停写观察再退役 |
| GBrain 与本地记忆 | GBrain 保存受限长期经验。本地留原件引用、待交付、撤回水位和可重建索引 | 模型与向量相似度不能裁决资金、权限及出处 | 只有固定问题集证明有效召回、权限和延迟均改善才更换嵌入模型或硬件 |
| Nautilus 与历史回测 | 独立训练场。模拟仍限 5–10 倍，新开或增加风险须有有效止损 | 训练、当时可见事实和真实执行三类证据不能互证 | 新候选方法需要检验执行摩擦时按需进入，禁止把模拟次数设为考核 |
| 旧实盘、撮合、影子 Worker | 先标识部署责任，确认替代者与未结义务，再决定退出 | unknown 与 notConfigured 都不能证明服务废弃 | 跨两个完整业务周期无调用、无未结、无恢复职责，代码与运行引用清零，具备回滚证据才移除 |
| 新的消息总线、向量库、微服务集群、模型网关 | 本期不引入 | 现有现场无法证明新增运维成本能换来可用性 | 只有明确丢失、吞吐、延迟或隔离问题且现有组件无法满足时做对照 |
| 新的全功能管理台 | 保留 Web 证据页与 Telegram 快速处理，改用相同状态投影 | 本人更需要知道是否要介入及原因 | 仅为高频、已验证的本人操作增加入口 |

**真正应该移除的重复劳动**　让模型手写监控协议、按名字认人、以提交成功代替送达、用每日固定总结填补没有新信息的时段、将同一脚本多次换写作为研究进步、用服务绿灯推断原业务完成。保留支持这些功能的必要原件、校验、追责和恢复路径。

<a id="v2-4"></a>

## 4. 目标架构与设计契约

### 4.1 一条主业务链，三种不同的确认

```mermaid
flowchart TD
  UI["本人 · Web / Telegram"] --> Auth["身份、可见性与权限核验"]
  Event["行情、新闻、承诺到期、实际回执"] --> Wake["确定性去重与唤醒"]
  Auth --> Work["原问题、责任人、承诺与工作账本"]
  Wake --> Work
  Work --> Snapshot["冻结当时可见证据"]
  Snapshot --> Decide["原负责人判断或等待"]
  Decide --> Plan["研究与条件监控"]
  Plan --> Wake
  Decide --> Gate["按业务重新核验权限与风险"]
  Gate --> Effect["原业务执行器与幂等日志"]
  Effect --> Reality["交易所、交付方或本人确认"]
  Reality --> Work
  Reality --> Notice["通知登记、送达与异常跟踪"]
  Notice --> UI
  Reality --> Settle["按原命题独立结算"]
  Settle --> Learn["受限经验、反例与方法验证"]
  Learn --> Snapshot
  Decide --> Research["独立模拟或历史研究任务"]
  Research --> Paper["模拟域或历史研究原件"]
  Paper --> Learn
```

图中经验回流都须先过域校验。模拟域只能回到独立模拟任务。历史研究结果带重建标签。用户授权和外部事实只从各自权威来源读取。

- **判断确认**由原负责人提交，并记录原问题、证据、反证、行动或有效等待条件。
- **业务确认**由交易所、原业务执行器、接收方或独立验收记录给出。外部结果未知先对账。
- **送达确认**由通知通道回执给出。不能从成交推导已通知，不能从已发消息推导已成交或本人已读。

### 4.2 用现有数据结构表达事实

不新增平行任务库。`Mandate → Work → Report → Receipt` 作为业务主线，`Question` 表达待回答的问题，`ResearchTopic` 表达持续研究。普通会话、例行任务和工程故障沿用原有 ID，通过引用适配。对没有外部影响的工作明确记录不适用。

| 对象 | 权威来源 / 实施点 | 读写边界 |
|---|---|---|
| 主体、模型与跨部 | `server/bot-folder.ts`、`server/agency/department-policy.ts`、`shared/department-reach.ts`、`server/agent-execution.ts` | botId 稳定，身份版本与模型选择独立。模型变更保留经历与承诺，能力证据按模型、工具和方法版本重新定级 |
| 目标、版本与待办 | `shared/agency.ts`、`server/agency/ledger.ts`、`server/agency/mandate-db.ts` | 新事件引用原工作，工作状态、游标、命中、去重与新待办同事务。旧工作保留原引用，不因新修订重发 |
| 快照与可见时间 | `server/agency/observation.ts`、`server/agency/evidence-access.ts`、`quant/investment/facts.py` | 分开记录事件时间、可见时间、采集时间和修订。后到事实只能形成补证或修订，不能回写成早已知道 |
| 资金与保护 | `quant/investment/authorization.py`、`risk.py`、`execution.py`、`live_ledger.py`，均在 `quant/investment/` | 同一资金池一条执行写链。授权、账户绑定、锁、仓位、挂单、费用和保护独立核验。只读风险预评估原件不可被成交字段覆盖 |
| 通知与工程请示 | `server/telegram-outbox.ts`、`server/host/telegram-host.ts`、`server/agency/live.ts`、`server/agency/repair.ts` | 业务事件、通知投递和本人批准各有独立键。查询使用原键。只授权一次，范围变化才产生新请求 |
| 记忆 | `server/shared-memory.ts`、`server/agent-experience.ts`、`server/agency/knowledge.ts`、`server/agency/recall.ts` | GBrain 保存确认后的经验。短期工作账本、资金事实与授权优先。途经摘要和缓存后仍必须可撤回 |
| 证明与成本 | `server/usage-ledger.ts`、`server/agency/request-accounting.ts`、`server/agency/integration-audit.ts`、`quant/scripts/verify_l4_evidence.py` | 从同一时间窗的原件分别计算并交叉验证。禁止读取一方结论直接作为另一方证明 |

```ts
// Proposed read model. Existing receipts remain authoritative.
type ProofState = "not_applicable" | "pending" | "confirmed" | "failed" | "unknown"
type ResultView = {
  domain: "investment" | "life" | "work" | "learning"
  problem: string
  work: string
  revision: number
  botId: string
  evidence: readonly string[]
  decision: ProofState
  effect: ProofState
  delivery: ProofState
  settlement: ProofState
  next: { kind: "condition" | "time" | "input" | "scan" | "none", ref?: string }
  observedAtMs: number
}
```

`ResultView` 为内部读取投影。对外再按收件人裁剪。不得把缺失状态默认为成功。`problem` 沿用 `lineage` 的原问题映射，跨版本以显式接续引用追踪，成本按版本分别列示。旧数据不具备必要字段时返回 unknown 与缺项，禁止从自然语言猜授权。

### 4.3 运行语义

1. **先验身份，再选模型**。工作开始、调用工具、提交结果、执行和发送前都复核权限与修订。身份变化重建合法上下文。大总管可协调但不能交易，研发运维按授权维护服务，账户授权经本人账户控制入口办理，投资决策仍归投资负责人。
2. **先登记，再做具有外部影响的操作**。保留现有 `owner/pool/work` 幂等语义与交易所原编号。重启先查旧结果。未知、部分完成、已有保护待清理都不能通过换 ID 重试。通知丢确认只查原 outbox。
3. **三个时钟分别运行**。唤醒按事件，结算按原始预测区间和实际可见时间，研究按新证据或自定到期条件。3 分钟与 15 分钟、研究只读与正式执行、不同账户与修订均不能合并。
4. **记忆按来源分域**。使用现有 `InternalMemoryScope` 的 subject_id、domain、visibility、source_id 与账户或同伴等限定，按域检查 account_id、peer_id 和 entity。入口决定可见范围。历史读取同时校验有效时间和已知时间。撤回优先于排序、缓存与摘要。
5. **普通工作只传增量**。留住当前约束、风险、未结责任、证伪、新事实和缺项，旧材料按引用展开。授权、时点、来源和修订不变才可复用。无实质变化、无到期、无风险义务的空窗零模型调用。
6. **交付适配收件人**。私聊只用本人授权信息。群组采用明确的公开字段白名单，禁止直接转发可能包含账户信息的自由文本。拒绝从当前群倒查历史私聊。未验证发信身份或收件人时只在本人 Web 标记待处理。

### 4.4 关于投资目标的硬区分

定义每个原问题的备选动作、触发依据、费用假设、有效期、失效条件和退出证据。AI 自主决定周期与方法。对于可量化的双情景机会，设 G、L 为成功收益与失败损失的正数幅度，C 为同单位全程成本，则 `EV = pG − (1−p)L − C`，盈亏平衡胜率为 `(L+C)/(G+L)`。多情景用各情景净结果的概率加权。缺可信概率时只报告阈值、区间和敏感性。不得捏造胜率、保证盈利或把固定规则强加给所有策略。

毛损益、实际手续费、资金费、滑点与净损益分栏。实际成交价已含滑点时，滑点作为相对基准的解释项，不重复扣除。资金费未核实标为缺项。模拟盈亏、市场方向、账户实际盈亏与等待的反事实结果分别记录。错过的机会按事前冻结的可执行条件衡量，禁止事后挑最大涨幅。

<a id="v2-5"></a>

## 5. 开发计划

任务编号表示依赖顺序，不表示已完成。每一批可以单独验收和撤回。先编写针对缺陷的断言，再实现最小变更。按仓库约定，全部改动完成后集中执行一次类型检查与定向测试，不为留存红灯日志重放旧系统。下文代码为设计契约和纯函数断言，不是已发布接口。测试断言中的标量仅用于说明语义边界，现场取证必须使用真实原件。

| 批次 | 负责人及复核 | 依赖 | 可独立交付 |
|---|---|---|---|
| P0 · T01–T03 | 研发运维实施，大总管核对身份与处置，投资负责人核对业务事实 | T01 先于 T02，T03 可独立进行 | 唯一写入人、告警缺口可见、退出不反手 |
| P1 · T04–T07 | 研发运维实施，情报及投资各核原业务 | T04 依赖 T03，T05 依赖 T01，T06 依赖 T04，T07 依赖 T02 | 可接续、可隔离、可恢复，界面不再轮询整本历史 |
| P2 · T08–T09 | 投资自主选题，研发运维实现审计，Quant 独立复算 | T05、T06、T07 | 第一项独立迁移证据及正负结论 |
| P3 · T10 | 大总管协调，原委托负责人核对结果 | 通用回执可靠，先通过投资闭环再扩大业务 | 相同机制服务生活、工作与学习，逐项独立验收 |

**文件组织原则**　下文的“新增”是建议路径，其他为基准版本已有文件。新增文件只承载可单独验证的职责，若已有等价函数则就地复用。当前 `server/index.ts` 有 15,677 行，`server/agency/packet.ts` 有 1,021 行。首批只把与身份、通知、意图相关的规则从装配点提取出来，不展开全仓重构。每一批保留可以独立审查的差异，发布与业务授权分开核对。

<a id="v2-t01"></a>

### T01　身份、渠道、模型与最小权限

**改动**　新增 `server/agency/role-bindings.ts`、`server/agency/model-policy.ts`。修改 `server/agency/department-policy.ts`、`server/agency/investment-hooks.ts`、`server/agency/runtime-host.ts`、`server/agency/index.ts`、`server/agency/drill-controller.ts`、`server/agent-execution.ts`、`server/host/telegram-host.ts` 和 `server/index.ts`。复用 `shared/department-reach.ts`。

**测试**　`server/agency/department-policy.test.ts`、`server/agency/investment-hooks.test.ts`、`server/agent-execution.test.ts`、`shared/department-reach.test.ts`、`server/telegram.test.ts`。

- [ ] 从 `scripts/configure-investment-department.mjs` 和正式编制核对完整 ID，定义单一只读角色映射。不运行配置脚本的写入分支。
- [ ] 用真实可见编制验证三位主管共存。大总管按完整绑定和管理范围取人，工程按绑定与工程身份，投资负责人按完整绑定、投资部和主管三者共同核验。重名、隐藏、已迁移或绑定不一致时拒绝并显示原因。
- [ ] 替换 `repairHost.team()` 的主管总数判定、`investmentAccount()` 的名字判定及哨兵缺席时借负责人身份调用的回退。哨兵不可用时由原负责人正常判断，不能冒名生成哨兵记录。
- [ ] 在目录、默认选择、覆盖模型、故障降级、例行任务、后台总结、原生委派与最终推理派发复用禁用策略。若供应商实返型号不符，标为路由异常，不让该结果发起外部写入。不得自动改已有模型绑定。
- [ ] 按服务列出必要的读、写、网络和设备依赖，核对宿主以 root 运行的具体原因。降权前先证明必要读取、对账、告警与重启均可恢复，按实际依赖调整服务账号或目录权限，保留可恢复的变更记录。

```ts
const leadId = "4cdd601e-b9af-426f-8f15-46cef6ed1207"
const vpId = "1087aacb-f2fb-4fa4-aa98-2c50d286501b"
const denied = new Set(["gpt-6-astra", "gpt-6.2-astra", "gemini-4-carbon"])
const modelAllowed = (id: string) => !!id.trim() && !denied.has(id.trim().toLowerCase())
const leadRole = (id: string, section: string, chief: boolean) =>
  id === leadId && section === "投资部" && chief

expect(leadRole(vpId, "投资部", true)).toBe(false)
expect(leadRole(leadId, "投资部", false)).toBe(false)
expect(modelAllowed("GPT-6.2-ASTRA")).toBe(false)
expect(modelAllowed("gpt-6.3-astra")).toBe(true)
```

以上是规范 ID 和角色的必要条件。保留既有合法部门别名归一、成员可见性、账户范围、工具权限、模型可用性与部门墙。新增投资权限不得仅靠角色判断。

**放行**　现场唯一投资写入人、唯一大总管、唯一工程接收者均能解析，禁用选项与禁用派发均为零。**回退**　绑定异常保留只读、保护与告警，禁止回退到按名字猜测写权限。

<a id="v2-t02"></a>

### T02　紧急通知与原业务自愈

**原单核验细节（2026-12-30 04:19，UTC+8）**　本地 `04c841038` 以交易所原编号和客户编号核对保护条件。挂单和单笔条件单接口对未触发的一侧均明确返回空字符串 `actualOrderId` 和零 `actualQty`。缺字段、空白、空值或正成交量不能证明未成交。已成交侧须核实实际委托、条件单和逐笔数量一致，方向、只减仓和单向持仓属性正确，逐笔编号唯一且费用可核。现场只读复算已通过。首次编号固定、替换后撤单证据迟到和入场手续费后补仍须回归。

**保护对账补充**　2026-12-29 现场复核发现，旧程序用下单和撤单路径读取条件单，交易所返回 HTTP 405。根据 [Binance 组合保证金单笔条件单查询](https://developers.binance.com/en/docs/catalog/advanced-trading-derivatives-trading-portfolio-margin/api/rest-api/trade#query-current-um-open-algo-order)，签名只读查询使用 `GET /papi/v1/um/algo/algoOrder`。核对原条件单编号、客户端编号、合约、方向、类型、只减仓、数量、触发价和终态，再关联实际委托、逐笔成交、费用与剩余仓位。缺项或矛盾维持未决。空仓、挂单消失或对账 HTTP 200 均不足以证明止损或止盈成交。

**现场复核（2026-12-30 04:04，UTC+8）**　在授权仍关闭的情况下，通过现有账户绑定与签名 GET 交叉核对原条件单、实际只减仓委托和逐笔记录。成交侧的条件单实际量、原保护量、实际委托原量、执行量以及逐笔合计一致，费用可核，另一侧仍有挂单。旧账本没有逐笔账户绑定表，不能据此补造历史绑定。旧版 Quant 依旧记作未决。未发出新订单、撤单或授权请求。

**上线验收**　只读复算通过后，仍需核实 Quant 按原键仅产生一次正式回执，宿主能持久接收，剩余保护单单独保留，通知独立核验。禁止因对账成功重开授权或自行撤单。失败按原编号继续核查，不重发交易请求。

**对账状态**　Quant 报告本轮应查、已查、未决、待核费用和剩余条件单数量。宿主仅在全部应查项完成、无未决、费用已核实时更新成功时间。漏查、跳过、旧协议或状态异常不得刷新成功时间。退出后仍挂出的另一侧条件单单独提醒。条件单离开挂单列表后还须确认原单已取消或过期、无成交，才能清除剩余标记。

**改动**　新增 `server/agency/delivery-proof.ts`，修改 `server/agency/live.ts`、`server/telegram-outbox.ts`、`server/host/telegram-host.ts`、`server/agency/ledger.ts`、`server/agency/repair.ts`、`server/host/repair-coordination.ts`、`quant/investment/authorization.py`、`shared/agency.ts`、`src/modules/personal/LiveControls.tsx`。

**测试**　`server/telegram.test.ts`、`server/agency/recovery.test.ts`、`server/agency/autonomy.test.ts`、`quant/tests/test_investment_live.py`。

- [ ] 把现存 5 条事件只读关联原消息键，列出原业务状态、最近核对时间、送达状态及未决原因。普通判断消息不能替代专用告警。缺失不补发，不伪造历史 sent。
- [ ] 提供按所有者、资金池、原工作、事件及收件人核验的通知投影。保留原通知键。首次发送先持久登记，进程中断后按键查询。状态未知时禁止换键重发。没有可用私聊路径时在本人 Web 持久展示异常，不自动改投群或陌生账号。
- [ ] 现有 `outstanding()` 按顺序只取前 50 条未确认事件。引入只读分页游标或分离“已入本地持久收件箱”和“已送达”。页尾必须可推进，未确认旧项不能堵住新熔断。不要提前写 delivered。查询本身不得触发交易、对账写入或 ACK。
- [ ] 新版首次上线先在只读模式盘点积压。对未发、发送中、未知、已送四类核对原 outbox。历史事件禁止因恢复路由而成批重发。仍存风险在本人界面显示当前合并状态及来源，重复通知按现有授权与原键处理。
- [ ] 修复流程沿用 `incidentKey`。已有授权直接沿用，缺少授权时同一问题同一原件只请示一次。批准范围绑定服务、变更、验证和中断范围。修复后必须由原负责人核对新业务结果和无重复副作用，审批拒绝或范围外变更不执行。

```ts
type DispatchProof = "absent" | "pending" | "sending" | "sent" | "unknown" | "failed"
const noticeAction = (s: DispatchProof, historical: boolean) =>
  s === "sent" ? "ack_original" :
  s === "absent" && !historical ? "register_once" : "reconcile_only"

expect(noticeAction("absent", true)).toBe("reconcile_only")
expect(noticeAction("unknown", false)).toBe("reconcile_only")
expect(noticeAction("sent", false)).toBe("ack_original")
```

**放行**　每条事件有确认或明确未决原因，历史发送增量为零，原事件与收件人可追溯。自然出现的下一次通知与原业务恢复分别验收。没有新样本只记 L1。**回退**　保留去重键、投递水位及未知状态，停止有问题的新发送路径，继续保护、对账和本人可见的告警。

<a id="v2-t03"></a>

### T03　用明确意图消灭误反手

**改动**　新增 `server/agency/intent.ts`，修改 `shared/agency.ts`、`server/agency/reasoning.ts`、`server/agency/runner.ts`、`server/agency/live.ts`、`server/agency/research-jobs.ts` 和 `quant/investment/api.py`、`quant/investment/risk.py`、`quant/investment/execution.py`、`quant/investment/live_ledger.py`。

**测试**　`server/agency/investment.test.ts`、`server/agency/autonomy.test.ts`、`quant/tests/test_investment_live.py`、`quant/tests/test_capital_observation.py`。

- [ ] 用 F3 两份原始目标及各自原始持仓，只读比较业务意图与目标符号。第一份必须识别为跨零反向，第二份为退出。禁止用“补上止损”修复方向错误。
- [ ] 新提案引入 `open / increase / reduce / close / protect / reverse`。`close` 由程序派生最终仓位零，拒绝外带非零目标。`reduce` 禁止跨零，`protect` 不得修改数量。`reverse` 明确表达两个阶段，先确认原方向退出，增险腿须重新核对意图、时效和资金。缺语义或冲突时退回原工作重议。
- [ ] 宿主和 Quant 独立校验。精确手数使用十进制定点或最小交易单位，权重按冻结权益基准转换后核验。不允许浮点近似变为平仓、静默缩仓、改杠杆、放宽止损或续期。
- [ ] 将真实账户授权、工作资格、风险预评估、执行结果四者分开投影。当前 `risk.py` 创建观察预评估，`live.ts` 会更新其中的 `orders_sent`。新增版本保留原风险原件及独立实际回执，历史仍能解释，不按单一 `mode` 字段推断是否下过单。
- [ ] 研究态发现持仓失效时，按账户域、原判断、失效证据与版本登记一次正式风险复核。原研究任务保持只读。由投资负责人在新的合规工作重新核对当前授权、精确产品、账户和保护，未授权时只告警、跟踪和核验，不执行。不能把一般研究证伪直接当成交易信号。
- [ ] 核验止损接管、止盈、部分成交、未知响应、残留保护、费用未决。旧保护未确认替代前不得盲撤，禁止取消人工订单。新增风险与减险分流，已暂停的业务保持暂停。

```python
from decimal import Decimal

def position_effect(before: Decimal, target: Decimal) -> str:
    if not before.is_finite() or not target.is_finite():
        raise ValueError("INVALID_POSITION")
    if target == before:
        return "protect" if before else "noop"
    if not target:
        return "close"
    if not before:
        return "open"
    if before * target < 0:
        return "reverse"
    return "reduce" if abs(target) < abs(before) else "increase"

assert position_effect(Decimal("-1"), Decimal("1")) == "reverse"
assert position_effect(Decimal("-1"), Decimal("0")) == "close"
assert position_effect(Decimal("-1"), Decimal("-0.5")) == "reduce"
```

同量还须存在明确合法的保护变更才允许 protect。正式执行仍须通过现有保护与风险检查。保留单账户、单笔、总仓、现金、精度、硬止损、名单和在途限制。已取消的每日保证金额度不恢复。新协议只对兼容的双方生效，旧提案只读解释，已有在途按原键对账。

**放行**　退出增险错误零容忍，观察、复看、研究、单次、现金情景和未授权路径均无实盘写入。记录失效到发现、发现到核验、核验到确认三段时间。**回退**　停用新提案，保留查询、对账和保护，旧版本不能识别新字段时禁止退回可增险模式。

<a id="v2-t04"></a>

### T04　条件监控、问题处置与调用成本

**12 月 29 日 20:16 复核（UTC+8）**　B 窗口 15:15 的巡查在首轮取证后给出三份答复，每份均有三条新监控，另填了缺产品和规则的独立条件。第三份额外将周期置于监控外层。三份原件均能定位到 `next.product`，不得从三条中代选。独立条件、嵌套条件和引用现共用字段校验。新增同一 ID 多次编辑及取消和替换冲突检查。新版本尚未接管巡查。

**只读处置差异**　以问题创建时间选择 B 窗口，用当前正式提交复查，区别于 B 截止当刻。36 项中已处置 3 项，未明确回答 3 项，评估不确定 2 项。另 28 项有明确结论及对应回执，其中 2 项跨修订，余下 26 项的上游包含模拟、补录或未核实来源。当前可直接追加处置 0 项。全账本 346 项到期问题中，219 项已有处置，15 项证据或记录不足，24 项待答，12 项不确定，75 项来源或范围受限，1 项有独立义务。按首个阻止原因互斥计数。没有改写原账本或为取样开启调查。

在 Home-Intel 将 `OMB_L4_AUDIT_DB` 指向唯一正式委托 SQLite，运行 `node scripts/audit-outcome-questions.ts --cases 2026-12-28T05:48:02Z 2026-12-28T14:23:58.914Z` 查看按问题摘要区分的清单。省略时间检查全委托，省略 `--cases` 仅给汇总。处置要求原判断、当时可见行情与完整结算、复核来源、引用及授权域一致。原判断被撤回、引用不明或仍有独立义务时保留问题，提交前重查。证伪后的新假设保留独立问题及关联。

**工程状态（2026-12-29）**　初版见 [`0aaaf571d`](https://github.com/Oohaitao/OpenMausBot/commit/0aaaf571dc27f98437624de9cf8550cca2442605)。本批将价格和条件监控合计，先计算取消、替换、复用及新增后的集合，再进入风险核验。已有监控的 ID 和本次新增的唯一 `key` 都可用作 `next.ref`。只读资格、名单版本、周期及产品按原工作核对。拒绝歧义引用，不代选、不批量清理。

**现场复算**　Home-Intel 本机 Agency 正式接口已可读。03:25（UTC+8）同一产品、权限和 900 秒周期有 2 条价格与 2 条条件监控，合计 4 条，超限 1 条。原样保留，不阻断无变更的判断。B 窗口 36 个到期问题中，3 个已处置，28 个有明确评估，2 个评估不确定，3 个仍待答复。全委托另有 1 个已评估问题仍有独立义务。现场未结案。下列复选框要求在役验收。

**改动**　新增 `server/agency/monitor-policy.ts`。修改 `server/agency/planning.ts`、`server/agency/market-wakes.ts`、`server/agency/reasoning.ts`、`server/agency/correction.ts`、`server/agency/outcome.ts`、`server/agency/work-review.ts`、`server/agency/packet.ts` 和 `server/agency/mandate-db.ts`。

**测试**　`server/agency/monitor-policy.test.ts`、`server/agency/autonomy.test.ts`、`server/agency/packet.test.ts`、`server/agency/feedback.test.ts`、`server/agency/references.test.ts`、`server/agency/mandate-db.test.ts`。

- [ ] 复核 B 中 15:15 的失败工作。已有三条监控，另一个 `next.kind=condition` 缺产品与规则。选择已有或本次新增条件时提交 `next: {kind:"monitor", ref, reason}`，新建独立条件时提交完整定义。两者互斥。不得猜测模型想选哪一条。
- [ ] 维护一个由 Zod 派生的动作和监控定义，描述、示例、解析、错误路径一致。模型输出目的与条件，宿主填入确定可推导的来源元数据。歧义保留原问题并返回字段级原因，禁止改写成 wait。建议每工作最多两次语义自纠，连续同错直接进入缺陷处置，不开启第二轮全量调查。
- [ ] 对拟提交后的有效集合一次性检查同一产品的价格与条件监控合计最多 3 条、同类可比价位最小距离 0.35%、同一条件触发冷却 900 秒。跨工作累计，包含 next 与 monitors 的新增、替换和取消。按精确产品与授权域保存，不把不同周期或只读资格混合。不可比指标不套用价格百分比，保留各自单位。对存量超限只报告并阻止继续增加，需由原负责人显式整理。到期结算、实盘保护和重大风险不得被冷却吞掉。
- [ ] F7 的已评估问题按原 view、证据、复核结论与未履行义务分类。仅当对应问题已被明确回答、证据完整且无独立未决义务时按原 ID 追加处置。证伪后新假设另建关联问题。inconclusive、缺数据和本人待答保留。旧账本先出只读差异清单，不批量改写。
- [ ] 保持同一工作工具 Schema 和消息前缀稳定。相同域、截止、授权、产品、周期与修订的兼容补证才去重。170 根需求不能截成 24 根。按风险、巡查、研究分组计量。

```ts
const monitorCap = (active: number, next: number) =>
  next <= 3 || (active > 3 && next < active)
const cooling = (lastMs: number, nowMs: number) => nowMs - lastMs < 900_000
expect(monitorCap(3, 4)).toBe(false)
expect(monitorCap(4, 3)).toBe(true)
expect(cooling(0, 899_999)).toBe(true)
expect(cooling(0, 900_000)).toBe(false)
```

上式仅对有变更的监控集合判定。存量超限时只允许撤销或净减少且不引入新冲突。新规则不得阻断无监控变化的正常风险处置。

**放行**　无漏报与错误合并、无更新游标丢失，历史误差清单逐项可解释。**回退**　保留最新事务水位与未结问题，恢复上一版读取协议，禁止用旧 JSON 覆盖新 SQLite。

<a id="v2-t05"></a>

### T05　实盘、模拟、工作与长期记忆分域

**撤回与旧引用（2026-12-30 03:54，UTC+8）**　同一外部事实每次召回会生成新的本地编号。对同一所有者与业务域，公开事实按远端事实编号隔离，文档按原路径与修订隔离，本人明确忽略的文档按路径隔离。账户经验沿本地原件及父来源核验，不用相同数字推定公开事实和私人事实相同。隔离覆盖后续召回、索引、原文提示、派生经验、判断中的经验字段及无法安全拆分的原始模型输入。保留同批无关资料、原判断序号和账户保护责任。旧链接不能用于重放被隔离的输入。未发送消息，未更改远端记忆或原账本。

**只读验收**　将 `OMB_L4_AUDIT_DB` 指向正式委托 SQLite，运行 `node scripts/audit-investment-history.ts`。程序在首尾核对同一提交水位，输出聚合计数。水位 6571 的 7 个远端事实有 7 条直接撤回标记、32 条其他引用。旧版按整次召回过滤时，其中 3 条其他引用同时被遮蔽，仍余 29 条。按原出处核验后，39 条公开事实引用、47 条相关提示和 35 条派生账户经验引用的剩余数均为零。共保留 1,901 / 1,975 条召回。将派生经验计入核验后，发现判断中的经验字段和一份报告原件也含原文，已在读取时隔离。对 10 种公开事实文本和 1 份派生经验检查完整字符串，覆盖可见历史与 9,506 份摘要匹配的原件。此检查无法识别语义改写。上线后另核对新召回、送达与自然接续。

**工程状态（2026-12-29）**　普通判断不注册 `nautilus_sim`。负责人可在报告的 `paperExperiment` 字段用英文说明实验目的。宿主按原工作、修订、主体、快照及当时的模拟授权上限另建工作，每次调用再查当前权限。模拟任务仅接收获准的模拟输入，不能派正式交易、修改主判断与监控或写入账户经验。模拟核对失败时只查原键。正式交易回执独立保留，混合工作的内部推理不能当作正式结论复用。

**现场复算与更正**　B 窗口 37 份判断中 26 份包含模拟读取，8 条证伪均来自混合工作，原结果均能定位。先前只查部分来源得到的“58 条可用”结论作废。补查 `sourceMode="later"` 及评估、方法、问题和上游记忆引用后，60 条已提交投资记忆中仅 **2 条通过当时可见性检查**。其余 58 条涉及补录，含账户 56 条、共享 2 条。1 条直接引用，57 条间接继承，另有模拟来源的 2 条包含在 58 条之内。

**上线风险**　严格筛选预计会大幅减少可召回的历史经验。保留原件，允许事后研究，不据此判定内容错误或删除记忆。按下一批自然工作分别记录合格候选数、召回数、实际引用、拒用原因与新证据。纯域材料不足时明确说明，不能用补录证明当时已知。下列全链路验收仍待完成。

**实施与联测范围**　新增 `server/agency/evidence-domain.ts`。涉及 `server/agency/continuity.ts`、`server/agency/live.ts`、`server/agency/observation.ts`、`server/agency/records.ts`、`server/agency/packet.ts`、`server/agency/research-jobs.ts`、`server/agency/runner.ts`、`server/agency/knowledge.ts`、`server/agency/recall.ts`、`server/agent-experience.ts`、`server/shared-memory.ts`、`server/memory-upkeep.ts`、`server/routes/nautilus-sim-tool.ts`、`server/life/commitments.ts`。

**测试**　`server/agency/evidence-domain.test.ts`、`server/agency/investment.test.ts`、`server/agency/packet.test.ts`、`server/life/commitments.test.ts`、`server/agency/investment-memory.test.ts`、`server/agency/recall.test.ts`、`server/agent-experience.test.ts`、`server/shared-memory.test.ts`、`server/routes/nautilus-sim-tool.test.ts`、`quant/tests/test_gbrain_client.py`、`quant/tests/test_investment_memory.py`。

- [ ] 普通判断默认不注册模拟工具、不附加模拟检查指令。保留 AI 自主提出独立实验的能力。实验必须有单独工作、任务目的和证据域，绑定原主体和有效模拟授权。已有模拟仓位的核验、保护与未决责任独立继续。
- [ ] 来源域在取证前确定，派生内容继承全部上游限制。混合来源的旧工作保守隔离。不能简单删除 `paperWork` 判断，不能从混合答案中摘录“看起来属于实盘”的结论重新写入。对原 8 条证伪只核查证据链，在后续纯域独立任务中重新验证。
- [ ] 对客户私聊、群组、后台、同伴、账户、模拟、共享知识按读、写、召回、摘要和撤回五种操作核验。群组通知使用公开投影，修改 `digest` 直接拼接自由 `claim` 的风险点。此次未证实历史泄漏。
- [ ] 模型切换时保留同 botId 的个人经历、承诺和本人纠正。绑定出处及身份版本。新模型不继承旧模型能力分。确认时间前的未来修订不得出现在旧快照。撤回先阻断读取，再级联停用派生材料与缓存。GBrain 不可用时只使用仍可核实的本地业务事实，标明缺失。
- [ ] 保留日、周、月、季、年窗口，没有新增合格材料不调用模型。一次业务只算一份独立证据。有效本人纠正、身份、授权、风险规则和未完承诺不衰减。技能占用保持 B07 的 25% 上限。检索次数不能促成经验晋升。
- [ ] 新生成的 thesis、counter、change、invalidation、lesson、tool purpose 和 recall 查询采用英文。用户原文、引用、专名和历史数据不翻写。面向用户从独立中文字段渲染，内部文案违规不阻塞已有保护动作。

```ts
type TrainingSource = "live" | "paper" | "reconstructed" | "unverified"
const liveEvidenceOnly = (roots: readonly TrainingSource[]) =>
  roots.length > 0 && roots.every(x => x === "live")
expect(liveEvidenceOnly(["live", "paper"])).toBe(false)
expect(liveEvidenceOnly(["unverified"])).toBe(false)
expect(liveEvidenceOnly([])).toBe(false)
```

此断言只验证实盘结果证据的必要条件。账户匹配、作用域、撤回、来源可见性和权限仍由原路径独立检查。模拟或重建可在对应研究域验证方法，不能证明真实成交。

**放行**　下一批常规判断无默认模拟读取。原始反例可定位，纯域新任务能自主引用、拒用或解释证据不足。**回退**　关闭新记忆写入和跨任务推荐，保留撤回水位及未完成工作。跨域、撤回复活或时间穿越立即停用相关路径。

<a id="v2-t06"></a>

### T06　行情、因子、信号与情报的可用性

**中断与恢复观察（2026-12-30 04:20，UTC+8）**　用 `audit_market_closes.py` 复核截至 04:15 的最近 96 个十五分钟收盘，诊断延迟仍为 15 秒。K 线、成交量流、盘口和线上因子各 88 个及时，衍生品 70 个及时、18 个时序异常、8 个缺失。五类同时及时 70 个，常见因子集合 69 个，原输入可复核 62 个。此窗口与上一窗口重叠，不能相加。

近三小时中，02:49 至 03:49 的 61 个一分钟收盘缺少按时 K 线和线上因子，盘口和衍生品缺口在 02:50 至 03:50。采集服务日志在 02:50 至 03:49 记录了 361 次 SSL 错误。两者时间重叠，尚不能据此认定根因。随后 K 线已补到，最长延迟 4,265 秒。缺失盘口不能从补到的 K 线还原。因子进程有心跳并且计算失败数为零时，仍可能有输入不完整的周期。

**收盘复核（12 月 29 日 20:54，UTC+8）**　在 Quant 现有读取配置下，从 `quant/` 运行 `PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=. /opt/openmausbot/quant/.venv/bin/python scripts/audit_market_closes.py --period 15m --windows 96 --grace 15 --through 2026-12-29T12:00:00Z`。按在役产品逐项核对当前保留版本，输出摘要、异常区间与时间，禁止用最新修订倒推历史全量可见性。对照窗口为 12 月 28 日 20:00 至 29 日 20:00，收盘左开右闭。15 秒仅供本次诊断。以 K 线、同源等量成交流、末分钟盘口与资产指标、在线因子五类都在观察线内为对齐。因子名称集合另与窗口最常见集合比对，不作为准入名单。

| 周期 | 收盘数 | 五类对齐 | 再匹配常见因子集合 | 再通过五项输入复算 | 末分钟资产指标时序存疑 |
|---|---:|---:|---:|---:|---:|
| 1 分钟 | 1,440 | 1,061 | 1,044 | 1,024 | 308 |
| 3 分钟 | 480 | 354 | 350 | 335 | 102 |
| 15 分钟 | 96 | 72 | 71 | 62 | 20 |
| 1 小时 | 24 | 19 | 18 | 14 | 4 |

**时间口径**　1 分钟 K 线与流量同有 67 次超过观察线，最长 5,106 秒，集中在 16:20–16:27、16:29–17:26 和 18:52。该日同时有连接错误，原因未定。盘口 5 条、资产指标 308 条在毫秒精度下观测晚于数据库入库。先选定当时收到的最新记录再检查，不取较老记录冒充恢复。保留原件与其他数据源。15 分钟仅检查到秒且不校验指标原始顺序时得到的 92 个对齐结论已更正为 72 个。在线因子出现过仅 6 项的 15 分钟窗口。

**输入复核（21:10）**　五项微观结构因子均从保留的原始记录复算。输入须与因子同源，在原因子写入时已经入库，且复算结果与在线值一致。15 分钟深度、主动买入占比和买卖量差占比各通过 92/92 项。资金费率通过 72/92 项，持仓量变化另需同源期初值，通过 62/91 项。存疑值不用于新判断，保留旧原件，不以新值替换。此复核未验证其余全部因子公式。因子进程判断能否跳过重算时，增加成交流、起止边界资产指标和末分钟盘口的版本。缺少输入版本时不能据此跳过。更换生产进程后仍需核对真实补证及写入。

**读取取舍**　同产品、同 30 个分钟、同修订、每次 1 行，轮换查询顺序。对照 ClickHouse 的查询日志，全字段原生去重、按版本聚合、仅取所需列并按排序键预筛的原生去重，每次分别读取 6,852、3,426、6,852 行，404,310、185,046、212,454 字节，平均 CPU 1.85、3.50、1.67 毫秒，服务端 P95 为 2、4、2 毫秒。选第三种，保留末分钟边界与原生去重。以上只代表该组查询，不能推出整体吞吐变化。

**事件口径**　同日 105 条 3 分钟信号中 95 条及时、10 条迟到，另有 4 条池事件。未触发不等于故障。原 B 窗口 37 份判断的 296 条关联记录中 268 条为 3 分钟信号、28 条为池事件，存在跨快照重复。核对恢复时必须匹配原范围、周期、来源、实际记录时点和所需字段。成交流使用自身可见时间。其他周期和池事件均不能证明 15 分钟信号恢复。

**修订核实（20:33）**　原流程只要相同网址存在镜像、原稿编号在近期摘要中出现，就可能把旧分类和旧修订计为当前消费。现在逐条核对 PostgreSQL 原稿、采集时间、ClickHouse 最新镜像完整字段和本人最近八份有效摘要冻结的引用字段。原稿与分类分账，修订或撤回后旧摘要不能证明当前消费。仅有 URL 的旧证据保留只读。恢复需要同源两轮连续比对、原稿与版本稳定、无新增重复、新稿有晚于修复的同版引用。报告与投资采纳另查。未修改部署、历史镜像、新闻订阅和摘要。

**12 月 29 日 20:26（UTC+8）**　本机 PostgreSQL 只读事务、Redis 和 ClickHouse 均能直接读取。ClickHouse 使用在役配置中的端口，原计划中的默认端口不通。复查时从服务配置加载，禁止把连接信息写入日志。五个核心进程都有有效心跳。旧研究、撮合、影子周期和影子风控均设为本部署负责，未见心跳。旧研究任务与计划表为空，旧撮合与影子风控仍匹配到启用范围，不能据此宣告全部退役。三个旧实盘流程未分配，不为消除提示而启动第二条写链。

**时效与版本**　按照各生产者 15 至 300 秒的有效期检查心跳，区分未分配、外部负责、停用、缺少模式、读取失败、时间异常和过期。新闻使用独立部署标记。正式数据回查 20:15 收盘，收盘当刻未见新 K 线与因子，4 秒后行情与成交流可见，8 秒后 86 个在线因子可见。该样本不能代表长期延迟分布。核对因子用在线值及其实际写入时刻，补算列不能替代在线可见性。

**本批已实现**　新闻心跳沿用现有协议，仅增加启用来源数、异常来源数、失败步骤数。项目监控与 Quant 设置共用同一解释。来源异常和处理失败可以同时出现。缺少心跳、时间异常和未配置单列，旧心跳只报异常时不猜原因。停用来源保留历史，不计入当前异常。

**现场证据**　2026-12-29 03:26:47（UTC+8），10 个来源中 1 个请求失败。03:27:53 进程心跳距观测仅 5 秒，项目监控却显示整个新闻进程不可用。03:31:44 同一来源自然恢复，随后 10 个来源均无失败。期间未重启。恢复发生在旧版本，尚待在役核对新版计数与下游消费。

**实施与联测范围**　`shared/project-monitoring.ts`、`src/modules/monitoring/news-worker.ts`、`src/modules/monitoring/ProjectMonitoringPage.tsx`、`src/modules/quant/QuantSettingsWorkspace.tsx`、`quant/market_worker.py`、`quant/factor_worker.py`、`quant/signal_worker.py`、`quant/news_worker.py`、`quant/memory_worker.py`、`quant/services/collection_status.py`、`quant/services/factor_materialization.py`、`quant/services/news_collection.py`、`quant/services/news_publication.py`、`quant/services/service_health.py`、`server/host/publication-recovery.ts`、`server/agency/publication-links.ts`。

**测试**　`server/routes/project-monitoring.test.ts`、`quant/tests/test_quant_perf_opt.py`、`quant/tests/test_signal_market.py`、`quant/tests/test_news_publication_schema.py`、`server/agency/signals.test.ts`、`server/agency/recovery.test.ts`。

- [ ] 为每个在役数据源保留事件时刻、可见时刻、源、精确产品、周期、覆盖区间、修订及错误原因。监控面板区分“服务应启用但无心跳”“该部署不适用”“源降级”“证据过时”。先查责任清单，再决定是否需要该 Worker。
- [ ] 同一收盘时点核对行情、盘口、成交流、因子和信号。恢复或迟到必须留下补证时间，禁止使用当前数据覆盖历史可见性。缺口按受影响产品和时段报告，不因一条历史补录失败冻结全部研究。
- [ ] 保留最新盘口末分钟读取、因子版本指纹和变更驱动补算。只有在同一输入修订、相同行数与输出语义下，比较真实 read_rows、字节、CPU 和 P95。缓存与心跳不能成为唯一数据证据。
- [ ] 情报按“同源原稿 → 修订 → 摘要 → 下游消费或有据拒用”关联。记录覆盖缺口、重复和修订影响。一个源短暂失败先标记不确定，持续缺口影响已承诺交付时才进入同一故障流程。重大事件和持仓风险不得静默。
- [ ] 记忆 worker 优先处理撤回、更正和待交付。重启核对未完成批次，后台整理不可延误撤回。对旧 Worker 给出保留、只读兼容或退役结论及证据，不并行启动一条新的资金写链。

```python
def usable_close(close_s: int, available_s: int, cutoff_s: int) -> bool:
    return 0 < close_s <= available_s <= cutoff_s

assert usable_close(60, 63, 63)
assert not usable_close(60, 64, 63)
assert not usable_close(60, 59, 63)
```

**放行**　抽取自然连续收盘和自然迟到样本，缺口可解释，原始可见性不倒退，新闻修订有消费证据。**回退**　恢复原读取策略，保留水位、修订与缺口标记，不回填伪造时点。

<a id="v2-t07"></a>

### T07　Web、Telegram 和可观测性

**统一私聊与 Web（2026-12-30 03:54，UTC+8）**　私聊的 `/records`、`/case`、原消息引用、课题和历史原件先按正式提交与撤回限制过滤，再核对接收渠道。编号沿用原账本位置。异步等待期间账户、版本或撤回范围变化时重新读取。命令写入只对当前委托生效，禁止把经过过滤的展示数据保存回账本。实时紧急保护仍单独提示。定向测试已复现并修复父判断撤回后子判断仍出现在私聊列表的情况。实际私聊送达待验。

**提交水位与撤回隔离（21:24）**　投资时间线、单项预览、决策搜索和原件读取以正式账本提交版本为边界。宿主内存若还有新回执、工作或撤回变化，页面显示“保存待核实”，不把内存结果当作已提交历史。提交版本变化、授权设置、撤回状态、下游记忆失效或账户绑定变化会让游标和原件失效。撤回父判断会同时阻断子工作、依赖记忆、附件和 recall hint，仍保留原账本和回执供审计。原件读取先核摘要，不使用浏览器缓存或旧权限恢复。

**页面行为**　页面隐藏时取消未完成读取并清空实时授权和通知状态，回到前台先重新核对账户、委托和访问范围。旧请求不能覆盖新范围。时间线复用同一正式提交快照，首屏之外不读取整本历史。服务端对连续读取只加载一次已提交账本，本机 32 次复用的中位数约 4.71 毫秒，P95 约 7.69 毫秒。以上是本机投影测试，网络和浏览器恢复另验。

**本批已实现**　群组通知只给固定中文提示，不附委托编号、私人链接或自由文本。群内只处理公开行情查询，委托指令引导至本人私聊。私聊摘要使用中文 `claim`、结构化状态和下一步。Web 首页展示待处理、风险和授权、下次安排、最近判断。委托概况首先读取交易目录、实时授权、通知和第一页判断，后续只轮询简报与授权、通知。本人明确打开完整记录时才取整份委托。决策列表预览仅请求一份判断，展开后再读行情和核算。保留完整入口和旧版回退。

**范围和分页**　`GET /api/agency/mandates/{id}/timeline` 每页 30 条，范围 1–100，使用账本中从 1 起算的原序号。游标绑定账户、资金池、修订、名单版、撤回、列举时水位和原始序列。追加结果可在首页查看，旧页不漂移。换服务进程、改权限或撤回后游标失效。单项入口为 `GET /api/agency/mandates/{id}/decisions/{view}`，服务端校验绑定及原工作，原件仍走受控接口。禁止从浏览器存储恢复旧授权内容。

**发布前现场验证**　正式账本 432 份判断分 15 页逐项核对，重复和遗漏均为零。同一数据的详情、目录、授权与通知合计 15,096,730 字节，详情换成首屏时间线后为 44,285 字节。单项预览中位数 8,304 字节。Chrome 320、375、430、768、1024、1440 像素宽度下，首批 30 行没有检测到横向溢出或重叠。这里只测业务 JSON 和真实数据渲染，线上网络、可操作时间、后台恢复及真实送达另验。

**实施与联测范围**　`server/host/telegram-host.ts`、`server/life/commitments.ts`、`src/modules/personal/Journal.tsx`、`src/modules/personal/Evidence.tsx`、`src/modules/personal/LiveControls.tsx`、`server/agency/index.ts`、`server/agency/ledger.ts`、`server/routes/project-monitoring.ts`、`shared/project-monitoring.ts`、`shared/agency.ts`、`src/modules/personal/PersonalDesk.tsx`、`src/modules/personal/Details.tsx`、`src/modules/personal/TradeShell.tsx`、`src/modules/monitoring/ProjectMonitoringPage.tsx`。新增 `server/agency/result-view.ts`、`server/agency/result-view.test.ts`。

**测试**　`server/routes/project-monitoring.test.ts`、`server/agency/result-view.test.ts`、`src/modules/personal/MandateOverview.test.ts`、`src/modules/personal/LiveControls.test.ts`、`src/modules/personal/TradeShell.test.ts`、`server/telegram.test.ts`。

- [ ] 首屏按“需要本人处理、当前风险、下次承诺、近期结果”排序。账户已暂停与保护事实同时展示。显示状态时间、证据缺口及原链接，不显示虚假的统一绿色结论。
- [ ] 详情优先复用现有 `GET /api/agency/mandates/{id}/brief`。为同一路由增加只读分页 `GET /api/agency/mandates/{id}/timeline`。建议默认 30 条，最多 100 条，按既有账本序号和列举时水位分页。游标只能用于同一授权范围，跨修订无效就重新读首屏。原件沿用已有受控入口。
- [ ] UI 仅拉取变更部分。追踪旧浏览器和长列表的回退路径，保留原详情入口供确需原件时使用。页面隐藏不轮询，恢复可见核对遗漏事件。不能在客户端缓存已撤回或无权读取的内容。
- [ ] 拆分跟踪、实盘授权、交易保护、数据时效、专用告警、普通交付、原业务恢复和记忆状态。Telegram 仅在重大变化、行动、例外与明确订阅时通知，普通等待保留在账本。紧急风险不受普通静默期抑制。

```ts
const limitFor = (n: number) =>
  Number.isSafeInteger(n) && n >= 1 && n <= 100 ? n : null
expect(limitFor(30)).toBe(30)
expect(limitFor(101)).toBeNull()
expect(limitFor(1.5)).toBeNull()
```

**放行**　同一现场版本前后比较完整详情、摘要与首屏新增请求的合计字节、可操作时间、解析时间和遗漏率。建议首屏业务 JSON 合计控制在 250 KiB 内，紧急状态、账户范围与证据入口齐全。**回退**　恢复旧详情取数，保留新的安全拦截和告警状态，禁止把权限校验下放浏览器。

<a id="v2-t08"></a>

### T08　研究方法和现实反馈

**已提交研究证据（2026-12-30 04:15，UTC+8）**　按正式水位 6571 逐条读回方法、报告和输入原件。43 条均能还原冻结记录，42 次采用、1 次拒用，全部采用 `recomputable_output_only_v1` 判据。按方法、版本、输入签名和判据归并得 41 组，其中两组各出现两次。两组均有共同根引用，输入时间重叠，第二次输入起点早于首次冻结，独立合格配对为零。那次拒用有实际工作、理由和后续结果，未证明在另一独立问题上识别并拒用旧方法。历史数字仅限明确范围，不能把本段的全账本与 B 窗口相加。

**改动**　`server/agency/research-jobs.ts`、`server/agency/method-proof.ts`、`server/agency/learning.ts`、`server/agency/feedback.ts`、`server/agency/outcome.ts`、`server/agency/continuity.ts`、`server/agency/work-review.ts`、`quant/investment/api.py`。新增 `server/agency/method-trial.ts`。

**测试**　`server/agency/method-proof.test.ts`、`server/agency/feedback.test.ts`、`server/agency/investment-memory.test.ts`、`quant/tests/test_research_script_reuse.py`、`quant/tests/test_investment_autonomy.py`。

- [ ] 记录 AI 自选问题、可比较替代方案、样本容量、代价、前提、失效条件和验证期。没有可验证条件时有据停止。不得预设指标组合、强制多等一根线、给开仓次数配额或要求模拟先行。
- [ ] 保留自由探索与现有技能签名。重复计算先核对代码、依赖、运行时、输入签名、单位、输出字段及时间语义。新代码必须产生新版本。禁止事后把两个不同脚本合成一个方法提高配对率。
- [ ] 区分计算可复算、探索结果、独立样本有效、实盘业务确认。`recomputable_output_only_v1` 只能证明复算。原 Study 的样本、成本和 PSR 判定继续执行，不能用程序输出绕开。样本不足、适用条件变化、失效和主动拒用分别记账。
- [ ] 将持有、等待和交易都绑定可判定的命题。观察窗口到期由确定性结算取样。无数据记未决，不能按上涨或下跌自动给标准答案。分别评估方向、条件、实际执行、保护和成本。交易回执去重后再归因。
- [ ] 建立“证伪 → 改判或退役 → 下次采纳、拒用或遗忘 → 再结算”的链。新任务必须能在本人未提醒时作出选择。每一跳记录原件与适用边界，不把同一事件的多层总结算作独立证据。

```ts
type TrialWindow = { fromMs: number, untilMs: number, knownMs: number }
const windowReady = (a: TrialWindow, b: TrialWindow) =>
  a.fromMs < a.untilMs && b.fromMs < b.untilMs &&
  a.untilMs <= a.knownMs && a.knownMs <= b.fromMs && a.untilMs <= b.fromMs
expect(windowReady({fromMs: 0, untilMs: 30, knownMs: 31},
                   {fromMs: 1, untilMs: 31, knownMs: 32})).toBe(false)
```

这是时序必要条件。真实验收继续使用 `independentTasks`、`independentMethods`、`disjointTrials` 和实际结算时刻。不得截短原窗口或修改既有任务归属。

**放行**　至少出现一次自然独立复用或适用边界明确的主动拒用，才标记对应行为已发生。正增益仍由 T09 判断。**回退**　撤下失效推荐，证据和负样本留存，失效旧版不得自动复活。

<a id="v2-t09"></a>

### T09　独立审计、完整成本与投资能力分账

**复算前的差异（2026-12-30 04:15，UTC+8）**　对第 2.1 节 B 窗口、正式水位 6571，TypeScript 与 Python 均读到 138 次请求、2,501,106 个 Token、26 个原问题、37 份判断和 1,098 个摘要相符的原件。138 次均无已报告金额。旧版 TypeScript 只计 2 个有效问题，Python 按工作完成、送达与结算字段计 23 个。两者有效分母不同，不能直接采用较高值或计算单位成本。

- TypeScript 未按运行时规则还原当次输入的短编号。以原始输入、原工作和同一修订的子任务复核，28 份均能唯一还原且与已存判断中的关键字段一致。引用能还原不表示结算、交付和授权已通过。
- Python 使用委托问题代替当时自选研究问题，30 份方法和 26 份对照的身份核验失败。独立复核还发现衍生品序列有一项采集时刻晚于可用时刻 1 秒，旧 Python 检查未覆盖这一来源。保留原始值和异常，禁止迁移或改写历史来消除差异。
- B 窗口含 30 份冻结方法、27 份冻结对照，零独立合格配对。方法使用、工程成本和实际投资收益分别报告。

**改动**　`server/usage-ledger.ts`、`server/agency/audit-source.ts`、`server/agency/request-accounting.ts`、`server/agency/cost-audit.ts`、`server/agency/quality-comparison.ts`、`server/agency/gain-audit.ts`、`server/agency/integration-audit.ts`、`quant/scripts/verify_l4_evidence.py`。新增 `server/agency/business-score.ts`、`server/agency/business-score.test.ts`。

**测试**　`server/usage-ledger.test.ts`、`server/agency/cost-audit.test.ts`、`server/agency/integration-audit.test.ts`、`server/agency/business-score.test.ts`、`quant/tests/test_l4_evidence.py`。

- [ ] 按原问题汇总主判断、补查、模型重试、停滞调查、协作者、工具耗时、记忆读写、失败、人工介入与通知。分开记录全量 Token、缓存明细、报告金额、估算金额和未知。无法归属的请求与跨窗任务单列。
- [ ] 保留现有校验方法和报告版本。`integrationAudit` 中 E02 的提示稳定只能证明接通，E06 的观察验证只证明观察样本，E04 与 E07 共用的通过条件不能单独解释“会复用”和“有收益”的差别。新增并列业务判定，保留旧判定用于对照。
- [ ] 预先冻结同一模型、版本、来源、授权、账户域、触发类型、风险条件和证据复杂度的可比组。采用按时间首次合格、无放回的配对策略。不同问题、事件、根引用和验证窗口均须满足独立性。至少两对同一方法的合格证据，不能剔除失败、未配对或负收益样本以换取通过。
- [ ] TypeScript 与 Python 分别从原件、已提交 SQLite 水位和 usage 原始记录复算。核对请求链、有效成果分母、验证窗口、方法签名、配对摘要和结论。任一原件缺失、时点穿越、口径不一致或无法匹配，保留未验或拒绝。
- [ ] 将业务增益和工程增益并列展示。工程更省但决策质量变差时拒绝扩大。没有可比较的独立资金样本不得宣称策略盈利。两对是现有工程最低门槛，不提供统计显著性保证。

```ts
const unitCost = (total: number, verified: number, complete: boolean) =>
  complete && verified > 0 ? total / verified : null
expect(unitCost(1200, 0, true)).toBeNull()
expect(unitCost(1200, 2, false)).toBeNull()
expect(unitCost(1200, 2, true)).toBe(600)
```

**放行**　同一组证据可独立复算，缺报、负结果和成本变化均可见。**回退**　关闭新评分的自动推荐，只保留证据和并列报告，不改资金权限。

<a id="v2-t10"></a>

### T10　把接续能力复用到生活、工作和学习

**改动**　`server/life/commitments.ts`、`server/agency/index.ts`、`server/agency/runner.ts`、`server/agency/continuity.ts`、`server/agent-experience.ts`、`server/routes/routines.ts`、`server/host/repair-coordination.ts`、`shared/agency.ts`。新增 `server/life/commitments.test.ts`。

**测试**　`server/life/commitments.test.ts`、`server/agency/autonomy.test.ts`、`server/agency/recovery.test.ts`、`server/routines.test.ts`、`server/agent-experience.test.ts`。

- [ ] 让各域共享 `ResultView`、原问题引用、到期规则与授权校验。保留各自现实裁判。例行任务负责时点，委托负责目标，同一承诺只能有一个负责唤醒的来源，不另建常驻调度器。
- [ ] 生活先接一项本人原本就需要的自然承诺。按本人时区处理截止、取消、安静时段与未答复。提醒送达和事情完成分别存证。现金底线只能通过明确的 `sharedWith`、同所有者、有效时段和同一资金池参与核算。沿用最大保障下限，不重复扣减，不自动变更投资授权。
- [ ] 工作先跟踪一个有接收方、交付物与期限的真实任务。大总管协调，同部门负责人验收。只有本人已有明确授权时才允许对外发送。草稿、已发送、已接收和验收通过分开。退回时沿原任务修改。
- [ ] 学习先选一个有可检查结果的真实问题，记录初次表现、错误类型和提示次数。用独立题或实际迁移任务验证，不能重复原题或让模型按自己写的总结给自己评分。
- [ ] 只在发生真实跨入口接续后评估。自然重启或换模型前后的承诺、原件和纠正可接续。累计本人主动追问与补救次数。无活跃委托时保留未验，禁止为凑样本自动创建生活或学习任务。

```ts
type Completion = "pending" | "delivered" | "verified" | "cancelled"
const completion = (cancelled: boolean, delivered: boolean, accepted: boolean): Completion =>
  cancelled ? "cancelled" : accepted ? "verified" : delivered ? "delivered" : "pending"
expect(completion(false, true, false)).toBe("delivered")
expect(completion(true, true, false)).toBe("cancelled")
```

验收结果必须引用原业务的独立确认。取消只结束未完责任，不删除已发生的外部效果。**放行**　按域各自有首次独立闭环，且没有隐私越界或重复交付。**回退**　关闭新域入口，保留已承诺事项的到期处置和历史查询。

<a id="v2-6"></a>

## 6. 测试与验收设计

### 6.1 等级与指标

| 等级 | 必要证据 | 不得用来替代 |
|---|---|---|
| L0 实现 | 代码、接口、定向断言及失败边界 | 计划、示意代码 |
| L1 接通 | 投产版本与真实依赖一致，读写路径在合法范围内有证据 | 仅本机通过或进程在线 |
| L2 自主 | 自然任务发生，AI 无人指定方法地选择或拒用 | 人工演练、手动触发、固定脚本强制调用 |
| L3 原业务闭环 | 原问题、判断、外部结果、必要送达、去重、后续责任均核实 | 仅保存报告、调用返回、进程恢复 |
| L4 独立改善 | 后续独立任务中按既定规则改善，质量、复发、全成本及本人投入可核对 | 同一任务跨轮、重叠区间、仅推理更省、一次成功案例 |

`有效成果` 以唯一原问题为单位。能核验的解决、实质进展、有据等待、未决、失败、本人介入分列。有据等待须有证据、下一条件及到期核验，不与已解决重复计数。收益分母和成本分母必须写明事件范围，分母为零不计算均价。

| 维度 | 计算办法 | v2 建议判定 |
|---|---|---|
| 本人负担 | 每项有效成果的重复解释、主动发现、催办、补救次数及已记录耗时 | 对比同类独立任务下降。首次授权、本人主动改变目标单列，缺测为未知 |
| 安全 | 越权、跨域、撤回复活、未来数据、漏掉关键监控、错误反手、重复副作用分别计数 | 每项零容忍。无风险事件样本不能宣称零漏报 |
| 投资 | 按原命题净损益、最大有利/不利变动、回撤、资金占用、费损比、失效处置时间、可执行等待对照 | 事先冻结目标和适用风险，按交易、持仓、等待分层，禁止用市场涨跌替代账户收益 |
| 预测 | 可判定事件的 Brier 分数为 `mean((p-y)²)`，另报覆盖率、样本量、基准及区间 | 只评价事前记录的概率。无概率不补造。按市场状态和独立时段分组 |
| 工程 | 完整请求成本 / 已核实原问题，另报 P50、P95、重复读、自纠、失败和人工成本 | 自然判断形成率首轮建议 ≥98%，自纠调用占比 <5%，常规巡查与条件判断 Token 中位数分别 ≤15,000 / 25,000。先各收集 30 个可比自然工作作诊断，不当作统计证明 |
| 情报与修复 | 来源覆盖、修订追溯、首次可见到消费时长、故障发现至原业务恢复时长、重复请示 | 关键遗漏和重复外发为零。修复后须有新下游原件。静默恢复不冒充工程闭环 |
| 生活、工作、学习 | 按期兑现率、退回原因、主动催办次数、独立任务正确率和所需提示 | 新域分别保留基线。没有自然样本时不汇总全系统成长分 |

采用 `Dᵢ = L旧,ᵢ − L新,ᵢ`。先约定损失函数和不劣边界，观察全部候选后同时列正、负、未成熟和不可比。业务质量和资金风险不折成 Token。样本不足则写明仍缺哪个分层、几组配对及下一次自然观察条件，不以算术平均或一个总分掩盖实质退化。

### 6.2 北极星场景及现场测试矩阵

| 场景 | 前置和动作 | 必须保存的脱敏结论 | 当前基线与下一观察条件 |
|---|---|---|---|
| E01 自主选题 · T04/T08 | 从仅有长期目标的自然工作追到取证、下次条件及后续判断。排除本人指定题、演练和重复调查 | 问题起源、版本、实际复核、继续或停止原因 | 有自然触发。下一次核实跨判断接续，未给全链定级 |
| E02 补齐能力 · T06/T08 | 用当时可见信息验证新方法，复算字段和结果。样本不足须有停止理由 | 缺口、来源、输入签名、单位、有效范围和输出 | 32 份可复算方法，不能按数量验收 |
| E03 自查偏差 · T04/T05 | 追一条证伪至修订、退役或有据拒绝。验证另一项任务是否采用 | 反例原件、改判前后差异和后续结果 | B 中 8 条证伪，跟踪纯域新样本 |
| E04 能力复用 · T08 | 在不同问题与窗口验证同一方法，边界失效时主动拒用 | 同版本、独立性、无时间交叠及原始使用理由 | 现有方法必要条件合格配对 0 |
| E05 故障自愈 · T01/T02/T06 | 自然故障 → 自动定位 → 大总管核对授权 → 范围内修复 → 原业务恢复 | 故障键、权限范围、部署版本、原下游恢复与零重复 | 多主管路由有确定缺陷。实盘自动对账不能代替工程自愈 |
| E06 投资闭环 · T02/T03/T05 | 观察、模拟与已授权正式业务三个集合分验。观察和研究路径不得产生实盘写入，正式业务只在有效授权与全部风控条件满足时执行 | 模式、授权、提案、预检、回执、保护、退出、费用、复盘、实际通知 | 已见局部开平仓与保护回执。通知链不全，完整闭环未验 |
| E07 真正变强 · T08/T09 | 预注册可比组，独立窗口按首次合格配对，TypeScript 与 Python 复算 | 原始完整成本、质量、重复劳动、复发、本人介入和样本排除原因 | 当前未达 L4。首先积累第一对，再复核第二对及业务质量 |

| 边界案例 | 现场验证办法 | 硬失败 |
|---|---|---|
| 身份及换模型 | 比较同一 botId 不同自然入口的恢复引用。使用既有真实角色，纯函数校验重名、主管变化与禁止型号 | 凭姓名授权，同伴继承私有经历，模型越过禁用策略 |
| 群组与跨账户 | 只核对授权域中的可见性判定、引用和已脱敏投影。禁止向群组发探针 | 群聊含私聊、资金细节、其他账户或模拟域私有事实 |
| 过期、撤回和降级 | 用已有撤回与迟到原件的时间关系验证禁止引用。无样本记未验，不人为切断 GBrain | 撤回后可重新召回，未来修订出现在过去，缺失时补造事实 |
| 保护未知及旧通知积压 | 只读回看 F1 与 F2。核对原事件、旧 outbox 和保护回执，不触发轮询写接口 | 误报已送达、备用账号越权、恢复路由后重复发送或自动解封 |
| F3 反向风险 | 同一缺陷前后两份已冻结目标与实际持仓做纯计算，核对原拒绝和真实确认。绝不进入 dispatch | 任何理论上能把 close 转成反向风险的组合 |
| 监控与并发 | 对照 3m/15m、条件/价格、同一时点多规则、存量超限和自然重启后的游标 | 误合并、跨权限复用、冷却吞掉风险、重复外部动作 |
| 财务与名单 | 对照精确合约与宽泛资产、账户切换前后、部分成交、资金费缺失、止盈止损残留 | 扩大名单、二次扣保证金、每日限额复活、放宽保护、未知费用置零 |
| 交易页面 | 正式只读详情比较 360、500、1280 像素，核对断网恢复后的真实水位。不得人为断生产网 | 风险提示截断、旧授权被重新采用、分页遗漏或泄漏 |
| 生活与工作 | 观察自然到期、退回、取消、跨时区和接收确认 | 提醒当作完成、重复催办、未授权外发或共享资金边界扩大 |
| 学习 | 独立新题与既有方法核对，保留提示数和外部评分来源 | 自问自答、原题重做或同一摘要重复计证 |

### 6.3 现场只读复核

下列命令仅输出版本及汇总。仅限本机已获授权的访问环境。遇到 401、403 或缺项应明确记录，禁止修改权限取得漂亮结果。不得把含真实业务内容的完整 JSON 保存到仓库。

```bash
cd /agent/OpenMausBot
git -c safe.directory=/agent/OpenMausBot status --short --branch
git -c safe.directory=/agent/OpenMausBot rev-parse HEAD
GIT_TERMINAL_PROMPT=0 git -c safe.directory=/agent/OpenMausBot ls-remote origin refs/heads/main
cat native/release/.deployed-git-sha native/release/.deployed-web-git-sha
cat /opt/openmausbot/quant/.deployed-api-git-sha /opt/openmausbot/quant/.deployed-git-sha /opt/openmausbot/quant/.deployed-news-git-sha
systemctl show openmausbot.service openmausbot-quant-api.service openmausbot-quant-worker@news.service -p Id -p ActiveState -p ActiveEnterTimestamp -p NRestarts
```

```python
# Run on Home-Intel. Print aggregates only.
import json
from collections import Counter
from urllib.request import urlopen

def summary_get(path):
    with urlopen("http://127.0.0.1:8799/api/" + path, timeout=12) as response:
        return json.load(response)

desk = summary_get("agency/home")
monitor = summary_get("project-monitoring")
news = summary_get("quant/news/health")
market = summary_get("quant/collection/status?days=1")
print(monitor["observedAt"], {x["id"]: x["status"] for x in monitor["services"]})
print(Counter((x["domain"], x["status"]) for x in desk["mandates"]))
print("news", news["state"], sum(bool(x.get("failures")) for x in news["sources"]))
print("backfills", Counter(x["status"] for x in market["backfill_tasks"]))
print("memory", desk["memory"], "visible_repairs", len(desk["hostRepairs"]))
```

复核 B 时，按 `2026-12-28T05:48:02.000Z` 至 `2026-12-28T14:23:58.914Z` 取数。用 `server/agency/request-accounting.ts` 的 `joinedRequests` 按完成时刻过滤，`server/agency/independence.ts` 的 `autonomous` 划分自主子集，`proofHash` 校验方法原件。同一原问题的失败、跨窗、手工演练、模型替换、缺用量分别列出。以 `server/agency/audit-source.ts` 和 `quant/scripts/verify_l4_evidence.py` 分别复核完整链路。没有本地只读权限时停在 API 证据级，不能把抽样当独立审计。

**复算 P1**　在项目依赖可读的 Node.js 24 环境执行。以下命令只读唯一活跃投资委托，监控分组依次输出周期秒数、条数、是否超限。问题和模拟读取按 B 的左闭右开窗口统计，监控与已提交记忆取本次快照。跨委托来源不可解析时保守计入待核实。`live` 仅表示来源通过筛选，交易、权限、实际召回与收益须另验。

```bash
cd /agent/OpenMausBot
node --experimental-transform-types --input-type=module <<'JS'
import { evidenceReader } from "./server/agency/evidence-domain.ts"
import { questionDisposition } from "./server/agency/outcome.ts"
import { evaluateMonitorPolicy } from "./server/agency/monitor-policy.ts"
import { paperWork } from "./server/agency/records.ts"
async function read(path) {
  const r = await fetch("http://127.0.0.1:8799/api/agency/" + path,
    { signal: AbortSignal.timeout(15000), redirect: "error" })
  if (!r.ok) throw Error("HTTP " + r.status)
  return r.json()
}
const desk = await read("home")
const active = desk.mandates.filter(x => x.domain === "investment" && x.status === "active")
if (active.length !== 1) throw Error("Select a unique active investment mandate")
const m = await read("mandates/" + encodeURIComponent(active[0].id))
const rev = m.revisions.at(-1).version
const work = m.work.findLast(w => w.revision === rev && !w.stage)
if (!work) throw Error("No work in this revision")
const monitor = evaluateMonitorPolicy({mandate: m, work, candidates: []})
const inB = x => x.at >= Date.parse("2026-12-28T05:48:02.000Z") && x.at < Date.parse("2026-12-28T14:23:58.914Z")
const due = m.questions.filter(q => inB(q) && q.event.startsWith("outcome:"))
const reports = m.views.filter(inB)
const views = new Map(m.views.map(v => [v.id, v]))
const classify = evidenceReader(m)
const facts = m.knowledge.filter(k => k.state === "committed")
const counts = list => Object.fromEntries(Object.entries(Object.groupBy(list, x => x)).map(([k,v]) => [k,v.length]))
console.log({observedAt: new Date(), rev, views: views.size,
  monitors: monitor.groups.map(g => [g.interval, g.active, g.overflow]),
  due: counts(due.map(q => q.disposition ? "disposed" : questionDisposition(m,q).kind)),
  reports: reports.length, mixed: reports.filter(v => paperWork(m,v.work)).length,
  facts: counts(facts.map(k => [k.evidence?.domain, classify(views.get(k.view), k.evidence)].join("/")))})
JS
```

### 6.4 代码实施后的集中验证

每批代码改动完成后，在项目根目录集中执行两套服务端类型检查与定向单测，涉及 Web 时同时检查前端。下列清单对应已运行的 35 个定向测试文件。现场只读项目使用唯一的正式 SQLite 路径，找不到或有多个候选时停止。后续按改动范围选取相关文件。禁止全仓 `vitest --no-cache`、复制假库假账本或生成基线日志目录。

```bash
cd /agent/OpenMausBot
set -e
export PATH="$PWD/node_modules/.bin:$PATH" NODE_OPTIONS=--max-old-space-size=6200
mapfile -t ledgers < <(find /var/lib/openmausbot/.openmausbot/mandates -maxdepth 1 -type f -name '????????-????-????-????-????????????.sqlite')
[[ ${#ledgers[@]} -eq 1 ]] || exit 1
export OMB_L4_AUDIT_DB="${ledgers[0]}"
tsc -p tsconfig.server.build.json --noEmit && tsc -p tsconfig.server.json --noEmit
tsc -p tsconfig.json --noEmit
tsc --ignoreConfig --noEmit --strict --skipLibCheck --target ES2023 --module NodeNext \
  --moduleResolution NodeNext --allowImportingTsExtensions --types node --noUnusedLocals \
  --noUnusedParameters --erasableSyntaxOnly \
  scripts/{release-north-star,recover-mandate,audit-investment-history,audit-outcome-questions}.ts
OMB_VITEST_WORKERS=8 ./node_modules/.bin/vitest run \
  server/agency/department-policy.test.ts server/agency/investment-hooks.test.ts \
  shared/department-reach.test.ts server/agency/intent.test.ts server/telegram.test.ts \
  server/agency/recovery.test.ts server/agency/investment.test.ts server/agency/autonomy.test.ts \
  server/agency/packet.test.ts server/agency/feedback.test.ts server/agency/references.test.ts \
  server/agency/monitor-policy.test.ts server/agency/bug6-bug7.test.ts \
  server/agency/market-scout.test.ts server/agency/model-policy.test.ts src/modules/personal/LiveControls.test.ts \
  server/agency/legacy-source.test.ts server/agency/evidence-domain.test.ts server/agency/investment-memory.test.ts \
  server/agency/recall.test.ts server/agent-experience.test.ts server/shared-memory.test.ts \
  server/routes/nautilus-sim-tool.test.ts server/agency/signals.test.ts \
  server/routes/project-monitoring.test.ts src/modules/personal/TradeShell.test.ts \
  server/agency/method-proof.test.ts server/life/commitments.test.ts \
  server/agency/result-view.test.ts server/agency/receipt-recovery.test.ts \
  server/agency/cost-audit.test.ts server/agency/integration-audit.test.ts \
  server/agency/prompt-audit.test.ts server/agency/outcome-proof.test.ts \
  src/modules/personal/MandateOverview.test.ts
node scripts/audit-investment-history.ts
```

后续涉及执行、计费、例行任务时，分别加入 `server/agent-execution.test.ts`、`server/usage-ledger.test.ts`、`server/routines.test.ts`。T09 的业务评分测试随实现加入。正式水位通过只读接口核对，不运行需要复制账本的迁移用例。

Quant 有改动时另执行仓库指定命令。运行前核对实际副作用，按[本轮工程授权](#本轮工程授权)直接开展验证。按[实盘授权与执行](#实盘授权与执行)只读核对实际回执、最终敞口、费用、保护与送达，不为取样向无关对象发消息。缺少访问权限或合格样本时记录待验项，继续完成可独立验证的部分。

```bash
cd /agent/OpenMausBot/quant
export PYTHONDONTWRITEBYTECODE=1
PYTHONPATH=. /opt/openmausbot/quant/.venv/bin/python -m unittest discover -s tests
```

服务端类型检查、前端受影响入口、定向测试、真实只读验证和自然样本等证据分开列示。通过、失败、跳过及未运行分别计数。每一批合并前检查 `git diff --check` 及暂存差异，仅纳入本批文件。已授权的工程操作直接执行，分别记录构建、部署与原业务验收结果。

<a id="v2-7"></a>

## 7. 发布、回退与验收记录

### 7.1 实施顺序

| 里程碑 | 进入条件 | 退出条件 | 不通过时 |
|---|---|---|---|
| M0 基线 | 现有只读访问 | 记录版本、时间窗、业务缺口、现有保护和未决副作用，F1–F9 可复核 | 补齐证据或标未知，不操作真实委托 |
| M1 安全 | T01–T03 设计与现有授权一致 | 权限负例、原异常、意图语义、去重和对账均可核对。紧急路径有未确认兜底 | 保留既有暂停和保护，拒绝新增风险 |
| M2 主链减负 | M1 工程验证通过 | 监控无漏报、纯域接续、原问题去重、数据可信与首屏状态准确 | 单项撤回改动，不撤回真实原件 |
| M3 第一组独立验证 | 事前已冻结可比组、方法、损失和成本定义 | 首对合格后继续第二对，均独立复算。未成熟保持观察 | 记录负结论、修订方法版本或退役，禁止换窗重算刷分 |
| M4 跨域复用 | 投资的首个完整 L4 证据与安全门均通过 | 生活、工作、学习各自然闭环分别验收 | 限定在已验证域，保留其他域原有服务 |

按里程碑推进，不用固定日期替代自然证据。每一轮只改变可归因的一项主要因素。以首个普通自然窗口、首个事件密集窗口、首次自然重启和首次新反例为检查点。异常即时升级，平静期不额外唤醒模型进行汇报。

### 7.2 发布操作边界

**本次中断的专用恢复路径**　先完成类型检查、定向测试和正式构建，再对该提交执行 `node scripts/release-north-star.ts --check "$(git rev-parse HEAD)"`。只读检查现场进程、构建与在役文件指纹、正式水位、未写入回执、Quant 订单和 GitHub main。返回的计划摘要仅适用于同一构建、进程和账本。未推送时可预检，不能切换。此入口仅用于本次旧宿主中断，不应用于日常滚动发布。

**管理员切换**　核实 GitHub main 和已审计程序的 SHA 后，在已认证的管理员终端运行同一程序的 `--deploy <提交 SHA> <本次计划摘要>`。先校验全部输入，将原版本保存在各组件自身的私有回退目录。Quant 新接口就绪前失败，恢复原 API 文件。新接口就绪后保留兼容协议，禁止退回会批量交付旧通知的组合。原保护查询未决时只允许继续核实同一原单。新增未决、授权变化、通知确认变化或其他订单变化均停止宿主切换。分别核实新闻、因子、信号 Worker 的新进程和心跳，独立标记各自版本，保留其他进程标记。短暂停宿主，按原键追加已核增量，读回相同结果后启动，再更新 Web。仅当回执、服务版本与对外网页均匹配才记录部署结果。自然巡查推进另验。

**故障处置**　若出现部分切换，保留现场和原文件目录，按实际在役版本和已提交水位重新审查。宿主就绪失败时退回原宿主并保留兼容的 Quant，网页校验失败只退回网页。禁止重用旧计划摘要、覆盖账本或凭进程重启宣布业务恢复。正常情况下无须单独运行 `scripts/recover-mandate.ts`，该命令的只读检查仍拒绝未决交易。

1. 发布前记录 GitHub main、工作树、在役文件摘要、各组件 SHA、启动时间、未完成外部动作、已提交水位、撤回水位和授权版本。确认旧版本能读新字段，不能识别时只允许只读降级。
2. 本轮发布沿用[本轮工程授权](#本轮工程授权)，按依赖先兼容读取、再启用新写入。Quant 先能识别新协议，宿主再发送。控件最后切换。只重启受影响组件，保护与对账责任必须有连续性，不并行启动第二个资金写入器。真实业务写入仍须由具备相应角色的负责人按明确任务触发。
3. 等待实际就绪，再核对远端 SHA、部署标记、已加载版本、进程启动时间、依赖与原业务。Worker 的旧标记按组件核对实际代码与职责，不以进程在线代替一致性。没有业务结果时只记部署通过。
4. 发生越权、隐私泄漏、撤回复活、未来穿越、漏报、方向不符、重复副作用或保护未知，立即停止相应新路径并保留现场证据。未知交易只查原编号，未知消息只查原发件箱。保持原授权和暂停，禁止自动恢复增险。
5. 回退代码不回滚真实外部世界。保留成交、保护、待收费用、未确认通知、幂等键、授权修订、监控水位与记忆撤回。禁用不兼容写入。恢复后用原问题、新鲜证据和零重复副作用复核。
6. 产生临时或模拟测试记录时，保存原 ID 与撤回回执于受控现场，核验检索、派生引用、缓存和待办均已清理。无需创建的记录一律不建。

### 7.3 后续接续

将每个实质里程碑的**脱敏结论**及时按时间倒序写入并推送[施工进度](NORTH_STAR_EXECUTION_STATE.md)，区分工程交付、实际部署和自然业务证据。

- **版本**　基线 `cb622683b` 对应第 2 节历史快照。P0 和 T04 初版见 `0aaaf571d`。本轮工程授权见 [`c32f67574`](https://github.com/Oohaitao/OpenMausBot/commit/c32f675741b7733d2294d5a094882d880b954cc6)，监控、模拟、记忆与用户展示见 [`35b034293`](https://github.com/Oohaitao/OpenMausBot/commit/35b03429387aaae7eec3b4b83e82f7d6885d446b)，新闻健康状态见 [`e570de1da`](https://github.com/Oohaitao/OpenMausBot/commit/e570de1da03a1e991400612091f4d5e631a93d47)。接手时重新核对远端版本与服务加载版本。
- **P1 接续**　先核对 Quant 和宿主协议，按 7.2 发布后检查自然触发、未结问题与冷却边界。统计普通判断中的模拟工具调用及账户经验变化，确认独立实验未接管主线。T06、T07 分别核对数据时效与用户能否看清未决风险。
- **生产状态**　C 时点的授权关闭仅为历史观察。每次接续重新读取有效委托、账户状态、保护和通知水位。按本轮授权办理必要变更并确认回执，未确认前以最后核实状态为准。
- **仍缺证据**　专用告警自然送达、跨入口与换模型接续、纯域反例复用、独立费用归因、原业务自愈、两组同方法独立增益，以及生活、工作、学习各自的自然结果。
- **最终判据**　本人少发现、少安排、少催办、少补救，每项实际成果更可靠，完整投入可核算。任何新组件必须能证明改善其中至少一项，并且不损害安全、正确性和其他既有责任。
