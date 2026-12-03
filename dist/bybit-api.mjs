import { normalizeCandles, BYBIT_INTERVALS, INTERVALS, lastCloseTime } from './core.mjs';
import { activeInstruments } from './bybit-metrics.mjs';
export const ORIGIN='https://api.bybit.com';
export const HISTORY_LIMITS=Object.freeze({histories:2000,candles:1000000});
export const delay=(ms,signal)=>new Promise((resolve,reject)=>{
  if(signal?.aborted) return reject(new DOMException('Aborted','AbortError'));
  const abort=()=>{clearTimeout(timer);reject(new DOMException('Aborted','AbortError'));};
  const timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve();},ms);
  signal?.addEventListener('abort',abort,{once:true});
});
export class PublicAPI {
  constructor(fetcher=(...args)=>fetch(...args)) {this.fetcher=fetcher;this.queue=Promise.resolve();this.blockedUntil=0;this.nextStart=0;this.inflight=0;this.waiters=[];this.history=new Map();this.retainedKeys=null;}
  retainUniverse(market,symbols,timeframes=['1m','5m']) {
    const pairs=[...new Set(symbols)],frames=[...new Set(timeframes)];
    if(frames.some(frame=>!Object.hasOwn(INTERVALS,frame)))throw Error('Invalid candle timeframe');
    const histories=pairs.length*frames.length;
    const maxCandles=pairs.length*frames.reduce((sum,frame)=>sum+(frame==='1m'?1740:300),0);
    if(histories>HISTORY_LIMITS.histories||maxCandles>HISTORY_LIMITS.candles)throw Error(`Selected universe exceeds the candle cache budget (${HISTORY_LIMITS.candles.toLocaleString('en-US')} candles). Reduce Top N or use a smaller watchlist.`);
    const keys=new Set(pairs.flatMap(symbol=>frames.map(frame=>`${market}:${symbol}:${frame}`)));
    for(const key of this.history.keys())if(!keys.has(key))this.history.delete(key);
    this.retainedKeys=keys;
    return {symbols:pairs.length,histories,maxCandles};
  }
  async acquire(signal) {
    if(signal?.aborted)throw new DOMException('Aborted','AbortError');
    if(this.inflight<4){this.inflight++;return;}
    await new Promise((resolve,reject)=>{
      const entry={resolve:()=>{signal?.removeEventListener('abort',abort);this.inflight++;resolve();}};
      const abort=()=>{this.waiters=this.waiters.filter(e=>e!==entry);reject(new DOMException('Aborted','AbortError'));};
      signal?.addEventListener('abort',abort,{once:true});this.waiters.push(entry);
    });
  }
  release(){this.inflight--;this.waiters.shift()?.resolve();}
  async request(path,params={},signal) {
    await this.acquire(signal);
    try {
      for(let attempt=0;attempt<3;attempt++) {
        // Serialize starts, while allowing up to four responses to be in flight.
        const permit=async()=>{
          if(Date.now()<this.blockedUntil)throw Error('API cooldown active; retry after '+new Date(this.blockedUntil).toLocaleTimeString());
          await delay(Math.max(0,this.nextStart-Date.now()),signal);
          if(Date.now()<this.blockedUntil)throw Error('API cooldown active');
          this.nextStart=Date.now()+125;
        };
        const slot=this.queue.then(permit,permit);this.queue=slot.catch(()=>{});await slot;
        const timeout=AbortSignal.timeout(15000);
        const response=await this.fetcher(`${ORIGIN}/v5/market/${path}?${new URLSearchParams(params)}`,{signal:signal?AbortSignal.any([signal,timeout]):timeout});
        if(response.status===403) {this.blockedUntil=Date.now()+600000;throw Error('Bybit HTTP 403: regional restriction or IP limit. Requests paused for 10 minutes.');}
        if(response.status===429) {const retry=Number(response.headers?.get('Retry-After'));await delay(Math.max(1000*2**attempt,Number.isFinite(retry)?retry*1000:0),signal);continue;}
        if(!response.ok) throw Error(`Bybit HTTP ${response.status}`);
        const data=await response.json();
        if([10006,10429].includes(data.retCode)) {await delay(1000*2**attempt,signal);continue;}
        if(data.retCode!==0) throw Error(`Bybit ${data.retCode}: ${data.retMsg}`);
        return data;
      }
      const error=Error('Bybit rate limit; retry later');error.rateLimited=true;throw error;
    } finally {this.release();}
  }
  async instruments(market,signal) {
    let cursor='', list=[];const seen=new Set();
    do {
      const params={category:market};if(market==='linear')Object.assign(params,{limit:'1000',cursor});
      const data=await this.request('instruments-info',params,signal);
      if(data.result?.category!==market || !Array.isArray(data.result.list))throw Error('Invalid instrument response');
      list.push(...data.result.list);cursor=market==='linear'?data.result.nextPageCursor||'':'';
      if(cursor && seen.has(cursor))throw Error('Repeated instrument pagination cursor');seen.add(cursor);
    }while(cursor);
    return [...new Map(activeInstruments(list,market).map(p=>[p.symbol,p])).values()];
  }
  async candles(symbol,market,timeframe,asOf,signal,session=false) {
    if(signal?.aborted)throw new DOMException('Aborted','AbortError');
    const expected=lastCloseTime(asOf,timeframe),step=INTERVALS[timeframe],key=`${market}:${symbol}:${timeframe}`;
    const start=Math.floor(lastCloseTime(asOf,'1m')/86400000)*86400000;
    const previous=(this.history.get(key)||[]).filter(c=>c.closeTime<=expected);
    const complete=previous.length>=100&&previous.every((c,i)=>Number.isFinite(c.volume)&&c.volume>=0&&(!i||c.openTime===previous[i-1].openTime+step))&&(!session||previous[0].openTime<=start);
    if(complete&&previous.at(-1).closeTime===expected)return previous;
    const missing=previous.length?Math.ceil((expected-previous.at(-1).closeTime)/step):Infinity;
    const incremental=complete&&missing>0&&missing<999;
    let end=expected,rows=incremental?[...previous]:[];
    for(let page=0;page<(session?3:1);page++) {
      const limit=incremental?Math.max(3,missing+1):session?1000:300;
      const data=await this.request('kline',{category:market,symbol,interval:BYBIT_INTERVALS[timeframe],end:String(end),limit:String(limit)},signal);
      const candles=normalizeCandles(data.result?.list,timeframe,asOf); rows.push(...candles);
      if(incremental || !candles.length || !session || candles[0].openTime<=start)break;
      end=candles[0].openTime-1;
    }
    if(signal?.aborted)throw new DOMException('Aborted','AbortError');
    const result=[...new Map(rows.map(c=>[c.openTime,c])).values()].sort((a,b)=>a.openTime-b.openTime).slice(-(session&&timeframe==='1m'?1740:300));
    // Explicit universes keep their entire bounded working set. A fixed 400-key
    // eviction limit made sequential scans of 250 pairs reload every history.
    if(!this.retainedKeys||this.retainedKeys.has(key)){
      this.history.delete(key);this.history.set(key,result);
      if(!this.retainedKeys&&this.history.size>400)this.history.delete(this.history.keys().next().value);
    }
    return result;
  }
}
