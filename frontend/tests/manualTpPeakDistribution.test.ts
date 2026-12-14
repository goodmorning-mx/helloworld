import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateManualTpPeakDurationDistributions, findManualTpPeakBand } from '../src/manualTpPeakDistribution.ts';
import type { ManualTpEquityPoint } from '../src/manualTrackerEngine.ts';

const curve = (peakTp: number, peakBalance = 180): ManualTpEquityPoint[] => [
  { targetPercent: 0.05, equity: 100, maxBalance: 100, minBalance: 100, pnl: 0, operations: 2, wins: 0, losses: 2 },
  { targetPercent: peakTp, equity: peakBalance, maxBalance: peakBalance, minBalance: 95, pnl: peakBalance - 100, operations: 4, wins: 3, losses: 1 },
  { targetPercent: 20, equity: 100, maxBalance: 100, minBalance: 100, pnl: 0, operations: 0, wins: 0, losses: 0 },
];

test('TP peak band reports the central 80% range of profitable symbol peaks', () => {
  const rows = [1, 2, 2.3, 3, 4, 5.5, 8, 10, 12, 18].map((tp, index) => ({ symbol: `S${index}`, curve: curve(tp) }));
  const band = findManualTpPeakBand(rows);

  assert.deepEqual(band, {
    fromPercent: 2,
    toPercent: 12,
    includedSymbols: 8,
    profitableSymbols: 10,
    scannedSymbols: 10,
  });
});

test('TP peak band ignores symbols without closed operations or positive max balance', () => {
  const noOperations = curve(3).map(point => ({ ...point, operations: 0 }));
  const noProfit = curve(4, 100);
  const band = findManualTpPeakBand([
    { symbol: 'A', curve: curve(2.3) },
    { symbol: 'B', curve: curve(5.5) },
    { symbol: 'C', curve: noOperations },
    { symbol: 'D', curve: noProfit },
  ]);

  assert.deepEqual(band, {
    fromPercent: 2.3,
    toPercent: 5.5,
    includedSymbols: 2,
    profitableSymbols: 2,
    scannedSymbols: 4,
  });
});

test('TP peak band chooses the center TP of a flat per-symbol peak', () => {
  const flatPeak = [1, 2, 3, 4].map(targetPercent => ({
    targetPercent,
    equity: 150,
    maxBalance: 150,
    minBalance: 90,
    pnl: 50,
    operations: 5,
    wins: 3,
    losses: 2,
  }));
  const band = findManualTpPeakBand([{ symbol: 'FLAT', curve: flatPeak }]);
  assert.equal(band?.fromPercent, 2.5);
  assert.equal(band?.toPercent, 2.5);
});

test('peak duration distribution uses every closed operation at the per-symbol max-balance TP', () => {
  const result = calculateManualTpPeakDurationDistributions([{
    symbol: 'ALPHA',
    curve: [curve(1, 140)[0], curve(2.3, 210)[1], curve(5.5, 190)[1]],
    optimizedTargetPercent: 2.3,
    operations: [
      { closed: true, start: { time: 1_800_000_000, price: 10 }, end: { time: 1_800_000_120, price: 11 } },
      { closed: true, start: { time: 1_800_000_200, price: 10 }, end: { time: 1_800_000_500, price: 9 } },
      { closed: false, start: { time: 1_800_000_600, price: 10 }, end: { time: 1_800_000_900, price: 11 } },
    ],
  }]);

  assert.equal(result.length, 1);
  assert.equal(result[0].targetPercent, 2.3);
  assert.deepEqual(result[0].durationsMinutes, [2, 5]);
  assert.equal(result[0].medianMinutes, 3.5);
  assert.equal(result[0].lowerQuartileMinutes, 2.75);
  assert.equal(result[0].upperQuartileMinutes, 4.25);
});

test('peak duration distribution omits operations from a TP that is not the max-balance peak', () => {
  const result = calculateManualTpPeakDurationDistributions([{
    symbol: 'BETA',
    curve: [curve(1, 140)[0], curve(2.3, 210)[1]],
    optimizedTargetPercent: 1,
    operations: [{ closed: true, start: { time: 1_800_000_000, price: 10 }, end: { time: 1_800_000_060, price: 11 } }],
  }]);
  assert.deepEqual(result, []);
});
