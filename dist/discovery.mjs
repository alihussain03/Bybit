import { INTERVALS, atrPercent, ema, lastCloseTime } from './core.mjs';
import { classifyDirection } from './direction.mjs';
import { pullbackExclusion } from './pullback.mjs';

export const QUOTE_MAX_AGE = 45000;
export const DEFAULT_STABLE_BASES = 'USDT, USDC, FDUSD, BUSD, TUSD, DAI, USDP, USDE, USDS, USD1, USDG, PYUSD, RLUSD, FRAX, LUSD, GUSD, USDD, EUR, EURC, EURI, AEUR';
export const BEGINNER_PRESET = Object.freeze({
  timeframe: '5m', universe: 'volume100', macdMode: 'percent', setupFocus: 'pullbacks',
  lower: null, upper: null, rsiLow: null, rsiHigh: null, minVolume: 0,
  minRecentVolume: 25000, maxSpread: 0.1, minRelativeVolume: null,
  minAtr: null, maxAtr: null, excludeStable: true,
  stableBases: DEFAULT_STABLE_BASES, vwapEnabled: false, vwapFilter: false,
  vwapTolerance: 0.5, vwapSide: 'both',
  rankBy: 'pullbackStage', resultLimit: '15', directionFilter: 'all',
});

export function stableBases(raw = DEFAULT_STABLE_BASES) {
  return new Set(String(raw).split(/[\s,;]+/).filter(Boolean).map(s => s.toUpperCase()));
}

export function spreadPercent(bid, ask) {
  return Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid
    ? (ask - bid) / ((ask + bid) / 2) * 100 : null;
}

export function quoteStatus(row, now = Date.now()) {
  if (!Number.isFinite(row.spreadPct) || !Number.isFinite(row.quoteReceivedAt)) return 'unavailable';
  const age = now - row.quoteReceivedAt;
  return age > QUOTE_MAX_AGE || age < -5000 ? 'stale' : 'fresh';
}

export function validateHistory(candles, context, minimum = 100) {
  const skip = message => { const error = new Error(message); error.skipPair = true; throw error; };
  if (candles.length < minimum) skip(`Only ${candles.length} completed ${context.timeframe} candles; at least ${minimum} required.`);
  if (candles.some((c, i) => i > 0 && c.openTime - candles[i - 1].openTime !== INTERVALS[context.timeframe])) skip('Candle history contains a gap.');
  if (candles.at(-1).closeTime !== lastCloseTime(context.asOf, context.timeframe)) skip('The latest expected completed candle is unavailable (stale data).');
}

// Fixed five-minute discovery windows stay comparable even if advanced indicators use another timeframe.
export function discoveryMetrics(candles, context) {
  validateHistory(candles, { ...context, timeframe: '5m' }, 21);
  const window = candles.slice(-21), last = window.at(-1), previous = window.slice(0, -1);
  if (window.some(c => !Number.isFinite(c.quoteVolume) || c.quoteVolume < 0)) {
    const error = new Error('Five-minute USDT volume is missing or invalid; base volume is not substituted.');
    error.skipPair = true; throw error;
  }
  const average = previous.reduce((sum, c) => sum + c.quoteVolume, 0) / 20;
  const ranges = previous.map(c => c.high - c.low).sort((a, b) => a - b);
  const medianRange = (ranges[9] + ranges[10]) / 2;
  const recentLargestRange = Math.max(...window.slice(-3).map(c => c.high - c.low));
  const spikeRatio = medianRange > 0 ? recentLargestRange / medianRange : null;
  const closes = candles.map(c => c.close);
  const ema9 = ema(closes, 9).at(-1), ema21 = ema(closes, 21).at(-1);
  const change5m = (last.close / window.at(-2).close - 1) * 100;
  const change15m = (last.close / window.at(-4).close - 1) * 100;
  const directionData = classifyDirection({ close: last.close, ema9, ema21, change5m, change15m });
  return {
    volume5m: last.quoteVolume,
    volume15m: window.slice(-3).reduce((sum, c) => sum + c.quoteVolume, 0),
    relativeVolume: average > 0 ? last.quoteVolume / average : null,
    baselineVolume5m: average,
    change5m, change15m, close5m: last.close,
    ema9_5m: ema9, ema21_5m: ema21,
    ...directionData,
    atr5m: atrPercent(candles),
    spikeRatio,
    spikeWarning: medianRange === 0 ? recentLargestRange > 0 : spikeRatio >= 3,
    discoveryCloseTime: last.closeTime,
  };
}

export function discoveryExclusions(row, filter, now = Date.now()) {
  const reasons = [];
  if (filter.setupFocus === 'pullbacks') { const reason = pullbackExclusion(row.pullback); if (reason) reasons.push(reason); }
  if (filter.excludeStable && stableBases(filter.stableBases).has(row.base.toUpperCase())) reasons.push('Stablecoin base');
  if (!Number.isFinite(row.volume5m) || !Number.isFinite(row.volume15m) || !Number.isFinite(row.relativeVolume)) reasons.push('Activity unavailable');
  if (filter.minRecentVolume > 0 && (!Number.isFinite(row.volume5m) || row.volume5m < filter.minRecentVolume)) reasons.push('Low recent volume');
  if (filter.maxSpread != null) {
    const status = quoteStatus(row, now);
    if (status !== 'fresh') reasons.push(status === 'stale' ? 'Stale quote' : 'Spread unavailable');
    else if (row.spreadPct > filter.maxSpread + 1e-12) reasons.push('Wide spread');
  }
  if (filter.minRelativeVolume != null && (!Number.isFinite(row.relativeVolume) || row.relativeVolume < filter.minRelativeVolume)) reasons.push('Low relative volume');
  if (filter.minAtr != null && (!Number.isFinite(row.atr5m) || row.atr5m < filter.minAtr)) reasons.push('Below movement minimum');
  if (filter.maxAtr != null && (!Number.isFinite(row.atr5m) || row.atr5m > filter.maxAtr)) reasons.push('Above movement maximum');
  return reasons;
}

export function compareDiscovery(a, b) {
  // Explainable ordering, without a probability or an opaque combined score.
  for (const [key, direction] of [['relativeVolume', -1], ['volume15m', -1], ['spreadPct', 1]]) {
    const x = a[key], y = b[key], validX = Number.isFinite(x), validY = Number.isFinite(y);
    if (validX !== validY) return validX ? -1 : 1;
    if (validX && x !== y) return (x - y) * direction;
  }
  return a.base.localeCompare(b.base);
}

export function candidateReasons(row, now = Date.now()) {
  const parts = [];
  if (row.directionReason) parts.push(row.directionReason);
  if (row.pullback && row.pullback.reason !== row.directionReason) parts.push(row.pullback.reason);
  parts.push(Number.isFinite(row.relativeVolume) ? `${row.relativeVolume.toFixed(2)}× recent average activity` : 'Relative activity unavailable');
  if (quoteStatus(row, now) === 'fresh') parts.push(`${row.spreadPct.toFixed(3)}% spread`);
  else parts.push(quoteStatus(row, now) === 'stale' ? 'Quote is stale' : 'Spread unavailable');
  if (Number.isFinite(row.change15m)) parts.push(`15m price ${row.change15m > 0 ? '+' : ''}${row.change15m.toFixed(2)}%`);
  if (row.spikeWarning) parts.push('Recent candle range ≥3× usual, or movement after a flat baseline');
  return parts;
}
