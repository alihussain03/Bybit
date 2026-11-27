import { BYBIT_INTERVALS, INTERVALS, lastCloseTime, normalizeCandles } from './core.mjs';

const DAY = 86400000;
function unavailable(message) {
  const error = new Error(message);
  error.skipPair = true;
  return error;
}
export function sessionStart(asOf, timeframe) {
  if (!INTERVALS[timeframe] || INTERVALS[timeframe] >= DAY) throw unavailable('Daily VWAP requires an intraday timeframe (1m–4h).');
  // The session belongs to the last completed candle, including just after midnight.
  return Math.floor(lastCloseTime(asOf, timeframe) / DAY) * DAY;
}
export function dailyVWAP(candles, context) {
  const start = sessionStart(context.asOf, context.timeframe);
  const end = lastCloseTime(context.asOf, context.timeframe);
  const interval = INTERVALS[context.timeframe];
  const session = [...new Map(candles.filter(c => c.openTime >= start && c.closeTime <= end).map(c => [c.openTime, c])).values()].sort((a,b) => a.openTime - b.openTime);
  const count = (end + 1 - start) / interval;
  if (session.length !== count || session.some((c,i) => c.openTime !== start + i*interval || c.closeTime !== c.openTime + interval - 1)) throw unavailable('Daily VWAP unavailable: incomplete session history from 00:00 UTC.');
  if (session.some(c => !Number.isFinite(c.volume) || c.volume < 0 || !Number.isFinite(c.high) || !Number.isFinite(c.low) || !Number.isFinite(c.close) || c.low <= 0 || c.high < c.close || c.close < c.low)) throw unavailable('Daily VWAP unavailable: invalid price or base-volume data.');
  const volume = session.reduce((sum,c) => sum + c.volume, 0);
  if (!(volume > 0)) throw unavailable('Daily VWAP unavailable: zero session volume.');
  const vwap = session.reduce((sum,c) => sum + (c.high + c.low + c.close) / 3 * c.volume, 0) / volume;
  if (!Number.isFinite(vwap) || vwap <= 0) throw unavailable('Daily VWAP unavailable: invalid weighted price.');
  return {vwap, vwapDistance:(session.at(-1).close - vwap) / vwap * 100, vwapSessionStart:start, vwapCandles:count};
}
export async function loadDailyVWAP(initial, pair, context, requestPage, signal) {
  const start = sessionStart(context.asOf, context.timeframe);
  let candles = initial;
  // One-minute sessions can exceed the existing 300-bar indicator window.
  // Backfill separately, preserving the MACD/RSI warmup history and snapshot.
  for (let page = 0; page < 6 && candles[0]?.openTime > start; page++) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const oldest = candles[0].openTime;
    const params = new URLSearchParams({category:'spot', symbol:pair.symbol, interval:BYBIT_INTERVALS[context.timeframe], limit:'1000', end:String(oldest-1)});
    const data = await requestPage(`/v5/market/kline?${params}`, context, signal);
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const earlier = normalizeCandles(data.result?.list, context.timeframe, context.asOf).filter(c => c.openTime < oldest);
    if (!earlier.length) break;
    candles = [...earlier, ...candles];
  }
  return dailyVWAP(candles, context);
}
