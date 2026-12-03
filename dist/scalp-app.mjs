import { LiveMarket } from './bybit-live.mjs';
import { DEFAULT_SCALP_CONFIG, SCALP_PROFILE, proposeSetup, evaluateExecution, PaperJournal } from './scalp-engine.mjs';
import { num, chart } from './bybit-metrics.mjs';

const $ = id => document.getElementById(id);
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const number = (value, digits = 4) => Number.isFinite(value) ? value.toLocaleString('en-US', {maximumFractionDigits: digits}) : '—';
const settings = {
  scalpVolume: ['minVolume', 10000000], scalpActivity: ['minActivityUSDT', 25000],
  scalpMove: ['minMovePct', .05], scalpShortlist: ['shortlistSize', 10],
  scalpRvol: ['minRvol', 1.5], scalpOrder: ['orderSizeUSDT', 100], scalpFee: ['feePct', null],
  scalpSpread: ['maxSpreadPct', .1], scalpSlippage: ['maxSlippagePct', .1],
  scalpCost: ['maxCostPct', .35], scalpRR: ['minNetRR', 1.2],
  scalpExpiry: ['setupMaxAgeSec', 120], scalpHold: ['maxHoldSec', 300], scalpChase: ['maxChaseAtr', .5],
};

export class ScalpController {
  constructor({api, storage, changed = () => {}, market = 'spot'}) {
    if(storage===undefined){try{storage=globalThis.localStorage;}catch{storage=null;}}
    this.api = api; this.storage = storage; this.changed = changed;
    this.settingsMarket=market;
    this.active = false; this.generation = 0; this.offset = 0;
    this.universe = new Map(); this.details = new Map(); this.shortlist = [];
    this.message = 'Choose a market, check the rules, then Scan market.';
    this.feed = new LiveMarket({changed: () => this.queueLive()});
    this.journal = new PaperJournal({storage, key: 'bybit-scalp-journal-v1', now: () => this.now()});
    this.restore();
    for (const id of Object.keys(settings)) $(id)?.addEventListener('change', () => {
      this.save(); $('scalpSettingsNote').textContent = 'Changed rules apply when you press Scan market. Existing paper positions retain their entry assumptions.';
    });
    $('scalpExport')?.addEventListener('click', () => this.exportJournal());
    $('scalpExportJSON')?.addEventListener('click', () => this.exportJournal(true));
    this.render();
  }
  now() { return Date.now() + this.offset; }
  setMarket(market) {
    if(this.settingsMarket===market)return;
    this.save();this.settingsMarket=market;this.restore();
  }
  restore() {
    let saved = {};
    try { saved = JSON.parse(this.storage.getItem('bybit-scalp-settings-v1:'+this.settingsMarket) || '{}'); }
    catch { this.storageError = 'Saved scalping settings could not be read.'; }
    for (const [id, [key, fallback]] of Object.entries(settings)) if ($(id)) $(id).value = saved?.[key] ?? fallback ?? '';
  }
  readConfig() {
    const config = {...DEFAULT_SCALP_CONFIG};
    for (const [id, [key]] of Object.entries(settings)) {
      if ($(id) && !$(id).reportValidity()) throw Error('Correct the highlighted scalping setting.');
      config[key] = num($(id)?.value);
    }
    return config;
  }
  save() {
    try { this.storage.setItem('bybit-scalp-settings-v1:'+this.settingsMarket, JSON.stringify(Object.fromEntries(Object.entries(settings).map(([id, [key]]) => [key, num($(id)?.value)])))); }
    catch { this.storageError = 'Settings could not be saved in this browser.'; }
  }
  async start(market, {top = 50} = {}) {
    this.setMarket(market);
    const config = this.readConfig();
    this.stop('Monitoring restarted; paper outcome is incomplete.');
    this.market = market; this.config = config; this.top = Math.min(50, Math.max(1, top));
    this.active = true; const generation = ++this.generation;
    this.abort = new AbortController(); this.save();
    this.message = 'Discovering liquid markets…'; this.render();
    $('scalpSettingsNote').textContent = 'Rules active. Fees are per side in percent. These are screening heuristics, not a validated trading strategy.';
    try {
      await this.discover(generation);
      if (!this.valid(generation)) return;
      this.tickTimer = setInterval(() => this.onLive(), 1000);
      this.poll(generation);
      this.scheduleDiscovery(generation);
    } catch (error) {
      if (!this.valid(generation)) return;
      this.stop('Discovery failed.'); this.message = error.message; this.render(); throw error;
    }
  }
  valid(generation) { return this.active && generation === this.generation && !this.abort?.signal.aborted; }
  stop(reason = 'Monitoring paused; paper outcome is incomplete.') {
    this.active = false; this.generation++;
    clearTimeout(this.pollTimer); clearTimeout(this.discoveryTimer); clearTimeout(this.liveTimer); clearInterval(this.tickTimer);
    this.pollTimer = this.discoveryTimer = this.liveTimer = this.tickTimer = null;
    this.abort?.abort(); this.feed.stop();
    this.journal.interrupt(reason, this.now());
    this.universe.clear(); this.details.clear(); this.shortlist = [];
    this.message = reason; this.render(); this.changed();
  }
  async discover(generation) {
    const signal = this.abort.signal;
    const sent = Date.now(); const clock = await this.api.request('time', {}, signal);
    const received = Date.now();
    const exchange = num(clock.result?.timeNano) != null ? Number(clock.result.timeNano) / 1000000 : num(clock.result?.timeSecond) * 1000;
    if (!(exchange > 0)) throw Error('Invalid exchange clock.');
    const offset = exchange - (sent + received) / 2;
    const instruments = await this.api.instruments(this.market, signal);
    const tickers = await this.api.request('tickers', {category: this.market}, signal);
    if (tickers.result?.category !== this.market || !Array.isArray(tickers.result.list)) throw Error('Invalid ticker catalogue.');
    if (!this.valid(generation)) return;
    this.offset = offset; this.feed.setClockOffset(offset);
    const allowed = new Map(instruments.map(p => [p.symbol, p]));
    const liquid = tickers.result.list.filter(t => allowed.has(t.symbol) && num(t.turnover24h) >= this.config.minVolume)
      .sort((a, b) => Number(b.turnover24h) - Number(a.turnover24h) || a.symbol.localeCompare(b.symbol)).slice(0, this.top);
    const universe = new Map(liquid.map(t => [t.symbol, {symbol:t.symbol, volume:Number(t.turnover24h), liquid:true}]));
    // An open paper position retains its quote feed even if turnover rank changes.
    for (const record of this.journal.records.filter(r => r.market === this.market && r.status === 'open')) {
      if (universe.has(record.symbol)) continue;
      if (universe.size >= 50) {
        const replace = [...universe.keys()].reverse().find(s => !this.journal.records.some(r => r.status === 'open' && r.market === this.market && r.symbol === s));
        if (replace) universe.delete(replace);
      }
      if (universe.size < 50) universe.set(record.symbol, {symbol:record.symbol, volume:0, liquid:false});
    }
    this.universe = universe;
    this.api.retainUniverse(this.market, [...universe.keys()], ['1m', '5m']);
    this.feed.start(this.market, [...universe.keys()]);
    for (const key of this.details.keys()) if (!universe.has(key)) this.details.delete(key);
    this.message = universe.size ? 'Ranking a rolling 60-second activity window. New pairs warm up before they qualify; only shortlisted pairs load setup history.' : 'No markets meet the minimum 24h turnover. Lower that rule and scan again.';
    this.discoveryAt = this.now(); this.render();
  }
  scheduleDiscovery(generation) {
    this.discoveryTimer = setTimeout(async () => {
      if (!this.valid(generation)) return;
      try { await this.discover(generation); }
      catch (error) { if (this.valid(generation)) { this.message = 'Universe refresh failed: ' + error.message; this.render(); } }
      if (this.valid(generation)) this.scheduleDiscovery(generation);
    }, 60000);
  }
  queueLive() {
    if (!this.active || this.liveTimer != null) return;
    this.liveTimer = setTimeout(() => { this.liveTimer = null; this.onLive(); }, 250);
  }
  onLive() {
    if (!this.active) return;
    const now = this.now();
    for (const record of this.journal.records.filter(r => r.status === 'open' && r.market === this.market)) {
      const quote = this.feed.metrics(record.symbol);
      this.journal.update(record.symbol, {bid:quote.bid, ask:quote.ask, timestamp:quote.quoteTime, market:this.market}, now);
    }
    this.journal.expire(now);
    const candidates = [...this.universe.values()].map(row => ({...row, live:this.feed.metrics(row.symbol)}));
    this.shortlist = candidates.filter(r => r.liquid && r.live.connected && r.live.activity?.ready &&
      r.live.activity.notional >= this.config.minActivityUSDT && Math.abs(r.live.activity.movePct ?? 0) >= this.config.minMovePct)
      .sort((a,b) => this.score(b) - this.score(a) || a.symbol.localeCompare(b.symbol)).slice(0, this.config.shortlistSize);
    this.render();
  }
  score(row) { return Math.abs(row.live.activity.movePct ?? 0) * Math.log10(1 + row.live.activity.notional); }
  qualifies(live) {
    return live.connected && live.activity?.ready && live.activity.notional >= this.config.minActivityUSDT &&
      Math.abs(live.activity.movePct ?? 0) >= this.config.minMovePct;
  }
  async poll(generation) {
    if (!this.valid(generation)) return;
    this.onLive();
    const list = [...this.shortlist]; let cursor = 0;
    const worker = async () => {
      while (cursor < list.length && this.valid(generation)) {
        const row = list[cursor++];
        try { await this.evaluate(row, generation); }
        catch (error) { if (this.valid(generation)) this.details.set(row.symbol, {reason:'Data unavailable: ' + error.message}); }
      }
    };
    await Promise.allSettled([worker(), worker()]);
    if (!this.valid(generation)) return;
    this.render(); this.pollTimer = setTimeout(() => this.poll(generation), 5000);
  }
  async evaluate(row, generation) {
    const signal = this.abort.signal, asOf = this.now();
    const [oneResult, fiveResult] = await Promise.allSettled([
      this.api.candles(row.symbol, this.market, '1m', asOf, signal),
      this.api.candles(row.symbol, this.market, '5m', asOf, signal),
    ]);
    if (!this.valid(generation)) return;
    if (oneResult.status !== 'fulfilled' || fiveResult.status !== 'fulfilled') {
      const reason=[oneResult,fiveResult].find(result=>result.status==='rejected')?.reason;
      throw Error('Both completed 1m and 5m histories are required: '+(reason?.message||'request failed')+'. Retrying.');
    }
    const setup = proposeSetup({symbol:row.symbol, market:this.market, one:oneResult.value, five:fiveResult.value, asOf, config:this.config});
    if (!setup) { this.details.set(row.symbol, {reason:'Waiting for a completed 1m breakout, 5m trend and RVOL confirmation.'}); return; }
    const tracked = this.journal.track(setup, {now:this.now(), config:this.config});
    const existing = this.journal.records.find(r => r.id === setup.id);
    if (existing && existing.status !== 'pending') {
      this.details.set(row.symbol, {setup, reason:existing.status === 'open' ? 'Paper position open; no repeat entry.' : 'Setup already recorded: ' + existing.status}); return;
    }
    if (!tracked.ok && existing?.status !== 'pending') { this.details.set(row.symbol, {setup, reason:tracked.reason}); return; }
    if (this.config.feePct == null) { this.details.set(row.symbol, {setup, reason:'Set your per-side taker fee to enable cost checks and alerts.'}); return; }
    const live = this.feed.metrics(row.symbol);
    if (!this.qualifies(live) || !(live.quoteAgeMs <= this.config.maxQuoteAgeMs) || !this.shortlist.some(r => r.symbol === row.symbol)) {
      this.details.set(row.symbol, {setup, reason:'Waiting for fresh quotes and qualifying live activity.'}); return;
    }
    const response = await this.api.request('orderbook', {category:this.market, symbol:row.symbol, limit:'200'}, signal);
    if (!this.valid(generation)) return;
    const current = this.feed.metrics(row.symbol);
    if (!this.qualifies(current) || !this.shortlist.some(r => r.symbol === row.symbol) || this.now() - this.discoveryAt > 120000) {
      this.details.set(row.symbol, {setup, reason:'Live activity or universe data is no longer current.'}); return;
    }
    const execution = evaluateExecution(setup, {book:response.result, quote:{bid:current.bid, ask:current.ask, timestamp:current.quoteTime, market:this.market}, now:this.now(), config:this.config});
    this.details.set(row.symbol, {setup, execution, reason:execution.reason});
    if (execution.ok) {
      const opened = this.journal.open(setup, execution, {now:this.now(), config:this.config});
      this.details.set(row.symbol, {setup, execution, reason:opened.ok ? 'New paper alert — all entry checks passed.' : opened.reason});
    }
  }
  render() {
    if (!$('scalpStatus')) return;
    const now = this.now(), records = this.journal.records || [];
    const open = records.filter(r => r.status === 'open');
    const alerts = open.filter(r => r.expiresAt > now);
    $('scalpStatus').textContent = `${this.active ? 'Monitoring' : 'Stopped'} · ${this.universe.size} liquid/retained pairs · ${this.shortlist.length} active candidates · ${alerts.length} unexpired alerts · ${open.length} paper positions`;
    const ready = this.active ? [...this.universe.keys()].filter(s => this.feed.metrics(s).activity?.ready).length : 0;
    const universeStale = this.active && this.discoveryAt && now - this.discoveryAt > 120000;
    $('scalpMessage').textContent = [universeStale ? 'Universe data stale: new entries blocked until refresh succeeds.' : this.message,
      this.active ? `${ready}/${this.universe.size} pairs have a complete 60s activity window. Price and best quotes update independently of candle scans.` : '',
      this.active && this.config.feePct == null ? 'Fee rate is blank: discovery runs, but alerts are blocked until you enter your fee and scan again.' : '',
      this.storageError, this.journal.error || this.journal.storageError].filter(Boolean).join(' ');
    $('scalpCandidates').innerHTML = this.shortlist.map(row => {
      const detail = this.details.get(row.symbol), live = row.live, setup = detail?.setup;
      return `<tr><td><a href="${chart(row.symbol,this.market,'1m')}" target="_blank" rel="noopener">${escape(row.symbol)}</a></td><td>${number(live.price,8)}</td><td>${number(live.activity.movePct,3)}%</td><td>${number(live.activity.notional,0)}</td><td>${number(live.quoteAgeMs / 1000,1)}s</td><td>${escape(setup?.direction?.toUpperCase() || 'WAIT')}</td><td>${setup ? number(setup.trigger,8) : '—'}</td><td class="reason">${escape(detail?.reason || 'Checking completed candles…')}</td></tr>`;
    }).join('') || '<tr><td colspan="8">No active candidates yet. A complete 60-second activity window and the configured movement/turnover thresholds are required.</td></tr>';
    $('scalpAlerts').innerHTML = alerts.map(r => `<article class="scalp-alert"><strong>${escape(r.direction.toUpperCase())} ${escape(r.symbol)} · PAPER</strong><p>Entry ${number(r.entryPrice,8)} · Stop ${number(r.stop,8)} · Target ${number(r.target,8)}</p><p>Alert expires in ${Math.max(0,Math.ceil((r.expiresAt-now)/1000))}s. The paper position remains monitored until an exit, timeout or data gap.</p></article>`).join('') || '<p>No unexpired entry alerts. Entries require fresh quotes, sufficient depth, configured fees and all setup/cost checks.</p>';
    $('scalpJournal').innerHTML = records.slice(-50).reverse().map(r => `<tr><td>${escape(new Date(r.createdAt).toLocaleString())}</td><td>${escape(r.market)}</td><td>${escape(r.symbol)}</td><td>${escape(r.direction)}</td><td>${escape(r.status)}</td><td>${number(r.entryPrice,8)}</td><td>${number(r.exitPrice,8)}</td><td>${number(r.netPnlUSDT,4)}</td><td class="reason">${escape(r.reason)}</td></tr>`).join('') || '<tr><td colspan="9">No setups recorded yet.</td></tr>';
    const completed = records.filter(r => ['target','stop','timeout'].includes(r.status) && Number.isFinite(r.netPnlUSDT));
    $('scalpJournalNote').textContent = `${records.length} locally retained records (limit ${this.journal.retention.maxRecords}); latest 50 shown. ${this.journal.retention.droppedCount} older terminal records removed by retention. ${completed.length} completed paper outcomes. Estimated net P&L ${number(completed.reduce((s,r)=>s+r.netPnlUSDT,0),4)} USDT. Interrupted and missed setups have no invented P&L. History stays in this browser; export a backup. Profile ${SCALP_PROFILE}.`;
  }
  exportJournal(json=false) {
    const fields = ['id','profile','market','symbol','direction','status','createdAt','expiresAt','enteredAt','closedAt','entryPrice','exitPrice','quantity','stop','target','feePct','costPct','netRR','entrySlippagePct','exitSlippagePct','netPnlUSDT','exitModel','reason'];
    const cell = value => '"' + String(value ?? '').replace(/"/g,'""') + '"';
    const data = json ? this.journal.exportJSON() : [fields, ...this.journal.records.map(record => fields.map(key => record[key]??record.execution?.[key]))].map(row => row.map(cell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([data], {type:json?'application/json':'text/csv;charset=utf-8'}));
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = `bybit-paper-outcomes-${Date.now()}.${json?'json':'csv'}`; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
