export const SCREEN_DEFAULTS = Object.freeze({ minMarketCap: 250000000, minVolume: 10000000, maxSpread: 0.15, minDepth: 100000 });
export const LIQUIDITY_MAX_AGE = 120000;
export const CAP_MAX_AGE = 15 * 60000;
const valid = n => Number.isFinite(n);
const fresh = (time, now, age) => valid(time) && time > 0 && time <= now + 60000 && now - time <= age;

export function validateScreen(f) {
  for (const key of Object.keys(SCREEN_DEFAULTS)) {
    if (!valid(f[key]) || f[key] <= 0) throw Error('All four market-cap and liquidity thresholds must be positive numbers.');
  }
  if (f.maxSpread > 100) throw Error('Maximum spread must not exceed 100%.');
}

// Price indicators never participate in screening. Unknown core data fails closed.
export function screeningExclusions(row, f, { includeBook = true, includeSpread = true, now = Date.now() } = {}) {
  validateScreen(f);
  const reasons = [];
  if (!(valid(row.marketCap) && row.marketCap > 0)) reasons.push(row.capStatus && row.capStatus !== 'Verified' ? row.capStatus : 'Market cap unavailable');
  else if (!fresh(row.capTime, now, CAP_MAX_AGE)) reasons.push('Market cap stale or timestamp invalid');
  else if (row.marketCap < f.minMarketCap) reasons.push('Below market-cap minimum');
  if (!(valid(row.volume) && row.volume >= 0)) reasons.push('24h turnover unavailable');
  else if (row.volume < f.minVolume) reasons.push('Below 24h turnover minimum');
  if (!fresh(row.quoteTime, now, LIQUIDITY_MAX_AGE)) reasons.push('Ticker stale or timestamp invalid');
  if (!(valid(row.price) && row.price > 0)) reasons.push('Price unavailable');
  if (includeSpread) {
    if (!(valid(row.spread) && row.spread >= 0)) reasons.push('Spread unavailable');
    else if (row.spread > f.maxSpread) reasons.push('Spread above maximum');
  }
  if (includeBook) {
    if (!fresh(row.bookTime, now, LIQUIDITY_MAX_AGE)) reasons.push('Order book unavailable or stale');
    if (![row.bidDepth, row.askDepth].every(d => d && valid(d.amount) && d.amount >= f.minDepth)) reasons.push('Insufficient observed depth on one or both sides');
  }
  return reasons;
}

export function passesScreen(row, f, includeBook = true, now = Date.now()) {
  return screeningExclusions(row, f, { includeBook, includeSpread: includeBook, now }).length === 0;
}
