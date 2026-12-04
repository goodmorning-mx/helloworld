"""Canonical closed-candle history backed by the realtime market gateway.

The gateway owns the bounded candle series used by websocket clients and
production workers. This service is the only REST hydrator: scanner, chart and
worker history reads all merge into that same series.
"""

from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass
from typing import Any

import httpx

from app.market_gateway import BinanceMarketGateway, SUPPORTED_INTERVALS


INTERVAL_SECONDS = {"1m": 60, "3m": 180, "5m": 300, "15m": 900}


@dataclass(frozen=True)
class CandleHistory:
    symbol: str
    interval: str
    bars: list[dict[str, Any]]
    stale: bool = False
    error: str | None = None
    cache_hit: bool = False


class CandleHistoryUnavailable(RuntimeError):
    pass


class BinanceCandleService:
    """Single incremental history loader for the shared Binance candle hub."""

    def __init__(
        self,
        gateway: BinanceMarketGateway,
        base_url: str = "https://fapi.binance.com",
        *,
        timeout_seconds: float = 15.0,
    ) -> None:
        self.gateway = gateway
        self.base_url = base_url.rstrip("/")
        self.timeout_seconds = timeout_seconds
        self._locks: dict[tuple[str, str], asyncio.Lock] = {}
        self._client: httpx.AsyncClient | None = None
        self.gateway.set_history_service(self)

    async def start(self) -> None:
        if self._client is None:
            self._client = httpx.AsyncClient(
                timeout=self.timeout_seconds,
                limits=httpx.Limits(max_connections=32, max_keepalive_connections=16, keepalive_expiry=30),
            )

    async def close(self) -> None:
        client, self._client = self._client, None
        if client is not None:
            await client.aclose()

    async def get_json(self, url: str, params: dict[str, Any] | None = None) -> Any:
        if self._client is not None:
            response = await self._client.get(url, params=params)
            response.raise_for_status()
            return response.json()
        async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
            response = await client.get(url, params=params)
            response.raise_for_status()
            return response.json()

    @staticmethod
    def _closed(bars: list[dict[str, Any]], interval_seconds: int, now: int) -> list[dict[str, Any]]:
        expected = now // interval_seconds * interval_seconds - interval_seconds
        return [
            dict(bar)
            for bar in bars
            if int(bar.get("time", 0)) <= expected
            and bar.get("closed", int(bar.get("time", 0)) < now) is not False
        ]

    async def recent(
        self,
        symbol: str,
        interval: str = "1m",
        limit: int = 500,
        *,
        start_time: int | None = None,
        closed_only: bool = False,
        force_refresh: bool = False,
    ) -> CandleHistory:
        normalized = symbol.strip().upper()
        if interval not in SUPPORTED_INTERVALS:
            raise ValueError(f"unsupported candle interval: {interval}")
        requested = max(1, min(int(limit), 1500))
        interval_seconds = INTERVAL_SECONDS[interval]
        key = (normalized, interval)
        lock = self._locks.setdefault(key, asyncio.Lock())
        async with lock:
            now = int(time.time())
            expected_latest = now // interval_seconds * interval_seconds - interval_seconds
            current = self.gateway.snapshot(normalized, interval)
            closed = self._closed(current, interval_seconds, now)
            selected = [bar for bar in closed if start_time is None or int(bar["time"]) >= start_time]

            if start_time is None:
                has_requested_history = len(selected) >= requested
            else:
                available_closed = max(1, (expected_latest - start_time) // interval_seconds + 1)
                required = min(requested, available_closed)
                has_requested_history = bool(selected) and len(selected) >= required and int(selected[0]["time"]) <= start_time + interval_seconds - 1
            fresh = bool(closed) and int(closed[-1]["time"]) >= expected_latest
            if has_requested_history and fresh and not force_refresh:
                rows = current if not closed_only else closed
                rows = [bar for bar in rows if start_time is None or int(bar["time"]) >= start_time]
                return CandleHistory(normalized, interval, rows[-requested:], cache_hit=True)

            if start_time is not None and not has_requested_history:
                fetch_start = start_time
                fetch_limit = requested
            elif len(closed) < requested:
                fetch_start = max(0, expected_latest - (requested - 1) * interval_seconds)
                fetch_limit = min(1500, requested + 1)
            elif not fresh:
                last_closed_time = int(closed[-1]["time"]) if closed else 0
                if last_closed_time and expected_latest - last_closed_time < requested * interval_seconds:
                    fetch_start = last_closed_time + interval_seconds
                else:
                    fetch_start = max(0, expected_latest - (requested - 1) * interval_seconds)
                fetch_limit = min(1500, max(1, (expected_latest - fetch_start) // interval_seconds + 2))
            else:
                fetch_start = max(0, expected_latest - (requested - 1) * interval_seconds)
                fetch_limit = min(1500, requested + 1)

            try:
                params: dict[str, Any] = {"symbol": normalized, "interval": interval, "limit": fetch_limit}
                if fetch_start > 0:
                    params["startTime"] = fetch_start * 1000
                payload = await self.get_json(f"{self.base_url}/fapi/v1/klines", params=params)
                now_ms = int(time.time() * 1000)
                parsed: list[dict[str, Any]] = []
                for row in payload if isinstance(payload, list) else []:
                    if not isinstance(row, list) or len(row) < 7:
                        continue
                    try:
                        parsed.append({
                            "time": int(float(row[0]) / 1000),
                            "open": float(row[1]), "high": float(row[2]),
                            "low": float(row[3]), "close": float(row[4]),
                            "closed": int(row[6]) < now_ms,
                        })
                    except (TypeError, ValueError, OverflowError):
                        continue
                self.gateway.put_bars(normalized, interval, parsed)
            except (httpx.HTTPError, ValueError, TypeError) as exc:
                if not current:
                    raise CandleHistoryUnavailable(f"No se pudieron cargar velas para {normalized}.") from exc
                stale_rows = current if not closed_only else closed
                stale_rows = [bar for bar in stale_rows if start_time is None or int(bar["time"]) >= start_time]
                return CandleHistory(normalized, interval, stale_rows[-requested:], stale=True, error=str(exc))

            updated = self.gateway.snapshot(normalized, interval)
            updated_closed = self._closed(updated, interval_seconds, int(time.time()))
            rows = updated_closed if closed_only else updated
            rows = [bar for bar in rows if start_time is None or int(bar["time"]) >= start_time]
            if start_time is not None and parsed and (not rows or int(rows[0]["time"]) > start_time + interval_seconds - 1):
                # Older chart pages may sit beyond the live hub's rolling
                # retention; return the fetched page while still merging it
                # into the canonical hub whenever it fits its bounded window.
                fetched = [bar for bar in parsed if (not closed_only or bool(bar.get("closed"))) and int(bar["time"]) >= start_time]
                rows = fetched[-requested:]
            return CandleHistory(normalized, interval, rows[-requested:], cache_hit=False)

    async def prime(self, symbol: str, interval: str = "1m", limit: int = 1500) -> list[dict[str, Any]]:
        history = await self.recent(symbol, interval, min(limit, 1500))
        if history.stale and not history.bars:
            raise CandleHistoryUnavailable(history.error or f"No se pudieron cargar velas para {symbol}.")
        return self.gateway.snapshot(symbol, interval)[-min(limit, 1500):]
