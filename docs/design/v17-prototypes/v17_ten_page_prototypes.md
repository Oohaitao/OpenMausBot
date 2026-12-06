# OpenMausBot V1.7 十菜单页面原型图（1440×900）

本设计规范与 10 张独立 1440×900 高清 PNG 原型图依据 `docs/US_EQUITY_TOKEN_DEVELOPMENT_PLAN.md`（V1.7 第 0 节）、`AGENTS.md` 以及历史参考仓库 `Alpha-X`（`48e41c64ad941e50cf2906e3841457796eb9d96f`）视觉体系制定，作为 OpenMausBot 量化交易前端一次性差异化整改的视觉与信息架构基线。

## 全局统一约束

| 维度 | 统一规格 |
| :--- | :--- |
| **锁定十个菜单（唯一顺序）** | `交易中心` · `宏观情报` · `因子策略实验室` · `因子库` · `系统日志` · `归因分析` · `信号系统` · `数据采集` · `系统设置` · `数据看板` |
| **双市场切换** | 顶栏统一提供 `加密市场 / 美股代币` 切换，不复制第二套菜单 |
| **视觉与主题切换** | 默认采用 Alpha-X 深海曜石蓝（`#040d18` / `#071625`）+ 发光青蓝（`#13baff`）、薄荷绿（`#00e4af`）、AI 紫（`#9740ff`）命令台配色；**系统设置**内提供一键切换整个量化交易模块背景主题按钮（深海暗色 ↔ 跟随宿主浅/暗主题） |
| **已清理冗余项** | 移除独立市场行情页、手动交易页、稳住老狗、独立交易所/风控一级菜单、数据看板 10 项下拉子菜单、全部 `SHADOW` 产品模式/标签、演示/模拟演练按钮及无意义 Hash 输入 |

---

## 01. 交易中心（`trader`）

- 保留 V3 3D 虚拟交易大厅（满视野大曲面透明数据墙、中央三层 GBrain/Quant DB 粒子库核心、6 个内向哑光球体机器人与悬浮透明弧形屏）与右侧复用机器人形象的实时详情面板。
- 移除“演示数据 / 模拟成交 / 演练”等演示交互及 `SHADOW` 标签。

![01 交易中心 1440x900](./images/v17_01_trading_center.png)

---

## 02. 宏观情报（`macro`）

- 参考 Alpha-X `MacroIntelligence` / `MacroEvidenceWorkbench`，采用三栏命令台布局（调度与定调 / 事件时间线 + 四象限摘要 + 五步流程 / 运行概要 + GBrain 写入回执 + 历史版本与来源追踪）。

![02 宏观情报 1440x900](./images/v17_02_macro_intelligence.png)

---

## 03. 因子策略实验室（`strategy`）

- 参考 Alpha-X `StrategyLab` / `WorkflowOverview`，保留 8 个业务内页标签（`流程总览 | AI 自主研究 | Python 实验室 | 候选策略 | 验证回测 | 策略审批 | 策略池 | 研究记录`）与中央多智能体闭环总图，彻底移除 `SHADOW` 模式与标签。

![03 因子策略实验室 1440x900](./images/v17_03_strategy_lab.png)

---

## 04. 因子库（`factors`）

- 参考 Alpha-X `FactorWorkspace`，提供搜索与新建因子工具栏、6 类发光分类卡片、5 项指标条、因子评分目录表与右侧公式/IC 衰减/五分位收益分析详情。

![04 因子库 1440x900](./images/v17_04_factor_library.png)

---

## 05. 系统日志（`diagnostics`）

- 参考 Alpha-X `SystemLogs`，提供 5 项日志趋势 KPI、6 分类页签、级别/模块筛选条、实时日志流表格、右侧执行链路详情抽屉，并收口按需技术诊断入口。

![05 系统日志 1440x900](./images/v17_05_system_logs.png)

---

## 06. 归因分析（`attribution`）

- 参考 Alpha-X `AttributionAnalysis`，提供 7 项带迷你趋势线的 KPI、维度页签、4 栏多维拆解、累计毛净收益曲线、盈亏来源环图、AI 归因洞察与交易归因明细表。

![06 归因分析 1440x900](./images/v17_06_attribution_analysis.png)

---

## 07. 信号系统（`signals`）

- 参考 Alpha-X `SignalManager` / `SignalWorkspace`，三栏暗色工作台串联信号池列表开关、实时触发流日志及右侧规则链路 + 暗色 K 线触发回放图。

![07 信号系统 1440x900](./images/v17_07_signal_system.png)

---

## 08. 数据采集（`collection`）

- 参考 Alpha-X `DataCollection` 并单页整合必要的 `DataFlowMonitor` 实时数据流吞吐卡片、Binance/Hyperliquid 主网切换、品种覆盖热力图、存储健康度与补数队列。

![08 数据采集 1440x900](./images/v17_08_data_collection.png)

---

## 09. 系统设置（`settings`）

- 参考 Alpha-X `SettingsPage` + `LabConfigurationCenter`，并入原 `ExchangeManagement`（交易所接入）与风险参数配置；复用 OpenMausBot 全局模型与账户体系；新增**一键切换整个量化交易模块背景颜色**按钮。

![09 系统设置 1440x900](./images/v17_09_system_settings.png)

---

## 10. 数据看板（`portfolio`）

- 参考 Alpha-X `XArenaDashboard`，取消 10 项下拉子菜单，收口为单页总览：账户运行条、6 项 KPI、权益曲线、3 张分析小图、统一底部持仓/委托/成交/资金页签表，以及右侧决策流、智能体状态与核心市场快照。

![10 数据看板 1440x900](./images/v17_10_data_dashboard.png)
