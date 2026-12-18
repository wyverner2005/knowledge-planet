/* RS Scanner V2.2 — Precursor Pattern Library Replay Core (Browser + Node.js UMD)
 * Guarantees:
 * - Reuses EXACT computeMA() formula from rs_30m_4h_1d.html (SMA/EMA 30/45/60).
 * - Strict anti-lookahead dual-timeframe slicing: BOTH high_tf and low_tf share ONE asOfMs cutoff.
 * - Any candle with closeTime > asOfMs (future or unclosed) is excluded before MA, scale, or level math.
 * - Blind test mode hides outcome_status, MFE/MAE, Stage 4, subsequent grades, and failure/success tags
 *   until explicitly revealed by the user.
 * - Neutral multi-analyst key-level comparison (MUSE_ORIGINAL / MUSE_INDEPENDENT / ASTRA / USER_MANUAL).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.RSPatternReplayCore = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const STAGE_LABELS_ZH = {
    STAGE_1_EMERGING: 'Stage 1 · 行情萌芽',
    STAGE_2_BREAKOUT: 'Stage 2 · 突破定位',
    STAGE_3_CONFIRMATION: 'Stage 3 · 低週期確認',
    STAGE_4_OUTCOME: 'Stage 4 · 後續結果',
  };

  const OUTCOME_BADGE = {
    CONTINUED: { label: '結構延續', bucket: 'success', cls: 'bg-[#48B896]/20 text-[#48B896] border-[#48B896]/55' },
    CONFIRMED: { label: '結構確認', bucket: 'success', cls: 'bg-[#659BCE]/20 text-[#659BCE] border-[#659BCE]/55' },
    PENDING: { label: '追蹤中', bucket: 'tracking', cls: 'bg-[#D9AD58]/15 text-[#D9AD58] border-[#D9AD58]/50' },
    INVALIDATED: { label: '結構失效', bucket: 'failure', cls: 'bg-[#D16B6B]/20 text-[#D16B6B] border-[#D16B6B]/55' },
    NOT_CONFIRMED: { label: 'B級未能確認', bucket: 'failure', cls: 'bg-[#A394CE]/15 text-[#A394CE] border-[#A394CE]/50' },
    INSUFFICIENT_DATA: { label: '資料不足', bucket: 'tracking', cls: 'bg-[#8B929C]/20 text-[#A0ADBC] border-[#8B929C]/45' },
  };

  const DATA_SOURCE_BADGE = {
    ORIGINAL_SCAN: { label: '原始掃描紀錄', cls: 'bg-[#48B896]/15 text-[#48B896] border-[#48B896]/40' },
    RECONSTRUCTED_HISTORY: { label: '歷史行情重建', cls: 'bg-[#659BCE]/15 text-[#659BCE] border-[#659BCE]/40' },
    INSUFFICIENT_DATA: { label: '資料不足', cls: 'bg-[#8B929C]/20 text-[#A0ADBC] border-[#8B929C]/40' },
    SAMPLE_TEST_DATA: { label: '🧪 測試樣本（非實盤）', cls: 'bg-[#D9AD58]/20 text-[#D9AD58] border-[#D9AD58]/55' },
  };

  const ANALYST_STYLES = {
    MUSE_ORIGINAL: { label: '原始 Muse 判讀', color: '#48B896', dash: [5, 3] },
    RULE_ENGINE: { label: '規則引擎基準', color: '#659BCE', dash: [4, 4] },
    MUSE_INDEPENDENT: { label: 'Muse 獨立覆盤', color: '#A394CE', dash: [6, 3] },
    ASTRA: { label: 'Astra 獨立判讀', color: '#D9AD58', dash: [2, 3] },
    USER_MANUAL: { label: '使用者人工標記', color: '#F472B6', dash: [] },
  };

  const KEY_LEVEL_FIELDS = [
    { key: 'consolidation_high', label: '盤整上緣' },
    { key: 'breakout_level', label: '突破關鍵價位' },
    { key: 'retest_support', label: '回測支撐' },
    { key: 'ltf_confirm_price', label: '低週期確認點' },
    { key: 'invalidation_level', label: '結構破壞點' },
  ];

  // EXACT computeMA() from rs_30m_4h_1d.html (never build an incompatible calculation!)
  function computeMA(values, period, type) {
    const maType = type || 'SMA';
    const out = new Array(values.length).fill(null);
    if (values.length < period || period <= 0) return out;
    if (maType === 'EMA') {
      const k = 2 / (period + 1);
      let sum = 0;
      for (let i = 0; i < period; i++) sum += values[i];
      let ema = sum / period;
      out[period - 1] = ema;
      for (let i = period; i < values.length; i++) {
        ema = values[i] * k + ema * (1 - k);
        out[i] = ema;
      }
    } else {
      let sum = 0;
      for (let i = 0; i < values.length; i++) {
        sum += values[i];
        if (i >= period) sum -= values[i - period];
        if (i >= period - 1) out[i] = sum / period;
      }
    }
    return out;
  }

  function computeSuddenVolumeFlags(candles, mult1, mult2) {
    const m1 = mult1 || 2.5;
    const m2 = mult2 || 5.0;
    return candles.map((c, i) => {
      if (i === 0) return { level: 0, ratio: 0 };
      const prevVol = candles[i - 1].volume;
      if (!prevVol || prevVol <= 0) return { level: 0, ratio: 0 };
      const ratio = c.volume / prevVol;
      if (ratio >= m2) return { level: 2, ratio };
      if (ratio >= m1) return { level: 1, ratio };
      return { level: 0, ratio };
    });
  }

  /**
   * STRICT Anti-Lookahead Dual-Timeframe Slicer.
   * Both highCandles and lowCandles are filtered strictly to closeTime <= asOfMs.
   * Indicators (MA30/45/60) and Y-axis bounds are computed ONLY from the sliced bars.
   */
  function sliceCandlesStrictAsOf(candles, asOfMs) {
    if (!Array.isArray(candles) || !Number.isFinite(asOfMs)) return [];
    const out = [];
    for (let i = 0; i < candles.length; i++) {
      const c = candles[i];
      const closeMs = Number(c.closeTime != null ? c.closeTime : c.time);
      if (Number.isFinite(closeMs) && closeMs <= asOfMs) {
        out.push(c);
      }
    }
    return out;
  }

  function sliceDualTimeframeAsOf(highCandles, lowCandles, asOfMs, maType, visibleBars) {
    const type = maType || 'SMA';
    const vis = visibleBars || 90;
    const highClosed = sliceCandlesStrictAsOf(highCandles, asOfMs);
    const lowClosed = sliceCandlesStrictAsOf(lowCandles, asOfMs);

    function computeStats(arr) {
      const closes = arr.map(c => Number(c.close));
      const ma30 = computeMA(closes, 30, type);
      const ma45 = computeMA(closes, 45, type);
      const ma60 = computeMA(closes, 60, type);
      const start = Math.max(0, arr.length - vis);
      const visArr = arr.slice(start);
      let minP = Infinity, maxP = -Infinity;
      for (let i = 0; i < visArr.length; i++) {
        const gIdx = start + i;
        if (visArr[i].low < minP) minP = visArr[i].low;
        if (visArr[i].high > maxP) maxP = visArr[i].high;
        [ma30[gIdx], ma45[gIdx], ma60[gIdx]].forEach(m => {
          if (m != null) {
            if (m < minP) minP = m;
            if (m > maxP) maxP = m;
          }
        });
      }
      return {
        candles: arr,
        visibleCount: visArr.length,
        ma30, ma45, ma60,
        lastCloseTime: arr.length ? Number(arr[arr.length - 1].closeTime || arr[arr.length - 1].time) : null,
        minPriceAsOf: Number.isFinite(minP) ? minP : null,
        maxPriceAsOf: Number.isFinite(maxP) ? maxP : null,
        sufficientWarmup: arr.length >= 60,
      };
    }

    return {
      asOfMs,
      high: computeStats(highClosed),
      low: computeStats(lowClosed),
    };
  }

  /**
   * Build sorted unique step timestamps for bar-by-bar replay.
   * When blindMode && !revealed, caps timeline strictly at the latest PRECURSOR/MILESTONE cutoff
   * (Stage 3 or Stage 2) so future outcome candles NEVER appear until revealed!
   */
  function buildReplayTimeline(detail, blindMode, revealed) {
    const lowC = (detail && detail.lowCandles) || [];
    const highC = (detail && detail.highCandles) || [];
    const baseSeries = lowC.length ? lowC : highC;
    if (!baseSeries.length) return [];

    // Minimum warmup cutoff so early step always has >= 60 bars if possible
    const snaps = (detail && detail.snapshots) || [];
    const s1 = snaps.find(s => s.stage === 'STAGE_1_EMERGING') || snaps[0];
    const s3 = snaps.find(s => s.stage === 'STAGE_3_CONFIRMATION') || snaps.find(s => s.stage === 'STAGE_2_BREAKOUT') || s1;

    const minMs = s1 ? Date.parse(s1.as_of_time) - (24 * 3600 * 1000) : 0;
    const maxBlindMs = (blindMode && !revealed && s3) ? Date.parse(s3.as_of_time) : Infinity;

    const times = [];
    for (let i = 0; i < baseSeries.length; i++) {
      const ct = Number(baseSeries[i].closeTime || baseSeries[i].time);
      if (ct < minMs && i < Math.max(0, baseSeries.length - 40)) continue;
      if (ct > maxBlindMs) continue;
      times.push(ct);
    }
    if (!times.length && baseSeries.length) {
      const cap = Math.min(baseSeries.length, 65);
      times.push(Number(baseSeries[cap - 1].closeTime || baseSeries[cap - 1].time));
    }
    return times;
  }

  const OUTCOME_REVEALING_TAGS = new Set([
    'I_FALSE_BREAKOUT',
    'J_STRUCTURE_BREAKDOWN',
    'K_B_GRADE_UNCONFIRMED',
  ]);

  /**
   * Blind Mode Filter (Section 8):
   * Hides outcome_status, MFE/MAE, subsequent grades, Stage 4, and outcome-revealing tags
   * until the user explicitly reveals the case.
   */
  function getBlindModeView(caseObj, detail, blindMode, revealed) {
    const hide = !!(blindMode && !revealed);
    if (!hide) {
      return {
        hidden: false,
        outcomeStatus: caseObj.outcome_status,
        outcome: caseObj.outcome || null,
        visibleTags: caseObj.pattern_tags || [],
        visibleSnapshots: (detail && detail.snapshots) || caseObj.snapshots_meta || [],
        visibleAnalyses: (detail && detail.analyses) || caseObj.analyses_summary || [],
        gradeDisplay: caseObj.b_to_s_upgraded ? 'B → S' : (caseObj.original_grade ? `${caseObj.original_grade}級` : '歷史'),
      };
    }
    const snaps = ((detail && detail.snapshots) || caseObj.snapshots_meta || [])
      .filter(s => s.stage !== 'STAGE_4_OUTCOME');
    const visibleTags = (caseObj.pattern_tags || []).filter(t => !OUTCOME_REVEALING_TAGS.has(t) && t !== 'E_B_TO_S_UPGRADE');
    return {
      hidden: true,
      outcomeStatus: 'BLIND_HIDDEN',
      outcome: null,
      visibleTags,
      visibleSnapshots: snaps,
      visibleAnalyses: [], // Hide post-hoc analyst conclusions until revealed
      gradeDisplay: caseObj.original_grade ? `${caseObj.original_grade}級（盲測）` : '盲測中',
    };
  }

  /**
   * Neutral Key-Level Comparison Table (Section 12).
   * Compares MUSE_ORIGINAL, MUSE_INDEPENDENT, ASTRA, and USER_MANUAL without declaring any side wrong.
   */
  function buildKeyLevelComparisonRows(analyses, userManualLevels) {
    const byAnalyst = {};
    (analyses || []).forEach(a => {
      if (a && a.analyst && a.key_levels) byAnalyst[a.analyst] = a.key_levels;
    });
    if (userManualLevels && typeof userManualLevels === 'object') {
      byAnalyst.USER_MANUAL = userManualLevels;
    }

    const activeAnalysts = ['MUSE_ORIGINAL', 'MUSE_INDEPENDENT', 'ASTRA', 'USER_MANUAL']
      .filter(k => byAnalyst[k] && Object.keys(byAnalyst[k]).length > 0);
    if (!activeAnalysts.length && byAnalyst.RULE_ENGINE) activeAnalysts.push('RULE_ENGINE');

    const rows = KEY_LEVEL_FIELDS.map(f => {
      const values = {};
      const nums = [];
      activeAnalysts.forEach(a => {
        const v = byAnalyst[a] ? byAnalyst[a][f.key] : null;
        if (typeof v === 'number' && Number.isFinite(v)) {
          values[a] = v;
          nums.push(v);
        } else {
          values[a] = null;
        }
      });
      let spreadPct = null;
      if (nums.length >= 2) {
        const minV = Math.min(...nums);
        const maxV = Math.max(...nums);
        if (minV > 0) spreadPct = Math.round(((maxV - minV) / minV) * 10000) / 100;
      }
      return { key: f.key, label: f.label, values, spreadPct };
    });

    return { analysts: activeAnalysts, rows };
  }

  function matchesMainTab(caseObj, mainTab, bookmarkedSet) {
    if (mainTab === 'ALL') return true;
    if (mainTab === 'bookmarks') return !!(bookmarkedSet && bookmarkedSet.has(caseObj.case_id));
    if (mainTab === 'success') return ['CONFIRMED', 'CONTINUED'].includes(caseObj.outcome_status);
    if (mainTab === 'failure') return ['INVALIDATED', 'NOT_CONFIRMED'].includes(caseObj.outcome_status);
    if (mainTab === 'tracking') return ['PENDING', 'INSUFFICIENT_DATA'].includes(caseObj.outcome_status);
    return true;
  }

  return {
    STAGE_LABELS_ZH,
    OUTCOME_BADGE,
    DATA_SOURCE_BADGE,
    ANALYST_STYLES,
    KEY_LEVEL_FIELDS,
    computeMA,
    computeSuddenVolumeFlags,
    sliceCandlesStrictAsOf,
    sliceDualTimeframeAsOf,
    buildReplayTimeline,
    getBlindModeView,
    buildKeyLevelComparisonRows,
    matchesMainTab,
  };
}));
