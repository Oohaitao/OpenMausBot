# OpenMausBot Telegram 原生接入与 Web 双向实时同步开发计划

版本：V1.0
状态：待开发与真实业务联调
源码基线：0618bc5f74b33833c43a416e102d5412d1a0d68d
部署目标：home-intel，/agent/OpenMausBot，既有 OpenMausBot 服务。

## 1. 目标与范围

Telegram 是 OpenMausBot 的另一个原生交互终端，不是独立的 Agent 系统。用户可在 Telegram 私聊或群组向指定 Agent 下达任务，在 Web 查看同一会话、接续交流、查看进度与附件，反向也可实时同步。关闭任意客户端不影响服务器任务运行。

本次集中完成 Bot Token 配置、连接管理、私聊与群组话题绑定、双向消息、流式回复、图片文件、任务进度、通知、多 Agent 协作、断线恢复和正式部署。遵循 [AGENTS.md](../AGENTS.md) 与 [核心架构整改清单](CORE_ARCHITECTURE_REMEDIATION_PLAN.md)，不引入第二套模型路由、对话库、记忆系统、任务调度器、权限系统或 CLI。

当前基线没有 Telegram 原生通道或 Token 配置。Slack 有相似设计，但其现有接收与报告路由只面向 Cloud，不能直接在家庭服务器当作可用的 Telegram 接口。以下均为待实施方案，不是现存功能。

## 2. 架构与现有能力复用

```mermaid
flowchart TD
    TG["Telegram 私聊 / 群组 / Topics"] <-->|Bot API| A["Telegram 通道适配器"]
    WEB["Web / 官方客户端"] <-->|现有 API / WebSocket| M["统一消息与会话"]
    A <-->|入站消息 / 已提交消息与执行事件| M
    M --> R["现有 Agent 推理、队列与协调器"]
    R --> M
    R <-->|按需调用| K["现有 Tool / MCP / Skill / CLI / GBrain"]
    A <--> S["通道绑定、消息映射与投递状态"]
```

| 现有入口 | 复用方式 |
|---|---|
| server/index.ts: acceptDirectSend | Telegram 人员消息经既有身份、会话权限、队列、发送幂等与模型选择路径进入 |
| server/routes/bot-messages.ts | 对照普通发送、重试、停止及附件契约，不重建执行入口 |
| server/routes/channels.ts | 群聊与话题映射到现有房间/线程，复用群聊消息入口与成员路由 |
| server/store.ts、server/message-db.ts、store.onChange | 统一历史，读取已提交消息、真实执行状态和附件引用 |
| server/index.ts: broadcast | 复用 Web 既有消息推送，不为 Telegram 增加第二套 WebSocket |
| server/host/team-slack-host.ts、server/team-slack.ts | 参考身份、请求关联、运行阶段、投递重试与回执；复用无 Cloud 依赖的共用逻辑，保留 Slack 原有行为 |
| server/coordinator.ts、server/runtime-coordinator.ts | 群组中的 Agent 委派、依赖、结果回传及取消保持内部执行 |
| server/attachments.ts、server/host/handoff-files.ts | 同一附件存储、读取权限与任务交付 |
| server/notify.ts、server/routines.ts | 已授权业务事件与定时任务通知 |
| server/routes/config.ts、src/components/settings/pages/AppPages.tsx | 复用现有配置保存与设置 → 应用页面，增加 Telegram 配置区 |
| src/components/ChatView.tsx、现有 thread-link | 显示通道来源、绑定状态、同步失败和原会话链接 |

拟将 Telegram 专属网络调用、更新解析、同步映射及投递管理收敛为一个通道模块（建议 server/host/telegram-channel.ts，必要时独立协议文件与配置路由）。在现有服务中启动，不新增 Docker、数据库、消息队列或外部公网回调服务。先检查现有存储与事件契约；文件名可按实现调整，不强制拆分。

## 3. Telegram 配置与身份绑定

在现有「设置 → 应用 → Telegram」增加一个配置区，Web 端可直接完成全部配置，不增加独立设置菜单。

| 配置项 | 行为 |
|---|---|
| Bot Token | 支持输入 BotFather 签发的 Token、保存、替换、断开；调用 getMe 验证并展示用户名与 Bot ID；只返回是否已配置，不回显密钥 |
| 启用与连接 | 默认禁用，启用后由 Home 后端运行；展示连接状态、最后成功接收/投递及实际错误 |
| 所有者 Telegram 用户 ID | 通过现有登录的配置界面显式绑定数值 user_id；不以昵称或 username 作为身份依据 |
| Bot 与 Agent | 支持一个入口 Bot 路由多个 Agent，也支持多个真实 Telegram Bot 分别绑定 Agent；每个 Token 只启动一个接收循环 |
| 私聊/群组 | 从实际收到的已授权消息识别 chat_id、群名与话题，不要求用户手工查 ID；可配置已有目标或新建绑定 |
| Web 会话 | 选择已有 botId/threadId 或 roomId/threadId；未绑定时按显式路由建立新会话，之后保持同一会话 |
| 通知目标 | 默认仅同步已绑定会话，主动定时通知选择具体已绑定目标；不将全站私有消息自动广播到群组 |

已有 Web 所有者会话是建立 Telegram 身份绑定的授权来源；初始绑定可复用现有配对机制或由已登录所有者显式确认已收到的 Telegram 身份。不把群组成员自动视为管理员，不把外部任意消息升级为本地 root/owner。其他用户只有显式绑定且具备既有会话权限才可执行请求。绑定群组只允许同步已明确选定的可共享会话；私聊资料、API Key、内部协议和凭据卡片不进入群组。沿用原交易账户、风控及执行权限，不新增实盘能力或自动授权。

## 4. 路由与多 Agent 群组协作

- 私聊：Bot 默认 Agent 对应其绑定线程；再次发消息继续该线程，Web 打开原线程。
- 群组话题：按 Bot ID、chat_id、message_thread_id 区分目标；映射到现有 Agent 线程或房间线程。普通群组按 chat_id 路由。群组话题是展示与交互边界，不是新的记忆层。
- 公共协作话题：绑定现有 OpenMausBot 房间。通过 @ 已注册 Agent、明确命令或回复 Agent 消息选中成员；不存在的目标提示可用成员，不唤醒所有 Agent。没有显式目标时遵循房间现有默认响应规则。
- 每个 Agent 可绑定独立 Telegram Bot，在群组显示自己的用户名；只绑定一个入口 Bot 时按 Agent 名称标注回复，不假冒其他真实账号。
- 大总管向研究、分析、新闻等成员委派仍用 coordinate_bots 与原协调器。Telegram 展示实际节点状态和结果，不把 Bot 输出重新送回推理入口。即使启用了平台 Bot-to-Bot Communication Mode，也不依赖外部机器人彼此读消息来完成内部协作。
- 每条人类输入仅启动一次对应的 Web/Agent 任务。多个 Bot 同时看到同一群消息时，按明确目标和通道映射选定唯一入口；显式要求多个 Agent 分工时由协调器派发，不由各接收器重复触发。
- 提供既有线程选择、新会话和停止操作的 Telegram 命令（如 /new、/stop、/status）；只作用于对应绑定和有权操作的原任务。切换模型、复杂审批及凭据录入继续使用 Web 原入口，不新增一套权限体系。

## 5. Web ↔ Telegram 同步契约

| 事件 | Telegram → Web | Web → Telegram |
|---|---|---|
| 人员文本 | 保留实际发送人、来源、回复关联，经原消息入口入库并立即 Web 推送 | 已绑定会话中的 Web 人员消息由 Bot 转发，标记真实 Web 来源和显示名，不冒充用户账号 |
| Agent 回复 | 同一轮回复在 Web 正常显示 | 同一条回复按目标话题投递；非 Telegram 发起的 Web 任务也同步 |
| 流式内容 | Web 使用原实时事件 | 使用节流更新草稿消息或平台支持的等价草稿接口，最终文本以已提交回复为准 |
| 图片、文件、语音 | 下载后进入现有附件管理，并随原消息输入 | 发送已有且该绑定可访问的附件；生成文件从原记录交付 |
| 排队、运行、等待、失败、停止 | 对应原任务状态，Web 不创建第二次执行 | 推送有限、可读的状态更新；不发送思维链、内部提示词、全量工具日志 |
| 多 Agent 交付 | 原协调器事件实时反映 | 显示成员、阶段、成果和失败原因，按原协作房间归集 |
| 定时任务 | 不新建 Telegram 调度器 | 仅将既有任务的真实结果投递至已选择目标 |
| 编辑、删除及重新生成 | 仅对可映射且有权的原消息走现有修改接口；编辑未完成任务不默默重跑 | 尽力编辑/删除 Bot 自身镜像消息；超出平台权限或时限明确展示不同步状态 |

普通聊天不需要额外推理，也不需要重新加载能力才能同步。消息同步不消耗模型 Token。消息使用现有消息 ID/版本作为唯一业务事实；不保存第二份全文历史。Web 重新加载后仍能看到 Telegram 输入及原 Agent 回复。失败投递可在 Web 重试发送，但不重复执行原 Agent 任务。

## 6. 消息映射、可靠性及网络方案

**接入方式：** 默认采用 Telegram Bot API getUpdates 长轮询，适合当前家庭服务器，不需要新增公网 webhook 或暴露管理接口。保存每个 Bot 的已处理 update_id；不得同时启用 webhook 和轮询。发现现有 webhook 或其他消费者占用时提示真实冲突，不擅自删除外部应用配置。恢复使用原有连接机制，遵守 Telegram 返回的 retry_after 与连接退避。

**最小持久化：** 沿用现有配置、消息数据库或已有持久化方式，仅保存通道配置与映射、处理游标及投递状态。实际字段随已有契约调整：

| 记录 | 关键关联 |
|---|---|
| Bot 配置 | telegramBotId、受保护 Token、默认 agentId、enabled |
| 身份绑定 | telegramUserId → 既有人员/所有者身份 |
| 会话绑定 | telegramBotId、chatId、topicId → botId/roomId + threadId |
| 入站去重 | Bot ID + updateId；群组同时由多个 Bot 看到时按 chatId + messageId + 选中任务去重；使用既有 sendId |
| 出站映射 | 原 threadId + messageId + 版本/分段 + 目标 → Telegram messageId、状态 |
| 投递恢复 | 已提交、待发送、已送达、失败、结果未知；记录必要原因与下一次可发送时间 |

入站只在已可靠记录或由既有 sendId 可重放后推进游标。重启恢复待处理事件，不重启已完成任务。出站只消费已授权的原消息与执行事件；Telegram 来源消息不回发到同一目标形成镜像循环。忽略非授权 Bot/系统来源触发，不使用消息文本比较作为幂等依据。流式 delta 使用已有消息/turn 标识合并，终态只发送一份完整结果。

Bot API 的 sendMessage 没有可由客户端指定的通用幂等键，网络超时后不能承诺绝对 exactly-once。明确被拒绝的请求可依规则重发；结果未知不盲目重发，记录待核实状态。对于 Telegram 不保证补发的历史删除事件、超出消息编辑/删除窗口、已过期更新、用户封锁 Bot 等平台边界，不虚构同步成功。删除 Web 主任务时复用现有级联删除，解绑相关映射并停止后续投递；不承诺删除所有 Telegram 历史。避免重复构建补偿框架。

Telegram 文本上限按官方接口分段，保留 Markdown 或安全降级纯文本；媒体沿原附件接口处理并服从平台当前大小限制；按群组/Chat 的实际速率限制节流，不启用付费广播。入站只访问 Telegram 官方文件接口，不把任意聊天链接当作可信附件下载指令。Token 不出现在日志、导出、前端响应或 URL 链接中。

## 7. 集中开发清单

所有任务在本文件维护状态和证据，统一集中开发并联调，不按编号拆成反复等待用户确认的小批次。后端与前端契约共同维护。P0 为本次核心交付；P1 仍属本次功能范围，受真实 Telegram 能力和业务证据约束。

| 编号 | 任务 | 交付标准 | 优先级 | 状态 |
|---|---|---|---|---|
| TG01 | 配置与 Token 管理 | 设置页面保存、验证、替换、断开；无密钥回显 | P0 | TODO |
| TG02 | Bot 连接运行时 | 长轮询、实际状态、单消费者、自动恢复 | P0 | TODO |
| TG03 | 身份与授权绑定 | 复用现有所有者/成员权限，未经绑定的人不能调用 Agent | P0 | TODO |
| TG04 | Agent/房间/话题路由 | 私聊、群组、话题、@指定 Agent、原线程接续 | P0 | TODO |
| TG05 | Telegram 入站同步 | 真实消息经现有入口入库并 Web 推送，只执行一次 | P0 | TODO |
| TG06 | Web 出站同步 | 已绑定 Web 用户消息与 Agent 回复主动同步，不需 Telegram 先发消息 | P0 | TODO |
| TG07 | 流式回复与状态 | 节流实时更新、终态一致、失败停止可见 | P0 | TODO |
| TG08 | 双向附件 | 图片、普通文件、语音及生成成果走既有附件管理 | P0 | TODO |
| TG09 | 多 Agent 协作 | 单入口及多 Bot 绑定，复用房间、协调器、真实成果回传 | P0 | TODO |
| TG10 | 定时通知 | 现有计划与业务事件推送到已选目标 | P0 | TODO |
| TG11 | 幂等、断线及恢复 | 更新去重、持久游标、投递回执、重启恢复、平台限流 | P0 | TODO |
| TG12 | 会话管理 | 新建/接续/停止、原 Web 链接、解绑、级联删除后的清理 | P0 | TODO |
| TG13 | 编辑与历史边界 | 已映射消息编辑、重新生成、删除策略及不可同步状态 | P1 | TODO |
| TG14 | 真实双端联合验收 | 完成 TV01–TV12，提交源码、正式部署、记录证据 | P0 | TODO |

合计 14 项（13 P0、1 P1）。不改变原 58 项核心架构整改编号及统计。

## 8. 真实业务验收

| 编号 | 场景 | 可验收结果 |
|---|---|---|
| TV01 | BotFather Token 配置 | Web 保存后 getMe 返回实际 Bot 用户名，私聊 /start 建立已授权绑定 |
| TV02 | Telegram → Web | Telegram 发 hi，Web 实时出现同一条用户消息与 Agent 自然回复，只有一个模型任务 |
| TV03 | Web → Telegram | Web 在同一线程主动发送问题，Telegram 收到标注 Web 来源的消息和回复 |
| TV04 | 跨端接续 | 两端交替追问同一上下文，刷新/重启后 threadId 不变、无重复历史 |
| TV05 | 群组 Topics | 两个话题映射不同 Agent，@和回复正确路由，未指定 Agent 不被唤醒 |
| TV06 | 多 Agent 任务 | 大总管委派新闻与研究等只读任务，Web/Telegram 均看到真实结果，同一协调节点只执行一次 |
| TV07 | 图片与文件 | 双端各发送真实图片、文档及可读生成附件，对照内容和原引用 |
| TV08 | 流式和失败状态 | 实际模型生成过程中近实时同步，最终消息一致；真实上游失败不触发重复任务或伪造回复 |
| TV09 | 断网与重启 | 断线期间可恢复的事件和待投递结果恢复；相同 update 重送不再次执行，解绑后无新投递 |
| TV10 | 定时通知及停止 | 已授权只读业务计划结果发送到正确话题；停止原任务后两端状态一致 |
| TV11 | 身份和权限 | 非绑定用户不能下达任务；私聊不串入群组；没有新交易权限、没有发出真实订单 |
| TV12 | 正式部署 | 最新业务源码与前后端产物一致，Home 服务重启后实际 Telegram ↔ Web 通路可用 |

同步性能以事件已提交至另一端可见的耗时、首字到达、最终文本、模型任务数量、重复消息数、失败与恢复记录衡量。目标正常网络下 Web 推送近实时，Telegram 在平台节流允许范围内尽快到达；不保证公网端到端固定秒数。分别记录模型自身耗时与通道投递耗时，不把消息同步延迟算成模型思考。普通 hi 不增加新的模型调用、记忆检索或 CLI 执行。

验收使用用户明确授权的真实 Bot、私聊/群组和可丢弃的验收线程，不往正常历史塞测试指令，不执行实盘交易。没有 Token 或真实 Telegram 身份时，完成代码、必要隔离验证与部署范围内的工作，但真实 Telegram 验收保持未完成。不能用模拟 getUpdates、HTTP 200 或单元测试冒充真实双向通路。

## 9. 部署及维护

在 home-intel 同步最新 origin/main，读取 AGENTS.md、DESIGN.md 与本计划。先查现有消息与配置入口，集中完成前后端、必要回归和真实业务联调。沿现有 pnpm build:server 与 Web 构建流程部署；修改前备份既有产物和相关配置，只恢复对应改动，不覆盖新增会话。启用通道需有效绑定与 Token；用户未配置时主服务照常运行。将源码、状态与真实验收证据提交 main。不要新增独立 Telegram 服务部署体系、审批流程或重复台账。

默认实施选择：家庭服务器长轮询、统一会话映射、单入口 Bot 支持多 Agent 路由并兼容多 Bot 身份、现有设置 → 应用入口。上述为实现建议；不要求用户为每个内部工程决策重复确认。

## 10. 参考

- [当前 Slack 通道设计](team-slack.md)：复用其请求关联、身份、队列与回执思路，注意 Cloud 限制。
- [Telegram Bot API](https://core.telegram.org/bots/api)：更新、消息、话题、文件、编辑及错误协议。
- [Telegram Bots FAQ](https://core.telegram.org/bots/faq)：限流、媒体与接收限制。
- [Telegram Bot Features](https://core.telegram.org/bots/features/)：群组隐私、Bot-to-Bot Communication Mode 与循环防护。当前平台允许特定 Bot-to-Bot 通信，但本项目不以它作为内部 Agent 编排依赖。
- [核心架构整改清单 V1.2](CORE_ARCHITECTURE_REMEDIATION_PLAN.md)：保持按需能力加载、统一执行与自然对话原则。
