// CoinGecko supplies asset-level circulating market cap, not exchange turnover or FDV.
const ORIGIN = 'https://api.coingecko.com/api/v3';
const INDEX_TTL = 24 * 60 * 60 * 1000;
const MARKET_TTL = 5 * 60 * 1000;
const MAX_AGE = 15 * 60 * 1000;
const FUTURE_TOLERANCE = 60 * 1000;
const REQUEST_INTERVAL = 2100;

// Explicit identities resolve collisions for established assets. An override must
// still exist with this symbol in the complete provider index and market response.
const IDS = Object.freeze({
  BTC: 'bitcoin', ETH: 'ethereum', SOL: 'solana', BNB: 'binancecoin',
  XRP: 'ripple', ADA: 'cardano', DOGE: 'dogecoin', TRX: 'tron',
  AVAX: 'avalanche-2', LINK: 'chainlink', DOT: 'polkadot', LTC: 'litecoin',
  BCH: 'bitcoin-cash', UNI: 'uniswap', ATOM: 'cosmos', XLM: 'stellar',
  NEAR: 'near', APT: 'aptos', ARB: 'arbitrum', OP: 'optimism',
  SUI: 'sui', TON: 'the-open-network', INJ: 'injective-protocol', AAVE: 'aave',
  SHIB: 'shiba-inu', PEPE: 'pepe', BONK: 'bonk', FLOKI: 'floki',
  XEC: 'ecash', LUNC: 'terra-luna',
  // Current Bybit exchange ticker IDs verified against CoinGecko on 2026-12-05.
  USDC: 'usd-coin', HYPE: 'hyperliquid', MNT: 'mantle', BBSOL: 'bybit-staked-sol',
  LIT: 'lighter', USDE: 'ethena-usde', STRK: 'starknet', XPL: 'plasma',
  STABLE: 'stable-2', WLFI: 'world-liberty-financial', TRUMP: 'official-trump',
  GRAM: 'the-open-network', PUMP: 'pump-fun', ZEC: 'zcash', TAO: 'bittensor',
});
// Contract quantity aliases are deliberate, never inferred by stripping digits.
const MULTIPLIERS = Object.freeze({
  '1000PEPE': ['PEPE', 1000], '1000BONK': ['BONK', 1000],
  '1000FLOKI': ['FLOKI', 1000], '1000SHIB': ['SHIB', 1000],
  '1000XEC': ['XEC', 1000], '1000LUNC': ['LUNC', 1000],
});

function abortIfNeeded(signal) {
  if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
}
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason || new DOMException('Aborted', 'AbortError')); return; }
    const abort = () => { clearTimeout(timer); reject(signal.reason || new DOMException('Aborted', 'AbortError')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
function unavailable(capStatus, capId = null, capTime = null) {
  return { marketCap: null, capTime, capId, capStatus };
}
function tickerPrice(value) {
  if (!['number', 'string'].includes(typeof value) || String(value).trim() === '') return null;
  const price = Number(value);
  return Number.isFinite(price) && price > 0 ? price : null;
}
function positive(value) { return Number.isFinite(value) && value > 0; }

export class MarketCaps {
  constructor(fetcher = (...args) => fetch(...args), { now = () => Date.now(), wait = delay } = {}) {
    this.fetcher = fetcher;
    this.now = now;
    this.wait = wait;
    this.index = null;
    this.indexTime = null;
    this.markets = new Map();
    this.nextStart = 0;
    this.blockedUntil = 0;
    this.queue = Promise.resolve();
  }

  async request(path, params, signal) {
    // Serialize requests as well as starts, so queued work observes a 429 cooldown.
    const run = async () => {
      abortIfNeeded(signal);
      if (this.now() < this.blockedUntil) throw Error('CoinGecko cooldown active; retry after ' + new Date(this.blockedUntil).toISOString());
      const wait = Math.max(0, this.nextStart - this.now());
      if (wait) await this.wait(wait, signal);
      abortIfNeeded(signal);
      if (this.now() < this.blockedUntil) throw Error('CoinGecko cooldown active');
      this.nextStart = this.now() + REQUEST_INTERVAL;
      const timeout = AbortSignal.timeout(15000);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      try {
        const response = await this.fetcher(`${ORIGIN}/${path}?${new URLSearchParams(params)}`, { signal: requestSignal });
        if (response.status === 429) {
          const retryAfter = response.headers?.get('Retry-After');
          const seconds = retryAfter != null && String(retryAfter).trim() !== '' ? Number(retryAfter) : NaN;
          const retryAt = Number.isFinite(seconds) ? this.now() + Math.max(0, seconds) * 1000 : Date.parse(retryAfter || '');
          this.blockedUntil = Math.max(this.now() + 60000, Number.isFinite(retryAt) ? retryAt : 0);
          const error = Error('CoinGecko HTTP 429: rate limit; requests paused until ' + new Date(this.blockedUntil).toISOString());
          error.rateLimited = true;
          throw error;
        }
        if (!response.ok) throw Error(`CoinGecko HTTP ${response.status}`);
        const data = await response.json();
        abortIfNeeded(requestSignal);
        return data;
      } catch (error) {
        if (requestSignal.aborted) throw requestSignal.reason || error;
        if (String(error.message).startsWith('CoinGecko')) throw error;
        throw Error('CoinGecko request failed: ' + error.message, { cause: error });
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  async loadIndex(signal) {
    if (this.index && this.now() >= this.indexTime && this.now() - this.indexTime < INDEX_TTL) return;
    const list = await this.request('coins/list', { include_platform: 'false' }, signal);
    if (!Array.isArray(list) || !list.length) throw Error('CoinGecko returned an invalid coin index');
    const byId = new Map(), bySymbol = new Map(), seenIds = new Set();
    for (const coin of list) {
      if (!coin || typeof coin.id !== 'string' || !coin.id.trim() || typeof coin.symbol !== 'string' || seenIds.has(coin.id)) {
        throw Error('CoinGecko returned an invalid coin identity');
      }
      seenIds.add(coin.id);
      const symbol = coin.symbol.trim().toUpperCase();
      // The full live index includes a few assets with empty symbols. They cannot
      // match a Bybit base; ignore those entries without discarding valid assets.
      if (!symbol) continue;
      byId.set(coin.id, symbol);
      bySymbol.set(symbol, [...(bySymbol.get(symbol) || []), coin.id]);
    }
    if (!byId.size) throw Error('CoinGecko returned an empty coin identity index');
    this.index = { byId, bySymbol };
    this.indexTime = this.now();
  }

  resolve(instrument) {
    // Bybit also lists stock, ETF and commodity contracts. Their symbols must
    // never inherit the circulating cap of an unrelated same-symbol token.
    if (instrument.contractType === 'LinearPerpetual' && String(instrument.symbolType || '').trim()) {
      return { error: 'Not a verified crypto circulating-cap asset' };
    }
    let symbol = typeof instrument.baseCoin === 'string' ? instrument.baseCoin.trim().toUpperCase() : '';
    let multiplier = 1;
    if (instrument.contractType === 'LinearPerpetual' && instrument.settleCoin === 'USDT' && MULTIPLIERS[symbol]) {
      [symbol, multiplier] = MULTIPLIERS[symbol];
    }
    const override = IDS[symbol];
    if (override) {
      if (this.index.byId.get(override) !== symbol) return { error: 'Market-cap identity unavailable', id: override };
      return { id: override, symbol, multiplier };
    }
    const candidates = this.index.bySymbol.get(symbol) || [];
    if (candidates.length !== 1) return { error: candidates.length ? 'Ambiguous market-cap identity' : 'Market-cap identity unavailable' };
    return { id: candidates[0], symbol, multiplier };
  }

  evaluate(identity, record, ticker, asOf) {
    const { id, symbol, multiplier } = identity;
    if (!record) return unavailable('Market cap unavailable', id);
    if (record.id !== id || typeof record.symbol !== 'string' || record.symbol.trim().toUpperCase() !== symbol) {
      return unavailable('Market-cap identity mismatch', id);
    }
    const time = typeof record.last_updated === 'string' ? Date.parse(record.last_updated) : NaN;
    if (!Number.isFinite(time)) return unavailable('Market-cap timestamp unavailable', id);
    if (time > asOf + FUTURE_TOLERANCE) return unavailable('Market-cap timestamp is in the future', id, time);
    if (asOf - time > MAX_AGE) return unavailable('Stale market cap', id, time);
    if (!positive(record.market_cap) || !positive(record.circulating_supply) || !positive(record.current_price)) {
      return unavailable('Circulating market cap unavailable', id, time);
    }
    const price = tickerPrice(ticker?.lastPrice);
    if (price == null) return unavailable('Price unavailable for market-cap identity check', id, time);
    if (Math.abs(price / multiplier / record.current_price - 1) > 0.2 + 1e-12) {
      return unavailable('Market-cap price mismatch', id, time);
    }
    return { marketCap: record.market_cap, capTime: time, capId: id, capStatus: 'Verified' };
  }

  async load(instruments, tickersMap, asOf, signal) {
    abortIfNeeded(signal);
    if (!Number.isFinite(asOf) || asOf <= 0) throw Error('Invalid market-cap scan cutoff');
    const result = new Map();
    if (!instruments.length) return result;
    await this.loadIndex(signal);
    const identities = new Map(), needed = new Set();
    for (const instrument of instruments) {
      const identity = this.resolve(instrument);
      identities.set(instrument.symbol, identity);
      if (identity.error) { result.set(instrument.symbol, unavailable(identity.error, identity.id || null)); continue; }
      const cached = this.markets.get(identity.id);
      if (!cached || this.now() < cached.fetchedAt || this.now() - cached.fetchedAt >= MARKET_TTL) needed.add(identity.id);
    }
    const ids = [...needed];
    for (let start = 0; start < ids.length; start += 100) {
      const batch = ids.slice(start, start + 100), expected = new Set(batch);
      const data = await this.request('coins/markets', { vs_currency: 'usd', ids: batch.join(','), per_page: '250', page: '1', sparkline: 'false' }, signal);
      if (!Array.isArray(data)) throw Error('CoinGecko returned invalid market-cap data');
      const records = new Map();
      for (const record of data) {
        if (!record || !expected.has(record.id) || records.has(record.id)) throw Error('CoinGecko returned an unexpected or duplicate market-cap ID');
        records.set(record.id, record);
      }
      // A missing individual asset is unavailable; malformed responses and transport
      // failures throw. No failed request replaces the previous cache contents.
      const fetchedAt = this.now();
      for (const id of batch) this.markets.set(id, { record: records.get(id) || null, fetchedAt });
    }
    abortIfNeeded(signal);
    for (const instrument of instruments) {
      const identity = identities.get(instrument.symbol);
      if (!identity.error) result.set(instrument.symbol, this.evaluate(identity, this.markets.get(identity.id)?.record, tickersMap.get(instrument.symbol), asOf));
    }
    return result;
  }
}
