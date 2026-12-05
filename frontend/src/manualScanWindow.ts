export type ManualScanBar = { time: number };

export type ManualScanWindowRequest = {
  startTime: number;
  finishTime: number;
};

export const MANUAL_SCAN_INITIAL_BACK_HOURS = 8;

/** Build a trailing marker window ending at a known closed candle timestamp. */
export function trailingManualScanWindow(
  latestClosedCandleTime: number,
  durationHours: number,
): ManualScanWindowRequest | null {
  if (
    !Number.isFinite(latestClosedCandleTime)
    || latestClosedCandleTime <= 0
    || !Number.isFinite(durationHours)
    || durationHours <= 0
  ) return null;
  return {
    startTime: latestClosedCandleTime - durationHours * 60 * 60,
    finishTime: latestClosedCandleTime,
  };
}

export type ResolvedManualScanWindow = {
  startIndex: number;
  cutIndex: number;
  forwardStartIndex: number;
  forwardEndIndex: number;
};

function nearestBarIndex(bars: ManualScanBar[], requestedTime: number): number {
  let low = 0;
  let high = bars.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (Number(bars[middle]?.time) < requestedTime) low = middle + 1;
    else high = middle;
  }
  const after = low;
  const before = Math.max(0, after - 1);
  return Math.abs(Number(bars[before]?.time) - requestedTime) <= Math.abs(Number(bars[after]?.time) - requestedTime)
    ? before
    : after;
}

/**
 * Resolve a Back/Forward study against one symbol's candle history.
 * Only the Back start and cut markers are shared from the selected chart.
 * Forward starts at that cut and ends at this symbol's latest closed candle,
 * so a stale/missing Forward endpoint from another symbol cannot invalidate Back.
 */
export function resolveManualScanWindow(
  bars: ManualScanBar[],
  requested: ManualScanWindowRequest,
  minimumBackBars: number,
  markerToleranceSeconds = 60,
): ResolvedManualScanWindow | null {
  if (
    bars.length < 2
    || !Number.isFinite(requested.startTime)
    || !Number.isFinite(requested.finishTime)
    || requested.startTime <= 0
    || requested.finishTime <= requested.startTime
  ) return null;

  const startIndex = nearestBarIndex(bars, requested.startTime);
  const cutIndex = nearestBarIndex(bars, requested.finishTime);
  if (cutIndex <= startIndex || cutIndex - startIndex < minimumBackBars) return null;
  if (Math.abs(Number(bars[startIndex]?.time) - requested.startTime) > markerToleranceSeconds) return null;
  if (Math.abs(Number(bars[cutIndex]?.time) - requested.finishTime) > markerToleranceSeconds) return null;

  const forwardEndIndex = bars.length - 1;
  if (forwardEndIndex < cutIndex) return null;
  return { startIndex, cutIndex, forwardStartIndex: cutIndex, forwardEndIndex };
}
