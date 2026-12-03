import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as engine from './dist/scalp-engine.mjs';
import { num, chart } from './dist/bybit-metrics.mjs';

const source=await readFile('dist/scalp-app.mjs','utf8');
const origin=Date.parse('2026-12-03T12:00:30Z');
const settle=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
function history(timeframe,asOf){
  const step=timeframe==='1m'?60000:300000,end=Math.floor(asOf/step)*step;
  const bars=Array.from({length:120},(_,i)=>{
    const close=timeframe==='1m'?100:99+i*.01;
    return {openTime:end-(120-i)*step,closeTime:end-(119-i)*step-1,close,high:close+.05,low:close-.05,volume:10};
  });
  if(timeframe==='1m')Object.assign(bars.at(-1),{close:100.1,high:100.11,low:100,volume:30});
  return bars;
}
function harness({storageData=new Map(),count=60}={}){
  let clock=origin,id=0,feed;
  const elements=new Map(),timers=new Map(),calls=[],retained=[];
  const element=key=>{
    if(!elements.has(key))elements.set(key,{value:'',textContent:'',innerHTML:'',listeners:{},reportValidity:()=>true,addEventListener(name,callback){this.listeners[name]=callback;}});
    return elements.get(key);
  };
  const storage={getItem:key=>storageData.get(key)??null,setItem:(key,value)=>storageData.set(key,value)};
  const catalogue=Array.from({length:count},(_,i)=>({symbol:`PAIR${i}USDT`,turnover24h:String(100000000-i*100000)}));
  catalogue.push({symbol:'ILLIQUIDUSDT',turnover24h:'1'});
  class Clock extends Date {constructor(...args){super(...(args.length?args:[clock]));}static now(){return clock;}}
  class Live {
    constructor({changed}){this.changed=changed;this.states=new Map();this.startedAt=clock;feed=this;}
    setClockOffset(offset){this.offset=offset;}
    start(market,symbols){if(!this.connected)this.startedAt=clock;this.connected=true;this.market=market;this.symbols=symbols;}
    stop(){this.connected=false;}
    metrics(symbol){
      const extra=this.states.get(symbol)||{};
      return {connected:this.connected,price:100.055,bid:100.05,ask:100.06,quoteTime:clock,quoteAgeMs:0,...extra,
        activity:{ready:this.connected&&clock-this.startedAt>=60000,notional:50000,movePct:.1,...extra.activity}};
    }
  }
  const api={
    async request(path,params={},signal){
      calls.push({path,params,signal});
      if(path==='time')return {result:{timeNano:String(clock*1000000)}};
      if(path==='tickers')return {result:{category:params.category,list:catalogue}};
      if(path==='orderbook')return {result:{ts:clock,b:[[100.05,100]],a:[[100.06,100]]}};
      throw Error('Unexpected request '+path);
    },
    async instruments(market,signal){calls.push({path:'instruments',market,signal});return catalogue.map(row=>({symbol:row.symbol}));},
    async candles(symbol,market,timeframe,asOf,signal){calls.push({path:'candles',symbol,market,timeframe,asOf,signal});return history(timeframe,asOf);},
    retainUniverse(...args){retained.push(args);},
  };
  const context=vm.createContext({...engine,num,chart,LiveMarket:Live,Date:Clock,AbortController,
    document:{getElementById:element},localStorage:storage,
    setTimeout(callback,delay){const timer=++id;timers.set(timer,{callback,delay,repeat:false});return timer;},
    setInterval(callback,delay){const timer=++id;timers.set(timer,{callback,delay,repeat:true});return timer;},
    clearTimeout(timer){timers.delete(timer);},clearInterval(timer){timers.delete(timer);},
  });
  vm.runInContext(source.replace(/^import .*;\r?\n/gm,'').replace('export class ScalpController','class ScalpController')+'\nglobalThis.Controller=ScalpController;',context);
  const controller=new context.Controller({api,storage});
  return {controller,api,element,calls,retained,storageData,timers,feed,
    now:()=>clock,advance:ms=>{clock+=ms;},
    async start({fee='0',top=50,market='linear'}={}){controller.setMarket(market);element('scalpFee').value=fee;await controller.start(market,{top});await settle();},
    async ready(){clock+=60000;controller.onLive();await controller.poll(controller.generation);},
  };
}

// Startup is ticker-only. Neither history nor books load before a full activity
// window, and only the capped, liquid universe can enter the live shortlist.
{
  const h=harness();await h.start({top:5000});
  assert.equal(h.controller.universe.size,50);assert.equal(h.feed.symbols.length,50);
  assert.equal(h.controller.universe.has('ILLIQUIDUSDT'),false);
  assert.equal(h.calls.some(c=>['candles','orderbook'].includes(c.path)),false);
  h.advance(59999);await h.controller.poll(h.controller.generation);
  assert.equal(h.calls.some(c=>c.path==='candles'),false);
  h.advance(1);h.controller.onLive();await h.controller.poll(h.controller.generation);
  const requested=h.calls.filter(c=>c.path==='candles');
  assert.equal(requested.length,20,'Only ten shortlisted pairs need both histories');
  assert.equal(new Set(requested.map(c=>c.symbol)).size,10);
  assert.ok(requested.every(c=>h.controller.shortlist.some(r=>r.symbol===c.symbol)));
  assert.equal(h.retained[0][1].length,50,'Shortlist rotations must retain the full live universe cache');
  assert.equal(h.controller.journal.records.filter(r=>r.status==='open').length,10);
  h.controller.stop();
}
{
  const h=harness({count:1});await h.start({fee:''});await h.ready();
  assert.equal(h.calls.filter(c=>c.path==='candles').length,2);
  assert.equal(h.calls.some(c=>c.path==='orderbook'),false,'Missing fees must block book requests and entries');
  assert.equal(h.controller.journal.records[0].status,'pending');
  assert.match(h.element('scalpMessage').textContent,/Fee rate is blank/);
  h.controller.stop();
}
// A stale quote or a failed order book must remain retryable within the same
// setup window. Deduplication must only prevent an already opened/completed entry.
{
  const h=harness({count:1});await h.start();
  h.feed.states.set('PAIR0USDT',{quoteTime:origin-10000,quoteAgeMs:10000});await h.ready();
  assert.equal(h.calls.some(c=>c.path==='orderbook'),false);
  assert.equal(h.controller.journal.records[0].status,'pending');
  h.feed.states.clear();await h.controller.poll(h.controller.generation);
  assert.equal(h.controller.journal.records[0].status,'open','Fresh quotes must allow a previously pending setup to retry');
  const books=h.calls.filter(c=>c.path==='orderbook').length;
  await h.controller.poll(h.controller.generation);
  assert.equal(h.calls.filter(c=>c.path==='orderbook').length,books,'An open setup must not re-enter');
  h.controller.stop();
}
{
  const h=harness({count:1});await h.start();const request=h.api.request;let failures=1;
  h.api.request=async(...args)=>{if(args[0]==='orderbook'&&failures-->0)throw Error('Temporary book failure');return request(...args);};
  await h.ready();assert.equal(h.controller.journal.records[0].status,'pending');
  await h.controller.poll(h.controller.generation);
  assert.equal(h.controller.journal.records[0].status,'open','A temporary book failure must retry the same setup');
  h.controller.stop();
}
// Activity and quote quality may change after the history check but before the
// book resolves. A queued render has not yet refreshed the shortlist in this race.
for(const change of ['activity','quote']){
  const h=harness({count:1});await h.start();const book=deferred(),request=h.api.request;
  h.api.request=async(...args)=>args[0]==='orderbook'?book.promise:request(...args);
  h.advance(60000);h.controller.onLive();const pending=h.controller.poll(h.controller.generation);await settle();
  assert.equal(h.controller.journal.records[0].status,'pending');
  h.feed.states.set('PAIR0USDT',change==='activity'?{activity:{ready:false,notional:0,movePct:0}}:{quoteTime:h.now()-6000,quoteAgeMs:6000});
  book.resolve({result:{ts:h.now(),b:[[100.05,100]],a:[[100.06,100]]}});await pending;
  assert.equal(h.controller.journal.records[0].status,'pending',`Changed ${change} must block entry after awaiting the book`);
  assert.equal(h.controller.journal.records.filter(r=>r.status==='open').length,0);
  h.controller.stop();
}
for(const action of ['pause','market']){
  const h=harness({count:1});await h.start();const gate=deferred(),candles=h.api.candles;
  h.api.candles=async(...args)=>{await gate.promise;return candles(...args);};
  h.advance(60000);h.controller.onLive();const generation=h.controller.generation;
  const pending=h.controller.poll(generation);await settle();const oldSignal=h.controller.abort.signal;
  if(action==='pause')h.controller.stop();else await h.controller.start('spot',{top:1});
  assert.equal(oldSignal.aborted,true);gate.resolve();await pending;
  assert.equal(h.controller.journal.records.length,0,'A stopped generation must not publish setup or entry results');
  assert.equal(h.controller.details.size,0);
  assert.equal(h.calls.some(c=>c.path==='orderbook'),false);
  h.controller.stop();
}
// Actual engine outcomes are persisted and reflected in the controller's UI.
{
  const h=harness({count:1});await h.start();await h.ready();
  const record=h.controller.journal.records[0];assert.equal(record.status,'open');
  h.advance(1000);h.feed.states.set(record.symbol,{bid:record.target+.01,ask:record.target+.02});h.controller.onLive();
  assert.equal(record.status,'target');assert.ok(Number.isFinite(record.netPnlUSDT));
  assert.match(h.element('scalpJournalNote').textContent,/1 completed paper outcomes/);
  assert.match(h.element('scalpJournal').innerHTML,/target/);
  assert.equal(JSON.parse(h.storageData.get('bybit-scalp-journal-v1')).records[0].status,'target');
  const restored=harness({storageData:h.storageData,count:1});
  assert.equal(restored.controller.journal.records[0].status,'target');
  assert.equal(restored.controller.journal.records[0].netPnlUSDT,record.netPnlUSDT);
  h.controller.stop();restored.controller.stop();
}
console.log('Passed: live discovery limits and warmup, shortlist-only history, explicit fees, pending retries, post-await freshness/activity, cancelled generations, deduplication and persisted paper outcomes.');
