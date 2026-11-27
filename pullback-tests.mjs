import assert from 'node:assert/strict';
import { INTERVALS, lastCloseTime } from './dist/core.mjs';
import { discoveryExclusions, discoveryMetrics } from './dist/discovery.mjs';
import { analyzePullback, isPullback, PULLBACK_PROFILE, PULLBACK_RULES, pullbackExclusion, pullbackExportFields, pullbackStage, setupDirection } from './dist/pullback.mjs';

const asOf = Date.parse('2026-11-23T12:05:10Z');
const bars = (timeframe, price, count = 100) => {
  const step = INTERVALS[timeframe], end = lastCloseTime(timeframe === '15m' ? Date.parse('2026-11-23T12:00:00Z') : asOf, timeframe);
  return Array.from({ length: count }, (_, i) => ({ openTime: end + 1 - (count - i) * step, closeTime: end - (count - i - 1) * step, close: price(i), high: price(i) + .1, low: price(i) - .1, volume: 100, quoteVolume: 100000 }));
};
const trend = bars('15m', i => 100 + i * .04);
const forming = bars('5m', i => i === 98 ? 104.5 : i === 99 ? 104.45 : 100 + i * .05);
const turning = forming.map((c, i) => i === 99 ? { ...c, close: 104.75, high: 104.8, low: 104.4 } : c);
const mirror = history => history.map(c => ({ ...c, close: 200 - c.close, high: 200 - c.low, low: 200 - c.high }));
const analyze = (history, trendHistory = trend, context = { asOf }) => analyzePullback(history, trendHistory, context);
const watch = analyze(forming), turn = analyze(turning);
assert.equal(watch.status, 'watch'); assert.equal(watch.trendDirection, 'long');
assert.equal(turn.status, 'turning'); assert.equal(turn.trendDirection, 'long');
assert.match(watch.reason, /Wait/); assert.match(turn.reason, /continuation is unconfirmed/);
assert.equal(watch.profile, PULLBACK_PROFILE);
assert.ok(Math.abs(watch.referenceAtr - .2) < 1e-10, 'Independent reference: all pre-move true ranges are 0.2');
assert.ok(Math.abs(watch.trendEma21 - 103.56) < 1e-10, 'Independent SMA-seeded EMA21 of a 0.04 ramp lags exactly ten bars');
assert.ok(Math.abs(watch.referenceEma21 - 104.36363636363636) < 1e-10, 'The first pullback close updates the previous 104.35 EMA21 with alpha 1/11');
assert.ok(watch.extensionAtr < 1 && turn.extensionAtr < 2);
assert.equal(discoveryMetrics(forming, { asOf }).direction, 'neutral', 'A valid forming pullback was missed by the original positive-change alignment rule');
for (const history of [forming, turning]) {
  const long = analyze(history), short = analyzePullback(mirror(history), mirror(trend), { asOf });
  assert.equal(short.status, long.status); assert.equal(short.trendDirection, 'short');
  for (const key of ['extensionAtr', 'move15mAtr', 'retreatAtr', 'referenceAtr', 'largestRangeAtr']) assert.ok(Math.abs(short[key] - long[key]) < 1e-9, `Mirrored long/short ${key}`);
}
console.log('Passed: actual long/short pullbacks, forming versus turning closes, independent EMA/ATR references, and recovery of pullbacks missed by momentum alignment.');

const pump = forming.map((c, i) => i === 99 ? { ...c, close: 107, high: 107.1, low: 106.9 } : c);
for (const [history, trendHistory] of [[pump, trend], [mirror(pump), mirror(trend)]]) {
  const result = analyzePullback(history, trendHistory, { asOf });
  assert.equal(result.status, 'extended'); assert.equal(isPullback(result), false);
  assert.equal(result.referenceAtr, watch.referenceAtr, 'A current pump/dump cannot inflate its own pre-move ATR');
  assert.match(result.reason, /pre-move ATR from 5m EMA21/);
}
const spike = turning.map((c, i) => i === 98 ? { ...c, high: 105, low: 104 } : c);
assert.equal(analyze(spike).status, 'extended', 'A prior shock bar still triggers a wait even after price returns to the averages');
const invalid = forming.map((c, i) => i === 99 ? { ...c, close: 104, high: 104.1, low: 103.9 } : c);
assert.equal(analyze(invalid).status, 'invalidated');
assert.equal(analyze(bars('5m', i => 104 + i * .001)).status, 'no_pullback', 'Ordinary wicks during a one-way trend are not a closing-price retreat');
assert.equal(analyze(forming, bars('15m', () => 103)).status, 'no_trend');
assert.equal(analyze(forming, mirror(trend)).status, 'no_trend', 'Conflicting 5m/15m trends are excluded');
const scale = history => history.map(c => ({ ...c, close: c.close * 100, high: c.high * 100, low: c.low * 100 }));
const scaled = analyzePullback(scale(turning), scale(trend), { asOf });
assert.equal(scaled.status, turn.status); assert.ok(Math.abs(scaled.extensionAtr - turn.extensionAtr) < 1e-9);
console.log('Passed: symmetric extension/pump/dump protection, frozen volatility baseline, recent-shock cooldown, lost trend boundaries, real retracements and price-scale invariance.');

for (const [history, trendHistory] of [[forming.slice(-20), trend], [forming, trend.slice(-21)], [forming.filter((_, i) => i !== 95), trend], [forming, trend.filter((_, i) => i !== 90)], [forming.slice(0, -1), trend], [forming, trend.slice(0, -1)]]) assert.equal(analyzePullback(history, trendHistory, { asOf }).status, 'unavailable');
const current5 = { ...forming.at(-1), openTime: lastCloseTime(asOf, '5m') + 1, closeTime: lastCloseTime(asOf, '5m') + INTERVALS['5m'], close: 1, high: 500, low: .5 };
const current15 = { ...trend.at(-1), openTime: Date.parse('2026-11-23T12:00:00Z'), closeTime: Date.parse('2026-11-23T12:15:00Z') - 1, close: 1, high: 500, low: .5 };
assert.deepEqual(analyze([...forming, current5], [...trend, current15]), watch, 'Unfinished reversal bars cannot change the setup');
const sharedAsOf = Date.parse('2026-11-23T12:15:10Z');
const shared5 = forming.map(c => ({ ...c, openTime: c.openTime + 10 * 60000, closeTime: c.closeTime + 10 * 60000 }));
const expected = analyzePullback(shared5, trend, { asOf: sharedAsOf });
assert.deepEqual(analyzePullback(shared5, [...trend, current15], { asOf: sharedAsOf }), expected, 'A 15m bar closing with the evaluated 5m candle cannot establish its prior trend');
assert.equal(watch.trendKnownAt, Date.parse('2026-11-23T12:00:00Z'));
assert.equal(watch.referenceAtrKnownAt, forming.at(-4).closeTime + 1);
assert.deepEqual(analyze(forming, trend, { asOf, timeframe: '1h' }), watch, 'Advanced indicators cannot change the fixed 5m/15m pullback analysis');
console.log('Passed: missing/stale/gapped histories, forming-candle exclusion, shared 15m/5m close boundaries, fixed analysis timeframes and reference timestamps.');

const alignment = { direction: 'neutral', directionReason: 'Mixed momentum', directionProfile: 'original' };
assert.equal(setupDirection(alignment, watch, 'pullbacks').direction, 'long');
assert.equal(setupDirection(alignment, watch, 'pullbacks').directionProfile, PULLBACK_PROFILE);
assert.deepEqual(setupDirection(alignment, watch, 'all'), alignment);
assert.ok(pullbackStage(turn) > pullbackStage(watch));
assert.equal(pullbackExclusion(watch), null); assert.equal(pullbackExclusion(analyze(pump)), 'Extended move');
assert.equal(pullbackExclusion(undefined), 'Pullback history unavailable');
const row = { base: 'ABC', volume5m: 100000, volume15m: 300000, relativeVolume: 1, pullback: watch };
assert.deepEqual(discoveryExclusions(row, { setupFocus: 'pullbacks' }), []);
assert.deepEqual(discoveryExclusions({ ...row, pullback: analyze(pump) }, { setupFocus: 'pullbacks' }), ['Extended move']);
assert.deepEqual(discoveryExclusions({ ...row, pullback: analyze(pump) }, { setupFocus: 'all' }), []);
const exported = pullbackExportFields(watch);
assert.equal(exported.pullback_status, 'watch'); assert.equal(exported.pullback_reference_atr_5m, watch.referenceAtr);
assert.equal(exported.pullback_rule_max_extension_atr, PULLBACK_RULES.maxExtensionAtr);
assert.equal(exported.pullback_trend_known_utc, '2026-11-23T12:00:00.000Z');
assert.equal(pullbackExportFields(undefined).pullback_profile, undefined, 'Older records must not acquire invented setup metadata');
console.log('Passed: pullback-only eligibility, explicit exclusions, preserved broad alignment mode, stage ordering and raw export evidence.');
