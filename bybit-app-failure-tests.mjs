import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import * as screening from './dist/liquidity-screen.mjs';
import { FixtureMarketCaps } from './test-market-caps.mjs';
import * as metrics from './dist/bybit-metrics.mjs';
const source=(await readFile('dist/bybit-app.mjs','utf8')).replace(/^import .*;\r?\n/gm,'');
const now=Date.parse('2026-12-04T01:00:00Z'),elements=new Map();
let failFive=false,failAll=false,timeCalls=0,hold=null,release;
const element=id=>{
  if(!elements.has(id))elements.set(id,{value:'',type:id==='trades'?'checkbox':'text',checked:false,innerHTML:'',textContent:'',reportValidity:()=>true});
  return elements.get(id);
};
class API{
  async request(path){
    if(path==='time'){timeCalls++;if(hold)return hold;return {result:{timeSecond:String(now/1000)}};}
    if(path==='orderbook')return {result:{b:[['99.99','10000']],a:[['100.01','10000']],ts:now}};
    return {time:now,result:{category:'spot',list:[{symbol:'BTCUSDT',lastPrice:'100',turnover24h:'10000000',bid1Price:'99.99',ask1Price:'100.01'}]}};
  }
  async instruments(){return [{symbol:'BTCUSDT',baseCoin:'BTC'}];}
  async candles(symbol,market,frame){
    if(failAll||failFive&&frame==='5m')throw Error('temporary candle failure');
    const step=frame==='1m'?60000:300000,end=Math.floor(now/step)*step;
    return Array.from({length:300},(_,i)=>({openTime:end-(300-i)*step,closeTime:end-(299-i)*step-1,close:100+i*.01,high:101+i*.01,low:99+i*.01,volume:10}));
  }
}
class Stream{start(){}stop(){}covered(){return false;}metrics(){return {flow:null,longLiq:null,shortLiq:null};}}
const context=vm.createContext({...metrics, ...screening, MarketCaps:FixtureMarketCaps,PublicAPI:API,MarketStream:Stream,document:{getElementById:element},
  localStorage:{getItem:()=>null,setItem(){}},window:{addEventListener(){}},performance,AbortController,DOMException,
  setTimeout(){return 1;},clearTimeout(){},setInterval(){}});
vm.runInContext(source,context);element('refresh').value='0';
failFive=true;await vm.runInContext('scan()',context);
assert.equal(vm.runInContext('rows.length',context),1);
assert.ok(vm.runInContext('rows[0].change1',context)>0);
assert.equal(vm.runInContext('rows[0].eligible',context),true,'A 5m failure must not discard valid 1m display metrics or liquidity eligibility');
assert.match(element('errors').textContent,/5m candles/);
assert.equal(vm.runInContext('rows[0].rvol',context),undefined);
failAll=true;await vm.runInContext('scan()',context);
assert.match(element('errors').textContent,/temporary candle failure/);
assert.equal(vm.runInContext('rows[0].change1',context),undefined);
assert.equal(vm.runInContext('rows[0].eligible',context),true,'All candle failures must not discard fresh liquidity checks');
failAll=false;failFive=false;
hold=new Promise(resolve=>{release=resolve;});
const pending=vm.runInContext('scan()',context),before=timeCalls;
element('pause').onclick();element('pause').onclick();
assert.equal(vm.runInContext('restartRequested',context),true);
hold=null;release({result:{timeSecond:String(now/1000)}});await pending;
for(let i=0;i<40;i++)await Promise.resolve();
assert.equal(timeCalls,before+1,'Resume must queue a fresh scan even with refresh=0');
assert.equal(vm.runInContext('running',context),false);
assert.equal(vm.runInContext('paused',context),false);
console.log('Passed: independent timeframe failures, usable current returns, candle-independent liquidity eligibility and queued manual resume.');
