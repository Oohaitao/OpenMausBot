"""Explicit first-install defaults. Normal startup never recreates or overwrites user rules."""
import json

from sqlalchemy import text

from services.signal_workbench import _condition, _lock_catalog, write_engine


SEED_KEY = "openmausbot.crypto_signal_defaults.v1"


def rule(name, description, metric, threshold, window="3m", operator="abs_gt", **extra):
    return name, description, dict(metric=metric, time_window=window, operator=operator, threshold=threshold, **extra)


RULES = [
    rule("3 分钟放量价格突破", "开收盘变化绝对值超过阈值（%），且成交量达到前 20 窗中位数的指定倍数。",
         "volume_breakout", 0.55, volume_ratio=2.5),
    rule("3 分钟主动买卖倾斜", "主动买入量占比偏离 50% 的百分点，正为买方占优，负为卖方占优。",
         "taker_skew", 18),
    rule("3 分钟 CVD 脉冲", "净主动买入量除以前 20 窗成交量中位数，保留买卖方向。",
         "cvd_pulse", 1.25),
    ("3 分钟 MACD 动能转折", "金叉或死叉用于确认动量方向，不单独唤醒动量池。",
     dict(metric="macd", time_window="3m", event_types=["golden_cross", "death_cross"])),
    rule("1 小时 OI 剧变", "同一场所首尾持仓量变化（%），两个边界都需有 60 秒内的真实观测。",
         "oi_delta_percent", 1.5, window="1h"),
    rule("资金费率极端偏离", "最新费率的绝对值（基点）。Binance 按当期结算，Hyperliquid 按小时，非费率差分。",
         "funding_level", 1.2),
    rule("3 分钟波动率骤升", "高低振幅相对此前 20 窗中位数的倍数，同时满足最低振幅（%）。",
         "range_spike", 5, operator="gt", min_range_pct=0.7),
    rule("盘口深度失衡", "最近一分钟买卖深度差除以总深度，绝对值接近 1 表示流动性严重偏向一侧。",
         "order_imbalance", 0.998),
]
POOLS = [
    ("3 分钟短线动量与资金流突破池", "MOMENTUM", slice(0, 4)),
    ("衍生品拥挤与极端偏离池", "OR", slice(4, 8)),
]


def initialize():
    with write_engine().begin() as connection:
        _lock_catalog(connection)
        saved = connection.execute(text("SELECT value FROM system_configs WHERE key=:key"),
                                   {"key": SEED_KEY}).scalar_one_or_none()
        if saved:
            return {"created": False, **json.loads(saved)}
        ids, pools = [], []
        for name, description, condition in RULES:
            _condition(condition)
            ids.append(connection.execute(text("""
                INSERT INTO signal_definitions(signal_name,description,trigger_condition,enabled,exchange)
                VALUES (:name,:description,:rule,true,'crypto') RETURNING id
            """), dict(name=name, description=description, rule=json.dumps(condition))).scalar_one())
        for name, logic, members in POOLS:
            pools.append(connection.execute(text("""
                INSERT INTO signal_pools(pool_name,signal_ids,symbols,logic,enabled,exchange,source_type,source_config)
                VALUES (:name,:ids,'[]',:logic,true,'crypto','market_signals','{}') RETURNING id
            """), dict(name=name, ids=json.dumps(ids[members]), logic=logic)).scalar_one())
        result = dict(signals=ids, pools=pools)
        connection.execute(text("""
            INSERT INTO system_configs(key,value,description) VALUES (:key,:value,'OpenMausBot crypto signal defaults')
        """), dict(key=SEED_KEY, value=json.dumps(result)))
        return {"created": True, **result}


if __name__ == "__main__":
    print(json.dumps(initialize()))
