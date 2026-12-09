/* ==========================================================================
   Knowledge Planet V2 — Personal Medical Library Home Controller
   ========================================================================== */
(() => {
  "use strict";

  const data = window.KP_READER_DATA;
  if (!data || !Array.isArray(data.articles)) return;

  const articles = data.articles;
  const specialties = data.specialties || [];
  const specNameMap = new Map(specialties.map((s) => [s.id, s.name]));
  const bySlug = new Map(articles.map((a) => [a.slug, a]));

  const queryInput = document.getElementById("query");
  const clearBtn = document.getElementById("kpSearchClear");
  const legacySelect = document.getElementById("category");
  const specBar = document.getElementById("kpSpecBar");
  const statusEl = document.getElementById("status");
  const notesList = document.getElementById("notes");
  const sectionResults = document.getElementById("section-results");
  const shelfTabs = document.querySelectorAll("[data-shelf-tab]");
  const shelfItemsEl = document.getElementById("kpShelfItems");
  const viewBtns = document.querySelectorAll("[data-view-mode]");
  const quickBtns = document.querySelectorAll("[data-quick-filter]");

  const normalize = (t) => (t || "").normalize("NFKC").toLocaleLowerCase("zh-Hant");
  const compact = (t) => normalize(t).replace(/\s+/gu, "");

  // Map legacy category query params to V2 specialty IDs gracefully
  const LEGACY_CAT_MAP = {
    dermatology: "other",
    nutrition: "other",
    rheumatology: "other",
    neurology: "other",
    "sleep-medicine": "other",
    gastroenterology: "other",
  };

  let state = {
    q: "",
    category: "",
    quickMode: "all", // all | guidelines | saved
    view: window.innerWidth <= 767 ? "list" : "list", // default list mode
    shelfTab: "continue",
  };

  // Load saved view preference (desktop only; mobile defaults to list unless toggled in session)
  try {
    const savedView = localStorage.getItem("kp_v2_home_view");
    if ((savedView === "list" || savedView === "grid") && window.innerWidth > 767) {
      state.view = savedView;
    }
  } catch {
    /* ignore */
  }

  // Hydrate from URL params or saved session home state
  const urlParams = new URLSearchParams(location.search);
  if (urlParams.has("q")) state.q = urlParams.get("q") || "";
  if (urlParams.has("category")) {
    const rawCat = urlParams.get("category") || "";
    state.category = specNameMap.has(rawCat) ? rawCat : (LEGACY_CAT_MAP[rawCat] || "");
  }
  if (urlParams.get("mode") === "guidelines" || urlParams.get("mode") === "saved") {
    state.quickMode = urlParams.get("mode");
  }

  // Pre-index article searchable text + section index from search-index.js
  const indexedArticles = articles.map((a) => {
    const idxEntry = window.noteIndex?.[a.path] || {};
    const specNames = a.specialties.map((id) => specNameMap.get(id) || id).join(" ");
    const searchable = compact(
      [a.title, a.summary, a.tag, specNames, ...(a.keywords || []), ...(idxEntry.tags || [])].join(" ")
    );
    const sections = (idxEntry.sections || []).map((s) => ({
      ...s,
      titleCompact: compact(s.title),
      bodyCompact: compact(s.text),
    }));
    return { ...a, searchable, sections };
  });

  /* ---------- Icons ---------- */
  const ICON_BOOKMARK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>`;
  const ICON_BOOKMARK_FILL = `<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>`;

  /* ---------- Update Quick Entry Counts (Dynamic, Never Hardcoded) ---------- */
  function updateDynamicCounts() {
    const savedCount = window.KPReaderStore?.getBookmarks().filter((s) => bySlug.has(s)).length || 0;
    const guidelineCount = articles.filter((a) => a.isGuideline).length;
    const setTxt = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = String(val);
    };
    setTxt("kpCountAll", articles.length);
    setTxt("kpCountGuidelines", guidelineCount);
    setTxt("kpCountSaved", savedCount);
  }

  /* ---------- Render Specialty Chips ---------- */
  function renderSpecialtyChips() {
    const chips = [
      { id: "", name: "全部專科", count: articles.length },
      ...specialties.map((s) => ({
        id: s.id,
        name: s.name,
        count: articles.filter((a) => a.specialties.includes(s.id)).length,
      })),
    ];

    specBar.innerHTML = chips
      .map(
        (c) => `
      <button type="button" class="kp-v2-spec-chip ${state.category === c.id ? "is-active" : ""}" data-spec-id="${c.id}">
        ${c.name}<span>${c.count}</span>
      </button>`
      )
      .join("");

    specBar.querySelectorAll("[data-spec-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.category = btn.dataset.specId;
        if (state.quickMode === "saved") state.quickMode = "all";
        if (legacySelect) legacySelect.value = state.category;
        syncUrlAndRender();
      });
    });
  }

  /* ---------- Personal Reading Shelf ---------- */
  function chooseDefaultShelfTab() {
    const hist = window.KPReaderStore?.getHistory() || {};
    const hasContinue = Object.entries(hist).some(([slug, v]) => bySlug.has(slug) && v.pct >= 5 && v.pct < 95);
    if (hasContinue) return "continue";
    const hasRecent = Object.keys(hist).some((slug) => bySlug.has(slug));
    if (hasRecent) return "recent";
    const hasSaved = (window.KPReaderStore?.getBookmarks() || []).some((slug) => bySlug.has(slug));
    if (hasSaved) return "saved";
    return "updated";
  }

  function renderShelf() {
    const hist = window.KPReaderStore?.getHistory() || {};
    const bookmarks = window.KPReaderStore?.getBookmarks() || [];
    let items = [];

    if (state.shelfTab === "continue") {
      items = Object.entries(hist)
        .filter(([slug, v]) => bySlug.has(slug) && v.pct >= 5 && v.pct < 95)
        .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
        .slice(0, 4)
        .map(([slug, v]) => ({ article: bySlug.get(slug), meta: `已讀 ${v.pct}%` }));
    } else if (state.shelfTab === "recent") {
      items = Object.entries(hist)
        .filter(([slug]) => bySlug.has(slug))
        .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
        .slice(0, 4)
        .map(([slug, v]) => ({
          article: bySlug.get(slug),
          meta: v.pct > 0 ? `進度 ${v.pct}%` : "最近開啟",
        }));
    } else if (state.shelfTab === "saved") {
      items = bookmarks
        .filter((slug) => bySlug.has(slug))
        .slice(0, 4)
        .map((slug) => ({ article: bySlug.get(slug), meta: bySlug.get(slug).updated }));
    } else {
      items = [...articles]
        .sort((a, b) => b.updated.localeCompare(a.updated))
        .slice(0, 4)
        .map((a) => ({ article: a, meta: `更新 ${a.updated}` }));
    }

    shelfTabs.forEach((tab) => {
      tab.classList.toggle("is-active", tab.dataset.shelfTab === state.shelfTab);
      tab.setAttribute("aria-selected", String(tab.dataset.shelfTab === state.shelfTab));
    });

    if (!items.length) {
      const emptyMsg = {
        continue: "尚無閱讀中的筆記，開始閱讀後將自動記錄進度。",
        recent: "尚無瀏覽紀錄。",
        saved: "尚未收藏任何筆記，點擊文章右側書籤圖示即可收藏。",
        updated: "目前沒有文章。",
      }[state.shelfTab];
      shelfItemsEl.innerHTML = `<p class="kp-v2-shelf-empty">${emptyMsg}</p>`;
      return;
    }

    shelfItemsEl.innerHTML = items
      .map(
        ({ article, meta }) => `
      <a class="kp-v2-shelf-item" href="${article.path}" data-remember-home>
        <p class="kp-v2-shelf-item-title">${article.title}</p>
        <div class="kp-v2-shelf-item-meta">
          <span>${article.tag || specNameMap.get(article.specialties[0]) || ""}</span>
          <span>${meta}</span>
        </div>
      </a>`
      )
      .join("");
  }

  /* ---------- Search Excerpt Helper ---------- */
  function makeExcerpt(text, terms) {
    const clean = (text || "").trim();
    if (!clean) return "";
    const low = normalize(clean);
    let hitPos = -1;
    for (const t of terms) {
      const pos = low.indexOf(t);
      if (pos >= 0 && (hitPos < 0 || pos < hitPos)) hitPos = pos;
    }
    const start = hitPos > 24 ? hitPos - 24 : 0;
    const end = Math.min(clean.length, start + 128);
    return (start > 0 ? "…" : "") + clean.slice(start, end).trim() + (end < clean.length ? "…" : "");
  }

  /* ---------- Render Main Article List or Section Search Hits ---------- */
  function renderArticles() {
    const bookmarks = new Set(window.KPReaderStore?.getBookmarks() || []);
    const hist = window.KPReaderStore?.getHistory() || {};
    const terms = state.q.trim().split(/\s+/u).map(compact).filter(Boolean);
    const rawTerms = state.q.trim().split(/\s+/u).map(normalize).filter(Boolean);

    // Filter pool by specialty + quickMode
    const pool = indexedArticles.filter((a) => {
      if (state.category && !a.specialties.includes(state.category)) return false;
      if (state.quickMode === "guidelines" && !a.isGuideline) return false;
      if (state.quickMode === "saved" && !bookmarks.has(a.slug)) return false;
      return true;
    });

    // Sync view & active UI controls
    notesList.dataset.view = state.view;
    viewBtns.forEach((b) => b.classList.toggle("is-active", b.dataset.viewMode === state.view));
    quickBtns.forEach((b) => b.classList.toggle("is-active", b.dataset.quickFilter === state.quickMode));
    specBar.querySelectorAll("[data-spec-id]").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.specId === state.category);
    });
    if (clearBtn) clearBtn.hidden = !state.q;

    // If searching with query terms
    if (terms.length) {
      const matches = [];
      for (const a of pool) {
        const metaAllMatch = terms.every((t) => a.searchable.includes(t));
        const secHits = a.sections
          .map((s) => {
            const combined = s.titleCompact + s.bodyCompact;
            const directHits = terms.filter((t) => combined.includes(t));
            if (!directHits.length) return null;
            if (!terms.every((t) => combined.includes(t) || a.searchable.includes(t))) return null;
            const titleBonus = terms.filter((t) => s.titleCompact.includes(t)).length * 4;
            return { article: a, section: s, score: directHits.length * 2 + titleBonus + (metaAllMatch ? 3 : 0) };
          })
          .filter(Boolean);

        if (secHits.length) {
          secHits.sort((x, y) => y.score - x.score);
          matches.push(...secHits.slice(0, 2));
        } else if (metaAllMatch) {
          matches.push({ article: a, section: null, score: 5 });
        }
      }

      matches.sort((a, b) => b.score - a.score);
      const top = matches.slice(0, 36);

      notesList.hidden = true;
      sectionResults.hidden = false;
      statusEl.textContent = matches.length
        ? `找到 ${matches.length} 筆符合「${state.q.trim()}」的結果${matches.length > 36 ? "（顯示前 36 筆）" : ""}`
        : `找不到符合「${state.q.trim()}」的筆記`;

      sectionResults.innerHTML = top
        .map(({ article, section }) => {
          const href = article.path + (section?.id ? "#" + encodeURIComponent(section.id) : "");
          const heading = section?.title || article.title;
          const desc = section ? makeExcerpt(section.text, rawTerms) : article.summary;
          return `
            <li>
              <a class="kp-v2-section-hit" href="${href}" data-remember-home>
                <div class="kp-v2-section-hit-article">${article.title} · ${article.updated}</div>
                <h3 class="kp-v2-section-hit-heading">${heading}</h3>
                <p class="kp-v2-section-hit-excerpt">${desc}</p>
              </a>
            </li>`;
        })
        .join("");
      return;
    }

    // Standard library browse mode
    sectionResults.hidden = true;
    notesList.hidden = false;

    const modeLabel =
      state.quickMode === "saved"
        ? "已收藏"
        : state.quickMode === "guidelines"
        ? "實證指引"
        : state.category
        ? specNameMap.get(state.category) || "全部"
        : "全部";

    statusEl.textContent = pool.length
      ? `共 ${pool.length} 篇${modeLabel === "全部" ? "醫學筆記" : `「${modeLabel}」筆記`}`
      : `目前沒有符合「${modeLabel}」條件的筆記`;

    notesList.innerHTML = pool
      .map((a) => {
        const isSaved = bookmarks.has(a.slug);
        const rec = hist[a.slug];
        const progBadge = rec && rec.pct >= 5 ? `<span class="kp-v2-article-progress-badge">已讀 ${rec.pct}%</span>` : "";
        const primarySpec = specNameMap.get(a.specialties[0]) || "";
        const thumbHtml = a.thumb
          ? `<div class="kp-v2-article-thumb"><img src="${a.thumb}" alt="" loading="lazy" decoding="async"></div>`
          : "";
        return `
          <li data-categories="${a.oldCategories.join(" ")}">
            <article class="kp-v2-article-row">
              ${thumbHtml}
              <a class="kp-v2-article-link card" href="${a.path}" data-keywords="${a.keywords.join(", ")}" data-remember-home>
                <div class="kp-v2-article-topmeta">
                  <span class="kp-v2-article-tag">${a.tag || primarySpec}</span>
                  <span>·</span>
                  <span>${primarySpec}</span>
                  <span>·</span>
                  <time datetime="${a.updated}">${a.updated}</time>
                  ${progBadge}
                </div>
                <h2>${a.title}</h2>
                <p class="kp-v2-article-summary summary">${a.summary}</p>
              </a>
              <button type="button" class="kp-v2-bookmark-btn ${isSaved ? "is-saved" : ""}" data-toggle-bm="${a.slug}" aria-label="${isSaved ? "取消收藏" : "收藏文章"}" aria-pressed="${isSaved}">
                ${isSaved ? ICON_BOOKMARK_FILL : ICON_BOOKMARK}
              </button>
            </article>
          </li>`;
      })
      .join("");
  }

  function persistHomeState() {
    window.KPReaderStore?.saveHomeState({
      url: location.href,
      scrollY: window.scrollY,
      savedAt: Date.now(),
    });
  }

  function syncUrlAndRender() {
    const url = new URL(location.href);
    if (state.q.trim()) url.searchParams.set("q", state.q.trim());
    else url.searchParams.delete("q");
    if (state.category) url.searchParams.set("category", state.category);
    else url.searchParams.delete("category");
    if (state.quickMode !== "all") url.searchParams.set("mode", state.quickMode);
    else url.searchParams.delete("mode");
    history.replaceState(null, "", url);
    updateDynamicCounts();
    renderArticles();
    renderShelf();
    persistHomeState();
  }

  /* ---------- Event Wiring ---------- */
  if (queryInput) {
    queryInput.value = state.q;
    queryInput.addEventListener("input", () => {
      state.q = queryInput.value;
      syncUrlAndRender();
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      state.q = "";
      if (queryInput) {
        queryInput.value = "";
        queryInput.focus();
      }
      syncUrlAndRender();
    });
  }

  quickBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.quickFilter;
      state.quickMode = mode;
      if (mode === "all") state.category = "";
      syncUrlAndRender();
      document.getElementById("kpLibrarySection")?.scrollIntoView({ behavior: "smooth" });
    });
  });

  shelfTabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      state.shelfTab = tab.dataset.shelfTab;
      renderShelf();
    });
  });

  viewBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      state.view = btn.dataset.viewMode;
      try {
        localStorage.setItem("kp_v2_home_view", state.view);
      } catch {
        /* ignore */
      }
      renderArticles();
    });
  });

  notesList.addEventListener("click", (e) => {
    const bm = e.target.closest("[data-toggle-bm]");
    if (bm) {
      e.preventDefault();
      e.stopPropagation();
      window.KPReaderStore?.toggleBookmark(bm.dataset.toggleBm);
      updateDynamicCounts();
      renderArticles();
      renderShelf();
    }
  });

  document.addEventListener("click", (e) => {
    if (e.target.closest("[data-remember-home]")) {
      persistHomeState();
    }
  });

  /* ---------- Initial Render & Scroll Restoration ---------- */
  state.shelfTab = chooseDefaultShelfTab();
  renderSpecialtyChips();
  updateDynamicCounts();
  renderShelf();
  renderArticles();

  // Restore scroll position when returning from an article
  const prevHome = window.KPReaderStore?.loadHomeState();
  if (prevHome && prevHome.scrollY > 80 && Date.now() - (prevHome.savedAt || 0) < 30 * 60 * 1000) {
    requestAnimationFrame(() => window.scrollTo(0, prevHome.scrollY));
  }
})();
