# CONFIG_DRIVEN 交易兼容性

## Alpha-X 当前调用

| 路径 | 既有入口与状态 |
| --- | --- |
| 自动交易 | `services/startup.py` 启动 `trading_strategy` 并订阅价格更新。`trading_strategy.py` 依据 `accounts.engine_type` 筛选经典账户，使用 `account_strategy_configs` 的定时及触发配置。`trading_commands.py` 和 `services/agents/execution_guard.py` 在执行前核对引擎类型。 |
| 程序交易 | `services/startup.py` 把行情事件交给 `program_execution_service`。`program_execution_service.py` 在程序交易执行前调用 `require_classic`。`api/arena_routes.py` 根据 `program_execution_logs` 的主单、止盈、止损及触发订单号关联历史归因。 |
| 本地订单 | `api/order_routes.py` 提供创建、执行、取消、查询与批量处理。`services/order_matching.py` 在挂单、撤单和撮合入口核对经典账户。`services/order_scheduler.py` 提供主动启动的轮询器，扫描源码未找到调度启动函数的外部调用。 |
| Hyperliquid 手动下单 | `api/hyperliquid_routes.py` 的 `POST /api/hyperliquid/accounts/{account_id}/orders/manual` 校验钱包杠杆上限，转入 `place_order_with_tpsl`。`hyperliquid_trading_client.py` 通过 `_validate_environment` 核对账户、经典引擎及钱包环境。 |
| Binance 下单及平仓 | `api/binance_routes.py` 的下单与平仓入口调用 `authorize_execution`。签名写请求再次经过 `binance_trading_client.py` 的经典授权。 `engine_router.py` 在存在其他账户有效资本保留时，重新解析交易所身份并拒绝重复资本写入。 |
| 持仓、资金与交易历史 | 读取 `positions`、`orders`、`trades`、`account_asset_snapshots`、交易所钱包、交易所快照、`ai_decision_logs` 和 `program_execution_logs`。Hyperliquid 权益和成交的原始读取使用独立快照库，Binance 权益使用主库。 |

## 融合边界

OpenMausBot 按原账户 ID 和 `engine_type` 显示账户、经典配置、历史订单和成交。原始策略、程序与成交记录继续使用现有表结构。交易归因页面当前关联 AI 决策、交易计划及复盘。经典程序订单与成交的逐笔归因仍依赖 Alpha-X 的原有链路。

Alpha-X 继续承载上述经典执行入口。OpenMausBot 当前部署源码只配置已移植的服务，经典执行器仍由原部署持有。后续执行链切换需要完整复用经典引擎校验、账户归属、交易所资本身份隔离、现有订单状态与保护单语义，同一账户只由一个写入方负责。
