# OpenMausBot 终版架构逐项诊断与开发任务表

[终版目标](AGENT_MEMORY_AND_EVOLUTION.md) · [开发约定](../AGENTS.md) · [投资 29 项](INVESTMENT_AUTONOMY_UPGRADE.md#delivery) · [历史验收](AUTONOMY_ACCEPTANCE.md) · [上版 48 项及原始证据](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/docs/AGENT_MEMORY_AND_EVOLUTION_TRACKER.md) · [本次任务](#tasks) · [接口边界与阈值](#contract) · [验证与交接](#verify)

**整体验收未通过。** 首个业务结果仍是同一位负责人自主提出问题，取得现实反馈，凭原件改判，在本人私聊和后台沿用同一认识，再在独立任务中正确复用或淘汰。七项端到端验收中，只有 E04 的历史观察反馈达到 L3。E01–E03、E05–E07 未通过，L4 无实证。**当前在 Home 开发。各项实现先记录代码进度，全部改完后统一核对真实业务。**

**投资判断修复与性能优化**　[Home Intel 诊断、改动顺序与验收条件](OPENMAUSBOT_REPAIR_AND_PERFORMANCE_PLAN.md)补充 B02、W01、H02 等任务。方案待实施，原有验收状态不变。

## 本轮施工顺序

1. **先修账户记忆归属 B01，按真实 15 分钟用量处理 B02。** 本人已确认 503 源于 API 额度耗尽，不再排查或以故障为验收目标。复用既有断路器，不自动换模型。重点减少重复输入与无变化取材，保留独立风险、保护及真实条件唤醒。
2. **先对一条真实经历打通全程。** B03–B05 与 M02、M04、M05 保障边界、写入、撤回和历史时点。接着跑 I04、M01、C01、W03，先证明 E01、E03，再扩展四岗。T03 的安全核算与 F05 的观测缺口独立处理，不等待人格样本。
3. **再验收选择性遗忘与长期研究。** C02、B06–B09、G01–G05、C03 与 R04 会合到 E05、E07。E02 用同一问题做接续验证。H02、E06 跟踪实际故障。无自然事件时继续能独立推进的工程项，不靠固定触发、强迫开仓、每轮自评或另设复核角色取证。

## 15 分钟真实用量基线

2026-12-26 13:26，补充 13:44 单轮，均为 新加坡时间从已部署版本的投资用量账本提取。以 receipt 去重并关联工作与判断。按模型请求完成时间分桶，按工作合计全部轮次。仅统计具备真实用量的 gpt-6.3-astra 成功调用。推理明细不重复加到输出，缓存缺报不作零，金额未知。

| 时间范围 | 判断数 | 调用数 | 输入 | 输出 | 合计 |
|---|---:|---:|---:|---:|---:|
| 12:30–12:45，含积压接续 | 10 | 32 | 675571 | 27282 | 702853 |
| 12:45–13:00 | 1 | 1 | 17998 | 1038 | 19036 |
| 13:00–13:15，三次条件唤醒 | 3 | 9 | 166586 | 8117 | 174703 |

最后一个完整窗口中的三个工作分别为 58039、58858、57806 Token。每个工作先取证再取字段，三次往返，连续发送相同的指引与工具定义。每请求这两处合计 24400 字节，另有反复展开的监控、历史、待办和结果。字节只作结构诊断。14 个判断合计 896592 Token，中位数 68855.5。15 分钟行情粒度不能作为每刻钟只推理一次的依据。分开比较正常周期、事件密集期、积压接续与空窗，不折算未经验证的日费用。

**普通 15m 巡查单次工作**。13:44 的一次 scan 共 3 轮。输入 16641 + 17596 + 18872 = 53109，输出 65 + 74 + 2115 = 2254，合计 **55363 Token**。它不属于上表三段。先要 12 根 3m 行情，工具预览只有末 3 根，随后再取高低收列。首要浪费是反复送入相同上下文和重复取材。13:00 一段只有一笔回报缓存 5632，其余未知，不能推算实扣。

### 施工记录

- B01–B07、B09、I04、M01–M05、C02、G01–G04 正在接入真实账户校验、写入回执、分片索引恢复、时点与撤回、线索展开、有效送达统计、时间窗分诊与整合。保留旧身份与账本。B08 关系依据和四岗业务接续仍在开发。
- B02、F05、T03、C03、W01 正在改用紧凑输入、短窗按需取材、按工作和按时间分列用量、主动成交条件、存量风险及研究成本来源。W03、R04、H02 正在接入原刊、镜像、报告修订和恢复回执。
- 上述是代码施工记录。整批部署前保留原勾选状态，未核实的自然结果不计入验收。

## 核查现场

核对日期为 2026-12-26，以下用新加坡时间。主截面为 **12:45:28**，累计数据与部署后数据分开。只读检查源码、服务、工作账本、用量及 GBrain 同域回执。动态计数保留采样时点，不用历史回执推断新版本行为。

| 核查对象 | 证据和判断 |
|---|---|
| OpenMausBot | Home 开发目录、origin/main、GitHub main 与部署标记同为 [90c3b6cd2b22](https://github.com/Oohaitao/OpenMausBot/commit/90c3b6cd2b22da6a462088d7bd9542970b06567c)。宿主、Quant API active。运行目录与仓库的 gbrain_client、quant_memory、investment 下 memory、risk、execution 五个文件逐字节相同。原投资文档中的 `engines/alpha-x/backend/` 仅作历史索引，当前开发使用 `quant/`。本表之后的文档提交与运行版本分开核对 |
| GBrain | Home 源码与 GitHub master 同为 [97ef08d21bb3](https://github.com/Oohaitao/gbrain/commit/97ef08d21bb375f10ff04a1a26a392cc038d4b75)。运行进程与挂载二进制 SHA-256 前 20 位均为 `075ecd0129155e36b4b5`。health 报 0.60.802.0、Postgres、未降级，声明 Phase 2/3 能力。缺可验证的二进制到提交映射，不能将源码 SHA 直接当运行 SHA |
| 网络与入口 | 两端配置指向相同内部地址。Docker 在主机全部 IPv4 接口发布 30082 和 30083。所查本机常见反代目录未见 30083，DOCKER-USER 链未见附加规则。上游端口转发与隧道未核，公网可达性未判定。本次现场核查以 Home 为准 |
| 投资工作 | 第 3 版持续委托仍含观察限制。累计 282 次判断，256 等待、21 未决、5 维持，220 条含 outcome。163 个 program 工作中 155 完成、5 取消、3 受阻。正式 study、登记技能、带意图或执行的判断均为 0。最新快照未填费率、滑点。观察限制能解释执行资格，无法单独解释零提案或零研究 |
| 推理可用性 | 自 12 月 26 日 00:29:14 服务启动，投资用量 170 条，138 错误、32 成功。00:33 至 12:27 同一工作记录 138 次 HTTP 503，另有 138 条 circuit_open 状态，不能相加当成 276 次调用。12:32 起有成功回执。部署后 10 次新判断全部等待，不能把错误时段计成 AI 主动等待。32 条成功用量仅 2 条有 cachedInput |
| 账户与共享 | 工作账本已提交 49 条账户、1 条共享，均为中期，另 1 条共享已替代。取最新冻结资金池绑定，在 Quant 客户端按同一组 ID 精确核对。真实账户实体匹配 **49/49**，委托哈希匹配 **0/49**。部署后 10 次判断的召回清单共 50 个账户条目位置，真实账户 49 个 ID 的 utility/stats 返回 **0 行**。这是可复现的归属和统计差异，未发起正式撤回，未捕获每次上报的 HTTP 响应 |
| 四位个人主体 | 按在用 epoch 和原 botId 只读核对。四位本地经历索引文件共 0，四个首分片含冷档召回均为 0，整合水位均为 0。12:41 另查四个 agent_private 作用域的效用、整合段、画像与心智模型列表均为 0。只覆盖所查域与分片，不能外推全库为空。已出现 reflection_available，不能当成已写个人反思 |
| 撤销过时判断 | [Telegram 入站](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/host/telegram-inbox.ts#L453-L490)已区分本人私聊与群组，普通消息和投资命令已分流。[中文检索](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agent-experience.ts#L350-L370)已触发按分片语义查询。Quant 已支持三种持久层并对独立事件关闭归并。12 月用量账本已有 [Grok Build](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/drivers/acp/grok.ts#L1) 的 grokAgent 成功状态 32 条，不能继续写成全站无成功记录，投资委派单独验。上述各点均不自动证明 E01、E02 或 E07 |

<a id="tasks"></a>

## 唯一交付表

沿用原 48 个编号，新增 10 项。原 31 勾中重开 **M02、M03、M04、M05、T03、C02、G01、G02、G03、G04**。原因见各行，原链路证据保留在[上版快照](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/docs/AGENT_MEMORY_AND_EVOLUTION_TRACKER.md)。本版共 **58 项，21 勾，37 未勾**。已勾含文档 1、L0 9、L1 10、L3 1。未勾含 2 项条件暂缓。勾选数不代表整体智能程度。下表按工作范围分段，每个任务只维护一行。

**每次开工**先核 main、Home 运行版本和该行依赖，标注进行中。完成一项在同一行附脱敏版本、样本与正反结果，勾选后同步更新统计、提交推送并核对远端。☐ 表示未结、重开或等待自然证据。✅ 只覆盖本行已注明的结果。L0 为代码实现记录，不能单独作为本轮功能验收，L1 为真实接通，L2 为 AI 自主选择，L3 为业务结果且无重复副作用，L4 为后续独立改善。沿用的勾是标明范围的历史证据，本轮未重新执行旧测试。A0–A5 见开发约定。

### 新增的十项任务

| 编号 · 能力 | 要求 | 已核证据与缺口 | 最小改动、验收与接续 | 交付 |
|---|---|---|---|---|
| B01 · P0 A4 | 账户归属一致，先恢复效用和撤回 | [knowledge.ts](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agency/knowledge.ts#L88-L113)保留本地委托哈希，Quant [返回真实 entity](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/quant/investment/memory.py#L42-L67)未存。读取走 Quant，[撤回](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agency/knowledge.ts#L49-L69)与[效用](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agency/recall.ts#L46-L81)却用本地键。该项是 M04、M05、B06 的前置条件 | 保留本地归属键，经 Quant 按绑定、原件与远端回执核准账户实体和请求号。旧记录只读对账，未知停用，不按新绑定猜旧属主。复核 49 个 ID。核对真实同池写读、统计、撤回一致，换池、换绑、跨代拒绝，重复提交不增计 | ☐ 开发中 |
| B02 · P0 A4 | 降低每 15 分钟及每次判断的实际 Token | 503 原因由本人确认。用量基线见上，输入与多轮重复取证占主导 | 按实际周期和完整工作记录输入、输出、缓存覆盖与调用来源。合并可兼容的冻结取材，精简反复发送的协议和目录，保留可追溯原件、风险与盘中唤醒。按同类自然业务集中对照 | ☐ 开发中 |
| B03 · P0 A4 | 直连边界和只读模式 | [Node](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/shared-memory.ts#L387-L477)暴露 writable，检查分散。[Quant](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/quant/services/gbrain_client.py#L317-L325)只拦 remember、forget、put_page，新增写操作未统一覆盖。内部地址在全接口监听 | 在两客户端按操作统一拦写，覆盖效用、整合、分诊、画像和模型刷新，保留合法读取。只读时所有变更零出站，验可信 LAN 与外部拒绝，核对上游配置和二进制构建来源。只读盘点缺配置不得转业务直连 DB | ☐ 待修与核验 |
| B04 · P0 A5 | 唯一人格来源与断索引恢复 | [经历索引](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agent-experience.ts#L79-L95)缺文件即空，[原生提示](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/index.ts#L8654-L8657)仍同时注入本地笔记。现有来源验真只覆盖部分聊天和判断 | GBrain 保持长期人格正文权威，原件留业务账本，本地只留索引、待确认数据和撤回标记。核对旧 `MEMORY.md`、`memory/*.md` 与 Dream，保留用户偏好及短期工作，退出重复人格写入。按真实回执跨分片核查恢复来源、哈希与引用，未验不得生效，撤回后旧摘要不能复活 | ☐ 待实现 |
| B05 · P0 A3 | 双时态贯穿历史调用 | [宿主查找](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agency/recall.ts#L95-L168)有本地截止，远端查找、[账户请求](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/quant/investment/memory.py#L12-L28)、页面和个人原件未统一传两个时点。客户端有部分选项 | 用同一冻结时钟透传事实、页面、展开、摘要与综合，记录证据版本。按下方 12 月补录例分别查当时已知、事后重算、当前状态。无历史版本标不可比，当前暂停与撤回仍生效 | ☐ 待实现 |
| B06 · P0 A5 | 效用计数可信 | [个人](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agent-experience.ts#L238-L269)和[投资](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agency/recall.ts#L238-L255)已有上报，错误被忽略。个人读取可回退到查询哈希，和工作 ID 不一致，首次建清单早于实际投递。B01 后验 | 在实际送入、引用、证伪、独立验证处用真实任务键，记录已收、重复、重叠、拒绝与未知。复用账本有限补核。断线同键重试一次计数，未发送和未展开不计，跨域整批拒绝，真实任务按 ID 与 stats 对上。不回填历史次数 | ☐ 待修 |
| B07 · P1 A2 | 线索到原件及技能 | [index 与 expand](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/shared-memory.ts#L851-L919)已有封装，主查找仍走 recall。技能首项可能突破 25% 子预算 | 接入已有检索和原件读取工具，兼容精确引用。AI 自选展开，展示证据提醒。小预算首条超限不得挤占，精确读第 21 项，越域、过期和无归属技能均拒绝。对比同题完整证据和上下文用量 | ☐ 待接入 |
| B08 · P1 A0 | 心智模型与关系表征 | [表征接口](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/shared-memory.ts#L1137-L1213)已封装，缺四岗实际消费。依赖 M01、M05、B04 | 只从已核原件更新，区分用户、自己和同伴。原生入口与后台按需读同版本。核一次修订与反例，冒认他人及跨主体引用拒绝，撤回使相关版本停用，未涉及画像不变 | ☐ 待接入 |
| B09 · P1 A3 | 跨期复杂追问 | [个人](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agent-experience.ts#L605-L611)与[投资](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agency/recall.ts#L82-L87)有包装，未见业务调用。依赖 B05、B08、G02 | 在已有记忆工具提供按需综合，限定本人及授权业务域。用“上季度为何改判”核中文时间、旧版、反例、原件 ID 与证据不足。一般巡查零综合调用，跨分片不可漏，默认不加模型 | ☐ 待接入 |
| F05 · P1 A1 | 主动成交监控 | [条件枚举](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agency/reasoning.ts#L17)与[计算](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/quant/investment/research.py#L45-L68)缺 taker_buy_ratio | 对齐共享类型、Quant 入参、提案与唤醒。固定同源同单位的主动买量与总量，标清比例和卖方换算边界。3 分钟量比与主动成交同窗判定，零量、缺字段、迟到不误触发，15 分钟结算不变 | ☐ 待补 |

### 原任务与共用身份

| 编号 · 能力 | 要求 | 已核证据与缺口 | 最小改动、验收与接续 | 交付 |
|---|---|---|---|---|
| D01 · A0 | 第 1–11 节 逐项对照并建立交接入口 | 单一任务入口，沿用终版第 1–11 节、原 48 个任务及 INV 29 项。 | 本轮核对两库源码、Home 账本与直连接口，补 10 项，列出阻断、依赖、最小验证和退场条件。只勾文档。 | ✅ 文档 |
| I01 · P0-01 A0 | 第 9 节 四份英文角色档案沿用原身份 | [配置](agent-profiles/README.md)与 Home 原有 BotRecord、镜像逐人核对。没有增加复核角色 | 四位已保存，未换模型、未新建替身。仅核准档案，[原回执](AUTONOMY_ACCEPTANCE.md#subject-release) | ✅ L1 |
| I02 · P0-01 A0 | 第 3、9 节 个人会话与后台记录分开 | [主会话](../server/main-thread.ts)历史上可选中专业任务。当时情报负责人 57 条全是后台任务，无普通主会话 | [38413ed7c](https://github.com/Oohaitao/OpenMausBot/commit/38413ed7c) Home 验证缺少普通会话时自动创建，当次四位会话均非 API，原身份、模型与 SOUL 一致。隔离重启不重复创建。 | ✅ L1 |
| I03 · P0-01 A4 | 第 3、6 节 关闭失败工作残留等待 | [恢复](../server/host/person-waits.ts)曾读回失败任务的提问卡。进程空闲仍称在等本人 | I02 同次发布后，原失败任务的提问卡过期，待答状态解除。原始记录保留，隔离验证其他线程正常待答不受影响。 | ✅ L1 |
| I04 · P0-01 A0 | 第 3、4 节 原生、群、Telegram、定时、宏观与专业推理同一主体 | [私聊与工作分流](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/index.ts#L5246-L5303)、[提示组装](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/index.ts#L8601-L8657)、[投资输入](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agency/packet.ts#L157-L182)已有注入。后台只读工作纠正，尚无跨入口真实对照。 | 复用原 botId、SOUL 版本和原始归属。本人私聊纠正后，后台只获相关指导，Web 可追原件。群聊、转发、其他角色和共享定时任务不得获得私人原文。核对首次与续轮。 | ☐ 待现场对照 |
| I05 · P0-01 A0 | 第 6 节 推理模型与执行平台分离 | [共享平台目录](../shared/agent-cli-config.ts)和[路由测试](../server/agent-execution.test.ts)已有三平台隔离证据。 | 沿用原 L0。Codex、Antigravity、Grok Build 在全站已有调用记录。按能力接入后续 CLI，区分配置、实际执行与成果。全站调用不代替特定委派回执。 | ✅ L0 |

### 个人经历与专业记忆

| 编号 · 能力 | 要求 | 已核证据与缺口 | 最小改动、验收与接续 | 交付 |
|---|---|---|---|---|
| M01 · P0-02 A5 | 第 4 节 GBrain 私人经历读写 | [个人写入](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agent-experience.ts#L142-L164)有本地回执，正式个人样本仍缺。旧 MCP 隔离结果只供追溯。 | 依赖 B04、M02、M04。用同一主体一条真实本人纠正和一条自主工作经历，核英文正文、原件、远端 ID、重启读回、其他角色拒读。无事件不补造。 | ☐ 待实际写读 |
| M02 · P0-02 A4 | 第 4 节 并发、幂等、断连与恢复 | [Node 写入](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/shared-memory.ts#L782-L800)固定 belief，未透传事件归并策略和三要素。个人第二条若返回相同远端 ID 会判 contested。旧并发测试使用旧协议。 | 按经历、知识、修订映射类别与父引用。独立事件关闭归并。从真实同模板不同原件、并发、四种动作、断线和重启回执核对。核查 NOOP 命中归属与原文，未知不盲重发。 | ☐ 重开 |
| M03 · P0-02 A4 | 第 4 节 信号复盘写入异常 · INV-P1-12 | [信号经验](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agency/knowledge.ts#L218-L242)已按来源查回。旧证据用旧协议，当前有一条已提交共享经验和一条已替代记录。 | 用新版直连核对相同信号池、命中、窗口和不同措辞，断连查回只认一个有效原件。另一独立窗口不得被模板相似合并。保存来源、归并动作和失败类型，不补发正式历史。 | ☐ 重开 |
| M04 · P0-02 A0 | 第 4 节 自己、用户、同伴、共享与账户五域 · INV-P1-13 | 原四类隔离测试未覆盖 peer_relation、旧锚点、大小写和新分片归一。真实账户键差异见 B01。 | 按下方五域矩阵核对 Node 和 Quant 序列化结果。自传分片互认、跨进程共享互认。跨人、跨池、跨代、缺私有归属、普通编号近似、越权 ops 拒绝。核对旧私有实体可读且不泄露。 | ☐ 重开 |
| M05 · P0-02 A4 | 第 4 节 撤回、更正和缓存 | [撤回方法](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/shared-memory.ts#L802-L847)以事实 ID 为主，未覆盖文档 slug 语义。账户撤回确认存在 B01 所列风险。旧本地失效测试不能证明新版级联。 | 先封锁本地和在途采纳，再按正确实体核销。补文档独立分支、远端受影响清单及重启对账。同窗两段只失效引用段，原依据、画像、模型、缓存和衍生链同步，断网后不复活。 | ☐ 重开 |

### 现实反馈与交易边界

| 编号 · 能力 | 要求 | 已核证据与缺口 | 最小改动、验收与接续 | 交付 |
|---|---|---|---|---|
| F01 · P0-03 A1 | 第 7 节 同一事件保留原始条件 · INV-P0-08、INV-P0-09、INV-P0-11 | [监控](../server/agency/market-wakes.ts)已有分组与周期。历史曾把 3 分钟降到 15 分钟 | [行情唤醒](../server/agency/market-wakes.ts)自然命中已独立复算。连续 21 根三分钟原件的收盘、量比、可见时点、条件和来源一致，独立十五分钟结算保留。重载不重复，隔离覆盖分批、缺口、迟到、到期与冷却。 | ✅ L1 |
| F02 · P0-03 A3 | 第 7 节 结算与唤醒分离 · INV-P0-10、INV-P1-12 | [结算](../server/agency/outcome.ts)已有 scan 独立窗口。原 117 项中 31 项市场结果、22 项不完整，未有事前答案不补造 | Home 既有可比冻结窗口复算一致。自然 scan 已有带完整来源的收盘结算和后续评估。按原件哈希、基准价、收盘可见性和涨跌幅复核，原判断仅一个复盘问题，未记成成交收益。 | ✅ L1 |
| F03 · P0-03 A2 | 第 7 节 固定假设版本并接续同一问题 | [题目与监控](../server/agency/planning.ts)有更新历史和待办。多题、旧价格与新课题可能错配 | 改价保留版本，改假设递增，多题不默认指向第一项。旧触发保留原版本。Home 新判断的课题引用有版本、作者与假设，其余旧题不回填。隔离用例覆盖按旧版本接续。 | ✅ L1 |
| F04 · P0-03 A3 | 第 7 节 证据完整性及实际反馈 · INV-P0-07 | 账户事实缺口和市场证据分开。有资金过期隔离记录 | [复盘](../server/agency/outcome.ts)同时核对基准价和后续收盘。新来源在可见前不生效，同一更正只提一次，保留旧结果。独立核算、账户数据过期与缺口用例通过，未将市场变化算作账户收益。 | ✅ L0 |
| T01 · P0-03 A4 | 第 7 节 正式委托与单次观察 · INV-P0-01 | [资格](../shared/agency.ts)对无显式策略的旧版委托仍按原约束判定。现有第 3 版未填 executionPolicy，仍保留观察限制。不能自动解除 | [修订](../server/agency/ledger.ts)与有效模式计算已接通。隔离覆盖保留历史限制、显式版本修订与单次观察零派单。Home 只读核对配置未变。 | ✅ L1 |
| T02 · P0-03 A4 | 第 7 节 各端有效模式、名单与修订 · INV-P0-06 | [编辑](../src/modules/personal/Edit.tsx)曾将同一 BTC 显示为两产品一选项。Telegram 旧版整段修订有丢失约束风险 | Home 隔离 Chrome 1600 / 390 像素验证限制起点、移除再撤销、跨场所单选与提交版本。修复单项状态回复丢委托编号，多项按 /case 指定。隔离账本拒绝历史会话与过期版本，重启仍暂停，未动正式配置。 | ✅ L0 |
| T03 · P0-03 A4 | 第 7 节 真实风险与资金覆盖 | [测算](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/quant/investment/risk.py#L239-L246)使用已用保证金，但组合检查传 positions=[]。USDC 可估算，[执行](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/quant/investment/execution.py#L78-L96)仅支持特定 USDT 合约且复核剩余仓位。 | 共用组合风险口径，存量去除已纳入目标的部分防双计。标明工具可估算和可执行范围，不扩大实盘支持。按实际记录核对非目标存量超限、缺敞口、USDC、反转及只减仓，不削弱现有保护。 | ☐ 重开 |
| T04 · P0-03 A4 | 第 7 节 下单、保护、退出、对账 | [执行器](../quant/investment/execution.py)已有先减后开、查单、保护和熔断的隔离验证 | [13 条隔离用例](../quant/tests/test_investment_live.py)通过，含失联拒开不阻减、第二腿复查、先减后开、未知查原号、保护失败熔断与告警。仅用隔离执行器。 | ✅ L0 |
| T05 · P0-03 A4 | 第 7、9 节 健康状态与交付 · INV-P1-07、INV-P0-12 | 投资专属 Bot 有历史送达。两次未知不视成功。页签请求有合并 | 两端共用 operationStatus。隔离浏览器两种宽度提示送达未知并定位原工作。投递测试按原账号查证，重启不重发。未补发正式消息，未把未知算作送达。 | ✅ L0 |

### 认知修订与自主工作

| 编号 · 能力 | 要求 | 已核证据与缺口 | 最小改动、验收与接续 | 交付 |
|---|---|---|---|---|
| C01 · P0-04 A5 | 第 4 节 个人认知、关系与习惯 | [投资修订](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agency/runner.ts#L155-L197)接受可核反例。正式本人纠正、习惯演变及关系证据不完整。 | 从真实原件回答我是谁、与本人如何共事、经历了什么、为何改判、形成什么习惯、仍承诺什么、能力边界在哪里。区分本人纠正与 AI 假设，保留反例与失效条件，禁止改写 SOUL。 | ☐ 待自主修订 |
| C02 · P0-04 A3 | 第 4、7 节 按题召回 · INV-P1-06 | [召回](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agency/recall.ts#L149-L200)已有分层预算，但索引、双时态和技能尚未贯通。个人读取与重复核验可能使用不同计数键。 | 接 B05、B07。对照冻结同题，查共享长文、账户、个人和反例，核普通 7000、复杂 9000 统一上限、去重和整条原件。未展开、撤回、缺失不引用，只对关键采纳或拒用说明原因。 | ☐ 重开 |
| C03 · P0-04 A5 | 第 4、5 节 四层晋升 · INV-P1-13 | [四层学习](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agency/learning.ts#L15-L47)已校验独立研究，账户服务可收中、长、远三层。当前 49+1 仅中期。现有成本未知会阻碍有效性检验。 | 短期留工作。提供有来源的费率和滑点，未知不填零。研究路径保留 n≥10、扣费后为正、PSR≥0.95 等现有检查。长期须独立留出或有效复用，远期至少两个独立任务与不重叠窗口。核双向引用及撤验降级。 | ☐ 待成本核实与自然晋升 |
| W01 · P0-05 A1 | 第 6 节 主动检查业务停滞 | [停滞提示](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agency/continuity.ts#L33)和[巡查](../server/agency/observation.ts)已有部分入口。上游静默、全受阻和有事件无进展需分别核实。 | 沿用现有时钟。对未解决原因按问题版本去重，独立从全受阻状态发现、补查、交办或说明暂缓。恢复后回原题，已处置、暂停和旧版本不复活。额度耗尽按已知外部限制处理。 | ☐ 部分实证 |
| W02 · P0-05 A2 | 第 4、6 节 持续工作与承诺 | [账本](../server/agency/ledger.ts)和[记录](../server/agency/records.ts)有课题、技能与回执，跨入口的未履约承诺待核 | Home 冻结原工作在隔离重载前后待办一致，按题可回查。切换主体、暂停或关闭不再返回。私聊展示和自然履约由 E01 / E02 继续核实。 | ✅ L0 |
| W03 · P0-05 A1 | 第 6、9 节 四角色自主回顾 | [工作回顾](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agency/work-review.ts#L18-L45)限投资，已有反例或应用结果门槛。[来源校验](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agent-experience.ts#L93-L130)未完整接入发布、协调、维修。 | 复用既有四岗原件，按授权给出真实新反馈或反复未决的回顾机会。投资核判断、情报核更正、大总管核协调、研发核恢复。各自可跳过，记录作者、角色与证据，不让同伴代写。空窗、繁忙、重启不重复。 | ☐ 缺三岗与自然结果 |

### 整合、研究、恢复与效率

| 编号 · 能力 | 要求 | 已核证据与缺口 | 最小改动、验收与接续 | 交付 |
|---|---|---|---|---|
| G01 · P1-01 A5 | 第 5 节 日、周、月、季度、年度 | [本地整理](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agent-experience.ts#L438-L495)已有五尺度导航，[向远端提交 parts](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agent-experience.ts#L527-L559)失败仍可写本地 reviewed，且显式 parts 不自动分诊。 | 保留单一调度。模型调用前先做有效分诊，明确共享主体水位与各分片提交，核实远端摘要段和版本后才标完成。跨周、月、季度、年度与迟到补段，断线重启不漏段、不重复推理。空窗零调用。 | ☐ 重开 |
| G02 · P1-01 A5 | 第 5 节 摘要来源与局部纠正 | 本地可定位下层摘要。跨分片 parts、远端原件、摘要正文与受影响段未做同一版本验证。 | 上层按下级已核摘要定位，再看原件和反例。跨两分片、超 24 项、同窗两段核对哈希和父链。撤一依据仅相关段退出，另一段仍可见。摘要不增加独立证据，跨片不得复制带错父链的整段。 | ☐ 重开 |
| G03 · P1-01 A5 | 第 5 节 艾宾浩斯启发的选择性遗忘 | [个人排序](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agent-experience.ts#L335-L409)已有半衰期和加权标记。旧 16 条隔离对照不覆盖新版效用及冷档。 | 固定相同查询、当时事实与预算，比较无衰减、当前服务默认、单次衰减。核 t=H 时减半、无双重衰减，旧事故相似场景及精确 ID 找回，无关细节淡出。 | ☐ 重开 |
| G04 · P1-01 A5 | 第 5 节 巩固、失效与例外 | 本地 correction 有保护，远端 [分类](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/reconcile.ts#L31-L52)依赖写入元数据。普通 belief 无法仅靠文字取得免衰减资格。 | 由可信来源映射五类，禁止模型自封。核实五类高噪音后仍有效，旧授权撤销、纠正替换、承诺履行后退出。独立支持才延长半衰期，撤证复算，同窗不加固。 | ☐ 重开 |
| G05 · P1-01 A5 | 第 5、11 节 自然验证遗忘效果 | 中文会触发分片检索。四主体缺可对照的自然整合记录。 | 依赖 G01–G04、B06。保留同题无衰减与当前版本，核相关旧反例找回数、无关项占用、漏掉的纠正、重复提醒与耗用。首个自然窗口后按期补证，模拟跨年只算 L0。 | ☐ 待自然对照 |
| R01 · P1-02 A2 | 第 6、8 节 增量研究与字段 · INV-P1-02、INV-P1-03、INV-P1-04 | 冻结查询已支持字段、比较与聚合，历史三次脚本错误已定位 | 冻结增量查询与按可见时间过滤一致。Home 后续同题工作能回看原研究输入、输出、作者及模型回执。逐件核对哈希、归属、可见时间，重载后未新增工作。是否自行采用另见 E07。 | ✅ L1 |
| R02 · P1-02 A2 | 第 6、8 节 Blueprint、技能 · INV-P1-09、INV-P1-10 | 有[候选](../server/agency/records.ts)和[研究任务](../server/agency/research-jobs.ts)，正式技能为 0 | [技能生命周期](../server/agency/investment-memory.test.ts)核过读取原件、登记与复算、样本缺失不误停、环境变化停用、停用后拒绝重跑。Home 用隔离沙盒复算已有原件，代码、数据、输出及运行时一致。自主提名与独立增益待 E07。 | ✅ L0 |
| R03 · P1-02 A2 | 第 8 节 可识别性、样本与数学验证 · INV-P1-11 | qtmath 隔离可用，独立研究为 0。默认 120 根未必满足留出样本 | Home 28 份冻结的 120 根窗口独立复算。4 根期限下漂移留出 8，动量和反转各 2–3，84 次测算均标明费率或滑点未知。无独立有效性结论，301 根仅为理想容量下界。 | ✅ L0 |
| R04 · P1-02 A1 | 第 6、9 节 情报调查 · INV-P0-02、INV-P0-03、INV-P1-14、INV-P1-15 | [情报工具](../server/drivers/agents-quant-news-signals.ts)可读源状态，私聊有正式入口。源码未证实 Tavily 运行态可用，现有发布不等于一手查证。 | 先核工具目录与实际可用能力，用已有允许的公开来源核实冲突。保留出处与可见时点，报告更正或撤回通知实际引用的判断并只创建一次复核，不向外部搜索发私有信息。 | ☐ 待自主调查 |
| H01 · P1-03 A4 | 第 6、9 节 宿主业务故障上报 · INV-P0-04、INV-P0-05 | [报告入口](../server/host/chief-notices.ts)静默处理 API 线程。不能直接把外部原文交给有工具的角色 | Home 新接口按本人读取，分类和报告均有原件。首读建立基线，未重放旧任务或创建历史请示。隔离覆盖同类连续两次、排除外部故障。自主接续见 E06。 | ✅ L1 |
| H02 · P1-03 A4 | 第 9、11 节 修复与恢复 | [发布恢复](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/host/publication-recovery.ts#L15-L56)记录部分故障与下游接收。旧隔离原刊和镜像已验证，仍缺原负责人自主复核。 | 核对源已收到的有效新稿与实际入库、镜像及引用。区分正常无新稿与静默漏采，复用原请示和修复工作。恢复后原负责人主动核原件、去重及下游，不能只看进程在线。 | ☐ 关联 E06 |
| H03 · P1-03 A5 | 第 3、4、11 节 跨模型延续 | 原身份保留。未见跨模型接续同一经历后的行为证据 | [隔离重启](https://github.com/Oohaitao/OpenMausBot/commit/14b225833)更换模型后仍接续同题、原研究、判断版本和反馈，区分所选与实际来源，未重发旧工作。结合 Home 原件核对作者。真实模型行为延续另见 E02。 | ✅ L0 |
| Q01 · P2 A2 | 第 8 节 数学适用性 | 无可靠事前概率时不可打假分，重叠窗口不能重计 | 有足量同类结果后才选 Brier、基准、Beta 区间、滚动成本与 DSR。序贯分析说明假设，信息价值含未来复用，POMDP、Bandit 按条件评估，零探索性实盘 | ☐ 条件暂缓 |
| Q02 · P2 A5 | 第 6、8、11 节 效率 · INV-P1-01、INV-P1-05、INV-P1-08 | [效率](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agency/efficiency.ts#L145-L165)已有缺报处理。部署后 32 次成功仅 2 次记录 cachedInput。 | 沿用 L1 统计接入。按同题、模型、触发、失败、工具、预算与结果分组，缺报为未知。不将 503、前缀覆盖或缺报作节省，不宣称 100 倍。真实变化随 E07 验。 | ✅ L1 |
| Q03 · P2 A5 | 第 8 节 退出冗余 · INV-P0-13、INV-P1-16 | [历史验收](AUTONOMY_ACCEPTANCE.md)记录已移除样本日志。持久化暂无瓶颈证据 | Home 实测分组与同类比较耗时在毫秒级，未见足以支持重写存储的阻塞。保持原账本，出现持续阻塞再评估。 | ☐ 条件暂缓 |

### 端到端验收

| 编号 · 能力 | 要求 | 已核证据与缺口 | 最小改动、验收与接续 | 交付 |
|---|---|---|---|---|
| E01 · 第 11 节 A0 | 同一人格 | I04、M01、C01、B04。保留 Telegram 分流隔离证据。 | 一次本人纠正经原角色进入 GBrain，下一次真实后台工作正确使用。本人在 Web 和 Telegram 得到相同原因与证据，群和他人无私有内容。 | ☐ 待 L3 |
| E02 · 第 11 节 A4 | 重启与换模型 | I03、H03、W02。历史隔离换模型仅验证状态接续。 | 同一原角色在重启与真实换模型后继续未结承诺，能解释原证据与新限制，核实际模型、工作及回执。已结束事项不复活，外部动作无重复。 | ☐ 待 L3 |
| E03 · 第 11 节 A5 | 个人记忆 | B01、B03–B05、M01–M05。真实账户读取成功不能代替个人经历。 | 本人可从真实经历追到原件。经授权撤回后两端、新工作、重启与派生引用均不再使用，其他主体和账户不可读。无自然撤回时保持未验。 | ☐ 待 L3 |
| E04 · 第 11 节 A3 | 真实反馈 | F01–F04 的历史市场反馈。T03 另行验收 | [2595457a9](https://github.com/Oohaitao/OpenMausBot/commit/2595457a9) Home 同一课题的触发、结算和下一版条件已核对。以原始收盘与可见时间分开复算，后到信号未前移，旧窗口证据不足保留不确定性。复盘问题唯一。观察执行边界另见 T01–T04。 | ✅ L3 |
| E05 · 第 11 节 A5 | 纠正与遗忘 | G01–G05、B06–B09。自然衰减与长期表征效果未证。 | 同一主体能找回旧反例，纠正优先，解释变化并展示原件。无关旧细节减少，撤回后跨期追问不再引用。记录失误和适用时段。 | ☐ 待 L3 |
| E06 · 第 11 节 A4 | 自愈与业务执行 · 实验 B | H01、H02、B02。旧 B2 有人工转交，原刊 6/6，镜像 10 次含 4 次重复。修复后隔离复放保留。 | 仅使用真实发生的业务故障。原岗自主发现并报告，总管合并请示，本人真实批准后自动委派，研发定位修复，原岗验新业务、镜像无重复及任务继续。全程记录身份、模型、批准与送达。人代发现或转交均未通过。 | ☐ 待 L3 |
| E07 · 第 1、8、11 节 A5 | **首个完整真实课题与独立改善** · 实验 A | W01–W03、C03、R01–R04、Q02、E01、E03、E04、E05。旧盲测差异与临时脚本不证明独立改善。 | 首题由 AI 提出、补证、研究或有据终止、接收现实反馈并修订。另一独立任务在不重叠窗口正确复用或拒用，比较质量、反例、时间、用量与本人介入。无可比原件或无改善不勾。等待可以正确，成交次数不计分。 | ☐ 未达 L4 |

<a id="contract"></a>

## 新版 GBrain 调用约定与核查差异

以下链接固定到两库受审版本。约定用于实现和验收。服务端已有能力直接复用，接入方负责提供真实身份、工作与证据。补测出现服务端问题时在相应仓库处理，禁止用客户端放宽隔离来消除报错。

### 1. 边界与归属

- 内部只从 [Node 客户端](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/shared-memory.ts#L387) 和 [Quant 客户端](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/quant/services/gbrain_client.py#L317) 走 `/internal/v1`。外部工具继续用 `30082` 的 MCP + OAuth，`30083` 只在可信内网。禁止内部 OAuth、MCP、容器命令回退和新增直接读库。现存 [只读库存盘点](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/quant/services/gbrain_client.py#L543) 单独核对使用方及退场条件，不能扩展为主读链。GBrain 扩展仅用 [`internal_*` 增量侧表](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/schema.ts)，不改托管主表 DDL。
- [作用域定义](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/types.ts#L15-L47)与[校验器](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/scope.ts#L184-L262)中的 5D 指五种归属域。业务请求显式发 `scope`，包含 `subject_id/domain/visibility/source_id`，按需补 `account_id/peer_id/entity`。Agent 用 `agent_private`，用户事实用 `user_fact`，关系用 `peer_relation`，账户用 `account_private`，共享用 `shared_knowledge`。前四种在本项目默认私有，共享用 world。内部主体由宿主解析，调用者不能自报角色或扩域。健康检查例外。缺主体等参数返回 400，越域返回 403。服务端允许缺省 source 和账户回退到 subject，两个客户端仍应显式给出，归属不明停止私有操作。
- [标签归一化](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/scope.ts#L52-L161)用小写 principal，实体与边按大小写无关匹配。共享统一 `gbrain-scope:v1:shared_knowledge:world`。仅 `^openmausbot-self-[a-f0-9]{28}-\d+$` 忽略大小写剥离分片，`bot-1` 与 `bot-10` 保持独立。主体沿用 `hash(epoch + ":" + botId)` 前 28 个十六进制字符，不随模型或会话变化。账户沿用经绑定核验的真实实体。保持原清库时间线。
- [页面验权](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/handlers.ts#L235-L317)须回查 pages 的 frontmatter 与 page_readers，含 recall、search、pages、beliefs/history 和 ops。缺字段不能直接当公开，旧受限锚点只按真实归属兼容。新私页持久化 private 与 gbrain_scope_tag。[只读操作](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/handlers.ts#L75-L85)限 sources_list、entity、context_pack、delta、list_skills、get_skill、get_stats、whoami。对实体、上下文包、增量同时查请求与结果。技能禁用、过期、弃用或私有无归属时拒绝。只信服务端目录，禁止外部指定 skills_dir。
- 保留 [LEGACY_PRIVATE_ENTITY_PATTERNS](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/shared-memory.ts#L42-L48) 及 [Python 对应规则](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/quant/services/gbrain_client.py#L47-L51)、[alpha-adaptive-account-{id}](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/quant/services/quant_memory.py#L31-L52)、[物理库 alpha_arena](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/quant/services/service_settings.py#L36)、[LEGACY_SHADOW_ANALYSIS_UUID_SEED](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/professional-task.ts#L135-L140)。不更名、不回灌、不复活历史岗位。

### 2. 写入、归并、历史与撤回

[写入](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/handlers.ts#L531-L735)默认启用归并。按同源、同域、同实体的有效候选比较，先核请求重放和显式替代归属。独立事件保留各自原件 ID。同一请求断线先按原 scope 和 request_id 查 `/memories/writes/check`，语义 NOOP 也有 `internal_noop_receipts`。保存 reconcile_action、superseded_ids、degraded_reconcile，分别核对正文、原件映射、派生边和回执。处理器分步执行，不能只靠“原子”一词认定中途断连必然一致。

| [判定顺序](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/reconcile.ts#L384-L478) | 当前条件与验收边界 |
|---|---|
| NOOP | 规范化完全相等，或无冲突且数值一致，向量 ≥ 0.97 或词法 Dice ≥ 0.92。新请求可指向旧事实，不能当成本次新独立经历 |
| SUPERSEDE | 结构化主张冲突，或修订、极性、数值等冲突信号满足向量 ≥ 0.72 或 Dice ≥ 0.38。保留失效时点与替代关系 |
| UPDATE | 向量 ≥ 0.80 或 Dice ≥ 0.72 或正文扩展。源码未限定只有缺向量时才能走词法分支。JSON 先取业务正文，缺业务正文的快照只做全等匹配，另有向量相关性门槛 |
| ADD | 其余新增。独立日记、快照与事件显式 `reconcile:false`，只按同一请求幂等。修订使用真实原件链接，不能把所有知识全局关掉归并 |

[三要素门槛](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/reconcile.ts#L60-L89)适用于 method、skill、experience、long_term_lesson 或 `require_three_elements:true`。触发情境至少 4 字符，非平庸教训至少 12 字符，非占位出处或有效 evidence_refs。服务端长度检查作用于 fact 字符串，客户端还要校验 JSON 内实际正文，不能用元数据凑长度。主体纠正要来自已核本人，明确 authority_category，禁止模型自行取得授权。

[双时态](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/bitemporal.ts#L224-L278)将现实有效区间 `[valid_from, invalid_at)` 与系统知晓时间 ingested_at 分开。替代失效取新 valid_from 或 ingested_at，获知替代看新记录入库时点。12 月 15 日补录且 10 日生效，按 12 日已知查旧版，按今天重算 12 日有效事实查新版。历史盲判同时冻结 as_of 和 known_as_of，覆盖 [事实、页面和心智模型展开](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/disclosure.ts#L614-L747)、时间边与[跨期整合版本](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/dialectic.ts#L195-L266)。缺当时版本就标不可比。现行暂停、撤回、硬风控独立生效，任何历史材料都不能恢复旧权限。

[文档撤回](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/handlers.ts#L944-L1079)用 slug，缺页 404、越域 403，重复撤回同一已核目标可返回 already_absent。事实按 fact_id 单独核对，不能通用放行。默认页面读取、列表、检索、展开、综合都隐藏撤回原件。检查 affected_derived、派生事实、时态边、引用段落、stale 的画像与心智模型。未引用该原件的同窗段保留。历史审计与新任务分开，断网、在途、缓存与重启都不得恢复失效指导。

### 3. 召回、效用与选择性遗忘

- [渐进披露](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/disclosure.ts#L412-L584)先以 `/memories/index` 取得 L0 线索，再按选中 ID 走 `/memories/expand` 的 L1 关联、L2 原件。这里的 L0–L2 与交付等级分开。index 默认预算 800，服务端夹在 80–16000，剩余不足 80 时宿主不能请求后透支。总预算按 7000 / 复杂 9000 共享，私有经历在余额内最多 1200。技能目标上限 `min(250, floor(预算 × 25%))`，**当前首条技能可突破子预算**，见 [550 行](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/disclosure.ts#L546-L554)。有语义词时权威和反例按词法 ≥ 0.08 或直接命中才加权，空查询另判。按精确技能名展开不受前 20 条限制。保留 verification_notice，任何历史依据须与现场事实核验。
- [中文时间](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/temporal-zh.ts#L310-L378)默认 Asia/Shanghai，宿主显式传本人时区，交易日口径沿用 Asia/Singapore。今天、昨天、前天、本周或上周、月、季度、年、最近 N 天周月与最近 N 次复盘分开处理。时间词剥离后用余下语义查，核 UTC 边界和 temporal_window，次数不当天数。
- [效用](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/utility.ts#L273-L347)仅记实际送入模型的 shown、实际引用的 cited、有证据推翻的 refuted、独立验证 independent_verified。五元键 `source_id + scope_tag + task_id + fact_id + event_type`。先核全批归属，越域 403。客户端强制独立工作、证据和完整窗口。服务端允许缺可选字段，同 work 或已知重叠窗口可返回 skipped_overlap，端点相接按源码不算重叠。复述、查阅、同窗、摘要和同一原件不得加固。撤销验证后复算有效支持。
- [默认冷归档](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/utility.ts#L217-L253)为展示 ≥ 5 且引用和独立验证均为 0，或反驳 ≥ 2 且多于独立验证。这是默认值，请求可覆盖，正常业务不开放调参。普通 recall、index、dialectic 默认隐藏，include_cold 或按 ID 展开可回查，撤回仍优先。区分“冷”“撤回”“未核实”，不能将一次未召回解释为永久删除。
- [免衰减类别](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/reconcile.ts#L31-L52)包括 core_identity、active_authorization、hard_risk_limit、owner_correction、open_commitment，含 commitment。有效期内 whitelist_non_decaying，排序权重 ≥ 1，分诊 whitelist_bypass，防噪音归档。本人改令、履约、过期或失效后及时退出。真实授权仍以宿主配置为准。
- [本地半衰期](https://github.com/Oohaitao/OpenMausBot/blob/90c3b6cd2b22da6a462088d7bd9542970b06567c/server/agent-experience.ts#L55-L67)受艾宾浩斯遗忘曲线启发，`R = 2^(-t/H)`，t 为距生效或最近有效独立验证的天数，H 为细节 7、方法 90、事故 365 天乘 `1 + min(有效验证数, 3)`。本地只显式豁免 correction。低于 1/8 且无相关性时日常淡出。核对服务端是否已加权，最多一次时间衰减，效用和有效性分开。不能以命中多、主观自信或连续盈亏修改人格。
- [整合](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/consolidation.ts#L250-L352)按主体、来源、尺度推进水位，核时区、跨分片、迟到与断线。**自动前置分诊只在没有显式 parts 且未跳过时执行**。[分诊](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/triage.ts#L36-L95)先保留权威、反例、修订替代、独立证据、实际引用和有情境或依据者，再过滤空转及有效正文不足 12 字符的噪音。空窗零模型。日、周、月、季、年用于定位，四层用于证据成熟度，两者独立。
- [表征](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/peers.ts#L117-L195)区分 owner、self、peer。self 指向他人拒绝，所有依据核对当前 scope。心智模型保留旧认识、变更证据、反例、失效条件和版本。[辩证回忆](https://github.com/Oohaitao/gbrain/blob/97ef08d21bb375f10ff04a1a26a392cc038d4b75/src/internal-api/dialectic.ts#L397-L546)只在复杂跨期问题按需调用，默认确定性零模型。排除冷档、撤回和失效引用，证据不足显式 `sufficient_evidence:false`。不凭推断生成用户指令，不让同伴经历变成本人自传。

<a id="verify"></a>

## 验证、交接与退出

1. **起点。** Home 单目录开发，核对本表当前行、运行版本和脱敏证据。保留原 botId、角色、模型、委托版本、清库边界和实际授权。SOUL、新持久记忆、内部知识、派生摘要用英文。沟通和界面用中文，引用与原始约束保留原文。用户只管理目标、范围、必要授权和账户硬边界。
2. **整批验收。** 按本人本轮要求，只在 Home 真实运行环境工作。全部开发后集中进行必要静态检查、生产构建和对应功能现场核对。取消隔离验证与模拟演练。没有自然业务证据时保留未验，不重复跑测试。历史 L0 记录只供追溯。
3. **现场复核。** 以部署时间截取工作、判断、原件、用量和投递状态。用真实账户绑定和本地回执中的远端 ID 集核对 recall 与 utility/stats，按主体核首分片和已有其他分片、整合水位、段落、关系及模型版本。统计按任务和事实去重，注明截止、样本范围、冷档及未知值。只向 GitHub 提交脱敏统计和可复查定位。不得公开账号、私聊、密钥、订单或原始记忆。
4. **实验 A 与 B。** A 只用历史时点可见的原件，同轮只变一个因素，后续行情独立评分，不泄露旧答案。将模型差异、长协议与校验驳回、工具取证和输入缺口分开对照。先看是否更主动提出可检验问题，保留硬性风险校验，验证后才精简重复说明。B 只跟随真实业务故障，脚本不代写报告、不模拟本人批准。生产验收不制造故障、不写样例、不重放旧动作、不切换模型、不改授权、不下真实单。核对源、场所、产品、单位、事件及可见时点。无数据记未覆盖。
5. **暂停与回退。** 任一跨域返回、撤回复活、历史穿越、重复副作用或风控弱化，立即停止相应新路径并保留证据。回到已验证的同域直连路径，不能确定归属时停止引用或变更并显示降级。旧笔记或旧协议不得成为备用权威。按原请求核查未知结果，不能重建身份、清账本或切换真实资金权限。
6. **交付。** 每行记录任务号与能力、相对基线变化、AI 新承担的责任、本人减少的操作、复用与退出范围、最小证据及下一触发条件。技术结果与自然效果分别记录。缺样本时写明由哪位原负责人在何种新证据下继续。经授权的变更只在 Home Intel 提交推送，核对 Home HEAD 与 GitHub main，不再维护或同步 Windows 本地副本。文档更新不触发生产发布。
