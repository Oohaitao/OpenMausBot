> **历史参考**　这里保留旧集成关系。个人助手只有 OpenMausBot 一个运行宿主，旧项目不参与新任务编排。 当前开发以[统一重构开发文档](../AI_NATIVE_PERSONAL_INVESTMENT_AND_LIFE.md)为准。

# X-Brain 应用目录集成

共享目录提供 `GET /api/integrations/xbrain/applications` 和 `GET /api/integrations/xbrain/applications/framing?id=...&origin=...`。两者使用相同的只读专用 Bearer。配置 `OMB_XBRAIN_CATALOG_GRANT_FILE` 指向仅服务可读的 JSON 文件，字段为 `token`、`sessionId` 和 `botIds`。从现有会话中选择可读取这些 Bot 的客户端会话。目录同时约束于该会话当前的可见性、有效期和 Bot allowlist。

目录只返回发布与 Local App 元数据，包括保留版本和 pinned revision。嵌入检查按已授权的应用 ID 找来源地址，父 Origin 来自明确配置的 `OMB_XBRAIN_APP_ORIGINS`。线上发布的删除、变更和完整 Local App 管理沿用原有入口。

配置 `OMB_XBRAIN_WEB_ORIGIN` 为 OpenMausBot 网页 Origin，并将受信任的 X-Brain 与 Alpha-X 网页 Origin 加入 `OMB_XBRAIN_APP_ORIGINS`。原生嵌入页面为 `/local-app/embed?id=...&rev=...&parentOrigin=...`，CSP 只允许当前请求选中的受信任父页面。父页面只接收原生状态通知。OpenMausBot 使用其会话和原有文档端点加载指定版本，App Frame 的文件边界及页面声明继续生效。嵌入支持已授权数据查询和状态读取。发送消息、写状态及连接器调用可使用原始应用页面。

当浏览器阻断嵌入会话或版本不再保留时，使用 `/local-app?id=...&rev=...` 在 OpenMausBot 打开。发布静态应用时使用 [发布 Skill](../../skills/xbrain-app-publish/SKILL.md) 的独立目录、manifest 和上传客户端。

配置模板：[原生服务环境](examples/xbrain-applications.env.example)、[只读目录授权](examples/xbrain-app-catalog.json.example)。目录授权与发布令牌分开，实际文件留在服务外部私有目录。目录 grant 绑定已有有效客户端会话，失效后需按原授权方式更新，不会自动提权。发布工具只在 Bot 的执行环境已按授权挂载发布凭据时可用；不要将令牌写入应用前端、对话或 manifest。

静态发布需要明确 `visibility: "public"`。发布回执包括服务端实际入口校验与客户端公开入口回读。失败保留现有版本；回读不确认时不得宣称已回退。完整浏览器运行和业务结果不由入口校验代替。

## Bot 应用卡片直接集成

设置 `OMB_XBRAIN_BIND_TOKEN_FILE`（独立于只读目录及静态发布凭据）与既有 `XBRAIN_APP_PUBLISH_URL`。仅 Bot owner/admin 会话可调用绑定代理，X-Brain 重新读取已授权来源目录并管理该应用的全局目标绑定。应用卡片显示两个目标的实际绑定状态、集成、解除和目标入口。不会给引用应用授予 SDK 写权限，项目绑定保留原管理流程。目录 grant 可选择 `"includeSamples": true` 以显式允许内置样例，默认不纳入。私有 Local App 继续使用原登录会话。

## 系统应用（X-Brain / Alpha-X → Bot）

在既有 Bot 环境配置 `OMB_XBRAIN_SYSTEM_ORIGIN` 和 `OMB_ALPHA_X_SYSTEM_ORIGIN`，使用 HTTPS Origin（包含实际端口，不含路径）。Bot 的已发布应用页面在本地应用上方显示两个系统卡片。点击后在完整 ToolPage 内通过 iframe 打开各自原始站点，支持返回应用列表、刷新和可选浏览器打开。系统自身的登录、Cookie、菜单、数据和权限仍独立，Bot 不注入凭据，不代理业务请求。现有反向绑定 API 与 X-Brain 应用管理功能保持兼容，Bot 本地/发布卡片不再展示反向绑定操作。若目标站点未来新增 frame-ancestors/CSP 限制，应允许配置的 Bot Origin，而非取消所有嵌入安全策略。
