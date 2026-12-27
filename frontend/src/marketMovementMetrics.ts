export const DEFAULT_MARKET_MOVEMENT_PERIOD = 20;
export const DEFAULT_MARKET_MOVEMENT_QUANTILE = 0.75;

export type MarketMovementBar = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Explicitly false candles are ignored; callers should otherwise pass closed candles only. */
  closed?: boolean;
};

export type MarketMovementMetricPoint = {
  time: number;
  body_pct: number;
  range_pct: number;
  avg_body_pct: number;
  median_body_pct: number;
  avg_range_pct: number;
  median_range_pct: number;
  movement_pct: number;
  absolute_movement_pct: number;
  amplitude_pct: number;
  percentile_body_pct: number;
};

export type MarketMovementMetricOptions = {
  /** Number of closed candles in each rolling window. Defaults to 20. */
  n?: number;
  /** Rolling body percentile in [0, 1]. Defaults to 0.75. */
  q?: number;
};

const notAvailable = Number.NaN;

function windowQuantile(values: number[], quantile: number): number {
  if (!values.length || values.some(value => !Number.isFinite(value))) return notAvailable;
  const sorted = [...values].sort((left, right) => left - right);
  const position = (sorted.length - 1) * quantile;
  const lowerIndex = Math.floor(position);
  const upperIndex = Math.ceil(position);
  const fraction = position - lowerIndex;
  return sorted[lowerIndex]! + (sorted[upperIndex]! - sorted[lowerIndex]!) * fraction;
}

function mean(values: number[]): number {
  if (!values.length || values.some(value => !Number.isFinite(value))) return notAvailable;
  return values.reduce((total, value) => total + value, 0) / values.length;
}

/**
 * Calculate independent OHLC movement references from closed candles only.
 * Rolling windows include the current closed candle and the preceding N - 1
 * closed candles. `movement_pct` compares the current close with close[t-N],
 * so it needs N + 1 candles. Incomplete windows return NaN.
 */
export function calculateMarketMovementMetrics(
  bars: readonly MarketMovementBar[],
  options: MarketMovementMetricOptions = {},
): MarketMovementMetricPoint[] {
  const n = Math.round(options.n ?? DEFAULT_MARKET_MOVEMENT_PERIOD);
  const q = options.q ?? DEFAULT_MARKET_MOVEMENT_QUANTILE;
  if (!Number.isFinite(n) || n < 1) throw new RangeError('N must be a positive integer.');
  if (!Number.isFinite(q) || q < 0 || q > 1) throw new RangeError('Q must be between 0 and 1.');

  const closedBars = bars
    .filter(bar => bar.closed !== false)
    .map((bar, index) => ({ bar, index }))
    .sort((left, right) => Number(left.bar.time) - Number(right.bar.time) || left.index - right.index)
    .map(({ bar }) => bar);
  const bodyPercent = closedBars.map(bar => Number.isFinite(bar.open) && bar.open > 0 && Number.isFinite(bar.close)
    ? Math.abs(bar.close - bar.open) / bar.open * 100
    : notAvailable);
  const rangePercent = closedBars.map(bar => Number.isFinite(bar.open) && bar.open > 0 && Number.isFinite(bar.high) && Number.isFinite(bar.low)
    ? (bar.high - bar.low) / bar.open * 100
    : notAvailable);

  return closedBars.map((bar, index) => {
    const rollingStart = index - n + 1;
    const bodyWindow = rollingStart >= 0 ? bodyPercent.slice(rollingStart, index + 1) : [];
    const rangeWindow = rollingStart >= 0 ? rangePercent.slice(rollingStart, index + 1) : [];
    const laggedClose = index >= n ? closedBars[index - n]!.close : notAvailable;
    const movementPercent = Number.isFinite(bar.close) && bar.close > 0 && Number.isFinite(laggedClose) && laggedClose > 0
      ? (bar.close - laggedClose) / laggedClose * 100
      : notAvailable;
    const amplitudeWindow = rollingStart >= 0 ? closedBars.slice(rollingStart, index + 1) : [];
    const amplitudeHigh = amplitudeWindow.length === n ? Math.max(...amplitudeWindow.map(item => item.high)) : notAvailable;
    const amplitudeLow = amplitudeWindow.length === n ? Math.min(...amplitudeWindow.map(item => item.low)) : notAvailable;
    const amplitudePercent = Number.isFinite(amplitudeHigh) && Number.isFinite(amplitudeLow)
      && amplitudeHigh >= amplitudeLow && amplitudeLow > 0
      ? (amplitudeHigh - amplitudeLow) / amplitudeLow * 100
      : notAvailable;

    return {
      time: Number(bar.time),
      body_pct: bodyPercent[index]!,
      range_pct: rangePercent[index]!,
      avg_body_pct: bodyWindow.length === n ? mean(bodyWindow) : notAvailable,
      median_body_pct: bodyWindow.length === n ? windowQuantile(bodyWindow, 0.5) : notAvailable,
      avg_range_pct: rangeWindow.length === n ? mean(rangeWindow) : notAvailable,
      median_range_pct: rangeWindow.length === n ? windowQuantile(rangeWindow, 0.5) : notAvailable,
      movement_pct: movementPercent,
      absolute_movement_pct: Number.isFinite(movementPercent) ? Math.abs(movementPercent) : notAvailable,
      amplitude_pct: amplitudePercent,
      percentile_body_pct: bodyWindow.length === n ? windowQuantile(bodyWindow, q) : notAvailable,
    };
  });
}
