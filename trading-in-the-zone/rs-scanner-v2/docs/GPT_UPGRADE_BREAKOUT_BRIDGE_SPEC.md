# GPT 每日掃圖讀取「結構升級／剛突破」橋接與發布綁定規格（Dot / Muse 交接文件）

> 目的：最小可操作規格，讓既有 GPT 每日掃圖工作區可直接讀取與 RS Scanner 網頁版**同一套規則、同源事件 ID** 的「結構升級／剛突破」名單與 4H/30M（加密）、1D/1H（台美股）K 線資訊，並將公開 feed 綁定至既有發布流程。
> 嚴格原則：**不新建排程、不重跑全市場、不讓額外行情請求阻塞核心任務、不改交易策略與 S/A/B 評分、不新建帳號／憑證／權限、不公開任何私人清單或 Firebase 狀態**。

---

## 一、問題根因證據（為何原本 GPT 只能掃觀察清單、看不到升級／突破）

1. **`watchlists.json` 僅 62 KB，但「結構升級／剛突破」並無靜態精簡檔**：
   - 原本 GPT 每日掃圖能讀 `watchlists.json`（62 KB，17 個純清單），直接拿到觀察清單標的。
   - 「結構升級／剛突破」並非獨立 JSON，而是前端瀏覽器下載 **3.11 MB** 的 `scanner-events.json`（其中 `symbolStates` 佔 1.92 MB，461 檔含 212 檔 `STALE` 舊訊號）與 **1.61 MB** 的 `observation.json` 後，在前端即時執行 `v2_core.js` 的 `buildRadarCards()` 才動態篩選出的區域。
2. **Drive `RS Scanner AI Hub` 上游斷檔**：
   - `trading-in-the-zone/ai-selection.json` 與 `04_AI_Selection` 停留在 `2026-12-24 / 12-25`，`02_Gemini_Scan` 停留在 `2026-12-29`，未持續接取最新 `scanner-events.json`。
3. **跨裝置同步曾因 `evt_` ↔ `evt_js_` 漂移與被動 `viewedAt` 覆寫導致名單分裂**：
   - v2.4.3 已於 `v2_core.js` 與 `rs_30m_4h_1d.html` 修正欄位級 CRDT 合併、Firestore 原子交易讀合寫、與手術式 `applyObservationOverlay`。

---

## 二、兩個唯讀入口（公開市場事件 vs 個人雲端同步後清單）

### 入口 A：公開唯讀「結構升級／剛突破」精簡 Feed（自動化每日掃圖首選）

- **URL**：`https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone/upgrade-breakout-feed.json`
- **產生方式**：由 [`export_gpt_upgrade_feed.mjs`](../export_gpt_upgrade_feed.mjs) 直接呼叫與前端完全相同的 `v2_core.js` `buildRadarCards()` 產生（不含任何私人忽略狀態、私人清單或金鑰）。
- **零阻塞與一致性保證（v1.1.0）**：
  - 預設 `--enrich-stocks 0`：**純離線計算（< 150 ms）、零外部行情 HTTP 請求**，絕不阻塞既有掃描與發布。
  - **Fail-Closed + 原子寫入**：來源 JSON 缺檔、格式損壞、`lastSuccessfulScan.status` 非 `success`/`partial`、`--strict-same-round` 時間戳不符或偵測到任何私密欄位時，直接回傳非 0 退出碼且**不覆寫既有檔案**。
  - 內嵌來源一致指紋：`source.scanner_events_sha256`、`source.observation_sha256`、`source.same_round_aligned`、`source.last_successful_scan_run_id`、`source.consistency_check: "PASS"`。
  - 每檔皆附帶 `kline_endpoints`：
    - **加密貨幣（4H / 30M）**：Binance USD-M 永續 `https://fapi.binance.com/fapi/v1/klines?symbol=...&interval=4h|30m&limit=400`（及公開歷史歸檔 `data.binance.vision/data/futures/um`）。
    - **台美股（1D / 1H）**：既有唯讀 Worker `https://rs-stock-proxy.wyverner2005.workers.dev/?symbol={yahoo_symbol}&interval=1d|1h`。

### 入口 B：已套用個人雲端忽略狀態（排除已忽略 843+ 筆）的私密手動匯出包

- **操作路徑**：於已登入 Firebase 同步（`☁️✓`）的 RS Scanner 正式頁 → 點右上角 `⚙ 設定` → 低頻工具區點擊 **`匯出 GPT 掃圖`**（`#exportGptUpgradeBtn`）。
- **產出**：於本機下載 `rs_upgrade_breakout_gpt_*.json`（**不寫入公開 GitHub**），內容為當下畫面完全一致的「升級／突破」有效標的，並附帶瀏覽器已快取的 OHLC、MA 30/45/60、成交量與最新 Swing CHoCH/BOS 結構摘要。

---

## 三、既有掃描發布流程盤點與 Muse 同一提交交接（嚴禁假接）

### 1. 真實發布架構與擁有者盤點

經查驗 `wyverner2005/knowledge-planet`（無 `.github/workflows`，僅內建 GitHub Pages 建置）、`alpha-radar`、`market-radar` 與 `scanner-events.json` 實際 `lastSuccessfulScan` 元資料（`run_id: import_obs_20270102T001241Z`、`metadata_json.sourceFile: tmp4ldogebz.json`、`importMode: incremental`）與 git 歷史（`6da16e0` Commit 1/5、`67e4091` Commit 2/5）：

| 階段 | 所在位置 | 實際擁有者 | 現況與本次處理 |
|---|---|---|---|
| **階段 1：原始全市場掃描與 `observation.json`** | 外部主機（不在本 repo） | **Muse / `wyverner2005` 外部 `rs-v4-scanner` 排程主機** | 保留原排程（`08:10 / 09:00 / 16:00 / 22:00`），未修改 |
| **階段 2：SQLite 匯入並輸出 `scanner-events.json`** | **本 repo**：`trading-in-the-zone/rs-scanner-v2/db.py`（`export_scanner_events_json`）、`import_observation.py`、`catchup_scanner.py` | 本 repo 共享模組（由外部主機呼叫） | **已完成自動同源綁定**：每次成功寫出 `scanner-events.json` 後，自動以純離線零網路模式（`--enrich-stocks 0`）Fail-Closed 產出同目錄 `upgrade-breakout-feed.json`（並優先參照同目錄完整 `observation.json`） |
| **階段 3：HTTP 413 分批 `git commit` & `git push`** | 外部主機推版腳本（不在本 repo） | **Muse / `wyverner2005` 外部發布腳本**（Commit 1/5 推 `watchlists.json` + `observation.json`；Commit 2/5 推 `scanner-events.json`） | **無法從本 repo 代為修改外部推版腳本，亦不以額外 GitHub Actions Bot 假接**；請 Muse 依下方 3 行交接指令將 `upgrade-breakout-feed.json` 納入 **Commit 2/5 同一提交** |

### 2. 給 Muse 外部推版腳本的最小交接步驟（3 步，不新建排程）

1. **拉取本 repo 最新 `main`**，使外部主機使用已內建自動同源匯出的 `db.py` / `import_observation.py` / `export_gpt_upgrade_feed.mjs`。
2. **在既有 Commit 2/5（推送 `scanner-events.json`）之前執行 Fail-Closed 一致性檢查**（若外部腳本使用自訂 Python 匯出而未呼叫最新 `db.py`，先執行第一行產生；若已呼叫最新 `db.py`，第一行已自動產生，第二行直接做提交前閘門驗證）：
   ```bash
   # （若未透過最新 db.export_scanner_events_json 產生，則補跑此行；純離線 < 150ms、零外部行情請求）
   node trading-in-the-zone/rs-scanner-v2/export_gpt_upgrade_feed.mjs --strict-same-round

   # 提交前 Fail-Closed 一致性閘門（核對 scanner-events.json + observation.json SHA-256、時間戳同輪對齊、筆數與隱私）
   node trading-in-the-zone/rs-scanner-v2/export_gpt_upgrade_feed.mjs --verify --strict-same-round
   ```
3. **將 `trading-in-the-zone/upgrade-breakout-feed.json`（約 257 KB）納入既有 Commit 2/5 與 `trading-in-the-zone/scanner-events.json` 同一提交**：
   ```bash
   git add trading-in-the-zone/scanner-events.json trading-in-the-zone/upgrade-breakout-feed.json
   git commit -m "Morning <DATE> <TIME> (2/5 after HTTP 413): scanner-events + upgrade-breakout-feed"
   git push origin main
   ```
   > 若任一步驗證失敗（回傳非 0），依 Fail-Closed 原則中止本次 feed 提交，不得推送過期或跨輪錯配的 `upgrade-breakout-feed.json`。

---

## 四、既有私有同步介面盤點（GPT 能否每輪自動取得「已排除個人忽略 843+ 筆」清單？）

經完整檢查現有授權介面與權限邊界（嚴守**不得新建帳號、憑證、權限或公開用戶狀態**）：

1. **Firebase Firestore（`web-app-885cf` → `duelAccounts/{uid}/state/rs-sync-v2`）**：
   - 確為個人 843+ 筆忽略狀態（`eventStates`、`symbolActions`）的唯一真實雲端來源。
   - **不可直接供 GPT 排程唯讀**：目前僅透過前端瀏覽器互動式 Google OAuth（`signInWithPopup` / `signInWithRedirect`）取得短效 ID Token 存取，全 repo 與雲端並無任何既有的 Firebase Admin SDK、Service Account、Cloud Function 或 Cloudflare Worker 唯讀代理。若開放 Firestore 公開規則會直接外洩私人狀態；若新建 Service Account 或代理憑證則違反本次不得新建憑證／權限限制。
2. **Google Drive `RS Scanner AI Hub`（`1o9bViDBLbRYvexxn1BVJxGFYBQhFxSRF`）**：
   - 權限僅限 `wyverner2005@gmail.com` 單一擁有者；目前子資料夾僅含設定檔與歷史 AI 掃描 JSON，`05_Feedback` 為空（`[]`）。
   - **不含個人忽略狀態**：RS Scanner 前端沒有任何 Drive OAuth 寫入能力，`ai_hub_sync.py` 亦未讀取 Firebase `rs-sync-v2`，因此 Drive AI Hub 內完全沒有使用者的個人 `dismissedAt` / `acknowledgedAt` 紀錄。
3. **結論**：
   - 在不新建憑證／權限與不公開私人狀態的前提下，**維持既有分工**：
     - **自動每日排程（Dot / GPT）** → 讀取同源公開唯讀 `upgrade-breakout-feed.json`（含完整有效標的與過期剔除）。
     - **需要扣除個人已忽略 843+ 筆之精準復盤** → 使用者於已同步裝置點選 **`⚙ 設定 → 匯出 GPT 掃圖`**（`#exportGptUpgradeBtn`），本機下載私有同步 JSON 直接提供給 GPT。

---

## 五、Dot 既有 GPT 掃圖工作區 Prompt 參考段落

```text
【讀取來源：結構升級／剛突破（唯讀）】
1. 優先讀取 https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone/upgrade-breakout-feed.json（若使用者手動提供 rs_upgrade_breakout_gpt_*.json 私有同步匯出檔，則以使用者提供之已過濾檔為準）。
2. 先核對 generated_at_utc / source.scanner_events_generated_at_taipei、source.same_round_aligned 與 freshness_status；若 scan_age_hours > 24、freshness_status != "FRESH" 或 same_round_aligned != true，必須在報告開頭明示「事件來源已過期或未對齊」並停止當成即時突破判讀。
3. 依 pagination.page_size（每市場併發 <= 3）逐批讀取 kline_endpoints：
   - 加密貨幣讀 4H 與 30M（永續合約 .P 嚴禁以現貨 K 線冒充）。
   - 台股與美股讀 1D 與 1H（使用既有的 rs-stock-proxy.wyverner2005.workers.dev）。
4. 缺數與失敗處理（Fail-Closed）：若單一標的或週期抓取逾時、HTTP 錯誤、或 K 棒 < 61 根，明確標記 DATA_MISSING 或 INSUFFICIENT_DATA；禁止以空白、舊快照、或價格合成假圖冒充有效行情。
5. 維持原有交易策略、均線（30/45/60）與 S/A/B 評級規則，不改寫評分標準、不重跑全市場。
```
