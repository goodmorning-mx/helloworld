export type TimedBar = { time: number };

/** Returns the closed-bar slice bounded by the committed Back Start and Finish markers. */
export function sliceManualBacktestWindow<T extends TimedBar>(bars: T[], startTime: number, finishTime: number): T[] {
  if (!Number.isFinite(startTime) || !Number.isFinite(finishTime) || finishTime <= startTime) return [];
  const startIndex = bars.findIndex(bar => Number(bar.time) === startTime);
  const finishIndex = bars.findIndex(bar => Number(bar.time) === finishTime);
  if (startIndex < 0 || finishIndex <= startIndex) return [];
  return bars.slice(startIndex, finishIndex + 1);
}
