/* Private legacy reference catalog. No network or account access, apart from explicit source links. */
(function(root,factory){
 if(typeof module==='object'&&module.exports)module.exports=factory();else root.RSLegacyPattern=factory();
})(typeof self!=='undefined'?self:this,function(){
 'use strict';
 const STATUS='PRIVATE_LEGACY_REFERENCE_NOT_PUBLISHABLE',version='0.1.0';
 const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(v);
 const str=(v,n=200)=>typeof v==='string'&&v.length<=n;
 const date=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
 function source(v){if(v==null)return null;try{const u=new URL(v);if(u.protocol==='https:'&&['app.notion.com','www.notion.so','notion.so'].includes(u.hostname)&&!u.username&&!u.password)return u.href;}catch{}throw Error('不支援的原始來源連結');}
 function validate(p){
  if(!p||p.schema_version!==version||p.status!==STATUS||!Array.isArray(p.records)||p.records.length>1000||!Array.isArray(p.resources)||p.resources.length>100)throw Error('不支援的舊圖庫格式');
  const seen=new Set();
  const records=p.records.map(r=>{
   if(!r||!str(r.case_id,150)||!r.case_id||seen.has(r.case_id)||![r.symbol,r.market,r.category,r.date_label].every(v=>str(v,300))||!Array.isArray(r.timeframes)||r.timeframes.length>10||!r.timeframes.every(v=>str(v,30))||!Array.isArray(r.image_ids)||r.image_ids.length>100||!r.image_ids.every(id)||!Number.isInteger(r.image_count)||r.image_count<r.image_ids.length||r.image_count>100||!str(r.description,16000)||typeof r.association_uncertain!=='boolean'||!(r.historical_potential_r===null||Number.isFinite(r.historical_potential_r)))throw Error('案例欄位不合法：'+String(r?.case_id||''));
   seen.add(r.case_id);
   if(r.reference_status!==(r.image_ids.length?'STATIC_ORIGINAL_AVAILABLE':'TEXT_STRUCTURE_ONLY')||!['PENDING_ANCHOR','PENDING_RAW_CANDLES_AND_ANCHOR'].includes(r.replay_status))throw Error('舊圖庫不得標示為已回放');
   let historical_window;
   if(r.historical_window){const w=r.historical_window;if(!/^([A-Z0-9]{1,24})USDT$/.test(w.symbol)||!date(w.start_tst)||!date(w.end_tst)||Date.parse(w.end_tst)<Date.parse(w.start_tst)||Date.parse(w.end_tst)-Date.parse(w.start_tst)>6*864e5||!str(w.note,1000)||r.market!=='Crypto Perpetual'||r.association_uncertain||r.replay_status!=='PENDING_RAW_CANDLES_AND_ANCHOR')throw Error('歷史區間無效');historical_window={symbol:w.symbol,start_tst:w.start_tst,end_tst:w.end_tst,note:w.note};}
   return {case_id:r.case_id,symbol:r.symbol,market:r.market,category:r.category,timeframes:r.timeframes,reference_status:r.reference_status,replay_status:r.replay_status,date_label:r.date_label,image_ids:r.image_ids,image_count:r.image_count,source_url:source(r.source_url),description:r.description,historical_potential_r:r.historical_potential_r,association_uncertain:r.association_uncertain,...(historical_window?{historical_window}:{})};
  });
  const resources=p.resources.map(r=>{if(!r||!str(r.title,200)||!id(r.drive_id))throw Error('來源索引不合法');return {title:r.title,drive_id:r.drive_id};});
  return {schema_version:version,status:STATUS,records,resources};
 }
 function db(){return new Promise((ok,no)=>{const r=indexedDB.open('rs_legacy_patterns_v1',1);r.onupgradeneeded=()=>r.result.createObjectStore('catalog');r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error);});}
 async function read(){const d=await db();try{return await new Promise((ok,no)=>{const r=d.transaction('catalog').objectStore('catalog').get('private');r.onsuccess=()=>ok(r.result||{schema_version:version,status:STATUS,records:[],resources:[]});r.onerror=()=>no(r.error);});}finally{d.close();}}
 async function merge(payload){const p=validate(payload),d=await db();try{return await new Promise((ok,no)=>{const t=d.transaction('catalog','readwrite'),s=t.objectStore('catalog'),req=s.get('private');let added=0,duplicates=0,conflicts=0;req.onsuccess=()=>{const old=req.result||{schema_version:version,status:STATUS,records:[],resources:[]},m=new Map(old.records.map(r=>[r.case_id,r]));for(const r of p.records){if(!m.has(r.case_id)){m.set(r.case_id,r);added++;}else if(JSON.stringify(m.get(r.case_id))===JSON.stringify(r))duplicates++;else conflicts++;}const resources=new Map(old.resources.map(r=>[r.drive_id,r]));for(const r of p.resources)if(!resources.has(r.drive_id))resources.set(r.drive_id,r);s.put({...old,records:[...m.values()],resources:[...resources.values()]},'private');};t.oncomplete=()=>ok({added,duplicates,conflicts});t.onerror=t.onabort=()=>no(t.error||Error('舊圖庫未儲存'));});}finally{d.close();}}
 const el=(tag,text)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;return e;};
 function link(title,url){const a=el('a',title);a.href=url;a.target='_blank';a.rel='noopener noreferrer';a.style.color='#92c9ff';a.style.marginRight='12px';return a;}
 const drive=id=>'https://drive.google.com/file/d/'+id+'/view';
 async function mount(parent,openHistorical,report){
  const box=el('section');box.style.cssText='margin:16px 0;border-top:1px solid #354657;padding-top:12px';parent.prepend(box);
  const p=await read();if(!box.isConnected)return;
  box.append(el('h3','歷史走勢圖庫 · '+p.records.length+' 筆'));
  const desc=el('p','舊圖與索引是私人參考，非已驗證回放。僅匯入私有 JSON；不自動連接 Drive。');box.append(desc);
  const input=el('input');input.type='file';input.accept='.json,application/json';input.hidden=true;
  const btn=el('button','匯入 Drive 舊圖庫 JSON');btn.onclick=()=>input.click();
  input.onchange=async()=>{const f=input.files[0];if(!f)return;btn.disabled=true;try{if(f.size>10*1024*1024)throw Error('檔案超過 10 MB');const r=await merge(JSON.parse(await f.text()));await mountReplace();report('舊圖庫匯入：新增 '+r.added+'、重複 '+r.duplicates+'、衝突保留原版 '+r.conflicts+'。');}catch(e){report('匯入失敗：'+e.message);}finally{btn.disabled=false;input.value='';}};
  const mountReplace=async()=>{if(!box.isConnected)return;box.remove();await mount(parent,openHistorical,report);};
  const exp=el('button','匯出舊圖庫 JSON');exp.disabled=!p.records.length;exp.onclick=()=>{const u=URL.createObjectURL(new Blob([JSON.stringify(p,null,2)],{type:'application/json'}));const a=el('a');a.href=u;a.download='rs-pattern-legacy-private.json';a.click();setTimeout(()=>URL.revokeObjectURL(u),1000);};
  box.append(btn,input,exp);
  if(!p.records.length)return;
  const search=el('input');search.placeholder='搜尋標的、型態、案例';search.style.cssText='width:min(300px,90%);margin:6px';const filter=el('select');for(const [v,l] of [['','全部'],['STATIC_ORIGINAL_AVAILABLE','有原圖'],['TEXT_STRUCTURE_ONLY','文字／索引'],['WINDOW','可嘗試歷史行情'],['CRV','CRV 圖庫'],['FAIL','失敗樣本']]){const o=el('option',l);o.value=v;filter.append(o);}
  const rows=el('div');box.append(search,filter,rows);
  const render=()=>{rows.replaceChildren();const q=search.value.toLowerCase(),f=filter.value;const matches=p.records.filter(r=>(!f||r.reference_status===f||f==='WINDOW'&&r.historical_window||f==='CRV'&&r.case_id.startsWith('CRV-')||f==='FAIL'&&r.category==='failure_pattern')&&[r.symbol,r.case_id,r.description].join(' ').toLowerCase().includes(q));rows.append(el('p',matches.length+' 筆符合'));for(const r of matches){const d=el('details');d.style.cssText='padding:8px 4px;border-bottom:1px solid #354657';d.append(el('summary',r.symbol+' · '+r.timeframes.join('/')+' · '+(r.image_ids.length?'原圖 '+r.image_ids.length:'文字索引')+(r.historical_window?' · 歷史區間':'')+(r.association_uncertain?' · 配對待核':'') ));const note=el('p',r.date_label+'｜'+r.case_id+'｜未確認回放錨點');d.append(note);const body=el('p',r.description||'原始標註待補');body.style.whiteSpace='pre-wrap';d.append(body);if(r.historical_potential_r!==null)d.append(el('p','歷史潛在 R：'+r.historical_potential_r+'R（非實盤結果，不代表勝率）'));r.image_ids.forEach((v,i)=>d.append(link('原圖 '+(i+1),drive(v))));if(r.source_url)d.append(link('Notion 來源',r.source_url));if(r.historical_window){const b=el('button','載入歷史 K 線／選錨點');b.onclick=()=>openHistorical(r);d.append(el('p',r.historical_window.note),b);}else d.append(el('p','待核對日期、合約與錨點後才可建立動態回放。'));rows.append(d);}};
  search.oninput=filter.onchange=render;render();
  if(p.resources.length){const refs=el('details');refs.append(el('summary','完整來源與交易原則'));for(const r of p.resources){const line=el('div');line.append(link(r.title,drive(r.drive_id)));refs.append(line);}box.append(refs);}
 }
 let retryAfter=0;
 async function historicalCandles(w,fetcher=fetch,now=Date.now()){
  if(!w||!/^([A-Z0-9]{1,24})USDT$/.test(w.symbol)||!date(w.start_tst)||!date(w.end_tst))throw Error('歷史行情區間不合法');
  const start=Date.parse(w.start_tst+'T00:00:00+08:00'),end=Date.parse(w.end_tst+'T00:00:00+08:00')+864e5;
  if(end<=start||end-start>7*864e5||end>now)throw Error('歷史行情區間超限或未收盤');
  if(now<retryAfter)throw Error('Binance 暫停請求，請等待退避');
  const get=async(tf,step)=>{
   const first=Math.floor(start/step)*step-150*step,last=Math.floor(end/step)*step,limit=(last-first)/step;
   const url=new URL('https://fapi.binance.com/fapi/v1/klines');url.search=new URLSearchParams({symbol:w.symbol,interval:tf,startTime:String(first),endTime:String(last-1),limit:String(limit)});
   const ac=new AbortController(),timer=setTimeout(()=>ac.abort(),18000);
   try{
    const resp=await fetcher(url.href,{signal:ac.signal,cache:'no-store',credentials:'omit'});
    if(!resp.ok){if([418,429,403,451].includes(resp.status))retryAfter=Math.max(now+300000,now+(Number(resp.headers.get('Retry-After'))||0)*1000);throw Error('Binance HTTP '+resp.status);}
    if(!(resp.headers.get('Content-Type')||'').toLowerCase().includes('json'))throw Error('Binance 非 JSON');
    const raw=await resp.json();
    if(!Array.isArray(raw)||raw.length!==limit)throw Error(tf+' 歷史資料不完整：'+(Array.isArray(raw)?raw.length:0)+'/'+limit);
    const candles=raw.map((k,i)=>{if(!Array.isArray(k)||k.length<7)throw Error('K 棒欄位缺失');const c={time:Number(k[0]),open:Number(k[1]),high:Number(k[2]),low:Number(k[3]),close:Number(k[4]),volume:Number(k[5]),closeTime:Number(k[6])+1};if(!Object.values(c).every(Number.isFinite)||c.time!==first+i*step||c.closeTime!==c.time+step||c.closeTime>last||c.low<=0||c.high<Math.max(c.open,c.close,c.low)||c.low>Math.min(c.open,c.close)||c.volume<0)throw Error(tf+' 歷史行情缺棒或非法時間');return c;});
    return {candles};
   }finally{clearTimeout(timer);}
  };
  const high=await get('4h',144e5),low=await get('30m',18e5);
  return {high,low,start,end};
 }
 return {validate,merge,read,mount,historicalCandles};
});
