"""Bounded, process-local caches for incremental scanner data and results."""

from __future__ import annotations

import asyncio
import time
from collections import OrderedDict
from typing import Any, Awaitable, Callable

SCANNER_WINDOW_SECONDS = 8 * 60 * 60
SCANNER_MAX_BARS = SCANNER_WINDOW_SECONDS // 60
SCANNER_SNAPSHOT_HOURS = 8
SCANNER_EVALUATION_HOURS = 8
SCANNER_ANALYSIS_WINDOW_SECONDS = (SCANNER_SNAPSHOT_HOURS + SCANNER_EVALUATION_HOURS) * 60 * 60
SCANNER_ANALYSIS_MAX_BARS = SCANNER_ANALYSIS_WINDOW_SECONDS // 60


class ScannerCache:
    """Cache scanner calculations only; candle history belongs to CandleService."""

    def __init__(
        self,
        *,
        max_symbols: int = 100,
        retention_seconds: float = SCANNER_WINDOW_SECONDS,
    ) -> None:
        self.max_symbols = max_symbols
        self.retention_seconds = retention_seconds
        self._analyses: OrderedDict[tuple[str, tuple[Any, ...]], tuple[int, dict[str, Any]]] = OrderedDict()
        self._analysis_saved_at: dict[tuple[str, tuple[Any, ...]], float] = {}
        self._analysis_tasks: dict[tuple[str, tuple[Any, ...], int], asyncio.Task[dict[str, Any]]] = {}
        self._selected_analyses: OrderedDict[tuple[str, tuple[Any, ...]], tuple[int, dict[str, Any]]] = OrderedDict()
        self._selected_analysis_saved_at: dict[tuple[str, tuple[Any, ...]], float] = {}
        self._selected_analysis_tasks: dict[tuple[str, tuple[Any, ...], int], asyncio.Task[dict[str, Any]]] = {}
        self.max_selected_analyses = 30
        self._lock = asyncio.Lock()

    def _evict_expired_analyses(self, now: float) -> None:
        expired = [
            key
            for key, saved_at in self._analysis_saved_at.items()
            if now - saved_at >= self.retention_seconds
        ]
        for key in expired:
            self._analyses.pop(key, None)
            self._analysis_saved_at.pop(key, None)
        expired_selected = [
            key
            for key, saved_at in self._selected_analysis_saved_at.items()
            if now - saved_at >= self.retention_seconds
        ]
        for key in expired_selected:
            self._selected_analyses.pop(key, None)
            self._selected_analysis_saved_at.pop(key, None)

    async def cached_analysis(
        self,
        symbol: str,
        config_key: tuple[Any, ...],
        last_bar_time: int,
    ) -> dict[str, Any] | None:
        key = (symbol.strip().upper(), config_key)
        async with self._lock:
            self._evict_expired_analyses(time.monotonic())
            cached = self._analyses.get(key)
            if cached and cached[0] == last_bar_time:
                self._analyses.move_to_end(key)
                return dict(cached[1])
            return None

    async def remember_analysis(
        self,
        symbol: str,
        config_key: tuple[Any, ...],
        last_bar_time: int,
        result: dict[str, Any],
    ) -> None:
        key = (symbol.strip().upper(), config_key)
        async with self._lock:
            self._evict_expired_analyses(time.monotonic())
            self._analyses[key] = (last_bar_time, dict(result))
            self._analysis_saved_at[key] = time.monotonic()
            self._analyses.move_to_end(key)
            while len(self._analyses) > self.max_symbols * 8:
                evicted, _ = self._analyses.popitem(last=False)
                self._analysis_saved_at.pop(evicted, None)

    async def latest_analysis(
        self,
        symbol: str,
        config_key: tuple[Any, ...],
    ) -> tuple[int, dict[str, Any]] | None:
        key = (symbol.strip().upper(), config_key)
        async with self._lock:
            self._evict_expired_analyses(time.monotonic())
            cached = self._analyses.get(key)
            return (cached[0], dict(cached[1])) if cached else None

    async def analyze_once(
        self,
        symbol: str,
        config_key: tuple[Any, ...],
        last_bar_time: int,
        analyze: Callable[[], Awaitable[dict[str, Any]]],
    ) -> dict[str, Any]:
        key = (symbol.strip().upper(), config_key, last_bar_time)
        async with self._lock:
            task = self._analysis_tasks.get(key)
            if task is None:
                task = asyncio.create_task(analyze())
                self._analysis_tasks[key] = task
        try:
            result = await task
            await self.remember_analysis(symbol, config_key, last_bar_time, result)
            return dict(result)
        finally:
            async with self._lock:
                if self._analysis_tasks.get(key) is task:
                    self._analysis_tasks.pop(key, None)

    async def selected_analysis_once(
        self,
        symbol: str,
        config_key: tuple[Any, ...],
        last_bar_time: int,
        analyze: Callable[[], Awaitable[dict[str, Any]]],
    ) -> tuple[dict[str, Any], bool]:
        """Share one explicit-TP simulation and retain only a bounded detail set."""
        symbol_key = symbol.strip().upper()
        cache_key = (symbol_key, config_key)
        task_key = (symbol_key, config_key, last_bar_time)
        async with self._lock:
            self._evict_expired_analyses(time.monotonic())
            cached = self._selected_analyses.get(cache_key)
            if cached and cached[0] == last_bar_time:
                self._selected_analyses.move_to_end(cache_key)
                return dict(cached[1]), True
            task = self._selected_analysis_tasks.get(task_key)
            if task is None:
                task = asyncio.create_task(analyze())
                self._selected_analysis_tasks[task_key] = task
        try:
            result = await task
            async with self._lock:
                self._selected_analyses[cache_key] = (last_bar_time, dict(result))
                self._selected_analysis_saved_at[cache_key] = time.monotonic()
                self._selected_analyses.move_to_end(cache_key)
                while len(self._selected_analyses) > self.max_selected_analyses:
                    evicted, _ = self._selected_analyses.popitem(last=False)
                    self._selected_analysis_saved_at.pop(evicted, None)
            return dict(result), False
        finally:
            async with self._lock:
                if self._selected_analysis_tasks.get(task_key) is task:
                    self._selected_analysis_tasks.pop(task_key, None)
