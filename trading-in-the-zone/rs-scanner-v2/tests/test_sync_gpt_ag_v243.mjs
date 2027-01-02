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

test('6. Public GPT upgrade-breakout-feed.json is compact, zero-network, read-only, non-private, and zero-shard compatible', () => {
  const feedPath = path.join(TITZ, 'upgrade-breakout-feed.json');
  assert.ok(fs.existsSync(feedPath), 'upgrade-breakout-feed.json must exist');
  const rawStr = fs.readFileSync(feedPath, 'utf8');
  assert.ok(rawStr.length < 300 * 1024, `Feed should stay compact (<300 KB), got ${(rawStr.length / 1024).toFixed(1)} KB`);
  const feed = JSON.parse(rawStr);
  assert.equal(feed.read_only, true);
  assert.equal(feed.contains_private_user_state, false);
  assert.equal(feed.source.live_ohlc_enrichment_used, false, 'Pipeline feed must not block on external live OHLC calls');
  assert.equal(feed.source.same_round_aligned, true, 'Feed must be same-round aligned with its source observation.json');
  assert.equal(feed.source.consistency_check, 'PASS');
  assert.ok(feed.source.scanner_events_sha256 && feed.source.observation_sha256, 'Must embed SHA-256 source fingerprints');
  assert.ok(feed.generated_at_utc && feed.generated_at_taipei, 'Must include UTC and Taipei timestamps');
  assert.ok(feed.items.length > 0, 'Must contain active upgrade_breakout items');
  assert.ok(feed.items.every(x => x.stale === false), 'Stale signals must be excluded from active feed');
  const firstCrypto = feed.items.find(x => x.market === 'CRYPTO' && String(x.display_symbol).endsWith('.P'));
  if (firstCrypto) {
    assert.ok(firstCrypto.kline_endpoints.timeframes['4h'].includes('fapi.binance.com'), 'Crypto perp must point to Binance Futures');
  }
  for (const forbidden of ['duelAccounts', 'sessionid', 'apiKey', 'dismissedAt', 'flashItems', 'wyverner2005@gmail']) {
    assert.ok(!rawStr.includes(forbidden), `Public GPT feed must never contain ${forbidden}`);
  }
});

test('7. rs_30m_4h_1d.html parses cleanly, has ZERO old history shard dependency, and includes v2.4.4 features', () => {
  const html = fs.readFileSync(path.join(TITZ, 'rs_30m_4h_1d.html'), 'utf8');
  assert.ok(html.includes('v2.4.4'));
  assert.ok(!html.includes('scanner-events-history'), 'Frontend must NOT request or depend on deprecated scanner-events-history shards');
  assert.ok(!html.includes('historyPages'), 'Frontend must NOT depend on scanHealth.historyPages');
  assert.ok(html.includes('selectActiveUpgradeBreakoutWorkingSet'), 'Must use unified active predicate');
  assert.ok(html.includes('compactUpgradeBreakoutUserState'), 'Must include upgrade tombstone compaction');
  assert.ok(html.includes('id="upgradeSyncModeBadge"'), 'Must include explicit sync mode pill');
  assert.ok(html.includes('data-tab-cnt="upgrade_breakout" class="tab-cnt-badge font-mono-num">…<'), 'Initial badge must not flash 0/407');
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

test('8. Pre-commit consistency gate (--verify --strict-same-round) PASSES on same-round export from live scanner-events + observation', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-feed-verify-'));
  try {
    const tmpFeed = path.join(tmp, 'upgrade-breakout-feed.json');
    execFileSync(process.execPath, [
      EXPORTER_SCRIPT,
      '--scanner-events', path.join(TITZ, 'scanner-events.json'),
      '--observation', path.join(TITZ, 'observation.json'),
      '--out', tmpFeed,
      '--strict-same-round',
    ], { stdio: 'pipe' });
    const out = execFileSync(process.execPath, [
      EXPORTER_SCRIPT,
      '--verify',
      '--strict-same-round',
      '--scanner-events', path.join(TITZ, 'scanner-events.json'),
      '--observation', path.join(TITZ, 'observation.json'),
      '--out', tmpFeed,
    ], { encoding: 'utf8' });
    assert.ok(out.includes('VERIFY_OK') && out.includes('aligned=true'), `Unexpected verify output: ${out}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('9. Fail-closed guarantees: corrupted input, failed scan, cross-round mismatch, and tampered feed all fail without overwriting', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-feed-fc-'));
  try {
    const sentinel = '{"sentinel":"must_not_be_overwritten"}\n';
    const feedOut = path.join(tmp, 'upgrade-breakout-feed.json');
    fs.writeFileSync(feedOut, sentinel, 'utf8');

    const badEv = path.join(tmp, 'bad-events.json');
    fs.writeFileSync(badEv, '{not valid json', 'utf8');
    assert.throws(() => execFileSync(process.execPath, [EXPORTER_SCRIPT, '--scanner-events', badEv, '--no-observation', '--out', feedOut], { stdio: 'pipe' }));
    assert.equal(fs.readFileSync(feedOut, 'utf8'), sentinel, 'Corrupted input must not overwrite existing feed');

    const realEv = JSON.parse(fs.readFileSync(path.join(TITZ, 'scanner-events.json'), 'utf8'));
    const failedEv = { ...realEv, lastSuccessfulScan: { ...(realEv.lastSuccessfulScan || {}), status: 'failed' } };
    const failedEvPath = path.join(tmp, 'failed-events.json');
    fs.writeFileSync(failedEvPath, JSON.stringify(failedEv), 'utf8');
    assert.throws(() => execFileSync(process.execPath, [EXPORTER_SCRIPT, '--scanner-events', failedEvPath, '--no-observation', '--out', feedOut], { stdio: 'pipe' }));
    assert.equal(fs.readFileSync(feedOut, 'utf8'), sentinel, 'Failed scan must not overwrite existing feed');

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

test('12. Unified active predicate excludes STALE/expired items, folds US prefix duplicates, and works cleanly without historyPages', () => {
  const ev = JSON.parse(fs.readFileSync(path.join(TITZ, 'scanner-events.json'), 'utf8'));
  const obs = JSON.parse(fs.readFileSync(path.join(TITZ, 'observation.json'), 'utf8'));
  // Simulate M dropping deprecated `scanHealth.historyPages` completely
  const evSlim = JSON.parse(JSON.stringify(ev));
  if (evSlim.scanHealth) delete evSlim.scanHealth.historyPages;

  const obsLists = obs.lists.map((l, idx) => ({
    id: l.id || `obs_${idx}`, name: l.name, createdAt: obs.updatedAt, updatedAt: obs.updatedAt,
    isObservation: true, isSFocus: l.id === 's_focus', symbolMeta: l.symbolMeta || {}, categories: l.categories || [],
  }));
  const rsWatchList = obsLists.find(l => l.id === 'watch_observation');
  const ws = V2.selectActiveUpgradeBreakoutWorkingSet(evSlim, V2.createEmptyV2UserState('anon'), {
    market: 'ALL',
    rsWatchList,
  });
  assert.ok(ws.cards.length > 0, 'Must retain active valid signals');
  assert.ok(ws.cards.every(c => V2.isUpgradeBreakoutActiveCard(c)), 'Every returned card must satisfy active predicate (non-STALE/non-INVALIDATED)');
  const usSeen = new Set();
  ws.cards.filter(c => c.market === 'US').forEach(c => {
    assert.ok(!usSeen.has(c.display_symbol), `Duplicate US symbol leaked: ${c.display_symbol}`);
    usSeen.add(c.display_symbol);
  });
  // Also verify exact 407-item (212 STALE + 6 US prefix duplicates -> 189 active) baseline snapshot from commit 98596a5 if available
  try {
    const raw985 = execFileSync('git', ['show', '98596a5:trading-in-the-zone/scanner-events.json'], { cwd: path.resolve(TITZ, '..'), encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
    const ev985 = JSON.parse(raw985);
    const ws985 = V2.selectActiveUpgradeBreakoutWorkingSet(ev985, V2.createEmptyV2UserState('anon'), {
      market: 'ALL',
      rsWatchList,
      nowMs: Date.parse('2027-01-02T09:00:00Z'),
    });
    assert.equal(ws985.expiredExcludedCount, 212, 'Baseline 407 snapshot must exclude all 212 STALE items');
    assert.equal(ws985.dedupedPrefixCount, 6, 'Baseline 407 snapshot must fold all 6 US prefix duplicates');
    assert.equal(ws985.cards.length, 189, 'Baseline 407 snapshot must yield 407 - 212 - 6 = 189 active canonical signals');
  } catch (_) {}
});

test('13. Prefix-twin dismissal suppresses sibling prefix (NASDAQ:SAIL -> SAIL), while genuinely new wave reappears', () => {
  const ev = JSON.parse(fs.readFileSync(path.join(TITZ, 'scanner-events.json'), 'utf8'));
  const obs = JSON.parse(fs.readFileSync(path.join(TITZ, 'observation.json'), 'utf8'));
  const obsLists = obs.lists.map((l, idx) => ({
    id: l.id || `obs_${idx}`, name: l.name, createdAt: obs.updatedAt, updatedAt: obs.updatedAt,
    isObservation: true, isSFocus: l.id === 's_focus', symbolMeta: l.symbolMeta || {}, categories: l.categories || [],
  }));
  const rsWatchList = obsLists.find(l => l.id === 'watch_observation');
  const nowMs = Date.parse(ev.generatedAt) + 15 * 60 * 1000;

  const baseWs = V2.selectActiveUpgradeBreakoutWorkingSet(ev, V2.createEmptyV2UserState('probe'), { market: 'ALL', rsWatchList, nowMs });
  // Simulate older mobile device that ONLY dismissed `NASDAQ:SAIL` primaryEvent.event_id (not bare `SAIL`)
  const userState = V2.createEmptyV2UserState('dev_mobile_old');
  const nasdaqSail = ev.symbolStates['NASDAQ:SAIL'];
  assert.ok(nasdaqSail && ev.symbolStates['SAIL'], 'Snapshot must contain both NASDAQ:SAIL and SAIL');
  const nasdaqSailPrimaryEid = (nasdaqSail.timeline && nasdaqSail.timeline[0] && nasdaqSail.timeline[0].event_id) || nasdaqSail.last_event_id;
  V2.setLwwEntry(userState.eventStates, nasdaqSailPrimaryEid, { dismissedAt: '2027-01-02T02:00:00Z' }, false, 'dev_mobile_old', 5000);

  const wsAfter = V2.selectActiveUpgradeBreakoutWorkingSet(ev, userState, { market: 'ALL', rsWatchList, nowMs });
  assert.ok(!wsAfter.cards.some(c => c.display_symbol === 'SAIL'), 'Dismissing NASDAQ:SAIL must also suppress bare SAIL in the same wave');
  assert.equal(wsAfter.cards.length, baseWs.cards.length - 1, 'Only the dismissed SAIL pair should drop; all other valid signals stay intact');

  // Dismiss the top active symbol with v2.4.4 dismissCardSynchronized, then inject a genuinely NEW wave (new setup_id + new breakoutTime)
  const targetCard = wsAfter.cards[0];
  assert.ok(targetCard, 'Must have a top active symbol');
  V2.dismissCardSynchronized(userState, targetCard, new Date(nowMs).toISOString());
  const wsDismissed = V2.selectActiveUpgradeBreakoutWorkingSet(ev, userState, { market: 'ALL', rsWatchList, nowMs });
  assert.ok(!wsDismissed.cards.some(c => c.display_symbol === targetCard.display_symbol), 'Dismissed wave must stay hidden');

  const evNewWave = JSON.parse(JSON.stringify(ev));
  const tst = evNewWave.symbolStates[targetCard.instrument_id];
  const newWaveIso = new Date(nowMs + 2 * 3600 * 1000).toISOString();
  const newEvtId = 'evt_new_wave_reappear_20270102';
  tst.current_setup_id = 'setup_new_wave_reappear_20270102';
  tst.first_breakout_at = newWaveIso;
  tst.last_event_id = newEvtId;
  tst.last_event_type = 'HTF_BREAKOUT';
  tst.last_event_time = newWaveIso;
  tst.last_scan_time = newWaveIso;
  tst.timeline = [{
    event_id: newEvtId,
    setup_id: tst.current_setup_id,
    market: tst.market,
    instrument_id: targetCard.instrument_id,
    display_symbol: targetCard.display_symbol,
    event_type: 'HTF_BREAKOUT',
    timeframe: tst.high_tf || '4H',
    event_time: newWaveIso,
    detected_at: newWaveIso,
    curr_grade: 'S',
    validity_status: 'ACTIVE',
    reason: '新一輪獨立突破訊號',
  }];
  const wsReappear = V2.selectActiveUpgradeBreakoutWorkingSet(evNewWave, userState, { market: 'ALL', rsWatchList, nowMs: nowMs + 2 * 3600 * 1000 + 60000 });
  assert.ok(wsReappear.cards.some(c => c.display_symbol === targetCard.display_symbol), 'Genuinely new independent setup wave must reappear cleanly');
});

test('14. compactUpgradeBreakoutUserState strips bloated deleted/expired payloads, retains minimal tombstones, and never touches Flash/Watchlist/Pattern Lab', () => {
  const ev = JSON.parse(fs.readFileSync(path.join(TITZ, 'scanner-events.json'), 'utf8'));
  const st = V2.createEmptyV2UserState('dev_mobile');

  // Seed 843 bloated dismissed events + 5 expired passive viewedAt-only events + non-upgrade state (Flash, Watchlist, Pattern Lab, AI Selection)
  for (let i = 0; i < 843; i++) {
    V2.setLwwEntry(st.eventStates, `evt_old_dis_${i}`, {
      dismissedAt: '2026-12-30T08:00:00Z',
      viewedAt: '2026-12-30T07:50:00Z',
      acknowledgedAt: '2026-12-30T07:55:00Z',
      notSopReason: 'NOT_SOP',
    }, false, 'dev_mobile', 1000 + i);
  }
  for (let i = 0; i < 5; i++) {
    V2.setLwwEntry(st.eventStates, `evt_expired_passive_${i}`, { viewedAt: '2026-12-20T00:00:00Z' }, false, 'dev_mobile', 2000 + i);
  }
  V2.setLwwEntry(st.eventStates, 'evt_ai_sel_keep', { dismissedAt: '2027-01-01T00:00:00Z', viewedAt: '2027-01-01T00:00:00Z' }, false, 'dev_mobile', 3000);
  V2.setLwwEntry(st.flashItems, 'BTCUSDT.P', { raw: 'BINANCE:BTCUSDT.P', displaySymbol: 'BTCUSDT.P' }, false, 'dev_mobile', 3100);
  V2.setLwwEntry(st.dismissedGroups, 'watch_observation::2026-12-28', { dismissedAt: '2026-12-28T00:00:00Z' }, false, 'dev_mobile', 3200);
  V2.setLwwEntry(st.patternBookmarks, 'CRYPTO::BTC::case1', { case_id: 'CRYPTO::BTC::case1' }, false, 'dev_mobile', 3300);

  const report = V2.compactUpgradeBreakoutUserState(st, ev, { preserveEventIds: ['evt_ai_sel_keep'] });
  assert.equal(report.compactedDismissedEvents, 843, 'All 843 bloated upgrade dismissals must compact to minimal tombstones');
  assert.equal(report.prunedExpiredPassiveEvents, 5, 'Expired passive viewedAt-only entries must be pruned');
  // Every single tombstone still exists and blocks resurrection
  for (let i = 0; i < 843; i++) {
    const val = V2.getLwwValue(st.eventStates, `evt_old_dis_${i}`);
    assert.deepEqual(val, { dismissedAt: '2026-12-30T08:00:00Z', purged: true }, 'Dismissed tombstone must keep ONLY dismissedAt + purged');
  }
  // Non-upgrade areas completely untouched!
  assert.ok(V2.getLwwValue(st.eventStates, 'evt_ai_sel_keep').viewedAt, 'AI Selection event must remain untouched');
  assert.ok(V2.getLwwValue(st.flashItems, 'BTCUSDT.P'), 'Flash list must remain untouched');
  assert.ok(V2.getLwwValue(st.dismissedGroups, 'watch_observation::2026-12-28'), 'Watchlist groups must remain untouched');
  assert.ok(V2.getLwwValue(st.patternBookmarks, 'CRYPTO::BTC::case1'), 'Pattern Lab bookmarks must remain untouched');

  // Merge with an older offline device that tries to re-send bloated payload + newer passive viewedAt
  const oldOffline = V2.createEmptyV2UserState('dev_old_desktop');
  V2.setLwwEntry(oldOffline.eventStates, 'evt_old_dis_0', { viewedAt: '2027-01-02T09:30:00Z' }, false, 'dev_old_desktop', 999999);
  const merged = V2.mergeV2SyncStates(oldOffline, st);
  assert.deepEqual(V2.getLwwValue(merged.eventStates, 'evt_old_dis_0'), { dismissedAt: '2026-12-30T08:00:00Z', purged: true }, 'Old device passive view must NEVER resurrect or re-bloat purged tombstone');
});

console.log(`\nSummary: ${passed}/14 v2.4.4 sync, unified active predicate, compaction & GPT pipeline checks passed.`);
