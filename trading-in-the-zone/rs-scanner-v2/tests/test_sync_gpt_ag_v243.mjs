#!/usr/bin/env node
/**
 * RS Scanner v2.4.3 — P0 Sync, P0 GPT Feed, and P1 AG Dual-Chart Acceptance Suite
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TITZ = path.resolve(__dirname, '..', '..');
const V2 = require(path.join(TITZ, 'rs-scanner-v2', 'v2_core.js'));

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

console.log('=== RS Scanner v2.4.3 Sync, GPT Feed & AG Tests ===');

test('1. Inline RSScannerV2Core in rs_30m_4h_1d.html matches v2_core.js bit-for-bit', () => {
  const html = fs.readFileSync(path.join(TITZ, 'rs_30m_4h_1d.html'), 'utf8');
  const v2Src = fs.readFileSync(path.join(TITZ, 'rs-scanner-v2', 'v2_core.js'), 'utf8').trim();
  assert.ok(html.includes(v2Src), 'rs_30m_4h_1d.html inline v2_core must match v2_core.js identically');
});

test('2. CRDT merge: passive viewedAt on Desktop NEVER erases Mobile dismissedAt or acknowledgedAt', () => {
  const mobile = V2.createEmptyV2UserState('dev_mobile');
  const desktop = V2.createEmptyV2UserState('dev_desktop');

  // Mobile dismisses evt_1 and acknowledges evt_2 at T=1000
  V2.setLwwEntry(mobile.eventStates, 'evt_1', { dismissedAt: '2027-01-02T01:00:00Z' }, false, 'dev_mobile', 1000);
  V2.setLwwEntry(mobile.eventStates, 'evt_2', { acknowledgedAt: '2027-01-02T01:00:00Z', viewedAt: '2027-01-02T00:59:00Z' }, false, 'dev_mobile', 1000);

  // Desktop passively scrolls past evt_1 and evt_2 later at T=5000 (markEventViewed only writes viewedAt)
  V2.setLwwEntry(desktop.eventStates, 'evt_1', { viewedAt: '2027-01-02T01:05:00Z' }, false, 'dev_desktop', 5000);
  V2.setLwwEntry(desktop.eventStates, 'evt_2', { viewedAt: '2027-01-02T01:05:00Z' }, false, 'dev_desktop', 5000);

  // Commutative check: merge(desktop, mobile) AND merge(mobile, desktop)
  for (const merged of [V2.mergeV2SyncStates(desktop, mobile), V2.mergeV2SyncStates(mobile, desktop)]) {
    const e1 = V2.getLwwValue(merged.eventStates, 'evt_1');
    const e2 = V2.getLwwValue(merged.eventStates, 'evt_2');
    assert.equal(e1.dismissedAt, '2027-01-02T01:00:00Z', 'dismissedAt must survive newer passive viewedAt');
    assert.equal(e1.viewedAt, '2027-01-02T01:05:00Z', 'viewedAt should also be preserved');
    assert.equal(e2.acknowledgedAt, '2027-01-02T01:00:00Z', 'acknowledgedAt must survive newer passive viewedAt');
    assert.equal(e2.viewedAt, '2027-01-02T00:59:00Z', 'earliest viewedAt should be retained');
  }
});

test('3. CRDT merge: explicit restore (dismissedClearedAt) and un-ack (ackClearedAt) propagate cleanly', () => {
  const mobile = V2.createEmptyV2UserState('dev_mobile');
  const desktop = V2.createEmptyV2UserState('dev_desktop');

  V2.setLwwEntry(mobile.eventStates, 'evt_1', { dismissedAt: '2027-01-02T01:00:00Z' }, false, 'dev_mobile', 1000);
  V2.setLwwEntry(desktop.eventStates, 'evt_1', { dismissedAt: null, dismissedClearedAt: '2027-01-02T02:00:00Z' }, false, 'dev_desktop', 2000);

  V2.setLwwEntry(mobile.eventStates, 'evt_2', { acknowledgedAt: '2027-01-02T01:00:00Z' }, false, 'dev_mobile', 1000);
  V2.setLwwEntry(desktop.eventStates, 'evt_2', { acknowledgedAt: null, ackClearedAt: '2027-01-02T02:00:00Z' }, false, 'dev_desktop', 2000);

  const merged = V2.mergeV2SyncStates(mobile, desktop);
  assert.equal(V2.getLwwValue(merged.eventStates, 'evt_1').dismissedAt, null, 'Explicit newer restore must clear dismissedAt');
  assert.equal(V2.getLwwValue(merged.eventStates, 'evt_2').acknowledgedAt, null, 'Explicit newer un-ack must clear acknowledgedAt');
});

test('4. CRDT merge: symbolActions lastExportedAt NEVER erases dismissedSnapshot; 843 legacy dismissals stay intact', () => {
  const mobile = V2.createEmptyV2UserState('dev_mobile');
  const desktop = V2.createEmptyV2UserState('dev_desktop');

  for (let i = 0; i < 843; i++) {
    V2.setLwwEntry(mobile.eventStates, `evt_old_${i}`, { dismissedAt: '2026-12-30T00:00:00Z' }, false, 'dev_mobile', 1000 + i);
  }
  V2.setLwwEntry(mobile.symbolActions, 'CRYPTO::BINANCE::PERP::TESTUSDT.P', {
    dismissedAt: '2027-01-02T01:00:00Z',
    dismissedSnapshot: { dismissedAt: '2027-01-02T01:00:00Z', structuralKey: 'abc', zoneAtDismiss: 'upgrade_breakout' },
  }, false, 'dev_mobile', 2000);

  // Desktop exports TV list later (writes only lastExportedAt) and passively views 10 old events
  V2.setLwwEntry(desktop.symbolActions, 'CRYPTO::BINANCE::PERP::TESTUSDT.P', {
    lastExportedAt: '2027-01-02T02:00:00Z',
  }, false, 'dev_desktop', 9000);
  for (let i = 0; i < 10; i++) {
    V2.setLwwEntry(desktop.eventStates, `evt_old_${i}`, { viewedAt: '2027-01-02T02:00:00Z' }, false, 'dev_desktop', 9000);
  }

  const merged = V2.mergeV2SyncStates(desktop, mobile);
  const dismissedCount = Object.values(merged.eventStates).filter(e => e && !e.deleted && e.value && e.value.dismissedAt).length;
  assert.equal(dismissedCount, 843, 'All 843 dismissed events must be preserved without loss');
  const sym = V2.getLwwValue(merged.symbolActions, 'CRYPTO::BINANCE::PERP::TESTUSDT.P');
  assert.ok(sym.dismissedSnapshot && sym.dismissedSnapshot.structuralKey === 'abc', 'dismissedSnapshot must survive lastExportedAt write');
  assert.equal(sym.lastExportedAt, '2027-01-02T02:00:00Z', 'lastExportedAt must also be retained');
  assert.equal(V2.isV2UserStateNonEmpty(V2.createEmptyV2UserState('empty')), false);
  assert.equal(V2.isV2UserStateNonEmpty(merged), true);
});

test('5. Surgical applyObservationOverlay preserves existing evt_... IDs (zero 371-symbol evt_js_ drift)', () => {
  const ev = JSON.parse(fs.readFileSync(path.join(TITZ, 'scanner-events.json'), 'utf8'));
  const obs = JSON.parse(fs.readFileSync(path.join(TITZ, 'observation.json'), 'utf8'));
  const obsLists = obs.lists.map((l, idx) => ({
    id: l.id || `obs_${idx}`, name: l.name, createdAt: obs.updatedAt, updatedAt: obs.updatedAt,
    isObservation: true, isSFocus: l.id === 's_focus', symbolMeta: l.symbolMeta || {}, categories: l.categories || [],
  }));
  // Simulate observation.json updatedAt being 5 minutes newer while individual symbol scanTimes match
  const simulatedNewerObsTime = new Date(Date.parse(obs.updatedAt) + 5 * 60 * 1000).toISOString();
  const overlaid = V2.applyObservationOverlay(ev, obsLists, simulatedNewerObsTime);
  const watchList = obsLists.find(l => l.id === 'watch_observation');
  const cardsDirect = V2.buildRadarCards(ev, V2.createEmptyV2UserState('a'), { market: 'ALL', rsWatchList: watchList });
  const cardsOverlaid = V2.buildRadarCards(overlaid, V2.createEmptyV2UserState('b'), { market: 'ALL', rsWatchList: watchList });
  const directIds = new Map(cardsDirect.map(c => [c.canonical_key, c.primaryEvent.event_id]));
  let drift = 0;
  for (const c of cardsOverlaid) {
    if (directIds.get(c.canonical_key) !== c.primaryEvent.event_id) drift++;
  }
  assert.equal(drift, 0, `Expected 0 event_id drift with surgical overlay, got ${drift}`);
});

test('6. Public GPT upgrade-breakout-feed.json is compact, read-only, non-private, and matches UI top events', () => {
  const feedPath = path.join(TITZ, 'upgrade-breakout-feed.json');
  assert.ok(fs.existsSync(feedPath), 'upgrade-breakout-feed.json must exist');
  const rawStr = fs.readFileSync(feedPath, 'utf8');
  assert.ok(rawStr.length < 300 * 1024, `Feed should stay compact (<300 KB), got ${(rawStr.length / 1024).toFixed(1)} KB`);
  const feed = JSON.parse(rawStr);
  assert.equal(feed.read_only, true);
  assert.equal(feed.contains_private_user_state, false);
  assert.ok(feed.generated_at_utc && feed.generated_at_taipei, 'Must include UTC and Taipei timestamps');
  assert.ok(feed.items.length > 0, 'Must contain active upgrade_breakout items');
  assert.equal(feed.items[0].display_symbol, 'JELLYJELLYUSDT.P', 'Top item must match RS Scanner live order');
  assert.ok(feed.items[0].kline_endpoints.timeframes['4h'].includes('fapi.binance.com'), 'Crypto perp must point to Binance Futures');
  assert.ok(feed.items.every(x => x.stale === false), 'Stale signals must be excluded from active feed');
  // Ensure no private keys leaked
  for (const forbidden of ['duelAccounts', 'sessionid', 'apiKey', 'dismissedAt', 'flashItems']) {
    assert.ok(!rawStr.includes(forbidden), `Public GPT feed must never contain ${forbidden}`);
  }
});

test('7. rs_30m_4h_1d.html parses cleanly and includes v2.4.3 sync, GPT export, and AG 1D+1H card features', () => {
  const html = fs.readFileSync(path.join(TITZ, 'rs_30m_4h_1d.html'), 'utf8');
  assert.ok(html.includes('v2.4.3'));
  assert.ok(html.includes('data-ag-tf="1d"') && html.includes('data-ag-tf="1h"'), 'AG cards must render real 1D + 1H canvases');
  assert.ok(html.includes('id="exportGptUpgradeBtn"'), 'Must include GPT scan export button in settings');
  assert.ok(html.includes('runTransaction'), 'Must use atomic Firestore runTransaction in syncPushNow');
  assert.ok(html.includes('applyObservationOverlay'), 'Must use surgical observation overlay');
  const scriptMatches = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptMatches.length >= 2);
  for (let i = 0; i < scriptMatches.length; i++) {
    new Function(scriptMatches[i][1]);
  }
});

console.log(`\nSummary: ${passed}/7 v2.4.3 sync, GPT feed & AG checks passed.`);
