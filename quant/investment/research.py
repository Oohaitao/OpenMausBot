"""Reproducible, read-only observations. No method produces portfolio decisions."""
from math import isfinite
from operator import ge, gt, le, lt
from statistics import mean, median, pstdev, stdev

from scipy.stats import kurtosis, skew
from qtmath.level10_research_ml import probabilistic_sharpe_ratio
from qtmath.check import min_track_record_length

from services.evidence_hash import digest
from services.research_math import VERSION


COMPARISONS = {"gt": gt, "gte": ge, "lt": lt, "lte": le}
DERIVATIVE_METRICS = {"funding_pct", "oi_change_pct"}


def _continuous(rows, period, cutoff):
    """Every close must exist and have reached the observer by the supplied cutoff."""
    start = rows[0]["t"]
    return all(row["t"] == start + index * period and row["close_at"] == row["t"] + period
               and row.get("available_at") is not None and row["close_at"] <= row["available_at"] <= cutoff
               and row["c"] is not None and isfinite(row["c"]) and row["c"] > 0
               for index, row in enumerate(rows))


def _indicator(metric, rows):
    """Percent thresholds use 2 for 2%. Prices and volume ratios retain their own units."""
    close = rows[-1]["c"]
    if metric == "close":
        return close
    if metric == "funding_pct":
        rate = rows[-1]["derivatives"].get("funding_rate")
        return rate * 100 if rate is not None else None
    if metric == "oi_change_pct":
        if len({r["derivatives"].get("source") for r in rows if r.get("derivatives")}) > 1:
            return None
        first = rows[0]["derivatives"].get("open_interest")
        last = rows[-1]["derivatives"].get("open_interest")
        if first is not None and first > 0 and last is not None and last >= 0:
            return 100 * (last - first) / first
        return None
    if metric == "return_pct":
        first = rows[0]["c"]
        return 100 * (close - first) / first
    if metric == "distance_sma_pct":
        average = mean(row["c"] for row in rows)
        return 100 * (close - average) / average
    if metric == "volatility_pct":
        return pstdev(100 * (b["c"] - a["c"]) / a["c"] for a, b in zip(rows, rows[1:]))
    if metric == "range_pct":
        if any(row.get("l") is None or row.get("h") is None or not 0 < row["l"] <= row["h"] for row in rows):
            return None
        low = min(row["l"] for row in rows)
        return 100 * (max(row["h"] for row in rows) - low) / low
    if metric == "taker_buy_ratio":
        buys = [row.get("taker_buy_volume") for row in rows]
        sells = [row.get("taker_sell_volume") for row in rows]
        if any(x is None or not isfinite(x) or x < 0 for x in buys + sells):
            return None
        total = sum(buys) + sum(sells)
        return sum(buys) / total if total > 0 else None
    if metric == "volume_ratio":
        if any(row.get("v") is None or row["v"] < 0 for row in rows):
            return None
        baseline = mean(row["v"] for row in rows[:-1])
        return rows[-1]["v"] / baseline if baseline else None


def rule_bars(rule):
    # N return intervals and the previous N volumes require one additional close.
    if rule is None:
        return 1
    return rule.window + int(rule.metric in ("return_pct", "volatility_pct", "volume_ratio", "oi_change_pct"))


def with_metrics(data, period):
    """Use only observations from the same instrument and time bucket. Never backfill a missing bucket."""
    latest = {}
    for row in data.get("derivatives", []):
        latest[row["t"] // period] = row
    return [dict(bar, derivatives=latest.get(bar["t"] // period)) for bar in data.get("bars", [])]


def observe_rule(rows, rule, period, cutoff):
    """Frozen studies and live probes use identical data, units and comparisons."""
    if not _continuous(rows, period, cutoff):
        return None
    available = max(row["available_at"] for row in rows)
    if rule and rule.metric == "taker_buy_ratio":
        source = rows[-1].get("source")
        if not source or any(r.get("source") != source or r.get("sources") != [source] for r in rows):
            return None
        for row in rows:
            seen = row.get("flow_available_at")
            if seen is None or not row["close_at"] <= seen <= cutoff:
                return None
            available = max(available, seen)
    if rule and rule.metric in DERIVATIVE_METRICS:
        for bar in rows:
            observation = bar.get("derivatives")
            if not observation or not bar["t"] <= observation["t"] < bar["close_at"]:
                return None
            available = max(available, observation["available_at"])
        if available > cutoff:
            return None
    value = _indicator(rule.metric if rule else "close", rows)
    if value is None or not isfinite(value):
        return None
    matched = rule is None or COMPARISONS[rule.operator](value, rule.threshold)
    return dict(close_at=rows[-1]["close_at"], observed=value, available_at=available, matched=matched)


def observe_conditions(rows, rules, period, cutoff):
    if any(r and r.metric == "taker_buy_ratio" for r in rules):
        source = rows[-1].get("source") if rows else None
        if not source or any(r.get("source") != source or r.get("sources") != [source] for r in rows):
            return None
    values = [observe_rule(rows[-rule_bars(rule):], rule, period, cutoff) for rule in rules]
    if not all(values):
        return None
    result = values[0].copy()
    if len(values) > 1:
        result.update(available_at=max(item["available_at"] for item in values),
                      matched=all(item["matched"] for item in values),
                      observations=[item["observed"] for item in values])
    return result


def _experiment(rows, rule, horizon, period, cutoff):
    rules = [rule, *rule.additional]
    length = max(map(rule_bars, rules))
    direction = 1 if rule.direction == "long" else -1
    pairs, ordinary = [], []
    counts = dict(evaluated=0, matched=0, unavailable=0, overlap_skipped=0, unsettled=0,
                  minimum_bars=length + 1 + horizon)
    next_signal = {False: 0, True: 0}
    for i in range(length - 1, len(rows)):
        history = rows[i + 1 - length:i + 1]
        signal = rows[i]["close_at"]
        # Only information available strictly before the next close may determine a signal.
        observation = observe_conditions(history, rules, period, min(cutoff, signal + period - 1))
        if not observation:
            counts["unavailable"] += 1
            continue
        counts["evaluated"] += 1
        matched = observation["matched"]
        counts["matched"] += int(matched)
        if signal < next_signal[matched]:
            counts["overlap_skipped"] += int(matched)
            continue
        # Fix the occupied interval before looking at the outcome. A missing exit cannot
        # retrospectively permit another signal in the same holding interval.
        next_signal[matched] = signal + (1 + horizon) * period
        end = i + 1 + horizon
        if next_signal[matched] > cutoff:
            counts["unsettled"] += int(matched)
            continue
        if end >= len(rows) or not _continuous(rows[i:end + 1], period, cutoff):
            counts["unavailable"] += 1
            continue
        entry, last = rows[i + 1], rows[end]
        path = [direction * (row["c"] / entry["c"] - 1) for row in rows[i + 1:end + 1]]
        if not matched:
            ordinary.append((path[-1], min(path)))
            continue
        pairs.append(dict(start=signal, observed=observation["observed"], available_at=observation["available_at"],
                          observations=observation.get("observations", [observation["observed"]]),
                          entry=entry["close_at"], end=last["close_at"],
                          move=path[-1], worst_close_move=min(path), direction=direction))
    # The reference is a descriptive comparison, not additional independent observations.
    counts["ordinary"] = dict(n=len(ordinary), raw_mean=mean(x[0] for x in ordinary) if ordinary else None,
                              mean_adverse_close=mean(x[1] for x in ordinary) if ordinary else None)
    if not pairs and counts["evaluated"] and not counts["matched"]:
        counts["reason"] = "NO_CONDITION_MATCH"
    elif not pairs and counts["unsettled"]:
        counts["reason"] = "UNSETTLED_OBSERVATIONS"
    return pairs, counts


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
                      above_cost=sum(v > costs for v in changes)/len(changes),
                      mean_at_double_cost=mean(changes)-2*costs, break_even_roundtrip_bps=mean(changes)*10000)
    if "worst_close_move" in samples[0]:
        result.update(mean_adverse_close=mean(row["worst_close_move"] for row in samples),
                      worst_adverse_close=min(row["worst_close_move"] for row in samples))
    if len(changes) < 10 or max(changes) - min(changes) < 1e-14:
        return dict(result, reason="SHORT_OR_CONSTANT_SAMPLE")
    sigma = stdev(changes)
    sr = (mean(changes) - (costs or 0)) / sigma
    sk = float(skew(changes, bias=False))
    k = float(kurtosis(changes, fisher=False, bias=False))
    result.update(stdev=sigma, sharpe_per_sample=sr, standard_error_iid=sigma/len(changes)**0.5,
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
    period = snapshot["scope"]["interval"]
    bars = with_metrics(item["data"], period)
    fee, slip = (snapshot["scope"].get(k) for k in ("feeBps", "slippageBps"))
    basis = item.get("study_costs")
    if basis and 0 < basis["as_of"] <= snapshot["as_of"]:
        fee = fee if fee is not None else basis["feeBps"]
        slip = slip if slip is not None else basis["slippageBps"]
    else:
        basis = None
    costs = 2 * (fee + slip) / 10000 if None not in (fee, slip) else None
    # Split BEFORE computing transformations. Never carry lookback across the split.
    split = len(bars) * 7 // 10
    split_at = bars[split]["t"] if bars else None

    def sample(rows, cutoff):
        if request.method == "experiment":
            return _experiment(rows, request.experiment, request.horizon, period, cutoff)
        pairs = []
        horizon = request.horizon
        window = horizon if request.method == "drift" else 2 * horizon + 1
        for start in range(0, len(rows) - window, window):
            first, last = rows[start], rows[start + window]
            if not _continuous(rows[start:start + window + 1], period, cutoff):
                continue
            entry = rows[start + window - horizon]
            direction = 1
            if request.method != "drift":
                signal = rows[start + horizon]
                if signal["c"] == first["c"] or max(first["available_at"], signal["available_at"]) >= entry["close_at"]:
                    continue
                direction = 1 if signal["c"] > first["c"] else -1
                if request.method == "reversal":
                    direction *= -1
            pairs.append(dict(start=first["close_at"], entry=entry["close_at"], end=last["close_at"],
                              move=direction*(last["c"]/entry["c"]-1), direction=direction))
        return pairs, {}
    # A usable observation includes the signal lookback and the entry delay. Capacity is an upper
    # bound before gaps, late data, flat signals or unmatched experiment conditions.
    if request.method == "experiment":
        lookback = max(map(rule_bars, (request.experiment, *request.experiment.additional)))
        stride = request.horizon + 1
    else:
        lookback = 1
        stride = request.horizon if request.method == "drift" else 2 * request.horizon + 1
    required = lookback + 10 * stride
    # floor(0.7N) belongs to training. Holdout gets ceil(0.3N).
    minimum = max((10 * required + 6) // 7, 10 * (required - 1) // 3 + 1)
    train, train_info = sample(bars[:split], min(split_at, snapshot["as_of"]) if bars else snapshot["as_of"])
    holdout, holdout_info = sample(bars[split:], snapshot["as_of"])
    missing = []
    if not train and not holdout:
        missing.append(holdout_info.get("reason") or train_info.get("reason") or "NO_CONTIGUOUS_SAMPLE")
    if any(info.get("unavailable") for info in (train_info, holdout_info)):
        missing.append("SIGNAL_DATA_UNAVAILABLE")
    if costs is None:
        missing.append("FEE_OR_SLIPPAGE_UNKNOWN")
    if item["product"]["kind"] == "PERPETUAL":
        missing.append("FUNDING_SETTLEMENT_NOT_INCLUDED")
    if item["gaps"] or len(bars) < item["requested"]:
        missing.append("INCOMPLETE_WINDOW")
    if len(holdout) < 10:
        missing.append("SHORT_HOLDOUT")
    result = dict(
        product=item["product"], input=snapshot["id"], question=request.question,
        method=request.method, method_version="returns/3", library=VERSION,
        horizon_bars=request.horizon, interval=period, unit="return_fraction", benchmark="unchanged cash (0)",
        design=dict(split="chronological_70_30", split_at=split_at, as_of=snapshot["as_of"],
                    entry_delay_bars=0 if request.method == "drift" else 1,
                    overlap_within_sample=False, price_basis="CLOSE_TO_CLOSE_DIAGNOSTIC",
                    cost_basis="ROUNDTRIP_BPS_ON_ENTRY_NOTIONAL", currency=item["product"]["currency"],
                    funding="UNVERIFIED" if item["product"]["kind"] == "PERPETUAL" else "NOT_APPLICABLE"),
        sample_bounds=[bars[0]["t"], bars[-1]["close_at"]] if bars else None,
        capacity=dict(upper_bound_only=True, bars=len(bars), minimum_bars_for_ten_each=minimum,
                      training_max=max(0, (split-lookback)//stride),
                      holdout_max=max(0, (len(bars)-split-lookback)//stride),
                      evaluated_train=len(train), evaluated_holdout=len(holdout),
                      original_as_of=snapshot.get("original_as_of", snapshot["as_of"]),
                      later_observation=bool(snapshot.get("original_as_of"))),
        training={**series_stats(train, costs), **train_info},
        holdout={**series_stats(holdout, costs), **holdout_info},
        holdout_ranges=[[x["start"], x["end"]] for x in holdout],
        fee_bps_per_side=fee, slippage_bps_per_side=slip, cost_roundtrip=costs, cost_evidence=basis,
        unknowns=missing, diagnostic="IID_ONLY", out_of_time=False,
        independent_validation=False, realized_profit=None)
    if request.method == "experiment":
        rule = request.experiment
        unit = {"close": item["product"]["currency"], "volume_ratio": "ratio", "taker_buy_ratio": "ratio"}.get(rule.metric, "percent")
        result.update(method_version="condition/1", experiment=rule.model_dump(by_alias=True))
        result["design"].update(metric_unit=unit, overlap_scope="SIGNAL_TO_EXIT_WITHIN_GROUP",
                                comparison="UNMATCHED_SAME_DIRECTION_AND_HORIZON_GROUPS_MAY_OVERLAP",
                                information_cutoff="STRICTLY_BEFORE_NEXT_CLOSE", condition_logic="ALL")
    if snapshot.get("origin"):
        result.update(origin=snapshot["origin"], purpose=snapshot["purpose"])
    return result
