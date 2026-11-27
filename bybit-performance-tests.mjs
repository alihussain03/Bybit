import assert from 'node:assert/strict';
import { PublicAPI, delay } from './dist/bybit-api.mjs';
import { returns, vwap, indicators } from './dist/bybit-metrics.mjs';
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// Delayed responses must overlap, with a hard cap and spaced request starts.
let active=0,peak=0;const starts=[];
const parallel=new PublicAPI(async()=>{
  starts.push(performance.now());peak=Math.max(peak,++active);
  await wait(450);active--;return {ok:true,status:200,json:async()=>({retCode:0})};
});
await Promise.all(Array.from({length:8},()=>parallel.request('time')));
assert.equal(peak,4);assert.equal(parallel.inflight,0);
assert.ok(starts.slice(1).every((t,i)=>t-starts[i]>=110),'Global start pacing was bypassed');
const cancellable=new PublicAPI(async(_url,{signal})=>{
  await delay(300,signal);return {ok:true,status:200,json:async()=>({retCode:0})};
});
const batchAbort=new AbortController();
const pending=Array.from({length:8},()=>cancellable.request('time',{},batchAbort.signal));
setTimeout(()=>batchAbort.abort(),50);
const cancelled=await Promise.allSettled(pending);
assert.ok(cancelled.every(r=>r.status==='rejected'));assert.equal(cancellable.inflight,0);assert.equal(cancellable.waiters.length,0);
assert.equal((await cancellable.request('time')).retCode,0,'Cancelled queue blocked the next scan');
const asOf=Date.parse('2026-11-24T23:50:00Z');
let calls=[],gap=false,empty=false,invalid=false;
function fixture(params){
  const step=Number(params.get('interval'))*60000,end=Number(params.get('end')),limit=Number(params.get('limit'));
  const last=Math.floor((end+1)/step)*step-step;
  return Array.from({length:limit},(_,i)=>{
    const t=last-i*step,c=100+Math.sin(t/step/5);
    return [String(t),c,c+1,c-1,c,invalid&&i===5?'':'10',1000];
  }).filter((_,i)=>!gap||i!==8);
}
const cached=new PublicAPI(async url=>{
  const params=new URL(url).searchParams;calls.push(params);
  return {ok:true,status:200,json:async()=>({retCode:0,result:{list:empty?[]:fixture(params)}})};
});
const first=await cached.candles('BTCUSDT','spot','1m',asOf,undefined,true);
assert.equal(calls.length,2,'Late UTC session needs backfill');
const same=await cached.candles('BTCUSDT','spot','1m',asOf,undefined,true);
assert.deepEqual(same,first);assert.equal(calls.length,2);
const next=await cached.candles('BTCUSDT','spot','1m',asOf+60000,undefined,true);
assert.equal(calls.length,3);assert.equal(calls.at(-1).get('limit'),'3');
assert.equal(next.at(-1).closeTime,asOf+59999);
assert.ok(Number.isFinite(vwap(next,asOf+60000).vwap));
const fresh=new PublicAPI(cached.fetcher);
const reloaded=await fresh.candles('BTCUSDT','spot','1m',asOf+60000,undefined,true);
assert.deepEqual(returns(next,asOf+60000),returns(reloaded,asOf+60000));
assert.deepEqual(vwap(next,asOf+60000),vwap(reloaded,asOf+60000));
assert.ok(Math.abs(indicators(next,'1m',asOf+60000).macd-indicators(reloaded,'1m',asOf+60000).macd)<1e-10);
let count=calls.length;
await cached.candles('BTCUSDT','linear','1m',asOf,undefined,true);
assert.ok(calls.length>count,'Spot cache leaked into linear');
count=calls.length;await cached.candles('BTCUSDT','spot','5m',asOf);
assert.equal(calls.length,count+1,'Timeframe cache leaked');
await cached.candles('BTCUSDT','spot','1m',asOf+180000,undefined,true);
assert.equal(calls.at(-1).get('limit'),'3');
const midnight=asOf+11*60000;
const rolled=await cached.candles('BTCUSDT','spot','1m',midnight,undefined,true);
assert.equal(vwap(rolled,midnight).vwap,rolled.at(-1).close,'VWAP did not reset at midnight');
await cached.candles('BTCUSDT','spot','1m',asOf+86400000,undefined,true);
assert.ok(calls.slice(-2).every(p=>p.get('limit')==='1000'),'Long gaps must reload full session history');
// Gapped/invalid cached histories must retry even at the same cutoff.
for(const mode of ['gap','invalid']){
  gap=mode==='gap';invalid=mode==='invalid';
  await cached.candles(mode+'USDT','spot','1m',asOf,undefined,true);
  gap=false;invalid=false;count=calls.length;
  const recovered=await cached.candles(mode+'USDT','spot','1m',asOf,undefined,true);
  assert.ok(calls.length>count);assert.ok(Number.isFinite(vwap(recovered,asOf).vwap));
}
// A failed delta must not masquerade as a current, successful cached response.
empty=true;
const stale=await cached.candles('BTCUSDT','spot','5m',asOf+300000);
assert.notEqual(stale.at(-1).closeTime,asOf+299999);
empty=false;count=calls.length;
await cached.candles('BTCUSDT','spot','5m',asOf+300000);
assert.equal(calls.length,count+1);
const abort=new AbortController();abort.abort();
await assert.rejects(cached.candles('BTCUSDT','spot','1m',asOf,abort.signal,true),/Aborted/);
console.log('Passed: four-request concurrency, global pacing, session backfill, cache reuse, incremental candles, metric equivalence, market/timeframe isolation, incomplete-data recovery, stale deltas and cancellation.');
