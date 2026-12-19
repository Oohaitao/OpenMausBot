> **历史参考**　仅供核对既有接口。GBrain 已清空并迁至专用 GPU，旧标识、队列和投递回执按新库边界处理。 当前开发以[统一重构开发文档](../AI_NATIVE_PERSONAL_INVESTMENT_AND_LIFE.md)为准。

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

## GBrain 长文档与多向量契约（2026-12-04）

本次以服务器 `/app/gbrain/source-code` 的 `bcada242` 为准（源码包版本 0.60.802.0），核对 `docs/guides/local-embeddinggemma-retrieval.md`、`src/core/ops/facts.ts`、`src/core/ops/pages.ts` 和持久化请求契约。

- GBrain 自行负责精确 tokenizer、每块最多 512 Token（含特殊 Token）、50 Token 重叠、256 维 FP32、多查询向量及页级融合。Bot 不分块、不重新向量化、不截断原始输入。HTTP 请求体仍有 1,000,000 字节的传输保护上限，并非模型 Token 限制。
- 通用检索发送完整 `query`，不向仅限 2,000 字符的事实排名字段 `question` 复制长查询。原生默认参数：`return_unit=window`、`return_window=1`、`budget_tokens=8192`、`budget_policy=query_first`。展示原生返回预算、交付元数据及降级状态，不自行拼接重叠分块。
- `POST /api/shared-memory/search` 使用 JSON 传完整查询；保留旧 GET 查询入口。`POST /api/shared-memory/document` 通过原生 `put_page` 提交完整 Markdown；使用同一 requestId 生成独立 slug 并支持幂等重试，不强制覆盖现有页。待提交时 `GET /api/shared-memory/document-receipt?requestId=...` 调用 `get_write_request`；已提交和检索索引就绪分别报告。
- `GET /api/shared-memory?slug=...` 通过 `get_page` 的 Markdown window 读取正文，后续页传原生不透明 cursor；每页传输目标 40,000 字节，不是整篇文档长度限制。前端可前后翻页，不再将正文截断到固定字符数。文档命中和事实命中独立标识，文档 ID 不参与事实撤销。
- 量化 Python 客户端对语义 query 使用相同窗口和 8192 Token 预算；研究/决策的事实优先模式保留账户、时点、证据哈希、事实 ID 和本地证据筛选。支持完整研究 question 作为 query，独立短 question 用于原生事实排名。实体清点、撤销、历史账户清理不受检索预算影响。决策输入的摘要与条数限制仍属于业务证据约束，并非存储截断。
- 研究结论和复盘经验字段不再按旧字符上限截短；新闻、研究、复盘原生事实仍走 remember，回执统一保存去重降级、被替换 ID 和冲突提案。最新源码的结构化事实仍使用单事实向量，长事实可能发生 native degraded_dedup；不能将其宣称为长文档多向量检索。完整共享报告走 put_page，已有量化任务全文继续保存在原业务库，暂不自动复制账户私有报告为共享文档，避免改变原撤销与归属生命周期。
- 语义检索超时默认 Python 120 秒、Bot MCP 180 秒；未覆盖现有显式运行配置。此次仅适配源码与模拟契约测试，未更改部署、凭据、数据库、生产索引和 GBrain 配置。服务器现有二进制报告 0.60.411.0；需核验实际运行版本、工具能力和长文本端到端结果后再发布。旧原生库存 SQL 的新版数据库兼容性仍需部署验收。

### 收口验证补充

恢复家庭服务器连接后，完整 TypeScript 类型检查通过；共享记忆、Agent 权限及工具目录四套测试合计 116 项通过，Python GBrain 契约测试 3 项通过。现有 GBrain 0.60.411.0 的本地 CLI 只读真实调用确认了 recall 的 window、return_window=1、budget_tokens=8192 返回结构，以及 get_page Markdown 原生 cursor 相邻窗口字节连续性。82,800 字符合成查询成功返回事实与文档；此结果只证明接口接收及返回，尚不证明旧运行二进制执行完整的多向量语义路径。现有 Bot 与量化 API 进程没有 GBrain MCP 凭据配置；不擅自启用写权限或替换 GBrain 二进制。真实 MCP 授权调用、长文档写入及索引就绪验收仍待配置与版本对齐。

### 2026-12-04 · 新版正式连接与智能体入口

GBrain 0.60.802.0 已运行。共享记忆与量化记忆分别使用原生 source-scoped memory-writer 客户端，均仅有 read/write、default 来源，无 admin/delegate。支持 `GBRAIN_CREDENTIAL_FILE` 指向原生凭据文件，由 systemd LoadCredential 注入；URL/授权范围单独配置，不复制密钥到模型工具环境。新 grant 默认只列出 memory verbs，Bot 通过 request_tools 的描述模式补充自身所需页面操作，未改变原生授权范围。

所有开启记忆的直属 owner 会话可以使用 `gbrain_memory` 的 search/read/remember/document/document_receipt；量化 Bot 对通用共享库只读，账户私有写入仍由 quant_memory 及记忆投递 worker 管理。按现有账户/Agent 开关执行，不默认打开任意账户或实盘交易。个人部署可以显式设置 `QUANT_MEMORY_WRITE_DATABASE_URL=@primary` 复用现有 PostgreSQL 连接，不新增数据库或保存第二份数据库凭据。

真实 GBrain MCP 测试：14,332 Token（81,943 字节）合成长文档原样提交，32/32 分块均已向量化，原生 3 个分页覆盖完整 Markdown（82,052 字节，包含 GBrain 生成的文档元数据），全部 312 段原始内容存在，检索命中后按测试页 revision 原生精确 purge，确认不可见。远程返回仍遵循 GBrain 的信任标签和可见范围；部分历史事实未嵌入时须报告降级。账户私有报告自动文档索引与撤销仍需完成原生访问范围设计，不把私有内容写入共享页面以绕过限制。

### 原生记忆 worker 运行

个人部署显式 `@primary` 连接仅在记忆写入引擎上设置 PostgreSQL 读写事务；既有主查询连接仍保持默认只读。修正复盘恢复 SQL 字面量中的 SQLAlchemy 绑定参数误识别。原生 memory_worker 通过 systemd 与已有数据库、Redis、GBrain 连接运行；未启动交易、市场、新闻等其他 worker。保留已有账户级 memory_enabled 和 Agent 权限，不自动更改交易开关。正式发布后生产 HTTP 共享记忆能力发现及检索已通过；原私有证据文档索引及实际模型逐一回归尚未完成。
