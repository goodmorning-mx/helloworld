import {
  analyzeManualTrackerForwardAtCut,
  calculateManualAtrTpFactorCurve,
  calculateManualTrackerNBalanceCurve,
  calculateSecondaryReturnEvents,
  findBestTrackerLossLimit,
  MANUAL_TRACKER_INITIAL_BALANCE_USDT,
  runTrackerVisualSimulation,
} from './manualTrackerEngine';
import { calculateTrackerLevels, calculateTrackerSignal } from './indicators';
import type { ManualTrackerWorkerRequest, ManualTrackerWorkerResponse } from './manualTrackerWorkerClient';

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<ManualTrackerWorkerRequest>) => void) | null;
  postMessage: (message: ManualTrackerWorkerResponse) => void;
};

scope.onmessage = async (event: MessageEvent<ManualTrackerWorkerRequest>) => {
  const request = event.data;
  try {
    if (request.type === 'analyze') {
      const result = await analyzeManualTrackerForwardAtCut(
        request.bars,
        request.startIndex,
        request.cutIndex,
        request.forwardStartIndex,
        request.forwardEndIndex,
        request.trackerPeriod,
        request.stopPercent,
        request.leverage,
        () => false,
        request.frozenFit,
        request.deferWinningCloseToFiveMinuteBoundary,
      );
      scope.postMessage({ id: request.id, ok: true, result } satisfies ManualTrackerWorkerResponse);
      return;
    }

    const startedAt = performance.now();
    if (request.type === 'atr-tp-factor-curve') {
      const secondaryReturnEvents = request.secondaryReturnsEnabled
        ? calculateSecondaryReturnEvents(request.bars, request.secondaryTrackerPeriod ?? 5, request.sslPeriod ?? 9)
        : undefined;
      const points = await calculateManualAtrTpFactorCurve(
        request.bars,
        request.trackerPeriod,
        request.atrPeriod,
        request.stopPercent,
        request.leverage,
        secondaryReturnEvents,
        undefined,
        request.deferWinningCloseToFiveMinuteBoundary,
      );
      scope.postMessage({ id: request.id, ok: true, result: { points, elapsedMs: performance.now() - startedAt } } satisfies ManualTrackerWorkerResponse);
      return;
    }

    if (request.type === 'n-balance-curve') {
      const points = await calculateManualTrackerNBalanceCurve(
        request.bars,
        request.stopPercent,
        request.leverage,
        undefined,
        request.deferWinningCloseToFiveMinuteBoundary,
      );
      scope.postMessage({ id: request.id, ok: true, result: { points, elapsedMs: performance.now() - startedAt } } satisfies ManualTrackerWorkerResponse);
      return;
    }

    const levels = calculateTrackerLevels(request.bars, request.trackerPeriod);
    const signals = request.bars.map((bar, index) => calculateTrackerSignal(bar.close, levels[index] ?? null));
    const secondaryReturnEvents = request.secondaryReturnsEnabled
      ? calculateSecondaryReturnEvents(request.bars, request.secondaryTrackerPeriod ?? 5, request.sslPeriod ?? 9)
      : undefined;
    const rawOperations = runTrackerVisualSimulation(
      request.bars,
      request.trackerPeriod,
      request.stopPercent,
      request.targetPercent,
      MANUAL_TRACKER_INITIAL_BALANCE_USDT,
      100,
      request.leverage,
      true,
      null,
      levels,
      true,
      undefined,
      undefined,
      signals,
      secondaryReturnEvents,
      undefined,
      request.deferWinningCloseToFiveMinuteBoundary,
    ).filter(operation => operation.closed);
    const lossLimitPercent = findBestTrackerLossLimit(rawOperations, request.stopPercent).limit;
    const operations = runTrackerVisualSimulation(
      request.bars,
      request.trackerPeriod,
      request.stopPercent,
      request.targetPercent,
      MANUAL_TRACKER_INITIAL_BALANCE_USDT,
      100,
      request.leverage,
      true,
      null,
      levels,
      true,
      Math.max(1, Math.round(request.trackerPeriod)),
      lossLimitPercent,
      signals,
      secondaryReturnEvents,
      undefined,
      request.deferWinningCloseToFiveMinuteBoundary,
    ).filter(operation => operation.closed).map(operation => ({
      ...operation,
      start: { ...operation.start, time: operation.start.time + 60 },
      end: { ...operation.end, time: operation.end.time + 60 },
      stop: { ...operation.stop, time: operation.end.time + 60 },
      target: { ...operation.target, time: operation.end.time + 60 },
    }));
    scope.postMessage({
      id: request.id,
      ok: true,
      result: { operations, lossLimitPercent, elapsedMs: performance.now() - startedAt },
    } satisfies ManualTrackerWorkerResponse);
  } catch (error) {
    scope.postMessage({ id: request.id, ok: false, error: error instanceof Error ? error.message : 'Falló el cálculo Tracker.' } satisfies ManualTrackerWorkerResponse);
  }
};
