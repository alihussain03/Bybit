import assert from 'node:assert/strict';
import { LiveMarket, LIVE_MAX_AGE_MS } from './dist/bybit-live.mjs';

// Deterministic timers exercise real heartbeat, timeout and reconnect paths.
const originals={setTimeout,clearTimeout,setInterval,clearInterval};
let clock=Date.parse('2026-12-04T12:00:00Z'),timerId=0;
const timers=new Map(),streams=[],sockets=[];
const timer=(fn,ms,interval=0)=>{const id=++timerId;timers.set(id,{fn,at:clock+ms,interval});return id;};
globalThis.setTimeout=(fn,ms)=>timer(fn,ms);
globalThis.setInterval=(fn,ms)=>timer(fn,ms,ms);
globalThis.clearTimeout=globalThis.clearInterval=id=>timers.delete(id);
function advance(ms){
  const end=clock+ms;
  while(true){const next=[...timers].filter(([,t])=>t.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];if(!next)break;
    const [id,t]=next;clock=t.at;if(t.interval)t.at+=t.interval;else timers.delete(id);t.fn();}
  clock=end;
}
class Socket {
  constructor(url){this.url=url;this.readyState=0;this.sent=[];sockets.push(this);}
  send(raw){const data=JSON.parse(raw);this.sent.push(data);if(data.op==='ping')this.emit({op:'pong'});}
  open(){this.readyState=1;this.onopen?.();}
  close(){this.readyState=3;this.onclose?.();}
  emit(data){this.onmessage?.({data:JSON.stringify(data)});}
}
function setup(market='linear',symbols=['BTCUSDT','ETHUSDT'],ack=true){
  for(const s of streams)s.stop();
  const live=new LiveMarket({Socket,now:()=>clock});streams.push(live);
  live.setClockOffset(120000);live.start(market,symbols);const socket=sockets.at(-1);socket.open();
  if(ack)ackAll(live,socket);
  return {live,socket};
}
function ackAll(live,socket){
  while(live.pending.size){const requests=socket.sent.filter(r=>live.pending.has(r.req_id));assert.ok(requests.length);
    for(const r of requests)socket.emit({op:r.op,req_id:r.req_id,success:true});}
}
const stamp=live=>clock+live.offset;
const ticker=(live,socket,{symbol='BTCUSDT',price='100',type='snapshot',ts=stamp(live),cs=1}={})=>socket.emit({topic:'tickers.'+symbol,type,ts,cs,data:{symbol,...(price==null?{}:{lastPrice:price})}});
const book=(live,socket,{symbol='BTCUSDT',bid='99',ask='101',ts=stamp(live),u=1,seq=1,type='snapshot'}={})=>socket.emit({topic:'orderbook.1.'+symbol,type,ts,data:{s:symbol,b:[[bid,'2']],a:[[ask,'2']],u,seq}});
const trade=(live,socket,events,{symbol='BTCUSDT',ts=stamp(live)}={})=>socket.emit({topic:'publicTrade.'+symbol,type:'snapshot',ts,data:events.map(e=>({s:symbol,T:stamp(live),S:'Buy',p:'100',v:'1',...e}))});

try {
  {
    const {live,socket}=setup('linear',['BTCUSDT','ETHUSDT'],false);
    ticker(live,socket);book(live,socket);
    assert.equal(live.metrics('BTCUSDT').connected,false,'Data before subscription acknowledgement is unavailable');
    advance(5000);ackAll(live,socket);
    assert.equal(live.metrics('BTCUSDT').activity.coverageMs,0);
    ticker(live,socket,{cs:10});book(live,socket,{u:10,seq:10});
    assert.equal(live.metrics('BTCUSDT').price,100);assert.equal(live.metrics('BTCUSDT').bid,99);
    assert.equal(live.metrics('BTCUSDT').quoteAgeMs,0,'Age must use synchronized exchange time');
    advance(1);ticker(live,socket,{type:'delta',price:null,cs:11});
    assert.equal(live.metrics('BTCUSDT').price,100,'An omitted delta field retains the acknowledged snapshot value');
    assert.equal(live.metrics('BTCUSDT').priceTime,stamp(live));
    ticker(live,socket,{price:'999',ts:stamp(live)-1,cs:12});
    assert.equal(live.metrics('BTCUSDT').price,100,'An older exchange timestamp cannot replace a current value');
    ticker(live,socket,{symbol:'ETHUSDT',type:'delta',price:'200'});
    assert.equal(live.metrics('ETHUSDT').price,null,'Delta without its initial snapshot is incomplete');
    advance(3000);book(live,socket,{u:10,seq:10});
    assert.equal(live.metrics('BTCUSDT').quoteTime,stamp(live),'Unchanged level 1 heartbeat may repeat its update ID');
    book(live,socket,{bid:'1',ask:'2',u:9,seq:9});assert.equal(live.metrics('BTCUSDT').bid,99);
    book(live,socket,{bid:'100',ask:'102',u:1,seq:1});assert.equal(live.metrics('BTCUSDT').bid,100,'Service restart u=1 replaces the book');
    book(live,socket,{bid:'104',ask:'102'});assert.equal(live.metrics('BTCUSDT').bid,null,'Crossed quotes are invalid');
    book(live,socket);advance(LIVE_MAX_AGE_MS+1);
    assert.equal(live.metrics('BTCUSDT').bid,null);assert.equal(live.metrics('BTCUSDT').price,null);
    assert.equal(live.metrics('BTCUSDT').quoteAgeMs,LIVE_MAX_AGE_MS+1);
    book(live,socket,{ts:stamp(live)-11000});assert.equal(live.metrics('BTCUSDT').bid,null,'Receiving a delayed packet does not make it fresh');
    book(live,socket,{ts:stamp(live)+3000});assert.equal(live.metrics('BTCUSDT').bid,null,'Future-dated quotes are rejected');
    book(live,socket);book(live,socket,{type:'delta'});
    assert.equal(live.metrics('BTCUSDT').bid,null,'Level 1 must not treat an unexpected delta as a full book');
  }
  {
    const {live,socket}=setup();advance(59000);
    trade(live,socket,[{i:'a',p:'100',v:'2'},{i:'b',p:'102',v:'1'}]);
    let a=live.metrics('BTCUSDT').activity;
    assert.equal(a.ready,false);assert.equal(a.tradeCount,2);assert.equal(a.notional,302);assert.ok(Math.abs(a.movePct-2)<1e-10);
    trade(live,socket,[{i:'b',p:'102',v:'1'}]);assert.equal(live.metrics('BTCUSDT').activity.tradeCount,2,'Duplicate trade IDs must not inflate activity');
    advance(1000);assert.equal(live.metrics('BTCUSDT').activity.ready,true);
    advance(58000);assert.equal(live.metrics('BTCUSDT').activity.tradeCount,2);
    advance(1000);a=live.metrics('BTCUSDT').activity;
    assert.equal(a.tradeCount,0);assert.equal(a.notional,0);assert.equal(a.movePct,null);assert.equal(a.ready,true,'A covered, quiet window is genuine zero activity');
    trade(live,socket,[{i:'late',T:stamp(live)-11000}],{ts:stamp(live)-11000});
    assert.equal(live.metrics('BTCUSDT').activity.ready,false,'Delayed exchange activity resets coverage even with healthy pongs');
    advance(60000);assert.equal(live.metrics('BTCUSDT').activity.ready,true);
    trade(live,socket,[{i:'current'}]);advance(1);
    trade(live,socket,[{i:'out-of-order',T:stamp(live)-2}]);
    assert.equal(live.metrics('BTCUSDT').activity.tradeCount,0);assert.equal(live.metrics('BTCUSDT').activity.ready,false);
    trade(live,socket,[{i:'bad',v:'NaN'}]);assert.equal(live.metrics('BTCUSDT').activity.tradeCount,0);
    socket.emit({topic:'publicTrade.BTCUSDT',ts:stamp(live),data:[null]});
    assert.equal(live.metrics('BTCUSDT').activity.ready,false,'Malformed entries do not throw or fabricate coverage');
  }
  {
    const {live,socket}=setup();advance(60000);trade(live,socket,[{i:'retained'}]);
    const count=sockets.length;
    live.start('linear',['BTCUSDT','SOLUSDT']);
    assert.equal(sockets.length,count);assert.equal(live.metrics('BTCUSDT').activity.ready,true);
    assert.equal(live.metrics('BTCUSDT').activity.tradeCount,1);assert.equal(live.metrics('SOLUSDT').connected,false);
    live.start('linear',['BTCUSDT','DOGEUSDT']);ackAll(live,socket);
    assert.deepEqual([...live.subscribed].sort(),['BTCUSDT','DOGEUSDT']);
    assert.equal(live.metrics('BTCUSDT').activity.ready,true);assert.equal(live.metrics('DOGEUSDT').activity.ready,false);
    live.start('linear',['DOGEUSDT']);live.start('linear',['BTCUSDT','DOGEUSDT']);ackAll(live,socket);
    assert.equal(live.metrics('BTCUSDT').activity.ready,false,'Removed/reselected pairs require a fresh observed window');
    socket.close();assert.equal(live.metrics('BTCUSDT').connected,false);assert.equal(live.metrics('BTCUSDT').activity.notional,null);
    live.start('linear',['BTCUSDT','AVAXUSDT']);advance(3000);
    const replacement=sockets.at(-1);replacement.open();ackAll(live,replacement);
    assert.deepEqual([...live.subscribed].sort(),['AVAXUSDT','BTCUSDT']);assert.equal(live.metrics('BTCUSDT').activity.ready,false);
    live.start('linear',['BTCUSDT','ETHUSDT']);advance(15000);
    assert.equal(live.socket,null,'Unanswered subscription updates must reconnect instead of hanging forever');
  }
  {
    const {live,socket}=setup('spot');ticker(live,socket);book(live,socket);
    assert.equal(live.metrics('BTCUSDT').bid,99);assert.equal(live.metrics('BTCUSDT').price,100);
    ticker(live,socket,{type:'delta'});assert.equal(live.metrics('BTCUSDT').price,null,'Spot ticker data is snapshot only');
    const oldMessage=socket.onmessage;clock+=45001;socket.emit({op:'pong'});
    assert.equal(live.socket,null);assert.equal(live.metrics('BTCUSDT').bid,null,'A long processing/network gap invalidates prior quotes');
    advance(3000);const replacement=sockets.at(-1);replacement.open();ackAll(live,replacement);
    oldMessage({data:JSON.stringify({topic:'tickers.BTCUSDT',type:'snapshot',ts:stamp(live),data:{symbol:'BTCUSDT',lastPrice:'999'}})});
    assert.equal(live.metrics('BTCUSDT').price,null,'Messages from obsolete sockets cannot mutate the replacement');
    live.setClockOffset(live.offset+6000);assert.equal(live.metrics('BTCUSDT').connected,false,'Material time corrections require fresh coverage');
    live.start('linear',Array.from({length:60},(_,i)=>'COIN'+i+'USDT'));
    assert.equal(live.symbols.size,50,'Bound public live monitoring to 50 symbols');
  }
} finally {
  for(const live of streams)live.stop();Object.assign(globalThis,originals);
}
console.log('Passed: live quote snapshots/deltas, exchange freshness/clock offset, invalid and out-of-order data, rolling observed activity/deduplication, quiet zero windows, membership retention, reconnects, acknowledgements and monitoring limit.');
