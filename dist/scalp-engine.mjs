import { ema, atrPercent, lastCloseTime } from './core.mjs';

export const SCALP_PROFILE = 'closed1m-breakout10-trend5m-signals-v1';
export const DEFAULT_SCALP_CONFIG = Object.freeze({
  minRvol: 1.5, setupMaxAgeSec: 120, maxChaseAtr: .5,
  maxQuoteAgeMs: 5000, maxBookAgeMs: 5000, orderSizeUSDT: null, feePct: null,
  maxSpreadPct: .1, maxSlippagePct: .1, maxCostPct: .35, minNetRR: 1.2,
});
const finite = value => typeof value === 'number' && Number.isFinite(value);
const positive = value => finite(value) && value > 0;
const configOf = value => ({ ...DEFAULT_SCALP_CONFIG, ...value });
const fail = reason => ({ ok: false, reason });
const side = direction => direction === 'long' ? 1 : direction === 'short' ? -1 : 0;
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

// Keep rejection reasons alongside the rule that rejected a setup so the UI
// can explain an empty alert list without maintaining a second strategy.
export function inspectSetup({ symbol, market, one, five, asOf, config } = {}) {
  const wait = reason => ({setup:null, reason});
  const c = configOf(config);
  if (!/^[A-Z0-9]+USDT$/.test(symbol || '') || !['spot', 'linear'].includes(market) ||
      !positive(c.minRvol) || !positive(c.setupMaxAgeSec) || !finite(c.maxChaseAtr) || c.maxChaseAtr < 0) return wait('Invalid market or setup rules.');
  const minute = recent(one, '1m', asOf, 21), trend = recent(five, '5m', asOf, 100);
  if (!minute) return wait('Waiting for 21 consecutive completed 1m candles through the latest close.');
  if (!trend) return wait('Waiting for 100 consecutive completed 5m candles through the latest close.');
  const bars = minute.slice(-100), latest = bars.at(-1), prior = bars.slice(-11, -1);
  const baseline = bars.slice(-21, -1).reduce((sum, bar) => sum + bar.volume, 0) / 20;
  if (!(baseline > 0)) return wait('The previous 20 completed 1m candles have no positive volume baseline.');
  if (latest.volume / baseline < c.minRvol) return wait(`1m relative volume ${(latest.volume / baseline).toFixed(2)}× is below ${c.minRvol}×.`);
  const closes = trend.slice(-100).map(bar => bar.close);
  const fast = ema(closes, 9).at(-1), slow = ema(closes, 21).at(-1), trendClose = closes.at(-1);
  const upper = Math.max(...prior.map(bar => bar.high)), lower = Math.min(...prior.map(bar => bar.low));
  const direction = trendClose > fast && fast > slow && latest.close > upper ? 'long' :
    market === 'linear' && trendClose < fast && fast < slow && latest.close < lower ? 'short' : null;
  if (!direction) {
    if (trendClose > fast && fast > slow) return wait(`Bullish 5m trend; completed 1m close ${latest.close} must exceed the prior 10-bar high ${upper}.`);
    if (trendClose < fast && fast < slow) return wait(market === 'spot' ? 'Bearish 5m trend; spot requires a bullish long setup.' : `Bearish 5m trend; completed 1m close ${latest.close} must break below the prior 10-bar low ${lower}.`);
    return wait('5m close and EMA9/EMA21 are not aligned in a directional trend.');
  }
  const sign = side(direction), trigger = direction === 'long' ? upper : lower;
  const stop = direction === 'long' ? Math.min(...bars.slice(-3).map(bar => bar.low)) : Math.max(...bars.slice(-3).map(bar => bar.high));
  const risk = sign * (trigger - stop), atr = atrPercent(bars) * latest.close / 100;
  if (!positive(risk) || !positive(atr)) return wait('The breakout has no valid stop distance or positive ATR.');
  const target = trigger + sign * 2 * risk;
  if (!positive(target)) return wait('The breakout produces an invalid target price.');
  const setup = {
    id: `${SCALP_PROFILE}:${market}:${symbol}:${direction}:${latest.closeTime}`,
    profile: SCALP_PROFILE, symbol, market, direction, trigger, stop, target, atr,
    signalClose: latest.close, rvol: latest.volume / baseline, trendEma9: fast, trendEma21: slow,
    barCloseTime: latest.closeTime, createdAt: asOf, expiresAt: latest.closeTime + c.setupMaxAgeSec * 1000,
    reason: `${direction === 'long' ? 'Bullish' : 'Bearish'} 5m EMA9/21 trend; completed 1m close breaks the previous 10 bars with elevated volume.`,
  };
  return {setup, reason:setup.reason};
}

export function proposeSetup(input) { return inspectSetup(input).setup; }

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

export function checkSignalQuote(setup, quote, now, config) {
  const c = configOf(config), sign = side(setup?.direction), q = normalizedQuote(quote);
  if (!setup || !sign || !positive(now) || ![setup.trigger,setup.stop,setup.target,setup.atr].every(positive) || now >= setup.expiresAt) return fail('Signal is unavailable or expired.');
  if (q.market !== setup.market) return fail('Quote belongs to a different market.');
  if (!quoteValid(q,now,c.maxQuoteAgeMs)) return fail('Fresh bid and ask required; quote is invalid, future-dated or stale.');
  const mid = (q.ask+q.bid)/2;
  if ((q.ask-q.bid)/mid*100 > c.maxSpreadPct) return fail('Spread exceeds the configured limit.');
  if (sign*(mid-setup.target) >= 0) return fail('Target level reached; signal withdrawn, not a recorded trade outcome.');
  if (sign*(mid-setup.trigger) < 0) return fail('Live quote has lost the breakout.');
  if (sign*(mid-setup.trigger) > c.maxChaseAtr*setup.atr) return fail('Live quote is extended beyond the configured ATR chase limit.');
  return {ok:true};
}

export function evaluateExecution(setup, { book, quote, now, config } = {}) {
  const c = configOf(config), sign = side(setup?.direction), q = normalizedQuote(quote);
  if (!setup || !sign || !positive(now) || !['spot', 'linear'].includes(setup.market) ||
      setup.market === 'spot' && sign < 0 || ![setup.trigger, setup.stop, setup.target, setup.atr].every(positive) ||
      !finite(setup.barCloseTime) || !finite(setup.expiresAt) || now < setup.barCloseTime || now >= setup.expiresAt) return fail('Setup is unavailable or expired.');
  if (sign * (setup.trigger - setup.stop) <= 0 || sign * (setup.target - setup.trigger) <= 0) return fail('Invalid setup levels.');
  if (!positive(c.orderSizeUSDT)) return fail('Enter a positive reference size for the depth estimate.');
  const costsVerified = c.feePct != null;
  if (costsVerified && (!finite(c.feePct) || c.feePct < 0 || c.feePct >= 100)) return fail('Invalid per-side taker fee percentage.');
  if (![c.maxQuoteAgeMs, c.maxBookAgeMs, c.minNetRR].every(positive) ||
      ![c.maxSpreadPct, c.maxSlippagePct, c.maxCostPct, c.maxChaseAtr].every(value => finite(value) && value >= 0)) return fail('Invalid execution limits.');
  const liveCheck = checkSignalQuote(setup,quote,now,c);
  if (!liveCheck.ok) return liveCheck;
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
  if (!entry) return fail('Insufficient entry book depth for the reference size.');
  const exit = fillQuantity(sign > 0 ? bids : asks, entry.quantity);
  if (!exit) return fail('Insufficient exit book depth for the same base quantity.');
  if (sign * (entry.price - setup.trigger) < 0 || sign * (entry.price - setup.target) >= 0) return fail('Price has lost the breakout or already reached the target.');
  if (sign * (entry.price - setup.trigger) > c.maxChaseAtr * setup.atr) return fail('Price is extended beyond the configured ATR chase limit.');
  const entrySlippagePct = sign * (entry.price / mid - 1) * 100;
  const exitSlippagePct = sign * (1 - exit.price / mid) * 100;
  if (Math.max(entrySlippagePct, exitSlippagePct) > c.maxSlippagePct) return fail('Estimated slippage exceeds the configured per-side limit.');
  // A blank fee never becomes a claimed zero-fee net result. Before-fee checks
  // remain useful, while fee-dependent output fields explicitly stay null.
  const feeRate = costsVerified ? c.feePct / 100 : 0;
  const roundTripCostUSDT = sign * (entry.notional - exit.notional) + (entry.notional + exit.notional) * feeRate;
  const costPct = roundTripCostUSDT / entry.notional * 100;
  if (costPct > c.maxCostPct) return fail(costsVerified ? 'Estimated round-trip cost exceeds the configured limit.' : 'Estimated spread/depth cost alone exceeds the configured round-trip limit.');
  // Project the same observed exit-side spread/depth discount at the setup levels.
  // Entry fill is already executable; do not add spread again.
  const targetFill = setup.target * (1 - sign * exitSlippagePct / 100);
  const stopFill = setup.stop * (1 - sign * exitSlippagePct / 100);
  const netRewardUSDT = sign * (targetFill - entry.price) * entry.quantity - (targetFill + entry.price) * entry.quantity * feeRate;
  const netRiskUSDT = sign * (entry.price - stopFill) * entry.quantity + (stopFill + entry.price) * entry.quantity * feeRate;
  const netRR = netRewardUSDT / netRiskUSDT;
  if (!positive(netRewardUSDT) || !positive(netRiskUSDT) || !finite(netRR) || netRR < c.minNetRR) return fail(costsVerified ? 'Estimated reward after costs does not meet the minimum net reward/risk.' : 'Estimated reward/risk before fees does not meet the configured minimum.');
  return {
    ok: true, setupId: setup.id, costsVerified,
    reason: costsVerified ? 'Fresh quotes, depth and estimated costs pass the signal checks.' : 'Fresh quotes and depth pass; fees and net reward/risk are unverified.',
    entryPrice: entry.price, quantity: entry.quantity, entryNotional: entry.notional,
    stop: setup.stop, target: setup.target, feePct: costsVerified ? c.feePct : null, spreadPct, quoteSpreadPct,
    entrySlippagePct, exitSlippagePct,
    roundTripCostUSDT: costsVerified ? roundTripCostUSDT : null, costPct: costsVerified ? costPct : null,
    netRewardUSDT: costsVerified ? netRewardUSDT : null, netRiskUSDT: costsVerified ? netRiskUSDT : null,
    netRR: costsVerified ? netRR : null, rewardRiskBeforeFees: sign*(targetFill-entry.price)/(sign*(entry.price-stopFill)),
    costExFeesPct: sign*(entry.notional-exit.notional)/entry.notional*100,
    projectedTargetFill: targetFill, projectedStopFill: stopFill, quoteTime: q.timestamp, bookTime,
    bid: q.bid, ask: q.ask, validatedAt: now,
  };
}

// Records issued signals only. There are no positions, fills, holding periods,
// wins/losses or P&L. The separate key deliberately leaves old paper data intact.
export class SignalJournal {
  constructor({storage=null, now=()=>Date.now(), key='bybit-scalp-signals-v1'}={}) {
    Object.assign(this,{storage,now,key});this.records=[];this.error='';this.storageError='';
    this.retention={maxRecords:1000,droppedCount:0};
    try {
      const raw=storage?.getItem(key);
      if(raw){
        const saved=JSON.parse(raw);
        if(saved?.version!==1 || saved.mode!=='signals' || !Array.isArray(saved.records) || saved.records.some(r=>
          !r || typeof r.id!=='string' || !['active','expired','withdrawn'].includes(r.status) ||
          !['spot','linear'].includes(r.market) || !/^[A-Z0-9]+USDT$/.test(r.symbol||'') || !side(r.direction) ||
          !positive(r.expiresAt) || !r.setup || !r.checks || !r.assumptions)) throw Error('Invalid saved signal history');
        this.records=saved.records;
        this.retention.droppedCount=Number.isSafeInteger(saved.droppedCount)&&saved.droppedCount>0?saved.droppedCount:0;
        this.withdrawAll('Page reloaded; signal needs a new live setup.',now());this._trim();
      }
    } catch(error){this._error(error);}
    if(!storage)this._error(Error('Persistence is unavailable.'));
  }
  _error(error){this.error=this.storageError='Signal history storage: '+(error.message||error);}
  _trim(){
    while(this.records.length>this.retention.maxRecords){
      const index=this.records.findIndex(r=>r.status!=='active');if(index<0)break;
      this.records.splice(index,1);this.retention.droppedCount++;
    }
  }
  _save(){
    this._trim();if(!this.storage)return;
    try{this.storage.setItem(this.key,JSON.stringify({version:1,mode:'signals',droppedCount:this.retention.droppedCount,records:this.records}));this.error=this.storageError='';}
    catch(error){this._error(error);}
  }
  _valid(setup,checks,now,c){
    return setup?.id && ['spot','linear'].includes(setup.market) && !(setup.market==='spot'&&setup.direction==='short') &&
      /^[A-Z0-9]+USDT$/.test(setup.symbol||'') && side(setup.direction) && positive(now) &&
      positive(setup.barCloseTime) && setup.barCloseTime<=now && positive(setup.expiresAt) && now<setup.expiresAt &&
      checks?.ok && checks.setupId===setup.id && positive(checks.entryPrice) && positive(checks.quantity) &&
      checks.stop===setup.stop && checks.target===setup.target &&
      side(setup.direction)*(checks.entryPrice-setup.stop)>0 && side(setup.direction)*(setup.target-checks.entryPrice)>0 &&
      [c.maxQuoteAgeMs,c.maxBookAgeMs].every(positive) &&
      finite(checks.quoteTime) && checks.quoteTime<=now && now-checks.quoteTime<=c.maxQuoteAgeMs &&
      finite(checks.bookTime) && checks.bookTime<=now && now-checks.bookTime<=c.maxBookAgeMs &&
      checks.costsVerified===finite(c.feePct) &&
      (checks.costsVerified ? finite(checks.costPct)&&positive(checks.netRR)&&checks.feePct===c.feePct : checks.netRR===null&&checks.costPct===null&&checks.feePct===null) &&
      checkSignalQuote(setup,{bid:checks.bid,ask:checks.ask,timestamp:checks.quoteTime,market:setup.market},now,c).ok;
  }
  publish(setup,checks,{now=this.now(),config}={}) {
    const c=configOf(config);
    if(!this._valid(setup,checks,now,c))return fail('A current, valid signal check is required.');
    const existing=this.records.find(r=>r.id===setup.id);
    if(existing)return {...fail('Signal already issued for this setup.'),record:existing};
    if(this.records.filter(r=>r.status==='active').length>=this.retention.maxRecords)return fail('Signal retention limit reached.');
    const previous=this.records.filter(r=>r.status==='active'&&r.symbol===setup.symbol&&r.market===setup.market);
    if(previous.some(r=>r.setup.barCloseTime>=setup.barCloseTime))return fail('An equal or newer signal already exists.');
    for(const r of previous)Object.assign(r,{status:'withdrawn',endedAt:now,reason:'Replaced by a newer signal.'});
    const record={id:setup.id,profile:setup.profile,market:setup.market,symbol:setup.symbol,direction:setup.direction,
      status:'active',issuedAt:now,expiresAt:setup.expiresAt,endedAt:null,entryPrice:checks.entryPrice,
      trigger:setup.trigger,stop:setup.stop,target:setup.target,setup:{...setup},checks:{...checks},assumptions:{...c},
      lastValidatedAt:now,lastObservedAt:now,lastQuoteTime:checks.quoteTime,reason:setup.reason};
    this.records.push(record);this._save();return {ok:true,record,reason:'New signal issued.'};
  }
  refresh(id,checks,{now=this.now()}={}) {
    const record=this.records.find(r=>r.id===id);
    if(!record || record.status!=='active')return fail('Signal is no longer active.');
    if(now-record.lastObservedAt>record.assumptions.maxQuoteAgeMs){this.withdraw(id,'Quote monitoring gap; signal withdrawn.',now);return fail('Quote monitoring gap.');}
    if(!this._valid(record.setup,checks,now,record.assumptions))return fail('Fresh signal checks are required.');
    Object.assign(record,{checks:{...checks},recheckRequired:false,reason:record.setup.reason,lastValidatedAt:now,lastObservedAt:now,lastQuoteTime:Math.max(record.lastQuoteTime,checks.quoteTime)});
    this._save();return {ok:true,record,reason:'Signal revalidated.'};
  }
  withdraw(id,reason,now=this.now()) {
    const r=this.records.find(r=>r.id===id);if(!r||r.status!=='active')return false;
    Object.assign(r,{status:'withdrawn',endedAt:now,reason});this._save();return true;
  }
  recheck(id,reason) {
    const r=this.records.find(r=>r.id===id);if(!r||r.status!=='active')return;
    r.recheckRequired=true;r.reason=reason;this._save();
  }
  withdrawAll(reason,now=this.now()) {
    let changed=false;
    for(const r of this.records)if(r.status==='active'){Object.assign(r,{status:'withdrawn',endedAt:now,reason});changed=true;}
    if(changed)this._save();
  }
  update(symbol,quote,now=this.now()) {
    for(const r of this.records.filter(r=>r.status==='active'&&r.symbol===symbol&&r.market===quote?.market)){
      if(now>=r.expiresAt){this.expire(now);continue;}
      const check=checkSignalQuote(r.setup,quote,now,r.assumptions),q=normalizedQuote(quote);
      if(!check.ok || now-r.lastObservedAt>r.assumptions.maxQuoteAgeMs || q.timestamp-r.lastQuoteTime>r.assumptions.maxQuoteAgeMs){
        this.withdraw(r.id,check.ok?'Quote monitoring gap; signal withdrawn.':check.reason,now);continue;
      }
      if(q.timestamp<r.lastQuoteTime)continue;
      r.lastObservedAt=now;r.lastQuoteTime=q.timestamp;
    }
  }
  expire(now=this.now()) {
    let changed=false;
    for(const r of this.records)if(r.status==='active'){
      if(now>=r.expiresAt){Object.assign(r,{status:'expired',endedAt:now,reason:'Signal lifetime ended.'});changed=true;}
      else if(now-r.lastObservedAt>r.assumptions.maxQuoteAgeMs){Object.assign(r,{status:'withdrawn',endedAt:now,reason:'Quote monitoring gap; signal withdrawn.'});changed=true;}
    }
    if(changed)this._save();
  }
  current(record,now=this.now()) {
    return record.status==='active' && !record.recheckRequired && now<record.expiresAt &&
      [record.lastObservedAt,record.lastQuoteTime].every(t=>finite(t)&&t<=now&&now-t<=record.assumptions.maxQuoteAgeMs) &&
      finite(record.checks.bookTime)&&record.checks.bookTime<=now&&now-record.checks.bookTime<=record.assumptions.maxBookAgeMs;
  }
  exportJSON(){return JSON.stringify({version:1,mode:'signals',profile:SCALP_PROFILE,exportedAt:this.now(),retention:{...this.retention},records:this.records},null,2);}
}
