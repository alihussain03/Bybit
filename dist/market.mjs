import { BYBIT_INTERVALS, INTERVALS, lastCloseTime, normalizeCandles } from './core.mjs';
import { spreadPercent, validateHistory } from './discovery.mjs';

const numberOrNull = value => value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);

export function quoteMap(payload, receivedAt = Date.now()) {
  const rows = payload.result?.list;
  if (!Array.isArray(rows)) throw new Error('Invalid quote response.');
  return new Map(rows.map(t => {
    const bid = numberOrNull(t.bid1Price);
    const ask = numberOrNull(t.ask1Price);
    return [t.symbol, { bid, ask, spreadPct: spreadPercent(bid, ask), quoteReceivedAt: receivedAt }];
  }));
}

export function tickerMap(payload, receivedAt = Date.now()) {
  const rows = payload.result?.list;
  if (!Array.isArray(rows)) throw new Error('Invalid ticker response.');
  const quotes = quoteMap(payload, receivedAt);
  return new Map(rows.map(t => {
    const symbol = t.symbol, last = numberOrNull(t.lastPrice), volume = numberOrNull(t.turnover24h);
    const fractionalChange = numberOrNull(t.price24hPcnt);
    const change = fractionalChange == null ? null : fractionalChange * 100;
    return [symbol, { last, volume: volume >= 0 ? volume : null, change, ...quotes.get(symbol) }];
  }));
}

export function mergeHistory(previous, incoming, asOf) {
  return [...new Map([...previous, ...incoming].filter(c => c.closeTime < asOf).map(c => [c.openTime, c])).values()]
    .sort((a, b) => a.openTime - b.openTime).slice(-300);
}

export function createHistoryLoader(requestPage) {
  const cache = new Map();
  async function loadHistory(pair, context, signal, timeframe = context.timeframe, { minimum = 100 } = {}) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const ctx = { ...context, timeframe }, interval = INTERVALS[timeframe];
    const key = `${timeframe}:${pair.symbol}`, previous = cache.get(key) || [];
    const expected = lastCloseTime(ctx.asOf, timeframe), latest = previous.at(-1)?.closeTime;
    if (previous.length >= minimum && latest === expected) return previous;
    const missing = latest == null ? 300 : Math.ceil((expected - latest) / interval);
    const incremental = previous.length >= minimum && missing > 0 && missing < 290;
    const limit = incremental ? Math.max(3, missing + 2) : 300;
    const params = new URLSearchParams({ category: 'spot', symbol: pair.symbol, interval: BYBIT_INTERVALS[timeframe], limit: String(limit), end: String(expected) });
    const response = await requestPage(`/v5/market/kline?${params}`, ctx, signal);
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const incoming = normalizeCandles(response.result?.list, timeframe, ctx.asOf);
    const candles = mergeHistory(incremental ? previous : [], incoming, ctx.asOf);
    validateHistory(candles, ctx, minimum);
    cache.delete(key);
    cache.set(key, candles);
    if (cache.size > 600) cache.delete(cache.keys().next().value);
    return candles;
  }
  loadHistory.invalidate = (pair, context, timeframe = context.timeframe) => cache.delete(`${timeframe}:${pair.symbol}`);
  return loadHistory;
}
