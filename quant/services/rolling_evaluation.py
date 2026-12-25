"""Configured-window replay evidence. No hidden split or statistical gate."""
import math
from .strategy_schema import digest

EVIDENCE_KIND = 'CONFIGURED_WINDOW_ROLLING_REPLAY'
COST_BASIS = 'POSITION_MARGIN'


def window_metadata(start, end):
    return [{'name': 'rolling_replay', 'start': start, 'end_exclusive': end,
             'selection_consumed': True, 'out_of_sample': False}]


def configured_gate(report, request, config):
    """Use only the frozen account's trade count and final return thresholds."""
    ledger = report['capital_ledger']
    final_return = (ledger['ending_equity'] / request.initial_equity - 1) * 100
    reasons = []
    if report['metrics']['trade_count'] < config.minimum_total_trades:
        reasons.append('TRAIN_TOTAL_TRADES_INSUFFICIENT')
    if final_return < config.minimum_final_net_return_percent:
        reasons.append('TRAIN_FINAL_NET_RETURN_BELOW_MINIMUM')
    return {'state': 'PASSED' if not reasons else 'REJECTED', 'reasons': reasons,
            'trade_count': report['metrics']['trade_count'], 'final_net_return_percent': final_return,
            'thresholds': {'minimum_total_trades': config.minimum_total_trades,
                           'minimum_final_net_return_percent': config.minimum_final_net_return_percent},
            'threshold_source': 'FROZEN_ACCOUNT_CONFIGURATION',
            'cost_basis': ledger.get('cost_basis', COST_BASIS), 'window': [request.start, request.end],
            'evidence_kind': EVIDENCE_KIND, 'out_of_sample': False, 'independent': False}


def verify_report(report):
    """Verify evidence identity, never reconstruct a retired policy from defaults."""
    if (report.get('evidence_kind') != EVIDENCE_KIND or report.get('out_of_sample') is not False
            or report.get('validation_independence', {}).get('independent') is not False
            or report.get('cost_basis') != COST_BASIS):
        raise ValueError('ROLLING_REPLAY_EVIDENCE_REQUIRED')
    segment = report.get('segments', {}).get('rolling_replay')
    if not segment or report.get('replay_hash') != digest(segment):
        raise ValueError('ROLLING_REPLAY_EVIDENCE_HASH_MISMATCH')
    gate = report.get('train_gate', {})
    if gate.get('window') != report.get('windows', {}).get('rolling_replay'):
        raise ValueError('ROLLING_REPLAY_WINDOW_MISMATCH')
    thresholds = gate.get('thresholds', {})
    if (gate.get('threshold_source') != 'FROZEN_ACCOUNT_CONFIGURATION'
            or set(thresholds) != {'minimum_total_trades', 'minimum_final_net_return_percent'}):
        raise ValueError('FROZEN_REPLAY_THRESHOLDS_REQUIRED')
    ledger = segment['capital_ledger']
    if (not math.isfinite(ledger['initial_equity']) or ledger['initial_equity'] <= 0
            or not math.isfinite(ledger['ending_equity'])):
        raise ValueError('ROLLING_REPLAY_CAPITAL_INVALID')
    net_return_percent = (ledger['ending_equity']/ledger['initial_equity']-1)*100
    if (ledger.get('cost_basis') != COST_BASIS or not math.isfinite(net_return_percent)
            or not math.isclose(net_return_percent, gate['final_net_return_percent'], abs_tol=1e-9)
            or segment['metrics']['trade_count'] != gate['trade_count']
            or segment['metrics']['trade_count'] < thresholds['minimum_total_trades']
            or net_return_percent < thresholds['minimum_final_net_return_percent']):
        raise ValueError('CONFIGURED_REPLAY_GATE_FAILED')
    return segment
