import assert from 'node:assert/strict';
import { MarketCaps } from './dist/market-cap.mjs';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const instrument = (baseCoin, extra = {}) => ({ symbol: baseCoin + 'USDT', baseCoin, ...extra });
const perpetual = base => instrument(base, { contractType: 'LinearPerpetual', settleCoin: 'USDT' });
const coin = (id, symbol, extra = {}) => ({ id, symbol, current_price: 100, market_cap: 500000000, circulating_supply: 5000000, last_updated: new Date(NOW).toISOString(), ...extra });
const tickers = (pairs, price = 100) => new Map(pairs.map(p => [p.symbol, { lastPrice: String(price) }]));
function fixture(index, markets, handler) {
  let clock = NOW;
  const calls = [];
  const client = new MarketCaps(async (raw, options) => {
    const url = new URL(raw);
    calls.push({ url, at: clock, signal: options.signal });
    if (handler) {
      const response = await handler(url, options, calls.length);
      if (response) return response;
    }
    return { ok: true, status: 200, json: async () => url.pathname.endsWith('/list') ? index : markets.filter(c => url.searchParams.get('ids').split(',').includes(c.id)) };
  }, { now: () => clock, wait: async (ms, signal) => { signal?.throwIfAborted(); clock += ms; } });
  return { client, calls, advance: ms => { clock += ms; }, now: () => clock };
}

// An explicit major-asset ID disambiguates a collision; unknown collisions never
// choose the larger coin, matching price, or first provider result.
const index = [{ id: 'bitcoin', symbol: 'btc' }, { id: 'fake-btc', symbol: 'btc' }, { id: 'first-abc', symbol: 'abc' }, { id: 'second-abc', symbol: 'abc' }, { id: 'unique', symbol: 'uniq' }, { id: 'unidentified', symbol: '' }];
const pairs = ['BTC', 'ABC', 'UNIQ', 'UNKNOWN'].map(b => instrument(b));
const basic = fixture(index, [coin('bitcoin', 'btc'), coin('unique', 'uniq')]);
const loaded = await basic.client.load(pairs, tickers(pairs), NOW);
assert.equal(loaded.get('BTCUSDT').marketCap, 500000000);
assert.equal(loaded.get('BTCUSDT').capId, 'bitcoin');
assert.equal(loaded.get('BTCUSDT').capStatus, 'Verified');
assert.equal(loaded.get('ABCUSDT').marketCap, null);
assert.match(loaded.get('ABCUSDT').capStatus, /Ambiguous/);
assert.equal(loaded.get('UNKNOWNUSDT').capId, null);
assert.equal(loaded.get('UNIQUSDT').marketCap, 500000000);
assert.equal(basic.calls.length, 2);
assert.ok(basic.calls[1].at - basic.calls[0].at >= 2100);
assert.equal(basic.calls[1].url.searchParams.get('vs_currency'), 'usd');
assert.equal(basic.calls[1].url.searchParams.get('per_page'), '250');

// Cache reuse still revalidates freshness and the current ticker-price guard.
await basic.client.load(pairs, tickers(pairs), NOW);
assert.equal(basic.calls.length, 2);
const repriced = await basic.client.load(pairs, tickers(pairs, 121), NOW);
assert.match(repriced.get('BTCUSDT').capStatus, /price mismatch/);
const staleCached = await basic.client.load(pairs, tickers(pairs), NOW + 900001);
assert.match(staleCached.get('BTCUSDT').capStatus, /Stale/);
assert.equal(basic.calls.length, 2);
basic.advance(300000);
await basic.client.load(pairs, tickers(pairs), NOW);
assert.equal(basic.calls.length, 3, 'Market records expire after five minutes');
assert.equal(basic.calls.filter(c => c.url.pathname.endsWith('/list')).length, 1);
basic.advance(86400000);
await basic.client.load(pairs, tickers(pairs), NOW);
assert.equal(basic.calls.filter(c => c.url.pathname.endsWith('/list')).length, 2, 'Full index expires after 24 hours');

// Only explicitly supported perpetual aliases receive a multiplier. A numeric
// prefix alone never establishes the identity of a different Bybit asset.
const aliases = [perpetual('1000PEPE'), instrument('PEPE'), perpetual('10000PEPE'), instrument('1000PEPE')];
const aliasFixture = fixture([{ id: 'pepe', symbol: 'pepe' }], [coin('pepe', 'pepe', { current_price: 0.00001 })]);
const aliasTickers = new Map(aliases.map(p => [p.symbol, { lastPrice: p.baseCoin === 'PEPE' ? '0.00001' : '0.01' }]));
const aliasLoaded = await aliasFixture.client.load(aliases.slice(0, 3), aliasTickers, NOW);
assert.equal(aliasLoaded.get('1000PEPEUSDT').marketCap, 500000000);
assert.equal(aliasLoaded.get('PEPEUSDT').marketCap, 500000000);
assert.equal(aliasLoaded.get('10000PEPEUSDT').marketCap, null);
assert.equal(aliasFixture.calls[1].url.searchParams.get('ids'), 'pepe', 'Shared asset IDs are fetched once');
assert.equal((await aliasFixture.client.load([aliases[3]], aliasTickers, NOW)).get('1000PEPEUSDT').marketCap, null);

const btc = [instrument('BTC')], btcIndex = [{ id: 'bitcoin', symbol: 'btc' }];
async function checkRecord(extra, price = 100, asOf = NOW) {
  const f = fixture(btcIndex, [coin('bitcoin', 'btc', extra)]);
  return (await f.client.load(btc, tickers(btc, price), asOf)).get('BTCUSDT');
}
for (const extra of [{ market_cap: null }, { market_cap: 0 }, { market_cap: -1 }, { market_cap: NaN }, { circulating_supply: null }, { circulating_supply: 0 }, { current_price: 0 }]) {
  assert.equal((await checkRecord(extra)).marketCap, null);
}
assert.equal((await checkRecord({ market_cap: null, fully_diluted_valuation: 1e12 })).marketCap, null, 'Never substitute FDV');
assert.match((await checkRecord({ symbol: 'different' })).capStatus, /identity mismatch/);
assert.match((await checkRecord({ last_updated: null })).capStatus, /timestamp unavailable/);
assert.match((await checkRecord({ last_updated: new Date(NOW - 900001).toISOString() })).capStatus, /Stale/);
assert.equal((await checkRecord({ last_updated: new Date(NOW - 900000).toISOString() })).marketCap, 500000000);
assert.match((await checkRecord({ last_updated: new Date(NOW + 60001).toISOString() })).capStatus, /future/);
assert.equal((await checkRecord({ last_updated: new Date(NOW + 60000).toISOString() })).marketCap, 500000000);
assert.equal((await checkRecord({}, 120)).marketCap, 500000000);
assert.equal((await checkRecord({}, 80)).marketCap, 500000000);
assert.equal((await checkRecord({}, 120.0001)).marketCap, null);
assert.equal((await checkRecord({}, '')).marketCap, null);
assert.equal((await checkRecord({}, 'Infinity')).marketCap, null);
const missing = fixture(btcIndex, []);
assert.match((await missing.client.load(btc, tickers(btc), NOW)).get('BTCUSDT').capStatus, /unavailable/);
const wrongIndex = fixture([{ id: 'bitcoin', symbol: 'different' }, { id: 'fake-btc', symbol: 'btc' }], []);
assert.match((await wrongIndex.client.load(btc, tickers(btc), NOW)).get('BTCUSDT').capStatus, /identity unavailable/);
assert.equal(wrongIndex.calls.length, 1, 'Missing override identity never falls back to a lookalike');

for (const symbolType of ['stock', 'ETF', 'commodity', 'unknown']) {
  const nonCrypto = [{ ...perpetual('BTC'), symbolType }];
  const f = fixture(btcIndex, [coin('bitcoin', 'btc')]);
  const data = await f.client.load(nonCrypto, tickers(nonCrypto), NOW);
  assert.equal(data.get('BTCUSDT').marketCap, null, 'Non-crypto contracts cannot borrow a token market cap');
  assert.match(data.get('BTCUSDT').capStatus, /Not a verified crypto/);
  assert.equal(f.calls.length, 1, 'Non-crypto identity does not request a token cap');
}
const named = [instrument('GRAM'), instrument('PUMP'), instrument('USDC')];
const namedCoins = [coin('the-open-network', 'gram'), coin('pump-fun', 'pump'), coin('usd-coin', 'usdc')];
const namedFixture = fixture([...namedCoins.map(({id,symbol})=>({id,symbol})), {id:'unrelated-gram',symbol:'gram'}], namedCoins);
const namedData = await namedFixture.client.load(named,tickers(named),NOW);
for(const p of named) assert.equal(namedData.get(p.symbol).capStatus,'Verified');

const many = Array.from({ length: 205 }, (_, n) => ({ id: 'asset-' + n, symbol: 'asset' + n }));
const manyPairs = many.map(c => instrument(c.symbol.toUpperCase()));
const batches = fixture(many, many.map(c => coin(c.id, c.symbol)));
assert.equal((await batches.client.load(manyPairs, tickers(manyPairs), NOW)).size, 205);
assert.deepEqual(batches.calls.slice(1).map(c => c.url.searchParams.get('ids').split(',').length), [100, 100, 5]);
assert.ok(batches.calls.slice(1).every((c, i) => c.at - batches.calls[i].at >= 2100));

// Outages throw instead of returning an empty permissive universe. Rate limits
// are remembered, including HTTP-date Retry-After, without an automatic retry.
const outage = fixture(btcIndex, [], () => ({ ok: false, status: 503 }));
await assert.rejects(outage.client.load(btc, tickers(btc), NOW), /CoinGecko HTTP 503/);
let failRefresh = false;
const refreshFailure = fixture(btcIndex, [coin('bitcoin', 'btc')], () => failRefresh ? { ok: false, status: 503 } : null);
await refreshFailure.client.load(btc, tickers(btc), NOW);
refreshFailure.advance(300000);
failRefresh = true;
await assert.rejects(refreshFailure.client.load(btc, tickers(btc), NOW + 300000), /CoinGecko HTTP 503/);
assert.equal(refreshFailure.client.markets.get('bitcoin').record.market_cap, 500000000, 'A failed refresh does not overwrite prior cache data');
assert.equal(refreshFailure.calls.length, 3, 'No automatic retry of a provider outage');
const limited = fixture(btcIndex, [], () => ({ ok: false, status: 429, headers: { get: () => '120' } }));
await assert.rejects(limited.client.load(btc, tickers(btc), NOW), /429/);
await assert.rejects(limited.client.load(btc, tickers(btc), NOW), /cooldown/);
assert.equal(limited.calls.length, 1);
assert.equal(limited.client.blockedUntil, NOW + 120000);
const dateLimit = fixture(btcIndex, [], () => ({ ok: false, status: 429, headers: { get: () => new Date(NOW + 180000).toUTCString() } }));
await assert.rejects(dateLimit.client.load(btc, tickers(btc), NOW), /429/);
assert.equal(dateLimit.client.blockedUntil, NOW + 180000);
const malformed = fixture(btcIndex, [], url => url.pathname.endsWith('/markets') ? { ok: true, status: 200, json: async () => ({ error: 'provider failed' }) } : null);
await assert.rejects(malformed.client.load(btc, tickers(btc), NOW), /invalid market-cap data/);
const invalidIndex = fixture([{ id: 'bitcoin', symbol: 'btc' }, { id: 'bitcoin', symbol: 'btc' }], []);
await assert.rejects(invalidIndex.client.load(btc, tickers(btc), NOW), /invalid coin identity/);
const emptyIndex = fixture([{ id: 'unidentified', symbol: '' }], []);
await assert.rejects(emptyIndex.client.load(btc, tickers(btc), NOW), /empty coin identity index/);
const wrongID = fixture(btcIndex, [], url => url.pathname.endsWith('/markets') ? { ok: true, status: 200, json: async () => [coin('unexpected', 'btc')] } : null);
await assert.rejects(wrongID.client.load(btc, tickers(btc), NOW), /unexpected or duplicate/);
const duplicate = fixture(btcIndex, [], url => url.pathname.endsWith('/markets') ? { ok: true, status: 200, json: async () => [coin('bitcoin', 'btc'), coin('bitcoin', 'btc')] } : null);
await assert.rejects(duplicate.client.load(btc, tickers(btc), NOW), /unexpected or duplicate/);

const aborted = new AbortController(); aborted.abort();
const cancelled = fixture(btcIndex, []);
await assert.rejects(cancelled.client.load(btc, tickers(btc), NOW, aborted.signal), { name: 'AbortError' });
assert.equal(cancelled.calls.length, 0);
const pending = new AbortController();
const inFlight = fixture(btcIndex, [], async (_url, options) => {
  pending.abort();
  options.signal.throwIfAborted();
});
await assert.rejects(inFlight.client.load(btc, tickers(btc), NOW, pending.signal), { name: 'AbortError' });
assert.equal(inFlight.calls.length, 1);

console.log('Passed: market-cap identities, collisions, explicit contract multipliers, source fields and timestamps, price guard, fail-closed availability, batching, pacing, caches, provider failure, rate-limit cooldown and cancellation.');
