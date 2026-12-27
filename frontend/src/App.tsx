import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type PointerEvent, type ReactNode } from 'react';
import { AuthGuard, AuthProvider, createAuthClient, useAuth, type AuthClient } from '@goodmorning/gm-auth';
import { PwaRuntime } from '@goodmorning/gm-pwa';
import { CandlestickSeries, createChart, type IPriceLine, type Logical, type Time, type UTCTimestamp } from 'lightweight-charts';
import LabWindow, { type LabRecommendations } from './LabWindow';
import { cacheAnalysis, cacheBars, preloadRecentBars, readCachedAnalysis, readCachedBars, requestRecentBars, type MarketBar } from './marketData';
import { calculateDailyTimeWindow, calculateHeikinAshi, calculateHeikinAshiBar, calculateRsi, calculateSslChannel, calculateTrackerCloseReason, calculateTrackerLevels, calculateTrackerSignal, calculateWickExtensions, IncrementalIndicatorSeries } from './indicators';
import { tradingCosts, tradingCostRate } from './tradingCosts';
import { MANUAL_SCAN_INITIAL_BACK_HOURS, resolveManualScanWindow, trailingManualScanWindow } from './manualScanWindow';
import { sliceManualBacktestWindow } from './manualBacktestWindow';
import { mergeTickBar, upsertLiveBar } from './liveBars';
import { projectTimestampToLogicalIndex } from './chartTimeProjection';
import { Profiling, type ProfilingSnapshot } from './profiling';
import './styles.css';
import {
  calculateAtrPercentSeries,
  type ManualAtrTpFactorPoint,
  type ManualNBalancePoint,
  MANUAL_ATR_TP_FACTOR_STEP,
  MANUAL_ATR_TP_MAX_FACTOR,
  MANUAL_N_BALANCE_CURVE_FIXED_TP_PERCENT,
  emptyManualScannerCombinedResult,
  findBestTrackerLossLimit,
  MANUAL_TRACKER_TP_STEP_PERCENT,
  calculateSecondaryReturnEvents,
  manualCombinedCacheSignature,
  runTrackerVisualSimulation,
  trackerOperationsFromScanner,
} from './manualTrackerEngine';
import { analyzeManualTrackerInWorker, calculateManualAtrTpFactorCurveInWorker, calculateManualTrackerNBalanceCurveInWorker, simulateManualTrackerInWorker } from './manualTrackerWorkerClient';
import { calculateManualTpPareto, calculateManualTpPeakDurationDistributions, findManualTpAggregateBalancePeak, findManualTpPeakBand, type ManualTpPeakDurationRow } from './manualTpPeakDistribution';
import { MANUAL_TRACKER_INITIAL_BALANCE_USDT } from './manualTrackerEngine';
import { findManualMaximumDrawdown } from './manualDrawdown';
import type {
  ManualScanArtifact,
  ManualScannerCombinedResult,
  ManualScannerDisplayResult,
  ManualTpEquityPoint,
  ManualTrackerCutResult,
  TrackerExtremePoint,
  TrackerScannerOperation,
  TrackerVirtualOperation,
} from './manualTrackerEngine';

const defaultApiUrl = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
  ? 'http://localhost:8000'
  : 'https://api.dev.helloworld.goodmorning.mx';
const configuredApiUrl = import.meta.env.VITE_API_URL ?? defaultApiUrl;
const apiUrl = configuredApiUrl === '/api' && window.location.hostname === 'dev.helloworld.goodmorning.mx'
  ? 'https://api.dev.helloworld.goodmorning.mx'
  : configuredApiUrl;
const marketWsUrl = apiUrl.replace(/^http/, 'ws');
const INDICATOR_DEFAULTS_VERSION = 'manual-only-v1';
const SCANNER_SNAPSHOT_CACHE_KEY = 'helloworld-scanner-snapshot-v1';
type DeploymentVersion = { branch: string; commit: string };

function safeDeploymentVersion(value: unknown): DeploymentVersion | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.branch !== 'string' || typeof record.commit !== 'string') return null;
  if (!/^[A-Za-z0-9._/-]{1,80}$/.test(record.branch) || !/^[A-Za-z0-9._-]{1,80}$/.test(record.commit)) return null;
  return { branch: record.branch, commit: record.commit };
}

function applyDefaultIndicatorPreset() {
  if (localStorage.getItem('helloworld-indicator-defaults-version') === INDICATOR_DEFAULTS_VERSION) return;
  const defaults: Array<[string, string]> = [
    ['helloworld-indicator-sessions', 'false'],
    ['helloworld-indicator-seven-am', 'false'],
    ['helloworld-indicator-rsi', 'false'],
    ['helloworld-indicator-ssl', 'false'],
    ['helloworld-indicator-tracker', 'false'],
    ['helloworld-indicator-manual-tracker', 'true'],
    ['helloworld-indicator-wick-extensions', 'false'],
    ['helloworld-indicator-mae-mfe-study', 'false'],
    ['helloworld-indicator-balances', 'false'],
    ['helloworld-indicator-binance-account', 'false'],
    ['helloworld-indicator-ctrader-account', 'false'],
  ];
  defaults.forEach(([key, value]) => localStorage.setItem(key, value));
  localStorage.setItem('helloworld-indicator-defaults-version', INDICATOR_DEFAULTS_VERSION);
}

function formatApiErrorDetail(detail: unknown): string | null {
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail)) {
    const messages = detail.map(item => {
      if (typeof item === 'string') return item;
      if (!item || typeof item !== 'object') return null;
      const record = item as { loc?: unknown; msg?: unknown; message?: unknown; error?: unknown };
      const message = typeof record.msg === 'string' ? record.msg
        : typeof record.message === 'string' ? record.message
          : typeof record.error === 'string' ? record.error : null;
      if (!message) return null;
      const location = Array.isArray(record.loc)
        ? record.loc.filter(part => typeof part === 'string' || typeof part === 'number').join(' → ')
        : '';
      return location ? `${location}: ${message}` : message;
    }).filter((message): message is string => Boolean(message));
    return messages.length ? messages.join('; ') : null;
  }
  if (detail && typeof detail === 'object') {
    const record = detail as { msg?: unknown; message?: unknown; error?: unknown };
    for (const value of [record.msg, record.message, record.error]) {
      if (typeof value === 'string') return value;
    }
    try { return JSON.stringify(detail); } catch { return null; }
  }
  return null;
}

type ProductionWorkerView = {
  symbol: string;
  mode?: string;
  running?: boolean;
  status?: string;
  bars?: number;
  last_bar_time?: number | null;
  latest_price?: number | null;
  latest_price_time?: number | null;
  latest_price_source?: string | null;
  latest_price_age_ms?: number | null;
  queue_depth?: number;
  events_received?: number;
  events_processed?: number;
  duplicate_events?: number;
  queue_overflows?: number;
  last_event_latency_ms?: number | null;
  p50_event_latency_ms?: number | null;
  p95_event_latency_ms?: number | null;
  max_event_latency_ms?: number | null;
  last_error?: string | null;
  adaptive_parameters?: { status?: string; source?: string; tracker_period?: number; target_percent?: number; stop_percent?: number; minroe_limit_percent?: number; risk_percent?: number; risk_usdt?: number; leverage?: number; initial_balance?: number; bars?: number; window_hours?: number; sample_operations?: number; last_bar_time?: number | null; parameter_version?: number };
  parameter_version?: number;
  operation?: WorkerOperationView | null;
  tracker_operation?: WorkerOperationView | null;
};

type WorkerLogEntry = {
  id: string; time: string; level: string; event: string; symbol?: string; message: string;
  metrics?: Partial<Pick<ProductionWorkerView, 'bars' | 'last_bar_time' | 'latest_price' | 'latest_price_time' | 'latest_price_source' | 'latest_price_age_ms' | 'queue_depth' | 'events_received' | 'events_processed' | 'duplicate_events' | 'queue_overflows' | 'last_event_latency_ms' | 'p50_event_latency_ms' | 'p95_event_latency_ms' | 'max_event_latency_ms'>>;
};

type WorkerOperationView = {
  id?: string; symbol?: string; side?: string; level?: string;
  entry_time?: number; entry_price?: number; current_time?: number; current_price?: number;
  stop_time?: number; stop_price?: number; target_time?: number; target_price?: number;
  stop_percent?: number; target_percent?: number; notional?: number; margin?: number; pnl?: number;
  unrealized_pnl?: number; status?: string; close_reason?: 'TP' | 'SL' | 'MANUAL' | null;
  parameter_version?: number; source?: string; chart?: string;
};

async function fetchJson<T>(input: RequestInfo | URL, init?: RequestInit, retries = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetch(input, init);
      const text = await response.text();
      let payload: unknown;
      try { payload = text ? JSON.parse(text) : null; } catch { throw new Error(`Respuesta inválida del servidor (${response.status}).`); }
      if (!response.ok) {
        const detail = formatApiErrorDetail((payload as { detail?: unknown } | null)?.detail);
        throw new Error(detail ?? `El servidor respondió ${response.status}.`);
      }
      return payload as T;
    } catch (error) {
      lastError = error;
      if (attempt < retries) await new Promise(resolve => window.setTimeout(resolve, 500 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('No se pudo cargar la información.');
}

async function fetchWithTransientRetry(input: RequestInfo | URL, init: RequestInit, retries = 2): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetch(input, init);
      if (response.status < 500 || attempt === retries) return response;
      lastError = new Error(`El servidor respondió ${response.status}.`);
    } catch (error) {
      lastError = error;
      if (attempt === retries) throw error;
    }
    await new Promise(resolve => window.setTimeout(resolve, 300 * (attempt + 1)));
  }
  throw lastError instanceof Error ? lastError : new Error('No se pudo completar la solicitud.');
}

// Keep the interactive charts responsive. The Lab keeps its own historical
// dataset; these limits only control what is rendered in the live canvases.
// Keep the complete loaded 1m history in the series. Trimming it back to 240
// bars after loading older data invalidates the logical range and resets zoom.
const MAX_ENTRY_RENDER_BARS = 10080;
const MAX_CONTEXT_RENDER_BARS = 1000;
const INITIAL_ENTRY_BARS = 240;
const WALK_FORWARD_SNAPSHOT_HOURS = 8;
const WALK_FORWARD_EVALUATION_HOURS = 8;
const WALK_FORWARD_TOTAL_HOURS = WALK_FORWARD_SNAPSHOT_HOURS + WALK_FORWARD_EVALUATION_HOURS;
const WALK_FORWARD_ENTRY_BARS = WALK_FORWARD_TOTAL_HOURS * 60;
const WALK_FORWARD_FETCH_BARS = 1000;
function walkForwardBarsForInterval(interval: string) {
  const match = /^(\d+)([smhd])$/.exec(interval);
  const size = Number(match?.[1] ?? 1);
  const unit = match?.[2] ?? 'm';
  const secondsPerUnit = unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86400;
  return Math.min(WALK_FORWARD_FETCH_BARS, Math.ceil(WALK_FORWARD_TOTAL_HOURS * 3600 / Math.max(60, size * secondsPerUnit)));
}
function walkForwardBoundaryTime(bars: Array<{ time: number }>) {
  if (!bars.length) return null;
  const lastClosedBar = bars.length > 1 ? bars[bars.length - 2] : bars[bars.length - 1];
  // T is the close of the most recent completed 1m candle minus the
  // evaluation horizon. Candles to the right of T are the forward segment.
  return Number(lastClosedBar.time) + 60 - WALK_FORWARD_EVALUATION_HOURS * 3600;
}

async function fetchRecentApiBars(apiUrl: string, symbol: string, interval: string, limit: number, accessToken: string | null, cachedBars: MarketBar[] = []): Promise<MarketBar[]> {
  const intervalMatch = /^(\d+)([mhd])$/.exec(interval);
  const intervalSeconds = Number(intervalMatch?.[1] ?? 1) * (intervalMatch?.[2] === 'h' ? 3600 : intervalMatch?.[2] === 'd' ? 86400 : 60);
  const latestCachedTime = cachedBars[cachedBars.length - 1]?.time;
  let startTime = Number.isFinite(latestCachedTime) ? (Number(latestCachedTime) + intervalSeconds) * 1000 : null;
  const rows: MarketBar[] = [];
  const fetchPage = async (pageLimit: number, cursor: number | null) => {
    const query = new URLSearchParams({ interval, limit: String(pageLimit) });
    if (cursor !== null) query.set('start_time', String(cursor));
    const response = await fetch(`${apiUrl}/market/binance/candles/${encodeURIComponent(symbol)}?${query}`, { headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {}, credentials: 'include' });
    if (!response.ok) throw new Error(`No se pudieron cargar las velas (${response.status}).`);
    const payload = await response.json() as { bars?: Array<{ time: number; open: number; high: number; low: number; close: number }> };
    return (Array.isArray(payload.bars) ? payload.bars : []).map(row => ({ time: Number(row.time), open: Number(row.open), high: Number(row.high), low: Number(row.low), close: Number(row.close) })).filter(row => Number.isFinite(row.time) && Number.isFinite(row.open) && Number.isFinite(row.high) && Number.isFinite(row.low) && Number.isFinite(row.close));
  };
  if (startTime === null) return fetchPage(limit, null);
  const now = Date.now();
  while (startTime <= now) {
    const page = await fetchPage(1000, startTime);
    if (!page.length) break;
    rows.push(...page);
    const nextStartTime = (page[page.length - 1].time + intervalSeconds) * 1000;
    if (nextStartTime <= startTime) break;
    startTime = nextStartTime;
    if (page.length < 1000) break;
  }
  return rows;
}

const MANUAL_FORWARD_SNAPSHOT_BARS = 8 * 60;
const MANUAL_FORWARD_TOTAL_BARS = MANUAL_FORWARD_SNAPSHOT_BARS * 2;

function manualForwardMinimumSegmentBars(trackerPeriod: number) {
  // A segment must contain the configured Tracker lookback and at least one
  // evaluated candle. With 1m source candles this keeps the marker granular to
  // one minute, including periods shorter than an hour.
  return Math.max(1, trackerPeriod);
}

function formatManualStudyDuration(hours: number) {
  const minutes = Math.max(0, Math.round(hours * 60));
  return minutes < 60 ? `${minutes}m` : `${(minutes / 60).toFixed(1)}h`;
}

function hasMaxBalanceTpCurve(value: unknown): value is ManualTpEquityPoint[] {
  return Array.isArray(value) && value.length > 0 && value.every(point =>
    point != null
    && Number.isFinite(Number(point.targetPercent))
    && Number.isFinite(Number(point.equity))
    && Number.isFinite(Number(point.maxBalance))
    && Number.isFinite(Number(point.minBalance))
    && Number.isFinite(Number(point.operations)),
  );
}

const ManualBalanceEquityChart = memo(function ManualBalanceEquityChart({ operations }: { operations: TrackerVirtualOperation[] }) {
  const [hovered, setHovered] = useState<{ index: number; balance: number; operation: TrackerVirtualOperation | null; left: number; top: number } | null>(null);
  const width = 980;
  const height = 220;
  const padding = { top: 16, right: 24, bottom: 32, left: 66 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const values = [MANUAL_TRACKER_INITIAL_BALANCE_USDT, ...operations.map(operation => operation.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT)];
  let minBalance = Math.min(...values);
  let maxBalance = Math.max(...values);
  if (maxBalance - minBalance < .01) {
    minBalance -= 1;
    maxBalance += 1;
  } else {
    const pad = (maxBalance - minBalance) * .08;
    minBalance -= pad;
    maxBalance += pad;
  }
  minBalance = Math.max(0, minBalance);
  const xForIndex = (index: number) => padding.left + (index / Math.max(1, values.length - 1)) * plotWidth;
  const yForBalance = (balance: number) => padding.top + ((maxBalance - balance) / (maxBalance - minBalance)) * plotHeight;
  const linePoints = values.map((balance, index) => `${xForIndex(index).toFixed(2)},${yForBalance(balance).toFixed(2)}`).join(' ');
  const maxDrawdown = findManualMaximumDrawdown(operations);
  const maxDrawdownPoints = maxDrawdown
    ? values.slice(maxDrawdown.startIndex, maxDrawdown.endIndex + 2).map((balance, offset) => {
      const index = maxDrawdown.startIndex + offset;
      return `${xForIndex(index).toFixed(2)},${yForBalance(balance).toFixed(2)}`;
    }).join(' ')
    : '';
  const finalBalance = values[values.length - 1] ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT;
  const balanceClass = finalBalance >= MANUAL_TRACKER_INITIAL_BALANCE_USDT ? 'is-positive' : 'is-negative';
  const handleHover = (event: PointerEvent<SVGSVGElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const pointerX = (event.clientX - bounds.left) * width / bounds.width;
    const pointerY = (event.clientY - bounds.top) * height / bounds.height;
    if (pointerX < padding.left || pointerX > width - padding.right || pointerY < padding.top || pointerY > height - padding.bottom) {
      setHovered(null);
      return;
    }
    let nearestIndex = 0;
    let nearestDistance = Number.POSITIVE_INFINITY;
    values.forEach((balance, index) => {
      const dx = (xForIndex(index) - pointerX) / plotWidth;
      const dy = (yForBalance(balance) - pointerY) / plotHeight;
      const distance = dx * dx + dy * dy;
      if (distance < nearestDistance) {
        nearestIndex = index;
        nearestDistance = distance;
      }
    });
    const left = Math.max(8, Math.min(bounds.width - 224, event.clientX - bounds.left + 14));
    const top = Math.max(8, Math.min(bounds.height - 116, event.clientY - bounds.top - 16));
    setHovered({ index: nearestIndex, balance: values[nearestIndex], operation: nearestIndex ? operations[nearestIndex - 1] ?? null : null, left, top });
  };
  const gridRows = 3;

  return <div className="manual-balance-equity-chart-wrap">
    <svg className="manual-balance-equity-chart" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={`Curva cronológica de balance del Tracker Back con ${operations.length} operaciones cerradas`} onPointerMove={handleHover} onPointerLeave={() => setHovered(null)}>
      {Array.from({ length: gridRows + 1 }, (_, row) => {
        const fraction = row / gridRows;
        const y = padding.top + fraction * plotHeight;
        const value = maxBalance - fraction * (maxBalance - minBalance);
        return <g key={`balance-equity-grid-${row}`}><line x1={padding.left} y1={y} x2={width - padding.right} y2={y} className="manual-balance-equity-gridline" /><text x={padding.left - 8} y={y + 4} textAnchor="end" className="manual-balance-equity-axis-label">{value.toFixed(0)}</text></g>;
      })}
      <line x1={padding.left} y1={yForBalance(MANUAL_TRACKER_INITIAL_BALANCE_USDT)} x2={width - padding.right} y2={yForBalance(MANUAL_TRACKER_INITIAL_BALANCE_USDT)} className="manual-balance-equity-initial-guide" />
      <polyline points={linePoints} className={`manual-balance-equity-line ${balanceClass}`} />
      {maxDrawdown && <polyline points={maxDrawdownPoints} className="manual-balance-equity-max-drawdown" aria-label={`Max drawdown −${maxDrawdown.amount.toFixed(4)} USDT`} />}
      {values.map((balance, index) => <circle key={`balance-equity-point-${index}`} cx={xForIndex(index)} cy={yForBalance(balance)} r={index === 0 ? 3.5 : 2} className={`manual-balance-equity-point ${index ? operations[index - 1]?.status === 'CLOSED - WIN' ? 'is-win' : 'is-loss' : 'is-initial'}`} />)}
      {maxDrawdown && <g className="manual-balance-equity-max-drawdown-markers" pointerEvents="none">
        <circle cx={xForIndex(maxDrawdown.startIndex)} cy={yForBalance(values[maxDrawdown.startIndex])} r="5" />
        <circle cx={xForIndex(maxDrawdown.endIndex + 1)} cy={yForBalance(values[maxDrawdown.endIndex + 1])} r="5" />
      </g>}
      {hovered && <><line x1={xForIndex(hovered.index)} y1={padding.top} x2={xForIndex(hovered.index)} y2={height - padding.bottom} className="manual-balance-equity-hover-guide" /><circle cx={xForIndex(hovered.index)} cy={yForBalance(hovered.balance)} r="5" className="manual-balance-equity-hover-point" /></>}
      <text x={padding.left} y={height - 8} textAnchor="start" className="manual-balance-equity-axis-label">INICIO · 100</text>
      <text x={width - padding.right} y={height - 8} textAnchor="end" className="manual-balance-equity-axis-label">{operations.length} OPS</text>
      <text x="12" y={padding.top + plotHeight / 2} textAnchor="middle" transform={`rotate(-90 12 ${padding.top + plotHeight / 2})`} className="manual-balance-equity-axis-title">BALANCE · USDT</text>
    </svg>
    {hovered && <div className="manual-balance-equity-tooltip" style={{ left: hovered.left, top: hovered.top }} role="status">
      <strong>{hovered.operation ? `OPERACIÓN ${hovered.index} · ${hovered.operation.side.toUpperCase()}` : 'BALANCE INICIAL'}</strong>
      {hovered.operation && <span>Cierre <b>{new Date(hovered.operation.end.time * 1000).toLocaleString('es-MX', { timeZone: 'America/Cancun', hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' })}</b></span>}
      <span>Balance al cierre <b>{hovered.balance.toFixed(4)} USDT</b></span>
      {maxDrawdown && hovered.index >= maxDrawdown.startIndex && hovered.index <= maxDrawdown.endIndex + 1 && <span>Tramo Max DD <b>−{maxDrawdown.amount.toFixed(4)} USDT</b></span>}
    </div>}
    <div className="manual-balance-equity-legend"><span><i className={`manual-balance-equity-legend-line ${balanceClass}`} /> Balance</span>{maxDrawdown && <span><i className="manual-balance-equity-legend-drawdown" /> Max DD −{maxDrawdown.amount.toFixed(2)} USDT</span>}<span><i className="manual-balance-equity-legend-initial" /> Base {MANUAL_TRACKER_INITIAL_BALANCE_USDT.toFixed(2)} USDT</span><small>{operations.length} operaciones cerradas · Back</small></div>
  </div>;
});

const ManualTpTargetBoard = memo(function ManualTpTargetBoard({
  operations,
  symbol,
  windowLabel,
  currentTargetPercent,
}: {
  operations: TrackerVirtualOperation[];
  symbol: string;
  windowLabel: string;
  currentTargetPercent: number;
}) {
  const width = 460;
  const center = width / 2;
  const outerRadius = 174;
  const winners = operations.filter(operation => operation.closed && operation.status === 'CLOSED - WIN');
  const maxObservedPercent = winners.reduce((maximum, operation) => Math.max(
    maximum,
    Math.max(0, operation.realMaxRoe.roePercent / Math.max(1, operation.leverage)),
  ), 0);
  const scalePercent = Math.min(20, Math.max(.5, Math.ceil(Math.max(maxObservedPercent, currentTargetPercent) * 2) / 2));
  const ringLevels = Array.from({ length: 5 }, (_, index) => Number((scalePercent * (index + 1) / 5).toFixed(2)));
  const currentTargetRadius = currentTargetPercent > 0 && currentTargetPercent <= scalePercent
    ? outerRadius * currentTargetPercent / scalePercent
    : null;
  const shots = winners.map((operation, index) => {
    const favorablePercent = Math.max(0, operation.realMaxRoe.roePercent / Math.max(1, operation.leverage));
    const radius = outerRadius * Math.min(favorablePercent, scalePercent) / scalePercent;
    // The angle only separates shots visually; the measured value is radius.
    const angle = -Math.PI / 2 + index * 2.399963229728653;
    const durationMinutes = Math.max(0, (operation.end.time - operation.start.time) / 60);
    return {
      operation,
      index,
      favorablePercent,
      durationMinutes,
      x: center + Math.cos(angle) * radius,
      y: center + Math.sin(angle) * radius,
    };
  });
  const outOfRange = shots.filter(shot => shot.favorablePercent > scalePercent).length;

  return <section className="manual-tp-target-board-panel" aria-label={`Mapa de tiro al blanco de recorridos favorables ganadores para ${symbol}`}>
    <header><div><span>TRACKER MANUAL · BACK · 1M</span><strong>MAPA DE TIRO · TP Y OPERACIONES GANADORAS</strong></div><small>{symbol} · {windowLabel}</small></header>
    <div className="manual-tp-target-board-wrap">
      {winners.length ? <svg className="manual-tp-target-board" viewBox={`0 0 ${width} ${width}`} role="img" aria-label={`${winners.length} operaciones ganadoras ubicadas por su máximo recorrido favorable confirmado al cierre`}>
        <circle cx={center} cy={center} r={outerRadius + 12} className="manual-tp-target-board-backdrop" />
        <line x1={center - outerRadius - 12} y1={center} x2={center + outerRadius + 12} y2={center} className="manual-tp-target-board-crosshair" />
        <line x1={center} y1={center - outerRadius - 12} x2={center} y2={center + outerRadius + 12} className="manual-tp-target-board-crosshair" />
        {ringLevels.map((level, index) => {
          const radius = outerRadius * level / scalePercent;
          return <g key={`tp-target-ring-${level}`}>
            <circle cx={center} cy={center} r={radius} className="manual-tp-target-ring" />
            <text x={center + 5} y={center - radius + 13} className="manual-tp-target-ring-label">{level.toFixed(2)}%</text>
          </g>;
        })}
        {currentTargetRadius != null && <circle cx={center} cy={center} r={currentTargetRadius} className="manual-tp-target-active-ring"><title>TP actual {currentTargetPercent.toFixed(2)}%</title></circle>}
        {shots.map(shot => <circle
          key={`tp-target-shot-${shot.operation.id}-${shot.index}`}
          cx={shot.x}
          cy={shot.y}
          r={shot.operation.limited ? 6.2 : 5.2}
          className={`manual-tp-target-shot ${shot.operation.limited ? 'is-limited' : ''}`}
        >
          <title>{`Ganadora ${shot.index + 1} · ${shot.operation.side.toUpperCase()} · recorrido favorable al cierre ${shot.favorablePercent.toFixed(3)}% · TP de operación ${shot.operation.finalTargetPercent.toFixed(2)}% · duración ${shot.durationMinutes.toFixed(0)} min${shot.operation.limited ? ' · Limited' : ''}`}</title>
        </circle>)}
        <circle cx={center} cy={center} r="3.2" className="manual-tp-target-center" />
      </svg> : <p className="manual-tp-target-empty">El tramo Back todavía no tiene operaciones ganadoras.</p>}
    </div>
    <footer className="manual-tp-target-board-legend">
      <span><i className="manual-tp-target-shot-key" /> Ganadora · {winners.length}</span>
      {winners.some(operation => operation.limited) && <span><i className="manual-tp-target-shot-key is-limited" /> Limited · {winners.filter(operation => operation.limited).length}</span>}
      <span><i className="manual-tp-target-active-key" /> TP actual · {currentTargetPercent.toFixed(2)}%</span>
      <small>Radio = máximo recorrido favorable en cierres · escala {scalePercent.toFixed(2)}%{outOfRange ? ` · ${outOfRange} fuera de escala` : ''}</small>
    </footer>
  </section>;
});

const ManualAtrTpFactorChart = memo(function ManualAtrTpFactorChart({
  points,
  symbol,
  atrPeriod,
  windowLabel,
  loading,
  error,
}: {
  points: ManualAtrTpFactorPoint[];
  symbol: string;
  atrPeriod: number;
  windowLabel: string;
  loading: boolean;
  error: string | null;
}) {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const width = 980;
  const height = 250;
  const padding = { top: 20, right: 24, bottom: 34, left: 66 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const balances = points.flatMap(point => [point.maxBalance, point.equity]);
  const min = Math.min(100, ...balances);
  const max = Math.max(100, ...balances);
  const range = Math.max(1, max - min);
  const yMin = Math.max(0, min - range * .08);
  const yMax = max + range * .08;
  const x = (index: number) => padding.left + (index / Math.max(1, points.length - 1)) * plotWidth;
  const y = (value: number) => padding.top + ((yMax - value) / Math.max(1, yMax - yMin)) * plotHeight;
  const maxPath = points.map((point, index) => `${x(index).toFixed(2)},${y(point.maxBalance).toFixed(2)}`).join(' ');
  const equityPath = points.map((point, index) => `${x(index).toFixed(2)},${y(point.equity).toFixed(2)}`).join(' ');
  const peakIndex = points.reduce((best, point, index) => point.maxBalance > (points[best]?.maxBalance ?? -Infinity) ? index : best, 0);
  const peakPoint = points[peakIndex];
  const hovered = hoveredIndex == null ? null : points[hoveredIndex] ?? null;
  const gridRows = 3;

  return <div className="manual-atr-tp-chart-wrap">
    {points.length ? <svg className="manual-atr-tp-chart" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={`Balance máximo y final por factor ATR para ${symbol}`} onPointerMove={event => {
      const bounds = event.currentTarget.getBoundingClientRect();
      if (!bounds.width) return;
      const pointerX = (event.clientX - bounds.left) * width / bounds.width;
      if (pointerX < padding.left || pointerX > width - padding.right) { setHoveredIndex(null); return; }
      const ratio = (pointerX - padding.left) / plotWidth;
      setHoveredIndex(Math.max(0, Math.min(points.length - 1, Math.round(ratio * (points.length - 1)))));
    }} onPointerLeave={() => setHoveredIndex(null)}>
      {Array.from({ length: gridRows + 1 }, (_, row) => {
        const fraction = row / gridRows;
        const value = yMax - fraction * (yMax - yMin);
        const lineY = padding.top + fraction * plotHeight;
        return <g key={`atr-grid-${row}`}><line x1={padding.left} y1={lineY} x2={width - padding.right} y2={lineY} className="manual-atr-tp-gridline" /><text x={padding.left - 8} y={lineY + 4} textAnchor="end" className="manual-balance-equity-axis-label">{value.toFixed(0)}</text></g>;
      })}
      <line x1={padding.left} y1={y(100)} x2={width - padding.right} y2={y(100)} className="manual-balance-equity-initial-guide" />
      <polyline points={maxPath} className="manual-atr-tp-max-line" />
      <polyline points={equityPath} className="manual-atr-tp-equity-line" />
      {points.map((point, index) => <circle key={`atr-factor-${point.factor}`} cx={x(index)} cy={y(point.maxBalance)} r={index === peakIndex ? 4 : 1.7} className={index === peakIndex ? 'manual-atr-tp-peak' : 'manual-atr-tp-point'} />)}
      {hovered && hoveredIndex != null && <line x1={x(hoveredIndex)} y1={padding.top} x2={x(hoveredIndex)} y2={height - padding.bottom} className="manual-balance-equity-hover-guide" />}
      {[MANUAL_ATR_TP_FACTOR_STEP, 5, 10, 15, MANUAL_ATR_TP_MAX_FACTOR].map(factor => {
        const tickX = padding.left + ((factor - points[0].factor) / Math.max(.001, points[points.length - 1].factor - points[0].factor)) * plotWidth;
        return <text key={`atr-factor-tick-${factor}`} x={tickX} y={height - 8} textAnchor={factor === MANUAL_ATR_TP_FACTOR_STEP ? 'start' : factor === MANUAL_ATR_TP_MAX_FACTOR ? 'end' : 'middle'} className="manual-balance-equity-axis-label">{factor.toFixed(factor < 1 ? 2 : 0)}×</text>;
      })}
      <text x="12" y={padding.top + plotHeight / 2} textAnchor="middle" transform={`rotate(-90 12 ${padding.top + plotHeight / 2})`} className="manual-balance-equity-axis-title">BALANCE · USDT</text>
    </svg> : <p className={`manual-balance-message ${error ? 'manual-atr-tp-error' : ''}`}>{error ?? (loading ? 'Calculando candidatos ATR…' : 'No hay velas suficientes para calcular ATR en esta ventana Back.')}</p>}
    {hovered && <div className="manual-atr-tp-tooltip" role="status">
      <strong>FACTOR {hovered.factor.toFixed(2)}× · TP MEDIO {hovered.averageTargetPercent.toFixed(3)}%</strong>
      <span>Balance máximo <b className={hovered.maxBalance >= 100 ? 'is-positive' : 'is-negative'}>{hovered.maxBalance.toFixed(4)} USDT</b></span>
      <span>Balance final <b className={hovered.equity >= 100 ? 'is-positive' : 'is-negative'}>{hovered.equity.toFixed(4)} USDT</b></span>
      <span>Operaciones <b>{hovered.operations} · {hovered.wins}W / {hovered.losses}L</b></span>
    </div>}
    <div className="manual-balance-equity-legend"><span><i className="manual-atr-tp-legend-max" /> Balance máximo</span><span><i className="manual-atr-tp-legend-final" /> Balance final</span><span><i className="manual-balance-equity-legend-initial" /> Base 100 USDT</span><small>{loading ? 'Actualizando estudio…' : peakPoint ? `Pico ${peakPoint.factor.toFixed(2)}× · ${peakPoint.maxBalance.toFixed(2)} USDT · ${points.length} factores · ${symbol}` : `ATR(${atrPeriod}) 1m · Back ${windowLabel} · ${symbol}`}</small></div>
  </div>;
});

type ManualScanTpCurveOption = { symbol: string; curve: ManualTpEquityPoint[]; startTime: number; cutTime: number };
type ManualNBalanceCurveArtifact = { signature: string; points: ManualNBalancePoint[]; startTime: number; cutTime: number };
type ManualScanNBalanceCurveOption = ManualNBalanceCurveArtifact & { symbol: string };

type ManualScanTpHeatmapRow = ManualTpPeakDurationRow;

const MANUAL_SCAN_TP_CANDIDATE_COUNT = Math.round(20 / MANUAL_TRACKER_TP_STEP_PERCENT);
const MANUAL_SCAN_TP_HEATMAP_PADDING = { top: 20, right: 20, bottom: 38, left: 118 };
const MANUAL_SCAN_TP_HEATMAP_ROW_HEIGHT = 23;
const MANUAL_SCAN_TP_HEATMAP_TICKS = [MANUAL_TRACKER_TP_STEP_PERCENT, 5, 10, 15, 20];

function manualTpHeatmapColor(point: ManualTpEquityPoint | undefined) {
  if (!point) return '#15212a';
  if (point.operations <= 0) return '#202b34';
  if (point.maxBalance <= MANUAL_TRACKER_INITIAL_BALANCE_USDT) return '#713744';
  const strength = Math.min(1, Math.sqrt((point.maxBalance - MANUAL_TRACKER_INITIAL_BALANCE_USDT) / (MANUAL_TRACKER_INITIAL_BALANCE_USDT * 9)));
  const from = [30, 67, 62];
  const to = [18, 205, 135];
  return `rgb(${from.map((value, index) => Math.round(value + (to[index] - value) * strength)).join(' ')})`;
}

function ManualScanTpPareto({ rows, initialTp }: { rows: ManualScanTpHeatmapRow[]; initialTp: number | null }) {
  const [selectedTp, setSelectedTp] = useState<number | null>(null);
  const targetPercent = selectedTp ?? initialTp ?? MANUAL_TRACKER_TP_STEP_PERCENT;
  const pareto = useMemo(() => calculateManualTpPareto(rows, targetPercent), [rows, targetPercent]);
  const width = 650;
  const height = 345;
  const padding = { top: 22, right: 34, bottom: 105, left: 48 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const gains = pareto?.symbols ?? [];
  const maxGain = Math.max(20, ...gains.map(item => item.gain));
  const symbolsAt120 = gains.filter(item => item.gain >= 20).length;
  const xAt = (index: number) => padding.left + (index + .5) * plotWidth / Math.max(1, gains.length);
  const yGain = (gain: number) => padding.top + plotHeight * (1 - gain / maxGain);
  const yCumulative = (percent: number) => padding.top + plotHeight * (1 - percent / 100);
  const path = gains.map((item, index) => `${index ? 'L' : 'M'} ${xAt(index)} ${yCumulative(item.cumulativePercent)}`).join(' ');
  const tpOptions = useMemo(() => [...new Set(rows.flatMap(row => row.curve.map(point => Number(point.targetPercent.toFixed(2)))))]
    .sort((left, right) => left - right), [rows]);

  return <section className="manual-tp-pareto-panel" aria-label="Pareto de ganancias por símbolo para TP fijo">
    <header><div><span>SCAN TP · BACK · TP FIJO</span><strong>PARETO DE GANANCIAS POR SÍMBOLO</strong></div>
      <label>TP <select value={targetPercent} onChange={event => setSelectedTp(Number(event.target.value))} aria-label="Elegir TP fijo para Pareto">
        {tpOptions.map(target => <option key={target} value={target}>{target.toFixed(2)}%</option>)}
      </select></label>
    </header>
    {pareto ? <>
      <div className="manual-tp-pareto-summary">
        <strong>80% DE GANANCIA · {pareto.cutoffIndex + 1}/{pareto.symbols.length} símbolos</strong>
        <span>Hasta {pareto.cutoffSymbol} · {pareto.coveredPercent.toFixed(1)}% ({pareto.coveredGain.toFixed(2)} USDT) de {pareto.totalGain.toFixed(2)} USDT</span>
        <span>{symbolsAt120}/{pareto.symbols.length} símbolos alcanzaron ≥120 USDT (ganancia ≥20 USDT)</span>
      </div>
      <div className="manual-tp-pareto-scroll"><svg className="manual-tp-pareto-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Pareto de ${pareto.symbols.length} símbolos para TP ${targetPercent.toFixed(2)}%`}>
        <text x={padding.left} y={12} textAnchor="start" className="manual-tp-pareto-axis-label">GANANCIA USDT</text>
        <text x={width - padding.right} y={12} textAnchor="end" className="manual-tp-pareto-axis-label">% ACUMULADO</text>
        {[0, 25, 50, 75, 80, 100].map(percent => <g key={percent}>
          <line x1={padding.left} y1={yCumulative(percent)} x2={width - padding.right} y2={yCumulative(percent)} className={percent === 80 ? 'manual-tp-pareto-threshold' : 'manual-tp-pareto-gridline'} />
          <text x={padding.left - 7} y={yCumulative(percent) + 3} textAnchor="end" className="manual-tp-pareto-axis-label">{(maxGain * percent / 100).toFixed(0)}</text>
          {(percent === 0 || percent === 50 || percent === 80 || percent === 100) && <text x={width - padding.right + 5} y={yCumulative(percent) + 3} textAnchor="start" className="manual-tp-pareto-axis-label">{percent}%</text>}
        </g>)}
        {pareto.symbols.map((item, index) => {
          const barWidth = Math.max(2, plotWidth / gains.length * .72);
          const x = xAt(index) - barWidth / 2;
          const y = yGain(item.gain);
          return <g key={item.symbol}>
            <rect x={x} y={y} width={barWidth} height={padding.top + plotHeight - y} rx="1" fill={index <= pareto.cutoffIndex ? '#e9ba57' : '#4e8b91'}>
              <title>{`${item.symbol}: ${item.gain.toFixed(2)} USDT · acumulado ${item.cumulativePercent.toFixed(1)}%`}</title>
            </rect>
            <text x={xAt(index)} y={height - padding.bottom + 13} textAnchor="end" transform={`rotate(-52 ${xAt(index)} ${height - padding.bottom + 13})`} className="manual-tp-pareto-symbol">{item.symbol}</text>
          </g>;
        })}
        <g className="manual-tp-pareto-profit-threshold">
          <line x1={padding.left} y1={yGain(20)} x2={width - padding.right} y2={yGain(20)} />
          <text x={width - padding.right - 4} y={yGain(20) - 5} textAnchor="end">+20 USDT · 120 TOTAL</text>
          <title>Umbral de ganancia: 20 USDT por símbolo, equivalente a 120 USDT de balance desde la base de 100 USDT.</title>
        </g>
        <path d={path} className="manual-tp-pareto-cumulative" />
        {pareto.symbols.map((item, index) => <circle key={`pareto-dot-${item.symbol}`} cx={xAt(index)} cy={yCumulative(item.cumulativePercent)} r="2.4" className="manual-tp-pareto-dot"><title>{`${item.symbol}: ${item.cumulativePercent.toFixed(1)}% acumulado`}</title></circle>)}
      </svg></div>
    </> : <p className="manual-balance-message">No hay ganancias máximas positivas para este TP.</p>}
    <small className="manual-tp-pareto-footnote">Ganancia por símbolo = maxBalance − 100 USDT. Se ordenan solo aportes positivos; la línea muestra su porcentaje acumulado.</small>
  </section>;
}

function ManualScanTpPeakDurationChart({ rows }: { rows: ManualScanTpHeatmapRow[] }) {
  const distributions = useMemo(() => calculateManualTpPeakDurationDistributions(rows), [rows]);
  const durations = distributions.flatMap(row => row.durationsMinutes).sort((left, right) => left - right);
  const quantile = (values: number[], probability: number) => {
    if (values.length <= 1) return values[0] ?? 0;
    const position = (values.length - 1) * probability;
    const lower = Math.floor(position);
    const upper = Math.ceil(position);
    return values[lower] + (values[upper] - values[lower]) * (position - lower);
  };
  const maxDuration = Math.max(1, ...durations);
  const axisMax = Math.max(5, Math.ceil(maxDuration / 5) * 5);
  const width = Math.max(920, distributions.length * 64 + 100);
  const height = 380;
  const padding = { top: 28, right: 24, bottom: 82, left: 66 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const groupWidth = plotWidth / Math.max(1, distributions.length);
  const yForDuration = (minutes: number) => padding.top + (1 - minutes / axisMax) * plotHeight;
  const overallMedian = quantile(durations, .5);
  const overallP25 = quantile(durations, .25);
  const overallP75 = quantile(durations, .75);

  return <section className="manual-tp-duration-panel" aria-label="Duración de operaciones al TP pico de cada símbolo">
    <header><div><span>SCAN TP · BACK · OPERACIONES DEL TP PICO</span><strong>DURACIÓN POR OPERACIÓN · PICO DE CADA SÍMBOLO</strong></div>
      <small>{distributions.length} símbolos · {durations.length} ops · P25–P75 {overallP25.toFixed(1)}–{overallP75.toFixed(1)} min · mediana {overallMedian.toFixed(1)} min</small>
    </header>
    {distributions.length ? <>
      <div className="manual-tp-duration-legend"><span><i className="manual-tp-duration-dot-key" /> Cada punto = una operación cerrada</span><span><i className="manual-tp-duration-range-key" /> Caja = P25–P75</span><span><i className="manual-tp-duration-median-key" /> Línea = mediana del símbolo</span><small>Los símbolos están ordenados por su TP que alcanzó el máximo balance Back.</small></div>
      <div className="manual-tp-duration-scroll"><svg className="manual-tp-duration-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Duración en minutos de ${durations.length} operaciones para ${distributions.length} símbolos, usando el TP pico de cada uno`}>
        <text x={padding.left} y={13} className="manual-tp-duration-axis-title">DURACIÓN · MINUTOS</text>
        {[0, 1, 2, 3, 4].map(tick => {
          const minutes = axisMax * tick / 4;
          const y = yForDuration(minutes);
          return <g key={`duration-grid-${tick}`}><line x1={padding.left} y1={y} x2={width - padding.right} y2={y} className="manual-tp-duration-gridline" /><text x={padding.left - 8} y={y + 3} textAnchor="end" className="manual-tp-duration-axis-label">{minutes.toFixed(minutes < 10 ? 1 : 0)}</text></g>;
        })}
        {distributions.map((item, itemIndex) => {
          const centerX = padding.left + (itemIndex + .5) * groupWidth;
          const pointJitter = Math.min(22, groupWidth * .36);
          const boxWidth = Math.min(22, groupWidth * .4);
          const lowerY = yForDuration(item.lowerQuartileMinutes);
          const upperY = yForDuration(item.upperQuartileMinutes);
          const medianY = yForDuration(item.medianMinutes);
          return <g key={`duration-symbol-${item.symbol}`}>
            <title>{`${item.symbol} · TP pico ${item.targetPercent.toFixed(2)}% · ${item.durationsMinutes.length} operaciones · P25 ${item.lowerQuartileMinutes.toFixed(1)} min · mediana ${item.medianMinutes.toFixed(1)} min · P75 ${item.upperQuartileMinutes.toFixed(1)} min`}</title>
            {item.durationsMinutes.map((minutes, operationIndex) => {
              const jitter = (((operationIndex * 37 + itemIndex * 17) % 101) / 100 - .5) * pointJitter;
              return <circle key={`duration-op-${operationIndex}`} cx={centerX + jitter} cy={yForDuration(minutes)} r="2.2" className="manual-tp-duration-dot"><title>{`${item.symbol} · TP ${item.targetPercent.toFixed(2)}% · operación ${operationIndex + 1}/${item.durationsMinutes.length} · ${minutes.toFixed(1)} min`}</title></circle>;
            })}
            <line x1={centerX} y1={upperY} x2={centerX} y2={lowerY} className="manual-tp-duration-whisker" />
            <line x1={centerX - 5} y1={upperY} x2={centerX + 5} y2={upperY} className="manual-tp-duration-whisker" />
            <line x1={centerX - 5} y1={lowerY} x2={centerX + 5} y2={lowerY} className="manual-tp-duration-whisker" />
            <rect x={centerX - boxWidth / 2} y={Math.min(upperY, lowerY)} width={boxWidth} height={Math.max(2, Math.abs(lowerY - upperY))} rx="2" className="manual-tp-duration-range" />
            <line x1={centerX - boxWidth / 2 - 3} y1={medianY} x2={centerX + boxWidth / 2 + 3} y2={medianY} className="manual-tp-duration-median" />
            <text x={centerX} y={height - padding.bottom + 18} textAnchor="middle" className="manual-tp-duration-symbol">{item.symbol}</text>
            <text x={centerX} y={height - padding.bottom + 32} textAnchor="middle" className="manual-tp-duration-tp">TP {item.targetPercent.toFixed(2)}%</text>
          </g>;
        })}
        <text x={padding.left + plotWidth / 2} y={height - 8} textAnchor="middle" className="manual-tp-duration-axis-title">SÍMBOLO · TP PICO DE MÁXIMO BALANCE</text>
      </svg></div>
    </> : <p className="manual-balance-message">No hay operaciones cerradas alineadas con el TP pico de las curvas del Scan TP Back. Vuelve a ejecutar el scan para prefabricar los datos.</p>}
  </section>;
}

function ManualScanTpHeatmap({ rows }: { rows: ManualScanTpHeatmapRow[] }) {
  const [hovered, setHovered] = useState<{ row: number; point: ManualTpEquityPoint | null; targetPercent: number; left: number; top: number } | null>(null);
  const width = Math.max(700, MANUAL_SCAN_TP_CANDIDATE_COUNT * 1.55 + 138);
  const rowHeight = MANUAL_SCAN_TP_HEATMAP_ROW_HEIGHT;
  const padding = MANUAL_SCAN_TP_HEATMAP_PADDING;
  const plotWidth = width - padding.left - padding.right;
  const height = padding.top + Math.max(1, rows.length) * rowHeight + padding.bottom;
  const peakBand = useMemo(() => findManualTpPeakBand(rows), [rows]);
  const aggregatePeak = useMemo(() => findManualTpAggregateBalancePeak(rows), [rows]);
  const xForTarget = (target: number) => padding.left + ((target - MANUAL_TRACKER_TP_STEP_PERCENT) / (20 - MANUAL_TRACKER_TP_STEP_PERCENT)) * plotWidth;
  const rowPoints = useMemo(() => rows.map(row => {
    const points = new Map<number, ManualTpEquityPoint>();
    row.curve.forEach(point => {
      const index = Math.round(point.targetPercent / MANUAL_TRACKER_TP_STEP_PERCENT) - 1;
      if (index >= 0 && index < MANUAL_SCAN_TP_CANDIDATE_COUNT) points.set(index, point);
    });
    return points;
  }), [rows]);
  const heatmapRows = useMemo(() => rows.map((row, rowIndex) => {
    const y = padding.top + rowIndex * rowHeight;
    const cellWidth = plotWidth / MANUAL_SCAN_TP_CANDIDATE_COUNT;
    return <g key={`tp-heatmap-row-${row.symbol}`}>
      <text x={padding.left - 10} y={y + rowHeight * .68} textAnchor="end" className="manual-tp-heatmap-symbol">{row.symbol}</text>
      {Array.from({ length: MANUAL_SCAN_TP_CANDIDATE_COUNT }, (_, columnIndex) => {
        const point = rowPoints[rowIndex].get(columnIndex);
        return <rect key={`tp-heatmap-${row.symbol}-${columnIndex}`} x={padding.left + columnIndex * cellWidth} y={y + 2} width={Math.max(1, cellWidth - .35)} height={rowHeight - 4} rx=".6" fill={manualTpHeatmapColor(point)} />;
      })}
    </g>;
  }), [rows, rowPoints, padding, rowHeight, plotWidth]);
  const tickMarks = useMemo(() => MANUAL_SCAN_TP_HEATMAP_TICKS.map(target => {
    const x = padding.left + ((target - MANUAL_TRACKER_TP_STEP_PERCENT) / (20 - MANUAL_TRACKER_TP_STEP_PERCENT)) * plotWidth;
    return <g key={`tp-heatmap-tick-${target}`}><line x1={x} y1={padding.top - 3} x2={x} y2={padding.top + rows.length * rowHeight} className="manual-tp-heatmap-gridline" /><text x={x} y={height - 13} textAnchor={target === MANUAL_TRACKER_TP_STEP_PERCENT ? 'start' : target === 20 ? 'end' : 'middle'} className="manual-tp-heatmap-axis-label">{target.toFixed(target === MANUAL_TRACKER_TP_STEP_PERCENT ? 2 : 0)}%</text></g>;
  }), [padding, plotWidth, rows.length, rowHeight, height]);
  const handlePointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const tooltipBounds = event.currentTarget.parentElement?.getBoundingClientRect();
    if (!bounds.width || !bounds.height || !tooltipBounds) return;
    const x = (event.clientX - bounds.left) * width / bounds.width;
    const y = (event.clientY - bounds.top) * height / bounds.height;
    const rowIndex = Math.floor((y - padding.top) / rowHeight);
    const columnIndex = Math.floor((x - padding.left) / plotWidth * MANUAL_SCAN_TP_CANDIDATE_COUNT);
    if (rowIndex < 0 || rowIndex >= rows.length || columnIndex < 0 || columnIndex >= MANUAL_SCAN_TP_CANDIDATE_COUNT) {
      setHovered(null);
      return;
    }
    const point = rowPoints[rowIndex].get(columnIndex) ?? null;
    const targetPercent = Number(((columnIndex + 1) * MANUAL_TRACKER_TP_STEP_PERCENT).toFixed(2));
    setHovered(current => current?.row === rowIndex && current.targetPercent === targetPercent && current.point === point ? current : ({
      row: rowIndex,
      point,
      targetPercent,
      left: Math.max(8, Math.min(tooltipBounds.width - 236, event.clientX - tooltipBounds.left + 12)),
      top: Math.max(8, Math.min(tooltipBounds.height - 108, event.clientY - tooltipBounds.top - 14)),
    }));
  };
  const hasScanCurves = rows.some(row => row.curve.length > 0);

  return <section className="manual-tp-heatmap-panel" aria-label="Mapa de calor de máximo balance por TP y símbolo del Scan Manual">
    <header><div><span>SCAN TP · BACK · TODOS LOS SÍMBOLOS</span><strong>MAPA DE RANGOS · MÁXIMO BALANCE POR TP</strong></div><small>{rows.length} símbolos · {MANUAL_SCAN_TP_CANDIDATE_COUNT} TP por símbolo · base 100 USDT</small></header>
    {peakBand && <div className="manual-tp-heatmap-band-summary"><strong>RANGO COMÚN DE PICOS TP · {peakBand.fromPercent.toFixed(2)}%–{peakBand.toPercent.toFixed(2)}%</strong><span>{peakBand.includedSymbols}/{peakBand.profitableSymbols} símbolos con pico positivo incluidos · {peakBand.profitableSymbols}/{peakBand.scannedSymbols} símbolos con pico sobre 100 USDT</span></div>}
    {aggregatePeak && <div className="manual-tp-heatmap-aggregate-summary"><strong>MEJOR SUMA DE MAX BALANCE · TP {aggregatePeak.targetPercent.toFixed(2)}% · {aggregatePeak.sumMaxBalance.toFixed(4)} USDT</strong><span>{aggregatePeak.includedSymbols} símbolos incluidos · {aggregatePeak.activeSymbols} con operaciones · la línea marca este TP</span></div>}
    <div className="manual-tp-heatmap-grid"><div className="manual-tp-heatmap-column">
    {rows.length > 0 && hasScanCurves ? <div className="manual-tp-heatmap-scroll">
      <svg className="manual-tp-heatmap-chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Máximo balance de cada TP para ${rows.length} símbolos escaneados`} onPointerMove={handlePointerMove} onPointerLeave={() => setHovered(null)}>
        {tickMarks}{heatmapRows}
        {peakBand && <g className="manual-tp-heatmap-peak-band" pointerEvents="none">
          <rect x={xForTarget(peakBand.fromPercent)} y={padding.top - 2} width={Math.max(2, xForTarget(peakBand.toPercent) - xForTarget(peakBand.fromPercent))} height={rows.length * rowHeight + 4} />
          <line x1={xForTarget(peakBand.fromPercent)} y1={padding.top - 3} x2={xForTarget(peakBand.fromPercent)} y2={padding.top + rows.length * rowHeight} />
          <line x1={xForTarget(peakBand.toPercent)} y1={padding.top - 3} x2={xForTarget(peakBand.toPercent)} y2={padding.top + rows.length * rowHeight} />
          <text x={(xForTarget(peakBand.fromPercent) + xForTarget(peakBand.toPercent)) / 2} y={padding.top - 7} textAnchor="middle">PICOS CENTRALES</text>
        </g>}
        {aggregatePeak && <g className="manual-tp-heatmap-aggregate-peak" pointerEvents="none">
          <title>{`Mayor suma de máximo balance: TP ${aggregatePeak.targetPercent.toFixed(2)}%, ${aggregatePeak.sumMaxBalance.toFixed(4)} USDT`}</title>
          <line x1={xForTarget(aggregatePeak.targetPercent)} y1={padding.top - 3} x2={xForTarget(aggregatePeak.targetPercent)} y2={padding.top + rows.length * rowHeight} />
          <text x={xForTarget(aggregatePeak.targetPercent) + 4} y={padding.top + 10} textAnchor="start">SUMA MÁX.</text>
        </g>}
      </svg>
      {hovered && <div className="manual-tp-heatmap-tooltip" style={{ left: hovered.left, top: hovered.top }} role="status"><strong>{rows[hovered.row].symbol} · TP {hovered.targetPercent.toFixed(2)}%</strong>{hovered.point ? <><span>Balance máximo <b>{hovered.point.maxBalance.toFixed(4)} USDT</b></span><span>Balance final <b>{hovered.point.equity.toFixed(4)} USDT</b></span><span>{hovered.point.operations} ops · {hovered.point.wins}W / {hovered.point.losses}L</span></> : <span>Este TP no tiene resultado guardado.</span>}</div>}
    </div> : <p className="manual-balance-message">Ejecuta Scan TP Back + Forward para llenar las curvas por símbolo.</p>}
    <div className="manual-tp-heatmap-legend"><span><i className="manual-tp-heatmap-loss" /> Balance máximo ≤100 USDT</span><span><i className="manual-tp-heatmap-gain" /> Balance máximo &gt;100 USDT</span><span><i className="manual-tp-heatmap-empty" /> Sin operaciones</span><span><i className="manual-tp-heatmap-no-data" /> Sin datos</span><span><i className="manual-tp-heatmap-band-key" /> Rango central de picos</span><span><i className="manual-tp-heatmap-aggregate-key" /> Mayor suma de maxBalance</span><small>La suma agrega el máximo balance por símbolo en cada TP; identifica el mejor punto de esta muestra Back y no garantiza resultados futuros.</small></div>
    </div><ManualScanTpPareto rows={rows} initialTp={aggregatePeak?.targetPercent ?? null} /></div>
    <ManualScanTpPeakDurationChart rows={rows} />
  </section>;
}

const IGNORE_MANUAL_TP_TARGET_COMMIT = (_targetPercent: number) => undefined;

const ManualScanTpCurveGrid = memo(function ManualScanTpCurveGrid({ curves }: { curves: ManualScanTpCurveOption[] }) {
  return <section className="manual-tp-scan-curves-panel" aria-label="Curvas individuales de máximo balance por TP">
    <header><div><span>SCAN TP · BACK · VISTA SIMULTÁNEA</span><strong>CURVAS DE MÁXIMO BALANCE POR SÍMBOLO</strong></div><small>{curves.length} símbolos · 2 gráficas por fila</small></header>
    {curves.length ? <div className="manual-tp-scan-curves-grid">{curves.map(({ symbol, curve }) => <ManualMaxBalanceTpChart key={symbol} curve={curve} symbol={symbol} currentTarget={MANUAL_TRACKER_TP_STEP_PERCENT} onTargetCommit={IGNORE_MANUAL_TP_TARGET_COMMIT} readOnly compact />)}</div>
      : <p className="manual-balance-message">Ejecuta Scan TP Back + Forward para guardar las curvas por símbolo.</p>}
  </section>;
});

const ManualScanNBalanceCurveGrid = memo(function ManualScanNBalanceCurveGrid({ curves, expectedSymbols }: { curves: ManualScanNBalanceCurveOption[]; expectedSymbols: number }) {
  return <section className="manual-tp-scan-curves-panel manual-n-balance-scan-panel" aria-label="Curvas de máximo balance por N de velas del Scan Manual">
    <header><div><span>SCAN MANUAL · BACK · TP FIJO {MANUAL_N_BALANCE_CURVE_FIXED_TP_PERCENT.toFixed(2)}%</span><strong>MÁXIMO BALANCE ALCANZADO POR N VELAS</strong></div><small>{curves.length}/{expectedSymbols} símbolos · N 0–100 · 2 gráficas por fila</small></header>
    {curves.length ? <div className="manual-tp-scan-curves-grid">{curves.map(({ symbol, points, startTime, cutTime, signature }) => <ManualMaxBalanceNChart key={`${symbol}-${signature}`} symbol={symbol} points={points} startTime={startTime} cutTime={cutTime} signature={signature} />)}</div>
      : <p className="manual-balance-message">Ejecuta Scan TP · Back + Forward para calcular esta curva por símbolo. El TP queda fijo en 0.05%.</p>}
  </section>;
});

function ManualMaxBalanceNChart({ symbol, points, startTime, cutTime }: ManualScanNBalanceCurveOption) {
  const [hovered, setHovered] = useState<{ point: ManualNBalancePoint; left: number; top: number } | null>(null);
  const width = 980;
  const height = 270;
  const padding = { top: 20, right: 18, bottom: 38, left: 56 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const measuredMin = Math.min(MANUAL_TRACKER_INITIAL_BALANCE_USDT, ...points.map(point => point.maxBalance));
  const measuredMax = Math.max(MANUAL_TRACKER_INITIAL_BALANCE_USDT, ...points.map(point => point.maxBalance));
  const span = Math.max(10, measuredMax - measuredMin);
  const minBalance = Math.max(0, measuredMin - span * .08);
  const maxBalance = measuredMax + span * .08;
  const xForPeriod = (period: number) => padding.left + (period / 100) * plotWidth;
  const yForBalance = (balance: number) => padding.top + ((maxBalance - balance) / Math.max(.001, maxBalance - minBalance)) * plotHeight;
  const linePoints = points.map(point => `${xForPeriod(point.period).toFixed(2)},${yForBalance(point.maxBalance).toFixed(2)}`).join(' ');
  const peak = points.reduce<ManualNBalancePoint | null>((best, point) => !best || point.maxBalance > best.maxBalance ? point : best, null);
  const handlePointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const wrapper = event.currentTarget.parentElement?.getBoundingClientRect();
    if (!bounds.width || !wrapper || !points.length) return;
    const x = (event.clientX - bounds.left) * width / bounds.width;
    const period = Math.max(0, Math.min(100, Math.round((x - padding.left) / plotWidth * 100)));
    const point = points.find(item => item.period === period);
    if (!point) return;
    setHovered({ point, left: Math.max(8, Math.min(wrapper.width - 225, event.clientX - wrapper.left + 12)), top: Math.max(8, Math.min(wrapper.height - 94, event.clientY - wrapper.top - 12)) });
  };
  const ticks = [0, 20, 40, 60, 80, 100];

  return <section className="manual-tp-max-panel manual-tp-max-compact manual-n-balance-chart" aria-label={`Máximo balance contra N de Tracker para ${symbol}`}>
    <header><div><span>TRACKER MANUAL · BACK · {symbol}</span><strong>MÁXIMO BALANCE vs N VELAS</strong></div><small>{peak ? `PICO N=${peak.period} · ${peak.maxBalance.toFixed(2)} USDT` : 'SIN DATOS'}</small></header>
    {points.length === 101 ? <div className="manual-n-balance-chart-wrap">
      <svg className="manual-n-balance-chart-svg" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={`${symbol}: máximo balance por N de 0 a 100, con TP fijo de 0.05%`} onPointerMove={handlePointerMove} onPointerLeave={() => setHovered(null)}>
        {[0, 1, 2, 3].map(row => {
          const fraction = row / 3;
          const balance = maxBalance - fraction * (maxBalance - minBalance);
          const y = padding.top + fraction * plotHeight;
          return <g key={`n-balance-y-${row}`}><line x1={padding.left} y1={y} x2={width - padding.right} y2={y} className="manual-tp-max-gridline" /><text x={padding.left - 8} y={y + 4} textAnchor="end" className="manual-tp-max-axis-label">{balance.toFixed(0)}</text></g>;
        })}
        <line x1={padding.left} y1={yForBalance(MANUAL_TRACKER_INITIAL_BALANCE_USDT)} x2={width - padding.right} y2={yForBalance(MANUAL_TRACKER_INITIAL_BALANCE_USDT)} className="manual-tp-max-base-guide" />
        <polyline points={linePoints} className="manual-n-balance-line" />
        {peak && <g className="manual-n-balance-peak"><line x1={xForPeriod(peak.period)} y1={padding.top} x2={xForPeriod(peak.period)} y2={height - padding.bottom} /><circle cx={xForPeriod(peak.period)} cy={yForBalance(peak.maxBalance)} r="4.5" /><text x={Math.min(width - 116, Math.max(padding.left, xForPeriod(peak.period) + 7))} y={padding.top + 11}>PICO N={peak.period}</text></g>}
        {points.map(point => <circle key={`n-point-${point.period}`} cx={xForPeriod(point.period)} cy={yForBalance(point.maxBalance)} r="1.7" className="manual-n-balance-dot"><title>{`N=${point.period} · máximo ${point.maxBalance.toFixed(4)} USDT · final ${point.finalBalance.toFixed(4)} USDT · ${point.operations} ops · ${point.wins}W/${point.losses}L`}</title></circle>)}
        {ticks.map(period => <g key={`n-balance-x-${period}`}><line x1={xForPeriod(period)} y1={padding.top} x2={xForPeriod(period)} y2={height - padding.bottom} className="manual-n-balance-x-grid" /><text x={xForPeriod(period)} y={height - 12} textAnchor={period === 0 ? 'start' : period === 100 ? 'end' : 'middle'} className="manual-tp-max-axis-label">{period}</text></g>)}
        <text x="14" y={padding.top + plotHeight / 2} textAnchor="middle" transform={`rotate(-90 14 ${padding.top + plotHeight / 2})`} className="manual-tp-max-axis-title">MÁXIMO BALANCE · USDT</text>
      </svg>
      {hovered && <div className="manual-n-balance-tooltip" style={{ left: hovered.left, top: hovered.top }} role="status"><strong>{symbol} · N={hovered.point.period} · TP 0.05%</strong><span>Balance máximo <b>{hovered.point.maxBalance.toFixed(4)} USDT</b></span><span>Balance final {hovered.point.finalBalance.toFixed(4)} USDT</span><span>{hovered.point.operations} ops · {hovered.point.wins}W / {hovered.point.losses}L</span></div>}
      <div className="manual-tp-max-legend"><span><i className="manual-tp-max-legend-curve" /> Máximo balance</span><span><i className="manual-tp-max-legend-optimum" /> Pico N {peak?.period ?? '—'}</span><small>TP 0.05% · Limited recalculado por N · Base 100 USDT · Back {new Date(startTime * 1000).toLocaleString('es-MX', { timeZone: 'America/Cancun', hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' })}–{new Date(cutTime * 1000).toLocaleString('es-MX', { timeZone: 'America/Cancun', hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' })}</small></div>
    </div> : <p className="manual-balance-message">Calculando la curva de N…</p>}
  </section>;
}

function ManualMaxBalanceTpChart({
  curve,
  symbol,
  currentTarget,
  onTargetCommit,
  scanCurves,
  initialScanSymbol,
  readOnly = false,
  compact = false,
}: {
  curve: ManualTpEquityPoint[];
  symbol: string;
  currentTarget: number;
  onTargetCommit: (targetPercent: number) => void;
  scanCurves?: ManualScanTpCurveOption[];
  initialScanSymbol?: string;
  readOnly?: boolean;
  compact?: boolean;
}) {
  const [dragTarget, setDragTarget] = useState<number | null>(null);
  const dragTargetRef = useRef<number | null>(null);
  const [hovered, setHovered] = useState<{ index: number; left: number; top: number } | null>(null);
  const [scanSymbol, setScanSymbol] = useState(initialScanSymbol ?? '');
  const isScanNavigator = scanCurves !== undefined;
  useEffect(() => {
    if (!scanCurves?.length) {
      setScanSymbol('');
      return;
    }
    if (!scanCurves.some(option => option.symbol === scanSymbol)) {
      setScanSymbol(scanCurves.some(option => option.symbol === initialScanSymbol) ? initialScanSymbol! : scanCurves[0].symbol);
    }
  }, [scanCurves, scanSymbol, initialScanSymbol]);
  const scanCurveIndex = scanCurves?.findIndex(option => option.symbol === scanSymbol) ?? -1;
  const selectedScanCurve = scanCurveIndex >= 0 ? scanCurves?.[scanCurveIndex] : null;
  const chartSymbol = isScanNavigator ? selectedScanCurve?.symbol ?? 'SCAN' : symbol;
  const chartCurve = isScanNavigator ? selectedScanCurve?.curve ?? [] : curve;
  const displayTimeRange = selectedScanCurve
    ? `${new Date(selectedScanCurve.startTime * 1000).toLocaleString('es-MX', { timeZone: 'America/Cancun', hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' })} → ${new Date(selectedScanCurve.cutTime * 1000).toLocaleString('es-MX', { timeZone: 'America/Cancun', hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' })}`
    : null;
  const stepScanCurve = (delta: number) => {
    if (!scanCurves?.length) return;
    const currentIndex = Math.max(0, scanCurveIndex);
    const nextIndex = (currentIndex + delta + scanCurves.length) % scanCurves.length;
    setScanSymbol(scanCurves[nextIndex].symbol);
    setHovered(null);
  };
  const width = 980;
  const height = 220;
  const padding = { top: 18, right: 24, bottom: 34, left: 72 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const points = chartCurve.filter(point => Number.isFinite(point.targetPercent) && Number.isFinite(point.maxBalance));
  const balances = points.map(point => point.maxBalance);
  const rawMin = Math.min(MANUAL_TRACKER_INITIAL_BALANCE_USDT, ...balances);
  const rawMax = Math.max(MANUAL_TRACKER_INITIAL_BALANCE_USDT, ...balances);
  const spread = rawMax - rawMin;
  const minBalance = Math.max(0, rawMin - (spread > 0 ? spread * .08 : 1));
  const maxBalance = rawMax + (spread > 0 ? spread * .08 : 1);
  const xForTarget = (target: number) => padding.left + ((target - MANUAL_TRACKER_TP_STEP_PERCENT) / (20 - MANUAL_TRACKER_TP_STEP_PERCENT)) * plotWidth;
  const yForBalance = (balance: number) => padding.top + ((maxBalance - balance) / Math.max(.000001, maxBalance - minBalance)) * plotHeight;
  const curvePoints = points.map(point => `${xForTarget(point.targetPercent).toFixed(2)},${yForBalance(point.maxBalance).toFixed(2)}`).join(' ');
  const maximumPoint = points.filter(point => point.operations > 0).reduce<ManualTpEquityPoint | null>((best, point) =>
    !best || point.maxBalance > best.maxBalance || (point.maxBalance === best.maxBalance && point.equity > best.equity) ? point : best,
  null);
  const activeTarget = dragTarget ?? currentTarget;
  const activePointIndex = points.reduce((bestIndex, point, index) =>
    Math.abs(point.targetPercent - activeTarget) < Math.abs((points[bestIndex]?.targetPercent ?? Infinity) - activeTarget) ? index : bestIndex,
  0);
  const activePoint = points[activePointIndex];
  const targetAtPointer = (clientX: number, svg: SVGSVGElement) => {
    const bounds = svg.getBoundingClientRect();
    if (!bounds.width) return null;
    const chartX = (clientX - bounds.left) * width / bounds.width;
    const raw = MANUAL_TRACKER_TP_STEP_PERCENT + ((chartX - padding.left) / plotWidth) * (20 - MANUAL_TRACKER_TP_STEP_PERCENT);
    return Number((Math.max(MANUAL_TRACKER_TP_STEP_PERCENT, Math.min(20, Math.round(raw / MANUAL_TRACKER_TP_STEP_PERCENT) * MANUAL_TRACKER_TP_STEP_PERCENT))).toFixed(2));
  };
  const beginDrag = (event: PointerEvent<SVGCircleElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const svg = event.currentTarget.ownerSVGElement;
    if (!svg) return;
    svg.setPointerCapture(event.pointerId);
    const target = targetAtPointer(event.clientX, svg);
    if (target == null) return;
    dragTargetRef.current = target;
    setDragTarget(target);
    setHovered(null);
  };
  const movePointer = (event: PointerEvent<SVGSVGElement>) => {
    if (dragTargetRef.current != null) {
      const target = targetAtPointer(event.clientX, event.currentTarget);
      if (target != null && target !== dragTargetRef.current) {
        dragTargetRef.current = target;
        setDragTarget(target);
      }
      return;
    }
    const bounds = event.currentTarget.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const chartX = (event.clientX - bounds.left) * width / bounds.width;
    const chartY = (event.clientY - bounds.top) * height / bounds.height;
    if (chartX < padding.left || chartX > width - padding.right || chartY < padding.top || chartY > height - padding.bottom || !points.length) {
      setHovered(null);
      return;
    }
    const index = points.reduce((nearest, point, candidateIndex) =>
      Math.abs(xForTarget(point.targetPercent) - chartX) < Math.abs(xForTarget(points[nearest].targetPercent) - chartX) ? candidateIndex : nearest,
    0);
    setHovered({
      index,
      left: Math.max(8, Math.min(bounds.width - 234, event.clientX - bounds.left + 14)),
      top: Math.max(8, Math.min(bounds.height - 92, event.clientY - bounds.top - 14)),
    });
  };
  const finishDrag = (event: PointerEvent<SVGSVGElement>, cancelled = false) => {
    const wasDragging = dragTargetRef.current != null;
    const target = cancelled ? null : targetAtPointer(event.clientX, event.currentTarget) ?? dragTargetRef.current;
    dragTargetRef.current = null;
    setDragTarget(null);
    if (wasDragging && target != null && !isScanNavigator && !readOnly) onTargetCommit(target);
  };
  const hoveredPoint = hovered ? points[hovered.index] : null;
  const gridRows = 3;

  return <section className={`manual-tp-max-panel ${isScanNavigator ? 'manual-tp-scan-navigator' : ''} ${compact ? 'manual-tp-max-compact' : ''}`} aria-label={isScanNavigator ? 'Curvas de máximo balance por TP de todos los símbolos escaneados' : `Curva de máximo balance por TP para ${chartSymbol}`}>
    <header><div><span>{isScanNavigator ? 'SCAN TP · BACK · CURVAS POR SÍMBOLO' : `TRACKER MANUAL · BACK · ${chartSymbol}`}</span><strong>MÁXIMO BALANCE ALCANZADO POR TP</strong></div>{isScanNavigator ? <div className="manual-tp-scan-navigation"><button type="button" aria-label="Curva del símbolo anterior" title="Símbolo anterior" disabled={!scanCurves?.length} onClick={() => stepScanCurve(-1)}>‹</button><b>{selectedScanCurve?.symbol ?? 'SIN CURVAS'}</b><button type="button" aria-label="Curva del siguiente símbolo" title="Símbolo siguiente" disabled={!scanCurves?.length} onClick={() => stepScanCurve(1)}>›</button><small>{scanCurves?.length ? `${scanCurveIndex + 1}/${scanCurves.length}` : '0/0'}</small></div> : <small>PASO 0.05% · BASE 100 USDT · {points.length} TP</small>}</header>
    {points.length ? <div className="manual-tp-max-chart-wrap">
      <svg className="manual-tp-max-chart" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={`Máximo balance compuesto en cada TP para ${chartSymbol}`} onPointerMove={movePointer} onPointerUp={event => finishDrag(event)} onPointerCancel={event => finishDrag(event, true)} onPointerLeave={() => { if (dragTargetRef.current == null) setHovered(null); }}>
        {Array.from({ length: gridRows + 1 }, (_, row) => {
          const fraction = row / gridRows;
          const y = padding.top + fraction * plotHeight;
          const value = maxBalance - fraction * (maxBalance - minBalance);
          return <g key={`tp-max-grid-${row}`}><line x1={padding.left} y1={y} x2={width - padding.right} y2={y} className="manual-tp-max-gridline" /><text x={padding.left - 8} y={y + 4} textAnchor="end" className="manual-tp-max-axis-label">{value.toFixed(0)}</text></g>;
        })}
        <line x1={padding.left} y1={yForBalance(MANUAL_TRACKER_INITIAL_BALANCE_USDT)} x2={width - padding.right} y2={yForBalance(MANUAL_TRACKER_INITIAL_BALANCE_USDT)} className="manual-tp-max-base-guide" />
        <polyline points={curvePoints} className="manual-tp-max-line" />
        {maximumPoint && <g className="manual-tp-max-optimum"><line x1={xForTarget(maximumPoint.targetPercent)} y1={padding.top} x2={xForTarget(maximumPoint.targetPercent)} y2={height - padding.bottom} /><circle cx={xForTarget(maximumPoint.targetPercent)} cy={yForBalance(maximumPoint.maxBalance)} r="5" /><text x={Math.min(width - 104, Math.max(padding.left, xForTarget(maximumPoint.targetPercent) + 8))} y={padding.top + 11}>PICO {maximumPoint.targetPercent.toFixed(2)}%</text></g>}
        {!isScanNavigator && !readOnly && activePoint && <g className="manual-tp-max-active"><line x1={xForTarget(activeTarget)} y1={padding.top} x2={xForTarget(activeTarget)} y2={height - padding.bottom} /><circle cx={xForTarget(activeTarget)} cy={yForBalance(activePoint.maxBalance)} r="12" className="manual-tp-max-handle-hit" /><circle cx={xForTarget(activeTarget)} cy={yForBalance(activePoint.maxBalance)} r="7" className="manual-tp-max-handle" onPointerDown={beginDrag} onPointerEnter={() => setHovered(null)}><title>Arrastra para seleccionar TP; al soltar se actualiza el Tracker Back</title></circle></g>}
        {Array.from({ length: 5 }, (_, index) => {
          const target = index === 0 ? MANUAL_TRACKER_TP_STEP_PERCENT : index * 5;
          return <text key={`tp-max-x-${target}`} x={xForTarget(target)} y={height - 9} textAnchor={index === 0 ? 'start' : index === 4 ? 'end' : 'middle'} className="manual-tp-max-axis-label">{target.toFixed(index === 0 ? 2 : 0)}%</text>;
        })}
        <text x="13" y={padding.top + plotHeight / 2} textAnchor="middle" transform={`rotate(-90 13 ${padding.top + plotHeight / 2})`} className="manual-tp-max-axis-title">MÁXIMO BALANCE · USDT</text>
      </svg>
      {hoveredPoint && <div className="manual-tp-max-tooltip" style={{ left: hovered?.left, top: hovered?.top }} role="status"><strong>TP {hoveredPoint.targetPercent.toFixed(2)}%</strong><span>Balance máximo <b>{hoveredPoint.maxBalance.toFixed(4)} USDT</b></span><span>Balance final <b>{hoveredPoint.equity.toFixed(4)} USDT</b></span><span>{hoveredPoint.operations} ops · {hoveredPoint.wins}W / {hoveredPoint.losses}L</span></div>}
      <div className="manual-tp-max-legend"><span><i className="manual-tp-max-legend-curve" /> Máximo balance compuesto</span><span><i className="manual-tp-max-legend-optimum" /> TP pico {maximumPoint?.targetPercent.toFixed(2) ?? '—'}%</span>{!isScanNavigator && <span><i className="manual-tp-max-legend-active" /> TP actual {activeTarget.toFixed(2)}% · arrastra</span>}<small>{isScanNavigator ? `${chartSymbol} · Back ${displayTimeRange ?? ''} · scan guardado` : `Solo ${chartSymbol} · misma ventana Back`}</small></div>
    </div> : <p className="manual-balance-message">{isScanNavigator ? 'El Scan TP todavía no tiene curvas guardadas. Ejecuta SCAN TP · BACK + FWD.' : `Preparando la curva de máximo balance de ${chartSymbol}.`}</p>}
  </section>;
}

function ManualMinBalanceTpChart({
  curve,
  symbol,
  currentTarget,
  onTargetCommit,
}: {
  curve: ManualTpEquityPoint[];
  symbol: string;
  currentTarget: number;
  onTargetCommit: (targetPercent: number) => void;
}) {
  const [dragTarget, setDragTarget] = useState<number | null>(null);
  const dragTargetRef = useRef<number | null>(null);
  const [hovered, setHovered] = useState<{ index: number; left: number; top: number } | null>(null);
  const width = 980;
  const height = 220;
  const padding = { top: 18, right: 24, bottom: 34, left: 72 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const points = curve.filter(point => Number.isFinite(point.targetPercent) && Number.isFinite(point.minBalance));
  const balances = points.map(point => point.minBalance);
  const rawMin = Math.min(MANUAL_TRACKER_INITIAL_BALANCE_USDT, ...balances);
  const rawMax = Math.max(MANUAL_TRACKER_INITIAL_BALANCE_USDT, ...balances);
  const spread = rawMax - rawMin;
  const minBalance = Math.max(0, rawMin - (spread > 0 ? spread * .08 : 1));
  const maxBalance = rawMax + (spread > 0 ? spread * .08 : 1);
  const xForTarget = (target: number) => padding.left + ((target - MANUAL_TRACKER_TP_STEP_PERCENT) / (20 - MANUAL_TRACKER_TP_STEP_PERCENT)) * plotWidth;
  const yForBalance = (balance: number) => padding.top + ((maxBalance - balance) / Math.max(.000001, maxBalance - minBalance)) * plotHeight;
  const curvePoints = points.map(point => `${xForTarget(point.targetPercent).toFixed(2)},${yForBalance(point.minBalance).toFixed(2)}`).join(' ');
  const floorPoint = points.filter(point => point.operations > 0).reduce<ManualTpEquityPoint | null>((best, point) =>
    !best || point.minBalance > best.minBalance || (point.minBalance === best.minBalance && point.equity > best.equity) ? point : best,
  null);
  const activeTarget = dragTarget ?? currentTarget;
  const activePointIndex = points.reduce((bestIndex, point, index) =>
    Math.abs(point.targetPercent - activeTarget) < Math.abs((points[bestIndex]?.targetPercent ?? Infinity) - activeTarget) ? index : bestIndex,
  0);
  const activePoint = points[activePointIndex];
  const targetAtPointer = (clientX: number, svg: SVGSVGElement) => {
    const bounds = svg.getBoundingClientRect();
    if (!bounds.width) return null;
    const chartX = (clientX - bounds.left) * width / bounds.width;
    const raw = MANUAL_TRACKER_TP_STEP_PERCENT + ((chartX - padding.left) / plotWidth) * (20 - MANUAL_TRACKER_TP_STEP_PERCENT);
    return Number((Math.max(MANUAL_TRACKER_TP_STEP_PERCENT, Math.min(20, Math.round(raw / MANUAL_TRACKER_TP_STEP_PERCENT) * MANUAL_TRACKER_TP_STEP_PERCENT))).toFixed(2));
  };
  const beginDrag = (event: PointerEvent<SVGCircleElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const svg = event.currentTarget.ownerSVGElement;
    if (!svg) return;
    svg.setPointerCapture(event.pointerId);
    const target = targetAtPointer(event.clientX, svg);
    if (target == null) return;
    dragTargetRef.current = target;
    setDragTarget(target);
    setHovered(null);
  };
  const movePointer = (event: PointerEvent<SVGSVGElement>) => {
    if (dragTargetRef.current != null) {
      const target = targetAtPointer(event.clientX, event.currentTarget);
      if (target != null && target !== dragTargetRef.current) {
        dragTargetRef.current = target;
        setDragTarget(target);
      }
      return;
    }
    const bounds = event.currentTarget.getBoundingClientRect();
    if (!bounds.width || !bounds.height || !points.length) return;
    const chartX = (event.clientX - bounds.left) * width / bounds.width;
    const chartY = (event.clientY - bounds.top) * height / bounds.height;
    if (chartX < padding.left || chartX > width - padding.right || chartY < padding.top || chartY > height - padding.bottom) {
      setHovered(null);
      return;
    }
    const index = points.reduce((nearest, point, candidateIndex) =>
      Math.abs(xForTarget(point.targetPercent) - chartX) < Math.abs(xForTarget(points[nearest].targetPercent) - chartX) ? candidateIndex : nearest,
    0);
    setHovered({ index, left: Math.max(8, Math.min(bounds.width - 234, event.clientX - bounds.left + 14)), top: Math.max(8, Math.min(bounds.height - 92, event.clientY - bounds.top - 14)) });
  };
  const finishDrag = (event: PointerEvent<SVGSVGElement>, cancelled = false) => {
    const target = cancelled ? null : targetAtPointer(event.clientX, event.currentTarget) ?? dragTargetRef.current;
    dragTargetRef.current = null;
    setDragTarget(null);
    if (target != null) onTargetCommit(target);
  };
  const hoveredPoint = hovered ? points[hovered.index] : null;

  return <section className="manual-tp-min-panel" aria-label={`Curva de mínimo balance por TP para ${symbol}`}>
    <header><div><span>TRACKER MANUAL · BACK · {symbol}</span><strong>BALANCE MÍNIMO ALCANZADO POR TP</strong></div><small>PASO 0.05% · BASE 100 USDT · {points.length} TP</small></header>
    {points.length ? <div className="manual-tp-min-chart-wrap">
      <svg className="manual-tp-min-chart" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={`Balance mínimo alcanzado en cada TP para ${symbol}`} onPointerMove={movePointer} onPointerUp={event => finishDrag(event)} onPointerCancel={event => finishDrag(event, true)} onPointerLeave={() => { if (dragTargetRef.current == null) setHovered(null); }}>
        {Array.from({ length: 4 }, (_, row) => {
          const fraction = row / 3;
          const y = padding.top + fraction * plotHeight;
          const value = maxBalance - fraction * (maxBalance - minBalance);
          return <g key={`tp-min-grid-${row}`}><line x1={padding.left} y1={y} x2={width - padding.right} y2={y} className="manual-tp-min-gridline" /><text x={padding.left - 8} y={y + 4} textAnchor="end" className="manual-tp-min-axis-label">{value.toFixed(0)}</text></g>;
        })}
        <line x1={padding.left} y1={yForBalance(MANUAL_TRACKER_INITIAL_BALANCE_USDT)} x2={width - padding.right} y2={yForBalance(MANUAL_TRACKER_INITIAL_BALANCE_USDT)} className="manual-tp-min-base-guide" />
        <polyline points={curvePoints} className="manual-tp-min-line" />
        {floorPoint && <g className="manual-tp-min-optimum"><line x1={xForTarget(floorPoint.targetPercent)} y1={padding.top} x2={xForTarget(floorPoint.targetPercent)} y2={height - padding.bottom} /><circle cx={xForTarget(floorPoint.targetPercent)} cy={yForBalance(floorPoint.minBalance)} r="5" /><text x={Math.min(width - 112, Math.max(padding.left, xForTarget(floorPoint.targetPercent) + 8))} y={padding.top + 11}>MEJOR PISO {floorPoint.targetPercent.toFixed(2)}%</text></g>}
        {activePoint && <g className="manual-tp-min-active"><line x1={xForTarget(activeTarget)} y1={padding.top} x2={xForTarget(activeTarget)} y2={height - padding.bottom} /><circle cx={xForTarget(activeTarget)} cy={yForBalance(activePoint.minBalance)} r="12" className="manual-tp-min-handle-hit" /><circle cx={xForTarget(activeTarget)} cy={yForBalance(activePoint.minBalance)} r="7" className="manual-tp-min-handle" onPointerDown={beginDrag} onPointerEnter={() => setHovered(null)}><title>Arrastra para seleccionar TP; al soltar se actualiza el Tracker Back</title></circle></g>}
        {Array.from({ length: 5 }, (_, index) => {
          const target = index === 0 ? MANUAL_TRACKER_TP_STEP_PERCENT : index * 5;
          return <text key={`tp-min-x-${target}`} x={xForTarget(target)} y={height - 9} textAnchor={index === 0 ? 'start' : index === 4 ? 'end' : 'middle'} className="manual-tp-min-axis-label">{target.toFixed(index === 0 ? 2 : 0)}%</text>;
        })}
        <text x="13" y={padding.top + plotHeight / 2} textAnchor="middle" transform={`rotate(-90 13 ${padding.top + plotHeight / 2})`} className="manual-tp-min-axis-title">MÍNIMO BALANCE · USDT</text>
      </svg>
      {hoveredPoint && <div className="manual-tp-min-tooltip" style={{ left: hovered?.left, top: hovered?.top }} role="status"><strong>TP {hoveredPoint.targetPercent.toFixed(2)}%</strong><span>Balance mínimo <b>{hoveredPoint.minBalance.toFixed(4)} USDT</b></span><span>Balance final <b>{hoveredPoint.equity.toFixed(4)} USDT</b></span><span>{hoveredPoint.operations} ops · {hoveredPoint.wins}W / {hoveredPoint.losses}L</span></div>}
      <div className="manual-tp-min-legend"><span><i className="manual-tp-min-legend-curve" /> Balance mínimo alcanzado</span><span><i className="manual-tp-min-legend-optimum" /> Mejor piso {floorPoint?.targetPercent.toFixed(2) ?? '—'}%</span><span><i className="manual-tp-min-legend-active" /> TP actual {activeTarget.toFixed(2)}% · arrastra</span><small>Solo {symbol} · misma ventana Back</small></div>
    </div> : <p className="manual-balance-message">Preparando la curva de mínimo balance de {symbol}.</p>}
  </section>;
}

type ManualForwardCutMarker = 'start' | 'boundary';

const ManualForwardCutIndicator = memo(function ManualForwardCutIndicator({
  bars,
  startIndex,
  cutIndex,
  lastIndex,
  minimumStartIndex,
  minimumSegmentBars,
  width,
  height,
  barSpacing,
  indexAtClientX,
  timeToCoordinate,
  onCommit,
  onReset,
}: {
  bars: Array<{ time: number }>;
  startIndex: number;
  cutIndex: number;
  lastIndex: number;
  minimumStartIndex: number;
  minimumSegmentBars: number;
  width: number;
  height: number;
  barSpacing: number;
  indexAtClientX: (clientX: number) => number | null;
  timeToCoordinate: (time: number) => number | null;
  onCommit: (marker: ManualForwardCutMarker, time: number) => void;
  onReset: (marker: ManualForwardCutMarker) => void;
}) {
  const [drag, setDrag] = useState<{ marker: ManualForwardCutMarker; index: number } | null>(null);
  const visualStartIndex = drag?.marker === 'start'
    ? Math.max(minimumStartIndex, Math.min(cutIndex - minimumSegmentBars, drag.index))
    : startIndex;
  const visualCutIndex = drag?.marker === 'boundary'
    ? Math.max(visualStartIndex + minimumSegmentBars, Math.min(lastIndex, drag.index))
    : cutIndex;
  const startTime = Number(bars[visualStartIndex]?.time ?? 0);
  const cutTime = Number(bars[visualCutIndex]?.time ?? 0);
  const finishTime = Number(bars[lastIndex]?.time ?? 0);
  const startX = startTime ? timeToCoordinate(startTime) : null;
  const cutX = cutTime ? timeToCoordinate(cutTime) : null;
  const finishX = finishTime ? timeToCoordinate(finishTime) : null;
  if (startX == null || cutX == null || finishX == null) return null;
  const spacing = Math.max(1, barSpacing);
  const calibrationLeft = Math.max(0, Math.min(width, startX));
  const calibrationRight = Math.max(calibrationLeft, Math.min(width, cutX));
  const forwardLeft = Math.max(0, Math.min(width, cutX));
  const forwardRight = Math.max(forwardLeft, Math.min(width, finishX + (Math.abs(finishX - cutX) < 1 ? 0 : spacing / 2)));
  const labelX = (x: number, labelWidth: number) => Math.max(4, Math.min(width - labelWidth - 4, x + 7));
  const startLabelX = labelX(startX, 110);
  const finishBackLabelX = labelX(cutX, 116);
  const startForwardLabelX = labelX(cutX, 112);
  const finishForwardLabelX = labelX(finishX, 116);

  const markerIndex = (clientX: number, marker: ManualForwardCutMarker) => {
    const pointerIndex = indexAtClientX(clientX);
    if (pointerIndex == null) return null;
    const minimum = marker === 'start' ? minimumStartIndex : startIndex + minimumSegmentBars;
    const maximum = marker === 'start' ? cutIndex - minimumSegmentBars : lastIndex;
    return Math.max(minimum, Math.min(maximum, pointerIndex));
  };
  const beginDrag = (event: PointerEvent<SVGLineElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const marker = event.currentTarget.dataset.cutHandle === 'boundary' ? 'boundary' : 'start';
    const index = markerIndex(event.clientX, marker);
    if (index == null) return;
    setDrag({ marker, index });
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const moveDrag = (event: PointerEvent<SVGGElement>) => {
    if (!drag) return;
    event.preventDefault();
    event.stopPropagation();
    const index = markerIndex(event.clientX, drag.marker);
    if (index != null && index !== drag.index) setDrag({ ...drag, index });
  };
  const finishDrag = (event: PointerEvent<SVGGElement>, cancel = false) => {
    if (!drag) return;
    event.preventDefault();
    event.stopPropagation();
    const index = cancel ? null : markerIndex(event.clientX, drag.marker);
    const time = index == null ? null : Number(bars[index]?.time ?? 0);
    if (time != null) onCommit(drag.marker, time);
    setDrag(null);
  };

  return <g className="manual-forward-cut-indicator" onPointerMove={moveDrag} onPointerUp={event => finishDrag(event)} onPointerCancel={event => finishDrag(event, true)}>
    <rect x={calibrationLeft} y="0" width={Math.max(0, calibrationRight - calibrationLeft)} height={height} className="manual-forward-snapshot-highlight" />
    <rect x={forwardLeft} y="0" width={Math.max(0, forwardRight - forwardLeft)} height={height} className="manual-forward-window-highlight" />
    <line x1={startX} y1="0" x2={startX} y2={height} className="manual-forward-start-line" pointerEvents="none" />
    <line x1={startX} y1="0" x2={startX} y2={height} className="manual-forward-cut-handle manual-forward-start-handle" data-cut-handle="start" style={{ pointerEvents: 'stroke', cursor: 'ew-resize' }} onPointerDown={beginDrag} onDoubleClick={event => { event.stopPropagation(); onReset('start'); }} />
    <line x1={cutX} y1="0" x2={cutX} y2={height} className="manual-forward-cut-line" pointerEvents="none" />
    <line x1={cutX} y1="0" x2={cutX} y2={height} className="manual-forward-cut-handle manual-forward-finish-handle" data-cut-handle="boundary" style={{ pointerEvents: 'stroke', cursor: 'ew-resize' }} onPointerDown={beginDrag} onDoubleClick={event => { event.stopPropagation(); onReset('boundary'); }} />
    <line x1={cutX} y1="0" x2={cutX} y2={height} className="manual-forward-forward-start-line" pointerEvents="none" />
    <line x1={finishX} y1="0" x2={finishX} y2={height} className="manual-forward-forward-finish-line" pointerEvents="none" />
    <line x1={finishX} y1="0" x2={finishX} y2={height} className="manual-forward-cut-handle manual-forward-forward-finish-handle" pointerEvents="none" />
    <rect x={startLabelX} y="38" width="110" height="19" rx="4" className="manual-forward-start-label-bg" pointerEvents="none" />
    <text x={startLabelX + 6} y="51" className="manual-forward-start-label" pointerEvents="none">START · BACK</text>
    <rect x={finishBackLabelX} y="61" width="116" height="19" rx="4" className="manual-forward-cut-label-bg" pointerEvents="none" />
    <text x={finishBackLabelX + 6} y="74" className="manual-forward-cut-label" pointerEvents="none">FINISH · BACK</text>
    <rect x={startForwardLabelX} y="84" width="112" height="19" rx="4" className="manual-forward-forward-start-label-bg" pointerEvents="none" />
    <text x={startForwardLabelX + 6} y="97" className="manual-forward-forward-start-label" pointerEvents="none">START · FWD.</text>
    <rect x={finishForwardLabelX} y="107" width="116" height="19" rx="4" className="manual-forward-forward-finish-label-bg" pointerEvents="none" />
    <text x={finishForwardLabelX + 6} y="120" className="manual-forward-forward-finish-label" pointerEvents="none">FINISH · FWD.</text>
  </g>;
});

const INITIAL_CONTEXT_BARS = 180;
const MAX_CHART_HISTORY_SECONDS = 2 * 86400;
const FIXED_BINANCE_STOP_PERCENT = 1.00;
const DEFAULT_MANUAL_TRACKER_STOP_PERCENT = 0.20;
const DEFAULT_MANUAL_TRACKER_TARGET_PERCENT = 0.40;
const FIXED_BINANCE_TARGET_PERCENT = 1;
// Safe Binance validation profile: use the smallest permitted exposure and
// the lowest leverage. This keeps margin equal to the symbol minimum notional.
const BINANCE_MIN_OPERATION_LEVERAGE = 1;
const BINANCE_MARGIN_RESERVE_USDT = 1;
type BinanceSizingMode = 'minimum' | 'maximum';
type ViewportSnapshot = { bars: number; futureBars: number; yBelow: number; yAbove: number };
type OhlcHover = { time: UTCTimestamp; open: number; high: number; low: number; close: number; x: number; y: number };
type ReplayState = { active: boolean; running: boolean; cursor: number; total: number; start: number };
const ENTRY_VIEWPORT_DEFAULTS: ViewportSnapshot = { bars: WALK_FORWARD_ENTRY_BARS, futureBars: 0, yBelow: 14, yAbove: 11 };
function renderBars(bars: Array<{ time: UTCTimestamp; open: number; high: number; low: number; close: number }>, max: number) {
  return bars.slice(-max);
}
function resolveOhlcHover(param: any, series: any, bars: Array<{ time: UTCTimestamp; open: number; high: number; low: number; close: number }>): OhlcHover | null {
  if (!param?.point) return null;
  const seriesBar = param.seriesData?.get(series) as { time?: UTCTimestamp; open?: number; high?: number; low?: number; close?: number } | undefined;
  const logicalIndex = Number.isFinite(Number(param.logical)) ? Math.round(Number(param.logical)) : -1;
  const bar = seriesBar ?? (logicalIndex >= 0 ? bars[logicalIndex] : undefined) ?? (param.time ? bars.find(item => Number(item.time) === Number(param.time)) : undefined);
  if (!bar || bar.time == null || bar.open == null || bar.high == null || bar.low == null || bar.close == null) return null;
  return { time: bar.time, open: Number(bar.open), high: Number(bar.high), low: Number(bar.low), close: Number(bar.close), x: Number(param.point.x), y: Number(param.point.y) };
}
function applyDefaultChartViewport(chart: ReturnType<typeof createChart>, data: Array<{ close: number }>, visibleBars: number, futureBars = 20, yBelow = 15, yAbove = 10) {
  if (!data.length) return;
  const lastIndex = data.length - 1;
  chart.timeScale().setVisibleLogicalRange({
    from: Math.max(0, lastIndex - Math.max(0, Math.min(visibleBars - futureBars, data.length)) + 1),
    to: lastIndex + futureBars,
  });
  const close = Number(data[lastIndex].close);
  if (Number.isFinite(close) && close > 0) {
    chart.priceScale('right').setVisibleRange({ from: close * (1 - yBelow / 100), to: close * (1 + yAbove / 100) });
  }
}
function zoomChartOnWheel(chart: ReturnType<typeof createChart>, event: WheelEvent) {
  // Trackpad vertical scrolling behaves like CAD/3D zoom: a fixed step,
  // synchronized X/Y scaling, anchored at the pointer. Keep horizontal
  // two-finger movement available to the chart's native scroll.
  if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || event.deltaY === 0) return;
  const logical = chart.timeScale().getVisibleLogicalRange();
  const price = chart.priceScale('right').getVisibleRange();
  if (!logical || !price) return;
  event.preventDefault();
  event.stopPropagation();
  const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
  const xRatio = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
  const yRatio = Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height));
  // Small fixed steps make trackpad wheel zoom feel controlled instead of
  // jumping several viewport widths with one gesture.
  const factor = event.deltaY < 0 ? 0.96 : 1.04;
  const xAnchor = logical.from + (logical.to - logical.from) * xRatio;
  const yAnchor = price.to - (price.to - price.from) * yRatio;
  const nextLogicalSpan = Math.max(2, (logical.to - logical.from) * factor);
  const nextPriceSpan = Math.max(Number.EPSILON, (price.to - price.from) * factor);
  chart.timeScale().setVisibleLogicalRange({
    from: xAnchor - nextLogicalSpan * xRatio,
    to: xAnchor + nextLogicalSpan * (1 - xRatio),
  });
  chart.priceScale('right').setVisibleRange({
    from: yAnchor - nextPriceSpan * (1 - yRatio),
    to: yAnchor + nextPriceSpan * yRatio,
  });
}
function getChartViewportSnapshot(chart: ReturnType<typeof createChart>, data: Array<{ close: number }>) {
  const logicalRange = chart.timeScale().getVisibleLogicalRange();
  const priceRange = chart.priceScale('right').getVisibleRange();
  const lastIndex = data.length - 1;
  const close = Number(data[lastIndex]?.close);
  if (!logicalRange || !priceRange || lastIndex < 0 || !Number.isFinite(close) || close <= 0) return null;
  return {
    bars: Math.max(1, Math.round(Number(logicalRange.to) - Number(logicalRange.from))),
    futureBars: Math.max(0, Math.round(Number(logicalRange.to) - lastIndex)),
    yBelow: Math.max(0, Math.round((close - Number(priceRange.from)) / close * 100)),
    yAbove: Math.max(0, Math.round((Number(priceRange.to) - close) / close * 100)),
  };
}
function upsertLatestClose(points: Array<{ time: UTCTimestamp; close: number }>, bar: LiveBar) {
  const last = points[points.length - 1];
  if (last?.time === bar.time) last.close = bar.close;
  else if (!last || bar.time > last.time) points.push({ time: bar.time, close: bar.close });
}

function trimRollingBars<T extends { time: number }>(bars: T[]) {
  const cutoff = Math.floor(Date.now() / 1000) - MAX_CHART_HISTORY_SECONDS;
  let low = 0;
  let high = bars.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (Number(bars[middle].time) < cutoff) low = middle + 1;
    else high = middle;
  }
  if (low > 0) bars.splice(0, low);
}

function updateHeikinAshiTail(rawBars: LiveBar[], transformed: LiveBar[]) {
  const last = rawBars[rawBars.length - 1];
  if (!last) return null;
  const transformedLast = transformed[transformed.length - 1];
  if (transformedLast?.time === last.time) {
    transformed[transformed.length - 1] = calculateHeikinAshiBar(last, transformed[transformed.length - 2]);
    return transformed[transformed.length - 1];
  }
  if (rawBars.length === transformed.length + 1 && transformedLast?.time === rawBars[rawBars.length - 2]?.time) {
    const next = calculateHeikinAshiBar(last, transformedLast);
    transformed.push(next);
    return next;
  }
  const rebuilt = calculateHeikinAshi(rawBars) as LiveBar[];
  transformed.splice(0, transformed.length, ...rebuilt);
  return transformed[transformed.length - 1] ?? null;
}

type LiveBar = { time: UTCTimestamp; open: number; high: number; low: number; close: number };
type BinanceLivePrice = { symbol: string; price: number; time: number; receivedAt: number; source?: string };
type EventConditionField = 'price.close' | 'price.open' | 'price.high' | 'price.low' | 'ssl.direction' | 'ssl.up' | 'ssl.down' | 'rsi.value' | 'tracker.h2' | 'tracker.h1' | 'tracker.l1' | 'tracker.l2';
type EventConditionOperator = 'equals' | 'not_equals' | 'less_than' | 'less_or_equal' | 'greater_than' | 'greater_or_equal' | 'crosses_above' | 'crosses_below';
type EventCondition = { field: EventConditionField; operator: EventConditionOperator; value: number | string };
type ChartEventRule = { id: string; symbol: string; name: string; logic: 'AND' | 'OR'; conditions: EventCondition[]; color: string; enabled: boolean; source: 'manual' | 'ai' };
type ChartEventOccurrence = { id: string; ruleId: string; symbol: string; timestamp: number; price: number; title: string; description: string; color: string };

function eventFieldValue(field: EventConditionField, bar: LiveBar, ssl: ReturnType<typeof calculateSslChannel>, rsi: Array<number | null>, tracker: ReturnType<typeof calculateTrackerLevels>, index: number): number | string | null {
  if (field === 'price.close') return bar.close; if (field === 'price.open') return bar.open; if (field === 'price.high') return bar.high; if (field === 'price.low') return bar.low;
  if (field === 'ssl.direction') return ssl.bullish[index] ? 'positive' : 'negative'; if (field === 'ssl.up') return ssl.up[index]; if (field === 'ssl.down') return ssl.down[index]; if (field === 'rsi.value') return rsi[index];
  const level = field.split('.')[1] as 'h2' | 'h1' | 'l1' | 'l2'; return tracker[index]?.[level] ?? null;
}
function eventOperand(value: number | string, bar: LiveBar, ssl: ReturnType<typeof calculateSslChannel>, rsi: Array<number | null>, tracker: ReturnType<typeof calculateTrackerLevels>, index: number) {
  if (typeof value === 'string' && EVENT_FIELDS.some(([field]) => field === value)) return eventFieldValue(value as EventConditionField, bar, ssl, rsi, tracker, index);
  return typeof value === 'number' ? value : Number(value);
}
function eventConditionMatches(condition: EventCondition, bar: LiveBar, previous: LiveBar | undefined, ssl: ReturnType<typeof calculateSslChannel>, rsi: Array<number | null>, tracker: ReturnType<typeof calculateTrackerLevels>, index: number) {
  const current = eventFieldValue(condition.field, bar, ssl, rsi, tracker, index); const previousValue = previous ? eventFieldValue(condition.field, previous, ssl, rsi, tracker, Math.max(0, index - 1)) : null; const target = eventOperand(condition.value, bar, ssl, rsi, tracker, index);
  if (current === null || target === null || (typeof current === 'number' && !Number.isFinite(current)) || (typeof target === 'number' && !Number.isFinite(target))) return false;
  if (condition.field === 'ssl.direction') { const left = String(current).toLowerCase(); const right = String(target).toLowerCase(); return condition.operator === 'equals' ? left === right : condition.operator === 'not_equals' ? left !== right : false; }
  const left = Number(current); const right = Number(target); if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  if (condition.operator === 'less_than') return left < right; if (condition.operator === 'less_or_equal') return left <= right; if (condition.operator === 'greater_than') return left > right; if (condition.operator === 'greater_or_equal') return left >= right; if (condition.operator === 'equals') return left === right; if (condition.operator === 'not_equals') return left !== right;
  const before = previousValue === null ? left : Number(previousValue); if (!Number.isFinite(before)) return false; return condition.operator === 'crosses_above' ? before <= right && left > right : before >= right && left < right;
}

const EVENT_FIELDS: Array<[EventConditionField, string]> = [['price.close', 'Precio cierre'], ['price.open', 'Precio apertura'], ['price.high', 'Máximo'], ['price.low', 'Mínimo'], ['ssl.direction', 'SSL dirección'], ['ssl.up', 'SSL arriba'], ['ssl.down', 'SSL abajo'], ['rsi.value', 'RSI'], ['tracker.h2', 'Tracker H2'], ['tracker.h1', 'Tracker H1'], ['tracker.l1', 'Tracker L1'], ['tracker.l2', 'Tracker L2']];
const EVENT_OPERATORS: Array<[EventConditionOperator, string]> = [['less_than', '< menor que'], ['less_or_equal', '≤ menor/igual'], ['greater_than', '> mayor que'], ['greater_or_equal', '≥ mayor/igual'], ['equals', '= igual'], ['not_equals', '≠ distinto'], ['crosses_above', 'cruza arriba'], ['crosses_below', 'cruza abajo']];

function EventMarkersPanel({ activeSymbol, apiUrl, accessToken, rules, occurrences, onChange, onDeleteOccurrence, onClose }: { activeSymbol: string; apiUrl: string; accessToken: string | null; rules: ChartEventRule[]; occurrences: ChartEventOccurrence[]; onChange: (rules: ChartEventRule[]) => void; onDeleteOccurrence: (id: string) => void; onClose: () => void }) {
  const [name, setName] = useState('Condición de mercado'); const [field, setField] = useState<EventConditionField>('ssl.direction'); const [operator, setOperator] = useState<EventConditionOperator>('equals'); const [value, setValue] = useState('negative'); const [color, setColor] = useState('#f5b84b'); const [busy, setBusy] = useState(false); const [message, setMessage] = useState('');
  const addRule = (rule: ChartEventRule) => onChange([...rules.filter(item => item.id !== rule.id), rule]);
  const toggleRule = (rule: ChartEventRule) => addRule({ ...rule, enabled: !rule.enabled });
  const disableAiRules = () => onChange(rules.map(rule => rule.symbol === activeSymbol && rule.source === 'ai' ? { ...rule, enabled: false } : rule));
  const deleteRule = (rule: ChartEventRule) => { onChange(rules.filter(item => item.id !== rule.id)); onDeleteOccurrence(rule.id); };
  const addManual = () => { if (!name.trim() || !value.trim()) return; addRule({ id: `rule-${Date.now()}`, symbol: activeSymbol, name: name.trim(), logic: 'AND', conditions: [{ field, operator, value: field === 'ssl.direction' ? value.trim().toLowerCase() : Number(value) }], color, enabled: true, source: 'manual' }); setMessage('Regla guardada. Se dibujará un marcador cuando cambie de falso a verdadero.'); };
  const askAi = async () => { if (!accessToken) return; setBusy(true); setMessage('La IA está leyendo el contexto de mercado…'); try { const response = await fetch(`${apiUrl}/agent/chat`, { method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ prompt: `Para ${activeSymbol}, crea hasta 5 reglas de eventos para evaluar con el contexto actual. Una regla debe dispararse por transición de falso a verdadero, no por hora. Condiciones flexibles como SSL negativo, precio menor que un nivel, RSI o Tracker. Devuelve SOLO JSON array válido, sin markdown: [{"name":"...","logic":"AND|OR","conditions":[{"field":"price.close|price.open|price.high|price.low|ssl.direction|ssl.up|ssl.down|rsi.value|tracker.h2|tracker.h1|tracker.l1|tracker.l2","operator":"equals|not_equals|less_than|less_or_equal|greater_than|greater_or_equal|crosses_above|crosses_below","value":"negative|positive|número|otro campo"}],"color":"#hex"}]. No inventes timestamps.` }) }); const payload = await response.json() as { content?: string; detail?: string }; if (!response.ok) throw new Error(payload.detail ?? 'La IA no respondió.'); const raw = payload.content?.match(/\[[\s\S]*\]/)?.[0]; const proposed = raw ? JSON.parse(raw) as Array<{ name?: string; logic?: 'AND' | 'OR'; conditions?: EventCondition[]; color?: string }> : []; const parsed = proposed.flatMap((item, index) => { const conditions = Array.isArray(item.conditions) ? item.conditions.filter(condition => EVENT_FIELDS.some(([key]) => key === condition.field) && EVENT_OPERATORS.some(([key]) => key === condition.operator) && condition.value !== undefined).slice(0, 5) : []; return item.name && conditions.length ? [{ id: `ai-rule-${Date.now()}-${index}`, symbol: activeSymbol, name: item.name.slice(0, 80), logic: item.logic === 'OR' ? 'OR' as const : 'AND' as const, conditions, color: /^#[0-9a-f]{6}$/i.test(item.color ?? '') ? item.color as string : '#a78bfa', enabled: true, source: 'ai' as const }] : []; }); if (!parsed.length) throw new Error('La IA no devolvió reglas válidas.'); onChange([...rules, ...parsed]); setMessage(`${parsed.length} regla(s) IA agregada(s).`); } catch (error) { setMessage(error instanceof Error ? error.message : 'No se pudieron crear reglas con IA.'); } finally { setBusy(false); } };
  const symbolRules = rules.filter(rule => rule.symbol === activeSymbol); const symbolOccurrences = occurrences.filter(event => event.symbol === activeSymbol).slice(-20);
  return <div className="event-markers-backdrop" role="presentation" onClick={onClose}><section className="event-markers-panel" role="dialog" aria-modal="true" aria-label="Eventos condicionales" onClick={event => event.stopPropagation()}><div className="event-markers-head"><div><span className="positions-kicker">CHART · EVENTOS</span><h2>Eventos condicionales · {activeSymbol}</h2></div><button type="button" onClick={onClose} aria-label="Cerrar">×</button></div><p className="event-markers-help">Crea reglas con la información presente: SSL negativo, precio bajo un nivel, RSI o Tracker. El marcador aparece solo cuando la condición cruza a verdadera.</p><div className="event-markers-form"><label>Nombre<input value={name} onChange={event => setName(event.target.value)} /></label><label>Campo<select value={field} onChange={event => { const next = event.target.value as EventConditionField; setField(next); if (next === 'ssl.direction') setValue('negative'); }}>{EVENT_FIELDS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label><label>Operador<select value={operator} onChange={event => setOperator(event.target.value as EventConditionOperator)}>{EVENT_OPERATORS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label><label>Valor<input value={value} onChange={event => setValue(event.target.value)} placeholder="Ej. 0.235 o negative" /></label><label>Color<input type="color" value={color} onChange={event => setColor(event.target.value)} /></label><button type="button" onClick={addManual}>Agregar regla</button><button type="button" className="event-markers-ai" onClick={() => void askAi()} disabled={busy || !accessToken}>{busy ? 'Analizando…' : 'Proponer reglas con IA'}</button></div>{message && <p className="event-markers-message">{message}</p>}<div className="event-markers-list">{symbolRules.map(rule => <div key={rule.id} className="event-marker-row"><span style={{ color: rule.color }}>◆</span><strong>{rule.name}</strong><small>{rule.conditions.map(condition => `${condition.field} ${condition.operator} ${condition.value}`).join(` ${rule.logic} `)} · {rule.source === 'ai' ? 'IA' : 'Manual'}</small><button type="button" onClick={() => onChange(rules.filter(item => item.id !== rule.id))} aria-label={`Eliminar ${rule.name}`}>×</button></div>)}{symbolOccurrences.map(event => <div key={event.id} className="event-marker-row"><span style={{ color: event.color }}>●</span><time>{new Date(event.timestamp * 1000).toLocaleString('es-MX')}</time><strong>{event.title}</strong><small>{event.description}</small><button type="button" onClick={() => onDeleteOccurrence(event.id)} aria-label="Eliminar marcador">×</button></div>)}</div></section></div>;
}

type TradingChatMessage = { role: 'user' | 'assistant'; content: string };
function TradingAgentChat({ activeSymbol, interval, apiUrl, accessToken }: { activeSymbol: string; interval: string; apiUrl: string; accessToken: string | null }) {
  const [open, setOpen] = useState(false); const [input, setInput] = useState(''); const [loading, setLoading] = useState(false); const [conversationId, setConversationId] = useState<string | null>(() => localStorage.getItem('helloworld-agent-conversation')); const [messages, setMessages] = useState<TradingChatMessage[]>([]); const [error, setError] = useState('');
  const send = async () => { const prompt = input.trim(); if (!prompt || loading || !accessToken) return; setInput(''); setError(''); setMessages(current => [...current, { role: 'user', content: prompt }]); setLoading(true); try { const response = await fetch(`${apiUrl}/agent/chat`, { method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ prompt: `[Contexto de trading actual: símbolo ${activeSymbol}, intervalo ${interval}. Usa las herramientas de lectura disponibles antes de responder si hace falta.]\n${prompt}`, conversation_id: conversationId }) }); const payload = await response.json() as { conversationId?: string; content?: string; detail?: string; confirmation?: unknown }; if (!response.ok) throw new Error(payload.detail ?? 'La IA no respondió.'); if (payload.conversationId) { setConversationId(payload.conversationId); localStorage.setItem('helloworld-agent-conversation', payload.conversationId); } setMessages(current => [...current, { role: 'assistant', content: payload.content || (payload.confirmation ? 'Preparé una acción. Revisa la confirmación en el flujo de operaciones.' : 'No recibí contenido.') }]); } catch (reason) { setError(reason instanceof Error ? reason.message : 'No se pudo conectar con la IA.'); } finally { setLoading(false); } };
  return <><button className="trading-agent-launcher" type="button" onClick={() => setOpen(true)} aria-label="Abrir asistente de trading" title="Asistente de trading">✦</button>{open && <div className="trading-agent-backdrop" role="presentation" onClick={() => setOpen(false)}><section className="trading-agent-panel" role="dialog" aria-modal="true" aria-label="Asistente de trading" onClick={event => event.stopPropagation()}><div className="trading-agent-head"><div><span className="positions-kicker">GM-AGENT · TRADING</span><h2>Asistente · {activeSymbol}</h2><small>Contexto {interval} · backtest, precio, SSL, RSI y Tracker</small></div><button type="button" onClick={() => setOpen(false)} aria-label="Cerrar">×</button></div><div className="trading-agent-messages">{messages.length === 0 && <p className="trading-agent-empty">Pregúntame por el contexto actual, una regla, una operación paper o un backtest de 7 días.</p>}{messages.map((message, index) => <div key={`${message.role}-${index}`} className={`trading-agent-message ${message.role}`}><b>{message.role === 'user' ? 'Tú' : 'GM Agent'}</b><p>{message.content}</p></div>)}{loading && <p className="trading-agent-loading">Analizando contexto…</p>}</div>{error && <p className="event-markers-message">{error}</p>}<form className="trading-agent-form" onSubmit={event => { event.preventDefault(); void send(); }}><input value={input} onChange={event => setInput(event.target.value)} placeholder="Pregúntale a la IA…" disabled={loading || !accessToken} aria-label="Mensaje para el asistente" /><button type="submit" disabled={loading || !input.trim() || !accessToken}>{loading ? '…' : 'Enviar'}</button></form></section></div>}</>;
}
function mergeBars(existing: LiveBar[], incoming: LiveBar[]) {
  const lastExistingTime = Number(existing[existing.length - 1]?.time ?? -Infinity);
  if (incoming.length > 0 && Number(incoming[0].time) > lastExistingTime) {
    for (const bar of incoming) if (Number(bar.time) > lastExistingTime) existing.push(bar);
    return existing;
  }
  const byTime = new Map<number, LiveBar>();
  existing.forEach(bar => byTime.set(Number(bar.time), bar));
  incoming.forEach(bar => byTime.set(Number(bar.time), bar));
  return [...byTime.values()].sort((left, right) => Number(left.time) - Number(right.time));
}

function createBinanceKlineStream(symbol: string, interval: string) {
  void interval; // The gateway sends one shared multiplexed symbol feed.
  type Subscriber = { handler: ((event: MessageEvent) => void) | null; backlog: MessageEvent[] };
  type Entry = { subscribers: Set<Subscriber>; socket: WebSocket | null; reconnectTimer: number | null; delay: number; stopped: boolean };
  const registry = binanceMarketStreams;
  let entry = registry.get(symbol);
  if (!entry) {
    entry = { subscribers: new Set(), socket: null, reconnectTimer: null, delay: 1000, stopped: false };
    registry.set(symbol, entry);
  }
  const shared = entry;
  const subscriber: Subscriber = { handler: null, backlog: [] };
  shared.subscribers.add(subscriber);
  const connect = () => {
    if (shared.stopped || shared.subscribers.size === 0) return;
    const socket = new WebSocket(`${marketWsUrl}/market/binance/stream/${encodeURIComponent(symbol)}`);
    shared.socket = socket;
    socket.onopen = () => { shared.delay = 1000; };
    socket.onmessage = event => shared.subscribers.forEach(target => {
      if (target.handler) target.handler(event);
      else {
        target.backlog.push(event);
        if (target.backlog.length > 8) target.backlog.shift();
      }
    });
    socket.onerror = () => socket.close();
    socket.onclose = () => {
      if (shared.socket === socket) shared.socket = null;
      if (shared.stopped || shared.subscribers.size === 0) return;
      shared.reconnectTimer = window.setTimeout(connect, shared.delay);
      shared.delay = Math.min(shared.delay * 2, 30_000);
    };
  };
  if (!shared.socket && shared.reconnectTimer === null) connect();
  return {
    set onmessage(handler: (event: MessageEvent) => void) {
      subscriber.handler = handler;
      subscriber.backlog.splice(0).forEach(event => handler(event));
    },
    close() {
      shared.subscribers.delete(subscriber);
      if (shared.subscribers.size > 0) return;
      shared.stopped = true;
      if (shared.reconnectTimer !== null) window.clearTimeout(shared.reconnectTimer);
      shared.socket?.close();
      shared.socket = null;
      registry.delete(symbol);
    },
  };
}

type BinanceMarketStreamEntry = { subscribers: Set<{ handler: ((event: MessageEvent) => void) | null; backlog: MessageEvent[] }>; socket: WebSocket | null; reconnectTimer: number | null; delay: number; stopped: boolean };
const binanceMarketStreams = new Map<string, BinanceMarketStreamEntry>();

type BinanceAccountStreamSubscriber = { onAccount: (account: BinanceAccount) => void; onIntents?: (intents: unknown) => void };
type BinanceAccountStreamEntry = {
  subscribers: Set<BinanceAccountStreamSubscriber>;
  latestAccount?: BinanceAccount;
  latestIntents?: unknown;
  close: () => void;
};
const binanceAccountStreams = new Map<string, BinanceAccountStreamEntry>();

function createBinanceAccountStream(accessToken: string, onAccount: (account: BinanceAccount) => void, onIntents?: (intents: unknown) => void) {
  let entry = binanceAccountStreams.get(accessToken);
  let startStream: (() => void) | null = null;
  if (!entry) {
    const subscribers = new Set<BinanceAccountStreamSubscriber>();
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let watchdogTimer: number | null = null;
    let lastMessageAt = Date.now();
    let stopped = false;
    let delay = 1000;
    const connect = () => {
      if (stopped) return;
      socket = new WebSocket(`${marketWsUrl}/trading/binance/stream?access_token=${encodeURIComponent(accessToken)}`);
      lastMessageAt = Date.now();
      socket.onopen = () => { delay = 1000; };
      socket.onmessage = event => {
        lastMessageAt = Date.now();
        try {
          const payload = JSON.parse(event.data) as { type?: string; snapshot?: BinanceAccount; execution_intents?: unknown };
          if (payload.snapshot) entry!.latestAccount = payload.snapshot;
          if (payload.execution_intents) entry!.latestIntents = payload.execution_intents;
          subscribers.forEach(subscriber => {
            if (payload.snapshot) subscriber.onAccount(payload.snapshot);
            if (payload.execution_intents) subscriber.onIntents?.(payload.execution_intents);
          });
        } catch { /* Ignore malformed frames and keep the stream alive. */ }
      };
      socket.onerror = () => socket?.close();
      socket.onclose = () => {
        socket = null;
        if (stopped || subscribers.size === 0) return;
        reconnectTimer = window.setTimeout(connect, delay);
        delay = Math.min(delay * 2, 30_000);
      };
      if (watchdogTimer === null) {
        watchdogTimer = window.setInterval(() => {
          if (socket && Date.now() - lastMessageAt > 35_000) socket.close();
        }, 5_000);
      }
    };
    entry = {
      subscribers,
      close: () => { stopped = true; if (reconnectTimer !== null) window.clearTimeout(reconnectTimer); if (watchdogTimer !== null) window.clearInterval(watchdogTimer); socket?.close(); socket = null; binanceAccountStreams.delete(accessToken); },
    };
    binanceAccountStreams.set(accessToken, entry);
    startStream = connect;
  }
  const subscriber = { onAccount, onIntents };
  entry.subscribers.add(subscriber);
  // The shared socket may already have received the initial snapshot before
  // this component mounted. Replay it synchronously so tables/cards never
  // disagree about the same live Binance account.
  if (entry.latestAccount) onAccount(entry.latestAccount);
  if (entry.latestIntents) onIntents?.(entry.latestIntents);
  // Start only after the first subscriber is registered, avoiding a race
  // where a very fast snapshot arrives before there is a listener.
  startStream?.();
  return () => {
    entry?.subscribers.delete(subscriber);
    if (entry && entry.subscribers.size === 0) entry.close();
  };
}

// Broker contract limits used by paper trading until live symbol metadata is
// available. The effective paper leverage is always the lower of the Lab
// recommendation and this broker/symbol limit.
const SYMBOL_MAX_LEVERAGE: Record<string, number> = {
  'binance:BTCUSDT': 125, 'binance:ETHUSDT': 100, 'binance:BNBUSDT': 75,
  'binance:SOLUSDT': 100, 'binance:XRPUSDT': 75, 'binance:DOGEUSDT': 75,
  'ctrader:AUDUSD': 30, 'ctrader:XAUUSD': 20, 'ctrader:XAGUSD': 20,
};

function maxLeverageFor(broker: 'binance' | 'ctrader', symbol: string) {
  return SYMBOL_MAX_LEVERAGE[`${broker}:${symbol}`] ?? (broker === 'binance' ? 20 : 10);
}

function formatPaperPrice(price: number) {
  const absolute = Math.abs(price);
  if (absolute > 0 && absolute < 0.001) {
    return price.toExponential(4).replace(/\.?(\d*?[1-9])0+e/, '$1e').replace(/e([+-])0+(\d+)/, 'e$1$2');
  }
  const decimals = absolute >= 1000 ? 2 : absolute >= 1 ? 5 : 8;
  return price.toFixed(decimals).replace(/\.?0+$/, '');
}

function formatBinanceUpdateTime(value?: string | null) {
  if (!value) return '—';
  const updated = new Date(value);
  if (!Number.isFinite(updated.getTime())) return '—';
  const seconds = Math.max(0, Math.floor((Date.now() - updated.getTime()) / 1000));
  const time = updated.toLocaleTimeString('es-MX', { timeZone: 'America/Cancun' });
  if (seconds < 60) return `${time} · hace ${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${time} · hace ${minutes} min`;
}

type BinanceSymbolRules = { price_precision: number; quantity_precision: number; tick_size: number; step_size: number; min_qty: number; min_notional: number };
function roundToBinance(value: number, step: number, precision: number) {
  if (!Number.isFinite(value)) return 0;
  const rounded = step > 0 ? Math.floor((value + step * 1e-9) / step) * step : value;
  return Number(rounded.toFixed(Math.max(0, precision)));
}
function roundUpToBinance(value: number, step: number, precision: number) {
  if (!Number.isFinite(value)) return 0;
  const rounded = step > 0 ? Math.ceil((value - step * 1e-9) / step) * step : value;
  return Number(rounded.toFixed(Math.max(0, precision)));
}

type CTraderCandleRow = { timestamp: number; low: number; delta_open: number; delta_high: number; delta_close: number };
function parseCTraderCandles(payload: unknown): Array<{ time: UTCTimestamp; open: number; high: number; low: number; close: number }> {
  const rows = (payload as { data?: CTraderCandleRow[] })?.data;
  if (!Array.isArray(rows)) return [];
  return rows.map(row => ({
    time: Math.floor(Number(row.timestamp) * 60) as UTCTimestamp,
    low: Number(row.low),
    open: Number(row.low) + Number(row.delta_open),
    high: Number(row.low) + Number(row.delta_high),
    close: Number(row.low) + Number(row.delta_close),
  })).filter(row => Number.isFinite(Number(row.time)) && Number.isFinite(row.open) && Number.isFinite(row.high) && Number.isFinite(row.low) && Number.isFinite(row.close));
}

const SESSION_TIMEZONE = 'America/Cancun';
const MARKET_SESSIONS = [
  { name: 'Tokyo', open: 18, close: 3, color: '#f59e0b' },
  { name: 'London', open: 2, close: 11, color: '#22c55e' },
  { name: 'New York', open: 7, close: 16, color: '#ef4444' },
  { name: 'Sydney', open: 16, close: 1, color: '#a855f7' },
];
const TIMEZONES = [
  ['Cancún, México', 'America/Cancun'], ['Ciudad de México', 'America/Mexico_City'], ['UTC', 'UTC'], ['Nueva York', 'America/New_York'],
  ['Chicago', 'America/Chicago'], ['Los Ángeles', 'America/Los_Angeles'], ['Londres', 'Europe/London'],
  ['Madrid', 'Europe/Madrid'], ['Tokio', 'Asia/Tokyo'], ['Sídney', 'Australia/Sydney'],
] as const;

function timeNumber(time: unknown) {
  if (typeof time === 'number') return time;
  if (time && typeof time === 'object' && 'year' in time && 'month' in time && 'day' in time) {
    const value = time as { year: number; month: number; day: number };
    return Date.UTC(value.year, value.month - 1, value.day) / 1000;
  }
  return 0;
}

function timezoneParts(timestamp: number, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(timestamp * 1000));
  return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

/**
 * Converts a wall-clock time in `timezone` to the UTC epoch used by the
 * chart. Lightweight Charts expects numeric times to always be UTC seconds;
 * passing the local hour as a timestamp shifts session lines by the zone
 * offset (for example, 07:00 becomes 13:00 in Mexico City).
 */
function timestampInTimezone(year: number, month: number, day: number, hour: number, timezone: string) {
  const wallClock = Date.UTC(year, month - 1, day, hour, 0, 0);
  const parts = timezoneParts(wallClock / 1000, timezone);
  const representedWallClock = Date.UTC(
    Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour), Number(parts.minute), Number(parts.second),
  );
  const timezoneOffset = representedWallClock - wallClock;
  return Math.round((wallClock - timezoneOffset) / 1000);
}

function chartTimeLabel(time: Time, timezone: string, detailed: boolean) {
  const options: Intl.DateTimeFormatOptions = detailed
    ? { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }
    : { hour: '2-digit', minute: '2-digit', hour12: false };
  return new Intl.DateTimeFormat('es-MX', { ...options, timeZone: timezone }).format(new Date(timeNumber(time) * 1000));
}

function sessionDateLabel(timestamp: number, timezone: string) {
  const parts = new Intl.DateTimeFormat('es-MX', {
    timeZone: timezone, weekday: 'long', day: '2-digit', month: 'short',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(timestamp * 1000));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const month = (values.month ?? '').replace('.', '').toLowerCase();
  return `${(values.weekday ?? '').toLowerCase()} ${values.hour ?? ''}:${values.minute ?? ''} ${values.day ?? ''} de ${month}`;
}

function useMobilePwa() {
  const [mobile, setMobile] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 760px), (display-mode: standalone)').matches);
  useEffect(() => {
    const query = window.matchMedia('(max-width: 760px), (display-mode: standalone)');
    const update = () => setMobile(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return mobile;
}

function MobileSheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return <div className="mobile-modal-backdrop" role="presentation" onClick={onClose}>
    <section className="mobile-sheet" role="dialog" aria-modal="true" aria-label={title} onClick={event => event.stopPropagation()}>
      <div className="mobile-sheet-head"><h2>{title}</h2><button onClick={onClose} aria-label="Cerrar">×</button></div>
      {children}
    </section>
  </div>;
}

function IndicatorSettingsModal({
  showSessions, showSevenAmMarkers, showRsi, showSsl, showTracker, showManualTracker, showWickExtensions, showMaeMfeStudy, showBalances, showBinanceAccount, showCTraderAccount, rsiPeriod, rsiLowBand, rsiHighBand, sslPeriod, trackerPeriod, wickPeriod, wickDisplayPeriod, wickMultiplier, onClose, onSessions, onSevenAmMarkers, onRsi, onSsl, onTracker, onManualTracker, onWickExtensions, onMaeMfeStudy, onBalances, onBinanceAccount, onCTraderAccount, onRsiPeriod, onRsiLowBand, onRsiHighBand, onSslPeriod, onTrackerPeriod, onWickPeriod, onWickDisplayPeriod, onWickMultiplier,
}: { showSessions: boolean; showSevenAmMarkers: boolean; showRsi: boolean; showSsl: boolean; showTracker: boolean; showManualTracker: boolean; showWickExtensions: boolean; showMaeMfeStudy: boolean; showBalances: boolean; showBinanceAccount: boolean; showCTraderAccount: boolean; rsiPeriod: number; rsiLowBand: number; rsiHighBand: number; sslPeriod: number; trackerPeriod: number; wickPeriod: number; wickDisplayPeriod: number; wickMultiplier: number; onClose: () => void; onSessions: () => void; onSevenAmMarkers: () => void; onRsi: () => void; onSsl: () => void; onTracker: () => void; onManualTracker: () => void; onWickExtensions: () => void; onMaeMfeStudy: () => void; onBalances: () => void; onBinanceAccount: () => void; onCTraderAccount: () => void; onRsiPeriod: (value: number) => void; onRsiLowBand: (value: number) => void; onRsiHighBand: (value: number) => void; onSslPeriod: (value: number) => void; onTrackerPeriod: (value: number) => void; onWickPeriod: (value: number) => void; onWickDisplayPeriod: (value: number) => void; onWickMultiplier: (value: number) => void }) {
  const row = (label: string, description: string, active: boolean, toggle: () => void, period?: number, setPeriod?: (value: number) => void, disabled = false) => <>{<div className="indicator-setting-row"><button className={`indicator-toggle ${active ? 'indicator-toggle-active' : ''}`} onClick={toggle} aria-pressed={active} disabled={disabled}><span className="indicator-check">{active ? '✓' : ''}</span><span><b>{label}</b><small>{description}</small></span></button>{period !== undefined && setPeriod && <label className="indicator-period">Periodo<input type="number" min="2" max="200" value={period} onChange={event => setPeriod(Math.max(2, Math.min(200, Number(event.target.value) || 2)))} /></label>}</div>}{label === 'Sesiones de mercado' && <div className="indicator-setting-row"><button className={`indicator-toggle ${showSevenAmMarkers ? 'indicator-toggle-active' : ''}`} onClick={onSevenAmMarkers} aria-pressed={showSevenAmMarkers}><span className="indicator-check">{showSevenAmMarkers ? '✓' : ''}</span><span><b>Marcadores 7 AM</b><small>Ventana diaria 07:20–07:35 · Cancún</small></span></button></div>}</>;
  return <div className="indicator-modal-backdrop" role="presentation" onClick={onClose}><section className="indicator-modal" role="dialog" aria-modal="true" aria-label="Indicadores" onClick={event => event.stopPropagation()}><div className="indicator-modal-head"><div><span className="eyebrow">CHART · INDICATORS</span><h2>Indicadores</h2></div><button onClick={onClose} aria-label="Cerrar">×</button></div><p className="indicator-modal-help">Activa o desactiva bloques visuales. La configuración se conserva por usuario.</p><div className="indicator-setting-group"><h3>CONTEXTO</h3>{row('Sesiones de mercado', 'Tokyo, Londres, Nueva York y Sydney', showSessions, onSessions)}</div><div className="indicator-setting-group"><h3>PRECIO</h3>{row('RSI', 'Solo marca valores fuera de las bandas', showRsi, onRsi, rsiPeriod, onRsiPeriod)}{showRsi && <div className="indicator-band-row"><label>Low band<input type="number" min="1" max="49" value={rsiLowBand} onChange={event => onRsiLowBand(Math.max(1, Math.min(49, Number(event.target.value) || 1)))} /></label><label>High band<input type="number" min="51" max="99" value={rsiHighBand} onChange={event => onRsiHighBand(Math.max(51, Math.min(99, Number(event.target.value) || 99)))} /></label></div>}{row('SSL Channel', showManualTracker ? 'Requerido mientras Tracker Manual está activo' : 'Canal dinámico sobre el precio', showSsl, onSsl, sslPeriod, onSslPeriod, showManualTracker)}{row('Extensiones de mechazo', 'Puntos Long/Short según las mechas contrarias', showWickExtensions, onWickExtensions, wickPeriod, onWickPeriod)}{showWickExtensions && <div className="indicator-band-row"><label>Velas visibles<input type="number" min="1" max="300" value={wickDisplayPeriod} onChange={event => onWickDisplayPeriod(Math.max(1, Math.min(300, Number(event.target.value) || 1)))} /></label><label>Multiplicador<input type="number" min="0" max="10" step="0.1" value={wickMultiplier} onChange={event => onWickMultiplier(Math.max(0, Math.min(10, Number(event.target.value) || 0)))} /></label><span className="indicator-modal-help">Muestra los puntos de las velas más recientes</span></div>}</div><div className="indicator-setting-group"><h3>MODOS DE TRACKER · UNO ACTIVO A LA VEZ</h3>{row('Tracker automático', 'Indicador, scanner, validación retrospectiva y worker', showTracker, onTracker)}{showTracker && <div className="indicator-band-row"><label>Periodo (N velas)<input type="number" min="4" max="20" value={trackerPeriod} onChange={event => onTrackerPeriod(Math.max(4, Math.min(20, Number(event.target.value) || 4)))} /></label><span className="indicator-modal-help">Cada vela fija sus niveles usando las N anteriores</span></div>}{row('Tracker Manual', 'Simulación independiente con N y TP configurables', showManualTracker, onManualTracker)}</div><div className="indicator-setting-group"><h3>RESEARCH</h3>{row('Estudio MAE · MFE', 'Lab, gráficas, tabla comparativa y asistente en vivo', showMaeMfeStudy, onMaeMfeStudy)}</div><div className="indicator-setting-group"><h3>CUENTAS · TARJETAS</h3>{row('Balances', 'Resumen Paper, Binance y cTrader', showBalances, onBalances)}{row('Binance · cuenta', 'Saldo, posiciones y User Stream', showBinanceAccount, onBinanceAccount)}{row('cTrader · cuenta', 'Estado de cuenta forex y símbolos', showCTraderAccount, onCTraderAccount)}</div><button className="indicator-modal-done" onClick={onClose}>Listo</button></section></div>;
}

function RiskEngineModal({ onClose }: { onClose: () => void }) {
  const [balance, setBalance] = useState(100);
  const [riskPercent, setRiskPercent] = useState(1);
  const [maePercent, setMaePercent] = useState(.2);
  const [mfePercent, setMfePercent] = useState(3);
  const [leverage, setLeverage] = useState(20);
  const [feePercent, setFeePercent] = useState(.04);
  const risk = balance * riskPercent / 100;
  const notional = maePercent > 0 ? risk / (maePercent / 100) : 0;
  const margin = leverage > 0 ? notional / leverage : 0;
  const sl = notional * maePercent / 100;
  const mfe = notional * mfePercent / 100;
  const fees = notional * feePercent / 100 * 2;
  const netWin = mfe - fees;
  const netLoss = sl + fees;
  const field = (label: string, value: number, min: number, max: number, step: number, setValue: (next: number) => void, suffix: string) => <label className="risk-engine-field"><span>{label}<b>{value.toFixed(step < 1 ? 2 : 0)}{suffix}</b></span><input type="range" min={min} max={max} step={step} value={value} onChange={event => setValue(Number(event.target.value))} /></label>;
  return <div className="risk-engine-backdrop" role="presentation" onClick={onClose}><section className="risk-engine-modal" role="dialog" aria-modal="true" aria-label="Risk Engine" onClick={event => event.stopPropagation()}><div className="risk-engine-head"><div><span className="positions-kicker">RISK ENGINE · SIMULADOR</span><h2>Relación de riesgo</h2></div><button type="button" onClick={onClose} aria-label="Cerrar">×</button></div><p className="risk-engine-help">Mueve una palanca y observa cómo cambia automáticamente toda la ecuación.</p><div className="risk-engine-controls">{field('Balance', balance, 10, 10000, 10, setBalance, ' USDT')}{field('Riesgo', riskPercent, .1, 5, .1, setRiskPercent, '%')}{field('MAE', maePercent, .05, 5, .05, setMaePercent, '%')}{field('MFE', mfePercent, .1, 20, .1, setMfePercent, '%')}{field('Leverage', leverage, 1, 125, 1, setLeverage, 'x')}{field('Fee por lado', feePercent, 0, .2, .01, setFeePercent, '%')}</div><div className="risk-engine-equation"><span>Riesgo $ <b>{risk.toFixed(2)}</b></span><span>Notional <b>{notional.toFixed(2)}</b></span><span>Margin <b>{margin.toFixed(2)}</b></span><span>Fees ida/vuelta <b>{fees.toFixed(2)}</b></span><span className="risk-engine-loss">Pérdida SL <b>-{netLoss.toFixed(2)}</b></span><span className="risk-engine-profit">Ganancia MFE <b>+{netWin.toFixed(2)}</b></span></div><pre className="risk-engine-formula">{`Notional = Riesgo ÷ MAE\nMargin = Notional ÷ Leverage\nMFE $ = Notional × MFE\nExpectancy depende de MFE, MAE, fees y winrate`}</pre></section></div>;
}

type BinancePosition = {
  symbol?: string; side?: string; quantity?: string; size?: string; entry_price?: string;
  mark_price?: string; unrealized_pnl?: string; liquidation_price?: string;
  notional?: string; isolated_margin?: string; leverage?: string; margin_type?: string; isolated_wallet?: string;
};
type BinanceAccount = {
  enabled?: boolean; healthy?: boolean; stream_connected?: boolean;
  state_seq?: number;
  last_update?: string; last_event?: string; error?: string | null;
  error_kind?: string | null; error_title?: string | null; error_message?: string | null; error_action?: string | null;
  wallet_balance?: string | null; futures_balance?: string | number | null; available_balance?: string | null;
  total_unrealized_pnl?: string | null; positions?: BinancePosition[];
  events?: Array<{ time?: string; type?: string; symbol?: string; status?: string }>;
};
function acceptBinanceAccount(current: BinanceAccount | null, next: BinanceAccount): BinanceAccount {
  // Frames on one WebSocket arrive in order. A backend redeploy resets the
  // process-local state_seq, so rejecting a lower sequence here can preserve
  // an old balance forever after reconnecting to the new monitor instance.
  return { ...next, state_seq: next.state_seq ?? current?.state_seq };
}
type BinanceExecutionIntent = { id?: string; symbol?: string; side?: string; quantity?: number | string; entry_time?: number | string; entry_price?: number; stop_loss?: number; take_profit?: number; status?: string; created_at?: string };
type BinanceSymbolConfig = { configured?: boolean; symbol?: string; margin_type?: string | null; leverage?: number | null; isolated_balance?: number | null; futures_balance?: number | string | null; error?: string | null };
type CTraderAccount = {
  enabled?: boolean; configured?: boolean; healthy?: boolean; stream_connected?: boolean;
  account_id?: number | string | null; trader_login?: number | string | null; balance?: number | null; money_digits?: number | null; broker?: string | null;
  symbols?: string[]; error_kind?: string | null;
  accounts?: Array<{ account_id: number; broker?: string; is_live?: boolean }>;
  error_title?: string | null; error_message?: string | null; error_action?: string | null;
  last_tick?: { symbol?: string; bid?: number; ask?: number; price?: number; time?: number } | null;
};

function BalanceSummary({ paperBalance, revision = 0 }: { paperBalance: number; revision?: number }) {
  const auth = useAuth();
  const [binance, setBinance] = useState<BinanceAccount | null>(null);
  const [ctrader, setCtrader] = useState<CTraderAccount | null>(null);
  useEffect(() => {
    let active = true;
    const load = async () => {
      const headers: Record<string, string> = auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : {};
      const ctraderResponse = await fetch(`${apiUrl}/trading/ctrader`, { headers, credentials: 'include' });
      if (!active) return;
      if (ctraderResponse.ok) setCtrader(await ctraderResponse.json() as CTraderAccount);
    };
    void load();
    const closeStream = auth.accessToken ? createBinanceAccountStream(auth.accessToken, account => {
      if (active) setBinance(current => acceptBinanceAccount(current, account));
    }) : () => undefined;
    return () => { active = false; closeStream(); };
  }, [auth.accessToken, revision]);
  return <section className="balances-panel" aria-label="Balances"><div className="positions-panel-head"><div><span className="positions-kicker">ACCOUNT SUMMARY</span><h2>Balances</h2></div></div><div className="balances-table-wrap"><table className="balances-table"><thead><tr><th>Cuenta</th><th>Balance</th><th>Estado</th></tr></thead><tbody><tr><td>Paper</td><td>{paperBalance.toFixed(2)} USD</td><td><span className="stream-badge stream-good">Simulado</span></td></tr><tr><td>Binance</td><td>{binance?.futures_balance ?? '—'}</td><td><span className={`stream-badge ${binance?.healthy ? 'stream-good' : 'stream-bad'}`}>{binance?.healthy ? 'Saludable' : 'Sin conexión'}</span></td></tr><tr><td>cTrader</td><td>{ctrader?.balance == null ? '—' : `${ctrader.balance.toFixed(ctrader.money_digits ?? 2)} USD`}</td><td><span className={`stream-badge ${ctrader?.healthy ? 'stream-good' : 'stream-bad'}`}>{ctrader?.healthy ? 'Saludable' : 'Sin conexión'}</span></td></tr></tbody></table></div></section>;
}

function ProfileModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const auth = useAuth();
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [status, setStatus] = useState<{ configured: boolean; masked_api_key?: string | null; updated_at?: string | null } | null>(null);
  const [ctraderAccessToken, setCtraderAccessToken] = useState('');
  const [ctraderRefreshToken, setCtraderRefreshToken] = useState('');
  const [ctraderAccountId, setCtraderAccountId] = useState('');
  const [ctraderStatus, setCtraderStatus] = useState<{ configured: boolean; enabled?: boolean; account_id?: string | null; accounts?: Array<{ account_id: number; broker?: string; is_live?: boolean }>; updated_at?: string | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const headers: Record<string, string> = auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : {};

  useEffect(() => {
    let active = true;
    fetch(`${apiUrl}/trading/binance/credentials`, { headers, credentials: 'include' })
      .then(async response => { if (!response.ok) throw new Error('No se pudo consultar tu perfil.'); return response.json() as Promise<{ configured: boolean; masked_api_key?: string | null; updated_at?: string | null }>; })
      .then(payload => { if (active) setStatus(payload); })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : 'No se pudo consultar tu perfil.'); })
      .finally(() => { if (active) setLoading(false); });
    fetch(`${apiUrl}/trading/ctrader/credentials`, { headers, credentials: 'include' })
      .then(async response => { if (!response.ok) throw new Error('No se pudo consultar cTrader.'); return response.json() as Promise<typeof ctraderStatus>; })
      .then(payload => { if (active) setCtraderStatus(payload); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [auth.accessToken]);

  async function save(event: FormEvent) {
    event.preventDefault(); setSaving(true); setError(''); setMessage('');
    try {
      const response = await fetch(`${apiUrl}/trading/binance/credentials`, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ api_key: apiKey, api_secret: apiSecret }) });
      const payload = await response.json() as { detail?: string; message?: string; configured?: boolean; masked_api_key?: string };
      if (!response.ok) throw new Error(payload.detail ?? 'No se pudieron guardar las credenciales.');
      setStatus(payload as typeof status); setApiKey(''); setApiSecret(''); setMessage('Credenciales guardadas. El monitor comenzará a validar la conexión.'); onSaved();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'No se pudieron guardar las credenciales.'); }
    finally { setSaving(false); }
  }

  async function remove() {
    setRemoving(true); setError(''); setMessage('');
    try {
      const response = await fetch(`${apiUrl}/trading/binance/credentials`, { method: 'DELETE', headers, credentials: 'include' });
      if (!response.ok) throw new Error('No se pudieron eliminar las credenciales.');
      setStatus({ configured: false }); setMessage('Credenciales eliminadas.'); onSaved();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'No se pudieron eliminar las credenciales.'); }
    finally { setRemoving(false); }
  }

  async function saveCtrader(event: FormEvent) {
    event.preventDefault(); setSaving(true); setError(''); setMessage('');
    try {
      const response = await fetch(`${apiUrl}/trading/ctrader/credentials`, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ access_token: ctraderAccessToken, refresh_token: ctraderRefreshToken, account_id: Number(ctraderAccountId) || 0 }) });
      const payload = await response.json() as { detail?: string; message?: string; configured?: boolean; account_id?: string; accounts?: Array<{ account_id: number; broker?: string; is_live?: boolean }> };
      if (!response.ok) throw new Error(payload.detail ?? 'No se pudieron guardar las credenciales cTrader.');
      setCtraderStatus(payload as typeof ctraderStatus); setCtraderAccessToken(''); setCtraderRefreshToken(''); setCtraderAccountId(''); setMessage(payload.message ?? 'Credenciales cTrader guardadas.'); onSaved();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'No se pudieron guardar las credenciales cTrader.'); }
    finally { setSaving(false); }
  }

  async function removeCtrader() {
    setRemoving(true); setError(''); setMessage('');
    try {
      const response = await fetch(`${apiUrl}/trading/ctrader/credentials`, { method: 'DELETE', headers, credentials: 'include' });
      if (!response.ok) throw new Error('No se pudieron eliminar las credenciales cTrader.');
      setCtraderStatus({ configured: false }); setMessage('Credenciales cTrader eliminadas.'); onSaved();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'No se pudieron eliminar las credenciales cTrader.'); }
    finally { setRemoving(false); }
  }

  async function connectCtrader() {
    setSaving(true); setError('');
    try {
      const response = await fetch(`${apiUrl}/trading/ctrader/oauth/url`, { headers, credentials: 'include' });
      const payload = await response.json() as { url?: string; detail?: string };
      if (!response.ok || !payload.url) throw new Error(payload.detail ?? 'No se pudo iniciar la autorización cTrader.');
      window.location.assign(payload.url);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudo iniciar la autorización cTrader.');
      setSaving(false);
    }
  }

  return <div className="profile-modal-backdrop" role="presentation" onClick={onClose}>
    <section className="profile-modal" role="dialog" aria-modal="true" aria-labelledby="profile-title" onClick={event => event.stopPropagation()}>
      <div className="profile-modal-head"><div><span className="positions-kicker">CUENTA</span><h2 id="profile-title">Perfil</h2></div><button onClick={onClose} aria-label="Cerrar">×</button></div>
      <div className="profile-identity"><span className="profile-avatar profile-avatar-large">{(auth.identity?.name ?? auth.identity?.email ?? 'U').slice(0, 1).toUpperCase()}</span><div><strong>{auth.identity?.name ?? 'Usuario'}</strong><small>{auth.identity?.email ?? ''}</small></div></div>
      <div className="profile-section"><span className="positions-kicker">BINANCE · FUTURES</span><p className="profile-note">Tus claves son por usuario, se cifran en el backend y nunca se muestran de nuevo. Usa una key sin permisos de retiro y limita su IP.</p>{loading ? <p className="profile-muted">Consultando configuración…</p> : status?.configured ? <p className="profile-configured">Configurada · {status.masked_api_key}</p> : <p className="profile-muted">Aún no hay credenciales configuradas.</p>}</div>
      <form className="profile-form" onSubmit={save}><label className="profile-field"><span>API key</span><input type="text" value={apiKey} onChange={event => setApiKey(event.target.value)} autoComplete="off" placeholder={status?.configured ? 'Reemplazar API key' : 'Pega tu API key'} required /></label><label className="profile-field"><span>API secret</span><input type="password" value={apiSecret} onChange={event => setApiSecret(event.target.value)} autoComplete="new-password" placeholder="Pega tu API secret" required /></label>{error && <p className="profile-error" role="alert">{error}</p>}{message && <p className="profile-success" role="status">{message}</p>}<div className="profile-actions"><button className="profile-save" type="submit" disabled={saving || removing}>{saving ? 'Guardando…' : 'Guardar credenciales'}</button>{status?.configured && <button className="profile-remove" type="button" onClick={() => void remove()} disabled={saving || removing}>{removing ? 'Eliminando…' : 'Eliminar claves'}</button>}</div></form>
      <div className="profile-section profile-broker-section"><span className="positions-kicker">cTRADER · FOREX</span><p className="profile-note">El client ID y secreto de la aplicación permanecen en el backend. Aquí sólo se guardan tus tokens OAuth y el account ID, cifrados por usuario.</p>{!ctraderStatus?.enabled ? <p className="profile-muted">cTrader aún no está habilitado en este entorno.</p> : ctraderStatus.configured ? <p className="profile-configured">Configurada · cuenta {ctraderStatus.account_id ?? '—'}</p> : <p className="profile-muted">Aún no hay una cuenta cTrader configurada.</p>}</div>
      <div className="profile-actions"><button className="profile-save" type="button" onClick={() => void connectCtrader()} disabled={saving || removing || !ctraderStatus?.enabled}>{saving ? 'Abriendo cTrader…' : 'Conectar con cTrader'}</button></div>
      <p className="profile-note">También puedes pegar tokens manualmente:</p><form className="profile-form" onSubmit={saveCtrader}><label className="profile-field"><span>Access token</span><input type="password" value={ctraderAccessToken} onChange={event => setCtraderAccessToken(event.target.value)} autoComplete="off" placeholder="Pega tu access token" /></label><label className="profile-field"><span>Refresh token</span><input type="password" value={ctraderRefreshToken} onChange={event => setCtraderRefreshToken(event.target.value)} autoComplete="off" placeholder="Pega tu refresh token" /></label><label className="profile-field"><span>Account ID <small>(opcional; se autodetecta)</small></span><input type="number" value={ctraderAccountId} onChange={event => setCtraderAccountId(event.target.value)} placeholder="Se seleccionará la primera cuenta autorizada" /></label>{ctraderStatus?.accounts?.length ? <p className="profile-configured">Cuentas detectadas: {ctraderStatus.accounts.map(account => `${account.broker || 'cTrader'} · ${account.is_live ? 'Live' : 'Demo'} · ${account.account_id}`).join(' · ')}</p> : null}{error && <p className="profile-error" role="alert">{error}</p>}{message && <p className="profile-success" role="status">{message}</p>}<div className="profile-actions"><button className="profile-save" type="submit" disabled={saving || removing || !ctraderStatus?.enabled}>{saving ? 'Guardando…' : 'Guardar tokens manualmente'}</button>{ctraderStatus?.configured && <button className="profile-remove" type="button" onClick={() => void removeCtrader()} disabled={saving || removing}>{removing ? 'Eliminando…' : 'Eliminar cTrader'}</button>}</div></form>
    </section>
  </div>;
}

function BinanceAccountPanel({ revision = 0 }: { revision?: number }) {
  const auth = useAuth();
  const [account, setAccount] = useState<BinanceAccount | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    const closeStream = auth.accessToken ? createBinanceAccountStream(auth.accessToken, payload => {
      if (active) { setAccount(current => acceptBinanceAccount(current, payload)); setLoading(false); }
    }) : () => undefined;
    return () => { active = false; closeStream(); };
  }, [auth.accessToken, revision]);
  const online = Boolean(account?.healthy && account?.stream_connected);
  return <section className="binance-account-panel" aria-label="Estado de Binance">
    <div className="binance-panel-head"><div><span className="positions-kicker">BINANCE · CUENTA</span><h2>Estado de Binance</h2></div><span className={`stream-badge ${online ? 'stream-good' : 'stream-bad'}`}>{loading ? 'Consultando…' : online ? 'Saludable · User Stream' : 'Sin conexión'}</span></div>
    {account?.error && <div className="binance-error" role="status"><strong>{account.error_title ?? 'Binance no está disponible'}</strong><span>{account.error_message ?? account.error}</span>{account.error_action && <small>Qué hacer: {account.error_action}</small>}<em>El monitor seguirá reintentando automáticamente.</em></div>}
    <div className="binance-metrics"><div><small>Saldo Futures</small><strong>{account?.futures_balance ?? '—'}</strong></div><div><small>Wallet</small><strong>{account?.wallet_balance ?? '—'}</strong></div><div><small>Disponible</small><strong>{account?.available_balance ?? '—'}</strong></div><div><small>PNL no realizado</small><strong>{account?.total_unrealized_pnl ?? '—'}</strong></div><div><small>Última actualización</small><strong>{formatBinanceUpdateTime(account?.last_update)}</strong></div></div>
    <h3>Posiciones de Binance</h3>
    <div className="positions-table-scroll"><table className="positions-table binance-table"><thead><tr><th>Símbolo</th><th>Lado</th><th>Cantidad</th><th>Entrada</th><th>Mark</th><th>UPNL</th></tr></thead><tbody>{account?.positions?.length ? account.positions.map((position, index) => <tr key={`${position.symbol}-${index}`}><td>{position.symbol ?? '—'}</td><td className={position.side === 'LONG' ? 'value-positive' : 'value-negative'}>{position.side ?? '—'}</td><td>{position.quantity ?? '—'}</td><td>{position.entry_price ?? '—'}</td><td>{position.mark_price ?? '—'}</td><td>{position.unrealized_pnl ?? '—'}</td></tr>) : <tr><td colSpan={6}>Sin posiciones abiertas</td></tr>}</tbody></table></div>
    <h3>Últimos eventos del User Stream</h3>
    <div className="binance-events">{account?.events?.length ? account.events.slice(-5).reverse().map((event, index) => <div key={`${event.time}-${index}`}><span>{event.time ? new Date(event.time).toLocaleTimeString() : '—'}</span>{event.type ?? 'evento'} · {event.symbol ?? ''} · {event.status ?? ''}</div>) : 'Sin eventos recientes'}</div>
  </section>;
}

function CTraderAccountPanel({ revision = 0 }: { revision?: number }) {
  const auth = useAuth();
  const [account, setAccount] = useState<CTraderAccount | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const response = await fetch(`${apiUrl}/trading/ctrader`, { headers: auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : {}, credentials: 'include' });
        if (!response.ok) throw new Error(`cTrader ${response.status}`);
        const payload = await response.json() as CTraderAccount;
        if (active) setAccount(payload);
      } catch {
        if (active) setAccount({ enabled: true, healthy: false, error_kind: 'UNAVAILABLE', error_title: 'cTrader no está disponible', error_message: 'No fue posible consultar el monitor cTrader.' });
      } finally { if (active) setLoading(false); }
    };
    void load();
    const closeStream = auth.accessToken ? createBinanceAccountStream(auth.accessToken, payload => {
      if (active) setAccount(payload);
    }) : () => undefined;
    return () => { active = false; closeStream(); };
  }, [auth.accessToken, revision]);
  const online = Boolean(account?.healthy && account?.stream_connected);
  return <section className="binance-account-panel ctrader-account-panel" aria-label="Estado de cTrader">
    <div className="binance-panel-head"><div><span className="positions-kicker">cTRADER · FOREX</span><h2>Estado de cTrader</h2></div><span className={`stream-badge ${online ? 'stream-good' : 'stream-bad'}`}>{loading ? 'Consultando…' : online ? 'Saludable · Stream' : 'Sin conexión'}</span></div>
    {account?.error_message && <div className="binance-error" role="status"><strong>{account.error_title ?? 'cTrader no está disponible'}</strong><span>{account.error_message}</span>{account.error_action && <small>Qué hacer: {account.error_action}</small>}<em>El monitor seguirá reintentando automáticamente.</em></div>}
    <div className="binance-metrics"><div><small>Cuenta broker</small><strong>{account?.trader_login ?? '—'}</strong></div><div><small>ID interno cTrader</small><strong>{account?.account_id ?? '—'}</strong></div><div><small>Balance cTrader</small><strong>{account?.balance == null ? '—' : `${account.balance.toFixed(account.money_digits ?? 2)} USD`}</strong></div><div><small>Símbolos cTrader</small><strong>{account?.symbols?.length ?? 0}</strong></div><div><small>Stream</small><strong>{online ? 'Activo' : '—'}</strong></div></div>
    <h3>Símbolos forex disponibles</h3><div className="binance-events">{account?.symbols?.length ? account.symbols.join(' · ') : 'Configura una cuenta cTrader desde Perfil.'}</div>
  </section>;
}

function Access() {
  const auth = useAuth();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [remember, setRemember] = useState(true);

  async function login(event: FormEvent) {
    event.preventDefault();
    await auth.login(username, password, remember);
  }

  return <main className="access-shell"><form className="login-card" onSubmit={login} aria-label="Iniciar sesión">
    <h1>helloworld</h1>
    <input type="text" autoComplete="username" placeholder="Usuario" value={username} onChange={e => setUsername(e.target.value)} required />
    <div className="password-field"><input type={showPassword ? 'text' : 'password'} autoComplete="current-password" placeholder="Contraseña" value={password} onChange={e => setPassword(e.target.value)} required minLength={8} /><button type="button" className="password-toggle" onClick={() => setShowPassword(value => !value)} aria-label={showPassword ? 'Ocultar contraseña' : 'Ver contraseña'}>{showPassword ? 'Ocultar' : 'Ver'}</button></div>
    <label className="remember-me"><input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} /> Recordarme</label>
    {auth.error && <p className="login-error" role="alert">{auth.error}</p>}
    <button type="submit" disabled={auth.loading}>{auth.loading ? 'Entrando…' : 'Entrar'}</button>
  </form></main>;
}

function storedAuthTokens() {
  const local = localStorage.getItem('gm-auth-tokens');
  const session = sessionStorage.getItem('gm-auth-tokens');
  const raw = local ?? session;
  if (!raw) return null;
  try {
    const tokens = JSON.parse(raw) as { access_token: string; refresh_token: string };
    if (!local) localStorage.setItem('gm-auth-tokens', JSON.stringify(tokens));
    return { tokens, storage: localStorage };
  } catch {
    return null;
  }
}

function accessTokenExpiresAt(token: string) {
  try {
    const encoded = token.split('.')[1]?.replace(/-/g, '+').replace(/_/g, '/');
    if (!encoded) return null;
    const payload = JSON.parse(atob(encoded.padEnd(encoded.length + (4 - encoded.length % 4) % 4, '='))) as { exp?: number };
    return payload.exp ?? null;
  } catch {
    return null;
  }
}

function AuthSessionKeeper({ client }: { client: AuthClient }) {
  const auth = useAuth();
  const refreshing = useRef(false);
  const refreshFailures = useRef(0);
  useEffect(() => {
    const check = async () => {
      const stored = storedAuthTokens();
      if (!stored || refreshing.current) return;
      const now = Date.now();
      const expiresAt = accessTokenExpiresAt(stored.tokens.access_token);
      const lastRefresh = Number(localStorage.getItem('gm-auth-last-refresh') ?? 0);
      const expiredOrNearExpiry = expiresAt !== null && expiresAt - now / 1000 <= 300;
      const tokenWithoutExpiryNeedsCheck = expiresAt === null && now - lastRefresh >= 10 * 60_000;
      if (!expiredOrNearExpiry && !tokenWithoutExpiryNeedsCheck) return;
      refreshing.current = true;
      try {
        const next = await client.refresh(stored.tokens.refresh_token);
        const serialized = JSON.stringify(next);
        // Always persist refreshed credentials durably. This also repairs a
        // session that was accidentally kept in sessionStorage after login.
        localStorage.setItem('gm-auth-tokens', serialized);
        sessionStorage.removeItem('gm-auth-tokens');
        localStorage.setItem('gm-auth-last-refresh', String(now));
        refreshFailures.current = 0;
        if (next.access_token !== auth.accessToken) window.location.reload();
      } catch {
        refreshFailures.current += 1;
        // A transient network failure must not log the user out. If an
        // already expired token fails repeatedly, return to login cleanly
        // instead of leaving the workspace in a stuck skeleton state.
        if (expiresAt !== null && expiresAt <= now / 1000 && refreshFailures.current >= 3) {
          localStorage.removeItem('gm-auth-tokens');
          sessionStorage.removeItem('gm-auth-tokens');
          localStorage.removeItem('gm-auth-last-refresh');
          window.location.reload();
        }
      } finally {
        refreshing.current = false;
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), 30_000);
    const onWake = () => { if (document.visibilityState === 'visible') void check(); };
    window.addEventListener('focus', onWake);
    window.addEventListener('online', onWake);
    document.addEventListener('visibilitychange', onWake);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', onWake); window.removeEventListener('online', onWake); document.removeEventListener('visibilitychange', onWake); };
  }, [auth.accessToken, client]);
  return null;
}

function CTraderOAuthCallback() {
  const auth = useAuth();
  const [message, setMessage] = useState('Completando autorización cTrader…');
  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get('code');
    if (!code) { setMessage('cTrader no devolvió un código de autorización.'); return; }
    fetch(`${apiUrl}/trading/ctrader/oauth/exchange`, { method: 'POST', headers: { ...(auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : {}), 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ code }) })
      .then(async response => { const payload = await response.json() as { detail?: string; message?: string }; if (!response.ok) throw new Error(payload.detail ?? 'No se pudo completar la autorización cTrader.'); return payload; })
      .then(payload => { setMessage(payload.message ?? 'cTrader autorizado. Detectando cuentas…'); window.setTimeout(() => window.location.assign('/'), 1200); })
      .catch(reason => setMessage(reason instanceof Error ? reason.message : 'No se pudo completar la autorización cTrader.'));
  }, [auth.accessToken]);
  return <main className="access-shell"><section className="login-card"><h1>helloworld</h1><p className="profile-success">{message}</p></section></main>;
}

function Workspace() {
  const auth = useAuth();
  const mobilePwa = useMobilePwa();
  const [deployedVersion, setDeployedVersion] = useState<DeploymentVersion | null>(null);
  const [newerDeployedVersion, setNewerDeployedVersion] = useState<DeploymentVersion | null>(null);
  const loadedCommitRef = useRef<string | null>(null);
  useEffect(() => {
    let active = true;
    const checkDeploymentVersion = async () => {
      try {
        const response = await fetch('/version.json', { cache: 'no-store' });
        if (!response.ok) return;
        const version = safeDeploymentVersion(await response.json());
        if (!active || !version) return;
        if (loadedCommitRef.current == null) {
          loadedCommitRef.current = version.commit;
          setDeployedVersion(version);
          return;
        }
        setNewerDeployedVersion(version.commit !== loadedCommitRef.current ? version : null);
      } catch {
        // Development servers may not provide the runtime-generated version endpoint.
      }
    };
    const checkWhenVisible = () => { if (document.visibilityState === 'visible') void checkDeploymentVersion(); };
    void checkDeploymentVersion();
    const interval = window.setInterval(checkDeploymentVersion, 30_000);
    document.addEventListener('visibilitychange', checkWhenVisible);
    return () => {
      active = false;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', checkWhenVisible);
    };
  }, []);
  useEffect(() => {
    const current = deployedVersion ? `${deployedVersion.branch.toUpperCase()} · ${deployedVersion.commit.slice(0, 7)}` : 'helloworld · AI Trading';
    document.title = newerDeployedVersion
      ? `${current} · NUEVA ${newerDeployedVersion.commit.slice(0, 7)}`
      : current;
  }, [deployedVersion, newerDeployedVersion]);
  const deploymentVersionBadge = <button type="button" className={`deployment-version-badge ${newerDeployedVersion ? 'deployment-version-update' : ''}`} disabled={!newerDeployedVersion} title={newerDeployedVersion ? `Cargada: ${deployedVersion?.commit ?? '—'} · Desplegada: ${newerDeployedVersion.commit}. Pulsa para recargar la versión nueva.` : deployedVersion ? `Versión desplegada · rama ${deployedVersion.branch} · commit ${deployedVersion.commit}` : 'Consultando versión desplegada'} onClick={() => { if (newerDeployedVersion) window.location.reload(); }} aria-label={newerDeployedVersion ? `Nueva versión desplegada ${newerDeployedVersion.commit}, recargar` : `Versión ${deployedVersion?.branch ?? 'cargando'} ${deployedVersion?.commit ?? ''}`}>
    {newerDeployedVersion ? <><span>NUEVA</span><b>{newerDeployedVersion.commit.slice(0, 7)}</b><em>↻</em></> : <><span>{deployedVersion?.branch.toUpperCase() ?? 'VERSIÓN'}</span><b>{deployedVersion?.commit.slice(0, 7) ?? '·······'}</b></>}
  </button>;
  const [showProfile, setShowProfile] = useState(false);
  const [showRiskEngine, setShowRiskEngine] = useState(false);
  const [showPnlCalendar, setShowPnlCalendar] = useState(false);
  const [pnlCalendarMonth, setPnlCalendarMonth] = useState(() => {
    const now = new Date();
    return { year: now.getFullYear(), month: now.getMonth() };
  });
  const [profileRevision, setProfileRevision] = useState(0);
  const [labRecommendations, setLabRecommendations] = useState<LabRecommendations | null>(null);
  const [labResolution, setLabResolutionState] = useState<1 | 5>(5);
  const ignoreLabFiveUntilRef = useRef(0);
  const setLabResolution = (value: 1 | 5) => {
    // Lab can emit the previous recommendation while the new resolution is
    // loading. Do not let that stale 5m result undo a user's 1m selection.
    if (value === 1) ignoreLabFiveUntilRef.current = Date.now() + 900;
    if (value === 5 && Date.now() < ignoreLabFiveUntilRef.current) return;
    setLabResolutionState(value);
  };
  useEffect(() => {
    const clearStaleGuard = (event: Event) => {
      if ((event.target as HTMLElement).closest('.live-lab-controls')) ignoreLabFiveUntilRef.current = 0;
    };
    document.addEventListener('pointerdown', clearStaleGuard, true);
    return () => document.removeEventListener('pointerdown', clearStaleGuard, true);
  }, []);
  const chartContainer = useRef<HTMLDivElement>(null);
  const overviewChartContainer = useRef<HTMLDivElement>(null);
  const overviewChartRef = useRef<ReturnType<typeof createChart> | null>(null);
  const overviewCandlesRef = useRef<ReturnType<ReturnType<typeof createChart>['addSeries']> | null>(null);
  const overviewCandleDataRef = useRef<Array<{ time: UTCTimestamp; close: number }>>([]);
  const overviewBarsRef = useRef<Array<{ time: UTCTimestamp; open: number; high: number; low: number; close: number }>>([]);
  const overviewHeikinAshiBarsRef = useRef<LiveBar[]>([]);
  const overviewLoadingOlderRef = useRef(false);
  const overviewStage = useRef<HTMLDivElement>(null);
  const chartStage = useRef<HTMLDivElement>(null);
  const labSection = useRef<HTMLElement>(null);
  const chartRef = useRef<ReturnType<typeof createChart> | null>(null);
  const candlesRef = useRef<ReturnType<ReturnType<typeof createChart>['addSeries']> | null>(null);
  const candleBarsRef = useRef<Array<{ time: UTCTimestamp; open: number; high: number; low: number; close: number }>>([]);
  const entryHeikinAshiBarsRef = useRef<LiveBar[]>([]);
  const priceIndicatorSeriesRef = useRef({ entry: new IncrementalIndicatorSeries(), context: new IncrementalIndicatorSeries() });
  const replayAllBarsRef = useRef<Array<{ time: UTCTimestamp; open: number; high: number; low: number; close: number }>>([]);
  const replayRef = useRef<ReplayState>({ active: false, running: false, cursor: -1, total: 0, start: -1 });
  const [replayState, setReplayState] = useState<ReplayState>({ active: false, running: false, cursor: -1, total: 0, start: -1 });
  const [replayStartTime, setReplayStartTime] = useState<number | null>(null);
  const [entryOhlcHover, setEntryOhlcHover] = useState<OhlcHover | null>(null);
  const [overviewOhlcHover, setOverviewOhlcHover] = useState<OhlcHover | null>(null);
  const binanceLivePriceRef = useRef<BinanceLivePrice | null>(null);
  const productionDrawingsRef = useRef<Drawing[]>([]);
  const productionOnlyRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const candleDataRef = useRef<Array<{ time: UTCTimestamp; close: number }>>([]);
  const [symbol, setSymbol] = useState(() => localStorage.getItem('helloworld-selected-symbol') ?? 'BTCUSDT');
  const [binanceRules, setBinanceRules] = useState<BinanceSymbolRules | null>(null);
  const [binanceSymbolConfig, setBinanceSymbolConfig] = useState<BinanceSymbolConfig | null>(null);
  const [binanceLeverageDraft, setBinanceLeverageDraft] = useState('');
  const [binanceLeverageBusy, setBinanceLeverageBusy] = useState(false);
  const [binanceLeverageError, setBinanceLeverageError] = useState('');
  const [binanceCloseBusy, setBinanceCloseBusy] = useState<string | null>(null);
  const [pendingBinanceTp, setPendingBinanceTp] = useState<{ symbol: string; price: number } | null>(null);
  const pendingBinanceTpRef = useRef<{ symbol: string; price: number } | null>(null);
  const [binanceProductionAvailable, setBinanceProductionAvailable] = useState(false);
  const [productionWorkerRunning, setProductionWorkerRunning] = useState(false);
  const [productionWorkerBusy, setProductionWorkerBusy] = useState(false);
  const [productionWorkerStatus, setProductionWorkerStatus] = useState<ProductionWorkerView | null>(null);
  const [productionWorkerLogs, setProductionWorkerLogs] = useState<WorkerLogEntry[]>([]);
  const [lastWorkerSignal, setLastWorkerSignal] = useState<{ symbol: string; side: string; level: string; price: number; bar_time: number; parameter_version: number } | null>(null);
  const [executionMode, setExecutionMode] = useState<'paper' | 'production'>('paper');
  const [binanceSizingMode, setBinanceSizingMode] = useState<BinanceSizingMode>(() => localStorage.getItem('helloworld-binance-sizing-mode') === 'maximum' ? 'maximum' : 'minimum');
  const [binanceStopPercent, setBinanceStopPercent] = useState(() => Number(localStorage.getItem('helloworld-binance-stop-percent') ?? FIXED_BINANCE_STOP_PERCENT) || FIXED_BINANCE_STOP_PERCENT);
  const [binanceTargetPercent, setBinanceTargetPercent] = useState(() => Number(localStorage.getItem('helloworld-binance-target-percent') ?? FIXED_BINANCE_TARGET_PERCENT) || FIXED_BINANCE_TARGET_PERCENT);
  const [binanceLiveAccount, setBinanceLiveAccount] = useState<BinanceAccount | null>(null);
  const [binanceExecutionIntents, setBinanceExecutionIntents] = useState<BinanceExecutionIntent[]>([]);
  const [broker, setBroker] = useState<'binance' | 'ctrader'>('binance');
  const [interval, setInterval] = useState<'1s' | '1m' | '3m' | '5m' | '15m'>('5m');
  // The context chart opens with the same 8h + 8h validation window.
  const [viewportBars, setViewportBars] = useState(walkForwardBarsForInterval('5m'));
  const [viewportFutureBars, setViewportFutureBars] = useState(0);
  const [viewportYBelow, setViewportYBelow] = useState(22);
  const [viewportYAbove, setViewportYAbove] = useState(3);
  const [entryViewportSnapshot, setEntryViewportSnapshot] = useState<ViewportSnapshot>(ENTRY_VIEWPORT_DEFAULTS);
  const [overviewViewportSnapshot, setOverviewViewportSnapshot] = useState<ViewportSnapshot>({ bars: walkForwardBarsForInterval('5m'), futureBars: 0, yBelow: 22, yAbove: 3 });
  const syncViewportSnapshot = (chart: ReturnType<typeof createChart>, data: Array<{ close: number }>, setSnapshot: React.Dispatch<React.SetStateAction<ViewportSnapshot>>) => {
    const snapshot = getChartViewportSnapshot(chart, data);
    if (!snapshot) return;
    setSnapshot(current => current.bars === snapshot.bars && current.futureBars === snapshot.futureBars && current.yBelow === snapshot.yBelow && current.yAbove === snapshot.yAbove ? current : snapshot);
  };
  const entryInterval = '1m' as const;
  const brokerSymbols = broker === 'ctrader' ? ['AUDUSD', 'XAUUSD', 'XAGUSD'] : ['BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT'];
  const [timezone, setTimezone] = useState('America/Cancun');
  const [showSessions, setShowSessions] = useState(() => {
    applyDefaultIndicatorPreset();
    return localStorage.getItem('helloworld-indicator-sessions') === 'true';
  });
  const [showSevenAmMarkers, setShowSevenAmMarkers] = useState(() => localStorage.getItem('helloworld-indicator-seven-am') !== 'false');
  const [showRsi, setShowRsi] = useState(() => localStorage.getItem('helloworld-indicator-rsi') === 'true');
  const [showTrackerExtremePoints, setShowTrackerExtremePoints] = useState(() => localStorage.getItem('helloworld-tracker-extreme-points') !== 'false');
  const [showSslPreference, setShowSslPreference] = useState(() => localStorage.getItem('helloworld-indicator-ssl') === 'true');
  // Keep one active Tracker mode so the production and manual strategies can
  // never render or draw their levels at the same time.
  const [trackerMode, setTrackerMode] = useState<'off' | 'normal' | 'manual'>(() => {
    if (localStorage.getItem('helloworld-indicator-manual-tracker') === 'true') return 'manual';
    if (localStorage.getItem('helloworld-indicator-tracker') === 'true') return 'normal';
    return 'off';
  });
  const showTracker = trackerMode === 'normal';
  const showManualTracker = trackerMode === 'manual';
  // Manual Tracker depends on the SSL channel, so its visibility follows the
  // active mode instead of relying on a one-time toggle side effect.
  const showSsl = showSslPreference || showManualTracker;
  const toggleTrackerMode = (mode: 'normal' | 'manual') => {
    const next = trackerMode === mode ? 'off' : mode;
    setTrackerMode(next);
  };
  const [manualTrackerPeriod, setManualTrackerPeriod] = useState(() => Math.max(4, Math.min(20, Number(localStorage.getItem('helloworld-manual-tracker-period') ?? localStorage.getItem('helloworld-tracker-period') ?? 5) || 5)));
  const [manualTrackerPeriodDraft, setManualTrackerPeriodDraft] = useState(() => localStorage.getItem('helloworld-manual-tracker-period') ?? localStorage.getItem('helloworld-tracker-period') ?? '5');
  const [manualTrackerRsiPeriod, setManualTrackerRsiPeriod] = useState(() => Math.max(2, Math.min(100, Number(localStorage.getItem('helloworld-manual-rsi-period') ?? 14) || 14)));
  const [manualTrackerRsiPeriodDraft, setManualTrackerRsiPeriodDraft] = useState(() => localStorage.getItem('helloworld-manual-rsi-period') ?? '14');
  const [manualAtrPeriod, setManualAtrPeriod] = useState(() => {
    const saved = Number(localStorage.getItem('helloworld-manual-atr-period') ?? 14);
    return Number.isFinite(saved) ? Math.max(2, Math.min(120, Math.round(saved))) : 14;
  });
  const [manualAtrPeriodDraft, setManualAtrPeriodDraft] = useState(() => {
    const saved = Number(localStorage.getItem('helloworld-manual-atr-period') ?? 14);
    return String(Number.isFinite(saved) ? Math.max(2, Math.min(120, Math.round(saved))) : 14);
  });
  const [secondaryTrackerPeriod, setSecondaryTrackerPeriod] = useState(() => Math.max(1, Math.min(100, Number(localStorage.getItem('helloworld-secondary-tracker-period') ?? 5) || 5)));
  const [secondaryTrackerPeriodDraft, setSecondaryTrackerPeriodDraft] = useState(() => localStorage.getItem('helloworld-secondary-tracker-period') ?? '5');
  const [secondaryReturnsTradingEnabled, setSecondaryReturnsTradingEnabled] = useState(() => localStorage.getItem('helloworld-secondary-returns-trading') === 'true');
  const [manualTrackerWaitForFiveMinuteClose, setManualTrackerWaitForFiveMinuteClose] = useState(() => localStorage.getItem('helloworld-manual-tracker-confirm-5m') === 'true');
  const secondaryTrackerParsedPeriod = Number(secondaryTrackerPeriodDraft);
  const secondaryTrackerEffectivePeriod = Number.isFinite(secondaryTrackerParsedPeriod)
    ? Math.max(1, Math.min(100, Math.round(secondaryTrackerParsedPeriod)))
    : secondaryTrackerPeriod;
  const [manualTrackerTargetPercent, setManualTrackerTargetPercent] = useState(() => {
    const saved = Number(localStorage.getItem('helloworld-manual-tracker-tp-percent') ?? DEFAULT_MANUAL_TRACKER_TARGET_PERCENT);
    return Number.isFinite(saved) ? Math.max(.05, Math.min(20, saved)) : DEFAULT_MANUAL_TRACKER_TARGET_PERCENT;
  });
  const [manualScannerFixedTargetPercent, setManualScannerFixedTargetPercent] = useState(() => {
    const saved = Number(localStorage.getItem('helloworld-manual-scan-fixed-tp-percent') ?? manualTrackerTargetPercent);
    return Number.isFinite(saved) ? Math.max(.05, Math.min(20, Number(saved.toFixed(2)))) : manualTrackerTargetPercent;
  });
  const [manualScannerFixedTargetDraft, setManualScannerFixedTargetDraft] = useState(() => {
    const saved = Number(localStorage.getItem('helloworld-manual-scan-fixed-tp-percent') ?? manualTrackerTargetPercent);
    return (Number.isFinite(saved) ? Math.max(.05, Math.min(20, Number(saved.toFixed(2)))) : manualTrackerTargetPercent).toFixed(2);
  });
  const [manualTrackerTargetsBySymbol, setManualTrackerTargetsBySymbol] = useState<Record<string, number>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('helloworld-manual-tracker-tp-by-symbol') ?? '{}') as Record<string, unknown>;
      return Object.fromEntries(Object.entries(saved).filter(([, value]) => typeof value === 'number' && Number.isFinite(value) && value >= .05 && value <= 20)) as Record<string, number>;
    } catch { return {}; }
  });
  const [manualTrackerOptimalTargetsBySymbol, setManualTrackerOptimalTargetsBySymbol] = useState<Record<string, number>>(() => {
    try {
      const savedOptimal = localStorage.getItem('helloworld-manual-tracker-optimal-tp-by-symbol');
      const saved = JSON.parse(savedOptimal ?? localStorage.getItem('helloworld-manual-tracker-tp-by-symbol') ?? '{}') as Record<string, unknown>;
      return Object.fromEntries(Object.entries(saved).filter(([, value]) => typeof value === 'number' && Number.isFinite(value) && value >= .05 && value <= 20)) as Record<string, number>;
    } catch { return {}; }
  });
  const manualTrackerFallbackTargetRef = useRef(manualTrackerTargetPercent);
  const [manualTrackerTargetDraft, setManualTrackerTargetDraft] = useState(() => {
    const saved = Number(localStorage.getItem('helloworld-manual-tracker-tp-percent') ?? DEFAULT_MANUAL_TRACKER_TARGET_PERCENT);
    return (Number.isFinite(saved) ? Math.max(.05, Math.min(20, saved)) : DEFAULT_MANUAL_TRACKER_TARGET_PERCENT).toFixed(2);
  });
  const [manualTrackerStopPercent, setManualTrackerStopPercent] = useState(() => {
    const saved = Number(localStorage.getItem('helloworld-manual-tracker-sl-percent') ?? DEFAULT_MANUAL_TRACKER_STOP_PERCENT);
    return Number.isFinite(saved) ? Math.max(.05, Math.min(20, saved)) : DEFAULT_MANUAL_TRACKER_STOP_PERCENT;
  });
  const [manualTrackerStopDraft, setManualTrackerStopDraft] = useState(() => {
    const saved = Number(localStorage.getItem('helloworld-manual-tracker-sl-percent') ?? DEFAULT_MANUAL_TRACKER_STOP_PERCENT);
    return (Number.isFinite(saved) ? Math.max(.05, Math.min(20, saved)) : DEFAULT_MANUAL_TRACKER_STOP_PERCENT).toFixed(2);
  });
  const manualTrackerParsedPeriod = Number(manualTrackerPeriodDraft);
  const manualTrackerEffectivePeriod = Number.isFinite(manualTrackerParsedPeriod)
    ? Math.max(4, Math.min(20, Math.round(manualTrackerParsedPeriod)))
    : manualTrackerPeriod;
  const applyManualTrackerTarget = (value: number, normalizeDraft = true) => {
    const next = Math.max(.05, Math.min(20, Number(value.toFixed(2))));
    setManualTrackerTargetPercent(next);
    if (normalizeDraft) setManualTrackerTargetDraft(next.toFixed(2));
    localStorage.setItem('helloworld-manual-tracker-tp-percent', String(next));
    setManualTrackerTargetsBySymbol(current => {
      const updated = { ...current, [symbol]: next };
      localStorage.setItem('helloworld-manual-tracker-tp-by-symbol', JSON.stringify(updated));
      return updated;
    });
  };
  const changeManualTrackerTargetDraft = (draft: string) => {
    setManualTrackerTargetDraft(draft);
    const parsed = Number(draft);
    // Apply every complete, valid value as it is entered so the Tracker Back
    // follows the control without waiting for blur/Enter. Intermediate text
    // such as an empty field or "0." remains editable and is ignored.
    if (draft.trim() && Number.isFinite(parsed) && parsed >= .05 && parsed <= 20) {
      applyManualTrackerTarget(parsed, false);
    }
  };
  const stepManualTrackerTarget = (direction: -1 | 1) => {
    applyManualTrackerTarget(manualTrackerTargetPercent + direction * .05);
  };
  const normalizeManualScannerFixedTarget = (value: string | number) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0
      ? Math.max(.05, Math.min(20, Number(parsed.toFixed(2))))
      : manualScannerFixedTargetPercent;
  };
  const commitManualScannerFixedTarget = () => {
    const next = normalizeManualScannerFixedTarget(manualScannerFixedTargetDraft);
    setManualScannerFixedTargetPercent(next);
    setManualScannerFixedTargetDraft(next.toFixed(2));
    localStorage.setItem('helloworld-manual-scan-fixed-tp-percent', String(next));
  };
  const commitManualTrackerTarget = () => {
    const parsed = Number(manualTrackerTargetDraft);
    const next = Number.isFinite(parsed) && parsed > 0
      ? Math.max(.05, Math.min(20, Number(parsed.toFixed(2))))
      : manualTrackerTargetPercent;
    applyManualTrackerTarget(next);
  };
  useEffect(() => {
    const next = manualTrackerTargetsBySymbol[symbol] ?? manualTrackerFallbackTargetRef.current;
    setManualTrackerTargetPercent(current => current === next ? current : next);
    setManualTrackerTargetDraft(current => Number(current) === next ? current : next.toFixed(2));
    localStorage.setItem('helloworld-manual-tracker-tp-percent', String(next));
  }, [symbol, manualTrackerTargetsBySymbol]);
  useEffect(() => {
    localStorage.setItem('helloworld-manual-tracker-optimal-tp-by-symbol', JSON.stringify(manualTrackerOptimalTargetsBySymbol));
  }, [manualTrackerOptimalTargetsBySymbol]);
  const restoreManualTrackerOptimalTarget = () => {
    const optimalTarget = manualTrackerOptimalTargetsBySymbol[symbol];
    if (optimalTarget == null) return;
    setManualTrackerTargetPercent(optimalTarget);
    setManualTrackerTargetDraft(optimalTarget.toFixed(2));
    localStorage.setItem('helloworld-manual-tracker-tp-percent', String(optimalTarget));
    setManualTrackerTargetsBySymbol(current => {
      const next = { ...current, [symbol]: optimalTarget };
      localStorage.setItem('helloworld-manual-tracker-tp-by-symbol', JSON.stringify(next));
      return next;
    });
  };
  const commitManualTrackerCurveTarget = (targetPercent: number) => {
    // Dragging the selected marker changes the active Back TP immediately and
    // records that symbol-specific choice as the current manual optimum.
    applyManualTrackerTarget(targetPercent);
    setManualTrackerOptimalTargetsBySymbol(current => ({ ...current, [symbol]: targetPercent }));
  };
  const stepManualTrackerStop = (direction: -1 | 1) => {
    const next = Math.max(.05, Math.min(20, Number((manualTrackerStopPercent + direction * .05).toFixed(2))));
    setManualTrackerStopPercent(next);
    setManualTrackerStopDraft(next.toFixed(2));
    localStorage.setItem('helloworld-manual-tracker-sl-percent', String(next));
  };
  const commitManualTrackerStop = () => {
    const parsed = Number(manualTrackerStopDraft);
    const next = Number.isFinite(parsed) && parsed > 0
      ? Math.max(.05, Math.min(20, Number(parsed.toFixed(2))))
      : manualTrackerStopPercent;
    setManualTrackerStopPercent(next);
    setManualTrackerStopDraft(next.toFixed(2));
    localStorage.setItem('helloworld-manual-tracker-sl-percent', String(next));
  };
  const [showTrackerFails, setShowTrackerFails] = useState(() => localStorage.getItem('helloworld-tracker-show-fails') === 'true');
  const [showWickExtensions, setShowWickExtensions] = useState(() => localStorage.getItem('helloworld-indicator-wick-extensions') === 'true');
  const [showMaeMfeStudy, setShowMaeMfeStudy] = useState(() => localStorage.getItem('helloworld-indicator-mae-mfe-study') !== 'false');
  const [showBalancesPanel, setShowBalancesPanel] = useState(() => localStorage.getItem('helloworld-indicator-balances') !== 'false');
  const [showBinanceAccountPanel, setShowBinanceAccountPanel] = useState(() => localStorage.getItem('helloworld-indicator-binance-account') !== 'false');
  const [showCTraderAccountPanel, setShowCTraderAccountPanel] = useState(() => localStorage.getItem('helloworld-indicator-ctrader-account') !== 'false');
  const [trackerVirtualOperations, setTrackerVirtualOperations] = useState<TrackerVirtualOperation[]>([]);
  const trackerOpenTargetRef = useRef<{ symbol: string; operationId: string; targetPercent: number } | null>(null);
  const [trackerLivePriceOverride, setTrackerLivePriceOverride] = useState<{ symbol: string; operationId: string; targetPrice?: number; stopPrice?: number } | null>(null);
  const [trackerLossLimitEnabled, setTrackerLossLimitEnabled] = useState(false);
  const [symbolHistoryReady, setSymbolHistoryReady] = useState(false);
  const [trackerEquityHover, setTrackerEquityHover] = useState<{ x: number; y: number; equity: number; time: number; side: string; status: string } | null>(null);
  const [showHeikinAshi, setShowHeikinAshi] = useState(() => localStorage.getItem('helloworld-heikin-ashi') === 'true');
  const showHeikinAshiRef = useRef(showHeikinAshi);
  showHeikinAshiRef.current = showHeikinAshi;
  const [rsiPeriod, setRsiPeriod] = useState(() => Number(localStorage.getItem('helloworld-rsi-period') ?? 14) || 14);
  const [rsiLowBand, setRsiLowBand] = useState(() => Number(localStorage.getItem('helloworld-rsi-low-band') ?? 30) || 30);
  const [rsiHighBand, setRsiHighBand] = useState(() => Number(localStorage.getItem('helloworld-rsi-high-band') ?? 70) || 70);
  const [sslPeriod, setSslPeriod] = useState(() => Number(localStorage.getItem('helloworld-ssl-period') ?? 9) || 9);
  const [sslRegimeWindow, setSslRegimeWindow] = useState(() => Number(localStorage.getItem('helloworld-ssl-regime-window') ?? 5) || 5);
  const [trackerPeriod, setTrackerPeriod] = useState(() => Math.max(4, Math.min(20, Number(localStorage.getItem('helloworld-tracker-period') ?? 5) || 5)));
  const [trackerPeriodDraft, setTrackerPeriodDraft] = useState(() => String(Number(localStorage.getItem('helloworld-tracker-period') ?? 5) || 5));
  const [wickPeriod, setWickPeriod] = useState(() => Number(localStorage.getItem('helloworld-wick-period') ?? 10) || 10);
  const [wickDisplayPeriod, setWickDisplayPeriod] = useState(() => {
    const stored = localStorage.getItem('helloworld-wick-display-period');
    // Migrate the old display window to the new default.
    return stored === null || stored === '10' || stored === '30' ? 300 : Math.max(1, Math.min(300, Number(stored) || 300));
  });
  const [wickMultiplier, setWickMultiplier] = useState(() => Number(localStorage.getItem('helloworld-wick-multiplier') ?? 1.5) || 1.5);
  const [showIndicatorSettings, setShowIndicatorSettings] = useState(false);
  const [indicatorHover, setIndicatorHover] = useState<{ canvas: ChartCanvas; x: number; y: number; label: string } | null>(null);
  const [stageSize, setStageSize] = useState({ width: 1, height: 1 });
  const [overviewSize, setOverviewSize] = useState({ width: 1, height: 1 });
  const [tool, setTool] = useState<'line' | 'ruler' | 'long' | 'short' | 'zoom' | 'pan' | null>(null);
  const [viewportRevision, setViewportRevision] = useState(0);
  const [overviewRevision, setOverviewRevision] = useState(0);
  const [trackerRevision, setTrackerRevision] = useState(0);
  const [trackerLiveRevision, setTrackerLiveRevision] = useState(0);
  const lastTrackerLiveUpdateRef = useRef(0);
  const viewportRefreshPendingRef = useRef(false);
  const overviewRefreshPendingRef = useRef(false);
  const lastPaperVisualUpdateRef = useRef(0);
  const binancePnlFrameRef = useRef<number | null>(null);
  const binancePnlPriceRef = useRef<{ symbol: string; price: number; time: number } | null>(null);
  const queueBinancePnlUpdate = (next: { symbol: string; price: number; time: number }) => {
    binancePnlPriceRef.current = next;
    if (binancePnlFrameRef.current !== null) return;
    binancePnlFrameRef.current = requestAnimationFrame(() => {
      binancePnlFrameRef.current = null;
      const live = binancePnlPriceRef.current;
      if (!live) return;
      setBinanceLiveAccount(current => {
        if (!current?.positions?.length) return current;
        const positions = current.positions.map(position => {
          if (position.symbol !== live.symbol) return position;
          const quantity = Number(position.quantity ?? 0);
          const entry = Number(position.entry_price ?? 0);
          const pnl = entry > 0 ? quantity * (live.price - entry) : Number(position.unrealized_pnl ?? 0);
          return { ...position, mark_price: String(live.price), unrealized_pnl: String(pnl) };
        });
        const total = positions.reduce((sum, position) => sum + Number(position.unrealized_pnl ?? 0), 0);
        return { ...current, positions, total_unrealized_pnl: String(total), last_update: new Date(live.time * 1000).toISOString() };
      });
    });
  };
  const scheduleViewportRefresh = () => {
    if (viewportRefreshPendingRef.current) return;
    viewportRefreshPendingRef.current = true;
    requestAnimationFrame(() => {
      viewportRefreshPendingRef.current = false;
      setViewportRevision(value => value + 1);
    });
  };
  const scheduleOverviewRefresh = () => {
    if (overviewRefreshPendingRef.current) return;
    overviewRefreshPendingRef.current = true;
    requestAnimationFrame(() => {
      overviewRefreshPendingRef.current = false;
      setOverviewRevision(value => value + 1);
    });
  };
  const setReplaySnapshot = (next: ReplayState) => {
    replayRef.current = next;
    setReplayState(next);
  };
  const startReplayFromBoundary = () => {
    const all = replayAllBarsRef.current.length ? replayAllBarsRef.current : candleBarsRef.current;
    if (!all.length) return;
    const requestedTime = replayStartTime ?? Number(all[all.length - 1].time);
    let nearest = 0;
    for (let index = 1; index < all.length; index += 1) {
      if (Math.abs(Number(all[index].time) - requestedTime) < Math.abs(Number(all[nearest].time) - requestedTime)) nearest = index;
    }
    startReplayAt(nearest);
  };
  const renderReplayPrefix = (cursor: number) => {
    const all = replayAllBarsRef.current;
    if (!all.length || cursor < 0) return;
    const chart = chartRef.current;
    const previousLogicalRange = chart?.timeScale().getVisibleLogicalRange() ?? null;
    const previousPriceRange = chart?.priceScale('right').getVisibleRange() ?? null;
    const previousRenderedBars = renderBars(all, MAX_ENTRY_RENDER_BARS);
    const previousLastIndex = previousRenderedBars.length - 1;
    const logicalSpan = previousLogicalRange
      ? Math.max(2, Number(previousLogicalRange.to) - Number(previousLogicalRange.from))
      : null;
    const futureBars = previousLogicalRange
      ? Math.max(0, Number(previousLogicalRange.to) - previousLastIndex)
      : 0;
    const prefix = all.slice(0, cursor + 1);
    candleBarsRef.current = prefix;
    candleDataRef.current = prefix.map(({ time, close }) => ({ time, close }));
    const visible = renderBars(prefix, MAX_ENTRY_RENDER_BARS);
    candlesRef.current?.setData(showHeikinAshi ? calculateHeikinAshi(visible) : visible);
    // setData may let lightweight-charts recalculate the viewport. Keep the
    // user's zoom instead: the replay cursor becomes the new right edge while
    // preserving the previous number of visible bars, future space and Y range.
    if (chart && visible.length && replayRef.current.active) {
      const splitIndex = replayRef.current.start;
      chart.timeScale().setVisibleLogicalRange({
        from: Math.max(0, splitIndex - WALK_FORWARD_SNAPSHOT_HOURS * 60),
        to: splitIndex + WALK_FORWARD_EVALUATION_HOURS * 60,
      });
      if (previousPriceRange) chart.priceScale('right').setVisibleRange(previousPriceRange);
    } else if (chart && visible.length && logicalSpan != null) {
      const nextLastIndex = visible.length - 1;
      chart.timeScale().setVisibleLogicalRange({
        from: Math.max(0, nextLastIndex + futureBars - logicalSpan),
        to: nextLastIndex + futureBars,
      });
      if (previousPriceRange) chart.priceScale('right').setVisibleRange(previousPriceRange);
    }
    setTrackerRevision(value => value + 1);
    setViewportRevision(value => value + 1);
  };
  const startReplayAt = (index: number) => {
    const all = replayAllBarsRef.current.length ? replayAllBarsRef.current : candleBarsRef.current;
    const start = Math.max(0, Math.min(Math.round(index), all.length - 1));
    if (all.length === 0 || start < 0) return;
    replayAllBarsRef.current = [...all];
    const next = { active: true, running: false, cursor: start, total: all.length, start };
    setReplayStartTime(Number(all[start].time));
    setReplaySnapshot(next);
    renderReplayPrefix(start);
  };
  const advanceReplay = (delta = 1) => {
    const current = replayRef.current;
    if (!current.active) return;
    const evaluationEnd = Math.min(current.total - 1, current.start + WALK_FORWARD_EVALUATION_HOURS * 60);
    const nextCursor = Math.max(current.start, Math.min(evaluationEnd, current.cursor + delta));
    const next = { ...current, cursor: nextCursor, running: delta > 0 && nextCursor < evaluationEnd ? current.running : false };
    setReplaySnapshot(next);
    renderReplayPrefix(nextCursor);
  };
  const stopReplay = () => {
    const all = replayAllBarsRef.current;
    replayRef.current = { active: false, running: false, cursor: -1, total: 0, start: -1 };
    setReplayState(replayRef.current);
    if (all.length) {
      candleBarsRef.current = all;
      candleDataRef.current = all.map(({ time, close }) => ({ time, close }));
      const visible = renderBars(all, MAX_ENTRY_RENDER_BARS);
      candlesRef.current?.setData(showHeikinAshi ? calculateHeikinAshi(visible) : visible);
      setTrackerRevision(value => value + 1);
      setViewportRevision(value => value + 1);
    }
    replayAllBarsRef.current = [];
  };
  useEffect(() => {
    if (!replayState.active || !replayState.running) return;
    const timer = window.setInterval(() => advanceReplay(1), 700);
    return () => window.clearInterval(timer);
  }, [replayState.active, replayState.running]);
  type ChartPoint = { time: UTCTimestamp; price: number };
  type ChartCanvas = 'entry' | 'context';
  type Drawing = { id?: string; symbol?: string; type: 'line' | 'ruler' | 'long' | 'short' | 'zoom'; start: ChartPoint; end: ChartPoint; stop?: ChartPoint; limitedStop?: ChartPoint; limitedStopRoePercent?: number; target?: ChartPoint; chart?: ChartCanvas; paper?: boolean; real?: boolean; backtest?: boolean; trackerLive?: boolean; manualTracker?: boolean; maxDrawdown?: boolean; forwardStudy?: boolean; calibrationStudy?: boolean; contextMirror?: boolean; contextSourceIntervalSeconds?: number; engineOwned?: boolean; closed?: boolean; limited?: boolean; closeReason?: 'TP' | 'SL' | 'SECONDARY_RETURN' | 'MANUAL'; status?: 'OPEN' | 'CLOSED - WIN' | 'CLOSED - FAILED'; riskPercent?: number; quantity?: number; notional?: number; margin?: number; pnl?: number; resultRoePercent?: number; leverage?: number; fees?: number; balanceAfter?: number; bodyAveragePercentAtOpen?: number; bodyAveragePercentAtClose?: number; averageCandleVolatilityPercent?: number; averageCandleVolatilityCount?: number; finalTargetPercent?: number; finalTargetRoePercent?: number; maxRoe?: TrackerExtremePoint; realMaxRoe?: TrackerExtremePoint; minRoe?: TrackerExtremePoint; realMinRoe?: TrackerExtremePoint };
  const [drawings, setDrawings] = useState<Drawing[]>([]);
  const [chartEventRules, setChartEventRules] = useState<ChartEventRule[]>(() => {
    try {
      const stored = JSON.parse(localStorage.getItem('helloworld-chart-event-rules') ?? '[]') as unknown;
      return Array.isArray(stored) ? stored.filter(item => item && typeof item === 'object') as ChartEventRule[] : [];
    } catch { return []; }
  });
  const [chartEventOccurrences, setChartEventOccurrences] = useState<ChartEventOccurrence[]>(() => {
    try { const stored = JSON.parse(localStorage.getItem('helloworld-chart-event-occurrences') ?? '[]') as unknown; return Array.isArray(stored) ? stored as ChartEventOccurrence[] : []; } catch { return []; }
  });
  const chartEventScanRef = useRef<{ key: string; lastTime: number } | null>(null);
  const [chartEventsPaused, setChartEventsPaused] = useState(() => localStorage.getItem('helloworld-chart-events-paused') === 'true');
  useEffect(() => { localStorage.setItem('helloworld-chart-events-paused', String(chartEventsPaused)); }, [chartEventsPaused]);
  useEffect(() => { localStorage.setItem('helloworld-indicator-mae-mfe-study', String(showMaeMfeStudy)); }, [showMaeMfeStudy]);
  useEffect(() => { localStorage.setItem('helloworld-indicator-sessions', String(showSessions)); }, [showSessions]);
  useEffect(() => { localStorage.setItem('helloworld-indicator-seven-am', String(showSevenAmMarkers)); }, [showSevenAmMarkers]);
  useEffect(() => { localStorage.setItem('helloworld-indicator-rsi', String(showRsi)); }, [showRsi]);
  useEffect(() => { localStorage.setItem('helloworld-tracker-extreme-points', String(showTrackerExtremePoints)); }, [showTrackerExtremePoints]);
  useEffect(() => { localStorage.setItem('helloworld-indicator-ssl', String(showSslPreference)); }, [showSslPreference]);
  useEffect(() => {
    localStorage.setItem('helloworld-indicator-tracker', String(showTracker));
    localStorage.setItem('helloworld-indicator-manual-tracker', String(showManualTracker));
  }, [showTracker, showManualTracker]);
  useEffect(() => { localStorage.setItem('helloworld-indicator-wick-extensions', String(showWickExtensions)); }, [showWickExtensions]);
  useEffect(() => { localStorage.setItem('helloworld-indicator-balances', String(showBalancesPanel)); }, [showBalancesPanel]);
  useEffect(() => { localStorage.setItem('helloworld-indicator-binance-account', String(showBinanceAccountPanel)); }, [showBinanceAccountPanel]);
  useEffect(() => { localStorage.setItem('helloworld-indicator-ctrader-account', String(showCTraderAccountPanel)); }, [showCTraderAccountPanel]);
  useEffect(() => { localStorage.setItem('helloworld-chart-event-rules', JSON.stringify(chartEventRules)); }, [chartEventRules]);
  useEffect(() => { localStorage.setItem('helloworld-chart-event-occurrences', JSON.stringify(chartEventOccurrences.slice(-200))); }, [chartEventOccurrences]);
  useEffect(() => {
    const bars = candleBarsRef.current; if (chartEventsPaused || bars.length < 3 || !chartEventRules.length) return;
    const source = bars;
    const key = JSON.stringify({ symbol, rules: chartEventRules, rsiPeriod, sslPeriod, trackerPeriod });
    const lastTime = Number(source[source.length - 1].time);
    const previousScan = chartEventScanRef.current;
    if (previousScan?.key === key && previousScan.lastTime === lastTime) return;
    const indicatorValues = priceIndicatorSeriesRef.current.entry.update(source, { rsiPeriod, sslPeriod, trackerPeriod, wickPeriod, wickMultiplier, timezone: SESSION_TIMEZONE });
    const { ssl, rsi, tracker } = { ssl: indicatorValues.ssl, rsi: indicatorValues.rsi, tracker: indicatorValues.tracker };
    const previousIndex = previousScan?.key === key ? source.findIndex(bar => Number(bar.time) === previousScan.lastTime) : -1;
    const startIndex = previousIndex >= 1 ? previousIndex + 1 : 1;
    const existing = new Set(chartEventOccurrences.map(event => event.id)); const next: ChartEventOccurrence[] = [];
    chartEventRules.filter(rule => rule.symbol === symbol && rule.enabled).forEach(rule => {
      for (let index = startIndex; index < source.length; index += 1) {
        const bar = source[index];
        const matches = rule.conditions.map(condition => eventConditionMatches(condition, bar, source[index - 1], ssl, rsi, tracker, index));
        const active = rule.logic === 'OR' ? matches.some(Boolean) : matches.every(Boolean);
        const previousMatches = rule.conditions.map(condition => eventConditionMatches(condition, source[index - 1], source[index - 2], ssl, rsi, tracker, index - 1));
        const previouslyActive = rule.logic === 'OR' ? previousMatches.some(Boolean) : previousMatches.every(Boolean);
        const id = `${rule.id}-${Number(bar.time)}`;
        if (active && !previouslyActive && !existing.has(id)) next.push({ id, ruleId: rule.id, symbol, timestamp: Number(bar.time), price: bar.close, title: rule.name, description: rule.conditions.map(condition => `${condition.field} ${condition.operator} ${condition.value}`).join(` ${rule.logic} `), color: rule.color });
      }
    });
    chartEventScanRef.current = { key, lastTime };
    if (next.length) setChartEventOccurrences(current => [...current, ...next].slice(-200));
  }, [chartEventRules, chartEventsPaused, symbol, rsiPeriod, sslPeriod, trackerPeriod, trackerRevision, wickPeriod, wickMultiplier]);
  const [showEventMarkers, setShowEventMarkers] = useState(false);
  const [drawingStart, setDrawingStart] = useState<ChartPoint | null>(null);
  const [drawingEnd, setDrawingEnd] = useState<ChartPoint | null>(null);
  const [resizeStart, setResizeStart] = useState<{ index: number; endpoint: 'start' | 'end' | 'stop' | 'target'; source?: 'paper' | 'binance' | 'tracker' } | null>(null);
  const [selectedDrawing, setSelectedDrawing] = useState<number | null>(null);
  const [selectedDrawings, setSelectedDrawings] = useState<number[]>([]);
  const [lassoStart, setLassoStart] = useState<{ x: number; y: number } | null>(null);
  const [lassoEnd, setLassoEnd] = useState<{ x: number; y: number } | null>(null);
  const [drawingCanvas, setDrawingCanvas] = useState<ChartCanvas>('entry');
  const [trackerOperationHover, setTrackerOperationHover] = useState<{ id: string; x: number; y: number; label: string; roePercent: number; pnlUsd: number; time: number } | null>(null);
  const [moveStart, setMoveStart] = useState<{ index: number; point: ChartPoint; drawing: Drawing } | null>(null);
  const panStartRef = useRef<{ canvas: ChartCanvas; x: number; y: number; xLogicalPerPixel: number; startPrice: number; xRange: { from: number; to: number }; priceRange: { from: number; to: number } } | null>(null);
  const [mobileSheet, setMobileSheet] = useState<'indicators' | 'tools' | null>(null);
  const [, setActivePositionIndex] = useState<number | null>(null);
  const activePositionIndexRef = useRef<number | null>(null);
  const nativePriceLinesRef = useRef<Array<{ series: ReturnType<ReturnType<typeof createChart>['addSeries']>; line: IPriceLine }>>([]);
  const paperReadyRef = useRef(false);
  const [paperReady, setPaperReady] = useState(false);
  const [paperSyncError, setPaperSyncError] = useState('');
  const [visibleClosedId, setVisibleClosedId] = useState<string | null>(null);
  const [paperTab, setPaperTab] = useState<'open' | 'closed'>('open');
  const [paperStatsSymbol, setPaperStatsSymbol] = useState('ALL');
  const [paperStatsFrom, setPaperStatsFrom] = useState('');
  const [paperStatsTo, setPaperStatsTo] = useState('');
  const [showPaperSettings, setShowPaperSettings] = useState(false);
  const [paperInitialBalance, setPaperInitialBalance] = useState(() => { const value = Number(localStorage.getItem('helloworld-paper-balance') ?? 100); return Number.isFinite(value) && value >= 1 ? value : 100; });
  const [paperAssistRevision, setPaperAssistRevision] = useState(0);
  const scannerTheoreticalLeverage = (() => { const value = Number((JSON.parse(localStorage.getItem('helloworld-paper-assist') ?? '{}') as { leverage?: number }).leverage ?? 10); return Number.isFinite(value) && value > 0 ? value : 10; })();
  const scannerSelectedLeverage = Math.min(scannerTheoreticalLeverage, maxLeverageFor('binance', symbol));
  const [depositAmount, setDepositAmount] = useState('');
  const [paperRiskPercent, setPaperRiskPercent] = useState(() => Number(JSON.parse(localStorage.getItem('helloworld-paper-assist') ?? '{}').riskPercent ?? 1) || 1);
  useEffect(() => {
    const refreshPaperAssist = () => {
      const assist = JSON.parse(localStorage.getItem('helloworld-paper-assist') ?? '{}') as { riskPercent?: number };
      const balance = Number(localStorage.getItem('helloworld-paper-balance'));
      const riskPercent = Number(assist.riskPercent);
      if (Number.isFinite(balance) && balance >= 1) setPaperInitialBalance(balance);
      if (Number.isFinite(riskPercent) && riskPercent > 0) setPaperRiskPercent(Math.max(.05, Math.min(10, riskPercent)));
      setPaperAssistRevision(revision => revision + 1);
    };
    window.addEventListener('helloworld-paper-assist-updated', refreshPaperAssist);
    return () => window.removeEventListener('helloworld-paper-assist-updated', refreshPaperAssist);
  }, []);
  type ActiveMarketSymbol = { symbol: string; last_price: number; change_pct: number; movement_pct: number; range_pct: number; quote_volume: number; trades: number; score: number; max_leverage: number | null; horizon: number; interval: string; variation_sum_pct: number; variation_average_pct: number; leverage?: number };
  type ScannerSegment = { operations: number; wins: number; losses: number; win_rate: number; average_duration_minutes: number | null; equity_final: number; final_result_usdt: number; max_balance: number; min_balance: number; loss_limit_percent: number; tp_optimal_percent: number; tracker_period: number; stop_percent: number; start_time: number; last_bar_time: number; bars: number };
  type ScannerAnalysis = { symbol: string; status: 'ANALYZING' | 'VALID' | 'STALE' | 'ERROR'; tp_optimal_percent: number | null; average_duration_minutes: number | null; activity_state?: 'DORMIDA' | 'DESPERTANDO' | 'ACTIVA'; operations: number; wins: number; losses: number; win_rate?: number; equity_final: number | null; final_result_usdt: number | null; snapshot_final_result_usdt?: number | null; forward_final_result_usdt?: number | null; snapshot_operations?: number; snapshot_wins?: number; snapshot_losses?: number; forward_operations?: number; forward_wins?: number; forward_losses?: number; snapshot?: ScannerSegment | null; forward?: ScannerSegment | null; parameters?: { tp_optimal_percent?: number; loss_limit_percent?: number; tracker_period?: number; stop_percent?: number; initial_balance?: number; risk_percent?: number; leverage?: number; source?: string }; max_balance?: number | null; min_balance?: number | null; loss_limit_percent?: number; tracker_period?: number; stop_percent?: number; initial_balance?: number; risk_percent?: number; leverage?: number; active_parameters?: { status?: string; source?: string; tracker_period?: number; stop_percent?: number; target_percent?: number; minroe_limit_percent?: number; initial_balance?: number; risk_percent?: number; leverage?: number; risk_usdt?: number; bars?: number; last_bar_time?: number | null; parameter_version?: number }; variation_average_pct?: number; window_seconds?: number; snapshot_hours?: number; evaluation_hours?: number; split_time?: number; last_bar_time: number | null; bars: number; operation_details?: TrackerScannerOperation[]; error?: string; profiling?: { total_ms?: number; stages?: Array<{ stage: string; total_ms: number; last_ms: number; max_ms: number; count: number }> } };
  type WalkForwardSegment = { operations: number; wins: number; losses: number; win_rate: number; average_duration_minutes: number | null; final_result_usdt: number; equity_final: number; max_balance: number; min_balance: number; loss_limit_percent: number; tp_optimal_percent: number; tracker_period: number; stop_percent: number; start_time: number; last_bar_time: number; bars: number };
  type WalkForwardResult = { symbol: string; status: string; updated_at: number; snapshot_hours: number; evaluation_hours: number; split_time: number; parameters: { tp_optimal_percent: number; loss_limit_percent: number; tracker_period: number; stop_percent: number; initial_balance: number; risk_percent: number; leverage: number; source?: string }; snapshot: WalkForwardSegment; forward: WalkForwardSegment; error?: string };
  type ScannerSnapshot = { scan_id?: string | null; last_scanned_at?: number | null; updated_at?: number | null; age_seconds?: number; freshness: 'EMPTY' | 'FRESH' | 'STALE'; config?: Record<string, number | string> | null; universe: ActiveMarketSymbol[]; symbols: ScannerAnalysis[]; window_seconds?: number };
  type ScannerSortKey = 'operations' | 'wins' | 'losses' | 'tp_optimal_percent' | 'average_duration_minutes' | 'final_result_usdt' | 'snapshot_final_result_usdt' | 'forward_operations';
  const [activeMarketSymbols, setActiveMarketSymbols] = useState<ActiveMarketSymbol[]>([]);
  const [scannerAnalysisBySymbol, setScannerAnalysisBySymbol] = useState<Record<string, ScannerAnalysis>>({});
  const scannerAnalysisBySymbolRef = useRef(scannerAnalysisBySymbol);
  scannerAnalysisBySymbolRef.current = scannerAnalysisBySymbol;
  const [trackerScannerDetail, setTrackerScannerDetail] = useState<ScannerAnalysis | null>(null);
  const trackerDetailsCacheRef = useRef(new Map<string, ScannerAnalysis>());
  const [walkForwardResult, setWalkForwardResult] = useState<WalkForwardResult | null>(null);
  const [walkForwardError, setWalkForwardError] = useState('');
  const [trackerDetailStatus, setTrackerDetailStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [trackerDetailError, setTrackerDetailError] = useState('');
  const [scannerSort, setScannerSort] = useState<{ key: ScannerSortKey; direction: 'asc' | 'desc' }>({ key: 'operations', direction: 'desc' });
  const scannerProfilerRef = useRef(new Profiling('scanner'));
  const [scannerProfiling, setScannerProfiling] = useState<ProfilingSnapshot>(() => scannerProfilerRef.current.snapshot());
  const [scannerAnalysisProgress, setScannerAnalysisProgress] = useState<{ completed: number; total: number; phase?: string; currentSymbol?: string; completedSymbols?: string[] }>({ completed: 0, total: 0 });
  const [scannerLastScannedAt, setScannerLastScannedAt] = useState<number | null>(null);
  const [scannerSnapshotFreshness, setScannerSnapshotFreshness] = useState<'EMPTY' | 'FRESH' | 'STALE'>('EMPTY');
  const [scannerWindowHours, setScannerWindowHours] = useState(() => {
    const stored = Number(localStorage.getItem('helloworld-scanner-window-hours') ?? WALK_FORWARD_SNAPSHOT_HOURS);
    return Number.isFinite(stored) ? Math.max(1, Math.min(8, Math.round(stored))) : WALK_FORWARD_SNAPSHOT_HOURS;
  });
  const [scannerRefreshRequest, setScannerRefreshRequest] = useState(0);
  const manualScanModeRef = useRef<'manual' | 'combined' | null>(null);
  const manualScanRequestedTargetRef = useRef<number | null>(null);
  const [manualScanAppliedTargetPercent, setManualScanAppliedTargetPercent] = useState<number | null>(() => {
    const saved = Number(localStorage.getItem('helloworld-manual-scan-applied-tp-percent'));
    return Number.isFinite(saved) && saved >= .05 && saved <= 20 ? Number(saved.toFixed(2)) : null;
  });
  const [manualScanModeActive, setManualScanModeActive] = useState<'manual' | 'combined' | null>(null);
  const manualCombinedWindowRef = useRef<{ startTime: number; finishTime: number }>({ startTime: 0, finishTime: 0 });
  const [manualScannerBarsBySymbol, setManualScannerBarsBySymbol] = useState<Record<string, MarketBar[]>>({});
  const manualScannerBarsBySymbolRef = useRef(manualScannerBarsBySymbol);
  manualScannerBarsBySymbolRef.current = manualScannerBarsBySymbol;
  const [manualCombinedScanResultsBySymbol, setManualCombinedScanResultsBySymbol] = useState<Record<string, ManualScannerCombinedResult>>({});
  const [manualScanNBalanceCurvesBySymbol, setManualScanNBalanceCurvesBySymbol] = useState<Record<string, ManualNBalanceCurveArtifact>>({});
  const manualScanNBalanceCurvesRef = useRef(manualScanNBalanceCurvesBySymbol);
  manualScanNBalanceCurvesRef.current = manualScanNBalanceCurvesBySymbol;
  const manualNBalanceCurveJobsRef = useRef(new Map<string, Promise<ManualNBalanceCurveArtifact>>());
  const [manualScannerCachedResultsBySymbol, setManualScannerCachedResultsBySymbol] = useState<Record<string, ManualScannerDisplayResult>>({});
  const manualScannerDisplayResultsRef = useRef<Record<string, ManualScannerDisplayResult | null>>({});
  const [manualForwardStartBySymbol, setManualForwardStartBySymbol] = useState<Record<string, number>>(() => {
    try {
      const stored = JSON.parse(localStorage.getItem('helloworld-manual-forward-start-by-symbol') ?? '{}') as Record<string, unknown>;
      return Object.fromEntries(Object.entries(stored).filter(([, value]) => typeof value === 'number' && Number.isFinite(value))) as Record<string, number>;
    } catch { return {}; }
  });
  const [manualForwardBoundaryBySymbol, setManualForwardBoundaryBySymbol] = useState<Record<string, number>>(() => {
    try {
      const stored = JSON.parse(localStorage.getItem('helloworld-manual-forward-boundary-by-symbol-v2') ?? '{}') as Record<string, unknown>;
      return Object.fromEntries(Object.entries(stored).filter(([, value]) => typeof value === 'number' && Number.isFinite(value))) as Record<string, number>;
    } catch { return {}; }
  });
  const manualForwardFitRef = useRef<{ key: string; targetPercent: number; calibrationPnl: number; curve: ManualTpEquityPoint[] } | null>(null);
  const [manualForwardCutStudy, setManualForwardCutStudy] = useState<{ symbol: string; startTime: number; cutTime: number; forwardStartTime: number; forwardFinishTime: number; loading: boolean; result?: ManualTrackerCutResult; error?: string } | null>(null);
  const scannerLastScannedAtRef = useRef<number | null>(null);
  const [activeMarketLoading, setActiveMarketLoading] = useState(false);
  const [activeMarketError, setActiveMarketError] = useState('');
  const [productionWorkerError, setProductionWorkerError] = useState('');
  const runningWorkerSymbol = productionWorkerRunning ? productionWorkerStatus?.symbol?.toUpperCase() ?? null : null;
  const scannerCardSymbols: ActiveMarketSymbol[] = runningWorkerSymbol && !activeMarketSymbols.some(candidate => candidate.symbol.toUpperCase() === runningWorkerSymbol)
    ? [...activeMarketSymbols, {
      symbol: runningWorkerSymbol,
      last_price: Number(productionWorkerStatus?.tracker_operation?.current_price ?? productionWorkerStatus?.operation?.current_price ?? 0),
      change_pct: 0, movement_pct: 0, range_pct: 0, quote_volume: 0, trades: 0, score: 0,
      max_leverage: null, horizon: 10, interval: '5m', variation_sum_pct: 0, variation_average_pct: 0,
    }]
    : activeMarketSymbols;
  const selectableSymbols = [...new Set([...brokerSymbols, ...activeMarketSymbols.map(candidate => candidate.symbol), ...(runningWorkerSymbol ? [runningWorkerSymbol] : [])])];

  useEffect(() => scannerProfilerRef.current.subscribe(setScannerProfiling), []);

  useEffect(() => {
    localStorage.setItem('helloworld-scanner-window-hours', String(scannerWindowHours));
  }, [scannerWindowHours]);

  // Hydrate the last shared scan on page load without starting a new scan.
  useEffect(() => {
    let active = true;
    try {
      const cached = JSON.parse(localStorage.getItem(SCANNER_SNAPSHOT_CACHE_KEY) ?? 'null') as ScannerSnapshot | null;
      if (cached && Array.isArray(cached.universe) && Array.isArray(cached.symbols)) {
        const cachedUniverse = cached.universe.filter(candidate => candidate && /^[A-Z0-9]{1,32}USDT$/.test(String(candidate.symbol ?? '')));
        const cachedRows = cached.symbols.filter(row => row && /^[A-Z0-9]{1,32}USDT$/.test(String(row.symbol ?? '')));
        setActiveMarketSymbols(cachedUniverse);
        setScannerAnalysisBySymbol(Object.fromEntries(cachedRows.map(row => [row.symbol, row])));
        const cachedScanTime = cached.last_scanned_at ?? cached.updated_at ?? null;
        scannerLastScannedAtRef.current = cachedScanTime;
        setScannerLastScannedAt(cachedScanTime);
        setScannerSnapshotFreshness(cached.freshness === 'EMPTY' ? 'EMPTY' : 'STALE');
        setScannerAnalysisProgress({ completed: cachedRows.length, total: cachedRows.length });
        const cachedHours = Number(cached.config?.snapshot_hours);
        if (Number.isFinite(cachedHours) && cachedHours >= 1 && cachedHours <= 8) setScannerWindowHours(Math.round(cachedHours));
      }
    } catch {
      try { localStorage.removeItem(SCANNER_SNAPSHOT_CACHE_KEY); } catch { /* Cache storage is optional. */ }
    }
    const loadSavedScannerSnapshot = async () => {
      try {
        const latest = await fetchJson<ScannerSnapshot>(`${apiUrl}/market/binance/scanner-snapshot`, {
          headers: auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : undefined,
          credentials: 'include',
        });
        if (!active) return;
        try { localStorage.setItem(SCANNER_SNAPSHOT_CACHE_KEY, JSON.stringify(latest)); } catch { /* Keep the live scan usable when browser storage is full. */ }
        const savedUniverse = Array.isArray(latest.universe) ? latest.universe : [];
        const savedRows = Array.isArray(latest.symbols) ? latest.symbols : [];
        setActiveMarketSymbols(savedUniverse);
        setScannerAnalysisBySymbol(Object.fromEntries(savedRows.map(row => [row.symbol, row])));
        const lastScannedAt = latest.last_scanned_at ?? latest.updated_at ?? null;
        scannerLastScannedAtRef.current = lastScannedAt;
        setScannerLastScannedAt(lastScannedAt);
        setScannerSnapshotFreshness(latest.freshness);
        setScannerAnalysisProgress({ completed: savedRows.length, total: savedRows.length });
        const savedHours = Number(latest.config?.snapshot_hours);
        if (Number.isFinite(savedHours) && savedHours >= 1 && savedHours <= 8) setScannerWindowHours(Math.round(savedHours));
      } catch (error) {
        if (active) setActiveMarketError(error instanceof Error ? error.message : 'No se pudo cargar el último scan guardado.');
      }
    };
    void loadSavedScannerSnapshot();
    return () => { active = false; };
  }, [apiUrl, auth.accessToken]);

  // The full universe scan runs only after an explicit click on SCAN.
  useEffect(() => {
    if (scannerRefreshRequest === 0 || broker !== 'binance') return;
    const manualScanMode = manualScanModeRef.current;
    const manualScanTargetForRun = manualScanMode === 'manual' ? manualScanRequestedTargetRef.current : null;
    if (manualScanMode === 'manual') manualScanRequestedTargetRef.current = null;
    const loadManualTrackerData = manualScanMode !== null;
    manualScanModeRef.current = null;
    setManualScanModeActive(manualScanMode);
    if (loadManualTrackerData) {
      setScannerAnalysisProgress({ completed: 0, total: 0, phase: 'LIQUIDEZ', currentSymbol: undefined, completedSymbols: [] });
    }
    let active = true;
    const runManualScanner = async () => {
      setActiveMarketLoading(true);
      setActiveMarketError('');
      scannerProfilerRef.current.reset();
      try {
        const payload = await scannerProfilerRef.current.measure('scanner.active_markets', () => fetchJson<{ symbols?: ActiveMarketSymbol[] }>(`${apiUrl}/market/binance/active-symbols?limit=20&min_movement_pct=0.5&horizon=10&interval=5m`, {
          headers: auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : undefined,
          credentials: 'include',
        }));
        const markets = Array.isArray(payload.symbols) ? payload.symbols : [];
        if (!active) return;
        const validMarkets = markets.filter(candidate => /^[A-Z0-9]{1,32}USDT$/.test(String(candidate.symbol ?? '').trim().toUpperCase()));
        setScannerAnalysisProgress({ completed: 0, total: validMarkets.length, phase: 'SNAPSHOT', currentSymbol: undefined, completedSymbols: [] });
        if (!validMarkets.length && markets.length) throw new Error('El universo no contiene símbolos Binance USDT válidos.');
        const universe = validMarkets.map(candidate => ({
          ...candidate,
          symbol: candidate.symbol.trim().toUpperCase(),
          leverage: Math.min(scannerTheoreticalLeverage, maxLeverageFor('binance', candidate.symbol)),
        }));
        let stopProgressPolling = false;
        const pollSharedScanProgress = async () => {
          while (active && !stopProgressPolling) {
            try {
              const progress = await fetchJson<{ status?: string; phase?: string; completed?: number; total?: number; current_symbol?: string | null; completed_symbols?: string[] }>(`${apiUrl}/market/binance/scanner-progress`, {
                headers: auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : undefined,
                credentials: 'include',
                cache: 'no-store',
              });
              if (active && progress.status === 'RUNNING') setScannerAnalysisProgress({
                completed: progress.completed ?? 0,
                total: progress.total ?? universe.length,
                phase: progress.phase?.toUpperCase() ?? 'SNAPSHOT',
                currentSymbol: progress.current_symbol ?? undefined,
                completedSymbols: progress.completed_symbols ?? [],
              });
            } catch { /* The scan result request remains authoritative if progress polling fails. */ }
            if (!stopProgressPolling) await new Promise<void>(resolve => window.setTimeout(resolve, 100));
          }
        };
        const progressTask = pollSharedScanProgress();
        let snapshot: ScannerSnapshot;
        try {
          snapshot = await scannerProfilerRef.current.measure('scanner.shared_snapshot', () => fetchJson<ScannerSnapshot>(`${apiUrl}/market/binance/scanner-snapshot`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : {}) },
            credentials: 'include',
            body: JSON.stringify({ symbols: universe, window_hours: scannerWindowHours, tracker_period: trackerPeriod, stop_percent: binanceStopPercent, initial_balance: paperInitialBalance, risk_percent: paperRiskPercent }),
          }));
        } finally {
          stopProgressPolling = true;
          await progressTask;
        }
        if (!active) return;
        const savedUniverse = Array.isArray(snapshot.universe) ? snapshot.universe : universe;
        const savedRows = Array.isArray(snapshot.symbols) ? snapshot.symbols : [];
        if (manualScanMode === 'combined') {
          const hasClosedCandleTime = (row: ScannerAnalysis) => typeof row.last_bar_time === 'number' && Number.isFinite(row.last_bar_time) && row.last_bar_time > 0;
          const selectedScanRow = savedRows.find(row => row.symbol.toUpperCase() === symbol.toUpperCase() && hasClosedCandleTime(row))
            ?? savedRows.find(hasClosedCandleTime);
          const latestClosedCandleTime = Number(selectedScanRow?.last_bar_time);
          const markerWindow = trailingManualScanWindow(latestClosedCandleTime, MANUAL_SCAN_INITIAL_BACK_HOURS);
          if (markerWindow) {
            setManualForwardStartBySymbol(current => ({ ...current, [symbol]: markerWindow.startTime }));
            setManualForwardBoundaryBySymbol(current => ({ ...current, [symbol]: markerWindow.finishTime }));
            manualCombinedWindowRef.current = markerWindow;
            manualForwardFitRef.current = null;
          }
        }
        setActiveMarketSymbols(savedUniverse);
        setScannerAnalysisBySymbol(Object.fromEntries(savedRows.map(row => [row.symbol, row])));
        const lastScannedAt = snapshot.last_scanned_at ?? snapshot.updated_at ?? null;
        scannerLastScannedAtRef.current = lastScannedAt;
        setScannerLastScannedAt(lastScannedAt);
        setScannerSnapshotFreshness(snapshot.freshness);
        setScannerAnalysisProgress({ completed: loadManualTrackerData ? 0 : savedRows.length, total: loadManualTrackerData ? savedUniverse.length : savedRows.length, phase: loadManualTrackerData ? 'HISTORIAL' : 'COMPLETADO', currentSymbol: undefined, completedSymbols: loadManualTrackerData ? [] : savedRows.map(row => row.symbol) });
        setActiveMarketError(savedRows.some(row => row.status === 'ERROR' || row.status === 'STALE')
          ? 'El snapshot compartido contiene símbolos con datos stale o error.'
          : snapshot.freshness === 'STALE' ? 'El snapshot compartido está desactualizado.' : '');
        if (loadManualTrackerData) {
          const loadedBarsBySymbol: Record<string, MarketBar[]> = {};
          let nextIndex = 0;
          const completedSymbols: string[] = [];
          const failedSymbols: Array<{ symbol: string; message: string }> = [];
          const skippedSymbols: string[] = [];
          const worker = async () => {
            while (active) {
              const index = nextIndex++;
              if (index >= savedUniverse.length) return;
              const candidate = savedUniverse[index];
              const isCombinedScan = manualScanMode === 'combined';
              if (active) setScannerAnalysisProgress(current => ({ ...current, phase: 'HISTORIAL', currentSymbol: candidate.symbol }));
              try {
                const minimumBars = isCombinedScan ? 960 : 480;
                const lastClosedCandleTime = Math.floor(Date.now() / 60_000) * 60 - 60;
                const cachedBars = await readCachedBars(candidate.symbol, '1m');
                const cachedClosedBars = cachedBars
                  .filter(bar => bar.time <= lastClosedCandleTime && Number.isFinite(bar.open) && Number.isFinite(bar.high) && Number.isFinite(bar.low) && Number.isFinite(bar.close))
                  .slice(-minimumBars);
                const cachedBarsAreFresh = cachedClosedBars.length >= minimumBars
                  && cachedClosedBars[cachedClosedBars.length - 1]?.time >= lastClosedCandleTime;
                let bars: MarketBar[] = cachedClosedBars;
                if (!cachedBarsAreFresh) {
                  try {
                    const payload = await fetchJson<{ bars?: Array<MarketBar & { closed?: boolean }> }>(`${apiUrl}/market/binance/candles/${encodeURIComponent(candidate.symbol)}?interval=1m&limit=${isCombinedScan ? 1001 : 481}`, {
                      headers: auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : {},
                      credentials: 'include',
                    });
                    const fetchedBars = (Array.isArray(payload.bars) ? payload.bars : [])
                      .filter(bar => bar.closed !== false && bar.time <= lastClosedCandleTime && Number.isFinite(bar.time) && Number.isFinite(bar.open) && Number.isFinite(bar.high) && Number.isFinite(bar.low) && Number.isFinite(bar.close))
                      .slice(-minimumBars)
                      .map(({ time, open, high, low, close }) => ({ time, open, high, low, close }));
                    // Keep the local snapshot visible when a slow/failed request
                    // cannot refresh it. An empty response must never erase usable data.
                    if (fetchedBars.length > 0) bars = fetchedBars;
                  } catch (error) {
                    if (cachedClosedBars.length === 0) throw error;
                  }
                }
                if (!bars.length) throw new Error(`No hay velas cerradas para ${candidate.symbol}.`);
                if (!cachedBarsAreFresh && bars !== cachedClosedBars) await cacheBars(candidate.symbol, '1m', bars);
                loadedBarsBySymbol[candidate.symbol] = bars;
              } catch (error) {
                failedSymbols.push({ symbol: candidate.symbol, message: error instanceof Error ? error.message : 'Error de red' });
                loadedBarsBySymbol[candidate.symbol] = [];
              } finally {
                completedSymbols.push(candidate.symbol);
                if (active) setScannerAnalysisProgress({ completed: completedSymbols.length, total: savedUniverse.length, phase: 'HISTORIAL', currentSymbol: undefined, completedSymbols: [...completedSymbols] });
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(4, savedUniverse.length) }, () => worker()));
          if (active) setManualScannerBarsBySymbol(current => ({
            ...current,
            ...Object.fromEntries(Object.entries(loadedBarsBySymbol).filter(([, bars]) => bars.length > 0)),
          }));
          if (active && manualScanMode === 'manual' && manualScanTargetForRun != null) {
            setManualScanAppliedTargetPercent(manualScanTargetForRun);
            localStorage.setItem('helloworld-manual-scan-applied-tp-percent', String(manualScanTargetForRun));
          }
          if (active && manualScanMode === 'combined') {
            const optimizedTargets: Record<string, number> = {};
            const completedCombined: string[] = [];
            setScannerAnalysisProgress({ completed: 0, total: savedUniverse.length, phase: 'BACK/FWD', currentSymbol: undefined, completedSymbols: [] });
            const processCombinedCandidate = async (candidate: ActiveMarketSymbol) => {
              const bars = loadedBarsBySymbol[candidate.symbol] ?? [];
              const candidateLatestClosedTime = Number(bars[bars.length - 1]?.time);
              const requestedWindow = trailingManualScanWindow(candidateLatestClosedTime, MANUAL_SCAN_INITIAL_BACK_HOURS)
                ?? manualCombinedWindowRef.current;
              if (active) setScannerAnalysisProgress({ completed: completedCombined.length, total: savedUniverse.length, phase: 'BACK/FWD', currentSymbol: candidate.symbol, completedSymbols: [...completedCombined] });
              const resolvedWindow = resolveManualScanWindow(
                bars,
                requestedWindow,
                manualForwardMinimumSegmentBars(manualTrackerEffectivePeriod),
              );
              if (resolvedWindow) {
                const { startIndex, cutIndex: finishIndex, forwardStartIndex, forwardEndIndex: forwardFinishIndex } = resolvedWindow;
                const leverage = candidate.leverage ?? manualTrackerLeverage;
                const signature = manualCombinedCacheSignature(bars, {
                  startIndex,
                  cutIndex: finishIndex,
                  forwardStartIndex,
                  forwardEndIndex: forwardFinishIndex,
                  period: manualTrackerEffectivePeriod,
                  stop: manualTrackerStopPercent,
                  leverage,
                  deferWinningCloseToFiveMinuteBoundary: manualTrackerWaitForFiveMinuteClose,
                });
                const cacheKey = `manual-scan-artifact-v2:${candidate.symbol}`;
                let combined: ManualScannerCombinedResult;
                try {
                  const cachedArtifact = await readCachedAnalysis<ManualScanArtifact>(cacheKey, Number.MAX_SAFE_INTEGER);
                  const cachedLegacy = cachedArtifact ? null : await readCachedAnalysis<{ signature: string; result: ManualScannerCombinedResult }>(`manual-tp-forward-v5:${candidate.symbol}`, Number.MAX_SAFE_INTEGER);
                  if (cachedArtifact?.schemaVersion === 3 && cachedArtifact.symbol === candidate.symbol && cachedArtifact.signature === signature && hasMaxBalanceTpCurve(cachedArtifact.result.calibrationTpEquityCurve)) {
                    combined = cachedArtifact.result;
                  } else if (cachedLegacy?.signature === signature && hasMaxBalanceTpCurve(cachedLegacy.result.calibrationTpEquityCurve)) {
                    combined = cachedLegacy.result;
                  } else {
                    const result = await analyzeManualTrackerInWorker({
                      bars,
                      startIndex,
                      cutIndex: finishIndex,
                      forwardStartIndex,
                      forwardEndIndex: forwardFinishIndex,
                      trackerPeriod: manualTrackerEffectivePeriod,
                      stopPercent: manualTrackerStopPercent,
                      leverage,
                      deferWinningCloseToFiveMinuteBoundary: manualTrackerWaitForFiveMinuteClose,
                    });
                    combined = {
                      ...result,
                      symbol: candidate.symbol,
                      startTime: Number(bars[startIndex]?.time ?? requestedWindow.startTime),
                      forwardStartTime: Number(bars[forwardStartIndex]?.time ?? requestedWindow.finishTime),
                      forwardEndTime: Number(bars[forwardFinishIndex]?.time ?? requestedWindow.finishTime),
                      deferWinningCloseToFiveMinuteBoundary: manualTrackerWaitForFiveMinuteClose,
                    };
                  }
                  combined = { ...combined, deferWinningCloseToFiveMinuteBoundary: manualTrackerWaitForFiveMinuteClose };
                  // Store the exact closed candles and their complete derived result
                  // together. The chart can then hydrate from one scan artifact.
                  if (active) await cacheAnalysis(cacheKey, {
                    schemaVersion: 3,
                    scanId: snapshot.scan_id ?? null,
                    symbol: candidate.symbol,
                    signature,
                    savedAt: Date.now(),
                    bars,
                    result: combined,
                  } satisfies ManualScanArtifact);
                } catch (error) {
                  failedSymbols.push({ symbol: candidate.symbol, message: error instanceof Error ? error.message : 'Falló el cálculo Back/Forward' });
                  if (active) setManualCombinedScanResultsBySymbol(current => current[candidate.symbol] && current[candidate.symbol].status !== 'SCAN_ERROR'
                    ? current
                    : ({ ...current, [candidate.symbol]: emptyManualScannerCombinedResult(candidate.symbol, Number(bars[startIndex]?.time ?? requestedWindow.startTime), Number(bars[finishIndex]?.time ?? requestedWindow.finishTime), 'SCAN_ERROR') }));
                  completedCombined.push(candidate.symbol);
                  if (active) setScannerAnalysisProgress({ completed: completedCombined.length, total: savedUniverse.length, phase: 'BACK/FWD', currentSymbol: undefined, completedSymbols: [...completedCombined] });
                  return;
                }
                if (combined.targetPercent != null) optimizedTargets[candidate.symbol] = combined.targetPercent;
                // Publish each symbol as soon as its Back/Forward result is
                // ready so the Back value does not remain blank until the
                // slowest symbol finishes the full universe.
                if (active) {
                  setManualCombinedScanResultsBySymbol(current => ({ ...current, [candidate.symbol]: combined }));
                  // The selected chart should switch to its exact prefabricated
                  // window and TP as soon as that symbol finishes, without
                  // waiting for the other scanner symbols to complete.
                  if (candidate.symbol === symbol) {
                    setManualForwardStartBySymbol(current => ({ ...current, [candidate.symbol]: combined.startTime }));
                    setManualForwardBoundaryBySymbol(current => ({ ...current, [candidate.symbol]: combined.cutTime }));
                    manualCombinedWindowRef.current = { startTime: combined.startTime, finishTime: combined.cutTime };
                    if (combined.targetPercent != null) {
                      setManualTrackerTargetPercent(combined.targetPercent);
                      setManualTrackerTargetDraft(combined.targetPercent.toFixed(2));
                      setManualTrackerTargetsBySymbol(current => ({ ...current, [candidate.symbol]: combined.targetPercent! }));
                      localStorage.setItem('helloworld-manual-tracker-tp-percent', String(combined.targetPercent));
                    }
                  }
                }
              } else if (bars.length <= manualTrackerEffectivePeriod) {
                if (!failedSymbols.some(failure => failure.symbol === candidate.symbol)) skippedSymbols.push(`${candidate.symbol} (historial insuficiente para N=${manualTrackerEffectivePeriod})`);
                if (active) setManualCombinedScanResultsBySymbol(current => current[candidate.symbol] ? current : ({ ...current, [candidate.symbol]: emptyManualScannerCombinedResult(candidate.symbol, requestedWindow.startTime, requestedWindow.finishTime, failedSymbols.some(failure => failure.symbol === candidate.symbol) ? 'SCAN_ERROR' : 'NOT_ENOUGH_HISTORY') }));
              } else {
                skippedSymbols.push(`${candidate.symbol} (marcadores Back fuera del historial o ventana demasiado corta)`);
                if (active) setManualCombinedScanResultsBySymbol(current => current[candidate.symbol] ? current : ({ ...current, [candidate.symbol]: emptyManualScannerCombinedResult(candidate.symbol, requestedWindow.startTime, requestedWindow.finishTime, 'NOT_ENOUGH_HISTORY') }));
              }
              completedCombined.push(candidate.symbol);
              if (active) setScannerAnalysisProgress({ completed: completedCombined.length, total: savedUniverse.length, phase: 'BACK/FWD', currentSymbol: undefined, completedSymbols: [...completedCombined] });
            };
            let combinedIndex = 0;
            const combinedWorker = async () => {
              while (active) {
                const candidate = savedUniverse[combinedIndex++];
                if (!candidate) return;
                await processCombinedCandidate(candidate);
              }
            };
            await Promise.all(Array.from({ length: Math.min(3, savedUniverse.length) }, () => combinedWorker()));
            if (active && Object.keys(optimizedTargets).length) {
              setManualTrackerOptimalTargetsBySymbol(current => ({ ...current, ...optimizedTargets }));
              setManualTrackerTargetsBySymbol(current => {
                const next = { ...current, ...optimizedTargets };
                localStorage.setItem('helloworld-manual-tracker-tp-by-symbol', JSON.stringify(next));
                return next;
              });
              if (optimizedTargets[symbol] != null) {
                localStorage.setItem('helloworld-manual-tracker-tp-percent', String(optimizedTargets[symbol]));
              }
            }
          }
          if (active && manualScanMode === 'manual') setScannerAnalysisProgress({ completed: savedUniverse.length, total: savedUniverse.length, phase: 'COMPLETADO', currentSymbol: undefined, completedSymbols: savedUniverse.map(candidate => candidate.symbol) });
          if (active && manualScanMode === 'combined') setScannerAnalysisProgress(current => ({ ...current, phase: 'COMPLETADO', currentSymbol: undefined }));
          if (active && (failedSymbols.length > 0 || (manualScanMode === 'combined' && skippedSymbols.length > 0))) {
            const failures = failedSymbols.length ? `Falló la descarga o el cálculo de ${failedSymbols.slice(0, 4).map(failure => `${failure.symbol} (${failure.message})`).join(', ')}${failedSymbols.length > 4 ? ` y ${failedSymbols.length - 4} más` : ''}.` : '';
            const skipped = manualScanMode === 'combined' && skippedSymbols.length ? ` No se recalcularon ${skippedSymbols.length}: ${skippedSymbols.slice(0, 4).join(', ')}${skippedSymbols.length > 4 ? ` y ${skippedSymbols.length - 4} más` : ''}.` : '';
            setActiveMarketError(`Scan Manual parcial. ${failures}${skipped}`.trim());
          }
        }
      } catch (error) {
        if (active) {
          const message = error instanceof Error ? error.message : 'No se pudo completar el scan.';
          const lastSnapshot = scannerLastScannedAtRef.current;
          setScannerAnalysisProgress(current => ({ ...current, phase: 'ERROR', currentSymbol: undefined }));
          if (lastSnapshot != null && Date.now() / 1000 - lastSnapshot > 180) setScannerSnapshotFreshness('STALE');
          setActiveMarketError(message);
        }
      } finally {
        if (active) {
          setActiveMarketLoading(false);
          setManualScanModeActive(null);
        }
      }
    };
    void runManualScanner();
    return () => { active = false; };
  }, [scannerRefreshRequest]);

  // Restore the last completed Manual Tracker scan after a reload. The full
  // Back/Forward record includes operation details for the chart; the compact
  // per-symbol value also preserves regular manual scans that only fetched bars.
  useEffect(() => {
    if (!showManualTracker || broker !== 'binance' || activeMarketLoading || !activeMarketSymbols.length) return;
    let active = true;
    const restoreManualScanCache = async () => {
      const cachedRows = await Promise.all(activeMarketSymbols.map(async candidate => {
        const [artifactV2, artifactV1, combined, compact, cachedBars] = await Promise.all([
          readCachedAnalysis<ManualScanArtifact>(`manual-scan-artifact-v2:${candidate.symbol}`, Number.MAX_SAFE_INTEGER),
          readCachedAnalysis<ManualScanArtifact>(`manual-scan-artifact-v1:${candidate.symbol}`, Number.MAX_SAFE_INTEGER),
          readCachedAnalysis<{ signature: string; result: ManualScannerCombinedResult }>(`manual-tp-forward-v5:${candidate.symbol}`, Number.MAX_SAFE_INTEGER),
          readCachedAnalysis<{ result: ManualScannerDisplayResult }>(`manual-scanner-result-v2:${candidate.symbol}`, Number.MAX_SAFE_INTEGER),
          readCachedBars(candidate.symbol, '1m'),
        ]);
        const artifact = artifactV2 ?? artifactV1;
        const validArtifact = artifact?.schemaVersion === 1
          || artifact?.schemaVersion === 2
          || artifact?.schemaVersion === 3;
        const usableArtifact = Boolean(validArtifact
          && artifact?.symbol === candidate.symbol
          && artifact.result?.symbol === candidate.symbol
          && Array.isArray(artifact.bars)
          && artifact.bars.length > 0);
        return {
          symbol: candidate.symbol,
          combined: usableArtifact ? artifact!.result : combined?.result,
          bars: usableArtifact ? artifact!.bars : cachedBars,
          compact: compact?.result,
        };
      }));
      if (!active) return;
      const restoredCombined = Object.fromEntries(cachedRows.flatMap(row => row.combined?.symbol === row.symbol && row.combined.status !== 'SCAN_ERROR' ? [[row.symbol, row.combined] as const] : []));
      const restoredBars = Object.fromEntries(cachedRows.flatMap(row => row.bars.length ? [[row.symbol, row.bars] as const] : []));
      const restoredCompact = Object.fromEntries(cachedRows.flatMap(row => row.compact?.source === 'MANUAL' && Number.isFinite(row.compact.maxBalance) && Number.isFinite(row.compact.maxPnl) ? [[row.symbol, row.compact] as const] : []));
      // Restore candles before exposing cached operations so chip selection
      // seeds the chart from the same scan window without a second history fetch.
      if (Object.keys(restoredBars).length) setManualScannerBarsBySymbol(current => ({ ...current, ...restoredBars }));
      if (Object.keys(restoredCombined).length) setManualCombinedScanResultsBySymbol(current => ({ ...restoredCombined, ...current }));
      if (Object.keys(restoredCompact).length) setManualScannerCachedResultsBySymbol(current => ({ ...restoredCompact, ...current }));
    };
    void restoreManualScanCache();
    return () => { active = false; };
  }, [showManualTracker, broker, activeMarketLoading, activeMarketSymbols]);

  // Hydrate the selected chart directly from IndexedDB. This path deliberately
  // does not wait for the server's saved scanner universe: a slow connection
  // should not hide a symbol's already-prefabricated Tracker figures.
  useEffect(() => {
    if (!showManualTracker || broker !== 'binance' || !symbol) return;
    let active = true;
    const restoreSelectedManualArtifact = async () => {
      const [artifactV2, artifactV1, combined, compact, cachedBars] = await Promise.all([
        readCachedAnalysis<ManualScanArtifact>(`manual-scan-artifact-v2:${symbol}`, Number.MAX_SAFE_INTEGER),
        readCachedAnalysis<ManualScanArtifact>(`manual-scan-artifact-v1:${symbol}`, Number.MAX_SAFE_INTEGER),
        readCachedAnalysis<{ signature: string; result: ManualScannerCombinedResult }>(`manual-tp-forward-v5:${symbol}`, Number.MAX_SAFE_INTEGER),
        readCachedAnalysis<{ result: ManualScannerDisplayResult }>(`manual-scanner-result-v2:${symbol}`, Number.MAX_SAFE_INTEGER),
        readCachedBars(symbol, '1m'),
      ]);
      if (!active) return;
      const artifact = artifactV2 ?? artifactV1;
      const usableArtifact = Boolean(artifact
        && [1, 2, 3].includes(artifact.schemaVersion)
        && artifact.symbol === symbol
        && artifact.result?.symbol === symbol
        && Array.isArray(artifact.bars)
        && artifact.bars.length > 0);
      const selectedBars = usableArtifact ? artifact!.bars : cachedBars;
      const selectedResult = usableArtifact ? artifact!.result : combined?.result;
      if (selectedBars.length) {
        setManualScannerBarsBySymbol(current => current[symbol]?.length ? current : { ...current, [symbol]: selectedBars });
        // The artifact contains the exact scan candles, so hydrate an empty
        // or partial selected chart directly instead of waiting for the
        // delayed OHLC-cache write or another candle request.
        if (candleBarsRef.current.length < selectedBars.length && chartRef.current && candlesRef.current) {
          const artifactBars = selectedBars.map(bar => ({ time: Number(bar.time) as UTCTimestamp, open: Number(bar.open), high: Number(bar.high), low: Number(bar.low), close: Number(bar.close) }));
          const parsed = candleBarsRef.current.length
            ? mergeBars(artifactBars, candleBarsRef.current)
            : artifactBars;
          candleBarsRef.current = parsed;
          candleDataRef.current = parsed.map(({ time, close }) => ({ time, close }));
          const visibleBars = renderBars(parsed, MAX_ENTRY_RENDER_BARS);
          if (showHeikinAshiRef.current) {
            entryHeikinAshiBarsRef.current = calculateHeikinAshi(visibleBars) as LiveBar[];
            candlesRef.current.setData(entryHeikinAshiBarsRef.current);
          } else candlesRef.current.setData(visibleBars);
          applyDefaultChartViewport(chartRef.current, visibleBars, ENTRY_VIEWPORT_DEFAULTS.bars, ENTRY_VIEWPORT_DEFAULTS.futureBars, ENTRY_VIEWPORT_DEFAULTS.yBelow, ENTRY_VIEWPORT_DEFAULTS.yAbove);
          syncViewportSnapshot(chartRef.current, visibleBars, setEntryViewportSnapshot);
          setReplayStartTime(Number(parsed[parsed.length - 1]?.time) || null);
          setSymbolHistoryReady(true);
          setTrackerRevision(value => value + 1);
        }
      }
      if (selectedResult?.symbol === symbol && selectedResult.status !== 'SCAN_ERROR') {
        setManualCombinedScanResultsBySymbol(current => current[symbol] ? current : { ...current, [symbol]: selectedResult });
      }
      if (compact?.result?.source === 'MANUAL' && Number.isFinite(compact.result.maxBalance) && Number.isFinite(compact.result.maxPnl)) {
        setManualScannerCachedResultsBySymbol(current => current[symbol] ? current : { ...current, [symbol]: compact.result });
      }
    };
    void restoreSelectedManualArtifact().catch(() => undefined);
    return () => { active = false; };
  }, [showManualTracker, broker, symbol]);

  useEffect(() => {
    setSymbolHistoryReady(false);
    setTrackerLossLimitEnabled(false);
    trackerOpenTargetRef.current = null;
    setReplayStartTime(null);
  }, [symbol, broker]);

  useEffect(() => {
    if (!symbolHistoryReady || replayState.active) return;
    const boundary = walkForwardBoundaryTime(candleBarsRef.current);
    if (boundary != null) setReplayStartTime(current => current === boundary ? current : boundary);
  }, [symbolHistoryReady, trackerRevision, replayState.active, symbol, broker]);

  useEffect(() => {
    if (broker !== 'binance' || !showTracker || replayState.active) {
      setTrackerScannerDetail(null);
      setTrackerDetailError('');
      setTrackerDetailStatus('idle');
      return;
    }
    const cachedSummary = scannerAnalysisBySymbolRef.current[symbol];
    const sharedParameters = cachedSummary?.active_parameters;
    const workerParameters = productionWorkerRunning && productionWorkerStatus?.adaptive_parameters
      ? productionWorkerStatus.adaptive_parameters
      : sharedParameters;
    if (cachedSummary?.tp_optimal_percent != null && (cachedSummary.status === 'VALID' || cachedSummary.status === 'STALE')) {
      setBinanceTargetPercent(current => current === cachedSummary.tp_optimal_percent ? current : cachedSummary.tp_optimal_percent!);
      localStorage.setItem('helloworld-binance-target-percent', String(cachedSummary.tp_optimal_percent));
      setTrackerLossLimitEnabled(true);
    }
    let active = true;
    const query = new URLSearchParams({
      symbols: symbol,
      // N is an immediate UI control. Do not let an older cached summary
      // override the value the user just selected while the next snapshot runs.
      tracker_period: String(workerParameters?.tracker_period ?? trackerPeriod),
      stop_percent: String(workerParameters?.stop_percent ?? cachedSummary?.stop_percent ?? binanceStopPercent),
      initial_balance: String(workerParameters?.initial_balance ?? cachedSummary?.initial_balance ?? paperInitialBalance),
      risk_percent: String(workerParameters?.risk_percent ?? cachedSummary?.risk_percent ?? paperRiskPercent),
      leverage: String(workerParameters?.leverage ?? cachedSummary?.leverage ?? scannerSelectedLeverage),
      hours: String(cachedSummary?.snapshot_hours ?? WALK_FORWARD_SNAPSHOT_HOURS),
      limit: '480',
      include_operations: 'true',
      ...(workerParameters?.target_percent != null ? { target_percent: String(workerParameters.target_percent) } : {}),
    });
    const cacheKey = query.toString();
    const cachedDetail = trackerDetailsCacheRef.current.get(cacheKey);
    if (cachedDetail) {
      setTrackerScannerDetail(cachedDetail);
      setTrackerDetailStatus('ready');
    } else {
      setTrackerScannerDetail(null);
      setTrackerDetailStatus('loading');
    }
    setTrackerDetailError('');
    const refreshSelectedTracker = async () => {
      try {
        const payload = await fetchJson<{ symbols?: ScannerAnalysis[] }>(`${apiUrl}/market/binance/scanner-analysis?${query}`, {
          headers: auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : undefined,
          credentials: 'include',
        });
        const row = payload.symbols?.[0];
        if (!active) return;
        if (!row || !row.operation_details || (row.status !== 'VALID' && row.status !== 'STALE')) {
          if (!cachedDetail) {
            setTrackerDetailStatus('error');
            setTrackerDetailError(row?.error ?? 'El scanner no devolvió el detalle de operaciones para este símbolo.');
          }
          return;
        }
        const detail = { ...row, active_parameters: workerParameters };
        trackerDetailsCacheRef.current.set(cacheKey, detail);
        if (trackerDetailsCacheRef.current.size > 64) trackerDetailsCacheRef.current.delete(trackerDetailsCacheRef.current.keys().next().value!);
        setTrackerScannerDetail(detail);
        setScannerAnalysisBySymbol(current => {
          const existing = current[symbol];
          return {
            ...current,
            [symbol]: {
              ...existing,
              ...row,
              activity_state: existing?.activity_state,
              variation_average_pct: existing?.variation_average_pct,
              active_parameters: workerParameters ?? existing?.active_parameters ?? row.active_parameters,
            },
          };
        });
        setTrackerDetailStatus('ready');
        setTrackerDetailError('');
        if (row.tp_optimal_percent != null) {
          setBinanceTargetPercent(current => current === row.tp_optimal_percent ? current : row.tp_optimal_percent!);
          localStorage.setItem('helloworld-binance-target-percent', String(row.tp_optimal_percent));
          setTrackerLossLimitEnabled(true);
        }
      } catch (error) {
        if (!active) return;
        if (!cachedDetail) {
          setTrackerDetailStatus('error');
          setTrackerDetailError(error instanceof Error ? error.message : 'No se pudo cargar el detalle del Tracker.');
        }
      }
    };
    void refreshSelectedTracker();
    return () => { active = false; };
  }, [apiUrl, auth.accessToken, binanceStopPercent, broker, paperInitialBalance, paperRiskPercent, productionWorkerRunning, productionWorkerStatus?.adaptive_parameters?.parameter_version, replayState.active, scannerSelectedLeverage, scannerLastScannedAt, showTracker, symbol, trackerPeriod]);

  useEffect(() => {
    const row = broker === 'binance' ? scannerAnalysisBySymbol[symbol] : null;
    if (!row?.snapshot || !row.forward || row.parameters?.tp_optimal_percent == null || row.parameters.loss_limit_percent == null) {
      setWalkForwardResult(null);
      setWalkForwardError(row?.error ?? '');
      return;
    }
    setWalkForwardResult({
      symbol,
      status: row.status,
      updated_at: scannerLastScannedAt ?? Math.floor(Date.now() / 1000),
      snapshot_hours: row.snapshot_hours ?? WALK_FORWARD_SNAPSHOT_HOURS,
      evaluation_hours: row.evaluation_hours ?? WALK_FORWARD_EVALUATION_HOURS,
      split_time: row.split_time ?? row.forward.start_time,
      parameters: {
        tp_optimal_percent: row.parameters.tp_optimal_percent,
        loss_limit_percent: row.parameters.loss_limit_percent,
        tracker_period: row.parameters.tracker_period ?? row.tracker_period ?? trackerPeriod,
        stop_percent: row.parameters.stop_percent ?? row.stop_percent ?? binanceStopPercent,
        initial_balance: row.parameters.initial_balance ?? row.initial_balance ?? paperInitialBalance,
        risk_percent: row.parameters.risk_percent ?? row.risk_percent ?? paperRiskPercent,
        leverage: row.parameters.leverage ?? row.leverage ?? scannerSelectedLeverage,
        source: row.parameters.source,
      },
      snapshot: row.snapshot,
      forward: row.forward,
    });
    setWalkForwardError(row.error ?? '');
  }, [binanceStopPercent, broker, paperInitialBalance, paperRiskPercent, scannerAnalysisBySymbol, scannerLastScannedAt, scannerSelectedLeverage, symbol, trackerPeriod]);

  useEffect(() => {
    if (broker !== 'binance' || activeMarketSymbols.length === 0) return;
    const symbols = activeMarketSymbols.map(candidate => candidate.symbol);
    const requests = [
      ...symbols.map(candidate => preloadRecentBars(candidate, entryInterval, async cached => {
        if (cached.length >= WALK_FORWARD_ENTRY_BARS) return fetchRecentApiBars(apiUrl, candidate, entryInterval, INITIAL_ENTRY_BARS, auth.accessToken, cached);
        const warmWindow = await fetchRecentApiBars(apiUrl, candidate, entryInterval, WALK_FORWARD_ENTRY_BARS, auth.accessToken, []);
        return mergeBars(cached as LiveBar[], warmWindow as LiveBar[]);
      }, WALK_FORWARD_ENTRY_BARS)),
      ...symbols.slice(0, 10).map(candidate => preloadRecentBars(candidate, interval === '1s' ? '1m' : interval, cached => fetchRecentApiBars(apiUrl, candidate, interval === '1s' ? '1m' : interval, INITIAL_CONTEXT_BARS, auth.accessToken, cached))),
    ];
    void Promise.all(requests).catch(() => undefined);
  }, [activeMarketSymbols, apiUrl, auth.accessToken, broker, entryInterval, interval]);

  useEffect(() => {
    const removeSelected = (event: KeyboardEvent) => {
      if ((event.key !== 'Delete' && event.key !== 'Backspace') || selectedDrawings.length === 0) return;
      event.preventDefault();
      setDrawings(current => current.filter((_, index) => !selectedDrawings.includes(index)));
      setSelectedDrawings([]);
      setSelectedDrawing(null);
      activePositionIndexRef.current = null;
      setActivePositionIndex(null);
    };
    window.addEventListener('keydown', removeSelected);
    return () => window.removeEventListener('keydown', removeSelected);
  }, [selectedDrawings]);

  useEffect(() => {
    if (!auth.accessToken) return;
    let active = true;
    paperReadyRef.current = false;
    setPaperReady(false);
    fetchJson<Array<{
        id: string; symbol: string; side: 'long' | 'short'; chart: ChartCanvas; source?: string;
        entry_time: number; entry_price: number; current_time: number; current_price: number;
        stop_time: number; stop_price: number; target_time: number; target_price: number;
        risk_percent?: number | null; quantity?: number | null; notional?: number | null; margin?: number | null; pnl?: number | null;
        status: 'OPEN' | 'CLOSED - WIN' | 'CLOSED - FAILED'; close_reason?: 'TP' | 'SL' | 'MANUAL' | null; updated_at?: string;
      }>>(`${apiUrl}/trading/paper/operations`, {
      headers: { Authorization: `Bearer ${auth.accessToken}` },
      credentials: 'include',
    }).then(operations => {
      if (!active) return;
      const restored = operations.map(operation => ({
        id: operation.id,
        symbol: operation.symbol,
        type: operation.side,
        paper: true,
        engineOwned: operation.source === 'realtime-engine',
        chart: operation.chart,
        start: { time: operation.entry_time as UTCTimestamp, price: operation.entry_price },
        end: { time: operation.current_time as UTCTimestamp, price: operation.current_price },
        stop: { time: operation.stop_time as UTCTimestamp, price: operation.stop_price },
        target: { time: operation.target_time as UTCTimestamp, price: operation.target_price },
        closed: operation.status !== 'OPEN',
        status: operation.status,
        closeReason: operation.close_reason ?? undefined,
        riskPercent: operation.risk_percent ?? undefined,
        quantity: operation.quantity ?? undefined,
        notional: operation.notional ?? undefined,
        margin: operation.margin ?? undefined,
        pnl: operation.pnl ?? undefined,
      } satisfies Drawing));
      setDrawings(current => {
        const paperById = new Map<string, Drawing>(restored.filter(drawing => drawing.id).map(drawing => [drawing.id as string, drawing]));
        current.filter(drawing => drawing.paper && drawing.id).forEach(drawing => { if (drawing.id) paperById.set(drawing.id, drawing); });
        return [...current.filter(drawing => !drawing.paper), ...paperById.values()];
      });
      const activeIndex = restored.findIndex(operation => !operation.closed);
      // Closed trades stay in Paper history, but never render over the live chart.
      setVisibleClosedId(null);
      activePositionIndexRef.current = activeIndex >= 0 ? activeIndex : null;
      setActivePositionIndex(activePositionIndexRef.current);
      paperReadyRef.current = true;
      setPaperReady(true);
      setPaperSyncError('');
    }).catch(reason => {
      if (!active) return;
      setPaperSyncError(reason instanceof Error ? reason.message : 'No se pudieron cargar las paper operations.');
    });
    return () => { active = false; };
  }, [auth.accessToken]);

  useEffect(() => {
    if (!auth.accessToken || !paperReadyRef.current) return;
    const operations = drawings.filter(drawing => drawing.paper && !drawing.engineOwned && drawing.id && (drawing.type === 'long' || drawing.type === 'short'));
    const timer = window.setTimeout(() => {
      void Promise.all(operations.map(async drawing => {
        const response = await fetchWithTransientRetry(`${apiUrl}/trading/paper/operations/${drawing.id}`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${auth.accessToken}`, 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            symbol: drawing.symbol ?? symbol,
            side: drawing.type,
            chart: drawing.chart === 'context' ? 'context' : 'entry',
            entry_time: Number(drawing.start.time), entry_price: drawing.start.price,
            current_time: Number(drawing.end.time), current_price: drawing.end.price,
            stop_time: Number(drawing.stop?.time ?? drawing.end.time), stop_price: drawing.stop?.price ?? drawing.start.price,
            target_time: Number(drawing.target?.time ?? drawing.end.time), target_price: drawing.target?.price ?? drawing.end.price,
            risk_percent: drawing.riskPercent ?? null, quantity: drawing.quantity ?? null, notional: drawing.notional ?? null,
            margin: drawing.margin ?? null, pnl: drawing.pnl ?? null,
            status: drawing.status ?? (drawing.closed ? 'CLOSED - FAILED' : 'OPEN'),
            close_reason: drawing.closeReason ?? null,
          }),
        });
        if (!response.ok) throw new Error('No se pudo guardar una paper operation.');
      })).catch(reason => setPaperSyncError(reason instanceof Error ? reason.message : 'No se pudo guardar una paper operation.'));
    }, 600);
    return () => window.clearTimeout(timer);
  }, [drawings, auth.accessToken, paperReady, symbol]);

  useEffect(() => {
    void trackerRevision;
    nativePriceLinesRef.current.forEach(({ series, line }) => series.removePriceLine(line));
    nativePriceLinesRef.current = [];
    const addLines = (canvas: ChartCanvas, series: ReturnType<ReturnType<typeof createChart>['addSeries']> | null) => {
      if (!series) return;
      // Binance positions are live exchange state and must remain visible in
      // the chart regardless of whether the paper/production panel toggle is
      // currently selected. Paper drawings are kept alongside them so the
      // user can compare both layers without losing the real SL/TP.
      const operationDrawings = productionOnlyRef.current
        ? productionDrawingsRef.current
        : [...drawings, ...productionDrawingsRef.current];
      operationDrawings.forEach((drawing, index) => {
        if (!drawing.paper || (drawing.type !== 'long' && drawing.type !== 'short')) return;
        if (drawing.symbol && drawing.symbol !== symbol) return;
        if (drawing.closed) return;
        // A paper position is shared by both chart views.
        const targetPrice = drawing.target?.price ?? drawing.end.price;
        const stopPrice = drawing.stop?.price;
        if (stopPrice === undefined) return;
        const targetLine = series.createPriceLine({
          id: `${drawing.real ? 'binance' : 'paper'}-${index}-tp-${canvas}`,
          price: targetPrice,
          color: '#3b82f6',
          lineWidth: 3,
          lineStyle: 2,
          lineVisible: true,
          axisLabelVisible: true,
          title: 'TP',
          axisLabelColor: '#2563eb',
          axisLabelTextColor: '#eff6ff',
        });
        const stopLine = series.createPriceLine({
          id: `${drawing.real ? 'binance' : 'paper'}-${index}-sl-${canvas}`,
          price: stopPrice,
          color: '#ef4444',
          lineWidth: 4,
          lineStyle: 2,
          lineVisible: true,
          axisLabelVisible: true,
          title: 'SL',
          axisLabelColor: '#dc2626',
          axisLabelTextColor: '#fff1f2',
        });
        nativePriceLinesRef.current.push({ series, line: targetLine }, { series, line: stopLine });
      });
      if (showTracker) {
      const openTrackerOperation = symbolHistoryReady ? trackerVirtualOperations.find(operation => !operation.closed) : undefined;
      if (openTrackerOperation) {
        const override = trackerLivePriceOverride?.symbol === symbol && trackerLivePriceOverride.operationId === openTrackerOperation.id
          ? trackerLivePriceOverride
          : null;
        const targetPrice = override?.targetPrice ?? openTrackerOperation.target.price;
        const stopPrice = override?.stopPrice ?? openTrackerOperation.stop.price;
        const targetLine = series.createPriceLine({
          id: `tracker-live-${symbol}-${openTrackerOperation.id}-tp-${canvas}`,
          price: targetPrice,
          color: '#3b82f6', lineWidth: 3, lineStyle: 2, lineVisible: true,
          axisLabelVisible: true, title: 'TP', axisLabelColor: '#2563eb', axisLabelTextColor: '#eff6ff',
        });
        const stopLine = series.createPriceLine({
          id: `tracker-live-${symbol}-${openTrackerOperation.id}-sl-${canvas}`,
          price: stopPrice,
          color: '#ef4444', lineWidth: 4, lineStyle: 2, lineVisible: true,
          axisLabelVisible: true, title: 'SL', axisLabelColor: '#dc2626', axisLabelTextColor: '#fff1f2',
        });
        nativePriceLinesRef.current.push({ series, line: targetLine }, { series, line: stopLine });
      }
      }
    };
    addLines('entry', candlesRef.current);
    if (!mobilePwa) addLines('context', overviewCandlesRef.current);
    return () => {
      nativePriceLinesRef.current.forEach(({ series, line }) => series.removePriceLine(line));
      nativePriceLinesRef.current = [];
    };
  }, [drawings, binanceLiveAccount, binanceExecutionIntents, pendingBinanceTp, executionMode, broker, symbol, interval, mobilePwa, visibleClosedId, showTracker, showManualTracker, manualTrackerPeriod, manualTrackerPeriodDraft, manualTrackerEffectivePeriod, symbolHistoryReady, trackerVirtualOperations, trackerLivePriceOverride, trackerPeriod, trackerRevision]);

  useEffect(() => {
    if (!chartStage.current) return;
    const observer = new ResizeObserver(entries => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      setStageSize({ width: rect.width, height: rect.height });
      setViewportRevision(value => value + 1);
    });
    observer.observe(chartStage.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (mobilePwa || !overviewStage.current) return;
    const observer = new ResizeObserver(entries => {
      const rect = entries[0]?.contentRect;
      if (rect) setOverviewSize({ width: rect.width, height: rect.height });
    });
    observer.observe(overviewStage.current);
    return () => observer.disconnect();
  }, [mobilePwa]);

  useEffect(() => {
    if (!chartContainer.current) return;
    activePositionIndexRef.current = null;
    setActivePositionIndex(null);
    const chart = createChart(chartContainer.current, {
      autoSize: true,
      layout: { background: { color: '#080a0d' }, textColor: '#89909b' },
      grid: { vertLines: { color: '#151a20' }, horzLines: { color: '#151a20' } },
      rightPriceScale: { borderColor: '#252a31' },
      localization: { locale: 'es-MX', timeFormatter: (time: Time) => chartTimeLabel(time, timezone, true), priceFormatter: formatPaperPrice },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true },
      // Vertical trackpad wheel is handled below so X and Y zoom together.
      handleScale: { axisPressedMouseMove: false, mouseWheel: false, pinch: true },
      timeScale: { borderColor: '#252a31', timeVisible: true, secondsVisible: false, tickMarkFormatter: (time: Time) => chartTimeLabel(time, timezone, false) },
    });
    const candles = chart.addSeries(CandlestickSeries, { upColor: '#64d39a', downColor: '#f27e7e', borderVisible: false, wickUpColor: '#64d39a', wickDownColor: '#f27e7e', priceFormat: { type: 'price', precision: binanceRules?.price_precision ?? 8, minMove: binanceRules?.tick_size || 0.00000001 } });
    chartRef.current = chart;
    candlesRef.current = candles;
    const wheelHandler = (event: WheelEvent) => zoomChartOnWheel(chart, event);
    chartContainer.current.addEventListener('wheel', wheelHandler, { passive: false });
    const crosshairHandler = (param: any) => setEntryOhlcHover(resolveOhlcHover(param, candles, candleBarsRef.current));
    const clickHandler = (param: any) => {
      if (replayRef.current.active || !param?.time) return;
      const index = candleBarsRef.current.findIndex(bar => Number(bar.time) === Number(param.time));
      if (index >= 0) startReplayAt(index);
    };
    chart.subscribeCrosshairMove(crosshairHandler);
    chart.subscribeClick(clickHandler);
    let hasChartData = false;
    let initializingViewport = false;
    const setDataPreservingRange = (data: Array<{ time: UTCTimestamp; open: number; high: number; low: number; close: number }>) => {
      // A fast stream can arrive before the historical response. Never
      // restore lightweight-charts' provisional empty range on first load.
      const visibleRange = hasChartData ? chart.timeScale().getVisibleLogicalRange() : null;
      candles.setData(data);
      if (visibleRange) chart.timeScale().setVisibleLogicalRange(visibleRange);
      hasChartData = true;
    };
    let active = true;
    const refreshDrawings = () => {
      if (initializingViewport) return;
      syncViewportSnapshot(chart, candleBarsRef.current, setEntryViewportSnapshot);
      const logicalRange = chart.timeScale().getVisibleLogicalRange();
      if (logicalRange && logicalRange.from < 80 && !loadingOlderRef.current && candleBarsRef.current.length > 0) {
        const oldest = Number(candleBarsRef.current[0].time);
        const historyCutoff = Math.floor(Date.now() / 1000) - MAX_CHART_HISTORY_SECONDS;
        if (oldest > historyCutoff) {
          loadingOlderRef.current = true;
          const previousRange = { from: logicalRange.from, to: logicalRange.to };
          const dayStart = Math.max(historyCutoff, oldest - 86400);
          const fetchChunk = (endTime: number, limit: number) => fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${entryInterval}&limit=${limit}&endTime=${Math.max(historyCutoff * 1000, endTime * 1000 - 1)}`).then(response => response.json());
          fetchChunk(oldest, 1000).then(firstRows => {
              if (!active || !Array.isArray(firstRows)) return [];
              const first = firstRows.map(row => ({ time: Math.floor(Number(row[0]) / 1000) as UTCTimestamp, open: Number(row[1]), high: Number(row[2]), low: Number(row[3]), close: Number(row[4]) }));
              const remaining = Math.max(0, Math.round((oldest - dayStart) / 60) - first.length);
              return remaining > 0 && first.length > 0 ? fetchChunk(Number(first[0].time), Math.min(1000, remaining)).then(secondRows => first.concat(Array.isArray(secondRows) ? secondRows.map(row => ({ time: Math.floor(Number(row[0]) / 1000) as UTCTimestamp, open: Number(row[1]), high: Number(row[2]), low: Number(row[3]), close: Number(row[4]) })) : []).sort((left, right) => Number(left.time) - Number(right.time))) : first;
            }).then(older => {
              if (!active || older.length === 0) return;
              candleBarsRef.current = [...older, ...candleBarsRef.current].filter((bar, index, all) => index === 0 || bar.time !== all[index - 1].time);
              candleBarsRef.current = candleBarsRef.current.filter(bar => Number(bar.time) >= historyCutoff);
              void cacheBars(symbol, entryInterval, older);
              candleDataRef.current = candleBarsRef.current.map(({ time, close }) => ({ time, close }));
              const visibleBars = renderBars(candleBarsRef.current, MAX_ENTRY_RENDER_BARS);
              if (showHeikinAshiRef.current) {
                entryHeikinAshiBarsRef.current = calculateHeikinAshi(visibleBars) as LiveBar[];
                setDataPreservingRange(entryHeikinAshiBarsRef.current);
              } else setDataPreservingRange(visibleBars);
              chart.timeScale().setVisibleLogicalRange({ from: previousRange.from + older.length, to: previousRange.to + older.length });
              setViewportRevision(value => value + 1);
            })
            .catch(() => undefined)
            .finally(() => { loadingOlderRef.current = false; });
        }
      }
      setViewportRevision(value => value + 1);
    };
    chart.timeScale().subscribeVisibleTimeRangeChange(refreshDrawings);
    chart.timeScale().subscribeVisibleLogicalRangeChange(refreshDrawings);
    candleDataRef.current = [];
    candleBarsRef.current = [];
    entryHeikinAshiBarsRef.current = [];
    // Seed the chart with the exact scanner window before its async history
    // refresh so cached Tracker drawings never sit over an empty chart.
    const scannerCachedBars = broker === 'binance' ? manualScannerBarsBySymbolRef.current[symbol] ?? [] : [];
    if (scannerCachedBars.length) {
      const parsed = scannerCachedBars.map(bar => ({ time: Number(bar.time) as UTCTimestamp, open: Number(bar.open), high: Number(bar.high), low: Number(bar.low), close: Number(bar.close) }));
      candleBarsRef.current = parsed;
      candleDataRef.current = parsed.map(({ time, close }) => ({ time, close }));
      const visibleBars = renderBars(parsed, MAX_ENTRY_RENDER_BARS);
      initializingViewport = true;
      if (showHeikinAshiRef.current) {
        entryHeikinAshiBarsRef.current = calculateHeikinAshi(visibleBars) as LiveBar[];
        setDataPreservingRange(entryHeikinAshiBarsRef.current);
      } else setDataPreservingRange(visibleBars);
      applyDefaultChartViewport(chart, visibleBars, ENTRY_VIEWPORT_DEFAULTS.bars, ENTRY_VIEWPORT_DEFAULTS.futureBars, ENTRY_VIEWPORT_DEFAULTS.yBelow, ENTRY_VIEWPORT_DEFAULTS.yAbove);
      syncViewportSnapshot(chart, visibleBars, setEntryViewportSnapshot);
      requestAnimationFrame(() => { if (active) initializingViewport = false; });
      setReplayStartTime(Number(parsed[parsed.length - 1]?.time) || null);
      setSymbolHistoryReady(true);
      setTrackerRevision(value => value + 1);
    }
    if (broker === 'ctrader') {
      let polling = 0;
      // A cTrader weekend can contain no candles in the last 24 hours. Keep
      // the entry chart useful without making the worker request an oversized
      // history window.
      const loadCTrader = () => fetch(`${apiUrl}/trading/ctrader/candles/${encodeURIComponent(symbol)}?interval=${entryInterval}&days=1`, { headers: auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : {}, credentials: 'include' })
        .then(response => response.ok ? response.json() : Promise.reject(new Error(`cTrader ${response.status}`)))
        .then(payload => {
          if (!active) return;
          const parsed = parseCTraderCandles(payload);
          if (!parsed.length) return;
          const hadBars = candleBarsRef.current.length > 0;
          candleBarsRef.current = hadBars ? mergeBars(candleBarsRef.current, parsed) : parsed;
          candleDataRef.current = candleBarsRef.current.map(({ time, close }) => ({ time, close }));
          const visibleBars = renderBars(candleBarsRef.current, MAX_ENTRY_RENDER_BARS);
          if (!polling) initializingViewport = true;
          if (hadBars && !showHeikinAshiRef.current) candles.update(candleBarsRef.current[candleBarsRef.current.length - 1]);
          else {
            if (showHeikinAshiRef.current) entryHeikinAshiBarsRef.current = calculateHeikinAshi(visibleBars) as LiveBar[];
            setDataPreservingRange(showHeikinAshiRef.current ? entryHeikinAshiBarsRef.current : visibleBars);
          }
          if (!polling) {
            applyDefaultChartViewport(chart, visibleBars, ENTRY_VIEWPORT_DEFAULTS.bars, ENTRY_VIEWPORT_DEFAULTS.futureBars, ENTRY_VIEWPORT_DEFAULTS.yBelow, ENTRY_VIEWPORT_DEFAULTS.yAbove);
            syncViewportSnapshot(chart, visibleBars, setEntryViewportSnapshot);
            requestAnimationFrame(() => { if (active) initializingViewport = false; });
          }
          polling += 1;
          setTrackerRevision(value => value + 1);
          if (polling === 1) {
            setReplayStartTime(Number(candleBarsRef.current[candleBarsRef.current.length - 1]?.time) || null);
            setSymbolHistoryReady(true);
            setViewportRevision(value => value + 1);
          }
        })
        .catch(() => undefined);
      void loadCTrader();
      const pollTick = () => fetch(`${apiUrl}/trading/ctrader/tick/${encodeURIComponent(symbol)}`, { headers: auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : {}, credentials: 'include' })
        .then(response => response.ok ? response.json() as Promise<{ tick?: { price?: number; time?: number } }> : Promise.reject(new Error('tick unavailable')))
        .then(payload => {
          if (!active || replayRef.current.active || !payload.tick?.price || !payload.tick.time) return;
          const previousBarTime = candleBarsRef.current[candleBarsRef.current.length - 1]?.time;
          candleBarsRef.current = mergeTickBar(candleBarsRef.current, Number(payload.tick.time), Number(payload.tick.price), 60);
          const liveBar = candleBarsRef.current[candleBarsRef.current.length - 1];
          if (liveBar.time !== previousBarTime) {
            trimRollingBars(candleBarsRef.current);
            trimRollingBars(candleDataRef.current);
            trimRollingBars(entryHeikinAshiBarsRef.current);
          }
          upsertLatestClose(candleDataRef.current, liveBar);
          if (showHeikinAshiRef.current) {
            const heikinBar = updateHeikinAshiTail(candleBarsRef.current, entryHeikinAshiBarsRef.current);
            if (heikinBar) candles.update(heikinBar);
          }
          else candles.update(liveBar);
          scheduleViewportRefresh();
          if (candleBarsRef.current[candleBarsRef.current.length - 1]?.time !== previousBarTime) setTrackerRevision(value => value + 1);
        }).catch(() => undefined);
      const candleTimer = window.setInterval(() => void loadCTrader(), 30_000);
      const tickTimer = window.setInterval(pollTick, 1_000);
      void pollTick();
      return () => { active = false; window.clearInterval(candleTimer); window.clearInterval(tickTimer); chart.timeScale().unsubscribeVisibleTimeRangeChange(refreshDrawings); chart.timeScale().unsubscribeVisibleLogicalRangeChange(refreshDrawings); chart.unsubscribeCrosshairMove(crosshairHandler); chart.unsubscribeClick(clickHandler); chartContainer.current?.removeEventListener('wheel', wheelHandler); setEntryOhlcHover(null); chartRef.current = null; candlesRef.current = null; candleDataRef.current = []; candleBarsRef.current = []; entryHeikinAshiBarsRef.current = []; loadingOlderRef.current = false; chart.remove(); };
    }
    // The chart/history uses Binance Futures, so the live stream must use the
    // Futures WebSocket too. Spot streams can silently stop for Futures-only
    // scanner symbols after a symbol switch.
    const stream = createBinanceKlineStream(symbol, entryInterval);
    void readCachedBars(symbol, entryInterval).then(cached => {
      if (!active || cached.length === 0) return;
      const parsed = cached.map(bar => ({ time: Number(bar.time) as UTCTimestamp, open: Number(bar.open), high: Number(bar.high), low: Number(bar.low), close: Number(bar.close) }));
      candleBarsRef.current = candleBarsRef.current.length ? mergeBars(candleBarsRef.current, parsed) : parsed;
      candleDataRef.current = candleBarsRef.current.map(({ time, close }) => ({ time, close }));
      const visibleBars = renderBars(candleBarsRef.current, MAX_ENTRY_RENDER_BARS);
      initializingViewport = true;
      if (showHeikinAshiRef.current) {
        entryHeikinAshiBarsRef.current = calculateHeikinAshi(visibleBars) as LiveBar[];
        setDataPreservingRange(entryHeikinAshiBarsRef.current);
      } else setDataPreservingRange(visibleBars);
      applyDefaultChartViewport(chart, visibleBars, ENTRY_VIEWPORT_DEFAULTS.bars, ENTRY_VIEWPORT_DEFAULTS.futureBars, ENTRY_VIEWPORT_DEFAULTS.yBelow, ENTRY_VIEWPORT_DEFAULTS.yAbove);
      syncViewportSnapshot(chart, visibleBars, setEntryViewportSnapshot);
      requestAnimationFrame(() => { if (active) initializingViewport = false; });
      setTrackerRevision(value => value + 1);
      setViewportRevision(value => value + 1);
      if (cached.length > trackerPeriod) {
        setReplayStartTime(walkForwardBoundaryTime(candleBarsRef.current));
        setSymbolHistoryReady(true);
      }
    }).catch(() => undefined);
    void requestRecentBars(symbol, entryInterval, cached => fetchRecentApiBars(apiUrl, symbol, entryInterval, INITIAL_ENTRY_BARS, auth.accessToken, cached))
      .then(async recent => {
        if (recent.length >= WALK_FORWARD_ENTRY_BARS) return recent;
        const completeWindow = await fetchRecentApiBars(apiUrl, symbol, entryInterval, WALK_FORWARD_FETCH_BARS, auth.accessToken, []);
        return mergeBars(
          recent.map(bar => ({ ...bar, time: Number(bar.time) as UTCTimestamp })),
          completeWindow.map(bar => ({ ...bar, time: Number(bar.time) as UTCTimestamp })),
        );
      })
      .then(parsedRows => {
        if (!active) return;
        const parsed = parsedRows.map(row => ({ time: Number(row.time) as UTCTimestamp, open: Number(row.open), high: Number(row.high), low: Number(row.low), close: Number(row.close) }));
        if (parsed.length === 0) return;
        const hadLiveBars = candleBarsRef.current.length > 0;
        const needsWalkForwardFit = candleBarsRef.current.length < WALK_FORWARD_ENTRY_BARS;
        candleBarsRef.current = hadLiveBars ? mergeBars(candleBarsRef.current, parsed) : parsed;
        trimRollingBars(candleBarsRef.current);
        void cacheBars(symbol, entryInterval, candleBarsRef.current);
        candleDataRef.current = candleBarsRef.current.map(({ time, close }) => ({ time, close }));
        const visibleBars = renderBars(candleBarsRef.current, MAX_ENTRY_RENDER_BARS);
        initializingViewport = true;
        if (showHeikinAshiRef.current) {
          entryHeikinAshiBarsRef.current = calculateHeikinAshi(visibleBars) as LiveBar[];
          setDataPreservingRange(entryHeikinAshiBarsRef.current);
        } else setDataPreservingRange(visibleBars);
        if (needsWalkForwardFit || !chart.timeScale().getVisibleLogicalRange()) applyDefaultChartViewport(chart, visibleBars, ENTRY_VIEWPORT_DEFAULTS.bars, ENTRY_VIEWPORT_DEFAULTS.futureBars, ENTRY_VIEWPORT_DEFAULTS.yBelow, ENTRY_VIEWPORT_DEFAULTS.yAbove);
        syncViewportSnapshot(chart, visibleBars, setEntryViewportSnapshot);
        requestAnimationFrame(() => { if (active) initializingViewport = false; });
        setTrackerRevision(value => value + 1);
        setViewportRevision(value => value + 1);
        setReplayStartTime(walkForwardBoundaryTime(candleBarsRef.current));
        setSymbolHistoryReady(true);
      })
      .catch(() => undefined);
    stream.onmessage = event => {
      if (!active) return;
      if (replayRef.current.active) return;
      const message = JSON.parse(event.data) as { type?: string; symbol?: string; price?: number; time?: number; source?: string; server_time?: number; interval?: string; bar?: { time: number; open: number; high: number; low: number; close: number } };
      if (message.type === 'mark_price' && message.price && message.time) {
        binanceLivePriceRef.current = { symbol, price: Number(message.price), time: Number(message.time), receivedAt: Number(message.server_time) || Date.now(), source: message.source };
        if (Date.now() - lastTrackerLiveUpdateRef.current >= 250) {
          lastTrackerLiveUpdateRef.current = Date.now();
          setTrackerLiveRevision(value => value + 1);
        }
        queueBinancePnlUpdate({ symbol, price: Number(message.price), time: Number(message.time) });
        return;
      }
      if (message.type === 'trade' && message.price && message.time) {
        const previousBarTime = candleBarsRef.current[candleBarsRef.current.length - 1]?.time;
        candleBarsRef.current = mergeTickBar(candleBarsRef.current, Number(message.time), Number(message.price), 60);
        const liveBar = candleBarsRef.current[candleBarsRef.current.length - 1];
        if (liveBar) {
          if (liveBar.time !== previousBarTime) {
            trimRollingBars(candleBarsRef.current);
            trimRollingBars(candleDataRef.current);
            trimRollingBars(entryHeikinAshiBarsRef.current);
          }
          upsertLatestClose(candleDataRef.current, liveBar);
          if (showHeikinAshiRef.current) {
            const heikinBar = updateHeikinAshiTail(candleBarsRef.current, entryHeikinAshiBarsRef.current);
            if (heikinBar) candles.update(heikinBar);
          }
          else candles.update(liveBar);
        }
        return;
      }
      if (message.type !== 'kline' || message.interval !== entryInterval || !message.bar) return;
      const candle = message.bar;
      const rawNext = { time: Number(candle.time) as UTCTimestamp, open: Number(candle.open), high: Number(candle.high), low: Number(candle.low), close: Number(candle.close) };
      const next = rawNext;
      const upsertResult = upsertLiveBar(candleBarsRef.current, next);
      if (upsertResult === 'STALE') return;
      const isNewBar = upsertResult === 'APPENDED';
      void cacheBars(symbol, entryInterval, [next]);
      const lastCandleData = candleDataRef.current[candleDataRef.current.length - 1];
      if (lastCandleData?.time === next.time) lastCandleData.close = next.close;
      else if (isNewBar) candleDataRef.current.push({ time: next.time, close: next.close });
      if (isNewBar) {
        trimRollingBars(candleBarsRef.current);
        trimRollingBars(candleDataRef.current);
        trimRollingBars(entryHeikinAshiBarsRef.current);
      }
      if (showHeikinAshiRef.current) {
        const heikinBar = updateHeikinAshiTail(candleBarsRef.current, entryHeikinAshiBarsRef.current);
        if (heikinBar) candles.update(heikinBar);
      }
      else candles.update(next);
      // The rolling impulse average follows the active candle in real time;
      // requestAnimationFrame coalesces bursts without repainting per tick.
      scheduleViewportRefresh();
      if (isNewBar) setTrackerRevision(value => value + 1);
      // The chart series updates imperatively; rerender the Tracker overlay too
      // so its live price line and PNL follow kline-only feeds.
      if (Date.now() - lastTrackerLiveUpdateRef.current >= 250) {
        lastTrackerLiveUpdateRef.current = Date.now();
        setTrackerLiveRevision(value => value + 1);
      }
      const now = performance.now();
      if (now - lastPaperVisualUpdateRef.current < 250 && !isNewBar) return;
      lastPaperVisualUpdateRef.current = now;
      const currentMark = binanceLivePriceRef.current;
      const sameEntryBarPrice = currentMark?.symbol === symbol && Date.now() - currentMark.receivedAt <= 5_000 ? currentMark.price : next.close;
      setDrawings(current => {
        let anyOpen = false;
        const updated = current.map(drawing => {
          if (drawing.closed || !drawing.paper || (drawing.symbol && drawing.symbol !== symbol) || (drawing.type !== 'long' && drawing.type !== 'short')) return drawing;
          anyOpen = true;
          // The backend worker is the sole lifecycle owner of its Paper mirror.
          if (drawing.engineOwned) return drawing;
          const direction = drawing.type === 'long' ? 1 : -1;
          const targetPrice = drawing.target?.price ?? drawing.end.price;
          const stopPrice = drawing.stop?.price ?? drawing.start.price;
          // A candle can touch a level with its wick and close back inside
          // the range. Use the live candle extremes, not only its close.
          // The current candle may have started before the operation. Its
          // accumulated high/low must not evaluate movement that happened
          // before entry; use only the post-entry live price on that bar.
          const sameEntryBar = Number(next.time) === Number(drawing.start.time);
          const evaluationHigh = sameEntryBar ? sameEntryBarPrice : next.high;
          const evaluationLow = sameEntryBar ? sameEntryBarPrice : next.low;
          const targetTouched = direction === 1 ? evaluationHigh >= targetPrice : evaluationLow <= targetPrice;
          const stopTouched = direction === 1 ? evaluationLow <= stopPrice : evaluationHigh >= stopPrice;
          // If a completed candle touched both levels and the intrabar path
          // is unknowable, resolve conservatively as a stop-out.
          const hitStop = stopTouched;
          const hitTarget = !hitStop && targetTouched;
          const closeReason: 'TP' | 'SL' | undefined = hitTarget ? 'TP' : hitStop ? 'SL' : undefined;
          const executionPrice = closeReason === 'TP' ? targetPrice : closeReason === 'SL' ? stopPrice : next.close;
          const status: Drawing['status'] = closeReason === 'TP' ? 'CLOSED - WIN' : closeReason === 'SL' ? 'CLOSED - FAILED' : 'OPEN';
          const stopDistance = Math.abs(drawing.start.price - stopPrice);
          const stopPercent = drawing.start.price > 0 ? stopDistance / drawing.start.price : 0;
          const fallbackNotional = stopPercent > 0 ? paperRiskAmount / stopPercent : 0;
          const notional = Number.isFinite(drawing.notional) && (drawing.notional ?? 0) > 0
            ? drawing.notional as number
            : Math.min(fallbackNotional, paperInitialBalance * paperLeverage);
          const grossPnl = ((executionPrice - drawing.start.price) / drawing.start.price) * direction * notional;
          const costs = tradingCosts(broker, notional);
          const realizedPnl = closeReason ? grossPnl - costs.total : drawing.pnl;
          if (closeReason) setVisibleClosedId(null);
          return {
            ...drawing,
            end: { time: next.time, price: executionPrice },
            target: drawing.target ? { ...drawing.target, time: next.time } : undefined,
            stop: drawing.stop ? { ...drawing.stop, time: next.time } : undefined,
            closed: Boolean(closeReason),
            closeReason,
            status,
            notional,
            margin: drawing.margin ?? (paperLeverage > 0 ? notional / paperLeverage : 0),
            pnl: realizedPnl,
          };
        });
        if (!anyOpen) {
          activePositionIndexRef.current = null;
          setActivePositionIndex(null);
        }
        return updated;
      });
    };
    return () => {
      active = false;
      stream.close();
      chart.timeScale().unsubscribeVisibleTimeRangeChange(refreshDrawings);
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(refreshDrawings);
      chartContainer.current?.removeEventListener('wheel', wheelHandler);
      chart.unsubscribeCrosshairMove(crosshairHandler);
      chart.unsubscribeClick(clickHandler);
      setEntryOhlcHover(null);
      chartRef.current = null;
      candlesRef.current = null;
      candleDataRef.current = [];
      candleBarsRef.current = [];
      entryHeikinAshiBarsRef.current = [];
      loadingOlderRef.current = false;
      chart.remove();
    };
  }, [auth.accessToken, broker, symbol]);

  useEffect(() => {
    if (!binanceRules) return;
    candlesRef.current?.applyOptions({ priceFormat: { type: 'price', precision: binanceRules.price_precision, minMove: binanceRules.tick_size || 0.00000001 } });
  }, [binanceRules]);

  useEffect(() => {
    const defaults = interval === '1m'
      ? { bars: walkForwardBarsForInterval(interval), futureBars: 0, yBelow: 14, yAbove: 11 }
      : { bars: walkForwardBarsForInterval(interval === '1s' ? '1m' : interval), futureBars: 0, yBelow: 22, yAbove: 3 };
    setViewportBars(defaults.bars);
    setViewportFutureBars(defaults.futureBars);
    setViewportYBelow(defaults.yBelow);
    setViewportYAbove(defaults.yAbove);
    requestAnimationFrame(() => {
      if (overviewChartRef.current && overviewBarsRef.current.length > 0) applyDefaultChartViewport(overviewChartRef.current, overviewBarsRef.current, defaults.bars, defaults.futureBars, defaults.yBelow, defaults.yAbove);
    });
  }, [interval]);

  useEffect(() => {
    if (mobilePwa || !overviewChartContainer.current) return;
    const chart = createChart(overviewChartContainer.current, {
      autoSize: true,
      layout: { background: { color: '#080a0d' }, textColor: '#89909b' },
      grid: { vertLines: { color: '#151a20' }, horzLines: { color: '#151a20' } },
      rightPriceScale: { borderColor: '#252a31' },
      localization: { locale: 'es-MX', timeFormatter: (time: Time) => chartTimeLabel(time, timezone, true), priceFormatter: formatPaperPrice },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true },
      handleScale: { axisPressedMouseMove: false, mouseWheel: false, pinch: true },
      timeScale: { borderColor: '#252a31', timeVisible: true, secondsVisible: false, tickMarkFormatter: (time: Time) => chartTimeLabel(time, timezone, false) },
    });
    const candles = chart.addSeries(CandlestickSeries, { upColor: '#64d39a', downColor: '#f27e7e', borderVisible: false, wickUpColor: '#64d39a', wickDownColor: '#f27e7e', priceFormat: { type: 'price', precision: binanceRules?.price_precision ?? 8, minMove: binanceRules?.tick_size || 0.00000001 } });
    overviewChartRef.current = chart;
    overviewCandlesRef.current = candles;
    overviewCandleDataRef.current = [];
    overviewBarsRef.current = [];
    overviewHeikinAshiBarsRef.current = [];
    const wheelHandler = (event: WheelEvent) => zoomChartOnWheel(chart, event);
    overviewChartContainer.current.addEventListener('wheel', wheelHandler, { passive: false });
    const crosshairHandler = (param: any) => setOverviewOhlcHover(resolveOhlcHover(param, candles, overviewBarsRef.current));
    const clickHandler = (param: any) => {
      if (replayRef.current.active || !param?.time || !candleBarsRef.current.length) return;
      const clickedTime = Number(param.time);
      let nearest = 0;
      candleBarsRef.current.forEach((bar, index) => { if (Math.abs(Number(bar.time) - clickedTime) < Math.abs(Number(candleBarsRef.current[nearest].time) - clickedTime)) nearest = index; });
      startReplayAt(nearest);
    };
    chart.subscribeCrosshairMove(crosshairHandler);
    chart.subscribeClick(clickHandler);
    let hasChartData = false;
    let initializingViewport = false;
    const setDataPreservingRange = (data: Array<{ time: UTCTimestamp; open: number; high: number; low: number; close: number }>) => {
      const visibleRange = hasChartData ? chart.timeScale().getVisibleLogicalRange() : null;
      candles.setData(data);
      if (visibleRange) chart.timeScale().setVisibleLogicalRange(visibleRange);
      hasChartData = true;
    };
    const refreshOverview = () => {
      if (initializingViewport) return;
      syncViewportSnapshot(chart, overviewBarsRef.current, setOverviewViewportSnapshot);
      setOverviewRevision(value => value + 1);
      const logicalRange = chart.timeScale().getVisibleLogicalRange();
      if (!logicalRange || logicalRange.from >= 50 || overviewLoadingOlderRef.current || overviewBarsRef.current.length === 0) return;
      const oldest = Number(overviewBarsRef.current[0].time);
        const historyCutoff = Math.floor(Date.now() / 1000) - MAX_CHART_HISTORY_SECONDS;
        if (oldest <= historyCutoff) return;
      overviewLoadingOlderRef.current = true;
      const previousRange = { from: logicalRange.from, to: logicalRange.to };
      const previousBarCount = overviewBarsRef.current.length;
      const secondsPerBar = gatewayInterval === '1m' ? 60 : gatewayInterval === '3m' ? 180 : gatewayInterval === '5m' ? 300 : 900;
        const dayStart = Math.max(historyCutoff, oldest - 86400);
      const expected = Math.ceil((oldest - dayStart) / secondsPerBar);
      const fetchChunk = (endTime: number, limit: number) => fetch(`https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${gatewayInterval}&limit=${limit}&endTime=${Math.max(historyCutoff * 1000, endTime * 1000 - 1)}`).then(response => response.json());
      const loadDay = async () => {
        const rows: any[] = [];
        let cursor = oldest;
        while (rows.length < expected && cursor > dayStart && active) {
          const batch = await fetchChunk(cursor, Math.min(1000, expected - rows.length));
          if (!Array.isArray(batch) || batch.length === 0) break;
          rows.unshift(...batch);
          cursor = Number(batch[0][0]) / 1000;
          if (batch.length < 1000) break;
        }
        return rows.map(row => ({ time: Math.floor(Number(row[0]) / 1000) as UTCTimestamp, open: Number(row[1]), high: Number(row[2]), low: Number(row[3]), close: Number(row[4]) })).filter(bar => Number(bar.time) >= dayStart && Number(bar.time) < oldest).sort((left, right) => Number(left.time) - Number(right.time));
      };
      void loadDay().then(older => {
        if (!active || older.length === 0) return;
        overviewBarsRef.current = [...older, ...overviewBarsRef.current].filter((bar, index, all) => index === 0 || bar.time !== all[index - 1].time).filter(bar => Number(bar.time) >= historyCutoff);
        void cacheBars(symbol, gatewayInterval, older);
        overviewCandleDataRef.current = overviewBarsRef.current.map(({ time, close }) => ({ time, close }));
        const visibleBars = renderBars(overviewBarsRef.current, MAX_CONTEXT_RENDER_BARS);
        if (showHeikinAshiRef.current) {
          overviewHeikinAshiBarsRef.current = calculateHeikinAshi(overviewBarsRef.current) as LiveBar[];
          candles.setData(renderBars(overviewHeikinAshiBarsRef.current, MAX_CONTEXT_RENDER_BARS));
        } else candles.setData(visibleBars);
        const previousRenderStart = Math.max(0, previousBarCount - MAX_CONTEXT_RENDER_BARS);
        const nextRenderStart = Math.max(0, overviewBarsRef.current.length - MAX_CONTEXT_RENDER_BARS);
        const renderOffset = previousRenderStart - nextRenderStart;
        chart.timeScale().setVisibleLogicalRange({ from: previousRange.from + renderOffset, to: previousRange.to + renderOffset });
        setOverviewRevision(value => value + 1);
      }).catch(() => undefined).finally(() => { overviewLoadingOlderRef.current = false; });
    };
    chart.timeScale().subscribeVisibleTimeRangeChange(refreshOverview);
    chart.timeScale().subscribeVisibleLogicalRangeChange(refreshOverview);
    let active = true;
    if (broker === 'ctrader') {
      let polling = 0;
      const loadCTrader = () => fetch(`${apiUrl}/trading/ctrader/candles/${encodeURIComponent(symbol)}?interval=${interval === '1s' ? '1m' : interval}&days=1`, { headers: auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : {}, credentials: 'include' })
        .then(response => response.ok ? response.json() : Promise.reject(new Error(`cTrader ${response.status}`)))
        .then(payload => {
          if (!active) return;
          const parsed = parseCTraderCandles(payload);
          if (!parsed.length) return;
          const hadBars = overviewBarsRef.current.length > 0;
          overviewBarsRef.current = hadBars ? mergeBars(overviewBarsRef.current, parsed) : parsed;
          overviewCandleDataRef.current = overviewBarsRef.current.map(({ time, close }) => ({ time, close }));
          const visibleBars = renderBars(overviewBarsRef.current, MAX_CONTEXT_RENDER_BARS);
          if (!polling) initializingViewport = true;
          if (hadBars && !showHeikinAshiRef.current) candles.update(overviewBarsRef.current[overviewBarsRef.current.length - 1]);
          else {
            if (showHeikinAshiRef.current) overviewHeikinAshiBarsRef.current = calculateHeikinAshi(overviewBarsRef.current) as LiveBar[];
            setDataPreservingRange(showHeikinAshiRef.current ? renderBars(overviewHeikinAshiBarsRef.current, MAX_CONTEXT_RENDER_BARS) : visibleBars);
          }
          if (!polling) {
            applyDefaultChartViewport(chart, visibleBars, viewportBars, viewportFutureBars, viewportYBelow, viewportYAbove);
            syncViewportSnapshot(chart, visibleBars, setOverviewViewportSnapshot);
            requestAnimationFrame(() => { if (active) initializingViewport = false; });
          }
          polling += 1;
          setTrackerRevision(value => value + 1);
          if (polling === 1) setOverviewRevision(value => value + 1);
        })
        .catch(() => undefined);
      void loadCTrader();
      const pollTick = () => fetch(`${apiUrl}/trading/ctrader/tick/${encodeURIComponent(symbol)}`, { headers: auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : {}, credentials: 'include' })
        .then(response => response.ok ? response.json() as Promise<{ tick?: { price?: number; time?: number } }> : Promise.reject(new Error('tick unavailable')))
        .then(payload => {
          if (!active || !payload.tick?.price || !payload.tick.time) return;
          const previousBarTime = overviewBarsRef.current[overviewBarsRef.current.length - 1]?.time;
          overviewBarsRef.current = mergeTickBar(overviewBarsRef.current, Number(payload.tick.time), Number(payload.tick.price), interval === '1s' ? 60 : interval === '1m' ? 60 : interval === '3m' ? 180 : interval === '5m' ? 300 : 900);
          const liveBar = overviewBarsRef.current[overviewBarsRef.current.length - 1];
          if (liveBar.time !== previousBarTime) {
            trimRollingBars(overviewBarsRef.current);
            trimRollingBars(overviewCandleDataRef.current);
            trimRollingBars(overviewHeikinAshiBarsRef.current);
          }
          const lastCandleData = overviewCandleDataRef.current[overviewCandleDataRef.current.length - 1];
          if (lastCandleData?.time === liveBar.time) lastCandleData.close = liveBar.close;
          else overviewCandleDataRef.current.push({ time: liveBar.time, close: liveBar.close });
          if (showHeikinAshiRef.current) {
            const heikinBar = updateHeikinAshiTail(overviewBarsRef.current, overviewHeikinAshiBarsRef.current);
            if (heikinBar) candles.update(heikinBar);
          }
          else candles.update(liveBar);
          scheduleOverviewRefresh();
          if (overviewBarsRef.current[overviewBarsRef.current.length - 1]?.time !== previousBarTime) setTrackerRevision(value => value + 1);
        }).catch(() => undefined);
      const candleTimer = window.setInterval(() => void loadCTrader(), 30_000);
      const tickTimer = window.setInterval(pollTick, 1_000);
      void pollTick();
      return () => { active = false; window.clearInterval(candleTimer); window.clearInterval(tickTimer); chart.timeScale().unsubscribeVisibleTimeRangeChange(refreshOverview); chart.timeScale().unsubscribeVisibleLogicalRangeChange(refreshOverview); chart.unsubscribeCrosshairMove(crosshairHandler); chart.unsubscribeClick(clickHandler); overviewChartContainer.current?.removeEventListener('wheel', wheelHandler); setOverviewOhlcHover(null); overviewChartRef.current = null; overviewCandlesRef.current = null; overviewCandleDataRef.current = []; overviewBarsRef.current = []; overviewHeikinAshiBarsRef.current = []; overviewLoadingOlderRef.current = false; chart.remove(); };
    }
    const stream = createBinanceKlineStream(symbol, interval);
    const gatewayInterval = interval === '1s' ? '1m' : interval;
    void readCachedBars(symbol, gatewayInterval).then(cached => {
      if (!active || cached.length === 0) return;
      const parsed = cached.map(bar => ({ time: Number(bar.time) as UTCTimestamp, open: Number(bar.open), high: Number(bar.high), low: Number(bar.low), close: Number(bar.close) }));
      overviewBarsRef.current = parsed;
      overviewCandleDataRef.current = parsed.map(({ time, close }) => ({ time, close }));
      const visibleBars = renderBars(parsed, MAX_CONTEXT_RENDER_BARS);
      initializingViewport = true;
      if (showHeikinAshiRef.current) {
        overviewHeikinAshiBarsRef.current = calculateHeikinAshi(overviewBarsRef.current) as LiveBar[];
        setDataPreservingRange(renderBars(overviewHeikinAshiBarsRef.current, MAX_CONTEXT_RENDER_BARS));
      } else setDataPreservingRange(visibleBars);
      applyDefaultChartViewport(chart, visibleBars, viewportBars, viewportFutureBars, viewportYBelow, viewportYAbove);
      syncViewportSnapshot(chart, visibleBars, setOverviewViewportSnapshot);
      requestAnimationFrame(() => { if (active) initializingViewport = false; });
      setTrackerRevision(value => value + 1);
      setOverviewRevision(value => value + 1);
    }).catch(() => undefined);
    const walkForwardContextBars = walkForwardBarsForInterval(gatewayInterval);
    void requestRecentBars(symbol, gatewayInterval, cached => fetchRecentApiBars(apiUrl, symbol, gatewayInterval, INITIAL_CONTEXT_BARS, auth.accessToken, cached))
      .then(async recent => {
        if (recent.length >= walkForwardContextBars) return recent;
        const completeWindow = await fetchRecentApiBars(apiUrl, symbol, gatewayInterval, walkForwardContextBars, auth.accessToken, []);
        return mergeBars(
          recent.map(bar => ({ ...bar, time: Number(bar.time) as UTCTimestamp })),
          completeWindow.map(bar => ({ ...bar, time: Number(bar.time) as UTCTimestamp })),
        );
      })
      .then(parsedRows => {
        if (!active) return;
        const parsed = parsedRows.map(row => ({ time: Number(row.time) as UTCTimestamp, open: Number(row.open), high: Number(row.high), low: Number(row.low), close: Number(row.close) }));
        if (parsed.length === 0) return;
        const hadLiveBars = overviewBarsRef.current.length > 0;
        const needsWalkForwardFit = overviewBarsRef.current.length < walkForwardContextBars;
        overviewBarsRef.current = hadLiveBars ? mergeBars(overviewBarsRef.current, parsed) : parsed;
        trimRollingBars(overviewBarsRef.current);
        void cacheBars(symbol, gatewayInterval, overviewBarsRef.current);
        overviewCandleDataRef.current = overviewBarsRef.current.map(({ time, close }) => ({ time, close }));
        const visibleBars = renderBars(overviewBarsRef.current, MAX_CONTEXT_RENDER_BARS);
        initializingViewport = true;
        if (showHeikinAshiRef.current) {
          overviewHeikinAshiBarsRef.current = calculateHeikinAshi(overviewBarsRef.current) as LiveBar[];
          setDataPreservingRange(renderBars(overviewHeikinAshiBarsRef.current, MAX_CONTEXT_RENDER_BARS));
        } else setDataPreservingRange(visibleBars);
        if (needsWalkForwardFit || !chart.timeScale().getVisibleLogicalRange()) applyDefaultChartViewport(chart, visibleBars, viewportBars, viewportFutureBars, viewportYBelow, viewportYAbove);
        syncViewportSnapshot(chart, visibleBars, setOverviewViewportSnapshot);
        requestAnimationFrame(() => { if (active) initializingViewport = false; });
        setTrackerRevision(value => value + 1);
      }).catch(() => undefined);
    stream.onmessage = event => {
      if (!active) return;
      if (replayRef.current.active) return;
      const message = JSON.parse(event.data) as { type?: string; symbol?: string; price?: number; time?: number; source?: string; server_time?: number; interval?: string; bar?: { time: number; open: number; high: number; low: number; close: number } };
      if (message.type === 'trade' && message.price && message.time) {
        const previousBarTime = overviewBarsRef.current[overviewBarsRef.current.length - 1]?.time;
        overviewBarsRef.current = mergeTickBar(overviewBarsRef.current, Number(message.time), Number(message.price), gatewayInterval === '1m' ? 60 : gatewayInterval === '3m' ? 180 : gatewayInterval === '5m' ? 300 : 900);
        const liveBar = overviewBarsRef.current[overviewBarsRef.current.length - 1];
        if (liveBar) {
          if (liveBar.time !== previousBarTime) {
            trimRollingBars(overviewBarsRef.current);
            trimRollingBars(overviewCandleDataRef.current);
            trimRollingBars(overviewHeikinAshiBarsRef.current);
          }
          upsertLatestClose(overviewCandleDataRef.current, liveBar);
          if (showHeikinAshiRef.current) {
            const heikinBar = updateHeikinAshiTail(overviewBarsRef.current, overviewHeikinAshiBarsRef.current);
            if (heikinBar) candles.update(heikinBar);
          }
          else candles.update(liveBar);
        }
        return;
      }
      if (message.type !== 'kline' || message.interval !== gatewayInterval || !message.bar) return;
      const candle = message.bar;
      const next = { time: Number(candle.time) as UTCTimestamp, open: Number(candle.open), high: Number(candle.high), low: Number(candle.low), close: Number(candle.close) };
      const upsertResult = upsertLiveBar(overviewBarsRef.current, next);
      if (upsertResult === 'STALE') return;
      const isNewBar = upsertResult === 'APPENDED';
      void cacheBars(symbol, gatewayInterval, [next]);
      upsertLatestClose(overviewCandleDataRef.current, next);
      if (isNewBar) {
        trimRollingBars(overviewBarsRef.current);
        trimRollingBars(overviewCandleDataRef.current);
        trimRollingBars(overviewHeikinAshiBarsRef.current);
      }
      if (showHeikinAshiRef.current) {
        const heikinBar = updateHeikinAshiTail(overviewBarsRef.current, overviewHeikinAshiBarsRef.current);
        if (heikinBar) candles.update(heikinBar);
      }
      else candles.update(next);
      scheduleOverviewRefresh();
      if (isNewBar) setTrackerRevision(value => value + 1);
    };
    return () => { active = false; stream.close(); chart.timeScale().unsubscribeVisibleTimeRangeChange(refreshOverview); chart.timeScale().unsubscribeVisibleLogicalRangeChange(refreshOverview); chart.unsubscribeCrosshairMove(crosshairHandler); chart.unsubscribeClick(clickHandler); overviewChartContainer.current?.removeEventListener('wheel', wheelHandler); setOverviewOhlcHover(null); overviewChartRef.current = null; overviewCandlesRef.current = null; overviewCandleDataRef.current = []; overviewBarsRef.current = []; overviewHeikinAshiBarsRef.current = []; overviewLoadingOlderRef.current = false; chart.remove(); };
  }, [auth.accessToken, broker, symbol, interval, timezone, mobilePwa]);

  useEffect(() => {
    const replaceSeriesData = (
      chart: typeof chartRef.current,
      series: typeof candlesRef.current,
      data: Array<{ time: UTCTimestamp; open: number; high: number; low: number; close: number }>,
    ) => {
      if (!chart || !series || data.length === 0) return;
      const logicalRange = chart.timeScale().getVisibleLogicalRange();
      series.setData(data);
      if (logicalRange) chart.timeScale().setVisibleLogicalRange(logicalRange);
    };

    const entryBars = renderBars(candleBarsRef.current, MAX_ENTRY_RENDER_BARS);
    if (entryBars.length) {
      entryHeikinAshiBarsRef.current = showHeikinAshi
        ? calculateHeikinAshi(entryBars) as LiveBar[]
        : [];
      replaceSeriesData(chartRef.current, candlesRef.current, showHeikinAshi ? entryHeikinAshiBarsRef.current : entryBars);
    }

    if (!mobilePwa) {
      overviewHeikinAshiBarsRef.current = showHeikinAshi
        ? calculateHeikinAshi(overviewBarsRef.current) as LiveBar[]
        : [];
      const contextBars = showHeikinAshi ? overviewHeikinAshiBarsRef.current : overviewBarsRef.current;
      replaceSeriesData(overviewChartRef.current, overviewCandlesRef.current, renderBars(contextBars, MAX_CONTEXT_RENDER_BARS));
    }
  }, [showHeikinAshi, mobilePwa]);

  useEffect(() => {
    if (!binanceRules || mobilePwa) return;
    overviewCandlesRef.current?.applyOptions({ priceFormat: { type: 'price', precision: binanceRules.price_precision, minMove: binanceRules.tick_size || 0.00000001 } });
  }, [binanceRules, mobilePwa]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.applyOptions({
      localization: { locale: 'es-MX', timeFormatter: (time: Time) => chartTimeLabel(time, timezone, true) },
      timeScale: { tickMarkFormatter: (time: Time) => chartTimeLabel(time, timezone, false) },
    });
    setViewportRevision(value => value + 1);
  }, [timezone]);

  function pointFromEvent(event: PointerEvent<HTMLElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }

  function chartContext(canvas: ChartCanvas) {
    return canvas === 'context'
      ? { chart: overviewChartRef.current, candles: overviewCandlesRef.current }
      : { chart: chartRef.current, candles: candlesRef.current };
  }

  function chartPointFromEvent(event: PointerEvent<HTMLElement>, canvas: ChartCanvas = 'entry') {
    const point = pointFromEvent(event);
    const { chart, candles } = chartContext(canvas);
    if (!chart || !candles) return null;
    const time = chart.timeScale().coordinateToTime(point.x);
    const price = candles.coordinateToPrice(point.y);
    if (time === null || price === null) return null;
    return { time: time as UTCTimestamp, price };
  }

  function screenPoint(point: ChartPoint, canvas: ChartCanvas = 'entry', sourceIntervalSeconds?: number) {
    const { chart, candles } = chartContext(canvas);
    if (!chart || !candles) return null;
    const bars = canvas === 'context' ? overviewBarsRef.current : candleBarsRef.current;
    let x = chart.timeScale().timeToCoordinate(point.time);
    if (x === null && canvas === 'context' && sourceIntervalSeconds && overviewCandleDataRef.current.length > 0) {
      const contextIntervalSeconds = interval === '1s' ? 60 : interval === '1m' ? 60 : interval === '3m' ? 180 : interval === '5m' ? 300 : 900;
      const logicalIndex = projectTimestampToLogicalIndex(Number(point.time), overviewCandleDataRef.current, contextIntervalSeconds);
      if (logicalIndex != null) x = chart.timeScale().logicalToCoordinate(logicalIndex as Logical);
    }
    // Paper positions without an explicit source interval snap to the nearest
    // context candle. Tracker mirrors above preserve their exact minute offset.
    if (x === null && bars.length > 0) {
      const nearest = bars.reduce((best, bar) => Math.abs(Number(bar.time) - Number(point.time)) < Math.abs(Number(best.time) - Number(point.time)) ? bar : best, bars[0]);
      x = chart.timeScale().timeToCoordinate(nearest.time);
    }
    const y = candles.priceToCoordinate(point.price);
    return x === null || y === null ? null : { x, y };
  }

  function drawingHandles(drawing: Drawing, index: number, canvas: ChartCanvas = 'entry') {
    const start = screenPoint(drawing.start, canvas);
    const end = screenPoint(drawing.end, canvas);
    if (!start || !end) return [];
    if (drawing.type === 'line') return [
      { ...start, index, endpoint: 'start' as const, role: 'default' as const },
      { ...end, index, endpoint: 'end' as const, role: 'default' as const },
    ];
    if (drawing.type === 'ruler') {
      const left = Math.min(start.x, end.x);
      const right = Math.max(start.x, end.x);
      const top = Math.min(start.y, end.y);
      const bottom = Math.max(start.y, end.y);
      return [
        { x: left, y: top, index, endpoint: 'start' as const, role: 'default' as const },
        { x: right, y: top, index, endpoint: 'end' as const, role: 'default' as const },
        { x: left, y: bottom, index, endpoint: 'start' as const, role: 'default' as const },
        { x: right, y: bottom, index, endpoint: 'end' as const, role: 'default' as const },
      ];
    }
    const stopPrice = drawing.stop?.price ?? drawing.start.price - (drawing.end.price - drawing.start.price) / 4;
    const stop = screenPoint(drawing.stop ?? { time: drawing.end.time, price: stopPrice }, canvas);
    if (!stop) return [];
    const left = Math.min(start.x, end.x);
    const right = Math.max(start.x, end.x);
    if (drawing.paper && drawing.target) {
      const target = screenPoint(drawing.target, canvas);
      if (!target) return [];
      return [
        { x: left, y: target.y, index, endpoint: 'target' as const, role: 'target' as const },
        { x: right, y: target.y, index, endpoint: 'target' as const, role: 'target' as const },
        { x: left, y: stop.y, index, endpoint: 'stop' as const, role: 'stop' as const },
        { x: right, y: stop.y, index, endpoint: 'stop' as const, role: 'stop' as const },
      ];
    }
    if (drawing.backtest && drawing.target) {
      const target = drawing.closed && drawing.status === 'CLOSED - WIN'
        ? end
        : screenPoint(drawing.target, canvas);
      const visualStop = drawing.closed && drawing.status === 'CLOSED - FAILED'
        ? end
        : stop;
      if (!target || !visualStop) return [];
      return [
        { x: left, y: target.y, index, endpoint: 'target' as const, role: 'target' as const },
        { x: right, y: target.y, index, endpoint: 'target' as const, role: 'target' as const },
        { x: left, y: visualStop.y, index, endpoint: 'stop' as const, role: 'stop' as const },
        { x: right, y: visualStop.y, index, endpoint: 'stop' as const, role: 'stop' as const },
      ];
    }
    return [
      { x: left, y: end.y, index, endpoint: 'end' as const, role: 'target' as const },
      { x: right, y: end.y, index, endpoint: 'end' as const, role: 'target' as const },
      { x: left, y: stop.y, index, endpoint: 'stop' as const, role: 'stop' as const },
      { x: right, y: stop.y, index, endpoint: 'stop' as const, role: 'stop' as const },
    ];
  }

  function handleAt(point: { x: number; y: number }, canvas: ChartCanvas = 'entry') {
    for (let index = drawings.length - 1; index >= 0; index -= 1) {
      if (drawings[index].contextMirror) continue;
      if (drawings[index].paper && drawings[index].closed) continue;
      if (drawings[index].backtest && !showTrackerExtremePoints) continue;
      if ((canvas === 'context' && drawings[index].chart !== 'context') || (canvas === 'entry' && drawings[index].chart === 'context')) continue;
      const candidates = drawingHandles(drawings[index], index, canvas).filter(candidate => !drawings[index].paper || candidate.endpoint === 'target' || candidate.endpoint === 'stop');
      const handle = candidates.find(candidate => Math.hypot(candidate.x - point.x, candidate.y - point.y) <= 12);
      if (handle) return handle;
    }
    return null;
  }

  function priceLineAt(point: { x: number; y: number }, canvas: ChartCanvas = 'entry') {
    for (let index = drawings.length - 1; index >= 0; index -= 1) {
      const drawing = drawings[index];
      if (!drawing.paper || drawing.closed || (drawing.type !== 'long' && drawing.type !== 'short')) continue;
      if ((canvas === 'context' && drawing.chart !== 'context') || (canvas === 'entry' && drawing.chart === 'context')) continue;
      const { candles } = chartContext(canvas);
      const targetY = drawing.target && candles ? candles.priceToCoordinate(drawing.target.price) : null;
      const stopY = drawing.stop && candles ? candles.priceToCoordinate(drawing.stop.price) : null;
      if (targetY !== null && targetY !== undefined && Math.abs(point.y - targetY) <= 12) return { index, endpoint: 'target' as const };
      if (stopY !== null && stopY !== undefined && Math.abs(point.y - stopY) <= 12) return { index, endpoint: 'stop' as const };
    }
    return null;
  }

  function startPriceLineDrag(event: PointerEvent<SVGLineElement>, index: number, endpoint: 'target' | 'stop', canvas: ChartCanvas, source: 'paper' | 'binance' | 'tracker' = 'paper') {
    event.preventDefault();
    event.stopPropagation();
    setDrawingCanvas(canvas);
    setResizeStart({ index, endpoint, source });
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function renderPriceLineHitAreas(canvas: ChartCanvas) {
    const { candles } = chartContext(canvas);
    if (!candles) return null;
    const height = canvas === 'context' ? overviewSize.height : stageSize.height;
    const width = canvas === 'context' ? overviewSize.width : stageSize.width;
    const paperHitAreas = productionOnly ? [] : drawings;
    const productionHitAreas = productionOnly ? productionDrawings : [];
    const openTrackerOperation = showTracker && symbolHistoryReady ? trackerVirtualOperations.find(operation => !operation.closed) : undefined;
    const trackerOverride = openTrackerOperation && trackerLivePriceOverride?.symbol === symbol && trackerLivePriceOverride.operationId === openTrackerOperation.id
      ? trackerLivePriceOverride
      : null;
    const trackerTargetY = openTrackerOperation ? candles.priceToCoordinate(trackerOverride?.targetPrice ?? openTrackerOperation.target.price) : null;
    const trackerStopY = openTrackerOperation ? candles.priceToCoordinate(trackerOverride?.stopPrice ?? openTrackerOperation.stop.price) : null;
    return <><g className="price-indicator-layer">{renderPriceIndicators(canvas)}</g><g className="price-line-hit-areas">{paperHitAreas.map((drawing, index) => {
      if (!drawing.paper || drawing.closed || (drawing.type !== 'long' && drawing.type !== 'short')) return null;
      if (drawing.symbol && drawing.symbol !== symbol) return null;
      // A paper position is shared by both chart views.
      const targetY = drawing.target ? candles.priceToCoordinate(drawing.target.price) : null;
      const stopY = drawing.stop ? candles.priceToCoordinate(drawing.stop.price) : null;
      return <g key={`price-hit-${index}`}><line x1="0" y1={targetY ?? -100} x2={width} y2={targetY ?? -100} className="price-line-hit-target" pointerEvents="stroke" onPointerDown={event => startPriceLineDrag(event, index, 'target', canvas)} /><line x1="0" y1={stopY ?? -100} x2={width} y2={stopY ?? -100} className="price-line-hit-stop" pointerEvents="stroke" onPointerDown={event => startPriceLineDrag(event, index, 'stop', canvas)} /></g>;
    })}{productionHitAreas.map((drawing, index) => {
      if (!drawing.real || drawing.closed || (drawing.type !== 'long' && drawing.type !== 'short')) return null;
      if (drawing.symbol && drawing.symbol !== symbol) return null;
      const targetY = drawing.target ? candles.priceToCoordinate(drawing.target.price) : null;
      return <g key={`binance-price-hit-${index}`}><line x1="0" y1={targetY ?? -100} x2={width} y2={targetY ?? -100} className="price-line-hit-target" pointerEvents="stroke" onPointerDown={event => startPriceLineDrag(event, index, 'target', canvas, 'binance')} /></g>;
    })}{openTrackerOperation && <g key={`tracker-live-price-hit-${openTrackerOperation.id}`}><line x1="0" y1={trackerTargetY ?? -100} x2={width} y2={trackerTargetY ?? -100} className="price-line-hit-target" pointerEvents="stroke" onPointerDown={event => startPriceLineDrag(event, -1, 'target', canvas, 'tracker')} /><line x1="0" y1={trackerStopY ?? -100} x2={width} y2={trackerStopY ?? -100} className="price-line-hit-stop" pointerEvents="stroke" onPointerDown={event => startPriceLineDrag(event, -1, 'stop', canvas, 'tracker')} /></g>}</g></>;
  }

  function renderSessionIndicator() {
    if (!showSessions || !chartRef.current) return renderChartEventMarkers('entry');
    const range = chartRef.current.timeScale().getVisibleRange();
    if (!range) return renderChartEventMarkers('entry');
    const from = timeNumber(range.from) - 2 * 86400;
    const to = timeNumber(range.to) + 2 * 86400;
    const events: Array<{ x: number; color: string; label: string; date: string }> = [];
    for (let day = new Date(from * 1000); day.getTime() / 1000 <= to; day.setUTCDate(day.getUTCDate() + 1)) {
      const year = day.getUTCFullYear();
      const month = day.getUTCMonth() + 1;
      const date = day.getUTCDate();
      MARKET_SESSIONS.forEach(session => {
        [[session.open, 'Open'], [session.close, 'Close']].forEach(([hour, type]) => {
          if (session.name === 'New York' && type === 'Close') return;
          const eventTime = timestampInTimezone(year, month, date, Number(hour), SESSION_TIMEZONE);
          const x = chartRef.current?.timeScale().timeToCoordinate(eventTime as UTCTimestamp);
          if (x !== null && x !== undefined) events.push({ x, color: session.color, label: `${session.name} ${type}`, date: sessionDateLabel(eventTime, timezone) });
        });
      });
    }
    return <><g className="session-indicator">{events.map((event, index) => <g key={`${event.label}-${event.x}-${index}`}><line x1={event.x} y1="0" x2={event.x} y2={stageSize.height} stroke={event.color} className="session-line" /><text x={event.x + 4} y="18" fill={event.color} className="session-label"><tspan x={event.x + 4} dy="0">{event.label}</tspan><tspan x={event.x + 4} dy="26">{event.date}</tspan></text></g>)}</g>{renderChartEventMarkers('entry')}</>;
  }

  function renderPriceIndicators(canvas: ChartCanvas) {
    void viewportRevision;
    const chart = canvas === 'entry' ? chartRef.current : overviewChartRef.current;
    const candles = canvas === 'entry' ? candlesRef.current : overviewCandlesRef.current;
    const rawBars = canvas === 'entry' ? candleBarsRef.current : overviewBarsRef.current;
    const bars = rawBars;
    const width = canvas === 'entry' ? stageSize.width : overviewSize.width;
    const height = canvas === 'entry' ? stageSize.height : overviewSize.height;
    if (!chart || !candles || !bars.length || (!showRsi && !showSsl && !showTracker && !showManualTracker && !showWickExtensions && !showSevenAmMarkers)) return null;
    const visibleRange = chart.timeScale().getVisibleLogicalRange();
    const visibleFrom = visibleRange ? Math.max(0, Math.floor(visibleRange.from) - 2) : 0;
    const visibleTo = visibleRange ? Math.min(bars.length, Math.ceil(visibleRange.to) + 3) : bars.length;
    const indicatorValues = priceIndicatorSeriesRef.current[canvas].update(bars, { rsiPeriod, sslPeriod, trackerPeriod, wickPeriod, wickMultiplier, timezone: SESSION_TIMEZONE });
    const rsi = showRsi ? indicatorValues.rsi : [];
    const ssl = showSsl ? indicatorValues.ssl : { up: [], down: [], bullish: [], regimeAge: [] };
    // Wick direction is always filtered by SSL, even when the SSL lines are
    // hidden. A positive regime permits Long points; a negative regime
    // permits Short points only.
    const wickSsl = indicatorValues.ssl;
    const wickExtensions = showWickExtensions ? indicatorValues.wick : { long: [], short: [] };
    const wickVisibleStart = Math.max(visibleFrom, bars.length - wickDisplayPeriod);
    const trackerLevels = showTracker ? indicatorValues.tracker : [];
    const sevenAmWindow = indicatorValues.dailyWindow;
    const toPoint = (value: number | null, index: number) => {
      if (value === null || value === undefined) return null;
      const x = chart.timeScale().timeToCoordinate(bars[index].time);
      const y = candles.priceToCoordinate(value);
      return x === null || x === undefined || y === null || y === undefined ? null : { x, y };
    };
    const path = (values: Array<number | null>) => {
      let started = false;
      return values.slice(visibleFrom, visibleTo).map((value, offset) => {
      const index = visibleFrom + offset;
      const point = toPoint(value, index);
      if (!point) return '';
      const command = started ? 'L' : 'M';
      started = true;
      return `${command} ${point.x} ${point.y}`;
      }).filter(Boolean).join(' ');
    };
    const manualTrackerRsiChart = showManualTracker && canvas === 'context' && interval === '5m';
    const rsiMarkers = showRsi && !manualTrackerRsiChart ? bars.slice(visibleFrom, visibleTo).map((bar, offset) => {
      const index = visibleFrom + offset;
      const value = rsi[index];
      if (value === null || (value > rsiLowBand && value < rsiHighBand)) return null;
      const point = toPoint(bar.close, index);
      if (!point) return null;
      return <circle key={`rsi-${canvas}-${bar.time}`} cx={point.x} cy={point.y} r="5" className="rsi-marker" pointerEvents="all" onPointerEnter={() => setIndicatorHover({ canvas, x: point.x, y: point.y, label: `RSI(${rsiPeriod}) ${value.toFixed(2)}` })} onPointerLeave={() => setIndicatorHover(null)}><title>RSI({rsiPeriod}): {value.toFixed(2)}</title></circle>;
    }) : [];
    const manualRsiSourceBars = manualTrackerRsiChart && showHeikinAshi ? calculateHeikinAshi(bars) : bars;
    const manualRsiValues = manualTrackerRsiChart ? calculateRsi(manualRsiSourceBars, manualTrackerRsiPeriod) : [];
    const manualRsiMarkers = manualTrackerRsiChart ? bars.slice(visibleFrom, visibleTo).map((bar, offset) => {
      const index = visibleFrom + offset;
      const sourceBar = manualRsiSourceBars[index];
      const value = manualRsiValues[index];
      if (!sourceBar || value === null || (value > rsiLowBand && value < rsiHighBand)) return null;
      const point = toPoint(sourceBar.close, index);
      if (!point) return null;
      return <circle key={`manual-rsi-${bar.time}`} cx={point.x} cy={point.y} r="6" className="manual-tracker-rsi-marker" pointerEvents="all" onPointerEnter={() => setIndicatorHover({ canvas, x: point.x, y: point.y, label: `TRACKER RSI(${manualTrackerRsiPeriod}) ${value.toFixed(2)} · ${chartTimeLabel(bar.time, SESSION_TIMEZONE, true)}` })} onPointerLeave={() => setIndicatorHover(null)}><title>Tracker Manual RSI({manualTrackerRsiPeriod}) {value.toFixed(2)} · close {formatPaperPrice(sourceBar.close)}</title></circle>;
    }) : [];
    const wickMarkers = showWickExtensions ? bars.slice(wickVisibleStart, visibleTo).map((bar, visibleIndex) => {
      const index = wickVisibleStart + visibleIndex;
      const longPoint = toPoint(wickExtensions.long[index], index);
      const shortPoint = toPoint(wickExtensions.short[index], index);
      const longCrossed = wickExtensions.long[index] !== null && bar.low <= Number(wickExtensions.long[index]);
      const shortCrossed = wickExtensions.short[index] !== null && bar.high >= Number(wickExtensions.short[index]);
      const timeLabel = new Date(Number(bar.time) * 1000).toLocaleString('es-MX', { timeZone: timezone, dateStyle: 'short', timeStyle: 'short' });
      return <g key={`wick-${canvas}-${bar.time}`} className="wick-extension-markers">
        {longPoint && longCrossed && wickSsl.bullish[index] && wickSsl.regimeAge[index] >= 2 && wickSsl.regimeAge[index] <= sslRegimeWindow && <circle cx={longPoint.x} cy={longPoint.y} r="4.5" className="wick-extension-marker wick-extension-long" pointerEvents="all" onPointerEnter={() => setIndicatorHover({ canvas, x: longPoint.x, y: longPoint.y, label: `Long ${wickMultiplier.toFixed(1)}x · SSL N${wickSsl.regimeAge[index]} · ${timeLabel}` })} onPointerLeave={() => setIndicatorHover(null)}><title>Long: mecha cruzó el nivel · SSL positivo · régimen N{wickSsl.regimeAge[index]}</title></circle>}
        {shortPoint && shortCrossed && wickSsl.bullish[index] === false && wickSsl.regimeAge[index] >= 2 && wickSsl.regimeAge[index] <= sslRegimeWindow && <circle cx={shortPoint.x} cy={shortPoint.y} r="4.5" className="wick-extension-marker wick-extension-short" pointerEvents="all" onPointerEnter={() => setIndicatorHover({ canvas, x: shortPoint.x, y: shortPoint.y, label: `Short ${wickMultiplier.toFixed(1)}x · SSL N${wickSsl.regimeAge[index]} · ${timeLabel}` })} onPointerLeave={() => setIndicatorHover(null)}><title>Short: mecha cruzó el nivel · SSL negativo · régimen N{wickSsl.regimeAge[index]}</title></circle>}
      </g>;
    }) : [];
    const trackerStartMarker = canvas === 'entry' && showTracker ? (() => {
      const startIndex = trackerLevels.findIndex(level => Boolean(level));
      if (startIndex < 0 || !bars[startIndex]) return null;
      const point = toPoint(bars[startIndex].close, startIndex);
      if (!point) return null;
      const labelX = Math.max(8, Math.min(width - 142, point.x - 58));
      const arrowY = Math.min(height - 18, Math.max(48, point.y - 10));
      return <g key={`tracker-start-${bars[startIndex].time}`} className="tracker-start-marker">
        <text x={labelX} y="20">START HERE · N {trackerPeriod}</text>
        <line x1={point.x} y1="27" x2={point.x} y2={arrowY} />
        <polygon points={`${point.x},${arrowY + 7} ${point.x - 5},${arrowY - 2} ${point.x + 5},${arrowY - 2}`} />
      </g>;
    })() : null;
    const secondaryMarkers = canvas === 'entry' && showManualTracker
      ? secondaryReturnPoints.flatMap((marker) => {
        const index = bars.findIndex(bar => Number(bar.time) === marker.time);
        if (index < visibleFrom || index >= visibleTo) return [];
        const point = toPoint(marker.price, index);
        if (!point) return [];
        // The comparator belongs to the prior candle whose body supplied the
        // max/min threshold, not to the current candle where the crossing fires.
        const comparisonIndex = bars.findIndex(bar => Number(bar.time) === marker.comparisonTime);
        const comparisonPoint = comparisonIndex >= 0 ? toPoint(marker.comparisonPrice, comparisonIndex) : null;
        return [<g key={`secondary-return-${marker.time}`}>
          {comparisonPoint && <circle cx={comparisonPoint.x} cy={comparisonPoint.y} r="5.5" className="secondary-return-comparator-marker" pointerEvents="all" onPointerEnter={() => setIndicatorHover({ canvas, x: comparisonPoint.x, y: comparisonPoint.y, label: `COMPARADOR · ${marker.side.toUpperCase()} · N ${secondaryTrackerEffectivePeriod} · ${formatPaperPrice(marker.comparisonPrice)}` })} onPointerLeave={() => setIndicatorHover(null)}><title>Secondary Returns · Comparador N {secondaryTrackerEffectivePeriod}: {formatPaperPrice(marker.comparisonPrice)}</title></circle>}
          <circle cx={point.x} cy={point.y} r="9" className="secondary-return-marker" pointerEvents="all" onPointerEnter={() => setIndicatorHover({ canvas, x: point.x, y: point.y, label: `SECONDARY RETURNS · ${marker.side.toUpperCase()} · N ${secondaryTrackerEffectivePeriod}` })} onPointerLeave={() => setIndicatorHover(null)}><title>Secondary Returns · {marker.side.toUpperCase()} · N ${secondaryTrackerEffectivePeriod} · Cierre {formatPaperPrice(marker.price)} · Comparador ${formatPaperPrice(marker.comparisonPrice)}</title></circle>
        </g>];
      })
      : [];
    return <g className={`price-indicators price-indicators-${canvas}`}>
      {showSevenAmMarkers && <g className="seven-am-marker-layer">{bars.slice(visibleFrom, visibleTo).map((bar, offset) => {
        const index = visibleFrom + offset;
        if (!sevenAmWindow[index]) return null;
        const point = toPoint(bar.close, index);
        return point ? <circle key={`seven-am-${canvas}-${bar.time}`} cx={point.x} cy={point.y} r="6" className="ny-interest-marker"><title>Ventana 7 AM · {chartTimeLabel(bar.time, SESSION_TIMEZONE, true)}</title></circle> : null;
      })}</g>}
      {showSsl && <><path d={path(ssl.up)} className="ssl-channel ssl-channel-up" /><path d={path(ssl.down)} className="ssl-channel ssl-channel-down" /></>}
      {showRsi && !manualTrackerRsiChart && <g className="rsi-markers">{rsiMarkers}</g>}
      {manualTrackerRsiChart && <g className="manual-tracker-rsi-markers">{manualRsiMarkers}</g>}
      {showTracker && <g className="tracker-signal-layer">{trackerStartMarker}</g>}
      {showManualTracker && <g className="secondary-returns-layer">{secondaryMarkers}</g>}
      {showWickExtensions && <g className="wick-extension-layer">{wickMarkers}</g>}
      {indicatorHover?.canvas === canvas && <g className="indicator-hover-label" pointerEvents="none"><rect x={Math.max(4, Math.min(width - 160, indicatorHover.x + 10))} y={Math.max(8, Math.min(height - 32, indicatorHover.y - 28))} width="150" height="24" rx="4" /><text x={Math.max(14, Math.min(width - 150, indicatorHover.x + 20))} y={Math.max(24, Math.min(height - 16, indicatorHover.y - 12))}>{indicatorHover.label}</text></g>}
    </g>;
  }

  function renderInterestMarkers() {
    return null;
  }

  function renderChartEventMarkers(canvas: ChartCanvas) {
    if (chartEventsPaused) return null;
    const chart = canvas === 'context' ? overviewChartRef.current : chartRef.current;
    const candles = canvas === 'context' ? overviewCandlesRef.current : candlesRef.current;
    const bars = canvas === 'context' ? overviewBarsRef.current : candleBarsRef.current;
    const height = canvas === 'context' ? overviewSize.height : stageSize.height;
    if (!chart || !candles || !bars.length || !chartEventOccurrences.length) return null;
    const visibleBars = renderBars(bars, canvas === 'context' ? MAX_CONTEXT_RENDER_BARS : MAX_ENTRY_RENDER_BARS);
    const markers = chartEventOccurrences.filter(event => event.symbol === symbol).flatMap(event => {
      const bar = visibleBars.reduce((closest, candidate) => Math.abs(Number(candidate.time) - event.timestamp) < Math.abs(Number(closest.time) - event.timestamp) ? candidate : closest, visibleBars[0]);
      const x = chart.timeScale().timeToCoordinate(bar.time);
      const y = candles.priceToCoordinate(bar.close);
      return x === null || x === undefined || y === null || y === undefined ? [] : [{ event, x, y: Math.max(20, Math.min(height - 20, y)) }];
    });
    return <g className="chart-event-markers">{markers.map(({ event, x, y }) => <g key={`${canvas}-${event.id}`} className="chart-event-marker" pointerEvents="all"><line x1={x} y1="0" x2={x} y2={height} stroke={event.color} /><circle cx={x} cy={y} r="6" fill={event.color} /><path d={`M ${x - 5} ${y - 13} L ${x + 5} ${y - 13} L ${x} ${y - 5} Z`} fill={event.color} /><text x={x + 8} y={Math.max(16, y - 15)} fill={event.color}>{event.title}</text><title>{`${event.title} · ${new Date(event.timestamp * 1000).toLocaleString('es-MX')}${event.description ? ` · ${event.description}` : ''}`}</title></g>)}</g>;
  }

  function renderOverviewSessions() {
    void overviewRevision;
    if (!showSessions || !overviewChartRef.current) return renderChartEventMarkers('context');
    const range = overviewChartRef.current.timeScale().getVisibleRange();
    if (!range) return renderChartEventMarkers('context');
    const from = timeNumber(range.from) - 2 * 86400;
    const to = timeNumber(range.to) + 2 * 86400;
    const events: Array<{ x: number; color: string; label: string; date: string }> = [];
    for (let day = new Date(from * 1000); day.getTime() / 1000 <= to; day.setUTCDate(day.getUTCDate() + 1)) {
      MARKET_SESSIONS.forEach(session => [[session.open, 'Open'], [session.close, 'Close']].forEach(([hour, type]) => {
        if (session.name === 'New York' && type === 'Close') return;
        const eventTime = timestampInTimezone(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), Number(hour), SESSION_TIMEZONE);
        const x = overviewChartRef.current?.timeScale().timeToCoordinate(eventTime as UTCTimestamp);
        if (x !== null && x !== undefined) events.push({ x, color: session.color, label: `${session.name} ${type}`, date: sessionDateLabel(eventTime, timezone) });
      }));
    }
    return <><g className="session-indicator">{events.map((event, index) => <g key={`${event.label}-${event.x}-${index}`}><line x1={event.x} y1="0" x2={event.x} y2={overviewSize.height} stroke={event.color} className="session-line" /><text x={event.x + 4} y="18" fill={event.color} className="session-label"><tspan x={event.x + 4} dy="0">{event.label}</tspan><tspan x={event.x + 4} dy="26">{event.date}</tspan></text></g>)}</g>{renderChartEventMarkers('context')}</>;
  }

  function renderOverviewInterestMarkers() {
    return null;
  }

  function drawingAt(point: { x: number; y: number }, canvas: ChartCanvas = 'entry') {
    for (let index = drawings.length - 1; index >= 0; index -= 1) {
      const drawing = drawings[index];
      if (drawing.contextMirror) continue;
      if (drawing.paper) continue;
      if ((canvas === 'context' && drawing.chart !== 'context') || (canvas === 'entry' && drawing.chart === 'context')) continue;
      const start = screenPoint(drawing.start, canvas);
      const end = screenPoint(drawing.end, canvas);
      if (!start || !end) continue;
      if (drawing.type === 'ruler') {
        const left = Math.min(start.x, end.x) - 8;
        const right = Math.max(start.x, end.x) + 8;
        const top = Math.min(start.y, end.y) - 8;
        const bottom = Math.max(start.y, end.y) + 8;
        if (point.x >= left && point.x <= right && point.y >= top && point.y <= bottom) return index;
      } else if (drawing.type === 'line') {
        const length = Math.hypot(end.x - start.x, end.y - start.y) || 1;
        const distance = Math.abs((end.y - start.y) * point.x - (end.x - start.x) * point.y + end.x * start.y - end.y * start.x) / length;
        if (distance <= 10) return index;
      } else {
        const stopPrice = drawing.stop?.price ?? drawing.start.price - (drawing.end.price - drawing.start.price) / 4;
        const stop = screenPoint(drawing.stop ?? { time: drawing.end.time, price: stopPrice }, canvas);
        if (stop && point.x >= Math.min(start.x, end.x) - 8 && point.x <= Math.max(start.x, end.x) + 8 && point.y >= Math.min(start.y, end.y, stop.y) - 8 && point.y <= Math.max(start.y, end.y, stop.y) + 8) return index;
      }
    }
    return null;
  }

  function startDrawing(event: PointerEvent<HTMLElement>, canvas: ChartCanvas = 'entry') {
    if ((event.target as HTMLElement).closest('.manual-forward-cut-handle')) return;
    if ((event.target as HTMLElement).closest('.price-line-hit-target, .price-line-hit-stop')) return;
    if ((event.target as HTMLElement).closest('button')) return;
    setDrawingCanvas(canvas);
    const point = pointFromEvent(event);
    if (tool === 'pan') {
      const { chart, candles } = chartContext(canvas);
      const xRange = chart?.timeScale().getVisibleLogicalRange();
      const priceRange = chart?.priceScale('right').getVisibleRange();
      const xLogical = chart?.timeScale().coordinateToLogical(point.x);
      const xLogicalNext = chart?.timeScale().coordinateToLogical(point.x + 1);
      const yPrice = candles?.coordinateToPrice(point.y);
      if (chart && candles && xLogical !== null && xLogical !== undefined && xLogicalNext !== null && xLogicalNext !== undefined && yPrice !== null && yPrice !== undefined && xRange && priceRange) {
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.setPointerCapture(event.pointerId);
        panStartRef.current = { canvas, x: point.x, y: point.y, xLogicalPerPixel: Number(xLogicalNext) - Number(xLogical), startPrice: yPrice, xRange, priceRange };
      }
      return;
    }
    if (tool === 'zoom') {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      setLassoStart(point);
      setLassoEnd(point);
      return;
    }
    const handle = handleAt(point, canvas);
    if (handle) {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      setResizeStart({ index: handle.index, endpoint: handle.endpoint });
      if (!drawings[handle.index].paper) setSelectedDrawing(handle.index);
      return;
    }
    const priceLine = priceLineAt(point, canvas);
    if (priceLine) {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      setResizeStart(priceLine);
      return;
    }
    if (!tool) {
      const hit = drawingAt(point, canvas);
      setSelectedDrawing(hit);
      setSelectedDrawings(hit === null ? [] : [hit]);
      if (hit !== null) {
        const chartPoint = chartPointFromEvent(event, canvas);
        if (chartPoint) {
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.setPointerCapture(event.pointerId);
          setMoveStart({ index: hit, point: chartPoint, drawing: drawings[hit] });
        }
      }
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    const chartPoint = chartPointFromEvent(event, canvas);
    if (chartPoint) {
      setDrawingStart(chartPoint);
      setDrawingEnd(chartPoint);
    }
  }

  function updateDrawing(event: PointerEvent<HTMLElement>) {
    if (lassoStart) {
      setLassoEnd(pointFromEvent(event));
      return;
    }
    if (panStartRef.current) {
      const point = pointFromEvent(event);
      const pan = panStartRef.current;
      const { chart, candles } = chartContext(pan.canvas);
      const currentPrice = candles?.coordinateToPrice(point.y);
      if (chart && currentPrice !== null && currentPrice !== undefined) {
        const xDelta = -(point.x - pan.x) * pan.xLogicalPerPixel;
        const yDelta = pan.startPrice - Number(currentPrice);
        // Apply both axes from the original range in one pass. Reading the
        // already-shifted range here causes diagonal drags to oscillate.
        chart.timeScale().setVisibleLogicalRange({ from: pan.xRange.from + xDelta, to: pan.xRange.to + xDelta });
        chart.priceScale('right').setVisibleRange({ from: pan.priceRange.from + yDelta, to: pan.priceRange.to + yDelta });
      }
      return;
    }
    if (moveStart) {
      const point = chartPointFromEvent(event, drawingCanvas);
      if (!point) return;
      const timeDelta = Number(point.time) - Number(moveStart.point.time);
      const priceDelta = point.price - moveStart.point.price;
      const shift = (value: ChartPoint): ChartPoint => ({ time: (Number(value.time) + timeDelta) as UTCTimestamp, price: value.price + priceDelta });
      setDrawings(current => current.map((drawing, index) => index === moveStart.index ? { ...drawing, start: shift(moveStart.drawing.start), end: shift(moveStart.drawing.end), stop: moveStart.drawing.stop ? shift(moveStart.drawing.stop) : undefined } : drawing));
      return;
    }
    if (resizeStart) {
      const point = pointFromEvent(event);
      const { candles } = chartContext(drawingCanvas);
      const price = candles?.coordinateToPrice(point.y);
      if (price === null || price === undefined) return;
      const resize = resizeStart;
      if (resize.source === 'tracker') {
        const operation = symbolHistoryReady ? trackerVirtualOperations.find(item => !item.closed) : undefined;
        if (!operation) return;
        const currentOverride = trackerLivePriceOverride?.symbol === symbol && trackerLivePriceOverride.operationId === operation.id
          ? trackerLivePriceOverride
          : null;
        const targetPrice = currentOverride?.targetPrice ?? operation.target.price;
        const stopPrice = currentOverride?.stopPrice ?? operation.stop.price;
        const adjustedPrice = resize.endpoint === 'target'
          ? (operation.side === 'long' ? Math.max(price, stopPrice) : Math.min(price, stopPrice))
          : (operation.side === 'long' ? Math.min(price, targetPrice) : Math.max(price, targetPrice));
        setTrackerLivePriceOverride({
          symbol,
          operationId: operation.id,
          targetPrice: resize.endpoint === 'target' ? adjustedPrice : targetPrice,
          stopPrice: resize.endpoint === 'stop' ? adjustedPrice : stopPrice,
        });
        return;
      }
      if (resize.source === 'binance' && resize.endpoint === 'target') {
        const drawing = productionDrawings[resize.index];
        if (!drawing || !drawing.symbol || !drawing.stop) return;
        const boundedPrice = drawing.type === 'long' ? Math.max(price, drawing.stop.price) : Math.min(price, drawing.stop.price);
        const next = { symbol: drawing.symbol, price: boundedPrice };
        pendingBinanceTpRef.current = next;
        setPendingBinanceTp(next);
        return;
      }
      setDrawings(current => current.map((drawing, index) => {
        if (index !== resize.index || drawing.closed) return drawing;
        if (resize.endpoint === 'target' && drawing.paper && drawing.target && drawing.stop) {
          const boundedPrice = drawing.type === 'long' ? Math.max(price, drawing.stop.price) : Math.min(price, drawing.stop.price);
          return { ...drawing, target: { ...drawing.target, price: boundedPrice } };
        }
        if (resize.endpoint === 'stop' && drawing.stop) {
          const boundary = drawing.paper && drawing.target ? drawing.target.price : drawing.start.price;
          const boundedPrice = drawing.type === 'long' ? Math.min(price, boundary) : Math.max(price, boundary);
          return { ...drawing, stop: { ...drawing.stop, price: boundedPrice } };
        }
        return drawing;
      }));
      return;
    }
    if (!tool || !drawingStart || resizeStart) return;
    const point = chartPointFromEvent(event, drawingCanvas);
    if (point) setDrawingEnd(point);
  }

  function finishDrawing(event: PointerEvent<HTMLElement>) {
    if (lassoStart) {
      const end = pointFromEvent(event);
      const left = Math.min(lassoStart.x, end.x);
      const right = Math.max(lassoStart.x, end.x);
      const top = Math.min(lassoStart.y, end.y);
      const bottom = Math.max(lassoStart.y, end.y);
      if (tool === 'zoom') {
        const { chart, candles } = chartContext(drawingCanvas);
        const from = chart?.timeScale().coordinateToLogical(left);
        const to = chart?.timeScale().coordinateToLogical(right);
        const yTop = candles?.coordinateToPrice(top);
        const yBottom = candles?.coordinateToPrice(bottom);
        if (chart && from !== null && from !== undefined && to !== null && to !== undefined && yTop !== null && yTop !== undefined && yBottom !== null && yBottom !== undefined && Number.isFinite(from) && Number.isFinite(to) && Number.isFinite(yTop) && Number.isFinite(yBottom)) {
          chart.timeScale().setVisibleLogicalRange({ from: Math.min(Number(from), Number(to)), to: Math.max(Number(from), Number(to)) });
          chart.priceScale('right').setVisibleRange({ from: Math.min(Number(yTop), Number(yBottom)), to: Math.max(Number(yTop), Number(yBottom)) });
        }
        setLassoStart(null);
        setLassoEnd(null);
        setTool(null);
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        return;
      }
      const matches = drawings.map((drawing, index) => ({ drawing, index })).filter(({ drawing }) => {
        if (drawing.paper || (drawingCanvas === 'context' && drawing.chart !== 'context') || (drawingCanvas === 'entry' && drawing.chart === 'context')) return false;
        const points = [drawing.start, drawing.end, ...(drawing.stop ? [drawing.stop] : []), ...(drawing.target ? [drawing.target] : [])].map(point => screenPoint(point, drawingCanvas));
        return points.some(point => point !== null && point.x >= left && point.x <= right && point.y >= top && point.y <= bottom);
      }).map(({ index }) => index);
      setSelectedDrawings(matches);
      setSelectedDrawing(matches[0] ?? null);
      setLassoStart(null);
      setLassoEnd(null);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      return;
    }
    if (panStartRef.current) {
      panStartRef.current = null;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      return;
    }
    if (moveStart) {
      updateDrawing(event);
      setMoveStart(null);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      return;
    }
    if (resizeStart) {
      updateDrawing(event);
      setResizeStart(null);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      return;
    }
    if (!tool || tool === 'pan' || !drawingStart) return;
    event.preventDefault();
    event.stopPropagation();
    const end = chartPointFromEvent(event, drawingCanvas);
    if (!end) return;
    const positionEnd = tool === 'long'
      ? { ...end, price: Math.max(end.price, drawingStart.price) }
      : tool === 'short'
        ? { ...end, price: Math.min(end.price, drawingStart.price) }
        : end;
    const stopPrice = drawingStart.price - (positionEnd.price - drawingStart.price) / 4;
    const stop = tool === 'long' || tool === 'short' ? { time: positionEnd.time, price: stopPrice } : undefined;
    setDrawings(current => [...current, { type: tool, chart: drawingCanvas, start: drawingStart, end: positionEnd, stop }]);
    setDrawingStart(null);
    setDrawingEnd(null);
    setTool(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  async function openSimulatedPosition(type: 'long' | 'short') {
    if (broker === 'binance' && scannerTargetPercent == null) {
      setPaperSyncError(`El scanner todavía no tiene un TP vigente para ${symbol}.`);
      return;
    }
    const liveMark = binanceLivePriceRef.current;
    if (broker === 'binance' && (!liveMark || liveMark.symbol !== symbol || Date.now() - liveMark.receivedAt > 5_000)) {
      setPaperSyncError(`Esperando el precio en vivo de Binance para ${symbol}.`);
      return;
    }
    if (!auth.accessToken || !paperReadyRef.current) {
      setPaperSyncError('La cuenta paper todavía está cargando.');
      return;
    }
    // A new operation replaces the active visual focus; do not keep the last
    // closed operation pinned on the chart while the new one is created.
    setVisibleClosedId(null);
    const latest = candleDataRef.current[candleDataRef.current.length - 1];
    if (!latest) return;
    const marketPrice = broker === 'binance' ? liveMark!.price : latest.close;
    const entry = broker === 'binance' && binanceRules?.tick_size
      ? roundToBinance(marketPrice, binanceRules.tick_size, binanceRules.price_precision)
      : latest.close;
    const direction = type === 'long' ? 1 : -1;
    const recommendation = labRecommendations?.[type];
    const storedAssist = JSON.parse(localStorage.getItem('helloworld-paper-assist') ?? '{}') as { stopPercent?: number; targetPercent?: number };
    const stopDistance = broker === 'binance'
      ? activeSharedStopPercent / 100
      : recommendation?.mae
        ? recommendation.mae / 100
        : Number.isFinite(storedAssist.stopPercent) && (storedAssist.stopPercent ?? 0) > 0
          ? (storedAssist.stopPercent as number) / 100
          : 0.00087;
    const targetDistance = broker === 'binance'
      ? (scannerTargetPercent ?? binanceTargetPercent) / 100
      : recommendation?.mfe ? recommendation.mfe / 100 : Number.isFinite(storedAssist.targetPercent) && (storedAssist.targetPercent ?? 0) > 0 ? (storedAssist.targetPercent as number) / 100 : stopDistance * 4;
    const rawTarget = entry * (1 + direction * targetDistance);
    const rawStop = entry * (1 - direction * stopDistance);
    const target = broker === 'binance' && binanceRules?.tick_size ? roundToBinance(rawTarget, binanceRules.tick_size, binanceRules.price_precision) : rawTarget;
    const stop = broker === 'binance' && binanceRules?.tick_size ? roundToBinance(rawStop, binanceRules.tick_size, binanceRules.price_precision) : rawStop;
    const intervalSeconds = 60;
    const futureTime = (Number(latest.time) + intervalSeconds * 5) as UTCTimestamp;
    const riskPercent = Number((JSON.parse(localStorage.getItem('helloworld-paper-assist') ?? '{}') as { riskPercent?: number }).riskPercent) || paperRiskPercent;
    const riskAmount = paperInitialBalance * riskPercent / 100;
    const stopPercent = Math.abs(entry - stop) / entry;
    // Binance risk is defined by the price excursion (MAE). Fees and
    // slippage are settled separately in PNL; they must not shrink the
    // crypto exposure target. cTrader keeps its existing fee-aware sizing.
    const sizingStop = broker === 'binance' ? stopPercent : stopPercent + tradingCostRate(broker);
    const riskBoundNotional = sizingStop > 0 ? riskAmount / sizingStop : 0;
    const operationLeverage = Math.min(recommendation?.leverage ?? paperLeverage, brokerMaxLeverage);
    const maximumBinanceLeverage = maxLeverageFor('binance', symbol);
    const requestedBinanceLeverage = binanceSizingMode === 'maximum'
      ? Math.floor(Math.max(BINANCE_MIN_OPERATION_LEVERAGE, maximumBinanceLeverage))
      : BINANCE_MIN_OPERATION_LEVERAGE;
    const effectiveLeverage = broker === 'binance'
      ? Math.min(requestedBinanceLeverage, maximumBinanceLeverage)
      : operationLeverage;
    // Minimum mode uses Binance's minimum notional. Maximum mode sizes the
    // position up to the 1% balance budget, including estimated round-trip
    // fees/slippage, while respecting the available margin and leverage.
    const binanceAvailableBalance = Number(binanceLiveAccount?.available_balance ?? binanceSymbolConfig?.futures_balance ?? 0);
    const binanceRiskBudget = riskBalanceForSizing * riskPercent / 100;
    const binanceCostRate = tradingCostRate('binance');
    const riskBoundBinanceNotional = (stopPercent + binanceCostRate) > 0 ? binanceRiskBudget / (stopPercent + binanceCostRate) : 0;
    const usableBinanceMargin = binanceAvailableBalance > 0 ? Math.max(0, binanceAvailableBalance - BINANCE_MARGIN_RESERVE_USDT) : 0;
    const maximumAffordableNotional = usableBinanceMargin * effectiveLeverage;
    const requestedNotional = broker === 'binance' && binanceRules
      ? binanceSizingMode === 'minimum'
        ? binanceRules.min_notional
        : Math.min(Math.max(binanceRules.min_notional, riskBoundBinanceNotional), maximumAffordableNotional || Math.max(binanceRules.min_notional, riskBoundBinanceNotional))
      : Math.min(riskBoundNotional, paperInitialBalance * effectiveLeverage);
    const quantity = broker === 'binance' && binanceRules
      ? (() => {
        const roundedUp = roundUpToBinance(requestedNotional / entry, binanceRules.step_size, binanceRules.quantity_precision);
        const roundedDown = roundToBinance(requestedNotional / entry, binanceRules.step_size, binanceRules.quantity_precision);
        const roundedUpMargin = effectiveLeverage > 0 ? roundedUp * entry / effectiveLeverage : 0;
        return binanceAvailableBalance > 0 && roundedUpMargin > usableBinanceMargin ? roundedDown : roundedUp;
      })()
      : (entry > 0 ? requestedNotional / entry : 0);
    const notional = quantity * entry;
    if (broker === 'binance' && binanceRules && (quantity < binanceRules.min_qty || notional < binanceRules.min_notional)) {
      setPaperSyncError(`La operación mínima de ${symbol} requiere ${binanceRules.min_notional.toFixed(2)} USDT de notional.`);
      return;
    }
    const margin = effectiveLeverage > 0 ? notional / effectiveLeverage : 0;
    if (broker === 'binance' && binanceAvailableBalance > 0 && margin > usableBinanceMargin + 1e-8) {
      setPaperSyncError(`El margin calculado (${margin.toFixed(4)} USDT) supera el margin utilizable (${usableBinanceMargin.toFixed(4)} USDT); se reserva ${BINANCE_MARGIN_RESERVE_USDT.toFixed(2)} USDT.`);
      return;
    }
    let paperEntry = entry;
    let paperStop = stop;
    let paperTarget = target;
    let paperNotional = notional;
    let paperMargin = margin;
    if (broker === 'binance' && executionMode === 'production') {
      try {
        const realResponse = await fetch(`${apiUrl}/trading/binance/real/operations`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${auth.accessToken}`, 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            symbol,
            side: type.toUpperCase(),
            quantity,
            stop_loss: stop,
            take_profit: target,
            stop_percent: activeSharedStopPercent,
            target_percent: scannerTargetPercent ?? binanceTargetPercent,
            leverage: effectiveLeverage,
            confirmed: true,
          }),
        });
        const realPayload = await realResponse.json() as { detail?: string; entry?: { avgPrice?: string; price?: string } };
        if (!realResponse.ok) throw new Error(realPayload.detail ?? 'Binance rechazó la orden real.');
        const averageOpen = Number(realPayload.entry?.avgPrice ?? realPayload.entry?.price ?? 0);
        if (averageOpen > 0 && binanceRules?.tick_size) {
          paperEntry = roundToBinance(averageOpen, binanceRules.tick_size, binanceRules.price_precision);
          paperStop = roundToBinance(paperEntry * (1 - direction * stopDistance), binanceRules.tick_size, binanceRules.price_precision);
          paperTarget = roundToBinance(paperEntry * (1 + direction * targetDistance), binanceRules.tick_size, binanceRules.price_precision);
          paperNotional = quantity * paperEntry;
          paperMargin = effectiveLeverage > 0 ? paperNotional / effectiveLeverage : 0;
        }
      } catch (reason) {
        setPaperSyncError(reason instanceof Error ? reason.message : 'No se pudo abrir la operación real en Binance.');
        return;
      }
      // In production the Binance position is rendered directly from the
      // account stream. Do not create a second Paper database operation.
      setPaperSyncError('');
      return;
    }
    const response = await fetch(`${apiUrl}/trading/paper/operations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auth.accessToken}`, 'Content-Type': 'application/json' },
      credentials: 'include',
    body: JSON.stringify({ symbol, side: type, chart: 'entry', entry_time: Number(latest.time), entry_price: paperEntry, current_time: Number(latest.time), current_price: paperEntry, stop_time: Number(futureTime), stop_price: paperStop, target_time: Number(futureTime), target_price: paperTarget, risk_percent: riskPercent, quantity, notional: paperNotional, margin: paperMargin, pnl: 0, status: 'OPEN', close_reason: null }),
    });
    if (!response.ok) {
      setPaperSyncError('No se pudo guardar la paper operation.');
      return;
    }
    const saved = await response.json() as { id: string };
    const position: Drawing = {
      id: saved.id, symbol, type, paper: true, status: 'OPEN', quantity,
      start: { time: latest.time, price: paperEntry },
      end: { time: latest.time, price: paperEntry },
      stop: { time: futureTime, price: paperStop },
      target: { time: futureTime, price: paperTarget },
      riskPercent, notional: paperNotional, margin: paperMargin, pnl: 0,
    };
    setDrawings(current => {
      const next = [...current, position];
      setVisibleClosedId(null);
      activePositionIndexRef.current = next.length - 1;
      setActivePositionIndex(next.length - 1);
      setSelectedDrawing(null);
      return next;
    });
    setPaperSyncError('');
  }

  async function closeBinancePosition(position: BinancePosition) {
    if (!auth.accessToken || !position.symbol || binanceCloseBusy) return;
    if (!window.confirm(`¿Cerrar la posición REAL de ${position.symbol} en Binance?`)) return;
    setBinanceCloseBusy(position.symbol);
    setPaperSyncError('');
    try {
      const response = await fetch(`${apiUrl}/trading/binance/real/operations/${encodeURIComponent(position.symbol)}/close`, {
        method: 'POST', headers: { Authorization: `Bearer ${auth.accessToken}`, 'Content-Type': 'application/json' },
        credentials: 'include', body: JSON.stringify({ confirmed: true }),
      });
      const payload = await response.json() as { detail?: string };
      if (!response.ok) throw new Error(payload.detail ?? 'Binance no pudo cerrar la posición.');
      setBinanceLiveAccount(current => current ? { ...current, positions: (current.positions ?? []).filter(item => item.symbol !== position.symbol) } : current);
      setPaperSyncError('');
    } catch (reason) {
      setPaperSyncError(reason instanceof Error ? reason.message : 'No se pudo cerrar la posición real.');
    } finally {
      setBinanceCloseBusy(null);
    }
  }

  async function confirmBinanceTakeProfit() {
    const draft = pendingBinanceTpRef.current;
    if (!draft || !auth.accessToken) return;
    try {
      const response = await fetch(`${apiUrl}/trading/binance/real/operations/${encodeURIComponent(draft.symbol)}/take-profit`, {
        method: 'POST', headers: { Authorization: `Bearer ${auth.accessToken}`, 'Content-Type': 'application/json' },
        credentials: 'include', body: JSON.stringify({ take_profit: draft.price, confirmed: true }),
      });
      const payload = await response.json() as { detail?: string };
      if (!response.ok) throw new Error(payload.detail ?? 'Binance no pudo actualizar el TP.');
      pendingBinanceTpRef.current = null;
      setPendingBinanceTp(null);
      setPaperSyncError('');
    } catch (reason) {
      setPaperSyncError(reason instanceof Error ? reason.message : 'No se pudo actualizar el TP real.');
    }
  }

  async function closePaperPosition(position: Drawing) {
    if (!position.id || position.closed || !auth.accessToken) return;
    const direction = position.type === 'long' ? 1 : -1;
    const priceChange = ((position.end.price - position.start.price) / position.start.price) * direction;
    const status = priceChange >= 0 ? 'CLOSED - WIN' : 'CLOSED - FAILED';
    const stopDistance = Math.abs(position.start.price - (position.stop?.price ?? position.start.price));
    const stopPercent = position.start.price > 0 ? stopDistance / position.start.price : 0;
    const notional = Number.isFinite(position.notional) && (position.notional ?? 0) > 0
      ? position.notional as number
      : Math.min(stopPercent > 0 ? paperRiskAmount / stopPercent : 0, paperInitialBalance * paperLeverage);
    const grossPnl = priceChange * notional;
    const costs = tradingCosts(broker, notional);
    const pnl = grossPnl - costs.total;
    const response = await fetch(`${apiUrl}/trading/paper/operations/${position.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${auth.accessToken}`, 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        symbol: position.symbol ?? symbol,
        side: position.type,
        chart: position.chart === 'context' ? 'context' : 'entry',
        entry_time: Number(position.start.time), entry_price: position.start.price,
        current_time: Number(position.end.time), current_price: position.end.price,
        stop_time: Number(position.stop?.time ?? position.end.time), stop_price: position.stop?.price ?? position.start.price,
        target_time: Number(position.target?.time ?? position.end.time), target_price: position.target?.price ?? position.end.price,
        risk_percent: position.riskPercent ?? paperRiskPercent, quantity: position.quantity ?? (position.start.price > 0 ? notional / position.start.price : 0), notional, margin: position.margin ?? (paperLeverage > 0 ? notional / paperLeverage : 0), pnl,
        status, close_reason: 'MANUAL',
      }),
    });
    if (!response.ok) {
      setPaperSyncError('No se pudo cerrar la paper position.');
      return;
    }
    setDrawings(current => current.map(drawing => drawing.id === position.id ? { ...drawing, closed: true, status, closeReason: 'MANUAL', notional, margin: position.margin ?? (paperLeverage > 0 ? notional / paperLeverage : 0), pnl } : drawing));
    setVisibleClosedId(null);
    setActivePositionIndex(null);
    setSelectedDrawing(null);
    setPaperTab('closed');
  }

  async function deletePaperPosition(position: Drawing) {
    if (!position.id || !position.closed || !auth.accessToken) return;
    const response = await fetch(`${apiUrl}/trading/paper/operations/${position.id}`, {
      method: 'DELETE', headers: { Authorization: `Bearer ${auth.accessToken}` }, credentials: 'include',
    });
    if (!response.ok) {
      setPaperSyncError('No se pudo borrar la paper operation cerrada.');
      return;
    }
    setDrawings(current => current.filter(drawing => drawing.id !== position.id));
    if (visibleClosedId === position.id) setVisibleClosedId(null);
  }

  function chooseTool(key: 'line' | 'ruler' | 'long' | 'short' | 'zoom' | 'pan') {
    setTool(tool === key ? null : key);
  }

  function captureChartViewport(canvas: ChartCanvas) {
    const { chart } = chartContext(canvas);
    const data = canvas === 'entry' ? candleBarsRef.current : overviewBarsRef.current;
    if (chart && data.length > 0) syncViewportSnapshot(chart, data, canvas === 'entry' ? setEntryViewportSnapshot : setOverviewViewportSnapshot);
  }

  function finishDrawingAndCapture(event: PointerEvent<HTMLElement>, canvas: ChartCanvas) {
    finishDrawing(event);
    requestAnimationFrame(() => captureChartViewport(canvas));
  }

  const productionPositions = (binanceLiveAccount?.positions ?? []).filter(position => Math.abs(Number(position.quantity ?? 0)) > 0);
  const productionDrawings: Drawing[] = productionPositions.map((position, index) => {
    const quantity = Number(position.quantity ?? 0);
    const type: 'long' | 'short' = quantity >= 0 ? 'long' : 'short';
    const matchingIntent = binanceExecutionIntents.find(item => item.symbol === position.symbol && item.side === (type === 'long' ? 'LONG' : 'SHORT'))
      ?? binanceExecutionIntents.find(item => item.symbol === position.symbol);
    const entry = Number(matchingIntent?.entry_price ?? position.entry_price ?? 0);
    const current = Number(position.mark_price ?? 0) || binanceLivePriceRef.current?.price || entry;
    const lastTime = candleBarsRef.current[candleBarsRef.current.length - 1]?.time ?? (Math.floor(Date.now() / 1000) as UTCTimestamp);
    // The exchange position is authoritative for existence. Keep the latest
    // matching intent even when it temporarily carries ERROR/CLOSING, so an
    // already-open real position never loses its visual SL/TP levels.
    const intent = matchingIntent && matchingIntent.stop_loss && matchingIntent.take_profit ? matchingIntent : binanceExecutionIntents.find(item => item.symbol === position.symbol && item.side === (type === 'long' ? 'LONG' : 'SHORT') && item.stop_loss && item.take_profit)
      ?? binanceExecutionIntents.find(item => item.symbol === position.symbol && item.stop_loss && item.take_profit);
    const parsedEntryTime = Number(matchingIntent?.entry_time ?? 0);
    const entryTime = parsedEntryTime > 0 ? parsedEntryTime as UTCTimestamp : lastTime;
    const stop = Number(intent?.stop_loss ?? entry * (1 - (type === 'long' ? 1 : -1) * FIXED_BINANCE_STOP_PERCENT / 100));
    const draftTarget = pendingBinanceTp && pendingBinanceTp.symbol === position.symbol ? pendingBinanceTp.price : undefined;
    const target = Number(draftTarget ?? intent?.take_profit ?? entry * (1 + (type === 'long' ? 1 : -1) * FIXED_BINANCE_TARGET_PERCENT / 100));
    return { id: `binance-real-${position.symbol}-${index}`, symbol: position.symbol, type, paper: true, real: true, status: 'OPEN', quantity: Math.abs(quantity), start: { time: entryTime, price: entry }, end: { time: lastTime, price: current }, stop: { time: lastTime, price: stop }, target: { time: lastTime, price: target }, notional: Math.abs(quantity) * entry, margin: Number(position.isolated_wallet ?? 0) || Math.abs(quantity) * entry / BINANCE_MIN_OPERATION_LEVERAGE, pnl: Number(position.unrealized_pnl ?? 0), riskPercent: binanceStopPercent };
  });
      const paperPositions = drawings.filter(drawing => drawing.paper && (drawing.type === 'long' || drawing.type === 'short'));
  const assist = JSON.parse(localStorage.getItem('helloworld-paper-assist') ?? '{}') as { leverage?: number };
  const theoreticalPaperLeverage = Number.isFinite(assist.leverage) && (assist.leverage ?? 0) > 0 ? (assist.leverage as number) : 10;
  const brokerMaxLeverage = maxLeverageFor(broker, symbol);
  const paperLeverage = Math.min(theoreticalPaperLeverage, brokerMaxLeverage);
  const paperRiskAmount = paperInitialBalance * paperRiskPercent / 100;
  const paperPnl = (position: Drawing) => {
    if (position.real && Number.isFinite(position.pnl)) return position.pnl as number;
    const maxLoss = Math.max(0, paperRiskAmount);
    if (position.closed && Number.isFinite(position.pnl)) return position.pnl as number;
    const stopDistance = Math.abs(position.start.price - (position.stop?.price ?? position.start.price));
    const stopPercent = position.start.price > 0 ? stopDistance / position.start.price : 0;
    const calculatedNotional = stopPercent > 0 ? paperRiskAmount / stopPercent : 0;
    const notional = Number.isFinite(position.notional) && (position.notional ?? 0) > 0
      ? position.notional as number
      : Math.min(calculatedNotional, paperInitialBalance * paperLeverage);
    const direction = position.type === 'long' ? 1 : -1;
    const grossPnl = ((position.end.price - position.start.price) / position.start.price) * direction * notional;
    const costs = tradingCosts(broker, notional);
    return Math.max(-maxLoss - costs.total, grossPnl - costs.total);
  };
  const realizedPnl = paperPositions.filter(position => position.closed).reduce((sum, position) => sum + paperPnl(position), 0);
  const unrealizedPnl = paperPositions.filter(position => !position.closed).reduce((sum, position) => sum + paperPnl(position), 0);
  const paperCosts = paperPositions.reduce((sum, position) => {
    const stopDistance = Math.abs(position.start.price - (position.stop?.price ?? position.start.price));
    const stopPercent = position.start.price > 0 ? stopDistance / position.start.price : 0;
    const calculatedNotional = stopPercent > 0 ? paperRiskAmount / stopPercent : 0;
    const notional = Number.isFinite(position.notional) && (position.notional ?? 0) > 0
      ? position.notional as number
      : Math.min(calculatedNotional, paperInitialBalance * paperLeverage);
    return sum + tradingCosts(broker, notional).total;
  }, 0);
  const paperEquity = paperInitialBalance + realizedPnl + unrealizedPnl;
  const productionOnly = broker === 'binance' && executionMode === 'production';
  productionDrawingsRef.current = productionDrawings;
  productionOnlyRef.current = productionOnly;
  const displayedBinanceClosedIntents = paperTab === 'closed' ? binanceExecutionIntents.filter(intent => intent.status === 'CLOSED') : [];
  const closedBinanceDrawings: Drawing[] = displayedBinanceClosedIntents.map((intent, index) => ({
    id: `binance-history-${intent.id ?? index}`, symbol: intent.symbol, type: String(intent.side ?? '').toLowerCase() === 'long' ? 'long' : 'short',
    paper: true, real: true, closed: true, status: 'CLOSED - WIN', quantity: Number(intent.quantity ?? 0),
    start: { time: Math.floor(Date.now() / 1000) as UTCTimestamp, price: 0 }, end: { time: Math.floor(Date.now() / 1000) as UTCTimestamp, price: 0 },
    stop: { time: Math.floor(Date.now() / 1000) as UTCTimestamp, price: Number(intent.stop_loss ?? 0) }, target: { time: Math.floor(Date.now() / 1000) as UTCTimestamp, price: Number(intent.take_profit ?? 0) },
  }));
  const displayedPaperPositions = [...(productionOnly ? [] : paperPositions), ...closedBinanceDrawings].filter(position => paperTab === 'open' ? !position.closed : position.closed);
  const displayedBinancePositions = paperTab === 'open'
    ? (binanceLiveAccount?.positions ?? []).filter(position => Math.abs(Number(position.quantity ?? 0)) > 0)
    : [];
  const calendarDayKey = (timestamp: UTCTimestamp) => {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(Number(timestamp) * 1000));
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  };
  const pnlByCalendarDay = new Map<string, { pnl: number; trades: number; wins: number; losses: number }>();
  paperPositions.filter(position => position.closed).forEach(position => {
    const key = calendarDayKey(position.end.time);
    const current = pnlByCalendarDay.get(key) ?? { pnl: 0, trades: 0, wins: 0, losses: 0 };
    const pnl = paperPnl(position);
    current.pnl += pnl;
    current.trades += 1;
    if (pnl >= 0) current.wins += 1; else current.losses += 1;
    pnlByCalendarDay.set(key, current);
  });
  const calendarMonthKey = `${pnlCalendarMonth.year}-${String(pnlCalendarMonth.month + 1).padStart(2, '0')}`;
  const calendarMonthPnl = Array.from(pnlByCalendarDay.entries()).filter(([key]) => key.startsWith(`${calendarMonthKey}-`)).reduce((sum, [, value]) => sum + value.pnl, 0);
  const calendarMonthTrades = Array.from(pnlByCalendarDay.entries()).filter(([key]) => key.startsWith(`${calendarMonthKey}-`)).reduce((sum, [, value]) => sum + value.trades, 0);
  const calendarMonthWins = Array.from(pnlByCalendarDay.entries()).filter(([key]) => key.startsWith(`${calendarMonthKey}-`)).reduce((sum, [, value]) => sum + value.wins, 0);
  const calendarMonthDays = new Date(pnlCalendarMonth.year, pnlCalendarMonth.month + 1, 0).getDate();
  const calendarFirstDay = (new Date(pnlCalendarMonth.year, pnlCalendarMonth.month, 1).getDay() + 6) % 7;
  const calendarMonthLabel = new Intl.DateTimeFormat('es-MX', { month: 'long', year: 'numeric' }).format(new Date(pnlCalendarMonth.year, pnlCalendarMonth.month, 15));
  const changeCalendarMonth = (delta: number) => setPnlCalendarMonth(current => {
    const next = new Date(current.year, current.month + delta, 1);
    return { year: next.getFullYear(), month: next.getMonth() };
  });
  const pnlCalendarModal = showPnlCalendar && <div className="pnl-calendar-backdrop" role="presentation" onClick={() => setShowPnlCalendar(false)}><section className="pnl-calendar-modal" role="dialog" aria-modal="true" aria-labelledby="pnl-calendar-title" onClick={event => event.stopPropagation()}><div className="pnl-calendar-head"><div><span className="positions-kicker">PAPER · PNL LEDGER</span><h2 id="pnl-calendar-title">Calendario PNL</h2><p>Resultado neto por día · {timezone === 'America/Cancun' ? 'Cancún' : timezone}</p></div><button type="button" onClick={() => setShowPnlCalendar(false)} aria-label="Cerrar calendario">×</button></div><div className="pnl-calendar-summary"><div><small>PNL del mes</small><strong className={calendarMonthPnl >= 0 ? 'value-positive' : 'value-negative'}>{calendarMonthPnl >= 0 ? '+' : ''}{calendarMonthPnl.toFixed(2)} USDT</strong></div><div><small>Operaciones cerradas</small><strong>{calendarMonthTrades}</strong></div><div><small>Win rate</small><strong>{calendarMonthTrades ? `${((calendarMonthWins / calendarMonthTrades) * 100).toFixed(1)}%` : '—'}</strong></div></div><div className="pnl-calendar-toolbar"><button type="button" onClick={() => changeCalendarMonth(-1)} aria-label="Mes anterior">‹</button><strong>{calendarMonthLabel.charAt(0).toUpperCase() + calendarMonthLabel.slice(1)}</strong><button type="button" onClick={() => changeCalendarMonth(1)} aria-label="Mes siguiente">›</button><button type="button" onClick={() => { const now = new Date(); setPnlCalendarMonth({ year: now.getFullYear(), month: now.getMonth() }); }}>Hoy</button></div><div className="pnl-calendar-grid pnl-calendar-weekdays">{['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'].map(day => <span key={day}>{day}</span>)}</div><div className="pnl-calendar-grid">{Array.from({ length: calendarFirstDay }, (_, index) => <div key={`empty-${index}`} className="pnl-calendar-day pnl-calendar-empty" />)}{Array.from({ length: calendarMonthDays }, (_, index) => { const day = index + 1; const key = `${calendarMonthKey}-${String(day).padStart(2, '0')}`; const result = pnlByCalendarDay.get(key); const dayClass = result ? result.pnl >= 0 ? 'pnl-calendar-profit' : 'pnl-calendar-loss' : 'pnl-calendar-neutral'; return <div key={key} className={`pnl-calendar-day ${dayClass}`}><b>{day}</b>{result ? <><strong>{result.pnl >= 0 ? '+' : ''}{result.pnl.toFixed(2)}</strong><small>{result.trades} {result.trades === 1 ? 'operación' : 'operaciones'}</small></> : <small>—</small>}</div>; })}</div></section></div>;
  const paperStatsSource = paperPositions.filter(position => position.closed && !position.real);
  const paperStatsPositions = paperStatsSource.filter(position => {
    const positionDay = calendarDayKey(position.end.time);
    return (paperStatsSymbol === 'ALL' || (position.symbol ?? symbol) === paperStatsSymbol) && (!paperStatsFrom || positionDay >= paperStatsFrom) && (!paperStatsTo || positionDay <= paperStatsTo);
  });
  const paperStatsPnls = paperStatsPositions.map(position => paperPnl(position));
  const paperStatsWins = paperStatsPnls.filter(pnl => pnl > 0);
  const paperStatsLosses = paperStatsPnls.filter(pnl => pnl < 0);
  const paperStatsGrossWins = paperStatsWins.reduce((sum, pnl) => sum + pnl, 0);
  const paperStatsGrossLosses = paperStatsLosses.reduce((sum, pnl) => sum + pnl, 0);
  const paperStatsNet = paperStatsPnls.reduce((sum, pnl) => sum + pnl, 0);
  const paperStatsAverageWin = paperStatsWins.length ? paperStatsGrossWins / paperStatsWins.length : 0;
  const paperStatsAverageLoss = paperStatsLosses.length ? paperStatsGrossLosses / paperStatsLosses.length : 0;
  const paperStatsProfitFactor = paperStatsGrossLosses < 0 ? paperStatsGrossWins / Math.abs(paperStatsGrossLosses) : paperStatsGrossWins > 0 ? Infinity : 0;
  const paperStatsExpectancy = paperStatsPnls.length ? paperStatsNet / paperStatsPnls.length : 0;
  const paperStatsOrdered = [...paperStatsPositions].sort((left, right) => Number(left.end.time) - Number(right.end.time));
  const paperStatsStart = paperStatsOrdered[0]?.end.time;
  const paperStatsEnd = paperStatsOrdered[paperStatsOrdered.length - 1]?.end.time;
  const paperStatsDate = (time: Time | undefined) => time === undefined ? '—' : chartTimeLabel(time, timezone, true);
  const paperStatsDrawdown = [...paperStatsPositions].sort((left, right) => Number(left.end.time) - Number(right.end.time)).reduce((state, position) => {
    state.equity += paperPnl(position);
    state.peak = Math.max(state.peak, state.equity);
    state.drawdown = Math.max(state.drawdown, state.peak - state.equity);
    return state;
  }, { equity: 0, peak: 0, drawdown: 0 }).drawdown;
  const paperStatsSymbols = [...new Set(paperStatsSource.map(position => position.symbol ?? symbol))].sort();
  const formatStatsPnl = (value: number) => `${value >= 0 ? '+' : ''}${value.toFixed(2)} USDT`;
  const paperStatsPanel = <section className="paper-stats-panel" aria-label="Estadísticas Paper de trading"><div className="paper-stats-head"><div><span className="positions-kicker">PAPER · TRADING STATS</span><h2>Estadísticas Paper de Trading</h2><p>Solo operaciones Paper cerradas · usa estos datos para validar la estrategia antes de aumentar el risk %.</p></div><div className="paper-stats-filters"><label>Símbolo<select value={paperStatsSymbol} onChange={event => setPaperStatsSymbol(event.target.value)}><option value="ALL">Todos</option>{paperStatsSymbols.map(option => <option key={option}>{option}</option>)}</select></label><label>Desde<input type="date" value={paperStatsFrom} onChange={event => setPaperStatsFrom(event.target.value)} /></label><label>Hasta<input type="date" value={paperStatsTo} onChange={event => setPaperStatsTo(event.target.value)} /></label><button type="button" onClick={() => { setPaperStatsSymbol('ALL'); setPaperStatsFrom(''); setPaperStatsTo(''); }}>Limpiar</button></div></div><div className="paper-stats-period"><div><small>Inicio del backtesting</small><strong>{paperStatsDate(paperStatsStart)}</strong></div><div><small>Final del backtesting</small><strong>{paperStatsDate(paperStatsEnd)}</strong></div></div><div className="paper-stats-grid"><div><small>Operaciones</small><strong>{paperStatsPositions.length}</strong></div><div><small>Win rate</small><strong className={paperStatsWins.length ? 'value-positive' : ''}>{paperStatsPositions.length ? `${(paperStatsWins.length / paperStatsPositions.length * 100).toFixed(1)}%` : '—'}</strong></div><div><small>PNL neto</small><strong className={paperStatsNet >= 0 ? 'value-positive' : 'value-negative'}>{paperStatsPositions.length ? formatStatsPnl(paperStatsNet) : '—'}</strong></div><div><small>Profit factor</small><strong>{paperStatsPositions.length ? (Number.isFinite(paperStatsProfitFactor) ? paperStatsProfitFactor.toFixed(2) : '∞') : '—'}</strong></div><div><small>Prom. ganadora</small><strong className="value-positive">{paperStatsWins.length ? formatStatsPnl(paperStatsAverageWin) : '—'}</strong></div><div><small>Prom. perdedora</small><strong className="value-negative">{paperStatsLosses.length ? formatStatsPnl(paperStatsAverageLoss) : '—'}</strong></div><div><small>Expectativa</small><strong className={paperStatsExpectancy >= 0 ? 'value-positive' : 'value-negative'}>{paperStatsPositions.length ? formatStatsPnl(paperStatsExpectancy) : '—'}</strong></div><div><small>Drawdown máx.</small><strong className="value-negative">{paperStatsPositions.length ? `-${paperStatsDrawdown.toFixed(2)} USDT` : '—'}</strong></div></div></section>;
  const labAssistPanel = labRecommendations && <section className="live-lab-assist" aria-label="Recomendaciones MAE MFE en tiempo real"><div className="live-lab-assist-head"><div><span className="positions-kicker">MAE·MFE LIVE ASSIST</span><h2>Recomendación de la vela actual</h2><p className="live-lab-meta">Horizonte: {labRecommendations.horizon} velas · Vela actual: {labRecommendations.long.label} · Intervalo: {labRecommendations.resolution}m</p></div><div className="live-lab-controls"><button type="button" className={labResolution === 1 ? 'live-lab-time-active' : ''} onClick={() => setLabResolution(1)}>1m</button><button type="button" className={labResolution === 5 ? 'live-lab-time-active' : ''} onClick={() => setLabResolution(5)}>5m</button></div></div><div className="live-lab-direction-grid">{(['long', 'short'] as const).map(type => { const recommendation = labRecommendations[type]; return <article key={type} className={`live-lab-direction ${type}`}><h3>{type === 'long' ? 'LONG' : 'SHORT'}</h3><div className="live-lab-assist-grid"><div><small>MAE</small><strong className="value-negative">-{recommendation.mae.toFixed(4)}%</strong></div><div><small>MFE</small><strong className="value-positive">+{recommendation.mfe.toFixed(4)}%</strong></div><div><small>R:R</small><strong>{recommendation.rr.toFixed(2)}:1</strong></div><div><small>Leverage sugerido</small><strong>{recommendation.leverage.toFixed(1)}x</strong></div><div><small>Riesgo máximo</small><strong>{recommendation.riskAmount.toFixed(2)} USD</strong></div><div><small>Notional sugerido</small><strong>{recommendation.notional.toFixed(2)} USD</strong></div><div><small>Margen teórico</small><strong>{recommendation.margin.toFixed(2)} USD</strong></div><div><small>TP esperado</small><strong className="value-positive">+{recommendation.expectedProfit.toFixed(2)} USD</strong></div></div></article>; })}</div></section>;
  const labStudyPanel = showMaeMfeStudy ? <section className="mae-mfe-study-block" aria-label="Estudio MAE y MFE"><header className="chart-study-block-header"><strong>ESTUDIO MAE · MFE</strong><span>Asistente, gráficas y comparación</span></header>{labAssistPanel}</section> : null;
  const positionsTable = <section className="positions-panel" aria-label="Posiciones abiertas">
    <div className="positions-panel-head"><div><span className="positions-kicker">TRADING</span><h2>Paper operations</h2></div><div className="paper-actions"><span className="paper-risk-indicator">Riesgo {paperRiskPercent.toFixed(2)}%</span><button type="button" className="paper-settings-button" onClick={() => setShowPaperSettings(true)} aria-label="Ajustar Paper">⚙</button><span className="paper-badge">PAPER</span></div></div>{paperSyncError && <p className="paper-sync-error" role="status">{paperSyncError}</p>}<div className="paper-tabs" role="tablist" aria-label="Operaciones"><button role="tab" aria-selected={paperTab === 'open'} className={paperTab === 'open' ? 'paper-tab-active' : ''} onClick={() => setPaperTab('open')}>Abiertas <b>{paperPositions.filter(position => !position.closed).length + displayedBinancePositions.length}</b></button><button role="tab" aria-selected={paperTab === 'closed'} className={paperTab === 'closed' ? 'paper-tab-active' : ''} onClick={() => setPaperTab('closed')}>Cerradas <b>{paperPositions.filter(position => position.closed).length}</b></button></div>
    <div className="paper-balance-grid"><div><small>Balance paper</small><strong>{paperEquity.toFixed(2)} USD</strong></div><div><small>Leverage máximo · {symbol}</small><strong>{brokerMaxLeverage.toFixed(0)}x</strong></div><div><small>Leverage paper efectivo</small><strong>{paperLeverage.toFixed(1)}x</strong></div><div><small>Costos comisión + slippage</small><strong>{paperCosts.toFixed(2)} USD</strong></div><div><small>PNL realizado</small><strong>{realizedPnl.toFixed(2)} USD</strong></div><div><small>PNL abierto</small><strong>{unrealizedPnl.toFixed(2)} USD</strong></div></div>
    {displayedPaperPositions.length === 0 && displayedBinancePositions.length === 0 ? <p className="positions-empty">{paperTab === 'open' ? 'No hay operaciones abiertas.' : 'No hay operaciones cerradas.'}</p> : <div className="positions-table-scroll"><table className="positions-table"><thead><tr><th>Instrumento</th><th>Cuenta</th><th>Lado</th><th>Size</th><th>Entrada</th><th>Actual</th><th>SL %</th><th>TP %</th><th>Leverage</th><th>Margen</th><th>Notional</th><th>Fee</th><th>R:R</th><th>PNL</th><th>ROE</th><th>Acción</th></tr></thead><tbody>{displayedBinancePositions.map((position, index) => {
      const signedQuantity = Number(position.quantity ?? 0);
      const quantity = Math.abs(signedQuantity);
      const entry = Number(position.entry_price ?? 0);
      const mark = Number(position.mark_price ?? 0);
      const pnl = Number(position.unrealized_pnl ?? 0);
      const notional = Math.abs(Number(position.notional ?? 0)) || quantity * mark || quantity * entry;
      const side = signedQuantity >= 0 ? 'LONG' : 'SHORT';
      const intent = binanceExecutionIntents.find(item => item.symbol === position.symbol && ['ENTRY_SUBMITTED', 'ENTRY_FILLED', 'PROTECTED'].includes(item.status ?? ''));
      const stop = Number(intent?.stop_loss ?? 0);
      const target = Number(intent?.take_profit ?? 0);
      const stopPercent = entry > 0 && stop > 0 ? Math.abs(stop - entry) / entry * 100 : null;
      const targetPercent = entry > 0 && target > 0 ? Math.abs(target - entry) / entry * 100 : null;
      const leverage = Number(position.leverage ?? 0) || (position.symbol === symbol ? (binanceSymbolConfig?.leverage ?? BINANCE_MIN_OPERATION_LEVERAGE) : BINANCE_MIN_OPERATION_LEVERAGE);
      const exchangeMargin = Number(position.isolated_margin ?? 0);
      const margin = exchangeMargin > 0 ? exchangeMargin : leverage > 0 ? notional / leverage : 0;
      const fees = notional > 0 ? tradingCosts('binance', notional).total : 0;
      const rr = stopPercent && targetPercent ? targetPercent / stopPercent : null;
      const roe = margin > 0 ? pnl / margin * 100 : 0;
      return <tr key={`binance-${position.symbol}-${index}`}><td><button type="button" className="paper-symbol-link" onClick={() => { if (position.symbol) { setSymbol(position.symbol); localStorage.setItem('helloworld-selected-symbol', position.symbol); } }}>{position.symbol ?? '—'}</button></td><td><span className="operation-source source-binance">BINANCE</span></td><td className={side === 'LONG' ? 'value-positive' : 'value-negative'}>{side}</td><td>{position.size ?? position.quantity ?? '—'}</td><td>{entry > 0 ? formatPaperPrice(entry) : '—'}</td><td>{mark > 0 ? formatPaperPrice(mark) : '—'}</td><td>{stopPercent == null ? '—' : `-${stopPercent.toFixed(4)}%`}</td><td>{targetPercent == null ? '—' : `+${targetPercent.toFixed(4)}%`}</td><td>{leverage}x</td><td>{margin > 0 ? `${margin.toFixed(2)} USDT` : '—'}</td><td>{notional > 0 ? `${notional.toFixed(2)} USDT` : '—'}</td><td>{fees > 0 ? `${fees.toFixed(4)} USDT est.` : '—'}</td><td>{rr == null ? '—' : `${rr.toFixed(2)}:1`}</td><td className={pnl >= 0 ? 'value-positive' : 'value-negative'}>{pnl >= 0 ? '+' : ''}{pnl.toFixed(8)} USDT</td><td className={roe >= 0 ? 'value-positive' : 'value-negative'}>{roe >= 0 ? '+' : ''}{roe.toFixed(4)}%</td><td><button type="button" className="paper-edit-button" disabled={binanceCloseBusy !== null} onClick={() => void closeBinancePosition(position)}>{binanceCloseBusy === position.symbol ? 'Cerrando…' : 'Cerrar Binance'}</button></td></tr>;
    })}{displayedPaperPositions.map((position, index) => {
      if (position.real && position.closed) {
        const historyStop = Number(position.stop?.price ?? 0);
        const historyTarget = Number(position.target?.price ?? 0);
        const historyRr = historyStop > 0 && historyTarget > 0 ? Math.abs(historyTarget - historyStop) / Math.abs(historyStop) : null;
        return <tr key={`${position.id ?? position.start.time}-${index}`}><td>{position.symbol ?? '—'}</td><td><span className="operation-source source-binance">BINANCE</span></td><td><span className={`position-side ${position.type}`}>{position.type.toUpperCase()}</span></td><td>{position.quantity ?? '—'}</td><td>—</td><td>—</td><td>{historyStop > 0 ? 'Configurado' : '—'}</td><td>{historyTarget > 0 ? 'Programático' : '—'}</td><td>—</td><td>—</td><td>—</td><td>—</td><td>{historyRr == null ? '—' : `${historyRr.toFixed(2)}:1`}</td><td>—</td><td>—</td><td><span className="operation-readonly">Historial Binance</span></td></tr>;
      }
      const direction = position.type === 'long' ? 1 : -1;
      const stopDistance = Math.abs(position.start.price - (position.stop?.price ?? position.start.price));
      const stopPercent = position.start.price > 0 ? stopDistance / position.start.price : 0;
      const calculatedNotional = stopPercent > 0 ? paperRiskAmount / stopPercent : 0;
      const notional = Number.isFinite(position.notional) && (position.notional ?? 0) > 0
        ? position.notional as number
        : Math.min(calculatedNotional, paperInitialBalance * paperLeverage);
      const margin = position.margin != null && position.margin > 0 ? position.margin : (paperLeverage > 0 ? notional / paperLeverage : 0);
      // Each operation keeps its own margin/notional. Do not display the
      // currently selected symbol's leverage for historical positions.
      const leverage = margin > 0 ? notional / margin : paperLeverage;
      const priceChange = ((position.end.price - position.start.price) / position.start.price) * direction;
      const pnl = paperPnl(position);
      const costs = position.real ? { total: 0 } : tradingCosts(broker, notional);
      const roe = (pnl / margin) * 100;
      const targetPrice = position.target?.price ?? position.end.price;
      const stopPercentDisplay = ((position.stop ? position.stop.price : position.start.price) - position.start.price) / position.start.price * direction * 100;
      const targetPercentDisplay = (targetPrice - position.start.price) / position.start.price * direction * 100;
      const riskDistance = Math.abs(position.start.price - (position.stop?.price ?? position.start.price));
      const rewardDistance = Math.abs(targetPrice - position.start.price);
      const rr = riskDistance > 0 ? rewardDistance / riskDistance : 0;
      const drawingIndex = drawings.findIndex(drawing => drawing.id === position.id);
      const positionSymbol = position.symbol ?? symbol;
      return <tr key={`${position.id ?? position.start.time}-${index}`}><td><button type="button" className="paper-symbol-link" onClick={() => { setSymbol(positionSymbol); localStorage.setItem('helloworld-selected-symbol', positionSymbol); }}>{positionSymbol}</button></td><td><span className={`operation-source ${position.real ? 'source-binance' : 'source-paper'}`}>{position.real ? 'BINANCE · PAPER' : 'PAPER'}</span></td><td><span className={`position-side ${position.type}`}>{position.type.toUpperCase()}</span></td><td>{formatPaperPrice(position.start.price)}</td><td>{formatPaperPrice(position.end.price)}</td><td className="value-negative">{stopPercentDisplay.toFixed(4)}%</td><td className="value-positive">+{targetPercentDisplay.toFixed(4)}%</td><td>{leverage.toFixed(1)}x</td><td>{margin.toFixed(2)} USDT</td><td>{notional.toFixed(2)} USDT</td><td>{position.real ? '—' : `${costs.total.toFixed(2)} USDT`}</td><td>{rr.toFixed(2)}:1</td><td className={pnl >= 0 ? 'value-positive' : 'value-negative'}>{pnl >= 0 ? '+' : ''}{pnl.toFixed(8)} USDT</td><td className={roe >= 0 ? 'value-positive' : 'value-negative'}>{roe >= 0 ? '+' : ''}{roe.toFixed(8)}%</td><td>{position.real ? <span className="operation-readonly">Espejo Binance</span> : <button className="paper-edit-button" type="button" disabled={drawingIndex < 0} onClick={() => void (position.closed ? deletePaperPosition(position) : closePaperPosition(position))}>{position.closed ? 'Borrar' : 'Cerrar posición'}</button>}</td></tr>;
    })}</tbody></table></div>}{showPaperSettings && <div className="paper-settings-backdrop" role="presentation" onClick={() => setShowPaperSettings(false)}><section className="paper-settings-modal" role="dialog" aria-modal="true" aria-label="Ajustes Paper" onClick={event => event.stopPropagation()}><div className="paper-settings-head"><h2>Ajustes Paper</h2><button type="button" onClick={() => setShowPaperSettings(false)} aria-label="Cerrar">×</button></div><label>Depósito<input type="number" min="1" step="0.01" placeholder="Agregar USD" value={depositAmount} onChange={event => setDepositAmount(event.target.value)} /><button type="button" className="paper-deposit-button" onClick={() => { const amount = Number(depositAmount); if (!Number.isFinite(amount) || amount <= 0) return; const next = paperInitialBalance + amount; setPaperInitialBalance(next); localStorage.setItem('helloworld-paper-balance', String(next)); window.dispatchEvent(new Event('helloworld-paper-assist-updated')); setDepositAmount(''); }}>Depositar</button></label><label>Riesgo por operación (%)<input type="number" min="0.05" max="10" step="0.05" value={paperRiskPercent} onChange={event => { const value = Math.max(.05, Math.min(10, Number(event.target.value) || .05)); setPaperRiskPercent(value); const current = JSON.parse(localStorage.getItem('helloworld-paper-assist') ?? '{}'); localStorage.setItem('helloworld-paper-assist', JSON.stringify({ ...current, balance: paperInitialBalance, riskPercent: value })); }} /></label></section></div>}
  </section>;

  const renderDrawing = (drawing: Drawing, index: number | string, canvas: ChartCanvas = 'entry') => {
    void viewportRevision;
    // Production charts show only the live Binance adapter; persisted Paper
    // rows from older sessions must not create duplicate visual operations.
    if (productionOnly && drawing.paper && !drawing.real) return null;
    const { chart, candles } = chartContext(canvas);
    if (!chart || !candles) return null;
    // Context Tracker mirrors snap each 1m operation point to its containing
    // context candle so markers stay anchored to the 5m X-axis.
    const projectionInterval = drawing.contextMirror ? drawing.contextSourceIntervalSeconds : undefined;
    const start = screenPoint(drawing.start, canvas, projectionInterval);
    const end = screenPoint(drawing.end, canvas, projectionInterval);
    if (!start || !end) return null;
    const handles = drawing.contextMirror ? [] : drawingHandles(drawing, typeof index === 'number' ? index : -1, canvas);
    let handleNodes = drawing.contextMirror ? [] : handles.filter(handle => !drawing.paper || (!drawing.engineOwned && (handle.endpoint === 'target' || (handle.endpoint === 'stop' && !drawing.real)))).map((handle, handleIndex) => <circle key={handleIndex} cx={handle.x} cy={handle.y} r="7" className={`drawing-handle ${handle.role === 'stop' ? 'handle-stop' : handle.role === 'target' ? 'handle-target' : drawing.type === 'ruler' ? 'handle-ruler' : ''}`} />);
    if (drawing.backtest && !showTrackerExtremePoints) handleNodes = [];
    const pricePercent = ((drawing.end.price - drawing.start.price) / drawing.start.price) * 100;
    const selectedClass = typeof index === 'number' && (selectedDrawing === index || selectedDrawings.includes(index)) ? 'drawing-selected' : undefined;
    if (drawing.type === 'line') return <g key={index} className={selectedClass}><line x1={start.x} y1={start.y} x2={end.x} y2={end.y} className="drawing-line" /><text x={(start.x + end.x) / 2} y={(start.y + end.y) / 2 - 8} className="drawing-label">{pricePercent >= 0 ? '+' : ''}{pricePercent.toFixed(2)}%</text>{handleNodes}</g>;
    if (drawing.type === 'ruler') {
      const minutes = Math.round(Math.abs(Number(drawing.end.time) - Number(drawing.start.time)) / 60);
      const priceDelta = Math.abs(drawing.end.price - drawing.start.price);
      const movePercent = drawing.start.price > 0 ? Math.abs((drawing.end.price - drawing.start.price) / drawing.start.price * 100) : 0;
      const measuredSide = drawing.end.price >= drawing.start.price ? 'LONG' : 'SHORT';
      const preview = binancePreview.find(item => item.side === measuredSide);
      const mfeUsd = preview ? preview.notional * movePercent / 100 : 0;
      const stopPrice = drawing.start.price - (drawing.end.price - drawing.start.price) / 4;
      const stopPoint = screenPoint({ time: drawing.end.time, price: stopPrice }, canvas);
      const stopPercent = drawing.start.price > 0 ? Math.abs(stopPrice - drawing.start.price) / drawing.start.price * 100 : 0;
      const slUsd = preview ? preview.notional * stopPercent / 100 : 0;
      const left = Math.min(start.x, end.x);
      const top = Math.min(start.y, end.y);
      const width = Math.max(1, Math.abs(end.x - start.x));
      return <g key={index} className={selectedClass}><rect x={left} y={top} width={width} height={Math.max(1, Math.abs(end.y - start.y))} className="measurement-box" />{stopPoint && <><rect x={left} y={Math.min(start.y, stopPoint.y)} width={width} height={Math.max(1, Math.abs(start.y - stopPoint.y))} className="measurement-risk-zone" /><line x1={left} y1={stopPoint.y} x2={left + width} y2={stopPoint.y} className="measurement-stop-line" /><text x={left + 8} y={stopPoint.y + (stopPoint.y >= start.y ? 16 : -7)} className="measurement-stop-label">SL -{stopPercent.toFixed(2)}% · -{slUsd.toFixed(4)} USDT</text></>}{<text x={left + 8} y={top + 18} className="measurement-label">{minutes} min · {priceDelta.toFixed(2)} · {pricePercent >= 0 ? '+' : ''}{pricePercent.toFixed(2)}% · MFE +{mfeUsd.toFixed(4)} USDT</text>}{handleNodes}</g>;
    }
    const left = Math.min(start.x, end.x);
    const width = Math.max(1, Math.abs(end.x - start.x));
    const profitTop = drawing.type === 'long' ? Math.min(start.y, end.y) : start.y;
    const riskTop = drawing.type === 'long' ? start.y : Math.min(start.y, end.y);
    const profitHeight = Math.abs(start.y - end.y);
    const riskHeight = Math.abs(start.y - end.y);
    const stopPrice = drawing.stop?.price ?? drawing.start.price - (drawing.end.price - drawing.start.price) / 4;
    const stop = screenPoint(drawing.stop ?? { time: drawing.end.time, price: stopPrice }, canvas, projectionInterval);
    if (!stop) return null;
    const targetPrice = drawing.target?.price ?? drawing.end.price;
    const targetPoint = drawing.target ? screenPoint(drawing.target, canvas, projectionInterval) : end;
    if (!targetPoint) return null;
    const limitedStopPoint = drawing.limitedStop ? screenPoint(drawing.limitedStop, canvas, projectionInterval) : null;
    const stopLabelY = drawing.type === 'short' ? Math.max(14, stop.y - 10) : stop.y + 18;
    const currentPnlLabelY = Math.max(14, end.y - 8);
    const winExitPoint = drawing.backtest && drawing.closed && drawing.status === 'CLOSED - WIN' ? end : targetPoint;
    const failedExitPoint = drawing.backtest && drawing.closed && drawing.status === 'CLOSED - FAILED' ? end : stop;
    const targetPercent = ((targetPrice - drawing.start.price) / drawing.start.price) * 100 * (drawing.type === 'long' ? 1 : -1);
    const riskPercent = ((stopPrice - drawing.start.price) / drawing.start.price) * 100 * (drawing.type === 'long' ? 1 : -1);
    const riskDistance = Math.abs(drawing.start.price - stopPrice);
    const rewardDistance = Math.abs((drawing.target?.price ?? drawing.end.price) - drawing.start.price);
    const stopPercentAbs = drawing.start.price > 0 ? riskDistance / drawing.start.price : 0;
    const fallbackNotional = stopPercentAbs > 0 ? paperRiskAmount / stopPercentAbs : 0;
    const paperNotional = drawing.notional && drawing.notional > 0
      ? drawing.notional
      : Math.min(fallbackNotional, paperInitialBalance * paperLeverage);
    const feeAmount = drawing.trackerLive ? tradingCosts('binance', paperNotional).total : drawing.paper && !drawing.real ? tradingCosts(broker, paperNotional).total : 0;
    // Keep the market result and execution cost visible as separate values.
    // The risk engine sizes Binance from MAE only; fees are intentionally not
    // hidden inside the SL/TP amount or used to reduce the notional.
    const slAmount = Math.abs(riskPercent / 100 * paperNotional);
    const tpAmount = Math.abs(targetPercent / 100 * paperNotional);
    const feeLabel = drawing.paper || drawing.trackerLive ? ` · -${feeAmount.toFixed(4)} Fee` : '';
    const livePnl = drawing.real && Number.isFinite(drawing.pnl)
      ? drawing.pnl as number
      : drawing.closed && Number.isFinite(drawing.pnl)
        ? drawing.pnl as number
      : ((drawing.end.price - drawing.start.price) / drawing.start.price) * (drawing.type === 'long' ? 1 : -1) * paperNotional - feeAmount;
    const rr = riskDistance > 0 ? rewardDistance / riskDistance : 0;
    const targetLabel = `${targetPercent >= 0 ? '+' : ''}${targetPercent.toFixed(8)}%`;
    const riskLabel = `${riskPercent >= 0 ? '+' : ''}${riskPercent.toFixed(8)}%`;
    const targetTop = Math.min(start.y, winExitPoint.y);
    const targetHeight = Math.abs(start.y - winExitPoint.y);
    const stopTop = Math.min(start.y, failedExitPoint.y);
    const stopHeight = Math.abs(start.y - failedExitPoint.y);
    const closedLoss = drawing.closed && drawing.status === 'CLOSED - FAILED' && (drawing.paper || drawing.backtest);
    const lossTop = Math.min(start.y, end.y);
    const lossHeight = Math.abs(start.y - end.y);
    const maxDrawdownOutlineTop = Math.min(start.y, end.y) - 3;
    const maxDrawdownOutlineHeight = Math.max(5, Math.abs(start.y - end.y) + 6);
    const paperClass = drawing.calibrationStudy ? 'forward-calibration-position' : drawing.forwardStudy ? 'forward-study-position' : drawing.paper ? `paper-position ${drawing.real ? 'real-position' : ''} ${drawing.engineOwned ? 'engine-owned-paper' : ''} ${drawing.type === 'long' ? 'paper-long' : 'paper-short'}` : drawing.trackerLive ? 'tracker-live-position' : '';
    const paperStatusLabel = drawing.closed ? (drawing.status === 'CLOSED - WIN' ? '✓ Win' : '✕ Failed') : 'Open';
    const paperStatusClass = drawing.closed ? (drawing.status === 'CLOSED - WIN' ? 'paper-operation-win' : 'paper-operation-failed') : 'paper-operation-open';
    const resultLabelClass = drawing.limited ? 'tracker-result-limited' : drawing.status === 'CLOSED - WIN' ? 'tracker-result-win' : drawing.status === 'CLOSED - FAILED' ? 'tracker-result-failed' : '';
    const operationId = String(drawing.id ?? index);
    const trackerLeverage = Math.max(1, drawing.leverage ?? paperLeverage);
    const formatSignedPercent = (value: number) => `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
    const formatLeveragedPercent = (normalPercent: number) => `${formatSignedPercent(normalPercent)} → ${trackerLeverage.toFixed(1)}x → ${formatSignedPercent(normalPercent * trackerLeverage)} ROE`;
    const formatRoePercent = (roePercent: number) => formatLeveragedPercent(roePercent / trackerLeverage);
    const formatLeveragedUsd = (leveragedUsd: number) => `${leveragedUsd / trackerLeverage >= 0 ? '+' : ''}${(leveragedUsd / trackerLeverage).toFixed(4)} → ${trackerLeverage.toFixed(1)}x → ${leveragedUsd >= 0 ? '+' : ''}${leveragedUsd.toFixed(4)} USDT`;
    const trackerExtremeMarkers = showTrackerExtremePoints && drawing.backtest && canvas === 'entry'
      ? ([
        ['MAXROE', drawing.maxRoe, 'tracker-extreme-max'],
        ['REALMAXROE', drawing.realMaxRoe, 'tracker-extreme-real-max'],
        ['MINROE', drawing.minRoe, 'tracker-extreme-min'],
        ['REALMINROE', drawing.realMinRoe, 'tracker-extreme-real-min'],
      ] as const).flatMap(([label, point, markerClass]) => {
        if (!point) return [];
        // Candle timestamps represent candle opens. Since entries are placed
        // at the prior candle close, only draw excursion points from the
        // first candle at/after that close and through the exit boundary.
        if (Number(point.time) < Number(drawing.start.time) || Number(point.time) > Number(drawing.end.time)) return [];
        // Extreme points must belong to an actual candle in this chart. The
        // generic screenPoint helper intentionally snaps paper trades between
        // intervals to the nearest candle; that makes backtest extrema look
        // like they float when a cached timestamp is missing from the chart.
        const bar = candleBarsRef.current.find(candidate => Number(candidate.time) === Number(point.time));
        if (!bar) return [];
        const price = label === 'MAXROE'
          ? (drawing.type === 'long' ? bar.high : bar.low)
          : label === 'MINROE'
            ? (drawing.type === 'long' ? bar.low : bar.high)
            : bar.close;
        const screen = screenPoint({ time: bar.time, price }, canvas);
        if (!screen) return [];
        const operationId = String(drawing.id ?? index);
        return [<circle key={`${operationId}-${label}`} cx={screen.x} cy={screen.y} r="6" className={`tracker-extreme-point ${markerClass}`} pointerEvents="all" onPointerEnter={() => setTrackerOperationHover({ id: operationId, x: screen.x, y: screen.y, label, roePercent: point.roePercent, pnlUsd: point.pnlUsd, time: point.time })} onPointerLeave={() => setTrackerOperationHover(null)}><title>{label} · {formatRoePercent(point.roePercent)} · PNL {point.pnlUsd >= 0 ? '+' : ''}{point.pnlUsd.toFixed(4)} USDT</title></circle>];
      })
      : [];
    const resultRoe = drawing.resultRoePercent ?? 0;
    const resultPnl = drawing.pnl ?? 0;
    const resultLabel = drawing.closed
      ? `${drawing.status === 'CLOSED - WIN' ? 'WIN' : 'FAIL'}${drawing.limited ? ` · LIMITED TO ${formatRoePercent(-Math.abs(drawing.limitedStopRoePercent ?? 0))}` : ''}`
      : 'OPEN';
    const trackerMetricRows: Array<[string, TrackerExtremePoint]> = drawing.maxRoe ? ([
      ['maxroe', drawing.maxRoe],
      ['realmaxroe', drawing.realMaxRoe ?? drawing.maxRoe],
      ['minroe', drawing.minRoe ?? drawing.maxRoe],
      ['realminroe', drawing.realMinRoe ?? drawing.maxRoe],
    ] as Array<[string, TrackerExtremePoint]>) : [];
    const hoveredMetricPoint = trackerOperationHover?.id === operationId
      ? trackerMetricRows.find(([label]) => label === trackerOperationHover.label.toLowerCase())?.[1]
      : undefined;
    const hoveredRoe = hoveredMetricPoint?.roePercent ?? resultRoe;
    const hoveredPnl = hoveredMetricPoint?.pnlUsd ?? resultPnl;
    const hoveredTime = hoveredMetricPoint?.time ?? Number(drawing.end.time);
    const tooltipWidth = 340;
    const tooltipX = (width: number) => Math.max(6, Math.min(stageSize.width - width - 6, (trackerOperationHover?.x ?? 0) + 10));
    const hoveredTooltipTop = Math.max(6, trackerOperationHover ? trackerOperationHover.y - 72 : 6);
    const summaryTooltipTop = Math.max(6, trackerOperationHover ? trackerOperationHover.y - 194 : 6);
    const resultTooltipTop = Math.max(6, trackerOperationHover ? trackerOperationHover.y - 300 : 6);
    const trackerHoverResultClass = drawing.status === 'CLOSED - WIN' ? 'tracker-hover-win' : drawing.status === 'CLOSED - FAILED' ? 'tracker-hover-fail' : 'tracker-hover-open';
    const trackerTooltip = trackerOperationHover?.id === operationId && hoveredMetricPoint ? <g className={`tracker-operation-tooltip ${trackerHoverResultClass}`} pointerEvents="none"><rect x={tooltipX(tooltipWidth)} y={hoveredTooltipTop} width={tooltipWidth} height="84" rx="5" /><text x={tooltipX(tooltipWidth) + 10} y={hoveredTooltipTop + 18}>{trackerOperationHover.label} · {formatRoePercent(hoveredRoe)}</text><text x={tooltipX(tooltipWidth) + 10} y={hoveredTooltipTop + 35}>PNL {formatLeveragedUsd(hoveredPnl)}</text><text x={tooltipX(tooltipWidth) + 10} y={hoveredTooltipTop + 52}>{chartTimeLabel(hoveredTime as Time, timezone, true)}</text><text className="tracker-operation-key-metric" x={tooltipX(tooltipWidth) + 10} y={hoveredTooltipTop + 71}>BALANCE  {drawing.balanceAfter?.toFixed(4) ?? '—'} USDT</text></g> : null;
    const trackerSummaryTooltip = trackerOperationHover?.id === operationId && trackerOperationHover.label === 'OPERACIÓN' && trackerMetricRows.length ? <g className={`tracker-operation-summary-tooltip ${trackerHoverResultClass}`} pointerEvents="none"><rect x={tooltipX(tooltipWidth)} y={summaryTooltipTop} width={tooltipWidth} height="184" rx="5" /><text x={tooltipX(tooltipWidth) + 10} y={summaryTooltipTop + 18}>{drawing.calibrationStudy ? 'CALIBRACIÓN · BASE 100 USDT' : drawing.forwardStudy ? 'FORWARD · BASE 100 USDT' : drawing.manualTracker ? 'MANUAL' : 'TRACKER'} · {drawing.type.toUpperCase()} · {resultLabel}</text>{trackerMetricRows.map(([label, point], row) => <g key={label}><text x={tooltipX(tooltipWidth) + 10} y={summaryTooltipTop + 39 + row * 30}>{label.toUpperCase()} · {formatRoePercent(point.roePercent)}</text><text x={tooltipX(tooltipWidth) + 10} y={summaryTooltipTop + 54 + row * 30}>PNL · {formatLeveragedUsd(point.pnlUsd)}</text></g>)}<text className="tracker-operation-key-metric" x={tooltipX(tooltipWidth) + 10} y={summaryTooltipTop + 174}>BALANCE  {drawing.balanceAfter?.toFixed(4) ?? '—'} USDT</text></g> : null;
    const trackerMargin = drawing.margin ?? (drawing.notional != null ? drawing.notional / trackerLeverage : null);
    const trackerResultTheme = drawing.status === 'CLOSED - WIN' ? 'tracker-summary-win' : drawing.status === 'CLOSED - FAILED' ? 'tracker-summary-failed' : 'tracker-summary-open';
    const trackerOperationFee = drawing.fees ?? tradingCosts('binance', drawing.notional ?? 0).total;
    const trackerOperationBalance = drawing.balanceAfter;
    const trackerResultSummaryTooltip = trackerOperationHover?.id === operationId && trackerOperationHover.label === resultLabel && trackerMetricRows.length ? <g className={`tracker-operation-result-tooltip ${trackerResultTheme} ${trackerHoverResultClass}`} pointerEvents="none">
      <rect x={tooltipX(tooltipWidth)} y={resultTooltipTop} width={tooltipWidth} height="290" rx="6" />
      <text className="tracker-result-emphasis" x={tooltipX(tooltipWidth) + 10} y={resultTooltipTop + 18}>RESULT · {formatRoePercent(resultRoe)}</text>
      <text className="tracker-result-emphasis" x={tooltipX(tooltipWidth) + 10} y={resultTooltipTop + 34}>PNL · {formatLeveragedUsd(resultPnl)}</text>
      <text x={tooltipX(tooltipWidth) + 10} y={resultTooltipTop + 52}>{drawing.calibrationStudy ? 'CALIBRACIÓN · BASE 100 USDT' : drawing.forwardStudy ? 'FORWARD · BASE 100 USDT' : drawing.manualTracker ? 'MANUAL' : 'TRACKER'} · {drawing.type.toUpperCase()} · {resultLabel}</text>
      <text x={tooltipX(tooltipWidth) + 10} y={resultTooltipTop + 68}>LEVERAGE  {trackerLeverage.toFixed(1)}x</text>
      {trackerMargin != null && <text className="tracker-operation-key-metric" x={tooltipX(tooltipWidth) + 10} y={resultTooltipTop + 84}>MARGIN  {trackerMargin.toFixed(4)} USDT</text>}
      {drawing.notional != null && <text className="tracker-operation-key-metric" x={tooltipX(tooltipWidth) + 10} y={resultTooltipTop + 100}>NOTIONAL  {drawing.notional.toFixed(4)} USDT</text>}
      {trackerMetricRows.map(([label, point], row) => <g key={label}><text x={tooltipX(tooltipWidth) + 10} y={resultTooltipTop + 120 + row * 32}>{label.toUpperCase()} · {formatRoePercent(point.roePercent)}</text><text x={tooltipX(tooltipWidth) + 10} y={resultTooltipTop + 134 + row * 32}>PNL · {formatLeveragedUsd(point.pnlUsd)}</text></g>)}
      <text x={tooltipX(tooltipWidth) + 10} y={resultTooltipTop + 260}>FEE  -{trackerOperationFee.toFixed(4)} USDT</text>
      {trackerOperationBalance != null && <text className="tracker-operation-key-metric" x={tooltipX(tooltipWidth) + 10} y={resultTooltipTop + 277}>BALANCE EN ESE MOMENTO  {trackerOperationBalance.toFixed(4)} USDT</text>}
    </g> : null;
    if (drawing.backtest && canvas === 'entry' && drawing.maxRoe) {
      const resultHit = <rect key={`${operationId}-result-hover`} x={left} y={targetTop} width={Math.max(width, 120)} height="28" fill="transparent" pointerEvents="all" onPointerEnter={() => setTrackerOperationHover({ id: operationId, x: left + 8, y: targetTop + 18, label: resultLabel, roePercent: resultRoe, pnlUsd: resultPnl, time: Number(drawing.end.time) })} onPointerLeave={() => setTrackerOperationHover(null)} />;
      const operationHoverHit = <rect key={`${operationId}-operation-hover`} x={left} y={Math.min(targetTop, stopTop)} width={Math.max(width, 120)} height={Math.max(32, Math.abs(stopTop - targetTop) + Math.max(targetHeight, stopHeight))} fill="transparent" pointerEvents="all" onPointerEnter={() => setTrackerOperationHover({ id: operationId, x: left + 8, y: Math.min(targetTop, stopTop) + 12, label: 'OPERACIÓN', roePercent: resultRoe, pnlUsd: resultPnl, time: Number(drawing.end.time) })} onPointerLeave={() => setTrackerOperationHover(null)} />;
      handleNodes = [...handleNodes, ...trackerExtremeMarkers, operationHoverHit, resultHit, ...(trackerTooltip ? [trackerTooltip] : []), ...(trackerSummaryTooltip ? [trackerSummaryTooltip] : []), ...(trackerResultSummaryTooltip ? [trackerResultSummaryTooltip] : [])];
    }
    return <g key={index} className={`${selectedClass ?? ''} ${paperClass} ${drawing.manualTracker ? 'manual-tracker-position' : ''} ${drawing.limited ? 'tracker-limited-operation' : ''} ${drawing.maxDrawdown ? 'tracker-max-drawdown-operation' : ''}`}>{drawing.maxDrawdown && <title>Max Drawdown · operación {drawing.type.toUpperCase()} · PNL {drawing.pnl != null ? drawing.pnl.toFixed(4) : '—'} USDT</title>}{drawing.paper && canvas === 'context' && <><line x1={start.x} y1={0} x2={start.x} y2={overviewSize.height} className="paper-opening-index" /><text x={start.x + 6} y={18} className="paper-opening-label">Apertura · {chartTimeLabel(drawing.start.time, timezone, false)}</text></>}{closedLoss ? <rect x={left} y={lossTop} width={width} height={Math.max(1, lossHeight)} className="position-loss-closed" /> : <><rect x={left} y={targetTop} width={width} height={targetHeight} className={targetPercent >= 0 ? 'position-profit' : 'position-risk'} /><rect x={left} y={stopTop} width={width} height={stopHeight} className={riskPercent <= 0 ? 'position-risk' : 'position-profit'} /></>}{drawing.maxDrawdown && drawing.backtest && <rect x={left - 3} y={maxDrawdownOutlineTop} width={width + 6} height={maxDrawdownOutlineHeight} className="tracker-max-drawdown-outline" pointerEvents="none"><title>Operación perteneciente al tramo de Max Drawdown · {drawing.pnl?.toFixed(4) ?? '—'} USDT</title></rect>}<line x1={left} y1={start.y} x2={left + width} y2={start.y} className="position-entry" /><line x1={left} y1={end.y} x2={left + width} y2={end.y} className="paper-current-price" />{limitedStopPoint && (drawing.backtest || drawing.trackerLive) && <line x1={left} y1={limitedStopPoint.y} x2={left + width} y2={limitedStopPoint.y} className="tracker-limited-stop-line" />}{drawing.trackerLive && <><line x1={start.x} y1={targetPoint.y} x2={end.x} y2={targetPoint.y} className="tracker-live-target-line" /><line x1={start.x} y1={stop.y} x2={end.x} y2={stop.y} className="tracker-live-stop-line" /></>}{drawing.paper && <><text x={left + 8} y={Math.max(14, start.y - 8)} className={`paper-operation-label ${paperStatusClass}`}>{drawing.real ? 'BINANCE · REAL' : `Paper Operation · ${paperStatusLabel}`}</text><text x={left + 8} y={targetPoint.y - 10} className="paper-target-label">TP {targetLabel} · +{tpAmount.toFixed(2)} USDT{feeLabel}</text><text x={left + 8} y={stop.y + 18} className="paper-stop-label">SL {riskLabel} · -{slAmount.toFixed(2)} USDT{feeLabel}</text><text x={left + width + 8} y={end.y - 8} className={`paper-current-label ${livePnl >= 0 ? 'paper-current-profit' : 'paper-current-loss'}`}>PNL {livePnl >= 0 ? '+' : ''}{livePnl.toFixed(2)} USDT</text></>}{drawing.trackerLive && <><text x={left + 8} y={Math.max(14, start.y - 8)} className="position-label tracker-live-label">{drawing.manualTracker ? 'MANUAL EN VIVO' : 'TRACKER EN VIVO'} · {drawing.type.toUpperCase()}</text><text x={left + 8} y={targetPoint.y - 10} className="paper-target-label">{drawing.manualTracker ? 'TP MANUAL' : 'TP FIJADO'} {targetLabel} · +{tpAmount.toFixed(2)} USDT{feeLabel}</text><text x={left + 8} y={stopLabelY} className="paper-stop-label">SL {riskLabel} · -{slAmount.toFixed(2)} USDT{feeLabel}</text><text x={left + width + 8} y={currentPnlLabelY} className={`paper-current-label tracker-live-pnl-label ${livePnl >= 0 ? 'paper-current-profit' : 'paper-current-loss'}`}>PNL {livePnl >= 0 ? '+' : ''}{livePnl.toFixed(4)} USDT</text>{drawing.averageCandleVolatilityPercent != null && <text x={left + 8} y={Math.min(stageSize.height - 8, Math.max(start.y, targetPoint.y, stop.y) + 18)} className="tracker-live-volatility-label"><title>Promedio del rango high-low de las velas cerradas de 1 minuto desde después de la vela de entrada</title>VOL. MEDIA 1M {drawing.averageCandleVolatilityPercent.toFixed(3)}% · {drawing.averageCandleVolatilityCount ?? 0} VELAS</text>}</>}{!drawing.paper && drawing.backtest && trackerOperationHover?.id === operationId && <><text x={left + 8} y={targetTop + 18} className={`position-label tracker-hover-inline-label ${resultLabelClass}`}>{drawing.status === 'CLOSED - WIN' ? 'WIN' : 'FAIL'} · PNL {drawing.pnl != null ? `${drawing.pnl >= 0 ? '+' : ''}${drawing.pnl.toFixed(2)} USDT` : ''}</text><text x={left + 8} y={targetTop + 34} className={`position-label tracker-hover-inline-label ${resultLabelClass}`}>{drawing.calibrationStudy ? 'TP CALIBRACIÓN' : drawing.forwardStudy ? 'TP FORWARD' : drawing.manualTracker ? 'TP MANUAL' : 'TP FINAL'} {formatLeveragedPercent(drawing.finalTargetPercent ?? targetPercent)}</text><text x={left + 8} y={targetTop + 48} className={`position-label tracker-hover-inline-label ${resultLabelClass}`}>N AP {drawing.bodyAveragePercentAtOpen != null ? formatLeveragedPercent(drawing.bodyAveragePercentAtOpen) : '—'}</text><text x={left + 8} y={targetTop + 62} className={`position-label tracker-hover-inline-label ${resultLabelClass}`}>N CIERRE {drawing.bodyAveragePercentAtClose != null ? formatLeveragedPercent(drawing.bodyAveragePercentAtClose) : '—'}</text></>}{!drawing.paper && !drawing.backtest && !drawing.trackerLive && <><text x={left + 8} y={targetTop + 18} className="position-label">TP {targetLabel}</text><text x={left + 8} y={stopTop + 18} className="position-label">SL {riskLabel}</text><text x={left + 8} y={Math.max(targetTop, stopTop) + 34} className="position-label">R:R {rr.toFixed(2)}:1</text></>}{drawing.real ? null : drawing.paper ? handleNodes : handleNodes}</g>;
  };

  const currentBinanceMark = binanceLivePriceRef.current;
  const liveReferencePrice = broker === 'binance'
    ? currentBinanceMark?.symbol === symbol && Date.now() - currentBinanceMark.receivedAt <= 5_000 ? currentBinanceMark.price : 0
    : candleBarsRef.current[candleBarsRef.current.length - 1]?.close ?? 0;
  const binanceOnline = broker === 'binance' && executionMode === 'production' && Boolean(binanceLiveAccount?.healthy && binanceLiveAccount?.stream_connected);
  const availableRiskBalance = binanceOnline
    ? Number(binanceLiveAccount?.available_balance ?? binanceSymbolConfig?.futures_balance ?? 0)
    : paperEquity;
  const riskBalanceForSizing = availableRiskBalance;
  const activeRiskPercent = Number((JSON.parse(localStorage.getItem('helloworld-paper-assist') ?? '{}') as { riskPercent?: number }).riskPercent) || paperRiskPercent;
  const selectedScannerAnalysis = trackerScannerDetail?.symbol === symbol && (trackerScannerDetail.status === 'VALID' || trackerScannerDetail.status === 'STALE')
    ? { ...trackerScannerDetail, active_parameters: scannerAnalysisBySymbol[symbol]?.active_parameters ?? trackerScannerDetail.active_parameters }
    : scannerAnalysisBySymbol[symbol] ?? null;
  const scannerTargetPercent = selectedScannerAnalysis?.active_parameters?.target_percent ?? selectedScannerAnalysis?.tp_optimal_percent ?? null;
  const activeSharedParameters = productionWorkerRunning && productionWorkerStatus?.adaptive_parameters
    ? productionWorkerStatus.adaptive_parameters
    : selectedScannerAnalysis?.active_parameters;
  const activeSharedStopPercent = activeSharedParameters?.stop_percent ?? binanceStopPercent;
  const activeSharedTrackerPeriod = activeSharedParameters?.tracker_period ?? trackerPeriod;
  const binancePreview = broker === 'binance' && binanceRules && liveReferencePrice > 0 && scannerTargetPercent != null ? (['LONG', 'SHORT'] as const).map(side => {
    const direction = side === 'LONG' ? 1 : -1;
    const entry = roundToBinance(liveReferencePrice, binanceRules.tick_size, binanceRules.price_precision);
    const stop = roundToBinance(entry * (1 - direction * activeSharedStopPercent / 100), binanceRules.tick_size, binanceRules.price_precision);
    const targetPercent = scannerTargetPercent;
    const target = roundToBinance(entry * (1 + direction * targetPercent / 100), binanceRules.tick_size, binanceRules.price_precision);
    const availableBalance = binanceOnline
      ? Number(binanceLiveAccount?.available_balance ?? binanceSymbolConfig?.futures_balance ?? 0)
      : paperEquity;
    const maximumLeverage = maxLeverageFor('binance', symbol);
    const recommendedLeverage = binanceSizingMode === 'maximum'
      ? Math.floor(Math.max(BINANCE_MIN_OPERATION_LEVERAGE, maximumLeverage))
      : BINANCE_MIN_OPERATION_LEVERAGE;
    const leverage = Math.min(recommendedLeverage, maximumLeverage);
    const marginMultiplier = leverage > 0 ? recommendedLeverage / leverage : 1;
    const riskBudget = riskBalanceForSizing * activeRiskPercent / 100;
    const riskBoundNotional = (activeSharedStopPercent / 100 + tradingCostRate('binance')) > 0 ? riskBudget / (activeSharedStopPercent / 100 + tradingCostRate('binance')) : 0;
    const desiredNotional = binanceSizingMode === 'minimum' ? binanceRules.min_notional : Math.max(binanceRules.min_notional, riskBoundNotional);
    const usableMargin = availableBalance > 0 ? Math.max(0, availableBalance - BINANCE_MARGIN_RESERVE_USDT) : 0;
    const affordableNotional = usableMargin * leverage;
    const requestedNotional = binanceSizingMode === 'maximum' && affordableNotional > 0 ? Math.min(desiredNotional, affordableNotional) : desiredNotional;
    const roundedUpQuantity = roundUpToBinance(requestedNotional / entry, binanceRules.step_size, binanceRules.quantity_precision);
    const roundedDownQuantity = roundToBinance(requestedNotional / entry, binanceRules.step_size, binanceRules.quantity_precision);
    const quantity = availableBalance > 0 && roundedUpQuantity * entry / leverage > usableMargin ? roundedDownQuantity : roundedUpQuantity;
    const notional = quantity * entry;
    const fees = tradingCosts('binance', notional).total;
    const slAmount = quantity * Math.abs(entry - stop);
    const tpAmount = quantity * Math.abs(target - entry);
    return { side, entry, stop, target, targetPercent, quantity, notional, fees, leverage, marginMultiplier, slAmount, tpAmount, margin: leverage > 0 ? notional / leverage : 0 };
  }) : [];
  const manualTrackerLeverage = binancePreview[0]?.leverage ?? paperLeverage;
  // Prepare the fixed-TP N sweep from the exact cached Back candles. This runs
  // after the regular scanner so it cannot delay symbol results or chart data.
  useEffect(() => {
    if (!showManualTracker || broker !== 'binance' || activeMarketLoading || !activeMarketSymbols.length) return;
    let active = true;
    const candidates = activeMarketSymbols.flatMap(candidate => {
      const result = manualCombinedScanResultsBySymbol[candidate.symbol];
      const sourceBars = manualScannerBarsBySymbol[candidate.symbol];
      if (!result || result.status === 'SCAN_ERROR' || result.status === 'NOT_ENOUGH_HISTORY' || !sourceBars?.length) return [];
      const bars = sourceBars.filter(bar => Number(bar.time) >= result.startTime && Number(bar.time) <= result.cutTime);
      if (bars.length < 2) return [];
      const sampleOperation = result.calibrationOperationDetails[0];
      const leverage = sampleOperation?.leverage ?? candidate.leverage ?? manualTrackerLeverage;
      const stopPercent = sampleOperation?.start.price
        ? Math.abs((sampleOperation.stop.price / sampleOperation.start.price - 1) * 100)
        : manualTrackerStopPercent;
      const deferClose = result.deferWinningCloseToFiveMinuteBoundary ?? manualTrackerWaitForFiveMinuteClose;
      const signature = manualCombinedCacheSignature(bars, {
        startIndex: 0,
        cutIndex: bars.length - 1,
        forwardStartIndex: bars.length,
        forwardEndIndex: bars.length,
        period: 0,
        stop: stopPercent,
        leverage,
        deferWinningCloseToFiveMinuteBoundary: deferClose,
      });
      return [{ candidate, bars, signature, startTime: result.startTime, cutTime: result.cutTime, leverage, stopPercent, deferClose }];
    });
    let nextIndex = 0;
    const processQueue = async () => {
      while (active) {
        const item = candidates[nextIndex++];
        if (!item) return;
        if (manualScanNBalanceCurvesRef.current[item.candidate.symbol]?.signature === item.signature) continue;
        const cacheKey = `manual-n-balance-curve-v1:${item.candidate.symbol}`;
        const jobKey = `${item.candidate.symbol}:${item.signature}`;
        let job = manualNBalanceCurveJobsRef.current.get(jobKey);
        if (!job) {
          job = (async () => {
            const cached = await readCachedAnalysis<ManualNBalanceCurveArtifact>(cacheKey, Number.MAX_SAFE_INTEGER);
            if (cached?.signature === item.signature && cached.points.length === 101) return cached;
            const { points } = await calculateManualTrackerNBalanceCurveInWorker({
              bars: item.bars,
              stopPercent: item.stopPercent,
              leverage: item.leverage,
              deferWinningCloseToFiveMinuteBoundary: item.deferClose,
            });
            const artifact: ManualNBalanceCurveArtifact = { signature: item.signature, points, startTime: item.startTime, cutTime: item.cutTime };
            await cacheAnalysis(cacheKey, artifact);
            return artifact;
          })().finally(() => manualNBalanceCurveJobsRef.current.delete(jobKey));
          manualNBalanceCurveJobsRef.current.set(jobKey, job);
        }
        try {
          const artifact = await job;
          if (active) setManualScanNBalanceCurvesBySymbol(current => current[item.candidate.symbol]?.signature === artifact.signature ? current : ({ ...current, [item.candidate.symbol]: artifact }));
        } catch {
          // The independent N study may fail without making the main scan unusable.
        }
      }
    };
    void Promise.all(Array.from({ length: Math.min(3, candidates.length) }, () => processQueue()));
    return () => { active = false; };
  }, [showManualTracker, broker, activeMarketLoading, activeMarketSymbols, manualCombinedScanResultsBySymbol, manualScannerBarsBySymbol, manualTrackerLeverage, manualTrackerStopPercent, manualTrackerWaitForFiveMinuteClose]);
  const manualForwardClosedBars = useMemo(() => {
    // Do not reuse the previous symbol's ref data during the symbol switch.
    // The history loader marks the new symbol ready after its cache/API result
    // has been installed and bumps trackerRevision to rebuild this window.
    if (!showManualTracker || broker !== 'binance') return [] as Array<{ time: number; open: number; high: number; low: number; close: number }>;
    // A Manual Scan already prefabricated the exact closed 1m candles used by
    // its Back/Forward artifact. Use those candles as the analysis source when
    // opening a scanned chip, even while the chart is still loading its own
    // history. This lets the saved result drive operations/markers immediately
    // instead of waiting for another network request or worker run.
    // They are all closed candles, so unlike the live chart series we must not
    // drop the final bar. Replay continues to use the chart's replay cursor.
    const prefabricatedClosedBars = !replayState.active ? manualScannerBarsBySymbol[symbol] : undefined;
    if (prefabricatedClosedBars?.length) return prefabricatedClosedBars;
    if (!symbolHistoryReady) return [];
    const source = candleBarsRef.current.filter(bar => Number.isFinite(Number(bar.time)) && Number.isFinite(bar.open) && Number.isFinite(bar.high) && Number.isFinite(bar.low) && Number.isFinite(bar.close));
    return replayState.active ? source : source.slice(0, -1);
  }, [showManualTracker, broker, symbolHistoryReady, symbol, trackerRevision, replayState.active, manualScannerBarsBySymbol]);
  const manualForwardMinimumStartIndex = Math.max(0, manualForwardClosedBars.length - MANUAL_FORWARD_TOTAL_BARS);
  const lastManualForwardIndex = Math.max(0, manualForwardClosedBars.length - 1);
  const manualForwardMinSegmentBars = manualForwardMinimumSegmentBars(manualTrackerEffectivePeriod);
  const maximumManualForwardStartIndex = Math.max(manualForwardMinimumStartIndex, lastManualForwardIndex - manualForwardMinSegmentBars);
  const defaultManualForwardStartIndex = Math.max(manualForwardMinimumStartIndex, lastManualForwardIndex - MANUAL_FORWARD_SNAPSHOT_BARS);
  const storedManualForwardStartTime = manualForwardStartBySymbol[symbol] ?? Number(manualForwardClosedBars[defaultManualForwardStartIndex]?.time ?? 0);
  const nearestManualForwardStartIndex = manualForwardClosedBars.reduce((bestIndex, bar, index) =>
    Math.abs(Number(bar.time) - storedManualForwardStartTime) < Math.abs(Number(manualForwardClosedBars[bestIndex]?.time ?? Infinity) - storedManualForwardStartTime) ? index : bestIndex,
  0);
  const manualForwardStartIndex = Math.max(manualForwardMinimumStartIndex, Math.min(maximumManualForwardStartIndex, nearestManualForwardStartIndex));
  const committedManualForwardStartTime = Number(manualForwardClosedBars[manualForwardStartIndex]?.time ?? 0);
  const storedManualForwardBoundaryTime = manualForwardBoundaryBySymbol[symbol] ?? Number(manualForwardClosedBars[lastManualForwardIndex]?.time ?? 0);
  const nearestManualForwardBoundaryIndex = manualForwardClosedBars.reduce((bestIndex, bar, index) =>
    Math.abs(Number(bar.time) - storedManualForwardBoundaryTime) < Math.abs(Number(manualForwardClosedBars[bestIndex]?.time ?? Infinity) - storedManualForwardBoundaryTime) ? index : bestIndex,
  0);
  const committedManualForwardCutIndex = Math.max(Math.min(lastManualForwardIndex, manualForwardStartIndex + manualForwardMinSegmentBars), Math.min(lastManualForwardIndex, nearestManualForwardBoundaryIndex));
  const committedManualForwardCutTime = Number(manualForwardClosedBars[committedManualForwardCutIndex]?.time ?? 0);
  const committedManualForwardTestStartIndex = committedManualForwardCutIndex;
  const committedManualForwardTestFinishIndex = lastManualForwardIndex;
  const committedManualForwardTestStartTime = Number(manualForwardClosedBars[committedManualForwardTestStartIndex]?.time ?? 0);
  const committedManualForwardTestFinishTime = Number(manualForwardClosedBars[committedManualForwardTestFinishIndex]?.time ?? 0);
  const manualForwardStartTime = committedManualForwardStartTime;
  const manualForwardCutTime = committedManualForwardCutTime;
  const manualForwardTestStartTime = manualForwardCutTime;
  const manualForwardTestFinishTime = committedManualForwardTestFinishTime;
  const manualForwardBackHours = Math.max(0, (manualForwardCutTime - manualForwardStartTime) / 3600);
  const manualForwardEvaluationHours = Math.max(0, (manualForwardTestFinishTime - manualForwardTestStartTime) / 3600);
  useEffect(() => {
    localStorage.setItem('helloworld-manual-forward-start-by-symbol', JSON.stringify(manualForwardStartBySymbol));
  }, [manualForwardStartBySymbol]);

  useEffect(() => {
    localStorage.setItem('helloworld-manual-forward-boundary-by-symbol-v2', JSON.stringify(manualForwardBoundaryBySymbol));
  }, [manualForwardBoundaryBySymbol]);

  useEffect(() => {
    if (!showManualTracker || broker !== 'binance' || !symbolHistoryReady || replayState.active || manualForwardClosedBars.length <= manualTrackerEffectivePeriod || !committedManualForwardStartTime || !committedManualForwardCutTime || !committedManualForwardTestStartTime || !committedManualForwardTestFinishTime) {
      setManualForwardCutStudy(null);
      return;
    }
    const cutTime = committedManualForwardCutTime;
    const cutIndex = manualForwardClosedBars.findIndex(bar => Number(bar.time) === cutTime);
    const startIndex = manualForwardClosedBars.findIndex(bar => Number(bar.time) === committedManualForwardStartTime);
    const forwardStartIndex = committedManualForwardTestStartIndex;
    const forwardEndIndex = committedManualForwardTestFinishIndex;
    if (startIndex < 0 || cutIndex - startIndex < manualForwardMinSegmentBars || cutIndex >= manualForwardClosedBars.length || forwardStartIndex !== cutIndex || forwardEndIndex !== manualForwardClosedBars.length - 1 || forwardEndIndex < forwardStartIndex) {
      setManualForwardCutStudy(null);
      return;
    }
    let active = true;
    const lastResultForSymbol = manualForwardCutStudy?.symbol === symbol ? manualForwardCutStudy.result : undefined;
    const fitBars = manualForwardClosedBars.slice(startIndex, cutIndex + 1);
    const fitSignature = manualCombinedCacheSignature(fitBars, {
      startIndex: 0,
      cutIndex: fitBars.length - 1,
      forwardStartIndex: fitBars.length,
      forwardEndIndex: fitBars.length,
      period: manualTrackerEffectivePeriod,
      stop: manualTrackerStopPercent,
      leverage: manualTrackerLeverage,
      deferWinningCloseToFiveMinuteBoundary: manualTrackerWaitForFiveMinuteClose,
    });
    const selectedScan = manualScannerDisplayResultsRef.current[symbol];
    const selectedScanMatches = selectedScan?.operationDetails?.length
      && selectedScan.curveSignature === fitSignature
      && selectedScan.targetPercent === manualTrackerTargetPercent
      && selectedScan.startTime === committedManualForwardStartTime
      && selectedScan.finishTime === committedManualForwardCutTime;
    if (selectedScanMatches) {
      const combinedScan = selectedScan.source === 'COMBINED' ? manualCombinedScanResultsBySymbol[symbol] : null;
      if (combinedScan?.calibrationCurveSignature === fitSignature
        && combinedScan.targetPercent === selectedScan.targetPercent
        && hasMaxBalanceTpCurve(combinedScan.calibrationTpEquityCurve)) {
        setManualForwardCutStudy({ symbol, startTime: committedManualForwardStartTime, cutTime, forwardStartTime: committedManualForwardTestStartTime, forwardFinishTime: committedManualForwardTestFinishTime, loading: false, result: combinedScan });
        return;
      }
    }
    setManualForwardCutStudy({ symbol, startTime: committedManualForwardStartTime, cutTime, forwardStartTime: committedManualForwardTestStartTime, forwardFinishTime: committedManualForwardTestFinishTime, loading: true, result: lastResultForSymbol });
    const fitKey = `${symbol}:${fitSignature}`;
    const cachedFit = manualForwardFitRef.current?.key === fitKey ? manualForwardFitRef.current : null;
    void analyzeManualTrackerInWorker({
      bars: manualForwardClosedBars,
      startIndex,
      cutIndex,
      forwardStartIndex,
      forwardEndIndex,
      trackerPeriod: manualTrackerEffectivePeriod,
      stopPercent: manualTrackerStopPercent,
      leverage: manualTrackerLeverage,
      frozenFit: cachedFit ? { targetPercent: cachedFit.targetPercent, pnl: cachedFit.calibrationPnl, curve: cachedFit.curve } : undefined,
      deferWinningCloseToFiveMinuteBoundary: manualTrackerWaitForFiveMinuteClose,
    }).then(result => {
      if (active) {
        if (result.targetPercent != null && result.calibrationPnl != null) manualForwardFitRef.current = { key: fitKey, targetPercent: result.targetPercent, calibrationPnl: result.calibrationPnl, curve: result.calibrationTpEquityCurve };
        setManualForwardCutStudy({ symbol, startTime: committedManualForwardStartTime, cutTime, forwardStartTime: committedManualForwardTestStartTime, forwardFinishTime: committedManualForwardTestFinishTime, loading: false, result });
      }
    }).catch(error => {
      if (active) setManualForwardCutStudy({ symbol, startTime: committedManualForwardStartTime, cutTime, forwardStartTime: committedManualForwardTestStartTime, forwardFinishTime: committedManualForwardTestFinishTime, loading: false, result: lastResultForSymbol, error: error instanceof Error ? error.message : 'No se pudo calcular el forward.' });
    });
    return () => { active = false; };
  }, [showManualTracker, broker, symbolHistoryReady, symbol, replayState.active, manualForwardClosedBars, manualForwardStartIndex, committedManualForwardStartTime, committedManualForwardCutTime, committedManualForwardTestStartIndex, committedManualForwardTestStartTime, committedManualForwardTestFinishIndex, committedManualForwardTestFinishTime, manualTrackerEffectivePeriod, manualForwardMinSegmentBars, manualTrackerStopPercent, manualTrackerLeverage, manualTrackerWaitForFiveMinuteClose, manualCombinedScanResultsBySymbol]);

  const manualForwardIndexAtClientX = useCallback((clientX: number) => {
    const bounds = chartStage.current?.getBoundingClientRect();
    const chart = chartRef.current;
    if (!bounds || !chart || manualForwardClosedBars.length === 0) return null;
    const logical = chart.timeScale().coordinateToLogical(clientX - bounds.left);
    return logical == null || !Number.isFinite(Number(logical)) ? null : Math.round(Number(logical));
  }, [manualForwardClosedBars.length]);

  const commitManualForwardMarker = useCallback((marker: ManualForwardCutMarker, time: number) => {
    if (marker === 'start') setManualForwardStartBySymbol(current => ({ ...current, [symbol]: time }));
    else setManualForwardBoundaryBySymbol(current => ({ ...current, [symbol]: time }));
    const chart = chartRef.current;
    const logicalIndex = manualForwardClosedBars.findIndex(bar => Number(bar.time) === time);
    if (chart && logicalIndex >= 0) chart.timeScale().setVisibleLogicalRange({ from: marker === 'start' ? logicalIndex : manualForwardStartIndex, to: manualForwardClosedBars.length - 1 });
  }, [symbol, manualForwardClosedBars, manualForwardStartIndex]);

  const resetManualForwardMarker = useCallback((marker: ManualForwardCutMarker) => {
    if (marker === 'start') setManualForwardStartBySymbol(current => { const next = { ...current }; delete next[symbol]; return next; });
    else setManualForwardBoundaryBySymbol(current => { const next = { ...current }; delete next[symbol]; return next; });
  }, [symbol]);

  const manualForwardTimeToCoordinate = useCallback((time: number) => {
    const x = chartRef.current?.timeScale().timeToCoordinate(time as UTCTimestamp);
    return x == null ? null : Number(x);
  }, [viewportRevision]);

  function selectManualScannerSymbol(nextSymbol: string) {
    const scanned = manualScannerDisplayResultsRef.current[nextSymbol];
    const scannedWindow = scanned && Number.isFinite(scanned.startTime) && Number.isFinite(scanned.finishTime) && Number(scanned.finishTime) > Number(scanned.startTime)
      ? { startTime: Number(scanned.startTime), finishTime: Number(scanned.finishTime) }
      : null;
    if (nextSymbol !== symbol) {
      if (!scannedWindow) {
        setManualForwardStartBySymbol(current => { const next = { ...current }; delete next[nextSymbol]; return next; });
        setManualForwardBoundaryBySymbol(current => { const next = { ...current }; delete next[nextSymbol]; return next; });
      }
      manualForwardFitRef.current = null;
      setManualForwardCutStudy(null);
    }
    // Load the exact scan window and TP so the chart shows the operation
    // records that produced this chip, including when reselecting the active chip.
    if (scannedWindow) {
      setManualForwardStartBySymbol(current => ({ ...current, [nextSymbol]: scannedWindow.startTime }));
      setManualForwardBoundaryBySymbol(current => ({ ...current, [nextSymbol]: scannedWindow.finishTime }));
      manualCombinedWindowRef.current = scannedWindow;
    }
    if (scanned && Number.isFinite(scanned.targetPercent)) {
      setManualTrackerTargetPercent(scanned.targetPercent);
      setManualTrackerTargetDraft(scanned.targetPercent.toFixed(2));
      localStorage.setItem('helloworld-manual-tracker-tp-percent', String(scanned.targetPercent));
      setManualTrackerTargetsBySymbol(current => {
        const next = { ...current, [nextSymbol]: scanned.targetPercent };
        localStorage.setItem('helloworld-manual-tracker-tp-by-symbol', JSON.stringify(next));
        return next;
      });
    }
    setLabRecommendations(null);
    setSymbol(nextSymbol);
  }

  useEffect(() => {
    if (!showTracker) {
      setTrackerVirtualOperations([]);
      return;
    }
    if (broker === 'binance' && !replayState.active) {
      const hasCanonicalHistory = trackerScannerDetail?.symbol === symbol && Boolean(trackerScannerDetail.operation_details);
      const history = hasCanonicalHistory
        ? trackerOperationsFromScanner(trackerScannerDetail?.operation_details ?? [], trackerScannerDetail?.active_parameters?.target_percent ?? trackerScannerDetail?.tp_optimal_percent ?? binanceTargetPercent, trackerScannerDetail?.active_parameters?.stop_percent ?? binanceStopPercent)
        : [];
      if (!symbolHistoryReady) {
        setTrackerVirtualOperations(history);
        return;
      }
      // Historical trades come from the scanner snapshot. The open signal is
      // simulated from the active symbol's own 1m candles, independently of Paper.
      const liveSource = renderBars(candleBarsRef.current, 480);
      const latchedTarget = trackerOpenTargetRef.current?.symbol === symbol
        ? { id: trackerOpenTargetRef.current.operationId, targetPercent: trackerOpenTargetRef.current.targetPercent }
        : null;
      const simulatedLiveOperations = runTrackerVisualSimulation(
        liveSource,
        activeSharedTrackerPeriod,
        activeSharedStopPercent,
        activeSharedParameters?.target_percent ?? selectedScannerAnalysis?.tp_optimal_percent ?? binanceTargetPercent,
        activeSharedParameters?.initial_balance ?? selectedScannerAnalysis?.initial_balance ?? paperInitialBalance,
        activeSharedParameters?.risk_percent ?? selectedScannerAnalysis?.risk_percent ?? paperRiskPercent,
        activeSharedParameters?.leverage ?? selectedScannerAnalysis?.leverage ?? paperLeverage,
        false,
        latchedTarget,
      );
      const openOperation = simulatedLiveOperations.find(operation => !operation.closed);
      if (openOperation) {
        if (trackerOpenTargetRef.current?.symbol !== symbol || trackerOpenTargetRef.current.operationId !== openOperation.id) {
          trackerOpenTargetRef.current = { symbol, operationId: openOperation.id, targetPercent: openOperation.finalTargetPercent };
        }
      } else {
        trackerOpenTargetRef.current = null;
      }
      const liveOperations = simulatedLiveOperations.filter(operation => !operation.closed);
      setTrackerVirtualOperations(hasCanonicalHistory ? [...history, ...liveOperations] : simulatedLiveOperations);
      return;
    }
    const source = renderBars(candleBarsRef.current, Math.max(300, Math.round(trackerPeriod) + 1));
    setTrackerVirtualOperations(runTrackerVisualSimulation(source, trackerPeriod, binanceStopPercent, binanceTargetPercent, paperInitialBalance, paperRiskPercent, paperLeverage, replayState.active));
  }, [showTracker, trackerPeriod, binanceStopPercent, binanceTargetPercent, paperInitialBalance, paperRiskPercent, paperLeverage, symbol, symbolHistoryReady, trackerRevision, replayState.active, broker, trackerScannerDetail, selectedScannerAnalysis, activeSharedStopPercent, activeSharedTrackerPeriod, activeSharedParameters]);
  const manualTrackerBars = useMemo(() => {
    if (!showManualTracker || !symbolHistoryReady) return [] as Array<{ time: number; open: number; high: number; low: number; close: number }>;
    const loadedBars = renderBars(candleBarsRef.current, 481);
    const closedBars = replayState.active ? loadedBars : loadedBars.slice(0, -1);
    // Tracker operations always use the source OHLC candles. Heikin Ashi is a
    // chart presentation mode; only the RSI overlay below consumes HA bars.
    return closedBars;
  }, [showManualTracker, symbolHistoryReady, trackerRevision, replayState.active, symbol, broker]);
  const manualTrackerBackBars = useMemo(() => {
    if (!showManualTracker) return [] as Array<{ time: number; open: number; high: number; low: number; close: number }>;
    if (broker !== 'binance') return manualTrackerBars;
    return sliceManualBacktestWindow(manualForwardClosedBars, committedManualForwardStartTime, committedManualForwardCutTime);
  }, [showManualTracker, broker, manualTrackerBars, manualForwardClosedBars, committedManualForwardStartTime, committedManualForwardCutTime]);
  const manualTrackerLevels = useMemo(
    () => calculateTrackerLevels(manualTrackerBackBars, manualTrackerEffectivePeriod),
    [manualTrackerBackBars, manualTrackerEffectivePeriod],
  );
  const currentManualBackSignature = useMemo(() => manualTrackerBackBars.length > manualTrackerEffectivePeriod
    ? manualCombinedCacheSignature(manualTrackerBackBars, {
      startIndex: 0,
      cutIndex: manualTrackerBackBars.length - 1,
      forwardStartIndex: manualTrackerBackBars.length,
      forwardEndIndex: manualTrackerBackBars.length,
      period: manualTrackerEffectivePeriod,
      stop: manualTrackerStopPercent,
      leverage: manualTrackerLeverage,
      deferWinningCloseToFiveMinuteBoundary: manualTrackerWaitForFiveMinuteClose,
    })
    : '', [manualTrackerBackBars, manualTrackerEffectivePeriod, manualTrackerStopPercent, manualTrackerLeverage, manualTrackerWaitForFiveMinuteClose]);
  const manualAtrTpStudyKey = `${symbol}:${currentManualBackSignature}:atr=${manualAtrPeriod}:n=${manualTrackerEffectivePeriod}:sl=${manualTrackerStopPercent.toFixed(4)}:lev=${manualTrackerLeverage.toFixed(4)}:secondary=${secondaryReturnsTradingEnabled ? `${secondaryTrackerEffectivePeriod}-${sslPeriod}` : 'off'}:confirm5m=${manualTrackerWaitForFiveMinuteClose ? 1 : 0}`;
  const [manualAtrTpStudy, setManualAtrTpStudy] = useState<{ key: string; points: ManualAtrTpFactorPoint[]; elapsedMs: number; error?: string } | null>(null);
  const manualAtrPercentSeries = useMemo(
    () => calculateAtrPercentSeries(manualTrackerBackBars, manualAtrPeriod),
    [manualTrackerBackBars, manualAtrPeriod],
  );
  const currentManualAtrPercent = manualAtrPercentSeries[manualAtrPercentSeries.length - 1] ?? null;
  const manualAtrTpStudyCanRun = manualTrackerBackBars.length > Math.max(manualTrackerEffectivePeriod, manualAtrPeriod);

  useEffect(() => {
    if (!showManualTracker || broker !== 'binance' || !currentManualBackSignature || !manualAtrTpStudyCanRun) return;
    let active = true;
    const cacheKey = `manual-atr-tp-factor-v1:${manualAtrTpStudyKey}`;
    void readCachedAnalysis<{ points: ManualAtrTpFactorPoint[]; elapsedMs: number }>(cacheKey, Number.MAX_SAFE_INTEGER).catch(() => null).then(cached => {
      if (!active) return;
      if (cached?.points?.length) {
        setManualAtrTpStudy({ key: manualAtrTpStudyKey, points: cached.points, elapsedMs: cached.elapsedMs ?? 0 });
        return;
      }
      void calculateManualAtrTpFactorCurveInWorker({
        bars: manualTrackerBackBars,
        trackerPeriod: manualTrackerEffectivePeriod,
        atrPeriod: manualAtrPeriod,
        stopPercent: manualTrackerStopPercent,
        leverage: manualTrackerLeverage,
        secondaryReturnsEnabled: secondaryReturnsTradingEnabled,
        secondaryTrackerPeriod: secondaryTrackerEffectivePeriod,
        sslPeriod,
        deferWinningCloseToFiveMinuteBoundary: manualTrackerWaitForFiveMinuteClose,
      }).then(result => {
        if (!active) return;
        const value = { points: result.points, elapsedMs: result.elapsedMs };
        setManualAtrTpStudy({ key: manualAtrTpStudyKey, ...value });
        void cacheAnalysis(cacheKey, value);
      }).catch(error => {
        if (active) {
          console.error('manual_atr_tp_factor_study_failed', error);
          setManualAtrTpStudy({ key: manualAtrTpStudyKey, points: [], elapsedMs: 0, error: error instanceof Error ? error.message : 'Falló el estudio ATR.' });
        }
      });
    });
    return () => { active = false; };
  }, [showManualTracker, broker, currentManualBackSignature, manualAtrTpStudyKey, manualAtrTpStudyCanRun, manualTrackerBackBars, manualTrackerEffectivePeriod, manualAtrPeriod, manualTrackerStopPercent, manualTrackerLeverage, secondaryReturnsTradingEnabled, secondaryTrackerEffectivePeriod, sslPeriod, manualTrackerWaitForFiveMinuteClose]);
  const prefabricatedManualBack = manualCombinedScanResultsBySymbol[symbol];
  const prefabricatedManualBackWindowMatches = Boolean(
    prefabricatedManualBack?.calibrationCurveSignature
    && prefabricatedManualBack.calibrationCurveSignature === currentManualBackSignature
    && prefabricatedManualBack.startTime === committedManualForwardStartTime
    && prefabricatedManualBack.cutTime === committedManualForwardCutTime,
  );
  const prefabricatedManualBackMatches = Boolean(
    prefabricatedManualBackWindowMatches
    && prefabricatedManualBack.targetPercent != null
    && Math.abs(prefabricatedManualBack.targetPercent - manualTrackerTargetPercent) < 1e-8
  );
  const manualTrackerComputationKey = `${symbol}:${currentManualBackSignature}:tp=${manualTrackerTargetPercent.toFixed(8)}:confirm5m=${manualTrackerWaitForFiveMinuteClose ? 1 : 0}`;
  const manualTrackerComputationCacheRef = useRef(new Map<string, { operations: TrackerVirtualOperation[]; elapsedMs: number; lossLimitPercent: number }>());
  const manualTrackerDisplayCacheRef = useRef(new Map<string, { signature: string; operations: TrackerVirtualOperation[] }>());
  const [manualTrackerWorkerComputation, setManualTrackerWorkerComputation] = useState<{ key: string; operations: TrackerVirtualOperation[]; elapsedMs: number; lossLimitPercent: number } | null>(null);
  const manualTrackerBaseDisplayKey = `${symbol}:base`;

  useEffect(() => {
    if (!showManualTracker || !currentManualBackSignature || prefabricatedManualBackMatches) return;
    const cached = manualTrackerComputationCacheRef.current.get(manualTrackerComputationKey);
    if (cached) {
      setManualTrackerWorkerComputation({ key: manualTrackerComputationKey, ...cached });
      return;
    }
    let active = true;
    let timer: number | undefined;
    const calculate = () => {
      timer = window.setTimeout(() => {
        void simulateManualTrackerInWorker({
          bars: manualTrackerBackBars,
          trackerPeriod: manualTrackerEffectivePeriod,
          stopPercent: manualTrackerStopPercent,
          targetPercent: manualTrackerTargetPercent,
          leverage: manualTrackerLeverage,
          deferWinningCloseToFiveMinuteBoundary: manualTrackerWaitForFiveMinuteClose,
        }).then(result => {
          if (!active) return;
          manualTrackerComputationCacheRef.current.set(manualTrackerComputationKey, result);
          while (manualTrackerComputationCacheRef.current.size > 24) {
            manualTrackerComputationCacheRef.current.delete(manualTrackerComputationCacheRef.current.keys().next().value!);
          }
          setManualTrackerWorkerComputation({ key: manualTrackerComputationKey, ...result });
          void cacheAnalysis(`manual-tracker-operations-v1:${symbol}`, { computationKey: manualTrackerComputationKey, ...result });
        }).catch(error => {
          if (active) console.error('manual_tracker_worker_calculation_failed', error);
        });
      }, 75);
    };
    // Reuse the exact local operation result before asking the worker to
    // simulate again. Network availability is irrelevant to this artifact.
    void readCachedAnalysis<{ computationKey: string; operations: TrackerVirtualOperation[]; elapsedMs: number; lossLimitPercent: number }>(
      `manual-tracker-operations-v1:${symbol}`,
      Number.MAX_SAFE_INTEGER,
    ).then(persisted => {
      if (!active) return;
      if (persisted && Array.isArray(persisted.operations) && Number.isFinite(persisted.lossLimitPercent)) {
        if (persisted.computationKey === manualTrackerComputationKey) {
          manualTrackerComputationCacheRef.current.set(manualTrackerComputationKey, persisted);
          setManualTrackerWorkerComputation({ key: manualTrackerComputationKey, ...persisted });
          return;
        }
        manualTrackerDisplayCacheRef.current.set(manualTrackerBaseDisplayKey, { signature: persisted.computationKey, operations: persisted.operations });
        setManualTrackerWorkerComputation({ key: persisted.computationKey, ...persisted });
      }
      calculate();
    });
    return () => { active = false; if (timer !== undefined) window.clearTimeout(timer); };
  }, [showManualTracker, currentManualBackSignature, prefabricatedManualBackMatches, manualTrackerComputationKey, manualTrackerBaseDisplayKey, symbol, manualTrackerBackBars, manualTrackerEffectivePeriod, manualTrackerStopPercent, manualTrackerTargetPercent, manualTrackerLeverage, manualTrackerWaitForFiveMinuteClose]);

  const manualTrackerBaseComputation = useMemo(() => {
    const empty = { operations: [] as TrackerVirtualOperation[], elapsedMs: 0, lossLimitPercent: 0, source: 'EMPTY' as const };
    if (!showManualTracker) return empty;
    if (prefabricatedManualBackMatches && prefabricatedManualBack) {
      return { operations: prefabricatedManualBack.calibrationOperationDetails, elapsedMs: 0, lossLimitPercent: prefabricatedManualBack.lossLimitPercent ?? 0, source: 'COMBINED' as const };
    }
    const exactCached = manualTrackerComputationCacheRef.current.get(manualTrackerComputationKey);
    if (exactCached) {
      return { ...exactCached, source: 'WORKER' as const };
    }
    if (manualTrackerWorkerComputation?.key === manualTrackerComputationKey) {
      return { operations: manualTrackerWorkerComputation.operations, elapsedMs: manualTrackerWorkerComputation.elapsedMs, lossLimitPercent: manualTrackerWorkerComputation.lossLimitPercent, source: 'WORKER' as const };
    }
    const sameBackWindowKey = `${symbol}:${currentManualBackSignature}:tp=`;
    if (manualTrackerWorkerComputation?.key.startsWith(sameBackWindowKey)) {
      return { operations: manualTrackerWorkerComputation.operations, elapsedMs: manualTrackerWorkerComputation.elapsedMs, lossLimitPercent: manualTrackerWorkerComputation.lossLimitPercent, source: 'STALE' as const };
    }
    if (prefabricatedManualBackWindowMatches && prefabricatedManualBack) {
      return { operations: prefabricatedManualBack.calibrationOperationDetails, elapsedMs: 0, lossLimitPercent: prefabricatedManualBack.lossLimitPercent ?? 0, source: 'COMBINED_STALE' as const };
    }
    return empty;
  }, [showManualTracker, prefabricatedManualBackMatches, prefabricatedManualBackWindowMatches, prefabricatedManualBack, manualTrackerWorkerComputation, manualTrackerComputationKey, symbol, currentManualBackSignature]);
  const manualTrackerBaseDisplayReady = manualTrackerBaseComputation.source !== 'EMPTY';
  useEffect(() => {
    if (!showManualTracker || !currentManualBackSignature || !manualTrackerBaseDisplayReady) return;
    manualTrackerDisplayCacheRef.current.set(manualTrackerBaseDisplayKey, { signature: currentManualBackSignature, operations: manualTrackerBaseComputation.operations });
  }, [showManualTracker, currentManualBackSignature, manualTrackerBaseDisplayReady, manualTrackerBaseDisplayKey, manualTrackerBaseComputation.operations]);
  const manualTrackerSecondaryComputationKey = `${manualTrackerComputationKey}:secondary=n${secondaryTrackerEffectivePeriod}:ssl${sslPeriod}`;
  const manualTrackerSecondaryDisplayKey = `${symbol}:secondary`;
  const manualTrackerSecondaryCacheRef = useRef(new Map<string, { operations: TrackerVirtualOperation[]; elapsedMs: number; lossLimitPercent: number }>());
  const [manualTrackerSecondaryWorker, setManualTrackerSecondaryWorker] = useState<{ key: string; operations: TrackerVirtualOperation[]; elapsedMs: number; lossLimitPercent: number } | null>(null);
  useEffect(() => {
    if (!showManualTracker || !secondaryReturnsTradingEnabled || !currentManualBackSignature) return;
    const cached = manualTrackerSecondaryCacheRef.current.get(manualTrackerSecondaryComputationKey);
    if (cached) {
      setManualTrackerSecondaryWorker({ key: manualTrackerSecondaryComputationKey, ...cached });
      return;
    }
    let active = true;
    let timer: number | undefined;
    const calculate = () => {
      timer = window.setTimeout(() => {
        void simulateManualTrackerInWorker({
          bars: manualTrackerBackBars,
          trackerPeriod: manualTrackerEffectivePeriod,
          stopPercent: manualTrackerStopPercent,
          targetPercent: manualTrackerTargetPercent,
          leverage: manualTrackerLeverage,
          secondaryReturnsEnabled: true,
          secondaryTrackerPeriod: secondaryTrackerEffectivePeriod,
          sslPeriod,
          deferWinningCloseToFiveMinuteBoundary: manualTrackerWaitForFiveMinuteClose,
        }).then(result => {
          if (!active) return;
          manualTrackerSecondaryCacheRef.current.set(manualTrackerSecondaryComputationKey, result);
          while (manualTrackerSecondaryCacheRef.current.size > 24) {
            manualTrackerSecondaryCacheRef.current.delete(manualTrackerSecondaryCacheRef.current.keys().next().value!);
          }
          setManualTrackerSecondaryWorker({ key: manualTrackerSecondaryComputationKey, ...result });
          void cacheAnalysis(`manual-tracker-secondary-operations-v1:${symbol}`, { computationKey: manualTrackerSecondaryComputationKey, ...result });
        }).catch(error => {
          if (active) console.error('manual_tracker_secondary_returns_calculation_failed', error);
        });
      }, 50);
    };
    void readCachedAnalysis<{ computationKey: string; operations: TrackerVirtualOperation[]; elapsedMs: number; lossLimitPercent: number }>(
      `manual-tracker-secondary-operations-v1:${symbol}`,
      Number.MAX_SAFE_INTEGER,
    ).then(persisted => {
      if (!active) return;
      if (persisted && Array.isArray(persisted.operations) && Number.isFinite(persisted.lossLimitPercent)) {
        if (persisted.computationKey === manualTrackerSecondaryComputationKey) {
          manualTrackerSecondaryCacheRef.current.set(manualTrackerSecondaryComputationKey, persisted);
          setManualTrackerSecondaryWorker({ key: manualTrackerSecondaryComputationKey, ...persisted });
          return;
        }
        manualTrackerDisplayCacheRef.current.set(manualTrackerSecondaryDisplayKey, { signature: persisted.computationKey, operations: persisted.operations });
        setManualTrackerSecondaryWorker({ key: persisted.computationKey, ...persisted });
      }
      calculate();
    });
    return () => { active = false; if (timer !== undefined) window.clearTimeout(timer); };
  }, [showManualTracker, secondaryReturnsTradingEnabled, currentManualBackSignature, manualTrackerSecondaryComputationKey, manualTrackerSecondaryDisplayKey, symbol, manualTrackerBackBars, manualTrackerEffectivePeriod, manualTrackerStopPercent, manualTrackerTargetPercent, manualTrackerLeverage, secondaryTrackerEffectivePeriod, sslPeriod, manualTrackerWaitForFiveMinuteClose]);
  const manualTrackerComputation = useMemo(() => {
    if (!secondaryReturnsTradingEnabled) return manualTrackerBaseComputation;
    const cached = manualTrackerSecondaryCacheRef.current.get(manualTrackerSecondaryComputationKey);
    if (cached) return { ...cached, source: 'SECONDARY' as const };
    if (manualTrackerSecondaryWorker?.key === manualTrackerSecondaryComputationKey) {
      return { operations: manualTrackerSecondaryWorker.operations, elapsedMs: manualTrackerSecondaryWorker.elapsedMs, lossLimitPercent: manualTrackerSecondaryWorker.lossLimitPercent, source: 'SECONDARY' as const };
    }
    const sameBackWindowKey = `${symbol}:${currentManualBackSignature}:tp=${manualTrackerTargetPercent.toFixed(8)}:secondary=`;
    if (manualTrackerSecondaryWorker?.key.startsWith(sameBackWindowKey)) {
      return { operations: manualTrackerSecondaryWorker.operations, elapsedMs: manualTrackerSecondaryWorker.elapsedMs, lossLimitPercent: manualTrackerSecondaryWorker.lossLimitPercent, source: 'SECONDARY_STALE' as const };
    }
    return { ...manualTrackerBaseComputation, source: 'SECONDARY_PENDING' as const };
  }, [secondaryReturnsTradingEnabled, manualTrackerBaseComputation, manualTrackerSecondaryWorker, manualTrackerSecondaryComputationKey, symbol, currentManualBackSignature, manualTrackerTargetPercent]);
  const manualTrackerOperations = manualTrackerComputation.operations;
  const manualTrackerDisplayModeKey = secondaryReturnsTradingEnabled ? manualTrackerSecondaryDisplayKey : manualTrackerBaseDisplayKey;
  const manualTrackerComputationReady = manualTrackerComputation.source !== 'EMPTY' && manualTrackerComputation.source !== 'SECONDARY_PENDING';
  useEffect(() => {
    if (!showManualTracker || !currentManualBackSignature || !manualTrackerComputationReady) return;
    manualTrackerDisplayCacheRef.current.set(manualTrackerDisplayModeKey, { signature: currentManualBackSignature, operations: manualTrackerOperations });
  }, [showManualTracker, currentManualBackSignature, manualTrackerComputationReady, manualTrackerDisplayModeKey, manualTrackerOperations]);
  const manualTrackerDisplayOperations = manualTrackerComputationReady
    ? manualTrackerOperations
    : manualTrackerDisplayCacheRef.current.get(manualTrackerDisplayModeKey)?.operations ?? [];
  const manualTrackerBaseRecalculating = showManualTracker
    && !prefabricatedManualBackMatches
    && manualTrackerWorkerComputation?.key !== manualTrackerComputationKey
    && !manualTrackerComputationCacheRef.current.has(manualTrackerComputationKey);
  const manualTrackerSecondaryRecalculating = showManualTracker && secondaryReturnsTradingEnabled
    && manualTrackerSecondaryWorker?.key !== manualTrackerSecondaryComputationKey
    && !manualTrackerSecondaryCacheRef.current.has(manualTrackerSecondaryComputationKey);
  const manualTrackerRecalculating = secondaryReturnsTradingEnabled ? manualTrackerSecondaryRecalculating : manualTrackerBaseRecalculating;
  const manualScannerDisplayCacheRef = useRef(new Map<string, {
    combined: ManualScannerCombinedResult | null | undefined;
    bars: MarketBar[] | undefined;
    cachedResult: ManualScannerDisplayResult | null | undefined;
    mode: 'manual' | 'combined' | null;
    target: number;
    period: number;
    stop: number;
    leverage: number;
    confirmFiveMinuteClose: boolean;
    result: ManualScannerDisplayResult | null;
  }>());
  const manualScannerResultsBySymbol = useMemo<Record<string, ManualScannerDisplayResult | null>>(() => Object.fromEntries(activeMarketSymbols.map(candidate => {
    const combined = manualCombinedScanResultsBySymbol[candidate.symbol];
    // A completed fixed-TP manual scan supersedes stale per-symbol optimized
    // Back/Forward artifacts until the user explicitly runs that scan again.
    const useCombined = Boolean(combined && (!manualTrackerWaitForFiveMinuteClose || combined.deferWinningCloseToFiveMinuteBoundary === true) && manualScanAppliedTargetPercent == null && manualScanModeActive !== 'manual');
    const barsSource = manualScannerBarsBySymbol[candidate.symbol];
    const fallbackResult = manualScannerCachedResultsBySymbol[candidate.symbol];
    const targetPercent = manualScanAppliedTargetPercent
      ?? manualTrackerTargetsBySymbol[candidate.symbol]
      ?? (candidate.symbol === symbol ? manualTrackerTargetPercent : manualTrackerFallbackTargetRef.current);
    const leverage = candidate.leverage ?? manualTrackerLeverage;
    const cacheTarget = useCombined ? combined!.targetPercent ?? targetPercent : targetPercent;
    const cached = manualScannerDisplayCacheRef.current.get(candidate.symbol);
    if (cached
      && cached.combined === combined
      && cached.bars === barsSource
      && cached.cachedResult === fallbackResult
      && cached.mode === manualScanModeActive
      && cached.target === cacheTarget
      && cached.period === manualTrackerEffectivePeriod
      && cached.stop === manualTrackerStopPercent
      && cached.leverage === leverage
      && cached.confirmFiveMinuteClose === manualTrackerWaitForFiveMinuteClose) {
      return [candidate.symbol, cached.result] as const;
    }
    const save = (result: ManualScannerDisplayResult | null) => {
      manualScannerDisplayCacheRef.current.set(candidate.symbol, {
        combined, bars: barsSource, cachedResult: fallbackResult, mode: manualScanModeActive,
        target: cacheTarget, period: manualTrackerEffectivePeriod, stop: manualTrackerStopPercent,
        leverage, confirmFiveMinuteClose: manualTrackerWaitForFiveMinuteClose, result,
      });
      while (manualScannerDisplayCacheRef.current.size > 100) {
        manualScannerDisplayCacheRef.current.delete(manualScannerDisplayCacheRef.current.keys().next().value!);
      }
      return [candidate.symbol, result] as const;
    };
    if (useCombined && combined!.calibrationOperations === 0) return save(null);
    if (useCombined) {
      const maxBalance = Math.max(...combined.calibrationOperationDetails.map(operation => operation.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT));
      return save({
      source: 'COMBINED' as const,
      pnl: combined.calibrationPnl ?? 0,
      maxBalance,
      maxPnl: maxBalance - MANUAL_TRACKER_INITIAL_BALANCE_USDT,
      targetPercent: combined.targetPercent ?? manualTrackerTargetsBySymbol[candidate.symbol] ?? manualTrackerFallbackTargetRef.current,
      operations: combined.calibrationOperations,
      wins: combined.calibrationWins,
      losses: combined.calibrationLosses,
      bars: Math.max(0, Math.round((combined.cutTime - combined.startTime) / 60)),
      lossLimitPercent: combined.lossLimitPercent ?? undefined,
      operationDetails: combined.calibrationOperationDetails,
      forwardOperationDetails: combined.forwardOperationDetails,
      startTime: combined.startTime,
      finishTime: combined.cutTime,
      curveSignature: combined.calibrationCurveSignature,
      });
    }
    if (manualScanModeActive === 'combined') return save(null);
    const allBars = barsSource ?? [];
    if (allBars.length <= manualTrackerEffectivePeriod) return save(manualScanAppliedTargetPercent == null && fallbackResult?.operationDetails ? fallbackResult : null);
    const bars = allBars.length > 480 ? allBars.slice(-480) : allBars;
    if (bars.length <= manualTrackerEffectivePeriod) {
      return save(manualScanAppliedTargetPercent == null && fallbackResult?.operationDetails ? fallbackResult : null);
    }
    const rawOperations = runTrackerVisualSimulation(
      bars,
      manualTrackerEffectivePeriod,
      manualTrackerStopPercent,
      targetPercent,
      MANUAL_TRACKER_INITIAL_BALANCE_USDT,
      100,
      candidate.leverage ?? manualTrackerLeverage,
      true,
      null,
      undefined,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      manualTrackerWaitForFiveMinuteClose,
    ).filter(operation => operation.closed);
    const limit = findBestTrackerLossLimit(rawOperations, manualTrackerStopPercent).limit;
    const operations = runTrackerVisualSimulation(
      bars, manualTrackerEffectivePeriod, manualTrackerStopPercent, targetPercent,
      MANUAL_TRACKER_INITIAL_BALANCE_USDT, 100, candidate.leverage ?? manualTrackerLeverage, true, null, undefined,
      true, Math.max(1, Math.round(manualTrackerEffectivePeriod)), limit, undefined, undefined, undefined,
      manualTrackerWaitForFiveMinuteClose,
    ).filter(operation => operation.closed);
    if (!operations.length) return save(null);
    const pnl = operations.reduce((total, operation) => total + operation.pnl, 0);
    const curveSignature = manualCombinedCacheSignature(bars, { startIndex: 0, cutIndex: bars.length - 1, forwardStartIndex: bars.length, forwardEndIndex: bars.length, period: manualTrackerEffectivePeriod, stop: manualTrackerStopPercent, leverage, deferWinningCloseToFiveMinuteBoundary: manualTrackerWaitForFiveMinuteClose });
    const maxBalance = Math.max(...operations.map(operation => operation.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT));
    return save({ source: 'MANUAL' as const, pnl, maxPnl: maxBalance - MANUAL_TRACKER_INITIAL_BALANCE_USDT, maxBalance, targetPercent, operations: operations.length, wins: operations.filter(operation => operation.status === 'CLOSED - WIN').length, losses: operations.filter(operation => operation.status === 'CLOSED - FAILED').length, bars: bars.length, lossLimitPercent: limit, operationDetails: operations, startTime: Number(bars[0]?.time), finishTime: Number(bars[bars.length - 1]?.time), curveSignature });
  })), [activeMarketSymbols, manualCombinedScanResultsBySymbol, manualScanModeActive, manualScanAppliedTargetPercent, manualScannerBarsBySymbol, manualScannerCachedResultsBySymbol, manualTrackerEffectivePeriod, manualTrackerStopPercent, manualTrackerTargetPercent, manualTrackerLeverage, manualTrackerTargetsBySymbol, manualTrackerWaitForFiveMinuteClose, symbol]);
  manualScannerDisplayResultsRef.current = manualScannerResultsBySymbol;
  const selectedManualScannerResult = manualScannerResultsBySymbol[symbol] ?? null;
  const manualBackCurveSignature = manualTrackerBackBars.length > manualTrackerEffectivePeriod
    ? manualCombinedCacheSignature(manualTrackerBackBars, {
      startIndex: 0,
      cutIndex: manualTrackerBackBars.length - 1,
      forwardStartIndex: manualTrackerBackBars.length,
      forwardEndIndex: manualTrackerBackBars.length,
      period: manualTrackerEffectivePeriod,
      stop: manualTrackerStopPercent,
      leverage: manualTrackerLeverage,
      deferWinningCloseToFiveMinuteBoundary: manualTrackerWaitForFiveMinuteClose,
    })
    : null;
  const selectedManualScanMatchesCurrent = Boolean(
    selectedManualScannerResult?.operationDetails
    && selectedManualScannerResult.curveSignature
    && selectedManualScannerResult.curveSignature === manualBackCurveSignature
    && Number.isFinite(selectedManualScannerResult.targetPercent)
    && Math.abs(selectedManualScannerResult.targetPercent - manualTrackerTargetPercent) < 1e-8
    && selectedManualScannerResult.startTime === committedManualForwardStartTime
    && selectedManualScannerResult.finishTime === committedManualForwardCutTime,
  );
  const manualBackDisplayOperations = !secondaryReturnsTradingEnabled && selectedManualScanMatchesCurrent
    ? selectedManualScannerResult?.operationDetails ?? []
    : manualTrackerDisplayOperations;
  const manualBackClosedDisplayOperations = useMemo(
    () => manualBackDisplayOperations.filter(operation => operation.closed),
    [manualBackDisplayOperations],
  );
  const manualBackMaximumDrawdown = useMemo(
    () => findManualMaximumDrawdown(manualBackClosedDisplayOperations),
    [manualBackClosedDisplayOperations],
  );
  const manualBackMaximumDrawdownOperationIds = useMemo(() => manualBackMaximumDrawdown
    ? new Set(manualBackClosedDisplayOperations
      .slice(manualBackMaximumDrawdown.startIndex, manualBackMaximumDrawdown.endIndex + 1)
      .map(operation => operation.id))
    : new Set<string>(), [manualBackClosedDisplayOperations, manualBackMaximumDrawdown]);
  const manualBackVisibleOperationIds = useMemo(
    () => new Set(manualBackClosedDisplayOperations.slice(-120).map(operation => operation.id)),
    [manualBackClosedDisplayOperations],
  );
  const secondaryReturnPoints = useMemo(() => {
    if (!showManualTracker || !manualTrackerBackBars.length) return [] as Array<{ time: number; price: number; comparisonTime: number; comparisonPrice: number; side: 'long' | 'short' }>;
    const events = calculateSecondaryReturnEvents(manualTrackerBackBars, secondaryTrackerEffectivePeriod, sslPeriod);
    const hasSecondaryResult = manualTrackerComputation.source === 'SECONDARY' || manualTrackerComputation.source === 'SECONDARY_STALE';
    const displayOffset = hasSecondaryResult ? 60 : manualTrackerBaseComputation.source === 'COMBINED' || manualTrackerBaseComputation.source === 'COMBINED_STALE' ? 0 : 60;
    return events.flatMap(event => {
      if (!event) return [];
      const matchingOperation = manualBackDisplayOperations.find(operation => operation.side === event.side
        && event.time >= operation.start.time - displayOffset
        && event.time <= operation.end.time - displayOffset);
      return matchingOperation ? [event] : [];
    });
  }, [showManualTracker, manualTrackerBackBars, manualBackDisplayOperations, selectedManualScanMatchesCurrent, manualTrackerBaseComputation.source, manualTrackerComputation.source, secondaryTrackerEffectivePeriod, sslPeriod]);
  const latestActiveTrackerBar = candleBarsRef.current[candleBarsRef.current.length - 1];
  const activeTrackerMark = broker === 'binance'
    ? binanceLivePriceRef.current?.symbol === symbol && Date.now() - binanceLivePriceRef.current.receivedAt <= 5_000 ? binanceLivePriceRef.current : null
    : latestActiveTrackerBar ? { time: latestActiveTrackerBar.time, price: latestActiveTrackerBar.close } : null;
  const currentManualForwardCutStudy = manualForwardCutStudy?.symbol === symbol ? manualForwardCutStudy : null;
  const currentManualForwardCutResult = currentManualForwardCutStudy?.result;
  const selectedManualCombinedScan = manualCombinedScanResultsBySymbol[symbol] ?? null;
  const activeManualBackOperations = !secondaryReturnsTradingEnabled && selectedManualScanMatchesCurrent
    ? selectedManualScannerResult?.operationDetails ?? []
    // A TP edit invalidates the prefabricated chip result. In that state the
    // visible Back tracker must use the worker simulation for the edited TP,
    // not the independent TP-optimized calibration retained by the forward
    // study.
    : manualTrackerDisplayOperations;
  const activeManualCombinedResult = selectedManualScanMatchesCurrent && selectedManualScannerResult?.source === 'COMBINED'
    ? selectedManualCombinedScan
    : currentManualForwardCutStudy && !currentManualForwardCutStudy.loading
      ? currentManualForwardCutResult ?? null
      : null;
  const hasForwardCalibration = selectedManualScanMatchesCurrent || Boolean(currentManualForwardCutStudy && !currentManualForwardCutStudy.loading && currentManualForwardCutResult);
  const showSecondaryManualDrawings = secondaryReturnsTradingEnabled && (manualTrackerComputation.source === 'SECONDARY' || manualTrackerComputation.source === 'SECONDARY_STALE');
  const manualTrackerDrawings: Drawing[] = showManualTracker && (!selectedManualScanMatchesCurrent || showSecondaryManualDrawings) && manualTrackerComputation.source !== 'COMBINED_STALE' ? manualTrackerDisplayOperations.filter(operation => operation.closed && (manualBackVisibleOperationIds.has(operation.id) || manualBackMaximumDrawdownOperationIds.has(operation.id))).map(operation => ({
    id: `manual-${operation.id}`,
    symbol,
    type: operation.side,
    manualTracker: true,
    maxDrawdown: manualBackMaximumDrawdownOperationIds.has(operation.id),
    backtest: true,
    trackerLive: false,
    closed: true,
    limited: operation.limited,
    closeReason: operation.closeReason,
    status: operation.status as Drawing['status'],
    // Simulation times represent the close instant (the next candle boundary),
    // while the chart plots events on candle coordinates. Anchor each fill to
    // the candle whose close produced it, rather than the following candle.
    start: { time: (operation.start.time - 60) as UTCTimestamp, price: operation.start.price },
    end: { time: (operation.end.time - 60) as UTCTimestamp, price: operation.end.price },
    stop: { time: (operation.end.time - 60) as UTCTimestamp, price: operation.stop.price },
    limitedStop: operation.limited && operation.limitedStopRoePercent != null ? { time: (operation.end.time - 60) as UTCTimestamp, price: operation.start.price * (1 - (operation.side === 'long' ? 1 : -1) * operation.limitedStopRoePercent / Math.max(1, operation.leverage) / 100) } : undefined,
    limitedStopRoePercent: operation.limitedStopRoePercent,
    target: { time: (operation.end.time - 60) as UTCTimestamp, price: operation.target.price },
    pnl: operation.pnl,
    notional: operation.notional,
    leverage: operation.leverage,
    fees: operation.fees ?? tradingCosts('binance', operation.notional).total,
    balanceAfter: operation.balanceAfter,
    resultRoePercent: operation.resultRoePercent,
    bodyAveragePercentAtOpen: operation.bodyAveragePercentAtOpen,
    bodyAveragePercentAtClose: operation.bodyAveragePercentAtClose,
    finalTargetPercent: operation.finalTargetPercent,
    finalTargetRoePercent: operation.finalTargetRoePercent,
    maxRoe: operation.maxRoe,
    realMaxRoe: operation.realMaxRoe,
    minRoe: operation.minRoe,
    realMinRoe: operation.realMinRoe,
  })) : [];
  const mapForwardStudyOperation = (operation: TrackerVirtualOperation, phase: 'CALIBRATION' | 'FORWARD'): Drawing => ({
      id: `forward-study-${phase.toLowerCase()}-${symbol}-${operation.id}`,
      symbol,
      type: operation.side,
      manualTracker: true,
      maxDrawdown: phase === 'CALIBRATION' && manualBackMaximumDrawdownOperationIds.has(operation.id),
      forwardStudy: phase === 'FORWARD',
      calibrationStudy: phase === 'CALIBRATION',
      backtest: true,
      closed: true,
      limited: operation.limited,
      closeReason: operation.closeReason,
      status: operation.status as Drawing['status'],
      // Simulation event times already use the source candle's chart key.
      // Unlike the standalone manual calculation, scan Back/Forward results
      // have no +60s display adjustment to undo here.
      start: { time: operation.start.time as UTCTimestamp, price: operation.start.price },
      end: { time: operation.end.time as UTCTimestamp, price: operation.end.price },
      stop: { time: operation.end.time as UTCTimestamp, price: operation.stop.price },
      limitedStop: operation.limited && operation.limitedStopRoePercent != null ? { time: operation.end.time as UTCTimestamp, price: operation.start.price * (1 - (operation.side === 'long' ? 1 : -1) * operation.limitedStopRoePercent / Math.max(1, operation.leverage) / 100) } : undefined,
      limitedStopRoePercent: operation.limitedStopRoePercent,
      target: { time: operation.end.time as UTCTimestamp, price: operation.target.price },
      pnl: operation.pnl,
      notional: operation.notional,
      margin: operation.leverage > 0 ? operation.notional / operation.leverage : undefined,
      leverage: operation.leverage,
      fees: operation.fees ?? tradingCosts('binance', operation.notional).total,
      balanceAfter: operation.balanceAfter,
      resultRoePercent: operation.resultRoePercent,
      bodyAveragePercentAtOpen: operation.bodyAveragePercentAtOpen,
      bodyAveragePercentAtClose: operation.bodyAveragePercentAtClose,
      finalTargetPercent: operation.finalTargetPercent,
      finalTargetRoePercent: operation.finalTargetRoePercent,
      maxRoe: operation.maxRoe,
      realMaxRoe: operation.realMaxRoe,
      minRoe: operation.minRoe,
      realMinRoe: operation.realMinRoe,
    });
  // Keep the calibrated Tracker pattern visible while Secondary Returns is
  // enabled. The active layer shows the Secondary result; calibration must
  // continue to draw the base Tracker operations, not a second copy of the
  // Secondary operations.
  const calibrationManualBackOperations = selectedManualScanMatchesCurrent && selectedManualScannerResult?.operationDetails
    ? selectedManualScannerResult.operationDetails
    : manualTrackerBaseComputation.operations;
  const calibrationManualBackVisibleIds = new Set(calibrationManualBackOperations.slice(-120).map(operation => operation.id));
  const calibrationStudyDrawings: Drawing[] = showManualTracker && broker === 'binance' && !replayState.active && hasForwardCalibration && (selectedManualScanMatchesCurrent || manualTrackerBaseComputation.source === 'COMBINED_STALE')
    ? calibrationManualBackOperations.filter(operation => operation.closed && (calibrationManualBackVisibleIds.has(operation.id) || manualBackMaximumDrawdownOperationIds.has(operation.id))).map(operation => mapForwardStudyOperation(operation, 'CALIBRATION'))
    : [];
  const forwardStudyDrawings: Drawing[] = showManualTracker && broker === 'binance' && !replayState.active && activeManualCombinedResult?.status === 'READY'
    ? (activeManualCombinedResult.forwardOperationDetails ?? []).map(operation => mapForwardStudyOperation(operation, 'FORWARD'))
    : [];
  const trackerCanonicalAnalysis = broker === 'binance' && !replayState.active && trackerScannerDetail?.symbol === symbol && trackerScannerDetail.operation_details ? trackerScannerDetail : null;
  const trackerClosedOperations = trackerVirtualOperations.filter(operation => operation.closed);
  const trackerLossLimitAnalysis = trackerCanonicalAnalysis ? (() => {
    const records = trackerCanonicalAnalysis.operation_details ?? [];
    const limit = trackerCanonicalAnalysis.loss_limit_percent ?? 0;
    const wins = records.filter(operation => operation.raw_status === 'WIN');
    const losses = records.filter(operation => operation.raw_status === 'FAIL');
    const winsKept = wins.filter(operation => operation.min_roe >= -limit).length;
    const lossesLimited = losses.filter(operation => operation.min_roe <= -limit).length;
    const winCoverage = wins.length ? winsKept / wins.length : 0;
    const lossCoverage = losses.length ? lossesLimited / losses.length : 0;
    return { limit, winsKept, lossesLimited, winCoverage, lossCoverage, targetDistance: Math.abs(winCoverage - .8) + Math.abs(lossCoverage - .8) };
  })() : findBestTrackerLossLimit(trackerClosedOperations, activeSharedStopPercent);
  const trackerAdjustedOutcome = (operation: TrackerVirtualOperation) => {
    const rawStatus = operation.rawStatus ?? operation.status;
    if (trackerCanonicalAnalysis) {
      const limited = Boolean(operation.limited || rawStatus !== operation.status);
      if (!limited) return { status: rawStatus, rawStatus, pnl: operation.pnl, resultRoePercent: operation.resultRoePercent, limited: false };
      if (operation.limited) return { status: rawStatus, rawStatus, pnl: operation.pnl, resultRoePercent: operation.resultRoePercent, limited: true };
      const limitedPnl = -(trackerLossLimitAnalysis.limit / 100 / Math.max(1, operation.leverage)) * operation.notional - tradingCosts('binance', operation.notional).total;
      return { status: rawStatus, rawStatus, pnl: limitedPnl, resultRoePercent: -trackerLossLimitAnalysis.limit, limited: true };
    }
    const crossedLimitedStop = trackerLossLimitEnabled && operation.minRoe.roePercent <= -trackerLossLimitAnalysis.limit;
    if (!crossedLimitedStop) return { status: rawStatus, rawStatus, pnl: operation.pnl, resultRoePercent: operation.resultRoePercent, limited: false };
    const grossLimitedPnl = -(trackerLossLimitAnalysis.limit / 100 / Math.max(1, operation.leverage)) * operation.notional;
    const pnl = grossLimitedPnl - tradingCosts('binance', operation.notional).total;
    return { status: rawStatus, rawStatus, pnl, resultRoePercent: -trackerLossLimitAnalysis.limit, limited: true };
  };
  const trackerDisplayedOutcomes = trackerClosedOperations.map(trackerAdjustedOutcome);
  const trackerBalanceAfterByOperationId = new Map<string, number>();
  let trackerDisplayedBalance = paperInitialBalance;
  trackerClosedOperations.forEach((operation, index) => {
    trackerDisplayedBalance += trackerDisplayedOutcomes[index].pnl;
    trackerBalanceAfterByOperationId.set(operation.id, trackerDisplayedBalance);
  });
  const averageLiveCandleVolatility = (operation: TrackerVirtualOperation) => {
    const closedBars = candleBarsRef.current.slice(0, -1).filter(bar => Number(bar.time) > operation.start.time);
    const ranges = closedBars.filter(bar => bar.open > 0).map(bar => (bar.high - bar.low) / bar.open * 100);
    return { percent: ranges.length ? ranges.reduce((sum, value) => sum + value, 0) / ranges.length : 0, count: ranges.length };
  };
  const backtestVisualDrawings: Drawing[] = (showTracker ? trackerVirtualOperations : []).filter(operation => !operation.closed || (operation.rawStatus ?? operation.status) === 'CLOSED - WIN' || (showTrackerFails && operation.status === 'CLOSED - FAILED')).map(operation => {
    const operationOutcome = operation.closed ? trackerDisplayedOutcomes[trackerClosedOperations.indexOf(operation)] : undefined;
    const showLimitedLevel = trackerLossLimitAnalysis.limit > 0 && (Boolean(operationOutcome?.limited) || !operation.closed);
    const limitedPrice = showLimitedLevel
      ? operation.start.price * (1 - (operation.side === 'long' ? 1 : -1) * trackerLossLimitAnalysis.limit / Math.max(1, operation.leverage) / 100)
      : undefined;
    const operationEndTime = !operation.closed ? (activeTrackerMark?.time ?? operation.end.time) : operation.end.time + 60;
    const liveVolatility = !operation.closed ? averageLiveCandleVolatility(operation) : null;
    return ({
    id: operation.id,
    symbol,
    type: operation.side,
    paper: false,
    backtest: operation.closed,
    trackerLive: !operation.closed,
    closed: operation.closed,
    closeReason: operation.closeReason,
    status: operation.status as Drawing['status'],
    // Tracker entries fill at the signal candle close. Candle timestamps are
    // opens, so draw the position from the next 1m candle boundary; otherwise
    // the signal candle's pre-entry wick appears to belong to this operation.
    start: { time: (operation.start.time + 60) as UTCTimestamp, price: operation.start.price },
    end: !operation.closed
      ? { time: (activeTrackerMark?.time ?? operation.end.time) as UTCTimestamp, price: activeTrackerMark?.price ?? operation.end.price }
      : { time: (operation.end.time + 60) as UTCTimestamp, price: operation.end.price },
    limitedStop: limitedPrice != null ? { time: operationEndTime as UTCTimestamp, price: limitedPrice } : undefined,
    limitedStopRoePercent: showLimitedLevel ? trackerLossLimitAnalysis.limit : undefined,
    stop: { time: operation.end.time as UTCTimestamp, price: trackerLivePriceOverride?.symbol === symbol && trackerLivePriceOverride.operationId === operation.id ? trackerLivePriceOverride.stopPrice ?? operation.stop.price : operation.stop.price },
    target: { time: operation.end.time as UTCTimestamp, price: trackerLivePriceOverride?.symbol === symbol && trackerLivePriceOverride.operationId === operation.id ? trackerLivePriceOverride.targetPrice ?? operation.target.price : operation.target.price },
    pnl: operationOutcome?.pnl ?? (!operation.closed && operation.start.price > 0
      ? ((activeTrackerMark?.price ?? operation.end.price) - operation.start.price) / operation.start.price * (operation.side === 'long' ? 1 : -1) * operation.notional
      : operation.pnl),
    notional: operation.notional,
    leverage: operation.leverage,
    fees: operation.fees ?? tradingCosts('binance', operation.notional).total,
    balanceAfter: operation.closed ? trackerBalanceAfterByOperationId.get(operation.id) : operation.balanceAfter,
    limited: operationOutcome?.limited ?? operation.limited,
    resultRoePercent: operationOutcome?.resultRoePercent ?? operation.resultRoePercent,
    bodyAveragePercentAtOpen: operation.bodyAveragePercentAtOpen,
    bodyAveragePercentAtClose: operation.bodyAveragePercentAtClose,
    finalTargetPercent: operation.finalTargetPercent,
    finalTargetRoePercent: operation.finalTargetRoePercent,
    averageCandleVolatilityPercent: liveVolatility?.percent,
    averageCandleVolatilityCount: liveVolatility?.count,
    maxRoe: operation.maxRoe,
    realMaxRoe: operation.realMaxRoe,
    minRoe: operation.minRoe,
    realMinRoe: operation.realMinRoe,
  });
  });
  const trackerLayerDrawings = [...backtestVisualDrawings, ...manualTrackerDrawings, ...calibrationStudyDrawings, ...forwardStudyDrawings];
  const trackerContextMirrorDrawings: Drawing[] = trackerLayerDrawings.map(drawing => ({
    ...drawing,
    id: `context-mirror-${drawing.id ?? 'operation'}`,
    chart: 'context',
    contextMirror: true,
    contextSourceIntervalSeconds: 60,
  }));
  const renderOhlcOverlay = (hover: OhlcHover | null) => hover ? <div className="chart-ohlc-overlay" aria-label="Datos OHLC de la vela seleccionada"><span className="chart-ohlc-time">{chartTimeLabel(hover.time, timezone, true)}</span><span>O <b>{formatPaperPrice(hover.open)}</b></span><span>H <b className="chart-ohlc-high">{formatPaperPrice(hover.high)}</b></span><span>L <b className="chart-ohlc-low">{formatPaperPrice(hover.low)}</b></span><span>C <b>{formatPaperPrice(hover.close)}</b></span></div> : null;
  const chartStageView = <div ref={chartStage} className={`chart-stage ${tool ? 'drawing-mode' : ''}`} onPointerDownCapture={startDrawing} onPointerMoveCapture={updateDrawing} onPointerUpCapture={event => { if (!(event.target as Element).closest('.manual-forward-cut-handle')) finishDrawingAndCapture(event, 'entry'); }} onPointerCancelCapture={event => { if ((event.target as Element).closest('.manual-forward-cut-handle')) return; setDrawingStart(null); setDrawingEnd(null); setMoveStart(null); panStartRef.current = null; setResizeStart(null); setLassoStart(null); setLassoEnd(null); }}><div className="chart-viewport-snapshot" aria-label="Snapshot del viewport de entrada">X {entryViewportSnapshot.bars} · Futuro {entryViewportSnapshot.futureBars} · Y− {entryViewportSnapshot.yBelow}% · Y+ {entryViewportSnapshot.yAbove}%</div>
    {pendingBinanceTp && <div className="binance-tp-confirm" role="status"><span>Nuevo TP {pendingBinanceTp.symbol}: {formatPaperPrice(pendingBinanceTp.price)}</span><button type="button" onClick={() => void confirmBinanceTakeProfit()}>Confirmar TP</button><button type="button" onClick={() => { pendingBinanceTpRef.current = null; setPendingBinanceTp(null); }} aria-label="Cancelar cambio de TP">Cancelar</button></div>}{renderOhlcOverlay(entryOhlcHover)}
    <div ref={chartContainer} className="candlestick-chart" /><svg className="drawing-overlay" viewBox={`0 0 ${stageSize.width} ${stageSize.height}`} preserveAspectRatio="none">{renderSessionIndicator()}{renderInterestMarkers()}{renderPriceLineHitAreas('entry')}{[...drawings, ...productionDrawings, ...trackerLayerDrawings].map((drawing, index) => (!drawing.paper || !drawing.closed || drawing.id === visibleClosedId) && (!drawing.paper || !drawing.symbol || drawing.symbol === symbol) && (drawing.chart !== 'context' || drawing.paper) ? renderDrawing(drawing, index, 'entry') : null)}{tool && tool !== 'pan' && drawingStart && drawingEnd && drawingCanvas === 'entry' && renderDrawing({ type: tool, chart: 'entry', start: drawingStart, end: drawingEnd }, 'preview', 'entry')}{lassoStart && lassoEnd && drawingCanvas === 'entry' && <rect x={Math.min(lassoStart.x, lassoEnd.x)} y={Math.min(lassoStart.y, lassoEnd.y)} width={Math.abs(lassoStart.x - lassoEnd.x)} height={Math.abs(lassoStart.y - lassoEnd.y)} className="selection-lasso" />}{showManualTracker && broker === 'binance' && !replayState.active && manualForwardClosedBars.length > manualTrackerEffectivePeriod && <ManualForwardCutIndicator bars={manualForwardClosedBars} startIndex={manualForwardStartIndex} cutIndex={committedManualForwardCutIndex} lastIndex={lastManualForwardIndex} minimumStartIndex={manualForwardMinimumStartIndex} minimumSegmentBars={manualForwardMinSegmentBars} width={stageSize.width} height={stageSize.height} barSpacing={Number(chartRef.current?.timeScale().options().barSpacing) || 5} indexAtClientX={manualForwardIndexAtClientX} timeToCoordinate={manualForwardTimeToCoordinate} onCommit={commitManualForwardMarker} onReset={resetManualForwardMarker} />}</svg><div className="chart-bottom-controls"><span className="timezone-icon" aria-hidden="true">◷</span><select className="timezone-select" value={timezone} onChange={event => setTimezone(event.target.value)} aria-label="Zona horaria">{TIMEZONES.map(([label, value]) => <option key={value} value={value}>{label}</option>)}</select></div>
    <div className="floating-order-buttons" aria-label="Abrir operación simulada"><button className="open-long-button" disabled={!paperReady || (broker === 'binance' && scannerTargetPercent == null)} onClick={() => void openSimulatedPosition('long')}>▲ <span>Abrir Long</span><small>{binancePreview.find(preview => preview.side === 'LONG') ? `SL -${binanceStopPercent.toFixed(2)}% · TP +${binancePreview.find(preview => preview.side === 'LONG')!.targetPercent.toFixed(2)}% · N ${binancePreview.find(preview => preview.side === 'LONG')!.notional.toFixed(2)} · M ${binancePreview.find(preview => preview.side === 'LONG')!.margin.toFixed(4)} · ${binancePreview.find(preview => preview.side === 'LONG')!.leverage}x` : labRecommendations ? `${labRecommendations.long.label} · R:R ${labRecommendations.long.rr.toFixed(2)}:1` : 'Calculando recomendación…'}</small></button><button className="open-short-button" disabled={!paperReady || (broker === 'binance' && scannerTargetPercent == null)} onClick={() => void openSimulatedPosition('short')}>▼ <span>Abrir Short</span><small>{binancePreview.find(preview => preview.side === 'SHORT') ? `SL -${binanceStopPercent.toFixed(2)}% · TP +${binancePreview.find(preview => preview.side === 'SHORT')!.targetPercent.toFixed(2)}% · N ${binancePreview.find(preview => preview.side === 'SHORT')!.notional.toFixed(2)} · M ${binancePreview.find(preview => preview.side === 'SHORT')!.margin.toFixed(4)} · ${binancePreview.find(preview => preview.side === 'SHORT')!.leverage}x` : labRecommendations ? `${labRecommendations.short.label} · R:R ${labRecommendations.short.rr.toFixed(2)}:1` : 'Calculando recomendación…'}</small></button></div>
  </div>;

  const avatarLabel = (auth.identity?.name ?? auth.identity?.email ?? 'U').slice(0, 1).toUpperCase();
  const profileButton = <><button className="profile-avatar" onClick={() => setShowProfile(true)} aria-label="Abrir perfil" title="Perfil">{avatarLabel}</button>{showIndicatorSettings && <IndicatorSettingsModal showSessions={showSessions} showSevenAmMarkers={showSevenAmMarkers} showRsi={showRsi} showSsl={showSsl} showTracker={showTracker} showManualTracker={showManualTracker} showWickExtensions={showWickExtensions} showMaeMfeStudy={showMaeMfeStudy} showBalances={showBalancesPanel} showBinanceAccount={showBinanceAccountPanel} showCTraderAccount={showCTraderAccountPanel} rsiPeriod={rsiPeriod} rsiLowBand={rsiLowBand} rsiHighBand={rsiHighBand} sslPeriod={sslPeriod} trackerPeriod={trackerPeriod} wickPeriod={wickPeriod} wickDisplayPeriod={wickDisplayPeriod} wickMultiplier={wickMultiplier} onClose={() => setShowIndicatorSettings(false)} onSessions={() => setShowSessions(value => !value)} onSevenAmMarkers={() => setShowSevenAmMarkers(value => !value)} onRsi={() => setShowRsi(value => !value)} onSsl={() => setShowSslPreference(value => !value)} onTracker={() => toggleTrackerMode('normal')} onManualTracker={() => toggleTrackerMode('manual')} onWickExtensions={() => setShowWickExtensions(value => !value)} onMaeMfeStudy={() => setShowMaeMfeStudy(value => !value)} onBalances={() => setShowBalancesPanel(value => !value)} onBinanceAccount={() => setShowBinanceAccountPanel(value => !value)} onCTraderAccount={() => setShowCTraderAccountPanel(value => !value)} onRsiPeriod={setRsiPeriod} onRsiLowBand={setRsiLowBand} onRsiHighBand={setRsiHighBand} onSslPeriod={setSslPeriod} onTrackerPeriod={setTrackerPeriod} onWickPeriod={setWickPeriod} onWickDisplayPeriod={setWickDisplayPeriod} onWickMultiplier={setWickMultiplier} />}</>;
  const labButton = <button className="indicator-bar-button" onClick={() => setShowIndicatorSettings(true)} aria-label="Configurar indicadores" title="Indicadores">◌</button>;
  const riskEngineButton = <button className="indicator-bar-button" onClick={() => setShowRiskEngine(true)} aria-label="Abrir Risk Engine" title="Risk Engine">⚖</button>;
  const pnlCalendarButton = <button className="indicator-bar-button" onClick={() => setShowPnlCalendar(true)} aria-label="Abrir calendario PNL" title="Calendario PNL">▦</button>;
  const eventMarkersButton = <><button className={`indicator-bar-button ${chartEventRules.some(event => event.symbol === symbol) ? 'indicator-toggle-active' : ''}`} onClick={() => setShowEventMarkers(true)} aria-label="Abrir eventos condicionales" title="Eventos condicionales">✦</button><button className={`indicator-bar-button ${chartEventsPaused ? 'event-rules-paused' : ''}`} onClick={() => setChartEventsPaused(value => !value)} aria-pressed={chartEventsPaused} aria-label={chartEventsPaused ? 'Mostrar recomendaciones' : 'Ocultar recomendaciones'} title={chartEventsPaused ? 'Mostrar recomendaciones' : 'Ocultar recomendaciones'}>{chartEventsPaused ? '▶' : '✕'}</button></>;
  const productionPreviewData = binancePreview.find(preview => preview.side === 'LONG');
  const riskPreviewBalance = riskBalanceForSizing;
  const toggleProductionWorker = async () => {
    if (productionWorkerBusy) return;
    setProductionWorkerBusy(true);
    setProductionWorkerError('');
    const headers = { ...(auth.accessToken ? { Authorization: `Bearer ${auth.accessToken}` } : {}), 'Content-Type': 'application/json' };
    try {
      if (productionWorkerRunning) {
        const activeSymbol = productionWorkerStatus?.symbol ?? symbol;
        const response = await fetch(`${apiUrl}/trading/production/workers/${encodeURIComponent(activeSymbol)}`, { method: 'DELETE', headers, credentials: 'include' });
        if (!response.ok) throw new Error((await response.json() as { detail?: string }).detail ?? 'No se pudo detener el worker.');
        const stopped = await response.json() as ProductionWorkerView;
        setProductionWorkerRunning(false);
        setProductionWorkerStatus(stopped);
        setExecutionMode('paper');
        return;
      }
      const mode = binanceProductionAvailable ? 'live' : 'paper';
      if (mode === 'live' && !window.confirm('Producción enviará órdenes reales a Binance. ¿Continuar?')) return;
      if (scannerTargetPercent == null) throw new Error(`Espera a que el scanner calcule el TP de ${symbol} antes de iniciar el worker.`);
      const response = await fetch(`${apiUrl}/trading/production/workers`, { method: 'POST', headers, credentials: 'include', body: JSON.stringify({ symbol, mode, interval: '1m', tracker_period: trackerPeriod, stop_percent: binanceStopPercent, target_percent: scannerTargetPercent, quantity: productionPreviewData?.quantity ?? 0, risk_percent: activeRiskPercent, leverage: productionPreviewData?.leverage ?? 1, initial_balance: riskPreviewBalance, confirmed: mode === 'live' }) });
      if (!response.ok) throw new Error((await response.json() as { detail?: string }).detail ?? 'No se pudo iniciar el worker de producción.');
      const started = await response.json() as ProductionWorkerView;
      setProductionWorkerStatus(started);
      setProductionWorkerRunning(Boolean(started.running));
      setExecutionMode(mode === 'live' ? 'production' : 'paper');
    } catch (error) {
      setProductionWorkerError(error instanceof Error ? error.message : 'No se pudo cambiar el modo de ejecución.');
    } finally {
      setProductionWorkerBusy(false);
    }
  };
  const workerControlTitle = productionWorkerRunning
    ? `Detener ${productionWorkerStatus?.symbol ?? symbol} · ${productionWorkerStatus?.status ?? 'RUNNING'} · cola ${productionWorkerStatus?.queue_depth ?? 0} · p95 ${productionWorkerStatus?.p95_event_latency_ms ?? '—'} ms${productionWorkerStatus?.last_error ? ` · ${productionWorkerStatus.last_error}` : ''}`
    : scannerTargetPercent == null ? `Esperando el TP de ${symbol}` : binanceProductionAvailable ? 'Iniciar Producción' : 'Iniciar Paper';
  const workerControlChip = broker === 'binance' ? <div className={`tracker-worker-control ${productionWorkerRunning ? 'tracker-worker-control-running' : ''}`} role="group" aria-label="Control del worker">
    <div className="tracker-worker-control-status" role="status" aria-live="polite">
      <span className="tracker-worker-status-light" aria-hidden="true" />
      <span><small>{productionWorkerBusy ? 'ACTUALIZANDO WORKER' : productionWorkerRunning ? `WORKER ${productionWorkerStatus?.status ?? 'ACTIVO'}` : 'WORKER DETENIDO'}</small><b>{productionWorkerRunning ? `${productionWorkerStatus?.symbol ?? symbol} · ${(productionWorkerStatus?.mode ?? 'paper').toUpperCase()}` : `${symbol} · LISTO PARA INICIAR`}</b></span>
    </div>
    <button type="button" className={`tracker-worker-action ${productionWorkerRunning ? 'tracker-worker-action-stop' : 'tracker-worker-action-play'}`} onClick={() => void toggleProductionWorker()} disabled={productionWorkerBusy || (!productionWorkerRunning && scannerTargetPercent == null)} aria-label={productionWorkerBusy ? 'Actualizando worker' : productionWorkerRunning ? `Detener worker ${productionWorkerStatus?.symbol ?? symbol}` : `Iniciar worker ${symbol}`} aria-pressed={productionWorkerRunning} title={workerControlTitle}>
      <span aria-hidden="true">{productionWorkerRunning ? '■' : '▶'}</span><b>{productionWorkerBusy ? 'ESPERA…' : productionWorkerRunning ? 'DETENER' : 'INICIAR'}</b>
    </button>
  </div> : null;
  const latestWorkerLog = productionWorkerLogs[0];
  const workerLogSymbol = productionWorkerStatus?.symbol ?? latestWorkerLog?.symbol ?? symbol;
  const symbolWorkerLogs = productionWorkerLogs.filter(entry => (entry.symbol ?? workerLogSymbol) === workerLogSymbol);
  const latestSymbolWorkerLog = symbolWorkerLogs[0];
  const latestSymbolMetrics = symbolWorkerLogs.find(entry => entry.metrics)?.metrics;
  const workerMetrics = productionWorkerRunning ? productionWorkerStatus : latestSymbolMetrics;
  const latestWorkerError = productionWorkerStatus?.last_error ?? symbolWorkerLogs.find(entry => entry.level.toUpperCase() === 'ERROR')?.message;
  const workerVisibleStatus = productionWorkerRunning
    ? productionWorkerStatus?.status ?? 'RUNNING'
    : latestSymbolWorkerLog?.event === 'WORKER_STOPPED' ? 'DETENIDO'
      : latestSymbolWorkerLog?.event === 'LEASE_LOST' ? 'LEASE PERDIDO'
        : latestSymbolWorkerLog?.level.toUpperCase() === 'ERROR' ? 'ERROR'
          : 'SIN SESIÓN ACTIVA';
  const workerMetric = (value: number | null | undefined, suffix = '') => value == null ? '—' : `${value}${suffix}`;
  const workerLogPanel = broker === 'binance' ? <section className="worker-log-panel" aria-label="Estado, métricas y eventos del worker">
    <header className="worker-log-header"><div><small>WORKER · {workerVisibleStatus}</small><strong>{workerLogSymbol} · {productionWorkerRunning ? (productionWorkerStatus?.mode ?? 'paper').toUpperCase() : 'LISTO PARA INICIAR'}</strong><span>{productionWorkerRunning ? 'Seguimiento en vivo · control persistente' : 'Arranque, errores y recuperación · historial por símbolo'}</span></div><div className="worker-log-header-actions"><em>{productionWorkerLogs.length} eventos recientes</em>{workerControlChip}</div></header>
    {latestWorkerError && <div className="worker-log-alert"><b>ÚLTIMO ERROR</b><span>{latestWorkerError}</span></div>}
    <div className="worker-runtime-metrics" aria-label="Métricas recientes del worker">
      <div><small>VELAS PROCESADAS</small><strong>{workerMetrics ? `${workerMetrics.events_processed ?? 0} / ${workerMetrics.events_received ?? 0}` : '—'}</strong></div>
      <div><small>VELAS EN VENTANA</small><strong>{workerMetric(workerMetrics?.bars)}</strong></div>
      <div><small>PRECIO COMPARTIDO</small><strong>{workerMetrics?.latest_price_source === 'mark-price-stream' ? 'BINANCE MARK · WS' : workerMetrics?.latest_price_source ?? '—'}</strong></div>
      <div><small>EDAD DEL PRECIO</small><strong className={(workerMetrics?.latest_price_age_ms ?? 0) > 5_000 ? 'worker-log-level-error' : ''}>{workerMetric(workerMetrics?.latest_price_age_ms, ' ms')}</strong></div>
      <div><small>LATENCIA ÚLTIMA</small><strong>{workerMetric(workerMetrics?.last_event_latency_ms, ' ms')}</strong></div>
      <div><small>LATENCIA P50</small><strong>{workerMetric(workerMetrics?.p50_event_latency_ms, ' ms')}</strong></div>
      <div><small>LATENCIA P95</small><strong>{workerMetric(workerMetrics?.p95_event_latency_ms, ' ms')}</strong></div>
      <div><small>LATENCIA MÁXIMA</small><strong>{workerMetric(workerMetrics?.max_event_latency_ms, ' ms')}</strong></div>
      <div><small>COLA ACTUAL</small><strong>{workerMetric(workerMetrics?.queue_depth)}</strong></div>
      <div><small>DUPLICADAS</small><strong>{workerMetric(workerMetrics?.duplicate_events)}</strong></div>
      <div><small>DESBORDES</small><strong className={(workerMetrics?.queue_overflows ?? 0) > 0 ? 'worker-log-level-error' : ''}>{workerMetric(workerMetrics?.queue_overflows)}</strong></div>
      <div><small>ÚLTIMA VELA</small><strong>{workerMetrics?.last_bar_time == null ? '—' : new Date(workerMetrics.last_bar_time * 1000).toLocaleString('es-MX', { timeZone: timezone, dateStyle: 'short', timeStyle: 'short' })}</strong></div>
    </div>
    <div className="worker-log-entries">{productionWorkerLogs.length ? productionWorkerLogs.slice(0, 10).map(entry => <article className={`worker-log-entry worker-log-level-${entry.level.toLowerCase()}`} key={entry.id}><time>{new Date(entry.time).toLocaleString('es-MX', { timeZone: timezone, dateStyle: 'short', timeStyle: 'medium' })}</time><b>{entry.level}</b><code>{entry.event}</code><strong>{entry.symbol ?? '—'}</strong><span>{entry.message}</span></article>) : <p>Sin eventos registrados. El inicio, estado, errores y recuperaciones aparecerán aquí.</p>}</div>
  </section> : null;
  const previewControls = <div className="parameter-card-actions"><button type="button" className={`binance-sizing-toggle ${binanceSizingMode === 'maximum' ? 'binance-sizing-maximum' : ''}`} onClick={() => setBinanceSizingMode(current => { const next = current === 'minimum' ? 'maximum' : 'minimum'; localStorage.setItem('helloworld-binance-sizing-mode', next); return next; })} aria-label="Cambiar modo de sizing Binance" title="Alternar modo mínimo/máximo">{binanceSizingMode === 'minimum' ? 'MÍN' : 'MÁX'}</button></div>;
  const productionPositionLabel = productionPositions.length > 0
    ? productionPositions.map(position => {
      const pnl = Number(position.unrealized_pnl ?? 0);
      const side = Number(position.quantity ?? 0) >= 0 ? 'LONG' : 'SHORT';
      return `${position.symbol ?? '—'} ${side} · PNL ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} USDT`;
    }).join(' · ')
    : '';
  const scannerProfileStage = scannerProfiling.stages[0];
  const scannerProfilingLabel = scannerAnalysisProgress.total > 0
    ? activeMarketLoading
      ? `SCANNER · ${scannerAnalysisProgress.phase ?? 'ANALIZANDO'} ${scannerAnalysisProgress.completed}/${scannerAnalysisProgress.total}${scannerAnalysisProgress.currentSymbol ? ` · ${scannerAnalysisProgress.currentSymbol}` : ''}`
      : `ANÁLISIS ${scannerAnalysisProgress.completed}/${scannerAnalysisProgress.total} · ${scannerProfileStage ? `${scannerProfileStage.stage} ${scannerProfileStage.lastMs.toFixed(0)}ms` : 'midiendo…'}`
    : scannerProfileStage ? `${scannerProfileStage.stage} ${scannerProfileStage.lastMs.toFixed(0)}ms` : 'PROFILING listo';
  const scannerRowsForTable = [...scannerCardSymbols].map(candidate => ({ candidate, analysis: scannerAnalysisBySymbol[candidate.symbol] })).sort((left, right) => {
    const leftValue = left.analysis?.[scannerSort.key];
    const rightValue = right.analysis?.[scannerSort.key];
    if (leftValue == null) return rightValue == null ? left.candidate.symbol.localeCompare(right.candidate.symbol) : 1;
    if (rightValue == null) return -1;
    const difference = (leftValue - rightValue) * (scannerSort.direction === 'desc' ? -1 : 1);
    return difference || left.candidate.symbol.localeCompare(right.candidate.symbol);
  });
  const appliedScannerAnalysis = scannerRowsForTable.find(row => row.analysis?.snapshot_hours != null)?.analysis;
  const scannerTableSnapshotHours = appliedScannerAnalysis?.snapshot_hours ?? scannerWindowHours;
  const scannerTableEvaluationHours = appliedScannerAnalysis?.evaluation_hours ?? scannerWindowHours;
  const scannerTotals = scannerRowsForTable.reduce((totals, row) => {
    if (row.analysis?.last_bar_time == null) return totals;
    totals.operations += row.analysis.operations;
    totals.wins += row.analysis.wins;
    totals.losses += row.analysis.losses;
    return totals;
  }, { operations: 0, wins: 0, losses: 0 });
  const scannerNetResult = scannerRowsForTable.reduce((total, row) => {
    if (row.analysis?.last_bar_time == null || row.analysis.final_result_usdt == null) return total;
    total.value += row.analysis.final_result_usdt;
    total.snapshot += row.analysis.snapshot_final_result_usdt ?? row.analysis.snapshot?.final_result_usdt ?? 0;
    total.symbols += 1;
    return total;
  }, { value: 0, snapshot: 0, symbols: 0 });
  const toggleScannerSort = (key: ScannerSortKey) => setScannerSort(current => ({ key, direction: current.key === key && current.direction === 'desc' ? 'asc' : 'desc' }));
  const scannerSortButton = (label: string, key: ScannerSortKey) => <button type="button" onClick={() => toggleScannerSort(key)} aria-label={`Ordenar por ${label} ${scannerSort.key === key && scannerSort.direction === 'desc' ? 'ascendente' : 'descendente'}`}>{label}{scannerSort.key === key ? scannerSort.direction === 'desc' ? ' ↓' : ' ↑' : ''}</button>;
  const scannerSnapshotTimeLabel = scannerLastScannedAt == null ? 'sin snapshot' : new Date(scannerLastScannedAt * 1000).toLocaleTimeString('es-MX', { timeZone: timezone, hour: '2-digit', minute: '2-digit' });
  const scannerLastScanTitle = scannerLastScannedAt == null
    ? 'Aún no hay un scan guardado'
    : `Último scan completado: ${new Date(scannerLastScannedAt * 1000).toLocaleString('es-MX', { timeZone: timezone, dateStyle: 'medium', timeStyle: 'medium' })} · ${timezone}`;
  const scannerCardsByResult = [...scannerCardSymbols].sort((left, right) => {
    const leftResult = scannerAnalysisBySymbol[left.symbol]?.forward_final_result_usdt ?? scannerAnalysisBySymbol[left.symbol]?.final_result_usdt;
    const rightResult = scannerAnalysisBySymbol[right.symbol]?.forward_final_result_usdt ?? scannerAnalysisBySymbol[right.symbol]?.final_result_usdt;
    if (leftResult == null) return rightResult == null ? right.variation_sum_pct - left.variation_sum_pct : 1;
    if (rightResult == null) return -1;
    return rightResult - leftResult || left.symbol.localeCompare(right.symbol);
  });
  useEffect(() => {
    for (const [candidateSymbol, result] of Object.entries(manualScannerResultsBySymbol)) {
      if (!result || result.source !== 'MANUAL') continue;
      void cacheAnalysis(`manual-scanner-result-v2:${candidateSymbol}`, { result });
    }
  }, [manualScannerResultsBySymbol]);
  const manualScannerCardsByResult = [...activeMarketSymbols].sort((left, right) => {
    const leftResult = manualScannerResultsBySymbol[left.symbol]?.maxPnl;
    const rightResult = manualScannerResultsBySymbol[right.symbol]?.maxPnl;
    if (leftResult == null) return rightResult == null ? right.variation_sum_pct - left.variation_sum_pct : 1;
    if (rightResult == null) return -1;
    return rightResult - leftResult || left.symbol.localeCompare(right.symbol);
  });
  const manualScannerChipProfit = manualScannerCardsByResult.reduce((total, candidate) => {
    const result = manualScannerResultsBySymbol[candidate.symbol]?.maxPnl;
    if (result == null || !Number.isFinite(result)) return total;
    total.value += result;
    total.count += 1;
    return total;
  }, { value: 0, count: 0 });
  const manualScannerDataReady = (manualScanModeActive != null && scannerAnalysisProgress.phase === 'COMPLETADO') || (
    manualScannerChipProfit.count > 0 && (
      Object.values(manualCombinedScanResultsBySymbol).some(result => result.calibrationOperations > 0)
      || Object.keys(manualScannerCachedResultsBySymbol).length > 0
    )
  );
  const scannerResultsTable = showTracker && broker === 'binance' ? <details className="scanner-results-panel"><summary>Scan compartido · SNAPSHOT {scannerTableSnapshotHours}H / FORWARD {scannerTableEvaluationHours}H · {scannerSnapshotFreshness} · {scannerSnapshotTimeLabel} · {scannerRowsForTable.length} símbolos · FWD {scannerTotals.operations} ops / {scannerTotals.wins} wins / {scannerTotals.losses} losses</summary><div className="scanner-results-scroll"><table className="scanner-results-table"><thead><tr><th>Símbolo</th><th>Estado</th><th>{scannerSortButton('TP snapshot', 'tp_optimal_percent')}</th><th>{scannerSortButton('Ops snapshot', 'operations')}</th><th>{scannerSortButton('USD snapshot', 'snapshot_final_result_usdt')}</th><th>{scannerSortButton('Ops forward', 'forward_operations' as ScannerSortKey)}</th><th>W / L forward</th><th>{scannerSortButton('USD forward', 'final_result_usdt')}</th></tr></thead><tbody>{scannerRowsForTable.map(({ candidate, analysis }) => { const snapshotPnl = analysis?.snapshot_final_result_usdt ?? analysis?.snapshot?.final_result_usdt; const forwardPnl = analysis?.forward_final_result_usdt ?? analysis?.final_result_usdt; return <tr key={candidate.symbol} className={candidate.symbol === symbol ? 'scanner-table-active' : ''}><td><button type="button" className="scanner-table-symbol" onClick={() => { setLabRecommendations(null); setSymbol(candidate.symbol); }}>{candidate.symbol}</button></td><td>{analysis?.status ?? (candidate.symbol === runningWorkerSymbol ? 'WORKER ACTIVO' : 'ANALYZING')}</td><td>{analysis?.tp_optimal_percent != null ? `${analysis.tp_optimal_percent.toFixed(2)}%` : '—'}</td><td>{analysis?.snapshot?.operations ?? analysis?.snapshot_operations ?? '—'}</td><td className={snapshotPnl != null ? snapshotPnl >= 0 ? 'scanner-table-positive' : 'scanner-table-negative' : ''}>{snapshotPnl != null ? `${snapshotPnl >= 0 ? '+' : ''}${snapshotPnl.toFixed(2)}` : '—'}</td><td>{analysis?.forward?.operations ?? analysis?.forward_operations ?? analysis?.operations ?? '—'}</td><td>{analysis?.forward ? `${analysis.forward.wins} / ${analysis.forward.losses}` : `${analysis?.wins ?? '—'} / ${analysis?.losses ?? '—'}`}</td><td className={forwardPnl != null ? forwardPnl >= 0 ? 'scanner-table-positive' : 'scanner-table-negative' : ''}>{forwardPnl != null ? `${forwardPnl >= 0 ? '+' : ''}${forwardPnl.toFixed(2)}` : '—'}</td></tr>; })}</tbody><tfoot><tr><th colSpan={2}>Totales</th><td colSpan={2}>Snapshot · {scannerNetResult.symbols} símbolos</td><td className={scannerNetResult.snapshot >= 0 ? 'scanner-table-positive' : 'scanner-table-negative'}>{scannerNetResult.symbols ? `${scannerNetResult.snapshot >= 0 ? '+' : ''}${scannerNetResult.snapshot.toFixed(2)}` : '—'}</td><td colSpan={2}>{activeMarketLoading ? 'Actualizando las ventanas…' : `${scannerAnalysisProgress.completed}/${scannerAnalysisProgress.total} analizados`}</td><td className={scannerNetResult.value >= 0 ? 'scanner-table-positive' : 'scanner-table-negative'}>{scannerNetResult.symbols ? `${scannerNetResult.value >= 0 ? '+' : ''}${scannerNetResult.value.toFixed(2)}` : '—'}</td></tr></tfoot></table></div></details> : null;
  const scannerStatusBar = showTracker && broker === 'binance' ? <div className="header-market-scanner" aria-label="Market scanner Binance"><div className="scanner-topline"><small className="scanner-profiling" title={`Tiempo total del ciclo: ${scannerProfiling.totalMs.toFixed(0)}ms`}>{scannerProfilingLabel}</small><label className="scanner-window-control"><span>VENTANA</span><select aria-label="Horas de cada ventana del scanner" value={scannerWindowHours} disabled={activeMarketLoading} onChange={event => setScannerWindowHours(Math.max(1, Math.min(8, Number(event.target.value) || 8)))}>{Array.from({ length: 8 }, (_, index) => index + 1).map(hours => <option key={hours} value={hours}>{hours}h</option>)}</select></label><button type="button" className="scanner-refresh-button" disabled={activeMarketLoading} aria-label="Volver a ejecutar el scan compartido" title="Ejecuta manualmente el snapshot y el forward; se publica para Telegram" onClick={() => { manualScanModeRef.current = null; setScannerRefreshRequest(value => value + 1); }}>{activeMarketLoading ? "ANALIZANDO" : "↻ SCAN"}</button><small className="scanner-last-scan" title={scannerLastScanTitle}>ÚLTIMO SCAN · {scannerSnapshotTimeLabel}</small>{runningWorkerSymbol && <small className="scanner-running-symbol" title={`Worker ${productionWorkerStatus?.mode ?? 'paper'} · ${productionWorkerStatus?.status ?? 'RUNNING'}`}>▶ WORKER · {runningWorkerSymbol}</small>}</div><article className={`scanner-total-card ${scannerNetResult.value >= 0 ? 'scanner-total-positive' : 'scanner-total-negative'}`} aria-label={`Resultado de snapshot y forward para ${scannerNetResult.symbols} símbolos`} title="Suma neta de resultados históricos; Snapshot es ajuste y Forward es evaluación con parámetros congelados. Excluye PNL flotante del worker"><small>SNAPSHOT · TOTAL</small><strong className={scannerNetResult.snapshot >= 0 ? 'scanner-metric-positive' : 'scanner-metric-negative'}>{scannerNetResult.symbols ? `${scannerNetResult.snapshot >= 0 ? '+' : ''}${scannerNetResult.snapshot.toFixed(2)}` : '—'} USDT</strong><small>FORWARD · TOTAL</small><strong className={scannerNetResult.value >= 0 ? 'scanner-metric-positive' : 'scanner-metric-negative'}>{scannerNetResult.symbols ? `${scannerNetResult.value >= 0 ? '+' : ''}${scannerNetResult.value.toFixed(2)}` : '—'} USDT</strong><em>{scannerNetResult.symbols}/{scannerRowsForTable.length} símbolos</em></article>{scannerCardsByResult.map(candidate => { const analysis = scannerAnalysisBySymbol[candidate.symbol]; const workerOnSymbol = runningWorkerSymbol === candidate.symbol.toUpperCase(); const activeParameters = workerOnSymbol && productionWorkerStatus?.adaptive_parameters ? { ...productionWorkerStatus.adaptive_parameters, source: 'WORKER' } : analysis?.active_parameters; const snapshotResult = analysis?.snapshot_final_result_usdt ?? analysis?.snapshot?.final_result_usdt ?? null; const forwardResult = analysis?.forward_final_result_usdt ?? analysis?.final_result_usdt ?? null; const resultClass = forwardResult == null ? '' : forwardResult > 0 ? 'scanner-result-positive' : forwardResult < 0 ? 'scanner-result-negative' : ''; const scannerTitle = analysis?.status === 'ERROR' ? `ERROR del scanner: no se pudo completar el análisis. Se reintentará en el próximo ciclo. ${analysis.error ?? ''}` : `SNAPSHOT ${snapshotResult == null ? '—' : `${snapshotResult >= 0 ? '+' : ''}${snapshotResult.toFixed(2)} USDT`} · FORWARD ${forwardResult == null ? '—' : `${forwardResult >= 0 ? '+' : ''}${forwardResult.toFixed(2)} USDT`} · TP ${analysis?.tp_optimal_percent?.toFixed(2) ?? '—'}% · MINROE ${analysis?.loss_limit_percent?.toFixed(2) ?? '—'}% · N ${activeParameters?.tracker_period ?? analysis?.tracker_period ?? trackerPeriod}${workerOnSymbol ? ` · WORKER ${activeParameters?.source ?? 'ACTIVO'} · v${activeParameters?.parameter_version ?? 0}` : ''}`; const windowMinutes = analysis?.bars ? Math.min(((analysis.snapshot_hours ?? WALK_FORWARD_SNAPSHOT_HOURS) + (analysis.evaluation_hours ?? WALK_FORWARD_EVALUATION_HOURS)) * 60, analysis.bars) : null; const windowLabel = windowMinutes == null ? '—' : `${Math.floor(windowMinutes / 60) ? `${Math.floor(windowMinutes / 60)}h` : ''}${windowMinutes % 60 ? `${windowMinutes % 60}m` : ''}` || '1m'; const windowTitle = `Ventanas contiguas: snapshot ${analysis?.snapshot_hours ?? WALK_FORWARD_SNAPSHOT_HOURS}h + forward ${analysis?.evaluation_hours ?? WALK_FORWARD_EVALUATION_HOURS}h`; return <article key={candidate.symbol} className={`header-market-item ${candidate.symbol === symbol ? 'active' : ''} ${resultClass} ${workerOnSymbol ? 'scanner-worker-active' : ''}`}><button type="button" className="header-market-main" title={scannerTitle} onClick={() => { setLabRecommendations(null); setSymbol(candidate.symbol); }}><b>{candidate.symbol}</b>{workerOnSymbol && <em className="scanner-worker-badge" aria-label="Worker ejecutando para este símbolo" title="Este símbolo tiene el worker activo">▶ RUNNING</em>}<small className="scanner-metrics"><i className={snapshotResult == null ? '' : snapshotResult >= 0 ? 'scanner-metric-positive' : 'scanner-metric-negative'} title="Resultado neto de la ventana de ajuste">SNAP {snapshotResult != null ? `${snapshotResult >= 0 ? '+' : ''}${snapshotResult.toFixed(2)}` : '—'} USD</i><i className={forwardResult == null ? '' : forwardResult >= 0 ? 'scanner-metric-positive' : 'scanner-metric-negative'} title="Resultado neto de evaluación con TP y SL limitado congelados">FWD {forwardResult != null ? `${forwardResult >= 0 ? '+' : ''}${forwardResult.toFixed(2)}` : '—'} USD</i><i title="Operaciones cerradas en el forward">FWD OPS {analysis?.forward?.operations ?? analysis?.forward_operations ?? analysis?.operations ?? '—'} · {analysis?.forward?.wins ?? analysis?.forward_wins ?? analysis?.wins ?? 0}W/{analysis?.forward?.losses ?? analysis?.forward_losses ?? analysis?.losses ?? 0}L</i><i title="Duración promedio de las operaciones forward">⌀ FWD {analysis?.forward?.average_duration_minutes != null ? `${analysis.forward.average_duration_minutes.toFixed(1)}m` : analysis?.average_duration_minutes != null ? `${analysis.average_duration_minutes.toFixed(1)}m` : '—'}</i><i title={windowTitle}>HISTORIAL {windowLabel}</i><i title="Balance máximo del forward">MAX BAL {analysis?.forward?.max_balance != null ? `${analysis.forward.max_balance.toFixed(2)} USDT` : analysis?.max_balance != null ? `${analysis.max_balance.toFixed(2)} USDT` : '—'}</i><i title="Balance mínimo del forward">MIN BAL {analysis?.forward?.min_balance != null ? `${analysis.forward.min_balance.toFixed(2)} USDT` : analysis?.min_balance != null ? `${analysis.min_balance.toFixed(2)} USDT` : '—'}</i></small></button></article>; })}</div> : null;
  const manualScanProgressDetails = `${scannerAnalysisProgress.phase ?? 'SCAN'} · ${scannerAnalysisProgress.completed}/${scannerAnalysisProgress.total}${scannerAnalysisProgress.currentSymbol ? ` · ${scannerAnalysisProgress.currentSymbol}` : ''}${scannerAnalysisProgress.completedSymbols?.length ? ` · CONTADOS: ${scannerAnalysisProgress.completedSymbols.join(', ')}` : ''}`;
  const manualScannerChips = showManualTracker && broker === 'binance' ? <div className="manual-scanner-status">
    <label className="manual-scanner-tp-control" title="Este TP fijo se aplicará a todos los símbolos en la siguiente ejecución de Scan Manual."><span>TP FIJO</span><div><input type="number" min="0.05" max="20" step="0.05" aria-label="TP fijo para Scan Manual en porcentaje" value={manualScannerFixedTargetDraft} onChange={event => setManualScannerFixedTargetDraft(event.target.value)} onBlur={commitManualScannerFixedTarget} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} /><b>%</b></div></label>
    <button type="button" className="manual-scanner-run" disabled={activeMarketLoading} aria-label={`Reescanear liquidez y ejecutar todos los símbolos con TP fijo de ${manualScannerFixedTargetPercent.toFixed(2)}%`} title={`Vuelve a consultar liquidez y calcula todos los símbolos con el mismo TP fijo de ${manualScannerFixedTargetPercent.toFixed(2)}%; no optimiza un TP por símbolo. ${manualScanProgressDetails}`} onClick={() => { const fixedTarget = normalizeManualScannerFixedTarget(manualScannerFixedTargetDraft); setManualScannerFixedTargetPercent(fixedTarget); setManualScannerFixedTargetDraft(fixedTarget.toFixed(2)); localStorage.setItem('helloworld-manual-scan-fixed-tp-percent', String(fixedTarget)); manualScanRequestedTargetRef.current = fixedTarget; manualScanModeRef.current = 'manual'; setScannerAnalysisProgress({ completed: 0, total: 0, phase: 'LIQUIDEZ', completedSymbols: [] }); setScannerRefreshRequest(value => value + 1); }}>{activeMarketLoading ? `${scannerAnalysisProgress.phase ?? 'SCAN'} ${scannerAnalysisProgress.completed}/${scannerAnalysisProgress.total}${scannerAnalysisProgress.currentSymbol ? ` · ${scannerAnalysisProgress.currentSymbol}` : ''}` : '↻ SCAN MANUAL'}</button>
    <button type="button" className={`manual-scanner-run manual-scanner-run-auto ${manualScannerDataReady ? 'has-scan-result' : ''}`} disabled={activeMarketLoading || !symbolHistoryReady || !committedManualForwardStartTime || !committedManualForwardCutTime} aria-label={manualScannerDataReady ? `Scan TP Back + Forward · suma de máximos ${manualScannerChipProfit.value >= 0 ? '+' : ''}${manualScannerChipProfit.value.toFixed(2)} USDT` : 'Optimizar TP Back de 8 horas y evaluar Forward desde cero'} title={`Recalcula todos los símbolos líquidos desde el estado inicial Back ${MANUAL_SCAN_INITIAL_BACK_HOURS}h y Forward 0h, anclado en la última vela cerrada. Después puedes arrastrar la frontera para estudiar otros cortes. ${manualScannerDataReady ? `Suma de máximos: ${manualScannerChipProfit.value >= 0 ? '+' : ''}${manualScannerChipProfit.value.toFixed(2)} USDT en ${manualScannerChipProfit.count} símbolos. ` : ''}${manualScanProgressDetails}`} onClick={() => { if (!symbolHistoryReady || !committedManualForwardStartTime || !committedManualForwardCutTime) return; const latestClosedCandleTime = Number(manualForwardClosedBars[manualForwardClosedBars.length - 1]?.time); const initialWindow = trailingManualScanWindow(latestClosedCandleTime, MANUAL_SCAN_INITIAL_BACK_HOURS); if (!initialWindow) return; setManualScanAppliedTargetPercent(null); localStorage.removeItem('helloworld-manual-scan-applied-tp-percent'); setScannerWindowHours(MANUAL_SCAN_INITIAL_BACK_HOURS); manualCombinedWindowRef.current = initialWindow; manualForwardFitRef.current = null; setManualForwardStartBySymbol(current => ({ ...current, [symbol]: initialWindow.startTime })); setManualForwardBoundaryBySymbol(current => ({ ...current, [symbol]: initialWindow.finishTime })); manualScanModeRef.current = 'combined'; setScannerAnalysisProgress({ completed: 0, total: 0, phase: 'LIQUIDEZ', completedSymbols: [] }); setScannerRefreshRequest(value => value + 1); }}>{activeMarketLoading ? `${scannerAnalysisProgress.phase ?? 'BACK/FWD'} ${scannerAnalysisProgress.completed}/${scannerAnalysisProgress.total}${scannerAnalysisProgress.currentSymbol ? ` · ${scannerAnalysisProgress.currentSymbol}` : ''}` : manualScannerDataReady ? <strong className="manual-scanner-scan-total">SUMA: {manualScannerChipProfit.value >= 0 ? '+' : ''}{manualScannerChipProfit.value.toFixed(2)} USDT</strong> : '✦ SCAN TP · BACK + FWD'}</button>
    <div className="manual-scanner-chips" aria-label="Resultados de Scan Manual por símbolo">{manualScannerCardsByResult.map(candidate => { const candidateSymbol = candidate.symbol; const result = manualScannerResultsBySymbol[candidateSymbol]; const combined = manualCombinedScanResultsBySymbol[candidateSymbol]; const counted = scannerAnalysisProgress.completedSymbols?.includes(candidateSymbol) ?? false; const processing = scannerAnalysisProgress.currentSymbol === candidateSymbol && activeMarketLoading; const resultClass = result == null ? '' : result.maxPnl > 0 ? 'manual-scanner-chip-positive' : result.maxPnl < 0 ? 'manual-scanner-chip-negative' : ''; const resultLabel = result == null ? combined?.status === 'NO_CALIBRATION_OPERATIONS' ? 'SIN OPS' : combined?.status === 'NOT_ENOUGH_HISTORY' ? 'VENTANA CORTA' : combined?.status === 'SCAN_ERROR' ? 'ERROR' : counted && !activeMarketLoading ? 'SIN OPS' : '—' : `MAX ${result.maxPnl >= 0 ? '+' : ''}${result.maxPnl.toFixed(2)} · BAL ${result.maxBalance.toFixed(2)} USDT`; const title = `${result == null ? combined?.status === 'NO_CALIBRATION_OPERATIONS' ? `${candidateSymbol} · Scan completado: no hubo operaciones cerradas en Back (${formatManualStudyDuration((combined.cutTime - combined.startTime) / 3600)}).` : combined?.status === 'NOT_ENOUGH_HISTORY' ? `${candidateSymbol} · La ventana Back es demasiado corta o quedó fuera del historial descargado.` : combined?.status === 'SCAN_ERROR' ? `${candidateSymbol} · Falló la descarga o el cálculo; revisa el mensaje de estado y vuelve a escanear.` : counted && !activeMarketLoading ? `${candidateSymbol} · Scan completado: no hubo operaciones cerradas en Back.` : `${candidateSymbol} · Ejecuta un scan para calcular sus resultados` : `${candidateSymbol} · TP ${result.targetPercent.toFixed(2)}% · MAX PNL ${result.maxPnl >= 0 ? '+' : ''}${result.maxPnl.toFixed(4)} USDT · BALANCE PICO ${result.maxBalance.toFixed(4)} USDT · Limited −${((result.lossLimitPercent ?? combined?.lossLimitPercent ?? 0) / Math.max(1, candidate.leverage ?? manualTrackerLeverage)).toFixed(3)}% precio · ${result.operations} ops (${result.wins}W/${result.losses}L) · ${result.bars} velas. Clic para ver estas operaciones en el gráfico.`}${counted ? ' · CONTABILIZADO' : ''}${processing ? ' · EN PROCESO' : ''}`; return <button key={candidateSymbol} type="button" className={`manual-scanner-chip ${candidateSymbol === symbol ? 'manual-scanner-chip-active' : ''} ${resultClass} ${counted ? 'manual-scanner-chip-counted' : ''} ${processing ? 'manual-scanner-chip-processing' : ''}`} aria-pressed={candidateSymbol === symbol} title={title} onClick={() => selectManualScannerSymbol(candidateSymbol)}><b>{candidateSymbol}</b><span>{resultLabel}</span>{counted && <em aria-label="Contabilizado">✓</em>}{processing && <em aria-label="En proceso">…</em>}</button>; })}</div>
  </div> : null;
  const manualTrackerStatusBar = showManualTracker ? manualScannerChips : null;
  const statusBarMessage = paperSyncError || binanceLeverageError || activeMarketError || productionWorkerError;
  const binanceReady = binanceOnline;
  const binanceStatusClass = binanceReady
    ? executionMode === 'production' ? 'broker-production-connected' : 'broker-paper-ready'
    : 'broker-not-ready';
  const replayEvaluationEnd = replayState.active ? Math.min(replayState.total - 1, replayState.start + WALK_FORWARD_EVALUATION_HOURS * 60) : -1;
  const replayControls = <div className={`replay-controls ${replayState.active ? 'replay-active' : ''}`} aria-label="Replay vela a vela">
    <button type="button" onClick={() => replayState.active ? setReplaySnapshot({ ...replayState, running: !replayState.running }) : startReplayFromBoundary()} disabled={replayState.active ? replayState.cursor >= replayEvaluationEnd : !symbolHistoryReady || !candleBarsRef.current.length} title={replayState.active ? 'Reproducir o pausar el replay' : 'Iniciar replay desde el corte temporal de la ventana'}>{replayState.running ? 'Ⅱ' : '▶'}</button>
    <button type="button" onClick={() => advanceReplay(-1)} disabled={!replayState.active || replayState.cursor <= replayState.start} title="Vela anterior">‹</button>
    <button type="button" onClick={() => advanceReplay(1)} disabled={!replayState.active || replayState.cursor >= replayEvaluationEnd} title="Siguiente vela de evaluación">›</button>
    <button type="button" onClick={stopReplay} disabled={!replayState.active} title="Salir de la validación">×</button>
    <small>{replayState.active ? `REPLAY ${replayState.cursor - replayState.start}/${replayEvaluationEnd - replayState.start} · 1M` : replayStartTime != null ? 'REPLAY · DESDE INICIO DE VENTANA' : 'REPLAY · LISTO'}</small>
  </div>;
  const desktopHeader = <div className="symbol-bar"><select className={`broker-select ${broker === 'binance' ? binanceStatusClass : ''}`} value={broker} onChange={event => { const next = event.target.value as 'binance' | 'ctrader'; setBroker(next); setSymbol(next === 'ctrader' ? 'AUDUSD' : 'BTCUSDT'); }} aria-label="Broker"><option value="binance">Binance</option><option value="ctrader">cTrader</option></select><select className="symbol-select" value={symbol} onChange={event => setSymbol(event.target.value)} aria-label="Símbolo">
    {selectableSymbols.map(option => <option key={option}>{option}</option>)}
  </select><select className="interval-select" value={interval} onChange={event => setInterval(event.target.value as typeof interval)} aria-label="Intervalo de contexto">{(['1s', '1m', '3m', '5m', '15m'] as const).map(value => <option key={value} value={value}>{value}</option>)}</select>{scannerStatusBar}{manualTrackerStatusBar}{broker === 'binance' && <>{productionPositionLabel && <span className={`production-position-summary ${productionPositions.some(position => Number(position.unrealized_pnl ?? 0) >= 0) ? 'production-profit' : 'production-loss'}`}>{productionPositionLabel}</span>}</>}{statusBarMessage && <span className="header-status-error" role="status" title={statusBarMessage}>⚠ {statusBarMessage}</span>}<div className="chart-tools" aria-label="Herramientas del gráfico">
    {labButton}{riskEngineButton}{pnlCalendarButton}{eventMarkersButton}<button className={`indicator-bar-button ${showHeikinAshi ? 'indicator-toggle-active' : ''}`} onClick={() => setShowHeikinAshi(value => !value)} aria-pressed={showHeikinAshi} aria-label="Alternar Heikin Ashi" title="Heikin Ashi">HA</button><button className={!tool ? 'tool-active' : ''} onClick={() => setTool(null)} aria-label="Seleccionar y navegar" title="Seleccionar y navegar">↖</button>
    {([['line', '╱', 'Línea'], ['ruler', '▥', 'Regla'], ['long', 'L', 'Long'], ['short', 'S', 'Short'], ['zoom', '⌗', 'Zoom lazo'], ['pan', '✋', 'Pan']] as const).map(([key, icon, label]) => <button key={key} className={tool === key ? 'tool-active' : ''} onClick={() => chooseTool(key)} aria-label={label} title={label}>{icon}</button>)}
    <button onClick={() => setDrawings(current => current.filter(drawing => drawing.paper))} aria-label="Borrar dibujos" title="Borrar dibujos">×</button>
  </div>{profileButton}{deploymentVersionBadge}{showRiskEngine && <RiskEngineModal onClose={() => setShowRiskEngine(false)} />}{showEventMarkers && <EventMarkersPanel activeSymbol={symbol} apiUrl={apiUrl} accessToken={auth.accessToken} rules={chartEventRules} occurrences={chartEventOccurrences} onChange={setChartEventRules} onDeleteOccurrence={id => setChartEventOccurrences(current => current.filter(event => event.id !== id))} onClose={() => setShowEventMarkers(false)} />}<button className="logout-button" onClick={() => void auth.logout()} aria-label="Cerrar sesión">Salir</button></div>;

  const parameterAnalysis = selectedScannerAnalysis;
  const liveAdaptiveParameters = productionWorkerRunning ? productionWorkerStatus?.adaptive_parameters : null;
  const parameterStatus = productionWorkerRunning
    ? productionWorkerStatus?.status === 'ERROR' || productionWorkerStatus?.status === 'DEGRADED' ? 'ERROR' : 'SINCRONIZADO'
    : replayState.active
      ? 'REPLAY'
      : trackerDetailStatus === 'error' && scannerTargetPercent == null
        ? 'ERROR'
        : parameterAnalysis?.status === 'STALE'
          ? 'DESACTUALIZADO'
          : scannerTargetPercent != null ? 'SINCRONIZADO' : '';
  const parameterLastBar = parameterAnalysis?.last_bar_time
    ? new Date(parameterAnalysis.last_bar_time * 1000).toLocaleTimeString('es-MX', { timeZone: timezone, hour: '2-digit', minute: '2-digit' })
    : '—';
  const sharedParameters = parameterAnalysis?.active_parameters;
  const effectiveTargetPercent = liveAdaptiveParameters?.target_percent ?? sharedParameters?.target_percent ?? scannerTargetPercent;
  const effectiveTrackerPeriod = liveAdaptiveParameters?.tracker_period ?? sharedParameters?.tracker_period ?? trackerPeriod;
  const effectiveStopPercent = liveAdaptiveParameters?.stop_percent ?? sharedParameters?.stop_percent ?? binanceStopPercent;
  const limitedStopRoePercent = liveAdaptiveParameters?.minroe_limit_percent ?? sharedParameters?.minroe_limit_percent ?? parameterAnalysis?.loss_limit_percent ?? null;
  const parameterSizingPreview = binancePreview[0] ?? null;
  const parameterCard = <aside className={`parameter-card parameter-card-${parameterStatus.toLowerCase()}`} aria-label={`Parámetros de control de ${symbol}`}>
    <div className="parameter-card-head">
      <div><span className="positions-kicker">PARÁMETROS · {symbol}</span><strong>{productionWorkerRunning ? `Worker ${productionWorkerStatus?.status ?? 'ACTIVO'} · ${productionWorkerStatus?.mode ?? 'paper'}` : 'Control del Tracker'}</strong></div>
      <div className="parameter-card-head-actions">{previewControls}{showTracker && <button type="button" className={`tracker-visibility-toggle ${showTrackerFails ? 'tracker-visibility-show-fails' : ''}`} onClick={() => setShowTrackerFails(value => !value)} aria-pressed={showTrackerFails} aria-label={showTrackerFails ? 'Mostrar solo operaciones Tracker ganadoras' : 'Mostrar operaciones Tracker ganadoras y perdedoras'} title={showTrackerFails ? 'WIN + FAIL · mostrar ganancias y pérdidas cerradas' : 'WIN ONLY · mostrar solo ganancias cerradas; las operaciones abiertas siguen visibles'}><svg className="tracker-filter-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h18l-7 8v5l-4 2v-7L3 5Z" /></svg><span>{showTrackerFails ? 'WIN + FAIL' : 'WIN ONLY'}</span></button>}{replayControls}<b role="status">{parameterStatus}</b></div>
    </div>
    <div className="parameter-card-grid">
      <div className="parameter-value parameter-value-tp"><small>{liveAdaptiveParameters ? 'TP ACTIVO · WORKER' : 'TP ÓPTIMO · TRACKER'}</small><strong>{effectiveTargetPercent != null ? `+${effectiveTargetPercent.toFixed(2)}%` : 'Calculando…'}</strong><em>{liveAdaptiveParameters ? `aplicado por el worker · v${productionWorkerStatus?.parameter_version ?? 0}` : parameterAnalysis?.tp_optimal_percent != null ? `ventana 8h · ${parameterAnalysis.bars}/480 velas · última ${parameterLastBar}` : `esperando análisis de ${symbol}`}</em></div>
      <div className="parameter-value parameter-value-limit"><small>SL LIMITADO · TRACKER</small><strong>{limitedStopRoePercent != null ? `−${Math.abs(limitedStopRoePercent).toFixed(2)}% ROE` : 'Calculando…'}</strong><em>{liveAdaptiveParameters ? 'umbral MINROE · worker recalibrado' : parameterAnalysis?.loss_limit_percent != null ? 'umbral MINROE histórico · ventana 8h' : 'esperando análisis Tracker'}</em></div>
      <div className="parameter-value parameter-value-sl"><small>{liveAdaptiveParameters ? 'SL CIERRE · WORKER' : 'SL CIERRE · PREVIEW'}</small><strong>−{effectiveStopPercent.toFixed(2)}%</strong><em>{liveAdaptiveParameters ? 'límite activo para Paper/Live' : 'límite de cierre para la operación'}</em></div>
      <div className="parameter-value parameter-value-risk"><small>LEVERAGE · RISK ENGINE</small><strong>{parameterSizingPreview ? `${parameterSizingPreview.leverage}x` : liveAdaptiveParameters ? `${liveAdaptiveParameters.leverage ?? 1}x` : 'Calculando…'}</strong><em>{binanceSizingMode === 'maximum' ? 'preview Máx' : 'preview Mín'} · riesgo {activeRiskPercent.toFixed(2)}%</em></div>
      <div className="parameter-value parameter-value-balance"><small>SALDO ACTUAL</small><strong>{riskBalanceForSizing.toFixed(2)} USDT</strong><em>{binanceOnline ? 'disponible en Binance' : 'equity Paper actual'}</em></div>
      <div className="parameter-value parameter-value-margin"><small>MARGIN</small><strong>{parameterSizingPreview ? `${parameterSizingPreview.margin.toFixed(2)} USDT` : '—'}</strong><em>{parameterSizingPreview ? `requerido · ${parameterSizingPreview.leverage}x` : 'esperando preview'}</em></div>
      <div className="parameter-value parameter-value-notional"><small>NOTIONAL</small><strong>{parameterSizingPreview ? `${parameterSizingPreview.notional.toFixed(2)} USDT` : '—'}</strong><em>{parameterSizingPreview ? `${parameterSizingPreview.quantity.toFixed(binanceRules?.quantity_precision ?? 6)} qty · tamaño calculado` : 'esperando precio y reglas'}</em></div>
      <label className={`parameter-value parameter-value-level parameter-value-period ${productionWorkerRunning ? 'parameter-value-period-locked' : ''}`}><small>N VELAS · TRACKER</small><input aria-label="N de velas del Tracker" type="number" min="4" max="20" step="1" title={productionWorkerRunning ? "El worker recalibra N automáticamente; deténlo para cambiar este valor." : "Configura N entre 4 y 20 velas."} value={productionWorkerRunning ? effectiveTrackerPeriod : trackerPeriodDraft} disabled={productionWorkerRunning} onChange={event => setTrackerPeriodDraft(event.target.value)} onBlur={() => { const parsed = Number(trackerPeriodDraft); const next = Number.isFinite(parsed) ? Math.max(4, Math.min(20, Math.round(parsed))) : trackerPeriod; setTrackerPeriod(next); setTrackerPeriodDraft(String(next)); }} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} /><em>{productionWorkerRunning ? 'worker activo · N auto recalibrado' : 'editable · N de 4 a 20 · aplica al Tracker/scan'}</em></label>
    </div>
    <small className="parameter-card-foot">{liveAdaptiveParameters ? `Worker ${symbol}: TP +${liveAdaptiveParameters.target_percent?.toFixed(2) ?? '—'}% · SL cierre −${effectiveStopPercent.toFixed(2)}% · SL limitado −${limitedStopRoePercent == null ? '—' : Math.abs(limitedStopRoePercent).toFixed(2)}% ROE · N ${effectiveTrackerPeriod} · versión ${productionWorkerStatus?.parameter_version ?? 0}.` : scannerTargetPercent != null ? `Preview ${symbol}: TP del Scanner, SL de cierre −${effectiveStopPercent.toFixed(2)}% y SL limitado Tracker −${limitedStopRoePercent == null ? '—' : Math.abs(limitedStopRoePercent).toFixed(2)}% ROE; sizing Mín/Máx según balance y reglas Binance.` : `TP de Scanner no disponible para ${symbol}.`}</small>
  </aside>;
  const walkForwardCutLabel = walkForwardResult?.split_time != null ? new Date(walkForwardResult.split_time * 1000).toLocaleString('es-MX', { timeZone: timezone, hour: '2-digit', minute: '2-digit', day: '2-digit', month: 'short' }) : '—';
  const walkForwardCard = <section className="walk-forward-results" aria-label={`Resultados snapshot y forward de ${symbol}`}>
    <header><strong>VALIDACIÓN RETROSPECTIVA · {walkForwardResult?.snapshot_hours ?? scannerWindowHours}H + {walkForwardResult?.evaluation_hours ?? scannerWindowHours}H</strong><span>{walkForwardResult ? `CORTE ${walkForwardCutLabel} · ACTUALIZA AL PULSAR SCAN` : 'SNAPSHOT Y FORWARD INDEPENDIENTES DEL REPLAY'}</span></header>
    <div className="walk-forward-segments">
      {(['snapshot', 'forward'] as const).map(segmentKey => {
        const segment = walkForwardResult?.[segmentKey];
        const isForward = segmentKey === 'forward';
        return <article key={segmentKey} className={`walk-forward-segment ${isForward ? 'walk-forward-forward' : 'walk-forward-snapshot'}`}>
          <div className="walk-forward-segment-title"><b>{isForward ? 'FORWARD · EVALUACIÓN' : 'SNAPSHOT · AJUSTE'}</b><span>{isForward ? 'TP y SL LIMITADO CONGELADOS' : walkForwardResult?.parameters.source === 'WORKER_FIXED' ? 'TP ACTIVO DEL WORKER' : 'OPTIMIZA TP EN ESTA VENTANA'}</span></div>
          {segment ? <><strong className={segment.final_result_usdt >= 0 ? 'walk-forward-positive' : 'walk-forward-negative'}>{segment.final_result_usdt >= 0 ? '+' : ''}{segment.final_result_usdt.toFixed(2)} USDT</strong><div className="walk-forward-metrics"><span>{segment.operations} ops</span><span>{segment.wins}W / {segment.losses}L</span><span>{segment.win_rate.toFixed(1)}% win</span><span>TP +{segment.tp_optimal_percent.toFixed(2)}%</span></div></> : <small>{walkForwardError ? `ERROR · ${walkForwardError}` : `Calculando análisis de ${symbol}…`}</small>}
        </article>;
      })}
    </div>
    {walkForwardResult && <small className="walk-forward-foot">{walkForwardResult.parameters.source === 'WORKER_FIXED' ? 'El worker mantiene sus controles fijos en ambas ventanas' : 'El forward usa parámetros ajustados solo con el snapshot'}: TP +{walkForwardResult.parameters.tp_optimal_percent.toFixed(2)}%, SL limitado −{walkForwardResult.parameters.loss_limit_percent.toFixed(2)}% ROE, N {walkForwardResult.parameters.tracker_period}. El corte analítico no lee ni modifica el replay.</small>}
  </section>;
  const marketScanner = showTracker && broker === 'binance' ? <section className="market-overview parameter-overview" aria-label={`Validación snapshot y forward de ${symbol}`}>{walkForwardCard}</section> : null;
  const tradingAgent = <TradingAgentChat activeSymbol={symbol} interval={interval} apiUrl={apiUrl} accessToken={auth.accessToken} />;

  const toolOptions = [['line', '╱', 'Línea'], ['ruler', '▥', 'Medir'], ['long', 'L', 'Long'], ['short', 'S', 'Short'], ['zoom', '⌗', 'Zoom lazo'], ['pan', '✋', 'Pan']] as const;
  const trackerWins = trackerDisplayedOutcomes.filter(outcome => outcome.status === 'CLOSED - WIN').length;
  const trackerLosses = trackerDisplayedOutcomes.filter(outcome => outcome.status === 'CLOSED - FAILED').length;
  const trackerSettled = trackerWins + trackerLosses;
  const trackerWinRate = trackerSettled > 0 ? trackerWins / trackerSettled * 100 : 0;
  const trackerAverageWinRoe = trackerWins > 0 ? trackerDisplayedOutcomes.filter(outcome => outcome.status === 'CLOSED - WIN').reduce((sum, outcome) => sum + outcome.resultRoePercent, 0) / trackerWins : 0;
  const trackerAverageLossRoe = trackerLosses > 0 ? trackerDisplayedOutcomes.filter(outcome => outcome.status === 'CLOSED - FAILED').reduce((sum, outcome) => sum + outcome.resultRoePercent, 0) / trackerLosses : 0;
  const trackerAverageWinValue = trackerWins > 0 ? trackerDisplayedOutcomes.filter(outcome => outcome.status === 'CLOSED - WIN').reduce((sum, outcome) => sum + outcome.pnl, 0) / trackerWins : 0;
  const trackerAverageLossValue = trackerLosses > 0 ? trackerDisplayedOutcomes.filter(outcome => outcome.status === 'CLOSED - FAILED').reduce((sum, outcome) => sum + outcome.pnl, 0) / trackerLosses : 0;
  const trackerStepBars = candleBarsRef.current.slice(-(trackerPeriod + 1));
  const trackerStepPercent = trackerStepBars.length > trackerPeriod ? trackerStepBars.slice(1).reduce((sum, bar, index) => {
    const previousClose = trackerStepBars[index].close;
    return previousClose > 0 ? sum + Math.abs(bar.close - previousClose) / previousClose * 100 : sum;
  }, 0) : null;
  const trackerStepStatus = trackerStepPercent == null ? 'Sin datos' : trackerStepPercent < 2 ? 'Bajo · <2%' : trackerStepPercent > 4 ? 'Alto · >4%' : 'En rango · 2–4%';
  const trackerAverageWin = { toFixed: (_digits?: number) => `${trackerAverageWinRoe.toFixed(2)}% · ${trackerAverageWinValue >= 0 ? '+' : ''}${trackerAverageWinValue.toFixed(4)}` };
  const trackerAverageLoss = { toFixed: (_digits?: number) => `${(trackerLossLimitEnabled ? trackerDisplayedAverageLossRoe : trackerAverageLossRoe).toFixed(2)}% · ${(trackerLossLimitEnabled ? trackerDisplayedAverageLossValue : trackerAverageLossValue).toFixed(4)}` };
  let trackerEquity = paperInitialBalance;
  const trackerEquityPoints = [{ equity: trackerEquity, time: 0, side: '', status: 'INICIO' }, ...trackerClosedOperations.map((operation, index) => {
    trackerEquity += trackerDisplayedOutcomes[index].pnl;
    return { equity: trackerEquity, time: Number(operation.end.time), side: operation.side.toUpperCase(), status: operation.status === 'CLOSED - WIN' ? 'WIN' : 'FAIL' };
  })];
  const trackerEquityValues = trackerEquityPoints.map(point => point.equity);
  const trackerEquityMin = Math.min(...trackerEquityValues, paperInitialBalance);
  const trackerEquityMax = Math.max(...trackerEquityValues, paperInitialBalance);
  const trackerEquityPadding = Math.max((trackerEquityMax - trackerEquityMin) * .12, 1);
  const trackerChartMin = trackerEquityMin - trackerEquityPadding;
  const trackerChartMax = trackerEquityMax + trackerEquityPadding;
  const trackerChartWidth = 900;
  const trackerChartHeight = 170;
  const trackerChartPadding = { top: 12, right: 14, bottom: 22, left: 42 };
  const trackerEquityCoordinates = trackerEquityPoints.map((point, index) => {
    const x = trackerChartPadding.left + (index / Math.max(1, trackerEquityPoints.length - 1)) * (trackerChartWidth - trackerChartPadding.left - trackerChartPadding.right);
    const y = trackerChartPadding.top + (1 - (point.equity - trackerChartMin) / Math.max(.000001, trackerChartMax - trackerChartMin)) * (trackerChartHeight - trackerChartPadding.top - trackerChartPadding.bottom);
    return { ...point, x, y };
  });
  const trackerEquityPointsSvg = trackerEquityCoordinates.map(point => `${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' ');
  const [trackerSummarySort, setTrackerSummarySort] = useState<{ key: string; direction: 'asc' | 'desc' }>({ key: 'index', direction: 'asc' });
  const trackerAdjustedPnls = trackerClosedOperations.map(operation => {
    return trackerLossLimitEnabled ? trackerAdjustedOutcome(operation).pnl : operation.pnl;
  });
  const trackerDisplayedAverageLossValue = trackerLosses ? trackerDisplayedOutcomes.reduce((sum, outcome) => outcome.status === 'CLOSED - FAILED' ? sum + outcome.pnl : sum, 0) / trackerLosses : 0;
  const trackerDisplayedAverageLossRoe = trackerLosses ? trackerDisplayedOutcomes.reduce((sum, outcome) => outcome.status === 'CLOSED - FAILED' ? sum + outcome.resultRoePercent : sum, 0) / trackerLosses : 0;
  let trackerAdjustedEquity = paperInitialBalance;
  const trackerAdjustedEquityPoints = [{ equity: trackerAdjustedEquity }, ...trackerAdjustedPnls.map(pnl => { trackerAdjustedEquity += pnl; return { equity: trackerAdjustedEquity }; })];
  const trackerDisplayedEquity = trackerLossLimitEnabled ? trackerAdjustedEquity : trackerEquity;
  const trackerDisplayedPnl = trackerDisplayedEquity - paperInitialBalance;
  const trackerDisplayedEquityValues = trackerLossLimitEnabled ? trackerAdjustedEquityPoints.map(point => point.equity) : trackerEquityValues;
  const trackerMaxBalance = Math.max(...trackerDisplayedEquityValues, paperInitialBalance);
  const trackerMinBalance = Math.min(...trackerDisplayedEquityValues, paperInitialBalance);
  const trackerSortValue = (operation: TrackerVirtualOperation): string | number => {
    if (trackerSummarySort.key === 'side') return operation.side;
    if (trackerSummarySort.key === 'level') return operation.level;
    if (trackerSummarySort.key === 'maxroe') return operation.maxRoe.roePercent;
    if (trackerSummarySort.key === 'realmaxroe') return operation.realMaxRoe.roePercent;
    if (trackerSummarySort.key === 'minroe') return operation.minRoe.roePercent;
    if (trackerSummarySort.key === 'realminroe') return operation.realMinRoe.roePercent;
    if (trackerSummarySort.key === 'result') return trackerAdjustedOutcome(operation).resultRoePercent;
    return trackerClosedOperations.indexOf(operation);
  };
  const trackerSortedOperations = [...trackerClosedOperations].sort((left, right) => {
    const leftValue = trackerSortValue(left);
    const rightValue = trackerSortValue(right);
    const comparison = typeof leftValue === 'number' && typeof rightValue === 'number' ? leftValue - rightValue : String(leftValue).localeCompare(String(rightValue));
    return (trackerSummarySort.direction === 'desc' ? -1 : 1) * comparison;
  });
  const trackerVisibleSortedOperations = trackerSortedOperations.filter(operation => {
    if (showTrackerFails) return true;
    const originalIndex = trackerClosedOperations.indexOf(operation);
    return (trackerDisplayedOutcomes[originalIndex]?.rawStatus ?? operation.rawStatus ?? operation.status) === 'CLOSED - WIN';
  });
  const trackerTableHeaders = [['index', '#'], ['side', 'Lado'], ['level', 'Nivel'], ['maxroe', 'MAXROE'], ['realmaxroe', 'REALMAXROE'], ['minroe', 'MINROE'], ['realminroe', 'REALMINROE'], ['result', 'WIN/FAIL · RESULTADO'], ['balance', 'BALANCE DESPUÉS']] as const;
  const trackerSummaryHost = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = trackerSummaryHost.current;
    if (!showTracker || !host) return;
    const tablePanel = document.createElement('div');
    tablePanel.className = 'tracker-operations-summary';
    const title = document.createElement('div');
    title.className = 'tracker-equity-title';
    title.innerHTML = '<span>Resumen de operaciones</span><small>orden cronológico · primeras arriba</small>';
    tablePanel.appendChild(title);
    const controls = document.createElement('div');
    controls.className = 'tracker-loss-limit-controls';
    const limitButton = document.createElement('button');
    limitButton.type = 'button';
    limitButton.disabled = Boolean(trackerCanonicalAnalysis);
    limitButton.className = trackerLossLimitEnabled ? 'tracker-loss-limit-button tracker-loss-limit-active' : 'tracker-loss-limit-button';
    limitButton.textContent = trackerCanonicalAnalysis ? 'Límite del scanner' : trackerLossLimitEnabled ? 'Quitar límite' : 'Limitar pérdidas';
    limitButton.title = trackerCanonicalAnalysis ? 'Este resultado ya incluye el límite calculado por el scanner.' : 'Calcular el mejor umbral y superponer una curva con las pérdidas limitadas';
    limitButton.addEventListener('click', () => setTrackerLossLimitEnabled(value => !value));
    controls.appendChild(limitButton);
    const analysis = document.createElement('small');
    analysis.className = 'tracker-loss-limit-analysis';
    analysis.textContent = `Umbral MINROE ${trackerLossLimitAnalysis.limit >= 0 ? '-' : ''}${Math.abs(trackerLossLimitAnalysis.limit).toFixed(2)}% · WIN ${(trackerLossLimitAnalysis.winCoverage * 100).toFixed(1)}% · FAIL limitadas ${(trackerLossLimitAnalysis.lossCoverage * 100).toFixed(1)}% · Equity limitada ${trackerAdjustedEquity.toFixed(4)} USDT`;
    controls.appendChild(analysis);
    tablePanel.appendChild(controls);
    const scroll = document.createElement('div');
    scroll.className = 'tracker-operations-table-scroll';
    const table = document.createElement('table');
    table.className = 'tracker-operations-table';
    const head = table.createTHead().insertRow();
    trackerTableHeaders.forEach(([key, label]) => {
      const cell = document.createElement('th');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'tracker-sort-button';
      button.textContent = `${label}${trackerSummarySort.key === key ? trackerSummarySort.direction === 'desc' ? ' ↓' : ' ↑' : ' ↕'}`;
      button.title = `Ordenar ${label} ${trackerSummarySort.key === key && trackerSummarySort.direction === 'desc' ? 'de menor a mayor' : 'de mayor a menor'}`;
      button.addEventListener('click', () => setTrackerSummarySort(current => current.key === key ? { key, direction: current.direction === 'desc' ? 'asc' : 'desc' } : { key, direction: 'desc' }));
      cell.appendChild(button);
      head.appendChild(cell);
    });
    const body = table.createTBody();
    trackerVisibleSortedOperations.forEach((operation, index) => {
      const originalIndex = trackerClosedOperations.indexOf(operation);
      const displayedOutcome = trackerDisplayedOutcomes[originalIndex];
      const displayedPnl = displayedOutcome.pnl;
      const displayedRoe = displayedOutcome.resultRoePercent;
      const pointLabel = (point: TrackerExtremePoint) => `${point.roePercent >= 0 ? '+' : ''}${point.roePercent.toFixed(2)}% · ${point.pnlUsd >= 0 ? '+' : ''}${point.pnlUsd.toFixed(4)} USDT`;
      const row = body.insertRow();
      row.className = `${displayedOutcome.status === 'CLOSED - WIN' ? 'tracker-operation-row-win' : 'tracker-operation-row-failed'}${displayedOutcome.limited ? ' tracker-operation-row-limited' : ''}`;
      const outcomeLabel = displayedOutcome.limited && displayedOutcome.rawStatus === 'CLOSED - WIN'
        ? 'WIN LIMITADA · SL LIMITADO'
        : `${displayedOutcome.status === 'CLOSED - WIN' ? 'WIN' : 'FAIL'}${displayedOutcome.limited ? ' · LIMITADA' : ''}`;
      [String(index + 1), operation.side.toUpperCase(), operation.level, pointLabel(operation.maxRoe), pointLabel(operation.realMaxRoe), pointLabel(operation.minRoe), pointLabel(operation.realMinRoe), `${outcomeLabel} · ${displayedRoe >= 0 ? '+' : ''}${displayedRoe.toFixed(2)}% · ${displayedPnl >= 0 ? '+' : ''}${displayedPnl.toFixed(4)} USDT`, `${(trackerBalanceAfterByOperationId.get(operation.id) ?? paperInitialBalance).toFixed(4)} USDT`].forEach(value => { row.insertCell().textContent = value; });
    });
    scroll.appendChild(table);
    tablePanel.appendChild(scroll);
    host.appendChild(tablePanel);
    return () => tablePanel.remove();
  }, [showTracker, showTrackerFails, trackerVisibleSortedOperations, trackerClosedOperations, timezone, trackerSummarySort, trackerLossLimitEnabled, trackerLossLimitAnalysis.limit, trackerLossLimitAnalysis.winCoverage, trackerLossLimitAnalysis.lossCoverage, trackerAdjustedEquity, trackerCanonicalAnalysis]);
  const trackerFactorSeries = trackerClosedOperations.filter(operation => operation.status === 'CLOSED - WIN' && operation.bodyAveragePercentAtOpen > 0).map(operation => ({
    time: Number(operation.end.time),
    tpFactor: operation.finalTargetPercent / operation.bodyAveragePercentAtOpen,
    volatilityRatio: operation.bodyAveragePercentAtClose / operation.bodyAveragePercentAtOpen,
  }));
  const trackerFactorChartWidth = 900;
  const trackerFactorChartHeight = 220;
  const trackerFactorChartPadding = { top: 22, right: 18, bottom: 28, left: 48 };
  const trackerFactorMax = Math.max(1, ...trackerFactorSeries.flatMap(point => [point.tpFactor, point.volatilityRatio])) * 1.12;
  const trackerFactorPoint = (value: number, index: number) => ({
    x: trackerFactorChartPadding.left + (index / Math.max(1, trackerFactorSeries.length - 1)) * (trackerFactorChartWidth - trackerFactorChartPadding.left - trackerFactorChartPadding.right),
    y: trackerFactorChartPadding.top + (1 - value / trackerFactorMax) * (trackerFactorChartHeight - trackerFactorChartPadding.top - trackerFactorChartPadding.bottom),
  });
  const trackerTpFactorPoints = trackerFactorSeries.map((point, index) => trackerFactorPoint(point.tpFactor, index));
  const trackerVolatilityRatioPoints = trackerFactorSeries.map((point, index) => trackerFactorPoint(point.volatilityRatio, index));
  const trackerRawSeries = trackerClosedOperations.filter(operation => operation.status === 'CLOSED - WIN');
  const trackerRawMax = Math.max(1, ...trackerRawSeries.flatMap(operation => [operation.finalTargetPercent, operation.bodyAveragePercentAtOpen, operation.bodyAveragePercentAtClose])) * 1.12;
  const trackerRawPoint = (value: number, index: number) => ({
    x: trackerFactorChartPadding.left + (index / Math.max(1, trackerRawSeries.length - 1)) * (trackerFactorChartWidth - trackerFactorChartPadding.left - trackerFactorChartPadding.right),
    y: trackerFactorChartPadding.top + (1 - value / trackerRawMax) * (trackerFactorChartHeight - trackerFactorChartPadding.top - trackerFactorChartPadding.bottom),
  });
  const trackerRawTpPoints = trackerRawSeries.map((operation, index) => trackerRawPoint(operation.finalTargetPercent, index));
  const trackerRawOpenPoints = trackerRawSeries.map((operation, index) => trackerRawPoint(operation.bodyAveragePercentAtOpen, index));
  const trackerRawClosePoints = trackerRawSeries.map((operation, index) => trackerRawPoint(operation.bodyAveragePercentAtClose, index));
  const trackerFactorPanel = showTracker ? <section className="tracker-factor-panel" aria-label="Relación temporal de volatilidad y TP"><div className="tracker-equity-title"><span>Relación temporal · WIN</span><small>TP / N AP · N CIERRE / N AP</small></div>{trackerFactorSeries.length ? <svg className="tracker-factor-chart" viewBox={`0 0 ${trackerFactorChartWidth} ${trackerFactorChartHeight}`} role="img" aria-label="Factores de TP y volatilidad de operaciones ganadoras"><line x1={trackerFactorChartPadding.left} y1={trackerFactorChartHeight - trackerFactorChartPadding.bottom} x2={trackerFactorChartWidth - trackerFactorChartPadding.right} y2={trackerFactorChartHeight - trackerFactorChartPadding.bottom} className="tracker-factor-axis" /><polyline points={trackerTpFactorPoints.map(point => `${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' ')} className="tracker-factor-tp-line" /><polyline points={trackerVolatilityRatioPoints.map(point => `${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' ')} className="tracker-factor-volatility-line" />{trackerFactorSeries.map((point, index) => <g key={`${point.time}-${index}`}><circle cx={trackerTpFactorPoints[index].x} cy={trackerTpFactorPoints[index].y} r="4" className="tracker-factor-tp-dot"><title>{new Date(point.time * 1000).toLocaleString('es-MX', { timeZone: timezone })} · TP/N AP {point.tpFactor.toFixed(2)}x</title></circle><circle cx={trackerVolatilityRatioPoints[index].x} cy={trackerVolatilityRatioPoints[index].y} r="4" className="tracker-factor-volatility-dot"><title>{new Date(point.time * 1000).toLocaleString('es-MX', { timeZone: timezone })} · N cierre/N AP {point.volatilityRatio.toFixed(2)}x</title></circle></g>)}</svg> : <p className="tracker-equity-empty">Aún no hay suficientes WIN para graficar la relación.</p>}<div className="tracker-factor-legend"><span><i className="tracker-factor-tp-swatch" /> TP / N AP</span><span><i className="tracker-factor-volatility-swatch" /> N CIERRE / N AP</span></div></section> : null;
  const trackerRawFactorPanel = showTracker ? <section className="tracker-factor-panel" aria-label="Valores absolutos de volatilidad y TP"><div className="tracker-equity-title"><span>Valores absolutos · WIN</span><small>porcentaje real de cada operación</small></div>{trackerRawSeries.length ? <svg className="tracker-factor-chart" viewBox={`0 0 ${trackerFactorChartWidth} ${trackerFactorChartHeight}`} role="img" aria-label="Valores absolutos de TP y volatilidad"><line x1={trackerFactorChartPadding.left} y1={trackerFactorChartHeight - trackerFactorChartPadding.bottom} x2={trackerFactorChartWidth - trackerFactorChartPadding.right} y2={trackerFactorChartHeight - trackerFactorChartPadding.bottom} className="tracker-factor-axis" /><polyline points={trackerRawTpPoints.map(point => `${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' ')} className="tracker-factor-tp-line" /><polyline points={trackerRawOpenPoints.map(point => `${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' ')} className="tracker-factor-open-line" /><polyline points={trackerRawClosePoints.map(point => `${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' ')} className="tracker-factor-volatility-line" />{trackerRawSeries.map((operation, index) => <g key={`raw-${operation.id}`}><circle cx={trackerRawTpPoints[index].x} cy={trackerRawTpPoints[index].y} r="4" className="tracker-factor-tp-dot"><title>TP FINAL {operation.finalTargetPercent.toFixed(3)}%</title></circle><circle cx={trackerRawOpenPoints[index].x} cy={trackerRawOpenPoints[index].y} r="4" className="tracker-factor-open-dot"><title>N AP {operation.bodyAveragePercentAtOpen.toFixed(3)}%</title></circle><circle cx={trackerRawClosePoints[index].x} cy={trackerRawClosePoints[index].y} r="4" className="tracker-factor-volatility-dot"><title>N CIERRE {operation.bodyAveragePercentAtClose.toFixed(3)}%</title></circle></g>)}</svg> : <p className="tracker-equity-empty">Aún no hay WIN para graficar.</p>}<div className="tracker-factor-legend"><span><i className="tracker-factor-tp-swatch" /> TP FINAL</span><span><i className="tracker-factor-open-swatch" /> N AP</span><span><i className="tracker-factor-volatility-swatch" /> N CIERRE</span></div></section> : null;
  const manualTrackerClosed = activeManualBackOperations.filter(operation => operation.closed);
  const manualTrackerWins = manualTrackerClosed.filter(operation => operation.status === 'CLOSED - WIN').length;
  const manualTrackerLosses = manualTrackerClosed.filter(operation => operation.status === 'CLOSED - FAILED').length;
  const manualTrackerClosedPnl = manualTrackerClosed.reduce((sum, operation) => sum + operation.pnl, 0);
  const manualTrackerPnl = manualTrackerClosedPnl;
  const manualTrackerBaselineClosed = manualTrackerBaseComputation.operations.filter(operation => operation.closed);
  const manualTrackerBaselinePnl = manualTrackerBaselineClosed.reduce((sum, operation) => sum + operation.pnl, 0);
  const manualTrackerBaselineBalance = manualTrackerBaselineClosed[manualTrackerBaselineClosed.length - 1]?.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT + manualTrackerBaselinePnl;
  const manualTrackerBaselineWins = manualTrackerBaselineClosed.filter(operation => operation.status === 'CLOSED - WIN').length;
  const manualTrackerBaselineLosses = manualTrackerBaselineClosed.filter(operation => operation.status === 'CLOSED - FAILED').length;
  const manualCombinedRows = activeMarketSymbols.flatMap(candidate => {
    const result = manualCombinedScanResultsBySymbol[candidate.symbol];
    return result ? [{ ...result, symbol: candidate.symbol }] : [];
  });
  const manualCombinedBackRows = manualCombinedRows.filter(row => row.calibrationPnl != null);
  const manualCombinedTotalBackMaxPnl = manualCombinedBackRows.reduce((sum, row) => sum + (manualScannerResultsBySymbol[row.symbol]?.maxPnl ?? 0), 0);
  const manualCombinedForwardRows = manualCombinedRows.filter(row => row.forwardPnl != null);
  const manualCombinedTotalForwardPnl = manualCombinedForwardRows.reduce((sum, row) => sum + (row.forwardPnl ?? 0), 0);
  const manualCombinedBackHours = manualCombinedRows[0] ? (manualCombinedRows[0].cutTime - manualCombinedRows[0].startTime) / 3600 : null;
  const manualCombinedForwardHours = manualCombinedRows[0] ? (manualCombinedRows[0].forwardEndTime - manualCombinedRows[0].forwardStartTime) / 3600 : null;
  const selectedManualBackScan = manualCombinedScanResultsBySymbol[symbol] ?? null;
  const selectedSymbolScannerBack = manualScannerResultsBySymbol[symbol]?.maxPnl ?? null;
  const manualBackPeakOperations = selectedManualBackScan?.calibrationOperationDetails.filter(operation => operation.closed) ?? manualTrackerClosed;
  const manualBackPeakBalance = Math.max(MANUAL_TRACKER_INITIAL_BALANCE_USDT, ...manualBackPeakOperations.map(operation => operation.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT));
  const manualControlPnl = manualTrackerPnl;
  const manualControlBalance = manualTrackerClosed[manualTrackerClosed.length - 1]?.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT + manualControlPnl;
  const manualControlOperations = manualTrackerClosed.length;
  const manualControlWins = manualTrackerWins;
  const manualControlLosses = manualTrackerLosses;
  const selectedManualForwardSource = selectedManualScanMatchesCurrent
    ? (selectedManualScannerResult?.source === 'COMBINED' ? selectedManualCombinedScan : null)
    : currentManualForwardCutResult ?? selectedManualCombinedScan;
  const manualTrackerLossLimitPercent = selectedManualScanMatchesCurrent
    ? selectedManualScannerResult?.lossLimitPercent ?? 0
    : currentManualForwardCutResult?.lossLimitPercent ?? selectedManualCombinedScan?.lossLimitPercent ?? manualTrackerComputation.lossLimitPercent;
  const manualForwardTrackerOperations = selectedManualForwardSource?.forwardOperationDetails.filter(operation => operation.closed) ?? [];
  const manualForwardTrackerPnl = manualForwardTrackerOperations.reduce((sum, operation) => sum + operation.pnl, 0);
  const manualForwardTrackerMaxBalance = Math.max(MANUAL_TRACKER_INITIAL_BALANCE_USDT, ...manualForwardTrackerOperations.map(operation => operation.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT));
  const manualForwardTrackerPnlReady = selectedManualForwardSource?.status === 'READY' || selectedManualForwardSource?.status === 'NO_FORWARD_OPERATIONS';
  const currentBackMaxBalance = Math.max(MANUAL_TRACKER_INITIAL_BALANCE_USDT, ...manualTrackerClosed.map(operation => operation.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT));
  const currentForwardMaxBalance = Math.max(MANUAL_TRACKER_INITIAL_BALANCE_USDT, ...(selectedManualForwardSource?.forwardOperationDetails ?? []).filter(operation => operation.closed).map(operation => operation.balanceAfter ?? MANUAL_TRACKER_INITIAL_BALANCE_USDT));
  const currentStudyHasMatchingTpCurve = Boolean(
    currentManualForwardCutResult
    && currentManualForwardCutResult.calibrationCurveSignature === manualBackCurveSignature
    && hasMaxBalanceTpCurve(currentManualForwardCutResult.calibrationTpEquityCurve),
  );
  const manualMaxBalanceTpCurve = currentStudyHasMatchingTpCurve
    ? currentManualForwardCutResult?.calibrationTpEquityCurve ?? []
    : selectedManualCombinedScan?.calibrationCurveSignature === manualBackCurveSignature
      && hasMaxBalanceTpCurve(selectedManualCombinedScan.calibrationTpEquityCurve)
      ? selectedManualCombinedScan.calibrationTpEquityCurve
      : [];
  const manualScanMaxBalanceTpCurves = useMemo<ManualScanTpCurveOption[]>(() => activeMarketSymbols.flatMap(candidate => {
    const result = manualCombinedScanResultsBySymbol[candidate.symbol];
    return result && hasMaxBalanceTpCurve(result.calibrationTpEquityCurve)
      ? [{ symbol: candidate.symbol, curve: result.calibrationTpEquityCurve, startTime: result.startTime, cutTime: result.cutTime }]
      : [];
  }), [activeMarketSymbols, manualCombinedScanResultsBySymbol]);
  const manualScanMaxBalanceNCurves = useMemo<ManualScanNBalanceCurveOption[]>(() => activeMarketSymbols.flatMap(candidate => {
    const artifact = manualScanNBalanceCurvesBySymbol[candidate.symbol];
    return artifact?.points.length === 101 ? [{ symbol: candidate.symbol, ...artifact }] : [];
  }), [activeMarketSymbols, manualScanNBalanceCurvesBySymbol]);
  const manualScanTpHeatmapRows = useMemo<ManualScanTpHeatmapRow[]>(() => activeMarketSymbols.map(candidate => {
    const result = manualCombinedScanResultsBySymbol[candidate.symbol];
    const curve = result?.calibrationTpEquityCurve;
    return {
      symbol: candidate.symbol,
      curve: hasMaxBalanceTpCurve(curve) ? curve : [],
      optimizedTargetPercent: result?.targetPercent ?? null,
      operations: result?.calibrationOperationDetails ?? [],
    };
  }), [activeMarketSymbols, manualCombinedScanResultsBySymbol]);
  const calculatedManualMaxBalanceTarget = useMemo(() => manualMaxBalanceTpCurve.filter(point => point.operations > 0).reduce<ManualTpEquityPoint | null>((best, point) =>
    !best || point.maxBalance > best.maxBalance || (point.maxBalance === best.maxBalance && point.equity > best.equity) ? point : best,
  null), [manualMaxBalanceTpCurve]);
  useEffect(() => {
    if (!showManualTracker || broker !== 'binance' || !calculatedManualMaxBalanceTarget) return;
    const target = calculatedManualMaxBalanceTarget.targetPercent;
    setManualTrackerOptimalTargetsBySymbol(current => current[symbol] === target ? current : { ...current, [symbol]: target });
  }, [showManualTracker, broker, symbol, calculatedManualMaxBalanceTarget]);
  const manualMaxBalanceTpPanel = showManualTracker && broker === 'binance' && symbolHistoryReady
    ? <ManualMaxBalanceTpChart curve={manualMaxBalanceTpCurve} symbol={symbol} currentTarget={manualTrackerTargetPercent} onTargetCommit={commitManualTrackerCurveTarget} />
    : null;
  const manualMinBalanceTpPanel = showManualTracker && broker === 'binance' && symbolHistoryReady
    ? <ManualMinBalanceTpChart curve={manualMaxBalanceTpCurve} symbol={symbol} currentTarget={manualTrackerTargetPercent} onTargetCommit={commitManualTrackerCurveTarget} />
    : null;
  const manualScanMaxBalanceTpPanel = showManualTracker && broker === 'binance' && symbolHistoryReady
    ? <ManualMaxBalanceTpChart curve={[]} symbol={symbol} currentTarget={manualTrackerTargetPercent} onTargetCommit={commitManualTrackerCurveTarget} scanCurves={manualScanMaxBalanceTpCurves} initialScanSymbol={symbol} />
    : null;
  const manualScanTpHeatmapPanel = showManualTracker && broker === 'binance' && symbolHistoryReady
    ? <ManualScanTpHeatmap rows={manualScanTpHeatmapRows} />
    : null;
  const manualScanTpCurveGridPanel = showManualTracker && broker === 'binance' && symbolHistoryReady
    ? <ManualScanTpCurveGrid curves={manualScanMaxBalanceTpCurves} />
    : null;
  const manualScanNBalanceCurvePanel = showManualTracker && broker === 'binance' && symbolHistoryReady
    ? <ManualScanNBalanceCurveGrid curves={manualScanMaxBalanceNCurves} expectedSymbols={activeMarketSymbols.length} />
    : null;
  const manualTrackerControlCard = showManualTracker ? <section className="manual-tracker-control-card" aria-label={`Parámetros y resultado del Tracker Manual para ${symbol}`}>
    <header><span>TRACKER MANUAL · {symbol}</span><small>BACK {formatManualStudyDuration(manualForwardBackHours)} · FORWARD {formatManualStudyDuration(manualForwardEvaluationHours)} · INICIAL 100 USDT</small></header>
    <div className="manual-tracker-control-grid">
      <article className="manual-control-tile manual-control-sl"><small>SL FIJO · %</small><div className="manual-target-control manual-stop-control"><button type="button" aria-label="Bajar SL en 0.05 puntos porcentuales" title="Bajar SL 0.05%" disabled={manualTrackerStopPercent <= .05} onClick={() => stepManualTrackerStop(-1)}>−</button><input className="manual-stop-input" type="number" aria-label="SL fijo del Tracker Manual en porcentaje" title="Escribe el SL fijo (0.05% a 20%)" min="0.05" max="20" step="0.01" value={manualTrackerStopDraft} onChange={event => setManualTrackerStopDraft(event.target.value)} onBlur={commitManualTrackerStop} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} /><span className="manual-stop-percent">%</span><button type="button" aria-label="Subir SL en 0.05 puntos porcentuales" title="Subir SL 0.05%" disabled={manualTrackerStopPercent >= 20} onClick={() => stepManualTrackerStop(1)}>+</button></div></article>
      <article className="manual-control-tile manual-control-limited" title="MINROE calculado en Back y congelado para Forward. Representa el tope porcentual de pérdida sobre el margen; solo ajusta PNL y balance, no modifica el patrón ni el momento de cierre del Tracker."><small>SL LIMITED · % DEL MARGEN</small><strong>{manualTrackerLossLimitPercent > 0 ? `−${manualTrackerLossLimitPercent.toFixed(2)}%` : '—'}</strong><em>{manualTrackerLossLimitPercent > 0 ? `−${(manualTrackerLossLimitPercent / manualTrackerLeverage).toFixed(3)}% precio · congelado en FWD` : 'Esperando operaciones Back'}</em></article>
      <article className="manual-control-tile manual-control-leverage"><small>LEVERAGE PREVIEW</small><strong>{manualTrackerLeverage.toFixed(1)}x</strong><em>Margen usado: 100% del balance</em></article>
      <article className="manual-control-tile manual-control-period"><small>N VELAS</small><input className="manual-period-indicator" aria-label="N de velas del Tracker Manual" title="N de velas del Tracker Manual · editable" type="number" min="4" max="20" step="1" value={manualTrackerPeriodDraft} onChange={event => setManualTrackerPeriodDraft(event.target.value)} onBlur={() => { setManualTrackerPeriod(manualTrackerEffectivePeriod); setManualTrackerPeriodDraft(String(manualTrackerEffectivePeriod)); localStorage.setItem('helloworld-manual-tracker-period', String(manualTrackerEffectivePeriod)); }} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} /></article>
      <article className="manual-control-tile manual-control-rsi-period" title="RSI calculado con velas del gráfico de contexto de 5 minutos. Los marcadores aparecen en el close cuando RSI está fuera de las bandas configuradas."><small>RSI · 5M</small><input className="manual-period-indicator" aria-label="Periodo RSI del Tracker Manual para el gráfico de 5 minutos" type="number" min="2" max="100" step="1" value={manualTrackerRsiPeriodDraft} onChange={event => { const value = event.target.value; setManualTrackerRsiPeriodDraft(value); const parsed = Number(value); if (value.trim() && Number.isFinite(parsed) && parsed >= 2 && parsed <= 100) { const next = Math.round(parsed); setManualTrackerRsiPeriod(next); localStorage.setItem('helloworld-manual-rsi-period', String(next)); } }} onBlur={() => { const next = Math.max(2, Math.min(100, Math.round(Number(manualTrackerRsiPeriodDraft) || manualTrackerRsiPeriod))); setManualTrackerRsiPeriod(next); setManualTrackerRsiPeriodDraft(String(next)); localStorage.setItem('helloworld-manual-rsi-period', String(next)); }} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} /></article>
      <article className="manual-control-tile manual-control-secondary-period"><small>SECONDARY RETURNS · N</small><input className="manual-period-indicator" aria-label="N de velas de Secondary Returns" title="Compara cada cierre con el máximo/mínimo de cuerpo de las N velas previas" type="number" min="1" max="100" step="1" value={secondaryTrackerPeriodDraft} onChange={event => setSecondaryTrackerPeriodDraft(event.target.value)} onBlur={() => { setSecondaryTrackerPeriod(secondaryTrackerEffectivePeriod); setSecondaryTrackerPeriodDraft(String(secondaryTrackerEffectivePeriod)); localStorage.setItem('helloworld-secondary-tracker-period', String(secondaryTrackerEffectivePeriod)); }} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} /></article>
      <article className={`manual-control-tile manual-control-baseline ${manualTrackerBaselinePnl >= 0 ? 'profit-positive' : 'profit-negative'}`} title="Resultado base del Tracker Manual normal, sin usar Secondary Returns para cerrar operaciones. Permanece fijo como referencia al activar el modo Secondary Returns."><small>TRACKER BASE · BACK · {symbol}</small><strong>{manualTrackerBaseComputation.source === 'EMPTY' ? '—' : `${manualTrackerBaselinePnl >= 0 ? '+' : ''}${manualTrackerBaselinePnl.toFixed(4)} USDT`}</strong><em>{manualTrackerBaseRecalculating ? 'Recalculando base…' : `Balance ${manualTrackerBaselineBalance.toFixed(4)} · ${manualTrackerBaselineClosed.length} ops · ${manualTrackerBaselineWins}W/${manualTrackerBaselineLosses}L`}</em></article>
      <article className="manual-control-tile manual-control-extreme-points"><small>PUNTOS MAX/MIN ROE</small><button type="button" className={`manual-extreme-points-toggle ${showTrackerExtremePoints ? 'is-visible' : ''}`} aria-pressed={showTrackerExtremePoints} onClick={() => setShowTrackerExtremePoints(value => !value)}>{showTrackerExtremePoints ? '● VISIBLES' : '○ OCULTOS'}</button></article>
      <article className="manual-control-tile manual-control-ssl-period"><small>SSL PERIOD</small><input className="manual-period-indicator" aria-label="Periodo SSL" title="Periodo del indicador SSL · editable" type="number" min="1" max="100" step="1" value={sslPeriod} onChange={event => { const next = Math.max(1, Math.min(100, Math.round(Number(event.target.value) || 1))); setSslPeriod(next); localStorage.setItem('helloworld-ssl-period', String(next)); }} /></article>
      <article className="manual-control-tile manual-control-atr-period" title="ATR porcentual sobre velas 1m cerradas dentro del tramo Back. Se usa para el estudio TP = ATR%(N) × factor; no modifica el TP manual activo."><small>ATR · PERIOD / ATR%</small><div className="manual-atr-period-control"><input className="manual-period-indicator" aria-label="Periodo ATR para estudio de TP" title="Periodo del ATR · entre 2 y 120 velas" type="number" min="2" max="120" step="1" value={manualAtrPeriodDraft} onChange={event => setManualAtrPeriodDraft(event.target.value)} onBlur={() => { const next = Math.max(2, Math.min(120, Math.round(Number(manualAtrPeriodDraft) || 14))); setManualAtrPeriod(next); setManualAtrPeriodDraft(String(next)); localStorage.setItem('helloworld-manual-atr-period', String(next)); }} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} /><strong>{currentManualAtrPercent == null ? '—' : `${currentManualAtrPercent.toFixed(3)}%`}</strong></div><em>ATR% de la última vela Back cerrada</em></article>
      <article className={`manual-control-tile manual-control-scanner-result ${manualCombinedTotalForwardPnl > 0 ? 'profit-positive' : manualCombinedTotalForwardPnl < 0 ? 'profit-negative' : ''}`} title={`Suma del PNL Forward de ${manualCombinedForwardRows.length} símbolos; ventana Forward actual ${formatManualStudyDuration(manualForwardEvaluationHours)}.`}><small>SUMA DEL FORWARD · TODOS</small><strong>{manualCombinedForwardRows.length ? `${manualCombinedTotalForwardPnl >= 0 ? '+' : ''}${manualCombinedTotalForwardPnl.toFixed(2)} USDT` : '—'}</strong><em>{manualCombinedForwardRows.length}/{activeMarketSymbols.length} símbolos · ventana {formatManualStudyDuration(manualForwardEvaluationHours)}</em></article>
    </div>
    <div className="manual-tracker-summary-row" aria-label="Resultados del Scan Back y sumas de los trackers Back y Forward">
      <article className="manual-control-tile manual-control-tp"><small>TP OBJETIVO</small><div className="manual-target-control"><button type="button" aria-label="Bajar TP en 0.05 puntos porcentuales" title="Bajar TP 0.05%" disabled={manualTrackerTargetPercent <= .05} onClick={() => stepManualTrackerTarget(-1)}>−</button><input className="manual-target-input" type="number" aria-label="TP del Tracker Manual en porcentaje" title="Escribe el TP manualmente (0.05% a 20%)" min="0.05" max="20" step="0.01" value={manualTrackerTargetDraft} onChange={event => changeManualTrackerTargetDraft(event.target.value)} onBlur={commitManualTrackerTarget} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} /><span className="manual-target-percent">%</span><button type="button" aria-label="Subir TP en 0.05 puntos porcentuales" title="Subir TP 0.05%" disabled={manualTrackerTargetPercent >= 20} onClick={() => stepManualTrackerTarget(1)}>+</button><button type="button" className="manual-optimal-tp-button" aria-label={`Restablecer TP óptimo para ${symbol}`} title={manualTrackerOptimalTargetsBySymbol[symbol] == null ? 'Ejecuta SCAN TP + FORWARD para guardar el TP optimizado de este símbolo' : `Restaurar TP óptimo de ${symbol}: ${manualTrackerOptimalTargetsBySymbol[symbol].toFixed(2)}%`} disabled={manualTrackerOptimalTargetsBySymbol[symbol] == null} onClick={restoreManualTrackerOptimalTarget}>↺</button></div></article>
      <article className={`manual-control-tile manual-control-scanner-result ${selectedSymbolScannerBack == null ? '' : 'profit-positive'}`} title="Máximo PNL realizado en Back desde el balance inicial de 100 USDT; mismo valor que muestra el chip del símbolo"><small>MAX BACK · {selectedManualBackScan ? formatManualStudyDuration((selectedManualBackScan.cutTime - selectedManualBackScan.startTime) / 3600) : formatManualStudyDuration(manualForwardBackHours)} · {symbol}</small><strong>{selectedSymbolScannerBack == null ? '—' : `+${selectedSymbolScannerBack.toFixed(2)} USDT`}</strong><em>{selectedManualBackScan ? selectedManualBackScan.calibrationOperations > 0 ? 'Mismo máximo que el chip' : 'Sin operaciones cerradas en Back' : 'Ejecuta Scan TP · Back'}</em></article>
      <article className="manual-control-tile manual-control-result" title={`Suma de operaciones cerradas del Tracker Back ${formatManualStudyDuration(manualForwardBackHours)} entre Start y Finish, con TP ${manualTrackerTargetPercent.toFixed(2)}% y N ${manualTrackerEffectivePeriod}.`}><small>SUMA DEL SÍMBOLO · BACK · {symbol}</small><strong className={manualControlPnl >= 0 ? 'tracker-stat-win' : 'tracker-stat-loss'}>{manualControlPnl >= 0 ? '+' : ''}{manualControlPnl.toFixed(4)} USDT</strong><em>Balance {manualControlBalance.toFixed(4)} · {manualControlOperations} ops · {manualControlWins}W/{manualControlLosses}L · {manualControlOperations ? `${(manualControlWins / manualControlOperations * 100).toFixed(1)}% win` : '—'}</em></article>
      <article className="manual-control-tile manual-control-max-drawdown" title="Mayor suma de pérdidas realizadas consecutivas en Tracker Back. El tramo se resalta en naranja en la curva de balance y sus operaciones llevan un borde amarillo en el gráfico de 1m."><small>MAX DRAWDOWN · BACK</small><strong>{manualBackMaximumDrawdown ? `−${manualBackMaximumDrawdown.amount.toFixed(4)} USDT` : '—'}</strong><em>{manualBackMaximumDrawdown ? `−${manualBackMaximumDrawdown.percent.toFixed(2)}% · ${manualBackMaximumDrawdown.operationCount} pérdidas seguidas` : 'Sin pérdidas consecutivas'}</em></article>
      <article className="manual-control-tile manual-control-forward-sum" title={`Suma de ${manualForwardTrackerOperations.length} operaciones cerradas del Tracker Forward para ${symbol}.`}><small>SUMA DEL FORWARD · {symbol}</small><strong>{manualForwardTrackerPnlReady ? `${manualForwardTrackerPnl >= 0 ? '+' : ''}${manualForwardTrackerPnl.toFixed(4)} USDT` : '—'}</strong><em>{manualForwardTrackerPnlReady ? `${manualForwardTrackerOperations.length} ops · base 100 USDT` : 'Ejecuta Scan TP · Back + Forward'}</em></article>
      <article className="manual-control-tile manual-control-back-max" title={`Máximo balance/equity realizado en Back de ${symbol}, incluyendo la base inicial de 100 USDT.`}><small>BALANCE MÁXIMO · BACK</small><strong>{manualBackPeakOperations.length || selectedManualBackScan?.calibrationOperations === 0 ? `${manualBackPeakBalance.toFixed(4)} USDT` : '—'}</strong><em>{manualBackPeakOperations.length ? `Pico · ${manualBackPeakOperations.length} ops · base 100` : 'Sin operaciones Back'}</em></article>
      <article className="manual-control-tile manual-control-forward-max" title={`Máximo balance/equity alcanzado en el Forward de ${symbol}, contando el balance inicial de 100 USDT.`}><small>BALANCE MÁXIMO · FORWARD</small><strong>{manualForwardTrackerPnlReady ? `${manualForwardTrackerMaxBalance.toFixed(4)} USDT` : '—'}</strong><em>{manualForwardTrackerPnlReady ? `Pico · ${manualForwardTrackerOperations.length} ops · base 100` : 'Ejecuta Scan TP · Back + Forward'}</em></article>
    </div>
  </section> : null;
  const manualBalancePanel = showManualTracker && broker === 'binance' && symbolHistoryReady ? <section className="manual-balance-panel" aria-label={`Curva de balance del Tracker Manual Back para ${symbol}`}>
    <header><div className="manual-balance-heading"><span>TRACKER MANUAL · BACK {formatManualStudyDuration(manualForwardBackHours)} · N {manualTrackerEffectivePeriod}</span><strong>BALANCE POR OPERACIÓN · {symbol}</strong></div><div className="manual-balance-controls" aria-label="Indicadores que afectan la curva de balance">
      <div className={`manual-balance-control manual-balance-control-secondary ${secondaryReturnsTradingEnabled ? 'is-enabled' : ''}`}><small>SECONDARY RETURNS · OPERACIONES</small><button type="button" className="manual-extreme-points-toggle" aria-pressed={secondaryReturnsTradingEnabled} title="Al activarlo, la señal Secondary Returns cierra la operación actual al close de la vela; las aperturas siguientes siguen el Tracker normal" onClick={() => { const next = !secondaryReturnsTradingEnabled; setSecondaryReturnsTradingEnabled(next); localStorage.setItem('helloworld-secondary-returns-trading', String(next)); }}>{secondaryReturnsTradingEnabled ? '● ACTIVADO' : '○ DESACTIVADO'}</button></div>
      <div className={`manual-balance-control manual-balance-control-confirm ${manualTrackerWaitForFiveMinuteClose ? 'is-enabled' : ''}`}><small>CONFIRMAR WIN · CIERRE 5M</small><button type="button" className="manual-extreme-points-toggle" aria-pressed={manualTrackerWaitForFiveMinuteClose} title="Si una operación alcanza su salida ganadora antes de cerrar la vela de 5m, permanece abierta hasta ese cierre. Las pérdidas conservan su salida actual." onClick={() => { const next = !manualTrackerWaitForFiveMinuteClose; setManualTrackerWaitForFiveMinuteClose(next); localStorage.setItem('helloworld-manual-tracker-confirm-5m', String(next)); }}>{manualTrackerWaitForFiveMinuteClose ? '● ACTIVADO' : '○ DESACTIVADO'}</button></div>
    </div><small className="manual-balance-meta">{selectedManualScanMatchesCurrent && !secondaryReturnsTradingEnabled ? 'MISMO SCAN DEL CHIP · ' : secondaryReturnsTradingEnabled ? 'SECONDARY RETURNS · ' : ''}TP {manualTrackerTargetPercent.toFixed(2)}% · BASE 100 USDT · {manualBackClosedDisplayOperations.length} OPS{manualTrackerRecalculating && <i className="manual-tracker-recalculating" role="status"> · RECALCULANDO TRACKER</i>}</small></header>
    {manualBackClosedDisplayOperations.length > 0
      ? <ManualBalanceEquityChart key={`${symbol}:${manualBackCurveSignature ?? 'tracker'}:${committedManualForwardStartTime}:${committedManualForwardCutTime}`} operations={manualBackClosedDisplayOperations} />
      : <p className="manual-balance-message">El tramo Back todavía no tiene operaciones cerradas.</p>}
  </section> : null;
  const manualTpTargetBoardPanel = showManualTracker && broker === 'binance' && symbolHistoryReady
    ? <ManualTpTargetBoard
      operations={manualBackClosedDisplayOperations}
      symbol={symbol}
      windowLabel={formatManualStudyDuration(manualForwardBackHours)}
      currentTargetPercent={manualTrackerTargetPercent}
    />
    : null;
  const manualAtrTpStudyPanel = showManualTracker && broker === 'binance' && symbolHistoryReady ? <section className="manual-atr-tp-panel" aria-label={`Estudio TP basado en ATR para ${symbol}`}>
    <header><div><span>ESTUDIO ATR · SOLO BACK · 1M</span><strong>TP = ATR%({manualAtrPeriod}) × FACTOR · {symbol}</strong></div><small>{currentManualAtrPercent == null ? `ATR(${manualAtrPeriod}) esperando historial suficiente` : `ATR actual ${currentManualAtrPercent.toFixed(3)}% · cada operación congela el TP al entrar`}</small></header>
    <p>Compara balance máximo y balance final por factor, con las mismas reglas del Tracker, SL limitado y base de 100 USDT. No cambia el TP objetivo ni usa velas del Forward.</p>
    <ManualAtrTpFactorChart points={manualAtrTpStudy?.key === manualAtrTpStudyKey ? manualAtrTpStudy.points : []} symbol={symbol} atrPeriod={manualAtrPeriod} windowLabel={formatManualStudyDuration(manualForwardBackHours)} loading={manualAtrTpStudyCanRun && (!manualAtrTpStudy || manualAtrTpStudy.key !== manualAtrTpStudyKey)} error={manualAtrTpStudy?.key === manualAtrTpStudyKey ? manualAtrTpStudy.error ?? null : null} />
  </section> : null;
  const manualForwardCutStatus = replayState.active
    ? 'Estudio pausado durante Replay.'
    : manualForwardClosedBars.length <= manualTrackerEffectivePeriod
        ? `Se necesitan más de ${manualTrackerEffectivePeriod} velas cerradas de 1 minuto para este Tracker.`
        : currentManualForwardCutStudy?.loading
          ? `Optimizando TP en Back ${formatManualStudyDuration(manualForwardBackHours)} y recalculando Forward ${formatManualStudyDuration(manualForwardEvaluationHours)}…`
          : currentManualForwardCutStudy?.error
            ? currentManualForwardCutStudy.error
            : currentManualForwardCutResult?.status === 'NO_CALIBRATION_OPERATIONS'
              ? 'El tramo Back no contiene operaciones cerradas para optimizar TP.'
              : currentManualForwardCutResult?.status === 'NO_FORWARD_OPERATIONS'
                ? `Back está listo; Forward tiene ${formatManualStudyDuration(manualForwardEvaluationHours)} y no produjo operaciones cerradas.`
                : currentManualForwardCutResult?.status === 'READY'
                  ? 'Arrastra Start Back o la frontera Finish Back / Start Forward. Al soltar se recalculan el TP Back y las operaciones Forward.'
                  : 'Esperando velas cerradas del símbolo.';
  const manualForwardCutResultCard = showManualTracker && broker === 'binance' ? <section className="manual-forward-cut-card" aria-label={`Corte forward manual de ${symbol}`}>
    <header><strong>TP BACK + FORWARD · {symbol}</strong><span>BACK {formatManualStudyDuration(manualForwardBackHours)} · FORWARD {formatManualStudyDuration(manualForwardEvaluationHours)} · START Y FRONTERA ARRASTRABLES</span></header>
    <div className="manual-forward-cut-metrics">
      <article><small>START · BACK</small><b>{manualForwardClosedBars[manualForwardStartIndex] ? chartTimeLabel(manualForwardClosedBars[manualForwardStartIndex].time as UTCTimestamp, timezone, true) : '—'}</b></article>
      <article><small>FINISH · BACK</small><b>{manualForwardCutTime ? chartTimeLabel(manualForwardCutTime as UTCTimestamp, timezone, true) : '—'}</b></article>
      <article><small>START · FORWARD</small><b>{manualForwardTestStartTime ? chartTimeLabel(manualForwardTestStartTime as UTCTimestamp, timezone, true) : '—'}</b></article>
      <article><small>FINISH · FORWARD</small><b>{manualForwardTestFinishTime ? chartTimeLabel(manualForwardTestFinishTime as UTCTimestamp, timezone, true) : '—'}</b></article>
      <article><small>BALANCE FINAL · BACK</small><b className="forward-equity-carry">{currentManualForwardCutResult?.calibrationFinalBalance == null ? '—' : `${currentManualForwardCutResult.calibrationFinalBalance.toFixed(2)} USDT`}</b></article>
      <article><small>BALANCE MÁXIMO · BACK</small><b className="forward-positive">{currentManualForwardCutResult ? `${currentBackMaxBalance.toFixed(2)} USDT` : '—'}</b></article>
      <article><small>TP ÓPTIMO · BACK → FORWARD</small><b className={currentManualForwardCutResult?.targetPercent == null ? '' : 'forward-positive'}>{currentManualForwardCutResult?.targetPercent == null ? '—' : `${currentManualForwardCutResult.targetPercent.toFixed(2)}%`}</b></article>
      <article><small>PNL BACK · RESULTADO DEL SCAN</small><b className={currentManualForwardCutResult?.calibrationPnl == null ? '' : currentManualForwardCutResult.calibrationPnl >= 0 ? 'forward-positive' : 'forward-negative'}>{currentManualForwardCutResult?.calibrationPnl == null ? '—' : `${currentManualForwardCutResult.calibrationPnl >= 0 ? '+' : ''}${currentManualForwardCutResult.calibrationPnl.toFixed(2)} USDT`}</b></article>
      <article><small>OPS BACK · W/L</small><b>{currentManualForwardCutResult ? `${currentManualForwardCutResult.calibrationOperations} · ${currentManualForwardCutResult.calibrationWins}/${currentManualForwardCutResult.calibrationLosses}` : '—'}</b></article>
      <article><small>PNL FORWARD · RESULTADO</small><b className={currentManualForwardCutResult?.forwardPnl == null ? '' : currentManualForwardCutResult.forwardPnl >= 0 ? 'forward-positive' : 'forward-negative'}>{currentManualForwardCutResult?.forwardPnl == null ? '—' : `${currentManualForwardCutResult.forwardPnl >= 0 ? '+' : ''}${currentManualForwardCutResult.forwardPnl.toFixed(2)} USDT`}</b></article>
      <article><small>BALANCE FINAL · FORWARD (BASE 100)</small><b>{currentManualForwardCutResult?.forwardFinalBalance == null ? '100.00 USDT' : `${currentManualForwardCutResult.forwardFinalBalance.toFixed(2)} USDT`}</b></article>
      <article><small>BALANCE MÁXIMO · FORWARD</small><b className="forward-positive">{currentManualForwardCutResult ? `${currentForwardMaxBalance.toFixed(2)} USDT` : '—'}</b></article>
      <article><small>OPS FWD. · W/L</small><b>{currentManualForwardCutResult ? `${currentManualForwardCutResult.forwardOperations} · ${currentManualForwardCutResult.forwardWins}/${currentManualForwardCutResult.forwardLosses}` : '—'}</b></article>
      <article><small>WIN RATE · MAX DD</small><b>{currentManualForwardCutResult?.status !== 'READY' ? '—' : `${currentManualForwardCutResult.forwardWinRate.toFixed(1)}% · ${currentManualForwardCutResult.forwardMaxDrawdownPercent?.toFixed(2) ?? '—'}%`}</b></article>
    </div>
    <small className="manual-forward-cut-status" role="status">{currentManualForwardCutStudy?.loading ? '◌ ' : currentManualForwardCutResult?.calibrationPnl != null ? '● ' : '· '}{manualForwardCutStatus} · Back y Forward usan equity inicial independiente de 100 USDT; comparten reglas de Tracker y el TP se optimiza solo en Back.</small>
  </section> : null;
  const trackerFactorTable = showTracker && trackerRawSeries.length ? <section className="tracker-factor-table-panel" aria-label="Valores numéricos de volatilidad y TP"><div className="tracker-equity-title"><span>Valores numéricos · WIN</span><small>orden cronológico</small></div><div className="tracker-factor-table-scroll"><table className="tracker-factor-table"><thead><tr><th>#</th><th>Cierre</th><th>TP ROE %</th><th>LEV.</th><th>TP PRECIO %</th><th>N AP %</th><th>N CIERRE %</th><th>TP / N AP</th><th>N CIERRE / N AP</th></tr></thead><tbody>{trackerRawSeries.map((operation, index) => { const tpFactor = operation.bodyAveragePercentAtOpen > 0 ? operation.finalTargetPercent / operation.bodyAveragePercentAtOpen : 0; const volatilityRatio = operation.bodyAveragePercentAtOpen > 0 ? operation.bodyAveragePercentAtClose / operation.bodyAveragePercentAtOpen : 0; return <tr key={`factor-row-${operation.id}`}><td>{index + 1}</td><td>{new Date(Number(operation.end.time) * 1000).toLocaleString('es-MX', { timeZone: timezone, dateStyle: 'short', timeStyle: 'short' })}</td><td>{operation.finalTargetRoePercent.toFixed(3)}%</td><td>{operation.leverage.toFixed(1)}x</td><td>{operation.finalTargetPercent.toFixed(3)}%</td><td>{operation.bodyAveragePercentAtOpen.toFixed(3)}%</td><td>{operation.bodyAveragePercentAtClose.toFixed(3)}%</td><td>{tpFactor.toFixed(2)}x</td><td>{volatilityRatio.toFixed(2)}x</td></tr>; })}</tbody></table></div></section> : null;
  const trackerEquityPanel = showTracker ? <section className="tracker-stats-panel" aria-label="Estadísticas del indicador Tracker"><div className="tracker-stats-head"><div><span className="positions-kicker">TRACKER · {symbol} · 1M · 8H · SIMULACIÓN</span><div className="tracker-title-row"><h2>Estadísticas Tracker</h2></div><p>Últimas 8 horas · hasta 480 velas cerradas de 1 minuto · balance inicial {paperInitialBalance.toFixed(2)} USDT</p>{trackerDetailStatus === 'error' && <small className="tracker-detail-status tracker-detail-error" role="status" title={trackerDetailError}>Error al sincronizar: {trackerDetailError}</small>}</div><div className="tracker-final-metrics"><div><small>Resultado final</small><strong className={trackerDisplayedPnl >= 0 ? 'tracker-equity-positive' : 'tracker-equity-negative'}>{trackerDisplayedPnl >= 0 ? '+' : ''}{trackerDisplayedPnl.toFixed(4)} USDT</strong></div><div><small>Balance máximo</small><strong>{trackerMaxBalance.toFixed(4)} USDT</strong></div><div><small>Balance mínimo</small><strong>{trackerMinBalance.toFixed(4)} USDT</strong></div><div className={trackerStepPercent == null ? '' : trackerStepPercent < 2 ? 'tracker-step-low' : trackerStepPercent > 4 ? 'tracker-step-high' : 'tracker-step-in-range'} title={"Suma de cambios absolutos entre cierres en las últimas " + trackerPeriod + " velas de 1 minuto. " + trackerStepStatus}><small>% Step · {trackerPeriod} × 1m</small><strong>{trackerStepPercent == null ? '—' : trackerStepPercent.toFixed(2) + '%'}</strong><small>{trackerStepStatus}</small></div></div></div>{workerLogPanel}<div className="tracker-stats-grid"><div><small>Total operaciones</small><strong>{trackerVirtualOperations.length}</strong></div><div><small>Wins</small><strong className="tracker-stat-win">{trackerWins}</strong></div><div><small>Losses</small><strong className="tracker-stat-loss">{trackerLosses}</strong></div><div><small>Win rate</small><strong>{trackerSettled ? `${trackerWinRate.toFixed(1)}%` : '—'}</strong></div><div><small>Avg win</small><strong className={trackerAverageWinValue >= 0 ? 'tracker-stat-win' : 'tracker-stat-loss'}>{trackerWins ? trackerAverageWin.toFixed(4) + " USDT" : "—"}</strong></div><div><small>Avg loss</small><strong className="tracker-stat-loss">{trackerLosses ? trackerAverageLoss.toFixed(4) + " USDT" : "—"}</strong></div><div><small>Equity final</small><strong>{trackerDisplayedEquity.toFixed(4)} USDT</strong></div></div><div className="tracker-equity-wrap"><div className="tracker-equity-title"><span>Curva de equity simulada</span><small>{trackerClosedOperations.length} operaciones liquidadas</small></div>{trackerClosedOperations.length ? <svg className="tracker-equity-chart" viewBox={`0 0 ${trackerChartWidth} ${trackerChartHeight}`} role="img" aria-label="Curva de equity simulada"><line x1={trackerChartPadding.left} y1={trackerChartPadding.top + (1 - (paperInitialBalance - trackerChartMin) / Math.max(.000001, trackerChartMax - trackerChartMin)) * (trackerChartHeight - trackerChartPadding.top - trackerChartPadding.bottom)} x2={trackerChartWidth - trackerChartPadding.right} y2={trackerChartPadding.top + (1 - (paperInitialBalance - trackerChartMin) / Math.max(.000001, trackerChartMax - trackerChartMin)) * (trackerChartHeight - trackerChartPadding.top - trackerChartPadding.bottom)} className="tracker-equity-baseline" /><polyline points={trackerEquityPointsSvg} className={trackerEquity >= paperInitialBalance ? 'tracker-equity-line tracker-equity-line-positive tracker-equity-line-positive' : 'tracker-equity-line tracker-equity-line-negative'} />{trackerEquityCoordinates.map((point, index) => index === 0 ? <circle key="tracker-equity-start" cx={point.x} cy={point.y} r="5" className="tracker-equity-dot" /> : <circle key={`tracker-equity-${point.time}-${index}`} cx={point.x} cy={point.y} r="7" className="tracker-equity-hover-point" onPointerEnter={() => setTrackerEquityHover({ x: point.x, y: point.y, equity: point.equity, time: point.time, side: point.side, status: point.status })} onPointerLeave={() => setTrackerEquityHover(null)}><title>{new Date(point.time * 1000).toLocaleString('es-MX', { timeZone: timezone })} · Balance {point.equity.toFixed(4)} USDT</title></circle>)}{trackerEquityHover && <g className="tracker-equity-tooltip" pointerEvents="none"><rect x={Math.max(6, Math.min(trackerChartWidth - 196, trackerEquityHover.x + 10))} y={Math.max(6, trackerEquityHover.y - 62)} width="190" height="52" rx="5" /><text x={Math.max(16, Math.min(trackerChartWidth - 186, trackerEquityHover.x + 20))} y={Math.max(21, trackerEquityHover.y - 43)}>Cierre {new Date(trackerEquityHover.time * 1000).toLocaleString('es-MX', { timeZone: timezone, dateStyle: 'short', timeStyle: 'short' })}</text><text x={Math.max(16, Math.min(trackerChartWidth - 186, trackerEquityHover.x + 20))} y={Math.max(38, trackerEquityHover.y - 26)}>Balance {trackerEquityHover.equity.toFixed(4)} USDT · {trackerEquityHover.side}</text><text x={Math.max(55, trackerEquityHover.y - 9)} y={Math.max(55, trackerEquityHover.y - 9)}>{trackerEquityHover.status}</text></g>}</svg> : <p className="tracker-equity-empty">Aún no hay operaciones cerradas para graficar.</p>}<div ref={trackerSummaryHost} /></div></section> : null;
  const normalTrackerGroup = showTracker ? <section className="tracker-mode-group tracker-mode-normal" aria-label="Tracker normal y producción">
    <header className="tracker-mode-group-header"><strong>TRACKER NORMAL · PRODUCCIÓN</strong><span>Indicador, scanner, validación retrospectiva y worker</span></header>
    {broker === 'binance' && parameterCard}
    {trackerEquityPanel}{trackerFactorPanel}{trackerRawFactorPanel}{trackerFactorTable}
  </section> : null;
  const chartsRow = <div className="charts-row"><section ref={overviewStage} className={`secondary-chart ${tool ? 'drawing-mode' : ''}`} onPointerDownCapture={event => startDrawing(event, 'context')} onPointerMoveCapture={updateDrawing} onPointerUpCapture={event => finishDrawingAndCapture(event, 'context')} onPointerCancelCapture={() => { setDrawingStart(null); setDrawingEnd(null); setMoveStart(null); panStartRef.current = null; setResizeStart(null); setLassoStart(null); setLassoEnd(null); }}><div className="chart-panel-label">{interval.toUpperCase()} · CONTEXTO · {symbol}</div><div className="chart-viewport-snapshot" aria-label="Snapshot del viewport de contexto">X {overviewViewportSnapshot.bars} · Futuro {overviewViewportSnapshot.futureBars} · Y− {overviewViewportSnapshot.yBelow}% · Y+ {overviewViewportSnapshot.yAbove}%</div><div ref={overviewChartContainer} className="overview-chart" />{renderOhlcOverlay(overviewOhlcHover)}<svg className="overview-overlay" viewBox={`0 0 ${overviewSize.width} ${overviewSize.height}`} preserveAspectRatio="none" aria-hidden="true">{renderOverviewSessions()}{renderOverviewInterestMarkers()}{renderPriceLineHitAreas('context')}{[...drawings, ...productionDrawings, ...trackerLayerDrawings, ...trackerContextMirrorDrawings].map((drawing, index) => (!drawing.paper || !drawing.closed || drawing.id === visibleClosedId) && (!drawing.paper || !drawing.symbol || drawing.symbol === symbol) && (drawing.chart === 'context' || drawing.paper) ? renderDrawing(drawing, index, 'context') : null)}{tool && tool !== 'pan' && drawingStart && drawingEnd && drawingCanvas === 'context' && renderDrawing({ type: tool, chart: 'context', start: drawingStart, end: drawingEnd }, 'preview', 'context')}{lassoStart && lassoEnd && drawingCanvas === 'context' && <rect x={Math.min(lassoStart.x, lassoEnd.x)} y={Math.min(lassoStart.y, lassoEnd.y)} width={Math.abs(lassoStart.x - lassoEnd.x)} height={Math.abs(lassoStart.y - lassoEnd.y)} className="selection-lasso" />}</svg></section><section className="primary-chart"><div className="chart-panel-label">{entryInterval.toUpperCase()} · AJUSTE DE ENTRADA</div>{chartStageView}</section></div>;

  const desktopManualTrackerChartLayout = showManualTracker
    ? <div className="manual-tracker-chart-layout">{manualTrackerControlCard}{manualForwardCutResultCard}{chartsRow}{manualBalancePanel}{manualTpTargetBoardPanel}{manualAtrTpStudyPanel}{manualMaxBalanceTpPanel}{manualMinBalanceTpPanel}{manualScanMaxBalanceTpPanel}{manualScanTpHeatmapPanel}{manualScanTpCurveGridPanel}{manualScanNBalanceCurvePanel}</div>
    : chartsRow;

  return mobilePwa ? <main className="trading-shell pwa-shell">
    <header className="pwa-mobile-header"><div><span className="pwa-brand">helloworld</span><span className="pwa-market">{broker.toUpperCase()} · {entryInterval.toUpperCase()} ENTRADA · {interval.toUpperCase()} CONTEXTO</span></div><select className="pwa-symbol-select" value={broker} onChange={event => { const next = event.target.value as 'binance' | 'ctrader'; setBroker(next); setSymbol(next === 'ctrader' ? 'AUDUSD' : 'BTCUSDT'); }} aria-label="Broker"><option value="binance">Binance</option><option value="ctrader">cTrader</option></select><select className="pwa-symbol-select" value={symbol} onChange={event => setSymbol(event.target.value)} aria-label="Símbolo">{selectableSymbols.map(option => <option key={option}>{option}</option>)}</select>{manualTrackerStatusBar}{profileButton}{deploymentVersionBadge}</header>
    {manualTrackerControlCard}{manualForwardCutResultCard}<section className="pwa-chart-wrap">{chartStageView}</section>{manualBalancePanel}{manualTpTargetBoardPanel}{manualAtrTpStudyPanel}{manualMaxBalanceTpPanel}{manualMinBalanceTpPanel}{manualScanMaxBalanceTpPanel}{manualScanTpHeatmapPanel}{manualScanTpCurveGridPanel}{manualScanNBalanceCurvePanel}{scannerResultsTable}{normalTrackerGroup}{positionsTable}{paperStatsPanel}{labStudyPanel}{showBalancesPanel && <BalanceSummary paperBalance={paperEquity} revision={profileRevision} />}{showBinanceAccountPanel && <BinanceAccountPanel revision={profileRevision} />}{showCTraderAccountPanel && <CTraderAccountPanel revision={profileRevision} />}{tradingAgent}
    <nav className="pwa-bottom-nav" aria-label="Controles PWA"><button onClick={() => setTool(null)} className={!tool ? 'pwa-nav-active' : ''}>↖<span>Seleccionar</span></button><button onClick={() => setMobileSheet('indicators')} className={showSessions ? 'pwa-nav-active' : ''}>◉<span>Indicadores</span></button><button onClick={() => setShowHeikinAshi(value => !value)} className={showHeikinAshi ? 'pwa-nav-active' : ''}>HA<span>Heikin Ashi</span></button><button onClick={() => setMobileSheet('tools')} className={tool ? 'pwa-nav-active' : ''}>⌁<span>Herramientas</span></button><button onClick={() => void auth.logout()}>⇥<span>Salir</span></button></nav>
    {mobileSheet === 'indicators' && <MobileSheet title="Indicadores" onClose={() => setMobileSheet(null)}><button className={`mobile-option ${showSessions ? 'option-active' : ''}`} onClick={() => setShowSessions(value => !value)}><span><b>Sesiones de mercado</b><small>Tokyo, Londres, Nueva York y Sydney</small></span><i>{showSessions ? '✓' : ''}</i></button><button className={`mobile-option ${showTracker ? 'option-active' : ''}`} onClick={() => toggleTrackerMode('normal')}><span><b>Tracker automático</b><small>Indicador, scanner, validación retrospectiva y worker</small></span><i>{showTracker ? '✓' : ''}</i></button><button className={`mobile-option ${showManualTracker ? 'option-active' : ''}`} onClick={() => toggleTrackerMode('manual')}><span><b>Tracker Manual</b><small>Simulación separada · N {manualTrackerEffectivePeriod} · TP {manualTrackerTargetPercent.toFixed(2)}%</small></span><i>{showManualTracker ? '✓' : ''}</i></button><button className={`mobile-option ${showMaeMfeStudy ? 'option-active' : ''}`} onClick={() => setShowMaeMfeStudy(value => !value)}><span><b>Estudio MAE · MFE</b><small>Lab, tablas, gráficas y asistente</small></span><i>{showMaeMfeStudy ? '✓' : ''}</i></button><button className={`mobile-option ${showBalancesPanel ? 'option-active' : ''}`} onClick={() => setShowBalancesPanel(value => !value)}><span><b>Balances</b><small>Resumen de cuentas</small></span><i>{showBalancesPanel ? '✓' : ''}</i></button><button className={`mobile-option ${showBinanceAccountPanel ? 'option-active' : ''}`} onClick={() => setShowBinanceAccountPanel(value => !value)}><span><b>Binance · cuenta</b><small>Balance, posiciones y stream</small></span><i>{showBinanceAccountPanel ? '✓' : ''}</i></button><button className={`mobile-option ${showCTraderAccountPanel ? 'option-active' : ''}`} onClick={() => setShowCTraderAccountPanel(value => !value)}><span><b>cTrader · cuenta</b><small>Balance y posiciones</small></span><i>{showCTraderAccountPanel ? '✓' : ''}</i></button><label className="mobile-field">Intervalo<select value={interval} onChange={event => setInterval(event.target.value as typeof interval)}>{(['1s', '1m', '3m', '5m', '15m'] as const).map(value => <option key={value}>{value}</option>)}</select></label><label className="mobile-field">Zona horaria<select value={timezone} onChange={event => setTimezone(event.target.value)}>{TIMEZONES.map(([label, value]) => <option key={value} value={value}>{label}</option>)}</select></label></MobileSheet>}
    {mobileSheet === 'tools' && <MobileSheet title="Herramientas" onClose={() => setMobileSheet(null)}><div className="mobile-tool-grid"><button className={!tool ? 'option-active' : ''} onClick={() => { setTool(null); setMobileSheet(null); }}>↖<span>Seleccionar</span></button>{toolOptions.map(([key, icon, label]) => <button key={key} className={tool === key ? 'option-active' : ''} onClick={() => { chooseTool(key); setMobileSheet(null); }}>{icon}<span>{label}</span></button>)}<button onClick={() => { setDrawings(current => current.filter(drawing => drawing.paper)); activePositionIndexRef.current = null; setActivePositionIndex(null); }}>×<span>Borrar dibujos</span></button></div></MobileSheet>}
    {showProfile && <ProfileModal onClose={() => setShowProfile(false)} onSaved={() => setProfileRevision(value => value + 1)} />}{pnlCalendarModal}
  </main> : <main className="trading-shell">{desktopHeader}{desktopManualTrackerChartLayout}{scannerResultsTable}{marketScanner}{normalTrackerGroup}{positionsTable}{paperStatsPanel}{labStudyPanel}{showBalancesPanel && <BalanceSummary paperBalance={paperEquity} revision={profileRevision} />}{showBinanceAccountPanel && <BinanceAccountPanel revision={profileRevision} />}{showCTraderAccountPanel && <CTraderAccountPanel revision={profileRevision} />}{showProfile && <ProfileModal onClose={() => setShowProfile(false)} onSaved={() => setProfileRevision(value => value + 1)} />}{pnlCalendarModal}{tradingAgent}</main>;
}

function App() {
  const client = useMemo(() => createAuthClient(apiUrl), []);
  const labRoute = window.location.pathname === '/lab';
  const ctraderCallbackRoute = window.location.pathname === '/ctrader/callback';
  return <PwaRuntime config={{ appName: 'helloworld', version: '0.1.14', serviceWorkerUrl: '/sw.js?v=0.1.14', updateIntervalMs: 60_000 }}><AuthProvider client={client}><AuthSessionKeeper client={client} /><AuthGuard fallback={<Access />}>{ctraderCallbackRoute ? <CTraderOAuthCallback /> : labRoute ? <LabWindow /> : <Workspace />}</AuthGuard></AuthProvider></PwaRuntime>;
}

export default App;
