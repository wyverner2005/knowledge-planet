# RS Scanner v2.0 — 驗收測試報告（11 項驗收標準 + 桌機／手機實測）

## 一、測試環境與版本資訊

| 項目 | 版本 / 規格 |
|---|---|
| **基準 Repo Commit** | `wyverner2005/knowledge-planet@0d38c8d805d53227464eea9a1ef70ddb5b9915e0` (`main` 未修改) |
| **測試分支（僅本機）** | `feat/rs-scanner-v2-preview` |
| **Schema / Rule Version** | `schemaVersion: 2.0.0`, `ruleVersion: rs_v2.0.0` |
| **執行環境** | Ubuntu 24.04 Linux · Python 3.12 · SQLite 3 (WAL) · Node.js 22 |
| **瀏覽器實測環境** | 內建 Chromium WebView · 桌機 `1440×900` & 手機 `390×844` · 本機靜態伺服器 `http://127.0.0.1:8787` |
| **測試時間** | 2026-12-17 |

---

## 二、11 項驗收標準逐項結果

| # | 驗收項目 | 驗證方式 | 結果 | 關鍵證據 |
|---|---|---|---|---|
| **1** | 相同標的連續出現 10 次但結構未變，只呈現一張卡片 | `test_backend_acceptance.py::test_01` + `test_frontend_acceptance.mjs::C1` + 桌機實測 | **PASS** | 10 次掃描壓縮為 1 張 Radar 卡（`seen_count=10`）、1 筆 `HTF_BREAKOUT`；實測 `observation.json` 782 筆（含 `SAPIENUSDT.P` 27 次）正確合併為 152 檔不重複標的 |
| **2** | B 級升至 S 級，即使標的名稱及群組相同也立即更新 | `test_backend_acceptance.py::test_02` + `test_frontend_acceptance.mjs::C2` | **PASS** | `computeRemoteSig` 納入 `symbolMeta` FNV-1a 雜湊，清單與標的完全相同時 `B→S` 必產生不同 sig；後端即刻產出 `GRADE_UPGRADE` 並置頂 |
| **3** | 使用者清空全部圖卡，歷史紀錄及背景追蹤仍正常 | `test_frontend_acceptance.mjs::C3` | **PASS** | 清空 152 檔僅寫入當前 `event_id` 的 `dismissedAt`，底層 `symbolStates` 完整保留；當 `SAPIENUSDT.P` 出現新 `event_id` 時立即重新置頂顯示 |
| **4** | 未進入畫面的圖卡仍可被事件引擎完整判讀 | `test_frontend_acceptance.mjs::C4` + 桌機實測 | **PASS** | 事件引擎與 `IntersectionObserver` 完全解耦，未捲動即判讀全部 152 檔（含台股 `1232`/`1476` 與底部標的） |
| **5** | 關閉網站 8 小時後重新開啟，可補掃期間的有效資料 | `test_backend_acceptance.py::test_05_06` | **PASS** | 模擬游標落後 8 小時，補掃抓回含預熱的 4H + 30M K 棒並無前視重播，產出 `backfilled=True` 事件並區分 `event_time` 與 `detected_at` |
| **6** | 同一時段重複補掃，不會產生重複事件 | `test_backend_acceptance.py::test_05_06` + `test_frontend_acceptance.mjs::C6` | **PASS** | 同區間重跑游標直接跳過；即使強行回撥游標重播，確定性 `event_id` 仍保證 `events_created = 0`；前端 `klineCache` 依 TTL 與收盤邊界精準失效 |
| **7** | 補掃中斷後可恢復，不跳過未成功處理的 K 棒 | `test_backend_acceptance.py::test_07` | **PASS** | 注入中斷（處理完 `AAAUSDT.P` 後崩潰），`BBBUSDT.P` 游標未寫入；重跑後自動跳過已完成標的並完整補齊 `BBBUSDT.P` |
| **8** | 資料晚到、行情 API 錯誤、未收盤 K 棒及交易休市處理正確 | `test_backend_acceptance.py::test_08` | **PASS** | 未收盤假突破棒嚴格排除；<65 根預熱標記 `INSUFFICIENT_DATA`；`FetchError` 不推進游標、不抹除原 S 級訊號；台股春節、美股聖誕與美股夏令 EDT(20:00Z)/冬令 EST(21:00Z) 收盤邊界全數通過 |
| **9** | 手機與桌機同步清空、恢復、已讀及快閃清單不會互相復活 | `test_frontend_acceptance.mjs::C9` | **PASS** | 雙向合併測試（桌機在 T=2000 移出快閃／恢復事件／取消已讀，手機帶 T=1000 舊資料上線雙向合併）：兩端皆維持最新刪除／恢復結果，0 復活 |
| **10** | 原本 TradingView 匯出格式、圖牆及日期群組完全正常 | `test_frontend_acceptance.mjs::C10` + 桌機實測下載檔 | **PASS** | 實測按 ⚡ 加入 `SAPIENUSDT.P` 並下載匯出檔，驗證實際內容為 `###1217\nBINANCE:SAPIENUSDT.P\n`；`RS篩選` 保留全數 53 個原日期群組（782 張卡，0 重複 `<article>` ID） |
| **11** | 舊版 JSON 與舊版儲存紀錄可以安全遷移，並可回滾 | `test_backend_acceptance.py::test_11` + `test_frontend_acceptance.mjs::C11` | **PASS** | 實測匯入 `observation.json`：703 筆已知樣本 + 79 筆無 meta 舊紀錄（0 補造評級）；SQLite 線上備份＋全表刪除＋還原 100% 一致；舊版 v3 字串移除紀錄遷移後不阻擋新 S 升級，且保留原 v3 storage 鍵值隨時回滾 |

---

## 三、桌機與手機瀏覽器實測摘要

### 桌機版（`1440×900`）
- **Console 錯誤**：0 筆本地 JS 異常或 TypeError。
- **行情雷達分頁實測**：`⭐ 結構升級 (15)`、`🚀 新突破 (45)`、`🌱 行情萌芽 (92)`、`👀 尚未查看 (152)`、`🕰 歷史補掃 (0)`。
- **焦點卡片驗證**：`SAPIENUSDT.P` (`B → S`, 累計掃描 27 次)、`1232 大統益` (`B → S`)、`1476 儒鴻` (`B → S`) 正確置頂；點 `📜 27次` 順利展開歷史時間軸。
- **停留自動 VIEWED 驗證**：前 9 張進入視窗停留 ≥2 秒後自動計入 `已瀏覽但未確認 = 9`（於錯過研究室確認），同時 `ACKNOWLEDGED` 維持 0，嚴格遵守 `VIEWED ≠ ACKNOWLEDGED`。
- **錯過行情研究室彈窗**：顯示 `B/初期升至 S 級比例 16.9% (34/89)`、五類歸因計數、以及 8 段加密貨幣夜間 11 小時未掃描空窗（各約 21 根 30M K 棒）。

### 手機版（`390×844`）
- **Console 錯誤**：0 筆。
- **橫向溢位檢測**：`html` / `body` / `header` 寬度 `382px ≤ 390px`，橫向捲動保持 `x = 0`，無破版、無字體重疊。
- **操作流暢度**：頂部工具列預設收合（`▾ 工具列`），雷達五分頁與卡片按鈕（`看圖` / `⚡` / `○` / `×` / `📜`）單手可點擊且資訊層次清晰。
- **時區微調**：實測檢視截圖後發現 UTC 瀏覽器時間顯示為 UTC，已補上 `Asia/Taipei` 格式化並重跑全部 15 項自動化測試全數通過。
