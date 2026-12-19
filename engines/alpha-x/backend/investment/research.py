"""Reproducible, read-only observations. No method produces portfolio decisions."""
from math import isfinite
from statistics import mean, stdev, median

from scipy.stats import kurtosis, skew
from qtmath.level10_research_ml import probabilistic_sharpe_ratio
from qtmath.check import min_track_record_length

from services.evidence_hash import digest
from services.research_math import VERSION


def series_stats(samples, costs):
    changes = [x["move"] for x in samples]
    if not changes:
        return {"n": 0, "reason": "NO_CONTIGUOUS_SAMPLE"}
    result = dict(n=len(samples), start=samples[0]["start"], end=samples[-1]["end"],
                  raw_mean=mean(changes), median=median(changes), positive=sum(v > 0 for v in changes)/len(changes),
                  worst=min(samples, key=lambda row: row["move"]), best=max(changes),
                  mean_absolute_move=mean(map(abs, changes)), sample_hash=digest(samples))
    if costs is not None:
        result.update(after_fee_slippage=mean(changes)-costs,
                      above_cost=sum(v > costs for v in changes)/len(changes))
    if len(changes) < 10 or max(changes) - min(changes) < 1e-14:
        return dict(result, reason="SHORT_OR_CONSTANT_SAMPLE")
    sigma = stdev(changes)
    sr = (mean(changes) - (costs or 0)) / sigma
    sk = float(skew(changes, bias=False))
    k = float(kurtosis(changes, fisher=False, bias=False))
    result.update(stdev=sigma, sharpe_per_sample=sr,
                  diagnostic_basis="RAW" if costs is None else "AFTER_FEES_AND_SLIPPAGE")
    if not isfinite(sk + k) or 1-sk*sr+(k-1)*sr**2/4 <= 0:
        return dict(result, reason="UNSTABLE_MOMENTS")
    length = min_track_record_length(sr, 0, sk, k)
    return dict(result, psr=float(probabilistic_sharpe_ratio(sr, 0, len(changes), sk, k)),
                min_observations=length if length is not None and isfinite(length) else None)


def study(snapshot, request):
    item = next((x for x in snapshot["instruments"] if x["product"]["id"] == request.product), None)
    if not item:
        raise ValueError("PRODUCT_OUTSIDE_MANDATE")
    bars = item["data"].get("bars", [])
    period = snapshot["scope"]["interval"]
    fee, slip = (snapshot["scope"].get(k) for k in ("feeBps", "slippageBps"))
    costs = 2 * (fee + slip) / 10000 if None not in (fee, slip) else None
    # Split BEFORE computing transformations. Never carry lookback across the split.
    split = int(len(bars) * .7)
    def sample(rows):
        pairs = []
        horizon = request.horizon
        window = horizon * (1 if request.method == "drift" else 2)
        for start in range(0, len(rows) - window, window):
            first, last = rows[start], rows[start + window]
            if last["t"] - first["t"] != window * period or last["close_at"] > snapshot["as_of"]:
                continue
            entry = rows[start + window - horizon]
            direction = 1
            if request.method != "drift":
                if entry["c"] == first["c"]:
                    continue
                direction = 1 if entry["c"] > first["c"] else -1
                if request.method == "reversal":
                    direction *= -1
            pairs.append(dict(start=first["close_at"], entry=entry["close_at"], end=last["close_at"],
                              move=direction*(last["c"]/entry["c"]-1), direction=direction))
        return pairs
    train, holdout = sample(bars[:split]), sample(bars[split:])
    missing = []
    if not train and not holdout:
        missing.append("NO_CONTIGUOUS_SAMPLE")
    if costs is None:
        missing.append("FEE_OR_SLIPPAGE_UNKNOWN")
    if item["product"]["kind"] == "PERPETUAL":
        missing.append("FUNDING_SETTLEMENT_NOT_INCLUDED")
    if item["gaps"] or len(bars) < item["requested"]:
        missing.append("INCOMPLETE_WINDOW")
    if len(holdout) < 10:
        missing.append("SHORT_HOLDOUT")
    return dict(product=item["product"], input=snapshot["id"], question=request.question,
                method=request.method, method_version="returns/2", library=VERSION,
                horizon_bars=request.horizon, interval=period, unit="return_fraction", benchmark="unchanged cash (0)",
                design=dict(split="chronological_70_30", split_at=bars[split]["t"] if bars else None,
                            overlap_within_sample=False, price_basis="CLOSE_TO_CLOSE_DIAGNOSTIC",
                            cost_basis="ROUNDTRIP_BPS_ON_ENTRY_NOTIONAL", currency=item["product"]["currency"],
                            funding="UNVERIFIED" if item["product"]["kind"] == "PERPETUAL" else "NOT_APPLICABLE"),
                sample_bounds=[bars[0]["t"], bars[-1]["close_at"]] if bars else None,
                training=series_stats(train, costs), holdout=series_stats(holdout, costs),
                holdout_ranges=[[x["start"], x["end"]] for x in holdout],
                fee_bps_per_side=fee, slippage_bps_per_side=slip, cost_roundtrip=costs,
                unknowns=missing, diagnostic="IID_ONLY", out_of_time=False,
                independent_validation=False, realized_profit=None)
