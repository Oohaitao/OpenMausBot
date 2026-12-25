"""Causal factor series and warmup rules for OpenMausBot Quant."""
import numpy as np


RECONSTRUCTED = 'RECONSTRUCTED_CLOSED_BAR'


def warmup_bars(definition):
    """Indicator formula warmup, not an account/business risk limit.

Legacy chart calculators fill initial NaNs for display. Those placeholders
must not enter a persisted historical factor series.
"""
    key = definition.get('indicator_key', '')
    if definition['compute_type'] == 'derived':
        length = definition.get('period_len', 10)
        return length + (definition.get('derive_from') == 'close')
    if key.startswith(('EMA', 'MA')) and key.lstrip('EMA').isdigit():
        return int(key.lstrip('EMA'))
    return {'RSI14': 15, 'RSI7': 8, 'MACD': 34, 'BOLL': 20,
            'ATR14': 15, 'STOCH': 18, 'VWAP': 1, 'OBV': 1}.get(key, 1)


def extract_technical_series(factor_def, indicators, klines, n_bars):
    """Extract full series from technical indicator results."""
    key = factor_def["indicator_key"]
    raw = indicators.get(key)
    if raw is None:
        return None

    extract_key = factor_def.get("extract")
    normalize = factor_def.get("normalize")

    if isinstance(raw, dict):
        if extract_key == "width" and "upper" in raw and "middle" in raw and "lower" in raw:
            u, m, lo = np.array(raw["upper"], dtype=float), np.array(raw["middle"], dtype=float), np.array(raw["lower"], dtype=float)
            with np.errstate(divide='ignore', invalid='ignore'):
                result = np.where(m != 0, (u - lo) / m, np.nan)
            return [None if np.isnan(v) else float(v) for v in result]

        if extract_key == "percent_b" and "upper" in raw and "lower" in raw:
            u, lo = np.array(raw["upper"], dtype=float), np.array(raw["lower"], dtype=float)
            cl = np.array([float(k["close"]) for k in klines], dtype=float)
            denom = u - lo
            with np.errstate(divide='ignore', invalid='ignore'):
                result = np.where(denom != 0, (cl - lo) / denom, np.nan)
            return [None if np.isnan(v) else float(v) for v in result]

        if extract_key and extract_key in raw:
            series = raw[extract_key]
            if series and len(series) >= n_bars:
                return [float(v) if v is not None and not np.isnan(v) else None for v in series[:n_bars]]
            return None

        # Stochastic K/D fallback
        if extract_key == "k":
            for k_key in ("STOCHk", "k", "%K"):
                if k_key in raw and raw[k_key]:
                    return [float(v) if v is not None and not np.isnan(v) else None for v in raw[k_key][:n_bars]]
        if extract_key == "d":
            for d_key in ("STOCHd", "d", "%D"):
                if d_key in raw and raw[d_key]:
                    return [float(v) if v is not None and not np.isnan(v) else None for v in raw[d_key][:n_bars]]
        return None

    if isinstance(raw, list) and len(raw) >= n_bars:
        if normalize == "price_deviation":
            cl = [float(k["close"]) for k in klines]
            return [
                ((cl[i] - raw[i]) / cl[i]) if cl[i] != 0 and raw[i] is not None else None
                for i in range(n_bars)
            ]
        return [float(v) if v is not None else None for v in raw[:n_bars]]

    return None

def extract_derived_series(factor_def, klines, n_bars):
    """Extract full series for derived factors (ROC, volume ratio)."""
    derive = factor_def.get("derive_from")
    plen = factor_def.get("period_len", 10)

    if derive == "close":
        closes = np.array([float(k["close"]) for k in klines], dtype=float)
        result = [None] * min(plen, n_bars)
        for i in range(plen, n_bars):
            prev = closes[i - plen]
            result.append((closes[i] - prev) / prev * 100 if prev != 0 else None)
        return result

    if derive == "volume_ratio":
        # Use the exact same arithmetic as the persisted latest-value
        # calculator, so reconstruction doesn't differ by an ULP solely
        # because NumPy and Python sum in a different order.
        vols = [float(k["volume"]) for k in klines]
        result = [None] * min(plen - 1, n_bars)
        for i in range(plen - 1, n_bars):
            window = vols[i - plen + 1:i + 1]
            avg = sum(window) / len(window)
            result.append(vols[i] / avg if avg != 0 else None)
        return result

    return None
