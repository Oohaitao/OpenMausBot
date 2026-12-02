"""Margin-based laboratory costs; exchange receipts never pass through this module."""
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
