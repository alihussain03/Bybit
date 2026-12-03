import assert from 'node:assert/strict';
import { PublicAPI, HISTORY_LIMITS } from './dist/bybit-api.mjs';
import { returns, indicators, vwap } from './dist/bybit-metrics.mjs';

const asOf=Date.parse('2026-12-03T12:00:30Z'),step=60000;
const cutoff=Math.floor(asOf/step)*step;
const one=Array.from({length:720},(_,i)=>({
  openTime:cutoff-(720-i)*step,closeTime:cutoff-(719-i)*step-1,
  close:100+i/100,high:101+i/100,low:99+i/100,volume:10,
}));
const gap=one.filter((_,i)=>i!==50);
assert.deepEqual(returns(gap,asOf),returns(one.slice(-16),asOf),'An old VWAP-session gap invalidated current returns');
assert.deepEqual(indicators(gap,'1m',asOf),indicators(one.slice(51),'1m',asOf),'Indicators must use the contiguous suffix after a gap');
assert.ok(Number.isFinite(indicators(gap,'1m',asOf).rsi));
assert.equal(vwap(gap,asOf).vwap,null,'Daily VWAP must still reject an incomplete session');
assert.equal(returns(one.filter((_,i)=>i!==710),asOf).change15,null);
assert.equal(indicators(one.filter((_,i)=>i!==650),'1m',asOf).rsi,null,'A suffix shorter than 100 candles is insufficient');
assert.equal(indicators(one.filter((_,i)=>i!==619),'1m',asOf).rsi,100,'Exactly 100 contiguous recent candles are sufficient');
assert.equal(returns(one,asOf+step).change1,null,'Stale recent returns must fail closed');
assert.equal(indicators(one,'1m',asOf+step).macd,null,'Stale recent indicators must fail closed');
for(const invalid of [NaN,Infinity,0,-1]){
  const bad=one.map(c=>({...c}));bad.at(-5).close=invalid;
  assert.equal(returns(bad,asOf).change1,null);
  assert.equal(indicators(bad,'1m',asOf).rsi,null);
}
for(const change of [{high:NaN},{low:0},{low:1000},{closeTime:0}]){
  const bad=one.map(c=>({...c}));Object.assign(bad.at(-5),change);
  assert.equal(indicators(bad,'1m',asOf).atr,null);
}
const ancientInvalid=one.map(c=>({...c}));ancientInvalid[0].close=NaN;
assert.deepEqual(returns(ancientInvalid,asOf),returns(one,asOf),'Return validation must be limited to its 16-candle input');

// Exercise the real candle loader and cache without network pacing, already
// covered by the performance suite. 250 pairs require 500 distinct histories.
const api=new PublicAPI(),symbols=Array.from({length:250},(_,i)=>`PAIR${i}USDT`);
let requests=[];
api.request=async(path,params)=>{
  assert.equal(path,'kline');requests.push({...params});
  const interval=Number(params.interval)*step;
  const end=Number(params.end),limit=Number(params.limit);
  const last=Math.floor((end+1)/interval)*interval-interval;
  return {result:{list:Array.from({length:limit},(_,i)=>{
    const timestamp=last-i*interval,price=100+Math.sin(timestamp/interval/10);
    return [String(timestamp),price,price+1,price-1,price,10,1000];
  })}};
};
const budget=api.retainUniverse('spot',symbols,['1m','5m','1m']);
assert.equal(budget.histories,500);assert.equal(budget.maxCandles,510000);
async function scan(time){
  for(const symbol of symbols){
    await api.candles(symbol,'spot','1m',time,undefined,true);
    await api.candles(symbol,'spot','5m',time);
  }
}
await scan(asOf);
assert.equal(requests.length,500);assert.equal(api.history.size,500);
const original=api.history.get('spot:PAIR0USDT:1m');
requests=[];await scan(asOf);
assert.equal(requests.length,0,'A repeated 250-pair scan must retain all 500 histories');
requests=[];await scan(asOf+step);
assert.equal(requests.length,250,'Only the newly completed 1m bars need loading');
assert.ok(requests.every(p=>p.interval==='1'&&p.limit==='3'),'Warm histories must use incremental requests');
assert.equal(api.history.size,500);
assert.notEqual(api.history.get('spot:PAIR0USDT:1m').at(-1).closeTime,original.at(-1).closeTime);
const retained=api.history.get('spot:PAIR0USDT:1m');
api.retainUniverse('spot',symbols.slice(0,50));
assert.equal(api.history.size,100);assert.strictEqual(api.history.get('spot:PAIR0USDT:1m'),retained);
api.retainUniverse('spot',symbols.slice(0,50),['1m']);
assert.equal(api.history.size,50);
assert.throws(()=>api.retainUniverse('spot',Array.from({length:5000},(_,i)=>`HUGE${i}USDT`)),/cache budget.*Reduce Top N/);
assert.equal(api.history.size,50,'A rejected universe must not discard useful existing histories');
assert.ok(budget.maxCandles<=HISTORY_LIMITS.candles);
api.retainUniverse('linear',symbols.slice(0,2));
assert.equal(api.history.size,0,'Changing markets must release inactive histories');
await api.candles(symbols[0],'linear','1m',asOf,undefined,true);
const beforeAbort=api.history.get(`linear:${symbols[0]}:1m`);
const controller=new AbortController();
const fixture=api.request;
api.request=async(...args)=>{const result=await fixture(...args);controller.abort();return result;};
await assert.rejects(api.candles(symbols[0],'linear','1m',asOf+step,controller.signal,true),/Aborted/);
assert.strictEqual(api.history.get(`linear:${symbols[0]}:1m`),beforeAbort,'A cancelled delta must not overwrite completed history');
api.retainUniverse('linear',[]);
assert.equal(api.history.size,0);
console.log('Passed: independent recent return/indicator histories, fail-closed invalid cells, retained 250-pair cache, zero-request repeats, incremental updates, explicit memory budget, market eviction and cancellation.');
