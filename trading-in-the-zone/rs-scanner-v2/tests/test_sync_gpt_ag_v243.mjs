#!/usr/bin/env node
/**
 * RS Scanner v2.4.3 — P0 Sync, P0 GPT Feed Pipeline (Fail-Closed & Same-Source), and P1 AG Acceptance Suite
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TITZ = path.resolve(__dirname, '..', '..');
const V2 = require(path.join(TITZ, 'rs-scanner-v2', 'v2_core.js'));
const EXPORTER_SCRIPT = path.join(TITZ, 'rs-scanner-v2', 'export_gpt_upgrade_feed.mjs');
const IMPORT_OBS_SCRIPT = path.join(TITZ, 'rs-scanner-v2', 'import_observation.py');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

console.log('=== RS Scanner v2.4.3 Sync, GPT Feed Pipeline & AG Tests ===');

test('1. Inline RSScannerV2Core in rs_30m_4h_1d.html matches v2_core.js bit-for-bit', () => {
  const html = fs.readFileSync(path.join(TITZ, 'rs_30m_4h_1d.html'), 'utf8');
  const v2Src = fs.readFileSync(path.join(TITZ, 'rs-scanner-v2', 'v2_core.js'), 'utf8').trim();
  assert.ok(html.includes(v2Src), 'rs_30m_4h_1d.html inline v2_core must match v2_core.js identically');
});

test('2. CRDT merge: passive viewedAt on Desktop NEVER erases Mobile dismissedAt or acknowledgedAt', () => {
  const mobile = V2.createEmptyV2UserState('dev_mobile');
  const desktop = V2.createEmptyV2UserState('dev_desktop');

  V2.setLwwEntry(mobile.eventStates, 'evt_1', { dismissedAt: '2027-01-02T01:00:00Z' }, false, 'dev_mobile', 1000);
  V2.setLwwEntry(mobile.eventStates, 'evt_2', { acknowledgedAt: '2027-01-02T01:00:00Z', viewedAt: '2027-01-02T00:59:00Z' }, false, 'dev_mobile', 1000);

  V2.setLwwEntry(desktop.eventStates, 'evt_1', { viewedAt: '2027-01-02T01:05:00Z' }, false, 'dev_desktop', 5000);
  V2.setLwwEntry(desktop.eventStates, 'evt_2', { viewedAt: '2027-01-02T01:05:00Z' }, false, 'dev_desktop', 5000);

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

test('6. Public GPT upgrade-breakout-feed.json is compact, zero-network, read-only, non-private, and matches UI top events', () => {
  const feedPath = path.join(TITZ, 'upgrade-breakout-feed.json');
  assert.ok(fs.existsSync(feedPath), 'upgrade-breakout-feed.json must exist');
  const rawStr = fs.readFileSync(feedPath, 'utf8');
  assert.ok(rawStr.length < 300 * 1024, `Feed should stay compact (<300 KB), got ${(rawStr.length / 1024).toFixed(1)} KB`);
  const feed = JSON.parse(rawStr);
  assert.equal(feed.read_only, true);
  assert.equal(feed.contains_private_user_state, false);
  assert.equal(feed.source.live_ohlc_enrichment_used, false, 'Pipeline feed must not block on external live OHLC calls');
  assert.equal(feed.source.same_round_aligned, true, 'Feed must be same-round aligned with observation.json');
  assert.equal(feed.source.consistency_check, 'PASS');
  assert.ok(feed.source.scanner_events_sha256 && feed.source.observation_sha256, 'Must embed SHA-256 source fingerprints');
  assert.ok(feed.generated_at_utc && feed.generated_at_taipei, 'Must include UTC and Taipei timestamps');
  assert.ok(feed.items.length > 0, 'Must contain active upgrade_breakout items');
  assert.equal(feed.items[0].display_symbol, 'JELLYJELLYUSDT.P', 'Top item must match RS Scanner live order');
  assert.ok(feed.items[0].kline_endpoints.timeframes['4h'].includes('fapi.binance.com'), 'Crypto perp must point to Binance Futures');
  assert.ok(feed.items.every(x => x.stale === false), 'Stale signals must be excluded from active feed');
  for (const forbidden of ['duelAccounts', 'sessionid', 'apiKey', 'dismissedAt', 'flashItems', 'wyverner2005@gmail']) {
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

test('8. Pre-commit consistency gate (--verify --strict-same-round) PASSES on live repo source + feed', () => {
  const out = execFileSync(process.execPath, [EXPORTER_SCRIPT, '--verify', '--strict-same-round'], { encoding: 'utf8' });
  assert.ok(out.includes('VERIFY_OK') && out.includes('aligned=true'), `Unexpected verify output: ${out}`);
});

test('9. Fail-closed guarantees: corrupted input, failed scan, cross-round mismatch, and tampered feed all fail without overwriting', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-feed-fc-'));
  try {
    const sentinel = '{"sentinel":"must_not_be_overwritten"}\n';
    const feedOut = path.join(tmp, 'upgrade-breakout-feed.json');
    fs.writeFileSync(feedOut, sentinel, 'utf8');

    // (a) Corrupted scanner-events.json
    const badEv = path.join(tmp, 'bad-events.json');
    fs.writeFileSync(badEv, '{not valid json', 'utf8');
    assert.throws(() => execFileSync(process.execPath, [EXPORTER_SCRIPT, '--scanner-events', badEv, '--no-observation', '--out', feedOut], { stdio: 'pipe' }));
    assert.equal(fs.readFileSync(feedOut, 'utf8'), sentinel, 'Corrupted input must not overwrite existing feed');

    // (b) Failed scan status
    const realEv = JSON.parse(fs.readFileSync(path.join(TITZ, 'scanner-events.json'), 'utf8'));
    const failedEv = { ...realEv, lastSuccessfulScan: { ...(realEv.lastSuccessfulScan || {}), status: 'failed' } };
    const failedEvPath = path.join(tmp, 'failed-events.json');
    fs.writeFileSync(failedEvPath, JSON.stringify(failedEv), 'utf8');
    assert.throws(() => execFileSync(process.execPath, [EXPORTER_SCRIPT, '--scanner-events', failedEvPath, '--no-observation', '--out', feedOut], { stdio: 'pipe' }));
    assert.equal(fs.readFileSync(feedOut, 'utf8'), sentinel, 'Failed scan must not overwrite existing feed');

    // (c) Cross-round timestamp mismatch under --strict-same-round
    const realObs = JSON.parse(fs.readFileSync(path.join(TITZ, 'observation.json'), 'utf8'));
    const staleObs = { ...realObs, updatedAt: '2026-12-30T08:00:00+08:00' };
    const staleObsPath = path.join(tmp, 'stale-obs.json');
    fs.writeFileSync(staleObsPath, JSON.stringify(staleObs), 'utf8');
    assert.throws(() => execFileSync(process.execPath, [
      EXPORTER_SCRIPT,
      '--scanner-events', path.join(TITZ, 'scanner-events.json'),
      '--observation', staleObsPath,
      '--out', feedOut,
      '--strict-same-round',
    ], { stdio: 'pipe' }));
    assert.equal(fs.readFileSync(feedOut, 'utf8'), sentinel, 'Cross-round mismatch must fail closed without overwriting');

    // (d) Tampered feed fails --verify
    execFileSync(process.execPath, [
      EXPORTER_SCRIPT,
      '--scanner-events', path.join(TITZ, 'scanner-events.json'),
      '--observation', path.join(TITZ, 'observation.json'),
      '--out', feedOut,
      '--strict-same-round',
    ], { stdio: 'pipe' });
    const parsed = JSON.parse(fs.readFileSync(feedOut, 'utf8'));
    parsed.items.pop();
    fs.writeFileSync(feedOut, JSON.stringify(parsed), 'utf8');
    assert.throws(() => execFileSync(process.execPath, [
      EXPORTER_SCRIPT,
      '--verify',
      '--strict-same-round',
      '--scanner-events', path.join(TITZ, 'scanner-events.json'),
      '--observation', path.join(TITZ, 'observation.json'),
      '--out', feedOut,
    ], { stdio: 'pipe' }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('10. Offline Python pipeline hook: import_observation.py auto-exports same-source scanner-events.json + upgrade-breakout-feed.json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-pipe-obs-'));
  try {
    const dbPath = path.join(tmp, 'scanner_test.db');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    // Copy current valid observation.json into sibling output dir (same layout as trading-in-the-zone/)
    const obsCopy = path.join(outDir, 'observation.json');
    fs.copyFileSync(path.join(TITZ, 'observation.json'), obsCopy);
    const evOut = path.join(outDir, 'scanner-events.json');
    const feedOut = path.join(outDir, 'upgrade-breakout-feed.json');

    const pyOut = execFileSync('python3', [
      IMPORT_OBS_SCRIPT,
      '--observation', obsCopy,
      '--db', dbPath,
      '--export', evOut,
      '--strict-same-round',
    ], { encoding: 'utf8' });
    const summary = JSON.parse(pyOut);
    assert.equal(summary.upgrade_feed_exported, true, 'import_observation.py must report upgrade_feed_exported=true');
    assert.ok(fs.existsSync(evOut), 'scanner-events.json must be emitted');
    assert.ok(fs.existsSync(feedOut), 'sibling upgrade-breakout-feed.json must be auto-emitted');

    // Verify exact consistency between the newly generated scanner-events.json, observation.json, and upgrade-breakout-feed.json
    const verifyOut = execFileSync(process.execPath, [
      EXPORTER_SCRIPT,
      '--verify',
      '--strict-same-round',
      '--scanner-events', evOut,
      '--observation', obsCopy,
      '--out', feedOut,
    ], { encoding: 'utf8' });
    assert.ok(verifyOut.includes('VERIFY_OK') && verifyOut.includes('aligned=true'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('11. Incremental temp-file wrapper compatibility: db.export_scanner_events_json resolves sibling full observation.json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-pipe-inc-'));
  try {
    const dbPath = path.join(tmp, 'scanner_inc.db');
    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    // Full observation.json sits alongside scanner-events.json, while caller imports a temp subset file (like Muse's tmp*.json)
    const fullObs = JSON.parse(fs.readFileSync(path.join(TITZ, 'observation.json'), 'utf8'));
    const siblingObs = path.join(outDir, 'observation.json');
    fs.writeFileSync(siblingObs, JSON.stringify(fullObs), 'utf8');

    const watch = fullObs.lists.find(l => l.id === 'watch_observation');
    const subsetObs = {
      updatedAt: fullObs.updatedAt,
      lists: [{
        ...watch,
        categories: (watch.categories || []).slice(0, 1),
      }],
    };
    const tmpSubsetPath = path.join(tmp, 'tmp_incremental_subset.json');
    fs.writeFileSync(tmpSubsetPath, JSON.stringify(subsetObs), 'utf8');

    const evOut = path.join(outDir, 'scanner-events.json');
    const feedOut = path.join(outDir, 'upgrade-breakout-feed.json');
    execFileSync('python3', [
      IMPORT_OBS_SCRIPT,
      '--observation', tmpSubsetPath,
      '--db', dbPath,
      '--export', evOut,
      '--strict-same-round',
    ], { stdio: 'pipe' });

    const verifyOut = execFileSync(process.execPath, [
      EXPORTER_SCRIPT,
      '--verify',
      '--strict-same-round',
      '--scanner-events', evOut,
      '--observation', siblingObs,
      '--out', feedOut,
    ], { encoding: 'utf8' });
    assert.ok(verifyOut.includes('VERIFY_OK') && verifyOut.includes('aligned=true'), 'Incremental run must align feed with full sibling observation.json');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\nSummary: ${passed}/11 v2.4.3 sync, GPT feed pipeline & AG checks passed.`);
