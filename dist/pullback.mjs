import { atrPercent, ema, INTERVALS, lastCloseTime } from './core.mjs';

export const PULLBACK_PROFILE = 'confirmed15m-ema9-21-pullback5m-v1';
export const PULLBACK_RULES = Object.freeze({ recentBars: 3, retreatLookback: 6, minRetreatAtr: .5, zoneToleranceAtr: .25, maxExtensionAtr: 2, maxMoveAtr: 3, maxRangeAtr: 2.5 });
export const PULLBACK_LABELS = Object.freeze({ watch: 'Pullback forming · wait', turning: 'Pullback turning · review', extended: 'Extended move · wait', invalidated: 'Trend boundary lost', no_pullback: 'No pullback near averages', no_trend: 'Trend not confirmed', unavailable: 'Pullback data unavailable' });
export const isPullback = setup => ['watch', 'turning'].includes(setup?.status);
export const pullbackStage = setup => setup?.status === 'turning' ? 2 : setup?.status === 'watch' ? 1 : 0;

const validHistory = (bars, timeframe) => bars.every((c, i) =>
  [c.openTime, c.closeTime, c.high, c.low, c.close].every(Number.isFinite) && c.low > 0 && c.high >= c.close && c.close >= c.low &&
  c.closeTime === c.openTime + INTERVALS[timeframe] - 1 && (!i || c.openTime - bars[i - 1].openTime === INTERVALS[timeframe]));

// Screening context only. References exclude the evaluated move; no future candle confirms a turn.
export function analyzePullback(candles, trendCandles, { asOf } = {}) {
  const result = { profile: PULLBACK_PROFILE, status: 'unavailable', trendDirection: 'neutral', reason: 'Consecutive completed 5m and prior 15m trend history are required.', evaluatedAt: null, trendKnownAt: null, trendEma9: null, trendEma21: null, trendEma21Previous: null, referenceEma9: null, referenceEma21: null, referenceAtr: null, referenceAtrKnownAt: null, extensionAtr: null, move15mAtr: null, largestRangeAtr: null, retreatAtr: null, touchAt: null };
  const finish = (status, reason) => ({ ...result, status, reason });
  if (!Number.isFinite(asOf) || !Array.isArray(candles) || !Array.isArray(trendCandles)) return result;
  const bars = candles.filter(c => Number.isFinite(c.closeTime) && c.closeTime < asOf).slice(-300);
  if (bars.length < 30 || !validHistory(bars, '5m') || bars.at(-1).closeTime !== lastCloseTime(asOf, '5m')) return result;
  const last = bars.at(-1), previous = bars.at(-2), index = bars.length - 1;
  result.evaluatedAt = last.closeTime + 1;
  // A 15m bar closing alongside the evaluated 5m candle cannot establish its prior trend.
  const trend = trendCandles.filter(c => Number.isFinite(c.closeTime) && c.closeTime < last.openTime).slice(-300);
  if (trend.length < 22 || !validHistory(trend, '15m') || trend.at(-1).closeTime !== lastCloseTime(last.openTime, '15m')) return result;
  const trendCloses = trend.map(c => c.close), trendFast = ema(trendCloses, 9), trendSlow = ema(trendCloses, 21);
  result.trendKnownAt = trend.at(-1).closeTime + 1;
  result.trendEma9 = trendFast.at(-1); result.trendEma21 = trendSlow.at(-1); result.trendEma21Previous = trendSlow.at(-2);
  const closes = bars.map(c => c.close), fast = ema(closes, 9), slow = ema(closes, 21);
  const reference = bars.slice(0, -PULLBACK_RULES.recentBars), baseIndex = reference.length - 1;
  const atr = atrPercent(reference) * reference.at(-1).close / 100;
  result.referenceAtr = atr; result.referenceAtrKnownAt = reference.at(-1).closeTime + 1;
  result.referenceEma9 = fast[index - 1]; result.referenceEma21 = slow[index - 1];
  if (!(Number.isFinite(atr) && atr > 0)) return finish('unavailable', 'Pullback context unavailable: pre-move 5m ATR is zero or invalid.');
  const long = result.trendEma9 > result.trendEma21 && result.trendEma21 > result.trendEma21Previous && fast[baseIndex] > slow[baseIndex];
  const short = result.trendEma9 < result.trendEma21 && result.trendEma21 < result.trendEma21Previous && fast[baseIndex] < slow[baseIndex];
  if (!long && !short) return finish('no_trend', 'Prior 15m EMA9/EMA21 and EMA21 slope do not agree with the pre-pullback 5m trend.');
  const sign = long ? 1 : -1;
  result.trendDirection = long ? 'long' : 'short';
  result.extensionAtr = sign * (last.close - result.referenceEma21) / atr;
  result.move15mAtr = sign * (last.close - reference.at(-1).close) / atr;
  result.largestRangeAtr = Math.max(...bars.slice(-PULLBACK_RULES.recentBars).map(c => c.high - c.low)) / atr;
  const tolerance = PULLBACK_RULES.zoneToleranceAtr * atr, epsilon = 1e-10;
  if (result.extensionAtr < -PULLBACK_RULES.zoneToleranceAtr - epsilon || sign * (last.close - result.trendEma21) <= 0) return finish('invalidated', 'Price crossed the allowed 5m EMA21 boundary or lost the confirmed 15m trend average.');
  const extended = [];
  if (result.extensionAtr > PULLBACK_RULES.maxExtensionAtr + epsilon) extended.push(`${result.extensionAtr.toFixed(2)} pre-move ATR from 5m EMA21`);
  if (result.move15mAtr > PULLBACK_RULES.maxMoveAtr + epsilon) extended.push(`${result.move15mAtr.toFixed(2)} pre-move ATR travelled in 15m`);
  if (result.largestRangeAtr > PULLBACK_RULES.maxRangeAtr + epsilon) extended.push(`${result.largestRangeAtr.toFixed(2)} pre-move ATR recent candle range`);
  if (extended.length) return finish('extended', `Extended move: ${extended.join('; ')}. Wait for a new pullback instead of treating alignment as an entry.`);
  const touches = [];
  for (let i = bars.length - PULLBACK_RULES.recentBars; i < bars.length; i++) {
    const bar = bars[i], prior = bars.slice(Math.max(0, i - PULLBACK_RULES.retreatLookback), i);
    const extreme = long ? Math.max(...prior.map(c => c.close)) : Math.min(...prior.map(c => c.close));
    const retreat = sign * (extreme - bar.close) / atr;
    const lower = Math.min(fast[i - 1], slow[i - 1]), upper = Math.max(fast[i - 1], slow[i - 1]);
    if (retreat + epsilon >= PULLBACK_RULES.minRetreatAtr && bar.low <= upper + tolerance && bar.high >= lower - tolerance && sign * (bar.close - slow[i - 1]) >= -tolerance - atr * epsilon) touches.push({ index: i, retreat, at: bar.closeTime + 1 });
  }
  const touch = touches.at(-1);
  if (!touch) return finish('no_pullback', 'No recent close retreated at least 0.5 pre-move ATR into the 5m EMA9–EMA21 area.');
  result.retreatAtr = touch.retreat; result.touchAt = touch.at;
  const turning = touches.some(t => t.index < index) && sign * (last.close - previous.close) > 0 && sign * (last.close - (long ? previous.high : previous.low)) > 0 && sign * (last.close - result.referenceEma9) > 0;
  if (turning) return finish('turning', `${long ? 'Bullish' : 'Bearish'} 15m trend; a recent 5m pullback touched the averages and the latest close ${long ? 'reclaimed the previous high' : 'lost the previous low'}. Review the turn; continuation is unconfirmed.`);
  if (sign * (last.close - result.referenceEma9) <= tolerance + atr * epsilon) return finish('watch', `${long ? 'Bullish' : 'Bearish'} 15m trend; a 5m pullback is near EMA9–EMA21. Wait: a turn back with the trend is not confirmed.`);
  return finish('no_pullback', 'The recent pullback has left the average area without the defined turning close.');
}

export function setupDirection(alignment, pullback, focus = 'all') {
  return focus === 'pullbacks'
    ? { direction: pullback.trendDirection, directionReason: pullback.reason, directionProfile: PULLBACK_PROFILE }
    : { direction: alignment.direction, directionReason: alignment.directionReason, directionProfile: alignment.directionProfile };
}

export function pullbackExclusion(setup) {
  if (isPullback(setup)) return null;
  return ({ extended: 'Extended move', invalidated: 'Pullback trend boundary lost', no_pullback: 'No pullback near averages', no_trend: 'Pullback trend not confirmed' })[setup?.status] || 'Pullback history unavailable';
}

export function pullbackExportFields(setup) {
  return {
    pullback_profile: setup?.profile, pullback_status: setup?.status, pullback_reason: setup?.reason, pullback_trend_direction: setup?.trendDirection,
    pullback_evaluated_utc: setup?.evaluatedAt == null ? '' : new Date(setup.evaluatedAt).toISOString(),
    pullback_trend_known_utc: setup?.trendKnownAt == null ? '' : new Date(setup.trendKnownAt).toISOString(),
    pullback_trend_ema9_15m: setup?.trendEma9, pullback_trend_ema21_15m: setup?.trendEma21, pullback_trend_ema21_previous_15m: setup?.trendEma21Previous,
    pullback_reference_ema9_5m: setup?.referenceEma9, pullback_reference_ema21_5m: setup?.referenceEma21, pullback_reference_atr_5m: setup?.referenceAtr,
    pullback_atr_known_utc: setup?.referenceAtrKnownAt == null ? '' : new Date(setup.referenceAtrKnownAt).toISOString(),
    pullback_extension_atr: setup?.extensionAtr, pullback_move_15m_atr: setup?.move15mAtr, pullback_recent_range_atr: setup?.largestRangeAtr, pullback_retreat_atr: setup?.retreatAtr,
    pullback_touch_utc: setup?.touchAt == null ? '' : new Date(setup.touchAt).toISOString(),
    ...Object.fromEntries(Object.entries(PULLBACK_RULES).map(([key, value]) => [`pullback_rule_${key.replace(/[A-Z]/g, c => '_' + c.toLowerCase())}`, setup ? value : null])),
  };
}
