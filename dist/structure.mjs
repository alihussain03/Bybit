import { atrPercent, INTERVALS, lastCloseTime } from './core.mjs';

export const STRUCTURE_PROFILE = 'confirmed-pivots2-15m-atr-quarter-v2';
export const STRUCTURE_TIMEFRAME = '15m';
export const STRUCTURE_RULES = Object.freeze({ lookback: 200, pivotSpan: 2, minTouches: 2, touchGap: 3, clusterAtr: .25, nearAtr: .5 });

// Input consists of prior, completed candles: a pivot exists only after its right-hand bars close.
export function confirmedPivots(candles, span = STRUCTURE_RULES.pivotSpan) {
  const points = [];
  for (let i = span; i < candles.length - span; i++) {
    const neighbors = [...candles.slice(i - span, i), ...candles.slice(i + 1, i + span + 1)];
    const candle = candles[i], confirmedAt = candles[i + span].closeTime + 1;
    if (neighbors.every(c => candle.high > c.high)) points.push({ price: candle.high, index: i, kind: 'high', openTime: candle.openTime, confirmedAt });
    if (neighbors.every(c => candle.low < c.low)) points.push({ price: candle.low, index: i, kind: 'low', openTime: candle.openTime, confirmedAt });
  }
  return points;
}

// Bound each cluster's full price span; a chain of nearby prices cannot create an arbitrarily wide zone.
export function clusterPivotZones(points, atr) {
  if (!(Number.isFinite(atr) && atr > 0)) return [];
  const width = atr * STRUCTURE_RULES.clusterAtr, clusters = [];
  const sorted = points.filter(p => Number.isFinite(p.price) && p.price > 0).slice().sort((a, b) => a.price - b.price || a.index - b.index);
  for (const point of sorted) {
    const cluster = clusters.at(-1);
    const epsilon = Number.EPSILON * Math.max(1, point.price) * 8;
    if (cluster && point.price - cluster[0].price <= width + epsilon) cluster.push(point);
    else clusters.push([point]);
  }
  return clusters.flatMap(cluster => {
    const independent = [];
    for (const point of [...cluster].sort((a, b) => a.index - b.index || a.price - b.price)) {
      if (!independent.length || point.index - independent.at(-1).index >= STRUCTURE_RULES.touchGap) independent.push(point);
    }
    if (independent.length < STRUCTURE_RULES.minTouches) return [];
    const padding = width / 2;
    return [{
      lower: Math.max(Number.MIN_VALUE, cluster[0].price - padding), upper: cluster.at(-1).price + padding,
      touches: independent.length, confirmedAt: Math.max(...cluster.map(p => p.confirmedAt)),
      firstPivotTime: Math.min(...cluster.map(p => p.openTime)), lastPivotTime: Math.max(...cluster.map(p => p.openTime)),
    }];
  });
}

export function describeStructure(zones, price, previousClose, atr, direction = 'neutral') {
  const containing = zones.filter(z => price >= z.lower && price <= z.upper)
    .sort((a, b) => b.touches - a.touches || b.confirmedAt - a.confirmedAt || a.lower - b.lower)[0] || null;
  const support = containing || zones.filter(z => z.upper < price).sort((a, b) => b.upper - a.upper)[0] || null;
  const resistance = containing || zones.filter(z => z.lower > price).sort((a, b) => a.lower - b.lower)[0] || null;
  const supportGap = support ? Math.max(0, price - support.upper) : null;
  const resistanceGap = resistance ? Math.max(0, resistance.lower - price) : null;
  const supportDistancePct = supportGap == null ? null : supportGap / price * 100;
  const resistanceDistancePct = resistanceGap == null ? null : resistanceGap / price * 100;
  const supportDistanceAtr = supportGap == null ? null : supportGap / atr;
  const resistanceDistanceAtr = resistanceGap == null ? null : resistanceGap / atr;
  const nearSupport = supportDistanceAtr != null && supportDistanceAtr <= STRUCTURE_RULES.nearAtr + 1e-12;
  const nearResistance = resistanceDistanceAtr != null && resistanceDistanceAtr <= STRUCTURE_RULES.nearAtr + 1e-12;
  const brokenUp = zones.filter(z => previousClose <= z.upper && price > z.upper).sort((a, b) => b.upper - a.upper)[0] || null;
  const brokenDown = zones.filter(z => previousClose >= z.lower && price < z.lower).sort((a, b) => a.lower - b.lower)[0] || null;
  const tags = [];
  const tag = (key, label, category) => tags.push({ key, label, category });
  if (direction === 'long') {
    if (nearSupport) tag('pullback_support', 'Pullback watch · support', 'pullback');
    if (nearResistance) { tag('breakout_resistance', 'Breakout watch · resistance', 'breakout'); tag('limited_room', 'Resistance nearby', 'warning'); }
  } else if (direction === 'short') {
    if (nearResistance) tag('pullback_resistance', 'Pullback watch · resistance', 'pullback');
    if (nearSupport) { tag('breakdown_support', 'Breakdown watch · support', 'breakout'); tag('limited_room', 'Support nearby', 'warning'); }
  } else {
    if (nearSupport) tag('near_support', 'Near support', 'context');
    if (nearResistance) tag('near_resistance', 'Near resistance', 'context');
  }
  if (brokenUp) tag('closed_above', 'Closed above zone', 'breakout');
  if (brokenDown) tag('closed_below', 'Closed below zone', 'breakout');
  if (containing) tag('inside_zone', 'Inside historical zone', 'warning');
  if (!tags.length) tag('zones_identified', support && resistance ? 'Between historical zones' : 'Historical zone identified', 'context');
  const roomAheadPct = direction === 'long' ? resistanceDistancePct : direction === 'short' ? supportDistancePct : null;
  const roomAheadAtr = direction === 'long' ? resistanceDistanceAtr : direction === 'short' ? supportDistanceAtr : null;
  const notes = tags.map(t => t.label);
  if (!support) notes.push('No support identified in this lookback.');
  if (!resistance) notes.push('No resistance identified in this lookback.');
  if (brokenUp || brokenDown) notes.push('Close crossed a zone known before this candle; a retest or volume confirmation is not inferred.');
  return {
    support, resistance, insideZone: !!containing,
    supportDistancePct, resistanceDistancePct, supportDistanceAtr, resistanceDistanceAtr,
    roomAheadPct, roomAheadAtr, nearSupport, nearResistance,
    breakDirection: brokenUp ? 'up' : brokenDown ? 'down' : null, brokenZone: brokenUp || brokenDown,
    status: support && resistance ? 'available' : 'partial', tags, reason: notes.join(' '),
  };
}

const validHistory = (candles, timeframe) => !candles.some((c, i) =>
  ![c.openTime, c.closeTime, c.high, c.low, c.close].every(Number.isFinite) || c.low <= 0 ||
  c.high < c.close || c.close < c.low || c.closeTime !== c.openTime + INTERVALS[timeframe] - 1 ||
  i > 0 && c.openTime - candles[i - 1].openTime !== INTERVALS[timeframe]);

// Zones use 15m history known before the evaluated 5m candle began, including at shared close boundaries.
export function analyzeStructure(candles, { asOf, direction = 'neutral', evaluationCandles = [] } = {}) {
  const result = {
    profile: STRUCTURE_PROFILE, timeframe: STRUCTURE_TIMEFRAME, evaluationTimeframe: '5m',
    evaluatedAt: null, evaluatedPrice: null, status: 'unavailable', lookbackBars: 0, pivotCount: 0,
    atr: null, knownAt: null, zones: [], support: null, resistance: null, insideZone: false,
    supportDistancePct: null, resistanceDistancePct: null, supportDistanceAtr: null, resistanceDistanceAtr: null,
    roomAheadPct: null, roomAheadAtr: null, nearSupport: false, nearResistance: false,
    breakDirection: null, brokenZone: null,
    tags: [{ key: 'levels_unavailable', label: 'Levels unavailable', category: 'context' }],
    reason: '15m zones unavailable: insufficient, stale or invalid reference history.',
  };
  if (!Number.isFinite(asOf) || !Array.isArray(evaluationCandles)) return result;
  const evaluated = evaluationCandles.filter(c => Number.isFinite(c.closeTime) && c.closeTime < asOf).slice(-2);
  if (evaluated.length < 2 || !validHistory(evaluated, '5m') || evaluated.at(-1).closeTime !== lastCloseTime(asOf, '5m')) {
    result.reason = '15m zones unavailable: the latest two consecutive completed 5m evaluation candles are required.';
    return result;
  }
  const latest = evaluated.at(-1), previous = evaluated[0];
  result.evaluatedAt = latest.closeTime + 1; result.evaluatedPrice = latest.close;
  if (!Array.isArray(candles)) return result;
  const prior = candles.filter(c => Number.isFinite(c.closeTime) && c.closeTime < latest.openTime).slice(-STRUCTURE_RULES.lookback);
  result.lookbackBars = prior.length;
  result.knownAt = prior.at(-1)?.closeTime + 1 || null;
  if (prior.length < 14 || !validHistory(prior, STRUCTURE_TIMEFRAME) || prior.at(-1).closeTime !== lastCloseTime(latest.openTime, STRUCTURE_TIMEFRAME)) return result;
  // Freeze 15m clustering and ATR distances before the evaluated 5m bar to avoid self-created breakout levels.
  result.atr = atrPercent(prior) * prior.at(-1).close / 100;
  if (!(Number.isFinite(result.atr) && result.atr > 0)) { result.reason = '15m zones unavailable: the reference 15m ATR is zero or invalid.'; return result; }
  const points = confirmedPivots(prior), zones = clusterPivotZones(points, result.atr);
  result.pivotCount = points.length; result.zones = zones;
  if (!zones.length) { result.reason = `No repeated confirmed pivot zone found in ${prior.length} reference 15m bars.`; return result; }
  return { ...result, ...describeStructure(zones, latest.close, previous.close, result.atr, direction) };
}

// Persist raw levels, distances and rule constants alongside each exported/saved snapshot.
export function structureExportFields(structure) {
  const s = structure;
  return {
    structure_profile: s?.profile, structure_timeframe: s?.timeframe, structure_status: s?.status,
    structure_evaluation_timeframe: s?.evaluationTimeframe, structure_evaluation_close_usdt: s?.evaluatedPrice,
    structure_evaluation_close_utc: s?.evaluatedAt == null ? '' : new Date(s.evaluatedAt).toISOString(),
    structure_reference_age_minutes: s?.knownAt != null && s?.evaluatedAt != null ? (s.evaluatedAt - s.knownAt) / 60000 : null,
    structure_lookback_bars: s?.lookbackBars, structure_pivot_count: s?.pivotCount, structure_zone_count: s?.zones?.length,
    structure_known_utc: s?.knownAt == null ? '' : new Date(s.knownAt).toISOString(), structure_reference_atr: s?.atr,
    structure_pivot_span: s ? STRUCTURE_RULES.pivotSpan : null, structure_min_touches: s ? STRUCTURE_RULES.minTouches : null,
    structure_touch_gap_bars: s ? STRUCTURE_RULES.touchGap : null,
    structure_cluster_atr: s ? STRUCTURE_RULES.clusterAtr : null, structure_near_atr: s ? STRUCTURE_RULES.nearAtr : null,
    support_zone_low: s?.support?.lower, support_zone_high: s?.support?.upper, support_pivot_touches: s?.support?.touches,
    support_zone_confirmed_utc: s?.support ? new Date(s.support.confirmedAt).toISOString() : '',
    resistance_zone_low: s?.resistance?.lower, resistance_zone_high: s?.resistance?.upper, resistance_pivot_touches: s?.resistance?.touches,
    resistance_zone_confirmed_utc: s?.resistance ? new Date(s.resistance.confirmedAt).toISOString() : '',
    support_distance_pct: s?.supportDistancePct, resistance_distance_pct: s?.resistanceDistancePct,
    support_distance_atr: s?.supportDistanceAtr, resistance_distance_atr: s?.resistanceDistanceAtr,
    room_ahead_pct: s?.roomAheadPct, room_ahead_atr: s?.roomAheadAtr, inside_historical_zone: s?.insideZone,
    structure_break_direction: s?.breakDirection, structure_tags: s?.tags?.map(t => t.label).join(' | '), structure_reason: s?.reason,
    crossed_zone_low: s?.brokenZone?.lower, crossed_zone_high: s?.brokenZone?.upper,
  };
}
