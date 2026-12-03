import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveManualScanWindow } from '../src/manualScanWindow.ts';

const minuteBars = (count: number, start = 1_800_000_000) => Array.from({ length: count }, (_, index) => ({ time: start + index * 60 }));

test('resolves the Back window and zero-hour Forward at a symbol latest candle', () => {
  const bars = minuteBars(960);
  const result = resolveManualScanWindow(bars, {
    startTime: bars[480]!.time,
    finishTime: bars[959]!.time,
  }, 6);

  assert.deepEqual(result, {
    startIndex: 480,
    cutIndex: 959,
    forwardStartIndex: 959,
    forwardEndIndex: 959,
  });
});

test('a missing or stale chart Forward endpoint cannot suppress valid Back', () => {
  const bars = minuteBars(959);
  const selectedChartForwardEnd = bars.at(-1)!.time + 10 * 60;
  const result = resolveManualScanWindow(bars, {
    startTime: bars[479]!.time,
    finishTime: bars[958]!.time,
  }, 6);

  assert.ok(result, 'valid Back remains scannable even if another window endpoint differs');
  assert.equal(result.forwardStartIndex, result.cutIndex);
  assert.equal(result.forwardEndIndex, bars.length - 1);
  assert.notEqual(bars[result.forwardEndIndex]!.time, selectedChartForwardEnd);
});

test('rejects invalid or too-short Back windows', () => {
  const bars = minuteBars(20);
  assert.equal(resolveManualScanWindow(bars, { startTime: 0, finishTime: bars[10]!.time }, 6), null);
  assert.equal(resolveManualScanWindow(bars, { startTime: bars[10]!.time, finishTime: bars[9]!.time }, 1), null);
  assert.equal(resolveManualScanWindow(bars, { startTime: bars[0]!.time, finishTime: bars[4]!.time }, 6), null);
});
