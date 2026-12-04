import asyncio
import time

from app.candle_service import BinanceCandleService


class FakeGateway:
    def __init__(self):
        self.bars = {}
    def set_history_service(self, _service):
        return None

    def snapshot(self, symbol, interval):
        return list(self.bars.get((symbol.upper(), interval), []))

    def put_bars(self, symbol, interval, bars):
        key = (symbol.upper(), interval)
        merged = {int(bar["time"]): bar for bar in self.bars.get(key, [])}
        merged.update({int(bar["time"]): bar for bar in bars})
        self.bars[key] = [merged[timestamp] for timestamp in sorted(merged)][-1500:]


def _row(open_time, close, closed=True):
    return [open_time * 1000, str(close), str(close + 1), str(close - 1), str(close), "0", open_time * 1000 + (59_999 if closed else 119_999)]


def test_history_cold_load_then_cache_hit_then_incremental_append(monkeypatch):
    current_time = [int(time.time() // 60 * 60) + 5]
    monkeypatch.setattr("app.candle_service.time.time", lambda: current_time[0])
    latest_closed = current_time[0] // 60 * 60 - 60
    calls = []

    class Response:
        def __init__(self, rows):
            self.rows = rows

        def raise_for_status(self):
            return None

        def json(self):
            return self.rows

    class Client:
        def __init__(self, timeout):
            assert timeout == 15

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def get(self, _url, params):
            calls.append(dict(params))
            start = int(params["startTime"] / 1000)
            if len(calls) == 1:
                return Response([_row(start + index * 60, 100 + index) for index in range(3)] + [_row(latest_closed + 60, 105, False)])
            return Response([_row(start, 105), _row(start + 60, 106, False)])

    monkeypatch.setattr("app.candle_service.httpx.AsyncClient", Client)
    gateway = FakeGateway()
    service = BinanceCandleService(gateway)

    async def scenario():
        cold = await service.recent("BTCUSDT", "1m", 3, closed_only=True)
        hit = await service.recent("BTCUSDT", "1m", 3, closed_only=True)
        current_time[0] += 60
        appended = await service.recent("BTCUSDT", "1m", 3, closed_only=True)
        return cold, hit, appended

    cold, hit, appended = asyncio.run(scenario())
    assert len(calls) == 2
    assert calls[0]["limit"] == 4
    assert cold.cache_hit is False
    assert hit.cache_hit is True
    assert [bar["time"] for bar in cold.bars] == [latest_closed - 120, latest_closed - 60, latest_closed]
    assert [bar["time"] for bar in appended.bars] == [latest_closed - 60, latest_closed, latest_closed + 60]
    assert calls[1]["startTime"] == (latest_closed + 60) * 1000
    assert gateway.snapshot("BTCUSDT", "1m")[-1]["closed"] is False


def test_history_returns_cached_bars_stale_when_refresh_fails(monkeypatch):
    current_time = int(time.time() // 60 * 60) + 5
    monkeypatch.setattr("app.candle_service.time.time", lambda: current_time)

    class Client:
        def __init__(self, timeout):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args):
            return None

        async def get(self, *_args, **_kwargs):
            raise __import__("httpx").ConnectError("offline")

    monkeypatch.setattr("app.candle_service.httpx.AsyncClient", Client)
    gateway = FakeGateway()
    latest_closed = current_time // 60 * 60 - 120
    gateway.put_bars("BTCUSDT", "1m", [{
        "time": latest_closed, "open": 100, "high": 101,
        "low": 99, "close": 100, "closed": True,
    }])
    result = asyncio.run(BinanceCandleService(gateway).recent("BTCUSDT", "1m", 1, closed_only=True))
    assert result.stale is True
    assert result.error
    assert result.bars[0]["time"] == latest_closed


def test_candle_api_reads_the_shared_service_instead_of_fetching_independently(monkeypatch):
    from app import main

    class Service:
        async def recent(self, symbol, interval, limit, *, start_time=None):
            return type("History", (), {
                "symbol": symbol, "interval": interval,
                "bars": [{"time": 60, "open": 1, "high": 2, "low": 0.5, "close": 1.5, "closed": True}],
                "stale": False, "error": None, "cache_hit": True,
            })()

    monkeypatch.setattr(main, "binance_candle_service", Service())
    response = asyncio.run(main.binance_candles("BTCUSDT", "1m", 1, None, identity=None))
    assert response["source"] == "shared-candle-service"
    assert response["cache_hit"] is True
    assert response["bars"][0]["close"] == 1.5
