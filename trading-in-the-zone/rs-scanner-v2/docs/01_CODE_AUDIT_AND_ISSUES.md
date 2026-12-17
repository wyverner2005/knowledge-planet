# RS Scanner v2.0 — 既有程式碼審查報告與問題清單

- **審查基準倉庫**：`wyverner2005/knowledge-planet`
- **基準 Commit**：`0d38c8d805d53227464eea9a1ef70ddb5b9915e0` (`main`, 2026-12-17 23:05 +08:00)
- **審查原則**：嚴格不修改 `main`、不部署正式網站、不更動既有正式排程。

---

## 一、審查範圍與檔案現況

| 檔案 | 行數 / 大小 | 角色 | 關鍵觀察 |
|---|---:|---|---|
| `trading-in-the-zone/rs_30m_4h_1d.html` | 3,683 行 (174 KB) | 單檔前端掃圖頁（Canvas K 線 + 階段偵測 + Firebase 同步） | 完整自繪高 DPI K 線與 MA30/45/60、突兀量、快閃清單與 TV 匯出；存在 9 項 P0 結構性問題 |
| `trading-in-the-zone/observation.json` | 636 KB | `rs-v4-scanner` 輸出（`s_focus` + `watch_observation`） | `watch_observation` 共 782 筆、53 個日期分組，實際僅 **152 檔不重複標的**（83 檔重複，最高重複 27 次）；703 筆有完整 `symbolMeta`，79 筆舊資料（12-02 ~ 12-09 0800）無 `symbolMeta` |
| `trading-in-the-zone/watchlists.json` | 58 KB | `sync_tv_watchlists.py` 輸出（9 個清單） | 綠/紅/藍/強勢標的/最近強勢標的/00觀察/Uncle stock/台美股總觀察/台股產業 |
| `trading-in-the-zone/rs80.json` | 10 KB | RS≥80 排行篩選（台股 25 檔、美股 175 檔） | 含 `盤整` / `剛突破` / `均線起漲` 分組 |
| `sync_tv_watchlists.py` | 463 行 | TradingView 清單同步（純 Python stdlib） | 具冪等比對（保留 `createdAt`）、Cookie 由環境變數注入；docstring 提及 `.github/workflows/sync-watchlists.yml` 但倉庫內無 `.github/workflows/` |
| `cf_stock_proxy_worker.js` | 160 行 | Cloudflare Worker 台美股 Yahoo K 線代理 | 4H 聚合採 `i += 4` 固定切片未對齊交易日邊界；錯誤回應也附帶 `Cache-Control: max-age=60` |

---

## 二、`rs-v4-scanner` 原始碼、排程與執行環境盤點結果

經完整盤點 `wyverner2005/knowledge-planet`（含完整目錄、`scripts/`、`git log`、`.github/workflows/`）、帳號下其餘可見倉庫（`beyond-the-sky`、`clinic-notes`、`story-planet`、`web-game`、`puli-chou-residence-dt`）與 Google Drive：

1. **原始碼位置**：`rs-v4-scanner` **並未存放於 `knowledge-planet` 或目前可存取的 GitHub / Google Drive 中**。
2. **從 `git log` 與 `observation.json` 推斷的實際執行環境與排程**：
   - 提交者固定為 `wyverner2005 <wyverner2005@gmail.com>`，時區固定 `+0800`（台灣本機 / VPS / Muse 排程環境），無 GitHub Actions workflow。
   - **目前掃描排程特徵**：
     - 加密貨幣：每日 3 次（名義時段 `09:00`、`16:00`、`22:00` +08:00），共 26 次（12/09 16:00 ~ 12/17 22:00）。
     - 台股 / 美股：每日 1 次（名義時段 `22:00` +08:00），各 8 次（12/09 ~ 12/17）。
     - **實際提交延遲現象**：如 `12/16 2200` 掃描於 `12/17 07:11` 才推送、`12/17 1600` 於 `18:36` 推送、`12/17 2200` 於 `23:00` 推送——證明存在排程延遲與夜間未掃描空窗（例如加密貨幣 `22:00` 至隔日 `09:00` 長達 11 小時，共 22 根 30M K 棒與近 3 根 4H K 棒未掃描）。
   - **既有 `symbolMeta` 豐富度（優先重用，不重造評級）**：
     - 703 筆皆含 22 個欄位：`grade`, `previousGrade`, `market`, `scanTime`, `dataTime`, `sources`, `alerts`, `highTf`, `lowTf`, `breakoutTime`, `volumeRatioPrev`, `volumeRatio20Avg`, `priorHigh`, `baseLow`, `keyLevel`, `lowPattern`, `lowFeatures`, `confirmation`, `waiting`, `spreadPct`, `distMa60Pct`, `tvLink`。
     - 歷史評級轉換實測：`B→S` 34 次、`C→S` 5 次、`D→S` 7 次、`S→B` 46 次、`B→B` 525 次。
3. **本版策略（依規格第十五節）**：
   - 已完整交付 **獨立可執行的前端 v2 預覽頁**（可直接消費既有 `observation.json` 與新 `scanner-events.json`）。
   - 同時交付 **獨立外掛式 Python 事件引擎 + 歷史補掃（Catch-up Scan）+ SQLite / D1 Schema + `observation.json` 歷史匯入器**，無須重寫 `rs-v4-scanner`，待取得原掃描主機權限後直接掛接於 `rs-v4-scanner` 寫出 `observation.json` 之後即可運作。

---

## 三、P0 問題清單（對應既有程式行號）

| 編號 | 嚴重度 | 位置（`rs_30m_4h_1d.html`） | 問題說明與影響 | v2 修正方案 |
|---|---|---|---|---|
| **P0-1** | Critical | `L1329-L1337` | `remoteSig` 僅序列化 `[id, name, categories.map([name, symbols])]`，**完全忽略 `symbolMeta` 與 `updatedAt`**。當標的評級由 `B → S`、確認條件改變、或 `scanTime`/`dataTime` 更新但標的清單名稱不變時，前端直接 `return` 跳過更新。 | `remoteSig` 納入每個清單的 `symbolMeta` 穩定內容雜湊（FNV-1a）、`updatedAt` 以及 `scanner-events.json` 的 `generatedAt` 與事件雜湊。 |
| **P0-2** | Critical | `L2842-L2862`, `L2661-L2777` | 階段偵測（`pickCardStage`）、突兀量、成交額皆綁定於 `IntersectionObserver` 的 `loadCardCharts`。未滑到的卡片完全不會進行任何事件判讀，導致重要訊號被埋在頁面下方。 | 建立獨立的 `EventEngine`：載入 JSON 後立即全量判讀所有標的與事件（零捲動依賴），並以優先佇列背景刷新雷達焦點標的的即時 K 棒狀態；圖表 Canvas 仍維持延遲繪製。 |
| **P0-3** | High | `L1600-L1620`, `observation.json` | `watch_observation` 採「日期分組 × 標的」平鋪，782 筆中同標的重複高達 27 次（如 `SAPIENUSDT.P`），滑圖時大量舊紀錄淹沒新突破與評級升級。 | 圖牆上方新增「行情雷達」，同標的**嚴格只顯示一張卡片**，多次掃描壓縮成可展開的「歷史時間軸」；下方原有圖牆與 53 個日期群組完全保留（另提供合併檢視切換）。 |
| **P0-4** | High | `L2571`, `L2875`, `L923-L937`, `L764-L766` | 跨群組同標的產生重複 DOM ID (`card-${displaySymbol}`)；`toggleReadStatus` 用 `getElementById` 只更新第一張卡；`loadedCards`/`suddenCardsMap`/`volCardsMap` 只以 `displaySymbol` 為鍵造成計數錯亂；`removeFromWatchList` 用 `.find(displaySymbol)` 總是誤抓最新那筆的 `scanTime`。 | 改採唯一 `instanceKey`（`${list.id}::${category}::${displaySymbol}`）作為 DOM `data-instance-key` 與 `id`；事件操作以 `(symbolKey, eventId, instanceKey)` 精準定位。 |
| **P0-5** | High | `L896-L909` | 舊格式純字串移除紀錄在 `watch_observation` 永久有效，且無 `scanTime` 時直接永久隱藏；分組刪除（`watch_removed_groups`）可能誤擋同分組後續補進的新訊號。 | 改為「事件層級」忽略（`DISMISSED` 綁定 `event_id` 與 `dismissedAt`）；舊格式移除安全遷移為「僅忽略遷移前的歷史事件」，絕不阻擋新的 `event_id`（如 `GRADE_UPGRADE`、`NEW_SETUP`）。 |
| **P0-6** | High | `L1625-L1709`, `L3669-L3672` | `klineCache` **無有效期限（TTL）**，甚至把失敗結果也永久快取直到手動按「重跑行情」；回到前景僅檢查 `watchlists.json`（60 秒節流），未檢查最新已收盤 K 棒是否已產出。 | 為 `klineCache` 加入依週期分級的 TTL（30M: 90s / 1H: 120s / 4H: 300s / 1D: 600s；錯誤僅 15s）與 `lastClosedCandleTime`；回到前景自動比對各市場最新應收盤 K 棒並局部重抓過期標的。 |
| **P0-7** | High | `L1924`, `L2735-L2772` | API 失敗或 K 線不足時，`pickCardStage` 回傳 `null`、突兀量與成交額直接隱藏，與「訊號消失 / 無型態」混為一談；開啟突兀量篩選時失敗卡片更會直接被隱藏。 | 明確區分 5 種資料狀態：`OK`、`FETCH_ERROR`（保留原訊號並顯示重試）、`INSUFFICIENT_DATA`、`STALE_DATA`、`WAITING_CLOSE`；失敗標的絕不被當成訊號消失。 |
| **P0-8** | Critical | `L1173-L1192`, `L1215-L1245` | 跨裝置 Firebase 同步的 `mergeSyncStates` 採用**無時間戳聯集合併**（`unionMap` + `flash` 聯集 + `readMap` 聯集）。只要 A 裝置執行「恢復已移除」、「取消已讀」或「移出快閃清單」，B 裝置一上線就會把舊資料全部復活！同時殘留已棄用的 Worker `/sync/state` 死碼。 | 改採 **Per-Key Last-Write-Wins + Tombstone（墓碑刪除標記）** 同步引擎；每次清除、恢復、取消已讀、移出快閃皆寫入單調遞增時間戳與 `deleted: true`，跨裝置合併徹底杜絕舊資料復活。 |
| **P0-9** | Medium | `L2602-L2609`, `L1087-L1112` | 僅有單一布林 `readMap`，未區分「看過（VIEWED）」、「確認（ACKNOWLEDGED）」、「忽略（DISMISSED）」與「已匯出 TXT（EXPORTED）」。 | 完整拆分四種狀態：`VIEWED`（畫面停留 ≥2 秒自動記錄，不影響待確認狀態）、`ACKNOWLEDGED`（主動確認）、`DISMISSED`（忽略本次事件）、`EXPORTED`（僅記錄已產生 TV 匯出檔，不明示已匯入 TV）。 |

---

## 四、周邊腳本與 Worker 審查發現

### `cf_stock_proxy_worker.js`
1. **4H 聚合未對齊交易日**（`L52-L67`）：`aggregate(candles, 4)` 直接對連續 60m K 棒每 4 根切片，會把前一日尾盤與隔日早盤混成同一根 4H 棒（台股日盤 5 根 1H、美股日盤 7 根 1H）。
2. **錯誤回應被 CDN 快取 60 秒**（`L41-L50`）：400/404/502 均帶 `Cache-Control: public, max-age=60`，短暫上游錯誤會被快取一分鐘。
3. **缺少補掃與收盤狀態欄位**：未回傳 `serverTime`、`marketState`、`tradingTimezone` 或可調 `range`（歷史補掃需要足夠 MA60 預熱區間）。
- 本專案已於 `rs-scanner-v2/cf_stock_proxy_worker_v2_candidate.js` 提供相容升級候選版（不修改正式版 `cf_stock_proxy_worker.js`）。

### `sync_tv_watchlists.py`
- 結構乾淨、純 stdlib、具備清單內容冪等比對與安全 Cookie 環境變數讀取，不需改動即可持續相容 v2。
- 建議未來在原排程主機執行時，同步把同步健康狀態寫入 `scan_runs` 或統一記錄 log。
