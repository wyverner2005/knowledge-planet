# RS Scanner v2.0 — 新舊架構比較、檔案清單、成本評估與回滾方案

- **基準 Commit**：`wyverner2005/knowledge-planet@0d38c8d805d53227464eea9a1ef70ddb5b9915e0` (`main`)
- **交付範圍**：獨立預覽版與外掛式事件／補掃後端（**未修改 `main`、未修改 `rs_30m_4h_1d.html`、未切換正式排程**）

---

## 一、新舊架構比較（v1 vs v2.0）

| 面向 | v1 正式版（`rs_30m_4h_1d.html`） | v2.0 預覽版（`rs_scanner_v2_preview.html` + `rs-scanner-v2/`） |
|---|---|---|
| **訊號呈現** | `RS篩選` 53 個日期分組平鋪 782 張卡片（同標的最高重複 27 次），早期訊號易被淹沒 | 圖牆上方新增精簡 **📡 行情雷達**（結構升級 / 新突破 / 行情萌芽 / 尚未查看 / 歷史補掃），**同標的嚴格一卡**，多次掃描收入展開式歷史時間軸；下方原圖牆與 53 個日期群組 100% 保留 |
| **遠端變動偵測 (`remoteSig`)** | 僅比對清單名稱與標的代號陣列，**遺漏 `symbolMeta`**（`B→S` 不更新） | 納入每個清單 `symbolMeta` 的穩定內容雜湊（FNV-1a）、`updatedAt` 及 `scanner-events.json` 狀態雜湊；評級或確認條件一變立即刷新 |
| **事件判讀耦合** | 綁定 `IntersectionObserver`，未滑到的卡片不判讀 | 獨立 `EventEngine` 載入即全量判讀 152 檔標的，圖表 Canvas 仍維持延遲載入 |
| **事件識別與去重** | 僅以 `scanTime` 判斷，重複掃描容易重複出現 | 確定性 `event_id`（`market\|instrument_id\|setup_id\|timeframe\|event_type\|candle_close_time`）；同波段重複掃描只合併 `seen_count`，僅新結構或狀態轉換才置頂 |
| **已讀與清空狀態** | 二元 `readMap` + `watchRemoved`（舊純字串與分組刪除易誤擋新 S 級） | 拆分四狀態：`VIEWED`（停留 ≥2 秒自動記錄，不等於已處理）、`ACKNOWLEDGED`（主動確認）、`DISMISSED`（事件層級忽略，絕不刪市場紀錄或擋新事件）、`EXPORTED`（標記已產生 TXT，不宣稱已匯入 TV） |
| **跨裝置雲端同步** | Firebase `rs-sync` 採無時間戳聯集合併 → 恢復／取消已讀／移出快閃會被舊裝置復活 | 獨立文件 `rs-sync-v2`，採 **Per-Key LWW + Tombstone**（墓碑刪除），手機與桌機雙向同步徹底防復活 |
| **K 線快取與容錯** | `klineCache` 無過期時間（甚至永久快取失敗結果）；API 錯誤直接隱藏階段與卡片 | 依週期分級 TTL（30M:90s / 1H:120s / 4H:300s / 1D:600s；錯誤 15s）＋回前景自動核對最新收盤 K 棒；區分 `OK` / `FETCH_ERROR` / `INSUFFICIENT_DATA` / `STALE_DATA`，絕不將錯誤視為訊號消失 |
| **歷史補掃 (P1)** | 無；夜間 11 小時空窗（22:00→09:00）漏掃無法補回 | 完整 Python `catchup_scanner.py` + `market_calendar.py`（含台美股假日與美股 DST）；按 `scan_cursor` 逐根無前視偏差重播，補掃過期事件自動標記 `EXPIRED_BACKFILL` 歸入歷史回顧 |
| **資料持久化 (P2)** | 僅靜態覆寫 `observation.json` | 提供方案 A（SQLite `schema_sqlite.sql`）與方案 B（Cloudflare D1 `schema_d1.sql`）；靜態匯出 `scanner-events.json` 與分頁 `scanner-events-history-p*.json` 供 GitHub Pages 讀取 |
| **復盤分析** | 無 | 選用「🔬 錯過行情研究室」彈窗：追蹤未看、已看未確認、中位查看延遲、8 段加密夜間空窗、B→S 轉換率、五類歸因分布 |

---

## 二、實際新增檔案清單（既有檔案零改動）

> 已確認 `git diff main` 中 `rs_30m_4h_1d.html`、`observation.json`、`watchlists.json`、`rs80.json`、`sync_tv_watchlists.py`、`cf_stock_proxy_worker.js` 皆 **0 行變動**。

| 檔案路徑 | 說明 |
|---|---|
| `trading-in-the-zone/rs_scanner_v2_preview.html` | 獨立可執行的 v2.0 前端預覽頁（單檔自包含，內嵌 `v2_core.js` 與原高 DPI Canvas K 線引擎） |
| `trading-in-the-zone/scanner-events.json` | 由既有 `observation.json` 匯入產生的 v2 靜態事件摘要（最新 200 筆事件 + 152 檔 `symbolStates` + `scanHealth` + `researchSummary`） |
| `trading-in-the-zone/scanner-events-history-p1.json` ~ `p3.json` | 歷史事件分頁檔（每頁上限 250 筆，避免前端一次載入完整資料庫） |
| `trading-in-the-zone/rs-scanner-v2/v2_core.js` | 純 JS 核心引擎（UMD，供瀏覽器與 Node.js 共用測試） |
| `trading-in-the-zone/rs-scanner-v2/rules_config.json` | 可設定、可版本化策略參數檔（維持加密 4H+30M、台美股 1D+1H、MA30/45/60） |
| `trading-in-the-zone/rs-scanner-v2/sql/schema_sqlite.sql` | 方案 A：固定 Python 主機 / VPS 用 SQLite Schema（6 表 + 遷移表 + 索引與唯一約束） |
| `trading-in-the-zone/rs-scanner-v2/sql/schema_d1.sql` | 方案 B：Cloudflare D1 Schema |
| `trading-in-the-zone/rs-scanner-v2/market_calendar.py` | 交易日曆、假日、美股夏令時間（DST `America/New_York`）與嚴格收盤 K 棒邊界判定 |
| `trading-in-the-zone/rs-scanner-v2/event_engine.py` | 10 類標準事件引擎 + 零前視偏差逐根 K 棒重播引擎 |
| `trading-in-the-zone/rs-scanner-v2/db.py` | SQLite 遷移、冪等事件寫入、交易原子化 `scan_cursor` 更新、備份／還原與 JSON 匯出 |
| `trading-in-the-zone/rs-scanner-v2/import_observation.py` | 既有 `observation.json` 歷史匯入器（區分 703 筆已知樣本與 79 筆舊資料無 meta） |
| `trading-in-the-zone/rs-scanner-v2/catchup_scanner.py` | P1 歷史補掃與增量收盤掃描器（支援斷點續掃） |
| `trading-in-the-zone/rs-scanner-v2/cf_stock_proxy_worker_v2_candidate.js` | Cloudflare Worker 升級候選版（修正 4H 跨日切片、錯誤不快取、回傳 `serverTime`） |
| `trading-in-the-zone/rs-scanner-v2/tests/test_backend_acceptance.py` | 後端自動化驗收測試（6 大案例） |
| `trading-in-the-zone/rs-scanner-v2/tests/test_frontend_acceptance.mjs` | 前端核心自動化驗收測試（9 大案例） |
| `trading-in-the-zone/rs-scanner-v2/docs/*.md` | 審查報告、架構比較、驗收測試報告與 Muse 指令 |

---

## 三、尚待取得 `rs-v4-scanner` 主機權限後接軌的後端項目

因既有 `rs-v4-scanner` 原始碼與排程位於使用者外部環境（非公開 repo）：

1. **接軌排程掛鉤**：在 `rs-v4-scanner` 每次寫出 `observation.json` 後，串接執行：
   ```bash
   python3 trading-in-the-zone/rs-scanner-v2/import_observation.py \
     --observation trading-in-the-zone/observation.json \
     --db /var/lib/rs-scanner/rs_scanner_v2.sqlite \
     --export trading-in-the-zone/scanner-events.json
   ```
   （注意：SQLite 檔案置於主機本機目錄 `/var/lib/rs-scanner/`，**絕不提交至 GitHub Pages**。）
2. **啟用背景 P1 補掃排程**：
   - 加密貨幣觀察標的：每 30 分鐘收盤後 +30 秒執行 `catchup_scanner.py`（補掃 30M，整 4H 收盤同步更新 4H）。
   - 台股觀察標的：交易日 10:01 / 11:01 / 12:01 / 13:01 / 13:35 (+08:00) 執行（1H + 1D）。
   - 美股觀察標的：交易日每小時收盤後 +2 分鐘與收盤後 +10 分鐘執行（自動跟隨 DST）。
3. **選擇性部署 Worker v2 候選版**：驗收後若需修正台美股 4H 跨日聚合，再覆蓋 Cloudflare Worker。

---

## 四、掃描執行成本與頻率評估

| 項目 | 方案 A（既有 Python 主機 / VPS + SQLite）**【推薦】** | 方案 B（Cloudflare Worker Cron + D1） |
|---|---|---|
| **基礎設施費用** | **\$0 / 月**（共用現有執行 `rs-v4-scanner` 的主機） | **\$0 / 月**（Cloudflare Free Tier：每日 100k requests、D1 5M reads / 100k writes） |
| **加密貨幣 API 呼叫量** | 100 檔觀察標的 × 每 30M 1 次 = 200 req/hr（Binance 公開 K 線權重 1–2，遠低於 2,400 weight/min 上限） | 同左，但單次 Cron 受 Worker CPU/子請求上限（免費版 50 subrequests/run）限制，需拆分批次佇列 |
| **台美股 API 呼叫量** | 50 檔 × 交易時段每小時 1 次 ≈ 300 req/日（透過 Worker/Yahoo，建議並發 ≤ 4、間隔 250ms 避免 Yahoo 限流） | 同左，需控制併發 |
| **GitHub Pages 推送頻率** | 維持既有 `09:00 / 16:00 / 22:00` 推送，或改為「僅當有新事件才 commit `scanner-events.json`」，每日約 5–15 commits，遠低於 GitHub Pages 每小時 10 builds 軟上限 | 同左，若需即時改由 Worker JSON endpoint 提供更省 GitHub builds |
| **SQLite 儲存體成長** | 每日約 0.5–1.5 MB（含 `candles` 僅留近 300 根）；1 年 < 500 MB | D1 Free Tier 5 GB 上限，1 年使用 < 10% |

---

## 五、資料備份與回滾方案

### 1. 前端安全遷移與一鍵回滾
- v2 預覽頁將使用者狀態完全隔離存放於：
  - `localStorage['rs_scanner_v2_user_state_v1']`
  - Firestore 文件 `duelAccounts/{uid}/state/rs-sync-v2`
- 原 v1 正式版所有 `localStorage` 鍵值（`rs_tv_scanner_*_v3`）與 Firestore `rs-sync` **完全不被修改或覆寫**。
- **即時回滾方式**：隨時關閉 `rs_scanner_v2_preview.html` 並開啟原 `rs_30m_4h_1d.html`，即 100% 回到原本 v1 環境，零資料遺失；亦可在 v2 設定面板點選「↩ 重設 v2 狀態並重新從 v3 遷移」。

### 2. SQLite 備份與還原（方案 A）
- 每日排程執行線上熱備份（不鎖表）：
  ```bash
  python3 -c "from db import ScannerDB; ScannerDB('/var/lib/rs-scanner/rs_scanner_v2.sqlite').backup_to('/var/backups/rs-scanner/rs_scanner_v2_$(date +%Y%m%d).sqlite')"
  ```
- 保留近 14 天備份，並同步異地備份至雲端硬碟或私有儲存空間。
- 還原指令：`ScannerDB.restore_from('/var/backups/rs-scanner/rs_scanner_v2_YYYYMMDD.sqlite', '/var/lib/rs-scanner/rs_scanner_v2.sqlite')`（已於自動化測試 `test_11` 驗證通過）。
- 資料庫遷移採 `schema_migrations` 版本表與純增量 DDL；若需撤回，保留備份檔即可秒級回復。
