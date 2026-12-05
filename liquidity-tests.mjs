import assert from 'node:assert/strict';
import { SCREEN_DEFAULTS, validateScreen, screeningExclusions, passesScreen } from './dist/liquidity-screen.mjs';
import { bookMetrics } from './dist/bybit-metrics.mjs';

const now = Date.parse('2026-12-05T06:00:00Z');
const f = { ...SCREEN_DEFAULTS };
const row = { marketCap: f.minMarketCap, capTime: now, capStatus: 'Verified', price: 10, volume: f.minVolume, spread: f.maxSpread, quoteTime: now, bookTime: now, bidDepth: { amount: f.minDepth, complete: false }, askDepth: { amount: f.minDepth, complete: false } };
const pass = (r, filters = f, depth = true) => passesScreen(r, filters, depth, now);
assert.equal(pass(row), true, 'Every bound is inclusive, including observed lower-bound depth');
for (const key of Object.keys(f)) {
  for (const value of [null, undefined, '', 0, -1, NaN, Infinity]) assert.throws(() => validateScreen({ ...f, [key]: value }));
}
assert.throws(() => validateScreen({ ...f, maxSpread: 101 }));
assert.equal(pass({ ...row, marketCap: f.minMarketCap - 1 }), false);
assert.equal(pass({ ...row, volume: f.minVolume - 1 }), false);
assert.equal(pass({ ...row, spread: f.maxSpread + 0.00001 }), false);
for (const key of ['marketCap', 'volume', 'spread', 'price']) {
  for (const value of [null, undefined, NaN, Infinity, -1]) assert.equal(pass({ ...row, [key]: value }), false, key);
}
for (const key of ['bidDepth', 'askDepth']) {
  for (const amount of [f.minDepth - 1, NaN, Infinity, undefined]) assert.equal(pass({ ...row, [key]: { amount } }), false, key);
  assert.equal(pass({ ...row, [key]: null }), false);
}
assert.equal(pass({ ...row, bookTime: null, bidDepth: null, askDepth: null }, f, false), true, 'Book gate can be deferred only during preselection');
assert.equal(pass({ ...row, capTime: now - 900000 }), true);
assert.equal(pass({ ...row, capTime: now - 900001 }), false);
for (const key of ['quoteTime', 'bookTime']) {
  assert.equal(pass({ ...row, [key]: now - 120000 }), true);
  assert.equal(pass({ ...row, [key]: now - 120001 }), false);
  assert.equal(pass({ ...row, [key]: now + 60001 }), false);
  assert.equal(pass({ ...row, [key]: null }), false);
}
assert.equal(pass({ ...row, change1: -90, change5: 1000, rvol: null, macd: NaN, rsi: 100, atr: null }, { ...f, min1: 1, max5: 1, macdMin: 10000, rsiMax: 10, minRvol: 999 }), true, 'Removed legacy filters must never affect eligibility');
assert.match(screeningExclusions({ ...row, marketCap: null, capStatus: 'Ambiguous market-cap identity' }, f, { now }).join('; '), /Ambiguous/);
assert.throws(() => bookMetrics({ b: [[10, 1], [10, 2]], a: [[11, 1]] }, 1, null), /duplicate/);
assert.throws(() => bookMetrics({ b: [[10, 1]], a: [[11, 1]] }, NaN, null), /band/);
console.log('Passed: required liquidity/cap thresholds, inclusive bounds, both-sided depth, freshness, unavailable data, legacy indicator independence and duplicate-book protection.');
