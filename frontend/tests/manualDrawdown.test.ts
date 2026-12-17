import test from 'node:test';
import assert from 'node:assert/strict';
import { findManualMaximumDrawdown } from '../src/manualDrawdown.ts';
import type { TrackerVirtualOperation } from '../src/manualTrackerEngine.ts';

function operation(id: string, pnl: number, balanceAfter: number, status: TrackerVirtualOperation['status'] = 'CLOSED - FAILED'): TrackerVirtualOperation {
  return {
    id,
    side: 'long',
    level: 'H1',
    start: { time: Number(id), price: 100 },
    end: { time: Number(id) + 60, price: 100 },
    stop: { time: Number(id) + 60, price: 99 },
    target: { time: Number(id) + 60, price: 101 },
    closed: true,
    status,
    pnl,
    resultRoePercent: pnl,
    notional: 100,
    leverage: 1,
    balanceAfter,
    bodyAveragePercentAtOpen: 0,
    bodyAveragePercentAtClose: 0,
    finalTargetPercent: 1,
    finalTargetRoePercent: 1,
    maxRoe: { time: Number(id), price: 100, roePercent: 0, pnlUsd: 0 },
    realMaxRoe: { time: Number(id), price: 100, roePercent: 0, pnlUsd: 0 },
    minRoe: { time: Number(id), price: 100, roePercent: 0, pnlUsd: 0 },
    realMinRoe: { time: Number(id), price: 100, roePercent: 0, pnlUsd: 0 },
  };
}

test('finds the largest contiguous realized-loss run and its balance-curve interval', () => {
  const result = findManualMaximumDrawdown([
    operation('1', 5, 105, 'CLOSED - WIN'),
    operation('2', -3, 102),
    operation('3', -4, 98),
    operation('4', 1, 99, 'CLOSED - WIN'),
    operation('5', -2, 97),
    operation('6', -6, 91),
  ]);
  assert.deepEqual(result, {
    amount: 8,
    percent: 8 / 99 * 100,
    startIndex: 4,
    endIndex: 5,
    operationCount: 2,
    startBalance: 99,
    endBalance: 91,
  });
});

test('counts negative limited wins by realized PNL and returns null without losses', () => {
  const limitedWin = operation('1', -2, 98, 'CLOSED - WIN');
  const result = findManualMaximumDrawdown([limitedWin]);
  assert.equal(result?.amount, 2);
  assert.equal(result?.startIndex, 0);
  assert.equal(findManualMaximumDrawdown([operation('2', 4, 104, 'CLOSED - WIN')]), null);
});
