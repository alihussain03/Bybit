import { ema, atrPercent, lastCloseTime } from './core.mjs';

export const SCALP_PROFILE = 'closed1m-breakout10-trend5m-paper-v1';
export const DEFAULT_SCALP_CONFIG = Object.freeze({
  minRvol: 1.5, setupMaxAgeSec: 120, maxChaseAtr: .5,
  maxQuoteAgeMs: 5000, maxBookAgeMs: 5000, orderSizeUSDT: null, feePct: null,
  maxSpreadPct: .1, maxSlippagePct: .1, maxCostPct: .35, minNetRR: 1.2, maxHoldSec: 300,
});
const finite = value => typeof value === 'number' && Number.isFinite(value);
const positive = value => finite(value) && value > 0;
const configOf = value => ({ ...DEFAULT_SCALP_CONFIG, ...value });
const fail = reason => ({ ok: false, reason });
const side = direction => direction === 'long' ? 1 : direction === 'short' ? -1 : 0;
const active = record => record.status === 'open' || record.status === 'pending';
const number = value => value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);

// An old gap can invalidate VWAP without invalidating a complete recent setup window.
// A gap within the required recent history still fails closed.
function recent(candles, interval, asOf, minimum) {
  if (!Array.isArray(candles) || !positive(asOf)) return null;
  const step = interval === '1m' ? 60000 : 300000;
  const expected = lastCloseTime(asOf, interval);
  const eligible = candles.filter(c => c && finite(c.closeTime) && c.closeTime <= expected)
    .slice().sort((a, b) => a.openTime - b.openTime);
  const result = [];
  let closeTime = expected;
  for (let i = eligible.length - 1; i >= 0; i--) {
    const c = eligible[i];
    if (!finite(c.openTime) || c.openTime % step !== 0 || c.closeTime !== closeTime ||
        c.closeTime !== c.openTime + step - 1 || !positive(c.close) || !positive(c.low) ||
        !positive(c.high) || c.low > c.close || c.high < c.close || !finite(c.volume) || c.volume < 0) break;
    result.push(c);
    closeTime -= step;
  }
  return result.length >= minimum ? result.reverse() : null;
}

export function proposeSetup({ symbol, market, one, five, asOf, config } = {}) {
  const c = configOf(config);
  if (!/^[A-Z0-9]+USDT$/.test(symbol || '') || !['spot', 'linear'].includes(market) ||
      !positive(c.minRvol) || !positive(c.setupMaxAgeSec) || !finite(c.maxChaseAtr) || c.maxChaseAtr < 0) return null;
  const minute = recent(one, '1m', asOf, 21), trend = recent(five, '5m', asOf, 100);
  if (!minute || !trend) return null;
  const bars = minute.slice(-100), latest = bars.at(-1), prior = bars.slice(-11, -1);
  const baseline = bars.slice(-21, -1).reduce((sum, bar) => sum + bar.volume, 0) / 20;
  if (!(baseline > 0) || latest.volume / baseline < c.minRvol) return null;
  const closes = trend.slice(-100).map(bar => bar.close);
  const fast = ema(closes, 9).at(-1), slow = ema(closes, 21).at(-1), trendClose = closes.at(-1);
  const upper = Math.max(...prior.map(bar => bar.high)), lower = Math.min(...prior.map(bar => bar.low));
  const direction = trendClose > fast && fast > slow && latest.close > upper ? 'long' :
    market === 'linear' && trendClose < fast && fast < slow && latest.close < lower ? 'short' : null;
  if (!direction) return null;
  const sign = side(direction), trigger = direction === 'long' ? upper : lower;
  const stop = direction === 'long' ? Math.min(...bars.slice(-3).map(bar => bar.low)) : Math.max(...bars.slice(-3).map(bar => bar.high));
  const risk = sign * (trigger - stop), atr = atrPercent(bars) * latest.close / 100;
  if (!positive(risk) || !positive(atr)) return null;
  const target = trigger + sign * 2 * risk;
  if (!positive(target)) return null;
  return {
    id: `${SCALP_PROFILE}:${market}:${symbol}:${direction}:${latest.closeTime}`,
    profile: SCALP_PROFILE, symbol, market, direction, trigger, stop, target, atr,
    signalClose: latest.close, rvol: latest.volume / baseline, trendEma9: fast, trendEma21: slow,
    barCloseTime: latest.closeTime, createdAt: asOf, expiresAt: latest.closeTime + c.setupMaxAgeSec * 1000,
    reason: `${direction === 'long' ? 'Bullish' : 'Bearish'} 5m EMA9/21 trend; completed 1m close breaks the previous 10 bars with elevated volume.`,
  };
}

function normalizedQuote(quote) {
  return {
    bid: number(quote?.bid ?? quote?.bid1Price), ask: number(quote?.ask ?? quote?.ask1Price),
    timestamp: number(quote?.timestamp ?? quote?.quoteTime ?? quote?.ts), market: quote?.market,
  };
}
function quoteValid(quote, now, maxAge) {
  return positive(quote.bid) && positive(quote.ask) && quote.ask >= quote.bid &&
    finite(quote.timestamp) && quote.timestamp <= now && now - quote.timestamp <= maxAge;
}
function bookLevels(raw, buy) {
  if (!Array.isArray(raw) || !raw.length) return null;
  const levels = raw.map(level => Array.isArray(level) ? [number(level[0]), number(level[1])] : [null, null]);
  if (levels.some(([price, qty]) => !positive(price) || !positive(qty)) || new Set(levels.map(level => level[0])).size !== levels.length) return null;
  return levels.sort((a, b) => buy ? a[0] - b[0] : b[0] - a[0]);
}
function fillBudget(levels, budget) {
  let remaining = budget, quantity = 0, notional = 0;
  for (const [price, available] of levels) {
    const value = Math.min(remaining, price * available);
    quantity += value / price; notional += value; remaining -= value;
    if (remaining <= budget * 1e-12) break;
  }
  return remaining <= budget * 1e-12 && positive(quantity) ? { quantity, notional, price: notional / quantity } : null;
}
function fillQuantity(levels, quantity) {
  let remaining = quantity, notional = 0;
  for (const [price, available] of levels) {
    const used = Math.min(remaining, available);
    notional += used * price; remaining -= used;
    if (remaining <= quantity * 1e-12) break;
  }
  return remaining <= quantity * 1e-12 ? { quantity, notional, price: notional / quantity } : null;
}

export function evaluateExecution(setup, { book, quote, now, config } = {}) {
  const c = configOf(config), sign = side(setup?.direction), q = normalizedQuote(quote);
  if (!setup || !sign || !positive(now) || !['spot', 'linear'].includes(setup.market) ||
      setup.market === 'spot' && sign < 0 || ![setup.trigger, setup.stop, setup.target, setup.atr].every(positive) ||
      !finite(setup.barCloseTime) || !finite(setup.expiresAt) || now < setup.barCloseTime || now >= setup.expiresAt) return fail('Setup is unavailable or expired.');
  if (sign * (setup.trigger - setup.stop) <= 0 || sign * (setup.target - setup.trigger) <= 0) return fail('Invalid setup levels.');
  if (!positive(c.orderSizeUSDT)) return fail('Enter a positive paper order size in USDT.');
  if (!finite(c.feePct) || c.feePct < 0 || c.feePct >= 100) return fail('Enter your per-side taker fee percentage explicitly.');
  if (![c.maxQuoteAgeMs, c.maxBookAgeMs, c.minNetRR, c.maxHoldSec].every(positive) ||
      ![c.maxSpreadPct, c.maxSlippagePct, c.maxCostPct, c.maxChaseAtr].every(value => finite(value) && value >= 0)) return fail('Invalid execution limits.');
  if (q.market != null && q.market !== setup.market) return fail('Quote belongs to a different market.');
  if (!quoteValid(q, now, c.maxQuoteAgeMs)) return fail('Fresh bid and ask required; quote is invalid, future-dated or stale.');
  const bookTime = number(book?.ts);
  if (!finite(bookTime) || bookTime > now || now - bookTime > c.maxBookAgeMs) return fail('Fresh order book required.');
  const bids = bookLevels(book?.b, false), asks = bookLevels(book?.a, true);
  if (!bids || !asks || asks[0][0] < bids[0][0]) return fail('Order book is invalid.');
  const mid = (bids[0][0] + asks[0][0]) / 2, spreadPct = (asks[0][0] - bids[0][0]) / mid * 100;
  const quoteSpreadPct = (q.ask - q.bid) / ((q.ask + q.bid) / 2) * 100;
  if (Math.max(spreadPct, quoteSpreadPct) > c.maxSpreadPct) return fail('Spread exceeds the configured limit.');
  const quoteMid = (q.ask + q.bid) / 2;
  if (sign * (quoteMid - setup.trigger) < 0 || sign * (quoteMid - setup.target) >= 0) return fail('Live quote has lost the breakout or already reached the target.');
  if (sign * (quoteMid - setup.trigger) > c.maxChaseAtr * setup.atr) return fail('Live quote is extended beyond the configured ATR chase limit.');
  const entry = fillBudget(sign > 0 ? asks : bids, c.orderSizeUSDT);
  if (!entry) return fail('Insufficient entry book depth for the paper order.');
  const exit = fillQuantity(sign > 0 ? bids : asks, entry.quantity);
  if (!exit) return fail('Insufficient exit book depth for the same base quantity.');
  if (sign * (entry.price - setup.trigger) < 0 || sign * (entry.price - setup.target) >= 0) return fail('Price has lost the breakout or already reached the target.');
  if (sign * (entry.price - setup.trigger) > c.maxChaseAtr * setup.atr) return fail('Price is extended beyond the configured ATR chase limit.');
  const entrySlippagePct = sign * (entry.price / mid - 1) * 100;
  const exitSlippagePct = sign * (1 - exit.price / mid) * 100;
  if (Math.max(entrySlippagePct, exitSlippagePct) > c.maxSlippagePct) return fail('Estimated slippage exceeds the configured per-side limit.');
  const feeRate = c.feePct / 100;
  const roundTripCostUSDT = sign * (entry.notional - exit.notional) + (entry.notional + exit.notional) * feeRate;
  const costPct = roundTripCostUSDT / entry.notional * 100;
  if (costPct > c.maxCostPct) return fail('Estimated round-trip cost exceeds the configured limit.');
  // Project the same observed exit-side spread/depth discount at the setup levels.
  // Entry fill is already executable; do not add spread again.
  const targetFill = setup.target * (1 - sign * exitSlippagePct / 100);
  const stopFill = setup.stop * (1 - sign * exitSlippagePct / 100);
  const netRewardUSDT = sign * (targetFill - entry.price) * entry.quantity - (targetFill + entry.price) * entry.quantity * feeRate;
  const netRiskUSDT = sign * (entry.price - stopFill) * entry.quantity + (stopFill + entry.price) * entry.quantity * feeRate;
  const netRR = netRewardUSDT / netRiskUSDT;
  if (!positive(netRewardUSDT) || !positive(netRiskUSDT) || !finite(netRR) || netRR < c.minNetRR) return fail('Estimated reward after costs does not meet the minimum net reward/risk.');
  return {
    ok: true, setupId: setup.id, reason: 'Fresh quotes and book pass the configured paper-execution limits.',
    entryPrice: entry.price, quantity: entry.quantity, entryNotional: entry.notional,
    stop: setup.stop, target: setup.target, feePct: c.feePct, spreadPct, quoteSpreadPct,
    entrySlippagePct, exitSlippagePct, roundTripCostUSDT, costPct, netRewardUSDT, netRiskUSDT, netRR,
    projectedTargetFill: targetFill, projectedStopFill: stopFill, quoteTime: q.timestamp, bookTime,
    bid: q.bid, ask: q.ask, validatedAt: now,
  };
}

export class PaperJournal {
  constructor({ storage = null, now = () => Date.now(), key = 'bybit-paper-scalps-v1' } = {}) {
    this.storage = storage; this.now = now; this.key = key; this.records = [];
    this.error = ''; this.storageError = ''; this.retention = { maxRecords: 1000, droppedCount: 0 };
    try {
      const raw = storage?.getItem(key);
      if (raw) {
        const saved = JSON.parse(raw);
        if (saved?.version !== 1 || !Array.isArray(saved.records) || saved.records.some(record => !record || typeof record.id !== 'string')) throw Error('Invalid saved paper journal');
        this.records = saved.records;
        this.retention.droppedCount = Number.isInteger(saved.droppedCount) && saved.droppedCount > 0 ? saved.droppedCount : 0;
        this.interrupt('Page reloaded; continuous quote coverage cannot be established.', now());
        this._trim();
      }
    } catch (error) { this._error(error); }
    if (!storage) this._error(Error('Paper journal persistence is unavailable.'));
  }
  _error(error) { this.error = this.storageError = `Paper journal storage: ${error.message || error}`; }
  _trim() {
    while (this.records.length > this.retention.maxRecords) {
      const index = this.records.findIndex(record => !active(record));
      if (index < 0) break;
      this.records.splice(index, 1); this.retention.droppedCount++;
    }
  }
  _save() {
    this._trim();
    if (!this.storage) return;
    try {
      this.storage.setItem(this.key, JSON.stringify({ version: 1, droppedCount: this.retention.droppedCount, records: this.records }));
      this.error = this.storageError = '';
    } catch (error) { this._error(error); }
  }
  track(setup, { now = this.now(), config } = {}) {
    if (!setup?.id || !side(setup.direction) || !positive(now) || !finite(setup.expiresAt) || now >= setup.expiresAt) return fail('Setup is unavailable or expired.');
    const existing = this.records.find(record => record.id === setup.id);
    if (existing) return { ...fail('Setup already recorded.'), record: existing };
    if (this.records.filter(active).length >= this.retention.maxRecords) return fail('Journal active-record retention limit reached.');
    const record = {
      id: setup.id, profile: setup.profile, symbol: setup.symbol, market: setup.market, direction: setup.direction,
      setup: { ...setup }, status: 'pending', createdAt: now, expiresAt: setup.expiresAt, enteredAt: null,
      closedAt: null, entryPrice: null, exitPrice: null, quantity: null, stop: setup.stop, target: setup.target,
      feePct: null, netPnlUSDT: null, reason: 'Awaiting fresh quotes and order-book validation.',
      assumptions: { ...configOf(config) },
    };
    this.records.push(record); this._save();
    return { ok: true, reason: record.reason, record };
  }
  open(setup, execution, { now = this.now(), config } = {}) {
    const c = configOf(config);
    if (!execution?.ok || !positive(execution.entryPrice) || !positive(execution.quantity) ||
        !finite(execution.feePct) || execution.feePct < 0 || execution.feePct >= 100 ||
        !positive(c.maxHoldSec) || !positive(c.maxQuoteAgeMs) || !positive(c.maxBookAgeMs) || !positive(now) ||
        !finite(execution.quoteTime) || execution.quoteTime > now || now - execution.quoteTime > c.maxQuoteAgeMs ||
        !finite(execution.bookTime) || execution.bookTime > now || now - execution.bookTime > c.maxBookAgeMs ||
        !setup?.id || execution.setupId !== setup.id || now >= setup.expiresAt ||
        ![execution.stop, execution.target].every(positive) ||
        side(setup.direction) * (execution.entryPrice - execution.stop) <= 0 ||
        side(setup.direction) * (execution.target - execution.entryPrice) <= 0) return fail('A current, valid execution estimate is required.');
    let record = this.records.find(item => item.id === setup.id);
    if (record && record.status !== 'pending') return { ...fail('Setup already entered or completed.'), record };
    if (this.records.some(item => item.id !== setup.id && item.status === 'open' && item.symbol === setup.symbol && item.market === setup.market)) return fail('A paper position is already open for this market and symbol.');
    if (!record) {
      const tracked = this.track(setup, { now, config });
      if (!tracked.ok) return tracked;
      record = tracked.record;
    }
    if (record.setup?.barCloseTime !== setup.barCloseTime || record.setup?.market !== setup.market ||
        record.setup?.symbol !== setup.symbol || record.setup?.direction !== setup.direction) return fail('Setup identity does not match the pending record.');
    Object.assign(record, {
      status: 'open', enteredAt: now, entryPrice: execution.entryPrice, quantity: execution.quantity,
      feePct: execution.feePct, stop: execution.stop, target: execution.target,
      execution: { ...execution }, assumptions: { ...c, feePct: execution.feePct },
      exitModel: 'Observed best bid/ask estimate with both fees; exit depth impact and actual fills are unverified.',
      holdUntil: now + c.maxHoldSec * 1000, lastObservedAt: now, lastQuoteTime: execution.quoteTime,
      lastBid: execution.bid, lastAsk: execution.ask,
      reason: 'Paper entry only; no order was sent.',
    });
    this._save(); return { ok: true, reason: record.reason, record };
  }
  _unknown(record, reason, now) {
    Object.assign(record, { status: record.status === 'pending' ? 'missed' : 'interrupted', closedAt: now,
      exitPrice: null, netPnlUSDT: null, reason });
  }
  _close(record, status, exitPrice, now) {
    const grossPnlUSDT = side(record.direction) * (exitPrice - record.entryPrice) * record.quantity;
    const feesUSDT = (record.entryPrice + exitPrice) * record.quantity * record.feePct / 100;
    Object.assign(record, { status, closedAt: now, exitPrice, grossPnlUSDT, feesUSDT,
      netPnlUSDT: grossPnlUSDT - feesUSDT,
      reason: `${status} at observed ${record.direction === 'long' ? 'bid' : 'ask'}; quote-based paper result, not a confirmed execution.`,
    });
  }
  update(symbol, quote, now = this.now()) {
    if (!positive(now)) return [];
    const q = normalizedQuote(quote), changed = [];
    const matches = this.records.filter(record => record.status === 'open' && record.symbol === symbol && (q.market == null || q.market === record.market));
    if (q.market == null && new Set(matches.map(record => record.market)).size > 1) return [];
    for (const record of matches) {
      const maxAge = record.assumptions.maxQuoteAgeMs;
      if (!quoteValid(q, now, maxAge) || now - record.lastObservedAt > maxAge || q.timestamp - record.lastQuoteTime > maxAge) {
        this._unknown(record, 'Quote coverage interrupted; outcome is unknown.', now); changed.push(record); continue;
      }
      if (q.timestamp < record.lastQuoteTime) continue;
      record.lastObservedAt = now; record.lastQuoteTime = q.timestamp; record.lastBid = q.bid; record.lastAsk = q.ask;
      const price = record.direction === 'long' ? q.bid : q.ask, sign = side(record.direction);
      const status = sign * (price - record.stop) <= 0 ? 'stop' : sign * (price - record.target) >= 0 ? 'target' : now >= record.holdUntil ? 'timeout' : null;
      if (status) { this._close(record, status, price, now); changed.push(record); }
    }
    if (changed.length) this._save();
    return changed;
  }
  expire(now = this.now()) {
    if (!positive(now)) return [];
    const changed = [];
    for (const record of this.records.filter(active)) {
      if (record.status === 'pending' && now >= record.expiresAt) {
        this._unknown(record, 'Setup expired before paper entry.', now); changed.push(record);
      } else if (record.status === 'open') {
        const maxAge = record.assumptions.maxQuoteAgeMs;
        if (now - record.lastObservedAt > maxAge || now - record.lastQuoteTime > maxAge) {
          this._unknown(record, 'Quote coverage interrupted; outcome is unknown.', now); changed.push(record);
        } else if (now >= record.holdUntil) {
          const price = record.direction === 'long' ? record.lastBid : record.lastAsk;
          if (positive(price)) this._close(record, 'timeout', price, now);
          else this._unknown(record, 'No executable quote at the paper holding limit.', now);
          changed.push(record);
        }
      }
    }
    if (changed.length) this._save();
    return changed;
  }
  interrupt(reason = 'Monitoring stopped; outcome is unknown.', now = this.now()) {
    const changed = this.records.filter(active);
    for (const record of changed) this._unknown(record, reason, now);
    if (changed.length) this._save();
    return changed;
  }
  exportJSON() {
    return JSON.stringify({ version: 1, profile: SCALP_PROFILE, paperOnly: true,
      retention: this.retention, exportedAt: this.now(), records: this.records }, null, 2);
  }
}
