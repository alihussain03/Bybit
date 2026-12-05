import { PublicAPI } from './bybit-api.mjs';
import { num, storageKey, returns, rvol, indicators, vwap, spread, bookMetrics, oiChanges, passes, chart } from './bybit-metrics.mjs';
import { ScalpController } from './scalp-app.mjs';
import { MarketStream } from './bybit-stream.mjs';
import { MarketCaps } from './market-cap.mjs';
import { SCREEN_DEFAULTS, validateScreen, screeningExclusions } from './liquidity-screen.mjs';
const $=id=>document.getElementById(id), api=new PublicAPI(), caps=new MarketCaps();
const esc=v=>String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const filters={minMarketCap:'Minimum circulating market cap USD',minVolume:'Minimum 24h Bybit turnover USDT',maxSpread:'Maximum spread %',minDepth:'Minimum depth each side USDT'};
$('filters').innerHTML=Object.entries(filters).map(([id,label])=>`<label>${label}<input id="${id}" type="number" step="any" min="0.000001" ${id==='maxSpread'?'max="100"':''} required></label>`).join('');
const columns=[
 ['symbol','Pair','Active USDT pair; market shown above'],['screenStatus','Screen','Pass or exclusion reasons for this snapshot'],['marketCap','Market cap USD','Circulating market cap from CoinGecko; not fully diluted valuation'],['capTime','Cap updated (UTC)','CoinGecko source timestamp',true],['capId','CoinGecko ID','Matched asset identifier',true],['price','Price','Live ticker snapshot; not the completed candle close'],
 ['change1','1m %','Completed 1m close / close 1 minute earlier − 1'],['change5','5m %','Completed 1m close / close 5 minutes earlier − 1'],['change15','15m %','Completed 1m close / close 15 minutes earlier − 1'],
 ['rvol','RVOL','Latest completed 5m base volume / mean of preceding 20 completed 5m volumes; measured bar excluded',true],['atr','ATR %','Wilder ATR(14) / completed close × 100 on selected timeframe',true],['spread','Spread %','(ask − bid) / midpoint × 100; quote snapshot'],
 ['vwapDistance','VWAP distance %','Signed distance of completed 1m close from daily VWAP; 00:00 UTC; HLC3 weighted by base volume',true],['rsi','RSI','Wilder RSI(14) on completed candles',true],['macd','MACD','EMA12 − EMA26 in USDT price units',true],['volume','24h USDT volume','Rolling 24h turnover from ticker'],
 ['signal','Signal','MACD signal EMA(9) in USDT price units',true],['histogram','Histogram','MACD − signal in USDT price units',true],['vwap','Daily VWAP','00:00 UTC session; completed 1m HLC3 weighted by base volume',true],
 ['bidDepth','Bid depth USDT','Bid price × quantity within band; ≥ means returned depth does not cover whole band'],['askDepth','Ask depth USDT','Ask price × quantity within band; ≥ means returned depth does not cover whole band'],
 ['buySlip','Buy slippage %','Snapshot execution average vs midpoint; includes spread, excludes fees; limited returned depth',true],['sellSlip','Sell slippage %','Target USDT proceeds; snapshot execution average vs midpoint; insufficient depth is flagged',true],['bookTime','Book timestamp','Exchange order book snapshot time',true],
 ['flow','Trade flow 5m %','Executed taker (buy USDT − sell USDT) / total × 100; full rolling 5m stream coverage required',true],
 ['oi','OI (base coin)','Historical total outstanding positions in base-coin units, sum of both sides',true,true],['oi5','OI 5m %','Change in base-coin OI using exact 5m historical samples',true,true],['oi15','OI 15m %','Change in base-coin OI using exact 15m historical samples',true,true],['oiTime','OI sample time','Exchange timestamp of historical OI sample',true,true],
 ['funding','Funding %','Ticker funding rate × 100',true,true],['fundingHours','Funding interval h','Instrument funding interval minutes / 60',true,true],['nextFunding','Next funding','Exchange next funding timestamp',true,true],['longLiq','Long liquidations 5m (events)','allLiquidation Buy = long liquidated; rolling 5m event count',true,true],['shortLiq','Short liquidations 5m (events)','allLiquidation Sell = short liquidated; rolling 5m event count',true,true]
];
let market='spot', rows=[], watch=new Set(), selected=new Set(), running=false, paused=false, controller=null,timer=null,lastSuccess=null,lastSuccessMono=null,snapshotAge=0,asOf=null,quoteTime=null,scanFrame='5m',coverage='',errors=[],sort='volume',direction=-1,monitored=new Set(),storageWarning='',snapshotScreen=null,scanFailed=false;
const settingsIds=['timeframe','universe','top','refresh','band','order','trades',...Object.keys(filters)];
let streamRenderTimer=null;
let scalp=null,restartRequested=false;
const isScalping=()=>$('workflow').value==='scalp';
const getScalper=()=>scalp||(scalp=new ScalpController({api,market}));
function applyWorkflow(){
  $('scalpPanel').hidden=!isScalping();$('snapshotPanel').hidden=isScalping();$('snapshotOptions').hidden=isScalping();
  for(const control of $('snapshotOptions').querySelectorAll?.('input,select')||[])control.disabled=isScalping();
  $('screenContext').hidden=isScalping();$('streamStatus').hidden=isScalping();$('export').hidden=isScalping();
  if(isScalping())getScalper().render();
}
const stream=new MarketStream({changed:()=>{
  if(streamRenderTimer!==null)return;
  streamRenderTimer=setTimeout(()=>{streamRenderTimer=null;render();},250);
}});
function save(){try{localStorage.setItem(storageKey(market),JSON.stringify({values:Object.fromEntries(settingsIds.map(id=>[id,$(id).type==='checkbox'?$(id).checked:$(id).value])),watch:[...watch],columns:[...selected]}));}catch{storageWarning='Local settings could not be saved.';}}
function restore(){
  let p={},legacy=false;try{const saved=localStorage.getItem(storageKey(market));legacy=!saved;p=JSON.parse(saved||localStorage.getItem(`range-bybit-v2:${market}`)||'{}')||{};}catch{storageWarning='Saved settings unavailable.';}
  const defaults={timeframe:'5m',universe:'top',top:'50',refresh:'60',band:'0.5',order:'',trades:false,...SCREEN_DEFAULTS};
  for(const id of settingsIds){let value=legacy&&id in filters?defaults[id]:p.values?.[id]??defaults[id]??'';if(id in filters&&(!(num(value)>0)||(id==='maxSpread'&&num(value)>100)))value=defaults[id];if($(id).type==='checkbox')$(id).checked=!!value;else $(id).value=value;}
  watch=new Set(Array.isArray(p.watch)?p.watch.filter(s=>/^[A-Z0-9]+USDT$/.test(s)):[]);
  selected=new Set(Array.isArray(p.columns)?p.columns:columns.filter(c=>!c[3]).map(c=>c[0]));
  for(const key of ['symbol','screenStatus','marketCap'])selected.add(key);
  chooser();
}
function chooser(){ $('columns').innerHTML=columns.filter(c=>!c[4]||market==='linear').map(([id,label])=>`<label><input type="checkbox" data-column="${id}" ${selected.has(id)?'checked':''} ${['symbol','screenStatus','marketCap'].includes(id)?'disabled':''}> ${label}</label>`).join(''); }
function bounds(){return Object.fromEntries(Object.keys(filters).map(id=>[id,num($(id).value)]));}
function validate(){validateScreen(bounds());if(Number($('refresh').value)>0&&Number($('refresh').value)<5)throw Error('Refresh must be 0 (manual) or at least 5 seconds.');}
function schedule(){clearTimeout(timer);if(!isScalping()&&!paused&&num($('refresh').value)>0)timer=setTimeout(scan,Math.max(5,Number($('refresh').value))*1000);}
function stop(){paused=true;restartRequested=false;clearTimeout(timer);controller?.abort();stream.stop();scalp?.stop();monitored.clear();$('pause').textContent='Resume';render();}
function finishScan(){
  running=false;$('scan').disabled=false;render();
  if(restartRequested&&!paused){restartRequested=false;Promise.resolve().then(scan);}else schedule();
}
function updateStreams(){
  if(paused)return;
  const shortlist=rows.filter(r=>watch.has(r.symbol)||r.eligible).sort((a,b)=>Number(watch.has(b.symbol))-Number(watch.has(a.symbol))||(b.volume??-1)-(a.volume??-1)||a.symbol.localeCompare(b.symbol));
  monitored=new Set(shortlist.slice(0,50).map(r=>r.symbol));
  stream.start(market,[...monitored],$('trades').checked);
}
async function scan(){
  if(running)return;
  if(!$('controls').reportValidity())return;
  if(isScalping()){
    clearTimeout(timer);stream.stop();paused=false;running=true;$('scan').disabled=true;$('pause').textContent='Pause';errors=[];
    try{await getScalper().start(market,{top:Number($('top').value)});}
    catch(e){errors.push(e.message);}
    finally{finishScan();}
    return;
  }
  try{validate();}catch(e){$('errors').textContent=e.message;return;}
  clearTimeout(timer);save();paused=false;$('pause').textContent='Pause';running=true;$('scan').disabled=true;
  controller=new AbortController();const signal=controller.signal;
  const f=bounds(), timeframe=$('timeframe').value, category=market, band=Number($('band').value),order=num($('order').value),universeMode=$('universe').value,topCount=Number($('top').value);
  const needOI=category==='linear'&&['oi','oi5','oi15','oiTime'].some(key=>selected.has(key));
  const started=performance.now();
  errors=[];let processed=0,failed=0,total=0;
  try{
    $('status').textContent='Connecting to Bybit.com…';
    const time=await api.request('time',{},signal);const cutoff=num(time.result?.timeSecond)*1000;
    if(!(cutoff>0))throw Error('Invalid exchange time');
    const clockReceivedAt=performance.now();
    // Source freshness must not depend on the user's wall-clock configuration.
    const exchangeNow=()=>cutoff+performance.now()-clockReceivedAt;
    const instruments=await api.instruments(category,signal);
    const tickerData=await api.request('tickers',{category},signal);
    if(tickerData.result?.category!==category||!Array.isArray(tickerData.result.list))throw Error('Invalid ticker response');
    const tickers=new Map(tickerData.result.list.map(t=>[t.symbol,t]));
    const source=universeMode==='watch'?instruments.filter(p=>watch.has(p.symbol)):instruments;
    // Resolve caps only for assets with sufficient turnover (and watched assets).
    const capCandidates=source.filter(p=>num(tickers.get(p.symbol)?.turnover24h)>=f.minVolume||watch.has(p.symbol));
    $('status').textContent='Checking circulating market caps with CoinGecko…';
    const capRows=await caps.load(capCandidates,tickers,cutoff,signal);
    const initial=new Map(source.map(p=>{
      const t=tickers.get(p.symbol)||{};
      return [p.symbol,{symbol:p.symbol,base:p.baseCoin,price:num(t.lastPrice),volume:num(t.turnover24h),spread:spread(num(t.bid1Price),num(t.ask1Price)),quoteTime:num(tickerData.time),asOf:cutoff,timeframe,...capRows.get(p.symbol)}];
    }));
    let universe=source.filter(p=>passes(initial.get(p.symbol),f,false,exchangeNow()));
    const qualified=universe.length;
    if(universeMode==='top'){
      universe=[...universe].sort((a,b)=>Number(tickers.get(b.symbol).turnover24h)-Number(tickers.get(a.symbol).turnover24h)).slice(0,topCount);
    }
    universe=[...new Map([...source.filter(p=>watch.has(p.symbol)),...universe].map(p=>[p.symbol,p])).values()];
    const missing=[...watch].filter(s=>!instruments.some(p=>p.symbol===s));
    if(missing.length)errors.push('Inactive/unavailable watched pairs: '+missing.join(', '));
    api.retainUniverse?.(category,universe.map(p=>p.symbol),[...new Set(['1m','5m',timeframe])]);
    total=universe.length;const next=[];
    let cursor=0;
    async function worker(){while(cursor<universe.length){
      const p=universe[cursor++];
      if(signal.aborted)throw new DOMException('Aborted','AbortError');
      const t=tickers.get(p.symbol)||{},row=initial.get(p.symbol);
      const warnings=[];
      const shortlisted=passes(row,f,false,exchangeNow());
      if(shortlisted||watch.has(p.symbol)){
        try{row.spread=null;const b=await api.request('orderbook',{category,symbol:p.symbol,limit:'200'},signal);Object.assign(row,bookMetrics(b.result,band,order));}catch(e){if(signal.aborted||api.blockedUntil>Date.now()||e.rateLimited)throw e;warnings.push('Book: '+e.message);}
      }
      if(passes(row,f,true,exchangeNow())||watch.has(p.symbol)){
      const histories={};let candleFailure=false;
      for(const frame of new Set(['1m','5m',timeframe])){
        try{histories[frame]=await api.candles(p.symbol,category,frame,cutoff,signal,frame==='1m');}
        catch(e){if(signal.aborted||api.blockedUntil>Date.now()||e.rateLimited)throw e;candleFailure=true;warnings.push(frame+' candles: '+e.message);}
      }
      if(candleFailure)failed++;
      if(histories['1m'])Object.assign(row,returns(histories['1m'],cutoff),vwap(histories['1m'],cutoff));
      if(histories['5m'])row.rvol=rvol(histories['5m'],cutoff);
      if(histories[timeframe])Object.assign(row,indicators(histories[timeframe],timeframe,cutoff));
      const missing=['change1','change5','change15','rvol','rsi','macd','atr','vwap'].filter(key=>!Number.isFinite(row[key]));
      if(missing.length)warnings.push('Incomplete/zero-baseline history: '+missing.join(', '));
      }
      if(passes(row,f,true,exchangeNow())||watch.has(p.symbol)){
        if(category==='linear'){
          Object.assign(row,{funding:num(t.fundingRate)==null?null:Number(t.fundingRate)*100,fundingHours:num(p.fundingInterval)==null?null:Number(p.fundingInterval)/60,nextFunding:num(t.nextFundingTime)});
          if(needOI)try{const oi=await api.request('open-interest',{category,symbol:p.symbol,intervalTime:'5min',endTime:String(cutoff),limit:'10'},signal);Object.assign(row,oiChanges(oi.result?.list||[],cutoff));}catch(e){if(signal.aborted||api.blockedUntil>Date.now()||e.rateLimited)throw e;warnings.push('OI: '+e.message);}
        }
      }
      row.warning=warnings.join('; ');next.push(row);processed++;
      if(warnings.length)errors.push(p.symbol+': '+row.warning);
      $('status').textContent=`Scanning ${category} · ${processed}/${total} · ${failed} candle failures`;
    }
    }
    let workerError=null;
    await Promise.allSettled(Array.from({length:Math.min(4,total)},()=>worker().catch(error=>{workerError??=error;controller.abort();})));
    if(workerError)throw workerError;
    if(signal.aborted)return;
    const publishedAt=Date.now(),screenedAt=exchangeNow();
    for(const row of next){row.exclusions=screeningExclusions(row,f,{now:screenedAt});row.eligible=row.exclusions.length===0;row.screenStatus=row.eligible?'Pass':'Excluded: '+row.exclusions.join('; ');}
    const capUnavailable=capCandidates.filter(p=>!capRows.get(p.symbol)?.marketCap).length;
    rows=next;asOf=cutoff;quoteTime=num(tickerData.time);scanFrame=timeframe;lastSuccess=publishedAt;lastSuccessMono=performance.now();snapshotAge=Math.max(0,screenedAt-Math.min(cutoff,quoteTime??cutoff));snapshotScreen={...f,band};scanFailed=false;coverage=`${((performance.now()-started)/1000).toFixed(1)}s | ${processed}/${total} candidates checked · ${source.length-qualified} excluded before books (${capUnavailable} cap unavailable) · ${failed} candle failures · ${rows.filter(r=>r.eligible).length} matches`;
    updateStreams();
  }catch(e){scanFailed=true;if(!paused)errors.push('Scan failed; previous snapshot retained: '+e.message);else errors.push('Scan paused; previous snapshot retained.');}
  finally{finishScan();}
}
function display(row,key){
  const v=row[key];
  if(['bidDepth','askDepth'].includes(key))return v?`${v.complete?'':'≥ '}${v.amount.toLocaleString('en-US',{maximumFractionDigits:2})}`:'Unavailable';
  if(['buySlip','sellSlip'].includes(key))return v?.insufficient?'Insufficient depth':v?.value!=null?v.value.toLocaleString('en-US',{maximumSignificantDigits:5})+'%':'Unavailable';
  if(['oiTime','nextFunding','bookTime','capTime'].includes(key))return v>0?new Date(v).toISOString():'Unavailable';
  if(key==='symbol')return esc(v)+(watch.has(v)?' · pinned':'');
  if(['screenStatus','capId'].includes(key))return esc(v??'Unavailable');
  if(!Number.isFinite(v))return ['flow','longLiq','shortLiq'].includes(key)&&monitored.has(row.symbol)?'Warming up / unavailable':'Unavailable';
  if(key==='rvol')return v.toFixed(2)+'×';
  if(key==='spread')return v===0?'0':v.toLocaleString('en-US',{maximumSignificantDigits:5});
  return v.toLocaleString('en-US',{maximumFractionDigits:['price','macd','signal','histogram','vwap'].includes(key)?8:3});
}
function visible(){return columns.filter(c=>selected.has(c[0])&&(!c[4]||market==='linear'));}
function streamRows(){return rows.map(r=>({...r,...(monitored.has(r.symbol)?stream.metrics(r.symbol):{flow:null,longLiq:null,shortLiq:null})}));}
function view(){
  const search=$('search').value.trim().toUpperCase();
  const value=r=>typeof r[sort]==='object'?r[sort]?.amount??r[sort]?.value:r[sort];
  return streamRows().filter(r=>(r.eligible||watch.has(r.symbol))&&r.symbol.includes(search)).sort((a,b)=>{
    const pin=Number(watch.has(b.symbol))-Number(watch.has(a.symbol));if(pin)return pin;
    const x=value(a),y=value(b);if(x==null)return y==null?0:1;if(y==null)return -1;
    return typeof x==='string'?direction*x.localeCompare(y):direction*(x-y);
  });
}
function render(){
  const snapshotElapsedAge=lastSuccessMono===null?null:Math.max(0,snapshotAge+performance.now()-lastSuccessMono);
  const cols=visible();
  $('head').innerHTML='<tr>'+cols.map(([key,label,tip])=>`<th title="${esc(tip)}"><button data-sort="${key}">${label}${sort===key?(direction===1?' ↑':' ↓'):''}</button></th>`).join('')+'<th>Watch</th><th>Chart</th></tr>';
  $('rows').innerHTML=view().map(r=>`<tr class="${watch.has(r.symbol)?'pinned ':''}${r.eligible?'':'excluded'}" title="${esc([r.screenStatus,r.warning].filter(Boolean).join('; '))}">`+cols.map(([key])=>`<td${key==='screenStatus'?' class="screen-status"':''}>${display(r,key)}</td>`).join('')+`<td><button data-pin="${r.symbol}" aria-label="${watch.has(r.symbol)?'Unpin':'Pin'} ${r.symbol}">${watch.has(r.symbol)?'★':'☆'}</button></td><td><a href="${chart(r.symbol,market,scanFrame)}" target="_blank" rel="noopener">Chart ↗</a></td></tr>`).join('')||`<tr><td colspan="${cols.length+2}">No matching pairs. All four checks require valid data. Scan the market or adjust thresholds for the next scan.</td></tr>`;
  if(!running)$('status').textContent=`${paused?'Paused':scanFailed?'Scan failed · previous snapshot':lastSuccess?'Snapshot ready':'Ready'} · ${coverage||'No completed scan'} · last successful update ${lastSuccess?new Date(lastSuccess).toLocaleString():'never'}${lastSuccessMono!==null&&snapshotAge+performance.now()-lastSuccessMono>120000?' · STALE DATA (>2m)':''}`;
  const staleStream=stream.socket?.readyState===1&&stream.lastMessageAt!=null&&Date.now()-stream.lastMessageAt>45000;
  const streamStatus=staleStream?'Stale stream · awaiting reconnection':stream.covered()?'Connected · full rolling 5m coverage':stream.status;
  $('streamStatus').textContent=`${streamStatus} · ${monitored.size} selected for monitoring (maximum 50, watched first) · ${$('trades').checked?'trade flow enabled':'trade flow disabled'} · rolling 5m windows`;
  $('context').textContent=`Bybit.com · ${market==='spot'?'Spot USDT':'USDT perpetual'} · indicators ${scanFrame} · completed-candle cutoff ${asOf?new Date(asOf).toISOString():'awaiting scan'} · ticker snapshot ${quoteTime?new Date(quoteTime).toISOString():'unavailable'}. ${snapshotElapsedAge==null?'':`Displayed snapshot age ${Math.floor(snapshotElapsedAge/1000)}s${snapshotElapsedAge>120000?' · STALE DATA (>2m)':''}. `}Settings apply on next scan. Monitoring runs only while this application is running.`;
  $('screenContext').textContent=snapshotScreen?`Snapshot checks: cap ≥ $${snapshotScreen.minMarketCap.toLocaleString('en-US')} USD · turnover ≥ ${snapshotScreen.minVolume.toLocaleString('en-US')} USDT/24h · spread ≤ ${snapshotScreen.maxSpread}% · each book side ≥ ${snapshotScreen.minDepth.toLocaleString('en-US')} USDT within ${snapshotScreen.band}%. Market caps: CoinGecko, at most 15 minutes old when checked. Pass describes the scan snapshot.`:'All four checks are required. Market caps come from CoinGecko; unknown, ambiguous or stale assets are excluded.';
  $('errors').textContent=[storageWarning,...errors.slice(0,12),...(errors.length>12?[`${errors.length-12} additional pair errors; inspect row tooltips.`]:[])].filter(Boolean).join('\n');
  if(isScalping()){
    $('status').textContent=running?'Starting scalping monitor…':scalp?.active?'Scalping monitor running · live quotes and expiring signals':paused?'Paused':'Ready · press Scan market to begin';
    $('context').textContent='Bybit.com · '+(market==='spot'?'Spot · long setups only':'USDT perpetuals · long and short setups')+' · maximum 50 live markets · universe refresh 60s · setup checks 5s · only while this page is open.';
  }
}
$('controls').onsubmit=e=>{e.preventDefault();scan();};
$('controls').onchange=()=>{save();};
$('workflow').onchange=()=>{stop();paused=false;$('pause').textContent='Pause';applyWorkflow();render();};
$('market').onchange=()=>{
  stop();market=$('market').value;
  // Abort is asynchronous: wait for the prior scan to settle before allowing another.
  rows=[];watch.clear();lastSuccess=null;lastSuccessMono=null;snapshotAge=0;asOf=null;quoteTime=null;coverage='';errors=[];snapshotScreen=null;scanFailed=false;restore();scalp?.setMarket(market);paused=false;$('pause').textContent='Pause';render();
};
$('pause').onclick=()=>{if(paused){paused=false;$('pause').textContent='Pause';if(running)restartRequested=true;else scan();}else stop();};
$('search').oninput=render;
$('columns').onchange=e=>{const id=e.target.dataset.column;if(!id)return;e.target.checked?selected.add(id):selected.delete(id);save();render();};
$('head').onclick=e=>{const key=e.target.closest('[data-sort]')?.dataset.sort;if(!key)return;direction=sort===key?-direction:1;sort=key;render();};
$('rows').onclick=e=>{const s=e.target.closest('[data-pin]')?.dataset.pin;if(!s)return;watch.has(s)?watch.delete(s):watch.add(s);save();if(!running)updateStreams();render();};
$('export').onclick=()=>{
  const cols=visible();const fields=['exchange','market','timeframe','candleCutoff','tickerTimestamp',...cols.map(c=>c[0]),'marketCapSource','marketCapSourceTimestamp','matchedAssetId','minMarketCapUSD','minTurnoverUSDT','maxSpreadPct','minDepthUSDT','depthBandPct','screenTurnoverUSDT','screenSpreadPct','screenBidDepthUSDT','screenAskDepthUSDT','screenBookTimestamp','screenBidDepthComplete','screenAskDepthComplete','pinned','warning'];
  const cell=v=>'"'+String(v??'').replace(/"/g,'""')+'"';
  const data=[fields,...view().map(r=>['Bybit.com',market,scanFrame,asOf?new Date(asOf).toISOString():'',r.quoteTime?new Date(r.quoteTime).toISOString():'',...cols.map(([k])=>r[k]!=null&&typeof r[k]==='object'?display(r,k):r[k]??''),'CoinGecko',r.capTime?new Date(r.capTime).toISOString():'',r.capId??'',snapshotScreen?.minMarketCap,snapshotScreen?.minVolume,snapshotScreen?.maxSpread,snapshotScreen?.minDepth,snapshotScreen?.band,r.volume,r.spread,r.bidDepth?.amount,r.askDepth?.amount,r.bookTime?new Date(r.bookTime).toISOString():'',r.bidDepth?.complete,r.askDepth?.complete,watch.has(r.symbol),r.warning])].map(r=>r.map(cell).join(',')).join('\r\n');
  const url=URL.createObjectURL(new Blob([data],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download=`bybit-${market}-${Date.now()}.csv`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
};
window.addEventListener('pagehide',stop);
restore();applyWorkflow();render();setInterval(render,5000);
