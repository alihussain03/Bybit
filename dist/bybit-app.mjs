import { PublicAPI } from './bybit-api.mjs';
import { num, storageKey, returns, rvol, indicators, vwap, spread, bookMetrics, oiChanges, passes, chart } from './bybit-metrics.mjs';
import { MarketStream } from './bybit-stream.mjs';
import { ScalpController } from './scalp-app.mjs';
const $=id=>document.getElementById(id), api=new PublicAPI();
const esc=v=>String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const filters={min1:'Minimum 1m %',max1:'Maximum 1m %',min5:'Minimum 5m %',max5:'Maximum 5m %',min15:'Minimum 15m %',max15:'Maximum 15m %',minRvol:'Minimum RVOL ×',minVolume:'Minimum 24h volume USDT',atrMin:'Minimum ATR %',atrMax:'Maximum ATR %',maxSpread:'Maximum spread %',minDepth:'Minimum depth each side USDT',rsiMin:'Minimum RSI',rsiMax:'Maximum RSI',macdMin:'Minimum MACD',macdMax:'Maximum MACD'};
$('filters').innerHTML=Object.entries(filters).map(([id,label])=>`<label>${label}<input id="${id}" type="number" step="any" placeholder="No restriction" ${/^(minRvol|minVolume|atr|maxSpread|minDepth|rsi)/.test(id)?'min="0"':''} ${id.startsWith('rsi')?'max="100"':''}></label>`).join('');
const columns=[
 ['symbol','Pair','Active USDT pair; market shown above'],['price','Price','Live ticker snapshot; not the completed candle close'],
 ['change1','1m %','Completed 1m close / close 1 minute earlier − 1'],['change5','5m %','Completed 1m close / close 5 minutes earlier − 1'],['change15','15m %','Completed 1m close / close 15 minutes earlier − 1'],
 ['rvol','RVOL','Latest completed 5m base volume / mean of preceding 20 completed 5m volumes; measured bar excluded'],['atr','ATR %','Wilder ATR(14) / completed close × 100 on selected timeframe'],['spread','Spread %','(ask − bid) / midpoint × 100; quote snapshot'],
 ['vwapDistance','VWAP distance %','Signed distance of completed 1m close from daily VWAP; 00:00 UTC; HLC3 weighted by base volume'],['rsi','RSI','Wilder RSI(14) on completed candles'],['macd','MACD','EMA12 − EMA26 in USDT price units'],['volume','24h USDT volume','Rolling 24h turnover from ticker'],
 ['signal','Signal','MACD signal EMA(9) in USDT price units',true],['histogram','Histogram','MACD − signal in USDT price units',true],['vwap','Daily VWAP','00:00 UTC session; completed 1m HLC3 weighted by base volume',true],
 ['bidDepth','Bid depth USDT','Bid price × quantity within band; ≥ means returned depth does not cover whole band',true],['askDepth','Ask depth USDT','Ask price × quantity within band; ≥ means returned depth does not cover whole band',true],
 ['buySlip','Buy slippage %','Snapshot execution average vs midpoint; includes spread, excludes fees; limited returned depth',true],['sellSlip','Sell slippage %','Target USDT proceeds; snapshot execution average vs midpoint; insufficient depth is flagged',true],['bookTime','Book timestamp','Exchange order book snapshot time',true],
 ['flow','Trade flow 5m %','Executed taker (buy USDT − sell USDT) / total × 100; full rolling 5m stream coverage required',true],
 ['oi','OI (base coin)','Historical total outstanding positions in base-coin units, sum of both sides',true,true],['oi5','OI 5m %','Change in base-coin OI using exact 5m historical samples',true,true],['oi15','OI 15m %','Change in base-coin OI using exact 15m historical samples',true,true],['oiTime','OI sample time','Exchange timestamp of historical OI sample',true,true],
 ['funding','Funding %','Ticker funding rate × 100',true,true],['fundingHours','Funding interval h','Instrument funding interval minutes / 60',true,true],['nextFunding','Next funding','Exchange next funding timestamp',true,true],['longLiq','Long liquidations 5m (events)','allLiquidation Buy = long liquidated; rolling 5m event count',true,true],['shortLiq','Short liquidations 5m (events)','allLiquidation Sell = short liquidated; rolling 5m event count',true,true]
];
let market='spot', rows=[], watch=new Set(), selected=new Set(), running=false, paused=false, controller=null,timer=null,lastSuccess=null,asOf=null,quoteTime=null,scanFrame='5m',coverage='',errors=[],sort='volume',direction=-1,monitored=new Set(),storageWarning='';
const settingsIds=['timeframe','universe','top','refresh','band','order','trades',...Object.keys(filters)];
let streamRenderTimer=null;
let scalp=null,restartRequested=false;
const isScalping=()=>$('workflow').value==='scalp';
const getScalper=()=>scalp||(scalp=new ScalpController({api,market}));
function applyWorkflow(){
  $('scalpPanel').hidden=!isScalping();$('snapshotPanel').hidden=isScalping();$('snapshotOptions').hidden=isScalping();
  $('streamStatus').hidden=isScalping();$('export').hidden=isScalping();
  if(isScalping())getScalper().render();
}
const stream=new MarketStream({changed:()=>{
  if(streamRenderTimer!==null)return;
  streamRenderTimer=setTimeout(()=>{streamRenderTimer=null;render();},250);
}});
function save(){try{localStorage.setItem(storageKey(market),JSON.stringify({values:Object.fromEntries(settingsIds.map(id=>[id,$(id).type==='checkbox'?$(id).checked:$(id).value])),watch:[...watch],columns:[...selected]}));}catch{storageWarning='Local settings could not be saved.';}}
function restore(){
  let p={};try{p=JSON.parse(localStorage.getItem(storageKey(market))||'{}')||{};}catch{storageWarning='Saved settings unavailable.';}
  const defaults={timeframe:'5m',universe:'top',top:'50',refresh:'60',band:'0.5',order:'',trades:false};
  for(const id of settingsIds){const value=p.values?.[id]??defaults[id]??'';if($(id).type==='checkbox')$(id).checked=!!value;else $(id).value=value;}
  watch=new Set(Array.isArray(p.watch)?p.watch.filter(s=>/^[A-Z0-9]+USDT$/.test(s)):[]);
  selected=new Set(Array.isArray(p.columns)?p.columns:columns.filter(c=>!c[3]).map(c=>c[0]));
  chooser();
}
function chooser(){ $('columns').innerHTML=columns.filter(c=>!c[4]||market==='linear').map(([id,label])=>`<label><input type="checkbox" data-column="${id}" ${selected.has(id)?'checked':''}> ${label}</label>`).join(''); }
function bounds(){return Object.fromEntries(Object.keys(filters).map(id=>[id,num($(id).value)]));}
function validate(){if(Number($('refresh').value)>0&&Number($('refresh').value)<5)throw Error('Refresh must be 0 (manual) or at least 5 seconds.');for(const [a,b]of [['min1','max1'],['min5','max5'],['min15','max15'],['atrMin','atrMax'],['rsiMin','rsiMax'],['macdMin','macdMax']])if($(a).value!==''&&$(b).value!==''&&num($(a).value)>num($(b).value))throw Error(`${filters[a]} must not exceed ${filters[b]}`);}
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
  const needBooks=f.minDepth!=null||order>0||['bidDepth','askDepth','buySlip','sellSlip','bookTime'].some(key=>selected.has(key));
  const needOI=category==='linear'&&['oi','oi5','oi15','oiTime'].some(key=>selected.has(key));
  const started=performance.now();
  errors=[];let processed=0,failed=0,noHistory=0,total=0;
  try{
    $('status').textContent='Connecting to Bybit.com…';
    const time=await api.request('time',{},signal);const cutoff=num(time.result?.timeSecond)*1000;
    if(!(cutoff>0))throw Error('Invalid exchange time');
    const instruments=await api.instruments(category,signal);
    const tickerData=await api.request('tickers',{category},signal);
    if(tickerData.result?.category!==category||!Array.isArray(tickerData.result.list))throw Error('Invalid ticker response');
    const tickers=new Map(tickerData.result.list.map(t=>[t.symbol,t]));
    let universe=instruments;
    if(universeMode==='watch')universe=universe.filter(p=>watch.has(p.symbol));
    if(universeMode==='top'){
      if(instruments.some(p=>num(tickers.get(p.symbol)?.turnover24h)==null))throw Error('Incomplete turnover data: cannot rank top N. Select all pairs or retry.');
      universe=[...universe].sort((a,b)=>Number(tickers.get(b.symbol).turnover24h)-Number(tickers.get(a.symbol).turnover24h)).slice(0,topCount);
    }
    universe=[...new Map([...instruments.filter(p=>watch.has(p.symbol)),...universe].map(p=>[p.symbol,p])).values()];
    const missing=[...watch].filter(s=>!instruments.some(p=>p.symbol===s));
    if(missing.length)errors.push('Inactive/unavailable watched pairs: '+missing.join(', '));
    api.retainUniverse?.(category,universe.map(p=>p.symbol),[...new Set(['1m','5m',timeframe])]);
    total=universe.length;const next=[];
    let cursor=0;
    async function worker(){while(cursor<universe.length){
      const p=universe[cursor++];
      if(signal.aborted)throw new DOMException('Aborted','AbortError');
      const t=tickers.get(p.symbol)||{},row={symbol:p.symbol,base:p.baseCoin,price:num(t.lastPrice),volume:num(t.turnover24h),spread:spread(num(t.bid1Price),num(t.ask1Price)),quoteTime:num(tickerData.time),asOf:cutoff,timeframe};
      const warnings=[];
      const histories={};let candleFailure=false;
      for(const frame of new Set(['1m','5m',timeframe])){
        try{histories[frame]=await api.candles(p.symbol,category,frame,cutoff,signal,frame==='1m');}
        catch(e){if(signal.aborted||api.blockedUntil>Date.now()||e.rateLimited)throw e;candleFailure=true;warnings.push(frame+' candles: '+e.message);}
      }
      if(candleFailure)failed++;
      if(!Object.keys(histories).length)noHistory++;
      if(histories['1m'])Object.assign(row,returns(histories['1m'],cutoff),vwap(histories['1m'],cutoff));
      if(histories['5m'])row.rvol=rvol(histories['5m'],cutoff);
      if(histories[timeframe])Object.assign(row,indicators(histories[timeframe],timeframe,cutoff));
      const missing=['change1','change5','change15','rvol','rsi','macd','atr','vwap'].filter(key=>!Number.isFinite(row[key]));
      if(missing.length)warnings.push('Incomplete/zero-baseline history: '+missing.join(', '));
      // When a book is requested, its spread is authoritative for this scan.
      const shortlisted=passes(row,needBooks?{...f,maxSpread:null}:f,false);
      if(shortlisted||watch.has(p.symbol)){
        if(needBooks)try{row.spread=null;const b=await api.request('orderbook',{category,symbol:p.symbol,limit:'200'},signal);Object.assign(row,bookMetrics(b.result,band,order));}catch(e){if(signal.aborted||api.blockedUntil>Date.now()||e.rateLimited)throw e;warnings.push('Book: '+e.message);}
        if(category==='linear'){
          Object.assign(row,{funding:num(t.fundingRate)==null?null:Number(t.fundingRate)*100,fundingHours:num(p.fundingInterval)==null?null:Number(p.fundingInterval)/60,nextFunding:num(t.nextFundingTime)});
          if(needOI&&(watch.has(p.symbol)||passes(row,f,false)))try{const oi=await api.request('open-interest',{category,symbol:p.symbol,intervalTime:'5min',endTime:String(cutoff),limit:'10'},signal);Object.assign(row,oiChanges(oi.result?.list||[],cutoff));}catch(e){if(signal.aborted||api.blockedUntil>Date.now()||e.rateLimited)throw e;warnings.push('OI: '+e.message);}
        }
      }
      row.eligible=passes(row,f);row.warning=warnings.join('; ');next.push(row);processed++;
      if(warnings.length)errors.push(p.symbol+': '+row.warning);
      $('status').textContent=`Scanning ${category} · ${processed}/${total} · ${failed} candle failures`;
    }
    }
    let workerError=null;
    await Promise.allSettled(Array.from({length:Math.min(4,total)},()=>worker().catch(error=>{workerError??=error;controller.abort();})));
    if(workerError)throw workerError;
    if(signal.aborted)return;
    if(total>0&&noHistory===total)throw Error('All candle requests failed');
    rows=next;asOf=cutoff;quoteTime=num(tickerData.time);scanFrame=timeframe;lastSuccess=Date.now();coverage=`${((performance.now()-started)/1000).toFixed(1)}s | ${processed}/${total} processed · ${failed} candle failures · ${rows.filter(r=>r.eligible).length} matches`;
    updateStreams();
  }catch(e){if(!paused)errors.push('Scan failed; previous snapshot retained: '+e.message);else errors.push('Scan paused; previous snapshot retained.');}
  finally{finishScan();}
}
function display(row,key){
  const v=row[key];
  if(['bidDepth','askDepth'].includes(key))return v?`${v.complete?'':'≥ '}${v.amount.toLocaleString('en-US',{maximumFractionDigits:2})}`:'Unavailable';
  if(['buySlip','sellSlip'].includes(key))return v?.insufficient?'Insufficient depth':v?.value!=null?v.value.toLocaleString('en-US',{maximumSignificantDigits:5})+'%':'Unavailable';
  if(['oiTime','nextFunding','bookTime'].includes(key))return v>0?new Date(v).toISOString():'Unavailable';
  if(key==='symbol')return esc(v)+(watch.has(v)?' · pinned':'');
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
  const snapshotAge=lastSuccess?Math.max(0,Date.now()-Math.min(lastSuccess,asOf,quoteTime??lastSuccess)):null;
  const cols=visible();
  $('head').innerHTML='<tr>'+cols.map(([key,label,tip])=>`<th title="${esc(tip)}"><button data-sort="${key}">${label}${sort===key?(direction===1?' ↑':' ↓'):''}</button></th>`).join('')+'<th>Watch</th><th>Chart</th></tr>';
  $('rows').innerHTML=view().map(r=>`<tr class="${watch.has(r.symbol)?'pinned':''}" title="${esc(r.warning||'')}">`+cols.map(([key])=>`<td>${display(r,key)}</td>`).join('')+`<td><button data-pin="${r.symbol}" aria-label="${watch.has(r.symbol)?'Unpin':'Pin'} ${r.symbol}">${watch.has(r.symbol)?'★':'☆'}</button></td><td><a href="${chart(r.symbol,market,scanFrame)}" target="_blank" rel="noopener">Chart ↗</a></td></tr>`).join('')||`<tr><td colspan="${cols.length+2}">No matching pairs. Scan the market or adjust filters for the next scan.</td></tr>`;
  if(!running)$('status').textContent=`${paused?'Paused':lastSuccess?'Snapshot ready':'Ready'} · ${coverage||'No completed scan'} · last successful update ${lastSuccess?new Date(lastSuccess).toLocaleString():'never'}${lastSuccess&&Date.now()-Math.min(lastSuccess,asOf,quoteTime??lastSuccess)>120000?' · STALE DATA (>2m)':''}`;
  const staleStream=stream.socket?.readyState===1&&stream.lastMessageAt!=null&&Date.now()-stream.lastMessageAt>45000;
  const streamStatus=staleStream?'Stale stream · awaiting reconnection':stream.covered()?'Connected · full rolling 5m coverage':stream.status;
  $('streamStatus').textContent=`${streamStatus} · ${monitored.size} selected for monitoring (maximum 50, watched first) · ${$('trades').checked?'trade flow enabled':'trade flow disabled'} · rolling 5m windows`;
  $('context').textContent=`Bybit.com · ${market==='spot'?'Spot USDT':'USDT perpetual'} · indicators ${scanFrame} · completed-candle cutoff ${asOf?new Date(asOf).toISOString():'awaiting scan'} · ticker snapshot ${quoteTime?new Date(quoteTime).toISOString():'unavailable'}.${snapshotAge==null?'':` Displayed snapshot age ${Math.floor(snapshotAge/1000)}s${snapshotAge>120000?' · STALE DATA (>2m)':''}.`} Settings apply on next scan. Monitoring runs only while this application is running.`;
  $('errors').textContent=[storageWarning,...errors.slice(0,12),...(errors.length>12?[`${errors.length-12} additional pair errors; inspect row tooltips.`]:[])].filter(Boolean).join('\n');
  if(isScalping()){
    $('status').textContent=running?'Starting scalping monitor…':scalp?.active?'Scalping monitor running · live quotes and expiring paper alerts':paused?'Paused':'Ready · press Scan market to begin';
    $('context').textContent='Bybit.com · '+(market==='spot'?'Spot · long setups only':'USDT perpetuals · long and short setups')+' · maximum 50 live markets · universe refresh 60s · setup checks 5s · only while this page is open.';
  }
}
$('controls').onsubmit=e=>{e.preventDefault();scan();};
$('controls').onchange=()=>{save();};
$('workflow').onchange=()=>{stop();paused=false;$('pause').textContent='Pause';applyWorkflow();render();};
$('market').onchange=()=>{
  stop();market=$('market').value;
  // Abort is asynchronous: wait for the prior scan to settle before allowing another.
  rows=[];watch.clear();lastSuccess=null;asOf=null;quoteTime=null;coverage='';errors=[];restore();scalp?.setMarket(market);paused=false;$('pause').textContent='Pause';render();
};
$('pause').onclick=()=>{if(paused){paused=false;$('pause').textContent='Pause';if(running)restartRequested=true;else scan();}else stop();};
$('search').oninput=render;
$('columns').onchange=e=>{const id=e.target.dataset.column;if(!id)return;e.target.checked?selected.add(id):selected.delete(id);save();render();};
$('head').onclick=e=>{const key=e.target.closest('[data-sort]')?.dataset.sort;if(!key)return;direction=sort===key?-direction:1;sort=key;render();};
$('rows').onclick=e=>{const s=e.target.closest('[data-pin]')?.dataset.pin;if(!s)return;watch.has(s)?watch.delete(s):watch.add(s);save();if(!running)updateStreams();render();};
$('export').onclick=()=>{
  const cols=visible();const fields=['exchange','market','timeframe','candleCutoff','tickerTimestamp',...cols.map(c=>c[0]),'pinned','warning'];
  const cell=v=>'"'+String(v??'').replace(/"/g,'""')+'"';
  const data=[fields,...view().map(r=>['Bybit.com',market,scanFrame,asOf?new Date(asOf).toISOString():'',r.quoteTime?new Date(r.quoteTime).toISOString():'',...cols.map(([k])=>typeof r[k]==='object'?display(r,k):r[k]??''),watch.has(r.symbol),r.warning])].map(r=>r.map(cell).join(',')).join('\r\n');
  const url=URL.createObjectURL(new Blob([data],{type:'text/csv;charset=utf-8'}));const a=document.createElement('a');a.href=url;a.download=`bybit-${market}-${Date.now()}.csv`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
};
window.addEventListener('pagehide',stop);
restore();applyWorkflow();render();setInterval(render,5000);
