// Public market data only. Exchange timestamps, rather than callback arrival
// times, determine quote freshness and the observed 60-second trade window.
export const LIVE_MAX_AGE_MS=10000;
const WINDOW=60000,GAP=45000,FUTURE=2000,ACK_TIMEOUT=15000;
const number=value=>value==null||value===''?null:Number(value);
const positive=value=>{const n=number(value);return Number.isFinite(n)&&n>0?n:null;};
const record=()=>({price:null,priceTime:null,tickerReady:false,tickerSeq:null,bid:null,ask:null,quoteTime:null,bookReady:false,bookSeq:null,bookId:null,trades:[],head:0,notional:0,ids:new Set(),lastTradeTime:null,tradeStamp:null,coverageAt:null});

export class LiveMarket {
  constructor({Socket=WebSocket,now=()=>Date.now(),changed=()=>{}}={}) {
    Object.assign(this,{Socket,now,changed});
    this.offset=0;this.generation=0;this.active=false;this.status='Stopped';
    this.symbols=new Set();this.subscribed=new Set();this.records=new Map();this.pending=new Map();
    this.socket=null;this.retry=null;this.heartbeat=null;this.ackTimer=null;this.lastMessageAt=null;this.requestId=0;
  }
  exchangeNow(){return this.now()+this.offset;}
  setClockOffset(ms){
    if(!Number.isFinite(ms))return;
    const jump=Math.abs(ms-this.offset);this.offset=ms;
    // A material clock correction invalidates previously measured windows.
    if(jump>5000&&this.records.size){
      this.records.clear();
      for(const symbol of this.subscribed){const r=record();r.coverageAt=this.now();this.records.set(symbol,r);}
      if(this.socket)this.disconnect(this.socket,'Clock corrected · reconnecting');
    }
  }
  clearConnection(){
    clearInterval(this.heartbeat);clearTimeout(this.ackTimer);this.heartbeat=null;this.ackTimer=null;
    this.records.clear();this.pending.clear();this.subscribed.clear();this.lastMessageAt=null;
  }
  stop(){
    this.active=false;this.generation++;clearTimeout(this.retry);this.retry=null;
    const ws=this.socket;this.socket=null;
    if(ws){ws.onclose=null;ws.onmessage=null;ws.onopen=null;ws.onerror=null;ws.close();}
    this.clearConnection();this.symbols.clear();this.status='Stopped';this.changed();
  }
  start(market,symbols){
    if(!['spot','linear'].includes(market))throw Error('Unsupported live market');
    const target=new Set([...symbols].filter(s=>typeof s==='string'&&/^[A-Z0-9]+USDT$/.test(s)).slice(0,50));
    if(!target.size){this.stop();return;}
    if(this.active&&market===this.market){
      for(const symbol of this.symbols)if(!target.has(symbol))this.records.delete(symbol);
      this.symbols=target;this.reconcile();this.changed();return;
    }
    this.stop();this.active=true;this.market=market;this.symbols=target;this.connect();
  }
  connect(){
    if(!this.active)return;
    this.clearConnection();this.requestId=0;this.status='Connecting';this.changed();
    const generation=this.generation;
    let ws;
    try{ws=new this.Socket('wss://stream.bybit.com/v5/public/'+this.market);}
    catch{this.status='Connection unavailable · retrying';this.scheduleReconnect();this.changed();return;}
    this.socket=ws;this.lastMessageAt=this.now();
    const current=()=>this.active&&generation===this.generation&&ws===this.socket;
    ws.onopen=()=>{
      if(!current())return;
      this.reconcile();
      this.heartbeat=setInterval(()=>{
        if(!current())return;
        if(this.now()-this.lastMessageAt>GAP||this.now()<this.lastMessageAt)this.disconnect(ws,'Stream gap · reconnecting');
        else try{ws.send(JSON.stringify({op:'ping'}));}catch{this.disconnect(ws,'Connection error · reconnecting');}
      },20000);
    };
    ws.onmessage=event=>{
      if(!current())return;
      const elapsed=this.now()-this.lastMessageAt;
      if(elapsed>GAP||elapsed<0){this.disconnect(ws,'Stream gap · reconnecting');return;}
      let data;try{data=JSON.parse(event.data);}catch{this.disconnect(ws,'Invalid stream message · reconnecting');return;}
      if(!data||typeof data!=='object'){this.disconnect(ws,'Invalid stream message · reconnecting');return;}
      this.lastMessageAt=this.now();
      if(data.op==='subscribe'||data.op==='unsubscribe'){this.acknowledge(data);return;}
      if(typeof data.topic==='string')this.consume(data);
    };
    ws.onerror=()=>{if(current())this.disconnect(ws,'Connection error · reconnecting');};
    ws.onclose=()=>{if(current())this.disconnect(ws,'Disconnected · reconnecting');};
  }
  scheduleReconnect(){
    if(!this.active||this.retry!=null)return;
    const generation=this.generation;
    this.retry=setTimeout(()=>{this.retry=null;if(this.active&&generation===this.generation)this.connect();},3000);
  }
  disconnect(ws,status){
    if(ws!==this.socket)return;
    this.socket=null;ws.onclose=null;ws.onmessage=null;ws.onopen=null;ws.onerror=null;
    try{ws.close();}catch{}
    this.clearConnection();this.status=status;this.scheduleReconnect();this.changed();
  }
  topics(symbols){return symbols.flatMap(s=>['tickers.'+s,'orderbook.1.'+s,'publicTrade.'+s]);}
  reconcile(){
    if(this.socket?.readyState!==1||this.pending.size)return;
    const target=new Set(this.symbols),requests=[];
    for(const [op,symbols]of [
      ['unsubscribe',[...this.subscribed].filter(s=>!target.has(s))],
      ['subscribe',[...target].filter(s=>!this.subscribed.has(s))]
    ]){
      const topics=this.topics(symbols);
      for(let i=0;i<topics.length;i+=10){
        const req_id=String(this.requestId++);this.pending.set(req_id,op);
        requests.push({op,req_id,args:topics.slice(i,i+10)});
      }
    }
    if(!requests.length){
      for(const symbol of target){const r=this.records.get(symbol)||record();if(r.coverageAt==null)r.coverageAt=this.now();this.records.set(symbol,r);}
      return;
    }
    this.subscriptionTarget=target;this.status='Connected · updating monitored pairs';
    const ws=this.socket;
    this.ackTimer=setTimeout(()=>{if(ws===this.socket&&this.pending.size)this.disconnect(ws,'Subscription timeout · reconnecting');},ACK_TIMEOUT);
    for(const request of requests){try{ws.send(JSON.stringify(request));}catch{this.disconnect(ws,'Subscription error · reconnecting');break;}}
    this.changed();
  }
  acknowledge(data){
    const candidates=[...this.pending].filter(([,op])=>op===data.op).map(([id])=>id);
    const id=data.req_id==null||data.req_id===''?(candidates.length===1?candidates[0]:null):String(data.req_id);
    if(this.pending.get(id)!==data.op)return;
    if(data.success!==true){this.disconnect(this.socket,'Subscription rejected · reconnecting');return;}
    this.pending.delete(id);
    if(!this.pending.size){
      clearTimeout(this.ackTimer);this.ackTimer=null;this.subscribed=this.subscriptionTarget;
      for(const symbol of this.subscribed)if(this.symbols.has(symbol)){
        const r=this.records.get(symbol)||record();
        if(r.coverageAt==null)r.coverageAt=this.now();
        this.records.set(symbol,r);
      }
      this.status='Connected';this.reconcile();
    }
    this.changed();
  }
  fresh(timestamp){const age=this.exchangeNow()-timestamp;return timestamp>0&&Number.isFinite(timestamp)&&age>=-FUTURE&&age<=LIVE_MAX_AGE_MS;}
  resetActivity(r){r.trades=[];r.head=0;r.notional=0;r.ids.clear();r.lastTradeTime=null;r.tradeStamp=null;if(r.coverageAt!=null)r.coverageAt=this.now();}
  consume(data){
    const parts=data.topic.split('.'),kind=parts[0],symbol=parts.at(-1);
    if(!this.symbols.has(symbol)||!['tickers','orderbook','publicTrade'].includes(kind)||kind==='orderbook'&&parts[1]!=='1')return;
    const r=this.records.get(symbol)||record();this.records.set(symbol,r);
    const timestamp=number(data.ts);
    if(!this.fresh(timestamp)){
      // A delayed trade packet means the observed window is incomplete. Never
      // let a recent callback/pong turn old exchange data into a fresh signal.
      if(kind==='publicTrade')this.resetActivity(r);
      this.changed();return;
    }
    if(kind==='tickers')this.ticker(r,data,timestamp,symbol);
    else if(kind==='orderbook')this.book(r,data,timestamp,symbol);
    else this.trade(r,data,timestamp,symbol);
    this.changed();
  }
  ticker(r,data,timestamp,symbol){
    const d=data.data,sequence=number(data.cs);
    if(sequence!=null&&(!Number.isSafeInteger(sequence)||sequence<0)){r.price=null;r.tickerReady=false;return;}
    if(!d||Array.isArray(d)||d.symbol!==symbol||!['snapshot','delta'].includes(data.type)||this.market==='spot'&&data.type!=='snapshot'){
      r.price=null;r.tickerReady=false;return;
    }
    if(r.priceTime!=null&&timestamp<r.priceTime||sequence!=null&&r.tickerSeq!=null&&sequence<r.tickerSeq)return;
    if(data.type==='delta'&&!r.tickerReady)return;
    const price=d.lastPrice==null&&data.type==='delta'?r.price:positive(d.lastPrice);
    if(price==null){r.price=null;r.tickerReady=false;return;}
    r.price=price;r.priceTime=timestamp;r.tickerReady=true;r.tickerSeq=sequence??r.tickerSeq;
  }
  book(r,data,timestamp,symbol){
    const d=data.data;
    if(!d||d.s!==symbol||data.type!=='snapshot'){
      // Both supported markets publish level 1 snapshots only. Do not apply
      // an unexpected delta as a complete best-bid/best-ask snapshot.
      r.bid=null;r.ask=null;r.bookReady=false;return;
    }
    const update=number(d.u),sequence=number(d.seq);
    if([update,sequence].some(n=>n!=null&&(!Number.isSafeInteger(n)||n<0))){r.bid=null;r.ask=null;r.bookReady=false;return;}
    if(r.quoteTime!=null&&timestamp<r.quoteTime)return;
    if(update!==1&&(update!=null&&r.bookId!=null&&update<r.bookId||sequence!=null&&r.bookSeq!=null&&sequence<r.bookSeq))return;
    const side=levels=>Array.isArray(levels)&&levels.length===1&&positive(levels[0]?.[1])!=null?positive(levels[0]?.[0]):null;
    const bid=side(d.b),ask=side(d.a);
    if(bid==null||ask==null||ask<bid){r.bid=null;r.ask=null;r.bookReady=false;return;}
    r.bid=bid;r.ask=ask;r.quoteTime=timestamp;r.bookId=update;r.bookSeq=sequence;r.bookReady=true;
  }
  trade(r,data,timestamp,symbol){
    if(!Array.isArray(data.data)||r.tradeStamp!=null&&timestamp<r.tradeStamp){this.resetActivity(r);return;}
    // Validate the complete batch before mutating its rolling totals.
    const events=[],seen=new Set();let previous=r.lastTradeTime;
    for(const e of data.data){
      if(!e||typeof e!=='object'){this.resetActivity(r);return;}
      const t=number(e.T),p=positive(e.p),v=positive(e.v),id=typeof e.i==='string'?e.i:'';
      if(id&&(r.ids.has(id)||seen.has(id)))continue;
      if(e.s!==symbol||!id||!['Buy','Sell'].includes(e.S)||!this.fresh(t)||t>timestamp+FUTURE||p==null||v==null||!Number.isFinite(p*v)||previous!=null&&t<previous){this.resetActivity(r);return;}
      events.push({t,p,value:p*v,id});seen.add(id);previous=t;
    }
    this.prune(r);
    for(const event of events){r.trades.push(event);r.ids.add(event.id);r.notional+=event.value;r.lastTradeTime=event.t;}
    r.tradeStamp=timestamp;
  }
  prune(r){
    const cutoff=this.exchangeNow()-WINDOW;
    while(r.head<r.trades.length&&r.trades[r.head].t<=cutoff){const e=r.trades[r.head++];r.notional-=e.value;r.ids.delete(e.id);}
    if(r.head===r.trades.length){r.trades=[];r.head=0;r.notional=0;}
    else if(r.head>1024&&r.head>=r.trades.length/2){r.trades=r.trades.slice(r.head);r.head=0;}
  }
  metrics(symbol){
    const r=this.records.get(symbol),elapsed=this.lastMessageAt==null?Infinity:this.now()-this.lastMessageAt;
    const connected=this.symbols.has(symbol)&&this.subscribed.has(symbol)&&this.socket?.readyState===1&&elapsed>=0&&elapsed<=GAP;
    const quoteAgeMs=r?.quoteTime!=null?this.exchangeNow()-r.quoteTime:null;
    const quoteFresh=connected&&r?.bookReady&&this.fresh(r.quoteTime),priceFresh=connected&&r?.tickerReady&&this.fresh(r.priceTime);
    let activity={notional:null,tradeCount:null,movePct:null,coverageMs:0,ready:false};
    if(connected&&r){
      this.prune(r);
      const count=r.trades.length-r.head,first=r.trades[r.head],last=r.trades.at(-1);
      const coverageMs=r.coverageAt==null?0:Math.max(0,Math.min(WINDOW,this.now()-r.coverageAt));
      activity={notional:Math.max(0,r.notional),tradeCount:count,movePct:count?(last.p/first.p-1)*100:null,coverageMs,ready:coverageMs>=WINDOW};
    }
    return {price:priceFresh?r.price:null,bid:quoteFresh?r.bid:null,ask:quoteFresh?r.ask:null,quoteTime:r?.quoteTime??null,priceTime:r?.priceTime??null,connected,quoteAgeMs,activity};
  }
}
