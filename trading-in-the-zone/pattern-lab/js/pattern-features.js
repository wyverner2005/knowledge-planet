/* Pattern Lab V1 — Explainable Quantitative Feature Engine & Similarity Ranker (UMD + Worker)
 *
 * Guarantees:
 * - Strictly anti-lookahead: every feature is computed ONLY from closed candles with closeTime <= asOfMs.
 * - Zero fabricated win rates or unverified scores; similarity measures structural proximity only.
 * - 11 explainable quantitative dimensions aligned with user trading preferences.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../../rs-scanner-v2/pattern_replay_core.js'),
      require('../../rs-scanner-v2/market_structure.js')
    );
  } else {
    root.PatternLabFeatures = factory(root.RSPatternReplayCore, root.RSMarketStructure);
  }
}(typeof self !== 'undefined' ? self : this, function (PR, SMC) {
  'use strict';

  const FEATURE_VERSION = '1.0.0';

  const FEATURE_META = Object.freeze([
    { key: 'ma_alignment', label: 'MA30/45/60 排列', weight: 1.4 },
    { key: 'ma_slope', label: '均線斜率', weight: 1.2 },
    { key: 'ma_equidistance', label: '均線間距與等距度', weight: 1.4 },
    { key: 'candle_smoothness', label: 'K線走勢平滑度', weight: 1.2 },
    { key: 'dist_from_ma', label: '距離均線幅度', weight: 1.0 },
    { key: 'pullback_depth', label: '回踩深度', weight: 1.1 },
    { key: 'sudden_vol_profile', label: '突兀量倍數與位置', weight: 1.1 },
    { key: 'post_spike_reaction', label: '突兀量後價格反應', weight: 0.9 },
    { key: 'volatility_regime', label: '波動收斂與擴張', weight: 1.0 },
    { key: 'mtf_consistency', label: '高低週期一致性', weight: 1.3 },
    { key: 'structure_state', label: 'CHoCH / BOS 結構', weight: 1.1 },
  ]);

  function clamp(v, lo, hi) {
    if (!Number.isFinite(v)) return 0;
    return Math.max(lo, Math.min(hi, v));
  }

  function round(v, d) {
    if (!Number.isFinite(v)) return null;
    const f = Math.pow(10, d == null ? 3 : d);
    return Math.round(v * f) / f;
  }

  function calcATR(candles, period) {
    const p = period || 14;
    if (!candles || candles.length < 2) return null;
    const trs = [];
    for (let i = 1; i < candles.length; i++) {
      const c = candles[i];
      const prevC = candles[i - 1].close;
      const tr = Math.max(
        c.high - c.low,
        Math.abs(c.high - prevC),
        Math.abs(c.low - prevC)
      );
      trs.push(tr);
    }
    if (!trs.length) return null;
    const slice = trs.slice(-p);
    return slice.reduce((a, b) => a + b, 0) / slice.length;
  }

  function computeSingleTfMetrics(candles, tf, market, asOfMs, mult1, mult2) {
    const closed = PR.sliceCandlesStrictAsOf(candles, asOfMs);
    if (closed.length < 20) return null;

    const closes = closed.map((c) => c.close);
    const ma30 = PR.computeMA(closes, 30, 'SMA');
    const ma45 = PR.computeMA(closes, 45, 'SMA');
    const ma60 = PR.computeMA(closes, 60, 'SMA');
    const lastIdx = closed.length - 1;
    const lastBar = closed[lastIdx];
    const m30 = ma30[lastIdx];
    const m45 = ma45[lastIdx];
    const m60 = ma60[lastIdx];
    const hasAllMA = m30 != null && m45 != null && m60 != null && m60 > 0;

    // 1. MA30/45/60 alignment (-1 bearish stack .. +1 perfect bullish stack)
    let maAlignment = 0;
    let maOrderLabel = '資料不足';
    if (hasAllMA) {
      const checks = [m30 > m45 ? 1 : -1, m45 > m60 ? 1 : -1, m30 > m60 ? 1 : -1];
      const priceAbove = lastBar.close >= m30 ? 0.25 : (lastBar.close >= m60 ? 0 : -0.25);
      maAlignment = clamp((checks[0] + checks[1] + checks[2]) / 3 * 0.8 + priceAbove, -1, 1);
      if (m30 > m45 && m45 > m60) maOrderLabel = '多頭排列 (30>45>60)';
      else if (m30 < m45 && m45 < m60) maOrderLabel = '空頭排列 (30<45<60)';
      else maOrderLabel = '均線交織整理';
    }

    // 2. MA Slopes (% change per 10 bars, normalized to [-1, 1])
    const lookbackSlope = Math.min(12, lastIdx);
    const slopeOf = (arr) => {
      const curr = arr[lastIdx];
      const prev = arr[lastIdx - lookbackSlope];
      if (curr == null || prev == null || prev <= 0 || lookbackSlope <= 0) return null;
      return ((curr - prev) / prev) * (10 / lookbackSlope) * 100; // % per 10 bars
    };
    const s30 = slopeOf(ma30);
    const s45 = slopeOf(ma45);
    const s60 = slopeOf(ma60);
    const validSlopes = [s30, s45, s60].filter((x) => x != null);
    const avgSlopePct = validSlopes.length ? validSlopes.reduce((a, b) => a + b, 0) / validSlopes.length : 0;
    const maSlopeScore = clamp(Math.tanh(avgSlopePct / 4), -1, 1);

    // 3. MA Spacing & Equidistance (0..1)
    let gap3045Pct = null;
    let gap4560Pct = null;
    let spreadPct = null;
    let equidistance = 0;
    if (hasAllMA) {
      gap3045Pct = ((m30 - m45) / m60) * 100;
      gap4560Pct = ((m45 - m60) / m60) * 100;
      spreadPct = ((Math.max(m30, m45, m60) - Math.min(m30, m45, m60)) / m60) * 100;
      if (gap3045Pct > 0 && gap4560Pct > 0) {
        const ratio = Math.min(gap3045Pct, gap4560Pct) / Math.max(gap3045Pct, gap4560Pct);
        // Also check stability over the last 12 bars
        const histRatios = [];
        for (let i = Math.max(60, lastIdx - 11); i <= lastIdx; i++) {
          if (ma30[i] != null && ma45[i] != null && ma60[i] != null && ma30[i] > ma45[i] && ma45[i] > ma60[i]) {
            const g1 = ma30[i] - ma45[i];
            const g2 = ma45[i] - ma60[i];
            if (g1 > 0 && g2 > 0) histRatios.push(Math.min(g1, g2) / Math.max(g1, g2));
          }
        }
        const stability = histRatios.length ? histRatios.reduce((a, b) => a + b, 0) / histRatios.length : ratio;
        equidistance = clamp(0.55 * ratio + 0.45 * stability, 0, 1);
      }
    }

    // 4. Candle Smoothness (Kaufman efficiency + low-whipsaw progression over last 30 bars)
    const winSmooth = closed.slice(-30);
    let pathLen = 0;
    let wickRatioSum = 0;
    for (let i = 1; i < winSmooth.length; i++) {
      pathLen += Math.abs(winSmooth[i].close - winSmooth[i - 1].close);
      const rng = Math.max(winSmooth[i].high - winSmooth[i].low, 1e-12);
      const body = Math.abs(winSmooth[i].close - winSmooth[i].open);
      wickRatioSum += body / rng;
    }
    const netDisp = Math.abs(winSmooth[winSmooth.length - 1].close - winSmooth[0].close);
    const efficiency = pathLen > 0 ? netDisp / pathLen : 0;
    const avgBodyRatio = winSmooth.length > 1 ? wickRatioSum / (winSmooth.length - 1) : 0.5;
    const candleSmoothness = clamp(0.65 * efficiency + 0.35 * avgBodyRatio, 0, 1);

    // 5. Distance from MA30 & MA60
    const atr14 = calcATR(closed, 14) || Math.max(lastBar.high - lastBar.low, lastBar.close * 0.005);
    const distMa30Pct = m30 ? ((lastBar.close - m30) / m30) * 100 : 0;
    const distMa60Pct = m60 ? ((lastBar.close - m60) / m60) * 100 : 0;
    const distAtr = m30 ? (lastBar.close - m30) / atr14 : 0;
    const distScore = clamp(Math.tanh(distAtr / 3), -1, 1);

    // 6. Pullback Depth relative to recent 30-bar swing range (0 = at high, 1 = deep pullback)
    const recent30 = closed.slice(-30);
    const recHigh = Math.max(...recent30.map((b) => b.high));
    const recLow = Math.min(...recent30.map((b) => b.low));
    const recSpan = Math.max(recHigh - recLow, 1e-12);
    const pullbackFromHigh = clamp((recHigh - lastBar.close) / recSpan, 0, 1);
    // Pin bar / wick bounce detection near MA30/45
    const recent5 = closed.slice(-5);
    const hasLowerPin = recent5.some((b) => {
      const rng = b.high - b.low;
      if (rng <= 0) return false;
      const lowerWick = Math.min(b.open, b.close) - b.low;
      return lowerWick / rng >= 0.45 && (m30 ? b.low <= m30 * 1.015 : true);
    });

    // 7 & 8. Sudden Volume profile & Post-spike Price Reaction (strictly closed <= asOfMs)
    const flags = PR.computeSuddenVolumeFlags(closed, mult1 || 2.5, mult2 || 5.0);
    const recentFlags = flags.slice(-40);
    let maxSpikeRatio = 0;
    let spikeCount = 0;
    let lastSpikeOffset = -1; // bars ago from last bar
    let lastSpikeBarIdx = -1;
    for (let i = 0; i < recentFlags.length; i++) {
      const f = recentFlags[i];
      if (f.ratio > maxSpikeRatio) maxSpikeRatio = f.ratio;
      if (f.level >= 1) {
        spikeCount++;
        lastSpikeOffset = recentFlags.length - 1 - i;
        lastSpikeBarIdx = closed.length - recentFlags.length + i;
      }
    }
    const spikeRecency = lastSpikeOffset >= 0 ? clamp(1 - lastSpikeOffset / 40, 0, 1) : 0;
    const spikeMagnitude = clamp(Math.log1p(Math.max(0, maxSpikeRatio - 1)) / Math.log1p(8), 0, 1);
    const suddenVolScore = spikeCount > 0 ? clamp(0.6 * spikeMagnitude + 0.4 * spikeRecency, 0, 1) : 0;

    let postSpikePct = 0;
    let postSpikeReaction = 0;
    if (lastSpikeBarIdx >= 0 && lastSpikeBarIdx < lastIdx) {
      const spBar = closed[lastSpikeBarIdx];
      postSpikePct = ((lastBar.close - spBar.close) / Math.max(spBar.close, 1e-12)) * 100;
      const heldSpikeLow = closed.slice(lastSpikeBarIdx + 1).every((b) => b.close >= spBar.low);
      postSpikeReaction = clamp(Math.tanh(postSpikePct / 5) * 0.7 + (heldSpikeLow ? 0.3 : -0.3), -1, 1);
    }

    // 9. Volatility Contraction vs Expansion (recent 10-bar ATR vs 40-bar ATR)
    const atrShort = calcATR(closed.slice(-12), 10);
    const atrLong = calcATR(closed.slice(-45), 35);
    const volExpansionRatio = (atrShort && atrLong && atrLong > 0) ? atrShort / atrLong : 1;
    const volatilityScore = clamp(Math.tanh((volExpansionRatio - 1) * 1.4), -1, 1);

    // 11. CHoCH / BOS Market Structure strictly asOfMs
    let structureScore = 0;
    let structureLabel = '中性';
    let latestSwing = null;
    let latestInternal = null;
    if (SMC && typeof SMC.computeMarketStructure === 'function') {
      const smc = SMC.computeMarketStructure(closed, {
        tf,
        marketCode: market,
        asOfTime: asOfMs,
        onlyClosedBars: true,
        includeInternal: true,
      });
      structureScore = clamp((smc.swingTrend || 0) * 0.65 + (smc.internalTrend || 0) * 0.35, -1, 1);
      latestSwing = smc.latestSwingEvent ? `${smc.latestSwingEvent.direction === 'BULLISH' ? '多' : '空'} ${smc.latestSwingEvent.type}` : null;
      latestInternal = smc.latestInternalEvent ? `${smc.latestInternalEvent.direction === 'BULLISH' ? '多' : '空'} ${smc.latestInternalEvent.type}` : null;
      structureLabel = latestSwing || latestInternal || '尚無結構突破';
    }

    return {
      tf,
      barCount: closed.length,
      lastClose: lastBar.close,
      maAlignment,
      maOrderLabel,
      maSlopeScore,
      avgSlopePct,
      s30, s45, s60,
      equidistance,
      gap3045Pct,
      gap4560Pct,
      spreadPct,
      candleSmoothness,
      efficiency,
      distMa30Pct,
      distMa60Pct,
      distAtr,
      distScore,
      pullbackFromHigh,
      hasLowerPin,
      suddenVolScore,
      spikeCount,
      maxSpikeRatio,
      lastSpikeOffset,
      postSpikePct,
      postSpikeReaction,
      volExpansionRatio,
      volatilityScore,
      structureScore,
      structureLabel,
      latestSwing,
      latestInternal,
    };
  }

  /**
   * Extract full explainable feature vector for a capture strictly at `asOfMs`.
   */
  function extractCaseFeatures(capture, caseId, options) {
    const opts = options || {};
    const highAll = (capture.frozen?.high || []).concat(capture.continuation?.high || []);
    const lowAll = (capture.frozen?.low || []).concat(capture.continuation?.low || []);
    // Strictly anti-lookahead default cutoff:
    // - Event captures: anchor_utc (ZERO future bars)
    // - User range captures (anchor_kind === FIRST_AVAILABLE_BAR_NOT_TRADE): caller can pass cursor or range_end_utc
    const isRange = !!capture.range_request;
    const defaultAsOf = isRange
      ? Date.parse(capture.range_end_utc || capture.anchor_utc)
      : Date.parse(capture.anchor_utc);
    const asOfMs = Number.isFinite(opts.asOfMs) ? opts.asOfMs : defaultAsOf;

    const ltf = computeSingleTfMetrics(lowAll, capture.low_tf, capture.market, asOfMs, opts.mult1, opts.mult2);
    const htf = computeSingleTfMetrics(highAll, capture.high_tf, capture.market, asOfMs, opts.mult1, opts.mult2);
    if (!ltf && !htf) return null;
    const primary = ltf || htf;
    const secondary = htf || ltf;

    // 10. Multi-timeframe consistency (-1 divergent .. +1 aligned bullish/bearish)
    const mtfConsistency = (ltf && htf)
      ? clamp(1 - Math.abs(ltf.maAlignment - htf.maAlignment) * 0.5 - Math.abs(ltf.maSlopeScore - htf.maSlopeScore) * 0.3, -1, 1)
      : 0;

    const vector = {
      ma_alignment: round(0.6 * primary.maAlignment + 0.4 * secondary.maAlignment, 4),
      ma_slope: round(0.6 * primary.maSlopeScore + 0.4 * secondary.maSlopeScore, 4),
      ma_equidistance: round(primary.equidistance, 4),
      candle_smoothness: round(primary.candleSmoothness, 4),
      dist_from_ma: round(primary.distScore, 4),
      pullback_depth: round(primary.pullbackFromHigh, 4),
      sudden_vol_profile: round(primary.suddenVolScore, 4),
      post_spike_reaction: round(primary.postSpikeReaction, 4),
      volatility_regime: round(primary.volatilityScore, 4),
      mtf_consistency: round(mtfConsistency, 4),
      structure_state: round(0.5 * primary.structureScore + 0.5 * secondary.structureScore, 4),
    };

    const summary = {
      ma_order_ltf: primary.maOrderLabel,
      ma_order_htf: secondary.maOrderLabel,
      ma_slope_pct_10b: round(primary.avgSlopePct, 2),
      ma_spread_pct: round(primary.spreadPct, 2),
      ma_equidistance_pct: round(primary.equidistance * 100, 1),
      smoothness_pct: round(primary.candleSmoothness * 100, 1),
      dist_ma30_pct: round(primary.distMa30Pct, 2),
      dist_ma60_pct: round(primary.distMa60Pct, 2),
      pullback_pct: round(primary.pullbackFromHigh * 100, 1),
      spike_count_40b: primary.spikeCount,
      max_spike_ratio: round(primary.maxSpikeRatio, 2),
      last_spike_bars_ago: primary.lastSpikeOffset >= 0 ? primary.lastSpikeOffset : null,
      post_spike_pct: round(primary.postSpikePct, 2),
      vol_expansion_ratio: round(primary.volExpansionRatio, 2),
      htf_structure: secondary.structureLabel,
      ltf_structure: primary.structureLabel,
    };

    // Explainable quantitative tag suggestions (clearly advisory; user can freely override)
    const suggestedPatterns = suggestPatternsFromMetrics(primary, secondary);

    return {
      feature_version: FEATURE_VERSION,
      case_id: caseId,
      capture_id: capture.capture_id,
      symbol: capture.symbol,
      market: capture.market,
      as_of_utc: new Date(asOfMs).toISOString(),
      feature_basis: isRange ? 'SELECTED_RANGE_AS_OF' : 'ANCHOR_PRE_FUTURE_ONLY',
      vector,
      summary,
      suggested_patterns: suggestedPatterns,
      computed_at_utc: new Date().toISOString(),
    };
  }

  function suggestPatternsFromMetrics(ltf, htf) {
    const tags = [];
    if (ltf.maAlignment >= 0.65 && ltf.equidistance >= 0.68 && ltf.avgSlopePct > 0.15 && ltf.avgSlopePct < 4.5 && ltf.candleSmoothness >= 0.42) {
      tags.push('A'); // 緩步等距上行
    }
    if (ltf.maAlignment >= 0.6 && ltf.candleSmoothness >= 0.35 && ltf.distAtr > -0.6 && ltf.distAtr < 2.2) {
      tags.push('B'); // 層層堆疊
    }
    if (ltf.maAlignment >= 0.7 && ltf.spreadPct != null && ltf.spreadPct >= 1.2 && ltf.spreadPct <= 8 && ltf.maSlopeScore > 0.2) {
      tags.push('C'); // 均線有序擴張
    }
    if (htf && htf.latestSwing && htf.latestSwing.startsWith('多')) {
      tags.push('D'); // 4H突破盤整
    }
    if (ltf.maAlignment >= 0.4 && ltf.pullbackFromHigh >= 0.18 && ltf.pullbackFromHigh <= 0.65 && ltf.distAtr <= 1.2) {
      tags.push('E'); // 突破後回踩
    }
    if (ltf.hasLowerPin && ltf.maAlignment >= 0.25) {
      tags.push('F'); // 關鍵價位收針
    }
    if (ltf.spikeCount >= 1 && ltf.lastSpikeOffset >= 1 && ltf.lastSpikeOffset <= 20 && ltf.postSpikeReaction >= 0) {
      tags.push('G'); // 突兀量後回測
    }
    if (ltf.maAlignment >= 0.75 && htf && htf.maAlignment >= 0.6 && ltf.maSlopeScore >= 0.35) {
      tags.push('H'); // 趨勢延伸
    }
    if (ltf.distAtr >= 2.8) {
      tags.push('J'); // 過度延伸
    }
    if (ltf.maAlignment <= -0.5 || (ltf.distMa60Pct < -2.5 && ltf.structureScore <= -0.5)) {
      tags.push('K'); // 結構破壞
    }
    return tags.slice(0, 4);
  }

  /**
   * Compute weighted structural similarity (0..100%) between two feature vectors
   * with per-dimension explainable breakdown.
   * NOTE: Similarity reflects pre-anchor structure proximity ONLY, never win rate!
   */
  function compareFeatureVectors(featA, featB) {
    if (!featA?.vector || !featB?.vector) return null;
    let weightedSimSum = 0;
    let weightTotal = 0;
    const breakdown = [];

    for (const dim of FEATURE_META) {
      const a = Number(featA.vector[dim.key]);
      const b = Number(featB.vector[dim.key]);
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
      // Values lie in [-1, 1] or [0, 1]; max meaningful distance is 2 (for signed) or 1 (for unsigned)
      const isSigned = ['ma_alignment', 'ma_slope', 'dist_from_ma', 'post_spike_reaction', 'volatility_regime', 'mtf_consistency', 'structure_state'].includes(dim.key);
      const maxSpan = isSigned ? 2 : 1;
      const diff = Math.abs(a - b);
      const sim = clamp(1 - diff / maxSpan, 0, 1);
      weightedSimSum += sim * dim.weight;
      weightTotal += dim.weight;
      breakdown.push({
        key: dim.key,
        label: dim.label,
        a: round(a, 3),
        b: round(b, 3),
        similarityPct: Math.round(sim * 100),
      });
    }

    const scorePct = weightTotal > 0 ? Math.round((weightedSimSum / weightTotal) * 100) : 0;
    breakdown.sort((x, y) => y.similarityPct - x.similarityPct);
    return {
      scorePct,
      topMatches: breakdown.slice(0, 3),
      topDiffs: breakdown.slice(-2).reverse(),
      breakdown,
    };
  }

  function rankSimilarCases(targetFeature, allFeatures, limit) {
    if (!targetFeature?.vector || !Array.isArray(allFeatures)) return [];
    const results = [];
    for (const cand of allFeatures) {
      if (!cand || cand.case_id === targetFeature.case_id || !cand.vector) continue;
      const cmp = compareFeatureVectors(targetFeature, cand);
      if (!cmp) continue;
      results.push({
        case_id: cand.case_id,
        capture_id: cand.capture_id,
        symbol: cand.symbol,
        market: cand.market,
        as_of_utc: cand.as_of_utc,
        scorePct: cmp.scorePct,
        topMatches: cmp.topMatches,
        topDiffs: cmp.topDiffs,
        summary: cand.summary,
      });
    }
    results.sort((a, b) => b.scorePct - a.scorePct);
    return results.slice(0, limit || 10);
  }

  return {
    FEATURE_VERSION,
    FEATURE_META,
    extractCaseFeatures,
    compareFeatureVectors,
    rankSimilarCases,
  };
}));
