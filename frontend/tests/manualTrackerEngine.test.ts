import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateTrackerLevels, calculateTrackerSignal } from '../src/indicators.ts';
import { runTrackerVisualSimulation } from '../src/manualTrackerEngine.ts';

const makeBars = (count: number) => Array.from({ length: count }, (_, index) => {
  const close = 100 + Math.sin(index / 3.8) * 2.8 + Math.sin(index / 11) * 3.4 + index * 0.018;
  const open = close - Math.cos(index / 2.3) * 0.32;
  return {
    time: 1_800_000_000 + index * 60,
    open,
    high: Math.max(open, close) + 0.36,
    low: Math.min(open, close) - 0.36,
    close,
  };
});

test('precomputed Tracker signals preserve the exact limited-operation results', () => {
  const bars = makeBars(480);
  const period = 6;
  const levels = calculateTrackerLevels(bars, period);
  const signals = bars.map((bar, index) => calculateTrackerSignal(bar.close, levels[index] ?? null));
  const simulate = (precomputed?: typeof signals) => runTrackerVisualSimulation(
    bars,
    period,
    0.2,
    0.65,
    100,
    100,
    8,
    true,
    null,
    levels,
    true,
    period,
    4,
    precomputed,
  ).filter(operation => operation.closed);

  const baseline = simulate();
  const prefabricated = simulate(signals);
  assert.ok(baseline.length > 0, 'fixture exercises completed Tracker operations');
  assert.deepEqual(prefabricated, baseline);
});
