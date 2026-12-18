#!/usr/bin/env node
/**
 * RS Scanner V2.2 — Frontend & Replay Core Acceptance Tests (Section 20 Criteria #2, #3, #4, #7, #12).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const V2 = require('../v2_core.js');
const PR = require('../pattern_replay_core.js');

const REPO_TITZ = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const indexData = JSON.parse(fs.readFileSync(path.join(REPO_TITZ, 'pattern-library-index.json'), 'utf8'));
const page1 = JSON.parse(fs.readFileSync(path.join(REPO_TITZ, 'pattern-library-cases-p1.json'), 'utf8'));

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`  PASS  ${name}`);
  passed++;
}

console.log('Running RS Scanner V2.2 Frontend & Replay Acceptance Tests...');

// Criterion #2: Dual-timeframe replay uses the EXACT same as_of_time cutoff
test('T2: Dual-timeframe sliceDualTimeframeAsOf enforces single as_of_time cutoff on both high_tf and low_tf', () => {
  const replayCase = page1.cases.find(c => c.has_replay_candles && c.snapshot_file);
  assert.ok(replayCase, 'Must have at least one replayable case on page 1');
  const detail = JSON.parse(fs.readFileSync(path.join(REPO_TITZ, replayCase.snapshot_file), 'utf8'));
  const snap = detail.snapshots[0];
  const asOfMs = Date.parse(snap.as_of_time);
  const sliced = PR.sliceDualTimeframeAsOf(detail.highCandles, detail.lowCandles, asOfMs, 'SMA', 90);
  assert.ok(sliced.high.candles.every(c => c.closeTime <= asOfMs), 'No future high_tf candle allowed');
  assert.ok(sliced.low.candles.every(c => c.closeTime <= asOfMs), 'No future low_tf candle allowed');
});

// Criterion #3: Zero future candles, zero future Y-axis leakage, and Blind Mode hides outcomes & Stage 4
test('T3: Replay has zero future price-scale leakage and Blind Mode completely hides outcome/MFE/Stage 4', () => {
  const sampleCase = page1.cases.find(c => c.is_sample_data && c.outcome_status === 'CONTINUED');
  assert.ok(sampleCase, 'Must have sample CONTINUED case');
  const detail = JSON.parse(fs.readFileSync(path.join(REPO_TITZ, sampleCase.snapshot_file), 'utf8'));

  // Inject a massive future spike candle AFTER Stage 2 cutoff to verify Y-axis is 100% immune!
  const s2 = detail.snapshots.find(s => s.stage === 'STAGE_2_BREAKOUT');
  const asOfMs = Date.parse(s2.as_of_time);
  const poisonedHigh = [
    ...detail.highCandles,
    { time: asOfMs + 1000, closeTime: asOfMs + 4 * 3600 * 1000, open: 99999, high: 999999, low: 1, close: 500000, volume: 1e9, quoteVolume: 1e12 },
  ];
  const cleanSlice = PR.sliceDualTimeframeAsOf(detail.highCandles, detail.lowCandles, asOfMs, 'SMA', 90);
  const poisonedSlice = PR.sliceDualTimeframeAsOf(poisonedHigh, detail.lowCandles, asOfMs, 'SMA', 90);
  assert.equal(cleanSlice.high.maxPriceAsOf, poisonedSlice.high.maxPriceAsOf, 'Future candle MUST NOT affect historical Y-axis maxPrice');
  assert.equal(cleanSlice.high.minPriceAsOf, poisonedSlice.high.minPriceAsOf, 'Future candle MUST NOT affect historical Y-axis minPrice');

  // Blind Mode verification
  const blind = PR.getBlindModeView(sampleCase, detail, true, false);
  assert.equal(blind.hidden, true);
  assert.equal(blind.outcomeStatus, 'BLIND_HIDDEN');
  assert.equal(blind.outcome, null);
  assert.ok(blind.visibleSnapshots.every(s => s.stage !== 'STAGE_4_OUTCOME'), 'Stage 4 must be hidden in Blind Mode');
  assert.equal(blind.visibleAnalyses.length, 0, 'Post-hoc analyst notes must be hidden in Blind Mode');

  const blindTimeline = PR.buildReplayTimeline(detail, true, false);
  const s4 = detail.snapshots.find(s => s.stage === 'STAGE_4_OUTCOME');
  if (s4) {
    assert.ok(blindTimeline.every(t => t < Date.parse(s4.as_of_time)), 'Blind timeline must NOT expose Stage 4 candles before reveal');
  }
  const revealed = PR.getBlindModeView(sampleCase, detail, true, true);
  assert.equal(revealed.hidden, false);
  assert.equal(revealed.outcomeStatus, 'CONTINUED');
});

// Criterion #4: Replay MA 30/45/60 matches existing rs_30m_4h_1d.html computeMA bit-for-bit!
test('T4: Pattern Library computeMA (SMA & EMA 30/45/60) matches existing chart wall calculation identically', () => {
  const formalHtml = fs.readFileSync(path.join(REPO_TITZ, 'rs_30m_4h_1d.html'), 'utf8');
  const m = formalHtml.match(/function computeMA\(values, period, type = 'SMA'\) \{[\s\S]*?\n    \}/);
  assert.ok(m, 'Must find computeMA in rs_30m_4h_1d.html');
  const formalComputeMA = new Function(`${m[0]}; return computeMA;`)();

  const series = Array.from({ length: 120 }, (_, i) => 100 + Math.sin(i * 0.25) * 8 + i * 0.3);
  for (const type of ['SMA', 'EMA']) {
    for (const p of [30, 45, 60]) {
      const a = formalComputeMA(series, p, type);
      const b = PR.computeMA(series, p, type);
      assert.deepEqual(a, b, `${type}${p} must match rs_30m_4h_1d.html bit-for-bit`);
    }
  }
});

// Criterion #7: Clearing the RS Scanner wall NEVER deletes patternBookmarks or linked humanFeedback (and syncs without resurrection)
test('T7: Clearing RS Scanner wall leaves patternBookmarks & humanFeedback intact; LWW sync prevents resurrection', () => {
  const phone = V2.createEmptyV2UserState('phone');
  const bm = V2.togglePatternBookmark(phone, {
    case_id: 'case_test_keep_1',
    instrument_id: 'BINANCE:SAPIENUSDT.P',
    market: 'CRYPTO',
    setup_id: 'stp_1',
    event_id: 'evt_1',
    original_grade: 'S',
    key_levels: { breakout_level: 0.03667 },
  }, 1000);
  assert.equal(bm.bookmarked, true);

  // User clears/dismisses the event on RS Scanner wall!
  V2.setLwwEntry(phone.eventStates, 'evt_1', { dismissedAt: '2026-12-18T01:00:00Z' }, false, 'phone', 1500);
  V2.setLwwEntry(phone.symbolActions, 'BINANCE:SAPIENUSDT.P', { dismissedUpToTime: '2026-12-18T01:00:00Z' }, false, 'phone', 1500);

  // Bookmark & linked human_feedback MUST still exist!
  assert.equal(V2.isPatternBookmarked(phone, 'case_test_keep_1'), true, 'Bookmark must survive clearing RS Scanner wall');
  const fb = V2.listHumanFeedback(phone).find(x => x.case_id === 'case_test_keep_1');
  assert.ok(fb && fb.is_bookmark === true, 'Linked humanFeedback entry must reuse human_feedback with case_id');

  // Cross-device sync: desktop un-bookmarks at T=2000; stale phone at T=1000 merges without resurrecting!
  const desktop = V2.mergeV2SyncStates(V2.createEmptyV2UserState('desktop'), phone);
  V2.togglePatternBookmark(desktop, { case_id: 'case_test_keep_1' }, 2000);
  assert.equal(V2.isPatternBookmarked(desktop, 'case_test_keep_1'), false);
  const mergedBack = V2.mergeV2SyncStates(phone, desktop);
  assert.equal(V2.isPatternBookmarked(mergedBack, 'case_test_keep_1'), false, 'Tombstone must prevent bookmark resurrection');
});

// Criterion #12 & Section 12/17: Public JSON contains zero private notes; neutral key-level comparison works
test('T12: Public pattern-library JSONs exclude private notes and neutral key-level comparison calculates delta', () => {
  assert.equal(indexData.schemaVersion, '2.2.0');
  assert.ok(indexData.counts.totalCases >= 150);
  assert.ok(indexData.counts.byOutcome.INVALIDATED > 0, 'Must preserve failure cases');
  assert.ok(indexData.counts.byOutcome.NOT_CONFIRMED > 0, 'Must preserve unconfirmed cases');
  assert.ok(indexData.counts.byOutcome.PENDING > 0, 'Must preserve pending cases');
  assert.ok(page1.cases.every(c => (c.analyses_summary || []).every(a => a.analyst !== 'USER_MANUAL')), 'Private user notes must never leak into public JSON');

  const cmp = PR.buildKeyLevelComparisonRows(
    [
      { analyst: 'MUSE_ORIGINAL', key_levels: { breakout_level: 100, retest_support: 98 } },
      { analyst: 'ASTRA', key_levels: { breakout_level: 101, retest_support: 97.5 } },
    ],
    { breakout_level: 100.5 }
  );
  assert.deepEqual(cmp.analysts, ['MUSE_ORIGINAL', 'ASTRA', 'USER_MANUAL']);
  const boRow = cmp.rows.find(r => r.key === 'breakout_level');
  assert.equal(boRow.spreadPct, 1);
});

console.log(`\nALL ${passed} V2.2 FRONTEND & REPLAY ACCEPTANCE TESTS PASSED.`);
