# CHANGELOG — Knowledge Planet V2 — Reader Experience

## [2.0.0] — 2026-12-09

### 新增（Added）
- **全站共用閱讀設計系統**
  - 新增 `assets/css/medical-reader.css`：統一 Design Tokens、字體系統（Noto Sans TC + Inter）、深色模式（外灰 `#1C1E22` / 內黑 `#111315` / 標題 `#E9DEC3` / 重點 `#91B8AA` / 重要數值 `#D5B778` / 安全警訊 `#D99090`）與護眼淺黃淺色模式，符合 WCAG AA 對比，絕不以全域 `filter` 反轉醫學圖片。
  - 新增 `assets/js/medical-reader.js`：跨頁統一主題同步（同步所有舊版 localStorage key）、Aa 三段字體大小（標準／大字／特大字）、頂部精簡導覽列與細型閱讀進度條、電腦版三欄式架構（左側可展開收合 H2/H3 目錄 + ScrollSpy、中央 840px 沉浸閱讀紙面、右側臨床快查）、手機版底部四鍵操作列（含 `safe-area-inset-bottom` 與向下捲動自動收合）、Bottom Sheet 目錄與快查抽屜、全螢幕手勢縮放與左右滑動圖片/SVG 檢視器、閱讀位置記憶與「繼續閱讀」提示、文章收藏與返回首頁狀態還原，並預留 `KPReaderStore.registerSyncAdapter()` 作為未來 Firebase 跨裝置同步擴充點。
  - 新增 `assets/js/medical-reader-data.js` 與 `scripts/build-reader-data.py`：自動從實際 31 篇筆記擷取專科分類、真實更新日期、預估閱讀時間、縮圖、相關醫學工具與 4 篇真實存在的相關文章。
  - 新增 `assets/js/home-library.js`：首頁個人醫學圖書館控制器，支援多維度即時搜尋（標題、疾病、中英文藥名、專科、摘要、關鍵字與全文段落）、一鍵清除、專科篩選、列表／圖卡切換（手機預設列表）、以及繼續閱讀／最近瀏覽／收藏文章／最近更新四組個人閱讀書架。
  - 新增 `scripts/apply-v2-reader.py`：可重入且零破壞的 V2 閱讀系統套用工具。

### 變更（Changed）
- **首頁重構 (`index.html`)**：縮減封面高度保留原有視覺與名稱，建立明顯搜尋欄、統一細線條圖示快速入口（醫學筆記、臨床工具、實證指引、閱讀收藏）、依實際文章動態計算的 9 大有內容專科分類與動態文章總數（31 篇）。
- **減少過度卡片化**：普通章節與子卡片回歸「章節標題 → 正文 → 圖片 → 表格或實證說明 → 下一章節」流暢閱讀節奏；僅保留一分鐘摘要、臨床結論、安全警訊、重要數值、流程圖／實證圖表與互動計算工具的細線低飽和視覺標示。
- **全站 31 篇筆記 (`notes/*.html`) 與醫學工具頁 (`medical-tools.html`)**：安全掛載 V2 共用樣式與閱讀器，完整保留原始醫學正文、圖片、SVG、表格、參考文獻、互動篩選器與計算工具。
- **星圖索引腳本 (`scripts/build-planet-index.py`)**：將 `./a[@href]` 微調為 `.//a[@href]` 以同時相容 V2 首頁結構與既有 `explore.html` 探索星球。

### 未變更（Untouched — 零影響保證）
- `action-compass/`（行動羅盤與 Firebase 設定）
- `trading-in-the-zone/`（交易心流全站）
- `explore.html` / `explore.css` / `explore.js`
- `ai-quota.html`、`tw-civ.html`、`us-civ.html`
- `medical-tools.js`、`cgvhd-score.js`、`assets/aml-note.js`、`assets/aml-diagnosis.js`
