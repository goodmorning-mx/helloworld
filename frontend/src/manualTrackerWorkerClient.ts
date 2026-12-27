import type { MarketBar } from './marketData';
import type { ManualAtrTpFactorPoint, ManualNBalancePoint, ManualTpEquityPoint, ManualTrackerCutResult, TrackerVirtualOperation } from './manualTrackerEngine';

type AnalyzeRequest = {
  type: 'analyze';
  id: number;
  bars: MarketBar[];
  startIndex: number;
  cutIndex: number;
  forwardStartIndex: number;
  forwardEndIndex: number;
  trackerPeriod: number;
  stopPercent: number;
  leverage: number;
  deferWinningCloseToFiveMinuteBoundary?: boolean;
  frozenFit?: { targetPercent: number; pnl: number; curve?: ManualTpEquityPoint[] };
};

type SimulateRequest = {
  type: 'simulate';
  id: number;
  bars: MarketBar[];
  trackerPeriod: number;
  stopPercent: number;
  targetPercent: number;
  leverage: number;
  secondaryReturnsEnabled?: boolean;
  secondaryTrackerPeriod?: number;
  sslPeriod?: number;
  deferWinningCloseToFiveMinuteBoundary?: boolean;
};

type AtrTpFactorCurveRequest = {
  type: 'atr-tp-factor-curve';
  id: number;
  bars: MarketBar[];
  trackerPeriod: number;
  atrPeriod: number;
  stopPercent: number;
  leverage: number;
  secondaryReturnsEnabled?: boolean;
  secondaryTrackerPeriod?: number;
  sslPeriod?: number;
  deferWinningCloseToFiveMinuteBoundary?: boolean;
};

type NBalanceCurveRequest = {
  type: 'n-balance-curve';
  id: number;
  bars: MarketBar[];
  stopPercent: number;
  leverage: number;
  deferWinningCloseToFiveMinuteBoundary?: boolean;
};

export type ManualTrackerWorkerRequest = AnalyzeRequest | SimulateRequest | AtrTpFactorCurveRequest | NBalanceCurveRequest;
export type ManualTrackerWorkerResponse =
  | { id: number; ok: true; result: ManualTrackerCutResult }
  | { id: number; ok: true; result: { operations: TrackerVirtualOperation[]; lossLimitPercent: number; elapsedMs: number } }
  | { id: number; ok: true; result: { points: ManualAtrTpFactorPoint[]; elapsedMs: number } }
  | { id: number; ok: true; result: { points: ManualNBalancePoint[]; elapsedMs: number } }
  | { id: number; ok: false; error: string };

type PendingRequest = {
  worker: Worker;
  resolve: (response: ManualTrackerWorkerResponse) => void;
  reject: (error: Error) => void;
};

const WORKER_POOL_SIZE = 3;
const workers: Array<Worker | null> = Array.from({ length: WORKER_POOL_SIZE }, () => null);
let nextRequestId = 0;
let nextWorkerIndex = 0;
const pending = new Map<number, PendingRequest>();

function getWorker(): Worker {
  const index = nextWorkerIndex;
  nextWorkerIndex = (nextWorkerIndex + 1) % WORKER_POOL_SIZE;
  const existing = workers[index];
  if (existing) return existing;
  const instance = new Worker(new URL('./manualTracker.worker.ts', import.meta.url), { type: 'module' });
  instance.onmessage = (event: MessageEvent<ManualTrackerWorkerResponse>) => {
    const request = pending.get(event.data.id);
    if (!request) return;
    pending.delete(event.data.id);
    request.resolve(event.data);
  };
  instance.onerror = event => {
    const error = new Error(event.message || 'Falló el worker de Tracker Manual.');
    for (const [id, request] of pending) {
      if (request.worker !== instance) continue;
      pending.delete(id);
      request.reject(error);
    }
    instance.terminate();
    if (workers[index] === instance) workers[index] = null;
  };
  workers[index] = instance;
  return instance;
}

function send<T, R extends ManualTrackerWorkerRequest>(request: Omit<R, 'id'>): Promise<T> {
  const id = ++nextRequestId;
  const instance = getWorker();
  return new Promise<T>((resolve, reject) => {
    pending.set(id, {
      worker: instance,
      resolve: response => {
        if (!response.ok) reject(new Error(response.error));
        else resolve(response.result as T);
      },
      reject,
    });
    instance.postMessage({ ...request, id } as R);
  });
}

export function analyzeManualTrackerInWorker(request: Omit<AnalyzeRequest, 'id' | 'type'>): Promise<ManualTrackerCutResult> {
  return send<ManualTrackerCutResult, AnalyzeRequest>({ type: 'analyze', ...request });
}

export function simulateManualTrackerInWorker(request: Omit<SimulateRequest, 'id' | 'type'>): Promise<{ operations: TrackerVirtualOperation[]; lossLimitPercent: number; elapsedMs: number }> {
  return send<{ operations: TrackerVirtualOperation[]; lossLimitPercent: number; elapsedMs: number }, SimulateRequest>({ type: 'simulate', ...request });
}

export function calculateManualAtrTpFactorCurveInWorker(request: Omit<AtrTpFactorCurveRequest, 'id' | 'type'>): Promise<{ points: ManualAtrTpFactorPoint[]; elapsedMs: number }> {
  return send<{ points: ManualAtrTpFactorPoint[]; elapsedMs: number }, AtrTpFactorCurveRequest>({ type: 'atr-tp-factor-curve', ...request });
}

export function calculateManualTrackerNBalanceCurveInWorker(request: Omit<NBalanceCurveRequest, 'id' | 'type'>): Promise<{ points: ManualNBalancePoint[]; elapsedMs: number }> {
  return send<{ points: ManualNBalancePoint[]; elapsedMs: number }, NBalanceCurveRequest>({ type: 'n-balance-curve', ...request });
}
