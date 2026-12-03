import { num } from './bybit-metrics.mjs';

export class MarketStream {
  constructor({Socket=WebSocket,now=()=>Date.now(),changed=()=>{}}={}) {
    Object.assign(this,{Socket,now,changed});
    this.generation=0;this.status='Stopped';this.active=false;
    this.records=new Map();this.coverage=new Map();this.pending=new Map();
    this.symbols=new Set();this.subscribed=new Set();
    this.lastMessageAt=null;this.ackAt=null;this.requestId=0;
  }
  stop() {
    this.active=false;this.generation++;clearTimeout(this.retry);clearInterval(this.heartbeat);this.retry=null;
    if(this.socket){this.socket.onclose=null;this.socket.close();this.socket=null;}
    this.records.clear();this.coverage.clear();this.pending.clear();
    this.symbols.clear();this.subscribed.clear();this.ackAt=null;this.lastMessageAt=null;
    this.status='Stopped';this.changed();
  }
  topics(symbols) {
    return [...symbols].flatMap(s=>[
      ...(this.tradesEnabled?['publicTrade.'+s]:[]),
      ...(this.market==='linear'?['allLiquidation.'+s]:[])
    ]);
  }
  reconcile() {
    if(this.socket?.readyState!==1||this.pending.size)return;
    const target=new Set(this.symbols);
    const removed=[...this.subscribed].filter(s=>!target.has(s));
    const added=[...target].filter(s=>!this.subscribed.has(s));
    const requests=[];
    for(const [op,symbols] of [['unsubscribe',removed],['subscribe',added]]) {
      const topics=this.topics(symbols);
      for(let i=0;i<topics.length;i+=10) {
        const req_id=String(this.requestId++);
        this.pending.set(req_id,op);
        requests.push({op,req_id,args:topics.slice(i,i+10)});
      }
    }
    if(!requests.length) {
      // A pair removed then reselected before reconciliation still needs a new
      // window because events were ignored while it was outside the selection.
      for(const symbol of target)if(!this.coverage.has(symbol))this.coverage.set(symbol,this.now());
      return;
    }
    this.subscriptionTarget=target;this.ackAt=null;
    this.status='Connected · updating subscriptions; existing pairs continue';
    this.changed();
    // Register every batch first; an acknowledgement cannot finish a partial
    // transaction. Later selection changes are reconciled after these replies.
    for(const request of requests)this.socket.send(JSON.stringify(request));
  }
  resetCoverage(reason) {
    for(const symbol of this.coverage.keys())this.coverage.set(symbol,this.now());
    this.records.clear();
    if(this.ackAt!=null)this.ackAt=this.now();
    this.status='Connected · warming up after '+reason;
  }
  start(market,symbols,trades) {
    const target=new Set(symbols);
    if(!target.size||market==='spot'&&!trades){this.stop();return;}
    if(this.active&&market===this.market&&trades===this.tradesEnabled&&
       (this.socket?.readyState<=1||this.retry!=null)) {
      for(const symbol of this.symbols)if(!target.has(symbol)){
        this.records.delete(symbol);this.coverage.delete(symbol);
      }
      this.symbols=target;this.reconcile();this.changed();return;
    }
    this.stop();this.active=true;this.market=market;this.tradesEnabled=trades;this.symbols=target;
    const generation=this.generation;
    const connect=()=>{
      if(generation!==this.generation)return;
      this.records.clear();this.coverage.clear();this.pending.clear();this.subscribed.clear();
      this.ackAt=null;this.requestId=0;this.status='Connecting';this.changed();
      const ws=this.socket=new this.Socket('wss://stream.bybit.com/v5/public/'+this.market);
      this.lastMessageAt=this.now();
      ws.onopen=()=>{
        if(generation!==this.generation||ws!==this.socket)return;
        this.reconcile();
        this.heartbeat=setInterval(()=>{
          if(this.now()-this.lastMessageAt>45000)ws.close();
          else if(ws.readyState===1)ws.send(JSON.stringify({op:'ping'}));
        },20000);
      };
      ws.onmessage=event=>{
        if(generation!==this.generation||ws!==this.socket)return;
        if(this.now()-this.lastMessageAt>45000)this.resetCoverage('a stream gap');
        this.lastMessageAt=this.now();
        let data;try{data=JSON.parse(event.data);}catch{return;}
        if(data.op==='subscribe'||data.op==='unsubscribe') {
          const candidates=[...this.pending].filter(([,op])=>op===data.op).map(([id])=>id);
          const requestId=data.req_id==null||data.req_id===''?
            (candidates.length===1?candidates[0]:null):String(data.req_id);
          if(this.pending.get(requestId)!==data.op)return;
          if(data.success!==true){
            this.status='Subscription failed: '+(data.ret_msg||'unknown error');
            ws.close();this.changed();return;
          }
          this.pending.delete(requestId);
          if(!this.pending.size){
            this.subscribed=this.subscriptionTarget;
            // Only newly monitored pairs warm up. Existing acknowledged pairs
            // retain their events and coverage through subscription changes.
            for(const symbol of this.subscribed)
              if(this.symbols.has(symbol)&&!this.coverage.has(symbol))this.coverage.set(symbol,this.now());
            this.ackAt=this.now();this.status='Connected · warming up new pairs for 5m';
            this.reconcile();
          }
          this.changed();return;
        }
        if(data.topic)this.consume(data);
      };
      ws.onerror=()=>{if(generation!==this.generation||ws!==this.socket)return;this.status='Connection error';this.changed();};
      ws.onclose=()=>{
        if(generation!==this.generation||ws!==this.socket)return;
        clearInterval(this.heartbeat);this.socket=null;
        this.records.clear();this.coverage.clear();this.pending.clear();this.subscribed.clear();this.ackAt=null;
        this.status='Disconnected · reconnecting';this.changed();
        this.retry=setTimeout(()=>{this.retry=null;connect();},3000);
      };
    };
    connect();
  }
  consume(data) {
    const liquidation=data.topic.startsWith('allLiquidation.');
    if(!liquidation&&!data.topic.startsWith('publicTrade.'))return;
    if(liquidation&&this.market!=='linear'||!liquidation&&!this.tradesEnabled)return;
    const incomplete=()=>this.resetCoverage('incomplete stream data');
    if(!Array.isArray(data.data)){incomplete();this.changed();return;}
    for(const e of data.data) {
      if(!this.symbols.has(e.s)||data.topic.split('.')[1]!==e.s)continue;
      const t=num(e.T),p=num(e.p),v=num(e.v);
      if(!Number.isFinite(t)||!(p>0)||!Number.isFinite(v)||v<0||!['Buy','Sell'].includes(e.S)){incomplete();continue;}
      const record=this.records.get(e.s)||{trades:[],liquidations:[],ids:new Map(),tradeHead:0,liquidationHead:0,buy:0,sell:0,long:0,short:0};
      const key=liquidation?null:e.i;
      if(key&&record.ids.has(key))continue;
      if(key)record.ids.set(key,t);
      const kind=liquidation?'liquidations':'trades',head=liquidation?'liquidationHead':'tradeHead';
      const events=record[kind],event={t,side:e.S,value:p*v,id:key};
      // Usually append in event order. Preserve correctness for a delayed event
      // without sorting or copying the whole rolling window on every packet.
      if(events.length>record[head]&&events.at(-1).t>t){
        let lo=record[head],hi=events.length;
        while(lo<hi){const mid=(lo+hi)>>>1;if(events[mid].t<=t)lo=mid+1;else hi=mid;}
        events.splice(lo,0,event);
      }else events.push(event);
      if(liquidation)record[e.S==='Buy'?'long':'short']++;
      else record[e.S==='Buy'?'buy':'sell']+=event.value;
      this.records.set(e.s,record);
    }
    this.prune(data.topic.split('.')[1]);this.changed();
  }
  prune(symbol) {
    const cutoff=this.now()-300000;
    const records=symbol?[this.records.get(symbol)].filter(Boolean):this.records.values();
    for(const record of records) {
      for(const kind of ['trades','liquidations']){
        const liquidation=kind==='liquidations',head=liquidation?'liquidationHead':'tradeHead',events=record[kind];
        while(record[head]<events.length&&events[record[head]].t<=cutoff){
          const event=events[record[head]++];
          if(liquidation)record[event.side==='Buy'?'long':'short']--;
          else {record[event.side==='Buy'?'buy':'sell']-=event.value;if(event.id)record.ids.delete(event.id);}
        }
        if(record[head]===events.length){record[kind]=[];record[head]=0;if(liquidation){record.long=0;record.short=0;}else{record.buy=0;record.sell=0;}}
        else if(record[head]>1024&&record[head]>=events.length/2){record[kind]=events.slice(record[head]);record[head]=0;}
      }
    }
  }
  covered(symbol) {
    if(this.socket?.readyState!==1||this.lastMessageAt==null||this.now()-this.lastMessageAt>45000)return false;
    const ready=s=>this.symbols.has(s)&&this.coverage.has(s)&&this.now()-this.coverage.get(s)>=300000;
    return symbol==null?this.symbols.size>0&&[...this.symbols].every(ready):ready(symbol);
  }
  metrics(symbol) {
    this.prune(symbol);
    if(!this.covered(symbol))return {flow:null,longLiq:null,shortLiq:null,streamState:'Warming up / unavailable'};
    const r=this.records.get(symbol)||{buy:0,sell:0,long:0,short:0};
    const total=r.buy+r.sell;
    return {
      flow:this.tradesEnabled&&total>0?(r.buy-r.sell)/total*100:null,
      longLiq:this.market==='linear'?r.long:null,
      shortLiq:this.market==='linear'?r.short:null,
      streamState:'Complete rolling 5m coverage'
    };
  }
}
