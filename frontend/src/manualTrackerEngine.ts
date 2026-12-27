import { calculateSslChannel, calculateTrackerCloseReason, calculateTrackerLevels, calculateTrackerSignal } from './indicators.ts';
import { tradingCosts } from './tradingCosts.ts';
import type { MarketBar } from './marketData.ts';

export const MANUAL_TRACKER_INITIAL_BALANCE_USDT = 100;

export type TrackerExtremePoint = { time: number; price: number; roePercent: number; pnlUsd: number };
export type TrackerVirtualOperation = {
  id: string;
  side: 'long' | 'short';
  level: 'H1' | 'H2' | 'L1' | 'L2';
  start: { time: number; price: number };
  end: { time: number; price: number };
  stop: { time: number; price: number };
  target: { time: number; price: number };
  closed: boolean;
  closeReason?: 'TP' | 'SL' | 'SECONDARY_RETURN';
  status: 'OPEN' | 'CLOSED - WIN' | 'CLOSED - FAILED';
  rawStatus?: 'CLOSED - WIN' | 'CLOSED - FAILED';
  limited?: boolean;
  limitedStopRoePercent?: number;
  pnl: number;
  resultRoePercent: number;
  notional: number;
  leverage: number;
  fees?: number;
  balanceAfter?: number;
  bodyAveragePercentAtOpen: number;
  bodyAveragePercentAtClose: number;
  finalTargetPercent: number;
  finalTargetRoePercent: number;
  maxRoe: TrackerExtremePoint;
  realMaxRoe: TrackerExtremePoint;
  minRoe: TrackerExtremePoint;
  realMinRoe: TrackerExtremePoint;
};
export type ManualTrackerCutResult = {
  cutTime: number;
  targetPercent: number | null;
  lossLimitPercent: number | null;
  calibrationPnl: number | null;
  calibrationFinalBalance: number | null;
  calibrationOperations: number;
  calibrationWins: number;
  calibrationLosses: number;
  calibrationOperationDetails: TrackerVirtualOperation[];
  calibrationTpEquityCurve: ManualTpEquityPoint[];
  calibrationCurveSignature: string;
  forwardPnl: number | null;
  forwardFinalBalance: number | null;
  forwardOperations: number;
  forwardWins: number;
  forwardLosses: number;
  forwardOperationDetails: TrackerVirtualOperation[];
  forwardWinRate: number;
  forwardMaxDrawdownPercent: number | null;
  status: 'READY' | 'NOT_ENOUGH_HISTORY' | 'NO_CALIBRATION_OPERATIONS' | 'NO_FORWARD_OPERATIONS' | 'SCAN_ERROR';
};
export type ManualTpEquityPoint = { targetPercent: number; equity: number; maxBalance: number; minBalance: number; pnl: number; operations: number; wins: number; losses: number };
export const MANUAL_N_BALANCE_CURVE_FIXED_TP_PERCENT = 0.05;
export type ManualNBalancePoint = { period: number; maxBalance: number; finalBalance: number; operations: number; wins: number; losses: number };
export type ManualAtrTpFactorPoint = {
  factor: number;
  equity: number;
  maxBalance: number;
  minBalance: number;
  pnl: number;
  operations: number;
  wins: number;
  losses: number;
  averageTargetPercent: number;
};
export type ManualScannerDisplayResult = {
  source: 'MANUAL' | 'COMBINED'; pnl: number; maxPnl: number; maxBalance: number; targetPercent: number;
  operations: number; wins: number; losses: number; bars: number; lossLimitPercent?: number;
  operationDetails?: TrackerVirtualOperation[]; forwardOperationDetails?: TrackerVirtualOperation[];
  startTime?: number; finishTime?: number; curveSignature?: string;
};
export type ManualScannerCombinedResult = ManualTrackerCutResult & {
  symbol: string;
  startTime: number;
  forwardStartTime: number;
  forwardEndTime: number;
  deferWinningCloseToFiveMinuteBoundary?: boolean;
};
export type ManualScanArtifact = {
  schemaVersion: 1 | 2 | 3;
  scanId: string | null;
  symbol: string;
  signature: string;
  savedAt: number;
  bars: MarketBar[];
  result: ManualScannerCombinedResult;
};

export function emptyManualScannerCombinedResult(
  symbol: string,
  startTime: number,
  cutTime: number,
  status: 'NOT_ENOUGH_HISTORY' | 'SCAN_ERROR',
): ManualScannerCombinedResult {
  return {
    symbol,
    startTime,
    cutTime,
    forwardStartTime: cutTime,
    forwardEndTime: cutTime,
    targetPercent: null,
    lossLimitPercent: null,
    calibrationPnl: null,
    calibrationFinalBalance: null,
    calibrationOperations: 0,
    calibrationWins: 0,
    calibrationLosses: 0,
    calibrationOperationDetails: [],
    calibrationTpEquityCurve: [],
    calibrationCurveSignature: '',
    forwardPnl: null,
    forwardFinalBalance: null,
    forwardOperations: 0,
    forwardWins: 0,
    forwardLosses: 0,
    forwardOperationDetails: [],
    forwardWinRate: 0,
    forwardMaxDrawdownPercent: null,
    status,
  };
}

export function manualCombinedCacheSignature(
  bars: MarketBar[],
  parameters: { startIndex: number; cutIndex: number; forwardStartIndex: number; forwardEndIndex: number; period: number; stop: number; leverage: number; deferWinningCloseToFiveMinuteBoundary?: boolean },
) {
  // Two independent 32-bit rolling hashes make a compact IndexedDB key while
  // covering every candle value used by both the fit and forward simulation.
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  const mix = (value: string) => {
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      first = Math.imul(first ^ code, 0x01000193);
      second = Math.imul(second ^ (code + index), 0x85ebca6b);
    }
  };
  // Keep the long-established signature unchanged while the option is off.
  const signatureParameters = parameters.deferWinningCloseToFiveMinuteBoundary
    ? parameters
    : { ...parameters, deferWinningCloseToFiveMinuteBoundary: undefined };
  mix(JSON.stringify(signatureParameters));
  for (const bar of bars) mix(`${bar.time},${bar.open},${bar.high},${bar.low},${bar.close};`);
  return `${(first >>> 0).toString(16)}-${(second >>> 0).toString(16)}-${bars.length}`;
}
export type TrackerScannerOperation = {
  side: 'LONG' | 'SHORT'; entry_time: number; entry_price: number; exit_time: number; exit_price: number;
  min_roe: number; min_roe_time: number; min_roe_price: number; max_roe: number; max_roe_time: number; max_roe_price: number;
  real_min_roe: number; real_min_roe_time: number; real_min_roe_price: number; real_max_roe: number; real_max_roe_time: number; real_max_roe_price: number;
  raw_min_roe?: number; pnl: number; raw_pnl?: number; limited?: boolean;
  fees: number; notional: number; leverage: number; level: 'H1' | 'H2' | 'L1' | 'L2';
  body_average_percent_at_open: number; body_average_percent_at_close: number;
  close_reason: 'TP' | 'SL'; status: 'WIN' | 'FAIL'; raw_status?: 'WIN' | 'FAIL';
  result_roe: number; raw_result_roe?: number; balance_after: number; duration_minutes: number;
};
export function trackerOperationsFromScanner(records: TrackerScannerOperation[], targetPercent: number, stopPercent: number): TrackerVirtualOperation[] {
  return records.map((record, index) => {
    const direction = record.side === 'LONG' ? 1 : -1;
    const originalStatus = record.raw_status ?? record.status;
    const legacyLimitedWin = record.raw_status != null && record.raw_status !== record.status;
    const limited = record.limited ?? legacyLimitedWin;
    const legacyLimitedPnl = record.result_roe / 100 / Math.max(1, record.leverage) * record.notional - record.fees;
    const point = (roePercent: number, time: number, closePrice?: number): TrackerExtremePoint => ({
      time,
      price: closePrice ?? record.entry_price * (1 + direction * roePercent / Math.max(1, record.leverage) / 100),
      roePercent,
      pnlUsd: roePercent / Math.max(1, record.leverage) / 100 * record.notional,
    });
    const entry = { time: record.entry_time, price: record.entry_price };
    const exit = { time: record.exit_time, price: record.exit_price };
    const min = point(record.min_roe, record.min_roe_time, record.min_roe_price);
    const max = point(record.max_roe, record.max_roe_time, record.max_roe_price);
    return {
      id: `scanner-tracker-${record.entry_time}-${record.side}-${index}`,
      side: record.side.toLowerCase() as 'long' | 'short', level: record.level,
      start: entry, end: exit,
      stop: { time: entry.time, price: entry.price * (1 - direction * Math.abs(stopPercent) / 100) },
      target: { time: exit.time, price: entry.price * (1 + direction * Math.abs(targetPercent) / 100) },
      closed: true, closeReason: record.close_reason,
      status: originalStatus === 'WIN' ? 'CLOSED - WIN' : 'CLOSED - FAILED',
      rawStatus: originalStatus === 'WIN' ? 'CLOSED - WIN' : 'CLOSED - FAILED',
      limited,
      pnl: limited && record.limited == null ? legacyLimitedPnl : record.pnl, resultRoePercent: record.result_roe, notional: record.notional, leverage: record.leverage,
      fees: record.fees, balanceAfter: record.balance_after,
      bodyAveragePercentAtOpen: record.body_average_percent_at_open, bodyAveragePercentAtClose: record.body_average_percent_at_close,
      finalTargetPercent: Math.abs((record.raw_result_roe ?? record.result_roe) / Math.max(1, record.leverage)),
      finalTargetRoePercent: Math.abs(record.raw_result_roe ?? record.result_roe),
      maxRoe: max, realMaxRoe: point(record.real_max_roe, record.real_max_roe_time, record.real_max_roe_price),
      minRoe: min, realMinRoe: point(record.real_min_roe, record.real_min_roe_time, record.real_min_roe_price),
    };
  });
}
export type TrackerLossLimitSummary = { limit: number; winsKept: number; lossesLimited: number; winCoverage: number; lossCoverage: number; targetDistance: number };

export type SecondaryReturnEvent = { time: number; price: number; comparisonTime: number; comparisonPrice: number; side: 'long' | 'short' };

export function calculateSecondaryReturnEvents(
  bars: Array<{ time: number; open: number; high: number; low: number; close: number }>,
  period: number,
  sslPeriod: number,
): Array<SecondaryReturnEvent | null> {
  const lookback = Math.max(1, Math.min(100, Math.round(period)));
  const ssl = calculateSslChannel(bars, sslPeriod);
  return bars.map((bar, index) => {
    if (index < lookback || ssl.regimeAge[index] <= 0 || !(bar.close > 0)) return null;
    let priorBodyMax = Number.NEGATIVE_INFINITY;
    let priorBodyMin = Number.POSITIVE_INFINITY;
    let priorBodyMaxIndex = -1;
    let priorBodyMinIndex = -1;
    for (let previous = index - lookback; previous < index; previous += 1) {
      const previousBar = bars[previous];
      const bodyMax = Math.max(previousBar.open, previousBar.close);
      const bodyMin = Math.min(previousBar.open, previousBar.close);
      if (bodyMax >= priorBodyMax) {
        priorBodyMax = bodyMax;
        priorBodyMaxIndex = previous;
      }
      if (bodyMin <= priorBodyMin) {
        priorBodyMin = bodyMin;
        priorBodyMinIndex = previous;
      }
    }
    if (!ssl.bullish[index] && bar.close > priorBodyMax && priorBodyMaxIndex >= 0) {
      const comparison = bars[priorBodyMaxIndex];
      return { time: Number(bar.time), price: bar.close, comparisonTime: Number(comparison.time), comparisonPrice: priorBodyMax, side: 'long' };
    }
    if (ssl.bullish[index] && bar.close < priorBodyMin && priorBodyMinIndex >= 0) {
      const comparison = bars[priorBodyMinIndex];
      return { time: Number(bar.time), price: bar.close, comparisonTime: Number(comparison.time), comparisonPrice: priorBodyMin, side: 'short' };
    }
    return null;
  });
}

export function findBestTrackerLossLimit(operations: TrackerVirtualOperation[], fixedStopPercent: number): TrackerLossLimitSummary {
  if (!operations.length) return { limit: 0, winsKept: 0, lossesLimited: 0, winCoverage: 0, lossCoverage: 0, targetDistance: 0 };
  // MINROE is leveraged ROE; convert the fixed price stop into the same unit
  // before choosing a historical limit, so Limited cannot trigger sooner.
  const floor = Math.abs(fixedStopPercent) * Math.max(1, operations[0].leverage);
  const wins = operations.filter(operation => operation.status === 'CLOSED - WIN');
  const losses = operations.filter(operation => operation.status === 'CLOSED - FAILED');
  const candidates = [...new Set([0, floor, ...operations.map(operation => Math.max(0, -operation.minRoe.roePercent))])].sort((a, b) => a - b);
  const evaluated = candidates.map(limit => {
    const winsKept = wins.filter(operation => operation.minRoe.roePercent >= -limit).length;
    const lossesLimited = losses.filter(operation => operation.minRoe.roePercent <= -limit).length;
    const winCoverage = wins.length ? winsKept / wins.length : 0;
    const lossCoverage = losses.length ? lossesLimited / losses.length : 0;
    return { limit, winsKept, lossesLimited, winCoverage, lossCoverage, targetDistance: Math.abs(winCoverage - .8) + Math.abs(lossCoverage - .8) };
  });
  const aboveFixedStop = evaluated.filter(item => item.limit >= floor);
  const feasible = aboveFixedStop.filter(item => item.winCoverage >= .8 && item.lossCoverage >= .8);
  return [...(feasible.length ? feasible : aboveFixedStop)].sort((a, b) => a.targetDistance - b.targetDistance || a.limit - b.limit)[0] ?? { limit: floor, winsKept: 0, lossesLimited: 0, winCoverage: 0, lossCoverage: 0, targetDistance: 0 };
}

export function applyTrackerLossLimit(operations: TrackerVirtualOperation[], summary: TrackerLossLimitSummary): number[] {
  return operations.map(operation => {
    if (operation.minRoe.roePercent > -summary.limit) return operation.pnl;
    const grossLimitedPnl = -(summary.limit / 100 / Math.max(1, operation.leverage)) * operation.notional;
    return Math.max(operation.pnl, grossLimitedPnl - tradingCosts('binance', operation.notional).total);
  });
}

export function runTrackerVisualSimulation(
  bars: Array<{ time: number; open: number; high: number; low: number; close: number }>,
  trackerPeriod: number,
  stopPercent: number,
  targetPercent: number,
  initialBalance: number,
  riskPercent: number,
  leverage: number,
  includeLastBar = false,
  openTargetOverride?: { id: string; targetPercent: number } | null,
  precomputedLevels?: ReturnType<typeof calculateTrackerLevels>,
  useFullMargin = false,
  startIndex = Math.max(1, Math.round(trackerPeriod)),
  lossLimitRoePercent?: number,
  precomputedSignals?: Array<ReturnType<typeof calculateTrackerSignal>>,
  secondaryReturnEvents?: Array<SecondaryReturnEvent | null>,
  targetPercentByIndex?: number[],
  deferWinningCloseToFiveMinuteBoundary = false,
): TrackerVirtualOperation[] {
  // In live mode the last candle can still be forming, so leave it out. During
  // replay every candle is historical/closed and must be evaluated immediately.
  const closedBars = includeLastBar ? bars : bars.slice(0, -1);
  const levels = precomputedLevels ?? calculateTrackerLevels(closedBars, trackerPeriod);
  const operations: TrackerVirtualOperation[] = [];
  const awaitingFirstPostEntryCandle = new Set<string>();
  let openOperation: TrackerVirtualOperation | null = null;
  let pendingFiveMinuteWinBoundary: number | null = null;
  let pendingFiveMinuteWinReason: 'TP' | 'SECONDARY_RETURN' | null = null;
  let balance = Math.max(0, initialBalance);
  const stopDistance = Math.max(Math.abs(stopPercent) / 100, 0.000001);
  const bodyAveragePercent = (index: number) => {
    const sample = closedBars.slice(Math.max(0, index - 4), index + 1);
    if (!sample.length) return 0;
    return sample.reduce((sum, bar) => sum + (bar.open > 0 ? Math.abs(bar.close - bar.open) / bar.open * 100 : 0), 0) / sample.length;
  };
  const extremePoint = (time: number, price: number, entry: number, side: 'long' | 'short', notional: number) => {
    const direction = side === 'long' ? 1 : -1;
    const move = entry > 0 ? ((price - entry) / entry) * direction : 0;
    return { time, price, roePercent: move * Math.max(1, leverage) * 100, pnlUsd: move * notional };
  };
  const createOperation = (index: number, time: number, price: number, side: 'long' | 'short', level: TrackerVirtualOperation['level']) => {
    const riskAmount = balance * Math.max(0, riskPercent) / 100;
    const notional = useFullMargin
      ? balance * Math.max(1, leverage)
      : Math.min(riskAmount / stopDistance, balance * Math.max(1, leverage));
    if (!(notional > 0) || !(price > 0)) return null;
    const direction = side === 'long' ? 1 : -1;
    const stopPrice = price * (1 - direction * stopDistance);
    const id = `tracker-visual-${time}-${side}`;
    const indexedTarget = targetPercentByIndex?.[index];
    const operationTargetPercent = openTargetOverride?.id === id
      ? Math.abs(openTargetOverride.targetPercent)
      : Number.isFinite(indexedTarget)
        ? Math.max(.05, Math.min(20, Math.abs(Number(indexedTarget))))
        : Math.abs(targetPercent);
    const targetPrice = price * (1 + direction * operationTargetPercent / 100);
    const point = extremePoint(time, price, price, side, notional);
    awaitingFirstPostEntryCandle.add(id);
    return { id, side, level, start: { time, price }, end: { time, price }, stop: { time, price: stopPrice }, target: { time, price: targetPrice }, closed: false, status: 'OPEN' as const, pnl: 0, resultRoePercent: 0, notional, leverage: Math.max(1, leverage), fees: 0, balanceAfter: balance, bodyAveragePercentAtOpen: bodyAveragePercent(index), bodyAveragePercentAtClose: 0, finalTargetPercent: operationTargetPercent, finalTargetRoePercent: operationTargetPercent * Math.max(1, leverage), maxRoe: point, realMaxRoe: point, minRoe: point, realMinRoe: point };
  };
  const updateExtremes = (operation: TrackerVirtualOperation, bar: { time: number; high: number; low: number; close: number }) => {
    const candidates = [
      { key: 'maxRoe' as const, point: extremePoint(Number(bar.time), operation.side === 'long' ? bar.high : bar.low, operation.start.price, operation.side, operation.notional), favorable: true },
      { key: 'realMaxRoe' as const, point: extremePoint(Number(bar.time), bar.close, operation.start.price, operation.side, operation.notional), favorable: true },
      { key: 'minRoe' as const, point: extremePoint(Number(bar.time), operation.side === 'long' ? bar.low : bar.high, operation.start.price, operation.side, operation.notional), favorable: false },
      { key: 'realMinRoe' as const, point: extremePoint(Number(bar.time), bar.close, operation.start.price, operation.side, operation.notional), favorable: false },
    ];
    // A signal enters at this candle's close. Initialize excursions from the
    // next completed candle so the entry candle's high/low never contributes.
    if (awaitingFirstPostEntryCandle.delete(operation.id)) {
      return candidates.reduce((next, candidate) => ({ ...next, [candidate.key]: candidate.point }), operation);
    }
    let next = { ...operation };
    candidates.forEach(candidate => {
      const current = next[candidate.key];
      const improves = candidate.favorable ? candidate.point.roePercent > current.roePercent : candidate.point.roePercent < current.roePercent;
      if (improves) next = { ...next, [candidate.key]: candidate.point };
    });
    return next;
  };
  const makeSignal = (index: number) => {
    const bar = closedBars[index];
    const level = levels[index];
    return precomputedSignals ? precomputedSignals[index] ?? null : calculateTrackerSignal(bar.close, level);
  };
  for (let index = Math.max(1, Math.round(trackerPeriod), Math.round(startIndex)); index < closedBars.length; index += 1) {
    const bar = closedBars[index];
    if (openOperation) {
      openOperation = updateExtremes(openOperation, bar);
      const direction = openOperation.side === 'long' ? 1 : -1;
      const closeRoe = ((bar.close - openOperation.start.price) / openOperation.start.price) * direction;
      const signal = makeSignal(index);
      const rawReason = calculateTrackerCloseReason(openOperation.side, openOperation.start.price, bar.close, stopPercent, openOperation.finalTargetPercent);
      // A TP is only a WIN after the close also reaches the opposite Tracker
      // side: LONG needs H1/H2, SHORT needs L1/L2.
      const reason = rawReason === 'TP' && (!signal || (openOperation.side === 'long' ? signal.side !== 'short' : signal.side !== 'long')) ? null : rawReason;
      const secondaryReturnReason: 'SECONDARY_RETURN' | null = secondaryReturnEvents?.[index]?.side === openOperation.side ? 'SECONDARY_RETURN' : null;
      let exitReason: 'TP' | 'SL' | 'SECONDARY_RETURN' | null = reason ?? secondaryReturnReason;
      const secondaryGrossPnl = closeRoe * openOperation.notional;
      const secondaryNetPnl = secondaryGrossPnl - tradingCosts('binance', openOperation.notional).total;
      const currentExitIsWin = exitReason === 'TP' || (exitReason === 'SECONDARY_RETURN' && secondaryNetPnl > 0);
      const candleCloseTime = Number(bar.time) + 60;
      if (deferWinningCloseToFiveMinuteBoundary) {
        if (pendingFiveMinuteWinBoundary != null) {
          const immediateLoss = reason === 'SL' || (exitReason === 'SECONDARY_RETURN' && secondaryNetPnl <= 0);
          if (immediateLoss) {
            pendingFiveMinuteWinBoundary = null;
            pendingFiveMinuteWinReason = null;
          } else if (candleCloseTime >= pendingFiveMinuteWinBoundary) {
            // The win signal is latched until the containing 5m candle closes;
            // execution uses that candle's final 1m close price.
            exitReason = pendingFiveMinuteWinReason;
            pendingFiveMinuteWinBoundary = null;
            pendingFiveMinuteWinReason = null;
          } else {
            exitReason = null;
          }
        } else if (currentExitIsWin) {
          const fiveMinuteBoundary = (Math.floor(Number(bar.time) / 300) + 1) * 300;
          if (candleCloseTime < fiveMinuteBoundary) {
            pendingFiveMinuteWinBoundary = fiveMinuteBoundary;
            pendingFiveMinuteWinReason = exitReason as 'TP' | 'SECONDARY_RETURN';
            exitReason = null;
          }
        }
      }
      if (exitReason) {
        // The operation is filled and closed at the completed candle close,
        // never at the projected intrabar SL/TP level.
        const exitPrice = bar.close;
        const grossPnl = ((exitPrice - openOperation.start.price) / openOperation.start.price) * direction * openOperation.notional;
        const fees = tradingCosts('binance', openOperation.notional).total;
        const limited = lossLimitRoePercent != null && Math.abs(lossLimitRoePercent) > 0 && openOperation.minRoe.roePercent <= -Math.abs(lossLimitRoePercent);
        const pnl = limited
          ? -(Math.abs(lossLimitRoePercent) / 100 / Math.max(1, leverage)) * openOperation.notional - fees
          : grossPnl - fees;
        balance = Math.max(0, balance + pnl);
        const isWin = exitReason === 'TP' || (exitReason === 'SECONDARY_RETURN' && pnl > 0);
        const closedOperation = { ...openOperation, end: { time: Number(bar.time), price: exitPrice }, closed: true, closeReason: exitReason, status: isWin ? 'CLOSED - WIN' as const : 'CLOSED - FAILED' as const, rawStatus: isWin ? 'CLOSED - WIN' as const : 'CLOSED - FAILED' as const, limited, limitedStopRoePercent: limited ? Math.abs(lossLimitRoePercent) : undefined, pnl, fees, balanceAfter: balance, resultRoePercent: limited ? -Math.abs(lossLimitRoePercent) : closeRoe * Math.max(1, leverage) * 100, bodyAveragePercentAtClose: bodyAveragePercent(index), finalTargetPercent: Math.abs(closeRoe * 100), finalTargetRoePercent: Math.abs(closeRoe * Math.max(1, leverage) * 100) };
        operations.push(closedOperation);
        openOperation = null;
        pendingFiveMinuteWinBoundary = null;
        pendingFiveMinuteWinReason = null;
        if (exitReason === 'TP') {
          // A WIN reverses immediately at this candle's closing price. The
          // next position is still virtual and remains the only open one.
          openOperation = createOperation(index, Number(bar.time), exitPrice, closedOperation.side === 'long' ? 'short' : 'long', closedOperation.level);
        } else if (exitReason === 'SL') {
          // After a FAIL, evaluate this same closed candle with Tracker. The
          // replacement is not forced to be opposite; Tracker decides its side.
          const retrySignal = signal;
          openOperation = retrySignal
            ? createOperation(index, Number(bar.time), exitPrice, retrySignal.side, retrySignal.level)
            : null;
        } else if (exitReason === 'SECONDARY_RETURN') {
          // Secondary Returns flips direction at the same completed candle
          // close, mirroring the Tracker's immediate reversal after a TP.
          openOperation = createOperation(index, Number(bar.time), exitPrice, closedOperation.side === 'long' ? 'short' : 'long', closedOperation.level);
        }
        continue;
      }
      const currentOperation: TrackerVirtualOperation = openOperation;
      openOperation = { ...currentOperation, end: { time: Number(bar.time), price: bar.close } };
      continue;
    }
    const signal = makeSignal(index);
    if (!signal || !(bar.close > 0)) continue;
    openOperation = createOperation(index, Number(bar.time), bar.close, signal.side, signal.level);
  }
  if (openOperation) operations.push(openOperation);
  return operations;
}

export const MANUAL_TRACKER_TP_STEP_PERCENT = 0.05;
export const MANUAL_ATR_TP_FACTOR_STEP = 0.25;
export const MANUAL_ATR_TP_MAX_FACTOR = 20;

/** Wilder-style ATR, normalized by each candle close and expressed in percent. */
export function calculateAtrPercentSeries(
  bars: Array<{ high: number; low: number; close: number }>,
  period: number,
): Array<number | null> {
  const length = Math.max(1, Math.min(500, Math.round(period)));
  const result: Array<number | null> = Array(bars.length).fill(null);
  let seedTotal = 0;
  let seedCount = 0;
  let atr: number | null = null;
  for (let index = 0; index < bars.length; index += 1) {
    const bar = bars[index];
    if (!(bar.close > 0) || !Number.isFinite(bar.high) || !Number.isFinite(bar.low)) continue;
    const previousClose = index > 0 && bars[index - 1].close > 0 ? bars[index - 1].close : bar.close;
    const trueRange = Math.max(bar.high - bar.low, Math.abs(bar.high - previousClose), Math.abs(bar.low - previousClose));
    if (!Number.isFinite(trueRange)) continue;
    if (atr == null) {
      seedTotal += trueRange;
      seedCount += 1;
      if (seedCount === length) atr = seedTotal / length;
    } else {
      atr = (atr * (length - 1) + trueRange) / length;
    }
    if (atr != null) result[index] = atr / bar.close * 100;
  }
  return result;
}

export async function calculateManualAtrTpFactorCurve(
  bars: Array<{ time: number; open: number; high: number; low: number; close: number }>,
  trackerPeriod: number,
  atrPeriod: number,
  stopPercent: number,
  leverage: number,
  secondaryReturnEvents?: Array<SecondaryReturnEvent | null>,
  isCancelled: () => boolean = () => false,
  deferWinningCloseToFiveMinuteBoundary = false,
): Promise<ManualAtrTpFactorPoint[]> {
  const atrPercent = calculateAtrPercentSeries(bars, atrPeriod);
  const levels = calculateTrackerLevels(bars, trackerPeriod);
  const signals = bars.map((bar, index) => calculateTrackerSignal(bar.close, levels[index] ?? null));
  const firstUsableIndex = Math.max(1, Math.round(trackerPeriod), Math.max(1, Math.round(atrPeriod)) - 1);
  const points: ManualAtrTpFactorPoint[] = [];
  const candidateCount = Math.round(MANUAL_ATR_TP_MAX_FACTOR / MANUAL_ATR_TP_FACTOR_STEP);
  for (let step = 1; step <= candidateCount; step += 1) {
    if (isCancelled()) return points;
    const factor = Number((step * MANUAL_ATR_TP_FACTOR_STEP).toFixed(2));
    // ATR is known at the signal candle close. Its TP is frozen at entry for
    // that operation, so later volatility cannot move the goalposts.
    const targetPercentByIndex = atrPercent.map(value => value == null ? Number.NaN : value * factor);
    const rawOperations = runTrackerVisualSimulation(
      bars, trackerPeriod, stopPercent, .05, MANUAL_TRACKER_INITIAL_BALANCE_USDT, 100, leverage,
      true, null, levels, true, firstUsableIndex, undefined, signals, secondaryReturnEvents, targetPercentByIndex, deferWinningCloseToFiveMinuteBoundary,
    ).filter(operation => operation.closed);
    const lossLimit = findBestTrackerLossLimit(rawOperations, stopPercent).limit;
    const operations = runTrackerVisualSimulation(
      bars, trackerPeriod, stopPercent, .05, MANUAL_TRACKER_INITIAL_BALANCE_USDT, 100, leverage,
      true, null, levels, true, firstUsableIndex, lossLimit, signals, secondaryReturnEvents, targetPercentByIndex, deferWinningCloseToFiveMinuteBoundary,
    ).filter(operation => operation.closed);
    const equity = operations[operations.length - 1]?.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT;
    const maxBalance = Math.max(MANUAL_TRACKER_INITIAL_BALANCE_USDT, ...operations.map(operation => operation.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT));
    const minBalance = Math.min(MANUAL_TRACKER_INITIAL_BALANCE_USDT, ...operations.map(operation => operation.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT));
    const intendedTargets = operations.map(operation => Math.abs((operation.target.price - operation.start.price) / operation.start.price * 100));
    points.push({
      factor, equity, maxBalance, minBalance, pnl: equity - MANUAL_TRACKER_INITIAL_BALANCE_USDT,
      operations: operations.length,
      wins: operations.filter(operation => operation.status === 'CLOSED - WIN').length,
      losses: operations.filter(operation => operation.status === 'CLOSED - FAILED').length,
      averageTargetPercent: intendedTargets.length ? intendedTargets.reduce((sum, value) => sum + value, 0) / intendedTargets.length : 0,
    });
    if (step % 8 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  return points;
}

export async function calculateManualTrackerTpEquityCurve(
  bars: Array<{ time: number; open: number; high: number; low: number; close: number }>,
  trackerPeriod: number,
  stopPercent: number,
  leverage: number,
  isCancelled: () => boolean = () => false,
  deferWinningCloseToFiveMinuteBoundary = false,
): Promise<ManualTpEquityPoint[]> {
  const levels = calculateTrackerLevels(bars, trackerPeriod);
  const signals = bars.map((bar, index) => calculateTrackerSignal(bar.close, levels[index] ?? null));
  const points: ManualTpEquityPoint[] = [];
  const candidateCount = Math.round(20 / MANUAL_TRACKER_TP_STEP_PERCENT);
  for (let step = 1; step <= candidateCount; step += 1) {
    if (isCancelled()) return points;
    const targetPercent = Number((step * MANUAL_TRACKER_TP_STEP_PERCENT).toFixed(2));
    const rawOperations = runTrackerVisualSimulation(
      bars,
      trackerPeriod,
      stopPercent,
      targetPercent,
      MANUAL_TRACKER_INITIAL_BALANCE_USDT,
      100,
      leverage,
      true,
      null,
      levels,
      true,
      undefined,
      undefined,
      signals,
      undefined,
      undefined,
      deferWinningCloseToFiveMinuteBoundary,
    ).filter(operation => operation.closed);
    const limit = findBestTrackerLossLimit(rawOperations, stopPercent).limit;
    const operations = runTrackerVisualSimulation(
      bars, trackerPeriod, stopPercent, targetPercent, MANUAL_TRACKER_INITIAL_BALANCE_USDT, 100, leverage,
      true, null, levels, true, Math.max(1, Math.round(trackerPeriod)), limit,
      signals, undefined, undefined, deferWinningCloseToFiveMinuteBoundary,
    ).filter(operation => operation.closed);
    const pnl = operations.reduce((total, operation) => total + operation.pnl, 0);
    const maxBalance = Math.max(
      MANUAL_TRACKER_INITIAL_BALANCE_USDT,
      ...operations.map(operation => operation.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT),
    );
    const minBalance = Math.min(
      MANUAL_TRACKER_INITIAL_BALANCE_USDT,
      ...operations.map(operation => operation.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT),
    );
    points.push({
      targetPercent,
      equity: operations[operations.length - 1]?.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT,
      maxBalance,
      minBalance,
      pnl,
      operations: operations.length,
      wins: operations.filter(operation => operation.status === 'CLOSED - WIN').length,
      losses: operations.filter(operation => operation.status === 'CLOSED - FAILED').length,
    });
    if (step % 10 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  return points;
}

/** Compare Tracker lookback periods with one fixed, near-zero TP. N=0 is the
 * no-trade baseline; N=1..100 use the normal Tracker rules and independently
 * recalibrate the existing limited-loss threshold for that N. */
export async function calculateManualTrackerNBalanceCurve(
  bars: Array<{ time: number; open: number; high: number; low: number; close: number }>,
  stopPercent: number,
  leverage: number,
  isCancelled: () => boolean = () => false,
  deferWinningCloseToFiveMinuteBoundary = false,
): Promise<ManualNBalancePoint[]> {
  const points: ManualNBalancePoint[] = [{
    period: 0,
    maxBalance: MANUAL_TRACKER_INITIAL_BALANCE_USDT,
    finalBalance: MANUAL_TRACKER_INITIAL_BALANCE_USDT,
    operations: 0,
    wins: 0,
    losses: 0,
  }];

  for (let period = 1; period <= 100; period += 1) {
    if (isCancelled()) return points;
    const levels = calculateTrackerLevels(bars, period);
    const signals = bars.map((bar, index) => calculateTrackerSignal(bar.close, levels[index] ?? null));
    const rawOperations = runTrackerVisualSimulation(
      bars, period, stopPercent, MANUAL_N_BALANCE_CURVE_FIXED_TP_PERCENT,
      MANUAL_TRACKER_INITIAL_BALANCE_USDT, 100, leverage, true, null, levels, true,
      undefined, undefined, signals, undefined, undefined, deferWinningCloseToFiveMinuteBoundary,
    ).filter(operation => operation.closed);
    const lossLimit = findBestTrackerLossLimit(rawOperations, stopPercent).limit;
    const operations = runTrackerVisualSimulation(
      bars, period, stopPercent, MANUAL_N_BALANCE_CURVE_FIXED_TP_PERCENT,
      MANUAL_TRACKER_INITIAL_BALANCE_USDT, 100, leverage, true, null, levels, true,
      Math.max(1, period), lossLimit, signals, undefined, undefined, deferWinningCloseToFiveMinuteBoundary,
    ).filter(operation => operation.closed);
    points.push({
      period,
      maxBalance: Math.max(MANUAL_TRACKER_INITIAL_BALANCE_USDT, ...operations.map(operation => operation.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT)),
      finalBalance: operations[operations.length - 1]?.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT,
      operations: operations.length,
      wins: operations.filter(operation => operation.status === 'CLOSED - WIN').length,
      losses: operations.filter(operation => operation.status === 'CLOSED - FAILED').length,
    });
    if (period % 5 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  return points;
}

export async function optimizeManualTrackerTarget(
  bars: Array<{ time: number; open: number; high: number; low: number; close: number }>,
  trackerPeriod: number,
  stopPercent: number,
  leverage: number,
  isCancelled: () => boolean = () => false,
  deferWinningCloseToFiveMinuteBoundary = false,
): Promise<{ targetPercent: number | null; pnl: number | null; curve: ManualTpEquityPoint[] }> {
  const points = await calculateManualTrackerTpEquityCurve(bars, trackerPeriod, stopPercent, leverage, isCancelled, deferWinningCloseToFiveMinuteBoundary);
  let best: ManualTpEquityPoint | null = null;
  for (const point of points) {
    if (!point.operations) continue;
    if (!best || point.maxBalance > best.maxBalance || (point.maxBalance === best.maxBalance && point.equity > best.equity)) best = point;
  }
  if (!best || isCancelled()) return { targetPercent: null, pnl: null, curve: points };
  return { targetPercent: best.targetPercent, pnl: best.pnl, curve: points };
}

export async function analyzeManualTrackerForwardAtCut(
  bars: Array<{ time: number; open: number; high: number; low: number; close: number }>,
  startIndex: number,
  cutIndex: number,
  forwardStartIndex: number,
  forwardEndIndex: number,
  trackerPeriod: number,
  stopPercent: number,
  leverage: number,
  isCancelled: () => boolean,
  frozenFit?: { targetPercent: number; pnl: number; curve?: ManualTpEquityPoint[] },
  deferWinningCloseToFiveMinuteBoundary = false,
): Promise<ManualTrackerCutResult> {
  const cutTime = Number(bars[cutIndex]?.time ?? 0);
  const empty: ManualTrackerCutResult = {
    cutTime,
    targetPercent: null,
    lossLimitPercent: null,
    calibrationPnl: null,
    calibrationFinalBalance: null,
    calibrationOperations: 0,
    calibrationWins: 0,
    calibrationLosses: 0,
    calibrationOperationDetails: [],
    calibrationTpEquityCurve: [],
    calibrationCurveSignature: '',
    forwardPnl: null,
    forwardFinalBalance: null,
    forwardOperations: 0,
    forwardWins: 0,
    forwardLosses: 0,
    forwardOperationDetails: [],
    forwardWinRate: 0,
    forwardMaxDrawdownPercent: null,
    status: 'NOT_ENOUGH_HISTORY',
  };
  if (startIndex < 0 || cutIndex <= startIndex || cutIndex >= bars.length || cutIndex - startIndex + 1 <= trackerPeriod || forwardStartIndex < cutIndex || forwardEndIndex < forwardStartIndex || forwardEndIndex >= bars.length) return empty;

  const calibrationBars = bars.slice(startIndex, cutIndex + 1);
  const optimized = frozenFit ?? await optimizeManualTrackerTarget(calibrationBars, trackerPeriod, stopPercent, leverage, isCancelled, deferWinningCloseToFiveMinuteBoundary);
  const curve = optimized.curve ?? await calculateManualTrackerTpEquityCurve(calibrationBars, trackerPeriod, stopPercent, leverage, isCancelled, deferWinningCloseToFiveMinuteBoundary);
  const curveSignature = manualCombinedCacheSignature(calibrationBars, {
    startIndex: 0,
    cutIndex: calibrationBars.length - 1,
    forwardStartIndex: calibrationBars.length,
    forwardEndIndex: calibrationBars.length,
    period: trackerPeriod,
    stop: stopPercent,
    leverage,
    deferWinningCloseToFiveMinuteBoundary,
  });
  if (isCancelled()) return empty;
  if (optimized.targetPercent == null || optimized.pnl == null) return { ...empty, calibrationTpEquityCurve: curve, calibrationCurveSignature: curveSignature, status: 'NO_CALIBRATION_OPERATIONS' };
  const calibrationLevels = calculateTrackerLevels(calibrationBars, trackerPeriod);
  const calibrationSignals = calibrationBars.map((bar, index) => calculateTrackerSignal(bar.close, calibrationLevels[index] ?? null));
  const rawCalibrationOperations = runTrackerVisualSimulation(
    calibrationBars,
    trackerPeriod,
    stopPercent,
    optimized.targetPercent,
    MANUAL_TRACKER_INITIAL_BALANCE_USDT,
    100,
    leverage,
    true,
    null,
    calibrationLevels,
    true,
    undefined,
    undefined,
    calibrationSignals,
    undefined,
    undefined,
    deferWinningCloseToFiveMinuteBoundary,
  ).filter(operation => operation.closed);
  if (!rawCalibrationOperations.length) return { ...empty, calibrationTpEquityCurve: curve, calibrationCurveSignature: curveSignature, status: 'NO_CALIBRATION_OPERATIONS' };
  const lossLimitPercent = findBestTrackerLossLimit(rawCalibrationOperations, stopPercent).limit;
  const calibrationOperations = runTrackerVisualSimulation(
    calibrationBars, trackerPeriod, stopPercent, optimized.targetPercent, MANUAL_TRACKER_INITIAL_BALANCE_USDT,
    100, leverage, true, null, calibrationLevels, true, Math.max(1, Math.round(trackerPeriod)), lossLimitPercent, calibrationSignals,
    undefined, undefined, deferWinningCloseToFiveMinuteBoundary,
  ).filter(operation => operation.closed);
  const calibrationFinalBalance = calibrationOperations[calibrationOperations.length - 1]?.balanceAfter
    ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT + calibrationOperations.reduce((total, operation) => total + operation.pnl, 0);

  const levels = calculateTrackerLevels(bars, trackerPeriod);
  const signals = bars.map((bar, index) => calculateTrackerSignal(bar.close, levels[index] ?? null));
  const forwardBars = bars.slice(0, forwardEndIndex + 1);
  const forwardOperations = runTrackerVisualSimulation(
    forwardBars,
    trackerPeriod,
    stopPercent,
    optimized.targetPercent,
    MANUAL_TRACKER_INITIAL_BALANCE_USDT,
    100,
    leverage,
    true,
    null,
    levels,
    true,
    forwardStartIndex + 1,
    lossLimitPercent,
    signals,
    undefined,
    undefined,
    deferWinningCloseToFiveMinuteBoundary,
  ).filter(operation => operation.closed);
  const forwardWins = forwardOperations.filter(operation => operation.status === 'CLOSED - WIN').length;
  const forwardLosses = forwardOperations.filter(operation => operation.status === 'CLOSED - FAILED').length;
  let peakBalance = MANUAL_TRACKER_INITIAL_BALANCE_USDT;
  let maxDrawdown = 0;
  for (const operation of forwardOperations) {
    const balance = operation.balanceAfter ?? peakBalance + operation.pnl;
    peakBalance = Math.max(peakBalance, balance);
    maxDrawdown = Math.max(maxDrawdown, peakBalance > 0 ? (peakBalance - balance) / peakBalance * 100 : 0);
  }
  return {
    cutTime,
    targetPercent: optimized.targetPercent,
    lossLimitPercent,
    calibrationPnl: calibrationOperations.reduce((total, operation) => total + operation.pnl, 0),
    calibrationFinalBalance,
    calibrationOperations: calibrationOperations.length,
    calibrationWins: calibrationOperations.filter(operation => operation.status === 'CLOSED - WIN').length,
    calibrationLosses: calibrationOperations.filter(operation => operation.status === 'CLOSED - FAILED').length,
    calibrationOperationDetails: calibrationOperations,
    calibrationTpEquityCurve: curve,
    calibrationCurveSignature: curveSignature,
    forwardPnl: forwardOperations.reduce((total, operation) => total + operation.pnl, 0),
    forwardFinalBalance: forwardOperations[forwardOperations.length - 1]?.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT,
    forwardOperations: forwardOperations.length,
    forwardWins,
    forwardLosses,
    forwardOperationDetails: forwardOperations,
    forwardWinRate: forwardOperations.length ? forwardWins / forwardOperations.length * 100 : 0,
    forwardMaxDrawdownPercent: maxDrawdown,
    status: forwardOperations.length ? 'READY' : 'NO_FORWARD_OPERATIONS',
  };
}

