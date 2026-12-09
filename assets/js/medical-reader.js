/* ==========================================================================
   Knowledge Planet V2 — Shared Medical Reader Engine
   Zero framework dependencies. Preserves all existing article interactive tools.
   ========================================================================== */
(() => {
  "use strict";

  const root = document.documentElement;
  const LEGACY_THEME_KEYS = [
    "knowledge-planet-theme",
    "kp_med_theme",
    "kp_theme_pref",
    "med_shingrix_theme_choice",
  ];

  /* ---------- Safe Storage & Future Firebase Sync Hook ---------- */
  const storage = {
    get(key, fallback = null) {
      try {
        const val = localStorage.getItem(key);
        return val === null ? fallback : val;
      } catch {
        return fallback;
      }
    },
    set(key, val) {
      try {
        localStorage.setItem(key, val);
      } catch {
        /* ignore quota / privacy errors */
      }
    },
    getJSON(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch {
        return fallback;
      }
    },
    setJSON(key, obj) {
      try {
        localStorage.setItem(key, JSON.stringify(obj));
      } catch {
        /* ignore */
      }
    },
  };

  let syncAdapter = null;
  function notifySync(eventType, payload) {
    if (syncAdapter && typeof syncAdapter.onChange === "function") {
      try {
        syncAdapter.onChange(eventType, payload);
      } catch {
        /* non-blocking */
      }
    }
  }

  const KPReaderStore = {
    getTheme() {
      const v2 = storage.get("kp_v2_theme");
      if (v2 === "dark" || v2 === "light") return v2;
      for (const k of LEGACY_THEME_KEYS) {
        const v = storage.get(k);
        if (v === "dark" || v === "light") return v;
      }
      // Article default: dark mode; home also defaults to dark for visual continuity
      return "dark";
    },
    setTheme(theme) {
      const clean = theme === "light" ? "light" : "dark";
      storage.set("kp_v2_theme", clean);
      for (const k of LEGACY_THEME_KEYS) storage.set(k, clean);
      applyTheme(clean);
      notifySync("theme", clean);
    },
    getFontSize() {
      const val = storage.get("kp_v2_font_size", "std");
      return ["std", "lg", "xl"].includes(val) ? val : "std";
    },
    setFontSize(size) {
      const clean = ["std", "lg", "xl"].includes(size) ? size : "std";
      storage.set("kp_v2_font_size", clean);
      applyFontSize(clean);
      notifySync("fontSize", clean);
    },
    getBookmarks() {
      const list = storage.getJSON("kp_v2_bookmarks", []);
      return Array.isArray(list) ? list : [];
    },
    isBookmarked(slug) {
      return this.getBookmarks().includes(slug);
    },
    toggleBookmark(slug) {
      if (!slug) return false;
      const list = this.getBookmarks();
      const idx = list.indexOf(slug);
      let saved;
      if (idx >= 0) {
        list.splice(idx, 1);
        saved = false;
      } else {
        list.unshift(slug);
        saved = true;
      }
      storage.setJSON("kp_v2_bookmarks", list);
      notifySync("bookmarks", list);
      return saved;
    },
    getHistory() {
      const obj = storage.getJSON("kp_v2_history", {});
      return obj && typeof obj === "object" ? obj : {};
    },
    recordProgress(slug, pct, scrollY) {
      if (!slug) return;
      const hist = this.getHistory();
      hist[slug] = {
        pct: Math.max(0, Math.min(100, Math.round(pct))),
        scrollY: Math.max(0, Math.round(scrollY)),
        updatedAt: Date.now(),
      };
      storage.setJSON("kp_v2_history", hist);
      notifySync("history", hist[slug]);
    },
    saveHomeState(state) {
      try {
        sessionStorage.setItem("kp_v2_home_state", JSON.stringify(state));
      } catch {
        /* ignore */
      }
    },
    loadHomeState() {
      try {
        const raw = sessionStorage.getItem("kp_v2_home_state");
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    },
    registerSyncAdapter(adapter) {
      syncAdapter = adapter;
    },
  };
  window.KPReaderStore = KPReaderStore;

  function applyTheme(theme) {
    root.dataset.theme = theme;
    if (theme === "dark") {
      root.classList.add("dark");
    } else {
      root.classList.remove("dark");
    }
    document.querySelectorAll("[data-kp-theme-btn]").forEach((btn) => {
      const isDark = theme === "dark";
      btn.setAttribute("aria-label", isDark ? "切換為護眼淺色模式" : "切換為深色模式");
      const label = btn.querySelector("[data-kp-theme-label]");
      if (label) label.textContent = isDark ? "淺色" : "深色";
    });
  }

  function applyFontSize(size) {
    root.dataset.fontSize = size;
    document.querySelectorAll(".kp-v2-font-opt").forEach((opt) => {
      opt.setAttribute("aria-checked", String(opt.dataset.size === size));
    });
  }

  // Apply immediately before first paint to prevent flash
  applyTheme(KPReaderStore.getTheme());
  applyFontSize(KPReaderStore.getFontSize());

  /* ---------- SVG Line Icons ---------- */
  const ICONS = {
    back: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>`,
    theme: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`,
    toc: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h16M4 12h12M4 18h8"/></svg>`,
    quick: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>`,
    bookmark: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>`,
    bookmarkFill: `<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>`,
    top: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 15l-6-6-6 6"/></svg>`,
    chevron: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>`,
  };

  /* ---------- Build Shared Top Navigation Bar ---------- */
  function createTopbar({ isArticle, homeHref, showProgress }) {
    const bar = document.createElement("header");
    bar.className = "kp-v2-topbar";
    bar.setAttribute("role", "banner");

    const backPart = isArticle
      ? `<a class="kp-v2-back-btn" href="${homeHref}" data-kp-back-home>${ICONS.back}<span>返回</span></a>`
      : "";

    const navExtras = !isArticle
      ? `<a class="kp-v2-icon-btn" href="explore.html" style="text-decoration:none;">探索星球</a><a class="kp-v2-icon-btn" href="medical-tools.html" style="text-decoration:none;">醫學工具</a>`
      : "";

    bar.innerHTML = `
      <div class="kp-v2-topbar-inner">
        <div class="kp-v2-topbar-left">
          ${backPart}
          <a class="kp-v2-brand" href="${homeHref}">知識星球</a>
        </div>
        <div class="kp-v2-topbar-right">
          ${navExtras}
          <div class="kp-v2-font-wrap">
            <button type="button" class="kp-v2-icon-btn" data-kp-font-trigger aria-expanded="false" aria-label="字體大小設定">Aa</button>
            <div class="kp-v2-font-popover" data-kp-font-popover hidden role="radiogroup" aria-label="選擇字體大小">
              <p class="kp-v2-font-popover-title">閱讀字體大小</p>
              <div class="kp-v2-font-options">
                <button type="button" class="kp-v2-font-opt" role="radio" data-size="std" aria-checked="true">標準</button>
                <button type="button" class="kp-v2-font-opt" role="radio" data-size="lg" aria-checked="false">大字</button>
                <button type="button" class="kp-v2-font-opt" role="radio" data-size="xl" aria-checked="false">特大</button>
              </div>
            </div>
          </div>
          <button type="button" class="kp-v2-icon-btn" data-kp-theme-btn aria-label="切換深淺色模式">
            ${ICONS.theme}<span data-kp-theme-label>${KPReaderStore.getTheme() === "dark" ? "淺色" : "深色"}</span>
          </button>
        </div>
      </div>
      ${showProgress ? `<div class="kp-v2-progress-track" aria-hidden="true"><div class="kp-v2-progress-fill" data-kp-progress></div></div>` : ""}
    `;

    // Wire font popover
    const fontBtn = bar.querySelector("[data-kp-font-trigger]");
    const popover = bar.querySelector("[data-kp-font-popover]");
    fontBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = popover.hidden;
      popover.hidden = !willOpen;
      fontBtn.setAttribute("aria-expanded", String(willOpen));
    });
    popover.querySelectorAll(".kp-v2-font-opt").forEach((opt) => {
      opt.addEventListener("click", () => {
        KPReaderStore.setFontSize(opt.dataset.size);
        popover.hidden = true;
        fontBtn.setAttribute("aria-expanded", "false");
      });
    });
    document.addEventListener("click", (e) => {
      if (!popover.hidden && !bar.querySelector(".kp-v2-font-wrap").contains(e.target)) {
        popover.hidden = true;
        fontBtn.setAttribute("aria-expanded", "false");
      }
    });

    // Wire theme toggle
    const themeBtn = bar.querySelector("[data-kp-theme-btn]");
    themeBtn.addEventListener("click", () => {
      const next = root.dataset.theme === "dark" ? "light" : "dark";
      KPReaderStore.setTheme(next);
    });

    // Wire back to home with state restoration
    const backLink = bar.querySelector("[data-kp-back-home]");
    if (backLink) {
      backLink.addEventListener("click", (e) => {
        const saved = KPReaderStore.loadHomeState();
        if (saved && saved.url) {
          e.preventDefault();
          location.href = saved.url;
        }
      });
    }

    applyFontSize(KPReaderStore.getFontSize());
    applyTheme(KPReaderStore.getTheme());
    return bar;
  }

  /* ---------- Full-Screen Lightbox (Pinch-Zoom + Swipe + Caption) ---------- */
  function setupLightbox(surface) {
    const items = [];
    const seen = new Set();

    // Collect images and clinical SVGs
    surface.querySelectorAll("img, svg[viewBox]").forEach((el) => {
      if (el.closest(".kp-v2-related-section, .kp-v2-article-meta, .kp-v2-topbar")) return;
      if (el.tagName.toLowerCase() === "svg") {
        if (el.closest("button, a") || el.closest("svg")) return;
        const rect = el.getBoundingClientRect();
        const vb = el.viewBox?.baseVal;
        const w = (vb && vb.width) || rect.width;
        if (w < 120) return; // skip small UI icons
      } else {
        if (el.closest("a") && !el.classList.contains("zoomable")) return;
        // Performance: lazy-load non-first images
        if (items.length > 0 && !el.getAttribute("loading")) {
          el.setAttribute("loading", "lazy");
        }
        el.setAttribute("decoding", "async");
      }
      if (seen.has(el)) return;
      seen.add(el);

      const fig = el.closest("figure, .fig-box, .figure-box, .svg-wrap, .svg-box, .orig-fig-frame, .orig-img-wrap");
      const capEl = fig?.querySelector("figcaption, .fig-caption, .fig-cap, .figure-caption, .cap");
      const caption =
        capEl?.textContent?.trim() ||
        el.getAttribute("alt") ||
        el.getAttribute("aria-label") ||
        el.querySelector("title")?.textContent?.trim() ||
        "";

      const index = items.length;
      items.push({ el, caption, isSvg: el.tagName.toLowerCase() === "svg" });
      el.classList.add("kp-v2-zoomable");
      el.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        openAt(index);
      }, true); // capture phase to supersede legacy lightbox cleanly
    });

    if (!items.length) return;

    const lb = document.createElement("div");
    lb.className = "kp-v2-lightbox";
    lb.hidden = true;
    lb.setAttribute("role", "dialog");
    lb.setAttribute("aria-modal", "true");
    lb.setAttribute("aria-label", "全螢幕圖片檢視");
    lb.innerHTML = `
      <div class="kp-v2-lb-bar">
        <div class="kp-v2-lb-controls">
          <span class="kp-v2-lb-counter" data-lb-counter></span>
          <button type="button" class="kp-v2-lb-btn" data-lb-prev aria-label="上一張">←</button>
          <button type="button" class="kp-v2-lb-btn" data-lb-next aria-label="下一張">→</button>
        </div>
        <div class="kp-v2-lb-controls">
          <button type="button" class="kp-v2-lb-btn" data-lb-out aria-label="縮小">−</button>
          <button type="button" class="kp-v2-lb-btn" data-lb-reset aria-label="重設縮放">100%</button>
          <button type="button" class="kp-v2-lb-btn" data-lb-in aria-label="放大">＋</button>
          <button type="button" class="kp-v2-lb-btn" data-lb-close aria-label="關閉">關閉</button>
        </div>
      </div>
      <div class="kp-v2-lb-stage" data-lb-stage>
        <div class="kp-v2-lb-media-wrap" data-lb-wrap></div>
      </div>
      <div class="kp-v2-lb-caption" data-lb-caption></div>
    `;
    document.body.append(lb);

    const wrap = lb.querySelector("[data-lb-wrap]");
    const stage = lb.querySelector("[data-lb-stage]");
    const capBox = lb.querySelector("[data-lb-caption]");
    const counter = lb.querySelector("[data-lb-counter]");
    const prevBtn = lb.querySelector("[data-lb-prev]");
    const nextBtn = lb.querySelector("[data-lb-next]");
    const resetBtn = lb.querySelector("[data-lb-reset]");

    let current = 0;
    let scale = 1;
    let pinchStartDist = 0;
    let pinchStartScale = 1;
    let swipeStartX = 0;
    let swipeStartY = 0;

    function setScale(nextScale) {
      scale = Math.max(1, Math.min(4, nextScale));
      wrap.style.transform = `scale(${scale})`;
      resetBtn.textContent = `${Math.round(scale * 100)}%`;
    }

    function renderCurrent() {
      const item = items[current];
      wrap.innerHTML = "";
      const clone = item.el.cloneNode(true);
      clone.classList.remove("kp-v2-zoomable");
      clone.removeAttribute("style");
      if (!item.isSvg) clone.loading = "eager";
      wrap.append(clone);
      capBox.textContent = item.caption || "點擊放大檢視（支援雙指縮放與左右滑動切換）";
      counter.textContent = `${current + 1} / ${items.length}`;
      prevBtn.disabled = items.length <= 1;
      nextBtn.disabled = items.length <= 1;
      setScale(1);
    }

    function openAt(idx) {
      current = (idx + items.length) % items.length;
      renderCurrent();
      lb.hidden = false;
      document.body.style.overflow = "hidden";
    }

    function close() {
      lb.hidden = true;
      document.body.style.overflow = "";
    }

    prevBtn.addEventListener("click", () => openAt(current - 1));
    nextBtn.addEventListener("click", () => openAt(current + 1));
    lb.querySelector("[data-lb-in]").addEventListener("click", () => setScale(scale + 0.5));
    lb.querySelector("[data-lb-out]").addEventListener("click", () => setScale(scale - 0.5));
    resetBtn.addEventListener("click", () => setScale(1));
    lb.querySelector("[data-lb-close]").addEventListener("click", close);
    stage.addEventListener("click", (e) => {
      if (e.target === stage) close();
    });

    // Keyboard navigation
    document.addEventListener("keydown", (e) => {
      if (lb.hidden) return;
      if (e.key === "Escape") close();
      else if (e.key === "ArrowLeft") openAt(current - 1);
      else if (e.key === "ArrowRight") openAt(current + 1);
      else if (e.key === "+" || e.key === "=") setScale(scale + 0.5);
      else if (e.key === "-") setScale(scale - 0.5);
    });

    // Touch pinch-to-zoom & horizontal swipe
    stage.addEventListener("touchstart", (e) => {
      if (e.touches.length === 2) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        pinchStartDist = Math.hypot(dx, dy);
        pinchStartScale = scale;
      } else if (e.touches.length === 1) {
        swipeStartX = e.touches[0].clientX;
        swipeStartY = e.touches[0].clientY;
      }
    }, { passive: true });

    stage.addEventListener("touchmove", (e) => {
      if (e.touches.length === 2 && pinchStartDist > 0) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.hypot(dx, dy);
        setScale(pinchStartScale * (dist / pinchStartDist));
      }
    }, { passive: true });

    stage.addEventListener("touchend", (e) => {
      if (e.touches.length === 0 && pinchStartDist === 0 && scale <= 1.05 && e.changedTouches.length === 1) {
        const dx = e.changedTouches[0].clientX - swipeStartX;
        const dy = e.changedTouches[0].clientY - swipeStartY;
        if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.5 && items.length > 1) {
          openAt(dx < 0 ? current + 1 : current - 1);
        }
      }
      if (e.touches.length < 2) pinchStartDist = 0;
    }, { passive: true });
  }

  /* ---------- Table Horizontal Scroll Wrapper ---------- */
  function enhanceTables(surface) {
    const frames = [];
    surface.querySelectorAll("table").forEach((table) => {
      let wrap = table.parentElement;
      if (!wrap || !wrap.matches(".table-wrap, .kp-note-table, .kp-v2-table-wrap")) {
        wrap = document.createElement("div");
        wrap.className = "kp-v2-table-wrap";
        table.before(wrap);
        wrap.append(table);
      } else {
        wrap.classList.add("kp-v2-table-wrap");
      }
      if (!wrap.hasAttribute("tabindex")) wrap.tabIndex = 0;
      const hint = document.createElement("p");
      hint.className = "kp-v2-table-hint";
      hint.textContent = "← 左右滑動檢視完整表格 →";
      hint.hidden = true;
      wrap.before(hint);
      frames.push({ wrap, hint });
    });

    if (typeof ResizeObserver === "function" && frames.length) {
      const ro = new ResizeObserver(() => {
        frames.forEach(({ wrap, hint }) => {
          hint.hidden = wrap.scrollWidth <= wrap.clientWidth + 2;
        });
      });
      frames.forEach(({ wrap }) => ro.observe(wrap));
    }
  }

  /* ---------- Build Hierarchical H2/H3 TOC ---------- */
  function collectHeadings(surface) {
    const nodes = [...surface.querySelectorAll("h2, h3")].filter((h) => {
      if (h.closest("nav, figure, .kp-v2-related-section, .kp-related, #related-articles, .tldr-item, .kpi-card")) return false;
      return h.textContent.trim().length > 0;
    });

    const usedIds = new Set([...document.querySelectorAll("[id]")].map((el) => el.id));
    const tree = [];
    let currentH2 = null;

    nodes.forEach((h, idx) => {
      let id = h.id;
      if (!id && h.tagName === "H2") {
        const sec = h.closest("section[id]");
        if (sec && !tree.some((item) => item.id === sec.id)) {
          id = sec.id;
        }
      }
      if (!id) {
        id = `kp-sec-${idx + 1}`;
        while (usedIds.has(id)) id += "-x";
        h.id = id;
      }
      usedIds.add(id);

      // Clean text (remove standalone section number pill duplication if clean)
      const label = h.textContent.replace(/\s+/g, " ").trim();
      const entry = { id, label, el: h, level: h.tagName, children: [] };
      if (h.tagName === "H2") {
        currentH2 = entry;
        tree.push(entry);
      } else if (currentH2) {
        currentH2.children.push(entry);
      } else {
        tree.push(entry);
      }
    });

    return { tree, flat: nodes.map((el) => {
      const found = tree.flatMap((n) => [n, ...n.children]).find((item) => item.el === el);
      return found;
    }).filter(Boolean) };
  }

  function renderTocList(tree, onSelect) {
    const ul = document.createElement("ul");
    ul.className = "kp-v2-toc-list";

    tree.forEach((item) => {
      const li = document.createElement("li");
      li.className = "kp-v2-toc-item";
      const row = document.createElement("div");
      row.className = "kp-v2-toc-row";

      if (item.children.length) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "kp-v2-toc-toggle";
        btn.setAttribute("aria-label", "展開或收合次章節");
        btn.setAttribute("aria-expanded", "true");
        btn.innerHTML = ICONS.chevron;
        btn.addEventListener("click", () => {
          const collapsed = li.classList.toggle("is-collapsed");
          btn.setAttribute("aria-expanded", String(!collapsed));
        });
        row.append(btn);
      } else {
        const sp = document.createElement("span");
        sp.className = "kp-v2-toc-spacer";
        row.append(sp);
      }

      const a = document.createElement("a");
      a.className = "kp-v2-toc-link";
      a.href = "#" + encodeURIComponent(item.id);
      a.dataset.tocId = item.id;
      a.textContent = item.label;
      a.addEventListener("click", () => onSelect && onSelect(item.id));
      row.append(a);
      li.append(row);

      if (item.children.length) {
        const sub = document.createElement("ul");
        sub.className = "kp-v2-toc-sublist";
        item.children.forEach((child) => {
          const cli = document.createElement("li");
          const ca = document.createElement("a");
          ca.className = "kp-v2-toc-link kp-v2-toc-sublink";
          ca.href = "#" + encodeURIComponent(child.id);
          ca.dataset.tocId = child.id;
          ca.textContent = child.label;
          ca.addEventListener("click", () => onSelect && onSelect(child.id));
          cli.append(ca);
          sub.append(cli);
        });
        li.append(sub);
      }

      ul.append(li);
    });

    return ul;
  }

  /* ---------- Initialize Article Reader Mode ---------- */
  function initArticleReader() {
    const slug = location.pathname.split("/").pop().replace(/\.html$/i, "");
    const catalog = window.KP_READER_DATA?.articles || [];
    const specMap = new Map((window.KP_READER_DATA?.specialties || []).map((s) => [s.id, s.name]));
    const meta = catalog.find((a) => a.slug === slug) || null;

    // 1. Insert unified topbar
    const topbar = createTopbar({ isArticle: true, homeHref: "../index.html", showProgress: true });
    document.body.prepend(topbar);

    // 2. Find primary content container (preserve exact DOM nodes for inline scripts)
    const mainEl = document.querySelector("main") || document.body;
    const layoutEl = mainEl.closest(".layout");
    const targetToWrap = layoutEl || mainEl;

    // Also capture standalone hero if it sits outside main (e.g. cgvhd notes)
    const outsideHero = !mainEl.querySelector("h1") ? document.querySelector("body > .hero, body > header.kp-note-hero") : null;

    // 3. Build 3-column shell
    const shell = document.createElement("div");
    shell.className = "kp-v2-shell";

    const leftRail = document.createElement("aside");
    leftRail.className = "kp-v2-left-rail";
    leftRail.setAttribute("aria-label", "文章目錄");

    const surface = document.createElement("div");
    surface.className = "kp-v2-article-surface";

    const rightRail = document.createElement("aside");
    rightRail.className = "kp-v2-right-rail";
    rightRail.setAttribute("aria-label", "臨床快查與相關文章");

    targetToWrap.before(shell);
    if (outsideHero) surface.append(outsideHero);
    surface.append(targetToWrap);
    shell.append(leftRail, surface, rightRail);

    // 4. Inject clean article metadata header (specialties, updated date, reading time)
    if (meta) {
      const metaBar = document.createElement("div");
      metaBar.className = "kp-v2-article-meta";
      const pills = meta.specialties
        .map((id) => `<a class="kp-v2-spec-pill" href="../index.html?category=${encodeURIComponent(id)}">${specMap.get(id) || id}</a>`)
        .join("");
      metaBar.innerHTML = `
        ${pills}
        <span class="kp-v2-meta-sep">·</span>
        <span>更新：${meta.updated}</span>
        <span class="kp-v2-meta-sep">·</span>
        <span>約 ${meta.readMins} 分鐘閱讀</span>
      `;
      surface.prepend(metaBar);
    }

    // 5. Resume reading prompt if previous progress exists
    const prevRecord = KPReaderStore.getHistory()[slug];
    if (prevRecord && prevRecord.pct >= 10 && prevRecord.pct < 95 && prevRecord.scrollY > 240 && !location.hash) {
      const toast = document.createElement("div");
      toast.className = "kp-v2-resume-toast";
      toast.innerHTML = `
        <span>上次閱讀進度 <strong>${prevRecord.pct}%</strong>，是否從上次位置繼續？</span>
        <div class="kp-v2-resume-actions">
          <button type="button" class="kp-v2-resume-btn" data-resume-go>繼續閱讀</button>
          <button type="button" class="kp-v2-resume-dismiss" data-resume-close aria-label="關閉提示">略過</button>
        </div>
      `;
      toast.querySelector("[data-resume-go]").addEventListener("click", () => {
        window.scrollTo({ top: prevRecord.scrollY, behavior: "smooth" });
        toast.hidden = true;
      });
      toast.querySelector("[data-resume-close]").addEventListener("click", () => {
        toast.hidden = true;
      });
      surface.prepend(toast);
    }

    // 6. Build TOC (Left Rail + Mobile Bottom Sheet)
    const { tree, flat } = collectHeadings(surface);
    const leftTitle = document.createElement("p");
    leftTitle.className = "kp-v2-rail-heading";
    leftTitle.textContent = "文章目錄";
    leftRail.append(leftTitle, renderTocList(tree));

    // 7. Build Related Articles (Bottom of Article & Right Rail)
    const relatedArticles = (meta?.related || [])
      .map((rslug) => catalog.find((a) => a.slug === rslug))
      .filter(Boolean)
      .slice(0, 4);

    if (relatedArticles.length) {
      // Hide duplicate legacy related block if present to show unified V2 related section
      surface.querySelectorAll(".kp-related, #related-articles").forEach((el) => {
        el.style.display = "none";
      });
      const relSec = document.createElement("section");
      relSec.className = "kp-v2-related-section";
      relSec.setAttribute("aria-label", "相關文章");
      relSec.innerHTML = `
        <h2 class="kp-v2-related-heading">相關醫學筆記</h2>
        <div class="kp-v2-related-list">
          ${relatedArticles
            .map(
              (a) => `
            <a class="kp-v2-related-card" href="${a.slug}.html">
              <span class="kp-v2-related-tag">${a.tag || specMap.get(a.specialties[0]) || "醫學筆記"}</span>
              <p class="kp-v2-related-title">${a.title}</p>
              <p class="kp-v2-related-summary">${a.summary}</p>
            </a>`
            )
            .join("")}
        </div>
      `;
      surface.append(relSec);
    }

    // 8. Build Right Rail: Bookmark + Key Sections + Related Tools + Related Notes
    const keySections = tree
      .filter((h) => /摘要|結論|警訊|禁忌|紅旗|決策|治療|用藥|處置|計算|工具|比較|實證|時程|TL;DR/i.test(h.label))
      .slice(0, 5);
    const shortcuts = keySections.length >= 2 ? keySections : tree.slice(0, 5);

    function renderQuickContent(onNavClick) {
      const frag = document.createDocumentFragment();

      const bmBlock = document.createElement("div");
      bmBlock.className = "kp-v2-rail-block";
      const bmBtn = document.createElement("button");
      bmBtn.type = "button";
      bmBtn.className = "kp-v2-rail-btn";
      bmBtn.dataset.kpBookmarkBtn = "1";
      bmBlock.append(bmBtn);
      frag.append(bmBlock);

      if (shortcuts.length) {
        const scBlock = document.createElement("div");
        scBlock.className = "kp-v2-rail-block";
        scBlock.innerHTML = `<p class="kp-v2-rail-heading">重要章節捷徑</p>`;
        const ul = document.createElement("ul");
        ul.className = "kp-v2-quick-list";
        shortcuts.forEach((h) => {
          const li = document.createElement("li");
          const a = document.createElement("a");
          a.href = "#" + encodeURIComponent(h.id);
          a.textContent = h.label;
          if (onNavClick) a.addEventListener("click", onNavClick);
          li.append(a);
          ul.append(li);
        });
        scBlock.append(ul);
        frag.append(scBlock);
      }

      if (meta?.tools?.length) {
        const tBlock = document.createElement("div");
        tBlock.className = "kp-v2-rail-block";
        tBlock.innerHTML = `<p class="kp-v2-rail-heading">相關醫學工具</p>`;
        const ul = document.createElement("ul");
        ul.className = "kp-v2-quick-list";
        meta.tools.forEach((t) => {
          const li = document.createElement("li");
          const a = document.createElement("a");
          a.href = "../" + t.href;
          a.textContent = t.title;
          li.append(a);
          ul.append(li);
        });
        tBlock.append(ul);
        frag.append(tBlock);
      }

      if (relatedArticles.length) {
        const rBlock = document.createElement("div");
        rBlock.className = "kp-v2-rail-block";
        rBlock.innerHTML = `<p class="kp-v2-rail-heading">相關文章</p>`;
        const ul = document.createElement("ul");
        ul.className = "kp-v2-quick-list";
        relatedArticles.slice(0, 4).forEach((a) => {
          const li = document.createElement("li");
          const link = document.createElement("a");
          link.href = `${a.slug}.html`;
          link.textContent = a.title;
          li.append(link);
          ul.append(li);
        });
        rBlock.append(ul);
        frag.append(rBlock);
      }

      return frag;
    }

    rightRail.append(renderQuickContent());

    // 9. Mobile Bottom Action Bar & Bottom Sheet Drawer
    const sheetBackdrop = document.createElement("div");
    sheetBackdrop.className = "kp-v2-sheet-backdrop";
    sheetBackdrop.hidden = true;
    sheetBackdrop.innerHTML = `
      <div class="kp-v2-sheet" role="dialog" aria-modal="true" aria-labelledby="kpSheetTitle">
        <div class="kp-v2-sheet-header">
          <h3 class="kp-v2-sheet-title" id="kpSheetTitle">章節目錄</h3>
          <button type="button" class="kp-v2-sheet-close" data-sheet-close aria-label="關閉">×</button>
        </div>
        <div class="kp-v2-sheet-body" data-sheet-body></div>
      </div>
    `;
    document.body.append(sheetBackdrop);

    const sheetTitle = sheetBackdrop.querySelector("#kpSheetTitle");
    const sheetBody = sheetBackdrop.querySelector("[data-sheet-body]");

    function closeSheet() {
      sheetBackdrop.hidden = true;
      document.body.style.overflow = "";
    }

    function openSheet(mode) {
      sheetBody.innerHTML = "";
      if (mode === "toc") {
        sheetTitle.textContent = "章節目錄";
        sheetBody.append(renderTocList(tree, () => closeSheet()));
        syncActiveTocLinks(activeHeadingId);
      } else {
        sheetTitle.textContent = "臨床快查";
        sheetBody.append(renderQuickContent(() => closeSheet()));
        syncBookmarkUI();
      }
      sheetBackdrop.hidden = false;
      document.body.style.overflow = "hidden";
    }

    sheetBackdrop.querySelector("[data-sheet-close]").addEventListener("click", closeSheet);
    sheetBackdrop.addEventListener("click", (e) => {
      if (e.target === sheetBackdrop) closeSheet();
    });

    const bottomBar = document.createElement("nav");
    bottomBar.className = "kp-v2-bottombar";
    bottomBar.setAttribute("aria-label", "行動版閱讀工具列");
    bottomBar.innerHTML = `
      <button type="button" class="kp-v2-bottom-btn" data-mb-toc>${ICONS.toc}<span>目錄</span></button>
      <button type="button" class="kp-v2-bottom-btn" data-mb-quick>${ICONS.quick}<span>快查</span></button>
      <button type="button" class="kp-v2-bottom-btn" data-kp-bookmark-btn="mobile">${ICONS.bookmark}<span>收藏</span></button>
      <button type="button" class="kp-v2-bottom-btn" data-mb-top>${ICONS.top}<span>頂部</span></button>
    `;
    document.body.append(bottomBar);

    bottomBar.querySelector("[data-mb-toc]").addEventListener("click", () => openSheet("toc"));
    bottomBar.querySelector("[data-mb-quick]").addEventListener("click", () => openSheet("quick"));
    bottomBar.querySelector("[data-mb-top]").addEventListener("click", () => {
      window.scrollTo({ top: 0, behavior: "smooth" });
    });

    // Bookmark sync across desktop right rail & mobile bottom bar
    function syncBookmarkUI() {
      const saved = KPReaderStore.isBookmarked(slug);
      document.querySelectorAll("[data-kp-bookmark-btn]").forEach((btn) => {
        btn.classList.toggle("is-active", saved);
        btn.setAttribute("aria-pressed", String(saved));
        if (btn.dataset.kpBookmarkBtn === "mobile") {
          btn.innerHTML = `${saved ? ICONS.bookmarkFill : ICONS.bookmark}<span>${saved ? "已收藏" : "收藏"}</span>`;
        } else {
          btn.innerHTML = `${saved ? ICONS.bookmarkFill : ICONS.bookmark}<span>${saved ? "已收藏此筆記" : "收藏此筆記"}</span>`;
        }
      });
    }

    document.addEventListener("click", (e) => {
      const bmBtn = e.target.closest("[data-kp-bookmark-btn]");
      if (!bmBtn) return;
      KPReaderStore.toggleBookmark(slug);
      syncBookmarkUI();
    });
    syncBookmarkUI();

    // 10. ScrollSpy + Progress Bar + Reading Position Memory + Bottom Bar Auto-Hide
    let activeHeadingId = flat[0]?.id || "";
    function syncActiveTocLinks(id) {
      if (!id) return;
      activeHeadingId = id;
      document.querySelectorAll(".kp-v2-toc-link").forEach((a) => {
        a.classList.toggle("is-active", a.dataset.tocId === id);
      });
    }

    if (flat.length && typeof IntersectionObserver === "function") {
      const io = new IntersectionObserver(
        (entries) => {
          const visible = entries
            .filter((e) => e.isIntersecting)
            .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
          if (visible.length) {
            const matched = flat.find((h) => h.el === visible[0].target);
            if (matched) syncActiveTocLinks(matched.id);
          }
        },
        { rootMargin: "-70px 0px -65% 0px", threshold: 0 }
      );
      flat.forEach((h) => io.observe(h.el));
      syncActiveTocLinks(activeHeadingId);
    }

    const progressEl = topbar.querySelector("[data-kp-progress]");
    let lastScrollY = window.scrollY;
    let saveTimer = null;

    // Record initial visit immediately
    KPReaderStore.recordProgress(slug, prevRecord?.pct || 0, prevRecord?.scrollY || 0);

    function onScroll() {
      const y = window.scrollY;
      const docH = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      const pct = Math.max(0, Math.min(100, (y / docH) * 100));
      if (progressEl) progressEl.style.width = `${pct.toFixed(1)}%`;

      // Auto-hide mobile bottom bar when scrolling down, show when scrolling up
      const delta = y - lastScrollY;
      if (y > 140 && delta > 8) {
        bottomBar.classList.add("is-hidden");
      } else if (delta < -6 || y < 80) {
        bottomBar.classList.remove("is-hidden");
      }
      lastScrollY = y;

      // Debounced progress save
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        KPReaderStore.recordProgress(slug, pct, y);
      }, 350);
    }
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();

    // 11. Tables & Lightbox
    enhanceTables(surface);
    setupLightbox(surface);

    // 12. Resolve URL hash safely after layout settles
    if (location.hash) {
      try {
        const target = document.getElementById(decodeURIComponent(location.hash.slice(1)));
        if (target) setTimeout(() => target.scrollIntoView(), 60);
      } catch {
        /* ignore invalid hash */
      }
    }
  }

  /* ---------- Initialize Tools Page Harmonization ---------- */
  function initToolsPage() {
    const topbar = createTopbar({ isArticle: true, homeHref: "./index.html", showProgress: false });
    document.body.prepend(topbar);
    const legacyNav = document.querySelector(".kp-controls.kp-home-nav");
    if (legacyNav) legacyNav.style.display = "none";
  }

  /* ---------- Bootstrap ---------- */
  document.addEventListener("DOMContentLoaded", () => {
    // Ensure unified V2 theme preference (default dark) wins over legacy theme.js
    setTimeout(() => applyTheme(KPReaderStore.getTheme()), 0);
    if (root.classList.contains("kp-v2-reader")) {
      initArticleReader();
    } else if (root.classList.contains("kp-v2-tools")) {
      initToolsPage();
    } else if (root.classList.contains("kp-v2-home")) {
      const topbar = createTopbar({ isArticle: false, homeHref: "./index.html", showProgress: false });
      document.body.prepend(topbar);
    }
  });
})();
