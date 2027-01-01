"""Data contract only. Implementations keep independent timing and pricing logic."""
from decimal import Decimal
from fractions import Fraction
from typing import NamedTuple


class Event(NamedTuple):
    type:str
    version:int
    at:int
    reason:str=""
    qty:Decimal|Fraction=0
    price:Decimal|Fraction=0
    fee:Decimal|Fraction=0
    ambiguous:bool=False


class Mark(NamedTuple):
    at:int
    cash:Decimal|Fraction
    qty:Decimal|Fraction
    entry:Decimal|Fraction
    stop:Decimal|Fraction
    take:Decimal|Fraction
    fees:Decimal|Fraction
    equity:Decimal|Fraction


class Result(NamedTuple):
    events:list[Event]
    marks:list[Mark]
    equity:Decimal|Fraction
    fees:Decimal|Fraction
    drawdown:Fraction
