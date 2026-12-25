"""Public venue ticker; never manufacture absent quotes or mix market sources."""
import math
import time

from fastapi import HTTPException
from requests.exceptions import RequestException

from services.canonical_market.public_exchange import BinancePublic, HyperliquidPublic


def market_ticker(source, symbol):
    client = BinancePublic() if source == 'binance' else HyperliquidPublic()
    try:
        values = client.fetch_ticker(symbol)
    except (RequestException, ValueError, KeyError, IndexError, TypeError) as error:
        if str(error) == 'MARKET_SYMBOL_NOT_FOUND':
            raise HTTPException(404, 'Market symbol not found') from error
        raise HTTPException(503, 'Public venue ticker unavailable') from error
    finally:
        client.session.close()
    for name, value in values.items():
        if isinstance(value,float) and not math.isfinite(value):
            raise HTTPException(503,'Public venue ticker unavailable')
    if values['price'] <= 0:
        raise HTTPException(503,'Public venue ticker unavailable')
    return {'source':source,'symbol':symbol,'environment':'mainnet',
            'observed_at':time.time(),**values}
