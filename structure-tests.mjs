import assert from 'node:assert/strict';
import { analyzeStructure, clusterPivotZones, confirmedPivots, describeStructure, STRUCTURE_PROFILE, STRUCTURE_RULES, structureExportFields } from './dist/structure.mjs';
import { discoveryExclusions, discoveryMetrics } from './dist/discovery.mjs';
import { createHistoryLoader } from './dist/market.mjs';

const interval = 900000, fiveMinutes = 300000, start = Date.parse('2026-11-19T00:00:00Z');
const candle = i => ({ openTime: start + i * interval, closeTime: start + (i + 1) * interval - 1, high: 101, low: 99, close: 100, volume: 1000, quoteVolume: 100000 });
const bars = Array.from({ length: 120 }, (_, i) => candle(i));
for (const i of [10, 30, 50, 70, 90]) bars[i].high = 102;
for (const i of [20, 40, 60, 80, 100]) bars[i].low = 98;
const referenceEnd = bars.at(-1).closeTime + 1;
const fiveMinuteCandle = (openTime, close = 100) => ({ openTime, closeTime: openTime + fiveMinutes - 1, high: Math.max(101, close), low: Math.min(99, close), close, volume: 1000, quoteVolume: 100000 });
const evaluationCandles = [fiveMinuteCandle(referenceEnd - fiveMinutes), fiveMinuteCandle(referenceEnd)];
const asOf = evaluationCandles.at(-1).closeTime + 10001;
const options = { asOf, direction: 'long', evaluationCandles };
const base = analyzeStructure(bars, options);

// Independent expanded Wilder average of true ranges; previous closes are all 100.
const ranges = bars.map(c => c.high - c.low), beta = 13 / 14;
const seed = ranges.slice(0, 14).reduce((a, b) => a + b, 0) / 14;
const expectedATR = seed * beta ** (ranges.length - 14) + ranges.slice(14).reduce((sum, value, i, rest) => sum + value / 14 * beta ** (rest.length - 1 - i), 0);
assert.equal(base.profile, STRUCTURE_PROFILE);
assert.equal(base.lookbackBars, 120); assert.equal(base.pivotCount, 10); assert.equal(base.zones.length, 2);
assert.equal(base.support.touches, 5); assert.equal(base.resistance.touches, 5);
assert.ok(Math.abs(base.atr - expectedATR) < 1e-12);
assert.ok(Math.abs(base.support.lower - (98 - .125 * expectedATR)) < 1e-12);
assert.ok(Math.abs(base.resistance.upper - (102 + .125 * expectedATR)) < 1e-12);
assert.ok(Math.abs(base.roomAheadPct - (2 - .125 * expectedATR)) < 1e-12);
assert.ok(Math.abs(base.roomAheadAtr - (2 / expectedATR - .125)) < 1e-12);
assert.equal(base.timeframe, '15m'); assert.equal(base.evaluationTimeframe, '5m');
assert.equal(base.knownAt, referenceEnd); assert.equal(base.evaluatedAt, referenceEnd + fiveMinutes);
assert.ok(base.zones.every(z => z.confirmedAt <= base.knownAt));
console.log('Passed: hand-derived 15m swing zones, independent Wilder ATR, padded boundaries and distances from the evaluated 5m close.');

const point = (price, index) => ({ price, index, kind: 'high', openTime: start + index * interval, confirmedAt: start + (index + 3) * interval });
const chain = clusterPivotZones([point(100, 0), point(100.2, 4), point(100.4, 8), point(100.6, 12)], 1);
assert.equal(chain.length, 2, 'A chain of nearby prices must not create a broad merged zone');
assert.ok(chain.every(z => z.upper - z.lower <= .5 + 1e-12));
assert.equal(clusterPivotZones([point(100, 10)], 1).length, 0);
assert.equal(clusterPivotZones([point(100, 10), point(100.1, 11)], 1).length, 0, 'Adjacent turns are not independent touches');
assert.equal(clusterPivotZones([point(100, 10), point(100.25, 13)], 1).length, 1, 'Cluster span and touch separation boundaries are inclusive');
assert.equal(clusterPivotZones([point(100, 10), point(100, 13)], 0).length, 0);
const swing = [1, 2, 5, 2, 1].map((high, i) => ({ ...candle(i), high, low: .5, close: 1 }));
assert.equal(confirmedPivots(swing.slice(0, 4)).length, 0);
assert.equal(confirmedPivots(swing).length, 1);
assert.equal(confirmedPivots(swing)[0].confirmedAt, swing[4].closeTime + 1);
assert.equal(confirmedPivots(swing.map(c => ({ ...c, high: 5, low: .5 }))).length, 0, 'Equal plateaus are not strict pivots');
console.log('Passed: bounded clustering, repeated independent turns, strict pivots, plateau handling and two-bar confirmation delay.');

const zones = [
  { lower: 99, upper: 99.7, touches: 3, confirmedAt: start + 50000 },
  { lower: 100.3, upper: 101, touches: 2, confirmedAt: start + 60000 },
];
const long = describeStructure(zones, 100, 100, 1, 'long');
const short = describeStructure(zones, 100, 100, 1, 'short');
for (const result of [long, short]) {
  assert.ok(result.tags.some(t => t.category === 'pullback'));
  assert.ok(result.tags.some(t => t.category === 'breakout'));
  assert.ok(result.tags.some(t => t.key === 'limited_room'));
  assert.ok(Math.abs(result.roomAheadPct - .3) < 1e-10);
  assert.ok(Math.abs(result.roomAheadAtr - .3) < 1e-10);
}
assert.ok(long.tags.some(t => t.key === 'breakout_resistance'));
assert.ok(short.tags.some(t => t.key === 'breakdown_support'));
const edge = describeStructure([{ lower: 100.5, upper: 101, touches: 2, confirmedAt: start }], 100, 100, 1, 'long');
assert.equal(edge.nearResistance, true);
assert.equal(describeStructure([{ ...zones[1], lower: 100.500001 }], 100, 100, 1, 'long').nearResistance, false);
const inside = describeStructure(zones, 100.4, 100.4, 1, 'long');
assert.equal(inside.insideZone, true); assert.equal(inside.roomAheadPct, 0); assert.equal(inside.supportDistancePct, 0);
assert.equal(describeStructure(zones, 100, 100, 1, 'neutral').roomAheadPct, null);
const brokeUp = describeStructure(zones, 102, 100, 1, 'long');
const brokeDown = describeStructure(zones, 98, 100, 1, 'short');
assert.equal(brokeUp.breakDirection, 'up'); assert.ok(brokeUp.tags.some(t => t.key === 'closed_above'));
assert.equal(brokeDown.breakDirection, 'down'); assert.ok(brokeDown.tags.some(t => t.key === 'closed_below'));
assert.equal(brokeUp.resistance, null); assert.equal(brokeUp.roomAheadPct, null, 'Missing overhead history is unknown, not unlimited room');
assert.equal(brokeDown.support, null); assert.equal(brokeDown.roomAheadPct, null);
assert.equal(describeStructure(zones, 101, 100, 1, 'long').breakDirection, null, 'Closing exactly at the zone edge is not a breakout');
console.log('Passed: pullback and breakout coexist, symmetric long/short context, near-zone limits, in-zone zero distance and unknown room after breaks.');

const changedLast = evaluationCandles.map(c => ({ ...c }));
changedLast.at(-1).high = 1000; changedLast.at(-1).close = 900;
const breakout = analyzeStructure(bars, { ...options, evaluationCandles: changedLast });
assert.deepEqual(breakout.zones, base.zones, 'Evaluated candle must not create or resize reference zones');
assert.equal(breakout.atr, base.atr, 'A large evaluated candle must not inflate its own clustering tolerance');
const unconfirmed = bars.map(c => ({ ...c }));
unconfirmed[118].high = 500;
assert.equal(analyzeStructure(unconfirmed, options).pivotCount, base.pivotCount, 'An unconfirmed 15m pivot must not become a reference level');
const unfinished = { ...candle(120), high: 2000, close: 1500 };
assert.deepEqual(analyzeStructure([...bars, unfinished], options), base);
assert.deepEqual(analyzeStructure(bars, { ...options, evaluationCandles: [...evaluationCandles, fiveMinuteCandle(referenceEnd + fiveMinutes, 500)] }), base);
// A 15m bar completing at the same instant as the evaluated 5m bar was not known before that 5m bar opened.
const boundaryEvaluation = [fiveMinuteCandle(referenceEnd + fiveMinutes), fiveMinuteCandle(referenceEnd + 2 * fiveMinutes)];
const boundary = analyzeStructure([...bars, unfinished], { ...options, asOf: referenceEnd + interval + 10000, evaluationCandles: boundaryEvaluation });
assert.deepEqual(boundary.zones, base.zones); assert.equal(boundary.atr, base.atr); assert.equal(boundary.knownAt, referenceEnd);
// The newly completed reference bar is eligible when evaluating the next 5m bar.
const nextEvaluation = [fiveMinuteCandle(referenceEnd + 2 * fiveMinutes), fiveMinuteCandle(referenceEnd + interval)];
const next = analyzeStructure([...bars, candle(120)], { ...options, asOf: referenceEnd + interval + fiveMinutes + 10000, evaluationCandles: nextEvaluation });
assert.equal(next.lookbackBars, 121); assert.equal(next.knownAt, referenceEnd + interval);
const older = Array.from({ length: 320 }, (_, i) => candle(i));
for (const i of [10, 30, 50]) older[i].high = 102;
const olderEnd = older.at(-1).closeTime + 1;
const bounded = analyzeStructure(older, { asOf: olderEnd + fiveMinutes + 1, direction: 'long', evaluationCandles: [fiveMinuteCandle(olderEnd - fiveMinutes), fiveMinuteCandle(olderEnd)] });
assert.equal(bounded.lookbackBars, STRUCTURE_RULES.lookback); assert.equal(bounded.status, 'unavailable');
assert.equal(analyzeStructure(bars.filter((_, i) => i !== 40), options).status, 'unavailable');
assert.equal(analyzeStructure(bars.slice(0, -1), options).status, 'unavailable', 'Stale 15m history must remain unavailable');
assert.equal(analyzeStructure(bars.map(c => ({ ...c, high: 100, low: 100 })), options).status, 'unavailable');
assert.equal(analyzeStructure([], options).roomAheadPct, null);
assert.equal(analyzeStructure(bars, { ...options, evaluationCandles: [] }).status, 'unavailable');
assert.equal(analyzeStructure(bars, { ...options, asOf: asOf + fiveMinutes }).status, 'unavailable', 'Stale evaluation candles must not receive fresh-looking levels');
console.log('Passed: 15m/5m boundary alignment, no evaluated-bar leakage, forming-bar exclusion, next-bar availability, bounded 50h lookback and unavailable data.');

const discoveryBars = Array.from({ length: 121 }, (_, i) => fiveMinuteCandle(referenceEnd - (120 - i) * fiveMinutes));
const metrics = discoveryMetrics(discoveryBars, { asOf, timeframe: '5m' });
assert.deepEqual(discoveryMetrics(discoveryBars, { asOf, timeframe: '1h' }), metrics);
const row = { base: 'ABC', ...metrics, structure: base, spreadPct: .04, quoteReceivedAt: asOf };
const filter = { minRecentVolume: 25000, maxSpread: .1, minRelativeVolume: null, minAtr: null, maxAtr: null, excludeStable: true };
assert.deepEqual(discoveryExclusions(row, filter, asOf), []);
assert.deepEqual(discoveryExclusions({ ...row, structure: { status: 'unavailable' } }, filter, asOf), [], 'Unknown zones never exclude a candidate');
const exported = structureExportFields(base);
assert.equal(exported.structure_profile, STRUCTURE_PROFILE);
assert.equal(exported.structure_timeframe, '15m'); assert.equal(exported.structure_evaluation_timeframe, '5m');
assert.equal(exported.structure_evaluation_close_usdt, 100); assert.equal(exported.structure_reference_age_minutes, 5);
assert.equal(exported.support_zone_low, base.support.lower); assert.equal(exported.room_ahead_pct, base.roomAheadPct);
assert.equal(exported.structure_near_atr, .5);
assert.equal(structureExportFields(undefined).structure_profile, undefined, 'Older records must not receive fabricated context');
console.log('Passed: independent 5m discovery, eligibility unchanged, explicit 15m/5m exports and no invented metadata for older records.');

let requests = 0;
const shortHistory = bars.slice(-26), signal = new AbortController().signal;
const loader = createHistoryLoader(async () => {
  requests++;
  return { retCode: 0, result: { list: shortHistory.map(c => [String(c.openTime), c.close, c.high, c.low, c.close, c.volume, c.quoteVolume]).reverse() } };
});
const context = { timeframe: '5m', asOf };
assert.equal((await loader({ symbol: 'ABCUSDT' }, context, signal, '15m', { minimum: 15 })).length, 26);
await loader({ symbol: 'ABCUSDT' }, context, signal, '15m', { minimum: 15 });
assert.equal(requests, 1, 'Optional structure history should reuse the same completed cutoff');
await assert.rejects(() => loader({ symbol: 'ABCUSDT' }, { ...context, timeframe: '15m' }, signal), /at least 100/);
assert.equal(requests, 2, 'A short optional history must not bypass advanced-indicator history requirements');
console.log('Passed: optional 15m history accepts shorter listings, caches its cutoff and preserves the 100-bar indicator requirement.');
