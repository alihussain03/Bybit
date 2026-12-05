// Optional integration test: npm install --no-save playwright && npx playwright install chromium
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const {chromium} = require(process.env.BYBIT_PLAYWRIGHT_PATH || 'playwright');
const {expect} = require((process.env.BYBIT_PLAYWRIGHT_PATH || 'playwright') + '/test');
const root = resolve('dist');
const server = createServer(async (req,res) => {
  try {
    const file = resolve(root, '.' + (req.url === '/' ? '/index.html' : req.url));
    if(!file.startsWith(root))throw Error('Invalid path');
    const content = await readFile(file);
    res.writeHead(200, {'Content-Type':({'.html':'text/html','.mjs':'text/javascript','.css':'text/css'})[extname(file)] || 'text/plain'});
    res.end(content);
  } catch {res.writeHead(404);res.end();}
});
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
let browser;
try {
  browser = await chromium.launch({headless:true, ...(process.env.BYBIT_CHROME_PATH ? {executablePath:process.env.BYBIT_CHROME_PATH} : {})});
  const page = await browser.newPage({viewport:{width:1440,height:1000},acceptDownloads:true});
  const errors=[],calls=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.clock.install({time:new Date('2026-12-04T12:00:00Z')});
  await page.addInitScript(() => {
    window.mockSockets=[];window.mockTradeId=0;
    window.WebSocket=class {
      constructor(url){this.url=url;this.readyState=0;this.topics=new Set();window.mockSockets.push(this);setTimeout(()=>{this.readyState=1;this.onopen?.();},0);}
      send(raw){const data=JSON.parse(raw);if(['subscribe','unsubscribe'].includes(data.op)){
        for(const topic of data.args)data.op==='subscribe'?this.topics.add(topic):this.topics.delete(topic);
        queueMicrotask(()=>this.onmessage?.({data:JSON.stringify({op:data.op,req_id:data.req_id,success:true})}));
      }else if(data.op==='ping')queueMicrotask(()=>this.onmessage?.({data:'{"op":"pong"}'}));}
      close(){this.readyState=3;this.onclose?.();}
    };
    window.emitMarket=(tradePrice=100.06,bid=100.05,ask=100.06)=>{
      const ts=Date.now();
      for(const socket of window.mockSockets.filter(s=>s.readyState===1))for(const topic of socket.topics){
        const symbol=topic.split('.').at(-1);
        const packet=topic.startsWith('tickers.')?{topic,type:'snapshot',ts,cs:ts,data:{symbol,lastPrice:String(tradePrice)}}:
          topic.startsWith('orderbook.')?{topic,type:'snapshot',ts,data:{s:symbol,u:ts,seq:ts,b:[[String(bid),'100']],a:[[String(ask),'100']]}}:
          {topic,type:'snapshot',ts,data:[{s:symbol,T:ts,S:'Buy',p:String(tradePrice),v:'300',i:String(++window.mockTradeId)}]};
        socket.onmessage?.({data:JSON.stringify(packet)});
      }
    };
  });
  await page.route('https://api.bybit.com/**',async route=>{
    const u=new URL(route.request().url()),q=u.searchParams,now=await page.evaluate(()=>Date.now()),category=q.get('category')||'spot';
    calls.push(u.pathname);let result={category};
    if(u.pathname.endsWith('/time'))result={timeNano:String(BigInt(now)*1000000n),timeSecond:String(Math.floor(now/1000))};
    else if(u.pathname.endsWith('/instruments-info'))result.list=['BTCUSDT','ETHUSDT','ILLIQUIDUSDT'].map(symbol=>({symbol,baseCoin:symbol.slice(0,-4),quoteCoin:'USDT',status:'Trading',...(category==='linear'?{settleCoin:'USDT',contractType:'LinearPerpetual'}:{})}));
    else if(u.pathname.endsWith('/tickers'))result.list=['BTCUSDT','ETHUSDT','ILLIQUIDUSDT'].map(symbol=>({symbol,lastPrice:'100.06',turnover24h:symbol==='ILLIQUIDUSDT'?'1':'50000000',bid1Price:'100.05',ask1Price:'100.06'}));
    else if(u.pathname.endsWith('/kline')){
      const step=Number(q.get('interval'))*60000,end=Number(q.get('end')),last=Math.floor((end+1)/step)*step-step;
      result.list=Array.from({length:Number(q.get('limit'))},(_,i)=>{
        const t=last-i*step,close=step===60000?(i===0?100.1:100):100.19-i*.01;
        return [String(t),String(close),String(step===60000&&i===0?100.11:close+.05),String(step===60000&&i===0?100:close-.05),String(close),String(step===60000&&i===0?30:10),'1000'];
      });
    }else if(u.pathname.endsWith('/orderbook')){
      const quantity=await page.locator('#workflow').inputValue()==='snapshot'?'10000':'100';
      Object.assign(result,{ts:now,b:[['100.05',quantity]],a:[['100.06',quantity]]});
    }
    else throw Error('Unexpected API request '+u.pathname);
    await route.fulfill({json:{retCode:0,result,time:now}});
  });
  await page.route('https://api.coingecko.com/**',async route=>{
    const list=[{id:'bitcoin',symbol:'btc'},{id:'ethereum',symbol:'eth'}];
    const now=await page.evaluate(()=>Date.now());
    await route.fulfill({json:route.request().url().includes('/coins/list')?list:list.map(c=>({...c,current_price:100.06,circulating_supply:1e9,market_cap:1e11,last_updated:new Date(now).toISOString()}))});
  });
  await page.goto('http://127.0.0.1:'+server.address().port);
  await expect(page.locator('#workflow')).toHaveValue('snapshot');
  await page.locator('#minMarketCap').fill('');
  await page.locator('#workflow').selectOption('scalp');
  await expect(page.locator('#minMarketCap')).toBeDisabled();
  await expect(page.locator('#scalpPanel')).toBeVisible();
  await expect(page.locator('#snapshotPanel')).toBeHidden();
  await expect(page.locator('#scalpRank')).toBeDisabled();
  await expect(page.locator('#scalpFee')).toHaveValue('');
  await expect(page.locator('#scalpHold')).toHaveCount(0);
  await page.locator('#scan').click();
  const tick=async(price=100.06,bid=100.05,ask=100.06)=>{
    await page.evaluate(([p,b,a])=>window.emitMarket(p,b,a),[price,bid,ask]);
    await page.clock.runFor(1000);
    await new Promise(resolve=>setTimeout(resolve,15));
  };
  for(let i=0;i<5;i++)await tick(99.95+i*.002);
  await expect(page.locator('#status')).toContainText('monitor running');
  await expect(page.locator('#scalpStatus')).toContainText('2 liquid pairs');
  await expect(page.locator('#scalpCandidates tr')).toHaveCount(2);
  await expect(page.locator('#scalpCandidates')).toContainText('WARMUP');
  await expect(page.locator('#scalpMessage')).toContainText('Live feed: Connected');
  await expect(page.locator('#scalpRank')).toBeEnabled();
  assert.equal(calls.some(path=>path.endsWith('/kline')),false,'No candle loads before live activity is ready');
  for(let i=5;i<70;i++)await tick(99.95);
  await expect(page.locator('#scalpFunnel')).toContainText('2 ready (60s)');
  await expect(page.locator('#scalpStatus')).toContainText('0 active candidates');
  await expect(page.locator('#scalpCandidates tr')).toHaveCount(2);
  await expect(page.locator('#scalpCandidates')).toContainText('Absolute observed move');
  assert.equal(calls.some(path=>path.endsWith('/kline')),false,'Quiet monitoring rows must not trigger setup requests');
  const socketCount=await page.evaluate(()=>window.mockSockets.length);
  await page.locator('#scalpRank').click();
  await expect(page.locator('#scalpFunnel')).toContainText('2 ready (60s)');
  assert.equal(await page.evaluate(()=>window.mockSockets.length),socketCount,'Ranking the table must preserve the live connection');
  for(let i=5;i<75;i++){
    await tick(99.95+i*.002);
    const open=await page.evaluate(()=>JSON.parse(localStorage.getItem('bybit-scalp-signals-v1')||'{}').records?.filter(r=>r.status==='active').length||0);
    if(open===2)break;
  }
  await expect(page.locator('#scalpAlerts')).toContainText('LONG BTCUSDT');
  await expect(page.locator('#scalpAlerts')).toContainText('LONG ETHUSDT');
  await expect(page.locator('#scalpCandidates tr')).toHaveCount(2);
  await expect(page.locator('#scalpCandidates tr.scalp-shortlisted')).toHaveCount(2);
  const before=await page.evaluate(()=>JSON.parse(localStorage.getItem('bybit-scalp-signals-v1')).records);
  assert.equal(before.filter(r=>r.status==='active').length,2);
  assert.ok(before.every(r=>r.checks.costsVerified===false&&r.checks.netRR===null&&r.checks.rewardRiskBeforeFees>=1.2));
  await expect(page.locator('#scalpAlerts')).toContainText('Fees unverified');
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.locator('body').evaluate(e=>e.scrollWidth<=390),'Active signal cards must not overflow on mobile');
  if(process.env.BYBIT_ACTIVE_SCREENSHOT_PATH)await page.locator('#scalpAlerts').screenshot({path:process.env.BYBIT_ACTIVE_SCREENSHOT_PATH});
  await page.setViewportSize({width:1440,height:1000});
  await tick(101,101,101.01);
  await expect(page.locator('#scalpJournalNote')).toContainText('2 locally retained signals');
  assert.ok((await page.evaluate(()=>JSON.parse(localStorage.getItem('bybit-scalp-signals-v1')).records)).every(r=>r.status==='withdrawn'&&!Object.hasOwn(r,'netPnlUSDT')&&!Object.hasOwn(r,'holdUntil')));
  const downloadPromise=page.waitForEvent('download');await page.locator('#scalpExportJSON').click();
  const download=await downloadPromise;assert.match(download.suggestedFilename(),/\.json$/);
  const exported=JSON.parse(await readFile(await download.path(),'utf8'));
  assert.equal(exported.mode,'signals');assert.equal(exported.records.length,2);assert.ok(exported.records[0].assumptions);
  await page.locator('#scalpCostSettings').evaluate(e=>e.open=true);
  await page.locator('#scalpFee').fill('0.02');
  await page.locator('#scalpFee').dispatchEvent('change');
  await page.locator('#pause').click();await expect(page.locator('#status')).toContainText('Paused');
  await page.reload();await page.locator('#workflow').selectOption('scalp');await expect(page.locator('#scalpJournalNote')).toContainText('2 locally retained signals');
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.locator('body').evaluate(e=>e.scrollWidth<=390),'Mobile page must not overflow horizontally');
  await page.screenshot({path:process.env.BYBIT_SCREENSHOT_PATH||resolve('scalp-browser-preview.png'),fullPage:true});
  await page.locator('#workflow').selectOption('snapshot');
  await expect(page.locator('#snapshotPanel')).toBeVisible();await expect(page.locator('#scalpPanel')).toBeHidden();
  await page.locator('#snapshotOptions').evaluate(e=>e.open=true);
  await page.locator('#refresh').fill('0');await page.locator('#scan').click();
  for(let i=0;i<15;i++)await tick();
  await expect(page.locator('#status')).toContainText('Snapshot ready');
  await expect(page.locator('#rows tr')).toHaveCount(2);
  await expect(page.locator('#rows')).not.toContainText('ILLIQUIDUSDT');
  await page.locator('#market').selectOption('linear');
  await page.locator('#workflow').selectOption('scalp');
  await expect(page.locator('#scalpFee')).toHaveValue('');
  await page.locator('#market').selectOption('spot');
  await expect(page.locator('#scalpFee')).toHaveValue('0.02');
  assert.deepEqual(errors,[]);
  console.log('Passed: actual browser discovery, live warmup, setup/depth gates, signals without fee input, target-level withdrawal without P&L, JSON export, reload persistence, mobile layout and snapshot mode.');
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
