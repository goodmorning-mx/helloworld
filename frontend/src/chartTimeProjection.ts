/**
 * Projects an event timestamp onto the chart's logical candle axis. This lets
 * 1m Tracker fills retain their minute position when shown on a coarser chart.
 */
export function projectTimestampToLogicalIndex(timestamp: number, candles: ReadonlyArray<number | { time: number }>, intervalSeconds: number): number | null {
  if (!candles.length || !Number.isFinite(timestamp)) return null;
  const timeAt = (index: number) => typeof candles[index] === 'number' ? candles[index] as number : Number((candles[index] as { time: number }).time);
  const interval = Math.max(1, intervalSeconds);
  let low = 0;
  let high = candles.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (timeAt(middle) < timestamp) low = middle + 1;
    else high = middle;
  }
  if (low < candles.length && timeAt(low) === timestamp) return low;
  if (low === 0) return 0;
  if (low === candles.length) {
    const lastIndex = candles.length - 1;
    return lastIndex + (timestamp - timeAt(lastIndex)) / interval;
  }
  const previousTime = timeAt(low - 1);
  const nextTime = timeAt(low);
  const span = nextTime - previousTime;
  if (!(span > 0)) return low - 1;
  return low - 1 + (timestamp - previousTime) / span;
}
