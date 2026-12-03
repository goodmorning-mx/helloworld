import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeTickBar, upsertLiveBar } from '../src/liveBars.ts';

const bar = (time: number, close = 10) => ({ time, open: close, high: close, low: close, close });

test('live kline upsert appends and updates the latest candle', () => {
  const bars = [bar(60)];
  assert.equal(upsertLiveBar(bars, bar(120, 11)), 'APPENDED');
  assert.equal(upsertLiveBar(bars, bar(120, 12)), 'UPDATED');
  assert.deepEqual(bars, [bar(60), bar(120, 12)]);
});

test('late kline events are ignored instead of updating a chart before its latest point', () => {
  const bars = [bar(60), bar(120)];
  assert.equal(upsertLiveBar(bars, bar(90, 9)), 'STALE');
  assert.deepEqual(bars, [bar(60), bar(120)]);
});

test('late trades cannot append an older bucket at the end of the live series', () => {
  const bars = [bar(60), bar(120)];
  mergeTickBar(bars, 119, 9, 60);
  assert.deepEqual(bars, [bar(60), bar(120)]);
});
