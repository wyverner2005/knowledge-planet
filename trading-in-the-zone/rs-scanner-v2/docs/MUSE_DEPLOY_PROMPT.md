# Muse AI 交接與預覽部署指令（RS Scanner v2.0 Preview）

> ⚠️ **重要安全前提**：本次為「獨立測試版預覽驗收」，**嚴禁修改 `main` 分支上的既有正式頁 (`rs_30m_4h_1d.html`)、`observation.json`、`watchlists.json`、`rs80.json`、`sync_tv_watchlists.py`、`cf_stock_proxy_worker.js`，亦不可切換現有 `rs-v4-scanner` 正式排程**。

---

## 階段一：獨立預覽版驗收（建議立即執行，零風險）

請將以下指令直接交給 **Muse AI**：

```
請幫我將 Google Drive「web app / RS-Scanner-v2.0-Preview」資料夾中的獨立測試交付包：
rs-scanner-v2.0-preview-package.zip
進行「僅限獨立預覽頁」的測試部署（或於獨立分支／預覽路徑提供驗收），並嚴格遵守以下安全限制：

1. 基準專案與安全紅線：
   - 倉庫：wyverner2005/knowledge-planet（基準 main commit：0d38c8d805d53227464eea9a1ef70ddb5b9915e0）。
   - 絕對不可修改或覆蓋以下既有正式檔案：
     trading-in-the-zone/rs_30m_4h_1d.html
     trading-in-the-zone/observation.json
     trading-in-the-zone/watchlists.json
     trading-in-the-zone/rs80.json
     sync_tv_watchlists.py
     cf_stock_proxy_worker.js
   - 絕對不可把任何 .sqlite 資料庫檔提交至 GitHub Pages。
   - 未經我明確回覆「驗收通過」前，不可切換現有 rs-v4-scanner 正式排程，亦不可把 rs_scanner_v2_preview.html 覆蓋為 rs_30m_4h_1d.html。

2. 若我選擇在 GitHub Pages 開啟獨立預覽網址供手機與電腦實測，僅新增以下檔案（不影響原正式網址）：
   - trading-in-the-zone/rs_scanner_v2_preview.html
   - trading-in-the-zone/scanner-events.json
   - trading-in-the-zone/scanner-events-history-p1.json
   - trading-in-the-zone/scanner-events-history-p2.json
   - trading-in-the-zone/scanner-events-history-p3.json
   - trading-in-the-zone/rs-scanner-v2/（不含任何 .sqlite 檔）
   預覽網址將為：
   https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone/rs_scanner_v2_preview.html
   原正式網址（完全不受影響）：
   https://wyverner2005.github.io/knowledge-planet/trading-in-the-zone/rs_30m_4h_1d.html

3. 預覽部署後請先執行本機驗證並逐項回報：
   - python3 trading-in-the-zone/rs-scanner-v2/tests/test_backend_acceptance.py（確認 6/6 PASS）
   - node trading-in-the-zone/rs-scanner-v2/tests/test_frontend_acceptance.mjs（確認 9/9 PASS）
   - 確認預覽頁在桌機與手機皆可正常開啟，行情雷達顯示 152 檔去重標的與 B→S 升級卡片（SAPIENUSDT.P、1232、1476）、展開時間軸、快閃清單匯出 ###MMDD TXT、以及 🔬 錯過研究室。
   - 確認雲端同步使用獨立文件 duelAccounts/{uid}/state/rs-sync-v2，與正式版 rs-sync 完全隔離。
```

---

## 階段二：使用者驗收通過後，接軌 `rs-v4-scanner` 後端排程（待確認後再執行）

```
我已驗收通過 RS Scanner v2.0 預覽版。請在我執行 rs-v4-scanner 的主機環境進行以下後端接軌：

1. 建立本機 SQLite 目錄（位於 Git 倉庫外，例如 /var/lib/rs-scanner/ 與備份目錄 /var/backups/rs-scanner/）。
2. 在現有 rs-v4-scanner 產出 observation.json 後，串接執行：
   python3 trading-in-the-zone/rs-scanner-v2/import_observation.py \
     --observation trading-in-the-zone/observation.json \
     --db /var/lib/rs-scanner/rs_scanner_v2.sqlite \
     --export trading-in-the-zone/scanner-events.json
   並連同 scanner-events*.json 一併推送（不可推送 .sqlite）。
3. 依交易時段掛載 P1 歷史補掃（catchup_scanner.py）：
   - Crypto：每 30M 收盤後 +30 秒檢查 30M，整 4H 更新高週期。
   - 台股 / 美股：遵循市場交易時段與假日/DST，檢查 1H + 1D 收盤 K 棒。
4. 設定每日 SQLite 線上熱備份（保留 14 天）。
5. 若我也核准升級台美股 Proxy，請將 rs-scanner-v2/cf_stock_proxy_worker_v2_candidate.js 更新至 Cloudflare Worker rs-stock-proxy。
```
