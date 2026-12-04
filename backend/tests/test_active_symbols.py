import asyncio

from app import main


def _metadata(symbols, tickers):
    async def get_json(url, _params=None):
        return {"symbols": symbols} if url.endswith("exchangeInfo") else tickers
    return get_json


def test_active_symbols_filters_and_ranks_public_binance_data(monkeypatch) -> None:
    tradable = [
        {"symbol": symbol, "status": status, "quoteAsset": "USDT", "contractType": "PERPETUAL"}
        for symbol, status in (("FASTUSDT", "TRADING"), ("QUIETUSDT", "TRADING"), ("OLDUSDT", "BREAK"), ("BAD-USDT", "TRADING"))
    ]
    tickers = [
        {"symbol": "FASTUSDT", "priceChangePercent": "4.0", "highPrice": "104", "lowPrice": "96", "quoteVolume": "100000000", "count": 200000, "lastPrice": "100"},
        {"symbol": "QUIETUSDT", "priceChangePercent": "0.1", "highPrice": "101", "lowPrice": "99", "quoteVolume": "100000000", "count": 200000, "lastPrice": "100"},
        {"symbol": "OLDUSDT", "priceChangePercent": "50", "highPrice": "150", "lowPrice": "50", "quoteVolume": "100000000", "count": 200000, "lastPrice": "100"},
        {"symbol": "BAD-USDT", "priceChangePercent": "50", "highPrice": "150", "lowPrice": "100", "quoteVolume": "100000000", "count": 200000, "lastPrice": "100"},
    ]

    class CandleService:
        get_json = staticmethod(_metadata(tradable, tickers))
        async def recent(self, *_args, **_kwargs):
            return type("History", (), {"bars": [], "stale": False, "error": None})()

    monkeypatch.setattr(main, "binance_candle_service", CandleService())
    main._active_symbols_cache.clear()
    result = asyncio.run(main.binance_active_symbols(limit=10, min_quote_volume=50_000_000, min_trades=100_000, min_movement_pct=0.5))

    assert [row["symbol"] for row in result["symbols"]] == ["FASTUSDT"]
    assert result["symbols"][0]["movement_pct"] == 4.0
    assert result["symbols"][0]["range_pct"] == 8 / 96 * 100


def test_active_symbols_ranks_by_accumulated_candle_variation(monkeypatch) -> None:
    tradable = [{"symbol": "VOLATILEUSDT", "status": "TRADING", "quoteAsset": "USDT", "contractType": "PERPETUAL"}]
    tickers = [{"symbol": "VOLATILEUSDT", "priceChangePercent": "0.6", "highPrice": "104", "lowPrice": "96", "quoteVolume": "100000000", "count": 200000, "lastPrice": "100"}]

    class CandleService:
        get_json = staticmethod(_metadata(tradable, tickers))
        async def recent(self, symbol, interval, limit, **_kwargs):
            assert (symbol, interval, limit) == ("VOLATILEUSDT", "5m", 11)
            closes = [100 + (index % 3) for index in range(11)]
            bars = [{"close": close, "time": index * 300, "open": close, "high": close, "low": close} for index, close in enumerate(closes)]
            return type("History", (), {"bars": bars, "stale": False, "error": None})()

    monkeypatch.setattr(main, "binance_candle_service", CandleService())
    main._active_symbols_cache.clear()
    result = asyncio.run(main.binance_active_symbols(limit=1, min_movement_pct=0.5, horizon=10, interval="5m"))
    row = result["symbols"][0]

    assert row["interval"] == "5m"
    assert row["horizon"] == 10
    assert row["variation_sum_pct"] > 0
    assert row["variation_average_pct"] == row["variation_sum_pct"] / 10


def test_active_symbols_reuses_recent_universe_snapshot(monkeypatch) -> None:
    main._active_symbols_cache.clear()
    calls = 0

    class CandleService:
        async def get_json(self, url, _params=None):
            nonlocal calls
            calls += 1
            return {"symbols": []} if url.endswith("exchangeInfo") else []

    monkeypatch.setattr(main, "binance_candle_service", CandleService())
    first = asyncio.run(main.binance_active_symbols(limit=7, min_movement_pct=0.37))
    second = asyncio.run(main.binance_active_symbols(limit=7, min_movement_pct=0.37))

    assert first == second
    assert calls == 2
