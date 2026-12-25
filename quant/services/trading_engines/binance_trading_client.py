"""Binance Portfolio Margin client for mainnet UM futures trading."""

import hashlib
import hmac
import logging
import time
import requests
from datetime import datetime
from decimal import Decimal, ROUND_DOWN, ROUND_UP
from typing import Dict, Any, Optional, List
from urllib.parse import urlencode

from services.canonical_market.realtime_cache import market_redis
from services.trading_venue_positions import observe_positions
from services.trading_plans.position_kernel import decimal

logger = logging.getLogger(__name__)


class BinanceAPIError(RuntimeError):
    """Exchange rejection without request credentials or a signed URL."""
    def __init__(self, code, endpoint):
        self.code = str(code)
        self.endpoint = endpoint
        super().__init__(f'Binance API Error {self.code} at {endpoint}')


class BinanceOrderStateUnknown(RuntimeError):
    """A submitted order may have filled, but its final state is unconfirmed."""

    def __init__(self, message: str, *, order_id=None, client_order_id=None):
        super().__init__(message)
        self.order_id = order_id
        self.client_order_id = client_order_id


class BinanceTradingClient:
    """Portfolio Margin execution subset of the OpenMausBot Quant Binance client."""
    MARKET_BASE_URL = "https://fapi.binance.com"
    PORTFOLIO_BASE_URL = "https://papi.binance.com"
    SPOT_BASE_URL = "https://api.binance.com"
    DEFAULT_RECV_WINDOW = 10000
    SERVER_TIME_SYNC_TTL_SECONDS = 30

    def __init__(
        self,
        api_key: str,
        secret_key: str,
        environment: str = "mainnet",
        account_id: int = None,
        *, guard, wallet, capital_identity, timeout=10, native_symbol=None,
    ):
        """
        Initialize Binance trading client.

        Args:
            api_key: Binance API key
            secret_key: Binance secret key
            environment: Only 'mainnet' is supported
        """
        if environment != "mainnet":
            raise ValueError("Only the mainnet environment is supported")
        self.api_key = api_key
        self.secret_key = secret_key
        self.environment = environment
        self.account_id = account_id
        self.base_url = self.PORTFOLIO_BASE_URL
        if not callable(guard) or account_id is None or not capital_identity:
            raise ValueError('LIVE_TRANSPORT_FENCE_REQUIRED')
        self.guard = guard
        self.wallet = wallet
        self.capital_identity = capital_identity
        self.timeout = timeout
        self.native_symbol = native_symbol

        # Session for connection pooling
        self.session = requests.Session()
        self.session.headers.update({
            "X-MBX-APIKEY": self.api_key,
            "Content-Type": "application/x-www-form-urlencoded"
        })

        # Cache for exchange info (precision data)
        self._exchange_info_cache: Optional[Dict] = None
        self._exchange_info_timestamp: float = 0
        self._cache_ttl = 3600  # 1 hour

        # Rate limit tracking (from response headers)
        self._last_used_weight: int = 0
        self._weight_cap: int = 2400  # Binance Futures default

        # Signed requests need Binance server-aligned timestamps.
        self._timestamp_offset_ms: int = 0
        self._server_time_synced_at: float = 0.0

        logger.info(f"[BINANCE] Portfolio Margin client initialized for {environment}")


    def get_positions(self, db=None):
        response=observe_positions('binance',self.wallet,native=bool(getattr(self,'native_symbol',None)))
        if response['status']!='available':
            raise ValueError('LIVE_POSITION_OBSERVATION_UNAVAILABLE')
        if len({p['symbol'] for p in response['items']})!=len(response['items']):
            raise ValueError('LIVE_POSITION_IDENTITY_AMBIGUOUS')
        return [{'symbol':p['symbol'],'szi':p['quantity'],'entry_px':p['entry_price']}
                for p in response['items']]

    def _get_local_timestamp(self) -> int:
        """Get local system timestamp in milliseconds."""
        return int(time.time() * 1000)


    def _get_timestamp(self) -> int:
        """Get Binance-aligned timestamp in milliseconds."""
        return self._get_local_timestamp() + self._timestamp_offset_ms


    def _sync_server_time(self, force: bool = False) -> int:
        """
        Sync local timestamp offset against Binance server time.

        Uses the midpoint between request start/end to reduce the impact of
        network latency on the offset estimate.
        """
        now = time.time()
        if not force and self._server_time_synced_at and (
            now - self._server_time_synced_at
        ) < self.SERVER_TIME_SYNC_TTL_SECONDS:
            return self._timestamp_offset_ms

        url = f"{self.MARKET_BASE_URL}/fapi/v1/time"
        request_start_ms = self._get_local_timestamp()
        response = self.session.get(url, timeout=min(5,self.timeout), allow_redirects=False)
        request_end_ms = self._get_local_timestamp()
        response.raise_for_status()

        payload = response.json()
        server_time_ms = int(payload["serverTime"])
        midpoint_ms = (request_start_ms + request_end_ms) // 2

        self._timestamp_offset_ms = server_time_ms - midpoint_ms
        self._server_time_synced_at = time.time()

        logger.debug(
            "[BINANCE] Synced server time offset: %sms (round trip %sms)",
            self._timestamp_offset_ms,
            request_end_ms - request_start_ms,
        )
        return self._timestamp_offset_ms


    def _sign(self, params: Dict[str, Any]) -> str:
        """
        Generate HMAC SHA256 signature for request parameters.

        Args:
            params: Request parameters dict

        Returns:
            Hex-encoded signature string
        """
        query_string = urlencode(params)
        signature = hmac.new(
            self.secret_key.encode('utf-8'),
            query_string.encode('utf-8'),
            hashlib.sha256
        ).hexdigest()
        return signature


    def _prepare_signed_params(self, params: Dict[str, Any]) -> Dict[str, Any]:
        """Build a fresh signed params dict with Binance-aligned timestamp."""
        signed_params = dict(params)
        signed_params["timestamp"] = self._get_timestamp()
        signed_params["recvWindow"] = self.DEFAULT_RECV_WINDOW
        signed_params["signature"] = self._sign(signed_params)
        return signed_params


    def _is_timestamp_error(self, error_code: Any, error_msg: Any) -> bool:
        """Return True when Binance rejects the request due to timestamp drift."""
        return str(error_code) == "-1021" or "recvWindow" in str(error_msg)


    def _request(
        self,
        method: str,
        endpoint: str,
        params: Optional[Dict[str, Any]] = None,
        signed: bool = False
    ) -> Dict[str, Any]:
        """
        Make HTTP request to Binance API.

        Args:
            method: HTTP method ('GET' or 'POST')
            endpoint: API endpoint path
            params: Request parameters
            signed: Whether to sign the request

        Returns:
            JSON response as dict

        Raises:
            Exception: On API error
        """
        method = method.upper()
        writing = method != 'GET'
        if writing:
            allowed = {
                ('POST','/papi/v1/um/leverage'),
                ('POST','/papi/v1/um/order'),
                ('POST','/papi/v1/um/algo/order'),
                ('DELETE','/papi/v1/um/algo/order'),
            }
            if (method,endpoint) not in allowed or not signed:
                raise ValueError('ADAPTIVE_TRANSPORT_ENDPOINT_NOT_ALLOWED')
            reducing = method == 'DELETE' or str((params or {}).get('reduceOnly','false')).lower()=='true'
            if endpoint.endswith('/algo/order') and method == 'POST' and not reducing:
                raise ValueError('LIVE_PROTECTION_MUST_REDUCE')
        if endpoint.startswith("/fapi/") or endpoint.startswith("/futures/"):
            request_base_url = self.MARKET_BASE_URL
        elif endpoint.startswith("/sapi/") or endpoint.startswith("/api/"):
            request_base_url = self.SPOT_BASE_URL
        else:
            request_base_url = self.PORTFOLIO_BASE_URL
        url = f"{request_base_url}{endpoint}"
        base_params = dict(params or {})
        max_attempts = 2 if signed and not writing else 1

        for attempt in range(max_attempts):
            request_params = dict(base_params)

            try:
                if signed:
                    self._sync_server_time(force=(attempt > 0))
                    request_params = self._prepare_signed_params(request_params)

                if writing:
                    self.guard(closing=reducing)
                if method == "GET":
                    response = self.session.get(url, params=request_params, timeout=self.timeout, allow_redirects=False)
                elif method == "DELETE":
                    response = self.session.delete(url, params=request_params, timeout=self.timeout, allow_redirects=False)
                else:
                    response = self.session.post(url, data=request_params, timeout=self.timeout, allow_redirects=False)

                # Log rate limit info and save to instance
                used_weight = response.headers.get("X-MBX-USED-WEIGHT-1M", "0")
                try:
                    self._last_used_weight = int(used_weight)
                except (ValueError, TypeError):
                    pass
                logger.debug(f"[BINANCE] {method} {endpoint} - Weight: {used_weight}/{self._weight_cap}")

                if response.status_code != 200:
                    try:
                        error_data = response.json() if response.text else {}
                    except ValueError:
                        error_data = {}

                    error_code = error_data.get("code", response.status_code)
                    error_msg = error_data.get("msg", response.text)

                    if signed and not writing and attempt == 0 and self._is_timestamp_error(error_code, error_msg):
                        logger.warning(
                            "[BINANCE] Timestamp drift detected for %s %s, syncing server time and retrying once",
                            method,
                            endpoint,
                        )
                        self._server_time_synced_at = 0.0
                        continue

                    logger.error("[BINANCE] API Error %s at %s", error_code, endpoint)
                    raise BinanceAPIError(error_code, endpoint)

                return response.json()

            except requests.exceptions.RequestException as e:
                logger.error("[BINANCE] Request failed at %s (%s)", endpoint, type(e).__name__)
                raise

        raise RuntimeError(f"Binance request retry loop exited unexpectedly: {method} {endpoint}")


    def _get_exchange_info(self) -> Dict[str, Any]:
        """
        Get exchange info with caching.

        Returns:
            Exchange info dict with symbols and filters
        """
        now = time.time()
        if self._exchange_info_cache and (now - self._exchange_info_timestamp) < self._cache_ttl:
            return self._exchange_info_cache

        self._exchange_info_cache = self._request("GET", "/fapi/v1/exchangeInfo")
        self._exchange_info_timestamp = now
        return self._exchange_info_cache


    def _get_symbol_info(self, symbol: str) -> Optional[Dict[str, Any]]:
        """
        Get symbol-specific info including precision filters.

        Args:
            symbol: Trading pair symbol (e.g., 'BTCUSDT')

        Returns:
            Symbol info dict or None if not found
        """
        exchange_info = self._get_exchange_info()
        for sym_info in exchange_info.get("symbols", []):
            if sym_info["symbol"] == symbol:
                return sym_info
        return None


    def _get_precision(self, symbol: str) -> Dict[str, Any]:
        """
        Get price and quantity precision for a symbol.

        Args:
            symbol: Trading pair symbol (e.g., 'BTCUSDT')

        Returns:
            Dict with tick_size, step_size, min_qty, min_notional
        """
        sym_info = self._get_symbol_info(symbol)
        return self.precision_from_symbol(sym_info)


    @staticmethod
    def precision_from_symbol(sym_info):
        if not sym_info or sym_info.get("status") != "TRADING":
            raise ValueError('LIVE_EXCHANGE_PRECISION_UNAVAILABLE')
        result = {}

        for f in sym_info.get("filters", []):
            if f["filterType"] == "PRICE_FILTER":
                result["tick_size"] = Decimal(f["tickSize"])
            elif f["filterType"] == "LOT_SIZE":
                result["step_size"] = Decimal(f["stepSize"])
                result["min_qty"] = Decimal(f["minQty"])
            elif f["filterType"] == "MIN_NOTIONAL":
                result["min_notional"] = Decimal(f["notional"])

        if not {'tick_size','step_size','min_qty','min_notional'} <= result.keys() or any(v<=0 or not v.is_finite() for v in result.values()):
            raise ValueError('LIVE_EXCHANGE_PRECISION_UNAVAILABLE')
        return result


    def _round_price(self, price: float, tick_size: Decimal) -> Decimal:
        """Round price to tick size."""
        price_dec = Decimal(str(price))
        return (price_dec / tick_size).quantize(Decimal("1"), rounding=ROUND_DOWN) * tick_size


    def _round_quantity(self, quantity: float, step_size: Decimal) -> Decimal:
        """Round quantity to step size."""
        qty_dec = Decimal(str(quantity))
        return (qty_dec / step_size).quantize(Decimal("1"), rounding=ROUND_DOWN) * step_size


    def _to_binance_symbol(self, symbol: str) -> str:
        """
        Convert internal symbol to Binance format.

        Args:
            symbol: Internal symbol (e.g., 'BTC' or 'BTCUSDT')

        Returns:
            Binance symbol (e.g., 'BTCUSDT')
        """
        if getattr(self,'native_symbol',None):
            if symbol!=self.native_symbol:
                raise ValueError('LIVE_NATIVE_SYMBOL_MISMATCH')
            return symbol
        symbol = symbol.upper()
        if not symbol.endswith("USDT"):
            symbol = f"{symbol}USDT"
        return symbol


    def _to_internal_symbol(self, binance_symbol: str) -> str:
        """
        Convert Binance symbol to internal format.

        Args:
            binance_symbol: Binance symbol (e.g., 'BTCUSDT')

        Returns:
            Internal symbol (e.g., 'BTC')
        """
        if binance_symbol.endswith("USDT"):
            return binance_symbol[:-4]
        return binance_symbol


    def get_account(self) -> Dict[str, Any]:
        """
        Get full account information including balances and positions.

        Returns:
            Account info dict with assets and positions arrays
        """
        return self._request("GET", "/papi/v1/account", signed=True)


    def get_api_permissions(self) -> Dict[str, Any]:
        """Return API-key restrictions from Binance's account API."""
        return self._request("GET", "/sapi/v1/account/apiRestrictions", signed=True)


    def get_um_account_config(self) -> Dict[str, Any]:
        """Return Portfolio Margin USD-M Futures account configuration."""
        return self._request("GET", "/papi/v1/um/accountConfig", signed=True)


    def get_um_account(self) -> Dict[str, Any]:
        """Return Portfolio Margin USD-M assets and positions."""
        return self._request("GET", "/papi/v2/um/account", signed=True)


    def validate_portfolio_margin_access(self) -> Dict[str, Any]:
        """Verify both Portfolio Margin account access and trading permission."""
        permissions = self.get_api_permissions()
        if not permissions.get("enableReading"):
            raise ValueError("Binance API key does not have reading permission")
        if not permissions.get("enablePortfolioMarginTrading"):
            raise ValueError("Binance API key does not have Portfolio Margin trading permission")
        account = self.get_account()
        if account.get("accountStatus") not in (None, "NORMAL"):
            raise ValueError(f"Portfolio Margin account status is {account.get('accountStatus')}")
        um_config = self.get_um_account_config()
        if not um_config.get("canTrade"):
            raise ValueError("Portfolio Margin USD-M Futures trading is not enabled for this API key")
        um_account = self.get_um_account()
        return {
            "permissions": permissions,
            "account": account,
            "um_account_config": um_config,
            "um_account": um_account,
        }


    def get_balance(
        self,
        account: Optional[Dict[str, Any]] = None,
        um_account: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """
        Get account balance summary.

        Returns:
            Dict with balance fields mapped to unified format:
            - total_equity: Total wallet balance + unrealized PnL
            - available_balance: Available for trading
            - used_margin: Total initial margin
            - maintenance_margin: Total maintenance margin
            - unrealized_pnl: Total unrealized profit
            - margin_usage_percent: Margin usage percentage
        """
        account = account or self.get_account()
        um_account = um_account or self.get_um_account()

        total_equity = float(account.get("accountEquity", 0) or 0)
        used_margin = float(account.get("accountInitialMargin", 0) or 0)
        unrealized_pnl = sum(
            float(position.get("unrealizedProfit", 0) or 0)
            for position in um_account.get("positions", [])
        )
        margin_usage_percent = (used_margin / total_equity * 100) if total_equity > 0 else 0.0

        return {
            "environment": self.environment,
            "total_equity": total_equity,
            "available_balance": float(account.get("totalAvailableBalance", 0) or 0),
            "used_margin": used_margin,
            "maintenance_margin": float(account.get("accountMaintMargin", 0) or 0),
            "unrealized_pnl": unrealized_pnl,
            "total_wallet_balance": total_equity - unrealized_pnl,
            "margin_usage_percent": round(margin_usage_percent, 1),
            "timestamp": self._get_timestamp(),
            "source": "live"
        }


    def set_leverage(self, symbol: str, leverage: int) -> Dict[str, Any]:
        """
        Set leverage for a symbol.

        Args:
            symbol: Trading pair (e.g., 'BTC' or 'BTCUSDT')
            leverage: Target leverage (1-125, depends on symbol)

        Returns:
            Dict with leverage and maxNotionalValue
        """
        binance_symbol = self._to_binance_symbol(symbol)
        params = {
            "symbol": binance_symbol,
            "leverage": leverage
        }

        result = self._request("POST", "/papi/v1/um/leverage", params, signed=True)
        logger.info(f"[BINANCE] Set leverage for {binance_symbol}: {leverage}x")
        return result


    def _confirm_um_order_response(
        self,
        symbol: str,
        response: Dict[str, Any],
        client_order_id: str,
        *,
        require_final: bool,
    ) -> Dict[str, Any]:
        """Resolve an ACK or ambiguous response without submitting a second order."""
        order_id = response.get("orderId") if isinstance(response, dict) else None
        terminal = {"FILLED", "CANCELED", "EXPIRED", "EXPIRED_IN_MATCH", "REJECTED"}

        def confirmed(order: Dict[str, Any]) -> bool:
            if not isinstance(order, dict):
                return False
            if order.get('clientOrderId')!=client_order_id or order.get('symbol')!=self._to_binance_symbol(symbol):
                return False
            status = str(order.get("status") or "").upper()
            if not status or order.get("executedQty") is None:
                return False
            return not require_final or status in terminal

        if confirmed(response):
            return response

        last_error = None
        for attempt in range(3):
            try:
                queried = self.get_order(
                    symbol,
                    order_id=order_id,
                    client_order_id=None if order_id else client_order_id,
                )
                order_id = queried.get("orderId") or order_id
                if confirmed(queried):
                    return queried
            except Exception as exc:
                last_error = exc
            if attempt < 2:
                time.sleep(0.2)

        detail = f": {type(last_error).__name__}" if last_error else ""
        raise BinanceOrderStateUnknown(
            f"Binance order state could not be confirmed after submission{detail}",
            order_id=order_id,
            client_order_id=client_order_id,
        )


    @staticmethod
    def ioc_parameters(binance_symbol, side, quantity, price, precision, reduce_only, client_order_id):
        """Pure native IOC request construction shared by the transport and EQ-19."""
        if not client_order_id or side.upper() not in ('BUY','SELL'):
            raise ValueError('LIVE_DURABLE_CLIENT_ID_REQUIRED')
        rounded_qty = (decimal(quantity)/precision["step_size"]).quantize(Decimal("1"), rounding=ROUND_DOWN)*precision["step_size"]

        # Validate minimum quantity
        if rounded_qty < precision["min_qty"]:
            raise ValueError(
                f"Quantity {rounded_qty} below minimum {precision['min_qty']} for {binance_symbol}"
            )

        # Build order params
        params = {
            "symbol": binance_symbol,
            "side": side.upper(),
            "type": "LIMIT",
            "quantity": str(rounded_qty),
            # ACK is the PAPI default and does not establish a fill.  RESULT
            # returns the final state for MARKET and IOC/FOK LIMIT orders.
            "newOrderRespType": "RESULT",
            # Reuse the original durable journal client ID.
            "newClientOrderId": client_order_id
        }

        if reduce_only:
            params["reduceOnly"] = "true"

        if price is None:
            raise ValueError("Price required for LIMIT orders")
        bound=decimal(price)
        tick=precision['tick_size']
        # Buy maximum and sell minimum must not exceed approved slippage.
        rounded_price=(bound/tick).quantize(Decimal('1'),
            rounding=ROUND_DOWN if side.upper()=='BUY' else ROUND_UP)*tick
        params["price"] = str(rounded_price)
        if rounded_price<=0 or (not reduce_only and rounded_price*rounded_qty<precision['min_notional']):
            raise ValueError('LIVE_ORDER_BELOW_EXCHANGE_PRECISION')
        params["timeInForce"] = "IOC"

        return params


    def place_order(
        self,
        symbol: str,
        side: str,
        quantity: float,
        order_type: str = "MARKET",
        price: Optional[float] = None,
        time_in_force: str = "GTC",
        reduce_only: bool = False,
        leverage: Optional[int] = None,
        client_order_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Place an order on Binance Futures.

        Args:
            symbol: Trading pair (e.g., 'BTC')
            side: 'BUY' or 'SELL'
            quantity: Order quantity
            order_type: 'MARKET' or 'LIMIT'
            price: Limit price (required for LIMIT orders)
            time_in_force: 'GTC', 'IOC', 'FOK', 'GTX'
            reduce_only: Only reduce position
            leverage: Set leverage before order (optional)

        Returns:
            Order result dict with orderId, status, etc.
        """
        if not client_order_id or side.upper() not in ('BUY','SELL'):
            raise ValueError('LIVE_DURABLE_CLIENT_ID_REQUIRED')
        if order_type.upper() != 'LIMIT' or time_in_force.upper() != 'IOC':
            raise ValueError('LIVE_IOC_ORDER_REQUIRED')
        binance_symbol = self._to_binance_symbol(symbol)

        params = self.ioc_parameters(binance_symbol,side,quantity,price,
            self._get_precision(binance_symbol),reduce_only,client_order_id)
        return self.submit_ioc(symbol,params,leverage=leverage)

    def submit_ioc(self,symbol,params,*,leverage=None):
        """Send the existing normalized IOC request exactly once."""
        binance_symbol=self._to_binance_symbol(symbol)
        if params['symbol']!=binance_symbol:
            raise ValueError('LIVE_NATIVE_SYMBOL_MISMATCH')
        rounded_qty=decimal(params['quantity'])
        side=params['side'];order_type=params['type'];time_in_force=params['timeInForce']
        reduce_only=str(params.get('reduceOnly','false')).lower()=='true'
        if leverage and not reduce_only:
            if int(self.set_leverage(symbol,leverage)['leverage'])!=leverage:
                raise ValueError('LIVE_LEVERAGE_NOT_CONFIRMED')
        try:
            result = self._request("POST", "/papi/v1/um/order", params, signed=True)
        except requests.exceptions.RequestException:
            # A timed-out POST may have reached Binance.  Never resubmit it;
            # query the original client ID before deciding whether it filled.
            result = {}
        except Exception as e:
            error_str = str(e)
            if "-4061" in error_str:
                raise Exception(
                    "Position mode mismatch: Your Binance account uses Hedge Mode (dual position). "
                    "Please switch to One-way Mode: Binance App → Futures → Settings → Position Mode → One-way Mode"
                )
            if any(marker in error_str for marker in ("-1006", "-1007", "Unknown error", "unknown execution status")):
                # Binance explicitly marks these outcomes as unknown.  The
                # order may already exist even though the HTTP call failed.
                result = {}
            else:
                raise

        result = self._confirm_um_order_response(
            symbol,
            result,
            params["newClientOrderId"],
            require_final=order_type.upper() == "MARKET"
            or time_in_force.upper() in {"IOC", "FOK"},
        )

        logger.info(
            f"[BINANCE] Order placed: {side} {rounded_qty} {binance_symbol} "
            f"@ {order_type} - Status: {result.get('status')}"
        )

        return {
            "order_id": result.get("orderId"),
            "client_order_id": result.get("clientOrderId") or params["newClientOrderId"],
            "symbol": symbol,
            "side": side,
            "type": order_type,
            "quantity": float(rounded_qty),
            "price": float(result.get("price", 0)),
            "avg_price": float(result.get("avgPrice", 0)),
            "executed_qty": str(decimal(result["executedQty"])),
            "status": result.get("status"),
            "time_in_force": result.get("timeInForce"),
            "reduce_only": result.get("reduceOnly", False),
            "environment": self.environment,
            "raw_response": result
        }


    def place_stop_order(
        self,
        symbol: str,
        side: str,
        quantity: float,
        stop_price: float,
        order_type: str = "STOP_MARKET",
        reduce_only: bool = True,
        working_type: str = "MARK_PRICE",
        client_algo_id: Optional[str] = None,
        price: Optional[float] = None
    ) -> Dict[str, Any]:
        """
        Place a stop-loss or take-profit order using Algo Order API.

        Binance Portfolio Margin conditional orders use the PAPI Algo Service.
        This method uses /papi/v1/um/algo/order.

        Args:
            symbol: Trading pair (e.g., 'BTC')
            side: 'BUY' or 'SELL'
            quantity: Order quantity
            stop_price: Trigger price
            order_type: 'STOP_MARKET', 'TAKE_PROFIT_MARKET', 'STOP', or 'TAKE_PROFIT'
            reduce_only: Only reduce position (default True for SL/TP)
            working_type: 'MARK_PRICE' or 'CONTRACT_PRICE'
            client_algo_id: Custom ID for order association (e.g., 'TP_123' or 'SL_123')
            price: Limit price for STOP/TAKE_PROFIT orders (required for limit types)

        Returns:
            Order result dict with algo_id for tracking
        """
        if not reduce_only or not client_algo_id:
            raise ValueError('LIVE_PROTECTION_IDENTITY_REQUIRED')
        binance_symbol = self._to_binance_symbol(symbol)
        precision = self._get_precision(binance_symbol)

        rounded_qty = self._round_quantity(quantity, precision["step_size"])
        rounded_stop = self._round_price(stop_price, precision["tick_size"])

        if rounded_qty<=0 or rounded_stop<=0:
            raise ValueError('LIVE_ORDER_BELOW_EXCHANGE_PRECISION')
        params = {
            "symbol": binance_symbol,
            "side": side.upper(),
            "type": order_type.upper(),
            "algoType": "CONDITIONAL",
            "quantity": str(rounded_qty),
            "triggerPrice": str(rounded_stop),
            "workingType": working_type,
        }

        # For limit-type orders (STOP, TAKE_PROFIT), price is required
        # Default to trigger price if not specified (方案B: price = triggerPrice)
        if order_type.upper() in ("STOP", "TAKE_PROFIT"):
            limit_price = price if price else stop_price
            rounded_price = self._round_price(limit_price, precision["tick_size"])
            params["price"] = str(rounded_price)
            params["timeInForce"] = "GTC"

        if client_algo_id:
            params["clientAlgoId"] = client_algo_id

        if reduce_only:
            params["reduceOnly"] = "true"

        result = self._request("POST", "/papi/v1/um/algo/order", params, signed=True)

        logger.info(
            f"[BINANCE] Algo order placed: {order_type} {side} {rounded_qty} "
            f"{binance_symbol} trigger@{rounded_stop} algoId={result.get('algoId')}"
        )

        return {
            "algo_id": result.get("algoId"),
            "client_algo_id": result.get("clientAlgoId"),
            "symbol": symbol,
            "side": side,
            "type": order_type,
            "quantity": float(rounded_qty),
            "trigger_price": float(rounded_stop),
            "status": result.get("algoStatus"),
            "working_type": working_type,
            "reduce_only": reduce_only,
            "environment": self.environment,
            "raw_response": result
        }


    def get_open_algo_orders(self, symbol: Optional[str] = None) -> List[Dict[str, Any]]:
        """
        Get all open Algo orders (TP/SL conditional orders).

        Args:
            symbol: Optional symbol filter

        Returns:
            List of open algo orders
        """
        params = {}
        if symbol:
            params["symbol"] = self._to_binance_symbol(symbol)

        result = self._request("GET", "/papi/v1/um/algo/openAlgoOrders", params, signed=True)
        rows = result.get('orders') if isinstance(result, dict) else result
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise RuntimeError('Binance open protection state is unavailable')
        return rows


    def cancel_algo_order(self, symbol: str, algo_id: int) -> Dict[str, Any]:
        """
        Cancel a specific Algo order.

        Args:
            symbol: Trading pair
            algo_id: Algo order ID

        Returns:
            Cancellation result
        """
        binance_symbol = self._to_binance_symbol(symbol)
        params = {"algoId": algo_id}
        result = self._request("DELETE", "/papi/v1/um/algo/order", params, signed=True)
        logger.info(f"[BINANCE] Algo order {algo_id} cancelled for {binance_symbol}")
        return result


    def get_order(
        self,
        symbol: str,
        order_id: Optional[int] = None,
        client_order_id: Optional[str] = None
    ) -> Dict[str, Any]:
        """Query a specific order by ID."""
        binance_symbol = self._to_binance_symbol(symbol)
        params = {"symbol": binance_symbol}

        if order_id:
            params["orderId"] = order_id
        elif client_order_id:
            params["origClientOrderId"] = client_order_id
        else:
            raise ValueError("Either order_id or client_order_id required")

        return self._request("GET", "/papi/v1/um/order", params, signed=True)


    def get_mark_price(self, symbol: str) -> float:
        """Get current mark price for a symbol."""
        binance_symbol = self._to_binance_symbol(symbol)
        result = self._request("GET", "/fapi/v1/premiumIndex", {"symbol": binance_symbol})
        return float(result.get("markPrice", 0))


    def replace_position_protection(
        self,
        symbol: str,
        stop_loss_price: float,
        take_profit_price: Optional[float] = None,
        *,
        position_size: Optional[float] = None,
        is_long: Optional[bool] = None,
        protection_link_id: Optional[str] = None,
        remove_take_profit: bool = False,
        minimum_take_profit_distance: Optional[float] = None,
        audit_take_profit_distance: Optional[float] = None,
        allowed_protection_ids: Optional[set[str]] = None,
    ) -> Dict[str, Any]:
        redis = market_redis()
        if redis is None:
            raise ValueError('LIVE_PROTECTION_LEASE_UNAVAILABLE')
        wallet = self.capital_identity
        lease = redis.lock(f'binance-protection:{wallet}:{self._to_binance_symbol(symbol)}',
                           timeout=180, blocking_timeout=0)
        if not lease.acquire(blocking=False):
            raise RuntimeError('Position protection is already changing or its lock is unavailable')
        try:
            return self._replace_position_protection(symbol, stop_loss_price, take_profit_price,
                position_size=position_size, is_long=is_long, protection_link_id=protection_link_id,
                remove_take_profit=remove_take_profit, _redis=redis, _lease=lease, _wallet=wallet,
                minimum_take_profit_distance=minimum_take_profit_distance,
                audit_take_profit_distance=audit_take_profit_distance,
                allowed_protection_ids=allowed_protection_ids)
        finally:
            if lease.owned():
                lease.release()


    def _replace_position_protection(self, symbol, stop_loss_price, take_profit_price=None, *,
            position_size=None, is_long=None, protection_link_id=None, remove_take_profit=False,
            _redis=None, _lease=None, _wallet=None,
            minimum_take_profit_distance=None, audit_take_profit_distance=None, allowed_protection_ids=None):
        """Confirm replacement protection before cancelling old orders.

        Stable client IDs and observation before submission make recovery safe.
        An unknown POST is never blindly submitted a second time.
        """
        import hashlib
        if not stop_loss_price or stop_loss_price <= 0:
            raise ValueError('A positive stop_loss_price is required')
        if remove_take_profit:
            raise ValueError('Removing take-profit while retaining a position is unsupported')
        # Caller estimates are not authoritative after fills or partial closes.
        position = next((item for item in self.get_positions()
            if str(item.get('symbol') or item.get('coin') or '').upper() == symbol.upper()
            and abs(float(item.get('szi', 0) or 0)) > 0), None)
        if not position:
            raise ValueError(f'No open {symbol} position to protect')
        signed_size = float(position['szi'])
        if (position_size is None or decimal(position_size)!=abs(decimal(position['szi']))
                or is_long is None or is_long!=(signed_size>0)):
            raise ValueError('LIVE_PROTECTION_POSITION_CHANGED')
        protected_size, close_side = abs(signed_size), 'SELL' if signed_size > 0 else 'BUY'
        old_orders = list(self.get_open_algo_orders(symbol=symbol))

        def protective(item):
            kind = str(item.get('type') or item.get('orderType') or '').upper()
            return (str(item.get('side') or '').upper() == close_side
                and str(item.get('reduceOnly')).lower() == 'true'
                and ('STOP' in kind or 'TAKE_PROFIT' in kind))

        if any(str(item.get('reduceOnly')).lower()=='true' and not protective(item) for item in old_orders):
            raise ValueError('LIVE_EXTERNAL_PROTECTION_CONFLICT')
        old_orders = [item for item in old_orders if protective(item)]
        if not take_profit_price:
            # A move-stop may preserve a known exchange target, never invent one.
            targets = {float(item.get('triggerPrice') or item.get('stopPrice') or 0)
                for item in old_orders if 'TAKE_PROFIT' in str(item.get('type') or item.get('orderType') or '')}
            targets.discard(0)
            if len(targets) != 1:
                raise ValueError('A valid unambiguous take_profit_price is required')
            take_profit_price = targets.pop()
        if take_profit_price <= 0:
            raise ValueError('A positive take_profit_price is required')
        import math
        if not all(math.isfinite(float(v)) and float(v) > 0
                   for v in (protected_size, stop_loss_price, take_profit_price)):
            raise ValueError('Position size and protection prices must be finite and positive')
        precision = self._get_precision(self._to_binance_symbol(symbol))
        rounded_size=self._round_quantity(protected_size, precision['step_size'])
        if rounded_size!=abs(decimal(position['szi'])):
            raise ValueError('LIVE_PROTECTION_QUANTITY_PRECISION_MISMATCH')
        protected_size=float(rounded_size)
        stop_loss_price = float(self._round_price(stop_loss_price, precision['tick_size']))
        take_profit_price = float(self._round_price(take_profit_price, precision['tick_size']))
        if min(protected_size, stop_loss_price, take_profit_price) <= 0:
            raise ValueError('Protection is below exchange precision')
        # A deliberate target edit must pass before cancelling any old protection.
        from services.trading_risk_engine import require_take_profit_distance, take_profit_check
        entry_reference = position.get('entry_px', position.get('entryPx', position.get('avg_cost')))
        if minimum_take_profit_distance is not None:
            require_take_profit_distance(entry_reference, take_profit_price, signed_size > 0,
                                         minimum_take_profit_distance)
        identity = f'{symbol}:{close_side}:{protected_size}:{stop_loss_price}:{take_profit_price}:{protection_link_id or ""}'
        link = hashlib.sha256(identity.encode()).hexdigest()[:24]
        if allowed_protection_ids is None:
            raise ValueError('LIVE_PROTECTION_OWNERSHIP_REQUIRED')
        if any(
            str(item.get('algoId')) not in allowed_protection_ids
            and item.get('clientAlgoId') not in {f'SL_{link}', f'TP_{link}'}
            for item in old_orders
        ):
            raise ValueError('LIVE_EXTERNAL_PROTECTION_CONFLICT')
        result = {'status': 'error', 'sl_order_id': None, 'tp_order_id': None,
            'errors': [], 'cancelled_algo_order_ids': [], 'protection_link_id': link}
        if audit_take_profit_distance is not None:
            # After a fill protection is mandatory, even if actual average cost drifted.
            result['take_profit_check'] = take_profit_check(entry_reference, take_profit_price,
                signed_size > 0, audit_take_profit_distance)

        def matches(item, trigger, kind):
            return (str(item.get('type') or item.get('orderType') or '').upper() == kind
                and abs(float(item.get('quantity') or item.get('origQty') or 0)-protected_size) < 1e-10
                and abs(float(item.get('triggerPrice') or item.get('stopPrice') or 0)-trigger) <= 1e-8)

        sl = [item for item in old_orders if matches(item, stop_loss_price, 'STOP_MARKET')]
        tp = [item for item in old_orders if matches(item, take_profit_price, 'TAKE_PROFIT_MARKET')]
        # Economics, not the previous cycle's link ID, determine safe reuse.
        if len(old_orders) == 2 and len(sl) == len(tp) == 1:
            result.update(status='protected', sl_order_id=sl[0]['algoId'], tp_order_id=tp[0]['algoId'],
                stop_loss_trigger=str(stop_loss_price),take_profit_trigger=str(take_profit_price))
            return result
        # Preserve old protection until both replacements are confirmed.
        confirmed=old_orders
        for prefix, trigger, kind, key in (
            ('SL', stop_loss_price, 'STOP_MARKET', 'sl_order_id'),
            ('TP', take_profit_price, 'TAKE_PROFIT_MARKET', 'tp_order_id')):
            existing = next((item for item in confirmed if item.get('clientAlgoId') == f'{prefix}_{link}'
                and matches(item, trigger, kind)), None)
            if existing:
                result[key] = existing['algoId']
                continue
            marker = f'binance:protection:submission:{_wallet}:{prefix}_{link}'
            if not _lease.owned():
                raise RuntimeError('Protection lease lost')
            if not _redis.set(marker, 'unconfirmed', nx=True):
                raise BinanceOrderStateUnknown('Previous protection POST is unconfirmed; no duplicate submission',
                    client_order_id=f'{prefix}_{link}')
            try:
                accepted = self.place_stop_order(symbol=symbol, side=close_side, quantity=protected_size,
                    stop_price=trigger, order_type=kind, reduce_only=True, client_algo_id=f'{prefix}_{link}')
            except Exception as exc:
                # Never repeat a POST after timeout. Query by its stable client identity.
                try:
                    observed = self.get_open_algo_orders(symbol=symbol)
                except Exception as query_error:
                    raise BinanceOrderStateUnknown('Protection POST and subsequent query are unconfirmed',
                        client_order_id=f'{prefix}_{link}') from query_error
                found = next((item for item in observed if item.get('clientAlgoId') == f'{prefix}_{link}'
                    and matches(item, trigger, kind)), None)
                if not found:
                    raise BinanceOrderStateUnknown('Protection submission unconfirmed; query before recovery',
                        client_order_id=f'{prefix}_{link}') from exc
                accepted = {'algo_id': found['algoId'], 'status': 'NEW'}
            if not accepted.get('algo_id') or str(accepted.get('status')).upper() not in {'NEW', 'PENDING_NEW'}:
                raise BinanceOrderStateUnknown('Replacement protection acceptance is unconfirmed',
                    client_order_id=f'{prefix}_{link}')
            result[key] = accepted['algo_id']
            result['raw_' + prefix.lower() + '_order'] = accepted
        try:
            final = [item for item in self.get_open_algo_orders(symbol=symbol) if protective(item)]
        except Exception as query_error:
            raise BinanceOrderStateUnknown('Protection pair observation is unavailable') from query_error
        expected={str(result['sl_order_id']),str(result['tp_order_id'])}
        if not (any(str(item['algoId'])==str(result['sl_order_id']) and matches(item,stop_loss_price,'STOP_MARKET') for item in final)
                and any(str(item['algoId'])==str(result['tp_order_id']) and matches(item,take_profit_price,'TAKE_PROFIT_MARKET') for item in final)):
            raise BinanceOrderStateUnknown('Full-position protection pair could not be confirmed')
        current=next((item for item in self.get_positions() if item['symbol']==symbol),None)
        if not current or decimal(current['szi'])!=decimal(position['szi']):
            raise BinanceOrderStateUnknown('Position changed before protection replacement')
        for item in final:
            oid=str(item['algoId'])
            if oid in expected:
                continue
            if oid not in allowed_protection_ids and item.get('clientAlgoId') not in {f'SL_{link}',f'TP_{link}'}:
                raise ValueError('LIVE_EXTERNAL_PROTECTION_CONFLICT')
            if not _lease.owned():
                raise ValueError('LIVE_PROTECTION_LEASE_LOST')
            self.cancel_algo_order(symbol,int(oid))
            result['cancelled_algo_order_ids'].append(int(oid))
        final=[item for item in self.get_open_algo_orders(symbol=symbol) if protective(item)]
        if len(final)!=2 or {str(item['algoId']) for item in final}!=expected:
            raise BinanceOrderStateUnknown('Old protection cancellation is unconfirmed')
        if not _lease.owned():
            raise ValueError('LIVE_PROTECTION_LEASE_LOST')
        current=next((item for item in self.get_positions() if item['symbol']==symbol),None)
        if not current or decimal(current['szi'])!=decimal(position['szi']):
            raise BinanceOrderStateUnknown('Protected position changed before final confirmation')
        for prefix in ('SL', 'TP'):
            _redis.delete(f'binance:protection:submission:{_wallet}:{prefix}_{link}')
        result.update(status='protected',stop_loss_trigger=str(stop_loss_price),take_profit_trigger=str(take_profit_price))
        return result


    def get_income_history(
        self,
        income_type: Optional[str] = None,
        start_time: Optional[int] = None,
        end_time: Optional[int] = None,
        limit: int = 1000
    ) -> List[Dict[str, Any]]:
        """
        Get income history including realized PnL, funding fees, commissions.

        Args:
            income_type: Filter by type (REALIZED_PNL, FUNDING_FEE, COMMISSION, etc.)
            start_time: Start timestamp in ms
            end_time: End timestamp in ms
            limit: Max records (default 1000)

        Returns:
            List of income records
        """
        params = {"limit": limit}
        if income_type:
            params["incomeType"] = income_type
        if start_time:
            params["startTime"] = start_time
        if end_time:
            params["endTime"] = end_time

        return self._request("GET", "/papi/v1/um/income", params, signed=True)
