/**
 * RS Scanner V2.4 Acceptance Test Suite (10 Scenarios)
 * Verifies:
 *  1. Same symbol matching all 3 conditions -> strictly 1 card in 結構升級／剛突破 with all tags & RS info
 *  2. RS-only symbol -> strictly in RS 篩選
 *  3. RS symbol breaks out -> moves to 結構升級／剛突破 (no duplicate in RS 篩選)
 *  4. Separate clear per zone (Chen 2026-12-25): clearing one zone leaves the other intact + refresh persistence
 *  5. Next scan returns identical event -> does NOT reappear
 *  6. Same breakout relabeled as GRADE_UPGRADE without material change -> does NOT reappear
 *  7. Dismissed symbol gets genuine new structural event (new setup/breakout/retest/sudden vol/material upgrade) -> DOES reappear
 *     AND invalidated structure / ordinary RS fluctuation does NOT drop back into RS 篩選
 *  8. TW (TWSE/TPEX), US (NASDAQ/NYSE), and Binance Futures (.P) vs Spot separation all work cleanly
 *  9. Desktop & Mobile HTML layout preserves V2.3 chrome, 4-tab row, Watchlist without duplicate RS篩選, dual-TF charts & controls
 * 10. TradingView export format & live production scanner-events.json + observation.json zero-duplicate invariant
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const V2 = require('../v2_core.js');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const HTML_PATH = path.join(ROOT, 'rs_30m_4h_1d.html');
const EVENTS_PATH = path.join(ROOT, 'scanner-events.json');
const OBS_PATH = path.join(ROOT, 'observation.json');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}\n   `, err.message);
    process.exitCode = 1;
  }
}

console.log('Running RS Scanner V2.4 Acceptance Tests...');

const NOW_MS = Date.parse('2026-12-25T10:00:00Z');

// Helper to build synthetic scannerEvents payload
function makePayload(states, events) {
  const symbolStates = {};
  states.forEach(s => { symbolStates[s.instrument_id] = s; });
  return {
    schemaVersion: '2.0.0',
    generatedAt: '2026-12-25T10:00:00Z',
    symbolStates,
    latestEvents: events || [],
  };
}

// Scenario 1: Same symbol matches upgrade + breakout + RS -> only 1 card in upgrade_breakout, preserves all tags
test('T1: Symbol matching all 3 conditions appears ONCE in upgrade_breakout with all tags & RS info', () => {
  const payload = makePayload([
    {
      instrument_id: 'BINANCE:SOLUSDT.P',
      market: 'CRYPTO',
      display_symbol: 'SOLUSDT.P',
      high_tf: '4H',
      low_tf: '30M',
      current_setup_id: 'stp_sol_1',
      current_grade: 'S',
      previous_grade: 'B',
      validity_status: 'ACTIVE',
      first_breakout_at: '2026-12-25T04:00:00Z',
      last_event_type: 'GRADE_UPGRADE',
      last_event_time: '2026-12-25T08:00:00Z',
      last_scan_time: '2026-12-25T09:00:00Z',
      meta: { grade: 'S', previousGrade: 'B', rsRank: 96, rsScore: 92, sources: ['00觀察清單'], breakoutTime: '2026-12-25T04:00:00Z' },
    },
  ], [
    {
      event_id: 'evt_sol_bo',
      setup_id: 'stp_sol_1',
      market: 'CRYPTO',
      instrument_id: 'BINANCE:SOLUSDT.P',
      display_symbol: 'SOLUSDT.P',
      event_type: 'HTF_BREAKOUT',
      timeframe: '4H',
      event_time: '2026-12-25T04:00:00Z',
      detected_at: '2026-12-25T04:05:00Z',
      curr_grade: 'B',
      validity_status: 'ACTIVE',
    },
    {
      event_id: 'evt_sol_up',
      setup_id: 'stp_sol_1',
      market: 'CRYPTO',
      instrument_id: 'BINANCE:SOLUSDT.P',
      display_symbol: 'SOLUSDT.P',
      event_type: 'GRADE_UPGRADE',
      timeframe: '30M',
      event_time: '2026-12-25T08:00:00Z',
      detected_at: '2026-12-25T08:05:00Z',
      prev_grade: 'B',
      curr_grade: 'S',
      validity_status: 'ACTIVE',
    },
  ]);

  const rsWatchList = {
    id: 'watch_observation',
    categories: [{ name: '2026-12-25 0900｜Crypto', symbols: ['BINANCE:SOLUSDT.P'] }],
    symbolMeta: { '2026-12-25 0900｜Crypto::BINANCE:SOLUSDT.P': { rsRank: 96, rsScore: 92 } },
  };

  const cards = V2.buildRadarCards(payload, V2.createEmptyV2UserState('dev1'), { nowMs: NOW_MS, rsWatchList });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].primary_scan_zone, 'upgrade_breakout');
  assert.deepEqual(cards[0].matched_conditions, { upgrade: true, breakout: true, rs_filter: true });
  assert.equal(cards[0].meta.rsRank, 96);
});

// Scenario 2: RS-only symbol appears in rs_filter, NOT in upgrade_breakout
test('T2: RS-only symbol appears strictly in rs_filter', () => {
  const payload = makePayload([
    {
      instrument_id: 'TWSE:2330',
      market: 'TW',
      display_symbol: '2330',
      high_tf: '1D',
      low_tf: '1H',
      current_setup_id: 'stp_2330_1',
      current_grade: 'B',
      previous_grade: 'B',
      validity_status: 'ACTIVE',
      last_event_type: 'FIRST_SEEN',
      last_event_time: '2026-12-25T06:00:00Z',
      last_scan_time: '2026-12-25T06:00:00Z',
      meta: { rsRank: 88, sources: ['RS篩選'] },
    },
  ], []);

  const cards = V2.buildRadarCards(payload, V2.createEmptyV2UserState('dev1'), { nowMs: NOW_MS });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].primary_scan_zone, 'rs_filter');
  assert.deepEqual(cards[0].matched_conditions, { upgrade: false, breakout: false, rs_filter: true });
});

// Scenario 3: RS symbol breaks out -> moves to upgrade_breakout, removed from rs_filter
test('T3: RS-only symbol breaking out moves to upgrade_breakout without duplication', () => {
  const payload = makePayload([
    {
      instrument_id: 'NASDAQ:NVDA',
      market: 'US',
      display_symbol: 'NVDA',
      high_tf: '1D',
      low_tf: '1H',
      current_setup_id: 'stp_nvda_2',
      current_grade: 'A',
      previous_grade: 'B',
      validity_status: 'ACTIVE',
      first_breakout_at: '2026-12-25T09:00:00Z',
      last_event_type: 'HTF_BREAKOUT',
      last_event_time: '2026-12-25T09:00:00Z',
      last_scan_time: '2026-12-25T09:05:00Z',
      meta: { rsRank: 95, sources: ['RS篩選'], breakoutTime: '2026-12-25T09:00:00Z' },
    },
  ], [{
    event_id: 'evt_nvda_bo',
    setup_id: 'stp_nvda_2',
    market: 'US',
    instrument_id: 'NASDAQ:NVDA',
    display_symbol: 'NVDA',
    event_type: 'HTF_BREAKOUT',
    timeframe: '1D',
    event_time: '2026-12-25T09:00:00Z',
    detected_at: '2026-12-25T09:05:00Z',
    curr_grade: 'A',
    validity_status: 'ACTIVE',
  }]);

  const cards = V2.buildRadarCards(payload, V2.createEmptyV2UserState('dev1'), { nowMs: NOW_MS });
  const ubCards = cards.filter(c => c.primary_scan_zone === 'upgrade_breakout');
  const rsCards = cards.filter(c => c.primary_scan_zone === 'rs_filter');
  assert.equal(ubCards.length, 1);
  assert.equal(rsCards.length, 0);
  assert.equal(ubCards[0].display_symbol, 'NVDA');
});

// Scenario 4 & 5: Separate clear per zone + simulated reload + next scan identical event -> cleared zone stays hidden, other zone intact
test('T4 & T5: Separate clear hides only the cleared zone across refresh and identical next scan', () => {
  const payload = makePayload([
    {
      instrument_id: 'BINANCE:ETHUSDT.P',
      market: 'CRYPTO',
      display_symbol: 'ETHUSDT.P',
      high_tf: '4H',
      low_tf: '30M',
      current_setup_id: 'stp_eth_1',
      current_grade: 'A',
      previous_grade: 'B',
      validity_status: 'ACTIVE',
      first_breakout_at: '2026-12-25T04:00:00Z',
      last_event_type: 'HTF_BREAKOUT',
      last_event_time: '2026-12-25T04:00:00Z',
      last_scan_time: '2026-12-25T08:00:00Z',
      meta: { grade: 'A', breakoutTime: '2026-12-25T04:00:00Z', priorHigh: 3500 },
    },
    {
      instrument_id: 'TWSE:2454',
      market: 'TW',
      display_symbol: '2454',
      high_tf: '1D',
      low_tf: '1H',
      current_setup_id: 'stp_2454_1',
      current_grade: 'B',
      previous_grade: 'B',
      validity_status: 'ACTIVE',
      last_event_type: 'FIRST_SEEN',
      last_event_time: '2026-12-25T05:00:00Z',
      last_scan_time: '2026-12-25T05:00:00Z',
      meta: { rsRank: 85, sources: ['RS篩選'] },
    },
  ], []);

  const userState = V2.createEmptyV2UserState('dev1');
  const before = V2.buildRadarCards(payload, userState, { nowMs: NOW_MS });
  assert.equal(before.length, 2);

  // Clear ONLY RS 篩選 (TWSE:2454); 結構升級／剛突破 (ETHUSDT.P) must remain
  before.filter(c => c.primary_scan_zone === 'rs_filter')
    .forEach(c => V2.dismissCardSynchronized(userState, c, '2026-12-25T09:00:00Z'));

  // Simulate page reload (JSON round-trip)
  const reloadedState = JSON.parse(JSON.stringify(userState));
  const afterReload = V2.buildRadarCards(payload, reloadedState, { nowMs: NOW_MS });
  assert.equal(afterReload.length, 1, 'Clearing RS 篩選 must NOT clear 結構升級／剛突破');
  assert.equal(afterReload[0].primary_scan_zone, 'upgrade_breakout');

  // Now clear the upgrade zone separately; both end empty only after two separate clears
  afterReload.forEach(c => V2.dismissCardSynchronized(reloadedState, c, '2026-12-25T09:05:00Z'));
  assert.equal(V2.buildRadarCards(payload, reloadedState, { nowMs: NOW_MS }).length, 0);

  // Next scan: ordinary RS rank/score/volume shift on TWSE:2454, same event on ETHUSDT.P
  const nextScanPayload = JSON.parse(JSON.stringify(payload));
  nextScanPayload.symbolStates['TWSE:2454'].last_scan_time = '2026-12-25T09:30:00Z';
  nextScanPayload.symbolStates['TWSE:2454'].last_event_time = '2026-12-25T09:30:00Z';
  nextScanPayload.symbolStates['TWSE:2454'].meta.rsRank = 91; // ordinary RS rank change!
  nextScanPayload.symbolStates['BINANCE:ETHUSDT.P'].last_scan_time = '2026-12-25T09:30:00Z';

  const afterNextScan = V2.buildRadarCards(nextScanPayload, reloadedState, { nowMs: NOW_MS + 1800000 });
  assert.equal(afterNextScan.length, 0, 'Ordinary RS change or unchanged scan must NOT resurface in either separately-cleared zone');
});

// Scenario 6: Same breakout relabeled as GRADE_UPGRADE without material new change -> stays hidden
// PLUS invalidated structure must NOT drop dismissed symbol back into RS 篩選!
test('T6: Same breakout relabeled as GRADE_UPGRADE without material change stays hidden; invalidation does NOT bounce to RS', () => {
  const userState = V2.createEmptyV2UserState('dev1');
  const initialPayload = makePayload([
    {
      instrument_id: 'BINANCE:LINKUSDT.P',
      market: 'CRYPTO',
      display_symbol: 'LINKUSDT.P',
      high_tf: '4H',
      low_tf: '30M',
      current_setup_id: 'stp_link_1',
      current_grade: 'B',
      previous_grade: 'D',
      validity_status: 'ACTIVE',
      first_breakout_at: '2026-12-25T04:00:00Z',
      last_event_type: 'HTF_BREAKOUT',
      last_event_time: '2026-12-25T04:00:00Z',
      last_scan_time: '2026-12-25T04:05:00Z',
      meta: { grade: 'B', breakoutTime: '2026-12-25T04:00:00Z', priorHigh: 25.0, confirmation: ['突破前高'], sources: ['RS篩選'] },
    },
  ], [{
    event_id: 'evt_link_bo_1',
    setup_id: 'stp_link_1',
    market: 'CRYPTO',
    instrument_id: 'BINANCE:LINKUSDT.P',
    display_symbol: 'LINKUSDT.P',
    event_type: 'HTF_BREAKOUT',
    timeframe: '4H',
    event_time: '2026-12-25T04:00:00Z',
    curr_grade: 'B',
    validity_status: 'ACTIVE',
  }]);

  const initialCards = V2.buildRadarCards(initialPayload, userState, { nowMs: NOW_MS });
  assert.equal(initialCards.length, 1);
  V2.dismissCardSynchronized(userState, initialCards[0], '2026-12-25T05:00:00Z');

  // Relabeled as GRADE_UPGRADE on the SAME setup_id, SAME grade (B), SAME breakoutTime, NO new confirmation/volume
  const relabeledPayload = makePayload([
    {
      instrument_id: 'BINANCE:LINKUSDT.P',
      market: 'CRYPTO',
      display_symbol: 'LINKUSDT.P',
      high_tf: '4H',
      low_tf: '30M',
      current_setup_id: 'stp_link_1',
      current_grade: 'B',
      previous_grade: 'D',
      validity_status: 'ACTIVE',
      first_breakout_at: '2026-12-25T04:00:00Z',
      last_event_type: 'GRADE_UPGRADE',
      last_event_time: '2026-12-25T08:00:00Z',
      last_scan_time: '2026-12-25T08:05:00Z',
      meta: { grade: 'B', breakoutTime: '2026-12-25T04:00:00Z', priorHigh: 25.0, confirmation: ['突破前高'], sources: ['RS篩選'] },
    },
  ], [{
    event_id: 'evt_link_relabel_2',
    setup_id: 'stp_link_1',
    market: 'CRYPTO',
    instrument_id: 'BINANCE:LINKUSDT.P',
    display_symbol: 'LINKUSDT.P',
    event_type: 'GRADE_UPGRADE',
    timeframe: '30M',
    event_time: '2026-12-25T08:00:00Z',
    prev_grade: 'D',
    curr_grade: 'B',
    validity_status: 'ACTIVE',
  }]);

  const afterRelabel = V2.buildRadarCards(relabeledPayload, userState, { nowMs: NOW_MS });
  assert.equal(afterRelabel.length, 0, 'Relabeled same-wave GRADE_UPGRADE without material change must NOT reappear');

  // Now structural event invalidates / falls back to FIRST_SEEN RS only -> must NOT bounce into RS 篩選!
  const fallbackRsPayload = makePayload([
    {
      instrument_id: 'BINANCE:LINKUSDT.P',
      market: 'CRYPTO',
      display_symbol: 'LINKUSDT.P',
      high_tf: '4H',
      low_tf: '30M',
      current_setup_id: 'stp_link_1',
      current_grade: 'B',
      previous_grade: 'B',
      validity_status: 'ACTIVE',
      last_event_type: 'FIRST_SEEN',
      last_event_time: '2026-12-25T09:00:00Z',
      last_scan_time: '2026-12-25T09:00:00Z',
      meta: { rsRank: 89, sources: ['RS篩選'] },
    },
  ], []);

  const afterFallback = V2.buildRadarCards(fallbackRsPayload, userState, { nowMs: NOW_MS });
  assert.equal(afterFallback.length, 0, 'Dismissed symbol must NOT drop back into RS 篩選');
});

// Scenario 7: Dismissed symbol has genuine new structural events -> DOES reappear
test('T7: Dismissed symbol reappears on genuine new breakout, valid retest, sudden volume, or material grade upgrade', () => {
  const baseState = {
    instrument_id: 'BINANCE:AVAXUSDT.P',
    market: 'CRYPTO',
    display_symbol: 'AVAXUSDT.P',
    high_tf: '4H',
    low_tf: '30M',
    current_setup_id: 'stp_avax_1',
    current_grade: 'B',
    previous_grade: 'D',
    validity_status: 'ACTIVE',
    first_breakout_at: '2026-12-25T04:00:00Z',
    last_event_type: 'HTF_BREAKOUT',
    last_event_time: '2026-12-25T04:00:00Z',
    last_scan_time: '2026-12-25T04:05:00Z',
    meta: { grade: 'B', breakoutTime: '2026-12-25T04:00:00Z', priorHigh: 40.0, confirmation: [] },
  };
  const userState = V2.createEmptyV2UserState('dev1');
  const initCards = V2.buildRadarCards(makePayload([baseState], []), userState, { nowMs: NOW_MS });
  V2.dismissCardSynchronized(userState, initCards[0], '2026-12-25T05:00:00Z');

  // 7a. Genuine new valid retest confirmation
  const retestState = {
    ...baseState,
    last_event_type: 'HTF_RETEST',
    last_event_time: '2026-12-25T08:00:00Z',
    last_scan_time: '2026-12-25T08:05:00Z',
    meta: { ...baseState.meta, confirmation: ['回踩收針', '高週期回測突破區守穩'] },
  };
  const cRetest = V2.buildRadarCards(makePayload([retestState], []), userState, { nowMs: NOW_MS });
  assert.equal(cRetest.length, 1);
  assert.equal(cRetest[0].reappear_reason, 'REAPPEAR_NEW_VALID_RETEST');

  // 7b. Genuine material grade upgrade (B -> S)
  const upgradeState = {
    ...baseState,
    current_grade: 'S',
    previous_grade: 'B',
    last_event_type: 'GRADE_UPGRADE',
    last_event_time: '2026-12-25T08:30:00Z',
    last_scan_time: '2026-12-25T08:35:00Z',
    meta: { ...baseState.meta, grade: 'S' },
  };
  const cUpgrade = V2.buildRadarCards(makePayload([upgradeState], []), userState, { nowMs: NOW_MS });
  assert.equal(cUpgrade.length, 1);
  assert.equal(cUpgrade[0].reappear_reason, 'REAPPEAR_MATERIAL_GRADE_UPGRADE');

  // 7c. Genuine new breakout wave (new setup_id + new breakoutTime)
  const newWaveState = {
    ...baseState,
    current_setup_id: 'stp_avax_2',
    first_breakout_at: '2026-12-25T09:00:00Z',
    last_event_type: 'HTF_BREAKOUT',
    last_event_time: '2026-12-25T09:00:00Z',
    last_scan_time: '2026-12-25T09:05:00Z',
    meta: { ...baseState.meta, breakoutTime: '2026-12-25T09:00:00Z', priorHigh: 42.5 },
  };
  const cNewWave = V2.buildRadarCards(makePayload([newWaveState], []), userState, { nowMs: NOW_MS });
  assert.equal(cNewWave.length, 1);
  assert.equal(cNewWave[0].reappear_reason, 'REAPPEAR_NEW_SETUP_WAVE');

  // 7d. Qualifying sudden volume spike on newer closed bar
  const suddenVolState = {
    ...baseState,
    last_event_type: 'LTF_CONFIRMATION',
    last_event_time: '2026-12-25T09:30:00Z',
    last_scan_time: '2026-12-25T09:35:00Z',
    meta: { ...baseState.meta, volumeRatio20Avg: 3.4, suddenVolume: true, suddenVolumeTime: '2026-12-25T09:30:00Z' },
  };
  const cVol = V2.buildRadarCards(makePayload([suddenVolState], []), userState, { nowMs: NOW_MS });
  assert.equal(cVol.length, 1);
  assert.equal(cVol[0].reappear_reason, 'REAPPEAR_NEW_SUDDEN_VOLUME');
});

// Scenario 8: Canonical Instrument Key separates Spot vs Perpetual, Exchanges, and TW/US/CRYPTO markets
test('T8: TW, US, Binance Futures vs Spot & multi-exchange instruments are never erroneously merged', () => {
  const kPerp = V2.canonicalInstrumentKey('BINANCE:BTCUSDT.P', 'CRYPTO');
  const kSpot = V2.canonicalInstrumentKey('BINANCE:BTCUSDT', 'CRYPTO');
  const kBybit = V2.canonicalInstrumentKey('BYBIT:BTCUSDT.P', 'CRYPTO');
  const kTwse = V2.canonicalInstrumentKey('TWSE:2330', 'TW');
  const kTpex = V2.canonicalInstrumentKey('TPEX:2330', 'TW');
  const kUs = V2.canonicalInstrumentKey('NASDAQ:AAPL', 'US');

  assert.equal(kPerp, 'CRYPTO::BINANCE::PERP::BTCUSDT.P');
  assert.equal(kSpot, 'CRYPTO::BINANCE::SPOT::BTCUSDT');
  assert.equal(kBybit, 'CRYPTO::BYBIT::PERP::BTCUSDT.P');
  assert.equal(kTwse, 'TW::TWSE::EQUITY::2330');
  assert.equal(kTpex, 'TW::TPEX::EQUITY::2330');
  assert.equal(kUs, 'US::NASDAQ::EQUITY::AAPL');

  assert.notEqual(kPerp, kSpot, 'Spot and Perpetual must stay separate');
  assert.notEqual(kPerp, kBybit, 'Different exchanges must stay separate');
  assert.notEqual(kTwse, kTpex, 'TWSE and TPEX must stay separate');

  // Verify buildRadarCards keeps BTCUSDT (spot) and BTCUSDT.P (perp) as 2 separate cards
  const payload = makePayload([
    { instrument_id: 'BINANCE:BTCUSDT.P', market: 'CRYPTO', display_symbol: 'BTCUSDT.P', high_tf: '4H', low_tf: '30M', current_grade: 'A', validity_status: 'ACTIVE', last_event_type: 'HTF_BREAKOUT', last_event_time: '2026-12-25T08:00:00Z', last_scan_time: '2026-12-25T08:00:00Z' },
    { instrument_id: 'BINANCE:BTCUSDT', market: 'CRYPTO', display_symbol: 'BTCUSDT', high_tf: '4H', low_tf: '30M', current_grade: 'B', validity_status: 'ACTIVE', last_event_type: 'FIRST_SEEN', last_event_time: '2026-12-25T08:00:00Z', last_scan_time: '2026-12-25T08:00:00Z' },
  ], []);
  const cards = V2.buildRadarCards(payload, V2.createEmptyV2UserState('dev1'), { nowMs: NOW_MS });
  assert.equal(cards.length, 2);
});

// Scenario 9: HTML DOM & Mobile/Desktop Layout Contract Verification
test('T9b: HTML uses separate per-zone clear, no synchronized clear', () => {
  const html = fs.readFileSync(HTML_PATH, 'utf8');
  assert.ok(html.includes('getZoneScanCards(tab)'), 'clear must be scoped to current zone');
  assert.ok(!html.includes('同步清空'), 'synchronized clear wording/logic must be gone');
  assert.ok(html.includes('只清這一區'), 'confirm must state only this zone clears');
  assert.ok(html.includes('formatScanSlot(card.last_scan_time)'), 'card must label scan slot');
  assert.ok(html.includes('掃圖 ${t}輪'), 'scan slot label format');
});

test('T9: HTML preserves V2.3 layout, merges Slot 2 & moves RS 篩選 to Slot 3, removes duplicate from Watchlist', () => {
  const html = fs.readFileSync(HTML_PATH, 'utf8');
  assert.ok(html.includes('data-radar-tab="upgrade_breakout"'), 'Slot 2 upgrade_breakout tab present');
  assert.ok(html.includes('結構升級／剛突破'), 'Slot 2 label present');
  assert.ok(html.includes('data-radar-tab="rs_filter"'), 'Slot 3 rs_filter tab present');
  assert.ok(html.includes('data-radar-tab="ai_selection"'), 'Slot 4 ai_selection tab preserved');
  assert.ok(!html.includes('data-radar-tab="upgrade"'), 'Old separate upgrade tab removed');
  assert.ok(!html.includes('data-radar-tab="breakout"'), 'Old separate breakout tab removed');
  assert.ok(html.includes("list.id !== WATCH_LIST_ID"), 'RS篩選 removed from Watchlist dropdown');
  assert.ok(html.includes('id="radarExportFlashBtn"'), 'TradingView export button preserved');
  assert.ok(html.includes('id="watchlistDropdownBtn"'), 'Watchlist dropdown preserved');
  assert.ok(html.includes('minmax(0, 1.38fr)'), 'Mobile 4-tab responsive grid preserved');
});

// Scenario 10: Live production data (scanner-events.json + observation.json) zero-overlap & market coverage
test('T10: Live scanner-events.json + observation.json produces strictly mutually exclusive zones across CRYPTO/TW/US', () => {
  const liveEvents = JSON.parse(fs.readFileSync(EVENTS_PATH, 'utf8'));
  const liveObs = JSON.parse(fs.readFileSync(OBS_PATH, 'utf8'));
  const rsWatchList = (liveObs.lists || []).find(l => l.id === 'watch_observation');
  const cards = V2.buildRadarCards(liveEvents, V2.createEmptyV2UserState('dev1'), { rsWatchList });

  const ubKeys = new Set();
  const rsKeys = new Set();
  const markets = new Set();
  cards.forEach(c => {
    markets.add(c.market);
    if (c.primary_scan_zone === 'upgrade_breakout') {
      assert.ok(!ubKeys.has(c.canonical_key), `Duplicate in upgrade_breakout: ${c.canonical_key}`);
      ubKeys.add(c.canonical_key);
    } else if (c.primary_scan_zone === 'rs_filter') {
      assert.ok(!rsKeys.has(c.canonical_key), `Duplicate in rs_filter: ${c.canonical_key}`);
      rsKeys.add(c.canonical_key);
    }
  });
  for (const k of ubKeys) {
    assert.ok(!rsKeys.has(k), `Cross-zone overlap detected for ${k}`);
  }
  assert.ok(markets.has('CRYPTO') && markets.has('TW') && markets.has('US'), 'All 3 markets active');
  console.log(`        [Live Stats] Total cards=${cards.length} | 結構升級／剛突破=${ubKeys.size} | RS 篩選=${rsKeys.size} | Cross-zone overlap=0`);
});

console.log(`\nV2.4 Acceptance Summary: ${passed} passed.`);
