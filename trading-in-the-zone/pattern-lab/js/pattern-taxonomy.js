/* Pattern Lab V1 — Taxonomy, Sources, Sync States & Pure Helpers (UMD) */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PatternLabTaxonomy = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SCHEMA_VERSION = '1.0.0';

  const PATTERN_CATEGORIES = Object.freeze([
    { code: 'A', name: '緩步等距上行', short: '緩步等距', group: 'trend', desc: '均線等距緩步墊高、低斜率有序推進、非垂直急拉' },
    { code: 'B', name: '層層堆疊', short: '層層堆疊', group: 'trend', desc: '沿均線逐階抬高底部與結構，呈現穩健階梯式堆疊' },
    { code: 'C', name: '均線有序擴張', short: '均線擴張', group: 'trend', desc: 'MA30/45/60 由糾結收斂轉為多頭有序發散展開' },
    { code: 'D', name: '4H突破盤整', short: '4H突破盤整', group: 'breakout', desc: '高週期突破整理區間上緣並以收盤站穩關鍵結構' },
    { code: 'E', name: '突破後回踩', short: '突破回踩', group: 'confirmation', desc: '突破後首度回測前高或均線支撐帶且未破壞結構' },
    { code: 'F', name: '關鍵價位收針', short: '關鍵收針', group: 'confirmation', desc: '回測關鍵價位或均線時留下明顯下影針並收回實體' },
    { code: 'G', name: '突兀量後回測', short: '突兀量回測', group: 'confirmation', desc: '出現突兀量（≥2.5×）表態後縮量回測不破關鍵支撐' },
    { code: 'H', name: '趨勢延伸', short: '趨勢延伸', group: 'trend', desc: '主趨勢確立後沿均線持續推進與結構延續' },
    { code: 'I', name: '假突破', short: '假突破', group: 'failure', desc: '突破關鍵價位後快速跌回原區間，屬於失敗樣本' },
    { code: 'J', name: '過度延伸', short: '過度延伸', group: 'risk', desc: '價格大幅乖離 MA30/60，追價風險偏高或動能透支' },
    { code: 'K', name: '結構破壞', short: '結構破壞', group: 'failure', desc: '收盤跌破 MA60 或關鍵結構低點，原多頭結構失效' },
    { code: 'L', name: '其他', short: '其他', group: 'other', desc: '尚未歸類或特殊觀察型態' },
  ]);

  // Separate low-timeframe research tags; never infer from legacy A–L or outcomes.
  const SHAPE30_CATEGORIES = Object.freeze([
    {code:'STAIR',name:'層層堆疊',desc:'突破前一平台後形成更高平台與回踩支撐，至少兩階獨立確認。'},
    {code:'STEADY',name:'緩步等距擴張',desc:'均線多頭、間距及斜率平穩，回踩淺且循序抬高。'},
    {code:'PLATFORM',name:'平台突破回踩',desc:'閉合K線突破水平平台，回踩守住平台後重新收復。'},
    {code:'VOLUME_RECLAIM',name:'突兀量收復',desc:'異常成交量區域回測，價位由下方收復並確認。'},
    {code:'REBASE',name:'急漲後再蓄力',desc:'急漲後形成新的整理區，尚未或已再次確認突破。'},
    {code:'FALSE_STAIR',name:'假階梯／結構破壞',desc:'疑似階梯未確認，或原有效支撐失守的反例；不等同實際虧損。'}
  ]);
  const SHAPE30_CODES = new Set(SHAPE30_CATEGORIES.map(c=>c.code));
  // Undefined = legacy omission; an explicit manual empty object = clear.
  function normalizeShape30(value) {
    if (value === undefined) return undefined;
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || value.version !== 1 || !['manual','pending'].includes(value.status)
        || !Array.isArray(value.tags) || value.tags.some(t=>!SHAPE30_CODES.has(t))
        || (value.status === 'pending' && !value.tags.length)
        || Object.keys(value).some(k=>!['version','status','tags'].includes(k))) {
      throw new Error('低週期形態格式不符，拒絕覆蓋');
    }
    return {version:1,status:value.status,tags:SHAPE30_CATEGORIES.map(c=>c.code).filter(c=>value.tags.includes(c))};
  }
  function shape30Matches(meta, filters) {
    if (!filters.size) return true;
    if (String(meta.low_tf).toLowerCase() !== '30m') return false;
    const v = normalizeShape30(meta.shape_30m);
    if (!v || !v.tags.length) return filters.has('UNCLASSIFIED');
    if (v.status === 'pending') return filters.has('PENDING');
    return v.tags.some(t=>filters.has(t));
  }

  function shapeField(meta) {
    const tf=String(meta?.low_tf||'').toLowerCase();
    return tf==='30m'?'shape_30m':tf==='1h'?'shape_1h':null;
  }
  function shapeMatches(meta, filters) {
    if (!filters.size) return true;
    const field=shapeField(meta);
    if (!field) return false;
    return shape30Matches({...meta,low_tf:'30m',shape_30m:meta[field]},filters);
  }
  function archiveTimeframeMatches(meta, tf) {
    return tf==='ALL' || String(meta?.low_tf||'').toLowerCase()===tf;
  }
  const PATTERN_MAP = Object.freeze(
    Object.fromEntries(PATTERN_CATEGORIES.map((c) => [c.code, c]))
  );

  const FAILURE_PATTERN_CODES = new Set(['I', 'K']);

  const SOURCE_TYPES = Object.freeze({
    RS_SCANNER: { code: 'RS_SCANNER', label: 'RS Scanner 收藏' },
    TRADE: { code: 'TRADE', label: '實際交易' },
    TRADE_LIKE: { code: 'TRADE_LIKE', label: '未進場' },
    HISTORY_IMPORT: { code: 'HISTORY_IMPORT', label: '歷史案例匯入' },
  });

  const NOTION_TARGET_TYPES = Object.freeze({
    TRADE_JOURNAL: { code: 'TRADE_JOURNAL', label: '實際交易紀錄' },
    TRADE_LIKE_GALLERY: { code: 'TRADE_LIKE_GALLERY', label: '未進場圖庫' },
  });

  const SYNC_STATUS = Object.freeze({
    LOCAL_ONLY: { code: 'LOCAL_ONLY', label: '本機已收藏', tone: 'neutral' },
    PENDING_SYNC: { code: 'PENDING_SYNC', label: '等待同步', tone: 'amber' },
    CLOUD_SYNCED: { code: 'CLOUD_SYNCED', label: '雲端已同步', tone: 'emerald' },
    SYNC_FAILED: { code: 'SYNC_FAILED', label: '同步失敗', tone: 'rose' },
  });

  const DATA_INTEGRITY = Object.freeze({
    DUAL_TF_WITH_1D_BG: { code: 'DUAL_TF_WITH_1D_BG', label: '1D＋雙週期精確閉合' },
    DUAL_TF_EXACT_CLOSE: { code: 'DUAL_TF_EXACT_CLOSE', label: '雙週期精確閉合' },
    STOCK_CONSERVATIVE_BOUND: { code: 'STOCK_CONSERVATIVE_BOUND', label: '股票保守可知時間' },
    LEGACY_STATIC_ONLY: { code: 'LEGACY_STATIC_ONLY', label: '舊圖庫靜態索引（無動態K線）' },
  });

  const TRADE_RESULTS = Object.freeze([
    { code: '', label: '未填寫' },
    { code: 'WIN', label: '獲利' },
    { code: 'LOSS', label: '虧損' },
    { code: 'BE', label: '保本' },
    { code: 'FAILED_SAMPLE', label: '失敗樣本（未交易）' },
  ]);

  const BUCKETS = Object.freeze([
    { code: 'all', label: '收藏走勢' },
    { code: 'super_move', label: '超級大單' },
    { code: 'actual_trade', label: '實際交易' },
    { code: 'untraded', label: '未進場' },
    { code: 'failure_sample', label: '失敗樣本' },
    { code: 'needs_triage', label: '待整理' },
  ]);

  function normalizePatternCodes(input) {
    if (!Array.isArray(input)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of input) {
      const code = normalizeSinglePatternCode(raw);
      if (code && !seen.has(code)) {
        seen.add(code);
        out.push(code);
      }
    }
    return out;
  }

  function normalizeSinglePatternCode(raw) {
    if (!raw) return null;
    const s = String(raw).trim();
    if (PATTERN_MAP[s.toUpperCase()]) return s.toUpperCase();
    const prefix = s.match(/^([A-L])[\s._\-:：]/i);
    if (prefix && PATTERN_MAP[prefix[1].toUpperCase()]) return prefix[1].toUpperCase();
    // Friendly Chinese alias matching for GPT / legacy imports
    if (/緩步|等距/.test(s)) return 'A';
    if (/堆疊/.test(s)) return 'B';
    if (/均線.*擴張|有序擴張|收斂轉發散/.test(s)) return 'C';
    if (/4H.*突破|突破盤整/.test(s)) return 'D';
    if (/回踩|回測支撐/.test(s)) return 'E';
    if (/收針/.test(s)) return 'F';
    if (/突兀量/.test(s)) return 'G';
    if (/趨勢延伸|結構延續/.test(s)) return 'H';
    if (/假突破/.test(s)) return 'I';
    if (/過度延伸|乖離/.test(s)) return 'J';
    if (/結構破壞|失效/.test(s)) return 'K';
    if (/其他/.test(s)) return 'L';
    return null;
  }

  function getPatternLabel(code, shortMode) {
    const item = PATTERN_MAP[code];
    if (!item) return '';
    return shortMode ? item.short : `${item.code}. ${item.name}`;
  }

  function validateNotionUrl(url) {
    if (url === null || url === undefined || String(url).trim() === '') return '';
    const trimmed = String(url).trim();
    try {
      const u = new URL(trimmed);
      if (u.protocol !== 'https:') return null;
      const host = u.hostname.toLowerCase();
      const allowed = host === 'app.notion.com' || host === 'www.notion.so' || host === 'notion.so' || host.endsWith('.notion.site');
      if (!allowed || u.username || u.password) return null;
      return u.href;
    } catch {
      return null;
    }
  }

  function formatTaiwanDate(msOrIso) {
    const ms = typeof msOrIso === 'number' ? msOrIso : Date.parse(msOrIso);
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms + 8 * 3600000);
    return d.toISOString().slice(0, 10);
  }

  function formatTaiwanDateTime(msOrIso) {
    const ms = typeof msOrIso === 'number' ? msOrIso : Date.parse(msOrIso);
    if (!Number.isFinite(ms)) return '';
    return new Intl.DateTimeFormat('zh-TW', {
      timeZone: 'Asia/Taipei',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(ms);
  }

  function formatCompactDate(msOrIso) {
    const s = formatTaiwanDate(msOrIso);
    return s ? s.slice(2).replace(/-/g, '/') : '';
  }

  /**
   * Deterministic stable case_id from capture_id + symbol + anchor/start date.
   * Ensures every capture has a permanent unique URL: pattern-lab/index.html#case=<case_id>
   */
  function buildStableCaseId(record) {
    if (!record) return '';
    const cid = String(record.capture_id || '').trim();
    const sym = String(record.symbol || record.instrument_id || 'CASE')
      .replace(/^BINANCE:/i, '')
      .replace(/\.P$/i, '')
      .replace(/[^A-Za-z0-9]/g, '')
      .toUpperCase()
      .slice(0, 16) || 'CASE';
    const refTime = record.range_start_utc || record.anchor_utc || record.captured_at_utc || '';
    const dateStr = formatTaiwanDate(refTime).replace(/-/g, '') || '00000000';
    const shortHash = cid ? cid.slice(0, 8).toLowerCase() : '00000000';
    return `PL-${dateStr}-${sym}-${shortHash}`;
  }

  function buildCaseUrl(caseId, baseHref) {
    const id = encodeURIComponent(String(caseId || ''));
    if (baseHref) {
      try {
        const u = new URL(baseHref);
        u.hash = `case=${id}`;
        return u.href;
      } catch {}
    }
    return `./index.html#case=${id}`;
  }

  function computeDataIntegrity(record) {
    if (!record) return 'LEGACY_STATIC_ONLY';
    if (record.is_legacy_static || (!record.frozen && !record.has_ohlcv)) return 'LEGACY_STATIC_ONLY';
    if (record.market === 'CRYPTO') {
      return (record.background && Array.isArray(record.background.bars) && record.background.bars.length) || record.has_daily_background
        ? 'DUAL_TF_WITH_1D_BG'
        : 'DUAL_TF_EXACT_CLOSE';
    }
    return 'STOCK_CONSERVATIVE_BOUND';
  }

  function inferSourceType(record) {
    if (!record) return 'RS_SCANNER';
    if (record.source_type && SOURCE_TYPES[record.source_type]) return record.source_type;
    if (record.legacy_case_id || record.source === 'BINANCE_FAPI_HISTORICAL_REST' || record.is_legacy_static) {
      return 'HISTORY_IMPORT';
    }
    return 'RS_SCANNER';
  }

  const EXECUTION_ENVIRONMENTS = Object.freeze({
    DESKTOP: { code: 'DESKTOP', label: '電腦前' },
    MOBILE_AWAY: { code: 'MOBILE_AWAY', label: '戶外（手機）' },
    OTHER: { code: 'OTHER', label: '其他' },
  });

  function getExecutionEnvLabel(code) {
    if (!code) return '未填寫';
    return EXECUTION_ENVIRONMENTS[code]?.label || String(code);
  }

  function isFailureSampleCase(meta) {
    if (!meta) return false;
    if (typeof meta.is_failure_sample === 'boolean') return meta.is_failure_sample;
    const patterns = Array.isArray(meta.pattern_types) ? meta.pattern_types : [];
    return meta.trade_result === 'FAILED_SAMPLE' || patterns.some((p) => FAILURE_PATTERN_CODES.has(p));
  }

  function isOrdinaryLossCase(meta) {
    if (!meta) return false;
    return meta.trade_result === 'LOSS' && !isFailureSampleCase(meta);
  }

  function computeEnvironmentAndFailureStats(cases) {
    const list = Array.isArray(cases) ? cases : [];
    const envOrder = ['DESKTOP', 'MOBILE_AWAY', 'OTHER', 'UNSET'];
    const buckets = Object.fromEntries(envOrder.map((code) => [code, {
      code,
      label: code === 'UNSET' ? '未填寫' : EXECUTION_ENVIRONMENTS[code].label,
      total: 0,
      trades: 0,
      wins: 0,
      ordinary_losses: 0,
      failure_samples: 0,
      total_r: 0,
      r_count: 0,
      avg_r: null,
      sop_sum: 0,
      sop_count: 0,
      avg_sop: null,
    }]));

    let totalTrades = 0;
    let totalWins = 0;
    let totalOrdinaryLosses = 0;
    let totalFailureSamples = 0;

    for (const c of list) {
      if (!c) continue;
      const isTrade = c.traded === true || c.source_type === 'TRADE' || c.notion_target_type === 'TRADE_JOURNAL';
      const isFail = isFailureSampleCase(c);
      const isOrdLoss = isOrdinaryLossCase(c);
      const isWin = c.trade_result === 'WIN';
      if (isTrade) totalTrades++;
      if (isWin) totalWins++;
      if (isOrdLoss) totalOrdinaryLosses++;
      if (isFail) totalFailureSamples++;

      // Environment stats focus on actual trades or cases that explicitly specify execution_environment
      const envCode = EXECUTION_ENVIRONMENTS[c.execution_environment] ? c.execution_environment : 'UNSET';
      const b = buckets[envCode];
      b.total++;
      if (isTrade) b.trades++;
      if (isWin) b.wins++;
      if (isOrdLoss) b.ordinary_losses++;
      if (isFail) b.failure_samples++;
      if (typeof c.actual_r === 'number' && Number.isFinite(c.actual_r)) {
        b.total_r += c.actual_r;
        b.r_count++;
      }
      if (typeof c.sop_score === 'number' && Number.isFinite(c.sop_score)) {
        b.sop_sum += c.sop_score;
        b.sop_count++;
      }
    }

    const by_environment = envOrder.map((code) => {
      const b = buckets[code];
      b.total_r = b.r_count ? Math.round(b.total_r * 100000) / 100000 : 0;
      b.avg_r = b.r_count ? Math.round((b.total_r / b.r_count) * 1000) / 1000 : null;
      b.avg_sop = b.sop_count ? Math.round((b.sop_sum / b.sop_count) * 100) / 100 : null;
      return b;
    });

    return {
      total_cases: list.length,
      total_trades: totalTrades,
      total_wins: totalWins,
      total_ordinary_losses: totalOrdinaryLosses,
      total_failure_samples: totalFailureSamples,
      by_environment,
    };
  }

  /**
   * Honest bucket matching. Never classifies a collected pattern as a winning trade!
   */
  function matchesBucket(meta, bucket) {
    if (!meta) return false;
    if (!bucket || bucket === 'all') return true;
    const patterns = Array.isArray(meta.pattern_types) ? meta.pattern_types : [];
    const isTrade = meta.traded === true || meta.source_type === 'TRADE' || meta.notion_target_type === 'TRADE_JOURNAL';
    const isFailure = typeof meta.is_failure_sample === 'boolean' ? meta.is_failure_sample : (meta.trade_result === 'LOSS' || meta.trade_result === 'FAILED_SAMPLE' || patterns.some((p) => FAILURE_PATTERN_CODES.has(p)));
    const isTriage = meta.triage_done === false || (meta.triage_done !== true && patterns.length === 0);

    if (bucket === 'super_move') return meta.super_move === true;
    if (bucket === 'actual_trade') return isTrade;
    if (bucket === 'untraded') return !isTrade && (meta.traded === false || meta.source_type === 'TRADE_LIKE' || meta.notion_target_type === 'TRADE_LIKE_GALLERY');
    if (bucket === 'failure_sample') return isFailure;
    if (bucket === 'needs_triage') return isTriage;
    return true;
  }

  return {
    SCHEMA_VERSION,
    PATTERN_CATEGORIES,
    SHAPE30_CATEGORIES, normalizeShape30, shape30Matches, shapeField, shapeMatches, archiveTimeframeMatches,
    PATTERN_MAP,
    FAILURE_PATTERN_CODES,
    SOURCE_TYPES,
    NOTION_TARGET_TYPES,
    SYNC_STATUS,
    DATA_INTEGRITY,
    TRADE_RESULTS,
    EXECUTION_ENVIRONMENTS,
    BUCKETS,
    normalizePatternCodes,
    normalizeSinglePatternCode,
    getPatternLabel,
    getExecutionEnvLabel,
    isFailureSampleCase,
    isOrdinaryLossCase,
    computeEnvironmentAndFailureStats,
    validateNotionUrl,
    formatTaiwanDate,
    formatTaiwanDateTime,
    formatCompactDate,
    buildStableCaseId,
    buildCaseUrl,
    computeDataIntegrity,
    inferSourceType,
    matchesBucket,
  };
}));


