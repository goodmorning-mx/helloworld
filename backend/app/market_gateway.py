from __future__ import annotations

import asyncio
import json
import inspect
import logging
import time
from collections import defaultdict
from typing import Any, Awaitable, Callable

from fastapi import WebSocket, WebSocketDisconnect
from websockets.asyncio.client import connect
import httpx

logger = logging.getLogger("helloworld.market_gateway")
SUPPORTED_INTERVALS = ("1m", "3m", "5m", "15m")
MARK_PRICE_MAX_AGE_MS = 5_000
CANDLE_CACHE_RETENTION_SECONDS = 48 * 60 * 60


class BinanceMarketGateway:
    """One shared Binance Futures stream per symbol with an in-memory cache."""

    def __init__(self, *, max_cached_symbols: int = 100, max_bars_per_interval: int = 1500, retention_seconds: int = CANDLE_CACHE_RETENTION_SECONDS) -> None:
        self._bars: dict[str, dict[str, list[dict[str, Any]]]] = defaultdict(lambda: defaultdict(list))
        self._bar_updated_at: dict[str, float] = {}
        self.max_cached_symbols = max(1, int(max_cached_symbols))
        self.max_bars_per_interval = max(1, int(max_bars_per_interval))
        self.retention_seconds = max(60, int(retention_seconds))
        self._clients: dict[str, set[WebSocket]] = defaultdict(set)
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._last_event_ms: dict[str, int] = {}
        self._last_mark_ws_event_ms: dict[str, int] = {}
        self._connected_at_ms: dict[str, int] = {}
        self._sockets: dict[str, Any] = {}
        self._latest_prices: dict[str, dict[str, Any]] = {}
        self._listeners: dict[str, set[Callable[[dict[str, Any]], Awaitable[None] | None]]] = defaultdict(set)
        self._listener_tasks: set[asyncio.Task[None]] = set()
        self._lock = asyncio.Lock()
        self._history_service: Any = None

    def set_history_service(self, service: Any) -> None:
        """Attach the canonical REST history hydrator used by all market consumers."""
        self._history_service = service

    @staticmethod
    def _symbol(symbol: str) -> str:
        return symbol.strip().upper()

    @staticmethod
    def _stream_url(symbol: str) -> str:
        streams = "/".join([f"{symbol.lower()}@aggTrade", f"{symbol.lower()}@markPrice@1s", *(f"{symbol.lower()}@kline_{interval}" for interval in SUPPORTED_INTERVALS)])
        # Binance moved regular futures market data (including aggTrade,
        # markPrice and klines) behind the /market route in its 2026 split.
        return f"wss://fstream.binance.com/market/stream?streams={streams}"

    def snapshot(self, symbol: str, interval: str) -> list[dict[str, Any]]:
        normalized = self._symbol(symbol)
        self._evict_candle_cache(time.monotonic())
        return list(self._bars.get(normalized, {}).get(interval, []))

    def latest_price(self, symbol: str, max_age_ms: int = MARK_PRICE_MAX_AGE_MS) -> dict[str, Any] | None:
        """Return the canonical live mark only while its receipt time is fresh."""
        symbol = self._symbol(symbol)
        payload = self._latest_prices.get(symbol)
        if payload is None:
            return None
        age_ms = int(time.time() * 1000) - int(payload.get("server_time", 0))
        if age_ms < 0 or age_ms > max_age_ms:
            return None
        return {**payload, "age_ms": age_ms}

    async def _publish_mark_price(self, symbol: str, price: float, exchange_time_ms: int, source: str) -> None:
        server_time = time.time_ns() // 1_000_000
        payload = {
            "type": "mark_price", "symbol": symbol, "price": price,
            "time": exchange_time_ms // 1000, "source": source,
            "server_time": server_time,
        }
        self._latest_prices[symbol] = payload
        await self._broadcast(symbol, payload)

    def put_bars(self, symbol: str, interval: str, bars: list[dict[str, Any]]) -> None:
        if interval not in SUPPORTED_INTERVALS or not bars:
            return
        symbol = self._symbol(symbol)
        current = self._bars[symbol][interval]
        by_time = {int(bar["time"]): bar for bar in current}
        by_time.update({int(bar["time"]): bar for bar in bars if "time" in bar})
        self._bars[symbol][interval] = [by_time[key] for key in sorted(by_time)][-self.max_bars_per_interval:]
        self._bar_updated_at[symbol] = time.monotonic()
        self._evict_candle_cache(time.monotonic())

    def _evict_candle_cache(self, now: float) -> None:
        active_symbols = set(self._clients) | set(self._listeners)
        expired = [
            symbol for symbol, updated_at in self._bar_updated_at.items()
            if symbol not in active_symbols and now - updated_at >= self.retention_seconds
        ]
        for symbol in expired:
            self._bars.pop(symbol, None)
            self._bar_updated_at.pop(symbol, None)
        while len(self._bar_updated_at) > self.max_cached_symbols:
            candidates = sorted(
                (updated_at, symbol) for symbol, updated_at in self._bar_updated_at.items()
                if symbol not in active_symbols
            )
            if not candidates:
                break
            _, symbol = candidates[0]
            self._bars.pop(symbol, None)
            self._bar_updated_at.pop(symbol, None)

    async def prime(self, symbol: str, interval: str, base_url: str = "https://fapi.binance.com") -> list[dict[str, Any]]:
        """Seed the shared candle hub from REST before a worker begins consuming live events."""
        symbol = self._symbol(symbol)
        if interval not in SUPPORTED_INTERVALS:
            raise ValueError(f"unsupported candle interval: {interval}")
        if self._history_service is not None:
            return await self._history_service.prime(symbol, interval, 1500)
        async with httpx.AsyncClient(timeout=10) as client:
            response = await client.get(f"{base_url.rstrip('/')}/fapi/v1/klines", params={"symbol": symbol, "interval": interval, "limit": 1500})
            response.raise_for_status()
            rows = response.json()
        now_ms = int(time.time() * 1000)
        bars = []
        for row in rows if isinstance(rows, list) else []:
            if not isinstance(row, list) or len(row) < 7:
                continue
            bars.append({"time": int(row[0]) // 1000, "open": float(row[1]), "high": float(row[2]), "low": float(row[3]), "close": float(row[4]), "closed": int(row[6]) < now_ms})
        self.put_bars(symbol, interval, bars)
        return self.snapshot(symbol, interval)

    async def _broadcast(self, symbol: str, payload: dict[str, Any]) -> None:
        listeners = list(self._listeners[symbol])
        if listeners:
            # Synchronous listeners must be fast enqueue-only callbacks. Async
            # listeners remain supported, but run independently of websocket fanout.
            pending = []
            for listener in listeners:
                try:
                    result = listener(payload)
                    if inspect.isawaitable(result):
                        pending.append(result)
                except Exception:
                    logger.exception("market_listener_enqueue_failed symbol=%s", symbol)
            if pending:
                if len(self._listener_tasks) < 256:
                    task = asyncio.create_task(self._notify_async_listeners(symbol, pending), name=f"market-listeners-{symbol}")
                    self._listener_tasks.add(task)
                    task.add_done_callback(self._listener_tasks.discard)
                else:
                    logger.error("market_listener_task_limit_reached symbol=%s", symbol)
                    for listener_task in pending:
                        close = getattr(listener_task, "close", None)
                        if close is not None:
                            close()
        clients = list(self._clients[symbol])
        if not clients:
            return
        encoded = json.dumps(payload, separators=(",", ":"))
        results = await asyncio.gather(*(client.send_text(encoded) for client in clients), return_exceptions=True)
        for client, result in zip(clients, results):
            if isinstance(result, Exception):
                self._clients[symbol].discard(client)

    async def _recovery_loop(self, symbol: str) -> None:
        """Repair missing candles and recycle a silent socket; never poll prices."""
        async with httpx.AsyncClient(timeout=5) as client:
            while self._clients[symbol] or self._listeners[symbol]:
                await asyncio.sleep(3)
                now_ms = int(time.time() * 1000)
                # The mark feed is the only live quote source. When stale, signal
                # reconnect and recycle the socket; do not substitute REST prices.
                last_mark = self._last_mark_ws_event_ms.get(symbol, 0)
                if not last_mark or now_ms - last_mark > MARK_PRICE_MAX_AGE_MS:
                    # A websocket can complete its handshake and then stop
                    # delivering frames. Recycle it so the UI and worker recover
                    # from the same pushed stream.
                    last_activity = max(last_mark, self._connected_at_ms.get(symbol, 0))
                    socket = self._sockets.get(symbol)
                    if socket is not None and last_activity and now_ms - last_activity > MARK_PRICE_MAX_AGE_MS:
                        await self._broadcast(symbol, {"type": "status", "symbol": symbol, "status": "RECONNECTING", "reason": "mark-price stream silent", "server_time": time.time_ns() // 1_000_000})
                        try:
                            await socket.close(code=1011, reason="mark-price stream silent")
                        except Exception:
                            logger.debug("binance_silent_socket_close_failed symbol=%s", symbol, exc_info=True)
                last_event = self._last_event_ms.get(symbol, 0)
                if last_event and now_ms - last_event < 8_000:
                    continue
                for interval in SUPPORTED_INTERVALS:
                    try:
                        if self._history_service is not None:
                            previous = self._bars[symbol][interval][-1] if self._bars[symbol][interval] else None
                            await self._history_service.recent(symbol, interval, 1, force_refresh=True)
                            latest = self._bars[symbol][interval][-1] if self._bars[symbol][interval] else None
                            if latest is not None and latest != previous:
                                await self._broadcast(symbol, {"type": "kline", "symbol": symbol, "interval": interval, "bar": latest, "source": "rest-fallback", "server_time": time.time_ns() // 1_000_000})
                            continue
                        response = await client.get(f"https://fapi.binance.com/fapi/v1/klines?symbol={symbol}&interval={interval}&limit=1")
                        response.raise_for_status()
                        rows = response.json()
                        row = rows[-1] if isinstance(rows, list) and rows else None
                        if not isinstance(row, list) or len(row) < 5:
                            continue
                        bar = {"time": int(float(row[0]) / 1000), "open": float(row[1]), "high": float(row[2]), "low": float(row[3]), "close": float(row[4]), "closed": False}
                        previous = self._bars[symbol][interval][-1] if self._bars[symbol][interval] else None
                        self.put_bars(symbol, interval, [bar])
                        if previous != bar:
                            await self._broadcast(symbol, {"type": "kline", "symbol": symbol, "interval": interval, "bar": bar, "source": "rest-fallback", "server_time": time.time_ns() // 1_000_000})
                    except (httpx.HTTPError, ValueError, TypeError):
                        logger.warning("binance_rest_fallback_error symbol=%s interval=%s", symbol, interval)

    async def _notify_async_listeners(self, symbol: str, listeners: list[Awaitable[None]]) -> None:
        results = await asyncio.gather(*listeners, return_exceptions=True)
        for result in results:
            if isinstance(result, Exception):
                logger.warning("market_async_listener_failed symbol=%s error=%s", symbol, result)

    async def _consume(self, symbol: str) -> None:
        delay = 1.0
        recovery_task = asyncio.create_task(self._recovery_loop(symbol), name=f"binance-market-recovery-{symbol}")
        try:
            while self._clients[symbol] or self._listeners[symbol]:
                try:
                    logger.info("binance_stream_connect symbol=%s", symbol)
                    async with connect(self._stream_url(symbol), ping_interval=20, ping_timeout=20, close_timeout=5) as socket:
                        self._sockets[symbol] = socket
                        self._connected_at_ms[symbol] = int(time.time() * 1000)
                        await self._broadcast(symbol, {"type": "status", "symbol": symbol, "status": "CONNECTING", "server_time": time.time_ns() // 1_000_000})
                        async for raw in socket:
                            message = json.loads(raw)
                            data = message.get("data") or {}
                            if data.get("e") == "markPriceUpdate" and data.get("p") is not None:
                                received_at = int(time.time() * 1000)
                                self._last_event_ms[symbol] = received_at
                                self._last_mark_ws_event_ms[symbol] = received_at
                                delay = 1.0
                                await self._broadcast(symbol, {"type": "status", "symbol": symbol, "status": "LIVE", "server_time": time.time_ns() // 1_000_000})
                                await self._publish_mark_price(symbol, float(data["p"]), int(data.get("E", received_at)), "mark-price-stream")
                                continue
                            aggregate_trade = data.get("p")
                            if aggregate_trade is not None and data.get("T") is not None:
                                self._last_event_ms[symbol] = int(time.time() * 1000)
                                await self._broadcast(symbol, {"type": "trade", "symbol": symbol, "price": float(aggregate_trade), "time": int(data["T"]) // 1000, "source": "websocket", "server_time": time.time_ns() // 1_000_000})
                                continue
                            kline = data.get("k")
                            if not kline:
                                continue
                            interval = str(kline.get("i", ""))
                            if interval not in SUPPORTED_INTERVALS:
                                continue
                            bar = {"time": int(kline["t"]) // 1000, "open": float(kline["o"]), "high": float(kline["h"]), "low": float(kline["l"]), "close": float(kline["c"]), "closed": bool(kline.get("x", False))}
                            self._last_event_ms[symbol] = int(time.time() * 1000)
                            self.put_bars(symbol, interval, [bar])
                            await self._broadcast(symbol, {"type": "kline", "symbol": symbol, "interval": interval, "bar": bar, "source": "websocket", "server_time": time.time_ns() // 1_000_000})
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    if self._sockets.get(symbol) is not None:
                        self._sockets.pop(symbol, None)
                    logger.warning("binance_stream_error symbol=%s error=%s retry_seconds=%.1f", symbol, exc, delay)
                    await self._broadcast(symbol, {"type": "status", "symbol": symbol, "status": "RECONNECTING", "retry_seconds": delay, "server_time": time.time_ns() // 1_000_000})
                    await asyncio.sleep(delay)
                    delay = min(delay * 2, 30.0)
                else:
                    if self._sockets.get(symbol) is not None:
                        self._sockets.pop(symbol, None)
                    if self._clients[symbol] or self._listeners[symbol]:
                        last_mark = self._last_mark_ws_event_ms.get(symbol, 0)
                        last_activity = max(last_mark, self._connected_at_ms.get(symbol, 0))
                        silent = not last_activity or int(time.time() * 1000) - last_activity > MARK_PRICE_MAX_AGE_MS
                        reason = "mark-price stream silent" if silent else "upstream socket closed"
                        logger.warning("binance_stream_ended symbol=%s reason=%s retry_seconds=%.1f", symbol, reason, delay)
                        await self._broadcast(symbol, {"type": "status", "symbol": symbol, "status": "RECONNECTING", "retry_seconds": delay, "reason": reason, "server_time": time.time_ns() // 1_000_000})
                        await asyncio.sleep(delay)
                        delay = min(delay * 2, 30.0)
                finally:
                    if self._sockets.get(symbol) is not None:
                        self._sockets.pop(symbol, None)
        finally:
            recovery_task.cancel()
            await asyncio.gather(recovery_task, return_exceptions=True)

    async def subscribe(self, symbol: str, websocket: WebSocket) -> None:
        symbol = self._symbol(symbol)
        await websocket.accept()
        self._clients[symbol].add(websocket)
        task = self._tasks.get(symbol)
        if task is None or task.done():
            task = asyncio.create_task(self._consume(symbol), name=f"binance-stream-{symbol}")
            self._tasks[symbol] = task
        await websocket.send_json({"type": "status", "symbol": symbol, "status": "CONNECTING", "server_time": time.time_ns() // 1_000_000})
        latest_price = self.latest_price(symbol)
        if latest_price is not None:
            await websocket.send_json(latest_price)
        for interval in SUPPORTED_INTERVALS:
            bars = self.snapshot(symbol, interval)
            if bars:
                await websocket.send_json({"type": "snapshot", "symbol": symbol, "interval": interval, "bars": bars})
        try:
            while True:
                await websocket.receive_text()
        except WebSocketDisconnect:
            pass
        finally:
            self._clients[symbol].discard(websocket)
            if not self._clients[symbol] and not self._listeners[symbol]:
                task = self._tasks.pop(symbol, None)
                if task and not task.done():
                    task.cancel()
            logger.info("binance_stream_client_disconnected symbol=%s clients=%d", symbol, len(self._clients[symbol]))

    def add_listener(self, symbol: str, listener: Callable[[dict[str, Any]], Awaitable[None] | None]) -> None:
        symbol = self._symbol(symbol)
        self._listeners[symbol].add(listener)
        latest_price = self.latest_price(symbol)
        if latest_price is not None:
            try:
                result = listener(latest_price)
                if inspect.isawaitable(result):
                    task = asyncio.create_task(self._notify_async_listeners(symbol, [result]), name=f"market-listener-replay-{symbol}")
                    self._listener_tasks.add(task)
                    task.add_done_callback(self._listener_tasks.discard)
            except Exception:
                logger.exception("market_listener_replay_failed symbol=%s", symbol)
        task = self._tasks.get(symbol)
        if task is None or task.done():
            self._tasks[symbol] = asyncio.create_task(self._consume(symbol), name=f"binance-worker-stream-{symbol}")

    def remove_listener(self, symbol: str, listener: Callable[[dict[str, Any]], Awaitable[None] | None]) -> None:
        symbol = self._symbol(symbol)
        self._listeners[symbol].discard(listener)
        if not self._clients[symbol] and not self._listeners[symbol]:
            task = self._tasks.pop(symbol, None)
            if task and not task.done():
                task.cancel()

    async def close(self) -> None:
        self._listeners.clear()
        tasks = list(self._tasks.values())
        self._tasks.clear()
        listener_tasks = list(self._listener_tasks)
        self._listener_tasks.clear()
        for task in tasks:
            task.cancel()
        for task in listener_tasks:
            task.cancel()
        if tasks or listener_tasks:
            await asyncio.gather(*tasks, *listener_tasks, return_exceptions=True)
