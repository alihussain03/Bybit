import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as screening from './dist/liquidity-screen.mjs';
import { FixtureMarketCaps } from './test-market-caps.mjs';
import * as metrics from './dist/bybit-metrics.mjs';

const source=(await readFile('dist/bybit-app.mjs','utf8')).replace(/^import .*;\r?\n/gm,'');
function page({bid='99.9',ask='100.1',bookBid='99.99',bookAsk='100.01',bookError=false}={}) {
  const now=Date.parse('2026-11-24T01:00:00Z'),elements=new Map(),requests=[],subscriptions=[];
  const element=id=>{
    if(!elements.has(id))elements.set(id,{value:'',type:id==='trades'?'checkbox':'text',checked:false,
      innerHTML:'',textContent:'',reportValidity:()=>true});
    return elements.get(id);
  };
  class API {
    async instruments(){return [{symbol:'BTCUSDT',baseCoin:'BTC'}];}
    async candles(){return [];}
    async request(path){
      requests.push(path);
      if(path==='time')return {result:{timeSecond:String(now/1000)}};
      if(path==='tickers')return {time:now,result:{category:'spot',list:[{
        symbol:'BTCUSDT',lastPrice:'100',turnover24h:'10000000',bid1Price:bid,ask1Price:ask
      }]}};
      assert.equal(path,'orderbook');
      if(bookError)throw Error('Book unavailable');
      return {result:{b:[[bookBid,'10000'],['99','10000']],a:[[bookAsk,'10000'],['101','10000']],ts:now}};
    }
  }
  class Stream {
    start(_market,symbols){subscriptions.push([...symbols]);}
    stop(){}
    covered(){return false;}
    metrics(){return {flow:null,longLiq:null,shortLiq:null};}
  }
  const context=vm.createContext({...metrics, ...screening, MarketCaps:FixtureMarketCaps,PublicAPI:API,MarketStream:Stream,document:{getElementById:element},
    localStorage:{getItem:()=>null,setItem(){}},window:{addEventListener(){}},performance,AbortController,
    DOMException,setTimeout(){return 1;},clearTimeout(){},setInterval(){}});
  vm.runInContext(source,context);element('refresh').value='0';element('maxSpread').value='0.1';
  return {context,element,requests,subscriptions,scan:()=>vm.runInContext('scan()',context)};
}
const cases=[
  {name:'wide ticker, narrow book',order:'100',expected:true,books:1},
  {name:'missing ticker quotes, valid book',bid:'',ask:'',order:'100',expected:true,books:1},
  {name:'narrow ticker, wide book',bid:'99.99',ask:'100.01',bookBid:'99.9',bookAsk:'100.1',order:'100',expected:false,books:1},
  {name:'book failure must not fall back to qualifying ticker',bid:'99.99',ask:'100.01',bookError:true,order:'100',expected:false,books:1},
  {name:'unrelated bound still excludes before book',order:'100',minVolume:'20000000',expected:false,books:0},
  {name:'narrow ticker still requires book',bid:'99.99',ask:'100.01',expected:true,books:1},
  {name:'wide ticker replaced by valid book',expected:true,books:1},
  {name:'visible book column',column:'bidDepth',expected:true,books:1},
  {name:'minimum depth enables book',minDepth:'1',expected:true,books:1},
];
for(const fixture of cases){
  const p=page(fixture);
  for(const key of ['order','minVolume','minDepth'])if(fixture[key])p.element(key).value=fixture[key];
  if(fixture.column)p.element('columns').onchange({target:{dataset:{column:fixture.column},checked:true}});
  await p.scan();
  assert.equal(p.requests.filter(r=>r==='orderbook').length,fixture.books,fixture.name);
  assert.equal(vm.runInContext('rows[0]?.eligible??false',p.context),fixture.expected,fixture.name);
  if(fixture.bookError){
    assert.equal(vm.runInContext('rows[0].spread',p.context),null);
    assert.match(p.element('errors').textContent,/Book unavailable/);
  }
}
// The 50-symbol monitoring selection must not depend on worker completion order.
const p=page();
vm.runInContext("rows=Array.from({length:60},(_,i)=>({symbol:'COIN'+String(i).padStart(2,'0')+'USDT',volume:Math.floor(i/2),eligible:true}));watch=new Set(['COIN00USDT']);updateStreams();",p.context);
const first=p.subscriptions.at(-1);
vm.runInContext('rows.reverse();updateStreams();',p.context);
assert.deepEqual(p.subscriptions.at(-1),first);
assert.equal(first.length,50);assert.equal(first[0],'COIN00USDT');
assert.equal(first[1],'COIN58USDT');
console.log('Passed: authoritative book spread, missing quotes, failed books, mandatory books, cap/turnover preselection and deterministic watched-first monitoring.');
