# OpenMausBot S09 Antigravity 统一记忆线开发进度

> 对应任务书：[docs/QUANT_MIGRATION_PARALLEL_TASKS.md](./QUANT_MIGRATION_PARALLEL_TASKS.md) 第 9.1 节与第 9.3 节。
> 开发分支：`migration/s09-memory`（基线：`origin/main @ fd4ee6dd3`）。
> 约束：仅源码迁移融合与静态核对；不执行测试、构建、部署、真实 MCP 调用、生产库写入、记忆删除或交易；不在 Bot 建设第二套通用记忆服务；G02 无可核实部署版本服务端源码时保持 `BLOCKED`。

## 当前状态

- 更新时间：2026-12-03
- 负责范围：A1（G02）、A2（G05）、A3（G03）、A4（G04）
- 任务状态：
  - **A1 / G02（BLOCKED）**：已完成部署版本与已知原生 MCP 契约静态核对，接通已证实原生能力（`tools/list` schema 能力矩阵、`get_versions` 0.60.739 单源守卫、`get_links`、`remember(replaces)`、`forget`）；服务端精确源码缺失，**保持 `BLOCKED`**。
  - **A2 / G05（CODE_DONE）**：完成四类原历史记忆（Adaptive 私有记录、已退役 `alpha-x-research-index` 研究索引、Classic 交易复盘/模式回执、生态宏观 Outbox）的来源、远端 ID、实体、本地证据及 `default` 归并目标映射，保留原始 ID 与回执，不按裸 ID 猜测，不恢复多 Source 常规业务。
  - **A3 / G03（DOING）**：进行中。
  - **A4 / G04（DOING）**：待推进。

## 任务状态表

| 顺序 | 父任务 | 状态 | 变更文件 / 静态核对记录 |
|---|---|---|---|
| A1 | G02 | BLOCKED | `server/shared-memory.ts`、`server/routes/shared-memory.ts`、`shared/shared-memory.ts`、`engines/alpha-x/backend/services/gbrain_client.py`；见下方 G02 核对明细 |
| A2 | G05 | CODE_DONE | `engines/alpha-x/backend/services/quant_memory.py`、`engines/alpha-x/backend/services/news_memory_outbox.py`、`shared/shared-memory.ts`；见下方 G05 映射明细 |
| A3 | G03 | DOING | 计划中 |
| A4 | G04 | DOING | 计划中 |

---

## A1 · G02 静态契约核对（BLOCKED）

### 1. 部署版本与服务端源码核查

- **已确认部署版本引用**：`X-Brain/apps/api/src/fusion/gbrain-directory.ts:484` 明确记录线上部署版本为 GBrain `0.60.739`（`Current upstream GBrain (0.60.739) exposes source_id on get_versions only together with known_as_of. Snapshot history is slug-only.`）。
- **服务端源码状态**：本地工作区无独立 GBrain 服务端源码 checkout；总台账记录服务器 `/app/gbrain` 仅有部署文件、拉取预编译二进制的 Dockerfile 与数据目录，公开上游 `garrytan/gbrain` 无 `0.60.739` 同名标签。因此 **无法核验 `0.60.739` 服务端内部语义去重、自动合并与冲突写接口源码**，G02 真实保持 `BLOCKED`。
- **架构边界**：依据第 2 节规则 5 与第 9.1 节要求，不在 OpenMausBot 重建应用层语义去重/冲突合并平台（原 X-Brain `memory-semantic-update.ts` 的 `query + append_page(expected_revision)` 属于应用侧启发式分组，非 GBrain 服务端原生合并契约）。

### 2. 已证实的 GBrain `0.60.739` 原生 MCP 契约（可安全复用）

来自 `X-Brain`（`gbrain-directory.ts`、`project-memory-publications.ts`、`UNIFIED_MEMORY_FINAL_RECEIPT_20261129.json`）与 `Alpha-X`（`gbrain_client.py`、`adaptive_memory_facade.py`、`research_reference_index.py`）的已证实契约：

| MCP 工具 | 已证实输入 / 输出契约 | 本轮源码接入状态 |
|---|---|---|
| `tools/list` | 支持 `cursor` 分页与 `inputSchema`（可检出 `list_pages.properties.offset` 等） | 已接入 `server/shared-memory.ts` `capabilities()` 返回结构化 `supported` 能力矩阵；`gbrain_client.py` 支持分页枚举 |
| `sources_list` / `whoami` | 凭据可见来源与 OAuth scope/source 校验（不传 `source_id`） | 已接入 `server/shared-memory.ts` 单源守卫；`gbrain_client.py` 免注 `source_id` |
| `list_pages` / `get_page` | 严格校验返回 `source_id === "default"`、`slug`、`revision`、`content`、`tags` | 已接通 |
| `get_versions` | 优先传 `{ source_id: "default", slug }`；若 0.60.739 返回 `gbrain_tool_failed`，先经 `sources_list` 证实当前凭据仅见 `["default"]` 后才降级 `{ slug }`，多源凭据拒绝 | 已接入 `server/shared-memory.ts` `pageHistory("versions")` 及 `GET /api/shared-memory/history` |
| `get_links` | `{ source_id: "default", slug }` 返回页面关系 | 已接入 `server/shared-memory.ts` `pageHistory("links")` 及 `GET /api/shared-memory/history` |
| `remember` | `request_id` 幂等、可选 `replaces` 覆盖旧 fact ID，返回 `state: "committed"` 与 `status: "inserted" \| "duplicate" \| "superseded"` | 已扩展 `server/shared-memory.ts` `memoryWrite` / `remember()` 支持 `replaces` |
| `forget` | `{ source_id, id, request_id, reason, semantic_review: false }`，仅在 `state === "committed" && expired === true && !already_absent` 时确认成功；`isError + code="not_found"` 标为 `already_absent`（不冒充已证实删除） | 已接入 `server/shared-memory.ts` `forget()`、`POST /api/shared-memory/forget` 及 `gbrain_client.py` `not_found` 解析 |
| `append_page` | `expected_revision` 乐观锁冲突返回 `code: "revision_changed"` + `write_request: { state: "failed", request_id }` | 契约已登记；当前 Bot 不维护页面自动合并器 |

### 3. 解除 G02 BLOCKED 所需条件

提供与部署版本 `0.60.739` 一致的独立 GBrain 服务端源码或可核实的官方 API/Schema 契约，以确认服务端原生语义去重、自动合并及冲突解决写接口是否存在。

---

## A2 · G05 历史来源与身份映射（CODE_DONE）

### 1. 四类原历史记忆映射契约（`read_legacy_memory_mappings`）

| 历史家族 (`origin_family`) | 原始来源 (`original_source`) | 原始实体 (`original_entity`) | 远端 ID (`remote_id`) | 本地证据 (`local_record_id` / `local_evidence_ref`) | 归并目标 (`consolidation_target`) |
|---|---|---|---|---|---|
| `adaptive_private` | 回执显式 `source_id`（旧 Alpha-X 为 `null`） | `{namespace}-account-{account_id}` / `alpha-arena-account-{account_id}` | `adaptive_memory_records.gbrain_id` / `delivery_receipt.memory_id` | `adaptive_memory_records.id` + `evidence_ref` | `default` / 原实体（不凭裸 ID 猜源，旧回执须 `adaptive_memory_v2` 内容核验） |
| `retired_research_index` | `alpha-x-research-index`（已退役） | `alpha-x/research-index/account-{account_id}` | `adaptive_index_remember.delivery_receipt.memory_id` / `fact_id` | `payload.adaptive_memory_id` -> `adaptive_memory_records` | `default` / 原自适应实体，`action = retire_index_only`（绝不恢复多 Source 写入） |
| `classic_reflection` | 回执显式 `source_id`（旧 Alpha-X 为 `null`） | `alpha-arena-account-{account_id}` | `delivery_receipt.memory_id` / `payload.memory_id` | `reflection_episodes.id` / `verification.task_id` / `idempotency_key` | `default` / `alpha-arena-account-{account_id}` |
| `ecosystem_macro` | `receipt.source_id`（新写入显式记 `default`；旧 Alpha-X 为 `null`） | `alpha-x-openmausbot-owner-{owner_id}` 或旧 `alpha-x-{namespace}-owner-{owner_id}` | `ecosystem_memory_outbox.receipt.memory_id` | `ecosystem_memory_outbox.id` + `fact_key` -> `macro_digest_versions` | `default` / `alpha-x-openmausbot-owner-{owner_id}` |

### 2. 不变量与回执保护

- 保留原有 `pending_memory_receipts`、`adaptive_memory_records`、`ecosystem_memory_outbox` 字段与原始 ID，不修改历史表结构。
- `attempts > 0` 且缺少远端 `memory_id` 的记录统一标记 `remote_id_unverified` / `retired_source_unverified`，禁止按裸 ID 猜测。
- 新投递的 `news_memory_outbox.py` 显式持久化 `source_id = "default"`、`entity` 与 `producer = "OpenMausBot"`。
- `read_quant_memory_history` 同快照返回 `legacy_mappings`、`mapping_summary`、`identities`，供 G03 清理与 G04 页面复用。
