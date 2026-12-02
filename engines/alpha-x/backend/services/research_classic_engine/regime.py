from __future__ import annotations
import math
from typing import List, Dict, Any
from services.market_regime_classifier import classify_regime
# Regime type constants
REGIME_STOP_HUNT = "stop_hunt"
REGIME_ABSORPTION = "absorption"
REGIME_BREAKOUT = "breakout"
REGIME_CONTINUATION = "continuation"
REGIME_EXHAUSTION = "exhaustion"
REGIME_TRAP = "trap"
REGIME_NOISE = "noise"

# Direction constants
DIRECTION_BULLISH = "bullish"
DIRECTION_BEARISH = "bearish"
DIRECTION_NEUTRAL = "neutral"



from services.technical_indicators import calculate_indicators
def calculate_direction(cvd_ratio: float, taker_log_ratio: float, price_atr: float) -> str:
    """
    Calculate direction by voting: cvd + taker + price.
    Note: taker_log_ratio is already log-transformed, so >0 means bullish, <0 means bearish.
    """
    votes = 0
    if cvd_ratio > 0:
        votes += 1
    elif cvd_ratio < 0:
        votes -= 1
    if taker_log_ratio > 0:  # log(buy/sell) > 0 means buy > sell
        votes += 1
    elif taker_log_ratio < 0:
        votes -= 1
    if price_atr > 0:
        votes += 1
    elif price_atr < 0:
        votes -= 1

    if votes >= 2:
        return DIRECTION_BULLISH
    elif votes <= -2:
        return DIRECTION_BEARISH
    return DIRECTION_NEUTRAL


def calculate_confidence(
    cvd_ratio: float, taker_log_ratio: float, oi_delta: float, price_atr: float
) -> float:
    """Calculate base confidence score (0-1) based on signal strength"""
    # Normalize each indicator to 0-1 range
    # cvd_ratio: typical range -0.5 to 0.5, cap at 0.3
    # taker_log_ratio: typical range -1 to 1 (log scale)
    # oi_delta: typical range -5% to 5%
    # price_atr: typical range -2 to 2
    score = (
        0.3 * min(abs(cvd_ratio), 0.3) / 0.3 +
        0.2 * min(abs(taker_log_ratio), 1.0) / 1.0 +
        0.2 * min(abs(oi_delta), 5.0) / 5.0 +
        0.3 * min(abs(price_atr), 2.0) / 2.0
    )
    return max(0.0, min(1.0, score))


def calculate_pattern_penalty(
    regime: str,
    cvd_ratio: float,
    price_atr: float,
    oi_delta: float,
    rsi: float,
    price_range_atr: float
) -> float:
    """
    Calculate pattern penalty based on regime-specific feature matching.
    Returns multiplier 0.70-1.0 (1.0 = no penalty, <1.0 = penalty for mismatch).
    """
    score = 1.0

    cvd_weak = abs(cvd_ratio) < 0.03
    price_strong = abs(price_atr) > 0.5
    rsi_extreme = rsi > 70 or rsi < 30
    range_large = price_range_atr > 1.0
    body_ratio = abs(price_atr) / price_range_atr if price_range_atr > 0 else 1.0
    cvd_price_aligned = (cvd_ratio > 0 and price_atr > 0) or (cvd_ratio < 0 and price_atr < 0)

    if regime == REGIME_BREAKOUT:
        if not cvd_price_aligned:
            score -= 0.12  # CVD and price should be aligned for breakout
        if cvd_weak:
            score -= 0.08  # CVD should be strong for breakout

    elif regime == REGIME_ABSORPTION:
        if price_strong:
            score -= 0.10  # Price should be weak for absorption
        if cvd_weak:
            score -= 0.08  # CVD should be strong for absorption

    elif regime == REGIME_CONTINUATION:
        if not cvd_price_aligned:
            score -= 0.15  # CVD and price must be aligned for continuation

    elif regime == REGIME_EXHAUSTION:
        if not rsi_extreme:
            score -= 0.10  # RSI should be extreme for exhaustion

    elif regime == REGIME_TRAP:
        if cvd_price_aligned:
            score -= 0.12  # Trap should have CVD/price divergence

    elif regime == REGIME_STOP_HUNT:
        if not range_large:
            score -= 0.10  # Stop hunt needs large range
        if body_ratio > 0.5:
            score -= 0.08  # Stop hunt should have small body (reversal)

    elif regime == REGIME_NOISE:
        score -= 0.15  # Noise regime gets penalty

    return max(0.70, score)


def calculate_direction_penalty(
    regime: str,
    cvd_ratio: float,
    price_atr: float,
    taker_log_ratio: float
) -> float:
    """
    Calculate direction penalty based on CVD/Price/Taker alignment.
    Returns multiplier 0.85-1.0 (1.0 = no penalty, <1.0 = penalty for mismatch).
    """
    cvd_dir = 1 if cvd_ratio > 0.02 else (-1 if cvd_ratio < -0.02 else 0)
    price_dir = 1 if price_atr > 0.1 else (-1 if price_atr < -0.1 else 0)
    taker_dir = 1 if taker_log_ratio > 0.15 else (-1 if taker_log_ratio < -0.15 else 0)

    dirs = [d for d in [cvd_dir, price_dir, taker_dir] if d != 0]
    if len(dirs) < 2:
        return 1.0  # Insufficient data, no penalty

    all_aligned = all(d == dirs[0] for d in dirs)
    has_contradiction = (1 in dirs and -1 in dirs)

    # Breakout/Continuation: should have aligned directions
    if regime in [REGIME_BREAKOUT, REGIME_CONTINUATION]:
        if has_contradiction:
            return 0.85  # -15% penalty for direction contradiction

    # Absorption/Trap: expect divergence, penalize if all aligned
    elif regime in [REGIME_ABSORPTION, REGIME_TRAP]:
        if all_aligned:
            return 0.88  # -12% penalty for unexpected alignment

    elif regime == REGIME_NOISE:
        return 0.90  # -10% penalty for noise

    return 1.0


def calculate_price_metrics(kline_data: List[Dict[str, Any]]) -> Dict[str, float]:
    """
    Calculate price-based metrics using technical indicators.
    Returns: price_atr, price_range_atr, rsi
    """
    if len(kline_data) < 15:  # Need at least 15 bars for ATR14 and RSI14
        return {"price_atr": 0.0, "price_range_atr": 0.0, "rsi": 50.0}

    # Calculate ATR and RSI using technical_indicators service
    indicators = calculate_indicators(kline_data, ["ATR14", "RSI14"])

    atr_values = indicators.get("ATR14", [])
    rsi_values = indicators.get("RSI14", [])

    # Get latest values
    atr = atr_values[-1] if atr_values else 0.0
    rsi = rsi_values[-1] if rsi_values else 50.0

    # Calculate price_atr: (close - open) / ATR (normalized price change)
    if atr > 0 and len(kline_data) >= 1:
        latest = kline_data[-1]
        price_change = latest["close"] - latest["open"]
        price_atr = price_change / atr
        # Calculate price_range_atr: (high - low) / ATR
        price_range = latest["high"] - latest["low"]
        price_range_atr = price_range / atr
    else:
        price_atr = 0.0
        price_range_atr = 0.0

    return {
        "price_atr": price_atr,
        "price_range_atr": price_range_atr,
        "rsi": rsi
    }



def historical_regime(provider, symbol, timeframe):
    config = provider.regime_config
    cvd_data = provider.get_flow(symbol, 'CVD', timeframe)
    taker_data = provider.get_flow(symbol, 'TAKER', timeframe)
    oi_delta_data = provider.get_flow(symbol, 'OI_DELTA', timeframe)
    if not config or not cvd_data or not taker_data:
        reason = 'No regime config found' if not config else 'Insufficient market flow data'
        return {'regime':'noise','direction':'neutral','confidence':0.0,'reason':reason,'indicators':{}}
    kline_data = provider.candles(symbol, timeframe, 50)
    # Extract indicator values
    # CVD ratio: current CVD / total notional (buy + sell)
    cvd_current = cvd_data.get("current", 0) or 0
    taker_buy = taker_data.get("buy", 0)
    taker_sell = taker_data.get("sell", 0)
    total_notional = taker_buy + taker_sell

    cvd_ratio = cvd_current / total_notional if total_notional > 0 else 0.0

    # Taker log ratio: ln(buy/sell) for symmetry around 0
    if taker_buy > 0 and taker_sell > 0:
        taker_log_ratio = math.log(taker_buy / taker_sell)
    else:
        taker_log_ratio = 0.0

    # OI delta: percentage change
    oi_delta = oi_delta_data.get("current", 0) if oi_delta_data else 0.0

    # Fetch K-line data and calculate price metrics (ATR, RSI)
    price_metrics = calculate_price_metrics(kline_data)
    price_atr = price_metrics["price_atr"]
    price_range_atr = price_metrics["price_range_atr"]
    rsi = price_metrics["rsi"]

    # Classify regime
    regime, reason = classify_regime(
        cvd_ratio, taker_log_ratio, oi_delta, price_atr, rsi, price_range_atr, config
    )

    # Calculate direction and confidence
    direction = calculate_direction(cvd_ratio, taker_log_ratio, price_atr)
    base_confidence = calculate_confidence(cvd_ratio, taker_log_ratio, oi_delta, price_atr)

    # Apply penalty multipliers for regime-specific quality assessment
    pattern_penalty = calculate_pattern_penalty(
        regime, cvd_ratio, price_atr, oi_delta, rsi, price_range_atr
    )
    direction_penalty = calculate_direction_penalty(
        regime, cvd_ratio, price_atr, taker_log_ratio
    )
    confidence = base_confidence * pattern_penalty * direction_penalty

    return {
        "regime": regime,
        "direction": direction,
        "confidence": round(confidence, 3),
        "reason": reason,
        "indicators": {
            "cvd_ratio": round(cvd_ratio, 4),  # CVD / Total Notional
            "oi_delta": round(oi_delta, 3),    # OI change percentage
            "taker_ratio": round(math.exp(taker_log_ratio), 3),  # buy/sell ratio
            "price_atr": round(price_atr, 3),
            "rsi": round(rsi, 1)
        },
    }
