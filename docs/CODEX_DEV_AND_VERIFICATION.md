# Codex 开发与真实数据验证追踪文档（Track A）

> **维护者**：Codex（本文件由 Codex 独占维护，AGY 严禁修改）  
> **Home-Intel 专属工作目录**：`/agent/worktrees/codex-token`  
> **作业分支**：`codex/token-en-and-memory`（起点：`de90347b8`）  
> **主执行文档**：[PARALLEL_EXECUTION_PLAN_CODEX_AGY.md](PARALLEL_EXECUTION_PLAN_CODEX_AGY.md)  
> **安全红线**：仅在 `/agent/worktrees/codex-token` 内改码；真实数据验证仅限只读；严禁触碰 `quant/`、`gbrain`、线上 `/etc/systemd/`、`bots.json`、`/agent/OpenMausBot/native/release/` 或发起真实下单。

---

## 一、任务进度总表（Track A：A1–A5）

| 任务编号 | 任务内容 | 涉及核心文件 | 开发状态 | 真实数据/单测核查状态 | 对应 Commit |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **A1** | 内部提示词（`instructions`/`investmentGuide`/`styleGuide`/`lifeGuide`）与 11 工具纯英文重写去重（`<= 4.5 KB`） | `server/agency/reasoning.ts` | `TODO` | `PENDING` | - |
| **A2** | Prompt Cache 静态前缀/动态尾部拆分 + append-only 多轮工具消息 + 常规巡查裁剪重型工具与精简 `monitors`/`prior`（首包 `<= 7k` Token） | `server/agency/packet.ts` | `TODO` | `PENDING` | - |
| **A3** | `recall.ts` 剥离 `profile.goal` 改精简英文查询 + 贯通 `B07`（L0 `index`/`expand`）+ 补齐 `B08`（四岗关系表征）与 `B09`（按需 `dialectic`） | `server/agency/recall.ts`、`server/agent-experience.ts`、`server/agency/work-review.ts` | `TODO` | `PENDING` | - |
| **A4** | 为 Track B 契约 1（部门墙过滤）与契约 2（空转跳过/监控护栏/盘面哨兵）预留可选回调钩子 | `server/agency/packet.ts`、`server/agency/runner.ts` | `TODO` | `PENDING` | - |
| **A5** | 修通 22 个中断遗留 Vitest 用例 + 补齐 A1–A3 新单测 + `pnpm build:server` & `tsc` 全绿 | `server/agency/*.test.ts`、`server/agent-experience.test.ts`、`server/shared-memory.test.ts` | `TODO` | `PENDING` | - |

---

## 二、Home-Intel 真实正式数据核查记录（全部开发完成后集中填报）

> 所有结果须脱敏（禁止写入密钥、账号、订单号或私聊原文）。

| 核查项 | 核查对象（Home-Intel 真实数据源） | 改造前基线 | 改造后实测 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 系统提示词 + 工具体积** | `reasoning.ts` + `packet.ts` 常规 `scan` 组装 | `guide 15.5 KB` + `tools 9.4 KB` = `24.9 KB` | _待填_ | `PENDING` |
| **2. 常规巡查首包输入** | 只读回放 `/var/lib/openmausbot/.openmausbot/mandates/0e771901-8415-4b20-a420-bec466b2cb4b.json` | `54.9 KB`（`16,641` Token，3 轮合计 `55,363`） | _待填_ | `PENDING` |
| **3. Prompt Cache 前缀稳定性** | 同 `work` 多轮工具调用 `messages` 字节前缀比对 | 单条重写 `user` JSON，线上缓存命中率 ~5% | _待填_ | `PENDING` |
| **4. 英文 Recall 与 L0 命中** | 只读查询线上 GBrain `:30083`（49 条真实账户 ID） | 中文 `profile.goal` 污染，L0/FTS 错配 | _待填_ | `PENDING` |
| **5. 4 条历史数据红线** | `LEGACY_PRIVATE_ENTITY_PATTERNS` + `LEGACY_SHADOW_ANALYSIS_UUID_SEED` | 全部生效 | _待填_ | `PENDING` |

---

## 三、静态检查与自动化测试记录

| 检查命令 | 执行时间（UTC+8） | 结果（通过/失败） | 摘要备注 |
| :--- | :--- | :--- | :--- |
| `tsc -p tsconfig.server.build.json --noEmit` | - | `PENDING` | - |
| `tsc -p tsconfig.server.json --noEmit` | - | `PENDING` | - |
| `tsc -b --noEmit` | - | `PENDING` | - |
| `pnpm build:server` | - | `PENDING` | - |
| `vitest run`（全部相关测试文件） | - | `PENDING` | - |

---

## 四、Commit 与交接日志

| 时间（UTC+8） | Commit SHA | 变更摘要 |
| :--- | :--- | :--- |
| 2026-12-26 | `de90347b8` | 起点基线：收纳 Home-Intel 未提交进度并修复编译错误 |

---

## 五、阻塞项与给 Gemini 合入阶段的说明

* _暂无（开发完成后填写需要 Gemini 在最终合入接线时注意的细节，如可选钩子签名与调用位置）。_
