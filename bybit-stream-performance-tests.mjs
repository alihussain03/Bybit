import assert from 'node:assert/strict';
import { MarketStream } from './dist/bybit-stream.mjs';
let clock=Date.parse('2026-12-04T12:00:00Z');
const sockets=[];
class Socket {
  constructor(){this.readyState=0;this.sent=[];sockets.push(this);}
  send(raw){this.sent.push(JSON.parse(raw));}
  close(){this.readyState=3;}
  open(){this.readyState=1;this.onopen();}
}
const stream=new MarketStream({Socket,now:()=>clock});
const symbols=Array.from({length:50},(_,i)=>'COIN'+i+'USDT');
try {
  stream.start('linear',symbols,true);const socket=sockets.at(-1);socket.open();
  for(const request of socket.sent)socket.onmessage({data:JSON.stringify({...request,success:true})});
  for(let i=0;i<16;i++){clock+=20000;socket.onmessage({data:'{"op":"pong"}'});}
  // A realistic-sized five-minute buffer. Count history reads rather than
  // asserting a hardware-dependent runtime, so this catches quadratic work.
  for(const symbol of symbols)for(let batch=0;batch<3;batch++)stream.consume({topic:'publicTrade.'+symbol,data:Array.from({length:1000},(_,j)=>({s:symbol,T:clock-299900+(batch*1000+j)*100,S:j%2?'Buy':'Sell',p:'100',v:'1',i:String(batch*1000+j)}))});
  let historyReads=0;
  for(const record of stream.records.values())for(const event of record.trades){const t=event.t;Object.defineProperty(event,'t',{get:()=>{historyReads++;return t;}});}
  for(let i=0;i<500;i++)stream.consume({topic:'publicTrade.COIN0USDT',data:[{s:'COIN0USDT',T:clock,S:'Buy',p:'100',v:'1',i:'new'+i}]});
  assert.ok(historyReads<3000,`500 packets inspected ${historyReads} historical timestamps; incoming traffic must not rescan every symbol/window`);
  const metrics=stream.metrics('COIN0USDT');assert.ok(Math.abs(metrics.flow-500/3500*100)<1e-10);
  const retained=stream.metrics('COIN1USDT');assert.equal(retained.flow,0,'Updating one symbol must preserve other symbols');
  stream.consume({topic:'allLiquidation.COIN0USDT',data:[{s:'COIN0USDT',T:clock,S:'Buy',p:'100',v:'1'},{s:'COIN0USDT',T:clock,S:'Sell',p:'100',v:'1'}]});
  assert.equal(stream.metrics('COIN0USDT').longLiq,1);assert.equal(stream.metrics('COIN0USDT').shortLiq,1);
  // Delayed, still-in-window trades retain chronological expiry and totals.
  stream.consume({topic:'publicTrade.COIN0USDT',data:[{s:'COIN0USDT',T:clock-1000,S:'Sell',p:'100',v:'1',i:'delayed'}]});
  clock+=299001;socket.onmessage({data:'{"op":"pong"}'});
  // The long connection gap correctly reset coverage and all accumulated data.
  assert.equal(stream.metrics('COIN0USDT').flow,null);
  for(let i=0;i<16;i++){clock+=20000;socket.onmessage({data:'{"op":"pong"}'});}
  stream.consume({topic:'publicTrade.COIN0USDT',data:[{s:'COIN0USDT',T:clock,S:'Buy',p:'100',v:'1',i:'expiry'}]});
  assert.equal(stream.metrics('COIN0USDT').flow,100);
  for(let i=0;i<15;i++){clock+=20000;socket.onmessage({data:'{"op":"pong"}'});}
  assert.equal(stream.metrics('COIN0USDT').flow,null,'A fully expired rolling window must not retain floating-point residue');
  assert.equal(stream.records.get('COIN0USDT').ids.size,0,'Expired trade IDs are released with their events');
} finally {stream.stop();}
console.log('Passed: bounded per-packet stream work at 50 symbols/150,000 trades, running totals, retained symbols, liquidation counts and expiry cleanup.');
