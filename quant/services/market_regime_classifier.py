"""Pure legacy regime classifier shared by live and immutable snapshot contexts."""
import math
from types import SimpleNamespace
from typing import Tuple


def default_regime_config():
    return SimpleNamespace(
        breakout_cvd_z=1.5,
        breakout_oi_z=1.0,
        breakout_price_atr=0.5,
        breakout_taker_high=1.8,
        breakout_taker_low=0.55,
        absorption_price_atr=0.3,
        trap_oi_z=-1.0,
        exhaustion_rsi_high=70.0,
        exhaustion_rsi_low=30.0,
        stop_hunt_range_atr=1.0,
        stop_hunt_close_atr=0.3,
        breakout_body_ratio=0.4,
        continuation_cvd_divisor=3.0,
    )


# Regime type constants
REGIME_STOP_HUNT = "stop_hunt"
REGIME_ABSORPTION = "absorption"
REGIME_BREAKOUT = "breakout"
REGIME_CONTINUATION = "continuation"
REGIME_EXHAUSTION = "exhaustion"
REGIME_TRAP = "trap"
REGIME_NOISE = "noise"


def classify_regime(
    cvd_ratio: float,
    taker_log_ratio: float,
    oi_delta: float,
    price_atr: float,
    rsi: float,
    price_range_atr: float,
    config
) -> Tuple[str, str]:
    """
    Classify market regime based on indicators.
    Returns (regime_type, reason)

    Priority order:
    1. Stop Hunt - spike and reversal
    2. Breakout - strong CVD + price move + (Taker extreme OR OI increase)
    3. Exhaustion - strong CVD + OI decrease + RSI extreme
    4. Trap - strong CVD + OI decrease significantly
    5. Absorption - strong CVD but price doesn't move
    6. Continuation - CVD aligned with price movement
    7. Noise - no clear pattern

    Note: Taker thresholds should be set to capture ~25% as extreme.
    Default: taker_high=33, taker_low=0.03 (log threshold ±3.5)
    """
    # Thresholds from config
    cvd_strong = config.breakout_cvd_z * 0.1  # ~0.15 for strong flow
    cvd_divisor = config.continuation_cvd_divisor or 3.0
    cvd_weak = cvd_strong / cvd_divisor  # ~0.05 for weak flow
    price_breakout = config.breakout_price_atr + 0.2  # ~0.5 for breakout
    price_move = config.absorption_price_atr  # ~0.3 for movement
    oi_increase = config.breakout_oi_z  # OI increase threshold
    oi_decrease = config.trap_oi_z  # OI decrease threshold

    # Taker extreme check (using log thresholds)
    taker_high_log = math.log(config.breakout_taker_high) if config.breakout_taker_high > 0 else 3.5
    taker_low_log = math.log(config.breakout_taker_low) if config.breakout_taker_low > 0 else -3.5
    is_taker_extreme = taker_log_ratio > taker_high_log or taker_log_ratio < taker_low_log

    # Direction alignment check
    cvd_price_aligned = (cvd_ratio > 0 and price_atr > 0) or (cvd_ratio < 0 and price_atr < 0)

    # 1. Stop Hunt: large range but close near open (spike and reversal)
    if (price_range_atr > config.stop_hunt_range_atr and
        abs(price_atr) < config.stop_hunt_close_atr):
        return REGIME_STOP_HUNT, "Price spiked but closed near open"

    # 2. Breakout: strong CVD + price move + (Taker extreme OR OI increase)
    # Additional check: body must be significant portion of range (not spike-and-reverse)
    is_cvd_strong = abs(cvd_ratio) > cvd_strong
    is_price_breakout = abs(price_atr) > price_breakout
    is_oi_increase = oi_delta > oi_increase
    # Body ratio: if price spiked but reversed (long shadow), it's not a true breakout
    body_ratio = abs(price_atr) / price_range_atr if price_range_atr > 0 else 1.0
    body_ratio_threshold = config.breakout_body_ratio or 0.4
    is_solid_move = body_ratio > body_ratio_threshold  # Body must be > threshold of range

    if is_cvd_strong and is_price_breakout and cvd_price_aligned and is_solid_move and (is_taker_extreme or is_oi_increase):
        direction = "Bullish" if cvd_ratio > 0 else "Bearish"
        return REGIME_BREAKOUT, f"{direction} breakout with aligned signals"

    # 3. Exhaustion: strong CVD + OI decrease + RSI extreme
    is_oi_decrease = oi_delta < oi_decrease
    rsi_extreme = rsi > config.exhaustion_rsi_high or rsi < config.exhaustion_rsi_low

    if is_cvd_strong and is_oi_decrease and rsi_extreme:
        return REGIME_EXHAUSTION, "Trend exhaustion at RSI extreme"

    # 4. Trap: strong CVD + OI decrease + price reversal (close near open)
    if is_cvd_strong and is_oi_decrease and abs(price_atr) < config.stop_hunt_close_atr:
        return REGIME_TRAP, "Strong flow but positions closing with reversal (trap)"

    # 5. Absorption: strong CVD but price doesn't move
    is_price_move = abs(price_atr) > price_move
    if is_cvd_strong and not is_price_move:
        return REGIME_ABSORPTION, "Strong flow absorbed without price movement"

    # 6. Continuation: CVD aligned with price movement
    is_cvd_weak = abs(cvd_ratio) > cvd_weak
    if is_cvd_weak and is_price_move and cvd_price_aligned:
        direction = "Bullish" if cvd_ratio > 0 else "Bearish"
        return REGIME_CONTINUATION, f"{direction} trend continuation"

    # 7. Noise: no clear pattern
    return REGIME_NOISE, "No clear market regime detected"
