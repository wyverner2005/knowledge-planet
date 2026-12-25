/**
 * RS Scanner — Standalone Market Structure Module (CHoCH / BOS)
 *
 * Implements LuxAlgo Smart Money Concepts–aligned Swing & Internal market
 * structure detection (MPL-2.0 reference logic) using pure local OHLC candles.
 *
 * Design guarantees:
 * 1. Closed-candle close-price break only (no wick fakeout, no intrabar repaint).
 * 2. Strict anti-lookahead: distinguishes pivotTime, confirmedTime, and breakTime;
 *    supports historical replay via `asOfTime` (slices closed bars <= asOfTime).
 * 3. Safe insufficient-data handling: never fabricates signals when bars <= length.
 * 4. O(N) sliding-window monotonic deque + WeakMap memoization for chart walls.
 * 5. Reusable UMD module (Browser global `RSMarketStructure` + Node `module.exports`)
 *    ready for future scanner integration without modifying existing grading logic.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.RSMarketStructure = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const ALGORITHM_VERSION = 'luxalgo-smc-v1.0';
  const BULLISH = 1;
  const BEARISH = -1;
  const NEUTRAL = 0;
  const BEARISH_LEG = 0;
  const BULLISH_LEG = 1;

  const DEFAULT_SWING_LENGTH = 50;
  const DEFAULT_INTERNAL_LENGTH = 5;

  const TF_MS_MAP = {
    '1m': 60 * 1000,
    '3m': 3 * 60 * 1000,
    '5m': 5 * 60 * 1000,
    '15m': 15 * 60 * 1000,
    '30m': 30 * 60 * 1000,
    '1h': 60 * 60 * 1000,
    '2h': 2 * 60 * 60 * 1000,
    '4h': 4 * 60 * 60 * 1000,
    '6h': 6 * 60 * 60 * 1000,
    '12h': 12 * 60 * 60 * 1000,
    '1d': 24 * 60 * 60 * 1000,
    '1w': 7 * 24 * 60 * 60 * 1000,
  };

  function clampInt(val, min, max, fallback) {
    const n = Math.round(Number(val));
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }

  /**
   * Estimate a candle's closeTime in ms if `candle.closeTime` is absent
   * (e.g., Yahoo Finance stock proxy candles only carry bar open `time`).
   */
  function inferCandleCloseTime(candle, tf, marketCode) {
    if (!candle) return 0;
    if (Number.isFinite(candle.closeTime) && candle.closeTime > 0) {
      return candle.closeTime;
    }
    const t = Number(candle.time || 0);
    const normTf = String(tf || '').toLowerCase();
    const mkt = String(marketCode || '').toUpperCase();
    if (normTf === '1d') {
      if (mkt === 'TW') return t + Math.round(4.5 * 3600 * 1000); // 09:00 -> 13:30 TW
      if (mkt === 'US') return t + Math.round(6.5 * 3600 * 1000); // 09:30 -> 16:00 ET
      return t + TF_MS_MAP['1d'];
    }
    return t + (TF_MS_MAP[normTf] || TF_MS_MAP['4h']);
  }

  /**
   * Filter candles to strictly closed bars up to `effectiveCutoffMs`.
   * Preserves original candle indices via `origIndex` so chart overlays map
   * back to the exact rendered bar coordinates without shifting.
   */
  function selectClosedCandles(candles, options) {
    if (!Array.isArray(candles) || candles.length === 0) return [];
    const onlyClosedBars = options.onlyClosedBars !== false;
    const hasAsOf = Number.isFinite(options.asOfTime);
    const cutoffMs = hasAsOf
      ? Number(options.asOfTime)
      : (Number.isFinite(options.nowMs) ? Number(options.nowMs) : Date.now());
    const tf = options.tf || '';
    const marketCode = options.marketCode || '';

    const out = [];
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      if (!c || !Number.isFinite(c.high) || !Number.isFinite(c.low) || !Number.isFinite(c.close)) {
        continue;
      }
      const closeTime = inferCandleCloseTime(c, tf, marketCode);
      if ((onlyClosedBars || hasAsOf) && closeTime > cutoffMs) {
        continue;
      }
      out.push({
        origIndex: i,
        time: Number(c.time || 0),
        closeTime,
        open: Number(c.open),
        high: Number(c.high),
        low: Number(c.low),
        close: Number(c.close),
      });
    }
    return out;
  }

  /**
   * Core LuxAlgo SMC `leg(size)` + close-crossover CHoCH / BOS pass.
   *
   * Uses monotonic deques to compute `max(high[i - size + 1 .. i])` and
   * `min(low[i - size + 1 .. i])` in strictly O(N) time with identical results
   * to Pine Script's `ta.highest(size)` / `ta.lowest(size)`.
   *
   * At closed bar `i >= size`:
   *   - `newLegHigh = high[i - size] > max(high[i - size + 1 .. i])` -> BEARISH_LEG (0)
   *   - `newLegLow  = low[i - size]  < min(low[i - size + 1 .. i])`  -> BULLISH_LEG (1)
   *   - `change = leg - prevLeg`:
   *       +1 -> confirms Swing/Internal Low at `pivot = i - size`, confirmed at bar `i`
   *       -1 -> confirms Swing/Internal High at `pivot = i - size`, confirmed at bar `i`
   *   - Close break at bar `i`:
   *       Bullish: `close[i - 1] <= highLevel && close[i] > highLevel` (not yet crossed)
   *                -> CHoCH if `trend === BEARISH` else BOS; sets `trend = BULLISH`
   *       Bearish: `close[i - 1] >= lowLevel  && close[i] < lowLevel` (not yet crossed)
   *                -> CHoCH if `trend === BULLISH` else BOS; sets `trend = BEARISH`
   */
  function runStructurePass(bars, size, tier, opts) {
    const n = bars.length;
    const trackActiveLevels = !!(opts && opts.trackActiveLevels);
    const swingHighAtBar = opts && opts.swingHighAtBar ? opts.swingHighAtBar : null;
    const swingLowAtBar = opts && opts.swingLowAtBar ? opts.swingLowAtBar : null;

    if (n <= size + 1) {
      return {
        status: 'INSUFFICIENT_DATA',
        events: [],
        trend: NEUTRAL,
        activeHigh: null,
        activeLow: null,
        activeHighAtBar: trackActiveLevels ? new Array(n).fill(null) : null,
        activeLowAtBar: trackActiveLevels ? new Array(n).fill(null) : null,
      };
    }

    const activeHighAtBar = trackActiveLevels ? new Array(n).fill(null) : null;
    const activeLowAtBar = trackActiveLevels ? new Array(n).fill(null) : null;

    // Monotonic deques storing indices in the rolling window [i - size + 1 .. i]
    const maxDeque = [];
    let maxHead = 0;
    const minDeque = [];
    let minHead = 0;

    // Seed deques with indices [1 .. size - 1] (window for i = size will be [1 .. size])
    for (let j = 1; j < size; j++) {
      const h = bars[j].high;
      while (maxDeque.length > maxHead && bars[maxDeque[maxDeque.length - 1]].high <= h) {
        maxDeque.pop();
      }
      maxDeque.push(j);

      const l = bars[j].low;
      while (minDeque.length > minHead && bars[minDeque[minDeque.length - 1]].low >= l) {
        minDeque.pop();
      }
      minDeque.push(j);
    }

    let leg = BEARISH_LEG;
    let trend = NEUTRAL;
    let pivotHigh = {
      level: null, index: -1, origIndex: -1, time: null,
      confirmedIndex: -1, confirmedOrigIndex: -1, confirmedTime: null, crossed: false,
    };
    let pivotLow = {
      level: null, index: -1, origIndex: -1, time: null,
      confirmedIndex: -1, confirmedOrigIndex: -1, confirmedTime: null, crossed: false,
    };
    const events = [];

    for (let i = size; i < n; i++) {
      const windowStart = i - size + 1;

      // Evict indices older than windowStart
      while (maxHead < maxDeque.length && maxDeque[maxHead] < windowStart) maxHead++;
      while (minHead < minDeque.length && minDeque[minHead] < windowStart) minHead++;

      // Push current bar i
      const hi = bars[i].high;
      while (maxDeque.length > maxHead && bars[maxDeque[maxDeque.length - 1]].high <= hi) {
        maxDeque.pop();
      }
      maxDeque.push(i);

      const lo = bars[i].low;
      while (minDeque.length > minHead && bars[minDeque[minDeque.length - 1]].low >= lo) {
        minDeque.pop();
      }
      minDeque.push(i);

      const maxH = bars[maxDeque[maxHead]].high;
      const minL = bars[minDeque[minHead]].low;
      const refIdx = i - size;
      const refBar = bars[refIdx];

      const newLegHigh = refBar.high > maxH;
      const newLegLow = refBar.low < minL;
      const prevLeg = leg;
      if (newLegHigh) {
        leg = BEARISH_LEG;
      } else if (newLegLow) {
        leg = BULLISH_LEG;
      }

      const change = leg - prevLeg;
      if (change === 1) {
        // startOfBullishLeg -> confirms a Swing/Internal Low at refIdx
        pivotLow = {
          level: refBar.low,
          index: refIdx,
          origIndex: refBar.origIndex,
          time: refBar.time,
          confirmedIndex: i,
          confirmedOrigIndex: bars[i].origIndex,
          confirmedTime: bars[i].closeTime,
          crossed: false,
        };
      } else if (change === -1) {
        // startOfBearishLeg -> confirms a Swing/Internal High at refIdx
        pivotHigh = {
          level: refBar.high,
          index: refIdx,
          origIndex: refBar.origIndex,
          time: refBar.time,
          confirmedIndex: i,
          confirmedOrigIndex: bars[i].origIndex,
          confirmedTime: bars[i].closeTime,
          crossed: false,
        };
      }

      if (trackActiveLevels) {
        activeHighAtBar[i] = pivotHigh.level;
        activeLowAtBar[i] = pivotLow.level;
      }

      const prevClose = bars[i - 1].close;
      const currClose = bars[i].close;

      // Bullish close crossover
      if (pivotHigh.level !== null && !pivotHigh.crossed && prevClose <= pivotHigh.level && currClose > pivotHigh.level) {
        const dupWithSwing = swingHighAtBar !== null && swingHighAtBar[i] !== null && swingHighAtBar[i] === pivotHigh.level;
        if (!dupWithSwing) {
          const type = trend === BEARISH ? 'CHoCH' : 'BOS';
          pivotHigh.crossed = true;
          trend = BULLISH;
          events.push({
            id: `${tier}:BULLISH:${type}:${pivotHigh.time}:${bars[i].time}`,
            tier,
            type,
            direction: 'BULLISH',
            level: pivotHigh.level,
            pivotIndex: pivotHigh.origIndex,
            pivotTime: pivotHigh.time,
            confirmedIndex: pivotHigh.confirmedOrigIndex,
            confirmedTime: pivotHigh.confirmedTime,
            breakIndex: bars[i].origIndex,
            breakTime: bars[i].time,
            breakCloseTime: bars[i].closeTime,
            breakClose: currClose,
            isClosedBreak: true,
            length: size,
          });
        }
      }

      // Bearish close crossunder
      if (pivotLow.level !== null && !pivotLow.crossed && prevClose >= pivotLow.level && currClose < pivotLow.level) {
        const dupWithSwing = swingLowAtBar !== null && swingLowAtBar[i] !== null && swingLowAtBar[i] === pivotLow.level;
        if (!dupWithSwing) {
          const type = trend === BULLISH ? 'CHoCH' : 'BOS';
          pivotLow.crossed = true;
          trend = BEARISH;
          events.push({
            id: `${tier}:BEARISH:${type}:${pivotLow.time}:${bars[i].time}`,
            tier,
            type,
            direction: 'BEARISH',
            level: pivotLow.level,
            pivotIndex: pivotLow.origIndex,
            pivotTime: pivotLow.time,
            confirmedIndex: pivotLow.confirmedOrigIndex,
            confirmedTime: pivotLow.confirmedTime,
            breakIndex: bars[i].origIndex,
            breakTime: bars[i].time,
            breakCloseTime: bars[i].closeTime,
            breakClose: currClose,
            isClosedBreak: true,
            length: size,
          });
        }
      }
    }

    return {
      status: 'OK',
      events,
      trend,
      activeHigh: pivotHigh.level !== null ? {
        level: pivotHigh.level,
        pivotIndex: pivotHigh.origIndex,
        pivotTime: pivotHigh.time,
        confirmedIndex: pivotHigh.confirmedOrigIndex,
        confirmedTime: pivotHigh.confirmedTime,
        crossed: pivotHigh.crossed,
      } : null,
      activeLow: pivotLow.level !== null ? {
        level: pivotLow.level,
        pivotIndex: pivotLow.origIndex,
        pivotTime: pivotLow.time,
        confirmedIndex: pivotLow.confirmedOrigIndex,
        confirmedTime: pivotLow.confirmedTime,
        crossed: pivotLow.crossed,
      } : null,
      activeHighAtBar,
      activeLowAtBar,
    };
  }

  /**
   * Compute LuxAlgo-aligned Swing & (optional) Internal market structure.
   */
  function computeMarketStructure(candles, options) {
    const opts = options || {};
    const swingLength = clampInt(opts.swingLength, 5, 200, DEFAULT_SWING_LENGTH);
    const internalLength = clampInt(opts.internalLength, 2, 50, DEFAULT_INTERNAL_LENGTH);
    const includeInternal = opts.includeInternal !== false;
    const bars = selectClosedCandles(candles, opts);

    const swingPass = runStructurePass(bars, swingLength, 'SWING', {
      trackActiveLevels: includeInternal,
    });

    const internalPass = includeInternal
      ? runStructurePass(bars, internalLength, 'INTERNAL', {
          swingHighAtBar: swingPass.activeHighAtBar,
          swingLowAtBar: swingPass.activeLowAtBar,
        })
      : { status: 'SKIPPED', events: [], trend: NEUTRAL, activeHigh: null, activeLow: null };

    const lastClosedBar = bars.length ? bars[bars.length - 1] : null;
    const swingEvents = swingPass.events;
    const internalEvents = internalPass.events;

    return {
      algorithmVersion: ALGORITHM_VERSION,
      status: swingPass.status,
      swingLength,
      internalLength,
      totalCandles: Array.isArray(candles) ? candles.length : 0,
      closedCandles: bars.length,
      asOfTime: Number.isFinite(opts.asOfTime) ? Number(opts.asOfTime) : null,
      lastClosedTime: lastClosedBar ? lastClosedBar.closeTime : null,
      swingTrend: swingPass.trend,
      internalTrend: internalPass.trend,
      swingEvents,
      internalEvents,
      latestSwingEvent: swingEvents.length ? swingEvents[swingEvents.length - 1] : null,
      latestInternalEvent: internalEvents.length ? internalEvents[internalEvents.length - 1] : null,
      activeSwingHigh: swingPass.activeHigh,
      activeSwingLow: swingPass.activeLow,
    };
  }

  // WeakMap-backed cache keyed by candles array reference -> Map(paramsKey -> result)
  const structureCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;

  function getCachedMarketStructure(candles, options) {
    if (!structureCache || !Array.isArray(candles)) {
      return computeMarketStructure(candles, options);
    }
    const opts = options || {};
    const swingLength = clampInt(opts.swingLength, 5, 200, DEFAULT_SWING_LENGTH);
    const internalLength = clampInt(opts.internalLength, 2, 50, DEFAULT_INTERNAL_LENGTH);
    const includeInternal = opts.includeInternal !== false;
    const onlyClosedBars = opts.onlyClosedBars !== false;
    const tf = String(opts.tf || '').toLowerCase();
    const marketCode = String(opts.marketCode || '').toUpperCase();
    const hasAsOf = Number.isFinite(opts.asOfTime);

    // Determine effective closed count quickly without copying the full array
    const cutoffMs = hasAsOf
      ? Number(opts.asOfTime)
      : (Number.isFinite(opts.nowMs) ? Number(opts.nowMs) : Date.now());
    let closedCount = candles.length;
    if (onlyClosedBars || hasAsOf) {
      while (closedCount > 0 && inferCandleCloseTime(candles[closedCount - 1], tf, marketCode) > cutoffMs) {
        closedCount--;
      }
    }
    const lastT = closedCount > 0 ? Number(candles[closedCount - 1].time || 0) : 0;
    const key = `${candles.length}|${closedCount}|${lastT}|${swingLength}|${internalLength}|${includeInternal ? 1 : 0}|${hasAsOf ? opts.asOfTime : ''}`;

    let bucket = structureCache.get(candles);
    if (!bucket) {
      bucket = new Map();
      structureCache.set(candles, bucket);
    }
    if (bucket.has(key)) return bucket.get(key);

    const res = computeMarketStructure(candles, opts);
    if (bucket.size >= 16) {
      bucket.delete(bucket.keys().next().value);
    }
    bucket.set(key, res);
    return res;
  }

  /**
   * Market-aware HTF / LTF classification:
   * - Crypto: 4H & 1D are Higher Timeframes; 30M & 1H are Lower Timeframes.
   * - TW / US Stocks: 1D (and 1W) is Higher Timeframe; 1H, 4H, 30M are Lower Timeframes.
   */
  function isHigherTimeframe(tf, assetType) {
    const normTf = String(tf || '').toLowerCase();
    const normAsset = String(assetType || 'crypto').toLowerCase();
    if (normAsset === 'crypto') {
      return normTf === '4h' || normTf === '1d' || normTf === '1w';
    }
    return normTf === '1d' || normTf === '1w';
  }

  /**
   * Default settings aligned with RS Scanner spec:
   * - HTF: Swing CHoCH ON, Swing BOS ON, Internal OFF
   * - LTF: Swing CHoCH OFF, Swing BOS OFF, Internal OFF
   * - Swing Length: 50, Internal Length: 5
   */
  const DEFAULT_STRUCTURE_SETTINGS = Object.freeze({
    smcHtfSwingChoch: true,
    smcHtfSwingBos: true,
    smcHtfInternal: false,
    smcLtfSwingChoch: false,
    smcLtfSwingBos: false,
    smcLtfInternal: false,
    smcSwingLength: DEFAULT_SWING_LENGTH,
    smcInternalLength: DEFAULT_INTERNAL_LENGTH,
  });

  function resolveStructureVisibility(settings, tf, assetType) {
    const s = settings || {};
    const htf = isHigherTimeframe(tf, assetType);
    const showSwingChoch = htf
      ? (s.smcHtfSwingChoch !== undefined ? !!s.smcHtfSwingChoch : DEFAULT_STRUCTURE_SETTINGS.smcHtfSwingChoch)
      : (s.smcLtfSwingChoch !== undefined ? !!s.smcLtfSwingChoch : DEFAULT_STRUCTURE_SETTINGS.smcLtfSwingChoch);
    const showSwingBos = htf
      ? (s.smcHtfSwingBos !== undefined ? !!s.smcHtfSwingBos : DEFAULT_STRUCTURE_SETTINGS.smcHtfSwingBos)
      : (s.smcLtfSwingBos !== undefined ? !!s.smcLtfSwingBos : DEFAULT_STRUCTURE_SETTINGS.smcLtfSwingBos);
    const showInternal = htf
      ? (s.smcHtfInternal !== undefined ? !!s.smcHtfInternal : DEFAULT_STRUCTURE_SETTINGS.smcHtfInternal)
      : (s.smcLtfInternal !== undefined ? !!s.smcLtfInternal : DEFAULT_STRUCTURE_SETTINGS.smcLtfInternal);

    const swingLength = clampInt(s.smcSwingLength, 5, 200, DEFAULT_SWING_LENGTH);
    const internalLength = clampInt(s.smcInternalLength, 2, 50, DEFAULT_INTERNAL_LENGTH);

    return {
      isHtf: htf,
      showSwingChoch,
      showSwingBos,
      showInternal,
      swingLength,
      internalLength,
      anyEnabled: showSwingChoch || showSwingBos || showInternal,
    };
  }

  /**
   * Render LuxAlgo-style CHoCH / BOS horizontal structure lines and compact labels
   * directly on the RS Scanner Canvas 2D context.
   *
   * - Solid lines for Swing Structure, dashed lines for Internal Structure.
   * - Bullish: teal/cyan-green, label centered above the horizontal line.
   * - Bearish: muted low-saturation red, label centered below the horizontal line.
   * - Cleanly clips lines whose pivot lies left of the visible 96-bar window.
   * - Anti-overlap collision check prevents stacked labels from colliding.
   */
  function drawMarketStructureOverlay(ctx, structure, geo, options) {
    if (!ctx || !structure || !geo) return 0;
    const opts = options || {};
    const isCream = !!opts.isCream;
    const showSwingChoch = !!opts.showSwingChoch;
    const showSwingBos = !!opts.showSwingBos;
    const showInternal = !!opts.showInternal;

    const internalList = (showInternal && Array.isArray(structure.internalEvents))
      ? structure.internalEvents
      : [];
    const swingList = ((showSwingChoch || showSwingBos) && Array.isArray(structure.swingEvents))
      ? structure.swingEvents.filter(ev =>
          (ev.type === 'CHoCH' && showSwingChoch) || (ev.type === 'BOS' && showSwingBos)
        )
      : [];
    if (!internalList.length && !swingList.length) return 0;

    const {
      startIdx,
      visibleCount,
      padLeft,
      padTop,
      plotW,
      priceH,
      minP,
      maxP,
      xOfIdx,
      yOfPrice,
      bgColor,
    } = geo;

    const endIdx = startIdx + visibleCount - 1;
    const plotRight = padLeft + plotW;
    const plotBottom = padTop + priceH;

    // LuxAlgo-aligned colors calibrated for Dark (#292c35) and Cream (#FAF0E1)
    const colors = isCream
      ? {
          bullLine: '#0b7a68',
          bullText: '#086354',
          bearLine: '#b84a4a',
          bearText: '#9f3b3b',
          halo: bgColor || '#FAF0E1',
        }
      : {
          bullLine: '#089981',
          bullText: '#22c7ab',
          bearLine: '#cf6666',
          bearText: '#de7c7c',
          halo: bgColor || '#292c35',
        };

    const prepareVisible = (list) => {
      const items = [];
      for (let i = 0; i < list.length; i++) {
        const ev = list[i];
        if (ev.breakIndex < startIdx || ev.pivotIndex > endIdx) continue;
        if (ev.level < minP || ev.level > maxP) continue;
        const yRaw = yOfPrice(ev.level);
        if (yRaw < padTop + 2 || yRaw > plotBottom - 2) continue;
        const y = Math.round(yRaw) + 0.5;
        const visPivotIdx = ev.pivotIndex - startIdx;
        const visBreakIdx = Math.min(visibleCount - 1, ev.breakIndex - startIdx);
        const clippedLeft = visPivotIdx < 0;
        const x1 = clippedLeft ? padLeft : Math.max(padLeft, xOfIdx(visPivotIdx));
        const x2 = Math.min(plotRight, xOfIdx(visBreakIdx));
        if (x2 - x1 < 4) continue;
        items.push({ ev, y, x1, x2, clippedLeft });
      }
      return items;
    };

    const visInternal = prepareVisible(internalList);
    const visSwing = prepareVisible(swingList);
    if (!visInternal.length && !visSwing.length) return 0;

    const placedBoxes = [];
    let drawnCount = 0;

    const drawLineItem = (item) => {
      const { ev, y, x1, x2, clippedLeft } = item;
      const isBull = ev.direction === 'BULLISH';
      const isInternal = ev.tier === 'INTERNAL';
      const lineColor = isBull ? colors.bullLine : colors.bearLine;

      ctx.save();
      ctx.strokeStyle = lineColor;
      ctx.globalAlpha = isInternal ? 0.72 : 0.92;
      ctx.lineWidth = isInternal ? 1 : 1.15;
      if (isInternal) ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x1, y);
      ctx.lineTo(x2, y);
      ctx.stroke();

      if (!clippedLeft && !isInternal) {
        ctx.fillStyle = lineColor;
        ctx.beginPath();
        ctx.arc(x1, y, 1.8, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
      drawnCount++;
    };

    const drawLabelItem = (item) => {
      const { ev, y, x1, x2 } = item;
      const isBull = ev.direction === 'BULLISH';
      const isInternal = ev.tier === 'INTERNAL';
      const textColor = isBull ? colors.bullText : colors.bearText;
      const label = ev.type;
      const fontSize = isInternal ? 9 : 10;
      ctx.font = `${isInternal ? '500' : '600'} ${fontSize}px "Inter", "JetBrains Mono", sans-serif`;
      const textW = ctx.measureText(label).width;
      const textH = fontSize + 2;

      let xMid = (x1 + x2) / 2;
      const minX = padLeft + textW / 2 + 2;
      const maxX = plotRight - textW / 2 - 2;
      if (xMid < minX) xMid = minX;
      if (xMid > maxX) xMid = maxX;

      let yLabel = isBull ? (y - 3) : (y + 3);
      let baseline = isBull ? 'bottom' : 'top';
      if (isBull && yLabel - textH < padTop + 1) {
        yLabel = y + 3;
        baseline = 'top';
      } else if (!isBull && yLabel + textH > plotBottom - 1) {
        yLabel = y - 3;
        baseline = 'bottom';
      }

      const boxTop = baseline === 'bottom' ? (yLabel - textH) : yLabel;
      const box = {
        left: xMid - textW / 2 - 2,
        right: xMid + textW / 2 + 2,
        top: boxTop,
        bottom: boxTop + textH,
      };

      const overlaps = placedBoxes.some(b =>
        !(box.right < b.left || box.left > b.right || box.bottom < b.top || box.top > b.bottom)
      );
      if (overlaps) return;

      placedBoxes.push(box);
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = baseline;
      ctx.globalAlpha = isInternal ? 0.8 : 0.96;
      ctx.lineJoin = 'round';
      ctx.lineWidth = 2.6;
      ctx.strokeStyle = colors.halo;
      ctx.strokeText(label, xMid, yLabel);
      ctx.fillStyle = textColor;
      ctx.fillText(label, xMid, yLabel);
      ctx.restore();
    };

    ctx.save();
    // Clip strictly to the price plot region so overlays never bleed into axes/legend/volume
    ctx.beginPath();
    ctx.rect(padLeft, padTop, plotW, priceH);
    ctx.clip();

    // Draw Internal lines beneath Swing lines
    for (let i = 0; i < visInternal.length; i++) drawLineItem(visInternal[i]);
    for (let i = 0; i < visSwing.length; i++) drawLineItem(visSwing[i]);

    // Place Swing labels first (newest first so most recent structure always wins space),
    // then Internal labels in remaining non-overlapping space.
    for (let i = visSwing.length - 1; i >= 0; i--) drawLabelItem(visSwing[i]);
    for (let i = visInternal.length - 1; i >= 0; i--) drawLabelItem(visInternal[i]);

    ctx.restore();
    return drawnCount;
  }

  return {
    ALGORITHM_VERSION,
    BULLISH,
    BEARISH,
    NEUTRAL,
    DEFAULT_SWING_LENGTH,
    DEFAULT_INTERNAL_LENGTH,
    DEFAULT_STRUCTURE_SETTINGS,
    inferCandleCloseTime,
    selectClosedCandles,
    computeMarketStructure,
    getCachedMarketStructure,
    isHigherTimeframe,
    resolveStructureVisibility,
    drawMarketStructureOverlay,
  };
}));
