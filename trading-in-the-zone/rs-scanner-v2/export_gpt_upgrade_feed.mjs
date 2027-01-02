#!/usr/bin/env node
/**
 * RS Scanner — Read-Only GPT Upgrade/Breakout Feed Exporter
 *
 * Uses the EXACT same `v2_core.js` (`buildRadarCards` + `applyObservationOverlay`)
 * and `market_structure.js` (`computeMarketStructure`) as the live RS Scanner UI
 * to generate a compact, paginated, read-only public feed (`upgrade-breakout-feed.json`)
 * so GPT daily chart scanning can inspect the `結構升級／剛突破` zone without
 * downloading the 3.1 MB raw `scanner-events.json` or re-implementing frontend rules.
 *
 * Strict guarantees:
 * - Read-only public market events ONLY (zero private watchlists, zero Firebase state, zero secrets).
 * - Preserves exact `event_id`, `setup_id`, `canonical_key`, `STALE` and `VALIDITY` classification.
 * - Explicit UTC + Asia/Taipei timestamps, rate-limit guidance, and fail-closed missing-data rules.
 * - Never fabricates OHLC candles or substitutes Spot data as Perpetual Futures.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TITZ_DIR = path.resolve(__dirname, '..');
const V2 = require(path.join(__dirname, 'v2_core.js'));
const SMC = require(path.join(__dirname, 'market_structure.js'));

const STOCK_PROXY_BASE = 'https://rs-stock-proxy.wyverner2005.workers.dev';
const PUBLIC_BASE_URL = 'https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone';

function toTaipeiIso(isoOrMs) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs || '');
  if (!Number.isFinite(ms)) return null;
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Taipei',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ms));
  return parts.replace(' ', 'T') + '+08:00';
}

function toUtcIso(isoOrMs) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs || '');
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

function computeSMA(values, period) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = Number((sum / period).toFixed(6));
  }
  return out;
}

function normalizeInstrumentEndpoints(instrumentId, market) {
  const clean = String(instrumentId || '').trim().toUpperCase();
  const hasColon = clean.includes(':');
  const ex = hasColon ? clean.split(':')[0] : '';
  const sym = hasColon ? clean.split(':')[1] : clean;

  if (market === 'CRYPTO') {
    const isPerp = sym.endsWith('.P');
    const apiSym = isPerp ? sym.slice(0, -2) : sym;
    const baseUrl = isPerp
      ? 'https://fapi.binance.com/fapi/v1/klines'
      : 'https://api.binance.com/api/v3/klines';
    return {
      contract_type: isPerp ? 'USDT_PERPETUAL' : 'SPOT',
      api_symbol: apiSym,
      timeframes: {
        '4h': `${baseUrl}?symbol=${encodeURIComponent(apiSym)}&interval=4h&limit=400`,
        '30m': `${baseUrl}?symbol=${encodeURIComponent(apiSym)}&interval=30m&limit=400`,
      },
      archive_fallback: isPerp
        ? {
            '4h_daily_zip': `https://data.binance.vision/data/futures/um/daily/klines/${encodeURIComponent(apiSym)}/4h/${encodeURIComponent(apiSym)}-4h-YYYY-MM-DD.zip`,
            '30m_daily_zip': `https://data.binance.vision/data/futures/um/daily/klines/${encodeURIComponent(apiSym)}/30m/${encodeURIComponent(apiSym)}-30m-YYYY-MM-DD.zip`,
          }
        : {
            '4h': `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(apiSym)}&interval=4h&limit=400`,
            '30m': `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(apiSym)}&interval=30m&limit=400`,
          },
    };
  }

  let yahooSym = sym;
  if (market === 'TW') {
    const suffix = ex === 'TPEX' ? '.TWO' : '.TW';
    yahooSym = sym.endsWith('.TW') || sym.endsWith('.TWO') ? sym : `${sym}${suffix}`;
  } else {
    yahooSym = sym.replace(/\./g, '-');
  }
  return {
    contract_type: 'EQUITY',
    yahoo_symbol: yahooSym,
    timeframes: {
      '1d': `${STOCK_PROXY_BASE}/?symbol=${encodeURIComponent(yahooSym)}&interval=1d`,
      '1h': `${STOCK_PROXY_BASE}/?symbol=${encodeURIComponent(yahooSym)}&interval=1h`,
    },
  };
}

async function fetchStockOhlcSummary(yahooSym, market, tf) {
  const url = `${STOCK_PROXY_BASE}/?symbol=${encodeURIComponent(yahooSym)}&interval=${tf}`;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'RS-Scanner-GPT-Feed/1.0' } });
    if (!r.ok) return { status: 'FETCH_ERROR', http_status: r.status, source: 'rs-stock-proxy' };
    const d = await r.json();
    if (!d || !d.ok || !Array.isArray(d.candles) || d.candles.length === 0) {
      return { status: 'DATA_MISSING', source: 'rs-stock-proxy' };
    }
    const cs = d.candles;
    const closes = cs.map(c => Number(c.close));
    const ma30 = computeSMA(closes, 30);
    const ma45 = computeSMA(closes, 45);
    const ma60 = computeSMA(closes, 60);
    const lastIdx = cs.length - 1;
    const last = cs[lastIdx];
    const smc = SMC.computeMarketStructure(cs, {
      swingLength: 50, internalLength: 5, includeInternal: false, onlyClosedBars: true, tf, marketCode: market,
    });
    return {
      status: cs.length < 61 ? 'INSUFFICIENT_DATA' : 'OK',
      source: 'rs-stock-proxy',
      candle_count: cs.length,
      last_bar_time_utc: toUtcIso(last.time),
      last_bar_time_taipei: toTaipeiIso(last.time),
      last_bar: { o: last.open, h: last.high, l: last.low, c: last.close, v: last.volume },
      sma30: ma30[lastIdx],
      sma45: ma45[lastIdx],
      sma60: ma60[lastIdx],
      swing_structure: smc.latestSwingEvent ? {
        type: smc.latestSwingEvent.type,
        direction: smc.latestSwingEvent.direction,
        level: smc.latestSwingEvent.level,
        pivot_time_utc: toUtcIso(smc.latestSwingEvent.pivotTime),
        break_time_utc: toUtcIso(smc.latestSwingEvent.breakTime),
      } : null,
    };
  } catch (e) {
    return { status: 'FETCH_ERROR', error: String(e?.message || 'network_error'), source: 'rs-stock-proxy' };
  }
}

export async function generateUpgradeBreakoutFeed(options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const pageSize = Math.max(10, Math.min(100, Number(options.pageSize || 50)));
  const enrichStockCount = Math.max(0, Math.min(10, Number(options.enrichStockCount ?? 4)));
  const evPath = options.scannerEventsPath || path.join(TITZ_DIR, 'scanner-events.json');
  const obsPath = options.observationPath || path.join(TITZ_DIR, 'observation.json');

  const rawEv = JSON.parse(fs.readFileSync(evPath, 'utf8'));
  const rawObs = fs.existsSync(obsPath) ? JSON.parse(fs.readFileSync(obsPath, 'utf8')) : null;
  const obsLists = (rawObs && Array.isArray(rawObs.lists) ? rawObs.lists : []).map((l, idx) => ({
    id: l.id || `observation_${idx}_${l.name}`,
    name: l.name,
    createdAt: l.createdAt || rawObs.updatedAt || '',
    updatedAt: rawObs.updatedAt || '',
    isObservation: true,
    isSFocus: l.id === 's_focus',
    symbolMeta: l.symbolMeta || {},
    categories: l.categories || [],
  }));
  const rsWatchList = obsLists.find(l => l.id === 'watch_observation') || null;
  const mergedEvents = V2.applyObservationOverlay(rawEv, obsLists, rawObs && rawObs.updatedAt);

  // Public market-wide card view (empty user state — strictly zero private dismissals/lists)
  const allCards = V2.buildRadarCards(mergedEvents, V2.createEmptyV2UserState('public_feed'), {
    market: 'ALL',
    nowMs,
    rsWatchList,
  });

  const upgradeCards = allCards.filter(c => c.primary_scan_zone === 'upgrade_breakout');
  const activeCards = upgradeCards.filter(c => !c.stale && c.validity_status !== 'INVALIDATED');
  const staleCards = upgradeCards.filter(c => c.stale);

  const marketCounts = { CRYPTO: 0, TW: 0, US: 0 };
  activeCards.forEach(c => { marketCounts[c.market] = (marketCounts[c.market] || 0) + 1; });

  // Optional live OHLC spot-check ONLY on top few TW/US equities (bounded, never full-market scan)
  let stocksEnriched = 0;
  const items = [];
  for (const c of activeCards) {
    const ev = c.primaryEvent || {};
    const kline = normalizeInstrumentEndpoints(c.instrument_id, c.market);
    let ohlcSnapshot = null;
    if (c.market !== 'CRYPTO' && stocksEnriched < enrichStockCount && kline.yahoo_symbol) {
      stocksEnriched++;
      const [s1d, s1h] = await Promise.all([
        fetchStockOhlcSummary(kline.yahoo_symbol, c.market, '1d'),
        fetchStockOhlcSummary(kline.yahoo_symbol, c.market, '1h'),
      ]);
      ohlcSnapshot = { '1d': s1d, '1h': s1h };
    }
    const m = c.meta || {};
    items.push({
      canonical_key: c.canonical_key,
      instrument_id: c.instrument_id,
      display_symbol: c.display_symbol,
      market: c.market,
      high_tf: c.high_tf,
      low_tf: c.low_tf,
      primary_scan_zone: c.primary_scan_zone,
      current_grade: c.current_grade,
      previous_grade: c.previous_grade,
      event_id: ev.event_id || null,
      setup_id: ev.setup_id || null,
      event_type: ev.event_type || null,
      event_time_utc: toUtcIso(c.last_event_time),
      event_time_taipei: toTaipeiIso(c.last_event_time),
      last_scan_time_utc: toUtcIso(c.last_scan_time),
      last_scan_time_taipei: toTaipeiIso(c.last_scan_time),
      first_breakout_at_utc: toUtcIso(c.first_breakout_at),
      validity_status: c.validity_status,
      stale: false,
      seen_count: c.seen_count,
      reason: c.reason || '',
      matched_conditions: c.matched_conditions,
      data_quality: c.data_quality,
      metrics: {
        low_pattern: m.lowPattern ?? c.low_pattern ?? null,
        confirmation: Array.isArray(m.confirmation) ? m.confirmation : [],
        waiting: Array.isArray(m.waiting) ? m.waiting : [],
        prior_high: m.priorHigh ?? null,
        spread_pct: m.spreadPct ?? c.spread_pct ?? null,
        dist_ma60_pct: m.distMa60Pct ?? c.dist_ma60_pct ?? null,
        volume_ratio_20avg: m.volumeRatio20Avg ?? null,
        volume_ratio_prev: m.volumeRatioPrev ?? null,
        turnover_24h: m.turnover24h ?? null,
        rs_rank: m.rsRank ?? null,
        rs_score: m.rsScore ?? null,
      },
      kline_endpoints: kline,
      ohlc_snapshot: ohlcSnapshot,
    });
  }

  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const scanGenUtc = toUtcIso(mergedEvents && mergedEvents.generatedAt);
  const scanAgeHours = scanGenUtc ? Number(((nowMs - Date.parse(scanGenUtc)) / 3600000).toFixed(2)) : null;

  return {
    schema_version: '1.0.0',
    feed_name: 'rs_scanner_upgrade_breakout_readonly',
    read_only: true,
    contains_private_user_state: false,
    generated_at_utc: toUtcIso(nowMs),
    generated_at_taipei: toTaipeiIso(nowMs),
    source: {
      scanner_events_url: `${PUBLIC_BASE_URL}/scanner-events.json`,
      observation_url: `${PUBLIC_BASE_URL}/observation.json`,
      scanner_events_generated_at_utc: scanGenUtc,
      scanner_events_generated_at_taipei: toTaipeiIso(scanGenUtc),
      observation_updated_at_taipei: rawObs && rawObs.updatedAt ? rawObs.updatedAt : null,
      last_successful_scan_run_id: rawEv && rawEv.lastSuccessfulScan ? rawEv.lastSuccessfulScan.run_id : null,
      scan_age_hours: scanAgeHours,
      freshness_status: scanAgeHours !== null && scanAgeHours <= 24 ? 'FRESH' : 'STALE_WARNING',
    },
    counts: {
      total_upgrade_breakout_all: upgradeCards.length,
      active_non_stale: activeCards.length,
      stale_excluded: staleCards.length,
      active_by_market: marketCounts,
    },
    pagination: {
      page: 1,
      page_size: pageSize,
      total_pages: totalPages,
      note: 'All active (non-stale) upgrade_breakout items are ordered identically to the RS Scanner UI (rankScore desc, event_time desc). Process in slices of page_size to respect API rate limits.',
    },
    kline_fetch_policy: {
      crypto_timeframes: ['4h', '30m'],
      crypto_contract_rule: 'USDT_PERPETUAL (.P) MUST query Binance USD-M Futures (fapi.binance.com or data.binance.vision/data/futures/um); NEVER substitute Spot candles as Perpetual.',
      stock_timeframes: ['1d', '1h'],
      stock_proxy_endpoint: `${STOCK_PROXY_BASE}/?symbol={yahoo_symbol}&interval={1d|1h}`,
      ma_spec: 'SMA or EMA 30 / 45 / 60 (default SMA 30/45/60); fetch >= 400 bars for Crypto and default 1y/3mo for Stocks so LuxAlgo Swing Length=50 has sufficient warmup.',
      rate_limit_guidance: 'Limit concurrent kline requests to <= 3 per market; honor HTTP 429 Retry-After.',
      fail_closed_rule: 'If an endpoint returns HTTP error, empty candles, or < 61 bars, mark DATA_MISSING or INSUFFICIENT_DATA. Never fabricate candles, use blank/synthetic charts, or reuse stale snapshots as live market action.',
    },
    items,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outPath = outIdx >= 0 && args[outIdx + 1]
    ? path.resolve(args[outIdx + 1])
    : path.join(TITZ_DIR, 'upgrade-breakout-feed.json');
  const enrichIdx = args.indexOf('--enrich-stocks');
  const enrichStockCount = enrichIdx >= 0 ? Number(args[enrichIdx + 1]) : 4;

  generateUpgradeBreakoutFeed({ enrichStockCount }).then(feed => {
    fs.writeFileSync(outPath, JSON.stringify(feed) + '\n', 'utf8');
    const bytes = fs.statSync(outPath).size;
    console.log(`Exported ${outPath} (${(bytes / 1024).toFixed(1)} KB): active=${feed.counts.active_non_stale}, staleExcluded=${feed.counts.stale_excluded}, byMarket=${JSON.stringify(feed.counts.active_by_market)}`);
  }).catch(err => {
    console.error('Export failed:', err);
    process.exit(1);
  });
}
