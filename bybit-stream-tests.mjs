import assert from 'node:assert/strict';
import { MarketStream } from './dist/bybit-stream.mjs';

let clock=Date.parse('2026-11-24T01:00:00Z');
const sockets=[];
class Socket {
  constructor(){this.readyState=0;this.sent=[];sockets.push(this);}
  send(message){this.sent.push(JSON.parse(message));}
  open(){this.readyState=1;this.onopen();}
  close(){this.readyState=3;}
  reply(request,success=true){this.onmessage({data:JSON.stringify({op:request.op,req_id:request.req_id,success})});}
}
const stream=new MarketStream({Socket,now:()=>clock});
const ackAll=socket=>{
  // Reconciliation may enqueue another transaction while processing replies.
  while(stream.pending.size){
    const requests=socket.sent.filter(r=>stream.pending.has(r.req_id));
    assert.ok(requests.length);
    for(const request of requests)socket.reply(request);
  }
};
const advance=(ms,socket)=>{
  while(ms>0){const step=Math.min(ms,20000);clock+=step;ms-=step;socket.onmessage({data:'{"op":"pong"}'});}
};
const trade=(symbol,id)=>stream.consume({topic:'publicTrade.'+symbol,data:[{s:symbol,T:clock,S:'Buy',p:'100',v:'1',i:id}]});

try {
  stream.start('linear',['BTCUSDT','ETHUSDT'],true);
  const socket=sockets.at(-1);socket.open();ackAll(socket);advance(300001,socket);
  trade('BTCUSDT','retained');trade('ETHUSDT','removed');
  const btcRecord=stream.records.get('BTCUSDT');
  stream.start('linear',['BTCUSDT','SOLUSDT'],true);
  assert.equal(sockets.length,1,'Changing the shortlist must reuse the connection');
  assert.equal(stream.metrics('BTCUSDT').flow,100,'Retained coverage survives pending acknowledgements');
  assert.equal(stream.records.get('BTCUSDT'),btcRecord);
  assert.equal(stream.records.has('ETHUSDT'),false);
  assert.equal(stream.covered('SOLUSDT'),false);
  assert.equal(stream.covered(),false,'Aggregate status must not imply every pair is ready');
  assert.deepEqual(socket.sent.slice(-2).map(r=>[r.op,r.args]),[
    ['unsubscribe',['publicTrade.ETHUSDT','allLiquidation.ETHUSDT']],
    ['subscribe',['publicTrade.SOLUSDT','allLiquidation.SOLUSDT']]
  ]);
  const [unsub,sub]=socket.sent.slice(-2);
  socket.reply(sub);assert.equal(stream.covered('SOLUSDT'),false);
  socket.reply(unsub);
  assert.equal(stream.metrics('BTCUSDT').flow,100);
  advance(299999,socket);assert.equal(stream.covered('SOLUSDT'),false);
  advance(1,socket);assert.equal(stream.covered('SOLUSDT'),true);
  assert.equal(stream.metrics('ETHUSDT').longLiq,null);

  // Multiple selection changes before replies must converge to the latest set.
  trade('BTCUSDT','still-retained');
  stream.start('linear',['BTCUSDT','XRPUSDT'],true);
  const pendingBefore=[...stream.pending.keys()];
  stream.start('linear',['BTCUSDT','DOGEUSDT'],true);
  assert.deepEqual([...stream.pending.keys()],pendingBefore,'Serialize membership transactions');
  ackAll(socket);
  assert.deepEqual([...stream.subscribed].sort(),['BTCUSDT','DOGEUSDT']);
  assert.equal(stream.metrics('BTCUSDT').flow,100);
  assert.equal(stream.coverage.has('XRPUSDT'),false);
  assert.equal(stream.covered('DOGEUSDT'),false);
  assert.equal(new Set(socket.sent.map(r=>r.req_id)).size,socket.sent.length,'Never reuse request IDs on a connection');

  // Removed/reselected symbols cannot inherit coverage from an old subscription.
  stream.start('linear',['DOGEUSDT'],true);
  stream.start('linear',['BTCUSDT','DOGEUSDT'],true);
  ackAll(socket);
  assert.equal(stream.covered('BTCUSDT'),false);
  assert.equal(stream.records.has('BTCUSDT'),false);
  advance(300001,socket);assert.equal(stream.covered('BTCUSDT'),true);

  // Reconnection must subscribe to the latest desired set, not the initial one.
  socket.readyState=3;socket.onclose();
  stream.start('linear',['BTCUSDT','AVAXUSDT'],true);
  await new Promise(resolve=>setTimeout(resolve,3100));
  const replacement=sockets.at(-1);assert.notEqual(replacement,socket);replacement.open();
  assert.deepEqual(replacement.sent[0].args,[
    'publicTrade.BTCUSDT','allLiquidation.BTCUSDT','publicTrade.AVAXUSDT','allLiquidation.AVAXUSDT'
  ]);
  assert.equal(stream.covered('BTCUSDT'),false);
  ackAll(replacement);advance(300001,replacement);
  assert.equal(stream.covered('BTCUSDT'),true);
  stream.start('linear',['BTCUSDT','SOLUSDT'],true);
  replacement.reply(replacement.sent.at(-1),false);
  assert.equal(replacement.readyState,3,'Failed subscription changes must invalidate the connection');
  assert.equal(stream.covered('BTCUSDT'),false);

  // A selection change during connection setup must not subscribe obsolete pairs.
  stream.stop();stream.start('spot',['BTCUSDT','ETHUSDT'],true);
  const connecting=sockets.at(-1);
  stream.start('spot',['BTCUSDT','SOLUSDT'],true);connecting.open();
  assert.deepEqual(connecting.sent[0].args,['publicTrade.BTCUSDT','publicTrade.SOLUSDT']);
  ackAll(connecting);advance(300001,connecting);
  assert.equal(stream.covered('BTCUSDT'),true);
  stream.start('linear',['BTCUSDT'],false);
  assert.equal(stream.covered('BTCUSDT'),false,'Market/stream mode changes require fresh coverage');
} finally {stream.stop();}
console.log('Passed: incremental subscriptions, per-pair warmup, retained events, rapid membership changes, reconnect targets, rejected updates and connecting-state changes.');
