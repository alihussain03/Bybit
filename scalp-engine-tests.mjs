import assert from 'node:assert/strict';
import { proposeSetup, inspectSetup, evaluateExecution, SignalJournal, DEFAULT_SCALP_CONFIG } from './dist/scalp-engine.mjs';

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
const inspect = overrides => inspectSetup({symbol:'BTCUSDT',market:'linear',one,five,asOf,...overrides});
assert.deepEqual(inspect().setup,setup,'Inspection must preserve the exact accepted setup');
for(const [overrides,reason] of [
  [{config:{minRvol:2.01}},/relative volume 2.00× is below 2.01×/],
  [{one:one.slice(0,-1)},/21 consecutive completed 1m/],
  [{five:five.slice(-99)},/100 consecutive completed 5m/],
  [{one:one.map((bar,i)=>i===119?{...bar,close:100}:bar)},/must exceed the prior 10-bar high/],
  [{one:downOne,five:downFive,market:'spot'},/spot requires a bullish long setup/],
  [{five:five.map(bar=>({...bar,close:100,high:100.1,low:99.9}))},/not aligned/],
]) {
  const result=inspect(overrides);assert.equal(result.setup,null);assert.match(result.reason,reason);
}
const quote = { bid: 100.1, ask: 100.12, timestamp: asOf, market: 'linear' };
const book = { b: [[100.1, 10]], a: [[100.12, 10]], ts: asOf };
const evaluate = (s = setup, overrides = {}) => evaluateExecution(s, { book, quote, now: asOf, config, ...overrides });
const execution = evaluate();
assert.ok(execution.ok, execution.reason); assert.equal(execution.entryPrice, 100.12);
assert.ok(Math.abs(execution.quantity - 100 / 100.12) < 1e-12);
assert.ok(execution.netRR >= 1.2); assert.equal(execution.setupId, setup.id);
const expectedCost = (100 - execution.quantity * 100.1 + (100 + execution.quantity * 100.1) * .0001) / 100 * 100;
assert.ok(Math.abs(execution.costPct - expectedCost) < 1e-12, 'Spread was double-counted or fees omitted');
const unknownFees=evaluate(setup,{config:{orderSizeUSDT:100}});
assert.equal(unknownFees.ok,true);assert.equal(unknownFees.costsVerified,false);
for(const key of ['feePct','netRR','costPct','netRewardUSDT','netRiskUSDT','roundTripCostUSDT'])assert.equal(unknownFees[key],null,key);
assert.ok(unknownFees.rewardRiskBeforeFees>=1.2);assert.match(unknownFees.reason,/unverified/);
assert.equal(evaluate(setup,{config:{...config,feePct:-1}}).ok,false);
assert.equal(evaluate(setup,{config:{...config,feePct:NaN}}).ok,false);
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

function storage(){const data=new Map();return {data,getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,value)};}
const makeJournal=()=>new SignalJournal({storage:storage(),now:()=>asOf});
const journal=makeJournal();
assert.equal(journal.publish(setup,execution,{config}).ok,true);
const record=journal.records[0];assert.equal(record.status,'active');assert.equal(journal.current(record),true);
assert.equal(journal.publish(setup,execution,{config}).ok,false,'Same candle must not emit duplicate signals');
for(const key of ['quantity','exitPrice','netPnlUSDT','holdUntil','enteredAt'])assert.equal(Object.hasOwn(record,key),false,key);
journal.recheck(record.id,'Book request failed');assert.equal(journal.current(record),false);
assert.equal(journal.refresh(record.id,execution).ok,true);assert.equal(journal.current(record),true);
journal.update('BTCUSDT',{bid:100.6,ask:100.62,timestamp:asOf+1000,market:'linear'},asOf+1000);
assert.equal(record.status,'withdrawn');assert.match(record.reason,/Target level reached/);
assert.equal(Object.hasOwn(record,'netPnlUSDT'),false,'Crossing a target must not invent a filled trade or win');
assert.equal(journal.refresh(record.id,execution).ok,false);
assert.equal(journal.publish(setup,execution,{config}).ok,false,'Withdrawn signals must not reappear for the same candle');
const unknown=makeJournal();assert.equal(unknown.publish(setup,unknownFees,{config:{orderSizeUSDT:100}}).ok,true);
assert.equal(unknown.records[0].checks.netRR,null);
const shortJournal=makeJournal();assert.equal(shortJournal.publish(short,shortExecution,{config}).ok,true);
shortJournal.update(short.symbol,{bid:99.2,ask:99.22,timestamp:asOf+1000,market:'linear'},asOf+1000);
assert.equal(shortJournal.records[0].status,'withdrawn');
for(const [name,changedQuote] of [
  ['breakout',{bid:99.9,ask:99.92,timestamp:asOf+1,market:'linear'}],
  ['stale',{...quote,timestamp:asOf-6000}],
  ['spread',{bid:100.1,ask:101,timestamp:asOf+1,market:'linear'}],
]){
  const j=makeJournal();j.publish(setup,execution,{config});j.update(setup.symbol,changedQuote,asOf+1);
  assert.equal(j.records[0].status,'withdrawn',name);
}
const staleBook=makeJournal();staleBook.publish(setup,execution,{config});
for(let i=1;i<=6;i++)staleBook.update(setup.symbol,{...quote,timestamp:asOf+i*1000},asOf+i*1000);
assert.equal(staleBook.records[0].status,'active');assert.equal(staleBook.current(staleBook.records[0],asOf+6000),false,'Old depth cannot remain a current signal');
const refreshed={...execution,bookTime:asOf+6000,quoteTime:asOf+6000,validatedAt:asOf+6000};
assert.equal(staleBook.refresh(setup.id,refreshed,{now:asOf+6000}).ok,true);
assert.equal(staleBook.current(staleBook.records[0],asOf+6000),true);
assert.equal(staleBook.records[0].entryPrice,execution.entryPrice,'History must retain the original entry reference');
const gap=makeJournal();gap.publish(setup,execution,{config});gap.expire(asOf+5001);assert.equal(gap.records[0].status,'withdrawn');
const expiry=makeJournal();expiry.publish(setup,execution,{config});expiry.expire(setup.expiresAt);assert.equal(expiry.records[0].status,'expired');
const memory=storage();memory.setItem('bybit-scalp-journal-v1','old paper history');
const first=new SignalJournal({storage:memory,now:()=>asOf});first.publish(setup,execution,{config});
const restored=new SignalJournal({storage:memory,now:()=>asOf+1});
assert.equal(restored.records[0].status,'withdrawn');assert.match(restored.records[0].reason,/reloaded/);
assert.equal(memory.getItem('bybit-scalp-journal-v1'),'old paper history','Do not relabel or overwrite old paper records');
const paused=makeJournal();paused.publish(setup,execution,{config});paused.withdrawAll('Paused');assert.equal(paused.records[0].status,'withdrawn');
const broken=new SignalJournal({storage:{getItem:()=>null,setItem(){throw Error('quota exceeded');}},now:()=>asOf});
broken.publish(setup,execution,{config});assert.match(broken.error,/quota exceeded/);
const corrupt=new SignalJournal({storage:{getItem:()=>'{'}});assert.ok(corrupt.error);
const retention=makeJournal();
retention.records=Array.from({length:1000},(_,i)=>({...restored.records[0],id:'old-'+i}));
assert.equal(retention.publish(setup,execution,{config}).ok,true);
assert.equal(retention.records.length,1000);assert.equal(retention.retention.droppedCount,1);
const exported=JSON.parse(retention.exportJSON());assert.equal(exported.mode,'signals');assert.equal(exported.retention.maxRecords,1000);
assert.equal(DEFAULT_SCALP_CONFIG.feePct,null);
console.log('Passed: directional signal setups, optional honest fee estimates, fresh quote/depth/cost gates, deduplication, expiry, withdrawal, revalidation, reload/storage isolation and bounded signal history without paper trades.');
