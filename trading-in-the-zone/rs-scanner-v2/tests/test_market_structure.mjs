#!/usr/bin/env node
/**
 * RS Scanner — Market Structure (CHoCH / BOS) Acceptance & Regression Test Suite
 *
 * Covers:
 * 1. O(N) monotonic deque equivalence vs brute-force LuxAlgo leg(size) reference
 * 2. Exact CHoCH vs BOS state transitions (bullish/bearish flips, single-break guard)
 * 3. Close-break only (wick fakeout rejection)
 * 4. Anti-repainting (unclosed candle exclusion) & zero look-ahead historical replay
 * 5. Insufficient data guard (never fabricates signals)
 * 6. Market-aware HTF / LTF default visibility matrix (Crypto + TW + US)
 * 7. Real market validation: CATI, 4, LISTA (4H & 30M) + 2330.TW & NVDA (1D & 1H)
 * 8. Chart-wall performance benchmark (200 symbols × 400 candles + cache hits)
 * 9. rs_30m_4h_1d.html integration & non-regression checks
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const SMC = require(path.join(ROOT, 'rs-scanner-v2', 'market_structure.js'));

const TF_4H = 4 * 3600 * 1000;
let passed = 0;

async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

function makeBarsFromCloses(closes, startMs = 1700000000000, stepMs = TF_4H, spread = 0.5) {
  return closes.map((c, idx) => {
    const prev = idx > 0 ? closes[idx - 1] : c;
    const o = prev;
    const h = Math.max(o, c) + spread;
    const l = Math.min(o, c) - spread;
    return {
      time: startMs + idx * stepMs,
      closeTime: startMs + (idx + 1) * stepMs,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: 1000,
    };
  });
}

function bruteForceLuxAlgo(bars, size) {
  let leg = 0;
  let trend = 0;
  let sh = { level: null, idx: -1, crossed: false };
  let sl = { level: null, idx: -1, crossed: false };
  const events = [];
  for (let i = size; i < bars.length; i++) {
    let maxH = -Infinity;
    let minL = Infinity;
    for (let j = i - size + 1; j <= i; j++) {
      if (bars[j].high > maxH) maxH = bars[j].high;
      if (bars[j].low < minL) minL = bars[j].low;
    }
    const prevLeg = leg;
    if (bars[i - size].high > maxH) leg = 0;
    else if (bars[i - size].low < minL) leg = 1;
    const change = leg - prevLeg;
    if (change === 1) sl = { level: bars[i - size].low, idx: i - size, crossed: false };
    else if (change === -1) sh = { level: bars[i - size].high, idx: i - size, crossed: false };

    const cPrev = bars[i - 1].close;
    const cCurr = bars[i].close;
    if (sh.level !== null && !sh.crossed && cPrev <= sh.level && cCurr > sh.level) {
      const type = trend === -1 ? 'CHoCH' : 'BOS';
      sh.crossed = true;
      trend = 1;
      events.push({ type, direction: 'BULLISH', level: sh.level, pivotIndex: sh.idx, breakIndex: i });
    }
    if (sl.level !== null && !sl.crossed && cPrev >= sl.level && cCurr < sl.level) {
      const type = trend === 1 ? 'CHoCH' : 'BOS';
      sl.crossed = true;
      trend = -1;
      events.push({ type, direction: 'BEARISH', level: sl.level, pivotIndex: sl.idx, breakIndex: i });
    }
  }
  return events;
}

console.log('=== RS Scanner Market Structure (CHoCH / BOS) Tests ===');

await test('1. O(N) monotonic deque matches brute-force LuxAlgo leg(size) bit-for-bit', () => {
  // Deterministic pseudo-random wave with multiple regimes
  const closes = [];
  let p = 100;
  let seed = 42;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let i = 0; i < 400; i++) {
    const wave = Math.sin(i / 14) * 3.2 + Math.cos(i / 31) * 2.5;
    p = Math.max(10, p + wave * 0.25 + (rand() - 0.5) * 2.8);
    closes.push(Number(p.toFixed(4)));
  }
  const bars = makeBarsFromCloses(closes);
  for (const len of [5, 15, 50]) {
    const fast = SMC.computeMarketStructure(bars, { swingLength: len, includeInternal: false, onlyClosedBars: false });
    const ref = bruteForceLuxAlgo(bars, len);
    assert.equal(fast.swingEvents.length, ref.length, `Event count mismatch for len=${len}`);
    for (let k = 0; k < ref.length; k++) {
      assert.equal(fast.swingEvents[k].type, ref[k].type);
      assert.equal(fast.swingEvents[k].direction, ref[k].direction);
      assert.equal(fast.swingEvents[k].level, ref[k].level);
      assert.equal(fast.swingEvents[k].pivotIndex, ref[k].pivotIndex);
      assert.equal(fast.swingEvents[k].breakIndex, ref[k].breakIndex);
    }
  }
});

await test('2. Distinguishes CHoCH vs BOS across bullish/bearish structure flips without duplicate breaks', () => {
  // Construct clean multi-wave sequence with swingLength = 5:
  // Wave 1: low at 5 -> high at 15 -> pullback low at 25 -> break low at 33 (BEARISH BOS)
  // Wave 2: rally breaking high at 44 (BULLISH CHoCH) -> pullback -> break new high at 68 (BULLISH BOS)
  // Wave 3: drop breaking low (BEARISH CHoCH)
  const pts = [
    100, 98, 95, 92, 90, 88, 91, 94, 97, 100, // 0..9: trough at idx 5 (88)
    103, 106, 109, 112, 115, 118, 114, 110, 107, 104, // 10..19: peak at idx 15 (118)
    101, 98, 95, 92, 90, 89, 92, 95, 97, 94, // 20..29: trough at idx 25 (89)
    91, 86, 84, 82, 85, 88, 92, 96, 100, 104, // 30..39: breaks idx 5 low (88) -> BEARISH BOS, trough at 33 (82)
    108, 112, 116, 120, 124, 122, 118, 115, 112, 110, // 40..49: breaks idx 15 high (118) -> BULLISH CHoCH, peak at 44 (124)
    113, 116, 119, 121, 126, 130, 127, 123, 118, 114, // 50..59: breaks idx 44 high (124) -> BULLISH BOS, peak at 55 (130)
    109, 105, 102, 99, 97, 95, // 60..65: breaks idx 49 low (110) -> BEARISH CHoCH
  ];
  const bars = makeBarsFromCloses(pts, 1700000000000, TF_4H, 0.2);
  const res = SMC.computeMarketStructure(bars, { swingLength: 5, includeInternal: false, onlyClosedBars: false });
  const seq = res.swingEvents.map(e => `${e.direction}:${e.type}`);
  assert.ok(seq.includes('BEARISH:BOS'), `Expected BEARISH:BOS in ${seq.join(', ')}`);
  assert.ok(seq.includes('BULLISH:CHoCH'), `Expected BULLISH:CHoCH in ${seq.join(', ')}`);
  assert.ok(seq.includes('BULLISH:BOS'), `Expected BULLISH:BOS in ${seq.join(', ')}`);
  assert.ok(seq.includes('BEARISH:CHoCH'), `Expected BEARISH:CHoCH in ${seq.join(', ')}`);
  // Ensure each pivotIndex was broken at most once
  const pivotKeys = res.swingEvents.map(e => `${e.direction}:${e.pivotIndex}`);
  assert.equal(new Set(pivotKeys).size, pivotKeys.length, 'Same pivot must never trigger twice');
});

await test('3. Close-break only: wick piercing swing high does NOT trigger structure break', () => {
  const pts = [
    100, 96, 92, 88, 84, 80, // trough at idx 5
    84, 88, 92, 96, 100, 105, // peak at idx 11 (high = 105.2)
    102, 99, 96, 94, 92, 95, 98, 101, 103, // leg confirms swing high at idx 16
    104, // idx 21: will add wick high = 110, close = 104 (MUST NOT BREAK)
    103, // idx 22: still below
    107, // idx 23: close = 107 > 105.2 (MUST BREAK HERE)
  ];
  const bars = makeBarsFromCloses(pts, 1700000000000, TF_4H, 0.2);
  bars[21].high = 110; // huge upper wick, close stays 104 < 105.2
  const res = SMC.computeMarketStructure(bars, { swingLength: 5, includeInternal: false, onlyClosedBars: false });
  assert.equal(res.swingEvents.length, 1);
  assert.equal(res.swingEvents[0].breakIndex, 23, 'Must break on close bar 23, NOT wick bar 21');
  assert.equal(res.swingEvents[0].isClosedBreak, true);
});

await test('4. Anti-repainting (unclosed bar ignored) & zero look-ahead historical replay', () => {
  const pts = [
    100, 96, 92, 88, 84, 80, 84, 88, 92, 96, 100, 105,
    102, 99, 96, 94, 92, 95, 98, 101, 103, 104, 108, // idx 22 breaks high
  ];
  const bars = makeBarsFromCloses(pts, 1700000000000, TF_4H, 0.2);
  // Treat bar 22 as still forming (nowMs = bar 22 open + 1 hour < closeTime)
  const nowDuringBar22 = bars[22].time + 3600 * 1000;
  const live = SMC.computeMarketStructure(bars, {
    swingLength: 5, includeInternal: false, onlyClosedBars: true, nowMs: nowDuringBar22,
  });
  assert.equal(live.closedCandles, 22);
  assert.equal(live.swingEvents.length, 0, 'Forming candle must NEVER trigger intrabar CHoCH/BOS');

  // Once bar 22 closes, break appears
  const afterClose = SMC.computeMarketStructure(bars, {
    swingLength: 5, includeInternal: false, onlyClosedBars: true, nowMs: bars[22].closeTime,
  });
  assert.equal(afterClose.swingEvents.length, 1);
  assert.equal(afterClose.swingEvents[0].breakIndex, 22);

  // Historical replay anti-lookahead check at every bar k
  for (let k = 6; k < bars.length; k++) {
    const asOf = bars[k].closeTime;
    const replay = SMC.computeMarketStructure(bars, { swingLength: 5, includeInternal: true, asOfTime: asOf });
    const prefix = SMC.computeMarketStructure(bars.slice(0, k + 1), { swingLength: 5, includeInternal: true, onlyClosedBars: false });
    assert.deepEqual(replay.swingEvents, prefix.swingEvents, `Replay swingEvents diverged at k=${k}`);
    assert.deepEqual(replay.internalEvents, prefix.internalEvents, `Replay internalEvents diverged at k=${k}`);
    for (const ev of [...replay.swingEvents, ...replay.internalEvents]) {
      assert.ok(ev.pivotTime < ev.confirmedTime, 'pivotTime must precede confirmedTime');
      assert.ok(ev.confirmedTime <= ev.breakCloseTime, 'confirmedTime must be <= breakCloseTime');
      assert.ok(ev.breakCloseTime <= asOf, 'breakCloseTime must never exceed asOfTime');
    }
  }
});

await test('5. Insufficient candles safely return INSUFFICIENT_DATA with zero fabricated signals', () => {
  const shortBars = makeBarsFromCloses(Array.from({ length: 40 }, (_, i) => 100 + i));
  const res = SMC.computeMarketStructure(shortBars, { swingLength: 50, includeInternal: false, onlyClosedBars: false });
  assert.equal(res.status, 'INSUFFICIENT_DATA');
  assert.equal(res.swingEvents.length, 0);
  assert.equal(res.latestSwingEvent, null);
});

await test('6. Market-aware HTF / LTF default visibility matrix (Crypto, TW, US)', () => {
  const defs = SMC.DEFAULT_STRUCTURE_SETTINGS;
  // Crypto HTF: 4h, 1d -> Swing CHoCH ON, Swing BOS ON, Internal OFF
  for (const tf of ['4h', '1d']) {
    const v = SMC.resolveStructureVisibility(defs, tf, 'crypto');
    assert.equal(v.isHtf, true);
    assert.equal(v.showSwingChoch, true);
    assert.equal(v.showSwingBos, true);
    assert.equal(v.showInternal, false);
    assert.equal(v.swingLength, 50);
  }
  // Crypto LTF: 30m, 1h -> all OFF by default
  for (const tf of ['30m', '1h']) {
    const v = SMC.resolveStructureVisibility(defs, tf, 'crypto');
    assert.equal(v.isHtf, false);
    assert.equal(v.showSwingChoch, false);
    assert.equal(v.showSwingBos, false);
    assert.equal(v.showInternal, false);
    assert.equal(v.anyEnabled, false);
  }
  // TW / US Stock HTF: 1d -> ON; LTF: 1h, 30m, 4h -> OFF
  for (const asset of ['tw', 'us']) {
    const htf = SMC.resolveStructureVisibility(defs, '1d', asset);
    assert.equal(htf.isHtf, true);
    assert.equal(htf.showSwingChoch, true);
    assert.equal(htf.showSwingBos, true);
    assert.equal(htf.showInternal, false);

    for (const ltfTf of ['1h', '30m', '4h']) {
      const ltf = SMC.resolveStructureVisibility(defs, ltfTf, asset);
      assert.equal(ltf.isHtf, false);
      assert.equal(ltf.anyEnabled, false);
    }
  }
  // Independent toggles work
  const custom = { ...defs, smcHtfSwingChoch: false, smcHtfSwingBos: true, smcLtfSwingChoch: true, smcLtfInternal: true, smcSwingLength: 30 };
  const cHtf = SMC.resolveStructureVisibility(custom, '4h', 'crypto');
  assert.equal(cHtf.showSwingChoch, false);
  assert.equal(cHtf.showSwingBos, true);
  assert.equal(cHtf.swingLength, 30);
  const cLtf = SMC.resolveStructureVisibility(custom, '30m', 'crypto');
  assert.equal(cLtf.showSwingChoch, true);
  assert.equal(cLtf.showSwingBos, false);
  assert.equal(cLtf.showInternal, true);
});

await test('7. Real market data validation (CATI, 4, LISTA 4H/30M + 2330.TW & NVDA 1D/1H)', async () => {
  const fmtTw = (ms) => new Date(ms + 8 * 3600 * 1000).toISOString().slice(5, 16).replace('T', ' ');
  async function fetchGate(contract, interval, limit = 400) {
    const r = await fetch(`https://api.gateio.ws/api/v4/futures/usdt/candlesticks?contract=${contract}&interval=${interval}&limit=${limit}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    assert.ok(r.ok, `Gate.io HTTP ${r.status} for ${contract} ${interval}`);
    const raw = await r.json();
    const stepMs = interval === '4h' ? 4 * 3600 * 1000 : 30 * 60 * 1000;
    return raw.map(k => ({
      time: Number(k.t) * 1000,
      closeTime: Number(k.t) * 1000 + stepMs,
      open: Number(k.o), high: Number(k.h), low: Number(k.l), close: Number(k.c), volume: Number(k.v || 0),
    })).sort((a, b) => a.time - b.time);
  }
  async function fetchStock(sym, interval) {
    const r = await fetch(`https://rs-stock-proxy.wyverner2005.workers.dev/?symbol=${encodeURIComponent(sym)}&interval=${interval}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    assert.ok(r.ok, `Stock proxy HTTP ${r.status} for ${sym} ${interval}`);
    const d = await r.json();
    assert.ok(d.ok && Array.isArray(d.candles) && d.candles.length > 60, `Stock candles missing for ${sym} ${interval}`);
    return d.candles;
  }

  // CATI 4H: Must reproduce bullish CHoCH (~0.038, Nov 27 -> Dec 9) and bullish BOS (~0.0424-0.0427, Dec 10 -> Dec 24/25)
  const cati4h = await fetchGate('CATI_USDT', '4h', 400);
  const catiRes = SMC.computeMarketStructure(cati4h, { swingLength: 50, internalLength: 5, tf: '4h', marketCode: 'CRYPTO' });
  assert.equal(catiRes.status, 'OK');
  const catiChoch = catiRes.swingEvents.find(e => e.direction === 'BULLISH' && e.type === 'CHoCH' && e.level > 0.036 && e.level < 0.041);
  const catiBos = catiRes.swingEvents.find(e => e.direction === 'BULLISH' && e.type === 'BOS' && e.level > 0.041 && e.level < 0.044);
  assert.ok(catiChoch, `CATI 4H must detect Nov-Dec BULLISH CHoCH (~0.038), got: ${JSON.stringify(catiRes.swingEvents)}`);
  assert.ok(catiBos, `CATI 4H must detect Dec 10 -> Dec 24/25 BULLISH BOS (~0.0424), got: ${JSON.stringify(catiRes.swingEvents)}`);
  console.log(`    CATI 4H Swing: CHoCH=${catiChoch.level} (${fmtTw(catiChoch.pivotTime)} -> ${fmtTw(catiChoch.breakTime)}), BOS=${catiBos.level} (${fmtTw(catiBos.pivotTime)} -> ${fmtTw(catiBos.breakTime)})`);

  // CATI 30M, 4 4H/30M, LISTA 4H/30M
  for (const [sym, tf] of [['CATI_USDT', '30m'], ['4_USDT', '4h'], ['4_USDT', '30m'], ['LISTA_USDT', '4h'], ['LISTA_USDT', '30m']]) {
    const cs = await fetchGate(sym, tf, 400);
    const res = SMC.computeMarketStructure(cs, { swingLength: 50, internalLength: 5, tf, marketCode: 'CRYPTO' });
    assert.equal(res.status, 'OK', `${sym} ${tf} status should be OK`);
    const latest = res.latestSwingEvent;
    console.log(`    ${sym} ${tf.toUpperCase()}: closed=${res.closedCandles}, swingEvents=${res.swingEvents.length}, internalEvents=${res.internalEvents.length}${latest ? `, latest=${latest.direction} ${latest.type} @${latest.level} (${fmtTw(latest.pivotTime)}->${fmtTw(latest.breakTime)})` : ''}`);
  }

  // TW (2330.TW) & US (NVDA) stocks on 1D & 1H
  for (const [sym, mkt, tf] of [['2330.TW', 'TW', '1d'], ['2330.TW', 'TW', '1h'], ['NVDA', 'US', '1d'], ['NVDA', 'US', '1h']]) {
    const cs = await fetchStock(sym, tf);
    const res = SMC.computeMarketStructure(cs, { swingLength: 50, internalLength: 5, tf, marketCode: mkt });
    assert.equal(res.status, 'OK', `${sym} ${tf} status should be OK`);
    const latest = res.latestSwingEvent;
    console.log(`    ${sym} ${tf.toUpperCase()}: closed=${res.closedCandles}, swingEvents=${res.swingEvents.length}${latest ? `, latest=${latest.direction} ${latest.type} @${latest.level.toFixed(2)}` : ''}`);
  }
});

await test('8. Chart-wall performance & WeakMap cache benchmark (200 symbols × 400 candles)', () => {
  const datasets = [];
  for (let s = 0; s < 200; s++) {
    const closes = Array.from({ length: 400 }, (_, i) => 100 + Math.sin((i + s) / 11) * 10 + Math.cos((i + s * 3) / 27) * 6);
    datasets.push(makeBarsFromCloses(closes));
  }
  const t0 = performance.now();
  for (let s = 0; s < 200; s++) {
    SMC.getCachedMarketStructure(datasets[s], { swingLength: 50, includeInternal: false, tf: '4h', marketCode: 'CRYPTO' });
  }
  const coldMs = performance.now() - t0;

  const t1 = performance.now();
  for (let s = 0; s < 200; s++) {
    SMC.getCachedMarketStructure(datasets[s], { swingLength: 50, includeInternal: false, tf: '4h', marketCode: 'CRYPTO' });
  }
  const hotMs = performance.now() - t1;
  console.log(`    200×400 cold=${coldMs.toFixed(2)}ms, hotCache=${hotMs.toFixed(2)}ms`);
  assert.ok(coldMs < 150, `Cold compute for 200 symbols too slow: ${coldMs.toFixed(2)}ms`);
  assert.ok(hotMs < 20, `Cached lookup for 200 symbols too slow: ${hotMs.toFixed(2)}ms`);
});

await test('9. rs_30m_4h_1d.html integration & non-regression syntax check', () => {
  const html = fs.readFileSync(path.join(ROOT, 'rs_30m_4h_1d.html'), 'utf8');
  assert.ok(html.includes('./rs-scanner-v2/market_structure.js?v='), 'Must load versioned market_structure.js');
  assert.ok(html.includes('const FETCH_LIMIT = 400;'), 'Must raise FETCH_LIMIT to 400');
  assert.ok(html.includes('const VISIBLE_CANDLES = 96;'), 'Must preserve VISIBLE_CANDLES = 96');
  assert.ok(html.includes('id="smcSettingsSection"'), 'Must include CHoCH/BOS settings inside #settingsPopover');
  for (const id of ['chkSmcHtfChoch', 'chkSmcHtfBos', 'chkSmcHtfInternal', 'chkSmcLtfChoch', 'chkSmcLtfBos', 'chkSmcLtfInternal', 'inputSmcSwingLen', 'inputSmcInternalLen']) {
    assert.ok(html.includes(`id="${id}"`), `Missing control id="${id}"`);
  }
  // Ensure every inline <script> parses cleanly without syntax errors
  const scriptMatches = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptMatches.length >= 2, 'Expected inline scripts in rs_30m_4h_1d.html');
  for (let i = 0; i < scriptMatches.length; i++) {
    new Function(scriptMatches[i][1]);
  }
});

console.log(`\nSummary: ${passed}/9 market structure acceptance checks passed.`);
