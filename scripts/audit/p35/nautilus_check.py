"""Run in memory with the installed Nautilus Sim package.
Receive only normalized test tickets and their scenario quotes. No service order,
catalog, application state, ledger, network or GBrain is opened here.
"""
from decimal import Decimal as D
import json
import os
import sys

import nautilus_trader
from nautilus_trader.backtest import BacktestEngine
from nautilus_trader.common import LogLevel
from nautilus_trader.config import BacktestEngineConfig, LoggerConfig
from nautilus_trader.execution import MakerTakerFeeModel
from nautilus_trader.model import (AccountType, Money, OmsType, OrderSide, Price,
                                    Quantity, QuoteTick, TimeInForce)
from nautilus_trader.trading import Strategy
from sim_service.config import build_btcusdt_perp_instrument
from sim_service.sandbox_runner import simulate_l2_fill

TAKER = D(os.getenv("SIM_TAKER_FEE","0.0005"))
MAKER = D(os.getenv("SIM_MAKER_FEE","0.0002"))


def check(result):
    if not result:
        raise ValueError("Nautilus comparison failed")


def run(events,initial,incremental,leverage):
    instrument = build_btcusdt_perp_instrument()
    symbol = instrument.id
    ticks=[]
    for row in events:
        bid,ask,bd,ad=(D(row[k]) for k in ("bid","ask","bid_size","ask_size"))
        check(min(bd,ad)>0 and bid<ask)
        at=row["at"]*10**9
        ticks.append(QuoteTick(symbol,Price.from_str(f"{bid:.2f}"),Price.from_str(f"{ask:.2f}"),
                               Quantity.from_str(f"{bd:.3f}"),Quantity.from_str(f"{ad:.3f}"),at,at))
    check(len({t.ts_event for t in ticks})==len(events))

    class Orders(Strategy):
        def __init__(self):
            super().__init__()
            self.index = 0
            self.fills,self.cancelled=[],[]

        def on_start(self):
            self.subscribe_quotes(symbol)

        def on_quote(self,tick):
            row=events[self.index]
            self.index+=1
            check(row["at"]*10**9==tick.ts_event)
            qty=D(row["amount"])
            order=self.order_factory.limit(instrument_id=symbol,
                order_side=OrderSide.BUY if qty>0 else OrderSide.SELL,
                quantity=Quantity.from_str(f"{abs(qty):.3f}"),
                price=Price.from_str(f"{D(row['limit']):.2f}"),
                time_in_force=TimeInForce.IOC,reduce_only=row["reduce"])
            self.submit_order(order)

        def on_order_filled(self,event):
            side=1 if event.order_side==OrderSide.BUY else -1
            amount=side*event.last_qty.as_decimal()
            px=event.last_px.as_decimal()
            fee=event.commission.as_decimal()
            self.fills.append([event.ts_event//10**9,str(amount),str(px),str(fee)])

        def on_order_canceled(self,event):
            self.cancelled.append(event.ts_event//10**9)

    engine=BacktestEngine(BacktestEngineConfig(logging=LoggerConfig(stdout_level=LogLevel.ERROR)))
    try:
        engine.add_venue(symbol.venue,OmsType.NETTING,AccountType.MARGIN,[Money.from_str(initial+" USDT")],
                         default_leverage=D(leverage),fee_model=MakerTakerFeeModel(maker_rate=MAKER,taker_rate=TAKER),
                         liquidity_consumption=True,use_reduce_only=True,bar_execution=False,trade_execution=False)
        engine.add_instrument(instrument)
        strategy=Orders()
        engine.add_strategy(strategy)
        if incremental:
            for tick in ticks:
                engine.add_data([tick])
                engine.run(streaming=True)
                engine.clear_data()
            engine.end()
        else:
            engine.add_data(ticks)
            engine.run()
        check(strategy.index==len(ticks) and len(strategy.fills)==len(ticks))
        # Check the installed real-time L2 function for the actually matched slice only.
        # Its residual extrapolation is deliberately excluded: a partial IOC cancels the residue.
        for data,row in zip(strategy.fills,events,strict=True):
            at,quantity,px,fee=data
            amount=D(quantity)
            check(at==row["at"] and abs(amount)<=D(row["ask_size" if amount>0 else "bid_size"]))
            _,vwap,_=simulate_l2_fill(side="BUY" if amount>0 else "SELL",quantity=abs(amount),
                bids=[(D(row["bid"]),D(row["bid_size"]))],asks=[(D(row["ask"]),D(row["ask_size"]))],
                fallback_price=D(0))
            check(abs(vwap-D(px))<=D(".00000001"))
            check(abs(amount)*D(px)*TAKER==D(fee))
        positions = engine.cache.positions()
        return dict(fills=strategy.fills, cancelled=strategy.cancelled,
            openCount=len(engine.cache.positions_open()),
            realizedAfterFees=str(sum((p.realized_pnl.as_decimal() for p in positions if p.realized_pnl),D(0))))
    finally:
        engine.dispose()


if __name__=="__main__":
    result=[]
    for case in json.load(sys.stdin):
        batch=run(case["events"],case["equity"],False,case["leverage"])
        stream=run(case["events"],case["equity"],True,case["leverage"])
        check(batch==stream)
        result.append(batch)
    print(json.dumps(dict(version=nautilus_trader.__version__,maker=str(MAKER),taker=str(TAKER),
                          streamingEqualsBatch=True,results=result)))
