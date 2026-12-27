import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateMarketMovementMetrics,
  DEFAULT_MARKET_MOVEMENT_PERIOD,
  DEFAULT_MARKET_MOVEMENT_QUANTILE,
  type MarketMovementBar,
} from '../src/marketMovementMetrics.ts';

const bar = (time: number, open: number, high: number, low: number, close: number, closed = true): MarketMovementBar => ({
  time, open, high, low, close, closed,
});

test('exports defaults N=20 and Q=0.75 and returns one row per closed candle', () => {
  assert.equal(DEFAULT_MARKET_MOVEMENT_PERIOD, 20);
  assert.equal(DEFAULT_MARKET_MOVEMENT_QUANTILE, 0.75);
  const result = calculateMarketMovementMetrics([bar(60, 100, 102, 99, 101), bar(120, 100, 103, 98, 102)]);
  assert.equal(result.length, 2);
  assert.equal(result[0]!.body_pct, 1);
  assert.equal(result[0]!.range_pct, 3);
  for (const key of ['avg_body_pct', 'median_body_pct', 'avg_range_pct', 'median_range_pct', 'movement_pct', 'absolute_movement_pct', 'amplitude_pct', 'percentile_body_pct'] as const) {
    assert.ok(Number.isNaN(result[0]![key]), `${key} should be NaN until its full lookback exists`);
  }
});

test('calculates rolling body/range mean, median and quantile independently', () => {
  const bars = [
    bar(60, 100, 103, 99, 101),  // body 1%, range 4%
    bar(120, 100, 105, 98, 102), // body 2%, range 7%
    bar(180, 100, 107, 97, 103), // body 3%, range 10%
    bar(240, 100, 109, 96, 104), // body 4%, range 13%
  ];
  const last = calculateMarketMovementMetrics(bars, { n: 4, q: 0.75 }).at(-1)!;
  assert.equal(last.avg_body_pct, 2.5);
  assert.equal(last.median_body_pct, 2.5);
  assert.equal(last.avg_range_pct, 8.5);
  assert.equal(last.median_range_pct, 8.5);
  assert.equal(last.percentile_body_pct, 3.25);
});

test('movement uses close[t-N] and amplitude uses the current N candle high/low window', () => {
  const bars = [
    bar(60, 100, 102, 99, 100),
    bar(120, 100, 110, 98, 105),
    bar(180, 105, 108, 95, 110),
  ];
  const result = calculateMarketMovementMetrics(bars, { n: 2 });
  assert.ok(Number.isNaN(result[1]!.movement_pct));
  assert.equal(result[2]!.movement_pct, 10);
  assert.equal(result[2]!.absolute_movement_pct, 10);
  assert.equal(result[2]!.amplitude_pct, (110 - 95) / 95 * 100);
});

test('ignores explicitly open candles and calculates only from closed candles without look-ahead', () => {
  const closed = [bar(60, 100, 102, 99, 101), bar(120, 100, 104, 98, 102), bar(180, 100, 106, 97, 103)];
  const withOpen = [...closed.slice(0, 2), bar(150, 1, 1000, 0.1, 900, false), closed[2]!];
  const result = calculateMarketMovementMetrics(withOpen, { n: 2 });
  assert.deepEqual(result.map(point => point.time), [60, 120, 180]);
  assert.deepEqual(result, calculateMarketMovementMetrics(closed, { n: 2 }));

  const prefix = calculateMarketMovementMetrics(closed.slice(0, 2), { n: 2 });
  assert.deepEqual(prefix, result.slice(0, 2), 'later candles must not alter earlier metric values');
});

test('protects zero denominators and rejects invalid N or Q', () => {
  const result = calculateMarketMovementMetrics([
    bar(60, 0, 2, 0, 1),
    bar(120, 1, 2, 0, 0),
  ], { n: 1 });
  assert.ok(Number.isNaN(result[0]!.body_pct));
  assert.ok(Number.isNaN(result[0]!.range_pct));
  assert.ok(Number.isNaN(result[0]!.amplitude_pct));
  assert.ok(Number.isNaN(result[1]!.movement_pct));
  assert.throws(() => calculateMarketMovementMetrics([], { n: 0 }), RangeError);
  assert.throws(() => calculateMarketMovementMetrics([], { q: 1.01 }), RangeError);
});
