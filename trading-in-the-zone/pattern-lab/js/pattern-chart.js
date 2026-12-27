/* Pattern Lab V1 — Cream K-Line Chart & Thumbnail Engine (Strict Anti-Lookahead)
 *
 * Reuses:
 * - RSPatternReplayCore (computeMA, computeSuddenVolumeFlags, sliceCandlesStrictAsOf)
 * - RSMarketStructure (computeMarketStructure, drawMarketStructureOverlay)
 *
 * Visual Spec:
 * - Background #FAF0E1 (Scanner Cream)
 * - Rising candle: hollow #FAF0E1 body, #1a1a1a outline
 * - Falling candle: solid #1a1a1a body
 * - MA30 #5E1D8E, MA45 #4A90E2, MA60 #43A047
 * - Sudden Vol 1 #ff9800, Sudden Vol 2 #c62828
 * - Volume bars + Volume MA + CHoCH / BOS overlay
 * - Synchronized multi-timeframe crosshair, zoom, pan, anchor marker
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../../rs-scanner-v2/pattern_replay_core.js'),
      require('../../rs-scanner-v2/market_structure.js')
    );
  } else {
    root.PatternLabChart = factory(root.RSPatternReplayCore, root.RSMarketStructure);
  }
}(typeof self !== 'undefined' ? self : this, function (PR, SMC) {
  'use strict';

  const PALETTE = Object.freeze({
    bg: '#FAF0E1',
    grid: 'rgba(0,0,0,0.065)',
    border: 'rgba(74,69,62,0.16)',
    text: '#4a453e',
    textStrong: '#1f1c18',
    ink: '#1a1a1a',
    volUp: 'rgba(38,166,154,0.55)',
    volDown: 'rgba(239,83,80,0.55)',
    volMA: 'rgba(74,69,62,0.75)',
    ma30: '#5E1D8E',
    ma45: '#4A90E2',
    ma60: '#43A047',
    spike1: '#ff9800',
    spike2: '#c62828',
    anchorLine: 'rgba(14,116,144,0.68)',
    crosshair: 'rgba(31,28,24,0.48)',
    crossTagBg: '#1f2937',
    crossTagText: '#f8fafc',
    lastPrice: 'rgba(185,28,28,0.52)',
  });

  const DEFAULT_CHART_SETTINGS = Object.freeze({
    maType: 'SMA',
    showMa30: true,
    showMa45: true,
    showMa60: true,
    showVolume: true,
    showVolMA: true,
    showSuddenVol: true,
    mult1: 2.5,
    mult2: 5.0,
    showStructure: true,
    showSwingChoch: true,
    showSwingBos: true,
    showInternal: false,
    smcSwingLength: 50,
    smcInternalLength: 5,
  });

  function volMaPeriod(tf, market) {
    const t = String(tf || '').toLowerCase();
    if (market === 'TW') return t === '1h' ? 5 : 20;
    if (market === 'US') return t === '1h' ? 7 : 20;
    if (t === '30m') return 48;
    if (t === '4h') return 6;
    return 20;
  }

  function formatPrice(v) {
    if (!Number.isFinite(v)) return '-';
    const abs = Math.abs(v);
    if (abs >= 1000) return v.toFixed(2);
    if (abs >= 100) return v.toFixed(2);
    if (abs >= 10) return v.toFixed(3);
    if (abs >= 1) return v.toFixed(4);
    if (abs >= 0.01) return v.toFixed(5);
    return v.toPrecision(5);
  }

  function formatCompactTime(ms, tf) {
    if (!Number.isFinite(ms)) return '';
    const opts = {
      timeZone: 'Asia/Taipei',
      month: '2-digit',
      day: '2-digit',
      hourCycle: 'h23',
    };
    if (tf !== '1d') {
      opts.hour = '2-digit';
      opts.minute = '2-digit';
    }
    return new Intl.DateTimeFormat('zh-TW', opts).format(ms);
  }

  function formatCrosshairTime(ms) {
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

  /**
   * Compute strictly anti-lookahead series bundle up to asOfMs.
   * ZERO future bars enter MA, VolMA, SuddenVolume, SMC, or Y-axis calculation!
   */
  function prepareClosedSeries(allCandles, asOfMs, tf, market, settings) {
    const cfg = { ...DEFAULT_CHART_SETTINGS, ...(settings || {}) };
    const closed = PR.sliceCandlesStrictAsOf(allCandles || [], asOfMs);
    const closes = closed.map((c) => Number(c.close));
    const volumes = closed.map((c) => Number(c.volume || 0));
    const ma30 = PR.computeMA(closes, 30, cfg.maType);
    const ma45 = PR.computeMA(closes, 45, cfg.maType);
    const ma60 = PR.computeMA(closes, 60, cfg.maType);
    const volMA = PR.computeMA(volumes, volMaPeriod(tf, market), 'SMA');
    const spikeFlags = PR.computeSuddenVolumeFlags(closed, Number(cfg.mult1) || 2.5, Number(cfg.mult2) || 5.0);
    return { closed, ma30, ma45, ma60, volMA, spikeFlags, cfg };
  }

  /**
   * Render interactive K-line chart on a Canvas 2D context.
   * Returns layout geometry so pointer/touch handlers can map coordinates -> candle/price accurately.
   */
  function renderChart(canvas, params) {
    const {
      candles,
      asOfMs,
      tf,
      market,
      settings,
      visibleBars = 90,
      panOffset = 0, // bars scrolled left from the right edge (always >= 0)
      anchorMs = null,
      crosshair = null, // { timeMs, price, sourceTf }
      volumeMarkers = [],
      compact = false,
      labelOverride = null,
      explicitWidth = null,
      explicitHeight = null,
    } = params;

    const bounds = !explicitWidth && canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
    const w = Math.max(160, Math.round(explicitWidth || (bounds && bounds.width) || 320));
    const h = Math.max(110, Math.round(explicitHeight || (bounds && bounds.height) || 220));
    const isSmall = typeof window !== 'undefined' ? window.innerWidth < 768 : false;
    const dpr = explicitWidth ? 1.5 : Math.min((typeof devicePixelRatio !== 'undefined' ? devicePixelRatio : 1), isSmall ? 1.5 : 2);

    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Fill cream background
    ctx.fillStyle = PALETTE.bg;
    ctx.fillRect(0, 0, w, h);

    const series = prepareClosedSeries(candles, asOfMs, tf, market, settings);
    const { closed, ma30, ma45, ma60, volMA, spikeFlags, cfg } = series;

    if (!closed.length) {
      ctx.fillStyle = PALETTE.text;
      ctx.font = '12px system-ui, sans-serif';
      ctx.fillText('無可確認之已收盤 K 線資料', 12, 28);
      return null;
    }

    const total = closed.length;
    const visCount = Math.max(16, Math.min(total, Math.round(visibleBars)));
    const maxPan = Math.max(0, total - visCount);
    const clampedPan = Math.max(0, Math.min(maxPan, Math.round(panOffset)));
    const endIdx = total - clampedPan; // exclusive
    const startIdx = Math.max(0, endIdx - visCount);
    const bars = closed.slice(startIdx, endIdx);

    // Compute visible price min/max strictly from closed visible bars + visible MAs
    let minP = Infinity;
    let maxP = -Infinity;
    for (let i = 0; i < bars.length; i++) {
      const gIdx = startIdx + i;
      if (bars[i].low < minP) minP = bars[i].low;
      if (bars[i].high > maxP) maxP = bars[i].high;
      if (cfg.showMa30 && ma30[gIdx] != null) { minP = Math.min(minP, ma30[gIdx]); maxP = Math.max(maxP, ma30[gIdx]); }
      if (cfg.showMa45 && ma45[gIdx] != null) { minP = Math.min(minP, ma45[gIdx]); maxP = Math.max(maxP, ma45[gIdx]); }
      if (cfg.showMa60 && ma60[gIdx] != null) { minP = Math.min(minP, ma60[gIdx]); maxP = Math.max(maxP, ma60[gIdx]); }
    }
    const rawSpan = Math.max(maxP - minP, Math.abs(maxP) * 0.0001, 1e-8);
    const low = minP - rawSpan * 0.08;
    const high = maxP + rawSpan * 0.08;
    const span = high - low;

    // Geometry
    const padLeft = compact ? 8 : 8;
    const padRight = compact ? 8 : 64;
    const padTop = compact ? 20 : 34;
    const padBottom = compact ? 7 : 22;
    const plotW = Math.max(20, w - padLeft - padRight);
    const totalPlotH = Math.max(40, h - padTop - padBottom);
    const showVol = cfg.showVolume && totalPlotH >= 70;
    const volH = showVol ? Math.floor(totalPlotH * (compact ? 0.2 : 0.22)) : 0;
    const priceH = totalPlotH - volH;
    const priceBottom = padTop + priceH;
    const volBottom = padTop + totalPlotH;

    const stepX = plotW / bars.length;
    const xOfIdx = (i) => padLeft + (i + 0.5) * stepX;
    const yOfPrice = (p) => priceBottom - ((p - low) / span) * priceH;
    const priceOfY = (y) => low + ((priceBottom - y) / priceH) * span;
    const cw = Math.max(1.4, Math.min(compact ? 6.5 : 11, stepX * 0.68));

    // Horizontal gridlines & price axis
    const gridRows = compact ? 3 : 5;
    ctx.font = '10px "JetBrains Mono", ui-monospace, monospace';
    for (let j = 0; j < gridRows; j++) {
      const frac = j / (gridRows - 1);
      const val = low + span * frac;
      const y = Math.round(yOfPrice(val)) + 0.5;
      ctx.strokeStyle = PALETTE.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(padLeft + plotW, y);
      ctx.stroke();
      if (!compact) {
        ctx.fillStyle = PALETTE.text;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(formatPrice(val), padLeft + plotW + 5, y);
      }
    }

    // Time ticks on X axis (detail mode, clamped neatly at left & right edges)
    if (!compact && bars.length >= 6) {
      const tickCount = Math.min(5, Math.max(3, Math.floor(plotW / 115)));
      ctx.fillStyle = PALETTE.text;
      ctx.font = '10px "JetBrains Mono", ui-monospace, monospace';
      ctx.textBaseline = 'top';
      for (let t = 0; t < tickCount; t++) {
        const idx = Math.round((t / (tickCount - 1)) * (bars.length - 1));
        const x = xOfIdx(idx);
        ctx.strokeStyle = PALETTE.grid;
        ctx.beginPath();
        ctx.moveTo(x, padTop);
        ctx.lineTo(x, volBottom);
        ctx.stroke();
        ctx.textAlign = t === 0 ? 'left' : t === tickCount - 1 ? 'right' : 'center';
        const tx = t === 0 ? Math.max(padLeft, x) : t === tickCount - 1 ? Math.min(padLeft + plotW, x) : x;
        ctx.fillText(formatCompactTime(bars[idx].time, tf), tx, volBottom + 5);
      }
    }

    // Anchor vertical marker (when anchorMs lies inside visible range)
    if (Number.isFinite(anchorMs)) {
      let anchorVisIdx = -1;
      for (let i = 0; i < bars.length; i++) {
        if (bars[i].closeTime <= anchorMs) anchorVisIdx = i;
      }
      if (anchorVisIdx >= 0 && anchorVisIdx < bars.length) {
        const ax = Math.round(xOfIdx(anchorVisIdx)) + 0.5;
        ctx.save();
        ctx.strokeStyle = PALETTE.anchorLine;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(ax, padTop);
        ctx.lineTo(ax, volBottom);
        ctx.stroke();
        if (!compact) {
          ctx.setLineDash([]);
          const tagW = 28;
          const tagX = Math.max(padLeft + 2, Math.min(padLeft + plotW - tagW - 2, ax - tagW / 2));
          ctx.fillStyle = 'rgba(250, 240, 225, 0.92)';
          ctx.fillRect(tagX, padTop + 2, tagW, 13);
          ctx.strokeStyle = PALETTE.anchorLine;
          ctx.lineWidth = 0.8;
          ctx.strokeRect(tagX, padTop + 2, tagW, 13);
          ctx.fillStyle = '#0e7490';
          ctx.font = '600 9px system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('錨點', tagX + tagW / 2, padTop + 8.5);
        }
        ctx.restore();
      }
    }

    // Volume bars & Volume MA
    if (showVol) {
      let maxV = 1;
      for (let i = 0; i < bars.length; i++) {
        const v = Number(bars[i].volume || 0);
        if (v > maxV) maxV = v;
        if (cfg.showVolMA && volMA[startIdx + i] != null && volMA[startIdx + i] > maxV) {
          maxV = volMA[startIdx + i];
        }
      }
      const vy = (v) => volBottom - (v / maxV) * Math.max(4, volH - 4);
      for (let i = 0; i < bars.length; i++) {
        const b = bars[i];
        const x = xOfIdx(i);
        const topY = vy(b.volume || 0);
        ctx.fillStyle = b.close >= b.open ? PALETTE.volUp : PALETTE.volDown;
        ctx.fillRect(x - cw / 2, topY, cw, Math.max(1, volBottom - topY));
      }
      if (cfg.showVolMA) {
        ctx.strokeStyle = PALETTE.volMA;
        ctx.lineWidth = compact ? 0.9 : 1.1;
        ctx.beginPath();
        let begun = false;
        for (let i = 0; i < bars.length; i++) {
          const v = volMA[startIdx + i];
          if (v == null) continue;
          const px = xOfIdx(i);
          const py = vy(v);
          if (!begun) { ctx.moveTo(px, py); begun = true; } else { ctx.lineTo(px, py); }
        }
        ctx.stroke();
      }
    }

    // Candlesticks — Exact Scanner Cream Style (hollow up, solid down, sudden vol 1/2 encoded on candle)
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      const gIdx = startIdx + i;
      const rising = b.close >= b.open;
      const level = cfg.showSuddenVol ? (spikeFlags[gIdx]?.level || 0) : 0;
      const ink = level === 2 ? PALETTE.spike2 : level === 1 ? PALETTE.spike1 : PALETTE.ink;

      const x = xOfIdx(i);
      const yH = yOfPrice(b.high);
      const yL = yOfPrice(b.low);
      const yO = yOfPrice(b.open);
      const yC = yOfPrice(b.close);

      // Wick
      ctx.strokeStyle = ink;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, yH);
      ctx.lineTo(x, yL);
      ctx.stroke();

      // Body
      const bodyTop = Math.min(yO, yC);
      const bodyH = Math.max(1, Math.abs(yC - yO));
      ctx.fillStyle = rising ? PALETTE.bg : ink;
      ctx.fillRect(x - cw / 2, bodyTop, cw, bodyH);
      if (rising) {
        ctx.strokeStyle = ink;
        ctx.lineWidth = 1;
        ctx.strokeRect(x - cw / 2, bodyTop, cw, bodyH);
      }
    }

    // Moving Averages (MA30 purple, MA45 blue, MA60 green)
    const drawMA = (arr, color) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = compact ? 1.1 : 1.35;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < bars.length; i++) {
        const v = arr[startIdx + i];
        if (v == null) continue;
        const px = xOfIdx(i);
        const py = yOfPrice(v);
        if (!started) { ctx.moveTo(px, py); started = true; } else { ctx.lineTo(px, py); }
      }
      ctx.stroke();
    };
    if (cfg.showMa30) drawMA(ma30, PALETTE.ma30);
    if (cfg.showMa45) drawMA(ma45, PALETTE.ma45);
    if (cfg.showMa60) drawMA(ma60, PALETTE.ma60);

    // CHoCH / BOS Market Structure Overlay (strictly closed <= asOfMs)
    if (cfg.showStructure && SMC && (cfg.showSwingChoch || cfg.showSwingBos || cfg.showInternal)) {
      const smcData = SMC.computeMarketStructure(closed, {
        tf,
        marketCode: market,
        asOfTime: asOfMs,
        onlyClosedBars: true,
        swingLength: cfg.smcSwingLength || 50,
        internalLength: cfg.smcInternalLength || 5,
        includeInternal: !!cfg.showInternal,
      });
      SMC.drawMarketStructureOverlay(ctx, smcData, {
        startIdx,
        visibleCount: bars.length,
        padLeft,
        padTop,
        plotW,
        priceH,
        minP: low,
        maxP: high,
        xOfIdx,
        yOfPrice,
        bgColor: PALETTE.bg,
      }, {
        isCream: true,
        showSwingChoch: !!cfg.showSwingChoch,
        showSwingBos: !!cfg.showSwingBos,
        showInternal: !!cfg.showInternal,
      });
    }

    // Research anchors are supplied only for visible, already-closed bars.
    if (!compact && volumeMarkers.length) {
      const colors={T0:'#b45309',T1:'#0369a1',T2:'#7c3aed'};
      const drawn=new Map();
      for(const m of volumeMarkers){
        const idx=bars.findIndex(b=>b.time===m.time);
        if(idx<0)continue;
        const x=xOfIdx(idx),row=drawn.get(idx)||0;drawn.set(idx,row+1);
        ctx.save();ctx.strokeStyle=colors[m.label];ctx.setLineDash([3,3]);ctx.beginPath();ctx.moveTo(x,padTop);ctx.lineTo(x,priceBottom);ctx.stroke();
        ctx.setLineDash([]);ctx.fillStyle=colors[m.label];ctx.font='bold 10px system-ui';ctx.fillText(m.label,Math.max(padLeft,x-9),padTop+12+row*12);ctx.restore();
      }
    }

    // Last closed price dashed guide (detail mode)
    const lastBar = bars[bars.length - 1];
    if (!compact && lastBar) {
      const yLast = Math.round(yOfPrice(lastBar.close)) + 0.5;
      ctx.save();
      ctx.setLineDash([2, 2]);
      ctx.strokeStyle = PALETTE.lastPrice;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padLeft, yLast);
      ctx.lineTo(padLeft + plotW, yLast);
      ctx.stroke();
      ctx.restore();
    }

    // Crosshair & synchronized bar readout
    let activeBar = null;
    let activeGlobalIdx = -1;
    if (!compact && crosshair && Number.isFinite(crosshair.timeMs)) {
      // Find matching bar whose [time, closeTime] covers crosshair.timeMs, or nearest closed bar <= crosshair.timeMs
      let matchVisIdx = -1;
      for (let i = 0; i < bars.length; i++) {
        if (bars[i].time <= crosshair.timeMs) matchVisIdx = i;
      }
      if (matchVisIdx >= 0) {
        activeBar = bars[matchVisIdx];
        activeGlobalIdx = startIdx + matchVisIdx;
        const cx = Math.round(xOfIdx(matchVisIdx)) + 0.5;
        ctx.save();
        ctx.strokeStyle = PALETTE.crosshair;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(cx, padTop);
        ctx.lineTo(cx, volBottom);
        ctx.stroke();

        // Horizontal price line only on the source chart being hovered
        if (crosshair.sourceTf === tf && Number.isFinite(crosshair.price) && crosshair.price >= low && crosshair.price <= high) {
          const cy = Math.round(yOfPrice(crosshair.price)) + 0.5;
          ctx.beginPath();
          ctx.moveTo(padLeft, cy);
          ctx.lineTo(padLeft + plotW, cy);
          ctx.stroke();

          // Price tag on right axis
          ctx.setLineDash([]);
          const priceLabel = formatPrice(crosshair.price);
          ctx.fillStyle = PALETTE.crossTagBg;
          ctx.fillRect(padLeft + plotW + 1, cy - 8, padRight - 2, 16);
          ctx.fillStyle = PALETTE.crossTagText;
          ctx.font = '600 10px "JetBrains Mono", monospace';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(priceLabel, padLeft + plotW + 5, cy);
        }

        // Bottom time tag
        ctx.setLineDash([]);
        const tLabel = formatCompactTime(activeBar.time, tf);
        ctx.font = '600 9.5px "JetBrains Mono", monospace';
        const tw = ctx.measureText(tLabel).width + 10;
        const tx = Math.max(padLeft, Math.min(padLeft + plotW - tw, cx - tw / 2));
        ctx.fillStyle = PALETTE.crossTagBg;
        ctx.fillRect(tx, volBottom + 2, tw, 16);
        ctx.fillStyle = PALETTE.crossTagText;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(tLabel, tx + tw / 2, volBottom + 10);
        ctx.restore();
      }
    }

    // Header legend
    ctx.save();
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const tfText = labelOverride || String(tf || '').toUpperCase();
    if (compact) {
      ctx.font = '700 10.5px "JetBrains Mono", system-ui, sans-serif';
      ctx.fillStyle = PALETTE.textStrong;
      ctx.fillText(tfText, padLeft, 5);
      // Mini MA color bars
      const dots = [[PALETTE.ma30, cfg.showMa30], [PALETTE.ma45, cfg.showMa45], [PALETTE.ma60, cfg.showMa60]];
      let dx = padLeft + ctx.measureText(tfText).width + 8;
      for (const [col, on] of dots) {
        if (!on) continue;
        ctx.fillStyle = col;
        ctx.fillRect(dx, 9, 9, 2.5);
        dx += 12;
      }
    } else {
      ctx.font = '700 11px "JetBrains Mono", system-ui, sans-serif';
      ctx.fillStyle = PALETTE.textStrong;
      ctx.fillText(`${tfText} · ${bars.length}/${total} 棒`, padLeft, 5);
      let lx = padLeft + 106;
      ctx.font = '600 10px "JetBrains Mono", monospace';
      if (cfg.showMa30) { ctx.fillStyle = PALETTE.ma30; ctx.fillText(`${cfg.maType}30`, lx, 6); lx += 42; }
      if (cfg.showMa45) { ctx.fillStyle = PALETTE.ma45; ctx.fillText(`${cfg.maType}45`, lx, 6); lx += 42; }
      if (cfg.showMa60) { ctx.fillStyle = PALETTE.ma60; ctx.fillText(`${cfg.maType}60`, lx, 6); lx += 42; }
      if (cfg.showSuddenVol && lx + 74 < w - 6) {
        ctx.fillStyle = PALETTE.spike1;
        ctx.fillText(`≥${cfg.mult1}×`, lx, 6);
        lx += 36;
        ctx.fillStyle = PALETTE.spike2;
        ctx.fillText(`≥${cfg.mult2}×`, lx, 6);
      }

      // Live OHLCV readout bar on row 2 (compact on narrow mobile canvas, never overflows right edge)
      const infoBar = activeBar || lastBar;
      const infoGIdx = activeBar ? activeGlobalIdx : (endIdx - 1);
      if (infoBar) {
        const sp = spikeFlags[infoGIdx];
        const narrow = w < 440;
        const timeStr = narrow ? formatCompactTime(infoBar.time, tf) : formatCrosshairTime(infoBar.time);
        const ratioTxt = sp && sp.ratio > 0 ? ` ${sp.ratio.toFixed(1)}×` : '';
        const readout = narrow
          ? `${timeStr} O${formatPrice(infoBar.open)} H${formatPrice(infoBar.high)} L${formatPrice(infoBar.low)} C${formatPrice(infoBar.close)}`
          : `${timeStr}  O ${formatPrice(infoBar.open)}  H ${formatPrice(infoBar.high)}  L ${formatPrice(infoBar.low)}  C ${formatPrice(infoBar.close)}${ratioTxt ? ' · 量比' + ratioTxt : ''}`;
        ctx.save();
        ctx.beginPath();
        ctx.rect(padLeft, 17, w - padLeft - 6, 15);
        ctx.clip();
        ctx.font = narrow ? '500 9.5px "JetBrains Mono", monospace' : '500 10px "JetBrains Mono", monospace';
        ctx.fillStyle = PALETTE.text;
        ctx.fillText(readout, padLeft, 19);
        ctx.restore();
      }
    }
    ctx.restore();

    return {
      w, h, padLeft, padRight, padTop, padBottom, plotW, priceH, volBottom,
      startIdx, endIdx, total, visCount, panOffset: clampedPan, maxPan,
      low, high, bars, stepX,
      xOfIdx, yOfPrice, priceOfY,
      indexOfX: (x) => {
        const rel = (x - padLeft) / stepX;
        const idx = Math.floor(rel);
        if (idx < 0 || idx >= bars.length) return -1;
        return idx;
      },
    };
  }

  /**
   * Generate cached thumbnail dataURL (low / high / dual mode) for fast card wall rendering.
   */
  function renderThumbnailToDataUrl(capture, mode, settings, width, height) {
    if (typeof document === 'undefined' || !capture) return null;
    const w = width || 420;
    const h = height || 260;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(w * 1.5);
    canvas.height = Math.round(h * 1.5);

    const highAll = (capture.frozen?.high || []).concat(capture.continuation?.high || []);
    const lowAll = (capture.frozen?.low || []).concat(capture.continuation?.low || []);
    // Event captures preview up to anchor_utc (zero future spoiler).
    // User-selected range captures preview the user's selected range_end_utc.
    const asOfMs = capture.range_request
      ? Date.parse(capture.range_end_utc || capture.anchor_utc)
      : Date.parse(capture.anchor_utc);
    const anchorMs = Date.parse(capture.anchor_utc);

    const thumbSettings = {
      ...DEFAULT_CHART_SETTINGS,
      ...(settings || {}),
      showInternal: false,
    };

    if (mode === 'daily') {
      const bars=window.RSReplayTimeframes?.build(capture,highAll,lowAll)['1d']?.bars || (capture.high_tf==='1d'?highAll:(capture.background?.bars||[]));
      if(!bars.length)return null;
      renderChart(canvas,{candles:bars,asOfMs,tf:'1d',market:capture.market,settings:thumbSettings,visibleBars:90,anchorMs,compact:true,explicitWidth:w,explicitHeight:h});
    } else if (mode === 'high') {
      renderChart(canvas, {
        candles: highAll,
        asOfMs,
        tf: capture.high_tf,
        market: capture.market,
        settings: thumbSettings,
        visibleBars: 75,
        anchorMs,
        compact: true,
        explicitWidth: w,
        explicitHeight: h,
      });
    } else if (mode === 'dual') {
      // Split vertically: top 46% HTF, bottom 54% LTF
      const topH = Math.floor(h * 0.46);
      const botH = h - topH - 2;
      const cTop = document.createElement('canvas');
      const cBot = document.createElement('canvas');
      renderChart(cTop, {
        candles: highAll,
        asOfMs,
        tf: capture.high_tf,
        market: capture.market,
        settings: thumbSettings,
        visibleBars: 68,
        anchorMs,
        compact: true,
        explicitWidth: w,
        explicitHeight: topH,
      });
      renderChart(cBot, {
        candles: lowAll,
        asOfMs,
        tf: capture.low_tf,
        market: capture.market,
        settings: thumbSettings,
        visibleBars: 75,
        anchorMs,
        compact: true,
        explicitWidth: w,
        explicitHeight: botH,
      });
      const ctx = canvas.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = PALETTE.border;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(cTop, 0, 0);
      ctx.drawImage(cBot, 0, Math.round((topH + 2) * 1.5));
    } else {
      // Default: Low TF (30M Crypto / 1H Stocks)
      renderChart(canvas, {
        candles: lowAll,
        asOfMs,
        tf: capture.low_tf,
        market: capture.market,
        settings: thumbSettings,
        visibleBars: 80,
        anchorMs,
        compact: true,
        explicitWidth: w,
        explicitHeight: h,
      });
    }

    try {
      const webp = canvas.toDataURL('image/webp', 0.86);
      if (webp && webp.startsWith('data:image/webp')) return webp;
    } catch (_) {}
    return canvas.toDataURL('image/png');
  }

  return {
    PALETTE,
    DEFAULT_CHART_SETTINGS,
    volMaPeriod,
    formatPrice,
    formatCompactTime,
    formatCrosshairTime,
    prepareClosedSeries,
    renderChart,
    renderThumbnailToDataUrl,
  };
}));

