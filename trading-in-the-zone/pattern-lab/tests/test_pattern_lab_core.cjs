/* Pattern Lab V1 — Core Unit & Anti-Lookahead Acceptance Tests */
const assert = require('node:assert/strict');
const TAX = require('../js/pattern-taxonomy.js');
const FEAT = require('../js/pattern-features.js');
const NOTION = require('../js/pattern-notion.js');
const DP = require('../../rs-scanner-v2/dynamic-pattern-capture.js');

const H = 14400000;
const L = 1800000;
const now = Date.UTC(2026, 11, 26, 12, 0, 0);

function makeSmoothUptrendBars(count, dt, startPrice, spikeIdx) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const time = now - count * dt + i * dt;
    const base = startPrice * (1 + i * 0.0018);
    const open = base;
    const close = base * (i % 5 === 0 ? 0.998 : 1.0022);
    const high = Math.max(open, close) * 1.003;
    const low = Math.min(open, close) * 0.997;
    let volume = 1000 + (i % 7) * 80;
    if (i === spikeIdx) volume = 6200; // >= 5x sudden volume 2
    if (i === spikeIdx - 4) volume = 3200; // >= 2.5x sudden volume 1
    out.push({ time, closeTime: time + dt, actualCloseTime: time + dt, open, high, low, close, volume });
  }
  return out;
}

(async () => {
  // 1. Taxonomy A-L completeness & normalization
  assert.equal(TAX.PATTERN_CATEGORIES.length, 12);
  assert.deepEqual(TAX.normalizePatternCodes(['A', '層層堆疊', 'B. 層層堆疊', 'INVALID', 'G']), ['A', 'B', 'G']);

  // 2. Honest bucket logic: collected setup MUST NOT be auto-classified as actual_trade or WIN
  const freshMeta = {
    case_id: 'PL-20261223-TESTUSDT-12345678',
    traded: null,
    trade_result: '',
    source_type: 'RS_SCANNER',
    notion_target_type: '',
    pattern_types: [],
    triage_done: false,
  };
  assert.equal(TAX.matchesBucket(freshMeta, 'all'), true);
  assert.equal(TAX.matchesBucket(freshMeta, 'actual_trade'), false);
  assert.equal(TAX.matchesBucket(freshMeta, 'failure_sample'), false);
  assert.equal(TAX.matchesBucket(freshMeta, 'needs_triage'), true);

  const tradeLikeMeta = { ...freshMeta, source_type: 'TRADE_LIKE', notion_target_type: 'TRADE_LIKE_GALLERY', traded: false, pattern_types: ['A', 'B'], triage_done: true };
  assert.equal(TAX.matchesBucket(tradeLikeMeta, 'actual_trade'), false);
  assert.equal(TAX.matchesBucket(tradeLikeMeta, 'needs_triage'), false);

  const actualTradeMeta = { ...freshMeta, source_type: 'TRADE', notion_target_type: 'TRADE_JOURNAL', traded: true, pattern_types: ['E'], triage_done: true };
  assert.equal(TAX.matchesBucket(actualTradeMeta, 'actual_trade'), true);

  const failMeta = { ...freshMeta, pattern_types: ['I'], triage_done: true };
  assert.equal(TAX.matchesBucket(failMeta, 'failure_sample'), true);

  // 3. Deterministic case_id parity between PatternLabTaxonomy and RSDynamicPattern
  const high = DP.normalize({ candles: makeSmoothUptrendBars(120, H, 0.04, 105) }, '4h', 'CRYPTO', now + 1000);
  const low = DP.normalize({ candles: makeSmoothUptrendBars(320, L, 0.04, 295) }, '30m', 'CRYPTO', now + 1000);
  const times = DP.timeline(high, low);
  const anchor = times[times.length - 25];
  const start = times[times.length - 60];
  const end = times[times.length - 1];
  const item = { marketCode: 'CRYPTO', defaultMarket: 'BN-FUT', apiSymbol: 'TESTUSDT', raw: 'BINANCE:TESTUSDT.P', displaySymbol: 'TESTUSDT.P' };
  const rec = await DP.makeRecord(DP.instrument(item), high, low, anchor, start, end, 'OTHER', 'smooth trend', now + 1000, true);

  const labId = TAX.buildStableCaseId(rec);
  const scannerId = DP.caseIdOf(rec);
  assert.equal(labId, scannerId);
  assert.match(labId, /^PL-\d{8}-TESTUSDT-[0-9a-f]{8}$/);

  // 4. Anti-lookahead feature extraction immunity against poisoned future continuation bars
  const featClean = FEAT.extractCaseFeatures(rec, labId);
  assert.ok(featClean && featClean.vector);
  assert.equal(Object.keys(featClean.vector).length, 11);

  const poisonedRec = structuredClone(rec);
  for (const b of poisonedRec.continuation.low) {
    b.high *= 50;
    b.low *= 0.01;
    b.close *= 40;
    b.volume *= 9999;
  }
  for (const b of poisonedRec.continuation.high) {
    b.high *= 50;
    b.close *= 40;
  }
  const featPoisoned = FEAT.extractCaseFeatures(poisonedRec, labId);
  assert.deepEqual(featClean.vector, featPoisoned.vector);
  assert.deepEqual(featClean.summary, featPoisoned.summary);

  // 5. Similarity comparison & ranking
  const low2 = DP.normalize({ candles: makeSmoothUptrendBars(320, L, 1.5, 294) }, '30m', 'CRYPTO', now + 1000);
  const high2 = DP.normalize({ candles: makeSmoothUptrendBars(120, H, 1.5, 104) }, '4h', 'CRYPTO', now + 1000);
  const item2 = { marketCode: 'CRYPTO', defaultMarket: 'BN-FUT', apiSymbol: 'ALPHAUSDT', raw: 'BINANCE:ALPHAUSDT.P', displaySymbol: 'ALPHAUSDT.P' };
  const rec2 = await DP.makeRecord(DP.instrument(item2), high2, low2, anchor, start, end, 'OTHER', '', now + 1000, false);
  const feat2 = FEAT.extractCaseFeatures(rec2, TAX.buildStableCaseId(rec2));
  const cmp = FEAT.compareFeatureVectors(featClean, feat2);
  assert.ok(cmp.scorePct >= 90, 'Identical normalized structures should score very high similarity, got ' + cmp.scorePct);
  const ranked = FEAT.rankSimilarCases(featClean, [featClean, feat2], 5);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].symbol, 'ALPHAUSDT.P');

  // 6. Notion bidirectional URL validation & strict /trade vs /trade like separation
  assert.equal(TAX.validateNotionUrl('https://app.notion.com/p/00000000000000000000000000000000'), 'https://app.notion.com/p/00000000000000000000000000000000');
  assert.equal(TAX.validateNotionUrl('javascript:alert(1)'), null);
  assert.equal(TAX.validateNotionUrl('https://evil.example.com/p/123'), null);

  assert.throws(() => NOTION.validateAgentPayload({
    record_type: 'pattern_lab_case_v1',
    case_id: labId,
    source_type: 'TRADE_LIKE',
    notion_target_type: 'TRADE_JOURNAL',
  }), /不可連結至「實際交易紀錄」/);

  assert.throws(() => NOTION.validateAgentPayload({
    record_type: 'pattern_lab_case_v1',
    case_id: labId,
    source_type: 'TRADE',
    notion_target_type: 'TRADE_LIKE_GALLERY',
  }), /不可連結至「喜歡的走勢｜未進場圖庫」/);

  assert.throws(() => NOTION.validateAgentPayload({
    record_type: 'pattern_lab_case_v1',
    case_id: labId,
    source_type: 'TRADE_LIKE',
    traded: true,
  }), /traded 不可為 true/);

  assert.equal(NOTION.validateAgentPayload({
    record_type: 'pattern_lab_case_v1',
    case_id: labId,
    source_type: 'TRADE_LIKE',
    traded: false,
    notion_target_type: 'TRADE_LIKE_GALLERY',
    notion_url: 'https://app.notion.com/p/00000000000000000000000000000000',
  }), true);

  // 7. Execution environment & failure-sample vs ordinary-loss separation
  assert.equal(TAX.getExecutionEnvLabel('DESKTOP'), '電腦前');
  assert.equal(TAX.getExecutionEnvLabel('MOBILE_AWAY'), '戶外（手機）');
  assert.equal(TAX.getExecutionEnvLabel('OTHER'), '其他');
  assert.equal(TAX.getExecutionEnvLabel(null), '未填寫');

  const sampleCases = [
    { source_type: 'TRADE', traded: true, trade_result: 'LOSS', is_failure_sample: false, execution_environment: 'DESKTOP', actual_r: -1, sop_score: 5, pattern_types: ['E'] },
    { source_type: 'TRADE', traded: true, trade_result: 'LOSS', is_failure_sample: true, execution_environment: 'MOBILE_AWAY', actual_r: -1.07252, sop_score: 4, pattern_types: ['K', 'J'] },
    { source_type: 'TRADE_LIKE', traded: false, trade_result: '', is_failure_sample: false, execution_environment: null, actual_r: null, sop_score: null, pattern_types: ['A', 'B'] },
  ];
  assert.equal(TAX.matchesBucket(sampleCases[0], 'failure_sample'), false);
  assert.equal(TAX.isOrdinaryLossCase(sampleCases[0]), true);
  assert.equal(TAX.matchesBucket(sampleCases[1], 'failure_sample'), true);
  assert.equal(TAX.matchesBucket(sampleCases[1], 'actual_trade'), true);
  assert.equal(TAX.isOrdinaryLossCase(sampleCases[1]), false);
  const envStats = TAX.computeEnvironmentAndFailureStats(sampleCases);
  assert.equal(envStats.total_trades, 2);
  assert.equal(envStats.total_ordinary_losses, 1);
  assert.equal(envStats.total_failure_samples, 1);
  const mobRow = envStats.by_environment.find((r) => r.code === 'MOBILE_AWAY');
  const dskRow = envStats.by_environment.find((r) => r.code === 'DESKTOP');
  assert.equal(mobRow.failure_samples, 1);
  assert.equal(mobRow.total_r, -1.07252);
  assert.equal(mobRow.avg_sop, 4);
  assert.equal(dskRow.ordinary_losses, 1);
  assert.equal(dskRow.failure_samples, 0);

  // 8. Delete confirmation is an in-page modal (native confirm is auto-dismissed by some browsers)
  const fs = require('node:fs');
  const path = require('node:path');
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'js', 'pattern-app.js'), 'utf8');
  assert.ok(indexHtml.includes('id="deleteConfirmOverlay"'));
  assert.ok(indexHtml.includes('role="dialog"'));
  assert.ok(indexHtml.includes('aria-modal="true"'));
  assert.ok(indexHtml.includes('aria-labelledby="deleteConfirmTitle"'));
  assert.ok(indexHtml.includes('id="deleteConfirmCancelBtn"'));
  assert.ok(indexHtml.includes('>取消</button>'));
  assert.ok(indexHtml.includes('id="deleteConfirmOkBtn"'));
  assert.ok(indexHtml.includes('>確定刪除</button>'));
  assert.ok(!appJs.includes('window.confirm('));
  assert.ok(appJs.includes("$('deleteConfirmCancelBtn').focus()"));
  assert.ok(appJs.includes("e.key === 'Escape'"));

  // 9. Range-request replay P0 wiring: initial state and timeline come from
  // the shared RSDynamicPattern helpers (full interval + first-bar cursor for
  // range_request, blind anchor cap otherwise), play is disabled with a
  // visible reason at timeline<=1, and cache-bust versions are bumped.
  assert.ok(appJs.includes('DP.isRangeRequest(capture)'));
  assert.ok(appJs.includes('DP.initialReplay({ times: allTimes, start: origStart, end: origEnd, anchor: anchorMs, rangeRequest: isRangeRequest })'));
  assert.ok(appJs.includes('cursorMs: initialReplay.cursor'));
  assert.ok(appJs.includes('revealed: initialReplay.revealed'));
  assert.ok(appJs.includes('DP.replayView({ times: d.allTimes, start: d.rangeStart, end: d.rangeEnd, anchor: d.anchorMs, revealed: d.revealed, rangeRequest: d.isRangeRequest })'));
  assert.ok(appJs.includes('playBtn.disabled = !replay.canPlay'));
  assert.ok(appJs.includes('d.playDisabledReason'));
  assert.ok(!appJs.includes('if (!d.visibleTimes.length) d.visibleTimes = [d.anchorMs];'));
  assert.ok(indexHtml.includes('./pattern-lab.css?v=1.3.10'));
  assert.ok(indexHtml.includes('./js/pattern-app.js?v=1.3.10'));
  assert.ok(indexHtml.includes('../rs-scanner-v2/dynamic-pattern-capture.js?v=0.3.0'));
  const rsHtml = fs.readFileSync(path.join(__dirname, '..', '..', 'rs_30m_4h_1d.html'), 'utf8');
  assert.ok(rsHtml.includes('./rs-scanner-v2/dynamic-pattern-capture.js?v=0.2.3'));

  const stock = {market:'US',low_tf:'1h',shape_1h:{version:1,status:'manual',tags:['STAIR']}};
  const crypto = {market:'CRYPTO',low_tf:'30m',shape_30m:{version:1,status:'manual',tags:['STEADY']}};
  assert.equal(TAX.shapeMatches(stock,new Set(['STAIR'])),true);
  assert.equal(TAX.shapeMatches(crypto,new Set(['STAIR'])),false);
  assert.equal(TAX.shapeMatches({...stock,shape_1h:undefined},new Set(['UNCLASSIFIED'])),true);
  assert.equal(TAX.shapeMatches({...stock,shape_1h:{version:1,status:'pending',tags:['STAIR']}},new Set(['PENDING'])),true);
  assert.equal(TAX.archiveTimeframeMatches(stock,'1h'),true);
  assert.equal(TAX.archiveTimeframeMatches(stock,'30m'),false);
  assert.equal(TAX.archiveTimeframeMatches(crypto,'ALL'),true);
  // Exercise the real presentation functions in an isolated DOM/Canvas stub.
  // No browser rendering claim: this is a unit test for state and draw dispatch.
  const vm = require('node:vm');
  const css = fs.readFileSync(path.join(__dirname,'..','pattern-lab.css'),'utf8');
  assert.ok(css.includes('min-width: 1024px'));
  assert.ok(css.includes('minmax(0, 44fr) minmax(0, 56fr)'));
  assert.ok(css.includes('height: clamp(480px, 68vh, 1080px)'));
  assert.ok(indexHtml.includes('id="detailLayout" data-chart-layout="dual"'));
  const modes=['dual','stack','high','low'], buttons=modes.map(layout=>({
    dataset:{chartLayout:layout}, classList:{toggle(_name,value){this.active=value;}},
    setAttribute(_name,value){this.pressed=value;}
  }));
  const layoutEl={dataset:{chartLayout:'dual'}};
  const canvas=id=>({id,getClientRects(){return layoutEl.dataset.chartLayout==='low'&&id==='canvasHigh' || layoutEl.dataset.chartLayout==='high'&&id==='canvasLow' ? []:[{}];}});
  const els={detailLayout:layoutEl,chartLayoutControls:{querySelectorAll:()=>buttons},
    dailyBgContainer:{hidden:true},canvasDaily:canvas('canvasDaily'),canvasHigh:canvas('canvasHigh'),canvasLow:canvas('canvasLow')};
  const detail={cursorMs:1234,highTf:'4h',lowTf:'30m',tfSeries:{'4h':{bars:[1]},'30m':{bars:[2]}},capture:{market:'CRYPTO'},
    geometries:{},rangeStart:1000,rangeEnd:3000,revealed:false,visibleBars:90,panOffset:5,meta:{shape_30m:{version:1,status:'manual',tags:['STAIR']}}};
  const snapshot=JSON.stringify({...detail,geometries:undefined});
  const calls=[];
  const ctx=vm.createContext({state:{view:'detail',detail,chartSettings:{}},$:id=>els[id],
     CHART:{renderChart(c,opts){calls.push([c.id,opts.asOfMs,opts.tf]);return c.id;}},
     window:{PatternLabVolumeUI:{markers:()=>[]}}});
  vm.runInContext(appJs.slice(appJs.indexOf('  function renderDetailCharts()'),appJs.indexOf('  function stepReplay(delta)')),ctx);
  for(const mode of modes){
    calls.length=0;vm.runInContext('setChartLayout('+JSON.stringify(mode)+')',ctx);
    assert.equal(layoutEl.dataset.chartLayout,mode);
    assert.equal(buttons.filter(b=>b.pressed==='true').length,1);
    assert.deepEqual(calls.map(c=>c[0]),mode==='high'?['canvasHigh']:mode==='low'?['canvasLow']:['canvasHigh','canvasLow']);
    assert.ok(calls.every(c=>c[1]===1234));
    assert.equal(JSON.stringify({...detail,geometries:undefined}),snapshot);
  }
  vm.runInContext('setChartLayout("unknown")',ctx);
  assert.equal(layoutEl.dataset.chartLayout,'low');
  console.log('PASS: Desktop chart presentation dispatch, hidden geometry and replay state preservation');
  console.log('PASS: Cross-market independent 30M / 1H taxonomy');
  console.log('PASS: Pattern Lab V1 core unit tests (taxonomy, honest buckets, deterministic case_id parity, strict anti-lookahead features, similarity ranking, Notion /trade vs /trade like separation, execution_environment & failure-sample stats)');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

