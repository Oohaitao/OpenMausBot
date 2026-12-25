"""Authoritative train-only gate shared by every canonical evaluation entry point."""
from .strategy_schema import digest


class TrainGateRejected(ValueError):
    """Carry train-only evidence without exposing held-out data or changing gates."""

    def __init__(self, evidence):
        super().__init__('TRAIN_GATE_REJECTED')
        self.evidence = evidence

def training_request(request):
    """Return the frozen request without inventing unavailable costs.

    The replay engine already treats ``None`` as a zero charge while retaining
    the availability bit.  Replacing it with numeric zero here would falsely
    claim that a fee/slippage source existed and would make cost completeness
    impossible to audit.
    """
    return request


def preview(candidate,bars,features,request,config,funding,report=None,risk_policy=None):
    original_request=request
    request=training_request(request)
    from .strategy_backtester import replay
    cutoff=request.end
    train=[b for b in bars if int(b['timestamp'])+60<=cutoff]
    if report is None:
        report=replay(candidate,train,features,fee_rate=request.fee_rate,slippage=request.slippage,
            initial=request.initial_equity,start=request.start,end=cutoff,funding=funding,risk_policy=risk_policy,
            trade_cooldown_minutes=config.trade_cooldown_minutes)
    from .research_regime import regime_reachability
    diagnostic = regime_reachability(candidate)
    from .rolling_evaluation import configured_gate
    gate = configured_gate(report, request, config)
    reasons=gate['reasons']
    if not diagnostic['possible']:reasons.append('REGIME_UNREACHABLE_FROM_DECLARED_FACTORS')
    fee_available = original_request.fee_rate is not None
    slippage_available = original_request.slippage is not None
    funding_available = bool(funding)
    available_costs = sum((fee_available, slippage_available, funding_available))
    cost_completeness = ('COMPLETE' if available_costs == 3 else
                         'PARTIAL' if available_costs else 'NONE')
    from collections import Counter
    return {**gate,'state':'PASSED' if not reasons else 'REJECTED','reasons':reasons,'definition_hash':digest(candidate.model_dump()),
        'metrics':report['metrics'], 'cooldown_skips': report.get('cooldown_skips', 0),
        'signal_diagnostics': report.get('signal_diagnostics', {}),
        'risk_rejections': dict(Counter(row['reason'] for row in report.get('rejected_actions', []))),
        'regime_diagnostic': diagnostic,
        'window':[request.start,cutoff],'oos_exposed':False,'evidence_origin':'PLATFORM_TRAIN_REPLAY',
        'training_costs':request.training_costs,'fee_rate':request.fee_rate,'slippage':request.slippage,
        'funding_rate':request.funding_rate,
        'funding_available':funding_available,'fee_available':fee_available,
        'slippage_available':slippage_available,
        'cost_completeness':cost_completeness,
        'return_scope':'可用手续费、滑点和 Funding 已计入；缺失组件跳过并保留可用性标记'}
