export const INTERVALS = { '1m': 60000, '5m': 300000, '15m': 900000, '30m': 1800000, '1h': 3600000, '4h': 14400000, '1d': 86400000, '1w': 604800000 };
export const BYBIT = { id: 'bybit', name: 'Bybit', origin: 'https://api.bybit.com', timePath: '/v5/market/time', pairsPath: '/v5/market/instruments-info?category=spot', tickerPath: '/v5/market/tickers?category=spot' };
export const BYBIT_INTERVALS = { '1m': '1', '5m': '5', '15m': '15', '30m': '30', '1h': '60', '4h': '240', '1d': 'D', '1w': 'W' };
export function ema(values, period) {
  const result = Array(values.length).fill(null);
  if (values.length < period) return result;
  let current = values.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  result[period - 1] = current;
  const alpha = 2 / (period + 1);
  for (let i = period; i < values.length; i++) { current += alpha * (values[i] - current); result[i] = current; }
  return result;
}
export function macd(values, fast = 12, slow = 26, signal = 9) {
  if (values.some(v => !Number.isFinite(v)) || values.length < slow + signal - 1) throw new Error('Not enough valid closing prices.');
  const f = ema(values, fast), s = ema(values, slow);
  const line = values.map((_, i) => s[i] === null ? null : f[i] - s[i]);
  const signals = ema(line.slice(slow - 1), signal);
  return line.map((value, i) => ({ macd: value, signal: i < slow - 1 ? null : signals[i - slow + 1], histogram: i < slow + signal - 2 ? null : value - signals[i - slow + 1] }));
}
export function inRange(value, low, high) { return Number.isFinite(value) && value > low && value < high; }
export function optionalNumber(raw) {
  return raw == null || String(raw).trim() === '' ? null : Number(raw);
}
export function validIndicatorBounds({low, high, rsiLow, rsiHigh}) {
  const values = [low, high, rsiLow, rsiHigh];
  return values.every(v => v == null || Number.isFinite(v)) &&
    (low == null || high == null || low < high) &&
    [rsiLow, rsiHigh].every(v => v == null || v >= 0 && v <= 100) &&
    (rsiLow == null || rsiHigh == null || rsiLow <= rsiHigh);
}
export function optionalRange(value, low, high, inclusive = false) {
  if (low == null && high == null) return true;
  return Number.isFinite(value) &&
    (low == null || (inclusive ? value >= low : value > low)) &&
    (high == null || (inclusive ? value <= high : value < high));
}
export function lastCloseTime(asOf, interval) {
  const offset = interval === '1w' ? 4 * 86400000 : 0;
  return Math.floor((asOf - offset) / INTERVALS[interval]) * INTERVALS[interval] + offset - 1;
}
export function normalizeCandles(rows, interval, asOf) {
  if (!Array.isArray(rows)) throw new Error('Invalid candle response.');
  const candles = rows.map(r => ({ openTime: Number(r[0]), closeTime: Number(r[0]) + INTERVALS[interval] - 1, high: Number(r[2]), low: Number(r[3]), close: Number(r[4]), volume: r[5] == null || r[5] === '' ? NaN : Number(r[5]), quoteVolume: r[6] == null || r[6] === '' ? NaN : Number(r[6]) })).filter(c => c.closeTime < asOf);
  if (candles.some(c => !Number.isFinite(c.openTime) || !Number.isFinite(c.closeTime) || !Number.isFinite(c.close) || c.close <= 0 || !Number.isFinite(c.high) || !Number.isFinite(c.low) || c.low <= 0 || c.high < c.close || c.low > c.close)) throw new Error('Invalid candle values.');
  return [...new Map(candles.map(c => [c.openTime, c])).values()].sort((a, b) => a.openTime - b.openTime);
}

// Wilder smoothing, seeded with a simple mean of the first full period.
export function rma(values, period = 14) {
  if (values.length < period || values.some(v => !Number.isFinite(v))) throw new Error('Not enough valid indicator history.');
  let result = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (const value of values.slice(period)) result += (value - result) / period;
  return result;
}
export function rsi(values, period = 14) {
  const changes = values.slice(1).map((v, i) => v - values[i]);
  const gain = rma(changes.map(v => Math.max(v, 0)), period);
  const loss = rma(changes.map(v => Math.max(-v, 0)), period);
  // A wholly flat history has no directional information; use neutral 50.
  return loss === 0 ? gain === 0 ? 50 : 100 : 100 - 100 / (1 + gain / loss);
}
export function atrPercent(candles, period = 14) {
  const ranges = candles.map((c, i) => i === 0 ? c.high - c.low : Math.max(c.high - c.low, Math.abs(c.high - candles[i-1].close), Math.abs(c.low - candles[i-1].close)));
  return rma(ranges, period) / candles.at(-1).close * 100;
}
export function matches(row, filter) {
  const value = filter.macdMode === 'percent' ? row.macd / row.price * 100 : row.macd;
  const nearVWAP = !filter.vwapEnabled || Number.isFinite(row.vwapDistance) && Math.abs(row.vwapDistance) <= filter.vwapTolerance + 1e-12 && (filter.vwapSide !== 'above' || row.vwapDistance >= 0) && (filter.vwapSide !== 'below' || row.vwapDistance <= 0);
  return nearVWAP && optionalRange(value, filter.low, filter.high) && optionalRange(row.rsi, filter.rsiLow, filter.rsiHigh, true) && (filter.minVolume === 0 || Number.isFinite(row.volume) && row.volume >= filter.minVolume);
}
export function selectUniverse(pairs, tickers, mode, markets = []) {
  const sorted = [...pairs].sort((a,b) => (tickers.get(b.symbol)?.volume ?? -1) - (tickers.get(a.symbol)?.volume ?? -1) || a.symbol.localeCompare(b.symbol));
  if (mode === 'volume100') {
    if (sorted.some(p => !Number.isFinite(tickers.get(p.symbol)?.volume))) throw new Error('Complete 24h volume data is required for a top-100 volume ranking. Try again or choose all pairs.');
    return sorted.slice(0, 100).map((p, i) => ({...p, volumeRank: i + 1}));
  }
  if (mode !== 'cap100') return sorted;
  const bySymbol = new Map();
  for (const m of markets) {
    const key = String(m.symbol).toUpperCase();
    bySymbol.set(key, [...(bySymbol.get(key) || []), m]);
  }
  return sorted.flatMap(p => {
    const candidates = bySymbol.get(p.base.toUpperCase()) || [];
    if (candidates.length !== 1) return [];
    const m = candidates[0], price = tickers.get(p.symbol)?.last;
    // Symbol identity is imperfect: reject duplicate symbols and a >20% price mismatch.
    if (!Number.isInteger(m.market_cap_rank) || m.market_cap_rank < 1 || m.market_cap_rank > 100 || !(m.current_price > 0) || !(price > 0) || Math.abs(price / m.current_price - 1) > .2) return [];
    return [{...p, capRank: m.market_cap_rank, coinId: m.id, coinName: m.name}];
  });
}
export function chartURL(row, context) {
  const interval = ({'1m':'1','5m':'5','15m':'15','30m':'30','1h':'60','4h':'240','1d':'D','1w':'W'})[context.timeframe];
  return `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(`BYBIT:${row.symbol}`)}&interval=${interval}`;
}
export function getPairs(payload) {
  if (payload.result?.category !== 'spot') throw new Error('Expected Bybit spot instruments.');
  const list = payload.result?.list;
  if (!Array.isArray(list)) throw new Error('Bybit returned an invalid pair list.');
  return list.filter(p => p.quoteCoin === 'USDT' && p.status === 'Trading').map(p => ({ symbol: p.symbol, base: p.baseCoin }));
}
