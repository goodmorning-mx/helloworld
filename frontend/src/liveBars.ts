export type TimedOhlcBar = { time: number; open: number; high: number; low: number; close: number };

export type LiveBarUpsertResult = 'APPENDED' | 'UPDATED' | 'STALE';

/** Keep the live array chronological and reject late events older than its tail. */
export function upsertLiveBar<T extends { time: number }>(bars: T[], next: T): LiveBarUpsertResult {
  if (!Number.isFinite(next.time)) return 'STALE';
  const last = bars[bars.length - 1];
  if (last && next.time < last.time) return 'STALE';
  if (!last || next.time > last.time) {
    bars.push(next);
    return 'APPENDED';
  }
  bars[bars.length - 1] = next;
  return 'UPDATED';
}

/** Fold a trade into the latest interval bar; late trades cannot move the tail backwards. */
export function mergeTickBar<T extends TimedOhlcBar>(bars: T[], time: number, price: number, intervalSeconds: number): T[] {
  if (!Number.isFinite(time) || !Number.isFinite(price) || !Number.isFinite(intervalSeconds) || intervalSeconds <= 0) return bars;
  const bucket = Math.floor(time / intervalSeconds) * intervalSeconds;
  const current = bars[bars.length - 1];
  if (current && bucket < current.time) return bars;
  if (current?.time === bucket) {
    current.high = Math.max(current.high, price);
    current.low = Math.min(current.low, price);
    current.close = price;
    return bars;
  }
  bars.push({ time: bucket, open: price, high: price, low: price, close: price } as T);
  return bars;
}
