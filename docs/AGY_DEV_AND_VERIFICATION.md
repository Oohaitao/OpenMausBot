# AGY 开发与真实数据验证追踪文档（Track B）

> **维护者**：AGY（本文件由 AGY 独占维护，Codex 严禁修改）  
> **Home-Intel 专属工作目录**：  
> * OpenMausBot：`/agent/wt-agy-invest-dept`（分支：`agy/invest-dept-scout-and-quant`，起点：`34d596d5a` / `de90347b8`）  
> * GBrain：`/agent/wt-agy-gbrain-b07`（分支：`agy/fix-b07-skill-budget`，起点：`97ef08d2`）  
> **主执行文档**：[PARALLEL_EXECUTION_PLAN_CODEX_AGY.md](PARALLEL_EXECUTION_PLAN_CODEX_AGY.md)  
> **安全红线**：仅在各自 worktree 目录改码；真实数据验证仅限只读/`--dry-run`；未触碰主目录、Track A 独占文件、`/opt/openmausbot/quant` 或线上 `bots.json`/`/etc/systemd/`；未重启线上服务、未下真实单、未写脏数据。

---

## 一、任务进度总表（Track B：B1–B4）

| 任务编号 | 所属仓库 | 任务内容 | 涉及核心文件 | 开发状态 | 真实数据/单测核查状态 | 对应 Commit |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **B1** | `OpenMausBot` | 投资部门组织治理模块（原生 `departmentWall(..., "chiefs")` 部长墙 + 写权限校验） | `server/agency/department-policy.ts` + `.test.ts` | `DONE` | `VERIFIED`（Vitest 6/6 通过） | `10dac53c1` |
| **B2** | `OpenMausBot` | 确定性 0-Token 空转门禁（`shouldSkipIdleScan`）+ 3m 监控护栏（`evaluateMonitorGuardrail`）+ 轻量盘面哨兵（`buildMarketScoutPrompt`/`parseMarketScoutDecision`） | `server/agency/market-scout.ts` + `.test.ts` | `DONE` | `VERIFIED`（Vitest 11/11 通过 + 真实委托只读回放完成） | `10dac53c1` |
| **B3** | `OpenMausBot` | 投资部门编制档案（含精简英文 `SOUL.md`）+ 幂等配置脚本（默认 `--dry-run`） | `docs/agent-profiles/investment-department.md`、`scripts/configure-investment-department.mjs` | `DONE` | `VERIFIED`（真实 `bots.json` `--dry-run` + `/tmp` 副本二次幂等验证） | `10dac53c1` |
| **B4-1** | `OpenMausBot` | 修通 `quant/` 遗留 Python 失败用例（共 4 文件 5 用例：含 `test_research_memory_layers.py` 2 项重置边界用例）+ 核验 `F05`（`taker_buy_ratio`）与 `T03`（存量风险）逻辑自洽 | `quant/tests/test_gbrain_client.py`、`test_investment_memory.py`、`test_news_publication_schema.py`、`test_research_memory_layers.py` | `DONE` | `VERIFIED`（148/148 通过 + 6 入口干净导入 + 真实 PG/ClickHouse 只读核验） | `10dac53c1` |
| **B4-2** | `gbrain` | 修复 `B07`：技能选择严格遵守 `min(250, floor(budget * 0.25))` 硬上限，禁止首条突破 25% | `src/internal-api/disclosure.ts`、`test/internal-api-phase2.test.ts` | `DONE` | `VERIFIED`（Bun test 38/38 通过 + `:30083` 只读兼容性核验） | `23cfa984` |

---

## 二、Home-Intel 真实正式数据核查记录（已脱敏）

> 所有结果均通过只读查询或 `--dry-run` 获取，不含密钥、账号、订单号或私聊原文。

| 核查项 | 核查对象（Home-Intel 真实数据源） | 核查方法（只读 / `--dry-run`） | 实测结果 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 部门配置脚本 Dry-Run** | `/var/lib/openmausbot/.openmausbot/bots.json` | `node scripts/configure-investment-department.mjs --dry-run` + `/tmp` 副本连续执行两次 `--apply` 验证幂等（测后立即删除副本） | 真实 `--dry-run`：`Bots: 4 -> 5 \| Changes: 5 \| Wrote: false`。<br>• 大总管 `1087aacb`：保留 `gemini-4-neon (medium)`，仅增 `managedSections: ["投资部", "工程运维部"]`<br>• 投资负责人 `4cdd601e`：保留 `gemini-helium (medium)`，设 `section: "投资部", chiefOfStaff: true`<br>• 情报负责人 `5b86b511`：保留 `gemini-helium (low)`，设 `section: "投资部", chiefOfStaff: false`<br>• 研发运维 `c94f93c3`：保留 `gemini-helium (medium)`，设 `section: "工程运维部", chiefOfStaff: true`<br>• 拟新增 `market-scout`（`盘面哨兵`）：`gemini-4-hydrogen (low)`，`section: "投资部", chiefOfStaff: false`，`soulHash: 12000d8e...c63149b`。<br>`/tmp` 副本二次 `--apply`：`Changes: 0 \| Wrote: false`（全部 `noop`）。 | `PASS` |
| **2. 空转跳过与监控护栏回放** | `/var/lib/openmausbot/.openmausbot/mandates/0e771901-8415-4b20-a420-bec466b2cb4b.json` 及 `objects/*`（只读） | 只读回放全部 132 条 `scan:*`（126 组可与前一快照配对）、当前 8 个 `waiting` 状态 3m 条件监控及 113 条历史 `market` 条件唤醒 | • **空转门禁（严格模式）**：`price`/`oi`/`funding` 均 0 缺失；历史快照因早于 `F05` 上线，`taker_buy_ratio` 为 127/127 缺失。严格模式跳过 **0/126（0%）**（`unread_news_present: 73`，`missing_required_market_fields:taker_buy_ratio: 53`），证明「缺字段不误跳」护栏生效。<br>• **空转门禁（上线前敏感度估算，仅假设中性 `taker_buy_ratio=0.50`）**：可跳过 **28/126（22.22%）**（`unread_news_present: 73`，`quiet_market_within_thresholds: 28`，`price_move_exceeded: 24`，`oi_move_exceeded: 1`）。<br>• **在途 3m 监控（8 个）**：组合护栏（上限 3 + 价差 ≥ 0.35%）放行 **3**、拦截 **5**（`max_active_monitors_per_product_reached`）；仅看 0.35% 间距规则放行 **5**、拦截 **3**。紧凑扎堆对：`49011.4↔49047.1 (0.073%)`、`49047.1↔49113 (0.134%)`、`49312.1↔49402 (0.182%)`、`49402↔49496.2 (0.191%)`。<br>• **历史唤醒 900s 冷却（113 条）**：放行 **55**、冷却拦截 **58（51.33%）**。 | `PASS` |
| **3. Quant 真实数据只读核验** | `Home-Intel` 真实 ClickHouse `market_flow_1m`、PG `accounts` 及真实快照 | 加载 `/etc/openmausbot/quant.env` 只读调用 `investment.facts.market_data`（`F05`）与 `investment.risk.assess` / `remaining_positions`（`T03`） | • **F05**：ClickHouse `market_flow_1m` 共 **50,510** 行（`2026-11-21 05:45:00` ~ `2026-12-26 07:34:00`，1 个来源）。`market_data` 对 `CRYPTO/binance/PERPETUAL/BTCUSDT` 实测：`900s` 近 12 根 **12/12** 含合法 `taker_buy_ratio ∈ [0,1]`（最新 `0.578073`）；`180s` 近 10 根 **10/10** 合法（最新 `0.685355`）。<br>• **T03**：PG `accounts` 按市场分布 `CRYPTO: 7, US_EQUITY: 1`；只读对真实快照调用 `risk.assess` 返回 `version: "portfolio/6"`, `assessment_scope: "ACCOUNT"`, `orders_sent: 0`, `orders_authorized: false`, `execution: "NO_SUBMISSION"`, `blockers: ["CAPITAL_READ_FAILED","CAPITAL_UNAVAILABLE","INTENT_EXPIRY_REQUIRED"]`；内存构造无止损存量仓位调用 `remaining_positions` 正确返回 `gaps: ["POSITION_PROTECTION_UNVERIFIED"]`。 | `PASS` |
| **4. GBrain B07 兼容性核验** | 真实 `:30083/internal/v1/health` 与 `:30083/internal/v1/memories/index`（只读） | `curl` 只读探测 + `oven/bun:1` 隔离 PGLite 回归测试 | • 线上 `:30083` 健康 `HTTP 200`（`version: 0.60.802.0`，`database.ok: true`，`embedding.reachable: true`）。<br>• 线上 L0 `budget_tokens=160` 返回 `HTTP 200`，`items: []`, `skills: []`, `budget_used: 0`, `dropped_count: 10`（注：单条 L0 元数据信封本身约 198 token，在 `budget_tokens=400` 时返回 `total: 2, budget_used: 396, firstItemTokens: 198`）。<br>• 隔离回归验证修复后：`budget_tokens=160`（`skillCap=40`）下超标技能占用 **0** token；`budget_tokens=260`（`skillCap=65`）下超标技能仍被拦截且 `items.length >= 1`；`budget_tokens=600`（`skillCap=150`）下同一技能正常入选且总耗不超限。 | `PASS` |

---

## 三、静态检查与自动化测试记录

| 检查命令 | 执行时间（UTC+8） | 结果（通过/失败） | 摘要备注 |
| :--- | :--- | :--- | :--- |
| `./node_modules/.bin/tsc -p tsconfig.server.build.json --noEmit`（OpenMausBot） | 2026-12-26 15:34 | `PASS` | exit 0，0 errors |
| `./node_modules/.bin/vitest run server/agency/department-policy.test.ts server/agency/market-scout.test.ts` | 2026-12-26 15:34 | `PASS` | 2 test files / 17 tests passed（`465ms`） |
| `node scripts/configure-investment-department.mjs --dry-run` | 2026-12-26 15:34 | `PASS` | `4 -> 5`, `Wrote: false`；`/tmp` 副本二次 `--apply` 为 `0` changes |
| `cd quant && PYTHONPATH=. /opt/openmausbot/quant/.venv/bin/python -m unittest discover -s tests` | 2026-12-26 15:34 | `PASS` | `Ran 148 tests in 0.394s — OK`（0 failures / 0 errors） |
| `quant/` 6 个在役入口干净导入校验（`quant_api`, `market_worker`, `factor_worker`, `signal_worker`, `news_worker`, `memory_worker`） | 2026-12-26 15:34 | `PASS` | `ALL_6_IMPORTS_OK` |
| `oven/bun:1 bun test test/internal-api.test.ts test/internal-api-phase2.test.ts test/internal-api-phase3.test.ts`（GBrain） | 2026-12-26 15:35 | `PASS` | `38 pass, 0 fail, 691 expect() calls [10.42s]` |

---

## 四、Commit 与交接日志

| 时间（UTC+8） | 仓库 | Commit SHA | 变更摘要 |
| :--- | :--- | :--- | :--- |
| 2026-12-26 | `OpenMausBot` | `34d596d5a` | 起点基线（基于 `de90347b8` + 并行执行文档） |
| 2026-12-25 | `gbrain` | `97ef08d2` | 起点基线（Phase 1–3 已上线） |
| 2026-12-26 15:35 | `gbrain` | `23cfa984`（全：`23cfa98439d05180411f74c8c9d038b98bc74bbc`） | `fix(internal-api): enforce hard 25% skill sub-budget cap in L0 disclosure (B07)`（已推送 `origin/agy/fix-b07-skill-budget`） |
| 2026-12-26 15:35 | `OpenMausBot` | `10dac53c1`（全：`10dac53c1c6de2bd124ae0365e2334d1399ede65`） | `feat(agency,quant): implement Track B dept policy, market scout, config script & fix quant tests`（10 文件，+1147/-15） |
| 2026-12-26 15:36 | `OpenMausBot` | `e773cb288` | 更新 `docs/AGY_DEV_AND_VERIFICATION.md` 进度、真实数据核查结果与交接说明并推送 `origin/agy/invest-dept-scout-and-quant` |
| 2026-12-26 16:41 | `OpenMausBot` | _（本次补充提交）_ | 补齐 `docs/agent-profiles/investment-department.md` 投资负责人（`4cdd601e`）精简英文 `SOUL.md`（**1,090 bytes ≤ 1.2 KB**） |

---

## 五、阻塞项与给 Gemini 合入阶段的说明

* **已补齐**：`docs/agent-profiles/investment-department.md` 已补充投资负责人（`4cdd601e`）精简英文 `SOUL.md`（1,090 bytes ≤ 1.2 KB，明确内部全英文、面向主人聊天与推送用简体中文）。
* **无阻塞项**；两仓库全部改动均严格限定在 Track B 独占边界内，未触碰任何 Track A 文件、主目录或线上产物。
* **合入接线建议**：
  1. 在 Track A `packet.ts` / `runner.ts` 中接入契约 1（`filterAllowedCollaborators` + `canMutateInvestmentPortfolio`，默认 `reach = "chiefs"`）与契约 2（`shouldSkipIdleScan`、`evaluateMonitorGuardrail`、`buildMarketScoutPrompt` / `parseMarketScoutDecision`、`validateScoutModel`）。
  2. 注意 `shouldSkipIdleScan` 依赖 `F05` 的 `taker_buy_ratio` 字段——合入并发布新版 `/opt/openmausbot/quant` 后，实时快照才会携带该字段，届时空转跳过门禁才能从「缺字段不误跳」自然进入有效省 Token 拦截（估算历史可跳过约 `22%` 常规 `scan`，叠加 900s 冷却拦截约 `51%` 扎堆条件唤醒）。
  3. 线上 `bots.json` 启用投资部门编制时，在发布窗口执行 `node scripts/configure-investment-department.mjs --apply`（脚本默认 `--dry-run`，原子写盘且已验证 100% 幂等，完整保留原 4 个 `botId`、会话、模型及 `tasks`）。
  4. `quant/tests/test_research_memory_layers.py` 中同样存在 2 条早于 `MEMORY_SINCE` 重置边界的旧用例（`created_at` 缺失及硬编码 epoch 210），已在本次 B4-1 中同步更新且未削弱任何校验边界。
  5. GBrain `B07` 修复合入 `master` 并重编部署 `:30083` 后生效；另可关注后续调优项：当前线上单条 L0 元数据信封约 `198` token，若调用方使用极小 `budget_tokens`（如 `160`），会因单条记忆本身超限返回 `items: []`，与技能硬上限无关。
