"""Historical signal and scheduled event loop."""
from __future__ import annotations
from typing import Any, Dict, List, Optional
from .models import BacktestConfig, BacktestResult, BacktestTradeRecord, TriggerEvent, TriggerExecutionResult
from .virtual_account import VirtualAccount
from .execution_simulator import ExecutionSimulator
from services.research_budget import check_budget


class ProgramBacktestEngine:
    def events(
        self,
        config: BacktestConfig,
        signal_triggers: List[TriggerEvent],
        account: VirtualAccount,
        simulator: ExecutionSimulator,
        data_provider,
        executor,
    ):
        """Inner generator body for run_event_loop_generator."""
        all_trades: List[BacktestTradeRecord] = []

        # Scheduled trigger state - now uses seconds directly
        scheduled_interval_ms = None
        if config.scheduled_interval_sec:
            scheduled_interval_ms = config.scheduled_interval_sec * 1000

        last_trigger_time = config.start_time_ms

        def check_tp_sl_between_triggers(
            last_time_ms: int,
            current_time_ms: int,
        ) -> List[BacktestTradeRecord]:
            """Check TP/SL using 1m kline high/low for maximum accuracy."""
            all_tp_sl_trades = []

            # Get 1m klines between triggers for each symbol with positions
            for symbol in config.symbols:
                pos = account.get_position(symbol)
                if not pos:
                    continue

                # Use 1m klines for precise TP/SL detection
                klines = data_provider.get_klines_between(
                    symbol, last_time_ms, current_time_ms, "1m"
                )

                if klines:
                    trades = simulator.check_tp_sl_with_klines(
                        account, klines, symbol, data_provider
                    )
                    all_tp_sl_trades.extend(trades)

            # Sort by exit timestamp
            all_tp_sl_trades.sort(key=lambda t: t.exit_timestamp or 0)
            return all_tp_sl_trades

        def execute_single_trigger(
            trigger: TriggerEvent,
            prev_trigger_time: int,
        ) -> TriggerExecutionResult:
            """Execute a single trigger and return result."""
            check_budget()
            equity_before = account.equity

            # Set current time and clear query log
            data_provider.set_current_time(trigger.timestamp)
            data_provider.clear_query_log()

            # Get current prices
            prices = data_provider.get_current_prices(config.symbols)
            if not prices:
                raise ValueError('CLASSIC_PRICE_UNAVAILABLE')

            # Check TP/SL using kline high/low between triggers (more accurate)
            tp_sl_trades = check_tp_sl_between_triggers(prev_trigger_time, trigger.timestamp)

            # Update equity after TP/SL and record it
            account.update_equity(prices)
            equity_after_tp_sl = account.equity

            # Determine trigger symbol
            trigger_symbol = trigger.symbol if trigger.symbol else config.symbols[0]

            # Snapshot account state BEFORE strategy execution (for logging)
            balance_before = account.balance
            positions_before = {
                k: {
                    "side": v.side,
                    "size": v.size,
                    "entry_price": v.entry_price,
                    "opened_at": v.entry_timestamp,
                }
                for k, v in account.positions.items()
            }
            used_margin_before = account.get_used_margin()
            margin_usage_percent_before = account.get_margin_usage_percent()

            # Build MarketData for strategy (pass all_trades for recent_trades)
            market_data = self._build_market_data(
                account, data_provider, trigger, trigger_symbol, all_trades
            )

            # Execute strategy
            result = executor.execute(config.code, market_data, {})

            trade = None
            if result.success and result.decision:
                decision = result.decision
                symbol = decision.symbol or trigger_symbol
                current_price = prices.get(symbol, 0)

                if current_price > 0 and decision.operation != "hold":
                    signal_names = [
                        s.get("signal_name", "") for s in (trigger.triggered_signals or [])
                    ]
                    trade = simulator.execute_decision(
                        decision=decision,
                        account=account,
                        current_price=current_price,
                        timestamp=trigger.timestamp,
                        trigger_type=trigger.trigger_type,
                        pool_name=trigger.pool_name,
                        triggered_signals=signal_names,
                    )
                    if trade:
                        all_trades.append(trade)

            # Track TP/SL trades
            for tp_sl_trade in tp_sl_trades:
                all_trades.append(tp_sl_trade)

            # Update equity
            account.update_equity(prices)

            return TriggerExecutionResult(
                trigger=trigger,
                trigger_symbol=trigger_symbol,
                prices=prices,
                executor_result=result,
                trade=trade,
                tp_sl_trades=tp_sl_trades,
                equity_before=equity_before,
                equity_after=account.equity,
                equity_after_tp_sl=equity_after_tp_sl,
                unrealized_pnl=account.unrealized_pnl_total,
                balance_before=balance_before,
                positions_before=positions_before,
                used_margin_before=used_margin_before,
                margin_usage_percent_before=margin_usage_percent_before,
                data_queries=data_provider.get_query_log(),
            )

        # Process signal triggers with dynamic scheduled triggers
        for signal_trigger in signal_triggers:
            # Before processing this signal, fire any pending scheduled triggers
            if scheduled_interval_ms:
                next_scheduled_time = last_trigger_time + scheduled_interval_ms
                while next_scheduled_time < signal_trigger.timestamp:
                    scheduled_trigger = TriggerEvent(
                        timestamp=next_scheduled_time,
                        trigger_type="scheduled",
                        symbol="",
                    )
                    exec_result = execute_single_trigger(scheduled_trigger, last_trigger_time)
                    last_trigger_time = scheduled_trigger.timestamp
                    yield exec_result
                    next_scheduled_time = last_trigger_time + scheduled_interval_ms

            # Process signal trigger (resets scheduled timer)
            exec_result = execute_single_trigger(signal_trigger, last_trigger_time)
            last_trigger_time = signal_trigger.timestamp
            yield exec_result

        # After all signal triggers, continue with remaining scheduled triggers
        if scheduled_interval_ms:
            next_scheduled_time = last_trigger_time + scheduled_interval_ms
            while next_scheduled_time <= config.end_time_ms:
                scheduled_trigger = TriggerEvent(
                    timestamp=next_scheduled_time,
                    trigger_type="scheduled",
                    symbol="",
                )
                exec_result = execute_single_trigger(scheduled_trigger, last_trigger_time)
                last_trigger_time = scheduled_trigger.timestamp
                yield exec_result
                next_scheduled_time = last_trigger_time + scheduled_interval_ms

    def _build_market_data(
        self,
        account: VirtualAccount,
        data_provider,
        trigger: TriggerEvent,
        trigger_symbol: str,
        recent_trades: List[BacktestTradeRecord] = None,
    ) -> Any:
        """Build MarketData object for strategy execution."""
        from .program_models import MarketData, Position, Trade
        from datetime import datetime, timezone

        # Convert virtual positions to Position objects
        positions = {}
        current_time_ms = trigger.timestamp  # Use trigger timestamp as current time in backtest
        for symbol, vpos in account.positions.items():
            # Calculate position timing information
            opened_at = vpos.entry_timestamp if vpos.entry_timestamp else None
            opened_at_str = None
            holding_duration_seconds = None
            holding_duration_str = None

            if opened_at and opened_at > 0:
                # Format opened_at as UTC string
                utc_dt = datetime.fromtimestamp(opened_at / 1000, tz=timezone.utc)
                opened_at_str = utc_dt.strftime('%Y-%m-%d %H:%M:%S UTC')

                # Calculate holding duration
                holding_duration_seconds = (current_time_ms - opened_at) / 1000
                hours = int(holding_duration_seconds // 3600)
                minutes = int((holding_duration_seconds % 3600) // 60)
                if hours > 0:
                    holding_duration_str = f"{hours}h {minutes}m"
                else:
                    holding_duration_str = f"{minutes}m"

            positions[symbol] = Position(
                symbol=symbol,
                side=vpos.side,
                size=vpos.size,
                entry_price=vpos.entry_price,
                unrealized_pnl=vpos.unrealized_pnl,
                leverage=vpos.leverage,
                liquidation_price=0,
                opened_at=opened_at,
                opened_at_str=opened_at_str,
                holding_duration_seconds=holding_duration_seconds,
                holding_duration_str=holding_duration_str,
            )

        # Convert recent trades to Trade objects (last 20 closed trades)
        trade_objects = []
        if recent_trades:
            closed_trades = [t for t in recent_trades if t.exit_price is not None][-20:]
            for t in closed_trades:
                trade_objects.append(Trade(
                    symbol=t.symbol,
                    side=t.side.capitalize(),  # "long" -> "Long"
                    size=t.size,
                    price=t.entry_price,
                    timestamp=t.timestamp,
                    pnl=t.pnl,
                ))

        # Build triggered signals info - pass through ALL fields from backtest service
        # Strategy code needs: metric, current_value, direction, ratio, threshold, etc.
        triggered_signals = []
        if trigger.triggered_signals:
            for sig in trigger.triggered_signals:
                # Pass through all signal data as-is
                signal_data = dict(sig)  # Copy all fields
                # Ensure current_value is set (backtest service uses 'value')
                if "current_value" not in signal_data and "value" in signal_data:
                    signal_data["current_value"] = signal_data["value"]
                triggered_signals.append(signal_data)

        # Build trigger_market_regime from trigger.market_regime
        trigger_market_regime = None
        if trigger.market_regime:
            from .program_models import RegimeInfo
            mr = trigger.market_regime
            trigger_market_regime = RegimeInfo(
                regime=mr.get("regime", "noise"),
                conf=mr.get("conf", 0.0),
                direction=mr.get("direction", "neutral"),
                reason=mr.get("reason", ""),
                indicators=mr.get("indicators", {}),
            )

        return MarketData(
            available_balance=account.balance,
            total_equity=account.equity,
            used_margin=account.get_used_margin(),
            margin_usage_percent=account.get_margin_usage_percent(),
            maintenance_margin=account.get_maintenance_margin(),
            trigger_symbol=trigger_symbol,
            trigger_type=trigger.trigger_type,
            positions=positions,
            recent_trades=trade_objects,
            # Trigger context (detailed)
            signal_pool_name=trigger.pool_name or "",
            pool_logic=trigger.pool_logic or "OR",
            triggered_signals=triggered_signals,
            trigger_market_regime=trigger_market_regime,
            _data_provider=data_provider,
        )

    def _calculate_result(
        self,
        trades: List[BacktestTradeRecord],
        equity_curve: List[Dict[str, Any]],
        triggers: List[TriggerEvent],
        account: VirtualAccount,
        config: BacktestConfig,
    ) -> BacktestResult:
        """Calculate backtest statistics."""
        # Filter closed trades (with exit_price)
        closed_trades = [t for t in trades if t.exit_price is not None]

        # Basic counts
        total_trades = len(closed_trades)
        winning_trades = [t for t in closed_trades if t.pnl > 0]
        losing_trades = [t for t in closed_trades if t.pnl <= 0]

        # PnL calculations
        total_pnl = sum(t.pnl for t in closed_trades)
        total_pnl_percent = (total_pnl / config.initial_balance * 100) if config.initial_balance > 0 else 0

        # Win rate
        win_rate = (len(winning_trades) / total_trades * 100) if total_trades > 0 else 0

        # Profit factor
        total_profit = sum(t.pnl for t in winning_trades)
        total_loss = abs(sum(t.pnl for t in losing_trades))
        # When total_loss is 0, profit_factor is undefined (use None to avoid JSON Infinity issue)
        profit_factor = (total_profit / total_loss) if total_loss > 0 else None

        # Average win/loss
        avg_win = (total_profit / len(winning_trades)) if winning_trades else 0
        avg_loss = (total_loss / len(losing_trades)) if losing_trades else 0

        # Largest win/loss
        largest_win = max((t.pnl for t in winning_trades), default=0)
        largest_loss = min((t.pnl for t in losing_trades), default=0)

        # Trigger counts
        signal_triggers = sum(1 for t in triggers if t.trigger_type == "signal")
        scheduled_triggers = sum(1 for t in triggers if t.trigger_type == "scheduled")

        # Sharpe ratio (simplified - annualized)
        sharpe_ratio = 0.0
        if equity_curve and len(equity_curve) > 1:
            returns = []
            for i in range(1, len(equity_curve)):
                prev_eq = equity_curve[i-1]["equity"]
                curr_eq = equity_curve[i]["equity"]
                if prev_eq > 0:
                    returns.append((curr_eq - prev_eq) / prev_eq)

            if returns:
                import statistics
                mean_return = statistics.mean(returns)
                std_return = statistics.stdev(returns) if len(returns) > 1 else 0
                if std_return > 0:
                    # Annualize (assume daily returns, 252 trading days)
                    sharpe_ratio = (mean_return / std_return) * (252 ** 0.5)

        return BacktestResult(
            success=True,
            total_pnl=total_pnl,
            total_pnl_percent=total_pnl_percent,
            max_drawdown=account.max_drawdown,
            max_drawdown_percent=account.max_drawdown_percent * 100,
            sharpe_ratio=sharpe_ratio,
            total_trades=total_trades,
            winning_trades=len(winning_trades),
            losing_trades=len(losing_trades),
            win_rate=win_rate,
            profit_factor=profit_factor,
            avg_win=avg_win,
            avg_loss=avg_loss,
            largest_win=largest_win,
            largest_loss=largest_loss,
            total_triggers=len(triggers),
            signal_triggers=signal_triggers,
            scheduled_triggers=scheduled_triggers,
            equity_curve=equity_curve,
            trades=trades,
            trigger_log=triggers,
            start_time=config.start_time,
            end_time=config.end_time,
        )

