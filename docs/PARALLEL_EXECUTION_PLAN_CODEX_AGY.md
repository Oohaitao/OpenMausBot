# OpenMausBot 投资部门架构与 Token 降本并行执行文档（Home-Intel 方案 1 双轨协同）

> **运行模式（方案 1 · Home-Intel 并行 Worktree + 真实生产数据验证）**  
> * **Codex 与 AGY 均直接在 `Home-Intel` 服务器上通过独立 `git worktree` 并行开发**，各自绑定专属分支，绝不触碰主目录 `/agent/OpenMausBot` 与 `/app/gbrain/source-code`（Windows 11 本地由主人亲自维护并拉取 `main`）。  
> * **真实数据验证原则**：不建假数据隔离套壳，全部功能开发完成后直接在 `Home-Intel` 真实环境与正式数据（PostgreSQL、Redis、ClickHouse、GBrain `:30083`、`/var/lib/openmausbot/.openmausbot/` 账本与用量）上做对应功能点验证；但**严禁改写正式运行产物、严禁重启线上服务、严禁修改线上 `bots.json`/`/etc/systemd/`、严禁解除观察限制或下真实订单**。  
> * **自维护开发与验证追踪文档（已建在 GitHub `main`）**：  
>   * Codex 独占维护：`docs/CODEX_DEV_AND_VERIFICATION.md`  
>   * AGY 独占维护：`docs/AGY_DEV_AND_VERIFICATION.md`  
>   * 双方每次推进里程碑、提交 Commit 或完成真实数据核验后，**只更新自己对应的追踪文档**（零冲突）。

---

## 一、Home-Intel 专属工作目录与分支总表（已预建就绪）

| 执行方 | Home-Intel 独立工作目录 | 绑定分支（已推送远端跟踪） | 仓库与起点基线 | 独占追踪文档 |
| :--- | :--- | :--- | :--- | :--- |
| **Codex（Track A）** | `/agent/worktrees/codex-token` | `codex/token-en-and-memory` | `Oohaitao/OpenMausBot`（基于 `de90347b8` + 本文档） | `docs/CODEX_DEV_AND_VERIFICATION.md` |
| **AGY（Track B · OpenMausBot）** | `/agent/worktrees/agy-invest-dept` | `agy/invest-dept-scout-and-quant` | `Oohaitao/OpenMausBot`（基于 `de90347b8` + 本文档） | `docs/AGY_DEV_AND_VERIFICATION.md` |
| **AGY（Track B · GBrain）** | `/agent/worktrees/agy-gbrain-b07` | `agy/fix-b07-skill-budget` | `Oohaitao/gbrain`（基于 `97ef08d2`） | `docs/AGY_DEV_AND_VERIFICATION.md` |

**环境依赖已配齐**：
* OpenMausBot 两个 worktree 均已软链 `node_modules`（可直接运行 `./node_modules/.bin/tsc`、`./node_modules/.bin/vitest`、`pnpm build:server`）；Python 统一调用 `/opt/openmausbot/quant/.venv/bin/python`；
* GBrain worktree 已软链 `node_modules`（可通过 `docker run --rm -v /agent/worktrees/agy-gbrain-b07:/work -v /app/gbrain/source-code/node_modules:/app/gbrain/source-code/node_modules:ro -w /work oven/bun:1 bun test ...` 运行）。

---

## 二、独占文件边界（严禁越界修改对方文件）

| 执行方 | 独占负责文件 | 严禁修改范围 |
| :--- | :--- | :--- |
| **Codex（Track A）** | `server/agency/{reasoning,packet,recall,runner,observation,knowledge,work-review,continuity,efficiency,account-memory,publication-links}.ts`<br>`server/agent-experience.ts`、`server/shared-memory.ts`、`shared/agency.ts`、`server/routes/gbrain-memory-tool.ts`<br>上述文件对应的 Node Vitest 测试文件<br>`docs/CODEX_DEV_AND_VERIFICATION.md` | 禁止修改 `quant/`、`Oohaitao/gbrain`、`docs/AGY_DEV_AND_VERIFICATION.md`，以及 Track B 新建的 `department-policy.ts`、`market-scout.ts`、`scripts/configure-investment-department.mjs` |
| **AGY（Track B）** | **OpenMausBot 新增模块**：`server/agency/department-policy.ts` + `.test.ts`、`server/agency/market-scout.ts` + `.test.ts`、`scripts/configure-investment-department.mjs`、`docs/agent-profiles/investment-department.md`<br>**OpenMausBot Python 独占**：`quant/` 下源码与 `quant/tests/*`<br>**OpenMausBot 追踪文档**：`docs/AGY_DEV_AND_VERIFICATION.md`<br>**GBrain 独占**：`src/internal-api/disclosure.ts` + `test/internal-api-phase2.test.ts` | 禁止修改 Track A 独占的 `server/agency/{reasoning,packet,recall,runner,observation,knowledge,work-review}.ts`、`server/agent-experience.ts`、`server/shared-memory.ts`、`docs/CODEX_DEV_AND_VERIFICATION.md` |

---

## 三、全局硬红线与真实数据测试边界（双方共同遵守）

1. **四条历史数据兼容红线**：保留 `LEGACY_PRIVATE_ENTITY_PATTERNS`、保留 `alpha-adaptive-account-{id}` 实体名、不动物理库 `alpha_arena`、保留 `LEGACY_SHADOW_ANALYSIS_UUID_SEED` 原字节不变。
2. **纯英文内层 / 中文外层语言边界**：系统提示词、工具 Schema、内部状态（`topics`/`monitors`/`prior`/`backlog`）、GBrain 记忆正文与 `recall` 查询词全部使用精简纯英文；仅面向用户的聊天回复、Telegram 推送与用户侧最终摘要使用简体中文。
3. **分层模型路由红线**：轻量任务（盘面哨兵、常规 `scan` 初筛）路由至 `gpt-6-luna` / `gemini-4-hydrogen` / `grok-4.7`；复杂决策/深研升级至 `GPT-6.3 Astra MAX` / `gpt-6.2-sol` / `gemini-4-neon`；**严禁使用禁用型号**（`gpt-6-Astra`、`gpt-6.2-Astra`、`gemini-4-carbon`）。
4. **生产环境真实数据测试护栏**：
   * **允许**：只读查询 `Home-Intel` 真实 PostgreSQL、Redis、ClickHouse、GBrain `:30083`（只读接口或 `dry_run`）、`/var/lib/openmausbot/.openmausbot/mandates/` 与 `usage/2026-12.jsonl`、`/var/lib/openmausbot/.openmausbot/bots.json`（只读 `--dry-run`），用真实账本与真实快照核验新代码逻辑；
   * **禁止**：禁止向生产 PostgreSQL / GBrain 写入测试脏数据、禁止覆盖 `/agent/OpenMausBot/native/release/` 与 `/opt/openmausbot/quant/`、禁止修改线上 `/etc/systemd/` 或 `bots.json`、禁止重启线上服务、禁止下真实单或解除观察限制；
   * **禁止向 GitHub 提交隐私/凭据**：追踪文档仅记录脱敏后的统计、SHA、命令与验证结论，不泄露密钥、账号、订单号或私聊原文。
5. **不反复空跑测试**：全部代码改完后，再按功能点一次性完成静态检查、单测与真实数据只读核查，并将结果写入各自的 `*_DEV_AND_VERIFICATION.md`。

---

## 四、跨模块 TypeScript 接口契约（保证合入零返工）

### 契约 1：部门墙与投资部写权限（AGY 实现于 `server/agency/department-policy.ts`）
```ts
import type { DepartmentReach } from "../../shared/departments.ts";
import type { ReachBot } from "../../shared/department-reach.ts";

export interface CollaboratorRef {
  id: string;
  name: string;
  section?: string;
  role?: "vp" | "chief" | "specialist";
}

export function filterAllowedCollaborators(
  callerId: string,
  bots: readonly (ReachBot & { name: string; canDelegate?: boolean })[],
  reach?: DepartmentReach, // default "chiefs"
): CollaboratorRef[];

export function canMutateInvestmentPortfolio(
  bot: Pick<ReachBot, "id" | "section" | "chiefOfStaff">,
): boolean;
```

### 契约 2：空转跳过门禁 + 监控护栏 + 盘面哨兵（AGY 实现于 `server/agency/market-scout.ts`）
```ts
export interface IdleScanPrecheckResult {
  skip: boolean;
  reason: string;
  deltas: {
    priceMovePct?: number | null;
    oiMovePct?: number | null;
    fundingDelta?: number | null;
    takerBuyRatio?: number | null;
  };
}

export function shouldSkipIdleScan(input: {
  trigger: string;
  hasOpenPosition: boolean;
  hasUnreadNews: boolean;
  hasDueReview: boolean;
  currentPrice?: number | null;
  priorPrice?: number | null;
  currentOi?: number | null;
  priorOi?: number | null;
  currentFunding?: number | null;
  priorFunding?: number | null;
  takerBuyRatio?: number | null;
}): IdleScanPrecheckResult;

export interface MonitorGuardrailResult {
  allowed: boolean;
  reason?: string;
  cooldownRemainingSec?: number;
  maxActivePerProduct: number;
}

export function evaluateMonitorGuardrail(input: {
  product: string;
  intervalSec: number;
  threshold?: number;
  existingThresholds: number[];
  lastConditionWakeAtMs?: number | null;
  nowMs: number;
  isRiskOrStopUrgent?: boolean;
}): MonitorGuardrailResult;

export interface MarketScoutDecision {
  verdict: "quiet" | "escalate";
  summaryEn: string;         // <= 3 concise English lines
  escalationReason?: string;
  citedRefs: string[];       // verbatim evidence refs only
  modelTier: "lightweight";
}

export const LIGHTWEIGHT_SCOUT_MODELS: readonly string[]; // ["gpt-6-luna", "gemini-4-hydrogen", "grok-4.7"]
export const FORBIDDEN_MODELS: readonly string[];         // ["gpt-6-Astra", "gpt-6.2-Astra", "gemini-4-carbon"]

export function buildMarketScoutPrompt(compactEvidence: Record<string, unknown>): {
  system: string;
  user: string;
};
export function parseMarketScoutDecision(rawText: string): MarketScoutDecision;
```

---

## 五、Track A：Codex 执行任务（目录 `/agent/worktrees/codex-token`，分支 `codex/token-en-and-memory`）

### A1. 内部提示词与 11 工具纯英文重写 + 去重瘦身（`server/agency/reasoning.ts`）
* 将 `instructions`、`investmentGuide`、`styleGuide`、`lifeGuide` 及全部 11 个工具的 `description` / 参数说明改写为精简纯英文；
* 合并去重与 `SOUL.md` 重复的权限、只读观察、资金核对与 GBrain 记忆规则，将 `instructions + investmentGuide + styleGuide` 总字节压降至 **`<= 4.5 KB`**；
* 保留唯一语言边界要求：内部 JSON 字段、工具参数、recall 查询词、GBrain 记忆全用精简英文；用户侧聊天回复、Telegram 推送与面向主人的汇报摘要用简体中文。

### A2. Prompt Cache 静态前缀修复 + 单轮底座裁剪（`server/agency/packet.ts`）
* **静态/动态分离**：静态不变前缀（纯英文 `guide` + `SOUL` + 稳定约束 + 工具定义）固定在最前；动态字段（`now`、`observedAt`、本轮 `shown`、`trigger`）严格置于最后一条 `user` 消息尾部；
* **Append-only 多轮工具调用**：同一 `work` 内的多轮工具往返保留首轮前缀，在 `messages` 末尾追加 `assistant(tool_calls)` + `tool(result)`，禁止每轮重写整条 `user` JSON；
* **按场景裁剪工具与状态**：常规 `scan` / `condition` 巡查默认仅挂载轻量工具（`evidence`、`fields`、`memory_search`、`memory_read`、`intelligence`），仅在研究模式/显式立项/委派时才挂载重型工具（`program`、`study`、`cli`、`delegate`、`measure`、`discover`）；精简 `monitors`（去长 `reason`，留紧凑结构与 `<= 60` 字符英文简述）与 `prior`（仅保留 `id`/`action`/`claim`/`invalidation`/`risk.status`）；
* **量化验收目标**：用 Home-Intel 真实委托账本（`/var/lib/openmausbot/.openmausbot/mandates/0e771901-8415-4b20-a420-bec466b2cb4b.json`）只读重放常规巡查包组装，验证单轮首包输入稳定控制在 **`<= 7,000` Token** 区间（原实测 `16,641–18,171` Token）。

### A3. 修复记忆检索污染 + 贯通 B07/B08/B09（`server/agency/recall.ts`、`server/agent-experience.ts`、`server/agency/work-review.ts`）
* 清理 `recall.ts` `question()`：移除整段 `profile.goal`，仅用活跃 `topic`、`hypothesis`、`counter`、`symbol` 与触发事件拼装精简英文检索词；
* 贯通 `B07`：常规召回主路径切至 `/internal/v1/memories/index`（L0 紧凑目录，剩余 `< 80` 不透支）+ 按需 `/internal/v1/memories/expand`，保留 `verification_notice`；
* 补齐 `B08`（四岗回顾消费 `owner`/`self`/`peer` 同伴画像与主题心智模型，区分作者与亲历，防冒认）与 `B09`（复杂跨期追问按需暴露 `dialectic`，常规巡查 0 调用）。

### A4. 预留 Track B 可选接线钩子
* 在 `packet.ts` / `runner.ts` 为契约 1（协作者过滤）与契约 2（空转跳过、监控护栏、盘面哨兵）预留可选回调参数（默认无操作回退），确保独立编译通过。

### A5. 修复全部 22 个遗留 Vitest 用例 + 真实数据只读核查 + 更新追踪文档
* 修通 `investment-memory.test.ts`、`agent-experience.test.ts`、`shared-memory.test.ts`、`autonomy.test.ts`、`project-monitoring.test.ts` 等全部相关测试，并补齐 A1–A3 回归断言；
* 对 `Home-Intel` 真实委托账本与 GBrain `:30083` 做只读核查（对比改造前后的首包字节/估算 Token、英文 `recall` 查询词、49 条真实账户 ID 归属与 `L0 index` 命中情况）；
* 跑通 `pnpm build:server`、`tsc -p tsconfig.server.json --noEmit`、`tsc -b --noEmit` 与全套 Vitest；
* 将全部进度、Commit、命令与脱敏真实数据核查结果写入 **`docs/CODEX_DEV_AND_VERIFICATION.md`**，提交并 `git push origin codex/token-en-and-memory`。

---

## 六、Track B：AGY 执行任务（目录 `/agent/worktrees/agy-invest-dept` & `/agent/worktrees/agy-gbrain-b07`）

### B1. 投资部门组织治理模块（`/agent/worktrees/agy-invest-dept`：`server/agency/department-policy.ts` + `.test.ts`）
* 复用 `shared/department-reach.ts` 实现契约 1：`filterAllowedCollaborators`（默认 `reach = "chiefs"`）与 `canMutateInvestmentPortfolio`；
* 编写完整 Vitest 覆盖 CEO / VP（大总管 `managedSections`）跨部门通达、投资部长 ↔ 投资部小弟直通、小弟跨部门找研发运维被 `through-own-chief` 拦阻、小弟禁止 `propose`/改 `monitors`。

### B2. 确定性空转门禁 + 监控护栏 + 盘面哨兵小弟（`/agent/worktrees/agy-invest-dept`：`server/agency/market-scout.ts` + `.test.ts`）
* 严格实现契约 2：
  * `shouldSkipIdleScan`：常规 `scan` 在无持仓、无新情报、无到期复盘且价格变动 `< 0.35%`、OI `< 1.0%`、资金费率 `< 0.0001`、`taker_buy_ratio ∈ [0.42, 0.58]` 时返回 `skip: true`（缺字段不误跳）；
  * `evaluateMonitorGuardrail`：单标的活跃 180s 条件监控上限 `3` 个、相邻阈值最小价差 `>= 0.35%`、同标的常规条件唤醒冷却 `900s`（持仓硬止损/风险/重大突发情报豁免）；
  * `buildMarketScoutPrompt` / `parseMarketScoutDecision`：纯英文 `< 1,500` Token、零重型工具、`quiet`/`escalate` 严格 JSON 解析、轻量模型白名单与禁用模型硬校验；
* 使用 `Home-Intel` 真实委托账本 `/var/lib/openmausbot/.openmausbot/mandates/0e771901-8415-4b20-a420-bec466b2cb4b.json` 的历史 `scan` 与 7 个扎堆 3m 监控记录做只读回放验证（统计真实可跳过比例与冷却拦截效果，不修改原文件）。

### B3. 投资部门编制档案与幂等配置脚本（`/agent/worktrees/agy-invest-dept`）
* 新增 `docs/agent-profiles/investment-department.md`（CEO=主人、VP=大总管 `1087aacb`、投资部部长=投资负责人 `4cdd601e`、情报专员=情报负责人 `5b86b511`、盘面哨兵 `market-scout`、研发运维=`c94f93c3`；附精简英文 `SOUL.md`）；
* 新增 `scripts/configure-investment-department.mjs`（默认 `--dry-run`，仅显式 `--apply` 时才写入目标文件，保留原 4 个 `botId`、模型与会话），直接在真实 `/var/lib/openmausbot/.openmausbot/bots.json` 上跑 `--dry-run` 验证输出 diff（**严禁带 `--apply` 写入生产文件**）。

### B4. 修通 `quant/` 遗留 Python 单测 + GBrain `B07` 子预算修复
1. **`/agent/worktrees/agy-invest-dept/quant/`**：
   * 修通遗留的 3 个 Python 单测（`test_gbrain_client.py`、`test_investment_memory.py`、`test_news_publication_schema.py`），不削弱 5D 校验与漏采检测边界；
   * 使用 `/opt/openmausbot/quant/.venv/bin/python` 跑通全部 `quant/tests/test_*.py`（0 failures / 0 errors），并对真实 PostgreSQL/ClickHouse 做只读检查核验短窗口 `taker_buy_ratio`（`F05`）与存量风险计算（`T03`）。
2. **`/agent/worktrees/agy-gbrain-b07`（分支 `agy/fix-b07-skill-budget`）**：
   * 修复 `src/internal-api/disclosure.ts:546-554`，使技能子预算 `min(250, floor(budgetTokens * 0.25))` 成为硬上限，防止首条技能突破 25% 挤占记忆配额；
   * 在 `test/internal-api-phase2.test.ts` 补充小预算（`budget_tokens: 160`）回归测试，通过 `oven/bun:1` 跑通全部 3 个 `internal-api*.test.ts`；
   * 对真实线上 `:30083`（只读查询）核对当前 L0 返回结构兼容性。
3. **更新追踪文档并推送**：
   * 将 OpenMausBot 与 GBrain 两边全部进度、Commit、命令与脱敏真实数据核查结果写入 **`docs/AGY_DEV_AND_VERIFICATION.md`**；
   * 分别推送 `agy/invest-dept-scout-and-quant` 与 `agy/fix-b07-skill-budget` 至远端。

---

## 七、双轨完成后由 Gemini 统一合入与 `Home-Intel` 上线切流

1. 审阅 `docs/CODEX_DEV_AND_VERIFICATION.md`、`docs/AGY_DEV_AND_VERIFICATION.md` 及两边分支 Diff；
2. 将 `codex/token-en-and-memory` 与 `agy/invest-dept-scout-and-quant` 零冲突合入 `main`，在 `packet.ts` / `runner.ts` 完成契约 1 与契约 2 的胶水接线；将 `agy/fix-b07-skill-budget` 合入 `gbrain/master`；
3. 在 `Home-Intel` 统一重编发布 `gbrain`、`OpenMausBot`（`dist` + `dist-server`）与 `/opt/openmausbot/quant`，执行 `configure-investment-department.mjs --apply` 启用投资部门与盘面哨兵，重启服务后在真实运行态完成最终对照核查并更新 `AGENT_MEMORY_AND_EVOLUTION_TRACKER.md`。
