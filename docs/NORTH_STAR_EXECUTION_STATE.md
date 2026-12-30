# 北极星施工进度与验收证据

[唯一施工顺序与勾选状态](NORTH_STAR_EXECUTION_PLAN_V3.md#acceptance) · [逐项验收规则](NORTH_STAR_EXECUTION_PLAN_V3.md#rules) · [北极星](NORTH_STAR.md) · [完整历史记录](https://github.com/Oohaitao/OpenMausBot/blob/58f7ee66ca1184661bf12d55431cf52fc7269c21/docs/NORTH_STAR_EXECUTION_STATE.md)

本页只保存证据。开工以主表第一条 ☐ 为准。时间沿用 UTC+8，账本原时间和时区保持不变。

## V3 进度

### 2026-12-31 05:46 · 统一开发与验收顺序

已将开发入口统一到 P0–P5 主表，归档旧计划、并行分工和手动演练指令。原有成果按下表复用。此次仅整理文档，未变更代码、服务、授权或观察限制，未验收任何新的业务能力。

## 每行如何留证

在上方按时间倒序追加记录。同一行复测时保留前次记录，给每次记录单独的锚点，例如 `<a id="p0-01-01"></a>`。主表的证据链接指向通过的那次记录。

| 记录项 | 必填内容 |
|---|---|
| 编号与时间 | 主表行号、验收时间和业务时间范围 |
| 判断依据 | 预期行为、脱敏原件定位、谁做了决定、实际结果及本人是否介入 |
| 开发与测试 | 已有证据适用范围，或改动提交、定向测试及结果。涉及发布时列出运行版本和原业务复核结果 |
| 验收结论 | 对照本行每项条件写明实测结果。未通过或缺证时记录原因、复核条件，保留 ☐。通过后按主表规则链接、打勾、推送并核对 |

私有原件和业务标识留在 Home-Intel。GitHub 仅记脱敏摘要和可追溯的版本、时间或文档位置。

<a id="baseline"></a>

## 既有成果与未证实部分

以下是归档时已有的结论，按当时的证据范围使用。旧计划编号与 V3 编号相互独立。历史结果不代表当前授权或实时状态。

| 事项与原记录 | 可以沿用的结论 | 证据边界 |
|---|---|---|
| [投资负责人巡查](https://github.com/Oohaitao/OpenMausBot/blob/58f7ee66ca1184661bf12d55431cf52fc7269c21/docs/NORTH_STAR_EXECUTION_STATE.md?plain=1#L5-L9) | 巡查水位已推进，原工作曾在计划阶段因 `next.ref` 被拒绝 | 尚未查明当时可见材料、模型选择与宿主校验各自的影响。由 [P0-01](NORTH_STAR_EXECUTION_PLAN_V3.md#first) 对照原件 |
| [推理连接](https://github.com/Oohaitao/OpenMausBot/blob/58f7ee66ca1184661bf12d55431cf52fc7269c21/docs/NORTH_STAR_EXECUTION_STATE.md?plain=1#L5-L9) | 宿主 [c5d8cd365](https://github.com/Oohaitao/OpenMausBot/commit/c5d8cd365982197d4fd024ce79316d6255a0e4bb) 已部署。取消驱动类型白名单，目录从 24 增至 103 个组合。原值保存、读回和磁盘一致 | 未切换原交易模型，尚无新模型真实投资判断或换模型接续的证据 |
| [自主研究与成长](https://github.com/Oohaitao/OpenMausBot/blob/58f7ee66ca1184661bf12d55431cf52fc7269c21/docs/NORTH_STAR_EXECUTION_STATE.md?plain=1#L26-L36) | 已核对 43 份历史输出和 52 份对照，413 个候选未事前登记，合格独立配对为零 | 不能补登记。独立复用、完整成本、改善幅度和投资收益尚未证实 |
| [部署与时间校验](https://github.com/Oohaitao/OpenMausBot/blob/58f7ee66ca1184661bf12d55431cf52fc7269c21/docs/NORTH_STAR_EXECUTION_STATE.md?plain=1#L11-L23) | [e666fbd083](https://github.com/Oohaitao/OpenMausBot/commit/e666fbd0832e66cc9550cb7b877bda38782fdb4d) 的 Quant API、4 个 Worker 心跳、宿主、Web 及新版接口已核对。衍生品采样与入库相差 ±60 秒含边界通过，两个历史窗口复算通过 | 宿主后来更新至上列版本。37 个执行事件可核，专用通知送达与确认当时均为零 |
| [一次性接管](https://github.com/Oohaitao/OpenMausBot/blob/58f7ee66ca1184661bf12d55431cf52fc7269c21/docs/NORTH_STAR_EXECUTION_STATE.md?plain=1#L7-L23) | 7 份原件已核，34 条回执按原键、位置和内容逐条唯一。原保护终态已按原键核对，两份私有发布记录保留 | 当时另有一项剩余保护由原路径对账。严禁重跑接管、重复入账、重放交易或补发历史消息 |
