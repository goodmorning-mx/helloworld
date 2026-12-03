import test from 'node:test';
import assert from 'node:assert/strict';
import { sliceManualBacktestWindow } from '../src/manualBacktestWindow.ts';

const minuteBars = (count: number, start = 1_800_000_000) => Array.from({ length: count }, (_, index) => ({
  time: start + index * 60,
  open: 100 + index,
  high: 101 + index,
  low: 99 + index,
  close: 100.5 + index,
}));

test('Manual Back uses exactly the committed Start–Finish candles, including both boundaries', () => {
  const bars = minuteBars(12);
  const result = sliceManualBacktestWindow(bars, bars[3]!.time, bars[8]!.time);

  assert.deepEqual(result.map(bar => bar.time), bars.slice(3, 9).map(bar => bar.time));
  assert.equal(result[0]!.open, bars[3]!.open);
  assert.equal(result.at(-1)!.close, bars[8]!.close);
});

test('Manual Back returns no bars for missing, reversed, or identical markers', () => {
  const bars = minuteBars(12);

  assert.deepEqual(sliceManualBacktestWindow(bars, bars[2]!.time, bars[2]!.time), []);
  assert.deepEqual(sliceManualBacktestWindow(bars, bars[8]!.time, bars[3]!.time), []);
  assert.deepEqual(sliceManualBacktestWindow(bars, bars[0]!.time - 60, bars[8]!.time), []);
});
