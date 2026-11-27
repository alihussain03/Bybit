import assert from 'node:assert/strict';
import { INTERVALS, lastCloseTime, normalizeCandles } from './dist/core.mjs';
import { BEGINNER_PRESET, QUOTE_MAX_AGE, candidateReasons, compareDiscovery, discoveryExclusions, discoveryMetrics, quoteStatus, spreadPercent, stableBases } from './dist/discovery.mjs';
import { createHistoryLoader, mergeHistory, quoteMap, tickerMap } from './dist/market.mjs';

const interval = 300000, start = Date.parse('2026-11-19T00:00:00Z');
const candle = (i, quoteVolume = 10000) => ({ openTime: start + i * interval, closeTime: start + (i + 1) * interval - 1, high: 102, low: 98, close: 100, volume: 100, quoteVolume });
const bars = Array.from({ length: 100 }, (_, i) => candle(i));
bars[97] = { ...bars[97], close: 99 };
bars[98] = { ...bars[98], close: 101 };
bars[99] = { ...bars[99], close: 102, quoteVolume: 25000 };
const context = { timeframe: '5m', asOf: start + 100 * interval + 10000 };
const result = discoveryMetrics(bars, context);
assert.equal(result.volume5m, 25000);
assert.equal(result.volume15m, 45000);
assert.equal(result.baselineVolume5m, 10000);
assert.equal(result.relativeVolume, 2.5, 'The evaluated candle must not enter its own baseline');
assert.ok(Math.abs(result.change5m - (102 / 101 - 1) * 100) < 1e-10);
assert.ok(Math.abs(result.change15m - 2) < 1e-10, 'Rolling 15m compares with three bars earlier');
assert.ok(Math.abs(result.atr5m - 4 / 102 * 100) < 1e-10);
assert.equal(result.spikeWarning, false);
assert.equal(result.discoveryCloseTime, bars.at(-1).closeTime);
assert.deepEqual(discoveryMetrics(bars, { ...context, timeframe: '1h' }), result, 'Discovery stays on 5m even with other indicator timeframes');
assert.throws(() => discoveryMetrics(bars.slice(-20), context), /at least 21/);
assert.throws(() => discoveryMetrics(bars.filter((_, i) => i !== 90), context), /gap/);
assert.throws(() => discoveryMetrics(bars, { ...context, asOf: context.asOf + interval }), /stale/);
assert.throws(() => discoveryMetrics(bars.map((c, i) => i === 99 ? { ...c, quoteVolume: NaN } : c), context), /base volume is not substituted/);
assert.throws(() => discoveryMetrics(bars.map((c, i) => i === 99 ? { ...c, quoteVolume: -1 } : c), context), /invalid/);
assert.equal(discoveryMetrics(bars.map(c => ({ ...c, quoteVolume: 0 })), context).relativeVolume, null);
assert.equal(discoveryMetrics(bars.map((c, i) => i === 98 ? { ...c, high: 112, low: 98 } : c), context).spikeWarning, true);
assert.equal(discoveryMetrics(bars.map((c, i) => ({ ...c, high: i === 99 ? 103 : 100, low: 100, close: 100 })), context).spikeWarning, true);
console.log('Passed: independently derived 5m/15m quote volume, relative volume baseline, rolling price changes, ATR%, spike flags, gaps, stale history and missing-volume rejection.');

const bybitRaw = [[String(start), '100', '102', '98', '101', '8', '803']];
const normalized = normalizeCandles(bybitRaw, '5m', start + interval);
assert.equal(normalized[0].volume, 8);
assert.equal(normalized[0].quoteVolume, 803);
assert.ok(Number.isNaN(normalizeCandles([[...bybitRaw[0].slice(0, 6), '']], '5m', start + interval)[0].quoteVolume), 'Missing Bybit turnover must not be replaced with base volume');
assert.ok(Math.abs(spreadPercent(99.95, 100.05) - .1) < 1e-12);
assert.equal(spreadPercent(100, 100), 0);
for (const [bid, ask] of [[0, 1], [101, 100], [NaN, 100], [100, null], [100, Infinity]]) assert.equal(spreadPercent(bid, ask), null);
const now = start + 100 * interval;
const row = { base: 'ABC', ...result, bid: 99.95, ask: 100.05, spreadPct: .1, quoteReceivedAt: now };
const filter = { minRecentVolume: 25000, maxSpread: .1, minRelativeVolume: null, minAtr: null, maxAtr: null, excludeStable: true };
assert.deepEqual(discoveryExclusions(row, filter, now), [], 'Volume and spread bounds are inclusive');
assert.deepEqual(discoveryExclusions({ ...row, volume5m: 24999 }, filter, now), ['Low recent volume']);
assert.deepEqual(discoveryExclusions({ ...row, spreadPct: .100001 }, filter, now), ['Wide spread']);
assert.deepEqual(discoveryExclusions(row, filter, now + QUOTE_MAX_AGE + 1), ['Stale quote']);
assert.deepEqual(discoveryExclusions({ ...row, spreadPct: null }, filter, now), ['Spread unavailable']);
assert.deepEqual(discoveryExclusions({ ...row, spreadPct: null }, { ...filter, maxSpread: null }, now), []);
assert.ok(discoveryExclusions({ ...row, relativeVolume: null }, filter, now).includes('Activity unavailable'));
assert.equal(quoteStatus(row, now + QUOTE_MAX_AGE), 'fresh');
assert.equal(quoteStatus(row, now - 5001), 'stale');
assert.ok(discoveryExclusions({ ...row, base: 'USDC' }, filter, now).includes('Stablecoin base'));
assert.ok(!discoveryExclusions({ ...row, base: 'USDC' }, { ...filter, stableBases: 'DAI' }, now).includes('Stablecoin base'));
assert.deepEqual([...stableBases('usdc, DAI;\nusdt')], ['USDC', 'DAI', 'USDT']);
assert.ok(discoveryExclusions(row, { ...filter, minRelativeVolume: 3, minAtr: 5, maxAtr: 1 }, now).includes('Low relative volume'));
assert.ok(discoveryExclusions(row, { ...filter, minAtr: 5 }, now).includes('Below movement minimum'));
assert.ok(discoveryExclusions(row, { ...filter, maxAtr: 1 }, now).includes('Above movement maximum'));
const ordered = [
  { base: 'C', relativeVolume: 2, volume15m: 30000, spreadPct: .08 },
  { base: 'B', relativeVolume: 2, volume15m: 30000, spreadPct: .02 },
  { base: 'A', relativeVolume: 2, volume15m: 60000, spreadPct: .09 },
  { base: 'D', relativeVolume: 4, volume15m: 30000, spreadPct: .08 },
  { base: 'E', relativeVolume: null, volume15m: 900000, spreadPct: 0 },
].sort(compareDiscovery);
assert.deepEqual(ordered.map(r => r.base), ['D', 'A', 'B', 'C', 'E']);
assert.ok(candidateReasons(row, now).join(' ').includes('2.50×'));
assert.ok(candidateReasons({ ...row, spikeWarning: true }, now).join(' ').includes('Recent candle'));
assert.equal(BEGINNER_PRESET.timeframe, '5m'); assert.equal(BEGINNER_PRESET.lower, null); assert.equal(BEGINNER_PRESET.rsiHigh, null);
console.log('Passed: actual Bybit quote-volume normalization, spread math, stale/invalid quotes, inclusive limits, stable-base overrides and transparent ranking tie-breaks.');

const quote = quoteMap({ result: { list: [{ symbol: 'ABCUSDT', bid1Price: '99', ask1Price: '101' }] } }, now).get('ABCUSDT');
assert.deepEqual(quote, { bid: 99, ask: 101, spreadPct: 2, quoteReceivedAt: now });
assert.equal(quoteMap({ result: { list: [{ symbol: 'X', bid1Price: '', ask1Price: '1' }] } }, now).get('X').spreadPct, null);
const bybitTicker = { symbol: 'ABCUSDT', lastPrice: '102', turnover24h: '1000000', volume24h: '123', price24hPcnt: '0.02', bid1Price: '101', ask1Price: '102' };
const ticker = tickerMap({ result: { list: [bybitTicker] } }, now).get('ABCUSDT');
assert.equal(ticker.last, 102);
assert.equal(ticker.volume, 1000000, 'Bybit turnover is USDT volume, separate from base volume');
assert.equal(ticker.change, 2, 'Fractional 24h change becomes a percentage');
assert.equal(ticker.bid, 101); assert.equal(ticker.ask, 102);
for (const missing of ['', undefined]) {
  const invalid = tickerMap({ result: { list: [{ ...bybitTicker, turnover24h: missing, price24hPcnt: missing, ask1Price: missing }] } }, now).get('ABCUSDT');
  assert.equal(invalid.volume, null); assert.equal(invalid.change, null); assert.equal(invalid.spreadPct, null);
}
assert.throws(() => quoteMap({}), /Invalid/);
assert.throws(() => tickerMap({ result: {} }), /Invalid/);
console.log('Passed: Bybit quote parsing, missing quotes/volume rejection and quote-currency ticker selection.');

const raw = c => [String(c.openTime), c.close, c.high, c.low, c.close, c.volume, c.quoteVolume];
{
  const history = Array.from({ length: 305 }, (_, i) => candle(i));
  const calls = [];
  let ctx = { timeframe: '5m', asOf: start + 300 * interval + 10000 };
  const loader = createHistoryLoader(async path => {
    const url = new URL(path, 'https://test.invalid'), params = url.searchParams;
    assert.equal(url.pathname, '/v5/market/kline');
    const limit = Number(params.get('limit')); calls.push(limit);
    const end = Number(params.get('end'));
    assert.equal(params.get('category'), 'spot'); assert.equal(params.get('interval'), '5');
    const chosen = history.filter(c => c.closeTime < ctx.asOf && c.openTime <= end).slice(-limit);
    const rows = chosen.map(raw);
    return { retCode: 0, result: { category: 'spot', list: rows.reverse() } };
  });
  const pair = { symbol: 'ABCUSDT' }, signal = new AbortController().signal;
  const initial = await loader(pair, ctx, signal);
  assert.equal(initial.length, 300); assert.deepEqual(calls, [300]);
  const cached = await loader(pair, ctx, signal);
  assert.equal(cached, initial); assert.equal(calls.length, 1, 'Same completed cutoff reuses immutable candle history');
  ctx = { ...ctx, asOf: ctx.asOf + interval };
  const extended = await loader(pair, ctx, signal);
  assert.deepEqual(calls, [300, 3], 'A new candle only requests a small recent page');
  assert.equal(extended.length, 300); assert.equal(extended.at(-1).openTime, history[300].openTime);
  assert.equal(initial.at(-1).openTime, history[299].openTime, 'Cached arrays must not be mutated by extending');
  assert.equal(extended[0].openTime, history[1].openTime);
  loader.invalidate(pair, ctx);
  await loader(pair, ctx, signal);
  assert.equal(calls.at(-1), 300, 'Rejected activity history can be invalidated and reloaded at the same cutoff');
  const abort = new AbortController(); abort.abort();
  await assert.rejects(() => loader(pair, ctx, abort.signal), { name: 'AbortError' });
  ctx = { ...ctx, asOf: start + 700 * interval + 10000 };
  await assert.rejects(() => loader(pair, ctx, signal), /stale/);
  assert.equal(calls.at(-1), 300, 'Long gaps require full warmup');
}
const merged = mergeHistory(bars.slice(-3), [{ ...bars.at(-1), quoteVolume: 50000 }, candle(100)], context.asOf);
assert.equal(merged.length, 3); assert.equal(merged.at(-1).quoteVolume, 50000);
const gapLoader = createHistoryLoader(async () => ({ retCode: 0, result: { list: bars.filter((_, i) => i !== 50).map(raw) } }));
await assert.rejects(() => gapLoader({ symbol: 'ABCUSDT' }, context, new AbortController().signal), /at least 100/);
console.log('Passed: Bybit incremental history, cache reuse, deduplication, cutoff exclusion, long-gap reload, insufficient history and cancellation.');

for (const [timeframe, apiInterval] of Object.entries({ '1m': '1', '5m': '5', '15m': '15', '30m': '30', '1h': '60', '4h': '240', '1d': 'D', '1w': 'W' })) {
  const ctx = { timeframe, asOf: start + 10000 };
  const end = lastCloseTime(ctx.asOf, timeframe), step = INTERVALS[timeframe];
  const history = Array.from({ length: 301 }, (_, i) => ({ ...candle(0), openTime: end + 1 - (300 - i) * step, closeTime: end + (i - 299) * step }));
  const loader = createHistoryLoader(async path => {
    const url = new URL(path, 'https://test.invalid');
    assert.equal(url.pathname, '/v5/market/kline');
    assert.equal(url.searchParams.get('category'), 'spot');
    assert.equal(url.searchParams.get('interval'), apiInterval);
    assert.equal(url.searchParams.get('end'), String(end));
    return { retCode: 0, result: { list: history.map(raw).reverse() } };
  });
  const loaded = await loader({ symbol: 'ABCUSDT' }, ctx, new AbortController().signal);
  assert.equal(loaded.length, 300); assert.equal(loaded.at(-1).closeTime, end);
}
console.log('Passed: all Bybit spot intervals, UTC daily/weekly cutoffs, newest-first candles and unfinished candle exclusion.');
