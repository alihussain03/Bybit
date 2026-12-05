import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as screening from './dist/liquidity-screen.mjs';
import { FixtureMarketCaps } from './test-market-caps.mjs';
import * as metrics from './dist/bybit-metrics.mjs';

// Exercise the actual page logic with a held REST request, deterministic timers,
// and stream state transitions. No browser, network, or production test hooks.
const source = await readFile('dist/bybit-app.mjs', 'utf8');
async function checkDuringScan(disconnectBeforeScan) {
  let clock = Date.parse('2026-11-24T01:00:00Z'), stream, releaseTime, heldTime;
  const elements = new Map(), timeouts = new Map(), intervals = [];
  let timerId = 0, tickerCalls = 0;
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      value: '', type: id === 'trades' ? 'checkbox' : 'text', checked: false,
      innerHTML: '', textContent: '', reportValidity: () => true,
    });
    return elements.get(id);
  };
  const flush = () => {
    clock += 250;
    for (const [id, timer] of timeouts) {
      if (timer.at <= clock) { timeouts.delete(id); timer.callback(); }
    }
  };
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  }
  class API {
    async request(path) {
      if (path === 'time') return heldTime || {result: {timeSecond: String(clock / 1000)}};
      if(path==='orderbook')return {result:{b:[['122.99','10000']],a:[['123.01','10000']],ts:clock}};
      assert.equal(path, 'tickers');
      return {time: clock, result: {category: 'linear', list: [{
        symbol: 'BTCUSDT', lastPrice: ++tickerCalls === 1 ? '123' : '456',
        turnover24h: '10000000', bid1Price: '122', ask1Price: '124',
      }]}};
    }
    async instruments() { return [{symbol: 'BTCUSDT', baseCoin: 'BTC'}]; }
    async candles(_symbol, _market, timeframe, asOf) {
      const step = timeframe === '1m' ? 60000 : 300000;
      const end = Math.floor(asOf / step) * step;
      return Array.from({length: 300}, (_, i) => ({
        openTime: end - (300 - i) * step, closeTime: end - (299 - i) * step - 1,
        high: 124, low: 122, close: 123, volume: 10,
      }));
    }
  }
  class Stream {
    constructor({changed}) { this.changed = changed; stream = this; }
    start() {
      this.socket = {readyState: 1}; this.lastMessageAt = clock;
      this.status = 'Connected'; this.values = {flow: 100, longLiq: 0, shortLiq: 0};
      this.changed();
    }
    stop() { this.socket = null; this.status = 'Stopped'; this.changed(); }
    covered() { return this.socket?.readyState === 1 && clock - this.lastMessageAt <= 45000; }
    metrics() { return this.covered() ? this.values : {flow: null, longLiq: null, shortLiq: null}; }
    disconnect() { this.socket = null; this.status = 'Disconnected · reconnecting'; this.changed(); }
  }
  const context = vm.createContext({
    ...metrics, ...screening, MarketCaps:FixtureMarketCaps, PublicAPI: API, MarketStream: Stream, Date: ClockDate,
    document: {getElementById: element},
    localStorage: {getItem: () => null, setItem() {}},
    window: {addEventListener() {}}, performance:{now:()=>clock}, AbortController, DOMException,
    setTimeout(callback, delay) { const id = ++timerId; timeouts.set(id, {callback, at: clock + delay}); return id; },
    clearTimeout(id) { timeouts.delete(id); }, setInterval(callback) { intervals.push(callback); },
  });
  // The page's imported modules are injected above; all rendering and scan code
  // runs unchanged, including the initial render and periodic freshness callback.
  vm.runInContext(source.replace(/^import .*;\r?\n/gm, ''), context);
  element('market').value = 'linear'; element('market').onchange();
  element('refresh').value = '0'; element('trades').checked = true;
  for (const id of ['flow', 'longLiq', 'shortLiq'])
    element('columns').onchange({target: {dataset: {column: id}, checked: true}});
  await vm.runInContext('scan()', context); flush();
  assert.match(element('streamStatus').textContent, /full rolling 5m coverage/);
  assert.match(element('rows').innerHTML, /<td>100<\/td><td>0<\/td><td>0<\/td>/);

  heldTime = new Promise(resolve => { releaseTime = resolve; });
  if (disconnectBeforeScan) stream.disconnect();
  const pendingScan = vm.runInContext('scan()', context);
  const progress = element('status').textContent;
  assert.equal(element('scan').disabled, true);
  if (!disconnectBeforeScan) stream.disconnect();
  flush();
  assert.match(element('streamStatus').textContent, /Disconnected/);
  assert.equal((element('rows').innerHTML.match(/Warming up \/ unavailable/g) || []).length, 3);
  assert.match(element('rows').innerHTML, /<td>123<\/td>/, 'Retain the completed REST snapshot');
  assert.equal(element('status').textContent, progress, 'Stream rendering must preserve scan progress');

  stream.start(); stream.values = {flow: -50, longLiq: 2, shortLiq: 1}; flush();
  assert.match(element('rows').innerHTML, /<td>-50<\/td><td>2<\/td><td>1<\/td>/);
  clock += 45001;
  for (const callback of intervals) callback();
  assert.match(element('streamStatus').textContent, /Stale stream/);
  assert.equal((element('rows').innerHTML.match(/Warming up \/ unavailable/g) || []).length, 3);
  assert.equal(element('status').textContent, progress);
  assert.equal(element('scan').disabled, true, 'REST scan is still pending');

  clock += 75000;
  for (const callback of intervals) callback();
  assert.match(element('context').textContent, /Displayed snapshot age .*STALE DATA/);
  assert.equal(element('status').textContent, progress);

  releaseTime({result: {timeSecond: String(clock / 1000)}}); heldTime = null;
  await pendingScan;
  assert.equal(element('scan').disabled, false);
  assert.match(element('status').textContent, /Snapshot ready/);
  assert.match(element('rows').innerHTML, /<td>456<\/td>/, 'Publish the new REST snapshot only on completion');
}
await checkDuringScan(false);
await checkDuringScan(true);
console.log('Passed: stream disconnects, queued redraws, live metrics and silent-stream expiry during pending scans; progress and REST snapshot publication preserved.');
