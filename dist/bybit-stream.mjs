import { flow, num } from './bybit-metrics.mjs';
export class MarketStream {
  constructor({Socket=WebSocket,now=()=>Date.now(),changed=()=>{}}={}) {Object.assign(this,{Socket,now,changed});this.generation=0;this.status='Stopped';this.records=new Map();this.pending=new Set();this.symbols=new Set();this.lastMessageAt=null;this.ackAt=null;}
  stop() {
    this.generation++;clearTimeout(this.retry);clearInterval(this.heartbeat);
    if(this.socket){this.socket.onclose=null;this.socket.close();this.socket=null;}
    this.records.clear();this.ackAt=null;this.lastMessageAt=null;this.pending=new Set();this.symbols=new Set();this.status='Stopped';this.changed();
  }
  start(market,symbols,trades) {
    const key=JSON.stringify([market,[...new Set(symbols)].sort(),trades]);
    if(key===this.key && this.socket && this.socket.readyState<=1)return;
    this.stop();this.key=key;this.market=market;this.tradesEnabled=trades;this.symbols=new Set(symbols);
    if(!symbols.length || market==='spot'&&!trades)return;
    const generation=this.generation;
    const connect=()=>{
      if(generation!==this.generation)return;
      this.records.clear();this.ackAt=null;this.pending=new Set();this.status='Connecting';this.changed();
      const ws=this.socket=new this.Socket(`wss://stream.bybit.com/v5/public/${market}`);
      this.lastMessageAt=this.now();
      ws.onopen=()=>{
        if(generation!==this.generation||ws!==this.socket)return;
        const topics=[...new Set(symbols)].flatMap(s=>[...(trades?['publicTrade.'+s]:[]),...(market==='linear'?['allLiquidation.'+s]:[])]);
        for(let i=0;i<topics.length;i+=10)this.pending.add(String(i));
        this.status='Connected · awaiting subscription acknowledgements';this.changed();
        for(let i=0;i<topics.length;i+=10)ws.send(JSON.stringify({op:'subscribe',req_id:String(i),args:topics.slice(i,i+10)}));
        this.heartbeat=setInterval(()=>{if(this.now()-this.lastMessageAt>45000)ws.close();else if(ws.readyState===1)ws.send(JSON.stringify({op:'ping'}));},20000);
      };
      ws.onmessage=event=>{
        if(generation!==this.generation||ws!==this.socket)return;
        if(this.now()-this.lastMessageAt>45000&&this.ackAt!=null){this.ackAt=this.now();this.status='Connected · warming up after a stream gap';}
        this.lastMessageAt=this.now();
        let data;try{data=JSON.parse(event.data);}catch{return;}
        if(data.op==='subscribe') {
          if(data.success!==true) {this.status='Subscription failed: '+(data.ret_msg||'unknown error');ws.close();return;}
          const requestId=data.req_id==null&&this.pending.size===1?[...this.pending][0]:String(data.req_id);
          if(!this.pending.delete(requestId))return;
          // All batches must be acknowledged before starting a complete window.
          if(!this.pending.size){this.ackAt=this.now();this.status='Connected · warming up 5m';}
          this.changed();return;
        }
        if(data.topic)this.consume(data);
      };
      ws.onerror=()=>{if(generation!==this.generation)return;this.status='Connection error';this.changed();};
      ws.onclose=()=>{if(generation!==this.generation||ws!==this.socket)return;clearInterval(this.heartbeat);this.socket=null;this.records.clear();this.ackAt=null;this.status='Disconnected · reconnecting';this.changed();this.retry=setTimeout(connect,3000);};
    };connect();
  }
  consume(data) {
    const liquidation=data.topic.startsWith('allLiquidation.');
    if(!liquidation && !data.topic.startsWith('publicTrade.'))return;
    if(liquidation&&this.market!=='linear'||!liquidation&&!this.tradesEnabled)return;
    const incomplete=()=>{if(this.ackAt!=null){this.ackAt=this.now();this.status='Connected · warming up after incomplete stream data';}};
    if(!Array.isArray(data.data)){incomplete();this.changed();return;}
    for(const e of data.data) {
      if(!this.symbols.has(e.s)||data.topic.split('.')[1]!==e.s)continue;
      const t=num(e.T),p=num(e.p),v=num(e.v);
      if(!Number.isFinite(t)||!(p>0)||!Number.isFinite(v)||v<0||!['Buy','Sell'].includes(e.S)){incomplete();continue;}
      const record=this.records.get(e.s)||{trades:[],liquidations:[],ids:new Map()};
      const key=liquidation?null:e.i;
      if(key && record.ids.has(key))continue;
      if(key)record.ids.set(key,t);
      record[liquidation?'liquidations':'trades'].push({t,side:e.S,value:p*v});
      this.records.set(e.s,record);
    }
    this.prune();this.changed();
  }
  prune(symbol) {
    const cutoff=this.now()-300000;
    const records=symbol?[this.records.get(symbol)].filter(Boolean):this.records.values();
    for(const record of records) {
      for(const k of ['trades','liquidations']) record[k]=record[k].filter(e=>e.t>cutoff);
      for(const [id,t]of record.ids)if(t<=cutoff)record.ids.delete(id);
    }
  }
  covered() {
    return this.socket?.readyState===1&&this.ackAt!=null&&!this.pending.size&&this.now()-this.ackAt>=300000&&this.lastMessageAt!=null&&this.now()-this.lastMessageAt<=45000;
  }
  metrics(symbol) {
    this.prune(symbol);
    if(!this.symbols.has(symbol)||!this.covered())return {flow:null,longLiq:null,shortLiq:null,streamState:'Warming up / unavailable'};
    const r=this.records.get(symbol)||{trades:[],liquidations:[]};
    return {flow:this.tradesEnabled?flow(r.trades):null,longLiq:this.market==='linear'?r.liquidations.filter(e=>e.side==='Buy').length:null,shortLiq:this.market==='linear'?r.liquidations.filter(e=>e.side==='Sell').length:null,streamState:'Complete rolling 5m coverage'};
  }
}
