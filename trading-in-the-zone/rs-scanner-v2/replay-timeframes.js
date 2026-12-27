/* Read-only replay interval selection. Never mutates archived captures.
 * Crypto aggregation uses complete, aligned UTC blocks from Binance closed OHLCV.
 * Stock proxy timestamps are conservative next-observed opens, not exact closes;
 * do not fabricate missing intraday intervals by splitting or grouping those bars.
 */
(function(root,factory){
  if(typeof module==='object'&&module.exports)module.exports=factory();
  else root.RSReplayTimeframes=factory();
})(typeof self!=='undefined'?self:this,function(){
  'use strict';
  const ms={'30m':1800000,'1h':3600000,'4h':14400000,'1d':86400000};
  function aggregate(bars,from,to){
    const source=ms[from],target=ms[to];
    if(!source||!target||target<=source||target%source) return [];
    const count=target/source,groups=new Map();
    for(const b of bars||[]){
      if(!b||!Number.isFinite(b.time)||b.time%source||b.closeTime!==b.time+source||b.actualCloseTime!==b.closeTime||
        !['open','high','low','close','volume'].every(k=>Number.isFinite(b[k])))continue;
      const key=Math.floor(b.time/target)*target;
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push(b);
    }
    const out=[];
    for(const [time,items] of groups){
      items.sort((a,b)=>a.time-b.time);
      if(items.length!==count||items.some((b,i)=>b.time!==time+i*source))continue;
      out.push({time,closeTime:time+target,actualCloseTime:time+target,
        open:items[0].open,high:Math.max(...items.map(b=>b.high)),low:Math.min(...items.map(b=>b.low)),
        close:items.at(-1).close,volume:items.reduce((sum,b)=>sum+b.volume,0)});
    }
    return out.sort((a,b)=>a.time-b.time);
  }
  function build(capture,high,low){
    const market=capture.market,htf=capture.high_tf||(market==='CRYPTO'?'4h':'1d'),ltf=capture.low_tf||(market==='CRYPTO'?'30m':'1h');
    const map={};
    const set=(tf,bars,source)=>{if(Array.isArray(bars)&&bars.length)map[tf]={bars,source};};
    set(htf,high||[...(capture.frozen?.high||[]),...(capture.continuation?.high||[])],'原始收藏');
    set(ltf,low||[...(capture.frozen?.low||[]),...(capture.continuation?.low||[])],'原始收藏');
    if(capture.background?.tf==='1d')set('1d',capture.background.bars,'原始日線');
    if(market==='CRYPTO'){
      if(!map['1h']&&map['30m'])set('1h',aggregate(map['30m'].bars,'30m','1h'),'30M 完整合成');
      if(!map['1d']&&map['4h'])set('1d',aggregate(map['4h'].bars,'4h','1d'),'4H 完整合成');
    }
    return map;
  }
  function closedCount(series,cursor){return (series?.bars||[]).filter(b=>b.closeTime<=cursor).length;}
  function description(series,cursor){
    if(!series)return '未收藏此週期';
    const n=closedCount(series,cursor);
    return series.source+' · '+n+' 根已收盤'+(n<60?' · 長均線暖身不足':'');
  }
  return {aggregate,build,closedCount,description};
});
