/**
 * Snaps an event timestamp to the logical index of its containing chart candle.
 * Events from a 1m Tracker therefore align to a real 5m candle instead of
 * floating between candle slots on the context chart.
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

  // Logical positions correspond to candle slots, so choose the last candle
  // whose open time is at or before the event. Never interpolate a fractional
  // index: a 1m operation inside a 5m candle belongs to that 5m candle.
  const previousIndex = low - 1;
  const previousTime = timeAt(previousIndex);
  if (timestamp - previousTime < interval) return previousIndex;

  // If the feed has a gap, select the closest existing candle slot. This keeps
  // the drawing attached to a real candle without inventing positions.
  if (low >= candles.length) return candles.length - 1;
  const nextTime = timeAt(low);
  return timestamp - previousTime <= nextTime - timestamp ? previousIndex : low;
}
