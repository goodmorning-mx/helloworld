import asyncio
import time

from app import main
from app.scanner_cache import SCANNER_ANALYSIS_MAX_BARS, SCANNER_ANALYSIS_WINDOW_SECONDS, ScannerCache


def _fake_walk_forward(bars, config, snapshot_hours, evaluation_hours, _profiling, target_override=None, _include_operations=False):
    split_index = max(1, len(bars) // 2)
    target = float(target_override if target_override is not None else 1.25)
    snapshot = {
        "operations": 3, "wins": 2, "losses": 1, "win_rate": 66.7,
        "average_duration_minutes": 2.0, "equity_final": config.initial_balance + 3.5,
        "final_result_usdt": 3.5, "max_balance": config.initial_balance + 4,
        "min_balance": config.initial_balance - 1, "loss_limit_percent": 4.0,
        "tp_optimal_percent": target, "tracker_period": config.tracker_period,
        "stop_percent": config.stop_percent, "start_time": bars[0]["time"],
        "last_bar_time": bars[split_index - 1]["time"], "bars": split_index,
    }
    forward = {
        "operations": 1, "wins": 1, "losses": 0, "win_rate": 100.0,
        "average_duration_minutes": 1.0, "equity_final": config.initial_balance + target,
        "final_result_usdt": target, "max_balance": config.initial_balance + target,
        "min_balance": config.initial_balance, "loss_limit_percent": 4.0,
        "tp_optimal_percent": target, "tracker_period": config.tracker_period,
        "stop_percent": config.stop_percent, "start_time": bars[split_index]["time"],
        "last_bar_time": bars[-1]["time"], "bars": len(bars) - split_index,
    }
    return {
        "snapshot": snapshot, "forward": forward, "split_time": bars[split_index]["time"],
        "snapshot_hours": snapshot_hours, "evaluation_hours": evaluation_hours,
        "parameters": {"tp_optimal_percent": target, "loss_limit_percent": 4.0,
                       "tracker_period": config.tracker_period, "stop_percent": config.stop_percent,
                       "initial_balance": config.initial_balance, "risk_percent": config.risk_percent,
                       "leverage": config.leverage, "source": "SNAPSHOT_OPTIMIZED"},
        "bars": len(bars),
    }


def _fake_forward_details(_bars, config, *, split_time, target_percent, loss_limit_percent):
    return {
        "operation_details": [{"entry_time": split_time, "pnl": target_percent, "status": "WIN"}],
        "operations": 1, "wins": 1, "losses": 0, "win_rate": 100.0,
        "average_duration_minutes": 1.0, "equity_final": config.initial_balance + target_percent,
        "final_result_usdt": target_percent, "max_balance": config.initial_balance + target_percent,
        "min_balance": config.initial_balance, "loss_limit_percent": loss_limit_percent,
        "last_bar_time": split_time + 60,
    }


def test_analysis_cache_uses_closed_bar_timestamp_and_deduplicates_work() -> None:
    async def scenario() -> None:
        cache = ScannerCache()
        calls = 0

        async def calculate():
            nonlocal calls
            calls += 1
            await asyncio.sleep(0.01)
            return {"tp_optimal_percent": 1.2}

        first, second = await asyncio.gather(
            cache.analyze_once("BTCUSDT", (5, 0.2), 120, calculate),
            cache.analyze_once("BTCUSDT", (5, 0.2), 120, calculate),
        )
        assert calls == 1
        assert first == second == {"tp_optimal_percent": 1.2}
        assert await cache.cached_analysis("BTCUSDT", (5, 0.2), 120) == first
        assert await cache.cached_analysis("BTCUSDT", (5, 0.2), 180) is None

    asyncio.run(scenario())


def test_selected_tracker_analyses_share_work_and_keep_a_bounded_detail_cache() -> None:
    async def scenario() -> None:
        cache = ScannerCache()
        cache.max_selected_analyses = 1
        calls = 0

        async def calculate():
            nonlocal calls
            calls += 1
            await asyncio.sleep(0.01)
            return {"final_result_usdt": 2.5, "operation_details": [{"pnl": 2.5}]}

        first, second = await asyncio.gather(
            cache.selected_analysis_once("BTCUSDT", (5, 0.2, 1.5), 120, calculate),
            cache.selected_analysis_once("BTCUSDT", (5, 0.2, 1.5), 120, calculate),
        )
        assert calls == 1
        assert first[0] == second[0]
        cached, cache_hit = await cache.selected_analysis_once("BTCUSDT", (5, 0.2, 1.5), 120, calculate)
        assert cache_hit is True
        assert cached == first[0]

        async def another():
            return {"final_result_usdt": 4.0, "operation_details": []}

        await cache.selected_analysis_once("ETHUSDT", (5, 0.2, 1.5), 120, another)
        assert len(cache._selected_analyses) == 1
        assert len(cache._selected_analysis_saved_at) == 1

    asyncio.run(scenario())


def test_scanner_endpoint_fetches_only_new_closed_candles(monkeypatch) -> None:
    now_seconds = [int(time.time() // 60 * 60) + 5]
    service_calls = []

    class CandleService:
        def __init__(self): self.rows = []
        async def recent(self, symbol, interval, limit, *, closed_only=False):
            service_calls.append((symbol, interval, limit, closed_only))
            latest = now_seconds[0] // 60 * 60 - 60
            if not self.rows:
                self.rows = [{"time": latest - (limit - index - 1) * 60, "open": 100, "high": 102, "low": 99, "close": 100 + index / 10, "closed": True} for index in range(limit)]
            elif len(service_calls) == 3:
                return type("History", (), {"bars": self.rows, "stale": True, "error": "temporary network failure", "cache_hit": False})()
            elif self.rows[-1]["time"] < latest:
                self.rows.append({"time": latest, "open": 102, "high": 103, "low": 101, "close": 103, "closed": True})
            return type("History", (), {"bars": self.rows[-limit:], "stale": False, "error": None, "cache_hit": len(service_calls) == 2})()

    monkeypatch.setattr(main, "binance_candle_service", CandleService())
    monkeypatch.setattr(main.time, "time", lambda: now_seconds[0])
    monkeypatch.setattr(main, "_scanner_cache", ScannerCache())
    monkeypatch.setattr(main, "analyze_walk_forward", _fake_walk_forward)
    monkeypatch.setattr(main, "analyze_tracker_forward_operations", _fake_forward_details)
    main._scanner_analysis_states.clear()

    async def scenario():
        first = await main.binance_scanner_analysis(symbols="BTCUSDT", tracker_period=2, hours=1, limit=100, movement_averages="0.5", identity=None)
        second = await main.binance_scanner_analysis(symbols="BTCUSDT", tracker_period=2, hours=1, limit=100, movement_averages="0.5", identity=None)
        now_seconds[0] += 60
        third = await main.binance_scanner_analysis(symbols="BTCUSDT", tracker_period=2, hours=1, limit=100, movement_averages="0.5", identity=None)
        fourth = await main.binance_scanner_analysis(symbols="BTCUSDT", tracker_period=2, hours=1, limit=100, movement_averages="0.5", identity=None)
        return first, second, third, fourth

    first, second, third, fourth = asyncio.run(scenario())
    assert len(service_calls) == 4
    # The endpoint requests a 120-candle cushion so rolling-time boundaries
    # remain complete when the shared cache begins on a different minute.
    assert all(call == ("BTCUSDT", "1m", 240, True) for call in service_calls)
    assert first["symbols"][0]["status"] == "VALID"
    assert second["symbols"][0]["status"] == "VALID"
    assert second["symbols"][0]["bars"] == first["symbols"][0]["bars"]
    assert third["symbols"][0]["status"] == "STALE"
    assert third["symbols"][0]["error"] == "temporary network failure"
    assert third["symbols"][0]["tp_optimal_percent"] == second["symbols"][0]["tp_optimal_percent"]
    assert fourth["symbols"][0]["status"] == "VALID"
    assert fourth["symbols"][0]["last_bar_time"] == first["symbols"][0]["last_bar_time"] + 60
    assert "error" not in fourth["symbols"][0]

    detail = asyncio.run(main.binance_scanner_analysis(
        symbols="BTCUSDT", tracker_period=2, hours=1, limit=100, movement_averages="0.5",
        leverage=10, include_operations=True, target_percent=2.75, identity=None,
    ))
    assert detail["config"]["leverage"] == 10
    assert detail["window_seconds"] == 2 * 60 * 60
    assert detail["symbols"][0]["operations"] == len(detail["symbols"][0]["operation_details"])
    assert detail["symbols"][0]["tp_optimal_percent"] == 2.75
    detail_row = detail["symbols"][0]
    assert abs(sum(operation["pnl"] for operation in detail_row["operation_details"]) - detail_row["final_result_usdt"]) < 1e-8

    summary = asyncio.run(main.binance_scanner_analysis(
        symbols="BTCUSDT", tracker_period=2, hours=1, limit=100, movement_averages="0.5",
        leverage=10, include_operations=False, target_percent=2.75, identity=None,
    ))["symbols"][0]
    assert summary["tp_optimal_percent"] == detail_row["tp_optimal_percent"]
    assert summary["operations"] == detail_row["operations"]
    assert summary["wins"] == detail_row["wins"]
    assert summary["losses"] == detail_row["losses"]
    assert summary["equity_final"] == detail_row["equity_final"]
    assert summary["final_result_usdt"] == detail_row["final_result_usdt"]
    assert summary["max_balance"] == detail_row["max_balance"]
    assert summary["min_balance"] == detail_row["min_balance"]
    assert "operation_details" not in summary


def test_scanner_cold_loads_snapshot_and_forward_window_in_one_page(monkeypatch) -> None:
    now_seconds = int(time.time() // 60 * 60) + 5
    window_start = (now_seconds - SCANNER_ANALYSIS_WINDOW_SECONDS) // 60 * 60
    calls = []

    class CandleService:
        async def recent(self, _symbol, _interval, limit, *, closed_only=False):
            calls.append((limit, closed_only))
            # `recent` returns a fixed number of latest candles, so the
            # requested 120-candle cushion begins before the analysis window.
            bars = [{"time": window_start - 120 * 60 + index * 60, "open": 100, "high": 101, "low": 99, "close": 100, "closed": True} for index in range(limit)]
            return type("History", (), {"bars": bars, "stale": False, "error": None, "cache_hit": False})()

    monkeypatch.setattr(main.time, "time", lambda: now_seconds)
    monkeypatch.setattr(main, "_scanner_cache", ScannerCache())
    monkeypatch.setattr(main, "binance_candle_service", CandleService())
    monkeypatch.setattr(main, "analyze_walk_forward", _fake_walk_forward)

    payload = asyncio.run(main.binance_scanner_analysis(symbols="BTCUSDT", limit=480, movement_averages="", identity=None))
    assert calls == [(SCANNER_ANALYSIS_MAX_BARS + 120, True)]
    assert payload["symbols"][0]["bars"] == SCANNER_ANALYSIS_MAX_BARS
    assert payload["symbols"][0]["snapshot_final_result_usdt"] == 3.5
    assert payload["symbols"][0]["forward_final_result_usdt"] == 1.25
    assert payload["window_seconds"] == SCANNER_ANALYSIS_WINDOW_SECONDS


def test_scanner_window_is_selectable_and_cache_backfills_when_hours_increase(monkeypatch) -> None:
    now_seconds = int(time.time() // 60 * 60) + 5
    calls = []

    class CandleService:
        async def recent(self, _symbol, _interval, limit, *, closed_only=False):
            calls.append(limit)
            start = (now_seconds - limit * 60) // 60 * 60
            bars = [{"time": start + index * 60, "open": 100, "high": 101, "low": 99, "close": 100, "closed": True} for index in range(limit)]
            return type("History", (), {"bars": bars, "stale": False, "error": None, "cache_hit": False})()

    monkeypatch.setattr(main.time, "time", lambda: now_seconds)
    monkeypatch.setattr(main, "_scanner_cache", ScannerCache())
    monkeypatch.setattr(main, "binance_candle_service", CandleService())
    monkeypatch.setattr(main, "analyze_walk_forward", _fake_walk_forward)

    async def scenario():
        short = await main.binance_scanner_analysis(symbols="BTCUSDT", hours=1, movement_averages="", identity=None)
        wide = await main.binance_scanner_analysis(symbols="BTCUSDT", hours=2, movement_averages="", identity=None)
        return short, wide

    short, wide = asyncio.run(scenario())
    assert calls == [240, 360]
    assert short["snapshot_hours"] == short["evaluation_hours"] == 1
    assert short["window_seconds"] == 2 * 60 * 60
    assert wide["snapshot_hours"] == wide["evaluation_hours"] == 2
    assert wide["window_seconds"] == 4 * 60 * 60
