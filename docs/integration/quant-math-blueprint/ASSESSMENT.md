# OpenMausBot 集成报告 · 研究质量与自主交付

> **OpenMausBot 是个人使用的生活交易助手，简单易用是唯一设计原则。**
>
> 2026-12-13 · 依据家庭服务器源码 `fd899428c` 和同日历史记录 · 方案评估，尚未集成
>
> [融合开发计划书](README.md) · [两份报告的对照与取舍](COMPARISON.md)

## 1. 最值得做的改变

用户说“研究 BTC 低频趋势，扣完费用再告诉我值不值得继续”，应该收到一个简短结论，知道证据来自哪一版策略、还差什么、系统何时再看。用户说“把这周家庭设备的待办整理给我”，也应该拿到能打开的清单，已经解决的事不再重复提醒。

两条路径共享同一个需求。助手要能找到上次做到哪里，接着做，把结果交到用户手里。量化研究再多一步，程序要能解释数字的局限。建议让 **Blueprint 的协作思路**用于交付与恢复，让 **quant-trading-math 的函数**进入既有 Python 研究引擎。沿用现有聊天、任务详情、因子策略实验室和归因分析，用户无需认识两个新工具。

## 2. 家庭服务器给出的优先级

数据来自 2026-12-13 20:40（新加坡时间）的只读汇总。记录跨越多个版本，衡量的是历史问题分布，无法单独评价最新修复。这里仅列汇总，账户、交易明细和原始会话留在原系统。

| 观察对象 | 已知事实 | 开发判断 |
|---|---|---|
| `adaptive_strategy_research_jobs` | 83 条，完成 30、失败 52、取消 1 | 分开记录程序出错、研究否定和等待未来数据。复盘时保留原始状态，避免重分类抬高完成率 |
| 失败原因 | Token 超限 11、无进展 11，合计占历史失败的 42.3%。另有模型失败 7、资料缺失 5、研究预算用尽 5、专业研究失败 5 | 优先复用已完成步骤和压缩交接。任务编排无法补齐缺失的行情或模型额度 |
| `adaptive_strategy_validation_runs` | 20 份回放，报告中标记样本外的为 0 | 回放支持分析，独立性仍需版本冻结、历史暴露及留出证据 |
| 已存展示曲线 | 按时间戳的 UTC 自然日计，覆盖 1、4、5、8 天的报告各 5、1、4、10 份 | 当前口径最多得到 7 个相邻日收益。不能直接给这批曲线套用要求至少 10 个观测值的 `check_strategy()` |
| 费用字段 | 20 份均标记应用手续费与滑点。资金费率 7 份标记应用，13 份标记可用却未应用 | 追溯报告生成版本、资金结算时点和持仓。不能将 13 份直接判为少扣费用，也不能统一补零 |

**一个值得先处理的差异。** 当前 [回放实现](https://github.com/Oohaitao/OpenMausBot/blob/fd899428c469785a63ab251b7143e36f304883b7/engines/alpha-x/backend/services/strategy_backtester.py#L226-L238) 用同一布尔值写入资金费率可用与应用标记。旧报告中的差异无法仅靠这段代码解释。开发时区分“有费率数据”“持仓跨过结算时点”“已计入净值”。保留旧报告原貌，证据缺失时说明原因。

## 3. 已经完成的基础

| 既有能力 | 可以继续用的部分 | 本次要补的部分 |
|---|---|---|
| [前次修复一](https://github.com/Oohaitao/OpenMausBot/commit/b8f7c182a) 与 [前次修复二](https://github.com/Oohaitao/OpenMausBot/commit/fd899428c) | 信号过期、信号池更新、订单组对账、研究经验筛选、回放成本摘要、附件缺失提示及 GBrain 精确过期处理 | 这些代码构成融合前基线，不能作为新数学功能的完成证明 |
| 任务协调与附件 | `server/coordinator.ts` 已有父任务、模式和完成条件。`server/host/handoff-files.ts` 已识别部分附件请求并提示缺失 | 用当前任务所需的附件或报告 ID 驱动父任务接续，显示接收方是否实际使用。纯文本答复保持原流程 |
| F04 交接案例 | [原生 CLI 台账](https://github.com/Oohaitao/OpenMausBot/blob/fd899428c469785a63ab251b7143e36f304883b7/docs/AGENT_NATIVE_CLI_EXECUTION_DESIGN.md) 记录首次缺件，线程临时切换模型后成功交回，接收方读取并核对摘要 | 已有一次真实成功案例。后续重点是自动识别缺件与接续，不能据此声称所有模型已稳定交付 |
| 统计与审批 | 已有 Holm 校正、区块自助法、候选筛选、数据暴露、独立留出与审批 | 加入同一研究家族的全部可比试验，区分局部检验与筛选后的统计可信度 |
| 记忆与复用 | 已有任务历史、GBrain、私有量化经验和技能库 | 沿用现有来源与纠正机制。无新增经验就跳过整理，避免重复写入和无用模型开销 |

## 4. 取用哪些上游能力

### 用 Python 程序给出可复算的数字

[quant-trading-math 1.2.0](https://github.com/51bodila/quant-trading-math/blob/19e52378e8ac499bd833d51c35bb6efbadf4315c/pyproject.toml) 采用 MIT 许可，要求 Python 3.10 以上、NumPy 1.24 以上及 SciPy 1.10 以上。项目后端声明 Python 3.12 以上、NumPy 1.26 以上及 SciPy 1.11 以上。依赖声明相容，实际导入留待融合后的服务器统一验收。固定上游提交并保留许可，直接使用少量函数。

- [统计检查源码](https://github.com/51bodila/quant-trading-math/blob/19e52378e8ac499bd833d51c35bb6efbadf4315c/qtmath/check.py#L128-L201) 在只有一次试验时不算 DSR，试验离散程度缺失时可使用理论估计，部分高阶矩计算异常时会退回正态假设。只取有依据的指标，报告中说明估算和缺失。库内评级不进入交易授权。
- [研究函数](https://github.com/51bodila/quant-trading-math/blob/19e52378e8ac499bd833d51c35bb6efbadf4315c/qtmath/level10_research_ml.py#L107-L193) 可辅助处理时间分割、概率夏普和筛选修正。重叠标签按预测期限留间隔。已经用于选参的窗口始终保留其用途记录。
- [执行损失计算](https://github.com/51bodila/quant-trading-math/blob/19e52378e8ac499bd833d51c35bb6efbadf4315c/qtmath/level09_microstructure.py#L151-L182) 需要决策价与实际分笔成交。先统一合约乘数、数量、方向、币种与时间，再分别列明成交价差、未成交机会成本和费用。缺失基准时仅展示可核实项。

### 用现有协调器接住任务结果

[Blueprint 插件](https://github.com/wbohui123-sys/blueprint/blob/1a35b21f8fc8f52c5f886a2cf783c0f4aea21f35/blueprint/README.md) 依赖 DeepSeek Harness，声明 AGPL-3.0-only。参考[交接设计](https://github.com/wbohui123-sys/blueprint/blob/1a35b21f8fc8f52c5f886a2cf783c0f4aea21f35/docs/developer-handbook.md#L64-L73)和[记忆设计](https://github.com/wbohui123-sys/blueprint/tree/1a35b21f8fc8f52c5f886a2cf783c0f4aea21f35/blueprint/packages/defaults/src/记忆)，由现有模块独立实现。保留用户纠正的来源和适用范围，按需提炼。避免跨项目灌入全部原话，也无需再运行一套桌面宿主。

## 5. 最终让用户看到什么

> **示意回复**　这版策略只覆盖了 8 个自然日，暂时无法可靠评价日收益。已保存研究版本和费用明细。留出窗口到期后我会接着检查，结果变化时再通知你。

默认只展示结论、原因和下一步。点击详情才能看到试验记录、成本、报告及任务来源。长期观察同类任务的人工追问、重复工作、Token 和独立验证覆盖情况，不承诺节省比例或盈利水平。

**本报告只给出集成判断。** 开发范围、职责和唯一一次服务器统一验收见[融合开发计划书](README.md)。
