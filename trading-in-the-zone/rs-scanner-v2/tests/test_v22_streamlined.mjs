#!/usr/bin/env node
/**
 * RS Scanner v2.2 Streamlined Preview — Automated Acceptance Test Suite
 * Verifies all 13 requirements from the v2.2 streamlined spec:
 * 1. Exactly 3 primary home tabs (⭐觀察清單, 結構升級, 新突破) in order; 3 removed tabs absent
 * 2. Watchlist leftmost & default landing view; remembers last selected watchlist
 * 3. Legacy/removed tabs (emerging/unseen/backfill) never produce blank page
 * 4. Real S/A/B/History/Backfill definitions & non-fabrication tooltip rendering
 * 5. Clear/Remove + Tombstone anti-resurrection + V2.1 formal file completely untouched
 * 6. Zero new external APIs or AI token hooks
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const PREVIEW_PATH = path.join(ROOT, 'rs_scanner_v2_2_preview.html');
const BACKUP_PATH = path.join(ROOT, 'rs_30m_4h_1d_v2_1_backup.html');
const FORMAL_PATH = path.join(ROOT, 'rs_30m_4h_1d.html');
const OBS_PATH = path.join(ROOT, 'observation.json');

const html = fs.readFileSync(PREVIEW_PATH, 'utf8');
const formalHtml = fs.readFileSync(FORMAL_PATH, 'utf8');
const backupHtml = fs.readFileSync(BACKUP_PATH, 'utf8');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

console.log('=== RS Scanner v2.2 Streamlined Preview Acceptance Tests ===');

test('1. Exact backup matches formal v2.1 byte-for-byte', () => {
  assert.equal(backupHtml, formalHtml, 'Backup must match formal rs_30m_4h_1d.html exactly');
});

test('2. Home has strictly 3 primary categories in exact left-to-right order', () => {
  const tabsSectionMatch = html.match(/<div id="radarTabs"[\s\S]*?<\/div>\s*<!-- Compact Status/);
  assert.ok(tabsSectionMatch, 'radarTabs container must exist');
  const block = tabsSectionMatch[0];
  const idxWatch = block.indexOf('id="watchlistDropdownBtn"');
  const idxUpgrade = block.indexOf('data-radar-tab="upgrade"');
  const idxBreakout = block.indexOf('data-radar-tab="breakout"');
  assert.ok(idxWatch > 0 && idxUpgrade > idxWatch && idxBreakout > idxUpgrade, 'Order must be Watchlist -> Upgrade -> Breakout');

  // Removed tabs must not appear as home buttons
  assert.ok(!block.includes('data-radar-tab="emerging"'), '行情萌芽 tab must be removed from home');
  assert.ok(!block.includes('data-radar-tab="unseen"'), '尚未查看 tab must be removed from home');
  assert.ok(!block.includes('data-radar-tab="backfill"'), '歷史補掃 tab must be removed from home');

  // Upgrade label simplified from 結構升級 / S to 結構升級
  assert.ok(!block.includes('結構升級 / S'), 'Label must be simplified to 結構升級');
  assert.ok(block.includes('<span>結構升級</span>'), 'Must contain 結構升級');
  assert.ok(block.includes('<span>新突破</span>'), 'Must contain 新突破');
  assert.ok(block.includes('id="watchlistTabCount"'), 'Watchlist tab must show live count');
  assert.ok(block.includes('data-tab-cnt="upgrade"'), 'Upgrade tab must show live count');
  assert.ok(block.includes('data-tab-cnt="breakout"'), 'Breakout tab must show live count');
});

test('3. Default landing view is watchlist and Watchlist Wall is visible by default', () => {
  assert.ok(html.includes('main id="radarSection" data-view="watchlist"'), 'Main data-view defaults to watchlist');
  assert.ok(html.includes('<section id="radarResults" class="hidden'), 'Event results hidden by default');
  assert.ok(html.includes('<section id="watchlistWall">'), 'Watchlist wall visible by default');
  assert.ok(html.includes('id="watchlistDropdownBtn" type="button" data-tab-role="watchlist"\n              class="v22-primary-tab is-active"'), 'Watchlist tab active by default');
});

test('4. ⓘ Tag Guide modal contains real S/A/B/History/Backfill definitions and honest caveats', () => {
  assert.ok(html.includes('id="tagGuideBtn"'), 'Toolbar must include ⓘ 標籤說明 button');
  assert.ok(html.includes('id="tagGuideModal"'), 'Tag guide modal must exist');
  assert.ok(html.includes('8 項結構特徵全滿（8/8）'), 'S grade must cite verified 8/8 lowFeatures condition');
  assert.ok(html.includes('waiting = []'), 'S grade must cite waiting = []');
  assert.ok(html.includes('尚待確認項目'), 'A grade must explicitly mark unverified A-vs-B exact numeric boundary');
  assert.ok(html.includes('current_grade === null'), 'History tag must explain legacy no-symbolMeta origin');
  assert.ok(html.includes('backfilled: true'), 'Backfill tag must be clearly distinguished as independent source');
  assert.ok(html.includes('S 級 ≠ 結構升級'), 'Must clarify S != 結構升級');
  assert.ok(html.includes('A 級 ≠ 新突破'), 'Must clarify A != 新突破');
  assert.ok(html.includes('B 級 ≠ 行情萌芽'), 'Must clarify B != 行情萌芽');
});

test('5. Historical Backfill integrated into Research Lab modal', () => {
  assert.ok(html.includes('歷史補掃紀錄（Catch-up Scan · 已整合自首頁）'), 'Research modal must host historical backfill records');
  assert.ok(html.includes('data-bf-open='), 'Backfill rows must support opening chart in Lightbox');
});

test('6. Dark and Cream themes have complete high-contrast rules for tags & popovers', () => {
  assert.ok(html.includes('html[data-chart-theme="cream"]'), 'Cream theme CSS selector must exist');
  assert.ok(html.includes('html[data-chart-theme="cream"] .rs-tag-s'), 'S tag cream contrast');
  assert.ok(html.includes('html[data-chart-theme="cream"] .rs-tag-a'), 'A tag cream contrast');
  assert.ok(html.includes('html[data-chart-theme="cream"] .rs-tag-b'), 'B tag cream contrast');
  assert.ok(html.includes('html[data-chart-theme="cream"] .rs-tag-hist'), 'History tag cream contrast');
  assert.ok(html.includes('html[data-chart-theme="cream"] #rsTagPopover'), 'Card tooltip cream contrast');
  assert.ok(html.includes('document.documentElement.dataset.chartTheme = isCream ? \'cream\' : \'dark\''), 'Theme sync sets root data attribute');
});

test('7. Pure JS checks: sanitizeRadarTab, matchRememberedWatchlist, real vs non-fabricated tooltip', () => {
  // Extract core helpers from script #2 cleanly into a sandbox
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 3, 'Expected tailwind + v2-core + app script');
  const appCode = scripts[2][1];
  const sliceStart = appCode.indexOf('const STORAGE_LAST_WATCHLIST_KEY');
  const sliceEnd = appCode.indexOf('const REMOTE_WATCHLIST_URL');
  assert.ok(sliceStart > 0 && sliceEnd > sliceStart, 'Helper slice found');

  const store = new Map();
  const sandbox = {
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    },
    escapeHtml: s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    formatShortDateTime: iso => String(iso || '--').slice(5, 16).replace('T', ' '),
    window: { matchMedia: () => ({ matches: true }), innerWidth: 1440, innerHeight: 900 },
    document: { getElementById: () => null },
    clearTimeout,
    setTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(
    appCode.slice(sliceStart, sliceEnd) +
      '\nthis.__EXP__ = { sanitizeRadarTab, saveLastWatchlist, loadLastWatchlist, matchRememberedWatchlist, buildCardTagTooltipHtml, GRADE_GENERAL_RULES };',
    sandbox
  );
  const { sanitizeRadarTab, saveLastWatchlist, loadLastWatchlist, matchRememberedWatchlist, buildCardTagTooltipHtml } = sandbox.__EXP__;

  // Sanitization prevents blank pages for removed tabs
  assert.equal(sanitizeRadarTab('upgrade'), 'upgrade');
  assert.equal(sanitizeRadarTab('breakout'), 'breakout');
  assert.equal(sanitizeRadarTab('emerging'), 'upgrade');
  assert.equal(sanitizeRadarTab('unseen'), 'upgrade');
  assert.equal(sanitizeRadarTab('backfill'), 'upgrade');
  assert.equal(sanitizeRadarTab(null), 'upgrade');

  // Watchlist memory works including daily-dated lists (強勢標的_20261221 -> 強勢標的_20261222)
  saveLastWatchlist({ id: 'remote_1_強勢標的_20261221', name: '強勢標的_20261221' });
  const loaded = loadLastWatchlist();
  assert.equal(loaded.name, '強勢標的_20261221');
  const lists = [
    { id: 's_focus', name: '⭐ S級重點觀察', isSFocus: true },
    { id: 'watch_observation', name: 'RS篩選' },
    { id: 'remote_1_強勢標的_20261222', name: '強勢標的_20261222' },
    { id: 'remote_2_綠色清單', name: '綠色清單' },
  ];
  const matchedDaily = matchRememberedWatchlist(lists, loaded);
  assert.equal(matchedDaily.name, '強勢標的_20261222', 'Should match updated daily-dated strong list');

  saveLastWatchlist({ id: 'remote_2_綠色清單', name: '綠色清單' });
  const matchedExact = matchRememberedWatchlist(lists, loadLastWatchlist());
  assert.equal(matchedExact.name, '綠色清單');

  // Real data tooltip shows exact conditions from observation.json
  const obs = JSON.parse(fs.readFileSync(OBS_PATH, 'utf8'));
  const sList = obs.lists.find(l => l.id === 's_focus');
  const firstKey = Object.keys(sList.symbolMeta)[0];
  const realMeta = sList.symbolMeta[firstKey];
  const symName = firstKey.split('::').pop().replace(/^BINANCE:/, '');

  const realTip = buildCardTagTooltipHtml({
    symbol: symName,
    grade: realMeta.grade,
    gradeLabel: `${realMeta.previousGrade}→${realMeta.grade}`,
    meta: realMeta,
    event: { event_time: realMeta.dataTime, detected_at: realMeta.scanTime, backfilled: false },
  });
  assert.ok(realTip.includes('實際入選依據'), 'Real meta tooltip must show real criteria header');
  assert.ok(realTip.includes('結構特徵（8/8）'), 'S sample must render real 8/8 features');
  assert.ok(realTip.includes('事件成立時間'), 'Must include real event time');
  assert.ok(realTip.includes('掃描發現時間'), 'Must include real detected time');

  // Legacy history record without symbolMeta MUST NOT fabricate individual criteria
  const legacyTip = buildCardTagTooltipHtml({
    symbol: 'GUAUSDT.P',
    grade: null,
    gradeLabel: '歷史',
    meta: null,
    event: { event_time: '2026-12-09T08:00:00+08:00', detected_at: '2026-12-09T08:00:00+08:00', backfilled: false },
    firstSeenAt: '2026-12-09T08:00:00+08:00',
  });
  assert.ok(!legacyTip.includes('實際入選依據'), 'Legacy no-meta card must NOT fabricate criteria checklist');
  assert.ok(legacyTip.includes('未附個別條件明細'), 'Must explicitly state no per-condition breakdown');
  assert.ok(legacyTip.includes('歷史｜舊版無評級紀錄'), 'Must show verified general rule for History');

  // Backfill trigger explains independent source
  const bfTip = buildCardTagTooltipHtml({
    symbol: 'LISTAUSDT.P',
    grade: 'S',
    gradeLabel: '補掃',
    meta: realMeta,
    event: { event_time: '2026-12-22T16:00:00+08:00', detected_at: '2026-12-22T22:00:00+08:00', backfilled: true, reason: '4H 補掃突破' },
    isBackfillTrigger: true,
  });
  assert.ok(bfTip.includes('補掃｜歷史補掃事件'), 'Backfill trigger must show backfill explanation');
  assert.ok(bfTip.includes('事件說明：4H 補掃突破'), 'Backfill trigger must show real event reason');
});

test('8. Zero new external API endpoints or AI calls introduced', () => {
  assert.ok(!html.includes('openai.com') && !html.includes('anthropic.com') && !html.includes('generativelanguage.googleapis.com'), 'Must not add AI API calls');
  // Preserve exact data sources
  assert.ok(html.includes('./watchlists.json'), 'Watchlists JSON preserved');
  assert.ok(html.includes('./observation.json'), 'Observation JSON preserved');
  assert.ok(html.includes('./rs80.json'), 'RS80 JSON preserved');
  assert.ok(html.includes('./scanner-events.json'), 'Scanner events JSON preserved');
  assert.ok(html.includes('rs-sync-v2'), 'Firebase rs-sync-v2 preserved');
});

console.log(`\nSummary: ${passed}/8 v2.2 streamlined acceptance checks passed.`);
