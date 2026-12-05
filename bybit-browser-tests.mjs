/** Deterministic public-data integration tests; no credentials or trading APIs. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const arg = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const baseURL = arg('--base-url', 'http://127.0.0.1:8080');
let playwright;
try { playwright = await import('playwright'); }
catch {
  // Codex's bundled Node keeps dependencies alongside its bin directory.
  const modulePath = process.env.PLAYWRIGHT_MODULE_PATH || resolve(dirname(process.execPath), '..', 'node_modules', 'playwright', 'index.mjs');
  playwright = await import(pathToFileURL(modulePath).href);
}
const { chromium } = playwright;
let browser;
const requestedChannel = arg('--browser-channel', process.env.PLAYWRIGHT_CHANNEL);
if (requestedChannel) browser = await chromium.launch({ headless: true, channel: requestedChannel });
else {
  try { browser = await chromium.launch({ headless: true }); }
  catch (original) {
    try { browser = await chromium.launch({ headless: true, channel: 'chrome' }); }
    catch { throw original; }
  }
}

const NOW = Math.floor(Date.now() / 1000) * 1000;
const assets = [
  { symbol: 'BTC', id: 'bitcoin', marketCap: 1e12, volume: 2e7 },
  { symbol: 'ETH', id: 'ethereum', marketCap: 5e11, volume: 1e7 },
  // Deliberately highest turnover: it must never crowd out a qualifying asset.
  { symbol: 'SOL', id: 'solana', marketCap: 1e8, volume: 5e7 },
];
const calls = [], errors = [];
const fixtures = { fail: false, candleFail: false, capMissing: false, bookFail: false, capFail: false };
const screenshots = await mkdtemp(join(tmpdir(), 'bybit-browser-'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function routeAPI(route) {
  const url = new URL(route.request().url()), path = url.pathname;
  const q = Object.fromEntries(url.searchParams);
  calls.push({ path, q });
  if (fixtures.fail) return route.fulfill({ status: 503, body: 'Unavailable' });
  if (fixtures.capFail && url.hostname === 'api.coingecko.com') return route.fulfill({ status: 503, body: 'Market-cap provider unavailable' });
  if (path.endsWith('/coins/list')) return route.fulfill({ json: assets.map(a => ({ id: a.id, symbol: a.symbol.toLowerCase(), name: a.symbol })) });
  if (path.endsWith('/coins/markets')) {
    assert.equal(q.vs_currency, 'usd');
    assert.ok(q.ids, 'Market caps must be requested by resolved asset IDs');
    return route.fulfill({ json: assets.filter(a => q.ids.split(',').includes(a.id)).map(a => ({
      id: a.id, symbol: a.symbol.toLowerCase(), market_cap: fixtures.capMissing && a.symbol === 'ETH' ? null : a.marketCap,
      circulating_supply: a.marketCap / 110, current_price: 110, last_updated: new Date(NOW).toISOString(),
    })) });
  }
  const category = q.category || 'spot';
  const result = { category };
  if (path.endsWith('/time')) result.timeSecond = String(NOW / 1000);
  else if (path.endsWith('/instruments-info')) result.list = assets.map(a => ({
    symbol: a.symbol + 'USDT', baseCoin: a.symbol, quoteCoin: 'USDT', status: 'Trading',
    ...(category === 'linear' ? { settleCoin: 'USDT', contractType: 'LinearPerpetual', fundingInterval: '480' } : {}),
  }));
  else if (path.endsWith('/tickers')) result.list = assets.map(a => ({
    symbol: a.symbol + 'USDT', lastPrice: '110', turnover24h: String(a.volume),
    bid1Price: '109.95', ask1Price: '110.05', fundingRate: '0.0001', nextFundingTime: String(NOW + 3600000),
  }));
  else if (path.endsWith('/kline')) {
    if (fixtures.candleFail) return route.fulfill({ status: 503, body: 'Candles unavailable' });
    const interval = q.interval, step = /^\d+$/.test(interval) ? Number(interval) * 60000 : { D: 86400000, W: 604800000 }[interval];
    const offset = interval === 'W' ? 4 * 86400000 : 0;
    const last = Math.floor((Number(q.end) + 1 - offset) / step) * step + offset - step;
    result.list = Array.from({ length: Number(q.limit) }, (_, i) => {
      const t = last - i * step, close = 100 + (Math.floor(t / step) % 30) * 0.1;
      return [String(t), String(close), String(close + 1), String(close - 1), String(close), '10', '1000'];
    });
  } else if (path.endsWith('/orderbook')) {
    if (fixtures.bookFail) return route.fulfill({ status: 503, body: 'Book unavailable' });
    Object.assign(result, { b: [['109.95', '10000'], ['109', '10000']], a: [['110.05', '10000'], ['111', '10000']], ts: NOW });
  } else if (path.endsWith('/open-interest')) {
    const cutoff = Math.floor(NOW / 300000) * 300000;
    result.list = Array.from({ length: 10 }, (_, i) => ({ timestamp: String(cutoff - i * 300000), openInterest: String(100 - i) }));
  } else throw Error('Unexpected API path: ' + path);
  return route.fulfill({ json: { retCode: 0, result, time: NOW } });
}

async function newPage(init) {
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 }, acceptDownloads: true });
  page.on('pageerror', error => errors.push(String(error)));
  await page.route('https://api.bybit.com/**', routeAPI);
  await page.route('https://api.coingecko.com/**', routeAPI);
  // Streams are optional display data; keep this suite completely offline.
  await page.routeWebSocket('wss://stream.bybit.com/**', socket => socket.close());
  if (init) await page.addInitScript(init);
  await page.goto(baseURL);
  await page.waitForFunction(() => document.querySelector('#minMarketCap')?.value);
  await page.locator('#refresh').fill('0');
  return page;
}
async function scan(page) {
  await page.locator('#scan').click();
  await page.waitForFunction(() => !document.querySelector('#scan').disabled && document.querySelector('#status').textContent.includes('Snapshot ready'), null, { timeout: 20000 });
}
async function setField(page, id, value) {
  const field = page.locator('#' + id);
  // Thresholds may be inside an initially collapsed settings section.
  await field.evaluate(e => { const details = e.closest('details'); if (details) details.open = true; });
  await field.fill(String(value));
  await field.dispatchEvent('change');
}
const text = (page, selector) => page.locator(selector).innerText();
const pairRows = page => page.locator('#rows tr').filter({ has: page.locator('[data-pin]') });
const pairRow = (page, symbol) => page.locator('#rows tr').filter({ has: page.locator(`[data-pin="${symbol}"]`) });

try {
  const page = await newPage();
  assert.equal(await page.getByRole('tab').count(), 0);
  assert.equal(await page.locator('iframe').count(), 0);
  assert.equal(await page.getByRole('heading', { name: 'Bybit.' }).count(), 1);
  assert.equal(await page.locator('#market').inputValue(), 'spot');
  for (const [id, value] of Object.entries({ minMarketCap: '250000000', minVolume: '10000000', maxSpread: '0.15', minDepth: '100000', band: '0.5' })) {
    assert.equal(await page.locator('#' + id).inputValue(), value, id + ' default');
  }
  assert.equal(await page.locator('#filters input').count(), 4, 'Only market cap and liquidity thresholds should remain');
  for (const id of ['minRvol', 'rsiMin', 'rsiMax', 'atrMin', 'atrMax', 'min1', 'max1', 'min5', 'max5', 'min15', 'max15', 'macdMin', 'macdMax']) {
    assert.equal(await page.locator('#' + id).count(), 0, 'Removed indicator filter: ' + id);
  }
  for (const column of ['marketCap', 'screenStatus']) {
    assert.equal(await page.locator(`[data-column="${column}"]`).isChecked(), true);
    assert.equal(await page.locator(`[data-column="${column}"]`).isDisabled(), true);
  }
  await page.locator('#columns').evaluate(e => { e.closest('details').open = true; });
  for (const column of ['bidDepth', 'askDepth', 'buySlip', 'sellSlip', 'bookTime']) {
    await page.locator(`[data-column="${column}"]`).uncheck();
  }
  await scan(page);
  assert.equal(await pairRows(page).count(), 2);
  assert.match(await text(page, '#head'), /Market cap/);
  assert.match(await text(page, '#rows'), /Pass/);
  assert.equal(await pairRow(page, 'SOLUSDT').count(), 0, 'Small-cap asset must be excluded despite highest turnover');
  assert.equal(calls.some(c => c.path.endsWith('/open-interest')), false);
  assert.equal(calls.filter(c => c.path.endsWith('/orderbook')).length, 2, 'Every qualifying pair needs a book even when depth columns are hidden');
  await page.screenshot({ path: join(screenshots, 'desktop.png'), fullPage: true });
  let before = calls.length;
  await scan(page);
  assert.equal(calls.slice(before).some(c => c.path.endsWith('/kline')), false, 'Same-cutoff refresh should reuse candles');
  assert.equal(calls.slice(before).filter(c => c.path.endsWith('/orderbook')).length, 2, 'Liquidity books must refresh each scan');

  await setField(page, 'top', 1);
  await scan(page);
  assert.equal(await pairRows(page).count(), 1);
  assert.equal(await pairRow(page, 'BTCUSDT').count(), 1, 'Market cap must be checked before top-N turnover ranking');
  await setField(page, 'top', 50);
  await scan(page);
  await page.getByRole('button', { name: 'Pin BTCUSDT', exact: true }).click();
  await setField(page, 'minMarketCap', 2e12);
  await scan(page);
  assert.equal(await pairRows(page).count(), 1, 'Only pinned excluded pair remains visible');
  assert.match(await pairRow(page, 'BTCUSDT').innerText(), /Excluded.*market.cap/i);
  await setField(page, 'minMarketCap', '');
  before = calls.length;
  await page.locator('#scan').click();
  await wait(300);
  assert.equal(calls.length, before, 'Empty mandatory threshold must prevent scanning');
  assert.equal(await page.locator('#minMarketCap').evaluate(e => e.checkValidity()), false);
  await setField(page, 'minMarketCap', 5e11);
  await page.locator('#market').selectOption('linear');
  assert.equal(await page.locator('#minMarketCap').inputValue(), '250000000', 'Market settings must be isolated');
  await page.locator('#refresh').fill('0');
  await scan(page);
  await page.locator('#columns').evaluate(e => { e.closest('details').open = true; });
  assert.equal(calls.some(c => c.path.endsWith('/open-interest')), false, 'Hidden OI must not fetch history');
  await page.locator('[data-column="oi5"]').check();
  await scan(page);
  assert.match(await text(page, '#head'), /OI 5m/);
  assert.equal(calls.some(c => c.path.endsWith('/open-interest') && c.q.category === 'linear'), true);
  assert.match(await page.locator('#rows a').first().getAttribute('href'), /\.P/);
  assert.equal(await page.getByRole('button', { name: 'Pin BTCUSDT', exact: true }).count(), 1);
  await page.locator('#pause').click();
  assert.match(await text(page, '#status'), /Paused/);
  const downloadPromise = page.waitForEvent('download');
  await page.locator('#export').click();
  const downloaded = await downloadPromise;
  assert.match(downloaded.suggestedFilename(), /linear/);
  const csv = await readFile(await downloaded.path(), 'utf8');
  for (const field of ['screenStatus', 'marketCapSourceTimestamp', 'matchedAssetId', 'minMarketCapUSD', 'screenTurnoverUSDT', 'screenSpreadPct', 'screenBidDepthUSDT', 'screenAskDepthUSDT']) assert.ok(csv.includes('"'+field+'"'), 'CSV audit field: '+field);
  await page.locator('#market').selectOption('spot');
  assert.equal(await page.locator('#minMarketCap').inputValue(), '500000000000');
  await setField(page, 'minMarketCap', 250000000);
  await scan(page);
  assert.equal(await page.getByRole('button', { name: 'Unpin BTCUSDT', exact: true }).count(), 1);
  fixtures.fail = true;
  await page.locator('#scan').click();
  await page.waitForFunction(() => document.querySelector('#errors').textContent.includes('503'));
  assert.equal(await pairRows(page).count(), 2, 'Failed API scan must retain prior snapshot');
  fixtures.fail = false;
  await page.screenshot({ path: join(screenshots, 'retained-snapshot.png'), fullPage: true });
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#minMarketCap')?.value);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('range-bybit-v3:spot')));
  assert.deepEqual(stored.watch, ['BTCUSDT']);
  await scan(page);
  await page.locator('#pause').click();
  await page.locator('#refresh').fill('5');
  await page.locator('#pause').click();
  await page.waitForFunction(() => !document.querySelector('#scan').disabled && document.querySelector('#status').textContent.includes('Snapshot ready'));
  before = calls.filter(c => c.path.endsWith('/time')).length;
  await page.waitForTimeout(8000);
  assert.ok(calls.filter(c => c.path.endsWith('/time')).length > before, 'Automatic refresh did not run');
  await page.locator('#pause').click();
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('Paused'));
  before = calls.length;
  await page.waitForTimeout(5500);
  assert.equal(calls.length, before, 'Paused scanner kept fetching');
  await page.locator('#refresh').fill('0');
  for (const [timeframe, interval] of [['30m', '30'], ['4h', '240'], ['1d', 'D'], ['1w', 'W']]) {
    await page.locator('#timeframe').selectOption(timeframe);
    await scan(page);
    assert.match(await text(page, '#context'), new RegExp('indicators ' + timeframe));
    assert.ok((await page.locator('#rows a').first().getAttribute('href')).includes('interval=' + interval));
  }
  await page.locator('#pause').click();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.locator('body').evaluate(e => e.scrollWidth <= 390), 'Mobile page should not overflow horizontally');
  await page.screenshot({ path: join(screenshots, 'mobile.png'), fullPage: true });
  await page.close();

  const migrated = await newPage(() => localStorage.setItem('range-bybit-v2:spot', JSON.stringify({
    values: { minRvol: '999', minVolume: '', minDepth: '', maxSpread: '', refresh: '0' }, watch: ['BTCUSDT'], columns: ['symbol', 'price'],
  })));
  assert.equal(await migrated.locator('#minMarketCap').inputValue(), '250000000');
  assert.equal(await migrated.locator('#minDepth').inputValue(), '100000', 'Legacy optional blank thresholds must migrate to mandatory defaults');
  assert.equal(await migrated.locator('[data-column="marketCap"]').isChecked(), true);
  await scan(migrated);
  assert.equal(await migrated.getByRole('button', { name: 'Unpin BTCUSDT', exact: true }).count(), 1);
  await migrated.close();

  fixtures.candleFail = true;
  const noCandles = await newPage();
  await scan(noCandles);
  assert.equal(await pairRows(noCandles).count(), 2, 'Indicator history failure must not invalidate liquidity/cap eligibility');
  assert.match(await text(noCandles, '#rows'), /Pass/);
  assert.match(await text(noCandles, '#errors'), /Candles/i);
  await noCandles.close();
  fixtures.candleFail = false;

  fixtures.capMissing = true;
  const missingCap = await newPage(() => localStorage.setItem('range-bybit-v3:spot', JSON.stringify({ watch: ['ETHUSDT'] })));
  await scan(missingCap);
  assert.equal(await pairRows(missingCap).count(), 2);
  assert.match(await pairRow(missingCap, 'ETHUSDT').innerText(), /Excluded.*market.cap/i);
  assert.match(await pairRow(missingCap, 'BTCUSDT').innerText(), /Pass/);
  await missingCap.close();
  fixtures.capMissing = false;

  fixtures.bookFail = true;
  const missingBook = await newPage(() => localStorage.setItem('range-bybit-v3:spot', JSON.stringify({ watch: ['BTCUSDT'] })));
  await scan(missingBook);
  assert.equal(await pairRows(missingBook).count(), 1);
  assert.match(await pairRow(missingBook, 'BTCUSDT').innerText(), /Excluded.*(book|depth)/i);
  await missingBook.close();
  fixtures.bookFail = false;

  const skewed = await newPage(() => { const realNow = Date.now; Date.now = () => realNow() + 2 * 3600000; });
  await scan(skewed);
  assert.equal(await pairRows(skewed).count(), 2, 'Local clock skew must not reject fresh exchange data');
  assert.doesNotMatch(await text(skewed, '#status'), /STALE DATA/);
  await skewed.close();

  const capOutage = await newPage();
  await scan(capOutage);
  const previousContext = await text(capOutage, '#screenContext');
  fixtures.capFail = true;
  await setField(capOutage, 'minMarketCap', 750000000000);
  // Expire the five-minute market cache without waiting or altering source time.
  await capOutage.evaluate(() => { const realNow = Date.now; Date.now = () => realNow() + 6 * 60000; });
  await capOutage.locator('#scan').click();
  await capOutage.waitForFunction(() => document.querySelector('#errors').textContent.includes('CoinGecko HTTP 503'));
  assert.equal(await pairRows(capOutage).count(), 2, 'Cap provider failure must preserve the previous snapshot');
  assert.equal(await text(capOutage, '#screenContext'), previousContext, 'Retained snapshot must keep its original thresholds');
  assert.match(await text(capOutage, '#status'), /Scan failed.*previous snapshot/);
  await capOutage.close();
  const coldOutage = await newPage();
  await coldOutage.locator('#scan').click();
  await coldOutage.waitForFunction(() => document.querySelector('#errors').textContent.includes('CoinGecko HTTP 503'));
  assert.equal(await pairRows(coldOutage).count(), 0, 'Provider outage must never publish an unfiltered first scan');
  await coldOutage.close();
  fixtures.capFail = false;
  assert.deepEqual(errors, [], 'Uncaught browser errors');
  console.log('Passed: cap/liquidity defaults, removed indicator filters, mandatory books, cap-before-top-N, pinned exclusions, invalid-input blocking, market isolation, OI routing, CSV evidence, retention, persistence, legacy migration, pause/resume, candle independence, unavailable cap/book rejection, local-clock skew, cap-provider outages and mobile layout.');
  console.log('Screenshots: ' + screenshots);
} finally {
  await browser.close();
}
