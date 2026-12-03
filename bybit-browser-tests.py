"""Deterministic public-data integration tests; no credentials or trading APIs."""
import argparse, json, math, tempfile, time
parser=argparse.ArgumentParser()
parser.add_argument("--base-url", default="http://127.0.0.1:8080")
args=parser.parse_args()
from urllib.parse import urlparse, parse_qs
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

NOW=int(time.time()*1000)//300000*300000+60000
calls=[]
fail=False
def route_api(route):
    u=urlparse(route.request.url);q=parse_qs(u.query);path=u.path
    calls.append((path,q))
    category=q.get('category',['spot'])[0]
    if fail:
        route.fulfill(status=503,body='Unavailable');return
    result={'category':category}
    if path.endswith('/time'):result={'timeSecond':str(NOW//1000)}
    elif path.endswith('instruments-info'):
        result['list']=[{'symbol':s+'USDT','baseCoin':s,'quoteCoin':'USDT','status':'Trading',**({'settleCoin':'USDT','contractType':'LinearPerpetual','fundingInterval':'480'} if category=='linear' else {})} for s in ['BTC','ETH']]
    elif path.endswith('tickers'):
        result['list']=[{'symbol':s+'USDT','lastPrice':'110','turnover24h':'10000000','bid1Price':'109.9','ask1Price':'110.1','fundingRate':'0.0001','nextFundingTime':str(NOW+3600000)} for s in ['BTC','ETH']]
    elif path.endswith('kline'):
        interval=q['interval'][0]
        step=int(interval)*60000 if interval.isdigit() else {'D':86400000,'W':604800000}[interval]
        offset=4*86400000 if interval=='W' else 0
        end=int(q['end'][0]);last=(end+1-offset)//step*step+offset-step
        result['list']=[]
        for i in range(int(q['limit'][0])):
            t=last-i*step;c=100+((t//step)%30)*.1
            result['list'].append([str(t),str(c),str(c+1),str(c-1),str(c),'10','1000'])
    elif path.endswith('orderbook'):
        result.update({'b':[['109.9','100'],['109','100']],'a':[['110.1','100'],['111','100']],'ts':NOW})
    elif path.endswith('open-interest'):
        cutoff=NOW//300000*300000;result['list']=[{'timestamp':str(cutoff-i*300000),'openInterest':str(100-i)} for i in range(10)]
    else:raise AssertionError(path)
    route.fulfill(json={'retCode':0,'result':result,'time':NOW})

with sync_playwright() as p:
    browser=p.chromium.launch(headless=True)
    page=browser.new_page(viewport={'width':1500,'height':1000},accept_downloads=True)
    errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
    page.route('https://api.bybit.com/**',route_api)
    page.goto(args.base_url);page.wait_for_load_state('networkidle')
    expect(page.get_by_role('tab')).to_have_count(0)
    expect(page.locator('iframe')).to_have_count(0)
    expect(page.get_by_role('heading',name='Bybit.')).to_be_visible()
    app=page
    app.locator('#workflow').select_option('snapshot')
    app.locator('#snapshotOptions').evaluate('e=>e.open=true')
    expect(app.locator('#market')).to_have_value('spot')
    app.locator('#refresh').fill('0');app.locator('#scan').click()
    expect(app.locator('#status')).to_contain_text('Snapshot ready',timeout=20000)
    expect(app.locator('#rows tr')).to_have_count(2)
    assert not any(path.endswith('open-interest') for path,q in calls)
    assert not any(path.endswith('orderbook') for path,q in calls), 'Hidden depth must not fetch books'
    before=len(calls)
    app.locator('#scan').click()
    expect(app.locator('#status')).to_contain_text('Snapshot ready',timeout=20000)
    assert not any(path.endswith('kline') for path,q in calls[before:]), 'Same-cutoff refresh should reuse candles'
    app.locator('#filters').evaluate("e=>e.closest('details').open=true")
    app.locator('#minDepth').fill('1')
    app.locator('#scan').click()
    expect(app.locator('#status')).to_contain_text('Snapshot ready',timeout=20000)
    assert any(path.endswith('orderbook') for path,q in calls[before:]), 'Depth filter must still fetch books'
    app.locator('#minDepth').fill('')
    assert 'Funding' not in app.locator('#head').inner_text()
    app.get_by_role('button',name='Pin BTCUSDT',exact=True).click()
    app.locator('#filters').evaluate("e=>e.closest('details').open=true")
    app.locator('#minRvol').fill('1.5');app.locator('#minRvol').dispatch_event('change')
    app.locator('#market').select_option('linear')
    expect(app.locator('#minRvol')).to_have_value('')
    app.locator('#refresh').fill('0');app.locator('#scan').click()
    expect(app.locator('#status')).to_contain_text('Snapshot ready',timeout=20000)
    app.locator('#columns').evaluate("e=>e.closest('details').open=true")
    assert not any(path.endswith('open-interest') for path,q in calls), 'Hidden OI must not fetch history'
    app.locator('[data-column="oi5"]').check()
    expect(app.locator('#head')).to_contain_text('OI 5m')
    app.locator('#scan').click()
    expect(app.locator('#status')).to_contain_text('Snapshot ready',timeout=20000)
    assert any(path.endswith('open-interest') and q['category']==['linear'] for path,q in calls)
    assert '.P' in app.locator('#rows a').first.get_attribute('href')
    expect(app.get_by_role('button',name='Pin BTCUSDT',exact=True)).to_be_visible()
    app.locator('#pause').click();expect(app.locator('#status')).to_contain_text('Paused')
    with page.expect_download() as dl:app.locator('#export').click()
    assert 'linear' in dl.value.suggested_filename
    app.locator('#market').select_option('spot');expect(app.locator('#minRvol')).to_have_value('1.5')
    app.locator('#minRvol').fill('');app.locator('#minRvol').dispatch_event('change');app.locator('#scan').click()
    expect(app.locator('#status')).to_contain_text('Snapshot ready',timeout=20000)
    expect(app.get_by_role('button',name='Unpin BTCUSDT',exact=True)).to_be_visible()
    fail=True;app.locator('#scan').click();expect(app.locator('#errors')).to_contain_text('503',timeout=10000)
    expect(app.locator('#rows tr')).to_have_count(2)
    fail=False
    page.screenshot(path=str(Path(tempfile.mkdtemp(prefix='bybit-browser-'))/'scanner.png'),full_page=True)
    page.reload();app=page
    app.locator('#workflow').select_option('snapshot')
    app.locator('#snapshotOptions').evaluate('e=>e.open=true')
    stored=page.evaluate("JSON.parse(localStorage.getItem('range-bybit-v2:spot'))")
    assert stored['watch']==['BTCUSDT']
    app.locator('#scan').click();expect(app.locator('#status')).to_contain_text('Snapshot ready',timeout=20000)
    app.locator('#pause').click();expect(app.locator('#status')).to_contain_text('Paused')
    app.locator('#refresh').fill('5');app.locator('#pause').click()
    expect(app.locator('#status')).to_contain_text('Snapshot ready',timeout=20000)
    before=sum(path.endswith('/time') for path,q in calls)
    page.wait_for_timeout(8000)
    assert sum(path.endswith('/time') for path,q in calls)>before,'Automatic refresh did not run'
    app.locator('#pause').click()
    expect(app.locator('#status')).to_contain_text('Paused',timeout=10000)
    stopped=len(calls);page.wait_for_timeout(5500);assert len(calls)==stopped,'Paused scanner kept fetching'
    app.locator('#refresh').fill('0')
    for timeframe,interval in [('30m','30'),('4h','240'),('1d','D'),('1w','W')]:
        app.locator('#timeframe').select_option(timeframe);app.locator('#scan').click()
        expect(app.locator('#status')).to_contain_text('Snapshot ready',timeout=20000)
        expect(app.locator('#context')).to_contain_text('indicators '+timeframe)
        assert 'interval='+interval in app.locator('#rows a').first.get_attribute('href')
    app.locator('#pause').click()
    page.set_viewport_size({'width':390,'height':844})
    assert app.locator('body').evaluate('e=>e.scrollWidth')<=390
    assert not errors,errors
    browser.close()
print('Passed: direct Bybit startup without tabs, spot/perpetual isolation, scan coverage, columns, OI routing, futures links, watch persistence, CSV, failure retention and pause/resume.')
