export const DIRECTION_PROFILE = 'ema9-21-and-5m-15m-v1';
export const DIRECTION_LABELS = Object.freeze({ long: 'Bullish alignment', short: 'Bearish alignment', neutral: 'Mixed / neutral' });

// A symmetric, closed-candle screening heuristic, not an entry or crossover signal.
export function classifyDirection({ close, ema9, ema21, change5m, change15m }) {
  if (![close, ema9, ema21, change5m, change15m].every(Number.isFinite) || close <= 0 || ema9 <= 0 || ema21 <= 0) {
    return { direction: 'neutral', directionReason: 'Direction unavailable: incomplete trend or price-change data.', directionProfile: DIRECTION_PROFILE };
  }
  if (close > ema9 && ema9 > ema21 && change5m > 0 && change15m > 0) {
    return { direction: 'long', directionReason: '5m close > EMA9 > EMA21; 5m and 15m prices rising.', directionProfile: DIRECTION_PROFILE };
  }
  if (close < ema9 && ema9 < ema21 && change5m < 0 && change15m < 0) {
    return { direction: 'short', directionReason: '5m close < EMA9 < EMA21; 5m and 15m prices falling.', directionProfile: DIRECTION_PROFILE };
  }
  return { direction: 'neutral', directionReason: 'Trend averages and recent price changes do not align in one direction.', directionProfile: DIRECTION_PROFILE };
}

export function matchesDirection(row, selected = 'all') {
  return selected === 'all' || (row.direction || 'neutral') === selected;
}

export function groupDirections(rows) {
  const groups = { long: [], short: [], neutral: [] };
  for (const row of rows) groups[row.direction === 'long' || row.direction === 'short' ? row.direction : 'neutral'].push(row);
  return groups;
}
