import { macd, rsi, atrPercent, INTERVALS, BYBIT_INTERVALS, lastCloseTime, optionalRange } from './core.mjs';
import { dailyVWAP } from './vwap.mjs';
export const num = v => v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
export const storageKey = market => `range-bybit-v2:${market}`;
export function activeInstruments(list, market) {
  return list.filter(p => /^[A-Z0-9]+USDT$/.test(p.symbol) && p.status === 'Trading' && p.quoteCoin === 'USDT' && (market === 'spot' ? !p.contractType : market === 'linear' && p.settleCoin === 'USDT' && p.contractType === 'LinearPerpetual'));
}
export function contiguous(c, timeframe, asOf, minimum) {
  const step = INTERVALS[timeframe];
  return c.length >= minimum && c.at(-1).closeTime === lastCloseTime(asOf,timeframe) && c.every((v,i) => Number.isFinite(v.openTime) && v.closeTime === v.openTime+step-1 && (!i || v.openTime === c[i-1].openTime+step));
}
export function returns(c, asOf) {
  const recent=c.slice(-16);
  if (!contiguous(recent,'1m',asOf,16) || recent.some(v=>!Number.isFinite(v.close)||v.close<=0)) return {change1:null,change5:null,change15:null};
  return Object.fromEntries([1,5,15].map(n => [`change${n}`, (recent.at(-1).close/recent.at(-1-n).close-1)*100]));
}
export function rvol(c, asOf) {
  if (!contiguous(c.slice(-21),'5m',asOf,21)) return null;
  const v=c.slice(-21).map(c=>c.volume);
  if(v.some(n=>!Number.isFinite(n)||n<0)) return null;
  const mean=v.slice(0,20).reduce((a,b)=>a+b,0)/20;
  return mean>0 ? v[20]/mean : null;
}
export function indicators(c, timeframe, asOf) {
  // A gap before the recent indicator history must not invalidate it merely
  // because the same 1m response also supplies the full UTC session for VWAP.
  let start=c.length-1;
  while(start>0 && c[start].openTime===c[start-1].openTime+INTERVALS[timeframe])start--;
  const recent=c.slice(Math.max(0,start));
  const unavailable={macd:null,signal:null,histogram:null,rsi:null,atr:null};
  if(!contiguous(recent,timeframe,asOf,100) || recent.some(v=>![v.close,v.high,v.low].every(Number.isFinite)||v.low<=0||v.high<v.close||v.low>v.close))return unavailable;
  const closes=recent.map(c=>c.close);
  return {...macd(closes).at(-1),rsi:rsi(closes),atr:atrPercent(recent)};
}
export function vwap(c, asOf) {
  try { const v=dailyVWAP(c,{asOf,timeframe:'1m'}); return {vwap:v.vwap,vwapDistance:v.vwapDistance}; }
  catch { return {vwap:null,vwapDistance:null}; }
}
export function spread(bid,ask) { return bid>0 && ask>=bid ? (ask-bid)/((ask+bid)/2)*100 : null; }
export function bookMetrics(book, band, order) {
  const parse = levels => {const parsed=levels.map(([p,q])=>[num(p),num(q)]);if(parsed.some(([p,q])=>!(p>0)||!(q>0)))throw Error('Invalid order book levels');return parsed;};
  const bids=parse(book.b||[]).sort((a,b)=>b[0]-a[0]), asks=parse(book.a||[]).sort((a,b)=>a[0]-b[0]);
  if (!bids.length || !asks.length || asks[0][0]<bids[0][0]) throw Error('Invalid order book');
  const mid=(bids[0][0]+asks[0][0])/2;
  function depth(levels,buy) {
    const boundary=mid*(1+(buy?1:-1)*band/100);
    const amount=levels.filter(([p])=>buy?p<=boundary:p>=boundary).reduce((s,[p,q])=>s+p*q,0);
    const complete=buy?levels.at(-1)[0]>=boundary:levels.at(-1)[0]<=boundary;
    return {amount,complete};
  }
  function slip(levels,buy) {
    if(!(order>0)) return {value:null,insufficient:false};
    let remaining=order,base=0;
    for(const [p,q] of levels) { const used=Math.min(remaining,p*q); base+=used/p; remaining-=used; if(remaining<1e-8) break; }
    return remaining>1e-8 ? {value:null,insufficient:true} : {value:(buy?order/base/mid-1:1-order/base/mid)*100,insufficient:false};
  }
  return {spread:spread(bids[0][0],asks[0][0]),bidDepth:depth(bids,false),askDepth:depth(asks,true),buySlip:slip(asks,true),sellSlip:slip(bids,false),bookTime:num(book.ts)};
}
export function oiChanges(list, asOf) {
  const cutoff=Math.floor(asOf/300000)*300000;
  const points=new Map(list.map(p=>[num(p.timestamp),num(p.openInterest)]));
  const latest=points.get(cutoff);
  const change=n=>latest!=null && points.get(cutoff-n*60000)>0 ? (latest/points.get(cutoff-n*60000)-1)*100:null;
  return {oi:latest??null,oi5:change(5),oi15:change(15),oiTime:latest==null?null:cutoff};
}
export function passes(row, f, includeDepth=true) {
  const ranges={change1:['min1','max1'],change5:['min5','max5'],change15:['min15','max15'],macd:['macdMin','macdMax'],rsi:['rsiMin','rsiMax'],atr:['atrMin','atrMax'],volume:['minVolume'],rvol:['minRvol'],spread:[null,'maxSpread']};
  for(const [key,[lo,hi]] of Object.entries(ranges)) if(!optionalRange(row[key],lo?f[lo]:null,hi?f[hi]:null,true)) return false;
  if(includeDepth && f.minDepth!=null && ![row.bidDepth,row.askDepth].every(d=>d && d.amount>=f.minDepth)) return false;
  return true;
}
export function chart(symbol,market,timeframe) { return `https://www.tradingview.com/chart/?symbol=${encodeURIComponent('BYBIT:'+symbol+(market==='linear'?'.P':''))}&interval=${BYBIT_INTERVALS[timeframe]}`; }
export function flow(events) {
  let buy=0,sell=0;
  for(const e of events) {if(e.side==='Buy')buy+=e.value;else if(e.side==='Sell')sell+=e.value;}
  return buy+sell>0 ? (buy-sell)/(buy+sell)*100:null;
}
