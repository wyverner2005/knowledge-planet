/* Pattern Lab V1 — Main Application Controller
 * Handles:
 * - Hash deep-link routing (#gallery, #case=<case_id>, #compare=<idA>,<idB>)
 * - Scalable paginated gallery wall + IntersectionObserver lazy thumbnails
 * - Multi-timeframe synchronized K-line replay, crosshair, zoom/pan, fullscreen
 * - Pattern A-L multi-select tagging, Notion bidirectional linking, quantitative similarity
 * - Batch JSON import, shared RS Scanner IndexedDB sync, Google Drive private sync
 */
(function () {
  'use strict';

  const TAX = window.PatternLabTaxonomy;
  const DB = window.PatternLabDB;
  const FEAT = window.PatternLabFeatures;
  const CHART = window.PatternLabChart;
  const SYNC = window.PatternLabSync;
  const NOTION = window.PatternLabNotion;
  const DP = window.RSDynamicPattern;
  const TF = window.RSReplayTimeframes;

  const SETTINGS_KEY = 'pattern_lab_chart_settings_v1';
  const PAGE_SIZE = 24;

  // --- Worker Pool (with graceful main-thread fallback) ---
  let worker = null;
  let workerReqId = 0;
  const workerPending = new Map();

  function getWorker() {
    if (worker) return worker;
    if (typeof Worker === 'undefined') return null;
    try {
      worker = new Worker('./js/pattern-worker.js');
      worker.onmessage = (ev) => {
        const { id, ok, result, error } = ev.data || {};
        const p = workerPending.get(id);
        if (!p) return;
        workerPending.delete(id);
        if (ok) p.resolve(result);
        else p.reject(new Error(error || 'Worker error'));
      };
      worker.onerror = () => {
        worker = null;
        for (const [, p] of workerPending) p.reject(new Error('Worker fallback'));
        workerPending.clear();
      };
      return worker;
    } catch {
      return null;
    }
  }

  async function runWorkerTask(action, payload, fallbackFn) {
    const w = getWorker();
    if (!w) return fallbackFn();
    return new Promise((resolve) => {
      const id = ++workerReqId;
      const timer = setTimeout(() => {
        workerPending.delete(id);
        resolve(fallbackFn());
      }, 6000);
      workerPending.set(id, {
        resolve: (res) => { clearTimeout(timer); resolve(res); },
        reject: () => { clearTimeout(timer); resolve(fallbackFn()); },
      });
      w.postMessage({ id, action, payload });
    });
  }

  // --- App State ---
  const state = {
    cases: [],
    filtered: [],
    page: 1,
    view: 'gallery', // gallery | detail | compare
    search: '',
    market: 'ALL',
    bucket: 'all',
    previewMode: 'low', // low | high | dual
    filters: {
      patterns: new Set(),
      shapes30: new Set(),
      archiveTf: 'ALL',
      source: 'ALL',
      execEnv: 'ALL',
      failureMode: 'ALL',
      sync: 'ALL',
      notion: 'ALL',
      sort: 'updated_desc',
    },
    compareSelectMode: false,
    compareIds: [],
    chartSettings: loadChartSettings(),
    // Active detail replay session
    detail: null,
    // Bounded in-memory LRU thumbnail cache
    thumbMemory: new Map(),
    thumbObserver: null,
  };

  function loadChartSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
      if (saved && typeof saved === 'object') {
        return { ...CHART.DEFAULT_CHART_SETTINGS, ...saved };
      }
      // Inherit RS Scanner settings if present on same origin
      const scannerSaved = JSON.parse(localStorage.getItem('rs_tv_scanner_settings_v3') || 'null');
      if (scannerSaved && typeof scannerSaved === 'object') {
        return {
          ...CHART.DEFAULT_CHART_SETTINGS,
          maType: scannerSaved.maType || 'SMA',
          mult1: Number(scannerSaved.mult1) || 2.5,
          mult2: Number(scannerSaved.mult2) || 5.0,
          showSuddenVol: scannerSaved.showSuddenVol !== false,
          showVolume: scannerSaved.showVolume !== false,
          showVolMA: scannerSaved.showVolMA !== false,
          showSwingChoch: scannerSaved.smcHtfSwingChoch !== false,
          showSwingBos: scannerSaved.smcHtfSwingBos !== false,
          showInternal: !!scannerSaved.smcHtfInternal,
          smcSwingLength: Number(scannerSaved.smcSwingLength) || 50,
          smcInternalLength: Number(scannerSaved.smcInternalLength) || 5,
        };
      }
    } catch (_) {}
    return { ...CHART.DEFAULT_CHART_SETTINGS };
  }

  function saveChartSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.chartSettings));
    } catch (_) {}
  }

  const $ = (id) => document.getElementById(id);
  let toastTimer = null;
  function showToast(msg, ms) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, ms || 3200);
  }

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // --- Thumbnail Lazy Loading ---

  function rememberThumb(key, dataUrl) {
    state.thumbMemory.delete(key);
    state.thumbMemory.set(key, dataUrl);
    while (state.thumbMemory.size > 160) {
      state.thumbMemory.delete(state.thumbMemory.keys().next().value);
    }
  }

  function initThumbObserver() {
    if (state.thumbObserver) state.thumbObserver.disconnect();
    if (typeof IntersectionObserver === 'undefined') return;
    state.thumbObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const wrap = entry.target;
        state.thumbObserver.unobserve(wrap);
        hydrateCardThumbnail(wrap);
      }
    }, { rootMargin: '160px 0px' });
  }

  async function hydrateCardThumbnail(wrap) {
    const caseId = wrap.dataset.caseId;
    const captureId = wrap.dataset.captureId;
    const mode = wrap.dataset.previewMode;
    if (!caseId || !captureId) return;

    const thumbVersion = `v2_${state.chartSettings.maType}_${state.chartSettings.mult1}_${state.chartSettings.mult2}_${state.chartSettings.showSuddenVol ? 1 : 0}_${state.chartSettings.showStructure ? 1 : 0}`;
    const cacheKey = `${caseId}:${mode}:${thumbVersion}`;

    let dataUrl = state.thumbMemory.get(cacheKey);
    if (!dataUrl) {
      const cached = await DB.getThumbnail(caseId, mode);
      if (cached && cached.version === thumbVersion && cached.dataUrl) {
        dataUrl = cached.dataUrl;
        rememberThumb(cacheKey, dataUrl);
      }
    }

    if (!dataUrl) {
      // Load ONLY this single capture OHLCV on demand!
      const capture = await DB.getRawCapture(captureId);
      if (!wrap.isConnected || wrap.dataset.previewMode !== state.previewMode) return;
      if (!capture) {
        wrap.innerHTML = '<div class="pl-card-placeholder">缺少本機 K 線</div>';
        return;
      }
      if(mode==='daily' && !window.RSReplayTimeframes?.build(capture)['1d']?.bars?.length){
        wrap.innerHTML='<div class="pl-card-placeholder">尚無日線資料</div>';return;
      }
      dataUrl = CHART.renderThumbnailToDataUrl(capture, mode, state.chartSettings, 420, 265);
      if (dataUrl) {
        rememberThumb(cacheKey, dataUrl);
        DB.putThumbnail(caseId, mode, dataUrl, thumbVersion).catch(() => {});
      }
    }

    if (!wrap.isConnected || wrap.dataset.previewMode !== state.previewMode) return;
    if (dataUrl) {
      const img = document.createElement('img');
      img.src = dataUrl;
      img.alt = `${wrap.dataset.symbol || ''} ${mode} 走勢縮圖`;
      img.decoding = 'async';
      wrap.replaceChildren(img);
    }
  }

  // --- Filtering & Gallery Rendering ---

  function computeActiveFilterCount() {
    let n = state.filters.patterns.size + state.filters.shapes30.size + (state.filters.archiveTf!=='ALL'?1:0);
    if (state.filters.source !== 'ALL') n++;
    if (state.filters.execEnv !== 'ALL') n++;
    if (state.filters.failureMode !== 'ALL') n++;
    if (state.filters.sync !== 'ALL') n++;
    if (state.filters.notion !== 'ALL') n++;
    return n;
  }

  function renderDrawerEnvStats(scopeCases) {
    const box = $('drawerEnvStatsBox');
    if (!box || typeof TAX.computeEnvironmentAndFailureStats !== 'function') return;
    const stats = TAX.computeEnvironmentAndFailureStats(scopeCases || state.cases);
    const fmtR = (v, cnt) => (cnt ? `${v >= 0 ? '+' : ''}${Number(v.toFixed(2))}R` : '—');
    const fmtSop = (v) => (v != null ? `${v}/5` : '—');

    const summaryHtml = `
      <div class="pl-env-summary">
        <span class="pl-pill mono">實際交易 ${stats.total_trades}</span>
        <span class="pl-pill mono">一般虧損 ${stats.total_ordinary_losses}</span>
        <span class="pl-pill pl-pill-rose mono">失敗樣本 ${stats.total_failure_samples}</span>
      </div>`;

    const rowsHtml = stats.by_environment.map((row) => {
      const isActive = state.filters.execEnv === row.code;
      return `<tr data-env-filter="${escHtml(row.code)}" class="${isActive ? 'is-active' : ''}" title="點擊篩選：${escHtml(row.label)}">
        <td>${escHtml(row.label)}</td>
        <td class="mono">${row.trades}/${row.total}</td>
        <td class="mono">${row.failure_samples}</td>
        <td class="mono">${fmtR(row.total_r, row.r_count)}</td>
        <td class="mono">${fmtSop(row.avg_sop)}</td>
      </tr>`;
    }).join('');

    box.innerHTML = `${summaryHtml}
      <table class="pl-stats-table" aria-label="做單處與失敗樣本統計">
        <thead>
          <tr><th>做單處</th><th>交易/總</th><th>失敗樣本</th><th>合計 R</th><th>均 SOP</th></tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>`;

    box.querySelectorAll('tr[data-env-filter]').forEach((tr) => {
      tr.addEventListener('click', () => {
        const code = tr.dataset.envFilter;
        state.filters.execEnv = state.filters.execEnv === code ? 'ALL' : code;
        if ($('filterExecEnv')) $('filterExecEnv').value = state.filters.execEnv;
        state.page = 1;
        applyFiltersAndRender();
      });
    });
  }

  function applyFiltersAndRender() {
    // Update bucket tab counts across market + search scope
    const q = state.search.trim().toLowerCase();
    const baseScope = state.cases.filter((c) => {
      if (state.market !== 'ALL' && c.market !== state.market) return false;
      if (!TAX.archiveTimeframeMatches(c,state.filters.archiveTf)) return false;
      if (q) {
        const envLabel = TAX.getExecutionEnvLabel ? TAX.getExecutionEnvLabel(c.execution_environment) : '';
        const hay = `${c.symbol} ${c.instrument_id} ${c.case_id} ${c.exchange} ${c.collect_reason || ''} ${envLabel}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    for (const b of TAX.BUCKETS) {
      const cnt = baseScope.filter((c) => TAX.matchesBucket(c, b.code)).length;
      const el = document.querySelector(`[data-count="${b.code}"]`);
      if (el) el.textContent = String(cnt);
    }

    const activeCount = computeActiveFilterCount();
    const badge = $('filterActiveCount');
    if (badge) {
      badge.hidden = activeCount === 0;
      badge.textContent = String(activeCount);
    }

    const patternScope = baseScope.filter((c) => {
      if (!TAX.matchesBucket(c, state.bucket)) return false;
      if (state.filters.source !== 'ALL' && c.source_type !== state.filters.source) return false;
      if (state.filters.execEnv !== 'ALL') {
        const envCode = (c.execution_environment && TAX.EXECUTION_ENVIRONMENTS?.[c.execution_environment]) ? c.execution_environment : 'UNSET';
        if (envCode !== state.filters.execEnv) return false;
      }
      if (state.filters.failureMode !== 'ALL') {
        const isFail = TAX.isFailureSampleCase ? TAX.isFailureSampleCase(c) : false;
        const isOrdLoss = TAX.isOrdinaryLossCase ? TAX.isOrdinaryLossCase(c) : false;
        if (state.filters.failureMode === 'FAILURE_SAMPLE' && !isFail) return false;
        if (state.filters.failureMode === 'ORDINARY_LOSS' && !isOrdLoss) return false;
        if (state.filters.failureMode === 'NON_FAILURE' && isFail) return false;
      }
      if (state.filters.sync !== 'ALL' && (c.sync_status || 'LOCAL_ONLY') !== state.filters.sync) return false;
      if (state.filters.notion === 'LINKED' && !c.notion_url) return false;
      if (state.filters.notion === 'UNLINKED' && c.notion_url) return false;
      return true;
    });

    const legacyScope = patternScope.filter((c) => !state.filters.patterns.size || (c.pattern_types || []).some((p) => state.filters.patterns.has(p)));
    const filtered = legacyScope.filter(c=>matchesShapeSafe(c,state.filters.shapes30));
    renderQuickPatternChips(patternScope.filter(c=>matchesShapeSafe(c,state.filters.shapes30)));
    renderShapeFilters('quickShape30',legacyScope);
    const sort = state.filters.sort;
    filtered.sort((a, b) => {
      if (sort === 'anchor_desc') return (b.sort_ts || 0) - (a.sort_ts || 0);
      if (sort === 'anchor_asc') return (a.sort_ts || 0) - (b.sort_ts || 0);
      if (sort === 'symbol_asc') return (a.symbol || '').localeCompare(b.symbol || '');
      return (b.updated_at || b.created_at || '').localeCompare(a.updated_at || a.created_at || '');
    });

    state.filtered = filtered;
    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (state.page > totalPages) state.page = totalPages;

    renderDrawerEnvStats(baseScope);
    renderGalleryPage();
  }

  function renderGalleryPage() {
    const grid = $('galleryGrid');
    const empty = $('galleryEmpty');
    const pager = $('galleryPager');
    if (!grid) return;

    initThumbObserver();
    grid.replaceChildren();

    if (!state.filtered.length) {
      empty.hidden = false;
      pager.hidden = true;
      const hasFilters = state.search || state.market !== 'ALL' || state.bucket !== 'all' || computeActiveFilterCount() > 0;
      $('emptyTitle').textContent = hasFilters ? '無符合篩選條件的案例' : '尚未匯入任何走勢收藏';
      $('emptyDesc').textContent = hasFilters
        ? '可調整市場、分類或側欄篩選條件。'
        : '同一瀏覽器的 RS Scanner 收藏可直接一鍵同步，或匯入私有 JSON 備份。';
      $('emptyResetFilterBtn').hidden = !hasFilters;
      return;
    }

    empty.hidden = true;
    const totalPages = Math.max(1, Math.ceil(state.filtered.length / PAGE_SIZE));
    const start = (state.page - 1) * PAGE_SIZE;
    const slice = state.filtered.slice(start, start + PAGE_SIZE);

    const frag = document.createDocumentFragment();
    for (const c of slice) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'pl-card';
      card.dataset.caseId = c.case_id;
      const isSelected = state.compareIds.includes(c.case_id);
      if (isSelected) card.classList.add('is-compare-selected');

      // Chart container (~80% of card area)
      const chartBox = document.createElement('div');
      chartBox.className = 'pl-card-chart';
      chartBox.dataset.caseId = c.case_id;
      chartBox.dataset.captureId = c.capture_id;
      chartBox.dataset.symbol = c.symbol;
      chartBox.dataset.previewMode = state.previewMode;
      chartBox.innerHTML = `<div class="pl-card-placeholder">${escHtml((state.previewMode === 'daily' ? '1D' : state.previewMode === 'high' ? c.high_tf : c.low_tf).toUpperCase())}</div>`;

      // Minimal footer: ONLY Symbol + Date + at most 1 Primary Pattern!
      const foot = document.createElement('div');
      foot.className = 'pl-card-foot';
      const idRow = document.createElement('div');
      idRow.className = 'pl-card-id';
      const symEl = document.createElement('span');
      symEl.className = 'pl-card-sym';
      symEl.textContent = c.market==='CRYPTO'?c.symbol.replace(/USDT(?:\.P)?$/, ''):c.symbol; symEl.title=c.symbol;
      const dateEl = document.createElement('span');
      dateEl.className = 'pl-card-date';
      dateEl.textContent = TAX.formatCompactDate(c.range_start_utc || c.anchor_utc || c.collected_date);
      idRow.append(symEl, dateEl);
      foot.append(idRow);
      const tfEl=document.createElement('span');tfEl.className='pl-card-pattern';tfEl.textContent=[c.market,String(c.low_tf||'').toUpperCase()].filter(Boolean).join(' · ');foot.append(tfEl);

      const primaryCode = c.primary_pattern || (c.pattern_types && c.pattern_types[0]) || '';
      if (primaryCode) {
        const patEl = document.createElement('span');
        patEl.className = 'pl-card-pattern' + (TAX.FAILURE_PATTERN_CODES.has(primaryCode) ? ' is-failure' : '');
        patEl.textContent = TAX.getPatternLabel(primaryCode, true);
        foot.append(patEl);
      }

      const shapeKey=TAX.shapeField(c);
      if (shapeKey) {
        const shapes = document.createElement('div');
        shapes.className = 'pl-card-shapes';
        let v;
        try { v=TAX.normalizeShape30(c[shapeKey]); } catch (_) {}
        const labels = v?.tags.length ? v.tags.map(code=>TAX.SHAPE30_CATEGORIES.find(t=>t.code===code).name) : ['未分類'];
        if (v?.status==='pending') labels.unshift('待確認');
        if (c[shapeKey]!==undefined && !v) labels.splice(0,labels.length,'形態資料異常');
        for (const label of labels) {
          const chip=document.createElement('span');chip.textContent=label;
          if(v?.status==='pending')chip.className='is-pending';
          shapes.append(chip);
        }
        foot.append(shapes);
      }
      if (state.compareSelectMode) {
        const chk = document.createElement('span');
        chk.className = 'pl-card-compare-chk';
        chk.textContent = isSelected ? String(state.compareIds.indexOf(c.case_id) + 1) : '+';
        card.append(chk);
      }

      card.append(chartBox, foot);
      card.addEventListener('click', () => {
        if (state.compareSelectMode) {
          toggleCompareSelection(c.case_id);
        } else {
          navigateToCase(c.case_id);
        }
      });

      frag.append(card);
      if (state.thumbObserver) state.thumbObserver.observe(chartBox);
      else hydrateCardThumbnail(chartBox);
    }

    grid.append(frag);

    pager.hidden = totalPages <= 1;
    $('pagerInfo').textContent = `${state.page} / ${totalPages}（共 ${state.filtered.length} 筆）`;
    $('prevPageBtn').disabled = state.page <= 1;
    $('nextPageBtn').disabled = state.page >= totalPages;
  }

  // --- Compare Selection & View ---

  function toggleCompareSelection(caseId) {
    const idx = state.compareIds.indexOf(caseId);
    if (idx >= 0) {
      state.compareIds.splice(idx, 1);
    } else {
      if (state.compareIds.length >= 2) state.compareIds.shift();
      state.compareIds.push(caseId);
    }
    updateCompareFloatBar();
    renderGalleryPage();
  }

  function updateCompareFloatBar() {
    const bar = $('compareFloatBar');
    bar.hidden = !state.compareSelectMode;
    $('compareFloatText').textContent = `已選 ${state.compareIds.length}/2 筆比較`;
    $('startCompareBtn').disabled = state.compareIds.length !== 2;
    $('compareModeBtn').classList.toggle('pl-btn-primary', state.compareSelectMode);
  }

  async function openCompareView(idA, idB) {
    stopPlayback();
    state.view = 'compare';
    state.compareSelectMode = false;
    updateCompareFloatBar();
    $('homeControls').hidden = true;
    $('galleryView').hidden = true;
    $('detailView').hidden = true;
    $('compareView').hidden = false;

    const all = state.cases;
    const selA = $('compareSelectA');
    const selB = $('compareSelectB');
    const fillSelect = (sel, activeId) => {
      sel.replaceChildren();
      for (const c of all) {
        const opt = document.createElement('option');
        opt.value = c.case_id;
        opt.textContent = `${c.symbol} (${TAX.formatCompactDate(c.range_start_utc || c.anchor_utc)})`;
        if (c.case_id === activeId) opt.selected = true;
        sel.append(opt);
      }
    };
    const aId = idA || all[0]?.case_id || '';
    const bId = idB || all[1]?.case_id || aId;
    fillSelect(selA, aId);
    fillSelect(selB, bId);

    await renderComparisonPair(aId, bId);
  }

  async function renderComparisonPair(idA, idB) {
    const [metaA, metaB] = await Promise.all([DB.getCaseMeta(idA), DB.getCaseMeta(idB)]);
    if (!metaA || !metaB) return;
    const [capA, capB] = await Promise.all([DB.getRawCapture(metaA.capture_id), DB.getRawCapture(metaB.capture_id)]);
    $('compareTitleA').textContent = `${metaA.symbol} · ${TAX.formatCompactDate(metaA.range_start_utc || metaA.anchor_utc)}`;
    $('compareTitleB').textContent = `${metaB.symbol} · ${TAX.formatCompactDate(metaB.range_start_utc || metaB.anchor_utc)}`;
    $('cmpThA').textContent = metaA.symbol;
    $('cmpThB').textContent = metaB.symbol;
    $('compareOpenA').onclick = () => navigateToCase(metaA.case_id);
    $('compareOpenB').onclick = () => navigateToCase(metaB.case_id);

    const drawSide = (cap, canvasH, canvasL) => {
      if (!cap) return;
      const highAll = cap.frozen.high.concat(cap.continuation.high);
      const lowAll = cap.frozen.low.concat(cap.continuation.low);
      const asOf = cap.range_request ? Date.parse(cap.range_end_utc) : Date.parse(cap.anchor_utc);
      const anchorMs = Date.parse(cap.anchor_utc);
      CHART.renderChart(canvasH, { candles: highAll, asOfMs: asOf, tf: cap.high_tf, market: cap.market, settings: state.chartSettings, visibleBars: 85, anchorMs });
      CHART.renderChart(canvasL, { candles: lowAll, asOfMs: asOf, tf: cap.low_tf, market: cap.market, settings: state.chartSettings, visibleBars: 85, anchorMs });
    };
    drawSide(capA, $('compareCanvasAH'), $('compareCanvasAL'));
    drawSide(capB, $('compareCanvasBH'), $('compareCanvasBL'));

    const [fA, fB] = await Promise.all([
      ensureCaseFeatures(metaA, capA),
      ensureCaseFeatures(metaB, capB),
    ]);

    const tbody = $('compareTableBody');
    tbody.replaceChildren();
    if (fA && fB) {
      const cmp = FEAT.compareFeatureVectors(fA, fB);
      $('compareScorePill').textContent = `結構接近度 ${cmp.scorePct}%（非勝率）`;
      for (const row of cmp.breakdown) {
        const tr = document.createElement('tr');
        tr.innerHTML = `<td>${escHtml(row.label)}</td><td class="mono">${row.a}</td><td class="mono">${row.b}</td><td class="mono" style="color:var(--accent);font-weight:600;">${row.similarityPct}%</td>`;
        tbody.append(tr);
      }
    } else {
      $('compareScorePill').textContent = '特徵計算中或資料不足';
    }
  }

  // --- Case Detail View & Multi-TF Synchronized Replay ---

  let playTimer = null;

  function stopPlayback() {
    if (playTimer) {
      clearInterval(playTimer);
      playTimer = null;
    }
    const btn = $('playPauseBtn');
    if (btn) btn.textContent = '▶ 播放';
  }

  async function openCaseDetail(idOrCapture) {
    stopPlayback();
    let meta = await DB.getCaseMeta(idOrCapture);
    if (!meta) {
      await DB.syncFromSharedCaptures();
      state.cases = await DB.listCaseIndex();
      meta = await DB.getCaseMeta(idOrCapture);
    }
    if (!meta) {
      showToast('找不到該案例（請先匯入原始私有 JSON 或在原瀏覽器開啟）', 4200);
      navigateToGallery();
      return;
    }

    const capture = await DB.getRawCapture(meta.capture_id);
    if (!capture) {
      showToast('案例索引存在，但本機缺少對應 OHLCV 行情，請匯入私有 JSON', 4200);
      navigateToGallery();
      return;
    }

    const highAll = capture.frozen.high.concat(capture.continuation.high);
    const lowAll = capture.frozen.low.concat(capture.continuation.low);
    const tfSeries = TF.build(capture,highAll,lowAll);
    const dailyBars = capture.background?.bars || null;
    const allTimes = DP.timeline(highAll, lowAll);
    const anchorMs = Date.parse(capture.anchor_utc);
    const origStart = Date.parse(capture.range_start_utc);
    const origEnd = Date.parse(capture.range_end_utc);
    // range_request = pure historical-interval review: start revealed over
    // the whole interval with the cursor on the first valid closed bar.
    // Charts still draw strictly asOfMs=cursorMs, so stepping forward does
    // not leak bars after the cursor. Event anchors keep the blind default.
    const isRangeRequest = DP.isRangeRequest ? DP.isRangeRequest(capture) : !!capture.range_request;
    const initialReplay = DP.initialReplay({ times: allTimes, start: origStart, end: origEnd, anchor: anchorMs, rangeRequest: isRangeRequest });

    state.view = 'detail';
    state.detail = {
      meta,
      capture,
      highAll,
      lowAll,
      dailyBars,
      tfSeries,
      highTf: meta.super_move && tfSeries['1d'] ? '1d' : capture.high_tf,
      lowTf: capture.low_tf,
      showDailyBg: !!(dailyBars && dailyBars.length),
      allTimes,
      anchorMs,
      origStart,
      origEnd,
      rangeStart: origStart,
      rangeEnd: origEnd,
      isRangeRequest,
      cursorMs: initialReplay.cursor,
      revealed: initialReplay.revealed, // blind for event anchors; full interval for range_request
      visibleTimes: initialReplay.visible,
      playDisabledReason: initialReplay.playDisabledReason,
      visibleBars: 90,
      panOffset: 0,
      crosshair: null,
      geometries: {},
      feature: null,
    };

    $('homeControls').hidden = true;
    $('galleryView').hidden = true;
    $('compareView').hidden = true;
    $('detailView').hidden = false;
    $('detailView').classList.remove('is-fullscreen');
    $('detailFullscreenBtn').textContent = '全螢幕';

    syncIndicatorControlsFromState();
    populateDetailMetadata();
    renderDetailStage();
    loadDetailFeaturesAndSimilar();
  }

  function syncIndicatorControlsFromState() {
    const s = state.chartSettings;
    $('chkSuddenVol').checked = !!s.showSuddenVol;
    $('inpMult1').value = s.mult1;
    $('inpMult2').value = s.mult2;
    $('chkSmc').checked = !!s.showStructure;
    $('chkSmcInternal').checked = !!s.showInternal;
    $('chkVol').checked = !!s.showVolume;
    $('chkVolMa').checked = !!s.showVolMA;
    $('selMaType').value = s.maType || 'SMA';
  }

  function renderDetailStage() {
    const d = state.detail;
    if (!d) return;

    // Blind/event cases cap the timeline at anchorMs until revealed;
    // range_request cases start revealed over the whole specified interval.
    // Either way charts below draw strictly asOfMs=cursorMs.
    const replay = DP.replayView({ times: d.allTimes, start: d.rangeStart, end: d.rangeEnd, anchor: d.anchorMs, revealed: d.revealed, rangeRequest: d.isRangeRequest });
    d.visibleTimes = replay.visible;
    d.playDisabledReason = replay.playDisabledReason;
    if (d.visibleTimes.length && !d.visibleTimes.includes(d.cursorMs)) {
      d.cursorMs = d.visibleTimes[d.visibleTimes.length - 1];
    }
    if (!replay.canPlay && playTimer) stopPlayback();
    const playBtn = $('playPauseBtn');
    playBtn.disabled = !replay.canPlay && !playTimer;
    playBtn.title = replay.playDisabledReason || '播放回放（圖表只顯示游標前的閉合 K 線）';
    if (!playTimer) playBtn.textContent = '▶ 播放';

    const curIdx = d.visibleTimes.indexOf(d.cursorMs);
    const slider = $('replaySlider');
    slider.max = String(Math.max(0, d.visibleTimes.length - 1));
    slider.value = String(Math.max(0, curIdx));

    // Daily background visibility (Crypto 1D)
    const hasDaily = !!(d.dailyBars && d.dailyBars.length);
    const backgroundSeparate=hasDaily&&d.highTf!=='1d';
    $('dailyBgContainer').hidden = !(backgroundSeparate && d.showDailyBg);
    $('showDailyBgBtn').hidden = !(backgroundSeparate && !d.showDailyBg);
    for(const [id,tf,info] of [['detailHighTf',d.highTf,'detailHighTfInfo'],['detailLowTf',d.lowTf,'detailLowTfInfo']]){
      $(id).querySelectorAll('[data-tf]').forEach(btn=>{
        const available=!!d.tfSeries[btn.dataset.tf];
        btn.disabled=!available;btn.title=available?'切換至 '+btn.textContent:'原始收藏沒有此週期，無法可靠合成';
        btn.classList.toggle('is-active',btn.dataset.tf===tf);
        btn.setAttribute('aria-pressed',String(btn.dataset.tf===tf));
      });
      $(info).textContent=TF.description(d.tfSeries[tf],d.cursorMs);
    }

    renderDetailCharts();

    const basisLabel = d.capture.market === 'CRYPTO' ? '精確閉合' : '保守可知';
    const futLabel = d.revealed ? (d.isRangeRequest ? '指定區間回顧（游標後 K 線未顯示）' : '已揭示後續行情') : '未來行情已隱藏';
    $('replayTimeLabel').textContent = `游標 ${TAX.formatTaiwanDateTime(d.cursorMs)} TST (${curIdx + 1}/${d.visibleTimes.length}) · ${basisLabel} · ${futLabel}`;
    $('replayRangeLabel').textContent = `起 ${TAX.formatTaiwanDateTime(d.rangeStart)} → ${d.revealed ? '迄 ' + TAX.formatTaiwanDateTime(d.rangeEnd) : '錨點 ' + TAX.formatTaiwanDateTime(d.anchorMs) + '（後續隱藏）'}${d.playDisabledReason ? ' · ' + d.playDisabledReason : ''}`;
    $('toggleFutureBtn').textContent = d.isRangeRequest
      ? (d.revealed ? '改盲測（隱藏區間後段）' : '揭示完整區間')
      : (d.revealed ? '隱藏未來行情' : '揭示後續行情');
    $('jumpAnchorBtn').textContent = d.isRangeRequest ? '回到區間起點' : '回到收藏錨點';
    $('toggleFutureBtn').classList.toggle('pl-btn-amber', !d.revealed);

    // Respect blind-test note masking when post-outcome note hasn't been revealed yet
    const isMaskedNote = !d.revealed && d.meta.review_timing === 'POST_OUTCOME';
    const noteEl = $('metaCollectReason');
    if (document.activeElement !== noteEl) {
      noteEl.value = isMaskedNote ? '' : (d.meta.collect_reason || '');
      noteEl.placeholder = isMaskedNote ? '事後備註已遮蔽（按「揭示後續行情」顯示）' : '可留空';
    }
    window.PatternLabVolumeUI.render(d);
  }

  // Resize or switch presentation without touching the replay cursor, data,
  // draft metadata, timeframe selection, or playback state.
  function renderDetailCharts() {
    const d = state.detail;
    if (!d || state.view !== 'detail') return;
    // Draw all synchronized charts strictly at d.cursorMs
    if (!$("dailyBgContainer").hidden && $("canvasDaily").getClientRects().length) {
      d.geometries.daily = CHART.renderChart($('canvasDaily'), {
        candles: d.dailyBars,
        asOfMs: d.cursorMs,
        tf: '1d',
        market: d.capture.market,
        settings: state.chartSettings,
        visibleBars: d.visibleBars,
        panOffset: d.panOffset,
        anchorMs: d.anchorMs,
        crosshair: d.crosshair,
        volumeMarkers: window.PatternLabVolumeUI.markers(d,'1d'),
      });
    } else { d.geometries.daily = null; }
    d.geometries.high = $("canvasHigh").getClientRects().length ? CHART.renderChart($('canvasHigh'), {
      candles: d.tfSeries[d.highTf]?.bars || [],
      asOfMs: d.cursorMs,
      tf: d.highTf,
      market: d.capture.market,
      settings: state.chartSettings,
      visibleBars: d.visibleBars,
      panOffset: d.panOffset,
      anchorMs: d.anchorMs,
      crosshair: d.crosshair,
      volumeMarkers: window.PatternLabVolumeUI.markers(d,d.highTf),
    }) : null;
    d.geometries.low = $("canvasLow").getClientRects().length ? CHART.renderChart($('canvasLow'), {
      candles: d.tfSeries[d.lowTf]?.bars || [],
      asOfMs: d.cursorMs,
      tf: d.lowTf,
      market: d.capture.market,
      settings: state.chartSettings,
      visibleBars: d.visibleBars,
      panOffset: d.panOffset,
      anchorMs: d.anchorMs,
      crosshair: d.crosshair,
      volumeMarkers: window.PatternLabVolumeUI.markers(d,d.lowTf),
    }) : null;
  }

  function setChartLayout(layout) {
    if (!['dual','stack','high','low'].includes(layout)) return;
    $('detailLayout').dataset.chartLayout = layout;
    $('chartLayoutControls').querySelectorAll('button[data-chart-layout]').forEach(btn => {
      const active = btn.dataset.chartLayout === layout;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    renderDetailCharts();
  }

  function stepReplay(delta) {
    const d = state.detail;
    if (!d || !d.visibleTimes.length) return false;
    const idx = d.visibleTimes.indexOf(d.cursorMs);
    const next = idx + delta;
    if (next < 0 || next >= d.visibleTimes.length) return false;
    d.cursorMs = d.visibleTimes[next];
    d.panOffset = 0;
    renderDetailStage();
    return next < d.visibleTimes.length - 1;
  }

  // --- Pointer / Touch Zoom, Pan & Synchronized Crosshair ---

  function bindChartInteractions(canvasId, slotKey) {
    const canvas = $(canvasId);
    if (!canvas) return;
    let dragging = false;
    let startX = 0;
    let startPan = 0;
    let pinchStartDist = 0;
    let pinchStartVis = 90;
    const activePointers = new Map();

    const tfOfSlot = () => {
      const d = state.detail;
      if (!d) return '';
      if (slotKey === 'daily') return '1d';
      return slotKey === 'high' ? d.highTf : d.lowTf;
    };

    const updateCrosshair = (clientX, clientY, select = false) => {
      const d = state.detail;
      if (!d) return;
      const geo = d.geometries[slotKey];
      if (!geo) return;
      const rect = canvas.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;
      const idx = geo.indexOfX(x);
      if (idx < 0 || !geo.bars[idx]) return;
      d.crosshair = {
        timeMs: geo.bars[idx].time,
        price: geo.priceOfY(y),
        sourceTf: tfOfSlot(),
      };
      if(select) d.volumeSelection = {tf:tfOfSlot(),time:geo.bars[idx].time};
      renderDetailStage();
    };

    canvas.addEventListener('pointerdown', (e) => {
      const d = state.detail;
      if (!d) return;
      canvas.setPointerCapture(e.pointerId);
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (activePointers.size === 2) {
        dragging = false;
        const pts = [...activePointers.values()];
        pinchStartDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        pinchStartVis = d.visibleBars;
      } else {
        dragging = true;
        startX = e.clientX;
        startPan = d.panOffset;
        updateCrosshair(e.clientX, e.clientY, true);
      }
    });

    canvas.addEventListener('pointermove', (e) => {
      const d = state.detail;
      if (!d) return;
      if (activePointers.has(e.pointerId)) {
        activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      if (activePointers.size === 2 && pinchStartDist > 10) {
        const pts = [...activePointers.values()];
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        const ratio = pinchStartDist / Math.max(10, dist);
        d.visibleBars = Math.max(20, Math.min(240, Math.round(pinchStartVis * ratio)));
        renderDetailStage();
        return;
      }
      if (dragging) {
        const geo = d.geometries[slotKey];
        if (!geo || !geo.stepX) return;
        const dx = e.clientX - startX;
        const deltaBars = Math.round(dx / Math.max(2, geo.stepX));
        d.panOffset = Math.max(0, Math.min(geo.maxPan || 0, startPan + deltaBars));
        d.crosshair = null;
        renderDetailStage();
      } else if (e.pointerType === 'mouse') {
        updateCrosshair(e.clientX, e.clientY);
      }
    });

    const releasePointer = (e) => {
      activePointers.delete(e.pointerId);
      if (activePointers.size < 2) pinchStartDist = 0;
      if (activePointers.size === 0) dragging = false;
    };
    canvas.addEventListener('pointerup', releasePointer);
    canvas.addEventListener('pointercancel', releasePointer);
    canvas.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'mouse' && state.detail && !dragging) {
        state.detail.crosshair = null;
        renderDetailStage();
      }
    });

    canvas.addEventListener('wheel', (e) => {
      const d = state.detail;
      if (!d) return;
      e.preventDefault();
      const factor = e.deltaY > 0 ? 1.14 : 0.88;
      d.visibleBars = Math.max(20, Math.min(240, Math.round(d.visibleBars * factor)));
      renderDetailStage();
    }, { passive: false });
  }

  // --- Detail Metadata, Pattern Chips & Notion Panel ---

  function populateDetailMetadata() {
    const d = state.detail;
    if (!d) return;
    const m = d.meta;

    $('detailSymbol').textContent = m.symbol;
    $('detailMarketPill').textContent = `${m.market} · ${m.exchange} · ${m.high_tf.toUpperCase()}/${m.low_tf.toUpperCase()}${m.has_daily_background ? '/1D' : ''}`;
    $('detailIntegrityPill').textContent = TAX.DATA_INTEGRITY[m.data_integrity]?.label || m.data_integrity;

    const syncInfo = TAX.SYNC_STATUS[m.sync_status || 'LOCAL_ONLY'] || TAX.SYNC_STATUS.LOCAL_ONLY;
    const syncPill = $('detailSyncPill');
    syncPill.textContent = syncInfo.label;
    syncPill.className = 'pl-pill' + (syncInfo.tone === 'emerald' ? ' pl-pill-emerald' : syncInfo.tone === 'amber' ? ' pl-pill-amber' : syncInfo.tone === 'rose' ? ' pl-pill-rose' : '');

    // Notion buttons
    const hasNotion = !!m.notion_url;
    const topNotion = $('detailNotionOpenBtn');
    const panelNotion = $('panelNotionOpenLink');
    topNotion.hidden = !hasNotion;
    panelNotion.hidden = !hasNotion;
    if (hasNotion) {
      topNotion.href = m.notion_url;
      panelNotion.href = m.notion_url;
    }

    $('metaSuperMove').checked = m.super_move === true;
    if ($('metaFailureSample')) {
      $('metaFailureSample').checked = TAX.isFailureSampleCase ? TAX.isFailureSampleCase(m) : (m.is_failure_sample === true);
    }
    $('metaSourceType').value = m.source_type || 'RS_SCANNER';
    $('metaTraded').value = m.traded === true ? 'true' : m.traded === false ? 'false' : '';
    $('metaTradeResult').value = m.trade_result || '';
    $('metaMaxR').value = m.max_r != null ? String(m.max_r) : '';
    $('metaActualR').value = m.actual_r != null ? String(m.actual_r) : '';
    if ($('metaExecEnv')) $('metaExecEnv').value = m.execution_environment || '';
    if ($('metaSopScore')) $('metaSopScore').value = m.sop_score != null ? String(m.sop_score) : '';
    if ($('metaMinR')) $('metaMinR').value = m.min_r != null ? String(m.min_r) : '';
    if ($('metaStopLoss')) $('metaStopLoss').value = m.stop_loss != null ? String(m.stop_loss) : '';
    if ($('metaEntryPrice')) $('metaEntryPrice').value = m.entry_price != null ? String(m.entry_price) : '';
    if ($('metaExitPrice')) $('metaExitPrice').value = m.exit_price != null ? String(m.exit_price) : '';
    if ($('metaHoldingHigh')) $('metaHoldingHigh').value = m.holding_high != null ? String(m.holding_high) : '';
    if ($('metaHoldingLow')) $('metaHoldingLow').value = m.holding_low != null ? String(m.holding_low) : '';
    if ($('metaTradePriceDetails')) {
      const hasAnyPrice = [m.min_r, m.stop_loss, m.entry_price, m.exit_price, m.holding_high, m.holding_low].some((v) => v != null);
      $('metaTradePriceDetails').open = hasAnyPrice;
    }
    $('metaTriageDone').checked = !!m.triage_done;

    const jumpOpenBtn = $('jumpOpenTimeBtn');
    if (jumpOpenBtn) {
      const openMs = m.open_time_utc ? Date.parse(m.open_time_utc) : NaN;
      const canJump = Number.isFinite(openMs) && openMs >= d.origStart && openMs <= d.origEnd && Math.abs(openMs - d.anchorMs) > 60000;
      jumpOpenBtn.hidden = !canJump;
      if (canJump) {
        jumpOpenBtn.title = `跳至實際開倉時間 ${TAX.formatTaiwanDateTime(openMs)} TST（不變更原始 Capture 錨點）`;
      }
    }

    $('notionTargetType').value = m.notion_target_type || '';
    $('notionUrlInput').value = m.notion_url || '';
    $('patternLabDeepLink').value = NOTION.getCanonicalCaseUrl(m.case_id);

    renderDetailPatternChips();
    renderShapeEditor();

    const isFailSample = TAX.isFailureSampleCase ? TAX.isFailureSampleCase(m) : (m.is_failure_sample === true);
    const isOrdLoss = TAX.isOrdinaryLossCase ? TAX.isOrdinaryLossCase(m) : false;
    const failLabel = isFailSample ? '是（失敗樣本）' : (isOrdLoss ? '否（一般虧損）' : '否');
    const envLabel = TAX.getExecutionEnvLabel ? TAX.getExecutionEnvLabel(m.execution_environment) : (m.execution_environment || '未填寫');

    const kv = $('caseMetaKv');
    const rows = [
      ['案例 ID', m.case_id],
      ['Capture ID', m.capture_id.slice(0, 16) + '…'],
      ['做單處', envLabel],
      ['失敗樣本', failLabel],
      ...(m.sop_score != null ? [['SOP 分數', `${m.sop_score}/5`]] : []),
      ...(m.holding_high != null || m.holding_low != null || m.stop_loss != null
        ? [['持倉高／低／SL', `${m.holding_high ?? '—'} / ${m.holding_low ?? '—'} / SL ${m.stop_loss ?? '—'}`]]
        : []),
      ['收藏日期', m.collected_date || '—'],
      [m.is_range_capture ? '回放錨點（區間起點）' : '錨點時間 (TST)', TAX.formatTaiwanDateTime(m.anchor_utc)],
      ...(m.open_time_utc ? [['實際開倉時間 (TST)', TAX.formatTaiwanDateTime(m.open_time_utc)]] : []),
      ['K 棒數', `${m.high_tf.toUpperCase()} ${m.bar_counts?.high || 0} / ${m.low_tf.toUpperCase()} ${m.bar_counts?.low || 0}${m.bar_counts?.daily ? ` / 1D ${m.bar_counts.daily}` : ''}`],
      ['回放時間點', `${m.bar_counts?.replay_steps || d.allTimes.length} 步`],
      ['建立時間', TAX.formatTaiwanDateTime(m.created_at)],
      ['更新時間', TAX.formatTaiwanDateTime(m.updated_at)],
    ];
    kv.innerHTML = rows.map(([k, v]) => `<div class="pl-kv"><span class="pl-kv-k">${escHtml(k)}</span><span class="pl-kv-v">${escHtml(v)}</span></div>`).join('');
  }

  function renderDetailPatternChips() {
    const d = state.detail;
    if (!d) return;
    const m = d.meta;
    const container = $('patternChipList');
    container.replaceChildren();
    const selected = new Set(m.pattern_types || []);
    const suggested = new Set(m.ai_suggested_patterns || []);
    const primary = m.primary_pattern || (m.pattern_types && m.pattern_types[0]) || '';

    $('applyAiSuggestBtn').hidden = !(suggested.size > 0 && selected.size === 0);

    for (const cat of TAX.PATTERN_CATEGORIES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isSel = selected.has(cat.code);
      const isPrim = isSel && primary === cat.code;
      const isSug = !isSel && suggested.has(cat.code);
      btn.className = 'pl-chip' + (isSel ? ' is-active' : '') + (isPrim ? ' is-primary' : '') + (isSug ? ' is-suggested' : '');
      btn.title = cat.desc + (isSel ? '（再次點擊設為／切換主分類，雙擊移除）' : '');
      btn.textContent = `${isPrim ? '★ ' : ''}${cat.code}. ${cat.name}`;
      btn.addEventListener('click', () => {
        if (!selected.has(cat.code)) {
          m.pattern_types = [...(m.pattern_types || []), cat.code];
          if (!m.primary_pattern) m.primary_pattern = cat.code;
        } else if (m.primary_pattern !== cat.code) {
          m.primary_pattern = cat.code;
        } else {
          m.pattern_types = (m.pattern_types || []).filter((x) => x !== cat.code);
          m.primary_pattern = m.pattern_types[0] || '';
        }
        m.user_overridden_patterns = true;
        renderDetailPatternChips();
      });
      container.append(btn);
    }
  }

  function renderShapeEditor() {
    const d=state.detail, editor=$('shape30Editor');
    const key=d&&TAX.shapeField(d.meta);
    editor.hidden=!key;
    if(editor.hidden)return;
    $('shape30Label').textContent=String(d.meta.low_tf).toUpperCase()+' 形態（獨立多選）';
    const box=$('shape30Chips'), status=$('shape30Status'), save=$('shape30Save'), clear=$('shape30Clear');
    box.replaceChildren();
    d.shapeDirty=false;
    let baseline;
    try{baseline=TAX.normalizeShape30(d.meta[key]);}
    catch(err){status.textContent=err.message;save.disabled=clear.disabled=true;return;}
    const chosen=new Set(baseline?.tags||[]);
    status.textContent=baseline?.status==='pending'?'待確認（不是人工分類）':chosen.size?'人工確認':'未分類';
    save.disabled=true;
    clear.disabled=!chosen.size;
    for(const cat of TAX.SHAPE30_CATEGORIES){
      const b=document.createElement('button');b.type='button';b.title=cat.desc;b.textContent=cat.name;
      const paint=()=>{b.className='pl-chip'+(chosen.has(cat.code)?' is-active':'');b.setAttribute('aria-pressed',String(chosen.has(cat.code)));};
      paint();b.onclick=()=>{chosen.has(cat.code)?chosen.delete(cat.code):chosen.add(cat.code);paint();d.shapeDirty=true;save.disabled=false;status.textContent='尚未儲存';};
      box.append(b);
    }
    if(baseline?.status==='pending')save.disabled=false;
    const commit=async(tags)=>{
      save.disabled=clear.disabled=true;
      try{
        const updated=await (key==='shape_1h'?DB.updateShape1h:DB.updateShape30)(d.meta.case_id,{version:1,status:'manual',tags},baseline);
        if(state.detail===d){
          d.meta[key]=updated[key];
          d.meta.firebase_sync=updated.firebase_sync;d.meta.drive_sync=updated.drive_sync;
          d.meta.sync_status=updated.sync_status;d.meta.local_edit_seq=updated.local_edit_seq;
          renderShapeEditor();
        }
        await refreshCaseIndexFromDB();
        showToast('已儲存走勢形態');maybeAutoSync();
      }catch(err){showToast('形態儲存失敗：'+err.message,4000);save.disabled=false;clear.disabled=!baseline?.tags.length;}
    };
    save.onclick=()=>commit([...chosen]);
    clear.onclick=()=>commit([]);
  }

  async function saveCurrentCaseMetadata() {
    const d = state.detail;
    if (!d) return;
    try {
      const numOrNull = (id) => {
        const el = $(id);
        if (!el || el.value === '') return null;
        const n = Number(el.value);
        return Number.isFinite(n) ? n : null;
      };
      const tradedRaw = $('metaTraded').value;
      const envVal = $('metaExecEnv') ? $('metaExecEnv').value : '';
      const sopRaw = numOrNull('metaSopScore');
      if (sopRaw != null && (!Number.isInteger(sopRaw) || sopRaw < 0 || sopRaw > 5)) {
        throw new Error('SOP 分數需為 0 至 5 的整數');
      }
      const patch = {
        pattern_types: d.meta.pattern_types || [],
        primary_pattern: d.meta.primary_pattern || '',
        user_overridden_patterns: true,
        source_type: $('metaSourceType').value,
        super_move: $('metaSuperMove').checked,
        is_failure_sample: $('metaFailureSample') ? $('metaFailureSample').checked : d.meta.is_failure_sample,
        execution_environment: envVal || null,
        sop_score: sopRaw,
        traded: tradedRaw === 'true' ? true : tradedRaw === 'false' ? false : null,
        trade_result: $('metaTradeResult').value,
        max_r: numOrNull('metaMaxR'),
        actual_r: numOrNull('metaActualR'),
        min_r: numOrNull('metaMinR'),
        stop_loss: numOrNull('metaStopLoss'),
        entry_price: numOrNull('metaEntryPrice'),
        exit_price: numOrNull('metaExitPrice'),
        holding_high: numOrNull('metaHoldingHigh'),
        holding_low: numOrNull('metaHoldingLow'),
        triage_done: $('metaTriageDone').checked,
      };
      // Only overwrite collect_reason if not blind-masked
      if (d.revealed || d.meta.review_timing !== 'POST_OUTCOME') {
        patch.collect_reason = $('metaCollectReason').value;
      }
      const updated = await DB.updateCaseMeta(d.meta.case_id, patch, true);
      d.meta = updated;
      await refreshCaseIndexFromDB();
      populateDetailMetadata();
      showToast('已儲存案例分類與欄位');
      maybeAutoSync();
    } catch (err) {
      showToast('儲存失敗：' + err.message, 4000);
    }
  }

  async function saveCurrentNotionLink() {
    const d = state.detail;
    if (!d) return;
    try {
      const urlVal = $('notionUrlInput').value.trim();
      const targetType = $('notionTargetType').value;
      // Enforce strict separation between /trade and /trade like
      let sourceUpdate = d.meta.source_type;
      let tradedUpdate = d.meta.traded;
      if (targetType === 'TRADE_JOURNAL') {
        if (sourceUpdate === 'TRADE_LIKE') {
          throw new Error('此案例標記為未進場，請勿與「實際交易紀錄」混淆；如需變更請先調整資料來源');
        }
        tradedUpdate = true;
        if (sourceUpdate === 'RS_SCANNER') sourceUpdate = 'TRADE';
      } else if (targetType === 'TRADE_LIKE_GALLERY') {
        if (sourceUpdate === 'TRADE' || d.meta.traded === true) {
          throw new Error('此案例為實際交易，請勿連結至「未進場圖庫」');
        }
        tradedUpdate = false;
        if (sourceUpdate === 'RS_SCANNER') sourceUpdate = 'TRADE_LIKE';
      }
      const updated = await DB.updateCaseMeta(d.meta.case_id, {
        notion_url: urlVal,
        notion_target_type: targetType,
        source_type: sourceUpdate,
        traded: tradedUpdate,
      }, true);
      d.meta = updated;
      await refreshCaseIndexFromDB();
      populateDetailMetadata();
      showToast(urlVal ? '已儲存 Notion 雙向連結' : '已清除 Notion 連結');
      maybeAutoSync();
    } catch (err) {
      showToast(err.message, 4500);
    }
  }

  // --- Feature Extraction & Similar Cases ---

  async function ensureCaseFeatures(meta, capture, forceRecompute) {
    if (!meta) return null;
    if (!forceRecompute) {
      const cached = await DB.getFeatureVector(meta.case_id);
      if (cached && cached.feature_version === FEAT.FEATURE_VERSION) return cached;
    }
    const cap = capture || await DB.getRawCapture(meta.capture_id);
    if (!cap) return null;
    const feat = await runWorkerTask(
      'EXTRACT_FEATURES',
      { capture: cap, caseId: meta.case_id, options: { mult1: state.chartSettings.mult1, mult2: state.chartSettings.mult2 } },
      () => FEAT.extractCaseFeatures(cap, meta.case_id, { mult1: state.chartSettings.mult1, mult2: state.chartSettings.mult2 })
    );
    if (feat) {
      await DB.putFeatureVector(feat);
      // Record AI quantitative suggestions without overwriting user choices!
      if (!meta.user_overridden_patterns && feat.suggested_patterns?.length) {
        const freshMeta = (await DB.getCaseMeta(meta.case_id)) || meta;
        const prev = (freshMeta.ai_suggested_patterns || []).join(',');
        if (!freshMeta.user_overridden_patterns && prev !== feat.suggested_patterns.join(',')) {
          const updatedMeta = await DB.updateCaseMeta(meta.case_id, { ai_suggested_patterns: feat.suggested_patterns }, true);
          if (state.detail && state.detail.meta.case_id === meta.case_id) {
            state.detail.meta = updatedMeta;
          }
          maybeAutoSync();
        }
      }
    }
    return feat;
  }

  async function loadDetailFeaturesAndSimilar(forceRecompute) {
    const d = state.detail;
    if (!d) return;
    const metricsBox = $('featureMetricsBox');
    const simList = $('similarList');
    metricsBox.innerHTML = '<div style="font-size:11.5px;color:var(--text-muted);">計算錨點前 11 項量化結構特徵…</div>';

    const feat = await ensureCaseFeatures(d.meta, d.capture, !!forceRecompute);
    if (!state.detail || state.detail.meta.case_id !== d.meta.case_id) return;
    d.feature = feat;

    if (!feat) {
      metricsBox.innerHTML = '<div style="font-size:11.5px;color:var(--text-muted);">K 棒數量不足以計算量化特徵。</div>';
      simList.innerHTML = '';
      return;
    }

    if (feat.suggested_patterns?.length && (!d.meta.ai_suggested_patterns || !d.meta.ai_suggested_patterns.length)) {
      d.meta.ai_suggested_patterns = feat.suggested_patterns;
      renderDetailPatternChips();
    }

    const s = feat.summary;
    const kvRows = [
      ['低週期均線排列', s.ma_order_ltf],
      ['高週期均線排列', s.ma_order_htf],
      ['均線斜率 (10棒)', s.ma_slope_pct_10b != null ? `${s.ma_slope_pct_10b}%` : '—'],
      ['均線等距度', s.ma_equidistance_pct != null ? `${s.ma_equidistance_pct}%` : '—'],
      ['走勢平滑度', s.smoothness_pct != null ? `${s.smoothness_pct}%` : '—'],
      ['距 MA30 / MA60', `${s.dist_ma30_pct ?? '—'}% / ${s.dist_ma60_pct ?? '—'}%`],
      ['回踩深度', s.pullback_pct != null ? `${s.pullback_pct}%` : '—'],
      ['近40棒突兀量', s.spike_count_40b ? `${s.spike_count_40b}次 (最高${s.max_spike_ratio}×)` : '無'],
      ['突兀量後反應', s.spike_count_40b ? `${s.post_spike_pct}%` : '—'],
      ['波動擴張比', s.vol_expansion_ratio != null ? `${s.vol_expansion_ratio}×` : '—'],
      ['結構 (高/低週期)', `${s.htf_structure} / ${s.ltf_structure}`],
    ];
    metricsBox.innerHTML = kvRows.map(([k, v]) => `<div class="pl-kv"><span class="pl-kv-k">${escHtml(k)}</span><span class="pl-kv-v">${escHtml(v)}</span></div>`).join('');

    // Ensure background feature index exists for other cases (bounded batch)
    const allFeatures = await DB.listAllFeatures();
    const indexedIds = new Set(allFeatures.map((f) => f.case_id));
    const missing = state.cases.filter((c) => !indexedIds.has(c.case_id)).slice(0, 30);
    for (const mc of missing) {
      const mf = await ensureCaseFeatures(mc, null, false);
      if (mf) allFeatures.push(mf);
    }

    const ranked = await runWorkerTask(
      'RANK_SIMILAR',
      { targetFeature: feat, allFeatures, limit: 8 },
      () => FEAT.rankSimilarCases(feat, allFeatures, 8)
    );
    if (!state.detail || state.detail.meta.case_id !== d.meta.case_id) return;

    simList.replaceChildren();
    if (!ranked.length) {
      simList.innerHTML = '<div style="font-size:11.5px;color:var(--text-muted);">目前僅有 1 筆可比對的動態案例；匯入更多案例後將自動計算結構相似度。</div>';
      return;
    }

    for (const item of ranked) {
      const card = document.createElement('div');
      card.className = 'pl-sim-item';
      const reasons = (item.topMatches || []).map((m) => `<span>${escHtml(m.label)} ${m.similarityPct}%</span>`).join('');
      card.innerHTML = `
        <div class="pl-sim-head">
          <strong class="mono">${escHtml(item.symbol)}</strong>
          <span class="pl-sim-score">${item.scorePct}%</span>
        </div>
        <div class="pl-sim-reasons">${reasons}</div>
        <div style="display:flex;gap:6px;">
          <button type="button" class="pl-btn pl-btn-sm" data-sim-open>檢視</button>
          <button type="button" class="pl-btn pl-btn-primary pl-btn-sm" data-sim-compare>並排比較</button>
        </div>
      `;
      card.querySelector('[data-sim-open]').onclick = () => navigateToCase(item.case_id);
      card.querySelector('[data-sim-compare]').onclick = () => {
        location.hash = `compare=${encodeURIComponent(d.meta.case_id)},${encodeURIComponent(item.case_id)}`;
      };
      simList.append(card);
    }
  }

  // --- Drawers, Import, Sync & Range Capture ---

  function openDrawer(drawerId) {
    $('drawerBackdrop').hidden = false;
    $('filterDrawer').hidden = drawerId !== 'filterDrawer';
    $('syncDrawer').hidden = drawerId !== 'syncDrawer';
    if (drawerId === 'syncDrawer') {
      refreshAccountSyncUI();
      refreshDriveSyncUI();
      refreshLegacyListUI();
    }
  }

  function closeDrawers() {
    $('drawerBackdrop').hidden = true;
    $('filterDrawer').hidden = true;
    $('syncDrawer').hidden = true;
  }

  function togglePatternFilter(code) {
    if (code === 'ALL') state.filters.patterns.clear();
    else if (state.filters.patterns.has(code)) state.filters.patterns.delete(code);
    else state.filters.patterns.add(code);
    state.page = 1;
    renderFilterPatternChips();
    applyFiltersAndRender();
  }

  function renderQuickPatternChips(scope) {
    const box = $('quickPatternChips');
    if (!box) return;
    const scroll = box.scrollLeft;
    const activeCode = box.contains(document.activeElement) ? document.activeElement.dataset.pattern : null;
    box.replaceChildren();
    const counts = new Map(TAX.PATTERN_CATEGORIES.map((cat) => [cat.code, 0]));
    for (const c of scope) {
      for (const code of new Set(c.pattern_types || [])) {
        if (counts.has(code)) counts.set(code, counts.get(code) + 1);
      }
    }
    for (const cat of [{ code: 'ALL', name: '全部', short: '全部' }, ...TAX.PATTERN_CATEGORIES]) {
      const btn = document.createElement('button');
      const active = cat.code === 'ALL' ? !state.filters.patterns.size : state.filters.patterns.has(cat.code);
      btn.type = 'button';
      btn.dataset.pattern = cat.code;
      btn.className = 'pl-chip' + (active ? ' is-active' : '');
      btn.setAttribute('aria-pressed', String(active));
      btn.title = cat.name;
      btn.textContent = (cat.code === 'ALL' ? cat.name : cat.code + ' ' + cat.name) + ' ' + (cat.code === 'ALL' ? scope.length : counts.get(cat.code));
      btn.addEventListener('click', () => togglePatternFilter(cat.code));
      box.append(btn);
    }
    if (activeCode) {
      const active = Array.from(box.children).find((btn) => btn.dataset.pattern === activeCode);
      if (active) active.focus({ preventScroll: true });
    }
    box.scrollLeft = scroll;
  }

  const shapeFilterOptions = [{code:'ALL',name:'全部'},...TAX.SHAPE30_CATEGORIES,{code:'UNCLASSIFIED',name:'未分類'},{code:'PENDING',name:'待確認'}];
  function matchesShapeSafe(c,filters){
    try{return TAX.shapeMatches(c,filters);}catch(_){return !filters.size;}
  }
  function renderShapeFilters(id,scope){
    const box=$(id);if(!box)return;
    const scroll=box.scrollLeft, activeCode=box.contains(document.activeElement)?document.activeElement.dataset.shape:null;
    box.replaceChildren();
    for(const cat of shapeFilterOptions){
      const b=document.createElement('button');b.type='button';b.dataset.shape=cat.code;
      const active=cat.code==='ALL'?!state.filters.shapes30.size:state.filters.shapes30.has(cat.code);
      b.className='pl-chip'+(active?' is-active':'');b.setAttribute('aria-pressed',String(active));b.title=cat.desc||cat.name;
      b.textContent=cat.name+(scope && cat.code!=='ALL'?' '+scope.filter(c=>matchesShapeSafe(c,new Set([cat.code]))).length:'');
      b.onclick=()=>{if(cat.code==='ALL')state.filters.shapes30.clear();else if(state.filters.shapes30.has(cat.code))state.filters.shapes30.delete(cat.code);else state.filters.shapes30.add(cat.code);
        state.page=1;renderShapeFilters('shape30Filters');applyFiltersAndRender();};
      box.append(b);
    }
    if(activeCode)Array.from(box.children).find(b=>b.dataset.shape===activeCode)?.focus({preventScroll:true});
    box.scrollLeft=scroll;
  }
  function renderFilterPatternChips() {
    renderShapeFilters('shape30Filters');
    const box = $('filterPatternChips');
    box.replaceChildren();
    for (const cat of TAX.PATTERN_CATEGORIES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pl-chip' + (state.filters.patterns.has(cat.code) ? ' is-active' : '');
      btn.textContent = `${cat.code}. ${cat.name}`;
      btn.setAttribute('aria-pressed', String(state.filters.patterns.has(cat.code)));
      btn.addEventListener('click', () => togglePatternFilter(cat.code));
      box.append(btn);
    }
  }

  async function refreshAccountSyncUI() {
    const st = SYNC.getAccountSyncState ? SYNC.getAccountSyncState() : null;
    if (!st || !$('accountSyncBadge')) return;

    const badge = $('accountSyncBadge');
    const topBtn = $('importSyncBtn');
    const statusMap = {
      UNAUTHORIZED: { label: '未登入', cls: 'pl-pill pl-pill-amber', btnText: '同步<span class="hide-xs">／匯入</span>' },
      CONFIRM_BIND: { label: '待確認綁定', cls: 'pl-pill pl-pill-amber', btnText: '待綁定<span class="hide-xs">同步</span>' },
      ACCOUNT_MISMATCH: { label: '帳號不符（已暫停）', cls: 'pl-pill pl-pill-rose', btnText: '帳號!<span class="hide-xs">已隔離</span>' },
      SYNCING: { label: '同步中…', cls: 'pl-pill pl-pill-amber', btnText: '同步中<span class="hide-xs">…</span>' },
      SYNCED: { label: '已登入同步', cls: 'pl-pill pl-pill-emerald', btnText: '同步✓<span class="hide-xs">／匯入</span>' },
      OFFLINE: { label: '離線待同步', cls: 'pl-pill pl-pill-amber', btnText: '離線<span class="hide-xs">待同步</span>' },
      ERROR: { label: '同步失敗／衝突', cls: 'pl-pill pl-pill-rose', btnText: '同步!<span class="hide-xs">待處理</span>' },
    };
    const info = statusMap[st.status] || statusMap.UNAUTHORIZED;
    badge.textContent = info.label;
    badge.className = info.cls;
    if (topBtn) {
      topBtn.innerHTML = info.btnText;
      topBtn.title = st.authorized
        ? `帳號雲端同步：${st.email || st.uid}（${info.label}${st.lastError ? '：' + st.lastError : ''}）`
        : '匯入 JSON、同步本機收藏與雲端帳號同步（尚未登入）';
    }

    $('accountSyncEmail').textContent = st.authorized
      ? `已登入帳號：${st.email || st.uid}（路徑：${st.cloudDocPath || 'duelAccounts/{uid}/state/pattern-lab-sync-v1'}）`
      : '尚未登入雲端帳號（請登入與 RS Scanner 相同的 Google 帳號；未登入前資料僅存於此瀏覽器）';

    $('accountSignInBtn').hidden = !!st.authorized;
    $('accountSignOutBtn').hidden = !st.authorized;
    if ($('accountConfirmBindBtn')) {
      $('accountConfirmBindBtn').hidden = st.status !== 'CONFIRM_BIND';
      if (st.pendingBinding?.localCaseCount) {
        $('accountConfirmBindBtn').textContent = `確認綁定本機 ${st.pendingBinding.localCaseCount} 筆收藏並同步`;
      }
    }
    $('accountSyncNowBtn').disabled = !st.authorized || !!st.syncing || st.status === 'CONFIRM_BIND' || st.status === 'ACCOUNT_MISMATCH';

    const statusEl = $('accountSyncStatusText');
    if (st.lastError) {
      statusEl.textContent = (st.lastSyncedAt ? `上次成功同步：${TAX.formatTaiwanDateTime(st.lastSyncedAt)}｜` : '') + st.lastError;
      statusEl.style.color = (st.status === 'ERROR' || st.status === 'ACCOUNT_MISMATCH') ? 'var(--rose, #fca5a5)' : 'var(--amber, #fde68a)';
    } else if (st.manifestWarning) {
      statusEl.textContent = `上次雲端同步：${st.lastSyncedAt ? TAX.formatTaiwanDateTime(st.lastSyncedAt) : '完成'}｜${st.manifestWarning}`;
      statusEl.style.color = 'var(--amber, #fde68a)';
    } else if (st.lastSyncedAt) {
      const s = st.lastSummary;
      const detail = s ? `（新增 ${s.added}、更新 ${s.updated}、上傳 ${s.synced}、重複略過 ${s.duplicates}）` : '';
      statusEl.textContent = `上次雲端同步：${TAX.formatTaiwanDateTime(st.lastSyncedAt)}${detail}`;
      statusEl.style.color = 'var(--text-sub)';
    } else {
      statusEl.textContent = st.authorized ? '已登入，等待同步…' : '尚未進行帳號雲端同步。';
      statusEl.style.color = 'var(--text-sub)';
    }

    try {
      if (DB.listBackups) {
        const backups = await DB.listBackups();
        $('accountBackupInfo').textContent = backups.length
          ? `已保留 ${backups.length} 份同步前本機安全備份（最新：${TAX.formatTaiwanDateTime(backups[0].created_at)}，${backups[0].case_count} 筆索引／${backups[0].capture_count} 筆原始走勢）`
          : '首次雲端同步前將自動建立本機原始資料備份。';
      }
    } catch (_) {}
  }

  function refreshDriveSyncUI() {
    const cfg = SYNC.loadConfig();
    const summary = SYNC.getAuthSummary();
    $('driveClientIdInput').value = cfg.oauthClientId || '';
    $('driveFolderInput').value = cfg.rootFolderId || '';
    $('driveAutoSyncChk').checked = !!cfg.autoSync;

    const badge = $('driveAuthBadge');
    badge.textContent = summary.authorized ? '已登入授權' : '未登入授權';
    badge.className = 'pl-pill' + (summary.authorized ? ' pl-pill-emerald' : ' pl-pill-amber');

    $('drivePushBtn').disabled = !summary.authorized;
    $('drivePullBtn').disabled = !summary.authorized;

    const missingBox = $('driveMissingAuthBox');
    if (summary.missingAuthItems.length) {
      missingBox.innerHTML = '尚未啟用雲端自動同步缺少項目：<br>• ' + summary.missingAuthItems.map(escHtml).join('<br>• ');
    } else {
      missingBox.textContent = '';
    }
    $('driveSyncStatusText').textContent = summary.lastSyncedAt
      ? `上次雲端同步：${TAX.formatTaiwanDateTime(summary.lastSyncedAt)}${summary.lastError ? '（' + summary.lastError + '）' : ''}`
      : '尚未執行 Google Drive 雲端同步。';
  }

  async function refreshLegacyListUI() {
    const list = await DB.listLegacyCases();
    $('legacyCountBadge').textContent = String(list.length);
    const box = $('legacyListBox');
    box.replaceChildren();
    if (!list.length) {
      box.innerHTML = '<div style="font-size:11.5px;color:var(--text-muted);">尚未匯入舊圖庫靜態檔（支援 rs-pattern-legacy-private-*.json）。</div>';
      return;
    }
    for (const r of list.slice(0, 60)) {
      const row = document.createElement('div');
      row.className = 'pl-kv';
      row.innerHTML = `<span class="mono" style="color:var(--text);">${escHtml(r.symbol)} <small style="color:var(--text-muted);">${escHtml(r.case_id)}</small></span><span style="color:var(--text-muted);font-size:11px;">${escHtml(r.category || '靜態')}</span>`;
      box.append(row);
    }
  }

  function formatChannelSyncPill(m) {
    const fb = m.firebase_sync?.status || 'LOCAL_ONLY';
    const dr = m.drive_sync?.status || 'LOCAL_ONLY';
    const info = TAX.SYNC_STATUS[m.sync_status || 'LOCAL_ONLY'] || TAX.SYNC_STATUS.LOCAL_ONLY;
    const tags = [];
    if (fb === 'CLOUD_SYNCED') tags.push('帳號');
    if (dr === 'CLOUD_SYNCED') tags.push('Drive');
    let label = info.label;
    if (m.sync_status === 'CLOUD_SYNCED' && tags.length) {
      label = `${info.label}（${tags.join('+')}）`;
    } else if (m.sync_status === 'SYNC_FAILED') {
      const ftags = [];
      if (fb === 'SYNC_FAILED') ftags.push('帳號');
      if (dr === 'SYNC_FAILED') ftags.push('Drive');
      if (ftags.length) label = `${info.label}（${ftags.join('+')}）`;
    }
    const title = `帳號同步：${TAX.SYNC_STATUS[fb]?.label || fb}${m.firebase_sync?.error ? '（' + m.firebase_sync.error + '）' : ''}｜Drive 同步：${TAX.SYNC_STATUS[dr]?.label || dr}${m.drive_sync?.error ? '（' + m.drive_sync.error + '）' : ''}`;
    return { label, tone: info.tone, title };
  }

  async function refreshCurrentDetailSyncPill() {
    if (!state.detail) return;
    const m = await DB.getCaseMeta(state.detail.meta.case_id);
    if (!m) return;
    const key=TAX.shapeField(m);
    const shapeChanged=key&&JSON.stringify(state.detail.meta[key])!==JSON.stringify(m[key]);
    state.detail.meta = m;
    if(shapeChanged){
      if(state.detail.shapeDirty) $('shape30Status').textContent='其他裝置已變更，請重新開啟案例再編輯';
      else renderShapeEditor();
    }
    const p = formatChannelSyncPill(m);
    const pill = $('detailSyncPill');
    if (pill) {
      pill.textContent = p.label;
      pill.className = 'pl-pill' + (p.tone === 'emerald' ? ' pl-pill-emerald' : p.tone === 'amber' ? ' pl-pill-amber' : p.tone === 'rose' ? ' pl-pill-rose' : '');
      pill.title = p.title;
    }
  }

  async function maybeAutoSync() {
    const accSt = SYNC.getAccountSyncState ? SYNC.getAccountSyncState() : null;
    if (SYNC.isAccountAuthorized && SYNC.isAccountAuthorized() && accSt?.status !== 'CONFIRM_BIND' && accSt?.status !== 'ACCOUNT_MISMATCH') {
      try {
        const res = await SYNC.syncAccountBoth();
        await refreshCaseIndexFromDB();
        await refreshCurrentDetailSyncPill();
        refreshAccountSyncUI();
        if (res && res.offline) {
          showToast('目前離線：變更已保留於本機，恢復連線後將自動同步', 4000);
        } else if (res && (res.conflicts || res.failed)) {
          showToast(`雲端同步完成，但有 ${res.conflicts + res.failed} 筆衝突／待處理（兩端原資料均已保留）`, 5000);
        }
      } catch (err) {
        await refreshCaseIndexFromDB();
        await refreshCurrentDetailSyncPill();
        refreshAccountSyncUI();
        showToast('雲端同步失敗：' + err.message, 5000);
      }
    }
    const cfg = SYNC.loadConfig();
    if (cfg.autoSync && SYNC.isAuthorized()) {
      try {
        await SYNC.syncBoth();
        await refreshCaseIndexFromDB();
        await refreshCurrentDetailSyncPill();
      } catch (err) { showToast('Google Drive 同步未完成：'+err.message,5000); }
    }
  }

  async function handleBatchJsonFiles(files) {
    if (!files || !files.length) return;
    let totalAdded = 0;
    let totalUpdated = 0;
    let totalDup = 0;
    let totalConf = 0;
    let lastCaseIds = [];
    const errors = [];

    for (const f of Array.from(files)) {
      try {
        if (f.size > 25 * 1024 * 1024) throw new Error('超過 25 MB 上限');
        const json = JSON.parse(await f.text());
        const res = await DB.importJsonPayload(json, { fileName: f.name });
        totalAdded += res.added || 0;
        totalUpdated += res.updated || 0;
        totalDup += res.duplicates || 0;
        totalConf += res.conflicts || 0;
        if (res.caseIds?.length) lastCaseIds = lastCaseIds.concat(res.caseIds);
      } catch (err) {
        errors.push(`${f.name}: ${err.message}`);
      }
    }

    await refreshCaseIndexFromDB();
    refreshLegacyListUI();
    const summary = `匯入完成：新增 ${totalAdded}、更新 ${totalUpdated}、略過重複 ${totalDup}、衝突保留原版 ${totalConf}${errors.length ? `（失敗 ${errors.length} 檔：${errors[0]}）` : ''}`;
    $('importResultText').textContent = summary;
    showToast(summary, 4200);
    if (lastCaseIds.length === 1 && state.view === 'gallery' && state.cases.length === 1) {
      // Ready to inspect immediately while keeping user in gallery
    }
    maybeAutoSync();
  }

  async function refreshCaseIndexFromDB() {
    state.cases = await DB.listCaseIndex();
    applyFiltersAndRender();
  }

  // --- Navigation & Routing ---

  function navigateToGallery() {
    stopPlayback();
    state.view = 'gallery';
    state.detail = null;
    $('homeControls').hidden = false;
    $('galleryView').hidden = false;
    $('detailView').hidden = true;
    $('compareView').hidden = true;
    if (location.hash && location.hash !== '#gallery') {
      history.replaceState(null, '', '#gallery');
    }
    applyFiltersAndRender();
  }

  function navigateToCase(caseId) {
    const targetHash = `#case=${encodeURIComponent(caseId)}`;
    if (location.hash !== targetHash) {
      location.hash = targetHash;
    } else {
      openCaseDetail(caseId);
    }
  }

  async function handleHashChange() {
    const raw = (location.hash || '').replace(/^#/, '');
    if (raw.startsWith('case=')) {
      const id = decodeURIComponent(raw.slice(5));
      if (id) {
        await openCaseDetail(id);
        return;
      }
    }
    if (raw.startsWith('compare=')) {
      const [a, b] = raw.slice(8).split(',').map(decodeURIComponent);
      if (a && b) {
        await openCompareView(a, b);
        return;
      }
    }
    navigateToGallery();
  }

  // --- Event Binding ---

  function bindAllEvents() {
    $('brandHomeLink').addEventListener('click', (e) => {
      e.preventDefault();
      navigateToGallery();
    });

    // Search
    const searchInput = $('searchInput');
    const searchClear = $('searchClearBtn');
    searchInput.addEventListener('input', () => {
      state.search = searchInput.value;
      searchClear.hidden = !state.search;
      state.page = 1;
      applyFiltersAndRender();
    });
    searchClear.addEventListener('click', () => {
      searchInput.value = '';
      state.search = '';
      searchClear.hidden = true;
      state.page = 1;
      applyFiltersAndRender();
    });

    // Market switch
    $('marketSwitch').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-market]');
      if (!btn) return;
      state.market = btn.dataset.market;
      state.page = 1;
      $('marketSwitch').querySelectorAll('[data-market]').forEach((b) => b.classList.toggle('is-active', b === btn));
      applyFiltersAndRender();
    });

    // Bucket tabs
    $('bucketTabs').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-bucket]');
      if (!btn) return;
      state.bucket = btn.dataset.bucket;
      if(state.bucket==='super_move'){
        state.previewMode='daily';
        $('previewModeSwitch').querySelectorAll('[data-preview]').forEach(b=>b.classList.toggle('is-active',b.dataset.preview==='daily'));
      }
      state.page = 1;
      $('bucketTabs').querySelectorAll('[data-bucket]').forEach((b) => b.classList.toggle('is-active', b === btn));
      applyFiltersAndRender();
    });

    // Thumbnail preview mode (Low / High / Dual)
    $('previewModeSwitch').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-preview]');
      if (!btn) return;
      state.previewMode = btn.dataset.preview;
      $('previewModeSwitch').querySelectorAll('[data-preview]').forEach((b) => b.classList.toggle('is-active', b === btn));
      renderGalleryPage();
    });

    // Pager
    $('prevPageBtn').addEventListener('click', () => { if (state.page > 1) { state.page--; renderGalleryPage(); window.scrollTo({ top: 0, behavior: 'smooth' }); } });
    $('nextPageBtn').addEventListener('click', () => { state.page++; renderGalleryPage(); window.scrollTo({ top: 0, behavior: 'smooth' }); });

    // Empty actions
    $('emptySyncLocalBtn').addEventListener('click', async () => {
      const res = await DB.syncFromSharedCaptures();
      await refreshCaseIndexFromDB();
      showToast(`本機共享掃描完成：共 ${res.total} 筆（新增索引 ${res.added} 筆）`);
    });
    $('emptyImportJsonBtn').addEventListener('click', () => $('batchJsonInput').click());
    $('emptyResetFilterBtn').addEventListener('click', clearAllFilters);

    // Compare mode
    $('compareModeBtn').addEventListener('click', () => {
      if (state.cases.length < 2) {
        showToast('至少需要 2 筆動態案例才可進行並排比較');
        return;
      }
      if (state.view !== 'gallery') navigateToGallery();
      state.compareSelectMode = !state.compareSelectMode;
      if (!state.compareSelectMode) state.compareIds = [];
      updateCompareFloatBar();
      renderGalleryPage();
    });
    $('cancelCompareBtn').addEventListener('click', () => {
      state.compareSelectMode = false;
      state.compareIds = [];
      updateCompareFloatBar();
      renderGalleryPage();
    });
    $('startCompareBtn').addEventListener('click', () => {
      if (state.compareIds.length === 2) {
        location.hash = `compare=${encodeURIComponent(state.compareIds[0])},${encodeURIComponent(state.compareIds[1])}`;
      }
    });
    $('compareBackBtn').addEventListener('click', navigateToGallery);
    $('compareSelectA').addEventListener('change', () => renderComparisonPair($('compareSelectA').value, $('compareSelectB').value));
    $('compareSelectB').addEventListener('change', () => renderComparisonPair($('compareSelectA').value, $('compareSelectB').value));

    // Drawers
    $('filterDrawerBtn').addEventListener('click', () => { renderFilterPatternChips(); openDrawer('filterDrawer'); });
    $('importSyncBtn').addEventListener('click', () => openDrawer('syncDrawer'));
    $('drawerBackdrop').addEventListener('click', closeDrawers);
    document.querySelectorAll('[data-close-drawer]').forEach((b) => b.addEventListener('click', closeDrawers));

    // Filter controls
    $('filterSource').addEventListener('change', (e) => { state.filters.source = e.target.value; state.page = 1; applyFiltersAndRender(); });
    if ($('filterExecEnv')) $('filterExecEnv').addEventListener('change', (e) => { state.filters.execEnv = e.target.value; state.page = 1; applyFiltersAndRender(); });
    if ($('filterFailureMode')) $('filterFailureMode').addEventListener('change', (e) => { state.filters.failureMode = e.target.value; state.page = 1; applyFiltersAndRender(); });
    $('filterSync').addEventListener('change', (e) => { state.filters.sync = e.target.value; state.page = 1; applyFiltersAndRender(); });
    $('filterNotion').addEventListener('change', (e) => { state.filters.notion = e.target.value; state.page = 1; applyFiltersAndRender(); });
    $('filterSort').addEventListener('change', (e) => { state.filters.sort = e.target.value; state.page = 1; applyFiltersAndRender(); });
    $('clearFiltersBtn').addEventListener('click', clearAllFilters);

    // Import & Sync controls
    $('syncSharedLocalBtn').addEventListener('click', async () => {
      const res = await DB.syncFromSharedCaptures();
      await refreshCaseIndexFromDB();
      const msg = `已同步共享本機收藏（rs_dynamic_patterns_v1）：共 ${res.total} 筆，本次新增 ${res.added} 筆，已有 ${res.existing} 筆。`;
      $('importResultText').textContent = msg;
      showToast(msg);
      await maybeAutoSync();
    });
    $('batchJsonBtn').addEventListener('click', () => $('batchJsonInput').click());
    $('batchJsonInput').addEventListener('change', async (e) => {
      await handleBatchJsonFiles(e.target.files);
      e.target.value = '';
    });
    $('exportAllIndexBtn').addEventListener('click', async () => {
      const payload = await DB.exportAllIndexJson();
      await SYNC.downloadJsonFile(payload, `pattern-lab-index-${new Date().toISOString().slice(0, 10)}.json`);
      showToast('已匯出本機索引檔（此為本機檔案，非雲端同步）');
    });

    // Firebase Account sync controls (shared Google account with RS Scanner)
    if ($('accountSignInBtn')) {
      $('accountSignInBtn').addEventListener('click', async () => {
        $('accountSignInBtn').disabled = true;
        try {
          const res = await SYNC.signInAccount();
          if (res?.redirected) {
            showToast('正在前往 Google 登入授權…');
            return;
          }
          refreshAccountSyncUI();
          showToast(`已登入 ${res?.email || 'Google 帳號'}，正在自動合併並同步收藏…`);
        } catch (err) {
          refreshAccountSyncUI();
          showToast('登入失敗：' + err.message, 4500);
        } finally {
          $('accountSignInBtn').disabled = false;
        }
      });
    }
    if ($('accountConfirmBindBtn')) {
      $('accountConfirmBindBtn').addEventListener('click', async () => {
        $('accountConfirmBindBtn').disabled = true;
        try {
          const res = await SYNC.confirmAccountBinding();
          await refreshCaseIndexFromDB();
          await refreshCurrentDetailSyncPill();
          refreshAccountSyncUI();
          showToast(`已完成帳號綁定與首次安全同步（新增 ${res.added}、上傳 ${res.synced}、重複 ${res.duplicates}）`);
        } catch (err) {
          refreshAccountSyncUI();
          showToast('綁定同步失敗：' + err.message, 5000);
        } finally {
          $('accountConfirmBindBtn').disabled = false;
        }
      });
    }
    if ($('accountSignOutBtn')) {
      $('accountSignOutBtn').addEventListener('click', async () => {
        try {
          await SYNC.signOutAccount();
          refreshAccountSyncUI();
          showToast('已登出雲端帳號（本機資料仍完整保留）');
        } catch (err) {
          showToast('登出失敗：' + err.message, 4000);
        }
      });
    }
    if ($('accountSyncNowBtn')) {
      $('accountSyncNowBtn').addEventListener('click', async () => {
        $('accountSyncNowBtn').disabled = true;
        try {
          const res = await SYNC.syncAccountBoth((msg) => {
            if ($('accountSyncStatusText')) $('accountSyncStatusText').textContent = msg;
          });
          await refreshCaseIndexFromDB();
          await refreshCurrentDetailSyncPill();
          refreshLegacyListUI();
          refreshAccountSyncUI();
          if (res?.offline) {
            showToast('目前離線，本機變更已保留，恢復連線後將自動同步', 4500);
          } else {
            showToast(`雲端同步完成：新增 ${res.added}、更新 ${res.updated}、上傳 ${res.synced}、衝突／失敗 ${(res.conflicts || 0) + (res.failed || 0)}`);
          }
        } catch (err) {
          refreshAccountSyncUI();
          showToast('雲端同步失敗：' + err.message, 5000);
        } finally {
          refreshAccountSyncUI();
        }
      });
    }
    if ($('accountBackupBtn')) {
      $('accountBackupBtn').addEventListener('click', async () => {
        try {
          const info = await SYNC.createManualBackup('manual_download');
          const full = await DB.getBackup(info.backup_id);
          await SYNC.downloadJsonFile(full, `${info.backup_id}.json`);
          refreshAccountSyncUI();
          showToast(`已建立並下載本機原始資料備份（${info.case_count} 筆索引／${info.capture_count} 筆走勢）`);
        } catch (err) {
          showToast('備份失敗：' + err.message, 4000);
        }
      });
    }

    // Google Drive sync controls
    $('driveSaveCfgBtn').addEventListener('click', () => {
      SYNC.saveConfig({
        oauthClientId: $('driveClientIdInput').value.trim(),
        rootFolderId: $('driveFolderInput').value.trim(),
        autoSync: $('driveAutoSyncChk').checked,
      });
      refreshDriveSyncUI();
      showToast('已儲存 Google Drive 同步設定於此瀏覽器');
    });
    $('driveSignInBtn').addEventListener('click', async () => {
      try {
        SYNC.saveConfig({
          oauthClientId: $('driveClientIdInput').value.trim(),
          rootFolderId: $('driveFolderInput').value.trim(),
          autoSync: $('driveAutoSyncChk').checked,
        });
        await SYNC.signInGoogleDrive();
        refreshDriveSyncUI();
        showToast('Google Drive 登入授權成功'); $('drivePushBtn').click();
      } catch (err) {
        showToast('授權失敗：' + err.message, 4500);
      }
    });
    $('drivePushBtn').addEventListener('click', async () => {
      $('drivePushBtn').disabled = true;
      try {
        const res = await SYNC.syncBoth((msg) => { $('driveSyncStatusText').textContent = msg; });
        await refreshCaseIndexFromDB();
        refreshDriveSyncUI();
        showToast(`同步完成：下載新增 ${res.added}、上傳 ${res.synced}、失敗 ${res.failed}、待處理 ${res.skipped}`);
      } catch (err) {
        $('driveSyncStatusText').textContent = '同步失敗：' + err.message;
        showToast('同步失敗：' + err.message, 4500);
      } finally {
        refreshDriveSyncUI();
      }
    });
    $('drivePullBtn').addEventListener('click', async () => {
      $('drivePullBtn').disabled = true;
      try {
        const res = await SYNC.syncPullFromDrive((msg) => { $('driveSyncStatusText').textContent = msg; });
        await refreshCaseIndexFromDB();
        refreshLegacyListUI();
        refreshDriveSyncUI();
        showToast(`雲端拉取完成：新增 ${res.added}、更新 ${res.updated}、重複 ${res.duplicates}、待處理 ${res.skipped}`);
      } catch (err) {
        $('driveSyncStatusText').textContent = '拉取失敗：' + err.message;
        showToast('拉取失敗：' + err.message, 4500);
      } finally {
        refreshDriveSyncUI();
      }
    });

    // Range collector inside Pattern Lab
    const rangeForm = $('rangeCollectForm');
    if (rangeForm) {
      const yesterday = new Date(Date.now() + 8 * 3600000 - 86400000).toISOString().slice(0, 10);
      rangeForm.elements.startDate.value = yesterday;
      rangeForm.elements.endDate.value = yesterday;
      rangeForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = $('rangeSubmitBtn');
        const status = $('rangeCollectStatus');
        btn.disabled = true;
        try {
          const vals = Object.fromEntries(new FormData(rangeForm));
          const req = window.RSRangeSource.request(vals);
          status.textContent = `正在抓取 ${req.symbol} 已閉合區間行情…`;
          let stockProxy = null;
          try { stockProxy = JSON.parse(localStorage.getItem('rs_tv_scanner_settings_v3') || '{}').stockProxyUrl || null; } catch (_) {}
          const data = await window.RSRangeSource.load(req, fetch, stockProxy);
          const rec = await DP.makeRangeRecord(req, data, vals.note || '');
          await DB.saveRawCaptureIfAbsent(rec);
          const meta = DB.buildCaseMetaFromCapture(rec, await DB.getCaseMeta(rec.capture_id), null);
          await DB.putCaseMeta(meta);
          await refreshCaseIndexFromDB();
          status.textContent = `收藏完成：${meta.case_id}`;
          showToast(`已收藏 ${meta.symbol}`);
          closeDrawers();
          navigateToCase(meta.case_id);
          maybeAutoSync();
        } catch (err) {
          status.textContent = '抓取失敗：' + err.message;
        } finally {
          btn.disabled = false;
        }
      });
    }

    // GPT / Gemini / Muse JSON Upsert
    $('applyAgentJsonBtn').addEventListener('click', async () => {
      const st = $('agentJsonStatus');
      try {
        const obj = JSON.parse($('agentJsonTextarea').value.trim());
        NOTION.validateAgentPayload(obj);
        const res = await DB.importJsonPayload(obj, { fileName: 'agent-json' });
        await refreshCaseIndexFromDB();
        st.textContent = `套用成功（新增 ${res.added || 0}、更新 ${res.updated || 0}）`;
        showToast('已套用案例 JSON 更新');
        if (state.detail && res.caseIds?.includes(state.detail.meta.case_id)) {
          state.detail.meta = await DB.getCaseMeta(state.detail.meta.case_id);
          populateDetailMetadata();
        }
        maybeAutoSync();
      } catch (err) {
        st.textContent = '格式或驗證錯誤：' + err.message;
      }
    });

    // Detail View controls
    $('backToGalleryBtn').addEventListener('click', navigateToGallery);
    $('detailCopyLinkBtn').addEventListener('click', async () => {
      if (!state.detail) return;
      const url = NOTION.getCanonicalCaseUrl(state.detail.meta.case_id);
      try { await navigator.clipboard.writeText(url); showToast('已複製案例獨立網址'); } catch { showToast(url); }
    });
    $('detailCompareBtn').addEventListener('click', () => {
      if (!state.detail) return;
      if (state.cases.length < 2) { showToast('至少需要 2 筆案例才可比較'); return; }
      const other = state.cases.find((c) => c.case_id !== state.detail.meta.case_id);
      location.hash = `compare=${encodeURIComponent(state.detail.meta.case_id)},${encodeURIComponent(other.case_id)}`;
    });
    $('detailExportBtn').addEventListener('click', async () => {
      if (!state.detail) return;
      const bundle = await DB.exportSingleCaseBundle(state.detail.meta.case_id);
      await SYNC.downloadJsonFile(bundle, `${state.detail.meta.case_id}.json`);
      showToast('已匯出單一案例私有 JSON');
    });
    // Delete confirmation uses an in-page modal: some browsers/automation
    // auto-dismiss the native confirm dialog, silently cancelling deletion.
    let pendingDeleteMeta = null;
    let deleteInProgress = false;
    const closeDeleteConfirm = () => {
      if (deleteInProgress) return;
      $('deleteConfirmOverlay').hidden = true;
      pendingDeleteMeta = null;
      $('detailDeleteBtn').focus();
    };
    $('detailDeleteBtn').addEventListener('click', () => {
      if (!state.detail || deleteInProgress) return;
      const meta = state.detail.meta;
      pendingDeleteMeta = meta;
      $('deleteConfirmSymbol').textContent = meta.symbol;
      $('deleteConfirmRange').textContent = `${TAX.formatTaiwanDateTime(meta.range_start_utc)} – ${TAX.formatTaiwanDateTime(meta.range_end_utc)}`;
      $('deleteConfirmCaseId').textContent = meta.case_id;
      $('deleteConfirmOverlay').hidden = false;
      $('deleteConfirmCancelBtn').focus();
    });
    $('deleteConfirmCancelBtn').addEventListener('click', closeDeleteConfirm);
    $('deleteConfirmOverlay').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeDeleteConfirm();
    });
    $('deleteConfirmOverlay').addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeDeleteConfirm();
      } else if (e.key === 'Tab') {
        const focusables = [$('deleteConfirmCancelBtn'), $('deleteConfirmOkBtn')].filter((b) => !b.disabled);
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    });
    $('deleteConfirmOkBtn').addEventListener('click', async () => {
      if (!pendingDeleteMeta || deleteInProgress) return;
      const meta = pendingDeleteMeta;
      deleteInProgress = true;
      const btn = $('detailDeleteBtn');
      const okBtn = $('deleteConfirmOkBtn');
      const cancelBtn = $('deleteConfirmCancelBtn');
      btn.disabled = true;
      btn.textContent = '刪除中…';
      okBtn.disabled = true;
      okBtn.textContent = '刪除中…';
      cancelBtn.disabled = true;
      try {
        const res = await SYNC.deleteCase(meta.case_id);
        state.cases = await DB.listCaseIndex();
        deleteInProgress = false;
        $('deleteConfirmOverlay').hidden = true;
        pendingDeleteMeta = null;
        navigateToGallery();
        if (res.cloudDeleted) {
          showToast(`已刪除案例 ${res.symbol}（本機與雲端）`, 4200);
        } else if (res.cloudError) {
          showToast(`本機已刪除 ${res.symbol}，但雲端刪除失敗：${res.error}（待同步重試）`, 6000);
        } else {
          showToast(`已刪除本機案例 ${res.symbol}；${res.error || '雲端刪除待下次登入同步套用'}`, 6000);
        }
      } catch (err) {
        deleteInProgress = false;
        $('deleteConfirmOverlay').hidden = true;
        pendingDeleteMeta = null;
        showToast('刪除失敗：' + err.message, 6000);
        btn.focus();
      } finally {
        deleteInProgress = false;
        btn.disabled = false;
        btn.textContent = '刪除案例';
        okBtn.disabled = false;
        okBtn.textContent = '確定刪除';
        cancelBtn.disabled = false;
      }
    });
    $('chartLayoutControls').addEventListener('click', e => {
      const btn = e.target.closest('button[data-chart-layout]');
      if (btn && state.view === 'detail') setChartLayout(btn.dataset.chartLayout);
    });
    $('detailFullscreenBtn').addEventListener('click', () => {
      const el = $('detailView');
      const entering = !el.classList.contains('is-fullscreen');
      el.classList.toggle('is-fullscreen', entering);
      $('detailFullscreenBtn').textContent = entering ? '離開全螢幕' : '全螢幕';
      if (entering && el.requestFullscreen) {
        el.requestFullscreen().catch(() => {});
      } else if (!entering && document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
      setTimeout(() => renderDetailCharts(), 60);
    });
    document.addEventListener('fullscreenchange', () => {
      if (!document.fullscreenElement && $('detailView').classList.contains('is-fullscreen')) {
        $('detailView').classList.remove('is-fullscreen');
        $('detailFullscreenBtn').textContent = '全螢幕';
        setTimeout(() => renderDetailCharts(), 60);
      }
    });

    for(const [id,key] of [['detailHighTf','highTf'],['detailLowTf','lowTf']]){
      $(id).addEventListener('click',e=>{
        const btn=e.target.closest('[data-tf]'),d=state.detail;
        if(!d||!btn||btn.disabled||!d.tfSeries[btn.dataset.tf])return;
        stopPlayback();d[key]=btn.dataset.tf;d.panOffset=0;d.crosshair=null;
        renderDetailStage();
      });
    }

    // Daily background toggle
    $('toggleDailyBgBtn').addEventListener('click', () => { if (state.detail) { state.detail.showDailyBg = false; renderDetailStage(); } });
    $('showDailyBgBtn').addEventListener('click', () => { if (state.detail) { state.detail.showDailyBg = true; renderDetailStage(); } });

    // Replay transport
    $('replaySlider').addEventListener('input', (e) => {
      stopPlayback();
      const d = state.detail;
      if (!d) return;
      const idx = Number(e.target.value);
      if (d.visibleTimes[idx] != null) {
        d.cursorMs = d.visibleTimes[idx];
        d.panOffset = 0;
        renderDetailStage();
      }
    });
    $('stepPrevBtn').addEventListener('click', () => { stopPlayback(); stepReplay(-1); });
    $('stepNextBtn').addEventListener('click', () => { stopPlayback(); stepReplay(1); });
    $('playPauseBtn').addEventListener('click', () => {
      const d = state.detail;
      if (!d) return;
      if (playTimer) { stopPlayback(); return; }
      if (d.visibleTimes.length <= 1) {
        showToast(d.playDisabledReason || '無法播放：目前時間軸只有 ' + d.visibleTimes.length + ' 個閉合時間點（需至少 2 個）。', 4200);
        return;
      }
      if (d.cursorMs >= d.visibleTimes[d.visibleTimes.length - 1]) {
        d.cursorMs = d.visibleTimes[0];
        renderDetailStage();
      }
      $('playPauseBtn').textContent = '⏸ 暫停';
      const delay = Math.max(80, Number($('speedSelect').value) || 500);
      playTimer = setInterval(() => {
        if (!stepReplay(1)) stopPlayback();
      }, delay);
    });
    $('speedSelect').addEventListener('change', () => {
      if (playTimer) {
        stopPlayback();
        $('playPauseBtn').click();
      }
    });
    $('jumpAnchorBtn').addEventListener('click', () => {
      stopPlayback();
      const d = state.detail;
      if (!d) return;
      d.cursorMs = d.anchorMs;
      d.panOffset = 0;
      renderDetailStage();
    });
    if ($('jumpOpenTimeBtn')) {
      $('jumpOpenTimeBtn').addEventListener('click', () => {
        stopPlayback();
        const d = state.detail;
        if (!d || !d.meta?.open_time_utc) return;
        const openMs = Date.parse(d.meta.open_time_utc);
        if (!Number.isFinite(openMs)) return;
        if (openMs > d.anchorMs) d.revealed = true;
        const pool = DP.replayView({ times: d.allTimes, start: d.rangeStart, end: d.rangeEnd, anchor: d.anchorMs, revealed: d.revealed, rangeRequest: d.isRangeRequest }).visible;
        if (!pool.length) return;
        let target = pool[0];
        for (const t of pool) {
          if (t <= openMs) target = t;
          else break;
        }
        d.cursorMs = target;
        d.panOffset = 0;
        renderDetailStage();
        showToast(`已跳至開倉前最新閉合 K 棒（${TAX.formatTaiwanDateTime(target)} TST；未改動原始 Capture 錨點）`, 3600);
      });
    }
    $('toggleFutureBtn').addEventListener('click', () => {
      stopPlayback();
      const d = state.detail;
      if (!d) return;
      d.revealed = !d.revealed;
      if (!d.revealed && d.cursorMs > d.anchorMs) {
        d.cursorMs = d.anchorMs;
      }
      d.panOffset = 0;
      renderDetailStage();
    });
    $('setStartRangeBtn').addEventListener('click', () => {
      stopPlayback();
      const d = state.detail;
      if (!d) return;
      d.rangeStart = d.cursorMs;
      if (d.rangeEnd < d.rangeStart) d.rangeEnd = d.rangeStart;
      renderDetailStage();
      showToast('已更新回放起始點');
    });
    $('setEndRangeBtn').addEventListener('click', () => {
      stopPlayback();
      const d = state.detail;
      if (!d) return;
      d.rangeEnd = d.cursorMs;
      if (d.rangeStart > d.rangeEnd) d.rangeStart = d.rangeEnd;
      renderDetailStage();
      showToast('已更新回放結束點');
    });
    $('resetRangeBtn').addEventListener('click', () => {
      stopPlayback();
      const d = state.detail;
      if (!d) return;
      d.rangeStart = d.origStart;
      d.rangeEnd = d.origEnd;
      d.panOffset = 0;
      renderDetailStage();
    });
    $('zoomInBtn').addEventListener('click', () => { if (state.detail) { state.detail.visibleBars = Math.max(20, Math.round(state.detail.visibleBars * 0.78)); renderDetailStage(); } });
    $('zoomOutBtn').addEventListener('click', () => { if (state.detail) { state.detail.visibleBars = Math.min(240, Math.round(state.detail.visibleBars * 1.28)); renderDetailStage(); } });
    $('resetPanBtn').addEventListener('click', () => { if (state.detail) { state.detail.panOffset = 0; state.detail.visibleBars = 90; renderDetailStage(); } });

    // Indicator toggles
    const onIndicatorChange = () => {
      state.chartSettings.showSuddenVol = $('chkSuddenVol').checked;
      state.chartSettings.mult1 = Math.max(1.1, Math.min(20, Number($('inpMult1').value) || 2.5));
      state.chartSettings.mult2 = Math.max(1.5, Math.min(50, Number($('inpMult2').value) || 5.0));
      state.chartSettings.showStructure = $('chkSmc').checked;
      state.chartSettings.showInternal = $('chkSmcInternal').checked;
      state.chartSettings.showVolume = $('chkVol').checked;
      state.chartSettings.showVolMA = $('chkVolMa').checked;
      state.chartSettings.maType = $('selMaType').value;
      saveChartSettings();
      renderDetailStage();
    };
    ['chkSuddenVol', 'inpMult1', 'inpMult2', 'chkSmc', 'chkSmcInternal', 'chkVol', 'chkVolMa', 'selMaType'].forEach((id) => {
      $(id).addEventListener('change', onIndicatorChange);
    });

    // Side panel tabs
    document.querySelectorAll('[data-panel-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = btn.dataset.panelTab;
        document.querySelectorAll('[data-panel-tab]').forEach((b) => b.classList.toggle('is-active', b === btn));
        $('panelMeta').hidden = t !== 'meta';
        $('panelNotion').hidden = t !== 'notion';
        $('panelSimilar').hidden = t !== 'similar';
        $('panelVolume').hidden = t !== 'volume';
        if(t==='volume')window.PatternLabVolumeUI.render(state.detail,true);
      });
    });

    $('applyAiSuggestBtn').addEventListener('click', () => {
      const d = state.detail;
      if (!d || !d.meta.ai_suggested_patterns?.length) return;
      d.meta.pattern_types = [...d.meta.ai_suggested_patterns];
      d.meta.primary_pattern = d.meta.pattern_types[0] || '';
      renderDetailPatternChips();
    });
    $('saveMetaBtn').addEventListener('click', saveCurrentCaseMetadata);
    $('saveNotionLinkBtn').addEventListener('click', saveCurrentNotionLink);
    $('copyNotionMdBtn').addEventListener('click', async () => {
      if (!state.detail) return;
      const block = NOTION.buildNotionBacklinkBlock(state.detail.meta);
      try { await navigator.clipboard.writeText(block.markdown); showToast('已複製 Notion 雙向連結 Markdown'); } catch { showToast(block.url); }
    });
    $('copyAgentJsonBtn').addEventListener('click', async () => {
      if (!state.detail) return;
      const payload = JSON.stringify(NOTION.buildAgentCaseContract(state.detail.meta, state.detail.revealed && state.detail.cursorMs >= state.detail.origEnd), null, 2);
      try { await navigator.clipboard.writeText(payload); showToast('已複製 GPT／Muse 案例 JSON'); } catch { showToast('複製失敗'); }
    });
    $('recomputeFeaturesBtn').addEventListener('click', () => loadDetailFeaturesAndSimilar(true));

    window.PatternLabVolumeUI.bind({
      getDetail:()=>state.detail,render:renderDetailStage,toast:showToast,
      save:async(d,event,remove)=>{
        const updated=await DB.updateVolumeEvent(d.meta.case_id,event,remove,d.meta.volume_events||[]);
        d.meta=updated;
        await refreshCaseIndexFromDB();
        maybeAutoSync();
      }
    });
    // Chart pointer & touch interactions
    bindChartInteractions('canvasDaily', 'daily');
    bindChartInteractions('canvasHigh', 'high');
    bindChartInteractions('canvasLow', 'low');

    // Keyboard shortcuts inside Detail View
    document.addEventListener('keydown', (e) => {
      if (state.view !== 'detail' || !state.detail) return;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) || document.activeElement?.closest('#chartLayoutControls')) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); stopPlayback(); stepReplay(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); stopPlayback(); stepReplay(1); }
      else if (e.key === ' ') { e.preventDefault(); $('playPauseBtn').click(); }
      else if (e.key === 'Escape' && $('detailView').classList.contains('is-fullscreen')) { $('detailFullscreenBtn').click(); }
    });

    // Resize redraw
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (state.view === 'detail' && state.detail) renderDetailCharts();
        if (state.view === 'compare') renderComparisonPair($('compareSelectA').value, $('compareSelectB').value);
      }, 100);
    });

    $('filterArchiveTf').addEventListener('change',e=>{state.filters.archiveTf=e.target.value;state.page=1;applyFiltersAndRender();});
    window.addEventListener('hashchange', handleHashChange);
  }

  function clearAllFilters() {
    state.search = '';
    $('searchInput').value = '';
    $('searchClearBtn').hidden = true;
    state.market = 'ALL';
    state.bucket = 'all';
    state.filters.patterns.clear();
    state.filters.shapes30.clear();
    state.filters.archiveTf='ALL';
    $('filterArchiveTf').value='ALL';
    renderShapeFilters('shape30Filters');
    state.filters.source = 'ALL';
    state.filters.execEnv = 'ALL';
    state.filters.failureMode = 'ALL';
    state.filters.sync = 'ALL';
    state.filters.notion = 'ALL';
    state.filters.sort = 'updated_desc';
    $('filterSource').value = 'ALL';
    if ($('filterExecEnv')) $('filterExecEnv').value = 'ALL';
    if ($('filterFailureMode')) $('filterFailureMode').value = 'ALL';
    $('filterSync').value = 'ALL';
    $('filterNotion').value = 'ALL';
    $('filterSort').value = 'updated_desc';
    $('marketSwitch').querySelectorAll('[data-market]').forEach((b) => b.classList.toggle('is-active', b.dataset.market === 'ALL'));
    $('bucketTabs').querySelectorAll('[data-bucket]').forEach((b) => b.classList.toggle('is-active', b.dataset.bucket === 'all'));
    state.page = 1;
    renderFilterPatternChips();
    applyFiltersAndRender();
  }

  // --- Bootstrap ---
  async function bootstrap() {
    bindAllEvents();
    // Auto-reconcile shared RS Scanner IndexedDB non-destructively on load
    try {
      await DB.syncFromSharedCaptures();
    } catch (err) {
      console.warn('Shared IDB sync warning:', err);
    }
    await refreshCaseIndexFromDB();
    await handleHashChange();
    if (SYNC.initAccountSync) {
      SYNC.initAccountSync({
        onStateChange: () => {
          refreshAccountSyncUI();
        },
        onRemoteChange: async (res) => {
          await refreshCaseIndexFromDB();
          await refreshCurrentDetailSyncPill();
          refreshLegacyListUI();
          refreshAccountSyncUI();
          if (res && (res.added || res.updated)) {
            showToast(`已從雲端同步 ${res.added + res.updated} 筆收藏變更`);
          }
        },
      }).catch((err) => {
        console.warn('Account sync init warning:', err);
        refreshAccountSyncUI();
      });
    }
    if(new URLSearchParams(location.search).get('sync')==='1'){
      openDrawer('syncDrawer');
      ($('accountSyncBadge') || $('driveAuthBadge')).scrollIntoView({block:'center'});
    }
    let refreshing=false;
    async function reconcile(){
      if(document.hidden||refreshing)return;
      refreshing=true;
      try{await DB.syncFromSharedCaptures(); await refreshCaseIndexFromDB(); await maybeAutoSync();}
      catch(err){showToast(err.message);}
      finally{refreshing=false;}
    }
    window.addEventListener('storage',e=>{if(e.key==='pl-capture-change')reconcile()});
    document.addEventListener('visibilitychange',reconcile);
    window.addEventListener('online',reconcile);
    // A still-authorized open Lab tab also checks remote changes.
    setInterval(()=>{if((SYNC.isAccountAuthorized&&SYNC.isAccountAuthorized())||(SYNC.loadConfig().autoSync&&SYNC.isAuthorized()))reconcile()},60000);
  }

  window.__PATTERN_LAB__ = {
    state,
    DB,
    TAX,
    FEAT,
    CHART,
    SYNC,
    NOTION,
    refreshCaseIndexFromDB,
    openCaseDetail,
    openCompareView,
    handleBatchJsonFiles,
  };

  window.addEventListener('DOMContentLoaded', bootstrap);
})();


