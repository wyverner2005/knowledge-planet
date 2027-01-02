# GPT 每日掃圖讀取「結構升級／剛突破」橋接規格（Dot 交接文件）

> 目的：最小可操作規格，讓既有 GPT 每日掃圖工作區可直接讀取與 RS Scanner 網頁版**同一套規則、同源事件 ID** 的「結構升級／剛突破」名單與 4H/30M（加密）、1D/1H（台美股）K 線資訊。
> 嚴格原則：**不新建排程、不重跑全市場、不改交易策略與 S/A/B 評分、不公開任何私人清單或 Firebase 狀態**。

---

## 一、問題根因證據（為何原本 GPT 只能掃觀察清單、看不到升級／突破）

1. **`watchlists.json` 僅 62 KB，但「結構升級／剛突破」並無靜態精簡檔**：
   - 原本 GPT 每日掃圖能讀 `watchlists.json`（62 KB，17 個純清單），直接拿到觀察清單標的。
   - 「結構升級／剛突破」並非獨立 JSON，而是前端瀏覽器下載 **3.11 MB** 的 `scanner-events.json`（其中 `symbolStates` 佔 1.92 MB，461 檔含 212 檔 `STALE` 舊訊號）與 **1.61 MB** 的 `observation.json` 後，在前端即時執行 `v2_core.js` 的 `buildRadarCards()` 才動態篩選出的區域。
   - 過大的原始檔與缺省的 `primary_scan_zone` 欄位，導致 GPT 每日掃圖工作區無法直接單次讀取該區有效事件。
2. **Drive `RS Scanner AI Hub` 上游斷檔**：
   - `trading-in-the-zone/ai-selection.json` 與 `04_AI_Selection` 停留在 `2026-12-25`，`03_GPT_Review` 停留在 `2026-12-27`，未持續接取最新 `scanner-events.json`（已更新至 `2027-01-02T00:13:09Z` / 台北 `08:13`）。
3. **跨裝置同步曾因 `evt_` ↔ `evt_js_` 漂移與被動 `viewedAt` 覆寫導致名單分裂**：
   - 本次 v2.4.3 已於 `v2_core.js` 與 `rs_30m_4h_1d.html` 修正欄位級 CRDT 合併、原子交易讀合寫、與手術式 `applyObservationOverlay`。

---

## 二、兩個唯讀入口（公開市場事件 vs 個人雲端同步後清單）

### 入口 A：公開唯讀「結構升級／剛突破」精簡 Feed（自動化每日掃圖首選）

- **URL**：`https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone/upgrade-breakout-feed.json`
- **產生方式**：由 [`export_gpt_upgrade_feed.mjs`](../export_gpt_upgrade_feed.mjs) 直接呼叫與前端完全相同的 `v2_core.js` `buildRadarCards()` 產生（不含任何私人忽略狀態、私人清單或金鑰）。
- **內容特性**：
  - 僅保留 `primary_scan_zone === "upgrade_breakout"` 且 **非 `STALE`、非 `INVALIDATED`** 的有效標的（依與網頁版相同之 `rankScore` 與 `event_time` 排序）。
  - 明確附帶 `generated_at_utc`、`generated_at_taipei`、`source.scanner_events_generated_at_utc`、`source.scan_age_hours`、`source.freshness_status`。
  - 每檔皆附帶：
    - 識別與事件：`canonical_key`、`instrument_id`、`event_id`、`setup_id`、`event_type`、`current_grade`、`previous_grade`、`event_time_utc`、`event_time_taipei`、`last_scan_time_taipei`、`first_breakout_at_utc`、`reason`、`metrics`。
    - 逐標的唯讀 K 線端點 `kline_endpoints`：
      - **加密貨幣（4H / 30M）**：Binance USD-M 永續 `https://fapi.binance.com/fapi/v1/klines?symbol=...&interval=4h|30m&limit=400`（以及公開歷史歸檔 `data.binance.vision/data/futures/um`）。
      - **台美股（1D / 1H）**：既有唯讀 Worker `https://rs-stock-proxy.wyverner2005.workers.dev/?symbol={yahoo_symbol}&interval=1d|1h`。
    - 針對前幾檔台美股已附帶實盤 `ohlc_snapshot`（最後收盤棒 OHLC、SMA 30/45/60 與最新 Swing CHoCH/BOS）；其餘標的依 `kline_endpoints` 按需分批抓取。
- **排程整合（不另建排程）**：在既有 `rs-v4-scanner` 寫出 `scanner-events.json` 後，只需補跑一行：
  ```bash
  node trading-in-the-zone/rs-scanner-v2/export_gpt_upgrade_feed.mjs
  ```
  即可隨原提交一併更新 `upgrade-breakout-feed.json`。

### 入口 B：已套用個人雲端忽略狀態（如排除已忽略 843 筆）的私密匯出包

- **操作路徑**：於已登入 Firebase 同步（`☁️✓`）的 RS Scanner 正式頁 → 點右上角 `⚙ 設定` → 低頻工具區點擊 **`匯出 GPT 掃圖`**。
- **產出**：於本機下載 `rs_upgrade_breakout_gpt_*.json`（**不寫入公開 GitHub**），內容為當下畫面完全一致的「升級／突破」有效標的（例如手機截圖中的 65 檔），並附帶瀏覽器已快取的 OHLC、MA 30/45/60、成交量與最新 Swing CHoCH/BOS 結構摘要。

---

## 三、Dot 更新既有 GPT 掃圖工作區 Prompt 的最小改動段落

直接於既有 GPT 每日掃圖指令的「資料來源」段落補入以下規格即可：

```text
【新增讀取來源：結構升級／剛突破（唯讀）】
1. 優先讀取 https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone/upgrade-breakout-feed.json（若使用者手動提供 rs_upgrade_breakout_gpt_*.json 匯出檔，則以使用者提供之已過濾同步檔為準）。
2. 先核對 generated_at_utc / source.scanner_events_generated_at_taipei 與 freshness_status；若 scan_age_hours > 24 或 freshness_status != "FRESH"，必須在報告開頭明示「事件來源已過期」並停止當成即時突破判讀。
3. 依 pagination.page_size（預設每次最多 20–50 檔，每市場併發 <= 3）逐批讀取 kline_endpoints：
   - 加密貨幣讀 4H 與 30M（永續合約 .P 嚴禁以現貨 K 線冒充）。
   - 台股與美股讀 1D 與 1H（使用既有的 rs-stock-proxy.wyverner2005.workers.dev）。
4. 缺數與失敗處理（Fail-Closed）：若單一標的或週期抓取逾時、HTTP 錯誤、或 K 棒 < 61 根，明確標記 DATA_MISSING 或 INSUFFICIENT_DATA；禁止以空白、舊快照、或價格合成假圖冒充有效行情。
5. 維持原有交易策略、均線（30/45/60）與 S/A/B 評級規則，不改寫評分標準、不重跑全市場。
```
