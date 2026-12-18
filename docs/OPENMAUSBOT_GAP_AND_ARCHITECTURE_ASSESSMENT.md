# OpenMausBot 交易流程审查、架构升级与未完成功能评估

**我的判断是，现有系统适合做个人交易研究、只读观察和生活协作，暂不适合作为无人值守的实盘决策系统。** 研究、风控和订单回执已有可用基础。最值得改变的地方，是把“定时请两个模型作答”改成“有新机会才计算目标仓位，有风险变化就立即处理”。即使所有模型同时不可用，系统仍要知道自己持有什么、有哪些订单在途、保护是否有效。

**建议从三个方面改变交易流程。**

1. **交易事实必须一致。** 先统一时间窗口、冻结输入与回执。在一个 Binance BTC 的 24 小时观察样本里，37 个入场提议中 19 个被止损边界拦截，3 个提议与执行能力不符，15 个没有对应的周期完成记录。这些是内部观察记录，不代表实际委托或成交。应查提议与执行条件为何不一致，保留现有止损和风险限制。
2. **AI 离开每个周期的必经路径。** 交易策略先给可复算的方向、时效和扣费后依据，组合风控统一计算可承受数量，执行端只处理目标与实际仓位的差额。AI 主要负责研究、找反例、处理分歧、复盘及向用户解释。去掉一个无独立信息的模型步骤，比再加一个投票者更有价值。
3. **保护与对账优先于寻找新机会。** 只要实际持仓、委托或保护状态不明，就先核实原订单。风险降低、保护核对和必要的通知不能排在研究、分析、消息生成之后。即使没有开仓机会，风险管理也要持续。

OpenMausBot 是个人自用的生活交易助手，**简单易用是唯一设计原则**。用户日常只需要问“持有什么、为什么没动、下一步是什么、是否需要我处理”。Web 保留研究证据、明细和设置。下文为设计评估，本次没有改动程序、配置、业务数据或交易授权。

[源码版本](#1-本次审查的代码) · [交易异常](#2-交易异常与证据) · [建议的交易架构](#3-建议的交易架构) · [修复优先级](#4-先解决五件事) · [未完成功能](#5-未完成功能清单) · [工程取舍](#6-现有系统的工程取舍) · [实施与验收](#7-实施顺序和一次集中验收) · [原计划映射](#8-旧计划如何处理)

## 1. 本次审查的代码

| 核对对象 | 结果及对评估的影响 |
|---|---|
| 个人项目 | Windows 当前工作区、GitHub `Oohaitao/OpenMausBot:main` 和 Home 源码均为 [`4c7dd750f2`](https://github.com/Oohaitao/OpenMausBot/tree/4c7dd750f26cc09b93939367d085685cbea8a193)。核对时本地无未提交业务改动。交易后端最后一次源码变更为 [`9745122c63`](https://github.com/Oohaitao/OpenMausBot/commit/9745122c63e000ed306cb2131e01f4a269bce937)。正文源码链接固定在评估提交。 |
| 本地更新的上游 | 本机在 12 月 18 日 13:21 拉取的 `upstream/main` 从 `7272536473` 到 [`bb2e2eed40`](https://github.com/milind-soni/OpenMausBot/compare/7272536473671d58babe5bc4b557d2dd73ef65c4...bb2e2eed403203a5ec3e2570ddb29f417307e3e0)，与查询时官方上游一致。该段更新涉及通用宿主、用量和驱动等 210 个文件。上游树不含本项目的 `engines/alpha-x/backend`、`src/modules/quant`。拉取上游引用不会替换个人版运行代码。合并时应复核任务中断、额度和重启兼容，不应期待上游直接解决下文的交易问题。 |
| 实际运行产物 | 将个人版后端纳入 Git 的 203 个非测试 Python 文件按相对路径排序、统一换行，对比 Windows、Home 源码和 Home 部署目录，三份合并 SHA-256 都为 `3e70150248950cf651f108ea3a290d86fae13d472a000e109149aa7ec4262dbd`。这说明所比对的文件内容一致，不能证明外部旧进程也已切到新代码。 |
| 旧调用方 | 仅用本地 Alpha-X `48e41c64` 的 `backend/services/trading_engines/adaptive_worker.py:90–98` 和 `trading_plans/plan_service.py:194–198,240–266` 解释历史窗口号与组合传递差异。没有取得所有外部进程的版本证明，不能仅凭键格式认定某台机器正在执行该提交。 |
| 证据范围 | 新加坡时间 2026-12-18 13:00 后读取 Home。固定窗口为 **12 月 17 日 13:00 至 18 日 13:00**，含开始时刻，不含结束时刻。其余为当时快照或已注明的历史验收。GitHub Issues 关闭，范围按个人版需求与仓库记录核定。未运行项目测试、启动交易、修改服务或触发模型。 |

**需修复** 表示观察到故障或明确不一致。**部分完成** 表示仍缺业务步骤。**待证** 表示已有实现但缺合格样本。**外部限制** 和 **延后或取消** 另列。对生产现象、静态代码风险和建议采用不同的判断依据。

## 2. 交易异常与证据

### 2.1 从 480 个理论时段追到每一类去向

以下是原有内部观察数据，不能当作实盘成交表现。时间桶、尝试、提议、完成事件分别计数。

| 观察对象 | 复核结果 | 判断 |
|---|---|---|
| 480 个三分钟理论时段 | 453 个时段有旧格式完成键，27 个没有 | 完成键覆盖率 94.4%。这是相对于时间网格的覆盖率，非订单执行成功率。 |
| 27 个没有完成键的时段 | 15 个有入场提议。11 个只找到带可核验窗口的失败分析请求，合计 82 次。另 1 个有 WAIT，按原决策运行号追到前一个时间桶的完成记录 | 三类互斥。15 个缺终态提议的下游去向仍需查原执行事件。另 11 个没有查到成功分析，不能认定已经做过交易判断。 |
| 37 个入场提议 | 34 个 market，其中 19 个落入 `stop_loss_boundary`、15 个缺终态。3 个 `market_or_limit` 均落入 `UNSUPPORTED_LIMIT_ENTRY` | 19 次真实风控记录均为拒绝。37 个提议里没有已证实的成功开仓。拒绝本身可能完全正确，先核对提议时可见价格、距离、杠杆和执行时价格。 |
| 208 次分析失败 | HTTP 409 共 185，502 共 9，断路状态 6，网络错误 5，超时 3 | 185 次集中在 25 个时段，每个时段都出现过不同快照。其中 110 次所在窗口有更早启动且最终成功的分析，102 次位于上述 15 个缺终态提议的时段。两组有交集。 |
| 48 次决策失败 | 尝试记录显示 43 次额度限制、4 次传输结果不明、1 次超过截止时间 | 传输未知先查原任务。额度恢复后只计算仍有效的新机会。过期的提议不能作为交易重试。 |

**一条等待被记到了上一窗口。** 12 月 18 日 12:21:32 保存的一条完成记录，旧键指向 12:18，但所关联的决策请求按 `market_asof` 属于 12:21。按原运行号关联，331 个 WAIT 中 330 个时间桶一致，1 个相差整整一个周期。只按桶连接会把这条已完成的等待误报为丢失。应在认领时确定一个窗口，后续使用同一个截止时间。跨窗结果保留供审计，禁止回填为下一窗的实时决策。

**409 应从请求产生处排查。** [旧分析兼容入口](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/professional-task.ts#L144-L161)按交易场所、标的和截止时间产生任务号。[接收端](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/bot-api-host.ts#L454-L473)发现同号摘要改变时拒绝执行，过期请求也可能返回 409。185 次均能关联同窗口内更早且快照不同的请求。现有证据支持优先处理同窗重复提交，缺少逐条响应正文时不能认定每一条都因摘要冲突，也不能按 185 次模型计费。保留原幂等约束，修正产生重复请求的一侧。

**资金信息缺失也影响入场提议。** 按原始请求重新检查，368 条成功决策的上下文均缺少有效的 `portfolio`，包含 331 条等待和 37 条提议。19 条风险拒绝证明下游做过独立风控。模型看不到组合与执行端没有资金检查是两种不同的问题。优先把可用资金、已有敞口、有效风险预算和可选动作作为同一次判断的输入，避免模型自行假设。

### 2.2 为什么“完成了 453 次”不能用来衡量交易能力

固定窗口内，一个账户的 Binance BTC、3 分钟内部观察周期共有 453 个不重复的完成事件，434 个 WAIT、19 个 BLOCKED。按 [原始请求还原与分类](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_plans/cycle_evidence.py#L95-L192)逐条处理，结果如下。这里使用引擎内部历史事件 `SHADOW_CYCLE_COMPLETED`，仅用于核对存量记录。

| 原因 | 当期完成事件 | 同一时段取得的较早周期 24 小时结果 | 能否评估主动择时 |
|---|---:|---:|---|
| 缺决策时资金快照 | 331 | 399 | 否。不能用今天的余额代替当时的组合 |
| 未选中策略 | 52 | 26 | 否。只可研究候选覆盖与筛选 |
| Agent 未能完成判断 | 48 | 0 | 否。归入执行故障 |
| 风控拒绝 | 19 | 41 | 否。单独核对风险约束 |
| 当前执行方式不支持 | 3 | 4 | 否。检查提议与执行能力是否一致 |
| **合计** | **453** | **470** | **两组中 `judgment=true` 各为 0** |

- 左列按完成事件的 `available_at`，右列按成熟报告的 `fetched_at`。右列来自更早的判断，两个分母不能直接比较改善率。若按结果窗口截止时间 `cutoff` 统计，同一时段是 468 条。[成熟处理](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/native_reflection.py#L984-L1036)明确把它们标为反事实行情变化，未计算实际盈亏。
- 331 个缺资金快照的周期关联到 331 条分析和 331 条决策完成记录。角色表合计记录 **17,660,623 个输入 Token 和 1,208,006 个输出 Token**。这是已登记的工作量，可能含缓存，不能直接换算账单或声称可全部节省。最先减少的是相同缺口反复进入昂贵决策的次数。
- 按当前 3 分钟设置展开 480 个理论时段，按旧序号换算的唯一完成窗口有 453 个。[现有缺回执查询](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_plans/cycle_evidence.py#L20-L57)识别出 15 个有入场提议的未完成窗口，均落在 27 个差额中。其余 12 个按原始请求分为 11 个仅见失败分析的时段和 1 个跨窗错位，见第 2.1 节。提议不代表已下单，不能把 27 个都算丢单。
- 新实现[按窗口认领并保存组合](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_plans/shadow_cycle.py#L124-L198)，[写入完成事件](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_plans/shadow_cycle.py#L240-L282)。本次 453 个键均为旧序号，均无顶层 `capital_status`。缺字段本身不足以认定缺资金，331 是复核请求后的分类。结合[上次交接记录](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/docs/CORE_ARCHITECTURE_REMEDIATION_PLAN.md#L217-L220)，应先查仍在写的调用方。仅凭键格式不能判断对端进程身份。
- [现有内部入场逻辑](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_plans/shadow_plan_creation.py#L45-L70)只接受即时成交的 market 意图。应在生成提议时说明可用方式，保留拒绝原因，不能把不支持的限价意图擅自改成市价。

### 2.3 任务恢复和版本记录有两个盲点

**一个任务在三处会留下不同记录。** 量化角色的每次尝试、Node 受理的专业任务、交易窗口的最终事件分别回答“调了几次”“接了几件事”“这个周期发生了什么”。

| 固定窗口内的口径 | 结果 | 不能据此推断的事 |
|---|---|---|
| PostgreSQL `agent_runs.started_at`，按 UTC 解释 | 分析完成 462、失败 208，决策完成 368、失败 48。256 条失败均无错误正文，计数字段为 0。 | 不能认定有 256 次独立供应商故障，或失败都免费。该表仍有错误类型和部分上游回执。 |
| Home 线程登记中的专业任务，按接收时间去重 | 961 个不同任务。903 完成、55 失败、3 仍为 running。失败中 43 次决策与 3 次复盘为额度限制，剩余 9 次为原生执行或时限问题。 | 不能把 43 次直接对应到上一表的任意 43 条，需按任务号关联。903 份完成记录有路由和用量，均未保存供应商确认的实际模型。 |
| 全部保留线程的快照 | 共 4 个分析任务已过截止时间仍为 running，含本窗口 3 个。四次受理后约 7.8、8.0、16.6、17.2 秒出现主服务停止记录，均缺完成时间。 | 时间相近提示要查发布中断，尚不能认定每一条的根因，更不能推断四个模型仍在运行。 |

[专业任务状态读取](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/bot-api-host.ts#L336-L370)能在查询时识别无在途执行的旧任务，[专业回执](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/professional-task.ts#L408-L440)已区分选择、路由、实际模型和未知用量。建议在原启动恢复路径复用同一判断，保留待确认卡片、已在执行及有迟到结果的任务。先对账，再决定是否可以重试。不要仅因超时批量判失败或改库。

**发布记录落后于产物。** Home 的 Web 和 Node 正式目录与当前构建目录逐文件相同，最近源码变更为 `4c7dd750f2`，发布目录内三个版本标记仍指向 `9649f7c48f`。Python 标记 `9745122c63` 至评估基线没有后端源码差异。现有证据可确认目录一致，无法单凭旧标记还原每个产物来自哪次构建。沿用发布步骤，切换并核对成功后再写各组件来源提交、摘要和上一版位置。仅文档提交不触发业务发布。

### 2.4 运行中、能写入、产生结果要分开看

| 对象 | 本次只读证据 | 判断 |
|---|---|---|
| 服务 | 主应用、Edge、量化 API、记忆、行情、新闻、研究、信号 8 个单元均为 active。Home 的 openmausbot 服务列表未见独立的因子、匹配、周期和风控运行单元。 | 不据此停旧调度，也不能推断外部风控失效。按写入来源、最后成功游标和风险心跳交接。 |
| 信号 | 取样时心跳约 12 秒，错误标记为否。按[实际写连接](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/signal_workbench.py#L152-L180)只读检查，三个业务表均可读，均无 INSERT 或 UPDATE。三表记录数均为 0。 | [健康判断](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/service_health.py#L57-L86)主要依赖心跳和错误。没有触发时，[写状态和写触发事件](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/signal_runtime.py#L168-L195)可走不同分支。可刷新状态不能证明能保存规则。 |
| 研究与审批 | 可见 2 个账户共 83 个研究作业，30 完成、52 失败、1 取消。36 个 Python 实验中 28 完成、8 失败。保留 1 条研究计划且关闭。 | 均为累计快照。作业、实验、策略、验证是不同对象。历史失败率不能代替当前版本的成功率。计划关闭是使用选择。 |
| 研究失败 | 52 个失败中，未取得进展、超 Token 预算各 11，模型失败 7，预算耗尽、源码缺失、专业任务失败各 5，取消、模型超时、原生执行失败各 2，HTTP 413、能力输入不兼容各 1。 | 先处理同输入反复无进展、重复上下文和不可复用产物。2 条带取消错误码的失败和 1 条终态取消分开核算。 |
| 独立研究 | 15 份支持均为同窗口研究回放，另 5 份美股代币报告拒绝。20 份均明确记录为非独立。55 条暴露记录中，美股未来留出、加密复盘留出预约均为 0。 | 已有[两类预约](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/validation_exposure.py#L80-L208)和[到期派发](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/research_jobs.py#L464-L481)。尚无从预约到首次独立结果的现场证据。 |
| 记忆与宏观 | 量化私有记忆 1,048 条，其中 1,033 条暂定、15 条支持，均有 GBrain 引用。宏观报告累计 75 份，生态记忆出箱 83 条均已送达。 | 引用、送达、检索命中、实际采用、改善结果各自计量。报告与出箱分母不同。新闻的历史 503 不能直接描述为现在全面不可用。 |
| 生活与沟通 | 13 位助手、4 个协作房间共 17 个绑定，均与原线程一致。6 个独立 Bot 在线，0 条待处理投递问题。两个日程均未启用，17 个绑定主动通知均关闭。 | 日常问答和交付可用。当前没有连续提醒样本，不能证明周期日程长期无漏报。尊重现有关闭选择。 |
| 实盘范围 | Home [执行开关](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_engines/live_execution_gate.py#L18-L32)未开启。已启用的账户实盘授权和引擎执行日志记录数均为 0。 | 没有完整实盘成交和结算样本。仅描述本系统可见范围，不推断交易所全部账户。验收不得启用实盘、下单或降低风控。 |

### 2.5 对现有交易流程的逐段审查

| 环节 | 现有设计中值得保留的部分 | 不合理之处与处理建议 |
|---|---|---|
| 数据与候选 | [候选池](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/entry_candidate_service.py#L82-L124)已有资格、就绪状态、因子证据、信号时效和预约标识。 | **现场问题**。业务窗口、输入快照和任务重试没有稳定对齐。按有效信号变化触发增量计算，收盘数据要同时满足事件时间和当时可得时间。相同有效输入无需反复询问模型。 |
| 分析与决策 | [加密实盘周期](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_engines/live_cycle.py#L94-L172)已在无持仓、无候选时提前返回，也把组合给了模型。 | **结构问题**。选到候选后通常要串行完成分析和决策，策略信号剩余寿命被模型等待消耗。两位助手共用大量上下文，第二次回答不能充当独立统计证据。让可复算规则先完成普通判断，仅对新证据或分歧请求复核。 |
| 多标的排程 | [周期入口](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/shadow_cycle_worker.py#L66-L109)使用租约避免并发写同一账户。 | **代码风险**。按账户逐标的串行执行，每个标的在租约内经历推理。前一个标的耗时长会压缩后续标的机会，先处理者也可能先占预算。当前现场样本仅有 BTC，多标的影响尚未量化。按同一时点汇集候选后统一分配风险。 |
| 动作约束 | [提议类型](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_risk_review.py#L26-L31)和[决策结构](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_plans/decision_contract.py#L63-L85)能表示不同订单和管理动作。 | **已观察到不匹配**。当前[观察入口](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_plans/shadow_plan_creation.py#L45-L69)与[实盘入口](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_engines/live_cycle.py#L173-L199)仅接受 market 入场意图。按账户、场所、持仓状态向上游提供可选动作。区分策略上的即时成交意图与交易所用带价格边界的 IOC 实现，不可静默更改意图。 |
| 风险与仓位 | [前置风险判断](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_risk_engine.py#L92-L132)、[执行前归一化](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_engines/live_executor.py#L89-L142)与[组合上限](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_plans/portfolio_risk.py#L16-L47)覆盖不同职责。 | **结构问题**。保证金比例、杠杆、止损距离和最终数量在多处换算。组合止损项按数量乘价格距离累加，单看该式不含手续费和跳空。统一数量、成本与最坏可接受损失的计算，再按最新事实复核。保留策略准入与实时风险两个不同决策。 |
| 实盘提交 | [交易日志](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_engines/live_journal.py#L175-L215)先保存意图，[执行器](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_engines/live_executor.py#L241-L284)再向交易所提交，未知结果保留对账。 | **代码风险**。`SUBMITTED` 可在外部收到请求前落库。展示时必须区分本地预留、交易所确认、部分成交、订单终结与仓位受保护。任何一段失败都按原客户订单号查证，不能凭本地状态重发。 |
| 保护与对账 | [适配器](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_engines/live_exchange_adapters.py#L53-L66)成交后尝试保护，失败时保留成交事实。[恢复](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_engines/live_recovery.py#L110-L221)和[定期核对](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/live_reconciliation_worker.py#L53-L106)已独立存在。 | **待证风险**。成交与保护确认存在时间差，部分减仓后也要重新核对剩余保护数量。统计未覆盖数量和持续时间，首次保护失败立即走既有恢复路径，不只依赖定时扫描。保护不足时冻结新增敞口，保留已授权的减险路径。 |
| 归因与学习 | 周期、订单、成交及反事实数据各有独立载体。 | **代码可见缺口**。[实盘路径](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_engines/live_cycle.py#L218-L239)写 `journal_id`，[研究概览查询](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/strategy_research_history.py#L80-L93)只投影 `plan_id`，[分类器](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_plans/cycle_evidence.py#L155-L187)按计划标识判断 PLAN。单有订单日志的结果可能落为 UNKNOWN。补入执行引用和最终对账状态，不能把“有日志”直接计为成功。 |
| 双市场能力 | 两市场共享研究工具，保留产品日历、交易单位、结算和场所限制。 | **明确边界**。实盘调度查询只取 CRYPTO。[执行门](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_engines/live_execution_gate.py#L50-L58)和[日志入口](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_engines/live_journal.py#L175-L180)明确拒绝美股代币新增敞口。已有观察、研究与部分减险逻辑不能被描述为自动开仓可用。保留关闭状态。 |

**无需给每笔交易再加一个审批 Agent。**本窗口的主要问题为输入缺失、重复请求、动作不适配和终态缺口。额外一次模型调用不能恢复原资金，也不能证明交易所收到订单。独立复核应前移到策略研究和版本准入，成交后的事实以交易所回执为准。

## 3. 建议的交易架构

### 3.1 从目标仓位开始设计

如果重新设计，我会从一个问题出发。**给定实际持仓、在途订单、资金和风险预算，现在每个标的应当持有多少？** 系统应区分“状态未知”“不改变仓位”“目标降到零”三种不同答案。数据不足不能被解释成清空持仓，模型超时也不能被解释成正确看空。

**真正需要隔离的是时间和责任。** 研究按数据成熟推进，交易按有效信号和风险事件推进，保护与对账按成交和持仓变化推进。三条路径可以沿用现有进程与存储，无需再引入消息中间件或单独运行一套交易平台。

```mermaid
flowchart TD
  subgraph Study["研究和复核 · 慢速"]
    A["研究假设、冻结数据和成本"] --> B["独立复现、未见窗口、反证"]
    B --> C["可用策略版本与适用条件"]
  end
  subgraph Trading["机会与组合 · 受信号有效期约束"]
    D["行情、信号、组合快照"] --> E["筛选可交易机会"]
    C --> E
    E --> F["组合目标、风险预算与交易成本"]
    F --> G{"仍有可执行差额吗"}
    G -->|否| H["明确等待或拒绝原因"]
    G -->|是| I["按授权和最新风险复核，记录唯一意图"]
  end
  subgraph Position["成交、保护与对账 · 优先处理"]
    I --> J["交易所订单与成交回执"]
    J --> K["更新实际持仓，核实保护和未决订单"]
    K --> D
    K --> L["费用、资金费、结算与净结果"]
  end
  H --> M["复盘与只读解释"]
  L --> M
  M -. 仅合格结果进入研究 .-> A
  M --> N["Telegram 摘要与 Web 原始证据"]
```

### 3.2 一次交易应该怎样走

| 顺序 | 谁负责 | 必须产生的结果 | 何时停止或转向 |
|---|---|---|---|
| 1　核对已有风险 | 账户与订单对账 | 当前实际持仓、未决委托、保护覆盖、可用资金及各自观测时间。共享抵押品按真实资金来源去重。 | 账户状态未知时不加仓。先核订单与保护，不能等待新闻或模型回复。 |
| 2　冻结机会 | 行情和策略程序 | 一个窗口标识、信号标识、策略版本、市场与资金快照、配置版本、截止时间。 | 数据晚到、超时或不完整时记录具体缺口。旧判断不读取未来数据。新事实产生可追溯的新版本。 |
| 3　确定可执行范围 | 策略与交易场所适配 | 可选方向、订单意图、交易时段、最小数量、精度、价格边界、止损区间及最大持有期。 | 无可执行动作则说明原因。把 3 个不支持的提议挡在昂贵推理之前。 |
| 4　计算净优势 | 研究结果与成本模型 | 使用相同持有期和单位估算预期收益、费用、价差、冲击、资金费与不确定范围，保留来源。 | 无可比较证据或净优势不足时可继续观察，不产生新增敞口。模型置信度不充当胜率。 |
| 5　组合分配 | 确定性组合风控 | 所有同期候选在同一预算上比较，得到每个标的的目标数量。扣除已有风险、相关敞口、未决订单预占。 | 同方向信号不能重复消耗同一份保证金。若多个信号相互抵消，先计算净目标再决定是否交易。 |
| 6　生成差额意图 | 执行器 | 按实际持仓和已确认有效的在途增减量计算差额。数量按交易规则向下取整，复核价格、预算和截止时间。 | 目标没变且在途已覆盖则不再提交。反向时先核旧仓减到何种程度，不能把一次翻向看成普通加仓。 |
| 7　按实际成交保护 | 执行、保护与对账 | 同一意图只提交一次。部分成交立即按实际净仓核实保护。订单状态、持仓状态、保护状态分别保存。 | 结果未知先查原单。保护不足先减险和提醒，禁止增加风险。模型、Telegram 和研究作业不可阻塞此路径。 |
| 8　结算和学习 | 账本、复盘与独立验证 | 实际成交、手续费、资金费、真实净损益与反事实价格变动分开。结果与策略版本、证据和决策时间对齐。 | 缺费用标为待结算，缺独立样本不晋级。执行故障归入可靠性改进，不能写成盈利经验。 |

### 3.3 用一个例子说明目标仓位和成本

以下只演示线性合约的计算口径，全部数字均为假设，未使用个人账户参数。

- 设组合本次剩余风险预算为 10 美元，标的价格为 100 美元，止损距离为每单位 1.50 美元。假设每单位往返费用和滑点为 0.20 美元，不利跳空预留为 0.30 美元。则每单位预算占用为 2 美元，风险上限为 5 单位。还要取保证金、集中度、流动性和交易所限制中更小的上限。跳空可能超出预留，止损不保证最大损失。
- 若策略目标为 5 单位，实际已持有 2 单位，另有已确认有效的同方向订单剩余 1 单位，可考虑的增量上限是 2 单位。若在途结果未知，先核原单。此处不能再次按 5 单位开仓。
- 研究时若毛优势仅为每单位 0.15 美元，而往返成本已达 0.20 美元，则扣费后为负，前一步应直接停止。**可承受损失与值得承担风险是两个判断。** 计算真实收益时成交价已经反映的价差和冲击不重复扣，资金费按方向、结算点和真实持仓计算。反向合约或不同乘数使用各自的损益函数。

### 3.4 AI 怎样参与才有价值

| 工作 | 建议的责任与限制 |
|---|---|
| 研究与新闻 | AI 提假设、适用条件和可能失效的事实。程序冻结时间可见数据，按同一成本口径复算。新闻必须有发布时间、可得时间和有效期，不直接产生订单。 |
| 分析与决策 | 正常条件下以已验证策略的规则和目标仓位为基线。只有未覆盖的新情况、候选冲突或异常事件需要 AI 解释或建议放弃。建议必须在信号有效期内到达，不能提高风险上限。 |
| 独立验证 | 给复核者冻结输入、基础规则和成本，先独立计算，再看原结论。共享同一策略筛选窗口、同一上游回执或同一份答案不能重复算独立样本。 |
| 复盘与记忆 | 将亏损拆成信号、仓位、执行成本和市场变化。对未交易机会记录事前可执行性。只有合格且成熟的结果能更新策略或经验。用户纠正优先于旧摘要。 |
| 大总管与 Telegram | 汇总持仓、风险异常、未完成工作及下一步。给出原始证据入口，默认不广播。无需在每个三分钟周期让多个 Agent 依次发言。 |

**如何决定新流程是否更合理？** 先在同一批冻结输入上比较现行流程、纯规则基线、规则加按需 AI 三种结果。允许使用已有产物做离线回放，不启动第二个生产写入方。比较净收益、最大回撤、换手、成本偏差、超时率、有效决策覆盖、每个有效判断的模型成本和未受保护的仓位持续时间。锁定未见时间段后再评价增量。若 AI 只增加延迟和消耗，保留其研究与解释作用。当前样本没有独立优势证据，不能承诺升级会提高收益。

## 4. 先解决五件事

下表是建议的处理顺序。P0 表示影响结果可信度、无人值守或当前功能能否使用，不代表已经发生资金损失。

| 顺序 | 影响与判断 | 最小改动 | 完成的判断依据 |
|---|---|---|---|
| 1　P0 资金依据与调度归属 | **需修复**。453 个 BTC 已结束周期中，331 个缺决策时资金快照，约 73.1%。新路径已传组合，现场完成记录仍全部是旧格式。 | 查清因子、匹配、周期、独立风控分别由谁写。先让当前写入方传同一时点的组合，再按最后游标逐项交接。 | 一个正常候选从可用因子到决策、风控、复盘，都能还原原始快照。缺数有原因，持仓、余额为零和主动等待可区分。每个窗口只有一个写入方，独立风控持续有效。 |
| 2　P0 周期缺失与专业任务中断 | **需修复**。27 个理论窗口没有完成记录，其中 15 个能找到入场提议，11 个仅有可归属的失败分析，另 1 个存在时间桶错位。另有 4 个已过截止时间的专业任务仍记为运行中。 | 按原业务键核对开始、终态和迟到回执。启动恢复时复用现有任务状态判断，发布前检查在途。 | 每个到期窗口能解释为完成、跳过、失败或结果未确认。重启后不再遗留无法解释的运行状态，模型请求不重复派发，未确认的历史交易不自动补做。 |
| 3　P0 信号写入 | **需修复**。信号 Worker 有新鲜心跳，实际写连接对规则、池和触发日志三表均无 INSERT，规则、池、触发均为 0。 | 核对现有写连接和业务实际需要的表、序列。修正配置或必要的既有角色授权，沿用现有开关，不自动启用信号。 | 在已有授权的非交易样例中，能保存、回读、回放，跨越阈值只生成一条触发，缺数恢复不重复。没有启用规则时明确显示“尚未启用”。 |
| 4　P0 故障与用量归因 | **部分完成**。43 个决策专业任务因额度失败。旧角色表和专业任务登记的统计单位不同，直接相加会夸大失败。 | 关联原任务、尝试、响应和周期，复用额度恢复时间。普通聊天、后台研究和有时效的交易区别处理。 | 抽一笔失败能解释原因、消耗、是否还会继续。额度期间不重复启动同一请求，恢复后不补过期交易，未知消耗保留未知。 |
| 5　P1 独立验证与记忆学习 | **待证**。20 份验证均未证明独立样本外效果。两种未来留出预约均为 0。 | 选一个有足够数据的研究问题，冻结策略、成本与未来窗口。先有可评分结果，再比较不同决策顺序和记忆贡献。 | 同一版本能追溯训练、筛选、首次未见窗口和净结果。支持、拒绝、样本不足均是有效结论。没有独立证据时不改变默认策略或记忆权重。 |

**修复阶段优先做前四项。** 第五项可同时准备冻结输入，等真实窗口自然到期。无需等待 Telegram 增加独立 Bot，也无需开启实盘。

## 5. 未完成功能清单

这里只列个人版仍需补齐的功能和验证。一个缺口涉及多个计划时只说明一次。各原计划继续负责记录实施状态。

### 5.1 Telegram、生活助手与多 Agent 工作

| 领域与优先级 | 已经可用 | 还差什么，怎样算完成 |
|---|---|---|
| P1 Telegram 办事入口 · 部分完成 | 分组、点名、引用、附件、停止、额度恢复后手动重试、Web 原会话接续均有[真实记录](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/docs/TELEGRAM_INTEGRATION_DEVELOPMENT_PLAN.md#L238-L267)。 | [当前进度](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/host/telegram-inbox.ts#L133-L178)以绑定线程为主，专业线程被单独过滤。让“今天哪些任务卡住了”通过现有助手读取责任范围内的业务摘要，给出原因、下一步和原件链接。不要直接把私有专业线程绑定到群里。 |
| P1 投递与任务恢复 · 部分完成 | 手动 `/retry` 可接续失败请求。[投递层](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/telegram-outbox.ts#L320-L384)保留未知结果，Web 可单条补发。 | 在原话题区分“任务失败”和“结果未送达”。可定位的漏发只补相应文件或消息，未知回执先核实。验收看原任务是否只执行一次、收件端是否只有一份。 |
| P1 周期日程和生活清单 · 待证 | 已实测一次性提醒、新增与更正、原会话回报、清单完成后减少一项。已有[日程实例](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/routine-occurrences.ts)和[结果交付](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/automation-reports.ts)。 | 在自然启用的周期事项里区分本次完成、跳过一次、暂停系列、恢复及改时区。复核下一期、设备离线补送和跨会话不再提醒已完成事项。只在用户已订阅的目的地发送。 |
| P1 Blueprint 协作 · 部分完成 | 两份资料分别交办、缺件后补齐、更正上游后仅重算依赖节点、最终交付一次均有实证。 | [原协调器](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/runtime-coordinator.ts#L610-L642)要在任务进行中断开或重启后仍保留依赖、等待对象、文件与接收方读取状态。缺件自动追交与人工补资料分别验收。终点是父任务实际读懂原件并交付一次。 |
| P1 跨模型与独立复核 · 部分完成 | 既有三种原生工具的六个方向均有本地文件接续记录，普通聊天和已完成专业任务也可接续。 | CLI-10、12、14 仍需同一研究由不同执行者独立复现、揭示差异并返回原任务。保留执行中快照，明确临时覆盖的作用域。工具切换成功不能替代独立复核。 |
| P1 真实故障 · 待证 | 已覆盖真实额度错误、一次手动续跑、历史 503 后的普通追问。 | 等自然发生的 503、输出一部分后失败、协作中断，核对原请求、错误分类、用户主动重试和最终一份交付。对外部写入先查原回执，禁止故意中断家庭网络或重放历史副作用。 |
| P2 账号和客户端 · 外部限制或待证 | 目前其余 7 位助手可由大总管署名回答。桌面 Telegram、正式 Web 窄屏和音频文件往返已实测。 | Telegram 上次限制创建账号，未承诺解限时间。真实手机接续、麦克风录音与转写按实际需要补验。Bot API 无可靠的用户消息删除事件，明确两端边界。无需重复改外观或新增入口。 |

### 5.2 模型、技能、知识与记忆

| 领域与优先级 | 当前边界 | 升级及验收 |
|---|---|---|
| P0 统一执行回执 | [模型路由](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/agent-execution.ts#L103-L135)已区分能力复用、推理和编程。路由配置不等于供应商回报。 | 把原角色调用记录、[专业请求](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/bot-api-host.ts#L447-L523)与[量化调用方](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/professional_quant.py#L200-L296)按任务号和请求摘要关联。存疑先查原任务。相同业务号换输入、真实失败、结果未知分开呈现。 |
| P1 预算和响应速度 | [历史样本](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/docs/CORE_ARCHITECTURE_REMEDIATION_PLAN.md#L186-L200)中问候输入 17,616 Token，查宏观状态 58,065。协作输入从 195,169 降至 162,956，各仅一组。原生封装和缓存成本仍有不可见部分。 | 简单问答优先直接回答，确定性查询读已有结果。按需加载历史、技能和工具。按同类自然请求比较首字、总耗时、输入、缓存与交付质量。缺计量留空，不能把字节当 Token。 |
| P1 自主研发和技能复用 | [旧验收](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/docs/AGENT_NATIVE_CLI_EXECUTION_DESIGN.md#L975-L984)验证了双市场 Python、显式复用和部分预算。已有报告技能失败修订、换输入复用与撤销。 | 区分全新源码和复用。按既定普通研究 5 万 Token 预算，补齐一次全新源码至独立运行与平台回放的同口径结果。下个独立任务无须提供能力 ID 即可找对版本，缺输入先补资料，遇到真实代码错误仅修订该版本。 |
| P1 技能进化与知识库 | [技能库](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/host/skills-library.ts)已能管理技能。文件存在、可调用、运行成功、产物有效四者可能不同。 | 复用现有技能版本、运行历史和 GBrain 来源。保留适用市场、数据口径、失败反例、关联产物。验证候选在另一次任务独立成功后再推荐。撤销后旧版不继承新版资格。 |
| P1 四层记忆 | 已验证部分跨助手读写、更正、按对象召回及遗忘。上次 A/B/C 对照实际展示记忆为 0，不能推断增益。[分层召回](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/quant_memory.py#L318-L407)与[对照](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/research_role_replay.py#L234-L316)已存在。 | 短期保存当前任务更正，中期记录可复用证据，长期需要独立复现，远期只归纳跨时段的独立来源。对每层区分可取、展示、引用、采用、拒绝及到期结果。同源重复不加权，反证出现时降级或替代。 |
| P1 知识纠错与遗忘 · 待证 | 长文档与私有事实分开，特定事实已有撤销成功回执。个人偏好纠正可以跨线程生效。 | 追踪“原事实 → 更正 → 新会话 → 另一获准角色 → 撤销回执”。旧事实不可作为仍有效的建议重新进入上下文。不把一次搜不到当作全部历史副本已物理删除。 |
| P2 通用能力与配置 | 已接入原生 CLI、应用、插件、MCP 和模型配置。旧文档的 Grok 固定默认描述与[后续集成决定](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/docs/AGENT_NATIVE_CLI_EXECUTION_DESIGN.md#L1016-L1020)存在差异。 | 依当前真实目录、档位、显式选择及备用设置解释实际路由。普通 Agent 独立调用、第三方端点变更后的发现与推理、跨设备状态恢复按需补齐结果。无需再建新的模型配置页。 |

### 5.3 交易十项菜单逐项评估

以 [V1.7 范围](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/docs/US_EQUITY_TOKEN_DEVELOPMENT_PLAN.md#L9-L70)和[实际入口](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/src/modules/quant/QuantPage.tsx#L19-L47)为准。每行只补当前页面和既有服务之间的差额。两市场共用通用流程，保留其交易时段、成本、资金与产品差异。

| 现有入口 | 剩余工作与优先级 | 有效证据 |
|---|---|---|
| 交易中心 | P0 让已有团队和大厅区分等待、故障、未选策略、资金缺口及风险拒绝。P1 补双市场角色协作与实际资金状态的联动。 | 点一次能追到同账户原周期。无判断、无持仓和数值为零各有明确含义，保留现有大厅。 |
| 宏观情报 | P1 沿用现有采集与发布责任。区分采集失败、分类降级、分析失败、发布和记忆送达。 | 固定窗口有 48 个完成、1 个失败的生态任务。对一次自然失败核对是否补齐，同窗口只发布一次，查询不重做报告。 |
| 因子策略实验室 | P0 补 27 个窗口的去向。P1 验证从研究、消融、净成本、审批到未见样本的全链路。 | [研究概览](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/src/modules/quant/ResearchOverview.tsx#L72-L113)能追到原候选、排除理由、下次检查和独立性，失败也有有效结论。 |
| 因子库 | P1 比较历史重建与原生闭合点位，标注可得时间、计算版本、缺数与晚到。 | 抽一项跨周期因子，以决策当时可见值重算。晚到数据不能倒灌进旧判断。 |
| 系统日志 | P0 按原任务关联尝试与终态，提供简短中文原因。 | 同一查询能区分额度、超时、冲突、上游未知、风控和漏投递。用户不用手工拼多个 ID。 |
| 归因分析 | P1 用现金流调整后的权益变化补充风险解释，保留原始观察。逐笔成交按冻结基准、方向、乘数、费用与资金费核算。 | [现有风险统计](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/research_math.py#L99-L154)明确未剔除出入金。只在样本时间对齐、单位可比后给相关性、VaR、ES。无成交不编造滑点。 |
| 信号系统 | P0 修正写连接。P1 在启用后核对组合信号、缺测、迟到、重复触发及已订阅通知。 | [原有保存与回放接口](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/routes/quant.ts#L322-L325)可沿用，能追到同一信号定义、触发日志和通知。通知不触发交易。 |
| 数据采集 | P1 复核双市场单基准映射、交易时段、资金费覆盖和断档补齐。 | BTC 与 NVDA 各选一个真实窗口核对场所、产品、事件及采集时间、单位和完整率。区分市场休市、订阅断流与数据迟到。 |
| 系统设置 | P0 明确单一调度权和信号可写性。P1 复核账户风险配置、交易所连接的真实回读。 | 显示最后成功业务时间和可用范围。无授权保持关闭，已有模型及 CLI 设置仍使用原入口。 |
| 数据看板 | P1 汇总真实净值、共享抵押品、跨市场敞口、未结算费用与保护覆盖。 | [账户资金观测](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_market_capital.py#L78-L165)按来源去重，保留币种与观测时间。来源不足时显示覆盖缺口，无可靠汇率时不硬相加。 |

**实盘能力单独判断。** [账户与策略准入](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/strategy_review.py#L312-L420)、[原生回执对账](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_engines/live_reconciliation.py#L121-L260)和[恢复入口](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/live_reconciliation_worker.py#L23-L96)已有实现。双市场真实开仓或加仓、保护、部分成交、尾部结算、资金费归属、异常后恢复与全局敞口仍缺完整生产证据。本次不能确认实盘可以无人值守。仅用已有记录验证可验证部分，真实回执自然出现后再确认其余部分。研究和日常助手的验收不依赖实盘。

## 6. 现有系统的工程取舍

### 6.1 保留现有部署，明确谁对结果负责

技术基础为 Node.js 24、TypeScript 7、React 19、Vite 7、pnpm 10、Vitest 4，量化后端为 Python 3.12、FastAPI 和 SQLAlchemy 2。沿用 SQLite、PostgreSQL、ClickHouse、Redis 与 GBrain 的既有分工。下图为**建议的职责边界**，虚线表示尚需完成的交接。

```mermaid
flowchart TD
  TG["Telegram 日常交办与通知"] --> HOST["现有会话、房间和任务"]
  WEB["Web 会话与专业工作台"] --> HOST
  WEB --> API["现有量化 API"]
  HOST --> ROUTE["现有能力路由与协调器"]
  ROUTE --> SIMPLE["直接回答、现有工具和已验证技能"]
  ROUTE --> PROF["专业任务与原生执行回执"]
  API --> Q["量化研究、判断、风控与复盘"]
  Q --> PROF
  LEGACY["仍写入的旧调度方"] -. 停写确认与游标交接 .-> Q
  Q --> E["原始窗口、成本和业务结果"]
  E --> KB["GBrain 与私有证据"]
  KB --> ROUTE
  PROF --> HOST
  SIMPLE --> HOST
  E --> WEB
  HOST --> OUT["现有消息和投递记录"]
  OUT --> TG
```

| 边界 | 保留什么 | 应合并、收窄或移除什么 |
|---|---|---|
| 交互与执行 | Telegram 和 Web 使用同一线程、同一 Agent 默认模型。沿用[现有消息入口](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/host/telegram-inbox.ts)和[回执投递](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/telegram-outbox.ts)。 | 只翻译用户动作、定位原任务和投递结果。不要在 Telegram 实现第二套记忆、任务判断、重试预算或交易审批。 |
| 模型与执行选择 | 简单计算和已验证能力优先复用，普通判断用 Agent，确需编程才开 CLI，独立复核单独留证。 | 配置来自对话默认和全局 AI 页。引擎适配只报告真实能力。模型未确认时保留未知，禁止把路由名当独立实验的模型证据。 |
| 调度与窗口 | [匹配](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/matching_worker.py#L64-L75)、[周期入口](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/shadow_cycle_worker.py#L112-L141)、[独立风控](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_plans/shadow_risk_evidence.py#L15-L28)仍用原有开关和租约。 | 每项业务按账户、市场和窗口指定唯一写入方。旧窗口号转 UTC 起点的兼容读取保留到历史核验完成。不得两套同时写，也不能先关闭独立风控。 |
| 研究与执行 | 研究冻结输入，审批引用原评价，执行只接收有效准入和当前风控。保留[独立评分](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/research_role_replay.py#L424-L462)的窗口、数据集、策略哈希与成本检查。 | 禁止在多层重复完整回测。将资金状态、可支持的入场方式和证据可得性提前给决策，减少无法执行的提议。审批和运行时风控仍分别负责原职责。 |
| 工作流与知识 | [依赖判断](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/runtime/dependencies.ts)、[协调推进](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/handoff-ticks.ts)、[附件交接](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/host/handoff-files.ts)以及现有 GBrain 继续使用。 | 节点按输入版本复用成果。区分“已生成、已送达、已读取”。知识保留来源，技能保留可执行版本，交易结论必须指回原研究。删除重复副本前先证明没有独立引用。 |

### 6.2 优先处理会放大故障的耦合

1. **先保证服务重启不丢结果。** [主入口](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/index.ts#L6844-L6851)和 [Bot API](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/bot-api-host.ts#L336-L370)均处理专业任务状态。把已有的终态判断复用于启动、查询、完成事件，保留用户确认中的任务。专业任务能否继续、投递是否成功分别判断。Node 重启后只核上一批未结束任务，避免每次扫描所有历史。
2. **补齐认领之后的中断。** 新周期的开始记录和最后回执分两次写。正常异常能进 `finally`，进程中止则可能只留下开始记录。已有[查询](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/trading_plans/cycle_evidence.py#L20-L57)偏向旧入场提议。补查“已开始、已过期、无完成”及“应运行但未开始”，先核原任务和租约，不自动重新执行。这是切换前要处理的代码风险，不能用来解释所有旧窗口缺口。
3. **让状态页面反映实际能力。** 使用现有健康和系统日志返回上次有效数据、上次成功业务、当前阻塞和预计恢复。把“未启用”“无样本”“缺写入条件”“执行失败”分开。不要在每次健康检查中写测试数据，也不新建监控服务。
4. **在改动相关功能时再拆大文件。** [server/index.ts](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/index.ts)约 15,353 行，先分离专业任务生命周期与通道装配。[quant_memory.py](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/engines/alpha-x/backend/services/quant_memory.py)约 2,670 行，将召回排序、证据发布和失败恢复沿现有函数边界分开。[TradingWorkspaces.tsx](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/src/modules/quant/TradingWorkspaces.tsx)约 3,082 行，保留在用的组合、归因和连接编辑组件。文件长度仅用于定位维护成本。
5. **退出遗留入口。** 当前十菜单没有接入 `ManualTradingWorkspace`、`TraderWorkspace`、`ExchangeWorkspace`、`RiskWorkspace` 等旧导出。先核实动态引用和共享子组件再删。Home 旧 X-Brain 桥为 inactive 但仍 enabled，源码留有[兼容路由](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/server/routes/xbrain-applications.ts)。确认无启动依赖和历史读取需求后取消旧自启，保留历史数据，不恢复 X-Brain 服务。

## 7. 实施顺序和一次集中验收

以下为同一轮开发的依赖顺序。工作量按一位开发者熟悉现有代码估算，单位为有效人日，不含市场数据自然成熟、平台限制、真实业务回执及用户选择等待。**先修复再统一验收**，不为每项增加独立测试轮次。

| 顺序 | 预计投入 | 工作结果与依赖 |
|---|---:|---|
| ① 任务和投递恢复 | 2–3 人日 | 合并中断、迟到、额度及查询状态判断。按已有任务号串起调用方和受理方。补发布标记，确保后续升级可以确认运行版本。 |
| ② 信号与历史周期对账 | 1–2 人日 | 可与①并行。纠正实际写连接，核清 15 个缺终态提议和其余 12 个时段。保留无法证明的未知，不补历史订单。 |
| ③ 调度归属与资金快照 | 3–5 人日 | 依赖①②。旧方仍在写时先修当前请求，记录最后游标和未完成项。交接前确认接收侧能读同一数据、有连续风控，交接后从下个未完成窗口开始。 |
| ④ 独立研究、成本与记忆 | 3–5 人日 | 研究可提前准备。沿用已有冻结、预约和到期派发，补全资金费、现金流和模型证据。只用合格样本比较四层记忆和策略选择顺序。 |
| ⑤ 日常交办与技能复用 | 2–4 人日 | 复用①的任务状态，让 Telegram 可解释跨任务阻塞，日程纠正能跨期，协作断点接续能核对收件和提取证据。沿相关改动清理旧入口。 |
| ⑥ Home 集中核验和交接 | 1–2 人日 | 同一候选版本用下面的真实流程验收，核对正式产物与回退位置。只对实际发现的缺陷补针对性回归。 |

按上述范围估算，**前 3 项约 6–10 人日，修复与原功能收尾约 12–21 人日**。最不确定的是旧调度方能否追溯每个窗口，以及历史资金流和成交证据是否存在。若旧端无法交接，先保留单写、明确缺数状态并继续其余工作，不能临时启动第二个生产调度器。

### 先建立对照，再决定哪些旧步骤可以退出

下面的工作是交易架构升级，**不包含在前述 12–21 人日的修复估算内**。能否替换旧流程取决于真实证据。建议按以下依赖推进。

| 顺序 | 可以交给开发者的交付物 | 替换条件与回退 |
|---|---|---|
| A　形成可重放的交易记录 | 在原窗口与业务任务上保留市场、账户、时间、信号、输入摘要、资金与风险版本，连接角色运行号和订单意图。用本报告的 27 个缺口复查关联。 | 能识别旧键错位、相同消息重发与新事实。无法还原的历史明确标未知。先只读投影，出现差异退回原记录。 |
| B　计算组合目标 | 用冻结数据实现不调用模型的基线，输出候选排除原因、成本、风险预算、目标与实际差额。保留现有策略版本和硬风险上限。 | 同一输入重复计算结果一致。换候选遍历顺序后组合预算不漂移。账户或场所不可比时分别报告。只输出研究结果，不发送委托。 |
| C　验证 AI 的增量 | 在同一数据上比较固定双模型、纯规则、规则加按需复核。用预先冻结的未来留出，按账户、产品、方向、时段分开看。 | 只有扣费后效果、回撤与运行稳定性满足事前约定，才替换已证明多余的串行步骤。证据不足继续使用已验证基线，不自动晋级。 |
| D　独立处理持仓与结算 | 在现有执行日志上投影目标、在途、实际净持仓、已确认有效的保护数量、成本覆盖和结算状态。先用已有回执或隔离记录复核部分成交、超时与重启。 | 同一意图不会重复派发，数量守恒，未受保护部分可见，退出路径不依赖模型。缺真实成交保留待证。交接仅切一个写入方，回退前先对账，不改变实盘开关。 |

**建议保留已验证的策略定义、研究数据、交易所适配、账本、硬风控与双端会话。** 逐步退出按定时器无差别询问模型、用自由文本猜测资金状态、靠多角色一致意见代替独立验证、用单个 WAIT 解释所有结局的做法。先作为同一应用内的职责划分，实测有资源争抢时再考虑隔离进程。

### 用五条真实流程验收

| 用生活语言交办 | 内部核对 | 通过依据 |
|---|---|---|
| “为什么 BTC 今天没有行动？” | 关联业务窗口、分析与决策任务、当时组合、风控与最终回执。 | 总数对得上，能分清主动等待、数据不全、执行故障和风险拒绝。没有判断时明确不评分。 |
| “这条信号上次为什么触发？” | 用已有非下单规则或隔离的原业务样例，核对定义、组合、闭合行情和触发记录。 | 满足条件时只触发一次，单次缺数后不重复。未启用时显示原因，不替用户开通知或实盘。 |
| “这个策略扣完费用还有优势吗？” | 一个市场走完冻结、成本、回放、审批和新窗口。另一市场核对产品、时段与成本差异。 | 说明结果属于支持、否定还是证据不足，并给出下一次可判断时间。无独立窗口不得报通过。研究结论能被另一执行者复核。 |
| “继续上次工作，把清单发给我。” | 原会话含附件，保留一个已完成节点和一个待补节点。在原定发布重启前后核对节点及投递。 | 不再做已完成部分，补件后只重算受影响节点。Telegram 收到一份可打开的成品，Web 可追溯版本。 |
| “这次已经办完，下次照常提醒。” | 使用本人已启用的周期事项和原提醒实例，跨会话复核更正。 | 本次不再提醒，下期如期且仅一次。没有真实周期日程则标待证，保留关闭设置。 |

**发布与回退时**只备份受影响产物和相关配置，保留任务、记忆、账户、资金记录与会话。核对版本、最后游标、在途任务、风险心跳，再切换相关组件。若出现同窗口双写、风险心跳断档、持续缺资金或交付重复，停止新增派发，先对账，再由确认的唯一责任方接续。回退应用产物时不恢复过期业务数据，不自动重放任何外部动作。

## 8. 旧计划如何处理

| 来源 | 本次核对与取舍 |
|---|---|
| [核心架构 58 项、V01–V12](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/docs/CORE_ARCHITECTURE_REMEDIATION_PLAN.md#L166-L268)及 [N01–N09](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/docs/superpowers/plans/2026-12-15-core-architecture-next-phase.md) | A–C 对应模型、工具和成本，D–E 对应故障与会话，F–G 对应协作、技能与记忆，H 对应迁移清理。已上线的接续、单节点返工和任务树保护继续复用。旧记录中两条父项归属不明的会话未在本次逐条核验，不能批量删。历史全库回归有既存失败，不能将定向通过写为全库通过。 |
| [CLI-01–38](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/docs/AGENT_NATIVE_CLI_EXECUTION_DESIGN.md#L437-L482)、[P01–P08](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/docs/AGENT_NATIVE_CLI_EXECUTION_DESIGN.md#L917-L949)、[P09](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/docs/AGENT_NATIVE_CLI_EXECUTION_DESIGN.md#L1044-L1052) | 原表 10 项 CODE_DONE、25 项 IN_PROGRESS、3 项 DESIGN_READY。P01–P09 是重组和集成记录，不能再加一次。后续真实文件接续、普通助手共享记忆、部分脚本修订已有证据。仍缺独立复现、跨期贡献、新源码预算、在途恢复和正常登录后通用能力联合验收。 |
| [交易 24 项](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/docs/US_EQUITY_TOKEN_DEVELOPMENT_PLAN.md#L257-L288) | 原表 17 项 CODE_DONE、4 项 DOING、1 项 BLOCKED、2 项 DEFERRED。EQ-16、19、20A/B/C 剩余范围见第 5.3 节。EQ-20B 后续已有 NVDA 实验和否决证据。外部股票行情 EQ-07 与 SEC、财报等事件专项 EQ-10 延后。 |
| [早期量化迁移](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/docs/QUANT_MIGRATION_PROGRESS.md#L8-L26) | 原 149/153 是历史源码进度。G03、M04 与记忆生命周期合并看，F10 归入版本与验收。M11 手动交易已被后续产品范围排除。独立行情、独立交易所页和独立模拟交易工作台不恢复。 |
| [Quant Math 与 Blueprint](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/docs/integration/quant-math-blueprint/README.md#L45-L61) | QM01–04、06–07 与 BP01–03、05–06 已有对应实现。缺口为成本覆盖、独立观察、任务自动补件和跨期学习。QM05 的 HMM、GARCH 需具体假设和样本。BP04 只在确有并行编码需求时使用原 Git 流程。 |
| [Telegram TG01–14、TV01–12](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/docs/TELEGRAM_INTEGRATION_DEVELOPMENT_PLAN.md#L161-L267) | 主流程已上线，旧“未接入”描述由后续正式验收覆盖。独立 Bot 数、助手可用数、通知订阅数分别报告。此前的 6 个独立账号不代表只有 6 位助手。 |
| [原项目约定](../AGENTS.md)与[组件发布说明](https://github.com/Oohaitao/OpenMausBot/blob/4c7dd750f26cc09b93939367d085685cbea8a193/docs/CORE_ARCHITECTURE_REMEDIATION_PLAN.md#L253-L268) | 保留个人版适用部分。上游商业计费、组织管理、多租户、另建审批、模型中心、知识平台和调度系统均不排入本轮。基线提交在 GitHub Actions 查询为 0 次运行，不能写为通过。 |

### 复核口径与局限

- 只读查询使用既有业务连接和本机线程登记，数据库按只读事务或只读方式打开，信号权限用实际连接读取有效表权限。日志只核对服务启停时间。报告不包含账号、私聊内容、密钥、原始请求或可用于交易的配置值。
- 复核固定窗口时，先按账户、场所、标的和 UTC 时间桶归并 `adaptive_engine_events`，再用 `cycle_evidence` 对原始成对请求分类。按 `adaptive_outcome_evaluations.report.fetched_at` 和 86,400 秒期限核对成熟结果。专业任务看 `professionalTask.timing.receivedAt`，缺失才取线程创建时间，按 `taskId` 去重。不同表的时钟不直接拼分母。
- 对缺完成键的时段，取同账户的分析和决策请求，只在原请求的账户、BTC、Binance、三分钟截止时间和周期摘要一致时归窗。用原决策运行号检查是否挂到其他时段。失败分类取保存的尝试错误码，不依赖自由文本。另有 6 次分析失败、4 次决策失败无法从原请求验证所属窗口，仅计尝试数，不强配到 27 个缺口。
- 研究按作业、实验、验证、窗口暴露四类分别汇总。记忆按记录、送达、实际展示和独立结果分开。快照反映当时可见的数据，不能推出以后持续可用、个人投资收益或生产实盘安全。本报告覆盖仓库中可识别的个人版承诺和本次发现，未逐项重跑所有客户端、所有历史版本或第三方平台。
- **本次交付只新增这份评估。** 后续实现和实测结果应回写各领域原台账，避免再维护一套平行任务状态。
