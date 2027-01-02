/* RS Scanner v2.0 — Core Pure Engine (Browser + Node.js UMD)
 * Implements:
 * - P0-1: Metadata-aware remoteSig (FNV-1a hash of symbolMeta + updatedAt + scanner-events)
 * - P0-2/3: Independent Event Engine & single-card Radar deduplication with history timeline
 * - P0-5: Safe v3 -> v2 state migration & non-blocking legacy dismissal rules
 * - P0-6: Timeframe-aware kline cache TTL + market closed-candle boundary detection
 * - P0-7: Explicit 5-state data health (never conflating fetch error with signal disappearance)
 * - P0-8: Per-key LWW + Tombstone cross-device sync (zero stale-device resurrection)
 * - P0-9: 4-state lifecycle (VIEWED / ACKNOWLEDGED / DISMISSED / EXPORTED)
 * - Formal v2: STALE old-signal status, newest-event-primary 1-card-per-symbol,
 *   V1 (rs-sync) flash/settings migration into rs-sync-v2 without resurrection
 * - Sec 12: Missed Move Research Lab analytics
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.RSScannerV2Core = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const V2_SCHEMA_VERSION = '2.0.0';
  const V2_RULE_VERSION = 'rs_v2.0.0';

  const EVENT_PRIORITY = {
    GRADE_UPGRADE: 100,
    HTF_BREAKOUT: 92,
    NEW_SETUP: 88,
    LTF_CONFIRMATION: 85,
    HTF_RETEST: 80,
    EARLY_SETUP: 74,
    LTF_STRUCTURE: 70,
    FIRST_SEEN: 60,
    GRADE_DOWNGRADE: 35,
    INVALIDATED: 20,
  };

  const EVENT_BUCKET = {
    FIRST_SEEN: 'emerging',
    EARLY_SETUP: 'emerging',
    LTF_STRUCTURE: 'emerging',
    NEW_SETUP: 'emerging',
    HTF_BREAKOUT: 'breakout',
    HTF_RETEST: 'breakout',
    LTF_CONFIRMATION: 'breakout',
    GRADE_UPGRADE: 'upgrade',
    GRADE_DOWNGRADE: 'archive',
    INVALIDATED: 'archive',
  };

  const EVENT_LABELS_ZH = {
    FIRST_SEEN: '首次入選',
    EARLY_SETUP: '行情萌芽',
    HTF_BREAKOUT: '高週期突破',
    HTF_RETEST: '高週期回測',
    LTF_STRUCTURE: '低週期緩步',
    LTF_CONFIRMATION: '低週期確認',
    GRADE_UPGRADE: '結構升級',
    GRADE_DOWNGRADE: '評級調整',
    INVALIDATED: '結構失效',
    NEW_SETUP: '新波段結構',
  };

  const VALIDITY_META = {
    ACTIVE: { label: '有效', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40' },
    EXTENDED: { label: '過度延伸', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/40' },
    INVALIDATED: { label: '結構失效', cls: 'bg-rose-500/15 text-rose-300 border-rose-500/40' },
    EXPIRED_BACKFILL: { label: '補掃過期', cls: 'bg-slate-500/20 text-slate-300 border-slate-500/40' },
    INSUFFICIENT_DATA: { label: '資料不足', cls: 'bg-orange-500/15 text-orange-300 border-orange-500/40' },
    STALE: { label: 'STALE 過期訊號', cls: 'bg-yellow-500/20 text-yellow-100 border-yellow-400/60' },
    STALE_DATA: { label: 'STALE 過期訊號', cls: 'bg-yellow-500/20 text-yellow-100 border-yellow-400/60' },
    FETCH_ERROR: { label: '取得失敗', cls: 'bg-rose-500/20 text-rose-200 border-rose-500/50' },
    WAITING_CLOSE: { label: '等待收盤', cls: 'bg-sky-500/15 text-sky-200 border-sky-500/40' },
  };

  const GRADE_RANK = { S: 4, A: 3, B: 2, C: 1, D: 0 };

  // STALE: no fresh scan confirming the signal within the market's scan cadence.
  // Crypto scans 09:00/16:00/22:00 Taipei (max normal gap 11h) -> 36h = missed a full day+.
  // TW/US scan once per trading day -> 120h covers a long weekend/holiday stretch.
  const STALE_THRESHOLDS_MS = {
    CRYPTO: 36 * 3600 * 1000,
    TW: 120 * 3600 * 1000,
    US: 120 * 3600 * 1000,
  };

  function getSignalStaleness(symbolState, primaryEvent, nowMs) {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const market = String((symbolState && symbolState.market) || (primaryEvent && primaryEvent.market) || 'CRYPTO').toUpperCase();
    const thresholdMs = STALE_THRESHOLDS_MS[market] || STALE_THRESHOLDS_MS.CRYPTO;
    const basis = (symbolState && (symbolState.last_scan_time || symbolState.last_data_time))
      || (primaryEvent && (primaryEvent.detected_at || primaryEvent.event_time))
      || (symbolState && symbolState.last_event_time) || null;
    const basisMs = Date.parse(basis || '');
    if (!Number.isFinite(basisMs)) return { stale: false, ageMs: null, thresholdMs, basisTime: basis };
    const ageMs = now - basisMs;
    return { stale: ageMs > thresholdMs, ageMs, thresholdMs, basisTime: basis };
  }

  const CACHE_TTL_MS = {
    '30m': 90 * 1000,
    '1h': 120 * 1000,
    '4h': 300 * 1000,
    '1d': 600 * 1000,
    error: 15 * 1000,
  };

  const TF_MS = {
    '30m': 30 * 60 * 1000,
    '1h': 60 * 60 * 1000,
    '4h': 4 * 60 * 60 * 1000,
    '1d': 24 * 60 * 60 * 1000,
  };

  // --- Deterministic Fast Hash (FNV-1a 64-bit split as 16 hex chars) ---
  function fnv1aHex(str) {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= (c + i) & 0xff;
      h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
  }

  function stableStringify(obj) {
    if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
    if (Array.isArray(obj)) return '[' + obj.map(stableStringify).join(',') + ']';
    const keys = Object.keys(obj).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
  }

  function computeSymbolMetaHash(symbolMeta) {
    if (!symbolMeta || typeof symbolMeta !== 'object') return 'empty';
    return fnv1aHex(stableStringify(symbolMeta));
  }

  // P0-1: remoteSig MUST include symbolMeta hash, list updatedAt, and scannerEvents signature
  function computeRemoteSig(observationLists, rs80Lists, remoteLists, scannerEvents) {
    const summarizeLists = (arr) => (arr || []).map(l => ({
      id: l.id,
      name: l.name,
      createdAt: l.createdAt || '',
      updatedAt: l.updatedAt || '',
      metaHash: computeSymbolMetaHash(l.symbolMeta),
      cats: (l.categories || []).map(c => [c.name, c.symbols || []]),
    }));
    const evSig = scannerEvents
      ? {
          v: scannerEvents.schemaVersion || '',
          g: scannerEvents.generatedAt || '',
          n: (scannerEvents.latestEvents || []).length,
          top: (scannerEvents.latestEvents || []).slice(0, 10).map(e => [e.event_id, e.validity_status, e.curr_grade, e.seen_count]),
          stHash: fnv1aHex(stableStringify(
            Object.keys(scannerEvents.symbolStates || {}).sort().map(k => {
              const s = scannerEvents.symbolStates[k];
              return [k, s.current_grade, s.last_event_id, s.validity_status, s.last_scan_time];
            })
          )),
        }
      : null;
    return fnv1aHex(stableStringify({
      obs: summarizeLists(observationLists),
      rs80: summarizeLists(rs80Lists),
      rem: summarizeLists(remoteLists),
      ev: evSig,
    }));
  }

  // --- Market & Symbol Helpers ---
  function inferMarket(rawSymbol, hint) {
    if (hint) {
      const h = String(hint).trim().toUpperCase();
      if (h === 'CRYPTO' || h === '加密貨幣') return 'CRYPTO';
      if (h === 'TW' || h === 'TWSE' || h === 'TPEX' || h === '台股') return 'TW';
      if (h === 'US' || h === 'NASDAQ' || h === 'NYSE' || h === 'AMEX' || h === '美股') return 'US';
    }
    const clean = String(rawSymbol || '').trim().toUpperCase();
    if (/^(BINANCE|BYBIT|OKX|GATE|MEXC|BITGET):/.test(clean) || /USDT(\.P)?$|USDC(\.P)?$/.test(clean)) return 'CRYPTO';
    if (/^(TWSE|TPEX):/.test(clean) || /^\d{4,6}[A-Z]?$/.test(clean)) return 'TW';
    return 'US';
  }

  function displaySymbolOf(raw) {
    const clean = String(raw || '').trim().toUpperCase();
    return clean.includes(':') ? clean.split(':')[1] : clean;
  }

  // --- V2.4: Standardized Canonical Instrument Key (Market + Exchange + ContractType + Symbol) ---
  // Strictly separates Spot vs Perpetual, different exchanges (BINANCE vs BYBIT, TWSE vs TPEX),
  // and different markets (TW vs US vs CRYPTO) so unrelated instruments are NEVER merged.
  function canonicalInstrumentKey(rawInstrumentId, marketHint, exchangeHint, contractTypeHint) {
    const clean = String(rawInstrumentId || '').trim().toUpperCase();
    const hasPrefix = clean.includes(':');
    const prefixEx = hasPrefix ? clean.split(':')[0].trim() : '';
    const sym = hasPrefix ? clean.split(':').slice(1).join(':').trim() : clean;
    const market = inferMarket(clean, marketHint);

    let exchange = String(exchangeHint || prefixEx || '').trim().toUpperCase();
    if (!exchange) {
      if (market === 'CRYPTO') exchange = 'BINANCE';
      else if (market === 'TW') exchange = 'TWSE';
      else exchange = 'US';
    }

    let contractType = String(contractTypeHint || '').trim().toUpperCase();
    if (!contractType) {
      if (market === 'CRYPTO') {
        if (/\.P$|PERP$|-SWAP$/.test(sym)) contractType = 'PERP';
        else contractType = 'SPOT';
      } else {
        contractType = 'EQUITY';
      }
    } else if (contractType === 'PERPETUAL' || contractType === 'USDT_PERPETUAL' || contractType === 'FUTURES') {
      contractType = 'PERP';
    } else if (contractType === 'STOCK' || contractType === 'ETF') {
      contractType = 'EQUITY';
    }

    return `${market}::${exchange}::${contractType}::${sym}`;
  }

  // --- V2.4: Deterministic Structural Snapshot & Cross-Time Reappearance Gate ---
  const VALID_RETEST_MARKERS = ['回踩', '回測', '收針', '守穩', '收復', 'RETEST', 'RECLAIM'];

  function extractConfirmationSig(meta, event) {
    const parts = [];
    const conf = (meta && Array.isArray(meta.confirmation) ? meta.confirmation : [])
      .concat((event && event.payload && Array.isArray(event.payload.confirmation) ? event.payload.confirmation : []));
    conf.forEach(c => {
      const s = String(c || '').trim();
      if (s && !parts.includes(s)) parts.push(s);
    });
    return parts.sort().join('|');
  }

  function extractVolumeSpikeSig(meta, event) {
    const m = meta || {};
    const p = (event && event.payload) || {};
    const ratio20 = Number(m.volumeRatio20Avg ?? p.volumeRatio20Avg ?? m.rvol ?? p.rvol ?? 0);
    const ratioPrev = Number(m.volumeRatioPrev ?? p.volumeRatioPrev ?? 0);
    const hasSuddenFlag = !!(m.suddenVolume || p.suddenVolume || m.hasSuddenVolume || p.hasSuddenVolume);
    const spikeTime = m.suddenVolumeTime || p.suddenVolumeTime || (hasSuddenFlag || ratio20 >= 2.0 ? (event && event.event_time) : null);
    if (!hasSuddenFlag && ratio20 < 2.0 && ratioPrev < 2.5) return null;
    const ms = Date.parse(spikeTime || '');
    const normT = Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 16) : String(spikeTime || 'flagged');
    return `vol:${normT}:${ratio20 >= 2.0 ? Math.floor(ratio20) : 'f'}`;
  }

  function buildStructuralSnapshot(cardOrState, primaryEvent, nowIso) {
    const ev = primaryEvent || {};
    const st = cardOrState || {};
    const meta = st.meta || ev.payload || {};
    const canonicalKey = st.canonical_key || canonicalInstrumentKey(
      st.instrument_id || ev.instrument_id,
      st.market || ev.market,
      meta.exchange || st.exchange,
      meta.contract_type || st.contract_type
    );
    const setupId = ev.setup_id || st.current_setup_id || st.setup_id || null;
    const grade = st.current_grade || ev.curr_grade || meta.grade || null;
    const gradeRank = GRADE_RANK[grade] ?? -1;
    const breakoutTime = st.first_breakout_at || meta.breakoutTime || (ev.event_type === 'HTF_BREAKOUT' ? ev.event_time : null) || null;
    const priorHighRaw = meta.priorHigh ?? (meta.keyLevel && meta.keyLevel.prior_high) ?? null;
    const priorHigh = Number.isFinite(Number(priorHighRaw)) ? Number(priorHighRaw) : null;
    const confirmationSig = extractConfirmationSig(meta, ev);
    const volumeSpikeSig = extractVolumeSpikeSig(meta, ev);
    const structuralKey = fnv1aHex(stableStringify({
      canonicalKey,
      setupId: setupId || '',
      breakoutTime: breakoutTime ? String(breakoutTime).slice(0, 16) : '',
      priorHigh: priorHigh !== null ? Math.round(priorHigh * 10000) / 10000 : null,
      gradeRank,
      confirmationSig,
      volumeSpikeSig: volumeSpikeSig || '',
    }));
    return {
      dismissedAt: nowIso || new Date().toISOString(),
      canonicalKey,
      eventId: ev.event_id || null,
      setupId,
      eventType: ev.event_type || st.last_event_type || null,
      eventTime: ev.event_time || st.last_event_time || st.last_scan_time || null,
      grade,
      gradeRank,
      breakoutTime,
      priorHigh,
      confirmationSig,
      volumeSpikeSig,
      zoneAtDismiss: st.primary_scan_zone || null,
      structuralKey,
    };
  }

  function hasNewValidRetest(prevConfSig, currConfSig, eventType) {
    const prevSet = new Set(String(prevConfSig || '').split('|').filter(Boolean));
    const currList = String(currConfSig || '').split('|').filter(Boolean);
    const added = currList.filter(c => !prevSet.has(c));
    if (added.some(c => VALID_RETEST_MARKERS.some(m => c.toUpperCase().includes(m)))) return true;
    if ((eventType === 'HTF_RETEST' || eventType === 'LTF_CONFIRMATION') && added.length > 0) return true;
    return false;
  }

  function evaluateDismissalReappearance(v2UserState, cardContext, primaryEvent) {
    if (!v2UserState || !primaryEvent) return { dismissed: false, reason: null };

    const canonicalKey = cardContext.canonical_key || canonicalInstrumentKey(
      cardContext.instrument_id || primaryEvent.instrument_id,
      cardContext.market || primaryEvent.market
    );
    const symRec = getLwwValue(v2UserState.symbolActions, canonicalKey)
      || getLwwValue(v2UserState.symbolActions, primaryEvent.instrument_id)
      || getLwwValue(v2UserState.symbolActions, `legacy::${primaryEvent.display_symbol}`);

    // V2.4.1 Separate clear: RS 篩選 dismissal never hides 結構升級／剛突破,
    // even when the primary event_id is unchanged.
    const earlySnap = symRec && symRec.dismissedSnapshot;
    if (earlySnap && earlySnap.dismissedAt && earlySnap.zoneAtDismiss === 'rs_filter'
        && cardContext.primary_scan_zone === 'upgrade_breakout') {
      return { dismissed: false, reason: 'REAPPEAR_ZONE_UPGRADE_AFTER_RS_CLEAR' };
    }

    // 1. Direct event_id dismissal always blocks the identical event
    const evRec = getLwwValue(v2UserState.eventStates, primaryEvent.event_id);
    if (evRec && evRec.dismissedAt) {
      return { dismissed: true, reason: 'DISMISSED_SAME_EVENT_ID' };
    }

    if (!symRec) return { dismissed: false, reason: null };

    // 2. V2.4 Structural Dismissal Snapshot (cross-zone, cross-time deduplication)
    const snap = symRec.dismissedSnapshot;
    if (snap && snap.dismissedAt) {
      const curZone = cardContext.primary_scan_zone || null;
      const hasStructuralSignal = curZone === 'upgrade_breakout';

      // V2.4.1 Separate clear (Chen 2026-12-25): a dismissal recorded in RS 篩選
      // must not hide a later genuine move into 結構升級／剛突破.
      if (snap.zoneAtDismiss === 'rs_filter' && hasStructuralSignal) {
        return { dismissed: false, reason: 'REAPPEAR_ZONE_UPGRADE_AFTER_RS_CLEAR' };
      }

      // Rule: Ordinary RS fluctuations or invalidated structural events MUST NOT resurface into RS 篩選
      if (!hasStructuralSignal) {
        return { dismissed: true, reason: 'DISMISSED_BLOCKED_RS_FALLBACK' };
      }

      const curSnap = buildStructuralSnapshot(cardContext, primaryEvent, snap.dismissedAt);
      const curEvMs = Date.parse(curSnap.eventTime || '');
      const prevEvMs = Date.parse(snap.eventTime || '');
      const isStrictlyNewerEvent = Number.isFinite(curEvMs) && (!Number.isFinite(prevEvMs) || curEvMs > prevEvMs);

      // Identical structural fingerprint never resurfaces
      if (curSnap.structuralKey === snap.structuralKey) {
        return { dismissed: true, reason: 'DISMISSED_IDENTICAL_STRUCTURE' };
      }

      // Trigger 1: Genuine new setup wave (new setup_id with breakout/upgrade)
      const isNewSetupWave = !!(curSnap.setupId && snap.setupId && curSnap.setupId !== snap.setupId
        && (isStrictlyNewerEvent || curSnap.eventType === 'NEW_SETUP' || curSnap.eventType === 'HTF_BREAKOUT'));
      if (isNewSetupWave) {
        return { dismissed: false, reason: 'REAPPEAR_NEW_SETUP_WAVE' };
      }

      // Trigger 2: Genuine new breakout (newer breakoutTime or >1% new breakout priorHigh level)
      const curBoMs = Date.parse(curSnap.breakoutTime || '');
      const prevBoMs = Date.parse(snap.breakoutTime || '');
      const hasNewBreakoutTime = Number.isFinite(curBoMs) && (!Number.isFinite(prevBoMs) || curBoMs > prevBoMs);
      const hasNewBreakoutLevel = curSnap.priorHigh !== null && snap.priorHigh !== null && snap.priorHigh > 0
        && Math.abs(curSnap.priorHigh - snap.priorHigh) / snap.priorHigh >= 0.01;
      if (curSnap.eventType === 'HTF_BREAKOUT' && isStrictlyNewerEvent && (hasNewBreakoutTime || hasNewBreakoutLevel)) {
        return { dismissed: false, reason: 'REAPPEAR_NEW_BREAKOUT' };
      }

      // Trigger 3: Genuine new valid retest / confirmation on a newer bar
      if (isStrictlyNewerEvent && hasNewValidRetest(snap.confirmationSig, curSnap.confirmationSig, curSnap.eventType)) {
        return { dismissed: false, reason: 'REAPPEAR_NEW_VALID_RETEST' };
      }

      // Trigger 4: Qualifying strategy sudden volume spike on a newer bar
      if (isStrictlyNewerEvent && curSnap.volumeSpikeSig && curSnap.volumeSpikeSig !== snap.volumeSpikeSig) {
        return { dismissed: false, reason: 'REAPPEAR_NEW_SUDDEN_VOLUME' };
      }

      // Trigger 5: Material structural upgrade (strictly higher grade tier, e.g. B->A, B->S, A->S)
      // Relabeling same breakout wave as GRADE_UPGRADE without higher grade or new anchor stays dismissed!
      if (curSnap.eventType === 'GRADE_UPGRADE' && isStrictlyNewerEvent && curSnap.gradeRank > snap.gradeRank && curSnap.gradeRank >= 2) {
        return { dismissed: false, reason: 'REAPPEAR_MATERIAL_GRADE_UPGRADE' };
      }

      // Otherwise: same wave relabeled, ordinary RS/volume noise, or no material structural change -> stay dismissed
      return { dismissed: true, reason: 'DISMISSED_NO_MATERIAL_CHANGE' };
    }

    // 3. Legacy symbol-level dismissedUpToTime fallback (preserves V2.0–V2.3 compatibility)
    if (symRec.dismissedUpToTime) {
      const evMs = Date.parse(primaryEvent.event_time || '');
      const cutMs = Date.parse(symRec.dismissedUpToTime || '');
      if (Number.isFinite(evMs) && Number.isFinite(cutMs) && evMs <= cutMs) {
        return { dismissed: true, reason: 'DISMISSED_LEGACY_CUTOFF' };
      }
    }
    return { dismissed: false, reason: null };
  }

  function upgradeCanonicalDedupKey(cardOrItem) {
    if (!cardOrItem) return '';
    const mkt = String(cardOrItem.market || inferMarket(cardOrItem.instrument_id || cardOrItem.display_symbol)).toUpperCase();
    const disp = displaySymbolOf(cardOrItem.instrument_id || cardOrItem.display_symbol || '');
    // US equities share a single national ticker namespace across NYSE/NASDAQ/AMEX/ARCA:
    // fold bare `SAIL` (`US::US::EQUITY::SAIL`) and `NASDAQ:SAIL` (`US::NASDAQ::EQUITY::SAIL`) into 1 card.
    if (mkt === 'US' && disp) return `US::EQUITY::${disp}`;
    return cardOrItem.canonical_key || canonicalInstrumentKey(
      cardOrItem.instrument_id || disp,
      mkt,
      cardOrItem.exchange || (cardOrItem.meta && cardOrItem.meta.exchange),
      cardOrItem.contract_type || (cardOrItem.meta && cardOrItem.meta.contract_type)
    );
  }

  function isUpgradeBreakoutActiveCard(card) {
    if (!card || card.primary_scan_zone !== 'upgrade_breakout') return false;
    if (card.dismissed) return false;
    if (card.stale) return false;
    const vs = String(card.validity_status || '').toUpperCase();
    if (vs === 'STALE' || vs === 'STALE_DATA' || vs === 'INVALIDATED' || vs === 'EXPIRED_BACKFILL') return false;
    const pe = card.primaryEvent || null;
    if (pe) {
      if (pe.backfilled) return false;
      const pvs = String(pe.validity_status || '').toUpperCase();
      if (pvs === 'STALE' || pvs === 'STALE_DATA' || pvs === 'INVALIDATED' || pvs === 'EXPIRED_BACKFILL') return false;
    }
    return true;
  }

  function compactStructuralSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return null;
    return {
      dismissedAt: snap.dismissedAt || null,
      structuralKey: snap.structuralKey || null,
      setupId: snap.setupId || null,
      breakoutTime: snap.breakoutTime || null,
      grade: snap.grade || null,
      gradeRank: Number.isFinite(snap.gradeRank) ? snap.gradeRank : -1,
      retestConfirmed: !!snap.retestConfirmed,
      suddenVolConfirmed: !!snap.suddenVolConfirmed,
      zoneAtDismiss: snap.zoneAtDismiss || null,
    };
  }

  // Zone-scoped dismissal helper (snapshot records zoneAtDismiss; zones clear separately):
  // Records minimal event_id tombstones AND canonicalKey structural snapshots across all folded prefix variants.
  function dismissCardSynchronized(v2UserState, card, nowIso) {
    if (!v2UserState || !card) return;
    const ts = nowIso || new Date().toISOString();
    const deviceId = v2UserState.deviceId || 'local';
    v2UserState.eventStates = v2UserState.eventStates || {};
    v2UserState.symbolActions = v2UserState.symbolActions || {};
    const isUpgradeZone = card.primary_scan_zone === 'upgrade_breakout';

    const ev = card.primaryEvent || {};
    const markEvDismissed = (eid) => {
      if (!eid) return;
      if (isUpgradeZone) {
        // Minimal private tombstone only (no UI payload bloat, prevents old-device resurrection)
        setLwwEntry(v2UserState.eventStates, eid, { dismissedAt: ts, dismissedClearedAt: null, purged: true }, false, deviceId);
      } else {
        const curEv = getLwwValue(v2UserState.eventStates, eid) || {};
        setLwwEntry(v2UserState.eventStates, eid, { ...curEv, dismissedAt: ts, dismissedClearedAt: null }, false, deviceId);
      }
    };
    markEvDismissed(ev.event_id);
    // Also tombstone same-wave duplicate instrument_id variants (e.g. BINANCE:X vs X, NASDAQ:SAIL vs SAIL)
    const primaryMs = Date.parse(ev.event_time || '');
    if (Array.isArray(card.timeline)) {
      card.timeline.forEach(t => {
        if (!t || !t.event_id || t.event_id === ev.event_id) return;
        const sameSetup = !!(ev.setup_id && t.setup_id && t.setup_id === ev.setup_id);
        const tMs = Date.parse(t.event_time || '');
        const sameBar = Number.isFinite(primaryMs) && Number.isFinite(tMs) && Math.abs(tMs - primaryMs) <= 5 * 60 * 1000;
        if (sameSetup || sameBar) markEvDismissed(t.event_id);
      });
    }
    const canonicalKey = card.canonical_key || canonicalInstrumentKey(card.instrument_id || ev.instrument_id, card.market || ev.market);
    const snapshot = compactStructuralSnapshot(buildStructuralSnapshot(card, ev, ts));
    const keysToMark = new Set([canonicalKey]);
    if (Array.isArray(card.merged_canonical_keys)) {
      card.merged_canonical_keys.forEach(k => { if (k) keysToMark.add(k); });
    }
    const dedupKey = upgradeCanonicalDedupKey(card);
    if (dedupKey) keysToMark.add(dedupKey);
    keysToMark.forEach(k => {
      const curSym = getLwwValue(v2UserState.symbolActions, k) || {};
      const nextSym = isUpgradeZone
        ? {
            ...(curSym.lastExportedAt ? { lastExportedAt: curSym.lastExportedAt } : {}),
            dismissedSnapshot: snapshot,
            dismissedAt: ts,
            dismissedClearedAt: null,
            purged: true,
          }
        : {
            ...curSym,
            dismissedSnapshot: snapshot,
            dismissedAt: ts,
            dismissedClearedAt: null,
          };
      setLwwEntry(v2UserState.symbolActions, k, nextSym, false, deviceId);
    });
  }

  // Mutually exclusive classification: upgrade_breakout > rs_filter
  function classifyMutuallyExclusiveZone(flags) {
    const f = flags || {};
    if (f.isBackfill) return null;
    if (f.hasUpgrade || f.hasBreakout) return 'upgrade_breakout';
    if (f.hasRsFilter && !f.isInvalidated) return 'rs_filter';
    return null;
  }

  function safeDomId(key) {
    return 'card_' + fnv1aHex(String(key || ''));
  }

  function canonicalEventId(market, instrumentId, setupId, timeframe, eventType, candleCloseTime) {
    const ms = Date.parse(candleCloseTime);
    const normTime = Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 19) + 'Z' : String(candleCloseTime || '').trim();
    const raw = [
      String(market || '').toUpperCase(),
      String(instrumentId || '').toUpperCase(),
      String(setupId || ''),
      String(timeframe || '').toUpperCase(),
      String(eventType || '').toUpperCase(),
      normTime,
    ].join('|');
    return 'evt_js_' + fnv1aHex(raw);
  }

  function buildSetupId(instrumentId, highTf, anchorTime) {
    const ms = Date.parse(anchorTime);
    const norm = Number.isFinite(ms)
      ? new Date(ms).toISOString().slice(0, 16).replace(/[-:]/g, '')
      : String(anchorTime || '').slice(0, 16);
    return 'stp_js_' + fnv1aHex(`${String(instrumentId || '').toUpperCase()}|${String(highTf || '').toUpperCase()}|${norm}`).slice(0, 12);
  }

  function parseLegacyCategoryTime(catName) {
    const head = String(catName || '').split('｜')[0].trim();
    const parts = head.split(/\s+/);
    if (parts.length === 2 && parts[0].length === 10 && parts[1].length === 4) {
      return `${parts[0]}T${parts[1].slice(0, 2)}:${parts[1].slice(2)}:00+08:00`;
    }
    if (parts.length === 2 && parts[0].length === 5 && parts[1].length === 4) {
      return `2026-${parts[0]}T${parts[1].slice(0, 2)}:${parts[1].slice(2)}:00+08:00`;
    }
    if (parts.length === 1 && parts[0].length === 5 && parts[0].includes('-')) {
      return `2026-${parts[0]}T20:00:00+08:00`;
    }
    return null;
  }

  // --- P0-6: Expected Latest Closed Candle per Market (Crypto / TW / US) ---
  function expectedLatestClosedCandleMs(market, tf, nowMs) {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const lowTf = String(tf || '30m').toLowerCase();
    const mkt = String(market || 'CRYPTO').toUpperCase();
    if (mkt === 'CRYPTO') {
      const step = TF_MS[lowTf] || TF_MS['30m'];
      return Math.floor(now / step) * step;
    }
    // For TW (Asia/Taipei UTC+8, 09:00-13:30) and US (America/New_York, 09:30-16:00)
    // Use Intl.DateTimeFormat for DST-safe local wall-clock parts
    const tz = mkt === 'TW' ? 'Asia/Taipei' : 'America/New_York';
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        weekday: 'short',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(new Date(now));
      const map = {};
      parts.forEach(p => { map[p.type] = p.value; });
      const wd = map.weekday;
      const hm = Number(map.hour) * 60 + Number(map.minute);
      const isWeekend = wd === 'Sat' || wd === 'Sun';
      const openMin = mkt === 'TW' ? 9 * 60 : 9 * 60 + 30;
      const closeMin = mkt === 'TW' ? 13 * 60 + 30 : 16 * 60;
      if (isWeekend || hm < openMin) {
        // Prior session already closed; allow 24h-72h staleness window without false stale alarms
        const step = TF_MS[lowTf] || TF_MS['1h'];
        return Math.floor((now - 24 * 3600 * 1000) / step) * step;
      }
      if (hm >= closeMin) {
        // Today's session closed
        const diffMin = hm - closeMin;
        return now - diffMin * 60 * 1000;
      }
      // During session
      const step = TF_MS[lowTf] || TF_MS['1h'];
      return Math.floor(now / step) * step;
    } catch (e) {
      const step = TF_MS[lowTf] || TF_MS['1h'];
      return Math.floor(now / step) * step;
    }
  }

  function isCacheEntryFresh(entry, market, tf, nowMs) {
    if (!entry) return false;
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (now >= (entry.expiresAt || 0)) return false;
    if (entry.error) return false; // Never trust cached error past short TTL
    const expectedClose = expectedLatestClosedCandleMs(market, tf, now);
    if (entry.lastClosedCandleTime && entry.lastClosedCandleTime + 60 * 1000 < expectedClose) {
      // A newer closed candle should now exist!
      return false;
    }
    return true;
  }

  // --- Client-side Fallback Event Synthesizer (from observation.json when scanner-events.json unavailable) ---
  function synthesizeEventsFromObservation(observationLists, nowMs) {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const watchList = (observationLists || []).find(l => l.id === 'watch_observation');
    const sFocusList = (observationLists || []).find(l => l.id === 's_focus');
    const symbolStates = {};
    const eventsById = new Map();
    const scanTimesByMkt = { CRYPTO: new Set(), TW: new Set(), US: new Set() };

    function upsertEvent(ev) {
      const existing = eventsById.get(ev.event_id);
      if (existing) {
        existing.seen_count = (existing.seen_count || 1) + 1;
        existing.last_seen_at = ev.detected_at;
        existing.validity_status = ev.validity_status;
      } else {
        eventsById.set(ev.event_id, { ...ev, seen_count: 1, last_seen_at: ev.detected_at });
      }
    }

    function processRecord(instId, catName, meta) {
      const market = inferMarket(instId, meta && meta.market);
      const highTf = String((meta && meta.highTf) || (market === 'CRYPTO' ? '4H' : '1D')).toUpperCase();
      const lowTf = String((meta && meta.lowTf) || (market === 'CRYPTO' ? '30M' : '1H')).toUpperCase();
      const disp = displaySymbolOf(instId);
      const prev = symbolStates[instId] || null;

      if (!meta) {
        const approxTime = parseLegacyCategoryTime(catName) || new Date(now).toISOString();
        const setupId = prev ? prev.current_setup_id : buildSetupId(instId, highTf, approxTime);
        if (!prev) {
          const eid = canonicalEventId(market, instId, setupId, highTf, 'FIRST_SEEN', approxTime);
          upsertEvent({
            event_id: eid,
            setup_id: setupId,
            market,
            instrument_id: instId,
            display_symbol: disp,
            event_type: 'FIRST_SEEN',
            timeframe: highTf,
            event_time: approxTime,
            detected_at: approxTime,
            backfilled: false,
            prev_grade: null,
            curr_grade: null,
            reason: `舊版觀察紀錄出現（${catName}，無 symbolMeta）`,
            radar_bucket: 'archive',
            priority_score: 30,
            validity_status: 'INSUFFICIENT_DATA',
            data_quality: 'LEGACY_NO_META_APPEARANCE',
            rule_version: V2_RULE_VERSION,
          });
          symbolStates[instId] = {
            instrument_id: instId,
            market,
            display_symbol: disp,
            high_tf: highTf,
            low_tf: lowTf,
            current_setup_id: setupId,
            current_grade: null,
            previous_grade: null,
            phase: 'LEGACY',
            validity_status: 'INSUFFICIENT_DATA',
            first_seen_at: approxTime,
            first_breakout_at: null,
            last_event_id: eid,
            last_event_type: 'FIRST_SEEN',
            last_event_time: approxTime,
            last_scan_time: approxTime,
            last_data_time: null,
            seen_count: 1,
            low_pattern: null,
            spread_pct: null,
            dist_ma60_pct: null,
            reason_summary: '歷史出現（無 symbolMeta）',
            meta: null,
            tv_link: `https://www.tradingview.com/chart/?symbol=${instId}`,
            data_quality: 'LEGACY_NO_META_APPEARANCE',
            timeline: [],
          };
        } else {
          prev.seen_count += 1;
        }
        return;
      }

      if (meta.scanTime && scanTimesByMkt[market]) scanTimesByMkt[market].add(meta.scanTime);
      const scanTime = meta.scanTime || new Date(now).toISOString();
      const dataTime = meta.dataTime || scanTime;
      const boTime = meta.breakoutTime || null;
      const currGrade = meta.grade || null;
      const prevGrade = meta.previousGrade != null ? meta.previousGrade : (prev ? prev.current_grade : null);
      const conf = Array.isArray(meta.confirmation) ? meta.confirmation : [];
      const waiting = Array.isArray(meta.waiting) ? meta.waiting : [];
      const lowPattern = meta.lowPattern || '';

      const anchor = boTime || dataTime;
      const candSetup = buildSetupId(instId, highTf, anchor);
      let setupId = candSetup;
      let isNewSetup = false;
      if (prev && prev.data_quality !== 'LEGACY_NO_META_APPEARANCE') {
        if (prev.current_setup_id !== candSetup) {
          const prevBoMs = Date.parse(prev.first_breakout_at || '');
          const curBoMs = Date.parse(boTime || '');
          const minGapMs = (market === 'CRYPTO' ? 48 : 120) * 3600 * 1000;
          if (Number.isFinite(prevBoMs) && Number.isFinite(curBoMs) && Math.abs(curBoMs - prevBoMs) >= minGapMs) {
            setupId = candSetup;
            isNewSetup = true;
          } else {
            setupId = prev.current_setup_id;
          }
        } else {
          setupId = prev.current_setup_id;
        }
      }

      const isExtended = (typeof meta.distMa60Pct === 'number' && meta.distMa60Pct >= 18) ||
        (typeof meta.spreadPct === 'number' && meta.spreadPct >= 10);
      const validity = isExtended ? 'EXTENDED' : 'ACTIVE';
      const emittedHere = [];

      const pushEv = (evType, tf, evTime, reason) => {
        const eid = canonicalEventId(market, instId, setupId, tf, evType, evTime);
        let prio = EVENT_PRIORITY[evType] || 50;
        if (currGrade === 'S') prio += 15;
        else if (currGrade === 'A') prio += 8;
        if (validity === 'EXTENDED') prio -= 18;
        const ev = {
          event_id: eid,
          setup_id: setupId,
          market,
          instrument_id: instId,
          display_symbol: disp,
          event_type: evType,
          timeframe: tf,
          event_time: evTime,
          detected_at: scanTime,
          backfilled: false,
          prev_grade: prevGrade,
          curr_grade: currGrade,
          reason,
          radar_bucket: EVENT_BUCKET[evType] || 'emerging',
          priority_score: prio,
          validity_status: validity,
          data_quality: 'KNOWN_META_SAMPLE',
          rule_version: V2_RULE_VERSION,
          payload: { lowPattern, confirmation: conf, waiting, spreadPct: meta.spreadPct, distMa60Pct: meta.distMa60Pct, breakoutTime: boTime },
        };
        upsertEvent(ev);
        emittedHere.push(ev);
      };

      if (!prev) {
        pushEv('FIRST_SEEN', highTf, dataTime, `首次進入 RS 觀察（${currGrade || ''}級｜${lowPattern || '結構初現'}）`);
      } else if (isNewSetup) {
        pushEv('NEW_SETUP', highTf, boTime || dataTime, `新波段結構啟動（${currGrade || ''}級）`);
      }
      if (boTime) {
        pushEv('HTF_BREAKOUT', highTf, boTime, `${highTf} 突破前高${meta.priorHigh ? ' ' + meta.priorHigh : ''}${meta.volumeRatio20Avg ? ' · 均量 ' + meta.volumeRatio20Avg + 'x' : ''}`);
      }
      if (prevGrade && currGrade && prevGrade !== currGrade) {
        const pr = GRADE_RANK[prevGrade] ?? -1;
        const cr = GRADE_RANK[currGrade] ?? -1;
        if (cr > pr) pushEv('GRADE_UPGRADE', lowTf, dataTime, `評級升級 ${prevGrade} → ${currGrade}（${conf.join('、') || lowPattern || '轉強'}）`);
        else if (cr < pr) pushEv('GRADE_DOWNGRADE', lowTf, dataTime, `評級調整 ${prevGrade} → ${currGrade}`);
      }
      const prevConf = new Set((prev && prev.meta && prev.meta.confirmation) || []);
      if (conf.some(c => c.includes('回測')) && (!prev || isNewSetup || !Array.from(prevConf).some(c => c.includes('回測')))) {
        pushEv('HTF_RETEST', highTf, dataTime, `${highTf} 回測突破區守穩`);
      }
      if (conf.some(c => c.includes('回踩') || c.includes('收針') || c.includes('突破近高')) && (!prev || isNewSetup || !Array.from(prevConf).some(c => c.includes('回踩') || c.includes('收針')))) {
        pushEv('LTF_CONFIRMATION', lowTf, dataTime, `${lowTf} ${conf.join('、')}`);
      }
      if (lowPattern && (!prev || isNewSetup || (prev.meta && prev.meta.lowPattern) !== lowPattern)) {
        pushEv(lowPattern.includes('緩步') ? 'LTF_STRUCTURE' : 'EARLY_SETUP', lowTf, dataTime, `${lowTf} ${lowPattern}`);
      }

      const headline = emittedHere.length
        ? emittedHere.reduce((a, b) => (b.priority_score > a.priority_score ? b : a), emittedHere[0])
        : null;

      const reasonParts = [];
      if (prevGrade && currGrade && prevGrade !== currGrade) reasonParts.push(`${prevGrade}→${currGrade}`);
      if (conf.length) reasonParts.push(conf.slice(0, 2).join(' · '));
      else if (lowPattern) reasonParts.push(lowPattern);

      symbolStates[instId] = {
        instrument_id: instId,
        market,
        display_symbol: disp,
        high_tf: highTf,
        low_tf: lowTf,
        current_setup_id: setupId,
        current_grade: currGrade,
        previous_grade: prevGrade,
        phase: validity === 'EXTENDED' ? 'EXTENDED' : (currGrade === 'S' ? 'UPGRADED' : (headline && headline.radar_bucket === 'breakout' ? 'BREAKOUT' : 'EMERGING')),
        validity_status: validity,
        first_seen_at: prev ? prev.first_seen_at : (dataTime || scanTime),
        first_breakout_at: (prev && prev.first_breakout_at && !isNewSetup) ? prev.first_breakout_at : boTime,
        last_event_id: headline ? headline.event_id : (prev ? prev.last_event_id : null),
        last_event_type: headline ? headline.event_type : (prev ? prev.last_event_type : null),
        last_event_time: headline ? headline.event_time : (prev ? prev.last_event_time : dataTime),
        last_scan_time: scanTime,
        last_data_time: dataTime,
        seen_count: prev ? prev.seen_count + 1 : 1,
        low_pattern: lowPattern,
        spread_pct: meta.spreadPct ?? null,
        dist_ma60_pct: meta.distMa60Pct ?? null,
        reason_summary: reasonParts.join('｜') || (headline ? headline.reason : ''),
        meta,
        tv_link: meta.tvLink || `https://www.tradingview.com/chart/?symbol=${instId}`,
        data_quality: 'KNOWN_META_SAMPLE',
        timeline: [],
      };
    }

    if (watchList) {
      const symMeta = watchList.symbolMeta || {};
      const cats = [...(watchList.categories || [])].reverse();
      cats.forEach(cat => {
        (cat.symbols || []).forEach(symRaw => {
          const instId = String(symRaw || '').trim().toUpperCase();
          const meta = symMeta[`${cat.name}::${symRaw}`] || symMeta[`${cat.name}::${instId}`] || null;
          processRecord(instId, cat.name, meta);
        });
      });
    }
    if (sFocusList) {
      const sfMeta = sFocusList.symbolMeta || {};
      (sFocusList.categories || []).forEach(cat => {
        (cat.symbols || []).forEach(symRaw => {
          const instId = String(symRaw || '').trim().toUpperCase();
          const meta = sfMeta[`${cat.name}::${symRaw}`] || sfMeta[`${cat.name}::${instId}`] || null;
          if (!meta) return;
          const prev = symbolStates[instId];
          if (prev && prev.last_scan_time === meta.scanTime && prev.current_grade === meta.grade) return;
          processRecord(instId, `s_focus::${cat.name}`, meta);
        });
      });
    }

    const latestEvents = Array.from(eventsById.values()).sort((a, b) => {
      const ta = Date.parse(a.event_time) || 0;
      const tb = Date.parse(b.event_time) || 0;
      return tb - ta || (b.priority_score || 0) - (a.priority_score || 0);
    });

    latestEvents.forEach(ev => {
      const st = symbolStates[ev.instrument_id];
      if (st && st.timeline.length < 20) st.timeline.push(ev);
    });

    return {
      schemaVersion: V2_SCHEMA_VERSION,
      generatedAt: new Date(now).toISOString(),
      source: 'client-synthesized-from-observation',
      scanHealth: { status: 'CLIENT_FALLBACK', totalEventsInDb: latestEvents.length },
      latestEvents,
      symbolStates,
    };
  }

  // --- P0-8: Conflict-Free LWW + Tombstone Cross-Device Sync ---
  function createEmptyV2UserState(deviceId) {
    return {
      schemaVersion: V2_SCHEMA_VERSION,
      deviceId: deviceId || ('dev_' + Math.random().toString(36).slice(2, 10)),
      migratedFromV3At: null,
      migratedFromV1At: null,
      migratedV1UpdatedAt: 0,
      settingsEntry: null,  // LWW entry { value: settings, updatedAt, deleted, deviceId }
      // Each map entry: { value, updatedAt, deleted: boolean, deviceId }
      eventStates: {},      // event_id -> { viewedAt, acknowledgedAt, dismissedAt, exportedAt, notSopReason }
      symbolActions: {},    // instrument_id -> { lastExportedAt, lastViewedEventId, dismissedUpToTime, notSopReason }
      flashItems: {},       // displaySymbol -> { raw, date, addedAt }
      dismissedGroups: {},  // listId::groupName -> { dismissedAt }
      legacyReadMap: {},    // readKey -> { read: boolean }
      humanFeedback: {},    // feedback_id -> human feedback (/rs, research only, not a label)
      patternBookmarks: {}, // case_id -> { case_id, event_id, setup_id, instrument_id, ... } (survives wall clear!)
      patternManualLevels: {}, // case_id -> { consolidation_high, breakout_level, retest_support, ltf_confirm_price, invalidation_level }
      updatedAt: 0,
    };
  }

  function mergeLwwMap(localMap, remoteMap) {
    const out = {};
    const keys = new Set([...Object.keys(localMap || {}), ...Object.keys(remoteMap || {})]);
    keys.forEach(k => {
      const a = localMap && localMap[k];
      const b = remoteMap && remoteMap[k];
      if (!a) { out[k] = { ...b }; return; }
      if (!b) { out[k] = { ...a }; return; }
      const ta = Number(a.updatedAt || 0);
      const tb = Number(b.updatedAt || 0);
      if (tb > ta) {
        out[k] = { ...b };
      } else if (ta > tb) {
        out[k] = { ...a };
      } else {
        // Deterministic tie-breaker: prefer explicit deletion or lexicographically higher deviceId
        if (a.deleted !== b.deleted) {
          out[k] = a.deleted ? { ...a } : { ...b };
        } else {
          out[k] = String(b.deviceId || '') > String(a.deviceId || '') ? { ...b } : { ...a };
        }
      }
    });
    return out;
  }

  function mergeLwwEntry(a, b) {
    if (!a) return b ? JSON.parse(JSON.stringify(b)) : null;
    if (!b) return JSON.parse(JSON.stringify(a));
    const merged = mergeLwwMap({ entry: a }, { entry: b });
    return merged.entry || null;
  }

  function parseIsoMs(iso) {
    const ms = Date.parse(iso || '');
    return Number.isFinite(ms) ? ms : -1;
  }

  function mergeEventStateEntry(a, b) {
    if (!a) return JSON.parse(JSON.stringify(b));
    if (!b) return JSON.parse(JSON.stringify(a));
    const ta = Number(a.updatedAt || 0);
    const tb = Number(b.updatedAt || 0);
    // Preserve explicit LWW tombstone deletion (e.g. wall:: entries cleared by restoreWallWatchList)
    if (a.deleted || b.deleted) {
      if (a.deleted && b.deleted) return tb >= ta ? { ...b } : { ...a };
      if (a.deleted && ta >= tb) return { ...a };
      if (b.deleted && tb >= ta) return { ...b };
      return a.deleted ? { ...b } : { ...a };
    }
    const va = (a.value && typeof a.value === 'object') ? a.value : {};
    const vb = (b.value && typeof b.value === 'object') ? b.value : {};
    const newer = tb > ta ? vb : va;
    const older = tb > ta ? va : vb;
    const mergedVal = { ...older, ...newer };

    // 1. viewedAt: monotonic union (never lose viewed status; keep earliest timestamp for analytics)
    const aViewMs = parseIsoMs(va.viewedAt);
    const bViewMs = parseIsoMs(vb.viewedAt);
    if (aViewMs >= 0 && bViewMs >= 0) mergedVal.viewedAt = aViewMs <= bViewMs ? va.viewedAt : vb.viewedAt;
    else if (aViewMs >= 0) mergedVal.viewedAt = va.viewedAt;
    else if (bViewMs >= 0) mergedVal.viewedAt = vb.viewedAt;

    // 2. dismissedAt vs dismissedClearedAt: passive viewedAt touch (actionMs = -1) NEVER erases dismiss/restore!
    const dismissActionInfo = (v, entryTs) => {
      const disMs = parseIsoMs(v.dismissedAt);
      const clrMs = parseIsoMs(v.dismissedClearedAt);
      if (disMs >= 0 && disMs >= clrMs) return { actionMs: disMs, dismissed: true, dismissedAt: v.dismissedAt, dismissedClearedAt: v.dismissedClearedAt || null };
      if (clrMs >= 0) return { actionMs: clrMs, dismissed: false, dismissedAt: null, dismissedClearedAt: v.dismissedClearedAt };
      // Legacy explicit restore sets dismissedAt: null explicitly (whereas markEventViewed omits the key)
      if (Object.prototype.hasOwnProperty.call(v, 'dismissedAt') && v.dismissedAt === null) {
        return { actionMs: entryTs, dismissed: false, dismissedAt: null, dismissedClearedAt: v.dismissedClearedAt || null };
      }
      return { actionMs: -1, dismissed: false, dismissedAt: null, dismissedClearedAt: null };
    };
    const da = dismissActionInfo(va, ta);
    const db = dismissActionInfo(vb, tb);
    if (da.actionMs >= 0 || db.actionMs >= 0) {
      let pick;
      if (db.actionMs > da.actionMs) pick = db;
      else if (da.actionMs > db.actionMs) pick = da;
      else pick = da.dismissed ? da : db;
      mergedVal.dismissedAt = pick.dismissedAt;
      if (pick.dismissedClearedAt) mergedVal.dismissedClearedAt = pick.dismissedClearedAt;
      else if ('dismissedClearedAt' in mergedVal) mergedVal.dismissedClearedAt = null;
    }

    // 3. acknowledgedAt vs ackClearedAt: passive viewedAt touch NEVER erases acknowledge/un-ack!
    const ackActionInfo = (v, entryTs) => {
      const ackMs = parseIsoMs(v.acknowledgedAt);
      const clrMs = parseIsoMs(v.ackClearedAt);
      if (ackMs >= 0 && ackMs >= clrMs) return { actionMs: ackMs, acked: true, acknowledgedAt: v.acknowledgedAt, ackClearedAt: v.ackClearedAt || null };
      if (clrMs >= 0) return { actionMs: clrMs, acked: false, acknowledgedAt: null, ackClearedAt: v.ackClearedAt };
      if (Object.prototype.hasOwnProperty.call(v, 'acknowledgedAt') && v.acknowledgedAt === null) {
        return { actionMs: entryTs, acked: false, acknowledgedAt: null, ackClearedAt: v.ackClearedAt || null };
      }
      return { actionMs: -1, acked: false, acknowledgedAt: null, ackClearedAt: null };
    };
    const aa = ackActionInfo(va, ta);
    const ab = ackActionInfo(vb, tb);
    if (aa.actionMs >= 0 || ab.actionMs >= 0) {
      let pick;
      if (ab.actionMs > aa.actionMs) pick = ab;
      else if (aa.actionMs > ab.actionMs) pick = aa;
      else pick = aa.acked ? aa : ab;
      mergedVal.acknowledgedAt = pick.acknowledgedAt;
      if (pick.ackClearedAt) mergedVal.ackClearedAt = pick.ackClearedAt;
      else if ('ackClearedAt' in mergedVal) mergedVal.ackClearedAt = null;
    }

    // 4. notSopReason: preserve unless explicitly updated/cleared
    const sopTs = (v, entryTs) => {
      const explicit = parseIsoMs(v.notSopUpdatedAt);
      if (explicit >= 0) return explicit;
      return Object.prototype.hasOwnProperty.call(v, 'notSopReason') ? entryTs : -1;
    };
    const sa = sopTs(va, ta);
    const sb = sopTs(vb, tb);
    if (sa >= 0 || sb >= 0) {
      const src = sb > sa ? vb : (sa > sb ? va : (vb.notSopReason ? vb : va));
      mergedVal.notSopReason = src.notSopReason ?? null;
      if (src.notSopUpdatedAt) mergedVal.notSopUpdatedAt = src.notSopUpdatedAt;
    }

    // 5. If this event is dismissed and either side compacted it (`purged: true`),
    // keep ONLY the minimal private tombstone so older/offline devices never re-bloat it.
    if (mergedVal.dismissedAt && (va.purged || vb.purged)) {
      return {
        value: { dismissedAt: mergedVal.dismissedAt, purged: true },
        deleted: false,
        updatedAt: Math.max(ta, tb),
        deviceId: tb > ta ? (b.deviceId || a.deviceId) : (a.deviceId || b.deviceId),
      };
    }

    return {
      value: mergedVal,
      deleted: false,
      updatedAt: Math.max(ta, tb),
      deviceId: tb > ta ? (b.deviceId || a.deviceId) : (a.deviceId || b.deviceId),
    };
  }

  function mergeEventStatesMap(localMap, remoteMap) {
    const out = {};
    const keys = new Set([...Object.keys(localMap || {}), ...Object.keys(remoteMap || {})]);
    keys.forEach(k => {
      out[k] = mergeEventStateEntry(localMap && localMap[k], remoteMap && remoteMap[k]);
    });
    return out;
  }

  function mergeSymbolActionEntry(a, b) {
    if (!a) return JSON.parse(JSON.stringify(b));
    if (!b) return JSON.parse(JSON.stringify(a));
    const ta = Number(a.updatedAt || 0);
    const tb = Number(b.updatedAt || 0);
    if (a.deleted || b.deleted) {
      if (a.deleted && b.deleted) return tb >= ta ? { ...b } : { ...a };
      if (a.deleted && ta >= tb) return { ...a };
      if (b.deleted && tb >= ta) return { ...b };
      return a.deleted ? { ...b } : { ...a };
    }
    const va = (a.value && typeof a.value === 'object') ? a.value : {};
    const vb = (b.value && typeof b.value === 'object') ? b.value : {};
    const newer = tb > ta ? vb : va;
    const older = tb > ta ? va : vb;
    const mergedVal = { ...older, ...newer };

    // 1. lastExportedAt: independent latest timestamp
    const ea = parseIsoMs(va.lastExportedAt);
    const eb = parseIsoMs(vb.lastExportedAt);
    if (ea >= 0 || eb >= 0) {
      mergedVal.lastExportedAt = eb > ea ? vb.lastExportedAt : va.lastExportedAt;
    }

    // 2. Dismissal state (dismissedSnapshot / dismissedAt / dismissedUpToTime vs dismissedClearedAt)
    // An unrelated lastExportedAt write has actionMs = -1 and NEVER erases dismissedSnapshot!
    const symDismissInfo = (v, entryTs) => {
      const snapDisMs = parseIsoMs(v.dismissedSnapshot && v.dismissedSnapshot.dismissedAt);
      const disMs = Math.max(parseIsoMs(v.dismissedAt), snapDisMs);
      const cutMs = parseIsoMs(v.dismissedUpToTime);
      const clrMs = parseIsoMs(v.dismissedClearedAt);
      const activeMs = Math.max(disMs, cutMs);
      if (activeMs >= 0 && activeMs >= clrMs) {
        return {
          actionMs: Math.max(activeMs, entryTs),
          dismissed: true,
          dismissedAt: v.dismissedAt || (v.dismissedSnapshot && v.dismissedSnapshot.dismissedAt) || null,
          dismissedSnapshot: v.dismissedSnapshot ? JSON.parse(JSON.stringify(v.dismissedSnapshot)) : null,
          dismissedUpToTime: v.dismissedUpToTime || null,
          legacyStringMigrated: v.legacyStringMigrated,
          dismissedClearedAt: v.dismissedClearedAt || null,
        };
      }
      if (clrMs >= 0) {
        return { actionMs: clrMs, dismissed: false, dismissedAt: null, dismissedSnapshot: null, dismissedUpToTime: null, legacyStringMigrated: false, dismissedClearedAt: v.dismissedClearedAt };
      }
      if ((Object.prototype.hasOwnProperty.call(v, 'dismissedSnapshot') && v.dismissedSnapshot === null)
          || (Object.prototype.hasOwnProperty.call(v, 'dismissedUpToTime') && v.dismissedUpToTime === null)
          || (Object.prototype.hasOwnProperty.call(v, 'dismissedAt') && v.dismissedAt === null)) {
        return { actionMs: entryTs, dismissed: false, dismissedAt: null, dismissedSnapshot: null, dismissedUpToTime: null, legacyStringMigrated: false, dismissedClearedAt: v.dismissedClearedAt || null };
      }
      return { actionMs: -1, dismissed: false };
    };
    const da = symDismissInfo(va, ta);
    const db = symDismissInfo(vb, tb);
    if (da.actionMs >= 0 || db.actionMs >= 0) {
      let pick;
      if (db.actionMs > da.actionMs) pick = db;
      else if (da.actionMs > db.actionMs) pick = da;
      else pick = da.dismissed ? da : db;
      mergedVal.dismissedAt = pick.dismissedAt;
      mergedVal.dismissedSnapshot = pick.dismissedSnapshot;
      mergedVal.dismissedUpToTime = pick.dismissedUpToTime;
      if (pick.legacyStringMigrated !== undefined) mergedVal.legacyStringMigrated = pick.legacyStringMigrated;
      if (pick.dismissedClearedAt) mergedVal.dismissedClearedAt = pick.dismissedClearedAt;
      else if ('dismissedClearedAt' in mergedVal) mergedVal.dismissedClearedAt = null;
    }

    if (mergedVal.dismissedAt && (va.purged || vb.purged)) {
      const compactVal = {
        dismissedAt: mergedVal.dismissedAt,
        dismissedSnapshot: compactStructuralSnapshot(mergedVal.dismissedSnapshot),
        purged: true,
      };
      if (mergedVal.dismissedUpToTime) compactVal.dismissedUpToTime = mergedVal.dismissedUpToTime;
      if (mergedVal.lastExportedAt) compactVal.lastExportedAt = mergedVal.lastExportedAt;
      return {
        value: compactVal,
        deleted: false,
        updatedAt: Math.max(ta, tb),
        deviceId: tb > ta ? (b.deviceId || a.deviceId) : (a.deviceId || b.deviceId),
      };
    }

    return {
      value: mergedVal,
      deleted: false,
      updatedAt: Math.max(ta, tb),
      deviceId: tb > ta ? (b.deviceId || a.deviceId) : (a.deviceId || b.deviceId),
    };
  }

  function mergeSymbolActionsMap(localMap, remoteMap) {
    const out = {};
    const keys = new Set([...Object.keys(localMap || {}), ...Object.keys(remoteMap || {})]);
    keys.forEach(k => {
      out[k] = mergeSymbolActionEntry(localMap && localMap[k], remoteMap && remoteMap[k]);
    });
    return out;
  }

  function isV2UserStateNonEmpty(st) {
    if (!st || typeof st !== 'object') return false;
    const maps = ['eventStates', 'symbolActions', 'flashItems', 'dismissedGroups', 'legacyReadMap', 'humanFeedback', 'patternBookmarks', 'patternManualLevels'];
    if (st.settingsEntry && !st.settingsEntry.deleted && st.settingsEntry.value) return true;
    return maps.some(k => st[k] && typeof st[k] === 'object' && Object.keys(st[k]).length > 0);
  }

  /**
   * Surgical client overlay: when observation.json arrives minutes before scanner-events.json
   * (e.g., split multi-batch pushes), ONLY overlay symbols whose observation scanTime is
   * strictly newer than scanner-events.json — never clobbering existing evt_... IDs with evt_js_...
   */
  function applyObservationOverlay(scannerEventsPayload, observationLists, obsUpdatedAt) {
    if (!scannerEventsPayload && observationLists && observationLists.length) {
      return synthesizeEventsFromObservation(observationLists);
    }
    if (!scannerEventsPayload || !observationLists || !observationLists.length) {
      return scannerEventsPayload;
    }
    const obsMs = Date.parse(obsUpdatedAt || '');
    const evObsMs = Date.parse((scannerEventsPayload.scanHealth && scannerEventsPayload.scanHealth.sourceObservationUpdatedAt) || '');
    if (!Number.isFinite(obsMs) || (Number.isFinite(evObsMs) && obsMs <= evObsMs)) {
      return scannerEventsPayload;
    }
    const freshClient = synthesizeEventsFromObservation(observationLists);
    const baseStates = scannerEventsPayload.symbolStates || {};
    const mergedStates = { ...baseStates };
    const updatedInstIds = new Set();

    // Index existing latest scan time by canonical key so BINANCE:X and X are compared accurately
    const existingMsByCanon = new Map();
    Object.keys(baseStates).forEach(k => {
      const s = baseStates[k];
      if (!s) return;
      const ck = canonicalInstrumentKey(k, s.market, s.meta && s.meta.exchange, s.meta && s.meta.contract_type);
      const ms = Date.parse(s.last_scan_time || s.last_event_time || '') || 0;
      if (ms > (existingMsByCanon.get(ck) || 0)) existingMsByCanon.set(ck, ms);
    });

    Object.keys(freshClient.symbolStates || {}).forEach(k => {
      const fsState = freshClient.symbolStates[k];
      if (!fsState) return;
      const ck = canonicalInstrumentKey(k, fsState.market, fsState.meta && fsState.meta.exchange, fsState.meta && fsState.meta.contract_type);
      const freshMs = Date.parse(fsState.last_scan_time || fsState.last_event_time || '') || 0;
      const existMs = existingMsByCanon.get(ck) || 0;
      if (freshMs > existMs) {
        mergedStates[k] = fsState;
        updatedInstIds.add(k);
      }
    });

    if (updatedInstIds.size === 0) {
      return scannerEventsPayload;
    }

    const overlayEvents = (freshClient.latestEvents || []).filter(e => e && updatedInstIds.has(e.instrument_id));
    const evMap = new Map();
    [...(scannerEventsPayload.latestEvents || []), ...overlayEvents].forEach(e => {
      if (e && e.event_id) evMap.set(e.event_id, e);
    });
    const mergedLatestEvents = [...evMap.values()].sort((a, b) => (Date.parse(b.event_time) || 0) - (Date.parse(a.event_time) || 0));

    return {
      ...scannerEventsPayload,
      generatedAt: freshClient.generatedAt,
      symbolStates: mergedStates,
      latestEvents: mergedLatestEvents,
      scanHealth: {
        ...(scannerEventsPayload.scanHealth || {}),
        clientOverlayApplied: true,
        clientOverlaySymbols: updatedInstIds.size,
      },
    };
  }

  function mergeV2SyncStates(localState, remoteState) {
    if (!localState) return remoteState ? JSON.parse(JSON.stringify(remoteState)) : createEmptyV2UserState();
    if (!remoteState) return JSON.parse(JSON.stringify(localState));
    const lw = localState.upgradePurgeWatermark || null;
    const rw = remoteState.upgradePurgeWatermark || null;
    let upgradePurgeWatermark = null;
    if (lw || rw) {
      const lt = Number((lw && lw.updatedAt) || 0);
      const rt = Number((rw && rw.updatedAt) || 0);
      upgradePurgeWatermark = rt > lt ? JSON.parse(JSON.stringify(rw)) : JSON.parse(JSON.stringify(lw));
    }
    return {
      schemaVersion: V2_SCHEMA_VERSION,
      deviceId: localState.deviceId || remoteState.deviceId,
      migratedFromV3At: localState.migratedFromV3At || remoteState.migratedFromV3At || null,
      migratedFromV1At: [localState.migratedFromV1At, remoteState.migratedFromV1At].filter(Boolean).sort().pop() || null,
      migratedV1UpdatedAt: Math.max(Number(localState.migratedV1UpdatedAt || 0), Number(remoteState.migratedV1UpdatedAt || 0)),
      upgradePurgeWatermark,
      settingsEntry: mergeLwwEntry(localState.settingsEntry, remoteState.settingsEntry),
      eventStates: mergeEventStatesMap(localState.eventStates, remoteState.eventStates),
      symbolActions: mergeSymbolActionsMap(localState.symbolActions, remoteState.symbolActions),
      flashItems: mergeLwwMap(localState.flashItems, remoteState.flashItems),
      dismissedGroups: mergeLwwMap(localState.dismissedGroups, remoteState.dismissedGroups),
      legacyReadMap: mergeLwwMap(localState.legacyReadMap, remoteState.legacyReadMap),
      humanFeedback: mergeLwwMap(localState.humanFeedback, remoteState.humanFeedback),
      patternBookmarks: mergeLwwMap(localState.patternBookmarks, remoteState.patternBookmarks),
      patternManualLevels: mergeLwwMap(localState.patternManualLevels, remoteState.patternManualLevels),
      updatedAt: Math.max(Number(localState.updatedAt || 0), Number(remoteState.updatedAt || 0)),
    };
  }

  function setLwwEntry(map, key, value, deleted, deviceId, nowMs) {
    const ts = Math.max(Number(nowMs || Date.now()), ((map[key] && map[key].updatedAt) || 0) + 1);
    map[key] = {
      value: value === undefined ? null : value,
      deleted: !!deleted,
      updatedAt: ts,
      deviceId: deviceId || 'local',
    };
    return ts;
  }

  function getLwwValue(map, key) {
    const entry = map && map[key];
    if (!entry || entry.deleted) return null;
    return entry.value;
  }

  // --- Human Feedback (/rs) + V2.2 Pattern Bookmark linkage: research guidance only, NEVER a training label ---
  // Stored in rs-sync-v2 state.humanFeedback (LWW map keyed by feedback_id);
  // Muse syncs it into SQLite human_feedback with feedback_id dedupe and case_id FK.
  const HUMAN_FEEDBACK_TYPES = [
    { id: 'POSITIVE_CASE', label: '優質判讀' },
    { id: 'LATE_DETECTION', label: '偵測太晚' },
    { id: 'SUSPECTED_MISS', label: '疑似漏判' },
    { id: 'SUSPECTED_FALSE_POSITIVE', label: '疑似誤判' },
    { id: 'ANALYSIS_DIFFERENCE', label: '判讀差異' },
    { id: 'PATTERN_BOOKMARK', label: '收藏研究案例' },
    { id: 'KEY_LEVEL_NOTE', label: '關鍵價位註記' },
  ];
  function createHumanFeedbackId() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    return 'fb_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
  }
  function addHumanFeedback(v2UserState, input) {
    if (!v2UserState || !input) return null;
    if (!HUMAN_FEEDBACK_TYPES.some(t => t.id === input.feedback_type)) return null;
    v2UserState.humanFeedback = v2UserState.humanFeedback || {};
    const feedbackId = input.feedback_id || createHumanFeedbackId();
    const existing = getLwwValue(v2UserState.humanFeedback, feedbackId);
    if (existing) return existing; // feedback_id dedupe: never double-write
    const value = {
      feedback_id: feedbackId,
      instrument_id: input.instrument_id || null,
      display_symbol: input.display_symbol || null,
      market: input.market || null,
      setup_id: input.setup_id || null,
      event_id: input.event_id || null,
      case_id: input.case_id || null,
      feedback_at: input.feedback_at || new Date().toISOString(),
      feedback_type: input.feedback_type,
      user_text: String(input.user_text || '').slice(0, 500),
      source: input.source || 'web_card',
      ai_judgment: input.ai_judgment || null,
      rule_version: input.rule_version || null,
      market_context: input.market_context || null,
      is_bookmark: !!input.is_bookmark,
      research_priority: Number(input.research_priority || 0),
      snapshot_ref: input.snapshot_ref || null,
      research_status: 'PENDING',
    };
    setLwwEntry(v2UserState.humanFeedback, feedbackId, value, false, v2UserState.deviceId);
    return value;
  }
  function listHumanFeedback(v2UserState) {
    return Object.values((v2UserState && v2UserState.humanFeedback) || {})
      .filter(e => e && !e.deleted && e.value)
      .map(e => e.value)
      .sort((a, b) => String(b.feedback_at || '').localeCompare(String(a.feedback_at || '')));
  }

  // --- V2.2 Precursor Pattern Library Bookmarks & Private Manual Key Levels ---
  // Survives clearing the RS Scanner wall; synced privately via Firebase rs-sync-v2 (never pushed to public GitHub).
  function makeBookmarkKey(input) {
    if (input && input.case_id) return String(input.case_id);
    const mkt = String((input && input.market) || inferMarket(input && input.instrument_id)).toUpperCase();
    const inst = String((input && input.instrument_id) || (input && input.display_symbol) || '').trim().toUpperCase();
    const stp = String((input && input.setup_id) || (input && input.event_id) || 'manual');
    return 'bm_' + fnv1aHex(`${mkt}|${inst}|${stp}`);
  }
  function isPatternBookmarked(v2UserState, keyOrObj) {
    if (!v2UserState || !v2UserState.patternBookmarks) return false;
    const key = typeof keyOrObj === 'string' ? keyOrObj : makeBookmarkKey(keyOrObj);
    return !!getLwwValue(v2UserState.patternBookmarks, key);
  }
  function togglePatternBookmark(v2UserState, input, nowMs) {
    if (!v2UserState || !input) return { bookmarked: false, key: null };
    v2UserState.patternBookmarks = v2UserState.patternBookmarks || {};
    const key = makeBookmarkKey(input);
    const exists = !!getLwwValue(v2UserState.patternBookmarks, key);
    if (exists) {
      setLwwEntry(v2UserState.patternBookmarks, key, null, true, v2UserState.deviceId, nowMs);
      return { bookmarked: false, key };
    }
    const tsIso = new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();
    const mkt = String(input.market || inferMarket(input.instrument_id)).toUpperCase();
    const record = {
      case_id: key,
      instrument_id: String(input.instrument_id || '').trim().toUpperCase(),
      display_symbol: input.display_symbol || displaySymbolOf(input.instrument_id),
      market: mkt,
      setup_id: input.setup_id || null,
      event_id: input.event_id || null,
      high_tf: input.high_tf || (mkt === 'CRYPTO' ? '4H' : '1D'),
      low_tf: input.low_tf || (mkt === 'CRYPTO' ? '30M' : '1H'),
      as_of_time: input.as_of_time || tsIso,
      original_grade: input.original_grade || null,
      key_levels: input.key_levels || {},
      data_ref: input.data_ref || null,
      note: String(input.note || '').slice(0, 500),
      research_priority: Number(input.research_priority || 1),
      bookmarkedAt: tsIso,
    };
    setLwwEntry(v2UserState.patternBookmarks, key, record, false, v2UserState.deviceId, nowMs);
    // Also link into V2.1 humanFeedback with deterministic feedback_id dedupe (reuses human_feedback!)
    addHumanFeedback(v2UserState, {
      feedback_id: `fb_bm_${key}`,
      case_id: key,
      instrument_id: record.instrument_id,
      display_symbol: record.display_symbol,
      market: record.market,
      setup_id: record.setup_id,
      event_id: record.event_id,
      feedback_type: 'PATTERN_BOOKMARK',
      user_text: record.note || '從掃圖卡片收藏為研究案例（代表值得研究，不代表確定成功）',
      source: input.source || 'web_pattern_bookmark',
      is_bookmark: true,
      research_priority: record.research_priority,
      snapshot_ref: { high_tf: record.high_tf, low_tf: record.low_tf, as_of_time: record.as_of_time, key_levels: record.key_levels },
      rule_version: V2_RULE_VERSION,
    });
    return { bookmarked: true, key, record };
  }
  function listPatternBookmarks(v2UserState) {
    return Object.values((v2UserState && v2UserState.patternBookmarks) || {})
      .filter(e => e && !e.deleted && e.value)
      .map(e => e.value)
      .sort((a, b) => String(b.bookmarkedAt || '').localeCompare(String(a.bookmarkedAt || '')));
  }
  function setManualKeyLevel(v2UserState, caseId, levelsObj, nowMs) {
    if (!v2UserState || !caseId) return null;
    v2UserState.patternManualLevels = v2UserState.patternManualLevels || {};
    const clean = {};
    ['consolidation_high', 'breakout_level', 'retest_support', 'ltf_confirm_price', 'invalidation_level'].forEach(k => {
      const v = levelsObj && levelsObj[k];
      if (v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v))) clean[k] = Number(v);
    });
    setLwwEntry(v2UserState.patternManualLevels, String(caseId), clean, Object.keys(clean).length === 0, v2UserState.deviceId, nowMs);
    return clean;
  }
  function getManualKeyLevel(v2UserState, caseId) {
    return getLwwValue(v2UserState && v2UserState.patternManualLevels, String(caseId)) || null;
  }


  // --- P0-5 / Sec 14 #11: Non-destructive v3 -> v2 Migration (Rollback-safe) ---
  function migrateV3StorageToV2(v3Data, deviceId, nowMs) {
    const ts = Number.isFinite(nowMs) ? nowMs : Date.now();
    const st = createEmptyV2UserState(deviceId);
    st.migratedFromV3At = new Date(ts).toISOString();
    st.updatedAt = ts;

    // 1. Flash items
    const flashArr = Array.isArray(v3Data && v3Data.flash) ? v3Data.flash : [];
    flashArr.forEach(item => {
      if (item && item.raw) {
        const key = displaySymbolOf(item.raw);
        setLwwEntry(st.flashItems, key, { raw: item.raw, date: item.date || new Date(ts).toISOString().slice(0, 10) }, false, deviceId, ts);
      }
    });

    // 2. Legacy readMap -> legacyReadMap
    const readMap = (v3Data && v3Data.readMap) || {};
    Object.keys(readMap).forEach(rk => {
      if (readMap[rk]) {
        setLwwEntry(st.legacyReadMap, rk, { read: true }, false, deviceId, ts);
      }
    });

    // 3. Legacy watchRemoved -> symbolActions.dismissedUpToTime (NEVER blocks future new events!)
    const watchRemoved = (v3Data && v3Data.watchRemoved) || {};
    Object.keys(watchRemoved).forEach(listId => {
      const arr = Array.isArray(watchRemoved[listId]) ? watchRemoved[listId] : [];
      arr.forEach(entry => {
        if (typeof entry === 'string') {
          // Legacy string entry: ONLY suppresses pre-migration events (capped at migration timestamp - 1s)
          // and NEVER blocks s_focus or any brand-new event_id after migration!
          if (listId === 's_focus') return;
          const disp = displaySymbolOf(entry);
          const cutoffIso = new Date(ts - 1000).toISOString();
          setLwwEntry(st.symbolActions, `legacy::${disp}`, {
            dismissedUpToTime: cutoffIso,
            legacyStringMigrated: true,
          }, false, deviceId, ts);
        } else if (entry && entry.s) {
          const disp = displaySymbolOf(entry.s);
          const scanIso = entry.scan || new Date(ts - 1000).toISOString();
          const prev = getLwwValue(st.symbolActions, `legacy::${disp}`);
          if (!prev || (prev.dismissedUpToTime || '') < scanIso) {
            setLwwEntry(st.symbolActions, `legacy::${disp}`, {
              dismissedUpToTime: scanIso,
              legacyStringMigrated: false,
            }, false, deviceId, ts);
          }
        }
      });
    });

    // 4. Legacy watchRemovedGroups -> dismissedGroups with timestamp (only hides groups created <= dismissedAt)
    const watchGroups = (v3Data && v3Data.watchRemovedGroups) || {};
    Object.keys(watchGroups).forEach(listId => {
      if (listId === 's_focus') return; // Never let s_focus group removal block future S signals
      const arr = Array.isArray(watchGroups[listId]) ? watchGroups[listId] : [];
      arr.forEach(groupName => {
        setLwwEntry(st.dismissedGroups, `${listId}::${groupName}`, { dismissedAt: new Date(ts).toISOString() }, false, deviceId, ts);
      });
    });

    // 5. Legacy settings (v3 local key) -> synced settingsEntry, only as a baseline
    if (v3Data && v3Data.settings && typeof v3Data.settings === 'object' && !st.settingsEntry) {
      st.settingsEntry = { value: JSON.parse(JSON.stringify(v3Data.settings)), updatedAt: ts, deleted: false, deviceId: deviceId || 'local' };
    }

    return st;
  }

  // Formal-switch migration: V1 Firebase doc `rs-sync` ({flash, readMap,
  // watchRemoved, watchRemovedGroups}) + local V1 settings -> rs-sync-v2 state.
  // No-loss + no-resurrection rules:
  // - Entries are stamped with the V1 doc's updatedAt (not migration time), so any
  //   newer V2 tombstone/edit always wins a later merge.
  // - Any key already present in V2 (including a flash tombstone) is left untouched:
  //   a symbol deleted in V2 is never re-added from the stale V1 doc.
  // - Settings only seed settingsEntry when V2 has none (call after merging the
  //   remote rs-sync-v2 doc), so synced settings are never overwritten by a
  //   device that merely logs in late with old local settings.
  function migrateV1SyncStateToV2(existingState, v1State, options) {
    const opts = options || {};
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const deviceId = opts.deviceId || (existingState && existingState.deviceId) || 'local';
    const v1UpdatedAt = Number(opts.v1UpdatedAt || 0) || 0;
    const entryTs = Math.min(v1UpdatedAt || nowMs, nowMs);
    const st = existingState ? mergeV2SyncStates(existingState, null) : createEmptyV2UserState(deviceId);
    st.deviceId = (existingState && existingState.deviceId) || deviceId;
    const report = { flashAdded: 0, readAdded: 0, removedAdded: 0, groupsAdded: 0, settingsSeeded: false, skippedExisting: 0 };
    const v1 = v1State || {};

    (Array.isArray(v1.flash) ? v1.flash : []).forEach(item => {
      if (!item || !item.raw) return;
      const key = displaySymbolOf(item.raw);
      if (st.flashItems[key]) { report.skippedExisting++; return; }
      setLwwEntry(st.flashItems, key, { raw: item.raw, date: item.date || new Date(entryTs).toISOString().slice(0, 10), ...(item.addedAt ? { addedAt: item.addedAt } : {}) }, false, deviceId, entryTs);
      report.flashAdded++;
    });

    Object.keys(v1.readMap || {}).forEach(rk => {
      if (!v1.readMap[rk]) return;
      if (st.legacyReadMap[rk]) { report.skippedExisting++; return; }
      setLwwEntry(st.legacyReadMap, rk, { read: true }, false, deviceId, entryTs);
      report.readAdded++;
    });

    Object.keys(v1.watchRemoved || {}).forEach(listId => {
      if (listId === 's_focus') return;
      (Array.isArray(v1.watchRemoved[listId]) ? v1.watchRemoved[listId] : []).forEach(entry => {
        const rawSym = typeof entry === 'string' ? entry : (entry && entry.s);
        if (!rawSym) return;
        const key = `legacy::${displaySymbolOf(rawSym)}`;
        if (st.symbolActions[key]) { report.skippedExisting++; return; }
        const cutoffIso = (entry && entry.scan) || new Date(entryTs - 1000).toISOString();
        setLwwEntry(st.symbolActions, key, { dismissedUpToTime: cutoffIso, legacyStringMigrated: typeof entry === 'string' }, false, deviceId, entryTs);
        report.removedAdded++;
      });
    });

    Object.keys(v1.watchRemovedGroups || {}).forEach(listId => {
      if (listId === 's_focus') return;
      (Array.isArray(v1.watchRemovedGroups[listId]) ? v1.watchRemovedGroups[listId] : []).forEach(groupName => {
        const key = `${listId}::${groupName}`;
        if (st.dismissedGroups[key]) { report.skippedExisting++; return; }
        setLwwEntry(st.dismissedGroups, key, { dismissedAt: new Date(entryTs).toISOString() }, false, deviceId, entryTs);
        report.groupsAdded++;
      });
    });

    if (opts.settings && typeof opts.settings === 'object' && !st.settingsEntry) {
      st.settingsEntry = { value: JSON.parse(JSON.stringify(opts.settings)), updatedAt: nowMs, deleted: false, deviceId };
      report.settingsSeeded = true;
    }

    if (v1UpdatedAt > Number(st.migratedV1UpdatedAt || 0)) st.migratedV1UpdatedAt = v1UpdatedAt;
    st.migratedFromV1At = new Date(nowMs).toISOString();
    st.updatedAt = Math.max(Number(st.updatedAt || 0), nowMs);
    return { state: st, report };
  }

  // Check if an event is currently dismissed (event-scoped: new event_id or newer event_time ALWAYS surfaces!)
  function isEventDismissed(v2UserState, event) {
    if (!v2UserState || !event) return false;
    // 1. Direct event_id dismissal
    const evRec = getLwwValue(v2UserState.eventStates, event.event_id);
    if (evRec && evRec.dismissedAt) return true;

    // 2. Symbol-level dismissedUpToTime (from legacy migration or clear-radar action)
    const symRec = getLwwValue(v2UserState.symbolActions, event.instrument_id)
      || getLwwValue(v2UserState.symbolActions, `legacy::${event.display_symbol}`);
    if (symRec && symRec.dismissedUpToTime) {
      // Important: GRADE_UPGRADE to S or NEW_SETUP after dismissal ALWAYS breaks through legacy string blocks
      const evMs = Date.parse(event.event_time || '');
      const cutMs = Date.parse(symRec.dismissedUpToTime || '');
      if (Number.isFinite(evMs) && Number.isFinite(cutMs)) {
        if (evMs <= cutMs) return true;
      }
    }
    return false;
  }

  function isEventAcknowledged(v2UserState, event) {
    if (!v2UserState || !event) return false;
    const evRec = getLwwValue(v2UserState.eventStates, event.event_id);
    return !!(evRec && evRec.acknowledgedAt);
  }

  function isEventViewed(v2UserState, event) {
    if (!v2UserState || !event) return false;
    const evRec = getLwwValue(v2UserState.eventStates, event.event_id);
    return !!(evRec && evRec.viewedAt);
  }

  function getSymbolExportedAt(v2UserState, instrumentId, displaySymbol, sinceIso) {
    if (!v2UserState) return null;
    const rec = getLwwValue(v2UserState.symbolActions, instrumentId)
      || getLwwValue(v2UserState.symbolActions, `sym::${displaySymbol}`);
    const exportedAt = (rec && rec.lastExportedAt) || null;
    if (!exportedAt || !sinceIso) return exportedAt;
    // EXPORTED is per-signal: an export that predates the current (new) event
    // must not mark the new event as exported.
    const expMs = Date.parse(exportedAt);
    const sinceMs = Date.parse(sinceIso);
    if (Number.isFinite(expMs) && Number.isFinite(sinceMs) && expMs < sinceMs) return null;
    return exportedAt;
  }

  function getEventLifecycle(v2UserState, event, instrumentId, displaySymbol) {
    const rec = (event && getLwwValue(v2UserState && v2UserState.eventStates, event.event_id)) || {};
    const sinceIso = event && (event.detected_at || event.event_time);
    const exportedAt = getSymbolExportedAt(v2UserState, instrumentId || (event && event.instrument_id), displaySymbol || (event && event.display_symbol), sinceIso);
    const lifecycle = {
      viewedAt: rec.viewedAt || null,
      acknowledgedAt: rec.acknowledgedAt || null,
      dismissedAt: rec.dismissedAt || null,
      exportedAt: exportedAt || null,
      viewed: !!rec.viewedAt,
      acknowledged: !!rec.acknowledgedAt,
      dismissed: !!rec.dismissedAt,
      exported: !!exportedAt,
    };
    // Distinct states: DISMISSED/ACKNOWLEDGED/VIEWED are mutually exclusive as the
    // headline status; EXPORTED is an independent flag that can co-exist.
    lifecycle.status = lifecycle.dismissed ? 'DISMISSED'
      : lifecycle.acknowledged ? 'ACKNOWLEDGED'
      : lifecycle.viewed ? 'VIEWED' : 'UNSEEN';
    return lifecycle;
  }

  // --- Radar Card Builder (V2.4: Strictly 1 Card per Canonical Instrument, Mutually Exclusive Zones) ---
  function buildRadarCards(scannerEventsData, v2UserState, options) {
    const opts = options || {};
    const marketFilter = opts.market || 'ALL';
    const includeDismissed = !!opts.includeDismissed;
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const symbolStates = (scannerEventsData && scannerEventsData.symbolStates) || {};
    const latestEvents = (scannerEventsData && scannerEventsData.latestEvents) || [];
    const rsWatchList = opts.rsWatchList || null;

    const eventsByInst = new Map();
    latestEvents.forEach(ev => {
      if (!eventsByInst.has(ev.instrument_id)) eventsByInst.set(ev.instrument_id, []);
      eventsByInst.get(ev.instrument_id).push(ev);
    });

    // Index RS Filter membership & latest metadata from watch_observation (if provided)
    const rsMembershipByKey = new Map();
    if (rsWatchList && Array.isArray(rsWatchList.categories)) {
      const sMeta = rsWatchList.symbolMeta || {};
      rsWatchList.categories.forEach(cat => {
        const catName = cat && cat.name ? String(cat.name) : '';
        const catTime = parseLegacyCategoryTime(catName);
        (cat.symbols || []).forEach(rawSym => {
          const mkt = inferMarket(rawSym);
          const cKey = canonicalInstrumentKey(rawSym, mkt);
          const metaEntry = sMeta[`${catName}::${rawSym}`] || sMeta[rawSym] || null;
          const prev = rsMembershipByKey.get(cKey);
          const entryTime = (metaEntry && (metaEntry.scanTime || metaEntry.dataTime)) || catTime || rsWatchList.updatedAt || '';
          const entryMs = Date.parse(entryTime) || 0;
          if (!prev || entryMs >= prev.scanMs) {
            rsMembershipByKey.set(cKey, {
              rawSymbol: rawSym,
              market: mkt,
              category: catName,
              meta: metaEntry,
              scanTime: entryTime,
              scanMs: entryMs,
            });
          }
        });
      });
    }

    // Group strictly by canonicalInstrumentKey (Market + Exchange + ContractType + Symbol)
    // so Spot vs Perpetual, BINANCE vs BYBIT, TWSE vs TPEX, TW vs US are NEVER conflated.
    const groups = new Map();
    Object.keys(symbolStates).forEach(instId => {
      const st = symbolStates[instId];
      if (!st) return;
      const mkt = st.market || inferMarket(instId);
      if (marketFilter !== 'ALL' && mkt !== marketFilter) return;
      const meta = st.meta || {};
      const key = canonicalInstrumentKey(instId, mkt, meta.exchange || st.exchange, meta.contract_type || st.contract_type);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ instId, st });
    });

    // Also include any RS-only instruments present in rsWatchList but not yet in symbolStates
    rsMembershipByKey.forEach((rsInfo, cKey) => {
      if (groups.has(cKey)) return;
      if (marketFilter !== 'ALL' && rsInfo.market !== marketFilter) return;
      const m = rsInfo.meta || {};
      const disp = displaySymbolOf(rsInfo.rawSymbol);
      const highTf = m.highTf || (rsInfo.market === 'CRYPTO' ? '4H' : '1D');
      const lowTf = m.lowTf || (rsInfo.market === 'CRYPTO' ? '30M' : '1H');
      const scanIso = rsInfo.scanTime || new Date(nowMs).toISOString();
      const synthState = {
        instrument_id: rsInfo.rawSymbol,
        market: rsInfo.market,
        display_symbol: disp,
        high_tf: highTf,
        low_tf: lowTf,
        current_setup_id: buildSetupId(rsInfo.rawSymbol, highTf, scanIso),
        current_grade: m.grade || null,
        previous_grade: m.previousGrade || null,
        validity_status: 'ACTIVE',
        first_seen_at: scanIso,
        first_breakout_at: m.breakoutTime || null,
        last_event_type: 'FIRST_SEEN',
        last_event_time: scanIso,
        last_scan_time: scanIso,
        seen_count: 1,
        low_pattern: m.lowPattern || null,
        spread_pct: m.spreadPct ?? null,
        dist_ma60_pct: m.distMa60Pct ?? null,
        reason_summary: 'RS 篩選候選',
        tv_link: m.tvLink || `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(rsInfo.rawSymbol)}`,
        data_quality: rsInfo.meta ? 'KNOWN_META_SAMPLE' : 'LEGACY_NO_META_APPEARANCE',
        meta: rsInfo.meta || null,
      };
      groups.set(cKey, [{ instId: rsInfo.rawSymbol, st: synthState }]);
    });

    const cards = [];
    groups.forEach((members, canonicalKey) => {
      members.sort((a, b) => {
        const ta = Date.parse(a.st.last_scan_time || a.st.last_event_time || '') || 0;
        const tb = Date.parse(b.st.last_scan_time || b.st.last_event_time || '') || 0;
        if (tb !== ta) return tb - ta;
        const ga = GRADE_RANK[a.st.current_grade] ?? -1;
        const gb = GRADE_RANK[b.st.current_grade] ?? -1;
        if (gb !== ga) return gb - ga;
        return (b.st.seen_count || 0) - (a.st.seen_count || 0);
      });
      const { instId, st } = members[0];
      const rsEntry = rsMembershipByKey.get(canonicalKey) || null;

      // Merge events from every variant; dedupe by event_id (keep richest copy).
      const evById = new Map();
      members.forEach(({ instId: mid, st: mst }) => {
        const evs = [...(eventsByInst.get(mid) || []), ...((mst && mst.timeline) || [])];
        evs.forEach(ev => {
          if (!ev || !ev.event_id) return;
          const norm = { ...ev, instrument_id: ev.instrument_id || mid, display_symbol: ev.display_symbol || st.display_symbol, market: ev.market || st.market };
          const prev = evById.get(ev.event_id);
          if (!prev || Object.keys(norm).length > Object.keys(prev).length) evById.set(ev.event_id, norm);
        });
      });

      const sortedEvs = [...evById.values()].sort((a, b) => {
        const ta = Date.parse(a.event_time) || 0;
        const tb = Date.parse(b.event_time) || 0;
        if (tb !== ta) return tb - ta;
        const da = Date.parse(a.detected_at || '') || 0;
        const db = Date.parse(b.detected_at || '') || 0;
        if (db !== da) return db - da;
        return (b.priority_score || EVENT_PRIORITY[b.event_type] || 0) - (a.priority_score || EVENT_PRIORITY[a.event_type] || 0);
      });
      const primaryEvent = sortedEvs[0] || {
        event_id: st.last_event_id || canonicalEventId(st.market, instId, st.current_setup_id, st.high_tf, st.last_event_type || 'FIRST_SEEN', st.last_event_time || st.last_scan_time),
        setup_id: st.current_setup_id,
        market: st.market,
        instrument_id: instId,
        display_symbol: st.display_symbol,
        event_type: st.last_event_type || 'FIRST_SEEN',
        timeframe: st.high_tf,
        event_time: st.last_event_time || st.last_scan_time,
        detected_at: st.last_scan_time,
        backfilled: false,
        prev_grade: st.previous_grade,
        curr_grade: st.current_grade,
        reason: st.reason_summary || '歷史觀察紀錄',
        radar_bucket: EVENT_BUCKET[st.last_event_type] || 'emerging',
        priority_score: EVENT_PRIORITY[st.last_event_type] || 50,
        validity_status: st.validity_status || 'ACTIVE',
      };

      // STALE: old signal with no fresh confirming scan.
      const staleness = getSignalStaleness(st, primaryEvent, nowMs);
      const stale = staleness.stale && !['INVALIDATED', 'EXPIRED_BACKFILL'].includes(st.validity_status);
      const validityStatus = stale ? 'STALE' : st.validity_status;

      const buckets = new Set();
      const isBackfill = !!(primaryEvent.backfilled || primaryEvent.validity_status === 'EXPIRED_BACKFILL');
      if (isBackfill) {
        buckets.add('backfill');
      } else {
        if (primaryEvent.event_type === 'GRADE_UPGRADE' || (st.previous_grade && st.current_grade && (GRADE_RANK[st.current_grade] ?? -1) > (GRADE_RANK[st.previous_grade] ?? -1))) {
          buckets.add('upgrade');
        }
        if (['HTF_BREAKOUT', 'HTF_RETEST', 'LTF_CONFIRMATION'].includes(primaryEvent.event_type)) {
          buckets.add('breakout');
        }
        if (['FIRST_SEEN', 'EARLY_SETUP', 'LTF_STRUCTURE', 'NEW_SETUP'].includes(primaryEvent.event_type) || buckets.size === 0) {
          buckets.add('emerging');
        }
      }

      // Independent detection flags preserved; mutually exclusive zone assigned (upgrade_breakout > rs_filter)
      const isInvalidated = validityStatus === 'INVALIDATED' || primaryEvent.validity_status === 'INVALIDATED';
      const hasUpgrade = !isBackfill && !isInvalidated && (buckets.has('upgrade') || st.current_grade === 'S');
      const hasBreakout = !isBackfill && !isInvalidated && (buckets.has('breakout') || sortedEvs.some(e => e.setup_id === primaryEvent.setup_id && ['HTF_BREAKOUT', 'HTF_RETEST'].includes(e.event_type)));
      const hasRsFilter = !isBackfill && (!!rsEntry || buckets.has('emerging') || !!(st.meta && (st.meta.rsRank != null || st.meta.rsScore != null || (Array.isArray(st.meta.sources) && st.meta.sources.length > 0))));
      const primary_scan_zone = classifyMutuallyExclusiveZone({ isBackfill, hasUpgrade, hasBreakout, hasRsFilter, isInvalidated });

      const mergedMeta = st.meta || (rsEntry && rsEntry.meta) || null;
      const cardContext = {
        canonical_key: canonicalKey,
        instrument_id: instId,
        market: st.market,
        current_grade: st.current_grade,
        first_breakout_at: st.first_breakout_at,
        current_setup_id: st.current_setup_id,
        last_event_type: st.last_event_type,
        last_event_time: primaryEvent.event_time,
        last_scan_time: st.last_scan_time,
        meta: mergedMeta,
        primary_scan_zone,
      };

      const dismissEval = evaluateDismissalReappearance(v2UserState, cardContext, primaryEvent);
      const dismissed = dismissEval.dismissed;
      if (dismissed && !includeDismissed) return;

      const lifecycle = getEventLifecycle(v2UserState, primaryEvent, instId, st.display_symbol);
      const viewed = lifecycle.viewed;
      const acknowledged = lifecycle.acknowledged;
      const exportedAt = lifecycle.exportedAt;
      const inFlash = !!getLwwValue(v2UserState && v2UserState.flashItems, st.display_symbol);
      const evStateRec = getLwwValue(v2UserState && v2UserState.eventStates, primaryEvent.event_id);
      const notSopReason = (evStateRec && evStateRec.notSopReason) || null;

      if (!stale && !acknowledged && !dismissed && primaryEvent.validity_status !== 'INVALIDATED' && primaryEvent.validity_status !== 'EXPIRED_BACKFILL') {
        buckets.add('unseen');
      }

      let rankScore = Number(primaryEvent.priority_score || EVENT_PRIORITY[primaryEvent.event_type] || 50);
      if (st.current_grade === 'S') rankScore += 30;
      else if (st.current_grade === 'A') rankScore += 15;
      if (hasUpgrade) rankScore += 25;
      if (hasBreakout) rankScore += 10;
      if (!acknowledged) rankScore += 12;
      if (validityStatus === 'EXTENDED') rankScore -= 25;
      if (validityStatus === 'INVALIDATED' || validityStatus === 'EXPIRED_BACKFILL') rankScore -= 45;
      if (stale) rankScore -= 60;
      if (st.data_quality === 'LEGACY_NO_META_APPEARANCE') rankScore -= 40;

      cards.push({
        canonical_key: canonicalKey,
        instrument_id: instId,
        instrument_ids: members.map(m => m.instId),
        display_symbol: st.display_symbol,
        market: st.market,
        high_tf: st.high_tf,
        low_tf: st.low_tf,
        current_grade: st.current_grade,
        previous_grade: st.previous_grade,
        validity_status: validityStatus,
        validity_status_original: st.validity_status,
        stale,
        stale_age_ms: staleness.ageMs,
        stale_basis_time: staleness.basisTime,
        data_quality: st.data_quality,
        first_seen_at: st.first_seen_at,
        first_breakout_at: st.first_breakout_at,
        last_event_time: primaryEvent.event_time,
        last_scan_time: st.last_scan_time,
        seen_count: members.reduce((n, m) => Math.max(n, m.st.seen_count || 1), 1),
        low_pattern: st.low_pattern,
        spread_pct: st.spread_pct,
        dist_ma60_pct: st.dist_ma60_pct,
        reason: primaryEvent.reason || st.reason_summary || '',
        meta: mergedMeta,
        rs_category: rsEntry ? rsEntry.category : null,
        tv_link: st.tv_link,
        primaryEvent,
        timeline: sortedEvs.slice(0, 20),
        buckets: Array.from(buckets),
        matched_conditions: {
          upgrade: hasUpgrade,
          breakout: hasBreakout,
          rs_filter: hasRsFilter,
        },
        primary_scan_zone,
        reappear_reason: dismissEval.reason,
        lifecycle,
        viewed,
        acknowledged,
        dismissed,
        exportedAt,
        inFlash,
        notSopReason,
        rankScore,
      });
    });

    cards.sort((a, b) => {
      if (!!a.stale !== !!b.stale) return a.stale ? 1 : -1;
      if (b.rankScore !== a.rankScore) return b.rankScore - a.rankScore;
      const tb = Date.parse(b.last_event_time || '') || 0;
      const ta = Date.parse(a.last_event_time || '') || 0;
      return tb - ta;
    });

    return cards;
  }

  // --- Unified Active Working-Set Predicate for `upgrade_breakout` (Single Source of Truth) ---
  // Applies ALL three invariants consistently across UI cards, tab badge, status counts, clear, and private GPT export:
  // 1) Active & non-STALE / non-INVALIDATED / non-EXPIRED_BACKFILL
  // 2) Not user-dismissed/ignored (across all folded prefix aliases for the same wave; new independent wave reappears)
  // 3) Canonical setup/event deduplication (same security under multiple prefixes e.g. SAIL vs NASDAQ:SAIL -> 1 card)
  function selectActiveUpgradeBreakoutWorkingSet(scannerEventsData, v2UserState, options) {
    const opts = options || {};
    const unreadOnly = !!opts.unreadOnly;
    const rawCards = buildRadarCards(scannerEventsData, v2UserState, {
      market: opts.market || 'ALL',
      rsWatchList: opts.rsWatchList || null,
      nowMs: opts.nowMs,
      includeDismissed: true,
    });
    const upgradeRaw = rawCards.filter(c => c.primary_scan_zone === 'upgrade_breakout');

    // Fold prefix variants (e.g. `SAIL` + `NASDAQ:SAIL`) into one canonical group
    const groups = new Map();
    upgradeRaw.forEach(c => {
      const dk = upgradeCanonicalDedupKey(c);
      if (!groups.has(dk)) groups.set(dk, []);
      groups.get(dk).push(c);
    });

    const activeCards = [];
    let expiredExcludedCount = 0;
    let dismissedExcludedCount = 0;
    let dedupedPrefixCount = 0;

    groups.forEach((variants, dedupKey) => {
      if (variants.length > 1) dedupedPrefixCount += (variants.length - 1);

      // Prefer non-stale active variant, then exchange-prefixed variant (e.g. NASDAQ:SAIL > SAIL), then rankScore & recency
      variants.sort((a, b) => {
        const aAct = isUpgradeBreakoutActiveCard({ ...a, dismissed: false }) ? 1 : 0;
        const bAct = isUpgradeBreakoutActiveCard({ ...b, dismissed: false }) ? 1 : 0;
        if (bAct !== aAct) return bAct - aAct;
        if (b.rankScore !== a.rankScore) return b.rankScore - a.rankScore;
        const tb = Date.parse(b.last_event_time || '') || 0;
        const ta = Date.parse(a.last_event_time || '') || 0;
        if (tb !== ta) return tb - ta;
        const aPref = String(a.instrument_id || '').includes(':') ? 1 : 0;
        const bPref = String(b.instrument_id || '').includes(':') ? 1 : 0;
        return bPref - aPref;
      });

      const primary = variants[0];
      // 1) Exclude STALE / INVALIDATED / EXPIRED_BACKFILL (do NOT retain expired card or payload)
      if (!isUpgradeBreakoutActiveCard({ ...primary, dismissed: false })) {
        expiredExcludedCount++;
        return;
      }

      // Merge instrument_ids, canonical keys, and deduplicated timeline across folded prefix variants
      const mergedInstIds = [];
      const instSeen = new Set();
      const mergedCanonicalKeys = [];
      const ckSeen = new Set();
      const evById = new Map();
      let anyViewed = false;
      let anyAck = false;
      let anyFlash = false;
      let latestExportedAt = null;
      let maxSeenCount = 1;

      variants.forEach(v => {
        (Array.isArray(v.instrument_ids) && v.instrument_ids.length ? v.instrument_ids : [v.instrument_id]).forEach(id => {
          if (id && !instSeen.has(id)) { instSeen.add(id); mergedInstIds.push(id); }
        });
        if (v.canonical_key && !ckSeen.has(v.canonical_key)) {
          ckSeen.add(v.canonical_key);
          mergedCanonicalKeys.push(v.canonical_key);
        }
        if (v.primaryEvent && v.primaryEvent.event_id) {
          evById.set(v.primaryEvent.event_id, v.primaryEvent);
        }
        (v.timeline || []).forEach(ev => {
          if (ev && ev.event_id && !evById.has(ev.event_id)) evById.set(ev.event_id, ev);
        });
        if (v.viewed) anyViewed = true;
        if (v.acknowledged) anyAck = true;
        if (v.inFlash) anyFlash = true;
        if (v.exportedAt && (!latestExportedAt || Date.parse(v.exportedAt) > Date.parse(latestExportedAt))) {
          latestExportedAt = v.exportedAt;
        }
        if (Number(v.seen_count || 1) > maxSeenCount) maxSeenCount = Number(v.seen_count || 1);
      });
      if (dedupKey && !ckSeen.has(dedupKey)) {
        ckSeen.add(dedupKey);
        mergedCanonicalKeys.push(dedupKey);
      }

      const mergedTimeline = [...evById.values()].sort((a, b) => {
        const tb = Date.parse(b.event_time || '') || 0;
        const ta = Date.parse(a.event_time || '') || 0;
        return tb - ta;
      }).slice(0, 20);

      // 2) Evaluate user dismissal across ALL folded canonical keys & same-wave variant event IDs
      const pe = primary.primaryEvent;
      const peMs = Date.parse((pe && pe.event_time) || '') || 0;
      const peGradeRank = GRADE_RANK[primary.current_grade] ?? -1;
      const baseContext = {
        canonical_key: primary.canonical_key,
        instrument_id: primary.instrument_id,
        market: primary.market,
        current_grade: primary.current_grade,
        first_breakout_at: primary.first_breakout_at,
        current_setup_id: pe && pe.setup_id,
        last_event_type: pe && pe.event_type,
        last_event_time: primary.last_event_time,
        last_scan_time: primary.last_scan_time,
        meta: primary.meta,
        primary_scan_zone: 'upgrade_breakout',
      };

      let isDismissed = !!primary.dismissed;
      let dismissReason = primary.reappear_reason || null;
      if (!isDismissed && v2UserState) {
        for (const ck of mergedCanonicalKeys) {
          const evEval = evaluateDismissalReappearance(v2UserState, { ...baseContext, canonical_key: ck }, pe);
          if (evEval.dismissed) {
            isDismissed = true;
            dismissReason = evEval.reason;
            break;
          }
        }
      }
      if (!isDismissed && v2UserState && variants.length > 1) {
        // Also suppress if a folded prefix twin from the exact same wave (not an older lower-grade wave) was dismissed
        for (let i = 1; i < variants.length; i++) {
          const twin = variants[i];
          if (!twin.dismissed) continue;
          const tEv = twin.primaryEvent || {};
          const sameSetup = !!(pe && pe.setup_id && tEv.setup_id && pe.setup_id === tEv.setup_id);
          const sameBo = !!(primary.first_breakout_at && twin.first_breakout_at && primary.first_breakout_at === twin.first_breakout_at);
          const tMs = Date.parse(tEv.event_time || '') || 0;
          const sameWindow = peMs > 0 && tMs > 0 && Math.abs(peMs - tMs) <= 12 * 3600 * 1000;
          const twinGradeRank = GRADE_RANK[twin.current_grade] ?? -1;
          const noGradeUpgrade = peGradeRank <= twinGradeRank;
          if (sameSetup || sameBo || (sameWindow && noGradeUpgrade)) {
            isDismissed = true;
            dismissReason = 'DISMISSED_PREFIX_TWIN_SAME_WAVE';
            break;
          }
        }
      }

      if (isDismissed) {
        dismissedExcludedCount++;
        return;
      }

      activeCards.push({
        ...primary,
        dedup_key: dedupKey,
        instrument_ids: mergedInstIds,
        merged_canonical_keys: mergedCanonicalKeys,
        timeline: mergedTimeline,
        seen_count: maxSeenCount,
        viewed: anyViewed,
        acknowledged: anyAck,
        inFlash: anyFlash,
        exportedAt: latestExportedAt,
        dismissed: false,
        reappear_reason: dismissReason,
      });
    });

    activeCards.sort((a, b) => {
      if (b.rankScore !== a.rankScore) return b.rankScore - a.rankScore;
      const tb = Date.parse(b.last_event_time || '') || 0;
      const ta = Date.parse(a.last_event_time || '') || 0;
      return tb - ta;
    });

    const filteredCards = unreadOnly ? activeCards.filter(c => !c.acknowledged) : activeCards;
    return {
      cards: filteredCards,
      allActiveCards: activeCards,
      totalActiveBeforeUnread: activeCards.length,
      expiredExcludedCount,
      dismissedExcludedCount,
      dedupedPrefixCount,
    };
  }

  // --- Upgrade/Breakout-Only Tombstone & Expired Payload Compactor ---
  // Strips deleted/expired `upgrade_breakout` payloads while keeping ONLY minimal private tombstones
  // and structural anti-resurrection watermarks so old/offline devices never resurrect dismissed items
  // and genuinely new independent signals still appear. Never touches Watchlist, Flash, Pattern Lab, or AI Selection.
  function compactUpgradeBreakoutUserState(v2UserState, scannerEventsData, options) {
    if (!v2UserState || typeof v2UserState !== 'object' || !scannerEventsData || !scannerEventsData.symbolStates) {
      return { changed: false, compactedDismissedEvents: 0, prunedExpiredPassiveEvents: 0, compactedSymbolSnapshots: 0 };
    }
    const opts = options || {};
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const preserveEventIds = new Set(opts.preserveEventIds || []);

    // Collect currently active (non-stale, non-invalidated) upgrade_breakout event IDs
    const activeEventIds = new Set();
    const working = selectActiveUpgradeBreakoutWorkingSet(scannerEventsData, createEmptyV2UserState('compact_probe'), {
      market: 'ALL',
      rsWatchList: opts.rsWatchList || null,
      nowMs,
    });
    working.allActiveCards.forEach(c => {
      if (c.primaryEvent && c.primaryEvent.event_id) activeEventIds.add(c.primaryEvent.event_id);
      (c.timeline || []).forEach(ev => { if (ev && ev.event_id) activeEventIds.add(ev.event_id); });
    });

    let changed = false;
    let compactedDismissedEvents = 0;
    let prunedExpiredPassiveEvents = 0;
    let compactedSymbolSnapshots = 0;

    // 1. Compact dismissed eventStates to minimal tombstone `{ dismissedAt, purged: true }`
    //    and prune purely passive (`viewedAt`-only) expired entries. NEVER drop a dismissal tombstone!
    const evMap = v2UserState.eventStates || {};
    Object.keys(evMap).forEach(eid => {
      if (preserveEventIds.has(eid)) return;
      const entry = evMap[eid];
      if (!entry || entry.deleted || !entry.value || typeof entry.value !== 'object') return;
      const val = entry.value;
      if (val.dismissedAt) {
        const keys = Object.keys(val);
        const alreadyCompact = val.purged === true && keys.length === 2 && keys.includes('dismissedAt') && keys.includes('purged');
        if (!alreadyCompact) {
          evMap[eid] = {
            ...entry,
            value: { dismissedAt: val.dismissedAt, purged: true },
          };
          compactedDismissedEvents++;
          changed = true;
        }
      } else if (!activeEventIds.has(eid) && !val.acknowledgedAt && !val.notSopReason && !val.dismissedClearedAt) {
        // Pure passive viewedAt noise on an already-expired/absent upgrade_breakout event
        delete evMap[eid];
        prunedExpiredPassiveEvents++;
        changed = true;
      }
    });

    // 2. Compact upgrade_breakout dismissed symbolActions to minimal anti-resurrection structural watermark
    const symMap = v2UserState.symbolActions || {};
    Object.keys(symMap).forEach(k => {
      const entry = symMap[k];
      if (!entry || entry.deleted || !entry.value || typeof entry.value !== 'object') return;
      const val = entry.value;
      const snap = val.dismissedSnapshot;
      if (snap && snap.zoneAtDismiss === 'upgrade_breakout' && (val.dismissedAt || snap.dismissedAt)) {
        const compactSnap = compactStructuralSnapshot(snap);
        const nextVal = {
          dismissedAt: val.dismissedAt || snap.dismissedAt,
          dismissedSnapshot: compactSnap,
          purged: true,
        };
        if (val.dismissedUpToTime) nextVal.dismissedUpToTime = val.dismissedUpToTime;
        if (val.lastExportedAt) nextVal.lastExportedAt = val.lastExportedAt;
        if (stableStringify(val) !== stableStringify(nextVal)) {
          symMap[k] = { ...entry, value: nextVal };
          compactedSymbolSnapshots++;
          changed = true;
        }
      }
    });

    const prevWm = v2UserState.upgradePurgeWatermark || null;
    if (changed || !prevWm || Number(prevWm.version || 0) < 1) {
      v2UserState.upgradePurgeWatermark = {
        version: 1,
        updatedAt: Math.max(nowMs, Number((prevWm && prevWm.updatedAt) || 0) + (changed ? 1 : 0)),
      };
      if (!prevWm) changed = true;
    }

    return { changed, compactedDismissedEvents, prunedExpiredPassiveEvents, compactedSymbolSnapshots };
  }

  // --- Section 12: Missed Move Research Lab Analytics ---
  function computeResearchAnalytics(scannerEventsData, v2UserState) {
    const events = (scannerEventsData && scannerEventsData.latestEvents) || [];
    const states = (scannerEventsData && scannerEventsData.symbolStates) || {};
    const health = (scannerEventsData && scannerEventsData.scanHealth) || {};
    const resSum = (scannerEventsData && scannerEventsData.researchSummary) || {};

    let unseenCount = 0;
    let viewedNotAckCount = 0;
    let ackCount = 0;
    let backfilledCount = 0;
    let notSopCount = 0;
    const timeToViewMins = [];
    const attributionCounts = {
      UNSEEN: 0,
      NOT_SCANNED: 0,
      CONDITIONS_NOT_MET: 0,
      NOT_SOP: 0,
      INSUFFICIENT_DATA: 0,
    };

    events.forEach(ev => {
      const rec = getLwwValue(v2UserState && v2UserState.eventStates, ev.event_id);
      const viewedAt = rec && rec.viewedAt;
      const ackAt = rec && rec.acknowledgedAt;
      const notSop = rec && rec.notSopReason;

      if (ev.backfilled) backfilledCount += 1;
      if (ev.validity_status === 'INSUFFICIENT_DATA' || ev.data_quality === 'LEGACY_NO_META_APPEARANCE') {
        attributionCounts.INSUFFICIENT_DATA += 1;
      }
      if (notSop) {
        notSopCount += 1;
        if (attributionCounts[notSop] !== undefined) attributionCounts[notSop] += 1;
        else attributionCounts.NOT_SOP += 1;
      }
      if (!viewedAt && !ackAt) {
        unseenCount += 1;
        attributionCounts.UNSEEN += 1;
      } else if (viewedAt && !ackAt) {
        viewedNotAckCount += 1;
      } else if (ackAt) {
        ackCount += 1;
      }

      if (viewedAt && ev.event_time) {
        const diffMin = (Date.parse(viewedAt) - Date.parse(ev.event_time)) / 60000;
        if (Number.isFinite(diffMin) && diffMin >= 0) timeToViewMins.push(diffMin);
      }
    });

    timeToViewMins.sort((a, b) => a - b);
    const medianViewMin = timeToViewMins.length
      ? timeToViewMins[Math.floor(timeToViewMins.length / 2)]
      : null;

    // B -> S upgrade ratio from real symbol states & events
    const bSyms = new Set();
    const upgradedToSSyms = new Set();
    events.forEach(ev => {
      if (ev.curr_grade === 'B' || ev.prev_grade === 'B') bSyms.add(ev.instrument_id);
      if (ev.event_type === 'GRADE_UPGRADE' && ev.curr_grade === 'S') upgradedToSSyms.add(ev.instrument_id);
    });
    Object.values(states).forEach(st => {
      if (st.current_grade === 'B' || st.previous_grade === 'B') bSyms.add(st.instrument_id);
      if (st.current_grade === 'S' && st.previous_grade && st.previous_grade !== 'S') upgradedToSSyms.add(st.instrument_id);
    });

    const scheduleGaps = (health.scheduleGaps && health.scheduleGaps.CRYPTO) || [];
    attributionCounts.NOT_SCANNED = scheduleGaps.length;

    return {
      totalEventsEvaluated: events.length,
      totalUniqueSymbols: Object.keys(states).length,
      unseenCount,
      viewedNotAckCount,
      ackCount,
      medianTimeToViewMinutes: medianViewMin !== null ? Math.round(medianViewMin) : null,
      backfilledCount: Math.max(backfilledCount, resSum.backfilledCount || 0),
      bGradeBaseCount: bSyms.size,
      upgradedToSCount: Math.max(upgradedToSSyms.size, resSum.bToSCount || 0),
      bToSConversionPct: bSyms.size > 0 ? Math.round((upgradedToSSyms.size / bSyms.size) * 1000) / 10 : 0,
      notSopCount,
      scheduleGaps,
      attributionCounts,
      methodologyNote: '統計嚴格區分未看到訊號、系統未掃到、當時條件未成立、不符 SOP 與資料不足；絕不以事後價格上漲反推當時存在交易機會。',
    };
  }

  function formatDurationSince(isoTime, nowMs) {
    const ms = Date.parse(isoTime || '');
    if (!Number.isFinite(ms)) return '--';
    const diffMs = Math.max(0, (Number.isFinite(nowMs) ? nowMs : Date.now()) - ms);
    const totalMin = Math.floor(diffMs / 60000);
    if (totalMin < 60) return `${totalMin}m`;
    const totalH = Math.floor(totalMin / 60);
    if (totalH < 24) return `${totalH}h ${totalMin % 60}m`;
    const days = Math.floor(totalH / 24);
    return `${days}d ${totalH % 24}h`;
  }

  return {
    V2_SCHEMA_VERSION,
    V2_RULE_VERSION,
    EVENT_PRIORITY,
    EVENT_BUCKET,
    EVENT_LABELS_ZH,
    VALIDITY_META,
    STALE_THRESHOLDS_MS,
    getSignalStaleness,
    GRADE_RANK,
    CACHE_TTL_MS,
    TF_MS,
    fnv1aHex,
    stableStringify,
    computeSymbolMetaHash,
    computeRemoteSig,
    inferMarket,
    displaySymbolOf,
    canonicalInstrumentKey,
    buildStructuralSnapshot,
    evaluateDismissalReappearance,
    dismissCardSynchronized,
    classifyMutuallyExclusiveZone,
    safeDomId,
    canonicalEventId,
    buildSetupId,
    expectedLatestClosedCandleMs,
    isCacheEntryFresh,
    synthesizeEventsFromObservation,
    applyObservationOverlay,
    createEmptyV2UserState,
    isV2UserStateNonEmpty,
    mergeLwwMap,
    mergeEventStatesMap,
    mergeSymbolActionsMap,
    mergeV2SyncStates,
    setLwwEntry,
    getLwwValue,
    migrateV3StorageToV2,
    migrateV1SyncStateToV2,
    mergeLwwEntry,
    HUMAN_FEEDBACK_TYPES,
    createHumanFeedbackId,
    addHumanFeedback,
    listHumanFeedback,
    makeBookmarkKey,
    isPatternBookmarked,
    togglePatternBookmark,
    listPatternBookmarks,
    setManualKeyLevel,
    getManualKeyLevel,
    getEventLifecycle,
    isEventDismissed,
    isEventAcknowledged,
    isEventViewed,
    getSymbolExportedAt,
    upgradeCanonicalDedupKey,
    isUpgradeBreakoutActiveCard,
    selectActiveUpgradeBreakoutWorkingSet,
    compactUpgradeBreakoutUserState,
    buildRadarCards,
    computeResearchAnalytics,
    formatDurationSince,
  };
}));
