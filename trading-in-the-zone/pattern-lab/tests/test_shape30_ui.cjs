/* Local-only browser test. Run a static server at repo root (port 8765).
 * No production auth, data, Google requests, or Firebase writes. */
const { chromium }=require('playwright');
const assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',args:['--no-sandbox']});
 try {
 for (const width of [1920,1440,390]){
  const ctx=await browser.newContext({viewport:{width,height:900}});
  await ctx.route('**/*',route=>route.request().url().startsWith('http://127.0.0.1:8765/')?route.continue():route.abort());
  const p=await ctx.newPage(),errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  await p.goto('http://127.0.0.1:8765/trading-in-the-zone/pattern-lab/index.html');
  await p.waitForFunction(()=>window.__PATTERN_LAB__?.state);
  const id=await p.evaluate(async()=>{
    const DP=window.RSDynamicPattern, app=window.__PATTERN_LAB__, now=Date.now()-60000;
    function bars(n,dt){return Array.from({length:n},(_,i)=>{const time=Math.floor(now/dt)*dt-(n-i)*dt;const o=10+i*.02;return {time,closeTime:time+dt,actualCloseTime:time+dt,open:o,high:o+.05,low:o-.05,close:o+.02,volume:1000};});}
    const h=DP.normalize({candles:bars(100,14400000)},'4h','CRYPTO',now);
    const l=DP.normalize({candles:bars(280,1800000)},'30m','CRYPTO',now);
    const ts=DP.timeline(h,l);
    const record=await DP.makeRecord(DP.instrument({marketCode:'CRYPTO',defaultMarket:'BN-FUT',apiSymbol:'TESTSHAPEUSDT',raw:'BINANCE:TESTSHAPEUSDT.P',displaySymbol:'TESTSHAPEUSDT.P'}),h,l,ts.at(-25),ts.at(-55),ts.at(-1),'OTHER','synthetic UI fixture',now,false);
    await app.DB.saveRawCaptureIfAbsent(record);await app.DB.syncFromSharedCaptures();
    const id=app.TAX.buildStableCaseId(record);
    await app.DB.updateCaseMeta(id,{super_move:true,pattern_types:['B'],primary_pattern:'B',source_type:'TRADE_LIKE',traded:false},true);
    await app.refreshCaseIndexFromDB(); return id;
  });
  await p.locator('#galleryGrid .pl-card').first().click();
  await p.locator('#shape30Editor').waitFor({state:'visible'});
  const before=await p.evaluate(()=>{const d=window.__PATTERN_LAB__.state.detail;return [d.cursorMs,d.origStart,d.origEnd,d.capture.capture_id,d.revealed]});
  // Desktop-only large charts; switching layout must not change the as-of
  // cursor, replay range, draft text or chart timeframe.
  const viewLayout=p.locator('#chartLayoutControls');
  if(width>=1024){
    assert.equal(await viewLayout.isVisible(),true);
    const readSize=async(id)=>p.locator(id).boundingBox();
    const hi=await readSize('#canvasHigh'),lo=await readSize('#canvasLow');
    assert.ok(lo.width>hi.width && lo.height>=380);
    assert.ok(hi.width+lo.width>width*.85);
    const panel=await readSize('.pl-panel');
    assert.ok(panel.y>=lo.y+lo.height);
    await p.locator('#metaCollectReason').fill('unsaved synthetic draft');
    const replayBefore=await p.evaluate(()=>{const d=window.__PATTERN_LAB__.state.detail;return [d.cursorMs,d.rangeStart,d.rangeEnd,d.revealed,d.highTf,d.lowTf,d.visibleBars,d.panOffset];});
    await viewLayout.locator('[data-chart-layout=low]').click();
    assert.equal(await p.locator('#canvasHigh').isVisible(),false);
    const enlarged=await readSize('#canvasLow');
    assert.ok(enlarged.width>lo.width*1.5 && enlarged.height>=480);
    assert.equal(await p.locator('#metaCollectReason').inputValue(),'unsaved synthetic draft');
    await viewLayout.locator('[data-chart-layout=high]').click();
    assert.equal(await p.locator('#canvasLow').isVisible(),false);
    assert.ok((await readSize('#canvasHigh')).width>hi.width*1.5);
    await viewLayout.locator('[data-chart-layout=stack]').click();
    assert.ok((await readSize('#canvasLow')).y>(await readSize('#canvasHigh')).y);
    await viewLayout.locator('[data-chart-layout=dual]').click();
    assert.equal(await p.locator('#canvasHigh').isVisible(),true);
    assert.equal(await p.locator('#canvasLow').isVisible(),true);
    assert.deepEqual(await p.evaluate(()=>{const d=window.__PATTERN_LAB__.state.detail;return [d.cursorMs,d.rangeStart,d.rangeEnd,d.revealed,d.highTf,d.lowTf,d.visibleBars,d.panOffset];}),replayBefore);
    assert.equal(await p.locator('#metaCollectReason').inputValue(),'unsaved synthetic draft');
    await p.locator('#metaCollectReason').fill('');
  } else {
    assert.equal(await viewLayout.isVisible(),false);
    assert.equal(await p.locator('#canvasHigh').isVisible(),true);
    assert.equal(await p.locator('#canvasLow').isVisible(),true);
  }
  await p.locator('#shape30Chips button').filter({hasText:'層層堆疊'}).click();
  await p.locator('#shape30Chips button').filter({hasText:'緩步等距擴張'}).click();
  await p.locator('#shape30Save').click();
  await p.waitForFunction(()=>window.__PATTERN_LAB__.state.detail.meta.shape_30m?.tags.length===2);
  const after=await p.evaluate(()=>{const d=window.__PATTERN_LAB__.state.detail;return [d.cursorMs,d.origStart,d.origEnd,d.capture.capture_id,d.revealed]});
  assert.deepEqual(after,before);
  await p.locator('#toggleFutureBtn').click();
  const t0=await p.locator('#replayTimeLabel').textContent();
  await p.locator('#stepNextBtn').click();
  assert.notEqual(await p.locator('#replayTimeLabel').textContent(),t0);
  const t1=await p.locator('#replayTimeLabel').textContent();
  await p.locator('#speedSelect').selectOption('125');
  await p.locator('#playPauseBtn').click();await p.waitForTimeout(550);
  await p.locator('#playPauseBtn').click();
  assert.notEqual(await p.locator('#replayTimeLabel').textContent(),t1);
  await p.reload();await p.locator('#shape30Editor').waitFor({state:'visible'});
  assert.equal(await p.locator('#shape30Chips button[aria-pressed=true]').count(),2);
  assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'detail overflow');
  await p.locator('#brandHomeLink').evaluate(el=>el.click());
  await p.locator('#quickShape30 button').filter({hasText:'層層堆疊'}).click();
  await p.locator('[data-bucket=super_move]').click();
  assert.equal(await p.locator('#galleryGrid .pl-card').count(),1);
  assert.ok((await p.locator('.pl-card-shapes').textContent()).includes('層層堆疊'));
  await p.locator('#quickShape30 button').filter({hasText:'層層堆疊'}).click();
  await p.locator('#quickShape30 button').filter({hasText:'急漲後再蓄力'}).click();
  assert.equal(await p.locator('#galleryGrid .pl-card').count(),0);
  await p.locator('#quickShape30 button').filter({hasText:'急漲後再蓄力'}).click();
  await p.locator('#galleryGrid .pl-card').first().click();
  await p.locator('#shape30Clear').click();
  await p.waitForFunction(()=>window.__PATTERN_LAB__.state.detail.meta.shape_30m?.tags.length===0);
  await p.reload();await p.locator('#shape30Editor').waitFor({state:'visible'});
  assert.equal(await p.locator('#shape30Chips button[aria-pressed=true]').count(),0);
  assert.equal(await p.locator('#shape30Status').textContent(),'未分類');
  assert.deepEqual(errors,[]);
  await ctx.close();
  console.log('PASS browser width '+width+': tags, clear, reload, cross-filter, playback, no horizontal overflow, no page errors');
 }
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1)});

