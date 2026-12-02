# 共享记忆源码配置

从 Bot「设置 → 概览 → 共享记忆」访问 GBrain 的 `default` 源。工作区所有者和管理员可浏览最近页面、检索、查看来源与记忆正文。启用写权限后，可以通过表单明确提交一条记忆及来源。页面展示 GBrain 实际返回的 ID 和回执状态，检索索引刷新由 GBrain 负责。

Bot 通过现有 Streamable HTTP MCP 客户端直连 GBrain，复用已有调用契约 `list_pages`、`recall`、`get_page` 和 `remember`。浏览、检索和详情校验服务返回的 `source_id`。写入请求绑定 `default`，每条提交带由调用者重试时复用的请求 ID。OAuth 凭据和 token 只由 Bot 服务进程持有。

| 服务端变量 | 用途 |
|---|---|
| `GBRAIN_MCP_URL` | GBrain MCP 地址 |
| `GBRAIN_OAUTH_TOKEN_URL` | GBrain 现有客户端凭据授权地址 |
| `GBRAIN_CLIENT_ID` | 授权客户端标识 |
| `GBRAIN_CLIENT_SECRET` | 授权客户端凭据 |
| `GBRAIN_OAUTH_SCOPE` | 默认为 `read`，经授权需要手动写入时可设置 `read write` |
| `GBRAIN_HTTP_ALLOWED_HOSTS` | 明确允许私有 HTTP 链路的主机名，多个以逗号分隔 |

## 量化研究与原有记录

量化研究在构造专业推理上下文时，按账户归属、行情来源、标的、历史时点及证据哈希筛选已有记录。GBrain `recall` 仅调整本地证据的顺序。已经落库的研究结果具备数据集哈希、训练截止时间和结论时，可以从研究任务自动生成私有候选，也可以用原生 `quant_memory` 工具按任务 ID 提交。候选沿用 `adaptive_memory_records` 和 `pending_memory_receipts`，记录本地 ID、研究来源与稳定的幂等键。

私有量化引擎使用同一组 `GBRAIN_*` 配置。`ADAPTIVE_MEMORY_ENABLED` 启用量化记忆，`ADAPTIVE_NAMESPACE` 决定原账户实体的前缀，默认值为 `alpha:adaptive`。记忆开关与读写权限取自账户及相应 Agent 的现有配置。`QUANT_MEMORY_WRITE_DATABASE_URL` 指向同一 PostgreSQL。读写角色依据各调用读取账户、Agent 配置、研究任务、策略验证、复盘期、Agent 运行、成熟结果与来源事件和计划。写入角色还需在两张记忆表上查询、插入和更新。

独立的 `engines/alpha-x/backend/memory_worker.py` 投递由 Bot 新增的 `default` 回执，并在 GBrain 确认后保存返回 ID 和回执时间。它沿用原表的成功、待重试和耗尽状态。旧版 Alpha-X 投递器也能选取同一表中的待处理记录，切换时由一个部署负责投递。GBrain 无法获取时，符合筛选条件的本地研究证据仍可读取。

原生工具的 `outcome_candidate` 根据 `history` 返回的成熟影子结果 ID 提取候选，并校验同账户事件、已到期的观察窗口及原始结果。`reflection_candidate` 根据已完成的复盘 ID 提取结构化经验，校验成功的复盘运行以及同一笔交易的证据关联。存在旧复盘回执时，工具返回该回执。两个动作都要求账户复盘 Agent 的记忆写权限，新候选保存为 `PROVISIONAL`。

共享记忆页按绑定账户读取已有的量化记忆、复盘期和旧投递回执，并展示原记录 ID、来源、GBrain ID 和回执状态。GBrain `default` 中已发布的页面可从通用浏览和检索入口访问。旧回执保持原状态，历史查看不触发投递。

GBrain 服务原生语义冲突、合并及版本管理仍待版本化契约确认。原生复盘生成器和影子结果自动成熟任务仍待接入。跨来源历史迁移需要可核对的源记录和实际目标契约。 [迁移进度](../QUANT_MIGRATION_PROGRESS.md)
