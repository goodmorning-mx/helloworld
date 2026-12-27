import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateTrackerLevels, calculateTrackerSignal } from '../src/indicators.ts';
import { calculateAtrPercentSeries, calculateManualAtrTpFactorCurve, calculateManualTrackerNBalanceCurve, calculateSecondaryReturnEvents, MANUAL_ATR_TP_FACTOR_STEP, MANUAL_ATR_TP_MAX_FACTOR, MANUAL_N_BALANCE_CURVE_FIXED_TP_PERCENT, MANUAL_TRACKER_TP_STEP_PERCENT, optimizeManualTrackerTarget, runTrackerVisualSimulation } from '../src/manualTrackerEngine.ts';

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

test('fixed-TP N study returns all lookbacks from zero through one hundred', async () => {
  const points = await calculateManualTrackerNBalanceCurve(makeBars(120), 0.2, 8);
  assert.equal(MANUAL_N_BALANCE_CURVE_FIXED_TP_PERCENT, 0.05);
  assert.equal(points.length, 101);
  assert.deepEqual(points[0], { period: 0, maxBalance: 100, finalBalance: 100, operations: 0, wins: 0, losses: 0 });
  assert.equal(points[1].period, 1);
  assert.equal(points[100].period, 100);
  assert.ok(points.every(point => point.maxBalance >= 100));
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

test('Secondary Returns compares only prior candle bodies and places its event at the crossing close', () => {
  const bars = makeBars(480);
  const period = 2;
  const events = calculateSecondaryReturnEvents(bars, period, 9);
  const eventIndex = events.findIndex(Boolean);
  assert.ok(eventIndex >= period, 'fixture produces a Secondary Returns crossing');
  const event = events[eventIndex]!;
  assert.equal(event.time, bars[eventIndex].time);
  assert.equal(event.price, bars[eventIndex].close);

  const window = bars.slice(eventIndex - period, eventIndex);
  const expectedComparator = event.side === 'long'
    ? Math.max(...window.map(bar => Math.max(bar.open, bar.close)))
    : Math.min(...window.map(bar => Math.min(bar.open, bar.close)));
  assert.equal(event.comparisonPrice, expectedComparator);
  assert.ok(window.some(bar => bar.time === event.comparisonTime));
  assert.notEqual(event.comparisonTime, event.time, 'current candle is excluded from its own comparison window');
  assert.ok(event.side === 'long' ? event.price > expectedComparator : event.price < expectedComparator);
});

test('Secondary Returns closes and reverses the matching Manual Tracker operation at candle close', () => {
  const bars = makeBars(480);
  const period = 6;
  const levels = calculateTrackerLevels(bars, period);
  const signals = bars.map((bar, index) => calculateTrackerSignal(bar.close, levels[index] ?? null));
  const events = calculateSecondaryReturnEvents(bars, 2, 9);
  const baseline = runTrackerVisualSimulation(bars, period, 0.2, 0.65, 100, 100, 8, true, null, levels, true, undefined, undefined, signals);
  const matching = baseline.find(operation => {
    if (!operation.closed) return false;
    const entryIndex = bars.findIndex(bar => bar.time === operation.start.time);
    const closeIndex = bars.findIndex(bar => bar.time === operation.end.time);
    return events.some((event, index) => index > entryIndex && index <= closeIndex && event?.side === operation.side);
  });
  assert.ok(matching, 'fixture has an active Tracker operation crossed by a matching Secondary Returns event');
  const entryIndex = bars.findIndex(bar => bar.time === matching.start.time);
  const closeIndex = bars.findIndex((bar, index) => index > entryIndex && bar.time <= matching.end.time && events[index]?.side === matching.side);
  const selectedEvent = events[closeIndex]!;
  const secondaryEvents = bars.map(() => null);
  secondaryEvents[closeIndex] = selectedEvent;

  const result = runTrackerVisualSimulation(bars, period, 0.2, 0.65, 100, 100, 8, true, null, levels, true, undefined, undefined, signals, secondaryEvents);
  const firstOperation = result.find(operation => operation.start.time === matching.start.time);
  assert.ok(firstOperation?.closed);
  assert.equal(firstOperation.closeReason, 'SECONDARY_RETURN');
  assert.equal(firstOperation.end.time, selectedEvent.time);
  assert.equal(firstOperation.end.price, bars[closeIndex].close);
  assert.equal(firstOperation.status, firstOperation.pnl > 0 ? 'CLOSED - WIN' : 'CLOSED - FAILED');
  const reversedOperation = result.find(operation => operation.start.time === selectedEvent.time);
  assert.ok(reversedOperation, 'the opposite operation opens on the same candle close');
  assert.equal(reversedOperation.side, matching.side === 'long' ? 'short' : 'long');
  assert.equal(reversedOperation.start.price, bars[closeIndex].close);
});

test('TP optimization reports the maximum compounded balance for every 0.05% candidate', async () => {
  const result = await optimizeManualTrackerTarget(makeBars(180), 6, 0.2, 8);
  const candidatesWithOperations = result.curve.filter(point => point.operations > 0);

  assert.equal(result.curve.length, 400);
  assert.equal(result.curve[0].targetPercent, MANUAL_TRACKER_TP_STEP_PERCENT);
  assert.equal(result.curve.at(-1)?.targetPercent, 20);
  assert.ok(candidatesWithOperations.length > 0, 'fixture exercises TP candidates with closed operations');
  assert.ok(result.curve.every(point => point.maxBalance >= 100));

  const maximum = candidatesWithOperations.reduce((best, point) =>
    point.maxBalance > best.maxBalance || (point.maxBalance === best.maxBalance && point.equity > best.equity) ? point : best,
  );
  assert.equal(result.targetPercent, maximum.targetPercent);
  assert.equal(result.pnl, maximum.pnl);
});

test('ATR% uses Wilder true range and is normalized by the candle close', () => {
  const bars = [
    { high: 102, low: 99, close: 100 },
    { high: 104, low: 100, close: 102 },
    { high: 103, low: 100, close: 101 },
  ];
  const result = calculateAtrPercentSeries(bars, 2);

  assert.equal(result[0], null);
  assert.ok(Math.abs((result[1] ?? 0) - (3.5 / 102 * 100)) < 1e-10);
  assert.ok(Math.abs((result[2] ?? 0) - (3.25 / 101 * 100)) < 1e-10);
});

test('ATR% series is causal and unchanged by candles added after the sampled point', () => {
  const bars = makeBars(80);
  const complete = calculateAtrPercentSeries(bars, 14);
  const prefix = calculateAtrPercentSeries(bars.slice(0, 48), 14);
  assert.deepEqual(complete.slice(0, prefix.length), prefix);
});

test('ATR TP factor study evaluates a bounded factor grid and compounds on independent Back equity', async () => {
  const points = await calculateManualAtrTpFactorCurve(makeBars(150), 6, 5, 0.2, 8);

  assert.equal(points.length, MANUAL_ATR_TP_MAX_FACTOR / MANUAL_ATR_TP_FACTOR_STEP);
  assert.equal(points[0].factor, MANUAL_ATR_TP_FACTOR_STEP);
  assert.equal(points[points.length - 1].factor, MANUAL_ATR_TP_MAX_FACTOR);
  assert.ok(points.every(point => Number.isFinite(point.equity) && Number.isFinite(point.maxBalance) && point.maxBalance >= 100));
  assert.ok(points[0].averageTargetPercent > 0);
  assert.ok(points[points.length - 1].averageTargetPercent >= points[0].averageTargetPercent);
});
