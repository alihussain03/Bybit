import assert from 'node:assert/strict';
import { proposeSetup, evaluateExecution, PaperJournal, DEFAULT_SCALP_CONFIG } from './dist/scalp-engine.mjs';

const asOf = Date.parse('2026-12-04T12:00:00Z');
function candles(step, count, down = false) {
  return Array.from({ length: count }, (_, i) => {
    const close = step === 60000 ? 100 : down ? 120 - i / 10 : 80 + i / 10;
    return { openTime: asOf - (count - i) * step, closeTime: asOf - (count - i - 1) * step - 1,
      close, high: close + .1, low: close - .1, volume: 10 };
  });
}
const one = candles(60000, 120), five = candles(300000, 120);
Object.assign(one.at(-1), { close: 100.2, high: 100.25, low: 99.95, volume: 20 });
const setup = proposeSetup({ symbol: 'BTCUSDT', market: 'linear', one, five, asOf });
assert.ok(setup); assert.equal(setup.direction, 'long'); assert.equal(setup.trigger, 100.1);
assert.equal(setup.stop, 99.9); assert.ok(Math.abs(setup.target - 100.5) < 1e-10);
assert.equal(setup.rvol, 2); assert.equal(setup.expiresAt, asOf - 1 + 120000);
assert.equal(proposeSetup({ symbol: 'BTCUSDT', market: 'spot', one, five, asOf }).direction, 'long');
assert.equal(proposeSetup({ symbol: 'BTCUSDT', market: 'linear', one, five, asOf }).id, setup.id);
const downOne = candles(60000, 120), downFive = candles(300000, 120, true);
Object.assign(downOne.at(-1), { close: 99.8, high: 100.05, low: 99.75, volume: 20 });
const short = proposeSetup({ symbol: 'ETHUSDT', market: 'linear', one: downOne, five: downFive, asOf });
assert.equal(short.direction, 'short');
assert.equal(proposeSetup({ symbol: 'ETHUSDT', market: 'spot', one: downOne, five: downFive, asOf }), null);
assert.equal(proposeSetup({ symbol: 'BTCUSDT', market: 'linear', one, five, asOf, config: { minRvol: 2.01 } }), null);
assert.equal(proposeSetup({ symbol: 'BTCUSDT', market: 'linear', one: one.slice(0, -1), five, asOf }), null);
assert.equal(proposeSetup({ symbol: 'BTCUSDT', market: 'linear', one, five: five.slice(-99), asOf }), null);
assert.equal(proposeSetup({ symbol: 'BTCUSDT', market: 'linear', one: one.filter((_, i) => i !== 115), five, asOf }), null);
assert.ok(proposeSetup({ symbol: 'BTCUSDT', market: 'linear', one: one.filter((_, i) => i !== 10), five, asOf }), 'An irrelevant old 1m gap invalidated the setup');
assert.equal(proposeSetup({ symbol: 'BTCUSDT', market: 'linear', one: one.map((bar, i) => i === 119 ? { ...bar, volume: NaN } : bar), five, asOf }), null);
const future = { ...one.at(-1), openTime: asOf, closeTime: asOf + 59999, close: 999, high: 1000 };
assert.deepEqual(proposeSetup({ symbol: 'BTCUSDT', market: 'linear', one: [...one, future], five, asOf }), setup, 'Forming future bar contaminated the setup');

const config = { orderSizeUSDT: 100, feePct: .01 };
const quote = { bid: 100.1, ask: 100.12, timestamp: asOf, market: 'linear' };
const book = { b: [[100.1, 10]], a: [[100.12, 10]], ts: asOf };
const evaluate = (s = setup, overrides = {}) => evaluateExecution(s, { book, quote, now: asOf, config, ...overrides });
const execution = evaluate();
assert.ok(execution.ok, execution.reason); assert.equal(execution.entryPrice, 100.12);
assert.ok(Math.abs(execution.quantity - 100 / 100.12) < 1e-12);
assert.ok(execution.netRR >= 1.2); assert.equal(execution.setupId, setup.id);
const expectedCost = (100 - execution.quantity * 100.1 + (100 + execution.quantity * 100.1) * .0001) / 100 * 100;
assert.ok(Math.abs(execution.costPct - expectedCost) < 1e-12, 'Spread was double-counted or fees omitted');
assert.equal(evaluate(setup, { config: { orderSizeUSDT: 100 } }).ok, false, 'Unknown fee passed');
assert.equal(evaluate(setup, { config: { ...config, feePct: 0 } }).ok, true, 'Explicit zero fee must be supported');
assert.equal(evaluate(setup, { config: { ...config, orderSizeUSDT: 0 } }).ok, false);
assert.equal(evaluate(setup, { quote: { ...quote, timestamp: asOf - 5001 } }).ok, false);
assert.equal(evaluate(setup, { quote: { ...quote, timestamp: asOf + 1 } }).ok, false);
assert.equal(evaluate(setup, { quote: { ...quote, market: 'spot' } }).ok, false);
assert.equal(evaluate(setup, { book: { ...book, ts: asOf - 5001 } }).ok, false);
assert.equal(evaluate(setup, { now: setup.expiresAt }).ok, false);
assert.equal(evaluate(setup, { book: { ...book, b: [[100.1, .5]] } }).ok, false, 'Exit budget incorrectly used a different base quantity');
assert.equal(evaluate(setup, { book: { ...book, a: [[100.12, .5]] } }).ok, false);
assert.equal(evaluate(setup, { book: { ...book, a: [[100.12, 5], [100.12, 5]] } }).ok, false, 'Duplicate levels overstate available depth');
assert.equal(evaluate(setup, { quote: { ...quote, bid: 99.99, ask: 100.01 } }).ok, false, 'Live price lost breakout but stale book passed');
assert.equal(evaluate(setup, { quote: { ...quote, bid: 100.4, ask: 100.42 } }).ok, false, 'Chased quote passed');
assert.equal(evaluate(setup, { config: { ...config, maxCostPct: .001 } }).ok, false);
assert.equal(evaluate(setup, { config: { ...config, minNetRR: 3 } }).ok, false);
assert.equal(evaluate(setup, { config: { ...config, maxSlippagePct: .001 } }).ok, false);
const shortExecution = evaluateExecution(short, { book: { b: [[99.88, 10]], a: [[99.9, 10]], ts: asOf },
  quote: { bid: 99.88, ask: 99.9, timestamp: asOf, market: 'linear' }, now: asOf, config });
assert.ok(shortExecution.ok, shortExecution.reason);
assert.equal(shortExecution.entryPrice, 99.88);
assert.ok(shortExecution.projectedTargetFill > short.target, 'Short target projection must charge exit spread');

function storage() { const data = new Map(); return { writes: 0, getItem: key => data.get(key) ?? null, setItem(key, value) { this.writes++; data.set(key, value); } }; }
const memory = storage(); let clock = asOf;
const journal = new PaperJournal({ storage: memory, now: () => clock });
assert.equal(journal.error, '');
assert.equal(journal.track(setup).record.status, 'pending');
assert.equal(journal.open(setup, execution, { config }).record.status, 'open');
assert.equal(journal.open(setup, execution, { config }).ok, false, 'Duplicate entry accepted');
const writesAfterEntry = memory.writes;
clock += 1000;
assert.equal(journal.update('BTCUSDT', { ...quote, timestamp: clock }, clock).length, 0);
assert.equal(memory.writes, writesAfterEntry, 'Every tick rewrote storage');
clock += 1000;
const exit = journal.update('BTCUSDT', { bid: 100.6, ask: 100.62, timestamp: clock, market: 'linear' }, clock)[0];
assert.equal(exit.status, 'target'); assert.equal(exit.exitPrice, 100.6);
assert.ok(Math.abs(exit.netPnlUSDT - ((100.6 - 100.12) * execution.quantity - (100.6 + 100.12) * execution.quantity * .0001)) < 1e-12);
assert.match(exit.reason, /quote-based paper/); assert.match(exit.exitModel, /unverified/);
assert.equal(journal.open(setup, execution, { now: asOf, config }).ok, false, 'Terminal ID was entered again');

const makeOpen = (s = setup, e = execution, overrides = {}) => {
  const j = new PaperJournal({ storage: storage(), now: () => asOf });
  assert.ok(j.open(s, e, { now: asOf, config: { ...config, ...overrides } }).ok); return j;
};
const lost = makeOpen();
assert.equal(lost.update('BTCUSDT', { bid: 101, ask: 101.02, timestamp: asOf + 6000, market: 'linear' }, asOf + 6000)[0].status, 'interrupted');
assert.equal(lost.records[0].netPnlUSDT, null, 'Blind gap awarded a winner');
const silent = makeOpen();
assert.equal(silent.expire(asOf + 5001)[0].status, 'interrupted');
const unavailable = makeOpen();
assert.equal(unavailable.update('BTCUSDT', { bid: null, ask: null, timestamp: null, market: 'linear' }, asOf + 1)[0].status, 'interrupted');
const stopped = makeOpen();
assert.equal(stopped.update('BTCUSDT', { bid: 99.8, ask: 99.82, timestamp: asOf + 1000, market: 'linear' }, asOf + 1000)[0].status, 'stop');
assert.ok(stopped.records[0].netPnlUSDT < 0);
const shortJournal = makeOpen(short, shortExecution);
assert.equal(shortJournal.update('ETHUSDT', { bid: 99.3, ask: 99.32, timestamp: asOf + 1000, market: 'linear' }, asOf + 1000)[0].status, 'target');
assert.equal(shortJournal.records[0].exitPrice, 99.32, 'Short exit must buy at ask');
const timed = makeOpen(setup, execution, { maxHoldSec: 2 });
assert.equal(timed.expire(asOf + 2000)[0].status, 'timeout');
const timedGap = makeOpen(setup, execution, { maxHoldSec: 10 });
assert.equal(timedGap.expire(asOf + 11000)[0].status, 'interrupted', 'Holding timeout awarded a known outcome across a gap');
const pending = new PaperJournal({ storage: storage(), now: () => asOf });
pending.track(setup); assert.equal(pending.expire(setup.expiresAt)[0].status, 'missed');
assert.equal(pending.records[0].enteredAt, null); assert.equal(pending.records[0].netPnlUSDT, null);
const paused = makeOpen(); assert.equal(paused.interrupt('Paused', asOf + 1000)[0].status, 'interrupted');
const reloadStore = storage(), beforeReload = new PaperJournal({ storage: reloadStore, now: () => asOf });
beforeReload.open(setup, execution, { config });
const reloaded = new PaperJournal({ storage: reloadStore, now: () => asOf + 1 });
assert.equal(reloaded.records[0].status, 'interrupted'); assert.equal(reloaded.open(setup, execution, { now: asOf, config }).ok, false);
assert.match(reloaded.records[0].reason, /reloaded/);
const broken = new PaperJournal({ storage: { getItem() { return null; }, setItem() { throw Error('quota exceeded'); } }, now: () => asOf });
broken.track(setup); assert.match(broken.error, /quota exceeded/); assert.equal(broken.storageError, broken.error);
const corrupt = new PaperJournal({ storage: { getItem() { return '{'; } }, now: () => asOf }); assert.ok(corrupt.error);
const retention = new PaperJournal({ storage: storage(), now: () => asOf });
retention.records = Array.from({ length: 1000 }, (_, i) => ({ ...pending.records[0], id: `record-${i}` }));
for (let i = 1000; i < 1002; i++) { retention.track({ ...setup, id: `record-${i}` }); retention.interrupt('Test completed', asOf); }
assert.equal(retention.records.length, 1000); assert.equal(retention.retention.droppedCount, 2);
const exported = JSON.parse(retention.exportJSON()); assert.equal(exported.paperOnly, true); assert.equal(exported.retention.maxRecords, 1000);
assert.equal(DEFAULT_SCALP_CONFIG.feePct, null);
console.log('Passed: closed-bar directional scalp setups, warmup/gaps/no lookahead, quote/book freshness, same-size execution depth, fee-aware net R/R, chase/spread/cost rejection, paper long/short outcomes, missed alerts, interruption/reload, storage errors, deduplication and bounded retention.');
