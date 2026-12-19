# OpenMausBot · AI 原生的个人投资管理与生活管理系统

**统一重构开发文档 · 2026-12-19**　[开发约定](../AGENTS.md) · [实施清单](#s22) · [集中验收](#s23) · [交互原型](design/openmausbot-investment.html) · [GBrain 升级记录](reference/gpu-bf16-768d-retrieval-upgrade-2026-12-19.md)

**接手目标**　保留个人智能体运行宿主，重写投资交易业务。让同一套智能体能够持续负责投资、生活、工作和学习。负责人可以主动提问、选择证据、交办独立研究、复核结果并修订决定。用户能从一次交办追到真实结果。

> **开发入口**　以用户最新明确要求、根目录 [AGENTS.md](../AGENTS.md) 和本文为准。本文是本次重构唯一的开发计划。旧任务清单、模型路由、设计规范和历史部署结论仅用于查证接口与迁移事实。文档本身不授权执行任何生产变更。

| 先确认 | 交接状态 |
|---|---|
| 现有基础 | [审查基准 21750741](https://github.com/Oohaitao/OpenMausBot/commit/21750741c5b559016c3bbf4836f77290fe7392ff) 已有宿主、行情、研究、回执和 Telegram 等能力。先同步最新 `origin/main` 并核对实际变动，基准提交仅用于复查历史 |
| 已发布的外部改动 | [GBrain 38ecad55](https://github.com/Oohaitao/gbrain/commit/38ecad55224b2905c39e1809616e32a4e0f56828) 已发布。历史内容已清空，原始业务账本另存。OpenMausBot 对新库的接续尚待核实 |
| 已确定但待实现 | 第三方模型 API 与 CLI 完全独立，长期委托、组合判断、跨域协作与新记忆规则按本文实施。**本次交付限文档，不代表业务已切换** |
| 仍需用户评审 | [离线原型使用说明](#s18)、[来信预览](design/openmausbot-letter.webp)、[复核预览](design/openmausbot-review.webp)。交互、示例数据和视图数量均未定版 |
| 从哪里开始 | 先看 [T01、T02](#s22)，核查历史记忆回灌与模型路由，再用一项没有预选策略的真实委托打通研究和判断。保持只读观察，订单数为零 |

### 按任务阅读

| 主题 | 章节 |
|---|---|
| 范围与审查 | [01 产品方向与第一条验收路径](#s01) · [02 原生架构审查与历史业务断点](#s02) · [03 哪些能力保留，哪些需要新增](#s03) · [04 统一架构与边界](#s04) · [05 长期委托与自主工作](#s05) |
| 推理、执行、知识与研究 | [06 GPT 与 Grok 的第三方 API 推理](#s06) · [07 Codex CLI 与 Grok Build CLI 独立执行](#s07) · [08 GBrain 专用 GPU 与检索边界](#s08) · [09 清空后的记忆初始化与知识进化](#s09) · [10 Blueprint 的分工与能力复用](#s10) · [11 quant-trading-math 与独立研究](#s11) |
| 投资 | [12 从策略选择重建为组合投资管理](#s12) · [13 市场上下文、新闻与资金输入](#s13) · [14 自主研究与投资判断](#s14) · [15 资金核算、独立风控与执行](#s15) · [16 观点演进、复盘与持续学习](#s16) |
| 个人事务与交互 | [17 生活、工作与学习](#s17) · [18 Telegram 与 Web 的日常使用](#s18) · [19 全过程记录、研究实验室与数据契约](#s19) |
| 实施与验收 | [20 源码落点与退出清单](#s20) · [21 数据迁移、切换与恢复](#s21) · [22 开发任务与依赖](#s22) · [23 Home Intel 集中验收与交付判断](#s23) |

<a name="s01"></a>

## 01　产品方向与第一条验收路径

OpenMausBot 是个人自用的 AI 原生投资与生活助手。**简单易用是唯一的产品原则。** 用户说一次目标，智能体可以在数周后继续推进，用户随时能追问、纠正、暂停和撤回。

**本次决定保留 OpenMausBot 的运行能力，彻底重写投资交易业务。** 生活、工作、学习共享同一套自主工作机制。事务各有负责人和成果，不能把家庭事务、工作资料或个人学习变成交易流程的附属数据。

**第一项验收**　用户已经委托，之后不再发命令、策略目录为空时，智能体仍能基于长期委托发现值得研究的问题、自己安排研究并提出可核实的决定。缺少依据应保留未知、安排后续工作。观察期间订单数必须为零。

### 目标体验示例 · 我不主动打开系统的那一天

周五下午，投资智能体持有一条观点，认为 BTC 现货需求不足，决定维持原持仓。它检查自己的证据时发现，只看了一家交易场所。于是它提出问题、指定另一组可比数据，委托独立复核，给自己留下唤醒条件。十分钟后另一份观察到达。它发现原有论据的覆盖面太窄，修改判断，并在组合层面提出新的目标。

同一天，生活助手在安排周末家庭出行。用户事先要求保留一笔可用现金。新投资意图会触及这条约束。系统把冲突交还投资智能体。它可以缩小计划、延后、换一种投资表达或者维持原状。周五晚上的 Telegram 摘要只需说清发生了什么、资产有没有变化、有没有事情需要我决定。

### 我不同意 AI 的那一刻

> “你说杠杆资金在推高价格。换个市场查，别把两个场所的成交额直接相加。”

助手找到被引用的那一版来信，把意见记为质疑，保留原判断。独立研究者先获得资产、时点、口径与问题，提交可复算的发现后才能接触原判断。受托投资智能体可以坚持原观点、修订观点、放弃行动或明确资料不足。用户可从同一条消息回到证据、意图和回执。任何一方都能看见变化原因。

产品名称统一为 OpenMausBot。用户看到的是委托、观点、依据、持仓、成果和生活安排。新目录、服务、提示、日志和页面用自然业务名称。不要从旧品牌、截图、菜单、配色、头像、角色数量或历史工单推导新交互。历史引用、原始证据和过渡映射保留原标识。

<a name="s02"></a>

## 02　原生架构审查与历史业务断点

以下结论来自 2026-12-19 对 [OpenMausBot 21750741](https://github.com/Oohaitao/OpenMausBot/commit/21750741c5b559016c3bbf4836f77290fe7392ff) 和 Home Intel 的只读审查。**所有数量均为审查时的历史快照。GBrain 已清空并重建，旧回执和 ID 不能证明新库中仍有记忆。** 下文用固定提交链接保留核查位置，当前实现以最新源码为准。

~~~text
观察工作进程按账户和标的轮询
  → 领取时间窗口，准备行情、模拟组合、交易所资金读数、匹配与风控状态
  → 空仓且无合格候选，提前返回
  → 分析角色比较指定候选，允许一次有限补证或拒绝选择
  → 拒绝选择，记录本轮结束。选中后，读取该策略版本的旧观点和决策记忆
  → 决策角色给出动作，程序更新观点、执行风险核算和观察计划
  → 到期后评价结果并复盘，后续研究问题等待合适的研究排程
~~~

### 三个会改变开发顺序的发现

**1．复盘问题没有进入后续研究。** Intel 数据库的 1,754 条已完成结果复盘中，1,549 条带非空后续研究建议，其中 689 条有明确的问题编号，状态均为 `AWAITING_ELIGIBLE_SCHEDULE`。按账户、所有者和原复盘事件编号关联，83 个研究作业中对应数为 **0**。689 条当时均可关联到带旧 GBrain 标识的量化记忆。当时唯一一条研究排程处于停用状态。

[生成问题](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/native_reflection.py#L298-L315) → [筛选可接收的问题](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/review_followup.py#L19-L84) → [由排程领取](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/native_research_schedule.py#L221-L247) → [接入实验并预约验证](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/research_jobs.py#L885-L896)。在所审源码中，仅排程调用 `next_reflection_input`。它还要求研究方式、市场、时间、证据和可见范围相符。**0 条关联证明正式交接没有发生**，无法据此推断所有问题都合格，或没有人用其他方式研究过同一主题。重新打开旧排程也无法解决由谁决定问题是否值得做、做完后如何改判。不要批量重放这 689 条。

**2．第一道筛选没有读取已有交易经验。** Intel 的观察、研究、记忆服务都启用了相关记忆能力。加密账户记忆开启，两个市场的分析角色均为读关、写关，决策角色均为读开、写关，研究与复盘角色读写均开。当时最后四个加密观察回执的分析记忆均是 `DISABLED`。依照[访问条件](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/quant_memory.py#L79-L103)及[调用先后](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/shadow_cycle.py#L276-L312)，若分析拒绝选择，能读取经验的决策角色就没有运行机会。这里能确定读取链路中断，不能推断读取后必然成交或提高收益。

应让受托投资智能体在提出问题时就读取相关经验与反证。独立复核工作可暂时隐藏主判断，避免先入为主。不要把所有角色的读写开关一起打开，也无须引入新权限体系。

**3．美股业务有实现片段，未证明在自动运行。** [观察调度器](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/shadow_cycle_worker.py#L30-L68)选择的是加密账户。仓库中能找到 [`equity_cycle.run`](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/equity_cycle.py#L134-L165)，没有找到正式代码对它的直接调度引用。Intel 的美股账户开启且处于观察模式，按该函数的 `equity-cycle:` 事件前缀查到 0 条，也没有查到该账户的同类观察、决定、风险事件。[行情采集](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/market_worker.py#L108-L128)是另一项工作。不能用采集器存活证明美股智能体已经在管理组合，也不能排除仓库外另有调用。

重构时，两个市场由相同的投资工作入口发起判断，各自提供交易时段、产品规格、汇率、结算、持仓和成本。保留各市场差异，避免再复制一套定时角色链。

<details>
<summary>展开查看旧交易调用链、实际观察回执和统计口径</summary>

| 关键问题 | 源码证据与影响 | 业务重建时应如何处理 |
|---|---|---|
| 谁决定何时思考 | [调度入口](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/shadow_cycle_worker.py#L30-L81)在加密观察账户循环前检查模型状态，依赖自动匹配开关。一个角色受限可使本轮该分支整体跳过。独立保护与其他工作路径另行运行 | 行情持续更新，委托因问题、重大变化、约定复核或结果返回而唤醒。模型不可用显示未决，不生成虚假等待意见 |
| 决策问题先被程序缩小 | [观察分支](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/shadow_cycle.py#L244-L265)在空仓且无合格候选时提前返回。[不选分支](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/shadow_cycle.py#L288-L312)先于决策与正式观点写入 | AI 可以在没有候选时立论、找证据、主动发起研究、保留现金。策略目录为空不妨碍形成判断。实盘准入另行核实 |
| 专业推理替代了负责人的完整工作 | [Codex 专业入口](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/drivers/codex.ts#L1546-L1561)要求只交 JSON 结果，[另一驱动](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/drivers/antigravity-professional.ts#L125-L143)拒绝工具和子任务。[研究源码任务有例外](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/professional-task.ts#L358-L386) | 负责人的普通智能体工作回合可以用工具、派研究和继续。结构化推理仍可承担有明确输入输出的子任务 |
| 补证与等待只在局部成立 | [分析补证](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/recorded_agent.py#L17-L34)在证据冻结条件下最多多问一轮，[每轮最多三项](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/decision_contract.py#L237-L253)。[预览判断](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/delegated_cognition.py#L443-L465)支持候选与等待条件，结果限预览 | 同一快照补证保留。需要未来数据、独立实验或其他市场时，保存待解决问题和期限，交回原委托续做 |
| 观点从属于策略 | [保存观点](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/shadow_plan_creation.py#L20-L42)按账户、标的、策略版本查找并更新原行。[决策结构](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/decision_contract.py#L44-L69)要求策略版本。库中 8 条观察观点对应 8 个不同版本，最高修订号 1,557 | 每个观点拥有稳定编号，修订追加，允许引用零个或多个策略。原来已有事件历史，不能把修订号解释成独立研究次数 |
| 有等待字段，缺少可执行接续 | [文本等待条件及记忆复查时间](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/decision_contract.py#L25-L51)与[预览数值条件](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/decision_contract.py#L156-L175)分开。前者的 `review_after` 属于 `MemoryUse`。未找到主要观察流程把这些字段注册成可恢复的条件工作 | 等待必须说清等什么、何时失效、谁接收结果。可计算条件复用现有信号和日程，需解释的变化由 AI 复核 |
| 美股方向被提前决定 | [美股观察函数](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/equity_cycle.py#L214-L255)先构造一个动作及数量，再允许确认该动作或等待 | 交易时段、成本、规格和可用资金作为工具结果。AI 给出组合目标与取舍，程序换算可执行数量 |
| 交易任务与普通学习隔离 | [共享发布](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/index.ts#L5198-L5205)和[工作流学习](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/index.ts#L5429-L5436)排除专业任务和量化关联任务，后者还排除群聊、无人值守与例行运行。[内部工具范围](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/index.ts#L13313-L13326)也排除群线程 | 保留账户边界。群内自然语言交办，宿主在关联的业务上下文处理，只回传合适的结论与原件引用。验证过的方法单独进入技能库 |
| 实盘执行也绑定策略 | [实盘决策](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_engines/live_cycle.py#L147-L183)、[准入核对](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_engines/live_execution_gate.py#L22-L55)、[候选核对](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_engines/live_execution_gate.py#L92-L100)、[执行与信号占用](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_engines/live_executor.py#L145-L261)及[订单父子关系](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_engines/live_journal.py#L84-L121)都有版本依赖 | 新意图用资金池、委托版本、观点版本和有效期识别。历史持仓沿用真实来源，先完成归属和保护迁移，禁止造一个虚拟策略版本绕过现有检查 |

审查时数据库累计有 7,596 条加密观察完成事件、2,798 条决策完成事件、992 条风险评估事件，其中观察完成事件有 4,822 条原因为未选择。它们混合多个版本和不同事件口径，无法按相邻数字计算漏斗成功率。主动等待本身可以是正确结论。应追查的是等待之后有没有继续负责的具体工作。

样本按 Intel 新加坡时间 2026-12-19 14:45 至 18:54 取数。BTC 有 84 个不同的三分钟匹配窗口，查到下列四个观察完成回执。

| 时间 | 实际回执 | 业务解释 |
|---|---|---|
| 14:51 | `BLOCKED / POOL_COMPARISON_SCOPE_INVALID` | 比较超出候选范围，不能计作市场判断 |
| 15:30 | `BLOCKED / ANALYSIS_EVIDENCE_REFERENCE_NOT_FROZEN` | 引用不在本轮冻结证据内，无法进入下一步 |
| 15:42、15:45 | `WAIT / NO_SELECTION` | AI 拒绝候选，未进入后续决策角色 |

四轮均显示交易所资金可读取，`used_for_sizing=false`。观察规模仍按模拟组合计算，属于现有模式边界。风险检查显示就绪，没有这四轮对应的新提案裁决。样本受前次限定观察窗口和后续模型暂停影响，**不能用 4/84 计算成功率**。当时实盘派发开关关闭，生效授权及执行日志表均无记录。该次审查没有验证真实成交路径。

- **宿主任务存量。** 13 个智能体，共 4,815 条任务，4,708 条带专业任务记录，其中 4,233 条完成、475 条失败。专业任务里 1,825 条为复盘、1,368 条为分析、1,239 条为决策。专业任务还包含原生推理之外的研究和新闻调用。宿主任务、业务事件与数据库运行记录粒度不同，不能相互相除或推导模型调用费用。
- **研究与记忆存量。** 作业表 83 条，完成 30、失败 52、取消 1。失败中 11 条无进展、11 条超过研究 Token 预算、7 条模型失败。实验表另有完成 28、失败 8。验证记录 15 条支持、5 条拒绝。量化记忆 1,098 条，1,083 条待验证、15 条获支持。1,139 条投递成功包含 1,098 条量化写入、40 条索引写入和 1 条其他记忆写入，不能当作 1,139 个独立有效结论。
- **历史错误归属。** 5,838 条复盘不可用事件中，4,354 条为当时专业角色未配置，最近一次止于 12 月 8 日 21:01。另有 1,213 条因缺少市场判断而不适合复盘。当时相关角色已配置，最近一条完成复盘在 12 月 19 日 16:01。不能把历史累计故障解释成当前全局中断。
- **检查办法。** 问题关联使用 `adaptive_engine_events.id` 与研究作业 `result.reflection_input.event_id`，同时限定所属账户与所有者。角色记忆比对服务开关、账户设置、角色读写位和当轮冻结输入。美股核查账户市场类型、事件前缀和入口直接引用。静态搜索不能排除外部脚本、动态装载及留存范围以外的历史记录。

</details>

<a name="s03"></a>

## 03　哪些能力保留，哪些需要新增

宿主可以推进一次目标，研究服务可以完成一次实验。缺少的关键关系是长期委托、尚未解决的问题、研究成果和后续判断之间的连接。优先复用以下实现。

| 能力与代码 | 现有能力 | 可复用的边界 |
|---|---|---|
| [单人目标](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/host/one-on-one-goals.ts#L52-L112)、[团队目标](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/group-goal-run.ts#L203-L234) | 能独立工作、选择成员、继续、等待用户、阻塞或结束。日程也能[启动目标](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/index.ts#L8962-L8972) | 这一目标运行器有[13 轮上限](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/group-goal-run.ts#L6-L13)。保留短任务上限，把跨周责任放在会话外 |
| [协调器](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/coordinator.ts#L40-L79)、[重启恢复](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/runtime/runtime.ts#L112-L154) | 父子任务、依赖、完成条件、回复唤醒、等待、重启后的重挂或有限重跑 | 已有外部动作、重复中断等会走不同分支。目标卡还有[独立收尾逻辑](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/index.ts#L9035-L9057)。业务要从已交付原件继续 |
| [分工和复核](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/skill-burger/delegate-step.ts#L52-L148)、[文件交接](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/host/handoff-files.ts#L246-L310) | 可以让多个成员承担独立交付，检查回复和传递文件 | 核心研究需把可读取的报告、数据时间、问题和结论对应起来。无需开发新的多智能体通信框架 |
| [例行任务](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/packages/phone-protocol/src/routines.ts#L13-L66)、[事件回执](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/routine-event-receipts.ts#L1-L30) | 一次、定时、周期和外部事件，已有一定期限的投递去重 | 事件送达和长期事项完成分开。一个到期条件对应一个委托版本，重复通知不重复创建业务动作 |
| [个人主动关注](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/host/proactive.ts#L275-L294)、[默认任务](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/host/default-watch.ts#L3-L12) | 已有邮件、日程、任务检查与简报，在相应连接可用时建立 | 依赖连接与适用环境。当时 Intel 只有两条停用的已完成一次性例行任务。不能宣称生活助手已常态运行 |
| [工作流暂停](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/skill-burger/run-state.ts#L1-L60)、[续做](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/skill-burger/runner.ts#L440-L469) | 等输入、等同伴、单次领取、失败步骤修复与续做 | 暂停状态有效期为 24 小时。[近期记录](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/skill-burger/history.ts#L112-L126)按工作流保留至多 12 项并处理待验证版本。长期委托不能靠延长临时令牌维持 |
| [执行选择](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/agent-execution.ts#L103-L136)、[版本验证](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/agent-execution.ts#L188-L212) | 已区分确定性复用、智能体判断、代码工作与独立复核。支持按修订和实际使用结果判定是否可直接复用 | 审查时 Intel 留存 7 组工作流、20 条历史，16 条成功、4 条失败，2 条带修订验证字段。记录有保留上限，不能当作全部执行量或投资有效性证明 |
| [Telegram 收件](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/host/telegram-inbox.ts#L109-L135)、[查原记录](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/host/telegram-quant.ts#L142-L161) | 群与私聊可投递到已有会话，保留引用、消息与线程关系，能查交易历史 | 日常入口保留。需要把用户引用的消息精确关联到当时的观点版本和成果 |
| [GBrain 工具](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/routes/gbrain-memory-tool.ts#L17-L47)、[账户记忆](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/role_memory.py#L36-L107) | 支持检索、读取、写入、撤回、回执。量化侧有可得时间、来源、反例、被看到、引用、采纳与拒绝记录 | 检索成功、观点改变、方法有效分别核实。GBrain 负责找回知识，原事实仍可追溯 |
| [研究作业](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/research_jobs.py#L613-L713)、[训练与验证](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/research_campaign.py#L172-L267)、[未来留出](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/validation_exposure.py#L168-L216) | 有恢复、训练、冻结、验证、反事实和研究跟进。研究工作进程能[推进多个队列](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/research_worker.py#L31-L55) | 保留研究执行能力，让 AI 通过问题调用。研究通过只说明满足相应检验标准，不产生交易授权 |

**新增范围**包括委托及修订、带期限的等待条件、问题与原件的交接、观点版本、独立组合意图、跨端追溯和经验被再次采用的记录。已有任务 ID、回执、日程、记忆和研究表能表达的内容继续使用。不要为了长期工作延长所有会话，或再建一套智能体平台。

<a name="s04"></a>

## 04　统一架构与边界

| 边界 | 应保留的职责 | 要改变的部分 |
|---|---|---|
| OpenMausBot | 唯一运行宿主，负责身份、会话、个人模型选择、工具、目标、委派、唤醒、恢复与交付 | 加入多次工作之间的委托版本、下一步与结果关联。投资细节移出通用宿主 |
| GBrain | 长期知识、个人偏好、证据索引、通用方法、反例和已失效的经验 | 关键事实保留来源与适用时间。余额、持仓、授权、执行状态由业务记录裁定 |
| Blueprint | 借用任务分解、依赖、节点说明、成果交接、模板复用 | 由 OpenMausBot 执行。无需安装第二个宿主、强制画布确认或另存一套个人记忆 |
| quant-trading-math | 提供可复算的专业数学方法，供智能体按问题选用 | 计算结果要交回当前问题，标明数据、成本、样本及局限，公式不代替投资判断 |
| 投资 | 保留行情、研究计算、真实账户读取、独立风控、执行与对账能力 | 按真实资金池组织组合决策。AI 按需选用策略、因子和信号作为证据 |
| 生活、工作、学习 | 共用同一责任人机制、时间安排、协作、记忆与交付 | 各自定义成果与完成条件，允许独立完成。跨领域只传必要的约束变化 |

```mermaid
flowchart TB
  TG["Telegram 日常交办"] <--> O["OpenMausBot · 委托、任务、唤醒和交付"]
  WEB["Web 证据与配置"] <--> O
  O <-->|推理请求与判断| API["第三方 API · GPT / Grok"]
  O <-->|独立任务与成果| CLI["Codex CLI / Grok Build CLI"]
  O <-->|带来源的知识| GB["GBrain · 专用 GPU 检索"]
  BP["Blueprint 分工与复用方法"] --> O
  O <--> I["投资负责人"]
  O <--> L["生活、工作和学习事项"]
  I <--> F["市场与账户事实"]
  I <--> R["独立研究与 quant-trading-math"]
  I -->|组合意图| V["独立风险核算"]
  V -->|冲突交回重议| I
  V -->|仅有效实盘授权| E["唯一执行入口"]
  E <--> P["订单、保护与对账"]
  P -->|真实回执| O
```

箭头表示数据和任务交接。投资、生活、工作、学习均能单独完成一项工作。API 推理与 CLI 执行相互独立。观察模式在风险回执处结束，禁止进入订单提交路径。组件可运行在同一宿主内，图中没有新增微服务的要求。

<a name="s05"></a>

## 05　长期委托与自主工作

一项长期委托包含目标、约束、责任智能体、可用资产或工具、已授权行动和打扰偏好。用户决定委托范围。投资智能体有权在委托内决定要做什么、采用什么方法、是否投资、风险配置和退出逻辑。程序给出可核实的事实、数量、可执行边界和结果。

| 主体 | 能自己决定 | 不能代替谁做决定 |
|---|---|---|
| 用户 | 目标、资产范围、真实账户授权、不可跨越的限制、纠正和终止 | 无须逐条编排内部任务或逐笔确认原授权内的业务 |
| 个人主智能体 | 解释长期目标，找出生活与投资冲突，协调注意力，选择汇报时机 | 不能擅自降低现金底线、发起对外承诺或改变账户权限 |
| 受托投资智能体 | 选择研究方法，决定投资与否、目标敞口、持有理由、退出条件及复审时机 | 不能声称已成交，不能突破授权和风险上限 |
| 临时研究任务 | 自选可复算的检验方法，提出相反结论，说明数据不足 | 无组合写入权，结论不直接触发订单 |
| 生活事务负责人 | 拆解长期目标，整理材料，安排已获委托的日程，核实结果 | 不因行程改变持仓，不自动发送未经授权的外部消息 |
| 独立计算、风控与执行 | 按事实计算数量，拒绝越界或已过期意图，处理已授权保护与对账 | 无权填补缺失的 AI 意见，不能自创交易方向 |

一个真实资金池只设一个当前负责组合决定的智能体。不同研究方向可以由它自己承担，也可以由它临时派发。跨市场共享抵押品时，由资金池负责人给出一份合并意图。各研究任务不能分别占用同一笔风险预算。

**区分偏好和授权**　“出行期间保留 64% 现金”是资源约束，“周末少打扰”是通知偏好，二者都不授权卖出。若当前现金已经低于底线，报告缺口、停止新增占用并交给 AI 重议。用户更新委托后，未执行的旧意图须对照新版本重新决定。

### 跨会话接续

1. 用户委托、本人纠正、观察条件满足、研究返回、保护异常和承诺到期，均携带来源事件号与发生时间。行情刷新只能更新事实，只有与现有意图有关或足以形成新问题的变化才唤醒相应委托。对未知市场，智能体可预约一次开放式检查。
2. 读取当前委托版本、待解决问题、上一次公开结论、相关事实差异、未决行动、下一项检查和适用记忆。只取当时已经可见的事实。模型与推理设置跟随当前智能体的个人选择。
3. AI 可以调用工具、建立或撤回观点、创建独立研究、形成意图、调整检查条件、提交成果或结束。每一步保存业务产物、证据引用、对外可解释的理由与待办。不要保存模型私有思维过程。
4. 等待外部证据时保存工作位置、唤醒条件和失效时间，释放会话资源。智能体可以自行设置下一次评估，也可以选择只有事实变化时才继续。
5. 重启后从未完成工作和真实回执继续。已完成子研究直接引用成果。结果未知的订单或外发动作先查原件。撤回委托后停止派生新动作，保留独立保护和历史。

实现时使用现有任务、会话、事件、定时唤醒与工具能力。只给委托增加必要的持久状态。没有新消息队列或常驻“岗位”的前提。AI 选择下一步的自由和程序限制副作用的责任相互独立。

| 工作状态 | 负责人接下来做什么 |
|---|---|
| 待处理、处理中 | 按委托版本与来源事件认领工作。同一事实重复投递只引用原工作，相关多条变化可合并处理 |
| 等证据、等条件、等本人 | 留下具体问题、已交付原件、等待对象、最迟检查时间和失效时间。结果返回、条件成立或到期时唤醒原负责人 |
| 已交付、终止 | 记录成果与实际回执。子任务结束只代表交付，父任务仍需明确处置。撤回后不再派生新工作 |
| 结果未知 | 保留原动作编号，先对账。已过期的结果仍可成为研究材料，不能触发过期行动 |

例如，AI 可以约定在另一场所的下一根完整小时线可用时复审，同时设定研究截止时间。系统检查事实是否到达，无需每分钟请求模型。证据始终缺失时交回“资料不足”和后续安排。

<a name="s06"></a>

## 06　GPT 与 Grok 的第三方 API 推理

**已确定的设计，运行代码仍需改造。** 对话、规划、市场分析、投资决定、复盘和后台判断都通过 sub2api 等第三方服务商提供的模型 API 完成。智能体沿用用户选择的服务实例、模型和推理强度，临时覆盖仅限指定会话。即使没有安装 CLI，智能体仍能对话、查阅获准的事实、安排工作并形成判断。

| 场景 | 正确行为 |
|---|---|
| 用户把 GPT 换为 Grok | 新的推理请求使用所选服务与模型。进行中的任务保留启动快照，CLI 选择不变 |
| API 调用失败、超时或额度不可用 | 记录实际状态与可接续的工作，缺失的判断保持未决。不能切到 CLI 填补意见 |
| 智能体需要使用工具 | 宿主按请求调用查询、计算、研究或工作工具，交回原始结果，智能体自己选择下一步 |
| 需要明确结构的输出 | 对可核对的业务产物约定字段，保留原始回执。不把整项长期工作限制成一次 JSON 输出 |

从[现有专业调用入口](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/index.ts#L9610-L9648)和[专业任务校验](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/professional-task.ts#L352-L410)追踪推理路径。服务端读取已有智能体选择，按实际服务能力发起请求，记录请求号、模型、状态和可得的用量。服务未提供的字段标为未知。业务模块不另存一套模型绑定，不记录密钥或模型私有思维过程。

<a name="s07"></a>

## 07　Codex CLI 与 Grok Build CLI 独立执行

**CLI 只接收明确的执行任务。** GPT 或 Grok 均可委派给任一已配置的 CLI，也可完全不使用 CLI。执行器、执行模型、强度、凭据、会话、用量和错误分别管理。不得按推理模型、供应商、岗位或市场自动指定执行器，反向选择同样禁止。

| 需要处理的现有实现 | 替换方式 |
|---|---|
| [执行计划](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/agent-execution.ts#L103-L136)按 `executionProvider(agentSelection)` 派生默认引擎 | 是否需要执行由任务目标决定。确需 CLI 时仅读取明确指定或用户配置的执行资源。缺少配置只影响该执行任务 |
| [全局 CLI 配置](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/shared/agent-cli-config.ts#L1-L34)有供应商专属路由和旧默认值 | 保留可用的独立执行配置与用户选择，取消供应商亲和规则。历史绑定有歧义时列为待选择，不凭当前聊天模型猜测 |
| [宿主分发点](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/index.ts#L12440-L12462)与旧推理驱动共用模型选择 | 分别处理推理请求与任务委派。保留已验证技能复用、工作目录、产物收取与执行回执，旧执行层级不约束产品流程 |

**交接示例**　投资负责人要求用一份冻结样本复算交易成本。执行任务携带 `work_id`、目标、输入引用、工作目录、交付标准与截止时间。CLI 返回 `run_id`、执行配置快照、状态、脚本及报告引用、错误或缺项。负责人读取成果，自行判断采纳与否。CLI 无权根据研究结果直接交易。

CLI 不可用时仅标记该任务等待或失败。对话、已验证的本地计算和其他不依赖它的事项可继续。模型服务与 CLI 不互作备用通道，恢复时优先读取原任务结果。

<a name="s08"></a>

## 08　GBrain 专用 GPU 与检索边界

GBrain 源码已发布到 [Oohaitao/gbrain 的 master 分支，提交 38ecad55](https://github.com/Oohaitao/gbrain/commit/38ecad55224b2905c39e1809616e32a4e0f56828)。这里固定引用[该提交的升级记录](https://github.com/Oohaitao/gbrain/blob/38ecad55224b2905c39e1809616e32a4e0f56828/docs/guides/gpu-bf16-768d-retrieval-upgrade-2026-12-19.md)，仓库保留[同版离线参考](reference/gpu-bf16-768d-retrieval-upgrade-2026-12-19.md)。用户确认历史记忆已清空、检索已切换到专用显卡。以下配置和性能来自该记录，本次文档发布没有重新压测。

| 范围 | 2026-12-19 升级基线 |
|---|---|
| 专用向量服务 | NVIDIA RTX A3000 12 GB，EmbeddingGemma 2 BF16，原生 768 维，4 个并发槽 |
| 长文本 | 每块最多 2,048 token，重叠 128 token，保留原文。长事实按父事实聚合，命中分块可回原件 |
| 检索 | PostgreSQL、pgvector、`halfvec(768)`、HNSW。检索端去重，默认关闭独立 Reranker |
| 重建范围 | GBrain 历史内容清空，源定义与 OAuth 客户端保留。不要由 OpenMausBot 重新初始化库或自动轮换凭据 |
| 原报告性能 | 短查询向量化单并发中位 9.71 ms，10 并发 P95 为 26.57 ms。热读 SQL 24.42 ms 属于指定样本，不代表完整业务延迟或服务承诺 |

OpenMausBot 通过[共享知识客户端](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/shared-memory.ts#L191-L226)和[账户记忆客户端](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/gbrain_client.py#L22-L68)接入 GBrain。维度、向量生成、切块、索引和排序属于 GBrain。业务端提交原始材料、来源、可见范围与首次可用时间，读取匹配片段与原件引用。避免写死旧维度、旧分块长度、机器地址或重排服务存在性。GPU 在这里承担向量检索相关计算，与对话模型和 CLI 执行配置独立。

<a name="s09"></a>

## 09　清空后的记忆初始化与知识进化

**按空库起步。** 清空前曾记录的 1,098 条量化记忆、1,139 条投递记录和 689 条带编号问题只用于解释旧流程。GBrain 重建不能证明 OpenMausBot 的业务表、队列、缓存或旧检索引用同步清空。当前有多少新记忆、是否发生过自动回灌，均须用新库实际回执核实。

### 先确定哪些内容允许写入

1. 开发时只读核对 GBrain 的重建边界、源与客户端可用性，并检查[记忆工作进程](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/memory_worker.py#L25-L41)。它先投递未完成记录，再从周期、复盘、结果、美股和研究作业恢复缺项。**仅检查待投递队列无法排除历史回灌。**
2. 逐项核对 `adaptive_memory_records.gbrain_id`、`pending_memory_receipts`、`ecosystem_memory_outbox`、[投递与缺项恢复](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/quant_memory.py#L2455-L2670)、共享文档回执与本地检索缓存。旧远端 ID 仅用于历史追查，不得作为新库命中或当前成功回执。读取账户经验也要识别旧本地副本，不能只过滤远端返回。
3. 为该次重建保存一个可核实的时间界线或版本标识。投递、重试、历史补齐与召回使用同一界线，按**原始来源及其首次可用时间**判断。不能因为今天重新排队就把旧材料当新材料。无法确认归属时保持历史只读，暂不发布。不要猜测重建的具体分钟。
4. 保留原始账本、交易、用户配置、来源与研究证据。禁止批量回填旧复盘、聊天和临时判断，不清理生产业务表。确需恢复的长期偏好由有效原件重建，经过重新验证的方法作为新版本写入并注明原始出处。
5. 首条新记忆来自新的真实交办或研究。按来源和修订关联写入请求、GBrain 回执及新 ID。新任务能召回、引用、纠正或撤销该记录，才算贯通。空结果、服务不可达、权限未启用与记录失效分别展示。

| 材料 | 主要存放位置 | 读取与修正规则 |
|---|---|---|
| 用户目标、偏好、修订和承诺 | 当前委托与事务记录 | 用户明确纠正优先。保存生效期和取代关系，过期条件停止参与 |
| 市场、账户、订单与投递事实 | 原有行情、业务账本和回执 | 以来源记录为准，不能用语义搜索结果覆盖余额或成交 |
| 不同智能体的观点 | 版本化观点、证据引用和反证 | 允许同时存在相反观点。新版本记录改变理由，旧版本按原时点读取 |
| 研究资料和经验 | 原件及 GBrain 可检索摘要 | 记录可得时间、适用市场、时间范围、反例与撤回原因。未复核的经验只能提示下一次研究 |
| 可复用的方法 | 现有技能和任务产物 | 固定输入定义、代码与版本、已知限制、效果证据及退回版本。不能自动提高交易权限 |

### 经验如何影响下一次判断

沿用[本地时点与版本约束](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/quant_memory.py#L446-L477)、[证据核实](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/quant_memory.py#L227-L255)和[反例保留](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/role_memory.py#L71-L107)。投资负责人还需能在没有策略版本时找回适用的组合经验。

新证据先标为待验证。保留问题、适用范围、反证、首次可用时间和原始成果。下一次工作分开记录看见、引用、采纳与拒绝，指出影响了哪项决定。纠正后，旧版本退出新召回，受影响的未结事项交还负责人。历史记录只显示当时实际可见且仍有留存依据的材料。

专业任务保留账户与市场边界。共享知识只接收经过核实且去除账户私有内容的方法、输入条件、局限和反例。GBrain 不可用时如实标记，已确认的账本与原件仍可使用，依赖缺失证据的判断保持未决。

<a name="s10"></a>

## 10　Blueprint 的分工与能力复用

[项目融合记录](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/docs/integration/quant-math-blueprint/README.md#L41-L53)选择独立实现交接设计，沿用本项目运行机制。核查固定版本 [Blueprint 原始说明](https://github.com/wbohui123-sys/blueprint/blob/1a35b21f8fc8f52c5f886a2cf783c0f4aea21f35/README.zh-CN.md) 以及[分工技能](https://github.com/wbohui123-sys/blueprint/blob/1a35b21f8fc8f52c5f886a2cf783c0f4aea21f35/blueprint/技能/分工/SKILL.md)可见，原插件依赖 DSH，其中这条分工路径要求用户确认并启动节点。照搬会使个人无人值守工作重新依赖人工派单。

把[模板的树形结构](https://github.com/wbohui123-sys/blueprint/blob/1a35b21f8fc8f52c5f886a2cf783c0f4aea21f35/blueprint/模板/README.md)映射为可复用的工作方法。每个节点只写问题、输入原件、依赖、交付标准和结果引用。简单问题自己处理，只有需要独立交付或反证时才分工。缺文件只补交文件，已有结果不重跑。智能体负责选择、修改和结束任务，不要求个人用户维护工作流图。

区分两类复用。**方法模板**可以保留需要 AI 判断的分支。**确定性技能**须以同一修订的实际成功记录为依据，失败后停用直接复用资格。现有验证器已具备这部分判断，新增工作集中在如何从专业成果提炼出适用范围、输入单位、反例和新任务中的验证结果。

| 情况 | 负责人怎么做 |
|---|---|
| 单人可以完成 | 选用已有工具或直接交付，避免无意义的拆分 |
| 需要独立结论 | 只给复核者必要输入与交付标准。不同任务按照依赖接续，先接收原件再决定是否采纳 |
| 同伴只交回文字但缺报告 | 沿用原任务要求补交缺失原件。已完成步骤不重复执行 |
| 出现可复用方法 | 保存方法版本、输入、已知限制、产物范例和失败反例。跨任务验证后才复用确定性步骤，失败时退回待核实版本 |

Blueprint 提供工作组织方法。当前宿主沿用已有任务、技能、附件、例行任务和回执，不要求用户安装或维护第二个智能体平台。

<a name="s11"></a>

## 11　quant-trading-math 与独立研究

已在 [Python 依赖](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/pyproject.toml#L1-L10)固定到 [19e52378](https://github.com/51bodila/quant-trading-math/tree/19e52378e8ac499bd833d51c35bb6efbadf4315c)，审查时 Intel 运行环境安装版本为 1.2.0。[现有计算代码](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/research_math.py#L1-L82)直接调用概率夏普比率、经多重尝试调整的夏普比率与最短记录长度。组合尾部风险、执行偏差等还包含[项目自己的计算](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/research_math.py#L128-L192)。

研究从具体问题发起，例如“此前拒绝入场是否经常避开了成本高于预期收益的机会”。先冻结当时可见的行情和全部可比候选，按交易场所、产品、标的、周期、事件时间、取得时间和计价单位组织数据。比较含手续费、滑点、资金费与适用汇率后的净结果。训练和选择用过的样本显式标注，独立检验使用未参与挑选的留出期或未来观察。样本不够就写出缺口和下一次可检查时间。不能把[同窗排名](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/research_campaign.py#L295-L305)或两名智能体的共识写成独立验证。

研究交付至少包括输入快照、计算方法与版本、观察区间、成本口径、样本数量、尝试次数、基准、结果、反例和未知项。样本太短或公式前提不成立时报告原因。方法有效、投资意图合规、真实成交是三项独立结论。

<a name="s12"></a>

## 12　从策略选择重建为组合投资管理

**从真实资金池及个人目标出发。** 负责人检查当前持仓、在途动作、现金需要、市场变化和未解决问题，决定先查什么、是否需要反证、是否承担风险以及何时复审。信号触发仅提示事实发生变化，不能直接生成订单。

| 同一件事 | 应交回的结果 |
|---|---|
| 没有候选策略 | AI 可提出新观点、比较旧经验、委派研究，或说明依据不足并约定下一次检查 |
| 有策略但证据矛盾 | 说明适用条件、否决原因和缺失材料，可选零项或多项证据。保留不同解释 |
| 已有持仓 | 先核实原始归属、当前净敞口和保护状态。允许修正持有逻辑，不强制重新匹配入场策略 |
| 没有行动 | 主动等待、维持原状、证据缺口、模型不可用、风控拒绝分开记录。前两项有明确判断，后三项不得伪造成判断 |

每份意图绑定委托与观点版本、资金池、组合快照、账户与产品、目标敞口、适用期限、最大风险、退出逻辑和下一次复核。一个观点可以没有交易意图。**没有策略也能提出观点，不会由此放宽真实交易的准入条件。**

<a name="s13"></a>

## 13　市场上下文、新闻与资金输入

### 用户控制范围，AI 说明实际取材

在委托中提供“市场上下文”入口。默认让 AI 按任务选择，用户可限定市场、产品、周期、回看区间、数据来源、必看和排除项。允许只影响本次复核。保存偏好修订与适用范围，开始判断时固定本次选择。必要的资金、授权与风险事实不能因显示偏好被忽略。

| 数据组 | 供研究与决策使用 | 原件需要能回答 |
|---|---|---|
| 价格和交易 | K 线、成交、盘口、价差、流动性与波动 | 哪个交易场所、产品、计价币、周期？是否已收盘？缺了哪些时间段？ |
| 衍生品和链上 | 持仓量、资金费、基差、清算或钱包变化 | 来源、合约、方向、结算时点和单位是否可比？链上观察是否经过独立检验？ |
| 新闻和宏观 | 原文、来源、发布时间、修订、事件影响与不确定性 | 何时首次能看到？转载是否重复？事后更正是否混入历史？ |
| 因子和策略 | 定义版本、样本、成本、覆盖、可复算特征和研究结果 | AI 选择或排除什么？某项缺失是否影响判断？ |
| 资金与持仓 | 真实账户读数、共享抵押、保护单、在途数量、生活现金预留与模拟账本 | 读数采集时间、可用范围、币种与汇率是什么？本次是否用于数量核算？ |

数据源必须带交易场所、标的、市场类型、链与合约标识（如适用）、单位、周期、事件时间、取得时间和首次可用时间。链上转账观察不能直接当成期货因子。原始输入、选用字段、被剔除项与理由、模型实际回执分别可查。

展示从**允许的范围 → 实际取得 → 交给模型 → AI 引用或拒绝 → 缺失与影响**的差异。例子是用户允许两家交易场所，实际第二家超时。系统保留超时、第一家数据与 AI 如何处理缺口，不显示“两家一致”。模型收到某字段不能直接推断它采纳了该字段。

加密资产、美股相关代币和股票基础资产分别保留产品类型、发行与结算方式、交易日历、公司行动和流动性。不得直接合并不同产品的价格和成交量。历史快照只读，要求新数据时新增一次复核。

<a name="s14"></a>

## 14　自主研究与投资判断

临时研究单描述问题、观察截止时间、允许看的材料、检验标准、交付期限和成果引用。对独立复核，隐藏原投资结论与目标权重，先保存反例和方法，再允许对照。来自同一上游或同一时间段的复制品只算一份证据。两名模型得出相似意见，也不能当作两组独立市场样本。

多个研究结果冲突时，负责人必须解释取舍、仍缺什么、什么条件会让它改判。允许明确保留分歧。对已过期的机会，迟到研究可更新知识，不可恢复旧的交易意图。

**一个可复算的工作例子**　负责人收到第二场所的数据，先比对币种、市场类型、成交口径与时段，要求复核者检验“现货需求不足”是否仍成立。以下示例仅展示判断的部分字段，真实研究须绑定完整来源。

```json
{
  "mandate": "personal-portfolio",
  "revision": 4,
  "trigger": "evidence:spot-comparison:2",
  "as_of": "2026-12-18T16:25:00+08:00",
  "revises": "view:btc:3",
  "finding": "另一场所的买入量增加，单一市场的缩量不足以支持原判断",
  "evidence": ["spot-a:1610", "spot-b:1620"],
  "counterpoint": "合约未平仓量仍高，跨市场比较没有消除杠杆风险",
  "decision": {"kind": "propose", "asset": "BTC", "target_weight": 0.15},
  "invalidation": "买盘再次转弱，或现金约束发生变化",
  "next_review": "2026-12-18T20:00:00+08:00"
}
```

这是一份拟议决定样例。目标权重采用 0 至 1 的比例。真实版本另带账户、场所、资产标识、决策者、意图期限与组合快照引用。缺失权重表示未决，明确的零表示清仓意图，维持原状单独记录。示例本身无法提交到交易所。

**复核和验证各自解决不同问题。** 独立复核用于挑战原有解释，独立样本用于判断方法能否推广。结果可能为支持、反驳或证据不足。AI 给出选择和重议条件，用户的质疑不能直接改写投资结论。

<a name="s15"></a>

## 15　资金核算、独立风控与执行

[真实资金读取](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_market_capital.py#L78-L171)、[组合限制](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/portfolio_risk.py#L5-L51)、[交易回执核对](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_engines/live_reconciliation.py#L229-L295)已具备部分基础。研究任务、观察委托和真实账户写入授权三者分别表达。AI 有权在策略目录为空时形成观点，不能借此取得额外交易权限。

1. 智能体提出带时间范围的投资假设、相反证据、持有理由、计划风险、目标敞口和退出条件。可主动等待，可继续持有，可提出降低或提高风险。空策略库只表示没有方法可直接复用。
2. 工具返回成分风险、关联敞口、费用、预期滑点、可能跨越的资金费结算、压力情景和测算误差。说明数据、单位、估值时间和不可得项。模型的主观信心不能当作胜率。没有可信预期收益时不展示虚构净优势。
3. 负责人查看可行性结果，给出最终组合意图。智能体选择取舍，计算程序核准数量。超过限制时回传冲突与可行区间，让 AI 再决定。不能静默截断仓位并记录成 AI 的同意。
4. 使用账户权益、可用余额、实际持仓、保护状态和已确认的在途净增减量。现货示例的待调整量等于目标市值除以参考价，再扣除已持有量和已确认在途净量。期货另用合约乘数、方向、保证金模式、杠杆和结算规则。不同币种须有当时的换算来源。
5. 最后复核交易授权、风险、精度、价格、时限和成交状态。观察环境只能生成意图和可行性结论。真实执行沿用已有的账户授权与唯一订单意图。相同意图只能提交一次，结果不明先查原单，部分成交以真实净仓修正保护。
6. 以交易所回执、费用和结算确认真实结果。区分未行动、主动等待、证据缺口、风险拒绝、执行未知、成交待结算与已结算。只读观察和事后假设损益不进入账户收益。

跨市场按实际共用的资金池合并风险敞口和预留资金，同一笔抵押品或已锁定的在途资金只计一次。计算须标明账户可用数是否已扣冻结额。无法确认真实资金、持仓归属或保护情况时，停止新增风险，返回缺失事实。

### 三种不同的复核结果

以下是原型中的虚构数字，全部用于观察。

| 同一原始持仓 | 独立发现 | 新判断与测算 | 实际结果 |
|---|---|---|---|
| BTC 12% | 第二场所成交量上升 26%，主动买入量占 61% | 目标提至 15%，组合净值 128,640 USD，对应差额 +3,859.20 USD | 现金底线若为 64%，目标现金 62% 触发冲突，实际仍 12% |
| BTC 12% | 资金费缺少结算记录 | 意图待复核，等待原始记录 | 目标未知，不能当成 0 |
| BTC 12% | 假设 BTC 单独下跌 20%，其他资产不变 | 目标降至 8%，估算组合冲击从 2.4% 变为 1.6% | 压力情景没有发生，不能算作避免的损失 |

![同一份投资判断的复核报告，原目标、新目标和持仓单独显示](design/openmausbot-review.webp)

**保护独立运行**　智能体、模型、行情研究或 Telegram 不可用时，保留已授权的持仓保护、交易事实采集与对账。依赖新判断的行动保持未决。恢复后检查原意图期限，先处理真实持仓和未知结果，再依据最新事实让 AI 重议。不能用规则输出填补缺失的 AI 决定。

<a name="s16"></a>

## 16　观点演进、复盘与持续学习

每次复议追加新版本，关联原判断、当时的证据、用户质疑、新发现和未决项。维持原判断也要保留原因。**观点变化、行动变化和真实持仓变化分别呈现。**

**事前承诺。** 重要判断保留预测对象、观察期、基准、证伪条件和当时的可执行性。成熟后，比较净收益、最大不利变化、是否遵守预设风险、等待的机会成本及预测是否得到支持。区分判断、仓位、费用、执行失误和资料不足。已计入成交价的冲击不得重复扣减。

**验证改变行为的证据。** 记录被召回的经验、实际采纳或拒绝的原因、哪一项决定改变以及后续结果。冻结同批输入，对照有无这条经验时的结果。一次成功只产生候选经验。相同窗口回放不能增加独立样本数。若效果变差，停止调用对应技能版本，保留原件和反证。失效或撤回的经验不可用于新的决定。

### 一个复盘问题如何结束

1. 到期后将结果与原预测、基准、持有成本和风险约束对照。技术失败单独归因，不当作市场研判。
2. 复盘产生问题时带上来源事件、原观点与有效期限，直接交给当前委托负责人。负责人可合并、暂缓、拒绝或发起研究，写明理由和下次检查条件。定期研究可以保留，不能成为唯一接收方。
3. 创建研究时保存 `question_id → work_id → study_id / job_id`。回执到达触发同一负责人的重议。失败只补缺项，重复回执不增加样本。已过期的交易机会只影响后续认识。
4. 最终关联 `原观点 → 研究原件 → 处置 → 新观点或维持理由 → 后续结果`。只有能说明以后哪次工作用了什么证据，才可认定知识被使用。有效性另行验证。

<a name="s17"></a>

## 17　生活、工作与学习

生活助手也接受长期目标，拥有自己的承诺、时间约束、资料来源和交付结果。家庭事务不必依附投资活动。跨领域只传递用户指定的可用时间、需要保留的资金或通知偏好。

| 用户交办 | 助手主动推进的工作 | 什么算完成 |
|---|---|---|
| “周末陪家人，周一再发研究。” | 识别时区和本次范围，把一般消息合并到周一，风险异常与出行突变单独处理 | 一次汇总可回到原件，过期的普通提醒不逐条补发，周末结束恢复常态 |
| “下个月出行前帮我准备好。” | 从已授权资料整理日期、路线、待确认项目、证件和费用，检查缺口，在最晚可处理日期前提醒 | 一份随变更更新的清单，已办、缺件和必须本人决定的事项分开。不擅自订票或付款 |
| “家里那件维修已经处理过了。” | 把纠正关联回原事项，撤销未发提醒，对未来同类事项确认影响范围 | Web 和 Telegram 都不再把已处理事项列为未办 |
| “以后给家里留足两个月现金。” | 先核实支出基数、币种、可用时间与资金来源。缺口明确后形成一条可修订的长期约束 | 现金测算可追溯，投资负责人收到约束变化，不能将该句话视为卖出指令 |
| “周五前整理项目风险，等对方补齐数据。” | 从附件提取缺项、预约检查，资料到达后续做，必要时派独立核对 | 保存报告原件、所用资料版本和未解决问题。尚未授权的外发只形成草稿 |
| “学会判断回测是不是过拟合。” | 从实际研究中选去除账户信息的案例，安排练习与间隔复习，根据错误换题 | 用一份新样本展示能否识别偏差，记录错误修正。完成阅读不等于掌握 |

学习任务保留目标、练习、错误原因、反馈和下一次复习时间。工作任务保留原件、截止时间、依赖与交付证据。即使没有任何投资账户，这两类工作和生活事项仍能运行。只有相关的有效约束跨领域传递。旅行发生变更时，投资负责人只需知道预留金额、币种和有效期。

### 需要打扰用户的时候

- 立即告知已确认的持仓保护缺失、执行结果未知或即将错过且不可逆的个人事项。重复消息关联到原来的事项。
- 普通研究和可推迟事项遵循用户的汇总时段。没有重要变化时不重复发同一份摘要。
- 买票、付款、向他人发送材料等外部行为遵守用户已有明确授权。没有授权时交付可编辑的草稿和待决定项。已经允许的常规工作不层层确认。
- 区分草稿、待处理、等待外部答复、已交付、被撤回、结果未知。一次提醒能结束本次任务，不能因此误删长期安排。

<a name="s18"></a>

## 18　Telegram 与 Web 的日常使用

Telegram 是日常入口。用户可以用自然语言交办，引用旧消息质疑结论、补充资料、修订委托、暂停或撤回工作。回复先说变化、理由、实际结果、下一步和需要本人决定的事项。长材料放入同一事项的 Web 详情，保留原件入口。

| 操作 | 两端如何保持一致 |
|---|---|
| 引用一条过去的判断 | 从渠道、会话、话题与消息号找到当时的观点版本。若引用已失效，显示可选择的候选记录，不能默认为最新观点 |
| 发来文件或纠正 | 关联原事项和版本，仅补充所缺资料。Web 展示来源和修订差异。已撤销的动作不因旧回复重新生效 |
| 查看进度和结果 | 统一使用原任务、成果和回执。送达、用户已读和任务完成分别表示，无法确认时如实显示 |
| 群内交办涉及私人资料 | 宿主在已授权的业务上下文执行，仅返回适合该会话的摘要及原件引用。复用现有账户与渠道边界 |

### 原型评审入口

下载 HTML 文件后用浏览器打开即可。页面不依赖构建、账号、外部字体或网络。日期固定在虚构的 12 月 16 日至 18 日，统一使用新加坡时间。页面本身不会调用模型、交易所、记忆库或消息服务。GitHub 文件页可用“Download raw file”下载。

| 想确认的体验 | 在页面中操作 | 应当看到的结果 |
|---|---|---|
| 无人催办 | 今日来信 → 我在跟进 → 是谁在推动 BTC 上涨 → 快进到 16:25 | 发现覆盖缺口，自主研究，出现第 4 版来信。快进仅用于演示 |
| 不同意 AI | 提出质疑 → 选择情景 → 查看独立研究计划 → 演示研究返回 | 呈现问题、独立发现、投资决定与原持仓。可切换情景 |
| 追查历史 | 在观点演变中切回 12.16 → 当时的依据 → 核对来源 | 只看到当时的材料，后来证据不会进入过去 |
| 生活与投资冲突 | 右上角设置 → 我的委托 → 最低现金比例改为 64%，再选现货复核 → 核算组合变化 | BTC 意图 15% 对应现金 62%，低于底线，显示冲突，可查看 AI 如何重议，持仓仍为 12% |
| 管理生活 | 生活安排 → 调整安排 → 普通研究消息延至周一早上汇总 → 保存 → 预览 Telegram 摘要 | 周末一般消息延后，保护与异常仍保留。没有真实投递 |
| 留下意见 | 右上角设置 → 原型评审与导出 | 把意见保存到本机或导出文本。用户在对话中明确确认后再实施 |

三种复核情景从同一个 12.18 快照分支，演示仅保留最后一次分支。自由问题可保存为本机草稿，预设短语可打开相应功能。脚本只演示交互，不代表智能体已经具备研究能力。正式系统保留每次质疑和分支，不能覆盖历史。可从设置重置演示。

![今日来信，展示一项可质疑的判断、正在开展的工作和当前组合](design/openmausbot-letter.webp)

**首版演示验证记录**　使用 Intel 上的 Chromium 验证自主复核、用户质疑、资产和现金约束、历史回看、周末安排、消息预览及本机状态恢复。360、390、768、1024 像素宽度下检查重议来信无横向溢出，另核对笔记本和桌面截图。已在浏览器断网状态下通过本地文件完成键盘查看、切换、意见导出，未发出网络请求。这里验证的是演示交互，未连接模型、账户、真实 Telegram 或生产调度。

原型采用来信作为入口，四个视图、文案、图形和交互都可调整。确认设计只确定后续开发方向，不授权实盘或向外部发送信息。

<a name="s19"></a>

## 19　全过程记录、研究实验室与数据契约

### 用户看到的一条记录

列表按事项组织，默认显示最近变化、当前决定、资产是否改变、未决原因和下次检查。展开后按时间查看委托和输入版本、工具和研究原件、AI 选择与反证、独立核算、真实回执、复盘和知识修订。每一步显示时间、来源、状态和关联编号，能按当时的时点还原。将原始字段与技术错误放在可展开详情。缺失项明示，原始证据不得用当前数据补齐。

**因子与策略实验室**覆盖因子定义与历史值、策略版本、信号、研究作业、实验步骤、回测、独立验证、审批历史及复盘问题。已有的[交易记录导航](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/src/modules/quant/record-navigation.ts#L37-L56)和[研究步骤分页](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/src/modules/quant/StrategyResearchHistory.tsx#L181-L211)可复用。逐项核对长列表，补齐分页、日期、市场、标的、状态、关键词和稳定排序。大数据集按页查询，显示总量或明确的下一页。更换筛选回首屏，打开原件再返回时恢复筛选、页码与选中项，子表各自分页。关键结果优先，细节按需展开，窄屏可单独读一条记录。

### 最少要持久化的关系

| 对象 | 关键字段 | 必须保持的事实 |
|---|---|---|
| 委托 mandate | id、owner、scope、agent、revision、goal、constraints、有效期 | 一次修订只对生效后的动作有效。暂停与撤销可回查 |
| 观点 view | id、previous、mandate_revision、as_of、claim、counter、evidence_refs、下次复审条件 | 历史资料的可得时间不晚于判断时间，修订追加新版本 |
| 工作 work | id、mandate_id、parent、trigger_id、intent、resume_at、等待条件、artifact_refs、state | 同事件不重复领取，已交回的产物可以直接接续 |
| 研究 study | question_id、work_id、question、独立输入范围、method_version、sample_bounds、finding、unknowns | 先存独立发现，再展示原判断，重叠样本不得重复计数 |
| 投资意图 intent | id、view_id、mandate_revision、pool_id、account、market、snapshot_id、有效期、目标敞口、最大风险、退出逻辑 | AI 意见、风控结果、交易所状态和实际持仓独立存储 |
| 生活事项 commitment | due_at、timezone、dependencies、个人偏好引用、结果与投递引用 | 安排、实际执行、收件确认相互独立。私人细节不随意跨域传播 |
| 结果 outcome | 原始判断、实际回执、成熟时间、成本、基准、反证、记忆来源 | 未到期或缺失结算不能计为已验证收益 |
| 证据 evidence | ref、来源、时点、修订、内容标识、实际用途 | 原件和可得时间可查，保留未取到的原因 |
| 回执 receipt | work_id 或 intent_id、原动作 ID、服务状态、时间、原件引用 | 同一回执不能重复入账。真实账户和模拟账本分开 |
| 记忆引用 knowledge | source、业务引用、重建版本、远端 ID、首次可用与撤回时间 | 旧引用不能伪装成新库命中，知识不能改变授权 |

### 拟议调用边界

| 操作 | 传入与返回 | 恢复和异常 |
|---|---|---|
| `GET /api/mandates/{id}/brief` | 当前委托、观点版本、正在做的事、待用户决定项、下一检查 | 只读，不触发 AI，不改变工作状态 |
| `POST /api/views/{id}/challenges` | 原版本、用户问题、消息号，返回同一个研究引用 | 同消息重试返回原记录，过时观点允许质疑但不直接覆盖新版本 |
| `GET /api/views/{id}/evidence` | 当时实际使用的输入、来源与可见性 | 缺项保留，禁止用最新行情补齐 |
| `POST /api/mandates/{id}/revisions` | 已读版本、修改项、生效范围，返回新版本 | 并发更新先展示差异。不能将偏好修订升级为交易授权 |
| `GET /api/work/{id}` | 来源、成果、等待条件、最新状态和交付回执 | Web 和 Telegram 共享，按引用回到同一条原件 |

投资工具中的“测算影响”和“提交有效意图”分开。前端查看、质疑、复核、打开历史记录均不会提交订单。交易写入仅由原授权范围内的执行入口处理。新路径优先复用现有接口，若语义相同不再添加一套同义操作。

数据关系与接口为拟议设计，实际实现先核对已有对象与字段。保持同一个委托编号贯穿两端、执行、研究和结果。

<a name="s20"></a>

## 20　源码落点与退出清单

在现有仓库使用 TypeScript 宿主、React 界面、Python 专业计算与原有存储。以下名称表达职责，可由同一进程或现有表承载。先查现有事实和主键，再补表达不了的关系。不要为每个名词建服务。

| 责任 | 可直接核查的现有技术入口 | 拟实现或替代的业务 |
|---|---|---|
| 自主工作与恢复 | `server/runtime/runtime.ts`、`server/runtime-coordinator.ts`、`server/skill-burger/delegate-step.ts`、`server/routine-event-receipts.ts` | 在 `server/agency/` 接续一个长期目标。事件只唤醒责任人，任务分工由它决定。退出固定岗位串接 |
| 对话与交付 | `server/host/telegram-inbox.ts`、`server/host/telegram-quant.ts`、`server/routes/routines.ts` | Telegram 引用消息关联原观点版本，支持追加质疑、修订委托、追查原件和一次汇总 |
| 投资服务 | `trading_records.py`、`research_math.py`、`live_journal.py`、`trading_risk_policy.py` | 按职责迁至 `engines/investment/`。让 AI 调用查询、研究、核算和提交意图等工具。停用固定时窗派发完整决策的入口 |
| 生活事务 | 日程、引用、附件、技能交接和投递回执 | 在 `server/life/` 等领域模块保存承诺、截止、依赖和可恢复的下一步。复用相同的委托标识 |
| 认知与记忆 | `quant_memory.py`、`native_reflection.py` 与既有 GBrain 接入 | 同步带时间和来源的观点摘要，纠正、撤回与失效可追溯。原账户与订单事实仍以账本为准 |
| 体验 | 现有会话、输入证据和账户读数接口 | `src/modules/investment/` 和 `src/modules/life/` 展示共同的观点、交办和时间线，采用确认后的独立交互方案 |

源码定位以章节内链接为准，新增路径是建议。首先用 [宿主工作恢复](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/runtime/runtime.ts#L112-L154)、[专业任务回执](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/bot-api-host.ts#L337-L354)和[研究作业恢复](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/research_jobs.py#L613-L713)分别核实恢复语义。运行器重新启动、模型给出答复、成果已经交付是三个不同事实。

下面列出切换条件。本次文档发布没有删除业务代码。

| 代码或机制 | 处理决定 | 何时可以退出 |
|---|---|---|
| [`PoolBatchComparison`](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/decision_contract.py#L58-L61) | **直接删除候选**。在跟踪的 Python、TypeScript、页面及 Markdown 中只检出定义 | 开发时确认没有外部按名字导入，随旧候选协议清理。单删它不会改变业务 |
| [`shadow_cycle_worker.tick`](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/shadow_cycle_worker.py#L30-L77)、[`run_shadow_cycle`](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/shadow_cycle.py#L212-L266) | **直接退出新业务设计**。停止按固定窗口驱动完整分析决策 | 新委托能在无候选时接收事实、主动研究并交回判断后，切换该账户的唯一决策入口。保留独立风险工作进程 |
| [`analyze_pool`](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/recorded_agent.py#L17-L34)、[`validate_selection`](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/entry_candidate_service.py#L214-L230)、[`PlanDecision`](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/decision_contract.py#L63-L85) | 取消每次投资判断都必须比较候选、选出唯一版本的要求。保留显式策略比较工具 | 新观点和组合意图能独立保存后，在新入口停止调用旧必经分支。历史回放按原记录解释 |
| [`equity_cycle.run`](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/equity_cycle.py#L197-L255) | **不再扩建或接通旧的单一候选确认链**。提取市场事实、成本与规格 | 新美股工具返回有效时段、可交易产品、换汇与模拟核算结果，并排除仓库外调用后删除旧入口 |
| [`save_thesis`](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/shadow_plan_creation.py#L20-L42) | 退出按策略版本覆盖当前观点的写入方式 | 新版本链可从消息回查当时证据后停止旧写入。只能恢复到现有证据支持的粒度，不能编造遗失的中间观点 |
| [`delegated_cognition._run`](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/delegated_cognition.py#L366-L397) 与独立预览决策 | 合并为同一负责人在只读模式下回答问题。保存历史预览标识 | 先迁移 [`_resolve_evidence`](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/delegated_cognition.py#L162-L183)。现有分析用它补证，不能删整个文件 |
| [`native_research_schedule`](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/native_research_schedule.py#L221-L247) 独占复盘问题领取入口 | 改为问题提交给原负责人，保留明确指定的定期研究 | 原研究问题可按来源去重、关联研究作业并收回结论后，移除排程作为唯一接收方的约束 |
| [实盘入口](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_engines/live_cycle.py#L147-L183)与[`live_executor`](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_engines/live_executor.py#L145-L261)的版本绑定 | **必须迁移后退出**。替换必选策略身份和占用信号的依赖。保留真实授权、资金锁、订单归属、保护和异常恢复 | 原持仓和未决订单均找到对应责任与保护，观察模式已贯通并核对资金占用后，才可另行评估实盘切换。不得同时有两套下单入口 |
| [交易记录](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/src/modules/quant/TradingRecords.tsx#L120-L178)、[市场输入](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_plans/account_market_profile.py#L77-L103)、[交易详情](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_records.py#L530-L550) | 保留历史查询、筛选、分页、当时输入与上下文选择能力。退出以调用窗口充当整项投资工作身份的做法 | 新页面能从委托追到当时输入、AI 取舍、风险、回执和下一次复议后切换，旧记录仍能直达 |

**保留公共依赖。** 实盘循环从[观察模块导入公共函数](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_engines/live_cycle.py#L24-L31)，研究角色回放仍引用候选数据结构。先把市场获取、证据解析、质量判断和事件写入按现有职责独立，再停止过时调用。保留[未知订单回执](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_engines/live_journal.py#L234-L257)、[保护变更](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/services/trading_engines/live_protection_management.py#L29-L65)、[独立风险核查](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/engines/alpha-x/backend/shadow_risk_worker.py#L39-L66)与原始数据。对[中断的专业调用](https://github.com/Oohaitao/OpenMausBot/blob/21750741c5b559016c3bbf4836f77290fe7392ff/server/bot-api-host.ts#L337-L354)先查业务成果，不能凭会话状态重复执行。

**同步退出的旧约束**包括按模型供应商推导 CLI、用岗位决定智能体模型、专业结构化推理垄断负责人工作、把旧记忆回执视为新库可用、以固定团队和菜单决定产品。工具、协议和历史读取能力可单独保留。

<a name="s21"></a>

## 21　数据迁移、切换与恢复

**不破坏当前个人环境。** 开发文档、原型确认、普通代码发布都不授予修改生产数据库、重建 GBrain、调整实盘权限、交易或对外发信的权限。已有持仓保护和对账不能因改造中断。

1. 交互以用户明确确认为准。开发前列出当前承担读、写、唤醒、对账、保护、记忆和通知的实际进程，标明数据所有者与最后消费位置。将当前版本、任务号、开放委托和无法确认的动作形成交接清单。
2. 先完成一条贯通的投资委托。新逻辑只读当前快照，写入自己的观察与研究结果，不能另启一套订单或消息写入方。核实一条从 AI 自主提问到原始证据、复核、组合意图和用户来信的完整记录。
3. 逐个替换原有场景中的固定决策调度，停止被替代入口的领用并核对未决回执，再移交。保留原独立保护与对账直到接替者可验证就绪。遇到状态不明先冻结新增风险，原始订单对账不能中断。
4. 统一新目录、后台组件名、生成产物、网页标题、帮助、默认话题、日志来源及安装清单。通过标识映射保留历史引用，旧路径的只读兼容随调用方完成迁移后移除。技术迁移不擅自改用户自建群名、个人备注、访问凭据或资产绑定。
5. 发现重复执行、未知持仓、事实错配或跨时点污染时撤回新入口，保留已生成的观察和原始回执。从已核实游标恢复唯一执行方，不能通过回滚业务库或补发历史行动来恢复。

| 对象 | 迁移约束 |
|---|---|
| 委托与个人设置 | 已确认的偏好和模型配置按原范围保留，不把旧候选名单、默认岗位或过期偏好升级为新授权 |
| 观点、事件与研究 | 保留历史 ID 和证据引用。原行曾被覆盖时只展示能证明的历史，不能用今天的行情重造旧结论 |
| 记忆与投递 | 先落实[新库边界](#s09)，保护历史原件，不回放旧投递。清空远端记忆不能触发本地业务数据清空 |
| 在途订单与保护 | 按账户、真实资金池、原意图、交易所订单和保护关系逐项核实。归属不明或结果未知先查原件，禁止构造虚拟策略版本绕过准入 |
| 执行权移交 | 原入口停止领用并处理已领任务，确认新入口可恢复和持仓受保护后移交。同一资金池始终至多一个有效写入方，异常时可暂停新增风险 |

观察验收不需要切换实盘。实盘迁移仅在获得相应明确授权和具备真实核对条件后开展。

<a name="s22"></a>

## 22　开发任务与依赖

**当前接手点为 T01。** 以下是同一项完整改造的实施顺序，按实际依赖推进，无需拆成逐项审批或每项单独部署。表中状态指新流程，既有可复用能力见[第 03 节](#s03)。后续交付在这里简要更新完成范围、提交与验收依据，避免另起进度文件。

| 编号与任务 | 依赖 | 交付物及完成依据 | 本次基线 |
|---|---|---|---|
| D00 统一文档 | 无 | 仓库入口、开发规则、主文档、原型和 GBrain 固定版本资料一致 | 文档已整理，交互仍待确认 |
| T01 核对工作入口和记忆边界 | D00 | 追踪真实写入方、重启恢复和回执。识别重建边界，避免投递、补齐、缓存和召回复用旧记录 | 待实施 |
| T02 拆分推理和执行 | D00 | 第三方 API 独立推理，移除供应商到 CLI 的绑定。按需委派，原任务能收到成果 | 待实施 |
| T03 长期委托和任务接续 | T01、T02 | Telegram 和 Web 指向同一委托。事件唤醒、工作恢复、异议和原件交接可追溯 | 待实施 |
| T04 研究和工具 | T03 | 打通两类市场事实、真实只读资金、Blueprint 工作方法、数学研究、独立验证与原件交回 | 待实施 |
| T05 投资组合判断 | T04 | 空策略时主动提问、复核并作决定。共享资金核算、独立风险结论、只读观察与实际持仓分别可查 | 待实施 |
| T06 生活、工作与学习 | T03 | 文件到齐续做、家庭约束传递、练习反馈与一次性偏好过期。无投资账户也能交付 | 待实施 |
| T07 两端交互和研究实验室 | T05、T06 | 确认后的设计接同一事实。消息质疑、市场上下文选择、全过程记录、分页与返回位置可用 | 待实施 |
| T08 复盘和能力进化 | T01、T04、T05 | 一条新问题可归因到处理决定和研究结果。新知识在后续工作有采用、拒绝或撤回证据，技能按版本验证 | 待实施 |
| T09 集中验收及替换 | T07、T08 | 在 Home Intel 集中核对下表。对达到替代条件的入口停止旧调度，保留原件和退回能力 | 待实施，不含实盘切换 |

**从一条真实委托开始实现。** 先让同一负责人在没有策略候选时保存问题、发起研究、等待回执、恢复并追加判断。随后让现金预留变化触发重议，用户能从 Telegram 引用旧判断并在 Web 查回证据。仅增加接口、调整提示词、改菜单或让旧周期运行更久均不足以交付。

<a name="s23"></a>

## 23　Home Intel 集中验收与交付判断

开发中保留必要的构建及针对改动的检查，整体接通后在 Home 服务器 `/agent/OpenMausBot` 集中走通真实授权路径。尽量复用同一条委托与实际回执，不为验证反复启动模型、重新生成研究或修改生产数据。不得以观察代替实盘验证，不能为了验收而下单。

| 场景 | 通过依据 | 不通过或必须标为未验证 |
|---|---|---|
| 推理与 CLI 分离 | 新模型请求走所选 API。独立执行任务使用 CLI 配置。更换任一侧不改变另一侧，CLI 不可用时日常推理仍能工作 | 按供应商自动选 CLI、自动借用另一端额度、把无回执记作执行完成 |
| 清空后的 GBrain | 新来源写入有回执，下次可召回、修订与撤回，旧 ID 不混入。重启后检查旧队列和补齐流程无误回灌 | 只检查服务在线、把旧成功计数当新库验证、用生产清库做测试 |
| 无人催办且策略目录为空 | 初始委托之后，AI 自主提出问题、选择工具、获得独立原件、做出有依据的决定或有条件的等待 | 没有候选就结束、缺少研究与后续判断、观察产生订单 |
| 跨市场与市场上下文 | 加密与美股相关产品各有适用事实和独立判断证据。能还原允许、缺失、实际提供和采用的数据 | 只看到行情采集，混用股票与代币，使用未来材料补历史 |
| 研究跨重启 | 已完成工作被原负责人接收一次，重复回执无重复业务动作。真实重启未发生时明确未验证 | 重放旧研究或未明订单，因等待过期自动执行 |
| 投资与生活冲突 | 预留现金变化、在途与共享资金进入核算。AI 解释改判或维持，保护和对账独立，观察订单数为零 | 程序代改目标、把提醒当交易授权、心跳代替提案风控 |
| 两端与实验室 | Telegram 引用历史判断产生新版本，Web 可回查输入、风险和回执。研究列表分页、筛选和返回位置正确 | 覆盖原结论，只有聊天摘要，明细无法核查 |
| 独立生活、工作和学习 | 原件到齐继续、一次性偏好到期、纠正停止旧提醒、学习有新样本反馈 | 需要重新交代、重复打扰、未授权对外发送 |
| 到期复盘与能力复用 | 新问题有明确去向，研究结果回到原判断，显示知识或技能的实际影响 | 仅有复盘文本、同窗回放或记忆条数。样本未成熟时只能报告待验证 |
| 实际成交归因 | 仅在有已授权真实历史回执时核对原始意图、持仓、费用与结算。无可用材料则明确未验证 | 把模拟、风险检查、提交回执或事后行情写成实际收益 |

保留无需 AI 的规则计算作为研究对照，不能绕开受托人的投资决定。对投资表现，按相同的可见数据、起始资本、交易成本和风险范围比较实际行动、维持原状和预先确定的基准。对生活表现，核对避免漏办、重复打扰和需要本人重新交代的次数。无足够观测就写“尚无结论”。

**交接时写清**源码版本、实际运行版本、对应事项与原件引用、已替代入口、尚未验证的行为和下一处待办。不得把原型、源码存在、服务在线或文档已发布等同于新业务已上线。
