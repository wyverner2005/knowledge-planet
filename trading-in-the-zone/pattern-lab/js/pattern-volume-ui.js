(function(root){
  'use strict';
  const V=root.PatternLabVolume,$=id=>document.getElementById(id);
  const date=t=>new Date(t).toLocaleString('zh-TW',{timeZone:'Asia/Taipei',hour12:false});
  const num=(n,d=2)=>Number.isFinite(n)?n.toFixed(d):'—';
  const safe=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let api,lastKey='',busy=false;
  const series=(d,tf)=>d.tfSeries[tf]?.bars||[];
  const onBar=(d,tf,t)=>series(d,tf).find(b=>b.time===t&&V.closeTime(b)<=d.cursorMs);
  const events=d=>d.meta.volume_events||[];
  const visible=d=>events(d).filter(e=>onBar(d,e.tf,e.t0));
  function selected(d){return d.volumeSelection&&onBar(d,d.volumeSelection.tf,d.volumeSelection.time)}
  function markers(d,tf){
    return visible(d).filter(e=>e.tf===tf).flatMap(e=>[['T0',e.t0],['T1',e.t1],['T2',e.t2]].filter(([l,t])=>t!==null&&onBar(d,e.tf,t)&&(l==='T0'||d.revealed)).map(([label,time])=>({label,time})));
  }
  function render(d,force=false){
    if(!d||$('panelVolume').hidden)return;
    const sel=selected(d),list=visible(d);
    if(!list.some(e=>e.id===d.volumeActive))d.volumeActive=list.at(-1)?.id||'';
    const e=list.find(x=>x.id===d.volumeActive);
    const tf=d.volumeScanTf&&d.tfSeries[d.volumeScanTf]?d.volumeScanTf:d.lowTf;
    const key=JSON.stringify([d.meta.case_id,d.cursorMs,d.revealed,d.volumeSelection,d.volumeActive,events(d),tf,d.volumeScan]);
    if(key===lastKey&&!force)return;lastKey=key;
    $('volSelection').textContent=sel?d.volumeSelection.tf.toUpperCase()+' · '+date(sel.time)+' · 收 '+sel.close:'請點選圖上的已收盤 K 線';
    $('volT0').disabled=!sel||busy;
    $('volT1').disabled=!d.revealed||!e||!sel||d.volumeSelection.tf!==e.tf||sel.time<e.t0||busy;
    $('volT2').disabled=!d.revealed||!e||!sel||d.volumeSelection.tf!==e.tf||sel.time<(e.t1??e.t0)||busy;
    $('volEvents').innerHTML='<option value="">選擇事件</option>'+list.map(x=>'<option value="'+safe(x.id)+'">'+x.tf.toUpperCase()+' · '+date(x.t0)+' · '+V.CATEGORIES[x.category]+'</option>').join('');
    $('volEvents').value=d.volumeActive;
    $('volScanTf').innerHTML=V.TFS.filter(t=>d.tfSeries[t]).map(t=>'<option value="'+t+'">'+t.toUpperCase()+'</option>').join('');
    $('volScanTf').value=tf;
    const scan=d.volumeScan;
    const candidates=scan&&scan.tf===tf&&scan.cursor===d.cursorMs?scan.items:[];
    $('volScanInfo').textContent=scan&&scan.cursor===d.cursorMs&&scan.tf===tf?('符合 '+candidates.length+' 筆（最多列出最近 50 筆）'):'RVOL ≥ 2.5 或百分位 ≥ 95 或 robust Z ≥ 3.5；僅候選。';
    $('volCandidates').innerHTML=candidates.slice(-50).reverse().map(x=>'<button type="button" class="pl-btn pl-btn-sm vol-candidate" data-t0="'+x.t0+'">'+date(x.t0)+' · '+V.CATEGORIES[x.category]+' · '+x.hits.join('/')+' · RVOL '+num(x.rvol)+'</button>').join('');
    $('volEdit').hidden=!e;
    if(!e){$('volMetrics').innerHTML='';return}
    const info=V.inspect(series(d,e.tf),d.cursorMs,e.tf,d.capture.market,e,d.revealed);
    if(!info)return;
    $('volCategory').value=e.category;
    const canSeeEntry=d.revealed&&!!onBar(d,e.tf,e.t1);
    const sameFields=(d.volumeFormCanSee===canSeeEntry&&d.volumeFormId===e.id&&d.volumeFormReveal===d.revealed&&d.volumeFormT1===e.t1&&d.volumeFormSL===e.sl&&d.volumeFormEntry===e.entry);
    if(!sameFields){
      $('volEntry').value=d.revealed&&onBar(d,e.tf,e.t1)?e.entry??'':'';
      $('volSL').value=d.revealed&&onBar(d,e.tf,e.t1)?e.sl??'':'';
      d.volumeFormCanSee=canSeeEntry;d.volumeFormId=e.id;d.volumeFormReveal=d.revealed;d.volumeFormT1=e.t1;d.volumeFormSL=e.sl;d.volumeFormEntry=e.entry;
    }
    $('volRisk').hidden=!d.revealed;
    $('volRiskSave').disabled=!d.revealed||!onBar(d,e.tf,e.t1)||busy;
    $('volEventTimes').textContent='T0 '+date(e.t0)+(d.revealed&&onBar(d,e.tf,e.t1)?' · T1 '+date(e.t1):'')+(d.revealed&&onBar(d,e.tf,e.t2)?' · T2 '+date(e.t2):'');
    let structure='—';
    try{
      const smc=root.RSMarketStructure||root.MarketStructure;
      if(smc?.computeMarketStructure){
        const s=smc.computeMarketStructure(series(d,e.tf),{tf:e.tf,marketCode:d.capture.market,asOfTime:V.closeTime(onBar(d,e.tf,e.t0)),onlyClosedBars:true,includeInternal:false});
        if(s.latestSwingEvent)structure=s.latestSwingEvent.type+' '+s.latestSwingEvent.direction;
      }
    }catch(_){}
    const rows=[['量能 RVOL',num(info.rvol)+'×'],['120 根百分位',num(info.percentile,1)+'%'],['Robust Z',num(info.z)],['有效基準樣本',info.n20+'/20 · '+info.n+'/120'],['實體／上影／下影',num(info.body===null?null:info.body*100,0)+'% / '+num(info.upper===null?null:info.upper*100,0)+'% / '+num(info.lower===null?null:info.lower*100,0)+'%'],['均線',info.bull?'30 > 45 > 60':info.bear?'30 < 45 < 60':'未多空排列／不足'],['MA30 五根斜率',num(info.slope)+'%'],['前 20 根區間 / ATR',num(info.rangeAtr)],['T0 結構（最近）',structure],['量化分類參考',V.CATEGORIES[info.category]]];
    const o=info.outcome;
    if(o){
      rows.push(['樣本狀態',o.complete?'已到 T2':'截至游標（暫定）'],['T0 後漲／跌幅',num(o.upPct)+'% / '+num(o.downPct)+'%'],['T0 後最大波動',num(o.upAtr)+' / '+num(o.downAtr)+' ATR'],['T1 後 MFE／MAE',num(o.mfe)+'R / '+num(o.mae)+'R']);
      if(o.hits.length)rows.push(['首次碰停損',o.stop===null?'未碰觸':o.stop+' 根'],...o.hits.map(h=>[h.r+'R',h.bars===null?'未達':h.bars+' 根 · '+num(h.hours,1)+'h · '+({before_stop:'停損前',ambiguous:'同根順序不明',after_stop:'停損後'}[h.stopOrder])]));
    }
    $('volMetrics').innerHTML=rows.map(([k,v])=>'<div class="pl-kv"><span class="pl-kv-k">'+safe(k)+'</span><strong>'+safe(v)+'</strong></div>').join('')+'<p class="pl-honest-note">'+(!d.revealed?'後續波動已隱藏。':'R 為未套停損的路徑極值，非實現損益；入場 K 線內波動不計。')+'</p>';
  }
  async function change(d,event,remove=false){
    if(busy)return;busy=true;
    try{await api.save(d,event,remove);lastKey='';api.render();api.toast(remove?'已刪除量能事件':'已儲存量能事件');}
    catch(e){api.toast('量能事件未儲存：'+e.message,4000)}
    finally{busy=false;render(d,true)}
  }
  function bind(args){
    api=args;
    const current=()=>api.getDetail();
    const active=d=>visible(d).find(e=>e.id===d.volumeActive);
    const create=(d,tf,t0,category,source)=>{
      const id=tf+':'+t0,existing=events(d).find(x=>x.id===id);
      d.volumeActive=id;
      if(existing){render(d,true);return}
      change(d,{id,tf,t0,category,source,t1:null,t2:null,entry:null,sl:null});
    };
    $('volT0').onclick=()=>{const d=current(),b=d&&selected(d);if(b){const tf=d.volumeSelection.tf;const i=V.inspect(series(d,tf),d.cursorMs,tf,d.capture.market,{t0:b.time},false);create(d,tf,b.time,i?.category||'other','manual')}};
    $('volEvents').onchange=()=>{const d=current();if(d){d.volumeActive=$('volEvents').value;render(d,true)}};
    $('volT1').onclick=()=>{const d=current(),e=d&&active(d),b=d&&selected(d);if(d?.revealed&&e&&b&&d.volumeSelection.tf===e.tf)change(d,{...e,t1:b.time,entry:b.close,sl:null,t2:e.t2!==null&&e.t2<b.time?null:e.t2})};
    $('volT2').onclick=()=>{const d=current(),e=d&&active(d),b=d&&selected(d);if(d?.revealed&&e&&b&&d.volumeSelection.tf===e.tf)change(d,{...e,t2:b.time})};
    $('volRiskSave').onclick=()=>{const d=current(),e=d&&active(d);if(d?.revealed&&e&&onBar(d,e.tf,e.t1))change(d,{...e,entry:Number($('volEntry').value),sl:$('volSL').value===''?null:Number($('volSL').value)})};
    $('volCategory').onchange=()=>{const d=current(),e=d&&active(d);if(e)change(d,{...e,category:$('volCategory').value})};
    $('volDelete').onclick=()=>{const d=current(),e=d&&active(d);if(e&&confirm('刪除此量能研究事件？'))change(d,e,true)};
    $('volScanTf').onchange=()=>{const d=current();if(d){d.volumeScanTf=$('volScanTf').value;render(d,true)}};
    $('volScan').onclick=()=>{const d=current();if(!d)return;const tf=$('volScanTf').value;d.volumeScanTf=tf;d.volumeScan={tf,cursor:d.cursorMs,items:V.detect(series(d,tf),d.cursorMs,tf,d.capture.market)};render(d,true)};
    $('volCandidates').onclick=ev=>{const d=current(),b=ev.target.closest('[data-t0]');if(!d||!b||d.volumeScan?.cursor!==d.cursorMs)return;const x=d.volumeScan.items.find(x=>x.t0===Number(b.dataset.t0));if(x)create(d,x.tf,x.t0,x.category,'auto')};
    $('volCategory').innerHTML=Object.entries(V.CATEGORIES).map(([k,v])=>'<option value="'+k+'">'+v+'</option>').join('');
  }
  root.PatternLabVolumeUI={bind,render,markers};
})(window);
