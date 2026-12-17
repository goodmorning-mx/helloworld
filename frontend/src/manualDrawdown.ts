import type { TrackerVirtualOperation } from './manualTrackerEngine.ts';
import { MANUAL_TRACKER_INITIAL_BALANCE_USDT } from './manualTrackerEngine.ts';

export type ManualMaximumDrawdown = {
  amount: number;
  percent: number;
  startIndex: number;
  endIndex: number;
  operationCount: number;
  startBalance: number;
  endBalance: number;
};

/** Finds the deepest contiguous run of negative realized PNL on the balance curve. */
export function findManualMaximumDrawdown(operations: ReadonlyArray<TrackerVirtualOperation>): ManualMaximumDrawdown | null {
  let peakStreak: ManualMaximumDrawdown | null = null;
  let streakStart = -1;
  let streakLoss = 0;

  const finishStreak = (endIndex: number) => {
    if (streakStart < 0 || streakLoss <= 0) return;
    const startBalance = streakStart === 0
      ? MANUAL_TRACKER_INITIAL_BALANCE_USDT
      : operations[streakStart - 1]?.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT;
    const endBalance = operations[endIndex]?.balanceAfter ?? startBalance - streakLoss;
    const amount = Math.max(streakLoss, startBalance - endBalance);
    const candidate: ManualMaximumDrawdown = {
      amount,
      percent: startBalance > 0 ? amount / startBalance * 100 : 0,
      startIndex: streakStart,
      endIndex,
      operationCount: endIndex - streakStart + 1,
      startBalance,
      endBalance,
    };
    if (!peakStreak || candidate.amount > peakStreak.amount) peakStreak = candidate;
  };

  operations.forEach((operation, index) => {
    if (operation.pnl < 0) {
      if (streakStart < 0) streakStart = index;
      streakLoss += Math.abs(operation.pnl);
      return;
    }
    finishStreak(index - 1);
    streakStart = -1;
    streakLoss = 0;
  });
  finishStreak(operations.length - 1);

  return peakStreak;
}
