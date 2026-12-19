# OpenMausBot 投资智能体架构方向审查

**审查日期**　2026-12-19（UTC）　｜　**审查基线**　[aea554bd8](https://github.com/Oohaitao/OpenMausBot/commit/aea554bd816d22292c7f0800c2624acea0346b6f)　｜　**状态**　开发暂停，供独立复核

**核心判断**　投资业务已经能保存证据、作出判断、安排后续检查，但在交易模块中又实现了任务分派、模型交互和工作恢复。投资负责人能否沿用 OpenMausBot 的通用能力，持续管理一个资金池、主动发现问题并改进方法，仍缺少关键证据。建议先复核这个边界，再决定哪些代码应当合并、保留或退出。

本文记录一次方向审查，包含可反驳的判断和建议。项目的正式约定仍见[开发约定](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/AGENTS.md)和[统一重构开发文档](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/docs/AI_NATIVE_PERSONAL_INVESTMENT_AND_LIFE.md)。本文不替代开发计划，不授权修改代码、部署、清理数据或交易。原运行环境中的未提交草稿不在本次审查基线内。

## 1. 给独立复核者的入口

建议先阅读统一文档的[产品目标](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/docs/AI_NATIVE_PERSONAL_INVESTMENT_AND_LIFE.md#s01)、[长期委托](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/docs/AI_NATIVE_PERSONAL_INVESTMENT_AND_LIFE.md#s05)、[自主研究](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/docs/AI_NATIVE_PERSONAL_INVESTMENT_AND_LIFE.md#s14)和[验收标准](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/docs/AI_NATIVE_PERSONAL_INVESTMENT_AND_LIFE.md#s23)，再从下方入口追踪一次真实业务的调用路径。请优先寻找能推翻本文判断的证据。

| 要查的问题 | 源码入口 |
|---|---|
| 谁接收委托、选负责人、限制同一资金池重复受理？ | [委托创建与检查](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/index.ts#L49-L97)、[自然语言受理](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/intake.ts#L22-L78) |
| 负责人实际能使用哪些宿主能力？ | [投资宿主接口](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/host.ts)、[宿主注入与 API 推理](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/index.ts#L12451-L12483)、[动作协议](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/reasoning.ts#L19-L52) |
| 谁安排下一步、接收研究、核算风险、保存和恢复工作？ | [子任务和提案](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/runner.ts#L88-L224)、[单步执行与唤醒](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/runner.ts#L249-L435)、[委托记录](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/ledger.ts#L42-L116) |
| 原生宿主已经提供了什么？ | [任务协调器](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/coordinator.ts#L218-L265)、[例行任务](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/routines.ts#L995-L1056)、[成果文件交接](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/host/handoff-files.ts#L125)、[执行选择与技能验证](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agent-execution.ts#L75-L152) |
| 哪些证据属于投资领域？ | [市场与资金事实](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/engines/alpha-x/backend/investment/facts.py#L251-L295)、[数学研究](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/engines/alpha-x/backend/investment/research.py#L39-L92)、[风险核算](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/engines/alpha-x/backend/investment/risk.py#L23-L75)、[事后观察](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/outcome.ts#L10-L69) |

复核对象是**个人自用的 AI 原生投资管理助手**。简单易用是唯一的产品原则。本阶段只做投资交易的只读观察，生活、工作和学习暂停。保留大总管、新闻、研发运维三个原生身份和独立投资负责人。退出范围限于加密与美股相关市场的十个固定交易岗位。

## 2. 为什么一次成功的多模型交接没有回答核心问题

上一轮隔离验收在输入中明确要求研究并请另一模型复核。实际出现了“GPT 提出研究问题 → Grok 返回独立意见 → GPT 再作判断”。结果为证据不足，未形成调仓意图，未提交订单。该轮证明了指定分工下的请求、结果交接和原件留存。验收者提前指定了分工，无法据此判断负责人自己会不会选择咨询、直接判断或等待。

| 容易混淆的说法 | 基线源码能支持的结论 |
|---|---|
| 每次投资判断都固定调用 GPT 和 Grok | **不成立。** [模型选择](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/runner.ts#L19-L47)读取配置。负责人可以直接提交判断。没有配置第二个模型时，复核路径还可能用回同一模型。 |
| 研究和咨询已经完全独立 | **不成立。** [研究示例](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/reasoning.ts#L130-L138)带有 `review:true`。当该标记为真、有可用样本且还没有复核原件时，[研究子任务](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/runner.ts#L104-L128)会先请求复核，再交回成果。 |
| 已经具有一定自主性 | **成立。** [负责人单步执行](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/runner.ts#L282-L320)能按需要取材、发起工作或提交判断。[条件唤醒](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/runner.ts#L370-L418)会检查条件，十秒一次的检查不等于十秒调用一次模型。 |
| 两个模型同意就完成了独立验证 | **不成立。** 观点分歧有助于发现反例。数据独立性需检查来源、时点、样本如何划分、尝试次数和未来结果。[研究返回值](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/engines/alpha-x/backend/investment/research.py#L76-L92)明确区分了历史诊断、独立验证与实际收益。 |

旧架构由程序编排行情、因子、策略与固定交易岗位的处理顺序。当前版本已取消这些岗位作为投资委托的前置条件。仍需复核的风险在于，新的专用动作协议和运行循环可能继续限制智能体的工作方式。

## 3. 六项优先复核的架构判断

### P0-01　交易专用运行器和原生宿主的职责交叉

**事实。** 投资模块通过 `enqueue`、`child`、`pump`、`tick`、`start` 管理父子任务、等待、交付和重启接续。原生协调器也有分派、等待、回执、撤销和跨重启接续接口。投资宿主接口直接暴露模型推理、量化工具和通知，未直接暴露通用任务分派与技能执行。

**判断。** 两套状态都可能成为“当前该做什么”的依据。需要逐项确认任务由谁拥有、由谁完成、谁能撤回、重启后从哪里接续。资金快照、投资意图版本和交易回执有独立的审计价值，不能仅凭职责交叉就删除投资记录层。

**反证条件。** 如果原生宿主无法保证某项资金池隔离、冻结事实引用或重启语义，请指出具体缺口，并解释保留最小投资专用逻辑的理由。

### P0-02　开放式研究受限，方法与策略发生混淆

**事实。** [研究动作](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/reasoning.ts#L29-L37)仅接受 `drift`、`momentum` 和 `reversal`。[行情服务](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/engines/alpha-x/backend/investment/facts.py#L129-L133)定义这三种计算方法，并在[组装证据时](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/engines/alpha-x/backend/investment/facts.py#L223-L224)将其写入 `strategies`。允许读取该来源时，看到三项并不能证明策略库里存在三条有效策略。

**判断。** 结构化工具有利于复算，但现有入口尚未证明能执行一个菜单以外的新假设。例如“现货量缩、永续持仓量增加时，上涨是否主要来自杠杆资金”。这要求先确认现货与合约数据可比，再决定方法、收集反例或交办缺失能力。单纯增加指标数量仍会留下同样的限制。

**复核重点。** 追踪投资负责人是否能调用现有 Python、专业数学库或原生技能，并取得能复算的脚本、数据版本、成本和失败记录。若已有可走通的路径，请给出入口。

### P0-03　程序隐含指定了部分额外推理

**事实。** 除研究附带咨询外，[完整提案处理](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/runner.ts#L175-L213)发现相同目标没有试算记录时，会先创建试算子任务。试算返回后负责人再次推理，提交目标时程序还会执行最终风险核算。超出限制另有重议路径。

**判断。** 应分清 AI 主动比较多个方案、程序独立核算最终目标、事实变动后重新核算三件事。需要证明哪些重复调用增加了新信息，哪些仅让模型重述已有提案。保持独立风控，禁止程序擅自缩减目标、填补 AI 判断或绕过阻断。发现冲突时交还负责人。

### P0-04　长期资金池责任缺少连续运行证据

**事实。** 已有资金池唯一委托校验、冻结快照、[当前目标和历史判断上下文](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/reasoning.ts#L107-L125)、条件唤醒和到期复盘。这是持续工作的基础。

**判断。** 一次交付无法证明负责人会在无人催办时持续整理持仓理由、未解决风险、待验证假设和机会优先级。尤其要核对新事件能否改变旧观点，过期意图能否退出，以及没有重要变化时能否安静等待。不能用运行心跳或报告数量代替这些证据。

### P0-05　GBrain 的记忆操作和行为改进之间缺少验证

**事实。** [知识模块](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agency/knowledge.ts#L28-L101)支持按范围检索、引用原件、写入、更正和撤回。原始资金和成交事实由账本与真实回执提供。新库不回灌旧资料。

**判断。** 需要一组跨任务证据。前一次误判被识别并说明原因，下一次相似市场出现时负责人找到了相关经验，给出采纳或拒绝理由，随后能观察到研究方法或判断依据的具体变化。经验被纠正或撤回后，还需核对后续引用是否更新。仅有读写成功不足以证明持续学习。

### P0-06　Blueprint 的能力复用尚未接入完整投资工作

**事实。** 投资模块能创建子任务并保存成果，宿主另有[技能版本与成功记录检查](https://github.com/Oohaitao/OpenMausBot/blob/aea554bd816d22292c7f0800c2624acea0346b6f/server/agent-execution.ts#L127-L152)。投资模块的 `delegate` 在基线内通过复核推理取得意见，尚未在这条路径上证实能把缺失工具交给研发运维并接收新能力。

**判断。** 以统一账户的现货、币本位和共享抵押敞口未核清为例。正确的即时处理是明确缺口、阻断依赖该事实的新增风险。值得验证的长期能力是负责人识别反复出现的障碍，按需委托研发调查，接收可核对的工具和资料，再用新事实复审受影响的观点。不得将研发委托解释为交易权限、生产发布或账户变更授权。

## 4. 建议复核的目标边界

以下关系图描述能力归属。箭头代表允许的交互，实际任务可以只使用其中一项。图中的能力有待逐项核实。

```mermaid
flowchart TB
    U[个人用户] --> T[Telegram 日常交办和追问]
    U --> W[Web 资产、研究与记录]
    T --> H
    W --> H
    subgraph H[OpenMausBot 原生运行底座]
        R[会话、任务、协作、工具、技能、唤醒和回执]
        A[投资负责人] <--> R
        C[大总管] <--> R
        N[新闻智能体] <--> R
        D[研发运维智能体] <--> R
    end
    R <--> G[(GBrain 长期记忆与知识)]
    B[Blueprint 工作拆解与复用方法] -.-> R
    R <--> M[用户选定的推理 API]
    R <--> X[明确委派的 CLI 任务]
    A <--> F[行情、资金、持仓、在途及历史事实]
    A <--> Q[数学研究、实验和可复算成果]
    Q <--> L[quant-trading-math]
    A --> I[有明确目标时形成投资意图]
    I --> K[独立核算与风险约束]
    K --> O[只读观察结果与缺口]
    O --> A
```

| 归属 | 建议保留或强化 | 应优先质疑的做法 |
|---|---|---|
| OpenMausBot | 统一身份、会话、任务、工作空间、协作、唤醒、技能、成果和回执 | 各业务都复制一份通用智能体运行器 |
| 投资负责人 | 围绕资金池承担长期责任，决定问题、方法、是否分工、投资与否、目标敞口、退出和复审条件 | 按供应商固定岗位、每个窗口重复表态、强制匹配某条策略 |
| GBrain | 保留来源、时效、适用范围、失败经验和纠正关系 | 把模型记忆当作真实持仓、可用资金或成交证明 |
| Blueprint | 借用任务拆解、成果交接、缺件续做及方法复用原则 | 引入第二套常驻工作平台，要求个人维护流程图 |
| quant-trading-math 与研究工具 | 允许按问题选择、组合和验证方法，保留数据、代码、版本、成本与样本边界 | 把内置函数清单当成可用投资策略，把同窗结果当作未来验证 |
| 投资领域程序 | 账户与市场隔离、行情来源、资金事实、数量精度、成本、风险、幂等和真实回执 | 代替 AI 决定交易方向，或在事实缺失时自动补零 |
| 推理与执行 | GPT、Grok 等通过用户选择的 API 推理。Codex CLI、Grok Build CLI 按明确任务和各自配置执行 | 推理供应商决定 CLI、CLI 登录状态决定对话模型、失败时静默换模型 |

### 典型场景

- **没有重要变化。** 现有观点和限制仍有效，负责人保留跟踪条件。允许不委派、不研究、不打扰用户。
- **出现可能影响组合的新闻。** 负责人可以忽略、查原始来源、请求新闻智能体核实，或修订假设。新闻不会自动生成投资意图。
- **现有方法回答不了问题。** 负责人可以查阅已有研究、设计新实验、使用授权工具，或者明确说明证据不足。缺少重要工具时可向研发运维说明需要解决的问题与验收依据。
- **拟改变组合。** AI 说明目标、反例、最大风险、失效和退出条件。程序核对真实资金、在途动作、共享敞口、费用及约束。当前只产生观察结果，不提交订单。
- **过去的假设失效。** 对照原始时点可见数据和后续结果，判断错误来自数据、方法、时机还是执行，并说明它如何改变下一次工作。

## 5. 暂停时的工作处置建议

| 类别 | 处置建议 |
|---|---|
| 已具有独立业务价值 | 保留原生身份、行情采集、真实只读资金、市场上下文、快照、研究原件、独立风控、观点版本、回执、分页研究室和两端关联。 |
| 有明确问题，修正方向可保留 | 计算方法与策略目录分开，研究不附带自动复核，明确行情查询和范围清楚的投资委托避免额外意图分类。是否已实现以基线源码为准。 |
| 先审查再决定 | 专用交易推理循环、专用动作协议、额外调度、固定指标扩充和专用工具调用。先与原生宿主的能力逐项对照，明确最小缺口。 |
| 不再作为升级成果 | 固定模型接力、强制研究、按固定岗位串联、重复生成报告，以及只凭页面和接口上线就宣称自主投资已经完成。 |

**运行情况来自上一次现场观察，仓库无法单独证明。** 当时已退出十个固定交易岗位，恢复大总管、新闻和研发运维，并保留投资负责人。早期清理曾误及三个应保留的身份，部分模型配置经重建，部分旧会话与内部任务历史未恢复。后续复核无需重放历史、重新清理或修改这些身份。

当时已读到部分真实资金数据，现货、币本位及共享敞口仍有核对缺口。没有完成长期无人值守效果、跨任务能力成长或实盘成交归因的验证。此次文档提交不包含未完成的 Web、Telegram、推理接口和研究计算草稿，也不改变服务运行版本。

## 6. 用什么证据判断方向是否正确

可用下面一条自然委托作为将来的业务验收样例。它不指定研究方法、协作对象、模型或操作顺序。本次仅供评审，不在生产环境执行。

> 请持续关注我的加密资产和组合风险。结合真实资金与市场变化，自主发现值得关注的机会，跟踪之前的判断。重要风险及时告诉我。现在只观察，不执行交易。

| 观察项 | 有说服力的证据 | 证据不足的情况 |
|---|---|---|
| 主动工作 | 能指出哪项事实变化、未解问题或到期承诺引发下一步。无重要变化时能保持等待 | 依赖用户每次指定下一步，或只展示定时器正常 |
| 独立判断 | 有依据地直接完成、主动等待或按需寻求不同意见。能查到实际选择和依据 | 验收指令先规定调用谁和先后顺序 |
| 开放研究 | 真实策略目录为空时仍能提出可检验问题，说明数据、方法、反例、成本和失效条件 | 把内置方法当作候选策略，或总在同一批样本上挑结果 |
| 长期接续 | 跨会话或重启能找回未决工作，引用已有原件。撤回后不再派生动作 | 重新跑一遍模型来代替恢复，或丢失原判断 |
| 能力与知识成长 | 新工具或更正后的经验在另一次独立任务中被实际检验，能追溯采用或拒绝的理由 | 只看到记忆写入计数、技能文件或服务在线 |
| 资金与风险 | 能区分真实持仓、在途、目标与实际结果。缺口和拒绝原因明确，观察订单为零 | 将市场价格变动计为账户收益，将风控通过计为已成交 |
| 对用户可见 | 从 Telegram 的一条判断可回到 Web 的同一版本，查看实际取材、缺项、依据、风险和下一步 | 只展示结论，或用最新行情代替当时的证据 |

以上情形可以在不同时间出现。单次任务没有用到研究或第二个模型时，应根据当时问题判断是否合理。对长期运行与未来样本还没有观察结果的部分，请明确标注“未验证”。

## 7. 请独立复核者返回什么

1. **逐项裁定六个 P0 判断。** 每项写明支持、部分支持、反对或证据不足，附源码位置、真实调用关系和最强反例。优先指出本审查遗漏的现有能力。
2. **明确状态归属。** 选一个资金池，从接到委托追到下一次唤醒。指出谁拥有工作状态、谁拥有原始投资事实、谁决定下一步，以及哪些状态可能重复维护。
3. **比较实现代价。** 对照保留现有投资运行器、收缩为投资领域服务、复用并补齐原生宿主这几种选择。使用同一标准比较可接续性、决策自主性、可追溯性、维护复杂度和个人使用成本。
4. **给出最小可验证改动。** 说明哪些代码可保留、哪些确实应退出、哪些结论需要运行证据。给出一项最能区分架构优劣的业务验证，并指出什么结果会推翻自己的建议。

可以直接给出与本文相反的结论。复核的重点是判断投资智能体是否能在用户给定的目标和边界内长期承担责任，以及哪些源码证据能够证明这一点。
