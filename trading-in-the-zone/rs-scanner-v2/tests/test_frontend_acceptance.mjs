#!/usr/bin/env node
/**
 * RS Scanner v2.0 — Frontend Core Acceptance Tests (Section 14 Criteria #1–#4, #6, #9, #10, #11).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const V2 = require('../v2_core.js');

const REPO_TITZ = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const obsData = JSON.parse(fs.readFileSync(path.join(REPO_TITZ, 'observation.json'), 'utf8'));
const scannerEvents = JSON.parse(fs.readFileSync(path.join(REPO_TITZ, 'scanner-events.json'), 'utf8'));

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`  PASS  ${name}`);
  passed++;
}

console.log('Running RS Scanner v2.0 Frontend Core Acceptance Tests...');

// Criterion #1: 10 duplicate scans of same symbol -> strictly 1 Radar card with merged history
test('C1: Same symbol repeated 10x with unchanged setup -> 1 Radar card, merged timeline', () => {
  const cats = [];
  const symbolMeta = {};
  for (let i = 0; i < 10; i++) {
    const cname = `2026-12-1${Math.floor(i / 3)} ${String((i % 3) * 6 + 9).padStart(2, '0')}00｜Crypto`;
    cats.unshift({ name: cname, symbols: ['BINANCE:DUPUSDT.P'] });
    symbolMeta[`${cname}::BINANCE:DUPUSDT.P`] = {
      grade: 'B',
      previousGrade: i === 0 ? null : 'B',
      market: '加密貨幣',
      scanTime: new Date(Date.UTC(2026, 11, 10, i * 4)).toISOString(),
      dataTime: new Date(Date.UTC(2026, 11, 10, i * 4)).toISOString(),
      highTf: '4H',
      lowTf: '30M',
      breakoutTime: '2026-12-09T12:00:00+08:00',
      lowPattern: '緩步向上',
      confirmation: [],
      waiting: ['回踩後轉強'],
      spreadPct: 2.5,
      distMa60Pct: 5.0,
    };
  }
  const synth = V2.synthesizeEventsFromObservation([{ id: 'watch_observation', categories: cats, symbolMeta }]);
  const userState = V2.createEmptyV2UserState('test_dev');
  const cards = V2.buildRadarCards(synth, userState);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].seen_count, 10);
  const boEvents = synth.latestEvents.filter(e => e.event_type === 'HTF_BREAKOUT');
  assert.equal(boEvents.length, 1);
});

// Criterion #2: B -> S upgrade changes remoteSig even when symbol list & category are identical!
test('C2: remoteSig detects B->S metadata upgrade even when list & symbols are unchanged', () => {
  const obsB = [{
    id: 's_focus',
    name: '⭐ S級重點觀察',
    categories: [{ name: '加密貨幣', symbols: ['BINANCE:SAPIENUSDT.P'] }],
    symbolMeta: { '加密貨幣::BINANCE:SAPIENUSDT.P': { grade: 'B', confirmation: [], scanTime: '2026-12-17T16:00:00+08:00' } },
  }];
  const obsS = [{
    id: 's_focus',
    name: '⭐ S級重點觀察',
    categories: [{ name: '加密貨幣', symbols: ['BINANCE:SAPIENUSDT.P'] }],
    symbolMeta: { '加密貨幣::BINANCE:SAPIENUSDT.P': { grade: 'S', previousGrade: 'B', confirmation: ['高週期回測突破區守穩'], scanTime: '2026-12-17T22:00:00+08:00' } },
  }];
  const sigB = V2.computeRemoteSig(obsB, [], [], null);
  const sigS = V2.computeRemoteSig(obsS, [], [], null);
  assert.notEqual(sigB, sigS, 'remoteSig MUST change when symbolMeta grade upgrades B -> S');
});

// Criterion #3: Clearing all visible Radar events hides old events while keeping history & surfacing NEW events
test('C3: Clearing all cards hides old events without erasing history; genuinely new event still surfaces', () => {
  const userState = V2.createEmptyV2UserState('dev_a');
  const initialCards = V2.buildRadarCards(scannerEvents, userState);
  assert.ok(initialCards.length === 152, `Expected 152 unique symbols, got ${initialCards.length}`);

  // Dismiss all current events
  const nowIso = '2026-12-17T23:10:00Z';
  initialCards.forEach(c => {
    V2.setLwwEntry(userState.eventStates, c.primaryEvent.event_id, { dismissedAt: nowIso }, false, 'dev_a');
  });
  const afterClear = V2.buildRadarCards(scannerEvents, userState);
  assert.equal(afterClear.length, 0, 'All currently dismissed events should be hidden');
  // Underlying market history untouched!
  assert.equal(Object.keys(scannerEvents.symbolStates).length, 152);

  // Now a NEW event arrives for SAPIENUSDT.P (NEW_SETUP or newer event_id)
  const cloneEvents = JSON.parse(JSON.stringify(scannerEvents));
  const newEv = {
    event_id: 'evt_brand_new_999',
    setup_id: 'stp_new_999',
    market: 'CRYPTO',
    instrument_id: 'BINANCE:SAPIENUSDT.P',
    display_symbol: 'SAPIENUSDT.P',
    event_type: 'GRADE_UPGRADE',
    timeframe: '30M',
    event_time: '2026-12-18T02:00:00Z',
    detected_at: '2026-12-18T02:01:00Z',
    backfilled: false,
    prev_grade: 'B',
    curr_grade: 'S',
    reason: '新波段升級 S 級',
    radar_bucket: 'upgrade',
    priority_score: 115,
    validity_status: 'ACTIVE',
  };
  cloneEvents.latestEvents.unshift(newEv);
  const afterNew = V2.buildRadarCards(cloneEvents, userState);
  assert.equal(afterNew.length, 1, 'Brand-new event must surface even after clear-all');
  assert.equal(afterNew[0].instrument_id, 'BINANCE:SAPIENUSDT.P');
});

// Criterion #4: Off-screen cards are evaluated completely independent of IntersectionObserver / DOM
test('C4: Event engine evaluates all 152 symbols (including bottom-of-list items) without DOM scrolling', () => {
  const synth = V2.synthesizeEventsFromObservation(obsData.lists);
  assert.equal(Object.keys(synth.symbolStates).length, 152);
  assert.ok(synth.symbolStates['BINANCE:SAPIENUSDT.P'].current_grade === 'S');
  assert.ok(synth.symbolStates['TWSE:1232'].current_grade === 'S');
  assert.ok(synth.symbolStates['TWSE:1476'].current_grade === 'S');
  assert.ok(synth.latestEvents.length > 100);
});

// Criterion #6: Kline cache TTL & closed-candle boundary invalidation
test('C6: Kline cache expires on TTL and when newer closed candle boundary passes; errors never fresh', () => {
  const t0 = Date.parse('2026-12-17T12:10:00Z');
  const freshEntry = {
    candles: [{ time: t0 }],
    error: null,
    fetchedAt: t0,
    expiresAt: t0 + 90_000,
    lastClosedCandleTime: Date.parse('2026-12-17T12:00:00Z'),
  };
  assert.equal(V2.isCacheEntryFresh(freshEntry, 'CRYPTO', '30m', t0 + 30_000), true);
  assert.equal(V2.isCacheEntryFresh(freshEntry, 'CRYPTO', '30m', t0 + 95_000), false, 'Must expire after TTL');
  // Even if expiresAt were huge, passing 12:30Z closed candle boundary must invalidate cache!
  const longTtlEntry = { ...freshEntry, expiresAt: t0 + 3600_000 };
  assert.equal(
    V2.isCacheEntryFresh(longTtlEntry, 'CRYPTO', '30m', Date.parse('2026-12-17T12:31:00Z')),
    false,
    'Must invalidate when new 30m closed candle exists'
  );
  const errEntry = { ...freshEntry, error: 'HTTP 502' };
  assert.equal(V2.isCacheEntryFresh(errEntry, 'CRYPTO', '30m', t0 + 1000), false, 'Error entries must never be considered fresh');
});

// Criterion #9: Cross-device phone + desktop sync NEVER resurrects cleared/restored/un-flashed items!
test('C9: Cross-device LWW + Tombstone sync prevents state resurrection across phone and desktop', () => {
  // Both phone and desktop start with SAPIEN in flash and evt_1 dismissed at T=1000
  const phone = V2.createEmptyV2UserState('phone');
  const desktop = V2.createEmptyV2UserState('desktop');
  V2.setLwwEntry(phone.flashItems, 'SAPIENUSDT.P', { raw: 'BINANCE:SAPIENUSDT.P', date: '2026-12-17' }, false, 'phone', 1000);
  V2.setLwwEntry(phone.eventStates, 'evt_1', { dismissedAt: '2026-12-17T10:00:00Z' }, false, 'phone', 1000);
  V2.setLwwEntry(phone.legacyReadMap, 'watch::SAPIEN', { read: true }, false, 'phone', 1000);

  // Sync phone -> desktop
  let syncedDesktop = V2.mergeV2SyncStates(desktop, phone);
  assert.ok(V2.getLwwValue(syncedDesktop.flashItems, 'SAPIENUSDT.P'));

  // At T=2000 on Desktop: user REMOVES SAPIEN from flash, RESTORES evt_1, and UN-READS watch::SAPIEN
  V2.setLwwEntry(syncedDesktop.flashItems, 'SAPIENUSDT.P', null, true, 'desktop', 2000);
  V2.setLwwEntry(syncedDesktop.eventStates, 'evt_1', { dismissedAt: null }, false, 'desktop', 2000);
  V2.setLwwEntry(syncedDesktop.legacyReadMap, 'watch::SAPIEN', null, true, 'desktop', 2000);

  // Phone comes back online with STALE T=1000 data and merges in BOTH directions!
  const mergedPhone = V2.mergeV2SyncStates(phone, syncedDesktop);
  const mergedDesktop = V2.mergeV2SyncStates(syncedDesktop, phone);

  for (const m of [mergedPhone, mergedDesktop]) {
    assert.equal(V2.getLwwValue(m.flashItems, 'SAPIENUSDT.P'), null, 'Removed flash item must NOT resurrect');
    assert.equal(V2.getLwwValue(m.eventStates, 'evt_1').dismissedAt, null, 'Restored event must NOT re-dismiss');
    assert.equal(V2.getLwwValue(m.legacyReadMap, 'watch::SAPIEN'), null, 'Cleared read mark must NOT resurrect');
  }
});

// Criterion #10: TV Export format & DOM unique ID check
test('C10: Unique DOM IDs prevent cross-group collisions & legacy date groups stay intact', () => {
  const id1 = V2.safeDomId('watch_observation::2026-12-17 2200｜Crypto::SAPIENUSDT.P');
  const id2 = V2.safeDomId('watch_observation::2026-12-17 1600｜Crypto::SAPIENUSDT.P');
  assert.notEqual(id1, id2, 'Cross-group cards for the same symbol MUST have unique DOM IDs');

  const watchList = obsData.lists.find(l => l.id === 'watch_observation');
  assert.equal(watchList.categories.length, 53, 'All 53 original date groups preserved untouched');
});

// Criterion #11: Legacy v3 storage safely migrates without blocking future S upgrades
test('C11: Legacy v3 string watchRemoved migrates safely and NEVER blocks new S upgrade events', () => {
  const migrationTime = Date.parse('2026-12-17T18:00:00Z');
  const v3Data = {
    flash: [{ raw: 'BINANCE:BTCUSDT.P', date: '2026-12-17' }],
    readMap: { 'watch_observation::2026-12-16 2200｜Crypto::BTCUSDT.P': true },
    watchRemoved: {
      watch_observation: ['SAPIENUSDT.P', { s: 'JOEUSDT.P', scan: '2026-12-16T16:00:00+08:00' }],
      s_focus: ['SAPIENUSDT.P'], // Old v3 string in s_focus that caused mobile S bug!
    },
    watchRemovedGroups: {
      watch_observation: ['12-02'],
      s_focus: ['加密貨幣'], // Must NOT block future S signals!
    },
  };
  const v2State = V2.migrateV3StorageToV2(v3Data, 'dev_mig', migrationTime);
  assert.ok(V2.getLwwValue(v2State.flashItems, 'BTCUSDT.P'), 'v3 flash migrated');
  assert.equal(V2.getLwwValue(v2State.dismissedGroups, 's_focus::加密貨幣'), null, 's_focus group dismissal must not block future S');

  // Old event BEFORE migration is suppressed
  assert.equal(
    V2.isEventDismissed(v2State, {
      event_id: 'evt_old', instrument_id: 'BINANCE:SAPIENUSDT.P', display_symbol: 'SAPIENUSDT.P',
      event_type: 'FIRST_SEEN', event_time: '2026-12-15T10:00:00Z',
    }),
    true
  );

  // Brand-new GRADE_UPGRADE AFTER migration MUST NOT be blocked by legacy string entry!
  assert.equal(
    V2.isEventDismissed(v2State, {
      event_id: 'evt_new_s', instrument_id: 'BINANCE:SAPIENUSDT.P', display_symbol: 'SAPIENUSDT.P',
      event_type: 'GRADE_UPGRADE', event_time: '2026-12-17T21:30:00Z',
    }),
    false,
    'Legacy v3 string removal MUST NOT block new events after migration'
  );
});

// Research Lab analytics sanity test
test('Sec 12: Research Lab computes unseen, B->S conversion, and crypto schedule gaps accurately', () => {
  const userState = V2.createEmptyV2UserState('dev_r');
  const stats = V2.computeResearchAnalytics(scannerEvents, userState);
  assert.equal(stats.totalUniqueSymbols, 152);
  assert.ok(stats.unseenCount > 0);
  assert.ok(stats.upgradedToSCount >= 34);
  assert.equal(stats.scheduleGaps.length, 8);
});

console.log(`\nALL ${passed} FRONTEND CORE ACCEPTANCE TESTS PASSED.`);
