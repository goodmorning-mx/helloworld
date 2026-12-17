import test from 'node:test';
import assert from 'node:assert/strict';
import { projectTimestampToLogicalIndex } from '../src/chartTimeProjection.ts';

test('snaps 1m operation timestamps to their containing 5m candle', () => {
  const candleTimes = [0, 300, 600, 900];
  assert.equal(projectTimestampToLogicalIndex(0, candleTimes, 300), 0);
  assert.equal(projectTimestampToLogicalIndex(60, candleTimes, 300), 0);
  assert.equal(projectTimestampToLogicalIndex(240, candleTimes, 300), 0);
  assert.equal(projectTimestampToLogicalIndex(299, candleTimes, 300), 0);
  assert.equal(projectTimestampToLogicalIndex(300, candleTimes, 300), 1);
  assert.equal(projectTimestampToLogicalIndex(660, candleTimes, 300), 2);
});

test('snaps through irregular candle spacing and clamps to available candle slots', () => {
  assert.equal(projectTimestampToLogicalIndex(180, [0, 360, 660], 300), 0);
  assert.equal(projectTimestampToLogicalIndex(720, [0, 300, 600], 300), 2);
  assert.equal(projectTimestampToLogicalIndex(480, [0, 600, 900], 300), 1);
  assert.equal(projectTimestampToLogicalIndex(60, [], 300), null);
});
