"""Margin-based laboratory costs; exchange receipts never pass through this module."""
from dataclasses import dataclass

from .position_kernel import decimal

COST_BASIS = 'POSITION_MARGIN'


def checked_leverage(leverage):
    value = decimal(leverage)
    if value <= 0:
        raise ValueError('SIMULATION_LEVERAGE_REQUIRED')
    return value


def fill_price(reference, direction, rate, leverage, *, opening):
    # A rate of 0.001 means 0.1% of margin, not 0.1% of levered exposure.
    offset = decimal(direction) * decimal(rate) / checked_leverage(leverage)
    return decimal(reference) * (1 + offset if opening else 1 - offset)


def fee_amount(quantity, price, rate, leverage):
    return abs(decimal(quantity)) * decimal(price) / checked_leverage(leverage) * decimal(rate)


def funding_amount(quantity, price, rate, leverage):
    # Preserve settlement direction: a negative signed position receives a positive rate.
    return decimal(quantity) * decimal(price) / checked_leverage(leverage) * decimal(rate)


class EquitySpreadUnavailable(RuntimeError):
    pass


@dataclass(frozen=True)
class EquityReplayCosts:
    instrument_id: str
    quote_currency: str
    contract_multiplier: float
    half_spreads: dict
    settlements: dict
    funding_status: str

    def fill(self, at, reference, direction, slippage, *, opening):
        if at not in self.half_spreads:
            raise EquitySpreadUnavailable(at)
        price = decimal(reference)
        offset = (decimal(self.half_spreads[at]) + price * decimal(slippage)) * decimal(direction)
        return price + offset if opening else price - offset

    def funding(self, at, exposure):
        row = self.settlements[at]
        return decimal(exposure) * decimal(row['reference_price']) * decimal(row['rate'])

    def evidence(self):
        return {
            'instrument_id': self.instrument_id,
            'quote_currency': self.quote_currency,
            'contract_multiplier': self.contract_multiplier,
            'fill_quantity_unit': 'BASE_EXPOSURE_UNITS',
            'spread_source': 'LAST_AVAILABLE_OBSERVED_BOOK_AVERAGE',
            'fee_basis': 'FILL_QUOTE_NOTIONAL',
            'funding_status': self.funding_status,
            'funding_valuation': {
                'NOT_APPLICABLE': None,
                'OFFICIAL_SETTLEMENT_HISTORY': 'OFFICIAL_REFERENCE_PRICE_TIMES_SIGNED_BASE_EXPOSURE',
                'OBSERVED_RATES_COVERAGE_UNVERIFIED': 'MINUTE_OPEN_PROXY_TIMES_SIGNED_BASE_EXPOSURE',
            }[self.funding_status],
        }
