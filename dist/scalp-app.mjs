import { LiveMarket } from './bybit-live.mjs';
import { DEFAULT_SCALP_CONFIG, SCALP_PROFILE, inspectSetup, evaluateExecution, SignalJournal } from './scalp-engine.mjs';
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
  scalpExpiry: ['setupMaxAgeSec', 120], scalpChase: ['maxChaseAtr', .5],
};

export class ScalpController {
  constructor({api, storage, changed = () => {}, market = 'spot'}) {
    if(storage===undefined){try{storage=globalThis.localStorage;}catch{storage=null;}}
    this.api = api; this.storage = storage; this.changed = changed;
    this.settingsMarket=market;
    this.active = false; this.generation = 0; this.offset = 0;
    this.universe = new Map(); this.details = new Map(); this.shortlist = [];
    this.rowOrder = []; this.lastTableRender = null; this.tableConnection = '';
    this.message = 'Choose a market, check the rules, then Scan market.';
    this.feed = new LiveMarket({changed: () => this.queueLive()});
    this.journal = new SignalJournal({storage, now: () => this.now()});
    this.restore();
    for (const id of Object.keys(settings)) $(id)?.addEventListener('change', () => {
      this.save(); $('scalpSettingsNote').textContent = 'Changed rules apply when you press Scan market. Restarting withdraws existing signals.';
    });
    $('scalpExport')?.addEventListener('click', () => this.exportJournal());
    $('scalpExportJSON')?.addEventListener('click', () => this.exportJournal(true));
    $('scalpRank')?.addEventListener('click', () => {
      this.rowOrder = []; this.lastTableRender = null; this.render();
    });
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
    this.stop('Monitoring restarted; previous signals withdrawn.');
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
  stop(reason = 'Monitoring paused; signals withdrawn.') {
    this.active = false; this.generation++;
    clearTimeout(this.pollTimer); clearTimeout(this.discoveryTimer); clearTimeout(this.liveTimer); clearInterval(this.tickTimer);
    this.pollTimer = this.discoveryTimer = this.liveTimer = this.tickTimer = null;
    this.abort?.abort(); this.feed.stop();
    this.journal.withdrawAll(reason, this.now());
    this.universe.clear(); this.details.clear(); this.shortlist = [];
    this.rowOrder = []; this.lastTableRender = null;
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
    this.journal.expire(now);
    for (const record of this.journal.records.filter(r => r.status === 'active' && r.market === this.market)) {
      const quote = this.feed.metrics(record.symbol);
      if (!this.universe.has(record.symbol) || !this.qualifies(quote) || now-this.discoveryAt>120000) {
        this.journal.withdraw(record.id,'Liquid universe or live activity no longer qualifies.',now);continue;
      }
      this.journal.update(record.symbol, {bid:quote.bid, ask:quote.ask, timestamp:quote.quoteTime, market:this.market}, now);
    }
    const candidates = [...this.universe.values()].map(row => ({...row, live:this.feed.metrics(row.symbol)}));
    this.shortlist = candidates.filter(r => r.liquid && this.qualifies(r.live))
      .sort((a,b) => this.score(b) - this.score(a) || a.symbol.localeCompare(b.symbol)).slice(0, this.config.shortlistSize);
    this.render();
  }
  score(row) { return Math.abs(row.live.activity.movePct ?? 0) * Math.log10(1 + row.live.activity.notional); }
  activityGate(live) {
    if (!live.connected) return 'offline';
    if (!live.activity?.ready) return 'warmup';
    if (!Number.isFinite(live.activity.notional) || live.activity.notional < this.config.minActivityUSDT) return 'turnover';
    if (!Number.isFinite(live.activity.movePct) || Math.abs(live.activity.movePct) < this.config.minMovePct) return 'move';
    return 'ready';
  }
  qualifies(live) { return this.activityGate(live) === 'ready'; }
  async poll(generation) {
    if (!this.valid(generation)) return;
    this.onLive();
    // Existing signals keep their depth checks even if they leave the top rank.
    const list = [...this.shortlist];
    for (const record of this.journal.records.filter(r => r.status==='active' && r.market===this.market)) {
      if (!list.some(row=>row.symbol===record.symbol) && this.universe.has(record.symbol)) list.push(this.universe.get(record.symbol));
    }
    let cursor = 0;
    const worker = async () => {
      while (cursor < list.length && this.valid(generation)) {
        const row = list[cursor++];
        try { await this.evaluate(row, generation); }
        catch (error) { if (this.valid(generation)) {
          const reason='Data unavailable: '+error.message;
          this.details.set(row.symbol,{reason});
          const active=this.journal.records.find(r=>r.status==='active'&&r.market===this.market&&r.symbol===row.symbol);
          if(active)this.journal.recheck(active.id,reason);
        } }
      }
    };
    await Promise.allSettled([worker(), worker()]);
    if (!this.valid(generation)) return;
    this.render(); this.pollTimer = setTimeout(() => this.poll(generation), 5000);
  }
  async evaluate(row, generation) {
    const signal = this.abort.signal, asOf = this.now();
    const existing=this.journal.records.find(r=>r.status==='active'&&r.market===this.market&&r.symbol===row.symbol);
    let setup=existing?.setup;
    if (!setup) {
      const [oneResult, fiveResult] = await Promise.allSettled([
        this.api.candles(row.symbol, this.market, '1m', asOf, signal),
        this.api.candles(row.symbol, this.market, '5m', asOf, signal),
      ]);
      if (!this.valid(generation)) return;
      if (oneResult.status !== 'fulfilled' || fiveResult.status !== 'fulfilled') {
        const reason=[oneResult,fiveResult].find(result=>result.status==='rejected')?.reason;
        throw Error('Both completed 1m and 5m histories are required: '+(reason?.message||'request failed')+'. Retrying.');
      }
      const inspected = inspectSetup({symbol:row.symbol, market:this.market, one:oneResult.value, five:fiveResult.value, asOf, config:this.config});
      setup = inspected.setup;
      if (!setup) { this.details.set(row.symbol, {reason:inspected.reason}); return; }
      if (this.journal.records.some(r=>r.id===setup.id)) {
        this.details.set(row.symbol,{setup,reason:'Signal already issued for this candle; waiting for a new setup.'});return;
      }
    }
    const live = this.feed.metrics(row.symbol);
    if (!this.qualifies(live) || !(live.quoteAgeMs <= this.config.maxQuoteAgeMs) || !this.universe.has(row.symbol) || !existing&&!this.shortlist.some(r => r.symbol === row.symbol)) {
      this.details.set(row.symbol, {setup, reason:'Waiting for fresh quotes and qualifying live activity.'}); return;
    }
    const response = await this.api.request('orderbook', {category:this.market, symbol:row.symbol, limit:'200'}, signal);
    if (!this.valid(generation)) return;
    const current = this.feed.metrics(row.symbol);
    if (!this.qualifies(current) || !this.universe.has(row.symbol) || !existing&&!this.shortlist.some(r => r.symbol === row.symbol) || this.now() - this.discoveryAt > 120000) {
      if(existing)this.journal.withdraw(existing.id,'Live activity or universe data is no longer current.',this.now());
      this.details.set(row.symbol, {setup, reason:'Live activity or universe data is no longer current.'}); return;
    }
    const execution = evaluateExecution(setup, {book:response.result, quote:{bid:current.bid, ask:current.ask, timestamp:current.quoteTime, market:this.market}, now:this.now(), config:this.config});
    this.details.set(row.symbol, {setup, execution, reason:execution.reason});
    if (execution.ok) {
      const issued = existing ? this.journal.refresh(existing.id,execution,{now:this.now()}) : this.journal.publish(setup,execution,{now:this.now(),config:this.config});
      this.details.set(row.symbol, {setup, execution, reason:issued.ok ? execution.reason : issued.reason});
    } else if(existing)this.journal.withdraw(existing.id,execution.reason,this.now());
  }
  render() {
    if (!$('scalpStatus')) return;
    const now = this.now(), records = this.journal.records || [];
    const alerts = records.filter(r => r.status === 'active' && r.expiresAt > now);
    const current = alerts.filter(r=>this.journal.current(r,now));
    $('scalpStatus').textContent = `${this.active ? 'Monitoring' : 'Stopped'} · ${this.universe.size} liquid pairs · ${this.shortlist.length} active candidates · ${current.length} current signals · ${alerts.length-current.length} rechecking`;
    const selected = new Set(this.shortlist.map(r => r.symbol));
    const rows = [...this.universe.values()].map(row => ({...row, live:this.feed.metrics(row.symbol)}));
    const liquid = rows.filter(r => r.liquid);
    const connected = liquid.filter(r => r.live.connected);
    const ready = connected.filter(r => r.live.activity?.ready);
    const turnover = ready.filter(r => Number.isFinite(r.live.activity.notional) && r.live.activity.notional >= this.config.minActivityUSDT);
    const movement = turnover.filter(r => this.qualifies(r.live));
    const universeStale = this.active && this.discoveryAt && now - this.discoveryAt > 120000;
    $('scalpMessage').textContent = [universeStale ? 'Universe data stale: signals blocked until refresh succeeds.' : this.message,
      this.active && rows.length ? `Live feed: ${this.feed.status}. ${ready.length}/${liquid.length} liquid pairs have a complete 60s activity window. Keep this scan running; pressing Scan market again restarts warmup.` : '',
      this.active && this.config.feePct == null ? 'Fees not set: signals exclude fees; net costs and net reward/risk are unverified. Optional cost settings can include your actual fee.' : '',
      this.storageError, this.journal.error || this.journal.storageError].filter(Boolean).join(' ');
    if ($('scalpFunnel')) $('scalpFunnel').textContent = this.active && rows.length ?
      `${liquid.length} liquid → ${connected.length} connected → ${ready.length} ready (60s) → ${turnover.length} pass turnover ≥ ${number(this.config.minActivityUSDT,0)} USDT → ${movement.length} pass |move| ≥ ${number(this.config.minMovePct,3)}% → ${this.shortlist.length} shortlisted. Zero signals means no current setup has passed every signal check.` : '';
    this.renderActivityTable(rows, selected, now);
    if ($('scalpRank')) $('scalpRank').disabled = !this.active || !rows.length;
    $('scalpAlerts').innerHTML = alerts.map(r => {
      const live=this.journal.current(r,now),checks=r.checks;
      const costs=checks.costsVerified ? `Estimated net R/R ${number(checks.netRR,2)} · round-trip cost ${number(checks.costPct,3)}%` : `Fees unverified · R/R before fees ${number(checks.rewardRiskBeforeFees,2)}; net R/R unavailable`;
      return `<article class="scalp-alert${live?'':' signal-rechecking'}"><strong>${escape(r.direction.toUpperCase())} ${escape(r.symbol)} · ${live?'SIGNAL':'RECHECKING'}</strong><p>${live?'Current entry estimate':'Last entry estimate (not current)'} ${number(checks.entryPrice,8)} · Stop ${number(r.stop,8)} · Target ${number(r.target,8)}</p><p>Trigger ${number(r.trigger,8)} · Spread ${number(checks.spreadPct,3)}% · ${costs}</p><p>${escape(r.setup.reason)}</p><p>Expires in ${Math.max(0,Math.ceil((r.expiresAt-now)/1000))}s · Last depth check ${escape(new Date(r.lastValidatedAt).toLocaleTimeString())}. ${live?'':'Waiting for fresh depth checks; this signal is not currently validated.'}</p><a href="${chart(r.symbol,r.market,'1m')}" target="_blank" rel="noopener">Open chart ↗</a></article>`;
    }).join('') || '<p>No active signals. Watch the live-pair reasons for the next qualifying setup.</p>';
    $('scalpJournal').innerHTML = records.slice(-50).reverse().map(r => `<tr><td>${escape(new Date(r.issuedAt).toLocaleString())}</td><td>${escape(r.market)}</td><td>${escape(r.symbol)}</td><td>${escape(r.direction.toUpperCase())}</td><td>${escape(r.status==='active'&&!this.journal.current(r,now)?'rechecking':r.status)}</td><td>${number(r.entryPrice,8)}</td><td>${number(r.stop,8)}</td><td>${number(r.target,8)}</td><td>${escape(new Date(r.expiresAt).toLocaleTimeString())}</td><td>${r.checks.costsVerified?'Included':'Unverified'}</td><td class="reason">${escape(r.reason)}</td></tr>`).join('') || '<tr><td colspan="11">No signals issued yet.</td></tr>';
    $('scalpJournalNote').textContent = `${records.length} locally retained signals (limit ${this.journal.retention.maxRecords}); latest 50 shown. ${this.journal.retention.droppedCount} older records removed by retention. History records issued, expired and withdrawn signals; it does not track trades or P&L. Export a backup. Profile ${SCALP_PROFILE}.`;
  }
  renderActivityTable(rows, selected, now) {
    // Throttle presentation only. Live ranking, quote checks and journal updates
    // keep their original cadence. Membership/connection changes clear stale UI.
    const clock = Date.now();
    const connection = `${this.active}:${this.feed.status}:` + rows.map(r => `${r.symbol}:${r.live.connected}`).sort().join(',');
    if (this.lastTableRender != null && clock >= this.lastTableRender && clock - this.lastTableRender < 2000 && connection === this.tableConnection) return;
    this.lastTableRender = clock; this.tableConnection = connection;
    const positions = new Map(this.rowOrder.map((symbol,index) => [symbol,index]));
    rows.sort((a,b) => (positions.get(a.symbol) ?? Infinity) - (positions.get(b.symbol) ?? Infinity) ||
      Number(selected.has(b.symbol)) - Number(selected.has(a.symbol)) || this.score(b) - this.score(a) || b.volume - a.volume || a.symbol.localeCompare(b.symbol));
    this.rowOrder = rows.map(r => r.symbol);
    $('scalpCandidates').innerHTML = rows.map(row => {
      const detail = this.details.get(row.symbol), live = row.live, gate = this.activityGate(live), shortlisted = selected.has(row.symbol);
      const setup = shortlisted && detail?.setup?.expiresAt > now ? detail.setup : null;
      let state = setup?.direction?.toUpperCase() || 'WAIT', reason = detail?.reason || 'Checking completed candles…';
      if (!row.liquid) { state = 'WATCH'; reason = 'Outside the liquid universe.'; }
      else if (gate === 'offline') { state = 'OFFLINE'; reason = `Waiting for live subscriptions. ${this.feed.status}.`; }
      else if (gate === 'warmup') { state = 'WARMUP'; reason = `Collecting uninterrupted trades: ${Math.floor((live.activity.coverageMs || 0)/1000)}/60s. Activity figures are partial until ready.`; }
      else if (gate === 'turnover') { state = 'WATCH'; reason = Number.isFinite(live.activity.notional) ? `Observed turnover ${number(live.activity.notional,0)} USDT is below ${number(this.config.minActivityUSDT,0)} USDT.` : 'Observed trade turnover is unavailable.'; }
      else if (gate === 'move') { state = 'WATCH'; reason = Number.isFinite(live.activity.movePct) ? `Absolute observed move ${number(Math.abs(live.activity.movePct),3)}% is below ${number(this.config.minMovePct,3)}%.` : 'No valid observed price move in the current 60s trade window.'; }
      else if (!shortlisted) { state = 'QUEUED'; reason = `Passes activity rules; outside the top ${this.config.shortlistSize} by activity score.`; }
      const move = Number.isFinite(live.activity.movePct) ? number(live.activity.movePct,3)+'%' : '—';
      const age = Number.isFinite(live.quoteAgeMs) ? number(live.quoteAgeMs/1000,1)+'s' : '—';
      return `<tr${shortlisted ? ' class="scalp-shortlisted"' : ''}><td><a href="${chart(row.symbol,this.market,'1m')}" target="_blank" rel="noopener">${escape(row.symbol)}</a></td><td>${number(live.price,8)}</td><td>${move}</td><td>${number(live.activity.notional,0)}</td><td>${age}</td><td>${escape(state)}</td><td>${setup ? number(setup.trigger,8) : '—'}</td><td class="reason">${escape(reason)}</td></tr>`;
    }).join('') || `<tr><td colspan="8">${this.active ? 'No monitored pairs yet. Check the discovery message above.' : 'Press Scan market to discover and monitor liquid pairs.'}</td></tr>`;
  }
  exportJournal(json=false) {
    const fields = ['id','profile','market','symbol','direction','status','issuedAt','expiresAt','endedAt','entryPrice','trigger','stop','target','lastValidatedAt','costsVerified','feePct','costPct','netRR','rewardRiskBeforeFees','reason'];
    const cell = value => '"' + String(value ?? '').replace(/"/g,'""') + '"';
    const data = json ? this.journal.exportJSON() : [fields, ...this.journal.records.map(record => fields.map(key => record[key]??record.checks?.[key]))].map(row => row.map(cell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([data], {type:json?'application/json':'text/csv;charset=utf-8'}));
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = `bybit-signals-${Date.now()}.${json?'json':'csv'}`; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
