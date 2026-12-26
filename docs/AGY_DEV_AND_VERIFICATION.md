# AGY 开发与真实数据验证追踪文档（Track B）

> **维护者**：AGY（本文件由 AGY 独占维护，Codex 严禁修改）  
> **Home-Intel 专属工作目录**：  
> * OpenMausBot：`/agent/worktrees/agy-invest-dept`（分支：`agy/invest-dept-scout-and-quant`，起点：`de90347b8`）  
> * GBrain：`/agent/worktrees/agy-gbrain-b07`（分支：`agy/fix-b07-skill-budget`，起点：`97ef08d2`）  
> **主执行文档**：[PARALLEL_EXECUTION_PLAN_CODEX_AGY.md](PARALLEL_EXECUTION_PLAN_CODEX_AGY.md)  
> **安全红线**：仅在各自 worktree 目录改码；真实数据验证仅限只读/`--dry-run`；严禁修改 Track A 独占文件、严禁覆盖 `/opt/openmausbot/quant` 或线上 `bots.json`/`/etc/systemd/`、严禁重启线上服务或下真实单。

---

## 一、任务进度总表（Track B：B1–B4）

| 任务编号 | 所属仓库 | 任务内容 | 涉及核心文件 | 开发状态 | 真实数据/单测核查状态 | 对应 Commit |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **B1** | `OpenMausBot` | 投资部门组织治理模块（原生 `departmentWall(..., "chiefs")` 部长墙 + 写权限校验） | `server/agency/department-policy.ts` + `.test.ts` | `TODO` | `PENDING` | - |
| **B2** | `OpenMausBot` | 确定性 0-Token 空转门禁（`shouldSkipIdleScan`）+ 3m 监控护栏（`evaluateMonitorGuardrail`）+ 轻量盘面哨兵（`buildMarketScoutPrompt`/`parseMarketScoutDecision`） | `server/agency/market-scout.ts` + `.test.ts` | `TODO` | `PENDING` | - |
| **B3** | `OpenMausBot` | 投资部门编制档案（含精简英文 `SOUL.md`）+ 幂等配置脚本（默认 `--dry-run`） | `docs/agent-profiles/investment-department.md`、`scripts/configure-investment-department.mjs` | `TODO` | `PENDING` | - |
| **B4-1** | `OpenMausBot` | 修通 `quant/` 下 3 个遗留 Python 失败用例 + 核验 `F05`（`taker_buy_ratio`）与 `T03`（存量风险）逻辑自洽 | `quant/tests/test_gbrain_client.py`、`test_investment_memory.py`、`test_news_publication_schema.py` 及相关 `quant/` 源码 | `TODO` | `PENDING` | - |
| **B4-2** | `gbrain` | 修复 `B07`：技能选择严格遵守 `min(250, floor(budget * 0.25))` 硬上限，禁止首条突破 25% | `src/internal-api/disclosure.ts`、`test/internal-api-phase2.test.ts` | `TODO` | `PENDING` | - |

---

## 二、Home-Intel 真实正式数据核查记录（全部开发完成后集中填报）

> 所有结果须脱敏（禁止写入密钥、账号、订单号或私聊原文）。

| 核查项 | 核查对象（Home-Intel 真实数据源） | 核查方法（只读 / `--dry-run`） | 实测结果 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 部门配置脚本 Dry-Run** | `/var/lib/openmausbot/.openmausbot/bots.json` | `node scripts/configure-investment-department.mjs --dry-run` | _待填（确认保留原 4 个 botId/模型，新增 `market-scout` 与 `section`/`chiefOfStaff`）_ | `PENDING` |
| **2. 空转跳过与监控护栏回放** | `/var/lib/openmausbot/.openmausbot/mandates/0e771901-8415-4b20-a420-bec466b2cb4b.json` | 只读回放历史 `scan` 与 7 个扎堆 3m 监控 | _待填（可跳过 `scan` 比例、监控数量/价差/15m 冷却拦截统计）_ | `PENDING` |
| **3. Quant 真实数据只读核验** | `Home-Intel` 真实 PG / ClickHouse（`market_flow_1m`、`accounts`） | 只读验证 `taker_buy_ratio`（`F05`）与 `T03` 存量风险计算 | _待填_ | `PENDING` |
| **4. GBrain B07 兼容性核验** | 真实 `:30083/internal/v1/memories/index` + `bun test` | 小预算（`budget_tokens=160`）技能子预算硬上限验证 | _待填_ | `PENDING` |

---

## 三、静态检查与自动化测试记录

| 检查命令 | 执行时间（UTC+8） | 结果（通过/失败） | 摘要备注 |
| :--- | :--- | :--- | :--- |
| `tsc -p tsconfig.server.build.json --noEmit`（OpenMausBot） | - | `PENDING` | - |
| `vitest run server/agency/department-policy.test.ts server/agency/market-scout.test.ts` | - | `PENDING` | - |
| `node scripts/configure-investment-department.mjs --dry-run` | - | `PENDING` | - |
| `/opt/openmausbot/quant/.venv/bin/python -m unittest discover -s quant/tests` | - | `PENDING` | - |
| `quant/` 6 个在役入口干净导入校验 | - | `PENDING` | - |
| `bun test test/internal-api.test.ts test/internal-api-phase2.test.ts test/internal-api-phase3.test.ts`（GBrain） | - | `PENDING` | - |

---

## 四、Commit 与交接日志

| 时间（UTC+8） | 仓库 | Commit SHA | 变更摘要 |
| :--- | :--- | :--- | :--- |
| 2026-12-26 | `OpenMausBot` | `de90347b8` | 起点基线 |
| 2026-12-25 | `gbrain` | `97ef08d2` | 起点基线（Phase 1–3 已上线） |

---

## 五、阻塞项与给 Gemini 合入阶段的说明

* _暂无（开发完成后填写需要 Gemini 在最终合入接线时注意的细节，如 `configure-investment-department.mjs` 参数与 `market-scout` 接线要点）。_
