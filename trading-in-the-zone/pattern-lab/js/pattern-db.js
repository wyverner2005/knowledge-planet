/* Pattern Lab V1 — Scalable IndexedDB Repository & Shared RS Scanner Store
 *
 * Storage Architecture (designed for 10,000+ cases):
 * 1. Reuses existing RS Scanner IndexedDB `rs_dynamic_patterns_v1` (store: `captures`, keyPath: `capture_id`)
 *    WITHOUT clearing, rebuilding, upgrading, or altering its schema or existing captures.
 * 2. Companion IndexedDB `pattern_lab_v1` stores:
 *    - `case_index`  (lightweight metadata ONLY, zero OHLCV blobs; fast paging/filtering)
 *    - `thumbnails`  (cached dataURL/Blob chart bitmaps keyed by `${case_id}:${mode}`)
 *    - `features`    (anchor-only quantitative feature vectors for similarity search)
 *    - `legacy_cases`(static legacy reference records, strictly kept distinct from OHLCV captures)
 *    - `sync_log`    (local audit trail of sync & import operations)
 * 3. On-demand OHLCV loading: individual capture OHLCV is read by `capture_id` ONLY when opening
 *    case detail, generating a thumbnail, computing features, or exporting.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./pattern-taxonomy.js'),
      require('../../rs-scanner-v2/dynamic-pattern-capture.js'), require('./pattern-volume.js')
    );
  } else {
    root.PatternLabDB = factory(root.PatternLabTaxonomy, root.RSDynamicPattern, root.PatternLabVolume);
  }
}(typeof self !== 'undefined' ? self : this, function (TAX, DP, VOL) {
  'use strict';

  const SHARED_CAPTURE_DB = 'rs_dynamic_patterns_v1';
  const SHARED_CAPTURE_STORE = 'captures';
  const LAB_DB = 'pattern_lab_v1';
  const LAB_DB_VERSION = 1;
  const BACKUP_DB = 'pattern_lab_backups_v1';
  const BACKUP_DB_VERSION = 1;

  function openSharedCaptureDB() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('瀏覽器不支援 IndexedDB'));
        return;
      }
      const req = indexedDB.open(SHARED_CAPTURE_DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(SHARED_CAPTURE_STORE)) {
          req.result.createObjectStore(SHARED_CAPTURE_STORE, { keyPath: 'capture_id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('無法開啟共享走勢資料庫'));
    });
  }

  function openLabDB() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('瀏覽器不支援 IndexedDB'));
        return;
      }
      const req = indexedDB.open(LAB_DB, LAB_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('case_index')) {
          const s = db.createObjectStore('case_index', { keyPath: 'case_id' });
          s.createIndex('by_capture_id', 'capture_id', { unique: false });
          s.createIndex('by_symbol', 'symbol', { unique: false });
          s.createIndex('by_market', 'market', { unique: false });
          s.createIndex('by_collected_date', 'collected_date', { unique: false });
          s.createIndex('by_sync_status', 'sync_status', { unique: false });
        }
        if (!db.objectStoreNames.contains('thumbnails')) {
          db.createObjectStore('thumbnails', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('features')) {
          db.createObjectStore('features', { keyPath: 'case_id' });
        }
        if (!db.objectStoreNames.contains('legacy_cases')) {
          db.createObjectStore('legacy_cases', { keyPath: 'case_id' });
        }
        if (!db.objectStoreNames.contains('sync_log')) {
          db.createObjectStore('sync_log', { keyPath: 'id', autoIncrement: true });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('無法開啟 Pattern Lab 資料庫'));
    });
  }

  function openBackupDB() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('瀏覽器不支援 IndexedDB'));
        return;
      }
      const req = indexedDB.open(BACKUP_DB, BACKUP_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('backups')) {
          db.createObjectStore('backups', { keyPath: 'backup_id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('無法開啟 Pattern Lab 備份資料庫'));
    });
  }

  function defaultChannelSync() {
    return { status: 'LOCAL_ONLY', error: '', owner_uid: '', file_id: '', doc_id: '', revision: '', synced_at: '' };
  }

  function normalizeChannelSync(ch, legacyFallback) {
    const base = defaultChannelSync();
    if (ch && typeof ch === 'object') {
      return {
        status: TAX.SYNC_STATUS[ch.status] ? ch.status : 'LOCAL_ONLY',
        error: String(ch.error || ''),
        owner_uid: String(ch.owner_uid || ''),
        file_id: String(ch.file_id || ''),
        doc_id: String(ch.doc_id || ''),
        revision: String(ch.revision || ''),
        synced_at: String(ch.synced_at || ''),
      };
    }
    if (legacyFallback && typeof legacyFallback === 'object') {
      return {
        ...base,
        status: TAX.SYNC_STATUS[legacyFallback.status] ? legacyFallback.status : 'LOCAL_ONLY',
        error: String(legacyFallback.error || ''),
        file_id: String(legacyFallback.file_id || ''),
        revision: String(legacyFallback.revision || ''),
        synced_at: String(legacyFallback.synced_at || ''),
      };
    }
    return base;
  }

  function deriveCompositeSync(meta) {
    const fb = normalizeChannelSync(meta.firebase_sync);
    const dr = normalizeChannelSync(meta.drive_sync);
    const errors = [];
    if (fb.status === 'SYNC_FAILED' && fb.error) errors.push('[帳號同步] ' + fb.error);
    if (dr.status === 'SYNC_FAILED' && dr.error) errors.push('[Drive 同步] ' + dr.error);
    if (fb.status === 'SYNC_FAILED' || dr.status === 'SYNC_FAILED') {
      return { sync_status: 'SYNC_FAILED', sync_error: errors.join('；') || meta.sync_error || '同步失敗' };
    }
    if (fb.status === 'PENDING_SYNC' || dr.status === 'PENDING_SYNC') {
      const pendingMsg = fb.status === 'PENDING_SYNC' ? fb.error : dr.error;
      return { sync_status: 'PENDING_SYNC', sync_error: pendingMsg || '' };
    }
    if (fb.status === 'CLOUD_SYNCED' || dr.status === 'CLOUD_SYNCED') {
      return { sync_status: 'CLOUD_SYNCED', sync_error: '' };
    }
    return { sync_status: 'LOCAL_ONLY', sync_error: '' };
  }

  function idbReq(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('資料庫寫入失敗'));
      tx.onabort = () => reject(tx.error || new Error('資料庫交易中止'));
    });
  }

  // --- Case deletion tombstones (anti-resurrection) ---
  // Stored in localStorage (NOT a new IndexedDB store) so pattern_lab_v1 stays
  // at schema v1 and older cached builds can still open the database.
  // Shape: { [capture_id]: { capture_id, case_id, deleted_at, device_id,
  //          pending_cloud, owner_uid, payload_doc_id, chunk_count } }
  const TOMBSTONE_KEY = 'pattern_lab_tombstones_v1';

  function loadTombstones() {
    try {
      if (typeof localStorage === 'undefined') return {};
      const raw = localStorage.getItem(TOMBSTONE_KEY);
      const obj = raw ? JSON.parse(raw) : {};
      return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
    } catch (_) {
      return {};
    }
  }

  function saveTombstones(map) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(TOMBSTONE_KEY, JSON.stringify(map || {}));
      }
    } catch (_) {}
  }

  function listTombstones() {
    return loadTombstones();
  }

  function getTombstone(captureId) {
    if (!captureId) return null;
    return loadTombstones()[captureId] || null;
  }

  function isTombstoned(captureId) {
    return !!getTombstone(captureId);
  }

  function isCaseTombstoned(caseId) {
    if (!caseId) return false;
    return Object.values(loadTombstones()).some((t) => t && t.case_id === caseId);
  }

  function recordTombstone(tombstone) {
    if (!tombstone || !tombstone.capture_id) return null;
    const map = loadTombstones();
    const prev = map[tombstone.capture_id] || {};
    const next = {
      capture_id: tombstone.capture_id,
      case_id: tombstone.case_id || prev.case_id || '',
      deleted_at: prev.deleted_at || tombstone.deleted_at || new Date().toISOString(),
      device_id: tombstone.device_id || prev.device_id || '',
      // Once cloud-applied it stays applied; a fresh local delete re-pends only
      // when the caller explicitly says the cloud side is not yet updated.
      pending_cloud: tombstone.pending_cloud !== undefined
        ? !!tombstone.pending_cloud
        : !!prev.pending_cloud,
      owner_uid: tombstone.owner_uid || prev.owner_uid || '',
      payload_doc_id: tombstone.payload_doc_id || prev.payload_doc_id || '',
      chunk_count: Number(tombstone.chunk_count || prev.chunk_count || 0) || 0,
    };
    map[tombstone.capture_id] = next;
    saveTombstones(map);
    return next;
  }

  function markTombstoneCloudApplied(captureId) {
    const map = loadTombstones();
    if (map[captureId]) {
      map[captureId] = { ...map[captureId], pending_cloud: false };
      saveTombstones(map);
    }
    return map[captureId] || null;
  }

  // Delete every local active record for one case. Tombstone recording is the
  // caller's job and must happen BEFORE this runs, so a crash mid-delete still
  // blocks resurrection via syncFromSharedCaptures / import / sync pull.
  async function deleteLocalCaseRecords(caseId, captureId) {
    const labDb = await openLabDB();
    try {
      const thumbKeys = await new Promise((resolve, reject) => {
        const tx = labDb.transaction('thumbnails', 'readonly');
        const r = tx.objectStore('thumbnails').getAllKeys();
        r.onsuccess = () => resolve((r.result || []).filter(
          (k) => caseId && String(k).startsWith(caseId + ':')
        ));
        r.onerror = () => reject(r.error);
      });
      const tx = labDb.transaction(
        ['case_index', 'features', 'thumbnails', 'legacy_cases'], 'readwrite'
      );
      if (caseId) {
        tx.objectStore('case_index').delete(caseId);
        tx.objectStore('features').delete(caseId);
        tx.objectStore('legacy_cases').delete(caseId);
      }
      const thumbStore = tx.objectStore('thumbnails');
      for (const k of thumbKeys) thumbStore.delete(k);
      await txDone(tx);
    } finally {
      labDb.close();
    }
    if (captureId) {
      const capDb = await openSharedCaptureDB();
      try {
        const tx = capDb.transaction(SHARED_CAPTURE_STORE, 'readwrite');
        tx.objectStore(SHARED_CAPTURE_STORE).delete(captureId);
        await txDone(tx);
      } finally {
        capDb.close();
      }
    }
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('pl-capture-change', Date.now().toString());
        localStorage.setItem('pl-cloud-change', Date.now().toString());
      }
    } catch (_) {}
  }

  // Record (or refresh) a tombstone and remove the local case it targets.
  // Used for local deletes and for applying cloud tombstones on other devices.
  async function applyTombstoneLocal(tombstone) {
    const recorded = recordTombstone(tombstone);
    if (!recorded) return null;
    let caseId = recorded.case_id;
    if (!caseId) {
      const meta = await getCaseMeta(recorded.capture_id);
      caseId = meta ? meta.case_id : '';
      if (caseId) recordTombstone({ ...recorded, case_id: caseId });
    }
    await deleteLocalCaseRecords(caseId, recorded.capture_id);
    return recorded;
  }

  // --- Shared rs_dynamic_patterns_v1 non-destructive access ---

  async function listRawCaptureKeys() {
    const db = await openSharedCaptureDB();
    try {
      const tx = db.transaction(SHARED_CAPTURE_STORE, 'readonly');
      return await idbReq(tx.objectStore(SHARED_CAPTURE_STORE).getAllKeys());
    } finally {
      db.close();
    }
  }

  async function getRawCapture(captureId) {
    if (!captureId) return null;
    const db = await openSharedCaptureDB();
    try {
      const tx = db.transaction(SHARED_CAPTURE_STORE, 'readonly');
      return (await idbReq(tx.objectStore(SHARED_CAPTURE_STORE).get(captureId))) || null;
    } finally {
      db.close();
    }
  }

  async function saveRawCaptureIfAbsent(record) {
    if (record && isTombstoned(record.capture_id)) return 'tombstoned';
    const db = await openSharedCaptureDB();
    try {
      const tx = db.transaction(SHARED_CAPTURE_STORE, 'readwrite');
      const store = tx.objectStore(SHARED_CAPTURE_STORE);
      const existing = await idbReq(store.get(record.capture_id));
      let status = 'added';
      if (!existing) {
        store.add(record);
      } else if (stableStringify(existing) === stableStringify(record)) {
        status = 'duplicate';
      } else {
        status = 'conflict';
      }
      await txDone(tx);
      return status;
    } finally {
      db.close();
    }
  }

  function stableSort(v) {
    if (Array.isArray(v)) return v.map(stableSort);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, stableSort(v[k])]));
    }
    return v;
  }

  function stableStringify(v) {
    return JSON.stringify(stableSort(v));
  }

  // --- Case Metadata Construction (Strictly zero fabricated values) ---

  function buildCaseMetaFromCapture(record, existingMeta, overrides) {
    const nowIso = new Date().toISOString();
    const caseId = (existingMeta && existingMeta.case_id)
      || (overrides && overrides.case_id)
      || TAX.buildStableCaseId(record);

    const anchorMs = Date.parse(record.anchor_utc);
    const startMs = Date.parse(record.range_start_utc);
    const endMs = Date.parse(record.range_end_utc);
    const highCount = (record.frozen?.high?.length || 0) + (record.continuation?.high?.length || 0);
    const lowCount = (record.frozen?.low?.length || 0) + (record.continuation?.low?.length || 0);
    const dailyCount = record.background?.bars?.length || 0;
    const highAll = (record.frozen?.high || []).concat(record.continuation?.high || []);
    const lowAll = (record.frozen?.low || []).concat(record.continuation?.low || []);
    let replaySteps = 0;
    if (DP && typeof DP.timeline === 'function' && highAll.length && lowAll.length) {
      const ts = DP.timeline(highAll, lowAll).filter((t) => t >= startMs && t <= endMs);
      replaySteps = ts.length;
    }

    const base = {
      schema_version: TAX.SCHEMA_VERSION,
      case_id: caseId,
      capture_id: record.capture_id,
      legacy_case_id: record.legacy_case_id || '',
      exchange: record.exchange || '',
      symbol: record.symbol || '',
      instrument_id: record.instrument_id || '',
      market: record.market || 'CRYPTO',
      high_tf: record.high_tf || (record.market === 'CRYPTO' ? '4h' : '1d'),
      low_tf: record.low_tf || (record.market === 'CRYPTO' ? '30m' : '1h'),
      has_daily_background: dailyCount > 0,
      bar_counts: { high: highCount, low: lowCount, daily: dailyCount, replay_steps: replaySteps },
      collected_date: TAX.formatTaiwanDate(record.captured_at_utc || record.anchor_utc),
      range_start_utc: record.range_start_utc || '',
      range_end_utc: record.range_end_utc || '',
      anchor_utc: record.anchor_utc || '',
      is_range_capture: !!record.range_request,
      event_type: record.event_type || 'OTHER',
      review_timing: record.feedback?.review_timing || 'AT_ANCHOR',
      // User-editable fields (strictly blank unless provided; NEVER fabricate trades/outcomes!)
      collect_reason: existingMeta ? existingMeta.collect_reason : (record.feedback?.note || ''),
      pattern_types: existingMeta ? [...(existingMeta.pattern_types || [])] : [],
      primary_pattern: existingMeta ? (existingMeta.primary_pattern || '') : '',
      ai_suggested_patterns: existingMeta ? [...(existingMeta.ai_suggested_patterns || [])] : [],
      user_overridden_patterns: existingMeta ? !!existingMeta.user_overridden_patterns : false,
      traded: existingMeta ? existingMeta.traded : null,
      super_move: existingMeta ? existingMeta.super_move === true : false,
      volume_events: VOL.normalizeEvents(existingMeta?.volume_events || []),
      trade_result: existingMeta ? (existingMeta.trade_result || '') : '',
      is_failure_sample: existingMeta?.is_failure_sample ?? null,
      execution_environment: existingMeta?.execution_environment ?? null,
      holding_high: existingMeta?.holding_high ?? null,
      holding_low: existingMeta?.holding_low ?? null,
      holding_price_source: existingMeta?.holding_price_source ?? null,
      sop_score: existingMeta?.sop_score ?? null,
      min_r: existingMeta?.min_r ?? null,
      entry_price: existingMeta?.entry_price ?? null,
      exit_price: existingMeta?.exit_price ?? null,
      stop_loss: existingMeta?.stop_loss ?? null,
      entry_zone: existingMeta?.entry_zone ?? null,
      open_time_utc: existingMeta?.open_time_utc || '',
      close_time_utc: existingMeta?.close_time_utc || '',
      direction: existingMeta?.direction || '',
      failure_sample_reason: existingMeta?.failure_sample_reason || '',

      max_r: existingMeta ? existingMeta.max_r : null,
      actual_r: existingMeta ? existingMeta.actual_r : null,
      notion_url: existingMeta ? (existingMeta.notion_url || '') : '',
      notion_target_type: existingMeta ? (existingMeta.notion_target_type || '') : '',
      source_type: existingMeta ? (existingMeta.source_type || TAX.inferSourceType(record)) : TAX.inferSourceType(record),
      data_integrity: TAX.computeDataIntegrity(record),
      triage_done: existingMeta ? existingMeta.triage_done : false,
      // Sync state (NEVER claim CLOUD_SYNCED for browser local storage!)
      // Strictly separated per-channel states so Drive and Firebase never misreport each other.
      sync_status: existingMeta ? (existingMeta.sync_status || 'LOCAL_ONLY') : 'LOCAL_ONLY',
      sync_error: existingMeta ? (existingMeta.sync_error || '') : '',
      cloud_file_id: existingMeta ? (existingMeta.cloud_file_id || '') : '',
      cloud_revision: existingMeta ? (existingMeta.cloud_revision || '') : '',
      cloud_synced_at: existingMeta ? (existingMeta.cloud_synced_at || '') : '',
      firebase_sync: normalizeChannelSync(existingMeta?.firebase_sync),
      drive_sync: normalizeChannelSync(
        existingMeta?.drive_sync,
        existingMeta && existingMeta.cloud_file_id && !String(existingMeta.cloud_file_id).startsWith('firestore:')
          ? {
              status: existingMeta.sync_status,
              error: existingMeta.sync_error,
              file_id: existingMeta.cloud_file_id,
              revision: existingMeta.cloud_revision,
              synced_at: existingMeta.cloud_synced_at,
            }
          : null
      ),
      created_at: (existingMeta && existingMeta.created_at) || record.captured_at_utc || nowIso,
      updated_at: existingMeta ? (existingMeta.updated_at || nowIso) : (record.captured_at_utc || nowIso),
      ...(existingMeta?.local_edit_seq !== undefined ? {local_edit_seq: existingMeta.local_edit_seq} : {}),
      sort_ts: Number.isFinite(anchorMs) ? anchorMs : Date.now(),
    };

    for (const key of ['shape_30m','shape_1h']) if (existingMeta?.[key] !== undefined) base[key] = TAX.normalizeShape30(existingMeta[key]);
    if (overrides && typeof overrides === 'object') {
      applyMetaPatch(base, overrides, false);
    }
    return base;
  }

  function applyMetaPatch(meta, patch, touchTimestamp) {
    if (!patch || typeof patch !== 'object') return meta;
    for (const key of ['shape_30m','shape_1h']) if (patch[key] !== undefined) {
      if (TAX.shapeField(meta)!==key) throw new Error('形態與案例週期不符');
      const value = TAX.normalizeShape30(patch[key]);
      if (meta[key]?.status === 'manual' && value.status === 'pending') throw new Error('待確認建議不得覆蓋人工形態');
      meta[key] = value;
    }
    if(patch.volume_events !== undefined) meta.volume_events=VOL.normalizeEvents(patch.volume_events);
    if (patch.collect_reason !== undefined) {
      meta.collect_reason = String(patch.collect_reason || '').slice(0, 2000);
    }
    if (patch.pattern_types !== undefined) {
      const codes = TAX.normalizePatternCodes(patch.pattern_types);
      meta.pattern_types = codes;
      if (codes.length && (!meta.primary_pattern || !codes.includes(meta.primary_pattern))) {
        meta.primary_pattern = codes[0];
      } else if (!codes.length) {
        meta.primary_pattern = '';
      }
      if (codes.length) meta.triage_done = true;
    }
    if (patch.primary_pattern !== undefined) {
      const p = TAX.normalizeSinglePatternCode(patch.primary_pattern) || '';
      meta.primary_pattern = p;
      if (p && !meta.pattern_types.includes(p)) {
        meta.pattern_types = [p, ...meta.pattern_types];
      }
    }
    if (patch.ai_suggested_patterns !== undefined) {
      meta.ai_suggested_patterns = TAX.normalizePatternCodes(patch.ai_suggested_patterns);
    }
    if (patch.user_overridden_patterns !== undefined) {
      meta.user_overridden_patterns = !!patch.user_overridden_patterns;
    }
    if (patch.super_move !== undefined) meta.super_move=patch.super_move===true;
    if (patch.traded !== undefined) {
      meta.traded = patch.traded === true ? true : patch.traded === false ? false : null;
    }
    if (patch.trade_result !== undefined) {
      const allowed = new Set(['', 'WIN', 'LOSS', 'BE', 'FAILED_SAMPLE']);
      const v = String(patch.trade_result || '').trim().toUpperCase();
      if (allowed.has(v)) meta.trade_result = v;
    }
    if (patch.is_failure_sample !== undefined) meta.is_failure_sample = typeof patch.is_failure_sample === 'boolean' ? patch.is_failure_sample : null;
    if (patch.execution_environment !== undefined) meta.execution_environment = ['DESKTOP','MOBILE_AWAY','OTHER'].includes(patch.execution_environment) ? patch.execution_environment : null;
    if (patch.holding_price_source !== undefined) meta.holding_price_source = ['FILL','OHLCV_ESTIMATE','USER_CONFIRMED'].includes(patch.holding_price_source) ? patch.holding_price_source : null;
    for (const k of ['holding_high','holding_low','sop_score','min_r','entry_price','exit_price','stop_loss']) {
      if (patch[k] !== undefined) meta[k] = patch[k] === null ? null : Number.isFinite(patch[k]) ? patch[k] : meta[k];
    }
    if (patch.entry_zone !== undefined) meta.entry_zone = patch.entry_zone === null ? null : String(patch.entry_zone).slice(0,300);
    if (patch.open_time_utc !== undefined) meta.open_time_utc = patch.open_time_utc ? String(patch.open_time_utc).slice(0, 64) : '';
    if (patch.close_time_utc !== undefined) meta.close_time_utc = patch.close_time_utc ? String(patch.close_time_utc).slice(0, 64) : '';
    if (patch.direction !== undefined) {
      const dir = String(patch.direction || '').trim().toUpperCase();
      meta.direction = (dir === 'LONG' || dir === 'SHORT') ? dir : '';
    }
    if (patch.failure_sample_reason !== undefined) {
      meta.failure_sample_reason = patch.failure_sample_reason ? String(patch.failure_sample_reason).slice(0, 500) : '';
    }
    if (patch.max_r !== undefined) {
      meta.max_r = (patch.max_r === '' || patch.max_r === null) ? null : (Number.isFinite(Number(patch.max_r)) ? Number(patch.max_r) : meta.max_r);
    }
    if (patch.actual_r !== undefined) {
      meta.actual_r = (patch.actual_r === '' || patch.actual_r === null) ? null : (Number.isFinite(Number(patch.actual_r)) ? Number(patch.actual_r) : meta.actual_r);
    }
    if (patch.notion_url !== undefined) {
      const validUrl = TAX.validateNotionUrl(patch.notion_url);
      if (validUrl === null) throw new Error('Notion 網址格式不合法，需為 https://app.notion.com 或 https://www.notion.so');
      meta.notion_url = validUrl;
    }
    if (patch.notion_target_type !== undefined) {
      const t = String(patch.notion_target_type || '').trim();
      if (t === '' || TAX.NOTION_TARGET_TYPES[t]) {
        meta.notion_target_type = t;
        // Strictly separate /trade vs /trade like
        if (t === 'TRADE_JOURNAL' && meta.traded === null) meta.traded = true;
        if (t === 'TRADE_LIKE_GALLERY' && meta.traded === null) meta.traded = false;
      }
    }
    if (patch.source_type !== undefined && TAX.SOURCE_TYPES[patch.source_type]) {
      meta.source_type = patch.source_type;
      if (patch.source_type === 'TRADE' && !meta.notion_target_type) meta.notion_target_type = 'TRADE_JOURNAL';
      if (patch.source_type === 'TRADE_LIKE' && !meta.notion_target_type) meta.notion_target_type = 'TRADE_LIKE_GALLERY';
    }
    if (patch.triage_done !== undefined) {
      meta.triage_done = !!patch.triage_done;
    }
    if (patch.sync_status !== undefined && TAX.SYNC_STATUS[patch.sync_status]) {
      meta.sync_status = patch.sync_status;
    }
    if (patch.sync_error !== undefined) {
      meta.sync_error = String(patch.sync_error || '');
    }
    if (patch.cloud_revision !== undefined) meta.cloud_revision=String(patch.cloud_revision||'');
    if (patch.cloud_file_id !== undefined) {
      meta.cloud_file_id = String(patch.cloud_file_id || '');
    }
    if (patch.cloud_synced_at !== undefined) {
      meta.cloud_synced_at = String(patch.cloud_synced_at || '');
    }
    if (patch.firebase_sync !== undefined && patch.firebase_sync && typeof patch.firebase_sync === 'object') {
      meta.firebase_sync = normalizeChannelSync({ ...normalizeChannelSync(meta.firebase_sync), ...patch.firebase_sync });
    }
    if (patch.drive_sync !== undefined && patch.drive_sync && typeof patch.drive_sync === 'object') {
      meta.drive_sync = normalizeChannelSync({ ...normalizeChannelSync(meta.drive_sync), ...patch.drive_sync });
    }
    if (patch.firebase_sync !== undefined || patch.drive_sync !== undefined) {
      const comp = deriveCompositeSync(meta);
      meta.sync_status = comp.sync_status;
      meta.sync_error = comp.sync_error;
    }
    if (touchTimestamp !== false) {
      meta.updated_at = new Date().toISOString();
    }
    return meta;
  }

  /**
   * Synchronize all captures currently in shared `rs_dynamic_patterns_v1` into `pattern_lab_v1.case_index`.
   * Uses cursor iteration so we never hold all OHLCV records in RAM at once!
   */
  async function syncFromSharedCaptures() {
    // Deleted cases must never come back: apply every local tombstone first
    // (covers offline deletes and cloud tombstones learned on a prior sync).
    let tombstonedRemoved = 0;
    for (const tomb of Object.values(loadTombstones())) {
      if (!tomb || !tomb.capture_id) continue;
      const meta = await getCaseMeta(tomb.capture_id);
      const raw = await getRawCapture(tomb.capture_id);
      if (meta || raw) {
        await deleteLocalCaseRecords(tomb.case_id || (meta && meta.case_id) || '', tomb.capture_id);
        tombstonedRemoved++;
      }
    }
    const [capDb, labDb] = await Promise.all([openSharedCaptureDB(), openLabDB()]);
    let added = 0;
    let existing = 0;
    try {
      // Load lightweight index map by capture_id first
      const indexByCapture = new Map();
      {
        const tx = labDb.transaction('case_index', 'readonly');
        const allMeta = await idbReq(tx.objectStore('case_index').getAll());
        for (const m of allMeta) {
          if (m.capture_id) indexByCapture.set(m.capture_id, m);
        }
      }

      // Stream keys from shared DB so only missing captures are read individually
      const keys = await new Promise((resolve, reject) => {
        const tx = capDb.transaction(SHARED_CAPTURE_STORE, 'readonly');
        const r = tx.objectStore(SHARED_CAPTURE_STORE).getAllKeys();
        r.onsuccess = () => resolve(r.result || []);
        r.onerror = () => reject(r.error);
      });

      const missingKeys = keys.filter((k) => !indexByCapture.has(k) && !isTombstoned(k));
      existing = keys.length - missingKeys.length;

      for (const cid of missingKeys) {
        const cap = await new Promise((resolve, reject) => {
          const tx = capDb.transaction(SHARED_CAPTURE_STORE, 'readonly');
          const r = tx.objectStore(SHARED_CAPTURE_STORE).get(cid);
          r.onsuccess = () => resolve(r.result || null);
          r.onerror = () => reject(r.error);
        });
        if (!cap || !cap.capture_id) continue;
        const meta = buildCaseMetaFromCapture(cap, null, null);
        const wtx = labDb.transaction('case_index', 'readwrite');
        wtx.objectStore('case_index').put(meta);
        await txDone(wtx);
        added++;
      }
      return { total: keys.length, added, existing, tombstonedRemoved };
    } finally {
      capDb.close();
      labDb.close();
    }
  }

  async function listCaseIndex() {
    const db = await openLabDB();
    try {
      const tx = db.transaction('case_index', 'readonly');
      const items = (await idbReq(tx.objectStore('case_index').getAll())) || [];
      items.sort((a, b) => (b.updated_at || b.created_at || '').localeCompare(a.updated_at || a.created_at || ''));
      return items;
    } finally {
      db.close();
    }
  }

  async function getCaseMeta(idOrCaptureId) {
    if (!idOrCaptureId) return null;
    const db = await openLabDB();
    try {
      const tx = db.transaction('case_index', 'readonly');
      const store = tx.objectStore('case_index');
      const direct = await idbReq(store.get(idOrCaptureId));
      if (direct) return direct;
      const byCap = await idbReq(store.index('by_capture_id').get(idOrCaptureId));
      return byCap || null;
    } finally {
      db.close();
    }
  }

  async function updateCaseMeta(caseId, patch, markPendingSync, volumeOp, shapeBaseline) {
    const db = await openLabDB();
    try {
      const tx = db.transaction('case_index', 'readwrite');
      const store = tx.objectStore('case_index');
      const existing = await idbReq(store.get(caseId));
      if (!existing) throw new Error('找不到案例：' + caseId);
      if (shapeBaseline && stableStringify(TAX.normalizeShape30(existing[shapeBaseline.key||'shape_30m'])) !== stableStringify(TAX.normalizeShape30(shapeBaseline.value))) {
        throw new Error('形態已在其他分頁或裝置變更，請重新開啟案例');
      }
      if(volumeOp){
        const events=VOL.normalizeEvents(existing.volume_events||[]);
        const id=volumeOp.event.tf+':'+volumeOp.event.t0;
        const old=events.find(e=>e.id===id)||null;
        const base=VOL.normalizeEvents(volumeOp.baseline).find(e=>e.id===id)||null;
        if(JSON.stringify(old)!==JSON.stringify(base))throw new Error('事件已在其他分頁或裝置變更，請重新開啟案例');
        patch={...patch,volume_events:events.filter(e=>e.id!==id).concat(volumeOp.remove?[]:[volumeOp.event])};
      }
      applyMetaPatch(existing, patch, true);
      if (markPendingSync) {
        existing.local_edit_seq = (Number(existing.local_edit_seq) || 0) + 1;
        existing.firebase_sync = normalizeChannelSync(existing.firebase_sync);
        existing.drive_sync = normalizeChannelSync(existing.drive_sync);
        let changedChannel = false;
        if (existing.firebase_sync.status === 'CLOUD_SYNCED') {
          existing.firebase_sync.status = 'PENDING_SYNC';
          changedChannel = true;
        }
        if (existing.drive_sync.status === 'CLOUD_SYNCED') {
          existing.drive_sync.status = 'PENDING_SYNC';
          changedChannel = true;
        }
        if (changedChannel) {
          const comp = deriveCompositeSync(existing);
          existing.sync_status = comp.sync_status;
          existing.sync_error = comp.sync_error;
        } else if (existing.sync_status === 'CLOUD_SYNCED') {
          existing.sync_status = 'PENDING_SYNC';
        }
      }
      store.put(existing);
      await txDone(tx);
      return existing;
    } finally {
      db.close();
    }
  }

  async function putCaseMeta(meta) {
    if (meta && isTombstoned(meta.capture_id)) {
      throw new Error('案例已刪除（tombstone），拒絕重新建立：' + (meta.case_id || meta.capture_id));
    }
    const db = await openLabDB();
    try {
      const tx = db.transaction('case_index', 'readwrite');
      const store = tx.objectStore('case_index');
      const prev = meta && meta.case_id ? await idbReq(store.get(meta.case_id)) : null;
      if (prev && prev.firebase_sync && prev.firebase_sync.revision) {
        const nextFb = normalizeChannelSync(meta.firebase_sync);
        if (!nextFb.revision) {
          // Never accidentally drop a committed firebase_sync.revision on full-object re-puts.
          meta.firebase_sync = normalizeChannelSync({
            ...prev.firebase_sync,
            ...nextFb,
            revision: prev.firebase_sync.revision,
            owner_uid: nextFb.owner_uid || prev.firebase_sync.owner_uid,
            doc_id: nextFb.doc_id || prev.firebase_sync.doc_id,
            synced_at: nextFb.synced_at || prev.firebase_sync.synced_at,
          });
          const comp = deriveCompositeSync(meta);
          meta.sync_status = comp.sync_status;
          meta.sync_error = comp.sync_error;
        }
      }
      // Full-object legacy writes without the field must never clear it.
      for (const key of ['shape_30m','shape_1h']) if (prev?.[key] !== undefined && meta[key] === undefined) meta[key] = TAX.normalizeShape30(prev[key]);
      if (prev && Number(prev.local_edit_seq) > Number(meta.local_edit_seq || 0)) {
        meta.local_edit_seq = Number(prev.local_edit_seq);
        // A concurrent local edit must not be replaced by a stale rebuild.
        for (const key of ['shape_30m','shape_1h']) if (prev[key] !== undefined && stableStringify(prev[key]) !== stableStringify(meta[key])) {
          meta[key] = TAX.normalizeShape30(prev[key]);
          meta.firebase_sync = normalizeChannelSync(prev.firebase_sync);
          meta.drive_sync = normalizeChannelSync(prev.drive_sync);
          Object.assign(meta, deriveCompositeSync(meta));
        }
      }
      store.put(meta);
      await txDone(tx);
      return meta;
    } finally {
      db.close();
    }
  }

  /**
   * Import any supported JSON format with strict validation & deduplication:
   * 1. RS Scanner private backup bundle (`status: 'PRIVATE_LOCAL_REPLAY_NOT_PUBLISHABLE'`)
   * 2. Pattern Lab export bundle (`bundle_type: 'pattern_lab_cases_v1'`)
   * 3. Single Pattern Lab case metadata update (`record_type: 'pattern_lab_case_v1'` — GPT/Gemini/Muse contract)
   * 4. Legacy static catalog (`status: 'PRIVATE_LEGACY_REFERENCE_NOT_PUBLISHABLE'`)
   */
  async function importJsonPayload(payload, options) {
    const opts = options || {};
    if (!payload || typeof payload !== 'object') {
      throw new Error('JSON 格式無效');
    }

    // Format 1: RS Scanner private replay bundle (e.g. rs-pattern-private-*.json)
    if (payload.status === 'PRIVATE_LOCAL_REPLAY_NOT_PUBLISHABLE' && Array.isArray(payload.records)) {
      if (!DP || typeof DP.validateBackup !== 'function') {
        throw new Error('缺少 RSDynamicPattern 驗證模組');
      }
      const validated = await DP.validateBackup(payload, opts.now || Date.now());
      let added = 0;
      let duplicates = 0;
      let conflicts = 0;
      const importedCaseIds = [];
      for (const rec of validated) {
        if (isTombstoned(rec.capture_id)) { duplicates++; continue; }
        const st = await saveRawCaptureIfAbsent(rec);
        if (st === 'added') added++;
        else if (st === 'duplicate' || st === 'tombstoned') duplicates++;
        else conflicts++;

        const existing = await getCaseMeta(rec.capture_id);
        const meta = buildCaseMetaFromCapture(rec, existing, opts.metaOverrides || null);
        if (!existing || opts.metaOverrides) {
          await putCaseMeta(meta);
        }
        importedCaseIds.push(meta.case_id);
      }
      await appendSyncLog({
        type: 'IMPORT_REPLAY_BACKUP',
        added,
        duplicates,
        conflicts,
        source_name: opts.fileName || 'json',
      });
      return { kind: 'replay_backup', added, duplicates, conflicts, caseIds: importedCaseIds };
    }

    // Format 2: Pattern Lab full/case export bundle (captures + metadata)
    if (payload.bundle_type === 'pattern_lab_cases_v1' && Array.isArray(payload.cases)) {
      let added = 0;
      let updated = 0;
      let duplicates = 0;
      let conflicts = 0;
      const caseIds = [];
      for (const entry of payload.cases) {
        const cap = entry.capture || null;
        const metaIn = entry.meta || entry;
        if (cap) {
          const singleEnvelope = {
            schema_version: cap.schema_version || '0.1.0',
            status: 'PRIVATE_LOCAL_REPLAY_NOT_PUBLISHABLE',
            records: [cap],
          };
          const [validCap] = await DP.validateBackup(singleEnvelope, opts.now || Date.now());
          if (isTombstoned(validCap.capture_id)) { duplicates++; continue; }
          const st = await saveRawCaptureIfAbsent(validCap);
          if (st === 'added') added++;
          else if (st === 'duplicate' || st === 'tombstoned') duplicates++;
          else {conflicts++;continue;}
          const existing = await getCaseMeta(validCap.capture_id) || await getCaseMeta(metaIn.case_id);
          const merged = buildCaseMetaFromCapture(validCap, existing, metaIn);
          await putCaseMeta(merged);
          caseIds.push(merged.case_id);
        } else if (metaIn && (metaIn.case_id || metaIn.capture_id)) {
          if (isTombstoned(metaIn.capture_id) || isCaseTombstoned(metaIn.case_id)) { duplicates++; continue; }
          const existing = await getCaseMeta(metaIn.case_id) || await getCaseMeta(metaIn.capture_id);
          if (existing) {
            await updateCaseMeta(existing.case_id, metaIn, true);
            updated++;
            caseIds.push(existing.case_id);
          }
        }
      }
      await appendSyncLog({ type: 'IMPORT_LAB_BUNDLE', added, updated, duplicates, conflicts, source_name: opts.fileName || 'json' });
      return { kind: 'pattern_lab_bundle', added, updated, duplicates, conflicts, caseIds };
    }

    // Format 3: GPT / Gemini / Muse single case upsert contract (`pattern_lab_case_v1`)
    if (payload.record_type === 'pattern_lab_case_v1') {
      const targetId = payload.case_id || payload.capture_id;
      if (!targetId) throw new Error('案例更新需提供 case_id 或 capture_id');
      if (isTombstoned(payload.capture_id) || isCaseTombstoned(payload.case_id)
        || (payload.capture && isTombstoned(payload.capture.capture_id))) {
        throw new Error('此案例已刪除（tombstone），拒絕重新建立：' + targetId);
      }
      let existing = await getCaseMeta(targetId);
      if (!existing && payload.capture) {
        const [validCap] = await DP.validateBackup({
          schema_version: payload.capture.schema_version || '0.1.0',
          status: 'PRIVATE_LOCAL_REPLAY_NOT_PUBLISHABLE',
          records: [payload.capture],
        }, opts.now || Date.now());
        await saveRawCaptureIfAbsent(validCap);
        existing = buildCaseMetaFromCapture(validCap, null, payload);
        await putCaseMeta(existing);
        await appendSyncLog({ type: 'UPSERT_CASE_API', added: 1, case_id: existing.case_id });
        return { kind: 'case_upsert', added: 1, updated: 0, duplicates: 0, conflicts: 0, caseIds: [existing.case_id] };
      }
      if (!existing && payload.capture_id) {
        const raw = await getRawCapture(payload.capture_id);
        if (raw) {
          existing = buildCaseMetaFromCapture(raw, null, payload);
          await putCaseMeta(existing);
          await appendSyncLog({ type: 'UPSERT_CASE_API', added: 1, case_id: existing.case_id });
          return { kind: 'case_upsert', added: 1, updated: 0, duplicates: 0, conflicts: 0, caseIds: [existing.case_id] };
        }
      }
      if (!existing) {
        throw new Error('找不到對應的本機 OHLCV 收藏（capture_id）；請先匯入原始動態 JSON，不可建立無行情的假回放案例');
      }
      const updatedMeta = await updateCaseMeta(existing.case_id, payload, true);
      await appendSyncLog({ type: 'UPSERT_CASE_API', updated: 1, case_id: updatedMeta.case_id });
      return { kind: 'case_upsert', added: 0, updated: 1, duplicates: 0, conflicts: 0, caseIds: [updatedMeta.case_id] };
    }

    // Format 4: Legacy static catalog (`PRIVATE_LEGACY_REFERENCE_NOT_PUBLISHABLE`)
    if (payload.status === 'PRIVATE_LEGACY_REFERENCE_NOT_PUBLISHABLE' && Array.isArray(payload.records)) {
      const db = await openLabDB();
      let added = 0;
      let duplicates = 0;
      try {
        const tx = db.transaction('legacy_cases', 'readwrite');
        const store = tx.objectStore('legacy_cases');
        for (const r of payload.records) {
          if (!r || !r.case_id) continue;
          if (isCaseTombstoned(r.case_id)) { duplicates++; continue; }
          const prev = await idbReq(store.get(r.case_id));
          if (!prev) {
            store.put({
              ...r,
              imported_at: new Date().toISOString(),
              data_integrity: 'LEGACY_STATIC_ONLY',
            });
            added++;
          } else {
            duplicates++;
          }
        }
        await txDone(tx);
        await appendSyncLog({ type: 'IMPORT_LEGACY_CATALOG', added, duplicates, source_name: opts.fileName || 'legacy.json' });
        return { kind: 'legacy_catalog', added, duplicates, conflicts: 0, caseIds: [] };
      } finally {
        db.close();
      }
    }

    throw new Error('不支援的 JSON 格式（支援 RS Scanner 私有備份、Pattern Lab 案例包、GPT/Muse 案例更新檔、舊圖庫靜態檔）');
  }

  async function listLegacyCases() {
    const db = await openLabDB();
    try {
      const tx = db.transaction('legacy_cases', 'readonly');
      return (await idbReq(tx.objectStore('legacy_cases').getAll())) || [];
    } finally {
      db.close();
    }
  }

  // --- Thumbnail Cache ---

  async function getThumbnail(caseId, mode) {
    const key = `${caseId}:${mode}`;
    const db = await openLabDB();
    try {
      const tx = db.transaction('thumbnails', 'readonly');
      const row = await idbReq(tx.objectStore('thumbnails').get(key));
      return row || null;
    } finally {
      db.close();
    }
  }

  async function putThumbnail(caseId, mode, dataUrl, version) {
    const key = `${caseId}:${mode}`;
    const db = await openLabDB();
    try {
      const tx = db.transaction('thumbnails', 'readwrite');
      tx.objectStore('thumbnails').put({
        key,
        case_id: caseId,
        mode,
        dataUrl,
        version: version || 'v1',
        updated_at: new Date().toISOString(),
      });
      await txDone(tx);
    } finally {
      db.close();
    }
  }

  // --- Feature Index Cache ---

  async function getFeatureVector(caseId) {
    const db = await openLabDB();
    try {
      const tx = db.transaction('features', 'readonly');
      return (await idbReq(tx.objectStore('features').get(caseId))) || null;
    } finally {
      db.close();
    }
  }

  async function putFeatureVector(featureObj) {
    const db = await openLabDB();
    try {
      const tx = db.transaction('features', 'readwrite');
      tx.objectStore('features').put(featureObj);
      await txDone(tx);
      return featureObj;
    } finally {
      db.close();
    }
  }

  async function listAllFeatures() {
    const db = await openLabDB();
    try {
      const tx = db.transaction('features', 'readonly');
      return (await idbReq(tx.objectStore('features').getAll())) || [];
    } finally {
      db.close();
    }
  }

  // --- Sync Log ---

  async function appendSyncLog(entry) {
    try {
      const db = await openLabDB();
      try {
        const tx = db.transaction('sync_log', 'readwrite');
        tx.objectStore('sync_log').add({
          timestamp_utc: new Date().toISOString(),
          ...entry,
        });
        await txDone(tx);
      } finally {
        db.close();
      }
    } catch (_) {
      // Non-fatal
    }
  }

  async function listSyncLog(limit) {
    const db = await openLabDB();
    try {
      const tx = db.transaction('sync_log', 'readonly');
      const all = (await idbReq(tx.objectStore('sync_log').getAll())) || [];
      all.sort((a, b) => (b.id || 0) - (a.id || 0));
      return all.slice(0, limit || 50);
    } finally {
      db.close();
    }
  }

  async function listAllRawCaptures() {
    const db = await openSharedCaptureDB();
    try {
      const tx = db.transaction(SHARED_CAPTURE_STORE, 'readonly');
      return (await idbReq(tx.objectStore(SHARED_CAPTURE_STORE).getAll())) || [];
    } finally {
      db.close();
    }
  }

  async function putLegacyCaseIfAbsent(record) {
    if (!record || !record.case_id) return 'skipped';
    if (isCaseTombstoned(record.case_id)) return 'tombstoned';
    const db = await openLabDB();
    try {
      const tx = db.transaction('legacy_cases', 'readwrite');
      const store = tx.objectStore('legacy_cases');
      const prev = await idbReq(store.get(record.case_id));
      let status = 'added';
      if (!prev) {
        store.put({
          ...record,
          imported_at: record.imported_at || new Date().toISOString(),
          data_integrity: 'LEGACY_STATIC_ONLY',
        });
      } else {
        status = 'duplicate';
      }
      await txDone(tx);
      return status;
    } finally {
      db.close();
    }
  }

  // --- Pre-Sync Local Backup & Safe Restore (Non-destructive) ---

  async function createPreSyncBackup(reason) {
    const [cases, captures, legacyCases] = await Promise.all([
      listCaseIndex(),
      listAllRawCaptures(),
      listLegacyCases(),
    ]);
    const signature = stableStringify({
      cases: cases.map((c) => [c.case_id, c.capture_id, c.updated_at, c.sync_status, c.cloud_revision]),
      captureIds: captures.map((c) => c.capture_id).sort(),
      legacyIds: legacyCases.map((l) => l.case_id).sort(),
    });
    const db = await openBackupDB();
    try {
      const existing = await new Promise((resolve, reject) => {
        const tx = db.transaction('backups', 'readonly');
        const r = tx.objectStore('backups').getAll();
        r.onsuccess = () => resolve(r.result || []);
        r.onerror = () => reject(r.error);
      });
      existing.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
      if (existing.length && existing[0].state_signature === signature) {
        return {
          backup_id: existing[0].backup_id,
          created_at: existing[0].created_at,
          reason: existing[0].reason,
          case_count: existing[0].case_count,
          capture_count: existing[0].capture_count,
          legacy_count: existing[0].legacy_count || 0,
          reused: true,
        };
      }
      const createdAt = new Date().toISOString();
      const rand = Math.random().toString(36).slice(2, 8);
      const backupId = `pl-backup-${createdAt.replace(/[:.]/g, '-')}-${rand}`;
      const record = {
        backup_id: backupId,
        schema_version: TAX.SCHEMA_VERSION,
        status: 'PRIVATE_LOCAL_PRE_SYNC_BACKUP',
        created_at: createdAt,
        reason: String(reason || 'pre_sync'),
        state_signature: signature,
        case_count: cases.length,
        capture_count: captures.length,
        legacy_count: legacyCases.length,
        cases,
        captures,
        legacy_cases: legacyCases,
      };
      const tx = db.transaction('backups', 'readwrite');
      const store = tx.objectStore('backups');
      store.put(record);
      // Keep the most recent 10 backups to prevent unbounded IndexedDB growth
      for (const old of existing.slice(9)) {
        if (old && old.backup_id) store.delete(old.backup_id);
      }
      await txDone(tx);
      await appendSyncLog({
        type: 'LOCAL_PRE_SYNC_BACKUP',
        backup_id: backupId,
        reason: record.reason,
        case_count: cases.length,
        capture_count: captures.length,
      });
      return {
        backup_id: backupId,
        created_at: createdAt,
        reason: record.reason,
        case_count: cases.length,
        capture_count: captures.length,
        legacy_count: legacyCases.length,
        reused: false,
      };
    } finally {
      db.close();
    }
  }

  async function listBackups() {
    const db = await openBackupDB();
    try {
      const tx = db.transaction('backups', 'readonly');
      const all = (await idbReq(tx.objectStore('backups').getAll())) || [];
      all.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
      return all.map((b) => ({
        backup_id: b.backup_id,
        created_at: b.created_at,
        reason: b.reason,
        case_count: b.case_count || 0,
        capture_count: b.capture_count || 0,
        legacy_count: b.legacy_count || 0,
      }));
    } finally {
      db.close();
    }
  }

  async function getBackup(backupId) {
    if (!backupId) return null;
    const db = await openBackupDB();
    try {
      const tx = db.transaction('backups', 'readonly');
      return (await idbReq(tx.objectStore('backups').get(backupId))) || null;
    } finally {
      db.close();
    }
  }

  async function restoreBackup(backupId) {
    const backup = await getBackup(backupId);
    if (!backup) throw new Error('找不到指定備份：' + backupId);
    // Always snapshot current state before restoring so restore itself is reversible
    const safety = await createPreSyncBackup('pre_restore');
    let capturesAdded = 0;
    for (const cap of (backup.captures || [])) {
      if (!cap || !cap.capture_id) continue;
      if (isTombstoned(cap.capture_id)) continue; // deleted cases stay deleted
      const st = await saveRawCaptureIfAbsent(cap);
      if (st === 'added') capturesAdded++;
    }
    const restorableCases = (backup.cases || []).filter(
      (m) => m && m.case_id && !isTombstoned(m.capture_id) && !isCaseTombstoned(m.case_id)
    );
    const restorableLegacy = (backup.legacy_cases || []).filter(
      (l) => l && l.case_id && !isCaseTombstoned(l.case_id)
    );
    const db = await openLabDB();
    try {
      const tx = db.transaction(['case_index', 'legacy_cases'], 'readwrite');
      const idxStore = tx.objectStore('case_index');
      for (const m of restorableCases) {
        idxStore.put(m);
      }
      const legStore = tx.objectStore('legacy_cases');
      for (const l of restorableLegacy) {
        legStore.put(l);
      }
      await txDone(tx);
    } finally {
      db.close();
    }
    await appendSyncLog({
      type: 'LOCAL_BACKUP_RESTORED',
      backup_id: backupId,
      safety_backup_id: safety.backup_id,
      cases_restored: restorableCases.length,
      captures_added: capturesAdded,
    });
    return {
      backup_id: backupId,
      safety_backup_id: safety.backup_id,
      cases_restored: restorableCases.length,
      captures_added: capturesAdded,
    };
  }

  // --- Export Helpers ---

  async function exportSingleCaseBundle(caseId) {
    const meta = await getCaseMeta(caseId);
    if (!meta) throw new Error('找不到案例');
    const capture = meta.capture_id ? await getRawCapture(meta.capture_id) : null;
    return {
      schema_version: TAX.SCHEMA_VERSION,
      bundle_type: 'pattern_lab_cases_v1',
      status: 'PRIVATE_LOCAL_REPLAY_NOT_PUBLISHABLE',
      exported_at_utc: new Date().toISOString(),
      cases: [{ meta, capture }],
    };
  }

  async function exportAllIndexJson() {
    const [cases, features] = await Promise.all([listCaseIndex(), listAllFeatures()]);
    return {
      schema_version: TAX.SCHEMA_VERSION,
      bundle_type: 'pattern_lab_index_v1',
      status: 'PRIVATE_LOCAL_REPLAY_NOT_PUBLISHABLE',
      exported_at_utc: new Date().toISOString(),
      case_count: cases.length,
      cases,
      features,
    };
  }

  return {
    SHARED_CAPTURE_DB,
    LAB_DB,
    BACKUP_DB,
    deriveCompositeSync,
    listRawCaptureKeys,
    getRawCapture,
    saveRawCaptureIfAbsent,
    buildCaseMetaFromCapture,
    applyMetaPatch,
    syncFromSharedCaptures,
    listCaseIndex,
    getCaseMeta,
    updateCaseMeta,
    updateShape30: (caseId,value,baseline)=>updateCaseMeta(caseId,{shape_30m:value},true,null,{value:baseline}),
    updateShape1h: (caseId,value,baseline)=>updateCaseMeta(caseId,{shape_1h:value},true,null,{key:'shape_1h',value:baseline}),
    updateVolumeEvent:(caseId,event,remove,baseline)=>updateCaseMeta(caseId,{},true,{event,remove,baseline}),
    putCaseMeta,
    importJsonPayload,
    listLegacyCases,
    getThumbnail,
    putThumbnail,
    getFeatureVector,
    putFeatureVector,
    listAllFeatures,
    appendSyncLog,
    listSyncLog,
    listAllRawCaptures,
    putLegacyCaseIfAbsent,
    createPreSyncBackup,
    listBackups,
    getBackup,
    restoreBackup,
    exportSingleCaseBundle,
    exportAllIndexJson,
    listTombstones,
    getTombstone,
    isTombstoned,
    isCaseTombstoned,
    recordTombstone,
    markTombstoneCloudApplied,
    deleteLocalCaseRecords,
    applyTombstoneLocal,
  };
}));



