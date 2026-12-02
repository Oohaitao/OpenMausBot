"""Campaign topic planning through the account's existing research role."""
from typing import Literal

from pydantic import Field

from services.evidence_hash import digest
from services.professional_quant import run_professional
from services.research_dataset import _factor_rows, factor_coverage
from services.research_request import ResearchRequest
from services.strategy_schema import Strict


class Topic(Strict):
    symbol: str = Field(pattern=r'^[A-Z0-9]{1,20}$')
    timeframe: Literal['3m', '5m', '15m', '1h', '4h', '1d']
    mechanism: str = Field(min_length=1, max_length=200)
    hypothesis: str = Field(min_length=1, max_length=500)
    factor_roles: list[str] = Field(min_length=1, max_length=12)
    market_regime: str = Field(min_length=1, max_length=200)
    falsification: str = Field(min_length=1, max_length=300)
    priority: int = Field(ge=1, le=30)
    priority_reason: str = Field(min_length=1, max_length=300)


class TopicBatch(Strict):
    topics: list[Topic] = Field(min_length=5, max_length=8)
    rationale: str = Field(min_length=1, max_length=500)


BRIEFS = ('趋势延续与回撤反弹', '突破确认与空头延续', '动量、资金流和多因子共振', '波动率状态切换、风险过滤和反证')


def planning_evidence(connection, request, window, snapshot):
    rows = _factor_rows(connection, request)
    coverage = factor_coverage(request, rows, snapshot['effective_budget']['maximum_factor_missing_rate'])
    return {'symbol': request.symbol, 'timeframe': request.matching_timeframe, 'market_source': request.market_source,
            'window': window, 'state': 'AVAILABLE' if rows and coverage['status'] != 'INCOMPLETE' else 'UNAVAILABLE',
            'factor_coverage': coverage, 'factor_rows_hash': digest(rows)}


def plan_batch(value, number):
    previous = [topic for r in value['planning_batches'] for topic in r['topics']]
    budget = value['resources']['token_budget'] - sum(r['receipt']['charged_tokens'] for r in value['planning_batches'])
    if budget <= 0:
        raise ValueError('RESEARCH_TOKEN_BUDGET_EXCEEDED')
    facts = {'batch_brief': BRIEFS[number], 'known_topics': previous, 'scope': value['scope'],
             'factor_catalog': value['catalog'], 'training_evidence': value['data_evidence'],
             'macro_latest': value['macro_latest'], 'resources': value['resources'], 'preset': value['preset']}
    output, receipt = run_professional('research', f"quant-campaign-{value['campaign_id']}-{number+1}",
        '为指定范围提出 6 个不同且可证伪的中文研究课题。所有标的周期在四批计划合计中均应覆盖。'
        '只能使用冻结因子。按配置的因子数给出 name:direction/timing/regime/risk_filter。'
        '同一标的周期不得重复因子集。保留证据不足的标记；只规划课题，不提出收益或样本外结论。',
        facts, TopicBatch.model_json_schema(), budget,
        business_ref={'module': 'quant', 'kind': 'research_campaign', 'id': value['campaign_id']})
    return {**TopicBatch.model_validate(output).model_dump(), 'receipt': receipt}


def topics_for_training(value):
    unique = {}
    minimum = value['resources']['minimum_combination_factors']
    maximum = value['resources']['maximum_combination_factors']
    scope = {(row['symbol'], row['timeframe']) for row in value['scope']}
    for batch in value['planning_batches']:
        for topic in batch['topics']:
            pairs = [role.rpartition(':') for role in topic['factor_roles']]
            names = [name.strip() for name, _, _ in pairs]
            if (not minimum <= len(names) <= maximum or len(names) != len(set(names))
                    or set(names) - set(value['catalog'])
                    or any(role not in {'direction', 'timing', 'regime', 'risk_filter'} for _, _, role in pairs)):
                raise ValueError('CAMPAIGN_INVALID_FACTOR_ROLES')
            key = (topic['symbol'], topic['timeframe'], tuple(sorted(names)))
            unique.setdefault(key, topic)
    if not 20 <= len(unique) <= 30:
        raise ValueError('CAMPAIGN_TOPIC_COUNT_INVALID')
    if {(symbol, period) for symbol, period, _ in unique} != scope:
        raise ValueError('CAMPAIGN_SCOPE_COVERAGE_REQUIRED')
    return sorted(unique.values(), key=lambda row: row['priority'])
