import assert from 'node:assert/strict';
import { classifyDirection, DIRECTION_PROFILE, groupDirections, matchesDirection } from './dist/direction.mjs';
import { discoveryMetrics } from './dist/discovery.mjs';
import { normalizeCandles } from './dist/core.mjs';

const bullish = { close: 110, ema9: 108, ema21: 105, change5m: .5, change15m: 1 };
const bearish = { close: 90, ema9: 92, ema21: 95, change5m: -.5, change15m: -1 };
assert.equal(classifyDirection(bullish).direction, 'long');
assert.equal(classifyDirection(bearish).direction, 'short');
assert.equal(classifyDirection(bullish).directionProfile, DIRECTION_PROFILE);
for (const variant of [{ close: 108 }, { ema9: 105 }, { ema21: 109 }, { change5m: 0 }, { change15m: 0 }, { change5m: -.1 }, { change15m: -.1 }]) {
  assert.equal(classifyDirection({ ...bullish, ...variant }).direction, 'neutral', `Bullish conflict must remain mixed: ${JSON.stringify(variant)}`);
}
for (const variant of [{ close: 92 }, { ema9: 95 }, { ema21: 91 }, { change5m: 0 }, { change15m: 0 }, { change5m: .1 }, { change15m: .1 }]) {
  assert.equal(classifyDirection({ ...bearish, ...variant }).direction, 'neutral', `Bearish conflict must remain mixed: ${JSON.stringify(variant)}`);
}
for (const key of Object.keys(bullish)) for (const value of [NaN, Infinity, null, undefined]) {
  const result = classifyDirection({ ...bullish, [key]: value });
  assert.equal(result.direction, 'neutral'); assert.match(result.directionReason, /unavailable/);
}
assert.equal(classifyDirection({ ...bullish, close: 0 }).direction, 'neutral');
console.log('Passed: symmetric bullish/bearish rules, strict equality boundaries, mixed price/trend readings and unavailable direction data.');

const interval = 300000, start = Date.parse('2026-11-19T00:00:00Z');
const context = { timeframe: '5m', asOf: start + 300 * interval + 10000 };
const history = makeClose => Array.from({ length: 300 }, (_, i) => ({ openTime: start + i * interval, closeTime: start + (i + 1) * interval - 1, close: makeClose(i), high: makeClose(i) + 1, low: makeClose(i) - .5, volume: 100, quoteVolume: 100000 }));
const rising = discoveryMetrics(history(i => i + 1), context);
const falling = discoveryMetrics(history(i => 500 - i), context);
const flat = discoveryMetrics(history(() => 100), context);
assert.equal(rising.direction, 'long'); assert.equal(falling.direction, 'short'); assert.equal(flat.direction, 'neutral');
// A linear ramp with SMA-seeded EMA(n) has an exact lag of (n-1)/2 bars.
assert.ok(Math.abs(rising.ema9_5m - 296) < 1e-10);
assert.ok(Math.abs(rising.ema21_5m - 290) < 1e-10);
assert.ok(Math.abs(falling.ema9_5m - 205) < 1e-10);
assert.ok(Math.abs(falling.ema21_5m - 211) < 1e-10);
assert.equal(rising.close5m, 300);
assert.deepEqual(discoveryMetrics(history(i => i + 1), { ...context, timeframe: '1h' }), rising, 'Advanced indicator timeframe cannot change direction');
{
  const candles = history(i => i + 1);
  candles.push({ openTime: start + 300 * interval, closeTime: start + 301 * interval - 1, close: 1, high: 2, low: .5, volume: 100, quoteVolume: 100000 });
  const raw = candles.map(c => [String(c.openTime), c.close, c.high, c.low, c.close, c.volume, c.quoteVolume]).reverse();
  const normalized = normalizeCandles(raw, '5m', context.asOf);
  assert.equal(discoveryMetrics(normalized, context).direction, 'long', 'An unfinished reversal candle must not change classification');
}
console.log('Passed: independent EMA ramp references, fixed 5m classification, flat history and exclusion of unfinished Bybit reversal candles.');

const ordered = [{ id: 1, direction: 'short' }, { id: 2, direction: 'long' }, { id: 3, direction: 'neutral' }, { id: 4, direction: 'long' }, { id: 5 }];
const groups = groupDirections(ordered);
assert.deepEqual(groups.long.map(r => r.id), [2, 4]);
assert.deepEqual(groups.short.map(r => r.id), [1]);
assert.deepEqual(groups.neutral.map(r => r.id), [3, 5]);
assert.equal(new Set(Object.values(groups).flat().map(r => r.id)).size, ordered.length);
for (const row of ordered) assert.equal(matchesDirection(row, 'all'), true);
assert.equal(matchesDirection(ordered[0], 'short'), true);
assert.equal(matchesDirection(ordered[0], 'long'), false);
assert.equal(matchesDirection(ordered[4], 'neutral'), true);
assert.equal(matchesDirection(ordered[4], 'invalid'), false);
console.log('Passed: mutually exclusive direction groups, preserved ordering, all/long/short/neutral view filters and unknown-data fallback.');
