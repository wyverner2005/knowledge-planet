/* Volume Impact V1–V2: causal, closed-bar-only research; never a trade signal. */
(function(root,factory){
  if(typeof module==='object'&&module.exports)module.exports=factory();
  else root.PatternLabVolume=factory();
})(typeof self!=='undefined'?self:this,function(){
  'use strict';
  const TFS=['30m','1h','4h','1d'];
  const CATEGORIES={breakout:'突破放量',pullback:'回踩放量',continuation:'趨勢延續',reversal:'反轉候選',absorption:'長影吸收候選',exhaustion:'高位拒絕候選',other:'未分類'};
  const DEFAULT={rvol:2.5,percentile:95,z:3.5};
  const finite=x=>typeof x==='number'&&Number.isFinite(x);
  const closeTime=b=>Number(b.closeTime??Infinity);
  const closed=(bars,asOf)=>bars.filter(b=>finite(b.time)&&closeTime(b)<=asOf).sort((a,b)=>a.time-b.time);
  const median=a=>{if(!a.length)return null;const s=[...a].sort((x,y)=>x-y),i=Math.floor(s.length/2);return s.length%2?s[i]:(s[i-1]+s[i])/2};
  const mean=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
  const slotFormat={TW:new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Taipei',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}),US:new Intl.DateTimeFormat('en-GB',{timeZone:'America/New_York',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})};
  function slots(bars,tf,market){return tf!=='1d'&&slotFormat[market]?bars.map(b=>slotFormat[market].format(b.time)):null}
  function normalizeEvents(input){
    if(!Array.isArray(input))throw Error('volume_events 必須為陣列');
    if(input.length>500)throw Error('事件上限 500 筆');
    const out=new Map();
    for(const e of input){
      if(!e||!TFS.includes(e.tf)||!Number.isSafeInteger(e.t0)||e.t0<=0)throw Error('無效 T0 或週期');
      const timestamp=k=>{let v=e[k]??null;if(v!==null&&(!Number.isSafeInteger(v)||v<e.t0))throw Error('無效 '+k);return v};
      const t1=timestamp('t1'),t2=timestamp('t2');
      if(t1!==null&&t2!==null&&t2<t1)throw Error('T2 不可早於 T1');
      const price=k=>{let v=e[k]??null;if(v!==null&&(!finite(v)||v<=0))throw Error('無效 '+k);return v};
      const entry=price('entry'),sl=price('sl');
      if(entry!==null&&t1===null)throw Error('進場價需有 T1');
      if(entry!==null&&sl!==null&&sl>=entry)throw Error('多方 SL 必須低於進場價');
      const id=e.tf+':'+e.t0;
      out.set(id,{id,tf:e.tf,t0:e.t0,t1,t2,entry,sl,category:Object.hasOwn(CATEGORIES,e.category)?e.category:'other',source:e.source==='auto'?'auto':'manual'});
    }
    return [...out.values()].sort((a,b)=>a.t0-b.t0||a.tf.localeCompare(b.tf));
  }
  function volumeAt(bars,i,slotKeys){
    const b=bars[i],v=b.volume;
    if(!finite(v)||v<0)return {rvol:null,percentile:null,z:null,n:0,n20:0};
    const past=[];
    for(let j=i-1;j>=0&&past.length<120;j--){
      if(slotKeys&&slotKeys[j]!==slotKeys[i])continue;
      if(finite(bars[j].volume)&&bars[j].volume>=0)past.push(bars[j].volume);
    }
    const short=past.slice(0,20),med=short.length===20?median(short):null;
    const longMed=past.length===120?median(past):null;
    const mad=longMed===null?null:median(past.map(x=>Math.abs(x-longMed)));
    return {rvol:med>0?v/med:null,percentile:past.length===120?100*past.filter(x=>x<v).length/past.length:null,z:mad>0?0.67448975*(v-longMed)/mad:null,n:past.length,n20:short.length};
  }
  const tr=(b,p)=>Math.max(b.high-b.low,p?Math.abs(b.high-p.close):0,p?Math.abs(b.low-p.close):0);
  function contextAt(bars,i){
    const b=bars[i],prev=bars.slice(Math.max(0,i-20),i),r=b.high-b.low;
    const ma=n=>i+1>=n?mean(bars.slice(i+1-n,i+1).map(x=>x.close)):null;
    const ma30=ma(30),ma45=ma(45),ma60=ma(60);
    const atr=i>=14?mean(bars.slice(i-14,i).map((x,j)=>tr(x,bars[i-15+j]))):null;
    const body=r>0?Math.abs(b.close-b.open)/r:null,upper=r>0?(b.high-Math.max(b.open,b.close))/r:null,lower=r>0?(Math.min(b.open,b.close)-b.low)/r:null;
    const hi=prev.length===20?Math.max(...prev.map(x=>x.high)):null,lo=prev.length===20?Math.min(...prev.map(x=>x.low)):null;
    const bull=ma60!==null&&ma30>ma45&&ma45>ma60;
    const bear=ma60!==null&&ma30<ma45&&ma45<ma60;
    const slope= i>=34 ? (ma30/mean(bars.slice(i-34,i-4).map(x=>x.close))-1)*100:null;
    let category='other';
    if(bull&&upper!==null&&upper>=.55&&hi!==null&&b.high>=hi)category='exhaustion';
    else if(lower!==null&&lower>=.55)category='absorption';
    else if(hi!==null&&b.close>hi&&b.close>b.open)category=bear?'reversal':'breakout';
    else if(bull&&ma30!==null&&b.low<=ma30&&b.close>=ma30)category='pullback';
    else if(bull&&b.close>b.open&&b.close>ma30)category='continuation';
    else if(bear&&lo!==null&&b.low<=lo&&b.close>b.open)category='reversal';
    return {category,atr,body,upper,lower,ma30,ma45,ma60,bull,bear,slope,rangeAtr:atr>0&&hi!==null?(hi-lo)/atr:null,priorHigh:hi,priorLow:lo};
  }
  function detect(bars,asOf,tf,market,thresholds=DEFAULT){
    const a=closed(bars,asOf),s=slots(a,tf,market),out=[];
    for(let i=0;i<a.length;i++){
      const v=volumeAt(a,i,s);
      const hits=[];
      if(v.rvol!==null&&v.rvol>=thresholds.rvol)hits.push('RVOL');
      if(v.percentile!==null&&v.percentile>=thresholds.percentile)hits.push('PCTL');
      if(v.z!==null&&v.z>=thresholds.z)hits.push('Z');
      if(hits.length)out.push({t0:a[i].time,tf,category:contextAt(a,i).category,hits,...v});
    }
    return out;
  }
  function inspect(bars,asOf,tf,market,e,revealed){
    const a=closed(bars,asOf),i=a.findIndex(b=>b.time===e.t0);
    if(i<0)return null;
    const b=a[i],v=volumeAt(a,i,slots(a,tf,market)),c=contextAt(a,i);
    const result={...v,...c,close:b.close,volume:b.volume,outcome:null};
    if(!revealed)return result;
    const end=e.t2==null?a.length-1:a.findIndex(x=>x.time===e.t2);
    const limit=end<0?a.length-1:end;
    const path=a.slice(i+1,limit+1);
    if(!path.length)return result;
    const high=Math.max(b.close,...path.map(x=>x.high)),low=Math.min(b.close,...path.map(x=>x.low));
    const out={bars:path.length,complete:e.t2!==null&&end>=0,upPct:(high/b.close-1)*100,downPct:(low/b.close-1)*100,upAtr:c.atr>0?(high-b.close)/c.atr:null,downAtr:c.atr>0?(low-b.close)/c.atr:null,mfe:null,mae:null,hits:[],stop:null};
    const j=a.findIndex(x=>x.time===e.t1),entry=e.entry,risk=entry-e.sl;
    if(j>=i&&j<=limit&&finite(entry)&&finite(e.sl)&&risk>0){
      const p=a.slice(j+1,limit+1);
      if(p.length){
        out.mfe=(Math.max(entry,...p.map(x=>x.high))-entry)/risk;
        out.mae=(Math.min(entry,...p.map(x=>x.low))-entry)/risk;
        const stop=p.findIndex(x=>x.low<=e.sl);
        out.stop=stop<0?null:stop+1;
        out.hits=[1,2.5,5,10,20].map(r=>{const k=p.findIndex(x=>x.high>=entry+r*risk);return {r,bars:k<0?null:k+1,hours:k<0?null:(closeTime(p[k])-closeTime(a[j]))/3600000,stopOrder:k<0?'not_reached':stop<0||k<stop?'before_stop':k===stop?'ambiguous':'after_stop'}});
      }
    }
    result.outcome=out;return result;
  }
  return {TFS,CATEGORIES,DEFAULT,normalizeEvents,closed,closeTime,detect,inspect};
});
