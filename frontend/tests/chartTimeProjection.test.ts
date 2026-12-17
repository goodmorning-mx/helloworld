import test from 'node:test';
import assert from 'node:assert/strict';
import { projectTimestampToLogicalIndex } from '../src/chartTimeProjection.ts';

test('projects 1m operation timestamps between 5m candle positions', () => {
  const candleTimes = [0, 300, 600, 900];
  assert.equal(projectTimestampToLogicalIndex(0, candleTimes, 300), 0);
  assert.equal(projectTimestampToLogicalIndex(60, candleTimes, 300), 0.2);
  assert.equal(projectTimestampToLogicalIndex(240, candleTimes, 300), 0.8);
  assert.equal(projectTimestampToLogicalIndex(300, candleTimes, 300), 1);
  assert.equal(projectTimestampToLogicalIndex(660, candleTimes, 300), 2.2);
});

test('projects through irregular candle spacing and extends one missing live tail', () => {
  assert.equal(projectTimestampToLogicalIndex(180, [0, 360, 660], 300), 0.5);
  assert.equal(projectTimestampToLogicalIndex(720, [0, 300, 600], 300), 2.4);
  assert.equal(projectTimestampToLogicalIndex(60, [], 300), null);
});
