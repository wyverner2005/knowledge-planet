/* Pattern Lab V1 — Notion Bidirectional Linking & GPT / Gemini / Muse Contract Helper
 *
 * Rules:
 * - Strictly separates `/trade` (ACTUAL_TRADE -> TRADE_JOURNAL) vs `/trade like` (TRADE_LIKE -> TRADE_LIKE_GALLERY).
 * - NEVER duplicates raw OHLCV JSON or dynamic HTML inside Notion.
 * - Every case gets a unique deep link: pattern-lab/index.html#case=<case_id>.
 * - NEVER commits Notion API tokens or private Notion URLs into public GitHub.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./pattern-taxonomy.js'));
  } else {
    root.PatternLabNotion = factory(root.PatternLabTaxonomy);
  }
}(typeof self !== 'undefined' ? self : this, function (TAX) {
  'use strict';

  const DEFAULT_LIVE_BASE = 'https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone/pattern-lab/index.html';

  function getCanonicalCaseUrl(caseId) {
    if (typeof location !== 'undefined' && /^https?:/.test(location.protocol)) {
      const u = new URL(location.href);
      u.search = '';
      u.hash = `case=${encodeURIComponent(caseId)}`;
      return u.href;
    }
    return `${DEFAULT_LIVE_BASE}#case=${encodeURIComponent(caseId)}`;
  }

  /**
   * Build the clean, zero-duplication bidirectional link snippet to place in Notion.
   * Does NOT embed raw OHLCV JSON or dynamic HTML!
   */
  function buildNotionBacklinkBlock(meta) {
    const url = getCanonicalCaseUrl(meta.case_id);
    const targetLabel = meta.notion_target_type === 'TRADE_JOURNAL'
      ? '/trade（實際交易紀錄）'
      : meta.notion_target_type === 'TRADE_LIKE_GALLERY'
        ? '/trade like（喜歡的走勢｜未進場圖庫）'
        : 'Pattern Lab 研究紀錄';
    const primaryLabel = meta.primary_pattern ? TAX.getPatternLabel(meta.primary_pattern) : '待分類';
    return {
      url,
      linkText: '查看 Pattern Lab 動態走勢',
      markdown: `[查看 Pattern Lab 動態走勢](${url})`,
      structuredLines: [
        `查看 Pattern Lab 動態走勢：${url}`,
        `案例 ID：${meta.case_id}`,
        `標的 / 市場：${meta.symbol}（${meta.market} / ${meta.exchange}）`,
        `用途歸屬：${targetLabel}`,
        `主要型態：${primaryLabel}`,
      ].join('\n'),
    };
  }

  /**
   * Build a schema-compliant JSON payload for GPT / Gemini / Muse `/trade` or `/trade like` workflows.
   */
  function buildAgentCaseContract(meta, includeVolume = false) {
    return {
      schema_version: '1.0.0',
      record_type: 'pattern_lab_case_v1',
      case_id: meta.case_id,
      capture_id: meta.capture_id,
      source_type: meta.source_type || 'RS_SCANNER',
      symbol: meta.symbol,
      exchange: meta.exchange,
      market: meta.market,
      collect_reason: meta.collect_reason || '',
      pattern_types: meta.pattern_types || [],
      primary_pattern: meta.primary_pattern || '',
      traded: meta.traded,
      trade_result: meta.trade_result || '',
      max_r: meta.max_r,
      actual_r: meta.actual_r,
      notion_url: meta.notion_url || '',
      notion_target_type: meta.notion_target_type || '',
      ...(includeVolume ? {volume_events:meta.volume_events||[]} : {}),
      pattern_lab_url: getCanonicalCaseUrl(meta.case_id),
    };
  }

  /**
   * Validate a GPT / Gemini / Muse upsert payload before writing to Pattern Lab DB.
   */
  function validateAgentPayload(obj) {
    if (!obj || typeof obj !== 'object') {
      throw new Error('JSON 必須為物件');
    }
    if (obj.record_type !== 'pattern_lab_case_v1') {
      throw new Error('record_type 必須為 pattern_lab_case_v1');
    }
    if (!obj.case_id && !obj.capture_id) {
      throw new Error('必須提供 case_id 或 capture_id');
    }
    if (obj.source_type && !TAX.SOURCE_TYPES[obj.source_type]) {
      throw new Error('無效的 source_type：' + obj.source_type);
    }
    // Enforce strict /trade vs /trade like separation
    if (obj.source_type === 'TRADE' && obj.notion_target_type === 'TRADE_LIKE_GALLERY') {
      throw new Error('/trade 不可連結至「喜歡的走勢｜未進場圖庫」');
    }
    if (obj.source_type === 'TRADE_LIKE' && obj.notion_target_type === 'TRADE_JOURNAL') {
      throw new Error('/trade like 不可連結至「實際交易紀錄」');
    }
    if (obj.source_type === 'TRADE_LIKE' && obj.traded === true) {
      throw new Error('/trade like 為未進場走勢，traded 不可為 true');
    }
    if (obj.notion_url) {
      const valid = TAX.validateNotionUrl(obj.notion_url);
      if (valid === null) {
        throw new Error('notion_url 必須為有效的 https://app.notion.com 或 https://www.notion.so 網址');
      }
    }
    return true;
  }

  return {
    DEFAULT_LIVE_BASE,
    getCanonicalCaseUrl,
    buildNotionBacklinkBlock,
    buildAgentCaseContract,
    validateAgentPayload,
  };
}));

