/* Dynamic Pattern Library P1. Private, browser-local; no requests except caller's market-data adapter. */
(function(root,factory){
  if(typeof module==='object'&&module.exports) module.exports=factory(require('./pattern_replay_core.js'),require('./replay-timeframes.js'));
  else root.RSDynamicPattern=factory(root.RSPatternReplayCore,root.RSReplayTimeframes);
})(typeof self!=='undefined'?self:this,function(PR,TF){
  'use strict';
  const STEPS={'30m':1800000,'4h':14400000,'1h':3600000,'1d':86400000};
  const VERSION='0.1.0', KEY='rs_dynamic_patterns_v1';
  // Long-range collections (e.g. 92-day super-move study): range cap 120 days,
  // continuation up to 6000 bars/timeframe (120d of 30m = 5760), 1D background
  // up to 400 bars (120d + 150 warmup = 270). Defaults/behaviour otherwise unchanged.
  const MAX_RANGE_MS=120*86400000, MAX_CONTINUATION_BARS=6000, MAX_BACKGROUND_BARS=400;
  const valid=c=>c&&['time','open','high','low','close','volume'].every(k=>Number.isFinite(c[k]))&&c.time>0&&c.low>0&&c.high>=Math.max(c.open,c.close,c.low)&&c.low<=Math.min(c.open,c.close)&&c.volume>=0;
  function normalize(result,tf,market,now=Date.now()){
    if(!STEPS[tf]||!['CRYPTO','TW','US'].includes(market))throw Error('不支援市場或週期');
    if(!result||result.error||!Array.isArray(result.candles)) throw Error(result?.error||'缺少行情');
    const source=result.candles.filter(valid).sort((a,b)=>a.time-b.time);
    if(source.some((c,i)=>i&&c.time===source[i-1].time)) throw Error('重複時間戳');
    const out=[];
    for(let i=0;i<source.length;i++){
      const c=source[i], next=source[i+1];
      if(c.time>=now) continue;
      let end=null, actual=null;
      if(market==='CRYPTO'){
        if(c.closeTime!==c.time+STEPS[tf]||c.time%STEPS[tf]!==0) throw Error('Binance 收盤時間不一致');
        end=actual=c.closeTime;
      }else{
        // The deployed Yahoo proxy returns OPEN timestamps only. A later observed regular bar
        // proves the previous bar is historical, but not its exact close. Use next open as
        // conservative availability bound; never claim true close and never use tail bar.
        if(!next||next.time>now||c.volume===0) continue;
        end=next.time;
      }
      if(end>now||end<=c.time) continue;
      out.push({time:c.time,closeTime:end,actualCloseTime:actual,open:c.open,high:c.high,low:c.low,close:c.close,volume:c.volume});
    }
    if(market==='CRYPTO'&&out.some((c,i)=>i&&c.time!==out[i-1].closeTime)) throw Error('行情缺棒，不能凍結完整案例');
    if(!out.length) throw Error('沒有可核查歷史棒');
    return out;
  }
  const asOf=(bars,t)=>bars.filter(c=>Number.isFinite(c.closeTime)&&c.closeTime<=t);
  function timeframes(m){return m==='CRYPTO'?['4h','30m']:['1d','1h'];}
  function timeline(high,low){return low.filter(c=>asOf(high,c.closeTime).length>=60&&asOf(low,c.closeTime).length>=60).map(c=>c.closeTime);}
  function slice(high,low,t){return PR.sliceDualTimeframeAsOf(asOf(high,t),asOf(low,t),t,'SMA',90);}
  // A range_request is a pure historical-interval review, not a blind event:
  // its anchor is merely the first available bar in the interval. It must
  // therefore start revealed over the whole interval (cursor on the first
  // valid closed bar), while charts still draw strictly asOf=cursor so
  // stepping forward never shows bars after the cursor. Event anchors keep
  // the blind default: timeline capped at the anchor until revealed.
  // Presence of the range_request object is the marker (as elsewhere in
  // Pattern Lab); validateBackup still enforces anchor_kind on import, but
  // display must not strand legacy/imported range cases missing that field.
  const isRangeRequest=record=>!!(record&&record.range_request&&typeof record.range_request==='object');
  function replayView({times,start,end,anchor,revealed=false,rangeRequest=false}={}){
    const clean=[...new Set((Array.isArray(times)?times:[]).filter(Number.isFinite))].sort((a,b)=>a-b);
    const rangeStart=Number.isFinite(start)?start:clean[0];
    const rangeEnd=Number.isFinite(end)?end:clean.at(-1);
    const anchorMs=Number.isFinite(anchor)?anchor:rangeStart;
    const upperBound=revealed?rangeEnd:Math.min(rangeEnd,anchorMs);
    const lowerBound=Math.min(rangeStart,upperBound);
    const visible=clean.filter(t=>t>=lowerBound&&t<=upperBound);
    let playDisabledReason='';
    if(visible.length<=1){
      playDisabledReason=(!revealed&&Number.isFinite(rangeEnd)&&Number.isFinite(anchorMs)&&rangeEnd>anchorMs)
        ?'無法播放：未來行情尚未揭示，目前時間軸只有 '+visible.length+' 個閉合時間點；請先按「揭示後續行情」。'
        :'無法播放：指定區間內只有 '+visible.length+' 個可回放的閉合時間點（需至少 2 個；雙週期各需 60 根暖身棒），請確認區間起訖與 OHLCV 是否完整。';
    }
    return {visible,visibleTimes:visible,lowerBound,upperBound,canPlay:visible.length>1,playDisabledReason,isRangeRequest:!!rangeRequest};
  }
  function initialReplay({times,start,end,anchor,rangeRequest=false}={}){
    const revealed=!!rangeRequest;
    const view=replayView({times,start,end,anchor,revealed,rangeRequest});
    const cursor=rangeRequest?(view.visible[0]??anchor):anchor;
    return {...view,revealed,cursor,initialCursor:cursor};
  }
  const iso=t=>new Date(t).toISOString();
  async function hash(v){const b=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(v)));return Array.from(new Uint8Array(b),n=>n.toString(16).padStart(2,'0')).join('');}
  function instrument(item){
    const m=item.marketCode;if(!['CRYPTO','TW','US'].includes(m))throw Error('不支援市場');
    if(m==='CRYPTO'&&(item.defaultMarket!=='BN-FUT'||!item.apiSymbol.endsWith('USDT')||(item.raw.includes(':')&&!item.raw.startsWith('BINANCE:')))) throw Error('研究庫僅接受 Binance USDT 永續合約');
    return {instrument_id:m==='CRYPTO'?'BINANCE:'+item.apiSymbol+'.P':item.raw,market:m,exchange:m==='CRYPTO'?'BINANCE':item.defaultMarket,contract_type:m==='CRYPTO'?'USDT_PERPETUAL':'EQUITY',symbol:item.displaySymbol,source_event_ids:item.linkedEvent?.event_id?[String(item.linkedEvent.event_id)]:[],tv_symbol:item.raw};
  }
  async function makeRecord(meta,high,low,anchor,start,end,eventType,note,at=Date.now(),revealed=false){
    const times=timeline(high,low);
    if(!times.includes(anchor)||!times.includes(start)||!times.includes(end)||!(start<=anchor&&anchor<=end))throw Error('請選擇有效的歷史範圍與錨點');
    const id=await hash([meta.instrument_id,meta.market,meta.exchange,meta.contract_type,iso(anchor).replace('.000Z','Z'),eventType]);
    const [htf,ltf]=timeframes(meta.market);
    const pre=(bars)=>asOf(bars,anchor).slice(-240);
    const post=(bars)=>bars.filter(c=>c.closeTime>anchor&&c.closeTime<=end);
    const frozen={high:pre(high),low:pre(low)};
    // Keep max 240 pre-anchor slots; replay cannot promise those outside its retained warmup.
    const supported=timeline(frozen.high,frozen.low);
    if(!supported.length||supported[0]>start) throw Error('區間超過收藏的前置 240 棒，請縮短起始區間');
    return {schema_version:VERSION,record_type:'private_replay_bundle',capture_id:id,...meta,
      anchor_utc:iso(anchor),range_start_utc:iso(start),range_end_utc:iso(end),event_type:eventType,
      timestamp_basis:meta.market==='CRYPTO'?'EXACT_BINANCE_CLOSE':'CONSERVATIVE_NEXT_OBSERVED_BAR_OPEN_NOT_EXACT_CLOSE',
      source:meta.market==='CRYPTO'?'BINANCE_FAPI_BROWSER':'RS_STOCK_PROXY_YAHOO',
      high_tf:htf,low_tf:ltf,captured_at_utc:iso(at),frozen,continuation:{high:post(high),low:post(low)},
      feedback:{note:String(note||'').slice(0,1000),review_timing:revealed?'POST_OUTCOME':'AT_ANCHOR',future_revealed:!!revealed},capture_sha256:await hash(frozen)};
  }
  // Range collections have their own deterministic ID, so same start with different end
  // never collides with an existing event-anchor collection.
  const rangeId=(meta,request)=>hash(['USER_RANGE_V1',meta.instrument_id,meta.market,meta.exchange,meta.contract_type,request.start_utc,request.end_utc]);
  async function makeRangeRecord(req,data,note='',at=Date.now()){
    const market=req.market,[h,l]=timeframes(market);
    const high=normalize(data.high,h,market,at),low=normalize(data.low,l,market,at);
    const times=timeline(high,low).filter(t=>t>=req.start&&t<=req.end);
    if(!times.length)throw Error('指定範圍沒有足夠的雙週期已閉合行情');
    const exchange=data.exchange,canonical=market==='CRYPTO'?'BINANCE:'+req.provider+'.P':exchange+':'+req.symbol.replace(/-/g,'.');
    const meta={instrument_id:canonical,market,exchange,contract_type:market==='CRYPTO'?'USDT_PERPETUAL':'EQUITY',symbol:market==='CRYPTO'?req.provider+'.P':req.symbol,source_event_ids:[],tv_symbol:canonical,observed_exchange:exchange,currency:data.currency};
    const anchor=times[0],end=times.at(-1);
    const r=await makeRecord(meta,high,low,anchor,anchor,end,'OTHER',note,at,true);
    r.range_request={start_utc:iso(req.start),end_utc:iso(req.end),anchor_kind:'FIRST_AVAILABLE_BAR_NOT_TRADE'};
    r.capture_id=await rangeId(r,r.range_request);
    if(market==='CRYPTO'){
      const bars=normalize(data.daily,'1d','CRYPTO',at).filter(c=>c.closeTime<=end);
      if(!bars.length)throw Error('缺少 1D 背景資料');
      r.background={tf:'1d',bars,sha256:await hash(bars)};
    }
    await validateBackup({schema_version:VERSION,status:'PRIVATE_LOCAL_REPLAY_NOT_PUBLISHABLE',records:[r]},at);
    return r;
  }
  // Persistent browser-local storage only. Explicit errors, no automatic overwrite or evictions.
  function db(){return new Promise((ok,no)=>{const r=indexedDB.open(KEY,1);r.onupgradeneeded=()=>r.result.createObjectStore('captures',{keyPath:'capture_id'});r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error);});}
  async function getAll(){const d=await db();try{return await new Promise((ok,no)=>{const t=d.transaction('captures','readonly'),r=t.objectStore('captures').getAll();r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error);});}finally{d.close();}}
  async function save(record){const d=await db();try{return await new Promise((ok,no)=>{const t=d.transaction('captures','readwrite'),s=t.objectStore('captures'),r=s.get(record.capture_id);let duplicate=false;r.onsuccess=()=>{if(r.result){duplicate=true;return;}s.add(record);};t.oncomplete=()=>{if(!duplicate){try{localStorage.setItem('pl-capture-change',Date.now().toString())}catch{}}ok(!duplicate)};t.onerror=t.onabort=()=>no(t.error||Error('儲存失敗'));});}finally{d.close();}}
  async function backupBlob(records){if(records.length>500)throw Error('超過 500 筆，請改匯出個別案例');const blob=new Blob([JSON.stringify({schema_version:VERSION,status:'PRIVATE_LOCAL_REPLAY_NOT_PUBLISHABLE',records_sha256:await hash(records),records},null,2)],{type:'application/json'});if(blob.size>25*1024*1024)throw Error('備份超過 25 MB，請改匯出個別案例');return blob;}
  const backupName=()=> 'rs-pattern-private-'+new Date().toISOString().replace(/[:.]/g,'-')+'.json';
  async function download(records){const url=URL.createObjectURL(await backupBlob(records)),a=document.createElement('a');a.href=url;a.download=backupName();a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  async function saveToFolder(records){
    // User chooses a file in their own Drive Desktop folder (or any local folder).
    // This does not authorize access to the Google account or prove remote sync.
    const handle=await window.showSaveFilePicker({suggestedName:backupName(),types:[{description:'私有走勢備份',accept:{'application/json':['.json']}}]});
    const w=await handle.createWritable();
    try{await w.write(await backupBlob(records));await w.close();}catch(e){try{await w.abort();}catch{}throw e;}
  }
  const events=['OTHER','BREAKOUT','RETEST','RECLAIM','EXTENSION'];
  const textField=(v,max=200)=>typeof v==='string'&&v.length>0&&v.length<=max;
  const utc=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(v)&&Number.isFinite(Date.parse(v));
  const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
  async function validateBackup(payload,now=Date.now()){
    if(!payload||payload.schema_version!==VERSION||payload.status!=='PRIVATE_LOCAL_REPLAY_NOT_PUBLISHABLE'||!Array.isArray(payload.records)||payload.records.length>500)throw Error('不支援的備份格式或筆數超限');
    if(payload.records_sha256!==undefined&&payload.records_sha256!==await hash(payload.records))throw Error('整份備份雜湊不符');
    const ids=new Map();
    for(const r of payload.records){
      if(!r||r.schema_version!==VERSION||r.record_type!=='private_replay_bundle'||!['CRYPTO','TW','US'].includes(r.market)||!events.includes(r.event_type)||!textField(r.instrument_id)||!textField(r.exchange)||!textField(r.symbol)||!textField(r.tv_symbol)||!Array.isArray(r.source_event_ids)||r.source_event_ids.length>100||!r.source_event_ids.every(x=>textField(x,500)))throw Error('案例識別欄位不合法');
      const cryptoMarket=r.market==='CRYPTO';
      if(cryptoMarket?(r.exchange!=='BINANCE'||!/^BINANCE:[A-Z0-9]+USDT\.P$/.test(r.instrument_id)||r.contract_type!=='USDT_PERPETUAL'||r.timestamp_basis!=='EXACT_BINANCE_CLOSE'||!(r.source==='BINANCE_FAPI_BROWSER'||(r.source==='BINANCE_FAPI_HISTORICAL_REST'&&textField(r.legacy_case_id,150)&&r.feedback?.review_timing==='POST_OUTCOME'))):(r.contract_type!=='EQUITY'||r.timestamp_basis!=='CONSERVATIVE_NEXT_OBSERVED_BAR_OPEN_NOT_EXACT_CLOSE'||r.source!=='RS_STOCK_PROXY_YAHOO'))throw Error('市場或來源不一致');
      const [htf,ltf]=timeframes(r.market);
      if(r.high_tf!==htf||r.low_tf!==ltf||![r.anchor_utc,r.range_start_utc,r.range_end_utc,r.captured_at_utc].every(utc))throw Error('週期或時間格式不合法');
      const [a,start,end,captured]=[r.anchor_utc,r.range_start_utc,r.range_end_utc,r.captured_at_utc].map(Date.parse);
      if(!(start<=a&&a<=end&&end<=captured&&captured<=now+60000))throw Error('時間範圍錯誤');
      let id;
      if(r.range_request){
        const w=r.range_request;
        if(!utc(w.start_utc)||!utc(w.end_utc)||w.anchor_kind!=='FIRST_AVAILABLE_BAR_NOT_TRADE'||r.event_type!=='OTHER'||r.feedback?.review_timing!=='POST_OUTCOME'||start!==a||!(Date.parse(w.start_utc)<=a&&end<=Date.parse(w.end_utc)&&Date.parse(w.end_utc)<=captured&&Date.parse(w.end_utc)>Date.parse(w.start_utc)&&Date.parse(w.end_utc)-Date.parse(w.start_utc)<=MAX_RANGE_MS))throw Error('指定區間紀錄不合法');
        id=await rangeId(r,w);
        if(cryptoMarket&&!r.background)throw Error('指定區間缺少 1D 背景');
      }else id=await hash([r.instrument_id,r.market,r.exchange,r.contract_type,iso(a).replace('.000Z','Z'),r.event_type]);
      if(r.capture_id!==id)throw Error('案例 ID 校驗失敗');
      if(!r.frozen||!r.continuation||!r.feedback||typeof r.feedback.note!=='string'||r.feedback.note.length>1000||typeof r.feedback.future_revealed!=='boolean'||r.feedback.review_timing!==(r.feedback.future_revealed?'POST_OUTCOME':'AT_ANCHOR'))throw Error('缺少快照或備註格式錯誤');
      for(const [key,tf] of [['high',htf],['low',ltf]]){
        const pre=r.frozen[key],post=r.continuation[key];
        if(!Array.isArray(pre)||pre.length>240||pre.length<60||!Array.isArray(post)||post.length>MAX_CONTINUATION_BARS)throw Error('K 棒數量不合法');
        const validateBar=(b,before)=>valid(b)&&Number.isFinite(b.closeTime)&&b.closeTime>b.time&&(before?b.closeTime<=a:b.closeTime>a&&b.closeTime<=end)&&(cryptoMarket?b.actualCloseTime===b.closeTime&&b.closeTime===b.time+STEPS[tf]&&b.time%STEPS[tf]===0:b.actualCloseTime===null);
        if(!pre.every(b=>validateBar(b,true))||!post.every(b=>validateBar(b,false)))throw Error('未閉合或時間錯誤的行情');
        const joined=pre.concat(post);
        if(joined.some((b,i)=>i&&(b.time<=joined[i-1].time||b.closeTime<=joined[i-1].closeTime||(cryptoMarket&&b.time!==joined[i-1].closeTime))))throw Error('行情重複、缺棒或順序錯誤');
      }
      if(await hash(r.frozen)!==r.capture_sha256)throw Error('凍結行情雜湊不符');
      const ts=timeline(r.frozen.high.concat(r.continuation.high),r.frozen.low.concat(r.continuation.low));
      if(![a,start,end].every(t=>ts.includes(t)))throw Error('回放範圍不足');
      if(r.background){
        const b=r.background;
        if(!cryptoMarket||b.tf!=='1d'||!Array.isArray(b.bars)||!b.bars.length||b.bars.length>MAX_BACKGROUND_BARS||!b.bars.every((c,i)=>valid(c)&&c.time%86400000===0&&c.closeTime===c.time+86400000&&c.actualCloseTime===c.closeTime&&c.closeTime<=end&&(!i||c.time===b.bars[i-1].closeTime))||await hash(b.bars)!==b.sha256)throw Error('1D 背景資料不完整或校驗失敗');
      }
      const prior=ids.get(id);
      if(prior&&JSON.stringify(stable(prior))!==JSON.stringify(stable(r)))throw Error('備份內含相同 ID 的不同版本，未匯入');
      ids.set(id,r);
    }
    return [...ids.values()];
  }
  async function importBackup(payload){
    const records=await validateBackup(payload),d=await db();
    try{return await new Promise((ok,no)=>{
      const t=d.transaction('captures','readwrite'),s=t.objectStore('captures');let added=0,duplicates=0,conflicts=0;
      for(const r of records){const req=s.get(r.capture_id);req.onsuccess=()=>{if(!req.result){s.add(r);added++;}else if(JSON.stringify(stable(req.result))===JSON.stringify(stable(r)))duplicates++;else conflicts++;};}
      t.oncomplete=()=>{if(added){try{localStorage.setItem('pl-capture-change',Date.now().toString())}catch{}}ok({added,duplicates,conflicts})};t.onerror=t.onabort=()=>no(t.error||Error('匯入交易失敗'));
    });}finally{d.close();}
  }
  // Match the Scanner cream chart: hollow rising candles, solid falling candles,
  // and sudden-volume levels encoded on the candle itself, not a separate dot.
  function draw(canvas,stats,tf,market){
    const bounds=canvas.getBoundingClientRect(),w=Math.max(240,bounds.width),h=Math.max(180,bounds.height),d=Math.min(devicePixelRatio||1,window.innerWidth<768?1.5:2);
    canvas.width=Math.round(w*d);canvas.height=Math.round(h*d);const g=canvas.getContext('2d');g.scale(d,d);
    const p={bg:'#FAF0E1',grid:'rgba(0,0,0,0.06)',text:'#4a453e',ink:'#1a1a1a',volUp:'rgba(38,166,154,0.55)',volDown:'rgba(239,83,80,0.55)',volMA:'rgba(74,69,62,0.75)',ma30:'#5E1D8E',ma45:'#4A90E2',ma60:'#43A047',spike1:'#ff9800',spike2:'#c62828'};
    g.fillStyle=p.bg;g.fillRect(0,0,w,h);
    const bars=stats.candles.slice(-90),off=stats.candles.length-bars.length,lo=stats.minPriceAsOf,hi=stats.maxPriceAsOf;
    g.font='12px system-ui';g.fillStyle=p.text;
    if(!bars.length||lo===null||hi===null){g.fillText('無可確認的已收盤資料',10,24);return;}
    const rawSpan=Math.max(hi-lo,Math.abs(hi)*.00001),low=lo-rawSpan*.08,high=hi+rawSpan*.08;
    const left=8,right=w-62,top=28,base=h-19,volH=Math.floor((base-top)*.22),bottom=base-volH,span=high-low;
    const x=i=>left+(i+.5)*(right-left)/bars.length,y=v=>bottom-(v-low)/span*(bottom-top),cw=Math.max(1.5,Math.min(9,(right-left)/bars.length*.68));
    g.font='10px monospace';
    for(let j=0;j<5;j++){const v=low+span*j/4;g.strokeStyle=p.grid;g.beginPath();g.moveTo(left,y(v));g.lineTo(right,y(v));g.stroke();g.fillStyle=p.text;g.fillText(v.toPrecision(5),right+4,y(v)+3);}
    const settings=chartSettingsProvider?.()||{},m1=Number(settings.mult1)||2.5,m2=Number(settings.mult2)||5;
    const flags=PR.computeSuddenVolumeFlags(stats.candles,m1,m2);
    const volPeriod=market==='TW'?(tf==='1h'?5:20):market==='US'?(tf==='1h'?7:20):tf==='30m'?48:tf==='4h'?6:20;
    const volMA=PR.computeMA(stats.candles.map(b=>b.volume),volPeriod,'SMA');
    const maxV=Math.max(1,...bars.map(b=>b.volume),...volMA.slice(off).filter(v=>v!=null)),vy=v=>base-v/maxV*(volH-4);
    const line=(values,color,yOf,width=1.25)=>{g.strokeStyle=color;g.lineWidth=width;g.beginPath();let begun=false;bars.forEach((_,i)=>{const v=values[off+i];if(v==null)return;if(!begun){g.moveTo(x(i),yOf(v));begun=true;}else g.lineTo(x(i),yOf(v));});g.stroke();};
    bars.forEach((b,i)=>{g.fillStyle=b.close>=b.open?p.volUp:p.volDown;g.fillRect(x(i)-cw/2,vy(b.volume),cw,base-vy(b.volume));});
    line(volMA,p.volMA,vy,1.1);
    bars.forEach((b,i)=>{
      const rising=b.close>=b.open,level=flags[off+i]?.level,ink=level===2?p.spike2:level===1?p.spike1:p.ink;
      g.strokeStyle=ink;g.lineWidth=1;g.beginPath();g.moveTo(x(i),y(b.high));g.lineTo(x(i),y(b.low));g.stroke();
      const bodyTop=Math.min(y(b.open),y(b.close)),bodyH=Math.max(1,Math.abs(y(b.close)-y(b.open)));
      g.fillStyle=rising?p.bg:ink;g.fillRect(x(i)-cw/2,bodyTop,cw,bodyH);
      if(rising)g.strokeRect(x(i)-cw/2,bodyTop,cw,bodyH);
    });
    [[stats.ma30,p.ma30],[stats.ma45,p.ma45],[stats.ma60,p.ma60]].forEach(([a,c])=>line(a,c,y));
    if(typeof window!=='undefined'&&window.RSMarketStructure){
      const smc=window.RSMarketStructure;
      const structure=smc.computeMarketStructure(stats.candles,{tf,marketCode:market,asOfTime:stats.lastCloseTime,onlyClosedBars:true,includeInternal:true});
      smc.drawMarketStructureOverlay(g,structure,{startIdx:off,visibleCount:bars.length,padLeft:left,padTop:top,plotW:right-left,priceH:bottom-top,minP:low,maxP:high,xOfIdx:x,yOfPrice:y,bgColor:p.bg},{showSwingChoch:true,showSwingBos:true,showInternal:true,isCream:true});
    }
    g.font='11px system-ui';g.fillStyle=p.text;g.fillText(tf.toUpperCase()+' · '+bars.length+' 棒',8,14);
    let tx=8;[['MA30',p.ma30],['MA45',p.ma45],['MA60',p.ma60]].forEach(([v,c])=>{g.fillStyle=c;g.fillText(v,tx,25);tx+=37;});
    g.font='10px system-ui';g.fillStyle=p.spike1;g.fillText('突兀量 ≥'+m1+'×',8,h-5);g.fillStyle=p.spike2;g.fillText('≥'+m2+'×',95,h-5);
  }
  const fmt=t=>new Intl.DateTimeFormat('zh-TW',{timeZone:'Asia/Taipei',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23',year:'numeric'}).format(t);
  function twDateCompact(t){const ms=typeof t==='number'?t:Date.parse(t);if(!Number.isFinite(ms))return '00000000';return new Date(ms+8*3600000).toISOString().slice(0,10).replace(/-/g,'');}
  function caseIdOf(r){if(!r||!r.capture_id)return '';const sym=String(r.symbol||r.instrument_id||'CASE').replace(/^BINANCE:/i,'').replace(/\.P$/i,'').replace(/[^A-Za-z0-9]/g,'').toUpperCase().slice(0,16)||'CASE';return 'PL-'+twDateCompact(r.range_start_utc||r.anchor_utc||r.captured_at_utc)+'-'+sym+'-'+String(r.capture_id).slice(0,8).toLowerCase();}
  const labPath=typeof location!=='undefined'&&location.pathname.includes('/pattern-lab/')?'./index.html':'./pattern-lab/index.html';
  const patternLabUrl=cid=>cid?labPath+'#case='+encodeURIComponent(cid):labPath;
  async function readLocalLabFeatures(){if(typeof indexedDB==='undefined')return [];try{if(indexedDB.databases){const dbs=await indexedDB.databases();if(!dbs.some(d=>d.name==='pattern_lab_v1'))return [];}return await new Promise(ok=>{const req=indexedDB.open('pattern_lab_v1');req.onupgradeneeded=()=>{try{req.transaction.abort();}catch{}ok([]);};req.onsuccess=()=>{const d=req.result;if(!d.objectStoreNames.contains('features')){d.close();ok([]);return;}const r=d.transaction('features','readonly').objectStore('features').getAll();r.onsuccess=()=>{d.close();ok(r.result||[]);};r.onerror=()=>{d.close();ok([]);};};req.onerror=()=>ok([]);});}catch{return [];}}
  async function renderSimilarHint(s,token){const box=Q('[data-similar-hint]');if(!box)return;box.hidden=true;box.replaceChildren();if(!window.PatternLabFeatures||!s||!s.high?.length||!s.low?.length)return;const all=await readLocalLabFeatures();if(token!==gen||!all.length)return;const [htf,ltf]=timeframes(s.meta.market);const fakeCap={capture_id:s.captureId||'live',symbol:s.meta.symbol,market:s.meta.market,high_tf:htf,low_tf:ltf,anchor_utc:iso(s.anchor),frozen:{high:asOf(s.high,s.anchor),low:asOf(s.low,s.anchor)},continuation:{high:[],low:[]}};const target=window.PatternLabFeatures.extractCaseFeatures(fakeCap,s.caseId||'__live__',{asOfMs:s.anchor});if(!target)return;const matches=window.PatternLabFeatures.rankSimilarCases(target,all,3);if(token!==gen||!matches.length)return;box.hidden=false;const lbl=document.createElement('span');lbl.textContent='歷史相似案例（僅結構比對，非勝率）：';lbl.style.color='#9aa8b8';box.append(lbl);matches.forEach(m=>{const a=document.createElement('a');a.href=patternLabUrl(m.case_id);a.target='_blank';a.rel='noopener';a.className='dp-link';a.textContent=m.symbol+' '+m.scorePct+'%';box.append(a);});}
  let dialog=null,session=null,timer=null,gen=0;
  function stop(){if(timer){clearInterval(timer);timer=null;}if(dialog)dialog.querySelector('[data-play]').textContent='播放';}
  function setup(){
    if(dialog)return dialog;
    dialog=document.createElement('dialog');dialog.id='rsDynamicDialog';
    dialog.innerHTML='<div class="dp-head"><strong>動態走勢資料庫</strong><span data-title></span><a class="dp-link" data-pattern-lab href="'+labPath+'" target="_blank" rel="noopener">前往 Pattern Lab ↗</a><a class="dp-link" href="'+labPath+'?sync=1" data-cloud-sync target="_blank" rel="noopener">跨裝置同步</a><button data-library>我的收藏</button><button data-close aria-label="關閉">✕</button></div><div class="dp-body"><p data-status role="status"></p><div data-list hidden></div><div data-work hidden><canvas data-background aria-label="1D 背景回放圖" hidden></canvas><div class="dp-tools dp-timeframes"><label>大週期 <select data-high-tf aria-label="大週期"><option value="1d">1D</option><option value="4h">4H</option></select></label><label>小週期 <select data-low-tf aria-label="小週期"><option value="1h">1H</option><option value="30m">30M</option></select></label><span data-tf-info></span></div><div class="dp-charts"><canvas data-high aria-label="高週期回放圖"></canvas><canvas data-low aria-label="低週期回放圖"></canvas></div><p data-time></p><input data-slider type="range" min="0" value="0" aria-label="回放時間軸"><div class="dp-tools"><button data-prev>上一根</button><button data-play>播放</button><button data-next>下一根</button><button data-jump>回錨點</button><button data-anchor>設為錨點</button><button data-reveal>揭示錨點後行情</button><label>速度 <select data-speed><option value="1000">1×</option><option value="500">2×</option><option value="250">4×</option></select></label></div><div class="dp-tools"><button data-reset>重設區間</button><button data-start>從此棒開始</button><button data-end>至此棒結束</button><span data-range></span></div><div class="dp-tools"><label>事件 <select data-event><option value="OTHER">其他 / 喜歡走勢</option><option value="BREAKOUT">突破</option><option value="RETEST">回踩</option><option value="RECLAIM">收復</option><option value="EXTENSION">趨勢延伸</option></select></label><label>私有備註 <input data-note placeholder="可留空" maxlength="1000"></label><button data-save>收藏此區間</button><a class="dp-link dp-open-case" data-open-case href="'+labPath+'" target="_blank" rel="noopener" hidden>在 Pattern Lab 開啟 ↗</a></div><div class="dp-tools" data-similar-hint hidden></div></div></div>';
    const style=document.createElement('style');style.textContent='#rsDynamicDialog{color:#dae5ef;background:#18232f;border:1px solid #3a4a59;border-radius:14px;padding:0;width:min(1100px,96vw);max-width:96vw;max-height:94dvh;overflow:auto;font:14px system-ui}#rsDynamicDialog::backdrop{background:#000b}#rsDynamicDialog .dp-head{position:sticky;top:0;background:#1b2a39;padding:14px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;z-index:1;border-bottom:1px solid #354657}#rsDynamicDialog .dp-head [data-title]{flex:1;color:#a6c4df}#rsDynamicDialog .dp-body{padding:14px}#rsDynamicDialog button,#rsDynamicDialog select,#rsDynamicDialog input:not([type=range]),#rsDynamicDialog a.dp-link{background:#243749;color:#dae5ef;border:1px solid #476078;border-radius:7px;padding:7px 10px;text-decoration:none;display:inline-flex;align-items:center;font-size:13px}#rsDynamicDialog a.dp-link{color:#bae6fd;border-color:#38bdf870;background:#0f293c}#rsDynamicDialog a.dp-open-case{color:#a7f3d0;border-color:#4c947a;background:#143c34;font-weight:600}#rsDynamicDialog button:disabled{opacity:.45;cursor:not-allowed}#rsDynamicDialog [data-save][data-saved="true"]{opacity:1;color:#a7f3d0;background:#143c34;border-color:#4c947a;font-weight:600}#rsDynamicDialog input[type=range]{width:100%;accent-color:#56b6d6}#rsDynamicDialog .dp-charts{display:grid;grid-template-columns:1fr 1fr;gap:9px}#rsDynamicDialog canvas{width:100%;height:290px;border-radius:6px}#rsDynamicDialog canvas[data-background]{height:180px;margin-bottom:8px}#rsDynamicDialog .dp-tools{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin:10px 0}#rsDynamicDialog [data-status]{color:#e1c489;margin:5px 0 12px}#rsDynamicDialog [data-list] button,#rsDynamicDialog [data-list] a.dp-link{margin:4px}#rsDynamicDialog [hidden]{display:none!important}@media(max-width:720px){#rsDynamicDialog .dp-charts{grid-template-columns:1fr}#rsDynamicDialog canvas{height:215px}}';
    document.head.appendChild(style);document.body.appendChild(dialog);
    const q=s=>dialog.querySelector(s),on=(s,fn)=>q(s).addEventListener('click',fn);
    for(const [selector,key] of [['[data-high-tf]','highTf'],['[data-low-tf]','lowTf']]){
      q(selector).addEventListener('change',e=>{if(!session||!session.tfSeries?.[e.target.value])return;stop();session[key]=e.target.value;render();});
    }
    q('[data-slider]').addEventListener('input',e=>{stop();session.cursor=session.visible[Number(e.target.value)];render();});
    on('[data-close]',()=>dialog.close());dialog.addEventListener('close',()=>{gen++;stop();session=null;});
    dialog.addEventListener('keydown',e=>e.stopPropagation());
    dialog.addEventListener('cancel',e=>{e.preventDefault();dialog.close();});
    on('[data-library]',library);
    on('[data-prev]',()=>{stop();step(-1);});on('[data-next]',()=>{stop();step(1);});
    on('[data-jump]',()=>{stop();session.cursor=session.anchor;render();});
    on('[data-play]',()=>{if(timer){stop();return;}if(!session||!session.canPlay){q('[data-status]').textContent=session?.playDisabledReason||'無法播放：目前沒有可回放的時間軸。';return;}if(session.cursor>=session.visible.at(-1)){session.cursor=session.visible[0];render();}q('[data-play]').textContent='暫停';timer=setInterval(()=>{if(!step(1))stop();},+q('[data-speed]').value);});
    on('[data-anchor]',()=>{stop();if(session.saved)return;session.anchorChosen=true;if(session.cursor<session.anchor)session.everRevealed=true;session.anchor=session.cursor;session.start=Math.min(session.start,session.anchor);session.end=Math.max(session.end,session.anchor);render();});
    on('[data-reveal]',()=>{stop();session.revealed=!session.revealed;session.everRevealed ||= session.revealed;if(!session.revealed&&session.cursor>session.anchor)session.cursor=session.anchor;render();});
    on('[data-reset]',()=>{if(session.saved)return;stop();session.start=timeline(asOf(session.high,session.anchor).slice(-240),asOf(session.low,session.anchor).slice(-240))[0]||session.anchor;session.end=session.times.at(-1);render();});
    on('[data-start]',()=>{if(session.saved||session.cursor>session.anchor)return;session.start=session.cursor;render();});
    on('[data-end]',()=>{if(session.saved||session.cursor<session.anchor)return;session.end=session.cursor;render();});
    on('[data-save]',async()=>{
      const s=session;if(!s||s.saved||s.saving)return;
      if(s.legacy&&!s.anchorChosen){q('[data-status]').textContent='請先選擇已閉合的事件棒，再按設為錨點。';return;}
      stop();const eventType=q('[data-event]').value,note=q('[data-note]').value,revealed=s.everRevealed||!!s.legacy;
      s.saving=true;render();
      try{
        const rec=await makeRecord(s.meta,s.high,s.low,s.anchor,s.start,s.end,eventType,note,Date.now(),revealed);
        if(s.legacy)rec.legacy_case_id=s.legacy;
        const added=await save(rec);
        if(session!==s)return;
        if(added){
          s.saved=true;s.captureId=rec.capture_id;s.caseId=caseIdOf(rec);s.note=rec.feedback.note;s.eventType=rec.event_type;
          q('[data-status]').textContent='已收藏到此瀏覽器（與 Pattern Lab 即時共享）。可點「在 Pattern Lab 開啟」深入回放。';
        }else{
          const stored=(await getAll()).find(r=>r.capture_id===rec.capture_id);
          if(session!==s)return;
          if(!stored)throw Error('找不到原收藏紀錄，請重新開啟我的收藏');
          const high=stored.frozen.high.concat(stored.continuation.high),low=stored.frozen.low.concat(stored.continuation.low),anchor=Date.parse(stored.anchor_utc);
          const storedTimes=timeline(high,low),storedStart=Date.parse(stored.range_start_utc),storedEnd=Date.parse(stored.range_end_utc),storedInitial=initialReplay({times:storedTimes,start:storedStart,end:storedEnd,anchor,rangeRequest:isRangeRequest(stored)});
          display({meta:stored,captureId:stored.capture_id,caseId:caseIdOf(stored),high,low,times:storedTimes,anchor,start:storedStart,end:storedEnd,cursor:storedInitial.cursor,revealed:storedInitial.revealed,everRevealed:stored.feedback.future_revealed,saved:true,eventType:stored.event_type,note:stored.feedback.note});
          q('[data-status]').textContent='相同標的、事件與錨點已收藏；未覆寫，顯示原收藏區間。';
        }
      }catch(e){if(session===s)q('[data-status]').textContent='收藏失敗：'+e.message;}
      finally{s.saving=false;if(session===s)render();}
    });
    window.addEventListener('storage',e=>{if(e.key==='pl-cloud-change'&&dialog.open&&!q('[data-list]').hidden)library();});
    document.addEventListener('visibilitychange',()=>{if(!document.hidden&&dialog.open&&!q('[data-list]').hidden)library();});
    window.addEventListener('resize',()=>{if(dialog.open&&session&&!q('[data-work]').hidden)render();});
    return dialog;
  }
  const Q=s=>dialog.querySelector(s);
  function step(d){const i=session.visible.indexOf(session.cursor),n=i+d;if(n<0||n>=session.visible.length)return false;session.cursor=session.visible[n];render();return n<session.visible.length-1;}
  function render(){
    const s=session;if(!s)return;
    const view=replayView({times:s.times,start:s.start,end:s.end,anchor:s.anchor,revealed:s.revealed,rangeRequest:isRangeRequest(s.meta)});
    s.visible=view.visible;s.canPlay=view.canPlay;s.playDisabledReason=view.playDisabledReason;
    if(s.visible.length&&!s.visible.includes(s.cursor))s.cursor=s.visible.at(-1);
    if(!s.visible.length&&!Number.isFinite(s.cursor))s.cursor=s.anchor;
    Q('[data-slider]').max=Math.max(0,s.visible.length-1);Q('[data-slider]').value=Math.max(0,s.visible.indexOf(s.cursor));
    const playBtn=Q('[data-play]');playBtn.disabled=!s.canPlay&&!timer;playBtn.title=s.playDisabledReason||'播放回放（圖表只顯示游標前的閉合 K 線）';if(!timer)playBtn.textContent='播放';
    const [h,l]=timeframes(s.meta.market);
    if(!s.tfSeries&&TF)s.tfSeries=TF.build(s.meta,s.high,s.low);
    const series=s.tfSeries||{[h]:{bars:s.high},[l]:{bars:s.low}};
    const highTf=s.highTf||h,lowTf=s.lowTf||l;
    for(const [selector,tf] of [['[data-high-tf]',highTf],['[data-low-tf]',lowTf]]){
      const sel=Q(selector);sel.value=tf;[...sel.options].forEach(opt=>{opt.disabled=!series[opt.value];opt.textContent=opt.value.toUpperCase()+(opt.disabled?'（未收藏）':'');});
    }
    Q('[data-tf-info]').textContent=TF?highTf.toUpperCase()+' '+TF.description(series[highTf],s.cursor)+' ｜ '+lowTf.toUpperCase()+' '+TF.description(series[lowTf],s.cursor):'';
    const z=PR.sliceDualTimeframeAsOf(series[highTf].bars,series[lowTf].bars,s.cursor,'SMA',90);
    draw(Q('[data-high]'),z.high,highTf,s.meta.market);draw(Q('[data-low]'),z.low,lowTf,s.meta.market);
    const bg=Q('[data-background]');bg.hidden=!s.meta.background||highTf==='1d';
    if(!bg.hidden){const daily=s.meta.background.bars;const d=PR.sliceDualTimeframeAsOf(daily,daily,s.cursor,'SMA',90);draw(bg,d.high,'1d',s.meta.market);}
    const rangeCase=isRangeRequest(s.meta);
    Q('[data-time]').textContent='游標 '+fmt(s.cursor)+' TST · '+iso(s.cursor)+' | '+(s.meta.market==='CRYPTO'?'實際閉合時間':'保守可知時間（非確切收盤）')+' · '+(s.revealed?(rangeCase?'指定區間回顧（游標後 K 線未顯示）':'已揭示錨點後'):'未來已隱藏');
    Q('[data-range]').textContent='開始 '+fmt(s.start)+' · '+(rangeCase?'區間起點（非進場）':'錨點')+' '+fmt(s.anchor)+' · '+(s.revealed?'結束 '+fmt(s.end):'結束：錨點後隱藏')+(s.playDisabledReason?' · '+s.playDisabledReason:'');
    Q('[data-reveal]').textContent=rangeCase?(s.revealed?'改盲測（隱藏區間後段）':'揭示完整區間'):(s.revealed?'隱藏錨點後行情':'揭示錨點後行情');
    Q('[data-jump]').textContent=rangeCase?'回區間起點':'回錨點';
    const locked=!!(s.saved||s.saving),saveBtn=Q('[data-save]');
    Q('[data-reset]').disabled=Q('[data-anchor]').disabled=Q('[data-start]').disabled=Q('[data-end]').disabled=saveBtn.disabled=locked;
    saveBtn.textContent=s.saved?'✓ 已收藏':s.saving?'收藏中…':'收藏此區間';saveBtn.dataset.saved=String(!!s.saved);
    const openLink=Q('[data-open-case]');const cid=s.caseId||(s.meta?.capture_id?caseIdOf(s.meta):'');
    if(openLink){openLink.hidden=!(s.saved&&cid);if(cid)openLink.href=patternLabUrl(cid);}
    Q('[data-note]').disabled=Q('[data-event]').disabled=locked; if(s.saved){Q('[data-note]').value=s.revealed?s.note||'':'';Q('[data-event]').value=s.revealed?s.eventType||'OTHER':'OTHER';}
  }
  function display(s){session=s;Q('[data-library]').hidden=false;Q('[data-list]').hidden=true;Q('[data-work]').hidden=false;Q('[data-title]').textContent=s.meta.symbol;Q('[data-note]').value=s.note||'';Q('[data-event]').value=s.eventType||'OTHER';Q('[data-status]').textContent=s.meta.market==='CRYPTO'?'只顯示游標前的閉合 K 線。':'股票 Proxy 無實際 closeTime；採下一根已觀測棒的開盤時間作保守界線，尾棒不使用。僅供回放，不作正式評級證據。';render();renderSimilarHint(s,gen).catch(()=>{});}
  let stockProxyProvider=null,chartSettingsProvider=null;
  function configure(options){stockProxyProvider=options?.stockProxyProvider||null;chartSettingsProvider=options?.chartSettingsProvider||null;}
  function showRangeRecord(r){
    const high=r.frozen.high.concat(r.continuation.high),low=r.frozen.low.concat(r.continuation.low),anchor=Date.parse(r.anchor_utc);
    const times=timeline(high,low),start=Date.parse(r.range_start_utc),end=Date.parse(r.range_end_utc);
    const initial=initialReplay({times,start,end,anchor,rangeRequest:isRangeRequest(r)});
    display({meta:r,captureId:r.capture_id,caseId:caseIdOf(r),high,low,times,anchor,start,end,cursor:initial.cursor,revealed:initial.revealed,everRevealed:true,saved:true,eventType:r.event_type,note:r.feedback.note});
    Q('[data-status]').textContent='指定區間已收藏。研究起點非進場訊號；完整區間可直接播放，圖表只顯示游標前的閉合 K 線，或點「在 Pattern Lab 開啟」研究。'+(r.market==='CRYPTO'?'日線背景與雙週期同步。'+(r.background.bars.filter(c=>c.closeTime<=anchor).length<60?' 1D 前置 SMA60 不足，僅顯示實際可得行情。':''):'股票採下一根已觀測棒的開盤作保守可知時間（非確切收盤），末段可能延後至區間外而未顯示。');
  }
  function mountRange(parent,token){
    const box=document.createElement('details');box.style.cssText='padding:10px;border:1px solid #395268;border-radius:9px;margin:0 0 12px;box-sizing:border-box;';
    box.innerHTML='<summary style="font-weight:600;cursor:pointer;padding:4px 0">＋ 指定區間收藏</summary><form data-range-form style="margin-top:10px;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr));gap:9px;align-items:end"><label>市場<br><select name="market"><option value="CRYPTO">Binance 永續</option><option value="TW">台股</option><option value="US">美股</option></select></label><label data-board hidden>交易板別<br><select name="board"><option value="TWSE">上市</option><option value="TPEX">上櫃</option></select></label><label>標的代號<br><input name="symbol" required maxlength="40" autocomplete="off" placeholder="LISTAUSDT.P"></label><label>開始日期（TST）<br><input type="date" name="startDate" required><input type="time" name="startTime" aria-label="開始時間（選填）"></label><label>結束日期（TST）<br><input type="date" name="endDate" required><input type="time" name="endTime" aria-label="結束時間（選填）"></label><label>備註（選填）<br><input name="note" maxlength="1000" placeholder="喜歡的走勢"></label><button type="submit">建立並收藏</button></form><p data-range-help style="font-size:12px;color:#a8becb;line-height:1.5;margin-bottom:0">時間可留空，預設整日；一天至 120 天，僅收錄真實已閉合棒。</p>';
    const form=box.querySelector('form'),fields=form.elements,help=box.querySelector('[data-range-help]'),submit=form.querySelector('button');
    box.querySelectorAll('input,select').forEach(e=>e.style.cssText='display:block;width:100%;max-width:100%;min-width:0;box-sizing:border-box;margin-top:3px');box.querySelectorAll('label').forEach(e=>e.style.minWidth='0');
    const yesterday=new Date(Date.now()+8*3600000-86400000).toISOString().slice(0,10);fields.startDate.value=fields.endDate.value=yesterday;
    const update=()=>{const m=fields.market.value;box.querySelector('[data-board]').hidden=m!=='TW';fields.symbol.placeholder=m==='CRYPTO'?'LISTAUSDT.P':m==='TW'?'2330 / TPEX:5274':'AAPL / NYSE:BRK.B';help.textContent=(m==='CRYPTO'?'1D／4H／30M · ': '1D／1H · 股票受現有行情代理歷史範圍限制 · ')+'時間可留空，預設整日；單次最多 120 天。';};fields.market.onchange=update;update();
    form.onsubmit=async e=>{e.preventDefault();if(token!==gen||submit.disabled)return;submit.disabled=true;try{
      const values=Object.fromEntries(new FormData(form)),req=window.RSRangeSource.request(values);
      Q('[data-status]').textContent='讀取 '+req.symbol+' 指定區間及均線暖身行情…';
      const data=await window.RSRangeSource.load(req,fetch,stockProxyProvider?.());
      if(token!==gen)return;
      const record=await makeRangeRecord(req,data,values.note);
      if(token!==gen)return;
      const added=await save(record);
      if(token!==gen)return;
      if(added)showRangeRecord(record);else{const stored=(await getAll()).find(r=>r.capture_id===record.capture_id);if(token!==gen)return;showRangeRecord(stored||record);Q('[data-status]').textContent='相同標的與區間已收藏，未覆寫；顯示原紀錄。';}
    }catch(e){if(token===gen)Q('[data-status]').textContent='未收藏：'+e.message;}finally{submit.disabled=false;}};
    parent.prepend(box);
  }
  async function library(){setup();if(!dialog.open)dialog.showModal();const token=++gen;stop();session=null;Q('[data-work]').hidden=true;Q('[data-list]').hidden=false;Q('[data-title]').textContent='';Q('[data-library]').hidden=true;Q('[data-list]').replaceChildren();Q('[data-status]').textContent='正在讀取本機收藏…';try{const records=await getAll();if(token!==gen)return;Q('[data-status]').textContent=records.length+' 筆動態收藏 · 與 Pattern Lab 同源本機共享';const list=Q('[data-list]'),backup=document.createElement('details'),backupSummary=document.createElement('summary');backupSummary.textContent='備份與批次匯入';backup.style.cssText='margin:10px 0;padding:8px 0;border-top:1px solid #354657';backup.append(backupSummary);const exportBtn=document.createElement('button');exportBtn.textContent='匯出全部私有 JSON';exportBtn.disabled=!records.length;exportBtn.onclick=()=>download(records).catch(e=>{Q('[data-status]').textContent='匯出失敗：'+e.message;});backup.append(exportBtn);const saveBtn=document.createElement('button');saveBtn.textContent='另存至 Drive 電腦同步資料夾';saveBtn.disabled=!records.length||typeof window.showSaveFilePicker!=='function';saveBtn.onclick=async()=>{try{await saveToFolder(records);Q('[data-status]').textContent='已寫入你選擇的本機檔案；若為 Drive 電腦同步資料夾，請確認 Drive 上傳完成。';}catch(e){if(e.name!=='AbortError')Q('[data-status]').textContent='另存失敗：'+e.message;}};backup.append(saveBtn);const picker=document.createElement('input');picker.type='file';picker.accept='.json,application/json';picker.multiple=true;picker.hidden=true;const importBtn=document.createElement('button');importBtn.textContent='批次匯入私有 JSON（防重複）';importBtn.onclick=()=>picker.click();picker.onchange=async()=>{const files=Array.from(picker.files||[]);if(!files.length)return;importBtn.disabled=true;try{let added=0,duplicates=0,conflicts=0;for(const f of files){if(f.size>25*1024*1024)throw Error(f.name+' 超過 25 MB，請分批');const result=await importBackup(JSON.parse(await f.text()));added+=result.added;duplicates+=result.duplicates;conflicts+=result.conflicts;}if(token!==gen)return;await library();Q('[data-status]').textContent='批次匯入完成：新增 '+added+'、重複略過 '+duplicates+'、衝突保留原版 '+conflicts+'。';}catch(e){if(token===gen)Q('[data-status]').textContent='匯入失敗，原資料保留：'+e.message;}finally{importBtn.disabled=false;picker.value='';}};backup.append(importBtn,picker);if(token!==gen)return;const labEntry=document.createElement('div');labEntry.style.cssText='margin:0 0 10px;display:flex;align-items:center;gap:8px;flex-wrap:wrap';const labLink=document.createElement('a');labLink.href=patternLabUrl('');labLink.target='_blank';labLink.rel='noopener';labLink.className='dp-link';labLink.textContent='開啟 Pattern Lab｜走勢研究室（圖牆・分類・相似度・Notion） ↗';labEntry.append(labLink);list.append(labEntry);if(window.RSRangeSource)mountRange(list,token);if(!records.length){const empty=document.createElement('p');empty.textContent='還沒有動態收藏。';list.append(empty);}records.sort((a,b)=>b.captured_at_utc.localeCompare(a.captured_at_utc)).forEach(r=>{const row=document.createElement('div'),b=document.createElement('button');b.textContent=r.symbol+' · '+(r.range_request?fmt(Date.parse(r.range_request.start_utc))+' – '+fmt(Date.parse(r.range_request.end_utc)):fmt(Date.parse(r.anchor_utc)))+(r.legacy_case_id?' · 歷史遷移':'');b.onclick=()=>{if(r.range_request){showRangeRecord(r);return;}const high=r.frozen.high.concat(r.continuation.high),low=r.frozen.low.concat(r.continuation.low),anchor=Date.parse(r.anchor_utc);display({meta:r,captureId:r.capture_id,caseId:caseIdOf(r),high,low,times:timeline(high,low),anchor,start:Date.parse(r.range_start_utc),end:Date.parse(r.range_end_utc),cursor:anchor,revealed:false,everRevealed:r.feedback.future_revealed,saved:true,eventType:r.event_type,note:r.feedback.note});};const openLab=document.createElement('a');openLab.href=patternLabUrl(caseIdOf(r));openLab.target='_blank';openLab.rel='noopener';openLab.className='dp-link';openLab.textContent='Pattern Lab ↗';const single=document.createElement('button');single.textContent='匯出此案例';single.onclick=()=>download([r]).catch(e=>{Q('[data-status]').textContent='匯出失敗：'+e.message;});row.append(b,openLab,single);list.append(row);});list.append(backup);}catch(e){if(token===gen)Q('[data-status]').textContent='無法開啟本機收藏：'+e.message;}}
  async function open(item,fetcher){
    setup();if(!dialog.open)dialog.showModal();const token=++gen;stop();session=null;Q('[data-title]').textContent=item.displaySymbol;Q('[data-library]').hidden=false;Q('[data-work]').hidden=true;Q('[data-list]').hidden=true;Q('[data-status]').textContent='讀取雙週期行情…';
    try{const meta=instrument(item),[h,l]=timeframes(meta.market),[rh,rl]=await Promise.all([fetcher(item,h),fetcher(item,l)]);if(token!==gen)return;if(meta.market!=='CRYPTO'){if(rh?.market!==rl?.market||rh?.currency!==rl?.currency||!rh?.market||rh?.currency!==(meta.market==='TW'?'TWD':'USD'))throw Error('股票雙週期交易所或幣別不一致');meta.observed_exchange=rh.market;meta.currency=rh.currency;}else{meta.observed_exchange='BINANCE';meta.currency='USDT';}const now=Date.now(),high=normalize(rh,h,meta.market,now),low=normalize(rl,l,meta.market,now),times=timeline(high,low);if(!times.length||!timeline(high.slice(-240),low.slice(-240)).length)throw Error('雙週期不足 60 根已知棒，暫不能回放');const anchor=times.at(-1),start=timeline(high.slice(-240),low.slice(-240))[0];display({meta,high,low,times,anchor,start,end:anchor,cursor:anchor,revealed:false,everRevealed:false,saved:false});}catch(e){if(token===gen)Q('[data-status]').textContent='待確認：'+e.message;}
  }
  return {normalize,asOf,timeline,slice,isRangeRequest,replayView,initialReplay,makeRecord,makeRangeRecord,instrument,validateBackup,importBackup,caseIdOf,patternLabUrl,open,library,configure};
});
