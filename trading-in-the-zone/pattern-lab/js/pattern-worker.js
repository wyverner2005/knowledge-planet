/* Pattern Lab V1 — Web Worker for off-thread feature extraction & similarity ranking */
'use strict';

importScripts(
  '../../rs-scanner-v2/pattern_replay_core.js',
  '../../rs-scanner-v2/market_structure.js',
  './pattern-features.js'
);

self.onmessage = function (ev) {
  const msg = ev.data || {};
  const { id, action, payload } = msg;
  try {
    if (action === 'EXTRACT_FEATURES') {
      const feat = self.PatternLabFeatures.extractCaseFeatures(
        payload.capture,
        payload.caseId,
        payload.options
      );
      self.postMessage({ id, ok: true, result: feat });
      return;
    }
    if (action === 'RANK_SIMILAR') {
      const ranked = self.PatternLabFeatures.rankSimilarCases(
        payload.targetFeature,
        payload.allFeatures,
        payload.limit
      );
      self.postMessage({ id, ok: true, result: ranked });
      return;
    }
    throw new Error('Unknown worker action: ' + action);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
  }
};
