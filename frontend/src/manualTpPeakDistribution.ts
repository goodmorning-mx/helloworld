import { MANUAL_TRACKER_INITIAL_BALANCE_USDT, type ManualTpEquityPoint, type TrackerVirtualOperation } from './manualTrackerEngine.ts';

export type ManualTpPeakDistributionRow = { symbol: string; curve: ManualTpEquityPoint[] };
export type ManualTpPeakBand = {
  fromPercent: number;
  toPercent: number;
  includedSymbols: number;
  profitableSymbols: number;
  scannedSymbols: number;
};
export type ManualTpPeakDurationRow = ManualTpPeakDistributionRow & {
  optimizedTargetPercent: number | null;
  operations: Array<Pick<TrackerVirtualOperation, 'closed' | 'start' | 'end'>>;
};
export type ManualTpPeakDurationDistribution = {
  symbol: string;
  targetPercent: number;
  durationsMinutes: number[];
  medianMinutes: number;
  lowerQuartileMinutes: number;
  upperQuartileMinutes: number;
};
export type ManualTpAggregateBalancePeak = {
  targetPercent: number;
  sumMaxBalance: number;
  includedSymbols: number;
  activeSymbols: number;
};
export type ManualTpParetoSymbol = { symbol: string; gain: number; cumulativePercent: number };
export type ManualTpPareto = {
  targetPercent: number;
  totalGain: number;
  symbols: ManualTpParetoSymbol[];
  cutoffIndex: number;
  cutoffSymbol: string;
  coveredGain: number;
  coveredPercent: number;
};

/** Positive per-symbol max-balance gains, sorted for a Pareto chart at one fixed TP. */
export function calculateManualTpPareto(
  rows: ManualTpPeakDistributionRow[],
  targetPercent: number,
  coverage = DEFAULT_COVERAGE,
): ManualTpPareto | null {
  const target = Number(targetPercent.toFixed(2));
  const gains = rows.flatMap(row => {
    const point = row.curve.find(item => Number(item.targetPercent.toFixed(2)) === target);
    if (!point || point.operations <= 0 || !Number.isFinite(point.maxBalance)) return [];
    const gain = point.maxBalance - MANUAL_TRACKER_INITIAL_BALANCE_USDT;
    return gain > 0 ? [{ symbol: row.symbol, gain }] : [];
  }).sort((left, right) => right.gain - left.gain || left.symbol.localeCompare(right.symbol));
  const totalGain = gains.reduce((sum, item) => sum + item.gain, 0);
  if (!gains.length || totalGain <= 0) return null;

  const boundedCoverage = Math.max(0, Math.min(1, coverage));
  let cumulativeGain = 0;
  let cutoffIndex = gains.length - 1;
  for (let index = 0; index < gains.length; index += 1) {
    cumulativeGain += gains[index].gain;
    if (cumulativeGain / totalGain >= boundedCoverage) {
      cutoffIndex = index;
      break;
    }
  }
  cumulativeGain = 0;
  const symbols = gains.map(item => {
    cumulativeGain += item.gain;
    return { ...item, cumulativePercent: cumulativeGain / totalGain * 100 };
  });
  const coveredGain = symbols[cutoffIndex].gain + symbols.slice(0, cutoffIndex).reduce((sum, item) => sum + item.gain, 0);
  return {
    targetPercent: target,
    totalGain,
    symbols,
    cutoffIndex,
    cutoffSymbol: symbols[cutoffIndex].symbol,
    coveredGain,
    coveredPercent: coveredGain / totalGain * 100,
  };
}

/** TP whose per-symbol maximum balances have the greatest combined value. */
export function findManualTpAggregateBalancePeak(
  rows: ManualTpPeakDistributionRow[],
): ManualTpAggregateBalancePeak | null {
  const totals = new Map<number, ManualTpAggregateBalancePeak>();
  for (const row of rows) {
    const seen = new Set<number>();
    for (const point of row.curve) {
      if (!Number.isFinite(point.targetPercent) || !Number.isFinite(point.maxBalance)) continue;
      const targetPercent = Number(point.targetPercent.toFixed(2));
      if (seen.has(targetPercent)) continue;
      seen.add(targetPercent);
      const total = totals.get(targetPercent) ?? {
        targetPercent,
        sumMaxBalance: 0,
        includedSymbols: 0,
        activeSymbols: 0,
      };
      total.sumMaxBalance += point.maxBalance;
      total.includedSymbols += 1;
      if (point.operations > 0) total.activeSymbols += 1;
      totals.set(targetPercent, total);
    }
  }

  return [...totals.values()]
    .filter(total => total.activeSymbols > 0)
    .sort((left, right) => right.sumMaxBalance - left.sumMaxBalance || left.targetPercent - right.targetPercent)[0] ?? null;
}

const DEFAULT_COVERAGE = 0.8;

function quantile(sortedValues: number[], probability: number) {
  if (sortedValues.length === 1) return sortedValues[0];
  const position = (sortedValues.length - 1) * probability;
  const lowerIndex = Math.floor(position);
  const upperIndex = Math.ceil(position);
  const fraction = position - lowerIndex;
  return sortedValues[lowerIndex] + (sortedValues[upperIndex] - sortedValues[lowerIndex]) * fraction;
}

/** Durations of closed operations at each symbol's max-balance TP peak. */
export function calculateManualTpPeakDurationDistributions(
  rows: ManualTpPeakDurationRow[],
): ManualTpPeakDurationDistribution[] {
  return rows.flatMap(row => {
    if (row.optimizedTargetPercent == null) return [];
    const bestPoint = row.curve.filter(point => point.operations > 0 && Number.isFinite(point.maxBalance)).reduce<ManualTpEquityPoint | null>((best, point) =>
      !best || point.maxBalance > best.maxBalance || (point.maxBalance === best.maxBalance && point.equity > best.equity) ? point : best,
    null);
    if (!bestPoint || bestPoint.maxBalance <= MANUAL_TRACKER_INITIAL_BALANCE_USDT
      || Number(bestPoint.targetPercent.toFixed(2)) !== Number(row.optimizedTargetPercent.toFixed(2))) return [];
    const durationsMinutes = row.operations
      .filter(operation => operation.closed && Number.isFinite(operation.start.time) && Number.isFinite(operation.end.time) && operation.end.time >= operation.start.time)
      .map(operation => (operation.end.time - operation.start.time) / 60)
      .sort((left, right) => left - right);
    if (!durationsMinutes.length) return [];
    return [{
      symbol: row.symbol,
      targetPercent: bestPoint.targetPercent,
      durationsMinutes,
      medianMinutes: quantile(durationsMinutes, 0.5),
      lowerQuartileMinutes: quantile(durationsMinutes, 0.25),
      upperQuartileMinutes: quantile(durationsMinutes, 0.75),
    }];
  }).sort((left, right) => left.targetPercent - right.targetPercent || left.symbol.localeCompare(right.symbol));
}

function perSymbolProfitablePeak(curve: ManualTpEquityPoint[]): number | null {
  const candidates = curve.filter(point => point.operations > 0 && Number.isFinite(point.maxBalance));
  if (!candidates.length) return null;
  const peakBalance = Math.max(...candidates.map(point => point.maxBalance));
  if (peakBalance <= MANUAL_TRACKER_INITIAL_BALANCE_USDT) return null;
  const peakTargets = candidates
    .filter(point => Math.abs(point.maxBalance - peakBalance) <= 1e-8)
    .map(point => point.targetPercent)
    .filter(Number.isFinite)
    .sort((left, right) => left - right);
  if (!peakTargets.length) return null;
  const middle = Math.floor(peakTargets.length / 2);
  return peakTargets.length % 2
    ? peakTargets[middle]
    : (peakTargets[middle - 1] + peakTargets[middle]) / 2;
}

/** Central empirical range containing at least `coverage` of profitable per-symbol TP peaks. */
export function findManualTpPeakBand(
  rows: ManualTpPeakDistributionRow[],
  coverage = DEFAULT_COVERAGE,
): ManualTpPeakBand | null {
  const profitablePeaks = rows
    .map(row => perSymbolProfitablePeak(row.curve))
    .filter((target): target is number => target != null)
    .sort((left, right) => left - right);
  if (!profitablePeaks.length) return null;

  const boundedCoverage = Math.max(0, Math.min(1, coverage));
  const discardEachSide = Math.floor(((1 - boundedCoverage) * profitablePeaks.length) / 2 + 1e-9);
  const fromIndex = discardEachSide;
  const toIndex = profitablePeaks.length - discardEachSide - 1;
  return {
    fromPercent: profitablePeaks[fromIndex],
    toPercent: profitablePeaks[toIndex],
    includedSymbols: toIndex - fromIndex + 1,
    profitableSymbols: profitablePeaks.length,
    scannedSymbols: rows.length,
  };
}
