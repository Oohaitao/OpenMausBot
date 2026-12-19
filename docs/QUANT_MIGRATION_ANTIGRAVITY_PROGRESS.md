> **历史参考**　旧任务、强制措辞和部署状态仅供历史核查。 当前开发以[统一重构开发文档](AI_NATIVE_PERSONAL_INVESTMENT_AND_LIFE.md)为准。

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
  - **A3 / G03（CODE_DONE）**：基于 G05 映射完成原历史记忆撤销（含 `FACTOR_DRIVEN` / `CONFIG_DRIVEN`、Classic 回执及生态 Outbox）、退役索引 `alpha-x-research-index` 清理源码与 Worker 投递，并输出供 M04 复用的统一账户记忆清理契约（`inspect_account_memory_cleanup` / `cleanup_account_memories`）。
  - **A4 / G04（CODE_DONE）**：原生共享记忆页面接通已证实的原生版本/关联（`get_versions` 0.60.739 单源守卫、`get_links`）、事实覆写（`remember(replaces)`）与远端失效（`forget`）能力，展示 G05 真实历史映射、G03 账户记忆清理状态与退役索引清理排队入口，明确标注 G02 未核实边界，不提供假操作。

## 任务状态表

| 顺序 | 父任务 | 状态 | 变更文件 / 静态核对记录 |
|---|---|---|---|
| A1 | G02 | BLOCKED | `server/shared-memory.ts`、`server/routes/shared-memory.ts`、`shared/shared-memory.ts`、`engines/alpha-x/backend/services/gbrain_client.py`；见下方 G02 核对明细 |
| A2 | G05 | CODE_DONE | `engines/alpha-x/backend/services/quant_memory.py`、`engines/alpha-x/backend/services/news_memory_outbox.py`、`shared/shared-memory.ts`；见下方 G05 映射明细 |
| A3 | G03 | CODE_DONE | `engines/alpha-x/backend/services/quant_memory.py`、`engines/alpha-x/backend/quant_memory_routes.py`、`server/routes/quant.ts`、`shared/shared-memory.ts`；见下方 G03 与 M04 共用契约 |
| A4 | G04 | CODE_DONE | `src/modules/memory/SharedMemoryPage.tsx`、`src/modules/memory/QuantMemoryHistory.tsx`、`src/locales/{en,zh,zh-tw}.json`；见下方 G04 接入明细 |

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

---

## A3 · G03 历史记忆撤销、退役索引清理与 M04 共用清理契约（CODE_DONE）

### 1. 历史记忆撤销与退役索引清理源码

- **单条记忆撤销（`revoke_memory`）**：
  - 同时支持 `FACTOR_DRIVEN`（`{namespace}-account-{account_id}`）与 `CONFIG_DRIVEN`（`alpha-arena-account-{account_id}`）的 `adaptive_memory_records`。
  - 写入 `revoked_at`、`MEMORY_REVOKED` 事件，取消未投递（`attempts=0`）的 `adaptive_remember` / `adaptive_index_remember`，排队/接续 `adaptive_forget`，并对已成功发布到退役来源 `alpha-x-research-index` 的关联记录自动排队 `adaptive_index_forget` 回执（绝不新增 `adaptive_index_remember`）。
- **退役索引清理（`retire_legacy_index_memories` + `_deliver_retired_index_withdrawal`）**：
  - `POST /memory/retire-index`（Bot 代理 `/api/quant/memory/retire-index`）为账户所有已发布的 `adaptive_index_remember` 记录排队 `adaptive_index_forget`（`retire_only=True`），取消未尝试的写入，未获 `memory_id` 的历史尝试按 `FAILED` 保留。
  - Worker（`memory_worker.py` -> `deliver_pending_memory()`）消费 `adaptive_index_forget` 时严格要求独立退役索引凭据（`GBRAIN_RESEARCH_INDEX_CLIENT_ID` / `GBRAIN_RESEARCH_INDEX_CLIENT_SECRET`，绝不回退到 `default` 写凭据），先 `whoami` 校验 `oauth` + `source_id='alpha-x-research-index'` + `read/write` 且非 `admin`，再调用 `forget(source_id='alpha-x-research-index', semantic_review=False)`；仅在 `state=='committed' && expired is True && !already_absent` 时写入 `RETIRED_INDEX_FORGET_COMMITTED`。
- **Classic 复盘与生态宏观记忆撤销（`_deliver_revoked_memory` / `_deliver_ecosystem_forget`）**：
  - 支持 `classic-forget:{account_id}:{remote_id}` 与 `ecosystem_memory_outbox`（`DELETION_PENDING` -> `FORGOTTEN`）的远端 `forget`；缺失显式 `source_id='default'` 的旧回执先经 `recall(entity=...)` 核对原始实体、账户与内容字段后再执行 `forget`，严禁按裸 ID 猜测；`already_absent` / `not_found` / 未确认回执均不报成功。

### 2. 供 M04 复用的统一账户记忆清理契约（第 9.3 节约定）

导出模块：`engines/alpha-x/backend/services/quant_memory.py`

#### 状态常量
- `CLEANUP_STATUS_CONFIRMED = 'CONFIRMED'`（所有账户本地与远端记忆均已证实清理或零投递本地取消，且当 `check_remote=True` 时 `default` 实体活跃事实数为 0）
- `CLEANUP_STATUS_PENDING_CONFIRMATION = 'PENDING_CONFIRMATION'`（已持久化本地撤销/删除围栏与回执，等待远端确认或 Worker 完成）
- `CLEANUP_STATUS_FAILED = 'FAILED'`（存在进行中投递、耗尽回执、无远端 ID 的历史尝试、退役索引凭据缺失或 GBrain 不可达/未确认；回执完整保留，绝不报成功）

#### 只读依赖与清理状态核查（供 M04 `account_deletion_dependencies` / `DeletionPlan` 预览）
```python
inspect_account_memory_cleanup(
    owner_id: int,
    account_id: int,
    *,
    connection=None,
    check_remote: bool = True,
) -> {
    'owner_id': int,
    'account_id': int,
    'status': 'CONFIRMED' | 'PENDING_CONFIRMATION' | 'FAILED',
    'identities': {
        'adaptive_entity': str,
        'classic_entity': str,
        'retired_index_entity': str,
        'ecosystem_entities': list[str],
        'canonical_source': 'default',
        'retired_sources': ['alpha-x-research-index'],
    },
    'counts': {
        'adaptive_active': int,
        'adaptive_pending_forget': int,
        'retired_index_published': int,
        'retired_index_pending_forget': int,
        'classic_recorded_remote': int,
        'classic_unverified_remote': int,
        'ecosystem_delivered': int,
        'ecosystem_pending_forget': int,
        'ecosystem_unverified_remote': int,
        'remote_default_active_facts': int | None,
    },
    'blockers': list[str],
    'receipts': list[dict],   # 持久化 pending_memory_receipts / ecosystem_memory_outbox 清理回执
    'mappings': list[dict],   # 仍待清理/对账的 G05 历史映射项
}
```
对应只读路由：`GET /memory/cleanup-status?account_id=<id>&check_remote=false|true`（Bot 代理 `/api/quant/memory/cleanup-status`）。

#### 统一账户记忆清理执行（供 M04 `DeletionPlan` 消费，不在交易侧重复建设）
```python
cleanup_account_memories(
    owner_id: int,
    account_id: int,
    *,
    request_id: str | None = None,
    reason: str = 'Account memory cleanup',
    execute_remote: bool = False,
    include_retired_index: bool = True,
    include_ecosystem: bool = True,
    include_classic: bool = True,
) -> {
    ...inspect_account_memory_cleanup(...),
    'request_id': str,
    'execute_remote': bool,
}
```
- 阶段 1 在 `_memory_write_engine()` 事务内先提交本地围栏（撤销 `adaptive_memory_records`、取消零尝试写入、排队 `adaptive_forget` / `adaptive_index_forget` / `classic-forget`、置 `ecosystem_memory_outbox` 为 `CANCELLED` 或 `DELETION_PENDING`）。
- 阶段 2（仅当 `execute_remote=True`）同步消费该账户待确认的远端 `forget` 并调用 `inspect_account_memory_cleanup(..., check_remote=True)` 得出最终状态；任一远端未确认即返回 `PENDING_CONFIRMATION` 或 `FAILED`，供 M04 阻断物理删除。

---

## A4 · G04 原生共享记忆页面接通（CODE_DONE）

- **`src/modules/memory/SharedMemoryPage.tsx`**：
  - 能力发现面板展示 `tools/list` 结构化能力矩阵（`listPages` / `getPage` / `offsetPagination` / `getVersions` / `getLinks` / `recall` / `remember` / `forget` / `sourcesList` / `schemaStats`）与真实工具列表，并明确说明服务端语义合并/冲突写接口仍属 G02 阻塞范围、不模拟假操作。
  - 页面详情接入已证实的 `GET /api/shared-memory/history?slug=...&kind=versions|links`（带 `scopeVerification` 与 0.60.739 单源守卫），仅在能力可用时启用，直接展示真实返回内容。
  - 检索结果对已验证 `default` 来源且具明确 `id` 的事实，提供原生 `replaces` 覆盖新版本入口（回填 `MemoryForm` 并展示真实 `inserted` / `duplicate` / `superseded` 回执）与二次确认 `POST /api/shared-memory/forget` 远端失效操作（仅展示真实 `REMOTE_FORGET_COMMITTED` 回执，未验证缺失不报成功）。
- **`src/modules/memory/QuantMemoryHistory.tsx`**：
  - 支持 `FACTOR_DRIVEN` 与 `CONFIG_DRIVEN` 私有记录的撤销与撤销接续。
  - 新增 G05 历史来源与身份映射明细（展示四类家族、原始来源、实体、远端 ID、本地证据引用、身份状态、`default` 归并目标与回执确认状态）。
  - 新增 G03 账户记忆清理状态只读检查（本地回执核查 / 连同 GBrain 核查，复用 `GET /api/quant/memory/cleanup-status`）与退役索引清理二次确认排队按钮（`POST /api/quant/memory/retire-index`）。
- **三语文案（`src/locales/{en,zh,zh-tw}.json`）**：补齐全部新增 `sharedMemory.*` 与 `serverError.sharedMemory.*` 键，三语键集合一致。

---

## 本轮静态核对与文件所有权确认

- **Python AST 静态检查**：`gbrain_client.py`、`news_memory_outbox.py`、`quant_memory.py`、`quant_memory_routes.py`、`memory_worker.py` 全部解析通过。
- **三语 JSON 与文案键核对**：`en.json`、`zh.json`、`zh-tw.json` 合法 JSON，且 `src/modules/memory/` 与 `server/routes/shared-memory.ts` 引用的全部 `sharedMemory.*` / `serverError.sharedMemory.*` 键在三语均存在。
- **路由与契约静态匹配**：
  - `GET /api/shared-memory/history`、`POST /api/shared-memory/forget`、`POST /api/shared-memory/remember`、`GET /api/shared-memory/capabilities` 与 `server/shared-memory.ts` / `SharedMemoryPage.tsx` 一一对应。
  - `GET /api/quant/memory/cleanup-status` -> `GET /memory/cleanup-status`、`POST /api/quant/memory/retire-index` -> `POST /memory/retire-index` 与 `quant_memory_routes.py` / `QuantMemoryHistory.tsx` 一一对应。
- **所有权边界**：仅修改第 9.1 节独占文件及第 9.3 节允许局部修改的共享入口（`server/routes/quant.ts`、`src/locales/{en,zh,zh-tw}.json`），未触碰任何 ChatGPT 独占文件（`trading_*`、`docs/QUANT_MIGRATION_PROGRESS.md` 等）。
- **未执行项声明**：本轮严格遵守研发规则，未执行测试、构建、部署、真实 MCP/模型调用、生产库写入、实际记忆删除或交易；最终集成与总台账更新由 ChatGPT（B5/F10）统一执行。

## S10 集成复核（2026-12-03）

本线已由最终集成方统一合并。G04/G05维持CODE_DONE；G02维持BLOCKED。G03撤销、历史索引、Classic及生态清理源码保留，但账户完整覆盖契约未获远端证实，因此总台账G03为DOING。本地清理检查已取消映射和回执截断；新增coverage_complete、local_history_enumerated、remote_coverage。未获得部署版本全量枚举契约时不返回CONFIRMED，M04不放行。以总台账最新状态为准；不重写本文件原提交历史。
