/* User-selected archived ranges. Read-only data sources. No upload, trade, or symbol substitution. */
(function(root,factory){if(typeof module==='object'&&module.exports)module.exports=factory();else root.RSRangeSource=factory();})(typeof self!=='undefined'?self:this,function(){
 'use strict';
 const DAY=86400000, MAX_RANGE_DAYS=120, PAGE_LIMIT=1500, STEPS={'30m':1800000,'4h':14400000,'1d':DAY};
 const dt=(date,time)=>{if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(time))throw Error('日期或時間不合法');const n=Date.parse(date+'T'+time+':00+08:00');if(!Number.isFinite(n)||new Date(n+8*3600000).toISOString().slice(0,10)!==date)throw Error('日期不合法');return n;};
 function request(o,now=Date.now()){
  const market=o.market, raw=String(o.symbol||'').trim().toUpperCase();let exchange,symbol,provider,tv;
  if(market==='CRYPTO'){
   const m=raw.match(/^(?:BINANCE:)?([A-Z0-9]{1,24}USDT)(?:\.P)?$/);if(!m)throw Error('請輸入 Binance USDT 永續合約，例如 LISTAUSDT.P');symbol=m[1];exchange='BINANCE';provider=symbol;tv='BINANCE:'+symbol+'.P';
  }else if(market==='TW'){
   const m=raw.match(/^(?:(TWSE|TPEX):)?(\d{4,6}[A-Z]?)(?:\.(TW|TWO))?$/);if(!m)throw Error('台股請輸入代號，例如 2330 或 TPEX:5274');
   if(m[1]&&m[3]&&((m[1]==='TWSE')!==(m[3]==='TW')))throw Error('上市／上櫃代號衝突');
   symbol=m[2];exchange=m[1]||(m[3]==='TWO'?'TPEX':m[3]==='TW'?'TWSE':o.board||'TWSE');if(!['TWSE','TPEX'].includes(exchange))throw Error('請選上市或上櫃');provider=symbol+(exchange==='TWSE'?'.TW':'.TWO');tv=exchange+':'+symbol;
  }else if(market==='US'){
   const m=raw.match(/^(?:(NASDAQ|NYSE|AMEX|ARCA|BATS|OTC|CBOE):)?([A-Z][A-Z0-9]{0,9}(?:[.-][A-Z0-9]{1,4})?)$/);if(!m)throw Error('美股代號不合法，例如 AAPL 或 NYSE:BRK.B');symbol=m[2];exchange=m[1]||'US';provider=symbol.replace(/\./g,'-');tv=m[1]?m[1]+':'+symbol:symbol;
  }else throw Error('不支援市場');
  const start=dt(o.startDate,o.startTime||'00:00'),end=o.endTime?dt(o.endDate,o.endTime):dt(o.endDate,'00:00')+DAY;
  if(start>=end||end>now)throw Error('結束時間必須晚於開始且不可超過現在（台灣時間）');
  if(end-start>MAX_RANGE_DAYS*DAY)throw Error('單次區間最多 '+MAX_RANGE_DAYS+' 天；較長走勢請分段收藏');
  return {market,exchange,symbol,provider,tv,start,end};
 }
 let blockedUntil=0;
 async function json(url,fetcher,binance=false){
  if(binance&&Date.now()<blockedUntil)throw Error('Binance 暫停請求，請稍後重試');
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);
  try{const r=await fetcher(url,{signal:controller.signal,credentials:'omit',cache:'no-store'});
   if(!r.ok){if(binance&&[418,429,403,451].includes(r.status))blockedUntil=Date.now()+Math.max(300000,(Number(r.headers.get('Retry-After'))||0)*1000);throw Error((binance?'Binance':'股票行情代理')+' HTTP '+r.status);}
   if(!(r.headers.get('Content-Type')||'').toLowerCase().includes('json'))throw Error('行情不是 JSON');
   return await r.json();
  }finally{clearTimeout(timer);}
 }
 const barOK=c=>Object.values(c).every(Number.isFinite)&&c.open>0&&c.low>0&&c.high>=Math.max(c.open,c.close,c.low)&&c.low<=Math.min(c.open,c.close)&&c.volume>=0;
 async function binance(req,fetcher){
  const out={};
  for(const tf of ['4h','30m','1d']){
   const step=STEPS[tf],first=Math.floor(req.start/step)*step-150*step,last=Math.floor(req.end/step)*step,limit=(last-first)/step;
   // Binance fapi caps one klines response at 1500 bars; page by startTime so
   // long ranges (e.g. 92 days of 30m = 4416 bars + warmup) fetch completely.
   // Continuity/gap/duplicate checks below still run over the joined series.
   const raw=[];let cursor=first;
   while(cursor<last){
    const pageLimit=Math.min(PAGE_LIMIT,(last-cursor)/step);
    const u=new URL('https://fapi.binance.com/fapi/v1/klines');u.search=new URLSearchParams({symbol:req.provider,interval:tf,startTime:String(cursor),endTime:String(Math.min(last,cursor+pageLimit*step)-1),limit:String(pageLimit)});
    const page=await json(u.href,fetcher,true);if(!Array.isArray(page)||!page.length||page.length>pageLimit)throw Error(tf+' 無有效歷史行情');
    const next=Number(page.at(-1)?.[0])+step;if(!Number.isFinite(next)||next<=cursor)throw Error(tf+' 行情分頁未前進');
    raw.push(...page);cursor=next;
   }
   if(raw.length>limit)throw Error(tf+' 無有效歷史行情');
   const candles=raw.map(k=>{if(!Array.isArray(k)||k.length<7)throw Error('行情欄位不完整');const c={time:Number(k[0]),open:Number(k[1]),high:Number(k[2]),low:Number(k[3]),close:Number(k[4]),volume:Number(k[5]),closeTime:Number(k[6])+1};if(!barOK(c)||c.time%step!==0||c.closeTime!==c.time+step||c.time<first||c.closeTime>last)throw Error(tf+' 行情格式或閉合時間不正確');return c;});
   if(candles.some((c,i)=>i>0&&c.time!==candles[i-1].closeTime)||candles.at(-1).closeTime!==last)throw Error(tf+' 歷史資料有缺棒或末端不完整');
   if(tf!=='1d'&&candles.filter(c=>c.closeTime<=req.start).length<60)throw Error(tf+' 前置 SMA60 暖身資料不足');
   out[tf]={candles};
  }
  return {high:out['4h'],low:out['30m'],daily:out['1d'],exchange:'BINANCE',market:'CRYPTO',currency:'USDT'};
 }
 const US={'NMS':'NASDAQ','NGM':'NASDAQ','NCM':'NASDAQ','NASDAQ':'NASDAQ','NYQ':'NYSE','NYSE':'NYSE','ASE':'AMEX','AMEX':'AMEX','PCX':'ARCA','ARCA':'ARCA','BTS':'BATS','BATS':'BATS','PNK':'OTC','OQX':'OTC','OQB':'OTC','OTC':'OTC','CBOE':'CBOE'};
 function stockExchange(v,market){const s=String(v||'').toUpperCase(); if(market==='TW')return ({TAI:'TWSE',TWSE:'TWSE',TWO:'TPEX',TPEX:'TPEX'})[s]||null;return US[s]||null;}
 async function stocks(req,fetcher,proxy){
  const base=new URL(proxy||'https://rs-stock-proxy.wyverner2005.workers.dev');if(base.protocol!=='https:')throw Error('股票行情代理需 HTTPS');
  const get=async tf=>{const u=new URL(base.href);u.search=new URLSearchParams({symbol:req.provider,interval:tf});const d=await json(u.href,fetcher);
   if(!d.ok||!Array.isArray(d.candles)||!d.candles.length)throw Error(tf+' '+(d.error||'無原始行情'));
   const exchange=stockExchange(d.market,req.market);if(!exchange||req.exchange!=='US'&&exchange!==req.exchange||d.currency!==(req.market==='TW'?'TWD':'USD'))throw Error(tf+' 交易所或幣別不能核對');
   const candles=d.candles.map(x=>({time:x.time,open:x.open,high:x.high,low:x.low,close:x.close,volume:x.volume}));if(!candles.every(barOK)||candles.some((c,i)=>i&&c.time<=candles[i-1].time))throw Error(tf+' 原始行情格式或時間不正確');
   if(candles[0].time>=req.start||candles.at(-1).time<req.end)throw Error(tf+' 代理未覆蓋完整指定區間（含下一根棒確認），請改用較近期已完整交易區間');
   // Retain one next observed opening after requested end for conservative availability bound.
   const idx=candles.findIndex(c=>c.time>=req.end);
   return {candles:candles.slice(0,idx+1),exchange,market:d.market,currency:d.currency};
  };
  const high=await get('1d'),low=await get('1h');if(high.exchange!==low.exchange||high.currency!==low.currency)throw Error('雙週期交易所不一致');
  // At least each observed daily trading date inside the period must have a genuine hourly bar.
  const tz=req.market==='TW'?'Asia/Taipei':'America/New_York',fmt=new Intl.DateTimeFormat('en-CA',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit'}),dates=new Set(low.candles.filter(c=>c.volume>0).map(c=>fmt.format(c.time)));
  if(high.candles.some(c=>c.time>=req.start&&c.time<req.end&&c.volume>0&&!dates.has(fmt.format(c.time))))throw Error('日線有交易日但小時棒缺失');
  return {high,low,exchange:high.exchange,market:req.market,currency:high.currency};
 }
 async function load(req,fetcher=fetch,proxy){return req.market==='CRYPTO'?binance(req,fetcher):stocks(req,fetcher,proxy);}
 return {request,load,stockExchange,MAX_RANGE_DAYS};
});
